import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

import { isPathInside, readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  PLATFORM_TARGETS, canonicalizePluginConfigValueForSchema, hasConfigProfileIdCollision,
  diffConfigProfileSnapshots, normalizeConfigProfileState, normalizeConfigProfileDocument, resolveSupportedPlatforms, selectPluginConfigLayer,
  validateConfigProfileId, validatePluginConfigValue,
  type ConfigProfileStateV1, type ConfigProfileDocumentV2, type ConfigProfileFieldDiff,
  type ConfigProfileIssueItem, type ConfigProfileLayerSnapshotV2, type ConfigProfilePluginSnapshotV2, type PlatformTarget,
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
import {
  buildPrunedProfileDocument, inspectProfileFields, omitProfileIssues, platformOf, profileIssue, profileLayerFields,
  publicDocument, safeReason, snapshots, type FieldLocation,
} from './plugin-config-profile-analysis.js';
import { analyzePluginConfigReferenceMutation, configValidationLayers, pluginConfigHasValueReferences } from './plugin-config-references.js';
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

async function safeLocation(name: string, files: string[], env?: NodeJS.ProcessEnv) {
  if (hasConfigProfileIdCollision(name, files)) {
    throw new ConfigProfileError('profileIdCollision', 'Profile filename collision. Choose a distinct lowercase ID.');
  }
  const location = target(name, env);
  await assertSafeFileMutationPath({ ...location, label: 'Configuration profile' });
  return location;
}

function decodeJson(bytes: Uint8Array) {
  return parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

async function readState(env?: NodeJS.ProcessEnv) {
  try {
    const files = await profileFiles(env);
    const stateFile = await safeLocation('_state.json', files, env);
    const input = files.includes('_state.json') ? decodeJson(await readFile(stateFile.filePath)) : undefined;
    const state = input === undefined ? undefined : normalizeConfigProfileState(input);
    return { files, state, activeProfileId: state?.activeProfileId ?? 'default' };
  } catch {
    throw new ConfigProfileError('profileStateInvalid',
      'Check config-profiles for a symbolic link or damaged _state.json. Restore the original state file or move it aside to use default.');
  }
}

type ProfileState = Awaited<ReturnType<typeof readState>>;

type LoadedProfileState =
  | { kind: 'valid'; document: ConfigProfileDocumentV2 }
  | { kind: 'absent' }
  | { kind: 'corrupted'; code: 'profileInvalid' | 'profileIdCollision'; safeRegularFile: boolean }
  | { kind: 'unsupported-version'; code: 'profileVersionUnsupported'; safeRegularFile: true };

async function loadProfile(id: string, state: ProfileState, env?: NodeJS.ProcessEnv): Promise<LoadedProfileState> {
  let bytes;
  try {
    const name = validateConfigProfileId(id) + '.json';
    const location = await safeLocation(name, state.files, env);
    if (!state.files.includes(name)) return { kind: 'absent' };
    bytes = await readFile(location.filePath);
  } catch (error) {
    return { kind: 'corrupted', code: error instanceof ConfigProfileError && error.code === 'profileIdCollision'
      ? error.code : 'profileInvalid', safeRegularFile: false };
  }
  try {
    const input = decodeJson(bytes);
    if (input && typeof input === 'object' && 'schemaVersion' in input && input.schemaVersion !== 2) {
      return { kind: 'unsupported-version', code: 'profileVersionUnsupported', safeRegularFile: true };
    }
    const document = normalizeConfigProfileDocument(input);
    if (document.id === id) return { kind: 'valid', document };
  } catch {
    // Never propagate parser diagnostics containing raw credential bytes.
  }
  return { kind: 'corrupted', code: 'profileInvalid', safeRegularFile: true };
}

function loadedDocument(loaded: LoadedProfileState): ConfigProfileDocumentV2 | undefined {
  switch (loaded.kind) {
    case 'valid': return loaded.document;
    case 'absent': return undefined;
    case 'unsupported-version':
    case 'corrupted':
      throw new ConfigProfileError(loaded.code, loaded.code === 'profileIdCollision'
        ? 'Profile filename collision. Choose a distinct lowercase ID.'
        : 'Check the path and restore a regular version 2 profile from backup. Only the default profile can be rebuilt from current settings.');
  }
}

function mutateProfile<T>(options: WriteOptions, action: () => Promise<T>): Promise<T> {
  if (!options.awHomeMutationToken) throw new Error('An AW_HOME mutation token is required.');
  // Profile metadata does not change the reviewed renderer inputs or invalidate a prepared Store handoff.
  return withAwHomeMutationLock({ env: options.env, token: options.awHomeMutationToken, tracksWrites: true, action });
}

async function persist(options: WriteOptions, value: ConfigProfileDocumentV2 | ConfigProfileStateV1) {
  const name = value.schemaVersion === 1 ? '_state.json' : validateConfigProfileId(value.id) + '.json';
  await mutateProfile(options, async () => {
    const location = await safeLocation(name, await profileFiles(options.env), options.env);
    await atomicReplaceConfigFile({ ...location, mode: 0o600, flush: true, content: JSON.stringify(value, null, 2) + '\n' });
  });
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
    const manifest = catalog.plugins.get(id)?.manifest;
    if (!manifest?.config) continue;
    const supported = resolveSupportedPlatforms(manifest);
    for (const [layer, patch] of snapshots(entry)) {
      const platform = platformOf(layer);
      const { sensitive } = profileLayerFields(manifest.config, platform && supported.has(platform) ? platform : undefined);
      for (const key of Object.keys(patch.set)) {
        if (sensitive(key)) denySensitive(id, layer, key);
      }
    }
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
  const baseline = await catalog.baseline();
  const current = capture(catalog, baseline.values());
  const initial: ConfigProfileDocumentV2 = { schemaVersion: 2, id: 'default', name: 'Default', plugins: current.plugins };
  const consumers = Object.keys(current.plugins).filter(id => pluginConfigHasValueReferences(catalog.plugins.get(id)!.manifest));
  if (consumers.length) {
    // Check only captured consumers against the actual Store, without simulating provider mutations.
    const { issues } = await jointIssues(options, { ...catalog, beforeStores: baseline, afterStores: baseline, layers: new Map() },
      catalog, consumers);
    const invalid = issues.filter(issue => issue.kind === 'invalidReference' && (issue.prunable || !issue.fieldKey));
    if (invalid.length) {
      const verified = omitProfileIssues(initial, invalid);
      current.invalidFields.push(...publicDocument(initial, verified).redactedFields);
      initial.plugins = current.plugins = verified.plugins;
    }
  }
  const implicit = !state.state && !state.files.includes('default.json')
    && !hasConfigProfileIdCollision('default.json', state.files);
  const load = async (id: string): Promise<LoadedProfileState> => id === 'default' && implicit
    ? { kind: 'valid', document: initial } : loadProfile(id, state, options.env);
  const find = async (id: string) => loadedDocument(await load(id));
  const requireDocument = async (id: string) => {
    const document = await find(id);
    if (!document) throw new ConfigProfileError('profileNotFound', `Restore "${id}" or check the profile list.`);
    return document;
  };
  return { ...state, catalog, current, implicit, initial, load, find, requireDocument };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

async function materialize(options: WriteOptions, ws: Workspace, document?: ConfigProfileDocumentV2, activate?: string) {
  if (ws.implicit && document?.id !== 'default') await persist(options, ws.initial);
  if (document) await persist(options, document);
  const activeProfileId = activate ?? ws.activeProfileId;
  if (ws.state?.activeProfileId !== activeProfileId) await persist(options, { schemaVersion: 1, activeProfileId });
}

async function jointView(raw: ConfigProfileDocumentV2, catalog: ProfileCatalog) {
  const document = normalizeConfigProfileDocument(raw, (id, layer) =>
    selectPluginConfigLayer(catalog.plugins.get(id)!.manifest.config!, platformOf(layer)));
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
  const effective: ConfigLayer[] = [];
  for (const layer of ['common', ...PLATFORM_TARGETS] as const) {
    const patch = layer === 'common' ? layers.common : layers.platforms?.[layer];
    if (!patch) continue;
    const platform = platformOf(layer);
    const fields = selectPluginConfigLayer(plugin.manifest.config!, platform).fields;
    const saved = pluginConfigStoreForLayer(before.store, platform).values;
    if (patch.unset?.some(key => !Object.hasOwn(saved, key))
      || Object.keys(patch.set ?? {}).some(key => !Object.hasOwn(fields, key))) {
      throw invalidSchema(pluginId, 'Check the fields in each layer.');
    }
    // Removing only historical keys has no effective schema or reference impact.
    if (Object.keys(patch.set ?? {}).length || patch.unset?.some(key => Object.hasOwn(fields, key))) {
      assertConfigLayerWritable(pluginId, plugin.manifest, catalog.preferences, platform);
      effective.push(layer);
    }
    const set = await coercePluginConfigUpdates({ schema: fields, cwd: options.cwd, updates: patch.set ?? {} })
      .catch(() => { throw invalidSchema(pluginId, 'Check the values in each layer.'); });
    const values = { ...saved, ...set };
    for (const key of patch.unset ?? []) delete values[key];
    store = replacePluginConfigStoreLayer(store, values, platform);
  }
  const afterStores = new Map(beforeStores);
  afterStores.set(store.path, { ...before, store: pluginConfigStoreForLayer(store) });
  const joint = { layers: new Map([[pluginId, effective]]), beforeStores, afterStores,
    plugins: catalog.plugins, sourceContentDigests: catalog.sourceContentDigests };
  if (effective.length) {
    const validation = await jointIssues(options, joint, catalog);
    if (validation.referenceInUse) throw new ConfigProfileError('configReferenceInUse', 'Review dependent settings before saving.');
    if (validation.issues.length) throw invalidSchema(pluginId, 'Check required settings and field references.');
  }
  return joint;
}

function effectiveLayer(options: ProfileOptions, joint: JointView, plugin: PluginMeta, platform?: PlatformTarget) {
  return resolveEffectivePluginConfig({
    storeOverrides: joint.afterStores,
    cwd: options.cwd, env: options.env, sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity,
    manifest: plugin.manifest, platform, referencePlugins: [...joint.plugins.values()],
  });
}

function issueError(id: string, issues: ConfigProfileIssueItem[], referenceInUse = false): ConfigProfileError {
  const first = issues[0]!;
  const codes: Partial<Record<ConfigProfileIssueItem['kind'], ProfileErrorCode>> = {
    sourceMissing: 'profileSourceMissing', sourceIdentityMismatch: 'profileSourceIdentityMismatch',
    pluginUnavailable: 'profilePluginUnavailable', sensitiveField: 'profileSensitiveFieldDenied',
  };
  const code = referenceInUse ? 'configReferenceInUse' : codes[first.kind] ?? 'profileSchemaInvalid';
  const ids = [...new Set(issues.map(issue => issue.pluginId))].join(', ');
  const location = [first.pluginId, first.layer, first.fieldKey].filter(Boolean).join('/');
  const reason = first.reasonCode === 'required' ? 'missing-required' : first.reasonCode ?? first.kind;
  const action = issues.some(i => i.kind === 'sourceMissing' || i.kind === 'sourceIdentityMismatch')
    ? 'Restore or verify the source before editing.' : 'Review removable items with aw config profile prune ' + id + ' --dry-run.';
  return new ConfigProfileError(code, issues.length + (issues.length === 1 ? ' issue in ' : ' issues in ') + ids + '. Check ' + location + ' (' + reason +
    '). Use aw config profile edit ' + id + ' --value-stdin to correct the settings. ' + action);
}

/** Run the provider and consumer checks on one joint Store view. Never project raw reference diagnostics. */
async function jointIssues(options: ProfileOptions, joint: JointView, catalog: ProfileCatalog, extraIds: string[] = []) {
  const ids = new Set([...joint.layers.keys(), ...extraIds]);
  const plugins = [...joint.plugins.values()];
  const issues = new Map<string, ConfigProfileIssueItem>();
  let referenceInUse = false;
  function record(issue: ConfigProfileIssueItem) {
    const key = [issue.pluginId, issue.layer, issue.fieldKey].join('/');
    if (!issues.has(key)) issues.set(key, issue);
  }
  for (const id of joint.layers.keys()) {
    const impact = await analyzePluginConfigReferenceMutation({ plugin: joint.plugins.get(id)!, scope: 'user', cwd: options.cwd, env: options.env,
      plugins, preferences: catalog.preferences, beforeStores: joint.beforeStores, afterStores: joint.afterStores });
    if (impact.blockedReferences.length || impact.unreadableConsumers.length) {
      referenceInUse = true;
      for (const consumer of impact.consumers) {
        if (consumer.after?.issues.some(i => i.code?.startsWith('valueRef'))) ids.add(consumer.plugin.pluginId!);
      }
      if (impact.unreadableConsumers.length) record({ ...profileIssue('invalidReference', id), prunable: false });
    }
  }
  for (const id of ids) {
    const plugin = joint.plugins.get(id)!;
    for (const platform of configValidationLayers(plugin, catalog.preferences)) {
      let config;
      try {
        config = await effectiveLayer(options, joint, plugin, platform);
      } catch (error) {
        rethrowSharedFailure(error, options.signal);
        if (!(error instanceof Error && 'referenceEvidence' in error)) throw error;
        record({ ...profileIssue('invalidReference', id, platform ?? 'common'), prunable: false });
        continue;
      }
      for (const issue of config.issues) {
        const reason = issue.type === 'missing-required' ? 'required' : safeReason(issue.code);
        const layer = issue.source === 'common' ? 'common' : platform ?? 'common';
        const item = profileIssue(reason === 'valueRef' ? 'invalidReference' : 'invalidValue', id, layer, issue.key, reason);
        // Required values, invalid defaults and local credentials cannot be removed from a profile.
        if (issue.source !== 'common' && issue.source !== 'platform' || config.schema[issue.key]?.sensitive) item.prunable = false;
        record(item);
      }
    }
  }
  if (referenceInUse && !issues.size) throw new ConfigProfileError('configReferenceInUse',
    'Review dependent settings before saving. Use aw config profile edit to correct invalid references.');
  return { issues: [...issues.values()], referenceInUse };
}

async function analyzeProfileDocument(options: ProfileOptions, document: ConfigProfileDocumentV2, catalog: ProfileCatalog,
  extraIds: string[] = []) {
  const issues = inspectProfileFields(document, catalog);
  const candidate = omitProfileIssues(document, issues);
  const joint = await jointView(candidate, catalog);
  // An active plugin still has required fields after its last obsolete override is omitted.
  const checkIds = issues.filter(i => i.kind === 'unknownField' || i.kind === 'platformOnlyInCommon').map(i => i.pluginId);
  const validation = await jointIssues(options, joint, catalog, [...extraIds, ...checkIds]);
  for (const issue of validation.issues) {
    // Avoid reporting a second problem for the fallback of an already rejected override.
    if (!issues.some(i => i.pluginId === issue.pluginId && (!i.layer || i.layer === issue.layer && (!i.fieldKey || i.fieldKey === issue.fieldKey)))) {
      issues.push(issue);
    }
  }
  const rejected = validation.issues.filter(i => i.prunable || !i.fieldKey);
  const verified = rejected.length ? omitProfileIssues(joint.document, rejected) : joint.document;
  const blocking = issues.filter(issue => issue.severity === 'blocking');
  return { issues, blocking, joint, verified, referenceInUse: validation.referenceInUse };
}

type Analysis = Awaited<ReturnType<typeof analyzeProfileDocument>>;

function requireUsable(id: string, analysis: Analysis, strict = false) {
  const rejected = strict ? analysis.issues.filter(issue => issue.severity !== 'inactive') : analysis.blocking;
  if (rejected.length) throw issueError(id, rejected, analysis.referenceInUse);
}

export async function validateConfigProfileDocument(options: ProfileOptions & { document: unknown }): Promise<JointView> {
  const document = normalizeConfigProfileDocument(options.document);
  const analysis = await analyzeProfileDocument(options, document, await currentCatalog(options));
  if (analysis.issues.length) throw issueError(document.id, analysis.issues, analysis.referenceInUse);
  return analysis.joint;
}

export interface ConfigProfileReadOptions {
  profileId?: string;
  profileDraft?: unknown;
}

/** An in-progress edit can still have dangling consumer selections. Only saving enforces closure. */
export async function withConfigProfileView<T>(options: ProfileOptions & ConfigProfileReadOptions & {
  plugin?: PluginMeta | null; sourceId?: string; pluginName?: string;
}, read: () => Promise<T>,
  unavailable?: (diffs: ConfigProfileFieldDiff[], error: ConfigProfileError) => T): Promise<T> {
  if (options.profileId !== undefined && options.profileDraft !== undefined) {
    throw new ConfigProfileError('profileInvalid', 'Choose a saved profile or a draft.');
  }
  const ws = await workspace(options, 'list');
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
  // The editor works on redacted documents. A marker must not become a string override.
  const draft = omitProfileIssues(document, [], true);
  if (options.profileDraft !== undefined) {
    // Reject any plaintext credential in an unsaved draft while allowing [redacted] editor markers.
    checkSensitiveFields(draft, ws.catalog);
  }
  const { verified, issues, joint } = await analyzeProfileDocument(options, draft, ws.catalog);
  if (unavailable && !options.plugin) {
    const selected = issues.filter(i => i.pluginId === options.sourceId + '/' + options.pluginName);
    if (selected.length) return unavailable(publicDocument(document, verified).redactedFields.map(hiddenDiff),
      issueError(document.id, selected));
  }
  const view = verified === joint.document ? joint : await jointView(verified, ws.catalog);
  return withProposedPluginConfigStores(view.afterStores, read);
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
  obsoleteCount: number;
  blockingIssueCount: number;
  inactiveLayerCount: number;
  prunableIssueCount: number;
  canEdit: boolean;
  canRebuildFromCurrent?: boolean;
  safeRegularFile?: boolean;
  invalidCode?: ProfileErrorCode;
  invalidReason?: string;
}

export interface ConfigProfileInspection extends ProfileSummary {
  issues: ConfigProfileIssueItem[];
  redactedFields: FieldLocation[];
  document?: ConfigProfileDocumentV2;
  diffs: ConfigProfileFieldDiff[];
}

function hiddenDiff(field: FieldLocation): ConfigProfileFieldDiff {
  return { ...field, currentValue: '[redacted]', kind: 'change', targetValue: '[redacted]' };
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
      const fallback = projectUnsetEffectiveValue(await effective.get(key)!, fieldKey);
      if (fallback.issues) fallback.issues = fallback.issues.map(issue => ({
        key: fieldKey, type: issue.type, code: safeReason(issue.code), source: issue.source,
        message: 'Check the fallback setting and its references.',
      }));
      diff.effectiveAfterUnset = fallback;
    } catch (error) {
      rethrowSharedFailure(error, options.signal);
      // A broken provider may prevent verifying the fallback. Keep the stored difference.
    }
  }
  return diffs;
}

async function inspect(options: ProfileOptions, ws: Workspace, id: string): Promise<ConfigProfileInspection> {
  const state = await ws.load(id);
  if (state.kind === 'corrupted' || state.kind === 'unsupported-version') {
    return { ...flags(id, ws), name: id, status: 'invalid', invalidCode: state.code,
      invalidReason: !state.safeRegularFile ? 'Check the profile path for a symbolic link, non-regular file or filename collision.'
        : id === 'default' ? 'Back up this file, then rebuild the default profile from current settings.'
        : 'Restore a backup or switch to another profile before deleting this file.',
      safeRegularFile: state.safeRegularFile, canRebuildFromCurrent: id === 'default' && state.safeRegularFile,
      canEdit: false, pluginCount: 0, changedFieldCount: 0,
      obsoleteCount: 0, inactiveLayerCount: 0, blockingIssueCount: 0, prunableIssueCount: 0, issues: [], diffs: [], redactedFields: [] };
  }
  if (state.kind === 'absent') throw new ConfigProfileError('profileNotFound', 'Check the profile list.');
  const { document } = state;
  const { issues, blocking, verified, joint } = await analyzeProfileDocument(options, document, ws.catalog);
  const diffs = await differences(options, ws.current.plugins, { ...joint, document: verified },
    ws.implicit && id === 'default' ? [] : ws.current.invalidFields);
  const projected = publicDocument(document, verified);
  // A bad reference may be identical in the profile and Store. Mask both sides, and never
  // count a skipped field or disabled layer as a difference in effective settings.
  const location = (f: FieldLocation) => [f.pluginId, f.layer, f.fieldKey].join('/');
  const hidden = new Set(projected.redactedFields.map(location));
  const visible = diffs.filter(diff => !hidden.has(location(diff)));
  const changedFieldCount = visible.filter(({ kind }) => kind !== 'unchanged').length;
  const problem = blocking.length ? issueError(id, blocking) : undefined;
  return { ...flags(id, ws), name: document.name, description: document.description, ...projected,
    diffs: [...visible, ...projected.redactedFields.map(hiddenDiff)], issues, canEdit: true, obsoleteCount: issues.filter(i => i.severity === 'obsolete').length,
    inactiveLayerCount: issues.filter(i => i.severity === 'inactive').length, blockingIssueCount: blocking.length,
    prunableIssueCount: issues.filter(i => i.prunable).length, pluginCount: Object.keys(document.plugins).length, changedFieldCount,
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
      const { document: _, diffs: _diffs, redactedFields: _fields, issues: _issues, ...summary } = await inspect(options, ws, id);
      profiles.push(summary);
    } catch (error) {
      rethrowSharedFailure(error, options.signal);
      profiles.push({ ...flags(id, ws), name: id, status: 'invalid', pluginCount: 0, changedFieldCount: 0,
        canEdit: false, safeRegularFile: false, canRebuildFromCurrent: false, obsoleteCount: 0, inactiveLayerCount: 0, blockingIssueCount: 0, prunableIssueCount: 0,
        invalidCode: error instanceof ConfigProfileError ? error.code : 'profileInvalid',
        invalidReason: error instanceof ConfigProfileError ? error.message : 'Restore a valid version 2 profile from backup.' });
    }
  }
  return { activeProfileId: ws.activeProfileId, profiles };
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
  if (from.kind === 'current') {
    const invalid = ws.current.invalidFields[0];
    if (invalid) throw invalidSchema(invalid.pluginId, 'Repair ' + invalid.layer + '/' + invalid.fieldKey + ' before updating from current settings.');
    return ws.current.plugins;
  }
  const document = await ws.requireDocument(from.profileId);
  const analysis = await analyzeProfileDocument(options, document, ws.catalog);
  requireUsable(document.id, analysis);
  return buildPrunedProfileDocument(document, analysis).plugins;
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
    const plugins = sourceId ? await sourceSnapshot(options, ws, { kind: 'profile', profileId: sourceId }) : ws.current.plugins;
    const document = normalizeConfigProfileDocument({ schemaVersion: 2, id, name, description, plugins });
    const verified = omitProfileIssues(document, inspectProfileFields(document, ws.catalog));
    await materialize(options, ws, document);
    return { ...publicDocument(document, verified), ...(sourceId ? { sourceId } : { excludedSensitiveFields: ws.current.excludedSensitiveFields }) };
  });
}

export async function deleteConfigProfile(options: WriteOptions & { id: string }) {
  return mutateProfile(options, async () => {
    const { id } = options;
    if (id === 'default') throw new ConfigProfileError('profileDefaultProtected', 'Keep the default profile. Delete a different profile.');
    const state = await readState(options.env);
    if (id === state.activeProfileId) throw new ConfigProfileError('profileActiveProtected', 'Switch to another profile before deleting this one.');
    const name = validateConfigProfileId(id) + '.json';
    let location;
    try {
      location = await safeLocation(name, state.files, options.env);
    } catch (error) {
      if (error instanceof ConfigProfileError) throw error;
      throw new ConfigProfileError('profileInvalid', 'Check the profile path. Only regular files can be deleted.');
    }
    if (!state.files.includes(name)) throw new ConfigProfileError('profileNotFound', 'Check the profile list.');
    return { id, deleted: await atomicRemoveConfigFile(location) };
  });
}

export type ProfileMutation = { kind: 'apply' | 'prune' } | { kind: 'edit'; document: unknown; create?: boolean }
  | { kind: 'update'; from: ProfileSourceRef | string };

function restoreInactiveLayers(input: ConfigProfileDocumentV2, existing: ConfigProfileDocumentV2 | undefined, analysis: Analysis) {
  for (const { kind, pluginId, layer } of analysis.issues) {
    if (kind !== 'layerDisabled' || !layer || layer === 'common') continue;
    const before = existing?.plugins[pluginId];
    const previous = before?.platforms?.[layer];
    const entry = input.plugins[pluginId]!;
    const patch = entry.platforms![layer]!;
    if (!previous || before?.binding.sourceIdentity !== entry.binding.sourceIdentity) {
      throw invalidSchema(pluginId, 'Enable the ' + layer + ' layer before adding settings.');
    }
    for (const [key, value] of Object.entries(patch.set)) {
      if (value === '[redacted]' && Object.hasOwn(previous.set, key)) patch.set[key] = previous.set[key]!;
    }
    // A disabled layer may be dropped, or retained intact after removing any credentials.
    const allowed = { ...previous.set };
    const fields = selectPluginConfigLayer(analysis.joint.plugins.get(pluginId)!.manifest.config!, layer).fields;
    for (const key of Object.keys(allowed)) if (fields[key]?.sensitive) delete allowed[key];
    if (!isDeepStrictEqual(patch.set, allowed)) throw invalidSchema(pluginId, 'Enable the ' + layer + ' layer before changing settings.');
  }
}

function includeRefreshLayers(analysis: Analysis, catalog: ProfileCatalog) {
  // A clear may have removed the last key. With no journal, include deliveries using defaults.
  for (const { pluginId, store } of analysis.joint.beforeStores.values()) {
    if (store.state === 'invalid') continue;
    const layers = resolveConfigurableLayers(pluginId, catalog.plugins.get(pluginId)!.manifest, catalog.preferences);
    if (layers.length) analysis.joint.layers.set(pluginId, layers);
  }
}

async function preparePrune(options: ProfileOptions, ws: Workspace, existing: ConfigProfileDocumentV2, applyOnly: boolean) {
  const { id } = existing;
  const isActiveTarget = id === ws.activeProfileId;
  const before = await analyzeProfileDocument(options, existing, ws.catalog);
  const removedIssues = before.issues.filter(issue => issue.prunable);
  const document = buildPrunedProfileDocument(existing, before);
  const affected = removedIssues.filter(i => i.kind === 'invalidValue' || i.kind === 'invalidReference');
  const checkIds = removedIssues.filter(i => ws.catalog.plugins.get(i.pluginId)?.manifest.config).map(i => i.pluginId);
  const after = removedIssues.length ? await analyzeProfileDocument(options, document, ws.catalog, checkIds) : before;
  const preservedInactiveLayers = after.issues.flatMap(({ kind, pluginId, layer }) =>
    kind === 'layerDisabled' && layer && layer !== 'common' ? [{ pluginId, layer }] : []);
  const remainingBlockingIssues = [...after.blocking];
  let referenceInUse = after.referenceInUse;
  const blocked = remainingBlockingIssues.filter(i => (!removedIssues.length && !applyOnly)
    || (i.kind !== 'sourceMissing' && i.kind !== 'sourceIdentityMismatch'));
  const { joint } = after;
  const projected = publicDocument(document, after.verified).document;
  const diffs = diffConfigProfileSnapshots(publicDocument(existing, before.verified).document.plugins,
    projected.plugins).filter(diff => diff.kind !== 'unchanged');
  if (applyOnly && (!isActiveTarget || removedIssues.length)) {
    throw new ConfigProfileError('profileDrifted', 'Prune the active profile before retrying refresh.');
  }
  if (applyOnly) includeRefreshLayers(after, ws.catalog);
  // Pruning a file must never reconcile unrelated drift or clear historical Store keys.
  if (!applyOnly) joint.layers.clear();
  if (!applyOnly && isActiveTarget && affected.length && !blocked.length) {
    joint.afterStores = new Map(joint.beforeStores);
    for (const baseline of joint.beforeStores.values()) {
      const { pluginId } = baseline;
      let { store } = baseline;
      for (const { pluginId: owner, layer, fieldKey } of affected) {
        if (!layer || !fieldKey || owner !== pluginId) continue;
        const platform = platformOf(layer);
        const values = { ...pluginConfigStoreForLayer(store, platform).values };
        if (!Object.hasOwn(values, fieldKey)) continue;
        delete values[fieldKey];
        store = replacePluginConfigStoreLayer(store, values, platform);
        joint.layers.set(pluginId, [...new Set([...joint.layers.get(pluginId) ?? [], layer])]);
      }
      if (store !== baseline.store) joint.afterStores.set(store.path, { ...baseline, store: pluginConfigStoreForLayer(store) });
    }
    if (joint.layers.size) {
      const validation = await jointIssues(options, joint, ws.catalog);
      referenceInUse ||= validation.referenceInUse;
      for (const issue of validation.issues) {
        if (remainingBlockingIssues.some(i => i.pluginId === issue.pluginId && i.layer === issue.layer
          && i.fieldKey === issue.fieldKey && i.kind === issue.kind)) continue;
        blocked.push(issue);
        remainingBlockingIssues.push(issue);
      }
    }
  }
  const problem = blocked.length ? issueError(id, blocked, referenceInUse) : undefined;
  return { joint, writesStores: applyOnly || joint.layers.size > 0, problem,
    details: { document: projected, isActiveTarget, targetId: id,
      removedIssues, preservedInactiveLayers, remainingBlockingIssues, diffs },
    commit: async (awHomeMutationToken: AwHomeMutationToken) => {
      if (problem) throw problem;
      if (removedIssues.length) await persist({ ...options, awHomeMutationToken }, document);
    } };
}

interface ProfileMutationPlan {
  joint: JointView;
  writesStores: boolean;
  problem?: ConfigProfileError;
  details: {
    document: ConfigProfileDocumentV2;
    targetId: string;
    isActiveTarget: boolean;
    diffs: ConfigProfileFieldDiff[];
    from?: string;
    created?: boolean;
    removedIssues?: ConfigProfileIssueItem[];
    preservedInactiveLayers?: Array<{ pluginId: string; layer: PlatformTarget }>;
    remainingBlockingIssues?: ConfigProfileIssueItem[];
  };
  commit(token: AwHomeMutationToken): Promise<void>;
}

export async function prepareProfileMutation(options: ProfileOptions, id: string, mutation: ProfileMutation,
  applyOnly = false): Promise<ProfileMutationPlan> {
  const updateSource = mutation.kind === 'update'
    ? (typeof mutation.from === 'string' ? parseProfileSourceRef(mutation.from) : mutation.from)
    : undefined;
  const ws = await workspace(options);
  const isActiveTarget = id === ws.activeProfileId;
  const state = await ws.load(id);
  const rebuild = id === 'default' && updateSource?.kind === 'current' && !applyOnly && 'safeRegularFile' in state && state.safeRegularFile;
  const existing = rebuild ? undefined : loadedDocument(state);
  const create = mutation.kind === 'edit' && mutation.create;
  if (create && existing) throw new ConfigProfileError('profileAlreadyExists', 'Choose another ID or edit the existing profile.');
  if (!create && !existing && !rebuild) throw new ConfigProfileError('profileNotFound', 'Check the profile list or use edit --create.');
  if (mutation.kind === 'prune') return preparePrune(options, ws, existing!, applyOnly);
  let input: ConfigProfileDocumentV2;
  if (mutation.kind === 'edit') {
    try { input = normalizeConfigProfileDocument(mutation.document); }
    catch { throw new ConfigProfileError('profileInvalid', 'Supply a complete version 2 profile document.'); }
    if (input.id !== id) throw new ConfigProfileError('profileInvalid', 'The profile ID must match the requested ID.');
  } else if (mutation.kind === 'update') {
    input = { ...existing ?? { schemaVersion: 2, id, name: 'Default' },
      plugins: await sourceSnapshot(options, ws, updateSource!) };
  } else input = existing!;
  const analysis = await analyzeProfileDocument(options, input, ws.catalog);
  requireUsable(id, analysis, mutation.kind === 'edit');
  if (mutation.kind === 'edit') restoreInactiveLayers(input, existing, analysis);
  const { joint } = analysis;
  // Use the schema-normalized active settings, preserving disabled layers verbatim.
  for (const [pluginId, entry] of Object.entries(analysis.verified.plugins)) {
    for (const [layer, patch] of snapshots(entry)) {
      const saved = input.plugins[pluginId]!;
      if (mutation.kind === 'edit' && Object.values(patch.set).includes('[redacted]')) {
        throw new ConfigProfileError('profileSchemaInvalid', 'Replace or remove redacted settings before saving.');
      }
      if (layer === 'common') saved.common = patch;
      else saved.platforms![layer] = patch;
    }
  }
  if (applyOnly) {
    if (mutation.kind === 'update' && (!isActiveTarget || updateSource!.kind === 'current' ||
      diffConfigProfileSnapshots(existing!.plugins, input.plugins).some(d => d.kind !== 'unchanged'))) {
      throw new ConfigProfileError('profileDrifted', 'Check the active profile and repeat the full update before retrying refresh.');
    }
    includeRefreshLayers(analysis, ws.catalog);
  }
  const writesStores = mutation.kind === 'apply' || (isActiveTarget && !create && updateSource?.kind !== 'current');
  const before = !writesStores && existing
    ? (await analyzeProfileDocument(options, existing, ws.catalog)).verified.plugins : ws.current.plugins;
  const diffs = await differences(options, before, joint, writesStores ? ws.current.invalidFields : []);
  return { joint, writesStores, details: { document: publicDocument(input, analysis.verified).document, isActiveTarget, diffs, targetId: id,
    ...(mutation.kind === 'edit' && { created: !existing }),
    ...(mutation.kind === 'update' && { from: formatProfileSourceRef(updateSource!) }) },
    commit: (awHomeMutationToken: AwHomeMutationToken) => materialize({ ...options, awHomeMutationToken }, ws,
      mutation.kind === 'apply' ? undefined : input, mutation.kind === 'apply' ? id : undefined) };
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
export async function prepareProfileAutoSync(options: AutoSyncProfileOptions, pluginId: string, reset?: ConfigLayer | 'all') {
  const state = await readState(options.env);
  const implicit = !state.state && !state.files.includes('default.json')
    && !hasConfigProfileIdCollision('default.json', state.files);
  const existing = implicit ? undefined : loadedDocument(await loadProfile(state.activeProfileId, state, options.env));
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
    let updated = plugin?.manifest.config
      ? capture(catalog, (await readBaseline(options, [plugin])).values()).plugins[pluginId]
      : undefined;
    const previous = active.plugins[pluginId];
    if (reset !== 'all' && previous?.platforms) {
      for (const { kind, layer } of inspectProfileFields({ ...active, plugins: { [pluginId]: previous } }, catalog)) {
        if (kind !== 'layerDisabled' || !layer || layer === 'common' || layer === reset) continue;
        updated ??= { binding: previous.binding };
        (updated.platforms ??= {})[layer] = previous.platforms[layer];
      }
    }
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

export async function syncAfterRecovery(options: AutoSyncProfileOptions & WriteOptions, pluginId: string, reset: ConfigLayer | 'all') {
  try {
    const sync = await prepareProfileAutoSync(options, pluginId, reset);
    await sync(options.awHomeMutationToken);
  } catch {
    return { code: 'profileAutoSyncSkipped',
      message: 'Local configuration was cleared. Check _state.json and the active profile, then update the profile from current settings.' };
  }
}
