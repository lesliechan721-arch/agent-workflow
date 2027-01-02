import type { LifecycleData as WireLifecycleData, LifecycleNodeResult as WireLifecycleNodeResult } from '../ui/ui-contract.js';
export type { SkippedBlockedTargetDto } from '../ui/ui-contract.js';
import type { Scope } from '../types.js';
import { providerKey, type ProviderKey } from '../lifecycle/bound-graph.js';
import type { CrossScopeActionLevel } from '../lifecycle/action-planner.js';
import { deriveReceiptRecoveryFrontier, nativeSourceRecovery, preferLocatedOwnershipConflicts, projectPublicNextAction,
  type DeploymentRecoveryContext } from '../lifecycle/recovery-advisor.js';
import { evaluateStatus, projectProviderAssessment, projectRootTarget, type DependencyStatusEntry,
  type ProviderAssessment, type RootTargetStatus } from '../lifecycle/status-evaluator.js';

import { recoverySummaryErrors, type RecoveryDiagnostic, type RecoveryReceipt, type RecoveryTarget } from '../recovery/receipt.js';
import type { NativeToolChange } from '../utils/native-tool-review.js';
import type { CommandResult, Confirmation, Diagnostic } from '../output/public-result.js';
import type { PublicResultCommandId } from '../output/public-command-ids.js';
import { commandResult, type PublicCommandProducerResult } from '../output/public-result.js';
import { publicDiagnostic, uniqueLifecycleDiagnostics } from '../output/lifecycle-diagnostics.js';
import { skillInvocationDiagnostics } from '../output/skill-invocation-notices.js';
import { HOST_PERMISSION_ADDITIONAL_IMPACT, isDeliveryNoticeCode, projectComponentDelivery, projectComponentGap, type ComponentDelivery } from '../output/component-delivery.js';
import { SKILL_INVOCATION_NOTICE } from '../utils/skill-invocation-warning.js';
import { getCommandPackageId } from '@lesliechan721/aw-plugin-core/manifest';
import type { DeploymentReceipt, ProductInstallation, FrozenDeploymentPlan, PlannedEffect } from '../platforms/contracts.js';
import { projectDeploymentObservation, projectDeploymentExclusion, type PublicDeploymentObservation, type PublicDeploymentObservationFacts, type PublicDeploymentExclusion } from '../output/deployment-observation.js';
export { publicDiagnostic };
export { projectDeploymentObservation, projectDeploymentExclusion, type PublicDeploymentObservation, type PublicDeploymentExclusion };
import type { ComponentUnmet, ComponentOmission, PluginComponent } from '@lesliechan721/aw-plugin-core/manifest';

export interface PublicDeploymentPlan {
  bindingId: string;
  physicalKey: string;
  products: ProductInstallation[];
  expected: { components: Array<Pick<PluginComponent, 'id' | 'kind' | 'name'>>; omitted: ComponentOmission[]; unmet: ComponentUnmet[] };
  effects: PlannedEffect[];
  sharedReferences: FrozenDeploymentPlan['evidence']['sharedReferences'];
}

export interface PublicDeploymentResult extends Omit<DeploymentReceipt, 'after'> {
  products: ProductInstallation[];
  after: PublicDeploymentObservationFacts;
}
export interface LifecycleNodeResult extends WireLifecycleNodeResult {
  providerKey: ProviderKey;
  delivery: RecoveryTarget['delivery'];
  execution: RecoveryTarget['execution'];
  crossScopeLevel?: CrossScopeActionLevel;
  postAssessment: ProviderAssessment | null;
  requiredBy: string[];
  blockerCodes: string[];
  relation?: RecoveryTarget['relation'];
  deploymentReceipts?: PublicDeploymentResult[];
  deploymentPlans?: PublicDeploymentPlan[];
  deploymentObservations?: PublicDeploymentObservation[];
  deploymentExclusions?: PublicDeploymentExclusion[];
  componentGaps?: ComponentDelivery['componentGaps'];
  partialDelivery?: true;
}

export interface LifecycleData extends WireLifecycleData {
  schemaVersion: 3;
  request: { plugins: string[]; scope: Scope | null; context: Scope; targets: string[];
    targetOrigin: 'argument' | 'preference' | 'none'; mode: 'apply' | 'requirements-only' | 'outputs-only' };
  confirmation: Confirmation | null;
  changes: NonNullable<WireLifecycleData['changes']>;
  requirements: RecoveryReceipt['intent'];
  nodeResults: LifecycleNodeResult[];
  rootResults: RootTargetStatus[];
  remainingTargets: NonNullable<WireLifecycleData['remainingTargets']>;
  coverage: { scopes: Scope[]; currentProject: boolean; otherProjects: 'unobserved' };
  commandResults?: PublicCommandProducerResult[];
  nativeToolChanges?: NativeToolChange[];
}

export function projectPlanReadiness(plan: import('../lifecycle/operation-types.js').RecoveryPlan): Pick<LifecycleData,
  'proceedable' | 'skippedBlockedTargets'> {
  const targets = plan.receipt.targetResults.filter(target =>
    target.satisfaction !== 'excluded' && target.satisfaction !== 'unsupported');
  const skippedBlockedTargets = targets.flatMap(({ pluginId, agent, scope, blockers }) => {
    const blocker = blockers.find(item => !isDeliveryNoticeCode(item.code));
    return blocker ? [{ pluginId, target: agent, scope, blockerCode: blocker.code, recoveryHintKey: blocker.code }] : [];
  });
  const commandTarget = plan.standaloneCommands?.entries.some(({ action }) =>
    plan.receipt.requestedRoots.includes(action.pluginId));
  const proceedable = !plan.blockExecution && (targets.length > skippedBlockedTargets.length || Boolean(commandTarget));
  return { proceedable, skippedBlockedTargets };
}

export function emptyLifecycleChanges(): LifecycleData['changes'] {
  return { requirements: 'none', preferences: 'none', config: 'none', sources: 'none', outputs: 'none' };
}

export function createLifecycleData(request: LifecycleData['request'], requirements: LifecycleData['requirements'],
  coverage: LifecycleData['coverage']): LifecycleData {
  return { schemaVersion: 3, request, requirements, confirmation: null, changes: emptyLifecycleChanges(),
    nodeResults: [], rootResults: [], remainingTargets: [], coverage };
}

export function projectDeploymentNotices(targets: readonly RecoveryTarget[]): Diagnostic[] {
  const diagnostics = [...skillInvocationDiagnostics(targets)];
  for (const target of targets) {
    const subject = { pluginId: target.pluginId, target: target.agent, scope: target.scope };
    const deployment = (target.deploymentReceipts ?? []).flatMap(({ diagnostics, effects }) =>
      [...diagnostics, ...effects.flatMap((effect) => effect.diagnostics)]);
    for (const blocker of target.blockers) {
      if (isDeliveryNoticeCode(blocker.code)) diagnostics.push(publicDiagnostic(blocker, blocker.subject ?? subject));
    }
    for (const notice of deployment) {
      if (isDeliveryNoticeCode(notice.code)) diagnostics.push(publicDiagnostic(notice, notice.subject ?? subject, notice.severity));
    }
    for (const notice of target.reasons ?? []) {
      if (isDeliveryNoticeCode(notice.code) && !deployment.some((entry) => entry.code === notice.code
        && JSON.stringify(entry.subject ?? subject) === JSON.stringify(notice.subject ?? subject)
        && entry.detail?.reasonCode === notice.detail?.reasonCode
        && (notice.code !== HOST_PERMISSION_ADDITIONAL_IMPACT
          || entry.message === notice.message && JSON.stringify(entry.detail) === JSON.stringify(notice.detail))
        && JSON.stringify(entry.detail?.skippedPermissionActions) === JSON.stringify(notice.detail?.skippedPermissionActions))) {
        diagnostics.push(publicDiagnostic(notice, notice.subject ?? subject, 'warning'));
      }
    }
  }
  return [...new Map(diagnostics.map((entry) => [JSON.stringify(entry), entry])).values()];
}

export function projectRelatedProjectPermissionFailures(targets: readonly RecoveryTarget[]): Diagnostic[] {
  const failures = targets.flatMap(({ blockers }) => blockers.filter(({ code, detail }) =>
    code === 'permissionRelatedProjectUpdateIncomplete' && detail?.path).map((entry) => publicDiagnostic(entry)));
  return [...new Map(failures.map((entry) => [JSON.stringify(entry), entry])).values()];
}

export function projectDeploymentPlan(value: FrozenDeploymentPlan): PublicDeploymentPlan {
  return { bindingId: value.binding.id, physicalKey: value.binding.physicalKey,
    products: value.binding.consumers.map((product) => ({ id: product.id, product: product.product,
      version: product.version, availability: product.availability, reasonCodes: [...product.reasonCodes],
      entry: product.entry ? { ...product.entry } : null })),
    expected: { components: value.expected.components.map((component) => ({ id: component.id, kind: component.kind, name: component.name })),
      omitted: value.expected.omitted.map((component) => ({ id: component.id, kind: component.kind, reason: component.reason,
        ...(component.name === undefined ? {} : { name: component.name }) })),
      unmet: value.expected.unmet.map(projectComponentGap) },
    effects: value.effects.map((effect) => ({ id: effect.id, kind: effect.kind, physicalKey: effect.physicalKey,
      ...(effect.activationKey ? { activationKey: effect.activationKey } : {}), componentIds: [...effect.componentIds], destination: effect.destination, destructive: effect.destructive })),
    sharedReferences: value.evidence.sharedReferences };
}

export function projectDeploymentReceipt(value: NonNullable<RecoveryTarget['deploymentReceipts']>[number], context?: DeploymentRecoveryContext): PublicDeploymentResult {
  const all = [...value.diagnostics, ...value.effects.flatMap((effect) => effect.diagnostics)]
    .map((entry) => publicDiagnostic(entry, entry.subject, entry.severity));
  const project = (entry: Diagnostic): Diagnostic => {
    const diagnostic = publicDiagnostic(entry, entry.subject, entry.severity);
    const native = nativeSourceRecovery(diagnostic, all, context);
    return native ? { ...diagnostic, message: `${diagnostic.message} ${native.message}` } : diagnostic;
  };
  return {
    ...projectDeploymentObservation(value),
    effects: value.effects.map((effect) => ({ id: effect.id, status: effect.status, mutation: effect.mutation,
      diagnostics: effect.diagnostics.filter(({ code }) => code !== SKILL_INVOCATION_NOTICE).map(project) })),
    unmet: value.unmet.map((gap) => ({ ...projectComponentGap(gap), productIds: [...gap.productIds] })),
    reload: value.reload,
    diagnostics: value.diagnostics.filter(({ code }) => code !== SKILL_INVOCATION_NOTICE).map(project),
  };
}

export function mergeProducerResults(previous: Pick<LifecycleData, 'commandResults' | 'nativeToolChanges'>, data: LifecycleData): void {
  const commands = new Map((previous.commandResults ?? []).map((entry) => [entry.packageId, entry]));
  for (const entry of data.commandResults ?? []) {
    const key = entry.packageId;
    const before = commands.get(key);
    commands.set(key, before ? { ...entry,
      state: before.state === 'completed' && entry.state === 'completed' ? 'completed'
        : before.state === 'failed' && entry.state === 'failed' ? 'failed' : 'partial',
      action: entry.action === 'unchanged' ? before.action : entry.action,
      blockerCodes: [...new Set([...before.blockerCodes, ...entry.blockerCodes])],
    } : entry);
  }
  const tools = new Map((previous.nativeToolChanges ?? []).map((entry) => [getCommandPackageId(entry.producer), entry]));
  for (const entry of data.nativeToolChanges ?? []) {
    const key = getCommandPackageId(entry.producer);
    const before = tools.get(key);
    tools.set(key, before ? { ...entry, before: before.before } : entry);
  }
  if (previous.commandResults || data.commandResults) data.commandResults = [...commands.values()];
  if (previous.nativeToolChanges || data.nativeToolChanges) data.nativeToolChanges = [...tools.values()];
}

export function projectLifecycleNode(target: RecoveryTarget, receipt?: RecoveryReceipt): LifecycleNodeResult {
  const { pluginId, agent, scope, delivery, execution, relation, crossScopeLevel } = target;
  const key = providerKey(agent, target.providerScope ?? scope, pluginId);
  const observed = target.observation !== 'unknown' || target.content === 'conflict' || target.content === 'absent'
    || target.deploymentObservations?.length
    || target.deploymentReceipts?.length || target.installedVersion !== undefined || target.installedComponentIds?.length;
  const postAssessment = observed ? projectProviderAssessment(target, receipt?.finalGraph?.providers.get(key)) : null;
  return { providerKey: key, pluginId, target: agent, scope, delivery, execution, postAssessment,
    requiredBy: [...target.requiredBy], blockerCodes: [...new Set(target.blockers.map(({ code }) => code))],
    ...(crossScopeLevel ? { crossScopeLevel } : {}), ...(relation ? { relation } : {}),
    ...(target.componentGaps ? { componentGaps: projectComponentDelivery(target).componentGaps } : {}),
    ...(target.deploymentPlans ? { deploymentPlans: target.deploymentPlans.map(projectDeploymentPlan) } : {}),
    ...(target.deploymentObservations ? { deploymentObservations: target.deploymentObservations.map(projectDeploymentObservation) } : {}),
    ...(target.deploymentExclusions ? { deploymentExclusions: target.deploymentExclusions.map(projectDeploymentExclusion) } : {}),
    ...(target.deploymentReceipts ? { deploymentReceipts: target.deploymentReceipts.map((entry) => projectDeploymentReceipt(entry,
      receipt ? { receipt, target } : undefined)) } : {}),
  };
}

export function projectLifecycleResults(receipt: RecoveryReceipt): Pick<LifecycleData, 'nodeResults' | 'rootResults'> {
  const nodeResults = receipt.targetResults.map((target) => projectLifecycleNode(target, receipt));
  if (receipt.rootResults) return { nodeResults, rootResults: [...receipt.rootResults] };
  const requestedRoots = new Set(receipt.requestedRoots);
  if (receipt.finalGraph && (receipt.command === 'install' || receipt.command === 'sync' || receipt.rebuildsRequestedRoots)) {
    const positions = new Set(receipt.requestedTargets.map(({ pluginId, agent, scope }) => providerKey(agent, scope, pluginId)));
    const roots = receipt.finalGraph.roots.filter(({ rootPluginId, requirementScope, target }) => requestedRoots.has(rootPluginId)
      && positions.has(providerKey(target, requirementScope, rootPluginId)));
    if (roots.length) {
      const report = evaluateStatus({ ...receipt.finalGraph, roots }, { targets: receipt.targetResults });
      return { nodeResults, rootResults: [...report.rootResults] };
    }
  }
  const dependencies = new Map<ProviderKey, DependencyStatusEntry[]>();
  receipt.targetResults.forEach((target, index) => {
    if (target.relation !== 'dependency' || !target.contributions?.length) return;
    const assessment = nodeResults[index]?.postAssessment ?? projectProviderAssessment(target);
    for (const { root, scope, path } of target.contributions) {
      const key = providerKey(target.agent, scope, root);
      const entries = dependencies.get(key) ?? [];
      entries.push({ kind: 'bound', pluginId: target.pluginId, providerScope: assessment.physicalScope, viaPath: path, assessment });
      dependencies.set(key, entries);
    }
  });
  const rootResults = receipt.targetResults.filter((target) => target.relation === 'root'
    || (!target.relation && requestedRoots.has(target.pluginId))).map((target) => projectRootTarget(target,
    dependencies.get(providerKey(target.agent, target.requirementScope ?? target.scope, target.pluginId))));
  return { nodeResults, rootResults };
}

export function filterUnexplainedReceiptSummaryErrors(receipt: RecoveryReceipt): RecoveryDiagnostic[] {
  const targetResults = Array.isArray(receipt.targetResults) ? receipt.targetResults : [];
  const normalized: RecoveryReceipt = {
    ...receipt,
    blockers: Array.isArray(receipt.blockers) ? receipt.blockers : [],
    errors: Array.isArray(receipt.errors) ? receipt.errors : [],
    targetResults,
  };
  const locatedBlockers = targetResults.flatMap((target) =>
    (target.blockers ?? [])
      .filter(({ code }) => !isDeliveryNoticeCode(code))
      .map((blocker) => ({ target, blocker })),
  );
  return recoverySummaryErrors(normalized).filter((error) => {
    const errorPluginId = error.subject?.pluginId ?? error.pluginId;
    const errorTarget = error.subject?.target;
    const errorScope = error.subject?.scope;
    const errorSourceId = error.subject?.sourceId;
    const errorField = error.subject?.field;
    const errorDetailEntries = Object.entries(error.detail ?? {}).filter(([, value]) => value !== undefined);
    return !locatedBlockers.some(({ target, blocker }) => {
      if (blocker.code !== error.code) return false;
      if (errorPluginId && errorPluginId !== (blocker.subject?.pluginId ?? blocker.pluginId ?? target.pluginId)) return false;
      if (errorTarget && errorTarget !== (blocker.subject?.target ?? target.agent)) return false;
      if (errorScope && errorScope !== (blocker.subject?.scope ?? target.scope)) return false;
      if (errorSourceId && errorSourceId !== (blocker.subject?.sourceId ?? target.pluginId.split('/', 1)[0])) return false;
      if (errorField && errorField !== blocker.subject?.field) return false;
      if (errorDetailEntries.length) {
        const blockerDetail = blocker.detail as Record<string, unknown> | undefined;
        if (!blockerDetail) return false;
        for (const [key, value] of errorDetailEntries) {
          const candidate = blockerDetail[key];
          if (candidate === value) continue;
          if (typeof value === 'object' && value !== null && JSON.stringify(candidate) === JSON.stringify(value)) continue;
          return false;
        }
      }
      return true;
    });
  });
}

export function collectLifecycleReceiptDiagnostics(receipt: RecoveryReceipt): Diagnostic[] {
  const targetResults = Array.isArray(receipt.targetResults) ? receipt.targetResults : [];
  const blockers = Array.isArray(receipt.blockers) ? receipt.blockers : [];
  const diagnostics = [...blockers, ...filterUnexplainedReceiptSummaryErrors(receipt)].map((entry) => publicDiagnostic(entry));
  for (const target of targetResults) {
    const subject = { pluginId: target.pluginId, target: target.agent, scope: target.scope };
    diagnostics.push(...(target.blockers ?? []).filter(({ code }) => !isDeliveryNoticeCode(code)).map((entry) =>
      publicDiagnostic(entry, { ...subject, pluginId: entry.pluginId ?? target.pluginId, ...entry.subject })));
    diagnostics.push(...(target.reasons ?? []).filter(({ code }) => code !== SKILL_INVOCATION_NOTICE && !isDeliveryNoticeCode(code))
      .map((entry) => publicDiagnostic(entry, entry.subject ?? subject, entry.code === 'hostPermissionRestored' ? 'info' : 'warning')));
  }
  diagnostics.push(...projectDeploymentNotices(targetResults));
  for (const result of receipt.commandResults ?? []) diagnostics.push(...result.errors.map((entry) => publicDiagnostic({ code: entry.code, message: entry.message },
    { pluginId: result.selector, scope: 'user' })));
  return uniqueLifecycleDiagnostics(preferLocatedOwnershipConflicts(diagnostics));
}

export function receiptResult(command: PublicResultCommandId, data: LifecycleData, receipt: RecoveryReceipt): CommandResult<LifecycleData> {
  data.requirements = { ...receipt.intent, roots: receipt.intent.roots ? [...receipt.intent.roots] : null };
  data.request.plugins = [...receipt.requestedRoots];
  const results = data.request.mode === 'requirements-only' ? { nodeResults: [], rootResults: [] } : projectLifecycleResults(receipt);
  data.nodeResults = results.nodeResults;
  data.rootResults = results.rootResults;
  data.remainingTargets = receipt.remainingTargets.map(({ pluginId, agent, scope }) => ({ pluginId, target: agent, scope }));
  if (receipt.coverage) data.coverage = { scopes: [...receipt.coverage.scopes], currentProject: receipt.coverage.scopes.includes('project'), otherProjects: 'unobserved' };
  data.changes.requirements = receipt.declarationChanged ? 'changed' : data.changes.requirements;
  data.changes.preferences = receipt.preferencesChanged ? 'changed' : data.changes.preferences;
  data.changes.config = receipt.configChanged ? 'changed' : data.changes.config;
  const commandPackageChanged = receipt.commandResults?.some(({ action, state }) => action !== 'unchanged' && state === 'completed');
  if (data.changes.outputs !== 'changed' && (commandPackageChanged || receipt.outputsMayHaveChanged)) {
    // A confirmed unregistration can leave the consumer's activation unknown.
    const outputChanged = commandPackageChanged || receipt.targetResults.some((target) => target.execution === 'applied'
      && (target.observation !== 'unknown' || target.deploymentReceipts?.some((deployment) =>
        deployment.effects.some((effect) => effect.status === 'applied' && effect.mutation === 'confirmed'))));
    data.changes.outputs = outputChanged ? 'changed' : 'unknown';
  }
  // A started backend or script may have changed external state before it failed.
  if (data.changes.outputs === 'none' && receipt.targetResults.some((target) => ['failed', 'partial'].includes(target.execution))) data.changes.outputs = 'unknown';
  if (receipt.allSatisfied !== undefined) data.allSatisfied = receipt.allSatisfied;
  if (receipt.inSync !== undefined) data.inSync = receipt.inSync;
  if (receipt.commandResults) data.commandResults = receipt.commandResults.map(({
    producer, packageId, selector, action, availability, subcommands, hasFallback, invocationSelectors, state, errors,
  }) => ({ producer, packageId, selector, action, availability, subcommands, hasFallback, state,
    ...(invocationSelectors === undefined ? {} : { invocationSelectors }),
    blockerCodes: errors.map((entry) => entry.code) }));
  if (receipt.nativeToolChanges) data.nativeToolChanges = receipt.nativeToolChanges.map(({ producer, before, after }) => ({ producer, before, after }));
  const changed = Object.values(data.changes).some((value) => value !== 'none');
  const completedOutput = receipt.targetResults.some((target) => ['applied', 'partial'].includes(target.execution)
    || (receipt.command === 'sync' || receipt.command === 'install') && target.execution === 'no-op'
    && target.observation === 'verified' && !target.blockers.length && target.satisfaction !== 'excluded' && target.satisfaction !== 'unsupported'
    && target.satisfaction !== 'not-applicable');
  const status = receipt.ok ? 'success' : changed || completedOutput ? 'partial' : 'blocked';
  const result = commandResult(command, data, { status,
    diagnostics: collectLifecycleReceiptDiagnostics(receipt) });
  if (data.request.mode === 'outputs-only') result.diagnostics.push(publicDiagnostic('outputsRetainedRequirements', undefined, 'info'));
  const sanitizedReceipt: RecoveryReceipt = { ...receipt, errors: filterUnexplainedReceiptSummaryErrors(receipt) };
  result.nextActions = projectPublicNextAction(deriveReceiptRecoveryFrontier(sanitizedReceipt, { diagnostics: result.diagnostics,
    includeDeploymentExclusions: data.request.mode === 'apply' && (command === 'plugin.install' || command === 'plugin.sync'),
  }));
  for (const { requirementState, pluginId, target, requirementScope } of data.rootResults) {
    if (requirementState !== 'unsupported' || result.diagnostics.some(({ code, subject }) => code === 'deliveryUnsupported'
      && subject?.pluginId === pluginId && subject.target === target && subject.scope === requirementScope)) continue;
    result.diagnostics.push(publicDiagnostic({ code: 'deliveryUnsupported', message: 'The plugin does not support delivery on this target in the selected scope.' },
      { pluginId, target: target ?? undefined, scope: requirementScope }, 'warning'));
  }
  return result;
}
