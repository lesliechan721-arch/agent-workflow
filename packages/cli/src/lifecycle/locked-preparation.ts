import { getCommandPackageId } from '@lesliechan721/aw-plugin-core/manifest';
import { createOperationPlan, type OperationAction, type OperationPlan } from '../commands/operation-plan.js';
import { artifactValueDigest } from '../utils/artifact-plan.js';
import { unitActionId, type ActionGraph, type FrozenTargetPlan } from './action-planner.js';
import type { PreparedRebuildTarget, RebuildExecutionContext } from '../commands/rebuild-integration.js';
import type { OfflineNativeCleanupPreparation } from '../commands/rebuild-command.js';
import type { NativeObservationBatch } from '../platforms/inspection-query.js';
import type { PlatformName } from '../types.js';
import {
  awHomeMutationEpoch,
  isActiveAwHomeMutationToken,
  onAwHomeMutationRelease,
  type AwHomeMutationToken,
} from '../utils/aw-home-mutation-lock.js';
import type { RecoveryPlan } from './operation-types.js';

export interface PreparedOfflineCleanupGroup {
  sealInputEpoch: number;
  evidenceKey: string;
  fullNativeCoverage: boolean;
  nativePreparation: OfflineNativeCleanupPreparation;
}

export interface PreparedRebuildGroup {
  context: RebuildExecutionContext;
  dependencyPlan: FrozenTargetPlan;
  ownedTextTargets: Set<string>;
  skillMarkerTargets: Set<string>;
  sealInputEpoch?: number;
  targetActions: OperationAction[];
  configDigests: OperationPlan['evidence']['configDigests'];
  deploymentPlans: NonNullable<OperationPlan['deploymentPlans']>;
  deploymentExclusions: NonNullable<OperationPlan['deploymentExclusions']>;
  preparedTargets: Map<string, PreparedRebuildTarget>;
  preparedTargetErrors: Map<string, unknown>;
}

export type ConfigStoreSnapshotState =
  | { exists: true; canonicalBytes: string }
  | { exists: false };

export interface ConfigStoreCommitTransitionProof {
  token: AwHomeMutationToken;
  expectedBeforeWriteEpoch: number;
  expectedAfterWriteEpoch: number;
  expectedBeforeInputEpoch: number;
  expectedAfterInputEpoch: number;
  proposedStoreState: ConfigStoreSnapshotState;
  committedStoreState: ConfigStoreSnapshotState;
  referenceEvidenceMatches: boolean;
  commandEvidenceMatches: boolean;
}

function configStoreStatesEqual(
  left: ConfigStoreSnapshotState,
  right: ConfigStoreSnapshotState,
): boolean {
  if (!left.exists && !right.exists) return true;
  if (left.exists && right.exists) return left.canonicalBytes === right.canonicalBytes;
  return false;
}

const plans = new WeakMap<RecoveryPlan, LockedPreparedExecution>();
const batches = new WeakMap<NativeObservationBatch, LockedPreparedExecution>();

function activeNativeGroups(plan: RecoveryPlan) {
  return [plan, ...plan.joint?.children ?? []].flatMap((child) => child.nativeGroups);
}

function tracePreparation(plan: RecoveryPlan, data: { pruned: number } | { reason: string }): void {
  const logger = plan.runtime?.debugLogger;
  if (!logger) return;
  void Promise.resolve().then(() => logger.log({
    type: 'recovery:preparation', level: 'debug', target: 'debugLog',
    message: 'Locked recovery preparation.', data,
  })).catch(() => undefined);
}

/** Lives only between locked preparation and execution. A serialized Review carries no authority. */
export class LockedPreparedExecution {
  private readonly groups = new Map<OperationPlan, {
    inputEpoch: number;
    platformEpochs: ReadonlyMap<PreparedRebuildGroup['deploymentPlans'][number]['binding']['platform'], number>;
    group: PreparedRebuildGroup;
  }>();
  private readonly cleanupGroups = new Map<OperationPlan, {
    inputEpoch: number;
    platformEpochs: ReadonlyMap<PlatformName, number>;
    group: PreparedOfflineCleanupGroup;
  }>();
  private preparedEpoch?: number;
  private preparedInputEpoch?: number;
  private preparedBatchWriteEpoch?: number;
  private reviewedEvidence?: string;
  private executing = false;
  private retired = 0;

  constructor(readonly token: AwHomeMutationToken, readonly batch: NativeObservationBatch) {
    batches.set(batch, this);
  }

  static retireGroup(batch: NativeObservationBatch | undefined, plan: OperationPlan | undefined): void {
    const owner = batch && batches.get(batch);
    if (!owner || !plan) return;
    if (owner.groups.delete(plan)) owner.retired++;
    if (owner.cleanupGroups.delete(plan)) owner.retired++;
  }

  bind(plan: RecoveryPlan, evidence: string): void {
    const active = new Set(activeNativeGroups(plan).map(({ preview }) => preview.operationPlan));
    const retained = this.groups.size + this.cleanupGroups.size;
    for (const key of this.groups.keys()) if (!active.has(key)) this.groups.delete(key);
    for (const key of this.cleanupGroups.keys()) if (!active.has(key)) this.cleanupGroups.delete(key);
    const pruned = this.retired + retained - this.groups.size - this.cleanupGroups.size;
    if (pruned) tracePreparation(plan, { pruned });
    this.reviewedEvidence = evidence;
    this.preparedEpoch = awHomeMutationEpoch(this.token, 'all');
    this.preparedInputEpoch = awHomeMutationEpoch(this.token, 'inputs');
    this.preparedBatchWriteEpoch = this.batch.writeEpoch;
    plans.set(plan, this);
    const disposeContext = plan.context.dispose;
    const detach = onAwHomeMutationRelease(this.token, () => plan.context.dispose());
    let disposed = false;
    plan.context.dispose = async () => {
      if (disposed) return;
      disposed = true;
      detach();
      plans.delete(plan);
      this.groups.clear();
      this.cleanupGroups.clear();
      batches.delete(this.batch);
      try { await disposeContext(); } finally { await this.batch.dispose(); }
    };
  }

  /**
   * Verify that a sealed preparation bound to `plan` is still unconsumed, owned by the active `token`,
   * and matches all live dual-epoch ('all' and 'inputs') and observation batch/platform write epochs.
   */
  static isFreshForToken(plan: RecoveryPlan, token: AwHomeMutationToken): boolean {
    const prepared = plans.get(plan);
    if (!prepared || prepared.executing || prepared.token !== token || !isActiveAwHomeMutationToken(token)) {
      return false;
    }
    if (!prepared.epochsMatch() || prepared.preparedInputEpoch === undefined) {
      tracePreparation(plan, { reason: 'epochChanged' });
      return false;
    }
    return prepared.groupsMatch(plan, prepared.preparedInputEpoch);
  }

  epochsMatch(): boolean {
    return this.preparedEpoch === awHomeMutationEpoch(this.token, 'all')
      && this.preparedInputEpoch === awHomeMutationEpoch(this.token, 'inputs')
      && this.preparedBatchWriteEpoch === this.batch.writeEpoch;
  }

  private groupsMatch(plan: RecoveryPlan, inputEpoch: number): boolean {
    const valid = activeNativeGroups(plan).every(({ preview }) => {
      const key = preview.operationPlan;
      const entry = key && (this.groups.get(key) ?? this.cleanupGroups.get(key));
      return entry?.inputEpoch === inputEpoch
        && [...entry.platformEpochs].every(([platform, epoch]) => this.batch.platformWriteEpoch(platform) === epoch);
    });
    if (!valid) tracePreparation(plan, { reason: 'missingOrStaleGroup' });
    return valid;
  }

  /**
   * Explicitly prove dual-epoch ('all' and 'inputs') continuity across a single expected config store commit.
   * Fail-closed: returns false without mutating any seal state if any continuity, epoch, store, reference,
   * command, or external host epoch condition fails.
   */
  static commitExpectedConfigStoreTransition(
    plan: RecoveryPlan,
    proof: ConfigStoreCommitTransitionProof,
  ): boolean {
    const prepared = plans.get(plan);
    if (!prepared || prepared.executing || prepared.token !== proof.token || !isActiveAwHomeMutationToken(proof.token)) {
      return false;
    }
    if (
      !Number.isInteger(proof.expectedBeforeWriteEpoch)
      || !Number.isInteger(proof.expectedAfterWriteEpoch)
      || !Number.isInteger(proof.expectedBeforeInputEpoch)
      || !Number.isInteger(proof.expectedAfterInputEpoch)
    ) {
      return false;
    }
    if (
      prepared.preparedEpoch !== proof.expectedBeforeWriteEpoch
      || prepared.preparedInputEpoch !== proof.expectedBeforeInputEpoch
      || prepared.preparedBatchWriteEpoch !== prepared.batch.writeEpoch
    ) {
      return false;
    }
    if (
      proof.expectedAfterWriteEpoch !== proof.expectedBeforeWriteEpoch + 1
      || awHomeMutationEpoch(proof.token, 'all') !== proof.expectedAfterWriteEpoch
      || proof.expectedAfterInputEpoch !== proof.expectedBeforeInputEpoch + 1
      || awHomeMutationEpoch(proof.token, 'inputs') !== proof.expectedAfterInputEpoch
    ) {
      return false;
    }
    if (!configStoreStatesEqual(proof.proposedStoreState, proof.committedStoreState)) {
      return false;
    }
    if (proof.referenceEvidenceMatches !== true || proof.commandEvidenceMatches !== true) {
      return false;
    }
    if (!prepared.groupsMatch(plan, proof.expectedBeforeInputEpoch)) return false;

    prepared.preparedEpoch = proof.expectedAfterWriteEpoch;
    prepared.preparedInputEpoch = proof.expectedAfterInputEpoch;
    for (const entry of prepared.groups.values()) entry.inputEpoch = proof.expectedAfterInputEpoch;
    for (const entry of prepared.cleanupGroups.values()) entry.inputEpoch = proof.expectedAfterInputEpoch;
    return true;
  }

  static consume(plan: RecoveryPlan, token: AwHomeMutationToken, describe: (plan: RecoveryPlan) => unknown): LockedPreparedExecution | undefined {
    const prepared = plans.get(plan);
    if (!prepared || prepared.token !== token) return;
    const fresh = this.isFreshForToken(plan, token);
    plans.delete(plan);
    if (!fresh) return;
    if (prepared.reviewedEvidence !== JSON.stringify(describe(plan))) {
      tracePreparation(plan, { reason: 'reviewChanged' });
      return;
    }
    prepared.executing = true;
    return prepared;
  }

  static retainGroup(batch: NativeObservationBatch | undefined, plan: OperationPlan, group: PreparedRebuildGroup): void {
    const prepared = batch && batches.get(batch);
    if (!batch || !prepared || group.sealInputEpoch === undefined) return;
    const platformEpochs = new Map(group.deploymentPlans.map(({ binding }) =>
      [binding.platform, batch.platformWriteEpoch(binding.platform)]));
    prepared.groups.set(plan, { inputEpoch: group.sealInputEpoch, platformEpochs, group });
  }

  static hasCompleteRebuildGroups(plan: RecoveryPlan, token: AwHomeMutationToken): boolean {
    const prepared = plans.get(plan);
    return !!prepared && this.isFreshForToken(plan, token) && activeNativeGroups(plan).every(({ preview }) =>
      !!preview.operationPlan && prepared.groups.has(preview.operationPlan));
  }

  peekRebuildGroup(plan: OperationPlan | undefined): PreparedRebuildGroup | undefined {
    if (!plan || !this.executing) return;
    const entry = this.groups.get(plan);
    if (entry && entry.inputEpoch === awHomeMutationEpoch(this.token, 'inputs')
      && [...entry.platformEpochs].every(([platform, epoch]) => this.batch.platformWriteEpoch(platform) === epoch)) return entry.group;
  }

  /** Only the reviewed, read-back declaration may advance a group's strong inputs. */
  acceptCommittedInputEpoch(before: number, after: number, scope: 'cleanup-only' | 'all-groups' = 'cleanup-only'): void {
    if (!this.executing || after !== before + 1) return;
    if (scope === 'all-groups') for (const entry of this.groups.values()) {
      if (entry.inputEpoch === before) entry.inputEpoch = after;
    }
    for (const entry of this.cleanupGroups.values()) {
      if (entry.inputEpoch === before) entry.inputEpoch = after;
    }
  }

  /** Known Portable output writes inside this executing plan still advance the lock's
   * inputs epoch for inherited-provider TOCTOU checks without invalidating sibling native staging. */
  static acceptExecutingOutputWriteInputEpoch(
    batch: NativeObservationBatch | undefined,
    token: AwHomeMutationToken | undefined,
    before: number,
    after: number,
  ): void {
    const prepared = batch && batches.get(batch);
    if (!prepared || !prepared.executing || prepared.token !== token) return;
    prepared.acceptCommittedInputEpoch(before, after, 'all-groups');
  }

  static retainCleanupGroup(batch: NativeObservationBatch | undefined, plan: OperationPlan,
    group: PreparedOfflineCleanupGroup): void {
    const prepared = batch && batches.get(batch);
    if (!batch || !prepared || group.nativePreparation.targets.size === 0) return;
    const platformEpochs = new Map([...group.nativePreparation.targets.values()].map((target) =>
      [target.identity.platform, batch.platformWriteEpoch(target.identity.platform)] as const));
    prepared.cleanupGroups.set(plan, { inputEpoch: group.sealInputEpoch, platformEpochs, group });
  }

  static hasCompleteCleanupGroups(plan: RecoveryPlan, token: AwHomeMutationToken): boolean {
    const prepared = plans.get(plan);
    if (!prepared || prepared.token !== token || prepared.preparedEpoch !== awHomeMutationEpoch(token)) return false;
    const inputEpoch = awHomeMutationEpoch(token, 'inputs');
    const children = plan.joint?.children ?? [];
    return children.every((child) => child.nativeGroups.every((group) => {
      const entry = group.preview.operationPlan ? prepared.cleanupGroups.get(group.preview.operationPlan) : undefined;
      return Boolean(entry?.group.fullNativeCoverage && entry.inputEpoch === inputEpoch
        && [...entry.platformEpochs].every(([platform, epoch]) => prepared.batch.platformWriteEpoch(platform) === epoch));
    }));
  }

  peekCleanupGroup(plan: OperationPlan | undefined): PreparedOfflineCleanupGroup | undefined {
    if (!plan || !this.executing) return;
    const entry = this.cleanupGroups.get(plan);
    if (entry && entry.inputEpoch === awHomeMutationEpoch(this.token, 'inputs')
      && [...entry.platformEpochs].every(([platform, epoch]) => this.batch.platformWriteEpoch(platform) === epoch)) return entry.group;
  }

  static hasCleanupGroup(batch: NativeObservationBatch | undefined, token: AwHomeMutationToken | undefined,
    plan: OperationPlan | undefined): boolean {
    const prepared = batch && batches.get(batch);
    if (!plan || !prepared?.executing || prepared.token !== token) return false;
    const entry = prepared.cleanupGroups.get(plan);
    return Boolean(entry && entry.inputEpoch === awHomeMutationEpoch(token, 'inputs')
      && [...entry.platformEpochs].every(([platform, epoch]) => batch!.platformWriteEpoch(platform) === epoch));
  }

  static consumeCleanupGroup(batch: NativeObservationBatch | undefined, token: AwHomeMutationToken | undefined,
    plan: OperationPlan | undefined): PreparedOfflineCleanupGroup | undefined {
    const prepared = batch && batches.get(batch);
    if (!plan || !prepared?.executing || prepared.token !== token) return;
    const entry = prepared.cleanupGroups.get(plan);
    prepared.cleanupGroups.delete(plan);
    if (entry && entry.inputEpoch === awHomeMutationEpoch(token, 'inputs')
      && [...entry.platformEpochs].every(([platform, epoch]) => batch!.platformWriteEpoch(platform) === epoch)) return entry.group;
  }

  static consumeGroup(batch: NativeObservationBatch | undefined, token: AwHomeMutationToken | undefined,
    plan: OperationPlan | undefined): PreparedRebuildGroup | undefined {
    const prepared = batch && batches.get(batch);
    if (!plan || !prepared?.executing || prepared.token !== token) return;
    const group = prepared.peekRebuildGroup(plan);
    prepared.groups.delete(plan);
    return group;
  }
}

export function commitExpectedConfigStoreTransition(
  plan: RecoveryPlan,
  proof: ConfigStoreCommitTransitionProof,
): boolean {
  return LockedPreparedExecution.commitExpectedConfigStoreTransition(plan, proof);
}

// This seal is private to the preparation window. The graph describes the
// authorized effects, while adapter staging retains the bytes to realize them.
const executionSeals = new WeakMap<ActionGraph, {
  graph: string;
  children: ReadonlyMap<RecoveryPlan, string>;
  token?: AwHomeMutationToken;
  consumed: boolean;
}>();

function childEvidence(child: RecoveryPlan): string {
  return artifactValueDigest({
    command: child.command, scope: child.options.scope, rebuildTargets: child.options.rebuildTargets,
    targets: child.receipt.targetResults.map((target) => [unitActionId(target), target.blockers.map((error) => error.code)]),
    native: child.nativeGroups.map((group) => [group.command, group.pluginIds, group.preview.operationPlan && createOperationPlan(group.preview.operationPlan).planFingerprint]),
    staticHealthyNoop: child.staticHealthyNoopTargets?.map((entry) => [
      entry.pluginId, entry.platform, entry.scope,
      entry.bindings.map((binding) => [binding.id, binding.physicalKey, binding.activationKey]),
      entry.clientProducts,
      entry.expectedDeployments,
    ]),
    portable: child.portableGroups.map((group) => [group.options.selector, group.logicalIdentity, group.generation, group.evidenceDigest,
      group.targets.map((target) => [target.physicalPath, target.sourcePath, target.providerPluginId, target.observation,
        target.disposition, target.ownership, target.expectedDigest, target.configDigest, target.observationEvidence?.evidenceDigest])]),
  });
}

export function sealExecutionGraph(graph: ActionGraph, children: readonly RecoveryPlan[], token?: AwHomeMutationToken): ActionGraph {
  executionSeals.set(graph, { graph: artifactValueDigest(graph), token, consumed: false,
    children: new Map(children.map((child) => [child, childEvidence(child)])) });
  return graph;
}

export function executionGraphMatches(graph: ActionGraph | undefined, children: readonly RecoveryPlan[]): boolean {
  if (!graph) return false;
  const seal = executionSeals.get(graph);
  if (!seal || seal.graph !== artifactValueDigest(graph) || seal.children.size !== children.length) return false;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  function commandsMatch(plan?: OperationPlan): boolean {
    return (plan?.actions ?? []).every((action) => {
      if (action.kind !== 'syncManagedCommandPackage' && action.kind !== 'removeManagedCommandPackage'
        && action.kind !== 'retainManagedCommandPackage') return true;
      const node = nodes.get(`command:${getCommandPackageId(action.producer)}`);
      if (node?.kind !== 'command-package' || node.pluginId !== action.pluginId) return false;
      // A retain is passive when another selected consumer owns the actual package write.
      if (action.kind === 'retainManagedCommandPackage') return true;
      return node.action === (action.kind === 'removeManagedCommandPackage' ? 'remove' : action.keepRevision ? 'keep-revision' : 'sync');
    });
  }
  return children.every((child) => seal.children.get(child) === childEvidence(child)
    && child.nativeGroups.every((group) => commandsMatch(group.preview.operationPlan))
    && child.receipt.targetResults.every((target) => {
      const node = nodes.get(unitActionId(target));
      if (node?.kind !== 'unit-mutation') return false;
      if (target.blockers.length || node.blockerCodes.length) return true;
      const prepared = child.portableGroups.filter((group) => group.options.selector === target.pluginId && target.agent === 'generic');
      for (const group of prepared) {
        if (!node.portableEvidenceDigests.includes(group.evidenceDigest)) return false;
        for (const entry of group.targets) {
          if (entry.agent !== target.agent || entry.blocker) continue;
          const owner = nodes.get(unitActionId({ pluginId: entry.providerPluginId, agent: entry.agent, scope: group.options.scope }));
          if (owner?.kind !== 'unit-mutation' || !owner.portableEvidenceDigests.includes(group.evidenceDigest)
            || !owner.physicalKeys.includes(entry.physicalPath)) return false;
          if (owner.action === 'keep' || owner.action === 'no-write-settle') {
            if (entry.disposition === 'retain') continue;
            const rebuild = child.command === 'reinstall' && (!child.options.rebuildTargets || child.options.rebuildTargets.some((item) =>
              item.pluginId === entry.providerPluginId && item.agent === entry.agent && item.scope === group.options.scope));
            if (entry.disposition === 'remove' ? entry.observation !== 'absent' : entry.observation !== 'satisfied' || rebuild) return false;
          }
        }
      }
      const staticNoop = child.staticHealthyNoopTargets?.find((entry) =>
        entry.pluginId === target.pluginId && entry.platform === target.agent && entry.scope === target.scope);
      if (staticNoop) {
        if ((node.action !== 'keep' && node.action !== 'no-write-settle') || staticNoop.bindings.length === 0) return false;
        if (staticNoop.bindings.some((binding) => !node.physicalKeys.includes(binding.physicalKey))) return false;
      }
      const native = child.nativeGroups.flatMap((group) => group.preview.operationPlan?.deploymentPlans ?? [])
        .filter(({ binding }) => binding.plugin.pluginId === target.pluginId && binding.platform === target.agent
          && binding.scope.kind === target.scope);
      if (native.some(({ binding }) => !node.physicalKeys.includes(binding.physicalKey)
        || !node.frozenDeploymentPlans.some((plan) => plan.binding.id === binding.id && plan.binding.activationKey === binding.activationKey))) return false;
      if (node.action !== 'keep' && node.action !== 'no-write-settle') return true;
      return !native.some((plan) => plan.effects.length);
    }));
}

export function consumeExecutionGraph(graph: ActionGraph, children: readonly RecoveryPlan[], token: AwHomeMutationToken): boolean {
  const seal = executionSeals.get(graph);
  if (!seal || seal.token !== token || seal.consumed || !executionGraphMatches(graph, children)) return false;
  seal.consumed = true;
  return true;
}
