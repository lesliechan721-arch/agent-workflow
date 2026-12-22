import crypto from 'node:crypto';
import path from 'node:path';
import { disposeCommandCandidates, kindConflict, listCommandPluginPackages, prepareCommandPlugins } from './command-plugins.js';
import { deriveReceiptRecoveryFrontier, formatRecoveryFrontier } from './recovery-advisor.js';
import { indexProviderSteps, projectRecoveryActionGraph } from './action-planner.js';
import { deriveCandidateBindings, freezeBoundProviderGraph, hasInheritableSkills, providerKey } from './bound-graph.js';
import { hasProjectSupplementRenderer, platformPlacementPolicy } from './platform-policy.js';
import { evaluateObservedStatus } from './status-evaluator.js';
import { isPermissionHost } from '../platforms/host-permission-policy.js';
import { supportsAntigravityGlobalPermissions } from '../platforms/antigravity-permissions.js';
import { COMMAND_ROUTE_UNREACHABLE, INVOCATION_POLICY_NOT_APPLIED } from '../output/component-delivery.js';
import {
  inspectPlatformSupplementState,
  verifySupplementDirectoryClean,
} from '../platforms/supplement-state.js';
import { permissionComponent, permissionOwnerContentDigest } from '../platforms/permission-ownership.js';
import type { PermissionClaim } from '../platforms/permission-sidecar.js';
import { getCommandPackageId, hasConfigDrivenRendering, hasDeclaredFragments, resolveInvocationPolicy } from '@lesliechan721/aw-plugin-core/manifest';
import {
  generateCodexPermissionArtifacts,
  hostPermissionClaims,
  mergeClaudePermissions,
  selectPlatformInvocationPolicy,
  type ClaudePermissions,
} from '../generators/permissions.js';
import { createSharedOwnerToken } from '../utils/ownership.js';
import type { PlatformName, PluginMeta, Scope } from '../types.js';
import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import { measureRecoveryPerformanceStage } from '../recovery/performance.js';
import { finalizePreparedPlatformRebuildSession, getCommandPackagePreparationCache } from '../commands/rebuild-integration.js';
import {
  commandPackagePath, invalidatePreparedLifecycleCommandPackage, prepareLifecycleCommandPackage,
  preparePortableCommandWithdrawal, scheduleGenericCommandPackages,
  type GenericCommandPublication,
} from '../commands/lifecycle-command-package.js';
import { managedCommandProducerIdentity } from '../utils/managed-command-materialization.js';
import { operationPlanNativeToolChanges } from '../commands/operation-plan.js';
import { addRequirements } from '../commands/intent-command.js';
import { createEmptyIntent, calculateIntentDigest, removeIntentRoot, type PluginIntent } from '../intent/intent-codec.js';
import type { IntentObservation } from '../intent/intent-store.js';
import { normalizeAgents } from '../intent/deployment-preferences.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import { createNativeObservationBatch, withNativeObservationBatch } from '../platforms/inspection-query.js';
import type { NativeObservationBatch } from '../platforms/inspection-query.js';
import { createScopeContext } from '../intent/scope-context.js';
import { LockedPreparedExecution, sealExecutionGraph } from './locked-preparation.js';
import { advanceAwHomeMutationEpoch, isActiveAwHomeMutationToken, type AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import { getDefaultNativeCliRunner } from '../utils/native-cli.js';
import { analyzeCodexSurface } from '../utils/codex-surface-analysis.js';
import { CatalogPreparationReadScope, catalogContextRetains, selectCatalogOperationContext } from '../utils/catalog-operation-context.js';
import { readCatalogGenerationState } from '../utils/catalog-generation-state.js';
import { readCatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { readDemand } from '../recovery/demand.js';
import type { DemandSnapshot } from '../recovery/demand.js';
import {
  getDeploymentLayout,
  getDeploymentResourceKey,
  getInvocationPolicyPath,
  getInvocationPolicyPhysicalKey,
  getNativePackageName,
  hasSharedUserPackage,
  scopedPermissionPath,
} from '../platforms/layout.js';
import { requiredDeploymentActivation } from '../platforms/inspection.js';
import {
  isInstalledSkillProvider,
  isSupplementOnlyProvider,
  projectCopyOwnership,
  projectJointDemand,
  deriveSharedReferenceView,
  indexJointDependencies,
} from '../recovery/joint-demand.js';
import type { DemandContribution, JointDemandSnapshot, JointDemandPlan, JointPlacement } from '../recovery/joint-demand.js';
import { projectVisibilitySatisfied, readRecoveryPlanningStatus, readRecoveryStatus } from './world-observer.js';
import type { RecoveryStatus } from './world-observer.js';
import { retriesFromRequestedRoots } from '../recovery/receipt.js';
import type { RecoveryReceipt, RecoveryDiagnostic, RecoveryTarget } from '../recovery/receipt.js';
import {
  limitInstallNativeRunner,
  mapInstallReads,
} from '../recovery/install-concurrency.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import { resolvePluginMetaDependencyClosure } from '../utils/plugin-dependencies.js';
import { isInstallConfigBlocked } from '../utils/plugin-config-diagnostics.js';
import type {
  RecoveryCommand,
  RecoveryPreparationReads,
  NativePreparationPhases,
  RecoveryOptions,
  RecoveryPlan,
  JointRecoveryState,
  StaticHealthyNoopPermissionEvidence,
  StaticHealthyNoopTarget,
} from './operation-types.js';
import {
  errorCode,
  refreshRecoveryNativePreviews,
  checkFootprints,
  prepareScopedRecovery,
  verifyClaudePermissionAbsent,
  verifyClaudePermissionDelivery,
  verifyCodexPermissionDelivery,
} from './scoped-delivery.js';
import { describeRecoveryPlan } from './operation.js';
import {
  diagnostic,
  intentReceipt,
  isInstallBatch,
  observationEvidence,
  snapshotEvidence,
  targetKey,
  mergeReceipts,
  readJointPreparation,
} from './operation-evidence.js';

function usesSharedProvider(target: AgentId): boolean {
  return platformPlacementPolicy(target).projectInheritance !== 'declared-or-present-static-skills';
}
function asObservation(value: PluginIntent): IntentObservation {
  const rawBytes = Buffer.from(JSON.stringify(value));
  return { state: 'valid', value, digest: calculateIntentDigest(value), rawDigest: calculateIntentDigest(value), rawBytes };
}
/** Include only the existing outputs selected for config apply in its temporary requirement graph. */
export async function projectExistingOutputDemand(snapshot: JointDemandSnapshot,
  installed: readonly Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>[],
  options: Pick<RecoveryOptions, 'cwd' | 'env' | 'signal'> & { catalogReadScope?: CatalogPreparationReadScope }): Promise<JointDemandSnapshot> {
  if (!installed.length) return snapshot;
  const generations = await readCatalogGenerationState(options.env);
  for (const scope of snapshot.context.scopes) {
    const sourceDemand = scope === 'user' ? snapshot.user : snapshot.project!;
    if (sourceDemand.intent.state !== 'valid' && sourceDemand.intent.state !== 'absent') continue;
    const original = sourceDemand.intent.state === 'valid' ? sourceDemand.intent.value : createEmptyIntent();
    const value = structuredClone(original);
    for (const item of installed.filter((item) => item.scope === scope)) {
      if (value.roots.some((root) => root.pluginId === item.pluginId)) continue;
      const sourceId = parsePluginId(item.pluginId).sourceId!;
      const identity = original.sources[sourceId]?.logicalIdentity ?? generations.sources[sourceId]?.active?.logicalIdentity;
      if (!identity) continue;
      value.sources[sourceId] = { logicalIdentity: identity };
      value.roots.push({ pluginId: item.pluginId });
    }
    if (value.roots.length !== original.roots.length) {
      snapshot = { ...snapshot, [scope]: await readDemand({ ...options, preferences: undefined, scope, intent: asObservation(value) }) };
    }
  }
  const preferences = snapshot.preferences;
  const observedAgents = installed.flatMap((item) => item.agent ? [item.agent] : []);
  if (preferences && observedAgents.some((agent) => !preferences.targets.includes(agent))) {
    snapshot = { ...snapshot, preferences: { ...preferences, targets: normalizeAgents([...preferences.targets, ...observedAgents]) } };
  }
  return snapshot;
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

export function createLockedRecoveryBatch(token: AwHomeMutationToken, codexExactCwd: string,
  { nativeCliRunner, signal, debugLogger }: RebuildCommandRuntime): NativeObservationBatch {
  return createNativeObservationBatch({
    phase: 'locked-execution', mutationToken: token, codexExactCwd, signal, debugLogger,
    runner: limitInstallNativeRunner(nativeCliRunner ?? getDefaultNativeCliRunner()),
    onInvalidate: (impact) => advanceAwHomeMutationEpoch(token, impact === 'all' ? 'inputs' : 'outputs'),
  });
}

export interface VerifiedHealthyNoopContext {
  readonly command: RecoveryCommand;
  readonly options: RecoveryOptions;
  readonly observedStatus: RecoveryStatus;
  readonly demand: JointDemandPlan;
  readonly dependencyGraph: ReturnType<typeof indexJointDependencies>;
  readonly activationOnlyTargets: ReadonlyArray<{ pluginId: string; platform: PlatformName; scope: Scope }>;
  readonly providerChecks: ReadonlyArray<{ pluginId: string; target: AgentId }>;
  readonly rebuildTargets?: ReadonlyArray<{ pluginId: string; agent: AgentId; scope: Scope }>;
  readonly allPluginsById: ReadonlyMap<string, PluginMeta>;
  readonly unchangedStaticCommands?: ReadonlyMap<string, GenericCommandPublication>;
}

function hasDynamicOrFragmentBehavior(manifest: PluginMeta['manifest']): boolean {
  return Boolean(
    manifest.artifacts
    || manifest.scripts?.artifacts?.render
    || hasDeclaredFragments(manifest)
    || manifest.fragmentProviders
    || manifest.scripts?.fragments?.render
    || hasConfigDrivenRendering(manifest),
  );
}

type HealthyNoopInvocationPolicy =
  | { readonly kind: 'none' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'host-permissions'; readonly claims: PermissionClaim[] }
  | { readonly kind: 'claude-permissions'; readonly desired: ClaudePermissions }
  | {
      readonly kind: 'codex-rules';
      readonly permissions: NonNullable<PluginMeta['manifest']['extensions']>['permissions'] & {};
      readonly invocationSelector?: string;
    };

function resolveHealthyNoopInvocationPolicy(
  node: JointPlacement,
  unchangedStaticCommands?: ReadonlyMap<string, GenericCommandPublication>,
): HealthyNoopInvocationPolicy {
  if (!(node.plugin.manifest.extensions?.permissions?.length)) return { kind: 'none' };
  const commandRoutes = unchangedStaticCommands?.get(node.pluginId)?.action.record.routes ?? null;
  const selection = selectPlatformInvocationPolicy(
    resolveInvocationPolicy(node.plugin.manifest, node.target, node.pluginId),
    { pluginId: node.pluginId, target: node.target, scope: node.scope },
    commandRoutes,
  );
  if (selection.inactivePermissions.length > 0
    || selection.diagnostics.some((entry) => entry.detail?.reasonCode === COMMAND_ROUTE_UNREACHABLE)) {
    return { kind: 'unsupported' };
  }
  const { policy } = selection;
  if (policy.permissions.length === 0) return { kind: 'none' };
  // OpenCode permissions participate in cross-scope User<->Project restriction
  // reconciliation (related projects and User restriction inheritance), which
  // single-scope permission inspection does not prove settled. Fail closed.
  if (node.target === 'opencode') return { kind: 'unsupported' };
  if (isPermissionHost(node.target)) {
    return { kind: 'host-permissions', claims: hostPermissionClaims(policy.permissions, policy.invocationSelector) };
  }
  if (node.target === 'claude') {
    return { kind: 'claude-permissions', desired: mergeClaudePermissions(policy.permissions, policy.invocationSelector) };
  }
  if (node.target === 'codex') {
    if (policy.permissions.some((permission) => permission.sandbox?.excludedCommands.length)) {
      return { kind: 'unsupported' };
    }
    return { kind: 'codex-rules', permissions: policy.permissions, invocationSelector: policy.invocationSelector };
  }
  return { kind: 'unsupported' };
}

/**
 * Single fail-closed predicate determining whether an ordinary locked `sync`
 * native target is already verified healthy (including deterministic dynamic
 * renderers, cross-plugin fragments, verified static managed command packages,
 * host permissions, and recorded supplements whose complete input and content
 * digests are proven intact by `world-observer.ts`), allowing `prepareRawUnit`,
 * dynamic rendering, and `target.build` to be skipped while preserving collision
 * checks and execution-time live verification.
 */
export function isVerifiedHealthyNoopTarget(
  node: JointPlacement,
  context: VerifiedHealthyNoopContext,
): boolean {
  if (context.command !== 'sync') return false;
  if (
    context.options.existingOnly
    || context.options.comparePublishedConfigOutputs
    || context.options.retireUnselectedTargets
    || context.options.force
    || context.options.dryRun
  ) return false;
  if (node.target === 'generic') return false;
  if (context.rebuildTargets?.some((entry) =>
    entry.pluginId === node.pluginId && entry.agent === node.target && entry.scope === node.scope)) return false;
  if (context.activationOnlyTargets.some((entry) =>
    entry.pluginId === node.pluginId && entry.platform === node.target && entry.scope === node.scope)) return false;
  if (context.providerChecks.some((entry) => entry.target === node.target)) return false;

  // Walk the target and every transitive dependency (placement providers, manifest
  // dependencies, and declared fragment providers). Dynamic command packages and
  // unverified/changed static command packages fail closed.
  const closureIds = new Set<string>([node.pluginId]);
  for (const provider of context.dependencyGraph.providers(node)) {
    closureIds.add(provider.pluginId);
  }
  const queue = [...closureIds];
  while (queue.length > 0) {
    const currentId = queue.pop()!;
    const plugin = context.allPluginsById.get(currentId);
    if (!plugin) return false;
    if (plugin.manifest.command) {
      if (plugin.manifest.command.mode === 'dynamic') return false;
      if (plugin.manifest.command.platforms.includes(node.target)
        && !context.unchangedStaticCommands?.has(currentId)) {
        return false;
      }
    }
    const sourceId = plugin.sourceId ?? parsePluginId(currentId).sourceId;
    for (const depName of plugin.manifest.dependencies ?? []) {
      const depId = depName.includes('/') ? depName : sourceId ? `${sourceId}/${depName}` : depName;
      if (!closureIds.has(depId)) {
        closureIds.add(depId);
        queue.push(depId);
      }
    }
    if (hasDeclaredFragments(plugin.manifest)) {
      for (const fragment of Object.values(plugin.manifest.fragments!)) {
        const providerId = fragment.plugin.includes('/') ? fragment.plugin : sourceId ? `${sourceId}/${fragment.plugin}` : fragment.plugin;
        if (!closureIds.has(providerId)) {
          closureIds.add(providerId);
          queue.push(providerId);
        }
      }
    }
  }

  const graphNode = context.demand.graph.providers.get(providerKey(node.target, node.scope, node.pluginId));
  if (!graphNode || graphNode.kind !== 'host') return false;
  if (graphNode.edges.some((edge) =>
    edge.kind !== 'bound' || context.demand.graph.providers.get(edge.provider)?.kind === 'command')) {
    return false;
  }

  const { observedStatus } = context;
  if (!observedStatus.ok || observedStatus.errors.length > 0) return false;
  if (observedStatus.extraObserved.some((entry) => entry.agent === node.target)) return false;
  if (observedStatus.projectSkillProviders?.some((entry) =>
    entry.target === node.target && entry.projectCopy !== 'absent')) return false;

  const actual = observedStatus.scopedObservations?.find((entry) =>
    entry.pluginId === node.pluginId && entry.agent === node.target && entry.scope === node.scope);
  if (!actual) return false;
  if (actual.observation !== 'verified' || actual.content !== 'satisfied') return false;
  const isAdvisoryReason = (code: string): boolean =>
    (node.target === 'opencode' && code === 'opencodeNativeObservationRequired')
    || code === INVOCATION_POLICY_NOT_APPLIED;
  if (actual.blockers.length > 0 || (actual.reasons ?? []).some((entry) => !isAdvisoryReason(entry.code))) return false;
  if (actual.intentionalEmpty || actual.capabilityOnlyEmpty) return false;
  if ((actual.componentGaps?.length ?? 0) > 0) return false;
  if ((actual.deploymentExclusions?.length ?? 0) > 0) return false;
  if (actual.discoveryDegraded) return false;
  if (!actual.expectedVersion || actual.installedVersion !== actual.expectedVersion) return false;
  if (!actual.bindings?.length || !actual.deploymentObservations?.length) return false;
  if (actual.deploymentObservations.length !== actual.bindings.length) return false;

  const invocationPolicy = resolveHealthyNoopInvocationPolicy(node, context.unchangedStaticCommands);
  if (invocationPolicy.kind === 'unsupported') return false;

  const isHealthySupplement = (supplement: NonNullable<NonNullable<typeof actual.deploymentObservations>[number]['after']['supplements']>[number]): boolean =>
    (supplement.presence === 'present' && supplement.ownership === 'aw' && supplement.integrity === 'intact')
    || (supplement.presence === 'absent' && supplement.ownership === 'absent' && supplement.integrity === 'not-applicable');

  const bindingById = new Map(actual.bindings.map((binding) => [binding.id, binding] as const));
  for (const obs of actual.deploymentObservations) {
    const binding = bindingById.get(obs.bindingId);
    if (!binding) return false;
    const { after } = obs;
    if (after.ownership !== 'aw' || after.package !== 'present' || after.packageIntegrity !== 'intact') return false;
    if (!after.packageContentDigest || !after.packageInputDigest) return false;
    if (after.nativePackageContentDigest !== undefined && after.nativePackageContentDigest !== after.packageContentDigest) return false;
    if (after.registration !== 'present' && after.registration !== 'not-applicable') return false;
    if (after.scopeRegistration !== undefined && after.scopeRegistration !== 'present' && after.scopeRegistration !== 'not-applicable') return false;
    if (after.nativePackage !== undefined && (after.nativePackage !== 'present' || after.nativePackageIntegrity !== 'intact')) return false;
    if (after.antigravityLegacyProjectPackage !== undefined) return false;
    if (after.diagnostics.some((entry) => !isAdvisoryReason(entry.code))) return false;
    if (invocationPolicy.kind === 'host-permissions') {
      if (node.target === 'antigravity' && !supportsAntigravityGlobalPermissions(binding)) return false;
      if (after.permissionsVerified !== true) return false;
    }
    if ((after.supplements?.length ?? 0) > 0) {
      if (!['codex-marketplace', 'grok-cli', 'grok-directory'].includes(binding.route)) return false;
      if (after.supplements!.some((supplement) => !isHealthySupplement(supplement))) {
        return false;
      }
    }
    if (after.configuration?.activation === 'disabled' || after.configuration?.activation === 'unknown') return false;
    const requiredActivation = requiredDeploymentActivation(binding, after);
    if (requiredActivation !== 'enabled' && requiredActivation !== 'not-applicable') return false;
    if (node.target === 'grok' && node.scope === 'user' && !obs.grokUserSource) return false;
  }

  return true;
}

/** Complete requirements determine placement before execution selectors are applied. */
export async function prepareJointRecovery(command: RecoveryCommand, selectors: readonly string[],
  options: RecoveryOptions, runtime: RebuildCommandRuntime,
  preparation?: Awaited<ReturnType<typeof readJointPreparation>>): Promise<RecoveryPlan> {
  const originalRunner = runtime.nativeCliRunner ?? getDefaultNativeCliRunner();
  // A selection batch can be handed off once. Never carry it on the plan into a locked recheck.
  const selectionBatch = runtime.nativeObservationBatch;
  runtime = { ...runtime, invocationCwd: runtime.invocationCwd ?? options.cwd,
    nativeObservationBatch: undefined,
    preparedArtifactRenderResults: runtime.preparedArtifactRenderResults ?? new Map() };
  const locked = runtime.prepareLockedExecution === true && runtime.awHomeMutationToken !== undefined
    && (isInstallBatch(command) || command === 'uninstall');
  const reads = preparation ?? await readJointPreparation(options, locked, runtime.catalogReadScope, runtime.awHomeMutationToken);
  const { snapshot, catalogReadScope } = reads;
  options = reads.options;
  const read = (nativeObservationBatch?: NativeObservationBatch) => prepareJointRecoveryInSession(
    command, selectors, options, runtime, snapshot, { catalogReadScope, nativeObservationBatch });
  let plan: RecoveryPlan;
  if (locked) {
    const token = runtime.awHomeMutationToken!;
    const exactCwd = snapshot.context.projectRoot ?? options.cwd;
    const batch = !preparation && runtime.configApply && selectionBatch?.belongsToLease(token, exactCwd)
      && selectionBatch.signal === options.signal
      ? selectionBatch : createLockedRecoveryBatch(token, exactCwd, { ...runtime, signal: options.signal });
    runtime.nativeCliRunner = batch.runner;
    const owner = new LockedPreparedExecution(token, batch);
    try {
      plan = await read(batch);
      owner.bind(plan, JSON.stringify(describeRecoveryPlan(plan)));
    } catch (error) { await batch.dispose(); throw error; }
  } else {
    if (isInstallBatch(command) || command === 'uninstall') runtime.nativeCliRunner = limitInstallNativeRunner(originalRunner);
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
  const savedIntent = (scope: Scope) => (scope === 'project' ? savedDemand.project! : savedDemand.user).intent;
  const initialNativeReads = { nativeCliRunner: nativeObservationBatch?.runner ?? runtime.nativeCliRunner,
    nativeObservationBatch, nativeObservationExactCwd: snapshot.context.projectRoot ?? options.cwd };
  const directSingleSelector = command === 'sync' && selectors.length === 1 && runtime.directCli
    && runtime.prepareLockedExecution && runtime.awHomeMutationToken && nativeObservationBatch?.phase === 'locked-execution'
    && !options.all && !options.existingOnly && !options.exactTargets && !options.retireUnselectedTargets && !options.preferences
    ? selectors[0] : undefined;
  const readPlanningStatus = async (forDemand: JointDemandSnapshot) => {
    const roots = [...forDemand.user.roots ?? [], ...forDemand.project?.roots ?? []];
    const selected = selectors.length ? selectors : roots.map(({ pluginId }) => pluginId);
    const matches = (selector: string, pluginId: string) => selector === pluginId
      || !selector.includes('/') && parsePluginId(pluginId).pluginName === selector;
    const available = [...forDemand.user.plugins, ...forDemand.project?.plugins ?? []];
    const knownKinds = new Map(available.map((plugin) => [plugin.pluginId!, plugin.manifest.kind ?? 'host']));
    const standalone = (ids: ReadonlyMap<string, 'host' | 'command'>) => selected.length > 0
      && selected.every((selector) => {
        const matchesForSelector = [...ids].filter(([pluginId]) => matches(selector, pluginId));
        return matchesForSelector.length === 1 && matchesForSelector[0]![1] === 'command';
      });
    if (command === 'uninstall' && !standalone(knownKinds)) {
      for (const view of await listCommandPluginPackages(options.env)) {
        if (!knownKinds.has(view.selector) && view.pluginKind === 'command') knownKinds.set(view.selector, 'command');
      }
    }
    const statusOptions = { ...options, catalogReadScope, ...initialNativeReads, targets: undefined,
      ...(standalone(knownKinds) ? { plugins: selected, observeNative: false } : {}) };
    return directSingleSelector === undefined ? readRecoveryStatus(statusOptions, forDemand)
      : readRecoveryPlanningStatus(statusOptions, forDemand, directSingleSelector);
  };
  let observedStatus: RecoveryStatus | undefined;
  const evidence = snapshotEvidence(snapshot);
  const scope = options.scope ?? snapshot.context.context;
  if (options.exactTargets && command !== 'uninstall') {
    options = { ...options, exactTargets: options.exactTargets.map((entry) => ({ ...entry, scope: entry.scope ?? scope })) };
  }
  const observedIntent = savedIntent(scope);
  let existingOutputTargets: JointRecoveryState['existingOutputTargets'];
  if (options.existingOnly) {
    // Existing owned deployments can be refreshed without converting them into declarations.
    observedStatus = await readRecoveryStatus({ ...options, catalogReadScope, ...initialNativeReads }, savedDemand);
    const installed = (observedStatus.existingTargets ?? []).filter((item) => selectors.some((selector) => selector === item.pluginId
        || !selector.includes('/') && parsePluginId(item.pluginId).pluginName === selector)
      && (!options.targets || options.targets.includes(item.agent)))
      .map(({ pluginId, agent, scope }) => ({ pluginId, agent, scope }));
    const projected = await projectExistingOutputDemand(snapshot, installed, { ...options, catalogReadScope });
    if (projected !== snapshot) existingOutputTargets = installed;
    snapshot = projected;
  }
  if (command === 'uninstall') observedStatus = await readPlanningStatus(savedDemand);
  const previous = command === 'uninstall' && observedStatus?.boundGraph
    ? projectJointDemand(observedStatus.boundGraph) : undefined;
  const previousPlugins = [...new Map([...(snapshot.user.plugins), ...(snapshot.project?.plugins ?? [])]
    .map((plugin) => [plugin.pluginId!, plugin])).values()];
  const pluginById = new Map(previousPlugins.map((plugin) => [plugin.pluginId, plugin]));
  const dependencyClosures = new Map<string, string[] | null>();
  const dependencies = (pluginId: string): string[] | null => {
    if (!dependencyClosures.has(pluginId)) {
      try {
        const parsed = parsePluginId(pluginId);
        const reachable = new Set([pluginId]);
        for (const id of reachable) {
          for (const dependency of pluginById.get(id)?.manifest.dependencies ?? []) reachable.add(`${parsed.sourceId}/${dependency}`);
        }
        const closure = resolvePluginMetaDependencyClosure(previousPlugins.filter((plugin) => reachable.has(plugin.pluginId!)), [parsed.pluginName]);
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
      const proposed = await addRequirements({ ...options, catalogReadScope, scope, selectors, token: runtime.awHomeMutationToken, dryRun: true, installSelectors: true });
      options.signal?.throwIfAborted();
      errors.push(...proposed.errors);
      if (proposed.state && !proposed.errors.length) {
        const demand = await readDemand({ ...options, catalogReadScope, preferences: undefined, scope,
          ...(proposed.catalogOperationContext ? { catalogOperationContext: proposed.catalogOperationContext } : {}),
          intent: proposed.changed ? asObservation(proposed.state) : observedIntent });
        if (proposed.catalogOperationContext && !catalogContextRetains(demand.catalogOperationContext, proposed.catalogOperationContext)) {
          errors.push(diagnostic('operationReviewStale'));
        } else {
          requested = proposed.roots;
          if (proposed.changed) declaration = { scope, value: proposed.state };
          checkInstallCatalog?.(demand.catalogOperationContext, requested);
          snapshot = { ...snapshot, [scope]: demand };
          if (!(options.targets ?? snapshot.preferences?.targets)?.length
            && requested.some((id) => demand.roots?.find((root) => root.pluginId === id)?.kind !== 'command')) {
            errors.push(diagnostic('noTargetsEnabled'));
          }
        }
      } else if (checkInstallCatalog && catalogReadScope
        && proposed.errors.some((error) => ['sourceMissing', 'sourceActiveUnavailable', 'pluginUnavailable', 'sourceIdentityConflict'].includes(error.code))) {
        // The same error on the accepted generation remains an ordinary planner diagnostic.
        const configSnapshot = await readCatalogSourcesConfigSnapshot(options.env);
        const requestedSources = new Set(proposed.roots.map((root) => parsePluginId(root).sourceId));
        const sourceIds = configSnapshot.config.sources.map((source) => source.id)
          .filter((id) => requestedSources.has(id) || requestedSources.has(undefined));
        checkInstallCatalog(await catalogReadScope.resolve({ configSnapshot, sourceIds }), proposed.roots);
      }
  } else if (command === 'uninstall') {
    const selectable = [...new Set([...(original.roots ?? []).map((root) => root.pluginId),
      ...previous!.placements.filter((placement) => placement.scope === scope).map((placement) => placement.pluginId),
      ...(scope === 'user' ? [
        ...[...previous!.graph.providers.values()].filter((node) => node.kind === 'command').map(({ pluginId }) => pluginId),
        ...(observedStatus?.commandPlugins ?? []).filter((item) => item.package).map(({ pluginId }) => pluginId),
      ] : [])])];
    requested = selectors.flatMap((selector) => {
      const parsed = parsePluginId(selector);
      const matches = selectable.filter((id) => parsed.sourceId ? id === selector : parsePluginId(id).pluginName === parsed.pluginName);
      if (matches.length !== 1) errors.push(diagnostic('pluginIntentRootMissing'));
      return matches.length === 1 ? matches : [selector];
    });
    if (!options.commandOutputsOnly) {
      try {
        const sourceIds = new Set(requested.map((id) => parsePluginId(id).sourceId!));
        const catalog = original.catalogOperationContext ?? snapshot.user.catalogOperationContext
          ?? snapshot.project?.catalogOperationContext;
        const resolved = catalog?.catalog.sources.some((entry) => sourceIds.has(entry.sourceId))
          ? catalog : await catalogReadScope?.resolve({ sourceIds: [...sourceIds] });
        for (const sourceId of sourceIds) {
          const source = resolved?.catalog.sources.find((entry) => entry.sourceId === sourceId)?.resolution;
          if (!source) throw new Error('sourceActiveUnavailable');
          await CatalogPreparationReadScope.validateEntries(catalogReadScope, source);
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        errors.push(diagnostic('catalogSnapshotInvalid', '来源快照无法完整验证，未修改声明或输出。'));
      }
    }
    if (original.intent.state !== 'valid' && original.intent.state !== 'absent') errors.push(diagnostic('pluginIntentStateInvalid'));
    else if (!options.commandOutputsOnly) {
      let value = original.intent.state === 'valid' ? original.intent.value : createEmptyIntent();
      for (const pluginId of requested) {
        if (value.roots.some((root) => root.pluginId === pluginId)) value = removeIntentRoot(value, pluginId);
      }
      if (!errors.length) {
        if (original.intent.state === 'valid' && value !== original.intent.value) declaration = { scope, value };
        const demand = await readDemand({ ...options, catalogReadScope, preferences: undefined, scope,
          intent: declaration ? asObservation(value) : observedIntent });
        snapshot = { ...snapshot, [scope]: demand };
      }
    }
  }
  // Removal protects physical consumers observed before dropping the declaration.
  // Normal work observes the complete proposed topology before binding its first edge.
  if (!observedStatus || command !== 'uninstall' && snapshot !== savedDemand) observedStatus = await readPlanningStatus(snapshot);
  for (const root of snapshot.project?.roots ?? []) {
    if (root.kind === 'command') errors.push(diagnostic('commandPluginUserScopeOnly'));
  }
  const graph = command === 'uninstall' && snapshot !== savedDemand
    ? freezeBoundProviderGraph(deriveCandidateBindings(snapshot), observedStatus.providerEvidence!, observedStatus.boundGraph!.phase)
    : observedStatus.boundGraph!;
  const demand = projectJointDemand(graph);
  const previousDemand = previous ?? demand;
  const previousUserProvided = (pluginId: string, target: AgentId) => previousDemand.placements.some((item) =>
    item.pluginId === pluginId && item.target === target && item.scope === 'user'
    && item.contributions.some((entry) => entry.scope === 'project'));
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
  const selectionDemand = command === 'uninstall' ? previousDemand : demand;
  const exactTargetInDemand = (exact: NonNullable<RecoveryOptions['exactTargets']>[number]): boolean =>
    targets.includes(exact.agent) && (selectionDemand.roots.some((root) => root.pluginId === exact.pluginId
      && requested.includes(root.pluginId) && root.target === exact.agent && (!exact.scope || root.scope === exact.scope))
    || selectionDemand.placements.some((placement) => placement.pluginId === exact.pluginId && placement.target === exact.agent
      && (!exact.scope || placement.scope === exact.scope || placement.contributions.some((item) => item.scope === exact.scope))
      && (requested.includes(placement.pluginId) || placement.contributions.some((item) => requested.includes(item.root)))));
  if (options.exactTargets && options.filterExactTargets) {
    options = { ...options, exactTargets: options.exactTargets.filter(exactTargetInDemand) };
  }
  const unplacedRoots = demand.roots.filter((root) => root.state !== 'required'
    && requested.includes(root.pluginId) && targets.includes(root.target)
    && (!options.exactTargets || options.exactTargets.some((exact) => exact.pluginId === root.pluginId
      && exact.agent === root.target && (exact.scope ?? scope) === root.scope))
    && (command !== 'uninstall' || root.state === 'excluded' || root.state === 'unsupported'));
  // Global diagnostics gate shared preparation. A blocked install root cannot prevent
  // an independent selected root from checking its Project activation.
  const rootErrors = new Set<RecoveryDiagnostic>(graph.roots.flatMap((root) => root.blockers));
  const commandOnly = requested.length > 0 && requested.every((id) =>
    graph.providers.has(providerKey(null, 'user', id)) || observedStatus.commandPlugins?.some((item) => item.pluginId === id));
  errors.push(...demand.errors.filter((error) => (command === 'uninstall' || !rootErrors.has(error))
    && (error.code !== 'targetsNotConfigured' || !commandOnly && !options.retireUnselectedTargets)
    && (!options.commandOutputsOnly || error.code !== 'pluginUnavailable')));
  if (command !== 'uninstall') errors.push(...graph.roots.filter((root) => root.target === null && requested.includes(root.rootPluginId))
    .flatMap((root) => root.blockers));
  const explicitlyRemoves = (item: { pluginId: string; agent: string | null; scope: Scope }): boolean =>
    item.scope === scope && requested.includes(item.pluginId) && (!options.exactTargets
      || options.exactTargets.some((exact) => exact.pluginId === item.pluginId && exact.agent === item.agent
        && (!exact.scope || exact.scope === item.scope)));
  if (command === 'uninstall' && !options.force) {
    for (const pluginId of requested) {
      const consumers = demand.placements.filter((placement) => placement.pluginId === pluginId
        && explicitlyRemoves({ pluginId, agent: placement.target, scope: placement.scope }))
        .flatMap((placement) => placement.contributions.filter((item) => item.path.length > 1).map((item) => item.root));
      if (consumers.length) errors.push(diagnostic('dependencyStillRequired',
        `${pluginId} 仍被 ${[...new Set(consumers)].join('、')} 依赖。使用 --force 可强制移除所选输出。`));
    }
  }
  if (options.exactTargets && (!options.exactTargets.length && !options.existingOnly
    || options.exactTargets.some((exact) => !exactTargetInDemand(exact)))) {
    errors.push(diagnostic('invalidExactTargets', '精确重试目标不属于当前请求，请重新检查并选择。'));
  }
  const dependencyGraph = indexJointDependencies(demand);
  const { reaches } = dependencyGraph;
  const exactContributions = options.exactTargets ?? (options.comparePublishedConfigOutputs
    && runtime.awHomeMutationToken && isActiveAwHomeMutationToken(runtime.awHomeMutationToken) && observedStatus
    ? selectPublishedConfigTargets(demand, observedStatus, requested, targets, dependencyGraph) : undefined);
  const requestedIds = new Set(requested);
  const selectedContributions = new Map<JointPlacement, DemandContribution[]>();
  const selected = demand.placements.filter((placement) => {
    if (!targets.includes(placement.target)) return false;
    if (command === 'uninstall') {
      if (!usesSharedProvider(placement.target) && placement.scope !== 'user'
        && !previousUserProvided(placement.pluginId, placement.target)
        || options.force && requestedIds.has(placement.pluginId)) return false;
      const previous = previousDemand.placements.find((item) => item.pluginId === placement.pluginId
        && item.target === placement.target && item.scope === placement.scope);
      // Only a surviving consumer that moves here authorizes a replacement.
      // Existing independent declarations retain their own scoped outputs.
      if (previous && placement.contributions.every((contribution) => previous.contributions.some((item) =>
        item.root === contribution.root && item.scope === contribution.scope))) return false;
      return previousDemand.placements.some((retiring) => retiring.pluginId === placement.pluginId && retiring.target === placement.target
        && retiring.scope !== placement.scope && retiring.contributions.some((item) => item.scope === scope && requestedIds.has(item.root))
        && (!options.exactTargets || options.exactTargets.some((exact) => exact.agent === placement.target
          && retiring.contributions.some((item) => item.path.includes(exact.pluginId) && (!exact.scope || item.scope === exact.scope)))));
    }
    const contributions = placement.contributions.filter((item) => {
      if (command === 'install' && item.scope !== scope) return false;
      const selects = (pluginId: string) => !exactContributions || exactContributions.some((exact) =>
        matchesExactContribution(placement, item, exact, reaches)
        && (reaches(pluginId, exact.pluginId) || reaches(exact.pluginId, pluginId)));
      if (requestedIds.has(item.root) || options.existingOnly && requestedIds.has(placement.pluginId)) return selects(item.root);
      return (options.allowDependencySelectors || command !== 'install' && exactContributions !== undefined)
        && requested.some((id) => reaches(item.root, id) && reaches(id, placement.pluginId) && selects(id));
    });
    if (!contributions.length) return false;
    selectedContributions.set(placement, contributions);
    return true;
  });
  // Project Skill visibility applies where an edge crosses scopes. A dependency
  // of that Skill stays in User scope and is checked by its own deployment.
  const inheritedSkills = new Set<JointPlacement>();
  for (const consumer of demand.placements) {
    if (consumer.scope !== 'project' || usesSharedProvider(consumer.target)) continue;
    for (const provider of dependencyGraph.directProviders(consumer)) {
      if (provider.scope === 'user' && selectedContributions.get(provider)?.some(({ scope, root }) =>
        scope === 'project' && consumer.contributions.some((entry) => entry.root === root))) inheritedSkills.add(provider);
    }
  }
  // A previously installed Project copy also needs a checked User replacement before retirement,
  // even when the final graph reaches it through another User dependency.
  const projectCopies = new Map((observedStatus.projectSkillProviders ?? [])
    .filter((entry) => !graph.providers.has(providerKey(entry.target, 'project', entry.pluginId)))
    .map((entry) => [providerKey(entry.target, 'user', entry.pluginId), entry]));
  const providerChecks = selected.flatMap((item) => {
    if (!item.plugin.sourceIdentity) return [];
    const copy = projectCopies.get(providerKey(item.target, item.scope, item.pluginId));
    const selectsProject = selectedContributions.get(item)?.some((entry) => entry.scope === 'project') === true;
    const switchesCopy = copy !== undefined && (selectsProject ? copy.projectCopy !== 'absent'
      : !options.existingOnly && copy.projectCopy === 'owned');
    return inheritedSkills.has(item) || switchesCopy
      ? [{ pluginId: item.pluginId, target: item.target, sourceIdentity: item.plugin.sourceIdentity, projectCopy: copy?.projectCopy }] : [];
  });
  const activationOnlyTargets: NonNullable<RecoveryOptions['nativeActivationOnlyTargets']> = [];
  const existingProjectActivations = new Set<string>();
  if (snapshot.project && !errors.length) {
    const sharedNative = selected.filter((item) => item.scope === 'user' && hasSharedUserPackage(item.target)
      && (command === 'uninstall' ? item.contributions : selectedContributions.get(item))?.some((entry) => entry.scope === 'project'));
    for (const item of sharedNative) {
      if (item.target === 'generic') continue;
      const actual = observedStatus.scopedObservations?.find((entry) => entry.pluginId === item.pluginId
        && entry.agent === item.target && entry.scope === 'project');
      const disabledActivation = actual?.deploymentObservations?.find(({ after }) =>
        after.configuration?.scope === 'project' && after.configuration.activation === 'disabled')?.after;
      if (item.target === 'codex') {
        const surface = analyzeCodexSurface(item.plugin.manifest);
        const live = (actual?.backend as { live?: { components?: Array<{ kind: string; key: string; state: string }> } } | undefined)?.live;
        const userProvidesComponents = !hasProjectSupplementRenderer(item.target, item.plugin.manifest)
          && surface.components.every((component) => !component.scopes.includes('project') || component.scopes.includes('user'));
        const retiringProjectComponents = live?.components?.some((component) => component.kind === 'ownership'
          && component.key !== 'native' && !component.key.startsWith('activation-') && !component.key.startsWith('marketplace-')
          && ['present', 'partial'].includes(component.state));
        if (userProvidesComponents) {
          if (!surface.nativeKinds.length || !disabledActivation && !retiringProjectComponents) continue;
        } else if (actual?.content === 'satisfied') continue;
      } else {
        if (actual?.content === 'satisfied') continue;
        const user = observedStatus.scopedObservations?.find((entry) => entry.pluginId === item.pluginId
          && entry.agent === item.target && entry.scope === 'user');
        // Compare effective activation of the same shared package in both
        // scopes. A stale or disabled User installation alone needs no local entry.
        const inherited = user && user.content !== 'satisfied' && actual?.deploymentObservations?.length && !actual.blockers.length
          && actual.deploymentObservations.every(({ after }) => {
            const personal = user.deploymentObservations?.find((entry) => entry.after.physicalKey === after.physicalKey)?.after;
            if (!personal || after.scopeRegistration === 'present' || after.registration !== personal.registration) return false;
            if (after.configuration?.activation === 'enabled') return after.consumers.every((consumer) => consumer.activation === 'enabled');
            return after.configuration?.activation === 'absent' && after.consumers.every((consumer) =>
              personal.consumers.some((other) => other.productId === consumer.productId && other.activation === consumer.activation));
          });
        if (inherited) continue;
      }
      activationOnlyTargets.push({ pluginId: item.pluginId, platform: item.target, scope: 'project' });
      const activation = { ...item, scope: 'project' as const };
      selected.push(activation);
      selectedContributions.set(activation, selectedContributions.get(item)?.filter((entry) => entry.scope === 'project') ?? []);
      if (disabledActivation?.package === 'present' && disabledActivation.registration === 'present'
        && (disabledActivation.ownership === 'aw' || disabledActivation.ownership === 'shared' && disabledActivation.packageOwnership === 'aw')) {
        existingProjectActivations.add(targetKey({ pluginId: item.pluginId, agent: item.target, scope: 'project' }));
      }
    }
  }
  const context = await createScopeContext({
    ...options,
    scope,
    ...(options.dryRun ? { readOnly: true, ephemeralGeneration: command !== 'uninstall' } : {}),
  });
  if (command !== 'uninstall') errors.push(...unplacedRoots.flatMap((root) => root.blockers));
  const baseDemand = scope === 'project' ? snapshot.project! : snapshot.user;
  const rebuildsRequestedRoots = command === 'reinstall' && !options.allowDependencySelectors && !options.existingOnly;
  const receipt: RecoveryReceipt = {
    schemaVersion: 1, kind: 'aw-recovery', command, scope, ok: false,
    intent: intentReceipt(observedIntent),
    finalGraph: graph,
    rootResults: command === 'uninstall' ? undefined : [...evaluateObservedStatus(observedStatus, {
      plugins: requested, targets, scope: command === 'install' ? scope : undefined,
    }).rootResults],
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
  const joint: JointRecoveryState = { snapshot, demand, unplacedRoots, selectedContributions, children, originalOptions: executionOptions, providerChecks, providerRetirements: new Set(),
    sourceActivatedInCurrentCommand: options.sourceActivatedInCurrentCommand,
    selectors: [...selectors], declaration, evidence, existingOutputTargets };
  const plan: RecoveryPlan = { command, options: { ...executionOptions, scope }, receipt, context, demand: baseDemand,
    originalIntent: observationEvidence(observedIntent), preferencesEvidence: observationEvidence(snapshot.user.preferences),
    plannedImpact: { declaration: Boolean(declaration), preferences: false, config: false, outputs: false },
    changes: declaration ? [`保存 ${scope} 插件需求。`] : [], warnings: [], nativeGroups: [],
    portableGroups: [], portableProtectionGroups: [],
    portableResidues: [], sourceRefreshes: [], sourceRefreshFailures: [], runtime, blockExecution: errors.some((error) => ['commandPluginUserScopeOnly', 'noTargetsEnabled', 'dependencyContractInvalid', 'syncPluginNotDesired', 'pluginIntentRootMissing', 'pluginIntentStateInvalid', 'catalogSnapshotInvalid', 'installTargetSelectionUnsupported', 'invalidExactTargets', 'dependencyStillRequired', 'targetsNotConfigured', 'operationReviewStale'].includes(error.code))
      || !snapshot.preferences || snapshot.user.roots === null || snapshot.project?.roots === null, joint };
  const dispose = context.dispose;
  context.dispose = async () => {
    await Promise.all([...children.map((child) => child.context.dispose()),
      plan.standaloneCommands && disposeCommandCandidates(plan.standaloneCommands.candidates)]);
    await dispose();
  };
  if (plan.blockExecution) return plan;
  try {
    const currentStatus = observedStatus;
    try {
      if (command !== 'uninstall' && !options.existingOnly && selected.some(({ pluginId }) =>
        currentStatus.commandPlugins?.some((item) => item.package?.pluginKind === 'command' && item.pluginId === pluginId))) throw kindConflict();
      if (!options.existingOnly) {
        plan.standaloneCommands = await prepareCommandPlugins({
          operation: command === 'uninstall' ? 'remove' : 'sync',
          graph, previousGraph: previousDemand.graph, ids: requested, scope, targetFilter: options.targets,
          keepDependencies: options.keepDependencies, outputsOnly: options.commandOutputsOnly, observations: currentStatus.commandPlugins ?? [],
          context: options, runtime: { ...runtime, catalogReadScope },
        });
        for (const { action } of plan.standaloneCommands.entries) {
          if (action.kind === 'removeManagedCommandPackage') plan.changes.push(`Remove command package ${commandPackagePath(action.packageId, options.env)}.`);
          else if (!action.keepRevision) plan.changes.push(`${action.expectedPackage ? 'Update' : 'Create'} command package ${commandPackagePath(
            getCommandPackageId(action.producer), options.env)}.`);
        }
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      plan.blockExecution = true;
      const blocked = diagnostic(errorCode(error, 'commandPackagePreparationFailed'));
      plan.receipt.errors = plan.receipt.blockers = [...plan.receipt.blockers, { ...blocked, message: error instanceof Error ? error.message : blocked.message }];
      return plan;
    }
    const sharedReferenceView = deriveSharedReferenceView(snapshot, demand, currentStatus);
    const ownsOutput = (item: { pluginId: string; agent: string | null; scope: Scope }): boolean =>
      currentStatus.ownedTargets?.some((owned) => owned.pluginId === item.pluginId
        && owned.agent === item.agent && owned.scope === item.scope) === true;
    const liveTargets = currentStatus.existingTargets ?? [];
    const liveConsumers: Array<(typeof liveTargets)[number] & { dependencies?: string[] | null }> =
      [...liveTargets, ...(currentStatus.retainedProjectPackages ?? [])];
    const sameProvider = (consumer: { agent: AgentId; scope: Scope }, provider: { pluginId: string; agent: AgentId | null; scope: Scope }): boolean =>
      consumer.agent === provider.agent && (consumer.scope === provider.scope
        || provider.scope === 'user' && (usesSharedProvider(consumer.agent) || previousUserProvided(provider.pluginId, consumer.agent)));
    const automaticRetirements = command === 'uninstall' && !options.commandOutputsOnly && !options.keepDependencies && demand.complete
      ? previousDemand.placements.filter((placement) => placement.scope === scope && targets.includes(placement.target)
        && (placement.target !== 'generic' ? currentStatus.coverage.native : currentStatus.coverage.portable)
        && !requested.includes(placement.pluginId)
        && !(usesSharedProvider(placement.target) ? rootIds.includes(placement.pluginId)
          : snapshot[placement.scope]?.roots?.some((root) => root.pluginId === placement.pluginId))
        && placement.contributions.some((item) => explicitlyRemoves({ pluginId: item.root, agent: placement.target, scope: item.scope }))
        && !demand.placements.some((item) => item.pluginId === placement.pluginId && item.target === placement.target
          && (item.scope === placement.scope || usesSharedProvider(placement.target) || previousUserProvided(placement.pluginId, placement.target)))
        && ownsOutput({ pluginId: placement.pluginId, agent: placement.target, scope: placement.scope })) : [];
    const observedProviderReady = (placement: JointPlacement): boolean => {
      const actual = currentStatus.scopedObservations?.find((entry) => entry.pluginId === placement.pluginId
        && entry.agent === placement.target && entry.scope === placement.scope);
      if (!actual || actual.observation !== 'verified' || actual.content !== 'satisfied' || actual.blockers.length) return false;
      if (placement.target === 'generic' || usesSharedProvider(placement.target)) return true;
      const verifiedEmpty = Boolean(actual.capabilityOnlyEmpty || actual.intentionalEmpty);
      if (verifiedEmpty || isSupplementOnlyProvider(actual)) return true;
      const grokReady = placement.scope !== 'user' || placement.target !== 'grok'
        || actual.deploymentObservations?.every((unit) => unit.grokUserSource);
      return Boolean(grokReady && liveTargets.some((entry) => entry.pluginId === placement.pluginId
        && entry.agent === placement.target && entry.scope === placement.scope
        && entry.nativePackage?.sourceIdentity === placement.plugin.sourceIdentity && entry.nativePackage?.skillsReady));
    };
    const replacementClosureReady = (item: JointPlacement): boolean => [item, ...dependencyGraph.providers(item)].every((provider) => {
      const node = demand.graph.providers.get(providerKey(provider.target, provider.scope, provider.pluginId));
      if (!node || node.edges.some((edge) => edge.kind === 'unbound')) return false;
      const commandsReady = node.edges.every((edge) => {
        if (edge.kind !== 'bound' || demand.graph.providers.get(edge.provider)?.kind !== 'command') return true;
        return currentStatus.commandPlugins?.some((entry) => entry.pluginId === edge.dependencyPluginId && entry.state === 'installed')
          || plan.standaloneCommands?.entries.some((entry) => entry.action.kind === 'syncManagedCommandPackage'
            && entry.action.pluginId === edge.dependencyPluginId);
      });
      if (!commandsReady || !(selected.includes(provider) || observedProviderReady(provider))) return false;
      if (provider.scope === 'user' && !usesSharedProvider(provider.target)) {
        const info = currentStatus.projectSkillProviders?.find((entry) => entry.pluginId === provider.pluginId
          && entry.target === provider.target && entry.sourceIdentity === provider.plugin.sourceIdentity);
        if (info?.projectCopy === 'blocked') return false;
        if (!selected.includes(provider)) {
          const userObs = currentStatus.scopedObservations?.find((entry) => entry.pluginId === provider.pluginId
            && entry.agent === provider.target && entry.scope === 'user');
          const projectObs = currentStatus.scopedObservations?.find((entry) => entry.pluginId === provider.pluginId
            && entry.agent === provider.target && entry.scope === 'project');
          if (!userObs || !projectVisibilitySatisfied(userObs, projectObs)) return false;
        }
      }
      return true;
    });
    // A live consumer can outlast its Intent or its Active catalog entry.
    const retainedConsumerFor = (provider: { pluginId: string; agent: AgentId | null; scope: Scope },
      retiringSurplus?: ReadonlySet<string>) => liveConsumers.find((consumer) => {
      if (explicitlyRemoves(consumer) && ownsOutput(consumer) || retiringSurplus?.has(targetKey(consumer))
        || automaticRetirements.some((item) =>
          item.pluginId === consumer.pluginId && item.target === consumer.agent && item.scope === consumer.scope)) return false;
      // A reviewed replacement carries this consumer to the other scope before
      // its old outputs retire. Its own live consumers are checked below as well.
      if (command === 'uninstall' && ownsOutput(consumer) && selected.some((replacement) =>
        replacement.pluginId === consumer.pluginId && replacement.target === consumer.agent && replacement.scope !== consumer.scope)
        && !demand.placements.some((placement) => placement.pluginId === consumer.pluginId
          && placement.target === consumer.agent && placement.scope === consumer.scope)) return false;
      const sourceIdentity = consumer.nativePackage?.sourceIdentity;
      const providerManifest = sourceIdentity && previousPlugins.find((plugin) =>
        plugin.pluginId === provider.pluginId && plugin.sourceIdentity === sourceIdentity);
      if (consumer.dependencies !== undefined && !providerManifest) return false;
      const liveNativeInheritance = provider.scope === 'user' && consumer.scope === 'project' && consumer.agent === provider.agent
        && providerManifest && !usesSharedProvider(consumer.agent) && hasInheritableSkills(providerManifest)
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
      return !demand.placements.some((item) => {
        if (item.pluginId !== provider.pluginId || item.target !== provider.agent || item.scope === provider.scope) return false;
        if (consumer.agent === item.target && (consumer.scope === item.scope
          || item.scope === 'user' && usesSharedProvider(consumer.agent))) return true;
        if (item.scope !== 'user' || consumer.scope !== 'project'
          || sourceIdentity && item.plugin.sourceIdentity !== sourceIdentity) return false;
        const consumerKey = providerKey(consumer.agent, consumer.scope, consumer.pluginId);
        if (demand.graph.providers.has(consumerKey)) {
          return dependencyGraph.providers({ pluginId: consumer.pluginId, target: consumer.agent, scope: consumer.scope }).has(item)
            && replacementClosureReady(item);
        }
        const consumerManifest = previousPlugins.find((plugin) => plugin.pluginId === consumer.pluginId
          && (!sourceIdentity || plugin.sourceIdentity === sourceIdentity));
        if (!consumerManifest) return false;
        const consumerSource = parsePluginId(consumer.pluginId).sourceId!;
        const directDeps = (consumerManifest.manifest.dependencies ?? []).map((name) => `${consumerSource}/${name}`);
        if (directDeps.includes(provider.pluginId)) {
          return hasInheritableSkills(item.plugin) && replacementClosureReady(item);
        }
        if (directDeps.some((depId) => dependencies(depId) === null)) return false;
        const reachingDirect = directDeps.filter((depId) => dependencies(depId)!.includes(provider.pluginId));
        return reachingDirect.length > 0 && reachingDirect.every((depId) => {
          const boundary = demand.placements.find((entry) => entry.pluginId === depId
            && entry.target === consumer.agent && entry.scope === 'user');
          return boundary !== undefined && hasInheritableSkills(boundary.plugin)
            && (!sourceIdentity || boundary.plugin.sourceIdentity === sourceIdentity)
            && replacementClosureReady(boundary);
        }) && replacementClosureReady(item);
      });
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
    const portableGenerations = new Map<string, Promise<void>>();
    const portableRenderResults = runtime.preparedArtifactRenderResults!;
    const targetGroups: Array<typeof targets> = batch ? [...nativeTargets, ...targets.filter((target) => target === 'generic')].map((target) => [target])
      : [...(nativeTargets.length ? [nativeTargets] : []), ...targets.filter((target) => target === 'generic').map((target) => [target])];
    // Existing personal providers only enter the write batch if their reviewed
    // output needs work. A selected personal root still receives its normal action.
    const inheritedUserDependency = (item: JointPlacement) => item.scope === 'user'
      && selectedContributions.get(item)?.every((entry) => entry.scope === 'project' && entry.root !== item.pluginId);
    const preparedPlacements = selected.filter((item) => {
      const inherited = inheritedUserDependency(item);
      if (!inherited && !options.comparePublishedConfigOutputs) return true;
      const actual = currentStatus.scopedObservations?.find((entry) => entry.pluginId === item.pluginId
        && entry.scope === item.scope && entry.agent === item.target);
      if (!actual || actual.blockers.length || actual.content !== 'satisfied' || actual.observation !== 'verified') return true;
      // Reapplying saved inputs to a verified empty delivery has no output to refresh.
      if (options.comparePublishedConfigOutputs && (actual.intentionalEmpty || actual.capabilityOnlyEmpty)) return false;
      if (!inherited) return true;
      if (item.target === 'generic') return command === 'sync' && !options.existingOnly;
      return inheritedSkills.has(item) && !isInstalledSkillProvider(actual);
    });
    // Split provider and host groups must publish the same shared revision.
    const commandPackagePlatforms = new Map<string, AgentId[]>();
    for (const { pluginId, plugin, target, scope } of preparedPlacements) {
      if (!plugin.manifest.command?.platforms.includes(target)
        || activationOnlyTargets.some((entry) => entry.pluginId === pluginId && entry.platform === target && entry.scope === scope)) continue;
      const platforms = commandPackagePlatforms.get(pluginId) ?? [];
      if (!platforms.includes(target)) platforms.push(target);
      commandPackagePlatforms.set(pluginId, platforms);
    }
    runtime = { ...runtime, commandPackagePlatforms, retainCommandPackages: command === 'uninstall',
      singleLockedSync: directSingleSelector === undefined ? undefined : true };
    const genericPublications: GenericCommandPublication[] = [];
    const genericPreparationErrors = new Map<string, string>();
    if (command !== 'uninstall' && !options.existingOnly) {
      const genericPlugins = [...new Map(preparedPlacements.filter(({ pluginId, target }) =>
        target === 'generic' && commandPackagePlatforms.get(pluginId)?.includes('generic'))
        .map(({ pluginId, plugin }) => [pluginId, plugin])).values()];
      if (genericPlugins.length) {
        runtime.packagePreparationCache ??= getCommandPackagePreparationCache(runtime.preparedArtifactRenderResults!);
        runtime.managedCommandProducerCache ??= new Map();
        const cwd = snapshot.context.projectRoot ?? context.executionCwd;
        const referencePlugins = [...snapshot.user.plugins, ...snapshot.project?.plugins ?? []];
        const packageContext = { ...runtime, env: context.env, referencePlugins, catalogReadScope,
          nativeObservationBatch, signal: options.signal };
        const prepared = await mapInstallReads(genericPlugins, async (plugin) => {
          const id = plugin.pluginId!;
          const platforms = commandPackagePlatforms.get(id)!;
          try {
            const { actions } = await prepareLifecycleCommandPackage({
              plugin, platform: 'generic', platforms, cwd, context: packageContext, removing: false,
            });
            const action = actions.find((entry) => entry.kind === 'syncManagedCommandPackage');
            if (action) return { action, plugin, dependencies: dependencies(id) ?? [] };
          } catch (error) {
            if (recoveryInterruptionCode(error, options.signal)) throw error;
            genericPreparationErrors.set(id, errorCode(error, 'commandPackagePreparationFailed'));
          }
        }, { signal: options.signal });
        genericPublications.push(...prepared.filter((entry) => entry !== undefined));
        const reviewedSources = [snapshot.user, snapshot.project].flatMap((scope) =>
          scope?.catalogOperationContext?.generationSet.sources ?? []);
        runtime.scheduledCommandPackages = scheduleGenericCommandPackages(genericPublications, cwd, context.env,
          packageContext, reviewedSources);
      }
    }
    plan.runtime = runtime;
    const rebuildTargets = command === 'reinstall' ? selected.filter((item) => {
      if (!requestedIds.has(item.pluginId) || inheritedUserDependency(item)) return false;
      if (options.exactTargets) return options.exactTargets.some((exact) =>
        exact.pluginId === item.pluginId && exact.agent === item.target && exact.scope === item.scope);
      return options.allowDependencySelectors || selectedContributions.get(item)?.some((entry) =>
        entry.root === item.pluginId && entry.scope === item.scope);
    }).map((item) => ({ pluginId: item.pluginId, agent: item.target, scope: item.scope })) : undefined;

    const allPluginsById = new Map<string, PluginMeta>(
      [...snapshot.user.plugins, ...(snapshot.project?.plugins ?? []), ...demand.placements.map((item) => item.plugin)]
        .filter((plugin): plugin is PluginMeta & { pluginId: string } => Boolean(plugin.pluginId))
        .map((plugin) => [plugin.pluginId, plugin] as const),
    );
    const unchangedStaticCommands = new Map<string, GenericCommandPublication>();
    const isUnchangedStaticCommand = (entry: GenericCommandPublication): boolean =>
      entry.action.kind === 'syncManagedCommandPackage'
      && entry.action.keepRevision === true
      && entry.action.runtimeConfigChanges.length === 0
      && (entry.action.nativeToolChanges?.length ?? 0) === 0
      && entry.action.routeReview.routeChanges.length === 0
      && entry.action.routeReview.permissionReadFailures.length === 0
      && !genericPreparationErrors.has(entry.action.pluginId);
    if (command === 'sync' && !options.existingOnly && !options.comparePublishedConfigOutputs
      && !options.retireUnselectedTargets && !options.force && !options.dryRun) {
      for (const entry of genericPublications) {
        if (entry.plugin.manifest.command?.mode === 'static' && isUnchangedStaticCommand(entry)) {
          unchangedStaticCommands.set(entry.action.pluginId, entry);
        }
      }
      const nativeOnlyStaticCommandPlugins = currentStatus.ok && currentStatus.errors.length === 0 ? [...new Map(
        preparedPlacements
          .filter(({ pluginId, plugin, target, scope: placementScope }) => {
            if (plugin.manifest.command?.mode !== 'static'
              || !commandPackagePlatforms.get(pluginId)?.length
              || genericPublications.some((entry) => entry.action.pluginId === pluginId)
              || genericPreparationErrors.has(pluginId)) return false;
            const obs = currentStatus.scopedObservations?.find((entry) =>
              entry.pluginId === pluginId && entry.agent === target && entry.scope === placementScope);
            return Boolean(obs && obs.observation === 'verified' && obs.content === 'satisfied'
              && obs.expectedVersion && obs.installedVersion === obs.expectedVersion);
          })
          .map(({ pluginId, plugin }) => [pluginId, plugin] as const),
      ).values()] : [];
      if (nativeOnlyStaticCommandPlugins.length) {
        runtime.packagePreparationCache ??= getCommandPackagePreparationCache(runtime.preparedArtifactRenderResults!);
        runtime.managedCommandProducerCache ??= new Map();
        const cwd = snapshot.context.projectRoot ?? context.executionCwd;
        const referencePlugins = [...snapshot.user.plugins, ...snapshot.project?.plugins ?? []];
        const packageContext = {
          ...runtime, env: context.env, referencePlugins, catalogReadScope, nativeObservationBatch, signal: options.signal,
        };
        const preparedNative = await mapInstallReads(nativeOnlyStaticCommandPlugins, async (plugin) => {
          const id = plugin.pluginId!;
          const platforms = commandPackagePlatforms.get(id)!;
          try {
            const { actions } = await prepareLifecycleCommandPackage({
              plugin, platform: platforms[0], platforms, cwd, context: packageContext, removing: false,
            });
            const action = actions.find((entry) => entry.kind === 'syncManagedCommandPackage');
            if (action) {
              const entry: GenericCommandPublication = {
                action, plugin, dependencies: dependencies(id) ?? [], platforms: [...platforms],
              };
              if (isUnchangedStaticCommand(entry)) return [id, entry] as const;
            }
          } catch (error) {
            if (recoveryInterruptionCode(error, options.signal)) throw error;
          }
          return undefined;
        }, { signal: options.signal });
        for (const item of preparedNative) {
          if (item) unchangedStaticCommands.set(item[0], item[1]);
        }
      }
    }

    const noopContext: VerifiedHealthyNoopContext = {
      command,
      options,
      observedStatus: currentStatus,
      demand,
      dependencyGraph,
      activationOnlyTargets,
      providerChecks,
      rebuildTargets,
      allPluginsById,
      unchangedStaticCommands,
    };
    const staticNoopCandidates = new Set<JointPlacement>(
      preparedPlacements.filter((item) => isVerifiedHealthyNoopTarget(item, noopContext)),
    );
    // Async fail-closed enrichment for candidates carrying host permissions or
    // recorded supplements: capture exact permission paths / supplement digests
    // before finalizing candidate sets so any missing evidence falls back cleanly
    // to normal rebuild preparation.
    const verifiedNoopPermissions = new Map<string, {
      evidence: StaticHealthyNoopPermissionEvidence;
      footprintPaths: Array<{ path: string; shared?: boolean }>;
    }>();
    const verifiedNoopSupplements = new Map<string, {
      inputDigest: string;
      outputDigest: string;
      fileNames: string[];
      supplementRoot?: string;
      physicalKey?: string;
    }>();
    const verifiedCleanSupplementDirs = new Map<string, { supplementRoot: string; physicalKey: string }>();
    if (staticNoopCandidates.size > 0) {
      const enrichCtx = { cwd: snapshot.context.projectRoot ?? options.cwd, env: context.env, signal: options.signal };
      for (const item of [...staticNoopCandidates]) {
        const obs = currentStatus.scopedObservations?.find((entry) =>
          entry.pluginId === item.pluginId && entry.agent === item.target && entry.scope === item.scope);
        const bindings = obs?.bindings ?? [];
        const deploymentById = new Map((obs?.deploymentObservations ?? []).map((entry) => [entry.bindingId, entry] as const));
        const invocationPolicy = resolveHealthyNoopInvocationPolicy(item, unchangedStaticCommands);
        let valid = invocationPolicy.kind !== 'unsupported';
        for (const binding of bindings) {
          if (!valid) break;
          const deployment = deploymentById.get(binding.id);
          if (!deployment) { valid = false; break; }
          const layout = await getDeploymentLayout(enrichCtx, binding);
          if (invocationPolicy.kind === 'host-permissions') {
            if (!isPermissionHost(binding.platform)) { valid = false; break; }
            const entry = binding.consumers[0]?.entry;
            const hostRoot = entry && entry.kind !== 'generic' ? entry.configRoot : undefined;
            const settingsPath = await scopedPermissionPath(enrichCtx, binding.platform, binding.scope, hostRoot).catch(() => undefined);
            const policyKey = await getInvocationPolicyPhysicalKey(enrichCtx, binding, layout).catch(() => undefined);
            if (!settingsPath || !policyKey) { valid = false; break; }
            const { locator } = permissionComponent(binding, settingsPath, policyKey);
            const contentDigest = await permissionOwnerContentDigest(enrichCtx, locator).catch(() => undefined);
            if (!contentDigest) { valid = false; break; }
            verifiedNoopPermissions.set(binding.id, {
              evidence: {
                kind: 'host-permissions',
                claims: invocationPolicy.claims,
                settingsPath,
                policyKey,
                contentDigest,
              },
              footprintPaths: [{ path: settingsPath, shared: true }],
            });
          } else if (invocationPolicy.kind === 'claude-permissions' || binding.platform === 'claude') {
            const settingsPath = await getInvocationPolicyPath(enrichCtx, binding).catch(() => undefined);
            const policyKey = await getInvocationPolicyPhysicalKey(enrichCtx, binding, layout).catch(() => undefined);
            if (!settingsPath || !policyKey) { valid = false; break; }
            const ownerKey = createSharedOwnerToken({
              owner: 'agent-workflows',
              sourceId: binding.plugin.sourceId,
              pluginId: binding.plugin.pluginId,
              plugin: binding.plugin.pluginId.split('/').at(-1)!,
              sourceIdentity: binding.plugin.sourceIdentity,
              physicalKey: policyKey,
              platform: 'claude',
              scope: binding.scope.kind,
              artifactKey: `claude-permissions-${getDeploymentResourceKey(binding.plugin)}`,
            });
            if (invocationPolicy.kind === 'claude-permissions') {
              const intact = await verifyClaudePermissionDelivery(settingsPath, ownerKey, invocationPolicy.desired);
              if (!intact) { valid = false; break; }
              verifiedNoopPermissions.set(binding.id, {
                evidence: { kind: 'claude-permissions', settingsPath, ownerKey, desired: invocationPolicy.desired },
                footprintPaths: [{ path: settingsPath, shared: true }],
              });
            } else {
              const absent = await verifyClaudePermissionAbsent(settingsPath, ownerKey);
              if (!absent) { valid = false; break; }
              verifiedNoopPermissions.set(binding.id, {
                evidence: { kind: 'claude-permissions-absent', settingsPath, ownerKey },
                footprintPaths: [{ path: settingsPath, shared: true }],
              });
            }
          } else if (invocationPolicy.kind === 'codex-rules' || binding.platform === 'codex') {
            const policyKey = await getInvocationPolicyPhysicalKey(enrichCtx, binding, layout).catch(() => undefined);
            if (!policyKey) { valid = false; break; }
            const rulesDir = path.join(layout.activationPath, 'rules');
            const files = invocationPolicy.kind === 'codex-rules'
              ? generateCodexPermissionArtifacts(
                  `${binding.plugin.sourceId}-${getNativePackageName(binding.plugin)}`,
                  invocationPolicy.permissions,
                  invocationPolicy.invocationSelector,
                ).map((artifact) => ({
                  path: path.join(layout.activationPath, artifact.relativePath),
                  contentDigest: `sha256:${crypto.createHash('sha256').update(artifact.content).digest('hex')}`,
                }))
              : [];
            const intact = await verifyCodexPermissionDelivery(binding, rulesDir, policyKey, files);
            if (!intact) { valid = false; break; }
            verifiedNoopPermissions.set(binding.id, {
              evidence: { kind: 'codex-rules', rulesDir, policyKey, files },
              footprintPaths: files.map((file) => ({ path: file.path, shared: false })),
            });
          }
          const supplementUnit = layout.renderUnits.find((unit) => unit.output === 'supplement');
          if ((deployment.after.supplements?.length ?? 0) > 0) {
            const recorded = await inspectPlatformSupplementState(enrichCtx, binding);
            const expectsFiles = deployment.after.supplements!.some((supplement) => supplement.presence === 'present');
            if (!recorded
              || (expectsFiles && (!layout.supplementRoot || recorded.fileNames.length === 0))
              || (!expectsFiles && recorded.fileNames.length > 0)
              || recorded.components.some((component) => component.presence !== 'present' || component.reasonCodes.length > 0)) {
              valid = false; break;
            }
            if (layout.supplementRoot && supplementUnit) {
              const clean = await verifySupplementDirectoryClean(
                binding,
                layout.supplementRoot,
                supplementUnit.physicalKey,
                recorded.fileNames,
              );
              if (!clean) { valid = false; break; }
            }
            verifiedNoopSupplements.set(binding.id, {
              inputDigest: recorded.inputDigest,
              outputDigest: recorded.outputDigest,
              fileNames: recorded.fileNames,
              ...(layout.supplementRoot ? { supplementRoot: layout.supplementRoot } : {}),
              ...(supplementUnit ? { physicalKey: supplementUnit.physicalKey } : {}),
            });
          } else if (layout.supplementRoot && supplementUnit) {
            const clean = await verifySupplementDirectoryClean(
              binding,
              layout.supplementRoot,
              supplementUnit.physicalKey,
              [],
            );
            if (!clean) { valid = false; break; }
            verifiedCleanSupplementDirs.set(binding.id, {
              supplementRoot: layout.supplementRoot,
              physicalKey: supplementUnit.physicalKey,
            });
          }
        }
        if (!valid) staticNoopCandidates.delete(item);
      }
    }
    // Keep any platform (or scope+platform when scopes are physically isolated) unified
    // whenever a sibling placement requires full rebuild preparation, preserving shared
    // marketplace sealing, provider-consumer batching, and post-upgrade sibling readback.
    for (const item of [...staticNoopCandidates]) {
      const sameGroup = preparedPlacements.filter((other) =>
        other.target === item.target && (hasSharedUserPackage(item.target) || other.scope === item.scope));
      if (sameGroup.some((other) => !staticNoopCandidates.has(other))) {
        staticNoopCandidates.delete(item);
      }
    }
    if (staticNoopCandidates.size > 1) {
      const physicalOwners = new Map<string, JointPlacement[]>();
      for (const item of staticNoopCandidates) {
        const obs = currentStatus.scopedObservations?.find((entry) =>
          entry.pluginId === item.pluginId && entry.agent === item.target && entry.scope === item.scope);
        for (const binding of obs?.bindings ?? []) {
          const ownerKey = `${item.scope}\0${item.target}\0${binding.physicalKey}`;
          const list = physicalOwners.get(ownerKey) ?? [];
          list.push(item);
          physicalOwners.set(ownerKey, list);
        }
      }
      for (const owners of physicalOwners.values()) {
        if (owners.length > 1) {
          for (const owner of owners) staticNoopCandidates.delete(owner);
        }
      }
    }
    for (const item of staticNoopCandidates) {
      if (runtime.debugLogger) {
        const dynamic = hasDynamicOrFragmentBehavior(item.plugin.manifest);
        void Promise.resolve().then(() => runtime.debugLogger!.log({
          type: 'recovery.sync.skipStaticHealthyBuild',
          level: 'debug',
          target: 'debugLog',
          data: { pluginId: item.pluginId, target: item.target, scope: item.scope, dynamic },
        })).catch(() => undefined);
      }
    }
    const buildPlacements = staticNoopCandidates.size
      ? preparedPlacements.filter((item) => !staticNoopCandidates.has(item))
      : preparedPlacements;
    // Whenever any command-consuming native target for a static-command plugin
    // skipped build, ensure scheduledCommandPackages covers those skipped native
    // platforms (including alongside generic or built native siblings) so
    // lock-time execution re-verifies the command package, binds actionGraph
    // edges, and reports commandResults.
    if (staticNoopCandidates.size > 0 && unchangedStaticCommands.size > 0) {
      let rescheduleCommands = false;
      for (const [pluginId, entry] of unchangedStaticCommands) {
        const skippedCommandPlatforms = [...new Set(
          [...staticNoopCandidates]
            .filter((item) => item.pluginId === pluginId
              && item.target !== 'generic'
              && item.plugin.manifest.command?.platforms.includes(item.target))
            .map((item) => item.target),
        )];
        if (skippedCommandPlatforms.length === 0) continue;
        const existing = genericPublications.find((item) => item.action.pluginId === pluginId);
        if (existing) {
          existing.platforms = [...new Set([...(existing.platforms ?? ['generic']), ...skippedCommandPlatforms])];
          rescheduleCommands = true;
        } else {
          genericPublications.push({ ...entry, platforms: skippedCommandPlatforms });
          rescheduleCommands = true;
        }
      }
      if (rescheduleCommands) {
        const cwd = snapshot.context.projectRoot ?? context.executionCwd;
        const referencePlugins = [...snapshot.user.plugins, ...snapshot.project?.plugins ?? []];
        const packageContext = {
          ...runtime,
          packagePreparationCache: runtime.packagePreparationCache ?? getCommandPackagePreparationCache(runtime.preparedArtifactRenderResults!),
          managedCommandProducerCache: runtime.managedCommandProducerCache ?? new Map(),
          env: context.env, referencePlugins, catalogReadScope, nativeObservationBatch, signal: options.signal,
        };
        const reviewedSources = [snapshot.user, snapshot.project].flatMap((scope) =>
          scope?.catalogOperationContext?.generationSet.sources ?? []);
        runtime.scheduledCommandPackages = scheduleGenericCommandPackages(genericPublications, cwd, context.env,
          packageContext, reviewedSources);
      }
    }

    // Every scoped child rechecks on-disk Intent. Proposed and synthetic roots only drive planning.
    const prepareChild: typeof prepareScopedRecovery = async (command, selectors, options, runtime, reads) => {
      const plan = await prepareScopedRecovery(command, selectors, options, runtime, reads);
      plan.originalIntent = observationEvidence(savedIntent(options.scope));
      return plan;
    };
    const prepareGroup = async (currentScope: Scope, groupTargets: typeof targets,
      phases?: NativePreparationPhases) => {
      const placements = buildPlacements.filter((item) => item.scope === currentScope && groupTargets.includes(item.target));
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
      const childCommand = rebuildTargets?.some((target) => target.scope === currentScope
        && placements.some((item) => item.target === target.agent && item.pluginId === target.pluginId)) ? 'reinstall' : 'sync';
      const child = await prepareChild(childCommand,
        [...new Set(placements.map((item) => item.pluginId))], { ...options, scope: currentScope, targets: groupTargets, all: false,
          sharedReferenceView,
          cwd: snapshot.context.projectRoot ?? options.cwd, demandOverride: childDemand,
          exactTargets: placements.map((item) => ({ pluginId: item.pluginId, agent: item.target })),
          nativeActivationOnlyTargets: activationOnlyTargets.filter((item) => item.scope === currentScope
            && placements.some((placement) => placement.pluginId === item.pluginId && placement.target === item.platform)),
          nativePlannedRetirements: command === 'uninstall' && currentScope === 'project'
            ? placements.filter((item) => item.target === 'codex'
              && currentStatus.ownedTargets?.some((owned) => owned.pluginId === item.pluginId && owned.agent === item.target && owned.scope === 'user')
              && !demand.placements.some((provider) => provider.pluginId === item.pluginId && provider.target === item.target && provider.scope === 'user'))
              .map((item) => ({ pluginId: item.pluginId, platform: 'codex' as const, scope: 'user' as const })) : [],
          boundGraph: graph, rebuildTargets,
        }, batch && groupTargets[0] !== 'generic'
          ? { ...runtime, batchInstallPlatform: groupTargets[0] as import('../types.js').PlatformName,
              combinePostRenderSeal: !!phases && !sharesPlatform && nativeObservationBatch?.phase === 'locked-execution' } : runtime,
        { catalogReadScope, portableGenerations, portableRenderResults, nativeObservationBatch, phases });
      // Track contexts as soon as acquired, including a sibling that finishes after cancellation.
      children.push(child);
      if (options.existingOnly) {
        const checkExisting = async () => {
          for (const item of child.receipt.targetResults) {
            const boundDependency = placements.some((provider) => provider.pluginId === item.pluginId
              && provider.target === item.agent && inheritedUserDependency(provider));
            if (!boundDependency && !existingProjectActivations.has(targetKey(item))
              && !currentStatus.existingTargets?.some((existing) => existing.pluginId === item.pluginId && existing.agent === item.agent && existing.scope === currentScope)) {
              item.blockers.push(diagnostic('configApplyRequiresExistingOutput', '输出缺失或不可确认，请先运行 sync。'));
            }
          }
        };
        if (phases) phases.seal.push(checkExisting);
        else await checkExisting();
      }
      return child;
    };

    const jobs = snapshot.context.scopes.flatMap((currentScope) =>
      targetGroups.filter((groupTargets) => buildPlacements.some((item) =>
        item.scope === currentScope && groupTargets.includes(item.target)))
        .map((groupTargets) => ({ currentScope, groupTargets })));
    const nativeJobs = jobs.filter(({ groupTargets }) => !groupTargets.includes('generic'));
    const sharesPlatform = new Set(nativeJobs.map(({ groupTargets }) => groupTargets[0])).size < nativeJobs.length;
    const opaquePreparation = buildPlacements.some(({ plugin }) =>
      hasConfigDrivenRendering(plugin.manifest) || plugin.manifest.command?.mode === 'dynamic');
    // Combining post-render checks is only safe without shared platform sessions.
    if (sharesPlatform) runtime.singleLockedSync = undefined;
    if (batch && opaquePreparation && nativeJobs.length > 0) {
      // Isolate ordinary reads even when the read limit is one. Each preview
      // yields its slot before rendering, then yields again before host checks.
      const queues = jobs.map((): NativePreparationPhases => ({ render: [], seal: [], cancel: [] }));
      const runPhase = async (phase: 'render' | 'seal') => {
        options.signal?.throwIfAborted();
        await measureRecoveryPerformanceStage(runtime, `recovery.native.${phase}`, async () => {
          // Same-platform sessions are shared. User contributes before Project
          // in both passes. Portable renderers must also finish before any seal.
          for (const scope of snapshot.context.scopes) {
            const scoped = queues.filter((_, index) => jobs[index]!.currentScope === scope);
            await mapInstallReads(scoped, async (queue) => {
              for (const step of queue[phase]) {
                options.signal?.throwIfAborted();
                await step();
              }
            }, { signal: options.signal });
          }
        });
      };
      try {
        const ordered = await mapInstallReads(jobs, ({ currentScope, groupTargets }, index) =>
          prepareGroup(currentScope, groupTargets, queues[index]), { signal: options.signal });
        children.splice(0, children.length, ...ordered.filter((child): child is RecoveryPlan => child !== undefined));
        await runPhase('render');
        await runPhase('seal');
      } catch (error) {
        await Promise.allSettled(queues.flatMap((queue) => queue.cancel.map((cancel) => cancel())));
        throw error;
      }
    } else {
      for (const currentScope of snapshot.context.scopes) {
        const scoped = jobs.filter((job) => job.currentScope === currentScope);
        if (batch) {
          const start = children.length;
          const ordered = await mapInstallReads(scoped, (job) => prepareGroup(job.currentScope, job.groupTargets),
            { signal: options.signal });
          children.splice(start, children.length - start, ...ordered.filter((child): child is RecoveryPlan => child !== undefined));
        } else for (const job of scoped) await prepareGroup(job.currentScope, job.groupTargets);
      }
    }
    if (staticNoopCandidates.size > 0) {
      const groupedNoops = new Map<string, { currentScope: Scope; platform: PlatformName; items: JointPlacement[] }>();
      for (const item of staticNoopCandidates) {
        if (item.target === 'generic') continue;
        const key = `${item.scope}\0${item.target}`;
        let group = groupedNoops.get(key);
        if (!group) {
          group = { currentScope: item.scope, platform: item.target, items: [] };
          groupedNoops.set(key, group);
        }
        group.items.push(item);
      }
      for (const { currentScope, platform, items } of groupedNoops.values()) {
        const sourceDemand = currentScope === 'project' ? snapshot.project! : snapshot.user;
        const noopContext = await createScopeContext({
          scope: currentScope,
          cwd: snapshot.context.projectRoot ?? options.cwd,
          env: options.env,
        });
        try {
          const targetResults: RecoveryTarget[] = [];
          const staticHealthyNoopTargets: StaticHealthyNoopTarget[] = [];
          for (const item of items) {
            const actual = currentStatus.scopedObservations!.find((entry) =>
              entry.pluginId === item.pluginId && entry.agent === platform && entry.scope === currentScope)!;
            const contributions = selectedContributions.get(item) ?? item.contributions;
            const requiredBy = [...new Set(contributions.map(({ root }) => root))];
            const relation = contributions.some(({ path: edgePath, scope: contribScope }) =>
              edgePath.length === 1 && contribScope === currentScope) ? 'root' as const : 'dependency' as const;
            const clientProducts = [...new Map(
              actual.bindings!.flatMap((binding) => binding.consumers)
                .map((product) => [product.id, {
                  id: product.id,
                  product: product.product,
                  version: product.version,
                  availability: product.availability,
                  entry: product.entry,
                }] as const),
            ).values()].sort((left, right) => left.id.localeCompare(right.id));
            const footprintPaths: Array<{ path: string; shared?: boolean }> = [];
            for (const binding of actual.bindings!) {
              const layout = await getDeploymentLayout({ cwd: noopContext.executionCwd, env: noopContext.env }, binding);
              footprintPaths.push({ path: path.resolve(layout.packageRoot), shared: false });
              if (binding.route === 'pi-package') {
                footprintPaths.push({ path: path.resolve(layout.activationPath), shared: true });
              } else if (binding.route === 'codex-marketplace') {
                footprintPaths.push({ path: path.resolve(path.join(layout.activationPath, 'config.toml')), shared: true });
              } else if (binding.route === 'claude-marketplace') {
                footprintPaths.push({
                  path: path.resolve(path.join(
                    layout.activationPath,
                    binding.scope.kind === 'project' ? 'settings.local.json' : 'settings.json',
                  )),
                  shared: true,
                });
              }
              const verifiedPerm = verifiedNoopPermissions.get(binding.id);
              if (verifiedPerm) {
                for (const fp of verifiedPerm.footprintPaths) {
                  footprintPaths.push({ path: path.resolve(fp.path), shared: fp.shared });
                }
              }
              const verifiedSupp = verifiedNoopSupplements.get(binding.id);
              if (verifiedSupp?.supplementRoot) {
                for (const fileName of verifiedSupp.fileNames) {
                  footprintPaths.push({ path: path.resolve(verifiedSupp.supplementRoot, fileName), shared: false });
                }
              }
            }
            targetResults.push({
              pluginId: item.pluginId,
              agent: platform,
              scope: currentScope,
              delivery: { kind: 'native', platform },
              execution: 'not-run',
              observation: 'verified',
              content: 'satisfied',
              satisfaction: 'installed',
              blockers: [],
              requiredBy,
              relation,
              contributions,
              ...(actual.reasons?.length ? { reasons: [...actual.reasons] } : {}),
              ...(actual.expectedVersion ? { expectedVersion: actual.expectedVersion } : {}),
              ...(actual.installedVersion ? { installedVersion: actual.installedVersion } : {}),
              ...(actual.installedComponentIds ? { installedComponentIds: [...actual.installedComponentIds] } : {}),
              ...(actual.installedComponentCount !== undefined ? { installedComponentCount: actual.installedComponentCount } : {}),
              ...(actual.deploymentExclusions ? { deploymentExclusions: actual.deploymentExclusions } : {}),
              ...(actual.deploymentObservations ? { deploymentObservations: actual.deploymentObservations } : {}),
            });
            staticHealthyNoopTargets.push({
              pluginId: item.pluginId,
              platform,
              scope: currentScope,
              bindings: actual.bindings!,
              clientProducts,
              footprintPaths,
              expectedDeployments: Object.fromEntries(actual.deploymentObservations!.map((obs) => {
                const verifiedPerm = verifiedNoopPermissions.get(obs.bindingId);
                const verifiedSupp = verifiedNoopSupplements.get(obs.bindingId);
                const cleanSuppDir = verifiedCleanSupplementDirs.get(obs.bindingId);
                return [
                  obs.bindingId,
                  {
                    ...(obs.after.packageVersion !== undefined ? { packageVersion: obs.after.packageVersion } : {}),
                    ...(obs.after.packageContentDigest !== undefined ? { packageContentDigest: obs.after.packageContentDigest } : {}),
                    ...(obs.after.packageInputDigest !== undefined ? { packageInputDigest: obs.after.packageInputDigest } : {}),
                    ...(obs.after.nativePackageContentDigest !== undefined ? { nativePackageContentDigest: obs.after.nativePackageContentDigest } : {}),
                    ...(verifiedPerm ? { permissions: verifiedPerm.evidence } : {}),
                    ...(verifiedSupp ? {
                      supplement: {
                        inputDigest: verifiedSupp.inputDigest,
                        outputDigest: verifiedSupp.outputDigest,
                        fileNames: verifiedSupp.fileNames,
                        ...(verifiedSupp.supplementRoot ? { supplementRoot: verifiedSupp.supplementRoot } : {}),
                        ...(verifiedSupp.physicalKey ? { physicalKey: verifiedSupp.physicalKey } : {}),
                      },
                    } : {}),
                    ...(cleanSuppDir ? { cleanSupplementDir: cleanSuppDir } : {}),
                  },
                ];
              })),
            });
          }
          const noopReceipt: RecoveryReceipt = {
            schemaVersion: 1,
            kind: 'aw-recovery',
            scope: currentScope,
            command: 'sync',
            ok: true,
            intent: intentReceipt(savedIntent(currentScope)),
            requestedRoots: [...new Set(items.map((item) => item.pluginId))],
            requestedTargets: targetResults.map(({ pluginId, agent, scope: targetScope, delivery }) => ({
              pluginId, agent, scope: targetScope, delivery,
            })),
            selection: { agents: [platform], origin: 'argument', preferences: sourceDemand.preferences.state },
            blockers: [],
            errors: [],
            targetResults,
            remainingTargets: [],
            recoveryActions: [],
            declarationChanged: false,
            preferencesChanged: false,
            configChanged: false,
            outputsMayHaveChanged: false,
          };
          children.push({
            command: 'sync',
            options: {
              ...executionOptions,
              scope: currentScope,
              targets: [platform],
              all: false,
              sharedReferenceView,
              cwd: snapshot.context.projectRoot ?? options.cwd,
              exactTargets: items.map((item) => ({ pluginId: item.pluginId, agent: platform })),
              boundGraph: graph,
            },
            receipt: noopReceipt,
            plannedImpact: { declaration: false, preferences: false, config: false, outputs: false },
            changes: [],
            warnings: [],
            demand: sourceDemand,
            context: noopContext,
            originalIntent: observationEvidence(savedIntent(currentScope)),
            preferencesEvidence: observationEvidence(snapshot.user.preferences),
            nativeGroups: [],
            staticHealthyNoopTargets,
            portableGroups: [],
            portableProtectionGroups: [],
            portableResidues: [],
            sourceRefreshes: [],
            sourceRefreshFailures: [],
            runtime: { ...runtime, batchInstallPlatform: platform },
            blockExecution: false,
          });
        } catch (error) {
          await noopContext.dispose();
          throw error;
        }
      }
    }
    for (const currentScope of snapshot.context.scopes) {
      const scoped = children.filter((child) => child.options.scope === currentScope);
      const hasStaticNoops = scoped.some((child) => (child.staticHealthyNoopTargets?.length ?? 0) > 0);
      if (!hasStaticNoops && (!batch || scoped.length < 2)) continue;
      if (scoped.length === 0) continue;
      const first = scoped[0]!;
      await checkFootprints({ ...first, changes: [],
        nativeGroups: scoped.flatMap((child) => child.nativeGroups),
        staticHealthyNoopTargets: scoped.flatMap((child) => child.staticHealthyNoopTargets ?? []),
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
          if (!hasProjectSupplementRenderer(placement.target, placement.plugin.manifest)
            && surface.extensionKinds.length > 0 && surface.components.every((component) =>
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
    const removedByPolicy = (item: { pluginId: string; agent: AgentId | null }): boolean => item.agent !== null
      && options.retireUnselectedTargets === true && (!snapshot.preferences!.targets.includes(item.agent)
        || snapshot.preferences!.exclusions.some((entry) => entry.plugin === item.pluginId && entry.target === item.agent));
    const retire = currentStatus.extraObserved.filter((item) => item.agent !== null && !requiredNativeActivation(item) && (
      removedByPolicy(item) || command === 'uninstall' && explicitlyRemoves(item)
      || selected.some((placement) => usesSharedProvider(placement.target)
        && placement.pluginId === item.pluginId && placement.target === item.agent && placement.scope !== item.scope
        && (item.delivery?.kind !== 'agent-skills' || (item.backend as { logicalIdentity?: string } | undefined)?.logicalIdentity === placement.plugin.catalogLogicalIdentity))
    ));
    // An excluded declaration retains its observed physical position in the
    // frozen status graph. Policy cleanup still requires exact AW ownership.
    for (const item of currentStatus.scopedObservations ?? []) {
      if (removedByPolicy(item) && ownsOutput(item) && !requiredNativeActivation(item)) retire.push(item);
    }
    if (snapshot.project) {
      const surplusCandidates = (currentStatus.projectSkillProviders ?? []).flatMap((provider) => {
        if (provider.projectCopy !== 'owned' || !providerChecks.some((check) => check.pluginId === provider.pluginId
          && check.target === provider.target && check.sourceIdentity === provider.sourceIdentity)) return [];
        const position = { pluginId: provider.pluginId, agent: provider.target, scope: 'project' as const };
        return ownsOutput(position) ? [{ provider, position, key: targetKey(position) }] : [];
      });
      const retiringSurplus = new Set(surplusCandidates.map((entry) => entry.key));
      let changed = true;
      while (changed) {
        changed = false;
        for (const entry of surplusCandidates) {
          if (!retiringSurplus.has(entry.key)) continue;
          if (retainedConsumerFor(entry.position, retiringSurplus)) {
            retiringSurplus.delete(entry.key);
            changed = true;
          }
        }
      }
      for (const { provider, position, key } of surplusCandidates) {
        if (retiringSurplus.has(key)) {
          joint.providerRetirements.add(key);
          retire.push({ ...position, delivery: provider.target === 'generic' ? { kind: 'agent-skills', provider: 'aw', agentId: 'generic' }
            : { kind: 'native', platform: provider.target }, observation: 'verified' });
          continue;
        }
        const placement = selected.find((item) => item.pluginId === provider.pluginId
          && item.target === provider.target && item.scope === 'user');
        if (!placement || !inheritedSkills.has(placement)) {
          for (let index = providerChecks.length - 1; index >= 0; index--) {
            const check = providerChecks[index]!;
            if (check.pluginId === provider.pluginId && check.target === provider.target
              && check.sourceIdentity === provider.sourceIdentity) providerChecks.splice(index, 1);
          }
        }
      }
    }
    for (const item of currentStatus.observedTargets ?? []) {
      if (ownsOutput(item) && !requiredNativeActivation(item) && selected.some((placement) => (usesSharedProvider(placement.target)
        || command === 'uninstall' && item.scope === scope
          && (placement.scope === 'user' || previousUserProvided(placement.pluginId, placement.target)))
        && placement.pluginId === item.pluginId
        && placement.target === item.agent && placement.scope !== item.scope)
        && !demand.placements.some((placement) => placement.pluginId === item.pluginId
          && placement.target === item.agent && placement.scope === item.scope)) {
        retire.push(item);
        if (item.agent && !usesSharedProvider(item.agent)) joint.providerRetirements.add(targetKey(item));
      }
    }
    // A removed declaration is still present in the observed snapshot, so include its exact old outputs.
    if (command === 'uninstall') for (const item of [
      ...(currentStatus.observedTargets ?? []), ...currentStatus.extraObserved,
    ]) {
      const automatic = automaticRetirements.some((candidate) => candidate.pluginId === item.pluginId
        && candidate.target === item.agent && candidate.scope === item.scope);
      const unknownClaudeProject = item.agent === 'claude' && item.scope === 'project'
        && ('deploymentObservations' in item && item.deploymentObservations?.some(({ after }) =>
          after.scopeRegistration === 'unknown' || after.registration === 'unknown') === true
          || 'blockers' in item && item.blockers?.some(({ code }) => code === 'nativeObservationFailed') === true);
      if (!automatic && !explicitlyRemoves(item)
        || !ownsOutput(item) && !unknownClaudeProject || !targets.includes(item.agent!)
        || !options.force && requiredNativeActivation(item)
        || !options.force && demand.placements.some((placement) => placement.pluginId === item.pluginId
          && placement.target === item.agent && placement.scope === item.scope)) continue;
      retire.push(item);
    }
    if (command === 'uninstall' && snapshot.project && scope === 'project' && !options.commandOutputsOnly) {
      const observedProjectCopies = [...(currentStatus.observedTargets ?? []), ...currentStatus.extraObserved];
      const uninstallSurplusCandidates = demand.placements.flatMap((placement) => {
        if (placement.scope !== 'user' || !targets.includes(placement.target)) return [];
        if (demand.placements.some((other) => other.pluginId === placement.pluginId
          && other.target === placement.target && other.scope === 'project')) return [];
        const reachableFromSwitch = selected.some((replacement) => replacement.scope === 'user' && replacement.target === placement.target
          && (replacement === placement || dependencyGraph.providers(replacement).has(placement)));
        const reachableFromRemovedRoot = !options.keepDependencies && demand.complete && (
          previousDemand.placements.some((item) => item.pluginId === placement.pluginId
            && item.target === placement.target && item.scope === 'user'
            && item.contributions.some((entry) => explicitlyRemoves({ pluginId: entry.root, agent: placement.target, scope: entry.scope })))
          || previousDemand.placements.some((item) => item.scope === 'project' && item.target === placement.target
            && item.contributions.some((entry) => explicitlyRemoves({ pluginId: entry.root, agent: placement.target, scope: entry.scope }))
            && dependencies(item.pluginId)?.includes(placement.pluginId))
        );
        if (!reachableFromSwitch && !reachableFromRemovedRoot) return [];
        const position = { pluginId: placement.pluginId, agent: placement.target, scope: 'project' as const };
        if (!ownsOutput(position) || requiredNativeActivation(position)) return [];
        if (placement.contributions.some((entry) => entry.scope === 'project')
          && !selected.includes(placement) && !observedProviderReady(placement)) return [];
        const existingItem = observedProjectCopies.find((entry) => entry.pluginId === position.pluginId
          && entry.agent === position.agent && entry.scope === 'project');
        if (usesSharedProvider(placement.target)) {
          if (placement.target !== 'generic') return [];
          const observedIdentity = existingItem?.backend && !Array.isArray(existingItem.backend)
            && typeof existingItem.backend === 'object' && 'logicalIdentity' in existingItem.backend
            ? (existingItem.backend as { logicalIdentity?: string }).logicalIdentity : undefined;
          const currentPortable = observedIdentity !== undefined
            ? observedIdentity === placement.plugin.catalogLogicalIdentity
            : liveTargets.some((entry) => entry.pluginId === position.pluginId
              && entry.agent === position.agent && entry.scope === 'project');
          if (!currentPortable) return [];
        } else {
          const info = currentStatus.projectSkillProviders?.find((entry) => entry.pluginId === placement.pluginId
            && entry.target === placement.target && entry.sourceIdentity === placement.plugin.sourceIdentity);
          if (info && info.projectCopy !== 'owned') return [];
          const projectObs = currentStatus.scopedObservations?.find((entry) => entry.pluginId === position.pluginId
            && entry.agent === position.agent && entry.scope === 'project');
          if (!info && projectObs?.deploymentObservations?.some(({ after }) => projectCopyOwnership(after) === 'blocked')) return [];
        }
        return [{ placement, position, existingItem, key: targetKey(position) }];
      });
      const retiringSurplus = new Set(uninstallSurplusCandidates.map((entry) => entry.key));
      let changed = true;
      while (changed) {
        changed = false;
        for (const entry of uninstallSurplusCandidates) {
          if (!retiringSurplus.has(entry.key)) continue;
          if (retainedConsumerFor(entry.position, retiringSurplus)) {
            retiringSurplus.delete(entry.key);
            changed = true;
          }
        }
      }
      for (const { placement, position, existingItem, key } of uninstallSurplusCandidates) {
        if (!retiringSurplus.has(key)) continue;
        retire.push(existingItem ?? { ...position, delivery: placement.target === 'generic'
          ? { kind: 'agent-skills', provider: 'aw', agentId: 'generic' }
          : { kind: 'native', platform: placement.target }, observation: 'verified' });
      }
    }
    if (command === 'uninstall' && snapshot.project) {
      const retiringKeys = new Set(retire.filter((entry) => entry.agent !== null)
        .map((entry) => targetKey({ pluginId: entry.pluginId, agent: entry.agent!, scope: entry.scope })));
      for (const item of retire) {
        if (item.scope !== 'project' || !item.agent || usesSharedProvider(item.agent)) continue;
        const key = targetKey({ pluginId: item.pluginId, agent: item.agent, scope: item.scope });
        if (joint.providerRetirements.has(key)) continue;
        const replacement = demand.placements.find((placement) => placement.pluginId === item.pluginId
          && placement.target === item.agent && placement.scope === 'user');
        if (!replacement) continue;
        const hasDeclaredConsumer = replacement.contributions.some((entry) => entry.scope === 'project');
        const hasRetainedConsumer = !hasDeclaredConsumer && liveConsumers.some((consumer) => {
          if (consumer.scope !== 'project' || consumer.agent !== item.agent || retiringKeys.has(targetKey(consumer))) return false;
          if (consumer.nativePackage?.sourceIdentity && replacement.plugin.sourceIdentity
            && consumer.nativePackage.sourceIdentity !== replacement.plugin.sourceIdentity) return false;
          const closure = consumer.dependencies === undefined ? dependencies(consumer.pluginId) : consumer.dependencies;
          return Boolean(closure?.includes(item.pluginId)
            || closure === null && parsePluginId(consumer.pluginId).sourceId === parsePluginId(item.pluginId).sourceId);
        });
        if (hasDeclaredConsumer || hasRetainedConsumer) joint.providerRetirements.add(key);
      }
    }
    const deploymentBlocked = children.some((child) => child.blockExecution
      || child.receipt.targetResults.some((item) => item.blockers.length));
    if (!plan.blockExecution && (!deploymentBlocked || (batch && !options.retireUnselectedTargets))) {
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
      // Grok compares the full host inventory while retiring a package. Group
      // independent User removals before any member can mutate that inventory.
      const grokBatches = new Map<string, typeof orderedRetirements>();
      const cleanupBatches: Array<typeof orderedRetirements> = [];
      for (const item of orderedRetirements) {
        if (command !== 'uninstall' || item.agent !== 'grok' || item.scope !== 'user'
          || !explicitlyRemoves(item) || joint.providerRetirements.has(targetKey({ ...item, agent: 'grok' }))
          || dependencies(item.pluginId)?.length !== 0
          || orderedRetirements.some((consumer) => consumer !== item && consumer.agent === 'grok'
            && dependencies(consumer.pluginId)?.includes(item.pluginId))) {
          cleanupBatches.push([item]);
          continue;
        }
        const source = parsePluginId(item.pluginId).sourceId!;
        const existing = grokBatches.get(source);
        if (existing) existing.push(item);
        else {
          const batch = [item];
          grokBatches.set(source, batch);
          cleanupBatches.push(batch);
        }
      }
      for (const selectedCleanup of cleanupBatches) {
        const item = selectedCleanup[0]!;
        if (!item.agent) continue;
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
        const cleanup = await prepareChild('cleanup', selectedCleanup.map(({ pluginId }) => pluginId), { ...options,
          ordinaryNativeRemoval, sharedReferenceView,
          scope: item.scope, cwd: snapshot.context.projectRoot ?? options.cwd, targets: [item.agent], all: false,
          // Refresh preserves legacy outputs, but a reviewed retirement must check the complete owned copy.
          // Ordinary remove's force bypasses dependencies, never ownership checks.
          existingOnly: false, force: false, exactTargets: undefined, demandOverride: cleanupDemand }, runtime, { catalogReadScope, nativeObservationBatch });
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
    // can change its marketplace descriptor or command-package review.
    const nativeGroups = children.flatMap((child) => child.nativeGroups.map((group) => ({ child, group })));
    const platforms = [...new Set(nativeGroups.map(({ group }) => group.platform))];
    const retained = (child: RecoveryPlan) => child.nativeGroups.flatMap(({ preview }) =>
      preview.operationPlan?.actions.filter((action) => action.kind === 'retainManagedCommandPackage').map((action) => action.pluginId) ?? []);
    const refresh = async (platform: typeof platforms[number]) => {
      const peers = nativeGroups.filter(({ group }) => group.platform === platform);
      for (const { child, group } of peers) {
        const crossScope = children.filter((sibling) => sibling.options.scope !== child.options.scope);
        const deployments = group.preview.operationPlan?.deploymentPlans;
        const hasDeployments = Boolean(deployments?.length);
        const sharedPackage = crossScope.some((sibling) => retained(sibling).some((id) => group.pluginIds.includes(id))
          || retained(child).some((id) => sibling.receipt.requestedRoots.includes(id))
          || sibling.nativeGroups.some((peer) => peer.preview.operationPlan?.deploymentPlans?.some((other) =>
            deployments?.some((current) => current.binding.physicalKey === other.binding.physicalKey
              && (current.evidence.retainPackage || other.evidence.retainPackage)))));
        const sealedSingle = hasDeployments && deployments!.every((deployment) =>
            deployment.operation === 'ensure' || group.command === 'cleanup' && (deployment.operation === 'remove' || deployment.operation === 'cleanup'))
          && !child.blockExecution && child.receipt.targetResults.every((target) => target.blockers.length === 0);
        const sharedMarketplace = (platform === 'both' || platformPlacementPolicy(platform).usesSharedMarketplace)
          && (peers.length > 1 || !sealedSingle)
          && (group.command !== 'cleanup' || hasDeployments);
        const sharedPermissions = isPermissionHost(platform) && peers.length > 1
          && (group.command !== 'cleanup' || hasDeployments);
        if (sharedPackage || sharedMarketplace || sharedPermissions
          || group.preview.operationPlan && nativeObservationBatch
            && group.preview.nativePreviewEpoch !== nativeObservationBatch.writeEpoch) {
          await refreshRecoveryNativePreviews(child, catalogReadScope, options.signal, [group], nativeObservationBatch, true);
        }
      }
    };
    if (batch) await mapInstallReads(platforms, refresh, { signal: options.signal });
    else for (const platform of platforms) await refresh(platform);
    // Binding chooses a position, never ownership of the bytes there. Attach a
    // physical conflict only to the provider and consumers that reach it.
    const safetyBlocks = new Map<string, RecoveryDiagnostic[]>();
    for (const provider of providerChecks) {
      const info = currentStatus.projectSkillProviders?.find((entry) =>
        entry.pluginId === provider.pluginId && entry.target === provider.target && entry.sourceIdentity === provider.sourceIdentity);
      if (!info) continue;
      const user = currentStatus.scopedObservations?.find((entry) => entry.pluginId === provider.pluginId
        && entry.agent === provider.target && entry.scope === 'user');
      const project = currentStatus.scopedObservations?.find((entry) => entry.pluginId === provider.pluginId
        && entry.agent === provider.target && entry.scope === 'project');
      const protect = (issue: RecoveryDiagnostic, scope: Scope) => {
        const key = targetKey({ pluginId: provider.pluginId, agent: provider.target, scope: 'user' });
        const existing = safetyBlocks.get(key) ?? [];
        existing.push({ ...issue, pluginId: provider.pluginId, subject: { ...issue.subject, pluginId: provider.pluginId, target: provider.target, scope } });
        safetyBlocks.set(key, existing);
      };
      const protectedOwnership = (target: RecoveryTarget | undefined) => target?.deploymentObservations?.some(({ after }) =>
        after.ownership === 'foreign' || after.ownership === 'shared' || after.ownership === 'unknown');
      if (protectedOwnership(user)) {
        const issue = user?.blockers.find((entry) => entry.code === 'exclusiveOwnerEvidenceInvalid') ?? user?.blockers[0];
        protect(issue ?? diagnostic('deploymentOwnershipConflict', '个人依赖输出的归属无法安全确认。'), 'user');
      }
      if (info.projectCopy === 'blocked') {
        protect(project?.blockers[0] ?? diagnostic('projectSkillProviderConflict', '项目副本或宿主观察阻止复用个人依赖。'), 'project');
      }
    }
    let unattachedSafetyBlock = false;
    if (safetyBlocks.size) {
      const attached = new Set<string>();
      for (const child of children.filter((child) => child.command !== 'cleanup')) {
        for (const target of child.receipt.targetResults) {
          const ownKey = targetKey(target);
          const own = safetyBlocks.get(ownKey) ?? [];
          if (own.length) attached.add(ownKey);
          const inherited = [...dependencyGraph.providers({ pluginId: target.pluginId, target: target.agent, scope: target.scope })]
            .flatMap((provider) => {
              const key = targetKey({ ...provider, agent: provider.target });
              const issues = safetyBlocks.get(key) ?? [];
              if (issues.length) attached.add(key);
              return issues;
            });
          for (const issue of [...own, ...inherited]) if (!target.blockers.some((entry) =>
            entry.code === issue.code && entry.subject?.scope === issue.subject?.scope && entry.pluginId === issue.pluginId)) {
            target.blockers.push(issue);
          }
        }
      }
      for (const [key, issues] of safetyBlocks) {
        if (attached.has(key)) continue;
        unattachedSafetyBlock = true;
        for (const issue of issues) if (!plan.receipt.blockers.some((entry) =>
          entry.code === issue.code && entry.subject?.scope === issue.subject?.scope && entry.pluginId === issue.pluginId)) {
          plan.receipt.blockers.push(issue);
        }
      }
    }
    const preparedNativeTargets = children.flatMap((child) => child.receipt.targetResults)
      .filter((target) => target.delivery?.kind === 'native');
    const failedProviders = new Map(preparedNativeTargets.filter((target) => target.blockers.length > 0)
      .map((target) => [targetKey(target), target]));
    const prerequisitesFor = indexProviderSteps(graph, activationOnlyTargets);
    if (failedProviders.size) for (const target of preparedNativeTargets) {
      const prerequisites = new Set(prerequisitesFor(providerKey(target.agent, target.scope, target.pluginId)));
      for (const dependency of prerequisites) {
        for (const step of prerequisitesFor(dependency.key)) prerequisites.add(step);
        const provider = failedProviders.get(targetKey({ pluginId: dependency.pluginId, agent: dependency.target, scope: dependency.physicalScope }));
        if (!provider) continue;
        for (const blocker of provider.blockers) {
          const subject = { pluginId: blocker.pluginId ?? provider.pluginId, target: provider.agent, scope: provider.scope, ...blocker.subject };
          if (!target.blockers.some((entry) => entry.code === blocker.code
            && entry.subject?.pluginId === subject.pluginId && entry.subject.target === subject.target && entry.subject.scope === subject.scope
            && entry.subject.field === subject.field && entry.detail?.path === blocker.detail?.path)) {
            target.blockers.push({ ...blocker, pluginId: subject.pluginId, subject });
          }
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
    if (genericPublications.length || genericPreparationErrors.size || (command !== 'uninstall' && !options.existingOnly && commandPackagePlatforms.size)) {
      const genericTargets = children.flatMap((child) => child.receipt.targetResults)
        .filter((target) => target.agent === 'generic' && target.delivery?.kind === 'agent-skills');
      for (const target of genericTargets) {
        const code = genericPreparationErrors.get(target.pluginId);
        if (code && !target.blockers.some((entry) => entry.code === code)) target.blockers.push(diagnostic(code));
      }
      const nonCleanupTargets = children.filter((child) => child.command !== 'cleanup')
        .flatMap((child) => child.receipt.targetResults);
      const targetsByKey = new Map(nonCleanupTargets.map((target) => [targetKey(target), target]));
      const isTransitivelyUnblocked = (target: RecoveryTarget): boolean => {
        if (target.blockers.length > 0) return false;
        const prerequisites = new Set(prerequisitesFor(providerKey(target.agent, target.scope, target.pluginId)));
        for (const step of prerequisites) {
          for (const next of prerequisitesFor(step.key)) prerequisites.add(next);
          const dep = targetsByKey.get(targetKey({ pluginId: step.pluginId, agent: step.target, scope: step.physicalScope }));
          if (dep && dep.blockers.length > 0) return false;
        }
        return true;
      };
      const shrunkPluginIds = new Set<string>();
      const scheduledRepreparePlugins: Array<{
        plugin: typeof preparedPlacements[number]['plugin'];
        scheduledPlatforms: AgentId[];
      }> = [];
      const updatedGenericPublications = new Map(genericPublications.map((entry) => [entry.action.pluginId, entry]));
      const packageCache = runtime.packagePreparationCache ?? getCommandPackagePreparationCache(runtime.preparedArtifactRenderResults!);
      if (command !== 'uninstall' && !options.existingOnly) {
        for (const [pluginId, plannedPlatforms] of [...commandPackagePlatforms.entries()]) {
          const healthyPlatforms = plannedPlatforms.filter((platform) =>
            nonCleanupTargets.some((target) => target.pluginId === pluginId && target.agent === platform && isTransitivelyUnblocked(target)));
          if (healthyPlatforms.length === plannedPlatforms.length) continue;
          const plugin = preparedPlacements.find((item) => item.pluginId === pluginId)?.plugin;
          if (!plugin) continue;
          shrunkPluginIds.add(pluginId);
          commandPackagePlatforms.set(pluginId, healthyPlatforms);
          const packageId = getCommandPackageId(managedCommandProducerIdentity({ plugin }));
          await invalidatePreparedLifecycleCommandPackage(packageCache, packageId);
          const healthyGeneric = healthyPlatforms.includes('generic');
          const healthySkippedNative = healthyPlatforms.filter((platform) =>
            platform !== 'generic'
            && [...staticNoopCandidates].some((item) => item.pluginId === pluginId && item.target === platform));
          const scheduledPlatforms: AgentId[] = [
            ...(healthyGeneric ? ['generic' as const] : []),
            ...healthySkippedNative,
          ];
          if (scheduledPlatforms.length > 0) {
            scheduledRepreparePlugins.push({ plugin, scheduledPlatforms });
          } else {
            updatedGenericPublications.delete(pluginId);
          }
        }
      }
      if (shrunkPluginIds.size > 0) {
        const cwd = snapshot.context.projectRoot ?? context.executionCwd;
        const referencePlugins = [...snapshot.user.plugins, ...snapshot.project?.plugins ?? []];
        const packageContext = {
          ...runtime,
          packagePreparationCache: packageCache,
          managedCommandProducerCache: runtime.managedCommandProducerCache ?? new Map(),
          env: context.env, referencePlugins, catalogReadScope, nativeObservationBatch, signal: options.signal,
        };
        if (scheduledRepreparePlugins.length > 0) {
          const reprepared = await mapInstallReads(scheduledRepreparePlugins, async ({ plugin, scheduledPlatforms }) => {
            const id = plugin.pluginId!;
            const platforms = commandPackagePlatforms.get(id)!;
            const representativePlatform = scheduledPlatforms.includes('generic') ? 'generic' : scheduledPlatforms[0]!;
            try {
              const { actions } = await prepareLifecycleCommandPackage({
                plugin, platform: representativePlatform, platforms, cwd, context: packageContext, removing: false,
              });
              const action = actions.find((entry) => entry.kind === 'syncManagedCommandPackage');
              if (action) {
                return {
                  action,
                  plugin,
                  dependencies: dependencies(id) ?? [],
                  platforms: scheduledPlatforms,
                };
              }
            } catch (error) {
              if (recoveryInterruptionCode(error, options.signal)) throw error;
              const code = errorCode(error, 'commandPackagePreparationFailed');
              for (const target of nonCleanupTargets.filter((item) =>
                item.pluginId === id && scheduledPlatforms.includes(item.agent))) {
                if (!target.blockers.some((entry) => entry.code === code)) target.blockers.push(diagnostic(code));
              }
            }
          }, { signal: options.signal });
          for (const { plugin } of scheduledRepreparePlugins) updatedGenericPublications.delete(plugin.pluginId!);
          for (const entry of reprepared) {
            if (entry) updatedGenericPublications.set(entry.action.pluginId, entry);
          }
        }
        for (const child of children) {
          if (child.command === 'cleanup') continue;
          const affectedGroups = child.nativeGroups.filter((group) =>
            group.preview.operationPlan?.actions.some((action) =>
              action.kind === 'syncManagedCommandPackage' && shrunkPluginIds.has(action.pluginId)));
          if (!affectedGroups.length) continue;
          await refreshRecoveryNativePreviews(child, catalogReadScope, options.signal, affectedGroups, nativeObservationBatch, false);
          const refreshedToolChanges = child.nativeGroups.flatMap((group) =>
            group.preview.operationPlan ? operationPlanNativeToolChanges(group.preview.operationPlan) : []);
          child.receipt.nativeToolChanges = refreshedToolChanges.length ? refreshedToolChanges : undefined;
        }
        const activeGeneric = [...updatedGenericPublications.values()].filter(({ action, platforms }) => {
          const allowed = commandPackagePlatforms.get(action.pluginId) ?? [];
          const targetPlatforms: readonly AgentId[] = platforms?.length ? platforms : ['generic'];
          return targetPlatforms.some((platform) => allowed.includes(platform)
            && nonCleanupTargets.some((target) => target.pluginId === action.pluginId && target.agent === platform && isTransitivelyUnblocked(target)));
        });
        if (activeGeneric.length > 0) {
          const reviewedSources = [snapshot.user, snapshot.project].flatMap((scope) =>
            scope?.catalogOperationContext?.generationSet.sources ?? []);
          runtime.scheduledCommandPackages = scheduleGenericCommandPackages(activeGeneric, cwd, context.env,
            packageContext, reviewedSources);
          plan.genericCommandPublications = activeGeneric.map(({ action }) => action);
        } else {
          if (runtime.scheduledCommandPackages) runtime.scheduledCommandPackages.targets = [];
          plan.genericCommandPublications = [];
        }
      } else {
        const scheduled = runtime.scheduledCommandPackages;
        if (scheduled) {
          const isScheduledReady = (pluginId: string, platforms: readonly AgentId[]): boolean =>
            nonCleanupTargets.some((target) =>
              target.pluginId === pluginId && platforms.includes(target.agent) && isTransitivelyUnblocked(target));
          scheduled.targets = scheduled.targets.filter(({ pluginId, platforms }) => isScheduledReady(pluginId, platforms));
          plan.genericCommandPublications = genericPublications
            .filter(({ action, platforms }) => isScheduledReady(action.pluginId, platforms?.length ? platforms : ['generic']))
            .map(({ action }) => action);
        }
      }
    }
    finalizePreparedPlatformRebuildSession(runtime.preparedArtifactRenderResults!);
    plan.sourceRefreshes = [...new Map(children.flatMap((child) => child.sourceRefreshes).map((item) => [item.sourceId, item])).values()];
    plan.sourceRefreshFailures = [...new Map(children.flatMap((child) => child.sourceRefreshFailures).map((item) => [item.sourceId, item])).values()];
    plan.changes.push(...children.flatMap((child) => child.changes));
    plan.warnings.push(...children.flatMap((child) => child.warnings));
    plan.plannedImpact.outputs = children.some((child) => child.plannedImpact.outputs)
      || plan.genericCommandPublications?.some((action) => !action.keepRevision) === true
      || plan.standaloneCommands?.entries.some(({ action }) => action.kind === 'removeManagedCommandPackage' || !action.keepRevision) === true;
    plan.receipt = mergeReceipts(plan, children.map((child) => child.receipt));
    const removalTargets = children.filter((child) => child.command === 'cleanup').flatMap((child) => child.receipt.requestedTargets);
    const removalDependencies = new Map<string, string[]>();
    for (const target of removalTargets) {
      if (removalDependencies.has(target.pluginId)) continue;
      const deps = dependencies(target.pluginId);
      if (deps?.length) removalDependencies.set(target.pluginId, deps);
    }
    plan.actionGraph = projectRecoveryActionGraph(graph, plan.receipt.targetResults, {
      command, scope, configApply: options.existingOnly, observations: currentStatus.scopedObservations ?? [],
      operationPlans: children.flatMap((child) => child.nativeGroups.flatMap((group) => group.preview.operationPlan ?? [])),
      surplusCopies: children.filter((child) => child.command === 'cleanup').flatMap((child) =>
        child.receipt.requestedTargets.filter((target) => joint.providerRetirements.has(targetKey(target)))),
      activationOnlyTargets, rebuildTargets, previousGraph: previous?.graph, portableGroups: children.flatMap((child) => child.portableGroups),
      removalTargets, removalDependencies,
      sourceCandidates: plan.sourceRefreshes.map((source) => ({ ...source, requiresConfirmation: true })),
      commandPackages: [
        ...(plan.standaloneCommands?.entries ?? []).map(({ action, dependencies }) => ({
          pluginId: action.pluginId, selector: action.pluginId, packageId: getCommandPackageId(action.producer), dependencies,
          action: action.kind === 'removeManagedCommandPackage' ? 'remove' as const : action.keepRevision ? 'keep-revision' as const : 'sync' as const,
        })),
        ...(runtime.scheduledCommandPackages?.targets ?? []).map(({ pluginId, keepRevision, scope, platforms, packageId, dependencies }) => ({
          selector: pluginId, pluginId, scope, platforms, packageId, dependencies, action: keepRevision ? 'keep-revision' as const : 'sync' as const,
        })),
        ...(plan.portableCommandWithdrawals ?? []).map(({ pluginId, selector, packageId }) => ({
          pluginId, selector, packageId, action: 'remove' as const, portableWithdrawal: true as const,
        })),
      ],
    });
    plan.actionGraph = sealExecutionGraph(plan.actionGraph, children, runtime.awHomeMutationToken);
    for (const node of plan.actionGraph.nodes) {
      if (node.kind !== 'unit-mutation' || !node.crossScopeLevel) continue;
      const target = plan.receipt.targetResults.find((entry) => entry.pluginId === node.subject.pluginId
        && entry.agent === node.subject.target && entry.scope === node.subject.scope);
      if (target) target.crossScopeLevel = node.crossScopeLevel;
    }
    const uninstallReplacementBlocked = command === 'uninstall'
      && children.some((child) => child.command !== 'cleanup'
        && (child.blockExecution || child.receipt.targetResults.some((item) => item.blockers.length > 0)));
    if (isInstallConfigBlocked(plan.receipt) || uninstallReplacementBlocked || unattachedSafetyBlock && !children.length) {
      // Do not commit proposed requirements (or activate a first-install source)
      // when no selected deployment can proceed until configuration is repaired.
      plan.blockExecution = true;
      plan.plannedImpact.declaration = false;
      plan.plannedImpact.outputs = false;
      plan.changes = [];
    }
    if (retriesFromRequestedRoots(plan.receipt) && plan.receipt.remainingTargets.length) plan.receipt.recoveryActions = formatRecoveryFrontier(deriveReceiptRecoveryFrontier(plan.receipt));
    return plan;
  } catch (error) { await context.dispose(); throw error; }
}
