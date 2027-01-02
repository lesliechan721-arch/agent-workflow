import type { DependencyInstallation, RootSatisfactionState, RootSummaryState, RootTargetStatus as WireRootTargetStatus } from '../ui/ui-contract.js';
import type { CommandPluginObservation } from './command-plugins.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import { projectComponentDelivery, isDeliveryNoticeCode } from '../output/component-delivery.js';
import { projectDeploymentExclusion, projectDeploymentObservation, type PublicDeploymentExclusion,
  type PublicDeploymentObservation } from '../output/deployment-observation.js';
import { publicDiagnostic } from '../output/lifecycle-diagnostics.js';
import type { Diagnostic } from '../output/public-result.js';
import type { DeploymentBinding, DeploymentObservation, InstallRoute, ObservedIntegrity } from '../platforms/contracts.js';
import type { RecoveryComponentGap, RecoveryDiagnostic, RecoveryTarget } from '../recovery/receipt.js';
import { projectCopyOwnership } from '../recovery/joint-demand.js';
import type { Scope } from '../types.js';
import { providerKey, type BoundProviderGraph, type BoundProviderNode, type BoundRootBinding, type EdgeBinding, type ProviderKey } from './bound-graph.js';
import type { RecoveryStatus, ScopedObservation } from './world-observer.js';
import { hasProjectSupplementRenderer, platformPlacementPolicy } from './platform-policy.js';

export interface PhysicalUnitPresence {
  readonly bindingId: string;
  readonly physicalKey: string;
  readonly route: InstallRoute;
  readonly renderScope: Scope;
  readonly observationStatus: 'observed' | 'partial' | 'unobserved';
  readonly package: DeploymentObservation['package'];
  readonly ownership: DeploymentObservation['ownership'];
  readonly integrity: ObservedIntegrity;
  readonly registration: DeploymentObservation['registration'];
  readonly scopeRegistration?: Exclude<DeploymentObservation['scopeRegistration'], 'not-applicable'>;
  readonly scopeActivation?: DeploymentObservation['scopeActivation'];
  readonly nativeCopy?: {
    readonly presence: Exclude<NonNullable<DeploymentObservation['nativePackage']>, 'not-applicable'>;
    readonly integrity: NonNullable<DeploymentObservation['nativePackageIntegrity']>;
    readonly contentDigest?: string;
  };
  readonly supplements?: Readonly<NonNullable<DeploymentObservation['supplements']>>;
  readonly consumers: Readonly<DeploymentObservation['consumers']>;
  readonly installedVersion?: string;
  readonly installedSourceIdentity?: string;
  readonly installedComponents: Readonly<DeploymentObservation['components']>;
  readonly platformObservation: PublicDeploymentObservation;
  readonly observationDiagnostics?: readonly Diagnostic[];
}

export interface TargetAlignment {
  readonly inputMatch: 'current' | 'outdated' | 'not-applicable' | 'unverifiable';
  readonly outputHealth: 'intact' | 'missing' | 'damaged' | 'conflict' | 'unverifiable';
  readonly activationHealth: 'active' | 'disabled' | 'blocked' | 'not-applicable' | 'unverifiable';
  readonly permissionHealth: 'aligned' | 'input-drift' | 'output-missing' | 'degraded' | 'not-applicable';
  readonly capabilityOnlyEmpty: boolean;
  readonly intentionallyEmpty: boolean;
  readonly componentGaps: readonly RecoveryComponentGap[];
  readonly issues: readonly Diagnostic[];
}

export interface ProviderAssessment {
  readonly key: ProviderKey;
  readonly pluginId: string;
  readonly target: AgentId | null;
  readonly physicalScope: Scope;
  readonly expectedVersion?: string;
  readonly deployments: readonly PhysicalUnitPresence[];
  readonly commandState?: CommandPluginObservation['state'];
  readonly exclusions?: readonly PublicDeploymentExclusion[];
  readonly alignment: TargetAlignment;
}

export type { RootSummaryState } from '../ui/ui-contract.js';

export type DependencyStatusEntry =
  | { readonly kind: 'bound'; readonly pluginId: string; readonly providerScope: Scope; readonly viaPath: readonly string[];
    readonly assessment: ProviderAssessment }
  | { readonly kind: 'unbound'; readonly pluginId: string; readonly viaPath: readonly string[];
    readonly reasonCode: Extract<EdgeBinding, { kind: 'unbound' }>['reasonCode']; readonly diagnostic: Diagnostic };

export interface RootTargetStatus extends WireRootTargetStatus {
  readonly requirementState: BoundRootBinding['state'];
  readonly own: ProviderAssessment | null;
  readonly dependencies: readonly DependencyStatusEntry[];
  readonly surplusCopies?: readonly ProviderAssessment[];
  readonly satisfaction: RootSatisfactionState;
  readonly contributions?: Readonly<NonNullable<RecoveryTarget['contributions']>>;
}

export interface StatusCounts {
  readonly unit: 'target' | 'root';
  readonly ready: number;
  readonly updateAvailable: number;
  readonly notInstalled: number;
  readonly actionRequired: number;
  readonly damaged: number;
  readonly blocked: number;
  readonly unconfirmed: number;
  readonly notApplicable: number;
}

interface Declaration {
  readonly pluginId: string;
  readonly scope: Scope;
}
interface RootSummary {
  readonly pluginId: string;
  readonly requirementScope: Scope;
  readonly summary: RootSummaryState;
  readonly blockerCodes: readonly string[];
}

export interface StatusSelection {
  readonly plugins?: readonly string[];
  readonly targets?: readonly AgentId[];
  readonly scope?: Scope;
  readonly declarations?: readonly Declaration[];
}

export interface WorldObservation {
  readonly targets: readonly ScopedObservation[];
  readonly commandPlugins?: readonly CommandPluginObservation[];
  readonly declarations?: readonly Declaration[];
  readonly declarationsReadable?: boolean;
  readonly enabledTargets?: readonly AgentId[];
  readonly complete?: boolean;
  readonly requestComplete?: boolean;
  readonly residue?: 'present' | 'unknown' | 'absent';
}

export interface StatusReport {
  readonly dependencyInstallations: DependencyInstallation[];
  /** Declared targets in the selection, used for lifecycle results and counts. */
  readonly rootResults: readonly RootTargetStatus[];
  /** Status rows including explicitly selected dependency providers. */
  readonly selectedTargets: readonly RootTargetStatus[];
  readonly rootSummaries: readonly RootSummary[];
  readonly targetCounts: StatusCounts;
  readonly rootCounts: StatusCounts;
  readonly allSatisfied: boolean | null;
  readonly inSync: boolean | null;
  readonly requestComplete: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

const targetPriority: readonly RootSummaryState[] = [
  'excluded', 'unsupported', 'blocked', 'unconfirmed', 'damaged', 'not-installed', 'action-required', 'update-available',
  'dependency-update-needed', 'ready',
];
const rootPriority: readonly RootSummaryState[] = [
  'blocked', 'damaged', 'unconfirmed', 'not-installed', 'action-required', 'update-available',
  'dependency-update-needed', 'ready', 'excluded', 'unsupported',
];

function diagnostic(issue: RecoveryDiagnostic, severity: Diagnostic['severity'], subject?: Diagnostic['subject']): Diagnostic {
  return publicDiagnostic(issue, { ...subject, ...issue.subject }, severity);
}

function routeFor(target: ScopedObservation, after?: DeploymentObservation): InstallRoute {
  if (after?.physicalIdentity) return after.physicalIdentity.route;
  if (after?.nativeIdentity) return after.nativeIdentity.route;
  switch (target.agent) {
    case 'codex': return 'codex-marketplace';
    case 'claude': return 'claude-marketplace';
    case 'copilot': return 'copilot-marketplace';
    case 'opencode': return 'opencode-directory';
    case 'pi': return 'pi-package';
    case 'antigravity': return after?.nativePackage !== undefined ? 'antigravity-cli' : 'antigravity-directory';
    case 'grok': return 'grok-directory';
    case 'generic': return 'generic-skills';
  }
}

function unobservedDeployment(physicalKey: string): DeploymentObservation {
  return { physicalKey, package: 'unknown', registration: 'unknown', ownership: 'unknown',
    consumers: [], components: [], nativeIdentity: null,
    prerequisites: { agentConsumers: { observation: 'unknown', candidates: [], reasonCodes: [] } }, diagnostics: [] };
}

function physicalUnit(target: ScopedObservation, raw: { bindingId: string; products: DeploymentBinding['consumers']; after: DeploymentObservation },
  binding?: DeploymentBinding, node?: BoundProviderNode): PhysicalUnitPresence {
  const { after, bindingId } = raw;
  const route = binding?.route ?? routeFor(target, after);
  const shared = platformPlacementPolicy(target.agent).packageLayout === 'shared-user-package';
  const renderScope = (target.renderUnits ?? node?.renderUnits)?.find((unit) =>
    unit.physicalKey === after.physicalKey && unit.output !== 'supplement')?.renderScope.kind ?? (shared ? 'user' : target.scope);
  const observationStatus = after.package === 'unknown' && after.registration === 'unknown' && after.ownership === 'unknown'
    && after.components.length === 0 && after.consumers.length === 0 && !after.supplements?.some((entry) => entry.presence !== 'unknown')
    ? 'unobserved' : after.package === 'unknown' || after.registration === 'unknown' || after.ownership === 'unknown' ? 'partial' : 'observed';
  const integrity = after.packageIntegrity
    ?? (after.package === 'absent' || after.package === 'not-applicable' ? 'not-applicable'
      : after.package === 'present' && after.ownership === 'aw' && target.observation === 'verified' ? 'intact' : 'unverifiable');
  const packageOwnership = after.packageOwnership ?? after.ownership;
  const installedComponents = [...new Map([...after.components, ...after.packageComponents ?? []]
    .map((entry) => [entry.id, entry])).values()].filter((entry) => entry.presence === 'present');
  const installedVersion = after.packageVersion ?? (after.package === 'present' && after.ownership === 'aw' && integrity === 'intact'
    ? target.installedVersion : undefined);
  return { bindingId, physicalKey: after.physicalKey, route, renderScope, observationStatus,
    package: after.package, ownership: packageOwnership, integrity, registration: after.registration,
    ...(after.scopeRegistration && after.scopeRegistration !== 'not-applicable' ? { scopeRegistration: after.scopeRegistration } : {}),
    ...(after.scopeActivation ? { scopeActivation: after.scopeActivation } : {}),
    ...(after.nativePackage && after.nativePackage !== 'not-applicable' ? { nativeCopy: { presence: after.nativePackage,
      integrity: after.nativePackageIntegrity ?? 'unverifiable',
      ...(after.nativePackageContentDigest ? { contentDigest: after.nativePackageContentDigest } : {}) } } : {}),
    ...(after.supplements?.length ? { supplements: after.supplements } : {}),
    consumers: after.consumers, installedComponents,
    ...(installedVersion ? { installedVersion } : {}),
    ...(after.packageSourceIdentity ? { installedSourceIdentity: after.packageSourceIdentity } : {}),
    platformObservation: projectDeploymentObservation(raw),
    ...(after.diagnostics.length ? { observationDiagnostics: after.diagnostics.map((issue) =>
      diagnostic(issue, issue.severity, issue.subject)) } : {}) };
}

function observedDeployments(target: ScopedObservation, node: BoundProviderNode | undefined, consumer: ScopedObservation | undefined,
  projectRoles: boolean): PhysicalUnitPresence[] {
  const bindings = target.bindings ?? node?.bindings.filter((binding) => binding.scope.kind === target.scope) ?? [];
  const observed = new Map((target.deploymentReceipts ?? []).map((entry) => [entry.bindingId, entry]));
  const deployments = new Map<string, { bindingId: string; products: DeploymentBinding['consumers']; after: DeploymentObservation }>(observed);
  for (const entry of target.deploymentObservations ?? []) deployments.set(entry.bindingId, entry);
  if (!deployments.size && target.delivery?.kind === 'agent-skills') {
    const content = target.content ?? 'unknown';
    const owned = (target.installedComponentCount ?? 0) > 0 || content === 'satisfied' && !target.intentionalEmpty && !target.capabilityOnlyEmpty
      && target.satisfaction !== 'not-applicable';
    const physicalKey = bindings[0]?.physicalKey ?? providerKey(target.agent, target.scope, target.pluginId);
    const bindingId = bindings[0]?.id ?? physicalKey;
    deployments.set(bindingId, { bindingId, products: bindings[0]?.consumers ?? [], after: {
      ...unobservedDeployment(physicalKey), registration: 'not-applicable',
      package: owned ? 'present' : content === 'absent' ? 'absent' : 'unknown',
      ownership: owned ? 'aw' : content === 'absent' ? 'absent' : 'unknown',
      ...(target.installedVersion && owned ? { packageVersion: target.installedVersion } : {}),
      components: (target.installedComponentIds ?? []).map((id) => ({ id, presence: 'present', reasonCodes: [] })),
    } });
  }
  for (const binding of bindings) if (!deployments.has(binding.id)) deployments.set(binding.id, {
    bindingId: binding.id, products: binding.consumers, after: unobservedDeployment(binding.physicalKey),
  });
  return [...deployments.values()].map((entry) => {
    const binding = bindings.find(({ id }) => entry.bindingId === id);
    const view = consumer?.deploymentObservations?.find(({ after }) => after.physicalKey === entry.after.physicalKey);
    if (!view) return physicalUnit(target, entry, binding, node);

    // The package is shared. A Project renderer supplies its own roles alongside the User outputs.
    const supplements = projectRoles ? [...entry.after.supplements ?? [], ...view.after.supplements ?? []] : entry.after.supplements;
    const components = projectRoles ? [...new Map([...entry.after.components, ...view.after.components]
      .map((component) => [component.id, component])).values()] : entry.after.components;
    const { configuration, scopeRegistration, scopeActivation, consumers } = view.after;
    const providerCodes = new Set(entry.after.diagnostics.map(({ code }) => code));
    const diagnostics = [...entry.after.diagnostics, ...view.after.diagnostics.filter(({ code }) => consumerIssue(code, providerCodes, projectRoles))];
    return physicalUnit(target, { ...entry, after: { ...entry.after, configuration, scopeRegistration, scopeActivation,
      consumers, components, supplements, diagnostics } }, binding, node);
  });
}

const observationUncertainty = /(?:Unconfirmed|Unobserved|Unreadable|ReadFailed|ProbeFailed|ObservationFailed|ObservationUnavailable|InspectionFailed|VerificationFailed|LockInvalid)$/u;

const effectiveActivationCodes = new Set(['nativeActivationBlocked', 'nativeActivationDisabled', 'nativeActivationUnconfirmed',
  'codexProjectActivationUnconfirmed']);
const consumerObservationCodes = new Set(['nativeRegistrationMissing', 'nativeRegistrationUnconfirmed', 'nativeObservationFailed',
  'nativeObservationUnavailable', 'nativeMarketplaceUnconfirmed', 'deploymentLayoutUnconfirmed', 'deploymentOwnershipConflict']);

const supplementIssueCodes = new Set(['supplementOwnershipConflict', 'componentOutputMissing', 'componentOutputUnconfirmed',
  'platformContentDrift', 'platformInputDrift', 'dynamicExpectationUnconfirmed']);

function consumerIssue(code: string, providerCodes: ReadonlySet<string>, projectRoles: boolean): boolean {
  return effectiveActivationCodes.has(code) || code === 'nativeConfigurationUnreadable' || code === 'nativeTrustRequired'
    || consumerObservationCodes.has(code) && !providerCodes.has(code) || projectRoles && supplementIssueCodes.has(code);
}

function assessmentIssues(observation: ScopedObservation, keep: (issue: RecoveryDiagnostic) => boolean): Diagnostic[] {
  const subject = { pluginId: observation.pluginId, target: observation.agent, scope: observation.scope };
  const recoverablePreparation = observation.agent === 'generic' || observation.content === 'absent' || observation.content === 'drifted';
  return [
    ...observation.blockers.filter(keep).map((entry) => diagnostic(entry, isDeliveryNoticeCode(entry.code)
      || entry.code === 'needs-preparation' && recoverablePreparation
      || entry.code !== 'nativeStateUnreadable' && observationUncertainty.test(entry.code) ? 'warning' : 'error', subject)),
    ...observation.reasons?.filter(keep).map((entry) => diagnostic(entry, 'warning', subject)) ?? [],
  ];
}

export function projectProviderAssessment(target: ScopedObservation, node?: BoundProviderNode, consumer?: ScopedObservation): ProviderAssessment {
  const projectRoles = target.scope === 'user' && consumer?.scope === 'project' && hasProjectSupplementRenderer(target.agent, node?.plugin?.manifest);
  const deployments = observedDeployments(target, node, consumer, projectRoles);
  const subject = { pluginId: target.pluginId, target: target.agent, scope: target.scope };
  const providerCodes = new Set([...target.blockers, ...target.reasons ?? []].map(({ code }) => code));
  // The Project view can report an inherited User disable as effective in the Project.
  const inheritedDisable = providerCodes.has('nativeActivationDisabled')
    && consumer?.reasons?.some(({ code }) => code === 'nativeActivationDisabled')
    && !consumer.deploymentObservations?.some(({ after }) => after.configuration?.activation === 'disabled');
  const issues = [
    ...assessmentIssues(target, ({ code }) => !consumer || !effectiveActivationCodes.has(code)
      || code === 'nativeActivationDisabled' && inheritedDisable === true),
    ...consumer ? assessmentIssues(consumer, ({ code }) => consumerIssue(code, providerCodes, projectRoles)
      && (code !== 'nativeActivationDisabled' || !inheritedDisable)) : [],
  ];
  if (target.content === 'conflict' && !issues.some(({ severity }) => severity === 'error')) {
    const code = target.agent === 'generic' ? 'portableOutputConflict' : 'deploymentOwnershipConflict';
    issues.push(publicDiagnostic(code, subject));
  }
  const codes = new Set(issues.map(({ code }) => code));
  const expectedVersion = node?.plugin?.manifest.version ?? target.expectedVersion;
  const installedVersions = [target.installedVersion, ...deployments.map((unit) => unit.installedVersion)].filter(Boolean);
  const versionDrift = expectedVersion !== undefined && installedVersions.some((version) => version !== expectedVersion);
  const excluded = target.satisfaction === 'excluded' || target.satisfaction === 'unsupported';
  const emptyConsumer = !projectRoles || consumer.capabilityOnlyEmpty || consumer.intentionalEmpty;
  const capabilityOnlyEmpty = Boolean((target.capabilityOnlyEmpty ?? target.satisfaction === 'not-applicable') && emptyConsumer);
  const intentionallyEmpty = Boolean(target.intentionalEmpty && !capabilityOnlyEmpty && emptyConsumer);
  const empty = capabilityOnlyEmpty || intentionallyEmpty;
  const versionKnownCurrent = expectedVersion !== undefined && installedVersions.includes(expectedVersion);
  const permissionIssues = issues.filter((entry) => entry.subject?.field === 'permissions');
  const permissionReasons = new Set(permissionIssues.map((entry) => entry.detail?.reasonCode ?? entry.code));
  const packageIssues = new Set(issues.filter((entry) => entry.subject?.field !== 'permissions').map(({ code }) => code));
  const permissionHealth: TargetAlignment['permissionHealth'] =
    codes.has('permissionOwnershipDegraded') || permissionReasons.has('permissionOwnershipDegraded')
      || permissionReasons.has('grok-project-trust-required') ? 'degraded'
      : codes.has('permissionOutputMissing') || permissionReasons.has('permissionOutputMissing') ? 'output-missing'
        : codes.has('permissionInputDrift') || permissionReasons.has('permissionInputDrift') ? 'input-drift'
          : target.deploymentObservations?.some(({ after }) => after.permissionsVerified) ? 'aligned' : 'not-applicable';
  const materializedContent = target.materializedContent ?? target.content;
  const needsInputEvidence = codes.has('needs-preparation') || codes.has('dynamicExpectationUnconfirmed');
  const staleNativeCopy = (target.deploymentObservations ?? target.deploymentReceipts)?.some(({ after }) =>
    after.packageIntegrity === 'intact' && after.nativePackageIntegrity === 'intact'
    && after.packageContentDigest && after.nativePackageContentDigest && after.packageContentDigest !== after.nativePackageContentDigest);
  const inputMatch: TargetAlignment['inputMatch'] = excluded || empty ? 'not-applicable'
    : versionDrift || staleNativeCopy || codes.has('platformInputDrift') || permissionHealth === 'input-drift' ? 'outdated'
      : !needsInputEvidence && (materializedContent === 'satisfied' || versionKnownCurrent) ? 'current' : 'unverifiable';

  const hasPackageDamage = deployments.some((unit) => unit.integrity === 'corrupted' || unit.nativeCopy?.integrity === 'corrupted'
    || unit.supplements?.some((entry) => entry.integrity === 'corrupted'));
  const knownIntact = deployments.length > 0 && deployments.every((unit) =>
    (unit.integrity === 'intact' || unit.package === 'absent' && unit.supplements?.some((entry) => entry.presence === 'present' && entry.integrity === 'intact'))
    && (unit.nativeCopy === undefined || unit.nativeCopy.presence === 'present' && unit.nativeCopy.integrity === 'intact'));
  const hasMissingPackage = packageIssues.has('platformPackageMissing') || packageIssues.has('nativePackageMissing');
  const registrationUnknown = target.content === 'unknown' && codes.has('piProjectRegistrationNotVisible');
  const hasMissingComponent = packageIssues.has('componentOutputMissing');
  const missingComponentDamage = hasMissingComponent && !hasMissingPackage
    && deployments.some((unit) => unit.package === 'present')
    && (!knownIntact || materializedContent === 'absent' && inputMatch === 'current'
      || projectRoles && consumer.materializedContent === 'absent');
  const retainedOutput = empty && codes.has('previousDeploymentRetained');
  const knownEmpty = empty && target.content === 'satisfied';
  const outputHealth: TargetAlignment['outputHealth'] =
    target.content === 'conflict' || projectRoles && consumer.content === 'conflict' || deployments.some(({ platformObservation: { after } }) =>
      after.ownership === 'foreign' || after.ownership === 'shared') ? 'conflict'
      : registrationUnknown ? 'unverifiable'
      : hasPackageDamage || packageIssues.has('platformContentDrift') || missingComponentDamage ? 'damaged'
        : materializedContent === 'absent' && (!knownIntact || hasMissingComponent && inputMatch !== 'outdated') || hasMissingPackage ? 'missing'
          : projectRoles && (codes.has('componentOutputUnconfirmed') || codes.has('dynamicExpectationUnconfirmed')) ? 'unverifiable'
            : knownEmpty || retainedOutput || materializedContent === 'satisfied' || knownIntact ? 'intact' : 'unverifiable';

  const activationDeployments = consumer ? consumer.deploymentObservations?.map(({ after }) => after) ?? [] : deployments;
  const hasEvidenceOfActiveConsumption = activationDeployments.length > 0 && activationDeployments.every((unit) =>
    unit.scopeActivation === 'enabled' || unit.consumers.length > 0 && unit.consumers.every((consumer) =>
      consumer.activation === 'enabled' || consumer.activation === 'not-applicable'));
  // A project root needs its own activation. An inherited User provider needs effective project consumption.
  const codexProjectActivationUnconfirmed = target.agent === 'codex' && target.scope === 'project'
    && (node?.physicalScope ?? target.scope) === 'project'
    && deployments.some((unit) => unit.scopeActivation === 'unknown');
  const grokPermissionOnly = target.agent === 'grok' && materializedContent === 'satisfied' && permissionHealth !== 'not-applicable';
  const hasNoActivation = deployments.length > 0 && deployments.every((unit) =>
    ['generic-skills', 'pi-package', 'antigravity-directory', 'opencode-directory'].includes(unit.route)
    || grokPermissionOnly && unit.package === 'absent' && ['absent', 'not-applicable'].includes(unit.registration)
    || target.content !== 'unknown' && unit.package === 'absent' && unit.supplements?.some(({ presence }) => presence === 'present') && !hasMissingPackage);
  const activationHealth: TargetAlignment['activationHealth'] =
    codes.has('nativeActivationBlocked') || target.scope === 'project' && codes.has('grokProjectAuthorizationDenied')
      || codes.has('piProjectTrustDenied') || codes.has('codexProjectTrustDenied')
      || target.scope === 'project' && deployments.some((unit) => unit.platformObservation.after.hostProjectTrust === 'denied')
      || activationDeployments.some((unit) => unit.scopeActivation === 'blocked')
      || target.scope === 'project' && deployments.some((unit) => unit.route === 'grok-directory'
        && unit.platformObservation.after.grokScopeAuthorization === 'denied'
        && unit.platformObservation.after.hostProjectTrust !== 'required') ? 'blocked'
      : codes.has('nativeActivationDisabled') || activationDeployments.some((unit) => unit.scopeActivation === 'disabled')
        || codes.has('nativeRegistrationMissing') ? 'disabled'
        : hasNoActivation || target.agent === 'generic' || empty || excluded ? 'not-applicable'
          : codexProjectActivationUnconfirmed || codes.has('nativeActivationUnconfirmed')
            || codes.has('nativeRegistrationUnconfirmed') ? 'unverifiable'
            : (consumer ?? target).content === 'satisfied' || hasEvidenceOfActiveConsumption ? 'active' : 'unverifiable';
  return { key: node?.key ?? providerKey(target.agent, target.scope, target.pluginId), pluginId: target.pluginId, target: target.agent,
    physicalScope: node?.physicalScope ?? target.scope, expectedVersion, deployments,
    ...(target.deploymentExclusions?.length ? { exclusions: target.deploymentExclusions.map(projectDeploymentExclusion) } : {}),
    alignment: { inputMatch, outputHealth, activationHealth, permissionHealth, capabilityOnlyEmpty, intentionallyEmpty,
      componentGaps: [...projectComponentDelivery(target).componentGaps ?? [],
        ...projectRoles ? projectComponentDelivery(consumer).componentGaps?.filter((gap) => gap.renderScope === 'project') ?? [] : []], issues } };
}

export function assessmentSummary(own: ProviderAssessment | null): RootSummaryState {
  if (!own) return 'unconfirmed';
  const { inputMatch, outputHealth, activationHealth, permissionHealth, capabilityOnlyEmpty, intentionallyEmpty, issues } = own.alignment;
  if (outputHealth === 'conflict' || activationHealth === 'blocked' || issues.some(({ severity }) => severity === 'error')) return 'blocked';
  if ((capabilityOnlyEmpty || intentionallyEmpty) && issues.some(({ code }) => code === 'previousDeploymentRetained')) return 'action-required';
  if ((capabilityOnlyEmpty || intentionallyEmpty) && outputHealth === 'intact') return 'ready';
  if (permissionHealth === 'degraded' || outputHealth === 'unverifiable'
    || activationHealth === 'unverifiable' && outputHealth !== 'missing') return 'unconfirmed';
  if (outputHealth === 'damaged') return 'damaged';
  if (outputHealth === 'missing') return 'not-installed';
  if (activationHealth === 'disabled' || permissionHealth === 'output-missing'
    || issues.some(({ code }) => code === 'projectSkillDuplicatePending' || code === 'antigravityProjectPackageMigrationPending')) return 'action-required';
  if (inputMatch === 'outdated' || permissionHealth === 'input-drift') return 'update-available';
  const ownershipUnconfirmed = own.deployments.some((unit) => unit.package === 'present' && unit.platformObservation.after.ownership === 'unknown');
  return inputMatch === 'unverifiable' || ownershipUnconfirmed ? 'unconfirmed' : 'ready';
}

// Display precedence may put uncertainty first. Convergence must still account for a known failure.
function hasKnownFailure(assessment: ProviderAssessment | null): boolean {
  const summary = assessmentSummary(assessment);
  if (summary === 'ready' || !assessment) return false;
  if (summary !== 'unconfirmed' && summary !== 'blocked') return true;
  const { inputMatch, outputHealth, activationHealth, permissionHealth, issues } = assessment.alignment;
  return inputMatch === 'outdated' || outputHealth === 'missing' || outputHealth === 'damaged' || outputHealth === 'conflict'
    || activationHealth === 'disabled' || activationHealth === 'blocked'
    || issues.some(({ severity, code }) => severity === 'error' && !observationUncertainty.test(code)
      && code !== 'portablePreparationFailed' && code !== 'needs-preparation')
    || permissionHealth === 'input-drift' || permissionHealth === 'output-missing';
}

function summarizeTarget(input: Omit<RootTargetStatus, 'summary' | 'satisfaction' | 'blockerCodes'>, blockers: readonly Diagnostic[] = []): RootTargetStatus {
  const { requirementState, own, dependencies, surplusCopies } = input;
  const summaries = [assessmentSummary(own), ...dependencies.map((entry): RootSummaryState => {
    if (entry.kind === 'unbound') return 'blocked';
    const summary = assessmentSummary(entry.assessment);
    return summary === 'update-available' ? 'dependency-update-needed' : summary;
  })];
  for (const copy of surplusCopies ?? []) summaries.push(copy.deployments.some((unit) => unit.ownership !== 'aw' && unit.ownership !== 'absent')
    || assessmentSummary(copy) === 'blocked' ? 'blocked' : 'action-required');
  const blockerCodes = [...new Set([
    ...blockers.map(({ code }) => code),
    ...[own, ...dependencies.flatMap((entry) => entry.kind === 'bound' ? [entry.assessment] : []), ...(surplusCopies ?? [])]
      .flatMap((assessment) => assessment?.alignment.issues.filter(({ severity }) => severity === 'error').map(({ code }) => code) ?? []),
    ...dependencies.flatMap((entry) => entry.kind === 'unbound' ? [entry.reasonCode] : []),
  ])];
  const summary = requirementState === 'excluded' || requirementState === 'unsupported' ? requirementState
    : requirementState === 'unresolved' || blockerCodes.length ? 'blocked'
      : targetPriority.find((state) => summaries.includes(state)) ?? 'unconfirmed';
  const empty = own && (own.alignment.intentionallyEmpty || own.alignment.capabilityOnlyEmpty);
  const satisfaction = summary === 'excluded' || summary === 'unsupported' || summary === 'ready' && empty ? 'not-applicable'
    : summary === 'ready' ? 'satisfied' : summary === 'unconfirmed' ? 'unknown' : 'pending';
  return { ...input, summary, satisfaction, blockerCodes };
}

export function projectRootTarget(target: RecoveryTarget, dependencies: readonly DependencyStatusEntry[] = []): RootTargetStatus {
  const requirementState = target.satisfaction === 'excluded' || target.satisfaction === 'unsupported' ? target.satisfaction : 'required';
  return summarizeTarget({ pluginId: target.pluginId, requirementScope: target.requirementScope ?? target.scope, target: target.agent,
    requirementState, own: projectProviderAssessment(target), dependencies,
    ...(target.contributions?.length ? { contributions: target.contributions } : {}) });
}

function countSummaries(unit: StatusCounts['unit'], summaries: readonly RootSummaryState[]): StatusCounts {
  const counts = { unit, ready: 0, updateAvailable: 0, notInstalled: 0, actionRequired: 0, damaged: 0, blocked: 0, unconfirmed: 0, notApplicable: 0 };
  for (const summary of summaries) {
    switch (summary) {
      case 'update-available': case 'dependency-update-needed': counts.updateAvailable++; break;
      case 'not-installed': counts.notInstalled++; break;
      case 'action-required': counts.actionRequired++; break;
      case 'excluded': case 'unsupported': counts.notApplicable++; break;
      default: counts[summary]++;
    }
  }
  return counts;
}

export function countStatusTargets(targets: readonly RootTargetStatus[]): StatusCounts {
  return countSummaries('target', targets.map(({ summary }) => summary));
}

function summarizeRoots(targets: readonly RootTargetStatus[], declarations: readonly Declaration[] = [],
  missingTargetCode = 'localTargetsRequired'): RootSummary[] {
  const groups = new Map<string, { pluginId: string; requirementScope: Scope; targets: RootTargetStatus[] }>();
  for (const { pluginId, scope } of declarations) groups.set(JSON.stringify([pluginId, scope]), { pluginId, requirementScope: scope, targets: [] });
  for (const target of targets) {
    const { pluginId, requirementScope } = target;
    const key = JSON.stringify([pluginId, requirementScope]);
    const group = groups.get(key);
    if (group) group.targets.push(target);
    else groups.set(key, { pluginId, requirementScope, targets: [target] });
  }
  return [...groups.values()].map(({ pluginId, requirementScope, targets: positions }) => ({ pluginId, requirementScope,
    summary: rootPriority.find((state) => positions.some((position) => position.summary === state)) ?? 'blocked',
    blockerCodes: positions.length ? [...new Set(positions.flatMap(({ blockerCodes }) => blockerCodes))] : [missingTargetCode],
  }));
}

export function countStatusRoots(targets: readonly RootTargetStatus[], declarations: readonly Declaration[] = []): StatusCounts {
  return countSummaries('root', summarizeRoots(targets, declarations).map(({ summary }) => summary));
}

export function matchesStatusPlugin(pluginId: string, plugins?: readonly string[]): boolean {
  return !plugins?.length || plugins.some((selector) => selector === pluginId
    || !selector.includes('/') && pluginId.slice(pluginId.indexOf('/') + 1) === selector);
}

function incomingDependencies(graph: BoundProviderGraph, root: ProviderKey,
  transitiveProviders: readonly ProviderKey[]): ReadonlyMap<ProviderKey, ReadonlySet<ProviderKey>> {
  const incoming = new Map<ProviderKey, Set<ProviderKey>>();
  const reachable = new Set(transitiveProviders);
  for (const consumer of [root, ...transitiveProviders]) {
    for (const edge of graph.providers.get(consumer)?.edges ?? []) {
      if (edge.kind !== 'bound' || !reachable.has(edge.provider)) continue;
      const parents = incoming.get(edge.provider);
      if (parents) parents.add(consumer);
      else incoming.set(edge.provider, new Set([consumer]));
    }
  }
  return incoming;
}

function pathsToProvider(graph: BoundProviderGraph, root: ProviderKey, provider: ProviderKey,
  incoming: ReadonlyMap<ProviderKey, ReadonlySet<ProviderKey>>): string[][] {
  const result: string[][] = [];
  const active = new Set<ProviderKey>();
  const path: string[] = [];
  function visit(key: ProviderKey): void {
    const node = graph.providers.get(key);
    if (!node || active.has(key)) return;
    path.push(node.pluginId);
    if (key === root) result.push([...path].reverse());
    else {
      active.add(key);
      for (const parent of incoming.get(key) ?? []) visit(parent);
      active.delete(key);
    }
    path.pop();
  }
  visit(provider);
  return result;
}

function assessCommandProvider(node: BoundProviderNode, observation?: CommandPluginObservation): ProviderAssessment {
  const state = observation?.state ?? 'uninstalled';
  return { key: node.key, pluginId: node.pluginId, target: null, physicalScope: 'user', commandState: state,
    expectedVersion: observation?.expectedVersion, deployments: [],
    alignment: {
      inputMatch: state === 'outdated' || state === 'configDrifted' ? 'outdated' : state === 'installed' ? 'current' : 'unverifiable',
      outputHealth: observation?.issue?.code === 'pluginKindConflict' ? 'conflict' : state === 'damaged' ? 'damaged'
        : state === 'uninstalled' ? 'missing' : observation?.package ? 'intact' : 'missing',
      activationHealth: 'not-applicable', permissionHealth: 'not-applicable',
      capabilityOnlyEmpty: false, intentionallyEmpty: false, componentGaps: [],
      issues: observation?.issue ? [diagnostic({ code: observation.issue.code, message: observation.issue.message }, 'error', { pluginId: node.pluginId, scope: 'user' })] : [],
    } };
}

export function evaluateStatus(graph: BoundProviderGraph, world: WorldObservation, selection: StatusSelection = {}): StatusReport {
  const observed = new Map(world.targets.map((target) => [providerKey(target.agent, target.scope, target.pluginId), target]));
  const assessments = new Map<string, ProviderAssessment>();
  const commandPlugins = new Map(world.commandPlugins?.map((item) => [item.pluginId, item]));
  const allowedScope = (scope: Scope) => !selection.scope || scope === selection.scope;
  const allowedTarget = (target: AgentId | null) => target === null || !selection.targets || selection.targets.includes(target);
  const selectedRoots = (root: BoundRootBinding) => allowedScope(root.requirementScope) && allowedTarget(root.target)
    && matchesStatusPlugin(root.rootPluginId, selection.plugins);
  const requiredProviders = new Set(graph.roots.filter(({ state }) => state === 'required')
    .flatMap(({ ownProvider, transitiveProviders }) => ownProvider ? [ownProvider, ...transitiveProviders] : transitiveProviders));

  function assessment(key: ProviderKey, requirementScope: Scope): ProviderAssessment | null {
    const node = graph.providers.get(key);
    if (!node) return null;
    if (node.kind === 'command') return assessCommandProvider(node, commandPlugins.get(node.pluginId));
    const shared = platformPlacementPolicy(node.target).packageLayout === 'shared-user-package';
    const consumerView = shared && requirementScope !== node.physicalScope
      ? observed.get(providerKey(node.target, requirementScope, node.pluginId)) : undefined;
    const physical = observed.get(key);
    const cacheKey = JSON.stringify([key, consumerView?.scope ?? node.physicalScope]);
    const cached = assessments.get(cacheKey);
    if (cached) return cached;
    const result = projectProviderAssessment(physical ?? { pluginId: node.pluginId, agent: node.target, scope: node.physicalScope,
      delivery: null, execution: 'not-run', observation: 'unknown', content: 'unknown', blockers: [], requiredBy: [] },
    node, consumerView);
    assessments.set(cacheKey, result);
    return result;
  }

  function dependenciesOf(start: ProviderKey, path: readonly string[], root: BoundRootBinding): DependencyStatusEntry[] {
    const allowed = new Set(root.transitiveProviders);
    const unbound = new Set(root.unboundEdges);
    const dependencies: DependencyStatusEntry[] = [];
    const visited = new Set<ProviderKey>([start]);
    const pending = [{ key: start, path }];
    for (let index = 0; index < pending.length; index++) {
      const parent = pending[index]!;
      for (const edge of graph.providers.get(parent.key)?.edges ?? []) {
        const viaPath = [...parent.path, edge.dependencyPluginId];
        if (edge.kind === 'unbound') {
          if (unbound.delete(edge)) dependencies.push({ kind: 'unbound', pluginId: edge.dependencyPluginId, viaPath,
            reasonCode: edge.reasonCode, diagnostic: diagnostic(edge.diagnostic, edge.diagnostic.severity) });
        } else if (allowed.has(edge.provider) && !visited.has(edge.provider)) {
          visited.add(edge.provider);
          const provider = assessment(edge.provider, root.requirementScope);
          if (provider) dependencies.push({ kind: 'bound', pluginId: edge.dependencyPluginId, providerScope: provider.physicalScope,
            viaPath, assessment: provider });
          pending.push({ key: edge.provider, path: viaPath });
        }
      }
    }
    // Reachability can reject an otherwise bound edge for a cycle or closure limit.
    for (const edge of unbound) {
      if (start !== root.ownProvider) continue;
      dependencies.push({ kind: 'unbound', pluginId: edge.dependencyPluginId, viaPath: [...path, edge.dependencyPluginId],
        reasonCode: edge.reasonCode, diagnostic: diagnostic(edge.diagnostic, edge.diagnostic.severity) });
    }
    return dependencies;
  }

  function surplusCopies(root: BoundRootBinding, dependencies: readonly DependencyStatusEntry[]): ProviderAssessment[] {
    if (root.target === null || root.requirementScope !== 'project' || platformPlacementPolicy(root.target).packageLayout === 'shared-user-package') return [];
    return dependencies.flatMap((edge) => {
      if (edge.kind !== 'bound' || edge.providerScope !== 'user') return [];
      const key = providerKey(root.target, 'project', edge.pluginId);
      if (requiredProviders.has(key)) return [];
      const evidence = observed.get(key);
      const units = evidence?.deploymentObservations;
      const retained = units?.some(({ after }) => after.package === 'present'
        || after.ownership === 'foreign' || after.ownership === 'shared' || after.antigravityLegacyProjectPackage?.state !== undefined
        || after.supplements?.some(({ presence }) => presence !== 'absent'));
      if (!evidence || !units || !retained) return [];
      const safe = !evidence.blockers.length && units.every(({ after }) => projectCopyOwnership(after) !== 'blocked');
      const issue: RecoveryDiagnostic = { code: safe ? 'projectSkillDuplicatePending' : 'projectSkillProviderConflict',
        message: safe ? 'Sync the Project plugin to retire its previous copy of the User Skill dependency.'
          : 'Check the existing Project copy before using the User Skill dependency.' };
      return [projectProviderAssessment({ ...evidence,
        ...(safe ? { reasons: [...evidence.reasons ?? [], issue] } : { blockers: [...evidence.blockers, issue] }),
      }, graph.providers.get(key))];
    });
  }

  const globalTargets = graph.roots.map((root) => {
    const path = [root.rootPluginId];
    const dependencies = root.ownProvider ? dependenciesOf(root.ownProvider, path, root) : [];
    const observedOwn = root.ownProvider ? assessment(root.ownProvider, root.requirementScope) : null;
    const own = root.state === 'required' || observedOwn?.commandState || observedOwn?.deployments.some((unit) => unit.observationStatus !== 'unobserved') ? observedOwn : null;
    const surplus = surplusCopies(root, dependencies);
    return { root, target: summarizeTarget({ pluginId: root.rootPluginId, target: root.target, requirementScope: root.requirementScope,
      requirementState: root.state, own, dependencies, ...(surplus.length ? { surplusCopies: surplus } : {}) }, root.blockers) };
  });
  const selectedBindings = globalTargets.filter(({ root }) => selectedRoots(root));
  const rootResults = selectedBindings.map(({ target }) => target);
  let selectedTargets = rootResults;
  if (selection.plugins?.length) {
    const selectionKey = (pluginId: string, target: AgentId | null, requirementScope: Scope, physicalProvider?: ProviderKey) =>
      JSON.stringify([pluginId, target, requirementScope, physicalProvider]);
    const rows = new Map(rootResults.map((result) => {
      const { pluginId, target, requirementScope, own } = result;
      const key = selectionKey(pluginId, target, requirementScope, own?.key);
      return [key, result] as const;
    }));
    for (const { root, target } of globalTargets) {
      if (!root.ownProvider || !allowedScope(root.requirementScope) || !allowedTarget(root.target)) continue;
      let incoming: ReturnType<typeof incomingDependencies> | undefined;
      for (const entry of target.dependencies) {
        if (entry.kind !== 'bound' || !matchesStatusPlugin(entry.pluginId, selection.plugins)) continue;
        const key = selectionKey(entry.pluginId, root.target, root.requirementScope, entry.assessment.key);
        const previous = rows.get(key);
        // The status summaries visit each provider once. Enumerate alternate paths only for selected providers.
        incoming ??= incomingDependencies(graph, root.ownProvider, root.transitiveProviders);
        const paths = pathsToProvider(graph, root.ownProvider, entry.assessment.key, incoming);
        const contributions = [...previous?.contributions ?? [],
          ...paths.map((path) => ({ root: root.rootPluginId, scope: root.requirementScope, path }))];
        if (previous) {
          rows.set(key, { ...previous, contributions });
          continue;
        }
        const nested = dependenciesOf(entry.assessment.key, entry.viaPath, root);
        const surplus = surplusCopies(root, [entry, ...nested]);
        rows.set(key, summarizeTarget({ pluginId: entry.pluginId, requirementScope: root.requirementScope, target: root.target,
          requirementState: 'required', own: entry.assessment, contributions, dependencies: nested,
          ...(surplus.length ? { surplusCopies: surplus } : {}) }));
      }
    }
    selectedTargets = [...rows.values()];
  }

  const declarations = world.declarations ?? [];
  const selectedDeclarations = (selection.declarations ?? declarations).filter(({ pluginId, scope }) =>
    allowedScope(scope) && matchesStatusPlugin(pluginId, selection.plugins));
  const policyError = graph.errors.find(({ code }) => code === 'deploymentPreferencesInvalid' || code === 'deploymentPreferencesUnavailable');
  const rootSummaries = summarizeRoots(rootResults, selectedDeclarations, policyError?.code);
  const enabledTargets = globalTargets.filter(({ root }) => !world.enabledTargets
    || root.target === null || world.enabledTargets.includes(root.target)).map(({ target }) => target);
  const globalSummaries = summarizeRoots(enabledTargets, declarations, policyError?.code);
  const knownFailure = graph.complete && globalSummaries.some(({ blockerCodes }) => blockerCodes.includes('localTargetsRequired'))
    || enabledTargets.some(({ requirementState, blockerCodes, own, dependencies, surplusCopies }) => {
      if (requirementState === 'excluded' || requirementState === 'unsupported') return false;
      if (requirementState === 'unresolved') return blockerCodes.some((code) =>
        ['pluginUnavailable', 'sourceIdentityMismatch', 'awCapabilityUnsupported'].includes(code));
      return hasKnownFailure(own) || dependencies.some((entry) => entry.kind === 'bound' ? hasKnownFailure(entry.assessment)
        : entry.reasonCode !== 'providerUnobserved' && entry.reasonCode !== 'intentUnreadable')
        || Boolean(surplusCopies?.length);
    });
  const allSatisfied = world.declarationsReadable === false ? null : knownFailure ? false
    : !graph.complete || world.complete === false || globalSummaries.some(({ summary }) => summary === 'unconfirmed' || summary === 'blocked') ? null : true;
  const inSync = world.declarationsReadable === false ? null : allSatisfied === false || world.residue === 'present' ? false
    : allSatisfied === null || world.residue === 'unknown' ? null : true;
  const requestComplete = world.declarationsReadable !== false && !policyError && (world.requestComplete ?? world.complete ?? graph.complete)
    && selectedTargets.every(({ summary }) => summary !== 'unconfirmed');
  const rootedDiagnostics = new Set(graph.roots.flatMap(({ blockers }) => blockers));
  const diagnostics = [...graph.errors.filter((issue) => !rootedDiagnostics.has(issue)),
    ...selectedBindings.flatMap(({ root }) => root.blockers),
    ...selectedTargets.filter(({ requirementState }) => requirementState !== 'excluded' && requirementState !== 'unsupported').flatMap((target) => [
      ...target.own?.alignment.issues ?? [],
      ...target.dependencies.flatMap((entry) => entry.kind === 'bound' ? entry.assessment.alignment.issues : [entry.diagnostic]),
      ...(target.surplusCopies ?? []).flatMap((copy) => copy.alignment.issues),
    ]),
    ...rootSummaries.filter(({ blockerCodes }) => blockerCodes.includes('localTargetsRequired')).map(({ pluginId, requirementScope }): Diagnostic => ({
      code: 'localTargetsRequired', severity: 'error', message: 'Enable a local target to evaluate this requirement.',
      subject: { pluginId, scope: requirementScope },
    })),
  ];
  const direct = new Set(declarations.map(({ pluginId }) => pluginId));
  const dependencies = new Map<string, DependencyInstallation>();
  for (const { root, target } of globalTargets) {
    if (root.state !== 'required' || !allowedTarget(root.target) || !allowedScope(root.requirementScope)) continue;
    for (const entry of target.dependencies) {
      if (entry.kind !== 'bound' || direct.has(entry.pluginId) || !matchesStatusPlugin(entry.pluginId, selection.plugins)) continue;
      const { pluginId, assessment } = entry;
      const { physicalScope, deployments, expectedVersion, alignment } = assessment;
      const command = commandPlugins.get(pluginId)?.package;
      const unit = deployments.find(item => item.ownership === 'aw' && (item.package === 'present'
        || item.nativeCopy?.presence === 'present' || item.supplements?.some(part => part.presence === 'present')));
      if (!unit && !command) continue;
      let installation = dependencies.get(pluginId);
      if (!installation) {
        installation = { pluginId, requiredBy: [], targetResults: [] };
        dependencies.set(pluginId, installation);
      }
      if (!installation.requiredBy.includes(root.rootPluginId)) installation.requiredBy.push(root.rootPluginId);
      if (installation.targetResults.some(row => row.target === assessment.target && row.physicalScope === physicalScope)) continue;
      installation.targetResults.push({ target: assessment.target, physicalScope, summary: assessmentSummary(assessment),
        installedVersion: unit?.installedVersion ?? command?.pluginVersion ?? null, expectedVersion: expectedVersion ?? null,
        blockerCodes: [...new Set(alignment.issues.filter(issue => issue.severity === 'error').map(issue => issue.code))],
        deliveryPath: unit?.platformObservation.after.nativeIdentity?.sourceLocation ?? null });
    }
  }
  return { dependencyInstallations: [...dependencies.values()], rootResults, selectedTargets, rootSummaries, targetCounts: countStatusTargets(rootResults),
    rootCounts: countSummaries('root', rootSummaries.map(({ summary }) => summary)),
    allSatisfied, inSync, requestComplete, diagnostics };
}

export function evaluateObservedStatus(status: RecoveryStatus, selection: StatusSelection = {}): StatusReport {
  const graph = status.boundGraph ?? { phase: 'status', roots: [], providers: new Map(), complete: false, errors: [] };
  const declarationsReadable = status.inventory !== null && (status.intent.state === 'valid' || status.intent.state === 'absent');
  const complete = status.coverage.native && status.coverage.portable;
  return evaluateStatus(graph, { targets: status.scopedObservations ?? [], commandPlugins: status.commandPlugins,
    declarations: status.declaredRoots, declarationsReadable: declarationsReadable && status.boundGraph !== undefined,
    complete: status.requirementsObserved ?? complete, enabledTargets: status.selection.agents, requestComplete: status.coverage.requestComplete ?? complete,
    residue: status.commandPlugins?.some(({ package: view, required }) => view && !required) || status.extraObserved.some(({ content, observation, deploymentObservations }) => observation === 'verified'
      || content === 'conflict' || content === 'drifted' || deploymentObservations?.some(({ after }) =>
        after.package === 'present' || after.registration === 'present' || after.nativePackage === 'present'
        || after.antigravityLegacyProjectPackage?.state === 'owned' || after.supplements?.some(({ presence }) => presence === 'present'))) ? 'present'
      : status.extraObserved.length > 0 || !complete ? 'unknown' : 'absent' }, selection);
}
