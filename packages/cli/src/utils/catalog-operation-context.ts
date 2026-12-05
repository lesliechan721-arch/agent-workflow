import { awHomeMutationEpoch, isActiveAwHomeMutationToken, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import path from 'node:path';
import { readRawStaticPluginDeclarations, partitionRawStaticPluginDeclarations, RawStaticPluginFileReadScope, type ExpectedComponentSet, type normalizeStaticPluginComponents } from '@lesliechan721/aw-plugin-core/manifest';
import {
  resolveCatalogBundleLayoutMode,
  validateCatalogPluginClosureComplete,
  type CatalogBundleLayoutMode,
  type CatalogManifestV7Entry,
} from '@lesliechan721/aw-plugin-core';
import type {
  CatalogGenerationSet,
  CatalogSourceId,
  CatalogSourceResolution,
  PluginMeta,
} from '../types.js';
import { calculatePluginBundleFingerprint } from './bundle-integrity.js';
import { readPluginManifest } from './manifest.js';
import { CatalogGenerationError } from './catalog-generation-error.js';
import {
  calculateCatalogGenerationSetDigest,
  createCatalogPreparationStoreKey,
  resolveActiveCatalogGeneration,
  resolveCatalogGenerationSet,
  resolveCatalogManifestSourcesForCommit,
} from './catalog-generation-resolver.js';
import {
  readCatalogGenerationControlSnapshot,
  type CatalogGenerationControlSnapshot,
} from './catalog-generation-control-snapshot.js';
import type { CatalogStoreEntry } from './catalog-generation-store.js';
import { validateCatalogSnapshotComplete, validateCatalogSnapshotPluginEntriesComplete } from './catalog-snapshot.js';
import { readCatalogSourcesConfigSnapshot, type CatalogSourcesConfigSnapshot } from './catalog-sources.js';
import type { MultiSourceCatalogResolution } from './multi-source-catalog.js';
import type { DebugLogger } from '../output/model.js';

export interface CatalogOperationContext {
  generationSet: CatalogGenerationSet;
  generationSetDigest: string;
  catalog: MultiSourceCatalogResolution;
}

export interface ResolveCatalogOperationContextOptions {
  debugLogger?: DebugLogger;
  sourceIds?: CatalogSourceId[];
  configSnapshot?: CatalogSourcesConfigSnapshot;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  validatingStoreEntries?: Map<string, Promise<CatalogStoreEntry>>;
  reuseTransport?: boolean;
}

type PreparationCatalogOptions = Pick<ResolveCatalogOperationContextOptions, 'sourceIds' | 'configSnapshot' | 'debugLogger'>;

interface ValidatedClosureBinding {
  snapshotRoot: string;
  logicalIdentity: string;
  snapshotDigest: string;
  manifestDigest: string;
  layoutMode: CatalogBundleLayoutMode;
  validatedPlugins: Set<string>;
  entriesByName: Map<string, CatalogManifestV7Entry>;
}

/** Bound Active evidence may be used by consumers of a single read-only preparation. */
export class CatalogPreparationReadScope {
  readonly #options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal };
  readonly #lease?: { token: AwHomeMutationToken; epoch: number };
  #invalidationEpoch = 0;
  #validatedStoreEntries = new Map<string, CatalogStoreEntry>();
  #validatingStoreEntries = new Map<string, Promise<CatalogStoreEntry>>();
  readonly #manifestReads = new Map<string, Promise<PluginMeta>>();
  readonly #staticDeclarations = new Map<string, { files: RawStaticPluginFileReadScope; variants: Map<string, Promise<ExpectedComponentSet>> }>();
  readonly #bundleFingerprints = new Map<string, Promise<string>>();
  // Keep source object identity as the binding authority, but allow lookup by
  // exact plugin path within this short-lived read scope.
  readonly #bindings = new Map<CatalogSourceResolution,
    Pick<CatalogSourceResolution, 'sourceId' | 'sourceIdentity' | 'requestedRef' | 'resolvedCommit'> & {
      key?: string;
      entry?: CatalogStoreEntry;
      closure?: ValidatedClosureBinding;
    }>();

  constructor(options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; mutationToken?: AwHomeMutationToken }) {
    this.#options = { env: options.env, signal: options.signal };
    if (options.mutationToken) this.#lease = { token: options.mutationToken, epoch: awHomeMutationEpoch(options.mutationToken) };
  }

  /** Monotonic counter incremented when bundle/preparation reads are invalidated. */
  get invalidationEpoch(): number {
    return this.#invalidationEpoch;
  }

  /** Only a scope created in this still unchanged lease can enter its locked preparation. */
  belongsToLease(token: AwHomeMutationToken | undefined): boolean {
    return token !== undefined && this.#lease?.token === token && isActiveAwHomeMutationToken(token)
      && this.#lease.epoch === awHomeMutationEpoch(token);
  }

  async resolve(input: PreparationCatalogOptions, requireAll = false): Promise<CatalogOperationContext> {
    this.#options.signal?.throwIfAborted();
    const resolve = requireAll ? resolveCatalogOperationContext : resolvePartialCatalogOperationContext;
    const windowEntries = this.#validatedStoreEntries;
    const context = await resolve({
      ...input, ...this.#options,
      validatedStoreEntries: windowEntries,
      validatingStoreEntries: this.#validatingStoreEntries,
      reuseTransport: true,
    });
    if (windowEntries !== this.#validatedStoreEntries) return context;
    for (const generation of context.generationSet.sources) {
      const resolution = context.catalog.sources.find((source) => source.sourceId === generation.sourceId)?.resolution;
      if (!resolution) continue;
      const { sourceId, sourceIdentity, requestedRef, resolvedCommit } = resolution;
      const key = createCatalogPreparationStoreKey({ ...generation, requestedRef });
      const entry = windowEntries.get(key);
      if (entry) this.#bindings.set(resolution, { sourceId, sourceIdentity, requestedRef, resolvedCommit, key, entry });
    }
    return context;
  }

  /** Re-read only the sources of a reviewed context, using this window's evidence. */
  async rebind(reviewed: CatalogOperationContext): Promise<CatalogOperationContext> {
    this.#options.signal?.throwIfAborted();
    const sources = new Set(reviewed.catalog.sources.map((source) => source.sourceId));
    const configSnapshot = await readCatalogSourcesConfigSnapshot(this.#options.env);
    const sourceIds = configSnapshot.config.sources.map((source) => source.id).filter((id) => sources.has(id));
    return this.resolve({ configSnapshot, sourceIds });
  }

  async resolveActiveGeneration(sourceId: string, previousResolution?: CatalogSourceResolution) {
    this.#options.signal?.throwIfAborted();
    const previous = previousResolution && this.#bindings.get(previousResolution);
    const entries = new Map<string, CatalogStoreEntry>(
      previous?.key && previous?.entry ? [[previous.key, previous.entry]] : undefined,
    );
    const active = await resolveActiveCatalogGeneration({
      sourceId, env: this.#options.env, validatedStoreEntries: entries, reuseTransport: true,
    });
    this.#options.signal?.throwIfAborted();
    const key = createCatalogPreparationStoreKey({ ...active, requestedRef: active.active.requestedRef });
    const entry = entries.get(key)!;
    // The session's physical Store cache must not retain this attempt's transport validator.
    const { validateEntries: _validateEntries, invalidateEntryReads: _invalidateEntryReads, ...sessionEntry } = entry;
    return { active, sessionEntry, reused: entry === previous?.entry };
  }

  async validateClosure(source: CatalogSourceResolution, closure: ValidatedClosureBinding,
    entries: readonly CatalogManifestV7Entry[]): Promise<void> {
    const windowEntries = this.#validatedStoreEntries;
    const plugins = entries.length
      ? await validateCatalogPluginClosureComplete(source.rootDir, entries, closure.layoutMode)
      : [];
    this.#options.signal?.throwIfAborted();
    if (windowEntries !== this.#validatedStoreEntries) return;
    for (const entry of entries) closure.validatedPlugins.add(entry.name);
    const { sourceId, sourceIdentity, requestedRef, resolvedCommit } = source;
    this.#bindings.set(source, { sourceId, sourceIdentity, requestedRef, resolvedCommit, closure });
    this.#rememberValidatedManifests(source, plugins);
  }

  #manifestReadKey(source: CatalogSourceResolution, name: string): string | undefined {
    const binding = this.#bindings.get(source);
    if (!binding || binding.sourceId !== source.sourceId || binding.sourceIdentity !== source.sourceIdentity
      || binding.requestedRef !== source.requestedRef || binding.resolvedCommit !== source.resolvedCommit) return;
    if (binding.key && binding.entry && binding.entry.snapshotRoot === source.rootDir
      && binding.entry.metadata.logicalIdentity === source.logicalIdentity
      && binding.entry.metadata.snapshotDigest === source.snapshotDigest
      && binding.entry.metadata.manifestDigest === source.manifestDigest
      && binding.entry.manifest.entries.some((entry) => entry.name === name)) {
      return JSON.stringify([binding.key, name]);
    }
    if (binding.closure && binding.closure.snapshotRoot === source.rootDir
      && binding.closure.logicalIdentity === source.logicalIdentity
      && binding.closure.snapshotDigest === source.snapshotDigest
      && binding.closure.manifestDigest === source.manifestDigest
      && binding.closure.validatedPlugins.has(name)) {
      return JSON.stringify([source.sourceId, source.sourceIdentity, source.logicalIdentity, source.requestedRef,
        source.resolvedCommit, source.manifestDigest, source.snapshotDigest, source.rootDir, name]);
    }
  }

  #rememberValidatedManifests(source: CatalogSourceResolution, plugins: readonly PluginMeta[]): void {
    for (const plugin of plugins) {
      const key = this.#manifestReadKey(source, plugin.manifest.name);
      if (key && plugin.rootDir === path.join(source.rootDir, 'plugins', plugin.manifest.name)) {
        this.#manifestReads.set(key, Promise.resolve(plugin));
      }
    }
  }

  /** Read the actual bundle manifest; only this bound window owns reusable normalized evidence. */
  static async readManifest(readScope: CatalogPreparationReadScope | undefined, source: CatalogSourceResolution,
    pluginName: string): Promise<PluginMeta> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    const key = readScope ? readScope.#manifestReadKey(source, pluginName) : undefined;
    const read = () => readPluginManifest(path.join(source.rootDir, 'plugins', pluginName), { mode: 'bundle' });
    if (!readScope || !key) {
      const plugin = await read();
      signal?.throwIfAborted();
      return plugin;
    }
    let pending = readScope.#manifestReads.get(key);
    if (!pending) {
      pending = read();
      readScope.#manifestReads.set(key, pending);
      void pending.catch(() => {
        if (readScope.#manifestReads.get(key) === pending) readScope.#manifestReads.delete(key);
      });
    }
    const plugin = await pending;
    signal?.throwIfAborted();
    // Consumers attach selection metadata and may normalize further; they must
    // never mutate the cached successful validation or another consumer's view.
    return structuredClone(plugin);
  }

  #validatedSnapshotDigest(plugin: PluginMeta): string | undefined {
    for (const [source, binding] of this.#bindings) {
      if (plugin.sourceId !== source.sourceId || plugin.sourceIdentity !== source.sourceIdentity
        || plugin.catalogLogicalIdentity !== source.logicalIdentity
        || plugin.rootDir !== path.join(source.rootDir, 'plugins', plugin.manifest.name)
        || !source.manifest.entries.some(({ name, version }) => name === plugin.manifest.name && version === plugin.manifest.version)
        || binding.sourceId !== source.sourceId || binding.sourceIdentity !== source.sourceIdentity
        || binding.requestedRef !== source.requestedRef || binding.resolvedCommit !== source.resolvedCommit) continue;
      if (binding.entry && binding.entry.snapshotRoot === source.rootDir
        && binding.entry.metadata.logicalIdentity === source.logicalIdentity
        && binding.entry.metadata.snapshotDigest === source.snapshotDigest
        && binding.entry.metadata.manifestDigest === source.manifestDigest) return source.snapshotDigest;
      if (binding.closure && binding.closure.snapshotRoot === source.rootDir
        && binding.closure.logicalIdentity === source.logicalIdentity
        && binding.closure.snapshotDigest === source.snapshotDigest
        && binding.closure.manifestDigest === source.manifestDigest
        && binding.closure.validatedPlugins.has(plugin.manifest.name)) return source.snapshotDigest;
    }
    return undefined;
  }

  /** A new read window or an opaque script must never reuse previous bundle bytes. */
  invalidateBundleReads(): void {
    this.#invalidationEpoch += 1;
    this.#bundleFingerprints.clear();
    this.#staticDeclarations.clear();
    this.#manifestReads.clear();
    // Retain only the completed transport binding; its entry validator loses
    // all original byte digests and successful manifests. Later entry checks
    // re-read actual plugin bytes. Independent commit/final reads still rebind
    // the controls and the complete store.
    for (const entry of new Set(this.#validatedStoreEntries.values())) entry.invalidateEntryReads?.();
    // Detach old in-flight transport and entry readers so a completed script
    // cannot be followed by a callback reseeding the old cache.
    this.#validatedStoreEntries = new Map(this.#validatedStoreEntries);
    this.#validatingStoreEntries = new Map();
    for (const [source, binding] of this.#bindings) {
      if (binding.entry && !binding.entry.invalidateEntryReads) {
        this.#bindings.delete(source);
        if (binding.key) this.#validatedStoreEntries.delete(binding.key);
      } else {
        this.#bindings.set(source, { ...binding,
          ...(binding.closure ? { closure: { ...binding.closure, validatedPlugins: new Set() } } : {}) });
      }
    }
  }

  static async bundleFingerprint(readScope: CatalogPreparationReadScope | undefined, plugin: PluginMeta): Promise<string> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    const digest = readScope ? readScope.#validatedSnapshotDigest(plugin) : undefined;
    let result: Promise<string> | undefined;
    if (readScope && digest) {
      const key = JSON.stringify([digest, plugin.rootDir]);
      result = readScope.#bundleFingerprints.get(key);
      if (!result) {
        const pending = calculatePluginBundleFingerprint(plugin.rootDir);
        readScope.#bundleFingerprints.set(key, pending);
        void pending.catch(() => {
          if (readScope.#bundleFingerprints.get(key) === pending) readScope.#bundleFingerprints.delete(key);
        });
        result = pending;
      }
    }
    const fingerprint = await (result ?? calculatePluginBundleFingerprint(plugin.rootDir));
    signal?.throwIfAborted();
    return fingerprint;
  }

  /** Only declarations are reusable; capability and recipient partitioning stays local to each consumer. */
  static async normalizeStaticDeclarations(readScope: CatalogPreparationReadScope | undefined,
    plugin: PluginMeta, view: Omit<Parameters<typeof normalizeStaticPluginComponents>[0], 'pluginRoot' | 'manifest'>): Promise<ExpectedComponentSet> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    const options = { ...view, pluginRoot: plugin.rootDir, manifest: plugin.manifest };
    if (view.capabilities.platform !== view.platform) throw new Error('Invalid static normalization: capability platform mismatch.');
    const snapshotDigest = readScope ? readScope.#validatedSnapshotDigest(plugin) : undefined;
    let result: Promise<ExpectedComponentSet> | undefined;
    if (readScope && snapshotDigest) {
      const bundleKey = JSON.stringify([snapshotDigest, plugin.rootDir]);
      let bundle = readScope.#staticDeclarations.get(bundleKey);
      if (!bundle) {
        bundle = { files: new RawStaticPluginFileReadScope(), variants: new Map() };
        readScope.#staticDeclarations.set(bundleKey, bundle);
      }
      // Project layout/overrides/kinds independently; common physical files and
      // their parsed Skill declarations are shared across platform variants.
      const variants = bundle.variants;
      const key = JSON.stringify([view.staticResourceRoot ?? plugin.rootDir, view.platform, view.allowedOutputKinds]);
      result = variants.get(key);
      if (!result) {
        const pending = readRawStaticPluginDeclarations(options, bundle.files);
        variants.set(key, pending);
        void pending.catch(() => { if (variants.get(key) === pending) variants.delete(key); });
        result = pending;
      }
    }
    const declared = await (result ?? readRawStaticPluginDeclarations(options));
    signal?.throwIfAborted();
    const expected = await partitionRawStaticPluginDeclarations(declared, options);
    signal?.throwIfAborted();
    return expected;
  }

  static async validateEntries(readScope: CatalogPreparationReadScope | undefined, source: CatalogSourceResolution,
    pluginNames?: readonly string[]): Promise<void> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    const binding = readScope ? readScope.#bindings.get(source) : undefined;
    const matchesBinding = binding !== undefined
      && binding.sourceId === source.sourceId
      && binding.sourceIdentity === source.sourceIdentity
      && binding.requestedRef === source.requestedRef
      && binding.resolvedCommit === source.resolvedCommit;
    if (matchesBinding && binding.entry?.validateEntries
      && binding.entry.snapshotRoot === source.rootDir
      && binding.entry.metadata.logicalIdentity === source.logicalIdentity
      && binding.entry.metadata.snapshotDigest === source.snapshotDigest
      && binding.entry.metadata.manifestDigest === source.manifestDigest) {
      await binding.entry.validateEntries(pluginNames, (plugins) => {
        if (readScope && readScope.#bindings.get(source) === binding) readScope.#rememberValidatedManifests(source, plugins);
      });
    } else if (matchesBinding && binding.closure && pluginNames && pluginNames.length > 0
      && binding.closure.snapshotRoot === source.rootDir
      && binding.closure.logicalIdentity === source.logicalIdentity
      && binding.closure.snapshotDigest === source.snapshotDigest
      && binding.closure.manifestDigest === source.manifestDigest) {
      const missing = collectTransitiveClosureNames(binding.closure.entriesByName, pluginNames)
        .filter((name) => !binding.closure!.validatedPlugins.has(name));
      if (missing.length > 0) {
        const closureNames = collectTransitiveClosureNames(binding.closure.entriesByName, missing);
        const closureEntries = closureNames.map((name) => {
          const entry = binding.closure!.entriesByName.get(name);
          if (!entry) throw new Error(`Catalog plugin ${JSON.stringify(name)} does not exist.`);
          return entry;
        });
        const plugins = await validateCatalogPluginClosureComplete(source.rootDir, closureEntries, binding.closure.layoutMode);
        if (readScope && readScope.#bindings.get(source) === binding) {
          for (const name of closureNames) binding.closure.validatedPlugins.add(name);
          readScope.#rememberValidatedManifests(source, plugins);
        }
      }
    } else if (pluginNames) await validateCatalogSnapshotPluginEntriesComplete(source.rootDir, pluginNames);
    else await validateCatalogSnapshotComplete(source.rootDir);
    signal?.throwIfAborted();
  }
}

function collectTransitiveClosureNames(
  entriesByName: ReadonlyMap<string, CatalogManifestV7Entry>,
  roots: readonly string[],
): string[] {
  const visited = new Set<string>();
  const ordered: string[] = [];
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    visited.add(name);
    const entry = entriesByName.get(name);
    if (entry) {
      for (const dependency of entry.dependencies) visit(dependency);
    }
    ordered.push(name);
  };
  for (const name of roots) visit(name);
  return ordered;
}

/**
 * 写间实时闭包复检（策略 B：不遍历无关插件，同时保留完整 control/ref 绑定）：
 * 1. 重读 catalog-sources.json、catalog-state.json、Store metadata.json、.aw-generated.json、catalog-manifest.json 摘要与能力兼容；
 * 2. 严格比对 catalogOperationBindingsMatch(original, current)，漂移即返回交由调用方判 stale；
 * 3. 对 closurePluginNames 及其传递依赖闭包执行 validateCatalogPluginClosureComplete(..., layoutMode)；
 * 4. 将已验闭包写入新 closureReadScope.#bindings，防止下游静默退化为整库扫描。
 */
export async function recheckCatalogClosureForCommit(options: {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  sourceId: string;
  original: CatalogOperationContext;
  closurePluginNames: readonly string[];
}): Promise<{ current: CatalogOperationContext | undefined; readScope: CatalogPreparationReadScope }> {
  const env = options.env ?? process.env;
  options.signal?.throwIfAborted();
  const readScope = new CatalogPreparationReadScope({ env, signal: options.signal });
  const preparedSource = options.original.generationSet.sources.find((source) => source.sourceId === options.sourceId);
  if (!preparedSource) {
    const current = await readScope.resolve({ sourceIds: [options.sourceId] }, true);
    return { current, readScope };
  }
  const control = await readCatalogGenerationControlSnapshot({ env });
  options.signal?.throwIfAborted();
  const sources = await resolveCatalogManifestSourcesForCommit({
    sourceIds: [options.sourceId],
    env,
    preparedSource,
  });
  options.signal?.throwIfAborted();
  if (!sources || sources.length === 0) {
    return { current: undefined, readScope };
  }
  const primarySourceId = control.configSnapshot.config.sources.find((source) => source.primary)?.id ?? options.sourceId;
  const generationSet: CatalogGenerationSet = {
    configDigest: control.configSnapshot.digest,
    primarySourceId,
    sources,
    generationSetDigest: calculateCatalogGenerationSetDigest(control.configSnapshot.digest, primarySourceId, sources),
  };
  const current = await createContext({ generationSet, control, signal: options.signal });
  if (!catalogOperationBindingsMatch(options.original, current)) {
    return { current, readScope };
  }
  const generation = sources.find((source) => source.sourceId === options.sourceId);
  const resolution = current.catalog.sources.find((source) => source.sourceId === options.sourceId)?.resolution;
  if (!generation || !resolution) {
    return { current: undefined, readScope };
  }
  const entriesByName = new Map(generation.manifest.entries.map((entry) => [entry.name, entry]));
  const closureNames = collectTransitiveClosureNames(entriesByName, options.closurePluginNames);
  const closureEntries = closureNames.flatMap((name) => {
    const entry = entriesByName.get(name);
    return entry ? [entry] : [];
  });
  const layoutMode = resolveCatalogBundleLayoutMode(generation.manifest);
  await readScope.validateClosure(resolution, {
    snapshotRoot: resolution.rootDir,
    logicalIdentity: resolution.logicalIdentity,
    snapshotDigest: resolution.snapshotDigest,
    manifestDigest: resolution.manifestDigest,
    layoutMode,
    validatedPlugins: new Set(),
    entriesByName,
  }, closureEntries).catch((cause: unknown) => {
    options.signal?.throwIfAborted();
    throw new CatalogGenerationError({
      code: 'catalogGenerationMetadataInvalid',
      sourceId: generation.sourceId,
      message: 'Catalog store snapshot is damaged. Remove the damaged store entry and run aw source sync.',
      cause,
    });
  });
  return { current, readScope };
}

/** Full Active binding, not just the logical generation set digest (which omits ref/commit). */
export function catalogOperationBinding(context: CatalogOperationContext | undefined): string | undefined {
  if (!context || context.catalog.sources.filter((source) => source.resolution).length !== context.generationSet.sources.length) return;
  const keys: string[] = [];
  for (const generation of context.generationSet.sources) {
    const source = context.catalog.sources.find((entry) => entry.sourceId === generation.sourceId)?.resolution;
    if (!source || source.sourceId !== generation.sourceId
      || source.rootDir !== generation.snapshotPath || source.sourceIdentity !== generation.sourceIdentity
      || source.logicalIdentity !== generation.logicalIdentity || source.resolvedCommit !== generation.resolvedCommit
      || source.manifestDigest !== generation.manifestDigest || source.snapshotDigest !== generation.snapshotDigest) return;
    keys.push(createCatalogPreparationStoreKey({ ...generation, requestedRef: source.requestedRef }));
  }
  return JSON.stringify([context.generationSetDigest, keys]);
}

export function catalogOperationBindingsMatch(reviewed: CatalogOperationContext | undefined,
  current: CatalogOperationContext | undefined): boolean {
  if (!reviewed && !current) return true;
  const binding = catalogOperationBinding(reviewed);
  return binding !== undefined && binding === catalogOperationBinding(current);
}

export function selectCatalogOperationContext(
  context: CatalogOperationContext,
  sourceIds: CatalogSourceId[],
): CatalogOperationContext {
  const requested = new Set(sourceIds);
  const missing = sourceIds.find((sourceId) =>
    !context.generationSet.sources.some((source) => source.sourceId === sourceId));
  if (missing) throw new CatalogGenerationError({
    code: 'catalogGenerationUnavailable',
    sourceId: missing,
    message: `Catalog source "${missing}" was unavailable when this operation context was bound. Run aw source sync ${missing}, then retry.`,
  });
  const sources = context.generationSet.sources.filter((source) => requested.has(source.sourceId));
  const generationSetDigest = calculateCatalogGenerationSetDigest(
    context.generationSet.configDigest,
    context.generationSet.primarySourceId,
    sources,
  );
  return {
    generationSet: { ...context.generationSet, sources, generationSetDigest },
    generationSetDigest,
    catalog: {
      ...context.catalog,
      sources: context.catalog.sources.filter((source) => requested.has(source.sourceId)),
      compositeDigest: generationSetDigest,
    },
  };
}

function selectedSourceIds(
  snapshot: CatalogSourcesConfigSnapshot,
  sourceIds?: CatalogSourceId[],
): CatalogSourceId[] {
  if (!sourceIds) return snapshot.config.sources.map((source) => source.id);
  const configured = new Set(snapshot.config.sources.map((source) => source.id));
  const unknown = sourceIds.find((sourceId) => !configured.has(sourceId));
  if (unknown) throw new CatalogGenerationError({
    code: 'catalogGenerationSourceMissing',
    sourceId: unknown,
    message: `Catalog source "${unknown}" is not configured.`,
  });
  const requested = new Set(sourceIds);
  return snapshot.config.sources.filter((source) => requested.has(source.id)).map((source) => source.id);
}

async function createContext(options: {
  generationSet: CatalogGenerationSet;
  control: CatalogGenerationControlSnapshot;
  signal?: AbortSignal;
}): Promise<CatalogOperationContext> {
  const configured = new Map(options.control.configSnapshot.config.sources.map((source) => [source.id, source]));
  const sources = options.generationSet.sources.map((generation) => {
    options.signal?.throwIfAborted();
    const source = configured.get(generation.sourceId);
    const active = options.control.generationState.sources[generation.sourceId]?.active;
    if (!source || !active
      || active.snapshotDigest !== generation.snapshotDigest
      || active.sourceIdentity !== generation.sourceIdentity) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationIdentityMismatch',
        sourceId: generation.sourceId,
        message: `Active Catalog snapshot for source "${generation.sourceId}" changed while the operation context was being resolved. Retry the operation.`,
      });
    }
    const resolution: CatalogSourceResolution = {
      sourceId: generation.sourceId,
      sourceIdentity: generation.sourceIdentity,
      logicalIdentity: generation.logicalIdentity,
      requestedRef: active.requestedRef,
      resolvedCommit: generation.resolvedCommit,
      rootDir: generation.snapshotPath,
      manifest: generation.manifest,
      manifestDigest: generation.manifestDigest,
      snapshotDigest: generation.snapshotDigest,
      transport: source.type,
      async cleanup() {},
    };
    return { sourceId: generation.sourceId, resolution };
  });
  return {
    generationSet: options.generationSet,
    generationSetDigest: options.generationSet.generationSetDigest,
    catalog: {
      sources,
      primarySourceId: options.generationSet.primarySourceId,
      configDigest: options.generationSet.configDigest,
      compositeDigest: options.generationSet.generationSetDigest,
    },
  };
}

export async function resolveCatalogOperationContext(
  options: ResolveCatalogOperationContextOptions = {},
  readScope?: CatalogPreparationReadScope,
): Promise<CatalogOperationContext> {
  if (readScope) return readScope.resolve(options, true);
  const env = options.env ?? process.env;
  options.signal?.throwIfAborted();
  const control = await readCatalogGenerationControlSnapshot({
    env,
    configSnapshot: options.configSnapshot,
  });
  const generationSet = await resolveCatalogGenerationSet({
    sourceIds: selectedSourceIds(control.configSnapshot, options.sourceIds),
    env,
    controlSnapshot: control,
    validatedStoreEntries: options.validatedStoreEntries,
    validatingStoreEntries: options.validatingStoreEntries,
    debugLogger: options.debugLogger,
    reuseTransport: options.reuseTransport,
  });
  return createContext({ generationSet, control, signal: options.signal });
}

export async function resolvePartialCatalogOperationContext(
  options: ResolveCatalogOperationContextOptions = {},
  readScope?: CatalogPreparationReadScope,
): Promise<CatalogOperationContext> {
  if (readScope) return readScope.resolve(options);
  const env = options.env ?? process.env;
  const control = await readCatalogGenerationControlSnapshot({
    env,
    configSnapshot: options.configSnapshot,
  });
  const sourceIds = selectedSourceIds(control.configSnapshot, options.sourceIds);
  const results = await Promise.all(sourceIds.map(async (sourceId) => {
    try {
      const generationSet = await resolveCatalogGenerationSet({
        sourceIds: [sourceId],
        env,
        controlSnapshot: control,
        validatedStoreEntries: options.validatedStoreEntries,
        validatingStoreEntries: options.validatingStoreEntries,
        debugLogger: options.debugLogger,
        reuseTransport: options.reuseTransport,
      });
      return { sourceId, context: await createContext({ generationSet, control, signal: options.signal }) };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return { sourceId, error: error as Error };
    }
  }));
  const sources = results.flatMap((result) => result.context?.generationSet.sources ?? [])
    .sort((left, right) => left.sourceId.localeCompare(right.sourceId));
  const primarySourceId = control.configSnapshot.config.sources.find((source) => source.primary)!.id;
  const generationSetDigest = calculateCatalogGenerationSetDigest(
    control.configSnapshot.digest,
    primarySourceId,
    sources,
  );
  return {
    generationSet: {
      generationSetDigest,
      configDigest: control.configSnapshot.digest,
      primarySourceId,
      sources,
    },
    generationSetDigest,
    catalog: {
      sources: results.map((result) => result.context
        ? result.context.catalog.sources[0]!
        : { sourceId: result.sourceId, error: result.error! }),
      primarySourceId,
      configDigest: control.configSnapshot.digest,
      compositeDigest: generationSetDigest,
    },
  };
}
