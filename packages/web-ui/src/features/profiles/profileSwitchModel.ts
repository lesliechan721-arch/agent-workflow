import { getMessages } from '../../i18n/messages.ts';
import type {
  CommandResult,
  ConfigProfileApplyData,
  ConfigProfilePreviewCommandPackageDto,
  ConfigProfilePreviewTargetDto,
  ConfigProfileSummaryDto,
  ConfigProfileUpdateRequest,
  ConfigProfileUpgradeBlockerDto,
  ConfirmationEffect,
  Diagnostic,
  PlatformTarget,
  UiLocale,
} from '../../types.ts';
import { formatProfileDiagnosticMessage, splitPluginId } from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';

export type ProfileApplyMode = NonNullable<ConfigProfileApplyData['mode']>;

export interface ProfileSwitchCompletionNotice {
  kind: 'saved-only' | 'partial' | 'disconnected';
  profileId: string;
  profileName: string;
  mode?: ProfileApplyMode;
  prune?: boolean;
}

export interface AgentLiveState {
  target: PlatformTarget;
  plugins: string[];
  state: 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'saved-only' | 'no-op';
}

export interface StandaloneCommandTarget {
  sourceId: string;
  packageName: string;
  selector: string;
}

export interface UpgradePreviewPlan {
  pluginIds: string[];
  standaloneCommands: StandaloneCommandTarget[];
  effects: ConfirmationEffect[];
}

export type SwitchModalPhase =
  | 'previewing'
  | 'preview-error'
  | 'preview-blocked'
  | 'blocked'
  | 'upgrade-previewing'
  | 'upgrade-confirm'
  | 'upgrading'
  | 'ready'
  | 'applying'
  | 'retrying'
  | 'refreshing'
  | 'done-success'
  | 'done-saved-only'
  | 'done-partial-apply'
  | 'done-write-failed'
  | 'done-half-write'
  | 'done-disconnected'
  | 'done-error';

export interface JoinedCommandPackageRow {
  packageId: string;
  selector: string;
  hasPluginIntent?: boolean;
  displayState: AgentLiveState['state'] | 'partial';
}

export type ApplyReceiptClassification =
  | { phase: 'done-write-failed'; notice: null; committed: false; notifyCompleted: false }
  | { phase: 'done-half-write'; notice: null; committed: undefined; notifyCompleted: true }
  | { phase: 'done-saved-only'; notice: ProfileSwitchCompletionNotice; committed: true; notifyCompleted: true }
  | { phase: 'done-partial-apply'; notice: ProfileSwitchCompletionNotice; committed: boolean; notifyCompleted: true }
  | { phase: 'done-error'; notice: null; committed: false; notifyCompleted: false; errorMsg: string }
  | { phase: 'done-success'; notice: null; committed: boolean; notifyCompleted: true };

// Empty selection identifies local settings, leaving every legal profile ID (including 'current') available.
export function updateSource(sourceId: string): ConfigProfileUpdateRequest['from'] {
  return sourceId ? { profileId: sourceId } : 'current';
}

export function isSwitchPhaseBusy(phase: SwitchModalPhase): boolean {
  return phase === 'upgrade-previewing'
    || phase === 'upgrading'
    || phase === 'applying'
    || phase === 'retrying'
    || phase === 'refreshing';
}

export function isSwitchSourceEditable(phase: SwitchModalPhase): boolean {
  return phase === 'ready' || phase === 'previewing' || phase === 'preview-error'
    || phase === 'preview-blocked' || phase === 'blocked';
}

export function deriveAgentRowsFromPreview(
  previewTargets: readonly ConfigProfilePreviewTargetDto[],
): AgentLiveState[] {
  const byTarget = new Map<PlatformTarget, AgentLiveState>();
  for (const pt of previewTargets) {
    let row = byTarget.get(pt.target);
    if (!row) {
      row = {
        target: pt.target,
        plugins: [],
        state: pt.action === 'blocked' ? 'blocked' : pt.action === 'no-op' ? 'no-op' : 'pending',
      };
      byTarget.set(pt.target, row);
    }
    if (!row.plugins.includes(pt.pluginId)) {
      row.plugins.push(pt.pluginId);
    }
    if (pt.action === 'refresh' || pt.action === 'upgrade') {
      row.state = 'pending';
    }
  }
  return Array.from(byTarget.values());
}

export function mergeFinalNodeResults(
  prev: readonly AgentLiveState[],
  data: ConfigProfileApplyData,
): AgentLiveState[] {
  const nodes = data.apply?.nodeResults ?? [];
  if (nodes.length === 0) {
    if (data.mode === 'save-only' && data.configWrite === 'succeeded') {
      return prev.map((row) => ({ ...row, state: 'saved-only' }));
    }
    return [...prev];
  }

  const byTarget = new Map<PlatformTarget, AgentLiveState>();
  for (const row of prev) {
    byTarget.set(row.target, { ...row, plugins: [...row.plugins] });
  }
  for (const node of nodes) {
    const existing = byTarget.get(node.target) ?? {
      target: node.target,
      plugins: [],
      state: 'pending' as const,
    };
    if (!existing.plugins.includes(node.pluginId)) {
      existing.plugins.push(node.pluginId);
    }
    if (node.execution === 'failed') {
      existing.state = 'failed';
    } else if (
      node.execution === 'partial'
      || (node.blockerCodes && node.blockerCodes.length > 0)
    ) {
      if (existing.state !== 'failed') existing.state = 'blocked';
    } else if (node.execution === 'applied' || node.execution === 'no-op') {
      if (existing.state !== 'failed' && existing.state !== 'blocked') {
        existing.state = 'completed';
      }
    }
    byTarget.set(node.target, existing);
  }
  return Array.from(byTarget.values());
}

export function resolveUpgradeTargets(
  blockers: readonly ConfigProfileUpgradeBlockerDto[],
  cmdPackages: readonly ConfigProfilePreviewCommandPackageDto[],
): Pick<UpgradePreviewPlan, 'pluginIds' | 'standaloneCommands'> {
  const pluginIdsToSync = new Set<string>();
  const standaloneMap = new Map<string, StandaloneCommandTarget>();

  for (const blocker of blockers) {
    const pkg = blocker.kind === 'commandPackage'
      ? cmdPackages.find(p => p.packageId === blocker.id || p.selector === blocker.id)
      : undefined;
    const managedPluginId = pkg?.hasPluginIntent && pkg.pluginId;
    if (blocker.kind === 'plugin' || managedPluginId) {
      const pluginId = managedPluginId || blocker.id;
      const roots = blocker.syncRootPluginIds;
      for (const id of roots?.length ? roots : [pluginId]) pluginIdsToSync.add(id);
      continue;
    }

    const { sourceId, pluginName } = splitPluginId(pkg?.selector ?? blocker.id);
    if (sourceId && pluginName) {
      const selector = `${sourceId}/${pluginName}`;
      standaloneMap.set(selector, { sourceId, packageName: pluginName, selector });
    }
  }

  return {
    pluginIds: Array.from(pluginIdsToSync),
    standaloneCommands: Array.from(standaloneMap.values()),
  };
}

export function joinCommandPackageRows(
  previewPackages: readonly ConfigProfilePreviewCommandPackageDto[],
  finalData: ConfigProfileApplyData | null,
  phase: SwitchModalPhase,
): JoinedCommandPackageRow[] {
  const results = finalData?.apply?.commandResults ?? [];
  const resultByPackageId = new Map(results.map(row => [row.packageId, row]));

  const mapTerminalState = (state: string): JoinedCommandPackageRow['displayState'] => {
    switch (state) {
      case 'completed':
      case 'updated':
      case 'applied':
      case 'synced':
        return 'completed';
      case 'unchanged':
      case 'no-op':
      case 'skipped':
        return 'no-op';
      case 'partial':
        return 'partial';
      case 'blocked':
        return 'blocked';
      case 'failed':
        return 'failed';
      default:
        return 'pending';
    }
  };

  const rows: JoinedCommandPackageRow[] = [];
  const seen = new Set<string>();

  for (const pkg of previewPackages) {
    seen.add(pkg.packageId);
    const term = resultByPackageId.get(pkg.packageId);
    let displayState: JoinedCommandPackageRow['displayState'];
    if (term) {
      displayState = mapTerminalState(term.state);
    } else if (phase === 'done-saved-only') {
      displayState = 'saved-only';
    } else if (phase === 'applying' || phase === 'retrying') {
      displayState = pkg.action === 'no-op' ? 'no-op' : 'running';
    } else if (pkg.action === 'no-op') {
      displayState = 'no-op';
    } else if (pkg.action === 'blocked') {
      displayState = 'blocked';
    } else {
      displayState = 'pending';
    }
    rows.push({
      packageId: pkg.packageId,
      selector: pkg.selector,
      hasPluginIntent: pkg.hasPluginIntent,
      displayState,
    });
  }

  for (const cr of results) {
    if (seen.has(cr.packageId)) continue;
    rows.push({
      packageId: cr.packageId,
      selector: cr.selector,
      displayState: mapTerminalState(cr.state),
    });
  }

  return rows;
}

export function classifyApplyReceipt(
  result: CommandResult<ConfigProfileApplyData>,
  mode: ProfileApplyMode,
  profile: ConfigProfileSummaryDto,
  locale: UiLocale,
  pluginDisplayNames: ReadonlyMap<string, string>,
): ApplyReceiptClassification {
  const { configWrite, apply } = result.data;
  if (configWrite === 'failed') {
    return { phase: 'done-write-failed', notice: null, committed: false, notifyCompleted: false };
  }
  if (configWrite === 'partial') {
    return { phase: 'done-half-write', notice: null, committed: undefined, notifyCompleted: true };
  }

  const identity = { profileId: profile.id, profileName: profile.name };
  if (mode === 'save-only' && configWrite === 'succeeded') {
    return {
      phase: 'done-saved-only', notice: { kind: 'saved-only', ...identity },
      committed: true, notifyCompleted: true,
    };
  }

  // An apply-only retry refreshes the existing store without starting another write.
  const committed = mode !== 'apply-only';
  const canRetryApply = configWrite === 'succeeded' || (mode === 'apply-only' && configWrite === 'notStarted');
  if (canRetryApply && (
    result.status === 'partial' || apply?.state === 'partial' || apply?.state === 'unavailable'
    || apply?.nodeResults?.some(n => n.execution === 'failed' || n.execution === 'partial' || n.blockerCodes?.length)
    || apply?.commandResults?.some(c => c.state === 'failed' || c.state === 'blocked' || c.state === 'partial')
  )) {
    return {
      phase: 'done-partial-apply', notice: { kind: 'partial', ...identity },
      committed, notifyCompleted: true,
    };
  }

  if (result.status !== 'success') {
    const first = result.diagnostics?.[0];
    return {
      phase: 'done-error', notice: null, committed: false, notifyCompleted: false,
      errorMsg: first
        ? formatProfileDiagnosticMessage(first, locale, pluginDisplayNames)
        : getMessages(locale).errRequestFailed,
    };
  }
  return { phase: 'done-success', notice: null, committed, notifyCompleted: true };
}

export function collectSwitchTechLines(
  diagnostics: readonly Diagnostic[],
  previewData: ConfigProfileApplyData | null,
  upgradePlan: UpgradePreviewPlan | null,
  finalData: ConfigProfileApplyData | null,
  rawErrorDetails: readonly string[],
): string[] {
  const lines: string[] = [];
  for (const entry of [...diagnostics, ...(previewData?.confirmation?.effects ?? []), ...(upgradePlan?.effects ?? [])]) {
    if (entry.message) lines.push(`${entry.code}: ${entry.message}`);
  }
  for (const fp of finalData?.configWriteDetails?.failedPlugins ?? []) {
    lines.push(`${fp.pluginId} (${fp.code}: ${fp.message})`);
  }
  return lines.concat(rawErrorDetails);
}

export function formatReadySummaryText(
  locale: UiLocale,
  previewData: ConfigProfileApplyData | null,
  pendingConfigCount: number,
  hasRows: boolean,
): string {
  const pm = getProfileMessages(locale);
  if (pendingConfigCount > 0) {
    return hasRows
      ? `${pm.switchReadySummaryPrefix}${pendingConfigCount}${pm.switchReadySummaryMid}`
      : formatProfileMessage(pm.switchReadyConfigOnlySummary, { n: pendingConfigCount });
  }
  const hasActiveTargets = previewData?.previewTargets?.some(t => t.action !== 'no-op');
  const hasActiveCmds = previewData?.previewCommandPackages?.some(p => p.action !== 'no-op');
  return hasActiveTargets || hasActiveCmds ? pm.switchReadyRefreshOnlySummary : pm.switchReadyNoopSummary;
}
