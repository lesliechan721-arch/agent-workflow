import crypto from 'node:crypto';
import { catalogGenerationErrorCode } from './catalog-generation-error.js';
import { CatalogPluginNotFoundError } from './multi-source-catalog.js';
import { resolveWorkContext } from '../intent/work-context.js';
import { observePreferences } from '../intent/deployment-preferences.js';
import { assertConfigLayerWritable, ConfigLayerError, resolveActiveConfigPlatforms } from './config-platforms.js';
import type { RecoveryPlan } from '../lifecycle/operation.js';
import { RecoveryInterruptedError, recoveryInterruptionCode } from '../recovery/interruption.js';
import type { RecoveryTarget } from '../recovery/receipt.js';
import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import { nativeDeploymentHasVerifiedComponentWrite } from '../commands/rebuild-platform-integration.js';
import { projectDeploymentNotices, projectLifecycleNode, projectLifecycleResults, projectRelatedProjectPermissionFailures } from '../commands/public-lifecycle-result.js';
import { reportPackageProgress } from '../output/model.js';
import { deriveConfirmation, recoveryHostPermissionEffects, reviewConfirmationMatches } from '../lifecycle/confirmation.js';
import type { Confirmation } from '../output/public-result.js';
import { deriveReceiptRecoveryFrontier } from '../lifecycle/recovery-advisor.js';
import { projectComponentDelivery } from '../output/component-delivery.js';
import { canonicalizeIdentityValue, selectPluginConfigLayer, type PlatformTarget } from '@lesliechan721/aw-plugin-core/manifest';
import { syncWriteCommand } from '../commands/write-commands.js';
import {
  CONFIG_MUTATION_RECEIPT_SCHEMA_VERSION,
  type CommandProducerResult,
  type ConfigApplyError,
  type ConfigApplyResult,
  type ConfigApplyTargetResult,
  type ConfigReceiptFieldEntry,
  type ConfigMutationCommand,
  type ConfigMutationReceiptBase,
  type ConfigSchemaEvidence,
  type PluginMeta,
  type RebuildReceiptOverallState,
  type ReceiptTargetIdentity,
  type Scope,
} from '../types.js';
import type { NativeCliRunner } from './native-cli.js';
import type {
  CatalogOperationContext,
  CatalogPreparationReadScope,
  ConfigCatalogSource,
} from './catalog-operation-context.js';
import {
  atomicRemoveConfigFile,
  inspectConfigReadTarget,
  assertPluginConfigMutationCandidate,
  assertSafePluginConfigSegment,
  coercePluginConfigUpdates,
  namespacedConfigContent,
  patchPluginConfigStore,
  PluginConfigSchemaResolutionError,
  readPluginConfigStore,
  readNamespacedPluginConfigStoreIdentity,
  resetPluginConfigStore,
  resolveConfigRead,
  resolveEffectivePluginConfig,
  resolvePluginConfigStorePath,
  resolvePluginConfigSchemaAccess,
  summarizeEffectivePluginConfig,
  withProposedPluginConfigStores,
  type PluginConfigStore,
  type PluginConfigValue,
} from './plugin-config.js';
import {
  analyzePluginConfigMutationImpact, discoverPluginConfigManagedCommandPackages,
  pluginSharedNativeConfigRenderUnits, projectConfigMutation, selectConfigMutationApply,
  type ConfigMutationApplySelection, type GenericConfigTarget, type ManagedCommandPackageDiscovery,
  type PluginConfigMutationImpact, type PluginConfigImpactMutation,
} from './plugin-config-impact.js';
import { collectPluginConfigReferenceEvidence, resolvePluginConfigReferencePlugins, resolvePluginConfigReferenceConsumers,
  formatPluginConfigReferenceBlocker, PluginConfigReferenceBlockedError, type PluginConfigReferenceEvidence } from './plugin-config-references.js';
import { resolvePluginMetaDependencyClosure } from './plugin-dependencies.js';
import { canRefreshPlatformScopedCommandConfig, publishPreparedManagedCommandPackage, verifyPreparedManagedCommandPackage } from './managed-command-materialization.js';
import { calculateManagedCommandResourceDigest } from './managed-command-closure.js';
import { captureManagedCommandPackageEvidence, ManagedCommandError, managedCommandDiagnostic, readManagedCommandPackageView } from './managed-command-store.js';
import { configPackageResult, inspectConfigCommandPackageReview, prepareConfigCommandPackages, prepareConfigSelectionPackages, proposeConfigMutationStore, verifyConfigSelectionPackages, commandOnlyCandidatesMatch, type LockedConfigCommandCandidates, type ConfigCommandApplyCandidate,
  type ConfigCommandPackageEvidence, type ConfigCommandPackageReview } from './plugin-config-command-apply.js';
import {
  LockedPreparedExecution,
  commitExpectedConfigStoreTransition,
  type ConfigStoreSnapshotState,
} from '../lifecycle/locked-preparation.js';
import {
  collectSensitivePluginConfigValues,
  redactPluginScriptOutput,
} from './plugin-scripts.js';
import { resolveAwHome, resolveCliPackageRoot } from './paths.js';
import { readSafeOperationError } from './safe-operation-diagnostic.js';
import {
  withAwHomeMutationLock,
  advanceAwHomeMutationEpoch,
  awHomeMutationEpoch,
  onAwHomeMutationRelease,
  type AwHomeMutationToken,
} from './aw-home-mutation-lock.js';
import fs from 'fs-extra';
import path from 'node:path';

import { prepareProfileAutoSync, syncAfterRecovery } from './plugin-config-profiles.js';

type ProfileWarning = NonNullable<Awaited<ReturnType<typeof syncAfterRecovery>>>;

export async function purgePluginConfig(options: {
  sourceId: string; pluginName: string; cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; dryRun: boolean;
}): Promise<{ existed: boolean; deleted: boolean; warning?: ProfileWarning }> {
  const filePath = resolvePluginConfigStorePath({ ...options, scope: 'user' });
  const allowedRoot = resolveAwHome(options.env);
  const inspect = () => inspectConfigReadTarget(allowedRoot, filePath);
  if (options.dryRun) return { existed: Boolean(await inspect()), deleted: false };
  return withAwHomeMutationLock({ env: options.env, signal: options.signal, action: async (awHomeMutationToken) => {
    // Avoid creating empty namespaces on repeated cleanup. Recheck the path immediately before unlink.
    const existed = Boolean(await inspect());
    const deleted = existed && await atomicRemoveConfigFile({ allowedRoot, filePath });
    const warning = await syncAfterRecovery({ ...options, awHomeMutationToken }, options.sourceId + '/' + options.pluginName, 'all');
    return { existed, deleted, warning };
  } });
}

export interface ConfigLayerPatch {
  set?: Record<string, unknown>;
  unset?: string[];
}

export interface MultiLayerConfigPatchPayload {
  layers: {
    common?: ConfigLayerPatch;
    platforms?: Partial<Record<PlatformTarget, ConfigLayerPatch>>;
  };
}

export interface PluginConfigWriteRequest {
  updates?: Record<string, unknown>;
  removeKeys?: string[];
}

export function buildConfigMutationReceipt<
  Command extends ConfigMutationCommand,
  Receipt extends Pick<ConfigMutationReceiptBase, 'ok' | 'overallState' | 'configWrite'>,
>(
  command: Command,
  receipt: Receipt,
): ConfigMutationReceiptBase<Command> & Receipt {
  return {
    ...receipt,
    receiptSchemaVersion: CONFIG_MUTATION_RECEIPT_SCHEMA_VERSION,
    command,
  };
}

export interface PluginConfigWriteReceipt {
  platform?: PlatformTarget;
  context?: Scope;
  plugin: string;
  scope: Scope;
  schema?: ConfigSchemaEvidence;
  updatedKeys: string[];
  removedKeys: string[];
  staleRemovedKeys: string[];
  effective?: ReturnType<typeof summarizeEffectivePluginConfig>;
  configWrite: 'succeeded';
  overallState: RebuildReceiptOverallState;
  apply: ConfigApplyResult;
  otherProjectsMayRequireSync: boolean;
  warnings: string[];
}

export interface ResetPluginConfigWriteReceipt {
  platform?: PlatformTarget;
  context?: Scope;
  plugin: string;
  scope: Scope;
  schema?: ConfigSchemaEvidence;
  existed: boolean;
  deleted: boolean;
  resetDisposition: 'absent' | 'clearedLayer' | 'deletedFile' | 'unlinkedSymlink' | 'quarantinedDirectory';
  quarantineBasename?: string;
  removedKeys: string[];
  effective?: ReturnType<typeof summarizeEffectivePluginConfig>;
  configWrite: 'succeeded';
  overallState: RebuildReceiptOverallState;
  apply: ConfigApplyResult;
  otherProjectsMayRequireSync: boolean;
  warnings: (string | ProfileWarning)[];
}

type ReinstallCommand = typeof syncWriteCommand;

export function configWriteStateForError(error: unknown): 'notStarted' | 'failed' {
  return (error as { configWrite?: unknown })?.configWrite === 'failed'
    ? 'failed'
    : 'notStarted';
}

function markConfigWriteFailed(error: unknown): Error & { configWrite: 'failed'; code?: string } {
  const failure = error instanceof Error ? error : new Error(String(error));
  return Object.assign(failure, { configWrite: 'failed' as const });
}

function skippedApply(
  reason: Extract<ConfigApplyResult, { state: 'skipped' }>['reason'],
): Extract<ConfigApplyResult, { state: 'skipped' }> {
  return { state: 'skipped', reason, targetResults: [] };
}

async function observeConfigLayerError(options: { plugin: PluginMeta; platform?: PlatformTarget;
  scope: Scope; cwd: string; env?: NodeJS.ProcessEnv }): Promise<ConfigLayerError | undefined> {
  const { plugin } = options;
  try {
    assertConfigLayerWritable(plugin.pluginId ?? (plugin.sourceId ? `${plugin.sourceId}/${plugin.manifest.name}` : plugin.manifest.name),
      plugin.manifest, await observePreferences(options), options.platform);
  } catch (error) {
    if (!(error instanceof ConfigLayerError)) throw error;
    return error;
  }
  return undefined;
}

export function configApplyLayerFailure(error: ConfigLayerError): ConfigApplyResult {
  return { state: 'unavailable', reason: 'targetDiscoveryFailed', targetResults: [],
    error: { stage: 'targetValidation', code: error.code, message: error.message } };
}

export function configActiveAvailabilityError(error: unknown): Pick<ConfigApplyError, 'code' | 'message'> | undefined {
  if (error instanceof CatalogPluginNotFoundError) return { code: 'pluginUnavailable',
    message: 'The plugin is absent from the active catalog. Run aw source sync and check the selector.' };
  if (['catalogGenerationUnavailable', 'catalogGenerationSourceMissing', 'catalogGenerationIdentityMismatch',
    'catalogGenerationStateInvalid', 'catalogGenerationMetadataInvalid'].includes(catalogGenerationErrorCode(error))) {
    return { code: 'sourceActiveUnavailable',
      message: 'The active catalog is unavailable. Run aw source sync, then retry configuration apply.' };
  }
  return undefined;
}

function unavailableApply(
  reason: Extract<ConfigApplyResult, { state: 'unavailable' }>['reason'],
  stage: ConfigApplyError['stage'],
): Extract<ConfigApplyResult, { state: 'unavailable' }> {
  const messages: Record<typeof reason, string> = {
    invalidConfig: 'The effective config is invalid for every visible target.',
    schemaUnavailable: 'The config schema is unavailable after the config commit.',
    sourceUnavailable: 'The plugin source is unavailable after the config commit.',
    effectiveConfigUnavailable: 'The effective config cannot be read after the config commit.',
    targetDiscoveryFailed: 'Visible config apply targets cannot be discovered after the config commit.',
  };
  return { state: 'unavailable', reason, targetResults: [], error: { stage, code: reason, message: messages[reason] } };
}

function uniqueInOrder(values: string[]): string[] {
  return [...new Set(values)];
}

function collectRemovedConfigKeys(values: Record<string, unknown>): string[] {
  return uniqueInOrder(Object.keys(values));
}

function otherProjectsWarning(scope: Scope): string[] {
  return scope === 'user'
    ? ['其它项目不会由本次命令扫描或更新，可能需要在对应项目目录中运行 aw plugin sync --context project。']
    : [];
}

function buildReceiptFieldEntry(options: {
  platform?: PlatformTarget;
  key: string;
  title: string;
  kind: ConfigReceiptFieldEntry['kind'];
  reserved: boolean;
  action: ConfigReceiptFieldEntry['action'];
  scope: Scope;
  valueState?: ConfigReceiptFieldEntry['valueState'];
}): ConfigReceiptFieldEntry {
  return {
    key: options.key,
    title: options.title,
    kind: options.kind,
    reserved: options.reserved,
    action: options.action,
    scope: options.scope,
    ...(options.valueState ? { valueState: options.valueState } : {}),
  };
}

export interface ApplyPluginConfigOptions {
  plugin: PluginMeta;
  scope: Scope;
  context?: Scope;
  platform?: PlatformTarget;
  targets?: readonly PlatformTarget[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  cliVersion?: string;
  expectedEvidence?: unknown;
  expectedHostPermissionEffects?: Confirmation['effects'];
  reviewedConfirmation?: Confirmation;
  expectedCommandPackageEvidence?: readonly ConfigCommandPackageEvidence[];
  mutation?: PluginConfigImpactMutation;
  applyTargets?: ReceiptTargetIdentity[];
  applyGenericTargets?: readonly GenericConfigTarget[];
  candidateTargetsUnverified?: boolean;
  applyCommandPackages?: readonly string[];
  allNativeTargetsLive?: boolean;
  allNativeTargetsLiveToken?: AwHomeMutationToken;
  nativeCliRunner?: NativeCliRunner;
  reinstallCommandImpl?: ReinstallCommand;
  rebuildRuntime?: RebuildCommandRuntime;
  awHomeMutationToken?: AwHomeMutationToken;
  sharedNativeApplyConfirmed?: boolean;
  reviewPreflight?: () => Promise<void> | void;
}

export interface PreparedPluginConfigApply {
  plan: RecoveryPlan;
  evidence: unknown;
  proposedStoreState?: ConfigStoreSnapshotState;
  postCommitReferences?: PluginConfigReferenceEvidence[];
  referenceLayers?: Array<{ pluginName: string; scope: Scope; platform?: PlatformTarget }>;
  referencePlugins?: PluginMeta[];
  commandEntries?: ConfigCommandApplyCandidate[];
  retainedLegacyTargets: ReceiptTargetIdentity[];
  retainedLegacyObservations: RecoveryTarget[];
  commandPackages: ManagedCommandPackageDiscovery['packages'];
  commandDiscoveryErrors: ManagedCommandPackageDiscovery['errors'];
  commandPackageEvidence: ConfigCommandPackageEvidence[];
  commandPackageReviews: ConfigCommandPackageReview[];
}

export interface PreparedConfigMutationHandoff {
  token: AwHomeMutationToken;
  prepared: PreparedPluginConfigApply;
  proposedStoreState: ConfigStoreSnapshotState;
  expectedEvidence?: unknown;
  expectedHostPermissionEffects?: Confirmation['effects'];
  expectedCommandPackageEvidence?: readonly ConfigCommandPackageEvidence[];
}

const commandCandidateCleanup = new WeakMap<RecoveryPlan, () => Promise<unknown>>();
const disposedConfigApplies = new WeakSet<RecoveryPlan>();

async function buildProposedStoreSnapshot(
  options: ApplyPluginConfigOptions & { mutation: PluginConfigImpactMutation },
): Promise<{ store: PluginConfigStore; state?: ConfigStoreSnapshotState }> {
  const raw = await proposeConfigMutationStore(options);
  if (raw.state === 'invalid') {
    return { store: raw, state: undefined };
  }
  if (!raw.exists) {
    return {
      store: { path: raw.path, exists: false, state: 'missing', values: {}, issues: [] },
      state: { exists: false },
    };
  }
  const canonicalBytes = namespacedConfigContent({
    sourceId: options.plugin.sourceId,
    sourceIdentity: options.plugin.sourceIdentity,
    logicalIdentity: options.plugin.catalogLogicalIdentity,
    scope: 'user',
    pluginName: options.plugin.manifest.name,
    common: raw.common ?? raw.values,
    platforms: raw.platforms ?? {},
  });
  const rawDigest = `sha256:${crypto.createHash('sha256').update(Buffer.from(canonicalBytes, 'utf8')).digest('hex')}`;
  return {
    store: {
      path: raw.path,
      exists: true,
      state: 'ready',
      values: raw.values,
      common: raw.common ?? raw.values,
      platforms: raw.platforms ?? {},
      ...(raw.platform ? { platform: raw.platform } : {}),
      issues: [],
      rawDigest,
    },
    state: { exists: true, canonicalBytes },
  };
}

async function readCommittedConfigStoreState(options: {
  plugin: PluginMeta;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ConfigStoreSnapshotState | undefined> {
  try {
    const store = await readPluginConfigStore({
      sourceId: options.plugin.sourceId,
      sourceIdentity: options.plugin.sourceIdentity,
      logicalIdentity: options.plugin.catalogLogicalIdentity,
      pluginName: options.plugin.manifest.name,
      scope: 'user',
      cwd: options.cwd,
      env: options.env,
    });
    if (store.state === 'invalid') return undefined;
    if (!store.exists) return { exists: false };
    const stats = await fs.lstat(store.path);
    if (!stats.isFile() || stats.isSymbolicLink()) return undefined;
    const rawBytes = await fs.readFile(store.path);
    const rawDigest = `sha256:${crypto.createHash('sha256').update(rawBytes).digest('hex')}`;
    if (store.rawDigest !== rawDigest) return undefined;
    return { exists: true, canonicalBytes: rawBytes.toString('utf8') };
  } catch {
    return undefined;
  }
}

async function verifyPostCommitCommandPackageEvidence(
  options: ApplyPluginConfigOptions,
  prepared: PreparedPluginConfigApply,
): Promise<boolean> {
  const entries = prepared.commandEntries ?? [];
  if (
    options.expectedCommandPackageEvidence !== undefined
    && canonicalizeIdentityValue(prepared.commandPackageEvidence)
      !== canonicalizeIdentityValue(options.expectedCommandPackageEvidence)
  ) {
    return false;
  }
  if (!entries.length) return true;
  const env = options.env ?? process.env;
  const referencePlugins = prepared.referencePlugins ?? [options.plugin];
  for (const { target, plugin, candidate, evidence } of entries) {
    if (evidence.blocker) continue;
    try {
      const view = await readManagedCommandPackageView(target.packageId, env);
      const installed = await captureManagedCommandPackageEvidence(view, env);
      if (installed.packageDigest !== evidence.expectedPackage?.packageDigest) return false;
      if (evidence.keepRevision) continue;
      if (!candidate) return false;
      const [stagedDigest, review] = await Promise.all([
        calculateManagedCommandResourceDigest(candidate.resourceRoot),
        inspectConfigCommandPackageReview(options, target, candidate),
        verifyPreparedManagedCommandPackage({
          plugin,
          cwd: options.cwd,
          env,
          referencePlugins,
          candidate,
        }),
      ]);
      if (
        stagedDigest !== evidence.resourceDigest
        || canonicalizeIdentityValue(review) !== canonicalizeIdentityValue(evidence.review)
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function tryCommitLockedConfigPreparation(options: {
  applyOptions: ApplyPluginConfigOptions;
  handoff: PreparedConfigMutationHandoff | undefined;
  token: AwHomeMutationToken;
  beforeWriteEpoch: number;
  beforeInputEpoch: number;
}): Promise<PreparedPluginConfigApply | undefined> {
  const { applyOptions, handoff, token, beforeWriteEpoch, beforeInputEpoch } = options;
  if (!handoff) return undefined;
  const failClosed = async (): Promise<undefined> => {
    await disposePluginConfigApply(handoff.prepared.plan);
    return undefined;
  };
  if (handoff.token !== token || !handoff.prepared.postCommitReferences || !handoff.prepared.referenceLayers) {
    return failClosed();
  }
  const afterWriteEpoch = awHomeMutationEpoch(token, 'all');
  const afterInputEpoch = awHomeMutationEpoch(token, 'inputs');
  const committedStoreState = await readCommittedConfigStoreState({
    plugin: applyOptions.plugin,
    cwd: applyOptions.cwd,
    env: applyOptions.env,
  });
  if (!committedStoreState) return failClosed();
  const catalogRefs = runtimeCatalogRefOptions(applyOptions.rebuildRuntime, applyOptions.plugin.sourceId);
  let referenceEvidenceMatches = false;
  try {
    const actualReferences = await collectPluginConfigReferenceEvidence({
      plugin: applyOptions.plugin,
      plugins: handoff.prepared.referencePlugins ?? [applyOptions.plugin],
      layers: handoff.prepared.referenceLayers,
      cwd: applyOptions.cwd,
      env: applyOptions.env,
      ...catalogRefs,
    });
    referenceEvidenceMatches = JSON.stringify(actualReferences) === JSON.stringify(handoff.prepared.postCommitReferences);
  } catch {
    referenceEvidenceMatches = false;
  }
  const commandEvidenceMatches = referenceEvidenceMatches
    ? await verifyPostCommitCommandPackageEvidence(applyOptions, handoff.prepared)
    : false;
  const ok = commitExpectedConfigStoreTransition(handoff.prepared.plan, {
    token,
    expectedBeforeWriteEpoch: beforeWriteEpoch,
    expectedAfterWriteEpoch: afterWriteEpoch,
    expectedBeforeInputEpoch: beforeInputEpoch,
    expectedAfterInputEpoch: afterInputEpoch,
    proposedStoreState: handoff.proposedStoreState,
    committedStoreState,
    referenceEvidenceMatches,
    commandEvidenceMatches,
  });
  if (!ok) return failClosed();
  return handoff.prepared;
}

function configApplyRequestedTargets(plan: RecoveryPlan): RecoveryPlan['receipt']['requestedTargets'] {
  const targets = plan.joint
    ? plan.joint.children.filter((child) => child.command !== 'cleanup' && child.command !== 'uninstall')
      .flatMap((child) => configApplyRequestedTargets(child))
    : plan.receipt.requestedTargets;
  return targets.filter((target) => !plan.receipt.targetResults.some((result) =>
    result.pluginId === target.pluginId && result.agent === target.agent && result.scope === target.scope
      && (result.satisfaction === 'unsupported' || result.satisfaction === 'excluded')));
}

export function deriveConfigApplyConfirmation(
  options: ApplyPluginConfigOptions & { yes?: boolean }, prepared?: PreparedPluginConfigApply,
  { commandPackageEvidence = prepared?.commandPackageEvidence ?? [] }: {
    commandPackageEvidence?: readonly ConfigCommandPackageEvidence[];
  } = {},
): Confirmation {
  const sharedUnits = (prepared?.plan.runtime.referencePlugins ?? [options.plugin]).flatMap(pluginSharedNativeConfigRenderUnits);
  const requested = prepared?.plan.actionGraph?.nodes.flatMap((node) => node.kind === 'unit-mutation'
      && node.frozenDeploymentPlans.some((plan) => plan.effects.some((effect) => effect.kind === 'publish-package'))
      ? [{ pluginId: node.subject.pluginId, agent: node.subject.target, scope: node.subject.scope }] : []) ?? [];
  const sharedTargets = requested.flatMap(({ pluginId, agent, scope }) =>
    sharedUnits.some((entry) => entry.pluginName === pluginId.split('/').at(-1) && entry.platform === agent)
      ? [{ pluginId, target: agent, scope }] : []);
  const { plugin, mutation, platform } = options;
  const reset = mutation?.kind === 'reset' ? {
    pluginId: plugin.pluginId ?? (plugin.sourceId ? `${plugin.sourceId}/${plugin.manifest.name}` : plugin.manifest.name),
    target: platform,
  } : undefined;
  return deriveConfirmation({ kind: 'config-apply', plan: prepared?.plan, commandPackageEvidence,
    sharedTargets, reset, provided: options.yes });
}

function checkConfigConfirmation(options: ApplyPluginConfigOptions, current: Confirmation): void {
  const reviewed = options.reviewedConfirmation;
  if (reviewed && !reviewConfirmationMatches(reviewed, current)) {
    throw new ManagedCommandError('operationReviewStale', 'Configuration apply effects changed. Prepare a new Review.');
  }
  if (!current.required || current.provided && (!reviewed || reviewed.provided)) return;
  throw Object.assign(new Error('Repeat the command with --yes to confirm the listed effects.'), {
    code: 'confirmationRequired', confirmation: current,
  });
}

export function configApplyPackageHook(
  options: ApplyPluginConfigOptions, entries: readonly ConfigCommandApplyCandidate[], referencePlugins: readonly PluginMeta[],
): NonNullable<RebuildCommandRuntime['scheduledCommandPackages']> {
  const env = options.env ?? process.env;
  const targets = entries.map(({ target, plugin, evidence }) => ({
    pluginId: plugin.pluginId ?? plugin.manifest.name,
    scope: 'user' as const,
    packageId: target.packageId,
    ...(evidence.keepRevision ? { keepRevision: true as const } : {}),
    platforms: evidence.review?.routeChanges.length || evidence.blocker
      ? [...plugin.manifest.command?.platforms ?? target.runtimeConfigPlatforms]
      : plugin.manifest.dependencies?.length ? target.runtimeConfigPlatforms.filter((platform) => !options.platform || platform === options.platform) : [],
    ...(evidence.blocker && ['nativeToolSyncRequired', 'configApplyVersionMismatch'].includes(evidence.blocker.code)
      ? { blocker: evidence.blocker } : {}),
    dependencies: resolvePluginMetaDependencyClosure(referencePlugins.filter((entry) => entry.sourceId === plugin.sourceId), [plugin.manifest.name])
      .filter((entry) => entry.manifest.name !== plugin.manifest.name).map((entry) => entry.pluginId ?? entry.manifest.name),
  }));
  const selected = (pluginId: string, packageId?: string) => entries.filter(({ target, plugin }) =>
    (plugin.pluginId ?? plugin.manifest.name) === pluginId && (!packageId || target.packageId === packageId));
  return { targets, evidence: entries.map(({ evidence }) => evidence),
    blocked: (pluginId, _scope, code, packageId) => selected(pluginId, packageId).map(({ target, candidate, evidence }) =>
      configPackageResult(target, [evidence.blocker ?? { code, message: 'The command package refresh did not complete.' }], candidate)),
    execute: async (pluginId, _scope, token, packageId) => {
      const results: CommandProducerResult[] = [];
      for (const { target, plugin, candidate, evidence } of selected(pluginId, packageId)) {
        if (evidence.keepRevision) {
          try {
            const view = await readManagedCommandPackageView(target.packageId, env);
            const actual = await captureManagedCommandPackageEvidence(view, env);
            if (actual.packageDigest === evidence.expectedPackage?.packageDigest) {
              results.push(configPackageResult(target, []));
              continue;
            }
          } catch (error) {
            if (recoveryInterruptionCode(error, options.rebuildRuntime?.signal)) throw error;
          }
          results.push(configPackageResult(target, [{ code: 'operationReviewStale',
            message: 'The reviewed command package revision changed. Prepare a new Review.' }]));
          continue;
        }
        if (evidence.blocker || !candidate) {
          results.push(configPackageResult(target, [evidence.blocker ?? {
            code: 'commandPackageApplyFailed', message: 'The command package could not be prepared.',
          }]));
          continue;
        }
        try {
          options.rebuildRuntime?.signal?.throwIfAborted();
          if (canonicalizeIdentityValue(evidence.review) !== canonicalizeIdentityValue(await inspectConfigCommandPackageReview(options, target, candidate))) {
            throw new ManagedCommandError('operationReviewStale', 'Permissions affecting the reviewed routes changed. Prepare a new Review.');
          }
          const published = await publishPreparedManagedCommandPackage({ plugin, candidate, cwd: options.cwd, env, referencePlugins });
          advanceAwHomeMutationEpoch(token);
          results.push(configPackageResult(target, [], candidate, published));
        } catch (error) {
          if (recoveryInterruptionCode(error, options.rebuildRuntime?.signal)) throw error;
          if (readSafeOperationError(error)) throw error;
          results.push(configPackageResult(target, [managedCommandDiagnostic(error)], candidate));
        }
      }
      return results;
    },
  };
}

function runtimeCatalogRefOptions(runtime?: RebuildCommandRuntime, sourceId?: string) {
  const catalogSource = runtime?.catalogSource
    ?? (sourceId ? runtime?.catalogOperationContext?.catalog.sources.find((entry) => entry.sourceId === sourceId)?.resolution : undefined);
  return {
    ...(catalogSource ? { catalogSource } : {}),
    ...(runtime?.catalogOperationContext ? { operationContext: runtime.catalogOperationContext } : {}),
    ...(runtime?.catalogReadScope ? { catalogReadScope: runtime.catalogReadScope } : {}),
  };
}

/** Prepare the same existing-output plan used by apply, without saving config or output. */
export async function preparePluginConfigApply(
  options: ApplyPluginConfigOptions, { comparePublishedOutputs = false, dryRun }: { comparePublishedOutputs?: boolean; dryRun?: boolean } = {},
): Promise<PreparedPluginConfigApply> {
  const { prepareRecovery, describeRecoveryPlan } = await import('../lifecycle/operation.js');
  const context = options.context ?? options.scope;
  const catalogRefs = runtimeCatalogRefOptions(options.rebuildRuntime, options.plugin.sourceId);
  const referencePlugins = await resolvePluginConfigReferencePlugins({ sourceId: options.plugin.sourceId,
    sourceIdentity: options.plugin.sourceIdentity, logicalIdentity: options.plugin.catalogLogicalIdentity,
    env: options.env, plugins: options.rebuildRuntime?.referencePlugins,
    ...catalogRefs }).catch((error: unknown) => {
    if (recoveryInterruptionCode(error, options.rebuildRuntime?.signal)) throw error;
    throw Object.assign(new Error('The selected source has no usable Active Catalog.'), { code: 'sourceActiveUnavailable' });
  });
  if (options.plugin.sourceId) {
    const activePlugin = referencePlugins.find((entry) => entry.manifest.name === options.plugin.manifest.name);
    if (activePlugin) options = { ...options, plugin: activePlugin };
    else if (options.plugin.manifest.command) {
      throw Object.assign(new Error('The plugin is unavailable in Active Catalog.'), { code: 'pluginUnavailable' });
    }
  }
  const pluginId = options.plugin.pluginId ?? (options.plugin.sourceId
    ? `${options.plugin.sourceId}/${options.plugin.manifest.name}` : options.plugin.manifest.name);
  const preferences = await observePreferences(options);
  resolveActiveConfigPlatforms(pluginId, options.plugin.manifest, preferences);
  for (const selected of [...(options.platform ? [options.platform] : []), ...(options.targets ?? [])]) {
    assertConfigLayerWritable(pluginId, options.plugin.manifest, preferences, selected);
  }
  const plugins = await resolvePluginConfigReferenceConsumers({ plugin: options.plugin, env: options.env,
    plugins: referencePlugins, ...catalogRefs });
  let selectors = plugins.map((plugin) => plugin.pluginId ?? plugin.manifest.name);
  const version = options.cliVersion
    ?? (await fs.readJson(path.join(resolveCliPackageRoot(), 'package.json')) as { version: string }).version;
  let exactTargets: Array<{ pluginId: string; agent: PlatformTarget; scope: Scope }> | undefined =
    options.applyTargets || options.applyGenericTargets
      ? (options.applyTargets ?? []).map((target) => ({
          pluginId: target.pluginId ?? plugins.find((plugin) => plugin.manifest.name === target.pluginName)?.pluginId ?? target.pluginName,
          agent: target.platform,
          scope: target.scope,
        }))
      : undefined;
  const retainedLegacyTargets: ReceiptTargetIdentity[] = [];
  const retainedLegacyObservations: RecoveryTarget[] = [];
  const verifiedLiveUnderCurrentLock = options.allNativeTargetsLive === true
    && options.awHomeMutationToken !== undefined
    && options.allNativeTargetsLiveToken === options.awHomeMutationToken;
  if (exactTargets?.length && !verifiedLiveUnderCurrentLock) {
    const { readRecoveryStatus } = await import('../lifecycle/world-observer.js');
    const observed = await readRecoveryStatus({ context, plugins: [...new Set(exactTargets.map((target) => target.pluginId))],
      targets: [...new Set(exactTargets.map((target) => target.agent))], cwd: options.cwd, env: options.env, cliVersion: version,
      signal: options.rebuildRuntime?.signal,
      catalogOperationContext: options.rebuildRuntime?.catalogOperationContext,
      catalogContextMode: 'current',
      catalogReadScope: options.rebuildRuntime?.catalogReadScope,
      nativeObservationBatch: options.rebuildRuntime?.nativeObservationBatch,
      nativeCliRunner: options.nativeCliRunner ?? options.rebuildRuntime?.nativeCliRunner });
    const key = (target: { pluginId: string; agent: PlatformTarget; scope: Scope }): string =>
      `${target.pluginId}\0${target.agent}\0${target.scope}`;
    const live = new Set(observed.existingTargets?.map(key));
    const owned = new Set(observed.ownedTargets?.map(key));
    exactTargets = exactTargets.filter((target, index) => {
      if (owned.has(key(target)) && !live.has(key(target))) {
        retainedLegacyTargets.push(options.applyTargets![index]!);
        const observation = observed.scopedObservations?.find((entry) => key(entry) === key(target));
        if (observation) retainedLegacyObservations.push(observation);
        return false;
      }
      return true;
    });
  }
  if (exactTargets) {
    exactTargets.push(...options.applyGenericTargets?.map(({ pluginId, scope }) => ({ pluginId, scope, agent: 'generic' as const })) ?? []);
    const selectedIds = new Set(exactTargets.map((target) => target.pluginId));
    if (selectedIds.size) selectors = selectors.filter((id) => selectedIds.has(id));
  }
  const env = options.env ?? process.env;
  const commands = await discoverPluginConfigManagedCommandPackages({ plugin: options.plugin, scope: context,
    cwd: options.cwd, env, referencePlugins, consumers: plugins, ...catalogRefs });
  let selectedPackages = commands.packages.filter((target) => {
    if (options.applyCommandPackages && !options.applyCommandPackages.includes(target.packageId)) return false;
    const plugin = plugins.find((entry) => entry.manifest.name === target.producer.pluginName);
    const command = plugin?.manifest.command ?? { platforms: target.runtimeConfigPlatforms };
    if (options.platform) return target.runtimeConfigKeys.length > 0
      && canRefreshPlatformScopedCommandConfig(options.platform, command, target, { allowUnavailable: true });
    return (target.refreshKeys.length > 0 || target.runtimeConfigKeys.length > 0)
      && (!options.targets || plugin?.manifest.kind === 'command' || command.platforms.some((platform) => options.targets!.includes(platform)));
  });
  if (options.mutation && options.applyCommandPackages === undefined) {
    const { selection: { applyCommandPackages } } = await projectConfigMutation(options, options.mutation);
    selectedPackages = selectedPackages.filter((target) => applyCommandPackages.includes(target.packageId));
  }
  const entries = await prepareConfigCommandPackages(options, selectedPackages, plugins, referencePlugins);
  const cleanup = () => Promise.all(entries.map(({ candidate }) => candidate?.cleanup()));
  const packagePreparationCache: RebuildCommandRuntime['packagePreparationCache'] = new Map();
  for (const { target, candidate } of entries) {
    if (candidate) packagePreparationCache.set(target.packageId, Promise.resolve(candidate));
  }
  let plan: RecoveryPlan | undefined;
  try {
    const prepare = () => prepareRecovery('sync', selectors, {
      dryRun,
      scope: context,
      context,
      cwd: options.cwd,
      env: options.env,
      signal: options.rebuildRuntime?.signal,
      cliVersion: version,
      existingOnly: true,
      ...(comparePublishedOutputs && !exactTargets && !entries.length && !commands.errors.length
        ? { comparePublishedConfigOutputs: true } : {}),
      ...(exactTargets ? { exactTargets, ...(options.candidateTargetsUnverified ? { filterExactTargets: true } : {}) } : {}),
      ...(options.platform ? { targets: [options.platform] } : options.targets ? { targets: options.targets } : {}),
    }, {
      ...options.rebuildRuntime,
      configApply: true,
      packagePreparationCache,
      scheduledCommandPackages: configApplyPackageHook(options, entries, referencePlugins),
      referencePlugins,
      nativeCliRunner: options.nativeCliRunner ?? options.rebuildRuntime?.nativeCliRunner,
      awHomeMutationToken: options.awHomeMutationToken,
    });
    const proposed = options.mutation
      ? await buildProposedStoreSnapshot({ ...options, mutation: options.mutation })
      : undefined;
    const proposedStores = proposed
      ? new Map([[proposed.store.path, { store: proposed.store, sourceIdentity: options.plugin.sourceIdentity }]])
      : undefined;
    plan = proposedStores
      ? await withProposedPluginConfigStores(proposedStores, prepare)
      : await prepare();
    commandCandidateCleanup.set(plan, cleanup);
    plan.warnings.push(...retainedLegacyTargets.map((target) =>
      `${target.pluginId ?? target.pluginName}/${target.platform}/${target.scope}：保留已停用的历史输出；配置 apply 不创建激活。`));
    const layers: Array<{ pluginName: string; scope: Scope; platform?: PlatformTarget }> = configApplyRequestedTargets(plan).map((target) => ({
      pluginName: target.pluginId.split('/').at(-1)!, scope: target.scope, platform: target.agent,
    }));
    for (const { target, candidate } of entries) {
      for (const platform of candidate?.runtimeConfigEvidence.keys() ?? []) {
        layers.push({ pluginName: target.producer.pluginName, scope: 'user', platform: platform ?? undefined });
      }
      if (candidate?.routeConfigEvidence) layers.push({ pluginName: target.producer.pluginName, scope: 'user' });
    }
    const references = await collectPluginConfigReferenceEvidence({ plugin: options.plugin, plugins: referencePlugins,
      layers, cwd: options.cwd, env: options.env, ...catalogRefs });
    const postCommitReferences = proposed?.state !== undefined && proposedStores
      ? await withProposedPluginConfigStores(proposedStores, () =>
          collectPluginConfigReferenceEvidence({ plugin: options.plugin, plugins: referencePlugins,
            layers, cwd: options.cwd, env: options.env, ...catalogRefs }))
      : undefined;
    const commandPackageEvidence = entries.map(({ evidence }) => evidence);
    return { plan, proposedStoreState: proposed?.state, postCommitReferences, referenceLayers: layers,
      referencePlugins, commandEntries: entries, retainedLegacyTargets, retainedLegacyObservations,
      commandPackages: commands.packages, commandDiscoveryErrors: commands.errors,
      commandPackageEvidence, commandPackageReviews: commandPackageEvidence.flatMap(({ review }) => review ? [review] : []),
      evidence: { recovery: describeRecoveryPlan(plan), references, commandPackageEvidence,
        retainedLegacyTargets } };
  } catch (error) {
    if (plan) await disposePluginConfigApply(plan);
    else await cleanup();
    throw error;
  }
}

export async function disposePluginConfigApply(plan: RecoveryPlan): Promise<void> {
  if (disposedConfigApplies.has(plan)) return;
  disposedConfigApplies.add(plan);
  const cleanup = commandCandidateCleanup.get(plan);
  commandCandidateCleanup.delete(plan);
  try {
    await cleanup?.();
  } finally {
    try {
      for (const child of plan.joint?.children ?? []) await disposePluginConfigApply(child);
    } finally {
      await plan.context.dispose();
    }
  }
}

export class ConfigApplyInterruptedError extends Error {
  readonly code: string;
  readonly operationDiagnostic;
  configWrite: 'notStarted' | 'succeeded' = 'notStarted';

  constructor(error: RecoveryInterruptedError, readonly apply: ConfigApplyResult, signal?: AbortSignal) {
    super(error.code === 'operationInterrupted' && signal?.reason instanceof Error ? signal.reason.message : error.message);
    this.code = error.code;
    this.operationDiagnostic = readSafeOperationError(error.cause) ?? error.operationDiagnostic;
  }
}

function configApplyHasPartialDelivery(target: RecoveryTarget): boolean {
  if (target.execution !== 'partial' && target.execution !== 'failed') return false;
  if (target.delivery?.kind === 'native') {
    return target.deploymentReceipts?.some((receipt) => {
      const plan = target.deploymentPlans?.find(({ binding }) => binding.id === receipt.bindingId);
      return plan && nativeDeploymentHasVerifiedComponentWrite(plan, receipt);
    }) ?? false;
  }
  if (target.delivery?.kind !== 'agent-skills' || !Array.isArray(target.backend)) return false;
  return target.backend.some((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return false;
    const outcome = entry as Record<string, unknown>;
    return typeof outcome.skill === 'string' && outcome.observation === 'satisfied'
      && outcome.execution === 'applied'
      && Array.isArray(outcome.blockers) && outcome.blockers.length === 0;
  });
}

/** The nested config receipt keeps physical evidence but hides private working roots. */
function redactConfigApplyLocations(results: ReturnType<typeof projectLifecycleResults>, options: ApplyPluginConfigOptions,
  projectRoot?: string): ReturnType<typeof projectLifecycleResults> {
  const pathLabels: Array<[string, string]> = [[resolveAwHome(options.env), '<aw-home>'], [options.cwd, '<project>']];
  if (projectRoot && projectRoot !== options.cwd) pathLabels.push([projectRoot, '<project>']);
  const roots = pathLabels.filter(([root]) => path.parse(root).root !== root)
    .sort(([left], [right]) => right.length - left.length);
  return JSON.parse(JSON.stringify(results, (_key, value: unknown) => typeof value === 'string'
    ? roots.reduce((text, [root, label]) => text.split(root).join(label), value) : value)) as ReturnType<typeof projectLifecycleResults>;
}

export async function applyPluginConfig(options: ApplyPluginConfigOptions, lockedPreparation?: PreparedPluginConfigApply): Promise<{
  configWrite: 'notStarted'; overallState: RebuildReceiptOverallState; apply: ConfigApplyResult;
  otherProjectsMayRequireSync: boolean;
}> {
  try {
    return await withAwHomeMutationLock({ tracksWrites: true, env: options.env, token: options.awHomeMutationToken,
      signal: options.rebuildRuntime?.signal, action: async (token) => {
      let prepared: PreparedPluginConfigApply | undefined = lockedPreparation;
      let executionStarted = false;
      try {
        await options.reviewPreflight?.();
        const { executeRecovery } = await import('../lifecycle/operation.js');
        const expectedCommands = options.expectedCommandPackageEvidence
          ?? (options.expectedEvidence as { commandPackageEvidence?: ConfigCommandPackageEvidence[] } | undefined)?.commandPackageEvidence;
        prepared = lockedPreparation ?? await preparePluginConfigApply({ ...options, awHomeMutationToken: token,
          rebuildRuntime: { ...options.rebuildRuntime, prepareLockedExecution: true },
          expectedCommandPackageEvidence: expectedCommands });
        if (options.expectedEvidence !== undefined
          && JSON.stringify(options.expectedEvidence) !== JSON.stringify(prepared.evidence)) {
          throw Object.assign(new Error('Configuration apply inputs changed. Prepare a new Review.'), { code: 'operationReviewStale' });
        }
        const authorizedEffects = new Set(options.expectedHostPermissionEffects?.map((effect) => JSON.stringify(effect)));
        if (recoveryHostPermissionEffects(prepared.plan).some((effect) => !authorizedEffects.has(JSON.stringify(effect)))) {
          throw Object.assign(new Error('Host permission effects changed after Review. Prepare a new Review.'), { code: 'operationReviewStale' });
        }
        checkConfigConfirmation(options, deriveConfigApplyConfirmation({ ...options, yes: options.reviewedConfirmation?.provided
          ?? (options.sharedNativeApplyConfirmed === true) }, prepared));
        const discoveryErrors: ConfigApplyError[] = prepared.commandDiscoveryErrors.map((error) => ({
          stage: 'targetDiscovery', code: error.code, message: error.message,
        }));
        // The fast selection may not have enough visibility evidence (for
        // example an offline source). The full existing-output plan is then
        // authoritative. Do not report an empty successful execution as apply.
        const { plan } = prepared;
        if (!plan.blockExecution && !plan.receipt.blockers.length && !plan.receipt.errors.length
          && !configApplyRequestedTargets(plan).length && !plan.receipt.targetResults.length
          && !prepared.retainedLegacyTargets.length && !prepared.commandPackages.length && !discoveryErrors.length) {
          return { configWrite: 'notStarted', overallState: 'succeeded',
            apply: skippedApply('noVisibleTarget'), otherProjectsMayRequireSync: true };
        }
        let interruption: RecoveryInterruptedError | undefined;
        executionStarted = true;
        const receipt = await executeRecovery(prepared.plan, {
          // The Config Review above authorizes this prepared plan and its frozen effects.
          yes: true,
          runtime: {
            ...options.rebuildRuntime,
            nativeCliRunner: options.nativeCliRunner ?? options.rebuildRuntime?.nativeCliRunner,
            awHomeMutationToken: token,
          },
        }).catch((error: unknown) => {
          if (!(error instanceof RecoveryInterruptedError)) throw error;
          interruption = error;
          return error.receipt;
        });
      const retainedLegacyTargets = prepared.retainedLegacyTargets.filter((target) => !receipt.targetResults.some((result) =>
        (target.pluginId ? result.pluginId === target.pluginId : result.pluginId.split('/').at(-1) === target.pluginName)
          && result.agent === target.platform && result.scope === target.scope));
      const ok = receipt.ok && discoveryErrors.length === 0;
      const errors: ConfigApplyError[] = [...discoveryErrors, ...receipt.blockers, ...receipt.errors].map((error) => ({
        stage: 'stage' in error ? error.stage as ConfigApplyError['stage'] : 'apply', code: error.code, message: error.message,
      }));
      const diagnostics = [...projectDeploymentNotices(receipt.targetResults), ...projectRelatedProjectPermissionFailures(receipt.targetResults),
        ...retainedLegacyTargets.map((target) => ({ code: 'configApplyInactiveLegacyOutputPreserved', severity: 'info' as const,
          message: 'Configuration apply preserved the inactive legacy output.',
          subject: { pluginId: target.pluginId, target: target.platform, scope: target.scope } }))];
      const results = projectLifecycleResults(receipt);
      for (const observation of prepared.retainedLegacyObservations) {
        const represented = results.nodeResults.some((node) => node.pluginId === observation.pluginId
          && node.target === observation.agent && node.scope === observation.scope);
        if (!represented) results.nodeResults.push(projectLifecycleNode({ ...observation, execution: 'not-run' }));
      }
      const lifecycle = redactConfigApplyLocations(results, options, receipt.coverage?.projectRoot);
      const partialTargets = receipt.targetResults.filter(configApplyHasPartialDelivery);
      const apply: ConfigApplyResult = {
        state: ok ? 'succeeded' : 'partial',
        ...lifecycle,
        // The nested sync receipt belongs to config apply. A standalone sync is still a recovery option.
        recoveryFrontier: deriveReceiptRecoveryFrontier(receipt, { diagnostics, attemptedArgv: [] }),
        nodeResults: lifecycle.nodeResults.map((node) => partialTargets.some((target) =>
          node.pluginId === target.pluginId && node.target === target.agent && node.scope === target.scope)
          ? { ...node, partialDelivery: true } : node),
        targetResults: [...receipt.targetResults.filter((target) => target.satisfaction !== 'unsupported' && target.satisfaction !== 'excluded').map((target): ConfigApplyTargetResult => ({
          target: { pluginName: target.pluginId.split('/').at(-1)!, pluginId: target.pluginId,
            platform: target.agent, scope: target.scope },
          action: 'refresh',
          state: target.execution === 'applied' || target.execution === 'no-op' ? 'completed'
            : target.execution === 'not-run' ? 'skipped' : 'failed',
          ...projectComponentDelivery(target),
          ...(target.relation === 'root' ? { relation: 'requested' } : target.relation === 'dependency' ? { relation: 'dependency' } : {}),
          ...(target.requiredBy.length ? { requiredBy: target.requiredBy } : {}),
          ...(partialTargets.includes(target) ? { partialDelivery: true } : {}),
          ...(target.blockers.length ? { errorCode: target.blockers[0]!.code,
            message: target.blockers.map((item) => item.message).join(' ') } : {}),
        })), ...retainedLegacyTargets.map((target): ConfigApplyTargetResult => ({
          target, action: 'refresh', state: 'skipped',
          message: 'The inactive legacy output was preserved. Configuration apply does not create an activation.',
        }))],
        commandResults: receipt.commandResults?.filter(({ action, state }) => action !== 'unchanged' || state !== 'completed'),
        ...(receipt.reviewedUserRoots !== undefined ? { reviewedUserRoots: receipt.reviewedUserRoots } : {}),
        ...(errors.length ? { errors } : {}),
        ...(diagnostics.length ? { diagnostics } : {}),
      };
      if (interruption) throw new ConfigApplyInterruptedError(interruption, apply, options.rebuildRuntime?.signal);
      const deliveredOrStarted = receipt.outputsMayHaveChanged || receipt.targetResults.some((target) =>
        ['applied', 'partial', 'failed'].includes(target.execution) || target.execution === 'no-op'
        && target.observation === 'verified' && !target.blockers.length)
        || receipt.commandResults?.some((target) => target.action !== 'unchanged');
      return { configWrite: 'notStarted', overallState: ok ? 'succeeded' : deliveredOrStarted ? 'partial' : 'failed', apply,
        otherProjectsMayRequireSync: true };
    } catch (error) {
      if (recoveryInterruptionCode(error, options.rebuildRuntime?.signal) || readSafeOperationError(error)
        || error && typeof error === 'object' && 'confirmation' in error) throw error;
      if (error instanceof ConfigLayerError) return { configWrite: 'notStarted', overallState: 'failed',
        apply: configApplyLayerFailure(error), otherProjectsMayRequireSync: false };
      const apply = unavailableApply('targetDiscoveryFailed', 'targetDiscovery');
      const code = (error as { code?: unknown })?.code;
      if (code === 'sourceActiveUnavailable' || code === 'pluginUnavailable') {
        return { configWrite: 'notStarted', overallState: executionStarted ? 'partial' : 'failed', apply: {
          ...unavailableApply('sourceUnavailable', 'source'),
          error: { stage: 'source', code, message: error instanceof Error ? error.message : 'The Active Catalog plugin is unavailable.' },
        }, otherProjectsMayRequireSync: true };
      }
      if (typeof code === 'string') apply.error = { stage: 'apply', code,
        message: code === 'operationReviewStale' ? 'Configuration apply inputs changed. Prepare a new Review.'
          : 'The existing outputs cannot be refreshed with the current authorization.' };
      return { configWrite: 'notStarted', overallState: executionStarted ? 'partial' : 'failed', apply, otherProjectsMayRequireSync: true };
    } finally {
      if (prepared) await disposePluginConfigApply(prepared.plan);
    }
    } });
  } finally {
    if (lockedPreparation) await disposePluginConfigApply(lockedPreparation.plan);
  }
}

type ApplyPluginConfigWriteOptions = {
  platform?: PlatformTarget;
  context?: Scope;
  cliVersion?: string;
  plugin?: PluginMeta | null;
  pluginError?: Error | null;
  pluginName?: string;
  scope: Scope;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  applyTargets?: ReceiptTargetIdentity[];
  applyGenericTargets?: readonly GenericConfigTarget[];
  candidateTargetsUnverified?: boolean;
  applyCommandPackages?: readonly string[];
  expectedEvidence?: unknown;
  expectedCommandPackageEvidence?: readonly ConfigCommandPackageEvidence[];
  expectedHostPermissionEffects?: Confirmation['effects'];
  reviewedSelection?: ConfigMutationApplySelection;
  reviewedSelectionToken?: AwHomeMutationToken;
  reviewedConfirmation?: Confirmation;
  lockedCommands?: LockedConfigCommandCandidates;
  preparedHandoff?: PreparedConfigMutationHandoff;
  nativeCliRunner?: NativeCliRunner;
  reinstallCommandImpl?: ReinstallCommand;
  rebuildRuntime?: RebuildCommandRuntime;
  awHomeMutationToken?: AwHomeMutationToken;
  request: PluginConfigWriteRequest;
  apply?: boolean;
  sharedNativeApplyConfirmed?: boolean;
  reviewPreflight?: () => Promise<void> | void;
};

export async function preparePluginConfigWrite(options: ApplyPluginConfigWriteOptions, checkedImpact?: PluginConfigMutationImpact) {
  const pluginName = assertSafePluginConfigSegment(options.pluginName ?? options.plugin?.manifest.name ?? '');
  const identity = options.plugin?.sourceId ? { sourceId: options.plugin.sourceId,
    sourceIdentity: options.plugin.sourceIdentity, logicalIdentity: options.plugin.catalogLogicalIdentity } : {};
  const requestedUpdates = options.request.updates ?? {};
  const removeKeys = uniqueInOrder(options.request.removeKeys ?? []);
  const duplicateKeys = removeKeys.filter((key) => Object.hasOwn(requestedUpdates, key));
  if (duplicateKeys.length) throw new Error(`Config write cannot update and remove the same key: ${duplicateKeys.join(', ')}.`);
  const catalogRefs = runtimeCatalogRefOptions(options.rebuildRuntime, options.plugin?.sourceId);
  const schemaAccess = await resolvePluginConfigSchemaAccess({ pluginName, currentPlugin: options.plugin,
    currentPluginError: options.pluginError, scope: options.scope, platform: options.platform, cwd: options.cwd, env: options.env,
    catalogSource: catalogRefs.catalogSource, catalogReadScope: catalogRefs.catalogReadScope });
  const plugin = schemaAccess.plugin;
  const definition = plugin?.manifest.config ? selectPluginConfigLayer(plugin.manifest.config, options.platform) : undefined;
  if (!plugin || !definition && (Object.keys(requestedUpdates).length > 0 || removeKeys.length === 0)) {
    throw new PluginConfigSchemaResolutionError('configSchemaUnavailable', `Plugin "${pluginName}" does not declare an AW config schema.`);
  }
  const updates = await coercePluginConfigUpdates({ schema: definition?.fields ?? {}, updates: requestedUpdates, cwd: options.cwd });
  const impact = checkedImpact ?? await analyzePluginConfigMutationImpact({ plugin, scope: options.scope, platform: options.platform,
    cwd: options.cwd, env: options.env, visibleTargets: [], commandDiscovery: { packages: [], errors: [] },
    referencePlugins: options.rebuildRuntime?.referencePlugins, ...catalogRefs, includeEvidence: false,
    mutation: { kind: 'patch', updates, removeKeys } });
  await assertPluginConfigMutationCandidate({ ...identity, pluginName, manifest: plugin.manifest,
    scope: options.scope, platform: options.platform, cwd: options.cwd, env: options.env, updates, removeKeys,
    referencePlugins: options.rebuildRuntime?.referencePlugins, ...catalogRefs });
  if (impact.referenceBlockers?.length) throw new PluginConfigReferenceBlockedError(impact.referenceBlockers);
  return { pluginName, identity, plugin, schemaAccess, updates, removeKeys, catalogRefs, impact };
}

async function applyPluginConfigWriteUnlocked(options: ApplyPluginConfigWriteOptions, checkedImpact?: PluginConfigMutationImpact): Promise<PluginConfigWriteReceipt> {
  const { pluginName, identity, plugin, schemaAccess, updates, removeKeys, catalogRefs, impact } =
    await preparePluginConfigWrite(options, checkedImpact);
  if (impact.storeChanged) {
    try {
      await patchPluginConfigStore({ ...identity, pluginName, scope: 'user', platform: options.platform,
        cwd: options.cwd, env: options.env, updates: Object.fromEntries(impact.updatedKeys.map((key) => [key, updates[key]!])), removeKeys });
      if (options.awHomeMutationToken) advanceAwHomeMutationEpoch(options.awHomeMutationToken);
    } catch (error) { throw markConfigWriteFailed(error); }
  }
  const warnings = [...impact.referenceWarnings ?? []];
  let effective: ReturnType<typeof summarizeEffectivePluginConfig> | undefined;
  try {
    effective = summarizeEffectivePluginConfig(await resolveEffectivePluginConfig({ ...identity, pluginName,
      manifest: plugin.manifest, platform: options.platform, targetScope: options.scope, cwd: options.cwd, env: options.env,
      referencePlugins: options.rebuildRuntime?.referencePlugins, ...catalogRefs }));
  } catch {
    warnings.push('The saved configuration cannot be previewed. Check its schema and reference sources before applying it.');
  }
  if (impact.storeChanged) warnings.push(...otherProjectsWarning('user'));
  return { plugin: pluginName, scope: 'user', context: options.scope, platform: options.platform,
    ...(schemaAccess.schema ? { schema: schemaAccess.schema } : {}), updatedKeys: impact.updatedKeys,
    removedKeys: impact.removedKeys, staleRemovedKeys: impact.staleRemovedKeys, effective,
    configWrite: 'succeeded', overallState: 'succeeded',
    apply: skippedApply(impact.storeChanged ? 'notRequested' : 'noConfigChange'),
    otherProjectsMayRequireSync: impact.storeChanged, warnings };
}

type ConfigWriteAuthorization = Pick<ApplyPluginConfigOptions,
  'reviewedConfirmation' | 'expectedHostPermissionEffects' | 'expectedCommandPackageEvidence'>;

/** Prepare the affected outputs and establish authorization before committing the User Store. */
async function withConfigMutationSelection<T>(options: ApplyPluginConfigWriteOptions | ResetPluginConfigWriteOptions,
  consume: (
    selection?: ConfigMutationApplySelection,
    commandOnly?: () => Promise<ConfigApplyResult>,
    authorization?: ConfigWriteAuthorization,
    handoff?: PreparedConfigMutationHandoff,
  ) => Promise<T>,
): Promise<T> {
  if (options.apply !== true || !options.plugin) return consume();
  const mutation: PluginConfigImpactMutation = 'request' in options ? { kind: 'patch', ...options.request } : { kind: 'reset' };
  const applyOptions = { ...options, plugin: options.plugin, mutation,
    yes: options.reviewedConfirmation?.provided ?? (options.sharedNativeApplyConfirmed === true),
    rebuildRuntime: { ...options.rebuildRuntime, referencePlugins: options.reviewedSelection?.referencePlugins ?? options.rebuildRuntime?.referencePlugins } };
  let selection = options.reviewedSelection;
  if (selection) {
    const current = await projectConfigMutation(applyOptions, mutation);
    if (current.selection.candidateDigest !== selection.candidateDigest) {
      throw new ManagedCommandError('operationReviewStale', 'The reviewed configuration candidate changed. Prepare a new Review.');
    }
  } else selection = await selectConfigMutationApply(applyOptions, mutation);
  const consumeWithoutApply = (skipped: ConfigMutationApplySelection) => {
    if (options.expectedCommandPackageEvidence?.length) {
      throw new ManagedCommandError('operationReviewStale', 'The reviewed command package or configuration changed. Prepare a new Review.');
    }
    return consume(skipped);
  };
  if (selection.skipReason) return consumeWithoutApply(selection);

  const staged = options.lockedCommands?.token === options.awHomeMutationToken ? options.lockedCommands?.entries : undefined;
  if (selection.commandOnly) {
    const entries = staged ?? await prepareConfigSelectionPackages(applyOptions, selection);
    try {
      if (staged) await verifyConfigSelectionPackages(applyOptions, selection, staged);
      if (commandOnlyCandidatesMatch(selection, entries)) {
        const confirmation = deriveConfigApplyConfirmation(applyOptions, undefined, {
          commandPackageEvidence: entries.map(({ evidence }) => evidence),
        });
        checkConfigConfirmation(applyOptions, confirmation);
        const hook = configApplyPackageHook(applyOptions, entries, selection.referencePlugins);
        return await consume(selection, async () => {
          const reporter = applyOptions.rebuildRuntime?.reporter;
          for (const target of hook.targets) {
            reportPackageProgress(reporter, target.pluginId, 'pending');
          }
          const results: CommandProducerResult[] = [];
          for (const target of hook.targets) {
            reportPackageProgress(reporter, target.pluginId, 'start');
            try {
              const records = await hook.execute(target.pluginId, target.scope, options.awHomeMutationToken!, target.packageId);
              const failure = records.find((record) => record.state !== 'completed');
              if (!records.length || failure) {
                reportPackageProgress(reporter, target.pluginId, 'failure', failure?.errors[0]?.code ?? 'commandPackageApplyFailed');
              } else {
                reportPackageProgress(reporter, target.pluginId, 'success');
              }
              results.push(...records);
            } catch (error) {
              const code = recoveryInterruptionCode(error, applyOptions.rebuildRuntime?.signal)
                ?? (error instanceof ManagedCommandError ? error.code : undefined)
                ?? 'commandPackageApplyFailed';
              reportPackageProgress(reporter, target.pluginId, 'failure', code);
              throw error;
            }
          }
          return { state: results.every((result) => result.state === 'completed') ? 'succeeded' : 'partial',
            targetResults: [], commandResults: results };
        });
      }
    } finally {
      if (!staged) await Promise.all(entries.map(({ candidate }) => candidate?.cleanup()));
    }
    selection = await selectConfigMutationApply(applyOptions, mutation, false);
    if (selection.skipReason) return consumeWithoutApply(selection);
  }

  // Reuse the CLI review only in the exact lock that observed its target selection and while its handoff remains fresh.
  const expectedEvidence = options.expectedEvidence ?? options.preparedHandoff?.expectedEvidence;
  const expectedHostPermissionEffects = options.expectedHostPermissionEffects ?? options.preparedHandoff?.expectedHostPermissionEffects;
  const expectedCommandPackageEvidence = options.expectedCommandPackageEvidence ?? options.preparedHandoff?.expectedCommandPackageEvidence;
  const providedHandoff = options.awHomeMutationToken !== undefined
    && options.preparedHandoff?.token === options.awHomeMutationToken
    && LockedPreparedExecution.isFreshForToken(options.preparedHandoff.prepared.plan, options.awHomeMutationToken)
    ? options.preparedHandoff
    : undefined;
  const staleHandoff = Boolean(options.preparedHandoff && !providedHandoff);
  if (staleHandoff && options.preparedHandoff) {
    await disposePluginConfigApply(options.preparedHandoff.prepared.plan);
  }
  if (!staleHandoff && options.reviewedSelection === selection && options.reviewedConfirmation
    && options.reviewedSelectionToken !== undefined && options.reviewedSelectionToken === options.awHomeMutationToken) {
    if (providedHandoff) {
      if (
        expectedEvidence !== undefined
        && JSON.stringify(expectedEvidence) !== JSON.stringify(providedHandoff.prepared.evidence)
      ) {
        throw new ManagedCommandError('operationReviewStale', 'Configuration apply inputs changed. Prepare a new Review.');
      }
      const hostEffects = recoveryHostPermissionEffects(providedHandoff.prepared.plan);
      if (
        expectedHostPermissionEffects
        && hostEffects.some((effect) =>
          !expectedHostPermissionEffects.some((reviewed) => JSON.stringify(effect) === JSON.stringify(reviewed)))
      ) {
        throw new ManagedCommandError('operationReviewStale', 'Host permission effects changed after Review. Prepare a new Review.');
      }
      if (
        expectedCommandPackageEvidence !== undefined
        && canonicalizeIdentityValue(providedHandoff.prepared.commandPackageEvidence)
          !== canonicalizeIdentityValue(expectedCommandPackageEvidence)
      ) {
        throw new ManagedCommandError('operationReviewStale', 'The reviewed command package or configuration changed. Prepare a new Review.');
      }
      checkConfigConfirmation(applyOptions, deriveConfigApplyConfirmation(applyOptions, providedHandoff.prepared));
      return consume(selection, undefined, {
        reviewedConfirmation: options.reviewedConfirmation,
        expectedHostPermissionEffects: expectedHostPermissionEffects ?? hostEffects,
        expectedCommandPackageEvidence: expectedCommandPackageEvidence ?? providedHandoff.prepared.commandPackageEvidence,
      }, providedHandoff);
    }
    if (expectedEvidence === undefined) {
      return consume(selection, undefined, { reviewedConfirmation: options.reviewedConfirmation,
        expectedHostPermissionEffects });
    }
  }
  // Prepare locked execution in the current AW_HOME mutation lock for direct helper callers and cross-lock reviews.
  const prepared = await preparePluginConfigApply({
    ...applyOptions,
    ...selection,
    rebuildRuntime: {
      ...applyOptions.rebuildRuntime,
      prepareLockedExecution: options.awHomeMutationToken !== undefined,
    },
  });
  const detachRelease = options.awHomeMutationToken
    ? onAwHomeMutationRelease(options.awHomeMutationToken, () => disposePluginConfigApply(prepared.plan))
    : undefined;
  try {
    if (
      expectedEvidence !== undefined
      && JSON.stringify(expectedEvidence) !== JSON.stringify(prepared.evidence)
    ) {
      throw new ManagedCommandError('operationReviewStale', 'Configuration apply inputs changed. Prepare a new Review.');
    }
    const current = deriveConfigApplyConfirmation(applyOptions, prepared);
    checkConfigConfirmation(applyOptions, current);
    const hostEffects = recoveryHostPermissionEffects(prepared.plan);
    if (expectedHostPermissionEffects && hostEffects.some((effect) =>
      !expectedHostPermissionEffects.some((reviewed) => JSON.stringify(effect) === JSON.stringify(reviewed)))) {
      throw new ManagedCommandError('operationReviewStale', 'Host permission effects changed after Review. Prepare a new Review.');
    }
    if (
      expectedCommandPackageEvidence !== undefined
      && canonicalizeIdentityValue(prepared.commandPackageEvidence)
        !== canonicalizeIdentityValue(expectedCommandPackageEvidence)
    ) {
      throw new ManagedCommandError('operationReviewStale', 'The reviewed command package or configuration changed. Prepare a new Review.');
    }
    const authorization: ConfigWriteAuthorization = { reviewedConfirmation: current, expectedHostPermissionEffects: hostEffects,
      expectedCommandPackageEvidence: prepared.commandPackageEvidence };
    const handoff: PreparedConfigMutationHandoff | undefined = options.awHomeMutationToken && prepared.proposedStoreState
      ? {
          token: options.awHomeMutationToken,
          prepared,
          proposedStoreState: prepared.proposedStoreState,
          expectedEvidence: prepared.evidence,
          expectedHostPermissionEffects: hostEffects,
          expectedCommandPackageEvidence: prepared.commandPackageEvidence,
        }
      : undefined;
    if (!handoff) await disposePluginConfigApply(prepared.plan);
    return await consume(selection, undefined, authorization, handoff);
  } finally {
    detachRelease?.();
    await disposePluginConfigApply(prepared.plan);
  }
}

export async function applyPluginConfigWrite(
  options: ApplyPluginConfigWriteOptions,
): Promise<PluginConfigWriteReceipt> {
  try {
    if (options.context) await resolveWorkContext({ cwd: options.cwd, context: options.context });
    const requestedPluginName = options.pluginName ?? options.plugin?.manifest.name;
    if (!requestedPluginName) throw new Error('Plugin name is required for config write.');
    assertSafePluginConfigSegment(requestedPluginName);
    return await withAwHomeMutationLock({
      tracksWrites: true, env: options.env,
      token: options.awHomeMutationToken, signal: options.rebuildRuntime?.signal,
      action: async (awHomeMutationToken) => {
        await options.reviewPreflight?.();
        const hasUpdates = Object.keys(options.request.updates ?? {}).length > 0;
        const layerError = options.plugin && (hasUpdates || options.apply)
          ? await observeConfigLayerError({ ...options, plugin: options.plugin }) : undefined;
        if (layerError && hasUpdates) throw layerError;
        let configCommitted = false;
        try {
          return await withConfigMutationSelection({ ...options, apply: options.apply && !layerError, awHomeMutationToken }, async (selection, commandOnly, authorization, handoff) => {
            const rebuildRuntime = { ...options.rebuildRuntime, awHomeMutationToken,
              referencePlugins: selection?.referencePlugins ?? options.rebuildRuntime?.referencePlugins };
            const beforeWriteEpoch = awHomeMutationEpoch(awHomeMutationToken, 'all');
            const beforeInputEpoch = awHomeMutationEpoch(awHomeMutationToken, 'inputs');
            const sync = options.plugin?.sourceId
              ? await prepareProfileAutoSync(
                  {
                    cwd: options.cwd,
                    env: options.env,
                    signal: options.rebuildRuntime?.signal,
                    catalogReadScope: options.rebuildRuntime?.catalogReadScope,
                    operationContext: options.rebuildRuntime?.catalogOperationContext,
                    catalogSource: options.rebuildRuntime?.catalogSource,
                    plugin: options.plugin,
                    referencePlugins: rebuildRuntime.referencePlugins,
                  },
                  options.plugin.sourceId + '/' + requestedPluginName,
                )
              : undefined;
            const saved = await applyPluginConfigWriteUnlocked({ ...options, scope: options.context ?? options.scope,
              apply: false, awHomeMutationToken, rebuildRuntime }, selection?.impact);
            configCommitted = true;
            await sync?.(awHomeMutationToken);
            if (options.apply !== true || !options.plugin) return saved;
            if (layerError) return { ...saved, overallState: 'partial', apply: configApplyLayerFailure(layerError) };
            if (saved.apply.state === 'skipped' && saved.apply.reason === 'noConfigChange') return saved;
            if (selection?.skipReason) return { ...saved, apply: skippedApply(selection.skipReason) };
            if (commandOnly) {
              const apply = await commandOnly();
              return { ...saved, apply, overallState: apply.state === 'succeeded' ? 'succeeded' : 'partial' };
            }
            const applyOptions: ApplyPluginConfigOptions = {
              ...options,
              ...selection,
              ...authorization,
              expectedEvidence: undefined,
              plugin: options.plugin,
              rebuildRuntime,
              awHomeMutationToken,
            };
            const lockedPreparation = await tryCommitLockedConfigPreparation({
              applyOptions,
              handoff,
              token: awHomeMutationToken,
              beforeWriteEpoch,
              beforeInputEpoch,
            });
            const applied = await applyPluginConfig(applyOptions, lockedPreparation);
            return { ...saved, overallState: applied.overallState === 'succeeded' ? 'succeeded' : 'partial', apply: applied.apply };
          });
      } catch (error) {
        let sensitiveValues = options.plugin
          ? collectSensitivePluginConfigValues(
              options.plugin.manifest,
              (options.request.updates ?? {}) as Record<string, PluginConfigValue>,
              options.platform,
            )
          : [];
        if (options.plugin) {
          try {
            const effective = await resolveEffectivePluginConfig({
              ...(options.plugin.sourceId ? {
                sourceId: options.plugin.sourceId,
                sourceIdentity: options.plugin.sourceIdentity,
                logicalIdentity: options.plugin.catalogLogicalIdentity,
              } : {}),
              pluginName: options.plugin.manifest.name,
              manifest: options.plugin.manifest,
              referencePlugins: options.rebuildRuntime?.referencePlugins,
              ...runtimeCatalogRefOptions(options.rebuildRuntime, options.plugin.sourceId),
              targetScope: options.scope,
      platform: options.platform,
              cwd: options.cwd,
              env: options.env,
            });
            sensitiveValues = [
              ...sensitiveValues,
              ...collectSensitivePluginConfigValues(options.plugin.manifest, effective.values, options.platform),
            ];
          } catch {
            // Requested sensitive values and generic credential redaction remain available.
          }
        }
        const configPaths = (['user', 'project'] as const).map((scope) => ({
          path: resolvePluginConfigStorePath({
            sourceId: options.plugin?.sourceId,
            pluginName: requestedPluginName,
            scope,
            cwd: options.cwd,
            env: options.env,
          }),
          label: `${scope}/plugin-config/${[
            options.plugin?.sourceId,
            requestedPluginName,
            'config.json',
          ].filter(Boolean).join('/')}`,
        }));
        const redactText = (text: string): string => {
          let safe = redactPluginScriptOutput(text, sensitiveValues).split(options.cwd).join('<project>');
          for (const { path, label } of configPaths) safe = safe.split(path).join(label);
          return safe;
        };
        const message = redactText(error instanceof Error ? error.message : String(error));
        if (error instanceof ConfigApplyInterruptedError) {
          error.message = message;
          if (configCommitted) error.configWrite = 'succeeded';
          throw error;
        }
        // Preserve reference classification through the same redaction boundary as the
        // public error text; saved credentials may not be present in the caller's patch.
        const safeError = (error instanceof PluginConfigReferenceBlockedError
          ? new PluginConfigReferenceBlockedError(error.blockers.map((blocker) => blocker.kind === 'unreadable'
            ? { kind: 'unreadable', location: redactText(blocker.location) }
            : { kind: 'validation', provider: redactText(blocker.provider), key: redactText(blocker.key),
              consumer: redactText(blocker.consumer), issueCode: blocker.issueCode,
              issuePath: redactText(blocker.issuePath), issueMessage: redactText(blocker.issueMessage) }))
          : new Error(message)) as Error & {
          code?: string;
          configWrite?: 'failed' | 'succeeded';
          operationDiagnostic?: unknown;
          confirmation?: Confirmation;
        };
        safeError.message = message;
        const code = (error as { code?: unknown }).code;
        safeError.code = typeof code === 'string' ? code
          : message.startsWith('schemaVersionUnsupported:') ? 'schemaVersionUnsupported'
            : 'configApplyFailed';
        const configWrite = (error as { configWrite?: unknown }).configWrite;
        if (configCommitted || configWrite === 'succeeded' || configWriteStateForError(error) === 'failed') {
          safeError.configWrite = configCommitted || configWrite === 'succeeded' ? 'succeeded' : 'failed';
        }
        if (error && typeof error === 'object' && 'confirmation' in error) safeError.confirmation = error.confirmation as Confirmation;
        if (error && typeof error === 'object' && 'operationDiagnostic' in error) {
          safeError.operationDiagnostic = (error as { operationDiagnostic?: unknown }).operationDiagnostic;
        }
        throw safeError;
      }
    },
    });
  } finally {
    if (options.preparedHandoff) await disposePluginConfigApply(options.preparedHandoff.prepared.plan);
  }
}

type ResetPluginConfigWriteOptions = {
  platform?: PlatformTarget;
  context?: Scope;
  cliVersion?: string;
  pluginName: string;
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  scope: Scope;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  plugin?: PluginMeta | null;
  pluginError?: Error | null;
  applyTargets?: ReceiptTargetIdentity[];
  applyGenericTargets?: readonly GenericConfigTarget[];
  candidateTargetsUnverified?: boolean;
  applyCommandPackages?: readonly string[];
  expectedEvidence?: unknown;
  expectedCommandPackageEvidence?: readonly ConfigCommandPackageEvidence[];
  expectedHostPermissionEffects?: Confirmation['effects'];
  reviewedSelection?: ConfigMutationApplySelection;
  reviewedSelectionToken?: AwHomeMutationToken;
  reviewedConfirmation?: Confirmation;
  lockedCommands?: LockedConfigCommandCandidates;
  preparedHandoff?: PreparedConfigMutationHandoff;
  nativeCliRunner?: NativeCliRunner;
  reinstallCommandImpl?: ReinstallCommand;
  rebuildRuntime?: RebuildCommandRuntime;
  awHomeMutationToken?: AwHomeMutationToken;
  reviewPreflight?: () => Promise<void> | void;
  apply?: boolean;
  sharedNativeApplyConfirmed?: boolean;
};

async function resetPluginConfigWithHelperUnlocked(options: ResetPluginConfigWriteOptions): Promise<{
  receipt: ResetPluginConfigWriteReceipt;
  wholeFileReset: boolean;
}> {
  const pluginName = assertSafePluginConfigSegment(options.pluginName);
  let identity = options.plugin?.sourceId ? { sourceId: options.plugin.sourceId,
    sourceIdentity: options.plugin.sourceIdentity, logicalIdentity: options.plugin.catalogLogicalIdentity }
    : { sourceId: options.sourceId, sourceIdentity: options.sourceIdentity, logicalIdentity: options.logicalIdentity };
  if (identity.sourceId && !identity.sourceIdentity) {
    try {
      const stored = await readNamespacedPluginConfigStoreIdentity({ sourceId: identity.sourceId, pluginName,
        scope: 'user', platform: options.platform, cwd: options.cwd, env: options.env });
      if (stored) identity = { ...identity, sourceIdentity: stored.binding.sourceIdentity };
    } catch { /* Reset remains available for unreadable identity metadata. */ }
  }
  let removedKeys: string[] = [];
  let storeInvalid = false;
  try {
    const store = await readPluginConfigStore({ ...identity, pluginName, scope: 'user', platform: options.platform,
      cwd: options.cwd, env: options.env });
    storeInvalid = store.state === 'invalid';
    removedKeys = collectRemovedConfigKeys(store.values);
  } catch { storeInvalid = true; /* Broken stores still have the path-based reset boundary. */ }
  const catalogRefs = runtimeCatalogRefOptions(options.rebuildRuntime, options.plugin?.sourceId ?? identity.sourceId);
  const warnings: string[] = [];
  if (options.plugin) {
    try {
      const impact = await analyzePluginConfigMutationImpact({ plugin: options.plugin, scope: options.scope,
        platform: options.platform, cwd: options.cwd, env: options.env, visibleTargets: [],
        commandDiscovery: { packages: [], errors: [] }, referencePlugins: options.rebuildRuntime?.referencePlugins,
        ...catalogRefs, includeEvidence: false, mutation: { kind: 'reset' } });
      warnings.push(...impact.referenceWarnings ?? [], ...(impact.referenceBlockers ?? []).map(formatPluginConfigReferenceBlocker));
    } catch { warnings.push('Configuration references could not be checked. Reset will still clear the selected layer.'); }
  }
  let reset: Awaited<ReturnType<typeof resetPluginConfigStore>>;
  try { reset = await resetPluginConfigStore({ ...identity, pluginName, scope: 'user', platform: options.platform,
    cwd: options.cwd, env: options.env }); }
  catch (error) { throw markConfigWriteFailed(error); }
  if (reset.existed && options.awHomeMutationToken) advanceAwHomeMutationEpoch(options.awHomeMutationToken);
  let effective: ReturnType<typeof summarizeEffectivePluginConfig> | undefined;
  let schema: ConfigSchemaEvidence | undefined;
  if (options.plugin) {
    try {
      schema = (await resolvePluginConfigSchemaAccess({ pluginName, currentPlugin: options.plugin,
        scope: options.scope, platform: options.platform, cwd: options.cwd, env: options.env,
        catalogSource: catalogRefs.catalogSource, catalogReadScope: catalogRefs.catalogReadScope })).schema;
      effective = summarizeEffectivePluginConfig(await resolveEffectivePluginConfig({ ...identity, pluginName,
        manifest: options.plugin.manifest, platform: options.platform, targetScope: options.scope, cwd: options.cwd,
        env: options.env, referencePlugins: options.rebuildRuntime?.referencePlugins, ...catalogRefs }));
    } catch { warnings.push('The cleared configuration cannot be previewed. Check its schema and references before applying it.'); }
  }
  if (reset.existed) warnings.push(...otherProjectsWarning('user'));
  const wholeFileReset = reset.resetDisposition === 'unlinkedSymlink'
    || reset.resetDisposition === 'quarantinedDirectory'
    || (reset.resetDisposition === 'deletedFile' && storeInvalid);
  return {
    receipt: { plugin: pluginName, scope: 'user', context: options.scope, platform: options.platform, schema,
      existed: reset.existed, deleted: reset.deleted, resetDisposition: reset.resetDisposition,
      ...(reset.quarantineBasename ? { quarantineBasename: reset.quarantineBasename } : {}), removedKeys, effective,
      configWrite: 'succeeded', overallState: 'succeeded', apply: skippedApply(reset.existed ? 'notRequested' : 'noConfigChange'),
      otherProjectsMayRequireSync: reset.existed, warnings },
    wholeFileReset,
  };
}

export async function resetPluginConfigWithHelper(
  options: ResetPluginConfigWriteOptions,
): Promise<ResetPluginConfigWriteReceipt> {
  try {
    if (options.context) await resolveWorkContext({ cwd: options.cwd, context: options.context });
    assertSafePluginConfigSegment(options.pluginName);
    return await withAwHomeMutationLock({
      tracksWrites: true, env: options.env,
      token: options.awHomeMutationToken, signal: options.rebuildRuntime?.signal,
      action: async (awHomeMutationToken) => {
        await options.reviewPreflight?.();
        const layerError = options.plugin && options.apply
          ? await observeConfigLayerError({ ...options, plugin: options.plugin }) : undefined;
        let configCommitted = false;
        try {
          return await withConfigMutationSelection({ ...options, apply: options.apply && !layerError, awHomeMutationToken }, async (selection, commandOnly, authorization, handoff) => {
            const rebuildRuntime = {
              ...options.rebuildRuntime,
              awHomeMutationToken,
              referencePlugins: selection?.referencePlugins ?? options.rebuildRuntime?.referencePlugins,
            };
            const beforeWriteEpoch = awHomeMutationEpoch(awHomeMutationToken, 'all');
            const beforeInputEpoch = awHomeMutationEpoch(awHomeMutationToken, 'inputs');
            const { receipt: saved, wholeFileReset } = await resetPluginConfigWithHelperUnlocked({ ...options, scope: options.context ?? options.scope,
              apply: false, awHomeMutationToken, rebuildRuntime });
            configCommitted = true;
            const source = options.sourceId ?? options.plugin?.sourceId;
            if (source) {
              const warning = await syncAfterRecovery(
                {
                  cwd: options.cwd,
                  env: options.env,
                  signal: options.rebuildRuntime?.signal,
                  catalogReadScope: options.rebuildRuntime?.catalogReadScope,
                  operationContext: options.rebuildRuntime?.catalogOperationContext,
                  catalogSource: options.rebuildRuntime?.catalogSource,
                  plugin: options.plugin ?? undefined,
                  referencePlugins: rebuildRuntime.referencePlugins,
                  awHomeMutationToken,
                },
                source + '/' + options.pluginName,
                wholeFileReset ? 'all' : options.platform ?? 'common',
              );
              if (warning) saved.warnings.push(warning);
            }
            if (options.apply !== true) return saved;
            if (layerError) return { ...saved, overallState: 'partial', apply: configApplyLayerFailure(layerError) };
            if (!options.plugin) {
              const apply = unavailableApply('sourceUnavailable', 'source');
              const cause = configActiveAvailabilityError(options.pluginError);
              return { ...saved, overallState: 'partial', apply: cause ? { ...apply, error: { stage: 'source', ...cause } } : apply };
            }
            if (saved.apply.state === 'skipped' && saved.apply.reason === 'noConfigChange') return saved;
            if (selection?.skipReason) return { ...saved, apply: skippedApply(selection.skipReason) };
            if (commandOnly) {
              const apply = await commandOnly();
              return { ...saved, apply, overallState: apply.state === 'succeeded' ? 'succeeded' : 'partial' };
            }
            const applyOptions: ApplyPluginConfigOptions = {
              ...options,
              ...selection,
              ...authorization,
              expectedEvidence: undefined,
              plugin: options.plugin,
              rebuildRuntime,
              awHomeMutationToken,
            };
            const lockedPreparation = await tryCommitLockedConfigPreparation({
              applyOptions,
              handoff,
              token: awHomeMutationToken,
              beforeWriteEpoch,
              beforeInputEpoch,
            });
            const applied = await applyPluginConfig(applyOptions, lockedPreparation);
            return { ...saved, overallState: applied.overallState === 'succeeded' ? 'succeeded' : 'partial', apply: applied.apply };
          });
        } catch (error: unknown) {
          if (configCommitted && error instanceof Error) Object.assign(error, { configWrite: 'succeeded' });
          throw error;
        }
      },
    });
  } finally {
    if (options.preparedHandoff) await disposePluginConfigApply(options.preparedHandoff.prepared.plan);
  }
}

export async function describeResetAffectedFields(options: {
  platform?: PlatformTarget;
  context?: Scope;
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  pluginName: string;
  plugin?: PluginMeta | null;
  pluginError?: Error | null;
  scope: Scope;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  referencePlugins?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
}): Promise<ConfigReceiptFieldEntry[]> {
  try {
    const resolved = await resolveConfigRead({
      pluginName: options.pluginName,
      plugin: options.plugin,
      ...(options.pluginError ? { pluginError: options.pluginError } : {}),
      scope: options.scope,
      context: options.context,
      platform: options.platform,
      cwd: options.cwd,
      env: options.env,
      referencePlugins: options.referencePlugins,
      catalogSource: options.catalogSource,
      operationContext: options.operationContext,
      catalogReadScope: options.catalogReadScope,
    });
    return resolved.fields.map((field) => buildReceiptFieldEntry({
      key: field.key,
      title: field.title,
      kind: field.kind,
      reserved: field.reserved,
      action: 'reset',
      scope: 'user',
      platform: options.platform,
      valueState: field.valueState,
    }));
  } catch {
    const store = await readPluginConfigStore({
      ...(options.plugin?.sourceId ? {
        sourceId: options.plugin.sourceId,
        sourceIdentity: options.plugin.sourceIdentity,
        logicalIdentity: options.plugin.catalogLogicalIdentity,
      } : options.sourceId ? {
        sourceId: options.sourceId,
        sourceIdentity: options.sourceIdentity,
        logicalIdentity: options.logicalIdentity,
      } : {}),
      pluginName: options.pluginName,
      scope: 'user',
      platform: options.platform,
      cwd: options.cwd,
      env: options.env,
    });
    return collectRemovedConfigKeys(store.values).map((key) => buildReceiptFieldEntry({
      key,
      title: key,
      kind: 'manifest',
      reserved: false,
      action: 'reset',
      scope: 'user',
      platform: options.platform,
    }));
  }
}
