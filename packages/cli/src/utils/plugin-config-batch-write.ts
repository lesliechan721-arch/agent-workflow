import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import {
  hasConfigDrivenRendering, PLATFORM_TARGETS, type ConfigProfilePluginEntry, type PlatformTarget,
} from '@lesliechan721/aw-plugin-core/manifest';
import { observeIntent } from '../intent/intent-store.js';
import { recoveryHostPermissionEffects } from '../lifecycle/confirmation.js';
import { prepareRecovery } from '../lifecycle/operation.js';
import { readRecoveryStatus } from '../lifecycle/world-observer.js';
import type { Confirmation } from '../output/public-result.js';
import type { ConfigApplyResult, PluginMeta, Scope } from '../types.js';
import { handoffReviewedArtifactRenderResults } from './artifact-renderer.js';
import { withAwHomeMutationLock, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import type { CommandConfigSelection, CommandUpgradeCode } from './managed-command-materialization.js';
import type { NativeCliRunner } from './native-cli.js';
import { resolveCliPackageRoot } from './paths.js';
import { withProposedPluginConfigStores, withoutProposedPluginConfigStores, writePluginConfigEnvelopeAtomic } from './plugin-config.js';
import { commandOnlyCandidatesMatch, prepareConfigCommandPackages, type ConfigCommandApplyCandidate } from './plugin-config-command-apply.js';
import { discoverPluginConfigManagedCommandPackages } from './plugin-config-impact.js';
import { compareFields, ConfigProfileError, readConfigProfile, validateConfigProfileDocument } from './plugin-config-profiles.js';
import { resolvePluginConfigReferenceConsumers } from './plugin-config-references.js';
import {
  applyPluginConfig, configApplyPackageHook, ConfigApplyInterruptedError, deriveConfigApplyConfirmation, disposePluginConfigApply,
  type ApplyPluginConfigOptions, type PreparedPluginConfigApply,
} from './plugin-config-write.js';

type Frame =
  | { stage: 'preflight' | 'writing'; state: 'running' | 'completed' | 'failed' }
  | { stage: 'target'; target: PlatformTarget; state: 'pending' | 'running' | 'completed' | 'failed' | 'blocked'; message?: string };
export type ConfigProfileApplyProgressEvent = Frame & { event: 'progress'; protocol: 'aw.progress.v1'; operationId: string };
export interface ApplyPluginConfigBatchOptions {
  profileId?: string;
  plugins: Record<string, ConfigProfilePluginEntry>;
  context: Scope;
  mode: 'apply' | 'save-only' | 'apply-only';
  allowUpgradeSync?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  onProgress?: (event: ConfigProfileApplyProgressEvent) => void;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  nativeCliRunner?: NativeCliRunner;
  onBeforeStoreWrite?: (pluginId: string, index: number) => void | Promise<void>;
}

interface UpgradeBlocker {
  kind: 'plugin' | 'commandPackage';
  id: string;
  code: CommandUpgradeCode;
  installedVersion?: string;
  activeVersion?: string;
}
interface Problem { code: string; message: string }
export interface ConfigBatchResult {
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
  context: Scope;
  warnings: Problem[];
}

type SavedProfileOptions = Omit<ApplyPluginConfigBatchOptions, 'plugins' | 'onBeforeStoreWrite'> & {
  profileId: string;
  plugins?: never;
  onBeforeStoreWrite?: never;
};
type BatchOptions = ApplyPluginConfigBatchOptions | SavedProfileOptions;

type Joint = Awaited<ReturnType<typeof validateConfigProfileDocument>>;
const priority: CommandUpgradeCode[] = ['nativeToolSyncRequired', 'configApplyVersionMismatch', 'sourceContentMismatch'];

// Always start with the entire managed scope. A previous interrupted run may have
// already committed a provider store while all its installed consumers are stale.
async function selectConsumers(joint: Joint, env?: NodeJS.ProcessEnv) {
  const referencePlugins = [...joint.plugins.values()];
  const selections = new Map<string, CommandConfigSelection>();
  for (const [id, entry] of Object.entries(joint.document.plugins)) {
    const consumers = await resolvePluginConfigReferenceConsumers({ plugin: joint.plugins.get(id)!, plugins: referencePlugins, env });
    for (const plugin of consumers) {
      const previous = selections.get(plugin.pluginId!);
      const includeCommon = Boolean(previous?.includeCommon || entry.common);
      const platforms = PLATFORM_TARGETS.filter((target) => previous?.platforms.includes(target) || entry.platforms?.[target]);
      selections.set(plugin.pluginId!, { includeCommon, platforms, refreshRoutes: includeCommon });
    }
  }
  return { referencePlugins, selections, consumers: [...selections.keys()].map((id) => joint.plugins.get(id)!) };
}

function commandOnly(plugin: PluginMeta, entry?: ConfigProfilePluginEntry): boolean {
  const { manifest } = plugin;
  const command = manifest.command;
  if (!entry || !command?.runtimeConfig || command.mode !== 'static' || manifest.dependencies?.length
    || hasConfigDrivenRendering(manifest) || manifest.fragmentProviders) return false;
  return [entry.common, ...Object.values(entry.platforms ?? {})].every((patch) =>
    [...Object.keys(patch?.set ?? {}), ...patch?.unset ?? []].every((key) => command.runtimeConfig!.keys.includes(key)));
}

interface Preparation {
  entries: ConfigCommandApplyCandidate[];
  recovery?: PreparedPluginConfigApply;
  rebind?: () => Promise<PreparedPluginConfigApply['plan']>;
}

async function prepareBatch(options: BatchOptions, joint: Joint, apply: ApplyPluginConfigOptions,
  result: ConfigBatchResult, prepared: Preparation) {
  const { env = process.env, cwd, context, nativeCliRunner, allowUpgradeSync } = options;
  const { referencePlugins, consumers, selections } = await selectConsumers(joint, env);
  const commands = await discoverPluginConfigManagedCommandPackages({ ...apply, consumers, referencePlugins, env });
  result.blockers.push(...commands.errors);
  const entries = prepared.entries = await prepareConfigCommandPackages(apply, commands.packages, consumers, referencePlugins,
    { selections, allowUpgradeSync });
  const roots = new Set<string>();
  for (const scope of new Set<Scope>(['user', context])) {
    const intent = await observeIntent({ env, cwd, scope });
    if (intent.state === 'valid') for (const { pluginId } of intent.value.roots) roots.add(pluginId);
  }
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
  const hook = configApplyPackageHook(apply, entries, referencePlugins);
  const commandPackageEvidence = entries.map(({ evidence }) => evidence);
  const fast = consumers.every((plugin) => commandOnly(plugin, joint.document.plugins[plugin.pluginId!])
    && entries.some((entry) => entry.plugin === plugin && !entry.upgrade))
    && commandOnlyCandidatesMatch({ applyCommandPackages: commands.packages.map(({ packageId }) => packageId) },
      entries, { allowUnchanged: true });
  if (!fast) {
    const cliVersion: string = (await fs.readJson(path.join(resolveCliPackageRoot(), 'package.json'))).version;
    const selectors = [...selections.keys()];
    const status = await readRecoveryStatus({ cwd, env, context, cliVersion, plugins: selectors, nativeCliRunner });
    const exactTargets = status.existingTargets?.filter(({ pluginId, agent }) => {
      const selection = selections.get(pluginId);
      return selection && (selection.includeCommon || selection.platforms.includes(agent));
    });
    const packagePreparationCache = new Map(entries.flatMap(({ target, candidate }) =>
      candidate ? [[target.packageId, Promise.resolve(candidate)] as const] : []));
    const request = { context, scope: context, cwd, env, cliVersion, existingOnly: true, exactTargets, filterExactTargets: true };
    const runtime = { configApply: true, referencePlugins, nativeCliRunner, awHomeMutationToken: apply.awHomeMutationToken,
      scheduledCommandPackages: hook, packagePreparationCache };
    const plan = await prepareRecovery('sync', selectors, { ...request, dryRun: options.dryRun }, runtime);
    // Deployment fingerprints bind the raw bytes of committed stores. Rebind the
    // drivers to those bytes, keeping the reviewed renderer results and command candidates.
    prepared.rebind = () => prepareRecovery('sync', selectors, request, { ...runtime, prepareLockedExecution: true,
      preparedArtifactRenderResults: handoffReviewedArtifactRenderResults(plan.runtime.preparedArtifactRenderResults) });
    prepared.recovery = { plan, commandPackageEvidence, commandPackages: commands.packages, commandDiscoveryErrors: commands.errors,
      commandPackageReviews: commandPackageEvidence.flatMap(({ review }) => review ?? []),
      evidence: undefined, retainedLegacyTargets: [], retainedLegacyObservations: [] };
    const { receipt } = plan;
    result.blockers.push(...receipt.blockers, ...receipt.errors);
    result.warnings.push(...plan.warnings.map((message) => ({ code: 'configApplyWarning', message })));
    if (plan.blockExecution && !result.blockers.length) result.blockers.push({ code: 'configApplyBlocked', message: 'Check plugin status before applying.' });
    for (const target of receipt.targetResults) {
      if (target.satisfaction === 'unsupported' || target.satisfaction === 'excluded') continue;
      const { pluginId, agent, scope, blockers } = target;
      const observation = status.scopedObservations?.find((item) =>
        item.pluginId === pluginId && item.agent === agent && item.scope === scope);
      const installedVersion = observation?.installedVersion ?? target.installedVersion;
      const activeVersion = joint.plugins.get(pluginId)?.manifest.version ?? target.expectedVersion;
      const upgrade = installedVersion && activeVersion && installedVersion !== activeVersion;
      if (upgrade && !result.upgradeBlockers.some((entry) => entry.kind === 'plugin' && entry.id === pluginId
        && entry.installedVersion === installedVersion)) {
        result.upgradeBlockers.push({ kind: 'plugin', id: pluginId, code: 'configApplyVersionMismatch', activeVersion, installedVersion });
      }
      result.blockers.push(...blockers);
      const blockerCodes = blockers.map(({ code }) => code);
      if (upgrade && !allowUpgradeSync) blockerCodes.push('configApplyVersionMismatch');
      result.previewTargets.push({ pluginId, target: agent, scope, blockerCodes,
        action: blockerCodes.length ? 'blocked' : upgrade ? 'upgrade' : target.execution === 'no-op' ? 'no-op' : 'refresh' });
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

async function executeBatch(options: BatchOptions, token?: AwHomeMutationToken): Promise<ConfigBatchResult> {
  const { cwd, env, context, mode, profileId = 'batch', nativeCliRunner } = options;
  const operationId = randomUUID();
  const emit = (frame: Frame) => {
    try { options.onProgress?.({ ...frame, operationId, event: 'progress', protocol: 'aw.progress.v1' }); }
    catch { /* A disconnected observer cannot cancel an in-flight write. */ }
  };
  const result: ConfigBatchResult = { profileId, mode, operationId, context, warnings: [],
    configWrite: { state: 'notStarted', writtenPlugins: [], unchangedPlugins: [], unattemptedPlugins: [], failedPlugins: [] },
    previewTargets: [], previewCommandPackages: [], upgradeBlockers: [], blockers: [], confirmation: null,
    apply: { state: 'skipped', reason: 'notRequested', targetResults: [] } };
  const prepared: Preparation = { entries: [] };
  const write = result.configWrite;
  emit({ stage: 'preflight', state: 'running' });
  try {
    const document = options.plugins ? { id: profileId, name: profileId, schemaVersion: 1, plugins: options.plugins }
      : await readConfigProfile({ cwd, env, id: profileId });
    const joint = await validateConfigProfileDocument({ cwd, env, document });
    const changed = new Set((await compareFields(options, joint)).filter(({ kind }) => kind !== 'unchanged').map(({ pluginId }) => pluginId));
    if (mode === 'apply-only' && changed.size) throw new ConfigProfileError('profileDrifted', 'Saved values changed. Apply the full profile again.');
    const managed = [...joint.afterStores.values()].filter(({ pluginId }) => joint.document.plugins[pluginId]);
    const pending = managed.filter(({ pluginId }) => changed.has(pluginId));
    write.unchangedPlugins = managed.filter(({ pluginId }) => !changed.has(pluginId)).map(({ pluginId }) => pluginId);
    write.unattemptedPlugins = pending.map(({ pluginId }) => pluginId);
    const apply: ApplyPluginConfigOptions = { cwd, env, context, scope: 'user', nativeCliRunner,
      plugin: joint.plugins.get(managed[0]!.pluginId)!, awHomeMutationToken: token };
    const hook = mode === 'save-only' ? undefined : await withProposedPluginConfigStores(joint.afterStores,
      () => prepareBatch(options, joint, apply, result, prepared));
    emit({ stage: 'preflight', state: result.blockers.length ? 'failed' : 'completed' });
    if (!token || result.blockers.length) return result;

    if (mode !== 'apply-only') {
      emit({ stage: 'writing', state: 'running' });
      for (const [index, { pluginId, store, sourceIdentity }] of pending.entries()) {
        write.unattemptedPlugins.shift();
        try {
          await options.onBeforeStoreWrite?.(pluginId, index);
          const plugin = joint.plugins.get(pluginId)!;
          await writePluginConfigEnvelopeAtomic({ env, cwd, sourceId: plugin.sourceId!, pluginName: plugin.manifest.name, sourceIdentity,
            common: store.common ?? {}, platforms: store.platforms ?? {}, awHomeMutationToken: token });
          write.writtenPlugins.push(pluginId);
        } catch {
          write.state = 'partial';
          write.failedPlugins.push({ pluginId, code: 'configWriteFailed', message: `Check write access for ${pluginId} and reapply the full profile.` });
          emit({ stage: 'writing', state: 'failed' });
          return result;
        }
      }
      write.state = 'succeeded';
      emit({ stage: 'writing', state: 'completed' });
    }
    if (!hook) return result;
    const targets = new Set(result.previewTargets.map(({ target }) => target));
    const started = new Set<PlatformTarget>();
    for (const target of targets) emit({ stage: 'target', target, state: 'pending' });
    try {
      if (prepared.recovery) {
        const recovery = prepared.recovery;
        const expectedHostPermissionEffects = recoveryHostPermissionEffects(recovery.plan);
        // Both plans share staged command packages. Keep the reviewed plan alive
        // until applyPluginConfig has consumed and disposed the rebound plan.
        const rebound = await prepared.rebind!();
        result.apply = (await applyPluginConfig({ ...apply, expectedHostPermissionEffects, reviewedConfirmation: result.confirmation!,
          rebuildRuntime: { nativeCliRunner, onInstallTargetState({ platform }, state) {
            if (state !== 'running' || started.has(platform)) return;
            started.add(platform);
            emit({ stage: 'target', target: platform, state });
          } } }, { ...recovery, plan: rebound })).apply;
      } else {
        const commandResults = [];
        for (const target of hook.targets) commandResults.push(...await hook.execute(target.pluginId, target.scope, token, target.packageId));
        result.apply = { state: commandResults.every(({ state }) => state === 'completed') ? 'succeeded' : 'partial', targetResults: [], commandResults };
      }
    } catch (error) {
      result.apply = error instanceof ConfigApplyInterruptedError ? error.apply : { state: 'partial', targetResults: [],
        errors: [{ stage: 'apply', code: 'configApplyFailed', message: 'Check plugin status and retry with --apply-only.' }] };
    }
    for (const target of targets) {
      const outcomes = result.apply.targetResults.filter((entry) => entry.target.platform === target);
      const state = outcomes.some((entry) => entry.state === 'failed') ? 'failed'
        : outcomes.some((entry) => entry.errorCode) || !outcomes.length ? 'blocked' : 'completed';
      emit({ stage: 'target', target, state });
    }
    return result;
  } catch (error) {
    emit({ stage: 'preflight', state: 'failed' });
    if (options.plugins) throw error;
    result.blockers.push(error instanceof ConfigProfileError ? { code: error.code, message: error.message }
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
  return withoutProposedPluginConfigStores(() => options.dryRun ? executeBatch(options)
    : withAwHomeMutationLock({ env: options.env, action: (token) => executeBatch(options, token) }));
}
