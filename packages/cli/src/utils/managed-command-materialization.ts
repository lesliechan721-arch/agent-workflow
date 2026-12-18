import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { createOrdinaryTempDir } from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  canonicalizeIdentityValue,
  getCommandPackageId,
  getNativeToolConsumerClosure,
  getPluginConfigDependencyFields,
  getPluginConfigDependencyKeys,
  loadPluginNativeToolClosure,
  materializeNativeToolClosureFiles,
  normalizeCommandRoutes,
  normalizeProducerIdentity,
  resolvePluginKind,
  selectPluginConfigLayer,
  validateCommandEntryFiles,
  validatePluginConfigCandidate,
  validatePluginConfigValue,
  type CommandRoutes,
  type InstalledCommandProducer,
  type NativeToolClosure,
  type PlatformTarget,
  type PluginCommand,
  type PluginConfigCompiledDefinition,
  type ProducerIdentity,
} from '@lesliechan721/aw-plugin-core/manifest';

import type { PluginMeta } from '../types.js';
import { resolveArtifactRenderConfig, type ResolvedArtifactRenderConfig } from './artifact-renderer.js';
import { selectManagedCommandRenderConfig } from './artifact-request.js';
import {
  calculateManagedCommandResourceDigest,
  commandInputDigest,
  commandRouteEntries,
  readManagedCommandSource,
  validateManagedCommandPackageClosure,
} from './managed-command-closure.js';
import {
  COMMAND_RUNTIME_CONFIG_READER,
  commandRuntimeConfigSnapshotPath,
  readCommandRuntimeConfigReaderSource,
  readManagedCommandRuntimeConfigSnapshot,
  type CommandRuntimeConfigSnapshot,
} from './managed-command-snapshots.js';
import {
  captureManagedCommandPackageEvidence,
  copyManagedCommandDirectory,
  ManagedCommandError,
  readManagedCommandPackage,
  readManagedCommandPackageView,
  syncManagedCommandPackage,
  validateManagedCommandResource,
  type ManagedCommandPackageEvidence,
  type ManagedCommandPackageView,
} from './managed-command-store.js';
import {
  assertReadyPluginConfigStore,
  readPluginConfigStore,
  resolveEffectivePluginConfig,
  type PluginConfigValue,
  type PluginConfigStore,
  type ResolvedEffectivePluginConfig,
} from './plugin-config.js';

export { readManagedCommandSource } from './managed-command-closure.js';

export type ManagedCommandPackageOperation =
  | { kind: 'materialize' }
  | { kind: 'explicit-sync' }
  | { kind: 'profile-sync'; selection: CommandConfigSelection; activePlatforms: readonly PlatformTarget[] }
  | { kind: 'platform-sync'; platforms: readonly PlatformTarget[] }
  | { kind: 'config-apply'; platforms: readonly PlatformTarget[]; refreshRoutes: boolean; refreshCommon?: boolean };

export interface ManagedCommandRoutesRenderOptions {
  plugin: PluginMeta;
  cwd: string;
  env: NodeJS.ProcessEnv;
  sourceDir: string;
  previous?: InstalledCommandProducer;
  commonConfig?: ResolvedArtifactRenderConfig;
  event: 'install' | 'refresh' | 'materialize';
  changedConfigKeys?: string[];
  referencePlugins?: readonly PluginMeta[];
  signal?: AbortSignal;
  scriptTimeoutMs?: number;
  onScriptExecuted?: () => void;
}

interface PackageInputs {
  plugin: PluginMeta;
  cwd: string;
  env: NodeJS.ProcessEnv;
  referencePlugins?: readonly PluginMeta[];
  resolveConfig?: (platform?: PlatformTarget) => Promise<ResolvedEffectivePluginConfig>;
}

interface PreparedManagedCommandPackageOptions extends PackageInputs {
  operation: ManagedCommandPackageOperation;
  renderRoutes?: (options: ManagedCommandRoutesRenderOptions) => Promise<CommandRoutes>;
  signal?: AbortSignal;
  scriptTimeoutMs?: number;
  onScriptExecuted?: () => void;
}

interface InstalledPackage {
  resourceRoot: string;
  record: InstalledCommandProducer;
}

interface RuntimeConfigChange {
  platform: PlatformTarget | null;
  before?: Record<string, PluginConfigValue>;
  after?: Record<string, PluginConfigValue>;
}

export interface PreparedManagedCommandPackage {
  resourceRoot: string;
  resourceDigest: string;
  record: InstalledCommandProducer;
  previous?: InstalledPackage;
  expectedPackage: ManagedCommandPackageEvidence | null;
  runtimeConfigChanges: RuntimeConfigChange[];
  /** Config inputs read to build the reviewed snapshots. A null key represents common config. */
  runtimeConfigEvidence: ReadonlyMap<PlatformTarget | null, string>;
  /** Dynamic rendering uses the common user config store. */
  routeConfigEvidence?: string;
  cleanup(): Promise<void>;
}

type CommandPackageFiles = { closure: NativeToolClosure; files: Record<string, string> } | undefined;

export function managedCommandProducerIdentity(options: { plugin: PluginMeta }): ProducerIdentity {
  const { sourceId, sourceIdentity, manifest } = options.plugin;
  if (!sourceId || !sourceIdentity) {
    throw new ManagedCommandError('commandIdentityConflict', 'A verified source identity is required for the command package.');
  }
  return normalizeProducerIdentity({ sourceId, sourceIdentity, pluginName: manifest.name });
}

function declaredCommand(plugin: PluginMeta): NonNullable<PluginMeta['manifest']['command']> {
  if (!plugin.manifest.command) {
    throw new ManagedCommandError('commandPackageDeclarationMissing',
      'The active plugin no longer declares a command package. Run aw command package remove or aw plugin sync.');
  }
  return plugin.manifest.command;
}

async function nativeToolFiles(plugin: PluginMeta): Promise<CommandPackageFiles> {
  if (!plugin.manifest.nativeTools?.consumers.some((consumer) => consumer.kind === 'plugin-command')) return undefined;
  const closure = getNativeToolConsumerClosure(await loadPluginNativeToolClosure(plugin.rootDir, plugin.manifest), 'plugin-command');
  return closure === undefined ? undefined : materializeNativeToolClosureFiles(closure);
}

export async function nativeToolsForPluginCommand(plugin: PluginMeta): Promise<NativeToolClosure | undefined> {
  return (await nativeToolFiles(plugin))?.closure;
}

async function previousPackage(producer: ProducerIdentity, env: NodeJS.ProcessEnv, requireKnownSnapshots: boolean,
  captureRevision = true): Promise<{
  view?: ManagedCommandPackageView;
  previous?: InstalledPackage;
  expectedPackage: ManagedCommandPackageEvidence | null;
}> {
  let view: ManagedCommandPackageView;
  try { view = await readManagedCommandPackageView(getCommandPackageId(producer), env); }
  catch (error) {
    if (error instanceof ManagedCommandError && error.code === 'commandNotFound') return { expectedPackage: null };
    throw error;
  }
  if (requireKnownSnapshots && view.routes === null) {
    throw new ManagedCommandError('commandRuntimeConfigInvalid',
      `The previously applied platforms cannot be verified. Run aw command package remove ${view.packageId} --force, then sync the package again.`);
  }
  // Inspection chooses an operation. Only a staged candidate can bind the revision for publication.
  const expectedPackage = captureRevision ? await captureManagedCommandPackageEvidence(view, env) : null;
  if (!view.resourceRoot || view.routes === null) return { view, expectedPackage };
  const previous = await readManagedCommandPackage(producer, env, { validateFiles: false });
  if (previous?.resourceRoot !== view.resourceRoot) {
    throw new ManagedCommandError('operationReviewStale', 'The installed command package changed during preparation.');
  }
  return { view, previous, expectedPackage };
}

function configReadOptions(options: PackageInputs) {
  return {
    sourceId: options.plugin.sourceId, sourceIdentity: options.plugin.sourceIdentity,
    logicalIdentity: options.plugin.catalogLogicalIdentity, pluginName: options.plugin.manifest.name,
    manifest: options.plugin.manifest, referencePlugins: options.referencePlugins,
    cwd: options.cwd, env: options.env,
  };
}

async function commonRouteConfig(options: PackageInputs): Promise<ResolvedArtifactRenderConfig> {
  if (options.resolveConfig && options.plugin.manifest.config) {
    return { ...await options.resolveConfig(), mode: 'artifact-render', targetScope: 'user' };
  }
  return resolveArtifactRenderConfig({ ...configReadOptions(options), scope: 'user' });
}

function routeConfigDigest(plugin: PluginMeta, config: ResolvedArtifactRenderConfig): string {
  const command = declaredCommand(plugin);
  return commandInputDigest(selectManagedCommandRenderConfig(config, command.mode === 'dynamic' ? command.refreshKeys : []));
}

function routeConfigKeyDigests(config: ReturnType<typeof selectManagedCommandRenderConfig>): Record<string, string> {
  return Object.fromEntries(Object.entries(config.sources).map(([key, source]) => [
    key, commandInputDigest({ field: config.schema?.[key], value: config.values[key], source,
      issues: config.issues.filter((issue) => issue.key === key) }),
  ]));
}

async function resolveCommandRuntimeConfig(options: PackageInputs, platform?: PlatformTarget): Promise<ResolvedEffectivePluginConfig> {
  return options.resolveConfig?.(platform)
    ?? resolveEffectivePluginConfig({ ...configReadOptions(options), platform, targetScope: 'user' });
}

function selectConfigValues(values: Record<string, PluginConfigValue>, keys: readonly string[]): Record<string, PluginConfigValue> {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(values, key)).map((key) => [key, values[key]!]));
}

function runtimeConfigEvidence(config: ResolvedEffectivePluginConfig, keys: readonly string[]): string {
  const dependencies = getPluginConfigDependencyKeys(config.definition, keys, config.referenceContext);
  return commandInputDigest({
    values: selectConfigValues(config.values, dependencies),
    issues: config.issues.filter((issue) => dependencies.includes(issue.key)),
  });
}

function commonRuntimeConfigDigest(plugin: PluginMeta, platform: PlatformTarget, store: PluginConfigStore, keys: readonly string[]): string {
  assertReadyPluginConfigStore(store);
  const definition = selectPluginConfigLayer(plugin.manifest.config!, platform);
  const commonFields = selectPluginConfigLayer(plugin.manifest.config!, undefined).fields;
  const dependencies = getPluginConfigDependencyKeys(definition, keys)
    .filter((key) => {
      const field = definition.fields[key];
      return Object.hasOwn(commonFields, key) && field !== undefined && !('platformOnly' in field && field.platformOnly);
    });
  return commandInputDigest(selectConfigValues(store.common ?? (store.platform ? {} : store.values), dependencies));
}

async function readCommandCommonStore(options: PackageInputs): Promise<PluginConfigStore> {
  return options.resolveConfig ? (await options.resolveConfig()).stores.user!
    : readPluginConfigStore({ ...configReadOptions(options), scope: 'user' });
}

function applyRuntimeConfig(config: ResolvedEffectivePluginConfig, keys: readonly string[]): Record<string, PluginConfigValue> {
  const dependencies = getPluginConfigDependencyKeys(config.definition, keys, config.referenceContext);
  if (config.issues.some((issue) => dependencies.includes(issue.key))
    || validatePluginConfigCandidate(config.definition, config.values, keys, config.referenceContext).length > 0) {
    throw new ManagedCommandError('commandRuntimeConfigInvalid', 'The effective command runtime config is invalid. Fix the configuration and sync again.');
  }
  return selectConfigValues(config.values, keys);
}

function previousConfigCompatible(
  definition: PluginConfigCompiledDefinition, keys: readonly string[], old: CommandRuntimeConfigSnapshot,
): boolean {
  return keys.every((key) => {
    const field = definition.fields[key]!;
    if (!Object.hasOwn(old.effectiveValues, key)) return field.required !== true;
    if (validatePluginConfigValue(field, old.effectiveValues[key], key).length > 0) return false;

    // Validate references with the applied values when the previous snapshot includes the full dependency closure.
    // Unpublished dependencies must not draw this platform's pending Config Store values into an unrelated sync.
    let dependencies;
    try { dependencies = getPluginConfigDependencyFields(definition, [key]); }
    catch { return true; } // Cross-plugin providers are outside this snapshot.
    if (dependencies.some(({ field }) => !old.allowedKeys.includes(field))) return true;
    return validatePluginConfigCandidate(definition, old.effectiveValues, [key]).length === 0;
  });
}

async function readPreviousSnapshots(previous?: InstalledPackage): Promise<Map<PlatformTarget | null, CommandRuntimeConfigSnapshot>> {
  const snapshots = new Map<PlatformTarget | null, CommandRuntimeConfigSnapshot>();
  if (!previous) return snapshots;
  const targets = previous.record.runtimeConfigScope === 'common' ? [null] : previous.record.runtimeConfigPlatforms;
  for (const platform of targets) {
    try {
      snapshots.set(platform, await readManagedCommandRuntimeConfigSnapshot(previous.resourceRoot, previous.record, platform));
    } catch (error) {
      if (!(error instanceof ManagedCommandError)) throw error;
      // The package record still identifies the platform. A sync can rebuild a damaged snapshot.
    }
  }
  return snapshots;
}

async function prepareRuntimeConfig(options: PreparedManagedCommandPackageOptions & {
  record: InstalledCommandProducer;
  previous?: InstalledPackage;
}): Promise<{
  snapshots: Map<PlatformTarget | null, CommandRuntimeConfigSnapshot>;
  changes: RuntimeConfigChange[];
  evidence: ReadonlyMap<PlatformTarget | null, string>;
}> {
  const { operation, previous, record } = options;
  const command = declaredCommand(options.plugin);
  const oldSnapshots = await readPreviousSnapshots(previous);
  const oldPlatforms = previous?.record.runtimeConfigPlatforms ?? [];
  const keys = record.runtimeConfigKeys;
  const snapshots = new Map<PlatformTarget | null, CommandRuntimeConfigSnapshot>();
  const evidence = new Map<PlatformTarget | null, string>();
  function canInherit(old: CommandRuntimeConfigSnapshot, keys: readonly string[], platform?: PlatformTarget): boolean {
    if (old.sourceContentDigest === record.sourceContentDigest
      || previousConfigCompatible(selectPluginConfigLayer(options.plugin.manifest.config!, platform), keys, old)) return true;
    if (operation.kind === 'profile-sync') {
      throw new ManagedCommandError('commandRuntimeConfigInvalid', 'An unselected snapshot is incompatible. Sync the command package first.');
    }
    return false;
  }
  if (record.runtimeConfigScope === 'common' && keys) {
    let effectiveValues: Record<string, PluginConfigValue>;
    const old = oldSnapshots.get(null);
    if (operation.kind === 'materialize') {
      // Author validation checks resources without applying an installed user's config.
      effectiveValues = {};
    } else if (old && (operation.kind === 'config-apply' && !operation.refreshCommon
      || operation.kind === 'profile-sync' && !operation.selection.includeCommon) && canInherit(old, keys)) {
      effectiveValues = selectConfigValues(old.effectiveValues, keys);
    } else {
      const config = await resolveCommandRuntimeConfig(options);
      effectiveValues = applyRuntimeConfig(config, keys);
      evidence.set(null, runtimeConfigEvidence(config, keys));
    }
    record.runtimeConfigCommonDigest = commandInputDigest(effectiveValues);
    snapshots.set(null, {
      schemaVersion: 1, kind: 'aw-command-runtime-config', scope: 'common', platform: null,
      producer: record.producer, pluginVersion: record.pluginVersion, sourceContentDigest: record.sourceContentDigest,
      allowedKeys: keys, effectiveValues,
    });
  }
  const commonDigests: Partial<Record<PlatformTarget, string>> = {};
  const refresh = new Set(operation.kind === 'explicit-sync'
    ? previous?.record.runtimeConfigScope === 'platform' ? oldPlatforms : command.platforms
    : 'platforms' in operation ? operation.platforms : []);
  if (operation.kind === 'profile-sync' && record.runtimeConfigScope === 'platform' && keys) {
    const { selection, activePlatforms } = operation;
    const store = selection.includeCommon ? await readCommandCommonStore(options) : undefined;
    for (const target of command.platforms) {
      if (!activePlatforms.includes(target)) continue;
      if (selection.platforms.includes(target) || store &&
        previous?.record.runtimeConfigCommonDigests?.[target] !== commonRuntimeConfigDigest(options.plugin, target, store, keys)) {
        refresh.add(target);
      }
    }
  }
  if (record.runtimeConfigScope === 'platform' && keys) for (const platform of command.platforms) {
    const old = oldSnapshots.get(platform);
    if (!refresh.has(platform) && !oldPlatforms.includes(platform)) continue;

    let effectiveValues: Record<string, PluginConfigValue>;
    if (!refresh.has(platform) && !old) {
      throw new ManagedCommandError('commandRuntimeConfigInvalid', 'A previously applied snapshot is damaged. Run aw command package sync to refresh it.');
    }
    if (old && !refresh.has(platform) && canInherit(old, keys, platform)) {
      effectiveValues = selectConfigValues(old.effectiveValues, keys);
    } else {
      const config = await resolveCommandRuntimeConfig(options, platform);
      effectiveValues = applyRuntimeConfig(config, keys);
      evidence.set(platform, runtimeConfigEvidence(config, keys));
      commonDigests[platform] = commonRuntimeConfigDigest(options.plugin, platform, config.stores.user!, keys);
    }
    const previousDigest = previous?.record.runtimeConfigCommonDigests?.[platform];
    if (previousDigest !== undefined) commonDigests[platform] ??= previousDigest;
    snapshots.set(platform, {
      schemaVersion: 1, kind: 'aw-command-runtime-config', scope: 'platform',
      producer: record.producer, pluginVersion: record.pluginVersion, sourceContentDigest: record.sourceContentDigest,
      platform, allowedKeys: keys, effectiveValues,
    });
  }
  const changes: RuntimeConfigChange[] = [];
  for (const platform of new Set([...oldPlatforms, ...(previous?.record.runtimeConfigScope === 'common' ? [null] : []), ...snapshots.keys()])) {
    const before = oldSnapshots.get(platform)?.effectiveValues;
    const after = snapshots.get(platform)?.effectiveValues;
    if (canonicalizeIdentityValue(before) !== canonicalizeIdentityValue(after)) {
      changes.push({ platform, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) });
    }
  }
  if (Object.keys(commonDigests).length) record.runtimeConfigCommonDigests = commonDigests;
  return { snapshots, changes, evidence };
}

export type CommandUpgradeCode = 'nativeToolSyncRequired' | 'configApplyVersionMismatch' | 'sourceContentMismatch';

export class CommandUpgradeRequired extends ManagedCommandError {
  constructor(readonly reason: CommandUpgradeCode, readonly installedVersion: string) {
    // Single-plugin callers expose the historical combined version/content diagnostic.
    super(reason === 'sourceContentMismatch' ? 'configApplyVersionMismatch' : reason,
      reason === 'nativeToolSyncRequired'
        ? 'Native tool changes require aw plugin sync or aw command package sync before configuration apply.'
        : 'The installed command package differs from Active Catalog. Run aw plugin sync or aw command package sync.');
  }
}

async function verifyCommandConfigApplySource(
  plugin: PluginMeta, previous: InstalledPackage | undefined, view: ManagedCommandPackageView | undefined, native?: NativeToolClosure,
) {
  if (!previous) {
    throw new ManagedCommandError('commandBindingInvalid', 'Configuration apply requires a usable installed command package. Run aw command package sync.');
  }
  if (canonicalizeIdentityValue(previous.record.nativeTools) !== canonicalizeIdentityValue(native)) {
    throw new CommandUpgradeRequired('nativeToolSyncRequired', previous.record.pluginVersion);
  }
  if (!plugin.manifest.command || previous.record.pluginVersion !== plugin.manifest.version) {
    throw new CommandUpgradeRequired('configApplyVersionMismatch', previous.record.pluginVersion);
  }
  const source = await readManagedCommandSource(plugin);
  if (previous.record.sourceContentDigest !== source.sourceContentDigest) {
    throw new CommandUpgradeRequired('sourceContentMismatch', previous.record.pluginVersion);
  }
  if (view?.availability === 'unavailable') {
    throw new ManagedCommandError('commandBindingInvalid', 'Configuration apply requires a usable installed command package. Run aw command package sync.');
  }
  return source;
}

/**
 * Discovery can still see installed keys after the active declaration has been withdrawn.
 * Apply requires declared keys, whose normalized scope is always common or platform.
 */
export function canRefreshPlatformScopedCommandConfig(
  platform: PlatformTarget,
  command: Pick<PluginCommand, 'platforms' | 'runtimeConfig'> | undefined,
  installed: Pick<InstalledCommandProducer, 'runtimeConfigPlatforms'> & { availability?: ManagedCommandPackageView['availability'] },
  options: { allowUnavailable?: boolean; activePlatforms?: readonly PlatformTarget[] } = {},
): boolean {
  if (command?.runtimeConfig?.scope === 'common' || (command && !command.platforms.includes(platform))) return false;
  if (options.activePlatforms && !options.activePlatforms.includes(platform)) return false;
  if (installed.availability === 'unavailable') return options.allowUnavailable === true;
  return installed.runtimeConfigPlatforms.includes(platform);
}

export interface CommandConfigSelection {
  platforms: readonly PlatformTarget[];
  includeCommon: boolean;
  refreshRoutes: boolean;
}

/** Select only the snapshots and routes whose applied inputs differ. */
export async function inspectManagedCommandConfigApply(options: PackageInputs & {
  platform?: PlatformTarget;
  selection?: CommandConfigSelection;
  activePlatforms: readonly PlatformTarget[];
}): Promise<Extract<ManagedCommandPackageOperation, { kind: 'config-apply' }> | undefined> {
  const { plugin, platform } = options;
  const { previous, view } = await previousPackage(managedCommandProducerIdentity(options), options.env, false, false);
  if (!view) return undefined;
  await verifyCommandConfigApplySource(plugin, previous, view, await nativeToolsForPluginCommand(plugin));
  const record = previous!.record;
  const command = declaredCommand(plugin);
  const { keys, scope } = command.runtimeConfig ?? {};
  const canRefresh = (target: PlatformTarget) =>
    canRefreshPlatformScopedCommandConfig(target, command, record, { activePlatforms: options.activePlatforms });
  const { platforms: selected, includeCommon, refreshRoutes: checkRoutes } = options.selection ?? {
    platforms: platform ? [platform] : [], includeCommon: !platform, refreshRoutes: !platform,
  };
  const platforms: PlatformTarget[] = [];
  let refreshCommon = false;
  if (includeCommon && keys && scope === 'common') {
    const config = await resolveCommandRuntimeConfig(options);
    refreshCommon = commandInputDigest(applyRuntimeConfig(config, keys)) !== record.runtimeConfigCommonDigest;
  } else if (scope === 'platform' && keys && record.runtimeConfigPlatforms.length) {
    const store = includeCommon ? await readCommandCommonStore(options) : undefined;
    for (const target of record.runtimeConfigPlatforms) {
      if (!canRefresh(target)) continue;
      if (store && record.runtimeConfigCommonDigests?.[target] !== commonRuntimeConfigDigest(plugin, target, store, keys)) {
        platforms.push(target);
      } else if (selected.includes(target)) {
        const config = await resolveCommandRuntimeConfig(options, target);
        const values = applyRuntimeConfig(config, keys);
        const snapshot = await readManagedCommandRuntimeConfigSnapshot(previous!.resourceRoot, record, target);
        if (canonicalizeIdentityValue(values) !== canonicalizeIdentityValue(snapshot.effectiveValues)) platforms.push(target);
      }
    }
  }
  const refreshRoutes = checkRoutes && command.mode === 'dynamic' && command.refreshKeys.length > 0
    && record.routeConfigDigest !== routeConfigDigest(plugin, await commonRouteConfig(options));
  return platforms.length || refreshRoutes || refreshCommon
    ? { kind: 'config-apply', platforms, refreshRoutes, ...(refreshCommon ? { refreshCommon } : {}) }
    : undefined;
}

export async function prepareManagedCommandPackage(options: PreparedManagedCommandPackageOptions): Promise<PreparedManagedCommandPackage> {
  options.signal?.throwIfAborted();
  const { plugin, operation } = options;
  const declaration = declaredCommand(plugin);
  const pluginKind = resolvePluginKind(plugin.manifest);
  if (operation.kind === 'platform-sync' && pluginKind !== 'command' && declaration.runtimeConfig?.scope !== 'common'
    && !operation.platforms.some((platform) => declaration.platforms.includes(platform))) {
    throw new ManagedCommandError('commandDefinitionInvalid', 'No selected platform supports this command package.');
  }
  const producer = managedCommandProducerIdentity(options);
  const requireKnownSnapshots = operation.kind === 'explicit-sync' && declaration.runtimeConfig?.scope === 'platform';
  // Author profiles validate the route and closure without applying platform config.
  const { previous, view, expectedPackage } = operation.kind === 'materialize'
    ? { expectedPackage: null } : await previousPackage(producer, options.env, requireKnownSnapshots);
  if (view?.pluginKind && view.pluginKind !== pluginKind) {
    throw new ManagedCommandError('pluginKindConflict', 'Remove or retire the previously installed plugin kind before installing the new kind.');
  }
  if (pluginKind === 'command' && plugin.manifest.config) {
    const config = await resolveCommandRuntimeConfig(options);
    if (config.issues.length) throw new ManagedCommandError('invalidConfig', 'Fix the common plugin configuration before synchronizing its command package.');
  }
  const native = await nativeToolFiles(plugin);

  const source = operation.kind === 'config-apply'
    ? await verifyCommandConfigApplySource(plugin, previous, view, native?.closure)
    : await readManagedCommandSource(plugin);

  let routes: CommandRoutes;
  let routeEvidence: string | undefined;
  const previousKeyDigests = previous?.record.routeConfigKeyDigests;
  let appliedKeyDigests = previousKeyDigests;
  if (declaration.mode === 'static') routes = declaration.routes;
  else if (operation.kind === 'config-apply' && !operation.refreshRoutes && previous) routes = previous.record.routes;
  else {
    const renderRoutes = options.renderRoutes ?? (await import('./managed-command-preparation.js')).renderManagedCommandRoutes;
    const commonConfig = await commonRouteConfig(options);
    const selectedConfig = selectManagedCommandRenderConfig(commonConfig, declaration.refreshKeys);
    routeEvidence = commandInputDigest(selectedConfig);
    appliedKeyDigests = routeConfigKeyDigests(selectedConfig);
    const changedConfigKeys = operation.kind === 'config-apply' && previousKeyDigests
      ? Object.entries(appliedKeyDigests).filter(([key, digest]) => previousKeyDigests[key] !== digest).map(([key]) => key)
      : [];
    routes = normalizeCommandRoutes(await renderRoutes({ ...options, sourceDir: source.sourceRoot, previous: previous?.record,
      commonConfig, changedConfigKeys,
      event: operation.kind === 'config-apply' ? 'refresh' : operation.kind === 'platform-sync' ? 'install' : 'materialize' }));
    if (routeEvidence !== routeConfigDigest(plugin, await commonRouteConfig(options))) {
      throw new ManagedCommandError('operationReviewStale', 'Command configuration changed while preparing its routes.');
    }
  }

  const appliedRouteDigest = routeEvidence ?? previous?.record.routeConfigDigest;
  const record: InstalledCommandProducer = {
    schemaVersion: 3, pluginKind, producer, pluginVersion: plugin.manifest.version, sourceContentDigest: source.sourceContentDigest, routes,
    ...(declaration.mode === 'dynamic' ? { dynamicRefreshKeys: declaration.refreshKeys } : {}),
    ...(declaration.mode === 'dynamic' && appliedRouteDigest ? { routeConfigDigest: appliedRouteDigest } : {}),
    ...(declaration.mode === 'dynamic' && appliedKeyDigests ? { routeConfigKeyDigests: appliedKeyDigests } : {}),
    ...(native ? { nativeTools: native.closure } : {}),
    ...(declaration.runtimeConfig ? { runtimeConfigScope: declaration.runtimeConfig.scope, runtimeConfigKeys: declaration.runtimeConfig.keys } : {}),
    runtimeConfigPlatforms: [],
  };
  const runtime = await prepareRuntimeConfig({ ...options, record, previous });
  record.runtimeConfigPlatforms = [...runtime.snapshots.keys()].filter((platform) => platform !== null);

  const tempRoot = await createOrdinaryTempDir(os.tmpdir(), 'aw-command-package-');
  const resourceRoot = path.join(tempRoot, 'resource');
  const cleanup = () => fs.remove(tempRoot);
  try {
    await copyManagedCommandDirectory(source.sourceRoot, resourceRoot, options.env);
    if (source.sourceTreeDigest !== await calculateManagedCommandResourceDigest(resourceRoot)) {
      throw new ManagedCommandError('operationReviewStale', 'Command package resources changed while staging.');
    }
    const entries = commandRouteEntries(record.routes);
    // An entry must come from the author package, even when the script imports AW's helper files.
    await validateCommandEntryFiles(resourceRoot, entries);
    if (record.runtimeConfigKeys) {
      await fs.outputFile(path.join(resourceRoot, COMMAND_RUNTIME_CONFIG_READER), await readCommandRuntimeConfigReaderSource(), { flag: 'wx' });
    }
    for (const [platform, snapshot] of runtime.snapshots) {
      await fs.outputFile(path.join(resourceRoot, commandRuntimeConfigSnapshotPath(platform)), `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    }
    for (const [relative, content] of Object.entries(native?.files ?? {})) {
      await fs.outputFile(path.join(resourceRoot, relative), content, { flag: 'wx' });
    }
    await validateManagedCommandPackageClosure(resourceRoot, entries);
    for (const entry of entries) await validateManagedCommandResource(resourceRoot, entry);
    options.signal?.throwIfAborted();
    const resourceDigest = await calculateManagedCommandResourceDigest(resourceRoot);
    return { resourceRoot, resourceDigest, record, previous, expectedPackage, cleanup,
      runtimeConfigChanges: runtime.changes, runtimeConfigEvidence: runtime.evidence, routeConfigEvidence: routeEvidence };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Recheck inputs under the caller's existing write lock, without repeating the renderer. */
export async function verifyPreparedManagedCommandPackage(options: PackageInputs & {
  candidate: PreparedManagedCommandPackage;
}): Promise<void> {
  const { candidate } = options;
  const stale = () => new ManagedCommandError('operationReviewStale', 'The reviewed command source or configuration changed. Review the command package again.');
  try {
    const producer = managedCommandProducerIdentity(options);
    const native = await nativeToolsForPluginCommand(options.plugin);
    const source = await readManagedCommandSource(options.plugin);
    if (canonicalizeIdentityValue(producer) !== canonicalizeIdentityValue(candidate.record.producer)
      || canonicalizeIdentityValue(native) !== canonicalizeIdentityValue(candidate.record.nativeTools)
      || candidate.record.pluginVersion !== options.plugin.manifest.version
      || candidate.record.sourceContentDigest !== source.sourceContentDigest) throw stale();
    if (candidate.routeConfigEvidence !== undefined && candidate.routeConfigEvidence !== routeConfigDigest(options.plugin, await commonRouteConfig(options))) throw stale();
    for (const [platform, digest] of candidate.runtimeConfigEvidence) {
      const config = await resolveCommandRuntimeConfig(options, platform ?? undefined);
      const keys = candidate.record.runtimeConfigKeys!;
      if (digest !== runtimeConfigEvidence(config, keys)
        || (platform !== null && candidate.record.runtimeConfigCommonDigests?.[platform] !== commonRuntimeConfigDigest(options.plugin, platform, config.stores.user!, keys))) throw stale();
    }
  } catch (error) {
    if (error instanceof ManagedCommandError && error.code === 'operationReviewStale') throw error;
    throw stale();
  }
}

export async function publishPreparedManagedCommandPackage(options: PackageInputs & {
  candidate: PreparedManagedCommandPackage;
}) {
  await verifyPreparedManagedCommandPackage(options);
  return syncManagedCommandPackage({ producer: options.candidate.record.producer, record: options.candidate.record,
    sourceDirectory: options.candidate.resourceRoot, expectedPackage: options.candidate.expectedPackage,
    expectedResourceDigest: options.candidate.resourceDigest, env: options.env });
}
