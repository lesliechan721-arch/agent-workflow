import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import type { RecoveryReceipt, RecoveryTarget } from '../recovery/receipt.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import type { CheckedPortableProgress, RecoveryPlan } from './operation-types.js';
import type { ActionGraph } from './action-planner.js';
import { providerKey } from './bound-graph.js';
import { blockScopedRecoveryBeforeExecution, executeScopedRecovery } from './scoped-delivery.js';
import { diagnostic, targetKey } from './operation-evidence.js';
import type { RecoveryStatus } from './world-observer.js';

/** A graph grants each backend an exact target, including offline owner-only deletion. */
export function dispatchTransition(input: {
  plan: RecoveryPlan;
  targets: RecoveryTarget[];
  graph: ActionGraph;
  runtime: RebuildCommandRuntime;
  yes?: boolean;
  portableProgress?: CheckedPortableProgress;
}): Promise<RecoveryReceipt> {
  const { plan, graph, targets, runtime } = input;
  const keys = new Set(targets.map(targetKey));
  const ids = new Set(targets.map((target) => target.pluginId));
  const receipt = structuredClone({ ...plan.receipt, targetResults: targets,
    requestedRoots: plan.receipt.requestedRoots.filter((id) => ids.has(id)),
    requestedTargets: plan.receipt.requestedTargets.filter((target) => keys.has(targetKey(target))) });
  const authorized = new Map(graph.nodes.flatMap((node) => node.kind === 'unit-mutation' ? [[node.providerKey, node] as const] : []));
  const cleanup = plan.command === 'cleanup';
  const stale = targets.some((target) => {
    const action = authorized.get(providerKey(target.agent, target.scope, target.pluginId));
    if (!action) return true;
    if (target.blockers.length) return false;
    return cleanup !== ['remove', 'retire', 'cleanup-surplus'].includes(action.action);
  });
  if (stale) return Promise.resolve(blockScopedRecoveryBeforeExecution(receipt, diagnostic('operationReviewStale')));
  const selected = (id: string) => ids.has(id);
  const nativeGroups = plan.nativeGroups.filter((group) => group.pluginIds.some(selected));
  // A reviewed native batch may only be dispatched whole. Generic drivers are
  // independently keyed by their reviewed selector and physical render units.
  if (nativeGroups.some((group) => group.pluginIds.some((id) => !selected(id)))) {
    return Promise.resolve(blockScopedRecoveryBeforeExecution(receipt, diagnostic('operationReviewStale')));
  }
  const projection: RecoveryPlan = { ...plan, receipt, nativeGroups,
    context: { ...plan.context, dispose: async () => {} },
    portableGroups: plan.portableGroups.filter((group) => selected(group.options.selector)),
    portableResidues: plan.portableResidues.filter((residue) => selected(residue.pluginId)) };
  return executeScopedRecovery(projection, { yes: input.yes, runtime, portableProgress: input.portableProgress });
}

/** Removing a personal independent package requires live proof of the new
 * project copy before the old package is touched. */
export async function verifyProjectReplacement(plan: RecoveryPlan, child: RecoveryPlan,
  observe: (plugins: string[], targets: AgentId[]) => Promise<RecoveryStatus>): Promise<boolean> {
  const joint = plan.joint!;
  const old = child.receipt.requestedTargets.find((item) => item.scope === 'user' && joint.providerRetirements.has(targetKey(item)));
  if (!old) return true;
  const wanted = joint.demand.placements.find((item) => item.pluginId === old.pluginId && item.target === old.agent
    && item.scope === 'project')?.plugin.sourceIdentity;
  if (!wanted) return false;
  const live = await observe([old.pluginId], [old.agent]);
  const key = targetKey({ ...old, scope: 'project' });
  return Boolean(live.scopedObservations?.some((entry) => targetKey(entry) === key && entry.observation === 'verified'
    && entry.content === 'satisfied' && !entry.blockers.length) && live.existingTargets?.some((entry) =>
    targetKey(entry) === key && entry.nativePackage?.sourceIdentity === wanted && entry.nativePackage.skillsReady));
}
