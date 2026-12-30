import { hostConfigFile, hostConfigFiles } from './hostConfig.js';
import type {
  CommandPluginStatusEntry,
  CommandResult,
  CommandStatus,
  Diagnostic,
  LifecycleNodeResult,
  PlatformTarget,
  PluginCatalogItem,
  PluginStatusData,
  RootSummaryState,
  RootTargetStatus,
} from '../types.ts';

import {
  CANONICAL_PLUGIN_CATEGORIES, resolvePluginCategory, type ResolvedPluginCategory,
} from '../../../plugin-core/src/plugin-category.ts';

export const categories = [...CANONICAL_PLUGIN_CATEGORIES, 'other'] as const;

export type PluginVisualState =
  | 'not-installed'
  | 'healthy'
  | 'update-available'
  | 'attention'
  | 'unknown';

export type PluginStatusPayload = CommandResult<PluginStatusData>['data'];

export interface PluginStatusMeta {
  status?: CommandStatus;
  diagnostics?: readonly Diagnostic[];
}

const UNREADABLE_DIAGNOSTIC_CODES = new Set([
  'pluginIntentStateInvalid',
  'statusUnavailable',
  'preferencesStateInvalid',
  'deploymentPreferencesInvalid',
  'deploymentPreferencesUnavailable',
]);

const ZERO_TARGET_BLOCKER_CODES = new Set([
  'targetsNotConfigured',
  'localTargetsRequired',
  'noTargetsEnabled',
]);

function hasReadableRequirements(status: PluginStatusPayload | undefined): boolean {
  if (!status || status.targetPolicy?.targets === null || (status.targetPolicy
    && !['valid', 'absent'].includes(status.targetPolicy.state))) return false;
  if (
    status.requirements?.state
    && status.requirements.state !== 'valid'
    && status.requirements.state !== 'absent'
  ) {
    return false;
  }
  if (
    status.requirements?.declarations?.some(
      (decl) =>
        decl.roots === null
        || (decl.state !== 'valid' && decl.state !== 'absent'),
    )
  ) {
    return false;
  }
  return true;
}

export function isPluginStatusUnreadable(
  status: PluginStatusPayload | undefined,
  meta?: PluginStatusMeta,
): boolean {
  if (meta?.status === 'failed') return true;
  if (meta?.diagnostics?.some((d) => UNREADABLE_DIAGNOSTIC_CODES.has(d.code))) {
    return true;
  }
  if (!status) {
    return meta?.status === 'blocked';
  }
  if (!Array.isArray(status.inventory)) return true;
  if (!hasReadableRequirements(status)) return true;
  const errors = meta?.diagnostics?.filter(d => d.severity === 'error') ?? [];
  if (!status.requirements && errors.some(d => d.code === 'hostConfigInvalid')) return true;
  if (meta?.status !== 'blocked') return false;
  if (!errors.length) {
    return !status.requirements || !hostConfigFiles([], status.inventory.flatMap(row => row.targetResults)).length;
  }
  return errors.some(d => !ZERO_TARGET_BLOCKER_CODES.has(d.code) && !hostConfigFile(d));
}

export interface PluginSummaryView {
  item: PluginCatalogItem;
  displayName: string;
  shortDescription: string;
  kind: 'host' | 'command';
  category: ResolvedPluginCategory;
  inCatalog: boolean;
  requiredBy: string[];
  cleanup: 'retired-from-source' | 'orphaned-output' | null;
  residual?: NonNullable<PluginStatusData['residualConfigs']>[number];
  extra: NonNullable<PluginStatusData['extraObserved']>;
  hasOwnUpdate: boolean;
  hasDependencyUpdate: boolean;
  hasUpdate: boolean;
  installedInUser: boolean;
  installedInProject: boolean;
  installedInActiveScope: boolean;
  installedAny: boolean;
  visualState: PluginVisualState;
  worstSummary: RootSummaryState | null;
  blockerCodes: string[];
  targetResults: Delivery[];

  commandEntry: CommandPluginStatusEntry | null;
}

export function getPluginDisplayName(item: PluginCatalogItem): string {
  return item.displayName || item.interface?.displayName || item.name;
}

export function getPluginShortDescription(item: PluginCatalogItem): string {
  return item.shortDescription || item.interface?.shortDescription || item.description || '';
}

export interface Delivery extends RootTargetStatus {
  installedVersion?: string;
  expectedVersion?: string;
  deliveryPath?: string;
  physicalScope: RootTargetStatus['requirementScope'];
}

const ATTENTION_SUMMARIES = new Set<RootSummaryState>([
  'blocked',
  'damaged',
  'unconfirmed',
  'action-required',
]);

const SUMMARY_PRIORITY: readonly RootSummaryState[] = [
  'blocked',
  'damaged',
  'unconfirmed',
  'action-required',
  'not-installed',
  'update-available',
  'dependency-update-needed',
  'ready',
  'excluded',
  'unsupported',
];

function ownUpdate({ summary, own }: RootTargetStatus): boolean {
  if (summary === 'update-available') return true;
  // A dependency may outrank the provider update in the root summary. Follow assessmentSummary's precedence.
  const alignment = own?.alignment;
  if (!alignment || alignment.outputHealth !== 'intact' || alignment.capabilityOnlyEmpty || alignment.intentionallyEmpty) return false;
  const { inputMatch, activationHealth, permissionHealth, issues } = alignment;
  if (activationHealth === 'blocked' || activationHealth === 'unverifiable' || activationHealth === 'disabled'
    || permissionHealth === 'degraded' || permissionHealth === 'output-missing'
    || issues.some(({ severity, code }) => severity === 'error' || code === 'projectSkillDuplicatePending'
      || code === 'antigravityProjectPackageMigrationPending')) return false;
  return inputMatch === 'outdated' || permissionHealth === 'input-drift';
}

export function buildPluginSummaries(
  items: readonly PluginCatalogItem[],
  status: PluginStatusPayload | undefined,
  activeScope: 'user' | 'project',
  statusMeta?: PluginStatusMeta,
): PluginSummaryView[] {
  const statusUnreadable = isPluginStatusUnreadable(status, statusMeta);
  const noTargets = !statusUnreadable && statusMeta?.status === 'blocked'
    && statusMeta.diagnostics?.some(d => d.severity === 'error' && ZERO_TARGET_BLOCKER_CODES.has(d.code));
  const userRoots = new Set<string>(
    status?.requirements?.declarations?.find((d) => d.scope === 'user')?.roots ?? [],
  );
  const projectRoots = new Set<string>(
    status?.requirements?.declarations?.find((d) => d.scope === 'project')?.roots ?? [],
  );
  const inventory = new Map((status?.inventory ?? []).map(row => [row.pluginId, row]));
  const commands = new Map(status?.commandPlugins?.map(row => [row.pluginId, row]));
  const dependencies = new Map(status?.dependencyInstallations?.map(row => [row.pluginId, row]));
  const residuals = new Map(status?.residualConfigs?.map(row => [row.pluginId, row]));
  const extras = new Map<string, PluginSummaryView['extra']>();
  for (const row of status?.extraObserved ?? []) {
    if (row.observation === 'missing' || row.content === 'absent') continue;
    const rows = extras.get(row.pluginId) ?? [];
    rows.push(row);
    extras.set(row.pluginId, rows);
  }
  const catalog = new Map(items.map(item => [item.pluginId, item]));
  const ids = new Set([...catalog.keys(), ...inventory.keys(), ...userRoots, ...projectRoots,
    ...dependencies.keys(), ...extras.keys(), ...residuals.keys()]);
  for (const row of commands.values()) {
    if (row.retained || row.required || row.state === 'retired') ids.add(row.pluginId);
  }

  return Array.from(ids, pluginId => {
    const commandEntry = commands.get(pluginId) ?? null;
    const inv = inventory.get(pluginId);
    const dep = dependencies.get(pluginId);
    const extra = extras.get(pluginId) ?? [];
    const residual = residuals.get(pluginId);
    const requiredBy = dep?.requiredBy ?? [];
    // Filtered status repeats a shared dependency for every root scope. The installation
    // record describes its actual delivery once, at the physical location.
    const targetResults: Delivery[] = (inv?.targetResults ?? []).filter(row =>
      !dep?.targetResults.some(t => t.target === row.target && t.physicalScope === (row.own?.physicalScope ?? row.requirementScope))
    ).map(row => {
      const unit = row.own?.deployments?.find(d => d.installedVersion) ?? row.own?.deployments?.[0];
      return { ...row, physicalScope: row.own?.physicalScope ?? row.requirementScope,
        installedVersion: unit?.installedVersion, expectedVersion: row.own?.expectedVersion,
        deliveryPath: unit?.platformObservation?.after.nativeIdentity?.sourceLocation };
    });
    for (const row of dep?.targetResults ?? []) {
      targetResults.push({ ...row, pluginId, requirementScope: row.physicalScope,
        installedVersion: row.installedVersion ?? undefined, expectedVersion: row.expectedVersion ?? undefined,
        deliveryPath: row.deliveryPath ?? undefined });
    }
    const [sourceId, name] = pluginId.split('/');
    const item: PluginCatalogItem = catalog.get(pluginId) ?? {
      pluginId, sourceId, name, kind: commandEntry ? 'command' : 'host',
      version: commandEntry?.installedVersion ?? targetResults.find(row => row.installedVersion)?.installedVersion
        ?? extra[0]?.assessment?.deployments?.[0]?.installedVersion ?? '',
    };
    const kind = item.kind ?? 'host';
    const retired = commandEntry?.state === 'retired' || inv?.sourceState === 'missing'
      || inv?.blockerCodes.includes('pluginUnavailable')
      || (!catalog.has(pluginId) && inv?.sourceState === 'ready' && !dep);
    const cleanup = retired ? 'retired-from-source' : extra.length || (commandEntry?.retained && !dep)
      ? 'orphaned-output' : null;
    // Blocked delivery or a missing source can block the entire status command
    // even when the per-plugin inventory and its ownership evidence are conclusive.
    const blockedDelivery = inv?.sourceState === 'ready' && targetResults.some(t => t.target && t.summary === 'blocked');
    const unknown = statusUnreadable && !(statusMeta?.status === 'blocked' && status?.inventory
      && hasReadableRequirements(status) && (cleanup || residual || blockedDelivery)
      && !statusMeta.diagnostics?.some(d => UNREADABLE_DIAGNOSTIC_CODES.has(d.code)));
    const installedInUser = !unknown && (userRoots.has(pluginId) || Boolean(commandEntry?.required));
    const installedInProject = !unknown && kind === 'host' && projectRoots.has(pluginId);
    const installedInActiveScope = installedInUser || (activeScope === 'project' && installedInProject)
      || (!unknown && !!dep?.targetResults.some(r => r.physicalScope === 'user' || activeScope === 'project'));
    const installedAny = installedInUser || installedInProject || (!unknown && !!dep);
    if (installedAny && kind === 'host') {
      for (const excluded of status?.targetPolicy?.exclusions ?? []) {
        if (excluded.pluginId !== pluginId) continue;
        for (const scope of ['user', 'project'] as const) {
          const direct = scope === 'user' ? installedInUser : installedInProject;
          if (!direct && !dep?.targetResults.some(t => t.physicalScope === scope)) continue;
          if (targetResults.some(t => t.target === excluded.target && t.requirementScope === scope)) continue;
          targetResults.push({ pluginId, target: excluded.target, summary: 'excluded', blockerCodes: [],
            requirementScope: scope, physicalScope: scope, expectedVersion: item.version });
        }
      }
    }
    const blockers = new Set(inv?.blockerCodes);
    if (kind === 'host' && installedAny) {
      for (const diag of statusMeta?.diagnostics ?? []) {
        if (diag.subject?.pluginId === pluginId && ZERO_TARGET_BLOCKER_CODES.has(diag.code)) blockers.add(diag.code);
      }
      if (!targetResults.length && !blockers.size && noTargets) {
        blockers.add('localTargetsRequired');
      }
    }
    const worstSummary = SUMMARY_PRIORITY.find(state => targetResults.some(t => t.summary === state))
      ?? (blockers.size ? 'blocked' : null);
    const hasOwnUpdate = !unknown && !retired && (commandEntry?.state === 'outdated' || targetResults.some(ownUpdate));
    const hasDependencyUpdate = !unknown && !retired && !hasOwnUpdate
      && targetResults.some(t => t.summary === 'dependency-update-needed');
    const needsAttention = cleanup || residual || blockers.size || (worstSummary && ATTENTION_SUMMARIES.has(worstSummary))
      || (installedAny && worstSummary === 'not-installed')
      || (commandEntry && !['installed', 'outdated', 'uninstalled'].includes(commandEntry.state))
      || (installedAny && commandEntry?.state === 'uninstalled');
    const visualState: PluginVisualState = unknown ? 'unknown' : needsAttention ? 'attention'
      : hasOwnUpdate ? 'update-available' : installedAny ? 'healthy' : 'not-installed';

    return { item, kind, category: resolvePluginCategory(item.category), inCatalog: catalog.has(pluginId),
      displayName: getPluginDisplayName(item), shortDescription: getPluginShortDescription(item),
      installedInUser, installedInProject, installedAny, installedInActiveScope, visualState,
      hasOwnUpdate, hasDependencyUpdate, hasUpdate: hasOwnUpdate, cleanup, residual, extra, requiredBy, commandEntry,
      worstSummary, blockerCodes: [...blockers], targetResults };
  });
}

export function extractRetryableTargetsFromReceipt(
  nodeResults: ReadonlyArray<Pick<LifecycleNodeResult, 'target' | 'execution'>> | undefined,
  remainingTargets: ReadonlyArray<{ target: PlatformTarget }> | undefined,
): PlatformTarget[] {
  const result = new Set<PlatformTarget>();
  for (const node of nodeResults ?? []) {
    if (node.execution === 'failed' || node.execution === 'partial') {
      result.add(node.target);
    }
  }
  for (const rem of remainingTargets ?? []) {
    result.add(rem.target);
  }
  return [...result];
}
