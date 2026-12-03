import path from 'node:path';
import type { FrozenTargetPlan } from '../lifecycle/action-planner.js';
import type { RebuildReceiptOverallState, ReceiptTargetResult } from '../types.js';
import type { RebuildCommandResult } from './rebuild-command.js';
import type { RebuildResult } from './rebuild-operations.js';

export function toTargetResult(result: RebuildResult): ReceiptTargetResult {
  const errorPrefix = result.status === 'failed'
    ? result.error.message.split(':', 1)[0]
    : undefined;
  return {
    target: {
      pluginName: result.target.pluginName,
      ...(result.target.sourceId ? {
        sourceId: result.target.sourceId,
        sourceIdentity: result.target.sourceIdentity,
        pluginId: result.target.pluginId,
      } : {}),
      platform: result.target.platform,
      scope: result.target.scope,
    },
    action: result.command,
    state: result.status === 'succeeded' ? 'completed' : 'failed',
    ...(result.status === 'failed' ? {
      message: result.error.message,
      errorCode: result.error.phase === 'preApply'
        ? 'preApplyFailed'
        : errorPrefix && /^[A-Za-z][A-Za-z0-9]*$/u.test(errorPrefix)
          ? errorPrefix
          : 'writeFailed',
    } : {}),
  };
}

export function mergeRebuildCommandResults(results: RebuildCommandResult[]): RebuildCommandResult {
  const rebuildResults = results.flatMap((result) => result.rebuildResults);
  const platforms = [...new Set(results.flatMap((result) => result.platforms))];
  return {
    platforms,
    plugins: [...new Set(results.flatMap((result) => result.plugins))],
    warnings: [...new Set(results.flatMap((result) => result.warnings))],
    rebuildResults,
    deploymentExclusions: results.flatMap((result) => result.deploymentExclusions
      ?? result.rebuildResults.flatMap((entry) => entry.deploymentExclusions ?? [])),
    targetResults: results.flatMap((result) => result.targetResults),
    ...(results.some((result) => result.commandResults?.length) ? { commandResults: results.flatMap((result) => result.commandResults ?? []) } : {}),
    overallState: rebuildResults.every((result) => result.status === 'succeeded')
      ? results.some((result) => result.overallState === 'partial') ? 'partial' : 'succeeded'
      : rebuildResults.some((result) => result.status === 'succeeded') ? 'partial' : 'failed',
    receiptTargets: results.flatMap((result) => result.receiptTargets),
    ...(results.some((result) => result.nativeFootprints !== undefined)
      ? { nativeFootprints: results.flatMap((result) => result.nativeFootprints ?? []) }
      : {}),
    ...(results.find((result) => result.dependencyPlan)?.dependencyPlan
      ? { dependencyPlan: results.find((result) => result.dependencyPlan)!.dependencyPlan }
      : {}),
    ...(results.find((result) => result.operationPlan)?.operationPlan
      ? { operationPlan: results.find((result) => result.operationPlan)!.operationPlan }
      : {}),
    ...(results.some((result) => result.offlineCleanupPlans !== undefined)
      ? { offlineCleanupPlans: results.flatMap((result) => result.offlineCleanupPlans ?? []) }
      : {}),
  };
}

export function hasRebuildMutation(result: RebuildResult): boolean {
  return result.removed.length > 0 || result.quarantined.length > 0
    || result.cleanupMutation !== undefined
    || (result.deploymentReceipts ?? []).some((receipt) => receipt.effects.some((effect) => effect.mutation !== 'none'))
    || result.actions.some((action) => action.status === 'succeeded'
      && (action.name === 'native.write' || action.name === 'artifacts.write'));
}

export function reconcileOverallState(
  targetResults: readonly ReceiptTargetResult[],
  plan: FrozenTargetPlan,
  rebuildResults: readonly RebuildResult[] = [],
): RebuildReceiptOverallState {
  const failed = targetResults.some((result) =>
    result.state === 'failed' || result.action === 'skipped');
  if (!failed) return 'succeeded';
  const requested = new Set(plan.targets
    .filter((target) => target.relation === 'requested')
    .map((target) => `${target.pluginId}\0${target.platform}`));
  const completedRequested = targetResults.some((result) =>
    result.state === 'completed'
    && result.action !== 'skipped'
    && result.target.pluginId !== undefined
    && requested.has(`${result.target.pluginId}\0${result.target.platform}`));
  const completedMutation = targetResults.some((result) =>
    result.state === 'completed'
    && result.action !== 'keep'
    && result.action !== 'skipped');
  const observedMutation = rebuildResults.some(hasRebuildMutation);
  return completedRequested || completedMutation || observedMutation ? 'partial' : 'failed';
}

export function leaseSafeRebuildResult(result: RebuildCommandResult): RebuildCommandResult {
  const projectPath = (value: string): string => path.basename(value);
  return {
    ...result,
    rebuildResults: result.rebuildResults.map((entry) => ({
      ...entry,
      target: { ...entry.target, cwd: '.' },
      removed: entry.removed.map(projectPath),
      absent: entry.absent.map(projectPath),
      residual: [...entry.residual],
      quarantined: [...entry.quarantined],
    })),
  };
}
