import { listCommandPluginPackages, observeCommandPlugin, type CommandPluginObservation } from './command-plugins.js';
import path from 'node:path';
import { hasDeclaredFragments, isPlatformTarget, NATIVE_PLATFORM_TARGETS, resolveInvocationPolicy, type ComponentUnmet, type PluginComponent } from '@lesliechan721/aw-plugin-core/manifest';
import type { PlatformName, Scope } from '../types.js';
import { selectAgents, type AgentId } from '../intent/deployment-preferences.js';
import { createScopeContext, type ScopeContext } from '../intent/scope-context.js';
import { resolveIntentPath } from '../intent/intent-store.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { inspectInstalledPortableFootprint, inspectPortableExtraInstalled, inspectPortableRecovery, inspectStaticPortableCopy, portablePreparationDiagnostic, type PortableExtraObservation, type PortableTarget } from '../portable/recovery.js';
import { PortableObservationReads } from '../portable/writer.js';
import { readJointDemand, isInstalledSkillProvider, isSupplementOnlyProvider, hasReadyProviderSkills, projectCopyOwnership, type JointPlacement, type ProjectSkillProvider, type JointDemandSnapshot } from '../recovery/joint-demand.js';
import { readDemand, resolveDelivery, type DemandRoot, type DemandSnapshot } from '../recovery/demand.js';
import { retainedOutputDiagnostic, scopeNativeComponentGaps, uniqueRecoveryComponentGaps, type RecoveryDiagnostic, type RecoveryReceipt, type RecoveryTarget } from '../recovery/receipt.js';
import type { CatalogOperationContext } from '../utils/catalog-operation-context.js';
import type { NativeCliRunner } from '../utils/native-cli.js';
import { rethrowFatalError } from '../utils/codex-executable-discovery.js';
import { getAgentPluginAdapter } from '../platforms/registry.js';
import { getQualifiedPlatformProfile } from '../platforms/capabilities.js';
import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import { piAgentConsumerDiagnostic, piProjectListsUserSkills } from '../platforms/inspection-pi.js';
import { gapSupplementFiles, ownedSupplementFile } from '../platforms/supplement-layout.js';
import { inspectPlatformSupplementState } from '../platforms/supplement-state.js';
import { resolveArtifactRenderConfig } from '../utils/artifact-renderer.js';
import { resolveActiveConfigPlatforms } from '../utils/config-platforms.js';
import { configStatusDiagnostics, configReadDiagnostic, isConfigDiagnostic } from '../utils/plugin-config-diagnostics.js';
import { createPlatformInputEvidence, FragmentInputEvidenceUnavailableError, matchesPlatformEmptyState, readPlatformDeliveryState, platformPackageInputDigest, readPlatformPackageContentDigest } from '../utils/platform-empty-state.js';
import { deliveryNoticeMessage, INVOCATION_POLICY_NOT_APPLIED } from '../output/component-delivery.js';
import { piProjectEmptyDeliveryObserved } from '../platforms/lifecycle-native.js';
import { getDeploymentLayout, getDeploymentResourceKey } from '../platforms/layout.js';
import { getPhysicalKey, identityDigest } from '../platforms/identity.js';
import { deploymentPackageComponent, inspectDeployment, inspectStaticSupplements, requiredDeploymentActivation, unknownDeployment } from '../platforms/inspection.js';
import { resolveStaticPlatformResourceRoot } from '../utils/component-resources.js';
import { inspectOwnedComponents, readSkillOwnerMarker, type NativeProjectionEvidence } from '../utils/ownership.js';
import {
  inventoryCatalogSourceReferences,
  type CatalogSourceReference,
  type CatalogSourceReferenceInventory,
  type InventoryPlatformScope,
} from '../utils/catalog-source-references.js';
import { resolvePartialCatalogOperationContext, CatalogPreparationReadScope } from '../utils/catalog-operation-context.js';
import { checkAwCapabilitySupport } from '../utils/manifest.js';
import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import { resolvePluginDependencyClosure, resolvePluginMetaDependencyClosure } from '../utils/plugin-dependencies.js';
import { resolvePlatformConfigRoot, type ReadContext } from '../platforms/discovery.js';
import { inventoryRecoveryDiagnostic } from '../utils/inventory-recovery-diagnostic.js';
import { measureRecoveryPerformanceStage } from '../recovery/performance.js';
import { withNativeObservationBatch, type NativeObservationBatch, type NativeObservationWindowKind } from '../platforms/inspection-query.js';
import { readCatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { installConcurrencyLimits, mapInstallReads } from '../recovery/install-concurrency.js';
import { selectPlatformInvocationPolicy, hostPermissionClaims } from '../generators/permissions.js';
import { isPermissionHost } from '../platforms/host-permission-policy.js';
import { inspectHostPermissionDelivery } from '../platforms/permission-ownership.js';
import { readManagedCommandPackage } from '../utils/managed-command-store.js';
import { canonicalizePathThroughExistingAncestorSync, getCodexHome } from '../utils/state-paths.js';
import { artifactValueDigest } from '../utils/artifact-plan.js';
import type { DeploymentBinding, DeploymentObservation, PluginIdentity, RenderUnit } from '../platforms/contracts.js';
import { evaluateObservedStatus } from './status-evaluator.js';
import { deriveCandidateBindings, freezeBoundProviderGraph, hasInheritableSkills, projectCopyCandidates, providerKey, selectedProviderKeys, type BoundProviderGraph, type CandidateBindings, type ProviderBindingEvidence, type ProviderKey } from './bound-graph.js';
import { platformPlacementPolicy } from './platform-policy.js';

type ObservedDeployment = NonNullable<RecoveryTarget['deploymentObservations']>[number] & {
  grokUserSource?: { digest: string; registration: string };
};

export interface NativeObservation {
  pluginId: string;
  expectedVersion?: string;
  installedVersion?: string;
  platform: PlatformName;
  content: NonNullable<RecoveryTarget['content']>;
  materializedContent?: NonNullable<RecoveryTarget['content']>;
  blockers: RecoveryDiagnostic[];
  reasons?: RecoveryDiagnostic[];
  bindings?: DeploymentBinding[];
  renderUnits?: RenderUnit[];
  deploymentObservations?: ObservedDeployment[];
  deploymentExclusions?: RecoveryTarget['deploymentExclusions'];
  componentGaps?: RecoveryTarget['componentGaps'];
  installedComponentIds?: string[];
  intentionalEmpty?: boolean;
  capabilityOnlyEmpty?: boolean;
  expectationConfirmed?: boolean;
  discoveryDegraded?: boolean;
}
export interface ScopedObservation extends RecoveryTarget {
  installedSourceContentDigest?: string;
  installedStaticInputDigest?: string;
  deploymentObservations?: ObservedDeployment[];
  materializedContent?: NativeObservation['content'];
  bindings?: readonly DeploymentBinding[];
  renderUnits?: readonly RenderUnit[];
  intentionalEmpty?: boolean;
  capabilityOnlyEmpty?: boolean;
  discoveryDegraded?: boolean;
}
type ExistingTarget = Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'> & {
  nativePackage?: { sourceIdentity: string; skillsReady: boolean };
};
export interface RecoveryStatus {
  schemaVersion: 1;
  kind: 'aw-recovery-status';
  scope: Scope;
  ok: boolean;
  intent: { state: DemandSnapshot['intent']['state']; digest?: string };
  selection: { agents: AgentId[]; origin: 'argument' | 'preference' | 'none'; preferences: string };
  inventory: Array<{ pluginId: string; source: string; sourceState: string;
    blockers: RecoveryDiagnostic[]; targetResults: RecoveryTarget[] }> | null;
  observedTargets?: RecoveryTarget[];
  /** Exact scope evidence, including candidates which were not selected as providers. */
  scopedObservations?: ScopedObservation[];
  boundGraph?: BoundProviderGraph;
  commandPlugins?: CommandPluginObservation[];
  declaredRoots?: readonly { pluginId: string; scope: Scope }[];
  requirementDeclarations?: readonly { scope: Scope; state: DemandSnapshot['intent']['state']; roots: string[] | null }[];
  preferences?: DemandSnapshot['preferences'];
  providerEvidence?: ReadonlyMap<ProviderKey, ProviderBindingEvidence>;
  /** Required positions may all be observed even when a filtered query omits the full residue scan. */
  requirementsObserved?: boolean;
  projectSkillProviders?: ProjectSkillProvider[];
  existingTargets?: ExistingTarget[];
  /** Exact Project directories available only as consumer evidence for removal. */
  retainedProjectPackages?: Array<ExistingTarget & { dependencies: string[] | null }>;
  ownedTargets?: Array<{ pluginId: string; agent: AgentId; scope: Scope }>;
  extraObserved: Array<Omit<Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope' | 'delivery' | 'observation' | 'content' | 'reasons' | 'backend' | 'deploymentObservations' | 'expectedVersion' | 'installedVersion'>, 'agent'>
    & { agent: AgentId | null; blockers?: RecoveryDiagnostic[] }>;
  coverage: { native: boolean; portable: boolean; scopes?: Scope[]; projectRoot?: string; requestComplete?: boolean };
  inSync: boolean | null;
  counts: { blocked: number; unconfirmed: number; pending: number; ready: number };
  allSatisfied: boolean | null;
  errors: RecoveryDiagnostic[];
}
export interface ReadRecoveryStatusOptions {
  /** Prospective Project dependencies examined in the same inventory as the saved requirements. */
  projectSkillProbes?: JointPlacement[];
  nativeCliRunner?: NativeCliRunner;
  catalogOperationContext?: CatalogOperationContext;
  catalogContextMode?: 'pinned' | 'current';
  catalogReadScope?: CatalogPreparationReadScope;
  /** Sources observed within one read-only operation, including residual outputs. */
  catalogSources?: Map<string, CatalogOperationContext['catalog']['sources'][number]>;
  scope?: Scope;
  context?: Scope;
  expectedProjectRoot?: string;
  demandOverride?: DemandSnapshot;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  cliVersion?: string;
  signal?: AbortSignal;
  targets?: readonly string[];
  nativeObservations?: NativeObservation[];
  observeNative?: boolean;
  plugins?: readonly string[];
  nativeObservationBatch?: NativeObservationBatch;
  /** Only a live operation that has not mutated native inputs can hand off its execution window. */
  nativeObservationWindow?: NativeObservationWindowKind;
  /** Platforms with no writes or invalidations during execution; unlisted platforms re-read live native inventory. */
  readonly reusableNativeInventoryPlatforms?: ReadonlySet<PlatformName>;
  /** Recorded pre-execution write epochs used to fail-fast if a platform epoch advanced. */
  readonly expectedPlatformWriteEpochs?: ReadonlyMap<PlatformName, number>;
  evidencePhase?: BoundProviderGraph['phase'];
  /** One exact Project cwd for both scopes of a joint status batch. */
  nativeObservationExactCwd?: string;
  /** Dispatch User inventory before the same host's Project inventory, without awaiting its result. */
  statusUserDispatch?: ReadonlyMap<PlatformName, StatusDispatchGate>;
  debugLogger?: import('../commands/runtime.js').CommandExecutionContext['debugLogger'];
  /** Complete graph is resolved before this internal observation selection is set. */
  observationPlugins?: ReadonlySet<string>;
  /** Internal: retain full live reference evidence, project detailed content only for these plugins. */
  planningDetails?: ReadonlySet<string>;
  /** Internal selector for the direct single-root planning read. */
  planningSelector?: string;
  /** Project slots of static Skills bound to a directly declared User provider. */
  portableProjectCopies?: ReadonlySet<string>;
}

interface StatusDispatchGate { promise: Promise<void>; resolve(): void }
function createStatusDispatchGate(): StatusDispatchGate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, resolve: release };
}

const NATIVE_READ_ERRORS = new Set(['hostConfigInvalid', 'nativeStateUnreadable', 'stateInventoryFailed', 'configReadFailed', 'componentInspectionFailed', 'targetInspectionFailed', 'codexNativeObservationFailed',
  'nativeObservationFailed', 'nativeObservationUnavailable']);
function isNativeReadError({ code, detail }: RecoveryDiagnostic, needsOwnership = true): boolean {
  return NATIVE_READ_ERRORS.has(code) || (code === 'configInvalid' && detail?.reasonCode === 'configReadFailed')
    || needsOwnership && (code === 'nativeConfigurationUnreadable'
    || code === 'nativeMarketplaceUnconfirmed' && detail !== undefined);
}
export function isTargetObservationReadError(entry: RecoveryDiagnostic): boolean {
  const { code } = entry;
  return isNativeReadError(entry) || code === 'portableObservationFailed' || code === 'portablePreparationFailed'
    || /(?:VerificationFailed|ReadFailed|LockInvalid)/u.test(code);
}
function diagnostic(code: string): RecoveryDiagnostic { return { code, message: `目标尚未满足：${code}。` }; }

function withStatusNativeQueries<T, Options extends ReadRecoveryStatusOptions>(options: Options,
  read: (options: Options) => Promise<T>): Promise<T> {
  if (options.nativeObservationBatch) return read(options);
  return withNativeObservationBatch({ phase: 'read-only-status', runner: options.nativeCliRunner, signal: options.signal },
    (batch) => read({ ...options, nativeObservationBatch: batch, nativeCliRunner: batch.runner }));
}

async function inspectInstalledPackage(ctx: ReadContext, binding: DeploymentBinding, live: DeploymentObservation) {
  const layout = await getDeploymentLayout(ctx, binding);
  const component = deploymentPackageComponent(binding, layout);
  const marker = await readSkillOwnerMarker({ skillRoot: layout.packageRoot, allowedRoot: component.allowedRoot,
    expectedIdentity: component.identity });
  const projection = marker?.nativeProjection;
  const contentDigest = projection ? live.packageContentDigest ?? await readPlatformPackageContentDigest(layout.packageRoot) : undefined;
  live.packageIntegrity = projection?.preparation === 'complete' && contentDigest
    && identityDigest(projection.physicalIdentity) === identityDigest(layout.physicalIdentity)
    ? projection.contentDigest === contentDigest ? 'intact' : 'corrupted'
    : 'unverifiable';
  if (live.packageIntegrity === 'intact' && contentDigest && !live.packageContentDigest) {
    live.packageContentDigest = contentDigest;
  }
  if (live.packageIntegrity === 'intact' && projection?.inputDigest && !live.packageInputDigest) {
    live.packageInputDigest = projection.inputDigest;
  }
  return { layout, projection, contentDigest };
}

async function retainedCodexSupplement(ctx: ReadContext, scope: DeploymentBinding['scope'], entry: CatalogSourceReference) {
  const { sourceId, pluginName, sourceIdentity, ownedComponent } = entry;
  if (entry.platform !== 'codex' || entry.scope !== scope.kind || !sourceId || !pluginName || !sourceIdentity
    || ownedComponent?.kind !== 'owned-text-file') return undefined;
  const configRoot = getCodexHome(ctx.env);
  const root = path.join(scope.kind === 'project' ? path.join(scope.projectRoot, '.codex') : configRoot, 'agents');
  const fileName = path.basename(ownedComponent.path);
  const plugin = { sourceId, sourceIdentity, pluginId: `${sourceId}/${pluginName}`, version: '0.0.0' };
  const prefix = `${getDeploymentResourceKey(plugin)}-`;
  if (ownedComponent.path !== path.join(root, fileName) || path.extname(fileName) !== '.toml'
    || !fileName.startsWith(prefix) || canonicalizePathThroughExistingAncestorSync(ownedComponent.path) !== path.resolve(ownedComponent.path)) return undefined;
  const binding: DeploymentBinding = { id: '', plugin, platform: 'codex', scope, route: 'codex-marketplace',
    consumers: [{ id: identityDigest({ platform: 'codex', route: 'codex-marketplace', configRoot }),
      product: 'cli', version: null, availability: 'missing', reasonCodes: ['client-missing'],
      entry: { kind: 'directory', configRoot } }], physicalKey: '', activationKey: '', renderUnitIds: [] };
  const layout = await getDeploymentLayout(ctx, binding);
  const unit = layout.renderUnits.find(({ output }) => output === 'supplement')!;
  if (layout.supplementRoot !== root || (scope.kind === 'project' && layout.activationPath === layout.physicalIdentity.namespaceRoot)) return undefined;
  const component = ownedSupplementFile(binding, unit.physicalKey, ownedComponent.path);
  if (identityDigest(ownedComponent.identity) !== identityDigest(component.identity)) return undefined;
  binding.physicalKey = getPhysicalKey(layout.physicalIdentity);
  binding.activationKey = identityDigest({ physicalKey: binding.physicalKey, scope, activationPath: layout.activationPath });
  binding.id = identityDigest({ sourceIdentity, pluginId: plugin.pluginId, platform: binding.platform, scope,
    route: binding.route, physicalKey: binding.physicalKey });
  binding.renderUnitIds = layout.renderUnits.map(({ id }) => id);
  return { binding, unit, fileName };
}

async function observeRetainedNativePackages(options: ReadRecoveryStatusOptions, context: ScopeContext,
  inventory: readonly CatalogSourceReference[], observedBindings: ReadonlySet<string>): Promise<ScopedObservation[]> {
  const bindings = new Map<string, DeploymentBinding>();
  for (const { recoveryCandidate } of inventory) {
    if (recoveryCandidate?.evidence !== 'verified' || observedBindings.has(recoveryCandidate.binding.id)) continue;
    const { binding } = recoveryCandidate;
    bindings.set(binding.id, binding);
  }
  const ctx = { cwd: context.executionCwd, env: context.env, signal: options.signal };
  const scope = context.scope === 'project' ? { kind: 'project' as const, projectRoot: context.projectRoot! } : { kind: 'user' as const };
  const supplements = new Map<string, { unit: RenderUnit; fileNames: Set<string> }>();
  for (const entry of inventory) {
    if (options.planningDetails && !options.planningDetails.has(`${entry.sourceId}/${entry.pluginName}`)) continue;
    const retained = await retainedCodexSupplement(ctx, scope, entry).catch((error: unknown) => {
      rethrowFatalError(error);
      options.signal?.throwIfAborted();
      return undefined;
    });
    if (!retained || observedBindings.has(retained.binding.id)) continue;
    const { binding, unit, fileName } = retained;
    if (!bindings.has(binding.id)) bindings.set(binding.id, binding);
    const known = supplements.get(binding.id);
    if (known) known.fileNames.add(fileName);
    else supplements.set(binding.id, { unit, fileNames: new Set([fileName]) });
  }
  const observed = new Map<ProviderKey, ScopedObservation>();
  const results = await mapInstallReads([...bindings.values()], async (binding) => {
    const live = await inspectDeployment(ctx, binding, { packageOnly: true });
    const detailed = !options.planningDetails || options.planningDetails.has(binding.plugin.pluginId);
    if (detailed && live.package === 'present' && live.ownership === 'aw') {
      await inspectInstalledPackage(ctx, binding, live).catch((error: unknown) => {
        rethrowFatalError(error);
        options.signal?.throwIfAborted();
        live.packageIntegrity = 'unverifiable';
      });
    }
    const supplement = supplements.get(binding.id);
    if (supplement) {
      const recorded = await inspectPlatformSupplementState(ctx, binding);
      if (recorded) live.components.push(...recorded.components);
      const complete = recorded && [...supplement.fileNames].every((fileName) => recorded.fileNames.includes(fileName));
      const supplementEvidence = observedSupplement(supplement.unit, recorded?.components ?? [],
        new Set(recorded?.components.map(({ id }) => id)));
      live.supplements = [{ ...supplementEvidence, presence: 'present',
        ownership: supplementEvidence.ownership === 'foreign' || supplementEvidence.ownership === 'shared' ? 'shared' : 'aw',
        integrity: supplementEvidence.integrity === 'corrupted' ? 'corrupted'
          : complete && supplementEvidence.integrity === 'intact' ? 'intact' : 'unverifiable' }];
    }
    return { binding, live };
  }, { signal: options.signal, limit: Math.max(1, Math.floor(installConcurrencyLimits().reads / (options.statusUserDispatch ? 2 : 1))) });
  for (const { binding, live } of results) {
    if (binding.platform === 'generic') continue;
    const { pluginId } = binding.plugin;
    const key = providerKey(binding.platform, binding.scope.kind, pluginId);
    let target = observed.get(key);
    if (!target) {
      target = { pluginId, agent: binding.platform, scope: binding.scope.kind, execution: 'not-run',
        delivery: { kind: 'native', platform: binding.platform }, observation: 'unknown', content: 'unknown',
        blockers: [], requiredBy: [], deploymentObservations: [] };
      observed.set(key, target);
    }
    target.bindings = [...(target.bindings ?? []), binding];
    target.deploymentObservations!.push({ bindingId: binding.id, products: binding.consumers, after: live });
    if (live.packageIntegrity === 'intact' || live.supplements?.some(({ integrity }) => integrity === 'intact')) {
      const installed = live.components.filter((component) => component.presence === 'present' && !component.reasonCodes.length);
      target.installedComponentIds = [...new Set([...(target.installedComponentIds ?? []), ...installed.map(({ id }) => id)])];
      target.installedComponentCount = target.installedComponentIds.length;
    }
    if (live.packageVersion && target.deploymentObservations!.every(({ after }) => after.packageVersion === live.packageVersion)) {
      target.installedVersion = live.packageVersion;
    } else delete target.installedVersion;
  }
  return [...observed.values()];
}

function observedSupplement(unit: RenderUnit, components: DeploymentObservation['components'], recordedIds: ReadonlySet<string>):
NonNullable<DeploymentObservation['supplements']>[number] {
  const conflict = components.some(({ reasonCodes }) => reasonCodes.includes('supplementOwnershipConflict'));
  const owned = components.some(({ presence }) => presence === 'present');
  const unknown = components.some(({ presence }) => presence === 'unknown');
  const damaged = components.some(({ id, reasonCodes }) => recordedIds.has(id) && reasonCodes.includes('componentContentDrift'));
  const verified = components.every(({ presence, reasonCodes }) => presence === 'present' && !reasonCodes.length);
  return { physicalKey: unit.physicalKey, kind: unit.kinds.includes('agent') ? 'agent' : 'instruction', scope: unit.renderScope.kind,
    presence: conflict || owned ? 'present' : unknown ? 'unknown' : 'absent',
    ownership: conflict ? owned ? 'shared' : 'foreign' : unknown ? 'unknown' : owned ? 'aw' : 'absent',
    integrity: damaged ? 'corrupted' : owned && verified ? 'intact' : owned || unknown ? 'unverifiable' : 'not-applicable' };
}

async function recordPortableEvidence(ctx: ReadContext, scope: DeploymentBinding['scope'], plugin: Omit<PluginIdentity, 'sourceIdentity'>,
  target: ScopedObservation, observedSkills: readonly PortableTarget[], retained: readonly PortableExtraObservation[],
  logicalIdentity: string, knownSourceIdentity?: string, reads?: PortableObservationReads): Promise<void> {
  const { skills, expected } = await inspectInstalledPortableFootprint(observedSkills, retained, reads);
  const present = skills.filter((entry) => entry.observation !== 'absent'
    && (entry.ownership !== 'unknown' || entry.observation === 'conflict'));
  const ownSkills = present.filter((entry) => entry.ownership === 'aw');
  const owned = ownSkills.length > 0;
  const versions = new Set(ownSkills.map(({ observationEvidence }) => observationEvidence?.installedVersion));
  const installedVersion = versions.size === 1 ? [...versions][0] : undefined;
  const recordedSources = new Set(ownSkills.map(({ observationEvidence }) => observationEvidence?.owner?.sourceIdentity)
    .filter((identity): identity is string => identity !== undefined));
  const sourceIdentity = recordedSources.size === 1 ? [...recordedSources][0] : recordedSources.size ? undefined : knownSourceIdentity;
  // A legacy marker can still prove the old workspace identity and directory,
  // even when the Catalog can't supply its transport identity to the adapter.
  const placementIdentity = sourceIdentity ?? identityDigest({ logicalIdentity });
  const adapter = getAgentPluginAdapter('generic');
  const discovery = await adapter.discover(ctx);
  const { bindings, renderUnits } = await adapter.resolve(ctx, { plugin: { ...plugin, sourceIdentity: placementIdentity }, scope, discovery,
    operation: 'ensure', recoveryCandidates: [] });
  if (sourceIdentity) {
    target.bindings = bindings;
    target.renderUnits = renderUnits;
  }
  const componentId = (skill: PortableTarget) => skill.observationEvidence?.owner?.componentId ?? skill.componentId ?? `skill:${skill.skill}`;
  const intactComponentIds = ownSkills.filter((entry) => entry.observationEvidence?.owner
    && entry.installedDigest === entry.observationEvidence.owner.filesDigest && entry.contentState !== 'damaged').map(componentId);
  if (owned) {
    target.installedComponentIds = [...new Set(intactComponentIds)];
    target.installedComponentCount = target.installedComponentIds.length;
  }
  if (installedVersion) target.installedVersion = installedVersion;
  const owner = ownSkills.find((skill) => skill.observationEvidence?.owner?.sourceContentDigest)?.observationEvidence?.owner;
  if (owner?.sourceContentDigest) target.installedSourceContentDigest = owner.sourceContentDigest;
  else target.installedStaticInputDigest = ownSkills.find((skill) =>
    skill.observationEvidence?.owner?.deployment?.staticInputDigest)?.observationEvidence?.owner?.deployment?.staticInputDigest;
  const oldVersion = target.expectedVersion && [...versions].some((version) => version && version !== target.expectedVersion);
  if (oldVersion) {
    if (target.content === 'unknown' && target.blockers.every(({ code }) => code === 'needs-preparation')) target.content = 'drifted';
    if (!target.reasons?.some(({ code }) => code === 'platformInputDrift')) {
      (target.reasons ??= []).push({ ...diagnostic('platformInputDrift'),
        subject: { pluginId: target.pluginId, target: target.agent, scope: target.scope } });
    }
  }
  const foreign = present.some((entry) => entry.ownership === 'external');
  const unknown = skills.some((entry) => entry.observation === 'unknown' && entry.ownership === 'unknown');
  if (unknown && target.content === 'satisfied') target.content = 'unknown';
  const absent = !present.length && !unknown && (skills.length > 0 || target.content === 'absent');
  const whollyEmpty = Boolean(target.intentionalEmpty || target.capabilityOnlyEmpty);
  const drift = target.reasons?.some(({ code }) => code === 'platformInputDrift');
  const missingSkills = new Set(skills.filter((skill) => skill.observation === 'absent'
    && (expected ? expected.has(skill.skill) : skill.disposition === 'write' && !drift)));
  const partialOutput = owned && missingSkills.size > 0;
  const damaged = partialOutput || ownSkills.some((entry) => entry.contentState === 'damaged');
  if (partialOutput) {
    (target.reasons ??= []).push({ ...diagnostic('componentOutputMissing'),
      subject: { pluginId: target.pluginId, target: target.agent, scope: target.scope } });
  }
  target.deploymentObservations = await Promise.all(bindings.map(async (binding) => {
    const after = unknownDeployment(binding);
    const layout = await getDeploymentLayout(ctx, binding);
    if (sourceIdentity) after.physicalIdentity = layout.physicalIdentity;
    after.nativeIdentity = layout.nativeIdentity;
    after.diagnostics = [];
    after.package = present.length ? 'present' : absent ? 'absent' : whollyEmpty ? 'not-applicable' : 'unknown';
    after.ownership = owned && foreign ? 'shared' : foreign ? 'foreign' : unknown ? 'unknown'
      : owned ? 'aw' : absent || whollyEmpty ? 'absent' : 'unknown';
    after.packageIntegrity = after.package === 'absent' || after.package === 'not-applicable' ? 'not-applicable'
      : owned && damaged ? 'corrupted'
        : owned && (!oldVersion || expected) && !foreign && !unknown && present.every((entry) => entry.observationEvidence?.owner
          && entry.installedDigest === entry.observationEvidence.owner.filesDigest) ? 'intact' : 'unverifiable';
    if (owned && !foreign && !unknown) {
      if (sourceIdentity) after.packageSourceIdentity = sourceIdentity;
      if (installedVersion) after.packageVersion = installedVersion;
    }
    after.components = skills.map((skill) => ({ id: componentId(skill),
      presence: skill.observation === 'absent' ? 'absent'
        : skill.ownership === 'aw' ? 'present' : 'unknown', reasonCodes: skill.blocker ? [skill.blocker]
        : partialOutput && missingSkills.has(skill) ? ['componentOutputMissing']
          : skill.contentState === 'damaged' ? ['componentContentDrift'] : [] }));
    return { bindingId: binding.id, products: binding.consumers, after };
  }));
}

async function readAdapterObservations(options: ReadRecoveryStatusOptions, context: ScopeContext,
  demand: DemandSnapshot, inventory: readonly CatalogSourceReference[]): Promise<{ observations: NativeObservation[];
    existing: NonNullable<RecoveryStatus['existingTargets']>; owned: NonNullable<RecoveryStatus['ownedTargets']> }> {
  let selected: PlatformName[];
  try {
    selected = selectAgents({ preferences: demand.preferences, targets: options.targets }).agents
      .filter((agent): agent is PlatformName => agent !== 'generic');
  } catch { return { observations: [], existing: [], owned: [] }; }
  const commandPackages = new Map<string, ReturnType<typeof readManagedCommandPackage>>();
  // Joint scopes can run together, but one host still has at most four root readers.
  const rootReadLimit = Math.max(1, Math.floor(installConcurrencyLimits().reads / (options.statusUserDispatch ? 2 : 1)));
  const platforms = await mapInstallReads(selected, async (platform) => {
    const observations: NativeObservation[] = [];
    const existing: NonNullable<RecoveryStatus['existingTargets']> = [];
    const owned: NonNullable<RecoveryStatus['ownedTargets']> = [];
    const base: ReadContext = { cwd: options.nativeObservationExactCwd ?? context.executionCwd, env: context.env, signal: options.signal, runner: options.nativeCliRunner,
      observeNative: options.observeNative };
    const ctx = {
      ...(options.reusableNativeInventoryPlatforms !== undefined
        ? options.nativeObservationBatch!.readContextForStatus(
          platform,
          options.reusableNativeInventoryPlatforms.has(platform),
          base,
          options.expectedPlatformWriteEpochs?.get(platform),
        )
        : options.nativeObservationBatch!.readContextFor(platform, options.nativeObservationWindow ?? 'ordinary', base)),
      cwd: context.executionCwd,
    };
    // Both scopes may resolve bindings and inspect files concurrently. Preserve
    // the User-first native inventory dispatch contract without serializing reads.
    const dispatch = options.statusUserDispatch?.get(platform);
    const queries = ctx.nativeQuerySession;
    if (dispatch && queries) ctx.nativeQuerySession = { ...queries, async read(key, readContext, action) {
      if (demand.scope === 'project') await dispatch.promise;
      else {
        const result = queries.read(key, readContext, action);
        dispatch.resolve();
        return result;
      }
      return queries.read(key, readContext, action);
    } };
    options.signal?.throwIfAborted();
    const roots = (demand.roots ?? []).filter((root) => root.plugin && (demand.targetRequirements
      ? demand.targetRequirements.some((item) => item.pluginId === root.pluginId && item.target === platform)
      : resolveDelivery(root.plugin.manifest, platform, demand.scope)?.kind === 'native'));
    if (!roots.length) {
      if (demand.scope === 'user') dispatch?.resolve();
      return { observations, existing, owned };
    }
    // Configuration is independent of the host's availability. Preserve these blockers if discovery fails.
    const configuredRoots = await mapInstallReads(roots, async (root) => {
      options.signal?.throwIfAborted();
      const observation: NativeObservation = { pluginId: root.pluginId, expectedVersion: root.plugin?.manifest.version, platform, content: 'unknown', blockers: [], reasons: [], deploymentObservations: [] };
      const plugin = root.plugin!;
      const active = demand.preferences.state === 'valid'
        && resolveActiveConfigPlatforms(root.pluginId, plugin.manifest, demand.preferences).includes(platform);
      const configSubject = { pluginId: root.pluginId, target: platform, scope: demand.scope };
      const configForScope = async (scope: Scope, cwd: string) => {
        try {
          const config = await resolveArtifactRenderConfig({ pluginName: plugin.manifest.name, sourceId: plugin.sourceId ?? root.sourceId,
            sourceIdentity: plugin.sourceIdentity, logicalIdentity: plugin.catalogLogicalIdentity,
            manifest: plugin.manifest, platform, scope, cwd, env: context.env, referencePlugins: demand.plugins });
          const blockers = configStatusDiagnostics(config.issues);
          if (active) observation.blockers.push(...blockers.map((blocker) => ({ ...blocker, subject: configSubject })));
          return blockers.length ? undefined : config;
        } catch (error) {
          options.signal?.throwIfAborted();
          const blocker = configReadDiagnostic(error);
          if (active) observation.blockers.push({ ...blocker, subject: configSubject });
          return undefined;
        }
      };
      // Missing clients/bindings cannot hide a known configuration problem. Keep inspecting live ownership.
      const detailed = !options.planningDetails || options.planningDetails.has(root.pluginId);
      const scopedConfig = detailed ? await configForScope(demand.scope, context.executionCwd) : undefined;
      return { root, observation, configForScope, scopedConfig, detailed,
        existing: [] as NonNullable<RecoveryStatus['existingTargets']>, owned: [] as NonNullable<RecoveryStatus['ownedTargets']> };
    }, { signal: options.signal, limit: rootReadLimit });
    observations.push(...configuredRoots.map(({ observation }) => observation));
    const adapter = getAgentPluginAdapter(platform);
    try {
      const neutralCwd = await ctx.nativeQuerySession!.userCwd(context.env, platform === 'grok');
      // Pi resolves its agent directory relative to the actual inventory cwd.
      // Share neutral discovery only when it describes the same config root.
      const discoveryCwd = platform === 'pi' && demand.scope === 'project'
        && resolvePlatformConfigRoot(platform, ctx) !== resolvePlatformConfigRoot(platform, { ...ctx, cwd: neutralCwd })
        ? ctx.cwd : neutralCwd;
      const discovery = await measureRecoveryPerformanceStage(options, 'status.discovery', () => adapter.discover({ ...ctx, cwd: discoveryCwd }));
      const discoveryDegraded = discovery.diagnostics.some((entry) => entry.code !== 'appDiscoveryUnverified');
      await mapInstallReads(configuredRoots, async ({ root, observation, configForScope, scopedConfig, detailed, existing, owned }) => {
        options.signal?.throwIfAborted();
        if (discoveryDegraded) observation.discoveryDegraded = true;
        let nativePackage: NonNullable<(typeof existing)[number]['nativePackage']> | undefined;
        try {
          const plugin = root.plugin!;
          const resolution = await adapter.resolve(ctx, { plugin: {
            sourceId: plugin.sourceId ?? root.sourceId, sourceIdentity: plugin.sourceIdentity!,
            pluginId: root.pluginId, version: plugin.manifest.version,
          }, scope: demand.scope === 'project' ? { kind: 'project', projectRoot: context.projectRoot! } : { kind: 'user' },
          operation: 'ensure', discovery, recoveryCandidates: [] });
          observation.bindings = resolution.bindings;
          observation.renderUnits = resolution.renderUnits;
          observation.deploymentExclusions = resolution.exclusions.flatMap((entry) => entry.productId ? [{
            platform, pluginId: root.pluginId,
            scope: demand.scope === 'project' ? { kind: 'project' as const, projectRoot: context.projectRoot! } : { kind: 'user' as const },
            productId: entry.productId, product: discovery.installations.find((product) => product.id === entry.productId) ?? null,
            reasonCode: entry.reasonCode, execution: 'not-run' as const,
            recoveryActions: ['Check the identified client version and installation entry, then retry this product.'],
          }] : []);
          observation.blockers.push(...resolution.diagnostics.map((entry) => ({ ...entry })));
          if (!resolution.bindings.length) {
            observation.blockers.push(...resolution.exclusions.map((entry) => diagnostic(entry.reasonCode)));
            observation.blockers.push(...discovery.diagnostics.map((entry) => ({ code: entry.code, message: entry.message })));
            if (!observation.blockers.some((blocker) => !isConfigDiagnostic(blocker))) observation.blockers.push(diagnostic(discovery.availability === 'missing' ? 'client-missing' : 'nativeObservationUnavailable'));
            return;
          }
          const states: NativeObservation['content'][] = [];
          const permissionStates: NativeObservation['content'][] = [];
          const emptyMatches: boolean[] = [];
          const capabilityEmptyMatches: boolean[] = [];
          const currentMatches: boolean[] = [];
          const versions: Array<string | undefined> = [];
          const deliveredIds = new Set<string>();
          const staticResourceRoot = detailed ? await resolveStaticPlatformResourceRoot(plugin.rootDir, platform) : undefined;
          let commandRoutes;
          if (detailed && plugin.sourceIdentity && plugin.manifest.command?.platforms.includes(platform)) {
            let commandPackage = commandPackages.get(root.pluginId);
            if (!commandPackage) {
              commandPackage = readManagedCommandPackage({ sourceId: root.sourceId,
                sourceIdentity: plugin.sourceIdentity, pluginName: plugin.manifest.name }, context.env).catch(() => undefined);
              commandPackages.set(root.pluginId, commandPackage);
            }
            commandRoutes = (await commandPackage)?.record.routes;
          }
          for (const binding of resolution.bindings) {
            const subject = { pluginId: root.pluginId, target: platform, scope: binding.scope.kind };
            const warn = (code: string) => observation.reasons!.push({ ...diagnostic(code), subject });
            const block = (code: string) => observation.blockers.push({ ...diagnostic(code), subject });
            const live = await measureRecoveryPerformanceStage(options, 'status.adapter.inspect', () => adapter.inspect(ctx, binding));
            versions.push(live.packageVersion);
            options.signal?.throwIfAborted();
            const deployment: ObservedDeployment = { bindingId: binding.id, products: binding.consumers, after: live };
            observation.deploymentObservations!.push(deployment);
            if (versions[0] && versions.every((version) => version === versions[0])) observation.installedVersion = versions[0];
            else delete observation.installedVersion;
            const packageProjection = detailed && live.package === 'present' && (live.packageOwnership ?? live.ownership) === 'aw'
              ? await inspectInstalledPackage(ctx, binding, live) : undefined;
            if (binding.route === 'grok-cli' && packageProjection?.projection) {
              deployment.grokUserSource = verifiedGrokUserSource(live, packageProjection.projection);
            }
            if (live.package === 'absent') live.packageIntegrity = 'not-applicable';
            else if (live.packageIntegrity === undefined) live.packageIntegrity = 'unverifiable';
            for (const unit of resolution.renderUnits.filter((candidate) => binding.renderUnitIds.includes(candidate.id) && candidate.output === 'supplement')) {
              const retained = inventory.some(({ ownedComponent }) => ownedComponent?.kind === 'owned-text-file'
                && ownedComponent.identity.physicalKey === unit.physicalKey && ownedComponent.identity.pluginId === root.pluginId
                && ownedComponent.identity.sourceIdentity === binding.plugin.sourceIdentity);
              if (retained) (live.supplements ??= []).push({ ...observedSupplement(unit, [], new Set()), presence: 'present',
                ownership: 'aw', integrity: 'unverifiable' });
            }
            if (live.packageIntegrity === 'intact') {
              for (const component of live.packageComponents ?? live.components) {
                if (component.presence === 'present' && !component.reasonCodes.length) deliveredIds.add(component.id);
              }
              observation.installedComponentIds = [...deliveredIds];
            }
            if (detailed && isPermissionHost(platform)) {
              const { policy } = selectPlatformInvocationPolicy(resolveInvocationPolicy(plugin.manifest, platform, root.pluginId), subject, commandRoutes ?? null);
              const claims = hostPermissionClaims(policy.permissions, policy.invocationSelector);
              const previous = inventory.some(({ ownedComponent }) => ownedComponent?.kind === 'shared-config'
                && ownedComponent.locator.kind === 'host-permissions' && ownedComponent.identity.pluginId === root.pluginId
                && ownedComponent.identity.sourceIdentity === binding.plugin.sourceIdentity && ownedComponent.identity.platform === platform
                && ownedComponent.identity.scope === binding.scope.kind);
              if (claims.length || previous) {
                const permissions = await inspectHostPermissionDelivery(ctx, binding, claims, live.grokScopeAuthorization);
                if (permissions?.content === 'satisfied') live.permissionsVerified = true;
                else if (permissions) {
                  permissionStates.push(permissions.content);
                  if (permissions.diagnostic.severity === 'error') observation.blockers.push(permissions.diagnostic);
                  else observation.reasons!.push(permissions.diagnostic);
                }
              }
            }
            const shared = platformPlacementPolicy(platform).packageLayout === 'shared-user-package';
            const scopedNativeConsumer = shared ? live.registration === 'present'
              && live.consumers.some((consumer) => consumer.activation === 'enabled')
              : live.package === 'present' && live.ownership === 'aw';
            const existingConsumer = scopedNativeConsumer && (live.ownership === 'aw' || live.ownership === 'shared');
            // An inactive Claude local registration still needs removal, but consumes no dependencies.
            const ownedLocalRegistration = binding.route === 'claude-marketplace' && binding.scope.kind === 'project'
              && live.scopeRegistration === 'present' && live.ownership === 'aw';
            if (existingConsumer || ownedLocalRegistration) {
              owned.push({ pluginId: root.pluginId, agent: platform, scope: demand.scope });
            }
            if (existingConsumer) {
              if (!shared) nativePackage ??= { sourceIdentity: binding.plugin.sourceIdentity, skillsReady: false };
              existing.push({ pluginId: root.pluginId, agent: platform, scope: demand.scope,
                ...(nativePackage ? { nativePackage } : {}) });
            }
            if (!detailed) {
              observation.blockers.push(...live.diagnostics.filter((entry) => entry.severity === 'error' || isNativeReadError(entry)));
              states.push('unknown');
              continue;
            }
            if (!scopedConfig) {
              observation.blockers.push(...live.diagnostics.filter((entry) => entry.severity === 'error'));
              states.push('unknown'); continue;
            }
            const unmet: ComponentUnmet[] = [];
            const staticPackageIds = new Set<string>();
            const staticSupplements: PluginComponent[] = [];
            const dynamicUnits = new Set<(typeof resolution.renderUnits)[number]['output']>();
            const inputUnits: Parameters<typeof createPlatformInputEvidence>[0]['units'] = [];
            const profile = getQualifiedPlatformProfile(platform);
            const renderUnits = resolution.renderUnits.filter((unit) => binding.renderUnitIds.includes(unit.id));
            for (const unit of renderUnits) {
              const artifacts = plugin.manifest.artifacts;
              if (artifacts && unit.kinds.length && (!artifacts.scopes || artifacts.scopes.includes(unit.renderScope.kind))) {
                dynamicUnits.add(unit.output);
              }
              const capabilities = adapter.capabilities({ binding, renderUnit: unit,
                profile });
              const config = unit.renderScope.kind === demand.scope ? scopedConfig
                : await configForScope(unit.renderScope.kind, unit.renderScope.kind === 'project' ? unit.renderScope.projectRoot : context.executionCwd);
              if (config) inputUnits.push({ renderUnit: unit, capabilities, config });
            }
            // Do not feed invalid config to input-evidence creation or report a native read failure for it.
            if (inputUnits.length !== renderUnits.length) { states.push('unknown'); continue; }
            const inputEvidence = await createPlatformInputEvidence({
              plugin, binding, units: inputUnits, commandRoutes, catalogReadScope: options.catalogReadScope,
              referencePlugins: demand.plugins, cwd: context.executionCwd, env: context.env,
            }).catch((error: unknown) => {
              rethrowFatalError(error);
              options.signal?.throwIfAborted();
              if (error instanceof FragmentInputEvidenceUnavailableError) {
                observation.reasons!.push({
                  code: error.code,
                  message: error.message,
                  subject,
                  detail: { reasonCode: error.code },
                });
                return undefined;
              }
              const systemCode = (error as NodeJS.ErrnoException)?.code;
              if (systemCode !== 'ENOENT' && systemCode !== 'ENOTDIR') throw error;
              observation.blockers.push({ code: 'componentResourceMissing', message: 'A required plugin source file or directory is missing.',
                subject, detail: { reasonCode: systemCode } });
              return undefined;
            });
            if (!inputEvidence) { states.push('unknown'); continue; }
            const packageUnit = renderUnits.find((unit) => unit.output === 'package');
            const rolePackage = (platform === 'copilot' || platform === 'grok') && packageUnit?.kinds.includes('agent')
              && dynamicUnits.has('package') && plugin.manifest.extensions?.instructions?.length
              ? packageProjection : undefined;
            // The current package projection identifies renderer-produced roles. File presence and bytes are checked below.
            const roleProjection = rolePackage?.projection;
            const projectedRole = rolePackage && roleProjection?.preparation === 'complete'
              && roleProjection.inputDigest === platformPackageInputDigest(inputEvidence)
              && identityDigest(roleProjection.physicalIdentity) === identityDigest(rolePackage.layout.physicalIdentity)
              && roleProjection.components.some(({ nativeName, relativeOutputs }) => relativeOutputs.includes(platform === 'copilot'
                ? `com.github.copilot/agents/${nativeName}.agent.md` : `agents/${nativeName}.md`));
            let expectedCount = 0;
            let grokAgentRecipientScope: string | undefined;
            for (const { renderUnit: unit, capabilities } of inputUnits) {
              // Static Agent references are resolved by Core; dynamic references stay deferred to current delivery evidence.
              const expected = await CatalogPreparationReadScope.normalizeStaticDeclarations(options.catalogReadScope, plugin, { staticResourceRoot,
                platform, capabilities, allowedOutputKinds: unit.kinds,
                hasInstructionAgentRecipients: platform === 'grok' && unit.output === 'supplement'
                  ? grokAgentRecipientScope === identityDigest(unit.renderScope) : projectedRole || undefined });
              if (platform === 'grok' && unit.output === 'package'
                && (projectedRole || expected.components.some(({ kind }) => kind === 'agent'))) {
                grokAgentRecipientScope = identityDigest(unit.renderScope);
              }
              expectedCount += expected.components.length;
              for (const component of expected.components) {
                const grokRoleText = platform === 'grok' && component.kind === 'instruction' && !component.content.coverage.includes('main');
                if (unit.output === 'supplement' && !grokRoleText) staticSupplements.push(component);
                else staticPackageIds.add(component.id);
              }
              unmet.push(...expected.unmet);
            }
            const recordedDelivery = await readPlatformDeliveryState({ input: inputEvidence, env: context.env });
            const recordedGaps = recordedDelivery?.result === 'capability-gaps' && recordedDelivery.gaps.length ? recordedDelivery : undefined;
            for (const { field, ...detail } of recordedDelivery?.permissionNotices ?? []) {
              observation.reasons!.push({ code: INVOCATION_POLICY_NOT_APPLIED, subject: { ...subject, field }, detail,
                message: deliveryNoticeMessage(INVOCATION_POLICY_NOT_APPLIED, detail, field) });
            }
            const currentIds = recordedGaps ? new Set(recordedGaps.installedComponentIds) : undefined;
            if (currentIds && recordedGaps) {
              // A renderer receipt can add dynamic expectations. A positive static
              // expectation remains unless that specific component was skipped.
              const skipped = new Set(recordedGaps.gaps.filter((gap) => !gap.componentId).map((gap) => gap.id));
              for (const id of [...staticPackageIds, ...staticSupplements.map((component) => component.id)]) {
                if (!skipped.has(id)) currentIds.add(id);
              }
            }
            let packageExpectedCount = staticPackageIds.size;
            const expectedSupplements = currentIds ? staticSupplements.filter(({ id }) => currentIds.has(id)) : staticSupplements;
            const supplements = await inspectStaticSupplements(ctx, binding, expectedSupplements);
            const gaps = recordedGaps?.gaps ?? unmet;
            const blockingGaps = gaps.filter((gap) => !isDeliveryCapabilityGap(gap));
            if (gaps.length) {
              (observation.componentGaps ??= []).push(...scopeNativeComponentGaps(gaps,
                { pluginId: root.pluginId, agent: platform, scope: binding.scope.kind }, renderUnits));
            }
            const supplementInput = inputEvidence.units.find((unit) => unit.output === 'supplement');
            const emptyPackageIds = recordedDelivery?.result === 'intentional-empty-package' ? recordedDelivery.installedComponentIds : undefined;
            const recordedSupplements = supplementInput && (dynamicUnits.has('supplement')
              || (hasDeclaredFragments(plugin.manifest) && expectedSupplements.length > 0)
              || platform === 'codex' && expectedSupplements.length > 0)
              ? await inspectPlatformSupplementState(ctx, binding, supplementInput.inputDigest, emptyPackageIds) : null;
            if (recordedSupplements) {
              // The installed digest checks the bytes that were actually delivered, even after the desired prompt changes.
              const physical = new Map(supplements.components.map((component) => [component.id, component]));
              for (const component of recordedSupplements.components) {
                if (!physical.has(component.id)) expectedCount++;
                physical.set(component.id, component);
              }
              supplements.components = [...physical.values()];
            }
            const supplementUnit = renderUnits.find((unit) => unit.output === 'supplement');
            if (supplementUnit && (expectedSupplements.length || recordedSupplements)) {
              live.supplements = [observedSupplement(supplementUnit, supplements.components,
                new Set(recordedSupplements?.components.map(({ id }) => id)))];
            }
            const supplementIds = new Set(supplements.components.map(({ id }) => id));
            if (currentIds) {
              expectedCount = currentIds.size;
              packageExpectedCount = [...currentIds].filter((id) => !supplementIds.has(id)).length;
            }
            const supplementSetUnconfirmed = emptyPackageIds
              && (emptyPackageIds.length !== supplementIds.size || emptyPackageIds.some((id) => !supplementIds.has(id)));
            const conflicts = supplements.components.filter((component) => component.reasonCodes.includes('supplementOwnershipConflict'));
            const supplementConflict = conflicts.length > 0;
            const supplementMissing = supplements.components.some((component) => component.presence === 'absent');
            const supplementDrift = supplements.components.some((component) => component.reasonCodes.includes('componentContentDrift'));
            const supplementUnknown = supplements.components.some((component) => component.presence === 'unknown');
            const supplementInputDrift = Boolean(recordedSupplements && !recordedSupplements.inputMatches
              && recordedSupplements.components.every((component) => component.presence === 'present'));
            for (const component of conflicts) observation.blockers.push({ ...diagnostic('supplementOwnershipConflict'), subject,
              detail: { reasonCode: 'supplementOwnershipConflict', path: component.conflictPath } });
            if (supplementDrift) warn('platformContentDrift');
            if (supplementInputDrift) warn('platformInputDrift');
            if (supplementMissing) warn('componentOutputMissing');
            if (supplementUnknown && !supplementConflict) warn('componentOutputUnconfirmed');
            if (supplements.owned && !existing.some((target) => target.pluginId === root.pluginId && target.agent === platform && target.scope === demand.scope)) {
              owned.push({ pluginId: root.pluginId, agent: platform, scope: demand.scope });
              existing.push({ pluginId: root.pluginId, agent: platform, scope: demand.scope });
            }
            const onlyCapabilityGaps = expectedCount === 0 && gaps.length > 0 && !blockingGaps.length;
            const capabilityEmpty = onlyCapabilityGaps && recordedGaps !== undefined;
            const confirmedEmpty = capabilityEmpty || Boolean(plugin.manifest.artifacts && expectedCount === 0 && gaps.length === 0
              && recordedDelivery?.result === 'intentional-empty');
            const confirmedEmptyPackage = packageExpectedCount === 0 && (Boolean(currentIds?.size)
              || dynamicUnits.has('package') && (recordedDelivery?.result === 'intentional-empty-package'
                || binding.route === 'codex-marketplace' && recordedSupplements !== null
                && await matchesPlatformEmptyState({ state: { ...inputEvidence, kind: 'aw-platform-empty-state', result: 'intentional-empty',
                  units: inputEvidence.units.filter((unit) => unit.output === 'package') }, env: context.env })));
            const dynamicSupplementsUnconfirmed = dynamicUnits.has('supplement') && !confirmedEmpty
              && !recordedSupplements?.inputMatches && !supplementInputDrift;
            if (dynamicSupplementsUnconfirmed || supplementSetUnconfirmed) warn('dynamicExpectationUnconfirmed');
            const hasPackageExpectation = packageExpectedCount > 0 || !currentIds && dynamicUnits.has('package') && !confirmedEmpty && !confirmedEmptyPackage;
            const inheritsUserNative = demand.targetRequirements?.find((item) => item.pluginId === root.pluginId
              && item.target === platform)?.inheritsUserNative;
            const requiredActivation = requiredDeploymentActivation(binding, live, !inheritsUserNative);
            for (const entry of live.diagnostics) {
              if (entry.code === 'codexProjectActivationUnconfirmed' && inheritsUserNative && requiredActivation === 'enabled') continue;
              const needsOwnership = live.ownership === 'unknown' && live.package !== 'absent' && live.registration !== 'absent';
              const destination = entry.severity === 'error' || (hasPackageExpectation || confirmedEmpty || confirmedEmptyPackage) && isNativeReadError(entry, needsOwnership)
                ? observation.blockers : observation.reasons!;
              destination.push({ code: entry.code, message: entry.message,
                subject: entry.code === 'hostConfigInvalid' ? entry.subject : { ...subject, ...entry.subject }, detail: entry.detail });
            }
            const legacyAntigravityPackage = live.antigravityLegacyProjectPackage;
            if (legacyAntigravityPackage?.state === 'owned') observation.reasons!.push({
              code: 'antigravityProjectPackageMigrationPending',
              message: 'Sync this plugin to finish moving it to the short Antigravity project path.',
              subject,
              detail: { reasonCode: 'antigravityProjectPackageMigrationPending', path: legacyAntigravityPackage.path },
            });
            const requiresScopeRegistration = binding.route === 'claude-marketplace' && !inheritsUserNative;
            const registration = requiresScopeRegistration ? live.scopeRegistration ?? 'unknown' : live.registration;
            if (binding.scope.kind === 'project') {
              if (binding.route === 'pi-package') {
                if (live.hostProjectTrust === 'denied') block('piProjectTrustDenied');
                if (live.hostProjectTrust === 'required' && hasPackageExpectation && registration === 'unknown') warn('piProjectTrustRequired');
              } else if (binding.route === 'codex-marketplace' && live.hostProjectTrust === 'denied') {
                block('codexProjectTrustDenied');
              } else if (binding.route === 'grok-directory' && live.hostProjectTrust === 'denied') {
                block('grokProjectAuthorizationDenied');
              }
            }
            const ownershipConflict = live.ownership === 'foreign' || live.ownership === 'shared'
              || legacyAntigravityPackage?.state === 'unconfirmed';
            if (ownershipConflict) block('deploymentOwnershipConflict');
            const missing = hasPackageExpectation && (live.package === 'absent' && packageExpectedCount > 0
              || registration === 'absent' && (packageExpectedCount > 0 || live.package === 'present')
              || live.nativePackage === 'absent');
            if (missing) {
              if (live.package === 'absent') warn('platformPackageMissing');
              if (registration === 'absent') warn('nativeRegistrationMissing');
              if (live.nativePackage === 'absent') warn('nativePackageMissing');
            }
            let inputDrift = false;
            let packageExpectationConfirmed = false;
            let projectionUnconfirmed = false;
            let componentMissing = false;
            let componentUnknown = false;
            let nativeContentDrift = false;
            let nativeContentUnconfirmed = false;
            if (hasPackageExpectation && live.package === 'present' && live.ownership === 'aw' && !missing) {
              const { projection, contentDigest } = packageProjection ?? {};
              if (platformPlacementPolicy(platform).nativeInstallCopyRoute === binding.route && live.registration === 'present') {
                nativeContentUnconfirmed = live.nativePackageIntegrity !== 'corrupted' && (!contentDigest
                  || !live.nativePackageContentDigest || live.nativePackageIntegrity === 'unverifiable');
                nativeContentDrift = live.nativePackageIntegrity === 'corrupted' || Boolean(contentDigest && live.nativePackageContentDigest
                  && contentDigest !== live.nativePackageContentDigest);
                if (nativeContentUnconfirmed && !live.diagnostics.some(({ code }) => code === 'nativePackageContentUnconfirmed')) {
                  warn('nativePackageContentUnconfirmed');
                }
                if (nativeContentDrift && !live.diagnostics.some(({ code }) => code === 'nativePackageContentDrift')) {
                  warn('nativePackageContentDrift');
                }
              }
              projectionUnconfirmed = !projection || projection.preparation !== 'complete' || !contentDigest;
              const packageInputDigest = platformPackageInputDigest(inputEvidence, projection?.components);
              inputDrift = Boolean(projection && (projection.inputDigest !== packageInputDigest
                || contentDigest && projection.contentDigest !== contentDigest));
              if (projectionUnconfirmed) warn(projection?.preparation === 'partial'
                ? 'platformPreparationPartial' : 'platformExpectationUnconfirmed');
              else if (inputDrift) {
                if (projection!.inputDigest !== packageInputDigest) warn('platformInputDrift');
                if (projection!.contentDigest !== contentDigest) warn('platformContentDrift');
              }
              componentMissing = live.components.some((component) => component.presence === 'absent');
              componentUnknown = live.components.some((component) => component.presence === 'unknown'
                && !component.reasonCodes.includes('nativePackageContentDrift'));
              if (componentMissing) warn('componentOutputMissing');
              if (componentUnknown && !nativeContentUnconfirmed) warn('componentOutputUnconfirmed');
              packageExpectationConfirmed = Boolean(!projectionUnconfirmed && projection!.inputDigest === packageInputDigest
                && projection!.components.length > 0);
              if (packageExpectationConfirmed) {
                expectedCount = Math.max(expectedCount, projection!.components.length);
                if (platform === 'pi' && !inputDrift) {
                  const roles = projection!.components.filter((component) => component.relativeOutputs.some((output) => /^agents\/[^/]+\.md$/u.test(output))
                    && live.components.some((entry) => entry.id === component.id && entry.presence === 'present' && !entry.reasonCodes.length));
                  const warning = piAgentConsumerDiagnostic(binding, live, roles.map(({ id }) => id));
                  if (warning) observation.reasons!.push(warning);
                }
              }
            }
            const confirmedPackage = packageExpectationConfirmed && !inputDrift && !nativeContentDrift && !nativeContentUnconfirmed;
            const confirmedComponents = [...(confirmedPackage ? live.components : []), ...supplements.components];
            for (const component of confirmedComponents) {
              if (component.presence === 'present' && !component.reasonCodes.length && (!currentIds || currentIds.has(component.id))) {
                deliveredIds.add(component.id);
              }
            }
            live.components.push(...supplements.components);
            currentMatches.push(Boolean(currentIds) || !dynamicUnits.size || confirmedEmpty || packageExpectationConfirmed || missing
              || !dynamicSupplementsUnconfirmed && confirmedEmptyPackage || recordedSupplements !== null && !hasPackageExpectation);
            emptyMatches.push(confirmedEmpty && !capabilityEmpty);
            capabilityEmptyMatches.push(capabilityEmpty);
            for (const entry of blockingGaps) block(entry.reasonCode);
            if (legacyAntigravityPackage?.state === 'owned' && !ownershipConflict
              && live.ownership !== 'unknown' && !blockingGaps.length) {
              states.push('drifted');
              continue;
            }

            const inactiveScope = live.registration === 'absent'
              || live.package === 'absent' && live.registration === 'not-applicable'
              || live.scopeRegistration === 'absent'
              || binding.scope.kind === 'project' && shared && live.configuration?.activation === 'absent'
              || live.consumers.every((consumer) => ['disabled', 'not-applicable'].includes(consumer.activation));
            const skippedFiles = gaps.filter((gap) => supplementInput?.kinds.includes(gap.kind) && gap.name
              && !currentIds?.has(gap.componentId ?? gap.id)
              && !expectedSupplements.some((component) => component.kind === gap.kind && component.name === gap.name));
            if (skippedFiles.length) {
              const slots = gapSupplementFiles(binding, await getDeploymentLayout(ctx, binding), skippedFiles);
              const checked = await inspectOwnedComponents({ components: slots });
              const retained = checked.components.filter((item) => item.state !== 'absent');
              if (retained.length) {
                for (const item of retained) if ('path' in item.component) {
                  observation.blockers.push(retainedOutputDiagnostic(root.pluginId, platform, binding.scope.kind, item.component.path));
                }
                states.push(retained.some((item) => item.state === 'foreign') ? 'conflict'
                  : retained.some((item) => item.state === 'error') ? 'unknown' : 'drifted');
                continue;
              }
            }
            if (onlyCapabilityGaps) {
              const supplementKey = supplementInput?.physicalKey;
              const retained = supplementKey ? inventory.flatMap(({ ownedComponent }) =>
                ownedComponent?.kind === 'owned-text-file' && ownedComponent.identity.physicalKey === supplementKey
                  && ownedComponent.identity.sourceIdentity === binding.plugin.sourceIdentity && ownedComponent.identity.pluginId === root.pluginId
                  ? [ownedComponent.path] : []) : [];
              const piRegistrationRemaining = binding.route === 'pi-package'
                && (live.registration === 'present' || live.configuration?.activation === 'enabled');
              if ((live.package === 'present' && (!shared || !inactiveScope) || piRegistrationRemaining) && live.nativeIdentity) {
                retained.push(live.nativeIdentity.sourceLocation);
              }
              if (retained.length) {
                observation.blockers.push(...retained.map((file) => retainedOutputDiagnostic(root.pluginId, platform, binding.scope.kind, file)));
                states.push(ownershipConflict ? 'conflict' : 'drifted');
                continue;
              }
            }
            if (confirmedEmpty) {
              const hiddenEmptyPi = capabilityEmpty && piProjectEmptyDeliveryObserved(binding, live);
              const piConfigUnconfirmed = capabilityEmpty && binding.route === 'pi-package' && live.configuration?.activation !== 'absent';
              states.push(ownershipConflict ? 'conflict' : live.package === 'unknown' || live.registration === 'unknown' && !hiddenEmptyPi
                || live.ownership === 'unknown' || observation.blockers.length || piConfigUnconfirmed || !inactiveScope && !hiddenEmptyPi ? 'unknown'
                : live.package === 'absent' || shared ? 'satisfied' : 'drifted');
              continue;
            }
            if (hasPackageExpectation && !missing) {
              if (registration === 'unknown') warn('nativeRegistrationUnconfirmed');
              if (requiredActivation === 'unknown') warn('nativeActivationUnconfirmed');
              if (requiredActivation === 'disabled') warn('nativeActivationDisabled');
              if (requiredActivation === 'blocked') block(binding.route === 'grok-directory'
                ? 'grokProjectAuthorizationDenied' : 'nativeActivationBlocked');
            }
            if (ownershipConflict || supplementConflict) states.push('conflict');
            else if (confirmedEmptyPackage && (live.package === 'unknown' || live.registration === 'unknown' || live.ownership === 'unknown')) states.push('unknown');
            else if (confirmedEmptyPackage && (!inactiveScope || !shared && live.package === 'present')) {
              warn('platformContentDrift');
              states.push('drifted');
            }
            else if (onlyCapabilityGaps) {
              warn('platformExpectationUnconfirmed');
              states.push('unknown');
            }
            else if (blockingGaps.length || hasPackageExpectation && registration === 'unknown') states.push('unknown');
            else if (missing) states.push('absent');
            else if (supplementUnknown || hasPackageExpectation && (live.package === 'unknown' || live.ownership === 'unknown'
              || requiredActivation === 'unknown'
              || componentUnknown || nativeContentUnconfirmed || projectionUnconfirmed)) states.push('unknown');
            else if (componentMissing || supplementMissing && !dynamicSupplementsUnconfirmed) states.push('absent');
            else if (hasPackageExpectation && ['disabled', 'blocked'].includes(requiredActivation)
              || inputDrift || supplementDrift || supplementInputDrift || nativeContentDrift) states.push('drifted');
            else if (dynamicSupplementsUnconfirmed || supplementSetUnconfirmed || hasPackageExpectation && !packageExpectationConfirmed) states.push('unknown');
            else if (!expectedCount) states.push(live.package === 'absent' && ['absent', 'not-applicable'].includes(live.registration) ? 'satisfied' : 'drifted');
            else states.push('satisfied');
          }
          observation.intentionalEmpty = emptyMatches.length === resolution.bindings.length && emptyMatches.every(Boolean);
          observation.capabilityOnlyEmpty = capabilityEmptyMatches.length === resolution.bindings.length && capabilityEmptyMatches.every(Boolean);
          observation.expectationConfirmed = currentMatches.length === resolution.bindings.length && currentMatches.every(Boolean);
          const priority = ['conflict', 'drifted', 'absent', 'unknown'] as const;
          observation.materializedContent = priority.find((state) => states.includes(state)) ?? 'satisfied';
          observation.content = priority.find((state) => state === observation.materializedContent || permissionStates.includes(state)) ?? 'satisfied';
          if (observation.content === 'satisfied' || observation.content === 'absent' || deliveredIds.size) {
            observation.installedComponentIds = [...deliveredIds];
          }
          if (nativePackage) nativePackage.skillsReady = hasReadyProviderSkills({ ...observation, installedComponentCount: deliveredIds.size });
        } catch (error) {
          rethrowFatalError(error);
          options.signal?.throwIfAborted();
          observation.content = 'unknown'; observation.blockers.push(diagnostic('nativeObservationFailed'));
        }
      }, { signal: options.signal, limit: rootReadLimit });
    } catch (error) {
      rethrowFatalError(error);
      options.signal?.throwIfAborted();
      for (const { observation } of configuredRoots) {
        observation.content = 'unknown';
        observation.blockers.push(diagnostic('nativeObservationFailed'));
      }
    } finally {
      if (demand.scope === 'user') dispatch?.resolve();
    }
    return { observations, existing: configuredRoots.flatMap((result) => result.existing), owned: configuredRoots.flatMap((result) => result.owned) };
  }, { signal: options.signal });
  return { observations: platforms.flatMap((result) => result.observations),
    existing: platforms.flatMap((result) => result.existing), owned: platforms.flatMap((result) => result.owned) };
}
function applyNativeObservation(target: ScopedObservation, native: NativeObservation): void {
  target.content = native.content;
  target.materializedContent = native.materializedContent;
  target.observation = native.content === 'satisfied' ? 'verified' : native.content === 'absent' ? 'missing' : 'unknown';
  if (native.expectedVersion) target.expectedVersion = native.expectedVersion;
  if (native.componentGaps?.length) target.componentGaps = native.componentGaps;
  if (native.installedComponentIds) {
    target.installedComponentIds = native.installedComponentIds;
    target.installedComponentCount = native.installedComponentIds.length;
  }
  if (native.installedVersion) target.installedVersion = native.installedVersion;
  if (native.deploymentObservations) {
    target.deploymentObservations = native.deploymentObservations;
    target.installedSourceContentDigest = native.deploymentObservations.find(({ after }) =>
      after.installedSourceContentDigest)?.after.installedSourceContentDigest;
  }
  if (native.deploymentExclusions) target.deploymentExclusions = native.deploymentExclusions;
  target.blockers.push(...native.blockers);
  if (native.reasons?.length) target.reasons = [...native.reasons];
  target.bindings = native.bindings;
  target.renderUnits = native.renderUnits;
  target.intentionalEmpty = native.intentionalEmpty;
  target.capabilityOnlyEmpty = native.capabilityOnlyEmpty;
  if (native.discoveryDegraded) target.discoveryDegraded = true;
}

export async function statusFromObservations(options: Omit<ReadRecoveryStatusOptions, 'context'> & {
  scope: Scope; demand: DemandSnapshot; context: ScopeContext; nativeObservations: NativeObservation[];
  extraObserved?: RecoveryStatus['extraObserved'];
  nativeReadErrors?: RecoveryDiagnostic[];
  portableCoverage?: boolean;
  portableInstalled?: PortableExtraObservation[];
  portableReads?: PortableObservationReads;
}): Promise<RecoveryStatus> {
  options.signal?.throwIfAborted();
  const { demand } = options;
  const errors: RecoveryDiagnostic[] = [...demand.errors, ...(options.nativeReadErrors ?? [])];
  let selection: RecoveryStatus['selection'];
  try { selection = selectAgents({ preferences: demand.preferences, targets: options.targets }); }
  catch {
    selection = { agents: [], origin: 'none', preferences: demand.preferences.state };
    errors.push(diagnostic('targetSelectionInvalid'));
  }
  const inventory: RecoveryStatus['inventory'] = demand.roots === null ? null : [];
  for (const root of demand.roots ?? []) {
    options.signal?.throwIfAborted();
    const blockers = root.blockers.map(diagnostic);
    if (root.plugin) {
      try {
        const closure = !demand.targetRequirements && root.plugin.manifest.dependencies?.length
          ? resolvePluginMetaDependencyClosure(demand.plugins.filter((plugin) => plugin.sourceId === root.sourceId), [root.plugin.manifest.name])
          : [root.plugin];
        for (const plugin of closure) {
          const support = checkAwCapabilitySupport(plugin.manifest.requires?.aw.capabilities ?? [], IMPLEMENTED_AW_CAPABILITIES);
          if (!support.supported) blockers.push({ ...diagnostic('awCapabilityUnsupported'), pluginId: plugin.pluginId,
            subject: { pluginId: plugin.pluginId, sourceId: plugin.sourceId ?? root.sourceId, scope: options.scope },
            ...(support.missing.length === 1 && support.missing[0] === 'aw.plugin-recovery.v2'
              ? { detail: { reasonCode: 'legacyPluginRecoveryCapability' } } : {}) });
        }
      } catch { blockers.push(diagnostic('dependencyContractInvalid')); }
    }
    if (!selection.agents.length) blockers.push(diagnostic('localTargetsRequired'));
    const targetResults: ScopedObservation[] = [];
    for (const agent of selection.agents) {
      if (demand.targetRequirements && !demand.targetRequirements.some((item) => item.pluginId === root.pluginId && item.target === agent)) continue;
      options.signal?.throwIfAborted();
      const delivery = root.plugin ? resolveDelivery(root.plugin.manifest, agent, options.scope) ?? null : null;
      const target: ScopedObservation = { pluginId: root.pluginId, agent, scope: options.scope, delivery,
        execution: 'not-run', observation: 'unknown', content: 'unknown', blockers: blockers.map((blocker) =>
          blocker.subject ? { ...blocker, subject: { ...blocker.subject, target: agent } } : blocker),
        requiredBy: [root.pluginId], relation: 'root',
        ...(root.plugin?.manifest.version ? { expectedVersion: root.plugin.manifest.version } : {}) };
      const native = options.nativeObservations.find((entry) => entry.pluginId === root.pluginId && entry.platform === agent);
      let portableSkills: PortableTarget[] | undefined;
      if (options.portableProjectCopies?.has(root.pluginId) && delivery?.kind === 'agent-skills' && root.plugin?.catalogLogicalIdentity
        && options.portableReads && options.portableCoverage && !blockers.length
        && (!options.planningDetails || options.planningDetails.has(root.pluginId))
        && !options.portableInstalled?.some((item) => item.pluginId === root.pluginId && item.agent === agent)) {
        const source = demand.catalogOperationContext?.catalog.sources.find((entry) => entry.sourceId === root.sourceId)?.resolution;
        portableSkills = await inspectStaticPortableCopy(root.plugin, options.context, options.portableReads, source,
          options.catalogReadScope).catch(() => undefined);
        options.signal?.throwIfAborted();
      }
      if (!delivery && root.plugin && !blockers.length) target.blockers.push(diagnostic('deliveryUnsupported'));
      if (native || delivery?.kind === 'native') {
        if (native) {
          applyNativeObservation(target, native);
          errors.push(...native.blockers.filter((entry) => isNativeReadError(entry))
            .map((entry) => ({ ...entry, pluginId: root.pluginId })));
        } else {
          target.blockers.push(diagnostic('nativeObservationUnavailable'));
          errors.push({ ...diagnostic('nativeObservationUnavailable'), pluginId: root.pluginId });
        }
      } else if (portableSkills) {
        const conflicts = portableSkills.filter((skill) => skill.blocker);
        target.blockers.push(...conflicts.map((skill) => diagnostic(skill.blocker!)));
        target.content = conflicts.length ? 'conflict' : 'absent';
      } else if (delivery?.kind === 'agent-skills' && (!options.planningDetails || options.planningDetails.has(root.pluginId))) {
        try {
          const portable = await inspectPortableRecovery({ scope: options.scope, context: options.context,
            selector: root.pluginId, agents: [agent as import('../portable/recovery-layout.js').PortableAgent], env: options.env, signal: options.signal,
            cliVersion: options.cliVersion ?? '0.0.0', catalogOperationContext: demand.catalogOperationContext,
            excludedPluginIds: demand.userProviders?.[agent]?.filter((id) => id !== root.pluginId) }, options.catalogReadScope, options.portableReads);
          options.signal?.throwIfAborted();
          const plugin = root.plugin;
          const activeConfig = plugin && demand.preferences.state === 'valid'
            && resolveActiveConfigPlatforms(root.pluginId, plugin.manifest, demand.preferences).includes(agent);
          const blockers = portable.blockers.filter((code) => code !== 'previousDeploymentRetained'
            && (activeConfig || !isConfigDiagnostic({ code }))).map((code) => portablePreparationDiagnostic(portable, diagnostic(code),
            agent as import('../portable/recovery-layout.js').PortableAgent));
          const dependencyConfigBlocked = blockers.some((issue) => isConfigDiagnostic(issue) && issue.subject?.pluginId !== root.pluginId);
          target.blockers.push(...(dependencyConfigBlocked ? blockers.filter((issue) => !isConfigDiagnostic(issue)) : blockers));
          // A dependency can fail preparation before the root's own configuration is read.
          if (plugin && dependencyConfigBlocked) {
            const subject = { pluginId: root.pluginId, target: agent, scope: options.scope };
            try {
              const config = await resolveArtifactRenderConfig({ pluginName: plugin.manifest.name, sourceId: plugin.sourceId ?? root.sourceId,
                sourceIdentity: plugin.sourceIdentity, logicalIdentity: plugin.catalogLogicalIdentity, manifest: plugin.manifest,
                platform: agent, scope: options.scope, cwd: options.context.executionCwd, env: options.context.env,
                referencePlugins: demand.plugins, catalogReadScope: options.catalogReadScope });
              target.blockers.push(...configStatusDiagnostics(config.issues).map((issue) => ({ ...issue, subject })));
            } catch (error) {
              options.signal?.throwIfAborted();
              target.blockers.push({ ...configReadDiagnostic(error), subject });
            }
          }
          target.intentionalEmpty = portable.intentionalEmpty;
          if (portable.policyNotices?.length) target.reasons = [...target.reasons ?? [], ...portable.policyNotices];
          const gaps = (portable.unmet ?? []).filter((gap) => gap.agent === agent);
          const blockingGap = gaps.some((gap) => !isDeliveryCapabilityGap(gap));
          if (gaps.length) target.componentGaps = gaps;
          if (blockingGap && !target.blockers.some((entry) => entry.code === 'portableComponentsUnmet')) target.blockers.push(diagnostic('portableComponentsUnmet'));
          const observed = portable.targets.filter((entry) => entry.agent === agent && entry.providerPluginId === root.pluginId);
          const verifiedStatic = observed.length > 0 && observed.every((entry) => entry.staticInputConfirmed);
          if (verifiedStatic) {
            target.blockers = target.blockers.filter((entry) => entry.code !== 'needs-preparation');
          }
          if (observed.some((entry) => entry.ownership === 'aw' && (entry.inputDrift
            || entry.disposition === 'write' && entry.observation === 'drifted' && entry.contentState === 'stale'))) {
            (target.reasons ??= []).push({ ...diagnostic('platformInputDrift'),
              subject: { pluginId: root.pluginId, target: agent, scope: options.scope } });
          }
          if (!portable.globalBlockers?.length) {
            const installed = observed.filter((entry) => entry.ownership === 'aw' && !entry.blocker
              && ['satisfied', 'drifted'].includes(entry.observation) && entry.contentState !== 'damaged');
            if (installed.length || observed.every((entry) => entry.disposition === 'retain'
              || entry.observation === 'satisfied' || entry.observation === 'absent')) {
              target.installedComponentCount = installed.length;
              if (installed.every((entry) => entry.componentId)) target.installedComponentIds = installed.map((entry) => entry.componentId!);
            }
          }
          target.blockers.push(...observed.flatMap((entry) => entry.disposition === 'retain'
            ? [retainedOutputDiagnostic(entry.providerPluginId, agent, options.scope, entry.physicalPath, `skill.${entry.skill}`)]
            : entry.blocker ? [diagnostic(entry.blocker)] : []));
          const confirmed = verifiedStatic ? !target.blockers.length : !portable.blockers.length;
          target.content = (['conflict', 'drifted', 'absent', 'unknown'] as const)
            .find((state) => observed.some((entry) => entry.observation === state))
            ?? (confirmed && (observed.length || portable.intentionalEmpty || gaps.length && !blockingGap) ? 'satisfied' : 'unknown');
          if (observed.length === 0 && portable.blockers.includes('needs-preparation') && options.portableCoverage === true
            && options.portableInstalled && !options.portableInstalled.some((item) => item.pluginId === root.pluginId && item.agent === agent)) {
            target.content = 'absent'; target.blockers = target.blockers.filter((item) => item.code !== 'needs-preparation');
          }
          if ((blockingGap || observed.some((entry) => entry.disposition === 'retain')) && target.content !== 'conflict') target.content = 'unknown';
          portableSkills = observed;
          target.backend = observed.map((entry) => ({ skill: entry.skill, agent: entry.agent,
            ownership: entry.ownership, observation: entry.observation, associatedAgents: entry.associatedAgents }));
          if (target.blockers.some((entry) => !isConfigDiagnostic(entry) && isTargetObservationReadError(entry))) {
            errors.push({ ...diagnostic('portableObservationFailed'), pluginId: root.pluginId });
          }
        } catch (error) {
          rethrowFatalError(error);
          options.signal?.throwIfAborted();
          target.blockers.push(diagnostic('portableObservationFailed'));
          errors.push({ ...diagnostic('portableObservationFailed'), pluginId: root.pluginId });
        }
      }
      if (agent === 'generic') {
        const logicalIdentity = root.plugin?.catalogLogicalIdentity
          ?? (demand.intent.state === 'valid' ? demand.intent.value.sources[root.sourceId]?.logicalIdentity : undefined);
        const retained = (options.portableInstalled ?? []).filter((item) => item.pluginId === root.pluginId
          && item.agent === agent && item.logicalIdentity === logicalIdentity);
        const sourceIdentity = root.plugin?.sourceIdentity;
        if (logicalIdentity && (portableSkills || retained.length)) {
          const scope = options.scope === 'project' ? { kind: 'project' as const, projectRoot: options.context.projectRoot! } : { kind: 'user' as const };
          await recordPortableEvidence({ cwd: options.context.executionCwd, env: options.context.env, signal: options.signal }, scope,
            { pluginId: root.pluginId, sourceId: root.sourceId, version: root.plugin?.manifest.version ?? '0.0.0' },
            target, portableSkills ?? [], retained, logicalIdentity, sourceIdentity, options.portableReads);
        }
      }
      if (agent === 'generic' && demand.targetRequirements && !delivery && !target.deploymentObservations?.length) continue;
      const dynamicExpectationConfirmed = delivery?.kind === 'native' && options.nativeObservations.some((entry) =>
        entry.pluginId === root.pluginId && entry.platform === delivery.platform && (entry.intentionalEmpty === true || entry.expectationConfirmed === true));
      if (delivery?.kind === 'native' && root.plugin?.manifest.artifacts && !dynamicExpectationConfirmed) {
        if (target.content === 'satisfied' || target.content === 'absent') target.content = 'unknown';
        if (target.content === 'unknown' && !target.reasons?.some((entry) => entry.code === 'dynamicExpectationUnconfirmed')) {
          target.reasons = [...target.reasons ?? [], diagnostic('dynamicExpectationUnconfirmed')];
        }
      }
      if (target.content === 'satisfied' && !target.blockers.length && target.installedComponentCount === 0
        && target.componentGaps?.some((gap) => gap.providerPluginId === target.pluginId) && target.componentGaps.every(isDeliveryCapabilityGap)) {
        target.satisfaction = 'not-applicable';
        target.capabilityOnlyEmpty = true;
      }
      target.observation = target.content === 'satisfied' ? 'verified'
        : target.content === 'absent' ? 'missing' : 'unknown';
      targetResults.push(target);
    }
    inventory!.push({ pluginId: root.pluginId, source: root.sourceId, sourceState: root.sourceState,
      blockers, targetResults });
  }
  const counts = { blocked: 0, unconfirmed: 0, pending: 0, ready: 0 };
  let definiteFailure = false;
  let uncertain = inventory === null;
  for (const root of inventory ?? []) {
    const targets = root.targetResults;
    if (root.blockers.length || targets.some((target) => target.blockers.length || target.content === 'conflict'
      || target.delivery === null)) { counts.blocked++; }
    else if (!targets.length || targets.some((target) => target.content === 'unknown')) {
      counts.unconfirmed++; uncertain = true;
    } else if (targets.some((target) => target.content === 'absent' || target.content === 'drifted')) counts.pending++;
    else counts.ready++;
    if (!targets.length || root.blockers.some((entry) => !/^(?:pluginUnavailable|sourceMissing|sourceIdentityMismatch)$/u.test(entry.code))) {
      uncertain = true;
    }
    if (root.blockers.some((entry) => /^(?:pluginUnavailable|sourceMissing|sourceIdentityMismatch)$/u.test(entry.code))) {
      definiteFailure = true;
    }
    for (const target of targets) {
      if (target.content === 'absent' || target.content === 'drifted' || target.content === 'conflict'
        || target.blockers.some((entry) => entry.code === 'deliveryUnsupported')) {
        definiteFailure = true;
      } else if (target.blockers.some((entry) => entry.code === 'awCapabilityUnsupported')) definiteFailure = true;
      else if (target.content === 'unknown' || target.observation === 'unknown' || target.blockers.length) uncertain = true;
    }
  }
  const allSatisfied = definiteFailure ? false : uncertain ? null : true;
  options.signal?.throwIfAborted();
  return { schemaVersion: 1, kind: 'aw-recovery-status', scope: options.scope, ok: errors.length === 0,
    intent: { state: demand.intent.state, ...('digest' in demand.intent ? { digest: demand.intent.digest } : {}) },
    selection, inventory, scopedObservations: inventory?.flatMap((root) => root.targetResults) ?? [], extraObserved: options.extraObserved ?? [],
    coverage: { native: (options.nativeReadErrors?.length ?? 0) === 0, portable: options.portableCoverage ?? true },
    counts, allSatisfied, inSync: aggregateConvergence(allSatisfied, (options.extraObserved?.length ?? 0) > 0 ? 'present' : options.portableCoverage === false ? 'unknown' : 'absent'), errors };
}

export async function readScopedRecoveryStatus(options: ReadRecoveryStatusOptions & {
  scope: Scope;
  onDemand?: (demand: DemandSnapshot) => string[] | undefined;
  onNativeStatus?: (status: RecoveryStatus, demand: DemandSnapshot) => void | Promise<void>;
  ownerInventoryOverride?: CatalogSourceReferenceInventory;
}): Promise<RecoveryStatus> {
  options.signal?.throwIfAborted();
  options = { ...options, catalogReadScope: options.catalogReadScope ?? new CatalogPreparationReadScope(options) };
  const context = await createScopeContext({ scope: options.scope, cwd: options.cwd, env: options.env, readOnly: true });
  try {
    options.signal?.throwIfAborted();
    const demand = options.demandOverride ?? await readDemand({ scope: options.scope, cwd: context.executionCwd, env: context.env,
      catalogOperationContext: options.catalogOperationContext, catalogContextMode: options.catalogContextMode,
      signal: options.signal, catalogReadScope: options.catalogReadScope });
    options.signal?.throwIfAborted();
    options.onDemand?.(demand);
    options.signal?.throwIfAborted();
    const inventoryPlatforms: InventoryPlatformScope = options.targets
      ? NATIVE_PLATFORM_TARGETS.filter((platform) => options.targets!.includes(platform))
      : 'all';
    const ownerInventory = options.nativeObservations ? { references: [], errors: [] }
      : options.ownerInventoryOverride ?? await measureRecoveryPerformanceStage(options, 'status.inventory', () => inventoryCatalogSourceReferences({ cwd: context.executionCwd, env: context.env, scope: options.scope,
        platforms: inventoryPlatforms,
        knownPluginNames: demand.plugins.map((plugin) => plugin.manifest.name), collectPathEvidence: false,
        observationPlugins: options.observationPlugins }));
    options.signal?.throwIfAborted();
    const candidates = ownerInventory.references.filter((entry) => entry.scope === options.scope
      && entry.sourceId && entry.pluginName && isPlatformTarget(entry.platform) && entry.platform !== 'generic'
      && (!options.observationPlugins || options.observationPlugins.has(`${entry.sourceId}/${entry.pluginName}`)
        || options.observationPlugins.has(entry.pluginName))
      && (!options.targets || options.targets.includes(entry.platform)));
    const portableReads = new PortableObservationReads();
    const portableExtra = options.targets && !options.targets.includes('generic') ? { targets: [], complete: true }
      : await inspectPortableExtraInstalled({
        scope: options.scope, context, env: context.env, signal: options.signal, reads: portableReads, plugins: options.observationPlugins ?? options.planningDetails,
      });
    options.signal?.throwIfAborted();
    const sourceCandidates = [...candidates, ...portableExtra.targets.flatMap((target) => {
      if (demand.preferences.state !== 'valid' || !demand.preferences.value.targets.includes(target.agent)) return [];
      if (options.observationPlugins && !options.observationPlugins.has(target.pluginId)
        && !options.observationPlugins.has(parsePluginId(target.pluginId).pluginName)) return [];
      const { sourceId, pluginName } = parsePluginId(target.pluginId);
      return [{ sourceId, pluginName }];
    })];
    const observedPlugins = new Map(demand.plugins.map((plugin) => [plugin.pluginId, plugin]));
    const catalog = demand.catalogOperationContext;
    const catalogSources = options.catalogSources ?? new Map<string, CatalogOperationContext['catalog']['sources'][number]>();
    for (const source of catalog?.catalog.sources ?? []) if (!catalogSources.has(source.sourceId)) catalogSources.set(source.sourceId, source);
    if (sourceCandidates.some((entry) => !observedPlugins.has(`${entry.sourceId}/${entry.pluginName}`))) {
      try {
        const missing = [...new Set(sourceCandidates.map((entry) => entry.sourceId!))].filter((id) => !catalogSources.has(id));
        if (missing.length) {
          const config = await readCatalogSourcesConfigSnapshot(context.env);
          const configured = new Set(config.config.sources.map((source) => source.id));
          const sourceIds = missing.filter((id) => configured.has(id));
          if (sourceIds.length) {
            const additional = await resolvePartialCatalogOperationContext({ env: context.env, signal: options.signal,
              configSnapshot: config, sourceIds }, options.catalogReadScope);
            for (const source of additional.catalog.sources) catalogSources.set(source.sourceId, source);
          }
        }
      }
      catch (error) {
        rethrowFatalError(error);
        options.signal?.throwIfAborted();
      }
      for (const candidate of sourceCandidates) {
        const pluginId = `${candidate.sourceId}/${candidate.pluginName}`;
        if (observedPlugins.has(pluginId)) continue;
        const source = catalogSources.get(candidate.sourceId!)?.resolution;
        if (!source?.manifest.entries.some((entry) => entry.name === candidate.pluginName)) continue;
        // Configuration references need the retained plugin's dependency closure as well as its own manifest.
        let dependencyEntries: Array<{ name: string }>;
        try { dependencyEntries = resolvePluginDependencyClosure(source.manifest.entries, [candidate.pluginName!]); }
        catch { dependencyEntries = [{ name: candidate.pluginName! }]; }
        for (const { name } of dependencyEntries) {
          const id = `${source.sourceId}/${name}`;
          if (observedPlugins.has(id)) continue;
          try {
            const plugin = await CatalogPreparationReadScope.readManifest(options.catalogReadScope, source, name);
            Object.assign(plugin, { pluginId: id, sourceId: source.sourceId, sourceIdentity: source.sourceIdentity,
              catalogLogicalIdentity: source.logicalIdentity });
            observedPlugins.set(id, plugin);
          } catch (error) {
            rethrowFatalError(error);
            options.signal?.throwIfAborted();
          }
        }
      }
    }
    let selectedAgents: AgentId[] = [];
    try { selectedAgents = selectAgents({ preferences: demand.preferences, targets: options.targets }).agents; }
    catch { /* The status result reports invalid strong state without extending observations. */ }
    // Keep old owners in the residual/cleanup inventory. Only bind a current
    // manifest for native observation when the recorded identity is compatible.
    // Older Native owners may omit the source identity; keep their existing observation path.
    const currentCandidates = candidates.filter((candidate) => {
      const plugin = observedPlugins.get(`${candidate.sourceId}/${candidate.pluginName}`);
      return plugin && (!candidate.sourceIdentity || candidate.sourceIdentity === plugin.sourceIdentity);
    });
    const observationDemand: DemandSnapshot = { ...demand, plugins: [...observedPlugins.values()],
      roots: [...new Map([...(demand.roots ?? []), ...currentCandidates.flatMap((candidate) => {
        const pluginId = `${candidate.sourceId}/${candidate.pluginName}`;
        const plugin = observedPlugins.get(pluginId);
        return plugin ? [{ pluginId, sourceId: candidate.sourceId!, plugin, sourceState: 'ready' as const, blockers: [] }] : [];
      })].map((root) => [root.pluginId, root])).values()],
      targetRequirements: demand.targetRequirements ? [...demand.targetRequirements,
        ...currentCandidates.map((entry) => ({ pluginId: `${entry.sourceId}/${entry.pluginName}`, target: entry.platform as PlatformName }))] : undefined };
    const adapters = options.nativeObservations ? { observations: [], existing: [], owned: [] }
      : await withStatusNativeQueries({ ...options, targets: [...new Set([...selectedAgents, ...candidates.map((entry) => entry.platform!)])] },
        (nativeOptions) => readAdapterObservations(nativeOptions, context, observationDemand, candidates));
    const retainedObservations = await observeRetainedNativePackages(options, context, candidates,
      new Set(adapters.observations.flatMap((observation) => observation.deploymentObservations?.map(({ bindingId }) => bindingId) ?? [])));
    const roots = new Set(demand.roots?.map((root) => root.pluginId) ?? []);
    const queue = [...(demand.roots ?? []).map((root) => root.plugin).filter((plugin) => plugin !== undefined)];
    const byId = new Map(demand.plugins.map((plugin) => [plugin.pluginId, plugin]));
    while (queue.length) {
      const plugin = queue.shift()!;
      for (const name of plugin.manifest.dependencies ?? []) {
        const id = `${plugin.sourceId}/${name}`;
        if (roots.has(id)) continue;
        roots.add(id);
        const dependency = byId.get(id);
        if (dependency) queue.push(dependency);
      }
    }
    const expected = (pluginId: string, agent: AgentId | null): boolean => {
      if (demand.preferences.state === 'valid' && demand.preferences.value.exclusions.some(({ plugin, target }) =>
        plugin === pluginId && target === agent)) return false;
      return demand.targetRequirements
        ? demand.targetRequirements.some((item) => item.pluginId === pluginId && item.target === agent)
        : roots.has(pluginId) && agent !== null && demand.preferences.state === 'valid' && demand.preferences.value.targets.includes(agent);
    };
    const nativeExtraObserved: RecoveryStatus['extraObserved'] = adapters.owned
      .filter((entry) => !expected(entry.pluginId, entry.agent))
      .map((entry) => ({ ...entry,
        expectedVersion: adapters.observations.find((item) => item.pluginId === entry.pluginId && item.platform === entry.agent)?.expectedVersion,
        installedVersion: adapters.observations.find((item) => item.pluginId === entry.pluginId && item.platform === entry.agent)?.installedVersion,
        delivery: { kind: 'native', platform: entry.agent as PlatformName },
        observation: 'unknown', content: 'unknown', blockers: adapters.observations.find((observation) =>
          observation.pluginId === entry.pluginId && observation.platform === entry.agent)?.blockers.filter(isConfigDiagnostic),
        deploymentObservations: adapters.observations.find((observation) =>
          observation.pluginId === entry.pluginId && observation.platform === entry.agent)?.deploymentObservations }));
    const inventoryOwned = candidates.flatMap((entry) => {
      // A verified Antigravity copy remains a native retirement candidate when
      // its AW source is gone. Execution still verifies the live registration;
      // the copy is not an owned filesystem output or AW source authority.
      const nativeCopy = entry.platform === 'antigravity' && entry.scope === 'user'
        && entry.kind === 'namespacedMarketplace' && entry.recoveryCandidate?.evidence === 'verified'
        && entry.recoveryCandidate.binding.route === 'antigravity-cli';
      const shared = platformPlacementPolicy(entry.platform as PlatformName).packageLayout === 'shared-user-package';
      const pluginId = `${entry.sourceId}/${entry.pluginName}`;
      const source = catalogSources.get(entry.sourceId!)?.resolution;
      // With no usable Catalog entry, native observation cannot resolve a normal
      // deployment. Keep scoped marketplace residue visible using local evidence,
      // without inventing ownership/activation or treating inherited current
      // packages as separate project installations.
      const sharedResidue = shared && !observedPlugins.has(pluginId)
        && (!source || !source.manifest.entries.some((item) => item.name === entry.pluginName))
        && (entry.kind === 'namespacedMarketplace' || entry.ownedComponent !== undefined);
      return nativeCopy || sharedResidue || entry.ownedComponent && !shared
        ? [{ pluginId, agent: entry.platform as PlatformName, scope: options.scope }] : [];
    });
    for (const entry of inventoryOwned) {
      if (!expected(entry.pluginId, entry.agent) && !nativeExtraObserved.some((target) => target.pluginId === entry.pluginId && target.agent === entry.agent)) {
        const current = currentCandidates.some((candidate) => `${candidate.sourceId}/${candidate.pluginName}` === entry.pluginId
          && candidate.platform === entry.agent);
        nativeExtraObserved.push({ ...entry, delivery: { kind: 'native', platform: entry.agent }, observation: 'unknown', content: 'unknown',
          ...(current ? { blockers: adapters.observations.find((observation) => observation.pluginId === entry.pluginId && observation.platform === entry.agent)?.blockers.filter(isConfigDiagnostic) } : {}) });
      }
    }
    for (const retained of retainedObservations) {
      const residue = nativeExtraObserved.find(({ pluginId, agent }) => pluginId === retained.pluginId && agent === retained.agent);
      if (residue) {
        residue.deploymentObservations = retained.deploymentObservations;
        residue.installedVersion = retained.installedVersion;
      }
    }
    const retainedProjectPackages: NonNullable<RecoveryStatus['retainedProjectPackages']> = [];
    for (const entry of candidates) {
      const component = entry.ownedComponent;
      const recovery = entry.recoveryCandidate;
      if (component?.kind !== 'owned-directory' || recovery?.evidence !== 'verified' || component.identity.scope !== options.scope
        || component.identity.sourceId !== entry.sourceId || component.identity.sourceIdentity !== entry.sourceIdentity
        || component.identity.platform !== entry.platform || component.identity.pluginId !== `${entry.sourceId}/${entry.pluginName}`
        || component.identity.physicalKey !== recovery.binding.physicalKey) continue;
      const pluginId = component.identity.pluginId!;
      const agent = entry.platform as PlatformName;
      const sourceIdentity = recovery.binding.plugin.sourceIdentity;
      if (platformPlacementPolicy(agent).packageLayout !== 'shared-user-package') {
        const location = recovery.binding.scope;
        if (location.kind !== 'project' || location.projectRoot !== context.projectRoot
          || adapters.existing.some((target) => target.pluginId === pluginId && target.agent === agent
            && target.nativePackage?.sourceIdentity === sourceIdentity)) continue;
        const source = catalogSources.get(entry.sourceId!)?.resolution;
        let dependencies: string[] | null = null;
        if (source?.sourceIdentity === sourceIdentity && source.manifest.entries.some((plugin) => plugin.name === entry.pluginName)) {
          try {
            dependencies = resolvePluginDependencyClosure(source.manifest.entries, [entry.pluginName!])
              .filter((plugin) => plugin.name !== entry.pluginName).map((plugin) => `${entry.sourceId}/${plugin.name}`);
          } catch { /* An unavailable closure retains only same-source candidates. */ }
        }
        retainedProjectPackages.push({ pluginId, agent, scope: 'project', dependencies,
          nativePackage: { sourceIdentity, skillsReady: false } });
        continue;
      }
      if (observedPlugins.get(pluginId)?.sourceIdentity === component.identity.sourceIdentity) continue;
      nativeExtraObserved.push({ pluginId, agent, scope: component.identity.scope,
        delivery: { kind: 'native', platform: agent }, observation: 'unknown', content: 'unknown',
        backend: { retainedPackage: true, ownedComponents: [{ ...component, state: 'present' }] } });
    }
    const portableObserved: RecoveryStatus['extraObserved'] = [];
    const portableResidue = new Map<string, PortableExtraObservation[]>();
    for (const item of portableExtra.targets) {
      const sourceId = parsePluginId(item.pluginId).sourceId!;
      const expectedIdentity = observedPlugins.get(item.pluginId)?.catalogLogicalIdentity
        ?? (demand.intent.state === 'valid' ? demand.intent.value.sources[sourceId]?.logicalIdentity : undefined);
      if (expected(item.pluginId, item.agent) && item.logicalIdentity === expectedIdentity) continue;
      const key = JSON.stringify([item.pluginId, item.agent, item.logicalIdentity]);
      const group = portableResidue.get(key);
      if (group) group.push(item);
      else portableResidue.set(key, [item]);
    }
    for (const installed of portableResidue.values()) {
      const entry = installed[0]!;
      const plugin = observedPlugins.get(entry.pluginId);
      const current = plugin?.catalogLogicalIdentity !== undefined && plugin.catalogLogicalIdentity === entry.logicalIdentity;
      let blockers: RecoveryDiagnostic[] = [];
      if (current && (!options.planningDetails || options.planningDetails.has(entry.pluginId))
        && demand.preferences.state === 'valid'
        && (!options.observationPlugins || options.observationPlugins.has(entry.pluginId)
          || options.observationPlugins.has(parsePluginId(entry.pluginId).pluginName))
        && resolveActiveConfigPlatforms(entry.pluginId, plugin.manifest, demand.preferences).includes(entry.agent)) {
        try {
          const config = await resolveArtifactRenderConfig({ pluginName: plugin.manifest.name, sourceId: plugin.sourceId,
            sourceIdentity: plugin.sourceIdentity, logicalIdentity: plugin.catalogLogicalIdentity, manifest: plugin.manifest,
            platform: entry.agent, scope: options.scope, cwd: context.executionCwd, env: context.env, referencePlugins: [...observedPlugins.values()] });
          blockers = configStatusDiagnostics(config.issues);
        } catch (error) {
          options.signal?.throwIfAborted();
          blockers = [configReadDiagnostic(error)];
        }
        blockers = blockers.map((blocker) => ({ ...blocker, subject: { pluginId: entry.pluginId, target: entry.agent, scope: options.scope } }));
      }
      const observation = installed.every((skill) => skill.observation === 'verified') ? 'verified' : 'unknown';
      const content = installed.some((skill) => skill.content === 'drifted') ? 'drifted'
        : observation === 'verified' ? 'satisfied' : 'unknown';
      const target: ScopedObservation = { pluginId: entry.pluginId, agent: entry.agent, scope: options.scope,
        delivery: { kind: 'agent-skills', provider: 'aw', agentId: 'generic' }, observation, content,
        blockers, requiredBy: [], execution: 'not-run', backend: { logicalIdentity: entry.logicalIdentity } };
      const scope = options.scope === 'project' ? { kind: 'project' as const, projectRoot: context.projectRoot! } : { kind: 'user' as const };
      const sourceIdentity = current ? plugin.sourceIdentity : undefined;
      await recordPortableEvidence({ cwd: context.executionCwd, env: context.env, signal: options.signal }, scope,
        { pluginId: entry.pluginId, sourceId: parsePluginId(entry.pluginId).sourceId!, version: current ? plugin.manifest.version : '0.0.0' },
        target, [], installed, entry.logicalIdentity, sourceIdentity, portableReads);
      portableObserved.push(target);
    }
    const extraObserved = [...nativeExtraObserved, ...portableObserved];
    const relevantErrors = ownerInventory.errors.filter((error) => {
      const relevance = error.relevance;
      if (relevance.global) return true;
      if (options.targets && relevance.platform && !options.targets.includes(relevance.platform)) return false;
      if (!options.observationPlugins) return true;
      if (!relevance.pluginName && !relevance.sourceId) return true;
      return [...options.observationPlugins].some((id) => {
        const parsed = parsePluginId(id);
        const plugin = observedPlugins.get(id);
        return (!relevance.sourceId || !parsed.sourceId || relevance.sourceId === parsed.sourceId)
          && (!relevance.pluginName || relevance.pluginName === parsed.pluginName
            || relevance.componentName && plugin?.manifest.extensions?.agents?.some((agent) => agent.name === relevance.componentName));
      });
    });
    const result = await statusFromObservations({ ...options, context, demand,
      nativeObservations: options.nativeObservations ?? adapters.observations, extraObserved,
      portableCoverage: portableExtra.complete, portableInstalled: portableExtra.targets, portableReads,
      nativeReadErrors: [
        ...relevantErrors.map(inventoryRecoveryDiagnostic),
        ...adapters.observations.flatMap((entry) => entry.blockers.filter((error) => isNativeReadError(error))),
      ] });
    const scoped = result.scopedObservations!;
    const covered = new Set(scoped.map((target) => providerKey(target.agent, target.scope, target.pluginId)));
    for (const native of adapters.observations) {
      const id = providerKey(native.platform, options.scope, native.pluginId);
      if (covered.has(id)) continue;
      const target: ScopedObservation = { pluginId: native.pluginId, agent: native.platform, scope: options.scope,
        delivery: { kind: 'native', platform: native.platform }, execution: 'not-run', observation: 'unknown', blockers: [], requiredBy: [] };
      applyNativeObservation(target, native);
      scoped.push(target);
      covered.add(id);
    }
    for (const retained of retainedObservations) {
      const sameSource = !observedPlugins.has(retained.pluginId) || retained.bindings?.every(({ plugin }) =>
        plugin.sourceIdentity === observedPlugins.get(retained.pluginId)?.sourceIdentity);
      if (!sameSource) continue;
      const existing = scoped.find((target) => target.pluginId === retained.pluginId && target.agent === retained.agent);
      if (!existing) scoped.push(retained);
      else if (!existing.deploymentObservations?.length) {
        existing.bindings = retained.bindings;
        existing.deploymentObservations = retained.deploymentObservations;
        existing.installedVersion = retained.installedVersion;
        existing.installedComponentIds = retained.installedComponentIds;
        existing.installedComponentCount = retained.installedComponentCount;
      }
    }
    result.coverage.requestComplete = result.coverage.native && result.coverage.portable;
    result.coverage.native &&= relevantErrors.length === 0;
    // The project scan includes User Intent. Demand accounts for its effect on
    // shared providers, while this loop attributes failures to local outputs.
    const userIntentPath = options.scope === 'project' && relevantErrors.some((error) => error.kind === 'lifecycleIntentRead')
      ? await resolveIntentPath({ ...options, scope: 'user' }) : undefined;
    const targetErrors = relevantErrors.filter((error) => !(userIntentPath && error.kind === 'lifecycleIntentRead'
      && error.recoveryPath === userIntentPath));
    for (const target of scoped) {
      for (const error of targetErrors) {
        const relevance = error.relevance;
        const identity = parsePluginId(target.pluginId);
        if (!relevance.global && (relevance.platform && relevance.platform !== target.agent
          || relevance.sourceId && relevance.sourceId !== identity.sourceId
          || relevance.scope && relevance.scope !== target.scope
            && !(relevance.scope === 'user' && target.scope === 'project' && platformPlacementPolicy(target.agent).packageLayout === 'shared-user-package')
          || relevance.projectLocationKey && relevance.projectLocationKey !== context.projectKey
          || relevance.pluginName && relevance.pluginName !== identity.pluginName
            && !(relevance.componentName && observedPlugins.get(target.pluginId)?.manifest.extensions?.agents?.some((agent) => agent.name === relevance.componentName)))) continue;
        target.blockers.push(inventoryRecoveryDiagnostic(error));
        if (target.content === 'satisfied') { target.content = 'unknown'; target.observation = 'unknown'; }
      }
    }
    // Installed-current evidence must not bind a retained old Catalog's Skill to
    // the new source. Unresolved sources remain observable, and ownedTargets
    // below still keeps every exact residual for cleanup.
    const portableCurrent = (target: PortableExtraObservation): boolean => {
      const identity = observedPlugins.get(target.pluginId)?.catalogLogicalIdentity
        ?? catalogSources.get(parsePluginId(target.pluginId).sourceId!)?.resolution?.logicalIdentity;
      return identity === undefined || target.logicalIdentity === identity;
    };
    result.existingTargets = [
      ...adapters.existing,
      ...portableExtra.targets.filter(portableCurrent).map((target) => ({ pluginId: target.pluginId, agent: target.agent, scope: options.scope })),
    ];
    result.retainedProjectPackages = retainedProjectPackages;
    result.ownedTargets = [
      ...adapters.owned, ...inventoryOwned,
      ...portableExtra.targets.map((target) => ({ pluginId: target.pluginId, agent: target.agent, scope: options.scope })),
    ];
    await options.onNativeStatus?.(result, demand);
    options.signal?.throwIfAborted();
    return result;
  } finally { await context.dispose(); }
}

export async function checkRecovery(selectors: readonly string[], options: ReadRecoveryStatusOptions & { all?: boolean }): Promise<RecoveryReceipt> {
  const status = await readRecoveryStatus(options);
  const blockers: RecoveryDiagnostic[] = [];
  const roots = [...new Set(status.inventory?.map((root) => root.pluginId) ?? [])];
  const selectable = new Set(roots);
  const graph = status.boundGraph;
  if (graph) for (const key of selectedProviderKeys(graph, undefined, options.targets)) selectable.add(graph.providers.get(key)!.pluginId);
  const requested: string[] = [];
  if (options.all && selectors.length) blockers.push(diagnostic('syncSelectorConflict'));
  else if (!selectors.length) requested.push(...roots);
  else for (const selector of selectors) {
    const parsed = parsePluginId(selector);
    const matches = [...selectable].filter((id) => parsed.sourceId ? id === selector : parsePluginId(id).pluginName === parsed.pluginName);
    if (matches.length !== 1) blockers.push(diagnostic('syncPluginNotDesired'));
    else if (!requested.includes(matches[0]!)) requested.push(matches[0]!);
  }
  const selectedRoots = status.inventory?.filter((root) => requested.includes(root.pluginId)) ?? [];
  blockers.push(...selectedRoots.flatMap((root) => root.blockers));
  if (requested.length && status.selection.agents.length === 0) blockers.push(diagnostic('targetsNotConfigured'));
  const targetResults = selectedRoots.flatMap((root) => root.targetResults)
    .filter((target) => !options.targets || options.targets.includes(target.agent));
  if (graph && requested.some(id => !roots.includes(id))) {
    const providers = selectedProviderKeys(graph, requested, options.targets);
    for (const target of status.scopedObservations ?? []) {
      if (providers.has(providerKey(target.agent, target.scope, target.pluginId)) && !targetResults.some(entry =>
        entry.agent === target.agent && entry.scope === target.scope && entry.pluginId === target.pluginId)) targetResults.push(target);
    }
  }
  const remainingTargets = targetResults.filter((target) => target.blockers.length || target.observation !== 'verified')
    .map(({ pluginId, agent, scope, delivery }) => ({ pluginId, agent, scope, delivery }));
  if (status.intent.state !== 'valid' && status.intent.state !== 'absent') blockers.push(diagnostic('pluginIntentStateInvalid'));
  const errors = status.errors;
  const ok = blockers.length === 0 && remainingTargets.length === 0 && errors.length === 0
    && !(requested.length === 0 && status.allSatisfied === null);
  return { schemaVersion: 1, kind: 'aw-recovery', scope: status.scope, command: 'sync:check', ok,
    intent: { ...status.intent, roots: status.inventory === null ? null : roots },
    requestedRoots: requested, requestedTargets: targetResults.map(({ pluginId, agent, scope, delivery }) =>
      ({ pluginId, agent, scope, delivery })), selection: status.selection, blockers, errors,
    targetResults, remainingTargets, recoveryActions: ok ? [] : ['aw plugin status --json'],
    allSatisfied: status.allSatisfied, inSync: status.inSync,
    coverage: { scopes: status.coverage.scopes ?? [status.scope], ...(status.coverage.projectRoot ? { projectRoot: status.coverage.projectRoot } : {}) },
    declarationChanged: false, preferencesChanged: false, configChanged: false, outputsMayHaveChanged: false };
}

function observedSatisfaction(content: RecoveryTarget['content'], provider: RecoveryTarget | undefined,
  inheritsUser: boolean): NonNullable<RecoveryTarget['satisfaction']> {
  if (!content || content === 'unknown') return 'unknown';
  if (content !== 'satisfied') return 'pending';
  if (provider?.satisfaction === 'not-applicable') return 'not-applicable';
  return inheritsUser ? 'inherited-user' : 'installed';
}

export function aggregateConvergence(allSatisfied: boolean | null, residue: 'present' | 'absent' | 'unknown'): boolean | null {
  return allSatisfied === false || residue === 'present' ? false
    : allSatisfied === null || residue === 'unknown' ? null : true;
}

export async function readRecoveryStatus(options: ReadRecoveryStatusOptions & {
  onDemand?: (demand: DemandSnapshot) => string[] | undefined;
  onNativeStatus?: (status: RecoveryStatus, demand: DemandSnapshot) => void | Promise<void>;
}, preparedDemand?: JointDemandSnapshot): Promise<RecoveryStatus> {
  return withStatusNativeQueries(options, (nativeOptions) => readRecoveryStatusWithQueries(nativeOptions, preparedDemand));
}

/** Direct single-root sync needs whole ownership/reference coverage, not a
 * full content report for unrelated roots. Public/final status stays full. */
export function readRecoveryPlanningStatus(options: ReadRecoveryStatusOptions, snapshot: JointDemandSnapshot,
  selector: string): Promise<RecoveryStatus> {
  return readRecoveryStatus({ ...options, planningSelector: selector }, snapshot);
}

async function readRecoveryStatusWithQueries(options: ReadRecoveryStatusOptions & {
  onDemand?: (demand: DemandSnapshot) => string[] | undefined;
  onNativeStatus?: (status: RecoveryStatus, demand: DemandSnapshot) => void | Promise<void>;
}, preparedDemand?: JointDemandSnapshot): Promise<RecoveryStatus> {
  options = { ...options, catalogReadScope: options.catalogReadScope ?? new CatalogPreparationReadScope(options) };
  const snapshot = preparedDemand ?? await measureRecoveryPerformanceStage(options, 'status.demand', () => readJointDemand(options));
  // Only demand owns the validated sources. A discarded input must not reappear for residual outputs.
  const catalogSources = new Map([snapshot.user, snapshot.project].flatMap((demand) =>
    demand?.catalogOperationContext?.catalog.sources.map((source) => [source.sourceId, source] as const) ?? []));
  return readRecoveryStatusInSession({ ...options, catalogOperationContext: undefined, catalogContextMode: undefined, catalogSources,
    nativeObservationExactCwd: snapshot.context.projectRoot ?? options.cwd }, snapshot);
}

/** An empty demand or inventory does not establish that the selected Catalog is readable. */
async function checkUndeclaredSelection(options: ReadRecoveryStatusOptions, snapshot: JointDemandSnapshot): Promise<RecoveryDiagnostic[]> {
  const demands = [snapshot.user, ...(snapshot.project ? [snapshot.project] : [])];
  const known = new Set(demands.flatMap((demand) => demand.plugins.map((plugin) => plugin.pluginId!)));
  const selectors = (options.plugins ?? []).filter((selector) => ![...known].some((id) =>
    id === selector || !selector.includes('/') && parsePluginId(id).pluginName === selector));
  if (!selectors.length) return [];
  const sources = options.catalogSources ?? new Map<string, CatalogOperationContext['catalog']['sources'][number]>();
  const errors: RecoveryDiagnostic[] = [];
  try {
    const config = await readCatalogSourcesConfigSnapshot(options.env);
    const configured = new Set(config.config.sources.map((source) => source.id));
    const wanted = new Set(selectors.flatMap((selector) => parsePluginId(selector).sourceId
      ? [parsePluginId(selector).sourceId!] : [...configured]));
    const missing = [...wanted].filter((id) => configured.has(id) && !sources.has(id));
    if (missing.length) {
      const context = await resolvePartialCatalogOperationContext({ sourceIds: missing, configSnapshot: config,
        env: options.env, signal: options.signal }, options.catalogReadScope);
      for (const source of context.catalog.sources) sources.set(source.sourceId, source);
    }
    for (const selector of selectors) {
      const { sourceId, pluginName } = parsePluginId(selector);
      const message = 'The selected plugin or its Catalog source could not be confirmed.';
      const plugin = sourceId ? { pluginId: selector } : {};
      if (sourceId && !configured.has(sourceId)) {
        errors.push({ code: 'sourceMissing', message, ...plugin, subject: { ...plugin, sourceId } });
        continue;
      }
      const candidates = sourceId ? [sourceId] : [...configured];
      const inactive = candidates.filter((id) => !sources.get(id)?.resolution);
      if (inactive.length) {
        errors.push(...inactive.map((id) => ({ code: 'sourceActiveUnavailable', message, ...plugin,
          subject: { ...plugin, sourceId: id } })));
      } else if (!candidates.some((id) => sources.get(id)?.resolution?.manifest.entries.some((entry) => entry.name === pluginName))) {
        errors.push({ code: 'pluginUnavailable', message, ...plugin, ...(sourceId ? { subject: { ...plugin, sourceId } } : {}) });
      }
    }
  } catch (error) {
    rethrowFatalError(error);
    options.signal?.throwIfAborted();
    errors.push({ code: 'catalogReadFailed', message: 'The selected Catalog source could not be read.' });
  }
  return errors;
}

/** Bind the exact effective Grok source to the component names and files in its owned publication. */
function verifiedGrokUserSource(user: DeploymentObservation, projection: NativeProjectionEvidence): ObservedDeployment['grokUserSource'] {
  const native = user.prerequisites.nativeSources;
  const scope = native?.grokScopeEvidence;
  const identity = user.nativeIdentity;
  if (user.ownership !== 'aw' || user.registration !== 'present' || !user.packageVersion
    || user.packageIntegrity !== 'intact' || user.nativePackageIntegrity !== 'intact'
    || !user.packageContentDigest || user.packageContentDigest !== user.nativePackageContentDigest
    || !identity?.registrationId || native?.observation !== 'complete' || !scope || native.overlaps.includes(identity.packageId)) return;
  const index = native.sources.findIndex((source) => source.name === identity.packageId && source.scope === 'user'
    && source.origin === 'native' && source.enabled && source.version === user.packageVersion
    && path.basename(source.path) === identity.registrationId && path.basename(path.dirname(source.path)) === 'installed-plugins');
  const source = native.sources[index];
  if (!source) return;
  const effective = new Set(source.effectiveComponents);
  const hasHook = scope.hookOrder.some((row) => row.sourceRoot === source.path);
  const ownsHook = projection.components.some((component) => component.relativeOutputs.includes('hooks/hooks.json'));
  if (hasHook !== ownsHook) return;
  for (const { nativeName, relativeOutputs } of projection.components) {
    for (const file of relativeOutputs) {
      if (file.startsWith('skills/') && file.endsWith('/SKILL.md') && !effective.has('skills:' + nativeName)
        || file.startsWith('agents/') && file.endsWith('.md') && !effective.has('agents:' + path.basename(file, '.md'))
        || file === '.mcp.json' && !effective.has('mcpServers:' + nativeName)) return;
    }
  }
  const digest = scope.sourceDigests[index];
  return digest ? { digest, registration: artifactValueDigest([source.path, identity.sourceLocation]) } : undefined;
}

/** Check the Project slot and, after a User write, its effective provider. */
export function projectSkillCopy(user: ScopedObservation, project: RecoveryTarget, beforeUserRecovery: boolean): ProjectSkillProvider['projectCopy'] {
  const deployments = project.deploymentObservations;
  if (!deployments?.length || project.blockers.length) return 'blocked';
  const userDeployments = user.deploymentObservations ?? [];
  const hasUserPackage = userDeployments.some(({ after }) => after.package === 'present');
  let copy: ProjectSkillProvider['projectCopy'] = 'absent';
  for (const { after, products } of deployments) {
    if (after.hostProjectTrust === 'denied') return 'blocked';
    const ownership = projectCopyOwnership(after);
    if (ownership === 'blocked') return 'blocked';
    if (ownership === 'owned') copy = 'owned';
    if (!products.every((product) => userDeployments.some((deployment) => deployment.products.some((item) => item.id === product.id)))) return 'blocked';
    if (!beforeUserRecovery && project.agent === 'pi' && hasUserPackage && !userDeployments.some((deployment) => deployment.after.nativeIdentity
      && piProjectListsUserSkills(after, deployment.after.nativeIdentity.sourceLocation))) return 'blocked';
    if (after.configuration?.activation === 'disabled' || after.configuration?.activation === 'unknown'
      || platformPlacementPolicy(project.agent).projectCopyShadowsUser && after.grokScopeAuthorization !== 'granted') return 'blocked';
    if (after.package === 'present' && after.ownership === 'aw') {
      // A previous input generation can retire if its own published bytes are still intact.
      const staleInput = project.content === 'drifted' && project.reasons?.some((reason) =>
        reason.code === 'platformInputDrift' || reason.code === 'antigravityProjectPackageMigrationPending')
        && project.reasons.every((reason) => ['platformInputDrift', 'antigravityProjectPackageMigrationPending',
          'opencodeNativeObservationRequired', INVOCATION_POLICY_NOT_APPLIED].includes(reason.code));
      if (project.content === 'satisfied' || staleInput) continue;
    }
    if (after.package !== 'absent' || (after.packageOwnership ?? after.ownership) !== 'absent') return 'blocked';
    if (project.agent === 'pi') {
      const hiddenSection = after.registration === 'unknown' && after.diagnostics.some((entry) => entry.code === 'piProjectRegistrationNotVisible');
      if ((!hiddenSection && after.registration !== 'absent') || after.configuration?.activation !== 'absent') return 'blocked';
    }
    if (!beforeUserRecovery && platformPlacementPolicy(project.agent).projectCopyShadowsUser && hasUserPackage) {
      const name = after.nativeIdentity?.packageId;
      const native = after.prerequisites.nativeSources;
      const scope = native?.grokScopeEvidence;
      const index = native?.sources.findIndex((source) => source.name === name && source.scope === 'user'
        && source.origin === 'native' && source.enabled) ?? -1;
      if (native?.observation !== 'complete' || !scope || !name || native.overlaps.includes(name) || index < 0
        || !products.every((product) => userDeployments.some(({ products, grokUserSource }) =>
          products.some(({ id }) => id === product.id) && grokUserSource
          && grokUserSource.registration === scope.userRegistrationDigest && grokUserSource.digest === scope.sourceDigests[index]))) return 'blocked';
    }
  }
  return copy;
}

/** Pre-retirement check that the current Project can consume a ready User provider.
 * On hosts where a present Project package shadows User (Grok), unshadowed
 * visibility is rechecked after retirement; trust and non-shadowed state are checked now. */
export function projectVisibilitySatisfied(user: ScopedObservation, project: RecoveryTarget | undefined): boolean {
  const needsProjectGate = user.agent === 'pi' || platformPlacementPolicy(user.agent).projectCopyShadowsUser;
  if (!project) return !needsProjectGate;
  const deployments = project.deploymentObservations;
  if (!deployments?.length) return !needsProjectGate;
  const userDeployments = user.deploymentObservations ?? [];
  const hasUserPackage = userDeployments.some(({ after }) => after.package === 'present');
  for (const { after, products } of deployments) {
    if (after.hostProjectTrust === 'denied') return false;
    if (!products.every((product) => userDeployments.some((deployment) => deployment.products.some((item) => item.id === product.id)))) return false;
    if (project.agent === 'pi' && hasUserPackage && !userDeployments.some((deployment) => deployment.after.nativeIdentity
      && piProjectListsUserSkills(after, deployment.after.nativeIdentity.sourceLocation))) return false;
    if (platformPlacementPolicy(project.agent).projectCopyShadowsUser && after.grokScopeAuthorization !== 'granted') return false;
    if (after.package === 'absent' && platformPlacementPolicy(project.agent).projectCopyShadowsUser && hasUserPackage) {
      if (projectSkillCopy(user, project, false) === 'blocked') return false;
    }
  }
  return true;
}

function expandStatusPluginSelection(snapshot: JointDemandSnapshot, candidates: CandidateBindings,
  selectors: readonly string[]): Set<string> {
  const matches = (id: string) => selectors.some((selector) => selector === id
    || !selector.includes('/') && parsePluginId(id).pluginName === selector);
  const selection = new Set(selectors);
  const selectedProviders = [...candidates.providers.values()].filter(({ pluginId }) => matches(pluginId)).map(({ key }) => key);
  const visited = new Set<ProviderKey>();
  const queue = [...selectedProviders];
  for (const key of queue) {
    if (visited.has(key)) continue;
    visited.add(key);
    selection.add(candidates.providers.get(key)!.pluginId);
    for (const edge of candidates.edges.get(key) ?? []) {
      if (edge.kind === 'bound') queue.push(edge.provider);
      if (edge.kind === 'inherit-static') queue.push(edge.user, edge.project);
    }
  }
  if (candidates.inheritanceCandidates.length) {
    // Selecting a dependency still needs evidence for any inheritance choice on a path to it.
    const incoming = new Map<ProviderKey, Array<{ consumer: ProviderKey; inheritancePluginId?: string }>>();
    for (const [consumer, edges] of candidates.edges) {
      for (const edge of edges) {
        if (edge.kind === 'unbound') continue;
        const providers = edge.kind === 'bound' ? [edge.provider] : [edge.user, edge.project];
        const parent = edge.kind === 'bound' ? { consumer } : { consumer, inheritancePluginId: edge.dependencyPluginId };
        for (const provider of providers) {
          const parents = incoming.get(provider);
          if (parents) parents.push(parent);
          else incoming.set(provider, [parent]);
        }
      }
    }
    const ancestors = [...selectedProviders];
    const seen = new Set(ancestors);
    for (const provider of ancestors) {
      for (const { consumer, inheritancePluginId } of incoming.get(provider) ?? []) {
        if (inheritancePluginId) selection.add(inheritancePluginId);
        if (seen.has(consumer)) continue;
        seen.add(consumer);
        ancestors.push(consumer);
      }
    }
  }
  const plugins = [...new Map([snapshot.user, ...(snapshot.project ? [snapshot.project] : [])]
    .flatMap((demand) => demand.plugins).map((plugin) => [plugin.pluginId!, plugin])).values()];
  const agentNames = new Set(plugins.filter((plugin) => selection.has(plugin.pluginId!))
    .flatMap((plugin) => (plugin.manifest.extensions?.agents ?? []).map(({ name }) => name)));
  for (const plugin of plugins) {
    if (plugin.manifest.extensions?.agents?.some(({ name }) => agentNames.has(name))) selection.add(plugin.pluginId!);
  }
  return selection;
}

function bindingEvidence(target: ScopedObservation): ProviderBindingEvidence {
  const units = target.deploymentObservations ?? [];
  const present = units.some(({ after }) => after.package === 'present' || after.nativePackage === 'present'
    || after.antigravityLegacyProjectPackage !== undefined);
  const safelyAbsent = units.length > 0 && units.every(({ after }) => after.package === 'absent' && after.ownership === 'absent'
    && (after.registration === 'absent' || after.registration === 'not-applicable'));
  return { presence: present ? 'present' : safelyAbsent ? 'safe-absent' : 'unknown',
    bindings: target.bindings, renderUnits: target.renderUnits,
    physicalIdentities: units.flatMap(({ after }) => [after.physicalIdentity, after.supplementIdentity]
      .filter((identity) => identity !== undefined)) };
}

function observationContributions(graph: BoundProviderGraph) {
  const contributions = new Map<ProviderKey, NonNullable<RecoveryTarget['contributions']>>();
  for (const root of graph.roots) {
    if (!root.ownProvider) continue;
    const seen = new Set<ProviderKey>();
    const reachable = new Set([root.ownProvider, ...root.transitiveProviders]);
    const stack = [{ key: root.ownProvider, path: [root.rootPluginId] }];
    while (stack.length) {
      const { key, path } = stack.pop()!;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = { root: root.rootPluginId, scope: root.requirementScope, path };
      const previous = contributions.get(key);
      if (previous) previous.push(entry);
      else contributions.set(key, [entry]);
      for (const edge of graph.providers.get(key)?.edges ?? []) {
        if (edge.kind === 'bound' && reachable.has(edge.provider)) stack.push({ key: edge.provider, path: [...path, edge.dependencyPluginId] });
      }
    }
  }
  return contributions;
}

async function readRecoveryStatusInSession(options: ReadRecoveryStatusOptions & {
  onDemand?: (demand: DemandSnapshot) => string[] | undefined;
  onNativeStatus?: (status: RecoveryStatus, demand: DemandSnapshot) => void | Promise<void>;
}, snapshot: JointDemandSnapshot): Promise<RecoveryStatus> {
  const catalogSources = options.catalogSources ?? new Map();
  const selectionErrors = await checkUndeclaredSelection({ ...options, catalogSources }, snapshot);
  const commandPackages = await listCommandPluginPackages(options.env);
  const standalone = commandPackages.filter((view) => view.pluginKind === 'command');
  const byPackage = new Map([...standalone].reverse().map((view) => [view.selector, view]));
  function withObservedKind(demand: DemandSnapshot): DemandSnapshot {
    return { ...demand, roots: demand.roots?.map((root) => {
      if (root.kind || !byPackage.has(root.pluginId)) return root;
      return { ...root, kind: 'command', blockers: demand.scope === 'project'
        ? [...root.blockers, 'commandPluginUserScopeOnly'] : root.blockers };
    }) ?? null };
  }
  if (standalone.length) snapshot = { ...snapshot, user: withObservedKind(snapshot.user),
    project: snapshot.project && withObservedKind(snapshot.project) };
  const requestedDemand = options.targets ? { ...snapshot, preferences: snapshot.preferences
    ? { ...snapshot.preferences, targets: [...new Set([...snapshot.preferences.targets, ...options.targets as AgentId[]])] } : null } : snapshot;
  const candidateBindings = deriveCandidateBindings(requestedDemand);
  const portableProjectCopies = new Set(candidateBindings.inheritanceCandidates.flatMap(({ directlyDeclared, project }) => {
    const node = candidateBindings.providers.get(project)!;
    return directlyDeclared && node.target === 'generic' && node.plugin && hasInheritableSkills(node.plugin)
      ? [node.pluginId] : [];
  }));
  if (options.planningSelector) {
    const details = expandStatusPluginSelection(requestedDemand, candidateBindings, [options.planningSelector]);
    for (const candidate of options.projectSkillProbes ?? []) details.add(candidate.pluginId);
    options = { ...options, planningDetails: details };
  }
  const matchesPlugin = (id: string): boolean => !options.plugins?.length || options.plugins.some((selector) =>
    selector === id || !selector.includes('/') && parsePluginId(id).pluginName === selector);
  const selected = Boolean(options.plugins?.length || options.targets);
  const observationPlugins = options.plugins?.length ? expandStatusPluginSelection(requestedDemand, candidateBindings, options.plugins) : undefined;
  const selectedPlacement = (item: { pluginId: string; target: AgentId }): boolean =>
    (!options.targets || options.targets.includes(item.target)) && (!observationPlugins || observationPlugins.has(item.pluginId));
  const knownCommandIds = new Set([...byPackage.keys(), ...[...candidateBindings.providers.values()].flatMap((node) =>
    node.kind === 'command' ? [node.pluginId] : [])]);
  const observationNodes = [
    ...[...candidateBindings.providers.values()].flatMap(({ pluginId, target, physicalScope, plugin }) =>
      target === null ? [] : [{ pluginId, target, scope: physicalScope, plugin }]),
    ...(options.projectSkillProbes ?? []),
  ];
  const scopes = [snapshot.user, ...(snapshot.project ? [snapshot.project] : [])];
  // Both scopes use one neutral discovery context; the Project binding keeps
  // its own exact inspection context. Merge in original scope order.
  const statusUserDispatch = scopes.length > 1 ? new Map<PlatformName, StatusDispatchGate>(NATIVE_PLATFORM_TARGETS
    .map((platform) => [platform, createStatusDispatchGate()])) : undefined;
  // A project-scoped inventory already covers both user and project scopes.
  // Share one filesystem walk across both scopes in the same joint status read.
  let sharedInventoryPromise: Promise<CatalogSourceReferenceInventory> | undefined;
  if (scopes.length > 1 && !options.nativeObservations) {
    const knownPluginNames = [...new Set([
      ...scopes.flatMap((demand) => demand.plugins.map((plugin) => plugin.manifest.name)),
      ...observationNodes.flatMap(({ plugin }) => plugin ? [plugin.manifest.name] : []),
    ])];
    const sharedInventoryPlatforms: InventoryPlatformScope = options.targets
      ? NATIVE_PLATFORM_TARGETS.filter((platform) => options.targets!.includes(platform))
      : 'all';
    sharedInventoryPromise = measureRecoveryPerformanceStage(options, 'status.inventory', () => inventoryCatalogSourceReferences({
      cwd: snapshot.context.projectRoot ?? options.cwd,
      env: options.env ?? process.env,
      scope: 'project',
      platforms: sharedInventoryPlatforms,
      knownPluginNames,
      collectPathEvidence: false,
      observationPlugins,
    }));
    sharedInventoryPromise.catch(() => undefined);
  }
  const observed = await mapInstallReads(scopes, async (demand) => {
    const nodes = observationNodes.filter((item) => selectedPlacement(item) && item.scope === demand.scope && item.plugin
      && resolveDelivery(item.plugin.manifest, item.target, demand.scope));
    const preparedGeneric = new Set(nodes.filter(({ target }) => target === 'generic').map(({ pluginId }) => pluginId));
    const unpreparedGeneric = (demand.roots ?? []).filter(({ pluginId }) =>
      !preparedGeneric.has(pluginId) && selectedPlacement({ pluginId, target: 'generic' })
      && candidateBindings.providers.has(providerKey('generic', demand.scope, pluginId)));
    const expanded: DemandSnapshot = { ...demand,
      plugins: [...new Map([...demand.plugins, ...nodes.map((item) => item.plugin!)]
        .map((plugin) => [plugin.pluginId, plugin])).values()],
      catalogOperationContext: demand.catalogOperationContext ?? snapshot.user.catalogOperationContext
        ?? snapshot.project?.catalogOperationContext,
      userProviders: demand.scope === 'project' ? Object.fromEntries((snapshot.preferences?.targets ?? []).map((target) => [target,
        observationNodes.filter((item) => item.scope === 'user' && item.target === target
          && !(demand.roots ?? []).some((project) => project.pluginId === item.pluginId)).map((item) => item.pluginId)])) : {},
      targetRequirements: [...nodes.map((item) => ({ pluginId: item.pluginId, target: item.target,
        ...(demand.scope === 'project' && platformPlacementPolicy(item.target).packageLayout === 'shared-user-package'
          && !(demand.roots ?? []).some((root) => root.pluginId === item.pluginId)
          && candidateBindings.providers.has(providerKey(item.target, 'user', item.pluginId)) ? { inheritsUserNative: true } : {}) })),
        ...unpreparedGeneric.map(({ pluginId }) => ({ pluginId, target: 'generic' as const }))],
      roots: demand.roots === null ? null : [...new Map<string, DemandRoot>([
        ...nodes.map((item): [string, DemandRoot] => [item.pluginId, {
          pluginId: item.pluginId, sourceId: item.plugin!.sourceId!, sourceState: 'ready', blockers: [], plugin: item.plugin!,
        }]),
        ...unpreparedGeneric.map((root): [string, DemandRoot] => [root.pluginId, { ...root, blockers: [] }]),
      ]).values()] };
    try {
      const shared = sharedInventoryPromise ? await sharedInventoryPromise : undefined;
      const ownerInventoryOverride: CatalogSourceReferenceInventory | undefined = shared
        ? demand.scope === 'user'
          ? {
              inventorySchemaVersion: shared.inventorySchemaVersion,
              references: shared.references.filter((reference) => reference.scope !== 'project'),
              errors: shared.errors.filter((error) => !('scope' in error.relevance) || error.relevance.scope !== 'project'),
            }
          : shared
        : undefined;
      return await readScopedRecoveryStatus({ ...options, onNativeStatus: undefined, scope: demand.scope, statusUserDispatch,
        cwd: snapshot.context.projectRoot ?? options.cwd, observationPlugins, targets: options.targets, demandOverride: expanded,
        ownerInventoryOverride, portableProjectCopies: demand.scope === 'project' ? portableProjectCopies : undefined });
    } finally {
      if (demand.scope === 'user') for (const dispatch of statusUserDispatch?.values() ?? []) dispatch.resolve();
    }
  }, { signal: options.signal });
  const pluginManifests = new Map(scopes.flatMap((demand) => demand.plugins.map((plugin) => [plugin.pluginId, plugin] as const)));
  const activeSources = new Map(scopes.flatMap((demand) => demand.catalogOperationContext?.catalog.sources.flatMap(({ sourceId, resolution }) =>
    resolution ? [[sourceId, resolution] as const] : []) ?? []));
  for (const { sourceId, resolution } of catalogSources.values()) if (resolution) activeSources.set(sourceId, resolution);
  const missedPackages = standalone.map(({ owner }) => owner.producer.sourceId)
    .filter((id) => !activeSources.has(id) && !catalogSources.has(id));
  if (missedPackages.length) {
    const configSnapshot = await readCatalogSourcesConfigSnapshot(options.env);
    const sourceIds = configSnapshot.config.sources.map(({ id }) => id).filter((id) => missedPackages.includes(id));
    const catalog = sourceIds.length ? await options.catalogReadScope?.resolve({ sourceIds, configSnapshot }) : undefined;
    for (const entry of catalog?.catalog.sources ?? []) if (entry.resolution) activeSources.set(entry.sourceId, entry.resolution);
  }
  if (options.plugins?.length) {
    for (const source of activeSources.values()) for (const entry of source.manifest.entries) {
      const id = `${source.sourceId}/${entry.name}`;
      if (entry.kind !== 'command' || !matchesPlugin(id)) continue;
      knownCommandIds.add(id);
      if (!pluginManifests.has(id)) {
        const plugin = await CatalogPreparationReadScope.readManifest(options.catalogReadScope, source, entry.name);
        pluginManifests.set(id, { ...plugin, pluginId: id, sourceId: source.sourceId,
          sourceIdentity: source.sourceIdentity, catalogLogicalIdentity: source.logicalIdentity });
      }
    }
  }
  const commandPlugins = await Promise.all([...knownCommandIds].filter((id) => !selected || !observationPlugins || observationPlugins.has(id) || matchesPlugin(id)).map(async (pluginId) => {
    const plugin = pluginManifests.get(pluginId);
    const view = plugin
      ? commandPackages.find((pkg) => pkg.selector === pluginId && pkg.owner.producer.sourceIdentity === plugin.sourceIdentity)
      : byPackage.get(pluginId);
    const { sourceId, pluginName } = parsePluginId(pluginId);
    const source = sourceId && activeSources.get(sourceId);
    const required = candidateBindings.providers.has(providerKey(null, 'user', pluginId));
    const retired = Boolean(source && !source.manifest.entries.some((entry) => entry.name === pluginName))
      || scopes.some((demand) => demand.roots?.some((root) => root.pluginId === pluginId && root.blockers.includes('pluginUnavailable')));
    return observeCommandPlugin({ pluginId, plugin: plugin?.manifest.kind === 'command' ? plugin : undefined,
      package: view, retired, required, cwd: options.cwd, env: options.env ?? process.env, referencePlugins: [...pluginManifests.values()] });
  }));
  const commandsByKey = new Map(commandPlugins.map((item) => [providerKey(null, 'user', item.pluginId), item]));
  const scopedTargets = observed.flatMap((status) => status.scopedObservations ?? []);
  const byPosition = new Map(scopedTargets.map((target) => [providerKey(target.agent, target.scope, target.pluginId), target]));
  const providerEvidence = new Map([...byPosition].map(([key, target]) => [key, bindingEvidence(target)]));
  for (const [key, item] of commandsByKey) providerEvidence.set(key, {
    presence: item.package ? 'present' : item.state === 'damaged' ? 'unknown' : 'safe-absent',
  });
  const phase = options.evidencePhase ?? (options.nativeObservationBatch?.phase === 'unlocked-preview' ? 'review'
    : options.nativeObservationBatch?.phase === 'locked-execution' ? 'locked-execution' : 'status');
  const boundGraph = freezeBoundProviderGraph(candidateBindings, providerEvidence, phase);
  const skillProviders = projectCopyCandidates(candidateBindings).flatMap((candidate): ProjectSkillProvider[] => {
    const user = byPosition.get(candidate.key);
    const project = byPosition.get(providerKey(candidate.target, 'project', candidate.pluginId));
    const sourceIdentity = candidate.plugin?.sourceIdentity;
    if (!user || !project || !sourceIdentity) return [];
    // The binding is frozen above. An empty delivery can satisfy that edge,
    // while the physical absence still rules out implicit static Skill inheritance.
    const verifiedEmpty = user.content === 'satisfied' && user.observation === 'verified'
      && !user.blockers.length && (user.capabilityOnlyEmpty || user.intentionalEmpty);
    const ready = verifiedEmpty || isSupplementOnlyProvider(user) || isInstalledSkillProvider(user)
      && (user.agent !== 'grok' || user.deploymentObservations?.every((unit) => unit.grokUserSource));
    const userState = ready ? 'ready' : providerEvidence.get(candidate.key)?.presence === 'safe-absent' ? 'absent' : 'needs-repair';
    return [{ pluginId: user.pluginId, target: user.agent, sourceIdentity,
      projectCopy: projectSkillCopy(user, project, userState !== 'ready'), userState }];
  });
  const contributions = observationContributions(boundGraph);
  const allTargets = scopedTargets.flatMap((target): RecoveryTarget[] => {
    const own = providerKey(target.agent, target.scope, target.pluginId);
    const inherited = providerKey(target.agent, 'user', target.pluginId);
    const hasScopeSharedPackage = target.scope === 'project' && platformPlacementPolicy(target.agent).packageLayout === 'shared-user-package';
    const entries = [...(contributions.get(own) ?? []), ...(hasScopeSharedPackage
      ? (contributions.get(inherited) ?? []).filter((entry) => entry.scope === 'project') : [])];
    if (!entries.length) return [];
    return [{ ...target, contributions: entries, requiredBy: [...new Set(entries.map(({ root }) => root))],
      providerScope: contributions.has(own) ? target.scope : 'user',
      relation: entries.some(({ path, scope }) => path.length === 1 && scope === target.scope) ? 'root' : 'dependency' }];
  });
  const inventory: RecoveryStatus['inventory'] = scopes.some((demand) => demand.roots !== null) ? [] : null;
  const surplusSkills = scopedTargets.filter((target) => target.scope === 'project'
    && !boundGraph.providers.has(providerKey(target.agent, 'project', target.pluginId))
    && skillProviders.some((provider) => provider.projectCopy === 'owned' && provider.userState !== 'absent'
      && provider.pluginId === target.pluginId && provider.target === target.agent))
    .map((target) => ({ ...target, reasons: [{ code: 'projectSkillDuplicatePending', pluginId: target.pluginId,
      subject: { pluginId: target.pluginId, target: target.agent, scope: target.scope },
      message: 'Sync the Project plugin to remove the previous copy of its User Skill dependency.' }] }));
  const visibleInventory: NonNullable<RecoveryStatus['inventory']> = [];
  for (const demand of scopes) for (const root of demand.roots ?? []) {
    const targetResults: RecoveryTarget[] = [];
    for (const requirement of boundGraph.roots.filter((entry) => entry.requirementScope === demand.scope && entry.rootPluginId === root.pluginId)) {
      if (requirement.target === null) continue;
      const observedOwn = requirement.ownProvider ? byPosition.get(requirement.ownProvider) : undefined;
      const target: RecoveryTarget = { ...(observedOwn ?? {}), pluginId: root.pluginId, agent: requirement.target, scope: demand.scope,
        requirementScope: demand.scope, providerScope: requirement.ownProvider ? boundGraph.providers.get(requirement.ownProvider)?.physicalScope : undefined,
        delivery: root.plugin ? resolveDelivery(root.plugin.manifest, requirement.target, demand.scope) ?? null : null,
        execution: 'not-run', observation: observedOwn?.observation ?? 'unknown', content: observedOwn?.content ?? 'unknown',
        requiredBy: [root.pluginId], relation: 'root',
        ...(root.plugin?.manifest.version ? { expectedVersion: root.plugin.manifest.version } : {}), blockers: [...requirement.blockers] };
      if (requirement.state === 'excluded' || requirement.state === 'unsupported') {
        target.satisfaction = requirement.state;
        if (!observedOwn) { target.content = 'satisfied'; target.observation = 'verified'; }
      } else if (requirement.state === 'required') {
        const providers = [...(requirement.ownProvider ? [requirement.ownProvider] : []), ...requirement.transitiveProviders].filter((key) => boundGraph.providers.get(key)?.kind !== 'command').map((key) => {
          const provider = boundGraph.providers.get(key);
          if (!provider) return undefined;
          if (provider.kind === 'command') return undefined;
          const scope = platformPlacementPolicy(requirement.target!).packageLayout === 'shared-user-package' ? demand.scope : provider.physicalScope;
          return byPosition.get(providerKey(provider.target, scope, provider.pluginId));
        });
        const ownProvider = providers.find((provider) => provider?.pluginId === root.pluginId);
        target.blockers.push(...providers.flatMap((item) => item?.blockers ?? []));
        const reasons = providers.flatMap((item) => item?.reasons ?? []);
        if (demand.scope === 'project') {
          for (const copy of surplusSkills) {
            if (copy.agent !== requirement.target || !requirement.transitiveProviders.includes(providerKey(copy.agent, 'user', copy.pluginId))) continue;
            reasons.push(...copy.reasons);
          }
        }
        if (reasons.length) target.reasons = reasons;
        const componentGaps = providers.flatMap((item) => item?.componentGaps ?? []);
        if (componentGaps.length) target.componentGaps = uniqueRecoveryComponentGaps(componentGaps);
        const exclusions = providers.flatMap((item) => item?.deploymentExclusions ?? []);
        if (exclusions.length) target.deploymentExclusions = [...new Map(exclusions.map((exclusion) =>
          [JSON.stringify([exclusion.pluginId, exclusion.platform, exclusion.scope, exclusion.productId, exclusion.reasonCode]), exclusion])).values()];
        const deployments = providers.flatMap((item) => item?.deploymentObservations ?? []);
        if (deployments.length) target.deploymentObservations = [...new Map(deployments.map((item) => [item.bindingId, item])).values()];
        target.content = (['conflict', 'drifted', 'absent', 'unknown'] as const).find((state) => providers.some((item) => (item?.content ?? 'unknown') === state)) ?? 'satisfied';
        target.observation = target.content === 'satisfied' ? 'verified' : target.content === 'absent' ? 'missing' : 'unknown';
        target.satisfaction = observedSatisfaction(target.content, ownProvider, demand.scope === 'project' && target.providerScope === 'user');
        target.backend = providers.map((provider) => ({ pluginId: provider?.pluginId, scope: provider?.scope, content: provider?.content, live: provider?.backend }));
      } else if (observedOwn) target.blockers.push(...observedOwn.blockers);
      targetResults.push(target);
    }
    visibleInventory.push({ pluginId: root.pluginId, source: root.sourceId, sourceState: root.sourceState,
      blockers: root.blockers.map(diagnostic), targetResults });
  }
  const extraObserved = [...observed.flatMap((status) => status.extraObserved), ...surplusSkills].filter((item) => {
    const provider = item.agent && boundGraph.providers.get(providerKey(item.agent, item.scope, item.pluginId));
    if (!provider) return true;
    if (item.agent !== 'generic') return false;
    // A shallow Skill scan can find an unselected provider or a previous Catalog's output.
    const intent = (item.scope === 'user' ? snapshot.user : snapshot.project)?.intent;
    const sourceId = parsePluginId(item.pluginId).sourceId!;
    const expectedIdentity = provider.plugin?.catalogLogicalIdentity
      ?? (intent?.state === 'valid' ? intent.value.sources[sourceId]?.logicalIdentity : undefined);
    const identity = item.backend && typeof item.backend === 'object' && 'logicalIdentity' in item.backend
      ? item.backend.logicalIdentity : undefined;
    return identity === undefined || identity !== expectedIdentity;
  });
  const targets = visibleInventory.flatMap((item) => item.targetResults);
  const nativeCoverage = !selected && observed.every((status) => status.coverage.native);
  const portableCoverage = !selected && observed.every((status) => status.coverage.portable);
  // Unsupported root positions stay in the graph for status but have no physical delivery to observe.
  const unsupportedProviders = new Set(boundGraph.roots.flatMap(({ state, ownProvider }) =>
    state === 'unsupported' && ownProvider ? [ownProvider] : []));
  const rootDiagnostics = new Set(boundGraph.roots.flatMap(({ blockers }) => blockers));
  const requestedRootDiagnostics = new Set(boundGraph.roots.filter(({ rootPluginId, target }) =>
    matchesPlugin(rootPluginId) && (target === null || !options.targets || options.targets.includes(target))).flatMap(({ blockers }) => blockers));
  const errors = [...new Map([...selectionErrors, ...boundGraph.errors.filter((error) =>
    !selected || !rootDiagnostics.has(error) || requestedRootDiagnostics.has(error)), ...observed.flatMap((status) => status.errors)]
    .map((error) => [JSON.stringify(error), error])).values()];
  const result: RecoveryStatus = { schemaVersion: 1, kind: 'aw-recovery-status', scope: snapshot.context.context, ok: errors.length === 0,
    intent: { state: scopes.some((demand) => demand.intent.state === 'invalid') ? 'invalid'
      : scopes.some((demand) => demand.intent.state === 'unreadable') ? 'unreadable'
      : scopes.some((demand) => demand.intent.state === 'unsupported-version') ? 'unsupported-version'
      : scopes.some((demand) => demand.intent.state === 'valid') ? 'valid' : 'absent' },
    selection: { agents: snapshot.preferences?.targets ?? [], origin: snapshot.preferences?.targets.length ? 'preference' : 'none', preferences: snapshot.user.preferences.state },
    inventory: inventory === null ? null : visibleInventory, extraObserved, observedTargets: allTargets,
    scopedObservations: scopedTargets, boundGraph, providerEvidence, commandPlugins,
    requirementsObserved: selected ? [...boundGraph.providers.values()].every((provider) =>
      unsupportedProviders.has(provider.key) || (provider.kind === 'command' ? commandsByKey.has(provider.key) : selectedPlacement(provider) && byPosition.has(provider.key)
      && (platformPlacementPolicy(provider.target).packageLayout !== 'shared-user-package'
        || provider.declaredConsumers.every((consumer) => byPosition.has(providerKey(provider.target, consumer.requirementScope, provider.pluginId))))))
      : nativeCoverage && portableCoverage,
    declaredRoots: scopes.flatMap((demand) => (demand.roots ?? []).map(({ pluginId }) => ({ pluginId, scope: demand.scope }))),
    requirementDeclarations: scopes.map(({ scope, intent, roots }) => ({ scope, state: intent.state,
      roots: roots?.map(({ pluginId }) => pluginId) ?? null })),
    preferences: snapshot.user.preferences,
    projectSkillProviders: skillProviders,
    existingTargets: observed.flatMap((status) => status.existingTargets ?? []), ownedTargets: observed.flatMap((status) => status.ownedTargets ?? []),
    retainedProjectPackages: observed.flatMap((status) => status.retainedProjectPackages ?? []),
    coverage: { native: nativeCoverage, portable: portableCoverage, scopes: snapshot.context.scopes,
      ...(snapshot.context.projectRoot ? { projectRoot: snapshot.context.projectRoot } : {}) },
    counts: { blocked: targets.filter((target) => target.blockers.length).length,
      pending: targets.filter((target) => target.satisfaction === 'pending').length,
      unconfirmed: targets.filter((target) => target.content === 'unknown').length,
      ready: targets.filter((target) => target.content === 'satisfied').length },
    allSatisfied: null, inSync: null, errors };
  if (options.plugins?.length) {
    for (const target of allTargets.filter((target) => matchesPlugin(target.pluginId))) {
      if (visibleInventory.some((entry) => entry.pluginId === target.pluginId)) continue;
      visibleInventory.push({ pluginId: target.pluginId, source: parsePluginId(target.pluginId).sourceId!, sourceState: 'ready', blockers: [],
        targetResults: allTargets.filter((entry) => entry.pluginId === target.pluginId).map((entry) => ({ ...entry,
          requirementScope: entry.contributions?.[0]?.scope,
          satisfaction: observedSatisfaction(entry.content, entry,
            entry.scope === 'user' && entry.contributions?.some((contribution) => contribution.scope === 'project') === true) })) });
    }
  }
  if (selected) {
    result.inventory = result.inventory?.filter((entry) => matchesPlugin(entry.pluginId)).map((entry) => ({ ...entry,
      targetResults: entry.targetResults.filter((target) => !options.targets || options.targets.includes(target.agent)) })) ?? null;
    const requested = result.inventory?.flatMap((entry) => entry.targetResults) ?? [];
    result.coverage.requestComplete = observed.every((status) => status.coverage.requestComplete ?? (status.coverage.native && status.coverage.portable))
      && result.errors.length === 0 && result.inventory !== null
      && result.inventory.every((entry) => entry.sourceState === 'ready' && entry.blockers.length === 0);
    result.counts = { blocked: requested.filter((target) => target.blockers.length).length,
      pending: requested.filter((target) => target.satisfaction === 'pending').length,
      unconfirmed: requested.filter((target) => target.content === 'unknown').length,
      ready: requested.filter((target) => target.content === 'satisfied').length };
  }
  const assessed = evaluateObservedStatus(result, { plugins: options.plugins, targets: options.targets as readonly AgentId[] | undefined });
  if (selected) result.coverage.requestComplete = assessed.requestComplete;
  result.allSatisfied = assessed.allSatisfied;
  result.inSync = assessed.inSync;
  await options.onNativeStatus?.(result, snapshot.context.context === 'project' ? snapshot.project! : snapshot.user);
  options.signal?.throwIfAborted();
  return result;
}
