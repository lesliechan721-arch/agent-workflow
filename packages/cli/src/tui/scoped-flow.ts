import type { Scope } from '../types.js';
import { addRequirements, intentAdd, intentRemove } from '../commands/intent-command.js';
import { calculateIntentDigest } from '../intent/intent-codec.js';
import { observeIntent, resolveIntentPath,
  type IntentLocation, type IntentObservation } from '../intent/intent-store.js';
import { normalizeAgents, observePreferences, resetTargets, setAgents,
  resolvePreferencesPath, type AgentId, type PreferencesLocation,
  type PreferencesObservation } from '../intent/deployment-preferences.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import { canonicalizePathThroughExistingAncestor } from '../utils/state-paths.js';
import type { RecoveryPlan } from '../lifecycle/operation.js';
import type { GuidedConfigTarget } from './guided-setup.js';
import type { RetirePlan } from '../lifecycle/retirement.js';
import { isRecoveryReviewStaleBeforeExecution,
  recoverySummaryErrors, type RecoveryReceipt, type RecoveryTarget } from '../recovery/receipt.js';
import { deriveReceiptRecoveryFrontier, formatRecoveryFrontier } from '../lifecycle/recovery-advisor.js';
import { projectComponentDeliveryHistory, projectDeliveryNoticeHistory, projectSkillInvocationHistory } from './diagnostic-projection.js';
import { countStatusRoots, countStatusTargets, type ProviderAssessment, type StatusCounts } from '../lifecycle/status-evaluator.js';
import { projectDeploymentNotices, projectLifecycleResults } from '../commands/public-lifecycle-result.js';
import { safeDiagnosticCode } from './diagnostics.js';
import { recoveryReason } from './glossary.js';
import type { OperationHistoryRecord, OperationHistoryTarget, SafeOperationDiagnostic } from './operation-history.js';

export interface TargetsPlan {
  kind: 'targets';
  scope: Scope;
  action: 'set' | 'reset';
  agents: AgentId[];
  previousAgents: AgentId[];
  overrideCount: number;
  expected: PreferencesObservation;
  canonicalPath: string;
  changes: string[];
  warnings: string[];
}

export interface IntentPlan {
  kind: 'intent'; scope: Scope; action: 'add' | 'remove'; selector: string;
  expected: IntentObservation; canonicalPath: string; proposedDigest?: string;
  changes: string[]; warnings: string[];
}

export type ScopedTuiPlan = { kind: 'recovery'; scope: Scope; plan: RecoveryPlan; skippedConfigTargets?: GuidedConfigTarget[] }
  | { kind: 'retire'; scope: Scope; plan: RetirePlan } | TargetsPlan | IntentPlan;

export function scopedTargetExecutionState(target: RecoveryTarget,
  assessment: ProviderAssessment | null | undefined): OperationHistoryTarget['state'] {
  if (target.execution === 'failed' || target.execution === 'partial') return 'failed';
  if (target.execution === 'not-run' || target.satisfaction === 'unsupported'
    || target.satisfaction === 'excluded' || target.satisfaction === 'not-applicable') return 'skipped';
  if (target.observation === 'unknown' && (!assessment || assessment.alignment.outputHealth === 'unverifiable')) {
    return 'unconfirmed';
  }
  return target.execution === 'applied' ? 'completed' : 'kept';
}

export function statusCountLine(counts: StatusCounts): string {
  return [
    [counts.ready, '就绪'], [counts.updateAvailable, '可更新'], [counts.notInstalled, '未安装'],
    [counts.actionRequired, '待处理'], [counts.damaged, '损坏'], [counts.blocked, '受阻'],
    [counts.unconfirmed, '未确认'], [counts.notApplicable, '不适用'],
  ].filter(([count]) => count !== 0).map(([count, label]) => `${count} ${label}`).join(' · ') || '0';
}

export function projectScopedRecoveryHistory(receipt: RecoveryReceipt,
  identity: Pick<OperationHistoryRecord['summary'], 'recordId' | 'epoch' | 'operationId' | 'createdAtMs'>,
): OperationHistoryRecord {
  const diagnostics: SafeOperationDiagnostic[] = [];
  const componentDiagnostics: SafeOperationDiagnostic[] = [];
  const { nodeResults, rootResults } = projectLifecycleResults(receipt);
  const notices = projectDeploymentNotices(receipt.targetResults);
  const advisoryDiagnostics = [...projectSkillInvocationHistory(notices, identity.recordId, 'execute'),
    ...projectDeliveryNoticeHistory(notices, identity.recordId, 'execute')];
  const addDiagnostic = (rawCode: string, target?: SafeOperationDiagnostic['target'], detailLines: string[] = []) => {
    const code = safeDiagnosticCode(rawCode, 'recoveryFailed');
    const id = `${identity.recordId}:diagnostic:${diagnostics.length}`;
    diagnostics.push({ id, code, stage: 'execute', safeMessage: recoveryReason(code),
      target, causes: [], detailLines });
    return id;
  };
  const staleBeforeExecution = isRecoveryReviewStaleBeforeExecution(receipt);
  const targetWorkNotStarted = staleBeforeExecution || Boolean(receipt.unconfirmedSavedState);
  const globalIds = new Map<string, string>();
  for (const code of new Set([...receipt.blockers, ...recoverySummaryErrors(receipt)].map((entry) => entry.code))) {
    globalIds.set(code, addDiagnostic(code));
  }
  const actions = deriveReceiptRecoveryFrontier(receipt);
  const recoveryActions = formatRecoveryFrontier(actions);
  for (const result of receipt.commandResults ?? []) {
    for (const error of result.errors) addDiagnostic(error.code);
  }
  const targets = receipt.targetResults.map((entry, index): OperationHistoryTarget => {
    const target = { pluginId: entry.pluginId, platform: entry.agent, scope: entry.scope };
    const state = scopedTargetExecutionState(entry, nodeResults[index]?.postAssessment);
    const diagnosticIds = [...new Set(entry.blockers.map((blocker) => blocker.code))].map((code) => {
      const globalId = targetWorkNotStarted && globalIds.get(code);
      return globalId || addDiagnostic(code, target);
    });
    const advisories = advisoryDiagnostics.filter((diagnostic) => diagnostic.target?.pluginId === target.pluginId
      && diagnostic.target.platform === target.platform && diagnostic.target.scope === target.scope);
    const delivery = projectComponentDeliveryHistory(entry, advisories, `${identity.recordId}:${index}`, 'execute',
      state === 'completed' || state === 'kept' || state === 'skipped' && entry.satisfaction === 'not-applicable' && !entry.blockers.length);
    componentDiagnostics.push(...delivery.diagnostics);
    diagnosticIds.push(...[...advisories, ...delivery.diagnostics].map(({ id }) => id));
    return { ...target, state, diagnosticIds,
      ...(delivery.facts ? { componentDelivery: delivery.facts } : {}),
      ...(entry.execution === 'partial' && (entry.installedComponentCount ?? 0) > 0 ? { partialDelivery: true } : {}),
      ...(entry.blockers[0] ? { errorCode: safeDiagnosticCode(entry.blockers[0].code, 'recoveryFailed') } : {}) };
  });
  const verified = targets.some(({ state }) => state === 'completed' || state === 'kept');
  const changed = receipt.configChanged || receipt.declarationChanged || receipt.preferencesChanged || receipt.outputsMayHaveChanged;
  const state = receipt.ok ? 'succeeded' : verified || changed ? 'partial' : 'blocked';
  return {
    summary: {
      ...identity,
      state, operationKind: 'pluginWriteBatch',
      ...(rootResults.length ? { targetCounts: countStatusTargets(rootResults), rootCounts: countStatusRoots(rootResults) } : {}),
      code: receipt.ok ? 'operationSucceeded' : diagnostics[0]?.code ?? 'recoveryFailed',
      message: receipt.ok ? '批量恢复已完成。' : staleBeforeExecution ? recoveryReason('operationReviewStale')
        : receipt.unconfirmedSavedState ? '保存后的内容需要重新检查，平台目标尚未执行。' : '批量恢复仍有目标未完成。',
      diagnosticCount: diagnostics.length + advisoryDiagnostics.length + componentDiagnostics.length,
      effects: {
        configCommit: receipt.configChanged ? 'completed' : 'notApplicable',
        awWrite: receipt.outputsMayHaveChanged ? 'possible' : targetWorkNotStarted ? 'notStarted' : 'notApplicable',
        preApplyExternalEffect: targetWorkNotStarted ? 'notStarted' : 'unknown',
        finalVerification: receipt.ok ? 'completed' : verified ? 'partial' : targetWorkNotStarted ? 'notStarted' : 'unknown',
      },
    },
    diagnostics: [...diagnostics, ...componentDiagnostics, ...advisoryDiagnostics],
    targets,
    recoveryActions,
  };
}

const intentPath = async (location: IntentLocation): Promise<string> =>
  canonicalizePathThroughExistingAncestor(await resolveIntentPath(location));
const preferencesPath = async (location: PreferencesLocation): Promise<string> =>
  canonicalizePathThroughExistingAncestor(await resolvePreferencesPath(location));

export async function prepareIntentPlan(location: IntentLocation, action: 'add' | 'remove',
  selector: string): Promise<IntentPlan> {
  const canonicalPath = await intentPath(location);
  const expected = await observeIntent(location);
  if (expected.state !== 'valid' && expected.state !== 'absent') throw new Error('pluginIntentStateInvalid');
  if (action === 'remove' && (expected.state === 'absent'
    || !expected.value.roots.some((root) => root.pluginId === selector))) {
    throw new Error('pluginIntentRootMissing');
  }
  const proposed = action === 'add'
    ? await addRequirements({ ...location, selectors: [selector], dryRun: true }) : undefined;
  if (proposed?.errors.length || action === 'add' && !proposed?.state) {
    throw new Error(proposed?.errors[0]?.code ?? 'pluginIntentAddUnavailable');
  }
  if (await intentPath(location) !== canonicalPath) throw new Error('operationReviewStale');
  return { kind: 'intent', scope: location.scope, action, selector, expected, canonicalPath,
    ...(proposed?.state ? { proposedDigest: calculateIntentDigest(proposed.state) } : {}),
    changes: [action === 'add' ? `声明插件需求：${selector}` : `移除插件需求：${selector}`],
    warnings: action === 'remove' ? ['只修改需求声明；已有安装内容会保留。'] : ['只修改需求声明；不会安装插件。'],
  };
}

export async function executeIntentPlan(location: IntentLocation, plan: IntentPlan): Promise<RecoveryReceipt> {
  if (location.scope !== plan.scope) throw new Error('operationReviewStale');
  return withAwHomeMutationLock({ env: location.env, action: async (token) => {
    if (await intentPath(location) !== plan.canonicalPath) throw new Error('operationReviewStale');
    const current = await observeIntent(location);
    if (current.state !== plan.expected.state || ('rawDigest' in current ? current.rawDigest : undefined)
      !== ('rawDigest' in plan.expected ? plan.expected.rawDigest : undefined)
      || await intentPath(location) !== plan.canonicalPath) {
      throw new Error('operationReviewStale');
    }
    if (plan.action === 'add') {
      const proposed = await addRequirements({ ...location, token, selectors: [plan.selector], dryRun: true });
      if (proposed.errors.length || !proposed.state
        || calculateIntentDigest(proposed.state) !== plan.proposedDigest
        || await intentPath(location) !== plan.canonicalPath) {
        throw new Error('operationReviewStale');
      }
      return intentAdd({ ...location, token, selectors: [plan.selector] });
    }
    return intentRemove({ ...location, token, selector: plan.selector });
  } });
}

function sameObservation(left: PreferencesObservation, right: PreferencesObservation): boolean {
  return left.state === right.state && ('rawDigest' in left ? left.rawDigest : undefined)
    === ('rawDigest' in right ? right.rawDigest : undefined);
}

export async function prepareTargetsPlan(
  location: PreferencesLocation,
  action: 'set' | 'reset',
  agents: readonly string[],
): Promise<TargetsPlan> {
  const canonicalPath = await preferencesPath(location);
  const expected = await observePreferences(location);
  if (expected.state === 'unreadable' || action === 'set' && expected.state === 'invalid') {
    throw new Error('deploymentPreferencesUnavailable');
  }
  const previousAgents = expected.state === 'valid' ? expected.value.targets : [];
  const overrideCount = expected.state === 'valid' ? expected.value.exclusions.length : 0;
  const nextAgents = action === 'reset' ? [] : normalizeAgents(agents);
  if (await preferencesPath(location) !== canonicalPath) throw new Error('operationReviewStale');
  return {
    kind: 'targets', scope: location.scope, action, agents: nextAgents, previousAgents,
    overrideCount, expected, canonicalPath,
    changes: action === 'reset'
      ? ['清空本机工具选择', `清空 ${overrideCount} 项插件排除`]
      : [`本机工具：${previousAgents.join('、') || '未选择'} → ${nextAgents.join('、') || '未选择'}`,
        '保留已有插件排除'],
    warnings: [],
  };
}

export async function executeTargetsPlan(location: PreferencesLocation, plan: TargetsPlan): Promise<{
  changed: boolean; agents: AgentId[];
}> {
  if (location.scope !== plan.scope) throw new Error('operationReviewStale');
  return withAwHomeMutationLock({ env: location.env, action: async (token) => {
    if (await preferencesPath(location) !== plan.canonicalPath) throw new Error('operationReviewStale');
    const current = await observePreferences(location);
    if (!sameObservation(plan.expected, current)
      || await preferencesPath(location) !== plan.canonicalPath) throw new Error('operationReviewStale');
    const saved = plan.action === 'reset'
      ? await resetTargets({ ...location, token })
      : await setAgents({ ...location, token }, plan.agents);
    return { changed: saved.changed, agents: saved.value.targets };
  } });
}
