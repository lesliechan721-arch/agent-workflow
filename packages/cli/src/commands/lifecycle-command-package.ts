import { reportPackageProgress } from '../output/model.js';
import path from 'node:path';
import { resolveAwHome } from '../utils/state-paths.js';
import { advanceAwHomeMutationEpoch } from '../utils/aw-home-mutation-lock.js';
import { canonicalizeIdentityValue, getCommandPackageId, getManagedCommandInvocationSelectors, type InstalledCommandProducer } from '@lesliechan721/aw-plugin-core/manifest';

import type { CatalogGenerationSetSource, CommandProducerResult, PlatformTarget, PluginMeta } from '../types.js';
import { inspectManagedCommandRouteChanges, reviewInstalledInvocationPlatforms, reviewInvocationPlatforms } from '../utils/managed-command-cli-review.js';
import {
  managedCommandProducerIdentity, prepareManagedCommandPackage, publishPreparedManagedCommandPackage, verifyPreparedManagedCommandPackage,
  type PreparedManagedCommandPackage,
} from '../utils/managed-command-materialization.js';
import {
  captureManagedCommandPackageEvidence, listManagedCommandPackages, managedCommandDiagnostic, ManagedCommandError,
  readInstalledCommandProducer, readManagedCommandPackage, readManagedCommandPackageView, removeManagedCommandPackage, type ManagedCommandPackageView,
} from '../utils/managed-command-store.js';
import { nativeToolChangesForPackage } from '../utils/native-tool-review.js';
import { calculateManagedCommandResourceDigest } from '../utils/managed-command-closure.js';
import type { OperationAction } from './operation-plan.js';
import { CatalogPreparationReadScope } from '../utils/catalog-operation-context.js';
import type { RebuildCommandRuntime } from './rebuild-command.js';
import type { RebuildExecutionContext } from './rebuild-integration.js';
import type { DesiredTarget } from './rebuild-operations.js';

export type RetainedManagedCommandPackage = Pick<ManagedCommandPackageView,
  'packageId' | 'selector' | 'availability' | 'subcommands' | 'hasFallback' | 'errors' | 'recoveryActions'> & {
  producer: InstalledCommandProducer['producer'];
  invocationSelectors?: string[];
};

function summary(view: ManagedCommandPackageView): RetainedManagedCommandPackage {
  const { packageId, selector, availability, subcommands, hasFallback, errors } = view;
  const recoveryActions = [...view.recoveryActions];
  if (!recoveryActions.some((action) => action.startsWith(`aw command package remove ${packageId} `))) {
    recoveryActions.push(`aw command package remove ${packageId}${availability === 'unavailable' ? ' --force' : ''} --yes`);
  }
  const invocationSelectors = getManagedCommandInvocationSelectors(selector, view.requiresPlatformContext, view.runtimeConfigPlatforms);
  return { producer: view.owner.producer, packageId, selector, availability, subcommands, hasFallback, invocationSelectors, errors, recoveryActions };
}

export async function discoverRetainedManagedCommandPackages(options: {
  selectors: readonly { sourceId?: string; pluginName: string }[];
  all?: boolean; env: NodeJS.ProcessEnv;
}): Promise<RetainedManagedCommandPackage[]> {
  const inventory = await listManagedCommandPackages(options.env);
  return [...inventory.packages, ...inventory.orphanedPackages].filter(({ owner }) => options.all || options.selectors.some(
    (selector) => selector.sourceId === owner.producer.sourceId && selector.pluginName === owner.producer.pluginName,
  )).map(summary);
}

export function retainedManagedCommandPackageResult(entry: RetainedManagedCommandPackage): CommandProducerResult {
  const { producer, packageId, selector, availability, subcommands, hasFallback, invocationSelectors, errors, recoveryActions } = entry;
  return { producer, packageId, selector, availability, subcommands, hasFallback, invocationSelectors, errors, recoveryActions,
    state: availability === 'unavailable' ? 'partial' : 'completed', action: 'unchanged' };
}

export async function installedPackage(id: string, env: NodeJS.ProcessEnv): Promise<ManagedCommandPackageView | undefined> {
  try { return await readManagedCommandPackageView(id, env); }
  catch (error) {
    if (error instanceof ManagedCommandError && error.code === 'commandNotFound') return undefined;
    throw error;
  }
}

async function matchesInstalledPackage(candidate: PreparedManagedCommandPackage,
  installed: ManagedCommandPackageView | undefined): Promise<boolean> {
  // The resource digest includes runtime snapshots and native tool files;
  // the normalized producer record (including routes) is a separate proof.
  return (installed?.availability === 'ready' || installed?.availability === 'empty')
    && installed.resourceRoot !== null
    && candidate.expectedPackage !== null && candidate.runtimeConfigChanges.length === 0
    && canonicalizeIdentityValue(await readInstalledCommandProducer(installed.resourceRoot)) === canonicalizeIdentityValue(candidate.record)
    && await calculateManagedCommandResourceDigest(installed.resourceRoot, { installed: true }).catch(() => null) === candidate.resourceDigest;
}

type PreparedPackageAction = { record: InstalledCommandProducer | null; actions: OperationAction[] };
export type ManagedCommandWithdrawal = Extract<OperationAction, { kind: 'removeManagedCommandPackage' }>;

export async function prepareWithdrawal(installed: ManagedCommandPackageView, cwd: string, env: NodeJS.ProcessEnv): Promise<ManagedCommandWithdrawal> {
  const retained = summary(installed);
  const force = installed.availability === 'unavailable';
  return { ...retained, kind: 'removeManagedCommandPackage', scope: 'user', pluginId: installed.selector, force,
    expectedPackage: await captureManagedCommandPackageEvidence(installed, env, { force }),
    routeReview: await inspectManagedCommandRouteChanges({ before: installed.routes ?? undefined, beforePlatforms: await reviewInstalledInvocationPlatforms(installed), selector: installed.selector, cwd, env }),
    nativeToolChanges: nativeToolChangesForPackage(retained.producer, installed.nativeTools, null),
  };
}

export async function preparePortableCommandWithdrawal(plugin: PluginMeta, cwd: string, env: NodeJS.ProcessEnv): Promise<ManagedCommandWithdrawal | undefined> {
  if (plugin.manifest.command || !plugin.sourceId || !plugin.sourceIdentity) return;
  const installed = await installedPackage(getCommandPackageId(managedCommandProducerIdentity({ plugin })), env);
  if (installed) return prepareWithdrawal(installed, cwd, env);
}

// Rechecking a second host after this operation's own publication still uses the
// package changes approved for that host in the original multi-host Review.
const reviewedPackages = new WeakMap<NonNullable<RebuildExecutionContext['packagePreparationCache']>, Map<string, PreparedPackageAction>>();

/** Evict a cached command package preparation when blocked platforms narrow the healthy snapshot set. */
export async function invalidatePreparedLifecycleCommandPackage(
  cache: RebuildExecutionContext['packagePreparationCache'],
  packageId: string,
): Promise<void> {
  if (!cache) return;
  const pending = cache.get(packageId);
  cache.delete(packageId);
  const reviewed = reviewedPackages.get(cache);
  if (reviewed) {
    for (const key of [...reviewed.keys()]) {
      try {
        if ((JSON.parse(key) as [string, string])[0] === packageId) reviewed.delete(key);
      } catch { /* ignore non-JSON keys */ }
    }
  }
  if (pending) await pending.then((candidate) => candidate.cleanup(), () => undefined);
}

export async function prepareLifecycleCommandPackage(options: {
  plugin: PluginMeta; platform?: PlatformTarget; platforms: readonly PlatformTarget[]; cwd: string;
  removing: boolean; context: Pick<RebuildExecutionContext, 'env' | 'packagePreparationCache' | 'nativeObservationBatch'
    | 'catalogReadScope' | 'referencePlugins' | 'signal' | 'scriptTimeoutMs' | 'retainCommandPackages'
    | 'configApply' | 'managedCommandProducerCache'>;
}): Promise<PreparedPackageAction> {
  const { plugin, platform, context, cwd } = options;
  const declaration = plugin.manifest.command;
  const empty = { record: null, actions: [] };
  if (!declaration && (!plugin.sourceId || !plugin.sourceIdentity)) return empty;
  if (declaration && platform && !declaration.platforms.includes(platform) && !options.removing && !context.retainCommandPackages) return empty;
  const producer = managedCommandProducerIdentity({ plugin });
  const packageId = getCommandPackageId(producer);
  const pluginId = `${producer.sourceId}/${producer.pluginName}`;
  const env = context.env;
  const cache = context.packagePreparationCache!;
  if (context.configApply) {
    if (!declaration || options.removing) return empty;
    const prepared = await cache.get(packageId);
    if (prepared) return { record: prepared.record, actions: [] };
    const installed = await installedPackage(packageId, env);
    if (installed?.availability === 'unavailable' || !installed?.resourceRoot) return empty;
    return { record: await readInstalledCommandProducer(installed.resourceRoot), actions: [] };
  }
  if (declaration && platform && !options.removing && !context.retainCommandPackages && !options.platforms.includes(platform)) {
    const prepared = await cache.get(packageId)?.catch(() => undefined);
    if (prepared) return { record: prepared.record, actions: [] };
    const installed = await installedPackage(packageId, env);
    if (installed?.availability === 'unavailable' || !installed?.resourceRoot) return empty;
    return { record: await readInstalledCommandProducer(installed.resourceRoot), actions: [] };
  }
  let reviewed = reviewedPackages.get(cache);
  if (!reviewed) {
    reviewed = new Map();
    reviewedPackages.set(cache, reviewed);
  }
  const reviewKey = JSON.stringify([packageId, cwd]);
  const prior = reviewed.get(reviewKey);
  if (!options.removing && !context.retainCommandPackages && prior && context.managedCommandProducerCache?.has(packageId)) return prior;
  if (options.removing || context.retainCommandPackages || !declaration) {
    const installed = await installedPackage(packageId, env);
    if (!installed) return empty;
    if (options.removing || context.retainCommandPackages) {
      const record = !options.removing && platform && declaration?.platforms.includes(platform) && installed.availability !== 'unavailable' && installed.resourceRoot
        ? await readInstalledCommandProducer(installed.resourceRoot) : null;
      return { record, actions: [{ ...summary(installed), kind: 'retainManagedCommandPackage', scope: 'user', pluginId }] };
    }
    const prepared: PreparedPackageAction = { record: null, actions: [await prepareWithdrawal(installed, cwd, env)] };
    reviewed.set(reviewKey, prepared);
    return prepared;
  }

  let preparation = cache.get(packageId);
  const reused = !!preparation;
  if (!preparation) {
    preparation = prepareManagedCommandPackage({ plugin, cwd, env, referencePlugins: context.referencePlugins,
      onScriptExecuted: () => {
        context.nativeObservationBatch?.invalidateAll();
        context.catalogReadScope?.invalidateBundleReads();
      },
      operation: { kind: 'platform-sync', platforms: options.platforms }, signal: context.signal, scriptTimeoutMs: context.scriptTimeoutMs });
    cache.set(packageId, preparation);
  }
  const candidate = await preparation;
  if (reused) {
    await verifyPreparedManagedCommandPackage({ plugin, cwd, env, referencePlugins: context.referencePlugins, candidate });
    const installed = await installedPackage(packageId, env);
    const current = installed ? await captureManagedCommandPackageEvidence(installed, env) : null;
    if (canonicalizeIdentityValue(current) !== canonicalizeIdentityValue(candidate.expectedPackage)) {
      throw new ManagedCommandError('operationReviewStale', 'The installed command package changed after Review.');
    }
  }
  const { record, previous } = candidate;
  const keepRevision = previous && await matchesInstalledPackage(candidate, await installedPackage(packageId, env));
  const routeReview = await inspectManagedCommandRouteChanges({ before: previous?.record.routes, beforePlatforms: reviewInvocationPlatforms(previous?.record), after: record.routes, afterPlatforms: reviewInvocationPlatforms(record), selector: pluginId, cwd, env });
  const prepared: PreparedPackageAction = { record, actions: [{ kind: 'syncManagedCommandPackage', pluginId, scope: 'user', producer, record,
    expectedPackage: candidate.expectedPackage, contentDigest: candidate.resourceDigest, routeReview, runtimeConfigChanges: candidate.runtimeConfigChanges,
    ...(keepRevision ? { keepRevision: true } : {}),
    nativeToolChanges: nativeToolChangesForPackage(producer, previous?.record.nativeTools, record.nativeTools),
  }] };
  reviewed.set(reviewKey, prepared);
  return prepared;
}

type PackagePreparationRuntime = Pick<RebuildCommandRuntime, 'packagePreparationCache'>;

export async function genericLifecycleCommandRecord(plugin: PluginMeta, env: NodeJS.ProcessEnv,
  runtime?: PackagePreparationRuntime): Promise<InstalledCommandProducer | null> {
  const producer = managedCommandProducerIdentity({ plugin });
  const candidate = await runtime?.packagePreparationCache?.get(getCommandPackageId(producer));
  return candidate?.record ?? (await readManagedCommandPackage(producer, env).catch(() => undefined))?.record ?? null;
}

export interface GenericCommandPublication {
  action: Extract<PublicationAction, { kind: 'syncManagedCommandPackage' }>;
  plugin: PluginMeta;
  dependencies: string[];
  platforms?: readonly PlatformTarget[];
}

export function scheduleGenericCommandPackages(entries: readonly GenericCommandPublication[], cwd: string, env: NodeJS.ProcessEnv,
  runtime: Pick<RebuildCommandRuntime, 'packagePreparationCache' | 'managedCommandProducerCache' | 'referencePlugins'
    | 'reporter' | 'signal'>, reviewedSources: readonly CatalogGenerationSetSource[]): NonNullable<RebuildCommandRuntime['scheduledCommandPackages']> {
  const packages = new Map(entries.map((entry) => [getCommandPackageId(entry.action.producer), entry]));
  const blocked = (entry: GenericCommandPublication, packageId: string, code: string): CommandProducerResult => ({
    packageId, producer: entry.action.producer, selector: entry.action.pluginId,
    state: 'failed', action: 'unchanged', availability: 'unavailable', subcommands: [], hasFallback: false,
    errors: [{ code, message: 'The reviewed command package could not be published.' }],
    recoveryActions: [`aw plugin sync ${entry.action.pluginId} --yes`],
  });
  return {
    targets: [...packages].map(([packageId, { action, dependencies, platforms }]) => ({
      pluginId: action.pluginId, scope: 'user', packageId, keepRevision: action.keepRevision,
      platforms: platforms?.length ? [...platforms] : ['generic'], dependencies,
    })),
    evidence: entries.map(({ action }) => action),
    blocked: (_id, _scope, code, packageId) => {
      const entry = packageId && packages.get(packageId);
      return entry ? [blocked(entry, packageId, code)] : [];
    },
    execute: async (_id, _scope, token, packageId) => {
      const entry = packageId && packages.get(packageId);
      if (!entry || !packageId) return [];
      const { action, plugin } = entry;
      const sourceId = action.producer.sourceId;
      const source = reviewedSources.find((source) => source.sourceId === sourceId);
      const fresh = await new CatalogPreparationReadScope({ env, signal: runtime.signal }).resolve({ sourceIds: [sourceId] });
      const current = fresh.generationSet.sources.find((source) => source.sourceId === sourceId);
      if (!source || current?.snapshotDigest !== source.snapshotDigest || current.logicalIdentity !== source.logicalIdentity) {
        return [blocked(entry, packageId, 'operationReviewStale')];
      }
      const cache = runtime.managedCommandProducerCache!;
      let publication = cache.get(packageId);
      if (!publication) {
        publication = publishLifecycleCommandPackage(action, { cwd, plugin }, { ...runtime, env, awHomeMutationToken: token });
        cache.set(packageId, publication);
      }
      return [await publication];
    },
  };
}

export function commandPackagePath(packageId: string, env?: NodeJS.ProcessEnv): string {
  return path.join(resolveAwHome(env), 'commands', 'packages', packageId);
}

export type PublicationAction = Extract<OperationAction, { kind: 'syncManagedCommandPackage' | 'removeManagedCommandPackage' }>;

export function commandPackageProviderSatisfied(result: CommandProducerResult): boolean {
  // A created or updated package has switched the active revision. Cleanup may still need a retry.
  return result.state === 'completed'
    || (result.state === 'partial' && (result.action === 'created' || result.action === 'updated'));
}

export async function publishLifecycleCommandPackage(action: PublicationAction, target: { cwd: string; plugin?: PluginMeta },
  context: Pick<RebuildExecutionContext, 'env'> & Partial<Pick<RebuildExecutionContext, 'reporter' | 'packagePreparationCache' | 'referencePlugins' | 'awHomeMutationToken'>>,
): Promise<CommandProducerResult> {
  const { producer } = action;
  const packageId = getCommandPackageId(producer);
  const selector = `${producer.sourceId}/${producer.pluginName}`;
  const { env } = context;
  const { cwd, plugin } = target;
  const base = { packageId, producer, selector };
  reportPackageProgress(context.reporter, selector, 'start');
  try {
    const installed = await installedPackage(packageId, env);
    const candidate = action.kind === 'syncManagedCommandPackage' ? await context.packagePreparationCache?.get(packageId) : undefined;
    const routeReview = await inspectManagedCommandRouteChanges({ before: installed?.routes ?? undefined, beforePlatforms: await reviewInstalledInvocationPlatforms(installed), after: candidate?.record.routes, afterPlatforms: reviewInvocationPlatforms(candidate?.record), selector, env, cwd });
    if (canonicalizeIdentityValue(routeReview) !== canonicalizeIdentityValue(action.routeReview)) {
      throw new ManagedCommandError('operationReviewStale', 'The reviewed routes or visible permissions changed.');
    }
    if (action.kind === 'removeManagedCommandPackage') {
      if (context.awHomeMutationToken) advanceAwHomeMutationEpoch(context.awHomeMutationToken);
      await removeManagedCommandPackage(packageId, env, { force: action.force, expectedPackage: action.expectedPackage });
      reportPackageProgress(context.reporter, selector, 'success');
      return { ...base, state: 'completed', action: 'removed', availability: 'removed', subcommands: [], hasFallback: false, errors: [], recoveryActions: [] };
    }
    if (!plugin || !candidate || candidate.resourceDigest !== action.contentDigest || canonicalizeIdentityValue(candidate.record) !== canonicalizeIdentityValue(action.record)
      || canonicalizeIdentityValue(candidate.expectedPackage) !== canonicalizeIdentityValue(action.expectedPackage)) {
      throw new ManagedCommandError('operationReviewStale', 'The reviewed command package changed.');
    }
    const unchanged = action.keepRevision === true;
    let errors: CommandProducerResult['errors'] = [];
    let recoveryActions: string[] = [];
    if (unchanged) {
      // A reviewed no-op cannot turn into an unreviewed publication.
      if (!installed || !await matchesInstalledPackage(candidate, installed)) {
        throw new ManagedCommandError('operationReviewStale', 'The unchanged command package no longer matches its reviewed revision.');
      }
      await verifyPreparedManagedCommandPackage({ candidate, plugin, referencePlugins: context.referencePlugins, cwd, env });
      const current = await captureManagedCommandPackageEvidence(installed, env);
      if (canonicalizeIdentityValue(current) !== canonicalizeIdentityValue(candidate.expectedPackage)) {
        throw new ManagedCommandError('operationReviewStale', 'The installed command package changed after Review.');
      }
    } else {
      // A real publication changes only an output, not a config/Catalog input.
      if (context.awHomeMutationToken) advanceAwHomeMutationEpoch(context.awHomeMutationToken, 'outputs');
      ({ errors, recoveryActions } = await publishPreparedManagedCommandPackage({ candidate, plugin, referencePlugins: context.referencePlugins, cwd, env }));
    }
    const subcommands = candidate.record.routes.subcommands.map(({ name }) => name);
    const hasFallback = !!candidate.record.routes.fallback;
    const invocationSelectors = getManagedCommandInvocationSelectors(selector, candidate.record.runtimeConfigScope === 'platform',
      candidate.record.runtimeConfigPlatforms);
    reportPackageProgress(context.reporter, selector, errors.length ? 'failure' : 'success', errors[0]?.code);
    return { ...base, action: unchanged ? 'unchanged' : candidate.expectedPackage ? 'updated' : 'created', availability: subcommands.length || hasFallback ? 'ready' : 'empty',
      subcommands, hasFallback, invocationSelectors, state: errors.length ? 'partial' : 'completed', errors, recoveryActions };
  } catch (error) {
    const remaining = await installedPackage(packageId, env).catch(() => undefined);
    const recovery = action.kind === 'removeManagedCommandPackage' ? `aw command package remove ${packageId}${remaining?.availability !== 'ready' && remaining?.availability !== 'empty' ? ' --force' : ''} --yes`
      : `aw command package sync ${selector} --yes`;
    const diagnostic = managedCommandDiagnostic(error);
    reportPackageProgress(context.reporter, selector, 'failure', diagnostic.code);
    const partialRemoval = action.kind === 'removeManagedCommandPackage' && diagnostic.code === 'commandPackageRemovalFailed'
      && (!remaining || remaining.availability === 'unavailable');
    return { ...base, state: partialRemoval ? 'partial' : 'failed', action: 'unchanged', availability: remaining?.availability ?? 'unavailable',
      subcommands: remaining?.subcommands ?? [], hasFallback: remaining?.hasFallback ?? false,
      invocationSelectors: getManagedCommandInvocationSelectors(selector, remaining?.requiresPlatformContext ?? null, remaining?.runtimeConfigPlatforms ?? []),
      errors: [diagnostic], recoveryActions: [recovery] };
  }
}

export async function publishLifecycleCommandPackages(target: DesiredTarget, context: RebuildExecutionContext): Promise<void> {
  const cache = context.managedCommandProducerCache ??= new Map();
  for (const action of target.operationActions ?? []) {
    if (action.kind !== 'syncManagedCommandPackage' && action.kind !== 'removeManagedCommandPackage') continue;
    const key = getCommandPackageId(action.producer);
    let publication = cache.get(key);
    if (!publication) {
      publication = publishLifecycleCommandPackage(action, { cwd: target.identity.cwd, plugin: target.plugin }, context);
      cache.set(key, publication);
    }
    const result = await publication;
    context.commandResults ??= [];
    if (!context.commandResults.some((entry) => entry.packageId === key)) context.commandResults.push(result);
    if (!commandPackageProviderSatisfied(result)) {
      const issue = result.errors[0];
      const code = issue?.code ?? 'commandPackagePublishFailed';
      throw new ManagedCommandError(code, `${code}: ${issue?.message ?? 'The command package could not be published.'}`);
    }
  }
}
