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
    capabilities: readonly string[];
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

export interface Diagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  subject?: DiagnosticSubject;
  detail?: {
    reasonCode: string;
    path?: string;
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

export interface TargetAvailabilityEntry {
  id: PlatformTarget;
  platform?: PlatformTarget;
  displayName?: string;
  selected: boolean;
  availability: TargetAvailabilityState;
  recovery?: string[];
  installations?: Array<{
    id?: string;
    product?: string;
    version?: string | null;
    availability?: TargetAvailabilityState;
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

export type RootSatisfactionState = 'satisfied' | 'pending' | 'not-applicable' | 'unknown';

export interface RootTargetStatus {
  readonly pluginId: string;
  readonly requirementScope: 'user' | 'project';
  readonly target: PlatformTarget | null;
  readonly requirementState?: 'required' | 'excluded' | 'unsupported' | 'unresolved';
  readonly summary: RootSummaryState;
  readonly satisfaction?: RootSatisfactionState;
  readonly blockerCodes: readonly string[];
  readonly own?: {
    expectedVersion?: string;
    physicalScope?: 'user' | 'project';
    deployments?: ReadonlyArray<{ installedVersion?: string }>;
  } | null;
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
  commands: string[];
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

export interface LifecycleData {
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

export interface ConfigProfileLayerPatchDto {
  set?: Record<string, unknown>;
  unset?: string[];
}

export interface ConfigProfilePluginEntryDto {
  binding: { kind: 'source'; sourceIdentity: string };
  common?: ConfigProfileLayerPatchDto;
  platforms?: Partial<Record<PlatformTarget, ConfigProfileLayerPatchDto>>;
}

export interface ConfigProfileDocumentDto {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  plugins: Record<string, ConfigProfilePluginEntryDto>;
}

export interface ConfigProfileCaptureSpecDto {
  id: string;
  name: string;
  description?: string;
  overwrite?: boolean;
  selections: Array<{
    pluginId: string;
    layers: Array<{
      layer: ConfigProfileLayer;
      includeFields?: string[];
      excludeFields?: string[];
    }>;
  }>;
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
  invalidCode?: string;
  diffCount: number;
  code?: string;
  message?: string;
}

export interface ConfigProfileListData {
  profiles?: ConfigProfileSummaryDto[];
}

export interface ConfigProfileShowData extends ConfigProfileSummaryDto {
  document?: ConfigProfileDocumentDto;
  diffs?: ConfigProfileFieldDiffDto[];
  redactedFields?: Array<{ pluginId: string; layer: ConfigProfileLayer; fieldKey: string }>;
}

export interface ConfigProfileSaveData {
  document?: ConfigProfileDocumentDto;
  excludedSensitiveFields?: Array<{ pluginId: string; layer: ConfigProfileLayer; fieldKey: string }>;
  confirmation?: Confirmation | null;
}

export interface ConfigProfileEditData {
  document?: ConfigProfileDocumentDto;
  created?: boolean;
  dryRun?: boolean;
  confirmation?: Confirmation | null;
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

export type ConfigProfileApplyProgressEventDto =
  | {
    event: 'progress';
    protocol: 'aw.progress.v1';
    operationId: string;
    stage: 'preflight' | 'writing';
    state: 'running' | 'completed' | 'failed';
  }
  | {
    event: 'progress';
    protocol: 'aw.progress.v1';
    operationId: string;
    stage: 'target';
    target: PlatformTarget;
    state: 'pending' | 'running' | 'completed' | 'failed' | 'blocked';
    message?: string;
  };

export type ConfigProfileApplyStreamFrame =
  | ConfigProfileApplyProgressEventDto
  | { event: 'result'; receipt: CliReceipt<ConfigProfileApplyData> }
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
  spec?: ConfigProfileCaptureSpecDto;
  id?: string;
  name?: string;
  description?: string;
  overwrite?: boolean;
  reuseExistingScope?: boolean;
}

export interface ConfigProfileEditRequest extends ContextQuery {
  document: ConfigProfileDocumentDto;
  create?: boolean;
}

export interface ConfigProfileViewRequest extends ContextQuery {
  pluginId: string;
  platform?: PlatformTarget;
  draft?: ConfigProfileDocumentDto;
}

export interface ConfigProfileSuggestionsRequest extends ContextQuery {
  pluginId: string;
  fieldPath: string;
  platform?: PlatformTarget;
  deps?: Record<string, unknown>;
  timeoutMs?: number;
  draft?: ConfigProfileDocumentDto;
}

export interface ConfigProfileApplyRequest extends ContextQuery {
  noApply?: boolean;
  sync?: boolean;
  applyOnly?: boolean;
  yes?: boolean;
}
