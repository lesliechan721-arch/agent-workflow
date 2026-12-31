import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { assertLinuxProcfsProcessVisibility, readLinuxMarkerScan, type LinuxMarkerScan } from './linux-process-marker.js';
import { DARWIN_PROCESS_MARKER_SCRIPT } from './darwin-process-marker.js';
import {
  DEFAULT_PROCESS_MARKER_ENV,
  MARKER_SCAN_COLLECTION_MS,
  MARKER_SCAN_MIN_SHARED_BUDGET_MS,
  POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS,
  PROCESS_TREE_MAX_BUFFER_BYTES,
  PROCESS_TREE_SETTLE_MS,
  cleanupUnconfirmed,
  commandFailure,
  defaultExecFile,
  posixCommandTimeout,
  posixInspectionTimeout,
  usesLinuxProcfs,
  type MarkerOutput,
  type ObservationState,
  type PosixMarkerScan,
  type PosixProcessSnapshot,
  type ProcessCommandFailure,
  type ProcessCommandPromise,
  type ProcessCommandResult,
  type ProcessEntry,
  type ProcessQueryDiagnostic,
  type ProcessTreeDependencies,
  type ProcessTreeInspectionLease,
  type ProcessTreeSentinel,
} from './process-tree-types.js';

export { usesLinuxProcfs };

export function measureProcessQuery<T>(
  kind: ProcessQueryDiagnostic['kind'],
  timeoutMs: number,
  start: (callback: (result: ProcessCommandResult<T>) => void) => unknown,
  expire?: () => void,
): ProcessCommandPromise<T> {
  const startedAt = Date.now();
  const query: ProcessQueryDiagnostic = {
    kind,
    startedAt, deadline: startedAt + timeoutMs, callbackState: 'pending', completion: 'pending',
  };
  const pending = new Promise<ProcessCommandResult<T>>((resolve) => {
    let settled = false;
    const finish = (result: ProcessCommandResult<T>, completion: ProcessQueryDiagnostic['completion']): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      query.settledAt = Date.now();
      query.completion = completion;
      if (completion === 'synchronous-error' && query.callbackState === 'pending') query.callbackState = 'not-called';
      if (result.failure) query.failureReason = result.failure.reason;
      resolve({ ...result, query: { ...query } });
    };
    const timeout = setTimeout(() => {
      finish({ output: null, failure: commandFailure('deadline-exceeded') }, 'deadline');
      expire?.();
    }, timeoutMs);
    timeout.unref();

    try {
      start((result) => {
        query.callbackAt = Date.now();
        query.callbackState = 'returned';
        finish(result, 'callback');
      });
    } catch (error) {
      finish({ output: null, failure: commandFailure('synchronous-error', error) }, 'synchronous-error');
    }
  });
  return Object.assign(pending, { query });
}

export function runCommandWithDiagnostics(
  command: string,
  args: string[],
  execFileImpl: NonNullable<ProcessTreeDependencies['execFile']>,
  timeoutMs: number,
): ProcessCommandPromise {
  const kind = command === '/usr/bin/osascript' ? 'darwin-marker' : args[0] === 'eww' ? 'marker' : 'identity';
  const options = {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: PROCESS_TREE_MAX_BUFFER_BYTES,
    ...(command === 'ps' ? { env: { ...process.env, LC_ALL: 'C' } } : {}),
  };
  return measureProcessQuery(kind, timeoutMs, complete => execFileImpl(command, args, options, (error, output) =>
    complete(error ? { output: null, failure: commandFailure('callback-error', error) } : { output })));
}

export function runCommand(
  command: string,
  args: string[],
  execFileImpl: NonNullable<ProcessTreeDependencies['execFile']>,
  timeoutMs: number,
): Promise<string | null> {
  return runCommandWithDiagnostics(command, args, execFileImpl, timeoutMs)
    .then((result) => result.output);
}

export function parsePosixProcessTable(stdout: string): Map<number, ProcessEntry> {
  const table = new Map<number, ProcessEntry>();
  for (const line of stdout.split('\n')) {
    const groupMatch = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
    if (groupMatch) {
      table.set(Number(groupMatch[1]), {
        ppid: Number(groupMatch[2]),
        pgid: Number(groupMatch[3]),
        state: groupMatch[4],
        startTime: groupMatch[5].replace(/\s+/gu, ' '),
      });
      continue;
    }
    const legacyMatch = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
    if (!legacyMatch) continue;
    table.set(Number(legacyMatch[1]), {
      ppid: Number(legacyMatch[2]),
      state: legacyMatch[3],
      startTime: legacyMatch[4].replace(/\s+/gu, ' '),
    });
  }
  return table;
}

export function parseCompletePosixIdentityTable(stdout: string): Map<number, ProcessEntry> | undefined {
  const lines = stdout.split('\n').filter((line) => line.trim());
  if (lines.length === 0) return undefined;
  const pids = new Set<number>();
  for (const line of lines) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+[A-Za-z?]\s+\S{3}\s+\S{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}\s*$/u.exec(line);
    if (!row) return undefined;
    const pid = Number(row[1]);
    if (pid <= 0 || pids.has(pid) || ![pid, Number(row[2]), Number(row[3])].every(Number.isSafeInteger)) {
      return undefined;
    }
    pids.add(pid);
  }
  return parsePosixProcessTable(stdout);
}

export function parsePosixMarkerScan(stdout: MarkerOutput): PosixMarkerScan {
  if (typeof stdout !== 'string') return stdout;
  const table = new Map<number, ProcessEntry>();
  const commands = new Map<number, string>();
  const unreadablePids = new Set<number>();
  for (const line of stdout.split('\n')) {
    const actual = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S{3}\s+\S{3}\s+\d+\s+\S+\s+\d{4})\s+(.*)$/u.exec(line);
    const synthetic = actual ??
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (!synthetic) continue;
    const pid = Number(synthetic[1]);
    table.set(pid, {
      ppid: Number(synthetic[2]),
      pgid: Number(synthetic[3]),
      state: synthetic[4],
      startTime: synthetic[5].replace(/\s+/gu, ' '),
    });
    commands.set(pid, synthetic[6]);
    // macOS ps can retain an earlier live state after argv/environment becomes unreadable.
    const command = synthetic[6].trim();
    if (!command || command === '<defunct>' || /^\([^)]*\)$/u.test(command)) {
      unreadablePids.add(pid);
    }
  }
  return { table, commands, unreadablePids };
}

export function unreadableMarkerPids(
  scan: PosixMarkerScan | undefined,
  platform: NodeJS.Platform,
  markerPids: ReadonlySet<number>,
): Set<number> {
  if (!scan) return new Set();
  if (platform !== 'linux' || 'markerPidsByValue' in scan) return scan.unreadablePids;
  const unreadable = new Set(scan.unreadablePids);
  // procps uses [comm] when command arguments cannot be read. A stale live
  // state does not make that fallback complete environment evidence.
  for (const [pid, command] of scan.commands) {
    if (!markerPids.has(pid) && /^\[[^\]]*\](?:\s+<defunct>)?$/u.test(command.trim())) unreadable.add(pid);
  }
  return unreadable;
}

export function parseMarkerProcessIds(
  scan: PosixMarkerScan,
  markerEnvironmentVariable: string,
  marker: string,
): Set<number> {
  if ('markerPidsByValue' in scan) return new Set(scan.markerPidsByValue.get(marker));
  const processIds = new Set<number>();
  const assignment = `${markerEnvironmentVariable}=${marker}`;
  for (const [pid, command] of scan.commands) {
    if (command.split(/\s+/u).includes(assignment)) processIds.add(pid);
  }
  return processIds;
}

export async function readPosixProcessTable(
  platform: NodeJS.Platform,
  execFileImpl: NonNullable<ProcessTreeDependencies['execFile']>,
  markerEnvironmentVariable: string,
  marker?: string,
  timeoutMs: number = posixCommandTimeout(platform),
  confirmUnmarkedPid?: number,
): Promise<PosixProcessSnapshot | null> {
  const identityArgs = ['-A', '-o', 'pid=,ppid=,pgid=,state=,lstart='];
  const markerArgs = ['eww', '-A', '-o', 'pid=,ppid=,pgid=,state=,lstart=,command='];
  const lookupStartedAt = Date.now();
  const [identityResult, initialMarkerResult] = await Promise.all([
    runCommandWithDiagnostics('ps', identityArgs, execFileImpl, timeoutMs),
    marker === undefined
      ? Promise.resolve<ProcessCommandResult>({ output: '' })
      : runCommandWithDiagnostics('ps', markerArgs, execFileImpl, timeoutMs),
  ]);
  if (identityResult.output === null) return null;
  const queries = [identityResult.query, initialMarkerResult.query]
    .filter((query): query is ProcessQueryDiagnostic => query !== undefined);
  let markerResult = initialMarkerResult;
  let markerLookupAttempts = marker === undefined ? 0 : 1;
  const retryTimeoutMs = timeoutMs - (Date.now() - lookupStartedAt);
  if (marker !== undefined && markerResult.output === null && retryTimeoutMs > 0) {
    markerLookupAttempts += 1;
    markerResult = await runCommandWithDiagnostics(
      'ps',
      markerArgs,
      execFileImpl,
      retryTimeoutMs,
    );
    if (markerResult.query) queries.push(markerResult.query);
  }
  const markerOutput = markerResult.output;
  const markerScan = markerOutput === null ? undefined : parsePosixMarkerScan(markerOutput);
  const table = markerScan?.table ?? parsePosixProcessTable(identityResult.output);
  const markerPids = marker === undefined || !markerScan
    ? new Set<number>()
    : parseMarkerProcessIds(markerScan, markerEnvironmentVariable, marker);
  const confirmedUnmarkedPids = new Set<number>();
  const unmarkedEntry = confirmUnmarkedPid === undefined || markerPids.has(confirmUnmarkedPid)
    ? undefined
    : table.get(confirmUnmarkedPid);
  if (unmarkedEntry && !unmarkedEntry.state?.startsWith('Z')) {
    const confirmationOutput = await runCommand('ps', markerArgs, execFileImpl, timeoutMs);
    if (confirmationOutput === null) return null;
    const confirmationScan = parsePosixMarkerScan(confirmationOutput);
    const confirmedEntry = confirmationScan.table.get(confirmUnmarkedPid!);
    if (
      confirmedEntry?.startTime === unmarkedEntry.startTime &&
      !parseMarkerProcessIds(
        confirmationScan,
        markerEnvironmentVariable,
        marker!,
      ).has(confirmUnmarkedPid!) &&
      !confirmedEntry.state?.startsWith('Z')
    ) {
      confirmedUnmarkedPids.add(confirmUnmarkedPid!);
    }
  }
  return {
    table,
    markerPids,
    unreadableMarkerPids: unreadableMarkerPids(markerScan, platform, markerPids),
    markerLookupSucceeded: marker === undefined || markerOutput !== null,
    markerLookupAttempts,
    markerScanStartedAt: lookupStartedAt,
    snapshotStartedAt: lookupStartedAt,
    snapshotDeadline: lookupStartedAt + posixInspectionTimeout(platform),
    queries,
    ...(markerResult.failure ? { markerLookupFailure: markerResult.failure } : {}),
    confirmedUnmarkedPids,
  };
}

export function readPosixIdentityTable(
  execFileImpl: NonNullable<ProcessTreeDependencies['execFile']>,
  timeoutMs = POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS,
): ProcessCommandPromise {
  return runCommandWithDiagnostics(
    'ps',
    ['-A', '-o', 'pid=,ppid=,pgid=,state=,lstart='],
    execFileImpl,
    timeoutMs,
  );
}

export function readPosixMarkerOutput(
  execFileImpl: NonNullable<ProcessTreeDependencies['execFile']>,
  timeoutMs = POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS,
): ProcessCommandPromise {
  return runCommandWithDiagnostics(
    'ps',
    ['eww', '-A', '-o', 'pid=,ppid=,pgid=,state=,lstart=,command='],
    execFileImpl,
    timeoutMs,
  );
}

export function queryLinuxMarkers(
  timeoutMs: number,
  markers: Set<string>,
  name = DEFAULT_PROCESS_MARKER_ENV,
  requireProcessVisibility = false,
  selectedPids?: ReadonlySet<number>,
): ProcessCommandPromise<LinuxMarkerScan> {
  const controller = new AbortController();
  const deadline = performance.now() + timeoutMs;
  return measureProcessQuery(markers.size ? 'marker' : 'identity', timeoutMs, complete => {
    const read = () => readLinuxMarkerScan(name, markers, controller.signal, PROCESS_TREE_MAX_BUFFER_BYTES, undefined, selectedPids);
    const scan = () => read().catch(async (error: unknown) => {
      // A full scan can cross the reaping of an unrelated task. A scoped
      // confirmation is already the last read for those specific identities.
      if (selectedPids !== undefined || controller.signal.aborted ||
        !(error && typeof error === 'object' && 'code' in error && error.code === 'PROCFS_INVALID_IDENTITY') ||
        performance.now() + PROCESS_TREE_SETTLE_MS >= deadline) throw error;
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, PROCESS_TREE_SETTLE_MS);
        timer.unref();
        controller.signal.addEventListener('abort', finish, { once: true });
      });
      if (controller.signal.aborted || performance.now() >= deadline) throw error;
      return read();
    });
    const pending = requireProcessVisibility
      ? assertLinuxProcfsProcessVisibility(controller.signal).then(scan)
      : scan();
    void pending
      .then(output => complete(performance.now() < deadline ? { output }
        : { output: null, failure: commandFailure('deadline-exceeded') }),
      error => {
        controller.abort();
        complete({ output: null, failure: commandFailure('callback-error', error) });
      });
  }, () => controller.abort());
}

/** @internal Confirms an existing Linux group has only zombie members after group SIGKILL. */
export async function hasOnlyZombieLinuxProcessGroupMembers(pgid: number, timeoutMs: number): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const { output } = await queryLinuxMarkers(
    Math.min(timeoutMs, POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS),
    new Set(),
    DEFAULT_PROCESS_MARKER_ENV,
    true,
  );
  if (output === null) return false;
  const members = [...output.table.values()].filter(entry => entry.pgid === pgid);
  // A zombie thread-group leader can still have another live thread.
  return members.length > 0 && members.every(entry => entry.state === 'Z' && entry.threadCount === 1);
}

interface PendingMarkerScan {
  expiresAt: number;
  marker: string;
  receive(lookup: ProcessCommandPromise<MarkerOutput>): void;
}

// All members of a batch use the same execution backend, inherited process
// view and byte limit. Only requests waiting to launch are kept.
const pendingMarkerScans = new WeakMap<object, PendingMarkerScan[]>();
const pendingLinuxMarkerScans = new Map<string, PendingMarkerScan[]>();

export function readObservationMarkerOutput(state: ObservationState, timeoutMs: number): ProcessCommandPromise<MarkerOutput> {
  const execFileImpl = state.dependencies.execFile ?? defaultExecFile;
  const linux = usesLinuxProcfs(state);
  const name = state.markerEnvironmentVariable;
  const launch = (budget: number, markers: Set<string>) => linux
    ? queryLinuxMarkers(budget, markers, name)
    : readPosixMarkerOutput(execFileImpl, budget);
  if ((!state.coalescePosixMarkerScans && !linux) || timeoutMs < MARKER_SCAN_MIN_SHARED_BUDGET_MS) {
    return launch(timeoutMs, new Set([state.marker!]));
  }
  const requestedAt = Date.now();
  const expiresAt = performance.now() + timeoutMs;
  const query: ProcessQueryDiagnostic = {
    kind: 'marker', startedAt: requestedAt, deadline: requestedAt + timeoutMs,
    callbackState: 'not-called', completion: 'pending',
  };
  const pending = new Promise<ProcessCommandResult<MarkerOutput>>((resolve) => {
    const expire = (): void => {
      if (query.completion !== 'pending') return;
      query.settledAt = Date.now();
      query.completion = 'deadline';
      query.failureReason = 'deadline-exceeded';
      resolve({ output: null, failure: commandFailure('deadline-exceeded'), query: { ...query } });
    };
    const timer = setTimeout(expire, timeoutMs);
    timer.unref();
    const request: PendingMarkerScan = {
      expiresAt, marker: state.marker!,
      receive(lookup) {
        if (query.completion !== 'pending') return;
        query.startedAt = lookup.query.startedAt;
        query.callbackState = 'pending';
        void lookup.then((result) => {
          clearTimeout(timer);
          if (query.completion !== 'pending') return;
          if (performance.now() >= expiresAt) {
            expire();
            return;
          }
          Object.assign(query, result.query, { deadline: requestedAt + timeoutMs });
          resolve({ ...result, query: { ...query } });
        });
      },
    };
    const waiting = linux ? pendingLinuxMarkerScans.get(name) : pendingMarkerScans.get(execFileImpl);
    if (waiting) {
      waiting.push(request);
      return;
    }
    const batch = [request];
    if (linux) pendingLinuxMarkerScans.set(name, batch);
    else pendingMarkerScans.set(execFileImpl, batch);
    const launchBatch = () => {
      if (linux) pendingLinuxMarkerScans.delete(name);
      else pendingMarkerScans.delete(execFileImpl);
      const now = performance.now();
      const live = batch.filter((member) => member.expiresAt > now);
      if (live.length === 0) return;
      const remaining = Math.ceil(Math.max(...live.map((member) => member.expiresAt - now)));
      const lookup = launch(remaining, new Set(live.map(member => member.marker)));
      for (const member of live) member.receive(lookup);
    };
    if (state.coalescePosixMarkerScans) setTimeout(launchBatch, MARKER_SCAN_COLLECTION_MS);
    else queueMicrotask(launchBatch);
  });
  return Object.assign(pending, { query });
}

export async function confirmDarwinMarkers(
  snapshot: PosixProcessSnapshot,
  pids: readonly number[],
  markerEnvironmentVariable: string,
  marker: string,
  execFileImpl: NonNullable<ProcessTreeDependencies['execFile']>,
  deadline: number,
): Promise<Map<number, ProcessEntry> | undefined> {
  const query = async (command: string, args: string[]): Promise<ProcessCommandResult> => {
    const remaining = deadline - Date.now();
    return remaining > 0
      ? runCommandWithDiagnostics(command, args, execFileImpl, remaining)
      : { output: null, failure: commandFailure('deadline-exceeded') };
  };
  const failed = (failure: ProcessCommandFailure): undefined => {
    snapshot.markerLookupSucceeded = false;
    snapshot.markerLookupFailure = failure;
    return undefined;
  };
  snapshot.markerLookupAttempts += 1;
  const result = await query('/usr/bin/osascript', ['-l', 'JavaScript', '-e', DARWIN_PROCESS_MARKER_SCRIPT,
    JSON.stringify({ pids, token: Buffer.from(`\0${markerEnvironmentVariable}=${marker}\0`).toString('base64') })]);
  if (result.query && (snapshot.queries?.length ?? 0) < 8) (snapshot.queries ??= []).push(result.query);
  if (result.output === null) return failed(result.failure);
  const markers = new Map<number, boolean | null>();
  try {
    const rows: unknown = JSON.parse(result.output);
    if (!Array.isArray(rows) || rows.length !== pids.length) throw new Error();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || !pids.includes(row.pid) || markers.has(row.pid)
        || ![true, false, null].includes(row.marker)
        || !Number.isInteger(row.errno) || row.errno < 0 || row.errno > 255
        || row.marker !== null && row.errno !== 0) throw new Error();
      markers.set(row.pid, row.marker);
    }
  } catch {
    return failed(commandFailure('callback-error', { code: 'DARWIN_MARKER_RESULT_INVALID' }));
  }
  const identity = await query('ps', ['-A', '-o', 'pid=,ppid=,pgid=,state=,lstart=']);
  if (identity.query && (snapshot.queries?.length ?? 0) < 8) (snapshot.queries ??= []).push(identity.query);
  if (identity.output === null) return failed(identity.failure);
  if (Date.now() >= deadline) return failed(commandFailure('deadline-exceeded'));
  const confirmed = parsePosixProcessTable(identity.output);
  if (Date.now() >= deadline) return failed(commandFailure('deadline-exceeded'));
  if (!confirmed.has(process.pid)) {
    return failed(commandFailure('callback-error', { code: 'DARWIN_IDENTITY_RESULT_INVALID' }));
  }
  snapshot.table = new Map(snapshot.table);
  snapshot.unreadableMarkerPids = new Set(snapshot.unreadableMarkerPids);
  for (const pid of pids) {
    const before = snapshot.table.get(pid);
    const after = confirmed.get(pid);
    if (!before || !after || before.startTime !== after.startTime) {
      // Never assign a read to a replacement PID, or signal it using old evidence.
      snapshot.table.delete(pid);
      snapshot.markerPids.delete(pid);
      snapshot.unreadableMarkerPids.delete(pid);
      continue;
    }
    if (after.state?.startsWith('Z')) {
      snapshot.table.set(pid, { ...before, state: after.state });
      snapshot.unreadableMarkerPids.delete(pid);
      continue;
    }
    const matches = markers.get(pid);
    if (matches === true) {
      snapshot.markerPids.add(pid);
      snapshot.unreadableMarkerPids.delete(pid);
    } else {
      snapshot.markerPids.delete(pid);
      if (matches === null) snapshot.unreadableMarkerPids.add(pid);
    }
  }
  // Preserve the original row's PGID as evidence; the caller checks fresh PGIDs
  // separately so neither a departure nor a later return can erase a violation.
  return confirmed;
}

export function posixMarkerLookupFailure(
  snapshot: Pick<PosixProcessSnapshot, 'markerLookupAttempts' | 'markerLookupFailure'>,
  stage: string,
): Error {
  const fields = [
    `stage=${stage}`,
    `attempts=${snapshot.markerLookupAttempts}`,
    `reason=${snapshot.markerLookupFailure?.reason ?? 'unknown'}`,
  ];
  if (snapshot.markerLookupFailure?.code !== undefined) {
    fields.push(`code=${snapshot.markerLookupFailure.code}`);
  }
  if (snapshot.markerLookupFailure?.signal !== undefined) {
    fields.push(`signal=${snapshot.markerLookupFailure.signal}`);
  }
  if (snapshot.markerLookupFailure?.killed !== undefined) {
    fields.push(`killed=${snapshot.markerLookupFailure.killed}`);
  }
  return cleanupUnconfirmed(`POSIX process marker lookup failed (${fields.join(', ')}).`);
}

export async function defaultCreateSentinel(
  markerEnvironmentVariable: string,
  marker: string,
): Promise<ProcessTreeSentinel> {
  const child = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 60_000)'],
    {
      env: { [markerEnvironmentVariable]: marker },
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  await once(child, 'spawn');
  if (child.pid === undefined) throw cleanupUnconfirmed('inspection sentinel did not start.');
  return {
    pid: child.pid,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, 'close').then(() => undefined);
      try {
        child.kill('SIGKILL');
      } catch {
        // The controlled sentinel can exit before release.
      }
      await closed;
    },
  };
}

export function validateLeaseSnapshot(
  snapshot: PosixProcessSnapshot,
  lease: ProcessTreeInspectionLease,
  stage: string,
): Error | undefined {
  if (!snapshot.markerLookupSucceeded) {
    return posixMarkerLookupFailure(snapshot, stage);
  }
  const sentinelEntry = snapshot.table.get(lease.sentinel.pid);
  if (
    sentinelEntry?.startTime !== lease.sentinel.startTime ||
    !snapshot.markerPids.has(lease.sentinel.pid)
  ) {
    return cleanupUnconfirmed('POSIX inspection sentinel could not be verified.');
  }
  return undefined;
}
