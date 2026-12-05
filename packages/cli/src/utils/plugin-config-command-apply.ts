import { describeManagedCommandRouteReview, describeManagedCommandRuntimeConfigChanges } from '../output/managed-command-review-text.js';
import { canonicalizeIdentityValue, getManagedCommandInvocationSelectors, selectPluginConfigProfile, type PlatformName } from '@lesliechan721/aw-plugin-core/manifest';

import type { CommandProducerResult, PluginMeta } from '../types.js';
import { observePreferences } from '../intent/deployment-preferences.js';
import { resolveActiveConfigPlatforms } from './config-platforms.js';
import {
  inspectManagedCommandRouteChanges, reviewInvocationPlatforms,
  type ManagedCommandRouteReview,
} from './managed-command-cli-review.js';
import {
  inspectManagedCommandConfigApply,
  prepareManagedCommandPackage, verifyPreparedManagedCommandPackage,
  type PreparedManagedCommandPackage,
} from './managed-command-materialization.js';
import type { AwHomeMutationToken } from './aw-home-mutation-lock.js';
import { calculateManagedCommandResourceDigest } from './managed-command-closure.js';
import { ManagedCommandError, managedCommandDiagnostic, captureManagedCommandPackageEvidence, readManagedCommandPackageView } from './managed-command-store.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import {
  coercePluginConfigUpdates,
  readPluginConfigStore,
  replacePluginConfigStoreLayer,
  resolveEffectivePluginConfigFromStores,
} from './plugin-config.js';
import { pluginConfigHasExternalReferences, resolvePluginConfigReferenceContext } from './plugin-config-references.js';
import type { ConfigCommandPackage, PluginConfigImpactMutation, ConfigMutationApplySelection } from './plugin-config-impact.js';
import type { ApplyPluginConfigOptions } from './plugin-config-write.js';

export interface ConfigCommandPackageReview extends ManagedCommandRouteReview {
  selector: string;
  runtimeConfigChanges: PreparedManagedCommandPackage['runtimeConfigChanges'];
}

export interface ConfigCommandPackageEvidence {
  packageId: string;
  keepRevision?: true;
  preApply?: true;
  expectedPackage?: PreparedManagedCommandPackage['expectedPackage'];
  record?: PreparedManagedCommandPackage['record'];
  resourceDigest?: string;
  blocker?: ReturnType<typeof managedCommandDiagnostic>;
  review?: ConfigCommandPackageReview;
}

export interface ConfigCommandApplyCandidate {
  plugin: PluginMeta;
  target: ConfigCommandPackage;
  candidate?: PreparedManagedCommandPackage;
  evidence: ConfigCommandPackageEvidence;
}

/** A static package staged by the CLI while it holds the same mutation lock as the writer. */
export interface LockedConfigCommandCandidates {
  token: AwHomeMutationToken;
  entries: ConfigCommandApplyCandidate[];
}

export function describeConfigCommandPackageReviews(reviews: readonly ConfigCommandPackageReview[]): string[] {
  return reviews.flatMap((review) => [
    ...describeManagedCommandRouteReview(review),
    ...describeManagedCommandRuntimeConfigChanges(review.runtimeConfigChanges)
      .map((change) => `${review.selector} — ${change}`),
  ]);
}

const packageSelector = (target: ConfigCommandPackage) => `${target.producer.sourceId}/${target.producer.pluginName}`;

export async function inspectConfigCommandPackageReview(
  options: ApplyPluginConfigOptions, target: ConfigCommandPackage, candidate: PreparedManagedCommandPackage,
): Promise<ConfigCommandPackageReview> {
  const selector = packageSelector(target);
  const routeReview = await inspectManagedCommandRouteChanges({ selector,
    before: candidate.previous?.record.routes, beforePlatforms: reviewInvocationPlatforms(candidate.previous?.record), after: candidate.record.routes, afterPlatforms: reviewInvocationPlatforms(candidate.record), cwd: options.cwd,
    env: options.env ?? process.env, userOnly: (options.context ?? options.scope) === 'user' });
  return { ...routeReview, selector, runtimeConfigChanges: candidate.runtimeConfigChanges };
}

export function configPackageResult(
  target: ConfigCommandPackage, errors: CommandProducerResult['errors'], candidate?: PreparedManagedCommandPackage,
  published?: { errors: ReturnType<typeof managedCommandDiagnostic>[]; recoveryActions: string[] },
): CommandProducerResult {
  const { packageId, producer } = target;
  const selector = packageSelector(target);
  const record = published ? candidate?.record : candidate?.previous?.record;
  const routes = record?.routes;
  const subcommands = routes?.subcommands.map(({ name }) => name) ?? target.subcommands ?? [];
  const hasFallback = routes ? routes.fallback !== undefined : target.hasFallback ?? false;
  const invocationSelectors = getManagedCommandInvocationSelectors(selector,
    record ? record.runtimeConfigScope === 'platform' : target.requiresPlatformContext ?? null,
    record?.runtimeConfigPlatforms ?? target.runtimeConfigPlatforms);
  return { producer, packageId, selector, action: published ? 'updated' : 'unchanged',
    availability: routes ? subcommands.length || hasFallback ? 'ready' : 'empty' : target.availability ?? 'unavailable',
    subcommands, hasFallback, invocationSelectors, state: published ? published.errors.length ? 'partial' : 'completed' : errors.length ? 'failed' : 'completed',
    errors: published?.errors ?? errors,
    recoveryActions: published?.recoveryActions
      ?? (errors.length ? [`aw plugin sync ${selector}`, `aw command package sync ${selector}`] : []) };
}

/** Project a single saved User profile for lifecycle and managed-command preparation. */
export async function proposeConfigMutationStore(options: ApplyPluginConfigOptions & { mutation: PluginConfigImpactMutation }) {
  const plugin = options.plugin;
  const user = await readPluginConfigStore({ sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity,
    logicalIdentity: plugin.catalogLogicalIdentity, pluginName: plugin.manifest.name,
    cwd: options.cwd, env: options.env, scope: 'user', platform: options.platform });
  if (options.mutation.kind === 'reset') {
    return replacePluginConfigStoreLayer(user.state === 'invalid'
      ? { ...user, values: {}, common: {}, platforms: {}, state: 'missing', issues: [] }
      : user, {}, options.platform);
  }
  // A patch cannot replace a damaged document. Keep the live error visible so
  // Review can still discover the installed outputs and their script scope.
  if (user.state === 'invalid') return user;
  const schema = plugin.manifest.config ? selectPluginConfigProfile(plugin.manifest.config, options.platform).fields : undefined;
  const values = { ...user.values };
  for (const key of options.mutation.removeKeys ?? []) delete values[key];
  if (schema) Object.assign(values, await coercePluginConfigUpdates({ schema,
    updates: options.mutation.updates ?? {}, cwd: options.cwd }));
  return replacePluginConfigStoreLayer(user, values, options.platform);
}

/** Read the proposed Store document in memory while preparing a save-and-apply Review. */
function createMutationConfigReader(options: ApplyPluginConfigOptions & {
  mutation: PluginConfigImpactMutation;
}, referencePlugins: readonly PluginMeta[]) {
  const env = options.env ?? process.env;
  const commonOptions = { cwd: options.cwd, env };
  const identity = (plugin: PluginMeta) => ({ sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity,
    logicalIdentity: plugin.catalogLogicalIdentity, pluginName: plugin.manifest.name });
  let candidateStore: ReturnType<typeof proposeConfigMutationStore> | undefined;

  return (plugin: PluginMeta) => async (platform?: PlatformName) => {
    const candidate = await (candidateStore ??= proposeConfigMutationStore(options));
    const { manifest } = plugin;
    const user = plugin.manifest.name === options.plugin.manifest.name ? candidate
      : await readPluginConfigStore({ ...identity(plugin), ...commonOptions, scope: 'user', platform });
    const references = pluginConfigHasExternalReferences(manifest)
      ? await resolvePluginConfigReferenceContext({ ...identity(plugin), ...commonOptions,
        manifest, scope: 'user', platform, plugins: referencePlugins,
        storeOverrides: new Map([[options.plugin.manifest.name, { user: candidate }]]) })
      : undefined;
    return resolveEffectivePluginConfigFromStores({ manifest, platform, targetScope: 'user', projectRoot: '',
      stores: { user }, referenceContext: references?.context, referenceEvidence: references?.evidence });
  };
}

export async function prepareConfigCommandPackages(options: ApplyPluginConfigOptions, targets: readonly ConfigCommandPackage[],
  plugins: readonly PluginMeta[], referencePlugins: readonly PluginMeta[],
): Promise<ConfigCommandApplyCandidate[]> {
  const env = options.env ?? process.env;
  const signal = options.rebuildRuntime?.signal;
  const reviewed = options.expectedCommandPackageEvidence;
  const preferences = await observePreferences(options);
  const readMutationConfig = options.mutation && options.plugin.manifest.config && targets.length
    ? createMutationConfigReader({ ...options, mutation: options.mutation }, referencePlugins) : undefined;
  const entries: ConfigCommandApplyCandidate[] = [];
  const stale = () => new ManagedCommandError('operationReviewStale', 'The reviewed command package or configuration changed. Prepare a new Review.');
  try {
    for (const target of targets) {
      signal?.throwIfAborted();
      const plugin = plugins.find((entry) => entry.manifest.name === target.producer.pluginName)!;
      const prior = reviewed?.find(({ packageId }) => packageId === target.packageId);
      const input = { plugin, cwd: options.cwd, env, referencePlugins,
        resolveConfig: readMutationConfig?.(plugin) };
      const evidence: ConfigCommandPackageEvidence = { packageId: target.packageId };
      const entry = { target, plugin, evidence, candidate: undefined as PreparedManagedCommandPackage | undefined };
      entries.push(entry);
      try {
        if (options.platform === 'generic') continue;
        const activePlatforms = resolveActiveConfigPlatforms(packageSelector(target), plugin.manifest, preferences)
          .filter((platform): platform is PlatformName => platform !== 'generic'
            && (!options.targets || options.targets.includes(platform)));
        const operation = await inspectManagedCommandConfigApply({ ...input, platform: options.platform, activePlatforms });
        if (!operation) {
          if (!target.installed) continue;
          const view = await readManagedCommandPackageView(target.packageId, env);
          evidence.expectedPackage = await captureManagedCommandPackageEvidence(view, env);
          evidence.keepRevision = true;
          continue;
        }
        if (prior?.keepRevision) throw stale();
        if (prior?.blocker) { evidence.blocker = prior.blocker; continue; }
        if (reviewed && !prior?.record && operation.refreshRoutes) throw stale();
        const reviewedRoutes = prior?.record?.routes;
        const candidate = await prepareManagedCommandPackage({ ...input, operation, signal,
          scriptTimeoutMs: options.rebuildRuntime?.scriptTimeoutMs,
          onScriptExecuted: () => {
            options.rebuildRuntime?.nativeObservationBatch?.invalidateAll();
            options.rebuildRuntime?.catalogReadScope?.invalidateBundleReads();
          },
          ...(reviewedRoutes ? { renderRoutes: async () => reviewedRoutes } : {}) });
        entry.candidate = candidate;
        evidence.expectedPackage = candidate.expectedPackage;
        evidence.record = candidate.record;
        if (plugin.manifest.kind === 'command' && plugin.manifest.scripts?.preApply) evidence.preApply = true;
        evidence.resourceDigest = candidate.resourceDigest;
        evidence.review = await inspectConfigCommandPackageReview(options, target, candidate);
      } catch (error) {
        if (recoveryInterruptionCode(error, signal)
          || error instanceof ManagedCommandError && error.code === 'operationReviewStale') throw error;
        evidence.blocker = managedCommandDiagnostic(error);
        if (entry.candidate) await entry.candidate.cleanup();
        entry.candidate = undefined;
        delete evidence.expectedPackage;
        delete evidence.record;
        delete evidence.preApply;
        delete evidence.resourceDigest;
      }
    }
    const selected = entries.filter(({ evidence }) => evidence.record || evidence.blocker || evidence.keepRevision);
    if (reviewed && canonicalizeIdentityValue(reviewed) !== canonicalizeIdentityValue(selected.map(({ evidence }) => evidence))) throw stale();
    return selected;
  } catch (error) {
    await Promise.all(entries.map(({ candidate }) => candidate?.cleanup()));
    throw error;
  }
}

export async function prepareConfigSelectionPackages(options: ApplyPluginConfigOptions, selection: ConfigMutationApplySelection) {
  return prepareConfigCommandPackages(options, selection.impact.affectedCommandPackages.filter((item) =>
    selection.applyCommandPackages.includes(item.packageId)), selection.consumers, selection.referencePlugins);
}

export function commandOnlyCandidatesMatch(selection: ConfigMutationApplySelection, entries: readonly ConfigCommandApplyCandidate[]): boolean {
  return entries.length === selection.applyCommandPackages.length && entries.every(({ evidence, candidate }) =>
    candidate?.previous && evidence.record && evidence.resourceDigest && evidence.expectedPackage && evidence.review
    && !evidence.blocker && !evidence.review.routeChanges.length && !evidence.review.affectedPermissions.length
    && !evidence.review.permissionReadFailures.length && !evidence.review.existingApprovalsMayMatch
    && canonicalizeIdentityValue(candidate.previous.record.routes) === canonicalizeIdentityValue(candidate.record.routes)
    && canonicalizeIdentityValue(candidate.previous.record.runtimeConfigPlatforms) === canonicalizeIdentityValue(candidate.record.runtimeConfigPlatforms));
}

/** Revalidate a Review's exact files, installed revision, proposed values and permissions before saving. */
export async function verifyConfigSelectionPackages(options: ApplyPluginConfigOptions & { mutation: PluginConfigImpactMutation },
  selection: ConfigMutationApplySelection, entries: ConfigCommandApplyCandidate[]): Promise<void> {
  const env = options.env ?? process.env;
  const stale = () => new ManagedCommandError('operationReviewStale', 'The reviewed command package changed. Prepare a new Review.');
  if (!commandOnlyCandidatesMatch(selection, entries) || canonicalizeIdentityValue(entries.map(({ evidence }) => evidence))
    !== canonicalizeIdentityValue(options.expectedCommandPackageEvidence)) throw stale();
  const read = createMutationConfigReader(options, selection.referencePlugins);
  for (const { target, plugin, candidate, evidence } of entries) {
    if (!candidate) throw stale();
    try {
      const view = await readManagedCommandPackageView(target.packageId, env);
      const [installed, staged, permissions] = await Promise.all([
        captureManagedCommandPackageEvidence(view, env),
        calculateManagedCommandResourceDigest(candidate.resourceRoot),
        inspectConfigCommandPackageReview(options, target, candidate),
        verifyPreparedManagedCommandPackage({ plugin, cwd: options.cwd, env, referencePlugins: selection.referencePlugins,
          resolveConfig: read(plugin), candidate }),
      ]);
      if (installed.packageDigest !== evidence.expectedPackage?.packageDigest || staged !== evidence.resourceDigest
        || canonicalizeIdentityValue(permissions) !== canonicalizeIdentityValue(evidence.review)) throw stale();
    } catch { throw stale(); }
  }
}
