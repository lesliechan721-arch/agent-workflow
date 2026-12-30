import { awHomeMutationEpoch, isActiveAwHomeMutationToken, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';
import { readRawStaticPluginDeclarations, partitionRawStaticPluginDeclarations, RawStaticPluginFileReadScope, type ExpectedComponentSet, type FragmentScriptEntry, type normalizeStaticPluginComponents } from '@lesliechan721/aw-plugin-core/manifest';
import {
  resolveCatalogBundleLayoutMode,
  validateCatalogPluginBundleComplete,
  validateCatalogPluginClosureComplete,
  type CatalogBundleLayoutMode,
  type CatalogManifestV7Entry,
} from '@lesliechan721/aw-plugin-core';
import type {
  CatalogGenerationSet,
  CatalogManifestV7,
  CatalogSourceId,
  CatalogSourceResolution,
  PluginMeta,
} from '../types.js';
import { computeFragmentScriptClosureDigest } from './fragment-script-digest.js';
import { calculatePluginBundleFingerprint } from './bundle-integrity.js';
import { calculateCatalogEntryManifestDigest } from './catalog-digests.js';
import { ensurePluginName, readPluginManifest, resolvePluginKind, validatePluginManifest } from './manifest.js';
import { CatalogGenerationError } from './catalog-generation-error.js';
import {
  calculateCatalogGenerationSetDigest,
  createCatalogPreparationStoreKey,
  resolveActiveCatalogGeneration,
  resolveCatalogGenerationSet,
  resolveCatalogManifestSources,
  resolveCatalogManifestSourcesForCommit,
  type VerifiedCatalogStoreManifest,
} from './catalog-generation-resolver.js';
import {
  readCatalogGenerationControlSnapshot,
  type CatalogGenerationControlSnapshot,
} from './catalog-generation-control-snapshot.js';
import { resolveCatalogStoreLocation, type CatalogStoreEntry } from './catalog-generation-store.js';
import { validateCatalogSnapshotComplete, validateCatalogSnapshotPluginEntriesComplete } from './catalog-snapshot.js';
import { readCatalogSourcesConfigSnapshot, type CatalogSourcesConfigSnapshot } from './catalog-sources.js';
import { canonicalizePathThroughExistingAncestor, resolveAwHome } from './state-paths.js';
import type { MultiSourceCatalogResolution } from './multi-source-catalog.js';
import type { DebugLogger } from '../output/model.js';
import { measureCatalogPerformanceStage } from './catalog-performance.js';

export interface CatalogOperationContext {
  generationSet: CatalogGenerationSet;
  generationSetDigest: string;
  catalog: MultiSourceCatalogResolution;
}

/**
 * Manifest-level verified Active Catalog source for configuration reads,
 * non-`--apply` configuration writes, and suggestion consumer reads.
 * Deliberately incompatible with `CatalogSourceResolution` and
 * `CatalogOperationContext` so lifecycle/recovery paths cannot consume it.
 */
export interface CatalogManifestOnlySource {
  readonly kind: 'manifest-only';
  readonly sourceId: CatalogSourceId;
  readonly sourceIdentity: string;
  readonly sourceConfigFingerprint: string;
  readonly logicalIdentity: string;
  readonly requestedRef?: string;
  readonly resolvedCommit?: string;
  readonly catalogVersion: string;
  readonly rootDir: string;
  readonly manifest: CatalogManifestV7;
  readonly manifestDigest: string;
  readonly snapshotDigest: string;
  readonly primarySourceId: CatalogSourceId;
  readonly configDigest: string;
}

export interface CatalogManifestOnlyCatalog {
  readonly sources: ReadonlyArray<{
    readonly sourceId: CatalogSourceId;
    readonly resolution?: CatalogManifestOnlySource;
    readonly error?: Error;
  }>;
  readonly primarySourceId: CatalogSourceId;
  readonly configDigest: string;
}

export type ConfigCatalogSource = CatalogSourceResolution | CatalogManifestOnlySource;

export function isCatalogManifestOnlySource(source: ConfigCatalogSource): source is CatalogManifestOnlySource {
  return 'kind' in source && source.kind === 'manifest-only';
}

interface ManifestOnlyBinding {
  readonly key: string;
  readonly sourceId: CatalogSourceId;
  readonly sourceIdentity: string;
  readonly sourceConfigFingerprint: string;
  readonly logicalIdentity: string;
  readonly requestedRef?: string;
  readonly resolvedCommit?: string;
  readonly rootDir: string;
  readonly manifestDigest: string;
  readonly snapshotDigest: string;
  readonly entryNames: ReadonlySet<string>;
}

async function assertRegularConfigDirectory(value: string, label: string): Promise<void> {
  const stats = await fs.lstat(value);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory.`);
  }
}

async function assertRegularConfigFile(value: string, label: string): Promise<void> {
  const stats = await fs.lstat(value);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file.`);
  }
}

function attachConfigSourceIdentity(plugin: PluginMeta, source: ConfigCatalogSource): PluginMeta {
  return {
    ...plugin,
    sourceId: source.sourceId,
    sourceIdentity: source.sourceIdentity,
    catalogLogicalIdentity: source.logicalIdentity,
    pluginId: `${source.sourceId}/${plugin.manifest.name}`,
  };
}

function assertNoDuplicateJsonKeys(text: string, pluginName: string): void {
  let index = 0;
  const skipWhitespace = (): void => {
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };
  const readString = (): string => {
    const start = index;
    index += 1; // opening quote
    while (index < text.length) {
      const ch = text.charCodeAt(index);
      if (ch === 0x5c) {
        index += 2;
      } else if (ch === 0x22) {
        index += 1;
        return JSON.parse(text.slice(start, index)) as string;
      } else {
        index += 1;
      }
    }
    throw new Error(`Plugin "${pluginName}" manifest contains an unterminated JSON string.`);
  };
  const visitValue = (): void => {
    skipWhitespace();
    const ch = text[index];
    if (ch === '{') {
      index += 1;
      const seen = new Set<string>();
      skipWhitespace();
      if (text[index] === '}') {
        index += 1;
        return;
      }
      while (index < text.length) {
        skipWhitespace();
        const key = readString();
        if (seen.has(key)) {
          throw new Error(`Plugin "${pluginName}" manifest contains duplicate JSON key "${key}".`);
        }
        seen.add(key);
        skipWhitespace();
        index += 1; // ':'
        visitValue();
        skipWhitespace();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        index += 1; // '}'
        return;
      }
      return;
    }
    if (ch === '[') {
      index += 1;
      skipWhitespace();
      if (text[index] === ']') {
        index += 1;
        return;
      }
      while (index < text.length) {
        visitValue();
        skipWhitespace();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        index += 1; // ']'
        return;
      }
      return;
    }
    if (ch === '"') {
      readString();
      return;
    }
    while (index < text.length && !/[\s,\]}]/u.test(text[index]!)) {
      index += 1;
    }
  };
  visitValue();
}

async function readVerifiedBundleManifestOnly(
  source: ConfigCatalogSource,
  pluginName: string,
): Promise<{ plugin: PluginMeta; rawFileDigest: string }> {
  const entry = source.manifest.entries.find((item) => item.name === pluginName);
  if (!entry) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationMetadataInvalid',
      sourceId: source.sourceId,
      message: `Plugin "${pluginName}" is absent from Active Catalog source "${source.sourceId}" manifest. Run aw source sync ${source.sourceId}.`,
    });
  }
  try {
    const name = ensurePluginName(entry.name, 'Catalog plugin name');
    const snapshotRoot = path.resolve(source.rootDir);
    await assertRegularConfigDirectory(snapshotRoot, 'Catalog snapshot');
    const pluginsRoot = path.resolve(snapshotRoot, 'plugins');
    if (path.dirname(pluginsRoot) !== snapshotRoot) {
      throw new Error('Catalog plugins root escapes snapshot root.');
    }
    await assertRegularConfigDirectory(pluginsRoot, 'Catalog plugins root');
    const pluginRoot = path.resolve(pluginsRoot, name);
    if (path.dirname(pluginRoot) !== pluginsRoot) {
      throw new Error(`Plugin "${name}" path escapes Catalog plugins root.`);
    }
    await assertRegularConfigDirectory(pluginRoot, `Plugin "${name}" bundle`);
    const manifestDir = path.resolve(pluginRoot, '.agents-plugin');
    if (path.dirname(manifestDir) !== pluginRoot) {
      throw new Error(`Plugin "${name}" manifest directory escapes bundle root.`);
    }
    await assertRegularConfigDirectory(manifestDir, `Plugin "${name}" manifest directory`);
    const manifestPath = path.resolve(manifestDir, 'plugin.json');
    if (path.dirname(manifestPath) !== manifestDir) {
      throw new Error(`Plugin "${name}" manifest path escapes manifest directory.`);
    }
    await assertRegularConfigFile(manifestPath, `Plugin "${name}" manifest`);
    const rawBytes = await fs.readFile(manifestPath);
    if (rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
      throw new Error(`Plugin "${name}" manifest must not include a UTF-8 BOM.`);
    }
    const rawFileDigest = `sha256:${crypto.createHash('sha256').update(rawBytes).digest('hex')}`;
    const rawText = rawBytes.toString('utf8');
    const rawManifest = JSON.parse(rawText) as unknown;
    assertNoDuplicateJsonKeys(rawText, name);
    if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
      throw new Error(`Plugin "${name}" manifest must be a JSON object.`);
    }
    const actualDigest = calculateCatalogEntryManifestDigest(rawManifest as PluginMeta['manifest']);
    if (actualDigest !== entry.manifestDigest) {
      throw new Error(`Plugin "${name}" manifest digest does not match its Catalog entry.`);
    }
    const manifest = validatePluginManifest(pluginRoot, rawManifest, { mode: 'bundle' });
    if (manifest.name !== entry.name
      || manifest.version !== entry.version
      || resolvePluginKind(manifest) !== resolvePluginKind(entry)) {
      throw new Error(`Plugin "${name}" manifest identity does not match its Catalog entry.`);
    }
    return {
      plugin: attachConfigSourceIdentity({ rootDir: pluginRoot, manifestPath, manifest }, source),
      rawFileDigest,
    };
  } catch (error) {
    if (error instanceof CatalogGenerationError) throw error;
    throw new CatalogGenerationError({
      code: 'catalogGenerationMetadataInvalid',
      sourceId: source.sourceId,
      message: `Plugin "${pluginName}" manifest in Catalog source "${source.sourceId}" is damaged. Remove the damaged store entry and run aw source sync ${source.sourceId}.`,
      cause: error,
    });
  }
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

type PreparationCatalogOptions = Pick<ResolveCatalogOperationContextOptions, 'sourceIds' | 'configSnapshot' | 'debugLogger' | 'env' | 'signal'>
  & { base?: CatalogOperationContext; baseMode?: 'pinned' | 'current' };

function tryResolveAwHome(env: NodeJS.ProcessEnv | undefined): string | undefined {
  try {
    return resolveAwHome(env);
  } catch {
    return undefined;
  }
}

function normalizeAwHomeForComparison(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function combineSignals(first: AbortSignal | undefined, second: AbortSignal | undefined): AbortSignal | undefined {
  if (!first) return second;
  if (!second || first === second) return first;
  return AbortSignal.any([first, second]);
}

interface ValidatedClosureBinding {
  snapshotRoot: string;
  logicalIdentity: string;
  snapshotDigest: string;
  manifestDigest: string;
  layoutMode: CatalogBundleLayoutMode;
  validatedPlugins: Set<string>;
  entriesByName: Map<string, CatalogManifestV7Entry>;
  debugLogger?: DebugLogger;
}

/** Bound Active evidence may be used by consumers of a single read-only preparation. */
export class CatalogPreparationReadScope {
  readonly #options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal };
  readonly #awHome?: string;
  readonly #lease?: { token: AwHomeMutationToken; epoch: number };
  #invalidationEpoch = 0;
  #validatedStoreEntries = new Map<string, CatalogStoreEntry>();
  #validatingStoreEntries = new Map<string, Promise<CatalogStoreEntry>>();
  readonly #invalidatedStoreEntries = new WeakSet<CatalogStoreEntry>();
  #manifestOnlyEntries = new Map<string, VerifiedCatalogStoreManifest>();
  #validatingManifestOnlyEntries = new Map<string, Promise<VerifiedCatalogStoreManifest>>();
  readonly #manifestOnlyBindings = new Map<CatalogManifestOnlySource, ManifestOnlyBinding>();
  readonly #manifestReads = new Map<string, Promise<PluginMeta>>();
  #verifiedConfigManifests = new Map<string, Promise<PluginMeta>>();
  #verifiedConfigManifestFileDigests = new Map<string, { manifestPath: string; digest: string }>();
  #verifiedScriptBundles = new Map<string, Promise<PluginMeta>>();
  #verifiedPortableGenerationClosures = new Set<string>();
  readonly #staticDeclarations = new Map<string, { files: RawStaticPluginFileReadScope; variants: Map<string, Promise<ExpectedComponentSet>> }>();
  readonly #bundleDigests = new Map<string, Promise<string>>();
  #snapshotBindingSources = new Map<string, Promise<unknown>>();
  // Keep source object identity as the binding authority, but allow lookup by
  // exact plugin path within this short-lived read scope.
  readonly #bindings = new Map<CatalogSourceResolution,
    Pick<CatalogSourceResolution, 'sourceId' | 'sourceIdentity' | 'requestedRef' | 'resolvedCommit'> & {
      key?: string;
      entry?: CatalogStoreEntry;
      closure?: ValidatedClosureBinding;
    }>();

  constructor(options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; mutationToken?: AwHomeMutationToken }) {
    const envSnapshot: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
    this.#options = { env: envSnapshot, signal: options.signal };
    this.#awHome = tryResolveAwHome(envSnapshot);
    if (options.mutationToken) this.#lease = { token: options.mutationToken, epoch: awHomeMutationEpoch(options.mutationToken) };
  }

  async #assertMatchingEnv(env: NodeJS.ProcessEnv | undefined): Promise<void> {
    if (env === undefined) return;
    const bound = this.#awHome ?? resolveAwHome(this.#options.env);
    const requested = resolveAwHome(env);
    if (normalizeAwHomeForComparison(bound) === normalizeAwHomeForComparison(requested)) return;
    const [boundCanonical, requestedCanonical] = await Promise.all([
      canonicalizePathThroughExistingAncestor(bound),
      canonicalizePathThroughExistingAncestor(requested),
    ]);
    if (normalizeAwHomeForComparison(boundCanonical) !== normalizeAwHomeForComparison(requestedCanonical)) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationIdentityMismatch',
        message: 'CatalogPreparationReadScope cannot be reused across different AW_HOME environments.',
      });
    }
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
    const signal = combineSignals(this.#options.signal, input.signal);
    signal?.throwIfAborted();
    await this.#assertMatchingEnv(input.env);
    signal?.throwIfAborted();
    const resolve = requireAll ? resolveCatalogOperationContext : resolvePartialCatalogOperationContext;
    const windowEntries = this.#validatedStoreEntries;
    const context = await resolve({
      ...input, ...this.#options,
      ...(signal ? { signal } : {}),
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
      if (entry) {
        this.#bindings.set(resolution, { sourceId, sourceIdentity, requestedRef, resolvedCommit, key, entry });
      }
    }
    return context;
  }

  /** Tier 2 manifest-level Active resolution without scanning plugin payloads. */
  async resolveManifestOnly(input: {
    sourceIds?: CatalogSourceId[];
    configSnapshot?: CatalogSourcesConfigSnapshot;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  } = {}): Promise<CatalogManifestOnlyCatalog> {
    const signal = combineSignals(this.#options.signal, input.signal);
    signal?.throwIfAborted();
    await this.#assertMatchingEnv(input.env);
    signal?.throwIfAborted();
    const env = this.#options.env!;
    const epoch = this.#invalidationEpoch;
    const verifiedManifestEntries = this.#manifestOnlyEntries;
    const verifyingManifestEntries = this.#validatingManifestOnlyEntries;
    const control = await readCatalogGenerationControlSnapshot({
      env,
      configSnapshot: input.configSnapshot,
    });
    signal?.throwIfAborted();
    const stillValid = epoch === this.#invalidationEpoch;
    const activeTransportEntries = new Map<string, CatalogStoreEntry>();
    if (stillValid) {
      for (const [key, entry] of this.#validatedStoreEntries) {
        if (!this.#invalidatedStoreEntries.has(entry)) {
          activeTransportEntries.set(key, entry);
        }
      }
    }
    const sourceIds = selectedSourceIds(control.configSnapshot, input.sourceIds);
    let resolved = await resolveCatalogManifestSources({
      sourceIds,
      env,
      signal,
      controlSnapshot: control,
      validatedStoreEntries: activeTransportEntries,
      verifiedManifestEntries: stillValid ? verifiedManifestEntries : new Map(),
      verifyingManifestEntries: stillValid ? verifyingManifestEntries : new Map(),
      reuseWindow: stillValid,
    });
    if (stillValid && epoch !== this.#invalidationEpoch) {
      // Invalidation happened while this resolve was in flight (e.g. a pre-warmed
      // source resolved from cache while another source awaited disk I/O). Re-read
      // every requested source fresh from disk without populating the new epoch.
      const freshControl = await readCatalogGenerationControlSnapshot({
        env,
        configSnapshot: input.configSnapshot,
      });
      signal?.throwIfAborted();
      resolved = await resolveCatalogManifestSources({
        sourceIds: selectedSourceIds(freshControl.configSnapshot, input.sourceIds),
        env,
        signal,
        controlSnapshot: freshControl,
        validatedStoreEntries: new Map(),
        verifiedManifestEntries: new Map(),
        verifyingManifestEntries: new Map(),
        reuseWindow: false,
      });
    }
    const configDigest = resolved.control.configSnapshot.digest;
    const sources = resolved.sources.map((item) => {
      if (!item.generation) {
        return { sourceId: item.sourceId, error: item.error };
      }
      const { generation } = item;
      const requestedRef = generation.active.requestedRef;
      const resolution: CatalogManifestOnlySource = {
        kind: 'manifest-only',
        sourceId: generation.sourceId,
        sourceIdentity: generation.sourceIdentity,
        sourceConfigFingerprint: generation.sourceConfigFingerprint,
        logicalIdentity: generation.logicalIdentity,
        ...(requestedRef !== undefined ? { requestedRef } : {}),
        ...(generation.resolvedCommit !== undefined ? { resolvedCommit: generation.resolvedCommit } : {}),
        catalogVersion: generation.catalogVersion,
        rootDir: generation.snapshotPath,
        manifest: structuredClone(generation.manifest),
        manifestDigest: generation.manifestDigest,
        snapshotDigest: generation.snapshotDigest,
        primarySourceId: resolved.primarySourceId,
        configDigest,
      };
      if (epoch === this.#invalidationEpoch) {
        const key = createCatalogPreparationStoreKey({ ...generation, requestedRef });
        this.#manifestOnlyBindings.set(resolution, {
          key,
          sourceId: resolution.sourceId,
          sourceIdentity: resolution.sourceIdentity,
          sourceConfigFingerprint: resolution.sourceConfigFingerprint,
          logicalIdentity: resolution.logicalIdentity,
          requestedRef: resolution.requestedRef,
          resolvedCommit: resolution.resolvedCommit,
          rootDir: resolution.rootDir,
          manifestDigest: resolution.manifestDigest,
          snapshotDigest: resolution.snapshotDigest,
          entryNames: new Set(resolution.manifest.entries.map((entry) => entry.name)),
        });
      }
      return { sourceId: item.sourceId, resolution };
    });
    return {
      sources,
      primarySourceId: resolved.primarySourceId,
      configDigest,
    };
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
    entries: readonly CatalogManifestV7Entry[], debugLogger?: DebugLogger): Promise<void> {
    const windowEntries = this.#validatedStoreEntries;
    const plugins = entries.length
      ? await measureCatalogPerformanceStage(debugLogger, 'catalog.closure.scan',
        () => validateCatalogPluginClosureComplete(source.rootDir, entries, closure.layoutMode))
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

  #configManifestReadKey(source: ConfigCatalogSource, name: string): string | undefined {
    if (isCatalogManifestOnlySource(source)) {
      const binding = this.#manifestOnlyBindings.get(source);
      if (!binding || binding.sourceId !== source.sourceId || binding.sourceIdentity !== source.sourceIdentity
        || binding.sourceConfigFingerprint !== source.sourceConfigFingerprint
        || binding.logicalIdentity !== source.logicalIdentity
        || binding.requestedRef !== source.requestedRef || binding.resolvedCommit !== source.resolvedCommit
        || binding.rootDir !== source.rootDir || binding.manifestDigest !== source.manifestDigest
        || binding.snapshotDigest !== source.snapshotDigest || !binding.entryNames.has(name)) {
        return undefined;
      }
      return JSON.stringify([binding.key, name]);
    }
    return this.#manifestReadKey(source, name);
  }

  #rememberValidatedManifests(source: CatalogSourceResolution, plugins: readonly PluginMeta[]): void {
    for (const plugin of plugins) {
      const key = this.#manifestReadKey(source, plugin.manifest.name);
      if (key && plugin.rootDir === path.join(source.rootDir, 'plugins', plugin.manifest.name)) {
        const resolved = Promise.resolve(plugin);
        this.#manifestReads.set(key, resolved);
        this.#verifiedConfigManifests.set(key, Promise.resolve(attachConfigSourceIdentity(plugin, source)));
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

  /**
   * Read and verify a single plugin's bundle `plugin.json` for config paths
   * (regular non-symlink path segments + `entry.manifestDigest` + bundle schema).
   * Cached only inside this bound read window; callers always get a fresh clone.
   */
  static async readConfigPluginManifest(
    readScope: CatalogPreparationReadScope | undefined,
    source: ConfigCatalogSource,
    pluginName: string,
  ): Promise<PluginMeta> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    const key = readScope ? readScope.#configManifestReadKey(source, pluginName) : undefined;
    if (!readScope || !key) {
      const { plugin } = await readVerifiedBundleManifestOnly(source, pluginName);
      signal?.throwIfAborted();
      return structuredClone(plugin);
    }
    const cache = readScope.#verifiedConfigManifests;
    const digestCache = readScope.#verifiedConfigManifestFileDigests;
    let pending = cache.get(key);
    if (!pending && !isCatalogManifestOnlySource(source)) {
      const fullManifest = readScope.#manifestReads.get(key);
      if (fullManifest) {
        pending = fullManifest.then((plugin) => attachConfigSourceIdentity(plugin, source));
        cache.set(key, pending);
        void pending.catch(() => {
          if (cache.get(key) === pending) cache.delete(key);
        });
      }
    }
    if (!pending) {
      pending = readVerifiedBundleManifestOnly(source, pluginName).then(({ plugin, rawFileDigest }) => {
        if (readScope.#verifiedConfigManifestFileDigests === digestCache) {
          digestCache.set(key, { manifestPath: plugin.manifestPath, digest: rawFileDigest });
        }
        return plugin;
      });
      cache.set(key, pending);
      void pending.catch(() => {
        if (cache.get(key) === pending) cache.delete(key);
      });
    }
    const plugin = await pending;
    signal?.throwIfAborted();
    return structuredClone(plugin);
  }

  /** Return raw-bytes SHA-256 of an already-verified `plugin.json` in this bound window without re-reading disk. */
  cachedConfigManifestFileDigest(
    source: ConfigCatalogSource | undefined,
    pluginName: string,
    manifestPath: string,
  ): string | undefined {
    if (!source) return undefined;
    const key = this.#configManifestReadKey(source, pluginName);
    if (!key) return undefined;
    const cached = this.#verifiedConfigManifestFileDigests.get(key);
    return cached && cached.manifestPath === manifestPath ? cached.digest : undefined;
  }

  /** Return raw-bytes SHA-256 of an already-verified `plugin.json` in this bound window without re-reading disk. */
  static getCachedConfigManifestFileDigest(
    readScope: CatalogPreparationReadScope | undefined,
    source: ConfigCatalogSource | undefined,
    pluginName: string,
    manifestPath: string,
  ): string | undefined {
    return readScope?.cachedConfigManifestFileDigest(source, pluginName, manifestPath);
  }

  /** Forward BFS along authoritative `manifest.dependencies`, reading only the dependency closure. */
  static async readConfigDependencyClosure(
    readScope: CatalogPreparationReadScope | undefined,
    source: ConfigCatalogSource,
    rootPlugin: PluginMeta,
  ): Promise<PluginMeta[]> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    const entryNames = new Set(source.manifest.entries.map((entry) => entry.name));
    const visited = new Set<string>([rootPlugin.manifest.name]);
    const results: PluginMeta[] = [structuredClone(attachConfigSourceIdentity(rootPlugin, source))];
    let frontier = [...new Set(rootPlugin.manifest.dependencies ?? [])];
    while (frontier.length > 0) {
      signal?.throwIfAborted();
      const batch: string[] = [];
      for (const dependencyName of frontier) {
        if (visited.has(dependencyName)) continue;
        visited.add(dependencyName);
        if (!entryNames.has(dependencyName)) continue;
        batch.push(dependencyName);
      }
      if (batch.length === 0) break;
      const loaded = await Promise.all(batch.map((dependencyName) =>
        CatalogPreparationReadScope.readConfigPluginManifest(readScope, source, dependencyName)));
      signal?.throwIfAborted();
      const next: string[] = [];
      for (const plugin of loaded) {
        results.push(plugin);
        for (const dependencyName of plugin.manifest.dependencies ?? []) {
          if (!visited.has(dependencyName)) next.push(dependencyName);
        }
      }
      frontier = next;
    }
    return results;
  }

  /** Verify and read every `plugin.json` in the source (at most once per window, zero directory traversal). */
  static async readAllConfigPlugins(
    readScope: CatalogPreparationReadScope | undefined,
    source: ConfigCatalogSource,
  ): Promise<PluginMeta[]> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    const plugins = await Promise.all(source.manifest.entries.map((entry) =>
      CatalogPreparationReadScope.readConfigPluginManifest(readScope, source, entry.name)));
    signal?.throwIfAborted();
    return plugins;
  }

  /**
   * Full single-bundle integrity verification before executing a suggestion
   * provider script (`manifestDigest`, `artifactDigest`, `contentDigest`,
   * symlink/regular-file checks, bundle schema, and script regular-file checks).
   */
  static async verifyPluginBundleForScript(
    readScope: CatalogPreparationReadScope | undefined,
    source: ConfigCatalogSource,
    pluginName: string,
    options?: { forceRecheck?: boolean },
  ): Promise<PluginMeta> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    const entry = source.manifest.entries.find((item) => item.name === pluginName);
    if (!entry) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationMetadataInvalid',
        sourceId: source.sourceId,
        message: `Plugin "${pluginName}" is absent from Active Catalog source "${source.sourceId}" manifest. Run aw source sync ${source.sourceId}.`,
      });
    }
    const layoutMode = resolveCatalogBundleLayoutMode(source.manifest);
    const verify = async (): Promise<PluginMeta> => {
      try {
        const plugin = await validateCatalogPluginBundleComplete(source.rootDir, entry, layoutMode);
        return attachConfigSourceIdentity(plugin, source);
      } catch (cause) {
        signal?.throwIfAborted();
        if (cause instanceof CatalogGenerationError) throw cause;
        throw new CatalogGenerationError({
          code: 'catalogGenerationMetadataInvalid',
          sourceId: source.sourceId,
          message: `Plugin "${pluginName}" bundle in Catalog source "${source.sourceId}" is damaged. Remove the damaged store entry and run aw source sync ${source.sourceId}.`,
          cause,
        });
      }
    };
    const key = readScope ? readScope.#configManifestReadKey(source, pluginName) : undefined;
    if (!readScope || !key) {
      const plugin = await verify();
      signal?.throwIfAborted();
      return structuredClone(plugin);
    }
    const scriptCache = readScope.#verifiedScriptBundles;
    const manifestCache = readScope.#verifiedConfigManifests;
    let pending = options?.forceRecheck ? undefined : scriptCache.get(key);
    if (!pending) {
      pending = verify();
      scriptCache.set(key, pending);
      void pending.then((plugin) => {
        if (readScope.#verifiedConfigManifests === manifestCache) {
          manifestCache.set(key, Promise.resolve(plugin));
        }
      }, () => {
        if (scriptCache.get(key) === pending) scriptCache.delete(key);
      });
    }
    const plugin = await pending;
    signal?.throwIfAborted();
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

  hasVerifiedPortableGenerationClosure(generationDir: string, logicalSkillDigest: string): boolean {
    return this.#verifiedPortableGenerationClosures.has(JSON.stringify([path.resolve(generationDir), logicalSkillDigest]));
  }

  markVerifiedPortableGenerationClosure(generationDir: string, logicalSkillDigest: string): void {
    this.#verifiedPortableGenerationClosures.add(JSON.stringify([path.resolve(generationDir), logicalSkillDigest]));
  }

  /** A new read window or an opaque script must never reuse previous bundle bytes. */
  invalidateBundleReads(): void {
    this.#invalidationEpoch += 1;
    this.#bundleDigests.clear();
    this.#staticDeclarations.clear();
    this.#manifestReads.clear();
    this.#manifestOnlyEntries = new Map();
    this.#validatingManifestOnlyEntries = new Map();
    this.#verifiedConfigManifests = new Map();
    this.#verifiedConfigManifestFileDigests = new Map();
    this.#verifiedScriptBundles = new Map();
    this.#verifiedPortableGenerationClosures.clear();
    this.#snapshotBindingSources = new Map();
    // Retain only the completed transport binding; its entry validator loses
    // all original byte digests and successful manifests. Later entry checks
    // re-read actual plugin bytes. Independent commit/final reads still rebind
    // the controls and the complete store.
    for (const entry of new Set(this.#validatedStoreEntries.values())) {
      this.#invalidatedStoreEntries.add(entry);
      entry.invalidateEntryReads?.();
    }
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

  static async fragmentScriptDigest(readScope: CatalogPreparationReadScope | undefined, plugin: PluginMeta): Promise<string> {
    const entry = plugin.manifest.scripts?.fragments?.render;
    if (!entry) throw new Error(`Missing scripts.fragments.render for fragment provider "${plugin.manifest.name}".`);
    return CatalogPreparationReadScope.readDigest(readScope, plugin, entry);
  }

  static async bundleFingerprint(readScope: CatalogPreparationReadScope | undefined, plugin: PluginMeta): Promise<string> {
    return CatalogPreparationReadScope.readDigest(readScope, plugin);
  }

  private static async readDigest(readScope: CatalogPreparationReadScope | undefined, plugin: PluginMeta,
    entry?: FragmentScriptEntry): Promise<string> {
    const input = entry ? { pluginRoot: plugin.rootDir, entry, packageRoot: plugin.manifest.scripts?.node?.packageRoot }
      : plugin.rootDir;
    const read = () => typeof input === 'string' ? calculatePluginBundleFingerprint(input) : computeFragmentScriptClosureDigest(input);
    if (!readScope) return read();
    const { signal } = readScope.#options;
    signal?.throwIfAborted();
    const snapshot = readScope.#validatedSnapshotDigest(plugin);
    const cache = readScope.#bundleDigests;
    const key = snapshot && JSON.stringify([snapshot, input]);
    let pending = key ? cache.get(key) : undefined;
    if (!pending) {
      pending = read();
      if (key) {
        cache.set(key, pending);
        void pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
      }
    }
    const value = await pending;
    signal?.throwIfAborted();
    return value;
  }

  /** Reuse an immutable Active snapshot marker read within this validated observation window. */
  static async resolveSnapshotBindingSource<T>(
    readScope: CatalogPreparationReadScope | undefined,
    source: Pick<CatalogSourceResolution, 'sourceId' | 'sourceIdentity' | 'logicalIdentity' | 'snapshotDigest' | 'rootDir'>,
    read: () => Promise<T>,
  ): Promise<T> {
    const signal = readScope ? readScope.#options.signal : undefined;
    signal?.throwIfAborted();
    let cacheKey: string | undefined;
    if (readScope) {
      for (const [boundSource, binding] of readScope.#bindings) {
        if (
          boundSource.sourceId === source.sourceId
          && boundSource.sourceIdentity === source.sourceIdentity
          && boundSource.logicalIdentity === source.logicalIdentity
          && boundSource.snapshotDigest === source.snapshotDigest
          && boundSource.rootDir === source.rootDir
          && binding.sourceId === source.sourceId
          && binding.sourceIdentity === source.sourceIdentity
          && (
            (binding.entry
              && binding.entry.snapshotRoot === source.rootDir
              && binding.entry.metadata.logicalIdentity === source.logicalIdentity
              && binding.entry.metadata.snapshotDigest === source.snapshotDigest)
            || (binding.closure
              && binding.closure.snapshotRoot === source.rootDir
              && binding.closure.logicalIdentity === source.logicalIdentity
              && binding.closure.snapshotDigest === source.snapshotDigest)
          )
        ) {
          cacheKey = JSON.stringify([
            source.sourceId,
            source.sourceIdentity,
            source.logicalIdentity,
            source.snapshotDigest,
            source.rootDir,
          ]);
          break;
        }
      }
    }
    if (!readScope || !cacheKey) {
      const value = await read();
      signal?.throwIfAborted();
      return value;
    }
    const cache = readScope.#snapshotBindingSources;
    let pending = cache.get(cacheKey) as Promise<T> | undefined;
    if (!pending) {
      pending = read();
      cache.set(cacheKey, pending);
      void pending.catch(() => {
        if (cache.get(cacheKey!) === pending) cache.delete(cacheKey!);
      });
    }
    const value = await pending;
    signal?.throwIfAborted();
    return structuredClone(value);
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
        const closure = binding.closure;
        const plugins = await measureCatalogPerformanceStage(closure.debugLogger, 'catalog.closure.scan',
          () => validateCatalogPluginClosureComplete(source.rootDir, closureEntries, closure.layoutMode));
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
  debugLogger?: DebugLogger;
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
    debugLogger: options.debugLogger,
  }, closureEntries, options.debugLogger).catch((cause: unknown) => {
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

/** True when `actual` preserves `expected`'s config snapshot, source set, and full Active bindings. */
export function catalogContextRetains(
  actual: CatalogOperationContext | undefined,
  expected: CatalogOperationContext,
): boolean {
  if (!actual || actual.generationSet.configDigest !== expected.generationSet.configDigest
    || actual.generationSet.primarySourceId !== expected.generationSet.primarySourceId) return false;
  const actualById = new Map(actual.catalog.sources.map((entry) => [entry.sourceId, entry]));
  for (const entry of expected.catalog.sources) {
    const current = actualById.get(entry.sourceId);
    if (!current || Boolean(current.resolution) !== Boolean(entry.resolution)) return false;
  }
  const resolvedIds = expected.generationSet.sources.map((entry) => entry.sourceId);
  if (!resolvedIds.length) return true;
  if (!resolvedIds.every((id) => actual.generationSet.sources.some((entry) => entry.sourceId === id))) return false;
  return catalogOperationBindingsMatch(
    selectCatalogOperationContext(expected, resolvedIds),
    selectCatalogOperationContext(actual, resolvedIds),
  );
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

function isPinnedCatalogContextCompatible(base: CatalogOperationContext, control: CatalogGenerationControlSnapshot): boolean {
  const { configSnapshot, sourceIdentities } = control;
  const primary = configSnapshot.config.sources.find((source) => source.primary)?.id;
  if (primary === undefined || base.generationSet.configDigest !== configSnapshot.digest
    || base.catalog.configDigest !== configSnapshot.digest
    || base.generationSet.primarySourceId !== primary || base.catalog.primarySourceId !== primary
    || !catalogOperationBinding(base)) return false;
  const generations = new Map(base.generationSet.sources.map((source) => [source.sourceId, source]));
  return base.catalog.sources.every(({ sourceId, resolution }) => {
    if (!Object.hasOwn(sourceIdentities, sourceId)) return false;
    if (!resolution) return true;
    const generation = generations.get(sourceId);
    return !!generation && generation.sourceIdentity === sourceIdentities[sourceId];
  });
}

function isCurrentCatalogContext(
  base: CatalogOperationContext,
  control: CatalogGenerationControlSnapshot,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!isPinnedCatalogContextCompatible(base, control)) return false;
  const { generationState } = control;
  const generations = new Map(base.generationSet.sources.map((source) => [source.sourceId, source]));
  return base.catalog.sources.every(({ sourceId, resolution, error }) => {
    const active = generationState.sources[sourceId]?.active;
    if (!resolution) {
      // Only a still inactive source can reuse a negative lookup. Retry store failures.
      return !active && error instanceof CatalogGenerationError && error.code === 'catalogGenerationUnavailable';
    }
    const generation = generations.get(sourceId)!;
    if (!active) return false;
    try {
      const snapshotPath = resolveCatalogStoreLocation({
        logicalIdentity: active.logicalIdentity,
        snapshotDigest: active.snapshotDigest,
        env,
      }).snapshotRoot;
      return createCatalogPreparationStoreKey({ sourceId, ...active, snapshotPath })
        === createCatalogPreparationStoreKey({ ...generation, requestedRef: resolution.requestedRef });
    } catch {
      return false;
    }
  });
}

export async function resolvePartialCatalogOperationContext(
  options: ResolveCatalogOperationContextOptions & { base?: CatalogOperationContext; baseMode?: 'pinned' | 'current' } = {},
  readScope?: CatalogPreparationReadScope,
): Promise<CatalogOperationContext> {
  if (readScope) return readScope.resolve(options);
  const env = options.env ?? process.env;
  const control = await readCatalogGenerationControlSnapshot({
    env,
    configSnapshot: options.configSnapshot,
  });
  // Check supplied and missing sources against the same control snapshot.
  options.signal?.throwIfAborted();
  const base = options.base && (options.baseMode === 'current'
    ? isCurrentCatalogContext(options.base, control, env)
    : isPinnedCatalogContextCompatible(options.base, control)) ? options.base : undefined;
  const known = new Set(base?.catalog.sources.map((entry) => entry.sourceId));
  const sourceIds = selectedSourceIds(control.configSnapshot, options.sourceIds).filter((id) => !known.has(id));
  if (base && !sourceIds.length) return base;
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
  // selectedSourceIds and Promise.all preserve the canonical source config order.
  const sources = results.flatMap((result) => result.context?.generationSet.sources ?? []);
  const primarySourceId = control.configSnapshot.config.sources.find((source) => source.primary)!.id;
  const generationSetDigest = calculateCatalogGenerationSetDigest(
    control.configSnapshot.digest,
    primarySourceId,
    sources,
  );
  const additional: CatalogOperationContext = {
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
  return base ? mergeCatalogOperationContexts(base, additional, control.configSnapshot) : additional;
}

/** Merge `additional` sources into `base` under the same config snapshot, keeping `base` entries authoritative. */
export function mergeCatalogOperationContexts(
  base: CatalogOperationContext,
  additional: CatalogOperationContext,
  configSnapshot: CatalogSourcesConfigSnapshot,
): CatalogOperationContext {
  const configDigest = configSnapshot.digest;
  const primarySourceId = base.generationSet.primarySourceId;
  const baseIds = new Set(base.catalog.sources.map((entry) => entry.sourceId));
  const generationSources = [
    ...base.generationSet.sources,
    ...additional.generationSet.sources.filter((entry) => !baseIds.has(entry.sourceId)),
  ].sort((left, right) => left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0);
  const catalogById = new Map(base.catalog.sources.map((entry) => [entry.sourceId, entry]));
  for (const entry of additional.catalog.sources) {
    if (!baseIds.has(entry.sourceId)) catalogById.set(entry.sourceId, entry);
  }
  const orderedIds = configSnapshot.config.sources.map((source) => source.id);
  const orderedSet = new Set(orderedIds);
  const catalogSources = [
    ...orderedIds.flatMap((id) => {
      const entry = catalogById.get(id);
      return entry ? [entry] : [];
    }),
    ...[...catalogById.values()].filter((entry) => !orderedSet.has(entry.sourceId)),
  ];
  const generationSetDigest = calculateCatalogGenerationSetDigest(
    configDigest,
    primarySourceId,
    generationSources,
  );
  return {
    generationSet: {
      generationSetDigest,
      configDigest,
      primarySourceId,
      sources: generationSources,
    },
    generationSetDigest,
    catalog: {
      sources: catalogSources,
      primarySourceId,
      configDigest,
      compositeDigest: generationSetDigest,
    },
  };
}
