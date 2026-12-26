import path from 'node:path';
import { readFile } from 'node:fs/promises';

import { isPathInside, readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  PLATFORM_TARGETS, canonicalizePluginConfigValueForSchema, hasConfigProfileIdCollision,
  diffConfigProfileSnapshots, normalizeConfigProfileState, normalizeConfigProfileDocument, selectPluginConfigLayer,
  validateConfigProfileId, validatePluginConfigValue,
  type ConfigProfileStateV1, type ConfigProfileDocumentV2, type ConfigProfileFieldDiff,
  type ConfigProfileLayerSnapshotV2, type ConfigProfilePluginSnapshotV2, type PlatformTarget,
} from '@lesliechan721/aw-plugin-core/manifest';

import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import { observePreferences } from '../intent/deployment-preferences.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import type { PluginMeta } from '../types.js';
import { withAwHomeMutationLock, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import { isCatalogMetadataInvalidError } from './catalog-generation-error.js';
import { CatalogPreparationReadScope, type CatalogOperationContext, type ConfigCatalogSource } from './catalog-operation-context.js';
import { rethrowFatalError } from './codex-executable-discovery.js';
import type { MultiLayerConfigPatchPayload } from './plugin-config-write.js';
import { assertConfigLayerWritable, ConfigLayerError, resolveConfigurableLayers, type ConfigLayer } from './config-platforms.js';
import { checkAwCapabilitySupport } from './manifest.js';
import {
  isPluginConfigValue, coercePluginConfigUpdates, assertNoConfigSymlink, atomicRemoveConfigFile, atomicReplaceConfigFile,
  listNamespacedPluginConfigStoreIdentities, pluginConfigStoreForLayer,
  projectUnsetEffectiveValue, readPluginConfigStore, replacePluginConfigStoreLayer, resolveEffectivePluginConfig,
  withProposedPluginConfigStores, withoutProposedPluginConfigStores, type PluginConfigStore,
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
  | 'profileStateInvalid' | 'profileDefaultProtected' | 'profileActiveProtected' | 'profileVersionUnsupported'
  | 'profileAlreadyExists' | 'profileIdCollision' | 'configReferenceInUse' | 'profileDrifted';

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

function target(name: string, env?: NodeJS.ProcessEnv) {
  const dir = resolveConfigProfilesDir(env);
  const filePath = path.join(dir, name);
  if (!isPathInside(dir, filePath, { allowEqual: false })) throw new ConfigProfileError('profileInvalid', 'Choose a valid profile ID.');
  return { filePath, allowedRoot: resolveAwHome(env) };
}

async function readJson(name: string, files: string[], env?: NodeJS.ProcessEnv) {
  if (hasConfigProfileIdCollision(name, files)) {
    throw new ConfigProfileError('profileIdCollision', 'Profile filename collision. Choose a distinct lowercase ID.');
  }
  const location = target(name, env);
  await assertSafeFileMutationPath({ ...location, label: 'Configuration profile' });
  if (!files.includes(name)) return;
  const bytes = await readFile(location.filePath);
  return parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function readState(env?: NodeJS.ProcessEnv) {
  try {
    const files = await profileFiles(env);
    const input = await readJson('_state.json', files, env);
    const state = input === undefined ? undefined : normalizeConfigProfileState(input);
    return { files, state, activeProfileId: state?.activeProfileId ?? 'default' };
  } catch {
    throw new ConfigProfileError('profileStateInvalid',
      'Check config-profiles for a symbolic link or damaged _state.json. Restore the original state file or move it aside to use default.');
  }
}

type ProfileState = Awaited<ReturnType<typeof readState>>;

async function loadProfile(id: string, state: ProfileState, env?: NodeJS.ProcessEnv): Promise<ConfigProfileDocumentV2 | undefined> {
  try {
    const input = await readJson(validateConfigProfileId(id) + '.json', state.files, env);
    if (input === undefined) return;
    if (input && typeof input === 'object' && 'schemaVersion' in input && input.schemaVersion !== 2) {
      throw new ConfigProfileError('profileVersionUnsupported', `Back up ${id}.json and restore a version 2 profile.`);
    }
    const document = normalizeConfigProfileDocument(input);
    if (document.id === id) return document;
  } catch (error) {
    if (error instanceof ConfigProfileError) throw error;
    // Parser diagnostics can contain raw credential bytes.
  }
  throw new ConfigProfileError('profileInvalid', `Check ${id}.json for a regular version 2 profile with the same ID. Restore it from backup.`);
}

function mutateProfile<T>(options: WriteOptions, action: () => Promise<T>): Promise<T> {
  if (!options.awHomeMutationToken) throw new Error('An AW_HOME mutation token is required.');
  // Profile metadata does not change the reviewed renderer inputs or invalidate a prepared Store handoff.
  return withAwHomeMutationLock({ env: options.env, token: options.awHomeMutationToken, tracksWrites: true, action });
}

async function persist(options: WriteOptions, value: ConfigProfileDocumentV2 | ConfigProfileStateV1) {
  const name = value.schemaVersion === 1 ? '_state.json' : validateConfigProfileId(value.id) + '.json';
  await mutateProfile(options, () => atomicReplaceConfigFile({ ...target(name, options.env), mode: 0o600, flush: true,
    content: JSON.stringify(value, null, 2) + '\n' }));
}

function platformOf(layer: ConfigLayer): PlatformTarget | undefined {
  return layer === 'common' ? undefined : layer;
}

function snapshots(entry: ConfigProfilePluginSnapshotV2): Array<[ConfigLayer, ConfigProfileLayerSnapshotV2]> {
  const result: Array<[ConfigLayer, ConfigProfileLayerSnapshotV2]> = [];
  if (entry.common) result.push(['common', entry.common]);
  for (const target of PLATFORM_TARGETS) {
    const patch = entry.platforms?.[target];
    if (patch) result.push([target, patch]);
  }
  return result;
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

function activePlugin(catalog: ProfileCatalog, pluginId: string, binding?: ConfigProfilePluginSnapshotV2['binding']) {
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

function checkSensitiveFields(document: ConfigProfileDocumentV2, catalog: ProfileCatalog): void {
  for (const [id, entry] of Object.entries(document.plugins)) {
    const config = catalog.plugins.get(id)?.manifest.config;
    if (!config) continue;
    for (const [layer, patch] of snapshots(entry)) {
      const fields = selectPluginConfigLayer(config, platformOf(layer)).fields;
      for (const key of Object.keys(patch.set)) {
        if (fields[key]?.sensitive) denySensitive(id, layer, key);
      }
    }
  }
}

function normalizeForCatalog(document: ConfigProfileDocumentV2, catalog: ProfileCatalog): ConfigProfileDocumentV2 {
  checkSensitiveFields(document, catalog);
  for (const [id, entry] of Object.entries(document.plugins)) {
    const plugin = activePlugin(catalog, id, entry.binding);
    const allowed = resolveConfigurableLayers(id, plugin.manifest, catalog.preferences);
    for (const [layer] of snapshots(entry)) {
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

type FieldLocation = Pick<ConfigProfileFieldDiff, 'pluginId' | 'layer' | 'fieldKey'>;
type Snapshot = ConfigProfileDocumentV2['plugins'];

/** Only declared, valid fields on active layers can leave the local store. */
function capture(catalog: ProfileCatalog, stores: Iterable<BoundStore>) {
  const plugins: Snapshot = {};
  const excludedSensitiveFields: FieldLocation[] = [];
  const invalidFields: FieldLocation[] = [];
  for (const { pluginId, sourceIdentity, store } of stores) {
    const { manifest } = catalog.plugins.get(pluginId)!;
    for (const layer of resolveConfigurableLayers(pluginId, manifest, catalog.preferences)) {
      const platform = platformOf(layer);
      const fields = selectPluginConfigLayer(manifest.config!, platform).fields;
      const set: ConfigProfileLayerSnapshotV2['set'] = {};
      for (const [fieldKey, value] of Object.entries(pluginConfigStoreForLayer(store, platform).values)) {
        if (!Object.hasOwn(fields, fieldKey)) continue;
        const field = fields[fieldKey]!;
        if (field.sensitive) excludedSensitiveFields.push({ pluginId, layer, fieldKey });
        else if (validatePluginConfigValue(field, value, fieldKey).length) invalidFields.push({ pluginId, layer, fieldKey });
        else set[fieldKey] = canonicalizePluginConfigValueForSchema(field, value);
      }
      if (!Object.keys(set).length) continue;
      const entry: ConfigProfilePluginSnapshotV2 = plugins[pluginId] ??= { binding: { kind: 'source', sourceIdentity } };
      if (platform) (entry.platforms ??= {})[platform] = { set };
      else entry.common = { set };
    }
  }
  return { plugins, excludedSensitiveFields, invalidFields };
}

async function workspace(options: ProfileOptions, mode: 'strict' | 'list' = 'strict') {
  const state = await readState(options.env);
  const catalog = await currentCatalog(options, undefined, mode);
  const current = capture(catalog, (await catalog.baseline()).values());
  const implicit = !state.state && !state.files.includes('default.json')
    && !hasConfigProfileIdCollision('default.json', state.files);
  const initial: ConfigProfileDocumentV2 = { schemaVersion: 2, id: 'default', name: 'Default', plugins: current.plugins };
  const find = (id: string) => id === 'default' && implicit ? Promise.resolve(initial) : loadProfile(id, state, options.env);
  const requireDocument = async (id: string) => {
    const document = await find(id);
    if (!document) throw new ConfigProfileError('profileNotFound', `Restore "${id}" or check the profile list.`);
    return document;
  };
  return { ...state, catalog, current, implicit, initial, find, requireDocument };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

async function materialize(options: WriteOptions, ws: Workspace, document?: ConfigProfileDocumentV2, activate?: string) {
  if (ws.implicit && document?.id !== 'default') await persist(options, ws.initial);
  if (document) await persist(options, document);
  const activeProfileId = activate ?? ws.activeProfileId;
  if (ws.state?.activeProfileId !== activeProfileId) await persist(options, { schemaVersion: 1, activeProfileId });
}

async function jointView(raw: ConfigProfileDocumentV2, catalog: ProfileCatalog) {
  const document = normalizeForCatalog(raw, catalog);
  const beforeStores = await catalog.baseline();
  const afterStores = new Map(beforeStores);
  const layers = new Map<string, ConfigLayer[]>();
  for (const baseline of beforeStores.values()) {
    const { pluginId } = baseline;
    const entry = document.plugins[pluginId];
    let { store } = baseline;
    if (store.state === 'invalid') {
      if (entry) throw invalidSchema(pluginId, 'Repair the saved configuration.');
      continue;
    }
    const { manifest } = catalog.plugins.get(pluginId)!;
    for (const layer of resolveConfigurableLayers(pluginId, manifest, catalog.preferences)) {
      const platform = platformOf(layer);
      const fields = selectPluginConfigLayer(manifest.config!, platform).fields;
      const next = (platform ? entry?.platforms?.[platform] : entry?.common)?.set;
      const values = { ...pluginConfigStoreForLayer(store, platform).values };
      // Preserve secrets and historical keys whose sensitivity cannot be established.
      let managed = Boolean(next);
      for (const key of Object.keys(values)) {
        if (!Object.hasOwn(fields, key) || fields[key]!.sensitive) continue;
        managed = true;
        delete values[key];
      }
      if (!managed) continue;
      for (const [key, value] of Object.entries(next ?? {})) {
        if (!isPluginConfigValue(value)) throw invalidSchema(pluginId, 'Check field values.');
        values[key] = value;
      }
      store = replacePluginConfigStoreLayer(store, values, platform);
      layers.set(pluginId, [...layers.get(pluginId) ?? [], layer]);
    }
    if (store !== baseline.store) afterStores.set(store.path, { ...baseline, store: pluginConfigStoreForLayer(store) });
  }
  return { document, layers, plugins: catalog.plugins, sourceContentDigests: catalog.sourceContentDigests, beforeStores, afterStores };
}

type JointView = Omit<Awaited<ReturnType<typeof jointView>>, 'document'>;

/** A stdin patch can contain credentials. Keep it out of persisted profiles and their public diff views. */
export async function validateMultiLayerPatch(options: ProfileOptions & MultiLayerConfigPatchPayload & {
  pluginId: string; sourceIdentity: string;
}) {
  const { pluginId, sourceIdentity, layers } = options;
  const catalog = await currentCatalog(options, [pluginId]);
  const plugin = activePlugin(catalog, pluginId, { kind: 'source', sourceIdentity });
  const beforeStores = await catalog.baseline();
  const before = [...beforeStores.values()].find(item => item.pluginId === pluginId)!;
  let { store } = before;
  if (store.state === 'invalid') throw invalidSchema(pluginId, 'Repair the saved configuration.');
  const touched: ConfigLayer[] = [];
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
    const values = { ...saved, ...set };
    for (const key of patch.unset ?? []) delete values[key];
    store = replacePluginConfigStoreLayer(store, values, platform);
    touched.push(layer);
  }
  const afterStores = new Map(beforeStores);
  afterStores.set(store.path, { ...before, store: pluginConfigStoreForLayer(store) });
  const joint = { layers: new Map([[pluginId, touched]]), beforeStores, afterStores,
    plugins: catalog.plugins, sourceContentDigests: catalog.sourceContentDigests };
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
  const ids = [...joint.layers.keys()];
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
  const catalog = await currentCatalog(options);
  const joint = await jointView(document, catalog);
  await validateJoint(options, joint, catalog);
  return joint;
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
  const ws = await workspace(options);
  let document: ConfigProfileDocumentV2;
  if (options.profileId === undefined) {
    try {
      document = normalizeConfigProfileDocument(options.profileDraft);
    } catch {
      throw new ConfigProfileError('profileInvalid', 'Supply a valid version 2 draft.');
    }
  } else {
    document = await ws.requireDocument(options.profileId);
  }
  const { catalog } = ws;
  let joint: JointView;
  try {
    joint = await jointView(document, catalog);
  } catch (error) {
    if (!unavailable || !(error instanceof ConfigProfileError) || error.code === 'profileSensitiveFieldDenied') throw error;
    return unavailable(unavailableDiffs(document), error);
  }
  return withProposedPluginConfigStores(joint.afterStores, read);
}

interface ProfileSummary {
  id: string;
  name: string;
  description?: string;
  active: boolean;
  isDefault: boolean;
  isImplicitDefault?: boolean;
  status: 'matched' | 'drifted' | 'invalid';
  pluginCount: number;
  changedFieldCount: number;
  invalidCode?: ProfileErrorCode;
  invalidReason?: string;
}

export interface ConfigProfileInspection extends ProfileSummary {
  redactedFields: FieldLocation[];
  document: ConfigProfileDocumentV2;
  diffs: ConfigProfileFieldDiff[];
}

function unavailableDiffs(document: ConfigProfileDocumentV2): ConfigProfileFieldDiff[] {
  const diffs: ConfigProfileFieldDiff[] = [];
  for (const [pluginId, entry] of Object.entries(document.plugins)) {
    for (const [layer, patch] of snapshots(entry)) {
      for (const fieldKey of Object.keys(patch.set)) {
        diffs.push({ pluginId, layer, fieldKey, currentValue: '[redacted]',
          kind: 'change', targetValue: '[redacted]' });
      }
    }
  }
  return diffs;
}

function flags(id: string, ws: Workspace) {
  const isDefault = id === 'default';
  return { id, active: id === ws.activeProfileId, isDefault, ...(isDefault && ws.implicit && { isImplicitDefault: true }) };
}

async function differences(options: ProfileOptions, from: Snapshot, target: Awaited<ReturnType<typeof jointView>>,
  invalidFields: FieldLocation[] = []) {
  const diffs = diffConfigProfileSnapshots(from, target.document.plugins);
  // Invalid values are excluded from captures but must still appear when a switch replaces or clears them.
  for (const location of invalidFields) {
    const added = diffs.find(d => d.pluginId === location.pluginId && d.layer === location.layer && d.fieldKey === location.fieldKey);
    if (added) Object.assign(added, { kind: 'change', currentValue: '[redacted]' });
    else diffs.unshift({ ...location, kind: 'unset', currentValue: '[redacted]' });
  }
  const effective = new Map<string, ReturnType<typeof effectiveLayer>>();
  for (const diff of diffs) {
    if (diff.kind !== 'unset') continue;
    const { pluginId, layer, fieldKey } = diff;
    const key = pluginId + '/' + layer;
    if (!effective.has(key)) effective.set(key, effectiveLayer(options, target, target.plugins.get(pluginId)!, platformOf(layer)));
    try {
      diff.effectiveAfterUnset = projectUnsetEffectiveValue(await effective.get(key)!, fieldKey);
    } catch (error) {
      rethrowSharedFailure(error, options.signal);
      // A broken provider may prevent verifying the fallback. Keep the stored difference.
    }
  }
  return diffs;
}

/** Keep readable fields available for explicit repair, never disclose values without a trusted schema. */
function redactInvalid(document: ConfigProfileDocumentV2, catalog: ProfileCatalog) {
  const redactedFields: FieldLocation[] = [];
  const verified: Snapshot = {};
  for (const [pluginId, entry] of Object.entries(document.plugins)) {
    const plugin = catalog.plugins.get(pluginId);
    const manifest = plugin?.sourceIdentity === entry.binding.sourceIdentity ? plugin.manifest : undefined;
    const allowed = manifest ? resolveConfigurableLayers(pluginId, manifest, catalog.preferences) : [];
    for (const [layer, snapshot] of snapshots(entry)) {
      const fields = manifest?.config && allowed.includes(layer)
        ? selectPluginConfigLayer(manifest.config, platformOf(layer)).fields : undefined;
      const set: Record<string, unknown> = {};
      for (const [fieldKey, value] of Object.entries(snapshot.set)) {
        const field = fields && Object.hasOwn(fields, fieldKey) ? fields[fieldKey] : undefined;
        if (field && !field.sensitive && !validatePluginConfigValue(field, value, fieldKey).length) set[fieldKey] = value;
        else {
          snapshot.set[fieldKey] = '[redacted]';
          redactedFields.push({ pluginId, layer, fieldKey });
        }
      }
      if (!Object.keys(set).length) continue;
      const trusted: ConfigProfilePluginSnapshotV2 = verified[pluginId] ??= { binding: entry.binding };
      if (layer === 'common') trusted.common = { set };
      else (trusted.platforms ??= {})[layer] = { set };
    }
  }
  return { redactedFields, verified };
}

async function inspect(options: ProfileOptions, ws: Workspace, id: string): Promise<ConfigProfileInspection> {
  let document = await ws.requireDocument(id);
  const { catalog } = ws;
  let problem: ConfigProfileError | undefined;
  let diffs: ConfigProfileFieldDiff[] | undefined;
  let redactedFields: FieldLocation[] = [];
  try {
    const joint = await jointView(document, catalog);
    document = joint.document;
    diffs = await differences(options, ws.current.plugins, joint,
      ws.implicit && id === 'default' ? [] : ws.current.invalidFields);
    if (!(ws.implicit && id === 'default')) await validateJoint(options, joint, catalog);
  } catch (error) {
    if (!(error instanceof ConfigProfileError) || error.code === 'profileSensitiveFieldDenied') throw error;
    problem = error.code === 'configReferenceInUse' ? invalidSchema(id, error.message) : error;
    if (!diffs) {
      document = structuredClone(document);
      const safe = redactInvalid(document, catalog);
      redactedFields = safe.redactedFields;
      const verified = await jointView({ ...document, plugins: safe.verified }, catalog);
      diffs = await differences(options, ws.current.plugins, verified, ws.current.invalidFields);
      for (const field of redactedFields) {
        diffs.push({ ...field, kind: 'change', currentValue: '[redacted]', targetValue: '[redacted]' });
      }
    }
  }
  const changedFieldCount = diffs.filter(({ kind }) => kind !== 'unchanged').length;
  return { ...flags(id, ws), name: document.name, description: document.description, document, diffs, redactedFields,
    pluginCount: Object.keys(document.plugins).length, changedFieldCount,
    status: problem ? 'invalid' : changedFieldCount ? 'drifted' : 'matched',
    ...(problem && { invalidCode: problem.code, invalidReason: problem.message }) };
}

export async function inspectConfigProfile(options: ProfileOptions & { id: string }) {
  return inspect(options, await workspace(options, 'list'), options.id);
}

export async function listConfigProfiles(options: ProfileOptions) {
  const ws = await workspace(options, 'list');
  const profiles: ProfileSummary[] = [];
  const ids = new Set(['default', ws.activeProfileId, ...ws.files.filter(name => name !== '_state.json' && /\.json$/iu.test(name))
    .map(file => file.slice(0, -5))]);
  for (const id of [...ids].sort()) {
    try {
      const { document: _, diffs: _diffs, redactedFields: _fields, ...summary } = await inspect(options, ws, id);
      profiles.push(summary);
    } catch (error) {
      rethrowSharedFailure(error, options.signal);
      profiles.push({ ...flags(id, ws), name: id, status: 'invalid', pluginCount: 0, changedFieldCount: 0,
        invalidCode: error instanceof ConfigProfileError ? error.code : 'profileInvalid',
        invalidReason: error instanceof ConfigProfileError ? error.message : 'Restore a valid version 2 profile from backup.' });
    }
  }
  return { activeProfileId: ws.activeProfileId, profiles };
}

async function validated(options: ProfileOptions, ws: Workspace, document: ConfigProfileDocumentV2) {
  const joint = await jointView(document, ws.catalog);
  await validateJoint(options, joint, ws.catalog);
  return joint;
}

export type ProfileSourceRef = { kind: 'current' } | { kind: 'profile'; profileId: string };

export function parseProfileSourceRef(raw: string): ProfileSourceRef {
  if (raw === 'current') return { kind: 'current' };
  const id = raw.startsWith('profile:') ? raw.slice('profile:'.length) : raw;
  return { kind: 'profile', profileId: validateConfigProfileId(id) };
}

function formatProfileSourceRef(ref: ProfileSourceRef): string {
  if (ref.kind === 'current') return 'current';
  return ref.profileId === 'current' ? 'profile:current' : ref.profileId;
}

async function sourceSnapshot(options: ProfileOptions, ws: Workspace, from: ProfileSourceRef) {
  if (from.kind === 'current') return ws.current.plugins;
  return (await validated(options, ws, await ws.requireDocument(from.profileId))).document.plugins;
}

export async function diffConfigProfile(options: ProfileOptions & { id: string; from: ProfileSourceRef | string }) {
  const { details: { targetId, from, isActiveTarget, diffs } } = await prepareProfileMutation(
    options, options.id, { kind: 'update', from: options.from },
  );
  return { targetId, from, isActiveTarget, diffs };
}

type CreateOptions = WriteOptions & Pick<ConfigProfileDocumentV2, 'id' | 'name' | 'description'>;

export async function captureConfigProfile(options: CreateOptions & { sourceId?: string }) {
  return mutateProfile(options, async () => {
    const { id, name, description, sourceId } = options;
    const ws = await workspace(options);
    if (await ws.find(id)) throw new ConfigProfileError('profileAlreadyExists', 'Choose another ID or use update.');
    const plugins = sourceId ? (await validated(options, ws, await ws.requireDocument(sourceId))).document.plugins : ws.current.plugins;
    const document = normalizeForCatalog(normalizeConfigProfileDocument({ schemaVersion: 2, id, name, description, plugins }), ws.catalog);
    await materialize(options, ws, document);
    return { document, ...(sourceId ? { sourceId } : { excludedSensitiveFields: ws.current.excludedSensitiveFields }) };
  });
}

export async function deleteConfigProfile(options: WriteOptions & { id: string }) {
  return mutateProfile(options, async () => {
    const { id } = options;
    if (id === 'default') throw new ConfigProfileError('profileDefaultProtected', 'Keep the default profile. Delete a different profile.');
    const ws = await workspace(options);
    if (id === ws.activeProfileId) throw new ConfigProfileError('profileActiveProtected', 'Switch to another profile before deleting this one.');
    checkSensitiveFields(await ws.requireDocument(id), ws.catalog);
    await materialize(options, ws);
    return { id, deleted: await atomicRemoveConfigFile(target(id + '.json', options.env)) };
  });
}

export type ProfileMutation = { kind: 'apply' } | { kind: 'edit'; document: unknown; create?: boolean }
  | { kind: 'update'; from: ProfileSourceRef | string };

export async function prepareProfileMutation(options: ProfileOptions, id: string, mutation: ProfileMutation, applyOnly = false) {
  const updateSource = mutation.kind === 'update'
    ? (typeof mutation.from === 'string' ? parseProfileSourceRef(mutation.from) : mutation.from)
    : undefined;
  const ws = await workspace(options);
  const isActiveTarget = id === ws.activeProfileId;
  const existing = await ws.find(id);
  const create = mutation.kind === 'edit' && mutation.create;
  if (create && existing) throw new ConfigProfileError('profileAlreadyExists', 'Choose another ID or edit the existing profile.');
  if (!create && !existing) throw new ConfigProfileError('profileNotFound', 'Check the profile list or use edit --create.');
  if (existing) checkSensitiveFields(existing, ws.catalog);
  let input: ConfigProfileDocumentV2;
  if (mutation.kind === 'edit') {
    try { input = normalizeConfigProfileDocument(mutation.document); }
    catch { throw new ConfigProfileError('profileInvalid', 'Supply a complete version 2 profile document.'); }
    if (input.id !== id) throw new ConfigProfileError('profileInvalid', 'The profile ID must match the requested ID.');
  } else if (mutation.kind === 'update') {
    input = { ...existing!, plugins: await sourceSnapshot(options, ws, updateSource!) };
  } else input = existing!;
  const joint = await validated(options, ws, input);
  const { document } = joint;
  if (applyOnly) {
    if (mutation.kind === 'update' && (!isActiveTarget || updateSource!.kind === 'current' ||
      diffConfigProfileSnapshots(normalizeForCatalog(existing!, ws.catalog).plugins, document.plugins).some(d => d.kind !== 'unchanged'))) {
      throw new ConfigProfileError('profileDrifted', 'Check the active profile and repeat the full update before retrying refresh.');
    }
    // A successful clear removes the last key from both Store and profile. With no journal,
    // refresh-only recovery must also check existing deliveries whose settings now use defaults.
    for (const { pluginId, store } of joint.beforeStores.values()) {
      if (store.state === 'invalid') continue;
      const layers = resolveConfigurableLayers(pluginId, ws.catalog.plugins.get(pluginId)!.manifest, ws.catalog.preferences);
      if (layers.length) joint.layers.set(pluginId, layers);
    }
  }
  const writesStores = mutation.kind === 'apply' || (isActiveTarget && !create && !(mutation.kind === 'update' && updateSource!.kind === 'current'));
  const before = !writesStores && existing
    ? redactInvalid(structuredClone(existing), ws.catalog).verified : ws.current.plugins;
  const diffs = await differences(options, before, joint, writesStores ? ws.current.invalidFields : []);
  return { joint, writesStores, details: { document, isActiveTarget, diffs, targetId: id,
    ...(mutation.kind === 'edit' && { created: !existing }),
    ...(mutation.kind === 'update' && { from: formatProfileSourceRef(updateSource!) }) },
    commit: (awHomeMutationToken: AwHomeMutationToken) => materialize({ ...options, awHomeMutationToken }, ws,
      mutation.kind === 'apply' ? undefined : document, mutation.kind === 'apply' ? id : undefined) };
}

export interface AutoSyncProfileOptions extends ProfileOptions {
  plugin?: PluginMeta;
  referencePlugins?: readonly PluginMeta[];
  catalogSource?: ConfigCatalogSource;
}

async function scopedCatalogForAutoSync(
  options: AutoSyncProfileOptions,
  neededPluginIds: ReadonlySet<string>,
  pluginId: string,
): Promise<ProfileCatalog> {
  const sources = new Map<string, string>();
  const plugins = new Map<string, PluginMeta>();
  const sourceContentDigests = new Map<string, string>();
  const knownSources = new Map<string, ConfigCatalogSource>();

  const registerSource = (source: ConfigCatalogSource | undefined) => {
    if (!source) return;
    knownSources.set(source.sourceId, source);
    sources.set(source.sourceId, source.sourceIdentity);
    for (const { name, contentDigest } of source.manifest.entries) {
      sourceContentDigests.set(`${source.sourceId}/${name}`, contentDigest);
    }
  };

  registerSource(options.catalogSource);
  for (const { resolution } of options.operationContext?.catalog.sources ?? []) {
    registerSource(resolution);
  }

  const registerPlugin = (plugin: PluginMeta | undefined) => {
    if (!plugin?.sourceId || !plugin.sourceIdentity) return;
    const resolvedId = plugin.pluginId ?? `${plugin.sourceId}/${plugin.manifest.name}`;
    const normalizedPlugin = plugin.pluginId ? plugin : { ...plugin, pluginId: resolvedId };
    if (!sources.has(plugin.sourceId)) sources.set(plugin.sourceId, plugin.sourceIdentity);
    if (checkAwCapabilitySupport(normalizedPlugin.manifest.requires?.aw.capabilities ?? [], IMPLEMENTED_AW_CAPABILITIES).supported) {
      plugins.set(resolvedId, normalizedPlugin);
    }
  };

  for (const ref of options.referencePlugins ?? []) registerPlugin(ref);
  registerPlugin(options.plugin);

  const missingPluginIds = [...neededPluginIds].filter((id) => !plugins.has(id));
  if (missingPluginIds.length) {
    const scope = options.catalogReadScope ?? new CatalogPreparationReadScope({ env: options.env, signal: options.signal });
    const needManifestResolve = missingPluginIds.some((id) => !knownSources.has(id.split('/')[0]!));
    if (needManifestResolve) {
      const resolved = await scope.resolveManifestOnly({ env: options.env });
      for (const { resolution } of resolved.sources) {
        if (resolution && !knownSources.has(resolution.sourceId)) registerSource(resolution);
      }
    }
    for (const id of missingPluginIds) {
      const [sourceId, pluginName] = id.split('/');
      if (!sourceId || !pluginName) continue;
      const source = knownSources.get(sourceId);
      if (!source?.manifest.entries.some(entry => entry.name === pluginName)) continue;
      try {
        registerPlugin(await CatalogPreparationReadScope.readConfigPluginManifest(scope, source, pluginName));
      } catch (error) {
        // Keep unrelated entries verbatim. The edited source must still validate its reference closure.
        rethrowSharedFailure(error, options.signal);
        if (sourceId === pluginId.split('/')[0] || !isCatalogMetadataInvalidError(error)) throw error;
      }
    }
  }

  const preferences = await observePreferences({ scope: 'user', cwd: options.cwd, env: options.env });
  let baseline: Promise<Map<string, BoundStore>> | undefined;
  return { sources, plugins, sourceContentDigests, preferences, baseline: () => baseline ??= readBaseline(options, plugins.values()) };
}

/** Validate before a normal save. Re-read the committed plugin, preserving unrelated drift in the active profile. */
export async function prepareProfileAutoSync(options: AutoSyncProfileOptions, pluginId: string) {
  const state = await readState(options.env);
  const implicit = !state.state && !state.files.includes('default.json')
    && !hasConfigProfileIdCollision('default.json', state.files);
  const existing = implicit ? undefined : await loadProfile(state.activeProfileId, state, options.env);
  if (!implicit && !existing) {
    throw new ConfigProfileError('profileNotFound', `Restore "${state.activeProfileId}" or check the profile list.`);
  }
  const neededPluginIds = new Set<string>([pluginId]);
  if (implicit) {
    const saved = await listNamespacedPluginConfigStoreIdentities({ cwd: options.cwd, env: options.env, scope: 'user' });
    for (const item of saved) neededPluginIds.add(item.pluginId);
  } else {
    for (const id of Object.keys(existing!.plugins)) neededPluginIds.add(id);
  }
  const catalog = await scopedCatalogForAutoSync(options, neededPluginIds, pluginId);
  const active: ConfigProfileDocumentV2 = implicit
    ? {
        schemaVersion: 2,
        id: 'default',
        name: 'Default',
        plugins: capture(catalog, (await catalog.baseline()).values()).plugins,
      }
    : structuredClone(existing!);
  if (!catalog.plugins.has(pluginId) && Object.hasOwn(active.plugins, pluginId)) {
    throw new ConfigProfileError('profilePluginUnavailable', `Restore ${pluginId} or remove it from this profile.`);
  }
  checkSensitiveFields(active, catalog);
  return async (awHomeMutationToken: AwHomeMutationToken) => {
    const plugin = catalog.plugins.get(pluginId);
    const updated = plugin?.manifest.config
      ? capture(catalog, (await readBaseline(options, [plugin])).values()).plugins[pluginId]
      : undefined;
    if (updated) active.plugins[pluginId] = updated;
    else delete active.plugins[pluginId];
    const next = normalizeConfigProfileDocument(active);
    checkSensitiveFields(next, catalog);
    const writeOpts: WriteOptions = { ...options, awHomeMutationToken };
    await persist(writeOpts, next);
    if (state.state?.activeProfileId !== state.activeProfileId) {
      await persist(writeOpts, { schemaVersion: 1, activeProfileId: state.activeProfileId });
    }
  };
}

export async function syncAfterRecovery(options: AutoSyncProfileOptions & WriteOptions, pluginId: string) {
  try {
    const sync = await prepareProfileAutoSync(options, pluginId);
    await sync(options.awHomeMutationToken);
  } catch {
    return { code: 'profileAutoSyncSkipped',
      message: 'Local configuration was cleared. Check _state.json and the active profile, then update the profile from current settings.' };
  }
}
