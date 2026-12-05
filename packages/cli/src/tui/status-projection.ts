import type { CatalogSource, PlatformName, PlatformTarget, PluginConfigSchemaField, Scope } from '../types.js';
import type { CodexExtensionKind } from '../utils/codex-surface-analysis.js';
import type { ArtifactCollisionEvidence } from '../utils/ownership.js';
import type { SystemCodexInspection } from '../utils/codex-manager.js';

/** Shared TUI projection types and helpers; live observations come from RecoveryStatus. */
export interface StatusV8CatalogSource {
  id: string;
  identity: string;
  type: CatalogSource['type'];
  primary: boolean;
  requestedRef: string;
  resolvedCommit?: string;
  catalogVersion?: string;
  channel?: string;
  freshness?: 'active';
  error?: string;
  errorCode?: string;
}

interface StatusTargetIdentity {
  pluginName: string;
  sourceId: string;
  sourceIdentity: string;
  pluginId: string;
  version?: string;
  platform: PlatformName;
  cwd: string;
}

export interface StatusV8Placement {
  scope: Scope;
  state: StatusV8State;
  components: StatusV8Component[];
  reasons: StatusV8Reason[];
  recoveryActions: StatusV8RecoveryAction[];
}

export interface StatusV8ClaudeTarget extends StatusTargetIdentity, StatusV8Placement {
  platform: 'claude';
}

export interface StatusV8CodexTarget extends StatusTargetIdentity {
  platform: 'codex';
  state: StatusV8State;
  components: StatusV8Component[];
  reasons: StatusV8Reason[];
  recoveryActions: StatusV8RecoveryAction[];
  placements: StatusV8Placement[];
}

export type StatusV8Target = StatusV8ClaudeTarget | StatusV8CodexTarget;

export interface StatusScopedTarget extends StatusV8Placement {
  pluginName: string;
  sourceId: string;
  sourceIdentity: string;
  pluginId: string;
  version?: string;
  platform: PlatformName;
  cwd: string;
  sharedComponents?: StatusV8Component[];
  sharedReasons?: StatusV8Reason[];
}

export function statusTargetPlacements(target: StatusV8Target): StatusScopedTarget[] {
  if (target.platform === 'claude') return [target];
  return target.placements.map((placement) => ({
    pluginName: target.pluginName,
    sourceId: target.sourceId,
    sourceIdentity: target.sourceIdentity,
    pluginId: target.pluginId,
    ...(target.version ? { version: target.version } : {}),
    platform: target.platform,
    cwd: target.cwd,
    ...placement,
    sharedComponents: target.components.filter((component) =>
      component.kind !== 'systemConsumer' || component.key === `codex:${placement.scope}`),
    sharedReasons: target.reasons.filter((reason) =>
      reason.code.startsWith('codexSharedNative') || reason.code === 'staleCacheObserved'
      || reason.code === 'codexCandidateExcluded'),
  }));
}

export function flattenStatusTargets(targets: readonly StatusV8Target[]): StatusScopedTarget[] {
  return targets.flatMap(statusTargetPlacements);
}

/** Existing output evidence is required before config apply can refresh a target. */
export function statusTargetHasLiveConfigConsumer(target: StatusScopedTarget): boolean {
  return target.components.some((component) =>
    component.kind === 'ownership'
    && component.key !== 'native'
    && component.key !== target.pluginName
    && !component.key.startsWith('activation-') && !component.key.startsWith('marketplace-')
    && ['present', 'partial'].includes(component.state))
    || (target.platform === 'claude' && target.components.some((component) => component.kind === 'activation'
      && component.key === target.scope && component.state === 'enabled'))
    || (target.sharedComponents?.some((component) =>
      component.kind === 'sharedNative' && ['usable', 'replaceable'].includes(component.state)) === true
      && target.components.some((component) => component.kind === 'activation'
        && component.key === target.scope && component.state === 'enabled'));
}

export type StatusV8State =
  | 'absent'
  | 'ready'
  | 'needsSync'
  | 'orphaned'
  | 'blocked';

export interface StatusV8RecoveryAction {
  command: 'sync' | 'cleanup' | 'reinstall' | 'uninstall' | 'manual';
  scope?: Scope;
  description: string;
}

export interface StatusV8Component {
  kind: 'intent' | 'ownership' | 'sharedNative' | 'activation' | 'extension' | 'dependency' | 'systemConsumer';
  key: string;
  state: string;
  metadata?: Record<string, string | number | boolean | string[]>;
}

export interface StatusV8Reason {
  code: string;
  message: string;
  severity: 'warning' | 'blocking';
  collision?: ArtifactCollisionEvidence;
  dependencyPluginId?: string;
  dependencyPlatform?: PlatformName;
  dependencyScope?: Scope;
  dependencyProject?: 'current' | null;
  rootIssueId?: string;
  rootIssueCode?: string;
}

type StatusOwnershipState = 'present' | 'absent' | 'partial' | 'error';

export interface StatusSharedNativeProjection {
  pluginId: string;
  state: 'missing' | 'usable' | 'replaceable' | 'blocked' | 'unobserved';
  reason?: 'outdated' | 'damaged' | 'renderDrift' | 'foreign' | 'unreadable';
  version?: string;
  desiredVersion?: string;
  diagnostic?: string;
  staleCacheObserved?: boolean;
}

type StatusSystemCodexInspection = Exclude<SystemCodexInspection, { state: 'compatible' }>
  | Omit<Extract<SystemCodexInspection, { state: 'compatible' }>, 'manager'>;

export interface StatusActivationProjection {
  user?: boolean;
  project?: boolean;
  effective?: boolean;
  evidence: 'observed' | 'assumed' | 'unobserved';
  systemConsumer?: StatusSystemCodexInspection;
}

export interface StatusExtensionProjection {
  state: 'ready' | 'missing' | 'drifted' | 'conflict';
  kinds: CodexExtensionKind[];
}

export interface StatusIntentProjection {
  enabled: boolean;
  scopes: Scope[];
  relation: 'root' | 'dependency' | 'managed' | 'none';
}

type StatusComponentOwner = Pick<StatusV8Target | StatusV8Placement, 'components'> & {
  sharedComponents?: StatusV8Component[];
};

function statusComponent(target: StatusComponentOwner, kind: StatusV8Component['kind'], key?: string) {
  return [...target.components, ...(target.sharedComponents ?? [])].find((component) =>
    component.kind === kind && (key === undefined || component.key === key));
}

export function statusTargetIntent(target: StatusComponentOwner): StatusIntentProjection {
  const metadata = statusComponent(target, 'intent', 'desired')?.metadata;
  return {
    enabled: metadata?.enabled === true,
    scopes: Array.isArray(metadata?.scopes)
      ? metadata.scopes.filter((scope): scope is Scope => scope === 'user' || scope === 'project')
      : [],
    relation: metadata?.relation === 'root'
      || metadata?.relation === 'dependency'
      || metadata?.relation === 'managed'
      ? metadata.relation
      : 'none',
  };
}

export function statusTargetOwnershipState(target: StatusComponentOwner): StatusOwnershipState {
  const components = target.components.filter((component) => component.kind === 'ownership');
  if (components.some((component) => component.state === 'error')) return 'error';
  if (components.some((component) => component.state === 'partial')) return 'partial';
  if (components.some((component) => component.state === 'present')) return 'present';
  return 'absent';
}

export function statusTargetSharedNative(
  target: StatusComponentOwner,
): StatusSharedNativeProjection | undefined {
  const component = statusComponent(target, 'sharedNative');
  if (!component || (component.state !== 'missing'
    && component.state !== 'usable'
    && component.state !== 'replaceable'
    && component.state !== 'blocked'
    && component.state !== 'unobserved')) return undefined;
  const reason = component.metadata?.reason;
  return {
    pluginId: component.key,
    state: component.state,
    ...(reason === 'outdated' || reason === 'damaged' || reason === 'renderDrift'
      || reason === 'foreign' || reason === 'unreadable'
      ? { reason }
      : {}),
    ...(typeof component.metadata?.version === 'string'
      ? { version: component.metadata.version }
      : {}),
    ...(typeof component.metadata?.desiredVersion === 'string'
      ? { desiredVersion: component.metadata.desiredVersion }
      : {}),
    ...(typeof component.metadata?.diagnostic === 'string'
      ? { diagnostic: component.metadata.diagnostic }
      : {}),
    ...(component.metadata?.staleCacheObserved === true ? { staleCacheObserved: true } : {}),
  };
}

export function statusTargetActivation(
  target: StatusComponentOwner,
): StatusActivationProjection | undefined {
  const user = statusComponent(target, 'activation', 'user');
  const project = statusComponent(target, 'activation', 'project');
  const consumer = statusComponent(target, 'systemConsumer');
  if (!user && !project && !consumer) return undefined;
  const activation = user ?? project ?? consumer;
  const evidence = activation?.metadata?.evidence;
  const requiredMinVersion = consumer?.metadata?.requiredMinVersion;
  let systemConsumer: StatusSystemCodexInspection | undefined;
  if (consumer && typeof requiredMinVersion === 'string') {
    const detectedVersion = consumer.metadata?.detectedVersion;
    const code = consumer.metadata?.code;
    const diagnostic = consumer.metadata?.diagnostic;
    systemConsumer = consumer.state === 'missing' || consumer.state === 'unobserved'
      ? { state: consumer.state, requiredMinVersion }
      : consumer.state === 'compatible' && typeof detectedVersion === 'string'
        ? { state: 'compatible', detectedVersion, requiredMinVersion }
        : consumer.state === 'incompatible'
          && code === 'codexSystemCliUnsupported'
          && typeof detectedVersion === 'string'
          && typeof diagnostic === 'string'
          ? { state: 'incompatible', code, detectedVersion, diagnostic, requiredMinVersion }
          : consumer.state === 'unresolved'
            && code === 'codexSystemCliUnsupported'
            && typeof diagnostic === 'string'
            ? { state: 'unresolved', code, diagnostic, requiredMinVersion }
            : undefined;
    const diagnostics = consumer.metadata?.diagnostics;
    if (systemConsumer && Array.isArray(diagnostics) && diagnostics.length > 0) {
      systemConsumer = { ...systemConsumer, diagnostics: diagnostics.filter((value): value is string => typeof value === 'string') };
    }
  }
  return {
    ...(user ? { user: user.state === 'enabled' } : {}),
    ...(project ? { project: project.state === 'enabled' } : {}),
    ...(typeof activation?.metadata?.effective === 'boolean'
      ? { effective: activation.metadata.effective }
      : {}),
    evidence: evidence === 'observed' || evidence === 'unobserved' ? evidence : 'assumed',
    ...(systemConsumer ? { systemConsumer } : {}),
  };
}

export function statusTargetExtensions(
  target: StatusComponentOwner,
): StatusExtensionProjection | undefined {
  const component = statusComponent(target, 'extension', 'aw');
  if (!component || (component.state !== 'ready'
    && component.state !== 'missing'
    && component.state !== 'drifted'
    && component.state !== 'conflict')) return undefined;
  const kinds = Array.isArray(component.metadata?.kinds)
    ? component.metadata.kinds.filter((kind): kind is CodexExtensionKind =>
        kind === 'skill'
        || kind === 'instruction'
        || kind === 'permission'
        || kind === 'agent'
        || kind === 'config')
    : [];
  return { state: component.state, kinds };
}

export interface StatusV8Payload {
  schemaVersion: 8;
  catalog: {
    primarySourceId: string;
    configDigest: string;
    compositeDigest: string;
    generationSetDigest?: string;
    sources: StatusV8CatalogSource[];
  };
  filters: {
    plugins: string[];
    platform: PlatformName | 'both';
    scope?: Scope;
    cwd: string;
  };
  targets: StatusV8Target[];
  configIssues?: Array<NonNullable<StatusV8PluginSummary['configIssues']>[number] & {
    pluginId: string;
    pluginName: string;
  }>;
  errors: Array<{ code: string; message: string }>;
}

export type TargetRevisionState =
  | { state: 'current'; availableVersion: string; installedVersion?: string }
  | { state: 'upgradeAvailable'; availableVersion: string; installedVersion?: string }
  | { state: 'unknown'; availableVersion?: string; installedVersion?: string };

export interface StatusTargetRevision {
  pluginId: string;
  platform: PlatformName;
  scope: Scope;
  revision: TargetRevisionState;
}

export interface StatusV8PluginSummary {
  kind?: 'host' | 'command';
  commandRoutes?: { name: string; contracts: string[] }[];
  /** Source index metadata can survive an unreadable individual plugin definition. */
  definitionUnavailable?: boolean;
  pluginName: string;
  pluginId: string;
  displayName?: string;
  description: string;
  version?: string;
  supportedTargets?: Partial<Record<PlatformName, Scope[]>>;
  platforms?: PlatformTarget[];
  configFieldCount?: number;
  configSchema?: Record<string, PluginConfigSchemaField>;
  configIssues?: Array<{
    scope: Scope;
    platform?: PlatformTarget;
    type: 'missing-required' | 'invalid-config' | 'sharedCompositeContainsLocalPath' | 'configLayerUnsupported';
    key: string;
    title: string;
    source: 'default' | 'common' | 'platform' | 'user' | 'project' | 'missing';
  }>;
  configDiagnostic?: { scope: Scope; code: 'configReadFailed'; message: string };
  dependencyDirectCount?: number;
  dependencyTotalCount?: number;
  dependencyIssueCount?: number;
  missingCapabilities?: string[];
}

export interface LiveConsoleItem {
  pluginName: string;
  version?: string;
  pluginSummary?: Omit<StatusV8PluginSummary, 'pluginName' | 'pluginId'>;
  targets: StatusScopedTarget[];
}
