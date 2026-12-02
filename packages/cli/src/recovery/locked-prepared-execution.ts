import type { OperationAction, OperationPlan } from '../commands/operation-plan.js';
import type { ReconcileOperationPlan } from '../commands/reconcile-operation-plan.js';
import type { PreparedRebuildTarget } from '../commands/rebuild-integration.js';
import type { NativeObservationBatch } from '../platforms/inspection-query.js';
import { awHomeMutationEpoch, onAwHomeMutationRelease, type AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import type { RecoveryPlan } from './coordinator.js';

export interface PreparedRebuildGroup {
  dependencyPlan: ReconcileOperationPlan;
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

const plans = new WeakMap<RecoveryPlan, LockedPreparedExecution>();
const batches = new WeakMap<NativeObservationBatch, LockedPreparedExecution>();

/** Lives only between locked preparation and execution. A serialized Review carries no authority. */
export class LockedPreparedExecution {
  private readonly groups = new Map<OperationPlan, {
    inputEpoch: number;
    platformEpochs: ReadonlyMap<PreparedRebuildGroup['deploymentPlans'][number]['binding']['platform'], number>;
    group: PreparedRebuildGroup;
  }>();
  private preparedEpoch?: number;
  private reviewedEvidence?: string;
  private executing = false;

  constructor(readonly token: AwHomeMutationToken, readonly batch: NativeObservationBatch) {
    batches.set(batch, this);
  }

  bind(plan: RecoveryPlan, evidence: string): void {
    this.reviewedEvidence = evidence;
    this.preparedEpoch = awHomeMutationEpoch(this.token);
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
      batches.delete(this.batch);
      try { await disposeContext(); } finally { await this.batch.dispose(); }
    };
  }

  static consume(plan: RecoveryPlan, token: AwHomeMutationToken, describe: (plan: RecoveryPlan) => unknown): LockedPreparedExecution | undefined {
    const prepared = plans.get(plan);
    if (!prepared || prepared.token !== token || prepared.preparedEpoch !== awHomeMutationEpoch(token)
      || prepared.reviewedEvidence !== JSON.stringify(describe(plan))) return;
    plans.delete(plan);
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

  static consumeGroup(batch: NativeObservationBatch | undefined, token: AwHomeMutationToken | undefined,
    plan: OperationPlan | undefined): PreparedRebuildGroup | undefined {
    const prepared = batch && batches.get(batch);
    if (!plan || !prepared?.executing || prepared.token !== token) return;
    const entry = prepared.groups.get(plan);
    prepared.groups.delete(plan);
    if (entry && entry.inputEpoch === awHomeMutationEpoch(token, 'inputs')
      && [...entry.platformEpochs].every(([platform, epoch]) => batch!.platformWriteEpoch(platform) === epoch)) return entry.group;
  }
}
