#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { atomicJson, atomicText, readJson, unlinkFile, writeExclusiveText, updateOwnedText, fileFailureDiagnostic } from './runtime/files.mjs';
import { ADAPTER_PROTOCOL_VERSION, LIMITS, redact, fail } from './runtime/contracts.mjs';
import { sanitizeDiagnostics, summarizeDiagnostics } from './runtime/diagnostics.mjs';
import { createFrameDecoder, createFrameWriter, createProtocolState } from './runtime/protocol.mjs';
import { createChildBridge } from './runtime/adapter-channel.mjs';
import { safeSpawn } from './runtime/platform.mjs';
import { OBSERVATION_FAILURE_LIMIT, observeTree, stopOwnedTree } from './runtime/processes.mjs';
import { storeContext, readExecution, recordFiles, readRecord, saveGap, removeScratch, delay, RUN_SCHEMA, validateExecutionFinal } from './runtime/store.mjs';

export const DEFAULT_LOCAL_STOP_TIMEOUT_MS = 30_000;
const MAX_SET_TIMEOUT_MS = 2_147_483_647;

export async function runWorker(directory, { localStopTimeoutMs = DEFAULT_LOCAL_STOP_TIMEOUT_MS } = {}) {
  if (!Number.isFinite(localStopTimeoutMs) || localStopTimeoutMs <= 0 || localStopTimeoutMs > MAX_SET_TIMEOUT_MS) {
    throw new RangeError(`localStopTimeoutMs must be a positive finite number <= ${MAX_SET_TIMEOUT_MS}.`);
  }
  const startedAt = Date.now();
  const context = await storeContext({ root: path.dirname(path.dirname(path.dirname(directory))) });
  const run = await readExecution(context, directory);
  if (run.directory !== directory || process.env.AW_SUBAGENT_PROCESS_TOKEN !== run.meta.token) fail('workerIdentityInvalid', 'The worker ownership binding is invalid.');
  const bootstrapEnd = Date.now() + 10000;
  let prepared;
  while (!prepared) {
    try { prepared = await readJson(path.join(directory, 'launch.json'), 16 * 1024 * 1024); }
    catch (error) {
      if (Date.now() >= bootstrapEnd) throw error;
      await delay(20);
    }
  }
  // The descriptor is prepared before publication. The parent records the
  // spawned worker identity before this worker can submit the adapter start.
  for (;;) {
    run.meta = (await readExecution(context, directory)).meta;
    if (run.meta.worker?.pid === process.pid) break;
    if (run.meta.worker || Date.now() >= bootstrapEnd) fail('workerIdentityInvalid', 'The worker process does not match its recorded identity.');
    await delay(20);
  }
  await fs.unlink(path.join(directory, 'launch.json'));
  if (prepared.request?.communication !== run.meta.communication) fail('workerIdentityInvalid', 'The launch communication setting changed.');
  const deadlineAt = prepared.deadlineMs === undefined ? null : startedAt + prepared.deadlineMs;
  let snapshot = await readJson(path.join(directory, 'snapshot.json'), 16384);
  let child, writer, candidate, readyDiagnostics, fault, faultDiagnostic, exited = false, closed = false, adapterExitCode = null;
  let stopReason, stoppingAt, eventSequence = 0, stderrBytes = 0, writes = Promise.resolve(), eventWrites = Promise.resolve();
  let snapshotWrites = Promise.resolve();
  let binding = { recoverable: false };
  let answer = { kind: 'missing', bytes: 0 };
  let answerGeneration = 0, turnIdVersion = 0, turnBaselineVersion = 0;
  let draftGeneration = 0, draftGenerationAtLastAnswer = 0, draftBytes = 0;
  let mirrorOwner = null, mirrorOutputWritten;
  let bridge = null, bridgeClosing = null, ready = false, communicationEnabled = false, passiveDelivery = 'none';
  let adapterIdle = false, draining = false, closingStarted = false;
  const protocol = createProtocolState();
  const adapterClosing = () => closingStarted || protocol.phase === 'closing' || protocol.phase === 'terminal';
  const sanitize = (value) => redact(value, prepared.environment, prepared.secretValues);
  const state = (next, update = {}) => {
    const operation = snapshotWrites.then(async () => {
      const extra = typeof update === 'function' ? update(snapshot) : update;
      const updated = { ...snapshot, ...extra, state: next ?? snapshot.state, sequence: snapshot.sequence + 1 };
      if (extra.ready) updated.initializationSequence = updated.sequence;
      await atomicJson(path.join(directory, 'snapshot.json'), updated);
      snapshot = updated;
    });
    snapshotWrites = operation.catch(() => {});
    return operation;
  };
  const event = (value) => {
    const operation = eventWrites.then(async () => {
      const name = `${String(eventSequence + 1).padStart(16, '0')}-${randomBytes(8).toString('hex')}.json`;
      await atomicJson(path.join(directory, 'events', name), value);
      eventSequence++;
    });
    eventWrites = operation.catch(() => {});
    return operation;
  };
  const recordChildMessage = async (rawText) => {
    const text = sanitize(rawText);
    if (Buffer.byteLength(text) > LIMITS.messageBodyBytes) fail('messageTooLarge', 'The redacted message exceeds its limit.');
    await event({ type: 'message', text });
  };
  const markFault = (code, error) => {
    if (!fault) { fault = code; faultDiagnostic = fileFailureDiagnostic(error, directory); }
    stopReason ??= 'channelError'; stoppingAt ??= Date.now();
  };
  const writeFrame = async (frame) => {
    protocol.acceptWorker(frame);
    await writer.write(frame);
  };
  const closeBridge = (reason) => {
    if (!bridge) return Promise.resolve();
    bridgeClosing ??= bridge.close(reason).catch(() => {});
    return bridgeClosing;
  };
  const pendingDeliveries = new Map();
  const adapterDeliveryPromises = new Map();
  const outboxInFlight = new Set();
  const outboxSettles = new Set();
  const outboxSettleById = new Map();
  const maybeDrain = async () => {
    if (!adapterIdle || draining || stopReason || adapterClosing() || pendingDeliveries.size > 0 || bridge?.hasPendingInput()) return;
    draining = true;
    adapterIdle = false;
    await closeBridge('completed');
    if (!exited && !candidate && !stopReason && !adapterClosing()) {
      await writeFrame({ protocolVersion: ADAPTER_PROTOCOL_VERSION, type: 'drain' }).catch(() => markFault('adapterInputClosed'));
    }
  };
  const settleOutbox = async (name, input, delivery) => {
    if (delivery.status === 'submitted') {
      await eventWrites;
      const ackSeq = Number.isSafeInteger(input.ackSeq) && input.ackSeq >= 0 ? input.ackSeq : 0;
      await state(undefined, ({ lastDeliveredSeq }) => ({
        awaitingParent: false, lastDeliveredSeq: Math.max(lastDeliveredSeq ?? 0, ackSeq),
      }));
      await unlinkFile(path.join(directory, 'outbox', name));
      // A passive delivery can overlap a new explicit receive call.
      if (!adapterClosing() && !stopReason && !exited && bridge.isAwaitingParent()) await state(undefined, { awaitingParent: true });
    } else {
      await saveGap(run, name, input, delivery.status, delivery.code, delivery.message ? sanitize(delivery.message) : undefined);
      await event({ type: 'delivery', gap: name });
    }
    outboxInFlight.delete(name);
  };
  const flushOutbox = async () => {
    if (!bridge || stopReason || draining || adapterClosing() || exited || !ready || !communicationEnabled) return;
    const names = await recordFiles(run, 'outbox');
    for (const name of names) {
      if (outboxInFlight.has(name)) continue;
      const input = await readRecord(run, 'outbox', name);
      if (input.phase !== 'queued') continue;
      // Persist the uncertain write stage before queueing delivery. Never replay it.
      await atomicJson(path.join(directory, 'outbox', name), { ...input, phase: 'writing' });
      outboxInFlight.add(name);
      const settled = bridge.acceptInput({ id: input.id, text: input.text })
        .then((delivery) => adapterDeliveryPromises.get(input.id) ?? delivery)
        .then((delivery) => {
          adapterDeliveryPromises.delete(input.id);
          return settleOutbox(name, input, delivery);
        })
        .catch((error) => markFault('runStateUnavailable', error));
      outboxSettles.add(settled);
      outboxSettleById.set(input.id, settled);
      void settled.finally(() => { outboxSettles.delete(settled); outboxSettleById.delete(input.id); });
    }
  };
  const submitInput = async ({ id, text }, { signal }) => {
    if (signal?.aborted || !ready || !communicationEnabled || draining || adapterClosing() || stopReason || exited || candidate) {
      return { status: 'notSubmitted', code: 'runClosed' };
    }
    adapterIdle = false;
    let resolveBridge;
    const bridgePromise = new Promise((resolve) => { resolveBridge = resolve; });
    let resolveAdapter;
    const adapterPromise = new Promise((resolve) => { resolveAdapter = resolve; });
    const onAbort = () => {
      // Unblock bridge.close() immediately while keeping the adapter delivery pending
      // so a legal delivery frame arriving during stop/closing settles outbox & gaps accurately.
      resolveBridge({ status: 'unknown', code: 'inputDeliveryUnknown' });
    };
    pendingDeliveries.set(id, {
      beforeAnswerGeneration: answerGeneration,
      beforeTurnIdVersion: turnIdVersion,
      beforeTurnBaselineVersion: turnBaselineVersion,
      beforeDraftGeneration: draftGeneration,
      hadCompleteAnswer: answer.kind === 'complete',
      resolve: (delivery) => {
        signal?.removeEventListener('abort', onAbort);
        resolveBridge(delivery);
        resolveAdapter(delivery);
      },
    });
    adapterDeliveryPromises.set(id, adapterPromise);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await writeFrame({ protocolVersion: ADAPTER_PROTOCOL_VERSION, type: 'message', id, text });
    } catch {
      signal?.removeEventListener('abort', onAbort);
      const pending = pendingDeliveries.get(id);
      pendingDeliveries.delete(id);
      adapterDeliveryPromises.delete(id);
      if (pending) markFault('adapterInputClosed');
      const fallback = { status: 'unknown', code: 'inputDeliveryUnknown' };
      resolveBridge(fallback);
      resolveAdapter(fallback);
      return fallback;
    }
    return await bridgePromise;
  };
  const request = { ...prepared.request,
    run: { id: run.meta.id, name: run.meta.name, deadlineAt },
    runtime: { directory: path.join(directory, 'adapter') },
  };
  const saveBinding = async (evidence) => {
    binding = { ...binding, ...evidence };
    await atomicJson(path.join(directory, 'binding.json'), binding);
  };
  const invalidateSupersededTurn = async ({ clearTurnId = false, clearTurnBaseline = clearTurnId, preserveDraft = false } = {}) => {
    // Clear the superseded turn identity in binding.json BEFORE unlinking
    // answer.md/draft.md so a crash mid-invalidation cannot leave answer.md
    // deleted while binding.json still points read --recover at the old turn.
    const dropTurnId = clearTurnId && binding.turnId !== undefined;
    const dropTurnBaseline = clearTurnBaseline && binding.turnBaseline !== undefined;
    if (dropTurnId || dropTurnBaseline) {
      const retained = { ...binding };
      if (dropTurnId) delete retained.turnId;
      if (dropTurnBaseline) delete retained.turnBaseline;
      binding = retained;
      await atomicJson(path.join(directory, 'binding.json'), binding);
    }
    const filesToRemove = preserveDraft ? ['answer.md'] : ['answer.md', 'draft.md'];
    for (const name of filesToRemove) {
      await unlinkFile(path.join(directory, name));
    }
    if (!preserveDraft) draftBytes = 0;
    answer = preserveDraft && draftBytes > 0
      ? { kind: 'draft', bytes: draftBytes }
      : { kind: 'missing', bytes: 0 };
    mirrorOutputWritten = undefined;
    await state(undefined, { answerKind: answer.kind, answerBytes: answer.bytes });
  };
  const confirmPendingTurnBoundaryDelivery = () => {
    if (passiveDelivery !== 'turn-boundary' || pendingDeliveries.size === 0) return;
    const confirmed = writes.then(async () => {
      if (adapterClosing() || stopReason) return;
      // The bridge only submits passive input once the adapter is idle.
      // A child tool call now proves that the new turn began.
      for (const [id, pending] of pendingDeliveries) {
        if (pending.confirmedByChild) continue;
        pending.confirmedByChild = true;
        try {
          if (pending.hadCompleteAnswer &&
              answer.kind === 'complete' &&
              answerGeneration === pending.beforeAnswerGeneration) {
            await invalidateSupersededTurn({
              clearTurnId: turnIdVersion === pending.beforeTurnIdVersion,
              clearTurnBaseline: turnBaselineVersion === pending.beforeTurnBaselineVersion,
              preserveDraft: draftGeneration > Math.max(pending.beforeDraftGeneration, draftGenerationAtLastAnswer),
            });
          }
          pending.resolve({ status: 'submitted' });
        } catch (error) {
          pending.confirmedByChild = false;
          throw error;
        }
        await outboxSettleById.get(id);
      }
    });
    writes = confirmed.catch((error) => markFault('runStateUnavailable', error));
    return confirmed;
  };
  const hasPendingFreshDraft = () =>
    answer.kind === 'complete'
    && draftGeneration > draftGenerationAtLastAnswer
    && [...pendingDeliveries.values()].some((entry) => draftGeneration > entry.beforeDraftGeneration);
  const saveAnswer = async (rawText) => {
    const content = sanitize(rawText);
    await atomicText(path.join(directory, 'answer.md'), content);
    answer = { kind: 'complete', bytes: Buffer.byteLength(content) };
    answerGeneration++;
    draftGenerationAtLastAnswer = draftGeneration;
    if (prepared.outputFile !== undefined) {
      try {
        mirrorOwner = mirrorOwner === null
          ? await writeExclusiveText(prepared.outputFile, content)
          : await updateOwnedText(mirrorOwner, content);
        mirrorOutputWritten = true;
      } catch {
        mirrorOutputWritten = false;
      }
    }
    await state(undefined, { answerKind: answer.kind, answerBytes: answer.bytes });
  };
  const saveDraft = async (rawText) => {
    const content = sanitize(rawText);
    if (!content.trim()) return;
    await atomicText(path.join(directory, 'draft.md'), content);
    draftGeneration++;
    draftBytes = Buffer.byteLength(content);
    if (answer.kind !== 'complete') {
      answer = { kind: 'draft', bytes: draftBytes };
      await state(undefined, { answerKind: answer.kind, answerBytes: answer.bytes });
    }
  };
  const acceptEvent = async (frame) => {
    if (frame.type === 'binding') {
      const { protocolVersion, type, ...evidence } = frame;
      const turnIdChanged = frame.turnId !== undefined && frame.turnId !== binding.turnId;
      const turnBaselineChanged = frame.turnBaseline !== undefined && frame.turnBaseline !== binding.turnBaseline;
      const turnChanged = request.communication && (
        frame.turnId !== undefined && binding.turnId !== undefined && frame.turnId !== binding.turnId ||
        frame.turnBaseline !== undefined && binding.turnBaseline !== undefined && frame.turnBaseline !== binding.turnBaseline
      );
      if (turnChanged) {
        await invalidateSupersededTurn({
          clearTurnId: true,
          clearTurnBaseline: true,
          preserveDraft: hasPendingFreshDraft(),
        });
      }
      await saveBinding(evidence);
      if (turnIdChanged) turnIdVersion++;
      if (turnBaselineChanged) turnBaselineVersion++;
    } else if (frame.type === 'draft') {
      await saveDraft(frame.text);
    } else if (frame.type === 'answer') {
      if (frame.turnId !== undefined) {
        const turnIdChanged = frame.turnId !== binding.turnId;
        if (request.communication && binding.turnId !== undefined && turnIdChanged) {
          await invalidateSupersededTurn({ clearTurnId: true, clearTurnBaseline: true });
        }
        await saveBinding({ turnId: frame.turnId });
        if (turnIdChanged) turnIdVersion++;
      }
      await saveAnswer(frame.text);
    } else if (frame.type === 'ready') {
      await saveBinding({ recoverable: frame.initialization.capabilities.recovery.status === 'enabled' });
      ready = true;
      const comm = frame.initialization.capabilities.communication;
      communicationEnabled = comm?.status === 'enabled';
      passiveDelivery = communicationEnabled ? comm.passiveDelivery : 'none';
      if (!communicationEnabled) void closeBridge('completed');
      readyDiagnostics = frame.diagnostics ? sanitizeDiagnostics(frame.diagnostics, prepared.environment, prepared.secretValues) : undefined;
      await state(stopReason || exited ? 'closing' : 'running', { ready: true, initialization: frame.initialization,
        resume: frame.initialization.capabilities.resume.status,
        ...(readyDiagnostics ? { diagnostics: summarizeDiagnostics(readyDiagnostics) } : {}) });
      if (communicationEnabled && !stopReason && !draining && !adapterClosing() && !exited && !closed) bridge?.activate();
      else if (exited) void closeBridge(adapterClosing() ? 'completed' : 'error');
    } else if (frame.type === 'message') {
      await recordChildMessage(frame.text);
    } else if (frame.type === 'delivery') {
      const pending = pendingDeliveries.get(frame.id);
      if (!pending) fail('protocolInvalid', 'The delivery does not match a pending input.');
      pendingDeliveries.delete(frame.id);
      if (pending.confirmedByChild) return;
      const settled = outboxSettleById.get(frame.id);
      const { protocolVersion: _v, type: _t, id: _id, ...delivery } = frame;
      try {
        if (frame.status === 'submitted' && pending.hadCompleteAnswer &&
            answer.kind === 'complete' &&
            answerGeneration === pending.beforeAnswerGeneration) {
          await invalidateSupersededTurn({
            clearTurnId: turnIdVersion === pending.beforeTurnIdVersion,
            clearTurnBaseline: turnBaselineVersion === pending.beforeTurnBaselineVersion,
            preserveDraft: draftGeneration > pending.beforeDraftGeneration,
          });
        }
        pending.resolve(delivery);
      } catch (error) {
        // Never leave adapterDeliveryPromises unresolved if local I/O fails during invalidation;
        // otherwise post-closed outboxSettles awaits forever and exits without writing final.json.
        pending.resolve({ status: 'unknown', code: 'inputDeliveryUnknown' });
        throw error;
      }
      if (settled) await settled;
    } else if (frame.type === 'idle') {
      if (stopReason || draining || adapterClosing() || pendingDeliveries.size > 0) return;
      await flushOutbox();
      if (stopReason || draining || adapterClosing() || pendingDeliveries.size > 0) return;
      adapterIdle = true;
      bridge?.schedule();
      await maybeDrain();
    } else if (frame.type === 'closing') {
      closingStarted = true;
      adapterIdle = false;
      stoppingAt ??= Date.now();
      void closeBridge(frame.reason);
      await state('closing', { awaitingParent: false });
    } else if (frame.type === 'result') {
      const { protocolVersion, type, sessionId, text, ...metadata } = frame;
      if (sessionId !== undefined && binding.sessionId === undefined) await saveBinding({ sessionId });
      if (answer.kind !== 'complete' && text?.trim()) {
        if (frame.state === 'completed') await saveAnswer(text);
        else await saveDraft(text);
      }
      closingStarted = true;
      adapterIdle = false;
      stoppingAt ??= Date.now();
      void closeBridge(frame.state === 'unknown' ? 'error' : frame.state);
      candidate = { ...metadata };
      if (candidate.message) candidate.message = sanitize(candidate.message);
      if (candidate.model) candidate.model = sanitize(candidate.model);
      if (candidate.initialization?.capabilities.resume) await state(undefined, { resume: candidate.initialization.capabilities.resume.status });
    }
  };
  let stopSent = false;
  const startupStderr = [];
  try {
    if (request.communication) {
      bridge = await createChildBridge({
        directory: path.join(directory, 'bridge'),
        deadlineAt,
        startPaused: true,
        executables: {
          command: process.execPath,
          messageScript: path.join(prepared.resourceRoot, 'scripts/message.mjs'),
          mcpScript: path.join(prepared.resourceRoot, 'scripts/message-mcp.mjs'),
        },
        emitParentMessage: async (text) => {
          if (!ready || !communicationEnabled || draining || adapterClosing() || stopReason || exited) {
            fail('runClosed', 'The parent channel is closed.');
          }
          await confirmPendingTurnBoundaryDelivery();
          await recordChildMessage(text);
        },
        submitInput,
        onAwaitingParentChange: (awaitingParent) => {
          const publish = async () => {
            if (awaitingParent) await confirmPendingTurnBoundaryDelivery();
            await state(undefined, { awaitingParent: !adapterClosing() && !stopReason && !exited && bridge.isAwaitingParent() });
          };
          void publish().catch((error) => markFault('runStateUnavailable', error));
        },
        onReceiveDelivered: (id) => outboxSettleById.get(id),
        canSubmitInput: () => {
          if (!ready || !communicationEnabled || draining || adapterClosing() || stopReason || exited) return false;
          if (passiveDelivery === 'in-turn') return true;
          if (passiveDelivery === 'turn-boundary') return adapterIdle;
          return false;
        },
      });
      request.runtime.communication = {
        serverName: `aw_parent_${run.meta.id}`,
        tools: ['send_parent', 'receive_parent'],
        mcpServer: bridge.mcpServer,
        script: bridge.script,
      };
    }
    // Persist launch intent before spawning so stopRun never treats an empty
    // processes list after a pre-registration crash or null identityReady as proof of stop.
    run.meta.processLaunchStarted = true;
    await atomicJson(path.join(directory, 'owner.json'), run.meta);
    child = await safeSpawn(prepared.executable.command, prepared.executable.args ?? (prepared.executable.entrypoint ? [prepared.executable.entrypoint] : []), {
      cwd: request.workspace, env: { ...(prepared.executable.env ?? prepared.environment), AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
      resourceDirectory: request.runtime.directory,
      detached: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    writer = createFrameWriter(child.stdin, { direction: 'worker' });
    child.stdin.on('error', () => { if (!candidate) markFault('adapterInputClosed'); });
    let readyFrameSeen = false;
    const decoder = createFrameDecoder({ direction: 'adapter', onFrame: (frame) => {
      protocol.acceptAdapter(frame);
      if (frame.type === 'ready') { readyFrameSeen = true; startupStderr.length = 0; }
      writes = writes.then(() => acceptEvent(frame)).catch((error) => markFault('runStateUnavailable', error));
    } });
    child.stdout.on('data', (bytes) => {
      child.stdout.pause();
      try { decoder.push(bytes); } catch { markFault('protocolInvalid'); }
      writes.finally(() => { if (!child.stdout.destroyed) child.stdout.resume(); }).catch(() => {});
    });
    child.stdout.on('end', () => { try { decoder.end(); } catch { markFault('protocolInvalid'); } });
    child.stderr.on('data', (bytes) => {
      stderrBytes += bytes.length;
      if (stderrBytes > LIMITS.logBytes) markFault('diagnosticLimitExceeded');
      else if (!readyFrameSeen && prepared.adapter === 'plugin') startupStderr.push(bytes);
    });
    child.once('error', () => markFault('adapterStartFailed'));
    child.once('exit', (code) => {
      exited = true; adapterExitCode = code; stoppingAt ??= Date.now();
      void closeBridge(stopReason === 'channelError' || fault ? 'error' : stopReason ? 'cancelled' : adapterClosing() ? 'completed' : 'error');
    });
    child.once('close', () => { closed = true; });
    const identity = await child.identityReady;
    if (identity) run.meta.processes = [identity];
    await atomicJson(path.join(directory, 'owner.json'), run.meta);
    await writeFrame(request).catch(() => markFault('adapterInputClosed'));
    let lastObservation = 0, observationFailures = 0;
    while (!closed) {
      await writes.catch(() => {});
      const now = Date.now();
      if (!stopReason && request.run.deadlineAt !== null && now >= request.run.deadlineAt) stopReason = 'deadline';
      if (!stopReason && await fs.lstat(path.join(directory, 'stop.json')).catch(() => null)) stopReason = 'requested';
      if (stopReason && !stopSent) {
        stopSent = true; stoppingAt ??= now;
        run.meta.stopRequested = stopReason;
        await atomicJson(path.join(directory, 'owner.json'), run.meta);
        void closeBridge(stopReason === 'channelError' ? 'error' : 'cancelled');
        await state('closing', { awaitingParent: false });
        if (!exited && !candidate) writeFrame({ protocolVersion: ADAPTER_PROTOCOL_VERSION, type: 'stop', reason: stopReason }).catch(() => markFault('adapterInputClosed'));
      }
      if (!stopReason && !exited && snapshot.state === 'running' && communicationEnabled && !draining) {
        // Idle handling also flushes the outbox. Serialize both scans before either can claim the same record.
        const polled = writes.then(async () => {
          await flushOutbox();
          if (adapterIdle) await maybeDrain();
        });
        writes = polled.catch(() => {});
        await polled;
      }
      if (now - lastObservation >= 1000) {
        lastObservation = now;
        let processes;
        try { processes = await observeTree(child.pid, run.meta.processes, run.meta.token); }
        catch (error) {
          if (++observationFailures >= OBSERVATION_FAILURE_LIMIT) throw error;
        }
        if (processes) {
          observationFailures = 0;
          if (!isDeepStrictEqual(run.meta.processes, processes)) {
            run.meta.processes = processes;
            await atomicJson(path.join(directory, 'owner.json'), run.meta);
          }
        }
      }
      if (stoppingAt !== undefined && now - stoppingAt >= localStopTimeoutMs) { markFault('localStopTimeout'); break; }
      // A dead adapter with inherited live pipes must not keep the run open forever.
      if (exited && now - stoppingAt >= 250) break;
      await delay(40);
    }
  } catch (error) { markFault(error?.code && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.code) ? error.code : 'workerFailed', error); }
  await writes.catch(() => {});
  await closeBridge(stopReason === 'channelError' || fault ? 'error' : stopReason ? 'cancelled' : 'completed');
  if (snapshot.state === 'running' || snapshot.awaitingParent) {
    await state(snapshot.state === 'running' ? 'closing' : undefined, { awaitingParent: false }).catch(() => {});
  }
  for (const [id, pending] of [...pendingDeliveries]) {
    pendingDeliveries.delete(id);
    if (!pending.confirmedByChild) pending.resolve({ status: 'unknown', code: 'inputDeliveryUnknown' });
  }
  await Promise.allSettled([...outboxSettles]);
  let stopped = false;
  try {
    if (child?.pid) {
      const cleanup = await stopOwnedTree(child.pid, run.meta.processes, run.meta.token);
      run.meta.processes = cleanup.tracked; stopped = cleanup.stopped;
    } else stopped = true;
  } catch { fault ??= 'localTreeStopUnconfirmed'; }
  child?.stdin?.destroy(); child?.stdout?.destroy(); child?.stderr?.destroy();
  await writes.catch(() => {});
  const revisionMismatch = !candidate && adapterExitCode === 2 && startupStderr.length > 0 &&
    /^aw: commandRevisionMismatch:/m.test(Buffer.concat(startupStderr).toString('utf8'));
  if (revisionMismatch) {
    const code = request.sessionId ? 'resumeExecutionChanged' : 'managedCommandUnavailable';
    candidate = { state: 'failed', generationStarted: false, backendExitCode: null, code,
      message: 'The installed executor revision changed before launch. Verify the plugin binding and start a new run.',
      initialization: { environment: { status: 'unavailable', code }, capabilities: {} } };
    faultDiagnostic = undefined;
  }
  if (!candidate) candidate = { state: child?.pid ? 'unknown' : 'failed',
    generationStarted: child?.pid ? null : false, backendExitCode: null,
    code: fault ?? 'adapterResultMissing', message: 'A complete backend result was not received.' };
  // A launcher that exited before ready may vanish before its process scope
  // is observed. Keep the revision rejection while retaining the cleanup gate.
  if (!revisionMismatch && (fault || !stopped || (child && adapterExitCode !== 0) ||
    candidate.state === 'completed' && (stopReason || candidate.generationStarted !== true || candidate.backendExitCode !== 0 || answer.kind !== 'complete') ||
    candidate.state === 'cancelled' && (!stopReason || candidate.generationStarted !== false && candidate.remoteStopConfirmed !== true) ||
    stopReason && candidate.generationStarted !== false && candidate.remoteStopConfirmed !== true)) {
    candidate = { ...candidate, state: 'unknown', code: fault ?? (!stopped ? 'localTreeStopUnconfirmed' : adapterExitCode !== null && adapterExitCode !== 0 ? 'adapterExitNonzero' : 'completionUnconfirmed') };
  }
  if (faultDiagnostic) candidate.message = faultDiagnostic;
  if (!candidate.initialization && snapshot.initialization) candidate.initialization = snapshot.initialization;
  if (candidate.diagnostics) candidate.diagnostics = sanitizeDiagnostics(candidate.diagnostics, prepared.environment, prepared.secretValues);
  else if (readyDiagnostics?.length) candidate.diagnostics = readyDiagnostics;
  else if (snapshot.diagnostics?.length) candidate.diagnostics = snapshot.diagnostics;
  if (request.communication) {
    try {
      for (const name of await recordFiles(run, 'outbox')) {
        const input = await readRecord(run, 'outbox', name);
        const status = input.phase === 'queued' ? 'notSubmitted' : 'unknown';
        await saveGap(run, name, input, status, status === 'unknown' ? 'inputDeliveryUnknown' : 'runClosed');
      }
    } catch (error) {
      candidate = { ...candidate, state: 'unknown', code: 'runStateUnavailable' };
      candidate.message = fileFailureDiagnostic(error, directory) ?? 'The remaining input statuses could not be saved.';
    }
  }
  run.meta.localTreeStopped = stopped;
  run.meta.terminalAt = Date.now();
  try { await removeScratch(run); }
  catch {
    if (candidate.state !== 'unknown') candidate = { ...candidate, state: 'unknown', code: 'scratchCleanupFailed' };
    else candidate.diagnostics = addDiagnostic(candidate.diagnostics, { code: 'scratchCleanupFailed', message: 'Private adapter resources could not be cleaned up.' });
  }
  if (mirrorOutputWritten === false) candidate.diagnostics = addDiagnostic(candidate.diagnostics, {
    code: 'mirrorOutputFailed', message: 'The final answer is available inside the execution directory.',
  });
  const answerMetadata = { schema: RUN_SCHEMA, localTreeStopped: stopped, answerKind: answer.kind, answerBytes: answer.bytes,
    ...(prepared.outputFile === undefined ? {} : { mirrorOutputPath: prepared.outputFile }),
    ...(mirrorOutputWritten === undefined ? {} : { mirrorOutputWritten }) };
  let final;
  try { final = validateExecutionFinal({ ...candidate, ...answerMetadata }); }
  catch {
    final = validateExecutionFinal({ ...answerMetadata, state: 'unknown', code: 'adapterResultInvalid',
      generationStarted: candidate.generationStarted, backendExitCode: candidate.backendExitCode,
      ...(candidate.diagnostics ? { diagnostics: candidate.diagnostics } : {}) });
  }
  // Save the fixed clock before publishing the result. Failed writes never extend its TTL.
  await atomicJson(path.join(directory, 'owner.json'), run.meta);
  await atomicJson(path.join(directory, 'final.json'), final);
  await state(final.state, { answerKind: final.answerKind, answerBytes: final.answerBytes, awaitingParent: false,
    ...(final.initialization ? { initialization: final.initialization,
      initializationSequence: snapshot.ready ? snapshot.initializationSequence : snapshot.sequence + 1 } : {}),
    // Keep ready diagnostics as the comparison point for later result reads.
    // Complete terminal diagnostics remain in final.json.
    ...(!snapshot.ready && final.diagnostics ? { diagnostics: summarizeDiagnostics(final.diagnostics) } : {}),
  });
  const touched = new Date();
  await fs.utimes(path.dirname(path.dirname(directory)), touched, touched).catch(() => {});
}

function addDiagnostic(diagnostics = [], entry) {
  return [entry, ...diagnostics.filter((diagnostic) => diagnostic.code !== entry.code).slice(0, 63)];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.umask(0o077);
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--directory' || !path.isAbsolute(args[1])) process.exitCode = 2;
  else runWorker(args[1]).catch(() => { process.exitCode = 1; });
}
