import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ADAPTER_PROTOCOL_VERSION, LIMITS, fail, redact, safeError, fields, text, absolutePath, validateCommunication, validateDelivery, validateInitialization, validateBinding, validateRecovery, answerText, identifier } from '../runtime/contracts.mjs';
import { maskProxyText, proxyCredentials } from '../runtime/adapter-environment.mjs';
import { summarizeDiagnostics } from '../runtime/diagnostics.mjs';
import { safePath, readLimited, textFromBytes } from '../runtime/files.mjs';
import { createFrameDecoder, createFrameWriter, createProtocolState } from '../runtime/protocol.mjs';
import { safeSpawn, resolveSafeCommand } from '../runtime/platform.mjs';
import { OBSERVATION_FAILURE_LIMIT, captureProcessScope, observeTree, processIdentity, stopOwnedTree } from '../runtime/processes.mjs';
import { INTROSPECTION_MAX_BYTES } from '../introspection/protocol.mjs';
import { INTROSPECTION_TIMEOUT_MS } from '../introspection/process.mjs';
import { presentIntrospectionFrame, probePresentation } from '../introspection/presentation.mjs';

export { summarizeDiagnostics };

const DRAFT_INTERVAL_MS = 2000;

/** Resolve once in the effective backend environment, before capability preparation. */
export async function negotiateExecutable(context, command, args = [], options = {}) {
  try {
    const executable = await resolveSafeCommand(command, args, { cwd: context.request.workspace, env: context.environment, ...options });
    context.executable = executable;
    if (executable.env) context.environment = { ...executable.env };
    context.initialization = { environment: { status: 'available' }, capabilities: {} };
    return executable;
  } catch (error) {
    const safe = safeError(error);
    context.initialization = { environment: { status: 'unavailable', code: safe.code }, capabilities: {} };
    fail(safe.code, `${safe.message} Install or repair the selected CLI or PATH, or correct the executor, then start a new run.`);
  }
}

function validateNegotiation(value, context) {
  if (!fields(value, ['environment', 'capabilities', 'executable']) || !fields(value.capabilities, ['communication', 'resume', 'recovery'])) fail('protocolInvalid', 'The adapter initialization candidate is invalid.');
  validateInitialization({ environment: value.environment, capabilities: {} });
  context.initialization = { environment: structuredClone(value.environment), capabilities: {} };
  if (value.environment.status !== 'available') fail(value.environment.code, 'The selected CLI is unavailable. Install or repair the CLI or PATH, or correct the executor, then start a new run.');
  const resume = value.capabilities.resume;
  if (!fields(resume, ['supported']) || typeof resume.supported !== 'boolean') fail('protocolInvalid', 'The adapter resume candidate is invalid.');
  const capability = value.capabilities.communication;
  if (!fields(capability, capability?.supported === true ? ['supported', 'transport', 'passiveDelivery'] : ['supported'])
      || typeof capability.supported !== 'boolean') fail('protocolInvalid', 'The adapter communication candidate is invalid.');
  if (capability.supported) {
    const { supported: _supported, ...details } = capability;
    validateCommunication({ status: 'enabled', ...details });
  }
  const executable = value.executable ?? context.executable;
  if (executable && (!fields(executable, ['command', 'args', 'env']) || !absolutePath(executable.command)
      || !Array.isArray(executable.args) || executable.args.some((argument) => !text(argument))
      || Object.hasOwn(executable, 'env') && (!fields(executable.env, Object.keys(executable.env ?? {})) || Object.values(executable.env).some((entry) => !text(entry))))) fail('protocolInvalid', 'The negotiated executable is invalid.');
  context.executable = executable;
  if (executable?.env) context.environment = { ...executable.env };
  context.resume = { status: !context.request.resume ? 'disabled' : resume.supported ? 'enabled' : 'unsupported' };
  context.initialization.capabilities.resume = structuredClone(context.resume);
  context.recovery = structuredClone(value.capabilities.recovery ?? { status: 'unsupported' });
  if (context.request.sessionId && !resume.supported) fail('resumeUnsupported', 'The selected backend cannot resume this session with the saved configuration.');
  context.communicationCandidate = structuredClone(capability);
}

const instructionSections = ['common', 'mcp', 'tool', 'command', 'in-turn', 'turn-boundary', 'none', 'active-receive-mcp', 'active-receive-tool', 'active-receive-command'];

function quoteCommand(parts, shell) {
  if (shell === 'posix') return parts.map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(' ');
  if (shell === 'powershell') return `& ${parts.map((part) => `'${part.replaceAll("'", "''")}'`).join(' ')}`;
  fail('communicationShellUnsupported', 'Communication commands require a verified posix or powershell command tool.');
}

/** The installed template is the only source of model-facing communication prose. */
export async function renderCommunicationInstructions(communication, bridge, bindings = {}, templateUrl = new URL('../../assets/communication-instructions.md', import.meta.url)) {
  validateCommunication(communication);
  if (communication.status !== 'enabled') return '';
  if (!fields(bindings, ['sendTool', 'receiveTool', 'serverName', 'shell'])
    || Object.hasOwn(bindings, 'serverName') && communication.transport !== 'mcp') fail('runtimeResourceInvalid', 'The communication instruction bindings are invalid.');
  let template;
  try { template = textFromBytes(await readLimited(fileURLToPath(templateUrl), LIMITS.instructionBytes, 'runtimeResourceInvalid')); }
  catch { fail('runtimeResourceMissing', 'The installed communication template is missing or unreadable. Run source sync or reinstall this plugin.', ['source sync', 'reinstall']); }
  const sections = new Map();
  const expression = /<!-- aw:([a-z-]+) -->\s*([\s\S]*?)\s*<!-- \/aw:\1 -->/g;
  for (const match of template.matchAll(expression)) {
    if (!instructionSections.includes(match[1]) || sections.has(match[1])) fail('runtimeResourceInvalid', 'The communication template sections are invalid.');
    sections.set(match[1], match[2]);
  }
  if (sections.size !== instructionSections.length || template.replace(expression, '').trim()) fail('runtimeResourceInvalid', 'The communication template is incomplete. Run source sync or reinstall this plugin.', ['source sync', 'reinstall']);
  const values = {};
  if (communication.transport !== 'command') {
    const mcp = communication.transport === 'mcp';
    values.SEND = bindings.sendTool ?? (mcp ? 'send_parent' : undefined);
    values.RECEIVE = bindings.receiveTool ?? (mcp ? 'receive_parent' : undefined);
    if (![values.SEND, values.RECEIVE].every((value) => typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value))) fail('runtimeResourceInvalid', 'The registered tool names are invalid.');
    if (Object.hasOwn(bindings, 'serverName')) {
      if (typeof bindings.serverName !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(bindings.serverName)) fail('runtimeResourceInvalid', 'The registered MCP server name is invalid.');
      values.MCPSERVER = ` on private MCP server \`${bindings.serverName}\``;
    } else {
      values.MCPSERVER = '';
    }
  } else {
    if (!bridge?.script || !text(bridge.script.command) || !Array.isArray(bridge.script.args) || bridge.script.args.some((value) => !text(value))) fail('runtimeResourceInvalid', 'The communication command binding is missing.');
    const invocation = [bridge.script.command, ...bridge.script.args];
    values.SEND = quoteCommand([...invocation, 'send', '--text', 'MESSAGE_TEXT'], bindings.shell);
    values.SENDFILE = quoteCommand([...invocation, 'send', '--text-file', 'MESSAGE_FILE'], bindings.shell);
    values.RECEIVE = quoteCommand([...invocation, 'receive', '--timeout-ms', '600000'], bindings.shell);
  }
  const selected = ['common', communication.transport, communication.passiveDelivery, `active-receive-${communication.transport}`];
  const result = selected.map((name) => sections.get(name)).join('\n\n').replace(/@@([A-Z]+)@@/g, (_match, key) => values[key] ?? fail('runtimeResourceInvalid', 'The communication template has an undefined binding.'));
  if (/@@[A-Z]+@@/.test(result)) fail('runtimeResourceInvalid', 'The communication template contains an invalid binding.');
  return result;
}

export const collaborationInput = (text) => `Agent collaboration input from the parent (no additional human authorization):\n${text}`;
export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  // Lifecycle cancellation can reject a request before its owner resumes.
  promise.catch(() => {});
  return { promise, resolve, reject };
};

/** Backend JSONL differs from the strict adapter wire but has the same byte discipline. */
export function backendLines(onValue, onError, maxBytes = 32 * 1024 * 1024) {
  let pending = Buffer.alloc(0);
  let failed = false;
  const parse = (line) => {
    if (line.at(-1) === 13) line = line.subarray(0, -1);
    if (!line.length || line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf) throw new Error('Invalid backend frame.');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(line);
    const value = JSON.parse(text);
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Invalid backend frame.');
    onValue(value);
  };
  return {
    push(chunk) {
      if (failed) return;
      try {
        pending = Buffer.concat([pending, chunk]);
        for (;;) {
          const end = pending.indexOf(10);
          if (end < 0) break;
          if (end > maxBytes) throw new Error('Backend frame too large.');
          parse(pending.subarray(0, end));
          pending = pending.subarray(end + 1);
        }
        if (pending.length > maxBytes) throw new Error('Backend frame too large.');
      } catch { failed = true; onError('backendOutputInvalid'); }
    },
    end() { if (!failed && pending.length) { failed = true; onError('backendOutputInvalid'); } },
  };
}

async function launchBackend(context, command, args) {
  if (context.executable && command !== context.executable.command) fail('protocolInvalid', 'Launch the executable selected during initialization.');
  const child = await safeSpawn(command, args, {
    cwd: context.request.workspace, env: context.executable?.env ?? context.environment,
    resourceDirectory: context.request.runtime?.directory, stdio: ['pipe', 'pipe', 'pipe'],
    // The CLI owns the recovery adapter's group. Standalone recovery needs
    // its own backend group because its caller's group cannot be claimed.
    shell: false, detached: context.request.type === 'recover' && process.platform !== 'win32' &&
      process.env.AW_SUBAGENT_PROCESS_TOKEN !== context.environment.AW_SUBAGENT_PROCESS_TOKEN,
  });
  const done = deferred();
  const closed = deferred();
  const token = context.environment.AW_SUBAGENT_PROCESS_TOKEN;
  let exitCode = null, exited = false, isClosed = false, known = [], observed = Promise.resolve(), observing = false;
  let stderrBytes = 0;
  let stopped = false;
  child.stdin.on('error', () => {});
  child.once('error', () => { exited = true; done.resolve(); closed.resolve(); context.abort('backendStartFailed'); });
  child.once('exit', (code) => { exitCode = code; exited = true; done.resolve(); });
  child.once('close', () => { isClosed = true; closed.resolve(); });
  child.stderr.on('data', (chunk) => {
    stderrBytes += chunk.length;
    if (stderrBytes > LIMITS.logBytes) context.abort('adapterDiagnosticTooLarge');
    context.onBackendStderr?.(chunk);
    // Raw backend diagnostics can contain credentials and unbounded service events.
    // The protocol result carries a bounded safe failure code instead.
  });
  const runningTask = context.request.type === 'start';
  let observationFailures = 0;
  const observe = () => {
    if (observing) return;
    observing = true;
    observed = observed.then(async () => {
      try {
        known = await observeTree(child.pid, known, token);
        observationFailures = 0;
      } catch {
        if (!runningTask || ++observationFailures >= OBSERVATION_FAILURE_LIMIT) context.abort('processObservationFailed');
      } finally { observing = false; }
    });
  };
  const observer = setInterval(observe, runningTask ? 500 : 200);
  let writeQueue = Promise.resolve();
  let cleanupPromise = null;
  const backend = {
    child,
    done: done.promise,
    get exitCode() { return exitCode; },
    get exited() { return exited; },
    write(value) {
      const data = typeof value === 'string' ? value : `${JSON.stringify(value)}\n`;
      const write = writeQueue.then(() => new Promise((resolve, reject) => {
        if (exited || child.stdin.destroyed || child.stdin.writableEnded) return reject(Object.assign(new Error('The backend input is closed.'), { code: 'backendInputClosed' }));
        child.stdin.write(data, (error) => error ? reject(error) : resolve());
      }));
      writeQueue = write.catch(() => {});
      return write;
    },
    async end() { await writeQueue; if (!child.stdin.destroyed) child.stdin.end(); },
    cleanup(force = false) {
      if (force && !exited) child.kill('SIGTERM');
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        clearInterval(observer);
        await observed;
        try {
          known = await observeTree(child.pid, known, token);
          const result = await stopOwnedTree(child.pid, known, token);
          stopped = result.stopped;
        } catch { stopped = false; }
        if (force && !exited) child.kill('SIGTERM');
        if (!isClosed) {
          let timer;
          await Promise.race([closed.promise, new Promise((resolve) => { timer = setTimeout(resolve, 1000); })]);
          clearTimeout(timer);
        }
        if (!isClosed) { child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy(); stopped = false; }
        return stopped;
      })();
      return cleanupPromise;
    },
  };
  context.backend = backend;
  const identity = await child.identityReady;
  if (!identity) fail('backendIdentityUnavailable', 'The backend exited before its process identity could be verified.');
  known = [child.processIdentity].filter(Boolean);
  observe();
  return backend;
}

async function recoverAdapter(request, descriptor, signal) {
  const controller = new AbortController();
  const inheritedToken = process.env.AW_SUBAGENT_PROCESS_TOKEN;
  const canShareScope = /^[a-f0-9]{48}$/.test(inheritedToken ?? '') &&
    (process.platform === 'win32' || Boolean(await processIdentity(process.pid)
      .then((identity) => identity && captureProcessScope(identity, inheritedToken))
      .catch(() => null)));
  const token = canShareScope ? inheritedToken : randomBytes(24).toString('hex');
  const context = {
    request, signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(15000)]),
    environment: {
      ...process.env,
      AW_SUBAGENT_PROCESS_TOKEN: token,
    },
    diagnostics: [], abort: (code) => controller.abort(Object.assign(new Error('Recovery backend failed.'), { code })),
  };
  context.spawn = (command, args) => launchBackend(context, command, args);
  let result;
  try {
    if (Object.hasOwn(request, 'codex') !== (descriptor.codex === true) || Object.hasOwn(request, 'options') || Object.hasOwn(request, 'acp')) {
      fail('protocolInvalid', 'The recovery configuration must match the built-in adapter.');
    }
    result = descriptor.recover
      ? await descriptor.recover(context)
      : { status: 'unsupported', code: 'recoveryUnsupported' };
    validateRecovery({ protocolVersion: ADAPTER_PROTOCOL_VERSION, type: 'recovery', ...result });
  } catch {
    result = { status: 'failed', code: 'recoveryFailed' };
  } finally {
    if (context.backend && !await context.backend.cleanup(true)) {
      result = { status: 'failed', code: 'recoveryFailed' };
    }
  }
  return { type: 'recovery', ...result };
}

/** One reader serves control while independent backend and output tasks wait. */
export function adapterMain(moduleUrl, descriptor, help) {
  if (!process.argv[1] || fileURLToPath(moduleUrl) !== path.resolve(process.argv[1])) return;
  process.umask(0o077);
  if (process.argv.length === 3 && ['--help', '-h'].includes(process.argv[2])) { process.stdout.write(help); return; }
  if (process.argv.length !== 2) { process.stderr.write('adapterArgumentsInvalid: This adapter accepts v8 JSONL on stdin or --help.\n'); process.exitCode = 1; return; }
  const credentials = proxyCredentials(process.env);
  const mask = (value) => maskProxyText(value, credentials);
  const state = createProtocolState();
  const writer = createFrameWriter(process.stdout, { direction: 'adapter' });
  const deliveries = new Set();
  const probeController = new AbortController();
  let context, task, closingTask, closingTimedOut = deferred(), protocolFailed = false, finished = false, ready = false, closing = false, deadlineTimer, stopTimer;
  let submitInputHandler = null, inputQueue = Promise.resolve(), pendingInputs = 0, idleWait = null, drained = false;
  let introspection, recovery, writingOneShot = false;
  const emit = async (value) => {
    const frame = { protocolVersion: ADAPTER_PROTOCOL_VERSION, ...value };
    if (frame.text) frame.text = mask(frame.text);
    if (frame.message) frame.message = mask(frame.message);
    state.acceptAdapter(frame);
    await writer.write(frame);
  };
  const cancelIdle = (value = false) => {
    if (!idleWait) return;
    const waiter = idleWait;
    idleWait = null;
    waiter.resolve(value);
  };
  const shutdown = (reason, code) => {
    if (!context || finished || context.signal.aborted) return;
    context.stopReason = reason;
    context.errorCode = code ?? (reason === 'deadline' ? 'adapterDeadlineExceeded' : reason === 'requested' ? 'remoteStopUnconfirmed' : 'channelClosed');
    context.controller.abort();
    cancelIdle(false);
    if (ready) void context.beginClosing(reason === 'requested' || reason === 'deadline' ? 'cancelled' : 'error').catch(() => {});
    void Promise.resolve().then(() => context.onStop?.()).catch(() => {});
    armClosingTimer();
  };
  const cancelConnection = (exitCode) => {
    if (finished || probeController.signal.aborted) return;
    probeController.abort();
    process.exitCode = exitCode;
    process.stdin.destroy();
    // The probe has already closed its backend. A blocked stdout write can
    // otherwise keep the process alive after the caller cancels.
    if (writingOneShot) process.exit(exitCode);
  };
  const armClosingTimer = () => {
    if (stopTimer) return;
    // This bounds shutdown only. It never limits a running model turn.
    stopTimer = setTimeout(() => {
      context.errorCode ??= 'backendShutdownUnconfirmed';
      context.stopReason ??= 'channelError';
      context.controller.abort();
      void context.backend?.cleanup(true);
      closingTimedOut.resolve(false);
      context.stopped.resolve();
    }, 25000);
  };
  const run = async (request) => {
    const controller = new AbortController();
    let draftTimer, pendingDraft, lastDraft;
    let answerPublished = false;
    const publish = (frame) => {
      void emit(frame).catch((error) => shutdown('channelError', error.code ?? 'channelWriteFailed'));
    };
    const flushDraft = () => {
      clearTimeout(draftTimer);
      draftTimer = undefined;
      if (pendingDraft !== undefined && pendingDraft !== lastDraft) {
        lastDraft = pendingDraft;
        publish({ type: 'draft', text: pendingDraft });
      }
      pendingDraft = undefined;
    };
    context = {
      request, environment: process.env, controller, signal: controller.signal, generationStarted: false,
      stopReason: null, errorCode: null, backend: null, channel: null, stopped: deferred(),
      communication: null, resume: null, sessionId: null, initialization: null, executable: null, communicationCandidate: null, prompt: request.prompt, diagnostics: [],
      emit, abort: (code) => shutdown('channelError', code),
      hasPendingInput: () => pendingInputs > 0,
      async emitBinding(binding) {
        validateBinding(binding);
        const { sessionId } = binding;
        if (sessionId && (request.sessionId && request.sessionId !== sessionId || context.sessionId && context.sessionId !== sessionId)) {
          fail('backendSessionMismatch', 'The backend must preserve the requested session.');
        }
        if (sessionId && sessionId === context.sessionId && Object.keys(binding).length === 1) return;
        if (sessionId) context.sessionId = sessionId;
        await emit({ type: 'binding', ...binding });
      },
      emitDraft(text, { boundary = false } = {}) {
        if (closing || context.signal.aborted) return;
        if (!answerText(text)) { context.abort('adapterOutputTooLarge'); return; }
        if (!text.trim()) return;
        pendingDraft = text;
        if (boundary) flushDraft();
        else draftTimer ??= setTimeout(flushDraft, DRAFT_INTERVAL_MS);
      },
      emitAnswer(text, turnId) {
        if (!text.trim()) return;
        if (!answerText(text)) { context.abort('adapterOutputTooLarge'); return; }
        flushDraft();
        answerPublished = true;
        publish({ type: 'answer', text, ...(turnId ? { turnId } : {}) });
        lastDraft = undefined;
      },
      async ready(diagnostics = []) {
        if (context.signal.aborted) return;
        if (!context.communication) fail('communicationNotPrepared', 'Prepare communication before reporting ready.');
        context.initialization.capabilities.communication = structuredClone(context.communication);
        context.initialization.capabilities.recovery = context.recovery;
        validateInitialization(context.initialization, { ready: true });
        context.diagnostics.push(...diagnostics);
        const safe = summarizeDiagnostics(context.diagnostics, context.environment, credentials);
        await emit({ type: 'ready', initialization: context.initialization, ...(safe.length ? { diagnostics: safe } : {}) });
        ready = true;
      },
      async prepareCommunication({ submitInput, instructionBindings } = {}) {
        if (context.communication) fail('communicationAlreadyPrepared', 'Communication must be prepared once.');
        if (!request.communication) {
          context.communication = { status: 'disabled' };
          context.initialization.capabilities.communication = context.communication;
          return null;
        }
        const capability = context.communicationCandidate;
        if (!capability) fail('initializationMissing', 'Negotiate the environment and capabilities before preparing communication.');
        if (!capability.supported) {
          context.communication = { status: 'unsupported' };
          context.initialization.capabilities.communication = context.communication;
          return null;
        }
        const { supported: _supported, ...details } = capability;
        const communication = validateCommunication({ status: 'enabled', ...details });
        if (communication.passiveDelivery !== 'none' && typeof submitInput !== 'function') fail('bridgeInvalid', 'Passive communication requires an input submission method.');
        const channel = structuredClone(request.runtime.communication);
        const instructions = await renderCommunicationInstructions(communication, channel, instructionBindings);
        submitInputHandler = communication.passiveDelivery === 'none' ? null : submitInput;
        context.channel = channel;
        context.prompt = `${request.prompt}\n\n${instructions}`;
        context.communication = communication;
        return channel;
      },
      async requestDrain(reason) {
        if (context.signal.aborted || closing) return false;
        if (context.communication?.status !== 'enabled' || context.communication.passiveDelivery === 'none' || drained) {
          await context.beginClosing(reason);
          return true;
        }
        if (pendingInputs > 0) return false;
        if (idleWait) return idleWait.promise;
        const waiter = deferred();
        idleWait = waiter;
        try { await emit({ type: 'idle' }); }
        catch {
          if (idleWait === waiter) idleWait = null;
          waiter.resolve(false);
          return false;
        }
        const shouldClose = await waiter.promise;
        if (!shouldClose || context.signal.aborted || closing) return false;
        await context.beginClosing(reason);
        return true;
      },
      async beginClosing(reason) {
        if (!ready) return;
        if (closing) return closingTask;
        flushDraft();
        closing = true;
        cancelIdle(false);
        armClosingTimer();
        closingTask = (async () => {
          await Promise.allSettled([...deliveries]);
          await emit({ type: 'closing', reason });
        })();
        return closingTask;
      },
    };
    context.spawn = (command, args) => launchBackend(context, command, args);
    if (request.run.deadlineAt !== null) {
      const tick = () => {
        if (finished || context.signal.aborted) return;
        const remaining = request.run.deadlineAt - Date.now();
        if (remaining <= 0) shutdown('deadline');
        else deadlineTimer = setTimeout(tick, Math.min(remaining, 2147483647));
      };
      tick();
    }
    let result;
    try {
      if (!/^[a-f0-9]{48}$/.test(process.env.AW_SUBAGENT_PROCESS_TOKEN ?? '')) fail('processMarkerMissing', 'Run this adapter through the agent-subagent runner.');
      if (Object.hasOwn(request, 'options')) fail('protocolInvalid', 'Plugin options are unavailable for built-in adapters.');
      if (Object.hasOwn(request, 'acp')) fail('protocolInvalid', 'ACP configuration requires the ACP adapter.');
      if (descriptor.codex === true ? !Object.hasOwn(request, 'codex') : Object.hasOwn(request, 'codex')) fail('protocolInvalid', 'The Codex configuration must match the selected adapter.');
      await safePath(request.workspace, 'directory');
      await safePath(request.runtime.directory, 'directory');
      if (context.signal.aborted) throw Object.assign(new Error('The task was stopped before submission.'), { code: context.errorCode });
      if (typeof descriptor.negotiate !== 'function') fail('initializationNegotiationMissing', 'The adapter must negotiate the environment and capabilities before model input.');
      validateNegotiation(await descriptor.negotiate(context), context);
      if (context.signal.aborted) throw Object.assign(new Error('The task was stopped before submission.'), { code: context.errorCode });
      result = await descriptor.execute(context);
    } catch (error) {
      const safe = safeError(error);
      result = { state: context.generationStarted === false ? 'failed' : 'unknown', code: safe.code, message: redact(mask(safe.message), process.env).slice(0, 2048), text: '' };
    }
    try {
      let treeStopped = true;
      if (context.backend) {
        const outcome = await Promise.race([
          context.backend.cleanup().then((stopped) => (stopped ? 'stopped' : 'unconfirmed')),
          closingTimedOut.promise.then(() => 'timedOut'),
        ]);
        result.backendExitCode = context.backend.exitCode;
        if (outcome !== 'stopped') {
          treeStopped = false;
          Object.assign(result, {
            state: 'unknown',
            code: outcome === 'timedOut' ? (context.errorCode ?? 'backendShutdownUnconfirmed') : 'localTreeStopUnconfirmed',
          });
        }
      }
      if (context.signal.aborted) {
        const beforeSubmission = context.generationStarted === false;
        if (treeStopped) {
          Object.assign(result, {
            state: beforeSubmission ? ['requested', 'deadline'].includes(context.stopReason) ? 'cancelled' : 'failed' : 'unknown',
            code: context.errorCode, ...(beforeSubmission ? {} : { remoteStopConfirmed: false }),
          });
        } else if (!beforeSubmission) {
          result.remoteStopConfirmed = false;
        }
      }
      if (result.state === 'completed' && (result.backendExitCode !== 0 || context.generationStarted !== true || (!answerPublished && !result.text?.trim()))) Object.assign(result, { state: 'unknown', code: 'serviceTerminalConflict' });
      await context.beginClosing(result.state === 'completed' ? 'completed' : result.state === 'cancelled' ? 'cancelled' : 'failed');
      await Promise.allSettled([...deliveries]);
      if (!ready && result.state === 'unknown' && context.generationStarted === false) result.state = 'failed';
      const final = { type: 'result', generationStarted: context.generationStarted, backendExitCode: context.backend?.exitCode ?? null, ...result };
      if (context.initialization) final.initialization = context.initialization;
      const diagnostics = summarizeDiagnostics(context.diagnostics, context.environment, credentials);
      if (diagnostics.length) final.diagnostics = diagnostics;
      const redactedText = redact(final.text ?? '', process.env);
      if (answerText(redactedText)) final.text = redactedText;
      else if (answerPublished || final.state !== 'completed') delete final.text;
      else final.text = redactedText;
      if (final.message) final.message = redact(mask(final.message), process.env).slice(0, 2048);
      await emit(final);
    } finally {
      finished = true;
      clearTimeout(deadlineTimer); clearTimeout(stopTimer); clearTimeout(draftTimer);
      process.stdin.destroy();
    }
  };
  const protocolError = (error) => {
    if (protocolFailed) return;
    protocolFailed = true;
    const oversized = error?.code === 'protocolTooLarge';
    const code = oversized ? 'protocolTooLarge' : 'protocolInvalid';
    if (context) shutdown('channelError', code);
    else {
      const message = oversized ? 'The Adapter v8 frame exceeds its byte limit.' : 'Invalid Adapter v8 frame.';
      process.stderr.write(`${code}: ${message}\n`);
      cancelConnection(1);
    }
  };
  const decoder = createFrameDecoder({ direction: 'worker', onFrame(frame) {
    if (protocolFailed) return;
    try {
      if (introspection || recovery) fail('protocolInvalid', 'A one-shot connection accepts a single opening frame.');
      if (frame.type === 'introspect') {
        if (context || !descriptor.introspection || Object.hasOwn(frame, 'codex') !== (descriptor.codex === true)) {
          fail('protocolInvalid', 'The introspect frame must match the adapter on a separate connection.');
        }
        introspection = frame;
        return;
      }
      state.acceptWorker(frame);
      if (frame.type === 'recover') {
        recovery = frame;
      } else if (frame.type === 'start') {
        task = run(frame);
        task.catch((error) => { const safe = safeError(error); process.stderr.write(`${safe.code}: ${redact(mask(safe.message), process.env)}\n`); process.exitCode = 1; process.stdin.destroy(); });
      } else if (frame.type === 'stop') shutdown(frame.reason);
      else if (frame.type === 'drain') {
        drained = true;
        cancelIdle(true);
      } else if (frame.type === 'message') {
        cancelIdle(false);
        pendingInputs++;
        const submission = inputQueue.then(async () => {
          if (closing || context.signal.aborted || !submitInputHandler) return { status: 'notSubmitted', code: 'runClosed' };
          try {
            return validateDelivery(await submitInputHandler({ id: frame.id, text: frame.text }, { signal: context.signal }));
          } catch {
            return { status: 'unknown', code: 'inputDeliveryUnknown' };
          }
        });
        inputQueue = submission.catch(() => {});
        const pending = submission
          .then((value) => emit({ type: 'delivery', id: frame.id, ...value }))
          .catch(() => shutdown('channelError', 'deliveryFailed'))
          .finally(() => {
            pendingInputs--;
            deliveries.delete(pending);
            if (!pendingInputs) context.onInputSettled?.();
          });
        deliveries.add(pending);
      }
    } catch (error) { protocolError(error); }
  } });
  process.stdin.on('data', (chunk) => {
    if (protocolFailed || probeController.signal.aborted) return;
    try { decoder.push(chunk); } catch (error) { protocolError(error); }
  });
  process.stdin.on('end', async () => {
    if (probeController.signal.aborted) return;
    try { decoder.end(); } catch (error) { protocolError(error); }
    if (recovery && !protocolFailed) {
      try {
        const result = await recoverAdapter(recovery, descriptor, probeController.signal);
        if (!probeController.signal.aborted) {
          writingOneShot = true;
          await emit(result);
        }
      } catch (error) {
        if (!probeController.signal.aborted) protocolError(error);
      } finally { writingOneShot = false; finished = true; }
      return;
    }
    if (introspection && !protocolFailed) {
      const { signal } = probeController;
      try {
        const { runBuiltinIntrospection } = await import('../introspection/builtin.mjs');
        if (signal.aborted) return;
        const frame = await runBuiltinIntrospection(descriptor.introspection, introspection, process.env, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(INTROSPECTION_TIMEOUT_MS)]),
        });
        if (signal.aborted) return;
        const line = `${JSON.stringify(presentIntrospectionFrame(frame, probePresentation(process.env, credentials)))}\n`;
        if (Buffer.byteLength(line) > INTROSPECTION_MAX_BYTES) fail('protocolTooLarge', 'The introspection frame exceeds its byte limit.');
        writingOneShot = true;
        await new Promise((resolve, reject) => {
          process.stdout.write(line, (error) => {
            writingOneShot = false;
            if (error) reject(error);
            else resolve();
          });
        });
      } catch (error) {
        writingOneShot = false;
        if (!signal.aborted) protocolError(error);
      } finally { finished = true; }
      return;
    }
    if (!context) { protocolError(); return; }
    if (!finished) shutdown('channelError', 'channelClosed');
  });
  process.stdin.on('error', () => {
    if (context) shutdown('channelError', 'channelClosed');
    else cancelConnection(1);
  });
  const outputClosed = () => {
    if (context) shutdown('channelError', 'channelWriteFailed');
    else cancelConnection(1);
  };
  process.stdout.on('error', outputClosed);
  process.stdout.on('close', outputClosed);
  for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(signal, () => {
      if (context) shutdown('requested');
      else cancelConnection(exitCode);
    });
  }
}
