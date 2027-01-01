import type { DeploymentExclusion, DeploymentObservation, ProductInstallation } from '../platforms/contracts.js';
import type { Scope } from '../types.js';
import { identityDigest } from '../platforms/identity.js';
import { safePublicMessage } from './public-result.js';

export type PublicDeploymentObservationFacts = Pick<DeploymentObservation, 'physicalKey' | 'package' | 'nativePackage'
  | 'registration' | 'scopeRegistration' | 'scopeActivation' | 'ownership' | 'consumers' | 'components' | 'nativeIdentity'
  | 'configuration' | 'grokScopeAuthorization' | 'hostProjectTrust' | 'copilotRegistration' | 'antigravityLegacyProjectPackage'> & {
  claudeRegistrations?: NonNullable<DeploymentObservation['retirement']>['claudeRegistrations'];
  prerequisites?: { nativeSources: {
    observation: 'complete' | 'unknown'; configurationEvidence: string;
    sources: Array<Omit<NonNullable<DeploymentObservation['prerequisites']['nativeSources']>['sources'][number], 'path'>>;
    overlaps: string[];
  } };
};

export interface PublicDeploymentObservation {
  bindingId: string;
  products: ProductInstallation[];
  after: PublicDeploymentObservationFacts;
}

export function projectDeploymentObservation(value: { bindingId: string; products: ProductInstallation[]; after: DeploymentObservation }): PublicDeploymentObservation {
  return {
    bindingId: value.bindingId,
    products: value.products.map((product) => ({ id: product.id, product: product.product, version: product.version,
      availability: product.availability, reasonCodes: [...product.reasonCodes], entry: product.entry
        ? product.entry.kind === 'cli' ? { kind: 'cli', executable: product.entry.executable, configRoot: product.entry.configRoot }
          : product.entry.kind === 'directory' ? { kind: 'directory', configRoot: product.entry.configRoot }
            : { kind: 'generic', root: product.entry.root } : null })),
    after: { physicalKey: value.after.physicalKey, package: value.after.package, registration: value.after.registration,
      ...(value.after.nativePackage ? { nativePackage: value.after.nativePackage } : {}),
      ...(value.after.grokScopeAuthorization ? { grokScopeAuthorization: value.after.grokScopeAuthorization } : {}),
      ...(value.after.hostProjectTrust ? { hostProjectTrust: value.after.hostProjectTrust } : {}),
      ...(value.after.copilotRegistration ? { copilotRegistration: { ...value.after.copilotRegistration } } : {}),
      ...(value.after.antigravityLegacyProjectPackage ? { antigravityLegacyProjectPackage: { ...value.after.antigravityLegacyProjectPackage } } : {}),
      ...(value.after.retirement?.claudeRegistrations ? { claudeRegistrations: { ...value.after.retirement.claudeRegistrations } } : {}),
      ...(value.after.scopeRegistration ? { scopeRegistration: value.after.scopeRegistration } : {}),
      ...(value.after.scopeActivation ? { scopeActivation: value.after.scopeActivation } : {}),
      ownership: value.after.ownership, consumers: value.after.consumers.map((consumer) => ({ productId: consumer.productId,
        activationKey: consumer.activationKey, activation: consumer.activation, load: consumer.load })),
      ...(value.after.configuration ? { configuration: { scope: value.after.configuration.scope,
        activation: value.after.configuration.activation,
        ...(value.after.configuration.marketplace ? { marketplace: value.after.configuration.marketplace } : {}),
        reasonCodes: [...value.after.configuration.reasonCodes] } } : {}),
      components: value.after.components.map((component) => ({ id: component.id, presence: component.presence, reasonCodes: [...component.reasonCodes] })),
      ...(value.after.prerequisites.nativeSources ? { prerequisites: { nativeSources: {
        observation: value.after.prerequisites.nativeSources.observation,
        configurationEvidence: value.after.prerequisites.nativeSources.configurationEvidence,
        sources: value.after.prerequisites.nativeSources.sources.map(({ name, version, scope, origin, enabled, effectiveComponents }) =>
          ({ name, version, scope, origin, enabled, effectiveComponents: [...effectiveComponents] })),
        overlaps: [...value.after.prerequisites.nativeSources.overlaps],
      } } } : {}),
      nativeIdentity: value.after.nativeIdentity ? { route: value.after.nativeIdentity.route, packageId: value.after.nativeIdentity.packageId,
        ...(value.after.nativeIdentity.registrationId ? { registrationId: value.after.nativeIdentity.registrationId } : {}), sourceLocation: value.after.nativeIdentity.sourceLocation } : null },
  };
}

export type PublicDeploymentExclusion = Omit<DeploymentExclusion, 'scope' | 'product'> & {
  scope: Scope;
  product: Pick<ProductInstallation, 'id' | 'product' | 'version' | 'availability' | 'reasonCodes'> | null;
};

export function projectDeploymentExclusion(value: DeploymentExclusion): PublicDeploymentExclusion {
  const productId = identityDigest({ productId: value.productId });
  return { platform: value.platform, pluginId: value.pluginId, scope: value.scope.kind, productId,
    product: value.product ? { id: productId, product: value.product.product, version: value.product.version,
      availability: value.product.availability, reasonCodes: [...value.product.reasonCodes] } : null,
    reasonCode: value.reasonCode, execution: 'not-run', recoveryActions: value.recoveryActions.map((action) => safePublicMessage(action, 'productRecovery')) };
}
