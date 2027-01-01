import path from 'node:path';
import { grokUserWorkspace } from '../intent/scope-context.js';
import { COMMAND_ROUTE_UNREACHABLE, GROK_ADDITIONAL_RULES_UNVERIFIED, HOST_PERMISSION_ADDITIONAL_IMPACT } from '../output/component-delivery.js';
import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import { NativeCliError } from '../utils/native-cli.js';
import { readSafeOperationError } from '../utils/safe-operation-diagnostic.js';
import type { OwnedComponent } from '../utils/ownership.js';
import type {
  DeploymentBinding, DeploymentEvidenceChangeReason, DeploymentObservation, DeploymentReceipt, Diagnostic,
  FrozenDeploymentPlan, HostContribution, LifecyclePrepareInput, MutationContext,
  NativeIdentity, PlannedEffect, PreparedDeployment, PrepareResult, ProductInstallation,
  ProjectionResult,
} from './contracts.js';
import { inspectDeployment, requiredDeploymentActivation, selectedNativeConsumer } from './inspection.js';
import { executeNativeLifecycle, grokRegistrationOwned, nativeLifecycleEffectKey, nativeRoute, piProjectRegistrationHidden, recoverablePiProjectPackage, routeReload } from './lifecycle-native.js';
import { selectNativeProduct } from './discovery.js';
import { permissionFailureNotice } from './permission-sidecar.js';
import { relatedProjectPermissionNotices } from './permission-ownership.js';
import { sharedMarketplaceRoute } from './retirement-native.js';
import type { HostProjectTrustPlatform } from './host-trust.js';

const HOST_PROJECT_TRUST_FILES: Record<HostProjectTrustPlatform, string> = {
  pi: 'trust.json',
  codex: 'config.toml',
  copilot: 'config.json',
  grok: 'trusted_folders.toml',
};

const HOST_PROJECT_TRUST_DENIED: Record<HostProjectTrustPlatform, { code: string; message: string }> = {
  pi: { code: 'piProjectTrustDenied', message: 'Pi is configured not to trust this project. Open this project in Pi and review /trust before syncing.' },
  codex: { code: 'codexProjectTrustDenied', message: 'Codex is configured not to trust this project. Open ~/.codex/config.toml and review trust_level for this project before syncing.' },
  copilot: { code: 'nativeObservationUnknown', message: 'Copilot project trust could not be verified. Check ~/.copilot/config.json and retry.' },
  grok: { code: 'grokProjectAuthorizationDenied', message: 'Grok denied authorization for this project. Review trusted_folders.toml or Grok before syncing.' },
};

interface PreparedContribution {
  effectId: string;
  contribution: HostContribution;
  component: OwnedComponent;
}
export interface PlatformDriverState {
  readonly before: DeploymentObservation;
  readonly identity: NativeIdentity | null;
  readonly product: ProductInstallation | null;
  readonly packageComponent: OwnedComponent | null;
  readonly bundle: ProjectionResult['bundle'];
  readonly contributions: PreparedContribution[];
  readonly retainedPaths: string[];
  readonly removals: Array<{ effectId: string; component: OwnedComponent }>;
}

export function lifecycleDiagnostic(binding: DeploymentBinding, code: string, message: string): Diagnostic {
  return { code, severity: 'error', message,
    subject: { target: binding.platform, pluginId: binding.plugin.pluginId, scope: binding.scope.kind } };
}
function retainedOutput(binding: DeploymentBinding, location: string): Diagnostic {
  return { ...lifecycleDiagnostic(binding, 'previousDeploymentRetained',
    'Previous output at this location was retained and may still be active. Check its owner and the plugin declaration before retrying.'),
    detail: { reasonCode: 'previousDeploymentRetained', path: location } };
}
function componentPath(component: OwnedComponent): string | null {
  return 'path' in component ? component.path : null;
}
function contributionDestination(component: OwnedComponent): string | null {
  if ('path' in component) return component.path;
  if (!('locator' in component)) return null;
  if (component.locator.kind === 'claude-permissions' || component.locator.kind === 'host-permissions') return component.locator.settingsPath;
  return null;
}
function matchesContribution(component: OwnedComponent, contribution: HostContribution): boolean {
  if ('path' in component) return component.path === contribution.destination
    && (contribution.kind === 'owned-file' && component.kind === 'owned-text-file'
      || contribution.kind === 'owned-directory' && (component.kind === 'owned-directory' || component.kind === 'skill-directory'));
  if (!('locator' in component) || contribution.kind !== 'config-entry') return false;
  if (component.locator.kind === 'claude-permissions' || component.locator.kind === 'host-permissions') return component.locator.settingsPath === contribution.destination;
  return false;
}
function belowRoot(root: string | null, destination: string): boolean {
  if (!root) return false;
  const relative = path.relative(root, destination);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
function sameOwner(binding: DeploymentBinding, component: OwnedComponent): boolean {
  return component.identity.sourceId === binding.plugin.sourceId
    && component.identity.pluginId === binding.plugin.pluginId
    && component.identity.platform === binding.platform;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function exactScope(binding: DeploymentBinding, component: OwnedComponent): boolean {
  return component.identity.scope === binding.scope.kind;
}

export function hasCompleteDeliveryDeclaration(expected: LifecyclePrepareInput['expected']): boolean {
  return expected.unmet.every((gap) => gap.reasonCode === COMMAND_ROUTE_UNREACHABLE
    || isDeliveryCapabilityGap(gap) && (expected.sources[gap.id] === 'static'
    || expected.declaredComponentIds?.includes(gap.componentId ?? gap.id)
    || expected.components.some((component) => component.id === gap.componentId)));
}

/** Review and risk confirmation consume the actual frozen shared effects, not a guessed mode. */
export function hasSharedNativeRetirementEffect(plan: FrozenDeploymentPlan): boolean {
  return plan.operation === 'cleanup' && plan.evidence.confirmedCatalogRetirement === true && sharedMarketplaceRoute(plan.binding)
    && plan.effects.some((effect) => effect.kind === 'remove-owned' && effect.destination === plan.evidence.layout.packageRoot
      || effect.kind === 'remove-marketplace-entry'
      || effect.kind === 'unregister' && (plan.binding.route !== 'claude-marketplace' || effect.nativeScope === 'user'));
}

/** Selects fixed route operations from observed facts. It performs no I/O. */
export function preparePlatformLifecycle(input: LifecyclePrepareInput): PrepareResult<PlatformDriverState> {
  const { binding, observation, evidence, expected, operation } = input;
  const removing = operation === 'remove' || operation === 'cleanup';
  const retiring = operation === 'cleanup' && evidence.confirmedCatalogRetirement === true && sharedMarketplaceRoute(binding);
  const retainPackage = !removing && evidence.retainPackage === true;
  const blocked = (code: string, message: string): PrepareResult<PlatformDriverState> => ({
    status: 'blocked', diagnostics: [lifecycleDiagnostic(binding, code, message)],
  });
  if (observation.physicalKey !== binding.physicalKey) {
    return blocked('deploymentEvidenceMismatch', 'The observation does not belong to this deployment. Prepare the operation again.');
  }
  if (binding.route === 'pi-package' && observation.diagnostics.some(({ code }) => code === 'piNativeObservationUnconfirmed')) {
    return blocked('nativeObservationUnknown', 'Pi package registration could not be verified. Check pi list and retry.');
  }
  const legacyConflict = observation.diagnostics.find(({ code }) => code === 'antigravityLegacyPackageUnconfirmed');
  if (!removing && legacyConflict) return { status: 'blocked', diagnostics: [legacyConflict] };
  if (!removing && !expected.components.length && expected.unmet.some((gap) =>
    gap.reasonCode !== COMMAND_ROUTE_UNREACHABLE && !isDeliveryCapabilityGap(gap))) {
    const residual = evidence.ownership.filter((slot) => slot.state !== 'absent').map((slot) =>
      contributionDestination(slot.component) ?? evidence.layout.activationPath);
    if (observation.registration === 'present') residual.push(evidence.layout.activationPath);
    return { status: 'blocked', diagnostics: [lifecycleDiagnostic(binding, 'platformComponentsUnmet',
      'A required component could not be prepared. Check its requirements and retry.'),
    ...[...new Set(residual)].map((location) => retainedOutput(binding, location))] };
  }
  const bundles = input.projections.flatMap((projection) => projection.bundle ? [projection.bundle] : []);
  if (bundles.length > 1) return blocked('shared-projection-conflict', 'This deployment has conflicting package projections. Existing output was kept.');
  const allContributions = input.projections.flatMap((projection) => projection.supplements);
  if (!removing && !retainPackage && bundles.length && (observation.ownership === 'foreign' || observation.ownership === 'unknown')) {
    const collision = observation.diagnostics.find(({ code }) => code === 'antigravityProjectPackageConflict');
    if (collision) return { status: 'blocked', diagnostics: [collision] };
    return blocked('deploymentOwnershipUnconfirmed', 'The deployment ownership is not safe for replacement. Check the output and prepare again.');
  }
  if (!removing && expected.components.length && !bundles.length && !allContributions.length) {
    return blocked('platformProjectionEmpty', 'The requested components have no prepared output. Existing output was kept.');
  }
  if (allContributions.length && binding.renderUnitIds.length > 1
    && input.projections.some((projection) => projection.supplements.length > 0 && !evidence.renderUnits?.some((unit) => unit.id === projection.renderUnitId))) {
    return blocked('supplementPhysicalIdentityUnconfirmed', 'A host contribution has no verified physical render unit. Prepare the operation again.');
  }
  if (input.projections.some((projection) => projection.diagnostics.some((item) => item.severity === 'error'))) {
    return blocked('platformProjectionFailed', 'A required projection failed. Existing output was kept.');
  }
  const slots = evidence.ownership;
  if (slots.some((slot) => !sameOwner(binding, slot.component))) {
    return blocked('deploymentOwnerIdentityMismatch', 'An ownership candidate belongs to a different deployment. Prepare the operation again.');
  }
  const packageSlot = slots.find((slot) => componentPath(slot.component) === evidence.layout.packageRoot);
  if (retainPackage && (!packageSlot || !['present', 'partial'].includes(packageSlot.state) || !expected.unmet.length)) {
    return blocked('packageRetentionEvidenceInvalid', 'The package retention evidence is incomplete. Prepare the operation again.');
  }
  if (binding.renderUnitIds.length > 1 && slots.some((slot) => slot !== packageSlot
    && ['present', 'partial'].includes(slot.state) && !slot.physicalKey)) {
    return blocked('supplementPhysicalIdentityUnconfirmed', 'An existing host contribution has no verified physical identity. Prepare the operation again.');
  }
  const identity = evidence.nativeIdentity ?? observation.nativeIdentity;
  if (identity && identity.route !== binding.route) return blocked('nativeIdentityMismatch', 'The native identity belongs to a different installation route.');
  const product = selectNativeProduct(binding.consumers) ?? null;
  const consumer = selectedNativeConsumer(binding, observation);
  const fullRetirement = retiring && observation.package === 'present' && observation.ownership === 'aw';
  if (retiring) {
    const retirement = observation.retirement;
    if (retirement?.claudeRegistrations?.managed) {
      return blocked('nativeManagedRegistration', 'A managed Claude registration cannot be retired by AW. Existing output was kept.');
    }
    if (!product || !identity?.registrationId || identity.sourceLocation !== evidence.layout.packageRoot
      || !retirement?.marketplaceProof || !retirement.configurationFingerprint || !observation.configuration || observation.configuration.activation === 'unknown'
      || ['foreign', 'unknown'].includes(observation.configuration.marketplace ?? 'unknown')
      || observation.registration === 'unknown' || observation.registration === 'not-applicable'
      || observation.diagnostics.some(({ code }) => ['nativeObservationFailed', 'nativeObservationUnconfirmed', 'nativeMarketplaceUnconfirmed'].includes(code))) {
      return blocked('deploymentOwnershipUnconfirmed', 'The native registration, canonical marketplace, or scoped configuration could not be verified. Existing output was kept.');
    }
    if (fullRetirement ? !packageSlot || !['present', 'partial'].includes(packageSlot.state)
      : observation.package !== 'absent' || observation.ownership !== 'absent' || packageSlot?.state !== 'absent') {
      return blocked('deploymentOwnershipUnconfirmed', 'The shared package ownership could not be verified. Existing output was kept.');
    }
    if (!fullRetirement && observation.configuration.marketplace !== 'canonical'
      || fullRetirement && observation.registration === 'present' && observation.configuration.marketplace !== 'canonical') {
      return blocked('deploymentOwnershipUnconfirmed', 'The native marketplace registration does not confirm this source. Existing output was kept.');
    }
    if (binding.route === 'claude-marketplace') {
      const registrations = retirement.claudeRegistrations;
      if (!registrations || registrations.unsupported || !fullRetirement && retirement.claudeKnownMarketplace !== 'canonical'
        || !fullRetirement && binding.scope.kind === 'project' && registrations.user) {
        return blocked('deploymentOwnershipUnconfirmed', 'Claude registration scope or marketplace ownership could not be verified. Existing output was kept.');
      }
    } else if (retirement.userActivation === undefined || retirement.userActivation === 'unknown') {
      return blocked('deploymentOwnershipUnconfirmed', 'The user activation state could not be verified. Existing output was kept.');
    }
    if (binding.route === 'codex-marketplace' && fullRetirement && binding.scope.kind === 'project'
      && retirement.userActivation !== 'absent' && retirement.userMarketplace !== 'canonical'
      && observation.registration === 'present') {
      return blocked('deploymentOwnershipUnconfirmed', 'The inherited user activation could not be bound to this marketplace. Existing output was kept.');
    }
  }
  if (!removing && !retainPackage && bundles.length && nativeRoute(binding.route) && !product) return blocked('clientInstallEntryUnavailable', 'The required native client entry is unavailable. Install or repair the client and retry.');
  if (!removing && !retainPackage && bundles.length && nativeRoute(binding.route) && !identity) return blocked('nativeIdentityUnconfirmed', 'The precise native package identity is unavailable. Prepare the operation again.');
  if (!removing && !retainPackage && bundles.length && binding.scope.kind === 'project' && ['codex-marketplace', 'copilot-marketplace'].includes(binding.route)
    && typeof evidence.userActivationEnabled !== 'boolean') {
    return blocked('nativeActivationEvidenceUnknown', 'The user activation could not be confirmed. Prepare again before changing a project activation.');
  }
  const effects: PlannedEffect[] = [];
  const add = (kind: PlannedEffect['kind'], destination: string, componentIds: string[], destructive = false, slot = '', physicalKey = binding.physicalKey): string => {
    const id = `${binding.id}:${kind}:${slot || destination}`;
    effects.push({ id, kind, physicalKey, activationKey: binding.activationKey,
      componentIds, destination, destructive });
    return id;
  };
  const state: PlatformDriverState = { before: observation, identity, product,
    packageComponent: packageSlot?.component ?? null, bundle: bundles[0] ?? null, contributions: [], removals: [], retainedPaths: [] };
  const retainedGaps: LifecyclePrepareInput['expected']['unmet'] = [];
  const ids = input.projections.filter((projection) => projection.bundle).flatMap((projection) => projection.components.map((component) => component.id));
  const skippedRoutePermissions = input.projections.some((projection) => projection.diagnostics.some((notice) =>
    notice.detail?.reasonCode === COMMAND_ROUTE_UNREACHABLE));
  const routePolicySlot = (component: OwnedComponent): boolean => skippedRoutePermissions && (
    component.kind === 'shared-config' && (component.locator.kind === 'claude-permissions' || component.locator.kind === 'host-permissions')
    || binding.platform === 'codex' && component.kind === 'owned-text-file'
      && path.dirname(component.path) === path.join(evidence.layout.activationPath, 'rules') && component.path.endsWith('.rules'));
  const independentContribution = (contribution: HostContribution): boolean =>
    slots.some((slot) => routePolicySlot(slot.component) && matchesContribution(slot.component, contribution))
    || binding.platform === 'codex' && contribution.kind !== 'config-entry'
      && belowRoot(evidence.layout.supplementRoot, contribution.destination)
      && contribution.componentIds.length > 0 && contribution.componentIds.every((id) => expected.components.some((component) => component.id === id && component.kind === 'agent')
        && !expected.unmet.some((gap) => gap.componentId === id || gap.id === id));
  if (retainPackage) {
    const skippedIds = new Set([...ids, ...allContributions.filter((contribution) => !independentContribution(contribution)).flatMap((contribution) => contribution.componentIds)]);
    retainedGaps.push(...expected.components.filter((component) => skippedIds.has(component.id)).map((component) => ({
      id: `package-retained:${binding.id}:${component.id}`, componentId: component.id, kind: component.kind,
      reasonCode: 'packageUpdateBlockedByUnmet', requiredFeatures: [],
    })));
  }
  const claudeProject = binding.route === 'claude-marketplace' && binding.scope.kind === 'project';
  const inheritedClaudeProject = claudeProject
    && observation.registration === 'present' && observation.scopeRegistration === 'absent';
  const claudeLocalUnregister = claudeProject
    && observation.scopeRegistration === 'present' && observation.ownership === 'aw';
  const claudeProjectObservationUnknown = claudeProject
    && (observation.scopeRegistration === 'unknown' || observation.registration === 'unknown');
  const configured = observation.configuration?.activation;
  const piProject = binding.route === 'pi-package' && binding.scope.kind === 'project';
  const piProjectHidden = piProjectRegistrationHidden(binding, observation);
  const piUnregisteredProjectPackage = piProjectHidden && configured === 'absent';
  const trustPlatform: HostProjectTrustPlatform | undefined = binding.scope.kind === 'project'
    && (binding.platform === 'pi' || binding.platform === 'codex' || binding.platform === 'copilot' || binding.platform === 'grok')
    ? binding.platform : undefined;
  const piTrustDeniedMessage = HOST_PROJECT_TRUST_DENIED.pi.message;
  // Copilot can mask a configured activation while the project is untrusted.
  const revokeActivation = !claudeProject
    && (observation.consumers.some((consumer) => consumer.activation === 'enabled' || consumer.activation === 'unknown')
      || binding.route === 'copilot-marketplace' && (configured === 'enabled' || configured === 'unknown'));
  const unregisterClaude = (scope: 'user' | 'local') => {
    add('unregister', identity!.sourceLocation, [], true, scope);
    effects.at(-1)!.nativeScope = scope;
  };
  const hasReferences = inheritedClaudeProject || evidence.sharedReferences !== 'none';
  const complete = hasCompleteDeliveryDeclaration(expected);
  // Preserve destinations whose previous use cannot be safely withdrawn. Independent
  // contributions still run and the receipt identifies each observed residual.
  if (!removing && expected.unmet.length) {
    for (const slot of slots.filter((slot) => slot.state !== 'absent')) {
      const replaced = allContributions.some((contribution) => matchesContribution(slot.component, contribution)
        && (!retainPackage || independentContribution(contribution)));
      const kept = slot === packageSlot ? retainPackage || !state.bundle && (hasReferences || observation.ownership !== 'aw' || !complete)
        : !replaced && ((!complete || retainPackage) && !routePolicySlot(slot.component) || !exactScope(binding, slot.component)
          || !['present', 'partial'].includes(slot.state));
      if (kept) state.retainedPaths.push(contributionDestination(slot.component) ?? evidence.layout.activationPath);
    }
    if (!state.bundle && observation.registration === 'present' && (!complete || hasReferences || observation.ownership !== 'aw')) {
      state.retainedPaths.push(identity?.sourceLocation ?? evidence.layout.activationPath);
    }
  }
  const empty = !expected.components.length && !allContributions.length && complete && !retainPackage;
  if (retiring) {
    const retirement = observation.retirement!;
    // Native removal must run while the package and its marketplace entry still exist.
    // Claude verifies all required uninstalls together; Copilot verifies only
    // after both the local marketplace entry and activation keys have gone.
    if (binding.route === 'claude-marketplace') {
      const registrations = retirement.claudeRegistrations!;
      if (binding.scope.kind === 'project' && registrations.local) unregisterClaude('local');
      if (registrations.user && (binding.scope.kind === 'user' || fullRetirement)) unregisterClaude('user');
    } else if (fullRetirement && observation.registration === 'present') {
      add('unregister', identity!.sourceLocation, [], true);
    }
    if (binding.route !== 'claude-marketplace' && (observation.configuration!.activation !== 'absent'
      || fullRetirement && (retirement.userActivation !== 'absent' || observation.registration === 'present'))) {
      add('deactivate', evidence.layout.activationPath, [], true);
    }
    if (retirement.marketplaceProof!.entryPresent) {
      add('remove-marketplace-entry', retirement.marketplaceProof!.manifestPath, [], true);
    }
    if (fullRetirement) {
      state.removals.push({ effectId: add('remove-owned', evidence.layout.packageRoot, [], true), component: packageSlot!.component });
    }
    // Scope-local supplement/permission cleanup never reaches an inherited
    // User contribution or another project, even for a shared package.
    for (const slot of slots.filter((slot) => slot !== packageSlot && exactScope(binding, slot.component)
      && ['present', 'partial'].includes(slot.state))) {
      state.removals.push({ effectId: add('remove-owned', contributionDestination(slot.component) ?? evidence.layout.activationPath,
        [], true, slot.component.identity.artifactKey, slot.physicalKey), component: slot.component });
    }
  } else if (removing || empty) {
    if (piProject && observation.registration === 'unknown' && !piUnregisteredProjectPackage && observation.package !== 'absent') {
      return observation.hostProjectTrust === 'denied' ? blocked('piProjectTrustDenied', piTrustDeniedMessage)
        : blocked('nativeObservationUnknown', 'The native registration could not be observed. Check the client and retry.');
    }
    if (claudeProjectObservationUnknown) {
      return blocked('nativeObservationUnknown', 'The native registration could not be observed. Check the client and retry.');
    }
    // Claude local uninstall also removes the activation override, even when the package stays shared.
    if (claudeLocalUnregister && identity) unregisterClaude('local');
    else if (binding.route === 'grok-directory' && binding.scope.kind === 'project' && identity
      && observation.ownership === 'aw' && observation.configuration?.activation === 'enabled') {
      add('deactivate', path.join(binding.scope.projectRoot, '.grok', 'config.toml'), [], true);
    } else if (!piUnregisteredProjectPackage && nativeRoute(binding.route) && identity && observation.registration !== 'absent'
      && (observation.ownership === 'aw' || observation.ownership === 'shared') && revokeActivation) {
      add('deactivate', evidence.layout.activationPath, [], true);
    }
    const removable = slots.filter((slot) => (slot.state === 'present' || slot.state === 'partial')
      && exactScope(binding, slot.component) && slot !== packageSlot);
    for (const slot of removable.filter((item) => !('path' in item.component))) {
      state.removals.push({ effectId: add('remove-owned', contributionDestination(slot.component) ?? evidence.layout.activationPath, [], true, slot.component.identity.artifactKey, slot.physicalKey), component: slot.component });
    }
    const preserveSharedPackage = hasReferences || operation === 'cleanup' && sharedMarketplaceRoute(binding);
    if (!claudeLocalUnregister && nativeRoute(binding.route) && identity && !preserveSharedPackage && observation.ownership === 'aw'
      && observation.registration === 'present') add('unregister', identity.sourceLocation, [], true);
    for (const slot of removable.filter((item) => 'path' in item.component)) {
      state.removals.push({ effectId: add('remove-owned', componentPath(slot.component)!, [], true, '', slot.physicalKey), component: slot.component });
    }
    if (!preserveSharedPackage && packageSlot && (packageSlot.state === 'present' || packageSlot.state === 'partial')
      && observation.ownership === 'aw') {
      state.removals.push({ effectId: add('remove-owned', evidence.layout.packageRoot, [], true), component: packageSlot.component });
    }
  } else {
    const packageChanged = operation === 'reinstall' || !evidence.contentMatches || observation.package !== 'present'
      || (observation.ownership === 'aw' && observation.packageIntegrity === 'corrupted');
    const nativeCopyChanged = ['grok-cli', 'antigravity-cli'].includes(binding.route) && !!state.bundle
      && (observation.nativePackageContentDigest !== state.bundle.contentDigest || binding.route === 'grok-cli'
        && ids.some((id) => !observation.components.some((component) =>
          component.id === id && component.presence === 'present' && !component.reasonCodes.length)));
    if (!retainPackage && state.bundle && (packageChanged || nativeCopyChanged) && binding.route === 'grok-cli'
      && observation.registration === 'present' && !grokRegistrationOwned(binding, evidence, observation, identity)) {
      return blocked('nativeIdentityUnconfirmed', 'The Grok registration is not an exclusive installation from this AW source. Check its identity and shared references before replacement.');
    }
    if (!retainPackage && state.bundle && binding.route === 'antigravity-cli' && observation.registration === 'present'
      && (observation.ownership !== 'aw' || evidence.sharedReferences !== 'none' || !observation.nativePackageContentDigest)) {
      return blocked('nativeIdentityUnconfirmed', 'The Antigravity copy is not a confirmed exclusive AW package. Keep local data and check its ownership before replacement.');
    }
    const newPiSource = piProjectHidden && operation === 'ensure'
      && observation.package === 'absent' && observation.ownership === 'absent' && packageSlot?.state === 'absent';
    const recoverablePiProject = (packageSlot?.state === 'present' || packageSlot?.state === 'partial')
      && recoverablePiProjectPackage(binding, observation);
    const registerHiddenPi = newPiSource || recoverablePiProject;
    const hasWorkRequiringProjectTrust = !retainPackage && (!!state.bundle
      || binding.route === 'grok-directory' && allContributions.length > 0);
    if (hasWorkRequiringProjectTrust && trustPlatform) {
      if (observation.hostProjectTrust === 'denied') {
        const denied = HOST_PROJECT_TRUST_DENIED[trustPlatform];
        return blocked(denied.code, denied.message);
      }
      if (observation.hostProjectTrust === 'unknown') {
        return blocked('nativeObservationUnknown', `Project trust for ${trustPlatform} could not be verified. Check the host configuration and retry.`);
      }
    }
    if (!retainPackage && state.bundle) {
      if (nativeRoute(binding.route) && observation.registration === 'unknown' && !registerHiddenPi) {
        return blocked('nativeObservationUnknown', 'The native registration could not be observed. Check the client and retry.');
      }
      const needsProjectTrust = trustPlatform !== undefined && observation.hostProjectTrust === 'required'
        && (trustPlatform !== 'pi' || piProjectHidden || observation.registration === 'absent');
      if (needsProjectTrust) {
        if (product?.entry?.kind !== 'cli') return blocked('clientInstallEntryUnavailable', 'The required native client entry is unavailable. Install or repair the client and retry.');
        add('trust-project', path.join(product.entry.configRoot, HOST_PROJECT_TRUST_FILES[trustPlatform]), ids);
      }
      if (packageChanged) {
        if (!packageSlot || !['present', 'partial', 'absent'].includes(packageSlot.state)) {
          return blocked('exclusiveOwnerEvidenceInvalid', 'The package slot cannot be safely written. Check ownership and retry.');
        }
        add('publish-package', evidence.layout.packageRoot, ids);
      }
      if (binding.route === 'grok-directory' && binding.scope.kind === 'project') {
        if (observation.configuration?.reasonCodes.includes('configurationActivationConflict')) {
          return blocked('configurationActivationConflict', 'Grok project configuration has conflicting enabled and disabled entries for this plugin. Resolve .grok/config.toml before syncing.');
        }
        if (observation.configuration?.activation === 'unknown') {
          return blocked('grokConfigurationUnconfirmed', 'Grok project configuration could not be verified. Check .grok/config.toml before syncing.');
        }
        if (operation === 'reinstall' || packageChanged || observation.configuration && observation.configuration.activation !== 'enabled'
          || consumer?.activation !== 'enabled') {
          add('activate', path.join(binding.scope.projectRoot, '.grok', 'config.toml'), ids);
        }
      }
    } else if (hasWorkRequiringProjectTrust && trustPlatform === 'grok' && observation.hostProjectTrust === 'required') {
      if (product?.entry?.kind !== 'cli') return blocked('clientInstallEntryUnavailable', 'The required native client entry is unavailable. Install or repair the client and retry.');
      add('trust-project', path.join(product.entry.configRoot, HOST_PROJECT_TRUST_FILES.grok), allContributions.flatMap((item) => item.componentIds));
    }
    if (!retainPackage && nativeRoute(binding.route) && state.bundle) {
      if (observation.registration === 'absent' || registerHiddenPi
        || binding.route === 'claude-marketplace' && observation.scopeRegistration === 'absent') add('register', identity!.sourceLocation, ids);
      else if ((packageChanged || nativeCopyChanged) && binding.route !== 'pi-package' && binding.route !== 'copilot-marketplace') {
        add('refresh', identity!.sourceLocation, ids, ['codex-marketplace', 'antigravity-cli', 'grok-cli'].includes(binding.route));
      }
      const needsProjectEntry = binding.scope.kind === 'project'
        && ['codex-marketplace', 'copilot-marketplace'].includes(binding.route)
        && observation.configuration?.activation !== 'enabled';
      if (binding.route !== 'pi-package' && (operation === 'reinstall' || packageChanged || nativeCopyChanged || needsProjectEntry
        || consumer?.activation !== 'enabled')) {
        add('activate', evidence.layout.activationPath, ids);
      }
    } else if (complete && !retainPackage && nativeRoute(binding.route) && identity
      && claudeProjectObservationUnknown && observation.package !== 'absent') {
      return blocked('nativeObservationUnknown', 'The native registration could not be observed. Check the client and retry.');
    } else if (complete && !retainPackage && nativeRoute(binding.route) && identity && observation.registration === 'present'
      && (observation.ownership === 'aw' || observation.ownership === 'shared')) {
      // A valid supplement-only set withdraws this binding's previous package.
      // It does not install or register an empty native source.
      if (revokeActivation) add('deactivate', evidence.layout.activationPath, [], true);
      if (claudeLocalUnregister) unregisterClaude('local');
      else if (!hasReferences && observation.ownership === 'aw') add('unregister', identity.sourceLocation, [], true);
    }
    for (const contribution of allContributions) {
      if (retainPackage && !independentContribution(contribution)) continue;
      const slot = slots.find((candidate) => matchesContribution(candidate.component, contribution));
      if (!slot || !['present', 'partial', 'absent'].includes(slot.state) || !exactScope(binding, slot.component)) {
        return blocked('supplementOwnershipUnconfirmed', 'A host contribution cannot be safely written. Check ownership and retry.');
      }
      if (operation !== 'reinstall' && slot.contentDigest === contribution.contentDigest && slot.state === 'present') continue;
      const projection = input.projections.find((item) => item.supplements.includes(contribution))!;
      const unit = evidence.renderUnits?.find((item) => item.id === projection.renderUnitId);
      state.contributions.push({ effectId: add('write-supplement', contribution.destination, contribution.componentIds, false, contribution.id, slot.physicalKey ?? unit?.physicalKey), contribution, component: slot.component });
    }
    // A complete new set may revoke only precisely owned output in this scope.
    for (const slot of slots) {
      if (slot === packageSlot || !['present', 'partial'].includes(slot.state) || !exactScope(binding, slot.component)) continue;
      // Missing contributions in an unmet set can still be required. Preserve
      // them even when this deployment has no native package to retain.
      if ((retainPackage || !complete) && !routePolicySlot(slot.component)) continue;
      const destination = contributionDestination(slot.component);
      if (!destination || allContributions.some((item) => matchesContribution(slot.component, item))) continue;
      state.removals.push({ effectId: add('remove-owned', destination, [], true, slot.component.identity.artifactKey, slot.physicalKey), component: slot.component });
    }
    if (complete && !retainPackage && !state.bundle && !hasReferences && packageSlot && ['present', 'partial'].includes(packageSlot.state)
      && observation.ownership === 'aw') {
      state.removals.push({ effectId: add('remove-owned', evidence.layout.packageRoot, [], true), component: packageSlot.component });
    }
  }
  const frozenExpected = retainedGaps.length ? { ...expected, unmet: [...expected.unmet, ...retainedGaps] } : expected;
  const plan: FrozenDeploymentPlan = { binding, operation, expected: frozenExpected, projections: input.projections, effects,
    evidence: retiring ? { ...evidence, nativeRetirement: observation.retirement } : evidence };
  // Clone before freezing so prepare cannot freeze or mutate a caller's inputs.
  return { status: 'ready', prepared: freeze(structuredClone({ plan, driverState: state })) };
}

/** The caller supplies these services only while it holds the existing AW_HOME lock. */
export async function executePlatformLifecycle(ctx: MutationContext,
  prepared: PreparedDeployment<PlatformDriverState>): Promise<DeploymentReceipt> {
  const { plan, driverState: state } = prepared;
  const { binding } = plan;
  const retiring = plan.operation === 'cleanup' && plan.evidence.confirmedCatalogRetirement === true && sharedMarketplaceRoute(binding);
  const fullRetirement = retiring && state.before.package === 'present';
  const writesPermissions = state.contributions.some(({ component }) =>
    component.kind === 'shared-config' && component.locator.kind === 'host-permissions');
  const receipt: DeploymentReceipt = { bindingId: binding.id, effects: [], after: state.before,
    unmet: plan.expected.unmet.map((gap) => ({ ...gap, productIds: binding.consumers.map((item) => item.id) })),
    reload: 'none', diagnostics: plan.projections.flatMap((projection) => projection.diagnostics.filter(({ code, detail }) =>
      code !== HOST_PERMISSION_ADDITIONAL_IMPACT || detail?.reasonCode === GROK_ADDITIONAL_RULES_UNVERIFIED && !writesPermissions)) };
  if (plan.evidence.permissionOwnershipWarning) receipt.diagnostics.push(plan.evidence.permissionOwnershipWarning);
  receipt.diagnostics.push(...[...new Set(state.retainedPaths)].map((location) => retainedOutput(binding, location)));
  let cleanupFailure: Diagnostic | undefined;
  const recordCleanupFailure = (error: unknown) => {
    if (!(error instanceof NativeCliError && error.cleanupError) && readSafeOperationError(error)?.code !== 'processCleanupUnconfirmed') return;
    cleanupFailure = lifecycleDiagnostic(binding, 'processCleanupUnconfirmed', 'Process cleanup could not be confirmed. Check the client before retrying.');
    receipt.diagnostics.push(cleanupFailure);
    return cleanupFailure;
  };
  const unknownObservation = (diagnostic: Diagnostic): DeploymentObservation => ({ ...state.before,
    package: 'unknown', ownership: 'unknown', registration: 'unknown',
    consumers: state.before.consumers.map((consumer) => ({ ...consumer, activation: 'unknown', load: 'unknown' })),
    diagnostics: [diagnostic] });
  const observe = async (): Promise<DeploymentObservation> => {
    if (cleanupFailure) return unknownObservation(cleanupFailure);
    try { return await (ctx.inspect ? ctx.inspect(binding) : inspectDeployment(ctx, binding)); }
    catch (error) {
      return unknownObservation(recordCleanupFailure(error) ?? lifecycleDiagnostic(binding, 'deploymentPostcheckFailed',
        'The final deployment state could not be observed. Check status before retrying.'));
    }
  };
  let evidence: boolean | DeploymentEvidenceChangeReason;
  try { evidence = await ctx.services.verifyEvidence(plan); }
  catch (error) { recordCleanupFailure(error); evidence = 'deploymentEvidenceReadFailed'; }
  if (evidence !== true) {
    const diagnostic = cleanupFailure ?? lifecycleDiagnostic(binding, 'operationPlanStale', 'The deployment evidence changed. Prepare and confirm a new operation.');
    if (!cleanupFailure) {
      if (typeof evidence === 'string') diagnostic.detail = { reasonCode: evidence };
      receipt.diagnostics.push(diagnostic);
    }
    receipt.effects = plan.effects.map((effect) => ({ id: effect.id, status: 'blocked', mutation: 'none', diagnostics: [diagnostic] }));
    receipt.after = await observe();
    return receipt;
  }
  let trustReady = true;
  let packageReady = true;
  let nativeReady = true;
  let activationReady = true;
  const piUnregisteredProjectPackage = piProjectRegistrationHidden(binding, state.before) && state.before.configuration?.activation === 'absent';
  let nativeRemoved = !nativeRoute(binding.route) || state.before.registration === 'absent' || piUnregisteredProjectPackage;
  let activationRemoved = true;
  let cannotContinue = false;
  for (const effect of plan.effects) {
    const result: DeploymentReceipt['effects'][number] = { id: effect.id, status: 'skipped', mutation: 'none', diagnostics: [] };
    receipt.effects.push(result);
    const removal = state.removals.find((item) => item.effectId === effect.id);
    const contribution = state.contributions.find((item) => item.effectId === effect.id);
    const packageRemoval = removal && componentPath(removal.component) === plan.evidence.layout.packageRoot;
    const scopedClaudeLocalOnly = effect.kind === 'unregister' && binding.route === 'claude-marketplace'
      && !retiring && effect.nativeScope === 'local';
    const dependencyFailed = cannotContinue || !trustReady && effect.kind === 'publish-package'
      || (!trustReady || !packageReady) && ['register', 'refresh', 'activate'].includes(effect.kind)
      || !nativeReady && (effect.kind === 'activate' || binding.route === 'grok-cli'
        && contribution?.component.kind === 'shared-config' && contribution.component.locator.kind === 'host-permissions')
      || (!trustReady || !packageReady || !activationReady && binding.route === 'grok-directory') && contribution?.contribution.kind === 'config-entry'
      || removal && (plan.operation === 'ensure' || plan.operation === 'reinstall') && (!packageReady || !nativeReady)
      || packageRemoval && (!nativeRemoved || !activationRemoved);
    if (ctx.signal?.aborted || dependencyFailed) {
      result.diagnostics.push(lifecycleDiagnostic(binding, ctx.signal?.aborted ? 'operationInterrupted' : 'deploymentDependencyFailed',
        ctx.signal?.aborted ? 'The operation was interrupted. Check status before retrying.' : 'A required deployment action failed. The dependent action was skipped.'));
      for (const componentId of effect.componentIds) {
        const component = plan.expected.components.find((item) => item.id === componentId);
        if (component) receipt.unmet.push({ id: `execution:${effect.id}:${componentId}`, componentId, kind: component.kind,
          reasonCode: ctx.signal?.aborted ? 'operationInterrupted' : 'deploymentDependencyFailed', requiredFeatures: [],
          productIds: binding.consumers.map((item) => item.id) });
      }
      continue;
    }
    let started = false;
    try {
      started = true;
      let outcome;
      if (effect.kind === 'trust-project') {
        outcome = await ctx.services.trustProject(binding);
      } else if (effect.kind === 'publish-package') {
        outcome = await ctx.services.publishPackage(binding, state.bundle!, effect.destination, state.packageComponent!);
      } else if (contribution) {
        outcome = await ctx.services.writeContribution(binding, contribution.contribution, contribution.component);
      } else if (removal) {
        outcome = await ctx.services.removeOwned(binding, removal.component);
      } else {
        outcome = await executeNativeLifecycle(ctx, prepared, effect);
      }
      if (outcome.mutation !== 'none' && (effect.kind === 'trust-project' || effect.kind === 'publish-package' || contribution || removal
        || effect.kind === 'remove-marketplace-entry')) {
        ctx.onMutation?.('inspect');
        if (effect.kind === 'trust-project' && binding.platform === 'codex') {
          ctx.codexObservationSession?.invalidate(plan.evidence.layout.marketplaceName ?? undefined);
        }
      }
      if (outcome.diagnostics) result.diagnostics.push(...outcome.diagnostics);
      result.mutation = outcome.mutation;
      result.status = outcome.mutation === 'possible' ? 'unknown' : outcome.changed ? 'applied' : 'unchanged';
      if (outcome.mutation === 'possible') throw Object.assign(new Error('nativeMutationUnknown'), { mutation: 'possible' });
      if (['grok-cli', 'antigravity-cli'].includes(binding.route) && (effect.kind === 'register' || effect.kind === 'refresh')) {
        const checked = await observe();
        if (checked.physicalKey !== binding.physicalKey || checked.registration !== 'present' || checked.ownership !== 'aw'
          || !state.bundle || checked.nativePackageContentDigest !== state.bundle.contentDigest) {
          throw Object.assign(new Error('nativeInstallContentPostcheckFailed'), { mutation: 'possible' });
        }
      }
      if (effect.kind === 'unregister') {
        if (binding.platform === 'codex') ctx.codexObservationSession?.invalidate(plan.evidence.layout.marketplaceName ?? undefined);
        const moreClaudeScopes = retiring && binding.route === 'claude-marketplace'
          && plan.effects.slice(receipt.effects.length).some(({ kind }) => kind === 'unregister');
        if (!moreClaudeScopes) {
          if (!(retiring && binding.route === 'copilot-marketplace')) {
            const checked = await observe();
            const unregisterAbsent = scopedClaudeLocalOnly ? checked.scopeRegistration === 'absent'
              : checked.registration === 'absent' || outcome.unregisterConfirmed && piProjectRegistrationHidden(binding, checked);
            if (checked.physicalKey !== binding.physicalKey || retiring
              && (checked.ownership !== state.before.ownership || !checked.retirement?.marketplaceProof
                || binding.route === 'claude-marketplace' && (!checked.retirement.claudeRegistrations
                  || checked.retirement.claudeRegistrations.managed || checked.retirement.claudeRegistrations.unsupported)
                || checked.retirement.marketplaceProof.fingerprint !== state.before.retirement?.marketplaceProof?.fingerprint)
              || !unregisterAbsent) {
              throw Object.assign(new Error('nativeUnregisterPostcheckFailed'), { mutation: 'possible',
                ...(retiring ? { code: 'nativeUnregisterPostcheckFailed' } : {}) });
            }
          }
          // Copilot's live row can remain visible until the marketplace entry,
          // payload and activations have all been withdrawn. The successful
          // uninstall authorizes those dependent actions; the final read must
          // still confirm absence.
          nativeRemoved = true;
        }
      }
      if (effect.kind === 'deactivate' || scopedClaudeLocalOnly) activationRemoved = true;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const mutation = error && typeof error === 'object' && 'mutation' in error ? error.mutation : undefined;
      if (started && mutation !== 'none') ctx.onMutation?.('inspect');
      const fatal = cleanupFailure ?? recordCleanupFailure(error);
      if (fatal) {
        result.status = 'unknown';
        result.mutation = 'possible';
        result.diagnostics.push(fatal);
        for (const remaining of plan.effects.slice(receipt.effects.length)) {
          receipt.effects.push({ id: remaining.id, status: 'skipped', mutation: 'none', diagnostics: [fatal] });
        }
        receipt.after = unknownObservation(fatal);
        receipt.reload = 'unknown';
        return receipt;
      }
      const definite = code === 'clientInstallEntryUnavailable' || code === 'nativeIdentityUnconfirmed'
        || code === 'nativeTrustRequired' || code === 'piProjectTrustDenied'
        || code === 'codexProjectTrustDenied' || code === 'grokProjectAuthorizationDenied'
        || code === 'configurationActivationConflict' || code === 'grokConfigurationUnconfirmed';
      result.mutation = mutation === 'confirmed' ? 'confirmed'
        : mutation === 'none' || definite ? 'none'
          : started ? 'possible' : 'none';
      result.status = definite && result.mutation === 'none' ? 'blocked'
        : result.mutation === 'possible' ? 'unknown' : 'failed';
      const subject = { pluginId: binding.plugin.pluginId, target: binding.platform, scope: binding.scope.kind };
      const failurePath = error && typeof error === 'object' && 'path' in error && typeof error.path === 'string' ? error.path : effect.destination;
      const permissionNotice = permissionFailureNotice(code, failurePath, subject);
      const relatedNotices = relatedProjectPermissionNotices(error, subject);
      if (relatedNotices.length) result.diagnostics.push(...relatedNotices);
      else if (ctx.stopAfterFailedDeactivation && code === 'codexProjectActivationUnconfirmed') {
        result.diagnostics.push({ ...lifecycleDiagnostic(binding, code,
          'Codex did not confirm the Project activation after disabling User activation. Check the workspace configuration and retry sync.'),
        subject: { ...subject, scope: 'project' } });
      } else result.diagnostics.push(permissionNotice ?? lifecycleDiagnostic(binding,
        code === 'operationPlanStale' || definite || retiring && code === 'nativeUnregisterPostcheckFailed' ? code : 'platformMutationFailed',
        definite ? 'A required native identity, client entry, or host trust is unavailable. Complete it in the host and retry.'
          : 'A platform action did not complete. Check status and retry the remaining actions.'));
      if (binding.route === 'grok-cli' && (effect.kind === 'register' || effect.kind === 'refresh')
        && (!definite || code === 'nativeTrustRequired')) {
        const subject = { target: 'grok', pluginId: binding.plugin.pluginId, scope: binding.scope.kind };
        const workspace = await grokUserWorkspace(ctx.env ?? process.env);
        result.diagnostics.push({ ...lifecycleDiagnostic(binding, 'grokNativeInstallRecovery',
          'The owned AW source package is retained for interactive Grok installation.'), severity: 'warning',
          subject: { ...subject, field: 'nativeSource' },
          detail: { reasonCode: 'grokNativeInstallSource', path: plan.evidence.layout.packageRoot } });
        if (workspace) result.diagnostics.push({ code: 'grokNativeInstallWorkspace', severity: 'info',
          message: 'Review Grok in this User workspace.', subject: { ...subject, field: 'workspace' },
          detail: { reasonCode: 'grokNativeInstallWorkspace', path: workspace } });
        if (state.product?.entry?.kind === 'cli') result.diagnostics.push({ code: 'grokNativeInstallConfigRoot', severity: 'info',
          message: 'Use this Grok configuration root when reviewing the retained source.', subject: { ...subject, field: 'nativeConfigRoot' },
          detail: { reasonCode: 'grokNativeInstallConfigRoot', path: state.product.entry.configRoot } });
      }
      if (effect.kind === 'trust-project') trustReady = false;
      if (effect.kind === 'publish-package') packageReady = false;
      if (effect.kind === 'activate') activationReady = false;
      if (retiring || ctx.stopAfterFailedDeactivation && effect.kind === 'deactivate') cannotContinue = true;
      if (effect.kind === 'register' || effect.kind === 'refresh') nativeReady = false;
      if (effect.kind === 'deactivate' || scopedClaudeLocalOnly) activationRemoved = false;
      if (removal && !('path' in removal.component)) activationRemoved = false;
      for (const componentId of effect.componentIds) {
        const component = plan.expected.components.find((item) => item.id === componentId);
        if (component) receipt.unmet.push({ id: `execution:${effect.id}:${componentId}`, componentId, kind: component.kind,
          reasonCode: definite ? code : result.status === 'unknown' ? 'platformMutationUnknown' : 'platformMutationFailed', requiredFeatures: [], productIds: binding.consumers.map((item) => item.id) });
      }
    }
  }
  if (binding.platform === 'codex' && receipt.effects.some((effect) => effect.mutation !== 'none')) {
    ctx.codexObservationSession?.invalidate(plan.evidence.layout.marketplaceName ?? undefined);
  }
  receipt.after = await observe();
  if (retiring) {
    const after = receipt.after;
    const retirement = after.retirement;
    const clear = after.physicalKey === binding.physicalKey && after.package === 'absent'
      && after.ownership === 'absent' && after.registration === 'absent' && retirement?.marketplaceProof
      && !retirement.marketplaceProof.entryPresent && retirement.configurationFingerprint
      && after.configuration?.marketplace !== 'foreign' && after.configuration?.marketplace !== 'unknown'
      && (fullRetirement || after.configuration?.marketplace === 'canonical')
      && (binding.route === 'claude-marketplace'
        ? retirement.claudeRegistrations && !retirement.claudeRegistrations.managed && !retirement.claudeRegistrations.unsupported
          && (fullRetirement || retirement.claudeKnownMarketplace === 'canonical')
        : after.configuration?.activation === 'absent' && (!fullRetirement || retirement.userActivation === 'absent'));
    if (!clear) {
      receipt.diagnostics.push(lifecycleDiagnostic(binding, 'nativeRetirementPostcheckFailed',
        'The final native observation does not confirm that the package, registration and retired configuration are absent. Check status and retry retirement.'));
    }
  }
  receipt.diagnostics.push(...receipt.after.diagnostics.filter(({ code }) =>
    code === 'antigravityLegacyPackageUnconfirmed' || code === 'antigravityProjectPackageConflict'));
  const afterConsumer = selectedNativeConsumer(binding, receipt.after);
  const beforeConsumer = selectedNativeConsumer(binding, state.before);
  const requiredActivation = requiredDeploymentActivation(binding, receipt.after);
  const grokContentReady = binding.route !== 'grok-cli' || receipt.after.ownership === 'aw'
    && !!state.bundle && receipt.after.nativePackageContentDigest === state.bundle.contentDigest
    && plan.projections.filter((projection) => projection.bundle).flatMap((projection) => projection.components).every((component) =>
      receipt.after.components.some((observed) => observed.id === component.id && observed.presence === 'present' && !observed.reasonCodes.length));
  const nativeContentReady = grokContentReady && (binding.route !== 'antigravity-cli'
    || receipt.after.ownership === 'aw' && !!state.bundle && receipt.after.nativePackageContentDigest === state.bundle.contentDigest);
  for (const result of receipt.effects) {
    if (result.status !== 'applied') continue;
    const effect = plan.effects.find((item) => item.id === result.id)!;
    const incomplete = (effect.kind === 'register' || effect.kind === 'refresh') && (receipt.after.registration !== 'present' || !nativeContentReady
      || binding.route === 'claude-marketplace' && state.before.scopeRegistration !== undefined && receipt.after.scopeRegistration !== 'present')
      || effect.kind === 'activate' && afterConsumer?.activation !== 'enabled'
      || binding.route === 'pi-package' && effect.kind === 'unregister' && receipt.after.registration !== 'absent'
        && !(nativeRemoved && piProjectRegistrationHidden(binding, receipt.after));
    if (incomplete) {
      result.status = receipt.after.registration === 'unknown' || !afterConsumer || afterConsumer.activation === 'unknown'
        || binding.route === 'grok-cli' && receipt.after.components.some((component) => component.presence === 'unknown') ? 'unknown' : 'failed';
      const code = 'nativeMutationPostcheckFailed';
      result.diagnostics.push(lifecycleDiagnostic(binding, code,
        'The native command completed, but the final state does not confirm the requested result. Check status before retrying.'));
      for (const componentId of effect.componentIds) {
        const component = plan.expected.components.find((item) => item.id === componentId);
        if (component) receipt.unmet.push({ id: `execution:${effect.id}:${componentId}`, componentId, kind: component.kind,
          reasonCode: code, requiredFeatures: [], productIds: binding.consumers.map((item) => item.id) });
      }
    }
  }
  // A bounded postcheck can resolve uncertain native effects. File publication
  // still requires byte evidence; mere existence cannot confirm those effects.
  for (const result of receipt.effects) {
    if (retiring || result.status !== 'unknown' || receipt.after.ownership !== 'aw') continue;
    const effect = plan.effects.find((item) => item.id === result.id)!;
    const exactIdentity = state.identity && receipt.after.nativeIdentity
      && state.identity.packageId === receipt.after.nativeIdentity.packageId
      && (state.identity.registrationId === receipt.after.nativeIdentity.registrationId || binding.route === 'grok-cli')
      && state.identity.sourceLocation === receipt.after.nativeIdentity.sourceLocation;
    const scopedClaudeLocalOnly = effect.kind === 'unregister' && binding.route === 'claude-marketplace'
      && effect.nativeScope === 'local';
    const verified = exactIdentity && (effect.kind === 'register' && state.before.registration === 'absent' && receipt.after.registration === 'present' && nativeContentReady
      || effect.kind === 'unregister' && (scopedClaudeLocalOnly
        ? state.before.scopeRegistration === 'present' && receipt.after.scopeRegistration === 'absent'
        : state.before.registration === 'present' && receipt.after.registration === 'absent')
      || effect.kind === 'activate' && beforeConsumer?.activation === 'disabled' && afterConsumer?.activation === 'enabled'
      || effect.kind === 'deactivate' && state.before.consumers.some((item) => item.activation === 'enabled')
        && receipt.after.consumers.length > 0 && receipt.after.consumers.every((item) => item.activation === 'disabled'));
    if (verified) {
      result.status = 'applied';
      result.mutation = 'confirmed';
      result.diagnostics = [{ ...lifecycleDiagnostic(binding, 'nativeMutationConfirmedByPostcheck', 'The native command did not complete normally. The final state confirms this action.'), severity: 'warning' }];
      const gapPrefix = `execution:${effect.id}:`;
      receipt.unmet = receipt.unmet.filter((gap) => !gap.id.startsWith(gapPrefix));
      const sharedKey = nativeLifecycleEffectKey(binding, effect);
      if (sharedKey) ctx.nativeEffects?.set(sharedKey, Promise.resolve({ mutation: 'confirmed', changed: true }));
    }
  }
  if (binding.route === 'grok-directory' && (plan.operation === 'ensure' || plan.operation === 'reinstall')
    && state.bundle && !plan.evidence.retainPackage) {
    const code = requiredActivation === 'blocked' ? 'grokProjectAuthorizationDenied'
      : requiredActivation === 'disabled' ? 'nativeActivationDisabled'
        : requiredActivation !== 'enabled' ? 'nativeActivationUnconfirmed' : undefined;
    if (code) {
      receipt.diagnostics.push(lifecycleDiagnostic(binding, code,
        code === 'grokProjectAuthorizationDenied' ? 'Grok denied authorization for the selected project. Review the project in Grok before syncing.'
          : 'The final scoped observation does not confirm the required host connection. Check status before retrying.'));
      const componentIds = new Set(plan.projections.filter((projection) => projection.bundle)
        .flatMap((projection) => projection.components.map((component) => component.id)));
      for (const component of plan.expected.components.filter((entry) => componentIds.has(entry.id))) {
        receipt.unmet.push({ id: `scope:${binding.id}:${component.id}`, componentId: component.id, kind: component.kind,
          requiredFeatures: [], reasonCode: code, productIds: binding.consumers.map((item) => item.id) });
      }
    }
  }
  if (receipt.effects.some((effect) => effect.mutation !== 'none')) receipt.reload = routeReload(binding.route);
  receipt.diagnostics.push(...receipt.after.diagnostics);
  return receipt;
}
