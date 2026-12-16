#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { qualifiedId } from '../introspection/native-probes.mjs';
import { runProbeProcess } from '../introspection/process.mjs';
import { windowsJobExecutable } from '../runtime/windows-native.mjs';
import { fail, identifier, RuntimeError } from '../runtime/contracts.mjs';
import { analyzePiToolRestrictions, buildPiArgs, checkPiArguments, extractPiArgs } from './pi-arguments.mjs';
import { adapterMain, backendLines, collaborationInput, deferred, negotiateExecutable } from './common.mjs';

const piExecutable = context => negotiateExecutable(context, 'pi', [], { packageNames: ['@earendil-works/pi-coding-agent', 'pi'] });
const blockingUi = frame => frame.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(frame.method);

function toolNames(request) {
  const server = request.runtime?.communication?.serverName ?? `aw_parent_${request.run.id}`;
  return { sendTool: `${server}__send_parent`, receiveTool: `${server}__receive_parent` };
}

export async function negotiatePi(context) {
  checkPiArguments(context.request);
  const executable = await piExecutable(context);
  const { request } = context;
  const persistent = !request.args.includes('--no-session');
  const denied = request.communication && analyzePiToolRestrictions(request.args, Object.values(toolNames(request))).denied;
  if (denied) context.diagnostics.push({ code: 'communicationToolDenied', message: 'Pi tool restrictions disable parent communication.' });
  return { environment: { status: 'available' }, executable, capabilities: {
    communication: denied ? { supported: false } : { supported: true, transport: 'tool', passiveDelivery: 'in-turn' },
    resume: { supported: persistent }, recovery: { status: persistent ? 'enabled' : 'unsupported' },
  } };
}

// Match replies immediately. A notification can itself require an RPC call
// (notably get_entries), so it must never hold up the stdout decoder.
function piRpc(context, backend, onEvent = () => {}) {
  const pending = new Map();
  let serial = 0;
  const disconnect = () => {
    for (const { response } of pending.values()) {
      response.reject(new RuntimeError('backendResponseUnknown', 'Pi closed before confirming the request.'));
    }
    pending.clear();
  };
  const lines = backendLines((frame) => {
    if (context.signal.aborted) return;
    if (frame.type === 'extension_ui_request') {
      if (blockingUi(frame)) {
        void backend.write({ type: 'extension_ui_response', id: frame.id, cancelled: true }).catch(() => {});
        context.abort('backendInteractionRequired');
      }
      return;
    }
    if (frame.type !== 'response') return onEvent(frame);
    const request = pending.get(frame.id);
    if (!request || frame.command !== request.type || typeof frame.success !== 'boolean') {
      context.abort('backendOutputInvalid');
      return;
    }
    pending.delete(frame.id);
    request.response.resolve(frame);
  }, context.abort);
  backend.child.stdout.on('data', chunk => lines.push(chunk));
  backend.child.stdout.on('end', () => { lines.end(); disconnect(); });
  backend.done.then(disconnect);
  context.signal.addEventListener('abort', disconnect, { once: true });
  return async (type, params = {}) => {
    context.signal.throwIfAborted();
    const id = String(++serial);
    const response = deferred();
    pending.set(id, { type, response });
    try { await backend.write({ id, type, ...params }); }
    catch {
      pending.delete(id);
      fail('backendResponseUnknown', 'Pi did not confirm receipt.');
    }
    return response.promise;
  };
}

async function initializePi(context, call) {
  const { request } = context;
  const { success, data: state } = await call('get_state');
  if (!success || !identifier(state?.model?.provider) || !identifier(state.model.id)) {
    fail('backendModelUnavailable', 'Pi must have a configured model before starting.');
  }
  if (request.sessionId && state.sessionId !== request.sessionId) fail('backendSessionMismatch', 'Pi did not resume the requested session.');
  if (state.isStreaming) fail('backendInputUnavailable', 'Pi still has an active turn.');
  const level = request.execution.reasoningEffort;
  if (level !== undefined) {
    const reply = await call('get_available_thinking_levels');
    const levels = reply.data?.levels;
    if (!reply.success || !Array.isArray(levels) || !levels.includes(level) || state.thinkingLevel !== level ||
        (level !== 'off' && state.model.reasoning === false)) {
      fail('reasoningEffortUnsupported', 'Pi cannot use the requested thinking level with this model.');
    }
  }
  const bind = await turnBinder(context, call);
  if (!request.args.includes('--no-session')) await context.emitBinding({ sessionId: state.sessionId });
  return { model: qualifiedId(state.model.provider, state.model.id), bind };
}

async function submitPrompt(call, params, onStart) {
  try {
    const { success, data } = await call('prompt', params);
    if (!success || data?.disposition === 'handled') return { status: 'notSubmitted', code: 'backendInputRejected' };
    if (data?.disposition === 'started') onStart?.();
    if (['started', 'queued'].includes(data?.disposition)) return { status: 'submitted' };
  } catch { /* A broken pipe cannot prove non-delivery. */ }
  return { status: 'unknown', code: 'backendResponseUnknown' };
}

function assistantText(message) {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('');
}

// A snapshot can already contain the next user message when an earlier
// message_end is processed. Never advance the cursor past an unbound user.
async function turnBinder(context, call) {
  const boundIds = new Set();
  let lastLeafId;
  async function readEntries() {
    let response = await call('get_entries', lastLeafId ? { since: lastLeafId } : {});
    if (!response.success && lastLeafId) response = await call('get_entries');
    const { entries } = response.data ?? {};
    if (!response.success || !Array.isArray(entries)) fail('backendOutputInvalid', 'Pi did not return session entries.');
    return entries;
  }
  // A full snapshot after an incremental lookup fails can include both
  // historical messages and users already bound during this execution.
  if (context.request.sessionId) {
    const history = await readEntries();
    for (const entry of history) if (entry?.message?.role === 'user') boundIds.add(entry.id);
    lastLeafId = history.at(-1)?.id;
  }
  return async (message) => {
    const entries = await readEntries();
    const match = entries.find(entry => entry?.type === 'message' && entry.message?.role === 'user' &&
      !boundIds.has(entry.id) && entry.message.timestamp === message.timestamp &&
      JSON.stringify(entry.message.content) === JSON.stringify(message.content));
    if (!identifier(match?.id)) fail('backendOutputInvalid', 'Pi did not persist the user message.');
    lastLeafId = match.id;
    boundIds.add(match.id);
    context.signal.throwIfAborted();
    await context.emitBinding({ turnId: match.id });
    return match.id;
  };
}

const turnMessage = message => ['user', 'assistant', 'toolResult'].includes(message?.role);

function piEvents(context, bind, completed, turns, maybeDrain) {
  const blocks = new Map();
  let turnId, lastMessage;
  return async (frame) => {
    if (context.signal.aborted || turns.closing || (turns.active === 0 && !context.hasPendingInput())) return;
    if (frame.type === 'message_update') {
      const event = frame.assistantMessageEvent;
      const index = event?.contentIndex;
      if (event?.type === 'text_delta' && typeof event.delta === 'string') {
        blocks.set(index, (blocks.get(index) ?? '') + event.delta);
      } else if (event?.type === 'text_end' && typeof event.content === 'string') {
        blocks.set(index, event.content);
      } else return;
      if (turns.active === 1) context.emitDraft([...blocks.values()].join(''), { boundary: event.type === 'text_end' });
    } else if (frame.type === 'message_end') {
      if (!turnMessage(frame.message)) return;
      blocks.clear();
      lastMessage = frame.message;
      if (lastMessage.role === 'user' && context.sessionId) turnId = await bind(lastMessage);
      if (lastMessage.role === 'assistant' && turns.active === 1) context.emitDraft(assistantText(lastMessage), { boundary: true });
    } else if (frame.type === 'agent_settled') {
      const message = lastMessage;
      lastMessage = undefined;
      blocks.clear();
      // A boundary prompt may already have started while get_entries was pending.
      turns.active--;
      if (turns.active > 0) {
        turnId = undefined;
        return;
      }
      const text = assistantText(message);
      if (frame.aborted || message?.stopReason !== 'stop' || !text.trim()) {
        turns.closing = true;
        await context.beginClosing('failed');
        completed.resolve({ state: 'failed', code: 'backendFailed',
          message: frame.aborted ? 'Pi aborted the turn.' : 'Pi settled without a complete assistant answer.' });
        return;
      }
      context.emitAnswer(text, turnId);
      maybeDrain();
    }
  };
}

export async function executePi(context) {
  const { request, executable } = context;
  const accepted = deferred();
  const completed = deferred();
  // A boundary prompt can start a new turn before the old settlement has
  // finished binding. Drain only after every started turn has settled.
  const turns = { active: 1, closing: false };
  const maybeDrain = () => {
    if (turns.closing || turns.active !== 0 || context.hasPendingInput() || context.signal.aborted) return;
    void context.requestDrain('completed').then(closed => {
      if (closed) {
        turns.closing = true;
        completed.resolve({ state: 'completed' });
      }
    }).catch(completed.reject);
  };
  context.onInputSettled = maybeDrain;
  const names = toolNames(request);
  const channel = await context.prepareCommunication({
    instructionBindings: names,
    async submitInput({ text }) {
      if (!await accepted.promise || context.signal.aborted || turns.closing) return { status: 'notSubmitted', code: 'runClosed' };
      return submitPrompt(call, { message: collaborationInput(text), streamingBehavior: 'steer' }, () => { turns.active++; });
    },
  });
  const options = {};
  if (channel) {
    options.extensionPath = fileURLToPath(new URL('./pi-communication-extension.mjs', import.meta.url));
    options.commTools = Object.values(names);
    // launchBackend prefers a resolved shim environment. Keep both the host
    // process and the environment used for diagnostics free of bridge data.
    context.executable = { ...executable, env: { ...(executable.env ?? context.environment),
      AW_SUBAGENT_PI_BRIDGE: channel.script.args[2],
      AW_SUBAGENT_PI_SEND_TOOL: names.sendTool, AW_SUBAGENT_PI_RECEIVE_TOOL: names.receiveTool,
    } };
  }
  const backend = await context.spawn(executable.command, [...executable.args, ...buildPiArgs(request, options)]);
  let stopping;
  context.onStop = () => stopping ??= (async () => {
    // Both commands share the ordered write queue. Waiting for a reply to
    // clear_queue could prevent abort from reaching an unresponsive Pi.
    await backend.write({ id: 'clear', type: 'clear_queue' }).catch(() => {});
    await backend.write({ id: 'stop', type: 'abort' }).catch(() => {});
    await backend.end();
  })();
  let events = accepted.promise, handle;
  const call = piRpc(context, backend, (frame) => {
    events = events.then(() => context.generationStarted === true && handle(frame))
      .catch(() => context.abort('backendOutputInvalid'));
  });
  try {
    const { model, bind } = await initializePi(context, call);
    handle = piEvents(context, bind, completed, turns, maybeDrain);
    await context.ready();
    context.signal.throwIfAborted();
    context.generationStarted = null;
    const first = await submitPrompt(call, { message: context.prompt });
    if (first.status !== 'submitted') {
      if (first.status === 'notSubmitted') context.generationStarted = false;
      fail(first.code, 'Pi did not confirm a model turn for the initial prompt.');
    }
    context.generationStarted = true;
    accepted.resolve(true);
    const terminal = await Promise.race([completed.promise, backend.done, context.stopped.promise]);
    if (!backend.exited && !context.signal.aborted) await backend.end();
    await Promise.race([backend.done, context.stopped.promise]);
    if (!terminal || backend.exitCode !== 0) return { state: 'unknown', model, code: 'serviceTerminalUnconfirmed' };
    return { model, ...terminal };
  } finally {
    turns.closing = true;
    accepted.resolve(false);
    if (!backend.exited && context.signal.aborted) {
      void context.onStop().catch(() => {});
      await Promise.race([backend.done, context.stopped.promise]);
    } else if (!backend.exited) await backend.end();
  }
}

const ambiguous = { status: 'ambiguous', code: 'recoveryAmbiguous' };
const notFound = { status: 'not_found', code: 'recoveryNotFound' };

function recoverTurn({ entries, leafId }, turnId) {
  if (!Array.isArray(entries)) fail('backendOutputInvalid', 'Pi did not return session history.');
  const byId = new Map();
  for (const entry of entries) {
    if (!identifier(entry?.id) || byId.has(entry.id)) return ambiguous;
    byId.set(entry.id, entry);
  }
  if (!byId.has(turnId)) return notFound;

  // The persisted list can include siblings and abandoned branches. Walk
  // only the leaf's ancestors, checking for gaps, cycles and newer users.
  let matched = false, lastMessage;
  for (let id = leafId; id !== null;) {
    const entry = byId.get(id);
    if (!entry) return ambiguous;
    byId.delete(id);
    const message = entry.type === 'message' ? entry.message : undefined;
    if (id === turnId && message?.role !== 'user') return ambiguous;
    if (!matched && message?.role === 'user') {
      if (id !== turnId) return ambiguous;
      matched = true;
    }
    if (turnMessage(message)) lastMessage ??= message;
    id = entry.parentId;
  }
  if (!matched) return ambiguous;
  const incomplete = turnStatus => ({ status: 'incomplete', code: 'recoveryIncomplete', turnStatus });
  if (['user', 'toolResult'].includes(lastMessage?.role)) return incomplete('in_progress');
  if (lastMessage?.role !== 'assistant') return incomplete('unknown');
  switch (lastMessage.stopReason) {
    case 'stop': {
      const text = assistantText(lastMessage);
      return text.trim() ? { status: 'recovered', turnStatus: 'completed', text } : notFound;
    }
    case 'pending': case 'toolUse': case 'deferred': return incomplete('in_progress');
    case 'aborted': return incomplete('interrupted');
    case 'error': case 'length': return incomplete('failed');
    default: return incomplete('unknown');
  }
}

export async function recoverPi(context) {
  const { args, binding: { sessionId, turnId } } = context.request;
  if (args.includes('--no-session')) return { status: 'unsupported', code: 'recoveryUnsupported' };
  if (!turnId) return ambiguous;
  checkPiArguments({ args });
  const executable = await piExecutable(context);
  const argv = [...executable.args, '--mode', 'rpc', '--offline', '--no-extensions', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-mcp',
    ...extractPiArgs(args, ['--session-dir', '--agent-dir']), '--session', sessionId];

  // A missing session exits at startup. The one-shot probe owns the process
  // group from launch and drains bounded stderr even for very short runs.
  let expected = 'get_state';
  const result = await runProbeProcess({ ...executable, args: argv }, {
    cwd: context.request.workspace, env: context.environment, signal: context.signal,
    containment: process.platform === 'win32' ? { windowsJobExecutable } : {},
    gracefulStop: true, maxOutputBytes: 32 * 1024 * 1024, maxStderrBytes: 4096,
    input: JSON.stringify({ id: expected, type: expected }) + '\n',
    onLine(line, send) {
      const frame = JSON.parse(line);
      if (blockingUi(frame)) {
        send({ type: 'extension_ui_response', id: frame.id, cancelled: true });
        fail('backendInteractionRequired', 'Pi requested interaction during recovery.');
      }
      if (frame.type !== 'response') return;
      if (frame.id !== expected || frame.command !== expected || frame.success !== true) {
        fail('recoveryFailed', 'Pi could not read the requested session.');
      }
      if (expected === 'get_entries') return recoverTurn(frame.data, turnId);
      if (frame.data?.sessionId !== sessionId) return ambiguous;
      expected = 'get_entries';
      send({ id: expected, type: expected });
    },
  });
  if (!result.result && result.code !== 0 && /no session found/i.test(result.stderr ?? '')) return notFound;
  if (result.code !== 0 || !result.result) fail('recoveryFailed', 'Pi did not complete the session read.');
  return result.result;
}

const help = 'Pi Adapter v8\nUsage: node pi-v8.mjs\nReads Adapter v8 JSONL and uses Pi RPC with the configured tools and project trust.\n';
adapterMain(import.meta.url, { introspection: 'pi', negotiate: negotiatePi, execute: executePi, recover: recoverPi }, help);
