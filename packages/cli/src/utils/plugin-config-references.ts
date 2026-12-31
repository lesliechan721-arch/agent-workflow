import crypto from 'node:crypto';
import path from 'node:path';

import {
  PLATFORM_TARGETS,
  validatePluginConfigCandidate,
  selectPluginConfigLayer,
  type PlatformTarget,
  type PluginConfigSchemaField,
  getPluginConfigDependencyFields,
  type PluginConfigReferenceContext,
  type PluginConfigValidationIssue,
} from '@lesliechan721/aw-plugin-core/manifest';

import type { NormalizedPluginManifest, PluginMeta, Scope } from '../types.js';
import { resolveWorkContext } from '../intent/work-context.js';
import { observePreferences, type PreferencesObservation } from '../intent/deployment-preferences.js';
import { resolveConfigurableLayers } from './config-platforms.js';
import {
  resolveCatalogOperationContext,
  CatalogPreparationReadScope,
  type CatalogOperationContext,
  type ConfigCatalogSource,
} from './catalog-operation-context.js';
import { readCatalogSourcesConfigSnapshot } from './catalog-sources.js';
import { isCatalogMetadataInvalidError } from './catalog-generation-error.js';
import { formatPluginId } from './multi-source-catalog.js';
import { resolvePluginMetaDependencyClosure } from './plugin-dependencies.js';
import {
  readPluginConfigStore,
  resolveAwProjectRoot,
  resolveEffectivePluginConfigFromStores,
  resolvePluginConfigStorePath,
  type PluginConfigSource,
  type PluginConfigStore,
  type ProposedPluginConfigStores,
  type ResolvedEffectivePluginConfig,
} from './plugin-config.js';

export interface PluginConfigReferenceEvidence {
  plugin: string;
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  platform: PlatformTarget | null;
  definitionDigest: string;
  stores: Partial<Record<Scope, Pick<PluginConfigStore, 'exists' | 'state' | 'rawDigest'>>>;
  sources: Record<string, PluginConfigSource>;
}

export type PluginConfigReferenceBlocker =
  | { kind: 'validation'; provider: string; key: string; consumer: string;
      issueCode: string; issuePath: string; issueMessage: string }
  | { kind: 'unreadable'; location: string };

export function formatPluginConfigReferenceBlocker(blocker: PluginConfigReferenceBlocker): string {
  return blocker.kind === 'unreadable'
    ? `Cannot check config references in ${blocker.location}.`
    : `${blocker.provider}: key ${blocker.key}; ${blocker.consumer}: ${blocker.issuePath}: ${blocker.issueMessage}`;
}

export class PluginConfigReferenceBlockedError extends Error {
  readonly code = 'configReferenceInUse';

  constructor(readonly blockers: readonly PluginConfigReferenceBlocker[]) {
    super(`configReferenceInUse: ${blockers.map(formatPluginConfigReferenceBlocker).join(' ')}`);
    this.name = 'PluginConfigReferenceBlockedError';
  }
}

function createReferenceEvidence(plugin: PluginMeta, platform?: PlatformTarget): PluginConfigReferenceEvidence {
  return { plugin: plugin.manifest.name, platform: platform ?? null, sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity,
    logicalIdentity: plugin.catalogLogicalIdentity,
    definitionDigest: `sha256:${crypto.createHash('sha256').update(JSON.stringify({ platform: platform ?? null, config: plugin.manifest.config ? selectPluginConfigLayer(plugin.manifest.config, platform) : null,
      dependencies: plugin.manifest.dependencies ?? [] })).digest('hex')}`,
    stores: {}, sources: {} };
}

function hasMatchingValueReference(config: unknown, includeLocal: boolean): boolean {
  const visit = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(visit);
    const record = value as Record<string, unknown>;
    const reference = record.valueRef as { plugin?: unknown; field?: unknown } | undefined;
    const matched = typeof reference?.plugin === 'string' || (includeLocal && typeof reference?.field === 'string');
    return matched || Object.values(record).some(visit);
  };
  return visit(config);
}

export function pluginConfigHasExternalReferences(manifest: NormalizedPluginManifest): boolean {
  if (manifest.requires?.aw.capabilities?.includes('aw.plugin-config-cross-plugin-value-ref.v1')) return true;
  return hasMatchingValueReference(manifest.config, false);
}

export function pluginConfigHasValueReferences(manifest: NormalizedPluginManifest): boolean {
  if (manifest.requires?.aw.capabilities?.includes('aw.plugin-config-cross-plugin-value-ref.v1')) return true;
  return hasMatchingValueReference(manifest.config, true);
}

function hasTopLevelObjectArrayField(fields: Readonly<Record<string, PluginConfigSchemaField>> | undefined): boolean {
  if (!fields) return false;
  return Object.values(fields).some((field) => field.type === 'array' && field.items.type === 'object');
}

/** True when same-source plugins could reference this plugin's config or fragment provider keys. */
export function pluginCanHaveConfigConsumers(manifest: NormalizedPluginManifest): boolean {
  if (manifest.fragmentProviders && Object.keys(manifest.fragmentProviders).length > 0) return true;
  const config = manifest.config;
  if (!config) return false;
  if (hasTopLevelObjectArrayField(selectPluginConfigLayer(config, undefined).fields)) return true;
  return PLATFORM_TARGETS.some((platform) =>
    hasTopLevelObjectArrayField(selectPluginConfigLayer(config, platform).fields));
}

function assertExplicitReferencePluginsIdentity(options: {
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  plugins: readonly PluginMeta[];
}): PluginMeta[] {
  const selected = options.plugins.filter((plugin) => plugin.sourceId === options.sourceId);
  if (selected.some((plugin) => (options.sourceIdentity && plugin.sourceIdentity !== options.sourceIdentity)
    || (options.logicalIdentity && plugin.catalogLogicalIdentity !== options.logicalIdentity))) {
    throw new Error('operationPlanStale: the configuration reference source identity changed.');
  }
  return selected;
}

async function resolveConfigSourceForReference(options: {
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
  env?: NodeJS.ProcessEnv;
}): Promise<ConfigCatalogSource | undefined> {
  if (!options.sourceId) return undefined;
  let source: ConfigCatalogSource | undefined = options.catalogSource?.sourceId === options.sourceId
    ? options.catalogSource
    : undefined;
  if (!source && options.operationContext) {
    source = options.operationContext.catalog.sources.find((entry) => entry.sourceId === options.sourceId)?.resolution;
    if (!source) throw new Error('operationPlanStale: the configuration reference source is unavailable.');
  }
  if (!source) {
    const configured = await readCatalogSourcesConfigSnapshot(options.env);
    if (!configured.config.sources.some((entry) => entry.id === options.sourceId)) return undefined;
    if (options.catalogReadScope) {
      const catalog = await options.catalogReadScope.resolveManifestOnly({
        sourceIds: [options.sourceId],
        configSnapshot: configured,
        env: options.env,
      });
      const item = catalog.sources.find((entry) => entry.sourceId === options.sourceId);
      if (item?.error) throw item.error;
      source = item?.resolution;
    } else {
      const operation = await resolveCatalogOperationContext({
        sourceIds: [options.sourceId],
        configSnapshot: configured,
        env: options.env,
      });
      source = operation.catalog.sources.find((entry) => entry.sourceId === options.sourceId)?.resolution;
    }
    if (!source) throw new Error('operationPlanStale: the configuration reference source is unavailable.');
  }
  if ((options.sourceIdentity && source.sourceIdentity !== options.sourceIdentity)
    || (options.logicalIdentity && source.logicalIdentity !== options.logicalIdentity)) {
    throw new Error('operationPlanStale: the configuration reference source identity changed.');
  }
  return source;
}

/** Read only the forward `manifest.dependencies` closure for a plugin within the selected Active source. */
export async function resolvePluginConfigDependencyPlugins(options: {
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  manifest: NormalizedPluginManifest;
  plugins?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
  env?: NodeJS.ProcessEnv;
}): Promise<PluginMeta[]> {
  if (options.plugins) {
    return assertExplicitReferencePluginsIdentity({ ...options, plugins: options.plugins });
  }
  const source = await resolveConfigSourceForReference(options);
  if (!source) return [];
  if (!source.manifest.entries.some((entry) => entry.name === options.manifest.name)) {
    return [];
  }
  const rootDir = path.join(source.rootDir, 'plugins', options.manifest.name);
  const rootPlugin: PluginMeta = {
    rootDir,
    manifestPath: path.join(rootDir, '.agents-plugin', 'plugin.json'),
    manifest: options.manifest,
    sourceId: source.sourceId,
    sourceIdentity: source.sourceIdentity,
    catalogLogicalIdentity: source.logicalIdentity,
    pluginId: formatPluginId({ sourceId: source.sourceId, pluginName: options.manifest.name }),
  };
  return CatalogPreparationReadScope.readConfigDependencyClosure(options.catalogReadScope, source, rootPlugin);
}

/** Read only the selected Active source. An explicit set is also the offline boundary. */
export async function resolvePluginConfigReferencePlugins(options: {
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  plugins?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
  env?: NodeJS.ProcessEnv;
}): Promise<PluginMeta[]> {
  if (options.plugins) {
    return assertExplicitReferencePluginsIdentity({ ...options, plugins: options.plugins });
  }
  const source = await resolveConfigSourceForReference(options);
  if (!source) return [];
  return CatalogPreparationReadScope.readAllConfigPlugins(options.catalogReadScope, source);
}

export async function resolvePluginConfigReferenceContext(options: {
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  manifest: NormalizedPluginManifest;
  scope: Scope;
  context?: Scope;
  platform?: PlatformTarget;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  plugins?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
  storeOverrides?: ProposedPluginConfigStores;
  /** Suggestions may proceed with no referenced values from a damaged or unreadable Store. */
  allowInvalidStores?: boolean;
}): Promise<{ context: PluginConfigReferenceContext; evidence: PluginConfigReferenceEvidence[] }> {
  options = { ...options, scope: options.context ?? options.scope };
  const workContext = options.context ? await resolveWorkContext({ cwd: options.cwd, context: options.context }) : undefined;
  const projectRoot = workContext?.projectRoot ?? (options.scope === 'project' ? resolveAwProjectRoot(options.cwd) : '');
  const context: PluginConfigReferenceContext = {
    plugin: options.manifest.name,
    platform: options.platform,
    dependencies: options.manifest.dependencies ?? [],
    plugins: {},
  };
  const evidence: PluginConfigReferenceEvidence[] = [];
  if (!pluginConfigHasExternalReferences(options.manifest)) return { context, evidence };
  const plugins = await resolvePluginConfigDependencyPlugins(options);
  // The current manifest is authoritative for the operation; never substitute another source.
  const current = plugins.find((plugin) => plugin.manifest.name === options.manifest.name);
  const selected = current ? plugins.map((plugin) => plugin === current ? { ...plugin, manifest: options.manifest } : plugin) : plugins;
  const closure = resolvePluginMetaDependencyClosure(selected, [options.manifest.name]);
  const entries: Record<string, PluginConfigReferenceContext['plugins'][string]> = {};
  for (const plugin of closure) {
    if (!plugin.manifest.config) continue;
    entries[plugin.manifest.name] = { definition: selectPluginConfigLayer(plugin.manifest.config, options.platform),
      dependencies: plugin.manifest.dependencies ?? [] };
  }
  const completeContext = { ...context, plugins: entries };
  for (const plugin of closure) {
    if (!plugin.manifest.config || plugin.manifest.name === options.manifest.name) continue;
    const identity = { sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity,
      logicalIdentity: plugin.catalogLogicalIdentity, pluginName: plugin.manifest.name,
      cwd: options.cwd, env: options.env };
    const entry = createReferenceEvidence(plugin, options.platform);
    evidence.push(entry);
    try {
      const storeEvidence = (store: PluginConfigStore) => ({ exists: store.exists, state: store.state,
        ...(store.rawDigest ? { rawDigest: store.rawDigest } : {}) });
      const user = await readPluginConfigStore({ ...identity, scope: 'user', platform: options.platform, storeOverrides: options.storeOverrides })
        .catch((error: unknown) => {
          if (!options.allowInvalidStores) throw error;
          return undefined;
        });
      if (user) entry.stores.user = storeEvidence(user);
      if (!user || (options.allowInvalidStores && user.state === 'invalid')) {
        entries[plugin.manifest.name] = { ...entries[plugin.manifest.name]!, values: {} };
        continue;
      }
      const effective = await resolveEffectivePluginConfigFromStores({ manifest: plugin.manifest,
        targetScope: options.scope, platform: options.platform, projectRoot,
        stores: { user },
        referenceContext: { ...completeContext, plugin: plugin.manifest.name, dependencies: plugin.manifest.dependencies ?? [] } });
      entries[plugin.manifest.name] = { ...entries[plugin.manifest.name]!, values: rawEffectiveValues(effective) };
      entry.sources = effective.sources;
    } catch (error) {
      // An unavailable optional scope still binds Review to the dependency bytes that were read.
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { referenceEvidence: evidence });
    }
  }
  return { context: completeContext, evidence };
}

/** Bind each reviewed layer to its single owner document and same-layer providers. */
export async function collectPluginConfigReferenceEvidence(options: {
  storeOverrides?: ProposedPluginConfigStores;
  plugin: PluginMeta; layers: readonly { pluginName: string; scope: Scope; platform?: PlatformTarget }[];
  plugins: readonly PluginMeta[]; cwd: string; env?: NodeJS.ProcessEnv;
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
}): Promise<PluginConfigReferenceEvidence[]> {
  const plugins = await resolvePluginConfigReferencePlugins({ sourceId: options.plugin.sourceId,
    sourceIdentity: options.plugin.sourceIdentity, logicalIdentity: options.plugin.catalogLogicalIdentity,
    plugins: options.plugins, catalogSource: options.catalogSource, operationContext: options.operationContext,
    catalogReadScope: options.catalogReadScope, env: options.env });
  const byName = new Map([...plugins, options.plugin].map((plugin) => [plugin.manifest.name, plugin]));
  const layers = new Map(options.layers.map((layer) => [`${layer.pluginName}\0${layer.scope}\0${layer.platform ?? 'common'}`, layer]));
  const evidence: PluginConfigReferenceEvidence[] = [];
  for (const [, layer] of [...layers].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    const plugin = byName.get(layer.pluginName);
    if (!plugin) throw new Error(`operationPlanStale: configuration owner ${layer.pluginName} is no longer in the selected source.`);
    const entry = createReferenceEvidence(plugin, layer.platform);
    const user = await readPluginConfigStore({ sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity,
      logicalIdentity: plugin.catalogLogicalIdentity, pluginName: plugin.manifest.name, scope: 'user',
      platform: layer.platform, cwd: options.cwd, env: options.env, storeOverrides: options.storeOverrides });
    entry.stores.user = { exists: user.exists, state: user.state, rawDigest: user.rawDigest };
    evidence.push(entry);
    try {
      const references = await resolvePluginConfigReferenceContext({ sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity,
        logicalIdentity: plugin.catalogLogicalIdentity, manifest: plugin.manifest, scope: layer.scope,
        platform: layer.platform, cwd: options.cwd, env: options.env, storeOverrides: options.storeOverrides, plugins: [...byName.values()] });
      evidence.push(...references.evidence);
      const effective = await resolveEffectivePluginConfigFromStores({ manifest: plugin.manifest, targetScope: layer.scope,
        platform: layer.platform, projectRoot: layer.scope === 'project' ? resolveAwProjectRoot(options.cwd) : '', stores: { user }, referenceContext: references.context });
      entry.sources = effective.sources;
    } catch (error) {
      evidence.push(...((error as { referenceEvidence?: PluginConfigReferenceEvidence[] }).referenceEvidence ?? []));
    }
  }
  return evidence;
}

export interface PluginConfigReferenceConsumerImpact {
  plugin: PluginMeta;
  scope: Scope;
  platform?: PlatformTarget;
  before?: ResolvedEffectivePluginConfig;
  after?: ResolvedEffectivePluginConfig;
  error?: string;
}

function providerReferences(consumer: PluginMeta, provider: PluginMeta, plugins: readonly PluginMeta[], platform?: PlatformTarget): Array<{ field: string; key: string }> {
  const definition = consumer.manifest.config ? selectPluginConfigLayer(consumer.manifest.config, platform) : undefined;
  if (!definition) return [];
  const context: PluginConfigReferenceContext = { plugin: consumer.manifest.name, platform,
    dependencies: consumer.manifest.dependencies ?? [],
    plugins: Object.fromEntries(plugins.filter((plugin) => plugin.manifest.config).map((plugin) => [plugin.manifest.name, {
      definition: selectPluginConfigLayer(plugin.manifest.config!, platform), dependencies: plugin.manifest.dependencies ?? [],
    }])) };
  return getPluginConfigDependencyFields(definition, Object.keys(definition.fields), context)
    .filter((entry) => entry.plugin === provider.manifest.name)
    .flatMap(({ field }) => {
      const schema = provider.manifest.config ? selectPluginConfigLayer(provider.manifest.config, platform).fields[field] : undefined;
      return schema?.type === 'array' && schema.items.type === 'object' && schema.validation?.uniqueBy
        ? [{ field, key: schema.validation.uniqueBy }] : [];
    });
}

export function fragmentProviderKeysForConsumer(consumer: PluginMeta, provider: PluginMeta): string[] {
  if (!consumer.manifest.fragments || !provider.manifest.fragmentProviders) return [];
  if (!(consumer.manifest.dependencies ?? []).includes(provider.manifest.name)) return [];
  const keys = new Set<string>();
  for (const binding of Object.values(consumer.manifest.fragments)) {
    if (binding.plugin !== provider.manifest.name) continue;
    const providerDecl = provider.manifest.fragmentProviders[binding.provider];
    for (const key of providerDecl?.providerConfigKeys ?? []) keys.add(key);
  }
  return [...keys].sort((left, right) => left.localeCompare(right));
}

export async function resolvePluginConfigReferenceConsumers(options: {
  plugin: PluginMeta;
  env?: NodeJS.ProcessEnv;
  plugins?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
  preferences?: PreferencesObservation;
}): Promise<PluginMeta[]> {
  if (!pluginCanHaveConfigConsumers(options.plugin.manifest)) {
    if (options.plugins) {
      assertExplicitReferencePluginsIdentity({
        sourceId: options.plugin.sourceId,
        sourceIdentity: options.plugin.sourceIdentity,
        logicalIdentity: options.plugin.catalogLogicalIdentity,
        plugins: options.plugins,
      });
    } else {
      await resolveConfigSourceForReference({
        sourceId: options.plugin.sourceId,
        sourceIdentity: options.plugin.sourceIdentity,
        logicalIdentity: options.plugin.catalogLogicalIdentity,
        catalogSource: options.catalogSource,
        operationContext: options.operationContext,
        catalogReadScope: options.catalogReadScope,
        env: options.env,
      });
    }
    return [options.plugin];
  }
  const plugins = await resolvePluginConfigReferencePlugins({ sourceId: options.plugin.sourceId,
    sourceIdentity: options.plugin.sourceIdentity, logicalIdentity: options.plugin.catalogLogicalIdentity,
    env: options.env, plugins: options.plugins, catalogSource: options.catalogSource,
    operationContext: options.operationContext, catalogReadScope: options.catalogReadScope });
  const preferences = options.preferences ?? await observePreferences({ scope: 'user', cwd: options.plugin.rootDir, env: options.env });
  return [options.plugin, ...plugins.filter((plugin) => plugin.manifest.name !== options.plugin.manifest.name
    && (fragmentProviderKeysForConsumer(plugin, options.plugin).length > 0
      || configValidationLayers(plugin, preferences).some((platform) => providerReferences(plugin, options.plugin, plugins, platform).length > 0)))];
}

/** The same layers participate in mutation validation, reference discovery and Review evidence. */
export function configValidationLayers(plugin: PluginMeta, preferences: PreferencesObservation): Array<PlatformTarget | undefined> {
  const pluginId = plugin.pluginId ?? (plugin.sourceId ? `${plugin.sourceId}/${plugin.manifest.name}` : plugin.manifest.name);
  return resolveConfigurableLayers(pluginId, plugin.manifest, preferences).map((layer) => layer === 'common' ? undefined : layer);
}

function rawEffectiveValues(config: ResolvedEffectivePluginConfig): Record<string, unknown> {
  const user = config.stores.user!;
  return Object.fromEntries(Object.entries(config.sources).flatMap(([key, source]) => source === 'missing' ? [] : [[key,
    source === 'default' ? config.schema[key]!.default : source === 'common' ? (user.common ?? user.values)[key]
      : user.platforms?.[config.platform!]?.[key]]]));
}

/** Compare actual reference failures. Existing unrelated errors do not block an incremental repair. */
export async function analyzePluginConfigReferenceMutation(options: {
  plugin: PluginMeta;
  scope: Scope;
  context?: Scope;
  platform?: PlatformTarget;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  plugins?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource;
  operationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
  preferences?: PreferencesObservation;
  beforeStores: ProposedPluginConfigStores;
  afterStores: ProposedPluginConfigStores;
}): Promise<{ consumers: PluginConfigReferenceConsumerImpact[]; blockedReferences: Array<Extract<PluginConfigReferenceBlocker, { kind: 'validation' }>>;
  unreadableConsumers: string[]; removesCandidates: boolean; evidence: unknown[] }> {
  options = { ...options, scope: options.context ?? options.scope };
  const result = { consumers: [] as PluginConfigReferenceConsumerImpact[],
    blockedReferences: [] as Array<Extract<PluginConfigReferenceBlocker, { kind: 'validation' }>>,
    unreadableConsumers: [] as string[], removesCandidates: false, evidence: [] as unknown[] };
  if (!pluginCanHaveConfigConsumers(options.plugin.manifest)) return result;
  const preferences = options.preferences ?? await observePreferences(options);
  const layers = configValidationLayers(options.plugin, preferences).filter((platform) => !options.platform || platform === options.platform);
  const potentialFields = layers.some((platform) => options.plugin.manifest.config
    && Object.values(selectPluginConfigLayer(options.plugin.manifest.config, platform).fields).some((field) => field.type === 'array' && field.items.type === 'object'));
  if (!potentialFields) return result;
  const identity = { sourceId: options.plugin.sourceId, sourceIdentity: options.plugin.sourceIdentity,
    logicalIdentity: options.plugin.catalogLogicalIdentity };
  const providerPath = resolvePluginConfigStorePath({ ...identity, pluginName: options.plugin.manifest.name,
    scope: 'user', cwd: options.cwd, env: options.env });
  function providerStore(stores: ProposedPluginConfigStores): PluginConfigStore {
    const entry = stores.get(providerPath);
    if (!entry || entry.sourceIdentity !== identity.sourceIdentity) throw new Error('Missing provider configuration snapshot.');
    return entry.store;
  }
  const commonFields = selectPluginConfigLayer(options.plugin.manifest.config!, undefined).fields;
  const canRemove = layers.some((platform) => Object.entries(selectPluginConfigLayer(options.plugin.manifest.config!, platform).fields).some(([field, schema]) => {
    if (schema.type !== 'array' || schema.items.type !== 'object') return false;
    const key = schema.validation?.uniqueBy;
    if (!key) return false;
    const value = (stores: typeof options.beforeStores) => {
      const user = providerStore(stores);
      const common = user.common ?? (user.platform ? {} : user.values);
      const values = platform ? user.platforms?.[platform] ?? {} : {};
      const inheritsCommon = !platform || Object.hasOwn(commonFields, field) && !schema.platformOnly;
      return Object.hasOwn(values, field) ? values[field] : inheritsCommon && Object.hasOwn(common, field) ? common[field] : schema.default;
    };
    const before = value(options.beforeStores), after = value(options.afterStores);
    if (!Array.isArray(before)) return false;
    const afterKeys = new Set(Array.isArray(after) ? after.map((row) => JSON.stringify((row as Record<string, unknown>)[key])) : []);
    return before.some((row) => !afterKeys.has(JSON.stringify((row as Record<string, unknown>)[key])));
  }));
  let plugins: PluginMeta[];
  try {
    plugins = await resolvePluginConfigReferencePlugins({
      ...identity,
      env: options.env,
      plugins: options.plugins,
      catalogSource: options.catalogSource,
      operationContext: options.operationContext,
      catalogReadScope: options.catalogReadScope,
    });
  } catch (error) {
    if (isCatalogMetadataInvalidError(error)) throw error;
    if (canRemove) result.unreadableConsumers.push(`Active source ${options.plugin.sourceId ?? '<unbound>'}`);
    result.evidence.push({ sourceId: options.plugin.sourceId, unavailable: true });
    return result;
  }
  const consumers = plugins.filter((plugin) => plugin.manifest.name !== options.plugin.manifest.name);
  // A consumer can inherit common values even on platforms the provider never deploys to.
  const consumerLayers = new Map(consumers.map((consumer) => [consumer, configValidationLayers(consumer, preferences)]));
  const affected = new Set(layers);
  if (affected.has(undefined)) {
    for (const active of consumerLayers.values()) for (const platform of active) affected.add(platform);
  }
  for (const platform of affected) {
    const scope = options.scope;
    const resolveProvider = async (stores: typeof options.beforeStores) => {
      const references = pluginConfigHasExternalReferences(options.plugin.manifest)
        ? await resolvePluginConfigReferenceContext({ ...identity, manifest: options.plugin.manifest,
            scope, platform, cwd: options.cwd, env: options.env, plugins,
            storeOverrides: stores }) : undefined;
      return resolveEffectivePluginConfigFromStores({ manifest: options.plugin.manifest,
        targetScope: scope, platform, projectRoot: scope === 'project' ? resolveAwProjectRoot(options.cwd) : '', stores: { user: providerStore(stores) },
        referenceContext: references?.context });
    };
    let providerBefore: ResolvedEffectivePluginConfig;
    let providerAfter: ResolvedEffectivePluginConfig;
    try {
      [providerBefore, providerAfter] = await Promise.all([
        resolveProvider(options.beforeStores), resolveProvider(options.afterStores),
      ]);
    } catch {
      if (canRemove) result.unreadableConsumers.push(`${options.plugin.manifest.name} (${platform ?? 'common'}, ${scope} context)`);
      result.evidence.push({ plugin: options.plugin.manifest.name, scope, platform, unavailable: true });
      continue;
    }
    for (const [consumer, active] of consumerLayers) {
      if (!active.includes(platform)) continue;
      const refs = providerReferences(consumer, options.plugin, plugins, platform);
      if (!refs.length) continue;
      const removes = refs.some((ref) => {
        const keys = (config: ResolvedEffectivePluginConfig) => new Set(
          Array.isArray(config.values[ref.field]) ? (config.values[ref.field] as Record<string, unknown>[])
            .map((row) => JSON.stringify(row[ref.key])) : []);
        const afterKeys = keys(providerAfter);
        return [...keys(providerBefore)].some((key) => !afterKeys.has(key));
      });
      result.removesCandidates ||= removes;
      try {
        const consumerIdentity = { sourceId: consumer.sourceId, sourceIdentity: consumer.sourceIdentity,
          logicalIdentity: consumer.catalogLogicalIdentity, pluginName: consumer.manifest.name,
          cwd: options.cwd, env: options.env };
        const resolveConsumer = async (storeOverrides: ProposedPluginConfigStores) => {
          const user = await readPluginConfigStore({ ...consumerIdentity, scope: 'user', platform, storeOverrides });
          const references = await resolvePluginConfigReferenceContext({ ...identity, manifest: consumer.manifest,
            scope, platform, cwd: options.cwd, env: options.env, plugins, storeOverrides });
          return resolveEffectivePluginConfigFromStores({ manifest: consumer.manifest,
            targetScope: scope, platform, projectRoot: scope === 'project' ? resolveAwProjectRoot(options.cwd) : '', stores: { user },
            referenceContext: references.context, referenceEvidence: references.evidence });
        };
        const [before, after] = await Promise.all([
          resolveConsumer(options.beforeStores), resolveConsumer(options.afterStores),
        ]);
        const validate = (config: ResolvedEffectivePluginConfig) => {
          const candidate = rawEffectiveValues(config);
          const failures: Array<{ issue: PluginConfigValidationIssue; field: string }> = [];
          for (const field of Object.keys(candidate)) {
            const dependencies = getPluginConfigDependencyFields(config.definition, [field], config.referenceContext);
            if (!dependencies.some((entry) => entry.plugin === options.plugin.manifest.name
              && refs.some((ref) => ref.field === entry.field))) continue;
            for (const issue of validatePluginConfigCandidate(config.definition, candidate, [field], config.referenceContext)) {
              if (!issue.code.startsWith('valueRef')) continue;
              if (!issue.path.plugin || issue.path.plugin === consumer.manifest.name) {
                failures.push({ issue, field: issue.path.field });
              } else if (issue.path.plugin === options.plugin.manifest.name
                && refs.some((ref) => ref.field === issue.path.field)) {
                // Reserved values are reported on the source path, even when the selection is included.
                failures.push({ issue, field });
              }
            }
          }
          return failures;
        };
        const issueKey = ({ issue, field }: ReturnType<typeof validate>[number]) => JSON.stringify([field, issue.code, issue.path]);
        const reported = new Set<string>();
        for (const failure of validate(after)) {
          if (!Object.hasOwn(before.values, failure.field) || reported.has(issueKey(failure))) continue;
          reported.add(issueKey(failure));
          const { issue, field } = failure;
          const segments = issue.path.segments ?? [issue.path.field, ...(issue.path.property ? [issue.path.property] : [])];
          const foreign = issue.path.plugin && issue.path.plugin !== consumer.manifest.name;
          let selected: unknown = foreign ? after.referenceContext?.plugins[issue.path.plugin!]?.values
            : rawEffectiveValues(after);
          for (const segment of segments) selected = selected && typeof selected === 'object'
            ? (selected as Record<string | number, unknown>)[segment] : undefined;
          result.blockedReferences.push({
            kind: 'validation',
            provider: `${options.plugin.manifest.name}${foreign ? `/${issue.path.field}` : ''}`,
            key: String(JSON.stringify(selected)),
            consumer: `${consumer.manifest.name}/${field} (${platform ?? 'common'}, ${scope} context)`,
            issueCode: issue.code,
            issuePath: segments.map((segment, index) => typeof segment === 'number' ? `[${segment}]` : index === 0 ? segment : `.${segment}`).join(''),
            issueMessage: issue.message,
          });
        }
        result.consumers.push({ plugin: consumer, scope, platform, before, after });
        result.evidence.push({ plugin: consumer.manifest.name, scope, platform,
          definition: consumer.manifest.config, identity: consumerIdentity,
          stores: Object.fromEntries(Object.entries(before.stores).map(([layer, store]) => [layer,
            { exists: store.exists, state: store.state, rawDigest: store.rawDigest }])),
          references: before.referenceEvidence });
      } catch {
        const location = `${consumer.manifest.name} (${platform ?? 'common'}, ${scope} context)`;
        result.consumers.push({ plugin: consumer, scope, platform, error: location });
        if (removes) result.unreadableConsumers.push(location);
        result.evidence.push({ plugin: consumer.manifest.name, scope, platform, unreadable: true, definition: consumer.manifest.config });
      }
    }
  }
  return result;
}
