import crypto from 'node:crypto';

import {
  selectPluginConfigLayer,
  canonicalizeIdentityValue,
  NATIVE_PLATFORM_TARGETS,
  type PlatformTarget,
  supportsPlatform,
  getCommandPackageId,
  type ProducerIdentity,
  getPluginConfigDependencyKeys,
  stablePluginConfigStringify,
  stablePluginConfigStringifyForSchema,
  type PluginConfigSchemaField,
} from '@lesliechan721/aw-plugin-core/manifest';

import type {
  PlatformName,
  PluginMeta,
  ReceiptTargetIdentity,
  Scope,
} from '../types.js';
import { canRefreshPlatformScopedCommandConfig } from './managed-command-materialization.js';
import { ManagedCommandError, managedCommandDiagnostic, readManagedCommandPackage, readManagedCommandPackageView } from './managed-command-store.js';
import type { AwHomeMutationToken } from './aw-home-mutation-lock.js';
import { observePreferences } from '../intent/deployment-preferences.js';
import { isCatalogMetadataInvalidError } from './catalog-generation-error.js';
import type { ApplyPluginConfigOptions } from './plugin-config-write.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import { assertConfigLayerWritable, assertPluginConfigPlatform, resolveActiveConfigPlatforms } from './config-platforms.js';
import {
  coercePluginConfigUpdates,
  pluginConfigStoreForLayer,
  readPluginConfigStore,
  replacePluginConfigStoreLayer,
  resolveAwProjectRoot,
  resolveEffectivePluginConfigFromStores,
  type PluginConfigStore,
  type ProposedPluginConfigStores,
  type PluginConfigValue,
  type ResolvedEffectivePluginConfig,
} from './plugin-config.js';
import type {
  CatalogOperationContext,
  CatalogPreparationReadScope,
  ConfigCatalogSource,
} from './catalog-operation-context.js';
import {
  analyzePluginConfigReferenceMutation,
  configValidationLayers,
  collectPluginConfigReferenceEvidence,
  fragmentProviderKeysForConsumer,
  pluginCanHaveConfigConsumers,
  pluginConfigHasExternalReferences,
  resolvePluginConfigDependencyPlugins,
  resolvePluginConfigReferenceContext,
  resolvePluginConfigReferencePlugins,
  resolvePluginConfigReferenceConsumers,
  type PluginConfigReferenceBlocker,
} from './plugin-config-references.js';
import { getProfileRenderScopes } from '../platforms/layout.js';

export type PluginConfigImpactMutation =
  | {
      kind: 'patch';
      updates?: Record<string, unknown>;
      removeKeys?: string[];
    }
  | { kind: 'reset' };

export interface PluginConfigImpactSharedNativeRenderUnit {
  pluginName: string;
  platform: PlatformName;
  renderScope: 'user';
  configKeys: string[];
  dynamicComponents: boolean;
}

export interface ConfigCommandPackage {
  producer: ProducerIdentity;
  packageId: string;
  refreshKeys: string[];
  runtimeConfigKeys: string[];
  runtimeConfigPlatforms: PlatformTarget[];
  requiresPlatformContext?: boolean | null;
  availability?: 'ready' | 'empty' | 'unavailable';
  subcommands?: string[];
  hasFallback?: boolean;
  declared: boolean;
  installed: boolean;
}

export interface ManagedCommandPackageDiscovery {
  packages: ConfigCommandPackage[];
  errors: Array<ReturnType<typeof managedCommandDiagnostic>>;
}

export interface GenericConfigTarget {
  pluginId: string;
  pluginName: string;
  scope: Scope;
}

export interface PluginConfigMutationImpact {
  impactState: 'known' | 'unknown';
  noEffectiveChange: boolean;
  storeChanged: boolean;
  storeDigest: string;
  changedKeys: string[];
  updatedKeys: string[];
  removedKeys: string[];
  staleRemovedKeys: string[];
  affectedTargets: ReceiptTargetIdentity[];
  sharedNativeRenderUnits: PluginConfigImpactSharedNativeRenderUnit[];
  commandPackages: ManagedCommandPackageDiscovery['packages'];
  affectedCommandPackages: ManagedCommandPackageDiscovery['packages'];
  commandDiscoveryErrors: ManagedCommandPackageDiscovery['errors'];
  referenceBlockers?: PluginConfigReferenceBlocker[];
  referenceWarnings?: string[];
  /** A broken old layer cannot certify a command-only update. */
  invalidBefore?: boolean;
  affectedGenericTargets: readonly GenericConfigTarget[];
}

/** Config apply can refresh a shared package even without a visible platform deployment. */
export async function discoverPluginConfigManagedCommandPackages(options: {
  plugin: PluginMeta;
  scope: Scope;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platformTargets?: readonly ReceiptTargetIdentity[];
  referencePlugins?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
  consumers?: readonly PluginMeta[];
}): Promise<ManagedCommandPackageDiscovery> {
  let plugins: readonly PluginMeta[];
  const errors: ManagedCommandPackageDiscovery['errors'] = [];
  try {
    plugins = options.consumers ?? await resolvePluginConfigReferenceConsumers({
      plugin: options.plugin,
      env: options.env,
      plugins: options.referencePlugins,
      catalogSource: options.catalogSource,
      operationContext: options.operationContext,
      catalogReadScope: options.catalogReadScope,
    });
  } catch (error) {
    if (isCatalogMetadataInvalidError(error)) throw error;
    plugins = [options.plugin];
    errors.push({ code: 'commandDependencyDiscoveryFailed', message: 'The command packages of configuration consumers cannot be discovered.' });
  }
  const packages = new Map<string, ManagedCommandPackageDiscovery['packages'][number]>();
  for (const plugin of plugins) {
    if (!plugin.sourceId || !plugin.sourceIdentity) continue;
    const producer = { sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity, pluginName: plugin.manifest.name };
    const packageId = getCommandPackageId(producer);
    try {
      const view = await readManagedCommandPackageView(packageId, options.env);
      const record = view.routes === null ? undefined : await readManagedCommandPackage(producer, options.env, { validateFiles: false });
      const command = plugin.manifest.command;
      packages.set(packageId, { producer, packageId,
        refreshKeys: [...new Set([...(command?.mode === 'dynamic' ? command.refreshKeys : []), ...record?.record.dynamicRefreshKeys ?? []])],
        runtimeConfigKeys: [...new Set([...command?.runtimeConfig?.keys ?? [], ...record?.record.runtimeConfigKeys ?? []])],
        runtimeConfigPlatforms: view.runtimeConfigPlatforms, requiresPlatformContext: view.requiresPlatformContext,
        declared: command !== undefined, installed: true,
        availability: view.availability, subcommands: view.subcommands, hasFallback: view.hasFallback });
    } catch (error) {
      if (error instanceof ManagedCommandError && error.code === 'commandNotFound') continue;
      errors.push(managedCommandDiagnostic(error, `${producer.sourceId}/${producer.pluginName}`));
    }
  }
  return { packages: [...packages.values()], errors: [...new Map(errors.map((error) => [JSON.stringify(error), error])).values()] };
}

function configIdentity(plugin: PluginMeta): {
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
} {
  return plugin.sourceId ? {
    sourceId: plugin.sourceId,
    sourceIdentity: plugin.sourceIdentity,
    logicalIdentity: plugin.catalogLogicalIdentity,
  } : {};
}

function targetKey(target: ReceiptTargetIdentity): string {
  return `${target.pluginName}\0${target.platform}\0${target.scope}\0${target.projectKey ?? ''}`;
}

function dedupeTargets(targets: readonly ReceiptTargetIdentity[]): ReceiptTargetIdentity[] {
  const output = new Map<string, ReceiptTargetIdentity>();
  for (const target of targets) output.set(targetKey(target), target);
  return [...output.values()];
}

function configValuesEqual(
  left: Record<string, PluginConfigValue>,
  right: Record<string, PluginConfigValue>,
  keys: readonly string[],
  schema: Readonly<Record<string, PluginConfigSchemaField>>,
): boolean {
  return keys.every((key) => {
    const leftHas = Object.hasOwn(left, key);
    const rightHas = Object.hasOwn(right, key);
    const field = schema[key];
    return leftHas === rightHas
      && (!leftHas || (field
        ? stablePluginConfigStringifyForSchema(field, left[key]!) === stablePluginConfigStringifyForSchema(field, right[key]!)
        : stablePluginConfigStringify(left[key]!) === stablePluginConfigStringify(right[key]!)));
  });
}

function storeEvidence(store: PluginConfigStore): {
  exists: boolean;
  state: PluginConfigStore['state'];
  rawDigest?: string;
} {
  return {
    exists: store.exists,
    state: store.state,
    ...(store.rawDigest ? { rawDigest: store.rawDigest } : {}),
  };
}

function digestStores(stores: {
  user: PluginConfigStore;
  project?: PluginConfigStore;
}): string {
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify({
    user: storeEvidence(stores.user),
    ...(stores.project ? { project: storeEvidence(stores.project) } : {}),
  })).digest('hex')}`;
}

interface ConfigRenderConsumer {
  pluginName: string;
  platform: ReceiptTargetIdentity['platform'];
  scope: Scope;
  configKeys: string[];
  dynamicComponents: boolean;
}

function collectFragmentConsumerConfigKeys(plugin: PluginMeta): string[] {
  if (!plugin.manifest.fragments) return [];
  const keys = new Set<string>();
  for (const binding of Object.values(plugin.manifest.fragments)) {
    for (const key of binding.configKeys ?? []) keys.add(key);
  }
  return [...keys].sort((left, right) => left.localeCompare(right));
}

function targetConfigConsumers(plugin: PluginMeta, target: ReceiptTargetIdentity): ConfigRenderConsumer[] {
  if (!supportsPlatform(plugin.manifest, target.platform)) return [];
  const scopes = getProfileRenderScopes(target.platform, target.scope);
  const artifacts = plugin.manifest.artifacts;
  const fragmentKeys = collectFragmentConsumerConfigKeys(plugin);
  const consumers: ConfigRenderConsumer[] = [];
  for (const scope of scopes) {
    const dynamicScope = Boolean(artifacts && (!artifacts.scopes || artifacts.scopes.includes(scope)));
    const configKeys = [...new Set([
      ...(dynamicScope ? artifacts!.configKeys : []),
      ...fragmentKeys,
    ])];
    if (!dynamicScope && configKeys.length === 0) continue;
    consumers.push({
      pluginName: plugin.manifest.name,
      platform: target.platform,
      scope,
      configKeys,
      dynamicComponents: dynamicScope,
    });
  }
  return consumers;
}

/** Render scopes come from the fixed platform layout, independently of the previous component set. */
export function pluginConfigTargetRenderScopes(_plugin: PluginMeta, target: ReceiptTargetIdentity): Scope[] {
  return getProfileRenderScopes(target.platform, target.scope);
}

function addSharedNativeConsumer(output: Map<string, PluginConfigImpactSharedNativeRenderUnit>, consumer: ConfigRenderConsumer): void {
  if (consumer.scope !== 'user'
    || !getProfileRenderScopes(consumer.platform, 'project').includes('user')) return;
  const key = `${consumer.pluginName}\0${consumer.platform}`;
  const previous = output.get(key);
  output.set(key, { pluginName: consumer.pluginName, platform: consumer.platform, renderScope: 'user',
    configKeys: [...new Set([...(previous?.configKeys ?? []), ...consumer.configKeys])],
    dynamicComponents: previous?.dynamicComponents === true || consumer.dynamicComponents });
}

export function pluginSharedNativeConfigRenderUnits(plugin: PluginMeta): PluginConfigImpactSharedNativeRenderUnit[] {
  const units = new Map<string, PluginConfigImpactSharedNativeRenderUnit>();
  for (const platform of NATIVE_PLATFORM_TARGETS) {
    for (const consumer of targetConfigConsumers(plugin, { pluginName: plugin.manifest.name, platform, scope: 'user' })) {
      if (consumer.configKeys.length > 0) addSharedNativeConsumer(units, consumer);
    }
  }
  return [...units.values()];
}

function rendererProjectionEqual(
  before: ResolvedEffectivePluginConfig,
  after: ResolvedEffectivePluginConfig,
  refreshKeys: readonly string[],
): boolean {
  const keys = new Set(refreshKeys);
  if (!configValuesEqual(before.values, after.values, refreshKeys, before.schema)) return false;
  if ([...keys].some((key) => before.sources[key] !== after.sources[key])) return false;
  const issueProjection = (config: ResolvedEffectivePluginConfig) => config.issues
    .filter((issue) => keys.has(issue.key))
    .map((issue) => JSON.stringify(issue))
    .sort((left, right) => left.localeCompare(right, 'en'));
  return JSON.stringify(issueProjection(before)) === JSON.stringify(issueProjection(after));
}

function unknownImpact(options: {
  stores: { user: PluginConfigStore; project?: PluginConfigStore };
  plugin: PluginMeta;
  scope: Scope;
  visibleTargets: readonly ReceiptTargetIdentity[];
  visibleGenericTargets: readonly GenericConfigTarget[];
  storeChanged: boolean;
  changedKeys: string[];
  updatedKeys: string[];
  removedKeys: string[];
  staleRemovedKeys: string[];
  commands: ManagedCommandPackageDiscovery;
  plugins?: readonly PluginMeta[];
}): PluginConfigMutationImpact {
  const affectedTargets = dedupeTargets(options.visibleTargets);
  const sharedNativeRenderUnits = new Map<string, PluginConfigImpactSharedNativeRenderUnit>();
  for (const target of affectedTargets) {
    const plugin = target.pluginName === options.plugin.manifest.name ? options.plugin
      : options.plugins?.find((entry) => entry.manifest.name === target.pluginName);
    if (!plugin) continue;
    for (const consumer of targetConfigConsumers(plugin, target)) {
      if (consumer.configKeys.length > 0) addSharedNativeConsumer(sharedNativeRenderUnits, consumer);
    }
  }
  return {
    impactState: 'unknown',
    noEffectiveChange: false,
    storeChanged: options.storeChanged,
    storeDigest: digestStores(options.stores),
    changedKeys: options.changedKeys,
    updatedKeys: options.updatedKeys,
    removedKeys: options.removedKeys,
    staleRemovedKeys: options.staleRemovedKeys,
    affectedTargets,
    affectedGenericTargets: [...new Map(options.visibleGenericTargets.map((target) => [
      `${target.pluginId}\0${target.scope}`, target,
    ])).values()],
    sharedNativeRenderUnits: [...sharedNativeRenderUnits.values()],
    commandPackages: options.commands.packages,
    affectedCommandPackages: options.commands.packages,
    commandDiscoveryErrors: options.commands.errors,
  };
}

export async function analyzePluginConfigMutationImpact(options: {
  plugin: PluginMeta; scope: Scope; context?: Scope; platform?: PlatformTarget; cwd: string; env?: NodeJS.ProcessEnv;
  visibleTargets: readonly ReceiptTargetIdentity[]; visibleGenericTargets?: readonly GenericConfigTarget[];
  commandDiscovery?: ManagedCommandPackageDiscovery; referencePlugins?: readonly PluginMeta[]; consumers?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource; operationContext?: CatalogOperationContext; catalogReadScope?: CatalogPreparationReadScope;
  includeEvidence?: boolean;
} & ({ beforeStores: ProposedPluginConfigStores; afterStores: ProposedPluginConfigStores; mutation?: never }
  | { beforeStores?: never; afterStores?: never; mutation: PluginConfigImpactMutation })): Promise<PluginConfigMutationImpact> {
  options = { ...options, scope: options.context ?? options.scope };
  const preferences = await observePreferences(options);
  assertPluginConfigPlatform(options.plugin.manifest, options.platform);
  const schema = options.plugin.manifest.config ? selectPluginConfigLayer(options.plugin.manifest.config, options.platform).fields : undefined;
  const identity = configIdentity(options.plugin);
  let user: PluginConfigStore;
  try { user = await readPluginConfigStore({ ...identity, pluginName: options.plugin.manifest.name,
    scope: 'user', platform: options.platform, cwd: options.cwd, env: options.env, storeOverrides: options.beforeStores }); }
  catch { user = { path: '', exists: true, state: 'invalid', values: {}, invalidCode: 'invalidValues', issues: ['The store cannot be read.'] }; }
  const stores = { user };
  const mutation = options.mutation;
  const proposed = options.afterStores?.get(user.path);
  if (options.afterStores && (!proposed || proposed.sourceIdentity !== identity.sourceIdentity)) {
    throw new Error('Missing proposed configuration snapshot.');
  }
  const targetValues = proposed && pluginConfigStoreForLayer(proposed.store, options.platform).values;
  const requestedRemoveKeys = targetValues
    ? Object.keys(user.values).filter((key) => !Object.hasOwn(targetValues, key))
    : [...new Set(mutation?.kind === 'patch' ? mutation.removeKeys ?? [] : [])];
  const hasUpdates = Object.keys(targetValues ?? (mutation?.kind === 'patch' ? mutation.updates ?? {} : {})).length > 0;
  if (hasUpdates) assertConfigLayerWritable(options.plugin.pluginId ?? (options.plugin.sourceId
    ? `${options.plugin.sourceId}/${options.plugin.manifest.name}` : options.plugin.manifest.name),
  options.plugin.manifest, preferences, options.platform);
  const updates = targetValues ?? (mutation?.kind === 'patch' && schema ? await coercePluginConfigUpdates({ schema,
    updates: mutation.updates ?? {}, cwd: options.cwd }) : {});
  if (mutation?.kind === 'patch' && schema && user.state !== 'invalid') {
    for (const key of requestedRemoveKeys) if (!schema[key] && !Object.hasOwn(user.values, key)) throw new Error(`Unknown config key "${key}".`);
  }
  const removedKeys = mutation?.kind === 'reset' ? Object.keys(user.values)
    : requestedRemoveKeys.filter((key) => Object.hasOwn(user.values, key));
  const updatedKeys = Object.entries(updates).filter(([key, value]) => !Object.hasOwn(user.values, key)
    || (schema?.[key]
      ? stablePluginConfigStringifyForSchema(schema[key]!, user.values[key]!) !== stablePluginConfigStringifyForSchema(schema[key]!, value)
      : stablePluginConfigStringify(user.values[key]!) !== stablePluginConfigStringify(value))).map(([key]) => key);
  const staleRemovedKeys = removedKeys.filter((key) => !schema?.[key]);
  const changedKeys = [...updatedKeys, ...removedKeys];
  const storeChanged = user.state === 'invalid' ? mutation?.kind === 'reset' && user.exists || mutation?.kind === 'patch'
    : changedKeys.length > 0;
  const staleOnlyCleanup = !hasUpdates && mutation?.kind === 'patch'
    && requestedRemoveKeys.every((key) => !schema?.[key]);
  const preferenceEvidence = preferences.state === 'valid' ? preferences.rawDigest : preferences.state;
  // A stale-key deletion is independent of the current target policy.
  const unconfirmedReset = mutation?.kind === 'reset'
    && (preferences.state === 'invalid' || preferences.state === 'unreadable');
  const activeLayers = (staleOnlyCleanup || unconfirmedReset) && (preferences.state === 'invalid' || preferences.state === 'unreadable')
    ? [] : configValidationLayers(options.plugin, preferences);
  const layers = activeLayers.filter((platform) => !options.platform || platform === options.platform);
  if (!activeLayers.includes(options.platform)) {
    return { impactState: unconfirmedReset ? 'unknown' : 'known', noEffectiveChange: !unconfirmedReset, storeChanged,
      storeDigest: `sha256:${crypto.createHash('sha256').update(JSON.stringify({ stores: digestStores(stores),
        platform: options.platform ?? null, preferences: preferenceEvidence })).digest('hex')}`,
      changedKeys, updatedKeys, removedKeys, staleRemovedKeys, affectedTargets: [], affectedGenericTargets: [], sharedNativeRenderUnits: [],
      commandPackages: options.commandDiscovery?.packages ?? [], affectedCommandPackages: [], commandDiscoveryErrors: [],
      ...(unconfirmedReset ? { referenceWarnings: ['Deployment preferences are unavailable. Reset will clear the selected layer without checking active configuration references.'] } : {}) };
  }
  const commands = options.commandDiscovery ?? await discoverPluginConfigManagedCommandPackages({ ...options,
    env: options.env ?? process.env, platformTargets: options.visibleTargets });
  const visibleTargets = options.visibleTargets.filter((target) => (!options.platform || target.platform === options.platform)
    && (options.scope === 'project' || target.scope === 'user')
    && preferences.state === 'valid' && preferences.value.targets.includes(target.platform)
    && !preferences.value.exclusions.some((entry) => entry.target === target.platform
      && entry.plugin === (target.pluginId ?? (options.plugin.sourceId ? `${options.plugin.sourceId}/${target.pluginName}` : target.pluginName))));
  const visibleGenericTargets = (options.visibleGenericTargets ?? []).filter((target) => (!options.platform || options.platform === 'generic')
    && (options.scope === 'project' || target.scope === 'user')
    && preferences.state === 'valid' && preferences.value.targets.includes('generic')
    && !preferences.value.exclusions.some((entry) => entry.target === 'generic' && entry.plugin === target.pluginId));
  const selectedCommands = { ...commands, packages: commands.packages.filter((target) => !options.platform
    || target.runtimeConfigKeys.length > 0) };
  let plugins: readonly PluginMeta[];
  let currentReferences: unknown;
  let referencePlugins = options.referencePlugins;
  let referencesUnavailable = false;
  const canHaveConsumers = pluginCanHaveConfigConsumers(options.plugin.manifest);
  const hasExternalRefs = pluginConfigHasExternalReferences(options.plugin.manifest);
  const includeEvidence = options.includeEvidence !== false;
  const refSourceOptions = {
    ...identity,
    env: options.env,
    catalogSource: options.catalogSource,
    operationContext: options.operationContext,
    catalogReadScope: options.catalogReadScope,
  };
  try {
    if (referencePlugins === undefined) {
      if (canHaveConsumers) {
        referencePlugins = await resolvePluginConfigReferencePlugins(refSourceOptions);
      } else if (hasExternalRefs && includeEvidence) {
        referencePlugins = await resolvePluginConfigDependencyPlugins({
          ...refSourceOptions,
          manifest: options.plugin.manifest,
        });
      }
    }
    plugins = options.consumers ?? (canHaveConsumers
      ? await resolvePluginConfigReferenceConsumers({
        plugin: options.plugin,
        env: options.env,
        plugins: referencePlugins,
        catalogSource: options.catalogSource,
        operationContext: options.operationContext,
        catalogReadScope: options.catalogReadScope,
        preferences,
      })
      : [options.plugin]);
    if (includeEvidence) {
      const layers = plugins.flatMap((plugin) => configValidationLayers(plugin, preferences)
        .filter((platform) => !options.platform || platform === options.platform)
        .map((platform) => ({ pluginName: plugin.manifest.name, scope: options.scope, platform })));
      currentReferences = await collectPluginConfigReferenceEvidence({
        plugin: options.plugin,
        plugins: referencePlugins ?? [options.plugin],
        layers,
        storeOverrides: options.beforeStores,
        cwd: options.cwd,
        env: options.env,
        catalogSource: options.catalogSource,
        operationContext: options.operationContext,
        catalogReadScope: options.catalogReadScope,
      });
    } else {
      currentReferences = null;
    }
  } catch (error) {
    if (isCatalogMetadataInvalidError(error)) throw error;
    plugins = [options.plugin];
    currentReferences = { sourceUnavailable: true };
    referencesUnavailable = true;
  }
  const currentStoreDigest = `sha256:${crypto.createHash('sha256').update(JSON.stringify({ stores: digestStores(stores),
    platform: options.platform ?? null, preferences: preferenceEvidence, references: currentReferences })).digest('hex')}`;
  if (!schema || user.state === 'invalid') return { ...unknownImpact({ ...options, commands: selectedCommands, stores,
    visibleTargets, visibleGenericTargets, storeChanged, changedKeys, updatedKeys, removedKeys, staleRemovedKeys, plugins }), storeDigest: currentStoreDigest };
  if (!storeChanged) return { impactState: commands.errors.length ? 'unknown' : 'known', noEffectiveChange: true,
    storeChanged: false, storeDigest: currentStoreDigest, changedKeys: [], updatedKeys: [], removedKeys: [], staleRemovedKeys: [],
    affectedTargets: [], affectedGenericTargets: [], sharedNativeRenderUnits: [], commandPackages: selectedCommands.packages, affectedCommandPackages: [], commandDiscoveryErrors: commands.errors };
  const values = mutation?.kind === 'reset' ? {} : { ...user.values };
  if (mutation?.kind === 'patch') {
    for (const key of requestedRemoveKeys) delete values[key];
    for (const [key, value] of Object.entries(updates)) values[key] = value;
  }
  const snapshot = (store: PluginConfigStore) => new Map([[store.path, { store, sourceIdentity: identity.sourceIdentity }]]);
  const beforeStores = options.beforeStores ?? snapshot(user);
  const candidate = proposed?.store ?? replacePluginConfigStoreLayer(user, values, options.platform);
  const afterStores = options.afterStores ?? snapshot(candidate);
  const referenceImpact = await analyzePluginConfigReferenceMutation({
    ...options,
    plugins: referencePlugins,
    catalogSource: options.catalogSource,
    operationContext: options.operationContext,
    catalogReadScope: options.catalogReadScope,
    preferences,
    beforeStores,
    afterStores,
  });
  const referenceBlockers: PluginConfigReferenceBlocker[] = [
    ...referenceImpact.blockedReferences,
    ...referenceImpact.unreadableConsumers.map((location) => ({ kind: 'unreadable' as const, location })),
  ];
  const referenceWarnings: string[] = referencesUnavailable ? ['Configuration reference impact is unknown.'] : [];
  let invalidBefore = false;
  const resolved = new Map<string, { before: ResolvedEffectivePluginConfig; after: ResolvedEffectivePluginConfig }>();
  const resolveLayer = async (platform?: PlatformTarget) => {
    const key = platform ?? 'common';
    if (resolved.has(key)) return resolved.get(key)!;
    const resolve = async (candidate: PluginConfigStore, storeOverrides: ProposedPluginConfigStores) => {
      const references = hasExternalRefs
        ? await resolvePluginConfigReferenceContext({ ...refSourceOptions, manifest: options.plugin.manifest,
          scope: options.scope, platform, cwd: options.cwd, plugins: referencePlugins, storeOverrides }) : undefined;
      if (references && storeOverrides === beforeStores) {
        referenceImpact.evidence.push({ platform: platform ?? null, references: references.evidence });
      }
      return resolveEffectivePluginConfigFromStores({ manifest: options.plugin.manifest,
        platform, targetScope: options.scope, projectRoot: options.scope === 'project' ? resolveAwProjectRoot(options.cwd) : '',
        stores: { user: candidate }, referenceContext: references?.context });
    };
    const [before, after] = await Promise.all([resolve(user, beforeStores), resolve(candidate, afterStores)]);
    invalidBefore ||= before.issues.length > 0;
    const pair = { before, after }; resolved.set(key, pair); return pair;
  };
  const consumerPair = (pluginName: string, platform?: PlatformTarget) => pluginName === options.plugin.manifest.name
    ? resolveLayer(platform) : Promise.resolve(referenceImpact.consumers.find((consumer) => consumer.plugin.manifest.name === pluginName && consumer.platform === platform));
  const allPlugins = new Map([options.plugin, ...plugins, ...referenceImpact.consumers.map((entry) => entry.plugin)].map((plugin) => [plugin.manifest.name, plugin]));
  const affectedTargets: ReceiptTargetIdentity[] = [];
  const affectedCommandPackages: ManagedCommandPackageDiscovery['packages'] = [];
  const sharedNativeRenderUnits = new Map<string, PluginConfigImpactSharedNativeRenderUnit>();
  try {
    for (const target of dedupeTargets(visibleTargets)) {
      const plugin = allPlugins.get(target.pluginName);
      if (!plugin) continue;
      const providerFragmentKeys = plugin.manifest.name === options.plugin.manifest.name
        ? [] : fragmentProviderKeysForConsumer(plugin, options.plugin);
      if (!plugin.manifest.config && providerFragmentKeys.length === 0) continue;
      if (plugin.manifest.config && !configValidationLayers(plugin, preferences).includes(target.platform)
        && providerFragmentKeys.length === 0) continue;
      let affected = false;
      if (plugin.manifest.config && configValidationLayers(plugin, preferences).includes(target.platform)) {
        const pair = await consumerPair(target.pluginName, target.platform);
        if (pair || target.pluginName === options.plugin.manifest.name) {
          affected = !pair?.before || !pair.after;
          for (const consumer of targetConfigConsumers(plugin, target)) {
            if (!consumer.configKeys.length) continue;
            const keys = getPluginConfigDependencyKeys(selectPluginConfigLayer(plugin.manifest.config, target.platform), consumer.configKeys);
            if (pair?.before && pair.after && rendererProjectionEqual(pair.before, pair.after, keys)) continue;
            affected = true; addSharedNativeConsumer(sharedNativeRenderUnits, consumer);
          }
        }
      }
      if (providerFragmentKeys.length > 0 && supportsPlatform(plugin.manifest, target.platform)) {
        const providerPair = await resolveLayer(target.platform);
        const providerKeys = getPluginConfigDependencyKeys(selectPluginConfigLayer(options.plugin.manifest.config!, target.platform), providerFragmentKeys);
        if (!providerPair.before || !providerPair.after || !rendererProjectionEqual(providerPair.before, providerPair.after, providerKeys)) {
          affected = true;
          for (const scope of getProfileRenderScopes(target.platform, target.scope)) {
            addSharedNativeConsumer(sharedNativeRenderUnits, {
              pluginName: plugin.manifest.name,
              platform: target.platform,
              scope,
              configKeys: providerFragmentKeys,
              dynamicComponents: Boolean(plugin.manifest.artifacts && (!plugin.manifest.artifacts.scopes || plugin.manifest.artifacts.scopes.includes(scope))),
            });
          }
        }
      }
      if (affected) affectedTargets.push(target);
    }
    const affectedGenericTargets: GenericConfigTarget[] = [];
    for (const target of visibleGenericTargets) {
      const plugin = allPlugins.get(target.pluginName);
      if (!plugin) continue;
      const providerFragmentKeys = plugin.manifest.name === options.plugin.manifest.name
        ? [] : fragmentProviderKeysForConsumer(plugin, options.plugin);
      let affected = false;
      if (plugin.manifest.config && configValidationLayers(plugin, preferences).includes('generic')) {
        const pair = await consumerPair(target.pluginName, 'generic');
        if (pair || target.pluginName === options.plugin.manifest.name) {
          const artifacts = plugin.manifest.artifacts;
          const consumerKeys = [...new Set([
            ...(artifacts && (!artifacts.scopes || artifacts.scopes.includes(target.scope)) ? artifacts.configKeys : []),
            ...collectFragmentConsumerConfigKeys(plugin),
          ])];
          const keys = consumerKeys.length
            ? getPluginConfigDependencyKeys(selectPluginConfigLayer(plugin.manifest.config, 'generic'), consumerKeys) : [];
          if (!pair?.before || !pair.after || !rendererProjectionEqual(pair.before, pair.after, keys)) {
            affected = true;
          }
        }
      }
      if (providerFragmentKeys.length > 0 && supportsPlatform(plugin.manifest, 'generic')) {
        const providerPair = await resolveLayer('generic');
        const providerKeys = getPluginConfigDependencyKeys(selectPluginConfigLayer(options.plugin.manifest.config!, 'generic'), providerFragmentKeys);
        if (!providerPair.before || !providerPair.after || !rendererProjectionEqual(providerPair.before, providerPair.after, providerKeys)) {
          affected = true;
        }
      }
      if (affected) affectedGenericTargets.push(target);
    }
    for (const target of selectedCommands.packages) {
      const plugin = allPlugins.get(target.producer.pluginName);
      if (!plugin?.manifest.config) continue;
      const command = plugin.manifest.command;
      const matches = async (keys: string[], platform?: PlatformTarget) => {
        if (!configValidationLayers(plugin, preferences).includes(platform)) return false;
        const definition = selectPluginConfigLayer(plugin.manifest.config!, platform);
        const declared = keys.filter((key) => Object.hasOwn(definition.fields, key));
        if (declared.length === 0) return false;
        const pair = await consumerPair(target.producer.pluginName, platform);
        if (!pair?.before || !pair.after) return false;
        return !rendererProjectionEqual(pair.before, pair.after, getPluginConfigDependencyKeys(definition, declared));
      };
      const routesChanged = !options.platform && await matches(target.refreshKeys);
      const runtimeChanged = options.platform
        ? canRefreshPlatformScopedCommandConfig(options.platform, command, target, { allowUnavailable: true })
          && await matches(target.runtimeConfigKeys, options.platform)
        : await matches(target.runtimeConfigKeys)
          || (await Promise.all(target.runtimeConfigPlatforms.map((platform) => matches(target.runtimeConfigKeys, platform)))).some(Boolean);
      if (routesChanged || runtimeChanged) affectedCommandPackages.push(target);
      if (routesChanged) {
        const layers = configValidationLayers(plugin, preferences);
        for (const visible of visibleTargets) {
          if (visible.pluginName === target.producer.pluginName && command?.platforms.includes(visible.platform)
            && layers.includes(visible.platform)) affectedTargets.push(visible);
        }
        if (command?.platforms.includes('generic') && layers.includes('generic')) {
          affectedGenericTargets.push(...visibleGenericTargets.filter(({ pluginName }) => pluginName === target.producer.pluginName));
        }
      }
    }
    // Common edits bind every active layer even when no installed output currently consumes it.
    for (const platform of layers) {
      try { await resolveLayer(platform); }
      catch { referenceWarnings.push(`${platform ?? 'common'} configuration reference impact is unknown.`); }
    }
    const storeDigest = `sha256:${crypto.createHash('sha256').update(JSON.stringify({ stores: digestStores(stores),
      platform: options.platform ?? null, preferences: preferenceEvidence, references: currentReferences, mutationReferences: referenceImpact.evidence })).digest('hex')}`;
    if (commands.errors.length || referenceWarnings.length
      || referenceImpact.consumers.some(({ before, after }) => !before || !after)) {
      return { ...unknownImpact({ ...options, visibleTargets, visibleGenericTargets, commands: selectedCommands, stores, storeChanged,
        changedKeys, updatedKeys, removedKeys, staleRemovedKeys, plugins: [...allPlugins.values()] }),
        storeDigest, affectedCommandPackages, invalidBefore: invalidBefore || referenceImpact.consumers.some(({ before }) => Boolean(before?.issues.length)),
        referenceWarnings, referenceBlockers };
    }
    return { impactState: 'known',
      invalidBefore: invalidBefore || referenceImpact.consumers.some(({ before }) => Boolean(before?.issues.length)),
      affectedGenericTargets, noEffectiveChange: !affectedTargets.length && !affectedGenericTargets.length && !affectedCommandPackages.length && !commands.errors.length && !referenceWarnings.length,
      storeChanged, storeDigest, changedKeys, updatedKeys, removedKeys, staleRemovedKeys, affectedTargets: dedupeTargets(affectedTargets),
      sharedNativeRenderUnits: [...sharedNativeRenderUnits.values()], commandPackages: selectedCommands.packages,
      affectedCommandPackages, commandDiscoveryErrors: commands.errors, referenceWarnings,
      referenceBlockers };
  } catch {
    return { ...unknownImpact({ ...options, visibleTargets, visibleGenericTargets, commands: selectedCommands, stores, storeChanged,
      changedKeys, updatedKeys, removedKeys, staleRemovedKeys, plugins: [...allPlugins.values()] }), storeDigest: currentStoreDigest, referenceWarnings,
      referenceBlockers };
  }
}

export interface ConfigMutationApplySelection {
  candidateDigest: string;
  referencePlugins: readonly PluginMeta[];
  consumers: readonly PluginMeta[];
  impact: PluginConfigMutationImpact;
  applyTargets?: ReceiptTargetIdentity[];
  applyGenericTargets?: readonly GenericConfigTarget[];
  candidateTargetsUnverified?: boolean;
  applyCommandPackages: string[];
  commandOnly: boolean;
  allNativeTargetsLive?: boolean;
  allNativeTargetsLiveToken?: AwHomeMutationToken;
  skipReason?: 'noVisibleTarget' | 'noEffectiveConfigChange';
}

/** A candidate may bypass native observation only if every enabled product and config consumer is accounted for. */
function proveCommandOnlyConfigImpact(impact: PluginConfigMutationImpact, plugin: PluginMeta,
  consumers: readonly PluginMeta[]): boolean {
  if (impact.impactState !== 'known' || impact.invalidBefore || impact.referenceBlockers?.length
    || impact.affectedTargets.length || impact.affectedGenericTargets.length || !impact.affectedCommandPackages.length) return false;
  // A package whose providers need host checks must stay in the joint dependency execution plan.
  return impact.affectedCommandPackages.every((target) => {
    const owner = consumers.find((entry) => entry.manifest.name === target.producer.pluginName);
    return owner && !owner.manifest.dependencies?.length && owner.manifest.command?.mode === 'static'
      && target.declared && target.installed && target.runtimeConfigKeys.length > 0;
  }) && impact.affectedCommandPackages.some((target) => target.producer.pluginName === plugin.manifest.name
    && impact.changedKeys.every((key) => target.runtimeConfigKeys.includes(key)));
}

export async function projectConfigMutation(options: ApplyPluginConfigOptions, mutation: PluginConfigImpactMutation) {
  const scope = options.context ?? options.scope;
  const catalogRefs = {
    ...(options.rebuildRuntime?.catalogSource ? { catalogSource: options.rebuildRuntime.catalogSource } : {}),
    ...(options.rebuildRuntime?.catalogOperationContext ? { operationContext: options.rebuildRuntime.catalogOperationContext } : {}),
    ...(options.rebuildRuntime?.catalogReadScope ? { catalogReadScope: options.rebuildRuntime.catalogReadScope } : {}),
  };
  const referencePlugins = await resolvePluginConfigReferencePlugins({
    sourceId: options.plugin.sourceId,
    sourceIdentity: options.plugin.sourceIdentity,
    logicalIdentity: options.plugin.catalogLogicalIdentity,
    env: options.env,
    plugins: options.rebuildRuntime?.referencePlugins,
    ...catalogRefs,
  });
  const preferences = await observePreferences(options);
  const consumers = await resolvePluginConfigReferenceConsumers({ ...options, ...catalogRefs, plugins: referencePlugins, preferences });
  const possible: ReceiptTargetIdentity[] = [];
  const generic: GenericConfigTarget[] = [];
  for (const plugin of consumers) {
    const pluginName = plugin.manifest.name;
    const pluginId = plugin.pluginId ?? pluginName;
    for (const platform of resolveActiveConfigPlatforms(pluginId, plugin.manifest, preferences)) {
      if (options.platform && options.platform !== platform || options.targets && !options.targets.includes(platform)) continue;
      for (const currentScope of scope === 'user' ? ['user'] as const : ['user', 'project'] as const) {
        if (platform === 'generic') generic.push({ pluginName, pluginId, scope: currentScope });
        else possible.push({ pluginName, pluginId, platform, scope: currentScope });
      }
    }
  }
  const commands = await discoverPluginConfigManagedCommandPackages({ ...options, ...catalogRefs, scope, env: options.env ?? process.env, referencePlugins, consumers });
  const impact = await analyzePluginConfigMutationImpact({ ...options, ...catalogRefs, scope, mutation, referencePlugins, consumers, commandDiscovery: commands,
    visibleTargets: possible, visibleGenericTargets: generic });
  const applyCommandPackages = impact.affectedCommandPackages.filter((item) => !options.applyCommandPackages
    || options.applyCommandPackages.includes(item.packageId)).map((item) => item.packageId);
  const candidateDigest = crypto.createHash('sha256').update(canonicalizeIdentityValue({
    mutation, scope, platform: options.platform, pluginId: options.plugin.pluginId, source: options.plugin.sourceIdentity,
    store: impact.storeDigest, affected: impact.affectedTargets, generic: impact.affectedGenericTargets,
    applyCommandPackages, impactState: impact.impactState, invalidBefore: impact.invalidBefore,
  })).digest('hex');
  return { selection: { referencePlugins, consumers, impact, applyCommandPackages, candidateDigest, commandOnly: false }, possible, generic, commands };
}

export async function selectConfigMutationApply(options: ApplyPluginConfigOptions, mutation: PluginConfigImpactMutation,
  allowCommandOnly = true): Promise<ConfigMutationApplySelection> {
  const scope = options.context ?? options.scope;
  const { selection, possible, generic, commands } = await projectConfigMutation(options, mutation);
  const { consumers, impact, applyCommandPackages } = selection;
  if (!impact.storeChanged) return { ...selection, applyTargets: [], applyGenericTargets: [], skipReason: 'noEffectiveConfigChange' };
  if (allowCommandOnly && proveCommandOnlyConfigImpact(impact, options.plugin, consumers)) {
    return { ...selection, commandOnly: true, applyTargets: [], applyGenericTargets: [] };
  }
  const { readRecoveryStatus } = await import('../lifecycle/world-observer.js');
  const status = await readRecoveryStatus({ ...options, scope, context: scope, plugins: consumers.map((entry) => entry.pluginId ?? entry.manifest.name),
    targets: options.platform ? [options.platform] : options.targets, signal: options.rebuildRuntime?.signal,
    catalogOperationContext: options.rebuildRuntime?.catalogOperationContext,
    catalogContextMode: 'current',
    catalogReadScope: options.rebuildRuntime?.catalogReadScope,
    nativeObservationBatch: options.rebuildRuntime?.nativeObservationBatch,
    nativeCliRunner: options.nativeCliRunner ?? options.rebuildRuntime?.nativeCliRunner }).catch((error: unknown) => {
    if (recoveryInterruptionCode(error, options.rebuildRuntime?.signal)) throw error;
    return undefined;
  });
  if ((!status || status.coverage.requestComplete === false || status.inventory === null)
    && impact.impactState === 'known' && impact.noEffectiveChange && !impact.referenceBlockers?.length) {
    // An incomplete host inventory cannot prove absence, but it cannot turn a
    // mutation with no affected consumer into authorization to refresh unrelated
    // output. This includes repairing an invalid, unused configuration field.
    return { ...selection, applyTargets: [], applyGenericTargets: [], skipReason: 'noEffectiveConfigChange' };
  }
  // A live command producer's providers finish before the joint executor can publish its package.
  const packageHosts = possible.filter((target) => impact.affectedCommandPackages.some((entry) =>
    entry.producer.pluginName === target.pluginName && entry.runtimeConfigPlatforms.includes(target.platform)
    && consumers.some((owner) => owner.manifest.name === target.pluginName && owner.manifest.dependencies?.length)));
  const selectedNative = dedupeTargets([...impact.affectedTargets, ...packageHosts])
    .filter((target) => !options.applyTargets || options.applyTargets.some((selected) => selected.pluginName === target.pluginName
      && selected.platform === target.platform && selected.scope === target.scope));
  const genericPackageHosts = generic.filter((target) => impact.affectedCommandPackages.some((entry) =>
    entry.producer.pluginName === target.pluginName && entry.runtimeConfigPlatforms.includes('generic')
    && consumers.some((owner) => owner.manifest.name === target.pluginName && owner.manifest.dependencies?.length)));
  const selectedGeneric = [...new Map([...impact.affectedGenericTargets, ...genericPackageHosts].map((target) => [
    `${target.pluginId}\0${target.scope}`, target,
  ])).values()].filter((target) => !options.applyGenericTargets
    || options.applyGenericTargets.some((selected) => selected.pluginId === target.pluginId && selected.scope === target.scope));
  const graph = status?.boundGraph;
  if (!status || status.inventory === null || (status.coverage.requestComplete === false && !graph?.complete)) {
    // Without verified visibility, preserve the exact affected (plugin, platform, scope)
    // candidates and let existingOnly planning intersect them with live installed outputs.
    return {
      ...selection,
      applyTargets: selectedNative,
      applyGenericTargets: selectedGeneric,
      ...(selectedNative.length || selectedGeneric.length ? { candidateTargetsUnverified: true } : {}),
    };
  }
  // Invalid config can obscure output health while the bound positions remain known.
  const positions = [...status.existingTargets ?? [], ...status.inventory.flatMap((row) => row.targetResults)]
    .filter((target) => !('satisfaction' in target) || !['unsupported', 'excluded'].includes(target.satisfaction ?? ''));
  const visible = (id: string | undefined, platform: PlatformTarget, targetScope: Scope) =>
    positions.some((target) => target.pluginId === id && target.agent === platform && target.scope === targetScope);
  const applyTargets = selectedNative.filter((target) => visible(target.pluginId, target.platform, target.scope));
  const applyGenericTargets = selectedGeneric.filter((target) => visible(target.pluginId, 'generic', target.scope));
  const hasVisible = possible.some((target) => visible(target.pluginId, target.platform, target.scope))
    || generic.some((target) => visible(target.pluginId, 'generic', target.scope));
  const allNativeTargetsLive = applyTargets.every((target) => status.existingTargets?.some((existing) =>
    existing.pluginId === target.pluginId && existing.agent === target.platform && existing.scope === target.scope));
  return { ...selection, applyTargets, applyGenericTargets, allNativeTargetsLive,
    ...(allNativeTargetsLive && options.awHomeMutationToken ? { allNativeTargetsLiveToken: options.awHomeMutationToken } : {}),
    ...(!hasVisible && !commands.packages.length && !commands.errors.length ? { skipReason: 'noVisibleTarget' as const }
      : !applyTargets.length && !applyGenericTargets.length && !applyCommandPackages.length && impact.impactState === 'known'
        ? { skipReason: 'noEffectiveConfigChange' as const } : {}) };
}
