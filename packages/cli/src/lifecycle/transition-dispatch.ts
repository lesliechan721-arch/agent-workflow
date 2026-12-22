import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import type { RecoveryReceipt, RecoveryTarget } from '../recovery/receipt.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import type { CheckedPortableProgress, RecoveryPlan } from './operation-types.js';
import type { ActionGraph } from './action-planner.js';
import { providerKey } from './bound-graph.js';
import { platformPlacementPolicy } from './platform-policy.js';
import { indexJointDependencies, isInstalledSkillProvider, isSupplementOnlyProvider } from '../recovery/joint-demand.js';
import {
  blockScopedRecoveryBeforeExecution,
  canExecuteCheckedScopedCleanup,
  executeCheckedScopedCleanup,
  executeScopedRecovery,
} from './scoped-delivery.js';
import { diagnostic, targetKey } from './operation-evidence.js';
import { projectSkillCopy, projectVisibilitySatisfied, type RecoveryStatus } from './world-observer.js';

/** A graph grants each backend an exact target, including offline owner-only deletion. */
export function dispatchTransition(input: {
  plan: RecoveryPlan;
  targets: RecoveryTarget[];
  graph: ActionGraph;
  runtime: RebuildCommandRuntime;
  yes?: boolean;
  portableProgress?: CheckedPortableProgress;
  jointChecked?: boolean;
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
    ...(plan.staticHealthyNoopTargets
      ? { staticHealthyNoopTargets: plan.staticHealthyNoopTargets.filter((entry) => selected(entry.pluginId)) }
      : {}),
    context: { ...plan.context, dispose: async () => {} },
    portableGroups: plan.portableGroups.filter((group) => selected(group.options.selector)),
    portableResidues: plan.portableResidues.filter((residue) => selected(residue.pluginId)) };
  if (input.jointChecked && input.portableProgress && canExecuteCheckedScopedCleanup(projection, runtime)) {
    return executeCheckedScopedCleanup(projection, { yes: input.yes, runtime, portableProgress: input.portableProgress });
  }
  return executeScopedRecovery(projection, { yes: input.yes, runtime, portableProgress: input.portableProgress });
}

/** Switching an independent package across scopes requires live proof of the
 * replacement copy and its transitive providers before the old package is touched. */
export async function verifyProviderReplacement(plan: RecoveryPlan, child: RecoveryPlan,
  observe: (plugins: string[], targets: AgentId[], projectPlugins?: string[]) => Promise<RecoveryStatus>): Promise<boolean> {
  const joint = plan.joint!;
  const old = child.receipt.requestedTargets.find((item) => joint.providerRetirements.has(targetKey(item)));
  if (!old) return true;
  const replacementScope = old.scope === 'user' ? 'project' : 'user';
  const replacement = joint.demand.placements.find((item) => item.pluginId === old.pluginId && item.target === old.agent
    && item.scope === replacementScope);
  if (!replacement?.plugin.sourceIdentity) return false;
  const required = [replacement, ...indexJointDependencies(joint.demand).providers(replacement)];
  let live = await observe(required.map((item) => item.pluginId), [old.agent]);
  const needsProjectGate = old.scope === 'project'
    && (old.agent === 'pi' || platformPlacementPolicy(old.agent).projectCopyShadowsUser);
  const missingProjectGate = needsProjectGate && required.some((item) => item.scope === 'user'
    && !live.projectSkillProviders?.some((entry) => entry.pluginId === item.pluginId
      && entry.target === item.target && entry.sourceIdentity === item.plugin.sourceIdentity)
    && !live.scopedObservations?.some((entry) => entry.pluginId === item.pluginId
      && entry.agent === item.target && entry.scope === 'project'));
  if (missingProjectGate) {
    live = await observe(required.map((item) => item.pluginId), [old.agent],
      required.filter((item) => item.scope === 'user').map((item) => item.pluginId));
  }
  for (const item of required) {
    const wanted = item.plugin.sourceIdentity;
    if (!wanted) return false;
    const key = targetKey({ pluginId: item.pluginId, agent: item.target, scope: item.scope });
    const observed = live.scopedObservations?.find((entry) => targetKey(entry) === key && entry.observation === 'verified'
      && entry.content === 'satisfied' && !entry.blockers.length);
    if (!observed) return false;
    if (item.target === 'generic' || platformPlacementPolicy(item.target).projectInheritance !== 'declared-or-present-static-skills') continue;
    const verifiedEmpty = Boolean(observed.capabilityOnlyEmpty || observed.intentionalEmpty);
    const supplementOnly = isSupplementOnlyProvider(observed);
    const skillsReady = Boolean(live.existingTargets?.some((entry) =>
      targetKey(entry) === key && entry.nativePackage?.sourceIdentity === wanted && entry.nativePackage.skillsReady));
    if (item.scope === 'user') {
      const grokReady = item.target !== 'grok' || observed.deploymentObservations?.every((unit) => unit.grokUserSource);
      const provider = live.projectSkillProviders?.find((entry) =>
        entry.pluginId === item.pluginId && entry.target === item.target && entry.sourceIdentity === wanted);
      if (provider && (provider.userState !== 'ready' || provider.projectCopy === 'blocked')) return false;
      if (!verifiedEmpty && !supplementOnly && (!grokReady || !skillsReady)) return false;
      if (!provider && old.scope === 'project') {
        const projectObs = live.scopedObservations?.find((entry) =>
          entry.pluginId === item.pluginId && entry.agent === item.target && entry.scope === 'project');
        if (!projectVisibilitySatisfied(observed, projectObs)) return false;
      }
    } else if (!verifiedEmpty && !supplementOnly && !skillsReady) return false;
  }
  return true;
}

/** After retiring a Project copy for a User provider, confirm the User provider
 * is visible from the current project (e.g., Grok unshadowing or Pi filtering). */
export async function verifyUserReplacementAfterRetirement(plan: RecoveryPlan, child: RecoveryPlan,
  observe: (plugins: string[], targets: AgentId[], projectPlugins?: string[]) => Promise<RecoveryStatus>,
  runtime: RebuildCommandRuntime): Promise<boolean> {
  const joint = plan.joint!;
  const old = child.receipt.requestedTargets.find((item) => item.scope === 'project' && joint.providerRetirements.has(targetKey(item)));
  if (!old) return true;
  const replacement = joint.demand.placements.find((item) => item.pluginId === old.pluginId && item.target === old.agent
    && item.scope === 'user');
  const wanted = replacement?.plugin.sourceIdentity;
  if (!replacement || !wanted) return false;
  if (platformPlacementPolicy(old.agent).projectCopyShadowsUser) {
    runtime.nativeObservationBatch?.invalidatePlatform(old.agent, 'inspect');
  }
  const live = await observe([old.pluginId], [old.agent]);
  const provider = live.projectSkillProviders?.find((entry) =>
    entry.pluginId === old.pluginId && entry.target === old.agent && entry.sourceIdentity === wanted);
  if (provider) return provider.userState === 'ready' && provider.projectCopy === 'absent';
  const needsProjectGate = old.agent === 'pi' || platformPlacementPolicy(old.agent).projectCopyShadowsUser;
  const inspected = needsProjectGate ? await observe([old.pluginId], [old.agent], [old.pluginId]) : live;
  const key = targetKey({ ...old, scope: 'user' });
  const userObs = inspected.scopedObservations?.find((entry) => targetKey(entry) === key && entry.observation === 'verified'
    && entry.content === 'satisfied' && !entry.blockers.length);
  if (!userObs) return false;
  if (!needsProjectGate) return true;
  const verifiedEmpty = Boolean(userObs.capabilityOnlyEmpty || userObs.intentionalEmpty);
  const ready = verifiedEmpty || isSupplementOnlyProvider(userObs) || isInstalledSkillProvider(userObs)
    && (userObs.agent !== 'grok' || userObs.deploymentObservations?.every((unit) => unit.grokUserSource));
  if (!ready) return false;
  const projectObs = inspected.scopedObservations?.find((entry) =>
    entry.pluginId === old.pluginId && entry.agent === old.agent && entry.scope === 'project');
  return projectObs !== undefined && projectSkillCopy(userObs, projectObs, false) === 'absent';
}
