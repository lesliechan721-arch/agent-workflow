import type { ComponentKind, PluginComponent, PlatformId, PlatformCapabilitiesV3, ResolvedInvocationPolicy, ExpectedComponentSet, ComponentGap, FeatureRequirement } from '@lesliechan721/aw-plugin-core/manifest';
import type { Diagnostic, ProductInstallation, DiscoveryResult, ReadContext } from './discovery.js';
import type { HostProjectTrustState } from './host-trust.js';
import type { VerifiedResourceClosure } from '../utils/component-resources.js';
export type { PlatformId, ComponentKind, ExpectedComponentSet, ComponentGap, ResolvedInvocationPolicy } from '@lesliechan721/aw-plugin-core/manifest';
export type { Diagnostic, ProductInstallation, HostEntry, DiscoveryResult, ReadContext, Availability } from './discovery.js';
export type { HostProjectTrustState } from './host-trust.js';
export type { VerifiedResourceClosure } from '../utils/component-resources.js';


export type ScopeRef = { kind: 'user' } | { kind: 'project'; projectRoot: string };

export interface PluginIdentity {
  sourceId: string;
  sourceIdentity: string;
  pluginId: string;
  version: string;
}


export interface DeploymentBinding {
  id: string;
  plugin: PluginIdentity;
  platform: PlatformId;
  scope: ScopeRef;
  route: InstallRoute;
  consumers: ProductInstallation[];
  physicalKey: string;
  activationKey: string;
  renderUnitIds: string[];
}
export interface RenderUnit {
  id: string;
  physicalKey: string;
  renderScope: ScopeRef;
  output: 'package' | 'supplement' | 'generic';
  kinds: ComponentKind[];
  consumers: ProductInstallation[];
}
export type InstallRoute =
  | 'codex-marketplace' | 'claude-marketplace'
  | 'antigravity-cli' | 'antigravity-directory' | 'opencode-directory'
  | 'pi-package' | 'copilot-marketplace'
  | 'grok-cli' | 'grok-directory' | 'generic-skills';

export interface PhysicalIdentity {
  sourceIdentity: string;
  pluginId: string;
  platform: PlatformId;
  route: InstallRoute;
  namespaceRoot: string;
  resourceKey: string;
}

export interface AgentPluginAdapter<P> {
  readonly platform: PlatformId;
  discover(ctx: ReadContext): Promise<DiscoveryResult>;
  resolve(ctx: ReadContext, request: ResolveRequest): Promise<Resolution>;
  inspect(ctx: ReadContext, binding: DeploymentBinding): Promise<DeploymentObservation>;
  capabilities(input: CapabilityInput): PlatformCapabilitiesV3;
  project(ctx: StageContext, input: ProjectionInput): Promise<ProjectionResult>;
  lifecycle: {
    prepare(input: LifecyclePrepareInput): PrepareResult<P>;
    execute(ctx: MutationContext, prepared: PreparedDeployment<P>): Promise<DeploymentReceipt>;
  };
}

export interface ResolveRequest {
  plugin: PluginIdentity;
  scope: ScopeRef;
  operation: LifecycleOperation;
  discovery: DiscoveryResult;
  recoveryCandidates: RecoveryCandidate[];
}
export interface Resolution {
  bindings: DeploymentBinding[];
  renderUnits: RenderUnit[];
  exclusions: Array<{ productId: string | null; reasonCode: string }>;
  diagnostics: Diagnostic[];
}
/** Identified products excluded from this operation; missing products are not requirements. */
export interface DeploymentExclusion {
  platform: PlatformId;
  pluginId: string;
  scope: ScopeRef;
  productId: string;
  product: ProductInstallation | null;
  reasonCode: string;
  execution: 'not-run';
  recoveryActions: string[];
}
export type LifecycleOperation = 'ensure' | 'reinstall' | 'remove' | 'cleanup';
export interface CapabilityInput {
  binding: DeploymentBinding;
  renderUnit: RenderUnit;
  profile: QualifiedPlatformProfile;
}

export interface ProjectionInput {
  /** A native Grok observation can withhold access even when the project has a saved trust entry. */
  grokScopeAuthorization?: DeploymentObservation['grokScopeAuthorization'];
  /** Planned Grok project trust grant in the same operation; permits deterministic permission preview. */
  grokPlannedProjectTrust?: boolean;
  binding: DeploymentBinding;
  renderUnit: RenderUnit;
  capabilities: PlatformCapabilitiesV3;
  components: PluginComponent[]; // 同一 binding、同一 renderScope 的完整已校验组件集合
  policy: ResolvedInvocationPolicy;
  resources: VerifiedResourceClosure;
}
export interface ProjectionResult {
  renderUnitId: string;
  bundle: { stagingRoot: string; contentDigest: string; piExtensionDigest?: string } | null;
  supplements: HostContribution[];
  components: Array<{ id: string; nativeName: string; relativeOutputs: string[] }>;
  diagnostics: Diagnostic[];
}
export interface HostContribution {
  id: string;
  componentIds: string[];
  kind: 'owned-file' | 'owned-directory' | 'config-entry';
  destination: string;
  contentDigest: string;
  stagingPath: string;
  mergeKey?: string;
}
export interface LifecyclePrepareInput {
  operation: LifecycleOperation;
  binding: DeploymentBinding;
  observation: DeploymentObservation;
  projections: ProjectionResult[];
  expected: ExpectedComponentSet;
  evidence: PreparationEvidence;
}
export type PrepareResult<P> =
  | { status: 'ready'; prepared: PreparedDeployment<P> }
  | { status: 'blocked'; diagnostics: Diagnostic[] };
export interface PreparedDeployment<P> {
  readonly plan: FrozenDeploymentPlan;
  readonly driverState: P;
}
export interface FrozenDeploymentPlan {
  binding: DeploymentBinding;
  operation: LifecycleOperation;
  expected: ExpectedComponentSet;
  projections: ProjectionResult[];
  effects: PlannedEffect[];
  evidence: PreparationEvidence;
}
export interface PlannedEffect {
  id: string;
  kind: 'trust-project' | 'publish-package' | 'register' | 'refresh' | 'activate' |
    'deactivate' | 'unregister' | 'write-supplement' | 'remove-owned' | 'remove-marketplace-entry';
  /** Exact Claude uninstall scope for a confirmed retirement. */
  nativeScope?: 'user' | 'local';
  physicalKey: string;
  activationKey?: string;
  componentIds: string[];
  destination: string;
  destructive: boolean;
}

export type Presence = 'present' | 'absent' | 'unknown' | 'not-applicable';
export type Activation = 'enabled' | 'disabled' | 'blocked' | 'unknown' | 'not-applicable';
/** Local configuration evidence supplements native observations; it never overrides them. */
export interface DeploymentConfigurationObservation {
  scope: ScopeRef['kind'];
  activation: 'enabled' | 'disabled' | 'absent' | 'unknown';
  marketplace?: 'absent' | 'canonical' | 'foreign' | 'unknown';
  reasonCodes: string[];
}
export type ObservedIntegrity = 'intact' | 'corrupted' | 'unverifiable' | 'not-applicable';
export interface DeploymentObservation {
  /** Identity of the resolved path, independent of whether it contains an owned package. */
  physicalIdentity?: PhysicalIdentity;
  supplementIdentity?: PhysicalIdentity;
  /** Integrity of the installed bytes against their own publication evidence. */
  packageIntegrity?: ObservedIntegrity;
  packageOwnership?: DeploymentObservation['ownership'];
  packageSourceIdentity?: string;
  packageContentDigest?: string;
  packageInputDigest?: string;
  permissionsVerified?: boolean;
  /** Direct filesystem facts when a distinct consumer copy has independent failures. */
  packageComponents?: DeploymentObservation['components'];
  nativePackageIntegrity?: Exclude<ObservedIntegrity, 'not-applicable'>;
  supplements?: Array<{
    physicalKey: string;
    kind: 'agent' | 'instruction';
    scope: ScopeRef['kind'];
    presence: Exclude<Presence, 'not-applicable'>;
    ownership: DeploymentObservation['ownership'];
    integrity: ObservedIntegrity;
  }>;
  /** Additional, operation-local evidence for confirmed shared native retirement. */
  retirement?: {
    marketplaceProof: { manifestPath: string; fingerprint: string; entryPresent: boolean } | null;
    configurationFingerprint?: string;
    userActivation?: DeploymentConfigurationObservation['activation'];
    userMarketplace?: DeploymentConfigurationObservation['marketplace'];
    claudeKnownMarketplace?: DeploymentConfigurationObservation['marketplace'];
    claudeRegistrations?: { local: boolean; user: boolean; managed: boolean; unsupported: boolean };
  };
  /** Source observations from the marketplace inventory and the selected Copilot plugin row. */
  copilotRegistration?: {
    marketplace: NonNullable<DeploymentConfigurationObservation['marketplace']>;
    source: 'canonical' | 'foreign' | 'unknown';
  };
  /** Historical Project copy at the previous Antigravity namespaced path. */
  antigravityLegacyProjectPackage?: {
    path: string;
    physicalKey?: string;
    state: 'owned' | 'unconfirmed';
    integrity?: ObservedIntegrity;
    installedVersion?: string;
    installedComponents?: DeploymentObservation['components'];
  };
  /** Version read from the verified owned package descriptor; absence means unknown. */
  packageVersion?: string;
  installedSourceContentDigest?: string;
  /** Observed native installation bytes; absence does not confirm the installed content. */
  nativePackageContentDigest?: string;
  physicalKey: string;
  package: Presence;
  /** The client-managed copy, for routes that verify a distinct consumption location. */
  nativePackage?: Presence;
  registration: Presence;
  /** Independent registration in the requested scope, only when the native API reports it. */
  scopeRegistration?: Presence;
  /** Independent Project activation when an explicit Codex activation is expected. */
  scopeActivation?: Activation;
  ownership: 'aw' | 'foreign' | 'shared' | 'unknown' | 'absent';
  configuration?: DeploymentConfigurationObservation;
  hostProjectTrust?: HostProjectTrustState;
  /** Grok inspect.projectTrusted for this binding's selected product and scope. */
  grokScopeAuthorization?: 'granted' | 'denied' | 'unknown';
  consumers: Array<{
    productId: string;
    activationKey: string;
    activation: Activation;
    load: 'observed' | 'not-observed' | 'unknown' | 'not-applicable';
  }>;
  /** Exact component and reader facts, when the operation already obtained native policy evidence. */
  skillInvocationPolicies?: Array<{ componentId: string; productId: string; features: FeatureRequirement[] }>;
  components: Array<{ id: string; presence: Presence; reasonCodes: string[]; conflictPath?: string }>;
  nativeIdentity: NativeIdentity | null;
  prerequisites: RuntimePrerequisites;
  diagnostics: Diagnostic[];
}
export interface GrokOrderEntry {
  sourceRoot: string | null;
  key: string;
}
/** Operation-local facts for rechecking confirmed Grok writes within one host scope. */
interface GrokScopeEvidence {
  scopeDigest: string;
  projectTrusted?: unknown;
  permissionConfigs: Array<{ path: string; digest: string | null }>;
  permissionInventoryDigest: string;
  /** Exact, exclusive User registration (installed copy and source) for the Project target's name. */
  userRegistrationDigest?: string;
  sourceDigests: string[];
  listOrder: GrokOrderEntry[];
  hookOrder: GrokOrderEntry[];
  resourceOrder: GrokOrderEntry[][];
  instructions: Array<{ rulePath: string | null; digest: string }>;
}
export interface RuntimePrerequisites {
  agentConsumers: {
    observation: 'complete' | 'unknown';
    candidates: AgentConsumerObservation[];
    configurationEvidence?: string;
    reasonCodes: string[];
  };
  nativeSources?: {
    observation: 'complete' | 'unknown';
    configurationEvidence: string;
    sources: Array<{ name: string; version: string | null; path: string; scope: string;
      origin: 'native' | 'compatibility' | 'unknown'; enabled: boolean | null; effectiveComponents: string[] }>;
    overlaps: string[];
    grokScopeEvidence?: GrokScopeEvidence;
  };
}
export interface AgentConsumerObservation {
  productId: string;
  id: string;
  version: string | null;
  scope: ScopeRef;
  enabled: 'yes' | 'no' | 'unknown';
  trust: 'trusted' | 'required' | 'blocked' | 'unknown';
  packageAccess: 'allowed' | 'denied' | 'unknown';
  settings: {
    promptMode: 'host-default' | 'append' | 'replace' | 'unknown';
    loadExtensions: 'yes' | 'no' | 'host-default' | 'unknown';
  };
  configurationEvidence: string;
  reasonCodes: string[];
}
export interface NativeIdentity {
  route: InstallRoute;
  packageId: string;
  registrationId?: string;
  sourceLocation: string;
}
export interface DeploymentReceipt {
  bindingId: string;
  effects: Array<{
    id: string;
    status: 'applied' | 'unchanged' | 'blocked' | 'failed' | 'unknown' | 'skipped';
    mutation: 'none' | 'confirmed' | 'possible';
    diagnostics: Diagnostic[];
  }>;
  after: DeploymentObservation;
  unmet: ComponentGap[];
  reload: 'none' | 'new-session' | 'host-restart' | 'unknown';
  diagnostics: Diagnostic[];
}

export interface StageContext extends ReadContext {
  stagingRoot: string;
}
export interface RecoveryCandidate {
  binding: DeploymentBinding;
  physicalIdentity: PhysicalIdentity;
  nativeIdentity: NativeIdentity | null;
  evidence: 'verified' | 'unknown';
}
export interface QualifiedPlatformProfile {
  id: string;
  platform: PlatformId;
  /** Deterministic standard writer mappings and interface limits. */
  kinds: PlatformCapabilitiesV3['kinds'];
  features: PlatformCapabilitiesV3['features'];
}

export interface DeploymentLayoutEvidence {
  packageRoot: string;
  activationPath: string;
  supplementRoot: string | null;
  marketplaceRoot: string | null;
  marketplaceName: string | null;
}
export interface PreparationEvidence {
  confirmedCatalogRetirement?: true;
  nativeRetirement?: DeploymentObservation['retirement'];
  permissionOwnershipWarning?: Diagnostic;
  permissionBatch?: import('./permission-ownership.js').ReviewedPermissionBatch;
  fingerprint: string;
  managedCommandReview?: import('../utils/managed-command-review.js').ManagedCommandReviewEvidence;
  marketplace?: { files: Array<{ relativePath: string; contentBase64: string; contentDigest: string }>; fingerprint: string };
  layout: DeploymentLayoutEvidence;
  renderUnits?: RenderUnit[];
  ownership: Array<{
    component: import('../utils/ownership.js').OwnedComponent;
    state: 'present' | 'partial' | 'absent' | 'foreign' | 'error';
    contentDigest?: string;
    physicalKey?: string;
  }>;
  sharedReferences: 'none' | 'present' | 'unknown';
  retainPackage?: boolean;
  nativeIdentity: NativeIdentity | null;
  contentMatches: boolean;
  userActivationEnabled?: boolean | 'unknown';
}
export interface MutationOutcome {
  diagnostics?: Diagnostic[];
  mutation: 'none' | 'confirmed' | 'possible';
  changed: boolean;
  /** Exact Pi 1.5 Project remove acknowledgment, valid only for this action. */
  unregisterConfirmed?: true;
}
export type DeploymentEvidenceChangeReason = 'deploymentInputsChanged' | 'clientDiscoveryChanged'
  | 'deploymentObservationChanged' | 'deploymentReferencesChanged' | 'deploymentPathsChanged'
  | 'marketplaceChanged' | 'deploymentEvidenceReadFailed';
export interface MutationContext extends ReadContext {
  stopAfterFailedDeactivation?: boolean;
  /** Notify the current observation owner before reading back a changed or uncertain host. */
  onMutation?: (scope: 'all' | 'inspect') => void;
  /** Record a confirmed host config file transition produced during native lifecycle execution. */
  onHostConfigWrite?: (write: {
    readonly platform: 'codex' | 'grok';
    readonly filePath: string;
    readonly previousRawText: string | null;
    readonly currentRawText: string;
    readonly previousSidecarRaw?: string | null;
    readonly currentSidecarRaw?: string | null;
  }) => void | Promise<void>;
  /** Operation-local receipts for native actions on a shared registration. */
  nativeEffects?: Map<string, Promise<MutationOutcome>>;
  services: {
    verifyEvidence(plan: FrozenDeploymentPlan): Promise<boolean | DeploymentEvidenceChangeReason>;
    trustProject(binding: DeploymentBinding): Promise<MutationOutcome>;
    publishPackage(binding: DeploymentBinding, bundle: NonNullable<ProjectionResult['bundle']>, destination: string,
      component: import('../utils/ownership.js').OwnedComponent): Promise<MutationOutcome>;
    writeContribution(binding: DeploymentBinding, contribution: HostContribution,
      component: import('../utils/ownership.js').OwnedComponent): Promise<MutationOutcome>;
    removeOwned(binding: DeploymentBinding, component: import('../utils/ownership.js').OwnedComponent): Promise<MutationOutcome>;
    setActivation(binding: DeploymentBinding, identity: NativeIdentity, enabled: boolean): Promise<MutationOutcome>;
    registerMarketplace(binding: DeploymentBinding, identity: NativeIdentity): Promise<MutationOutcome>;
  };
  inspect?: (binding: DeploymentBinding) => Promise<DeploymentObservation>;
}
