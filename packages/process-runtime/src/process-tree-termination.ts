import {
  PROCESS_TREE_COMMAND_TIMEOUT_MS,
  PROCESS_TREE_SETTLE_MS,
  PROCESS_TREE_TERMINATION_GRACE_MS,
  cleanupUnconfirmed,
  collectComparableWindowsDescendantProcessIds,
  collectDescendantProcessIds,
  commandFailure,
  defaultExecFile,
  identityMatches,
  posixCommandTimeout,
  posixIdentityMatches,
  posixInspectionTimeout,
  readWindowsProcessTable,
  refreshObservedProcesses,
  type KillSignal,
  type MarkerOutput,
  type ObservationState,
  type PosixProcessSnapshot,
  type PosixSignal,
  type ProcessCommandResult,
  type ProcessEntry,
  type ProcessIdentity,
  type ProcessTreeDependencies,
  type ProcessTreeTerminationOptions,
} from './process-tree-types.js';
import {
  readObservationMarkerOutput,
  readPosixIdentityTable,
  runCommand,
  usesLinuxProcfs,
} from './process-tree-posix-query.js';
import {
  acceptPosixSnapshot,
  groupLeaderWasReused,
  latchLiveDescendantCompletionFailure,
  latchObservationFailure,
  posixDiagnostic,
  recordMarkerLookupFailure,
  successfulPosixSnapshot,
} from './process-tree-posix-reconcile.js';
import {
  createProcessTreeObservation,
  observationStates,
  schedulePosixSampler,
  stopObservingPosixState,
  waitForSamplerDelivery,
} from './process-tree-posix-sampler.js';

export async function readImmediatePosixSnapshot(
  state: ObservationState,
  stage: string,
  options: {
    pendingObservations?: readonly Promise<unknown>[];
    deadline?: number;
    requireConfirmedCleanup?: boolean;
    requireDescendantsExitedBeforeCompletion?: boolean;
  } = {},
): Promise<PosixProcessSnapshot | undefined> {
  const startedAt = Date.now();
  const deadline = options.deadline ?? startedAt + posixInspectionTimeout(state.platform);
  const execFileImpl = state.dependencies.execFile ?? defaultExecFile;
  // A sampler query may have captured processes before this termination stage.
  // Take a new atomic read, eligible to share only with requests waiting to launch.
  const remaining = deadline - Date.now();
  if (remaining <= 0 && state.marker !== undefined) {
    recordMarkerLookupFailure(state, stage, commandFailure('deadline-exceeded'), {
      snapshotStartedAt: startedAt, snapshotDeadline: deadline, markerLookupAttempts: 0, queries: [],
    });
    return undefined;
  }
  const lookupBudget = Math.max(1, Math.min(remaining, posixCommandTimeout(state.platform)));
  const lookup = state.marker === undefined
    ? readPosixIdentityTable(execFileImpl, lookupBudget)
    : readObservationMarkerOutput(state, lookupBudget);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: ProcessCommandResult<MarkerOutput>;
  try {
    result = await Promise.race([
      Promise.all([lookup, Promise.all(options.pendingObservations ?? [])]).then(([current]) => current),
      new Promise<ProcessCommandResult>((resolve) => {
        timer = setTimeout(() => resolve({ output: null, failure: commandFailure('deadline-exceeded') }),
          Math.max(0, deadline - Date.now()));
      }),
    ]);
    if (Date.now() >= deadline) result = { output: null, failure: commandFailure('deadline-exceeded') };
  } finally {
    if (timer) clearTimeout(timer);
  }
  const queryMetadata = {
    snapshotStartedAt: startedAt,
    snapshotDeadline: deadline,
    markerLookupAttempts: state.marker === undefined ? 0 : 1,
    queries: [{ ...lookup.query }],
  };
  if (result.output === null && state.marker === undefined) {
    const diagnostic = {
      ...posixDiagnostic(state, undefined, stage, 'identity-lookup-failed'),
      lookupFailure: result.failure,
      ...queryMetadata,
    };
    latchObservationFailure(
      state,
      cleanupUnconfirmed('POSIX process identity lookup failed.'),
      diagnostic,
    );
    state.diagnostics[1] = diagnostic;
    return undefined;
  }
  if (result.output === null) {
    recordMarkerLookupFailure(state, stage, result.failure, queryMetadata);
    return undefined;
  }
  const snapshot = successfulPosixSnapshot(state, result.output, queryMetadata);
  const previousCleanupDiagnostic = state.diagnostics[1];
  const accepted = await acceptPosixSnapshot(state, snapshot, stage, deadline, options);
  if (!accepted && usesLinuxProcfs(state)) throw state.failure ?? cleanupUnconfirmed('Linux process inspection failed.');
  // A failed lookup invalidates this stage. A latched observation failure alone
  // still allows best-effort signals based on a fresh, successful lookup.
  if (!accepted && !snapshot.markerLookupSucceeded) return undefined;
  if (Date.now() >= deadline) {
    const diagnostic = {
      ...posixDiagnostic(state, snapshot, stage, 'inspection-deadline-exceeded'),
      lookupFailure: commandFailure('deadline-exceeded'),
    };
    latchObservationFailure(state, cleanupUnconfirmed('POSIX process inspection deadline exceeded.'), diagnostic);
    state.diagnostics[1] = diagnostic;
    return undefined;
  }
  // Keep only the first failure and the latest cleanup scan, even if inspection recovers.
  if (state.failure && state.diagnostics[1] === previousCleanupDiagnostic) {
    state.diagnostics[1] = posixDiagnostic(state, snapshot, stage, 'cleanup-snapshot');
  }
  return snapshot;
}


function signalIdentity(
  identity: ProcessIdentity,
  snapshot: PosixProcessSnapshot,
  signal: PosixSignal,
  kill: NonNullable<ProcessTreeDependencies['kill']>,
): void {
  if (!posixIdentityMatches(identity, snapshot)) return;
  try {
    kill(identity.pid, signal);
  } catch {
    // The process can exit between identity verification and the signal.
  }
}

function safelyOwnedProcessGroup(
  state: ObservationState,
  snapshot: PosixProcessSnapshot,
): number | undefined {
  if (
    state.marker === undefined ||
    state.rootPgid !== state.pid ||
    groupLeaderWasReused(state, snapshot.table)
  ) return undefined;
  const pgid = state.rootPgid;
  const members = [...snapshot.table].filter(([, entry]) =>
    entry.pgid === pgid && !entry.state?.startsWith('Z')
  );
  if (members.length === 0) return undefined;
  const procfs = usesLinuxProcfs(state);
  // Once the original leader disappears, an entire replacement group can
  // form and lose its own leader between samples. Verify each survivor.
  if (!procfs && state.rootPgidMode === 'owned' && posixIdentityMatches(state.root, snapshot)) return pgid;
  if (members.some(([pid, entry]) => {
    const known = pid === state.pid ? state.root : state.descendants.get(pid);
    return known?.startTime !== entry.startTime ||
      (procfs && (snapshot.replacementPids?.has(pid) || !snapshot.markerPids.has(pid)));
  })) return undefined;
  return pgid;
}

function signalProcessGroup(
  pgid: number | undefined,
  signal: PosixSignal,
  kill: NonNullable<ProcessTreeDependencies['kill']>,
): void {
  if (pgid === undefined) return;
  try {
    kill(-pgid, signal);
  } catch {
    // The verified process group can exit before the signal.
  }
}


async function runTaskkill(
  pid: number,
  execFileImpl: NonNullable<ProcessTreeDependencies['execFile']>,
): Promise<boolean> {
  return (await runCommand(
    'taskkill',
    ['/PID', String(pid), '/T', '/F'],
    execFileImpl,
    PROCESS_TREE_COMMAND_TIMEOUT_MS,
  )) !== null;
}

async function terminateWindowsProcessTree(
  state: ObservationState,
  requireConfirmedCleanup: boolean,
  allowUnobservedProcessOnNormalCompletion: boolean,
): Promise<void> {
  const execFileImpl = state.dependencies.execFile ?? defaultExecFile;
  if (!requireConfirmedCleanup) {
    if (!(await runTaskkill(state.pid, execFileImpl))) {
      throw cleanupUnconfirmed('taskkill did not confirm termination.');
    }
    return;
  }
  const identitiesBeforeNormalCompletion = allowUnobservedProcessOnNormalCompletion
    ? {
        root: state.root,
        descendants: new Map(state.descendants),
      }
    : undefined;
  await state.initialLookup;
  const table = await readWindowsProcessTable(state);
  if (!table) {
    throw cleanupUnconfirmed('Windows process identity lookup failed.');
  }
  refreshObservedProcesses(state, table);
  const root = identitiesBeforeNormalCompletion
    ? identitiesBeforeNormalCompletion.root
    : state.root;
  const descendants = identitiesBeforeNormalCompletion?.descendants ?? state.descendants;
  const observedIdentities = [root, ...descendants.values()].filter(
    (identity): identity is ProcessIdentity => identity !== undefined,
  );
  const candidatePids = collectDescendantProcessIds(state.pid, table);
  const comparableCandidatePids = collectComparableWindowsDescendantProcessIds(root, table);
  const hasInvalidCandidateEdge = [...candidatePids].some(
    (pid) => !comparableCandidatePids.has(pid),
  );
  const hasUnobservedCandidate = [...candidatePids].some((pid) =>
    !identityMatches(descendants.get(pid), table)
  );
  const observedPidWasReused = (candidateTable: ReadonlyMap<number, ProcessEntry>): boolean =>
    observedIdentities.some((identity) => {
      const entry = candidateTable.get(identity.pid);
      return entry !== undefined && entry.startTime !== identity.startTime;
    });
  const rootTarget = identityMatches(root, table) ? root : undefined;
  const liveDescendants = [...descendants.values()].filter((identity) =>
    identityMatches(identity, table)
  );
  const liveDescendantPids = new Set(liveDescendants.map((identity) => identity.pid));
  const targets = rootTarget
    ? [rootTarget]
    : liveDescendants.filter((identity) =>
      !liveDescendantPids.has(table.get(identity.pid)!.ppid)
    );
  const taskkillResults = hasInvalidCandidateEdge || hasUnobservedCandidate
    ? []
    : await Promise.all(
      targets.map((identity) => runTaskkill(identity.pid, execFileImpl)),
    );
  if (taskkillResults.some((result) => !result)) {
    throw cleanupUnconfirmed('taskkill did not confirm termination.');
  }
  const verifiedTable = await readWindowsProcessTable(state, candidatePids);
  if (!verifiedTable) throw cleanupUnconfirmed('Windows termination verification failed.');
  const verifiedCandidatePids = collectDescendantProcessIds(state.pid, verifiedTable);
  const verifiedIdentities = [rootTarget, ...liveDescendants].filter(
    (identity): identity is ProcessIdentity => identity !== undefined,
  );
  if (verifiedIdentities.some((identity) => identityMatches(identity, verifiedTable))) {
    throw cleanupUnconfirmed('a verified Windows process is still running.');
  }
  if (hasInvalidCandidateEdge) {
    throw cleanupUnconfirmed(
      hasUnobservedCandidate
        ? 'an unobserved Windows descendant candidate has invalid process creation order.'
        : 'a Windows descendant candidate has invalid process creation order.',
    );
  }
  if (hasUnobservedCandidate) {
    throw cleanupUnconfirmed(
      'an unobserved Windows descendant candidate was found after the root exited.',
    );
  }
  if (verifiedCandidatePids.size > 0) {
    throw cleanupUnconfirmed('a Windows descendant candidate is still running.');
  }
  const unobservedNormalCompletionIsAllowed =
    allowUnobservedProcessOnNormalCompletion &&
    state.initialWindowsLookupSucceeded &&
    !table.has(state.pid) &&
    candidatePids.size === 0 &&
    !verifiedTable.has(state.pid) &&
    verifiedCandidatePids.size === 0;
  if (
    requireConfirmedCleanup &&
    targets.length === 0 &&
    (
      observedPidWasReused(table) ||
      observedPidWasReused(verifiedTable) ||
      (observedIdentities.length === 0 && !unobservedNormalCompletionIsAllowed)
    )
  ) {
    throw cleanupUnconfirmed(
      observedIdentities.length > 0
        ? 'an observed Windows process identifier was reused.'
        : 'no inherited-pipe process identity was observed.',
    );
  }
}

async function terminatePosixProcessTree(
  state: ObservationState,
  requireConfirmedCleanup: boolean,
  allowInspectionUnavailable: boolean,
  requireDescendantsExitedBeforeCompletion: boolean,
): Promise<void> {
  const sampler = state.sampler;
  const identityQuery = sampler?.identityInFlight;
  const markerQuery = sampler?.markerInFlight !== state.excludedInitialMarkerQuery ? sampler?.markerInFlight : undefined;
  const pendingObservations = [
    state.initialLookup,
    ...(state.deferredSamplerDelivery ? [state.deferredSamplerDelivery] : []),
    ...(identityQuery ? [waitForSamplerDelivery(state, sampler?.identityDeliveries, identityQuery)] : []),
    ...(markerQuery ? [waitForSamplerDelivery(state, sampler?.markerDeliveries, markerQuery)] : []),
  ];
  const deadline = Date.now() + posixInspectionTimeout(state.platform);
  const overlappingProcfsQuery = sampler?.linuxMarkerEnvironmentVariable !== undefined &&
    (identityQuery || markerQuery || state.initialFreshMarkerRead || state.deferredSamplerDelivery);
  if (sampler) {
    // Freeze this observer's delivery set at the completion boundary. Other
    // subscribers may keep sampling, but only these deliveries are drained.
    state.finalSamplerQueries = new Set([identityQuery, markerQuery]);
    schedulePosixSampler(sampler);
  }
  const kill = state.dependencies.kill ?? process.kill.bind(process);
  let snapshot: PosixProcessSnapshot | undefined;
  try {
    snapshot = await readImmediatePosixSnapshot(state, 'termination-start', {
      pendingObservations, deadline, requireConfirmedCleanup, requireDescendantsExitedBeforeCompletion,
    });
  } finally {
    state.disposed = true;
    stopObservingPosixState(state);
  }
  if (!snapshot) {
    if (!requireConfirmedCleanup && allowInspectionUnavailable) return;
    throw state.failure ?? cleanupUnconfirmed('POSIX process identity lookup failed.');
  }
  if (requireDescendantsExitedBeforeCompletion && state.dependencies.linuxProcessInspection !== 'procfs') {
    latchLiveDescendantCompletionFailure(state, snapshot);
  }
  const liveIdentities = (current: PosixProcessSnapshot): ProcessIdentity[] =>
    [state.root, ...state.descendants.values()].filter(
      (identity): identity is ProcessIdentity =>
        posixIdentityMatches(identity, current) &&
        !current.table.get(identity.pid)?.state?.startsWith('Z'),
    );
  const liveMarkerPids = (current: PosixProcessSnapshot): number[] =>
    state.marker === undefined
      ? []
      : [...current.markerPids].filter((pid) =>
          pid !== state.lease?.sentinel.pid &&
          !current.table.get(pid)?.state?.startsWith('Z')
        );
  const signalOwned = (current: PosixProcessSnapshot, signal: KillSignal): void => {
    signalProcessGroup(safelyOwnedProcessGroup(state, current), signal, kill);
    for (const identity of liveIdentities(current).reverse()) {
      if (usesLinuxProcfs(state) && (!current.markerPids.has(identity.pid) || current.replacementPids?.has(identity.pid))) continue;
      signalIdentity(identity, current, signal, kill);
    }
  };

  const hasTargets = (current: PosixProcessSnapshot) =>
    liveIdentities(current).length > 0 || liveMarkerPids(current).length > 0 ||
    safelyOwnedProcessGroup(state, current) !== undefined;
  let needsCleanup = hasTargets(snapshot);
  if (needsCleanup && overlappingProcfsQuery && snapshot.markerLookupAttempts === 1) {
    // The boundary table proves completion facts. Only a signal needs fresh
    // authority after draining overlapping observations, within the same deadline.
    snapshot = await readImmediatePosixSnapshot(state, 'termination-start', {
      deadline, requireConfirmedCleanup, requireDescendantsExitedBeforeCompletion,
    });
    if (!snapshot) throw state.failure ?? cleanupUnconfirmed('POSIX process identity lookup failed.');
    needsCleanup = hasTargets(snapshot);
  }
  if (!needsCleanup) {
    if (requireConfirmedCleanup && state.marker === undefined) {
      throw cleanupUnconfirmed('no inherited-pipe process identity was observed.');
    }
    if (state.failure) throw state.failure;
    return;
  }

  signalOwned(snapshot, 'SIGTERM');
  await new Promise<void>((resolve) => {
    setTimeout(resolve, PROCESS_TREE_TERMINATION_GRACE_MS);
  });
  const killSnapshot = await readImmediatePosixSnapshot(state, 'termination-kill', { requireConfirmedCleanup });
  if (!killSnapshot) {
    throw state.failure ?? cleanupUnconfirmed('POSIX termination audit failed.');
  }
  snapshot = killSnapshot;
  signalOwned(snapshot, 'SIGKILL');
  await new Promise<void>((resolve) => {
    setTimeout(resolve, PROCESS_TREE_SETTLE_MS);
  });
  const verified = await readImmediatePosixSnapshot(state, 'termination-verification', { requireConfirmedCleanup });
  if (!verified) {
    throw state.failure ?? cleanupUnconfirmed('POSIX termination verification failed.');
  }
  const remainingIdentities = liveIdentities(verified);
  if (remainingIdentities.length > 0) {
    if (usesLinuxProcfs(state) && state.failure) {
      const marked = remainingIdentities.filter(identity => verified.markerPids.has(identity.pid));
      if (marked.length) state.diagnostics[1] = posixDiagnostic(state, verified, 'termination-verification',
        'verified-process-still-running', marked.map(identity => identity.pid));
    }
    throw state.failure ?? cleanupUnconfirmed('a verified POSIX descendant is still running.');
  }
  if (liveMarkerPids(verified).length > 0) {
    throw state.failure ?? cleanupUnconfirmed('an unverified marker process is still running.');
  }
  if (state.failure) throw state.failure;
}

export async function terminateProcessTree(
  pid: number,
  killDirectChild: (signal: KillSignal) => void,
  dependencies: ProcessTreeDependencies = {},
  options: ProcessTreeTerminationOptions = {},
): Promise<void> {
  const platform = dependencies.platform ?? process.platform;
  const observation = options.observation ??
    createProcessTreeObservation(pid, undefined, dependencies, false);
  const state = observationStates.get(observation);
  try {
    if (!state || state.pid !== pid || state.platform !== platform) {
      throw cleanupUnconfirmed('process observation is invalid.');
    }
    if (platform === 'win32') {
      await terminateWindowsProcessTree(
        state,
        options.requireConfirmedCleanup ?? false,
        options.allowUnobservedWindowsProcessOnNormalCompletion ?? false,
      );
      return;
    }
    await terminatePosixProcessTree(
      state,
      options.requireConfirmedCleanup ?? false,
      options.allowInspectionUnavailable ?? false,
      options.requireDescendantsExitedBeforeCompletion ?? false,
    );
  } finally {
    observation.dispose();
    try {
      killDirectChild('SIGKILL');
    } catch {
      // The direct child can exit before fallback termination runs.
    }
  }
}
