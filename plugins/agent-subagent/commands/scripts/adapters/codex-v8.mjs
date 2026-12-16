#!/usr/bin/env node
import path from 'node:path';
import { ADAPTER_PROTOCOL_VERSION, fail, LIMITS, RuntimeError, redact, redactionNeedles, answerText, object, identifier } from '../runtime/contracts.mjs';
import { mapHookState } from './codex-hooks.mjs';
import { resolveCodexExecutable } from './codex-executable.mjs';
import { assertNoReparsePath, resolveSafeCommand } from '../runtime/platform.mjs';
import { adapterMain, backendLines, collaborationInput, deferred } from './common.mjs';
import { checkCodexArguments } from './codex-arguments.mjs';
import { permissionMode, watchPermissionFallback } from './permission-mode.mjs';

export { checkCodexArguments };

/** Profile and explicit options are merged once before choosing their phase. */
export async function codexConfiguration(request, environment = process.env, diagnostics = []) {
  if (!request.codex || !['auto', 'cli', 'app'].includes(request.codex.cliSource) || typeof request.codex.bypassHookTrust !== 'boolean') fail('adapterProtocolInvalid', 'Codex requires an explicit CLI source and hook bypass setting.');
  const { readCodexConfiguration, splitConfiguration, buildCodexLaunchArgs } = await import('./codex-profile.mjs');
  const { merged, defaults, raw, extras, ephemeral, profilePath } = await readCodexConfiguration(request.args, {
    profile: request.codex.profile, serviceTier: request.codex.serviceTier, workspace: request.workspace, environment, diagnostics,
    privateMcpServer: request.communication !== false && request.run ? `aw_parent_${request.run.id}` : undefined,
    permissionMode: permissionMode(request),
    model: request.execution?.model, reasoningEffort: request.execution?.reasoningEffort,
  });
  const thread = { cwd: request.workspace, ...(ephemeral ? { ephemeral: true } : {}) };
  const turn = {};
  if (permissionMode(request) === 'auto') { merged.approval_policy = 'on-request'; merged.approvals_reviewer = 'auto_review'; }
  else if (permissionMode(request) === 'full-access') { merged.approval_policy = 'never'; merged.sandbox_mode = 'danger-full-access'; }
  const { model, reasoningEffort } = request.execution ?? {};
  if (request.codex.serviceTier !== undefined) merged.service_tier = request.codex.serviceTier;
  if (model !== undefined) merged.model = model;
  if (reasoningEffort !== undefined) {
    merged.model_reasoning_effort = reasoningEffort;
    turn.effort = reasoningEffort;
  }
  if (Object.hasOwn(merged, 'model')) { thread.model = merged.model; delete merged.model; }
  const split = splitConfiguration(merged, { diagnostics });
  thread.config = { ...split.thread, bypass_hook_trust: request.codex.bypassHookTrust };
  if (request.codex.bypassHookTrust) diagnostics.push({ code: 'hookTrustBypassed', field: 'codexBypassHookTrust', message: 'Hook trust is bypassed for this thread, including other native hook sources. Disabled hooks and managed restrictions remain in force.' });
  // Source-state mapping runs after JSON routing; retain its metadata in the
  // same representation so unknown state members cannot reintroduce BigInts.
  const jsonHooks = (hooks) => hooks === undefined ? undefined : splitConfiguration({ hooks }, { diagnostics }).thread.hooks;
  return { argv: buildCodexLaunchArgs({ launch: split.launch, extras }), thread, turn, startupMcp: Object.hasOwn(split.launch, 'mcp_servers'), profilePath, profileHooks: jsonHooks(defaults.hooks), rawHooks: jsonHooks(raw.hooks) };
}

// The worker may replace every single byte with "[redacted]" for envFrom.
const summaryBytes = Math.floor(LIMITS.messageBytes / Buffer.byteLength('[redacted]'));

function countOccurrences(text, needle) {
  let count = 0;
  for (let index = 0; (index = text.indexOf(needle, index)) !== -1; index += needle.length) count += 1;
  return count;
}

function codexFailureMessage(error, environment = {}, { rpc = false } = {}) {
  const info = error?.codexErrorInfo;
  // Codex also uses externally tagged variants. Never stringify their payloads or RPC data.
  const kind = object(info) ? info.type ?? Object.keys(info)[0] : info;
  const tags = (rpc ? [error?.code] : [kind, error?.type, error?.code])
    .filter((value) => Number.isSafeInteger(value) || typeof value === 'string' && /^[\w.-]{1,64}$/.test(value));
  const reason = typeof error === 'string' ? error : error?.message;
  const details = !rpc && typeof error?.additionalDetails === 'string' ? error.additionalDetails : undefined;
  const parts = [...new Set(tags)];
  // A bare opaque RPC value can be a rejected configuration token.
  if (typeof reason === 'string') parts.push(rpc && /^[\w+/=-]{16,}$/.test(reason.trim()) ? '[redacted]' : reason);
  if (details) parts.push(details);
  const raw = parts.join(' ');
  // Only the worker knows which ordinary environment names came from envFrom.
  // Until clipping is necessary, protect values that folding, built-in patterns,
  // or common.mjs wire redaction would otherwise rewrite partially.
  const matchEntries = [];
  const seenValues = new Set();
  for (const value of Object.values(environment)) {
    if (typeof value !== 'string' || value.length <= 1 || seenValues.has(value)) continue;
    const needles = redactionNeedles({}, [value]).filter((needle) => raw.includes(needle));
    if (needles.length === 0) continue;
    seenValues.add(value);
    matchEntries.push({
      value,
      rawCounts: needles.map((needle) => [needle, countOccurrences(raw, needle)]),
    });
  }
  const matches = matchEntries.map((entry) => entry.value);
  const protectedSet = new Set(matches.filter((value) => /[\s\p{Cc}\p{Bidi_Control}]/u.test(value)));
  const format = (values) => redact(raw, environment, values).toWellFormed().replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim();
  const wireText = (summary) => {
    const wire = redact(summary, environment);
    return rpc ? redact(wire, environment) : wire;
  };
  let message = format([...protectedSet]);
  while (message && protectedSet.size < matchEntries.length) {
    const wire = wireText(message);
    let grew = false;
    for (const entry of matchEntries) {
      if (protectedSet.has(entry.value)) continue;
      if (entry.rawCounts.some(([needle, count]) => countOccurrences(wire, needle) < count)) {
        protectedSet.add(entry.value);
        grew = true;
      }
    }
    if (!grew) break;
    message = format([...protectedSet]);
  }
  message ||= (rpc ? 'The backend rejected the request.' : undefined);
  if (!message) return;

  // Buffer.write stops at a complete UTF-8 character. Check common's extra
  // redaction passes too, in case a short secret matches the marker itself.
  const buffer = Buffer.alloc(summaryBytes);
  let safeToClip = protectedSet.size === matches.length;
  for (let limit = summaryBytes; limit > 0; limit = Math.floor(limit / 2)) {
    // Redaction can expand the text, and wire checks can shrink the budget.
    // Rebuild from the intact input before the first cut, then recheck its size.
    if (!safeToClip && Buffer.byteLength(message) > limit) {
      message = format(matches);
      safeToClip = true;
    }
    const clipped = Buffer.byteLength(message) > limit;
    const length = buffer.write(message, 0, clipped ? Math.max(0, limit - 3) : limit, 'utf8');
    const summary = buffer.toString('utf8', 0, length) + (clipped ? '…' : '');
    const wire = redact(summary, environment);
    if (Buffer.byteLength(wire) <= summaryBytes && (!rpc || Buffer.byteLength(redact(wire, environment)) <= summaryBytes)) return summary;
  }
}

function createRpc(backend, context, onNotification) {
  const waiting = new Map();
  let next = 0;
  const lines = backendLines((value) => {
    if (Object.hasOwn(value, 'id') && !value.method) {
      const pending = waiting.get(value.id);
      if (!pending) { context.abort('backendOutputInvalid'); return; }
      waiting.delete(value.id);
      if (value.error) {
        const message = codexFailureMessage(value.error, context.environment, { rpc: true });
        pending.reject(Object.assign(new RuntimeError('backendRequestRejected', message), { rpcError: value.error }));
      } else if (Object.hasOwn(value, 'result')) {
        try {
          pending.onResult?.(value.result);
          pending.resolve(value.result);
        } catch (error) { pending.reject(error); }
      }
      else pending.reject(Object.assign(new Error('Invalid backend response.'), { code: 'backendOutputInvalid' }));
    } else if (value.method && Object.hasOwn(value, 'id')) {
      if (context.request.type === 'recover') { context.abort('backendInteractionRequired'); return; }
      // User approvals belong to the user. There is no implicit approval from
      // parent collaboration input, and this adapter has no approval UI.
      void backend.write({ id: value.id, error: { code: -32000, message: 'The external adapter cannot answer interactive approvals or user questions.' } }).catch(() => {});
      context.abort(value.method.includes('Approval') ? 'backendApprovalRequired' : 'backendInteractionRequired');
    } else if (typeof value.method === 'string') onNotification(value.method, value.params ?? {});
    else context.abort('backendOutputInvalid');
  }, (code) => context.abort(code));
  backend.child.stdout.on('data', (chunk) => lines.push(chunk));
  backend.child.stdout.on('end', () => lines.end());
  backend.done.then(() => {
    for (const pending of waiting.values()) pending.reject(Object.assign(new Error('The backend closed before its response.'), { code: 'backendResponseUnknown' }));
    waiting.clear();
  });
  return {
    async call(method, params, onResult) {
      if (backend.exited) throw Object.assign(new Error('The backend has exited.'), { code: 'backendResponseUnknown' });
      const id = ++next;
      const pending = deferred();
      waiting.set(id, { ...pending, onResult });
      try { await backend.write({ id, method, params }); }
      catch (error) { waiting.delete(id); pending.reject(error); throw error; }
      return pending.promise;
    },
    notify: (method, params = {}) => backend.write({ method, params }),
  };
}

async function initialize(rpc) {
  await rpc.call('initialize', { clientInfo: { name: 'aw-subagent', version: String(ADAPTER_PROTOCOL_VERSION) }, capabilities: {} });
  await rpc.notify('initialized');
}

function finalAgentMessage(...itemLists) {
  for (const phase of ['final_answer', null]) {
    for (const items of itemLists) {
      const message = items.findLast((item) => item?.type === 'agentMessage' && (item.phase ?? null) === phase
        && typeof item.text === 'string' && item.text.trim());
      if (message) return message.text;
    }
  }
}

async function* readPages(call, method, params) {
  const seen = new Set();
  let cursor;
  do {
    const page = await call(method, { ...params, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page?.data) || page.nextCursor != null && !identifier(page.nextCursor) || seen.has(page.nextCursor)) {
      fail('backendOutputInvalid', 'The backend returned invalid recovery pagination.');
    }
    yield* page.data;
    cursor = page.nextCursor;
    if (cursor) seen.add(cursor);
  } while (cursor);
}

function threadMissing(error) {
  const message = error.rpcError?.message;
  return typeof message === 'string' && /thread not (?:found|loaded)|no rollout found|no session found|unknown thread/i.test(message);
}

async function recoverCodex(context) {
  const { binding: { sessionId: threadId, turnId }, args } = context.request;
  if (args.includes('--ephemeral')) return { status: 'unsupported', code: 'recoveryUnsupported' };
  if (!turnId) return { status: 'ambiguous', code: 'recoveryAmbiguous' };
  const notFound = { status: 'not_found', code: 'recoveryNotFound' };
  const ambiguous = { status: 'ambiguous', code: 'recoveryAmbiguous' };
  const configuration = await codexConfiguration(context.request, context.environment, context.diagnostics);
  const { executable } = await negotiateCodex(context, { reportVersion: false });
  context.executable = executable;
  context.signal.throwIfAborted();
  const backend = await context.spawn(executable.command, [...executable.args, ...configuration.argv]);
  const rpc = createRpc(backend, context, () => {});
  const stop = () => { void backend.cleanup(true); };
  context.signal.addEventListener('abort', stop, { once: true });
  try {
    context.signal.throwIfAborted();
    await initialize(rpc);
    const call = (method, params) => {
      context.signal.throwIfAborted();
      return rpc.call(method, params);
    };
    let thread, paginate = false;
    try {
      const response = await call('thread/read', { threadId, includeTurns: true });
      thread = response?.thread;
      if (!object(thread) || thread.id !== threadId) fail('backendOutputInvalid', 'The backend did not return the requested thread.');
      if (thread.ephemeral === true) return { status: 'unsupported', code: 'recoveryUnsupported' };
      paginate = thread.historyMode === 'paginated' || Boolean(response.nextCursor || thread.nextCursor) || !Array.isArray(thread.turns);
    } catch (error) {
      if (threadMissing(error)) return notFound;
      if (![-32601, -32602].includes(error.rpcError?.code) && !/include[_ ]?turns|paginat/i.test(error.rpcError?.message ?? '')) throw error;
      paginate = true;
    }
    // Some versions omit history when they do not understand includeTurns.
    const emptyRead = !paginate && thread.turns.length === 0;
    paginate ||= emptyRead;
    let matched;
    const turns = paginate ? readPages(call, 'thread/turns/list', { threadId }) : thread.turns;
    try {
      for await (const turn of turns) {
        if (turn?.id !== turnId) continue;
        if (matched) return ambiguous;
        matched = turn;
      }
    } catch (error) {
      if (emptyRead && error.rpcError?.code === -32601) return notFound;
      throw error;
    }
    if (!matched) return notFound;
    if (matched.status !== 'completed') {
      const turnStatus = matched.status === 'inProgress' ? 'in_progress'
        : ['failed', 'interrupted'].includes(matched.status) ? matched.status : 'unknown';
      return { status: 'incomplete', turnStatus, code: 'recoveryIncomplete' };
    }
    let items = matched.items;
    if (paginate || !Array.isArray(items) || matched.itemsView && matched.itemsView !== 'full') {
      items = [];
      for await (const entry of readPages(call, 'thread/items/list', { threadId, turnId })) {
        if (entry?.turnId !== turnId || !object(entry.item)) fail('backendOutputInvalid', 'The backend returned an item from outside the requested turn.');
        if (entry.item.type === 'agentMessage') items.push(entry.item);
      }
    }
    context.signal.throwIfAborted();
    const text = finalAgentMessage(items);
    if (!text) return notFound;
    if (!answerText(text)) fail('adapterOutputTooLarge', 'The recovered answer is invalid or exceeds its limit.');
    return { status: 'recovered', turnStatus: 'completed', text };
  } catch (error) {
    if (threadMissing(error)) return notFound;
    throw error;
  } finally {
    context.signal.removeEventListener('abort', stop);
    await backend.end();
  }
}

export async function executeCodex(context) {
  const configuration = await codexConfiguration(context.request, context.environment, context.diagnostics);
  let rpc, threadId, activeTurn, expectedTurnId, model, finalText = '', terminal, initialAccepted = deferred();
  let starting = false, completeScheduled = false, failureCode, failureMessage;
  const terminalTurns = new Set();
  const knownTurns = new Set();
  const expectTurn = (id) => {
    if (expectedTurnId === id) return;
    expectedTurnId = id;
    terminal = undefined;
    finalText = '';
    failureCode = undefined;
    failureMessage = undefined;
  };
  let turnStarts = 0;
  const messagesByTurn = new Map();
  const messagesFor = (turnId) => {
    if (!messagesByTurn.has(turnId)) messagesByTurn.set(turnId, new Map());
    return messagesByTurn.get(turnId);
  };
  const draft = (messages, boundary) => context.emitDraft(
    [...messages.values()].map(({ text }) => text).filter(Boolean).join('\n\n'), { boundary },
  );
  const completed = deferred();
  const maybeComplete = () => {
    if (completeScheduled || !terminal || activeTurn || starting || context.signal.aborted || context.hasPendingInput()) return;
    completeScheduled = true;
    // Allow already-readable control input and delivery continuations to run.
    setImmediate(() => {
      completeScheduled = false;
      if (!terminal || activeTurn || starting || context.hasPendingInput() || context.signal.aborted) return;
      if (terminal.status !== 'completed') {
        void context.beginClosing('failed').then(() => completed.resolve()).catch(completed.reject);
        return;
      }
      void context.requestDrain('completed').then((closed) => { if (closed) completed.resolve(); }).catch(completed.reject);
    });
  };
  context.onInputSettled = maybeComplete;
  const startTurn = async (text) => {
    if (context.signal.aborted) return { status: 'notSubmitted', code: 'runClosed' };
    starting = true;
    const beforeStarts = turnStarts;
    try {
      await rpc.call('turn/start', { threadId, input: [{ type: 'text', text }], ...configuration.turn }, (response) => {
        const id = response?.turn?.id;
        if (!identifier(id)) fail('backendOutputInvalid', 'The backend did not return a valid turn ID.');
        context.generationStarted = true;
        knownTurns.add(id);
        expectTurn(id);
        if (!terminalTurns.has(id)) activeTurn = id;
        void context.emitBinding({ turnId: id }).catch((error) => context.abort(error.code ?? 'channelWriteFailed'));
      });
      return { status: 'submitted' };
    } catch (error) {
      if (error.rpcError && turnStarts === beforeStarts) return { status: 'notSubmitted', code: 'backendInputRejected', message: error.message };
      return { status: 'unknown', code: 'backendResponseUnknown' };
    } finally { starting = false; maybeComplete(); }
  };
  const server = context.request.runtime?.communication?.serverName ?? `aw_parent_${context.request.run.id}`;
  const channel = await context.prepareCommunication({ instructionBindings: { sendTool: `mcp__${server}__send_parent`, receiveTool: `mcp__${server}__receive_parent` }, submitInput: async ({ text }, { signal }) => {
    await initialAccepted.promise;
    if (signal.aborted || context.signal.aborted) return { status: 'notSubmitted', code: 'runClosed' };
    if (activeTurn) {
      try {
        await rpc.call('turn/steer', { threadId, expectedTurnId: activeTurn, input: [{ type: 'text', text: collaborationInput(text) }] });
        setImmediate(maybeComplete);
        return { status: 'submitted' };
      } catch (error) {
        // The official error explicitly establishes that steer did not submit.
        // A lost response has no such evidence and must never be retried.
        const detail = error.rpcError?.message;
        if (typeof detail !== 'string' || !/^no active turn to steer$|^expected active turn id `/.test(detail)) return { status: error.rpcError ? 'notSubmitted' : 'unknown', code: error.rpcError ? 'backendInputRejected' : 'backendResponseUnknown' };
      }
    }
    if (signal.aborted || context.signal.aborted) return { status: 'notSubmitted', code: 'runClosed' };
    const delivery = await startTurn(collaborationInput(text));
    setImmediate(maybeComplete);
    return delivery;
  } });
  const executable = context.executable;
  watchPermissionFallback(context);
  const backend = await context.spawn(executable.command, [...(executable.args ?? []), ...configuration.argv]);
  rpc = createRpc(backend, context, (method, params) => {
    if (method === 'configWarning') {
      // Native messages can contain configuration values, paths or credentials.
      // Record their presence without treating ordinary warnings as failures.
      if (!context.diagnostics.some((entry) => entry.code === 'backendConfigWarning')) context.diagnostics.push({ code: 'backendConfigWarning', message: 'Codex reported a configuration warning. Native defaults or fallback behavior may apply; check the selected Codex configuration.' });
      return;
    }
    if (params.threadId && threadId && params.threadId !== threadId) { context.abort('backendSessionMismatch'); return; }
    if (['turn/started', 'item/agentMessage/delta', 'item/completed', 'turn/completed'].includes(method) && params.threadId !== threadId) { context.abort('backendSessionMismatch'); return; }
    if (method === 'turn/started' && identifier(params.turn?.id)) {
      if (!terminalTurns.has(params.turn.id)) {
        expectTurn(params.turn.id);
        activeTurn = params.turn.id;
      }
      knownTurns.add(params.turn.id);
      turnStarts++;
      context.generationStarted = true;
    } else if (method === 'item/agentMessage/delta') {
      if (params.turnId !== activeTurn || !identifier(params.itemId) || typeof params.delta !== 'string') return;
      const messages = messagesFor(params.turnId);
      const previous = messages.get(params.itemId)?.text ?? '';
      messages.set(params.itemId, { type: 'agentMessage', text: previous + params.delta, streaming: true });
      draft(messages, false);
    } else if (method === 'item/completed' && params.item?.type === 'agentMessage') {
      if (!knownTurns.has(params.turnId) || terminalTurns.has(params.turnId)) return;
      const { item } = params;
      if (!answerText(item.text)) { context.abort('adapterOutputTooLarge'); return; }
      const messages = messagesFor(params.turnId);
      messages.set(item.id, item);
      draft(messages, true);
    } else if (method === 'turn/completed') {
      const turn = params.turn;
      if (!turn || !identifier(turn.id) || !['completed', 'failed', 'interrupted'].includes(turn.status) || !knownTurns.has(turn.id) || terminalTurns.has(turn.id)) { context.abort('backendOutputInvalid'); return; }
      terminalTurns.add(turn.id);
      terminal = turn;
      if (activeTurn === turn.id) activeTurn = undefined;
      const messages = messagesByTurn.get(turn.id);
      finalText = finalAgentMessage(
        Array.isArray(turn.items) ? turn.items : [],
        [...(messages?.values() ?? [])].filter((item) => !item.streaming),
      ) ?? '';
      messagesByTurn.delete(turn.id);
      if (!answerText(finalText)) { context.abort('adapterOutputTooLarge'); return; }
      if (turn.status === 'completed') context.emitAnswer(finalText, turn.id);
      if (turn.status === 'failed') {
        failureCode = 'backendFailed';
        failureMessage = codexFailureMessage(turn.error, context.environment);
      }
      maybeComplete();
    }
  });
  context.onStop = async () => {
    if (threadId && activeTurn) {
      try { await rpc.call('turn/interrupt', { threadId, turnId: activeTurn }); } catch { /* Exit evidence remains necessary. */ }
    }
    await backend.end();
  };
  try {
    await initialize(rpc);
    let inherited;
    if (configuration.thread.config.hooks) {
      let layers;
      try { layers = await rpc.call('config/read', { cwd: context.request.workspace, includeLayers: true }); }
      catch { fail('profileHookStateUnavailable', 'The backend could not return raw hook state layers.'); }
      mapHookState(configuration, layers);
      inherited = layers.config;
    }
    if (channel) {
      const fullAccess = (config) => config?.approval_policy === 'never' && config?.sandbox_mode === 'danger-full-access';
      // Resume can restore persisted permissions instead of current defaults.
      // Only explicit overrides establish full access before that response.
      if (!context.request.sessionId && !fullAccess(configuration.thread.config) && inherited === undefined) {
        try { inherited = (await rpc.call('config/read', { cwd: context.request.workspace, includeLayers: false }))?.config; }
        catch (error) {
          // An unavailable read cannot establish full access. Keep the precise
          // tool grants; a lost connection still retains its failure evidence.
          if (!error.rpcError) throw error;
        }
      }
      const approval = fullAccess({ ...(!context.request.sessionId ? inherited : {}), ...configuration.thread.config }) ? {} : { approval_mode: 'approve' };
      const tools = { receive_parent: { ...approval, output_token_limit: 32768 } };
      if (approval.approval_mode) tools.send_parent = { ...approval };
      const binding = { command: channel.mcpServer.command, args: channel.mcpServer.args, required: true, tool_timeout_sec: 1860, tools };
      // A whole request table would replace an existing startup override table.
      // The AW-generated server name contains no dots or TOML quoting characters.
      if (configuration.startupMcp) configuration.thread.config[`mcp_servers.${server}`] = binding;
      else configuration.thread.config.mcp_servers = { ...configuration.thread.config.mcp_servers, [server]: binding };
    }
    const response = context.request.sessionId
      ? await rpc.call('thread/resume', { ...configuration.thread, threadId: context.request.sessionId })
      : await rpc.call('thread/start', configuration.thread);
    threadId = response?.thread?.id;
    if (typeof threadId !== 'string' || !threadId) fail('backendOutputInvalid', 'The backend did not return a thread ID.');
    if (context.request.sessionId && (response.thread.status?.type === 'active' || response.thread.turns?.some((turn) => turn.status === 'inProgress'))) fail('backendInputUnavailable', 'The original backend thread still has an active turn.');
    await context.emitBinding({ sessionId: threadId });
    if (typeof response.model === 'string') model = response.model;
    if (context.signal.aborted) return { state: 'cancelled', code: context.errorCode, text: '' };
    await context.ready();
    context.generationStarted = null;
    const first = await startTurn(context.prompt);
    initialAccepted.resolve();
    if (first.status !== 'submitted') {
      if (first.status === 'notSubmitted') context.generationStarted = false;
      fail(first.code, first.message ?? 'The backend did not confirm the initial input.');
    }
    await Promise.race([completed.promise, backend.done, context.stopped.promise, new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }))]);
    if (!context.signal.aborted && !backend.exited && terminal) {
      await rpc.call('thread/unsubscribe', { threadId }).catch(() => {});
      await backend.end().catch(() => {});
    }
    await Promise.race([backend.done, context.stopped.promise]);
    const currentTerminal = terminal?.id === expectedTurnId ? terminal : undefined;
    const common = { text: currentTerminal ? finalText : '', ...(threadId ? { sessionId: threadId } : {}), ...(model ? { model } : {}) };
    if (context.signal.aborted) return { ...common, state: 'unknown', code: context.errorCode };
    if (currentTerminal?.status === 'failed') return { ...common, state: 'failed', code: failureCode ?? 'backendFailed', ...(failureMessage ? { message: failureMessage } : {}) };
    if (currentTerminal?.status !== 'completed' || !finalText.trim() || backend.exitCode !== 0) return { ...common, state: 'unknown', code: 'serviceTerminalUnconfirmed' };
    return { ...common, state: 'completed' };
  } finally {
    initialAccepted.resolve();
    if (!backend.exited) await backend.end();
  }
}

export async function negotiateCodexCommunication() { return { supported: true, transport: 'mcp', passiveDelivery: 'in-turn' }; }

export async function negotiateCodex(context, { reportVersion = true } = {}) {
  checkCodexArguments(context.request);
  if (!context.request.codex || !['auto', 'cli', 'app'].includes(context.request.codex.cliSource) || typeof context.request.codex.bypassHookTrust !== 'boolean') fail('adapterProtocolInvalid', 'Codex requires an explicit CLI source and hook bypass setting.');
  let executable;
  try {
    executable = await resolveCodexExecutable({
      source: context.request.codex.cliSource, environment: context.environment, cwd: context.request.workspace,
      resolveCommand: resolveSafeCommand, checkWindowsPath: assertNoReparsePath, signal: context.signal, reportVersion,
    });
  }
  catch (error) {
    context.signal?.throwIfAborted();
    if (error.diagnostic) context.diagnostics.push(error.diagnostic);
    context.initialization = { environment: { status: 'unavailable', code: error.code ?? 'codexExecutableInvalid' }, capabilities: {} };
    throw error;
  }
  context.initialization = { environment: { status: 'available' }, capabilities: {} };
  if (executable.diagnostic) context.diagnostics.push(executable.diagnostic);
  const { diagnostic: _diagnostic, ...invocation } = executable;
  return { environment: { status: 'available' }, executable: invocation, capabilities: { communication: { supported: true, transport: 'mcp', passiveDelivery: 'in-turn' }, resume: { supported: !context.request.args.includes('--ephemeral') }, recovery: { status: context.request.args.includes('--ephemeral') ? 'unsupported' : 'enabled' } } };
}

adapterMain(import.meta.url, { codex: true, introspection: 'codex', negotiate: negotiateCodex, execute: executeCodex, recover: recoverCodex }, 'Codex Adapter v8\nUsage: node codex-v8.mjs\nReads one persistent v8 JSONL connection. Uses PATH codex app-server, private parent tools, and automatic input.\nNormal backend configuration and approvals apply. Unsupported explicit options fail before model submission.\nNo default execution deadline or automatic retry. Backend process exit and service terminal are required.\n');
