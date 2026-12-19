import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdapterError, executableAvailable, resolveLaunch } from './acp-presets.mjs';
import { configure, currentModel, describeModels, selectAutoMode } from './acp-protocol.mjs';
import { AcpSession } from './acp-session.mjs';
import { deferred, readLines, within } from './acp-transport.mjs';
import { renderCommunicationInstructions } from './common.mjs';
import { ADAPTER_PROTOCOL_VERSION, LIMITS, messageId, object, RuntimeError, text, validateAcpPermission,
  validateRecoverRequest, validateRequest } from '../runtime/contracts.mjs';
import { INTROSPECTION_TIMEOUT_MS } from '../introspection/process.mjs';
import { validateIntrospectionRequest } from '../introspection/protocol.mjs';

const requireAcp = (request) => {
  if (!request.acp) throw new AdapterError('protocolInvalid', 'This Adapter v8 entrypoint requires an ACP configuration.');
};

const STOP_GRACE = 1500;
export const DEFAULT_PREPARE_TIMEOUT_MS = 10_000;
export const DEFAULT_PROBE_TIMEOUT_MS = INTROSPECTION_TIMEOUT_MS - 2500;
const emit = (type, data) => process.stdout.write(`${JSON.stringify({ protocolVersion: ADAPTER_PROTOCOL_VERSION, type, ...data })}\n`);
const timedOut = () => { throw new AdapterError('backendTimeout', 'The ACP executable did not respond in time.'); };

async function runStart(request, control, prepareTimeoutMs = DEFAULT_PREPARE_TIMEOUT_MS) {
  let session;
  let model;
  let initialization;
  let backendExitCode = null;
  let closing = false;
  let drained = false;
  let stopReason;
  let stopTimer;
  let deadlineTimer;
  let failure;
  let outcome;
  let idleWait = null;
  let pendingInputs = 0;
  let inputQueue = Promise.resolve();
  let loopWake = deferred();
  const deliveries = new Set();
  const interrupted = deferred();
  const wakeLoop = () => {
    const current = loopWake;
    loopWake = deferred();
    current.resolve();
  };
  const resolveIdle = (shouldClose) => {
    if (!idleWait) return;
    const waiter = idleWait;
    idleWait = null;
    waiter.resolve(shouldClose);
  };
  const interrupt = (error) => {
    failure ??= error;
    resolveIdle(false);
    wakeLoop();
    interrupted.resolve(failure);
  };
  const wait = (promise) => Promise.race([
    promise,
    interrupted.promise.then((error) => { throw error; }),
  ]);
  const stop = (reason) => {
    if (stopReason || closing) return;
    stopReason = reason;
    resolveIdle(false);
    wakeLoop();
    if (session?.activeTurn) {
      session.cancel();
      stopTimer = setTimeout(() => interrupt(new AdapterError('remoteStopUnconfirmed', 'The ACP agent did not confirm cancellation.')), STOP_GRACE);
    } else {
      interrupt(new AdapterError('cancelled', 'The task was cancelled.'));
    }
  };
  let submitInput;
  control.receive = (frame) => {
    if (frame.type === 'stop') {
      if (['requested', 'deadline', 'channelError'].includes(frame.reason)) stop(frame.reason);
      else interrupt(new AdapterError('protocolInvalid', 'The stop reason is invalid.'));
    } else if (frame.type === 'drain' && initialization?.capabilities.communication.status === 'enabled' && !drained) {
      drained = true;
      resolveIdle(true);
    } else if (frame.type === 'message' && messageId(frame.id) && text(frame.text) && frame.text.trim() && Buffer.byteLength(frame.text) <= LIMITS.messageBodyBytes
        && initialization?.capabilities.communication.status === 'enabled' && !drained) {
      resolveIdle(false);
      pendingInputs++;
      const submission = inputQueue.then(async () => {
        if (closing || stopReason || failure) return { status: 'notSubmitted', code: 'backendInputUnavailable' };
        return await submitInput({ id: frame.id, text: frame.text });
      }).catch(() => ({ status: 'unknown', code: 'backendInputUncertain' }));
      inputQueue = submission.catch(() => {});
      const delivery = submission.then(
        (result) => emit('delivery', { id: frame.id, ...result }),
        () => emit('delivery', { id: frame.id, status: 'unknown', code: 'backendInputUncertain' }),
      ).finally(() => {
        pendingInputs--;
        deliveries.delete(delivery);
        if (!pendingInputs) wakeLoop();
      });
      deliveries.add(delivery);
    } else {
      interrupt(new AdapterError('protocolInvalid', 'Unexpected Adapter v8 control frame.'));
    }
  };
  control.fail = interrupt;
  control.eof = () => {
    if (idleWait && !closing) stop('channelError');
  };
  try {
    validateRequest(request);
    requireAcp(request);
    validateAcpPermission(request);
    const launch = resolveLaunch(request);
    if (request.run.deadlineAt !== null) {
      const setDeadline = () => {
        const remaining = request.run.deadlineAt - Date.now();
        if (remaining <= 0) stop('deadline');
        else deadlineTimer = setTimeout(setDeadline, Math.min(remaining, 2147483647));
      };
      setDeadline();
    }
    if (failure) throw failure;
    const approvalDenied = () => queueMicrotask(() => {
      session.cancel();
      interrupt(new AdapterError('backendApprovalRequired', 'The ACP agent requested approval outside the current permission policy.'));
    });
    session = new AcpSession(launch, {
      permissionMode: request.permissionMode,
      onDenied: approvalDenied,
      onDraft: (text) => { if (!closing) emit('draft', { text }); },
      onAnswer: (text) => { if (!closing) emit('answer', { text }); },
    });
    const comm = request.communication ? request.runtime.communication : null;
    let lastTurn;
    const beginTurn = (prompt, accepted) => {
      lastTurn = session.prompt(prompt, accepted).then((reason) => {
        if (reason === 'cancelled' && !stopReason) interrupt(new AdapterError('backendCancelled', 'The ACP agent cancelled the turn.'));
        return reason;
      });
      lastTurn.catch(interrupt);
      return lastTurn;
    };
    submitInput = ({ text: input }) => {
      if (closing || stopReason || failure) return { status: 'notSubmitted', code: 'backendInputUnavailable' };
      const prompt = `Message from the parent agent (no additional human authorization):\n${input}`;
      if (session.activeTurn) return session.steer(prompt);
      const accepted = deferred();
      beginTurn(prompt, () => accepted.resolve({ status: 'submitted' })).catch(() => {
        accepted.resolve({ status: 'unknown', code: 'backendInputUncertain' });
      });
      return accepted.promise;
    };
    const prepare = async () => {
      const dialect = await session.initialize();
      if (failure) throw failure;
      const details = await session.open({
        sessionId: request.sessionId,
        mcpServer: comm && dialect.stdio ? { name: comm.serverName, ...comm.mcpServer } : undefined,
        allowedTools: comm?.tools,
      });
      if (failure) throw failure;
      emit('binding', { sessionId: session.sessionId });
      await session.waitForIdle();
      if (failure) throw failure;
      const configured = request.permissionMode === 'auto' ? await selectAutoMode(session, details) : details;
      const effective = await configure(session.rpc, dialect, configured, session.sessionId, { ...request.execution, acpMode: request.acp.acpMode });
      model = currentModel(effective, dialect);
    };
    await within(wait(prepare()), prepareTimeoutMs, timedOut);
    if (failure) throw failure;
    const inTurn = session.canSteer;
    const communicationCapability = session.mcpMounted
      ? { status: 'enabled', transport: 'mcp', passiveDelivery: inTurn ? 'in-turn' : 'turn-boundary' }
      : { status: request.communication ? 'unsupported' : 'disabled' };
    const instructions = session.mcpMounted
      ? await renderCommunicationInstructions(communicationCapability, comm, {
        sendTool: 'send_parent',
        receiveTool: 'receive_parent',
        serverName: comm.serverName,
      })
      : '';
    initialization = {
      environment: { status: 'available' },
      capabilities: {
        communication: communicationCapability,
        resume: { status: !request.resume ? 'disabled' : session.dialect.resumeMethod ? 'enabled' : 'unsupported' },
        recovery: { status: 'unsupported' },
      },
    };
    const diagnostic = comm && !session.mcpMounted
      ? session.dialect.stdio
        ? { code: 'communicationMcpRejected', message: 'The ACP agent rejected the private stdio MCP server. The task will continue with its original permission mode.' }
        : { code: 'communicationUnsupported', message: 'The ACP agent does not support stdio MCP. The task will continue with its original permission mode.' }
      : undefined;
    emit('ready', { initialization, ...(diagnostic ? { diagnostics: [diagnostic] } : {}) });
    const prompt = instructions ? `${request.prompt}\n\n${instructions}` : request.prompt;
    await wait(beginTurn(prompt));
    // Signal idle at each turn boundary so the host worker can dispatch queued
    // parent input into a new turn or close the shared communication bridge.
    while (!stopReason && !failure && session.mcpMounted && !drained) {
      if (session.activeTurn) {
        await wait(lastTurn);
        continue;
      }
      if (pendingInputs > 0) {
        await wait(loopWake.promise);
        continue;
      }
      const waiter = deferred();
      idleWait = waiter;
      emit('idle', {});
      if (control.stdinClosed) {
        stop('channelError');
        break;
      }
      const shouldClose = await wait(waiter.promise);
      if (shouldClose) break;
      if (!session.activeTurn && pendingInputs > 0) await wait(loopWake.promise);
    }
    if (failure) throw failure;
    if (!stopReason) outcome = { state: 'completed' };
  } catch (error) {
    if (error?.code === 'backendTimeout') interrupt(error);
    outcome = {
      state: 'failed',
      code: (error instanceof AdapterError || error instanceof RuntimeError) ? error.code : 'backendFailed',
      message: (error instanceof AdapterError || error instanceof RuntimeError) ? error.message : 'The ACP execution failed.',
    };
  } finally {
    session?.flushDraft();
    closing = true;
    resolveIdle(false);
    clearTimeout(stopTimer);
    clearTimeout(deadlineTimer);
    if (stopReason && outcome?.code !== 'backendApprovalRequired') {
      if (session?.remoteStopConfirmed || !session || session.generationStarted === false) {
        outcome = { state: 'cancelled', code: stopReason === 'deadline' ? 'deadlineExceeded' : 'cancelled' };
      } else {
        outcome = { state: 'unknown', code: 'remoteStopUnconfirmed' };
      }
    }
    if (initialization) emit('closing', { reason: outcome.state === 'unknown' ? 'error' : outcome.state });
    await Promise.allSettled(deliveries);
    if (session) {
      const cleanup = await session.shutdown();
      backendExitCode = cleanup.exitCode;
      if (!cleanup.pipesClosed && outcome.state === 'completed') {
        outcome = { state: 'failed', code: 'backendCleanupUnconfirmed', message: 'The ACP subprocess did not close its pipes.' };
      }
    }
    if (outcome.state === 'completed' && (backendExitCode !== 0 || !session.text.trim())) {
      outcome = {
        state: 'failed', code: backendExitCode === 0 ? 'backendOutputEmpty' : 'backendFailed',
        message: backendExitCode === 0 ? 'The ACP agent returned no text.' : 'The ACP executable did not exit successfully.',
      };
    }
  }
  const generationStarted = session ? session.generationStarted : false;
  emit('result', {
    ...outcome, generationStarted, backendExitCode, text: session?.text ?? '',
    ...(model ? { model } : {}),
    ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
    ...(stopReason ? { remoteStopConfirmed: session?.remoteStopConfirmed ?? false } : {}),
    ...(initialization ? { initialization } : outcome.code === 'backendUnavailable'
      ? { initialization: { environment: { status: 'unavailable', code: 'backendUnavailable' }, capabilities: {} } }
      : {}),
  });
}

async function runProbe(request, probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  let environment = { status: 'available' };
  let result = { status: 'unsupported' };
  let session;
  try {
    validateIntrospectionRequest(request);
    requireAcp(request);
    const launch = resolveLaunch(request);
    if (request.acp.inspectMode === 'static') {
      if (!await executableAvailable(launch)) environment = { status: 'unavailable', code: 'backendUnavailable' };
    } else {
      session = new AcpSession(launch);
      result = await within((async () => {
        const dialect = await session.initialize();
        const details = await session.open();
        return describeModels(details, dialect);
      })(), probeTimeoutMs, timedOut);
    }
  } catch (error) {
    environment = { status: 'unavailable', code: (error instanceof AdapterError || error instanceof RuntimeError) ? error.code : 'backendInitializationFailed' };
  } finally {
    if (session) {
      const { exitCode, pipesClosed } = await session.shutdown({ probe: true, methodTimeout: 200 });
      if ((!pipesClosed || exitCode !== 0) && environment.status === 'available') {
        environment = { status: 'unavailable', code: pipesClosed ? 'backendFailed' : 'backendCleanupUnconfirmed' };
        result = { status: 'unsupported' };
      }
    }
  }
  emit('introspection', { environment, ...result });
}

const MAX_SET_TIMEOUT_MS = 2_147_483_647;

export async function runAcpAdapter({
  prepareTimeoutMs = DEFAULT_PREPARE_TIMEOUT_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  if (!Number.isFinite(prepareTimeoutMs) || prepareTimeoutMs <= 0 || prepareTimeoutMs > MAX_SET_TIMEOUT_MS) {
    throw new RangeError(`prepareTimeoutMs must be a positive finite number <= ${MAX_SET_TIMEOUT_MS}.`);
  }
  if (!Number.isFinite(probeTimeoutMs) || probeTimeoutMs <= 0 || probeTimeoutMs > MAX_SET_TIMEOUT_MS) {
    throw new RangeError(`probeTimeoutMs must be a positive finite number <= ${MAX_SET_TIMEOUT_MS}.`);
  }
  const control = Object.create(null);
  let operation, recovery;
  const badFrame = () => new AdapterError('protocolInvalid', 'Use Adapter v8 JSONL input.');
  const rejectInput = () => {
    if (recovery) {
      recovery = null;
      operation = Promise.resolve(emit('recovery', { status: 'failed', code: 'protocolInvalid' }));
    } else if (operation) control.fail?.(badFrame());
    else operation = Promise.resolve(emit('result', {
      state: 'failed', generationStarted: false, backendExitCode: null, text: '', code: 'protocolInvalid',
    }));
  };
  const done = deferred();
  const read = readLines(process.stdin, LIMITS.requestBytes, (frame) => {
    if (!object(frame) || frame.protocolVersion !== ADAPTER_PROTOCOL_VERSION || recovery) return rejectInput();
    if (operation) control.receive?.(frame);
    else if (frame.type === 'start') operation = runStart(frame, control, prepareTimeoutMs);
    else if (frame.type === 'introspect') operation = runProbe(frame, probeTimeoutMs);
    else if (frame.type === 'recover') {
      recovery = frame;
      try {
        validateRecoverRequest(frame);
        requireAcp(frame);
        return;
      } catch { rejectInput(); }
    } else rejectInput();
    done.resolve();
  }, () => { rejectInput(); done.resolve(); }, () => {
    control.stdinClosed = true;
    if (recovery) operation = Promise.resolve(emit('recovery', { status: 'unsupported', code: 'recoveryUnsupported' }));
    else if (!operation) rejectInput();
    else control.eof?.();
    done.resolve();
  });
  await done.promise;
  try { await operation; }
  finally {
    read();
    process.stdin.pause();
  }
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  if (self === process.argv[1] || self === path.resolve(process.argv[1])) return true;
  try { return realpathSync(self) === realpathSync(process.argv[1]); }
  catch { return false; }
}

if (isEntrypoint()) {
  await runAcpAdapter();
}
