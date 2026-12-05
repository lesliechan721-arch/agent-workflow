import path from 'node:path';

import type { PlatformName, Scope } from '../types.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import { flattenStatusTargets, statusTargetActivation, statusTargetIntent,
  statusTargetOwnershipState, statusTargetSharedNative, type StatusScopedTarget,
  type StatusTargetRevision, type StatusV8Payload, type StatusV8PluginSummary } from './status-projection.js';
import type { RecoveryTarget } from '../recovery/receipt.js';
import { providerKey } from '../lifecycle/bound-graph.js';
import { assessmentSummary, type ProviderAssessment, type RootSummaryState,
  type RootTargetStatus, type StatusCounts, type StatusReport } from '../lifecycle/status-evaluator.js';
import { projectDeploymentNotices } from '../commands/public-lifecycle-result.js';
import { isDeliveryNoticeCode, projectComponentDelivery, type ComponentDelivery } from '../output/component-delivery.js';
import type { Diagnostic } from '../output/public-result.js';
import { hasActualScopeEvidence, isHealthyActiveSource, type PluginDependencyOverviewViewModel,
  type SourceHealthViewModel } from './model.js';
import type { CatalogSourceGenerationViewModel, RetirementSourceChecks } from './catalog-generation.js';

export type InventoryState = 'blocked' | 'unknown' | 'pending' | 'ready' | 'notApplicable';

export interface InventoryTarget extends ComponentDelivery {
  platform?: PlatformName;
  scope: Scope;
  location: 'scope' | 'sharedUser';
  state: InventoryState;
  assessment?: ProviderAssessment;
  expectedVersion?: string;
  installedVersion?: string;
  reasonCodes: string[];
  agent?: AgentId;
  delivery?: 'native' | 'agent-skills';
  observation?: 'known' | 'unknown';
  actual?: boolean;
  deliveryNotices?: Diagnostic[];
}

export interface InventoryDependency {
  pluginId: string;
  displayName: string;
  targets: InventoryTarget[];
}

export interface InventoryRoot {
  scope?: Scope;
  pluginId: string;
  sourceId: string;
  displayName: string;
  section: 'declared' | 'extraInstalled';
  state: InventoryState;
  targets: InventoryTarget[];
  dependencies: InventoryDependency[];
  agentResults?: Array<Pick<RecoveryTarget, 'agent' | 'delivery' | 'blockers' | 'reasons' | 'observation' | 'content'> & ComponentDelivery>;
  blockers?: Array<{ code: string; message: string }>;
  sourceState?: string;
  retirementCandidate?: true;
  sourceUnavailable?: true;
}

export interface ScopedInventoryViewModel {
  scope: Scope;
  projectRoot?: string;
  projectName?: string;
  declarationState: 'ready' | 'absent' | 'invalid' | 'unavailable' | 'notProject';
  preferenceState: string;
  selectedAgents: AgentId[];
  declaredRoots: InventoryRoot[];
  extraInstalledRoots: InventoryRoot[];
  syncTargets: Array<{ pluginId: string; agent: AgentId; scope: Scope }>;
  counts: Record<InventoryState, number>;
  targetCounts?: StatusCounts;
  rootCounts?: StatusCounts;
  recoveryActions?: string[];
  errors: Array<{ code: string; message: string }>;
  allSatisfied: boolean | null;
  coverage?: { native: boolean; portable: boolean; scopes?: Scope[] };
}

export interface RecoveryInventoryInput {
  existingTargets?: Array<{ pluginId: string; agent: AgentId; scope: Scope }>;
  observedTargets?: RecoveryTarget[];
  scopedObservations?: RecoveryTarget[];
  statusReport?: StatusReport;
  recoveryActions?: string[];
  scope: Scope;
  intent: { state: string };
  selection: { agents: AgentId[]; preferences: string };
  inventory: Array<{
    pluginId: string;
    source: string;
    sourceState: string;
    blockers: Array<{ code: string; message: string }>;
    targetResults: RecoveryTarget[];
  }> | null;
  errors: Array<{ code: string; message: string }>;
  allSatisfied: boolean | null;
  coverage?: { native: boolean; portable: boolean; scopes?: Scope[] };
  extraObserved?: Array<{
    pluginId: string; agent: AgentId | null; scope: Scope;
    delivery: RecoveryTarget['delivery']; observation: RecoveryTarget['observation'];
    content?: RecoveryTarget['content']; reasons?: RecoveryTarget['reasons']; blockers?: RecoveryTarget['blockers']; backend?: unknown; expectedVersion?: string; installedVersion?: string;
  }>;
}

export interface ScopedInventoryLoadResult extends RecoveryInventoryInput {
  commandPlugins?: import('../lifecycle/command-plugins.js').CommandPluginObservation[];
  /** Current observed relations. A refreshed scope replaces its earlier verified edges. */
  dependencyOverviews?: readonly PluginDependencyOverviewViewModel[];
  retirementSourceChecks?: RetirementSourceChecks;
}

export function inventoryPluginIds(status: RecoveryInventoryInput): string[] {
  return [
    ...(status.inventory ?? []).map((root) => root.pluginId),
    ...(status.extraObserved ?? []).filter((extra) => extra.scope === status.scope).map((extra) => extra.pluginId),
  ];
}

const stateOrder: Record<InventoryState, number> = {
  blocked: 0, unknown: 1, pending: 2, ready: 3, notApplicable: 4,
};

function agentForPlatform(platform: PlatformName): AgentId {
  return platform;
}

function targetIdentity(target: Pick<InventoryTarget, 'platform' | 'scope' | 'agent' | 'delivery'>): string {
  return [target.agent ?? '', target.delivery ?? '', target.platform ?? '', target.scope].join('\0');
}

export function hasStatusInstallationEvidence(target: StatusScopedTarget): boolean {
  return hasActualScopeEvidence(target)
    || target.reasons.some((reason) => reason.code === 'sourceMissing'
      || reason.code === 'catalogSourceUnavailable' || reason.code === 'bundleUnavailable');
}

function summaryState(summary: RootSummaryState): InventoryState {
  switch (summary) {
    case 'blocked': return 'blocked';
    case 'unconfirmed': return 'unknown';
    case 'excluded':
    case 'unsupported': return 'notApplicable';
    case 'ready': return 'ready';
    default: return 'pending';
  }
}

function targetState(target: RecoveryTarget, result?: RootTargetStatus): InventoryState {
  if (result) return summaryState(result.summary);
  if (target.satisfaction === 'unsupported' || target.satisfaction === 'excluded') return 'notApplicable';
  if (target.blockers.length) return canPreparePortable(target) ? 'pending' : 'blocked';
  if (target.content === 'conflict') return 'blocked';
  if (target.satisfaction === 'not-applicable') return 'ready';
  if (target.observation === 'missing' || target.content === 'absent'
    || target.content === 'drifted' || target.reasons?.some(({ code }) => code === 'projectSkillDuplicatePending')) return 'pending';
  if (target.observation === 'unknown' || target.content === 'unknown') return 'unknown';
  return 'ready';
}

function targetDeliveryFacts(target: RecoveryTarget): ComponentDelivery & Pick<InventoryTarget, 'deliveryNotices'> {
  const deliveryNotices = projectDeploymentNotices([target]).filter(({ code }) => isDeliveryNoticeCode(code));
  return { ...projectComponentDelivery(target), ...(deliveryNotices.length ? { deliveryNotices } : {}) };
}

function canPreparePortable(target: RecoveryTarget): boolean {
  return target.delivery?.kind === 'agent-skills'
    && target.blockers.length > 0
    && target.blockers.every((blocker) => blocker.code === 'needs-preparation');
}

function rootState(root: NonNullable<RecoveryInventoryInput['inventory']>[number]): InventoryState {
  if (root.blockers.length) return 'blocked';
  const states = root.targetResults.map((target) => targetState(target));
  return (['blocked', 'unknown', 'pending', 'ready', 'notApplicable'] as const)
    .find((state) => states.includes(state)) ?? 'unknown';
}

function sortedRoots(roots: InventoryRoot[]): InventoryRoot[] {
  return roots.sort((a, b) => stateOrder[a.state] - stateOrder[b.state]
    || a.displayName.localeCompare(b.displayName, 'en') || a.pluginId.localeCompare(b.pluginId, 'en'));
}

function statusState(target: StatusScopedTarget): InventoryState {
  const reasons = [...target.reasons, ...(target.sharedReasons ?? [])];
  if (target.state === 'blocked' || reasons.some((reason) => reason.severity === 'blocking')) return 'blocked';
  if (statusTargetSharedNative(target)?.state === 'unobserved'
    || statusTargetActivation(target)?.evidence === 'unobserved'
    || statusTargetOwnershipState(target) === 'error'
    || reasons.some((reason) => reason.code.includes('Unobserved')
      || reason.code.includes('ObservationFailed') || reason.code === 'nativeStateUnreadable')) return 'unknown';
  if (target.state === 'ready') return 'ready';
  if (target.state === 'needsSync' && (hasActualScopeEvidence(target)
    || statusTargetOwnershipState(target) === 'absent'
    || statusTargetOwnershipState(target) === 'partial')) return 'pending';
  return 'unknown';
}

export function buildScopedInventory(options: {
  recovery: RecoveryInventoryInput;
  status: StatusV8Payload;
  pluginSummaries: readonly Pick<StatusV8PluginSummary, 'pluginId' | 'displayName'>[];
  sourceHealth?: ReadonlyMap<string, SourceHealthViewModel>;
  catalogGenerations?: ReadonlyMap<string, CatalogSourceGenerationViewModel>;
  retirementSourceChecks?: RetirementSourceChecks;
  targetRevisions?: readonly StatusTargetRevision[];
  dependencyOverviews?: readonly PluginDependencyOverviewViewModel[];
  projectRoot?: string;
}): ScopedInventoryViewModel {
  const { recovery } = options;
  const { statusReport } = recovery;
  const rootResults = new Map(statusReport?.rootResults.map((result) =>
    [providerKey(result.target, result.requirementScope, result.pluginId), result]));
  const rootSummaries = new Map(statusReport?.rootSummaries.map((root) => [root.pluginId, root]));
  const scopedFacts = new Map((recovery.scopedObservations ?? []).map((entry) =>
    [providerKey(entry.agent, entry.scope, entry.pluginId), entry]));
  const resultFor = (target: RecoveryTarget) => rootResults.get(providerKey(target.agent, target.scope, target.pluginId));
  const recoveryTargetView = (target: RecoveryTarget, assessment: ProviderAssessment | undefined,
    state: InventoryState, blockerCodes: readonly string[]): InventoryTarget[] => {
    const delivery = target.delivery ?? (assessment?.deployments.length && target.agent !== 'generic'
      ? { kind: 'native' as const, platform: target.agent } : undefined);
    if (!delivery) return [];
    const knownPhysical = assessment?.deployments.some((deployment) =>
      deployment.package !== 'unknown' || deployment.supplements?.some((unit) => unit.presence !== 'unknown'));
    const observedVersions = [...new Set((assessment?.deployments ?? []).flatMap(({ installedVersion }) =>
      installedVersion ? [installedVersion] : []))];
    const installedVersion = observedVersions.length === 1 ? observedVersions[0] : target.installedVersion;
    const expectedVersion = assessment?.expectedVersion ?? target.expectedVersion;
    const actual = assessment?.deployments.some((deployment) =>
      deployment.ownership === 'aw' && (deployment.package === 'present' || deployment.registration === 'present')
      || deployment.supplements?.some((unit) => unit.ownership === 'aw' && unit.presence === 'present'));
    return [{
      ...(delivery.kind === 'native' ? { platform: delivery.platform } : {}),
      scope: target.scope, location: target.scope === recovery.scope ? 'scope' : 'sharedUser',
      state, agent: target.agent, delivery: delivery.kind,
      reasonCodes: [...new Set([...blockerCodes, ...target.blockers.map(({ code }) => code),
        ...(target.reasons ?? []).filter(({ code }) => code === 'projectSkillDuplicatePending').map(({ code }) => code)])],
      ...targetDeliveryFacts(target),
      ...(assessment ? { assessment } : {}),
      ...(expectedVersion ? { expectedVersion } : {}),
      ...(installedVersion ? { installedVersion } : {}),
      observation: target.observation !== 'unknown' || target.content === 'drifted' || knownPhysical ? 'known' : 'unknown',
      actual: target.satisfaction !== 'not-applicable' && (actual || recovery.existingTargets?.some((item) => item.pluginId === target.pluginId
        && item.agent === target.agent && item.scope === target.scope) === true
        || delivery.kind === 'agent-skills' && (target.content === 'satisfied' || target.content === 'drifted')),
    }];
  };
  const statusTargets = flattenStatusTargets(options.status.targets);
  const targetsById = new Map<string, StatusScopedTarget[]>();
  for (const target of statusTargets) targetsById.set(target.pluginId,
    [...(targetsById.get(target.pluginId) ?? []), target]);
  const revisions = new Map((options.targetRevisions ?? []).map((entry) => [
    `${entry.pluginId}\0${entry.platform}\0${entry.scope}`, entry.revision,
  ]));
  const targetView = (target: StatusScopedTarget, location: InventoryTarget['location']): InventoryTarget => {
    const revision = revisions.get(`${target.pluginId}\0${target.platform}\0${target.scope}`);
    return {
      platform: target.platform, scope: target.scope, location, state: statusState(target),
      agent: agentForPlatform(target.platform), delivery: 'native',
      ...(revision?.availableVersion ?? target.version
        ? { expectedVersion: revision?.availableVersion ?? target.version } : {}),
      ...(revision?.installedVersion ? { installedVersion: revision.installedVersion } : {}),
      reasonCodes: [...new Set([...target.reasons, ...(target.sharedReasons ?? [])]
        .flatMap((reason) => [reason.code, ...(reason.rootIssueCode ? [reason.rootIssueCode] : [])]))],
    };
  };
  const names = new Map(options.pluginSummaries.map((plugin) => [plugin.pluginId, plugin.displayName]));
  const sources = new Map(options.status.catalog.sources.map((source) => [source.id, source]));
  const missingEntryState = (pluginId: string, sourceId: string): Pick<InventoryRoot, 'retirementCandidate' | 'sourceUnavailable'> => {
    if (names.has(pluginId)) return {};
    return isHealthyActiveSource(sources.get(sourceId), options.sourceHealth?.get(sourceId),
      options.catalogGenerations?.get(sourceId), options.retirementSourceChecks?.[sourceId])
      ? { retirementCandidate: true } : { sourceUnavailable: true };
  };
  const nameFor = (pluginId: string): string => names.get(pluginId) ?? pluginId.split('/').at(-1) ?? pluginId;
  const dependencyIds = new Set<string>();
  const declaredRoots = (recovery.inventory ?? []).map((root): InventoryRoot => {
    const nativeTargets = (targetsById.get(root.pluginId) ?? [])
      .filter((target) => target.scope === recovery.scope
        && (statusTargetIntent(target).scopes.includes(recovery.scope) || hasActualScopeEvidence(target)));
    const recoveryTargets = root.targetResults.flatMap((target) => {
      const result = resultFor(target);
      const physical = scopedFacts.get(providerKey(target.agent, target.scope, target.pluginId));
      const duplicateReasons = (target.reasons ?? []).filter(({ code }) => code === 'projectSkillDuplicatePending');
      const viewTarget = physical && duplicateReasons.length
        ? { ...physical, reasons: [...(physical.reasons ?? []), ...duplicateReasons] }
        : physical ?? target;
      return recoveryTargetView(viewTarget, result?.own ?? undefined, targetState(target, result), result?.blockerCodes ?? []);
    });
    const observedTargets = nativeTargets.map((target) => targetView(target, 'scope'));
    for (const target of recoveryTargets) {
      const current = observedTargets.find((entry) => targetIdentity(entry) === targetIdentity(target));
      if (current) {
        current.state = target.state;
        current.reasonCodes = [...new Set([...current.reasonCodes, ...target.reasonCodes])];
        current.agent = target.agent;
        current.delivery = target.delivery;
        current.observation = target.observation;
        current.actual ??= target.actual;
        current.assessment = target.assessment;
        current.expectedVersion = target.expectedVersion ?? current.expectedVersion;
        current.installedVersion = target.installedVersion ?? current.installedVersion;
        Object.assign(current, projectComponentDelivery(target));
        if (target.deliveryNotices?.length) current.deliveryNotices = target.deliveryNotices;
        if (target.satisfaction === 'not-applicable') current.actual = false;
      } else observedTargets.push(target);
    }
    const overview = options.dependencyOverviews?.find((entry) => entry.pluginId === root.pluginId);
    const boundDependencies = new Map<string, InventoryTarget[]>();
    for (const target of root.targetResults) {
      for (const entry of resultFor(target)?.dependencies ?? []) {
        dependencyIds.add(entry.pluginId);
        if (entry.kind === 'unbound') continue;
        const assessment = entry.assessment;
        const physical = scopedFacts.get(assessment.key);
        if (!physical) continue;
        const targets = boundDependencies.get(entry.pluginId) ?? [];
        if (targets.some((item) => item.assessment?.key === assessment.key)) continue;
        const blockerCodes = assessment.alignment.issues.filter(({ severity }) => severity === 'error').map(({ code }) => code);
        targets.push(...recoveryTargetView(physical, assessment, summaryState(assessmentSummary(assessment)), blockerCodes));
        boundDependencies.set(entry.pluginId, targets);
      }
    }
    const knownDependencies = new Map((overview?.dependencies ?? []).map((item) => [item.pluginId, item.displayName]));
    for (const pluginId of boundDependencies.keys()) if (!knownDependencies.has(pluginId)) knownDependencies.set(pluginId, nameFor(pluginId));
    const dependencies: InventoryDependency[] = [...knownDependencies].map(([pluginId, displayName]) => {
      dependencyIds.add(pluginId);
      return { pluginId, displayName, targets: boundDependencies.get(pluginId) ?? [] };
    });
    const summary = rootSummaries.get(root.pluginId);
    return {
      scope: recovery.scope,
      pluginId: root.pluginId,
      sourceId: root.source,
      displayName: nameFor(root.pluginId),
      section: 'declared',
      state: summary ? summaryState(summary.summary) : rootState(root),
      targets: observedTargets,
      dependencies,
      agentResults: root.targetResults,
      blockers: [...root.blockers, ...summary?.blockerCodes.filter((code) =>
        !root.blockers.some((blocker) => blocker.code === code)).map((code) => ({ code, message: code })) ?? []],
      sourceState: root.sourceState,
      ...missingEntryState(root.pluginId, root.source),
    };
  });
  const declaredIds = new Set(declaredRoots.map((root) => root.pluginId));
  const extras = new Map<string, InventoryTarget[]>();
  for (const target of recovery.extraObserved ?? []) {
    if (target.scope !== recovery.scope || declaredIds.has(target.pluginId)) continue;
    if (!target.delivery && !target.agent) {
      if (!extras.has(target.pluginId)) extras.set(target.pluginId, []);
      continue;
    }
    const duplicate = target.reasons?.some(({ code }) => code === 'projectSkillDuplicatePending');
    const state: InventoryState = target.content === 'conflict' ? 'blocked'
      : duplicate || target.observation === 'missing' || target.content === 'absent' || target.content === 'drifted' ? 'pending'
        : target.observation === 'unknown' || target.content === 'unknown' ? 'unknown' : 'ready';
    extras.set(target.pluginId, [...(extras.get(target.pluginId) ?? []), {
      ...(target.delivery?.kind === 'native' ? { platform: target.delivery.platform } : {}),
      scope: recovery.scope, location: 'scope', state, reasonCodes: duplicate ? ['projectSkillDuplicatePending'] : [],
      ...(target.expectedVersion ? { expectedVersion: target.expectedVersion } : {}),
      ...(target.installedVersion ? { installedVersion: target.installedVersion } : {}),
      ...(target.agent ? { agent: target.agent } : {}),
      ...(target.delivery ? { delivery: target.delivery.kind } : {}),
      ...(target.delivery?.kind === 'native' ? {
        observation: target.observation === 'unknown' ? 'unknown' as const : 'known' as const,
        actual: recovery.existingTargets?.some((item) => item.pluginId === target.pluginId
          && item.agent === target.agent && item.scope === target.scope) === true,
      } : {}),
      ...(target.delivery?.kind === 'agent-skills' ? {
        observation: target.content === 'drifted' || target.observation === 'verified' || target.observation === 'missing'
          ? 'known' as const : 'unknown' as const,
        actual: target.content === 'satisfied' || target.content === 'drifted',
      } : {}),
    }]);
  }
  for (const target of statusTargets) {
    if (target.scope !== recovery.scope || !hasActualScopeEvidence(target)
      || declaredIds.has(target.pluginId) || dependencyIds.has(target.pluginId)
      || statusTargetIntent(target).relation === 'dependency') continue;
    const observed = targetView(target, 'scope');
    const current = extras.get(target.pluginId) ?? [];
    const index = current.findIndex((entry) => targetIdentity(entry) === targetIdentity(observed));
    if (index < 0) extras.set(target.pluginId, [...current, observed]);
    else extras.set(target.pluginId, current.map((entry, entryIndex) => entryIndex === index
      ? { ...entry, ...observed, state: stateOrder[entry.state] < stateOrder[observed.state] ? entry.state : observed.state,
        reasonCodes: [...new Set([...entry.reasonCodes, ...observed.reasonCodes])] } : entry));
  }
  const extraInstalledRoots = [...extras].map(([pluginId, targets]): InventoryRoot => ({
    scope: recovery.scope,
    pluginId, sourceId: pluginId.split('/')[0] ?? pluginId, displayName: nameFor(pluginId),
    section: 'extraInstalled', state: (['blocked', 'unknown', 'pending', 'ready', 'notApplicable'] as const)
      .find((state) => targets.some((target) => target.state === state)) ?? 'unknown',
    targets, dependencies: [],
    ...missingEntryState(pluginId, pluginId.split('/')[0]!),
  }));
  const rootCounts = statusReport?.rootCounts;
  const counts = rootCounts ? {
    blocked: rootCounts.blocked, unknown: rootCounts.unconfirmed,
    pending: rootCounts.damaged + rootCounts.notInstalled + rootCounts.actionRequired + rootCounts.updateAvailable,
    ready: rootCounts.ready, notApplicable: rootCounts.notApplicable,
  } : { blocked: 0, unknown: 0, pending: 0, ready: 0, notApplicable: 0 };
  if (!rootCounts) for (const root of declaredRoots) counts[root.state] += 1;
  const syncTargets = (recovery.intent.state === 'valid' ? recovery.inventory ?? [] : [])
    .flatMap((root) => root.blockers.length ? [] : root.targetResults.filter((target) =>
    targetState(target, resultFor(target)) === 'pending')
    .map((target) => ({ pluginId: target.pluginId, agent: target.agent, scope: recovery.scope })));
  return {
    scope: recovery.scope,
    ...(options.projectRoot ? { projectRoot: options.projectRoot, projectName: path.basename(options.projectRoot) } : {}),
    declarationState: recovery.intent.state === 'valid' ? 'ready'
      : recovery.intent.state === 'absent' ? 'absent' : 'invalid',
    preferenceState: recovery.selection.preferences,
    selectedAgents: recovery.selection.agents,
    declaredRoots: sortedRoots(declaredRoots), extraInstalledRoots: sortedRoots(extraInstalledRoots),
    syncTargets, counts,
    ...(statusReport ? { targetCounts: statusReport.targetCounts, rootCounts: statusReport.rootCounts } : {}),
    ...(recovery.recoveryActions?.length ? { recoveryActions: recovery.recoveryActions } : {}),
    errors: recovery.errors, allSatisfied: recovery.allSatisfied,
    ...(recovery.coverage ? { coverage: recovery.coverage } : {}),
  };
}
