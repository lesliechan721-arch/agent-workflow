import { providerKey } from '../lifecycle/bound-graph.js';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { sealPermissionBatches } from './permission-batch.js';
import { COMMAND_ROUTE_UNREACHABLE, HOST_PERMISSION_ADDITIONAL_IMPACT, publicHostPermissionResource } from '../output/component-delivery.js';
import {
  createOrdinaryTempDir,
  copyFilterExcludingOsMetadata,
  readDirectoryEntries,
  readDirectoryNames,
} from '@lesliechan721/aw-plugin-core/fs-entries';
import { createMarketplaceManifestEntry, getComponentFeatureRequirements, hasConfigDrivenRendering, normalizeStaticPluginComponents } from '@lesliechan721/aw-plugin-core/manifest';
import type { DeploymentBinding, DeploymentEvidenceChangeReason, DeploymentExclusion, DeploymentObservation, DeploymentReceipt, DiscoveryResult, FrozenDeploymentPlan, HostContribution, MutationOutcome, PreparedDeployment,
  GrokOrderEntry, PreparationEvidence, ProjectionResult, ReadContext, RenderUnit, Resolution } from '../platforms/contracts.js';
import { selectNativeProduct } from '../platforms/discovery.js';
import type { NativeObservationBatch, NativeObservationWindowKind } from '../platforms/inspection-query.js';
import { getAgentPluginAdapter } from '../platforms/registry.js';
import { getQualifiedPlatformProfile } from '../platforms/capabilities.js';
import { getDeploymentLayout, getDeploymentResourceKey, getInvocationPolicyPhysicalKey, scopedPermissionPath, isAntigravityProjectDirectory, hasSharedUserPackage } from '../platforms/layout.js';
import { getPhysicalKey, identityDigest } from '../platforms/identity.js';
import { antigravityLegacyProjectComponent, deploymentPackageComponent, inspectStaticSupplements, requiredDeploymentActivation } from '../platforms/inspection.js';
import { hasCompleteDeliveryDeclaration, type PlatformDriverState } from '../platforms/lifecycle.js';
import { piAgentConsumerDiagnostic, piProjectListContainsOnly, piProjectTrustTransitionMatches } from '../platforms/inspection-pi.js';
import { copyHostProjectTrustEvidence, hostProjectTrustTransitionMatches, readHostProjectTrustEvidence, type HostProjectTrustWrite } from '../platforms/host-trust.js';
import { inspectGrokInstalledCopy } from '../platforms/inspection-grok.js';
import { grokRegistrationOwned, piProjectEmptyDeliveryObserved, piProjectRegistrationHidden, piProjectRemovalConfirmed, recoverablePiProjectPackage } from '../platforms/lifecycle-native.js';
import { createNativeLifecycleServices, type HostConfigWriteRecord } from '../platforms/lifecycle-native-services.js';
import { grokProjectPermissionsAuthorized } from '../platforms/grok-permission-config.js';
import { isGrokDisableConfigTransition } from '../platforms/grok-permission-document.js';
import { isPermissionHost } from '../platforms/host-permission-policy.js';
import { hostPermissionFingerprint, missingPermissionOwnershipWarning, pendingRelatedProjectNotices, permissionComponent, permissionOwnerContentDigest, updateHostPermissions } from '../platforms/permission-ownership.js';
import { permissionFileFingerprint, readPermissionSidecar } from '../platforms/permission-sidecar.js';
import { canonicalizePathThroughExistingAncestor, resolveClaudeProjectKey } from '../utils/state-paths.js';
import { probeRecordedClaudeProjectPath } from '../platforms/claude-shared-references.js';
import type { RelatedOpenCodeProjectBatch } from '../platforms/opencode-related-permissions.js';
import { gapSupplementFiles, ownedSupplementFile, staticSupplementFiles } from '../platforms/supplement-layout.js';
import { projectPlatformMarketplace } from '../platforms/projection-marketplace.js';
import { readStrictNamespacedMarketplaceRoot } from '../utils/local-marketplace.js';
import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import { artifactValueDigest, mergeExpectedComponentSets } from '../utils/artifact-plan.js';
import { preparePlatformComponents, resolveArtifactRenderConfig, type PreparedPlatformComponents } from '../utils/artifact-renderer.js';
import { skillAgentBinding, type RawPlatformUnit } from '../utils/component-agent-binding.js';
import { finalizePlatformSkillProducers, type FinalizedPlatformComponents } from '../utils/component-command-preparation.js';
import { resolveStaticPlatformResourceRoot } from '../utils/component-resources.js';
import { cleanupOwnedComponents, createSharedOwnerToken, inspectOwnedComponents, renderOwnedTextFile, writeOwnedTextFile,
  writeSkillOwnerMarker, type NativeProjectionEvidence, type OwnedComponent, type OwnedComponentExecutor } from '../utils/ownership.js';
import type { CleanupResult } from '../utils/ownership.js';
import { createPlatformInputEvidence, platformPackageInputDigest, platformPermissionNotices, matchesPlatformEmptyState, readPlatformPackageContentDigest, writePlatformEmptyState, type PlatformEmptyState } from '../utils/platform-empty-state.js';
import { inspectPlatformSupplementState, writePlatformSupplementState } from '../platforms/supplement-state.js';
import { atomicReplaceSafeFile, assertSafeFileMutationPath } from '../utils/safe-fs.js';
import { captureManagedCommandReviewEvidence } from '../utils/managed-command-review.js';
import { readClaudeSettings } from '../adapters/helpers.js';
import { skillInvocationWarning } from '../utils/skill-invocation-warning.js';
import { applyConditionalCodexConfigTransactionFile, readCodexConfigFile } from '../utils/codex-config.js';
import { parseOwnedTextHeader, readSkillOwnerMarker } from '../utils/ownership.js';
import type { RebuildExecutionContext, RebuildIntegration } from './rebuild-integration.js';
import { applyPlannedOperationAction, isNativeActivationOnlyTarget } from './rebuild-integration.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import type { InstallResource } from '../recovery/install-concurrency.js';
import type { DesiredTarget } from './rebuild-operations.js';

type TargetInput = Parameters<RebuildIntegration['buildTarget']>[0];
export type CodexActivationMigration =
  | { kind: 'prepare-project'; bindingId: string }
  | { kind: 'deactivate-user'; bindingId: string; verifyProjectActivation: () => Promise<boolean>;
      replacementPackageDigest?: string };

export interface PreparedPlatformTarget {
  deployments: PreparedDeployment<PlatformDriverState>[];
  plans: FrozenDeploymentPlan[];
  readonly blockedReceipts: readonly DeploymentReceipt[];
  readonly cleanupResults: readonly CleanupResult[];
  privatePackage?: { prepare(): Promise<void>; dispose(): Promise<void> };
  verify(batch?: NativeObservationBatch): Promise<void>;
  canVerifyAtExecution(): boolean;
  canSettleWithoutWrites?(managedCommandsApplied?: boolean): Promise<boolean>;
  readonly combinedPostRenderSeal?: boolean;
  hasCurrentNoWriteSettlement?(): boolean;
  execute(options?: { verifyBeforeExecution?: true; managedCommandsApplied?: true;
    codexActivationMigration?: CodexActivationMigration }): Promise<DeploymentReceipt[]>;
  postcheck(receipts: readonly DeploymentReceipt[], options?: { refresh?: true; deliveredSkillsOnly?: true;
    codexActivationMigration?: CodexActivationMigration }): Promise<void>;
}
/** Resources touched by the frozen adapter plans, including host-managed writes. */
export function nativeInstallResources(plans: readonly FrozenDeploymentPlan[]): InstallResource[] {
  if (!plans.length) return [{ kind: 'exclusive' }];
  const paths = new Set<string>();
  const readPaths = new Set<string>();
  for (const plan of plans) {
    const { binding, evidence } = plan;
    const { layout } = evidence;
    paths.add(layout.packageRoot);
    for (const effect of plan.effects) {
      if (effect.kind === 'trust-project' || binding.route === 'grok-directory' && (effect.kind === 'activate' || effect.kind === 'deactivate')) {
        paths.add(effect.destination);
      }
    }
    for (const project of evidence.permissionBatch?.relatedProjects ?? []) paths.add(project.path);
    for (const { component } of evidence.ownership) {
      if ('path' in component) paths.add(component.path);
      else if (component.kind === 'shared-config' && component.locator.kind === 'claude-permissions') paths.add(component.locator.settingsPath);
      else if (component.kind === 'shared-config' && component.locator.kind === 'host-permissions') {
        const { settingsPath } = component.locator;
        // A plugin with no current permissions may still own rules from an earlier version.
        if (plan.effects.some((effect) => effect.destination === settingsPath)) paths.add(settingsPath);
        else readPaths.add(settingsPath);
      }
    }
    for (const projection of plan.projections) {
      for (const supplement of projection.supplements) paths.add(supplement.destination);
    }
    if (layout.marketplaceRoot) {
      for (const file of evidence.marketplace?.files ?? []) paths.add(path.join(layout.marketplaceRoot, file.relativePath));
    }
    // Grok inspects the entire project's packages and rules in one inventory.
    // Keep peers out until this write and its confirming inspection finish.
    if (binding.route === 'grok-directory') {
      const entry = binding.consumers.find((consumer) => consumer.entry?.kind === 'cli')?.entry;
      if (entry?.kind === 'cli') readPaths.add(path.join(entry.configRoot, 'config.toml'));
      if (plan.effects.length) paths.add(layout.activationPath);
      continue;
    }
    // These routes publish an entire, plugin-specific directory. activationPath
    // is its parent and is never replaced by the directory publisher.
    if (binding.route === 'opencode-directory' || binding.route === 'antigravity-directory') continue;
    paths.add(layout.activationPath);
    if (binding.route === 'pi-package') continue;
    for (const consumer of binding.consumers) {
      if (!consumer.entry || consumer.entry.kind === 'generic') return [{ kind: 'exclusive' }];
      paths.add(consumer.entry.configRoot);
    }
  }
  return [
    ...Array.from(paths, (value): InstallResource => ({ kind: 'path', value })),
    ...[...readPaths].filter((value) => !paths.has(value)).map((value): InstallResource => ({ kind: 'path', value, access: 'read' })),
  ];
}
interface UnitPreparation {
  unit: RenderUnit;
  prepared: PreparedPlatformComponents;
  finalized: FinalizedPlatformComponents;
  evidenceInput: Parameters<typeof createPlatformInputEvidence>[0]['units'][number];
}
interface GrokPublication {
  scope: DeploymentBinding['scope']['kind'];
  scopeRoot: string;
  installedRoot?: string;
  nativeDigest: string;
  contentDigest: string;
  owner: Extract<OwnedComponent, { kind: 'owned-directory' | 'owned-text-file' }>;
  priorNativeDigest?: string;
  orderAfter?: NonNullable<NativeSources['grokScopeEvidence']>;
  shadowedUser?: GrokShadowedUser;
  sourceOrderAfter?: string[];
}
interface GrokShadowedUser {
  installedRoot: string;
  owner: ReturnType<typeof deploymentPackageComponent>;
  hasPackageHook: boolean;
  nativeDigest: string;
  contentDigest: string;
}
type NativeSources = NonNullable<DeploymentObservation['prerequisites']['nativeSources']>;
interface GrokProjectRetirement {
  projectRoot: string;
  name: string;
  projectPackage: string;
  projectDigest: string;
  userPackage: string;
  userDigest: string;
  userSource: string;
  userContentDigest: string;
  userPhysicalKey: string;
}
type GrokRemoval =
  | {
      kind: 'package';
      scope: 'user';
      scopeRoot: string;
      pluginId: string;
      packageName: string;
      installedRoot: string;
      priorNativeDigest: string;
      sourceOrderAfter: string[];
    }
  | {
      kind: 'rule';
      scope: DeploymentBinding['scope']['kind'];
      scopeRoot: string;
      pluginId: string;
      rulePath: string;
      priorInstructionDigest?: string;
    };
async function readOptionalUtf8(file: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    return null;
  }
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function matchesGrokComponentOrder(before: GrokOrderEntry[], after: GrokOrderEntry[], publishedRoots: ReadonlySet<string>): boolean {
  // Leave newly added or removed identities out of both sides. Every other
  // row, including a surviving component of an upgraded package, anchors order.
  const retained = (order: GrokOrderEntry[], other: GrokOrderEntry[]) => {
    const otherKeys = new Set(other.map(({ key }) => key));
    return order.filter(({ sourceRoot, key }) => sourceRoot === null || !publishedRoots.has(sourceRoot) || otherKeys.has(key));
  };
  const previous = retained(before, after);
  const current = retained(after, before);
  return previous.length === current.length && previous.every((row, index) => row.key === current[index]!.key);
}
function grokSourceDigest(sources: NativeSources, root: string, name: string, scope: DeploymentBinding['scope']['kind'], version?: string): string | undefined {
  const index = sources.sources.findIndex((source) => path.normalize(source.path) === root);
  const source = sources.sources[index];
  if (!sources.overlaps.includes(name) && source?.name === name && source.version
    && (!version || source.version === version) && source.scope === scope && source.origin === 'native' && source.enabled === true) {
    return sources.grokScopeEvidence?.sourceDigests[index];
  }
}
export function prepareGrokRetirementProof(projectRoot: string, project: DeploymentObservation,
  user: DeploymentObservation): GrokProjectRetirement | undefined {
  const old = project.nativeIdentity;
  const replacement = user.nativeIdentity;
  if (old?.route !== 'grok-directory' || project.ownership !== 'aw' || project.package !== 'present'
    || replacement?.route !== 'grok-cli' || replacement.packageId !== old.packageId || !replacement.registrationId
    || user.ownership !== 'aw' || user.registration !== 'present' || user.nativePackage !== 'present' || !user.nativePackageContentDigest
    || user.nativePackageIntegrity !== 'intact' || user.packageContentDigest !== user.nativePackageContentDigest
    || path.dirname(old.sourceLocation) !== path.join(projectRoot, '.grok', 'plugins')) return;
  const before = project.prerequisites.nativeSources;
  const personal = user.prerequisites.nativeSources;
  if (project.grokScopeAuthorization !== 'granted' || before?.observation !== 'complete' || personal?.observation !== 'complete') return;
  const source = personal.sources.find(({ name, path: location }) => name === old.packageId
    && path.basename(location) === replacement.registrationId && path.basename(path.dirname(location)) === 'installed-plugins');
  const projectDigest = grokSourceDigest(before, old.sourceLocation, old.packageId, 'project');
  const userDigest = source && grokSourceDigest(personal, source.path, old.packageId, 'user');
  if (!projectDigest || !source || !userDigest) return;
  return { projectRoot, name: old.packageId, projectPackage: old.sourceLocation,
    projectDigest, userPackage: source.path, userDigest, userSource: replacement.sourceLocation,
    userContentDigest: user.nativePackageContentDigest, userPhysicalKey: user.physicalKey };
}
async function grokUserContentDigest({ installedRoot, owner, hasPackageHook }: Omit<GrokShadowedUser, 'contentDigest'>): Promise<string | undefined> {
  try {
    await assertSafeFileMutationPath({ filePath: path.join(installedRoot, '.grok-plugin', 'plugin.json'),
      allowedRoot: path.dirname(path.dirname(installedRoot)), label: 'Grok installed package' });
    const marker = await readSkillOwnerMarker({ skillRoot: owner.path, allowedRoot: owner.allowedRoot, expectedIdentity: owner.identity });
    const projection = marker?.nativeProjection;
    if (projection?.preparation !== 'complete' || getPhysicalKey(projection.physicalIdentity) !== owner.identity.physicalKey
      || hasPackageHook && !projection.components.some((component) => component.relativeOutputs.includes('hooks/hooks.json'))) return;
    const [source, copy] = await Promise.all([readPlatformPackageContentDigest(owner.path),
      inspectGrokInstalledCopy(installedRoot, path.dirname(path.dirname(installedRoot)), owner.identity)]);
    if (source === projection.contentDigest && copy.integrity === 'intact' && copy.contentDigest === source) return source;
  } catch { /* Unverified bytes cannot explain the change of visible source. */ }
}
async function grokUserBehindProject(ctx: ReadContext, binding: DeploymentBinding,
  before: DeploymentObservation): Promise<Omit<GrokShadowedUser, 'contentDigest'> | undefined> {
  const sources = before.prerequisites.nativeSources;
  const evidence = sources?.grokScopeEvidence;
  if (binding.route !== 'grok-directory' || before.package !== 'absent' || before.ownership !== 'absent'
    || sources?.observation !== 'complete' || !evidence?.userRegistrationDigest) return;
  const name = before.nativeIdentity?.packageId;
  const user = sources.sources.find((source) => source.name === name && source.scope === 'user');
  if (!user) return;
  const nativeDigest = grokSourceDigest(sources, user.path, user.name, 'user', binding.plugin.version);
  if (!nativeDigest) return;
  const personal: DeploymentBinding = { ...binding, route: 'grok-cli', scope: { kind: 'user' } };
  const layout = await getDeploymentLayout(ctx, personal);
  if (evidence.userRegistrationDigest !== artifactValueDigest([user.path, layout.packageRoot])) return;
  const owner = deploymentPackageComponent({ ...personal, physicalKey: getPhysicalKey(layout.physicalIdentity) }, layout);
  const hasPackageHook = evidence.hookOrder.some((row) => row.sourceRoot === user.path);
  return { installedRoot: user.path, owner, nativeDigest, hasPackageHook };
}
interface ResolvedTargetRequest { request?: TargetInput; resolution?: TargetResolution }
interface TargetResolution extends Resolution {
  ordinaryEvidence?: {
    discovery: string;
    observations: Map<string, string>;
    captured?: Promise<{ discovery: DiscoveryResult; observations: Map<string, DeploymentObservation> }>;
  };
}

function nativeCopyIncomplete(binding: DeploymentBinding, after: DeploymentObservation, contentDigest: string): boolean {
  return ['antigravity-cli', 'grok-cli'].includes(binding.route)
    && after.nativePackageContentDigest !== contentDigest;
}

function piProjectInventoryKey(binding: DeploymentBinding, settingsPath: string): string | undefined {
  if (binding.route !== 'pi-package' || binding.scope.kind !== 'project') return undefined;
  const product = selectNativeProduct(binding.consumers);
  return product ? JSON.stringify([binding.scope.projectRoot, settingsPath, product.id]) : undefined;
}

async function hostProjectTrustKey(binding: DeploymentBinding): Promise<string | undefined> {
  if (binding.scope.kind !== 'project'
    || !['pi-package', 'codex-marketplace', 'copilot-marketplace', 'grok-directory'].includes(binding.route)) return undefined;
  const entry = selectNativeProduct(binding.consumers)?.entry;
  const rawConfigRoot = entry && entry.kind !== 'generic' ? entry.configRoot : null;
  const configRoot = rawConfigRoot ? await canonicalizePathThroughExistingAncestor(rawConfigRoot) : null;
  return JSON.stringify([binding.platform, configRoot, binding.scope.projectRoot]);
}

function packageDeliveryConfirmed(binding: DeploymentBinding, after: DeploymentObservation, contentDigest: string,
  requireIndependentActivation: boolean): boolean {
  return after.package === 'present' && ['aw', 'shared'].includes(after.ownership)
    && !nativeCopyIncomplete(binding, after, contentDigest)
    && ['present', 'not-applicable'].includes(after.registration)
    && ['enabled', 'not-applicable'].includes(requiredDeploymentActivation(binding, after, requireIndependentActivation))
    && (binding.route !== 'claude-marketplace' || after.scopeRegistration === undefined || after.scopeRegistration === 'present');
}

function componentSupplementFiles(plan: FrozenDeploymentPlan): HostContribution[] {
  return plan.projections.filter((projection) => plan.evidence.renderUnits?.some((unit) =>
    unit.id === projection.renderUnitId && unit.output === 'supplement')).flatMap((projection) => projection.supplements
    .filter((contribution) => contribution.kind === 'owned-file'));
}

export function nativeDeploymentHasVerifiedComponentWrite(plan: FrozenDeploymentPlan, receipt: DeploymentReceipt): boolean {
  const { after, effects, unmet } = receipt;
  if (receipt.bindingId !== plan.binding.id || after.physicalKey !== plan.binding.physicalKey) return false;
  const delivered = after.components.filter(({ id, presence, reasonCodes }) => presence === 'present' && !reasonCodes.length
    && !unmet.some((gap) => !isDeliveryCapabilityGap(gap) && (gap.componentId ?? gap.id) === id));
  if (!delivered.length) return false;

  const bundle = plan.projections.find((projection) => projection.bundle)?.bundle;
  const supplementFiles = componentSupplementFiles(plan);
  return plan.effects.some((effect) => {
    if (!effects.some(({ id, status, mutation }) => id === effect.id && status === 'applied' && mutation === 'confirmed')) return false;
    const deliversComponents = effect.kind === 'publish-package'
      ? !plan.evidence.retainPackage && bundle && packageDeliveryConfirmed(plan.binding, after, bundle.contentDigest, true)
      : effect.kind === 'write-supplement' && supplementFiles.some((file) => file.destination === effect.destination);
    return deliversComponents && effect.componentIds.some((id) => delivered.some((component) => component.id === id));
  });
}

function cloneObservation(observation: DeploymentObservation): DeploymentObservation {
  const copy = structuredClone(observation);
  copyHostProjectTrustEvidence(observation, copy);
  return copy;
}

function recheckCopilotMarketplaceTimeout(receipt: DeploymentReceipt, fresh: DeploymentObservation): boolean {
  const { ownership, registration, diagnostics } = receipt.after;
  const [timeout] = diagnostics;
  if (ownership !== 'unknown' || registration !== 'present' || diagnostics.length !== 1
    || timeout?.code !== 'nativeMarketplaceUnconfirmed' || timeout.detail?.reasonCode !== 'nativeCliTimedOut') return false;
  // Keep the local owner, marketplace, registration and activation from the same
  // read. Postcheck may annotate the receipt's components independently of rebase.
  receipt.after = cloneObservation(fresh);
  receipt.diagnostics = receipt.diagnostics.filter((entry) => entry !== timeout);
  receipt.diagnostics.push(...receipt.after.diagnostics);
  return true;
}

function checkRetainedCopilotDeactivation(prepared: PreparedDeployment<PlatformDriverState>, receipt: DeploymentReceipt,
  fresh?: DeploymentObservation): void {
  const { binding, operation, effects, evidence } = prepared.plan;
  if (binding.route !== 'copilot-marketplace' || operation !== 'remove' || evidence.sharedReferences === 'none') return;
  const deactivate = effects.find((effect) => effect.kind === 'deactivate');
  if (!deactivate) return;
  const outcome = receipt.effects.find((effect) => effect.id === deactivate.id);
  const unchanged = outcome?.status === 'unchanged' && outcome.mutation === 'none';
  if (!unchanged && !(outcome?.status === 'applied' && outcome.mutation === 'confirmed')) return;

  const disabled = (after: DeploymentObservation) => after.physicalKey === binding.physicalKey
    && after.package === 'present' && after.registration === 'present' && after.copilotRegistration?.source === 'canonical'
    && after.configuration?.activation === 'disabled' && after.consumers.length > 0
    && after.consumers.every((consumer) => consumer.activationKey === deactivate.activationKey && consumer.activation === 'disabled'
      && binding.consumers.some((product) => product.id === consumer.productId && product.product === 'cli'));
  const confirmed = (after: DeploymentObservation) => disabled(after) && after.copilotRegistration?.marketplace === 'canonical'
    && ['aw', 'shared'].includes(after.ownership) && after.ownership === prepared.driverState.before.ownership;
  const sourceConflict = (after: DeploymentObservation) => after.ownership === 'foreign'
    || after.copilotRegistration?.source === 'foreign' || after.copilotRegistration?.marketplace === 'foreign';
  const firstConflict = sourceConflict(receipt.after);
  if (fresh) {
    if (confirmed(fresh)) {
      if (!unchanged && disabled(receipt.after) && recheckCopilotMarketplaceTimeout(receipt, fresh)) return;
      if (confirmed(receipt.after)) {
        receipt.after = cloneObservation(fresh);
        return;
      }
      // A healthy rebase cannot clear a different failure in the first read.
    } else {
      // Retain the first diagnostics alongside the latest independent observation.
      receipt.after = cloneObservation(fresh);
      receipt.diagnostics.push(...fresh.diagnostics);
    }
  } else if (unchanged && confirmed(receipt.after)) return;
  // Even if the more recent read fails, do not erase a confirmed source conflict.
  const reasonCode = firstConflict || sourceConflict(receipt.after) ? 'deploymentOwnershipConflict'
    : receipt.after.copilotRegistration?.source === 'unknown' ? 'nativeIdentityUnconfirmed' : undefined;
  receipt.diagnostics.push({ code: 'nativeMutationPostcheckFailed', severity: 'error',
    message: 'The retained Copilot package or its scoped deactivation could not be confirmed. Check status before retrying.',
    subject: { target: binding.platform, pluginId: binding.plugin.pluginId, scope: binding.scope.kind },
    ...(reasonCode ? { detail: { reasonCode } } : {}) });
}

/** Fingerprints are operation-local evidence; they confer no ownership or deletion rights. */
async function pathEvidence(location: string): Promise<unknown> {
  const stat = await fs.lstat(location).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return { link: await fs.readlink(location) };
  if (stat.isDirectory()) return Promise.all((await readDirectoryNames(location)).sort().map(async (name) =>
    [name, await pathEvidence(path.join(location, name))]));
  if (!stat.isFile()) throw new Error('deploymentEvidenceInvalid: a deployment resource is not a regular file.');
  return { mode: stat.mode & 0o777, digest: crypto.createHash('sha256').update(await fs.readFile(location)).digest('hex') };
}

async function ownedContentDigest(component: OwnedComponent, ctx: ReadContext): Promise<string | undefined> {
  if (component.kind === 'owned-directory' || component.kind === 'skill-directory') return readPlatformPackageContentDigest(component.path);
  if (component.kind === 'shared-config') {
    if (component.locator.kind === 'host-permissions') return permissionOwnerContentDigest(ctx, component.locator);
    let value: unknown;
    if (component.locator.kind === 'claude-permissions') {
      const permissions = (await readClaudeSettings(component.locator.settingsPath)).awGenerated?.permissions?.[component.locator.ownerKey];
      if (permissions) value = { kind: 'claude-permissions', permissions };
    }
    return value === undefined ? undefined : `sha256:${crypto.createHash('sha256').update(`${JSON.stringify(value, null, 2)}\n`).digest('hex')}`;
  }
  if (component.kind !== 'owned-text-file') return undefined;
  try {
    const parsed = parseOwnedTextHeader(await fs.readFile(component.path, 'utf8'), component.identity);
    return parsed ? `sha256:${crypto.createHash('sha256').update(parsed.content).digest('hex')}` : undefined;
  } catch { return undefined; }
}
async function ownedSupplements(binding: DeploymentBinding, root: string | null, physicalKey: string | undefined): Promise<OwnedComponent[]> {
  if (!root || !physicalKey) return [];
  const entries = await readDirectoryEntries(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  });
  const result: OwnedComponent[] = [];
  for (const entry of entries) {
    const location = path.join(root, entry.name);
    let identity;
    if (entry.isDirectory() && !entry.isSymbolicLink()) identity = (await readSkillOwnerMarker({ skillRoot: location, allowedRoot: root }).catch(() => null)) ?? undefined;
    else if (entry.isFile()) identity = parseOwnedTextHeader(await fs.readFile(location, 'utf8').catch(() => ''))?.identity;
    if (!identity || identity.sourceId !== binding.plugin.sourceId || identity.pluginId !== binding.plugin.pluginId
      || identity.sourceIdentity !== binding.plugin.sourceIdentity || identity.physicalKey !== physicalKey
      || identity.platform !== binding.platform || identity.scope !== binding.scope.kind) continue;
    result.push({ kind: entry.isDirectory() ? 'owned-directory' : 'owned-text-file', path: location, allowedRoot: root, identity });
  }
  return result;
}
function readContext(context: RebuildExecutionContext, cwd: string, confirmedCatalogRetirement?: true,
  allowGrokUntrustedProjectConfigRead?: true): ReadContext {
  return { cwd, invocationCwd: context.invocationCwd, env: context.env, runner: context.nativeCliRunner, signal: context.signal,
    confirmedCatalogRetirement, ...(allowGrokUntrustedProjectConfigRead ? { allowGrokUntrustedProjectConfigRead: true as const } : {}) };
}
function grokUntrustedReadFlag(input: TargetInput): true | undefined {
  return input.platform === 'grok' && input.scope === 'project' && ['ensure', 'reinstall'].includes(operation(input)) ? true : undefined;
}
function operation(input: TargetInput): 'ensure' | 'reinstall' | 'remove' | 'cleanup' {
  return input.command === 'uninstall' ? 'remove' : input.command === 'cleanup' ? 'cleanup'
    : input.command === 'reinstall' ? 'reinstall' : 'ensure';
}
function sourceIdentity(input: TargetInput): DeploymentBinding['plugin'] {
  const sourceId = input.sourceId ?? input.plugin.sourceId;
  const sourceIdentity = input.sourceIdentity ?? input.plugin.sourceIdentity;
  const pluginId = input.pluginId ?? input.plugin.pluginId;
  if (!sourceId || !sourceIdentity || !pluginId) throw new Error('deploymentSourceIdentityMissing: a native deployment requires a verified catalog source.');
  return { sourceId, sourceIdentity, pluginId, version: input.plugin.manifest.version };
}
function targetIdentity(input: TargetInput): DesiredTarget['identity'] {
  return { ...sourceIdentity(input), pluginName: input.plugin.manifest.name,
    pluginVersion: input.plugin.manifest.version, platform: input.platform, scope: input.scope, cwd: input.cwd };
}
function contributionComponent(binding: DeploymentBinding, contribution: HostContribution, physicalKey: string): OwnedComponent {
  if (contribution.kind === 'owned-file') return ownedSupplementFile(binding, physicalKey, contribution.destination);
  const identity = { owner: 'agent-workflows' as const, sourceId: binding.plugin.sourceId,
    pluginId: binding.plugin.pluginId, plugin: binding.plugin.pluginId.split('/').at(-1)!,
    sourceIdentity: binding.plugin.sourceIdentity, physicalKey,
    platform: binding.platform, scope: binding.scope.kind, artifactKey: path.basename(contribution.destination) };
  if (contribution.kind === 'config-entry') {
    if (isPermissionHost(binding.platform) && contribution.mergeKey?.startsWith(`${binding.platform}-permissions:`)) {
      return permissionComponent(binding, contribution.destination, physicalKey);
    }
    if (binding.platform === 'claude' && contribution.mergeKey?.startsWith('claude-permissions:')) {
      const owner = { ...identity, artifactKey: contribution.mergeKey.replace(':', '-') };
      return { kind: 'shared-config', identity: owner, label: contribution.destination,
        locator: { kind: 'claude-permissions', settingsPath: contribution.destination, ownerKey: createSharedOwnerToken(owner) } };
    }
    throw new Error('platformContributionUnsupported');
  }
  return { kind: 'owned-directory',
    path: contribution.destination, allowedRoot: path.dirname(contribution.destination), identity };
}
async function jsonObject(file: string): Promise<Record<string, unknown>> {
  let value: unknown;
  try { value = await fs.readJson(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('sharedConfigurationInvalid');
  return value as Record<string, unknown>;
}

async function requireWritable(component: OwnedComponent, executor?: OwnedComponentExecutor): Promise<'present' | 'absent'> {
  const inspection = await inspectOwnedComponents({ components: [component], executor });
  const state = inspection.components[0]!.state;
  if (state !== 'present' && state !== 'absent') throw new Error('operationPlanStale: deployment ownership changed.');
  return state;
}
async function publishDirectory(source: string, component: OwnedComponent, nativeProjection?: NativeProjectionEvidence, staged?: string): Promise<{ mutation: 'confirmed'; changed: true }> {
  if (component.kind !== 'owned-directory') throw new Error('deploymentPackageOwnerInvalid');
  await requireWritable(component);
  await assertSafeFileMutationPath({ filePath: path.join(component.allowedRoot, '.aw-publication-probe'),
    allowedRoot: component.allowedRoot, label: 'Native package', createParent: true });
  const staging = await createOrdinaryTempDir(component.allowedRoot, '.aw-package-');
  const candidate = path.join(staging, component.identity.artifactKey);
  const verifiesContents = component.identity.platform === 'antigravity' && component.identity.scope === 'project';
  const backupRoot = `${staging}.previous`;
  const backup = verifiesContents ? path.join(backupRoot, component.identity.artifactKey) : backupRoot;
  let moved = false;
  try {
    if (staged && nativeProjection) {
      // A queued package can outlive its staging step. Verify its bytes before
      // consuming it and keep the final rename on the destination filesystem.
      if (await readPlatformPackageContentDigest(staged) !== nativeProjection.contentDigest) {
        throw new Error('operationPlanStale: staged native package content changed.');
      }
      try { await fs.rename(staged, candidate); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        await fs.copy(staged, candidate, { dereference: false, filter: copyFilterExcludingOsMetadata });
      }
    } else await fs.copy(source, candidate, { dereference: false, filter: copyFilterExcludingOsMetadata });
    await writeSkillOwnerMarker({ skillRoot: candidate, allowedRoot: staging, identity: component.identity, nativeProjection });
    const state = await requireWritable(component);
    if (verifiesContents ? state === 'present' : await fs.pathExists(component.path)) {
      await fs.move(component.path, backup);
      moved = true;
    }
    try {
      if (verifiesContents && moved && await requireWritable({ ...component, path: backup, allowedRoot: backupRoot }) !== 'present') {
        throw new Error('operationPlanStale: deployment backup could not be verified.');
      }
      await fs.move(candidate, component.path);
    }
    catch (error) { if (moved && !await fs.pathExists(component.path)) await fs.move(backup, component.path); throw error; }
    await fs.remove(backup);
    return { mutation: 'confirmed', changed: true };
  } finally {
    await fs.remove(staging);
    if (verifiesContents) await fs.rmdir(backupRoot).catch(() => undefined);
  }
}


async function sharedReferences(context: RebuildExecutionContext, binding: DeploymentBinding,
  observation: Awaited<ReturnType<ReturnType<typeof getAgentPluginAdapter>['inspect']>>,
  layout: Awaited<ReturnType<typeof getDeploymentLayout>>): Promise<PreparationEvidence['sharedReferences']> {
  if (!['codex-marketplace', 'claude-marketplace', 'copilot-marketplace'].includes(binding.route)) return 'none';
  const view = context.sharedReferenceView;
  const same = (reference: NonNullable<typeof view>['desired'][number]): boolean => reference.pluginId === binding.plugin.pluginId
    && reference.sourceIdentity === binding.plugin.sourceIdentity && reference.platform === binding.platform
    && (reference.physicalKey === undefined || reference.physicalKey === binding.physicalKey);
  const current = (reference: NonNullable<typeof view>['desired'][number]): boolean => reference.scope === binding.scope.kind
    && (reference.scope !== 'project' || binding.scope.kind === 'project' && reference.projectRoot === binding.scope.projectRoot);
  if (view && [...view.desired, ...view.observed].some((reference) => same(reference) && !current(reference))) return 'present';
  const host = binding.consumers.find((consumer) => consumer.entry?.kind === 'cli')?.entry;
  if (!host || host.kind !== 'cli' || observation.registration === 'unknown') return 'unknown';
  if (binding.route === 'claude-marketplace') {
    try {
      const installed = await jsonObject(path.join(host.configRoot, 'plugins', 'installed_plugins.json'));
      const plugins = installed.plugins;
      if (plugins !== undefined && !isPlainRecord(plugins)) return 'unknown';
      const raw = plugins?.[layout.nativeIdentity.registrationId!];
      const records: unknown[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
      let projectKey: string | undefined;
      let sawUnknown = view?.desiredComplete === false;
      for (const record of records) {
        const { scope, projectPath } = isPlainRecord(record) ? record : {};
        if (scope === 'user') {
          if (binding.scope.kind !== 'user') return 'present';
          continue;
        }
        if (scope !== 'local' || typeof projectPath !== 'string') {
          sawUnknown = true;
          continue;
        }
        const probe = await probeRecordedClaudeProjectPath(projectPath);
        if (probe === 'stale-missing') continue;
        if (probe === 'unknown') {
          sawUnknown = true;
          continue;
        }
        if (binding.scope.kind === 'user') return 'present';
        try {
          projectKey ??= await resolveClaudeProjectKey(binding.scope.projectRoot);
          if (await resolveClaudeProjectKey(projectPath) !== projectKey) return 'present';
        } catch { sawUnknown = true; }
      }
      return sawUnknown ? 'unknown' : 'none';
    } catch { return 'unknown'; }
  }
  if (binding.route === 'codex-marketplace' && view?.desiredComplete && view.scopes.includes('user')
    && view.scopes.includes('project') && view.projectRoot) {
    const covered = view.observations.filter((reference) => same(reference) && reference.physicalKey === binding.physicalKey && reference.complete);
    if (covered.some((reference) => reference.scope === 'user')
      && covered.some((reference) => reference.scope === 'project' && reference.projectRoot === view.projectRoot)) {
      try {
        const config = await readCodexConfigFile(path.join(host.configRoot, 'config.toml'));
        // Only the already authorized project is read. Any additional native
        // project reference keeps the shared payload until its scope is observed.
        if (Object.values(config.snapshot.projects).some((project) => path.resolve(project.path) !== path.resolve(view.projectRoot!))) return 'unknown';
        if (binding.scope.kind === 'project' && config.snapshot.plugins[layout.nativeIdentity.registrationId!]?.enabled === true) return 'present';
        const project = await readCodexConfigFile(path.join(view.projectRoot, '.codex', 'config.toml'));
        if (binding.scope.kind === 'user' && project.snapshot.plugins[layout.nativeIdentity.registrationId!]?.enabled === true) return 'present';
        return 'none';
      } catch { return 'unknown'; }
    }
  }
  // These routes do not expose a complete global activation inventory. An absent
  // registration is sufficient for orphan payload cleanup; otherwise keep it.
  return observation.registration === 'absent' && view?.desiredComplete === true
    && view.scopes.includes('user') && view.scopes.includes('project') ? 'none' : 'unknown';
}

export class PlatformRebuildSession {
  private readonly targets = new Map<string, {
    result: Promise<DesiredTarget>;
    baselineChecks: Array<(batch?: NativeObservationBatch) => Promise<void>>;
  }>();
  private readonly resolutions = new Map<string, Promise<TargetResolution>>();
  private readonly rawUnits = new Map<string, Promise<Pick<RawPlatformUnit, 'request' | 'prepared'>>>();
  private readonly units = new Map<string, Promise<UnitPreparation>>();
  private readonly published = new Map<string, Promise<{ mutation: 'none' | 'confirmed' | 'possible'; changed: boolean }>>();
  private readonly nativeEffects = new Map<string, Promise<MutationOutcome>>();
  private readonly piProjectRegisteredRoots = new Map<string, Set<string>>();
  private readonly hostProjectTrustWrites = new Map<string, HostProjectTrustWrite>();
  private readonly hostConfigWrites = new Map<string, Array<{ previousRawText: string | null; currentRawText: string }>>();
  // A sibling target can update the same permission file. Only the exact pair
  // of host and sidecar bytes confirmed by our own write inherits its baseline.
  private readonly permissionWrites = new Map<string, { previous: string; current: string }>();
  private readonly openCodeProjectBatches = new Map<string, RelatedOpenCodeProjectBatch>();
  pendingOpenCodeProjectNotices(interrupted: boolean) {
    return [...this.openCodeProjectBatches.values()].flatMap((batch) => pendingRelatedProjectNotices(batch, interrupted));
  }
  private readonly grokPermissionWrites = new Map<string, { previous: string | null; current: string | null }>();
  recordPermissionWrite(platform: DeploymentBinding['platform'], target: string, previous: string, current: string, host?: { previous: string | null; current: string | null }): void {
    this.context.nativeObservationBatch?.invalidatePlatform(platform, 'inspect');
    const last = this.permissionWrites.get(target);
    this.permissionWrites.set(target, { previous: last?.current === previous ? last.previous : previous, current });
    if (host && host.previous !== host.current) {
      const earlier = this.grokPermissionWrites.get(target);
      this.grokPermissionWrites.set(target, { previous: earlier && earlier.current === host.previous ? earlier.previous : host.previous, current: host.current });
    }
  }
  async recordGrokConfigTextWrite(configPath: string, beforeText: string | null, afterText: string,
    previousSidecarRaw?: string | null, currentSidecarRaw?: string | null): Promise<void> {
    const canonicalPath = path.join(await canonicalizePathThroughExistingAncestor(path.dirname(configPath)), path.basename(configPath));
    const normalizedBefore = beforeText === null ? null : beforeText.replace(/^\uFEFF/u, '');
    const normalizedAfter = afterText.replace(/^\uFEFF/u, '');
    const prevDigest = normalizedBefore === null ? null : crypto.createHash('sha256').update(normalizedBefore).digest('hex');
    const nextDigest = crypto.createHash('sha256').update(normalizedAfter).digest('hex');
    if (prevDigest !== nextDigest) {
      const earlier = this.grokPermissionWrites.get(canonicalPath);
      this.grokPermissionWrites.set(canonicalPath, {
        previous: earlier && earlier.current === prevDigest ? earlier.previous : prevDigest,
        current: nextDigest,
      });
    }
    if (previousSidecarRaw !== undefined && currentSidecarRaw !== undefined) {
      const previous = permissionFileFingerprint(normalizedBefore, previousSidecarRaw);
      const current = permissionFileFingerprint(normalizedAfter, currentSidecarRaw);
      if (previous !== current) {
        const last = this.permissionWrites.get(canonicalPath);
        this.permissionWrites.set(canonicalPath, { previous: last?.current === previous ? last.previous : previous, current });
      }
      return;
    }
    const sidecar = await readPermissionSidecar(this.context.env, 'grok', canonicalPath).catch(() => undefined);
    if (sidecar && !sidecar.unreadable) {
      const previous = permissionFileFingerprint(normalizedBefore, sidecar.raw);
      const current = permissionFileFingerprint(normalizedAfter, sidecar.raw);
      if (previous !== current) {
        const last = this.permissionWrites.get(canonicalPath);
        this.permissionWrites.set(canonicalPath, { previous: last?.current === previous ? last.previous : previous, current });
      }
    }
  }
  private async recordHostConfigWrite(write: HostConfigWriteRecord): Promise<void> {
    this.context.nativeObservationBatch?.invalidatePlatform(write.platform, 'inspect');
    const canonicalPath = path.join(await canonicalizePathThroughExistingAncestor(path.dirname(write.filePath)), path.basename(write.filePath));
    const chain = this.hostConfigWrites.get(canonicalPath) ?? [];
    chain.push({ previousRawText: write.previousRawText, currentRawText: write.currentRawText });
    this.hostConfigWrites.set(canonicalPath, chain);
    if (write.platform === 'grok') {
      await this.recordGrokConfigTextWrite(canonicalPath, write.previousRawText, write.currentRawText,
        write.previousSidecarRaw, write.currentSidecarRaw);
    }
  }
  private recordHostProjectTrustWrite(key: string, write: HostProjectTrustWrite): void {
    this.hostProjectTrustWrites.set(key, write);
    if (write.platform === 'codex') {
      const chain = this.hostConfigWrites.get(write.trustFilePath) ?? [];
      chain.push({ previousRawText: write.previousRawText, currentRawText: write.currentRawText });
      this.hostConfigWrites.set(write.trustFilePath, chain);
    }
  }
  private codexConfigTransitionChainMatches(
    filePath: string,
    fromRawText: string | null,
    toRawText: string | null,
    requiredWrite?: HostProjectTrustWrite,
  ): boolean {
    if (toRawText === null) return false;
    const writes = this.hostConfigWrites.get(filePath);
    if (!writes?.length) return false;
    for (let start = 0; start < writes.length; start++) {
      if (writes[start]!.previousRawText !== fromRawText) continue;
      let current: string | null = fromRawText;
      let sawRequired = requiredWrite === undefined;
      for (let index = start; index < writes.length; index++) {
        const step = writes[index]!;
        if (step.previousRawText !== current) break;
        if (requiredWrite && step.previousRawText === requiredWrite.previousRawText && step.currentRawText === requiredWrite.currentRawText) {
          sawRequired = true;
        }
        current = step.currentRawText;
        if (current === toRawText && sawRequired) return true;
      }
    }
    return false;
  }
  private codexTrustTransitionMatches(before: DeploymentObservation, after: DeploymentObservation, expectedTrust: HostProjectTrustWrite): boolean {
    if (hostProjectTrustTransitionMatches(before, after, expectedTrust)) return true;
    const previous = readHostProjectTrustEvidence(before);
    const current = readHostProjectTrustEvidence(after);
    return before.hostProjectTrust === 'required' && after.hostProjectTrust === 'trusted'
      && previous !== undefined && current !== undefined
      && previous.platform === 'codex' && current.platform === 'codex'
      && previous.trustFilePath === expectedTrust.trustFilePath && current.trustFilePath === expectedTrust.trustFilePath
      && previous.canonicalProjectRoot === expectedTrust.canonicalProjectRoot && current.canonicalProjectRoot === expectedTrust.canonicalProjectRoot
      && this.codexConfigTransitionChainMatches(
        expectedTrust.trustFilePath,
        previous.rawTrustFileText,
        current.rawTrustFileText,
        expectedTrust,
      );
  }
  private readonly grokPublications = new Map<string, GrokPublication>();
  private readonly grokProjectRetirements = new Map<string, GrokProjectRetirement>();
  private readonly grokRemovals = new Map<string, GrokRemoval>();
  private readonly offlinePermissionRemovals = new Map<string, Set<string>>();
  recordOfflinePermissionRemoval(settingsPath: string, ownerKey: string): void {
    let owners = this.offlinePermissionRemovals.get(settingsPath);
    if (!owners) this.offlinePermissionRemovals.set(settingsPath, owners = new Set());
    owners.add(ownerKey);
  }
  private readonly exclusions = new Map<string, DeploymentExclusion[]>();
  private readonly contexts = new Set<ReadContext>();
  private readonly mutableChecks = new Map<string, { physicalKey: string; marketplaceRoot: string | null;
    sourceId: string; sourceIdentity: string; assertStable(): Promise<void>;
    acceptMarketplaceRegistration(): Promise<void>;
    rebase(writtenFiles?: ReadonlyMap<string, { digest: string; componentIds: string[] }>): Promise<{
      observation: DeploymentObservation; verifiedSupplementIds: string[];
    }> }>();
  private readonly requestedOperations = new Map<string, TargetInput>();
  private readonly marketplaceTargets = new Set<DesiredTarget>();
  private marketplaceCandidatesFrozen = false;
  private reviewedMarketplaceMembers?: ReadonlyMap<string, ReadonlyMap<string, readonly { relativePath: string; contentDigest: string }[]>>;
  bindMarketplaceMembers(members: NonNullable<PlatformRebuildSession['reviewedMarketplaceMembers']>): void {
    this.reviewedMarketplaceMembers = members;
  }
  private ownership?: OwnedComponentExecutor;
  private readonly marketplaces = new Map<string, {
    evidence: NonNullable<PreparationEvidence['marketplace']>;
    currentFingerprint: string;
    publication?: Promise<void>;
  }>();
  private readonly rejectedTargets = new Set<string>();
  private readonly sealedEpochs = new WeakMap<DesiredTarget, { batch: NativeObservationBatch; epoch: number }>();
  private staging?: Promise<string>;
  constructor(private context: RebuildExecutionContext,
    private readonly adapterFor: typeof getAgentPluginAdapter = getAgentPluginAdapter) {}
  updateContext(context: RebuildExecutionContext): void {
    this.context = context;
    for (const ctx of this.contexts) {
      Object.assign(ctx, readContext(context, ctx.cwd, ctx.confirmedCatalogRetirement, ctx.allowGrokUntrustedProjectConfigRead));
    }
  }
  setOwnershipExecutor(executor: OwnedComponentExecutor): void { this.ownership = executor; }
  private root(): Promise<string> { return this.staging ??= createOrdinaryTempDir(os.tmpdir(), 'aw-deployment-'); }
  private readWindow(input: TargetInput, kind: NativeObservationWindowKind, base: ReadContext): ReadContext {
    if (base.confirmedCatalogRetirement || this.rejectedTargets.has(this.key(input))) return base;
    const batch = input.observationBatch ?? this.context.nativeObservationBatch;
    return batch ? batch.readContextFor(input.platform, kind, base) : base;
  }
  private recordGrokWrites(prepared: PreparedDeployment<PlatformDriverState>, receipt: DeploymentReceipt,
    packagePublished: boolean, writtenFiles: ReadonlyMap<string, { digest: string }>, shadowedUser?: GrokShadowedUser): void {
    const { binding, operation, evidence: { layout } } = prepared.plan;
    const sources = receipt.after.prerequisites.nativeSources;
    const evidence = sources?.grokScopeEvidence;
    if (!['grok-cli', 'grok-directory'].includes(binding.route) || operation !== 'ensure'
      || receipt.diagnostics.some((item) => item.severity === 'error') || sources?.observation !== 'complete' || !evidence) return;
    const incomplete = receipt.effects.filter((effect) => ['failed', 'unknown', 'blocked', 'skipped'].includes(effect.status));
    if (incomplete.length) {
      // First registration can be refused without touching the native copy,
      // while an independent rule is confirmed. Never normalize uncertain
      // native mutations or other failures against a sibling's frozen plan.
      const registration = prepared.plan.effects.find(({ kind }) => kind === 'register');
      const refusal = incomplete.find((effect) => effect.id === registration?.id && effect.status === 'blocked'
        && effect.diagnostics.some(({ code }) => code === 'nativeTrustRequired')
        && effect.diagnostics.every(({ code, severity }) => severity !== 'error' || code === 'nativeTrustRequired'));
      if (binding.route !== 'grok-cli' || receipt.after.registration !== 'absent' || !refusal
        || receipt.effects.some(({ mutation }) => mutation === 'possible')
        || incomplete.some((effect) => effect.mutation !== 'none' || effect !== refusal
          && !(effect.status === 'skipped' && effect.diagnostics.length > 0
            && effect.diagnostics.every(({ code }) => code === 'deploymentDependencyFailed')))) return;
    }
    const scope = binding.scope.kind;
    const scopeRoot = binding.scope.kind === 'project' ? binding.scope.projectRoot : layout.activationPath;
    const { before, packageComponent: owner, bundle, contributions } = prepared.driverState;
    const priorSources = before.prerequisites.nativeSources;
    const identity = receipt.after.nativeIdentity;
    const registrationId = identity?.registrationId;
    const registered = binding.route === 'grok-cli' && Boolean(registrationId && bundle)
      && before.registration === 'absent' && (before.ownership === 'absent' || before.ownership === 'aw')
      && grokRegistrationOwned(binding, prepared.plan.evidence, receipt.after, identity)
      && receipt.after.nativePackageContentDigest === bundle!.contentDigest
      && prepared.plan.effects.some((effect) => effect.kind === 'register' && receipt.effects.some((result) =>
        result.id === effect.id && result.status === 'applied' && result.mutation === 'confirmed'));
    const refreshed = binding.route === 'grok-cli' && Boolean(registrationId && bundle)
      && grokRegistrationOwned(binding, prepared.plan.evidence, before, identity)
      && grokRegistrationOwned(binding, prepared.plan.evidence, receipt.after, identity)
      && receipt.after.nativePackageContentDigest === bundle!.contentDigest
      && prepared.plan.effects.some((effect) => effect.kind === 'refresh' && receipt.effects.some((result) =>
        result.id === effect.id && result.status === 'applied' && result.mutation === 'confirmed'));
    // A previous refusal can leave the AW source up to date. Only a confirmed
    // native registration or refresh explains a change to the User inventory.
    const installedRoot = (registered || refreshed) ? path.join(scopeRoot, 'installed-plugins', registrationId!) : undefined;
    const root = installedRoot ?? path.normalize(layout.packageRoot);
    if (!incomplete.length && (registered || refreshed || binding.route === 'grok-directory' && packagePublished) && priorSources?.observation === 'complete'
      && receipt.after.package === 'present' && receipt.after.ownership === 'aw' && bundle
      && owner?.kind === 'owned-directory' && owner.path === layout.packageRoot && identity?.route === binding.route
      && identity.sourceLocation === layout.packageRoot) {
      const newlyInstalled = (registered || binding.route === 'grok-directory' && before.package === 'absent' && before.ownership === 'absent')
        && !priorSources.sources.some((source) => path.normalize(source.path) === root
          || source.name === identity.packageId && source.path !== shadowedUser?.installedRoot)
        && (!shadowedUser || !sources.sources.some((source) => source.path === shadowedUser.installedRoot));
      const priorNativeDigest = !registered && before.package === 'present' && before.ownership === 'aw' && (refreshed || before.packageVersion)
        ? grokSourceDigest(priorSources, root, identity.packageId, scope, refreshed ? undefined : before.packageVersion) : undefined;
      const nativeDigest = grokSourceDigest(sources, root, identity.packageId, scope, binding.plugin.version);
      const knownHooks = !evidence.hookOrder.some((row) => row.sourceRoot === root) || prepared.plan.projections.some((projection) => projection.bundle
        && projection.components.some((component) => component.relativeOutputs.includes('hooks/hooks.json')));
      if ((newlyInstalled || priorNativeDigest) && nativeDigest && knownHooks) {
        this.grokPublications.set(root, { scope, scopeRoot, installedRoot, nativeDigest, priorNativeDigest, contentDigest: bundle.contentDigest,
          owner, orderAfter: evidence, shadowedUser,
          sourceOrderAfter: shadowedUser && sources.sources.map((source) => path.normalize(source.path)) });
      }
    }
    const prior = priorSources?.grokScopeEvidence?.instructions;
    for (const { effectId, component } of contributions) {
      if (component.kind !== 'owned-text-file' || !prior) continue;
      const written = writtenFiles.get(component.path);
      const rows = evidence.instructions.filter((row) => row.rulePath === component.path);
      const previous = prior.filter((row) => row.rulePath === component.path);
      if (written && rows.length === 1 && previous.length <= 1 && receipt.effects.some((effect) =>
        effect.id === effectId && effect.status === 'applied' && effect.mutation === 'confirmed')) {
        this.grokPublications.set(component.path, { scope, scopeRoot, nativeDigest: rows[0]!.digest,
          priorNativeDigest: previous[0]?.digest, contentDigest: written.digest, owner: component });
      }
    }
  }
  private recordGrokRemovals(prepared: PreparedDeployment<PlatformDriverState>, receipt: DeploymentReceipt): void {
    const { binding, operation, evidence: { layout } } = prepared.plan;
    const sources = receipt.after.prerequisites.nativeSources;
    const evidence = sources?.grokScopeEvidence;
    if (!['grok-cli', 'grok-directory'].includes(binding.route) || !['remove', 'cleanup'].includes(operation)
      || receipt.diagnostics.some((item) => item.severity === 'error')
      || receipt.effects.some((effect) => effect.mutation === 'possible' || ['failed', 'unknown', 'blocked', 'skipped'].includes(effect.status))
      || sources?.observation !== 'complete' || !evidence) return;
    const { before, removals } = prepared.driverState;
    const priorSources = before.prerequisites.nativeSources;
    const priorEvidence = priorSources?.grokScopeEvidence;
    if (priorSources?.observation !== 'complete' || !priorEvidence) return;
    const scope = binding.scope.kind;
    const scopeRoot = binding.scope.kind === 'project' ? binding.scope.projectRoot : layout.activationPath;
    if (binding.route === 'grok-cli' && receipt.after.registration === 'absent') {
      const registrationId = before.nativeIdentity?.registrationId;
      const packageName = before.nativeIdentity?.packageId;
      const unregistered = prepared.plan.effects.some((effect) => effect.kind === 'unregister'
        && receipt.effects.some((result) => result.id === effect.id && result.status === 'applied' && result.mutation === 'confirmed'));
      if (unregistered && registrationId && packageName) {
        const index = priorSources.sources.findIndex((source) =>
          source.name === packageName && source.scope === 'user' && source.origin === 'native'
          && path.basename(source.path) === registrationId && path.basename(path.dirname(source.path)) === 'installed-plugins');
        const priorNativeDigest = index >= 0 ? priorEvidence.sourceDigests[index] : undefined;
        const installedRoot = index >= 0 ? path.normalize(priorSources.sources[index]!.path) : undefined;
        if (installedRoot && priorNativeDigest && !sources.sources.some((source) => path.normalize(source.path) === installedRoot)) {
          this.grokRemovals.set(installedRoot, {
            kind: 'package', scope: 'user', scopeRoot, pluginId: binding.plugin.pluginId, packageName,
            installedRoot, priorNativeDigest,
            sourceOrderAfter: sources.sources.map((source) => path.normalize(source.path)),
          });
        }
      }
    }
    if (layout.supplementRoot) {
      for (const { effectId, component } of removals) {
        if (component.kind !== 'owned-text-file') continue;
        const rulePath = path.normalize(component.path);
        if (path.dirname(rulePath) !== layout.supplementRoot) continue;
        if (!receipt.effects.some((effect) => effect.id === effectId && effect.status === 'applied' && effect.mutation === 'confirmed')) continue;
        const priorRows = priorEvidence.instructions.filter((row) => row.rulePath === rulePath);
        if (priorRows.length === 1 && !evidence.instructions.some((row) => row.rulePath === rulePath)) {
          this.grokRemovals.set(rulePath, {
            kind: 'rule', scope, scopeRoot, pluginId: binding.plugin.pluginId, rulePath,
            priorInstructionDigest: priorRows[0]!.digest,
          });
        }
      }
    }
  }
  recordGrokOfflineRuleRemoval(removal: { scope: DeploymentBinding['scope']['kind']; scopeRoot: string; pluginId: string; rulePath: string }): void {
    const rulePath = path.normalize(removal.rulePath);
    if (!this.grokRemovals.has(rulePath)) {
      this.grokRemovals.set(rulePath, { kind: 'rule', ...removal, rulePath });
    }
  }
  recordGrokProjectRetirement(projectRoot: string, project: DeploymentObservation, user: DeploymentObservation,
    removed: readonly string[]): boolean {
    const proof = prepareGrokRetirementProof(projectRoot, project, user);
    if (!proof || !removed.includes(path.basename(proof.projectPackage))) return false;
    this.grokProjectRetirements.set(proof.projectPackage, proof);
    return true;
  }
  async dispose(): Promise<void> {
    await Promise.allSettled([...this.rawUnits.values(), ...this.units.values()]);
    if (this.staging) await fs.remove(await this.staging);
    this.staging = undefined;
    this.targets.clear(); this.resolutions.clear(); this.rawUnits.clear(); this.units.clear(); this.published.clear();
    this.nativeEffects.clear(); this.piProjectRegisteredRoots.clear(); this.hostProjectTrustWrites.clear(); this.hostConfigWrites.clear(); this.exclusions.clear();
    this.grokPublications.clear();
    this.grokProjectRetirements.clear();
    this.grokRemovals.clear();
    this.offlinePermissionRemovals.clear();
    this.rejectedTargets.clear(); this.contexts.clear(); this.mutableChecks.clear(); this.requestedOperations.clear(); this.marketplaces.clear();
    this.marketplaceTargets.clear(); this.marketplaceCandidatesFrozen = false;
  }
  freezeMarketplaceCandidates(): void { this.marketplaceCandidatesFrozen = true; }
  private retirementMode(input: TargetInput): true | undefined {
    return input.command === 'cleanup' && hasSharedUserPackage(input.platform) && this.context.confirmedCatalogRetirement === true ? true : undefined;
  }
  private key(input: TargetInput): string { return artifactValueDigest({ plugin: sourceIdentity(input), platform: input.platform, scope: input.scope, cwd: input.scope === 'project' ? input.cwd : null,
    operation: operation(input), confirmedCatalogRetirement: this.retirementMode(input) }); }
  private resolve(input: TargetInput): Promise<TargetResolution> {
    const key = this.key(input);
    // Inspection of a shared package does not request activation in that scope.
    if (!input.readOnlyInspectionPlan) this.requestedOperations.set(key, input);
    let result = this.resolutions.get(key);
    if (!result) {
      result = (async () => {
        const adapter = this.adapterFor(input.platform);
        const mode = this.retirementMode(input);
        const readCtx = readContext(this.context, input.cwd, mode);
        const ctx = this.readWindow(input, 'ordinary', readCtx);
        const plugin = sourceIdentity(input);
        const recoveryCandidates = (this.context.recoveryCandidates ?? []).filter((candidate) => candidate.binding.platform === input.platform
          && candidate.binding.plugin.sourceIdentity === plugin.sourceIdentity && candidate.binding.plugin.pluginId === plugin.pluginId
          && candidate.binding.scope.kind === input.scope && (candidate.binding.scope.kind !== 'project' || candidate.binding.scope.projectRoot === input.cwd));
        const scope = input.scope === 'project' ? { kind: 'project' as const, projectRoot: input.cwd } : { kind: 'user' as const };
        const discovery = await adapter.discover(ctx);
        const resolution = await adapter.resolve(ctx, { plugin, scope, operation: operation(input), discovery, recoveryCandidates });
        // Discovery is checked in its own ordinary/baseline/seal windows. The
        // bound graph controls which resolved physical units may receive a write.
        const graph = this.context.boundGraph;
        const exact = graph?.providers.get(providerKey(input.platform, input.scope, plugin.pluginId));
        const inherited = input.scope === 'project' && hasSharedUserPackage(input.platform)
          ? graph?.providers.get(providerKey(input.platform, 'user', plugin.pluginId)) : undefined;
        const provider = exact ?? inherited;
        const bindings = provider?.bindings.filter((binding) => binding.scope.kind === input.scope);
        if (bindings?.length && ['ensure', 'reinstall'].includes(operation(input))) {
          const addresses = (entries: typeof resolution.bindings) => entries.map((binding) => [
            binding.id, binding.physicalKey, binding.activationKey, binding.plugin.sourceIdentity,
            [...binding.renderUnitIds].sort(), binding.consumers.map((product) => product.id).sort(),
          ]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
          if (artifactValueDigest(addresses(bindings)) !== artifactValueDigest(addresses(resolution.bindings))) {
            throw new Error('operationPlanStale: The physical deployment bindings changed since observation.');
          }
          resolution.bindings = bindings;
          const selected = new Set(bindings.flatMap((binding) => binding.renderUnitIds));
          resolution.renderUnits = provider!.renderUnits.filter((unit) => selected.has(unit.id));
        }
        this.exclusions.set(key, resolution.exclusions.flatMap((exclusion): DeploymentExclusion[] => {
          if (!exclusion.productId) return [];
          const product = discovery.installations.find((item) => item.id === exclusion.productId) ?? null;
          if (product?.availability === 'missing' || product?.availability === 'notApplicable') return [];
          return [{ platform: input.platform, pluginId: plugin.pluginId, scope, productId: exclusion.productId,
            product: product ? structuredClone(product) : null, reasonCode: exclusion.reasonCode, execution: 'not-run',
            recoveryActions: ['Check the identified client version and installation entry, then retry this product.'] }];
        }));
        if (recoveryCandidates.length) {
          const allowed = new Set(recoveryCandidates.map((candidate) => candidate.binding.physicalKey));
          resolution.bindings = resolution.bindings.filter((binding) => allowed.has(binding.physicalKey));
          const unitIds = new Set(resolution.bindings.flatMap((binding) => binding.renderUnitIds));
          resolution.renderUnits = resolution.renderUnits.filter((unit) => unitIds.has(unit.id));
        }
        return ctx.discoveryCache ? { ...resolution,
          ordinaryEvidence: { discovery: artifactValueDigest(discovery), observations: new Map<string, string>() } } : resolution;
      })();
      this.resolutions.set(key, result);
    }
    return result;
  }
  /** Freeze the group's ordinary host evidence before any opaque renderer starts. */
  async resolveAll(inputs: readonly TargetInput[], captureOrdinary = false): Promise<void> {
    await Promise.allSettled(inputs.map(async (input) => {
      const resolution = await this.resolve(input);
      const evidence = resolution.ordinaryEvidence;
      if (!captureOrdinary || !evidence || operation(input) !== 'ensure') return;
      evidence.captured ??= (async () => {
        const adapter = this.adapterFor(input.platform);
        const ctx = this.readWindow(input, 'ordinary', readContext(this.context, input.cwd, this.retirementMode(input), grokUntrustedReadFlag(input)));
        const discovery = await adapter.discover(ctx);
        const observations = new Map(await Promise.all(resolution.bindings.map(async (binding) =>
          [binding.id, await adapter.inspect(ctx, binding)] as const)));
        return { discovery, observations };
      })();
      await evidence.captured;
    }));
  }
  /** Import only the selected ordinary evidence, never a private reader's driver or context. */
  async adoptOrdinaryFrom(reader: PlatformRebuildSession, inputs: readonly TargetInput[]): Promise<void> {
    for (const input of inputs) {
      const key = this.key(input);
      const pending = reader.resolutions.get(reader.key(input));
      if (!pending) continue;
      this.requestedOperations.set(key, input);
      const prior = this.resolutions.get(key);
      if (prior) {
        const [first, next] = await Promise.allSettled([prior, pending]);
        if (first.status !== 'fulfilled' || next.status !== 'fulfilled') continue;
        const firstCaptured = await first.value.ordinaryEvidence?.captured;
        const nextCaptured = await next.value.ordinaryEvidence?.captured;
        if (artifactValueDigest(first.value.bindings) !== artifactValueDigest(next.value.bindings)
          || first.value.ordinaryEvidence?.discovery !== next.value.ordinaryEvidence?.discovery
          || firstCaptured && nextCaptured && artifactValueDigest([...firstCaptured.observations]) !== artifactValueDigest([...nextCaptured.observations])) {
          throw new Error('operationPlanStale: ordinary host evidence changed between scopes.');
        }
        // Keep the first sample; if it came from a shallow placement read,
        // attach the now-complete evidence from the same ordinary phase.
        if (!firstCaptured && nextCaptured && first.value.ordinaryEvidence) {
          first.value.ordinaryEvidence.captured = Promise.resolve(nextCaptured);
        }
      } else {
        this.resolutions.set(key, pending);
        const exclusions = reader.exclusions.get(reader.key(input));
        if (exclusions) this.exclusions.set(key, exclusions);
      }
    }
  }

  /** Freeze one complete source descriptor after all eligible packages have been prepared. */
  async sealMarketplaceGenerations(targets: readonly DesiredTarget[]): Promise<void> {
    if (this.marketplaceCandidatesFrozen && targets.some((target) => !this.marketplaceTargets.has(target))) {
      throw new Error('operationPlanStale: the reviewed marketplace candidates changed.');
    }
    for (const target of targets) this.marketplaceTargets.add(target);
    targets = [...this.marketplaceTargets];
    // Other builds may have run a renderer since a sibling took its seal.
    const batch = this.context.nativeObservationBatch;
    if (batch) for (const target of targets) {
      const sealed = this.sealedEpochs.get(target);
      if (sealed?.batch === batch && sealed.epoch !== batch.writeEpoch) {
        await target.platformDeployment?.verify(batch);
        this.sealedEpochs.set(target, { batch, epoch: batch.writeEpoch });
      }
    }
    await sealPermissionBatches(targets, (target) => readContext(this.context, target.identity.cwd), this.adapterFor, this.offlinePermissionRemovals);
    const retained = new Map(targets.flatMap((target) => (target.platformDeployment?.plans ?? [])
      .filter((plan) => plan.evidence.retainPackage).map((plan) => [plan.binding.physicalKey, plan.expected.unmet] as const)));
    for (const target of targets) for (const deployment of [...target.platformDeployment?.deployments ?? []]) {
      const unmet = retained.get(deployment.plan.binding.physicalKey);
      if (!unmet || deployment.plan.evidence.retainPackage) continue;
      const next = this.adapterFor(deployment.plan.binding.platform).lifecycle.prepare({ ...deployment.plan,
        observation: deployment.driverState.before, expected: { ...deployment.plan.expected,
          unmet: [...deployment.plan.expected.unmet, ...unmet] }, evidence: { ...deployment.plan.evidence, retainPackage: true } });
      if (next.status !== 'ready') throw new Error('sharedPackageRetentionUnconfirmed');
      const prepared = target.platformDeployment!;
      prepared.deployments.splice(prepared.deployments.indexOf(deployment), 1, next.prepared);
      prepared.plans.splice(prepared.plans.findIndex((plan) => plan.binding.id === deployment.plan.binding.id), 1, next.prepared.plan);
    }
    const groups = new Map<string, Array<{ target: DesiredTarget; deployment: PreparedDeployment<PlatformDriverState> }>>();
    for (const target of targets) for (const deployment of target.platformDeployment?.deployments ?? []) {
      const root = deployment.plan.evidence.layout.marketplaceRoot;
      if (!root || deployment.plan.evidence.retainPackage || !deployment.plan.projections.some((projection) => projection.bundle)) continue;
      const values = groups.get(root) ?? []; values.push({ target, deployment }); groups.set(root, values);
    }
    for (const [root, entries] of groups) {
      const first = entries[0]!;
      const binding = first.deployment.plan.binding;
      if (binding.platform !== 'codex' && binding.platform !== 'claude' && binding.platform !== 'copilot') throw new Error('platformMarketplaceRouteUnsupported');
      const marketplaceName = first.deployment.plan.evidence.layout.marketplaceName!;
      const previous = await readStrictNamespacedMarketplaceRoot({ rootDir: root, sourceId: binding.plugin.sourceId,
        sourceIdentity: binding.plugin.sourceIdentity, marketplaceName, platform: binding.platform });
      const candidates = [...new Map(entries.map(({ target }) => [target.plugin.manifest.name,
        { ...createMarketplaceManifestEntry(target.plugin), version: target.plugin.manifest.version }])).values()];
      const descriptor = projectPlatformMarketplace({ binding, marketplaceName, entries: candidates });
      const projected = JSON.parse(descriptor.bytes.toString('utf8')) as Record<string, unknown>;
      const previousEntries = previous?.manifest.plugins ?? [];
      if (!Array.isArray(previousEntries)) throw new Error('marketplaceRootInvalid: plugins must be an array.');
      const retained = previousEntries.filter((item: unknown) => {
        if (!item || typeof item !== 'object' || !('name' in item) || typeof item.name !== 'string'
          || !('source' in item) || item.source !== `./plugins/${item.name}`
          || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(item.name)) throw new Error('marketplaceRootInvalid: an existing entry has an unverified location.');
        return !candidates.some((candidate) => candidate.name === item.name);
      });
      if (!Array.isArray(projected.plugins)) throw new Error('platformMarketplaceProjectionInvalid');
      projected.plugins = [...retained, ...projected.plugins].sort((left, right) => String(left.name).localeCompare(String(right.name)));
      const contents = [{ relativePath: descriptor.relativePath, bytes: Buffer.from(`${JSON.stringify(projected, null, 2)}\n`) },
        { relativePath: 'config.json', bytes: Buffer.from(`${JSON.stringify({ schemaVersion: 2, sourceId: binding.plugin.sourceId,
          sourceIdentity: binding.plugin.sourceIdentity, marketplaceName, logicalIdentity: first.target.plugin.catalogLogicalIdentity }, null, 2)}\n`) }];
      const files = contents.map(({ relativePath, bytes }) => ({ relativePath, contentBase64: bytes.toString('base64'),
        contentDigest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}` }));
      const currentFingerprint = artifactValueDigest(await Promise.all(files.map((file) => pathEvidence(path.join(root, file.relativePath)))));
      const previousGeneration = this.marketplaces.get(root);
      const candidatesChanged = previousGeneration !== undefined
        && artifactValueDigest(previousGeneration.evidence.files) !== artifactValueDigest(files);
      if (previousGeneration && (previousGeneration.currentFingerprint !== currentFingerprint
        || candidatesChanged && (this.marketplaceCandidatesFrozen || previousGeneration.publication))) {
        throw new Error('operationPlanStale: the shared marketplace generation changed.');
      }
      // Scope plans can arrive separately during preparation. Complete the same
      // generation before Review; once frozen or published, its bytes cannot grow.
      const evidence = previousGeneration && !candidatesChanged ? previousGeneration.evidence
        : { files, fingerprint: artifactValueDigest({ currentFingerprint, files }) };
      this.marketplaces.set(root, previousGeneration && !candidatesChanged ? previousGeneration : { evidence, currentFingerprint });
      for (const { target, deployment } of entries) {
        const adapter = this.adapterFor(deployment.plan.binding.platform);
        const next = adapter.lifecycle.prepare({ ...deployment.plan, observation: deployment.driverState.before,
          evidence: { ...deployment.plan.evidence, marketplace: evidence } });
        if (next.status !== 'ready') throw new Error('operationPlanStale: the marketplace generation could not be sealed.');
        const prepared = target.platformDeployment!;
        prepared.deployments.splice(prepared.deployments.indexOf(deployment), 1, next.prepared);
        prepared.plans.splice(prepared.plans.findIndex((plan) => plan.binding.id === deployment.plan.binding.id), 1, next.prepared.plan);
      }
    }
  }
  private async verifyMarketplace(plan: FrozenDeploymentPlan): Promise<boolean> {
    if (!plan.evidence.layout.marketplaceRoot || !plan.evidence.marketplace) return true;
    const root = plan.evidence.layout.marketplaceRoot;
    const generation = this.marketplaces.get(root);
    return !!generation && artifactValueDigest(await Promise.all(generation.evidence.files.map((file) => pathEvidence(path.join(root, file.relativePath))))) === generation.currentFingerprint;
  }
  private async publishMarketplace(plan: FrozenDeploymentPlan): Promise<void> {
    const root = plan.evidence.layout.marketplaceRoot;
    if (!root) return;
    const generation = this.marketplaces.get(root);
    if (!generation || !plan.evidence.marketplace) throw new Error('marketplaceGenerationNotPrepared');
    if (this.reviewedMarketplaceMembers) {
      const member = this.reviewedMarketplaceMembers.get(`${plan.binding.platform}:${root}`)?.get(plan.binding.id);
      if (!member || member.length !== generation.evidence.files.length || !member.every((entry) => generation.evidence.files
        .some((file) => file.relativePath === entry.relativePath && file.contentDigest === entry.contentDigest))) {
        throw new Error('operationPlanStale: marketplace batch membership or descriptor changed.');
      }
    }
    if (!generation.publication) generation.publication = (async () => {
      if (!await this.verifyMarketplace(plan)) throw new Error('operationPlanStale: the marketplace source changed.');
      for (const file of generation.evidence.files) {
        await atomicReplaceSafeFile({ filePath: path.join(root, file.relativePath), allowedRoot: root,
          content: Buffer.from(file.contentBase64, 'base64').toString('utf8'), label: 'Native marketplace source' });
      }
      this.context.nativeObservationBatch?.invalidatePlatform(plan.binding.platform, 'inspect');
      generation.currentFingerprint = artifactValueDigest(await Promise.all(generation.evidence.files.map((file) => pathEvidence(path.join(root, file.relativePath)))));
    })();
    await generation.publication;
  }
  async buildTarget(input: TargetInput): Promise<DesiredTarget> {
    if (input.readOnlyInspectionPlan) return this.build(input);
    const key = this.key(input);
    let verifyInitial: (() => Promise<void>) | undefined;
    let prepared = this.targets.get(key);
    if (!prepared) {
      const baselineChecks: Array<(batch?: NativeObservationBatch) => Promise<void>> = [];
      const result = this.build(input, (check) => { verifyInitial = check; }, input.afterGroupRender ? baselineChecks : undefined);
      prepared = { result, baselineChecks };
      this.targets.set(key, prepared);
    }
    const rejected = (error: unknown): never => {
      this.rejectedTargets.add(key);
      throw error;
    };
    const target = await prepared.result.catch(rejected);
    const { baselineChecks } = prepared;
    const verify = async () => {
      const batch = this.rejectedTargets.has(key) ? undefined : input.observationBatch ?? this.context.nativeObservationBatch;
      const epoch = batch?.writeEpoch;
      if (target.platformDeployment?.combinedPostRenderSeal) {
        await Promise.resolve().then(() => this.context.debugLogger.log({
          type: 'native.seal.combined', level: 'debug', target: 'debugLog',
          data: { platform: input.platform, reason: 'exclusivePostRender' },
        })).catch(() => undefined);
      }
      for (const check of [...baselineChecks]) await check(batch);
      if (verifyInitial) await verifyInitial();
      else await target.platformDeployment?.verify(batch);
      baselineChecks.length = 0;
      if (batch && epoch !== undefined) this.sealedEpochs.set(target, { batch, epoch });
    };
    if (input.afterGroupRender) input.afterGroupRender(() => verify().catch(rejected));
    else await verify().catch(rejected);
    return target;
  }
  private prepareRawUnit(key: string, requestFor: () => Promise<RawPlatformUnit['request']>) {
    let result = this.rawUnits.get(key);
    if (!result) {
      result = requestFor().then(async (request) => ({ request, prepared: await preparePlatformComponents(request) }));
      this.rawUnits.set(key, result);
    }
    return result;
  }
  private async prepareCodexUserAgents(raw: RawPlatformUnit, resolved: readonly ResolvedTargetRequest[]): Promise<PreparedPlatformComponents> {
    const key = raw.unit.physicalKey;
    // The User supplement and Project-only in-memory view share one raw batch, independently of package finalization.
    const result = await this.prepareRawUnit(key + ':user-agents', async () => {
      const request = { ...raw.request, kinds: ['agent'] as const };
      const sibling = resolved.find((entry) => entry.request?.scope === 'user'
        && !['remove', 'cleanup'].includes(operation(entry.request))
        && entry.resolution?.bindings.some((binding) => binding.physicalKey === key));
      const binding = sibling?.resolution?.bindings.find((other) => other.physicalKey === key);
      const renderUnit = sibling?.resolution?.renderUnits.find((other) => binding?.renderUnitIds.includes(other.id)
        && other.output === 'supplement' && other.renderScope.kind === 'user');
      if (!binding || !renderUnit || !sibling?.request) return request;
      // The Project target can be built first, before a known User target starts preparing its supplement.
      const adapter = this.adapterFor('codex');
      const cwd = sibling.request.cwd;
      const capabilities = adapter.capabilities({ binding, renderUnit, profile: getQualifiedPlatformProfile('codex') });
      return { ...request, cwd, capabilities };
    });
    return result.prepared;
  }
  private async build(input: TargetInput, receiveInitialVerifier?: (check: () => Promise<void>) => void,
    baselineChecks?: Array<(batch?: NativeObservationBatch) => Promise<void>>): Promise<DesiredTarget> {
    const confirmedCatalogRetirement = this.retirementMode(input);
    const ctx = readContext(this.context, input.cwd, confirmedCatalogRetirement, grokUntrustedReadFlag(input));
    const resolution = await this.resolve(input);
    const captured = baselineChecks ? await resolution.ordinaryEvidence?.captured : undefined;
    const ordinaryCtx = captured ? ctx : this.readWindow(input, 'ordinary', ctx);
    const lockedBatch = () => !confirmedCatalogRetirement && !this.rejectedTargets.has(this.key(input))
      && this.context.nativeObservationBatch?.phase === 'locked-execution' ? this.context.nativeObservationBatch : undefined;
    // Resolve the execution window at each read, never retain a query session
    // across an observed host mutation.
    const executionRead = () => lockedBatch()?.readContextFor(input.platform, 'execution', { ...ctx, codexManager: this.context.codexManager }) ?? ctx;
    if (!resolution.bindings.length) throw Object.assign(
      new Error(`platformUnavailable: ${resolution.exclusions.map((item) => item.reasonCode).join(', ') || input.platform}`),
      { deploymentExclusions: this.exclusions.get(this.key(input)) ?? [] });
    const adapter = this.adapterFor(input.platform);
    // An activation-only Project action restores access to its existing User provider.
    const requireIndependentActivation = input.platform !== 'codex' || !isNativeActivationOnlyTarget(this.context, {
      pluginId: sourceIdentity(input).pluginId, platform: input.platform, scope: input.scope,
    });
    this.contexts.add(ctx);
    const observed = await Promise.all(resolution.bindings.map(async (binding) => ({ binding,
      observation: captured ? cloneObservation(captured.observations.get(binding.id)!) : await adapter.inspect(ordinaryCtx, binding),
      layout: await getDeploymentLayout(ctx, binding) })));
    const { ordinaryEvidence } = resolution;
    // A group freezes local input bytes at each target's usual point. Recheck the
    // host independently after its last opaque renderer, then check the full seal.
    const groupDiscovery = baselineChecks && ordinaryEvidence && operation(input) === 'ensure'
      ? captured?.discovery ?? await adapter.discover(ordinaryCtx) : undefined;
    const combinedPostRenderSeal = !!groupDiscovery && input.combinePostRenderSeal === true && lockedBatch() !== undefined;
    if (ordinaryEvidence && (ordinaryCtx.nativeQuerySession || !input.readOnlyInspectionPlan)) {
      // Keep the first observation used for placement, including for targets
      // built after the observation batch has already ended.
      for (const { binding, observation } of observed) {
        const digest = artifactValueDigest(observation);
        const previous = ordinaryEvidence.observations.get(binding.id);
        if (previous === undefined) ordinaryEvidence.observations.set(binding.id, digest);
        else if (!input.readOnlyInspectionPlan && previous !== digest) {
          throw new Error('operationPlanStale: deployment evidence changed after the ordinary observation.');
        }
      }
    }
    if (input.readOnlyInspectionPlan && !input.readOnlyShallowInspectionPlan) for (const entry of observed) {
      const unit = entry.layout.renderUnits.find((candidate) => candidate.output === 'supplement');
      if (!unit) continue;
      const staticResourceRoot = await resolveStaticPlatformResourceRoot(input.plugin.rootDir, input.platform);
      const expected = await normalizeStaticPluginComponents({ pluginRoot: input.plugin.rootDir, staticResourceRoot,
        manifest: input.plugin.manifest, platform: input.platform,
        capabilities: adapter.capabilities({ binding: entry.binding, renderUnit: unit,
          profile: getQualifiedPlatformProfile(input.platform) }), allowedOutputKinds: unit.kinds });
      const supplements = await inspectStaticSupplements(ctx, entry.binding, expected.components);
      entry.observation.components.push(...supplements.components);
    }
    const owned = observed.flatMap(({ binding, layout }) => [deploymentPackageComponent(binding, layout),
      ...(input.readOnlyInspectionPlan ? staticSupplementFiles(binding, layout, input.plugin.manifest) : [])]);
    const target: DesiredTarget = { plugin: input.plugin, identity: targetIdentity(input), ownedComponents: owned,
      platformObservations: observed.map(({ binding, observation }) => ({ binding, observation })),
      desiredOwnedComponents: owned, requiresNative: false, writeNativeRequired: false, artifacts: [],
      deploymentExclusions: this.exclusions.get(this.key(input)) ?? [] };
    if (input.readOnlyInspectionPlan) return target;
    const removing = operation(input) === 'remove' || operation(input) === 'cleanup';
    const preparedUnits = new Map<string, UnitPreparation>();
    if (!removing) {
      const resolved = await Promise.all([...this.resolutions].map(async ([key, promise]) => ({
        request: this.requestedOperations.get(key), resolution: await promise.catch(() => undefined),
      })));
      const allUnits = resolved.flatMap((entry) => entry.resolution?.renderUnits ?? []);
      const rawUnits = new Map<string, RawPlatformUnit>();
      const profile = getQualifiedPlatformProfile(input.platform);
      for (const unit of resolution.renderUnits) {
        const bindingEntry = observed.find(({ binding }) => binding.renderUnitIds.includes(unit.id));
        if (!bindingEntry) throw new Error('deploymentRenderUnitUnbound');
        const compatible = allUnits.filter((item) => item.physicalKey === unit.physicalKey);
        if (compatible.some((item) => artifactValueDigest({ scope: item.renderScope, kinds: item.kinds, output: item.output })
          !== artifactValueDigest({ scope: unit.renderScope, kinds: unit.kinds, output: unit.output }))) throw new Error('shared-projection-conflict');
        const commonUnit = { ...unit, consumers: [...new Map(compatible.flatMap((item) => item.consumers).map((consumer) => [consumer.id, consumer])).values()] };
        const codexUserRoles = input.platform === 'codex' && unit.output === 'supplement' && unit.renderScope.kind === 'user';
        const key = codexUserRoles ? bindingEntry.binding.physicalKey + ':user-agents' : unit.physicalKey;
        const raw = await this.prepareRawUnit(key, async () => {
          const capabilities = adapter.capabilities({ binding: bindingEntry.binding, renderUnit: commonUnit, profile });
          const config = await resolveArtifactRenderConfig({ ...sourceIdentity(input), logicalIdentity: input.plugin.catalogLogicalIdentity,
            pluginName: input.plugin.manifest.name, manifest: input.plugin.manifest, platform: input.platform,
            scope: unit.renderScope.kind, cwd: unit.renderScope.kind === 'project' ? unit.renderScope.projectRoot : input.cwd,
            env: this.context.env, referencePlugins: this.context.referencePlugins,
            catalogReadScope: this.context.catalogReadScope });
          const staticResourceRoot = await resolveStaticPlatformResourceRoot(input.plugin.rootDir, input.platform);
          const grokRoleUnit = input.platform === 'grok' && unit.output === 'supplement'
            ? bindingEntry.layout.renderUnits.find((candidate) => candidate.output === 'package'
              && artifactValueDigest(candidate.renderScope) === artifactValueDigest(unit.renderScope)) : undefined;
          return { plugin: input.plugin, platform: input.platform, staticResourceRoot,
            renderScope: unit.renderScope.kind, kinds: unit.kinds, capabilities, config, cwd: input.cwd,
            referencePlugins: this.context.referencePlugins, catalogReadScope: this.context.catalogReadScope,
            hasInstructionAgentRecipients: grokRoleUnit && rawUnits.get(grokRoleUnit.id)?.prepared.expected.components.some(({ kind }) => kind === 'agent'),
            commandEnv: this.context.env, signal: this.context.signal, scriptTimeoutMs: this.context.scriptTimeoutMs,
            preparedResults: this.context.preparedArtifactRenderResults,
            onScriptExecuted: () => {
              (input.observationBatch ?? this.context.nativeObservationBatch)?.invalidateAll();
              this.context.catalogReadScope?.invalidateBundleReads();
            } };
        });
        rawUnits.set(unit.id, { unit: commonUnit, ...raw });
      }
      for (const raw of rawUnits.values()) {
        const { unit, request: { config, capabilities } } = raw;
        let promise = this.units.get(unit.physicalKey);
        if (!promise) {
          promise = (async () => {
            const binding = observed.find((entry) => entry.binding.renderUnitIds.includes(unit.id))!.binding;
            const peers = binding.renderUnitIds.map((id) => rawUnits.get(id)!);
            const sharedCodexPackage = input.platform === 'codex' && unit.output === 'package' && unit.renderScope.kind === 'user';
            const extraAgents = sharedCodexPackage ? () => this.prepareCodexUserAgents(raw, resolved) : undefined;
            const finalized = await finalizePlatformSkillProducers({ plugin: input.plugin, plugins: this.context.referencePlugins,
              platform: input.platform, renderUnit: unit, prepared: raw.prepared, agentBinding: skillAgentBinding(raw, peers, extraAgents),
              skillWorkRoot: path.join(await this.root(), artifactValueDigest(unit.physicalKey).slice(7), 'skills'),
              cwd: input.cwd, env: this.context.env, signal: this.context.signal, scriptTimeoutMs: this.context.scriptTimeoutMs,
              commandRecord: input.commandRecord, onScriptExecuted: raw.request.onScriptExecuted });
            return { unit, prepared: finalized.prepared, finalized, evidenceInput: { renderUnit: unit, capabilities, config } };
          })();
          this.units.set(unit.physicalKey, promise);
        }
        preparedUnits.set(unit.id, await promise);
      }
    }
    const deployments: PreparedDeployment<PlatformDriverState>[] = [];
    const plans: FrozenDeploymentPlan[] = [];
    const blockedReceipts: DeploymentReceipt[] = [];
    const cleanupResults: CleanupResult[] = [];
    type BindingEvidenceCheck = (batch?: NativeObservationBatch, kind?: NativeObservationWindowKind) => Promise<true | DeploymentEvidenceChangeReason>;
    const checks = new Map<string, BindingEvidenceCheck>();
    const shadowedUsers = new Map<string, GrokShadowedUser>();
    let initialDiscoveryCheck: BindingEvidenceCheck | undefined;
    const emptyStates = new Map<string, PlatformEmptyState>();
    const gapStates = new Map<string, PlatformEmptyState>();
    const inputDigests = new Map<string, string>();
    const supplementInputDigests = new Map<string, string>();
    for (const entry of observed) {
      const units = entry.binding.renderUnitIds.flatMap((id) => preparedUnits.has(id) ? [preparedUnits.get(id)!] : []);
      const projections: ProjectionResult[] = [];
      const hostEntry = entry.binding.consumers[0]?.entry;
      const hostRoot = hostEntry && hostEntry.kind !== 'generic' ? hostEntry.configRoot : undefined;
      const grokPlannedProjectTrust = !removing && entry.binding.platform === 'grok' && entry.binding.scope.kind === 'project'
        && entry.observation.hostProjectTrust === 'required' && Boolean(hostRoot);
      const grokProjectBlocked = entry.binding.platform === 'grok' && entry.binding.scope.kind === 'project'
        && !grokPlannedProjectTrust
        && (entry.observation.grokScopeAuthorization !== 'granted' || !hostRoot
          || !await grokProjectPermissionsAuthorized(ctx, hostRoot, entry.binding.scope.projectRoot));
      for (const unit of units) {
        const sameScope = units.filter((candidate) => artifactValueDigest(candidate.unit.renderScope) === artifactValueDigest(unit.unit.renderScope));
        const components = mergeExpectedComponentSets(sameScope.map((candidate) => candidate.prepared.expected)).components;
        const resources = { resources: sameScope.flatMap((candidate) => candidate.prepared.resources.resources),
          bundleFiles: sameScope.flatMap((candidate) => candidate.prepared.resources.bundleFiles),
          files: sameScope.flatMap((candidate) => candidate.prepared.resources.files),
          commandResources: sameScope.flatMap((candidate) => candidate.prepared.resources.commandResources),
          digest: artifactValueDigest(sameScope.map((candidate) => candidate.prepared.resources.digest)) };
        const projection = await adapter.project({ ...ctx, stagingRoot: path.join(await this.root(), 'projection') }, {
          binding: entry.binding, renderUnit: unit.unit,
          capabilities: adapter.capabilities({ binding: entry.binding, renderUnit: unit.unit, profile: getQualifiedPlatformProfile(input.platform) }),
          components, resources, policy: unit.finalized.invocationPolicy.policy,
          ...(grokPlannedProjectTrust ? { grokPlannedProjectTrust: true } : {}),
          ...(grokProjectBlocked ? { grokScopeAuthorization: 'denied' as const } : {}) });
        for (const notice of unit.finalized.invocationPolicy.diagnostics) {
          projection.diagnostics.push({ ...notice, subject: { ...notice.subject, scope: entry.binding.scope.kind } });
        }
        projections.push(projection);
      }
      const hostPolicyPath = isPermissionHost(input.platform) && (input.platform !== 'antigravity' || entry.binding.route === 'antigravity-cli')
        ? await scopedPermissionPath(ctx, input.platform, entry.binding.scope, hostEntry && hostEntry.kind !== 'generic' ? hostEntry.configRoot : undefined)
        : undefined;
      const policyKey = hostPolicyPath || input.platform === 'codex' || input.platform === 'claude'
        ? await getInvocationPolicyPhysicalKey(ctx, entry.binding, entry.layout) : undefined;
      const expected = mergeExpectedComponentSets(units.map((unit) => unit.prepared.expected));
      const currentComponents = [deploymentPackageComponent(entry.binding, entry.layout),
        ...projections.flatMap((projection) => projection.supplements.map((contribution) => contributionComponent(entry.binding, contribution,
          policyKey && (contribution.mergeKey?.startsWith(`${input.platform}-permissions:`) || input.platform === 'codex' && contribution.destination.endsWith('.rules'))
            ? policyKey : entry.layout.renderUnits.find((unit) => unit.id === projection.renderUnitId)!.physicalKey)))];
      const historical = await ownedSupplements(entry.binding, entry.layout.supplementRoot,
        entry.layout.renderUnits.find((unit) => unit.output === 'supplement')?.physicalKey);
      const antigravityProject = isAntigravityProjectDirectory(entry.binding);
      const legacyPackage = entry.observation.antigravityLegacyProjectPackage?.state === 'owned'
        ? antigravityLegacyProjectComponent(entry.binding, entry.layout) : undefined;
      if (legacyPackage) historical.push(legacyPackage);
      if (entry.binding.platform === 'codex' && policyKey) historical.push(...await ownedSupplements(entry.binding, path.join(entry.layout.activationPath, 'rules'), policyKey));
      if (hostPolicyPath && policyKey && !grokProjectBlocked) {
        historical.push(permissionComponent(entry.binding, hostPolicyPath, policyKey));
      }
      if (entry.binding.platform === 'claude' && policyKey) {
        const destination = path.join(entry.layout.activationPath, entry.binding.scope.kind === 'project' ? 'settings.local.json' : 'settings.json');
        historical.push(contributionComponent(entry.binding, { id: 'policy:claude-permissions', componentIds: [], kind: 'config-entry',
          destination, contentDigest: '', stagingPath: '', mergeKey: `claude-permissions:${getDeploymentResourceKey(entry.binding.plugin)}` }, policyKey));
      }
      for (const slot of gapSupplementFiles(entry.binding, entry.layout, expected.unmet)) {
        if (!historical.some((component) => 'path' in component && component.path === slot.path)) historical.push(slot);
      }
      const components = [...currentComponents, ...historical.filter((component) => !currentComponents.some((current) =>
        'path' in current && 'path' in component && current.path === component.path
        || current.kind === 'shared-config' && component.kind === 'shared-config' && artifactValueDigest(current.locator) === artifactValueDigest(component.locator)))];
      const inspected = await inspectOwnedComponents({ components, executor: this.ownership });
      const managedCommandReview = await captureManagedCommandReviewEvidence({ binding: entry.binding,
        renderUnits: entry.layout.renderUnits, inactivePermissions: units.flatMap((unit) => unit.finalized.invocationPolicy.inactivePermissions), projections });
      const plannedUser = !confirmedCatalogRetirement && entry.binding.scope.kind === 'project'
        && ['codex', 'copilot'].includes(entry.binding.platform)
        ? [...this.requestedOperations.values()].find((request) => request.scope === 'user'
            && request.platform === input.platform && sourceIdentity(request).sourceIdentity === entry.binding.plugin.sourceIdentity
            && sourceIdentity(request).pluginId === entry.binding.plugin.pluginId)
        : undefined;
      const readCopilotUserActivationEntry = async (): Promise<unknown> => {
        const hostEntry = entry.binding.consumers.find((consumer) => consumer.entry?.kind === 'cli')?.entry;
        if (hostEntry?.kind !== 'cli') return 'unavailable';
        const settings = await jsonObject(path.join(hostEntry.configRoot, 'settings.json'));
        const enabled = settings.enabledPlugins;
        if (enabled === undefined) return null;
        if (!enabled || typeof enabled !== 'object' || Array.isArray(enabled)) return 'unknown';
        const id = entry.layout.nativeIdentity.registrationId!;
        return Object.hasOwn(enabled, id) ? (enabled as Record<string, unknown>)[id] : null;
      };
      let expectedUserActivationEntry: { value: unknown } | undefined;
      const currentMutable = async (observationCtx = ctx, captured?: DeploymentObservation) => {
        const observation = captured ?? await adapter.inspect(observationCtx, entry.binding);
        return { observation, references: await sharedReferences(this.context, entry.binding, observation, entry.layout),
          paths: await Promise.all(components.map(async (component) => {
            if ('path' in component) return pathEvidence(component.path);
            const ownership = await inspectOwnedComponents({ components: [component], executor: this.ownership });
            if (component.kind === 'shared-config' && component.locator.kind === 'host-permissions') {
              const locator = component.locator;
              const plannedWrite = projections.some((projection) => projection.supplements.some((item) => item.destination === locator.settingsPath));
              const fingerprint = await hostPermissionFingerprint(ctx, locator, plannedWrite, { plannedGrant: grokPlannedProjectTrust });
              const last = this.permissionWrites.get(component.locator.settingsPath);
              return { ownership, fingerprint: last?.current === fingerprint ? last.previous : fingerprint };
            }
            return { ownership, contentDigest: await ownedContentDigest(component, ctx) };
          })) };
      };
      const shadowedUser = operation(input) === 'ensure' ? await grokUserBehindProject(ctx, entry.binding, entry.observation) : undefined;
      const fingerprintParts = async (discovery?: { value: unknown }, observationCtx = ctx) => ({
        confirmedCatalogRetirement: this.retirementMode(input),
        ...(shadowedUser && { grokUserContent: await grokUserContentDigest(shadowedUser) }),
        managedCommandReview,
        source: removing ? null : await pathEvidence(input.plugin.rootDir),
        discovery: discovery ? discovery.value : removing ? { consumers: entry.binding.consumers, executables: await Promise.all(entry.binding.consumers.map((consumer) =>
          consumer.entry?.kind === 'cli' ? pathEvidence(consumer.entry.executable) : null)) } : await adapter.discover(observationCtx),
        sharedReferenceView: this.context.sharedReferenceView,
        layout: await getDeploymentLayout(ctx, entry.binding),
        config: await Promise.all(units.map((unit) => resolveArtifactRenderConfig({ ...sourceIdentity(input), pluginName: input.plugin.manifest.name,
          logicalIdentity: input.plugin.catalogLogicalIdentity, manifest: input.plugin.manifest, platform: input.platform,
          scope: unit.unit.renderScope.kind, cwd: input.cwd, env: this.context.env, referencePlugins: this.context.referencePlugins,
          catalogReadScope: this.context.catalogReadScope }))),
        staging: await Promise.all(projections.map(async (projection) => ({
          bundle: projection.bundle ? await pathEvidence(projection.bundle.stagingRoot) : null,
          supplements: await Promise.all(projection.supplements.map((contribution) => pathEvidence(contribution.stagingPath))),
        }))),
      });
      // Discovery and inspection are independent reads for these routes. Settle
      // both before comparing or throwing, while preserving immutable priority.
      const parallelNativeReads = ['copilot-marketplace', 'pi-package'].includes(entry.binding.route);
      // Locked removal runs no renderer scripts between ordinary observation and baseline.
      // Reuse the locked ordinary observation as baseline; the immediate seal window and
      // execution pre-write check still independently observe the live host.
      const reuseOrdinaryForLockedRemoval = removing && !confirmedCatalogRetirement
        && lockedBatch() !== undefined && ordinaryCtx.nativeQuerySession !== undefined;
      const reuseOrdinary = Boolean(groupDiscovery || reuseOrdinaryForLockedRemoval);
      const baseline = reuseOrdinary ? ordinaryCtx : this.readWindow(input, 'baseline', ctx);
      const readParts = () => fingerprintParts(groupDiscovery && { value: groupDiscovery }, baseline);
      const readMutable = () => currentMutable(baseline, reuseOrdinary ? entry.observation : undefined);
      const initialReads = parallelNativeReads ? await Promise.allSettled([readParts(), readMutable()]) : null;
      if (initialReads?.[0].status === 'rejected') throw initialReads[0].reason;
      const initialParts = initialReads?.[0].status === 'fulfilled' ? initialReads[0].value : await readParts();
      if (shadowedUser && initialParts.grokUserContent) {
        shadowedUsers.set(entry.binding.id, { ...shadowedUser, contentDigest: initialParts.grokUserContent });
      }
      if (!removing && ordinaryEvidence && ordinaryEvidence.discovery !== artifactValueDigest(initialParts.discovery)) {
        throw new Error('operationPlanStale: client discovery changed after the ordinary observation.');
      }
      const initial = artifactValueDigest(initialParts);
      if (initialReads?.[1].status === 'rejected') throw initialReads[1].reason;
      let mutableBaseline = initialReads?.[1].status === 'fulfilled' ? initialReads[1].value : await readMutable();
      const ordinaryObservation = ordinaryEvidence?.observations.get(entry.binding.id);
      if (ordinaryObservation !== undefined && ordinaryObservation !== artifactValueDigest(mutableBaseline.observation)) {
        throw new Error('operationPlanStale: deployment evidence changed after the ordinary observation.');
      }
      if (groupDiscovery && baselineChecks && !combinedPostRenderSeal) baselineChecks.push(async (batch) => {
        const fresh = batch?.readContextFor(input.platform, 'baseline', ctx) ?? ctx;
        if (artifactValueDigest(await adapter.discover(fresh)) !== ordinaryEvidence!.discovery) {
          throw new Error('operationPlanStale: client discovery changed after the ordinary observation.');
        }
        if (artifactValueDigest(await adapter.inspect(fresh, entry.binding)) !== ordinaryObservation) {
          throw new Error('operationPlanStale: deployment evidence changed after the ordinary observation.');
        }
      });
      const preparationObservation = confirmedCatalogRetirement || entry.binding.route === 'antigravity-cli' || antigravityProject
        ? mutableBaseline.observation : entry.observation;
      const piInventoryKey = piProjectInventoryKey(entry.binding, entry.layout.activationPath);
      const trustKey = await hostProjectTrustKey(entry.binding);
      const codexRawTrustContinuityMatches = (before: DeploymentObservation, after: DeploymentObservation): boolean => {
        if (entry.binding.route !== 'codex-marketplace') return true;
        const previous = readHostProjectTrustEvidence(before);
        const current = readHostProjectTrustEvidence(after);
        if (!previous || !current) return true;
        if (previous.trustFilePath !== current.trustFilePath || previous.canonicalProjectRoot !== current.canonicalProjectRoot) return false;
        if (previous.rawTrustFileText === current.rawTrustFileText) return true;
        return this.codexConfigTransitionChainMatches(previous.trustFilePath, previous.rawTrustFileText, current.rawTrustFileText);
      };
      const matchesMutable = (current: Awaited<ReturnType<typeof currentMutable>>): boolean => {
        const currentDigest = artifactValueDigest(current);
        const baselineDigest = artifactValueDigest(mutableBaseline);
        if (currentDigest === baselineDigest) {
          return codexRawTrustContinuityMatches(mutableBaseline.observation, current.observation);
        }
        const allowTrustTransition = ['ensure', 'reinstall'].includes(operation(input));
        const trustWrite = allowTrustTransition && trustKey ? this.hostProjectTrustWrites.get(trustKey) : undefined;
        if (entry.binding.route === 'pi-package') {
          const key = piInventoryKey && allowTrustTransition ? piInventoryKey : undefined;
          const registered = key ? this.piProjectRegisteredRoots.get(key) : undefined;
          if (!registered && !trustWrite) return false;
          const before = mutableBaseline.observation;
          const after = current.observation;
          const observation = { ...before };
          if (trustWrite) {
            if (!piProjectTrustTransitionMatches(before, after, trustWrite)) return false;
            const { configurationEvidence } = after.prerequisites.agentConsumers;
            if (!configurationEvidence) return false;
            const consumers = before.prerequisites.agentConsumers;
            observation.hostProjectTrust = 'trusted';
            observation.prerequisites = { ...before.prerequisites, agentConsumers: {
              ...consumers, configurationEvidence, candidates: consumers.candidates.map((candidate) => ({
                ...candidate, configurationEvidence,
                trust: candidate.scope.kind === 'project' && candidate.trust === 'required' ? 'trusted' : candidate.trust,
              })),
            } };
          }
          // A confirmed grant also reveals local registrations already configured before the batch.
          if (!(piProjectEmptyDeliveryObserved(entry.binding, before) || recoverablePiProjectPackage(entry.binding, before))) return false;
          observation.registration = trustWrite && before.configuration?.activation === 'enabled' ? 'present' : 'absent';
          if (after.registration !== observation.registration || !piProjectListContainsOnly(after, registered, trustWrite ? before : undefined)) return false;
          observation.diagnostics = before.diagnostics.filter(({ code }) => code !== 'piProjectRegistrationNotVisible');
          return currentDigest === artifactValueDigest({ ...mutableBaseline, observation });
        }
        if (trustWrite && entry.binding.route === 'copilot-marketplace') {
          if (!hostProjectTrustTransitionMatches(mutableBaseline.observation, current.observation, trustWrite)) return false;
          const observation = { ...mutableBaseline.observation, hostProjectTrust: 'trusted' as const };
          return currentDigest === artifactValueDigest({ ...mutableBaseline, observation });
        }
        if (trustWrite && entry.binding.route === 'codex-marketplace') {
          if (!this.codexTrustTransitionMatches(mutableBaseline.observation, current.observation, trustWrite)) return false;
          const observation = { ...mutableBaseline.observation, hostProjectTrust: 'trusted' as const };
          return currentDigest === artifactValueDigest({ ...mutableBaseline, observation });
        }
        return false;
      };
      const matchesAfterGrokPublications = async (current: Awaited<ReturnType<typeof currentMutable>>): Promise<boolean> => {
        const { binding } = entry;
        const scopeRoot = binding.route === 'grok-cli' ? entry.layout.activationPath
          : binding.route === 'grok-directory' && binding.scope.kind === 'project' ? binding.scope.projectRoot : null;
        const publications = scopeRoot && operation(input) === 'ensure' ? [...this.grokPublications.values()].filter(
          (item) => item.scope === binding.scope.kind && item.scopeRoot === scopeRoot && item.owner.identity.pluginId !== binding.plugin.pluginId) : [];
        const retirements = binding.route === 'grok-directory' && ['ensure', 'reinstall'].includes(operation(input))
          ? [...this.grokProjectRetirements.values()].filter((item) => item.projectRoot === scopeRoot) : [];
        const removals = scopeRoot && ['remove', 'cleanup'].includes(operation(input))
          ? [...this.grokRemovals.values()].filter(
              (item) => item.scope === binding.scope.kind && item.scopeRoot === scopeRoot && item.pluginId !== binding.plugin.pluginId) : [];
        const projectTrustWrite = binding.route === 'grok-directory' && trustKey && ['ensure', 'reinstall'].includes(operation(input))
          ? this.hostProjectTrustWrites.get(trustKey) : undefined;
        const baselineDigest = artifactValueDigest(mutableBaseline);
        if (artifactValueDigest(current) === baselineDigest) return true;
        if (!scopeRoot || !publications.length && !retirements.length && !removals.length && !this.grokPermissionWrites.size && !projectTrustWrite) return false;
        const before = mutableBaseline.observation.prerequisites.nativeSources;
        const after = current.observation.prerequisites.nativeSources;
        const priorEvidence = before?.grokScopeEvidence;
        const scopeEvidence = after?.grokScopeEvidence;
        if (before?.observation !== 'complete' || after?.observation !== 'complete' || !scopeEvidence || !priorEvidence
          || scopeEvidence.scopeDigest !== priorEvidence.scopeDigest) return false;
        let trustGranted = false;
        if (projectTrustWrite && mutableBaseline.observation.hostProjectTrust === 'required'
          && current.observation.hostProjectTrust === 'trusted') {
          if (scopeEvidence.projectTrusted !== true
            || (priorEvidence.projectTrusted !== false && priorEvidence.projectTrusted !== true)
            || !hostProjectTrustTransitionMatches(mutableBaseline.observation, current.observation, projectTrustWrite)) {
            return false;
          }
          trustGranted = true;
        } else if (scopeEvidence.projectTrusted !== priorEvidence.projectTrusted) {
          return false;
        }
        let permissionChanged = false;
        if (scopeEvidence.permissionConfigs.length !== priorEvidence.permissionConfigs.length) return false;
        for (const [index, file] of scopeEvidence.permissionConfigs.entries()) {
          const prior = priorEvidence.permissionConfigs[index]!;
          if (prior.path !== file.path) return false;
          if (prior.digest === file.digest) continue;
          const write = this.grokPermissionWrites.get(file.path);
          if (!write || write.previous !== prior.digest || write.current !== file.digest) return false;
          permissionChanged = true;
        }
        if (!permissionChanged && scopeEvidence.permissionInventoryDigest !== priorEvidence.permissionInventoryDigest) return false;
        const paths = after.sources.map((source) => path.normalize(source.path));
        const priorPaths = before.sources.map((source) => path.normalize(source.path));
        if (new Set(paths).size !== paths.length || new Set(priorPaths).size !== priorPaths.length) return false;
        const sources = [...after.sources];
        const sourceDigests = [...scopeEvidence.sourceDigests];
        const addedSources = new Set<string>();
        const publishedRoots = new Set<string>();
        const orderChecks = [priorEvidence];
        const instructions = [...scopeEvidence.instructions];
        const retiredSources = new Set<string>();
        const retiredRules = new Set<string>();
        let adjusted = permissionChanged || trustGranted;
        for (const removal of removals) {
          ctx.signal?.throwIfAborted();
          if (removal.kind === 'package') {
            if (removal.packageName === entry.layout.nativeIdentity.packageId) return false;
            const priorIndex = priorPaths.indexOf(removal.installedRoot);
            if (priorIndex < 0) continue;
            if (priorEvidence.sourceDigests[priorIndex] !== removal.priorNativeDigest
              || paths.includes(removal.installedRoot)
              || await pathEvidence(removal.installedRoot) !== null) return false;
            retiredSources.add(removal.installedRoot);
            publishedRoots.add(removal.installedRoot);
            adjusted = true;
          } else {
            const priorRows = priorEvidence.instructions.filter((row) => row.rulePath === removal.rulePath);
            if (!priorRows.length) continue;
            if (priorRows.length !== 1
              || removal.priorInstructionDigest !== undefined && priorRows[0]!.digest !== removal.priorInstructionDigest
              || instructions.some((row) => row.rulePath === removal.rulePath)
              || await pathEvidence(removal.rulePath) !== null) return false;
            retiredRules.add(removal.rulePath);
            adjusted = true;
          }
        }
        for (const retirement of retirements) {
          const { name, projectPackage, projectDigest, userPackage, userDigest, userSource, userContentDigest, userPhysicalKey } = retirement;
          if (!priorPaths.includes(projectPackage)) continue;
          if (name === entry.layout.nativeIdentity.packageId || priorPaths.includes(userPackage) || paths.includes(projectPackage)
            || grokSourceDigest(before, projectPackage, name, 'project') !== projectDigest
            || grokSourceDigest(after, userPackage, name, 'user') !== userDigest
            || await pathEvidence(projectPackage) !== null) return false;
          await assertSafeFileMutationPath({ filePath: path.join(userPackage, '.grok-plugin', 'plugin.json'),
            allowedRoot: path.dirname(path.dirname(userPackage)), label: 'Grok installed package' });
          const [source, marker] = await Promise.all([readPlatformPackageContentDigest(userSource),
            readSkillOwnerMarker({ skillRoot: userSource, allowedRoot: path.dirname(userSource) })]);
          if (source !== userContentDigest || marker?.physicalKey !== userPhysicalKey || marker.nativeProjection?.preparation !== 'complete'
            || getPhysicalKey(marker.nativeProjection.physicalIdentity) !== userPhysicalKey
            || marker.nativeProjection.contentDigest !== source) return false;
          const copy = await inspectGrokInstalledCopy(userPackage, path.dirname(path.dirname(userPackage)), marker);
          if (copy.integrity !== 'intact' || copy.contentDigest !== source) return false;
          // The Project copy hid this exact User copy. Both may leave their
          // old positions, and the remaining sources and components keep theirs.
          retiredSources.add(projectPackage);
          addedSources.add(userPackage);
          publishedRoots.add(projectPackage);
          publishedRoots.add(userPackage);
          adjusted = true;
        }
        for (const { owner, scopeRoot: publishedRoot, installedRoot, nativeDigest, contentDigest, priorNativeDigest, orderAfter, shadowedUser } of publications) {
          ctx.signal?.throwIfAborted();
          if (owner.kind === 'owned-directory') {
            const root = installedRoot ?? owner.path;
            const index = paths.indexOf(root);
            if (scopeEvidence.sourceDigests[index] !== nativeDigest || after.sources[index]?.name === entry.layout.nativeIdentity.packageId) return false;
            const priorIndex = priorPaths.indexOf(root);
            const priorDigest = priorEvidence.sourceDigests[priorIndex];
            if (shadowedUser) {
              const hidden = shadowedUser.installedRoot;
              if (paths.includes(hidden) || await grokUserContentDigest(shadowedUser) !== shadowedUser.contentDigest) return false;
              if (priorIndex < 0) {
                if (grokSourceDigest(before, hidden, owner.identity.plugin, 'user') !== shadowedUser.nativeDigest) return false;
                retiredSources.add(hidden);
                publishedRoots.add(hidden);
              }
            }
            if (priorDigest !== nativeDigest) {
              if (priorDigest !== priorNativeDigest) return false;
              publishedRoots.add(root);
              if (orderAfter) orderChecks.push(orderAfter);
              // Restore the frozen source at its current position. Moving a
              // source or changing any other source still invalidates the plan.
              if (priorIndex < 0) addedSources.add(root);
              else {
                sources[index] = before.sources[priorIndex]!;
                sourceDigests[index] = priorDigest!;
              }
              adjusted = true;
            }
            const marker = await readSkillOwnerMarker({ skillRoot: owner.path, allowedRoot: owner.allowedRoot,
              expectedIdentity: owner.identity }).catch(() => null);
            const observedContent = marker?.nativeProjection?.contentDigest === contentDigest
              ? await readPlatformPackageContentDigest(owner.path).catch(() => undefined) : undefined;
            if (observedContent !== contentDigest) return false;
            if (installedRoot) {
              try {
                await assertSafeFileMutationPath({ filePath: path.join(installedRoot, '.grok-plugin', 'plugin.json'),
                  allowedRoot: publishedRoot, label: 'Grok installed package' });
                if (await readPlatformPackageContentDigest(installedRoot) !== contentDigest) return false;
              } catch { ctx.signal?.throwIfAborted(); return false; }
            }
          } else {
            const matches = instructions.filter((row) => row.rulePath === owner.path);
            if (matches.length !== 1 || matches[0]!.digest !== nativeDigest) return false;
            const index = instructions.indexOf(matches[0]!);
            const prior = priorEvidence.instructions.find((row) => row.rulePath === owner.path);
            if (prior?.digest !== nativeDigest) {
              if (prior?.digest !== priorNativeDigest) return false;
              instructions.splice(index, 1, ...(prior ? [prior] : []));
              adjusted = true;
            }
            // The written hash includes the exact owner header. Grok's size
            // and token count alone cannot detect a same-length external edit.
            try {
              await assertSafeFileMutationPath({ filePath: owner.path, allowedRoot: publishedRoot, label: 'Grok rule' });
              const bytes = await fs.readFile(owner.path);
              if (crypto.createHash('sha256').update(bytes).digest('hex') !== contentDigest) return false;
            } catch { ctx.signal?.throwIfAborted(); return false; }
          }
        }
        ctx.signal?.throwIfAborted();
        if (!adjusted) return artifactValueDigest(current) === baselineDigest;
        for (const sourceOrderAfter of [
          ...publications.flatMap((item) => item.sourceOrderAfter ? [item.sourceOrderAfter] : []),
          ...removals.flatMap((item) => item.kind === 'package' ? [item.sourceOrderAfter] : []),
        ]) {
          // Sources that remained visible since the Project publication or User removal keep their receipt order.
          if (artifactValueDigest(sourceOrderAfter.filter((root) => paths.includes(root)))
            !== artifactValueDigest(paths.filter((root) => sourceOrderAfter.includes(root)))) return false;
        }
        // The reviewed order anchors surviving rows. Each publication's receipt
        // also anchors its new rows against later cross-package moves.
        for (const previous of orderChecks) {
          if (!matchesGrokComponentOrder(previous.listOrder, scopeEvidence.listOrder, publishedRoots)
            || !matchesGrokComponentOrder(previous.hookOrder, scopeEvidence.hookOrder, publishedRoots)
            || !scopeEvidence.resourceOrder.every((order, index) => matchesGrokComponentOrder(previous.resourceOrder[index]!, order, publishedRoots))) return false;
        }
        const normalizedSources = { ...after, sources: sources.filter((_, index) => !addedSources.has(paths[index]!)),
          configurationEvidence: before.configurationEvidence, grokScopeEvidence: { ...scopeEvidence,
            projectTrusted: priorEvidence.projectTrusted,
            instructions, permissionConfigs: priorEvidence.permissionConfigs,
            permissionInventoryDigest: priorEvidence.permissionInventoryDigest, listOrder: priorEvidence.listOrder, hookOrder: priorEvidence.hookOrder,
            resourceOrder: priorEvidence.resourceOrder,
            sourceDigests: sourceDigests.filter((_, index) => !addedSources.has(paths[index]!)) } };
        const observation = {
          ...current.observation,
          ...(trustGranted ? {
            hostProjectTrust: mutableBaseline.observation.hostProjectTrust,
            grokScopeAuthorization: mutableBaseline.observation.grokScopeAuthorization,
          } : {}),
          prerequisites: { ...current.observation.prerequisites, nativeSources: normalizedSources },
        };
        const remainingBeforeSources = before.sources.filter((_, index) => !retiredSources.has(priorPaths[index]!));
        const normalizedBeforeOverlaps = retiredSources.size
          ? [...new Set(remainingBeforeSources.filter((source) => remainingBeforeSources.some((other) => other !== source && other.name === source.name))
              .map((source) => source.name))].sort()
          : before.overlaps;
        const normalizedBefore = { ...before, sources: remainingBeforeSources, overlaps: normalizedBeforeOverlaps,
          grokScopeEvidence: { ...priorEvidence,
            sourceDigests: priorEvidence.sourceDigests.filter((_, index) => !retiredSources.has(priorPaths[index]!)),
            instructions: retiredRules.size
              ? priorEvidence.instructions.filter((row) => row.rulePath === null || !retiredRules.has(row.rulePath))
              : priorEvidence.instructions } };
        const baselineDiagnostics = before.overlaps.length > 0 && normalizedBeforeOverlaps.length === 0
          ? mutableBaseline.observation.diagnostics.filter(({ code }) => code !== 'nativeCompatibilityOverlap')
          : mutableBaseline.observation.diagnostics;
        const baselineObservation = { ...mutableBaseline.observation, diagnostics: baselineDiagnostics,
          prerequisites: { ...mutableBaseline.observation.prerequisites, nativeSources: normalizedBefore } };
        return artifactValueDigest({ ...current, observation }) === artifactValueDigest({ ...mutableBaseline, observation: baselineObservation });
      };
      const check = async (discovery?: { value: unknown }, batch?: NativeObservationBatch, kind: NativeObservationWindowKind = 'seal'): ReturnType<BindingEvidenceCheck> => {
        const seal = batch && !confirmedCatalogRetirement ? batch.readContextFor(input.platform, kind, ctx) : ctx;
        const reads = parallelNativeReads ? await Promise.allSettled([fingerprintParts(discovery, seal), currentMutable(seal)]) : null;
        if (reads?.[0].status === 'rejected') throw reads[0].reason;
        const parts = reads?.[0].status === 'fulfilled' ? reads[0].value : await fingerprintParts(discovery, seal);
        if (artifactValueDigest(parts) !== initial) {
          return artifactValueDigest(parts.discovery) !== artifactValueDigest(initialParts.discovery)
            ? 'clientDiscoveryChanged' : 'deploymentInputsChanged';
        }
        if (reads?.[1].status === 'rejected') throw reads[1].reason;
        const current = reads?.[1].status === 'fulfilled' ? reads[1].value : await currentMutable(seal);
        // For the collapsed group, the final seal runs both original host
        // comparisons against the same fresh post-render observation. The
        // subsequent execution/write window remains independently observed.
        if (combinedPostRenderSeal && kind === 'seal' && ordinaryObservation !== artifactValueDigest(current.observation)) {
          return 'deploymentObservationChanged';
        }
        if (expectedUserActivationEntry !== undefined
          && artifactValueDigest(await readCopilotUserActivationEntry()) !== artifactValueDigest(expectedUserActivationEntry.value)) {
          return 'deploymentObservationChanged';
        }
        if (entry.binding.route === 'grok-cli' || entry.binding.route === 'grok-directory'
          ? await matchesAfterGrokPublications(current) : matchesMutable(current)) return true;
        if (current.references !== mutableBaseline.references) return 'deploymentReferencesChanged';
        if (artifactValueDigest(current.paths) !== artifactValueDigest(mutableBaseline.paths)) return 'deploymentPathsChanged';
        return 'deploymentObservationChanged';
      };
      checks.set(entry.binding.id, (batch, kind) => check(undefined, batch, kind));
      if (!this.context.nativeObservationBatch && !input.observationBatch && resolution.bindings.length === 1 && entry.binding.route === 'pi-package') {
        initialDiscoveryCheck = () => check({ value: initialParts.discovery });
      }
      this.mutableChecks.set(entry.binding.id, { physicalKey: entry.binding.physicalKey,
        marketplaceRoot: entry.layout.marketplaceRoot, sourceId: entry.binding.plugin.sourceId,
        sourceIdentity: entry.binding.plugin.sourceIdentity,
        assertStable: async () => {
          if (await checks.get(entry.binding.id)!(lockedBatch(), 'execution') !== true) throw new Error('operationPlanStale: deployment evidence changed before source registration.');
        },
        acceptMarketplaceRegistration: async () => {
          const current = await currentMutable(executionRead());
          if (artifactValueDigest(current) === artifactValueDigest(mutableBaseline)) {
            if (!codexRawTrustContinuityMatches(mutableBaseline.observation, current.observation)) {
              throw new Error('operationPlanStale: deployment evidence changed during source registration.');
            }
            mutableBaseline = current;
            return;
          }
          const trustWrite = entry.binding.route === 'codex-marketplace' && trustKey && ['ensure', 'reinstall'].includes(operation(input))
            ? this.hostProjectTrustWrites.get(trustKey) : undefined;
          const trustMatched = Boolean(trustWrite && this.codexTrustTransitionMatches(mutableBaseline.observation, current.observation, trustWrite));
          if (!trustMatched && !codexRawTrustContinuityMatches(mutableBaseline.observation, current.observation)) {
            throw new Error('operationPlanStale: deployment evidence changed during source registration.');
          }
          const normalizedCurrentObs = trustMatched
            ? { ...current.observation, hostProjectTrust: mutableBaseline.observation.hostProjectTrust }
            : current.observation;
          const withoutRegistration = { ...current, observation: { ...normalizedCurrentObs,
            registration: mutableBaseline.observation.registration } };
          const onlyRegistration = mutableBaseline.observation.registration === 'absent' && current.observation.registration === 'present'
            && artifactValueDigest(withoutRegistration) === artifactValueDigest(mutableBaseline);
          const onlyMarketplace = ['codex-marketplace', 'claude-marketplace'].includes(entry.binding.route)
            && current.observation.configuration?.marketplace === 'canonical'
            && mutableBaseline.observation.configuration?.marketplace === 'absent'
            && (current.observation.registration === mutableBaseline.observation.registration
              || mutableBaseline.observation.registration === 'absent' && current.observation.registration === 'present')
            && artifactValueDigest({ ...withoutRegistration, observation: { ...withoutRegistration.observation,
              configuration: { ...current.observation.configuration, marketplace: mutableBaseline.observation.configuration.marketplace },
            } }) === artifactValueDigest(mutableBaseline);
          if ((!onlyRegistration && !onlyMarketplace) || artifactValueDigest(await fingerprintParts(undefined, executionRead())) !== initial) {
            throw new Error('operationPlanStale: deployment evidence changed during source registration.');
          }
          // This is the one shared observation changed by our confirmed source
          // registration. The reviewed package, references and bytes stay frozen.
          mutableBaseline = current;
        },
        rebase: async (writtenFiles) => {
          const reads = parallelNativeReads
            ? await Promise.allSettled([fingerprintParts(undefined, executionRead()), currentMutable(executionRead())]) : null;
          if (reads?.[0].status === 'rejected') throw reads[0].reason;
          const current = reads?.[0].status === 'fulfilled' ? reads[0].value : await fingerprintParts(undefined, executionRead());
          if (artifactValueDigest(current) !== initial) {
            const changed = (Object.keys(initialParts) as Array<keyof typeof initialParts>)
              .filter((key) => artifactValueDigest(current[key]) !== artifactValueDigest(initialParts[key]));
            throw new Error(`operationPlanStale: immutable deployment input changed (${changed.join(', ')}).`);
          }
          if (reads?.[1].status === 'rejected') throw reads[1].reason;
          const mutable = reads?.[1].status === 'fulfilled' ? reads[1].value : await currentMutable(executionRead());
          mutableBaseline = mutable;
          if (expectedUserActivationEntry !== undefined) {
            expectedUserActivationEntry = { value: await readCopilotUserActivationEntry() };
          }
          // The same rebase already hashes the exact paths. Match the owner's
          // header and the desired bytes without opening each file again.
          const verifiedSupplementIds = writtenFiles?.size ? components.flatMap((component, index) => {
            if (component.kind !== 'owned-text-file') return [];
            const written = writtenFiles.get(component.path);
            const observed = mutable.paths[index];
            return written && observed && typeof observed === 'object' && 'digest' in observed && observed.digest === written.digest
              ? written.componentIds : [];
          }) : [];
          return { observation: mutable.observation, verifiedSupplementIds };
        } });
      const evidence: PreparationEvidence = { confirmedCatalogRetirement, fingerprint: initial, managedCommandReview, layout: entry.layout, renderUnits: entry.layout.renderUnits,
        ownership: await Promise.all(inspected.components.map(async ({ component, state }) => ({ component, state,
          contentDigest: state === 'present' ? await ownedContentDigest(component, ctx) : undefined,
          physicalKey: component.identity.physicalKey ?? entry.binding.physicalKey }))),
        sharedReferences: await sharedReferences(this.context, entry.binding, preparationObservation, entry.layout),
        nativeIdentity: preparationObservation.nativeIdentity ?? entry.layout.nativeIdentity,
        contentMatches: projections.some((projection) => projection.bundle !== null)
          && (!antigravityProject || preparationObservation.ownership === 'aw')
          && await readPlatformPackageContentDigest(entry.layout.packageRoot) === projections.find((projection) => projection.bundle !== null)?.bundle?.contentDigest };
      if (removing && isPermissionHost(entry.binding.platform) && (entry.binding.platform === 'opencode' || hostPolicyPath)) {
        const permission = historical.find((component) => component.kind === 'shared-config' && component.locator.kind === 'host-permissions');
        const settingsPath = permission?.kind === 'shared-config' && permission.locator.kind === 'host-permissions'
          ? permission.locator.settingsPath : undefined;
        const notice = await missingPermissionOwnershipWarning(ctx, entry.binding.plugin.pluginId, entry.binding.scope.kind, settingsPath ?? hostPolicyPath, entry.binding.platform, grokProjectBlocked);
        if (notice) evidence.permissionOwnershipWarning = notice;
      }
      if (!confirmedCatalogRetirement && entry.binding.platform === 'codex') {
        const hostEntry = entry.binding.consumers.find((consumer) => consumer.entry?.kind === 'cli'
          || removing && consumer.entry?.kind === 'directory')?.entry;
        if (!hostEntry || hostEntry.kind === 'generic') throw new Error('nativeActivationEvidenceUnknown');
        const config = await readCodexConfigFile(path.join(hostEntry.configRoot, 'config.toml'));
        evidence.userActivationEnabled = config.snapshot.plugins[entry.layout.nativeIdentity.registrationId!]?.enabled === true;
      }
      let initialUserActivationEntry: unknown = 'unavailable';
      if (!confirmedCatalogRetirement && entry.binding.platform === 'copilot') {
        const hostEntry = entry.binding.consumers.find((consumer) => consumer.entry?.kind === 'cli')?.entry;
        if (hostEntry?.kind === 'cli') {
          const settings = await jsonObject(path.join(hostEntry.configRoot, 'settings.json'));
          const enabled = settings.enabledPlugins;
          const id = entry.layout.nativeIdentity.registrationId!;
          initialUserActivationEntry = enabled === undefined ? null
            : enabled && typeof enabled === 'object' && !Array.isArray(enabled)
              ? (Object.hasOwn(enabled, id) ? (enabled as Record<string, unknown>)[id] : null)
              : 'unknown';
          evidence.userActivationEnabled = enabled === undefined ? false : enabled && typeof enabled === 'object' && !Array.isArray(enabled)
            ? (enabled as Record<string, unknown>)[id] === true : 'unknown';
        }
      }
      if (plannedUser) {
        evidence.userActivationEnabled = !['remove', 'cleanup'].includes(operation(plannedUser));
      }
      const priorPackage = inspected.components.find((slot) => 'path' in slot.component
        && slot.component.path === entry.layout.packageRoot && ['present', 'partial'].includes(slot.state))?.component;
      if (!removing && expected.unmet.length && priorPackage?.kind === 'owned-directory') {
        const complete = hasCompleteDeliveryDeclaration(expected);
        const old = await readSkillOwnerMarker({ skillRoot: priorPackage.path, allowedRoot: priorPackage.allowedRoot,
          expectedIdentity: priorPackage.identity }).catch(() => null);
        const next = new Set(projections.filter((item) => item.bundle).flatMap((item) => item.components.map(({ id }) => id)));
        const dropsPriorComponent = !old?.nativeProjection || old.nativeProjection.components.some(({ id }) => !next.has(id));
        const currentDigest = evidence.ownership.find((slot) => slot.component === priorPackage)?.contentDigest;
        // The marker identifies the directory. Only its recorded digest proves
        // that replacing or withdrawing the whole tree would discard exclusively AW bytes.
        const previousContentsVerified = !!old?.nativeProjection && old.nativeProjection.contentDigest === currentDigest;
        const hasNativeCopy = ['grok-cli', 'antigravity-cli'].includes(entry.binding.route) && preparationObservation.registration === 'present';
        const previousCopyUnconfirmed = hasNativeCopy && (!old?.nativeProjection
          || old.nativeProjection.contentDigest !== preparationObservation.nativePackageContentDigest);
        evidence.retainPackage = expected.unmet.some((gap) => !isDeliveryCapabilityGap(gap) && gap.reasonCode !== COMMAND_ROUTE_UNREACHABLE) || previousCopyUnconfirmed
          || !evidence.contentMatches && (!previousContentsVerified || dropsPriorComponent
            && (!complete || evidence.sharedReferences !== 'none' || preparationObservation.ownership !== 'aw'));
      }
      if (!removing) {
        const inputEvidence = await createPlatformInputEvidence({ plugin: input.plugin, commandRoutes: input.commandRecord?.routes, binding: entry.binding,
          units: units.map((unit) => unit.evidenceInput), catalogReadScope: this.context.catalogReadScope,
          referencePlugins: this.context.referencePlugins, cwd: input.cwd, env: this.context.env });
        const packageComponents = projections.find((projection) => projection.bundle)?.components;
        inputDigests.set(entry.binding.id, platformPackageInputDigest(inputEvidence, packageComponents));
        if (expected.unmet.every(isDeliveryCapabilityGap)) {
          const permissionNotices = platformPermissionNotices(projections.flatMap(({ diagnostics }) => diagnostics)
            .filter((notice) => !notice.subject?.pluginId || notice.subject.pluginId === entry.binding.plugin.pluginId));
          const noticeFields = permissionNotices.length ? { permissionNotices } : {};
          if (expected.unmet.length || expected.components.length && permissionNotices.length) gapStates.set(entry.binding.id, { ...inputEvidence,
            kind: 'aw-platform-empty-state', result: 'capability-gaps', gaps: expected.unmet,
            installedComponentIds: expected.components.map(({ id }) => id), ...noticeFields });
          if (expected.components.length === 0 && expected.unmet.length === 0) {
            emptyStates.set(entry.binding.id, { ...inputEvidence, kind: 'aw-platform-empty-state', result: 'intentional-empty', ...noticeFields });
          } else if (entry.layout.supplementRoot && (hasConfigDrivenRendering(input.plugin.manifest) || entry.binding.platform === 'codex'
            && projections.some(({ supplements }) => supplements.some(({ kind }) => kind === 'owned-file')))) {
            const supplement = inputEvidence.units.find((unit) => unit.output === 'supplement');
            if (supplement) {
              supplementInputDigests.set(entry.binding.id, supplement.inputDigest);
              if (input.plugin.manifest.artifacts && !expected.unmet.length && !projections.some((projection) => projection.bundle)) {
                emptyStates.set(entry.binding.id, { ...inputEvidence, kind: 'aw-platform-empty-state',
                  result: 'intentional-empty-package', installedComponentIds: expected.components.map(({ id }) => id).sort(), ...noticeFields });
              }
            }
          }
        }
      }
      const result = adapter.lifecycle.prepare({ operation: operation(input), binding: entry.binding, observation: preparationObservation,
        projections, expected, evidence });
      if (result.status === 'blocked') {
        plans.push({ operation: operation(input), binding: entry.binding, projections, expected, evidence, effects: [] });
        blockedReceipts.push({ bindingId: entry.binding.id, effects: [], after: preparationObservation,
          unmet: expected.unmet.map((gap) => ({ ...gap, productIds: entry.binding.consumers.map((consumer) => consumer.id) })),
          reload: 'none', diagnostics: result.diagnostics });
      } else {
        deployments.push(result.prepared);
        plans.push(result.prepared.plan);
        const writesUserActivation = !confirmedCatalogRetirement && !plannedUser && entry.binding.scope.kind === 'project'
          && entry.binding.platform === 'copilot'
          && result.prepared.plan.effects.some((effect) => effect.kind === 'activate' || effect.kind === 'deactivate');
        if (writesUserActivation) expectedUserActivationEntry = { value: initialUserActivationEntry };
      }
    }
    target.ownedComponents = plans.flatMap((plan) => plan.evidence.ownership.map((item) => item.component));
    target.desiredOwnedComponents = target.ownedComponents;
    const verifyChecks = async (selected: Iterable<BindingEvidenceCheck>, batch?: NativeObservationBatch,
      kind: NativeObservationWindowKind = 'seal'): Promise<void> => {
      for (const check of selected) if (await check(batch, kind) !== true) throw new Error('operationPlanStale: deployment evidence changed.');
      for (const plan of plans) if (!await this.verifyMarketplace(plan)) throw new Error('operationPlanStale: marketplace evidence changed.');
    };
    const lockedNoEffects = () => this.context.nativeObservationBatch?.phase === 'locked-execution'
      && deployments.length > 0 && !blockedReceipts.length && deployments.every(({ plan }) => plan.operation === 'ensure' && !plan.effects.length);
    type ExecutionVerification = { batch: NativeObservationBatch; epoch: number; session: ReadContext['nativeQuerySession'] };
    let executionVerification: ExecutionVerification | undefined;
    let noWriteSettlement: ExecutionVerification | undefined;
    const currentVerification = (proof?: ExecutionVerification): boolean => !!proof && proof.batch === lockedBatch()
      && proof.epoch === proof.batch.writeEpoch && proof.session === executionRead().nativeQuerySession;
    const verify = async (batch?: NativeObservationBatch): Promise<void> => {
      executionVerification = undefined;
      const locked = batch ?? lockedBatch();
      const writesOutsideDriver = target.operationActions?.some((action) =>
        action.kind === 'syncManagedCommandPackage' && !action.keepRevision || action.kind === 'removeManagedCommandPackage');
      if (!batch && locked && writesOutsideDriver) {
        // Keep the independent F1 gate before every possible package write.
        locked.refreshExecutionInspection(input.platform);
        locked.markExecutionInspectionDirty(input.platform);
      }
      const kind = !batch && locked ? 'execution' : 'seal';
      const proof = kind === 'execution' && locked ? {
        batch: locked, epoch: locked.writeEpoch, session: executionRead().nativeQuerySession,
      } : undefined;
      await verifyChecks(checks.values(), locked, kind);
      if (currentVerification(proof)) executionVerification = proof;
    };
    const canSettleWithoutWrites = async (managedCommandsApplied = false): Promise<boolean> => {
      if (!lockedNoEffects() || !target.operationActions || target.operationActions.some((action) =>
        !managedCommandsApplied || action.kind !== 'syncManagedCommandPackage')) return false;
      for (const { plan, driverState } of deployments) {
        const { binding, evidence } = plan;
        const before = driverState.before;
        if (evidence.retainPackage || evidence.permissionOwnershipWarning || driverState.retainedPaths.length
          || before.ownership === 'unknown' || before.ownership === 'foreign'
          || plan.expected.components.some((component) => !before.components.some(({ id, presence, reasonCodes }) =>
            id === component.id && presence === 'present' && !reasonCodes.length))
          || before.diagnostics.length || plan.projections.some(({ diagnostics }) => diagnostics.length)
          || !plan.expected.unmet.every(isDeliveryCapabilityGap)
          || evidence.ownership.some(({ state }) => !['absent', 'present'].includes(state))) return false;
        const empty = gapStates.get(binding.id) ?? emptyStates.get(binding.id);
        if (empty && !await matchesPlatformEmptyState({ state: empty, env: this.context.env })) return false;
        if (!plan.expected.components.length && (!empty || before.package !== 'absent'
          || !['absent', 'not-applicable'].includes(before.registration)
          || evidence.ownership.some(({ state }) => state !== 'absent'))) return false;
        const supplementDigest = supplementInputDigests.get(binding.id);
        if (supplementDigest) {
          const supplement = await inspectPlatformSupplementState(ctx, binding, supplementDigest);
          const files = componentSupplementFiles(plan);
          if (!supplement?.inputMatches || supplement.components.length !== files.length
            || files.some((file) => !supplement.components.some(({ id, presence, reasonCodes }) =>
              id === file.id && presence === 'present' && !reasonCodes.length))) return false;
        }
        const bundle = driverState.bundle;
        if (bundle) {
          const owner = driverState.packageComponent;
          if (!evidence.contentMatches || owner?.kind !== 'owned-directory'
            || !packageDeliveryConfirmed(binding, before, bundle.contentDigest, requireIndependentActivation)) return false;
          const marker = await readSkillOwnerMarker({ skillRoot: owner.path, allowedRoot: owner.allowedRoot, expectedIdentity: owner.identity });
          const projection = marker?.nativeProjection;
          if (!projection || input.sourceContentDigest && projection.sourceContentDigest !== input.sourceContentDigest
            || projection.inputDigest !== inputDigests.get(binding.id) || projection.contentDigest !== bundle.contentDigest
            || projection.preparation !== 'complete' || projection.piExtensionDigest !== bundle.piExtensionDigest
            || artifactValueDigest(projection.components) !== artifactValueDigest(plan.projections.filter((item) => item.bundle).flatMap((item) => item.components))
            || artifactValueDigest(projection.physicalIdentity) !== artifactValueDigest((await getDeploymentLayout(ctx, binding)).physicalIdentity)) return false;
        }
      }
      return true;
    };
    const canVerifyAtExecution = (): boolean => {
      const prepared = deployments[0];
      if (!prepared || deployments.length !== 1 || plans.length !== 1 || plans[0] !== prepared.plan || blockedReceipts.length
        || target.operationActions === undefined || target.operationActions.some((action) =>
          action.kind === 'syncManagedCommandPackage' || action.kind === 'removeManagedCommandPackage')) return false;
      const { plan, driverState } = prepared;
      // Codex's lifecycle returns per-effect diagnostics from its own fresh
      // evidence check. With no preceding package action, this is
      // the first writer and the only execution preflight it needs.
      if (lockedBatch() && plan.binding.platform === 'codex' && plan.effects.length
        && (plan.operation === 'ensure' || plan.operation === 'reinstall')) return true;
      if (plan.operation === 'remove' || plan.operation === 'cleanup') {
        return plan.binding.platform === target.identity.platform;
      }
      const hiddenEmptyPiProject = piProjectRegistrationHidden(plan.binding, driverState.before)
        && driverState.before.package === 'absent' && driverState.before.ownership === 'absent'
        && plan.evidence.sharedReferences === 'none' && plan.evidence.ownership.every((item) => item.state === 'absent')
        && plan.effects.every((effect) => ['trust-project', 'publish-package', 'register'].includes(effect.kind));
      const checkedBatch = this.context.batchInstallPlatform === plan.binding.platform && plan.binding.platform !== 'codex';
      return plan.operation === 'ensure' && (!lockedBatch() || plan.effects.length > 0) && (checkedBatch || ['copilot-marketplace', 'pi-package'].includes(plan.binding.route))
        && plan.binding.platform === target.identity.platform && plan.expected.components.length > 0 && plan.expected.unmet.every(isDeliveryCapabilityGap)
        && driverState.before.package !== 'unknown' && (driverState.before.registration !== 'unknown' || hiddenEmptyPiProject
          || recoverablePiProjectPackage(plan.binding, driverState.before))
        && ['absent', 'aw', 'shared'].includes(driverState.before.ownership)
        && plan.effects.every((effect) => ['trust-project', 'publish-package', 'register', 'refresh', 'activate'].includes(effect.kind));
    };
    let privateStaging: string | undefined;
    let stagedPackage: string | undefined;
    const packagePlan = plans.length === 1 ? plans[0] : undefined;
    const bundle = packagePlan?.projections.find((projection) => projection.bundle)?.bundle;
    // Registration mutates a shared client. Copy independent bytes outside its
    // namespace first; publication still checks the original frozen live plan.
    const privatePackage = packagePlan && bundle && packagePlan.operation === 'ensure'
      && ['pi-package', 'claude-marketplace'].includes(packagePlan.binding.route)
      && packagePlan.effects.some((effect) => effect.kind === 'publish-package') ? {
        prepare: async () => {
          privateStaging = await createOrdinaryTempDir(await this.root(), 'private-package-');
          stagedPackage = path.join(privateStaging, input.plugin.manifest.name);
          await fs.copy(bundle.stagingRoot, stagedPackage, { dereference: false, filter: copyFilterExcludingOsMetadata });
        },
        dispose: async () => {
          if (privateStaging) await fs.remove(privateStaging);
          privateStaging = undefined;
          stagedPackage = undefined;
        },
      } : undefined;
    target.platformDeployment = { deployments, plans, blockedReceipts, cleanupResults, privatePackage, combinedPostRenderSeal,
      canVerifyAtExecution, canSettleWithoutWrites,
      hasCurrentNoWriteSettlement: () => currentVerification(noWriteSettlement),
      verify,
      postcheck: async (receipts, options) => {
        let incomplete = false;
        for (const { plan } of deployments) {
          if (!['ensure', 'reinstall'].includes(plan.operation) || !plan.expected.components.length) continue;
          const receipt = receipts.find((entry) => entry.bindingId === plan.binding.id);
          if (!receipt || options?.deliveredSkillsOnly && plan.evidence.retainPackage) continue;
          const after = options?.refresh ? await adapter.inspect(executionRead(), plan.binding) : receipt.after;
          const supplementFiles = componentSupplementFiles(plan);
          const supplementIds = new Set(supplementFiles.flatMap((contribution) => contribution.componentIds));
          if (!options?.deliveredSkillsOnly) {
            const supplements = await inspectStaticSupplements(ctx, plan.binding,
              plan.expected.components.filter((component) => supplementIds.has(component.id)));
            after.components = [...after.components.filter((component) => !supplementIds.has(component.id)), ...supplements.components];
          }
          if (options?.refresh) {
            receipt.after = after;
            receipt.diagnostics.push(...after.diagnostics);
          }
          const packageIds = new Set(plan.projections.filter((projection) => projection.bundle)
            .flatMap((projection) => projection.components.map((component) => component.id)));
          const bundle = plan.projections.find((projection) => projection.bundle)?.bundle;
          const migration = options?.codexActivationMigration;
          // An explicit Project entry and effective delivery prepare the move.
          // The reviewed User cleanup verifies independence after deactivation.
          const stagedCodexActivation = migration?.kind === 'prepare-project' && migration.bindingId === plan.binding.id
            && after.configuration?.activation === 'enabled';
          const checkIndependentActivation = requireIndependentActivation && !stagedCodexActivation;
          const requiredActivation = requiredDeploymentActivation(plan.binding, after, checkIndependentActivation);
          if (!options?.deliveredSkillsOnly && !checkIndependentActivation && requiredActivation === 'enabled') {
            receipt.diagnostics = receipt.diagnostics.filter((entry) => entry.code !== 'codexProjectActivationUnconfirmed');
          }
          const nativeContentIncomplete = bundle && nativeCopyIncomplete(plan.binding, after, bundle.contentDigest);
          // Partial execution already verified the frozen plan and recorded each package publication.
          const publication = options?.deliveredSkillsOnly && plan.effects.find((effect) => effect.kind === 'publish-package');
          const packageIncomplete = bundle && (!packageDeliveryConfirmed(plan.binding, after, bundle.contentDigest, checkIndependentActivation)
            || (options?.deliveredSkillsOnly
              ? !plan.evidence.contentMatches && !receipt.effects.some((effect) => publication && effect.id === publication.id
                && effect.status === 'applied' && effect.mutation === 'confirmed')
              : await readPlatformPackageContentDigest(plan.evidence.layout.packageRoot) !== bundle.contentDigest));
          const delivered = new Set(after.components.filter((component) => component.presence === 'present' && !component.reasonCodes.length)
            .map((component) => component.id));
          const roleIds = plan.expected.components.filter((component) => component.kind === 'agent' && delivered.has(component.id)
            && packageIds.has(component.id) && !packageIncomplete && !plan.evidence.retainPackage).map(({ id }) => id);
          const roleDiagnostic = piAgentConsumerDiagnostic(plan.binding, after, roleIds);
          if (roleDiagnostic) receipt.diagnostics.push(roleDiagnostic);
          const gaps = plan.expected.components.filter((component) => packageIncomplete && packageIds.has(component.id) || !delivered.has(component.id));
          if (bundle && !packageIncomplete && !plan.evidence.retainPackage) {
            for (const unitId of plan.binding.renderUnitIds) {
              const unit = preparedUnits.get(unitId);
              if (!unit?.finalized.skills.length) continue;
              const capabilities = adapter.capabilities({ binding: plan.binding, renderUnit: unit.unit,
                profile: getQualifiedPlatformProfile(input.platform) });
              for (const skill of unit.finalized.skills) {
                if (!packageIds.has(skill.componentId) || !delivered.has(skill.componentId)) continue;
                const component = unit.prepared.expected.components.find((item) => item.id === skill.componentId)!;
                const requested = getComponentFeatureRequirements(component, { skillText: skill.tree.files['SKILL.md']!.toString('utf8') });
                const warning = skillInvocationWarning(component.name, requested,
                  { pluginId: plan.binding.plugin.pluginId, target: plan.binding.platform, scope: plan.binding.scope.kind },
                  capabilities, plan.binding.platform === 'antigravity' ? unit.unit.consumers.flatMap((reader) =>
                    reader.availability === 'available' && reader.product !== 'generic'
                      ? [{ product: reader.product, observed: after.skillInvocationPolicies?.find(({ componentId, productId }) =>
                        componentId === component.id && productId === reader.id)?.features }] : []) : []);
                if (warning) receipt.diagnostics.push(warning);
              }
            }
          }
          if (options?.deliveredSkillsOnly) continue;
          const inputDigest = supplementInputDigests.get(plan.binding.id);
          if (inputDigest && [...supplementIds].every((id) => delivered.has(id))
            && receipt.unmet.every(isDeliveryCapabilityGap) && !receipt.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
            try {
              await writePlatformSupplementState(ctx, plan.binding, inputDigest, supplementFiles.map((file) => ({
                id: file.id, fileName: path.basename(file.destination), contentDigest: file.contentDigest,
              })));
              const emptyPackage = emptyStates.get(plan.binding.id);
              if (!gaps.length && emptyPackage?.result === 'intentional-empty-package'
                && supplementIds.size === emptyPackage.installedComponentIds.length
                && emptyPackage.installedComponentIds.every((id) => supplementIds.has(id))
                && after.package === 'absent' && ['absent', 'not-applicable'].includes(after.registration)) {
                // The package absence and permission notices describe the same binding.
                await writePlatformEmptyState({ state: emptyPackage, env: this.context.env });
                continue;
              }
            } catch {
              ctx.signal?.throwIfAborted();
              receipt.diagnostics.push({ code: 'componentOutputUnconfirmed', severity: 'warning',
                message: 'The scope-local supplemental output could not be recorded. Run sync to restore the status evidence.',
                subject: { target: plan.binding.platform, pluginId: plan.binding.plugin.pluginId, scope: plan.binding.scope.kind } });
            }
          }
          if (!gaps.length) {
            const gapState = gapStates.get(plan.binding.id);
            if (gapState && !receipt.diagnostics.some((entry) => entry.severity === 'error')) {
              if (gapState.result === 'capability-gaps' && !gapState.gaps.length) {
                // A notice alone is optional status evidence. Failure to retain it does not undo verified delivery.
                await writePlatformEmptyState({ state: gapState, env: this.context.env }).catch(() => ctx.signal?.throwIfAborted());
              } else {
                await writePlatformEmptyState({ state: gapState, env: this.context.env });
              }
            }
            continue;
          }
          incomplete = true;
          const code = plan.binding.route === 'grok-directory' && requiredActivation === 'blocked' ? 'grokProjectAuthorizationDenied'
            : plan.binding.route === 'codex-marketplace' && checkIndependentActivation && after.scopeActivation === 'unknown'
              ? 'codexProjectActivationUnconfirmed'
              : nativeContentIncomplete ? 'nativeInstallContentPostcheckFailed' : 'deploymentPostcheckFailed';
          receipt.diagnostics.push({ code, severity: 'error',
            message: code === 'nativeInstallContentPostcheckFailed'
                ? 'The installed native copy does not confirm the frozen package bytes. Check status and sync the affected target.'
                : code === 'grokProjectAuthorizationDenied'
                  ? 'Grok denied authorization for the selected project. Review the project in Grok before syncing.'
                  : code === 'codexProjectActivationUnconfirmed'
                    ? 'Codex reports effective activation but does not distinguish this project from User inheritance.'
                    : 'The final observation does not confirm the requested deployment. Check status and sync the affected target.',
            subject: { target: plan.binding.platform, pluginId: plan.binding.plugin.pluginId, scope: plan.binding.scope.kind } });
          receipt.unmet.push(...gaps.map((component) => ({ id: `postcheck:${plan.binding.id}:${component.id}`,
            componentId: component.id, kind: component.kind, reasonCode: code, requiredFeatures: [],
            productIds: plan.binding.consumers.map((consumer) => consumer.id) })));
        }
        if (incomplete) throw new Error('deploymentPostcheckFailed: the final observation does not confirm the requested deployment.');
      },
      execute: async (options) => {
        noWriteSettlement = undefined;
        let verifiedPlan: FrozenDeploymentPlan | undefined;
        if (options?.verifyBeforeExecution) {
          if (!canVerifyAtExecution()) throw new Error('deploymentExecutionVerificationUnsupported');
          // Keep failures outside the lifecycle catch so the caller retains its
          // preflight error classification. Only this call can consume success.
          const removingPlan = deployments[0]!.plan.operation === 'remove' || deployments[0]!.plan.operation === 'cleanup';
          if (input.platform !== 'codex' || removingPlan) {
            const batch = lockedBatch();
            if (removingPlan) batch?.refreshExecutionInspection(input.platform);
            else batch?.refreshExecutionInspectionIfDirty(input.platform);
            batch?.markExecutionInspectionDirty(input.platform);
            await verifyChecks(checks.values(), batch, 'execution');
            verifiedPlan = deployments[0]!.plan;
          }
        }
        cleanupResults.length = 0;
        // executeRebuildOperation publishes the reviewed managed command
        // package before invoking this host driver. The outer keep shortcut
        // cannot accept those actions; only this host-only settlement can.
        const managedCommandsApplied = options?.managedCommandsApplied === true;
        if (await canSettleWithoutWrites(managedCommandsApplied)) {
          // Only a User command-package action may bridge these reads. It
          // changes AW_HOME, not the host. Project settlement still has to
          // confirm its own activation after a provider in User was updated.
          const commandOnly = input.scope === 'user' && managedCommandsApplied
            && target.operationActions?.some((action) => action.kind === 'syncManagedCommandPackage');
          if (!commandOnly || !currentVerification(executionVerification)) await verify();
          if (commandOnly) noWriteSettlement = executionVerification;
          return deployments.map(({ plan, driverState }) => ({
            bindingId: plan.binding.id, effects: [], after: cloneObservation(driverState.before),
            unmet: plan.expected.unmet.map((gap) => ({ ...gap, productIds: plan.binding.consumers.map(({ id }) => id) })),
            reload: 'none', diagnostics: [],
          }));
        }
        const receipts: DeploymentReceipt[] = [...blockedReceipts];
        for (const prepared of deployments) {
          const batch = prepared.plan.evidence.permissionBatch;
          let relatedProjectBatch: RelatedOpenCodeProjectBatch | undefined;
          if (batch && prepared.plan.binding.platform === 'opencode' && prepared.plan.binding.scope.kind === 'user') {
            const key = identityDigest({ owners: batch.owners, projects: batch.relatedProjects });
            relatedProjectBatch = this.openCodeProjectBatches.get(key) ?? { writes: new Map(), pending: new Map() };
            this.openCodeProjectBatches.set(key, relatedProjectBatch);
          }
          const supplementFiles = componentSupplementFiles(prepared.plan);
          const writtenFiles = new Map<string, { digest: string; componentIds: string[] }>();
          const appliedPermissionNotices: import('../platforms/contracts.js').Diagnostic[] = [];
          let receipt: DeploymentReceipt;
          const peers = prepared.plan.binding.route === 'codex-marketplace' ? [...this.mutableChecks.values()].filter((check) =>
            check.physicalKey !== prepared.plan.binding.physicalKey && check.marketplaceRoot === prepared.plan.evidence.layout.marketplaceRoot
            && check.sourceId === prepared.plan.binding.plugin.sourceId && check.sourceIdentity === prepared.plan.binding.plugin.sourceIdentity) : [];
          const onMutation = (scope: 'inspect' | 'all') => {
            this.context.nativeObservationBatch?.invalidatePlatform(input.platform, scope);
          };
          const piInventoryKey = piProjectInventoryKey(prepared.plan.binding, prepared.plan.evidence.layout.activationPath);
          const trustKey = await hostProjectTrustKey(prepared.plan.binding);
          const nativeServices = () => createNativeLifecycleServices(executionRead(), prepared.plan.evidence, peers.length ? async () => {
            for (const peer of peers) await peer.assertStable();
          } : undefined, () => onMutation('inspect'), (write) => {
            if (trustKey) this.recordHostProjectTrustWrite(trustKey, write);
          }, (write) => this.recordHostConfigWrite(write));
          const grokDisablePackage = prepared.plan.binding.route === 'grok-cli'
            && ['remove', 'cleanup'].includes(prepared.plan.operation)
            && prepared.plan.effects.some((effect) => effect.kind === 'deactivate')
            ? prepared.driverState.before.nativeIdentity?.packageId ?? prepared.driverState.identity?.packageId
            : undefined;
          const grokDisableConfigPath = grokDisablePackage
            ? path.join(await canonicalizePathThroughExistingAncestor(prepared.plan.evidence.layout.activationPath), 'config.toml')
            : undefined;
          const grokDisableConfigBefore = grokDisableConfigPath ? await readOptionalUtf8(grokDisableConfigPath) : undefined;
          let grokDisableConfigRecorded = false;
          const migration = options?.codexActivationMigration;
          const deactivatingForMigration = migration?.kind === 'deactivate-user' && migration.bindingId === prepared.plan.binding.id;
          try { receipt = await adapter.lifecycle.execute({ ...ctx, onMutation,
            onHostConfigWrite: (write) => this.recordHostConfigWrite(write),
            nativeEffects: this.nativeEffects,
            stopAfterFailedDeactivation: deactivatingForMigration,
            inspect: (binding) => adapter.inspect(executionRead(), binding), services: {
            trustProject: (binding) => nativeServices().trustProject(binding),
            setActivation: async (binding, identity, enabled) => {
              const outcome = await nativeServices().setActivation(binding, identity, enabled);
              if (enabled || !deactivatingForMigration) return outcome;
              try {
                if (await migration.verifyProjectActivation()) return outcome;
                throw Object.assign(new Error('The Codex Project activation could not be confirmed independently.'),
                  { code: 'codexProjectActivationUnconfirmed' });
              } catch (error) {
                if (outcome.changed) {
                  const configFile = path.join(prepared.plan.evidence.layout.activationPath, 'config.toml');
                  const id = identity.registrationId!;
                  const rollback = await applyConditionalCodexConfigTransactionFile(configFile, (snapshot) =>
                    snapshot.plugins[id]?.enabled === false ? { upsertPluginActivations: { [id]: true } } : null);
                  if (rollback.wrote) {
                    await this.recordHostConfigWrite({
                      platform: 'codex', filePath: configFile,
                      previousRawText: rollback.baselineContent, currentRawText: rollback.content,
                    });
                  }
                }
                throw Object.assign(error instanceof Error ? error : new Error(String(error)), { mutation: outcome.mutation });
              }
            },
            registerMarketplace: async (binding, identity) => {
              const outcome = await nativeServices().registerMarketplace(binding, identity);
              if (outcome.mutation === 'confirmed') {
                for (const peer of peers) await peer.acceptMarketplaceRegistration();
              }
              return outcome;
            },
            verifyEvidence: async (plan) => {
              const verified = verifiedPlan === plan;
              verifiedPlan = undefined;
              if (verified) return true;
              const batch = lockedBatch();
              batch?.refreshExecutionInspectionIfDirty(input.platform);
              batch?.markExecutionInspectionDirty(input.platform);
              const evidence = await checks.get(plan.binding.id)!(batch, 'execution');
              if (evidence !== true) return evidence;
              return await this.verifyMarketplace(plan) || 'marketplaceChanged';
            },
            publishPackage: async (_binding, bundle, _destination, component) => {
              if (!('path' in component) || component.path !== _destination) throw new Error('deploymentDestinationMismatch');
              await this.publishMarketplace(prepared.plan);
              let publication = this.published.get(prepared.plan.binding.physicalKey);
              if (!publication) {
                publication = publishDirectory(bundle.stagingRoot, component, {
                  sourceContentDigest: input.sourceContentDigest,
                  components: prepared.plan.projections.filter((projection) => projection.bundle !== null).flatMap((projection) => projection.components),
                  inputDigest: inputDigests.get(prepared.plan.binding.id)!, contentDigest: bundle.contentDigest,
                  ...(bundle.piExtensionDigest ? { piExtensionDigest: bundle.piExtensionDigest } : {}),
                  preparation: prepared.plan.expected.unmet.some((gap) => !isDeliveryCapabilityGap(gap)) ? 'partial' : 'complete',
                  physicalIdentity: (await getDeploymentLayout(ctx, prepared.plan.binding)).physicalIdentity,
                }, stagedPackage);
                this.published.set(prepared.plan.binding.physicalKey, publication);
              }
              return publication;
            },
            writeContribution: async (_binding, contribution, component) => {
              await requireWritable(component, this.ownership);
              if (component.kind === 'owned-directory') return publishDirectory(contribution.stagingPath, component);
              if (component.kind === 'owned-text-file') {
                const content = await fs.readFile(contribution.stagingPath, 'utf8');
                await writeOwnedTextFile({ ...component, content });
                if (supplementFiles.includes(contribution)) {
                  writtenFiles.set(component.path, { componentIds: contribution.componentIds,
                    digest: crypto.createHash('sha256').update(renderOwnedTextFile(content, component.identity)).digest('hex') });
                }
              } else if (component.kind === 'shared-config' && component.locator.kind === 'host-permissions') {
                const locator = component.locator;
                const grokTrustWrite = locator.platform === 'grok' && locator.projectRoot && trustKey
                  ? this.hostProjectTrustWrites.get(trustKey) : undefined;
                const grantedGrokTrust = grokTrustWrite?.platform === 'grok' && grokTrustWrite.decidedAtSeconds !== undefined
                  ? { canonicalProjectRoot: grokTrustWrite.canonicalProjectRoot, decidedAtSeconds: grokTrustWrite.decidedAtSeconds }
                  : undefined;
                const changed = await updateHostPermissions(ctx, locator, await jsonObject(contribution.stagingPath),
                  (previous, current, target = locator.settingsPath, host) => this.recordPermissionWrite(locator.platform, target, previous, current, locator.platform === 'grok' ? host : undefined), batch,
                  (notices) => appliedPermissionNotices.push(...notices), undefined, relatedProjectBatch, grantedGrokTrust);
                return { mutation: changed ? 'confirmed' : 'none', changed };
              } else if (component.kind === 'shared-config' && component.locator.kind === 'claude-permissions') {
                const content = await jsonObject(contribution.stagingPath);
                if (content.kind !== 'claude-permissions') throw new Error('platformContributionUnsupported');
                const added = await applyPlannedOperationAction({ kind: 'updateSharedConfig', pluginId: prepared.plan.binding.plugin.pluginId,
                  platform: 'claude', scope: prepared.plan.binding.scope.kind, owner: component.identity, locator: component.locator,
                  contentDigest: contribution.contentDigest, mutation: { kind: 'claude-permissions', permissions: content.permissions } });
                for (const projection of prepared.plan.projections) {
                  for (const notice of projection.diagnostics) {
                    const { permissionAction, permissionResource, path } = notice.detail ?? {};
                    if (notice.code === HOST_PERMISSION_ADDITIONAL_IMPACT && path === contribution.destination
                      && permissionAction && permissionResource
                      && added[permissionAction].some((rule) => publicHostPermissionResource(rule) === permissionResource)) {
                      appliedPermissionNotices.push(notice);
                    }
                  }
                }
              } else throw new Error('platformContributionUnsupported');
              return { mutation: 'confirmed', changed: true };
            },
            removeOwned: async (binding, component) => {
              if (isAntigravityProjectDirectory(binding) && component.kind === 'owned-directory'
                && component.path !== prepared.plan.evidence.layout.packageRoot && prepared.driverState.bundle) {
                const replacement = prepared.driverState.packageComponent;
                if (replacement?.kind !== 'owned-directory' || await requireWritable(replacement, this.ownership) !== 'present'
                  || await readPlatformPackageContentDigest(replacement.path) !== prepared.driverState.bundle.contentDigest) {
                  throw Object.assign(new Error('The Antigravity replacement package could not be verified.'), {
                    code: 'operationPlanStale', mutation: 'none',
                  });
                }
              }
              const locator = component.kind === 'shared-config' && component.locator.kind === 'host-permissions' ? component.locator : undefined;
              const restorations: import('../platforms/contracts.js').Diagnostic[] = [];
              let permissionFailure: unknown;
              const executor = locator && this.ownership ? { ...this.ownership, removeShared: async () => {
                try {
                  if (grokDisableConfigPath && grokDisablePackage && !grokDisableConfigRecorded
                    && locator.platform === 'grok' && locator.settingsPath === grokDisableConfigPath) {
                    const midText = await readOptionalUtf8(grokDisableConfigPath);
                    if (midText !== null && isGrokDisableConfigTransition(grokDisableConfigBefore ?? null, midText, grokDisablePackage)) {
                      await this.recordGrokConfigTextWrite(grokDisableConfigPath, grokDisableConfigBefore ?? null, midText);
                      grokDisableConfigRecorded = true;
                    }
                  }
                  await updateHostPermissions(ctx, locator, undefined, (previous, current, target = locator.settingsPath, host) => this.recordPermissionWrite(locator.platform, target, previous, current, locator.platform === 'grok' ? host : undefined), batch,
                    (notices) => {
                      for (const notice of notices) {
                        (notice.code === 'hostPermissionRestored' ? restorations : appliedPermissionNotices).push(notice);
                      }
                    }, undefined, relatedProjectBatch);
                } catch (error) {
                  permissionFailure = error;
                  throw error;
                }
              } } : this.ownership;
              const result = await cleanupOwnedComponents({ components: [component], executor });
              cleanupResults.push(result);
              if (result.failures.length || result.residual.length || result.quarantined.length) {
                if (permissionFailure) throw permissionFailure;
                throw Object.assign(new Error('deploymentCleanupIncomplete'), result.removed.length || result.quarantined.length
                  ? { mutation: 'confirmed' } : {});
              }
              return { mutation: result.removed.length ? 'confirmed' : 'none', changed: result.removed.length > 0, diagnostics: restorations };
            },
          } }, prepared); } catch (error) {
            onMutation('inspect');
            const diagnostic = { code: recoveryInterruptionCode(error) ?? 'platformExecutionFailed', severity: 'error' as const,
              message: error instanceof Error ? error.message : String(error),
              subject: { target: prepared.plan.binding.platform, pluginId: prepared.plan.binding.plugin.pluginId, scope: prepared.plan.binding.scope.kind } };
            receipt = { bindingId: prepared.plan.binding.id, effects: prepared.plan.effects.map((effect) => ({
              id: effect.id, status: 'unknown', mutation: 'possible', diagnostics: [diagnostic] })),
              after: await adapter.inspect(executionRead(), prepared.plan.binding).catch(() => prepared.driverState.before),
              unmet: prepared.plan.expected.unmet.map((gap) => ({ ...gap, productIds: prepared.plan.binding.consumers.map(({ id }) => id) })),
              reload: 'unknown', diagnostics: [diagnostic] };
          }
          receipt.diagnostics.push(...appliedPermissionNotices);
          receipts.push(receipt);
          if (receipt.diagnostics.some(({ code }) => code === 'processCleanupUnconfirmed')) return receipts;
          if ((prepared.plan.operation === 'remove' || prepared.plan.operation === 'cleanup'
            || prepared.plan.expected.components.length === 0 && prepared.plan.expected.unmet.length === 0)
            && prepared.plan.evidence.confirmedCatalogRetirement !== true
            && prepared.plan.evidence.sharedReferences !== 'none' && receipt.after.package === 'present') {
            receipt.diagnostics.push({ code: prepared.plan.evidence.sharedReferences === 'unknown' ? 'sharedReferenceUnknown' : 'sharedPackageRetained', severity: 'warning',
              message: prepared.plan.evidence.sharedReferences === 'unknown'
                ? 'The shared package was kept because references outside the observed scope could not be ruled out.'
                : 'The shared package was kept for another scope.',
              subject: { target: prepared.plan.binding.platform, pluginId: prepared.plan.binding.plugin.pluginId, scope: prepared.plan.binding.scope.kind } });
          }
          const publish = prepared.plan.effects.find((effect) => effect.kind === 'publish-package');
          const publication = receipt.effects.find((result) => result.id === publish?.id && result.status === 'applied');
          try {
            let copilotRebase: DeploymentObservation | undefined;
            if (receipt.effects.some((effect) => effect.mutation !== 'none')) {
              // Copilot's retained removal and marketplace-timeout recovery
              // compare two independent post-write observations.
              if (prepared.plan.binding.route === 'copilot-marketplace') {
                const batch = lockedBatch();
                batch?.refreshExecutionInspection(input.platform);
                batch?.markExecutionInspectionDirty(input.platform);
              }
              for (const [bindingId, check] of this.mutableChecks) if (check.physicalKey === prepared.plan.binding.physicalKey) {
                const { observation: fresh, verifiedSupplementIds } = await check.rebase(bindingId === receipt.bindingId ? writtenFiles : undefined);
                if (verifiedSupplementIds.length) {
                  receipt.after.components = [
                    ...receipt.after.components.filter(({ id }) => !verifiedSupplementIds.includes(id)),
                    ...verifiedSupplementIds.map((id) => ({ id, presence: 'present' as const, reasonCodes: [] })),
                  ];
                }
                if (bindingId === receipt.bindingId && prepared.plan.binding.route === 'copilot-marketplace') {
                  copilotRebase = fresh;
                }
              }
            }
            if (prepared.plan.operation === 'remove' && prepared.plan.evidence.sharedReferences !== 'none') {
              checkRetainedCopilotDeactivation(prepared, receipt, copilotRebase);
            } else if (prepared.plan.operation !== 'remove' && copilotRebase
              && receipt.effects.some((result) => result.status === 'applied' && result.mutation === 'confirmed')) {
              recheckCopilotMarketplaceTimeout(receipt, copilotRebase);
            }
          } catch (error) {
            receipt.diagnostics.push({ code: recoveryInterruptionCode(error) ?? 'operationPlanStale', severity: 'error', message: error instanceof Error ? error.message : String(error),
              subject: { target: prepared.plan.binding.platform, pluginId: prepared.plan.binding.plugin.pluginId, scope: prepared.plan.binding.scope.kind } });
            continue;
          }
          if (prepared.plan.evidence.retainPackage || receipt.diagnostics.some((diagnostic) => diagnostic.code === 'operationPlanStale')) continue;
          // A Grok rule can be independently written even when native package
          // registration needs explicit trust. Account for the confirmed rule
          // bytes before considering the next target, not for the blocked package.
          this.recordGrokWrites(prepared, receipt, publication?.mutation === 'confirmed', writtenFiles, shadowedUsers.get(prepared.plan.binding.id));
          if (grokDisableConfigPath && grokDisablePackage && !grokDisableConfigRecorded
            && !receipt.diagnostics.some((item) => item.severity === 'error')
            && !receipt.effects.some((effect) => effect.mutation === 'possible' || ['failed', 'unknown', 'blocked', 'skipped'].includes(effect.status))
            && prepared.plan.effects.some((effect) => effect.kind === 'deactivate'
              && receipt.effects.some((result) => result.id === effect.id && result.status === 'applied' && result.mutation === 'confirmed'))) {
            const afterText = await readOptionalUtf8(grokDisableConfigPath);
            if (afterText !== null && isGrokDisableConfigTransition(grokDisableConfigBefore ?? null, afterText, grokDisablePackage)) {
              await this.recordGrokConfigTextWrite(grokDisableConfigPath, grokDisableConfigBefore ?? null, afterText);
              grokDisableConfigRecorded = true;
            }
          }
          this.recordGrokRemovals(prepared, receipt);
          if (receipt.effects.some((effect) => ['failed', 'unknown', 'blocked', 'skipped'].includes(effect.status))) continue;
          if (piInventoryKey && (piProjectEmptyDeliveryObserved(prepared.plan.binding, prepared.driverState.before)
            || recoverablePiProjectPackage(prepared.plan.binding, prepared.driverState.before))
            && receipt.after.registration === 'present' && receipt.after.ownership === 'aw' && receipt.after.configuration?.activation === 'enabled'
            && prepared.plan.effects.some((effect) => effect.kind === 'register' && receipt.effects.some((result) =>
              result.id === effect.id && result.status === 'applied' && result.mutation === 'confirmed'))) {
            const registered = this.piProjectRegisteredRoots.get(piInventoryKey) ?? new Set<string>();
            registered.add(prepared.plan.evidence.layout.packageRoot);
            this.piProjectRegisteredRoots.set(piInventoryKey, registered);
          }
          try {
            const root = prepared.plan.evidence.layout.packageRoot;
            const mappings = prepared.plan.projections.filter((projection) => projection.bundle !== null).flatMap((projection) => projection.components);
            const bundle = prepared.plan.projections.find((projection) => projection.bundle)?.bundle;
            const packageOwner = prepared.plan.evidence.ownership.find((slot) => 'path' in slot.component && slot.component.path === root)?.component;
            if (bundle && packageOwner?.kind === 'owned-directory' && prepared.plan.evidence.contentMatches
              && !receipt.diagnostics.some((diagnostic) => diagnostic.severity === 'error')
              && packageDeliveryConfirmed(prepared.plan.binding, receipt.after, bundle.contentDigest, requireIndependentActivation)
              && await readPlatformPackageContentDigest(root) === bundle.contentDigest) {
              const marker = await readSkillOwnerMarker({ skillRoot: root, allowedRoot: packageOwner.allowedRoot, expectedIdentity: packageOwner.identity });
              const projection: NativeProjectionEvidence = { components: mappings, contentDigest: bundle.contentDigest,
                sourceContentDigest: input.sourceContentDigest,
                inputDigest: inputDigests.get(prepared.plan.binding.id)!, preparation: prepared.plan.expected.unmet.some((gap) => !isDeliveryCapabilityGap(gap)) ? 'partial' : 'complete',
                ...(bundle.piExtensionDigest && marker?.nativeProjection?.piExtensionDigest === bundle.piExtensionDigest
                  ? { piExtensionDigest: bundle.piExtensionDigest } : {}),
                physicalIdentity: (await getDeploymentLayout(ctx, prepared.plan.binding)).physicalIdentity };
              if (marker && (!marker.nativeProjection || artifactValueDigest(marker.nativeProjection) !== artifactValueDigest(projection))) {
                try {
                  await writeSkillOwnerMarker({ skillRoot: root, allowedRoot: packageOwner.allowedRoot, identity: packageOwner.identity, nativeProjection: projection });
                } finally { onMutation('inspect'); }
                for (const check of this.mutableChecks.values()) if (check.physicalKey === prepared.plan.binding.physicalKey) await check.rebase();
                receipt.after = await adapter.inspect(executionRead(), prepared.plan.binding);
              }
            }
            const emptyState = gapStates.get(prepared.plan.binding.id) ?? emptyStates.get(prepared.plan.binding.id);
            const removedByCommand = piProjectRemovalConfirmed(prepared.plan, receipt);
            const inactiveScope = removedByCommand || receipt.after.registration === 'absent'
              || receipt.after.package === 'absent' && receipt.after.registration === 'not-applicable'
              || receipt.after.scopeRegistration === 'absent'
              || prepared.plan.binding.scope.kind === 'project'
                && ['codex-marketplace', 'copilot-marketplace'].includes(prepared.plan.binding.route)
                && receipt.after.configuration?.activation === 'absent'
              || receipt.after.consumers.every((consumer) => ['disabled', 'not-applicable'].includes(consumer.activation));
            if (emptyState && !prepared.plan.expected.components.length && receipt.unmet.every(isDeliveryCapabilityGap)
              && !receipt.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
              const residual = await inspectOwnedComponents({ components: prepared.plan.evidence.ownership
                .filter((slot) => !('path' in slot.component) || slot.component.path !== root)
                .map((slot) => slot.component), executor: this.ownership });
              const hiddenEmptyPi = emptyState.result === 'capability-gaps' && piProjectEmptyDeliveryObserved(prepared.plan.binding, receipt.after);
              const clear = (receipt.after.registration !== 'unknown' || removedByCommand || hiddenEmptyPi)
                && (emptyState.result !== 'capability-gaps' || prepared.plan.binding.route !== 'pi-package' || receipt.after.configuration?.activation === 'absent')
                && receipt.after.package !== 'unknown' && !['foreign', 'unknown'].includes(receipt.after.ownership)
                && (inactiveScope || hiddenEmptyPi)
                && (emptyState.result === 'intentional-empty' || receipt.after.package === 'absent')
                && residual.components.every((slot) => slot.state === 'absent');
              if (clear) await writePlatformEmptyState({ state: emptyState, env: this.context.env });
              else if (emptyState.result === 'capability-gaps') receipt.diagnostics.push({ code: 'previousDeploymentRetained', severity: 'error',
                message: 'Previous output or registration could not be confirmed absent. Check the scoped deployment before retrying.',
                subject: { target: prepared.plan.binding.platform, pluginId: prepared.plan.binding.plugin.pluginId, scope: prepared.plan.binding.scope.kind },
                detail: { reasonCode: 'previousDeploymentRetained', path: root } });
            }
          } catch (error) {
            receipt.diagnostics.push({ code: 'platformProjectionEvidenceFailed', severity: 'error',
              message: error instanceof Error ? error.message : String(error),
              subject: { target: prepared.plan.binding.platform, pluginId: prepared.plan.binding.plugin.pluginId, scope: prepared.plan.binding.scope.kind } });
          }
        }
        return receipts;
      },
    };
    if (initialDiscoveryCheck) {
      const firstCheck = initialDiscoveryCheck;
      const canReuseDiscovery = () => this.targets.size === 1
        && deployments.length === 1 && plans.length === 1
        && plans[0] === deployments[0]!.plan && !blockedReceipts.length && plans[0]!.operation === 'ensure'
        && plans[0]!.expected.components.length > 0 && !plans[0]!.expected.unmet.length;
      receiveInitialVerifier?.(async () => {
        if (!canReuseDiscovery()) return verify();
        // Only this creator reuses the discovery captured after rendering.
        // Inspect still rereads all native facts and local copy/config evidence.
        await verifyChecks([firstCheck]);
        if (!canReuseDiscovery()) await verify();
      });
    }
    return target;
  }
}
