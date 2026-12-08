#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { LIMITS, fail } from '../runtime/contracts.mjs';
import { readLimited } from '../runtime/files.mjs';
import { adapterMain, backendLines, collaborationInput, deferred, negotiateExecutable } from './common.mjs';
import { checkArguments, rejectOption } from './arguments.mjs';
import { claudeValueOptions, claudeVariadicOptions } from './claude-options.mjs';
import { permissionMode, watchPermissionFallback } from './permission-mode.mjs';

function permissionOptions(args) {
  const rules = [];
  let collecting = false; let settings, mode, bypass = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument.startsWith('-')) {
      collecting = false;
      const equals = argument.indexOf('=');
      const option = equals < 0 ? argument : argument.slice(0, equals);
      if (['--disallowedTools', '--disallowed-tools'].includes(option)) {
        collecting = true;
        if (equals >= 0) rules.push(argument.slice(equals + 1));
      } else if (option === '--settings') {
        settings = equals >= 0 ? argument.slice(equals + 1) : args[++index];
      } else if (option === '--permission-mode') {
        mode = equals >= 0 ? argument.slice(equals + 1) : args[++index];
      } else if (argument === '--dangerously-skip-permissions') {
        bypass = true;
      } else if (equals < 0 && (claudeValueOptions.includes(option) || ['-d', '-n'].includes(option))) index++;
    } else if (collecting) rules.push(argument);
  }
  // CLI lists accept commas, spaces and separate argv values. Keep scoped rules
  // intact: text inside Bash(...) is not a second bare tool-name deny rule.
  return { settings, mode, bypass, rules: rules.flatMap((value) => {
    const result = []; let depth = 0; let start = 0;
    for (let index = 0; index <= value.length; index++) {
      if (value[index] === '(') depth++;
      else if (value[index] === ')') depth = Math.max(0, depth - 1);
      if (index === value.length || depth === 0 && /[,\s]/.test(value[index])) {
        if (index > start) result.push(value.slice(start, index));
        start = index + 1;
      }
    }
    return result;
  }) };
}

function claudeFullAccess(request, options, settings) {
  const mode = permissionMode(request);
  if (mode === 'full-access') return true;
  if (mode !== 'default') return false;
  options ??= permissionOptions(request.args);
  return options.bypass || (options.mode ?? (settings?.permissions?.disableBypassPermissionsMode === 'disable' ? undefined : settings?.permissions?.defaultMode)) === 'bypassPermissions';
}

export async function negotiateClaudeCommunication(context) {
  if (context.request.communication === false) return { supported: false };
  const capability = { supported: true, transport: 'mcp', passiveDelivery: 'turn-boundary' };
  const restrictions = permissionOptions(context.request.args);
  const server = `mcp__aw_parent_${context.request.run.id}`;
  const tools = [`${server}__send_parent`, `${server}__receive_parent`];
  let settings;
  if (restrictions.settings !== undefined) {
    try {
      const value = restrictions.settings.trim();
      const json = value.startsWith('{') ? value : new TextDecoder('utf-8', { fatal: true }).decode(await readLimited(path.resolve(context.request.workspace, value), 2 * 1024 * 1024, 'claudeSettingsInvalid'));
      settings = JSON.parse(json);
      if (!settings || Array.isArray(settings) || typeof settings !== 'object') throw new Error('Invalid settings.');
    } catch { fail('claudeSettingsInvalid', 'The explicit Claude --settings value must be a readable JSON object.'); }
    for (const kind of ['deny', 'ask']) {
      const rules = settings.permissions?.[kind];
      if (rules !== undefined && (!Array.isArray(rules) || rules.some((rule) => typeof rule !== 'string'))) fail('claudeSettingsInvalid', 'The explicit Claude --settings permissions.deny and permissions.ask must contain string rules.');
    }
    // Claude ignores settings-file MCP rules with input specifiers.
    restrictions.rules.push(...(settings.permissions?.deny ?? []));
  }
  // Claude's documented bare-name deny rules use full-name '*' matching and
  // also accept a bare MCP server name. Scoped input rules stay with Claude.
  // https://code.claude.com/docs/en/permissions#tool-name-wildcards
  const conflicts = [...restrictions.rules.map((rule) => ({ rule, kind: 'deny' })), ...(settings?.permissions?.ask ?? []).map((rule) => ({ rule, kind: 'ask' }))];
  for (const { rule, kind } of conflicts) {
    if (rule.includes('(')) continue;
    const pattern = new RegExp(`^${rule.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    if (rule === server || tools.some((tool) => pattern.test(tool))) {
      if (kind === 'deny') fail('communicationToolDenied', 'An explicit Claude rule denies an AW parent communication tool.');
      fail('communicationToolApprovalRequired', 'An explicit Claude rule requires approval for an AW parent communication tool.');
    }
  }
  context.claudeCommunicationFullAccess = claudeFullAccess(context.request, restrictions, settings);
  return capability;
}

function mergeAllowedTools(args, tools) {
  const kept = [], allowed = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    const equals = argument.indexOf('=');
    const option = equals < 0 ? argument : argument.slice(0, equals);
    if (option === '--allowedTools' || option === '--allowed-tools') {
      if (equals >= 0) allowed.push(argument.slice(equals + 1));
      else while (index + 1 < args.length && !args[index + 1].startsWith('-')) allowed.push(args[++index]);
    } else {
      kept.push(argument);
      if (equals < 0 && (claudeValueOptions.includes(option) || ['-d', '-n'].includes(option)) && index + 1 < args.length) kept.push(args[++index]);
    }
  }
  return [...kept, '--allowedTools', ...allowed, ...tools];
}

export function claudeArguments(request, mcpServer, { fullAccess } = {}) {
  const mode = permissionMode(request);
  checkArguments(request.args, {
    owned: ['--print', '-p', '--output-format', '--input-format', '--continue', '-c', '--resume', '-r', '--fork-session', '--from-pr', '--cloud', '--remote', '--environment', '--teleport', '--worktree', '-w', '--tmux', '--help', '-h', '--version', '-v', '--replay-user-messages', '--permission-prompt-tool', '--session-id'],
    commands: ['agents', 'auth', 'doctor', 'install', 'mcp', 'plugin', 'plugins', 'setup-token', 'update', 'upgrade'],
    short: { '-d': 'value', '-n': 'value' },
    values: claudeValueOptions,
    variadic: claudeVariadicOptions,
    booleans: ['--allow-dangerously-skip-permissions', '--bare', '--brief', '--chrome', '--dangerously-skip-permissions', '--disable-slash-commands', '--exclude-dynamic-system-prompt-sections', '--ide', '--include-hook-events', '--include-partial-messages', '--mcp-debug', '--no-chrome', '--no-session-persistence', '--strict-mcp-config', '--verbose'],
    onOption(option) {
      if (mode !== 'default' && ['--permission-mode', '--dangerously-skip-permissions'].includes(option)) rejectOption(option);
      if (request.execution.model !== undefined && option === '--model') rejectOption(option);
      if (request.execution.reasoningEffort !== undefined && option === '--effort') rejectOption(option);
    },
  });
  const args = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages', ...request.args];
  if (mode === 'auto') args.push('--permission-mode', 'auto');
  else if (mode === 'full-access') args.push('--dangerously-skip-permissions');
  if (request.execution.model !== undefined) args.push('--model', request.execution.model);
  if (request.execution.reasoningEffort !== undefined) args.push('--effort', request.execution.reasoningEffort);
  if (request.sessionId) args.push('--resume', request.sessionId);
  if (mcpServer) {
    const server = request.runtime?.communication?.serverName ?? `aw_parent_${request.run.id}`;
    args.push('--mcp-config', JSON.stringify({ mcpServers: { [server]: mcpServer } }));
    if (request.communication !== false && !(fullAccess ?? claudeFullAccess(request))) return mergeAllowedTools(args, [`mcp__${server}__send_parent`, `mcp__${server}__receive_parent`]);
  }
  return args;
}

export async function negotiateClaude(context) {
  claudeArguments(context.request);
  const executable = await negotiateExecutable(context, 'claude', [], { packageName: '@anthropic-ai/claude-code', binName: 'claude' });
  let communication = { supported: false };
  if (context.request.communication) {
    try { communication = await negotiateClaudeCommunication(context); }
    catch (error) {
      if (!['communicationToolDenied', 'communicationToolApprovalRequired'].includes(error.code)) throw error;
      context.diagnostics.push({ code: error.code, message: `${error.message} The task will continue with its original permission mode.` });
    }
  }
  const skipHistory = context.environment.CLAUDE_CODE_SKIP_PROMPT_HISTORY;
  const persistence = !context.request.args.includes('--no-session-persistence') && (!skipHistory || ['0', 'false'].includes(skipHistory.toLowerCase()));
  return { environment: { status: 'available' }, executable, capabilities: { communication, resume: { supported: persistence } } };
}

export async function executeClaude(context) {
  // Validate explicit options before allocating communication resources.
  claudeArguments(context.request);
  let backend, active = false, terminal, text = '', sessionId, model, scheduled = false;
  let draft = '', turnId;
  const settled = deferred();
  const acknowledgements = new Map();
  const maybeComplete = () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (!terminal || active || context.signal.aborted || context.hasPendingInput()) return;
      if (terminal.subtype !== 'success' || terminal.is_error) {
        void context.beginClosing('failed').then(() => settled.resolve()).catch(settled.reject);
        return;
      }
      void context.requestDrain('completed').then((closed) => { if (closed) settled.resolve(); }).catch(settled.reject);
    });
  };
  context.onInputSettled = maybeComplete;
  const sendInput = async (input, signal) => {
    if (signal?.aborted || context.signal.aborted) return { status: 'notSubmitted', code: 'runClosed' };
    const uuid = randomUUID();
    const acknowledgement = deferred();
    acknowledgements.set(uuid, acknowledgement);
    active = true;
    terminal = undefined;
    turnId = undefined;
    draft = '';
    text = '';
    try {
      await backend.write({ type: 'user', uuid, session_id: sessionId ?? '', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: input }] } });
      return await acknowledgement.promise;
    } catch {
      return { status: 'unknown', code: 'backendResponseUnknown' };
    } finally { acknowledgements.delete(uuid); maybeComplete(); }
  };
  const server = context.request.runtime?.communication?.serverName ?? `aw_parent_${context.request.run.id}`;
  // The worker holds turn-boundary inputs while a turn can still call receive_parent
  // and dispatches them only when this adapter signals idle after a verified result.
  const channel = await context.prepareCommunication({ submitInput: async ({ text: input }, { signal }) => {
    if (signal.aborted || context.signal.aborted) return { status: 'notSubmitted', code: 'runClosed' };
    return sendInput(collaborationInput(input), signal);
  }, instructionBindings: { sendTool: `mcp__${server}__send_parent`, receiveTool: `mcp__${server}__receive_parent` } });
  watchPermissionFallback(context);
  backend = await context.spawn(context.executable.command, [...(context.executable.args ?? []), ...claudeArguments(context.request, channel?.mcpServer, { fullAccess: context.claudeCommunicationFullAccess })]);
  const lines = backendLines((value) => {
    if (value.type === 'system' && value.subtype === 'init') {
      if (permissionMode(context.request) === 'auto' && value.permissionMode !== undefined && value.permissionMode !== 'auto') { context.abort('permissionModeUnavailable'); return; }
      if (typeof value.session_id !== 'string' || !value.session_id || sessionId && sessionId !== value.session_id || context.request.sessionId && context.request.sessionId !== value.session_id) { context.abort('backendSessionMismatch'); return; }
      sessionId = value.session_id;
      void context.emitBinding({ sessionId }).catch((error) => context.abort(error.code ?? 'backendSessionMismatch'));
      if (typeof value.model === 'string') model = value.model;
    } else if (value.type === 'user' && acknowledgements.has(value.uuid)) {
      turnId = value.uuid;
      void context.emitBinding({ turnId }).catch((error) => context.abort(error.code ?? 'channelWriteFailed'));
      acknowledgements.get(value.uuid).resolve({ status: 'submitted' });
    } else if (value.type === 'assistant') {
      context.generationStarted = true;
      if (active && value.parent_tool_use_id == null && Array.isArray(value.message?.content)) {
        const visible = value.message.content
          .filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text).join('');
        if (visible) {
          draft += visible;
          context.emitDraft(draft, { boundary: true });
        }
      }
    } else if (value.type === 'result') {
      if (typeof value.is_error !== 'boolean' || !Number.isSafeInteger(value.num_turns) || value.num_turns < 0 || typeof value.session_id !== 'string' || !value.session_id || typeof value.subtype !== 'string' || terminal && !active) { context.abort('backendOutputInvalid'); return; }
      if (sessionId && sessionId !== value.session_id) { context.abort('backendSessionMismatch'); return; }
      sessionId = value.session_id;
      void context.emitBinding({ sessionId }).catch((error) => context.abort(error.code ?? 'backendSessionMismatch'));
      terminal = value;
      active = false;
      if (value.num_turns > 0) context.generationStarted = true;
      text = typeof value.result === 'string' ? value.result : '';
      if (Buffer.byteLength(text) > LIMITS.outputBytes) { context.abort('adapterOutputTooLarge'); return; }
      if (value.subtype === 'success' && !value.is_error && value.num_turns > 0) context.emitAnswer(text, turnId);
      maybeComplete();
    } else if (value.type === 'control_request') {
      // Preserve the user's permission policy; never grant permission here.
      context.abort('backendApprovalRequired');
    }
  }, (code) => context.abort(code));
  backend.child.stdout.on('data', (chunk) => lines.push(chunk));
  backend.child.stdout.on('end', () => lines.end());
  backend.done.then(() => {
    for (const pending of acknowledgements.values()) pending.resolve({ status: 'unknown', code: 'backendResponseUnknown' });
  });
  context.onStop = async () => {
    try { await backend.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }); } catch { /* Actual exit is still required. */ }
    await backend.end();
  };
  await context.ready();
  if (context.signal.aborted) return { state: 'cancelled', code: context.errorCode, text: '' };
  context.generationStarted = null;
  // Initial prompt acceptance is not a parent delivery, but keep its rejection
  // observable. The readiness gate also prevents input before this first turn.
  const initial = sendInput(context.prompt);
  void initial.then((delivery) => { if (delivery.status !== 'submitted' && !terminal) context.abort(delivery.code); });
  await Promise.race([settled.promise, backend.done, context.stopped.promise, new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }))]);
  if (!backend.exited) await backend.end();
  await Promise.race([backend.done, context.stopped.promise]);
  const common = { text, ...(sessionId ? { sessionId } : {}), ...(model ? { model } : {}) };
  if (context.signal.aborted) return { ...common, state: 'unknown', code: context.errorCode };
  if (!terminal) return { ...common, state: 'unknown', code: 'serviceTerminalUnconfirmed' };
  if (terminal.is_error === true && terminal.subtype.startsWith('error_')) return { ...common, state: 'failed', code: 'backendFailed' };
  if (terminal.subtype !== 'success' || terminal.is_error || terminal.num_turns < 1 || backend.exitCode !== 0 || !text.trim()) return { ...common, state: 'unknown', code: 'serviceTerminalConflict' };
  return { ...common, state: 'completed' };
}

adapterMain(import.meta.url, { introspection: 'claude-code', negotiate: negotiateClaude, execute: executeClaude }, 'Claude Code Adapter v8\nUsage: node claude-code-v8.mjs\nReads one persistent v8 JSONL connection. Uses PATH claude with streaming input, private parent MCP tools, and service results.\nNormal configuration and permissions apply. No implicit approval, default execution deadline, or automatic retry.\n');
