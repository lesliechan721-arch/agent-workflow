import { humanizeDiagnostic, humanizeEffect } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  ConfirmationEffect, Diagnostic, LifecycleNodeResult, LifecycleRequest, NextAction, PlatformTarget, RootTargetStatus, UiLocale,
} from '../../types.ts';
import { hostConfigFile, hostConfigFiles, type HostConfigFile } from '../../utils/hostConfig.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import type { Receipt } from './lifecyclePlan.ts';

type AffectedTarget = Pick<RootTargetStatus, 'pluginId' | 'target'> & Pick<LifecycleNodeResult, 'scope'>;

export type ResolveIssue =
  | (HostConfigFile & { pluginId?: string })
  | { pluginId: string; target?: PlatformTarget | null; scope?: 'user' | 'project'; code?: string };

export interface GroupedRootCauseBlocker {
  readonly id: string;
  readonly kind: 'host-config' | 'target-blocker';
  readonly code: string;
  readonly reasonCode?: string;
  readonly target?: PlatformTarget;
  readonly scope?: 'user' | 'project';
  readonly safePath?: string;
  readonly title: string;
  readonly description: string;
  readonly affectedPluginIds: readonly string[];
  readonly affectedDisplayNames: readonly string[];
  readonly affectedCount: number;
  readonly affectedLabels: readonly string[];
  readonly hostConfigFile?: HostConfigFile;
  readonly issue: ResolveIssue;
}

export type RootCauseBlocker = GroupedRootCauseBlocker;

export type NodeRow = { node: LifecycleNodeResult; root?: RootTargetStatus };

export type EffectAttentionTier = 'danger' | 'notice' | 'trust' | 'permission' | 'routine';

const destructiveCodes = new Set([
  'deletePluginConfig', 'configPurge', 'recoverHostConfig', 'removeCommandPackage',
  'deletePluginSource', 'deleteConfigProfile', 'publishRemote', 'overwriteCiWorkflow',
]);
const trustCodes = new Set([
  'trustHostProject',
]);
const permissionCodes = new Set([
  'changeHostPermissions',
  'hostPermissionAdditionalImpact',
  'invocationPolicyNotApplied',
  'hostPermissionRestored',
  'retainInactiveCommandRestriction',
  'changeRelatedProjectPermissions',
  'permissionRelatedProjectUpdated',
]);
const routineCodes = new Set([
  'replaceSharedOutput', 'changeCrossScopeProvider', 'upgradePlugin', 'upgradeCommandPackage',
  'changeCommandRoutes', 'changeCommandRuntimeConfig', 'reviewCommandPackage', 'changeNativeTools',
  'replaceConfigProfile', 'pruneConfigProfile', 'updateCli', 'refreshTarget', 'writePluginConfig',
]);

export function classifyConfirmationEffect(
  { code, impact }: ConfirmationEffect, disclosedEffects?: readonly string[],
): EffectAttentionTier {
  if (destructiveCodes.has(code)) return 'danger';
  if (impact === 'unknown') return 'notice';
  if (code === 'removeOwnedOutput') return impact === 'selected-scope' ? 'routine' : 'danger';
  if (trustCodes.has(code)) return 'trust';
  if (permissionCodes.has(code)) return 'permission';
  if (code === 'changeSource') return disclosedEffects?.includes(code) ? 'routine' : 'notice';
  return routineCodes.has(code) ? 'routine' : 'notice';
}

export interface GroupedConfirmationEffect {
  tier: EffectAttentionTier;
  effect: ConfirmationEffect;
  count: number;
  additionalRisk: boolean;
}

export interface PermissionDetailEntry {
  readonly id: string;
  readonly source: 'effect' | 'diagnostic';
  readonly code: string;
  readonly title: string;
  readonly description: string;
  readonly context: string;
  /** Concrete rule / path / matching details preserved for L2 Permission tab (never shown on L1). */
  readonly rawLines: readonly string[];
  readonly count: number;
}

export interface OperationAttentionViewModel {
  readonly dangerEffects: GroupedConfirmationEffect[];
  readonly noticeEffects: GroupedConfirmationEffect[];
  readonly trustEffects: GroupedConfirmationEffect[];
  readonly permissionDetails: PermissionDetailEntry[];
  readonly routineEffects: GroupedConfirmationEffect[];
  readonly hostConfigBlockers: GroupedRootCauseBlocker[];
  readonly unrecoverableBlockers: GroupedRootCauseBlocker[];
  readonly secondaryDiagnostics: Diagnostic[];
  readonly fallbackActions: NextAction[];
  readonly nodeSummary?: { total: number; failed: NodeRow[]; skipped: NodeRow[]; succeeded: NodeRow[] };
}

interface AttentionInput {
  result?: Receipt['result'];
  effects?: readonly ConfirmationEffect[];
  disclosedEffects?: readonly string[];
  continuation?: LifecycleRequest;
  hasResolveHandler: boolean;
  pluginDisplayNames?: ReadonlyMap<string, string>;
  locale: UiLocale;
  executed?: boolean;
}

function asPlatformTarget(value: string | undefined): PlatformTarget | undefined {
  return value && Object.hasOwn(TARGET_DISPLAY_NAMES, value) ? (value as PlatformTarget) : undefined;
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
  'nativeCompatibilitySourcePresent',
  'nativeCompatibilityOverlap',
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

function filterGridAttentionRawDiagnostics(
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
  return statusDiagnostics.filter(d => {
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
  });
}

export function selectGridAttentionDiagnostics(
  statusDiagnostics: readonly Diagnostic[],
  summaries: readonly Pick<PluginSummaryView, 'item' | 'visualState'>[],
  statusUnreadable = false,
): Diagnostic[] {
  return uniqueDiagnostics(filterGridAttentionRawDiagnostics(statusDiagnostics, summaries, statusUnreadable));
}

function rowIssueReasonCodes(
  row: PluginSummaryView['targetResults'][number],
  code: string,
): Set<string> {
  const reasons = new Set<string>();
  const collect = (issues?: readonly Diagnostic[]) => {
    for (const issue of issues ?? []) {
      if (issue.code === code && issue.detail?.reasonCode) {
        reasons.add(issue.detail.reasonCode);
      }
    }
  };
  const own = row.own as (NonNullable<RootTargetStatus['own']> & { alignment?: { issues?: readonly Diagnostic[] } }) | undefined;
  collect(own?.alignment?.issues);
  for (const dep of row.dependencies ?? []) {
    if (dep.kind === 'bound') {
      const assessment = dep.assessment as (typeof dep.assessment & { alignment?: { issues?: readonly Diagnostic[] } }) | undefined;
      collect(assessment?.alignment?.issues);
    } else {
      collect([dep.diagnostic]);
    }
  }
  return reasons;
}

export function collectGridAttentionBlockers(
  statusDiagnostics: readonly Diagnostic[],
  summaries: readonly PluginSummaryView[],
  locale: UiLocale,
  statusUnreadable = false,
): GroupedRootCauseBlocker[] {
  const raw = filterGridAttentionRawDiagnostics(statusDiagnostics, summaries, statusUnreadable);
  if (!raw.length) return [];
  const m = getMessages(locale);
  const displayNames = new Map(summaries.map(s => [s.item.pluginId, s.displayName]));
  const groups = new Map<string, {
    code: string;
    reasonCode?: string;
    target?: PlatformTarget;
    scope?: 'user' | 'project';
    safePath?: string;
    diagnostic: Diagnostic;
    pluginIds: Set<string>;
    labels: Set<string>;
    hasUnscopedDiagnostic: boolean;
  }>();
  const groupCountByCodeLocation = new Map<string, number>();
  const pluginDiagReasons = new Map<string, Set<string | null>>();

  for (const diag of raw) {
    const target = asPlatformTarget(diag.subject?.target);
    const scope = diag.subject?.scope;
    const reasonCode = diag.detail?.reasonCode;
    const key = JSON.stringify([diag.code, target ?? null, scope ?? null, reasonCode ?? null]);
    const locKey = JSON.stringify([diag.code, target ?? null, scope ?? null]);
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        code: diag.code,
        reasonCode,
        target,
        scope,
        safePath: diag.detail?.path,
        diagnostic: diag,
        pluginIds: new Set<string>(),
        labels: new Set<string>(),
        hasUnscopedDiagnostic: false,
      };
      groups.set(key, entry);
      groupCountByCodeLocation.set(locKey, (groupCountByCodeLocation.get(locKey) ?? 0) + 1);
    }
    if (diag.subject?.pluginId) {
      entry.pluginIds.add(diag.subject.pluginId);
      const pluginLocKey = JSON.stringify([diag.subject.pluginId, diag.code, target ?? null, scope ?? null]);
      let reasons = pluginDiagReasons.get(pluginLocKey);
      if (!reasons) {
        reasons = new Set<string | null>();
        pluginDiagReasons.set(pluginLocKey, reasons);
      }
      reasons.add(reasonCode ?? null);
    } else {
      entry.hasUnscopedDiagnostic = true;
    }
  }

  // Enrich plugin sets from summaries whose targetResults carry the same blockerCode/target/scope
  // without cross-contaminating across distinct reasonCodes.
  for (const entry of groups.values()) {
    const locKey = JSON.stringify([entry.code, entry.target ?? null, entry.scope ?? null]);
    const singleGroupForLocation = (groupCountByCodeLocation.get(locKey) ?? 0) === 1;
    for (const summary of summaries) {
      const pluginId = summary.item.pluginId;
      if (entry.pluginIds.has(pluginId)) continue;
      const matchingRows = summary.targetResults.filter(row =>
        row.blockerCodes.includes(entry.code)
        && (!entry.target || row.target === entry.target)
        && (!entry.scope || row.requirementScope === entry.scope || row.physicalScope === entry.scope),
      );
      const matchedTarget = matchingRows.length > 0;
      const matchedRoot = !entry.target && summary.blockerCodes.includes(entry.code);
      if (!matchedTarget && !matchedRoot) continue;

      const knownReasons = new Set<string | null>();
      const diagReasons = pluginDiagReasons.get(JSON.stringify([pluginId, entry.code, entry.target ?? null, entry.scope ?? null]));
      if (diagReasons) {
        for (const r of diagReasons) knownReasons.add(r);
      }
      for (const row of matchingRows) {
        for (const r of rowIssueReasonCodes(row, entry.code)) knownReasons.add(r);
      }

      if (knownReasons.size > 0) {
        if (knownReasons.has(entry.reasonCode ?? null)) {
          entry.pluginIds.add(pluginId);
        }
      } else if (singleGroupForLocation && (!entry.reasonCode || entry.hasUnscopedDiagnostic)) {
        entry.pluginIds.add(pluginId);
      }
    }
  }

  const blockers: GroupedRootCauseBlocker[] = [];
  for (const [id, entry] of groups) {
    const affectedPluginIds = [...entry.pluginIds];
    const affectedDisplayNames = [...new Set(affectedPluginIds.map(pid => displayNames.get(pid) ?? pid))];
    const targetLabel = entry.target && TARGET_DISPLAY_NAMES[entry.target][locale];
    const scopeLabel = entry.scope === 'user' ? m.scopeUser : entry.scope === 'project' ? m.scopeProject : undefined;
    const reason = humanizeDiagnostic(entry.diagnostic, locale);
    const affectedLabels = affectedDisplayNames.map(name =>
      [name, targetLabel, scopeLabel].filter(Boolean).join(' · '),
    );
    blockers.push({
      id,
      kind: 'target-blocker',
      code: entry.code,
      reasonCode: entry.reasonCode,
      target: entry.target,
      scope: entry.scope,
      safePath: entry.safePath,
      title: reason.title,
      description: reason.description,
      affectedPluginIds,
      affectedDisplayNames,
      affectedCount: affectedPluginIds.length,
      affectedLabels,
      issue: {
        pluginId: affectedPluginIds[0] ?? '',
        code: entry.code,
        ...(entry.target ? { target: entry.target } : {}),
        ...(entry.scope ? { scope: entry.scope } : {}),
      },
    });
  }
  return blockers;
}

function diagnosticMatchesTarget(
  { code, subject }: Diagnostic,
  target: { pluginId?: string; target?: PlatformTarget; scope?: 'user' | 'project'; code?: string },
) {
  return (!target.code || code === target.code)
    && (!subject?.target || !target.target || subject.target === target.target)
    && (!subject?.scope || !target.scope || subject.scope === target.scope)
    && (!subject?.pluginId || !target.pluginId || subject.pluginId === target.pluginId);
}

interface UnrecoverableBucket {
  code: string;
  reasonCode?: string;
  target?: PlatformTarget;
  scope?: 'user' | 'project';
  safePath?: string;
  diagnostic?: Diagnostic;
  pluginIds: Set<string>;
  targetRows: Map<string, { pluginId?: string; target?: PlatformTarget; scope?: 'user' | 'project' }>;
}

function collectBlockers({ result, locale, pluginDisplayNames }: AttentionInput) {
  const m = getMessages(locale);
  const diagnostics = result?.diagnostics ?? [];
  const { rootResults = [], skippedBlockedTargets = [], nodeResults = [] } = result?.data ?? {};
  const files = hostConfigFiles(diagnostics, rootResults);
  const affectedByFile = new Map(files.map(file => [file.key, new Map<string, AffectedTarget>()]));
  const unrecoverable = new Map<string, UnrecoverableBucket>();
  const absorbed = new Set<Diagnostic>();

  function formatRowLabel(row: { pluginId?: string; target?: PlatformTarget | null; scope?: 'user' | 'project' }) {
    return [
      row.pluginId ? (pluginDisplayNames?.get(row.pluginId) ?? row.pluginId) : undefined,
      row.target && TARGET_DISPLAY_NAMES[row.target][locale],
      row.scope === 'user' ? m.scopeUser : row.scope === 'project' ? m.scopeProject : undefined,
    ].filter(Boolean).join(' · ');
  }

  function addUnrecoverable(entry: {
    code: string;
    target?: PlatformTarget;
    scope?: 'user' | 'project';
    pluginId?: string;
    reasonCode?: string;
    safePath?: string;
    diagnostic?: Diagnostic;
  }) {
    const key = JSON.stringify([entry.code, entry.target ?? null, entry.scope ?? null, entry.reasonCode ?? null]);
    let bucket = unrecoverable.get(key);
    if (!bucket) {
      bucket = {
        code: entry.code,
        reasonCode: entry.reasonCode,
        target: entry.target,
        scope: entry.scope,
        safePath: entry.safePath,
        diagnostic: entry.diagnostic,
        pluginIds: new Set<string>(),
        targetRows: new Map(),
      };
      unrecoverable.set(key, bucket);
    } else {
      if (!bucket.safePath && entry.safePath) bucket.safePath = entry.safePath;
      if (!bucket.diagnostic && entry.diagnostic) bucket.diagnostic = entry.diagnostic;
    }
    if (entry.pluginId) bucket.pluginIds.add(entry.pluginId);
    if (entry.pluginId || entry.target || entry.scope) {
      const rowKey = JSON.stringify([entry.pluginId ?? null, entry.target ?? null, entry.scope ?? null]);
      bucket.targetRows.set(rowKey, { pluginId: entry.pluginId, target: entry.target, scope: entry.scope });
    }
  }

  // A project requirement can be blocked by a global file. Prefer explicit assessment
  // evidence and use the requirement's location only to disambiguate multiple files.
  function addTargetBlocker(row: AffectedTarget, code: string) {
    const { pluginId, target, scope } = row;
    if (code === 'hostConfigInvalid') {
      const key = targetKey(row);
      const candidates = files.filter(file => file.target === target);
      if (candidates.some(file => affectedByFile.get(file.key)?.has(key))) return;
      const match = candidates.length === 1 ? candidates[0] : candidates.find(file => file.scope === scope);
      if (match) {
        affectedByFile.get(match.key)!.set(key, row);
        return;
      }
    }
    const normalizedTarget = target ?? undefined;
    const matching = diagnostics.filter(d => !hostConfigFile(d) && diagnosticMatchesTarget(d, { pluginId, target: normalizedTarget, scope, code }));
    if (matching.length > 0) {
      for (const d of matching) {
        absorbed.add(d);
        addUnrecoverable({
          code,
          target: normalizedTarget,
          scope,
          pluginId,
          reasonCode: d.detail?.reasonCode,
          safePath: d.detail?.path,
          diagnostic: d,
        });
      }
    } else {
      addUnrecoverable({
        code,
        target: normalizedTarget,
        scope,
        pluginId,
      });
    }
  }

  // 1. Collect all rootResults blockers
  for (const root of rootResults) {
    const row = { pluginId: root.pluginId, target: root.target, scope: root.requirementScope };
    for (const file of hostConfigFiles([], [root])) affectedByFile.get(file.key)!.set(targetKey(row), row);
    for (const code of root.blockerCodes) addTargetBlocker(row, code);
  }

  // 2. Collect all skippedBlockedTargets
  for (const row of skippedBlockedTargets) addTargetBlocker(row, row.blockerCode);

  // 3. Collect ALL failed, partial, and not-run nodeResults
  for (const node of nodeResults) {
    if (node.execution === 'not-run') {
      for (const code of node.blockerCodes ?? []) addTargetBlocker(node, code);
    } else if (node.execution === 'failed' || node.execution === 'partial') {
      if (node.blockerCodes?.length) {
        for (const code of node.blockerCodes) addTargetBlocker(node, code);
      } else {
        const matchingErrors = diagnostics.filter(d =>
          d.severity === 'error'
          && !hostConfigFile(d)
          && diagnosticMatchesTarget(d, { pluginId: node.pluginId, target: node.target, scope: node.scope }),
        );
        if (matchingErrors.length > 0) {
          for (const d of matchingErrors) {
            absorbed.add(d);
            addUnrecoverable({
              code: d.code,
              target: node.target,
              scope: node.scope,
              pluginId: node.pluginId,
              reasonCode: d.detail?.reasonCode,
              safePath: d.detail?.path,
              diagnostic: d,
            });
          }
        } else {
          addTargetBlocker(node, 'targetFailed');
        }
      }
    }
  }

  // 4. Build hostConfigBlockers with full plugin collections from raw diagnostics before any dedup
  const hostConfigBlockers: GroupedRootCauseBlocker[] = [];
  for (const { key, diagnostic, target, scope, path, code } of files) {
    const file = { target, scope, path, code };
    const rows = affectedByFile.get(key)!;
    for (const item of diagnostics) {
      const pluginId = item.subject?.pluginId;
      if (!pluginId || item.code !== code || item.subject?.target !== target || item.subject.scope !== scope
        || item.detail?.path !== path) continue;
      if ([...rows.values()].some(row => row.pluginId === pluginId)) continue;
      const row = { pluginId, target, scope };
      rows.set(targetKey(row), row);
    }
    const rowValues = [...rows.values()];
    const first = rowValues[0];
    const reason = humanizeDiagnostic(diagnostic, locale);
    const affectedPluginIds = [...new Set(rowValues.map(r => r.pluginId))];
    const affectedDisplayNames = [...new Set(affectedPluginIds.map(id => pluginDisplayNames?.get(id) ?? id))];
    const singleName = first && rows.size === 1 ? (pluginDisplayNames?.get(first.pluginId) ?? first.pluginId) : undefined;
    hostConfigBlockers.push({
      id: key,
      kind: 'host-config',
      code,
      reasonCode: diagnostic.detail?.reasonCode,
      target,
      scope,
      safePath: path,
      hostConfigFile: file,
      issue: first ? { ...file, pluginId: first.pluginId } : file,
      title: [singleName, TARGET_DISPLAY_NAMES[target][locale], scope === 'user' ? m.scopeUser : m.scopeProject].filter(Boolean).join(' · '),
      description: reason.title + ' · ' + reason.description,
      affectedPluginIds,
      affectedDisplayNames,
      affectedCount: rows.size,
      affectedLabels: [...new Set(rowValues.map(formatRowLabel))],
    });
  }

  // 5. Collect remaining unabsorbed error diagnostics (preserving all pluginIds BEFORE uniqueDiagnostics)
  for (const diag of diagnostics) {
    if (hostConfigFile(diag) || absorbed.has(diag)) continue;
    if (diag.severity !== 'error') continue;
    absorbed.add(diag);
    addUnrecoverable({
      code: diag.code,
      target: asPlatformTarget(diag.subject?.target),
      scope: diag.subject?.scope,
      pluginId: diag.subject?.pluginId,
      reasonCode: diag.detail?.reasonCode,
      safePath: diag.detail?.path,
      diagnostic: diag,
    });
  }

  const unrecoverableBlockers: GroupedRootCauseBlocker[] = [];
  for (const [id, bucket] of unrecoverable) {
    const affectedPluginIds = [...bucket.pluginIds];
    const affectedDisplayNames = [...new Set(affectedPluginIds.map(pid => pluginDisplayNames?.get(pid) ?? pid))];
    const reason = humanizeDiagnostic(
      bucket.diagnostic ?? { code: bucket.code, detail: bucket.reasonCode ? { reasonCode: bucket.reasonCode } : undefined },
      locale,
    );
    const affectedLabels = [...new Set([...bucket.targetRows.values()].map(formatRowLabel).filter(Boolean))];
    const affectedCount = affectedPluginIds.length || bucket.targetRows.size;
    unrecoverableBlockers.push({
      id,
      kind: 'target-blocker',
      code: bucket.code,
      reasonCode: bucket.reasonCode,
      target: bucket.target,
      scope: bucket.scope,
      safePath: bucket.safePath,
      title: reason.title,
      description: reason.description,
      affectedPluginIds,
      affectedDisplayNames,
      affectedCount,
      affectedLabels,
      issue: {
        pluginId: affectedPluginIds[0] ?? '',
        code: bucket.code,
        ...(bucket.target ? { target: bucket.target } : {}),
        ...(bucket.scope ? { scope: bucket.scope } : {}),
      },
    });
  }

  const secondaryDiagnostics = uniqueDiagnostics(
    diagnostics.filter(d => !hostConfigFile(d) && !absorbed.has(d) && !permissionCodes.has(d.code)),
  );

  return { hostConfigBlockers, unrecoverableBlockers, secondaryDiagnostics };
}

function covered(action: NextAction, { continuation, hasResolveHandler }: AttentionInput, blockers: readonly GroupedRootCauseBlocker[]) {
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

function collectPermissionDetails(
  permissionEffects: readonly ConfirmationEffect[],
  diagnostics: readonly Diagnostic[],
  locale: UiLocale,
  pluginDisplayNames?: ReadonlyMap<string, string>,
  executed = false,
): PermissionDetailEntry[] {
  const m = getMessages(locale);
  const buckets = new Map<string, {
    id: string;
    source: 'effect' | 'diagnostic';
    code: string;
    title: string;
    description: string;
    context: string;
    rawLines: string[];
    count: number;
  }>();
  const diagLinesBySubject = new Map<string, Set<string>>();
  const relatedUpdatedLocations = new Set<string>();

  function subjectKey(code: string, pluginId?: string, target?: string, scope?: string) {
    return JSON.stringify([code, pluginId ?? null, target ?? null, scope ?? null]);
  }

  function addEntry(item: {
    source: 'effect' | 'diagnostic';
    code: string;
    title: string;
    description: string;
    context: string;
    pluginId?: string;
    target?: string;
    scope?: string;
    lines: string[];
  }) {
    const id = JSON.stringify([
      item.source, item.code, item.title, item.context, item.description,
      item.pluginId ?? null, item.target ?? null, item.scope ?? null,
    ]);
    let existing = buckets.get(id);
    if (!existing) {
      existing = {
        id,
        source: item.source,
        code: item.code,
        title: item.title,
        description: item.description,
        context: item.context,
        rawLines: [],
        count: 0,
      };
      buckets.set(id, existing);
    }
    existing.count += 1;
    for (const line of item.lines) {
      const trimmed = line.trim();
      if (trimmed && !existing.rawLines.includes(trimmed)) {
        existing.rawLines.push(trimmed);
      }
    }
  }

  for (const diag of diagnostics) {
    if (!permissionCodes.has(diag.code)) continue;
    const { title, description } = humanizeDiagnostic(diag, locale);
    const target = asPlatformTarget(diag.subject?.target);
    const context = [
      diag.subject?.pluginId ? (pluginDisplayNames?.get(diag.subject.pluginId) ?? diag.subject.pluginId) : diag.subject?.sourceId,
      target && TARGET_DISPLAY_NAMES[target][locale],
      diag.subject?.scope === 'user' ? m.scopeUser : diag.subject?.scope === 'project' ? m.scopeProject : null,
    ].filter(Boolean).join(' · ');
    const lines: string[] = [];
    if (diag.message) lines.push(diag.message);
    for (const change of diag.detail?.permissionChanges ?? []) {
      lines.push(`${change.change}: ${change.effect} ${change.resource}`);
    }
    addEntry({
      source: 'diagnostic',
      code: diag.code,
      title,
      description,
      context,
      pluginId: diag.subject?.pluginId,
      target: diag.subject?.target,
      scope: diag.subject?.scope,
      lines,
    });
    const key = subjectKey(diag.code, diag.subject?.pluginId, diag.subject?.target, diag.subject?.scope);
    let recorded = diagLinesBySubject.get(key);
    if (!recorded) {
      recorded = new Set<string>();
      diagLinesBySubject.set(key, recorded);
    }
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) recorded.add(trimmed);
    }
    if (diag.code === 'permissionRelatedProjectUpdated') {
      relatedUpdatedLocations.add(JSON.stringify([diag.subject?.target ?? null, diag.subject?.scope ?? null]));
    }
  }

  for (const effect of permissionEffects) {
    if (
      executed
      && effect.code === 'changeRelatedProjectPermissions'
      && relatedUpdatedLocations.has(JSON.stringify([effect.subject?.target ?? null, effect.subject?.scope ?? null]))
    ) {
      continue;
    }
    const diagKey = subjectKey(effect.code, effect.subject?.pluginId, effect.subject?.target, effect.subject?.scope);
    const recordedDiagLines = diagLinesBySubject.get(diagKey);
    const trimmedMessage = effect.message?.trim() ?? '';
    if (recordedDiagLines && (executed || !trimmedMessage || recordedDiagLines.has(trimmedMessage))) {
      continue;
    }
    const { title, description, context } = humanizeEffect(effect, locale, pluginDisplayNames);
    addEntry({
      source: 'effect',
      code: effect.code,
      title,
      description,
      context,
      pluginId: effect.subject?.pluginId,
      target: effect.subject?.target,
      scope: effect.subject?.scope,
      lines: effect.message ? [effect.message] : [],
    });
  }

  return [...buckets.values()];
}

export function buildOperationAttentionModel(input: AttentionInput): OperationAttentionViewModel {
  const { result, disclosedEffects, locale, pluginDisplayNames, executed = false } = input;
  const seenExactEffects = new Set<string>();
  const groups: Record<Exclude<EffectAttentionTier, 'permission'>, Map<string, GroupedConfirmationEffect>> = {
    danger: new Map(),
    notice: new Map(),
    trust: new Map(),
    routine: new Map(),
  };
  const permissionEffects: ConfirmationEffect[] = [];

  for (const effect of input.effects ?? result?.data.confirmation?.effects ?? []) {
    const exactKey = effectExactKey(effect);
    if (seenExactEffects.has(exactKey)) continue;
    seenExactEffects.add(exactKey);
    const tier = classifyConfirmationEffect(effect, disclosedEffects);
    if (tier === 'permission') {
      if (!executed || result?.status !== 'blocked') {
        permissionEffects.push(effect);
      }
      continue;
    }
    if (executed) continue;
    const additionalRisk = (tier === 'danger' || tier === 'notice')
      && (effect.impact === 'unknown' || !disclosedEffects?.includes(effect.code));
    const { title, context, description } = humanizeEffect(effect, locale, pluginDisplayNames);
    const groupKey = JSON.stringify([
      title, context, description,
      effect.subject?.pluginId ?? null, effect.subject?.sourceId ?? null,
      effect.subject?.target ?? null, effect.subject?.scope ?? null,
      tier === 'trust' ? (effect.message ?? null) : null,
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

  const dangerEffects = [...groups.danger.values()];
  const noticeEffects = [...groups.notice.values()];
  const trustEffects = [...groups.trust.values()];
  const routineEffects = [...groups.routine.values()];
  const permissionDetails = collectPermissionDetails(
    permissionEffects,
    result?.diagnostics ?? [],
    locale,
    pluginDisplayNames,
    executed,
  );
  const { hostConfigBlockers, unrecoverableBlockers, secondaryDiagnostics } = collectBlockers(input);
  const seen = new Set<string>();
  const fallbackActions = result?.nextActions.filter(action => {
    const key = JSON.stringify([action.kind, action.kind === 'command' ? action.argv : action.message]);
    if (seen.has(key) || covered(action, input, hostConfigBlockers)) return false;
    seen.add(key);
    return true;
  }) ?? [];

  return {
    dangerEffects,
    noticeEffects,
    trustEffects,
    permissionDetails,
    routineEffects,
    hostConfigBlockers,
    unrecoverableBlockers,
    secondaryDiagnostics,
    fallbackActions,
    nodeSummary: result && groupOperationNodes(result.data),
  };
}
