import { isPermissionHost } from '../platforms/host-permission-policy.js';
import { resolveInvocationPolicy } from '@lesliechan721/aw-plugin-core/manifest';
import { selectPlatformInvocationPolicy } from '../generators/permissions.js';
import type { PlatformName, Scope } from '../types.js';
import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import { handoffReviewedArtifactRenderResults, type PreparedArtifactRenderResults } from '../utils/artifact-renderer.js';
import { disposePreparedPlatformRebuildSession, finalizePreparedPlatformRebuildSession, recordPreparedGrokProjectRetirement } from '../commands/rebuild-integration.js';
import { commandPackageProviderSatisfied, preparePortableCommandWithdrawal, publishLifecycleCommandPackage } from '../commands/lifecycle-command-package.js';
import { operationPlanNativeToolChanges } from '../commands/operation-plan.js';
import type { RebuildReceiptJson } from '../output/command-receipt.js';
import { addRequirements } from '../commands/intent-command.js';
import { createEmptyIntent, calculateIntentDigest, removeIntentRoot, type PluginIntent } from '../intent/intent-codec.js';
import { observeIntent, writeIntent, resolveIntentPath, type IntentObservation } from '../intent/intent-store.js';
import { describeStrongStateProblem } from '../intent/diagnostics.js';
import { observePreferences, normalizeAgents, writePreferences, type AgentId } from '../intent/deployment-preferences.js';
import { createNativeObservationBatch, withNativeObservationBatch, type NativeObservationBatch } from '../platforms/inspection-query.js';
import { createScopeContext } from '../intent/scope-context.js';
import { reportCliPhase } from '../output/model.js';
import { LockedPreparedExecution } from './locked-prepared-execution.js';
import { advanceAwHomeMutationEpoch, isActiveAwHomeMutationToken, withAwHomeMutationLock, type AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import { readSafeOperationError } from '../utils/safe-operation-diagnostic.js';
import { getDefaultNativeCliRunner, type NativeCliRunner } from '../utils/native-cli.js';
import { analyzeCodexSurface } from '../utils/codex-surface-analysis.js';
import { CatalogPreparationReadScope, catalogOperationBinding, catalogOperationBindingsMatch, selectCatalogOperationContext } from '../utils/catalog-operation-context.js';
import { readCatalogGenerationState } from '../utils/catalog-generation-state.js';
import { CatalogGenerationError } from '../utils/catalog-generation-error.js';
import { readCatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { readDemand, resolveDelivery, type DemandSnapshot } from './demand.js';
import { hasSharedUserPackage } from '../platforms/layout.js';
import { preparePortableRecovery, type CheckedPortableProgress, type PortablePreparation } from '../portable/recovery.js';
import { canReuseProviderAcrossScopes, hasInheritableSkills, isInstalledSkillProvider, projectSkillCandidates, readJointDemand, deriveJointDemand, deriveSharedReferenceView, indexJointDependencies, type DemandContribution, type JointDemandSnapshot, type JointDemandPlan, type JointPlacement } from './joint-demand.js';
import { checkFootprints, prepareScopedRecovery, executeScopedRecovery, executeRecoveryPreApply, refreshRecoveryNativePreviews, describeRecoveryPlan, errorCode, catalogRecheckDiagnostic, blockScopedRecoveryBeforeExecution, type RecoveryCommand, type RecoveryOptions, type RecoveryPlan, type RecoveryPreparationReads } from './coordinator.js';
import { isTargetObservationReadError, readScopedRecoveryStatus, readRecoveryPlanningStatus, readRecoveryStatus, type RecoveryStatus } from './status.js';
import { recoveryRetryDispositions, recoveryStatusContext, retriesFromRequestedRoots, type RecoveryReceipt, type RecoveryDiagnostic } from './receipt.js';
import { createInstallPhaseBarrier, installConcurrencyLimits, limitInstallNativeRunner, mapInstallReads } from './install-concurrency.js';
import { executeJointInstall } from './joint-install-execution.js';
import { RecoveryInterruptedError, recoveryInterruptionCode } from './interruption.js';
import { measureRecoveryPerformanceStage, recordRecoveryPerformanceStage } from './performance.js';
import { resolvePluginMetaDependencyClosure } from '../utils/plugin-dependencies.js';
import { isInstallConfigBlocked } from '../utils/plugin-config-diagnostics.js';

export interface JointRecoveryState {
  snapshot: JointDemandSnapshot;
  demand: JointDemandPlan;
  unplacedRoots: JointDemandPlan['roots'];
  removalDependencies: Map<string, string[] | null>;
  selectedContributions: ReadonlyMap<JointPlacement, DemandContribution[]>;
  children: RecoveryPlan[];
  originalOptions: RecoveryOptions;
  pendingUserSkills: Array<{ pluginId: string; target: AgentId; sourceIdentity: string }>;
  providerRetirements: Set<string>;
  originalNativeRunner?: NativeCliRunner;
  targetOrder?: Map<string, number>;
  selectors: string[];
  declaration?: { scope: Scope; value: PluginIntent };
  evidence: string;
}
const SHARED_MARKETPLACE_PLATFORMS = new Set<PlatformName>(['codex', 'claude', 'copilot']);
const diagnostic = (code: string, message = code): RecoveryDiagnostic => ({ code, message });
function intentReceipt(observation: IntentObservation): RecoveryReceipt['intent'] {
  return { state: observation.state,
    roots: observation.state === 'valid' ? observation.value.roots.map((root) => root.pluginId)
      : observation.state === 'absent' ? [] : null,
    ...('digest' in observation ? { digest: observation.digest } : {}),
  };
}

function isInstallBatch(command: RecoveryCommand): boolean {
  return command === 'install' || command === 'sync';
}

const observationEvidence = (value: IntentObservation | Awaited<ReturnType<typeof observePreferences>>): string =>
  'rawDigest' in value ? `${value.state}:${value.rawDigest}` : value.state;
function snapshotEvidence(snapshot: JointDemandSnapshot): string {
  return JSON.stringify([observationEvidence(snapshot.user.intent),
    snapshot.project ? observationEvidence(snapshot.project.intent) : null,
    observationEvidence(snapshot.user.preferences), catalogOperationBinding(snapshot.user.catalogOperationContext),
    catalogOperationBinding(snapshot.project?.catalogOperationContext)]);
}
function asObservation(value: PluginIntent): IntentObservation {
  const rawBytes = Buffer.from(JSON.stringify(value));
  return { state: 'valid', value, digest: calculateIntentDigest(value), rawDigest: calculateIntentDigest(value), rawBytes };
}
function targetKey(target: Pick<RecoveryReceipt['requestedTargets'][number], 'pluginId' | 'agent' | 'scope'>): string {
  return [target.pluginId, target.agent, target.scope].join('\0');
}
function matchesExactContribution(placement: JointPlacement, contribution: DemandContribution,
  exact: NonNullable<RecoveryOptions['exactTargets']>[number], reaches: ReturnType<typeof indexJointDependencies>['reaches']): boolean {
  return placement.target === exact.agent && contribution.scope === exact.scope
    && reaches(contribution.root, exact.pluginId) && reaches(exact.pluginId, placement.pluginId);
}
/** Select saved config consumers from the current locked status. The regular
 * contribution filter still expands every selected consumer's execution providers. */
function selectPublishedConfigTargets(demand: JointDemandPlan, status: RecoveryStatus, requested: string[], targets: AgentId[],
  dependencies: ReturnType<typeof indexJointDependencies>): RecoveryOptions['exactTargets'] {
  if (!demand.complete || !status.ok || !status.coverage.native || !status.inventory) return;
  const existing = new Set(status.existingTargets?.map(targetKey));
  const observed = new Map(status.observedTargets?.map((item) => [targetKey(item), item]));
  const selected = demand.placements.filter((item) => requested.includes(item.pluginId) && targets.includes(item.target));
  const consumers = new Set(selected);
  const dirty: Array<NonNullable<RecoveryOptions['exactTargets']>[number]> = [];
  let clean = false;
  let inputOrOutputDrift = false;
  for (const item of selected) {
    if (item.target === 'generic') return;
    const scopes = [...new Set(item.contributions.map((entry) => entry.scope))];
    const positions = scopes.map((scope) => ({ pluginId: item.pluginId, agent: item.target, scope }));
    const statuses = positions.map((position) => observed.get(targetKey(position)));
    if (positions.some((position) => !existing.has(targetKey(position))) || statuses.some((target) =>
      !target || target.delivery?.kind !== 'native' || !target.deploymentObservations?.length || target.blockers.length
      || target.content !== 'satisfied' && target.content !== 'drifted')) return;
    // A provider outside the candidate set can still block a seemingly healthy consumer.
    for (const provider of dependencies.providers(item)) {
      if (consumers.has(provider)) continue;
      for (const scope of new Set(provider.contributions.map((entry) => entry.scope))) {
        const key = targetKey({ pluginId: provider.pluginId, agent: provider.target, scope });
        const state = observed.get(key);
        if (!existing.has(key) || state?.observation !== 'verified' || state.content !== 'satisfied' || state.blockers.length) return;
      }
    }
    const policy = resolveInvocationPolicy(item.plugin.manifest, item.target, item.pluginId);
    const requiresPermissionReview = positions.some((position) => selectPlatformInvocationPolicy(policy,
      { pluginId: item.pluginId, target: item.target, scope: position.scope }, null).inactivePermissions.length > 0);
    const drifted = statuses.some((target) => target?.content === 'drifted');
    inputOrOutputDrift ||= drifted;
    if (drifted || requiresPermissionReview || statuses.some((target) => target?.observation !== 'verified')) {
      dirty.push(...positions);
    } else clean = true;
  }
  // Keep the ordinary no-op receipt when there is no work to narrow.
  return clean && inputOrOutputDrift ? dirty : undefined;
}
function useDeclaredRetryRoots(receipt: RecoveryReceipt): void {
  const configBlockedInstall = isInstallConfigBlocked(receipt);
  const status = `aw plugin status --context ${recoveryStatusContext(receipt)} --json`;
  const results = new Map(receipt.targetResults.map((target) => [targetKey(target), target]));
  const pending = new Set(receipt.remainingTargets.map(targetKey));
  const revise = (action: string): string[] => {
    if (/^aw plugin status --context (?:user|project) --json$/u.test(action)) return [status];
    // Only rewrite the known command at the end of a backend action. Paths and instructions preceding it stay display text.
    const match = /aw plugin sync (\S+) (?:--context (user|project) --target ([\w-]+)|--target ([\w-]+) --context (user|project))((?: --(?:rebuild|yes))*)([.。]?)$/u.exec(action);
    if (!match) return [action];
    const prefix = action.slice(0, match.index);
    if (prefix && !/(?:^|\s)run $|然后重试 $/iu.test(prefix)) return [action];
    const context = prefix.replace(/(?:then run |run |然后重试 )$/iu, '').trimEnd();
    if (configBlockedInstall) return [context ? `${context} 修复配置后重新执行原安装请求。` : '修复配置后重新执行原安装请求。'];
    const target = results.get([match[1], match[3] ?? match[4], match[2] ?? match[5]].join('\0'));
    if (!target || !pending.has(targetKey(target))) return context ? [context] : [];
    const dispositions = recoveryRetryDispositions(receipt, [target]);
    if (!dispositions.length) return [context ? `${context} ${status}` : status];
    return dispositions.map((root) => {
      if (root.kind === 'exact-project') {
        const exact = `请在 TUI 当前项目中选择 ${root.pluginId} 的 ${root.agent} 位置重新检查。`;
        return context ? `${context} ${exact}` : exact;
      }
      const command = `aw plugin sync ${root.pluginId} --context ${root.scope} --target ${root.agent}${match[6]}`;
      return prefix && prefix !== 'run ' ? `${prefix}${command}${match[7]}` : command;
    });
  };
  for (const target of receipt.targetResults) {
    if (target.recoveryActions) target.recoveryActions = [...new Set(target.recoveryActions.flatMap(revise))];
  }
  receipt.recoveryActions = [...new Set(receipt.recoveryActions.flatMap(revise))];
}
function mergeReceipts(plan: RecoveryPlan, receipts: RecoveryReceipt[]): RecoveryReceipt {
  const joint = plan.joint!;
  const receipt = structuredClone(plan.receipt);
  receipt.targetResults = receipts.flatMap((item) => item.targetResults);
  receipt.remainingTargets = receipts.flatMap((item) => item.remainingTargets);
  const actions = receipts.flatMap((item) => item.recoveryActions);
  const reviewedOrder = joint.targetOrder;
  const byPosition = (a: RecoveryReceipt['requestedTargets'][number], b: RecoveryReceipt['requestedTargets'][number]) =>
    (reviewedOrder?.get(targetKey(a)) ?? Number.MAX_SAFE_INTEGER) - (reviewedOrder?.get(targetKey(b)) ?? Number.MAX_SAFE_INTEGER);
  for (const target of receipt.targetResults) {
    const placements = joint.demand.placements;
    const activationOnly = joint.children.some((child) => child.options.nativeActivationOnlyTargets?.some((item) =>
      item.pluginId === target.pluginId && item.platform === target.agent && item.scope === target.scope));
    const placement = placements.find((item) => item.pluginId === target.pluginId && item.target === target.agent && item.scope === target.scope)
      ?? (target.scope === 'project' && activationOnly ? placements.find((item) =>
        item.pluginId === target.pluginId && item.target === target.agent && item.scope === 'user'
        && item.contributions.some((contribution) => contribution.scope === target.scope)) : undefined);
    if (placement) {
      const contributions = placement.scope === target.scope ? placement.contributions
        : placement.contributions.filter((item) => item.scope === target.scope);
      const selectedContributions = retriesFromRequestedRoots(receipt)
        ? contributions.filter((item) => joint.selectedContributions.get(placement)?.includes(item)) : contributions;
      target.requiredBy = [...new Set(contributions.map((item) => item.root))];
      target.providerScope = placement.scope;
      if (plan.command !== 'uninstall' || placement.scope !== target.scope) target.relation = selectedContributions.some((item) =>
        item.root === target.pluginId && item.scope === target.scope) ? 'root' : 'dependency';
      if (target.relation === 'dependency') target.contributions = selectedContributions;
      if (placement.scope !== target.scope) {
        target.requirementScope = target.scope;
        if (target.satisfaction === 'installed' && placement.scope === 'user') target.satisfaction = 'inherited-user';
      }
    }
  }
  const executed = new Set(receipt.targetResults.map(targetKey));
  const skipped: RecoveryReceipt['targetResults'] = [];
  for (const root of joint.unplacedRoots) {
    const position = { pluginId: root.pluginId, agent: root.target, scope: root.scope };
    if (executed.has(targetKey(position))) continue;
    const common = { ...position, relation: 'root' as const, requiredBy: [root.pluginId], requirementScope: root.scope,
      blockers: root.blockers, ...(root.reasons?.length ? { reasons: root.reasons } : {}) };
    if (root.state === 'excluded' || root.state === 'unsupported') {
      const results = plan.options.exactTargets ? receipt.targetResults : skipped;
      results.push({ ...common, delivery: null, execution: 'no-op', observation: 'verified',
        content: 'satisfied', satisfaction: root.state });
      continue;
    }
    const plugin = joint.snapshot[root.scope]?.roots?.find((item) => item.pluginId === root.pluginId)?.plugin;
    const delivery = plugin ? resolveDelivery(plugin.manifest, root.target, root.scope) ?? null : null;
    const recoveryActions = [
      ...root.blockers.filter((blocker) => blocker.code === 'dependencyExcluded' && blocker.pluginId)
        .map((blocker) => `aw target include ${blocker.pluginId} --target ${root.target}`),
      `aw plugin sync ${root.pluginId} --context ${root.scope} --target ${root.target}`,
    ];
    receipt.targetResults.push({ ...common, delivery, execution: 'not-run', observation: 'unknown',
      content: 'unknown', satisfaction: 'unknown', recoveryActions });
    receipt.remainingTargets.push({ ...position, delivery });
    actions.push(...recoveryActions);
  }
  if (reviewedOrder) receipt.targetResults.sort(byPosition);
  receipt.targetResults.push(...skipped);
  receipt.requestedTargets = receipt.targetResults.map(({ pluginId, agent, scope, delivery }) => ({ pluginId, agent, scope, delivery }));
  if (reviewedOrder) receipt.remainingTargets.sort(byPosition);
  receipt.errors = [...receipt.blockers, ...receipts.flatMap((item) => [...item.blockers, ...item.errors])];
  receipt.outputsMayHaveChanged = receipts.some((item) => item.outputsMayHaveChanged);
  receipt.commandResults = receipts.flatMap((item) => item.commandResults ?? []);
  receipt.nativeToolChanges = receipts.flatMap((item) => item.nativeToolChanges ?? []);
  if (plan.portableCommandWithdrawals?.length) {
    receipt.nativeToolChanges = operationPlanNativeToolChanges({ actions: plan.portableCommandWithdrawals, nativeToolChanges: receipt.nativeToolChanges });
  }
  receipt.recoveryActions = [...new Set(actions)];
  receipt.ok = receipt.blockers.length === 0 && receipts.every((item) => item.ok);
  return receipt;
}

function finalStatusReadFailure(status: RecoveryStatus, receipt: RecoveryReceipt): RecoveryDiagnostic | undefined {
  const completed = receipt.targetResults.filter((target) => target.delivery && target.observation === 'verified');
  const strongStateError = status.errors.find((error) => error.code === 'deploymentPreferencesInvalid'
    || error.code === 'pluginIntentStateInvalid' && (error.subject?.scope === receipt.scope
      || completed.some((target) => target.scope === error.subject?.scope)));
  if (strongStateError) return strongStateError;
  for (const { pluginId, scope, agent } of completed) {
    const matches = (target: RecoveryReceipt['targetResults'][number]) => target.pluginId === pluginId
      && target.scope === scope && target.agent === agent;
    const root = status.inventory?.find((item) => item.pluginId === pluginId && item.targetResults.some(matches));
    const failure = root?.blockers.find((entry) => root.sourceState !== 'ready' || entry.code === 'pluginManifestUnavailable')
      ?? root?.targetResults.find(matches)?.blockers.find((entry) => entry.code === 'pluginManifestUnavailable' || entry.code === 'jointDemandUnknown')
      ?? status.observedTargets?.find(matches)?.blockers.find(isTargetObservationReadError);
    if (failure) return { ...failure, subject: { pluginId, scope, target: agent } };
  }
  return undefined;
}

function blockedBeforeDeployment(plan: RecoveryPlan, blocker = diagnostic('operationReviewStale'),
  savedState?: RecoveryReceipt['unconfirmedSavedState']): RecoveryReceipt {
  const receipt = structuredClone(plan.receipt);
  receipt.ok = false;
  receipt.blockers.push(blocker);
  receipt.errors = [...receipt.blockers];
  receipt.commandResults = [];
  receipt.nativeToolChanges = [];
  receipt.remainingTargets = [];
  receipt.recoveryActions = savedState
    ? [`aw plugin status --context ${recoveryStatusContext(receipt)} --json`,
      `请核对当前${savedState === 'intent' ? '插件声明' : '本机 Agent 偏好'}。确认需要的范围后重新准备本次操作。`]
    : ['确认依据已改变，请重新准备本次操作。'];
  if (savedState) receipt.unconfirmedSavedState = savedState;
  receipt.targetResults = receipt.targetResults.map((target) => {
    if (target.satisfaction === 'excluded' || target.satisfaction === 'unsupported') return target;
    const { pluginId, agent, scope, delivery, relation, requiredBy, requirementScope, providerScope } = target;
    receipt.remainingTargets.push({ pluginId, agent, scope, delivery });
    return { pluginId, agent, scope, delivery, relation, requiredBy, requirementScope, providerScope,
      execution: 'not-run', observation: 'unknown', content: 'unknown', satisfaction: 'unknown', blockers: [blocker] };
  });
  return receipt;
}

async function readJointPreparation(options: RecoveryOptions, locked = false, suppliedReads?: CatalogPreparationReadScope, token?: AwHomeMutationToken): Promise<{
  options: RecoveryOptions;
  snapshot: JointDemandSnapshot;
  catalogReadScope: CatalogPreparationReadScope;
}> {
  // Reuse evidence for every read-only plan, including reinstall and uninstall.
  // This is independent of whether execution can use the parallel install scheduler.
  const catalogReadScope = (!locked || suppliedReads?.belongsToLease(token) ? suppliedReads : undefined) ?? new CatalogPreparationReadScope(options);
  if (locked && options.catalogOperationContext) {
    // A caller may have reviewed a subset of sources. Rebind just those IDs under
    // the lock so a changed or removed source makes the existing Review stale.
    options = { ...options, catalogOperationContext: await catalogReadScope.rebind(options.catalogOperationContext) };
  }
  const snapshot = await readJointDemand({ ...options, catalogReadScope });
  return { options, snapshot, catalogReadScope };
}

/** Complete requirements determine placement before execution selectors are applied. */
export async function prepareJointRecovery(command: RecoveryCommand, selectors: readonly string[],
  options: RecoveryOptions, runtime: RebuildCommandRuntime,
  preparation?: Awaited<ReturnType<typeof readJointPreparation>>): Promise<RecoveryPlan> {
  const originalRunner = runtime.nativeCliRunner ?? getDefaultNativeCliRunner();
  runtime = { ...runtime, invocationCwd: runtime.invocationCwd ?? options.cwd, ...(isInstallBatch(command) ? { nativeCliRunner: limitInstallNativeRunner(originalRunner) } : {}),
    preparedArtifactRenderResults: runtime.preparedArtifactRenderResults ?? new Map() };
  const locked = runtime.prepareLockedExecution === true && runtime.awHomeMutationToken !== undefined && isInstallBatch(command);
  const reads = preparation ?? await readJointPreparation(options, locked, runtime.catalogReadScope, runtime.awHomeMutationToken);
  const { snapshot, catalogReadScope } = reads;
  options = reads.options;
  const read = (nativeObservationBatch?: NativeObservationBatch) => prepareJointRecoveryInSession(
    command, selectors, options, runtime, snapshot, { catalogReadScope, nativeObservationBatch });
  let plan: RecoveryPlan;
  if (locked) {
    const token = runtime.awHomeMutationToken!;
    const batch = createNativeObservationBatch({ phase: 'locked-execution', runner: runtime.nativeCliRunner,
      codexExactCwd: snapshot.context.projectRoot ?? options.cwd,
      signal: options.signal, onInvalidate: (impact) => advanceAwHomeMutationEpoch(token, impact === 'all' ? 'inputs' : 'outputs') });
    const owner = new LockedPreparedExecution(token, batch);
    try {
      plan = await read(batch);
      owner.bind(plan, JSON.stringify(describeRecoveryPlan(plan)));
    } catch (error) { await batch.dispose(); throw error; }
  } else {
    plan = await withNativeObservationBatch({ phase: preparation ? 'locked-execution' : 'unlocked-preview',
      runner: runtime.nativeCliRunner, codexExactCwd: snapshot.context.projectRoot ?? options.cwd, signal: options.signal }, read);
  }
  plan.joint!.originalNativeRunner = originalRunner;
  return plan;
}

async function prepareJointRecoveryInSession(command: RecoveryCommand, selectors: readonly string[],
  { checkInstallCatalog, ...options }: RecoveryOptions, runtime: RebuildCommandRuntime, snapshot: JointDemandSnapshot,
  { catalogReadScope, nativeObservationBatch }: RecoveryPreparationReads): Promise<RecoveryPlan> {
  // Status observes saved requirements, before projecting proposed declarations.
  // Reuse them only within this preparation; execution reads them again under the lock.
  const savedDemand = snapshot;
  const initialNativeReads = { nativeCliRunner: nativeObservationBatch?.runner ?? runtime.nativeCliRunner,
    nativeObservationBatch, nativeObservationExactCwd: snapshot.context.projectRoot ?? options.cwd };
  const directSingleSelector = command === 'sync' && selectors.length === 1 && runtime.directCli
    && runtime.prepareLockedExecution && runtime.awHomeMutationToken && nativeObservationBatch?.phase === 'locked-execution'
    && !options.all && !options.existingOnly && !options.exactTargets && !options.retireUnselectedTargets && !options.preferences
    ? selectors[0] : undefined;
  const readPlanningStatus = (probes?: JointPlacement[]) => {
    const statusOptions = { ...options, catalogReadScope, ...initialNativeReads, targets: undefined, projectSkillProbes: probes };
    return directSingleSelector === undefined ? readRecoveryStatus(statusOptions, savedDemand)
      : readRecoveryPlanningStatus(statusOptions, savedDemand, directSingleSelector);
  };
  let observedStatus: RecoveryStatus | undefined;
  const evidence = snapshotEvidence(snapshot);
  const scope = options.scope ?? snapshot.context.context;
  if (options.exactTargets && command !== 'uninstall') {
    options = { ...options, exactTargets: options.exactTargets.map((entry) => ({ ...entry, scope: entry.scope ?? scope })) };
  }
  const observedIntent = (scope === 'project' ? snapshot.project! : snapshot.user).intent;
  if (options.existingOnly) {
    // Existing owned deployments can be refreshed without converting them into declarations.
    observedStatus = await readRecoveryStatus({ ...options, catalogReadScope, ...initialNativeReads }, savedDemand);
    const installed = (observedStatus.existingTargets ?? []).filter((item) => selectors.some((selector) => selector === item.pluginId
        || !selector.includes('/') && parsePluginId(item.pluginId).pluginName === selector)
      && (!options.targets || options.targets.includes(item.agent)));
    if (installed.length) {
      const generations = await readCatalogGenerationState(options.env);
      for (const currentScope of snapshot.context.scopes) {
        const sourceDemand = currentScope === 'user' ? snapshot.user : snapshot.project!;
        if (sourceDemand.intent.state !== 'valid' && sourceDemand.intent.state !== 'absent') continue;
        const value = structuredClone(sourceDemand.intent.state === 'valid' ? sourceDemand.intent.value : createEmptyIntent());
        for (const item of installed.filter((item) => item.scope === currentScope)) {
          if (value.roots.some((root) => root.pluginId === item.pluginId)) continue;
          const sourceId = parsePluginId(item.pluginId).sourceId!;
          const identity = generations.sources[sourceId]?.active?.logicalIdentity;
          if (!identity) continue;
          value.sources[sourceId] = { logicalIdentity: identity };
          value.roots.push({ pluginId: item.pluginId });
        }
        snapshot = { ...snapshot, [currentScope]: await readDemand({ ...options, catalogReadScope, preferences: undefined, scope: currentScope, intent: asObservation(value) }) };
      }
      if (snapshot.preferences) snapshot.preferences = { ...snapshot.preferences,
        targets: normalizeAgents([...snapshot.preferences.targets, ...installed.map((item) => item.agent!)]) };
    }
  }
  let previousDemand = deriveJointDemand(snapshot);
  const previousCandidates = projectSkillCandidates(previousDemand);
  if (command === 'uninstall' && previousCandidates.length) {
    observedStatus ??= await readRecoveryStatus({ ...options, catalogReadScope, ...initialNativeReads, targets: undefined }, savedDemand);
    previousDemand = deriveJointDemand(snapshot, observedStatus.projectSkillProviders);
  }
  const previousUserProvided = (pluginId: string, target: AgentId) => previousDemand.placements.some((item) =>
    item.pluginId === pluginId && item.target === target && item.scope === 'user'
    && item.contributions.some((entry) => entry.scope === 'project'));
  const previousPlugins = [...new Map([...(snapshot.user.plugins), ...(snapshot.project?.plugins ?? [])]
    .map((plugin) => [plugin.pluginId!, plugin])).values()];
  const dependencyClosures = new Map<string, string[] | null>();
  const dependencies = (pluginId: string): string[] | null => {
    if (!dependencyClosures.has(pluginId)) {
      try {
        const parsed = parsePluginId(pluginId);
        const closure = resolvePluginMetaDependencyClosure(previousPlugins.filter((plugin) => plugin.sourceId === parsed.sourceId), [parsed.pluginName]);
        dependencyClosures.set(pluginId, closure.filter((plugin) => plugin.pluginId !== pluginId).map((plugin) => plugin.pluginId!));
      } catch { dependencyClosures.set(pluginId, null); }
    }
    return dependencyClosures.get(pluginId)!;
  };
  const original = scope === 'project' ? snapshot.project! : snapshot.user;
  const errors: RecoveryDiagnostic[] = [];
  let declaration: JointRecoveryState['declaration'];
  let requested = [...selectors];
  if (command === 'install') {
    if (!snapshot.preferences?.targets.length) errors.push(diagnostic('targetsNotConfigured', '请先配置本机 Agent，再安装插件。'));
    else {
      const proposed = await addRequirements({ ...options, catalogReadScope, scope, selectors, token: runtime.awHomeMutationToken, dryRun: true, installSelectors: true });
      options.signal?.throwIfAborted();
      errors.push(...proposed.errors);
      if (proposed.state && !proposed.errors.length) {
        requested = proposed.roots;
        if (proposed.changed) declaration = { scope, value: proposed.state };
        const demand = await readDemand({ ...options, catalogReadScope, preferences: undefined, scope, intent: asObservation(proposed.state) });
        checkInstallCatalog?.(demand.catalogOperationContext, requested);
        snapshot = { ...snapshot, [scope]: demand };
      } else if (checkInstallCatalog && catalogReadScope
        && proposed.errors.some((error) => ['sourceMissing', 'sourceActiveUnavailable', 'pluginUnavailable', 'sourceIdentityConflict'].includes(error.code))) {
        // The same error on the accepted generation remains an ordinary planner diagnostic.
        const configSnapshot = await readCatalogSourcesConfigSnapshot(options.env);
        const requestedSources = new Set(proposed.roots.map((root) => parsePluginId(root).sourceId));
        const sourceIds = configSnapshot.config.sources.map((source) => source.id)
          .filter((id) => requestedSources.has(id) || requestedSources.has(undefined));
        checkInstallCatalog(await catalogReadScope.resolve({ configSnapshot, sourceIds }), proposed.roots);
      }
    }
  } else if (command === 'uninstall') {
    const selectable = [...new Set([...(original.roots ?? []).map((root) => root.pluginId),
      ...previousDemand.placements.filter((placement) => placement.scope === scope).map((placement) => placement.pluginId)])];
    requested = selectors.flatMap((selector) => {
      const parsed = parsePluginId(selector);
      const matches = selectable.filter((id) => parsed.sourceId ? id === selector : parsePluginId(id).pluginName === parsed.pluginName);
      if (matches.length !== 1) errors.push(diagnostic('pluginIntentRootMissing'));
      return matches.length === 1 ? matches : [selector];
    });
    try {
      const sourceIds = new Set(requested.map((id) => parsePluginId(id).sourceId!));
      for (const sourceId of sourceIds) {
        const source = original.catalogOperationContext?.catalog.sources.find((entry) => entry.sourceId === sourceId)?.resolution;
        if (!source) throw new Error('sourceActiveUnavailable');
        await CatalogPreparationReadScope.validateEntries(catalogReadScope, source);
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      errors.push(diagnostic('catalogSnapshotInvalid', '来源快照无法完整验证，未修改声明或输出。'));
    }
    if (original.intent.state !== 'valid' && original.intent.state !== 'absent') errors.push(diagnostic('pluginIntentStateInvalid'));
    else {
      let value = original.intent.state === 'valid' ? original.intent.value : createEmptyIntent();
      for (const pluginId of requested) {
        if (value.roots.some((root) => root.pluginId === pluginId)) value = removeIntentRoot(value, pluginId);
      }
      if (!errors.length) {
        if (original.intent.state === 'valid' && calculateIntentDigest(value) !== original.intent.digest) declaration = { scope, value };
        const demand = await readDemand({ ...options, catalogReadScope, preferences: undefined, scope, intent: asObservation(value) });
        snapshot = { ...snapshot, [scope]: demand };
      }
    }
  }
  let demand = deriveJointDemand(snapshot);
  const pendingUserSkills: JointRecoveryState['pendingUserSkills'] = [];
  const candidates = projectSkillCandidates(demand).filter((item) => !options.targets || options.targets.includes(item.target));
  if (candidates.length) {
    observedStatus ??= await readPlanningStatus(candidates);
    const providers = observedStatus.projectSkillProviders?.map((provider) => {
      if ((!provider.userNeedsRepair && !provider.userAbsent) || provider.projectCopy === 'blocked' || command !== 'sync' || options.existingOnly) return provider;
      // A joint sync can repair its selected, owned User package before the Project consumer runs.
      const owned = observedStatus!.observedTargets?.some((target) => target.pluginId === provider.pluginId && target.agent === provider.target
        && target.scope === 'user' && target.content === 'drifted' && !target.blockers.length
        && target.deploymentObservations?.every(({ after }) => after.ownership === 'aw'));
      const selectedUserRoot = demand.placements.some((item) => item.scope === 'user' && item.pluginId === provider.pluginId
        && item.target === provider.target && item.contributions.some((entry) => entry.scope === 'user'
          && (!selectors.length || selectors.some((id) => id === entry.root || id === parsePluginId(entry.root).pluginName))
          && (!options.exactTargets || options.exactTargets.some((exact) => exact.scope === 'user'
            && exact.agent === item.target && exact.pluginId === entry.root))));
      if (!selectedUserRoot || !owned && !provider.userAbsent) return provider;
      pendingUserSkills.push({ pluginId: provider.pluginId, target: provider.target, sourceIdentity: provider.sourceIdentity });
      return { ...provider, userNeedsRepair: false, userAbsent: false };
    });
    demand = deriveJointDemand(snapshot, providers);
  }
  const rootIds = [...new Set([...(snapshot.user.roots ?? []), ...(snapshot.project?.roots ?? [])]
    .map((root) => root.pluginId))];
  if (command !== 'install' && command !== 'uninstall') {
    requested = selectors.length ? selectors.flatMap((selector) => {
      const parsed = parsePluginId(selector);
      const matches = (options.existingOnly || options.allowDependencySelectors ? [...new Set([...rootIds, ...demand.placements.map((item) => item.pluginId)])] : rootIds).filter((id) => parsed.sourceId ? id === selector : parsePluginId(id).pluginName === parsed.pluginName);
      if (matches.length !== 1 && !options.existingOnly) errors.push(diagnostic('syncPluginNotDesired', `${selector} 未声明或名称不唯一。`));
      return matches.length === 1 ? matches : [];
    }) : rootIds;
  }
  const targets = options.targets ? normalizeAgents(options.targets) : snapshot.preferences?.targets ?? [];
  const unplacedRoots = demand.roots.filter((root) => root.state !== 'required'
    && requested.includes(root.pluginId) && targets.includes(root.target)
    && (!options.exactTargets || options.exactTargets.some((exact) => exact.pluginId === root.pluginId
      && exact.agent === root.target && (exact.scope ?? scope) === root.scope))
    && (command !== 'uninstall' || root.state === 'excluded' || root.state === 'unsupported'));
  // Global diagnostics gate shared preparation. A blocked install root cannot prevent
  // an independent selected root from checking its Project activation.
  const rootErrors = new Set(demand.roots.flatMap((root) => root.blockers));
  errors.push(...demand.errors.filter((error) => command === 'uninstall' || !rootErrors.has(error)));
  const explicitlyRemoves = (item: { pluginId: string; agent: string | null; scope: Scope }): boolean =>
    item.scope === scope && requested.includes(item.pluginId) && (!options.exactTargets
      || options.exactTargets.some((exact) => exact.pluginId === item.pluginId && exact.agent === item.agent
        && (!exact.scope || exact.scope === item.scope)));
  if (command === 'uninstall' && !options.force) {
    for (const pluginId of requested) {
      const consumers = demand.placements.filter((placement) => placement.pluginId === pluginId
        && explicitlyRemoves({ pluginId, agent: placement.target, scope }))
        .flatMap((placement) => placement.contributions.filter((item) => item.path.length > 1
          && (placement.scope === scope || item.scope === scope)).map((item) => item.root));
      if (consumers.length) errors.push(diagnostic('dependencyStillRequired',
        `${pluginId} 仍被 ${[...new Set(consumers)].join('、')} 依赖。使用 --force 可强制移除所选输出。`));
    }
  }
  const selectionDemand = command === 'uninstall' ? previousDemand : demand;
  if (options.exactTargets && (!options.exactTargets.length && !options.existingOnly || options.exactTargets.some((exact) =>
    !targets.includes(exact.agent) || !selectionDemand.roots.some((root) => root.pluginId === exact.pluginId
      && requested.includes(root.pluginId) && root.target === exact.agent && (!exact.scope || root.scope === exact.scope))
    && !selectionDemand.placements.some((placement) => placement.pluginId === exact.pluginId && placement.target === exact.agent
      && (!exact.scope || placement.scope === exact.scope || placement.contributions.some((item) => item.scope === exact.scope))
      && (requested.includes(placement.pluginId) || placement.contributions.some((item) => requested.includes(item.root))))))) {
    errors.push(diagnostic('invalidExactTargets', '精确重试目标不属于当前请求，请重新检查并选择。'));
  }
  const dependencyGraph = indexJointDependencies(demand);
  const { reaches } = dependencyGraph;
  const exactContributions = options.exactTargets ?? (options.comparePublishedConfigOutputs && !pendingUserSkills.length
    && runtime.awHomeMutationToken && isActiveAwHomeMutationToken(runtime.awHomeMutationToken) && observedStatus
    ? selectPublishedConfigTargets(demand, observedStatus, requested, targets, dependencyGraph) : undefined);
  const requestedIds = new Set(requested);
  const selectedContributions = new Map<JointPlacement, DemandContribution[]>();
  const selected = demand.placements.filter((placement) => {
    if (!targets.includes(placement.target)) return false;
    if (command === 'uninstall') return (canReuseProviderAcrossScopes(placement.target) || previousUserProvided(placement.pluginId, placement.target))
      && !(options.force && requestedIds.has(placement.pluginId))
      && previousDemand.placements.some((previous) => previous.pluginId === placement.pluginId && previous.target === placement.target
        && previous.scope !== placement.scope && previous.contributions.some((item) => item.scope === scope && requestedIds.has(item.root))
        && (!options.exactTargets || options.exactTargets.some((exact) => exact.agent === placement.target
          && previous.contributions.some((item) => item.path.includes(exact.pluginId) && (!exact.scope || item.scope === exact.scope)))));
    const contributions = placement.contributions.filter((item) => {
      const selects = (pluginId: string) => !exactContributions || exactContributions.some((exact) =>
        matchesExactContribution(placement, item, exact, reaches)
        && (reaches(pluginId, exact.pluginId) || reaches(exact.pluginId, pluginId)));
      if (requestedIds.has(item.root) || options.existingOnly && requestedIds.has(placement.pluginId)) return selects(item.root);
      return options.allowDependencySelectors && requested.some((id) => reaches(item.root, id)
        && reaches(id, placement.pluginId) && selects(id));
    });
    if (!contributions.length) return false;
    selectedContributions.set(placement, contributions);
    return true;
  });
  const activationOnlyTargets: NonNullable<RecoveryOptions['nativeActivationOnlyTargets']> = [];
  if (snapshot.project && !errors.length) {
    const sharedNative = selected.filter((item) => item.scope === 'user' && hasSharedUserPackage(item.target)
      && (command === 'uninstall' ? item.contributions : selectedContributions.get(item))?.some((entry) => entry.scope === 'project'));
    if (sharedNative.length) {
      const expanded: DemandSnapshot = { ...snapshot.project, roots: [...new Map(sharedNative.map((item) => [item.pluginId, {
        pluginId: item.pluginId, sourceId: item.plugin.sourceId!, sourceState: 'ready' as const, blockers: [], plugin: item.plugin,
      }])).values()], userProviders: Object.fromEntries(targets.map((target) => [target,
        demand.placements.filter((item) => item.scope === 'user' && item.target === target).map((item) => item.pluginId)])) };
      const observation = await readScopedRecoveryStatus({ ...options, catalogReadScope, ...initialNativeReads, scope: 'project', demandOverride: expanded,
        cwd: snapshot.context.projectRoot!, targets: undefined });
      for (const item of sharedNative) {
        const addProjectActivation = () => {
          const activation = { ...item, scope: 'project' as const };
          selected.push(activation);
          selectedContributions.set(activation, selectedContributions.get(item)?.filter((entry) => entry.scope === 'project') ?? []);
        };
        const actual = observation.inventory?.find((entry) => entry.pluginId === item.pluginId)?.targetResults
          .find((entry) => entry.agent === item.target);
        if (item.target === 'codex') {
          const surface = analyzeCodexSurface(item.plugin.manifest);
          const live = (actual?.backend as { live?: { components?: Array<{ kind: string; key: string; state: string }> } } | undefined)?.live;
          const explicitlyDisabled = actual?.deploymentObservations?.some((observation) =>
            observation.after.consumers.some((consumer) => consumer.activation === 'disabled'));
          const userProvidesComponents = surface.components.every((component) => !component.scopes.includes('project') || component.scopes.includes('user'));
          const retiringProjectComponents = live?.components?.some((component) => component.kind === 'ownership'
            && component.key !== 'native' && !component.key.startsWith('activation-') && !component.key.startsWith('marketplace-')
            && ['present', 'partial'].includes(component.state));
          if (userProvidesComponents) {
            if (!surface.nativeKinds.length || !explicitlyDisabled && !retiringProjectComponents) continue;
            activationOnlyTargets.push({ pluginId: item.pluginId, platform: 'codex', scope: 'project' });
            addProjectActivation();
            continue;
          }
        }
        if (actual?.content !== 'satisfied') {
          if (item.target !== 'generic') activationOnlyTargets.push({ pluginId: item.pluginId, platform: item.target, scope: 'project' });
          addProjectActivation();
        }
      }
    }
  }
  const context = await createScopeContext({ ...options, scope });
  if (command !== 'uninstall') errors.push(...unplacedRoots.flatMap((root) => root.blockers));
  const baseDemand = scope === 'project' ? snapshot.project! : snapshot.user;
  const rebuildsRequestedRoots = command === 'reinstall' && !options.allowDependencySelectors && !options.existingOnly;
  const receipt: RecoveryReceipt = {
    schemaVersion: 1, kind: 'aw-recovery', command, scope, ok: false,
    intent: intentReceipt(observedIntent),
    requestedRoots: requested, requestedTargets: [], remainingTargets: [], targetResults: [],
    selection: { agents: targets, origin: options.targets ? 'argument' : targets.length ? 'preference' : 'none', preferences: snapshot.user.preferences.state },
    blockers: errors, errors, recoveryActions: [], declarationChanged: false, preferencesChanged: false,
    configChanged: false, outputsMayHaveChanged: false,
    ...(rebuildsRequestedRoots ? { rebuildsRequestedRoots: true } : {}),
    ...((isInstallBatch(command) || rebuildsRequestedRoots) && snapshot.context.scopes.includes('project') ? {
      reviewedUserRoots: intentReceipt(options.existingOnly ? savedDemand.user.intent : snapshot.user.intent)
        .roots?.filter((id) => requested.includes(id)) ?? null,
    } : {}),
    coverage: { scopes: snapshot.context.scopes, ...(snapshot.context.projectRoot ? { projectRoot: snapshot.context.projectRoot } : {}) },
  };
  const children: RecoveryPlan[] = [];
  const { signal: _signal, ...executionOptions } = options;
  const joint: JointRecoveryState = { snapshot, demand, unplacedRoots, removalDependencies: dependencyClosures, selectedContributions, children, originalOptions: executionOptions, pendingUserSkills, providerRetirements: new Set(),
    selectors: [...selectors], declaration, evidence };
  const plan: RecoveryPlan = { command, options: { ...executionOptions, scope }, receipt, context, demand: baseDemand,
    originalIntent: observationEvidence(original.intent), preferencesEvidence: observationEvidence(snapshot.user.preferences),
    plannedImpact: { declaration: Boolean(declaration), preferences: false, config: false, outputs: false },
    changes: declaration ? [`保存 ${scope} 插件需求。`] : [], warnings: [], nativeGroups: [],
    portableGroups: [], portableProtectionGroups: [],
    portableResidues: [], sourceRefreshes: [], sourceRefreshFailures: [], runtime, blockExecution: errors.some((error) => ['syncPluginNotDesired', 'pluginIntentRootMissing', 'pluginIntentStateInvalid', 'catalogSnapshotInvalid', 'installTargetSelectionUnsupported', 'invalidExactTargets', 'dependencyStillRequired'].includes(error.code)
      || error.code === 'targetsNotConfigured' && !options.retireUnselectedTargets)
      || !snapshot.preferences || snapshot.user.roots === null || snapshot.project?.roots === null, joint };
  const dispose = context.dispose;
  let portableUserContext: Awaited<ReturnType<typeof createScopeContext>> | undefined;
  context.dispose = async () => {
    await Promise.all([...children.map((child) => child.context.dispose()), portableUserContext?.dispose()]);
    await dispose();
  };
  if (plan.blockExecution) return plan;
  try {
    const currentStatus = observedStatus ?? await readPlanningStatus();
    const sharedReferenceView = deriveSharedReferenceView(snapshot, demand, currentStatus);
    const ownsOutput = (item: { pluginId: string; agent: string | null; scope: Scope }): boolean =>
      currentStatus.ownedTargets?.some((owned) => owned.pluginId === item.pluginId
        && owned.agent === item.agent && owned.scope === item.scope) === true;
    const liveTargets = currentStatus.existingTargets ?? [];
    const liveConsumers: Array<(typeof liveTargets)[number] & { dependencies?: string[] | null }> =
      [...liveTargets, ...(currentStatus.retainedProjectPackages ?? [])];
    const sameProvider = (consumer: { agent: AgentId; scope: Scope }, provider: { pluginId: string; agent: AgentId | null; scope: Scope }): boolean =>
      consumer.agent === provider.agent && (consumer.scope === provider.scope
        || provider.scope === 'user' && (canReuseProviderAcrossScopes(consumer.agent) || previousUserProvided(provider.pluginId, consumer.agent)));
    const automaticRetirements = command === 'uninstall' && !options.keepDependencies && demand.complete
      ? previousDemand.placements.filter((placement) => placement.scope === scope && targets.includes(placement.target)
        && (placement.target !== 'generic' ? currentStatus.coverage.native : currentStatus.coverage.portable)
        && !requested.includes(placement.pluginId)
        && !(canReuseProviderAcrossScopes(placement.target) ? rootIds.includes(placement.pluginId)
          : snapshot[placement.scope]?.roots?.some((root) => root.pluginId === placement.pluginId))
        && placement.contributions.some((item) => explicitlyRemoves({ pluginId: item.root, agent: placement.target, scope: item.scope }))
        && !demand.placements.some((item) => item.pluginId === placement.pluginId && item.target === placement.target
          && (item.scope === placement.scope || canReuseProviderAcrossScopes(placement.target) || previousUserProvided(placement.pluginId, placement.target)))
        && ownsOutput({ pluginId: placement.pluginId, agent: placement.target, scope: placement.scope })) : [];
    // A live consumer can outlast its Intent or its Active catalog entry.
    const retainedConsumerFor = (provider: { pluginId: string; agent: AgentId | null; scope: Scope }) => liveConsumers.find((consumer) => {
      if (explicitlyRemoves(consumer) && ownsOutput(consumer) || automaticRetirements.some((item) =>
        item.pluginId === consumer.pluginId && item.target === consumer.agent && item.scope === consumer.scope)) return false;
      const sourceIdentity = consumer.nativePackage?.sourceIdentity;
      const providerManifest = sourceIdentity && previousPlugins.find((plugin) =>
        plugin.pluginId === provider.pluginId && plugin.sourceIdentity === sourceIdentity);
      if (consumer.dependencies !== undefined && !providerManifest) return false;
      const liveNativeInheritance = provider.scope === 'user' && consumer.scope === 'project' && consumer.agent === provider.agent
        && providerManifest && !canReuseProviderAcrossScopes(consumer.agent) && hasInheritableSkills(providerManifest)
        && liveTargets.some((item) => item.pluginId === provider.pluginId && item.agent === provider.agent && item.scope === 'user'
          && item.nativePackage?.sourceIdentity === sourceIdentity);
      if (!sameProvider(consumer, provider) && !liveNativeInheritance) return false;
      const closure = consumer.dependencies === undefined ? dependencies(consumer.pluginId) : consumer.dependencies;
      if (!closure?.includes(provider.pluginId) && !(closure === null
        && parsePluginId(consumer.pluginId).sourceId === parsePluginId(provider.pluginId).sourceId)) return false;
      if (liveNativeInheritance) {
        const projectCopyReady = liveTargets.some((item) => item.pluginId === provider.pluginId
          && item.agent === provider.agent && item.scope === 'project' && item.nativePackage?.sourceIdentity === sourceIdentity
          && item.nativePackage?.skillsReady);
        const stagedReplacement = selected.some((item) => item.pluginId === provider.pluginId
          && item.target === provider.agent && item.scope === 'project' && item.plugin.sourceIdentity === sourceIdentity);
        return !projectCopyReady && !stagedReplacement;
      }
      return !demand.placements.some((item) => item.pluginId === provider.pluginId && item.target === provider.agent
        && item.scope !== provider.scope && sameProvider(consumer, { pluginId: item.pluginId, agent: item.target, scope: item.scope }));
    });
    for (let index = automaticRetirements.length - 1; index >= 0; index--) {
      const candidate = automaticRetirements[index]!;
      if (retainedConsumerFor({ pluginId: candidate.pluginId, agent: candidate.target, scope: candidate.scope })) {
        automaticRetirements.splice(index, 1);
      }
    }
    if (command === 'uninstall' && !options.force) {
      for (const root of demand.roots) {
        if (root.state !== 'unknown' || !targets.includes(root.target)
          || root.scope === scope && options.retiringCatalogRoots?.includes(root.pluginId)) continue;
        for (const pluginId of requested) {
          const provider = { pluginId, scope, agent: root.target };
          if (root.pluginId === pluginId || !explicitlyRemoves(provider)
            || !sameProvider({ scope: root.scope, agent: root.target }, provider)) continue;
          if (root.dependencies.length ? !root.dependencies.includes(pluginId)
            : parsePluginId(root.pluginId).sourceId !== parsePluginId(pluginId).sourceId) continue;
          // Generic Project roots have their own directory. Verify the saved
          // declaration's complete closure and ownership again under the write lock.
          if (scope === 'user' && root.scope === 'project' && root.target === 'generic'
            && ownsOutput({ pluginId, agent: root.target, scope: 'project' })
            && currentStatus.inventory?.some((item) => item.pluginId === pluginId && item.targetResults.some((target) =>
              target.agent === root.target && target.scope === 'project' && target.providerScope === 'project'
              && target.observation === 'verified' && target.content === 'satisfied' && !target.blockers.length))) continue;
          errors.push(diagnostic('dependencyStillRequired', `${pluginId} 仍被 ${root.pluginId} 依赖。使用 --force 可强制移除所选输出。`));
        }
      }
      for (const pluginId of requested) for (const agent of new Set(liveConsumers.map((consumer) => consumer.agent))) {
        const provider = { pluginId, agent, scope };
        const consumer = explicitlyRemoves(provider) ? retainedConsumerFor(provider) : undefined;
        if (consumer) errors.push(diagnostic('dependencyStillRequired', `${pluginId} 的移除无法保留 ${consumer.pluginId} 的现有依赖。`));
      }
      if (errors.some((error) => error.code === 'dependencyStillRequired')) {
        plan.blockExecution = true;
        return plan;
      }
    }
    if (command === 'uninstall') for (const replacement of selected) {
      const old = currentStatus.ownedTargets?.find((item) => item.pluginId === replacement.pluginId
        && item.agent === replacement.target && item.scope !== replacement.scope && retainedConsumerFor(item));
      if (!old) continue;
      errors.push(diagnostic('dependencyStillRequired', `${old.pluginId} 的提供位置切换会破坏现存消费者的依赖。`));
      plan.blockExecution = true;
      return plan;
    }
    plan.dependencyCleanupTargets = automaticRetirements.map((item) => ({ pluginId: item.pluginId, agent: item.target, scope: item.scope }));
    const nativeTargets = targets.filter((target) => target !== 'generic');
    const batch = isInstallBatch(command);
    const hasSelectedScripts = selected.some((item) => item.plugin.manifest.scripts?.preApply);
    const portableGenerations = new Map<string, Promise<void>>();
    const portableRenderResults: PreparedArtifactRenderResults = new Map();
    const targetGroups: Array<typeof targets> = batch ? [...nativeTargets, ...targets.filter((target) => target === 'generic')].map((target) => [target])
      : [...(nativeTargets.length ? [nativeTargets] : []), ...targets.filter((target) => target === 'generic').map((target) => [target])];
    const inheritedScripts = command === 'sync' && !options.existingOnly ? new Set(selected.filter((item) => {
      if (item.scope !== 'user' || !item.plugin.manifest.scripts?.preApply) return false;
      const contributions = selectedContributions.get(item)!;
      return !contributions.some((entry) => entry.scope === 'user')
        && contributions.some((entry) => entry.scope === 'project' && entry.root !== item.pluginId)
        && !(requestedIds.has(item.pluginId) && (!options.exactTargets || options.exactTargets.some((exact) =>
          exact.pluginId === item.pluginId && exact.agent === item.target && contributions.some((entry) => entry.scope === exact.scope))));
    })) : new Set<JointPlacement>();
    const preparedPlacements = selected.filter((item) =>
      !(item.scope === 'user' && !canReuseProviderAcrossScopes(item.target)
        && selectedContributions.get(item)?.every((entry) => entry.scope === 'project')
        && currentStatus.observedTargets?.some((actual) => actual.pluginId === item.pluginId
          && actual.agent === item.target && isInstalledSkillProvider(actual)))
      && !(command === 'install' && scope === 'project' && item.scope === 'user'
        && currentStatus.observedTargets?.some((observed) => observed.pluginId === item.pluginId
          && observed.agent === item.target && observed.scope === 'user' && observed.content === 'satisfied'))
      && !(hasSharedUserPackage(item.target) && inheritedScripts.has(item)
        && currentStatus.observedTargets?.some((observed) => observed.pluginId === item.pluginId
          && observed.agent === item.target && observed.scope === 'user' && observed.providerScope === 'user'
          && observed.observation === 'verified' && observed.content === 'satisfied' && !observed.blockers.length)));
    // Split provider and host groups must publish the same shared revision.
    const commandPackagePlatforms = new Map<string, PlatformName[]>();
    for (const { pluginId, plugin, target, scope } of preparedPlacements) {
      if (target === 'generic' || !plugin.manifest.command?.platforms.includes(target)
        || activationOnlyTargets.some((entry) => entry.pluginId === pluginId && entry.platform === target && entry.scope === scope)) continue;
      const platforms = commandPackagePlatforms.get(pluginId) ?? [];
      if (!platforms.includes(target)) platforms.push(target);
      commandPackagePlatforms.set(pluginId, platforms);
    }
    runtime = { ...runtime, commandPackagePlatforms, retainCommandPackages: command === 'uninstall',
      singleLockedSync: directSingleSelector === undefined ? undefined : true };
    plan.runtime = runtime;
    const prepareGroup = async (currentScope: Scope, groupTargets: typeof targets,
      awaitSharedNativePreparation?: () => Promise<void>, awaitLockedPeerRenderers?: () => Promise<void>) => {
      const inheritedPortableProviderIds = currentScope === 'user' && groupTargets.includes('generic')
        ? [...inheritedScripts].filter((item) => item.target === 'generic').map((item) => item.pluginId) : [];
      const placements = preparedPlacements.filter((item) => item.scope === currentScope && groupTargets.includes(item.target));
      if (!placements.length) return;
      const sourceDemand = currentScope === 'project' ? snapshot.project! : snapshot.user;
      const childPlacements = [
        ...demand.placements.filter((item) => item.scope === currentScope && groupTargets.includes(item.target)),
        ...placements,
      ];
      const userProviders = demand.placements.filter((item) => item.scope === 'user' && groupTargets.includes(item.target)
        && !childPlacements.some((project) => project.scope === 'project' && project.pluginId === item.pluginId && project.target === item.target));
      const childDemand: DemandSnapshot = { ...sourceDemand,
        targetRequirements: childPlacements.map((item) => ({ pluginId: item.pluginId, target: item.target })),
        userProviders: Object.fromEntries(groupTargets.map((target) => [target, userProviders
          .filter((item) => item.target === target).map((item) => item.pluginId)])),
        roots: [...new Map(childPlacements.map((item) => [item.pluginId, { pluginId: item.pluginId, sourceId: item.plugin.sourceId!,
            sourceState: 'ready' as const, blockers: [], plugin: item.plugin }])).values()] };
      const child = await prepareScopedRecovery(command === 'reinstall' ? 'reinstall' : 'sync',
        [...new Set(placements.map((item) => item.pluginId))], { ...options, scope: currentScope, targets: groupTargets, all: false,
          sharedReferenceView, inheritedPortableProviderIds,
          cwd: snapshot.context.projectRoot ?? options.cwd, demandOverride: childDemand,
          exactTargets: placements.map((item) => ({ pluginId: item.pluginId, agent: item.target })),
          nativeActivationOnlyTargets: activationOnlyTargets.filter((item) => item.scope === currentScope
            && placements.some((placement) => placement.pluginId === item.pluginId && placement.target === item.platform)),
          nativePlannedRetirements: command === 'uninstall' && currentScope === 'project'
            ? placements.filter((item) => item.target === 'codex'
              && currentStatus.ownedTargets?.some((owned) => owned.pluginId === item.pluginId && owned.agent === item.target && owned.scope === 'user')
              && !demand.placements.some((provider) => provider.pluginId === item.pluginId && provider.target === item.target && provider.scope === 'user'))
              .map((item) => ({ pluginId: item.pluginId, platform: 'codex' as const, scope: 'user' as const })) : [],
          excludedPluginIds: currentScope === 'project' ? userProviders.map((item) => item.pluginId) : [],
          dependencyScopeOverrides: currentScope === 'project'
            ? userProviders.filter((provider) => provider.target !== 'generic'
              && !placements.some((item) => item.pluginId === provider.pluginId && item.target === provider.target))
              .map((item) => ({ pluginId: item.pluginId, platform: item.target as import('../types.js').PlatformName, scope: 'user' as const })) : [],
        }, batch && groupTargets[0] !== 'generic'
          ? { ...runtime, batchInstallPlatform: groupTargets[0] as import('../types.js').PlatformName,
              awaitSharedNativePreparation, awaitLockedPeerRenderers } : runtime,
        { catalogReadScope, portableGenerations, portableRenderResults, nativeObservationBatch });
      // Track contexts as soon as acquired, including a sibling that finishes after cancellation.
      children.push(child);
      delete child.runtime.awaitSharedNativePreparation;
      delete child.runtime.awaitLockedPeerRenderers;
      // Synthetic roots are only an execution projection, never persisted Intent.
      child.originalIntent = observationEvidence(sourceDemand.intent);
      if (options.existingOnly) {
        const observed = await readScopedRecoveryStatus({ ...options, catalogReadScope, ...initialNativeReads, scope: currentScope,
          cwd: snapshot.context.projectRoot ?? options.cwd, demandOverride: childDemand, targets: groupTargets });
        for (const item of child.receipt.targetResults) {
          if (!observed.existingTargets?.some((existing) => existing.pluginId === item.pluginId && existing.agent === item.agent && existing.scope === currentScope)) {
            item.blockers.push(diagnostic('configApplyRequiresExistingOutput', '输出缺失或不可确认，请先运行 sync。'));
          }
        }
      }
      return child;
    };

    const jobs = snapshot.context.scopes.flatMap((currentScope) =>
      targetGroups.filter((groupTargets) => preparedPlacements.some((item) =>
        item.scope === currentScope && groupTargets.includes(item.target)))
        .map((groupTargets) => ({ currentScope, groupTargets })));
    const nativeJobs = jobs.filter(({ groupTargets }) => !groupTargets.includes('generic'));
    const sharesPlatform = new Set(nativeJobs.map(({ groupTargets }) => groupTargets[0])).size < nativeJobs.length;
    const opaquePreparation = preparedPlacements.some(({ plugin }) =>
      plugin.manifest.scripts?.artifacts?.render || plugin.manifest.command?.mode === 'dynamic');
    if (batch && sharesPlatform && opaquePreparation) {
      // All ordinary evidence is captured before any renderer may invalidate
      // the live windows. The actual shared session still builds User before
      // Project on each host; only its isolated read-only preparation overlaps.
      const barrier = createInstallPhaseBarrier(nativeJobs.length, options.signal);
      const tails = new Map<AgentId, Promise<void>>();
      const turns = new Map(nativeJobs.map((job) => {
        const ticket = barrier.ticket();
        const platform = job.groupTargets[0]!;
        const previous = tails.get(platform);
        let done!: () => void;
        tails.set(platform, new Promise<void>((resolve) => { done = resolve; }));
        return [job, { async wait() {
          await ticket.wait();
          await previous;
          options.signal?.throwIfAborted();
        }, finish() { ticket.arrive(); done(); } }] as const;
      }));
      const results = new Map<typeof jobs[number], RecoveryPlan | undefined>();
      // Each participant must be able to reach the barrier; native process
      // admission remains bounded by the operation runner.
      await mapInstallReads(nativeJobs, async (job) => {
        const turn = turns.get(job)!;
        try { results.set(job, await prepareGroup(job.currentScope, job.groupTargets, turn.wait)); }
        finally { turn.finish(); }
      }, { signal: options.signal, limit: nativeJobs.length });
      for (const job of jobs.filter(({ groupTargets }) => groupTargets.includes('generic'))) {
        results.set(job, await prepareGroup(job.currentScope, job.groupTargets));
      }
      children.splice(0, children.length, ...jobs.flatMap((job) => {
        const child = results.get(job);
        return child ? [child] : [];
      }));
    } else {
      for (const currentScope of snapshot.context.scopes) {
        const scoped = jobs.filter((job) => job.currentScope === currentScope);
        if (batch) {
          const start = children.length;
          // Distinct hosts in one scope can finish their builds at different
          // times. Seal only after all their renderers (including process-tree
          // cleanup) have finished, so the last script cannot invalidate a
          // sibling's just-read seal. No cross-scope or Portable plan opts in.
          const peers = directSingleSelector !== undefined && opaquePreparation && !sharesPlatform
            && scoped.length > 1 && scoped.length === jobs.length && nativeJobs.length === jobs.length
            && scoped.length <= installConcurrencyLimits().reads
            ? createInstallPhaseBarrier(scoped.length, options.signal) : undefined;
          const tickets = peers ? new Map(scoped.map((job) => [job, peers.ticket()])) : undefined;
          const ordered = await mapInstallReads(scoped, async (job) => {
            const ticket = tickets?.get(job);
            try { return await prepareGroup(job.currentScope, job.groupTargets, undefined, ticket?.wait); }
            finally { ticket?.arrive(); }
          }, { signal: options.signal, ...(peers ? { limit: scoped.length } : {}) });
          children.splice(start, children.length - start, ...ordered.filter((child): child is RecoveryPlan => child !== undefined));
        } else for (const job of scoped) await prepareGroup(job.currentScope, job.groupTargets);
      }
    }
    if (hasSelectedScripts && (batch || command === 'reinstall')) {
      const projectPortable = children.find((child) => child.options.scope === 'project' && child.portableGroups.length);
      const consumers = (projectPortable?.portableGroups ?? []).map((group) => ({ pluginId: group.options.selector,
        providers: [...dependencyGraph.providers({ pluginId: group.options.selector, target: 'generic', scope: 'project' })]
          .filter((item) => item.scope === 'user').map((item) => item.pluginId) }));
      const required = [...new Set(consumers.flatMap((item) => item.providers))];
      if (projectPortable && required.length) {
        const userPortable = children.find((child) => child.options.scope === 'user' && child.options.targets?.includes('generic'));
        const reviewed = new Map([...(userPortable?.portableProtectionGroups ?? []), ...(userPortable?.portableGroups ?? [])]
          .map((group) => [group.options.selector, group]));
        const providerContext = userPortable?.context ?? (portableUserContext = await createScopeContext({ ...options, scope: 'user' }));
        // First Project install can reuse a healthy User provider without creating a User execution row.
        await mapInstallReads(required.filter((id) => !reviewed.has(id)), async (selector) => {
          const provider = await preparePortableRecovery({ scope: 'user', context: providerContext, selector, agents: ['generic'],
            cliVersion: options.cliVersion, catalogOperationContext: snapshot.user.catalogOperationContext,
            onScriptExecuted: () => { nativeObservationBatch?.invalidateAll(); catalogReadScope?.invalidateBundleReads(); },
            signal: options.signal }, catalogReadScope, portableGenerations, portableRenderResults);
          delete provider.options.signal;
          delete provider.options.onScriptExecuted;
          reviewed.set(selector, provider);
        }, { signal: options.signal });
        const checks = new Map<string, PortablePreparation[]>();
        for (const consumer of consumers) if (consumer.providers.length) {
          checks.set(consumer.pluginId, consumer.providers.map((id) => reviewed.get(id)!));
        }
        projectPortable.options.portableProviderChecks = checks;
      }
    }
    if (batch) for (const currentScope of snapshot.context.scopes) {
      const scoped = children.filter((child) => child.options.scope === currentScope);
      if (scoped.length < 2) continue;
      const first = scoped[0]!;
      await checkFootprints({ ...first, changes: [],
        nativeGroups: scoped.flatMap((child) => child.nativeGroups),
        portableGroups: scoped.flatMap((child) => child.portableGroups),
        receipt: { ...first.receipt, targetResults: scoped.flatMap((child) => child.receipt.targetResults) },
      });
    }
    const portableCandidates = children.flatMap((child) => child.portableGroups.flatMap((prepared) => prepared.targets
      .filter((target) => target.disposition !== 'remove')
      .map((target) => ({ child, prepared, target }))));
    for (const [index, left] of portableCandidates.entries()) for (const right of portableCandidates.slice(index + 1)) {
      if (left.child.options.scope === right.child.options.scope || left.target.agent !== right.target.agent
        || left.target.skill !== right.target.skill) continue;
      if (left.target.providerPluginId === right.target.providerPluginId
        && left.prepared.logicalIdentity !== '' && left.prepared.logicalIdentity === right.prepared.logicalIdentity
        && left.target.physicalPath !== right.target.physicalPath
        && [left, right].every((item) => item.target.observation === 'absent' || item.target.ownership === 'aw')) continue;
      const conflict = diagnostic('crossScopeSkillCollision', `${left.target.providerPluginId}@${left.child.options.scope} (${left.target.physicalPath}) 与 ${right.target.providerPluginId}@${right.child.options.scope} (${right.target.physicalPath}) 占用同一 Agent Skill 名。`);
      for (const item of [left, right]) {
        item.child.receipt.targetResults.find((target) => target.pluginId === item.prepared.options.selector && target.agent === item.target.agent)?.blockers.push(conflict);
      }
      plan.receipt.blockers.push(conflict);
    }
    // Retire this removal's orphaned dependencies, explicit exits and provider switches.
    const requiredNativeActivation = (item: { pluginId: string; agent: string | null; scope: Scope; backend?: unknown }): boolean => {
      const backend = item.backend as { live?: { components?: Array<{ kind: string; key: string; state: string }> };
        components?: Array<{ kind: string; key: string; state: string }> } | undefined;
      const scopedExtensions = (backend?.live?.components ?? backend?.components ?? []).some((component) =>
        component.kind === 'ownership' && component.key !== 'native'
        && !component.key.startsWith('activation-') && !component.key.startsWith('marketplace-')
        && ['present', 'partial'].includes(component.state));
      if (item.scope !== 'project' || !item.agent || !['codex', 'claude', 'copilot'].includes(item.agent)) return false;
      return demand.placements.some((placement) => {
        if (placement.pluginId !== item.pluginId || placement.target !== item.agent) return false;
        if (item.agent === 'codex' && scopedExtensions) {
          const surface = analyzeCodexSurface(placement.plugin.manifest);
          if (surface.extensionKinds.length > 0 && surface.components.every((component) =>
            !component.scopes.includes('project') || component.scopes.includes('user'))) return false;
        }
        return placement.contributions.some((contribution) => contribution.scope === 'project');
      });
    };
    for (const candidate of portableCandidates) for (const installed of currentStatus.extraObserved) {
      const backend = installed.backend as { skill?: string; logicalIdentity?: string } | undefined;
      if (installed.scope === candidate.child.options.scope || installed.agent !== candidate.target.agent
        || backend?.skill !== candidate.target.skill) continue;
      if (installed.pluginId === candidate.target.providerPluginId && backend.logicalIdentity === candidate.prepared.logicalIdentity) continue;
      const conflict = diagnostic('crossScopeSkillCollision', `${candidate.target.providerPluginId}@${candidate.child.options.scope} 与 ${installed.pluginId}@${installed.scope} 的 Skill ${candidate.target.skill} 来源不兼容。`);
      candidate.child.receipt.targetResults.find((target) => target.pluginId === candidate.prepared.options.selector && target.agent === candidate.target.agent)?.blockers.push(conflict);
      plan.receipt.blockers.push(conflict);
    }
    const retire = currentStatus.extraObserved.filter((item) => item.agent !== null && !requiredNativeActivation(item) && (
      options.retireUnselectedTargets && (!snapshot.preferences!.targets.includes(item.agent)
        || snapshot.preferences!.exclusions.some((entry) => entry.plugin === item.pluginId && entry.target === item.agent))
      || command === 'uninstall' && explicitlyRemoves(item)
      || selected.some((placement) => canReuseProviderAcrossScopes(placement.target)
        && placement.pluginId === item.pluginId && placement.target === item.agent && placement.scope !== item.scope
        && (item.delivery?.kind !== 'agent-skills' || (item.backend as { logicalIdentity?: string } | undefined)?.logicalIdentity === placement.plugin.catalogLogicalIdentity))
    ));
    if (scope === 'project') for (const provider of currentStatus.projectSkillProviders ?? []) {
      if (provider.target === 'generic' || provider.projectCopy !== 'owned' || !selected.some((placement) => placement.pluginId === provider.pluginId
        && placement.target === provider.target && placement.scope === 'user'
        && selectedContributions.get(placement)?.some((entry) => entry.scope === 'project'))) continue;
      const position = { pluginId: provider.pluginId, agent: provider.target, scope: 'project' as const };
      if (ownsOutput(position)) {
        joint.providerRetirements.add(targetKey(position));
        retire.push({ ...position, delivery: { kind: 'native', platform: provider.target }, observation: 'verified' });
      }
    }
    for (const item of currentStatus.observedTargets ?? []) {
      if (ownsOutput(item) && !requiredNativeActivation(item) && selected.some((placement) => (canReuseProviderAcrossScopes(placement.target)
        || command === 'uninstall' && item.scope === scope && previousUserProvided(placement.pluginId, placement.target))
        && placement.pluginId === item.pluginId
        && placement.target === item.agent && placement.scope !== item.scope)
        && !demand.placements.some((placement) => placement.pluginId === item.pluginId
          && placement.target === item.agent && placement.scope === item.scope)) {
        retire.push(item);
        if (item.agent && !canReuseProviderAcrossScopes(item.agent)) joint.providerRetirements.add(targetKey(item));
      }
    }
    // A removed declaration is still present in the observed snapshot, so include its exact old outputs.
    if (command === 'uninstall') for (const item of [
      ...(currentStatus.observedTargets ?? []), ...currentStatus.extraObserved,
    ]) {
      const automatic = automaticRetirements.some((candidate) => candidate.pluginId === item.pluginId
        && candidate.target === item.agent && candidate.scope === item.scope);
      if (!automatic && !explicitlyRemoves(item)
        || !ownsOutput(item) || !targets.includes(item.agent!)
        || !options.force && requiredNativeActivation(item)
        || !options.force && demand.placements.some((placement) => placement.pluginId === item.pluginId
          && placement.target === item.agent && placement.scope === item.scope)) continue;
      retire.push(item);
    }
    const deploymentBlocked = children.some((child) => child.blockExecution
      || child.receipt.targetResults.some((item) => item.blockers.length));
    if (!plan.blockExecution && !deploymentBlocked) {
      const cleanups: RecoveryPlan[] = [];
      const pendingRetirements = [...new Map(retire.map((entry) => [`${entry.pluginId}\0${entry.agent}\0${entry.scope}`, entry])).values()];
      const orderedRetirements: typeof pendingRetirements = [];
      while (pendingRetirements.length) {
        const ready = pendingRetirements.findIndex((candidate) => !pendingRetirements.some((consumer) =>
          consumer !== candidate && consumer.agent === candidate.agent
          && dependencies(consumer.pluginId)?.includes(candidate.pluginId)));
        if (ready < 0) throw new Error('dependencyGraphInvalid');
        orderedRetirements.push(...pendingRetirements.splice(ready, 1));
      }
      for (const item of orderedRetirements) {
        if (!item.agent) continue;
        dependencies(item.pluginId);
        const cleanupDemand = item.scope === 'project' ? { ...snapshot.project!,
          userProviders: Object.fromEntries((snapshot.preferences?.targets ?? []).map((target) => [target,
            demand.placements.filter((placement) => placement.scope === 'user' && placement.target === target)
              .map((placement) => placement.pluginId)])),
        } : snapshot.user;
        const automatic = automaticRetirements.some((candidate) => candidate.pluginId === item.pluginId
          && candidate.target === item.agent && candidate.scope === item.scope);
        // The scoped child must remain cleanup: its declaration and dependency ordering
        // are owned by the joint remove. Only its exact, current Active native target
        // may use normal removal rather than outputs-only package preservation.
        const activePlugin = original.plugins.find((plugin) => plugin.pluginId === item.pluginId);
        const ordinaryNativeRemoval = command === 'uninstall' && item.agent !== 'generic'
          && hasSharedUserPackage(item.agent) && targets.includes(item.agent) && ownsOutput(item)
          && (explicitlyRemoves(item) || automatic) && !joint.providerRetirements.has(targetKey({ ...item, agent: item.agent }))
          && activePlugin && original.catalogOperationContext
          ? { target: { pluginId: item.pluginId, platform: item.agent, scope: item.scope },
              catalog: selectCatalogOperationContext(original.catalogOperationContext, [activePlugin.sourceId!]) }
          : undefined;
        const cleanup = await prepareScopedRecovery('cleanup', [item.pluginId], { ...options,
          ordinaryNativeRemoval, sharedReferenceView,
          scope: item.scope, cwd: snapshot.context.projectRoot ?? options.cwd, targets: [item.agent], all: false,
          // Ordinary remove's force bypasses dependencies, never ownership checks.
          force: false, exactTargets: undefined, demandOverride: cleanupDemand }, runtime, { catalogReadScope, nativeObservationBatch });
        if (automatic) {
          for (const target of cleanup.receipt.targetResults) {
            target.relation = 'dependency';
            target.requiredBy = previousDemand.placements.find((candidate) => candidate.pluginId === item.pluginId
              && candidate.target === item.agent && candidate.scope === item.scope)?.contributions.map((entry) => entry.root) ?? [];
          }
        }
        cleanups.push(cleanup);
      }
      children.unshift(...cleanups);
    }
    if ((batch || command === 'reinstall' && options.exactTargets) && !children.some((child) => child.command === 'cleanup')) {
      const order = new Map<string, number>();
      if (options.exactTargets) {
        // The caller ordered exact pairs. Insert their actual providers once, before the consuming pair.
        for (const exact of options.exactTargets) {
          for (const item of selected.filter((placement) => selectedContributions.get(placement)?.some((contribution) =>
            matchesExactContribution(placement, contribution, exact, reaches)))) {
            const key = targetKey({ pluginId: item.pluginId, agent: item.target, scope: item.scope });
            if (!order.has(key)) order.set(key, order.size);
          }
          const key = targetKey({ ...exact, scope: exact.scope ?? scope });
          if (!order.has(key)) order.set(key, order.size);
        }
      } else {
        // Ordinary batches list each scope's Native roots across clients, then Portable roots.
        const deliveries: AgentId[][] = [nativeTargets, targets.filter((agent) => agent === 'generic')];
        for (const scope of snapshot.context.scopes) for (const agents of deliveries) {
          const roots = new Set(selected.filter((item) => item.scope === scope && agents.includes(item.target)).map((item) => item.pluginId));
          for (const root of unplacedRoots) if (root.scope === scope && agents.includes(root.target)
            && (root.state === 'blocked' || root.state === 'unknown')) roots.add(root.pluginId);
          for (const pluginId of roots) for (const agent of agents) order.set(targetKey({ pluginId, agent, scope }), order.size);
        }
      }
      joint.targetOrder = order;
    }
    // Each native group already sealed its targets. Rebuild only when a later group
    // can change its marketplace descriptor, script authorization or command-package review.
    const nativeGroups = children.flatMap((child) => child.nativeGroups.map((group) => ({ child, group })));
    const platforms = [...new Set(nativeGroups.map(({ group }) => group.platform))];
    const retained = (child: RecoveryPlan) => child.nativeGroups.flatMap(({ preview }) =>
      preview.operationPlan?.actions.filter((action) => action.kind === 'retainManagedCommandPackage').map((action) => action.pluginId) ?? []);
    const refresh = async (platform: typeof platforms[number]) => {
      const peers = nativeGroups.filter(({ group }) => group.platform === platform);
      for (const { child, group } of peers) {
        const crossScope = children.filter((sibling) => sibling.options.scope !== child.options.scope);
        const scripts = group.preview.operationPlan?.actions.filter((action) => action.kind === 'runPreApply') ?? [];
        const script = crossScope.some((sibling) => sibling.preApplyAuthorization?.some((authorization) =>
          scripts.some((action) => action.pluginId === authorization.pluginId && action.platform === authorization.platform)));
        const deployments = group.preview.operationPlan?.deploymentPlans;
        const sharedPackage = crossScope.some((sibling) => retained(sibling).some((id) => group.pluginIds.includes(id))
          || retained(child).some((id) => sibling.receipt.requestedRoots.includes(id))
          || sibling.nativeGroups.some((peer) => peer.preview.operationPlan?.deploymentPlans?.some((other) =>
            deployments?.some((current) => current.binding.physicalKey === other.binding.physicalKey
              && (current.evidence.retainPackage || other.evidence.retainPackage)))));
        const sealedEnsure = deployments?.length && deployments.every((deployment) => deployment.operation === 'ensure')
          && !child.blockExecution && child.receipt.targetResults.every((target) => target.blockers.length === 0);
        const sharedMarketplace = (platform === 'both' || SHARED_MARKETPLACE_PLATFORMS.has(platform))
          && (peers.length > 1 || !sealedEnsure);
        const sharedPermissions = isPermissionHost(platform) && peers.length > 1;
        if (script || sharedPackage || sharedMarketplace || sharedPermissions
          || group.preview.operationPlan && nativeObservationBatch
            && group.preview.nativePreviewEpoch !== nativeObservationBatch.writeEpoch) {
          await refreshRecoveryNativePreviews(child, catalogReadScope, options.signal, [group], nativeObservationBatch, true);
        }
      }
    };
    if (batch) await mapInstallReads(platforms, refresh, { signal: options.signal });
    else for (const platform of platforms) await refresh(platform);
    const preparedNativeTargets = children.flatMap((child) => child.receipt.targetResults)
      .filter((target) => target.delivery?.kind === 'native');
    const failedProviders = new Map(preparedNativeTargets.filter((target) => target.blockers.length > 0)
      .map((target) => [targetKey(target), target]));
    if (failedProviders.size) for (const target of preparedNativeTargets) {
      for (const dependency of dependencyGraph.providers({ pluginId: target.pluginId, target: target.agent, scope: target.scope })) {
        const provider = failedProviders.get(targetKey({ ...dependency, agent: dependency.target }));
        if (!provider) continue;
        for (const blocker of provider.blockers) if (!target.blockers.some((entry) =>
          entry.code === blocker.code && entry.pluginId === provider.pluginId)) {
          target.blockers.push({ ...blocker, pluginId: provider.pluginId });
        }
      }
    }
    if ((batch || command === 'reinstall') && !options.existingOnly) {
      const eligible = children.filter((child) => child.command !== 'cleanup').flatMap((child) =>
        child.receipt.targetResults.filter((target) => target.agent === 'generic' && target.delivery?.kind === 'agent-skills'
          && !target.blockers.length));
      const eligiblePositions = new Set(eligible.map(targetKey));
      const candidates = [...new Map(preparedPlacements.filter((item) => item.target === 'generic'
        && !item.plugin.manifest.command && eligiblePositions.has(targetKey({ ...item, agent: item.target })))
        .map((item) => [item.pluginId, item.plugin])).entries()];
      const reviewCwd = snapshot.context.projectRoot ?? context.executionCwd;
      const prepared = await mapInstallReads(candidates, async ([pluginId, plugin]) => {
        try { return await preparePortableCommandWithdrawal(plugin, reviewCwd, context.env); }
        catch (error) {
          if (recoveryInterruptionCode(error, options.signal)) throw error;
          for (const target of eligible.filter((item) => item.pluginId === pluginId)) {
            target.blockers.push(diagnostic(errorCode(error, 'commandPackagePreparationFailed')));
          }
        }
      }, { signal: options.signal });
      plan.portableCommandWithdrawals = prepared.filter((entry) => entry !== undefined);
    }
    finalizePreparedPlatformRebuildSession(runtime.preparedArtifactRenderResults!);
    plan.sourceRefreshes = [...new Map(children.flatMap((child) => child.sourceRefreshes).map((item) => [item.sourceId, item])).values()];
    plan.sourceRefreshFailures = [...new Map(children.flatMap((child) => child.sourceRefreshFailures).map((item) => [item.sourceId, item])).values()];
    plan.changes.push(...children.flatMap((child) => child.changes));
    plan.warnings.push(...children.flatMap((child) => child.warnings));
    plan.plannedImpact.outputs = children.some((child) => child.plannedImpact.outputs);
    plan.receipt = mergeReceipts(plan, children.map((child) => child.receipt));
    if (isInstallConfigBlocked(plan.receipt)) {
      // Do not commit proposed requirements (or activate a first-install source)
      // when no selected deployment can proceed until configuration is repaired.
      plan.blockExecution = true;
      plan.plannedImpact.declaration = false;
      plan.plannedImpact.outputs = false;
      plan.changes = [];
    }
    if (retriesFromRequestedRoots(plan.receipt) && plan.receipt.remainingTargets.length) useDeclaredRetryRoots(plan.receipt);
    return plan;
  } catch (error) { await context.dispose(); throw error; }
}

export async function executeJointRecovery(plan: RecoveryPlan,
  execution: { yes?: boolean; runtime?: RebuildCommandRuntime }): Promise<RecoveryReceipt> {
  const joint = plan.joint!;
  const performanceRuntime = { ...plan.runtime, ...execution.runtime };
  const reviewedToken = plan.runtime.awHomeMutationToken;
  const expired = reviewedToken !== undefined && !isActiveAwHomeMutationToken(reviewedToken);
  const tokenForExecution = execution.runtime?.awHomeMutationToken ?? (expired ? undefined : reviewedToken);
  if (expired) {
    performanceRuntime.preparedArtifactRenderResults = undefined;
  }
  const override = execution.runtime?.nativeCliRunner;
  const sameNativeRunner = !override || override === joint.originalNativeRunner || override === plan.runtime.nativeCliRunner;
  if (isInstallBatch(plan.command)) {
    if (sameNativeRunner) {
      performanceRuntime.nativeCliRunner = plan.runtime.nativeCliRunner;
    } else {
      performanceRuntime.nativeCliRunner = limitInstallNativeRunner(override);
    }
  }
  let lockedPlan: RecoveryPlan | undefined;
  let completedReceipt: RecoveryReceipt | undefined;
  let lockWaitStartedAt: number | undefined;
  try {
    if (plan.portableCommandWithdrawals?.length && (execution.yes ?? plan.options.yes) !== true) {
      return blockedBeforeDeployment(plan, diagnostic('confirmationRequired'));
    }
    if (plan.sourceRefreshes.length) {
      plan.receipt.blockers.push(diagnostic('sourceRefreshConfirmationRequired'));
      const receipt = mergeReceipts(plan, joint.children.map((child) => child.receipt));
      if (retriesFromRequestedRoots(receipt)) useDeclaredRetryRoots(receipt);
      return receipt;
    }
    lockWaitStartedAt = performance.now();
    await recordRecoveryPerformanceStage(performanceRuntime, 'recovery.lock.wait', 'start', lockWaitStartedAt);
    return await withAwHomeMutationLock({ env: plan.options.env, tracksWrites: true, signal: performanceRuntime.signal, token: tokenForExecution,
      onContention: (status) => {
        if (performanceRuntime.directCli && performanceRuntime.reporter) reportCliPhase(performanceRuntime.reporter, 'wait-lock', status);
      },
      action: async (token) => {
        const acquiredAt = lockWaitStartedAt!;
        lockWaitStartedAt = undefined;
        await recordRecoveryPerformanceStage(performanceRuntime, 'recovery.lock.wait', 'success', acquiredAt);
        let preparation: Awaited<ReturnType<typeof readJointPreparation>>;
        try {
          preparation = await measureRecoveryPerformanceStage(performanceRuntime, 'recovery.locked.demand', () =>
            readJointPreparation({ ...joint.originalOptions, signal: performanceRuntime.signal }, true));
        } catch (error) {
          // A control-file failure during rebind is a known pre-write stop, not
          // an uncertain execution failure. Keep the original reviewed targets.
          if (!(error instanceof CatalogGenerationError)) throw error;
          return blockedBeforeDeployment(plan, catalogRecheckDiagnostic(error, performanceRuntime.signal));
        }
        const actual = preparation.snapshot;
        const currentIntent = (plan.options.scope === 'project' ? actual.project! : actual.user).intent;
        plan.receipt.intent = intentReceipt(currentIntent);
        if (currentIntent.state !== 'valid' && currentIntent.state !== 'absent') {
          plan.receipt.blockers.push(describeStrongStateProblem({ kind: 'intent', scope: plan.options.scope,
            state: currentIntent.state, filePath: await resolveIntentPath(plan.options) }));
        }
        if (snapshotEvidence(actual) !== joint.evidence) return blockedBeforeDeployment(plan);
        if (plan.blockExecution) return plan.receipt;
        // Recheck all backend candidates before any strong-state or output write.
        // A prospective declaration/policy can depend on a live provider that
        // needed no staged target. Re-derive placement before committing such
        // strong state; the private handle alone cannot prove that provider.
        let prepared = !joint.declaration && !joint.originalOptions.preferences
          && sameNativeRunner && performanceRuntime.signal === plan.runtime.signal
          ? LockedPreparedExecution.consume(plan, token, describeRecoveryPlan) : undefined;
        // Keep validated renderer output, while giving locked target drivers, staging
        // and marketplace generations a separate owner from the unlocked Review.
        const lockedResults = prepared ? plan.runtime.preparedArtifactRenderResults!
          : handoffReviewedArtifactRenderResults(performanceRuntime.preparedArtifactRenderResults, performanceRuntime.signal);
        const checked = prepared ? plan : await measureRecoveryPerformanceStage(performanceRuntime, 'recovery.locked.recheck', () =>
          prepareJointRecovery(plan.command, joint.selectors, preparation.options,
            { ...performanceRuntime, awHomeMutationToken: token, prepareLockedExecution: true,
              preparedArtifactRenderResults: lockedResults, platformRebuildSession: undefined, packagePreparationCache: undefined },
            preparation)).catch(async (error) => { await disposePreparedPlatformRebuildSession(lockedResults); throw error; });
        if (checked !== plan) {
          const disposeContext = checked.context.dispose;
          checked.context.dispose = async () => {
            try { await disposeContext(); } finally { await disposePreparedPlatformRebuildSession(lockedResults); }
          };
        }
        prepared ??= LockedPreparedExecution.consume(checked, token, describeRecoveryPlan);
        const stable = !checked.blockExecution && JSON.stringify(describeRecoveryPlan(plan)) === JSON.stringify(describeRecoveryPlan(checked));
        lockedPlan = checked;
        const parallel = isInstallBatch(plan.command) && !joint.pendingUserSkills.length && !joint.children.some((child) => child.command === 'cleanup');
        const children = parallel ? checked.joint!.children : joint.children;
        if (!stable) return blockedBeforeDeployment(plan);
        performanceRuntime.signal?.throwIfAborted();
        if (joint.originalOptions.preferences) {
          const saved = await writePreferences({ ...plan.options, scope: 'user', token }, joint.originalOptions.preferences);
          plan.receipt.preferencesChanged = saved.changed;
          const committed = await observePreferences({ ...plan.options, scope: 'user' });
          plan.receipt.selection.preferences = committed.state;
          if (committed.state !== 'valid') {
            return blockedBeforeDeployment(plan, diagnostic(committed.state === 'invalid'
              ? 'deploymentPreferencesInvalid' : 'deploymentPreferencesUnavailable'), 'preferences');
          }
          if (JSON.stringify(committed.value) !== JSON.stringify(saved.value)) {
            return blockedBeforeDeployment(plan, diagnostic('operationReviewStale'), 'preferences');
          }
          for (const child of children) {
            child.demand.preferences = committed;
            if (child.options.demandOverride) child.options.demandOverride.preferences = committed;
            child.preferencesEvidence = observationEvidence(committed);
          }
        }
        if (joint.declaration) {
          const saved = await writeIntent({ ...plan.options, scope: joint.declaration.scope, token }, joint.declaration.value);
          plan.receipt.declarationChanged = saved.changed;
          const committed = await observeIntent({ ...plan.options, scope: joint.declaration.scope });
          plan.receipt.intent = intentReceipt(committed);
          if (committed.state !== 'valid') {
            return blockedBeforeDeployment(plan, committed.state === 'absent'
              ? diagnostic('pluginIntentStateUnavailable', '保存后未找到插件声明，未执行输出变更。')
              : describeStrongStateProblem({ kind: 'intent', scope: joint.declaration.scope,
                state: committed.state, filePath: await resolveIntentPath({ ...plan.options, scope: joint.declaration.scope }) }), 'intent');
          }
          if (calculateIntentDigest(committed.value) !== calculateIntentDigest(saved.value)) {
            return blockedBeforeDeployment(plan, diagnostic('operationReviewStale'), 'intent');
          }
        }
        const results: RecoveryReceipt[] = joint.children.filter((child) => child.blockExecution
          && child.receipt.requestedTargets.length === 0).map((child) => child.receipt);
        const failedProviders = new Set<string>();
        const failedPackages = new Set<string>();
        const failedNodes = new Set<string>();
        const packageResults: NonNullable<RecoveryReceipt['commandResults']> = [];
        const runtime: RebuildCommandRuntime = { ...performanceRuntime, awHomeMutationToken: token,
          nativeObservationBatch: prepared?.batch, preparedArtifactRenderResults: lockedResults,
          catalogReadScope: preparation.catalogReadScope,
          platformRebuildSession: checked.runtime.platformRebuildSession, packagePreparationCache: checked.runtime.packagePreparationCache,
          commandPackagePlatforms: checked.runtime.commandPackagePlatforms,
          retainCommandPackages: checked.runtime.retainCommandPackages };
        runtime.preApplyExecutionCache ??= new Map();
        runtime.managedCommandProducerCache ??= new Map();
        const executionEpoch = runtime.nativeObservationBatch?.writeEpoch;
        let interrupted: unknown;
        if (parallel) {
          const installed = await executeJointInstall({ children, demand: checked.joint!.demand, runtime, token,
            yes: execution.yes ?? plan.options.yes, existingOnly: joint.originalOptions.existingOnly });
          interrupted = installed.interruption;
          results.push(...installed.receipts);
          packageResults.push(...installed.commands);
          plan.receipt.blockers.push(...installed.blockers);
        } else {
        try {
        const packages = runtime.configApplyPackages;
        const dependencyGraph = indexJointDependencies(joint.demand);
        const readCurrentProviders = (plugins: string[], targets: AgentId[]) => {
          const { cwd, env, cliVersion } = joint.originalOptions;
          return readRecoveryStatus({ cwd, env, cliVersion, context: joint.snapshot.context.context,
            expectedProjectRoot: joint.snapshot.context.projectRoot, plugins: [...new Set(plugins)], targets: [...new Set(targets)],
            nativeCliRunner: runtime.nativeCliRunner, signal: runtime.signal,
            catalogReadScope: new CatalogPreparationReadScope({ env, signal: runtime.signal }) });
        };
        const portableProgress: CheckedPortableProgress = { completed: [], failed: [] };
        const failedCleanups: Array<{ pluginId: string; agent: import('../intent/deployment-preferences.js').AgentId; scope: Scope }> = [];
        const executeChild = async (child: RecoveryPlan, pluginIds: string | string[], agent: import('../intent/deployment-preferences.js').AgentId): Promise<RecoveryReceipt> => {
          runtime.signal?.throwIfAborted();
          const childRuntime = { ...runtime, batchInstallPlatform: child.runtime.batchInstallPlatform };
          const currentIntent = await observeIntent(child.options);
          if (!joint.originalOptions.existingOnly) child.demand.intent = currentIntent;
          const catalogReadScope = new CatalogPreparationReadScope({ env: child.context.env, signal: runtime.signal });
          const reviewedCatalog = child.demand.catalogOperationContext;
          let currentCatalog = reviewedCatalog;
          if (child.command !== 'cleanup' && reviewedCatalog) {
            const selected = (pluginId: string) => typeof pluginIds === 'string' ? pluginId === pluginIds : pluginIds.includes(pluginId);
            const stopChild = (blocker: RecoveryDiagnostic) => {
              const result = blockScopedRecoveryBeforeExecution(structuredClone({ ...child.receipt,
                requestedRoots: child.receipt.requestedRoots.filter(selected),
                targetResults: child.receipt.targetResults.filter((target) => selected(target.pluginId)
                  && (agent !== 'generic' || target.agent === agent)),
              }), blocker);
              results.push(result);
              return result;
            };
            // A logical generation digest does not bind requestedRef or resolvedCommit.
            // Never replace the Review with fresh objects unless the full binding matches.
            try {
              const rebound = await catalogReadScope.rebind(reviewedCatalog);
              if (!catalogOperationBindingsMatch(reviewedCatalog, rebound)) {
                const unavailable = rebound.catalog.sources.find((source) => source.error
                  && reviewedCatalog.catalog.sources.some((reviewed) => reviewed.sourceId === source.sourceId && reviewed.resolution));
                return stopChild(unavailable
                  ? catalogRecheckDiagnostic(unavailable.error, runtime.signal, unavailable.sourceId)
                  : diagnostic('operationReviewStale'));
              }
              currentCatalog = rebound;
            } catch (error) {
              return stopChild(catalogRecheckDiagnostic(error, runtime.signal));
            }
          }
          const fresh = await measureRecoveryPerformanceStage(runtime, 'recovery.child.plan', () =>
            prepareScopedRecovery(child.command, typeof pluginIds === 'string' ? [pluginIds] : pluginIds, {
              ...child.options, signal: runtime.signal,
              ...(child.command !== 'cleanup' ? {
                catalogOperationContext: currentCatalog,
                ...(child.options.demandOverride ? { demandOverride: { ...child.options.demandOverride, catalogOperationContext: currentCatalog } } : {}),
              } : {}), targets: agent !== 'generic' ? child.options.targets : [agent], all: false,
              exactTargets: child.options.exactTargets?.filter((target) => (typeof pluginIds === 'string' ? [pluginIds] : pluginIds).includes(target.pluginId)),
            }, childRuntime, { catalogReadScope }));
          fresh.originalIntent = observationEvidence(currentIntent);
          for (const target of fresh.receipt.targetResults) {
            const reviewed = child.receipt.targetResults.find((entry) => entry.pluginId === target.pluginId && entry.agent === target.agent);
            if (reviewed?.relation === 'dependency') {
              target.relation = 'dependency'; target.requiredBy = [...reviewed.requiredBy];
            }
            // Native/provider observations are refreshed after preceding nodes.
            // Keep only joint constraints and an already failed script gate.
            target.blockers.push(...(reviewed?.blockers ?? []).filter((error) => reviewed?.execution === 'failed'
              || ['configApplyRequiresExistingOutput', 'crossScopeSkillCollision', 'targetPlacementConflict',
                'preApplyAuthorizationRequired', 'nativeToolAuthorizationRequired', 'providerSwitchPreApplyFailed', 'providerSwitchVerificationFailed', 'dependencyStillRequired'].includes(error.code)));
            if (reviewed?.execution === 'failed') {
              target.execution = 'failed';
              if (reviewed.backend) target.backend = reviewed.backend;
            }
            if (child.command !== 'cleanup' && failedCleanups.some((failed) =>
              failed.agent === target.agent && (failed.pluginId === target.pluginId || joint.demand.roots.some((root) =>
                root.pluginId === target.pluginId && root.target === target.agent && root.dependencies.includes(failed.pluginId))))) {
              target.blockers.push(diagnostic('providerSwitchCleanupFailed'));
            }
            const dependencies = [...dependencyGraph.providers({ pluginId: target.pluginId, target: target.agent, scope: target.scope })];
            if (failedPackages.has(`${target.pluginId}\0${target.scope}`) || failedPackages.has(`${target.pluginId}\0user`)
              || dependencies.some((item) => failedPackages.has(`${item.pluginId}\0${item.scope}`))) {
              target.blockers.push(diagnostic('commandPackageProviderNotSatisfied'));
            }
            const failedDependency = dependencies.find((placement) => failedProviders.has(`${placement.pluginId}\0${placement.target}\0${placement.scope}`));
            if (failedDependency) {
              target.blockers.push({ code: target.scope === 'project' && failedDependency.scope === 'user'
                ? 'userProviderNotSatisfied' : 'dependencyApplyFailed',
                pluginId: failedDependency.pluginId,
                message: `依赖提供者 ${failedDependency.pluginId}（${failedDependency.target}/${failedDependency.scope}）未完成。` });
            }
          }
          if (child.command !== 'cleanup' && child.options.scope === 'project') {
            const required = joint.pendingUserSkills.filter((item) => fresh.receipt.targetResults.some((target) =>
              target.agent === item.target && dependencyGraph.reaches(target.pluginId, item.pluginId)));
            if (required.length) {
              const verified = await readCurrentProviders(required.map((item) => item.pluginId), required.map((item) => item.target));
              for (const provider of required) {
                if (verified.projectSkillProviders?.some((item) => item.pluginId === provider.pluginId && item.target === provider.target
                  && item.sourceIdentity === provider.sourceIdentity && !item.userAbsent && !item.userNeedsRepair && item.projectCopy !== 'blocked')) continue;
                for (const target of fresh.receipt.targetResults.filter((item) => item.agent === provider.target
                  && dependencyGraph.reaches(item.pluginId, provider.pluginId))) target.blockers.push(diagnostic('userProviderNotSatisfied'));
              }
            }
          }
          const result = await measureRecoveryPerformanceStage(runtime, 'recovery.child.execute', () =>
            executeScopedRecovery(fresh, { ...execution, runtime: childRuntime,
              ...(plan.command !== 'uninstall' && child.command !== 'cleanup' ? { portableProgress } : {}) }));
          if (joint.originalOptions.existingOnly) for (const target of result.targetResults) {
            if (!target.blockers.some((error) => error.code === 'dependencyInstallFailed')) continue;
            target.blockers = target.blockers.map((error) => error.code === 'dependencyInstallFailed'
              ? { ...error, code: 'dependencyApplyFailed', message: '依赖提供者未完成。请检查其执行结果。' }
              : error);
            if (target.execution === 'failed') target.execution = 'not-run';
          }
          results.push(result);
          return result;
        };
        // Provider changes can remove a working output. Complete the replacement's
        // authorization and scripts first, sharing the normal execution cache.
        const cleanups = joint.children.filter((child) => child.command === 'cleanup');
        const deferred = cleanups.filter((child) => child.receipt.requestedTargets.some((target) => joint.providerRetirements.has(targetKey(target))));
        const cleanupChildren = cleanups.filter((child) => !deferred.includes(child));
        const replacementFailures = new Set<string>();
        for (const child of joint.children.filter((child) => child.command !== 'cleanup')) {
          for (const target of child.receipt.targetResults) {
            if (replacementFailures.has(`${target.pluginId}\0${target.agent}`)) {
              target.blockers.push(diagnostic('dependencyApplyFailed'));
              continue;
            }
            if (child.options.nativeActivationOnlyTargets?.some((item) => item.pluginId === target.pluginId
              && item.platform === target.agent && item.scope === target.scope)) continue;
            if (!cleanupChildren.some((cleanup) => cleanup.receipt.requestedTargets.some((old) => old.pluginId === target.pluginId))) continue;
            const failure = target.blockers[0]?.code ?? await executeRecoveryPreApply({ ...child,
              options: { ...child.options, yes: execution.yes ?? plan.options.yes },
            }, target.pluginId, target.agent, runtime);
            if (!failure) continue;
            target.blockers.push(diagnostic(failure));
            if (failure !== 'preApplyAuthorizationRequired' && failure !== 'nativeToolAuthorizationRequired') target.execution = 'failed';
            replacementFailures.add(`${target.pluginId}\0${target.agent}`);
            failedProviders.add(`${target.pluginId}\0${target.agent}\0${target.scope}`);
            failedNodes.add(`${target.pluginId}\0${target.scope}`);
          }
        }
        // Target exits can replace one Agent with another. Preserve the reviewed
        // old output when its corresponding replacement cannot run.
        const clean = async (child: RecoveryPlan, verified = true, onSuccess?: (receipt: RecoveryReceipt) => void) => {
          for (const target of child.receipt.requestedTargets) {
            if (!verified) child.receipt.targetResults.find((entry) => entry.pluginId === target.pluginId && entry.agent === target.agent)!
              .blockers.push(diagnostic('providerSwitchVerificationFailed', '替代位置尚未确认就绪，保留原输出。'));
            if ((plan.command === 'uninstall' || deferred.includes(child)) && failedCleanups.some((failed) => {
              if (failed.agent !== target.agent) return false;
              const required = joint.removalDependencies.get(failed.pluginId);
              return required?.includes(target.pluginId) || required === null
                && parsePluginId(failed.pluginId).sourceId === parsePluginId(target.pluginId).sourceId;
            })) {
              child.receipt.targetResults.find((entry) => entry.pluginId === target.pluginId && entry.agent === target.agent)!
                .blockers.push(diagnostic('dependencyStillRequired', '依赖者未完成删除，保留其依赖输出。'));
            }
            if ([...replacementFailures].some((failed) => failed.startsWith(`${target.pluginId}\0`)
              && (failed === `${target.pluginId}\0${target.agent}`
                || !joint.children.some((replacement) => replacement.command !== 'cleanup'
                  && replacement.receipt.requestedTargets.some((entry) => entry.pluginId === target.pluginId && entry.agent === target.agent))))) {
              child.receipt.targetResults.find((entry) => entry.pluginId === target.pluginId && entry.agent === target.agent)!
                .blockers.push(diagnostic('providerSwitchPreApplyFailed'));
            }
            const result = await executeChild(child, target.pluginId, target.agent);
            if (!result.ok) failedCleanups.push(...result.requestedTargets);
            else onSuccess?.(result);
          }
        };
        for (const child of cleanupChildren) await clean(child);
        const retireVerified = async (oldScope: Scope) => {
          const retiring = deferred.filter((child) => child.options.scope === oldScope);
          if (!retiring.length) return;
          const old = retiring.flatMap((child) => child.receipt.requestedTargets);
          const verified = await readCurrentProviders(old.map((item) => item.pluginId), old.map((item) => item.agent));
          for (const child of retiring) {
            const target = child.receipt.requestedTargets[0]!;
            const replacement = { ...target, scope: oldScope === 'user' ? 'project' as const : 'user' as const };
            const reviewedSource = joint.demand.placements.find((item) => item.pluginId === replacement.pluginId
              && item.scope === replacement.scope && item.target === replacement.agent)?.plugin.sourceIdentity;
            const confirmed = reviewedSource && !failedProviders.has(targetKey(replacement)) && (oldScope === 'project'
              ? verified.projectSkillProviders?.some((item) => item.pluginId === target.pluginId && item.target === target.agent
                && item.sourceIdentity === reviewedSource && !item.userAbsent && !item.userNeedsRepair && item.projectCopy === 'owned')
              : verified.observedTargets?.some((item) => targetKey(item) === targetKey(replacement)
                && item.observation === 'verified' && item.content === 'satisfied' && !item.blockers.length)
                && verified.existingTargets?.some((item) => targetKey(item) === targetKey(replacement)
                  && item.nativePackage?.sourceIdentity === reviewedSource && item.nativePackage.skillsReady));
            await clean(child, Boolean(confirmed), (receipt) => {
              const projectRoot = joint.snapshot.context.projectRoot;
              if (!confirmed || !projectRoot || oldScope !== 'project' || target.agent !== 'grok' || !runtime.preparedArtifactRenderResults) return;
              const project = verified.extraObserved.find((item) => item.pluginId === target.pluginId && item.agent === 'grok' && item.scope === 'project')
                ?.deploymentObservations?.find(({ after }) => after.nativeIdentity?.route === 'grok-directory')?.after;
              const user = verified.observedTargets?.find((item) => targetKey(item) === targetKey(replacement))
                ?.deploymentObservations?.find(({ after }) => after.nativeIdentity?.route === 'grok-cli')?.after;
              const backend = receipt.targetResults.find((item) => targetKey(item) === targetKey(target))?.backend as RebuildReceiptJson | undefined;
              const removed = backend?.command === 'cleanup' && backend.ok ? backend.targetResults.find(({ target: item }) =>
                item.pluginId === target.pluginId && item.platform === 'grok' && item.scope === 'project')?.removed : undefined;
              const reviewedRemoval = child.nativeGroups.some(({ preview }) => preview.operationPlan?.actions.some((action) =>
                action.kind === 'removeOwnedArtifact' && action.pluginId === target.pluginId && action.platform === 'grok'
                && action.scope === 'project' && action.path === project?.nativeIdentity?.sourceLocation));
              if (project && user && reviewedRemoval && removed?.length) {
                // Removing the Project copy reveals the User package to Grok's next inspect.
                runtime.nativeObservationBatch?.invalidatePlatform('grok', 'inspect');
                recordPreparedGrokProjectRetirement(runtime.preparedArtifactRenderResults, projectRoot, project, user, removed);
              }
            });
          }
        };
        let retiredProjectCopies = false;
        interface Node {
          pluginId: string;
          scope: Scope;
          targets: Array<{ child: RecoveryPlan; agent: import('../intent/deployment-preferences.js').AgentId }>;
          packages?: NonNullable<RebuildCommandRuntime['configApplyPackages']>['targets'];
          dependencies: Set<string>;
        }
        const nodes = new Map<string, Node>();
        const nodeFor = (pluginId: string, scope: Scope): Node => {
          const key = `${pluginId}\0${scope}`;
          let node = nodes.get(key);
          if (!node) { node = { pluginId, scope, targets: [], dependencies: new Set() }; nodes.set(key, node); }
          return node;
        };
        for (const child of joint.children.filter((child) => child.command !== 'cleanup')) {
          for (const target of child.receipt.requestedTargets) nodeFor(target.pluginId, target.scope).targets.push({ child, agent: target.agent });
        }
        const consumesPackage = (node: Node, target: NonNullable<RebuildCommandRuntime['configApplyPackages']>['targets'][number]): boolean =>
          !target.blocker && node.targets.some(({ agent }) => agent !== 'generic' && target.platforms.includes(agent));
        for (const target of packages?.targets ?? []) {
          const sameScope = nodes.get(`${target.pluginId}\0${target.scope}`);
          const native = sameScope && consumesPackage(sameScope, target) ? sameScope
            : [...nodes.values()].find((node) => node.pluginId === target.pluginId && consumesPackage(node, target));
          const node = native ?? nodeFor(target.pluginId, target.scope);
          (node.packages ??= []).push(target);
        }
        for (const node of nodes.values()) {
          for (const { agent } of node.targets) {
            for (const provider of dependencyGraph.directProviders({ pluginId: node.pluginId, target: agent, scope: node.scope })) {
              node.dependencies.add(`${provider.pluginId}\0${provider.scope}`);
            }
          }
          if (node.scope === 'project' && node.targets.some(({ agent }) => ['codex', 'claude', 'copilot'].includes(agent))
            && nodes.has(`${node.pluginId}\0user`)) node.dependencies.add(`${node.pluginId}\0user`);
          for (const dependency of node.packages?.flatMap((item) => item.dependencies) ?? []) {
            for (const provider of nodes.values()) if (provider.pluginId === dependency) node.dependencies.add(`${dependency}\0${provider.scope}`);
          }
        }
        const pending = [...nodes.values()].sort((left, right) => left.scope === right.scope
          ? left.pluginId.localeCompare(right.pluginId) : left.scope === 'user' ? -1 : 1);
        const executedNativeChildren = new Set<RecoveryPlan>();
        const completedPackages = new Map<string, NonNullable<RecoveryReceipt['commandResults']>>();
        const recordPackages = (pluginId: string, scope: Scope, produced: NonNullable<RecoveryReceipt['commandResults']>) => {
          const key = `${pluginId}\0${scope}`;
          completedPackages.set(key, produced); packageResults.push(...produced);
          if (!produced.every(commandPackageProviderSatisfied)) { failedPackages.add(key); failedNodes.add(key); }
          return produced;
        };
        const applyPackages = async (pluginId: string, scope: Scope) => {
          const key = `${pluginId}\0${scope}`;
          const previous = completedPackages.get(key);
          if (previous) return previous;
          return recordPackages(pluginId, scope, await packages!.execute(pluginId, scope, token));
        };
        const blockPackages = (pluginId: string, scope: Scope, code: string) => completedPackages.get(`${pluginId}\0${scope}`)
          ?? recordPackages(pluginId, scope, packages?.blocked?.(pluginId, scope, code) ?? []);
        const nativePackages = (identity: Parameters<NonNullable<RebuildCommandRuntime['nativeTargetExecution']>['beforeApply']>[0]) =>
          packages?.targets.filter((target) => target.pluginId === identity.pluginId
            && target.platforms.includes(identity.platform)
            && (target.scope === 'user' || target.scope === identity.scope)) ?? [];
        if (packages) runtime.nativeTargetExecution = {
          produces: (identity) => nativePackages(identity).length > 0,
          beforeApply: async (identity) => {
            const results: NonNullable<RecoveryReceipt['commandResults']> = [];
            for (const target of nativePackages(identity)) results.push(...await applyPackages(target.pluginId, target.scope));
            return results;
          },
          blocked: (identity, code) => nativePackages(identity).flatMap((target) => blockPackages(target.pluginId, target.scope,
              code === 'dependencyInstallFailed' ? 'dependencyApplyFailed' : code)),
        };
        while (pending.length) {
          runtime.signal?.throwIfAborted();
          const index = pending.findIndex((node) => {
            const groups = node.targets.filter(({ child, agent }) => agent !== 'generic' && !executedNativeChildren.has(child));
            const members = new Set([node, ...groups.flatMap(({ child }) => pending.filter((candidate) => candidate.targets.some((target) => target.child === child)))]);
            return [...members].every((member) => [...member.dependencies].every((key) =>
              !pending.some((candidate) => !members.has(candidate) && `${candidate.pluginId}\0${candidate.scope}` === key)));
          });
          if (index < 0) { plan.receipt.blockers.push(diagnostic('dependencyContractInvalid')); break; }
          const node = pending.splice(index, 1)[0]!;
          if (node.scope === 'project' && !retiredProjectCopies) {
            await retireVerified('project');
            retiredProjectCopies = true;
          }
          const key = `${node.pluginId}\0${node.scope}`;
          const standalonePackages = node.packages?.filter((target) => !consumesPackage(node, target)) ?? [];
          if (standalonePackages.length && packages) {
            if (failedNodes.has(key) || [...node.dependencies].some((dependency) => failedNodes.has(dependency))) {
              failedPackages.add(key); failedNodes.add(key);
              for (const target of standalonePackages) blockPackages(target.pluginId, target.scope, 'dependencyApplyFailed');
              plan.receipt.blockers.push(diagnostic('commandPackageProviderNotSatisfied', node.pluginId));
            } else {
              try {
                const produced: NonNullable<RecoveryReceipt['commandResults']> = [];
                for (const target of standalonePackages) produced.push(...await applyPackages(target.pluginId, target.scope));
                if (!produced.every(commandPackageProviderSatisfied)) { failedPackages.add(key); failedNodes.add(key); }
              } catch (error) {
                runtime.signal?.throwIfAborted();
                if (error instanceof Error && error.name === 'AbortError' || readSafeOperationError(error)) throw error;
                failedPackages.add(key); failedNodes.add(key);
                plan.receipt.blockers.push(diagnostic('commandPackageApplyFailed', node.pluginId));
              }
            }
          }
          for (const { child, agent } of node.targets) {
            const native = agent !== 'generic';
            if (native && executedNativeChildren.has(child)) continue;
            if (native) executedNativeChildren.add(child);
            const result = await executeChild(child, native ? child.receipt.requestedTargets.map((target) => target.pluginId) : node.pluginId, agent);
            for (const target of result.targetResults) if (target.blockers.length || !['applied', 'no-op'].includes(target.execution)) {
              failedNodes.add(`${target.pluginId}\0${target.scope}`);
              failedProviders.add(`${target.pluginId}\0${target.agent}\0${target.scope}`);
            }
          }
        }
        if (!retiredProjectCopies) await retireVerified('project');
        await retireVerified('user');
        } catch (error) {
          const code = recoveryInterruptionCode(error, runtime.signal);
          if (!code) throw error;
          interrupted = error;
          if (error instanceof RecoveryInterruptedError) results.push(error.receipt);
          // Preserve settled child receipts. Replacement preApply runs before
          // child dispatch, so also retain its execution evidence and uncertainty.
          const reported = new Set(results.flatMap((result) => result.targetResults.map(targetKey)));
          for (const scope of ['user', 'project'] as const) {
            const targetResults = plan.receipt.targetResults.filter((target) => target.scope === scope && !reported.has(targetKey(target)));
            if (!targetResults.length) continue;
            results.push(blockScopedRecoveryBeforeExecution(structuredClone({
              ...plan.receipt, scope, targetResults, commandResults: [], nativeToolChanges: [],
              outputsMayHaveChanged: joint.children.some((child) => child.receipt.scope === scope && child.receipt.outputsMayHaveChanged),
            }), diagnostic(code)));
          }
        }
        }
        const receipt = mergeReceipts(plan, results);
        completedReceipt = receipt;
        const commandResults = new Map([...packageResults, ...(receipt.commandResults ?? [])].map((result) => [result.packageId, result]));
        for (const action of plan.portableCommandWithdrawals ?? []) {
          if (interrupted || runtime.signal?.aborted) break;
          if (!receipt.targetResults.some((target) => target.pluginId === action.pluginId && target.agent === 'generic'
            && target.delivery?.kind === 'agent-skills' && !target.blockers.length && target.observation === 'verified'
            && ['applied', 'no-op'].includes(target.execution))) continue;
          const result = await runtime.managedCommandProducerCache.get(action.packageId)
            ?? await publishLifecycleCommandPackage(action, { cwd: joint.snapshot.context.projectRoot ?? plan.context.executionCwd },
              { env: plan.context.env, reporter: runtime.reporter, awHomeMutationToken: token });
          commandResults.set(result.packageId, result);
          receipt.outputsMayHaveChanged ||= result.action === 'removed' || result.state === 'partial';
        }
        receipt.commandResults = [...commandResults.values()];
        receipt.recoveryActions = [...new Set([...receipt.recoveryActions,
          ...receipt.commandResults.flatMap((result) => result.recoveryActions)])];
        receipt.ok &&= failedPackages.size === 0 && receipt.commandResults.every((result) => result.state === 'completed');
        receipt.outputsMayHaveChanged ||= packageResults.some(({ action, state }) => action !== 'unchanged' || state === 'partial');
        receipt.errors.push(...results.flatMap((result) => result.targetResults.flatMap((target) => target.blockers)));
        if (!receipt.ok && retriesFromRequestedRoots(receipt)) useDeclaredRetryRoots(receipt);

        if (interrupted) throw interrupted;
        runtime.signal?.throwIfAborted();
        const { cwd, scope, env, cliVersion } = joint.originalOptions;
        const context = joint.snapshot.context.context;
        let statusFailure: RecoveryDiagnostic | undefined;
        let statusFailureMessage = 'Could not read the final plugin status.';
        try {
          // The reviewed Catalog may still be readable after Active has moved. Bind the
          // final read to the current sources, once per binding across both scopes.
          const catalogReadScope = new CatalogPreparationReadScope({ env, signal: runtime.signal });
          // A successful execution with no native mutation can reuse the same
          // live native window, even if an independent AW command package changed.
          // All strong inputs and package/status projections are still read now;
          // any host mutation or opaque script invalidates the execution evidence.
          const reusableNativeBatch = receipt.ok && executionEpoch !== undefined
            && runtime.nativeObservationBatch?.writeEpoch === executionEpoch
            ? runtime.nativeObservationBatch : undefined;
          const configStatusTargets = runtime.configApply
            ? [...new Set([...(joint.originalOptions.targets ?? []), ...receipt.targetResults.map((target) => target.agent)])]
            : undefined;
          const configStatusPlugins = runtime.configApply && receipt.targetResults.length
            ? [...new Set(receipt.targetResults.map((target) => target.pluginId))]
            : undefined;
          const status = await measureRecoveryPerformanceStage(runtime, 'recovery.status', () =>
            readRecoveryStatus({ cwd, scope, context, env, cliVersion, expectedProjectRoot: joint.snapshot.context.projectRoot,
              catalogReadScope, signal: runtime.signal, nativeCliRunner: runtime.nativeCliRunner,
              ...(configStatusTargets?.length ? { targets: configStatusTargets } : {}),
              ...(configStatusPlugins?.length ? { plugins: configStatusPlugins } : {}),
              ...(reusableNativeBatch ? { nativeObservationBatch: reusableNativeBatch, nativeObservationWindow: 'execution' as const } : {}) }));
          receipt.allSatisfied = status.allSatisfied;
          receipt.inSync = status.inSync;
          statusFailure = finalStatusReadFailure(status, receipt);
        } catch (error) {
          const interruption = recoveryInterruptionCode(error, runtime.signal);
          if (runtime.signal?.aborted || interruption === 'operationInterrupted') throw error;
          // All writes have settled. A failed final query leaves its own cleanup
          // uncertain without invalidating the previously verified target receipts.
          if (interruption === 'processCleanupUnconfirmed') {
            statusFailureMessage = 'Could not read the final plugin status. The status query process cleanup could not be confirmed.';
          }
          receipt.allSatisfied = null;
          receipt.inSync = null;
          statusFailure = diagnostic(readSafeOperationError(error)?.code ?? errorCode(error, 'statusUnavailable'));
        }
        if (statusFailure) {
          receipt.ok = false;
          receipt.errors.push({ code: 'statusUnavailable', message: statusFailureMessage,
            subject: statusFailure.subject, detail: { reasonCode: statusFailure.code } });
          receipt.recoveryActions.push(`aw plugin status --context ${recoveryStatusContext(receipt)} --json`);
        }
        return receipt;
      } });
  } catch (error) {
    if (lockWaitStartedAt !== undefined) {
      await recordRecoveryPerformanceStage(performanceRuntime, 'recovery.lock.wait', 'failure', lockWaitStartedAt);
    }
    const code = recoveryInterruptionCode(error, performanceRuntime.signal);
    if (code) {
      const receipt = completedReceipt ?? structuredClone(plan.receipt);
      receipt.ok = false;
      receipt.allSatisfied = null;
      receipt.inSync = null;
      if (!receipt.errors.some((entry) => entry.code === code)) receipt.errors.push(diagnostic(code));
      receipt.remainingTargets = receipt.targetResults.filter((target) => target.blockers.length || !['applied', 'no-op'].includes(target.execution))
        .map(({ pluginId, agent, scope, delivery }) => ({ pluginId, agent, scope, delivery }));
      throw new RecoveryInterruptedError(receipt, error);
    }
    throw error;
  } finally { try { await lockedPlan?.context.dispose(); } finally { await plan.context.dispose(); } }
}
