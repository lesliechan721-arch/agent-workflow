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
} from '../types.js';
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

export interface CatalogOperationContext {
  generationSet: CatalogGenerationSet;
  generationSetDigest: string;
  catalog: MultiSourceCatalogResolution;
}

export interface ResolveCatalogOperationContextOptions {
  sourceIds?: CatalogSourceId[];
  configSnapshot?: CatalogSourcesConfigSnapshot;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  validatingStoreEntries?: Map<string, Promise<CatalogStoreEntry>>;
  reuseTransport?: boolean;
}

type PreparationCatalogOptions = Pick<ResolveCatalogOperationContextOptions, 'sourceIds' | 'configSnapshot'>;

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
  readonly #validatedStoreEntries = new Map<string, CatalogStoreEntry>();
  readonly #validatingStoreEntries = new Map<string, Promise<CatalogStoreEntry>>();
  readonly #bindings = new WeakMap<CatalogSourceResolution,
    Pick<CatalogSourceResolution, 'sourceId' | 'sourceIdentity' | 'requestedRef' | 'resolvedCommit'> & {
      key?: string;
      entry?: CatalogStoreEntry;
      closure?: ValidatedClosureBinding;
    }>();

  constructor(options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }) {
    this.#options = { env: options.env, signal: options.signal };
  }

  async resolve(input: PreparationCatalogOptions, requireAll = false): Promise<CatalogOperationContext> {
    this.#options.signal?.throwIfAborted();
    const resolve = requireAll ? resolveCatalogOperationContext : resolvePartialCatalogOperationContext;
    const context = await resolve({
      ...input, ...this.#options,
      validatedStoreEntries: this.#validatedStoreEntries,
      validatingStoreEntries: this.#validatingStoreEntries,
      reuseTransport: true,
    });
    for (const generation of context.generationSet.sources) {
      const resolution = context.catalog.sources.find((source) => source.sourceId === generation.sourceId)?.resolution;
      if (!resolution) continue;
      const { sourceId, sourceIdentity, requestedRef, resolvedCommit } = resolution;
      const key = createCatalogPreparationStoreKey({ ...generation, requestedRef });
      const entry = this.#validatedStoreEntries.get(key);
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
    const { validateEntries: _validateEntries, ...sessionEntry } = entry;
    return { active, sessionEntry, reused: entry === previous?.entry };
  }

  registerValidatedClosure(source: CatalogSourceResolution, closure: ValidatedClosureBinding): void {
    const { sourceId, sourceIdentity, requestedRef, resolvedCommit } = source;
    this.#bindings.set(source, { sourceId, sourceIdentity, requestedRef, resolvedCommit, closure });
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
      await binding.entry.validateEntries(pluginNames);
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
        await validateCatalogPluginClosureComplete(source.rootDir, closureEntries, binding.closure.layoutMode);
        for (const name of closureNames) binding.closure.validatedPlugins.add(name);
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
  if (closureEntries.length > 0) {
    await validateCatalogPluginClosureComplete(generation.snapshotPath, closureEntries, layoutMode).catch((cause: unknown) => {
      throw new CatalogGenerationError({
        code: 'catalogGenerationMetadataInvalid',
        sourceId: generation.sourceId,
        message: 'Catalog store snapshot is damaged. Remove the damaged store entry and run aw source sync.',
        cause,
      });
    });
  }
  options.signal?.throwIfAborted();
  readScope.registerValidatedClosure(resolution, {
    snapshotRoot: resolution.rootDir,
    logicalIdentity: resolution.logicalIdentity,
    snapshotDigest: resolution.snapshotDigest,
    manifestDigest: resolution.manifestDigest,
    layoutMode,
    validatedPlugins: new Set(closureEntries.map((entry) => entry.name)),
    entriesByName,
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
