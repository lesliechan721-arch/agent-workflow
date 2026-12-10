import { operationPlanNativeToolChanges } from '../commands/operation-plan.js';
import type { IntentObservation } from '../intent/intent-store.js';
import { observePreferences } from '../intent/deployment-preferences.js';
import type { AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import { CatalogPreparationReadScope, catalogOperationBinding } from '../utils/catalog-operation-context.js';
import { resolveDelivery } from '../recovery/demand.js';
import { readJointDemand } from '../recovery/joint-demand.js';
import type { JointDemandSnapshot } from '../recovery/joint-demand.js';
import { isTargetObservationReadError } from './world-observer.js';
import type { RecoveryStatus } from './world-observer.js';
import { retriesFromRequestedRoots } from '../recovery/receipt.js';
import { deriveReceiptRecoveryFrontier, formatRecoveryFrontier } from './recovery-advisor.js';
import type { RecoveryReceipt, RecoveryDiagnostic } from '../recovery/receipt.js';
import type { RecoveryCommand, RecoveryOptions, RecoveryPlan } from './operation-types.js';

export const diagnostic = (code: string, message = code): RecoveryDiagnostic => ({ code, message });
export function intentReceipt(observation: IntentObservation): RecoveryReceipt['intent'] {
  return { state: observation.state,
    roots: observation.state === 'valid' ? observation.value.roots.map((root) => root.pluginId)
      : observation.state === 'absent' ? [] : null,
    ...('digest' in observation ? { digest: observation.digest } : {}),
  };
}

export function isInstallBatch(command: RecoveryCommand): boolean {
  return command === 'install' || command === 'sync' || command === 'reinstall';
}

export const observationEvidence = (value: IntentObservation | Awaited<ReturnType<typeof observePreferences>>): string =>
  'rawDigest' in value ? `${value.state}:${value.rawDigest}` : value.state;
export function snapshotEvidence(snapshot: JointDemandSnapshot): string {
  return JSON.stringify([observationEvidence(snapshot.user.intent),
    snapshot.project ? observationEvidence(snapshot.project.intent) : null,
    observationEvidence(snapshot.user.preferences), catalogOperationBinding(snapshot.user.catalogOperationContext),
    catalogOperationBinding(snapshot.project?.catalogOperationContext)]);
}
export function targetKey(target: Pick<RecoveryReceipt['requestedTargets'][number], 'pluginId' | 'agent' | 'scope'>): string {
  return [target.pluginId, target.agent, target.scope].join('\0');
}
export function mergeReceipts(plan: RecoveryPlan, receipts: RecoveryReceipt[]): RecoveryReceipt {
  const joint = plan.joint!;
  const receipt = structuredClone(plan.receipt);
  receipt.finalGraph = joint.demand.graph;
  receipt.targetResults = receipts.flatMap((item) => item.targetResults);
  receipt.remainingTargets = receipts.flatMap((item) => item.remainingTargets);
  const actions = receipts.flatMap((item) => item.recoveryActions);
  const reviewedOrder = joint.targetOrder;
  const byPosition = (a: RecoveryReceipt['requestedTargets'][number], b: RecoveryReceipt['requestedTargets'][number]) =>
    (reviewedOrder?.get(targetKey(a)) ?? Number.MAX_SAFE_INTEGER) - (reviewedOrder?.get(targetKey(b)) ?? Number.MAX_SAFE_INTEGER);
  for (const target of receipt.targetResults) {
    const action = plan.actionGraph?.nodes.find((node) => node.kind === 'unit-mutation'
      && node.subject.pluginId === target.pluginId && node.subject.target === target.agent && node.subject.scope === target.scope);
    if (action?.kind === 'unit-mutation' && action.crossScopeLevel) target.crossScopeLevel = action.crossScopeLevel;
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
    receipt.targetResults.push({ ...common, delivery, execution: 'not-run', observation: 'unknown',
      content: 'unknown', satisfaction: 'unknown' });
    receipt.remainingTargets.push({ ...position, delivery });
  }
  if (reviewedOrder) receipt.targetResults.sort(byPosition);
  receipt.targetResults.push(...skipped);
  receipt.requestedTargets = receipt.targetResults.map(({ pluginId, agent, scope, delivery }) => ({ pluginId, agent, scope, delivery }));
  if (reviewedOrder) receipt.remainingTargets.sort(byPosition);
  receipt.errors = [...receipt.blockers, ...receipts.flatMap((item) => [...item.blockers, ...item.errors])];
  receipt.outputsMayHaveChanged = receipts.some((item) => item.outputsMayHaveChanged);
  receipt.commandResults = receipts.flatMap((item) => item.commandResults ?? []);
  receipt.nativeToolChanges = receipts.flatMap((item) => item.nativeToolChanges ?? []);
  const portableCommandActions = [...plan.genericCommandPublications ?? [], ...plan.portableCommandWithdrawals ?? []];
  if (portableCommandActions.length) {
    receipt.nativeToolChanges = operationPlanNativeToolChanges({ actions: portableCommandActions, nativeToolChanges: receipt.nativeToolChanges });
  }
  receipt.recoveryActions = [...new Set(actions)];
  receipt.ok = receipt.blockers.length === 0 && receipts.every((item) => item.ok);
  return receipt;
}

export function finalStatusReadFailure(status: RecoveryStatus, receipt: RecoveryReceipt): RecoveryDiagnostic | undefined {
  const completed = receipt.targetResults.filter((target) => target.delivery && target.observation === 'verified');
  const strongStateError = status.errors.find((error) => error.code === 'deploymentPreferencesInvalid'
    || error.code === 'pluginIntentStateInvalid' && (error.subject?.scope === receipt.scope
      || completed.some((target) => target.scope === error.subject?.scope)));
  if (strongStateError) return strongStateError;
  for (const { pluginId, scope, agent } of completed.filter((target) => target.relation === 'root'
    || receipt.requestedRoots.includes(target.pluginId))) {
    const root = status.boundGraph?.roots.find((item) => item.rootPluginId === pluginId
      && item.requirementScope === scope && item.target === agent);
    const unreadable = root?.unboundEdges.find((edge) => edge.reasonCode === 'providerUnobserved'
      && edge.diagnostic.detail?.reasonCode)?.diagnostic;
    const code = unreadable?.detail?.reasonCode;
    if (unreadable && code) return { ...unreadable, code, subject: { pluginId, scope, target: agent } };
  }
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

export function blockedBeforeDeployment(plan: RecoveryPlan, blocker = diagnostic('operationReviewStale'),
  savedState?: RecoveryReceipt['unconfirmedSavedState']): RecoveryReceipt {
  const receipt = structuredClone(plan.receipt);
  receipt.ok = false;
  receipt.blockers.push(blocker);
  receipt.errors = [...receipt.blockers];
  receipt.commandResults = [];
  receipt.nativeToolChanges = [];
  receipt.remainingTargets = [];
  if (savedState) receipt.unconfirmedSavedState = savedState;
  receipt.targetResults = receipt.targetResults.map((target) => {
    if (target.satisfaction === 'excluded' || target.satisfaction === 'unsupported') return target;
    const { pluginId, agent, scope, delivery, relation, requiredBy, requirementScope, providerScope } = target;
    receipt.remainingTargets.push({ pluginId, agent, scope, delivery });
    return { pluginId, agent, scope, delivery, relation, requiredBy, requirementScope, providerScope,
      execution: 'not-run', observation: 'unknown', content: 'unknown', satisfaction: 'unknown', blockers: [blocker] };
  });
  receipt.recoveryActions = formatRecoveryFrontier(deriveReceiptRecoveryFrontier(receipt));
  return receipt;
}
export async function readJointPreparation(options: RecoveryOptions, locked = false, suppliedReads?: CatalogPreparationReadScope, token?: AwHomeMutationToken): Promise<{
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
