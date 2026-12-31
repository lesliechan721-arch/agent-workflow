import { execFile } from 'node:child_process';
import type { LinuxMarkerScan } from './linux-process-marker.js';
import { readWindowsNativeProcessTable, type WindowsNativeProcessRow } from './windows-native.js';

export type KillSignal = 'SIGTERM' | 'SIGKILL';
export type PosixSignal = KillSignal | 'SIGSTOP';
export const DEFAULT_PROCESS_MARKER_ENV = 'AW_NATIVE_CLI_PROCESS_MARKER';
export const PROCESS_TREE_COMMAND_TIMEOUT_MS = 1_000;
export const POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS = 2_000;
export const DARWIN_PROCESS_TREE_COMMAND_TIMEOUT_MS = 5_000;
// Hosted macOS scans can exceed two seconds. Reserve a bounded confirmation
// window so a successful slow scan does not consume its own follow-up budget.
export function posixCommandTimeout(platform: NodeJS.Platform): number {
  return platform === 'darwin' ? DARWIN_PROCESS_TREE_COMMAND_TIMEOUT_MS : POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS;
}

export function posixInspectionTimeout(platform: NodeJS.Platform): number {
  return platform === 'darwin'
    ? DARWIN_PROCESS_TREE_COMMAND_TIMEOUT_MS + POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS
    : POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS;
}
export const PROCESS_TREE_IDENTITY_INTERVAL_MS = 250;
export const PROCESS_TREE_MARKER_INTERVAL_MS = 1_000;
export const PROCESS_TREE_TERMINATION_GRACE_MS = 250;
export const PROCESS_TREE_SETTLE_MS = 50;
// TERM, KILL and verification each take a fresh snapshot. Allow another
// 500ms for timer dispatch so the final inspection can report its own failure.
export const DARWIN_PROCESS_TREE_CLEANUP_TIMEOUT_MS =
  3 * posixInspectionTimeout('darwin') + PROCESS_TREE_TERMINATION_GRACE_MS + PROCESS_TREE_SETTLE_MS + 500;
export const PROCESS_TREE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const LINUX_PS_INVALID_PGID = 0xffff_ffff;
export const MARKER_SCAN_COLLECTION_MS = 2;
export const MARKER_SCAN_MIN_SHARED_BUDGET_MS = 20;

export interface ProcessEntry {
  ppid: number;
  pgid?: number;
  startTime: string;
  creationTime?: bigint;
  state?: string;
}

export interface ProcessIdentity {
  pid: number;
  startTime: string;
  creationTime?: bigint;
}

export interface ProcessCommandFailure {
  reason: 'callback-error' | 'deadline-exceeded' | 'synchronous-error';
  code?: string | number;
  signal?: string;
  killed?: boolean;
}

export interface ProcessQueryDiagnostic {
  kind: 'identity' | 'marker' | 'darwin-marker';
  startedAt: number;
  deadline: number;
  callbackAt?: number;
  settledAt?: number;
  callbackState: 'returned' | 'pending' | 'not-called';
  completion: 'pending' | 'callback' | 'deadline' | 'synchronous-error';
  failureReason?: ProcessCommandFailure['reason'];
}

export type ProcessCommandResult<T = string> = (
  | { output: T; failure?: never }
  | { output: null; failure: ProcessCommandFailure }
) & { query?: ProcessQueryDiagnostic };
export type ProcessCommandPromise<T = string> = Promise<ProcessCommandResult<T>> & { readonly query: ProcessQueryDiagnostic };

export interface PosixProcessSnapshot {
  table: Map<number, ProcessEntry>;
  sampledPids?: ReadonlySet<number>;
  markerPids: Set<number>;
  unreadableMarkerPids: Set<number>;
  markerLookupSucceeded: boolean;
  markerLookupAttempts: number;
  markerScanStartedAt?: number;
  markerLookupFailure?: ProcessCommandFailure;
  confirmedUnmarkedPids: Set<number>;
  replacementPids?: Set<number>;
  snapshotStartedAt?: number;
  snapshotDeadline?: number;
  queries?: ProcessQueryDiagnostic[];
}

export function posixSnapshotDeadline(
  snapshot: PosixProcessSnapshot,
  platform: NodeJS.Platform,
  deadline = Infinity,
): number {
  return Math.min((snapshot.markerScanStartedAt ?? Date.now()) + posixInspectionTimeout(platform), deadline);
}

export function confirmationDeadline(snapshotDeadline: number, queryTimeoutMs = POSIX_PROCESS_TREE_COMMAND_TIMEOUT_MS): number {
  return Math.min(snapshotDeadline, Date.now() + queryTimeoutMs);
}

export interface PsMarkerScan {
  table: Map<number, ProcessEntry>;
  commands: Map<number, string>;
  unreadablePids: Set<number>;
}

export type PosixMarkerScan = PsMarkerScan | LinuxMarkerScan;
export type MarkerOutput = string | LinuxMarkerScan;

export interface ProcessTreeDependencies {
  platform?: NodeJS.Platform;
  markerEnvironmentVariable?: string;
  /** Coalesce newly requested marker scans for native command cleanup. */
  coalescePosixMarkerScans?: boolean;
  /** Internal: the POSIX root has exited; take the first marker scan at termination. */
  deferInitialLookup?: boolean;
  /** Use Linux procfs for the complete lifetime of an explicitly leased observation. */
  linuxProcessInspection?: 'procfs';
  /** Continuously verify markers without requiring all descendants to share a process group. */
  enforceProcessMarker?: boolean;
  /** Enforce the custom provider contract, including continuous marker verification. */
  enforceCooperativeProcessGroup?: boolean;
  kill?: (pid: number, signal: PosixSignal) => void;
  execFile?: (
    command: string,
    args: string[],
    options: { timeout: number; windowsHide: boolean; maxBuffer: number; env?: NodeJS.ProcessEnv },
    callback: (error: Error | null, stdout: string) => void,
  ) => unknown;
  /** Physical executor for shared ps samples. Private queries still use execFile. */
  posixSamplerExecFile?: ProcessTreeDependencies['execFile'];
  windowsJobHelperPath?: string;
  windowsProcessTable?: (requiredPids: readonly number[]) => Promise<WindowsNativeProcessRow[]>;
  createSentinel?: (
    markerEnvironmentVariable: string,
    marker: string,
  ) => Promise<ProcessTreeSentinel>;
  /** Diagnostic only. Times are epoch milliseconds; callback failures cannot change inspection. */
  onLinuxMarkerIdentityConfirmation?: (confirmation: {
    rootPid: number;
    pid: number;
    startTime: string;
    phase: 'post-marker-confirmation';
    queryStartedAt: number;
    queryCompletedAt: number;
    deadline: number;
    result: 'absent' | 'present' | 'unknown';
  }) => void;
}

export interface ProcessTreeSentinel {
  pid: number;
  stop(): Promise<void>;
}

export interface ProcessTreeInspectionLease {
  readonly marker: string;
  readonly sentinel: ProcessIdentity;
  release(): Promise<void>;
}

export interface ProcessTreeObservation {
  readonly pid: number;
  readonly diagnostics: ProcessTreeDiagnostic[];
  onFailure(listener: (error: Error) => void): () => void;
  dispose(): void;
}

/** Bounded process metadata only: never retain commands, environments, or marker values. */
export interface ProcessTreeDiagnostic {
  capturedAt: string;
  stage: string;
  reason: string;
  rootPid: number;
  rootPgid?: number;
  rootPgidMode?: 'owned' | 'shared' | 'missing' | 'reused';
  affectedPids: number[];
  markerLookupSucceeded: boolean | null;
  lookupFailure?: ProcessCommandFailure;
  snapshotStartedAt?: number;
  snapshotDeadline?: number;
  markerLookupAttempts?: number;
  queries?: ProcessQueryDiagnostic[];
  sentinel?: {
    pid: number;
    knownStartTime: string;
    present: boolean | null;
    startTime?: string;
    identityMatches: boolean | null;
    markerMatches: boolean | null;
  };
  processes: Array<{
    pid: number;
    present: boolean | null;
    knownStartTime?: string;
    ppid?: number;
    pgid?: number;
    startTime?: string;
    state?: string;
    markerMatches: boolean | null;
  }>;
}

export interface ProcessTreeTerminationOptions {
  observation?: ProcessTreeObservation;
  requireConfirmedCleanup?: boolean;
  allowUnobservedWindowsProcessOnNormalCompletion?: boolean;
  allowInspectionUnavailable?: boolean;
  requireDescendantsExitedBeforeCompletion?: boolean;
}

export interface ObservationState {
  pid: number;
  platform: NodeJS.Platform;
  marker?: string;
  markerEnvironmentVariable: string;
  coalescePosixMarkerScans: boolean;
  lease?: ProcessTreeInspectionLease;
  dependencies: ProcessTreeDependencies;
  root?: ProcessIdentity;
  rootPgid?: number;
  rootPgidMode?: ProcessTreeDiagnostic['rootPgidMode'];
  rootDiscoveryPending: boolean;
  unmarkedRootCandidate?: ProcessIdentity;
  initialWindowsLookupSucceeded: boolean;
  // Historical marker evidence belongs to one lifetime, never to a PID alone.
  descendants: Map<number, ProcessIdentity & { markerConfirmed?: true }>;
  failure?: Error;
  diagnostics: ProcessTreeDiagnostic[];
  failureListeners: Set<(error: Error) => void>;
  initialLookup: Promise<void>;
  sampler?: PosixProcessSampler;
  excludedInitialMarkerQuery?: Promise<void>;
  initialProcfsMarkerDelivery?: Promise<void>;
  initialFreshMarkerRead?: Promise<void>;
  preFreshIdentityQuery?: Promise<void>;
  deferredSamplerDelivery?: Promise<void>;
  finalSamplerQueries?: ReadonlySet<Promise<void> | undefined>;
  disposed: boolean;
}

export interface SamplerDeliveries {
  byState: ReadonlyMap<ObservationState, Promise<void>>;
  shared: Promise<void>[];
}

export interface PosixProcessSampler {
  readonly linuxMarkerEnvironmentVariable?: string;
  readonly platform: NodeJS.Platform;
  readonly execFile: NonNullable<ProcessTreeDependencies['execFile']>;
  readonly states: Set<ObservationState>;
  identityTable?: Map<number, ProcessEntry>;
  identityFailure?: ProcessCommandFailure;
  identityQuery?: ProcessQueryDiagnostic;
  identityCompletedAt: number;
  identityInFlight?: Promise<void>;
  identityDeliveries?: Promise<SamplerDeliveries>;
  identityDelivering?: boolean;
  markerScan?: PosixMarkerScan;
  markerFailure?: ProcessCommandFailure;
  markerQuery?: ProcessQueryDiagnostic;
  markerCompletedAt: number;
  markerInFlight?: Promise<void>;
  markerInFlightMarkers?: ReadonlySet<string>;
  markerDeliveries?: Promise<SamplerDeliveries>;
  markerDelivering?: boolean;
  identityTimer?: NodeJS.Timeout;
  markerTimer?: NodeJS.Timeout;
}


export interface GroupDepartureSample {
  table: ReadonlyMap<number, ProcessEntry>;
  expectedPgid: number;
  pids: number[];
  sourceQuery?: ProcessCommandResult<MarkerOutput> | 'snapshot';
}


export const defaultExecFile: NonNullable<ProcessTreeDependencies['execFile']> = (
  command,
  args,
  options,
  callback,
) => execFile(command, args, options, (error, stdout) => callback(error, stdout));

export function safeCommandFailureValue(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/u.test(value)) return undefined;
  return value;
}

export function commandFailure(
  reason: ProcessCommandFailure['reason'],
  error?: unknown,
): ProcessCommandFailure {
  const details = error && typeof error === 'object'
    ? error as { code?: unknown; signal?: unknown; killed?: unknown }
    : {};
  const code = safeCommandFailureValue(details.code);
  const signal = safeCommandFailureValue(details.signal);
  return {
    reason,
    ...(code !== undefined ? { code } : {}),
    ...(typeof signal === 'string' ? { signal } : {}),
    ...(typeof details.killed === 'boolean' ? { killed: details.killed } : {}),
  };
}


export function cleanupUnconfirmed(detail: string): Error {
  return new Error(`Process tree cleanup unconfirmed: ${detail}`);
}

export function identityMatches(
  identity: ProcessIdentity | undefined,
  table: ReadonlyMap<number, ProcessEntry>,
): identity is ProcessIdentity {
  return identity !== undefined && table.get(identity.pid)?.startTime === identity.startTime;
}

export function posixIdentityMatches(
  identity: ProcessIdentity | undefined,
  snapshot: PosixProcessSnapshot,
): identity is ProcessIdentity {
  return identityMatches(identity, snapshot.table);
}

export function usesLinuxProcfs(state: ObservationState): boolean {
  if (state.dependencies.linuxProcessInspection === 'procfs') return true;
  return state.platform === 'linux' && process.platform === 'linux' && state.dependencies.execFile === undefined
    && state.dependencies.posixSamplerExecFile === undefined
    && state.marker !== undefined && state.markerEnvironmentVariable === DEFAULT_PROCESS_MARKER_ENV
    && !state.lease && !state.dependencies.enforceProcessMarker && !state.dependencies.enforceCooperativeProcessGroup;
}


export async function readWindowsProcessTable(
  state: ObservationState,
  pendingPids: Iterable<number> = [],
): Promise<Map<number, ProcessEntry> | null> {
  const requiredPids = [...new Set([
    process.pid,
    state.pid,
    ...state.descendants.keys(),
    ...pendingPids,
  ])];
  try {
    const rows = state.dependencies.windowsProcessTable
      ? await state.dependencies.windowsProcessTable(requiredPids)
      : await readWindowsNativeProcessTable(requiredPids, { helperPath: state.dependencies.windowsJobHelperPath });
    return new Map(rows.map((row) => [row.pid, {
      ppid: row.ppid,
      startTime: row.started,
      creationTime: BigInt(row.started),
    }]));
  } catch {
    return null;
  }
}

export function collectDescendantProcessIds(
  rootPid: number,
  table: ReadonlyMap<number, ProcessEntry>,
): Set<number> {
  const childrenByParent = new Map<number, number[]>();
  for (const [processId, entry] of table) {
    const children = childrenByParent.get(entry.ppid) ?? [];
    children.push(processId);
    childrenByParent.set(entry.ppid, children);
  }
  const descendants = new Set<number>();
  const visited = new Set([rootPid]);
  const pending = [rootPid];
  while (pending.length > 0) {
    const parent = pending.shift()!;
    for (const childPid of childrenByParent.get(parent) ?? []) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      descendants.add(childPid);
      pending.push(childPid);
    }
  }
  return descendants;
}

export function collectComparableWindowsDescendantProcessIds(
  root: ProcessIdentity | undefined,
  table: ReadonlyMap<number, ProcessEntry>,
): Set<number> {
  if (root?.creationTime === undefined) return new Set();
  const childrenByParent = new Map<number, number[]>();
  for (const [processId, entry] of table) {
    const children = childrenByParent.get(entry.ppid) ?? [];
    children.push(processId);
    childrenByParent.set(entry.ppid, children);
  }
  const descendants = new Set<number>();
  const visited = new Set([root.pid]);
  const pending = [root];
  while (pending.length > 0) {
    const parent = pending.shift()!;
    for (const childPid of childrenByParent.get(parent.pid) ?? []) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      const entry = table.get(childPid)!;
      if (
        entry.creationTime === undefined ||
        parent.creationTime === undefined ||
        entry.creationTime < parent.creationTime
      ) continue;
      descendants.add(childPid);
      pending.push({
        pid: childPid,
        startTime: entry.startTime,
        creationTime: entry.creationTime,
      });
    }
  }
  return descendants;
}

export function refreshDescendants(
  root: ProcessIdentity | undefined,
  knownDescendants: Map<number, ProcessIdentity>,
  table: ReadonlyMap<number, ProcessEntry>,
  requireComparableCreationOrder: boolean = false,
): void {
  const childrenByParent = new Map<number, number[]>();
  for (const [processId, entry] of table) {
    const children = childrenByParent.get(entry.ppid) ?? [];
    children.push(processId);
    childrenByParent.set(entry.ppid, children);
  }
  const roots = [root, ...knownDescendants.values()].filter(
    (identity): identity is ProcessIdentity =>
      identity !== undefined && table.get(identity.pid)?.startTime === identity.startTime,
  );
  const pending = [...roots];
  const visited = new Set(pending.map((identity) => identity.pid));
  while (pending.length > 0) {
    const parent = pending.shift()!;
    for (const descendantPid of childrenByParent.get(parent.pid) ?? []) {
      if (visited.has(descendantPid)) continue;
      visited.add(descendantPid);
      const entry = table.get(descendantPid)!;
      if (
        requireComparableCreationOrder &&
        (
          parent.creationTime === undefined ||
          entry.creationTime === undefined ||
          entry.creationTime < parent.creationTime
        )
      ) continue;
      const knownIdentity = knownDescendants.get(descendantPid);
      if (knownIdentity && knownIdentity.startTime !== entry.startTime) continue;
      const identity = {
        pid: descendantPid,
        startTime: entry.startTime,
        ...(entry.creationTime !== undefined ? { creationTime: entry.creationTime } : {}),
      };
      knownDescendants.set(descendantPid, identity);
      pending.push(identity);
    }
  }
}

export function refreshObservedProcesses(
  state: ObservationState,
  table: ReadonlyMap<number, ProcessEntry>,
  markerPids: ReadonlySet<number> = new Set(),
  allowRootWithoutMarker: boolean = false,
): void {
  if (
    state.root === undefined &&
    (markerPids.has(state.pid) ||
      allowRootWithoutMarker ||
      (state.rootDiscoveryPending && (state.platform === 'win32' || state.marker === undefined)))
  ) {
    const entry = table.get(state.pid);
    if (entry && (state.platform !== 'win32' || entry.creationTime !== undefined)) {
      state.root = {
        pid: state.pid,
        startTime: entry.startTime,
        ...(entry.creationTime !== undefined ? { creationTime: entry.creationTime } : {}),
      };
    }
  }
  state.rootDiscoveryPending = false;
  for (const processId of markerPids) {
    if (processId === state.lease?.sentinel.pid) continue;
    if (processId === state.root?.pid) continue;
    const entry = table.get(processId);
    if (!entry) continue;
    if (state.platform === 'win32' && entry.creationTime === undefined) continue;
    const known = state.descendants.get(processId);
    // An exact procfs marker can establish a newer lifetime of the same PID.
    // Keep just that identity for subsequent checks, never an older sample.
    if (!known || known.startTime === entry.startTime ||
      (usesLinuxProcfs(state) && BigInt(entry.startTime) > BigInt(known.startTime))) {
      state.descendants.set(processId, {
        pid: processId,
        startTime: entry.startTime,
        markerConfirmed: true,
        ...(entry.creationTime !== undefined ? { creationTime: entry.creationTime } : {}),
      });
    }
  }
  if (state.platform === 'win32' || state.marker === undefined) {
    refreshDescendants(
      state.root,
      state.descendants,
      table,
      state.platform === 'win32',
    );
  }
}
