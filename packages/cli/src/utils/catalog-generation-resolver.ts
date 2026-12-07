import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';

import type { DebugLogger } from '../output/model.js';
import type {
  CatalogGenerationActiveV1,
  CatalogGenerationSet,
  CatalogGenerationSetSource,
  CatalogSource,
  PluginMeta,
  SourceIdentity,
} from '../types.js';
import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import { projectCatalogCapabilityCompatibility } from './catalog-capability-projection.js';
import { CatalogGenerationError } from './catalog-generation-error.js';
import {
  readCatalogGenerationControlSnapshot,
  type CatalogGenerationControlSnapshot,
} from './catalog-generation-control-snapshot.js';
import { CatalogProviderCompatibilityError } from './catalog-public-error.js';
import {
  createCatalogStoreKey,
  readCatalogSnapshotLogicalIdentity,
  readCatalogStoreMetadata,
  readCatalogStoreEntry,
  resolveCatalogStoreLocation,
  type CatalogStoreEntry,
} from './catalog-generation-store.js';
import { calculateCatalogSourceConfigFingerprint } from './catalog-source-identity.js';
import { normalizeAwCapabilities, resolvePluginKind, validatePluginManifest } from './manifest.js';
import { validateCatalogManifestV7 } from './catalog-manifest-v7.js';
import { calculateFileDigest } from './bundle-integrity.js';
import {
  calculateCatalogEntryArtifactDigest,
  calculateCatalogEntryContentDigest,
} from './catalog-digests.js';
import { CURRENT_CATALOG_MANIFEST_FILE } from '../constants.js';

export interface ResolvedActiveCatalogGeneration extends CatalogGenerationSetSource {
  active: CatalogGenerationActiveV1;
}

export type VerifiedCatalogStoreManifest = Pick<CatalogStoreEntry, 'snapshotRoot' | 'metadata' | 'manifest'>;

export interface ResolvedActiveCatalogPluginShallow {
  sourceId: string;
  sourceIdentity: string;
  logicalIdentity: string;
  catalogVersion: string;
  snapshotPath: string;
  plugin: PluginMeta;
}

type CatalogPreparationStoreBinding = Pick<CatalogGenerationSetSource,
  'sourceId' | 'sourceIdentity' | 'sourceConfigFingerprint' | 'logicalIdentity' | 'resolvedCommit'
  | 'manifestDigest' | 'snapshotDigest' | 'snapshotPath'> & Pick<CatalogGenerationActiveV1, 'requestedRef'>;

export function createCatalogPreparationStoreKey(binding: CatalogPreparationStoreBinding): string {
  return JSON.stringify([binding.sourceId, binding.sourceIdentity, binding.sourceConfigFingerprint,
    binding.logicalIdentity, binding.requestedRef, binding.resolvedCommit, binding.manifestDigest, binding.snapshotDigest, binding.snapshotPath]);
}

export async function readValidatedCatalogGenerationStoreEntry(options: {
  debugLogger?: DebugLogger;
  logicalIdentity: string;
  snapshotDigest: string;
  env: NodeJS.ProcessEnv;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  validatingStoreEntries?: Map<string, Promise<CatalogStoreEntry>>;
  preparationBinding?: Omit<CatalogPreparationStoreBinding, 'snapshotPath'>;
}): Promise<CatalogStoreEntry> {
  const key = options.preparationBinding
    ? createCatalogPreparationStoreKey({ ...options.preparationBinding, snapshotPath: resolveCatalogStoreLocation(options).snapshotRoot })
    : createCatalogStoreKey(options.logicalIdentity, options.snapshotDigest);
  const cached = options.validatedStoreEntries?.get(key);
  if (cached) return cached;
  let pending = options.validatingStoreEntries?.get(key);
  if (!pending) {
    pending = readCatalogStoreEntry({
      logicalIdentity: options.logicalIdentity,
      snapshotDigest: options.snapshotDigest,
      env: options.env,
      reuseTransport: options.preparationBinding !== undefined,
      debugLogger: options.debugLogger,
    });
    options.validatingStoreEntries?.set(key, pending);
  }
  try {
    const entry = await pending;
    options.validatedStoreEntries?.set(key, entry);
    return entry;
  } finally {
    if (options.validatingStoreEntries?.get(key) === pending) {
      options.validatingStoreEntries.delete(key);
    }
  }
}

async function assertRegularDirectory(value: string, label: string): Promise<void> {
  const stats = await fs.lstat(value);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory.`);
  }
}

async function assertRegularFile(value: string, label: string): Promise<void> {
  const stats = await fs.lstat(value);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file.`);
  }
}

/**
 * Read and verify immutable store identity and the Active Catalog manifest
 * (store directories, metadata, snapshot marker, manifest digest and schema)
 * without scanning plugin bundle payloads.
 */
export async function readVerifiedCatalogStoreManifest(options: {
  logicalIdentity: string;
  snapshotDigest: string;
  env: NodeJS.ProcessEnv;
  verifiedManifestEntries?: Map<string, VerifiedCatalogStoreManifest>;
  verifyingManifestEntries?: Map<string, Promise<VerifiedCatalogStoreManifest>>;
  validatedStoreEntries?: ReadonlyMap<string, CatalogStoreEntry>;
  preparationBinding?: Omit<CatalogPreparationStoreBinding, 'snapshotPath'>;
}): Promise<VerifiedCatalogStoreManifest> {
  const location = resolveCatalogStoreLocation(options);
  const key = options.preparationBinding
    ? createCatalogPreparationStoreKey({ ...options.preparationBinding, snapshotPath: location.snapshotRoot })
    : undefined;
  if (key) {
    const transportEntry = options.validatedStoreEntries?.get(key);
    if (transportEntry) {
      return {
        snapshotRoot: transportEntry.snapshotRoot,
        metadata: transportEntry.metadata,
        manifest: transportEntry.manifest,
      };
    }
    const cached = options.verifiedManifestEntries?.get(key);
    if (cached) return cached;
  }
  const read = async (): Promise<VerifiedCatalogStoreManifest> => {
    try {
      await assertRegularDirectory(location.storeRootDir, 'Catalog store root');
      await assertRegularDirectory(location.logicalIdentityDirectory, 'Catalog logical identity store');
      await assertRegularDirectory(location.entryDir, 'Catalog store entry');
      await assertRegularDirectory(location.snapshotRoot, 'Catalog snapshot');
      const metadata = await readCatalogStoreMetadata(options);
      if (await readCatalogSnapshotLogicalIdentity(location.snapshotRoot) !== metadata.logicalIdentity) {
        throw new Error('Catalog snapshot logical identity does not match store metadata.');
      }
      const manifestPath = path.join(location.snapshotRoot, CURRENT_CATALOG_MANIFEST_FILE);
      await assertRegularFile(manifestPath, 'Catalog manifest');
      const manifestBytes = await fs.readFile(manifestPath);
      const manifestDigest = `sha256:${crypto.createHash('sha256').update(manifestBytes).digest('hex')}`;
      if (manifestDigest !== metadata.manifestDigest) {
        throw new Error('Catalog manifest digest does not match store metadata.');
      }
      const manifest = validateCatalogManifestV7(JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/u, '')));
      if (manifest.catalogVersion !== metadata.catalogVersion
        || manifest.channel !== metadata.channel
        || JSON.stringify(normalizeAwCapabilities(manifest.requires.aw.capabilities ?? []))
          !== JSON.stringify(metadata.requiredAwCapabilities)) {
        throw new Error('Catalog manifest does not match store metadata.');
      }
      return { snapshotRoot: location.snapshotRoot, metadata, manifest };
    } catch (error) {
      if (error instanceof CatalogGenerationError) throw error;
      throw new CatalogGenerationError({
        code: 'catalogGenerationMetadataInvalid',
        message: 'Catalog store manifest is damaged. Remove the damaged store entry and run aw source sync.',
        cause: error,
      });
    }
  };
  if (!key || !options.verifiedManifestEntries || !options.verifyingManifestEntries) {
    return read();
  }
  let pending = options.verifyingManifestEntries.get(key);
  if (!pending) {
    pending = read();
    options.verifyingManifestEntries.set(key, pending);
  }
  try {
    const entry = await pending;
    options.verifiedManifestEntries.set(key, entry);
    return entry;
  } finally {
    if (options.verifyingManifestEntries.get(key) === pending) {
      options.verifyingManifestEntries.delete(key);
    }
  }
}

async function resolveFromState(options: {
  debugLogger?: DebugLogger;
  source: CatalogSource;
  sourceIdentity: SourceIdentity;
  active?: CatalogGenerationActiveV1;
  env: NodeJS.ProcessEnv;
  requireCompatibility: boolean;
  manifestOnly?: boolean;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  validatingStoreEntries?: Map<string, Promise<CatalogStoreEntry>>;
  verifiedManifestEntries?: Map<string, VerifiedCatalogStoreManifest>;
  verifyingManifestEntries?: Map<string, Promise<VerifiedCatalogStoreManifest>>;
  reuseTransport?: boolean;
}): Promise<ResolvedActiveCatalogGeneration> {
  if (!options.active) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationUnavailable',
      sourceId: options.source.id,
      message: `Catalog source "${options.source.id}" has no Active snapshot. Run aw source sync ${options.source.id}.`,
    });
  }
  const fingerprint = calculateCatalogSourceConfigFingerprint(options.source);
  if (
    options.active.sourceIdentity !== options.sourceIdentity
    || options.active.sourceConfigFingerprint !== fingerprint
  ) throw new CatalogGenerationError({
    code: 'catalogGenerationIdentityMismatch',
    sourceId: options.source.id,
    message: `Active Catalog snapshot for source "${options.source.id}" does not match the current source configuration. Run aw source sync ${options.source.id}.`,
  });
  const binding = {
    sourceId: options.source.id,
    sourceConfigFingerprint: options.active.sourceConfigFingerprint,
    sourceIdentity: options.active.sourceIdentity,
    logicalIdentity: options.active.logicalIdentity,
    resolvedCommit: options.active.resolvedCommit,
    manifestDigest: options.active.manifestDigest,
    snapshotDigest: options.active.snapshotDigest,
  };
  const preparationBinding = options.reuseTransport ? { ...binding, requestedRef: options.active.requestedRef } : undefined;
  const entry = options.manifestOnly
    ? await readVerifiedCatalogStoreManifest({
      logicalIdentity: binding.logicalIdentity,
      snapshotDigest: binding.snapshotDigest,
      env: options.env,
      validatedStoreEntries: options.validatedStoreEntries,
      verifiedManifestEntries: options.verifiedManifestEntries,
      verifyingManifestEntries: options.verifyingManifestEntries,
      preparationBinding,
    })
    : await readValidatedCatalogGenerationStoreEntry({
      logicalIdentity: binding.logicalIdentity,
      snapshotDigest: binding.snapshotDigest,
      env: options.env,
      debugLogger: options.debugLogger,
      validatedStoreEntries: options.validatedStoreEntries,
      validatingStoreEntries: options.validatingStoreEntries,
      preparationBinding,
    });
  if (entry.metadata.manifestDigest !== options.active.manifestDigest) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationIdentityMismatch',
      sourceId: options.source.id,
      message: `Active Catalog snapshot for source "${options.source.id}" does not match store metadata. Run aw source sync ${options.source.id}.`,
    });
  }
  const compatibility = projectCatalogCapabilityCompatibility(
    entry.metadata.requiredAwCapabilities,
  );
  if (options.requireCompatibility && compatibility.state === 'unsupported') {
    throw new CatalogProviderCompatibilityError({
      sourceId: options.source.id,
      requiredCapabilities: compatibility.requiredCapabilities,
      missingCapabilities: compatibility.missingCapabilities,
      availableCapabilities: IMPLEMENTED_AW_CAPABILITIES,
    });
  }
  return {
    ...binding,
    catalogVersion: entry.metadata.catalogVersion,
    storeKey: createCatalogStoreKey(binding.logicalIdentity, binding.snapshotDigest),
    snapshotPath: entry.snapshotRoot,
    manifest: entry.manifest,
    active: options.active,
  };
}

interface ResolveActiveCatalogGenerationOptions {
  debugLogger?: DebugLogger;
  sourceId: string;
  env?: NodeJS.ProcessEnv;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  validatingStoreEntries?: Map<string, Promise<CatalogStoreEntry>>;
  reuseTransport?: boolean;
}

async function resolveActiveCatalogGenerationWithPolicy(
  options: ResolveActiveCatalogGenerationOptions,
  requireCompatibility: boolean,
): Promise<ResolvedActiveCatalogGeneration> {
  const env = options.env ?? process.env;
  const control = await readCatalogGenerationControlSnapshot({ env });
  const source = control.configSnapshot.config.sources.find((entry) => entry.id === options.sourceId);
  if (!source) throw new CatalogGenerationError({
    code: 'catalogGenerationSourceMissing',
    sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" is not configured.`,
  });
  return resolveFromState({
    source,
    sourceIdentity: control.sourceIdentities[source.id]!,
    active: control.generationState.sources[source.id]?.active,
    env,
    requireCompatibility,
    debugLogger: options.debugLogger,
    validatedStoreEntries: options.validatedStoreEntries,
    validatingStoreEntries: options.validatingStoreEntries,
    reuseTransport: options.reuseTransport,
  });
}

export async function resolveActiveCatalogGeneration(
  options: ResolveActiveCatalogGenerationOptions,
): Promise<ResolvedActiveCatalogGeneration> {
  return resolveActiveCatalogGenerationWithPolicy(options, true);
}

/** @internal Complete Active evidence for freshness checks before consumer compatibility gating. */
export async function resolveValidatedActiveCatalogGeneration(
  options: ResolveActiveCatalogGenerationOptions,
): Promise<ResolvedActiveCatalogGeneration> {
  return resolveActiveCatalogGenerationWithPolicy(options, false);
}

export async function resolveActiveCatalogPluginShallow(options: {
  sourceId: string;
  pluginName: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ResolvedActiveCatalogPluginShallow> {
  const env = options.env ?? process.env;
  const control = await readCatalogGenerationControlSnapshot({ env });
  const source = control.configSnapshot.config.sources.find((entry) => entry.id === options.sourceId);
  const active = control.generationState.sources[options.sourceId]?.active;
  if (!source || !active) throw new Error('Selected Catalog source has no Active snapshot.');
  const sourceIdentity = control.sourceIdentities[source.id]!;
  if (active.sourceIdentity !== sourceIdentity
    || active.sourceConfigFingerprint !== calculateCatalogSourceConfigFingerprint(source)) {
    throw new Error('Active Catalog snapshot does not match the selected source configuration.');
  }

  const location = resolveCatalogStoreLocation({
    logicalIdentity: active.logicalIdentity,
    snapshotDigest: active.snapshotDigest,
    env,
  });
  const metadata = await readCatalogStoreMetadata({
    logicalIdentity: active.logicalIdentity,
    snapshotDigest: active.snapshotDigest,
    env,
  });
  if (metadata.manifestDigest !== active.manifestDigest
    || metadata.logicalIdentity !== active.logicalIdentity
    || metadata.snapshotDigest !== active.snapshotDigest) {
    throw new Error('Active Catalog snapshot does not match its content-addressed store metadata.');
  }
  await assertRegularDirectory(location.storeRootDir, 'Catalog store root');
  await assertRegularDirectory(location.logicalIdentityDirectory, 'Catalog logical identity store');
  await assertRegularDirectory(location.entryDir, 'Catalog store entry');
  await assertRegularDirectory(location.snapshotRoot, 'Catalog snapshot');
  if (await readCatalogSnapshotLogicalIdentity(location.snapshotRoot) !== active.logicalIdentity) {
    throw new Error('Catalog snapshot logical identity does not match Active state.');
  }
  const manifestPath = path.join(location.snapshotRoot, CURRENT_CATALOG_MANIFEST_FILE);
  await assertRegularFile(manifestPath, 'Catalog manifest');
  if (await calculateFileDigest(manifestPath) !== active.manifestDigest) {
    throw new Error('Catalog manifest does not match Active state.');
  }
  const rawManifest = await fs.readJson(manifestPath) as Record<string, unknown>;
  const rawEntries = Array.isArray(rawManifest.entries) ? rawManifest.entries : [];
  const rawEntry = rawEntries.find((entry) => entry !== null
    && typeof entry === 'object'
    && !Array.isArray(entry)
    && (entry as Record<string, unknown>).name === options.pluginName);
  if (!rawEntry) throw new Error('Selected plugin is absent from the local Active snapshot.');
  const manifest = validateCatalogManifestV7({ ...rawManifest, entries: [rawEntry] });
  if (manifest.catalogVersion !== metadata.catalogVersion
    || manifest.channel !== metadata.channel
    || JSON.stringify(manifest.requires.aw.capabilities ?? [])
      !== JSON.stringify(metadata.requiredAwCapabilities)) {
    throw new Error('Catalog manifest does not match store metadata.');
  }
  const entry = manifest.entries[0]!;
  const pluginsRoot = path.join(location.snapshotRoot, 'plugins');
  const pluginRoot = path.resolve(pluginsRoot, entry.name);
  if (path.dirname(pluginRoot) !== path.resolve(pluginsRoot)) {
    throw new Error('Selected plugin path escapes the Catalog snapshot.');
  }
  await assertRegularDirectory(pluginsRoot, 'Catalog plugins root');
  await assertRegularDirectory(pluginRoot, 'Selected plugin bundle');
  const pluginManifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
  await assertRegularFile(pluginManifestPath, 'Selected plugin manifest');
  const rawPluginManifest = await fs.readJson(pluginManifestPath) as Record<string, unknown>;
  const shallowManifestInput = { ...rawPluginManifest };
  delete shallowManifestInput.dependencies;
  const normalizedPluginManifest = validatePluginManifest(pluginRoot, shallowManifestInput);
  const plugin: PluginMeta = {
    rootDir: pluginRoot,
    manifestPath: pluginManifestPath,
    manifest: normalizedPluginManifest,
  };
  if (plugin.manifest.name !== options.pluginName || plugin.manifest.version !== entry.version
    || resolvePluginKind(plugin.manifest) !== resolvePluginKind(entry)) {
    throw new Error('Selected plugin bundle identity does not match its Catalog entry.');
  }
  const artifactDigest = await calculateCatalogEntryArtifactDigest(pluginRoot);
  const contentDigest = await calculateCatalogEntryContentDigest(pluginRoot);
  if (artifactDigest !== entry.artifactDigest
    || contentDigest !== entry.contentDigest) {
    throw new Error('Selected plugin bundle does not match its Catalog entry.');
  }
  return {
    sourceId: source.id,
    sourceIdentity,
    logicalIdentity: active.logicalIdentity,
    catalogVersion: metadata.catalogVersion,
    snapshotPath: location.snapshotRoot,
    plugin,
  };
}

export function calculateCatalogGenerationSetDigest(
  configDigest: string,
  primarySourceId: string,
  sources: CatalogGenerationSetSource[],
): string {
  const identity = sources.map((source) => ({
    sourceId: source.sourceId,
    sourceConfigFingerprint: source.sourceConfigFingerprint,
    logicalIdentity: source.logicalIdentity,
    snapshotDigest: source.snapshotDigest,
    storeKey: source.storeKey,
  }));
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify({
    configDigest,
    primarySourceId,
    sources: identity,
  })).digest('hex')}`;
}

interface ResolveCatalogGenerationSetOptions {
  debugLogger?: DebugLogger;
  sourceIds?: string[];
  env?: NodeJS.ProcessEnv;
  controlSnapshot?: CatalogGenerationControlSnapshot;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  validatingStoreEntries?: Map<string, Promise<CatalogStoreEntry>>;
  reuseTransport?: boolean;
}

async function resolveCatalogGenerationSources(
  options: ResolveCatalogGenerationSetOptions, manifestOnlyForCommit = false,
): Promise<{ control: CatalogGenerationControlSnapshot; sources: CatalogGenerationSetSource[] }> {
  const env = options.env ?? process.env;
  const control = options.controlSnapshot ?? await readCatalogGenerationControlSnapshot({ env });
  const requested = options.sourceIds ? new Set(options.sourceIds) : undefined;
  if (requested) {
    const configured = new Set(control.configSnapshot.config.sources.map((source) => source.id));
    const missing = options.sourceIds!.find((sourceId) => !configured.has(sourceId));
    if (missing) throw new CatalogGenerationError({
      code: 'catalogGenerationSourceMissing',
      sourceId: missing,
      message: `Catalog source "${missing}" is not configured.`,
    });
  }
  const selected = control.configSnapshot.config.sources.filter(
    (source) => !requested || requested.has(source.id),
  );
  const resolved = await Promise.all(selected.map((source) => resolveFromState({
    source,
    sourceIdentity: control.sourceIdentities[source.id]!,
    active: control.generationState.sources[source.id]?.active,
    env,
    requireCompatibility: true,
    manifestOnly: manifestOnlyForCommit,
    debugLogger: options.debugLogger,
    validatedStoreEntries: options.validatedStoreEntries,
    validatingStoreEntries: options.validatingStoreEntries,
    reuseTransport: options.reuseTransport,
  })));
  const sources = resolved.map(({ active: _active, ...source }) => source);
  return { control, sources };
}

export async function resolveActiveCatalogManifestSource(options: {
  sourceId: string;
  env?: NodeJS.ProcessEnv;
  controlSnapshot?: CatalogGenerationControlSnapshot;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  verifiedManifestEntries?: Map<string, VerifiedCatalogStoreManifest>;
  verifyingManifestEntries?: Map<string, Promise<VerifiedCatalogStoreManifest>>;
  reuseWindow?: boolean;
}): Promise<ResolvedActiveCatalogGeneration> {
  const env = options.env ?? process.env;
  const control = options.controlSnapshot ?? await readCatalogGenerationControlSnapshot({ env });
  const source = control.configSnapshot.config.sources.find((entry) => entry.id === options.sourceId);
  if (!source) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationSourceMissing',
      sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" is not configured.`,
    });
  }
  return resolveFromState({
    source,
    sourceIdentity: control.sourceIdentities[source.id]!,
    active: control.generationState.sources[source.id]?.active,
    env,
    requireCompatibility: true,
    manifestOnly: true,
    validatedStoreEntries: options.validatedStoreEntries,
    verifiedManifestEntries: options.verifiedManifestEntries,
    verifyingManifestEntries: options.verifyingManifestEntries,
    reuseTransport: options.reuseWindow,
  });
}

export async function resolveCatalogManifestSources(options: {
  sourceIds?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  controlSnapshot?: CatalogGenerationControlSnapshot;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  verifiedManifestEntries?: Map<string, VerifiedCatalogStoreManifest>;
  verifyingManifestEntries?: Map<string, Promise<VerifiedCatalogStoreManifest>>;
  reuseWindow?: boolean;
}): Promise<{
  control: CatalogGenerationControlSnapshot;
  primarySourceId: string;
  sources: Array<{ sourceId: string; generation?: ResolvedActiveCatalogGeneration; error?: Error }>;
}> {
  const env = options.env ?? process.env;
  options.signal?.throwIfAborted();
  const control = options.controlSnapshot ?? await readCatalogGenerationControlSnapshot({ env });
  const requested = options.sourceIds ? new Set(options.sourceIds) : undefined;
  if (requested) {
    const configured = new Set(control.configSnapshot.config.sources.map((source) => source.id));
    const missing = options.sourceIds!.find((sourceId) => !configured.has(sourceId));
    if (missing) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationSourceMissing',
        sourceId: missing,
        message: `Catalog source "${missing}" is not configured.`,
      });
    }
  }
  const selected = control.configSnapshot.config.sources.filter(
    (source) => !requested || requested.has(source.id),
  );
  const sources = await Promise.all(selected.map(async (source) => {
    try {
      options.signal?.throwIfAborted();
      const generation = await resolveFromState({
        source,
        sourceIdentity: control.sourceIdentities[source.id]!,
        active: control.generationState.sources[source.id]?.active,
        env,
        requireCompatibility: true,
        manifestOnly: true,
        validatedStoreEntries: options.validatedStoreEntries,
        verifiedManifestEntries: options.verifiedManifestEntries,
        verifyingManifestEntries: options.verifyingManifestEntries,
        reuseTransport: options.reuseWindow,
      });
      options.signal?.throwIfAborted();
      return { sourceId: source.id, generation };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      return { sourceId: source.id, error: error as Error };
    }
  }));
  const primarySourceId = control.configSnapshot.config.sources.find((source) => source.primary)!.id;
  return { control, primarySourceId, sources };
}

/** Read current source binding/manifest evidence before independently checking a commit closure. */
export async function resolveCatalogManifestSourcesForCommit(options: {
  sourceIds?: string[];
  env?: NodeJS.ProcessEnv;
  preparedSource: CatalogGenerationSetSource;
}): Promise<CatalogGenerationSetSource[] | undefined> {
  const controlSnapshot = await readCatalogGenerationControlSnapshot({ env: options.env });
  const prepared = options.preparedSource;
  const configured = controlSnapshot.configSnapshot.config.sources.find((source) => source.id === prepared.sourceId);
  const active = controlSnapshot.generationState.sources[prepared.sourceId]?.active;
  // Valid control state can lose the prepared source or its Active pointer.
  // Source update is config-only, so a legal rebind may also retain the old
  // Active pointer until sync. Do not reinterpret unrelated identity or store
  // inconsistencies as stale review.
  if (!configured || !active) return undefined;
  if (active.sourceIdentity === prepared.sourceIdentity
    && active.sourceConfigFingerprint === prepared.sourceConfigFingerprint
    && active.logicalIdentity === prepared.logicalIdentity
    && active.snapshotDigest === prepared.snapshotDigest
    && active.manifestDigest === prepared.manifestDigest
    && active.resolvedCommit === prepared.resolvedCommit
    && (controlSnapshot.sourceIdentities[configured.id] !== prepared.sourceIdentity
      || calculateCatalogSourceConfigFingerprint(configured) !== prepared.sourceConfigFingerprint)) return undefined;
  const { sources } = await resolveCatalogGenerationSources({ ...options, controlSnapshot }, true);
  return sources;
}

export async function resolveCatalogGenerationSet(options: ResolveCatalogGenerationSetOptions = {}): Promise<CatalogGenerationSet> {
  const { control, sources } = await resolveCatalogGenerationSources(options);
  const primarySourceId = control.configSnapshot.config.sources.find((source) => source.primary)!.id;
  return {
    configDigest: control.configSnapshot.digest,
    primarySourceId,
    sources,
    generationSetDigest: calculateCatalogGenerationSetDigest(
      control.configSnapshot.digest,
      primarySourceId,
      sources,
    ),
  };
}
