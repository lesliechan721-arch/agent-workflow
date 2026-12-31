// Shared JSON fields only. Keep this module independent of the CLI runtime and Node types.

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

export interface StoredProjectHistoryEntry {
  projectRoot: string;
  label: string;
  pinned: boolean;
  lastOpenedAt: string;
  addedVia: 'cli-cwd' | 'browse' | 'manual';
}

export interface ProjectHistoryEntry extends StoredProjectHistoryEntry {
  availability: ProjectAvailability;
}

export interface UiStateV1 {
  schemaVersion: 1;
  locale: UiLocale | null;
  onboardingDismissed: boolean;
  recentProjects: StoredProjectHistoryEntry[];
  activeProjectRoot: string | null;
}

export interface UiStateSnapshot {
  uiState: UiStateV1;
  projects: ProjectHistoryEntry[];
  activeProjectRoot: string | null;
  warning?: string;
}

export interface BootstrapResponse extends UiStateSnapshot {
  cwd: string;
  cli: {
    version: string;
    capabilities: readonly string[];
    upgradeState: UiCliUpgradeState;
  };
}

export type PickDirectoryResult =
  | { status: 'selected'; path: string; isRepository: boolean }
  | { status: 'cancelled' }
  | { status: 'unavailable'; reason: string };

export interface PickDirectoryRequest {
  prompt?: string;
  initialDirectory?: string;
}

export interface RedactedProxyEndpointView {
  url?: string;
  httpProxy?: string;
  httpsProxy?: string;
  allProxy?: string;
  noProxy?: string;
  hasCredentials: boolean;
}

type ProxyAgent = Exclude<PlatformTarget, 'generic'>;
type CustomProxyView = { mode: 'custom'; proxy: RedactedProxyEndpointView };

export interface NetworkProxyView {
  schemaVersion: 1;
  kind: 'aw-network-proxy';
  global: { mode: 'inherit' } | CustomProxyView;
  agents: Partial<Record<ProxyAgent, { mode: 'inherit-global' | 'direct' } | CustomProxyView>>;
}

export type NetworkProxyRequest =
  | { mode: 'unset' | 'inherit'; agent?: ProxyAgent }
  | { mode: 'direct' | 'inherit-global'; agent: ProxyAgent }
  | { mode: 'custom'; agent?: ProxyAgent; proxy: Omit<RedactedProxyEndpointView, 'hasCredentials'> };

export interface RecommendedCliCommand {
  id: string;
  command: string;
  titleKey: string;
  descriptionKey: string;
  category: 'inspect' | 'sync' | 'cleanup' | 'source';
  params?: Record<string, string>;
}

export interface DiagnosticSubject {
  pluginId?: string;
  sourceId?: string;
  target?: string;
  scope?: 'user' | 'project';
  field?: string;
}

export type DiagnosticSeverity = 'info' | 'warning' | 'error';
export type CommandStatus = 'success' | 'partial' | 'blocked' | 'failed';
export type ConfirmationImpact = 'selected-scope' | 'user-wide' | 'shared' | 'unknown';
export type CrossScopeActionLevel = 'upgrade-outdated' | 'reenable-disabled' | 'repair-damaged'
  | 'install-declared-user' | 'update-shared-package';

type PermissionAction = 'allow' | 'ask' | 'deny' | 'sandbox';
export interface SkillInvocationControl {
  feature: string;
  values?: string[];
  reasonCode: 'noBoundExecutor' | 'invocationControlUnsupported' | 'invocationControlDegraded';
  product?: 'cli' | 'app';
}

export interface PermissionRuleChange {
  change: 'add' | 'remove';
  effect: Exclude<PermissionAction, 'sandbox'>;
  resource: string;
}

type HostConfigFormat = 'toml' | 'json' | 'jsonc';

export interface Diagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  subject?: DiagnosticSubject;
  detail?: {
    reasonCode: string;
    path?: string;
    format?: HostConfigFormat;
    line?: number;
    column?: number;
    configKey?: string;
    fieldKeys?: string[];
    skillInvocationControls?: SkillInvocationControl[];
    skippedPermissionActions?: PermissionAction[];
    permissionResource?: string;
    permissionAction?: Exclude<PermissionAction, 'sandbox'>;
    permissionChanges?: PermissionRuleChange[];
  };
}

export type NextAction =
  | { kind: 'command'; argv: string[]; reason: string; requiresConfirmation: boolean }
  | { kind: 'manual'; message: string };

export interface ConfirmationEffect {
  readonly code: string;
  readonly message: string;
  readonly subject?: Diagnostic['subject'];
  readonly impact: ConfirmationImpact;
  readonly actionLevel?: CrossScopeActionLevel;
  readonly versionChange?: { readonly from?: string; readonly to?: string };
  readonly affectedLocalConsumers?: readonly string[];
}

export interface Confirmation {
  readonly required: boolean;
  readonly provided: boolean;
  readonly effects: ConfirmationEffect[];
}

export interface CommandResult<T extends object = Record<string, unknown>> {
  schemaVersion: 2;
  command: string | null;
  status: CommandStatus;
  data: T | Record<string, never>;
  diagnostics: Diagnostic[];
  nextActions: NextAction[];
}

export interface CliReceipt<TData extends object = Record<string, unknown>> {
  exitCode: number;
  result: CommandResult<TData>;
}

export type TargetAvailabilityState = 'available' | 'missing' | 'unsupported' | 'unknown' | 'notApplicable';

export type HostEntry =
  | { kind: 'cli'; executable: string; configRoot: string }
  | { kind: 'directory'; configRoot: string }
  | { kind: 'generic'; root: string };

export interface TargetAvailabilityEntry {
  minimumVersion?: string | null;
  id: PlatformTarget;
  platform?: PlatformTarget;
  displayName?: string;
  selected: boolean;
  availability: TargetAvailabilityState;
  recovery?: string[];
  installations?: Array<{
    id?: string;
    product?: string;
    entry?: HostEntry | null;
    version?: string | null;
    availability?: TargetAvailabilityState;
    reasonCodes?: string[];
  }>;
  diagnostics?: Diagnostic[];
}

type HostConfigLocation = {
  target: Exclude<PlatformTarget, 'generic'>;
  expectedPath?: string;
} & (
  | { scope: 'user'; context?: 'user'; projectRoot?: never }
  | { scope: 'user'; context: 'project'; projectRoot: string }
  | { scope: 'project'; context?: 'project'; projectRoot: string }
);

export type HostConfigRecoverRequest = HostConfigLocation & {
  apply?: boolean;
  yes?: boolean;
  scriptTimeoutMs?: number;
};
export type HostConfigRevealFolderRequest = HostConfigLocation;
export interface HostConfigRevealFolderResponse {
  opened: boolean;
  path: string;
  reasonCode?: 'folderNotFound' | 'unsafePath' | 'launcherUnavailable';
}

export interface TargetRecoverConfigData {
  schemaVersion: 1;
  operationId: string;
  target: HostConfigLocation['target'];
  scope: HostConfigLocation['scope'];
  slotPath: string;
  format: HostConfigFormat;
  slotStatus: 'corrupted' | 'valid' | 'absent' | 'unreadable';
  parseError: {
    format: HostConfigFormat;
    reasonCode: 'hostConfigSyntaxInvalid' | 'hostConfigDuplicateKey' | 'hostConfigSchemaInvalid' | 'hostConfigEncodingInvalid';
    line?: number;
    column?: number;
  } | null;
  quarantineStatus: 'notStarted' | 'succeeded' | 'absent' | 'failed';
  action: 'none' | 'quarantined' | 'absent' | 'moved-unverified';
  backupPath: string | null;
  retainedStagingPath: string | null;
  dryRun: boolean;
  applyRequested: boolean;
  apply: CommandResult<LifecycleData> | null;
  confirmation: Confirmation | null;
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
  configurable?: boolean;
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

export type RootSatisfactionState = 'satisfied' | 'pending' | 'not-applicable' | 'unknown';

export interface StatusProviderAssessment {
  readonly alignment?: {
    readonly inputMatch: 'current' | 'outdated' | 'not-applicable' | 'unverifiable';
    readonly outputHealth: 'intact' | 'missing' | 'damaged' | 'conflict' | 'unverifiable';
    readonly activationHealth: 'active' | 'disabled' | 'blocked' | 'not-applicable' | 'unverifiable';
    readonly permissionHealth: 'aligned' | 'input-drift' | 'output-missing' | 'degraded' | 'not-applicable';
    readonly capabilityOnlyEmpty: boolean;
    readonly intentionallyEmpty: boolean;
    readonly issues: readonly Diagnostic[];
  };
  readonly expectedVersion?: string;
  readonly physicalScope?: 'user' | 'project';
  readonly deployments?: ReadonlyArray<{
    installedVersion?: string;
    platformObservation?: { after: { nativeIdentity: { sourceLocation: string } | null } };
  }>;
}

export type DependencyStatus =
  | { readonly kind: 'bound'; readonly pluginId: string; readonly providerScope: 'user' | 'project';
    readonly viaPath: readonly string[]; readonly assessment: StatusProviderAssessment }
  | { readonly kind: 'unbound'; readonly pluginId: string; readonly viaPath: readonly string[];
    readonly reasonCode: string; readonly diagnostic: Diagnostic };

export interface ResidualConfigEntry {
  pluginId: string;
  sourceId: string;
  pluginName: string;
  layers: Array<'common' | PlatformTarget>;
  hasSensitive: boolean;
  configState: 'valid' | 'invalid';
}

export type DependencyInstallation = DependencyInstallationEntry;

export interface DependencyInstallationEntry {
  pluginId: string;
  requiredBy: string[];
  targetResults: Array<{
    target: PlatformTarget | null;
    physicalScope: 'user' | 'project';
    summary: RootSummaryState;
    installedVersion: string | null;
    expectedVersion: string | null;
    blockerCodes: string[];
    deliveryPath: string | null;
  }>;
}

export interface RootTargetStatus {
  readonly pluginId: string;
  readonly requirementScope: 'user' | 'project';
  readonly target: PlatformTarget | null;
  readonly requirementState?: 'required' | 'excluded' | 'unsupported' | 'unresolved';
  readonly summary: RootSummaryState;
  readonly satisfaction?: RootSatisfactionState;
  readonly blockerCodes: readonly string[];
  readonly own?: StatusProviderAssessment | null;
  readonly dependencies?: readonly DependencyStatus[];
}

export interface StatusInventoryEntry {
  pluginId: string;
  sourceId: string;
  sourceState: string;
  blockerCodes: string[];
  targetResults: RootTargetStatus[];
}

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
  installedVersion?: string | null;
  packageId?: string;
  availability?: 'ready' | 'empty' | 'unavailable';
  retained?: boolean;
}

export interface PluginStatusData {
  context?: 'user' | 'project';
  requirements?: {
    state: string;
    declarations: ReadonlyArray<{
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
  dependencyInstallations?: DependencyInstallationEntry[];
  residualConfigs?: ResidualConfigEntry[];
  extraObserved?: Array<{
    pluginId: string;
    target: PlatformTarget | null;
    scope: 'user' | 'project';
    delivery: { kind: 'native'; platform: PlatformTarget } | { kind: 'agent-skills'; provider: 'aw'; agentId: 'generic' } | null;
    observation: 'verified' | 'missing' | 'unknown';
    content: 'absent' | 'satisfied' | 'drifted' | 'conflict' | 'unknown';
    assessment?: StatusProviderAssessment;
  }>;
  commandPlugins?: CommandPluginStatusEntry[];
  allSatisfied?: boolean | null;
  inSync?: boolean | null;
}

export interface PluginListData {
  requested?: false;
  items?: PluginCatalogItem[];
  coverage?: { sources: string[]; complete: boolean };
}

export interface PluginsOverviewResponse {
  list: CliReceipt<PluginListData>;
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
  commands: RecommendedCliCommand[];
}

export type LifecycleExecutionState = 'not-run' | 'no-op' | 'applied' | 'partial' | 'failed';
export type LifecycleChangeState = 'none' | 'changed' | 'unknown';

export interface LifecycleNodeResult {
  providerKey?: string;
  pluginId: string;
  target: PlatformTarget;
  scope: 'user' | 'project';
  delivery?: { kind: 'native'; platform: PlatformTarget }
    | { kind: 'agent-skills'; provider: 'aw'; agentId: 'generic' } | null;
  execution: LifecycleExecutionState;
  blockerCodes?: string[];
  partialDelivery?: boolean;
}

export interface SkippedBlockedTargetDto {
  pluginId: string;
  target: PlatformTarget | null;
  scope: 'user' | 'project';
  blockerCode: string;
  recoveryHintKey: string;
}

export interface LifecycleData {
  proceedable?: boolean;
  skippedBlockedTargets?: SkippedBlockedTargetDto[];
  dryRun?: true;
  confirmation?: Confirmation | null;
  changes?: Record<'requirements' | 'preferences' | 'config' | 'sources' | 'outputs', LifecycleChangeState>;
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

export type CatalogSourceRefPolicy = { type: 'cliChannel' } | { type: 'explicit'; ref: string };
export type CatalogSourceType = 'git' | 'path';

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
    type: CatalogSourceType;
    url?: string;
    path?: string;
    refPolicy?: CatalogSourceRefPolicy;
    subdir?: string;
    primary?: boolean;
    autoCheck?: boolean;
  } | null;
  lastSync?: {
    syncedAt?: string;
    mode?: string;
    state?: string;
    resolvedCommit?: string;
    errorCode?: string;
  };
  compatibility?: {
    state?: string;
    missingCapabilities?: readonly string[];
  } | null;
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

export interface SourcesResponse extends CliReceipt<SourceStatusData> {
  commands: RecommendedCliCommand[];
}

export interface SourceMutationData {
  dryRun?: boolean;
  sourceId?: string;
  changed?: boolean;
  activeChanged?: boolean;
  outcome?: string;
  confirmation?: Confirmation | null;
  impact?: SourceRemoteEntry['impact'];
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

export interface SourceMutationRequest extends ContextQuery {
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

export type ConfigProfileLayer = 'common' | PlatformTarget;

export interface PluginConfigLayerPatchDto {
  set?: Record<string, unknown>;
  unset?: string[];
}

export type MultiLayerConfigPatchPayload = {
  layers: { common?: PluginConfigLayerPatchDto; platforms?: Partial<Record<PlatformTarget, PluginConfigLayerPatchDto>> };
};

export type PluginConfigPatchRequest = ContextQuery & { apply?: boolean; yes?: boolean; scriptTimeoutMs?: number } & (
  | (MultiLayerConfigPatchPayload & { platform?: never; set?: never; unset?: never })
  | (PluginConfigLayerPatchDto & { platform?: PlatformTarget; layers?: never })
);

export interface TargetExclusionRequest extends ContextQuery {
  action: 'exclude' | 'include';
  pluginId: string;
  target: PlatformTarget;
  yes?: boolean;
}

export interface ConfigProfileLayerSnapshotDto {
  set: Record<string, unknown>;
}

export interface ConfigProfilePluginSnapshotDto {
  binding: { kind: 'source'; sourceIdentity: string };
  common?: ConfigProfileLayerSnapshotDto;
  platforms?: Partial<Record<PlatformTarget, ConfigProfileLayerSnapshotDto>>;
}

export interface ConfigProfileDocumentDto {
  schemaVersion: 2;
  id: string;
  name: string;
  description?: string;
  plugins: Record<string, ConfigProfilePluginSnapshotDto>;
}

export type ConfigProfileIssueSeverity = 'obsolete' | 'blocking' | 'inactive';

export type ConfigProfileIssueKind =
  | 'unknownField'
  | 'pluginNotConfigurable'
  | 'platformOnlyInCommon'
  | 'unknownLayer'
  | 'layerDisabled'
  | 'invalidValue'
  | 'invalidReference'
  | 'pluginUnavailable'
  | 'sensitiveField'
  | 'sourceMissing'
  | 'sourceIdentityMismatch';

export interface ConfigProfileIssueItem {
  kind: ConfigProfileIssueKind;
  severity: ConfigProfileIssueSeverity;
  prunable: boolean;
  pluginId: string;
  sourceId?: string;
  layer?: ConfigProfileLayer;
  fieldKey?: string;
  reasonCode?:
    | 'type'
    | 'choice'
    | 'const'
    | 'range'
    | 'format'
    | 'constraint'
    | 'required'
    | 'valueRef'
    | 'platformOnlyProperty';
}

export interface ConfigProfileIssueDto {
  type: 'missing-required' | 'invalid-config';
  code?: string;
  key: string;
  source?: 'default' | 'common' | 'platform' | 'missing';
  message: string;
}

export interface ConfigProfileUnsetEffectiveProjectionDto {
  validity: 'valid' | 'invalid' | 'missing';
  sourceLayer: 'common' | 'default' | 'missing';
  value?: unknown;
  issues?: ConfigProfileIssueDto[];
}

export interface ConfigProfileFieldDiffDto {
  pluginId: string;
  layer: ConfigProfileLayer;
  fieldKey: string;
  kind: 'add' | 'change' | 'unset' | 'unchanged';
  currentValue?: unknown;
  targetValue?: unknown;
  effectiveAfterUnset?: ConfigProfileUnsetEffectiveProjectionDto;
}

export type ConfigProfileStatus = 'matched' | 'drifted' | 'invalid';

export interface ConfigProfileSummaryDto {
  id: string;
  name: string;
  description?: string;
  status: ConfigProfileStatus;
  active: boolean;
  isDefault: boolean;
  isImplicitDefault?: boolean;
  pluginCount: number;
  changedFieldCount: number;
  obsoleteCount: number;
  blockingIssueCount: number;
  inactiveLayerCount: number;
  prunableIssueCount: number;
  canEdit: boolean;
  canRebuildFromCurrent?: boolean;
  safeRegularFile?: boolean;
  invalidCode?: string;
  invalidReason?: string;
}

export interface ConfigProfileListData {
  activeProfileId: string;
  profiles: ConfigProfileSummaryDto[];
}

export interface ConfigProfileShowData extends ConfigProfileSummaryDto {
  issues?: ConfigProfileIssueItem[];
  document?: ConfigProfileDocumentDto;
  diffs?: ConfigProfileFieldDiffDto[];
  redactedFields?: Array<{ pluginId: string; layer: ConfigProfileLayer; fieldKey: string }>;
}

export interface ConfigProfileSaveData {
  document?: ConfigProfileDocumentDto;
  excludedSensitiveFields?: Array<{ pluginId: string; layer: ConfigProfileLayer; fieldKey: string }>;
  confirmation?: Confirmation | null;
}

export interface ConfigProfileDiffData {
  targetId: string;
  from: string;
  isActiveTarget: boolean;
  diffs: ConfigProfileFieldDiffDto[];
}

export interface ConfigProfileCopyData {
  sourceId: string;
  document: ConfigProfileDocumentDto;
  confirmation: Confirmation | null;
}

export interface ConfigProfileUpdateData extends ConfigProfileApplyData, Partial<ConfigProfileDiffData> {
  document?: ConfigProfileDocumentDto;
}

export interface ConfigProfilePruneData extends ConfigProfileApplyData {
  targetId?: string;
  isActiveTarget?: boolean;
  document?: ConfigProfileDocumentDto;
  diffs?: ConfigProfileFieldDiffDto[];
  removedIssues?: ConfigProfileIssueItem[];
  preservedInactiveLayers?: Array<{ pluginId: string; layer: PlatformTarget }>;
  remainingBlockingIssues?: ConfigProfileIssueItem[];
}

export interface ConfigProfileEditData extends ConfigProfileApplyData {
  document?: ConfigProfileDocumentDto;
  created?: boolean;
  isActiveTarget?: boolean;
  diffs?: ConfigProfileFieldDiffDto[];
}

export interface ConfigProfileDeleteData {
  id?: string;
  deleted?: boolean;
  confirmation?: Confirmation | null;
}

export interface ConfigProfilePreviewTargetDto {
  pluginId: string;
  target: PlatformTarget;
  scope: 'user' | 'project';
  action: 'refresh' | 'upgrade' | 'no-op' | 'blocked';
  blockerCodes: string[];
}

export interface ConfigProfilePreviewCommandPackageDto {
  packageId: string;
  selector: string;
  pluginId: string;
  hasPluginIntent: boolean;
  platforms: PlatformTarget[];
  includeCommon: boolean;
  action: 'update' | 'upgrade' | 'no-op' | 'blocked';
  blockerCodes: string[];
}

export interface ConfigProfileUpgradeBlockerDto {
  syncRootPluginIds?: string[];
  kind: 'plugin' | 'commandPackage';
  id: string;
  code: 'nativeToolSyncRequired' | 'configApplyVersionMismatch' | 'sourceContentMismatch';
  installedVersion?: string;
  activeVersion?: string;
}

export interface ConfigProfileApplyData {
  dryRun?: boolean;
  operationId?: string;
  profileId?: string;
  mode?: 'apply' | 'save-only' | 'apply-only';
  configWrite?: 'notStarted' | 'succeeded' | 'partial' | 'failed';
  configWriteDetails?: {
    writtenPlugins: string[];
    unchangedPlugins: string[];
    unattemptedPlugins: string[];
    failedPlugins: Array<{ pluginId: string; code: string; message: string }>;
  };
  previewTargets?: ConfigProfilePreviewTargetDto[];
  previewCommandPackages?: ConfigProfilePreviewCommandPackageDto[];
  apply?: {
    schemaVersion: 3;
    state: 'succeeded' | 'partial' | 'skipped' | 'unavailable';
    nodeResults: LifecycleNodeResult[];
    rootResults: RootTargetStatus[];
    commandResults?: Array<{
      packageId: string;
      selector: string;
      action: string;
      state: string;
      blockerCodes?: string[];
    }>;
    skipReason?: string;
  };
  upgradeBlockers?: ConfigProfileUpgradeBlockerDto[];
  confirmation?: Confirmation | null;
}

export type CliUpdateChannel = 'auto' | 'latest' | 'beta';

export type CliInstallMethod =
  | {
      kind: 'npm-global' | 'pnpm-global' | 'yarn-global' | 'bun-global';
      upgradable: true;
      packageRoot: string;
      globalRoot: string;
      displayCommand: string;
    }
  | {
      kind: 'dev-workspace';
      upgradable: false;
      packageRoot: string;
      reason: 'workspaceCheckout';
      displayCommand: null;
    }
  | {
      kind: 'ephemeral';
      upgradable: false;
      packageRoot: string;
      reason: 'npxOrDlxCache';
      displayCommand: string;
    }
  | {
      kind: 'unsupported';
      upgradable: false;
      packageRoot: string;
      reason: 'unknownInstaller' | 'notWritable' | 'packageManagerMissing' | 'prefixMismatch';
      displayCommand: string;
    };

export type CliRestartFailureCode = 'entryUnavailable' | 'startFailed' | 'startTimeout' | 'versionMismatch';

export type UiCliRestartCapability =
  | { supported: true }
  | { supported: false; reason: 'fixedPort' | 'unsupportedInstall' };

export type UiCliUpgradeState =
  | { kind: 'none' }
  | { kind: 'restart-required'; runningVersion: string; installedVersion: string; restartCapability: UiCliRestartCapability }
  | { kind: 'restart-failed'; runningVersion: string; installedVersion: string; reasonCode: CliRestartFailureCode }
  | { kind: 'uncertain'; runningVersion: string; targetVersion: string };

export interface CliRestartResponse {
  url: string;
  version: string;
}

export interface CliUpdatePreferencesRequest {
  autoUpdate: boolean;
}

export type CliUpdatePreferencesData =
  | (CliUpdatePreferencesRequest & { schemaVersion: 1; confirmation: Confirmation })
  | { schemaVersion?: never; autoUpdate?: never; confirmation: null };

export interface CliUpdateExecuteRequest {
  channel?: CliUpdateChannel;
  trigger?: 'manual' | 'auto';
}

export interface CliUpdateCheckData {
  schemaVersion: 1;
  currentVersion: string;
  effectiveChannel: 'latest' | 'beta';
  requestedChannel: CliUpdateChannel;
  latestVersion: string | null;
  availableTags: { latest?: string; beta?: string };
  updateAvailable: boolean;
  installMethod: CliInstallMethod;
  preferences: CliUpdatePreferencesRequest;
  checkedAt: string | null;
  fromCache: boolean;
  cacheMiss?: boolean;
  /** 由 aw ui 服务端在透传时结合 cliUpgradeState 与启动版本统一注入（installed !== running 即需重启） */
  runningServerVersion?: string;
  restartRequired?: boolean;
  upgradeState?: UiCliUpgradeState;
}

export interface CliUpdateApplyData {
  schemaVersion: 1;
  previousVersion: string;
  targetVersion: string | null;
  installedVersion: string | null;
  effectiveChannel: 'latest' | 'beta';
  upgraded: boolean;
  dryRun: boolean;
  installMethod: CliInstallMethod;
  restartRequired: boolean;
  upgradeState?: UiCliUpgradeState;
  confirmation: Confirmation | null;
}

export interface OperationProgressFrame {
  protocol: 'aw.progress.v1';
  event: 'progress';
  operationId: string;
  operationKind: 'lifecycle' | 'source' | 'config' | 'profile' | 'target' | 'command-package' | 'cli-update';
  stage: 'preflight' | 'source-sync' | 'config-write' | 'deliver' | 'cleanup' | 'install' | 'verify';
  pluginId?: string;
  target?: PlatformTarget;
  status: 'pending' | 'running' | 'verifying' | 'done' | 'failed' | 'blocked' | 'skipped';
  reasonCode?: string;
  current?: number;
  total?: number;
  detailKey?: string;
}

export type OperationStreamFrame<T extends object = Record<string, unknown>> =
  | OperationProgressFrame
  | { event: 'result'; receipt: CliReceipt<T & { operationId?: string }> }
  | { event: 'error'; code: string; status: number; message?: string };

export interface CommandPackageSyncData {
  dryRun?: boolean;
  packages?: unknown[];
  orphanedPackages?: unknown[];
  changes?: Array<{ kind: string; id: string; action: string }>;
  nativeToolChanges?: unknown[];
  packageReview?: unknown;
  recoveryActions?: string[];
  confirmation?: Confirmation | null;
}

export interface ConfigProfileSaveRequest extends ContextQuery {
  id: string;
  name: string;
  description?: string;
}

export interface ConfigProfileCopyRequest extends ContextQuery {
  newId: string;
  name: string;
  description?: string;
}

export type ConfigProfilePruneRequest = ConfigProfileApplyRequest;

export interface ConfigProfileUpdateRequest extends ConfigProfileApplyRequest {
  from: 'current' | { profileId: string };
}

export interface ConfigProfileEditRequest extends ContextQuery {
  document: ConfigProfileDocumentDto;
  create?: boolean;
  noApply?: boolean;
  yes?: boolean;
}

export interface ConfigProfileViewRequest extends ContextQuery {
  pluginId: string;
  platform?: PlatformTarget;
  draft?: ConfigProfileDocumentDto;
}

export interface ConfigSuggestionsRequest extends ContextQuery {
  fieldPath: string;
  platform?: PlatformTarget;
  deps?: Record<string, unknown>;
  timeoutMs?: number;
  refresh?: boolean;
}

export interface ConfigProfileSuggestionsRequest extends ConfigSuggestionsRequest {
  pluginId: string;
  draft?: ConfigProfileDocumentDto;
}

function suggestionRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function scalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
}

function setValue(value: unknown): boolean {
  return Array.isArray(value) ? value.every(scalar) : scalar(value);
}

function hasPresentation(item: unknown): item is Record<string, unknown> {
  return suggestionRecord(item) && typeof item.title === 'string' && item.title.trim().length > 0
    && (item.recommended === undefined || typeof item.recommended === 'boolean')
    && (item.description === undefined || typeof item.description === 'string')
    && (item.source === undefined || typeof item.source === 'string');
}

function validPatch(item: unknown, inherited?: boolean): boolean {
  if (!hasPresentation(item) || 'value' in item) return false;
  const { set = {}, unset = [], children } = item;
  if (!suggestionRecord(set) || !Object.values(set).every(setValue)
    || !Array.isArray(unset) || !unset.every(key => typeof key === 'string' && !Object.hasOwn(set, key))) return false;
  const hasChanges = Object.keys(set).length > 0 || unset.length > 0;
  if (children === undefined) return hasChanges || inherited === true;
  // Only a top-level group can have children. A child may inherit the whole parent patch.
  return inherited === undefined && suggestionRecord(children)
    && (children.title === undefined || typeof children.title === 'string')
    && Array.isArray(children.items) && children.items.length > 0
    && children.items.every(child => validPatch(child, hasChanges));
}

/** Validate the projected JSON before either the server or the browser reuses it. */
export function validSuggestions(data: unknown): boolean {
  if (!suggestionRecord(data) || !Array.isArray(data.items)) return false;
  const { kind, status, items } = data;
  if (kind !== 'scalar' && kind !== 'set' && kind !== 'object') return false;
  if (status !== 'ok') return (status === 'no-probe' || status === 'not-applicable') && !items.length;
  if (kind === 'object') return items.every(item => validPatch(item));
  return items.every(item => hasPresentation(item) && !('set' in item || 'unset' in item || 'children' in item)
    && (kind === 'scalar' ? scalar(item.value) : setValue(item.value)));
}

export interface ConfigProfileApplyRequest extends ContextQuery {
  noApply?: boolean;
  sync?: boolean;
  applyOnly?: boolean;
  yes?: boolean;
}
