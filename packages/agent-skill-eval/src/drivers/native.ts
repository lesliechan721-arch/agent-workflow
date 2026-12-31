import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import { compactSession } from './compaction.js';
import { outputSchema } from '../schemas.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertNoParentSegmentDivergence, ensure, envAliasesMatch, envValue, EvalError, save, safePath, validateNativeIsolation,
} from '../common.js';
import type { EvalDriverEvent, EvalSession, EvalSessionRequest } from '../types.js';
import { redactor } from '../runner/environment.js';
import { sumUsage } from '../metrics/index.js';
import { validateModelOptions } from '../validate.js';
import { connect, type Channel, type Closure } from './process.js';
import { nativeSkill, pendingSkills, usage } from './events.js';
import { admitClaude, claudeUser, verifiedClaudeTools } from './claude.js';
import { getDriverCapabilities } from './capabilities.js';
import { openRollout } from './codex-rollout.js';

type Native = 'codex' | 'claude' | 'pi';
function hasCodexOutputSchemaFlag(extraArgs?: readonly string[]): boolean {
  return Boolean(extraArgs?.some((arg) => arg === '--output-schema' || arg.startsWith('--output-schema=')));
}
export async function nativeSession(id: Native, r: EvalSessionRequest): Promise<EvalSession> {
  validateModelOptions(r);
  const scrub = r.scrub ?? redactor();
  function diagnostic(code: string, value: unknown): EvalDriverEvent {
    const message = Array.isArray(value) ? value.filter((v) => typeof v === 'string').join(' ') : value;
    return {
      type: 'diagnostic',
      code: id + '.' + code,
      message: scrub(typeof message === 'string' && message.trim() ? message : id + ' ' + code),
    };
  }
  const profile = getDriverCapabilities({ driver: id });
  const judge = r.toolPolicy === 'zero-tool';
  const { root, home } = validateNativeIsolation(r.isolation?.ephemeralAuthDir, r.isolation?.trialHomeDir, r.env);
  await assertNoParentSegmentDivergence(root, 'isolated auth directory');
  await assertNoParentSegmentDivergence(home, 'isolated home');
  const promptArgs: string[] = [];
  const writableSubject = !judge && r.sandbox !== 'read-only';
  const instructions = writableSubject && profile.instructionsInjection === 'native' ? r.instructions : undefined;
  const rules = writableSubject && id === 'codex' ? r.codexRules : undefined;
  const expected = path.join(root, 'codex');
  const codexHome = id === 'codex' ? envValue(r.env, 'CODEX_HOME') : undefined;
  if (id === 'codex' && (rules?.length || instructions)) {
    ensure(codexHome === expected && (path.sep !== '\\' || envAliasesMatch(r.env, 'CODEX_HOME', expected)),
      'isolated CODEX_HOME');
  }
  const rollout = codexHome === expected ? await openRollout(codexHome, r) : undefined;
  if (rules?.length) {
    const dir = await safePath(expected, 'rules');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const { name, content } of rules) {
      ensure(name.endsWith('.rules') && !name.includes('/'), 'Codex rule filename');
      await fs.writeFile(await safePath(dir, name), content, { flag: 'wx', mode: 0o600 });
    }
  }
  if (instructions) {
    const file = id === 'codex' ? path.join(expected, 'AGENTS.md') : path.join(root, 'instructions.md');
    if (id !== 'codex') promptArgs.push(id === 'claude' ? '--append-system-prompt-file' : '--append-system-prompt', file);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, instructions, { flag: 'wx', mode: 0o600 });
  }
  const settings = path.join(root, 'settings.json');
  const configured = id === 'claude' && (await fs.stat(settings).catch(() => null));
  const shared = id === 'claude' && (await fs.stat(path.join(root, 'host-shared')).catch(() => null));
  const readonly = profile.readonlyFsEnforced === 'enforced' && (judge || r.sandbox === 'read-only');
  const caps: EvalSession['runtimeCapabilities'] = {
    actualIsolation: id === 'claude' ? (shared ? 'host-shared' : 'project-only') : 'strict',
    actualJudgeSafety: readonly || judge ? profile.judgeSafety : 'none',
    readonlyFsEnforced: readonly ? profile.readonlyFsEnforced : 'none',
    toolTrace: 'complete',
    skillLoadObservability: 'complete',
    model: null,
  };
  let sessionId: string | null = null;
  let turnIndex = 0;
  let active: Promise<Channel> | undefined;
  let initialized: Channel | undefined;
  let last: Closure = { cleanupConfirmed: true, diagnostics: [], exitCode: null, signal: null };
  let previous: Channel | undefined;
  async function finish(pipe: Channel) {
    const result = await pipe.close();
    if (previous === pipe) return;
    previous = pipe;
    last = {
      ...result,
      cleanupConfirmed: last.cleanupConfirmed && result.cleanupConfirmed,
      diagnostics: [...last.diagnostics, ...result.diagnostics],
    };
  }
  let closed = false;
  const controller = new AbortController();
  const close = async () => {
    closed = true;
    controller.abort();
    if (initialized) await finish(initialized);
    const pipe = await active?.catch(() => undefined);
    if (pipe) await finish(pipe);
    return last;
  };
  async function args(schema?: Record<string, unknown>, compact = false) {
    const model = r.model ? ['--model', r.model] : [];
    const extra = judge || readonly ? [] : (r.extraArgs ?? []);
    if (id === 'codex') {
      if (compact) return ['app-server', '--listen', 'stdio://'];
      const tomlString = (value: string) => JSON.stringify(value).replaceAll('\x7f', '\\u007f');
      const format: string[] = [];
      if (schema) {
        const file = path.join(root, 'output-schema.json');
        await save(file, schema);
        format.push('--output-schema', file);
      }
      const mode = readonly ? 'read-only' : 'workspace-write';
      const writableRoots: string[] = [];
      if (!readonly) {
        const cwdReal = await fs.realpath(r.cwd).catch(() => path.resolve(r.cwd));
        const gitDir = path.join(cwdReal, '.git');
        const gitStat = await fs.lstat(gitDir).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
          return undefined;
        });
        if (!gitStat || gitStat.isDirectory()) {
          writableRoots.push('-c', 'sandbox_workspace_write.writable_roots=[' + tomlString(gitDir) + ']');
        }
      }
      const effort = r.effort ? ['-c', 'model_reasoning_effort=' + tomlString(r.effort)] : [];
      return [
        'exec',
        ...(sessionId ? ['resume', '-c', 'sandbox_mode=' + tomlString(mode)] : ['-s', mode]),
        '-c',
        'approval_policy="never"',
        ...writableRoots,
        '--skip-git-repo-check',
        '--json',
        ...format,
        ...model,
        ...effort,
        ...extra,
        ...(sessionId ? [sessionId] : []),
        '-',
      ];
    }
    if (id === 'pi') {
      const piAgentDir = envValue(r.env, 'PI_CODING_AGENT_DIR');
      ensure(piAgentDir, 'Pi agent directory');
      return [
        '--mode',
        ...(compact ? ['rpc'] : ['json', '-p']),
        '--session',
        path.join(root, 'session.jsonl'),
        '--agent-dir',
        piAgentDir,
        '--no-extensions',
        '--no-mcp',
        '--no-context-files',
        ...promptArgs,
        '--no-prompt-templates',
        '--no-skills',
        ...(judge
          ? ['--no-tools']
          : r.sandbox === 'read-only' ? ['--tools', 'read']
          : r.isolation?.disableSkills
            ? []
            : (r.isolation?.skillDirs ?? []).flatMap((d) => ['--skill', d])),
        ...model,
        ...(r.effort ? ['--thinking', r.effort] : []),
        ...extra,
      ];
    }
    return [
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--setting-sources',
      'project',
      '--strict-mcp-config',
      ...promptArgs,
      ...(configured ? ['--settings', settings] : []),
      ...(sessionId ? ['--resume', sessionId] : []),
      ...(judge
        ? ['--bare', '--tools', '', '--disable-slash-commands', '--input-format', 'stream-json']
        : r.sandbox === 'read-only' ? ['--tools', 'Read', '--allowedTools', 'Read']
        : r.permissionMode === 'auto'
          ? ['--permission-mode', 'acceptEdits']
          : []),
      ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
      ...model,
      ...(r.effort ? ['--effort', r.effort] : []),
      ...extra,
    ];
  }
  async function start(signal: AbortSignal | undefined, schema?: Record<string, unknown>) {
    const pipe = await connect([id, ...(await args(schema))], { ...r, signal }, r.scrub);
    if (judge && id === 'claude') {
      try {
        const exposedTools = await admitClaude(pipe, signal);
        Object.assign(caps, { exposedTools });
      } catch (error) {
        Object.assign(caps, { actualJudgeSafety: 'advisory' });
        await finish(pipe);
        if (!last.cleanupConfirmed) throw new EvalError('processCleanupUnconfirmed');
        if (error instanceof EvalError && error.code === 'driverClosed') {
          const status = last.signal ?? last.exitCode ?? 'unknown status';
          throw new EvalError(error.code, scrub([error.message, ...last.diagnostics, 'Claude exited with ' + status].join(' ')));
        }
        throw error;
      }
    }
    return pipe;
  }

  function operationSignal(signal?: AbortSignal) {
    return AbortSignal.any([controller.signal, ...(r.signal ? [r.signal] : []), ...(signal ? [signal] : [])]);
  }

  // Keep ownership through startup, rollout enrichment and the last yielded event.
  function exclusive<Args extends unknown[]>(operation: (...args: Args) => AsyncIterable<EvalDriverEvent>) {
    return async function* (...args: Args) {
      ensure(!closed && !active, 'session state');
      try {
        yield* operation(...args);
      } finally {
        active = undefined;
      }
    };
  }

  // Admission must finish before structuredSession even reads the evidence.
  if (judge) initialized = await start(r.signal, r.outputSchema ?? outputSchema('judge'));
  return {
    get sessionId() {
      return sessionId;
    },
    runtimeCapabilities: caps,
    close,
    interrupt: async () => {
      await close();
    },
    compact: exclusive(async function* (options?: { signal?: AbortSignal }): AsyncGenerator<EvalDriverEvent> {
      const signal = operationSignal(options?.signal);
      let pipe: Channel | undefined;
      let events: EvalDriverEvent[];
      try {
        signal.throwIfAborted();
        if (judge || !turnIndex || typeof sessionId !== 'string' || !sessionId.trim() ||
            (id === 'codex' && codexHome !== expected) ||
            (id === 'pi' && envValue(r.env, 'PI_CODING_AGENT_DIR') !== path.join(root, 'pi')))
          throw new EvalError('compactionFailed', 'Start a turn in an isolated subject session first.');
        active = args(undefined, true).then(argv => connect([id, ...argv], { ...r, signal }, scrub));
        pipe = await active;
        signal.throwIfAborted();
        events = await compactSession(id, pipe, sessionId, turnIndex);
      } catch (error) {
        if (error instanceof ProviderProcessCleanupError || error instanceof EvalError &&
          ['processCleanupUnconfirmed', 'compactionFailed'].includes(error.code)) throw error;
        throw new EvalError('compactionFailed', 'Check the session, timeout and driver protocol.');
      } finally {
        if (pipe) await finish(pipe);
        if (!last.cleanupConfirmed) throw new EvalError('processCleanupUnconfirmed');
      }
      if (signal.aborted) throw new EvalError('compactionFailed');
      yield* events;
    }),
    sendTurn: exclusive(async function* (input, options): AsyncGenerator<EvalDriverEvent> {
      if (turnIndex && !sessionId && id !== 'pi') throw new EvalError('missingSessionId');
      const signal = operationSignal(options?.signal);
      active = initialized ? Promise.resolve(initialized) : start(signal, r.outputSchema ?? options?.outputSchema);
      const pipe = await active;
      initialized = undefined;
      const cancel = () => {
        void pipe.close();
      };
      signal.addEventListener('abort', cancel, { once: true });
      turnIndex++;
      let finalText = '';
      let structuredOutput: unknown;
      let done = false;
      let failed = false;
      let complete = true;
      let tokens = {};
      const calls = new Map<string, Extract<EvalDriverEvent, { type: 'tool_call' }>>();
      const execCalls: typeof calls = new Map();
      let hasCommand = false;
      const builtins = new Set<string>();
      // Keep stdout ordering while waiting for missing built-in arguments and results.
      let deferred: EvalDriverEvent[] | undefined;
      function* emit(...events: EvalDriverEvent[]) {
        if (deferred) deferred.push(...events);
        else yield* events;
      }
      const skills = pendingSkills(turnIndex);
      try {
        signal.throwIfAborted();
        pipe.write(judge && id === 'claude' ? claudeUser(input) + '\n' : input, true);
        for (;;) {
          const line = await pipe.read();
          if (line === null) break;
          if (!line.trim()) continue;
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            complete = false;
            continue;
          }
          const { type, item, message } = event;
          // Resume must continue the original conversation, including on the first turn after compaction.
          const reportedId: unknown = id === 'codex' ? event.thread_id
            : id === 'claude' ? event.session_id : type === 'session' ? event.id : undefined;
          if (reportedId !== undefined) {
            if (sessionId !== null && reportedId !== sessionId) {
              failed = true;
              yield diagnostic('sessionMismatch', 'Driver returned a different session. Check resume support.');
              break;
            }
            if (typeof reportedId === 'string' && reportedId.trim()) sessionId ??= reportedId;
          }
          const observed = message?.model ?? event.model;
          if (typeof observed === 'string') Object.assign(caps, { model: observed });
          let text: string | undefined;
          const tools: {
            callId: string;
            name: string;
            input: unknown;
            output?: unknown;
            result?: boolean;
            builtinExec?: boolean;
            isError?: boolean;
          }[] = [];
          if (id === 'codex') {
            if (type === 'turn.completed') {
              done = true;
              tokens = usage(event.usage, id);
            }
            if (type === 'turn.failed' || type === 'error') {
              failed = true;
              yield diagnostic(type, event.error?.message ?? event.error ?? message);
            }
            if (type === 'item.completed' && item?.type === 'agent_message') text = item.text;
            if (type === 'item.completed' && item?.type === 'reasoning')
              yield* emit({ type: 'thinking_delta', text: item.text, turnIndex });
            if (
              item &&
              ['item.started', 'item.completed'].includes(type) &&
              [
                'command_execution',
                'mcp_tool_call',
                'file_change',
                'web_search',
                'tool_call',
                'collab_tool_call',
                'dynamic_tool_call',
              ].includes(item.type)
            ) {
              const builtin = item.type === 'tool_call';
              if (builtin) builtins.add(item.tool);
              const builtinExec = builtin && item.tool === 'exec';
              if (item.type === 'command_execution') hasCommand = true;
              if (builtin || item.type === 'collab_tool_call') deferred ??= [];
              const args = item.type === 'collab_tool_call'
                ? Object.fromEntries(['prompt', 'receiver_thread_ids', 'agents_states', 'arguments']
                  .filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]))
                : item.arguments ?? (builtin ? {} : { command: item.command, changes: item.changes });
              const started = (builtinExec ? execCalls : calls).get(item.id);
              if (started && (builtin || item.type === 'collab_tool_call') &&
                  typeof args === 'object' && typeof started.input === 'object')
                started.input = { ...started.input, ...args };
              const error = item.status === 'failed' || !!item.exit_code || !!item.isError || !!item.result?.isError;
              tools.push({
                callId: item.id,
                builtinExec,
                name: item.tool ?? item.type,
                input: args,
                result: type === 'item.completed',
                output: item.aggregated_output ?? item.result,
                isError: item.tool === 'view_image' && !error && !item.status ? undefined : error,
              });
            }
          } else if (id === 'pi') {
            if (type === 'message_end' && message?.role === 'user') {
              const content = message.content;
              const text = Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : content;
              const load = nativeSkill('pi', text, input, r, turnIndex);
              if (load) yield load;
            }
            if (type === 'agent_end') done = true;
            if (type === 'error' || type === 'agent_error') {
              failed = true;
              yield diagnostic(type, event.error?.message ?? event.errorMessage ?? event.error ?? message);
            }
            if (type === 'message_end' && message?.role === 'assistant') {
              const content = message.content ?? [];
              text = content
                .filter((v: { type: string }) => v.type === 'text')
                .map((v: { text: string }) => v.text)
                .join('');
              tokens = sumUsage([tokens, usage(message.usage, id)]);
              if (['error', 'aborted'].includes(message.stopReason)) {
                failed = true;
                yield diagnostic(message.stopReason, message.errorMessage ?? text);
              }
              for (const block of content)
                if (block.type === 'thinking') yield { type: 'thinking_delta', text: block.thinking, turnIndex };
            }
            if (['tool_execution_start', 'tool_execution_end'].includes(type))
              tools.push({
                name: event.toolName ?? calls.get(event.toolCallId)?.name,
                callId: event.toolCallId,
                input: event.args,
                result: type.endsWith('_end'),
                output: event.result,
                isError: event.isError,
              });
          } else {
            if ((type === 'system' && event.subtype === 'compact_boundary') ||
                (type === 'result' && !event.is_error && event.num_turns === 0)) {
              failed = true;
              yield diagnostic('missingTurn', 'Expected a conversation turn. Use a scripted compact action for compaction.');
              break;
            }
            if (type === 'system' && event.subtype === 'init') {
              Object.assign(caps, { discoveredSkills: event.skills, exposedTools: event.tools });
              if (judge) {
                try {
                  verifiedClaudeTools(event);
                } catch (error) {
                  Object.assign(caps, { actualJudgeSafety: 'advisory' });
                  throw error;
                }
              }
            }
            if (type === 'assistant' || type === 'user')
              for (const block of message?.content ?? []) {
                if (type === 'assistant' && block.type === 'text') text = (text ?? '') + block.text;
                if (block.type === 'thinking') yield { type: 'thinking_delta', text: block.thinking, turnIndex };
                if (block.type === 'tool_use' && block.name !== 'StructuredOutput')
                  tools.push({ name: block.name, input: block.input, callId: block.id });
                if (type === 'user' && block.type === 'tool_result') {
                  yield {
                    type: 'tool_result',
                    turnIndex,
                    name: 'tool_result',
                    callId: block.tool_use_id,
                    output: block.content,
                    isError: block.is_error,
                  };
                  yield* skills.finish(block.tool_use_id, block.is_error, block.content, r.expectedSkillContent);
                }
              }
            if (type === 'result') {
              done = true;
              if (event.is_error) {
                failed = true;
                yield diagnostic(type, event.result || event.errors || event.error?.message || event.subtype);
              }
              structuredOutput = event.structured_output;
              finalText = event.result ?? finalText;
              tokens = usage({ ...event.usage, total_cost_usd: event.total_cost_usd }, id);
            }
          }
          if (text) {
            const accumulateCodexText =
              id === 'codex' &&
              writableSubject &&
              !r.outputSchema &&
              !options?.outputSchema &&
              !hasCodexOutputSchemaFlag(r.extraArgs);
            finalText = accumulateCodexText && finalText ? finalText + '\n\n' + text : text;
            yield* emit({ type: 'text_delta', turnIndex, text });
          }
          for (const { name, input: args, callId, result, output, isError, builtinExec } of tools) {
            if (!callId || !name) {
              complete = false;
              continue;
            }
            const byId = builtinExec ? execCalls : calls;
            if (!byId.has(callId)) {
              const call = { type: 'tool_call', callId, name, input: args, turnIndex } as const;
              byId.set(callId, call);
              yield* emit(call);
            }
            if (!builtinExec) skills.observe(callId, name, args);
            if (result) {
              yield* emit({ type: 'tool_result', callId, name, output, isError, turnIndex });
              if (!builtinExec) yield* emit(...skills.finish(callId, isError, output, r.expectedSkillContent));
            }
          }
        }
      } finally {
        signal.removeEventListener('abort', cancel);
        await finish(pipe);
      }
      // Inspect merged stdout arguments before rollout enrichment can fill an empty placeholder.
      if (hasCommand && deferred && execCalls.size) {
        deferred = deferred.filter(e => {
          if ((e.type !== 'tool_call' && e.type !== 'tool_result') || e.name !== 'exec') return true;
          const args = execCalls.get(e.callId)?.input;
          return !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length > 0;
        });
      }
      if (rollout) {
        try {
          const loads = await rollout(sessionId, turnIndex, input, deferred ?? [], builtins);
          yield* loads;
        } catch {
          complete = false;
          yield diagnostic('rollout', 'Incomplete Codex session evidence');
        }
      }
      if (deferred) yield* deferred;
      if (last.exitCode !== 0 && !signal.aborted)
        yield diagnostic('exit', id + ' exited with ' + (last.signal ?? last.exitCode ?? 'unknown status'));
      yield { type: 'usage', ...tokens };
      const ok = done && !failed && last.cleanupConfirmed && last.exitCode === 0 && !signal.aborted;
      const callsComplete = complete && !skills.hasPending();
      yield {
        type: 'turn_end',
        turnIndex,
        finalText,
        structuredOutput,
        streamComplete: ok && callsComplete,
        observedToolTrace: complete ? 'complete' : 'partial',
        observedSkillLoadObservability: callsComplete && !skills.hasObservabilityGap() ? 'complete' : 'partial',
        stopReason: ok ? 'completed' : signal.aborted ? 'cancelled' : 'failed',
      };
    }),
  };
}
