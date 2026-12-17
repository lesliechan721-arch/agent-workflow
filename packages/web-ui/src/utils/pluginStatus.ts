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

export type PluginScene = 'all' | 'daily' | 'multi' | 'content' | 'tools';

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
  if (!status) return false;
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

function isZeroTargetBlockedOnly(
  status: PluginStatusPayload | undefined,
  meta?: PluginStatusMeta,
): boolean {
  if (meta?.status !== 'blocked') return false;
  if (!status || status.inventory === null || !hasReadableRequirements(status)) return false;
  const diagnostics = meta.diagnostics ?? [];
  if (diagnostics.some((d) => UNREADABLE_DIAGNOSTIC_CODES.has(d.code))) return false;
  const errorDiagnostics = diagnostics.filter((d) => d.severity === 'error');
  if (errorDiagnostics.length === 0) return false;
  return errorDiagnostics.every((d) => ZERO_TARGET_BLOCKER_CODES.has(d.code));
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
  if (status.inventory === null) return true;
  if (!hasReadableRequirements(status)) return true;
  if (meta?.status === 'blocked') {
    return !isZeroTargetBlockedOnly(status, meta);
  }
  return false;
}

export interface PluginSummaryView {
  item: PluginCatalogItem;
  displayName: string;
  shortDescription: string;
  kind: 'host' | 'command';
  scene: Exclude<PluginScene, 'all'>;
  installedInUser: boolean;
  installedInProject: boolean;
  installedInActiveScope: boolean;
  installedAny: boolean;
  visualState: PluginVisualState;
  worstSummary: RootSummaryState | null;
  blockerCodes: string[];
  targetResults: RootTargetStatus[];
  retryableTargets: PlatformTarget[];
  commandEntry: CommandPluginStatusEntry | null;
}

export function getPluginDisplayName(item: PluginCatalogItem): string {
  return item.displayName || item.interface?.displayName || item.name;
}

export function getPluginShortDescription(item: PluginCatalogItem): string {
  return item.shortDescription || item.interface?.shortDescription || item.description || '';
}

export function classifyPluginScene(item: PluginCatalogItem): Exclude<PluginScene, 'all'> {
  if (item.kind === 'command') return 'tools';
  const hay = `${item.name} ${item.category ?? ''} ${(item.tags ?? []).join(' ')}`.toLowerCase();
  if (
    hay.includes('subagent')
    || hay.includes('orchestrat')
    || hay.includes('advisor')
    || hay.includes('explore')
    || hay.includes('multi')
  ) {
    return 'multi';
  }
  if (
    hay.includes('design')
    || hay.includes('content')
    || hay.includes('human')
    || hay.includes('feedback')
    || hay.includes('browser')
    || hay.includes('ui')
  ) {
    return 'content';
  }
  if (
    hay.includes('eval')
    || hay.includes('help')
    || hay.includes('author')
    || hay.includes('toolkit') && !hay.includes('git')
  ) {
    return 'tools';
  }
  return 'daily';
}

const ATTENTION_SUMMARIES = new Set<RootSummaryState>([
  'blocked',
  'damaged',
  'unconfirmed',
  'action-required',
]);

const UPDATE_SUMMARIES = new Set<RootSummaryState>([
  'update-available',
  'dependency-update-needed',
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

export function buildPluginSummaries(
  items: readonly PluginCatalogItem[],
  status: PluginStatusPayload | undefined,
  activeScope: 'user' | 'project',
  statusMeta?: PluginStatusMeta,
): PluginSummaryView[] {
  const statusUnreadable = isPluginStatusUnreadable(status, statusMeta);
  const userRoots = new Set<string>(
    status?.requirements?.declarations?.find((d) => d.scope === 'user')?.roots ?? [],
  );
  const projectRoots = new Set<string>(
    status?.requirements?.declarations?.find((d) => d.scope === 'project')?.roots ?? [],
  );
  const inventoryById = new Map(
    (status?.inventory ?? []).map((entry) => [entry.pluginId, entry]),
  );
  const commandById = new Map(
    (status?.commandPlugins ?? []).map((entry) => [entry.pluginId, entry]),
  );

  return items.map((item) => {
    const kind = item.kind ?? 'host';
    const commandEntry = commandById.get(item.pluginId) ?? null;
    const inv = inventoryById.get(item.pluginId) ?? null;

    if (statusUnreadable) {
      return {
        item,
        displayName: getPluginDisplayName(item),
        shortDescription: getPluginShortDescription(item),
        kind,
        scene: classifyPluginScene(item),
        installedInUser: false,
        installedInProject: false,
        installedInActiveScope: false,
        installedAny: false,
        visualState: 'unknown' as const,
        worstSummary: null,
        blockerCodes: inv?.blockerCodes ? [...inv.blockerCodes] : [],
        targetResults: inv?.targetResults ?? [],
        retryableTargets: [],
        commandEntry,
      };
    }

    const installedInUser = userRoots.has(item.pluginId)
      || Boolean(commandEntry && commandEntry.required);
    const installedInProject = kind === 'command' ? false : projectRoots.has(item.pluginId);
    const installedAny = installedInUser || installedInProject;
    const installedInActiveScope = kind === 'command'
      ? installedInUser
      : activeScope === 'project'
        ? installedInProject || installedInUser
        : installedInUser;

    const targetResults = inv?.targetResults ?? [];
    const rootBlockerSet = new Set<string>(inv?.blockerCodes ?? []);
    if (kind === 'host' && installedAny) {
      for (const diag of statusMeta?.diagnostics ?? []) {
        if (
          diag.subject?.pluginId === item.pluginId
          && ZERO_TARGET_BLOCKER_CODES.has(diag.code)
        ) {
          rootBlockerSet.add(diag.code);
        }
      }
      if (targetResults.length === 0 && isZeroTargetBlockedOnly(status, statusMeta) && rootBlockerSet.size === 0) {
        rootBlockerSet.add('localTargetsRequired');
      }
    }
    const blockerCodes = [...rootBlockerSet];

    let worstSummary: RootSummaryState | null = null;
    for (const candidate of SUMMARY_PRIORITY) {
      if (targetResults.some((t) => t.summary === candidate)) {
        worstSummary = candidate;
        break;
      }
    }
    if (kind === 'host' && installedAny && blockerCodes.length > 0) {
      worstSummary = worstSummary ?? 'blocked';
    }

    const retryableTargets: PlatformTarget[] = [];
    for (const tr of targetResults) {
      if (
        tr.target
        && (tr.summary === 'damaged' || tr.summary === 'not-installed' || tr.summary === 'action-required')
      ) {
        if (!retryableTargets.includes(tr.target)) retryableTargets.push(tr.target);
      }
    }

    let visualState: PluginVisualState = 'not-installed';
    if (kind === 'command' && commandEntry) {
      if (commandEntry.state === 'installed') {
        visualState = 'healthy';
      } else if (commandEntry.state === 'outdated') {
        visualState = 'update-available';
      } else if (commandEntry.state === 'uninstalled') {
        visualState = 'not-installed';
      } else {
        // 'configDrifted' | 'damaged' | 'retired' or any unknown runtime state
        visualState = 'attention';
      }
    } else if (installedAny) {
      if (blockerCodes.length > 0 || (worstSummary && ATTENTION_SUMMARIES.has(worstSummary))) {
        visualState = 'attention';
      } else if (worstSummary === 'not-installed' && targetResults.length > 0) {
        visualState = 'attention';
      } else if (worstSummary && UPDATE_SUMMARIES.has(worstSummary)) {
        visualState = 'update-available';
      } else {
        visualState = 'healthy';
      }
    }

    return {
      item,
      displayName: getPluginDisplayName(item),
      shortDescription: getPluginShortDescription(item),
      kind,
      scene: classifyPluginScene(item),
      installedInUser,
      installedInProject,
      installedInActiveScope,
      installedAny,
      visualState,
      worstSummary,
      blockerCodes,
      targetResults,
      retryableTargets,
      commandEntry,
    };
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
