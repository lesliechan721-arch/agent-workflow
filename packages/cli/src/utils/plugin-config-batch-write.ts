import { createOperationProgress, type OperationProgress, type OperationProgressFrame } from '../output/progress-jsonl.js';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import fs from 'fs-extra';
import {
  PLATFORM_TARGETS, type ConfigProfilePluginSnapshotV2, type PlatformTarget,
} from '@lesliechan721/aw-plugin-core/manifest';
import { portableStaticInputDigest } from '../portable/materializer.js';
import { recoveryHostPermissionEffects } from '../lifecycle/confirmation.js';
import { prepareRecovery } from '../lifecycle/operation.js';
import { readRecoveryStatus } from '../lifecycle/world-observer.js';
import type { Confirmation, NextAction } from '../output/public-result.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import type { CommandProducerResult, ConfigApplyResult, Scope } from '../types.js';
import { handoffReviewedArtifactRenderResults } from './artifact-renderer.js';
import { withAwHomeMutationLock, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import { ConfigLayerError } from './config-platforms.js';
import type { CommandConfigSelection, CommandUpgradeCode } from './managed-command-materialization.js';
import type { NativeCliRunner } from './native-cli.js';
import { resolveCliPackageRoot } from './paths.js';
import { withProposedPluginConfigStores, withoutProposedPluginConfigStores, writePluginConfigEnvelopeAtomic } from './plugin-config.js';
import { prepareConfigCommandPackages, type ConfigCommandApplyCandidate } from './plugin-config-command-apply.js';
import { discoverPluginConfigManagedCommandPackages } from './plugin-config-impact.js';
import {
  ConfigProfileError, prepareProfileAutoSync, prepareProfileMutation, validateConfigProfileDocument, validateMultiLayerPatch,
  type ProfileMutation,
} from './plugin-config-profiles.js';
import { resolvePluginConfigReferenceConsumers } from './plugin-config-references.js';
import {
  applyPluginConfig, configApplyPackageHook, ConfigApplyInterruptedError, deriveConfigApplyConfirmation, disposePluginConfigApply,
  type ApplyPluginConfigOptions, type PreparedPluginConfigApply,
} from './plugin-config-write.js';

export interface ApplyPluginConfigBatchOptions {
  profileId?: string;
  plugins: Record<string, ConfigProfilePluginSnapshotV2>;
  context: Scope;
  mode: 'apply' | 'save-only' | 'apply-only';
  allowUpgradeSync?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  progress?: OperationProgress;
  onProgress?: (event: OperationProgressFrame) => void;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  nativeCliRunner?: NativeCliRunner;
  onBeforeStoreWrite?: (pluginId: string, index: number) => void | Promise<void>;
}

interface UpgradeBlocker {
  syncRootPluginIds?: string[];
  kind: 'plugin' | 'commandPackage';
  id: string;
  code: CommandUpgradeCode;
  installedVersion?: string;
  activeVersion?: string;
}
interface Problem { code: string; message: string }
export interface ConfigBatchResult {
  profile?: Awaited<ReturnType<typeof prepareProfileMutation>>['details'];
  dryRun?: boolean;
  operationId: string;
  profileId: string;
  mode: ApplyPluginConfigBatchOptions['mode'];
  configWrite: {
    state: 'notStarted' | 'succeeded' | 'partial' | 'failed';
    writtenPlugins: string[];
    unchangedPlugins: string[];
    unattemptedPlugins: string[];
    failedPlugins: (Problem & { pluginId: string })[];
  };
  previewTargets: Array<{ pluginId: string; target: PlatformTarget; scope: Scope;
    action: 'refresh' | 'upgrade' | 'no-op' | 'blocked'; blockerCodes: string[] }>;
  previewCommandPackages: Array<{ packageId: string; selector: string; pluginId: string; hasPluginIntent: boolean;
    platforms: PlatformTarget[]; includeCommon: boolean; action: 'update' | 'upgrade' | 'no-op' | 'blocked'; blockerCodes: string[] }>;
  apply: ConfigApplyResult;
  upgradeBlockers: UpgradeBlocker[];
  confirmation: Confirmation | null;
  blockers: Problem[];
  nextActions?: NextAction[];
  context: Scope;
  warnings: Problem[];
}

type SavedProfileOptions = Omit<ApplyPluginConfigBatchOptions, 'plugins' | 'onBeforeStoreWrite'> & {
  profileId: string;
  mutation?: ProfileMutation;
  plugins?: never;
  onBeforeStoreWrite?: never;
};
type PatchOptions = Omit<ApplyPluginConfigBatchOptions, 'dryRun' | 'plugins' | 'profileId' | 'onBeforeStoreWrite' | 'mode'> & {
  patch: Parameters<typeof validateMultiLayerPatch>[0];
  mode: 'apply' | 'save-only';
  scriptTimeoutMs?: number;
  plugins?: never;
  profileId?: never;
  onBeforeStoreWrite?: never;
} & (
  | { dryRun: true; awHomeMutationToken?: never }
  | { dryRun?: false; awHomeMutationToken: AwHomeMutationToken }
);
type BatchOptions = ApplyPluginConfigBatchOptions | SavedProfileOptions | PatchOptions;

type Joint = Awaited<ReturnType<typeof validateConfigProfileDocument>>;
const priority: CommandUpgradeCode[] = ['nativeToolSyncRequired', 'configApplyVersionMismatch', 'sourceContentMismatch'];

// Always start with the entire managed scope. A previous interrupted run may have
// already committed a provider store while all its installed consumers are stale.
async function selectConsumers(joint: Joint, env?: NodeJS.ProcessEnv) {
  const referencePlugins = [...joint.plugins.values()];
  const selections = new Map<string, CommandConfigSelection>();
  for (const [id, layers] of joint.layers) {
    const consumers = await resolvePluginConfigReferenceConsumers({ plugin: joint.plugins.get(id)!, plugins: referencePlugins, env });
    for (const plugin of consumers) {
      const previous = selections.get(plugin.pluginId!);
      const includeCommon = Boolean(previous?.includeCommon || layers.includes('common'));
      const platforms = PLATFORM_TARGETS.filter((target) => previous?.platforms.includes(target) || layers.includes(target));
      selections.set(plugin.pluginId!, { includeCommon, platforms, refreshRoutes: includeCommon });
    }
  }
  return { referencePlugins, selections, consumers: [...selections.keys()].map((id) => joint.plugins.get(id)!) };
}

interface Preparation {
  entries: ConfigCommandApplyCandidate[];
  recovery?: PreparedPluginConfigApply;
  rebind?: () => Promise<PreparedPluginConfigApply['plan']>;
}

async function prepareBatch(options: BatchOptions, joint: Joint, apply: ApplyPluginConfigOptions,
  result: ConfigBatchResult, prepared: Preparation) {
  const { env = process.env, cwd, context, nativeCliRunner, allowUpgradeSync, signal } = options;
  const { referencePlugins, consumers, selections } = await selectConsumers(joint, env);
  const commands = await discoverPluginConfigManagedCommandPackages({ ...apply, consumers, referencePlugins, env });
  result.blockers.push(...commands.errors);
  const entries = prepared.entries = await prepareConfigCommandPackages(apply, commands.packages, consumers, referencePlugins,
    { selections, allowUpgradeSync });
  const cliVersion: string = (await fs.readJson(path.join(resolveCliPackageRoot(), 'package.json'))).version;
  const selectors = [...selections.keys()];
  const status = await readRecoveryStatus({ cwd, env, context, cliVersion, plugins: selectors, nativeCliRunner, signal });
  const roots = new Set(status.declaredRoots?.map(({ pluginId }) => pluginId));
  for (const { target, plugin, evidence, candidate, upgrade } of entries) {
    const id = plugin.pluginId!;
    const selection = selections.get(id)!;
    if (upgrade) result.upgradeBlockers.push({ kind: 'commandPackage', id: target.packageId, code: upgrade.reason,
      installedVersion: upgrade.installedVersion, activeVersion: plugin.manifest.version });
    if (evidence.blocker && (!upgrade || allowUpgradeSync)) result.blockers.push(evidence.blocker);
    result.previewCommandPackages.push({ packageId: target.packageId, selector: id, pluginId: id, hasPluginIntent: roots.has(id),
      platforms: candidate ? [...candidate.runtimeConfigEvidence.keys()].filter((p) => p !== null)
        : target.runtimeConfigPlatforms.filter((p) => selection.platforms.includes(p) || selection.includeCommon),
      includeCommon: selection.includeCommon, action: evidence.blocker ? 'blocked' : upgrade ? 'upgrade' : evidence.keepRevision ? 'no-op' : 'update',
      blockerCodes: evidence.blocker ? [upgrade && !allowUpgradeSync ? upgrade.reason : evidence.blocker.code] : [] });
  }
  const packages = configApplyPackageHook(apply, entries, referencePlugins);
  const hook: typeof packages = { ...packages, async execute(...args) {
    signal?.throwIfAborted();
    // A package can start before the first host target, including in a joint plan.
    if (result.apply.state === 'skipped') result.apply = { state: 'partial', targetResults: [] };
    const step = { stage: 'deliver' as const, pluginId: args[0], detailKey: 'command-package' };
    options.progress?.emit({ ...step, status: 'running' });
    try {
      const results = await packages.execute(...args);
      const failure = results.find(item => item.state !== 'completed');
      options.progress?.emit(failure || !results.length
        ? { ...step, status: 'failed', reasonCode: failure?.errors[0]?.code ?? 'commandPackageApplyFailed' }
        : { ...step, status: 'done' });
      return results;
    } catch (error) {
      options.progress?.emit({ ...step, status: 'failed', reasonCode: 'commandPackageApplyFailed' });
      throw error;
    }
  } };
  const commandPackageEvidence = entries.map(({ evidence }) => evidence);
  const exactTargets = status.existingTargets?.filter(({ pluginId, agent }) => {
    const selection = selections.get(pluginId);
    return selection && (selection.includeCommon || selection.platforms.includes(agent));
  });
  // Uninstalled plugins need no host recovery. Standalone packages have their own review.
  const standalone = !exactTargets?.length && consumers.every((plugin) =>
    plugin.manifest.kind === 'command' || !roots.has(plugin.pluginId!));
  if (!standalone) {
    const packagePreparationCache = new Map(entries.flatMap(({ target, candidate }) =>
      candidate ? [[target.packageId, Promise.resolve(candidate)] as const] : []));
    const request = { context, scope: context, cwd, env, signal, cliVersion, scriptTimeoutMs: apply.rebuildRuntime?.scriptTimeoutMs, existingOnly: true, exactTargets, filterExactTargets: true };
    const runtime = { configApply: true, scriptTimeoutMs: request.scriptTimeoutMs, referencePlugins, nativeCliRunner, signal, awHomeMutationToken: apply.awHomeMutationToken,
      scheduledCommandPackages: hook, packagePreparationCache };
    const plan = await prepareRecovery('sync', selectors, { ...request, dryRun: options.dryRun }, runtime);
    // Deployment fingerprints bind the raw bytes of committed stores. Rebind the
    // drivers to those bytes, keeping the reviewed renderer results and command candidates.
    prepared.rebind = () => prepareRecovery('sync', selectors, request, { ...runtime, prepareLockedExecution: true,
      preparedArtifactRenderResults: handoffReviewedArtifactRenderResults(plan.runtime.preparedArtifactRenderResults, signal) });
    prepared.recovery = { plan, commandPackageEvidence, commandPackages: commands.packages, commandDiscoveryErrors: commands.errors,
      commandPackageReviews: commandPackageEvidence.flatMap(({ review }) => review ?? []),
      evidence: undefined, retainedLegacyTargets: [], retainedLegacyObservations: [] };
    const { receipt } = plan;
    result.blockers.push(...receipt.blockers, ...receipt.errors);
    result.warnings.push(...plan.warnings.map((message) => ({ code: 'configApplyWarning', message })));
    if (plan.blockExecution && !result.blockers.length) result.blockers.push({ code: 'configApplyBlocked', message: 'Check plugin status before applying.' });
    const { providerKey } = await import('../lifecycle/bound-graph.js');
    const { platformPlacementPolicy } = await import('../lifecycle/platform-policy.js');
    const syncRoots = (id: string, agent: PlatformTarget, scope: Scope) => {
      const provider = status.boundGraph?.providers.get(providerKey(agent, scope, id))
        ?? (scope === 'project' && platformPlacementPolicy(agent).packageLayout === 'shared-user-package'
          ? status.boundGraph?.providers.get(providerKey(agent, 'user', id)) : undefined);
      const scopedRoots = (status.declaredRoots ?? []).filter((root) => root.scope === scope).map((root) => root.pluginId);
      const ids = provider?.declaredConsumers.map(({ rootPluginId }) => rootPluginId) ?? [];
      if (scopedRoots.includes(id)) ids.push(id);
      return status.boundGraph || ids.length ? ids : scopedRoots;
    };
    const targets = receipt.targetResults.filter(({ satisfaction }) => satisfaction !== 'unsupported' && satisfaction !== 'excluded');
    // Recovery may omit a no-op target when rendering the new source produces identical bytes.
    const observed = exactTargets?.filter((item) => !targets.some((target) => target.pluginId === item.pluginId
      && target.scope === item.scope && target.agent === item.agent)) ?? [];
    for (const target of [...targets, ...observed]) {
      const { pluginId, agent, scope } = target;
      const observation = status.scopedObservations?.find((item) =>
        item.pluginId === pluginId && item.agent === agent && item.scope === scope);
      const planned = 'execution' in target ? target : undefined;
      const installedVersion = observation?.installedVersion ?? planned?.installedVersion;
      const activeVersion = joint.plugins.get(pluginId)?.manifest.version ?? planned?.expectedVersion;
      const activeDigest = joint.sourceContentDigests.get(pluginId);
      const installedDigest = observation?.installedSourceContentDigest;
      const sourceChanged = activeDigest && (installedDigest ? installedDigest !== activeDigest
        : observation?.installedStaticInputDigest && observation.installedStaticInputDigest !== portableStaticInputDigest(activeDigest, agent, scope, true));
      const upgrade = installedVersion && activeVersion && installedVersion !== activeVersion ? 'configApplyVersionMismatch'
        : sourceChanged ? 'sourceContentMismatch' : undefined;
      if (!planned && !upgrade) continue;
      if (upgrade) {
        const existing = result.upgradeBlockers.find((entry) => entry.kind === 'plugin' && entry.id === pluginId
          && entry.installedVersion === installedVersion && entry.code === upgrade);
        const syncRootPluginIds = [...new Set([...(existing?.syncRootPluginIds ?? []), ...syncRoots(pluginId, agent, scope)])].sort();
        if (existing) existing.syncRootPluginIds = syncRootPluginIds;
        else result.upgradeBlockers.push({ kind: 'plugin', id: pluginId, code: upgrade, activeVersion, installedVersion, syncRootPluginIds });
      }
      const blockers = planned?.blockers ?? [];
      result.blockers.push(...blockers);
      const blockerCodes = new Set(blockers.map(({ code }) => code));
      if (upgrade && !allowUpgradeSync) blockerCodes.add(upgrade);
      result.previewTargets.push({ pluginId, target: agent, scope, blockerCodes: [...blockerCodes],
        action: blockerCodes.size ? 'blocked' : upgrade ? 'upgrade' : planned?.execution === 'no-op' ? 'no-op' : 'refresh' });
    }
  }
  const confirmation = deriveConfigApplyConfirmation({ ...apply, yes: options.yes }, prepared.recovery, { commandPackageEvidence });
  result.upgradeBlockers.sort((a, b) => priority.indexOf(a.code) - priority.indexOf(b.code));
  if (allowUpgradeSync) {
    for (const { id, kind, installedVersion, activeVersion } of result.upgradeBlockers) {
      const pluginId = kind === 'plugin' ? id : result.previewCommandPackages.find(({ packageId }) => packageId === id)!.pluginId;
      confirmation.effects.push({ code: kind === 'plugin' ? 'upgradePlugin' : 'upgradeCommandPackage',
        message: `Upgrade ${kind === 'plugin' ? 'plugin' : 'shared command package'} ${pluginId} before refreshing.`,
        impact: 'shared', subject: { pluginId }, versionChange: { from: installedVersion, to: activeVersion } });
    }
  } else {
    result.blockers.unshift(...result.upgradeBlockers.map(({ code, id }) => ({
      code, message: `Sync ${id} first or review this profile with --sync.`,
    })));
  }
  result.confirmation = { ...confirmation, required: confirmation.effects.length > 0 };
  if (!options.dryRun && !result.blockers.length && result.confirmation.required && !options.yes) {
    result.blockers.push({ code: 'confirmationRequired', message: 'Review the changes and repeat with --yes.' });
  }
  return hook;
}

async function executeBatch(options: BatchOptions, result: ConfigBatchResult, progress: OperationProgress, token?: AwHomeMutationToken): Promise<ConfigBatchResult> {
  const { cwd, env, nativeCliRunner, signal } = options;
  const { context, mode, profileId } = result;
  const { emit } = progress;
  const prepared: Preparation = { entries: [] };
  const write = result.configWrite;
  let stage: OperationProgressFrame['stage'] = 'preflight';
  try {
    signal?.throwIfAborted();
    let joint: Joint;
    let commit: ((token: AwHomeMutationToken) => Promise<void>) | undefined;
    let fileOnly = false;
    let effect: 'replaceConfigProfile' | 'pruneConfigProfile' | undefined;
    if ('patch' in options) {
      joint = await validateMultiLayerPatch(options.patch);
      commit = await prepareProfileAutoSync(
        {
          ...options,
          catalogReadScope: options.patch.catalogReadScope,
          operationContext: options.patch.operationContext,
          plugin: joint.plugins.get(options.patch.pluginId),
        },
        options.patch.pluginId,
      );
    } else if (options.plugins) {
      joint = await validateConfigProfileDocument({ cwd, env, signal, document:
        { id: profileId, name: profileId, schemaVersion: 2, plugins: options.plugins } });
    } else {
      const mutation = options.mutation ?? { kind: 'apply' };
      const plan = await prepareProfileMutation(options, profileId, mutation, mode === 'apply-only');
      joint = plan.joint;
      commit = plan.commit;
      fileOnly = !plan.writesStores;
      if (mutation.kind !== 'apply') result.profile = plan.details;
      if (plan.problem) result.blockers.push({ code: plan.problem.code, message: plan.problem.message });
      if (mode !== 'apply-only') {
        if (mutation.kind === 'prune') {
          if (plan.details.removedIssues?.length) effect = 'pruneConfigProfile';
          else result.confirmation = { required: false, provided: options.yes === true, effects: [] };
        } else if (mutation.kind === 'update' || mutation.kind === 'edit' && !fileOnly) effect = 'replaceConfigProfile';
      }
    }
    const managed = fileOnly || result.blockers.length ? [] : [...joint.afterStores.values()].filter(({ pluginId }) => joint.layers.has(pluginId));
    const changed = new Set(managed.filter(({ store }) => {
      const before = joint.beforeStores.get(store.path)!.store;
      return !isDeepStrictEqual(before.common ?? {}, store.common ?? {})
        || !isDeepStrictEqual(before.platforms ?? {}, store.platforms ?? {});
    }).map(({ pluginId }) => pluginId));
    if (mode === 'apply-only' && changed.size) throw new ConfigProfileError('profileDrifted', 'Saved values changed. Apply the full profile again.');
    const pending = managed.filter(({ pluginId }) => changed.has(pluginId));
    write.unchangedPlugins = managed.filter(({ pluginId }) => !changed.has(pluginId)).map(({ pluginId }) => pluginId);
    write.unattemptedPlugins = pending.map(({ pluginId }) => pluginId);
    const refresh = managed.find(({ pluginId }) => joint.layers.get(pluginId)?.length);
    if ('patch' in options && mode === 'apply' && !refresh && !result.blockers.length) {
      result.apply = { state: 'skipped', reason: 'noEffectiveConfigChange', targetResults: [] };
    }
    const apply: ApplyPluginConfigOptions | undefined = refresh ? { cwd, env, context, scope: 'user', nativeCliRunner, rebuildRuntime: { signal, nativeCliRunner, scriptTimeoutMs: 'patch' in options ? options.scriptTimeoutMs : undefined },
      plugin: joint.plugins.get(refresh.pluginId)!, awHomeMutationToken: token } : undefined;
    const hook = !apply || mode === 'save-only' ? undefined : await withProposedPluginConfigStores(joint.afterStores,
      () => prepareBatch({ ...options, progress }, joint, apply, result, prepared));
    if (effect) {
      result.confirmation = { required: true, provided: options.yes === true, effects: [...result.confirmation?.effects ?? [],
        { code: effect, impact: 'user-wide', message: effect === 'pruneConfigProfile'
          ? `Remove obsolete or invalid settings from ${profileId}${fileOnly ? '' : ' and clear affected local overrides'}.`
          : fileOnly
          ? `Replace the saved profile ${profileId}.` : `Replace ${profileId} and the local non-sensitive settings.` }] };
      if (!options.dryRun && !options.yes && !result.blockers.length) {
        result.blockers.push({ code: 'confirmationRequired', message: 'Review the changes and repeat with --yes.' });
      }
    }
    signal?.throwIfAborted();
    emit({ stage, status: result.blockers.length ? 'blocked' : 'done' });
    if (!token || result.blockers.length) return result;
    progress.begin([
      ...pending.map(({ pluginId }) => ({ stage: 'config-write' as const, pluginId })),
      ...result.previewTargets.map(({ pluginId, target, scope }) => ({ stage: 'deliver' as const, pluginId, target, scope })),
      ...result.previewCommandPackages.map(({ pluginId }) => ({ stage: 'deliver' as const, pluginId, detailKey: 'command-package' })),
    ]);

    if (mode !== 'apply-only') {
      stage = 'config-write';
      for (const [index, { pluginId, store, sourceIdentity }] of pending.entries()) {
        signal?.throwIfAborted();
        try {
          emit({ stage, pluginId, status: 'running' });
          await options.onBeforeStoreWrite?.(pluginId, index);
          signal?.throwIfAborted();
          const plugin = joint.plugins.get(pluginId)!;
          await writePluginConfigEnvelopeAtomic({ env, cwd, sourceId: plugin.sourceId!, pluginName: plugin.manifest.name, sourceIdentity,
            common: store.common ?? {}, platforms: store.platforms ?? {}, awHomeMutationToken: token });
          emit({ stage, pluginId, status: 'done' });
          write.writtenPlugins.push(pluginId);
          write.unattemptedPlugins.shift();
        } catch (error) {
          if (recoveryInterruptionCode(error, signal)) throw error;
          write.unattemptedPlugins.shift();
          write.state = write.writtenPlugins.length > 0 ? 'partial' : 'failed';
          write.failedPlugins.push({ pluginId, code: 'configWriteFailed', message: `Check write access for ${pluginId} and reapply the full profile.` });
          emit({ stage, pluginId, status: 'failed', reasonCode: 'configWriteFailed' });
          progress.settlePending('configWriteFailed');
          return result;
        }
      }
      try {
        await commit?.(token);
      } catch {
        write.state = write.writtenPlugins.length ? 'partial' : 'failed';
        result.blockers.push({ code: 'profileWriteFailed', message: 'Check profile file permissions, then repeat the original operation.' });
        progress.settlePending('profileWriteFailed');
        return result;
      }
      if (!fileOnly) write.state = 'succeeded';
    }
    if (!hook || !apply) return result;
    stage = 'deliver';
    let started = false;
    try {
      signal?.throwIfAborted();
      if (prepared.recovery) {
        const recovery = prepared.recovery;
        const expectedHostPermissionEffects = recoveryHostPermissionEffects(recovery.plan);
        // Both plans share staged command packages. Keep the reviewed plan alive
        // until applyPluginConfig has consumed and disposed the rebound plan.
        const rebound = await prepared.rebind!();
        result.apply = (await applyPluginConfig({ ...apply, expectedHostPermissionEffects, reviewedConfirmation: result.confirmation!,
          rebuildRuntime: { ...apply.rebuildRuntime, onInstallTargetState(identity, state, reasonCode) {
            if (state === 'running') started = true;
            progress.onInstallTargetState(identity, state, reasonCode);
          } } }, { ...recovery, plan: rebound })).apply;
      } else {
        const commandResults: CommandProducerResult[] = [];
        for (const target of hook.targets) {
          commandResults.push(...await hook.execute(target.pluginId, target.scope, token, target.packageId));
          result.apply = { state: 'partial', targetResults: [], commandResults };
        }
        if (commandResults.every(({ state }) => state === 'completed')) result.apply = { state: 'succeeded', targetResults: [], commandResults };
      }
    } catch (error) {
      if (recoveryInterruptionCode(error, signal)) {
        if (write.state === 'succeeded' || started || result.apply.state === 'partial') {
          if (error instanceof ConfigApplyInterruptedError) result.apply = error.apply;
          else if (result.apply.state === 'skipped') result.apply = { state: 'partial', targetResults: [] };
        }
        throw error;
      }
      result.apply = { state: 'partial', targetResults: [],
        errors: [{ stage: 'apply', code: 'configApplyFailed', message: 'Check plugin status and retry with --apply-only.' }] };
    }
    progress.settlePending('configApplyBlocked');
    return result;
  } catch (error) {
    progress.settlePending(recoveryInterruptionCode(error, signal) ?? 'configApplyFailed');
    emit({ stage, status: 'failed' });
    if (recoveryInterruptionCode(error, signal)) throw error;
    if (options.plugins || 'patch' in options) throw error;
    if (error instanceof ConfigLayerError) result.nextActions = error.nextActions;
    result.blockers.push(error instanceof ConfigLayerError || error instanceof ConfigProfileError ? { code: error.code, message: error.message }
      : { code: 'profilePreflightFailed', message: 'Check the profile, Active Catalog and installed outputs, then retry.' });
    return result;
  } finally {
    try {
      if (prepared.recovery) await disposePluginConfigApply(prepared.recovery.plan);
    } finally {
      await Promise.all(prepared.entries.map(({ candidate }) => candidate?.cleanup()));
    }
  }
}

export async function applyPluginConfigBatch(options: BatchOptions): Promise<ConfigBatchResult> {
  const { profileId = 'batch', mode, context, env, signal } = options;
  const progress = options.progress ?? createOperationProgress('patch' in options ? 'config' : 'profile', options.onProgress);
  const result: ConfigBatchResult = { profileId, mode, operationId: progress.operationId, context, warnings: [], ...(options.dryRun && { dryRun: true }),
    configWrite: { state: 'notStarted', writtenPlugins: [], unchangedPlugins: [], unattemptedPlugins: [], failedPlugins: [] },
    previewTargets: [], previewCommandPackages: [], upgradeBlockers: [], blockers: [], confirmation: null,
    apply: { state: 'skipped', reason: 'notRequested', targetResults: [] } };
  try {
    return await withoutProposedPluginConfigStores(() => options.dryRun ? executeBatch(options, result, progress)
      : withAwHomeMutationLock({ env, signal, token: 'patch' in options ? options.awHomeMutationToken : undefined,
        action: (token) => executeBatch(options, result, progress, token) }));
  } catch (error) {
    const code = recoveryInterruptionCode(error, signal);
    if (!code) throw error;
    const write = result.configWrite;
    if (write.state === 'notStarted' && write.writtenPlugins.length) write.state = 'partial';
    if (write.state === 'notStarted' && result.apply.state === 'skipped') result.confirmation = null;
    result.blockers.push({ code, message: code === 'processCleanupUnconfirmed'
      ? 'Process cleanup could not be confirmed.' : 'The command was interrupted. Completed changes are retained in the result.' });
    return result;
  }
}
