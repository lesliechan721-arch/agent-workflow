import { randomUUID } from 'node:crypto';
import type { LinuxMarkerScan } from './linux-process-marker.js';

import {
  DEFAULT_PROCESS_MARKER_ENV,
  PROCESS_TREE_IDENTITY_INTERVAL_MS,
  PROCESS_TREE_MARKER_INTERVAL_MS,
  PROCESS_TREE_SETTLE_MS,
  cleanupUnconfirmed,
  commandFailure,
  confirmationDeadline,
  defaultExecFile,
  posixCommandTimeout,
  posixInspectionTimeout,
  posixSnapshotDeadline,
  readWindowsProcessTable,
  refreshObservedProcesses,
  type GroupDepartureSample,
  type MarkerOutput,
  type ObservationState,
  type PosixProcessSampler,
  type PosixProcessSnapshot,
  type ProcessCommandPromise,
  type ProcessCommandResult,
  type ProcessIdentity,
  type ProcessQueryDiagnostic,
  type ProcessTreeDependencies,
  type ProcessTreeInspectionLease,
  type ProcessTreeObservation,
  type SamplerDeliveries,
} from './process-tree-types.js';
import {
  confirmDarwinMarkers,
  defaultCreateSentinel,
  parseCompletePosixIdentityTable,
  parseMarkerProcessIds,
  parsePosixMarkerScan,
  parsePosixProcessTable,
  posixMarkerLookupFailure,
  queryLinuxMarkers,
  readObservationMarkerOutput,
  readPosixIdentityTable,
  readPosixMarkerOutput,
  readPosixProcessTable,
  unreadableMarkerPids,
  usesLinuxProcfs,
} from './process-tree-posix-query.js';
import {
  acceptPosixSnapshot,
  inspectPosixIdentities,
  latchObservationFailure,
  posixDiagnostic,
  recordMarkerLookupFailure,
  settleLinuxPsGroupDeparture,
  successfulPosixSnapshot,
} from './process-tree-posix-reconcile.js';

export const observationStates = new WeakMap<ProcessTreeObservation, ObservationState>();
export const posixSamplers = new Map<NodeJS.Platform, WeakMap<object, PosixProcessSampler>>();
const linuxProcfsSamplers = new Map<string, PosixProcessSampler>();
export const linuxInspectionLeases = new WeakMap<ProcessTreeInspectionLease, string>();
export const preLeaseMarkerQueries = new WeakMap<ProcessTreeInspectionLease, Promise<void>>();


export async function runLinuxProcfsPreflight(
  query: (
    timeoutMs: number,
    markers: Set<string>,
    name: string,
  ) => Promise<ProcessCommandResult<LinuxMarkerScan>>,
  timeoutMs: number,
  marker: string,
  markerEnvironmentVariable: string,
  sentinelPid: number,
  settleMs = PROCESS_TREE_SETTLE_MS,
): Promise<{ output: LinuxMarkerScan; attempts: number }> {
  const verified = (scan: LinuxMarkerScan | null): scan is LinuxMarkerScan =>
    scan !== null && scan.table.has(sentinelPid) && (scan.markerPidsByValue.get(marker)?.has(sentinelPid) ?? false);
  let attempts = 1;
  let preflight = await query(timeoutMs, new Set([marker]), markerEnvironmentVariable);
  if (!verified(preflight.output)) {
    if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
    attempts += 1;
    preflight = await query(timeoutMs, new Set([marker]), markerEnvironmentVariable);
  }
  if (preflight.output === null) {
    const failure = preflight.failure;
    const reason = failure?.reason ?? 'unknown';
    const fields = [
      `attempts=${attempts}`,
      `reason=${reason}`,
      ...(failure?.code !== undefined ? [`code=${failure.code}`] : []),
    ];
    throw Object.assign(
      cleanupUnconfirmed(`Linux inspection preflight lookup failed (${fields.join(', ')}).`),
      {
        processTreePreflightFailure: {
          attempts,
          reason,
          ...(failure?.code !== undefined ? { code: String(failure.code) } : {}),
        },
      },
    );
  }
  return { output: preflight.output, attempts };
}

function supportsLeasedProcfs(dependencies: ProcessTreeDependencies): boolean {
  return process.platform === 'linux' && (dependencies.platform ?? process.platform) === 'linux'
    && dependencies.execFile === undefined && dependencies.posixSamplerExecFile === undefined
    && (dependencies.enforceProcessMarker === true || dependencies.enforceCooperativeProcessGroup === true);
}

export async function acquireProcessTreeInspectionLease(
  dependencies: ProcessTreeDependencies = {},
): Promise<ProcessTreeInspectionLease> {
  const platform = dependencies.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') {
    throw cleanupUnconfirmed(`process inspection is unsupported on ${platform}.`);
  }
  const markerEnvironmentVariable =
    dependencies.markerEnvironmentVariable ?? DEFAULT_PROCESS_MARKER_ENV;
  const procfs = dependencies.linuxProcessInspection === 'procfs';
  if (procfs && !supportsLeasedProcfs(dependencies)) {
    throw cleanupUnconfirmed('Linux procfs inspection requires native leased marker observation.');
  }
  const marker = randomUUID();
  const sentinel = await (dependencies.createSentinel ?? defaultCreateSentinel)(
    markerEnvironmentVariable,
    marker,
  );
  try {
    let snapshot: PosixProcessSnapshot | null;
    if (procfs) {
      const preflight = await runLinuxProcfsPreflight(
        (timeoutMs, markers, name) => queryLinuxMarkers(timeoutMs, markers, name, true, new Set([process.pid, sentinel.pid])),
        posixCommandTimeout(platform),
        marker,
        markerEnvironmentVariable,
        sentinel.pid,
      );
      snapshot = successfulPosixSnapshot(
        { platform, markerEnvironmentVariable, marker },
        preflight.output,
        { markerLookupAttempts: preflight.attempts },
      );
    } else {
      snapshot = await readPosixProcessTable(platform, dependencies.execFile ?? defaultExecFile, markerEnvironmentVariable, marker);
    }
    if (!snapshot) throw cleanupUnconfirmed('POSIX process identity lookup failed.');
    if (!snapshot.markerLookupSucceeded) {
      throw posixMarkerLookupFailure(snapshot, 'inspection-preflight');
    }
    if (platform === 'darwin' && snapshot.table.has(sentinel.pid) && !snapshot.markerPids.has(sentinel.pid)) {
      await confirmDarwinMarkers(snapshot, [sentinel.pid], markerEnvironmentVariable, marker,
        dependencies.execFile ?? defaultExecFile,
        confirmationDeadline(posixSnapshotDeadline(snapshot, platform)));
      if (!snapshot.markerLookupSucceeded) throw posixMarkerLookupFailure(snapshot, 'inspection-preflight');
    }
    const entry = snapshot.table.get(sentinel.pid);
    if (!entry || !snapshot.markerPids.has(sentinel.pid)) {
      throw Object.assign(
        cleanupUnconfirmed('POSIX inspection sentinel could not be verified.'),
        {
          processTreePreflightFailure: {
            attempts: snapshot.markerLookupAttempts ?? 1,
            reason: 'sentinel-unverified',
            ...(snapshot.unreadableMarkerPids.has(sentinel.pid) ? { code: 'SENTINEL_UNREADABLE' } : {}),
          },
        },
      );
    }
    let released = false;
    const lease: ProcessTreeInspectionLease = {
      marker,
      sentinel: { pid: sentinel.pid, startTime: entry.startTime },
      release: async () => {
        if (released) return;
        released = true;
        await sentinel.stop();
      },
    };
    if (procfs) linuxInspectionLeases.set(lease, markerEnvironmentVariable);
    // A query launched before preflight succeeded may predate this sentinel.
    const sampler = procfs ? linuxProcfsSamplers.get(markerEnvironmentVariable)
      : posixSamplers.get(platform)?.get(dependencies.posixSamplerExecFile ?? dependencies.execFile ?? defaultExecFile);
    if (sampler?.markerInFlight) preLeaseMarkerQueries.set(lease, sampler.markerInFlight);
    return lease;
  } catch (error) {
    await sentinel.stop();
    throw error;
  }
}


export function getPosixProcessSampler(state: ObservationState): PosixProcessSampler {
  const { platform, markerEnvironmentVariable } = state;
  const execFileImpl = state.dependencies.posixSamplerExecFile ?? state.dependencies.execFile ?? defaultExecFile;
  const procfs = state.dependencies.linuxProcessInspection === 'procfs';
  const existing = procfs ? linuxProcfsSamplers.get(markerEnvironmentVariable) : posixSamplers.get(platform)?.get(execFileImpl);
  if (existing) return existing;
  const sampler: PosixProcessSampler = {
    platform,
    execFile: execFileImpl,
    ...(procfs ? { linuxMarkerEnvironmentVariable: markerEnvironmentVariable } : {}),
    states: new Set(),
    identityCompletedAt: Number.NEGATIVE_INFINITY,
    markerCompletedAt: Number.NEGATIVE_INFINITY,
  };
  if (procfs) linuxProcfsSamplers.set(markerEnvironmentVariable, sampler);
  else {
    const samplers = posixSamplers.get(platform) ?? new WeakMap<object, PosixProcessSampler>();
    samplers.set(execFileImpl, sampler);
    posixSamplers.set(platform, samplers);
  }
  return sampler;
}

export function snapshotFromSampler(
  state: ObservationState,
  sampler: PosixProcessSampler,
): PosixProcessSnapshot | undefined {
  const query = state.marker === undefined ? sampler.identityQuery : sampler.markerQuery;
  const markerLookupSucceeded = state.marker === undefined || sampler.markerFailure === undefined;
  const table = state.marker === undefined || !markerLookupSucceeded
    ? sampler.identityTable
    : sampler.markerScan?.table;
  if (!table || !query) return undefined;
  const markerPids =
    state.marker === undefined || !markerLookupSucceeded || sampler.markerScan === undefined
      ? new Set<number>()
      : parseMarkerProcessIds(
          sampler.markerScan,
          state.markerEnvironmentVariable,
          state.marker,
        );
  return {
    table,
    markerPids,
    unreadableMarkerPids: unreadableMarkerPids(sampler.markerScan, state.platform, markerPids),
    markerLookupSucceeded,
    markerLookupAttempts: state.marker === undefined ? 0 : 1,
    markerScanStartedAt: sampler.markerQuery?.startedAt,
    snapshotStartedAt: query.startedAt,
    snapshotDeadline: query.startedAt + posixInspectionTimeout(state.platform),
    queries: [sampler.identityQuery, sampler.markerQuery]
      .filter((query): query is ProcessQueryDiagnostic => query !== undefined),
    ...(sampler.markerFailure ? { markerLookupFailure: sampler.markerFailure } : {}),
    confirmedUnmarkedPids: new Set<number>(),
  };
}


// Preserve every applicable table while a late lease establishes its first
// identities. Only that observer waits; cleanup drains its own tail.
export function deferSamplerDelivery(state: ObservationState, previous: Promise<void>, apply: () => Promise<void>): Promise<void> {
  const delivery = previous.then(() => { if (!state.disposed) return apply(); }).finally(() => {
    if (state.deferredSamplerDelivery === delivery) state.deferredSamplerDelivery = undefined;
  });
  state.deferredSamplerDelivery = delivery;
  return delivery;
}

export function deliverSamplerIdentity(
  sampler: PosixProcessSampler,
  states: readonly ObservationState[] = [...sampler.states],
): SamplerDeliveries {
  const { identityTable, identityFailure, identityQuery, identityInFlight } = sampler;
  const accept = async (state: ObservationState): Promise<GroupDepartureSample | undefined> => {
    if (identityFailure) {
      latchObservationFailure(
        state,
        cleanupUnconfirmed('POSIX process identity lookup failed.'),
        {
          ...posixDiagnostic(state, undefined, 'observation', 'identity-lookup-failed'),
          lookupFailure: identityFailure,
          ...(identityQuery ? {
            snapshotStartedAt: identityQuery.startedAt,
            snapshotDeadline: identityQuery.deadline,
            queries: [identityQuery],
          } : {}),
        },
      );
      return;
    }
    if (state.marker !== undefined) {
      return identityTable && inspectPosixIdentities(state, identityTable);
    }
    const snapshot = snapshotFromSampler(state, sampler);
    if (snapshot) await acceptPosixSnapshot(state, snapshot, 'observation');
  };
  // All subscribers of this delivery share one independent confirmation,
  // including those waiting for their initial marker. Its deadline is fixed.
  const deadline = identityQuery?.deadline ?? Date.now();
  const confirm = async () => {
    const remaining = deadline - Date.now();
    const result: ProcessCommandResult = remaining > 0
      ? await readPosixIdentityTable(sampler.execFile, remaining)
      : { output: null, failure: commandFailure('deadline-exceeded') };
    const completedAt = Date.now();
    return {
      confirmed: result.output === null ? undefined : parseCompletePosixIdentityTable(result.output),
      completedAt,
      result,
      metadata: {
        snapshotStartedAt: identityQuery?.startedAt,
        snapshotDeadline: identityQuery?.deadline,
        queries: [identityQuery, result.query].filter((query): query is ProcessQueryDiagnostic => query !== undefined),
        ...(result.failure ? { lookupFailure: result.failure } : {}),
      },
    };
  };
  let confirmation: ReturnType<typeof confirm> | undefined;
  // A cleanup waits for its own delivery, not the other subscribers'
  // independent initial reads or marker confirmations.
  const deliveries = new Map<ObservationState, Promise<void>>();
  const shared: Promise<void>[] = [];
  for (const state of states) {
    if (state.disposed || state.finalSamplerQueries?.has(identityInFlight) === false) continue;
    const apply = async () => {
      const sample = await accept(state);
      if (!sample) return;
      const { confirmed, completedAt, result, metadata } = await (confirmation ??= confirm());
      settleLinuxPsGroupDeparture(state, sample, confirmed, deadline, metadata, undefined, result, completedAt);
    };
    // A failed query has no identities to attribute and must surface even
    // while this subscriber is still waiting for its first marker table.
    const previous = identityInFlight === state.preFreshIdentityQuery ||
      (identityFailure && sampler.linuxMarkerEnvironmentVariable !== undefined)
      ? undefined : state.deferredSamplerDelivery ?? state.initialFreshMarkerRead ?? state.initialProcfsMarkerDelivery;
    const delivery = previous ? deferSamplerDelivery(state, previous, apply) : apply();
    deliveries.set(state, delivery);
    if (!previous) shared.push(delivery);
  }
  return { byState: deliveries, shared };
}

export function deliverSamplerMarkers(
  sampler: PosixProcessSampler, stage: string, queriedMarkers?: ReadonlySet<string>,
): SamplerDeliveries {
  const { markerInFlight, markerFailure, markerQuery } = sampler;
  const deliveries = new Map<ObservationState, Promise<void>>();
  const shared: Promise<void>[] = [];
  for (const state of sampler.states) {
    if (state.disposed || state.marker === undefined || state.finalSamplerQueries?.has(markerInFlight) === false ||
      (state.excludedInitialMarkerQuery !== undefined && state.excludedInitialMarkerQuery === markerInFlight)) continue;
    if (sampler.linuxMarkerEnvironmentVariable !== undefined && !queriedMarkers?.has(state.marker)) continue;
    const snapshot = snapshotFromSampler(state, sampler);
    const apply = async () => {
      if (markerFailure) {
        recordMarkerLookupFailure(state, stage, markerFailure, {
          snapshotStartedAt: markerQuery?.startedAt,
          snapshotDeadline: (markerQuery?.startedAt ?? Date.now()) + posixInspectionTimeout(state.platform),
          markerLookupAttempts: 1, queries: markerQuery ? [markerQuery] : [],
        });
      } else if (snapshot) await acceptPosixSnapshot(state, snapshot, stage);
    };
    // The first shared marker establishes the identities. It must not wait
    // on identity deliveries already queued behind that same marker.
    const previous = state.initialProcfsMarkerDelivery
      ? undefined : state.deferredSamplerDelivery ?? state.initialFreshMarkerRead;
    const delivery = previous ? deferSamplerDelivery(state, previous, apply) : apply();
    deliveries.set(state, delivery);
    if (!previous) shared.push(delivery);
  }
  return { byState: deliveries, shared };
}

export function waitForSamplerDelivery(
  state: ObservationState,
  deliveries: Promise<SamplerDeliveries> | undefined,
  query: Promise<void>,
): Promise<void> {
  return deliveries ? deliveries.then(async values => { await values.byState.get(state); }) : query;
}

export function scanSamplerIdentity(
  sampler: PosixProcessSampler,
  force: boolean,
): Promise<void> {
  if (sampler.identityInFlight) return sampler.identityInFlight;
  const now = Date.now();
  if (
    !force &&
    Number.isFinite(sampler.identityCompletedAt) &&
    now - sampler.identityCompletedAt < PROCESS_TREE_IDENTITY_INTERVAL_MS
  ) {
    schedulePosixIdentitySampler(sampler);
    return Promise.resolve();
  }
  const timeoutMs = posixCommandTimeout(sampler.platform);
  const query: ProcessCommandPromise<MarkerOutput> = sampler.linuxMarkerEnvironmentVariable !== undefined
    ? queryLinuxMarkers(timeoutMs, new Set())
    : readPosixIdentityTable(sampler.execFile, timeoutMs);
  sampler.identityDeliveries = query
    .then((result) => {
      sampler.identityCompletedAt = Date.now();
      sampler.identityFailure = result.failure;
      sampler.identityQuery = result.query;
      sampler.identityTable = result.output === null
        ? undefined
        : typeof result.output === 'string' ? parsePosixProcessTable(result.output) : result.output.table;
      sampler.identityDelivering = true;
      return deliverSamplerIdentity(sampler);
    });
  sampler.identityInFlight = sampler.identityDeliveries
    .then(async deliveries => { await Promise.all(deliveries.shared); })
    .finally(() => {
      sampler.identityInFlight = undefined;
      sampler.identityDeliveries = undefined;
      sampler.identityDelivering = undefined;
      schedulePosixIdentitySampler(sampler);
    });
  return sampler.identityInFlight;
}

export function runMarkerScan(
  sampler: PosixProcessSampler,
): Promise<void> {
  const timeoutMs = posixCommandTimeout(sampler.platform);
  const name = sampler.linuxMarkerEnvironmentVariable;
  let markers: Set<string> | undefined;
  if (name !== undefined) {
    markers = new Set();
    for (const state of sampler.states) {
      if (!state.disposed && !state.finalSamplerQueries && state.marker) markers.add(state.marker);
    }
    if (!markers.size) return Promise.resolve();
    sampler.markerInFlightMarkers = markers;
  }
  const query: ProcessCommandPromise<MarkerOutput> = markers
    ? queryLinuxMarkers(timeoutMs, markers, name)
    : readPosixMarkerOutput(sampler.execFile, timeoutMs);
  sampler.markerDeliveries = query
    .then((result) => {
      sampler.markerCompletedAt = Date.now();
      sampler.markerFailure = result.failure;
      sampler.markerQuery = result.query;
      sampler.markerScan = result.output === null ? undefined : parsePosixMarkerScan(result.output);
      sampler.markerDelivering = true;
      return deliverSamplerMarkers(sampler, 'observation', markers);
    });
  sampler.markerInFlight = sampler.markerDeliveries
    .then(async deliveries => { await Promise.all(deliveries.shared); })
    .finally(() => {
      sampler.markerInFlight = undefined;
      sampler.markerInFlightMarkers = undefined;
      sampler.markerDeliveries = undefined;
      sampler.markerDelivering = undefined;
      schedulePosixMarkerSampler(sampler);
    });
  return sampler.markerInFlight;
}

export function scanSamplerMarkers(
  sampler: PosixProcessSampler,
  force: boolean,
): Promise<void> {
  if (sampler.markerInFlight) return sampler.markerInFlight;
  const now = Date.now();
  if (
    !force &&
    Number.isFinite(sampler.markerCompletedAt) &&
    now - sampler.markerCompletedAt < PROCESS_TREE_MARKER_INTERVAL_MS
  ) {
    schedulePosixMarkerSampler(sampler);
    return Promise.resolve();
  }
  return runMarkerScan(sampler);
}

export function schedulePosixIdentitySampler(sampler: PosixProcessSampler): void {
  if (sampler.identityTimer) clearTimeout(sampler.identityTimer);
  sampler.identityTimer = undefined;
  const activeStates = [...sampler.states].filter(state => !state.finalSamplerQueries);
  if (activeStates.length === 0 || sampler.identityInFlight !== undefined) return;
  const delayMs = Math.max(
    0,
    PROCESS_TREE_IDENTITY_INTERVAL_MS - (Date.now() - sampler.identityCompletedAt),
  );
  sampler.identityTimer = setTimeout(() => {
    sampler.identityTimer = undefined;
    void scanSamplerIdentity(sampler, false);
  }, delayMs);
  sampler.identityTimer.unref();
}

export function schedulePosixMarkerSampler(sampler: PosixProcessSampler): void {
  if (sampler.markerTimer) clearTimeout(sampler.markerTimer);
  sampler.markerTimer = undefined;
  const hasMarkerSubscribers = [...sampler.states].some(
    state => !state.finalSamplerQueries && state.marker !== undefined,
  );
  if (!hasMarkerSubscribers || sampler.markerInFlight !== undefined) return;
  const delayMs = Math.max(
    0,
    PROCESS_TREE_MARKER_INTERVAL_MS - (Date.now() - sampler.markerCompletedAt),
  );
  sampler.markerTimer = setTimeout(() => {
    sampler.markerTimer = undefined;
    void scanSamplerMarkers(sampler, false);
  }, delayMs);
  sampler.markerTimer.unref();
}

export function schedulePosixSampler(sampler: PosixProcessSampler): void {
  schedulePosixIdentitySampler(sampler);
  schedulePosixMarkerSampler(sampler);
}

export function stopObservingPosixState(state: ObservationState): void {
  const sampler = state.sampler;
  if (!sampler) return;
  state.sampler = undefined;
  sampler.states.delete(state);
  const name = sampler.linuxMarkerEnvironmentVariable;
  if (name !== undefined && !sampler.states.size && linuxProcfsSamplers.get(name) === sampler) {
    linuxProcfsSamplers.delete(name);
  }
  schedulePosixSampler(sampler);
}


export function observeInitialPosixMarkers(state: ObservationState, requireLookup: boolean): Promise<void> {
  const requestedAt = Date.now();
  const timeoutMs = posixCommandTimeout(state.platform);
  return readObservationMarkerOutput(state, timeoutMs).then(async (result) => {
    if (state.disposed) return;
    const metadata = {
      snapshotStartedAt: requestedAt,
      snapshotDeadline: requestedAt + (requireLookup ? posixInspectionTimeout(state.platform) : timeoutMs),
      markerLookupAttempts: 1, queries: result.query ? [result.query] : [],
    };
    if (result.output === null) {
      if (requireLookup) recordMarkerLookupFailure(state, 'observation', result.failure, metadata);
      return;
    }
    await acceptPosixSnapshot(state, successfulPosixSnapshot(state, result.output, metadata), 'observation');
  });
}

export function createProcessTreeObservation(
  pid: number,
  marker: string | undefined,
  dependencies: ProcessTreeDependencies,
  startLookup: boolean,
  lease?: ProcessTreeInspectionLease,
): ProcessTreeObservation {
  const observation: ProcessTreeObservation = {
    pid,
    get diagnostics() {
      return observationStates.get(observation)?.diagnostics.slice() ?? [];
    },
    onFailure: (listener) => {
      const state = observationStates.get(observation);
      if (!state) return () => undefined;
      state.failureListeners.add(listener);
      if (state.failure) listener(state.failure);
      return () => state.failureListeners.delete(listener);
    },
    dispose: () => {
      const state = observationStates.get(observation);
      if (state) {
        state.disposed = true;
        stopObservingPosixState(state);
      }
    },
  };
  const platform = dependencies.platform ?? process.platform;
  const periodic = dependencies.enforceProcessMarker === true ||
    dependencies.enforceCooperativeProcessGroup === true;
  const state: ObservationState = {
    pid,
    platform,
    marker,
    markerEnvironmentVariable:
      dependencies.markerEnvironmentVariable ?? DEFAULT_PROCESS_MARKER_ENV,
    coalescePosixMarkerScans: dependencies.coalescePosixMarkerScans === true &&
      marker !== undefined && !periodic && lease === undefined &&
      (platform === 'darwin' || platform === 'linux'),
    lease,
    dependencies,
    rootDiscoveryPending: true,
    initialWindowsLookupSucceeded: false,
    descendants: new Map<number, ProcessIdentity>(),
    diagnostics: [],
    failureListeners: new Set<(error: Error) => void>(),
    disposed: false,
    initialLookup: Promise.resolve(),
  };
  observationStates.set(observation, state);
  if (!startLookup) return observation;
  if (state.platform === 'win32') {
    state.initialLookup = readWindowsProcessTable(state).then((table) => {
      if (!state.disposed && table) {
        state.initialWindowsLookupSucceeded = true;
        refreshObservedProcesses(state, table);
      }
    });
    return observation;
  }
  if (state.coalescePosixMarkerScans || (!periodic && usesLinuxProcfs(state))) {
    state.initialLookup = observeInitialPosixMarkers(state, usesLinuxProcfs(state));
    return observation;
  }
  const sampler = getPosixProcessSampler(state);
  const beforeLease = lease && preLeaseMarkerQueries.get(lease);
  const markerGeneration = sampler.markerInFlight;
  if (periodic && marker !== undefined && markerGeneration &&
    (markerGeneration === beforeLease || sampler.markerDelivering ||
      (sampler.linuxMarkerEnvironmentVariable !== undefined && !sampler.markerInFlightMarkers?.has(marker)))) {
    // A pending procfs query only looked for markers subscribed at launch.
    state.excludedInitialMarkerQuery = markerGeneration;
  }
  const lateIdentity = periodic && sampler.identityInFlight !== undefined && sampler.identityDelivering === true;
  if (periodic) {
    state.sampler = sampler;
    sampler.states.add(state);
  }
  const identityQuery = marker === undefined || periodic ? scanSamplerIdentity(sampler, true) : undefined;
  const waitForGroup = sampler.linuxMarkerEnvironmentVariable !== undefined && dependencies.enforceCooperativeProcessGroup;
  if (state.excludedInitialMarkerQuery) {
    if (!waitForGroup) state.preFreshIdentityQuery = sampler.identityInFlight;
    state.initialFreshMarkerRead = observeInitialPosixMarkers(state, true).finally(() => {
      state.initialFreshMarkerRead = undefined;
      state.preFreshIdentityQuery = undefined;
    });
  }
  const markerQuery = marker === undefined ? undefined : state.initialFreshMarkerRead ?? scanSamplerMarkers(sampler, true);
  let initialMarker = markerQuery && periodic && !state.initialFreshMarkerRead
    ? waitForSamplerDelivery(state, sampler.markerDeliveries, markerQuery) : markerQuery;
  if (waitForGroup && initialMarker && !state.initialFreshMarkerRead) {
    initialMarker = initialMarker.finally(() => { state.initialProcfsMarkerDelivery = undefined; });
    state.initialProcfsMarkerDelivery = initialMarker;
  }
  // The identity table is already available for a subscriber joining an
  // ongoing delivery. Deliver it explicitly, including any lookup failure.
  const initialIdentity = identityQuery && periodic
    ? lateIdentity ? deliverSamplerIdentity(sampler, [state]).byState.get(state)!
      : waitForSamplerDelivery(state, sampler.identityDeliveries, identityQuery)
    : identityQuery;
  state.initialLookup = (marker === undefined
    ? initialIdentity!
    : Promise.all([
        ...(initialIdentity ? [initialIdentity] : []),
        initialMarker!,
      ])
  ).then(async () => {
    if (state.disposed) return;
    if (periodic) return;
    const snapshot = snapshotFromSampler(state, sampler);
    if (snapshot) await acceptPosixSnapshot(state, snapshot, 'observation');
  });
  if (periodic) void state.initialLookup.finally(() => schedulePosixSampler(sampler));
  return observation;
}

export function observeProcessTree(
  pid: number,
  marker: string | undefined,
  dependencies: ProcessTreeDependencies = {},
  lease?: ProcessTreeInspectionLease,
): ProcessTreeObservation {
  if (dependencies.linuxProcessInspection === 'procfs' || (lease && linuxInspectionLeases.has(lease))) {
    if (!lease || linuxInspectionLeases.get(lease) !== (dependencies.markerEnvironmentVariable ?? DEFAULT_PROCESS_MARKER_ENV)
      || marker !== lease.marker || dependencies.linuxProcessInspection !== 'procfs'
      || !supportsLeasedProcfs(dependencies)) throw cleanupUnconfirmed('Linux procfs inspection lease is incompatible.');
  }
  const deferInitialLookup = dependencies.deferInitialLookup === true &&
    (dependencies.platform ?? process.platform) !== 'win32' && lease === undefined &&
    !dependencies.enforceProcessMarker && !dependencies.enforceCooperativeProcessGroup;
  return createProcessTreeObservation(pid, marker, dependencies, !deferInitialLookup, lease);
}

export async function assertProcessTreeInspectionAvailable(
  dependencies: ProcessTreeDependencies = {},
): Promise<void> {
  const lease = await acquireProcessTreeInspectionLease(dependencies);
  await lease.release();
}
