import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicJson, readJson, readUtf8Slice, validateOutputFilePreflight, writeExclusiveText } from './files.mjs';
import { LIMITS, fail, safeError, identifier, redact } from './contracts.mjs';
import { safeSpawn } from './platform.mjs';
import { OBSERVATION_FAILURE_LIMIT, observedWindowsDescendants, processTable, stopOwnedTree, stopOwnedWindowsProcess } from './processes.mjs';
import { createRun, createExecution, publishRun, removeExecution, openRun, openRuns, observeRun, recordFiles, readRecord,
  latestEventSequence, readEvents, readFinal, readSnapshot, listRuns, readExecutionAnswer, readExecutionBinding, readExecutionRecovery, saveRecovery,
  classifyVanishedFileError, workerAlive, confirmedTreeStopped, expired, checkExpiry, removeScratch, terminal, delay } from './store.mjs';
import { executionConfiguration, prepareResume, prepareRecover } from './runner.mjs';
import { createProtocolState, createFrameDecoder } from './protocol.mjs';
import { windowsJobExecutable } from './windows-native.mjs';
import { runProbeProcess } from '../introspection/process.mjs';
import { DEFAULT_INLINE_BYTES, response, runDiagnostics } from './output.mjs';

const capabilityFlag = (status, fallback) => status === undefined ? fallback : status === 'enabled';
const resumeCapability = (snapshot) => snapshot.initialization?.capabilities.resume?.status ?? snapshot.resume;

function runMetadata(run) {
  const { meta, snapshot, result, answer } = run;
  return {
    run: run.handle, execution: meta.executionId, name: meta.name, state: snapshot.state,
    answer: answer.kind, bytes: answer.bytes, path: answer.path, source: answer.source,
    local_stopped: meta.localTreeStopped === true, executor: meta.executor, model: result?.model ?? meta.model,
    communication: capabilityFlag(snapshot.initialization?.capabilities.communication?.status, meta.communication ? 'pending' : false),
    resume: capabilityFlag(resumeCapability(snapshot), 'pending'),
    generation_started: result?.generationStarted, backend_exit_code: result?.backendExitCode,
    remote_stop_confirmed: result?.remoteStopConfirmed,
    exported: result?.mirrorOutputWritten ? result.mirrorOutputPath : undefined,
    code: result?.code, message: result?.message,
  };
}

function runPresentation({ meta, snapshot, result }) {
  return {
    requestedModel: meta.model,
    communicationUnsupported: meta.communication && snapshot.initialization?.capabilities.communication?.status === 'unsupported',
    mirrorOutputFailed: result?.mirrorOutputWritten === false,
  };
}

async function reportRun(run, request, { inline = true, fileOnly = Boolean(request.outputFile) } = {}) {
  const data = runMetadata(run);
  const diagnostics = runDiagnostics(run, undefined, request.showDiagnostics);
  if (diagnostics.length) data.diagnostics = diagnostics;
  if (run.snapshot.initialization && request.showDiagnostics) data.initialization = run.snapshot.initialization;
  const budget = request.inlineBytes ?? DEFAULT_INLINE_BYTES;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!data.path || !inline || request.meta || fileOnly || budget <= 0 || data.bytes > budget) break;
    try {
      // A running worker can replace or invalidate answer.md/draft.md between metadata and body reads.
      const body = await readUtf8Slice(data.path, 0, Math.max(budget, 4));
      data.bytes = body.totalBytes;
      if (data.bytes <= budget) data.text = body.text;
      break;
    } catch (error) {
      if (run.result || data.source !== 'live' || attempt === 2) throw error;
      if (await classifyVanishedFileError(data.path, error, run.meta.owner, { nativeOperation: 'pathCheck' }) === 'rethrow') throw error;
      const refreshed = await readExecutionAnswer(run, { allowVanished: true });
      run.answer = refreshed;
      data.answer = refreshed.kind;
      data.bytes = refreshed.bytes;
      data.path = refreshed.path;
      data.source = refreshed.source;
    }
  }
  if (data.path && data.text === undefined && !request.meta && !fileOnly) {
    data.read = `read --run ${data.run} --execution ${data.execution} --offset 0 --limit ${DEFAULT_INLINE_BYTES}`;
  }
  return data;
}

async function publishExecution(context, run, prepared) {
  try {
    await atomicJson(path.join(run.directory, 'execution.json'), executionConfiguration(prepared));
    await atomicJson(path.join(run.directory, 'launch.json'), {
      request: prepared.request, executable: prepared.executable, environment: prepared.environment,
      secretValues: prepared.secretValues, resourceRoot: prepared.selected.resourceRoot,
      adapter: prepared.selected.executor.adapter, deadlineMs: prepared.deadlineMs, outputFile: prepared.outputFile,
    });
    await publishRun(context, run);
  } catch (error) {
    await removeExecution(context, run).catch(() => {});
    throw error;
  }
}

function waitStep(ms, signal) {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function runTask(context, request, prepared, dependencies) {
  dependencies?.signal?.throwIfAborted();
  await processTable();
  let run;
  let prevExecution;
  if (request.resume) {
    const previous = await observeRun(context, await openRun(context, request.resume));
    if (!previous.result || !await confirmedTreeStopped(context, previous.meta)) {
      fail('localStopUnconfirmed', 'Stop the previous execution and confirm local stopping before resuming.');
    }
    const config = await readJson(path.join(previous.directory, 'execution.json'), LIMITS.resultBytes)
      .catch(() => fail('resumeConfigurationUnavailable', 'The saved execution configuration is unavailable.'));
    const capability = resumeCapability(previous.snapshot);
    if (config.request?.resume !== true || ['unsupported', 'disabled'].includes(capability)) {
      fail('resumeUnsupported', 'This run does not support resuming.');
    }
    const binding = await readExecutionBinding(previous);
    if (!identifier(binding?.sessionId)) fail('resumeSessionUnavailable', 'The original session binding is unavailable.');
    prepared = await prepareResume(config, request.prompt, binding.sessionId, {
      ...dependencies, noInteractive: request.noInteractive, outputFile: request.outputFile, deadlineMs: request.deadlineMs,
    });
    run = await createExecution(context, previous, { communication: prepared.request.communication });
    prevExecution = previous.meta.executionId;
  } else {
    const { executor, model } = prepared.request.execution;
    run = await createRun(context, request.name, prepared.request.workspace, prepared.selected.installedIdentity,
      { executor, model, communication: prepared.request.communication });
  }
  await publishExecution(context, run, prepared);
  return launchRun(context, run, prepared, request, dependencies, prevExecution);
}

async function launchRun(context, run, prepared, request, dependencies, prevExecution) {
  run.answer = { kind: 'missing', bytes: 0 };
  let child;
  const signal = dependencies?.signal;
  const markFlush = (reply) => signal ? { ...reply, flushOnAbort: true } : reply;
  const reply = (data, exitCode = 0) => response(request, data, exitCode, { ...runPresentation(run), prevExecution });
  try {
    child = await safeSpawn(process.execPath, [path.join(prepared.selected.resourceRoot, 'scripts/worker.mjs'), '--directory', run.directory], {
      cwd: prepared.request.workspace, detached: true, windowsHide: true, stdio: 'ignore',
      env: { ...prepared.environment, AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
    });
    child.on('error', () => {});
    const identity = await child.identityReady;
    if (!identity) fail('workerStartFailed', 'The host did not establish the background worker.');
    run.meta.worker = identity;
    await atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    if (request.waitMs === 0) return markFlush(reply(runMetadata(run)));
    const until = Date.now() + request.waitMs;
    for (;;) {
      if (signal?.aborted) {
        return markFlush(reply(await reportRun(run, request, { inline: false })));
      }
      context.table = undefined;
      // Reopen this execution so a changed current pointer cannot change
      // which result this submission reports.
      run = await observeRun(context, await openRun(context, run.handle, { executionId: run.meta.executionId }), { readOnly: true });
      if (run.result) {
        // The worker's mirror and this terminal inline delivery are independent.
        return markFlush(reply(await reportRun(run, request, { fileOnly: false }), run.result.state === 'completed' ? 0 : 1));
      }
      const awaiting = await awaitingParentSnapshot(run);
      if (awaiting) {
        run = { ...run, snapshot: awaiting };
        const data = await reportRun(run, request, { inline: false });
        await reportAwaitingParent(run, awaiting, data);
        return markFlush(reply({ ...data, state: 'running' }));
      }
      const remaining = until - Date.now();
      if (remaining <= 0) {
        return markFlush(reply({ ...await reportRun(run, request, { inline: false }), state: 'running' }));
      }
      await waitStep(Math.min(80, remaining), signal);
    }
  } catch (error) {
    const { code, message } = safeError(error);
    return reply({ ...runMetadata(run), code, message }, 1);
  } finally { child?.unref(); }
}

async function eventReport(run, request, data, { includeGaps = false } = {}) {
  if (!run.meta.communication) return;
  const events = await readEvents(run, { sinceSeq: request.since });
  if (events.length) {
    data.events = await Promise.all(events.map(async (event) => {
      if (event.type !== 'delivery') return event;
      return { ...await readRecord(run, 'gaps', event.gap), type: event.type, seq: event.seq };
    }));
  }
  data.next_since = events.at(-1)?.seq ?? request.since ?? 0;
  if (includeGaps && run.result) {
    const delivered = new Set(events.filter((event) => event.type === 'delivery').map((event) => event.gap));
    const gaps = new Set(await recordFiles(run, 'gaps'));
    const outbox = await recordFiles(run, 'outbox');
    const pending = [...new Set([...gaps, ...outbox])].filter((name) => !delivered.has(name)).sort();
    if (pending.length) data.gaps = await Promise.all(pending.map(async (name) => {
      if (gaps.has(name)) return readRecord(run, 'gaps', name);
      try {
        const { id, text, phase } = await readRecord(run, 'outbox', name);
        return phase === 'queued' ? { id, text, status: 'notSubmitted', code: 'runClosed' }
          : { id, text, status: 'unknown', code: 'inputDeliveryUnknown' };
      } catch (error) {
        if (error.code === 'ENOENT') return readRecord(run, 'gaps', name);
        throw error;
      }
    }));
  }
}

async function awaitingParentSnapshot(run) {
  if (run.result || !run.meta.communication || run.snapshot.state !== 'running' || run.snapshot.awaitingParent !== true) return;
  if ((await recordFiles(run, 'outbox')).length) return;
  // A successful delivery writes its cursor before unlinking the outbox record,
  // and workerLost writes final.json before draining outbox records. Re-read
  // snapshot.json and final.json after checking the outbox so neither an older
  // snapshot nor a concurrently finalized workerLost run can wake the caller.
  const snapshot = await readSnapshot(run);
  if (snapshot.state !== 'running' || snapshot.awaitingParent !== true) return;
  if (await readFinal(run)) return;
  return snapshot;
}

async function reportAwaitingParent(run, snapshot, data) {
  data.awaiting_parent = true;
  await eventReport(run, { since: snapshot.lastDeliveredSeq ?? 0 }, data);
}

export async function waitRuns(context, request) {
  const until = Date.now() + request.timeoutMs;
  const mode = request.mode ?? 'any';
  const observationFailures = new Map();
  for (;;) {
    context.table = undefined;
    const opened = await openRuns(context, request.runs);
    let settled = 0, failed = false, hasEvents = false, awaitingParent = false;
    const runs = [];
    const presentation = { runs: new Map() };
    for (const handle of request.runs) {
      try {
        const { run, error } = opened.get(handle);
        if (error) throw error;
        const current = await observeRun(context, run, { readOnly: true });
        observationFailures.delete(handle);
        const awaiting = request.since === undefined ? await awaitingParentSnapshot(current) : undefined;
        const observed = awaiting ? { ...current, snapshot: awaiting } : current;
        const data = await reportRun(observed, request,
          { inline: request.runs.length === 1 && Boolean(current.result) });
        if (awaiting) {
          await reportAwaitingParent(current, awaiting, data);
          awaitingParent = true;
        }
        if (request.since !== undefined) await eventReport(current, request, data);
        hasEvents ||= Boolean(data.events?.length);
        if (current.result) settled++;
        presentation.runs.set(handle, runPresentation(observed));
        runs.push(data);
      } catch (error) {
        const { code, message } = safeError(error);
        runs.push({ run: handle, code, message });
        if (code === 'runObservationFailed') {
          const failures = (observationFailures.get(handle) ?? 0) + 1;
          observationFailures.set(handle, failures);
          if (failures < OBSERVATION_FAILURE_LIMIT) continue;
        }
        failed = true;
      }
    }
    // Check the window after all peers so a failed observation cannot turn into
    // a successful timeout or leave a handle out of a multi-run response.
    const remaining = until - Date.now();
    const retryObservation = observationFailures.size > 0 && !failed && remaining > 0;
    if (!retryObservation) {
      const hasError = failed || observationFailures.size > 0;
      const status = awaitingParent ? 'events'
        : settled === runs.length ? 'settled'
          : mode === 'any' && settled ? 'ready'
            : mode === 'any' && hasEvents ? 'events'
              : hasError ? 'error' : 'timeout';
      if (status !== 'timeout' || remaining <= 0) {
        return response(request, { mode, status, runs }, hasError ? 1 : 0, presentation);
      }
    }
    await delay(Math.min(80, remaining));
  }
}

const recoveryErrors = {
  not_found: ['recoveryNotFound', 'No matching backend turn was found.'],
  ambiguous: ['recoveryAmbiguous', 'The original backend turn could not be identified uniquely.'],
  unsupported: ['recoveryUnsupported', 'The backend does not support recovering this execution.'],
  failed: ['recoveryFailed', 'The backend could not recover this execution.'],
  incomplete: ['recoveryFailed', 'The original backend turn has no complete answer.'],
};

async function recoverRun(context, run, dependencies) {
  const answer = await readExecutionAnswer(run);
  if (answer.kind === 'complete') return { answer, status: answer.source === 'live' ? 'already_complete' : 'recovered' };
  if (await workerAlive({ ...context, table: undefined }, run.meta)) {
    fail('recoveryWorkerAlive', 'Recovery requires the worker to have exited.');
  }
  const binding = await readExecutionBinding(run);
  if (binding?.recoverable === false) fail(...recoveryErrors.unsupported);
  if (!binding?.sessionId) fail(...recoveryErrors.not_found);
  let prepared, frame;
  try {
    const config = await readJson(path.join(run.directory, 'execution.json'), LIMITS.resultBytes);
    prepared = await prepareRecover(config, binding, dependencies);
    const { command, entrypoint, args, env } = prepared.executable;
    const token = randomBytes(24).toString('hex');
    const environment = { ...(env ?? prepared.environment), AW_SUBAGENT_PROCESS_TOKEN: token };
    const protocol = createProtocolState();
    protocol.acceptWorker(prepared.request);
    const decoder = createFrameDecoder({ direction: 'adapter', onFrame: (value) => { frame = protocol.acceptAdapter(value); } });
    const timeout = AbortSignal.timeout(prepared.timeoutMs);
    const signal = dependencies.signal ? AbortSignal.any([timeout, dependencies.signal]) : timeout;
    const result = await runProbeProcess({ command, args: args ?? [entrypoint], env: environment }, {
      cwd: prepared.request.workspace,
      input: `${JSON.stringify(prepared.request)}\n`, maxOutputBytes: LIMITS.resultBytes + 1,
      signal, containment: { windowsJobExecutable },
    });
    decoder.push(Buffer.from(result.stdout));
    decoder.end();
    if (result.code !== 0 || !frame) fail(...recoveryErrors.failed);
  } catch (error) {
    if (['recoveryNotFound', 'recoveryUnsupported', 'recoveryAmbiguous', 'recoveryFailed'].includes(error.code)) throw error;
    fail(...recoveryErrors.failed);
  }
  if (frame.status !== 'recovered') {
    const [code, message] = recoveryErrors[frame.status];
    fail(code, frame.message ? redact(frame.message, prepared.environment, prepared.secretValues) : message);
  }
  try {
    const recovered = await saveRecovery(context, run, frame, {
      environment: prepared.environment, secretValues: prepared.secretValues, turnId: binding.turnId,
    });
    return { answer: recovered, status: recovered.source === 'live' ? 'already_complete' : 'recovered' };
  } catch (error) {
    if (['recoveryWorkerAlive', 'recoveryAmbiguous'].includes(error.code)) throw error;
    fail(...recoveryErrors.failed);
  }
}

export async function readRun(context, request, dependencies) {
  let run = await openRun(context, request.runs[0], { executionId: request.executionId });
  checkExpiry(run.meta, context);
  const recovered = request.recover ? await recoverRun(context, run, dependencies) : undefined;
  run = await observeRun(context, run);
  if (recovered) run.answer = recovered.answer;
  const sliced = request.offset !== undefined;
  const data = await reportRun(run, request, { inline: !sliced });
  if (recovered) data.recovery_status = recovered.status;
  if (run.answer.source === 'recovered') {
    const recovery = await readExecutionRecovery(run);
    const diagnostics = runDiagnostics(run, recovery, request.showDiagnostics);
    if (diagnostics.length) data.diagnostics = diagnostics;
  }
  if ((!request.meta && !sliced) || request.since !== undefined) await eventReport(run, request, data, { includeGaps: request.since === undefined });
  if (sliced || request.outputFile) {
    if (!run.answer.path) fail('answerMissing', 'This execution has no saved answer.');
    const slice = sliced
      ? await readUtf8Slice(run.answer.path, request.offset, request.limit)
      : await readUtf8Slice(run.answer.path, 0, Number.MAX_SAFE_INTEGER);
    if (!sliced && !slice.eof) fail('fileChanged', 'The text file changed while it was read.');
    data.bytes = slice.totalBytes;
    if (sliced) {
      data.slice = `${slice.offset}..${slice.endOffset}`;
      data.next_offset = slice.nextOffset;
      data.eof = slice.eof;
      if (!request.outputFile) data.text = slice.text;
      delete data.read;
    }
    if (request.outputFile) {
      const output = await validateOutputFilePreflight(request.outputFile, dependencies.callerCwd);
      await writeExclusiveText(output, slice.text);
      data.exported = output;
    }
  }
  return response(request, data, 0, runPresentation(run));
}

export async function sendInput(context, request) {
  const run = await observeRun(context, await openRun(context, request.runs[0]));
  if (terminal(run.snapshot.state)) fail('runEnded', `This execution ended. Continue with run --resume ${run.handle}.`);
  const origin = run.meta.installedIdentity.platform;
  if (origin !== context.sourceIdentity.platform) fail('platformMismatch', `Send input to this run from its original platform ${origin}.`);
  if (!run.meta.communication) fail('communicationDisabled', 'Start a run with communication enabled before sending input.');
  if (run.snapshot.state === 'starting') fail('runNotReady', 'The run has not initialized.');
  if (run.snapshot.state !== 'running') fail('runClosed', 'The run no longer accepts input.');
  if (run.snapshot.initialization?.capabilities.communication?.status !== 'enabled') {
    fail('communicationUnsupported', 'This run does not support communication.');
  }
  const id = randomBytes(16).toString('hex');
  const name = `${String(Date.now()).padStart(16, '0')}-${process.hrtime.bigint()}-${id}.json`;
  const ackSeq = await latestEventSequence(run);
  await atomicJson(path.join(run.directory, 'outbox', name), { id, text: request.text, phase: 'queued', ackSeq });
  const after = await readJson(path.join(run.directory, 'snapshot.json'), 16384).catch(() => null);
  const delivery = after?.state === 'running' ? 'queued' : 'unknown';
  return response(request, { run: run.handle, id, delivery });
}

export async function listTasks(context, request, dependencies) {
  const runs = await listRuns(context, { ...request, workspace: dependencies.callerCwd });
  return response(request, { runs: runs.map(({ handle, executionId, answerKind, answerBytes, answerPath, localTreeStopped, updatedAt, ...rest }) => ({
    run: handle, execution: executionId, ...rest, answer: answerKind, bytes: answerBytes, path: answerPath,
    local_stopped: localTreeStopped, updated_at: updatedAt,
  })) });
}

export async function stopRun(context, request) {
  let run = await openRun(context, request.runs[0]);
  const refreshOwner = async () => {
    const { meta } = await openRun(context, run.handle);
    if (meta.token !== run.meta.token) fail('runUnavailable', 'The current execution changed.');
    return meta;
  };
  context.table = undefined;
  if (!expired(run.meta, Date.now(), context)) {
    run = await observeRun(context, run, { allowExpired: true });
    if (!run.result && !expired(run.meta, Date.now(), context)) {
      await atomicJson(path.join(run.directory, 'stop.json'), { reason: 'requested' });
    }
  }
  const until = Date.now() + 30000;
  // The worker publishes the final result before its last snapshot and exit.
  while (!expired(run.meta, Date.now(), context) && (!run.result || await workerAlive(context, run.meta))) {
    const remaining = until - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(100, remaining));
    context.table = undefined;
    if (!run.result) {
      run.meta = await refreshOwner();
      if (!expired(run.meta, Date.now(), context)) run = await observeRun(context, run, { allowExpired: true });
    }
  }
  context.table = undefined;
  let alive = await workerAlive(context, run.meta);
  let unrecordedWindowsDescendants = [];
  if (alive && process.platform === 'win32' && expired(run.meta, Date.now(), context)) {
    // On Windows, the detached worker runs outside a Windows Job while its
    // attached child owns the windows-job scope. Snapshot live descendants
    // while the worker identity is still verified, stop the worker first so it
    // cannot keep mutating owner.json, then recheck liveness (recovering from
    // concurrent exit/PID-reuse native failures when processTable proves exit),
    // refresh owner.json, and clean up any recorded or unrecorded child tree.
    unrecordedWindowsDescendants = observedWindowsDescendants(context.table, run.meta.worker, run.meta.token);
    let workerStopError = null;
    try {
      await stopOwnedWindowsProcess(run.meta.worker, run.meta.token);
    } catch (error) {
      if (error?.code !== 'platformOperationFailed') throw error;
      workerStopError = error;
    }
    context.table = undefined;
    alive = await workerAlive(context, run.meta);
    if (alive && workerStopError) throw workerStopError;
    if (!alive && !context.table.some((row) => row.pid === run.meta.worker.pid && row.started !== run.meta.worker.started)) {
      const seen = new Set(unrecordedWindowsDescendants.map((row) => `${row.pid}:${row.started}`));
      for (const row of observedWindowsDescendants(context.table, run.meta.worker, run.meta.token)) {
        if (!seen.has(`${row.pid}:${row.started}`)) unrecordedWindowsDescendants.push(row);
      }
    }
  } else if (!alive && process.platform === 'win32'
      && !context.table.some((row) => row.pid === run.meta.worker.pid && row.started !== run.meta.worker.started)) {
    // A worker that crashed between safeSpawn and owner.json registration (or
    // whose child.identityReady resolved null) may still leave live descendants.
    unrecordedWindowsDescendants = observedWindowsDescendants(context.table, run.meta.worker, run.meta.token);
  }
  if (!alive) {
    // Use the worker's last owner record before checking its recorded tree.
    run.meta = await refreshOwner();
    if (run.meta.processes.length === 0 && unrecordedWindowsDescendants.length > 0) {
      // Preserve the observed identities for retries even if cleanup fails.
      run.meta.processes = unrecordedWindowsDescendants;
      run.meta.localTreeStopped = false;
      await atomicJson(path.join(run.directory, 'owner.json'), run.meta);
    }
    if (!run.result && !expired(run.meta, Date.now(), context)) run = await observeRun(context, run, { allowExpired: true });
  }
  const isExpired = expired(run.meta, Date.now(), context);
  let stopped = !alive && await confirmedTreeStopped(context, run.meta);
  if (!stopped && (!alive || (isExpired && process.platform !== 'win32'))) {
    const usePosixWorkerRoot = process.platform !== 'win32' && (
      isExpired
        ? (alive || Boolean(run.meta.worker?.scope) || !run.meta.processes[0]?.scope)
        : (!alive && Boolean(run.meta.worker?.scope) && !run.meta.processes[0]?.scope)
    );
    const root = usePosixWorkerRoot ? run.meta.worker : run.meta.processes[0];
    let persistOwner = !alive;
    if (root) {
      const known = usePosixWorkerRoot ? [root, ...run.meta.processes] : run.meta.processes;
      let cleanup = await stopOwnedTree(root.pid, known, run.meta.token);
      stopped = cleanup.stopped;
      if (alive) {
        if (stopped) {
          alive = false;
        } else {
          context.table = undefined;
          alive = await workerAlive(context, run.meta);
        }
        if (!alive) run.meta = await refreshOwner();
      }
      if (!alive) {
        if (!stopped && usePosixWorkerRoot && !root.scope && run.meta.processes[0]?.scope) {
          cleanup = await stopOwnedTree(run.meta.processes[0].pid, run.meta.processes, run.meta.token);
          stopped = cleanup.stopped;
          run.meta.processes = cleanup.tracked;
        } else if (stopped || !usePosixWorkerRoot || !run.meta.processes[0]?.scope) {
          run.meta.processes = cleanup.tracked;
        }
        persistOwner = true;
      }
    } else stopped = !alive && run.meta.processes.length === 0 && !run.meta.processLaunchStarted;
    if (persistOwner) {
      run.meta.localTreeStopped = stopped;
      await atomicJson(path.join(run.directory, 'owner.json'), run.meta);
    }
  }
  if (stopped) await removeScratch(run);
  if (!run.result) run.result = await readFinal(run).catch(() => null);
  return response(request, {
    run: run.handle, local_stopped: stopped, remote_stop_confirmed: run.result?.remoteStopConfirmed ?? 'unknown',
    ...(!stopped ? { code: 'localStopUnconfirmed', message: 'Local stopping is not confirmed. Retry stop with this handle.' } : {}),
  }, stopped ? 0 : 1);
}
