import {
  LINUX_PS_INVALID_PGID,
  PROCESS_TREE_SETTLE_MS,
  cleanupUnconfirmed,
  collectDescendantProcessIds,
  commandFailure,
  confirmationDeadline,
  defaultExecFile,
  identityMatches,
  posixCommandTimeout,
  posixIdentityMatches,
  posixSnapshotDeadline,
  refreshDescendants,
  refreshObservedProcesses,
  type GroupDepartureSample,
  type MarkerOutput,
  type ObservationState,
  type PosixProcessSnapshot,
  type ProcessCommandFailure,
  type ProcessCommandResult,
  type ProcessEntry,
  type ProcessIdentity,
  type ProcessTreeDiagnostic,
  type ProcessTreeTerminationOptions,
} from './process-tree-types.js';
import {
  confirmDarwinMarkers,
  parseCompletePosixIdentityTable,
  parseMarkerProcessIds,
  parsePosixMarkerScan,
  parsePosixProcessTable,
  posixMarkerLookupFailure,
  queryLinuxMarkers,
  readObservationMarkerOutput,
  readPosixIdentityTable,
  unreadableMarkerPids,
  usesLinuxProcfs,
  validateLeaseSnapshot,
} from './process-tree-posix-query.js';

export function posixDiagnostic(
  state: ObservationState,
  snapshot: PosixProcessSnapshot | undefined,
  stage: string,
  reason: string,
  affectedPids: number[] = [],
): ProcessTreeDiagnostic {
  const identities = new Map([state.root, ...state.descendants.values()]
    .filter((identity): identity is ProcessIdentity => identity !== undefined)
    .map((identity) => [identity.pid, identity.startTime]));
  const pids = new Set([state.pid, ...identities.keys(), ...affectedPids]);
  const sentinel = state.lease?.sentinel;
  const sentinelEntry = sentinel ? snapshot?.table.get(sentinel.pid) : undefined;
  for (const [pid, entry] of snapshot?.table ?? []) {
    if (pid === state.lease?.sentinel.pid) continue;
    if (snapshot?.markerPids.has(pid) ||
      (state.rootPgid !== undefined && entry.pgid === state.rootPgid)) pids.add(pid);
  }
  return {
    capturedAt: new Date().toISOString(),
    stage,
    reason,
    rootPid: state.pid,
    rootPgid: state.rootPgid,
    rootPgidMode: state.rootPgidMode,
    affectedPids,
    markerLookupSucceeded: snapshot?.markerLookupSucceeded ?? null,
    ...(sentinel ? { sentinel: {
      pid: sentinel.pid, knownStartTime: sentinel.startTime,
      present: snapshot ? sentinelEntry !== undefined : null,
      ...(sentinelEntry ? { startTime: sentinelEntry.startTime } : {}),
      identityMatches: snapshot ? sentinelEntry?.startTime === sentinel.startTime : null,
      markerMatches: snapshot?.markerLookupSucceeded && !snapshot.unreadableMarkerPids.has(sentinel.pid)
        ? snapshot.markerPids.has(sentinel.pid) : null,
    } } : {}),
    ...(snapshot ? {
      snapshotStartedAt: snapshot.snapshotStartedAt,
      snapshotDeadline: snapshot.snapshotDeadline,
      markerLookupAttempts: snapshot.markerLookupAttempts,
      queries: snapshot.queries?.slice(0, 8),
    } : {}),
    ...(snapshot?.markerLookupFailure ? { lookupFailure: snapshot.markerLookupFailure } : {}),
    processes: [...pids].sort((a, b) => a - b).map((pid) => {
      const entry = snapshot?.table.get(pid);
      const sampled = snapshot && (snapshot.sampledPids?.has(pid) ?? true);
      return {
        pid,
        present: sampled ? entry !== undefined : null,
        knownStartTime: identities.get(pid),
        ...(entry ? {
          ppid: entry.ppid,
          pgid: entry.pgid,
          startTime: entry.startTime,
          state: entry.state,
        } : {}),
        markerMatches: sampled && snapshot.markerLookupSucceeded && state.marker !== undefined &&
          !snapshot.unreadableMarkerPids.has(pid)
          ? snapshot.markerPids.has(pid)
          : null,
      };
    }),
  };
}

export function posixIdentityDiagnostic(
  state: ObservationState,
  table: ReadonlyMap<number, ProcessEntry>,
  reason: string,
  affectedPids: number[],
): ProcessTreeDiagnostic {
  // A separate marker scan cannot establish marker state for this identity table.
  const diagnostic = posixDiagnostic(state, undefined, 'identity-observation', reason, affectedPids);
  diagnostic.processes = diagnostic.processes.map((process) => {
    const entry = table.get(process.pid);
    return {
      ...process,
      present: entry !== undefined,
      ...(entry ? { ppid: entry.ppid, pgid: entry.pgid, startTime: entry.startTime, state: entry.state } : {}),
    };
  });
  return diagnostic;
}

export function latchObservationFailure(
  state: ObservationState,
  error: Error,
  diagnostic?: ProcessTreeDiagnostic,
): void {
  if (state.failure) return;
  state.failure = error;
  if (diagnostic) state.diagnostics.push(diagnostic);
  else if (state.platform !== 'win32') {
    state.diagnostics.push(posixDiagnostic(state, undefined, 'observation', error.message));
  }
  for (const listener of state.failureListeners) listener(error);
}

export function groupLeaderWasReused(state: ObservationState, table: ReadonlyMap<number, ProcessEntry>): boolean {
  const leader = state.rootPgid === undefined ? undefined : table.get(state.rootPgid);
  return state.rootPgidMode === 'reused' ||
    (state.rootPgidMode === 'owned' && leader !== undefined && leader.startTime !== state.root?.startTime);
}

function retainRootReuse(state: ObservationState, table: ReadonlyMap<number, ProcessEntry>): void {
  const leader = table.get(state.pid);
  if (!state.root || !leader || state.rootPgidMode === 'shared') return;
  if (usesLinuxProcfs(state)
    ? BigInt(leader.startTime) > BigInt(state.root.startTime)
    : leader.startTime !== state.root.startTime) {
    // A reaped root may never have supplied a usable PGID. Keep checking the
    // initial group, but never signal it, even after the replacement exits.
    state.rootPgid = state.pid;
    state.rootPgidMode = 'reused';
  }
}

// Reuse revokes group signal authority, not the original group's contract.
// An unconfirmed procfs root still expects its initial group for known
// descendants without granting group signal authority.
function expectedProcessGroup(state: ObservationState): number | undefined {
  return state.rootPgidMode === 'missing' ||
    (state.rootPgidMode === undefined && state.dependencies.linuxProcessInspection === 'procfs')
    ? state.pid : state.rootPgid;
}

export function inspectPosixIdentities(
  state: ObservationState,
  table: ReadonlyMap<number, ProcessEntry>,
): GroupDepartureSample | undefined {
  retainRootReuse(state, table);
  refreshDescendants(state.root, state.descendants, table);
  const expectedPgid = expectedProcessGroup(state);
  if (!state.dependencies.enforceCooperativeProcessGroup || expectedPgid === undefined) return;
  const pids = identityGroupDepartures(state, table, expectedPgid);
  if (pids.length === 0) return;
  const proven = state.platform === 'linux' && !usesLinuxProcfs(state)
    ? pids.filter(pid => !isLinuxPsDeadTaskPlaceholder(table.get(pid)))
    : pids;
  if (proven.length > 0) latchIdentityGroupDeparture(state, table, proven);
  else if (!state.failure) return { table, expectedPgid, pids };
}

export function isRelevantPosixProcess(
  state: ObservationState, pid: number, entry: ProcessEntry, table: ReadonlyMap<number, ProcessEntry>,
): boolean {
  if (pid === state.pid) return !state.root || entry.startTime === state.root.startTime;
  return pid === state.lease?.sentinel.pid ||
    state.descendants.get(pid)?.startTime === entry.startTime ||
    (state.rootPgidMode !== 'shared' && entry.pgid === (state.rootPgid ?? state.pid) && !groupLeaderWasReused(state, table));
}

export async function acceptPosixSnapshot(
  state: ObservationState,
  snapshot: PosixProcessSnapshot,
  stage: string,
  deadline?: number,
  options: Pick<ProcessTreeTerminationOptions, 'requireConfirmedCleanup' | 'requireDescendantsExitedBeforeCompletion'> = {},
): Promise<boolean> {
  // This disposition applies only to this observation's confirmed null candidates.
  // Keep their marker rows and known identities for later, independent cleanup.
  const confirmedExitedPids = new Set<number>();
  const recoveredMarkerPids = new Set<number>();
  const darwin = state.platform === 'darwin';
  const snapshotDeadline = posixSnapshotDeadline(snapshot, state.platform, deadline);
  const markerConfirmationDeadline = confirmationDeadline(snapshotDeadline, posixCommandTimeout(state.platform));
  const strictProcfs = state.dependencies.linuxProcessInspection === 'procfs';
  const procfs = usesLinuxProcfs(state);
  const linuxPsGroupObservation = state.platform === 'linux' && stage === 'observation'
    && !procfs && state.dependencies.enforceCooperativeProcessGroup === true;
  const groupDepartures: GroupDepartureSample[] = [];
  // Related identities sampled during this delivery only; never signal authority.
  const groupRelatedEntries = new Map<number, ProcessEntry>();
  let groupConfirmation: ProcessCommandResult<MarkerOutput> | undefined;
  let groupConfirmationTable: Map<number, ProcessEntry> | undefined;
  const retainGroupCandidates = (
    table: ReadonlyMap<number, ProcessEntry>,
    pids: number[],
    expectedPgid: number,
    sourceQuery: ProcessCommandResult<MarkerOutput> | 'snapshot' = 'snapshot',
  ): number[] => {
    if (!linuxPsGroupObservation) return pids;
    const proven = pids.filter(pid => !isLinuxPsDeadTaskPlaceholder(table.get(pid)));
    if (pids.length > 0 && proven.length === 0) groupDepartures.push({ table, pids, expectedPgid, sourceQuery });
    return proven;
  };
  const fail = (error: Error, reason: string, affectedPids: number[] = [], evidence = snapshot): void => {
    const recordCleanup = stage !== 'observation' && procfs;
    if (state.failure && !recordCleanup) return;
    const diagnostic = posixDiagnostic(state, evidence, stage, reason, affectedPids);
    latchObservationFailure(state, error, diagnostic);
    if (recordCleanup) state.diagnostics[1] = diagnostic;
  };
  const failMarkerLookup = (failure: ProcessCommandFailure): false => {
    snapshot.markerLookupSucceeded = false;
    snapshot.markerLookupFailure = failure;
    fail(posixMarkerLookupFailure(snapshot, stage), 'marker-lookup-failed');
    return false;
  };
  const enforceProcessMarker = state.dependencies.enforceProcessMarker === true ||
    state.dependencies.enforceCooperativeProcessGroup === true;
  if (!snapshot.markerLookupSucceeded && state.marker !== undefined) {
    fail(posixMarkerLookupFailure(snapshot, stage), 'marker-lookup-failed');
    return false;
  }
  if (darwin && state.marker !== undefined && Date.now() >= snapshotDeadline) {
    return failMarkerLookup(commandFailure('deadline-exceeded'));
  }
  if (!strictProcfs && state.marker !== undefined) retainRootReuse(state, snapshot.table);
  if (!strictProcfs && state.dependencies.enforceCooperativeProcessGroup === true) {
    const expectedPgid = expectedProcessGroup(state);
    const changed = expectedPgid === undefined ? [] : retainGroupCandidates(snapshot.table,
      identityGroupDepartures(state, snapshot.table, expectedPgid).filter(pid =>
        linuxPsGroupObservation || !snapshot.table.get(pid)?.state?.startsWith('Z')), expectedPgid);
    if (changed.length > 0) {
      // A later confirmation may see a return or exit. Keep the departure
      // already established for a known identity before changing any row.
      latchIdentityGroupDeparture(state, snapshot.table, changed);
    }
  }
  const needsConfirmation = (pid: number): boolean => {
    if (confirmedExitedPids.has(pid)) return false;
    const entry = snapshot.table.get(pid);
    return entry !== undefined && !entry.state?.startsWith('Z')
      && (isRelevantPosixProcess(state, pid, entry, snapshot.table) || snapshot.confirmedUnmarkedPids.has(pid));
  };
  const failLeasedNegative = (negative: number[], evidence: PosixProcessSnapshot): void => {
    const known = negative.some(pid =>
      pid === state.pid || state.descendants.get(pid)?.startTime === evidence.table.get(pid)?.startTime);
    fail(cleanupUnconfirmed('custom process contract violation: a live provider process lost its process marker.'),
      known ? 'known-process-marker-missing' : 'initial-group-marker-missing', negative, evidence);
  };
  const inspectProcessGroup = (
    evidence: PosixProcessSnapshot,
    table: ReadonlyMap<number, ProcessEntry>,
    markers: ReadonlySet<number>,
  ): void => {
    const rootEntry = table.get(state.pid);
    const providerMarkerPids = [...markers].filter(pid => pid !== state.lease?.sentinel.pid && table.has(pid));
    let rootGroupUnconfirmed = false;
    if (state.rootPgidMode === undefined) {
      if (state.root?.pid === state.pid && rootEntry?.startTime === state.root.startTime &&
        rootEntry.pgid !== undefined && markers.has(state.pid)) {
        if (rootEntry.pgid === state.pid) {
          state.rootPgid = rootEntry.pgid;
          state.rootPgidMode = 'owned';
        } else if (linuxPsGroupObservation && isLinuxPsDeadTaskPlaceholder(rootEntry)) {
          // A first sample can catch the root being reaped. Check the expected
          // group below, but establish no group ownership from this row.
          rootGroupUnconfirmed = true;
        } else {
          state.rootPgidMode = 'shared';
          if (state.dependencies.enforceCooperativeProcessGroup === true) {
            fail(cleanupUnconfirmed('custom process contract violation: the provider root left its initial process group.'),
              'root-process-group-changed', [state.pid], evidence);
          }
        }
      } else if (evidence.sampledPids === undefined && rootEntry === undefined && (
        providerMarkerPids.some(pid => table.get(pid)?.pgid !== undefined) ||
        [...table].some(([pid, entry]) => pid !== state.lease?.sentinel.pid &&
          entry.pgid === state.pid && !entry.state?.startsWith('Z'))
      )) {
        state.rootPgid = state.pid;
        state.rootPgidMode = 'missing';
      } else if (strictProcfs) {
        // Check marked children even when exec obscures the root marker,
        // without granting group signal authority from a partial scan.
        rootGroupUnconfirmed = true;
      }
    }
    if (state.dependencies.enforceCooperativeProcessGroup !== true) return;
    const expectedPgid = rootGroupUnconfirmed ? state.pid : expectedProcessGroup(state);
    if (expectedPgid === undefined) return;
    const departures = new Set(strictProcfs ? identityGroupDepartures(state, table, expectedPgid) : []);
    for (const pid of providerMarkerPids) {
      const entry = table.get(pid);
      if (entry?.pgid !== undefined && entry.pgid !== expectedPgid) departures.add(pid);
    }
    const changed = retainGroupCandidates(table, [...departures].filter(pid =>
      !strictProcfs || !table.get(pid)?.state?.startsWith('Z')), expectedPgid);
    if (changed.length > 0) {
      fail(cleanupUnconfirmed('custom process contract violation: a marked process left its initial process group.'),
        'marked-process-group-changed', changed, evidence);
    }
  };
  const inspectLeasedProcfsTable = (): boolean => {
    const invalid = validateLeaseSnapshot(snapshot, state.lease!, stage);
    if (invalid) {
      fail(invalid, 'inspection-lease-invalid');
      return false;
    }
    retainRootReuse(state, snapshot.table);
    // Neither a marker nor a parent chain on the recheck can claim a replacement.
    const replacements = snapshot.replacementPids;
    const table = replacements?.size
      ? new Map([...snapshot.table].filter(([pid]) => !replacements.has(pid)))
      : snapshot.table;
    refreshObservedProcesses(state, table, snapshot.markerPids);
    refreshDescendants(state.root, state.descendants, table);
    // Latch departures on each trusted table before a recheck replaces it.
    inspectProcessGroup(snapshot, table, snapshot.markerPids);
    const negative = [...snapshot.table.keys()].filter(pid =>
      needsConfirmation(pid) && !snapshot.markerPids.has(pid)
      && !snapshot.unreadableMarkerPids.has(pid));
    if (negative.length) failLeasedNegative(negative, snapshot);
    if (options.requireDescendantsExitedBeforeCompletion) {
      latchLiveDescendantCompletionFailure(state, snapshot);
    }
    return true;
  };
  if (strictProcfs && !inspectLeasedProcfsTable()) return false;
  const unreadablePids = [...snapshot.unreadableMarkerPids].filter(needsConfirmation);
  if (state.marker !== undefined && unreadablePids.length > 0) {
    if (procfs && !strictProcfs) {
      // A positive identity remains relevant if it detaches or becomes
      // unreadable in the confirmation. Signals still need fresh evidence.
      refreshObservedProcesses(state, snapshot.table, snapshot.markerPids);
    }
    const originalEntries = new Map(unreadablePids.map((pid) => [pid, snapshot.table.get(pid)!]));
    const observerEntry = snapshot.table.get(process.pid);
    const anchor = state.lease?.sentinel ?? (observerEntry
      ? { pid: process.pid, startTime: observerEntry.startTime }
      : undefined);
    const rememberGroupMarkers = (table: ReadonlyMap<number, ProcessEntry>, markers: ReadonlySet<number>): void => {
      if (!linuxPsGroupObservation) return;
      for (const pid of markers) {
        const entry = table.get(pid);
        if (pid !== state.lease?.sentinel.pid && entry) groupRelatedEntries.set(pid, entry);
      }
    };
    const retainGroupDepartures = (
      table: ReadonlyMap<number, ProcessEntry>,
      markers?: ReadonlySet<number>,
      sourceQuery: ProcessCommandResult<MarkerOutput> | 'snapshot' = 'snapshot',
    ): void => {
      if (!linuxPsGroupObservation || state.rootPgidMode === 'shared') return;
      const expectedPgid = state.rootPgid ?? state.pid;
      // Retain same-lifetime departures from the full original/recheck tables,
      // including positive markers on newly sampled processes. Do not adopt
      // an unmarked replacement or merge unrelated recheck rows into cleanup.
      if (markers) rememberGroupMarkers(table, markers);
      const changed = identityGroupDepartures(state, table, expectedPgid, groupRelatedEntries);
      const proven = retainGroupCandidates(table, changed, expectedPgid, sourceQuery);
      if (proven.length > 0) latchIdentityGroupDeparture(state, table, proven);
    };
    if (linuxPsGroupObservation) {
      for (const [pid, entry] of originalEntries) {
        if (pid !== state.lease?.sentinel.pid) groupRelatedEntries.set(pid, entry);
      }
    }
    retainGroupDepartures(snapshot.table);
    rememberGroupMarkers(snapshot.table, snapshot.markerPids);
    const remaining = markerConfirmationDeadline - Date.now();
    snapshot.markerLookupAttempts += 1;
    const confirmation: ProcessCommandResult<MarkerOutput> = remaining > 0
      ? await readObservationMarkerOutput(state, remaining)
      : { output: null, failure: commandFailure('deadline-exceeded') };
    if (confirmation.query && (snapshot.queries?.length ?? 0) < 8) (snapshot.queries ??= []).push(confirmation.query);
    if (confirmation.output === null || (darwin && Date.now() >= markerConfirmationDeadline)) {
      return failMarkerLookup(confirmation.failure ?? commandFailure('deadline-exceeded'));
    }
    const confirmed = parsePosixMarkerScan(confirmation.output);
    const confirmedMarkers = parseMarkerProcessIds(confirmed, state.markerEnvironmentVariable, state.marker);
    const confirmedUnreadable = unreadableMarkerPids(confirmed, state.platform, confirmedMarkers);
    if (darwin && Date.now() >= markerConfirmationDeadline) {
      return failMarkerLookup(commandFailure('deadline-exceeded'));
    }
    if (!strictProcfs) retainRootReuse(state, confirmed.table);
    retainGroupDepartures(confirmed.table, confirmedMarkers);
    if (strictProcfs) {
      // A recheck is tied to the original lifetime. Keep positive rows visible
      // for diagnostics, but only an independent scan can claim a replacement.
      snapshot.replacementPids = new Set([...confirmed.table.keys()].filter(pid => {
        const known = pid === state.pid ? state.root : state.descendants.get(pid);
        const previous = snapshot.table.get(pid)?.startTime ?? known?.startTime;
        return previous !== undefined && previous !== confirmed.table.get(pid)?.startTime;
      }));
    }
    // The strict ps observer confirms its own suspect rows. A native procfs
    // cleanup has a complete second table and must use it for every signal.
    if (procfs) {
      snapshot.table = confirmed.table;
      snapshot.markerPids = confirmedMarkers;
      snapshot.unreadableMarkerPids = confirmedUnreadable;
    } else {
      snapshot.table = new Map(snapshot.table);
      snapshot.unreadableMarkerPids = new Set(snapshot.unreadableMarkerPids);
      for (const pid of unreadablePids) {
        const entry = confirmed.table.get(pid);
        if (entry) snapshot.table.set(pid, entry);
        else snapshot.table.delete(pid);
        if (confirmedMarkers.has(pid)) snapshot.markerPids.add(pid);
        else snapshot.markerPids.delete(pid);
        if (confirmedUnreadable.has(pid)) snapshot.unreadableMarkerPids.add(pid);
        else snapshot.unreadableMarkerPids.delete(pid);
      }
    }
    for (const [pid, previousEntry] of originalEntries) {
      const entry = confirmed.table.get(pid);
      // Keep a confirmed negative relevant even if this same identity moved
      // groups. It does not grant ownership of a replacement process.
      if (state.platform === 'linux' && entry?.startTime === previousEntry?.startTime
        && entry && !entry.state?.startsWith('Z') && !confirmedMarkers.has(pid)) {
        snapshot.confirmedUnmarkedPids.add(pid);
      }
    }
    if (strictProcfs && !inspectLeasedProcfsTable()) return false;
    if (state.platform === 'linux' && stage === 'observation' && !state.failure
      && (!state.lease || validateLeaseSnapshot(snapshot, state.lease, stage) === undefined)) {
      // A full procfs recheck can sample another short-lived child after the
      // first one exits. Verify the identities the recheck actually found.
      const candidates = [...snapshot.unreadableMarkerPids].filter(pid => needsConfirmation(pid)
        && (strictProcfs ? !snapshot.replacementPids?.has(pid)
          : originalEntries.get(pid)?.startTime === snapshot.table.get(pid)?.startTime));
      if (candidates.length > 0) {
        const queryStartedAt = Date.now();
        const identityRemaining = markerConfirmationDeadline - queryStartedAt;
        // A forced sampler scan can reuse an older in-flight query. Start a new
        // direct lookup only after the marker confirmation callback has completed.
        let identity: ProcessCommandResult<MarkerOutput>;
        if (identityRemaining <= 0) identity = { output: null, failure: commandFailure('deadline-exceeded') };
        else if (procfs) identity = await queryLinuxMarkers(identityRemaining, new Set());
        else identity = await readPosixIdentityTable(state.dependencies.execFile ?? defaultExecFile, identityRemaining);
        if (identity.query && (snapshot.queries?.length ?? 0) < 8) (snapshot.queries ??= []).push(identity.query);
        const identityTable = typeof identity.output === 'string' ? parseCompletePosixIdentityTable(identity.output) : identity.output?.table;
        if (linuxPsGroupObservation) {
          groupConfirmation = identity;
          groupConfirmationTable = identityTable;
        }
        const anchorConfirmed = anchor !== undefined
          && confirmed.table.get(anchor.pid)?.startTime === anchor.startTime
          && identityTable?.get(anchor.pid)?.startTime === anchor.startTime
          && !confirmed.table.get(anchor.pid)?.state?.startsWith('Z')
          && !identityTable?.get(anchor.pid)?.state?.startsWith('Z')
          && (!state.lease || confirmedMarkers.has(anchor.pid));
        const queryCompletedAt = Date.now();
        const trustedTable = queryCompletedAt < markerConfirmationDeadline && anchorConfirmed
          ? identityTable : undefined;
        if (trustedTable) {
          if (strictProcfs && state.dependencies.enforceCooperativeProcessGroup) inspectPosixIdentities(state, trustedTable);
          else {
            retainRootReuse(state, trustedTable);
            retainGroupDepartures(trustedTable, undefined, identity);
          }
        }
        const stillPresent: number[] = [];
        for (const pid of candidates) {
          const startTime = snapshot.table.get(pid)!.startTime;
          const current = trustedTable?.get(pid);
          const result = trustedTable === undefined ? 'unknown'
            : current === undefined ? 'absent'
              : current.startTime === startTime ? 'present' : 'unknown';
          if (result === 'absent') confirmedExitedPids.add(pid);
          if (result === 'present') stillPresent.push(pid);
          try {
            state.dependencies.onLinuxMarkerIdentityConfirmation?.({
              rootPid: state.pid, pid, startTime, phase: 'post-marker-confirmation',
              queryStartedAt, queryCompletedAt, deadline: markerConfirmationDeadline, result,
            });
          } catch {
            // Diagnostic consumers cannot change the process inspection gate.
          }
        }
        const lease = state.lease;
        if (strictProcfs && lease && stillPresent.length > 0 && !state.failure
          && Date.now() + PROCESS_TREE_SETTLE_MS < markerConfirmationDeadline) {
          // A live task can still be in exec across both quick full scans. Give
          // the same identities one settled read within the original deadline.
          await new Promise(resolve => setTimeout(resolve, PROCESS_TREE_SETTLE_MS));
          if (state.disposed || state.failure) return false;
          const remaining = markerConfirmationDeadline - Date.now();
          if (remaining <= 0) return failMarkerLookup(commandFailure('deadline-exceeded'));
          const pids = new Set([process.pid, lease.sentinel.pid, ...stillPresent]);
          snapshot.markerLookupAttempts += 1;
          const settled = await queryLinuxMarkers(remaining, new Set([state.marker]), state.markerEnvironmentVariable, true, pids);
          if (settled.query && (snapshot.queries?.length ?? 0) < 8) (snapshot.queries ??= []).push(settled.query);
          if (settled.output === null || Date.now() >= markerConfirmationDeadline) {
            return failMarkerLookup(settled.failure ?? commandFailure('deadline-exceeded'));
          }
          const evidence: PosixProcessSnapshot = {
            ...snapshot, table: settled.output.table, sampledPids: pids,
            markerPids: parseMarkerProcessIds(settled.output, state.markerEnvironmentVariable, state.marker),
            unreadableMarkerPids: settled.output.unreadablePids,
          };
          const invalid = validateLeaseSnapshot(evidence, lease, stage);
          if (invalid) {
            fail(invalid, 'inspection-lease-invalid', [], evidence);
            return false;
          }
          retainRootReuse(state, evidence.table);
          const negative: number[] = [];
          for (const pid of stillPresent) {
            const entry = evidence.table.get(pid);
            if (entry && entry.startTime !== snapshot.table.get(pid)!.startTime) continue;
            if (!entry || entry.state?.startsWith('Z')) confirmedExitedPids.add(pid);
            else if (evidence.markerPids.has(pid)) recoveredMarkerPids.add(pid);
            else if (!evidence.unreadableMarkerPids.has(pid)) negative.push(pid);
          }
          // Keep newly proven identities relevant if they later detach or
          // lose the marker. Cleanup still needs its own complete marker table.
          refreshObservedProcesses(state, evidence.table, recoveredMarkerPids);
          inspectProcessGroup(evidence, evidence.table, recoveredMarkerPids);
          if (negative.length > 0) failLeasedNegative(negative, evidence);
        }
      }
    }
  }
  if (darwin && state.marker !== undefined) {
    const relevant = new Set([...snapshot.table].filter(([pid, entry]) =>
      isRelevantPosixProcess(state, pid, entry, snapshot.table)).map(([pid]) => pid));
    // Include newly visible descendants before their first marker can establish
    // ownership. Reading them does not grant permission to signal them.
    for (const pid of [...relevant]) {
      const entry = snapshot.table.get(pid);
      const known = pid === state.pid ? state.root : state.descendants.get(pid);
      if (known && known.startTime !== entry?.startTime) continue;
      for (const descendant of collectDescendantProcessIds(pid, snapshot.table)) relevant.add(descendant);
    }
    const suspects = [...relevant].filter((pid) => {
      const entry = snapshot.table.get(pid);
      return entry && !entry.state?.startsWith('Z') && !snapshot.markerPids.has(pid);
    });
    if (suspects.length > 0) {
      const confirmed = await confirmDarwinMarkers(snapshot, suspects, state.markerEnvironmentVariable, state.marker,
        state.dependencies.execFile ?? defaultExecFile,
        confirmationDeadline(snapshotDeadline));
      if (!confirmed) {
        fail(posixMarkerLookupFailure(snapshot, stage), 'marker-lookup-failed');
        return false;
      }
      retainRootReuse(state, confirmed);
      // The detached root can exit before its first marker delivery. Its PID
      // still identifies the initial group of a surviving confirmed candidate.
      const expectedPgid = expectedProcessGroup(state) ??
        (!snapshot.table.has(state.pid) || snapshot.table.get(state.pid)?.pgid === state.pid ? state.pid : undefined);
      const changed = expectedPgid === undefined ? [] : suspects.filter((pid) => {
        if (pid === state.lease?.sentinel.pid) return false;
        const before = snapshot.table.get(pid);
        const after = confirmed.get(pid);
        return before && after?.startTime === before.startTime && !after.state?.startsWith('Z')
          && after.pgid !== undefined && after.pgid !== expectedPgid;
      });
      if (state.dependencies.enforceCooperativeProcessGroup === true && changed.length > 0) {
        latchObservationFailure(state,
          cleanupUnconfirmed('custom process contract violation: a marked process left its initial process group.'),
          posixIdentityDiagnostic(state, confirmed, 'marked-process-group-changed', changed));
      }
    }
  }
  const stillUnreadable = [...snapshot.unreadableMarkerPids]
    .filter(pid => needsConfirmation(pid) && !recoveredMarkerPids.has(pid));
  if (state.marker !== undefined && stillUnreadable.length > 0) {
    fail(
      cleanupUnconfirmed('POSIX process marker could not be read for a live provider process after confirmation.'),
      'process-marker-unreadable', stillUnreadable,
    );
  }
  if (strictProcfs) return true;
  if (state.lease) {
    const leaseFailure = validateLeaseSnapshot(snapshot, state.lease, stage);
    if (leaseFailure) {
      fail(leaseFailure, 'inspection-lease-invalid');
      return false;
    }
  }
  const rootEntry = snapshot.table.get(state.pid);
  let confirmedUnmarkedRoot = snapshot.confirmedUnmarkedPids.has(state.pid)
    && !confirmedExitedPids.has(state.pid);
  if (
    state.marker !== undefined &&
    rootEntry !== undefined &&
    !rootEntry.state?.startsWith('Z') &&
    !confirmedExitedPids.has(state.pid) &&
    (state.root === undefined || state.root.startTime === rootEntry.startTime) &&
    !snapshot.markerPids.has(state.pid)
  ) {
    confirmedUnmarkedRoot ||=
      state.unmarkedRootCandidate?.startTime === rootEntry.startTime;
    state.unmarkedRootCandidate = { pid: state.pid, startTime: rootEntry.startTime };
  } else {
    state.unmarkedRootCandidate = undefined;
  }
  if (
    state.marker !== undefined &&
    enforceProcessMarker &&
    rootEntry !== undefined &&
    !rootEntry.state?.startsWith('Z') &&
    confirmedUnmarkedRoot
  ) {
    fail(
      cleanupUnconfirmed(
        'custom process contract violation: a live provider process lost its process marker.',
      ),
      'root-marker-missing',
      [state.pid],
    );
  }
  refreshObservedProcesses(state, snapshot.table, snapshot.markerPids);
  if (state.marker !== undefined) {
    inspectProcessGroup(snapshot, snapshot.table, snapshot.markerPids);
    const liveKnownIdentities = [state.root, ...state.descendants.values()].filter(
      (identity): identity is ProcessIdentity =>
        identityMatches(identity, snapshot.table) &&
        !snapshot.table.get(identity.pid)?.state?.startsWith('Z'),
    );
    const markerlessKnownPids = liveKnownIdentities
      .filter((identity) => !confirmedExitedPids.has(identity.pid) && !snapshot.markerPids.has(identity.pid))
      .map((identity) => identity.pid);
    const markerlessConfirmedPids = [...snapshot.confirmedUnmarkedPids].filter((pid) => {
      const entry = snapshot.table.get(pid);
      return entry && !confirmedExitedPids.has(pid)
        && !entry.state?.startsWith('Z') && !snapshot.markerPids.has(pid);
    });
    const markerlessInitialGroupPids: number[] = [];
    if (state.rootPgid !== undefined && !groupLeaderWasReused(state, snapshot.table)) {
      for (const [pid, entry] of snapshot.table) {
        if (entry.pgid !== state.rootPgid || entry.state?.startsWith('Z') || confirmedExitedPids.has(pid)) continue;
        if (pid !== state.pid && !snapshot.markerPids.has(pid)) {
          markerlessInitialGroupPids.push(pid);
        }
      }
    }
    const verifySurvivors = options.requireConfirmedCleanup && !enforceProcessMarker &&
      (state.rootPgidMode === 'owned' || state.rootPgidMode === 'missing') && !identityMatches(state.root, snapshot.table);
    if (stage !== 'observation' && stillUnreadable.length === 0 && (procfs || verifySurvivors)) {
      const unverified = markerlessInitialGroupPids.filter(pid =>
        state.descendants.get(pid)?.startTime !== snapshot.table.get(pid)?.startTime);
      if (unverified.length > 0) fail(cleanupUnconfirmed('a live process in the initial group has unconfirmed ownership.'),
        'initial-group-ownership-unconfirmed', unverified);
      else if (procfs && markerlessKnownPids.length > 0) fail(cleanupUnconfirmed('a known live process no longer has its marker.'),
        'known-process-marker-missing', markerlessKnownPids);
    }
    if (
      enforceProcessMarker &&
      (markerlessKnownPids.length > 0 || markerlessInitialGroupPids.length > 0 || markerlessConfirmedPids.length > 0)
    ) {
      fail(
        cleanupUnconfirmed(
          'custom process contract violation: a live provider process lost its process marker.',
        ),
        markerlessKnownPids.length > 0 ? 'known-process-marker-missing' : 'initial-group-marker-missing',
        [...new Set([...markerlessKnownPids, ...markerlessInitialGroupPids, ...markerlessConfirmedPids])],
      );
    }
  }
  if (groupDepartures.length > 0 && !state.failure) {
    // The marker rules above remain independent. Confirm the impossible PGID
    // from the original/recheck rows with one complete fresh identity table;
    // reuse a post-marker identity query only when it is strictly newer than
    // every sampled departure (never self-comparing trustedTable against itself).
    if (!groupConfirmation || groupDepartures.some((sample) => sample.sourceQuery === groupConfirmation)) {
      const remaining = snapshotDeadline - Date.now();
      groupConfirmation = remaining > 0
        ? await readPosixIdentityTable(state.dependencies.execFile ?? defaultExecFile, remaining)
        : { output: null, failure: commandFailure('deadline-exceeded') };
      if (groupConfirmation.query && (snapshot.queries?.length ?? 0) < 8) (snapshot.queries ??= []).push(groupConfirmation.query);
      groupConfirmationTable = typeof groupConfirmation.output === 'string'
        ? parseCompletePosixIdentityTable(groupConfirmation.output) : undefined;
    }
    const metadata = {
      snapshotStartedAt: snapshot.snapshotStartedAt,
      snapshotDeadline,
      queries: snapshot.queries?.slice(0, 8),
      ...(groupConfirmation.failure ? { lookupFailure: groupConfirmation.failure } : {}),
    };
    for (const sample of groupDepartures) {
      settleLinuxPsGroupDeparture(
        state,
        sample,
        groupConfirmationTable,
        snapshotDeadline,
        metadata,
        groupRelatedEntries,
        groupConfirmation,
      );
    }
  }
  return true;
}


function identityGroupDepartures(
  state: ObservationState,
  table: ReadonlyMap<number, ProcessEntry>,
  expectedPgid: number,
  relatedEntries?: ReadonlyMap<number, ProcessEntry>,
): number[] {
  const changed = new Set([state.root, ...state.descendants.values()].flatMap((identity) => {
    if (!identity) return [];
    const entry = table.get(identity.pid);
    return entry?.startTime === identity.startTime &&
      entry.pgid !== undefined && entry.pgid !== expectedPgid ? [identity.pid] : [];
  }));
  for (const [pid, before] of relatedEntries ?? []) {
    const entry = table.get(pid);
    if (entry?.startTime === before.startTime && entry.pgid !== undefined && entry.pgid !== expectedPgid) changed.add(pid);
  }
  return [...changed];
}

function latchIdentityGroupDeparture(
  state: ObservationState,
  table: ReadonlyMap<number, ProcessEntry>,
  pids: number[],
): void {
  latchObservationFailure(
    state,
    cleanupUnconfirmed('custom process contract violation: a marked process left its initial process group.'),
    posixIdentityDiagnostic(state, table, 'marked-process-group-changed', pids),
  );
}

// procps can sample a task during reaping after the kernel has discarded
// its group identity. UINT32_MAX is not evidence of a real process group.
function isLinuxPsDeadTaskPlaceholder(entry: ProcessEntry | undefined): boolean {
  return entry?.state === 'X' && entry.ppid === 0 && entry.pgid === LINUX_PS_INVALID_PGID;
}


export function settleLinuxPsGroupDeparture(
  state: ObservationState,
  { table, expectedPgid, pids, sourceQuery }: GroupDepartureSample,
  confirmed: ReadonlyMap<number, ProcessEntry> | undefined,
  deadline: number,
  metadata: Pick<ProcessTreeDiagnostic, 'snapshotStartedAt' | 'snapshotDeadline' | 'queries' | 'lookupFailure'>,
  relatedEntries?: ReadonlyMap<number, ProcessEntry>,
  confirmedSource?: ProcessCommandResult<MarkerOutput>,
  checkedAt = Date.now(),
): void {
  if (state.disposed || state.failure) return;
  const distinctQuery = confirmedSource === undefined || confirmedSource !== sourceQuery;
  const anchorPid = state.lease?.sentinel.pid ?? process.pid;
  const anchorBefore = table.get(anchorPid);
  const anchorAfter = confirmed?.get(anchorPid);
  const anchorStart = state.lease?.sentinel.startTime ?? anchorBefore?.startTime;
  const liveAnchor = (entry: ProcessEntry | undefined): boolean =>
    entry !== undefined && entry.startTime === anchorStart &&
    /^[RSDTtIWP]$/u.test(entry.state ?? '') && entry.pgid !== undefined && entry.pgid !== LINUX_PS_INVALID_PGID;
  const trusted = distinctQuery && checkedAt < deadline && liveAnchor(anchorBefore) && liveAnchor(anchorAfter)
    ? confirmed : undefined;
  if (trusted) {
    retainRootReuse(state, trusted);
    const changed = identityGroupDepartures(state, trusted, expectedPgid, relatedEntries);
    // Some marker-recheck candidates are relevant before a positive marker has
    // established them as known descendants. Preserve their sampled departure.
    for (const pid of pids) {
      const entry = trusted.get(pid);
      if (entry && entry.startTime === table.get(pid)?.startTime && entry.pgid !== undefined && entry.pgid !== expectedPgid
        && !changed.includes(pid)) changed.push(pid);
    }
    const proven = changed.filter(pid => !isLinuxPsDeadTaskPlaceholder(trusted.get(pid)));
    if (proven.length > 0) {
      latchIdentityGroupDeparture(state, trusted, proven);
      return;
    }
    // A replacement or still-present task cannot prove that the original
    // PID was absent. Do not adopt a new identity or authorize any signal.
    if (!pids.some(pid => trusted.has(pid)) && changed.length === 0) return;
  }
  latchObservationFailure(
    state,
    cleanupUnconfirmed('POSIX process identity lookup failed: a disappearing process could not be confirmed absent.'),
    {
      ...posixIdentityDiagnostic(state, table, 'identity-lookup-failed', pids),
      ...metadata,
    },
  );
}


export function recordMarkerLookupFailure(
  state: ObservationState,
  stage: string,
  failure: ProcessCommandFailure,
  metadata: Pick<PosixProcessSnapshot, 'snapshotStartedAt' | 'snapshotDeadline' | 'markerLookupAttempts' | 'queries'>,
): void {
  const diagnostic = {
    ...posixDiagnostic(state, undefined, stage, 'marker-lookup-failed'),
    ...metadata,
    markerLookupSucceeded: false,
    lookupFailure: failure,
  };
  const error = posixMarkerLookupFailure({ markerLookupAttempts: metadata.markerLookupAttempts, markerLookupFailure: failure }, stage);
  latchObservationFailure(state, error, diagnostic);
  if (stage !== 'observation') state.diagnostics[1] = diagnostic;
}


export function successfulPosixSnapshot(
  state: Pick<ObservationState, 'marker' | 'markerEnvironmentVariable' | 'platform'>,
  output: MarkerOutput,
  queryMetadata: Pick<PosixProcessSnapshot, 'snapshotStartedAt' | 'snapshotDeadline' | 'markerLookupAttempts' | 'queries'>,
): PosixProcessSnapshot {
  const markerScan = state.marker === undefined ? undefined : parsePosixMarkerScan(output);
  const markerPids = markerScan && state.marker !== undefined
    ? parseMarkerProcessIds(markerScan, state.markerEnvironmentVariable, state.marker)
    : new Set<number>();
  return {
    table: typeof output !== 'string' ? output.table : markerScan?.table ?? parsePosixProcessTable(output),
    markerPids,
    unreadableMarkerPids: unreadableMarkerPids(markerScan, state.platform, markerPids),
    markerLookupSucceeded: true,
    markerScanStartedAt: queryMetadata.snapshotStartedAt,
    ...queryMetadata,
    confirmedUnmarkedPids: new Set(),
  };
}


export function latchLiveDescendantCompletionFailure(
  state: ObservationState,
  snapshot: PosixProcessSnapshot,
): void {
  const liveDescendantPids = [...state.descendants.values()].filter((identity) =>
    identity.pid !== state.pid &&
    identity.pid !== state.lease?.sentinel.pid &&
    // Completion can use a prior positive marker for this lifetime. Signals
    // still require a positive marker in the current cleanup snapshot.
    (state.dependencies.linuxProcessInspection !== 'procfs' ||
      (identity.markerConfirmed && !snapshot.replacementPids?.has(identity.pid))) &&
    posixIdentityMatches(identity, snapshot) &&
    !snapshot.table.get(identity.pid)?.state?.startsWith('Z')
  ).map((identity) => identity.pid);
  if (liveDescendantPids.length === 0) return;
  latchObservationFailure(
    state,
    cleanupUnconfirmed(
      'custom process contract violation: all provider descendants must exit before completion.',
    ),
    posixDiagnostic(state, snapshot, 'termination-start', 'live-descendants-before-completion', liveDescendantPids),
  );
}
