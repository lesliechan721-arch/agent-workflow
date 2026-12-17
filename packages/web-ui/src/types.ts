export type UiLocale = 'zh-CN' | 'en';

export type PlatformTarget =
  | 'codex'
  | 'claude'
  | 'antigravity'
  | 'opencode'
  | 'pi'
  | 'copilot'
  | 'grok'
  | 'generic';

export type ActiveWorkContextRef = 'user' | { kind: 'project'; projectRoot: string };

export type ProjectAvailability = 'ready' | 'missing' | 'notRepository';

export interface ProjectHistoryEntry {
  projectRoot: string;
  label: string;
  pinned: boolean;
  lastOpenedAt: string;
  addedVia: 'cli-cwd' | 'browse' | 'manual';
  availability: ProjectAvailability;
}

export interface UiStateV1 {
  schemaVersion: 1;
  locale: UiLocale | null;
  onboardingDismissed: boolean;
  recentProjects: Array<Omit<ProjectHistoryEntry, 'availability'>>;
  lastActiveContext: ActiveWorkContextRef;
}

export interface UiStateSnapshot {
  uiState: UiStateV1;
  projects: ProjectHistoryEntry[];
  activeContext: ActiveWorkContextRef;
  warning?: string;
}

export interface BootstrapResponse extends UiStateSnapshot {
  cwd: string;
  cli: {
    version: string;
    capabilities: string[];
  };
}

export interface FsListResponse {
  directories: string[];
  parentPath: string;
  isRepository: boolean;
}

export interface DiagnosticSubject {
  pluginId?: string;
  sourceId?: string;
  target?: string;
  scope?: 'user' | 'project';
  field?: string;
}

export interface Diagnostic {
  code: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  subject?: DiagnosticSubject;
  detail?: Record<string, unknown>;
}

export type NextAction =
  | { kind: 'command'; argv: string[]; reason: string; requiresConfirmation: boolean }
  | { kind: 'manual'; message: string };

export interface ConfirmationEffect {
  code: string;
  message: string;
  subject?: DiagnosticSubject;
  impact: 'selected-scope' | 'user-wide' | 'shared' | 'unknown';
  actionLevel?: string;
  versionChange?: { from?: string; to?: string };
  affectedLocalConsumers?: string[];
}

export interface Confirmation {
  required: boolean;
  provided: boolean;
  effects: ConfirmationEffect[];
}

export type CommandStatus = 'success' | 'partial' | 'blocked' | 'failed';

export interface CommandResult<TData = Record<string, unknown>> {
  schemaVersion: number;
  command: string | null;
  status: CommandStatus;
  data: TData;
  diagnostics: Diagnostic[];
  nextActions: NextAction[];
}

export interface CliReceipt<TData = Record<string, unknown>> {
  exitCode: number;
  result: CommandResult<TData>;
}

export type TargetAvailabilityState = 'available' | 'missing' | 'unsupported' | 'unknown' | 'notApplicable';

export interface TargetAvailabilityEntry {
  id: PlatformTarget;
  platform?: PlatformTarget;
  displayName?: string;
  selected: boolean;
  availability: TargetAvailabilityState;
  recovery?: unknown;
  installations?: Array<{
    id?: string;
    product?: string;
    version?: string | null;
    availability?: string;
    reasonCodes?: string[];
  }>;
  diagnostics?: Diagnostic[];
}

export interface TargetListData {
  policy?: {
    schemaVersion?: number;
    targets?: PlatformTarget[];
    exclusions?: Array<{ plugin?: string; pluginId?: string; target: PlatformTarget }>;
  };
  availability?: TargetAvailabilityEntry[];
  selection?: {
    targets?: PlatformTarget[];
    origin?: string;
    preferences?: unknown;
  };
}

export interface LocaleResolutionMeta {
  requestedLocale: string;
  resolvedLocale: string | null;
  defaultLocale: string | null;
  fallbackUsed: boolean;
}

export interface PluginCatalogItem {
  pluginId: string;
  sourceId: string;
  name: string;
  kind?: 'host' | 'command';
  version: string;
  description?: string;
  category?: string;
  interface?: {
    displayName?: string;
    shortDescription?: string;
  };
  displayName?: string;
  shortDescription?: string;
  tags?: string[];
  dependencies?: string[];
  requires?: unknown;
  i18n?: LocaleResolutionMeta;
}

export type RootSummaryState =
  | 'ready'
  | 'update-available'
  | 'dependency-update-needed'
  | 'not-installed'
  | 'action-required'
  | 'damaged'
  | 'blocked'
  | 'unconfirmed'
  | 'excluded'
  | 'unsupported';

export interface RootTargetStatus {
  pluginId: string;
  requirementScope: 'user' | 'project';
  target: PlatformTarget | null;
  requirementState?: string;
  summary: RootSummaryState;
  satisfaction?: 'satisfied' | 'pending' | 'not-applicable' | 'unknown';
  blockerCodes: string[];
  own?: {
    installedVersion?: string;
    expectedVersion?: string;
    physicalScope?: 'user' | 'project';
    deployments?: Array<{ installedVersion?: string }>;
  } | null;
}

export interface StatusInventoryEntry {
  pluginId: string;
  sourceId: string;
  sourceState: string;
  blockerCodes?: string[];
  targetResults: RootTargetStatus[];
}

export type PluginInventoryEntry = StatusInventoryEntry;

export type CommandPluginObservationState =
  | 'installed'
  | 'outdated'
  | 'configDrifted'
  | 'damaged'
  | 'uninstalled'
  | 'retired';

export interface CommandPluginStatusEntry {
  pluginId: string;
  kind: 'command';
  state: CommandPluginObservationState;
  scope: 'user';
  required: boolean;
  expectedVersion?: string;
  installedVersion?: string;
  packageId?: string;
  availability?: string;
  retained?: boolean;
}

export interface PluginStatusData {
  context?: 'user' | 'project';
  requirements?: {
    state: string;
    declarations: Array<{
      scope: 'user' | 'project';
      state: string;
      roots: string[] | null;
    }>;
  };
  targetPolicy?: {
    state: string;
    targets: PlatformTarget[] | null;
    exclusions?: Array<{ pluginId: string; target: PlatformTarget }> | null;
  };
  inventory: StatusInventoryEntry[] | null;
  commandPlugins?: CommandPluginStatusEntry[];
  allSatisfied?: boolean | null;
  inSync?: boolean | null;
}

export interface PluginsOverviewResponse {
  list: CliReceipt<{ items?: PluginCatalogItem[]; coverage?: { sources: string[]; complete: boolean } }>;
  status: CliReceipt<PluginStatusData>;
}

export interface PluginShowData extends PluginCatalogItem {
  targets?: PlatformTarget[];
  config?: {
    available: boolean;
    schemaCommand?: string[];
  };
  command?: {
    mode: string;
    runtimeConfigScope: string | null;
  };
}

export interface PluginDetailResponse {
  show: CliReceipt<PluginShowData>;
  status: CliReceipt<PluginStatusData>;
  commands: string[];
}

export interface LifecycleNodeResult {
  providerKey?: string;
  pluginId: string;
  target: PlatformTarget;
  scope: 'user' | 'project';
  delivery?: string;
  execution?: 'not-run' | 'applied' | 'no-op' | 'skipped' | 'partial' | 'failed';
  blockerCodes?: string[];
  partialDelivery?: boolean;
}

export interface LifecycleData {
  dryRun?: boolean;
  confirmation?: Confirmation | null;
  changes?: Record<'requirements' | 'preferences' | 'config' | 'sources' | 'outputs', 'none' | 'changed' | 'unknown'>;
  nodeResults?: LifecycleNodeResult[];
  rootResults?: RootTargetStatus[];
  remainingTargets?: Array<{ pluginId: string; target: PlatformTarget; scope: 'user' | 'project' }>;
  commandResults?: Array<{
    packageId: string;
    selector: string;
    action: string;
    state: string;
    blockerCodes?: string[];
  }>;
  allSatisfied?: boolean | null;
  inSync?: boolean | null;
}

export interface SourceStatusEntry {
  sourceId: string;
  configuredSourceIdentity?: string;
  active?: {
    requestedRef?: string;
    resolvedCommit?: string;
    activatedAt?: string;
    manifestDigest?: string;
    snapshotDigest?: string;
  } | null;
  activeReady?: boolean;
  configMatchesActive?: boolean;
  catalogVersion?: string;
  channel?: string;
  configuration?: {
    id: string;
    type: 'git' | 'path' | 'local';
    url?: string;
    path?: string;
    refPolicy?: { type: 'cliChannel' } | { type: 'explicit'; ref: string };
    subdir?: string;
    primary?: boolean;
    autoCheck?: boolean;
  };
  lastSync?: {
    syncedAt?: string;
    mode?: string;
    state?: string;
    resolvedCommit?: string;
    errorCode?: string;
  };
  compatibility?: {
    state?: string;
    missingCapabilities?: string[];
  };
  errorCode?: string;
}

export interface SourceRemoteEntry {
  sourceId: string;
  checked?: boolean;
  outcome?: string;
  candidate?: {
    catalogVersion?: string;
    resolvedCommit?: string;
    requestedRef?: string;
    manifestDigest?: string;
    snapshotDigest?: string;
  };
  impact?: {
    inventoryComplete?: boolean;
    affectedReferences?: unknown[];
    changes?: {
      added?: string[];
      removed?: string[];
      changed?: string[];
    };
  };
}

export interface SourceStatusData {
  primarySourceId?: string;
  sources?: SourceStatusEntry[];
  remote?: SourceRemoteEntry[];
  complete?: boolean;
}

export interface SourceMutationData {
  dryRun?: boolean;
  sourceId?: string;
  changed?: boolean;
  activeChanged?: boolean;
  outcome?: string;
  confirmation?: Confirmation | null;
  impact?: {
    inventoryComplete?: boolean;
    affectedReferences?: unknown[];
    changes?: {
      added?: string[];
      removed?: string[];
      changed?: string[];
    };
  };
}

export interface ContextQuery {
  context?: 'user' | 'project';
  projectRoot?: string;
}

export interface LifecycleRequest extends ContextQuery {
  action: 'install' | 'remove' | 'sync';
  plugins?: string[];
  scope?: 'user' | 'project';
  only?: 'requirements' | 'outputs';
  deleteConfig?: boolean;
  keepDependencies?: boolean;
  refresh?: boolean;
  rebuild?: boolean;
  targets?: PlatformTarget[];
  yes?: boolean;
  scriptTimeoutMs?: number;
}

export interface SourceMutationRequest {
  action: 'add' | 'update' | 'remove' | 'sync';
  id: string;
  path?: string;
  git?: string;
  ref?: string;
  defaultRef?: boolean;
  subdir?: string | false;
  autoCheck?: boolean;
  primary?: boolean;
  yes?: boolean;
  scriptTimeoutMs?: number;
}
