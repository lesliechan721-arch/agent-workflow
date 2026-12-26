import { reportPackageProgress } from '../output/model.js';
import path from 'node:path';
import { bindReviewedAuthorScripts } from '../utils/plugin-scripts.js';
import { unitActionId, type ActionGraph, type ActionNode } from './action-planner.js';
import { consumeExecutionGraph } from './locked-preparation.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import { platformPlacementPolicy } from './platform-policy.js';
import { assessmentSummary, projectProviderAssessment } from './status-evaluator.js';
import type { RecoveryStatus } from './world-observer.js';
import type { RebuildReceiptJson } from '../output/command-receipt.js';
import { recordPreparedGrokProjectRetirement, bindReviewedMarketplaceBatches } from '../commands/rebuild-integration.js';
import { prepareGrokRetirementProof, type CodexActivationMigration } from '../commands/rebuild-platform-integration.js';
import { nativeOperationWriteResources, runWithInventoryReadAdmission, type RebuildCommandRuntime, type InstallTargetState } from '../commands/rebuild-command.js';
import { commandPackageProviderSatisfied } from '../commands/lifecycle-command-package.js';
import type { CommandProducerResult } from '../types.js';
import { awHomeMutationEpoch, isActiveAwHomeMutationToken, type AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import { readSafeOperationError } from '../utils/safe-operation-diagnostic.js';
import { executeCheckedScopedInstall, executeScopedRecovery, refreshRecoveryNativePreviews } from './scoped-delivery.js';
import type { CheckedPortableProgress, JointRecoveryState, RecoveryPlan } from './operation-types.js';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/cli-metadata';
import {
  createInstallAdmission,
  isExternalCliNativeRoute,
  runInstallTasks,
  type InstallAdmission,
  type InstallAdmissionLane,
  type InstallResource,
  type InstallTask,
} from '../recovery/install-concurrency.js';
import { RecoveryInterruptedError, recoveryInterruptionCode } from '../recovery/interruption.js';
import { createOperationPlan, type OperationPlan } from '../commands/operation-plan.js';
import { measureRecoveryPerformanceStage } from '../recovery/performance.js';
import type { RecoveryDiagnostic, RecoveryReceipt, RecoveryTarget } from '../recovery/receipt.js';
import type { FrozenDeploymentPlan } from '../platforms/contracts.js';
import { readSkillOwnerMarker } from '../utils/ownership.js';
import { readPlatformPackageContentDigest } from '../utils/platform-empty-state.js';

type Position = Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>;
const positionKey = ({ pluginId, agent, scope }: Position) => [pluginId, agent, scope].join('\0');
type PackageTarget = NonNullable<RebuildCommandRuntime['scheduledCommandPackages']>['targets'][number];
function consumesPackage(target: Position, entry: PackageTarget): boolean {
  return target.pluginId === entry.pluginId && entry.platforms.includes(target.agent)
    && (target.scope === entry.scope || entry.scope === 'user');
}

function nativePlanLane(plan: RecoveryPlan): InstallAdmissionLane {
  return plan.nativeGroups.some((group) =>
    group.preview.operationPlan?.deploymentPlans?.some((deployment) =>
      isExternalCliNativeRoute(deployment.binding.route)) === true)
    ? 'native-host'
    : 'local';
}

type ProviderCheck = JointRecoveryState['providerChecks'][number];

function reviewedPredecessors(graph: ActionGraph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  // Script and marketplace nodes run inside the native batch which owns their
  // frozen evidence. The outer scheduler must still honor incoming provider edges.
  function providers(position: Position): Set<string> {
    const node = nodes.get(unitActionId(position));
    const result = new Set<string>();
    const visited = new Set<string>();
    const ancestors = new Set<string>();
    function visit(id: string): void {
      if (visited.has(id)) return;
      visited.add(id);
      const prior = nodes.get(id);
      if (!prior) throw new Error('dependencyContractInvalid: missing reviewed action');
      if (prior.kind === 'unit-mutation') {
        if (prior.id !== node?.id) result.add(prior.id);
        prior.dependsOn.forEach((edge) => ancestors.add(edge));
      } else if (prior.kind !== 'command-package') {
        prior.dependsOn.forEach(visit);
        if (prior.kind === 'script-barrier') prior.revalidateProviders.forEach((provider) => ancestors.add(`provider:${provider}`));
      }
    }
    // Attribute a stopped consumer to its immediate failed provider before
    // considering the rest of the closure needed for script revalidation.
    node?.dependsOn.forEach(visit);
    for (const ancestor of ancestors) visit(ancestor);
    return result;
  }
  return { nodes, providers };
}

interface InstallGroup {
  id: string;
  child?: RecoveryPlan;
  check?: ProviderCheck;
  targets: RecoveryTarget[];
  dependencies: Set<string>;
  providerPositions: Map<RecoveryTarget, Position[]>;
  packages: PackageTarget[];
}

function nativeTransitionResources(child: RecoveryPlan): InstallResource[] {
  const plans = child.nativeGroups.flatMap((group) => group.preview.operationPlan ?? []);
  return nativeOperationWriteResources(plans, {
    cwd: child.context.executionCwd,
    env: child.context.env,
    scope: child.options.scope,
    platforms: child.receipt.targetResults.map(({ agent }) => agent),
  });
}

function codexActivationMigrations(graph: ActionGraph, observe: (plugins: string[], targets: AgentId[]) => Promise<RecoveryStatus>):
ReadonlyMap<string, CodexActivationMigration> {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const migrations = new Map<string, CodexActivationMigration>();
  for (const node of graph.nodes) {
    if (node.kind !== 'unit-mutation' || node.action !== 'remove' || node.subject.target !== 'codex' || node.subject.scope !== 'user') continue;
    const { pluginId } = node.subject;
    const userKey = { pluginId, agent: 'codex', scope: 'user' } as const;
    const projectKey = { ...userKey, scope: 'project' } as const;
    const replacementId = unitActionId(projectKey);
    if (!node.dependsOn.includes(replacementId)) continue;
    const replacement = nodes.get(replacementId);
    if (replacement?.kind !== 'unit-mutation') continue;
    const user = node.frozenDeploymentPlans.find((plan) => plan.binding.route === 'codex-marketplace'
      && plan.operation === 'cleanup' && plan.evidence.userActivationEnabled === true && plan.evidence.sharedReferences === 'present'
      && plan.effects.some((effect) => effect.kind === 'deactivate'));
    if (!user) continue;
    const project = replacement.frozenDeploymentPlans.find((plan) => plan.binding.route === 'codex-marketplace'
      && plan.binding.physicalKey === user.binding.physicalKey && plan.binding.plugin.sourceIdentity === user.binding.plugin.sourceIdentity
      && plan.projections.some((projection) => projection.bundle !== null));
    if (!project) continue;
    migrations.set(positionKey(projectKey), { kind: 'prepare-project', bindingId: project.binding.id });
    const replacementPackageDigest = project.effects.some((effect) => effect.kind === 'publish-package'
      && effect.physicalKey === user.binding.physicalKey)
      ? project.projections.find((projection) => projection.bundle)?.bundle?.contentDigest : undefined;
    migrations.set(positionKey(userKey), { kind: 'deactivate-user', bindingId: user.binding.id,
      replacementPackageDigest, async verifyProjectActivation() {
      const latest = await observe([pluginId], ['codex']);
      return latest.scopedObservations?.some((target) => positionKey(target) === positionKey(projectKey)
        && target.observation === 'verified' && target.content === 'satisfied' && !target.blockers.length
        && target.deploymentObservations?.some(({ bindingId, after }) => bindingId === project.binding.id
          && after.physicalKey === project.binding.physicalKey && after.scopeActivation === 'enabled'
          && after.configuration?.activation === 'enabled')) === true;
    } });
  }
  return migrations;
}

export async function executeJointInstall(options: {
  children: RecoveryPlan[];
  actionGraph: ActionGraph;
  providerChecks: readonly ProviderCheck[];
  surplusCleanups: readonly RecoveryPlan[];
  observeProviders: (plugins: string[], targets: AgentId[]) => Promise<RecoveryStatus>;
  runtime: RebuildCommandRuntime;
  token: AwHomeMutationToken;
  transitionDispatch?: (child: RecoveryPlan, targets: RecoveryTarget[], runtime: RebuildCommandRuntime) => Promise<RecoveryReceipt>;
  yes?: boolean;
  existingOnly?: boolean;
}): Promise<{ receipts: RecoveryReceipt[]; commands: CommandProducerResult[]; blockers: RecoveryDiagnostic[]; interruption?: unknown }> {
  const { children, token } = options;
  if (!isActiveAwHomeMutationToken(token) || options.runtime.awHomeMutationToken !== token) {
    throw new Error('checkedScopedInstallUnavailable');
  }
  if (!consumeExecutionGraph(options.actionGraph, children, token)) {
    return { receipts: [], commands: [], blockers: [{ code: 'operationPlanStale', message: '执行目标或授权动作已变化，请重新检查。' }] };
  }
  const reviewed = reviewedPredecessors(options.actionGraph);
  const codexMigrations = codexActivationMigrations(options.actionGraph, options.observeProviders);
  if (options.runtime.preparedArtifactRenderResults) {
    const authorized = new Set<string>();
    for (const node of options.actionGraph.nodes) if (node.kind === 'script-barrier') {
      authorized.add(`${node.scriptKind}:${node.providerKey}`);
      const unit = reviewed.nodes.get(`provider:${node.providerKey}`);
      if (unit?.kind !== 'unit-mutation') continue;
      const fragmentProviders = node.fragmentProviderPluginIds ?? [];
      for (const fpId of fragmentProviders) {
        authorized.add(`renderer:${unit.subject.target}:${unit.subject.scope}:${fpId}`);
      }
      for (const plan of unit.frozenDeploymentPlans) for (const render of plan.evidence.renderUnits ?? []) {
        authorized.add(`renderer:${plan.binding.platform}:${render.renderScope.kind}:${unit.subject.pluginId}`);
        for (const fpId of fragmentProviders) {
          authorized.add(`renderer:${plan.binding.platform}:${render.renderScope.kind}:${fpId}`);
        }
      }
    }
    bindReviewedAuthorScripts(options.runtime.preparedArtifactRenderResults, authorized);
    bindReviewedMarketplaceBatches(options.runtime.preparedArtifactRenderResults, options.actionGraph);
  }
  const positions = new Map<string, Position>();
  for (const node of options.actionGraph.nodes) {
    if (node.kind !== 'unit-mutation') continue;
    const { pluginId, target: agent, scope } = node.subject;
    positions.set(node.id, { pluginId, agent, scope });
  }
  const groups: InstallGroup[] = [];
  const targetGroup = new Map<string, InstallGroup>();
  const addGroup = (targets: RecoveryTarget[], child?: RecoveryPlan) => {
    const group: InstallGroup = { id: String(groups.length), targets, child, dependencies: new Set(), providerPositions: new Map(), packages: [] };
    groups.push(group);
    for (const target of targets) {
      targetGroup.set(positionKey(target), group);
      positions.set(unitActionId(target), target);
    }
    return group;
  };
  for (const child of children) {
    if (options.surplusCleanups.includes(child)) continue;
    const targets = child.receipt.targetResults;
    if (targets[0]?.agent === 'generic') {
      for (const target of targets) addGroup([target], child);
    } else if (targets.length) addGroup(targets, child);
  }

  const consumerGates = new Map<string, InstallGroup>();
  const inputEpochAtReview = awHomeMutationEpoch(token, 'inputs');
  const checkedEpochs = new Map<ProviderCheck, number>();
  const providerEpochs = new Map<string, number>();
  for (const check of options.providerChecks) {
    const provider: Position = { pluginId: check.pluginId, agent: check.target, scope: 'user' };
    const cleanup = options.surplusCleanups.find((child) => child.receipt.requestedTargets.some((target) =>
      target.pluginId === check.pluginId && target.agent === check.target && target.scope === 'project'));
    const gate = addGroup(cleanup?.receipt.targetResults ?? [], cleanup);
    gate.check = check;
    consumerGates.set(positionKey(provider), gate);
    requireGroup(gate, targetGroup.get(positionKey(provider)));
  }
  const gatePrerequisites = new Map<ProviderCheck, Position[]>();
  for (const gate of consumerGates.values()) {
    const check = gate.check!;
    const provider = { pluginId: check.pluginId, agent: check.target, scope: 'user' as const };
    const required = [...reviewed.providers(provider)].flatMap((id) => positions.get(id) ?? []);
    gatePrerequisites.set(check, required);
    for (const prior of required) {
      requireGroup(gate, targetGroup.get(positionKey(prior)));
      requireGroup(gate, consumerGates.get(positionKey(prior)));
    }
  }
  for (const cleanup of options.surplusCleanups) {
    if (!groups.some((group) => group.child === cleanup)) throw new Error('dependencyContractInvalid: retirement without a reviewed provider');
  }
  const packages = options.runtime.scheduledCommandPackages;
  const entries = packages?.targets ?? [];
  const packageNodes = new Map(options.actionGraph.nodes.flatMap((node) => node.kind === 'command-package'
    ? [[node.packageId ?? node.pluginId, node] as const] : []));
  const reviewedPackages = new Map(entries.map((entry) =>
    [entry, packageNodes.get(entry.packageId) ?? packageNodes.get(entry.pluginId)] as const));
  const packageOwners = new Map<PackageTarget, InstallGroup[]>();
  const remainingOwners = new Map<PackageTarget, Set<InstallGroup>>();
  const ownerPackageBlockers = new Map<PackageTarget, string>();
  const providerPositions = new Map<PackageTarget, Position[]>();
  const providerPackages = new Map<PackageTarget, PackageTarget[]>();
  const isGrokGroup = (group: InstallGroup) =>
    group.check?.target === 'grok' || group.targets.some((target) => target.agent === 'grok');
  const touchesGrokObservedSurface = (group: InstallGroup) =>
    group.check?.target === 'generic' || group.check?.target === 'claude'
    || group.targets.some((target) => target.agent === 'generic' || target.agent === 'claude');
  const entryProviderGroups = (entry: PackageTarget): Set<InstallGroup> => {
    const result = new Set<InstallGroup>();
    const seen = new Set<PackageTarget>();
    const queue = [entry];
    while (queue.length) {
      const current = queue.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      const predecessors = reviewedPackages.get(current)?.dependsOn ?? [];
      for (const id of predecessors) {
        const position = positions.get(id);
        const providerGroup = position && targetGroup.get(positionKey(position));
        if (providerGroup) result.add(providerGroup);
      }
      for (const item of entries) {
        if (predecessors.includes(reviewedPackages.get(item)?.id ?? '')) queue.push(item);
      }
    }
    return result;
  };
  for (const entry of entries) {
    const consumers = groups.filter((group) => !group.check && group.targets.some((target) => consumesPackage(target, entry)));
    const prerequisites = entryProviderGroups(entry);
    const sameScope = (group: InstallGroup) => group.targets.some((target) => consumesPackage(target, entry) && target.scope === entry.scope);
    // Multi-target consumer batches that also contain a prerequisite provider for
    // this command package must own it; splitting to another group cycles. When two
    // or more native batches qualify, each shares single-flight ownership so neither
    // batch cycles against the other's prerequisites.
    const internalOwners = consumers.filter((group) => prerequisites.has(group));
    const owners = internalOwners.length > 1
      ? internalOwners
      : [internalOwners.find((group) => isGrokGroup(group) && sameScope(group))
        ?? internalOwners.find(isGrokGroup)
        ?? internalOwners.find(sameScope)
        ?? internalOwners[0]
        ?? (consumers.some(isGrokGroup) && consumers.some(touchesGrokObservedSurface)
          ? addGroup([])
          : consumers.find(sameScope) ?? consumers[0] ?? addGroup([]))];
    for (const owner of owners) owner.packages.push(entry);
    packageOwners.set(entry, owners);
    remainingOwners.set(entry, new Set(owners));
  }
  function requireGroup(group: InstallGroup, provider?: InstallGroup): void {
    if (provider && provider !== group) group.dependencies.add(provider.id);
  }
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const dependsOn = (from: InstallGroup, targetId: string): boolean => {
    const seen = new Set<string>();
    const queue = [...from.dependencies];
    while (queue.length) {
      const id = queue.pop()!;
      if (id === targetId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const next = groupById.get(id);
      if (next) queue.push(...next.dependencies);
    }
    return false;
  };
  for (const group of groups) {
    if (group.check) continue;
    for (const target of group.targets) {
      const providers = [...reviewed.providers(target)].flatMap((id) => positions.get(id) ?? []);
      for (const provider of providers) {
        requireGroup(group, targetGroup.get(positionKey(provider)));
        if (target.scope === 'project' && provider.scope === 'user') requireGroup(group, consumerGates.get(positionKey(provider)));
      }
      group.providerPositions.set(target, providers);
      for (const entry of entries) if (consumesPackage(target, entry)) {
        const owners = packageOwners.get(entry) ?? [];
        if (!owners.includes(group)) {
          for (const owner of owners) requireGroup(group, owner);
        }
      }
    }
    // A host's later scope validates the first scope's exact acknowledged effects.
    const first = group.targets[0];
    if (!options.transitionDispatch && first?.scope === 'project' && first.agent !== 'generic') {
      requireGroup(group, groups.find((other) => other.targets.some((target) => target.agent === first.agent && target.scope === 'user')));
    }
  }
  for (const group of groups) {
    if (group.check) continue;
    for (const entry of group.packages) {
      const owners = packageOwners.get(entry) ?? [];
      const predecessors = reviewedPackages.get(entry)?.dependsOn ?? [];
      const required = predecessors.flatMap((id) => positions.get(id) ?? []);
      for (const provider of required) {
        const providerGroup = targetGroup.get(positionKey(provider));
        if (!providerGroup) continue;
        if (owners.length > 1 && owners.includes(providerGroup)) continue;
        // A sibling platform's provider that already waits on an upstream package
        // owned by this group cannot also precede this group without cycling.
        if (provider.agent !== group.targets[0]?.agent && dependsOn(providerGroup, group.id)) continue;
        requireGroup(group, providerGroup);
      }
      const dependencies = entries.filter((item) => predecessors.includes(reviewedPackages.get(item)?.id ?? ''));
      for (const item of dependencies) {
        const depOwners = packageOwners.get(item) ?? [];
        if (depOwners.includes(group)) continue;
        for (const depOwner of depOwners) {
          requireGroup(group, depOwner);
        }
      }
      providerPackages.set(entry, dependencies);
      providerPositions.set(entry, required);
    }
  }
  // Grok inspect observes sibling .agents/skills (generic) and Claude settings
  // compatibility surfaces. Run Grok groups before those siblings unless
  // reviewed dependencies already order a sibling ahead of Grok (e.g., replacement).
  const grokGroups = groups.filter(isGrokGroup);
  if (grokGroups.length) {
    for (const group of groups) {
      if (!touchesGrokObservedSurface(group)) continue;
      for (const grokGroup of grokGroups) {
        if (grokGroup !== group && !dependsOn(grokGroup, group.id)) {
          requireGroup(group, grokGroup);
        }
      }
    }
  }

  const allowedWaitLabels = new Set<string>([...PLATFORM_TARGETS, 'commands', 'shared']);
  const onAdmissionWait = options.runtime.debugLogger
    ? ({ label, waitMs }: { label?: string; resources: readonly InstallResource[]; waitMs: number }) => {
        const platform = label && allowedWaitLabels.has(label) ? label : 'shared';
        void Promise.resolve().then(() => options.runtime.debugLogger!.log({
          type: 'dag.admission.writeWait',
          level: 'debug',
          target: 'debugLog',
          data: { platform, waitMs: Number(waitMs.toFixed(2)) },
        })).catch(() => undefined);
      }
    : undefined;
  const stop = new AbortController();
  const signal = options.runtime.signal ? AbortSignal.any([options.runtime.signal, stop.signal]) : stop.signal;
  const admission = createInstallAdmission({ signal, onWait: onAdmissionWait });
  const transitionAdmission = createInstallAdmission({ signal, onWait: onAdmissionWait });
  const labeledAdmission = (label: string): InstallAdmission => ({
    get exclusiveGeneration() { return admission.exclusiveGeneration; },
    run: (resources, action, callSignal, explicitLabel, lane) =>
      admission.run(resources, action, callSignal, explicitLabel ?? label, lane),
  });
  const portableProgress: CheckedPortableProgress = { completed: [], failed: [] };
  const failed = new Set<string>();
  const produced = new Map<PackageTarget, CommandProducerResult[]>();
  const pending = new Map<PackageTarget, Promise<CommandProducerResult[]>>();
  const packageFailed = (entry: PackageTarget) => produced.get(entry)?.every(commandPackageProviderSatisfied) === false;
  const blockers = new Map<string, RecoveryDiagnostic>();
  const states = new Map<string, { target: RecoveryTarget; group: InstallGroup; value: 'waiting' | InstallTargetState }>();
  for (const group of groups) for (const target of group.targets) {
    states.set(positionKey(target), { target, group, value: 'waiting' });
  }
  const report = () => {
    if (!options.runtime.onInstallProgress) return;
    let running = 0;
    let completed = 0;
    let waitingForDependencies = 0;
    for (const state of states.values()) {
      if (state.value === 'running' || state.value === 'verifying') { running++; continue; }
      if (state.value !== 'waiting') { completed++; continue; }
      const { group, target } = state;
      const waitingForProvider = group.providerPositions.get(target)?.some((position) => {
        const provider = states.get(positionKey(position));
        return provider && provider !== state && ['waiting', 'running', 'verifying'].includes(provider.value);
      });
      const waitingForProducer = entries.some((entry) => consumesPackage(target, entry)
        && !packageOwners.get(entry)?.includes(group) && !produced.has(entry));
      if (waitingForProvider || waitingForProducer) waitingForDependencies++;
    }
    try { options.runtime.onInstallProgress({ running, completed, waitingForDependencies,
      waiting: states.size - running - completed - waitingForDependencies }); }
    catch { /* A progress display cannot change the outcome. */ }
  };
  const state = (target: Position, value: InstallTargetState, reasonCode?: string) => {
    const previous = states.get(positionKey(target));
    if (previous && previous.value !== value && (['waiting', 'running', 'verifying'].includes(previous.value)
      || value === 'failed' && previous.value !== 'skipped')) {
      previous.value = value;
      report();
      try {
        options.runtime.onInstallTargetState?.({ pluginId: target.pluginId, platform: target.agent, scope: target.scope }, value, reasonCode);
      } catch { /* Progress observers cannot change execution. */ }
    }
  };
  const runtime: RebuildCommandRuntime = { ...options.runtime, signal, installAdmission: admission,
    onInstallTargetState: (identity, value, reasonCode) => {
      if (identity.pluginId) state({ pluginId: identity.pluginId, agent: identity.platform, scope: identity.scope }, value, reasonCode);
    } };
  function blockPackage(entry: PackageTarget, code: string): CommandProducerResult[] {
    const previous = produced.get(entry);
    if (previous) return previous;
    reportPackageProgress(options.runtime.reporter, entry.pluginId, 'skipped', code);
    const records = packages!.blocked(entry.pluginId, entry.scope, code, entry.packageId);
    produced.set(entry, records);
    report();
    return records;
  }
  function settlePackageOwner(entry: PackageTarget, group: InstallGroup, blockerCode?: string): void {
    const remaining = remainingOwners.get(entry);
    remaining?.delete(group);
    if (produced.has(entry)) return;
    if (blockerCode) ownerPackageBlockers.set(entry, ownerPackageBlockers.get(entry) ?? blockerCode);
    if (!remaining || remaining.size === 0) {
      blockPackage(entry, ownerPackageBlockers.get(entry) ?? blockerCode ?? 'commandPackageProviderNotSatisfied');
    }
  }
  function applyPackage(entry: PackageTarget, callerAgent?: AgentId): Promise<CommandProducerResult[]> {
    const completed = produced.get(entry);
    if (completed) return Promise.resolve(completed);
    const previous = pending.get(entry);
    if (previous) return previous;
    const owners = packageOwners.get(entry) ?? [];
    const upstreamPackageFailed = providerPackages.get(entry)?.some(packageFailed) === true;
    const requiredProviders = callerAgent
      ? (providerPositions.get(entry) ?? []).filter((item) => item.agent === callerAgent)
      : providerPositions.get(entry) ?? [];
    if (upstreamPackageFailed || requiredProviders.some((item) => failed.has(positionKey(item)))) {
      if (owners.length > 1 && !upstreamPackageFailed) {
        ownerPackageBlockers.set(entry, ownerPackageBlockers.get(entry) ?? 'dependencyApplyFailed');
        return Promise.resolve(packages!.blocked(entry.pluginId, entry.scope, 'dependencyApplyFailed', entry.packageId));
      }
      return Promise.resolve(blockPackage(entry, 'dependencyApplyFailed'));
    }
    const execute = async () => {
      const node = reviewedPackages.get(entry);
      if (!node || node.scope !== entry.scope || node.action !== (entry.keepRevision ? 'keep-revision' : 'sync')) {
        return blockPackage(entry, 'operationPlanStale');
      }
      // Config package hooks publish directly, without the lifecycle producer.
      const reporter = options.runtime.configApply ? options.runtime.reporter : undefined;
      try {
        reportPackageProgress(reporter, entry.pluginId, 'start');
        const records = await packages!.execute(entry.pluginId, entry.scope, token, entry.packageId);
        const failure = records.find(record => record.state !== 'completed');
        if (!records.length || failure) reportPackageProgress(reporter, entry.pluginId, 'failure',
          failure?.errors[0]?.code ?? 'commandPackageApplyFailed');
        else reportPackageProgress(reporter, entry.pluginId, 'success');
        if (!records.length) return blockPackage(entry, 'commandPackageApplyFailed');
        produced.set(entry, records);
        report();
        return records;
      } catch (error) {
        const code = recoveryInterruptionCode(error, signal);
        const reason = code ?? readSafeOperationError(error)?.code ?? 'commandPackageApplyFailed';
        reportPackageProgress(reporter, entry.pluginId, 'failure', reason);
        const records = blockPackage(entry, reason);
        if (code) {
          stop.abort(error);
          throw error;
        }
        return records;
      }
    };
    const result = execute();
    pending.set(entry, result);
    return result;
  }
  async function applyStandalone(entry: PackageTarget, callerAgent?: AgentId): Promise<void> {
    const awHome = children[0]?.context.awHome;
    await admission.run(awHome ? [{ kind: 'path', value: path.join(awHome, 'commands') }] : [{ kind: 'exclusive' }],
      () => applyPackage(entry, callerAgent), undefined, 'commands');
  }
  const receipts = new Map<InstallGroup, RecoveryReceipt>();
  const confirmedProvider = (status: RecoveryStatus, check: ProviderCheck, copy: 'owned' | 'absent') =>
    status.projectSkillProviders?.some((entry) => entry.pluginId === check.pluginId && entry.target === check.target
      && entry.sourceIdentity === check.sourceIdentity && entry.userState === 'ready' && entry.projectCopy === copy);
  async function recheckInheritedProviders(position: Position, callSignal?: AbortSignal): Promise<number | undefined> {
    if (position.scope !== 'project') return undefined;
    const inheritedProviders = [...reviewed.providers(position)].flatMap((id) => {
      const provider = positions.get(id);
      return provider && provider.scope === 'user' && provider.agent !== 'generic' ? [{ provider, id }] : [];
    });
    if (!inheritedProviders.length) return undefined;
    const staleProviders = (epoch: number) => inheritedProviders.flatMap(({ provider, id }) => {
      const check = consumerGates.get(positionKey(provider))?.check;
      const checked = check ? checkedEpochs.get(check) : providerEpochs.get(id);
      return (checked ?? inputEpochAtReview) === epoch ? [] : [{ provider, check, id }];
    });
    const initialEpoch = awHomeMutationEpoch(token, 'inputs');
    if (!staleProviders(initialEpoch).length) return initialEpoch;
    const observeContext = targetGroup.get(positionKey(position))?.child?.context
      ?? children.find((child) => child.context.projectRoot)?.context
      ?? children[0]?.context;
    const observeCwd = observeContext?.projectRoot ?? observeContext?.executionCwd;
    const recheckSignal = callSignal && callSignal !== signal ? AbortSignal.any([signal, callSignal]) : signal;
    let verifiedEpoch = initialEpoch;
    const runRecheck = async (): Promise<void> => {
      const epoch = awHomeMutationEpoch(token, 'inputs');
      const providers = staleProviders(epoch);
      if (!providers.length) {
        verifiedEpoch = epoch;
        return;
      }
      const latest = await options.observeProviders(providers.map(({ provider }) => provider.pluginId), [position.agent]);
      for (const { provider, check, id } of providers) {
        if (check) {
          if (!confirmedProvider(latest, check, 'absent')) throw new Error(`userProviderNotSatisfied: ${check.pluginId}`);
          checkedEpochs.set(check, epoch);
        } else {
          const unit = reviewed.nodes.get(id);
          const after = latest.scopedObservations?.find((item) => positionKey(item) === positionKey(provider));
          const shared = platformPlacementPolicy(provider.agent).packageLayout === 'shared-user-package';
          const consumer = shared && latest.scopedObservations?.find((item) => item.pluginId === provider.pluginId
            && item.agent === provider.agent && item.scope === position.scope);
          const verifiedDelivery = unit?.kind === 'unit-mutation' && after?.deploymentObservations?.some(({ after: live }) => {
            if (!unit.physicalKeys.includes(live.physicalKey)) return false;
            if (live.package === 'present') return live.ownership === 'aw';
            if (live.package !== 'absent' || live.ownership !== 'absent') return false;
            const supplements = live.supplements ?? [];
            if (after.intentionalEmpty || after.capabilityOnlyEmpty) return supplements.every((entry) => entry.presence === 'absent');
            return supplements.length > 0 && supplements.every((entry) => unit.physicalKeys.includes(entry.physicalKey)
              && entry.scope === provider.scope && entry.presence === 'present' && entry.ownership === 'aw' && entry.integrity === 'intact');
          });
          // The supplemental step verifies its shared package before it writes its own Project outputs.
          // A downstream consumer needs both scopes after those outputs have been written.
          const preparesConsumer = shared && provider.pluginId === position.pluginId;
          if (!verifiedDelivery || !after || after.blockers.length || after.observation !== 'verified' || after.content !== 'satisfied'
            || shared && !preparesConsumer && (!consumer || unit?.kind !== 'unit-mutation' || assessmentSummary(
              projectProviderAssessment(after, latest.boundGraph?.providers.get(unit.providerKey), consumer)) !== 'ready')) {
            const code = shared ? 'dependencyInstallFailed' : 'userProviderNotSatisfied';
            throw new Error(`${code}: ${provider.pluginId} could not be reverified after operation inputs changed.`);
          }
          if (!preparesConsumer) providerEpochs.set(id, epoch);
        }
      }
      verifiedEpoch = epoch;
    };
    if (observeContext && observeCwd) {
      await runWithInventoryReadAdmission(
        labeledAdmission(position.agent),
        {
          cwd: observeCwd,
          env: observeContext.env,
          includeGenericUser: false,
          platforms: position.agent === 'generic' ? [] : [position.agent],
        },
        runRecheck,
        recheckSignal,
      );
    } else {
      await runRecheck();
    }
    return verifiedEpoch;
  }
  async function verifyProvider(group: InstallGroup, check: ProviderCheck): Promise<void> {
    const provider: Position = { pluginId: check.pluginId, agent: check.target, scope: 'user' };
    const key = positionKey(provider);
    const cleanup = group.child;
    const owner = targetGroup.get(key);
    const outcome = owner && receipts.get(owner)?.targetResults.find((item) => positionKey(item) === key);

    const observeContext = cleanup?.context
      ?? children.find((child) => child.context.projectRoot)?.context
      ?? owner?.child?.context
      ?? children[0]?.context;
    const observeCwd = observeContext?.projectRoot ?? observeContext?.executionCwd;
    const current = () => observeContext && observeCwd
      ? runWithInventoryReadAdmission(
          labeledAdmission(check.target),
          {
            cwd: observeCwd,
            env: observeContext.env,
            includeGenericUser: check.target === 'generic',
            platforms: check.target === 'generic' ? [] : [check.target],
          },
          () => options.observeProviders([check.pluginId], [check.target]),
          signal,
        )
      : options.observeProviders([check.pluginId], [check.target]);
    const block = (code: string) => {
      failed.add(key);
      const diagnostic = { code, pluginId: check.pluginId, message: `无法核验 ${check.pluginId}（${check.target}/project）的个人提供者。`,
        subject: { pluginId: check.pluginId, target: check.target, scope: 'project' as const } };
      blockers.set(group.id, diagnostic);
      if (!cleanup) return;
      const receipt = receipts.get(group) ?? structuredClone(cleanup.receipt);
      receipt.ok = false;
      receipt.blockers.push(diagnostic);
      for (const target of receipt.targetResults) {
        failed.add(positionKey(target));
        target.blockers.push(diagnostic);
        state(target, 'skipped', code);
      }
      receipts.set(group, receipt);
    };
    if (failed.has(key) || gatePrerequisites.get(check)?.some((prior) => failed.has(positionKey(prior)))) {
      if (cleanup) block('providerSwitchVerificationFailed');
      else failed.add(key);
      return;
    }
    if (check.projectCopy === 'blocked') { block('projectSkillProviderConflict'); return; }
    if (!cleanup && (!outcome || outcome.execution === 'no-op')) return;
    try {
      if (cleanup) {
        const before = await current();
        if (!confirmedProvider(before, check, 'owned')) { block('providerSwitchVerificationFailed'); return; }
        // Grok changes its visible source only when the Project package is removed.
        // A surviving rule alone already has the personal provider in view.
        const switchesGrokSource = check.target === 'grok' && before.scopedObservations?.some((target) =>
          target.pluginId === check.pluginId && target.agent === 'grok' && target.scope === 'project'
          && target.deploymentObservations?.some(({ after }) => after.package === 'present'));
        const grok = switchesGrokSource ? reviewedGrokRetirement(cleanup, before, check, runtime) : undefined;
        if (switchesGrokSource && !grok) { block('providerSwitchVerificationFailed'); return; }
        const old = cleanup.receipt.requestedTargets[0]!;
        state(old, 'running');
        // The reviewed writer rechecks ownership immediately before retirement.
        // Keep lock order transitionAdmission -> admission so surplus cleanup shares leaf exclusion with siblings.
        const receipt = await transitionAdmission.run(
          [{ kind: 'key', value: `cleanup:${check.target}` }],
          () => executeScopedRecovery(cleanup, { yes: options.yes, runtime }),
          undefined,
          check.target,
          check.target === 'generic' ? 'local' : nativePlanLane(cleanup),
        );
        receipts.set(group, receipt);
        state(old, 'completed');
        if (!receipt.ok) { block('providerSwitchCleanupFailed'); return; }
        if (check.target === 'grok') runtime.nativeObservationBatch?.invalidatePlatform('grok', 'inspect');
        if (grok && !grok(receipt)) {
          block('providerSwitchVerificationFailed');
          return;
        }
      }
      const epoch = awHomeMutationEpoch(token, 'inputs');
      if (!confirmedProvider(await current(), check, 'absent')) block('userProviderNotSatisfied');
      else checkedEpochs.set(check, epoch);
    } catch (error) {
      if (recoveryInterruptionCode(error, signal)) throw error;
      block(cleanup ? 'providerSwitchVerificationFailed' : 'userProviderNotSatisfied');
    }
  }
  const tasks: InstallTask<void>[] = groups.map((group) => ({
    id: group.id, dependencies: [...group.dependencies], resources: [],
    run: async () => {
      try {
        if (group.check) {
          await verifyProvider(group, group.check);
          return;
        }
        for (const target of group.targets) {
          const unit = reviewed.nodes.get(unitActionId(target));
          if (unit?.kind === 'unit-mutation') for (const code of unit.blockerCodes) {
            if (!target.blockers.some((item) => item.code === code)) target.blockers.push({ code, message: code });
          }
          const provider = group.providerPositions.get(target)?.find((item) => failed.has(positionKey(item)));
          if (provider) target.blockers.push({ code: group.child?.command === 'cleanup' ? 'dependencyStillRequired'
            : provider.scope === 'user' && target.scope === 'project'
            ? 'userProviderNotSatisfied' : 'dependencyApplyFailed',
            pluginId: provider.pluginId, message: `依赖提供者 ${provider.pluginId}（${provider.agent}/${provider.scope}）未完成。` });
          if (entries.some((entry) => consumesPackage(target, entry) && packageFailed(entry))) {
            target.blockers.push({ code: 'commandPackageProviderNotSatisfied', message: '所需托管命令包未完成。' });
          }
        }
        for (const target of group.targets) {
          if (target.blockers.length) state(target, 'skipped', target.blockers[0]!.code);
        }
        const child = group.child;
        if (!child) {
          for (const entry of group.packages) {
            await applyStandalone(entry);
            if (packageFailed(entry)) {
              blockers.set(group.id, { code: 'commandPackageProviderNotSatisfied', message: entry.pluginId });
            }
          }
          return;
        }
        const platform = group.targets[0]!.agent;
        const generic = platform === 'generic';
        const migrations = new Map(group.targets.flatMap((target) => {
          const migration = codexMigrations.get(positionKey(target));
          return migration ? [[target.pluginId, migration] as const] : [];
        }));
        const childRuntime: RebuildCommandRuntime = { ...runtime,
          installAdmission: labeledAdmission(platform),
          batchInstallPlatform: child.runtime.batchInstallPlatform ?? (child.command === 'cleanup' && platform !== 'generic'
            ? platform : undefined),
          codexActivationMigrations: migrations,
          inheritedProviderInputEpoch: () => awHomeMutationEpoch(token, 'inputs'),
          recheckInheritedProviders: (identity, callSignal) => identity.pluginId
            ? recheckInheritedProviders({ pluginId: identity.pluginId, agent: identity.platform, scope: identity.scope }, callSignal) : Promise.resolve(undefined) };
        const ownedPackages = (identity: { pluginId?: string; platform: Position['agent']; scope: Position['scope'] }) =>
          group.packages.filter((entry) => consumesPackage({ pluginId: identity.pluginId ?? '', agent: identity.platform, scope: identity.scope }, entry));
        if (generic) {
          for (const entry of group.packages) {
            const consumers = group.targets.filter((target) => consumesPackage(target, entry));
            if (consumers.some((target) => !target.blockers.length)) await applyStandalone(entry, 'generic');
            if (packageFailed(entry)) for (const target of consumers) {
              target.blockers.push({ code: 'commandPackageProviderNotSatisfied', message: '所需托管命令包未完成。' });
            }
          }
        } else if (group.packages.length) childRuntime.nativeTargetExecution = {
          produces: (identity) => ownedPackages(identity).length > 0,
          async beforeApply(identity) {
            const results: CommandProducerResult[] = [];
            for (const entry of ownedPackages(identity)) results.push(...await applyPackage(entry, identity.platform));
            return results;
          },
          blocked: (identity, code) => ownedPackages(identity).flatMap((entry) => {
            const normalized = code === 'dependencyInstallFailed' ? 'dependencyApplyFailed' : code;
            if ((packageOwners.get(entry)?.length ?? 0) > 1) {
              ownerPackageBlockers.set(entry, ownerPackageBlockers.get(entry) ?? normalized);
              return [];
            }
            return blockPackage(entry, normalized);
          }),
        };
        const execute = async () => {
          const checked = await checkSharedPackageEffects(child, receipts.values(), childRuntime, reviewed.nodes);
          return options.transitionDispatch ? options.transitionDispatch(checked, group.targets, childRuntime) : executeCheckedScopedInstall(checked, { runtime: childRuntime, yes: options.yes, portableProgress,
            ...(generic ? { pluginIds: group.targets.map((target) => target.pluginId) } : {}) });
        };
        const receipt = await measureRecoveryPerformanceStage(runtime, 'recovery.child.execute', () =>
          options.transitionDispatch && !generic
            ? transitionAdmission.run(nativeTransitionResources(child), execute, undefined, platform, nativePlanLane(child))
            : execute());
        receipts.set(group, receipt);
        for (const target of receipt.targetResults) {
          if (options.existingOnly && target.blockers.some((error) => error.code === 'dependencyInstallFailed')) {
            for (const error of target.blockers) if (error.code === 'dependencyInstallFailed') error.code = 'dependencyApplyFailed';
            if (target.execution === 'failed') target.execution = 'not-run';
          }
          if (target.blockers.length || !['applied', 'no-op'].includes(target.execution)) failed.add(positionKey(target));
          const reason = target.blockers[0]?.code ?? receipt.blockers[0]?.code;
          if (target.execution === 'not-run') state(target, 'skipped', reason ?? 'dependencyApplyFailed');
          else if (failed.has(positionKey(target))) state(target, 'failed', reason ?? 'targetApplyFailed');
          else state(target, target.execution === 'no-op' ? 'unchanged' : 'completed');
        }
        // A child may skip its native callback (preflight failure or a healthy wider provider).
        for (const entry of group.packages) {
          if (!produced.has(entry)) {
            const owner = receipt.targetResults.find((target) => consumesPackage(target, entry));
            const blocker = owner?.blockers[0] ?? receipt.blockers[0];
            if (owner && !blocker && !failed.has(positionKey(owner))) await applyStandalone(entry, owner.agent);
            settlePackageOwner(entry, group, blocker?.code ?? 'commandPackageProviderNotSatisfied');
          } else {
            remainingOwners.get(entry)?.delete(group);
          }
        }
      } catch (error) {
        const interruptionCode = recoveryInterruptionCode(error, signal);
        if (error instanceof RecoveryInterruptedError) {
          if (interruptionCode) for (const target of error.receipt.targetResults) {
            if (target.execution === 'not-run' && !target.blockers.length) target.blockers.push({ code: interruptionCode, message: interruptionCode });
          }
          receipts.set(group, error.receipt);
        }
        for (const entry of group.packages) {
          settlePackageOwner(entry, group, interruptionCode ?? 'commandPackageProviderNotSatisfied');
        }
        stop.abort(error);
        throw error;
      } finally {
        for (const entry of group.packages) {
          settlePackageOwner(entry, group);
        }
      }
    },
  }));
  report();
  let interruption: unknown;
  try {
    await runInstallTasks(tasks, { signal, admission: null });
  } catch (error) {
    const code = recoveryInterruptionCode(error, options.runtime.signal);
    if (!code) throw error;
    interruption = error;
    for (const group of groups) {
      if (!group.child || receipts.has(group)) continue;
      const receipt = structuredClone(group.child.receipt);
      receipt.ok = false;
      receipt.errors = [ { code, message: code } ];
      receipt.targetResults = structuredClone(group.targets);
      for (const target of receipt.targetResults) {
        const running = ['running', 'verifying'].includes(states.get(positionKey(target))?.value ?? '');
        target.execution = running ? 'partial' : 'not-run';
        target.observation = 'unknown';
        if (running) target.content = 'unknown';
        target.blockers.push({ code, message: code });
        receipt.outputsMayHaveChanged ||= running;
      }
      receipt.remainingTargets = receipt.targetResults.map(({ pluginId, scope, agent, delivery }) => ({ pluginId, scope, agent, delivery }));
      receipt.recoveryActions = receipt.remainingTargets.map((item) =>
        `aw plugin sync ${item.pluginId} --context ${item.scope} --target ${item.agent}`);
      receipts.set(group, receipt);
    }
  }
  const commands = entries.flatMap((entry) => produced.get(entry)
    ?? blockPackage(entry, recoveryInterruptionCode(interruption, signal) ?? ownerPackageBlockers.get(entry) ?? 'commandPackageProviderNotSatisfied'));
  return { receipts: groups.flatMap((group) => receipts.get(group) ?? []), commands,
    blockers: groups.flatMap((group) => blockers.get(group.id) ?? []), interruption };
}

function reviewedGrokRetirement(cleanup: RecoveryPlan, before: RecoveryStatus, check: ProviderCheck,
  runtime: RebuildCommandRuntime): ((receipt: RecoveryReceipt) => boolean) | undefined {
  const projectRoot = cleanup.context.projectRoot;
  const results = runtime.preparedArtifactRenderResults;
  if (!projectRoot || !results) return;
  const deployment = (scope: Position['scope']) => before.scopedObservations?.find((target) =>
    target.pluginId === check.pluginId && target.agent === 'grok' && target.scope === scope)?.deploymentObservations
    ?.find(({ after }) => after.nativeIdentity?.route === (scope === 'project' ? 'grok-directory' : 'grok-cli'))?.after;
  const project = deployment('project');
  const user = deployment('user');
  const reviewedRemoval = cleanup.nativeGroups.some(({ preview }) => preview.operationPlan?.actions.some((action) =>
    action.kind === 'removeOwnedArtifact' && action.pluginId === check.pluginId && action.platform === 'grok'
    && action.scope === 'project' && action.path === project?.nativeIdentity?.sourceLocation));
  if (!project || !user || !reviewedRemoval || !prepareGrokRetirementProof(projectRoot, project, user)) return;
  return (receipt) => {
    const backend = receipt.targetResults.find((item) => item.pluginId === check.pluginId && item.scope === 'project')?.backend as RebuildReceiptJson | undefined;
    const removed = backend?.command === 'cleanup' && backend.ok ? backend.targetResults.find(({ target }) =>
      target.pluginId === check.pluginId && target.platform === 'grok' && target.scope === 'project')?.removed : undefined;
    return !!removed?.length && recordPreparedGrokProjectRetirement(results, projectRoot, project, user, removed);
  };
}

type NativeGroup = RecoveryPlan['nativeGroups'][number];
type SharedPackageChange = { plan: FrozenDeploymentPlan; contentDigest: string };

function acknowledgedSharedPackageChanges(receipts: Iterable<RecoveryReceipt>, platform: AgentId,
  actions: ReadonlyMap<string, ActionNode>): Map<string, SharedPackageChange[]> {
  const changes = new Map<string, SharedPackageChange[]>();
  for (const receipt of receipts) for (const target of receipt.targetResults) {
    if (target.agent !== platform || target.scope !== 'user' || target.execution !== 'applied'
      || target.observation !== 'verified' || target.content !== 'satisfied' || target.blockers.length) continue;
    const reviewed = actions.get(unitActionId(target));
    if (reviewed?.kind !== 'unit-mutation') continue;
    for (const plan of reviewed.frozenDeploymentPlans) {
      const { binding } = plan;
      const contentDigest = plan.projections.find(({ bundle }) => bundle)?.bundle?.contentDigest;
      const executed = target.deploymentReceipts?.find(({ bindingId }) => bindingId === binding.id);
      if (!contentDigest || !executed || executed.after.physicalKey !== binding.physicalKey
        || executed.after.package !== 'present' || executed.after.ownership !== 'aw' || executed.after.registration !== 'present'
        || executed.after.packageSourceIdentity !== binding.plugin.sourceIdentity) continue;
      if (!plan.effects.some((effect) => effect.physicalKey === binding.physicalKey
        && ['publish-package', 'register', 'refresh', 'activate'].includes(effect.kind)
        && executed.effects.some((actual) => actual.id === effect.id && actual.status === 'applied' && actual.mutation === 'confirmed'))) continue;
      changes.set(binding.plugin.pluginId, [...changes.get(binding.plugin.pluginId) ?? [], { plan, contentDigest }]);
    }
  }
  return changes;
}

async function verifySharedPackageBytes({ plan, contentDigest }: SharedPackageChange): Promise<boolean> {
  const { binding, evidence } = plan;
  const owner = evidence.ownership.find(({ component, physicalKey }) => component.kind === 'owned-directory'
    && component.path === evidence.layout.packageRoot && physicalKey === binding.physicalKey)?.component;
  if (owner?.kind !== 'owned-directory') return false;
  const [marker, actual] = await Promise.all([
    readSkillOwnerMarker({ skillRoot: owner.path, allowedRoot: owner.allowedRoot, expectedIdentity: owner.identity }),
    readPlatformPackageContentDigest(owner.path),
  ]);
  return marker?.physicalKey === binding.physicalKey && marker.sourceIdentity === binding.plugin.sourceIdentity
    && actual === contentDigest;
}

/** Normalize only the reconcile labels explained by a verified earlier scope write. */
async function equivalentAfterUserInstall(group: NativeGroup, next: OperationPlan,
  providers: ReadonlyMap<string, SharedPackageChange[]>): Promise<boolean> {
  const previous = group.preview.operationPlan!;
  const changes = new Map<string, string>();
  const owners = [...next.evidence.targetOwnerFingerprints];
  for (const [index, owner] of owners.entries()) {
    if (owner.platform !== group.platform || owner.fingerprint !== JSON.stringify({ state: 'present', errorCode: null })) continue;
    const placement = group.preview.dependencyPlan?.targets.find((target) => target.pluginId === owner.pluginId
      && target.platform === owner.platform && target.resolvedScope === owner.scope);
    if (!placement || placement.errorCode || placement.action === 'block' || !['partial', 'absent'].includes(placement.state)) continue;
    const provider = providers.get(owner.pluginId)?.find(({ plan }) => owner.scope === 'user'
      || previous.deploymentPlans?.some((peer) => peer.binding.scope.kind === owner.scope
        && peer.binding.physicalKey === plan.binding.physicalKey && peer.binding.route === plan.binding.route
        && peer.binding.plugin.version === plan.binding.plugin.version
        && peer.evidence.layout.packageRoot === plan.evidence.layout.packageRoot));
    if (!provider) continue;
    const reviewed = previous.evidence.targetOwnerFingerprints.find((item) => item.pluginId === owner.pluginId
      && item.platform === owner.platform && item.scope === owner.scope);
    if (!reviewed || !await verifySharedPackageBytes(provider)) continue;
    const prefix = [owner.pluginId, owner.platform, owner.scope].join(':');
    const action = placement.relation === 'dependency' ? 'keep' : group.command === 'reinstall' ? 'reinstall' : 'install';
    changes.set(`${prefix}:${action}`, `${prefix}:${placement.action}`);
    owners[index] = reviewed;
  }
  return changes.size > 0 && createOperationPlan({ ...next, changes: next.changes.map((change) => changes.get(change) ?? change),
    evidence: { ...next.evidence, targetOwnerFingerprints: owners } }).planFingerprint === previous.planFingerprint;
}

async function checkSharedPackageEffects(child: RecoveryPlan, previous: Iterable<RecoveryReceipt>,
  runtime: RebuildCommandRuntime, actions: ReadonlyMap<string, ActionNode>): Promise<RecoveryPlan> {
  const platform = child.runtime.batchInstallPlatform;
  if (child.options.scope !== 'project' || !platform || platformPlacementPolicy(platform).packageLayout !== 'shared-user-package') return child;
  const providers = acknowledgedSharedPackageChanges(previous, platform, actions);
  if (!providers.size) return child;
  const next = { ...child, nativeGroups: [...child.nativeGroups], receipt: structuredClone(child.receipt) };
  for (const [index, group] of child.nativeGroups.entries()) {
    if (!group.preview.operationPlan || !group.preview.dependencyPlan?.targets.some((target) =>
      providers.has(target.pluginId))) continue;
    // The write driver already invalidated inspection when it changed the User package.
    // Rebase against that live locked batch, including when the old preview belongs to another scope.
    const candidate = { ...child, nativeGroups: [{ ...group }], runtime: { ...child.runtime, ...runtime,
      nativeObservationBatch: runtime.nativeObservationBatch },
      receipt: structuredClone(child.receipt) };
    try {
      await refreshRecoveryNativePreviews(candidate, runtime.catalogReadScope, runtime.signal);
      const checked = candidate.nativeGroups[0]!;
      if (checked.preview.operationPlan && (checked.preview.operationPlan.planFingerprint === group.preview.operationPlan.planFingerprint
        || await equivalentAfterUserInstall(group, checked.preview.operationPlan, providers))) {
        next.nativeGroups[index] = checked;
        continue;
      }
    } catch (error) { if (recoveryInterruptionCode(error, runtime.signal)) throw error; }
    for (const target of next.receipt.targetResults) if (group.pluginIds.includes(target.pluginId)) {
      target.blockers.push({ code: 'operationReviewStale', message: '确认依据已改变，请重新检查并确认。' });
    }
  }
  return next;
}
