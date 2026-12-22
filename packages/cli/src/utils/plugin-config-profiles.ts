import path from 'node:path';
import { readFile } from 'node:fs/promises';

import { isPathInside, readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  PLATFORM_TARGETS, canonicalizePluginConfigValueForSchema, hasConfigProfileIdCollision,
  normalizeConfigProfileCaptureSpec, normalizeConfigProfileDocument, selectPluginConfigLayer,
  stablePluginConfigStringify, validateConfigProfileId, validatePluginConfigValue,
  type ConfigProfileCaptureSpecV1, type ConfigProfileDocumentV1, type ConfigProfileFieldDiff,
  type ConfigProfileLayerPatch, type ConfigProfilePluginEntry, type PlatformTarget,
} from '@lesliechan721/aw-plugin-core/manifest';

import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import { observePreferences } from '../intent/deployment-preferences.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import type { PluginMeta } from '../types.js';
import { withAwHomeMutationLock, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import { CatalogPreparationReadScope, type CatalogOperationContext } from './catalog-operation-context.js';
import { rethrowFatalError } from './codex-executable-discovery.js';
import type { MultiLayerConfigPatchPayload } from './plugin-config-write.js';
import { assertConfigLayerWritable, ConfigLayerError, resolveConfigurableLayers, type ConfigLayer } from './config-platforms.js';
import { checkAwCapabilitySupport } from './manifest.js';
import {
  coercePluginConfigUpdates, assertNoConfigSymlink, atomicRemoveConfigFile, atomicReplaceConfigFile, pluginConfigStoreForLayer,
  projectUnsetEffectiveValue, readPluginConfigStore, replacePluginConfigStoreLayer, resolveEffectivePluginConfig,
  withProposedPluginConfigStores, withoutProposedPluginConfigStores, type PluginConfigStore, type ResolvedEffectivePluginConfig,
} from './plugin-config.js';
import { analyzePluginConfigReferenceMutation, configValidationLayers } from './plugin-config-references.js';
import { assertSafeFileMutationPath } from './safe-fs.js';
import { parseUniqueJson } from './strict-json.js';
import { resolveAwHome } from './state-paths.js';

interface ProfileOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  catalogReadScope?: CatalogPreparationReadScope;
  operationContext?: CatalogOperationContext;
}

interface WriteOptions extends ProfileOptions {
  awHomeMutationToken: AwHomeMutationToken;
}

type ProfileErrorCode = 'profileSourceMissing' | 'profileSourceIdentityMismatch' | 'profilePluginUnavailable'
  | 'profileSchemaInvalid' | 'profileSensitiveFieldDenied' | 'profileInvalid' | 'profileNotFound'
  | 'profileVersionUnsupported' | 'profileAlreadyExists' | 'profileIdCollision' | 'configReferenceInUse' | 'profileDrifted';

export class ConfigProfileError extends Error {
  constructor(readonly code: ProfileErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ConfigProfileError';
  }
}

function invalidSchema(pluginId: string, detail: string): ConfigProfileError {
  return new ConfigProfileError('profileSchemaInvalid', `${pluginId}: ${detail} Review the current configuration schema.`);
}

function denySensitive(pluginId: string, layer: ConfigLayer, key: string): never {
  throw new ConfigProfileError('profileSensitiveFieldDenied', `Remove sensitive field ${pluginId}/${layer}/${key} from the profile.`);
}

export function resolveConfigProfilesDir(env?: NodeJS.ProcessEnv): string {
  return path.join(resolveAwHome(env), 'config-profiles');
}

async function profileFiles(env?: NodeJS.ProcessEnv): Promise<string[]> {
  const dir = resolveConfigProfilesDir(env);
  await assertNoConfigSymlink(resolveAwHome(env), dir);
  return readDirectoryNames(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

function profileTarget(id: string, env?: NodeJS.ProcessEnv) {
  const dir = resolveConfigProfilesDir(env);
  const filePath = path.join(dir, `${validateConfigProfileId(id)}.json`);
  if (!isPathInside(dir, filePath, { allowEqual: false })) throw new ConfigProfileError('profileInvalid', 'Choose a valid profile ID.');
  return { filePath, allowedRoot: resolveAwHome(env) };
}

/** Only a missing file permits creation. Never interpret an unreadable document as absent. */
async function loadProfile(id: string, env?: NodeJS.ProcessEnv, files?: string[]): Promise<ConfigProfileDocumentV1 | undefined> {
  const target = profileTarget(id, env);
  const names = files ?? await profileFiles(env);
  if (hasConfigProfileIdCollision(path.basename(target.filePath), names)) {
    throw new ConfigProfileError('profileIdCollision', 'Profile filename collision. Choose a distinct lowercase ID.');
  }
  await assertSafeFileMutationPath({ ...target, label: 'Configuration profile' });
  const bytes = await readFile(target.filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (bytes === undefined) return undefined;
  try {
    const input = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (input && typeof input === 'object' && 'schemaVersion' in input
      && typeof input.schemaVersion === 'number' && input.schemaVersion > 1) {
      throw new ConfigProfileError('profileVersionUnsupported', 'Use a newer version of aw to read this profile.');
    }
    const document = normalizeConfigProfileDocument(input);
    if (document.id === id && names.includes(`${id}.json`)) return document;
  } catch (error) {
    if (error instanceof ConfigProfileError) throw error;
    // A JSON parser error may contain raw bytes from a credential.
  }
  throw new ConfigProfileError('profileInvalid', `Check ${id}.json for a valid version 1 profile with the same ID.`);
}

async function requireProfile(id: string, env?: NodeJS.ProcessEnv, files?: string[]) {
  const document = await loadProfile(id, env, files);
  if (!document) throw new ConfigProfileError('profileNotFound', `No profile "${id}". Check the profile list.`);
  return document;
}

function mutateProfile<T>(options: WriteOptions, action: () => Promise<T>): Promise<T> {
  if (!options.awHomeMutationToken) throw new Error('An AW_HOME mutation token is required.');
  return withAwHomeMutationLock({ env: options.env, token: options.awHomeMutationToken, action });
}

async function persistProfile(document: ConfigProfileDocumentV1, env?: NodeJS.ProcessEnv) {
  await atomicReplaceConfigFile({ ...profileTarget(document.id, env), mode: 0o600, content: `${JSON.stringify(document, null, 2)}\n` });
}

function platformOf(layer: ConfigLayer): PlatformTarget | undefined {
  return layer === 'common' ? undefined : layer;
}

function patches(entry: ConfigProfilePluginEntry): Array<[ConfigLayer, ConfigProfileLayerPatch]> {
  const result: Array<[ConfigLayer, ConfigProfileLayerPatch]> = [];
  if (entry.common) result.push(['common', entry.common]);
  for (const target of PLATFORM_TARGETS) {
    const patch = entry.platforms?.[target];
    if (patch) result.push([target, patch]);
  }
  return result;
}

function fieldKeys(patch: ConfigProfileLayerPatch): string[] {
  return [...Object.keys(patch.set ?? {}), ...(patch.unset ?? [])];
}

function rethrowSharedFailure(error: unknown, signal?: AbortSignal) {
  rethrowFatalError(error);
  if (error instanceof ConfigLayerError || recoveryInterruptionCode(error, signal)) throw error;
}

async function currentCatalog(options: ProfileOptions, pluginIds?: string[], mode: 'strict' | 'list' = 'strict') {
  const scope = options.catalogReadScope ?? new CatalogPreparationReadScope({ env: options.env, signal: options.signal });
  const catalog = options.operationContext?.catalog ?? await scope.resolveManifestOnly({ env: options.env });
  const sources = new Map<string, string>();
  const plugins = new Map<string, PluginMeta>();
  const sourceContentDigests = new Map<string, string>();
  const requested = pluginIds && new Set(pluginIds.map((id) => id.split('/')[0]));
  for (const { resolution: source } of catalog.sources) {
    if (!source || (requested && !requested.has(source.sourceId))) continue;
    // Only listing can omit a broken source. Writes need the complete consumer inventory.
    let all: PluginMeta[];
    try {
      all = await CatalogPreparationReadScope.readAllConfigPlugins(scope, source);
    } catch (error) {
      if (mode !== 'list') throw error;
      rethrowSharedFailure(error, options.signal);
      continue;
    }
    sources.set(source.sourceId, source.sourceIdentity);
    for (const { name, contentDigest } of source.manifest.entries) sourceContentDigests.set(`${source.sourceId}/${name}`, contentDigest);
    for (const plugin of all) {
      if (checkAwCapabilitySupport(plugin.manifest.requires?.aw.capabilities ?? [], IMPLEMENTED_AW_CAPABILITIES).supported) {
        plugins.set(`${source.sourceId}/${plugin.manifest.name}`, plugin);
      }
    }
  }
  const preferences = await observePreferences({ scope: 'user', cwd: options.cwd, env: options.env });
  // One list/inspection must compare every document with the same unmodified disk values.
  let baseline: Promise<Map<string, BoundStore>> | undefined;
  return { sources, plugins, sourceContentDigests, preferences, baseline: () => baseline ??= readBaseline(options, plugins.values()) };
}

type ProfileCatalog = Awaited<ReturnType<typeof currentCatalog>>;

function activePlugin(catalog: ProfileCatalog, pluginId: string, binding?: ConfigProfilePluginEntry['binding']) {
  const sourceId = pluginId.split('/')[0]!;
  const sourceIdentity = catalog.sources.get(sourceId);
  if (!sourceIdentity) throw new ConfigProfileError('profileSourceMissing', `Restore or sync the Active source for ${pluginId}.`);
  if (binding && binding.sourceIdentity !== sourceIdentity) {
    throw new ConfigProfileError('profileSourceIdentityMismatch', `The source for ${pluginId} changed. Review it before recapturing.`);
  }
  const plugin = catalog.plugins.get(pluginId);
  if (!plugin) throw new ConfigProfileError('profilePluginUnavailable', `Restore ${pluginId} or remove it from this profile.`);
  if (!plugin.manifest.config) throw invalidSchema(pluginId, 'No configuration definition.');
  return plugin;
}

function checkSensitiveFields(document: ConfigProfileDocumentV1, catalog: ProfileCatalog): void {
  for (const [id, entry] of Object.entries(document.plugins)) {
    const config = catalog.plugins.get(id)?.manifest.config;
    if (!config) continue;
    for (const [layer, patch] of patches(entry)) {
      const fields = selectPluginConfigLayer(config, platformOf(layer)).fields;
      for (const key of fieldKeys(patch)) {
        if (fields[key]?.sensitive) denySensitive(id, layer, key);
      }
    }
  }
}

function normalizeForCatalog(document: ConfigProfileDocumentV1, catalog: ProfileCatalog): ConfigProfileDocumentV1 {
  checkSensitiveFields(document, catalog);
  for (const [id, entry] of Object.entries(document.plugins)) {
    const plugin = activePlugin(catalog, id, entry.binding);
    const allowed = resolveConfigurableLayers(id, plugin.manifest, catalog.preferences);
    for (const [layer] of patches(entry)) {
      if (!allowed.includes(layer)) throw invalidSchema(id, `Enable or remove the ${layer} layer.`);
    }
  }
  try {
    return normalizeConfigProfileDocument(document, (id, layer) =>
      selectPluginConfigLayer(catalog.plugins.get(id)!.manifest.config!, platformOf(layer)));
  } catch {
    // Validation paths can include private, user-supplied object keys.
    throw invalidSchema(document.id, 'Remove unknown fields and correct invalid values.');
  }
}

export async function readConfigProfile(options: ProfileOptions & { id: string }): Promise<ConfigProfileDocumentV1> {
  const document = await requireProfile(options.id, options.env);
  return normalizeForCatalog(document, await currentCatalog(options, Object.keys(document.plugins)));
}

export async function deleteConfigProfile(options: WriteOptions & { id: string }) {
  return mutateProfile(options, async () => {
    const document = await requireProfile(options.id, options.env);
    const deleted = await atomicRemoveConfigFile(profileTarget(document.id, options.env));
    return { id: document.id, deleted };
  });
}

interface BoundStore {
  pluginId: string;
  store: PluginConfigStore;
  sourceIdentity: string;
}

async function readBaseline(options: ProfileOptions, plugins: Iterable<PluginMeta>): Promise<Map<string, BoundStore>> {
  return withoutProposedPluginConfigStores(async () => {
    const beforeStores = new Map<string, BoundStore>();
    for (const plugin of plugins) {
      if (!plugin.manifest.config) continue;
      const pluginId = plugin.pluginId!;
      const sourceIdentity = plugin.sourceIdentity!;
      const store = await readPluginConfigStore({ sourceId: plugin.sourceId, sourceIdentity, pluginName: plugin.manifest.name,
        scope: 'user', cwd: options.cwd, env: options.env });
      beforeStores.set(store.path, { pluginId, sourceIdentity, store });
    }
    return beforeStores;
  });
}

export function buildJointProposedStores(beforeStores: ReadonlyMap<string, BoundStore>, profileEntries: ConfigProfileDocumentV1['plugins']) {
  const afterStores = new Map(beforeStores);
  const byId = new Map([...beforeStores.values()].map((entry) => [entry.pluginId, entry]));
  for (const [id, entry] of Object.entries(profileEntries)) {
    const baseline = byId.get(id);
    if (!baseline || baseline.sourceIdentity !== entry.binding.sourceIdentity || baseline.store.invalidCode === 'identityMismatch') {
      throw new ConfigProfileError('profileSourceIdentityMismatch', `Check the saved source binding for ${id}.`);
    }
    let { store } = baseline;
    if (store.state === 'invalid') throw invalidSchema(id, 'Repair the saved configuration.');
    for (const [layer, patch] of patches(entry)) {
      const platform = platformOf(layer);
      const values = { ...pluginConfigStoreForLayer(store, platform).values, ...patch.set };
      for (const key of patch.unset ?? []) delete values[key];
      store = replacePluginConfigStoreLayer(store, values, platform);
    }
    afterStores.set(store.path, { ...baseline, store: pluginConfigStoreForLayer(store) });
  }
  return afterStores;
}

function jointView(raw: ConfigProfileDocumentV1, catalog: ProfileCatalog) {
  return proposeChanges(normalizeForCatalog(raw, catalog), catalog);
}

async function proposeChanges<T extends Pick<ConfigProfileDocumentV1, 'plugins'>>(document: T, catalog: ProfileCatalog) {
  const beforeStores = await catalog.baseline();
  const afterStores = buildJointProposedStores(beforeStores, document.plugins);
  return { document, plugins: catalog.plugins, sourceContentDigests: catalog.sourceContentDigests, beforeStores, afterStores };
}

type JointView = Awaited<ReturnType<typeof proposeChanges>>;

/** A stdin patch can contain credentials. Keep it out of persisted profiles and their public diff views. */
export async function validateMultiLayerPatch(options: ProfileOptions & MultiLayerConfigPatchPayload & {
  pluginId: string; sourceIdentity: string;
}) {
  const { pluginId, sourceIdentity, layers } = options;
  const catalog = await currentCatalog(options, [pluginId]);
  const entry: ConfigProfilePluginEntry = { binding: { kind: 'source', sourceIdentity } };
  const plugin = activePlugin(catalog, pluginId, entry.binding);
  const before = [...(await catalog.baseline()).values()].find(item => item.pluginId === pluginId)!;
  for (const layer of ['common', ...PLATFORM_TARGETS] as const) {
    const patch = layer === 'common' ? layers.common : layers.platforms?.[layer];
    if (!patch) continue;
    const platform = platformOf(layer);
    assertConfigLayerWritable(pluginId, plugin.manifest, catalog.preferences, platform);
    const fields = selectPluginConfigLayer(plugin.manifest.config!, platform).fields;
    const saved = pluginConfigStoreForLayer(before.store, platform).values;
    if (patch.unset?.some(key => !Object.hasOwn(saved, key) || !Object.hasOwn(fields, key))
      || Object.keys(patch.set ?? {}).some(key => !Object.hasOwn(fields, key))) {
      throw invalidSchema(pluginId, 'Check the fields in each layer.');
    }
    const set = await coercePluginConfigUpdates({ schema: fields, cwd: options.cwd, updates: patch.set ?? {} })
      .catch(() => { throw invalidSchema(pluginId, 'Check the values in each layer.'); });
    const normalized = { set, unset: patch.unset };
    if (platform) (entry.platforms ??= {})[platform] = normalized;
    else entry.common = normalized;
  }
  const joint = await proposeChanges({ plugins: { [pluginId]: entry } }, catalog);
  await validateJoint(options, joint, catalog);
  return joint;
}

function effectiveLayer(options: ProfileOptions, joint: JointView, plugin: PluginMeta, platform?: PlatformTarget) {
  return resolveEffectivePluginConfig({
    storeOverrides: joint.afterStores,
    cwd: options.cwd, env: options.env, sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity,
    manifest: plugin.manifest, platform, referencePlugins: [...joint.plugins.values()],
  });
}

async function validateJoint(options: ProfileOptions, joint: JointView, catalog: ProfileCatalog): Promise<void> {
  const ids = Object.keys(joint.document.plugins);
  const plugins = [...joint.plugins.values()];
  // A managed consumer may precede its provider. Report broken references consistently in either order.
  for (const id of ids) {
    const impact = await analyzePluginConfigReferenceMutation({ plugin: joint.plugins.get(id)!, scope: 'user', cwd: options.cwd, env: options.env,
      plugins, preferences: catalog.preferences,
      beforeStores: joint.beforeStores, afterStores: joint.afterStores });
    const blocked = impact.blockedReferences[0]?.consumer ?? impact.unreadableConsumers[0];
    if (blocked) throw new ConfigProfileError('configReferenceInUse', `Review the reference from ${blocked} to ${id} before saving.`);
  }
  for (const id of ids) {
    const plugin = joint.plugins.get(id)!;
    for (const platform of configValidationLayers(plugin, catalog.preferences)) {
      const config = await effectiveLayer(options, joint, plugin, platform).catch((error: unknown) => {
        if (recoveryInterruptionCode(error) || !(error instanceof Error && 'referenceEvidence' in error)) throw error;
        throw invalidSchema(id, 'Check the saved configuration of referenced plugins.');
      });
      const issue = config.issues[0];
      if (issue) throw invalidSchema(id, `Fix ${platform ?? 'common'}/${issue.key} (${issue.code ?? issue.type}).`);
    }
  }
}

export async function validateConfigProfileDocument(options: ProfileOptions & { document: unknown }): Promise<JointView> {
  const document = normalizeConfigProfileDocument(options.document);
  const catalog = await currentCatalog(options, Object.keys(document.plugins));
  const joint = await jointView(document, catalog);
  await validateJoint(options, joint, catalog);
  return joint;
}

export async function editConfigProfile(options: ProfileOptions & {
  id: string; document: unknown; create?: boolean;
} & ({ dryRun: true } | { dryRun?: false; awHomeMutationToken: AwHomeMutationToken })) {
  const edit = async () => {
    const existing = await loadProfile(options.id, options.env);
    if (!existing && !options.create) throw new ConfigProfileError('profileNotFound', 'Use --create to create this profile.');
    const input = normalizeConfigProfileDocument(options.document);
    if (input.id !== options.id) throw new ConfigProfileError('profileInvalid', 'The profile ID must match the requested ID.');
    const catalog = await currentCatalog(options, Object.keys(input.plugins));
    const joint = await jointView(input, catalog);
    await validateJoint(options, joint, catalog);
    if (!options.dryRun) await persistProfile(joint.document, options.env);
    return { document: joint.document, created: !existing, dryRun: Boolean(options.dryRun) };
  };
  return options.dryRun ? edit() : mutateProfile(options, edit);
}

export interface ConfigProfileReadOptions {
  profileId?: string;
  profileDraft?: unknown;
}

/** An in-progress edit can still have dangling consumer selections. Only saving enforces closure. */
export async function withConfigProfileView<T>(options: ProfileOptions & ConfigProfileReadOptions, read: () => Promise<T>,
  unavailable?: (diffs: ConfigProfileFieldDiff[], error: ConfigProfileError) => T): Promise<T> {
  if (options.profileId !== undefined && options.profileDraft !== undefined) {
    throw new ConfigProfileError('profileInvalid', 'Choose a saved profile or a draft.');
  }
  let document: ConfigProfileDocumentV1;
  if (options.profileId === undefined) {
    try {
      document = normalizeConfigProfileDocument(options.profileDraft);
    } catch {
      throw new ConfigProfileError('profileInvalid', 'Supply a valid version 1 draft with at least one plugin.');
    }
  } else {
    document = await requireProfile(options.profileId, options.env);
  }
  const catalog = await currentCatalog(options, Object.keys(document.plugins));
  let joint: JointView;
  try {
    joint = await jointView(document, catalog);
  } catch (error) {
    if (!unavailable || !(error instanceof ConfigProfileError) || error.code === 'profileSensitiveFieldDenied') throw error;
    return unavailable(unavailableDiffs(document), error);
  }
  return withProposedPluginConfigStores(joint.afterStores, read);
}

type Selection = ConfigProfileCaptureSpecV1['selections'][number];
type CaptureOptions = WriteOptions & {
  id?: string; name?: string; description?: string; overwrite?: boolean; spec?: unknown;
  pluginIds?: string[]; layers?: ConfigLayer[]; includeFields?: string[]; excludeFields?: string[];
};

function captureSelections(options: CaptureOptions, existing: ConfigProfileDocumentV1 | undefined,
  catalog: ProfileCatalog, stored: ReadonlyMap<string, PluginConfigStore>): Selection[] {
  const { pluginIds, layers, includeFields, excludeFields } = options;
  if (existing) {
    return Object.entries(existing.plugins).map(([pluginId, entry]) => ({
      pluginId, layers: patches(entry).map(([layer, patch]) => ({ layer, includeFields: fieldKeys(patch) })),
    }));
  }
  const selections: Selection[] = [];
  for (const pluginId of pluginIds ?? stored.keys()) {
    const store = stored.get(pluginId);
    if (!pluginIds && !store?.exists) continue;
    const plugin = activePlugin(catalog, pluginId);
    const configurable = resolveConfigurableLayers(pluginId, plugin.manifest, catalog.preferences);
    const selected = pluginIds ? layers ?? configurable : configurable.filter((layer) =>
      (!layers || layers.includes(layer)) && Object.keys(pluginConfigStoreForLayer(store!, platformOf(layer)).values).length);
    if (selected.length) selections.push({ pluginId, layers: selected.map((layer) => ({
      layer, ...(includeFields && { includeFields }), ...(excludeFields && { excludeFields }),
    })) });
  }
  return selections;
}

export async function captureConfigProfile(options: CaptureOptions) {
  return mutateProfile(options, async () => {
    const spec = options.spec === undefined ? undefined : normalizeConfigProfileCaptureSpec(options.spec);
    const id = validateConfigProfileId(spec?.id ?? options.id);
    if (options.id !== undefined && options.id !== id) throw new ConfigProfileError('profileInvalid', 'Check the requested profile ID.');
    const existing = await loadProfile(id, options.env);
    if (existing && !(spec?.overwrite ?? options.overwrite)) {
      throw new ConfigProfileError('profileAlreadyExists', 'Use --overwrite to update this profile.');
    }
    const selectedIds = spec?.selections.map(({ pluginId }) => pluginId) ?? options.pluginIds;
    const reuse = options.overwrite && !selectedIds && !options.layers && !options.includeFields && !options.excludeFields;
    if (reuse && !existing) throw new ConfigProfileError('profileNotFound', 'Select a new scope to create this profile.');
    const catalog = await currentCatalog(options, reuse ? Object.keys(existing!.plugins) : selectedIds);
    const baseline = await catalog.baseline();
    const stores = new Map([...baseline.values()].map(({ pluginId, store }) => [pluginId, store]));
    const raw = spec?.selections ?? captureSelections(options, reuse ? existing : undefined, catalog, stores);
    if (!raw.length) throw new ConfigProfileError('profileInvalid', 'No saved active configuration. Select a plugin explicitly.');
    const name = spec?.name ?? options.name ?? existing?.name ?? id;
    const description = spec?.description ?? options.description ?? existing?.description;
    const { selections } = spec ?? normalizeConfigProfileCaptureSpec({ id, name, description, selections: raw });
    const plugins: ConfigProfileDocumentV1['plugins'] = {};
    const excludedSensitiveFields: Pick<ConfigProfileFieldDiff, 'pluginId' | 'layer' | 'fieldKey'>[] = [];
    for (const { pluginId, layers } of selections) {
      const plugin = activePlugin(catalog, pluginId);
      const store = stores.get(pluginId)!;
      if (store.state === 'invalid') throw invalidSchema(pluginId, 'Repair the saved configuration before capture.');
      const entry: ConfigProfilePluginEntry = plugins[pluginId] ?? { binding: { kind: 'source', sourceIdentity: plugin.sourceIdentity! } };
      const allowed = resolveConfigurableLayers(pluginId, plugin.manifest, catalog.preferences);
      for (const { layer, includeFields, excludeFields } of layers) {
        if (!allowed.includes(layer)) {
          throw invalidSchema(pluginId, `Enable the ${layer} layer.`);
        }
        const platform = platformOf(layer);
        const fields = selectPluginConfigLayer(plugin.manifest.config!, platform).fields;
        const values = pluginConfigStoreForLayer(store, platform).values;
        const patch: ConfigProfileLayerPatch = {};
        for (const fieldKey of includeFields ?? Object.keys(fields)) {
          if (excludeFields?.includes(fieldKey)) continue;
          if (!Object.hasOwn(fields, fieldKey)) throw invalidSchema(pluginId, `Unknown field ${layer}/${fieldKey}.`);
          if (fields[fieldKey]!.sensitive) {
            if (includeFields && !reuse) denySensitive(pluginId, layer, fieldKey);
            excludedSensitiveFields.push({ pluginId, layer, fieldKey });
            continue;
          }
          if (Object.hasOwn(values, fieldKey)) (patch.set ??= {})[fieldKey] = values[fieldKey]!;
          else (patch.unset ??= []).push(fieldKey);
        }
        if (!patch.set && !patch.unset) continue;
        if (platform ? entry.platforms?.[platform] : entry.common) throw invalidSchema(pluginId, `Duplicate layer ${layer}.`);
        if (platform) (entry.platforms ??= {})[platform] = patch;
        else entry.common = patch;
        plugins[pluginId] = entry;
      }
    }
    if (!Object.keys(plugins).length) throw new ConfigProfileError('profileInvalid', 'Select a non-sensitive plugin field.');
    const document = normalizeForCatalog({ schemaVersion: 1, id, name, description, plugins }, catalog);
    await persistProfile(document, options.env);
    return { document, excludedSensitiveFields };
  });
}

interface ProfileSummary {
  id: string;
  name: string;
  description?: string;
  status: 'matched' | 'drifted' | 'invalid';
  diffCount: number;
  code?: ProfileErrorCode;
  invalidCode?: ProfileErrorCode;
  message?: string;
}

export interface ConfigProfileInspection extends ProfileSummary {
  redactedFields?: Pick<ConfigProfileFieldDiff, 'pluginId' | 'layer' | 'fieldKey'>[];
  document: ConfigProfileDocumentV1;
  diffs: ConfigProfileFieldDiff[];
}

function unavailableDiffs(document: ConfigProfileDocumentV1): ConfigProfileFieldDiff[] {
  const diffs: ConfigProfileFieldDiff[] = [];
  for (const [pluginId, entry] of Object.entries(document.plugins)) {
    for (const [layer, patch] of patches(entry)) {
      for (const fieldKey of fieldKeys(patch)) {
        diffs.push({ pluginId, layer, fieldKey, currentValue: '[redacted]',
          ...(Object.hasOwn(patch.set ?? {}, fieldKey)
            ? { kind: 'change', targetValue: '[redacted]' } : { kind: 'unset' }) });
      }
    }
  }
  return diffs;
}

function compareField(field: ReturnType<typeof selectPluginConfigLayer>['fields'][string],
  saved: PluginConfigStore['values'], patch: ConfigProfileLayerPatch, fieldKey: string): Pick<ConfigProfileFieldDiff,
  'kind' | 'currentValue' | 'targetValue'> {
  const raw = Object.hasOwn(saved, fieldKey) ? saved[fieldKey] : undefined;
  const invalid = raw !== undefined && validatePluginConfigValue(field, raw, fieldKey).length > 0;
  const currentValue = raw === undefined ? undefined : invalid ? '[redacted]' : canonicalizePluginConfigValueForSchema(field, raw);
  const targetValue = patch.set && Object.hasOwn(patch.set, fieldKey) ? patch.set[fieldKey] : undefined;
  const kind = currentValue === undefined ? targetValue === undefined ? 'unchanged' : 'add'
    : targetValue === undefined ? 'unset'
    : !invalid && stablePluginConfigStringify(currentValue) === stablePluginConfigStringify(targetValue) ? 'unchanged' : 'change';
  return { kind, ...(currentValue !== undefined && { currentValue }), ...(targetValue !== undefined && { targetValue }) };
}

async function inspectInvalidFields(options: ProfileOptions, document: ConfigProfileDocumentV1, catalog: ProfileCatalog) {
  const beforeStores = await catalog.baseline();
  const stores = new Map([...beforeStores.values()].map(({ pluginId, store }) => [pluginId, store]));
  const verified: ConfigProfileDocumentV1['plugins'] = {};
  const redactedFields: NonNullable<ConfigProfileInspection['redactedFields']> = [];
  const diffs: ConfigProfileFieldDiff[] = [];
  for (const [pluginId, entry] of Object.entries(document.plugins)) {
    const plugin = catalog.plugins.get(pluginId);
    const trusted = plugin?.sourceIdentity === entry.binding.sourceIdentity ? plugin.manifest.config : undefined;
    const allowed = plugin && trusted ? resolveConfigurableLayers(pluginId, plugin.manifest, catalog.preferences) : [];
    const store = stores.get(pluginId);
    for (const [layer, patch] of patches(entry)) {
      const platform = platformOf(layer);
      const fields = trusted && allowed.includes(layer) ? selectPluginConfigLayer(trusted, platform).fields : undefined;
      const known: ConfigProfileLayerPatch = {};
      for (const fieldKey of fieldKeys(patch)) {
        const location = { pluginId, layer, fieldKey };
        const field = fields && Object.hasOwn(fields, fieldKey) ? fields[fieldKey] : undefined;
        const set = patch.set && Object.hasOwn(patch.set, fieldKey);
        if (field && !field.sensitive) {
          if (!store || store.state === 'invalid') diffs.push({ ...location, ...compareField(field, {}, patch, fieldKey) });
          else if (set) (known.set ??= {})[fieldKey] = patch.set![fieldKey]!;
          else (known.unset ??= []).push(fieldKey);
          continue;
        }
        if (set) {
          patch.set![fieldKey] = '[redacted]';
          redactedFields.push(location);
        }
        diffs.push({ ...location, currentValue: '[redacted]', ...(set
          ? { kind: 'change', targetValue: '[redacted]' } : { kind: 'unset' }) });
      }
      if (!known.set && !known.unset) continue;
      const target: ConfigProfilePluginEntry = verified[pluginId] ??= { binding: entry.binding };
      if (platform) (target.platforms ??= {})[platform] = known;
      else target.common = known;
    }
  }
  // Resolve all trusted edits together so an unset sees proposed common values and reference providers.
  const afterStores = buildJointProposedStores(beforeStores, verified);
  diffs.push(...await compareFields(options, { document: { ...document, plugins: verified },
    beforeStores, afterStores, plugins: catalog.plugins, sourceContentDigests: catalog.sourceContentDigests }));
  return { diffs, redactedFields };
}

export async function compareFields(options: ProfileOptions, joint: JointView): Promise<ConfigProfileFieldDiff[]> {
  const diffs: ConfigProfileFieldDiff[] = [];
  for (const { pluginId, store } of joint.beforeStores.values()) {
    const entry = joint.document.plugins[pluginId];
    if (!entry) continue;
    const plugin = joint.plugins.get(pluginId)!;
    for (const [layer, patch] of patches(entry)) {
      const platform = platformOf(layer);
      const schema = selectPluginConfigLayer(plugin.manifest.config!, platform).fields;
      const saved = pluginConfigStoreForLayer(store, platform).values;
      let effective: ResolvedEffectivePluginConfig | undefined;
      if (patch.unset?.some((key) => Object.hasOwn(saved, key))) {
        try {
          effective = await effectiveLayer(options, joint, plugin, platform);
        } catch (error) {
          if (recoveryInterruptionCode(error)) throw error;
          // Keep the saved diff even when a provider prevents verifying the fallback.
        }
      }
      for (const fieldKey of fieldKeys(patch)) {
        const diff = compareField(schema[fieldKey]!, saved, patch, fieldKey);
        diffs.push({ pluginId, layer, fieldKey, ...diff,
          ...(diff.kind === 'unset' && effective && { effectiveAfterUnset: projectUnsetEffectiveValue(effective, fieldKey) }) });
      }
    }
  }
  return diffs;
}

async function inspectDocument(options: ProfileOptions, document: ConfigProfileDocumentV1,
  catalog: ProfileCatalog): Promise<ConfigProfileInspection> {
  const { id, name, description } = document;
  let diffs: ConfigProfileFieldDiff[] | undefined;
  let redactedFields: ConfigProfileInspection['redactedFields'];
  let problem: ConfigProfileError | undefined;
  try {
    const joint = await jointView(document, catalog);
    document = joint.document;
    diffs = await compareFields(options, joint);
    await validateJoint(options, joint, catalog);
  } catch (error) {
    if (!(error instanceof ConfigProfileError) || error.code === 'profileSensitiveFieldDenied') throw error;
    problem = error.code === 'configReferenceInUse' ? invalidSchema(document.id, error.message) : error;
    if (!diffs) {
      document = structuredClone(document);
      ({ diffs, redactedFields } = await inspectInvalidFields(options, document, catalog));
    }
  }
  const diffCount = diffs.filter(({ kind }) => kind !== 'unchanged').length;
  return { id, name, description, document, diffs, diffCount,
    ...(redactedFields?.length && { redactedFields }),
    status: problem ? 'invalid' : diffCount ? 'drifted' : 'matched',
    ...(problem && { code: problem.code, message: problem.message }) };
}

export async function inspectConfigProfile(options: ProfileOptions & { id: string }): Promise<ConfigProfileInspection> {
  const document = await requireProfile(options.id, options.env);
  return inspectDocument(options, document, await currentCatalog(options, Object.keys(document.plugins)));
}

export async function listConfigProfiles(options: ProfileOptions): Promise<ProfileSummary[]> {
  const files = await profileFiles(options.env);
  const documents: ConfigProfileDocumentV1[] = [];
  const result: ProfileSummary[] = [];
  function invalid(id: string, error: unknown) {
    rethrowSharedFailure(error, options.signal);
    const code = error instanceof ConfigProfileError ? error.code : 'profileInvalid';
    result.push({ id, name: id, status: 'invalid', diffCount: 0, code, invalidCode: code });
  }
  const ids = new Set(files.filter((name) => /\.json$/iu.test(name)).map((file) => file.slice(0, -5)));
  for (const id of ids) {
    try {
      documents.push(await requireProfile(id, options.env, files));
    } catch (error) {
      invalid(id, error);
    }
  }
  if (documents.length) {
    const catalog = await currentCatalog(options, documents.flatMap((doc) => Object.keys(doc.plugins)), 'list');
    for (const document of documents) {
      try {
        const { diffs: _, document: _document, redactedFields: _fields, ...summary } = await inspectDocument(options, document, catalog);
        result.push({ ...summary, ...(summary.code && { invalidCode: summary.code }) });
      } catch (error) {
        invalid(document.id, error);
      }
    }
  }
  return result.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
