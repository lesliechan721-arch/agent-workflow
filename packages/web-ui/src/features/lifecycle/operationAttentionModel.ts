import { humanizeDiagnostic, humanizeEffect } from '../../i18n/humanizeEffects.js';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.js';
import type {
  ConfirmationEffect, Diagnostic, LifecycleNodeResult, LifecycleRequest, NextAction, RootTargetStatus, UiLocale,
} from '../../types.js';
import { hostConfigFile, hostConfigFiles, type HostConfigFile } from '../../utils/hostConfig.js';
import type { PluginSummaryView } from '../../utils/pluginStatus.js';
import type { Receipt } from './lifecyclePlan.js';

type AffectedTarget = Pick<RootTargetStatus, 'pluginId' | 'target'> & Pick<LifecycleNodeResult, 'scope'>;
type TargetIssue = AffectedTarget & { code: string };

export type RootCauseBlocker = {
  id: string;
  title: string;
  description: string;
  affectedCount: number;
  affectedLabels: string[];
} & (
  | { kind: 'host-config'; actionKind: 'recover-host-config'; issue: HostConfigFile & { pluginId?: string }; hostConfigFile: HostConfigFile }
  | { kind: 'target-blocker'; actionKind: 'resolve-issue'; issue: TargetIssue | Pick<TargetIssue, 'pluginId' | 'code'>; hostConfigFile?: never }
);

type NodeRow = { node: LifecycleNodeResult; root?: RootTargetStatus };

export type EffectAttentionTier = 'danger' | 'caution' | 'routine';

const destructiveCodes = new Set([
  'deletePluginConfig', 'configPurge', 'recoverHostConfig', 'removeCommandPackage',
  'deletePluginSource', 'deleteConfigProfile', 'publishRemote', 'overwriteCiWorkflow',
]);
const routineCodes = new Set([
  'replaceSharedOutput', 'changeCrossScopeProvider', 'upgradePlugin', 'upgradeCommandPackage',
  'changeCommandRoutes', 'changeCommandRuntimeConfig', 'reviewCommandPackage', 'changeNativeTools',
  'replaceConfigProfile', 'pruneConfigProfile', 'updateCli', 'refreshTarget', 'writePluginConfig',
  'retainInactiveCommandRestriction', 'invocationPolicyNotApplied', 'hostPermissionRestored',
]);

export function classifyConfirmationEffect(
  { code, impact }: ConfirmationEffect, disclosedEffects?: readonly string[],
): EffectAttentionTier {
  if (destructiveCodes.has(code)) return 'danger';
  if (impact === 'unknown') return 'caution';
  if (code === 'removeOwnedOutput') return impact === 'selected-scope' ? 'routine' : 'danger';
  if (code === 'changeSource') return disclosedEffects?.includes(code) ? 'routine' : 'caution';
  // Permission changes and any new effect codes stay visible until explicitly classified.
  return routineCodes.has(code) ? 'routine' : 'caution';
}

export interface GroupedConfirmationEffect {
  tier: EffectAttentionTier;
  effect: ConfirmationEffect;
  count: number;
  additionalRisk: boolean;
}

export interface OperationAttentionViewModel {
  highRiskEffects: GroupedConfirmationEffect[];
  routineEffects: GroupedConfirmationEffect[];
  rootCauseBlockers: RootCauseBlocker[];
  secondaryDiagnostics: Diagnostic[];
  fallbackActions: NextAction[];
  nodeSummary?: { total: number; failed: NodeRow[]; skipped: NodeRow[]; succeeded: NodeRow[] };
}

interface AttentionInput {
  result?: Receipt['result'];
  effects?: readonly ConfirmationEffect[];
  disclosedEffects?: readonly string[];
  continuation?: LifecycleRequest;
  hasResolveHandler: boolean;
  pluginDisplayNames?: ReadonlyMap<string, string>;
  locale: UiLocale;
}

function targetKey({ pluginId, target, scope }: AffectedTarget) {
  return JSON.stringify([pluginId, target, scope]);
}

export function groupOperationNodes({ rootResults, nodeResults }: Receipt['result']['data']): OperationAttentionViewModel['nodeSummary'] {
  if (!nodeResults?.length) return;
  const roots = new Map(rootResults?.map(root => [targetKey({ ...root, scope: root.requirementScope }), root]));
  const groups: NonNullable<OperationAttentionViewModel['nodeSummary']> = {
    total: nodeResults.length, failed: [], skipped: [], succeeded: [],
  };
  for (const node of nodeResults) {
    const row = { node, root: roots.get(targetKey(node)) };
    switch (node.execution) {
      case 'failed': case 'partial': groups.failed.push(row); break;
      case 'not-run': groups.skipped.push(row); break;
      case 'applied': case 'no-op': groups.succeeded.push(row); break;
    }
  }
  return groups;
}

const NON_BLOCKING_STATUS_ADVISORY_CODES = new Set([
  'invocationPolicyNotApplied',
  'skillInvocationPolicyNotGuaranteed',
  'hostPermissionAdditionalImpact',
  'piAgentConsumerUnavailable',
  'opencodeNativeObservationRequired',
  'nativeObservationSideEffects',
]);

const CARD_SURFACED_REPAIR_WARNING_CODES = new Set([
  'platformContentDrift',
  'platformPackageMissing',
  'nativePackageMissing',
  'componentOutputMissing',
  'nativeRegistrationMissing',
  'nativeActivationDisabled',
  'permissionOutputMissing',
  'projectSkillDuplicatePending',
  'antigravityProjectPackageMigrationPending',
  'previousDeploymentRetained',
]);

function isUpdateDriftWarning(d: Diagnostic): boolean {
  return d.code === 'platformInputDrift'
    || d.code === 'permissionInputDrift'
    || (d.code === 'platformContentDrift'
      && d.subject?.field === 'permissions'
      && d.detail?.reasonCode === 'permissionInputDrift');
}

export function uniqueDiagnostics(items: readonly Diagnostic[]): Diagnostic[] {
  const unique = new Map<string, Diagnostic>();
  for (const item of items) {
    const { code, subject, detail } = item;
    const key = JSON.stringify([code, subject?.target, subject?.scope, detail?.path, detail?.reasonCode]);
    if (!unique.has(key)) unique.set(key, item);
  }
  return [...unique.values()];
}

export function selectGridAttentionDiagnostics(
  statusDiagnostics: readonly Diagnostic[],
  summaries: readonly Pick<PluginSummaryView, 'item' | 'visualState'>[],
  statusUnreadable = false,
): Diagnostic[] {
  const attentionPluginIds = statusUnreadable
    ? null
    : new Set(summaries.filter(s => s.visualState === 'attention').map(s => s.item.pluginId));
  const surfacedPluginIds = statusUnreadable
    ? null
    : new Set(summaries.filter(s => s.visualState === 'attention' || s.visualState === 'update-available')
      .map(s => s.item.pluginId));
  return uniqueDiagnostics(statusDiagnostics.filter(d => {
    if (hostConfigFile(d)) return false;
    if (d.severity === 'error') return true;
    if (d.severity === 'info') return false;
    if (NON_BLOCKING_STATUS_ADVISORY_CODES.has(d.code) || isUpdateDriftWarning(d)) return false;
    const pluginId = d.subject?.pluginId;
    if (surfacedPluginIds && pluginId && d.code === 'nativePackageContentDrift'
      && surfacedPluginIds.has(pluginId)) {
      return false;
    }
    if (attentionPluginIds && pluginId && CARD_SURFACED_REPAIR_WARNING_CODES.has(d.code)
      && attentionPluginIds.has(pluginId)) {
      return false;
    }
    return true;
  }));
}

function matchesIssue({ code, subject }: Diagnostic, issue: TargetIssue) {
  return code === issue.code && (!subject?.target || subject.target === issue.target)
    && (!subject?.scope || subject.scope === issue.scope) && (!subject?.pluginId || subject.pluginId === issue.pluginId);
}

function collectBlockers({ result, locale, pluginDisplayNames }: AttentionInput) {
  const m = getMessages(locale);
  const diagnostics = result?.diagnostics ?? [];
  const { rootResults = [], skippedBlockedTargets = [], nodeResults = [] } = result?.data ?? {};
  const files = hostConfigFiles(diagnostics, rootResults);
  const affected = new Map(files.map(file => [file.key, new Map<string, AffectedTarget>()]));
  const targets = new Map<string, Map<string, TargetIssue>>();
  function label({ pluginId, target, scope }: AffectedTarget) {
    return [pluginDisplayNames?.get(pluginId) ?? pluginId, target && TARGET_DISPLAY_NAMES[target][locale],
      scope === 'user' ? m.scopeUser : m.scopeProject].filter(Boolean).join(' · ');
  }

  // A project requirement can be blocked by a global file. Prefer explicit assessment
  // evidence and use the requirement's location only to disambiguate multiple files.
  function add(row: AffectedTarget, code: string) {
    const { pluginId, target, scope } = row;
    if (code === 'hostConfigInvalid') {
      const key = targetKey(row);
      const candidates = files.filter(file => file.target === target);
      if (candidates.some(file => affected.get(file.key)?.has(key))) return;
      const match = candidates.length === 1 ? candidates[0] : candidates.find(file => file.scope === scope);
      if (match) {
        affected.get(match.key)!.set(key, row);
        return;
      }
    }
    // Without file evidence a host configuration error still belongs to its exact location.
    const id = JSON.stringify(code === 'hostConfigInvalid' ? [pluginId, code, target, scope] : [pluginId, code]);
    const group = targets.get(id) ?? new Map<string, TargetIssue>();
    group.set(targetKey(row), { pluginId, target, scope, code });
    targets.set(id, group);
  }
  for (const root of rootResults) {
    const row = { pluginId: root.pluginId, target: root.target, scope: root.requirementScope };
    for (const file of hostConfigFiles([], [root])) affected.get(file.key)!.set(targetKey(row), row);
    for (const code of root.blockerCodes) add(row, code);
  }
  for (const row of skippedBlockedTargets) add(row, row.blockerCode);
  for (const node of nodeResults) {
    if (node.execution === 'not-run') for (const code of node.blockerCodes ?? []) add(node, code);
  }

  const rootCauseBlockers: RootCauseBlocker[] = [];
  for (const { key, diagnostic, target, scope, path, code } of files) {
    const file = { target, scope, path, code };
    const rows = affected.get(key)!;
    for (const item of diagnostics) {
      const pluginId = item.subject?.pluginId;
      if (!pluginId || item.code !== code || item.subject?.target !== target || item.subject.scope !== scope
        || item.detail?.path !== path || [...rows.values()].some(row => row.pluginId === pluginId)) continue;
      const row = { pluginId, target, scope };
      rows.set(targetKey(row), row);
    }
    const first = rows.values().next().value;
    const reason = humanizeDiagnostic(diagnostic, locale);
    const name = first && rows.size === 1 ? pluginDisplayNames?.get(first.pluginId) ?? first.pluginId : undefined;
    rootCauseBlockers.push({
      id: key, kind: 'host-config', actionKind: 'recover-host-config', hostConfigFile: file,
      issue: first ? { ...file, pluginId: first.pluginId } : file,
      title: [name, TARGET_DISPLAY_NAMES[target][locale], scope === 'user' ? m.scopeUser : m.scopeProject].filter(Boolean).join(' · '),
      description: reason.title + ' · ' + reason.description,
      affectedCount: rows.size, affectedLabels: [...new Set([...rows.values()].map(label))],
    });
  }

  const absorbed = new Set<Diagnostic>();
  for (const [id, group] of targets) {
    const rows = [...group.values()];
    const { pluginId, code } = rows[0];
    const matching = diagnostics.filter(item => rows.some(row => matchesIssue(item, row)));
    for (const item of matching) absorbed.add(item);
    const issue = rows.length === 1 ? rows[0] : { pluginId, code };
    const reason = humanizeDiagnostic(matching[0] ?? issue, locale);
    const title = rows.length === 1 ? label(rows[0]) : pluginDisplayNames?.get(pluginId) ?? pluginId;
    rootCauseBlockers.push({
      id, kind: 'target-blocker', actionKind: 'resolve-issue', issue, title,
      description: reason.title + ' · ' + reason.description, affectedCount: rows.length, affectedLabels: rows.map(label),
    });
  }
  const secondaryDiagnostics = uniqueDiagnostics(diagnostics.filter(d => !hostConfigFile(d) && !absorbed.has(d)));
  return { rootCauseBlockers, secondaryDiagnostics };
}

function covered(action: NextAction, { continuation, hasResolveHandler }: AttentionInput, blockers: RootCauseBlocker[]) {
  if (action.kind !== 'command') return false;
  const [aw, command, verb, target, flag, scope] = action.argv;
  if (aw !== 'aw') return false;
  if (command === 'plugin' && verb === 'sync' && continuation?.action === 'sync') {
    const args = [...continuation.plugins ?? [], '--context', continuation.context,
      ...continuation.targets?.flatMap(t => ['--target', t]) ?? []];
    return action.argv.length === args.length + 3 && args.every((arg, i) => arg === action.argv[i + 3]);
  }
  if (!hasResolveHandler || command !== 'target' || verb !== 'recover-config' || flag !== '--scope') return false;
  const pathFlag = action.argv.indexOf('--expected-path');
  return blockers.some(({ hostConfigFile: file }) => file && file.target === target && file.scope === scope
    && (pathFlag < 0 || file.path === action.argv[pathFlag + 1]));
}

function effectExactKey(effect: ConfirmationEffect) {
  const { code, impact, actionLevel, message, subject, versionChange, affectedLocalConsumers } = effect;
  return JSON.stringify([
    code, impact, actionLevel ?? null, message,
    subject?.pluginId ?? null, subject?.sourceId ?? null, subject?.target ?? null,
    subject?.scope ?? null, subject?.field ?? null,
    versionChange?.from ?? null, versionChange?.to ?? null,
    affectedLocalConsumers ?? null,
  ]);
}

export function buildOperationAttentionModel(input: AttentionInput): OperationAttentionViewModel {
  const { result, disclosedEffects, locale, pluginDisplayNames } = input;
  const seenExactEffects = new Set<string>();
  const groups: Record<EffectAttentionTier, Map<string, GroupedConfirmationEffect>> = {
    danger: new Map(), caution: new Map(), routine: new Map(),
  };
  for (const effect of input.effects ?? result?.data.confirmation?.effects ?? []) {
    const exactKey = effectExactKey(effect);
    if (seenExactEffects.has(exactKey)) continue;
    seenExactEffects.add(exactKey);
    const tier = classifyConfirmationEffect(effect, disclosedEffects);
    const additionalRisk = tier !== 'routine' && (effect.impact === 'unknown' || !disclosedEffects?.includes(effect.code));
    const { title, context, description } = humanizeEffect(effect, locale, pluginDisplayNames);
    const groupKey = JSON.stringify([
      title, context, description,
      effect.subject?.pluginId ?? null, effect.subject?.sourceId ?? null,
      effect.subject?.target ?? null, effect.subject?.scope ?? null, effect.subject?.field ?? null,
    ]);
    const bucket = groups[tier];
    const existing = bucket.get(groupKey);
    if (existing) {
      existing.count += 1;
      existing.additionalRisk = existing.additionalRisk || additionalRisk;
    } else {
      bucket.set(groupKey, { effect, tier, count: 1, additionalRisk });
    }
  }
  const highRiskEffects = [...groups.danger.values(), ...groups.caution.values()];
  const routineEffects = [...groups.routine.values()];
  const { rootCauseBlockers, secondaryDiagnostics } = collectBlockers(input);
  const seen = new Set<string>();
  const fallbackActions = result?.nextActions.filter(action => {
    const key = JSON.stringify([action.kind, action.kind === 'command' ? action.argv : action.message]);
    if (seen.has(key) || covered(action, input, rootCauseBlockers)) return false;
    seen.add(key);
    return true;
  }) ?? [];
  return { highRiskEffects, routineEffects, rootCauseBlockers, secondaryDiagnostics, fallbackActions,
    nodeSummary: result && groupOperationNodes(result.data) };
}
