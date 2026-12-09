import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';
import {
  copyFilterExcludingOsMetadata,
  isIgnoredOsMetadataStat,
  isOsMetadataFileName,
  readDirectoryEntries,
} from '@lesliechan721/aw-plugin-core/fs-entries';

import { CATALOG_STORE_DIRECTORY, CATALOG_STORE_METADATA_FILE } from '../constants.js';
import type { DebugLogger } from '../output/model.js';
import type {
  CatalogGenerationMetadataV1,
  CatalogManifestV7,
  CatalogSourceResolution,
} from '../types.js';
import { withAwHomeMutationLock, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import { CatalogGenerationError } from './catalog-generation-error.js';
import { readCatalogGenerationState } from './catalog-generation-state.js';
import { readCatalogSnapshotTransport, validateCatalogSnapshotTransport, type CatalogSnapshotValidation } from './catalog-snapshot.js';
import { takeGitCatalogTransportValidation } from './git-catalog-provider.js';
import { normalizeAwCapabilities, parseStrictSemVer } from './manifest.js';
import {
  canonicalizePathThroughExistingAncestorSync,
  ensureRegularDirectoryPath,
  resolveAwHome,
} from './state-paths.js';

const DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/u;

export interface CatalogStoreLocation {
  awHomeDir: string;
  storeRootDir: string;
  logicalIdentityDirectory: string;
  entryDir: string;
  metadataPath: string;
  snapshotRoot: string;
  storeKey: string;
}

export interface CatalogStoreEntry {
  entryDir: string;
  snapshotRoot: string;
  metadata: CatalogGenerationMetadataV1;
  manifest: CatalogManifestV7;
  reused: boolean;
  validateEntries?: Awaited<ReturnType<typeof readCatalogSnapshotTransport>>['validateEntries'];
  invalidateEntryReads?: () => void;
}

export interface PreparedCatalogStoreRepair {
  commit(): Promise<CatalogStoreEntry>;
  cleanup(): Promise<void>;
}

function metadataError(message: string, cause?: unknown): CatalogGenerationError {
  return new CatalogGenerationError({
    code: 'catalogGenerationMetadataInvalid',
    message: `${message} Remove the damaged store entry and run aw source sync.`,
    cause,
  });
}

function digestHex(value: string, name: string): string {
  const match = DIGEST_PATTERN.exec(value);
  if (!match) throw metadataError(`Invalid ${name}: expected a SHA-256 digest.`);
  return match[1]!;
}

function logicalIdentitySegment(value: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) {
    throw metadataError('Invalid Catalog logical identity.');
  }
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function resolveStrictStoreDescendant(storeRootDir: string, ...segments: string[]): string {
  const candidate = path.resolve(storeRootDir, ...segments);
  const relative = path.relative(storeRootDir, candidate);
  if (
    relative === ''
    || path.isAbsolute(relative)
    || relative === '..'
    || relative.startsWith(`..${path.sep}`)
  ) throw metadataError('Invalid Catalog store path.');
  return candidate;
}

export function createCatalogStoreKey(logicalIdentity: string, snapshotDigest: string): string {
  return `${logicalIdentitySegment(logicalIdentity)}/${digestHex(snapshotDigest, 'snapshot digest')}`;
}

export function resolveCatalogStoreLocation(options: {
  logicalIdentity: string;
  snapshotDigest: string;
  env?: NodeJS.ProcessEnv;
}): CatalogStoreLocation {
  const awHomeDir = canonicalizePathThroughExistingAncestorSync(
    resolveAwHome(options.env ?? process.env),
  );
  const storeRootDir = path.join(awHomeDir, CATALOG_STORE_DIRECTORY);
  const logicalIdentity = logicalIdentitySegment(options.logicalIdentity);
  const digest = digestHex(options.snapshotDigest, 'snapshot digest');
  const storeKey = `${logicalIdentity}/${digest}`;
  const logicalIdentityDirectory = resolveStrictStoreDescendant(storeRootDir, logicalIdentity);
  const entryDir = resolveStrictStoreDescendant(storeRootDir, logicalIdentity, digest);
  return {
    awHomeDir,
    storeRootDir,
    logicalIdentityDirectory,
    entryDir,
    metadataPath: path.join(entryDir, CATALOG_STORE_METADATA_FILE),
    snapshotRoot: path.join(entryDir, 'snapshot'),
    storeKey,
  };
}

function strictRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value as Record<string, unknown>).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function parseMetadata(value: unknown): CatalogGenerationMetadataV1 {
  if (!strictRecord(value, [
    'schemaVersion', 'logicalIdentity', 'catalogVersion', 'channel', 'manifestDigest',
    'snapshotDigest', 'requiredAwCapabilities',
  ])) throw metadataError('Invalid Catalog store metadata.');
  if (
    value.schemaVersion !== 1
    || typeof value.logicalIdentity !== 'string'
    || value.logicalIdentity.trim() === ''
    || value.logicalIdentity !== value.logicalIdentity.trim()
    || typeof value.catalogVersion !== 'string'
    || (value.channel !== 'latest' && value.channel !== 'beta')
    || typeof value.manifestDigest !== 'string'
    || !DIGEST_PATTERN.test(value.manifestDigest)
    || typeof value.snapshotDigest !== 'string'
    || !DIGEST_PATTERN.test(value.snapshotDigest)
    || !Array.isArray(value.requiredAwCapabilities)
    || value.requiredAwCapabilities.some((entry) => typeof entry !== 'string')
  ) throw metadataError('Invalid Catalog store metadata.');
  try {
    parseStrictSemVer(value.catalogVersion, 'Catalog store catalogVersion');
    if (JSON.stringify(normalizeAwCapabilities(value.requiredAwCapabilities))
      !== JSON.stringify(value.requiredAwCapabilities)) {
      throw new Error('Capabilities are not normalized.');
    }
  } catch (error) {
    throw metadataError('Invalid Catalog store metadata.', error);
  }
  return value as unknown as CatalogGenerationMetadataV1;
}

async function readMetadataAtLocation(
  location: CatalogStoreLocation,
): Promise<CatalogGenerationMetadataV1> {
  try {
    const stat = await fs.lstat(location.entryDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) {
      throw metadataError('Catalog store entry is missing or unsafe.');
    }
    const metadataStat = await fs.lstat(location.metadataPath).catch(
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error),
    );
    if (!metadataStat?.isFile() || metadataStat.isSymbolicLink()) {
      throw metadataError('Catalog store metadata is missing or unsafe.');
    }
    const metadata = parseMetadata(await fs.readJson(location.metadataPath));
    if (createCatalogStoreKey(metadata.logicalIdentity, metadata.snapshotDigest) !== location.storeKey) {
      throw metadataError('Catalog store metadata does not match its immutable identity.');
    }
    return metadata;
  } catch (error) {
    if (error instanceof CatalogGenerationError) throw error;
    throw metadataError('Catalog store metadata is unreadable.', error);
  }
}

export async function readCatalogStoreMetadata(options: {
  logicalIdentity: string;
  snapshotDigest: string;
  env?: NodeJS.ProcessEnv;
}): Promise<CatalogGenerationMetadataV1> {
  return readMetadataAtLocation(resolveCatalogStoreLocation(options));
}

export async function readCatalogSnapshotLogicalIdentity(snapshotRoot: string): Promise<string> {
  try {
    const markerPath = path.join(snapshotRoot, '.aw-generated.json');
    const stat = await fs.lstat(markerPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat?.isFile() || stat.isSymbolicLink()) throw metadataError('Catalog marker is missing or unsafe.');
    const marker = await fs.readJson(markerPath) as unknown;
    if (!strictRecord(marker, ['schemaVersion', 'kind', 'workspaceIdentity', 'sourceIdentity'])
      || marker.schemaVersion !== 1
      || marker.kind !== 'catalog'
      || typeof marker.workspaceIdentity !== 'string'
      || marker.workspaceIdentity.trim() === '') {
      throw metadataError('Catalog marker is invalid.');
    }
    return marker.workspaceIdentity;
  } catch (error) {
    if (error instanceof CatalogGenerationError) throw error;
    throw metadataError('Catalog marker is unreadable.', error);
  }
}

async function validateEntry(options: {
  location: CatalogStoreLocation;
  reuseTransport?: boolean;
  debugLogger?: DebugLogger;
}): Promise<CatalogStoreEntry> {
  try {
    const metadata = await readMetadataAtLocation(options.location);
    const readTransport = options.reuseTransport ? readCatalogSnapshotTransport : validateCatalogSnapshotTransport;
    const validation: CatalogSnapshotValidation & Pick<CatalogStoreEntry, 'validateEntries' | 'invalidateEntryReads'> = await readTransport(options.location.snapshotRoot, options.debugLogger)
      .catch((error: unknown) => { throw metadataError('Catalog store snapshot is damaged.', error); });
    if (
      validation.rootDir !== options.location.snapshotRoot
      || validation.manifestDigest !== metadata.manifestDigest
      || validation.snapshotDigest !== metadata.snapshotDigest
      || validation.manifest.catalogVersion !== metadata.catalogVersion
      || validation.manifest.channel !== metadata.channel
      || JSON.stringify(normalizeAwCapabilities(validation.manifest.requires.aw.capabilities ?? []))
        !== JSON.stringify(metadata.requiredAwCapabilities)
      || await readCatalogSnapshotLogicalIdentity(options.location.snapshotRoot) !== metadata.logicalIdentity
    ) throw metadataError('Catalog store content does not match its immutable identity.');
    return {
      entryDir: options.location.entryDir,
      snapshotRoot: options.location.snapshotRoot,
      metadata,
      manifest: validation.manifest,
      reused: true,
      ...('validateEntries' in validation ? { validateEntries: validation.validateEntries, invalidateEntryReads: validation.invalidateEntryReads } : {}),
    };
  } catch (error) {
    if (error instanceof CatalogGenerationError) throw error;
    throw metadataError('Catalog store entry is unreadable.', error);
  }
}

async function stripRegularOsMetadataFiles(rootDir: string, signal?: AbortSignal): Promise<void> {
  const walk = async (directory: string): Promise<void> => {
    signal?.throwIfAborted();
    for (const entry of await readDirectoryEntries(directory, { osMetadata: 'include' })) {
      signal?.throwIfAborted();
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(target);
        continue;
      }
      if (!isOsMetadataFileName(entry.name)) continue;
      const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (stat && isIgnoredOsMetadataStat(entry.name, stat)) {
        await fs.unlink(target);
      }
    }
  };
  await walk(rootDir);
}

async function isConcurrentStoreRenameContention(
  error: unknown,
  entryDir: string,
): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EEXIST' || code === 'ENOTEMPTY') return true;
  if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') return false;
  return fs.lstat(entryDir).then(() => true, () => false);
}

export async function publishCatalogStoreEntry(options: {
  resolution: CatalogSourceResolution;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  token?: AwHomeMutationToken;
  afterInactiveRepairPrepared?: () => Promise<void>;
  onContention?: (status: 'start' | 'done' | 'fail') => void;
}): Promise<CatalogStoreEntry> {
  options.signal?.throwIfAborted();
  const logicalIdentity = await readCatalogSnapshotLogicalIdentity(options.resolution.rootDir);
  const location = resolveCatalogStoreLocation({
    logicalIdentity,
    snapshotDigest: options.resolution.snapshotDigest,
    env: options.env,
  });
  await ensureRegularDirectoryPath(location.storeRootDir, 'Catalog store');
  await ensureRegularDirectoryPath(location.logicalIdentityDirectory, 'Catalog logical identity store');
  if (await fs.pathExists(location.entryDir)) {
    try {
      return await validateEntry({ location });
    } catch {
      return publishInactiveCatalogStoreEntryReplacement({
        ...options,
        logicalIdentity,
        location,
      });
    }
  }

  const stagingDir = resolveStrictStoreDescendant(
    location.storeRootDir,
    path.basename(location.logicalIdentityDirectory),
    `.staging-${crypto.randomUUID()}.tmp`,
  );
  try {
    await fs.mkdir(stagingDir);
    const snapshotRoot = path.join(stagingDir, 'snapshot');
    let liveSourceRoot = options.resolution.rootDir;
    const gitValidation = takeGitCatalogTransportValidation(options.resolution);
    let validation: CatalogSnapshotValidation | undefined;
    if (gitValidation?.rootDir === liveSourceRoot
      && gitValidation.manifestDigest === options.resolution.manifestDigest
      && gitValidation.snapshotDigest === options.resolution.snapshotDigest) {
      try {
        await fs.rename(liveSourceRoot, snapshotRoot);
        liveSourceRoot = snapshotRoot;
        await stripRegularOsMetadataFiles(snapshotRoot, options.signal);
        validation = gitValidation;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      }
    }
    if (!validation) {
      await fs.copy(liveSourceRoot, snapshotRoot, {
        dereference: false,
        preserveTimestamps: true,
        filter: async (sourcePath) => {
          options.signal?.throwIfAborted();
          return copyFilterExcludingOsMetadata(sourcePath);
        },
      });
      validation = await validateCatalogSnapshotTransport(snapshotRoot);
    }
    if (
      validation.manifestDigest !== options.resolution.manifestDigest
      || validation.snapshotDigest !== options.resolution.snapshotDigest
      || await readCatalogSnapshotLogicalIdentity(snapshotRoot) !== logicalIdentity
    ) throw new CatalogGenerationError({
      code: 'catalogGenerationPublishFailed',
      sourceId: options.resolution.sourceId,
      message: `Catalog source "${options.resolution.sourceId}" changed before store publication. Run source sync again.`,
    });
    const metadata: CatalogGenerationMetadataV1 = {
      schemaVersion: 1,
      logicalIdentity,
      catalogVersion: validation.manifest.catalogVersion,
      channel: validation.manifest.channel,
      manifestDigest: validation.manifestDigest,
      snapshotDigest: validation.snapshotDigest,
      requiredAwCapabilities: normalizeAwCapabilities(validation.manifest.requires.aw.capabilities ?? []),
    };
    await fs.writeFile(
      path.join(stagingDir, CATALOG_STORE_METADATA_FILE),
      `${JSON.stringify(metadata, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    options.signal?.throwIfAborted();
    try {
      await fs.rename(stagingDir, location.entryDir);
    } catch (error) {
      if (!(await isConcurrentStoreRenameContention(error, location.entryDir))) throw error;
      try {
        return await validateEntry({ location });
      } catch {
        // The validated Git snapshot may now live inside stagingDir. Keep it
        // alive until the losing publisher has prepared and committed repair.
        return await publishInactiveCatalogStoreEntryReplacement({
          ...options,
          resolution: { ...options.resolution, rootDir: liveSourceRoot },
          logicalIdentity,
          location,
        });
      }
    }
    return { entryDir: location.entryDir, snapshotRoot: location.snapshotRoot, metadata, manifest: validation.manifest, reused: false };
  } catch (error) {
    if (error instanceof CatalogGenerationError) throw error;
    throw new CatalogGenerationError({
      code: 'catalogGenerationPublishFailed',
      sourceId: options.resolution.sourceId,
      message: `Cannot publish Catalog store entry for source "${options.resolution.sourceId}". The previous Active entry is unchanged.`,
      cause: error,
    });
  } finally {
    await fs.remove(stagingDir).catch(() => undefined);
  }
}

async function publishInactiveCatalogStoreEntryReplacement(options: {
  resolution: CatalogSourceResolution;
  logicalIdentity: string;
  location: CatalogStoreLocation;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  token?: AwHomeMutationToken;
  afterInactiveRepairPrepared?: () => Promise<void>;
  onContention?: (status: 'start' | 'done' | 'fail') => void;
}): Promise<CatalogStoreEntry> {
  const prepared = await prepareCatalogStoreEntryRepair({
    resolution: options.resolution,
    logicalIdentity: options.logicalIdentity,
    snapshotDigest: options.resolution.snapshotDigest,
    env: options.env,
    signal: options.signal,
  });
  try {
    await options.afterInactiveRepairPrepared?.();
    return await withAwHomeMutationLock({
      env: options.env,
      signal: options.signal,
      token: options.token,
      onContention: options.onContention,
      action: async () => {
        let damagedEntryError: unknown;
        try {
          return await validateEntry({ location: options.location });
        } catch (error) {
          damagedEntryError = error;
        }
        const state = await readCatalogGenerationState(options.env);
        const activeReferencesTarget = Object.values(state.sources).some((source) =>
          source.active !== undefined
          && createCatalogStoreKey(
            source.active.logicalIdentity,
            source.active.snapshotDigest,
          ) === options.location.storeKey);
        if (activeReferencesTarget) throw damagedEntryError;
        return prepared.commit();
      },
    });
  } finally {
    await prepared.cleanup();
  }
}

export async function readCatalogStoreEntry(options: {
  logicalIdentity: string;
  snapshotDigest: string;
  env?: NodeJS.ProcessEnv;
  reuseTransport?: boolean;
  debugLogger?: DebugLogger;
}): Promise<CatalogStoreEntry> {
  return validateEntry({ location: resolveCatalogStoreLocation(options), reuseTransport: options.reuseTransport, debugLogger: options.debugLogger });
}

export async function prepareCatalogStoreEntryRepair(options: {
  resolution: CatalogSourceResolution;
  logicalIdentity: string;
  snapshotDigest: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<PreparedCatalogStoreRepair> {
  const location = resolveCatalogStoreLocation(options);
  const stagingDir = resolveStrictStoreDescendant(
    location.logicalIdentityDirectory,
    `.replacement-${crypto.randomUUID()}.tmp`,
  );
  const quarantineDir = resolveStrictStoreDescendant(
    location.logicalIdentityDirectory,
    `.quarantine-${crypto.randomUUID()}.tmp`,
  );
  let quarantined = false;
  let committed = false;
  try {
    await ensureRegularDirectoryPath(location.storeRootDir, 'Catalog store');
    await ensureRegularDirectoryPath(location.logicalIdentityDirectory, 'Catalog logical identity store');
    await fs.mkdir(stagingDir);
    const snapshotRoot = path.join(stagingDir, 'snapshot');
    await fs.copy(options.resolution.rootDir, snapshotRoot, {
      dereference: false,
      preserveTimestamps: true,
      filter: async (sourcePath) => {
        options.signal?.throwIfAborted();
        return copyFilterExcludingOsMetadata(sourcePath);
      },
    });
    const validation = await validateCatalogSnapshotTransport(snapshotRoot);
    if (
      validation.manifestDigest !== options.resolution.manifestDigest
      || validation.snapshotDigest !== options.snapshotDigest
      || await readCatalogSnapshotLogicalIdentity(snapshotRoot) !== options.logicalIdentity
    ) throw new CatalogGenerationError({
      code: 'catalogGenerationPublishFailed',
      sourceId: options.resolution.sourceId,
      message: `Catalog source "${options.resolution.sourceId}" changed before store repair. Run source sync again.`,
    });
    const metadata: CatalogGenerationMetadataV1 = {
      schemaVersion: 1,
      logicalIdentity: options.logicalIdentity,
      catalogVersion: validation.manifest.catalogVersion,
      channel: validation.manifest.channel,
      manifestDigest: validation.manifestDigest,
      snapshotDigest: validation.snapshotDigest,
      requiredAwCapabilities: normalizeAwCapabilities(validation.manifest.requires.aw.capabilities ?? []),
    };
    await fs.writeFile(
      path.join(stagingDir, CATALOG_STORE_METADATA_FILE),
      `${JSON.stringify(metadata, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    await validateEntry({ location: {
      ...location,
      entryDir: stagingDir,
      metadataPath: path.join(stagingDir, CATALOG_STORE_METADATA_FILE),
      snapshotRoot,
    } });
    options.signal?.throwIfAborted();
    const cleanup = async (): Promise<void> => {
      await fs.remove(stagingDir).catch(() => undefined);
      if (quarantined && !await fs.pathExists(location.entryDir)) {
        await fs.rename(quarantineDir, location.entryDir).catch(() => undefined);
      }
    };
    return {
      async commit() {
        if (committed) throw new CatalogGenerationError({
          code: 'catalogGenerationPublishFailed',
          sourceId: options.resolution.sourceId,
          message: `Catalog store repair for source "${options.resolution.sourceId}" was already committed.`,
        });
        let installedReplacement = false;
        try {
          const targetExists = await fs.lstat(location.entryDir)
            .then(() => true)
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return false;
              throw error;
            });
          if (targetExists) {
            await fs.rename(location.entryDir, quarantineDir);
            quarantined = true;
          }
          try {
            await fs.rename(stagingDir, location.entryDir);
            installedReplacement = true;
          } catch (error) {
            if (quarantined && !await fs.pathExists(location.entryDir)) {
              await fs.rename(quarantineDir, location.entryDir);
              quarantined = false;
            }
            throw error;
          }
          const entry = await validateEntry({ location });
          committed = true;
          if (quarantined) await fs.remove(quarantineDir).catch(() => {
            try {
              process.emitWarning('Catalog store repair succeeded, but quarantine cleanup failed.', {
                code: 'AW_CATALOG_STORE_QUARANTINE_CLEANUP_FAILED',
              });
            } catch {
              // Cleanup diagnostics cannot replace the repair result.
            }
          });
          quarantined = false;
          return { ...entry, reused: false };
        } catch (error) {
          if (quarantined) {
            if (installedReplacement) {
              await fs.remove(location.entryDir).catch(() => undefined);
            }
            if (!await fs.pathExists(location.entryDir)) {
              await fs.rename(quarantineDir, location.entryDir).then(() => {
                quarantined = false;
              }).catch(() => undefined);
            }
          }
          if (error instanceof CatalogGenerationError) throw error;
          throw new CatalogGenerationError({
            code: 'catalogGenerationPublishFailed',
            sourceId: options.resolution.sourceId,
            message: `Cannot repair the Catalog store entry for source "${options.resolution.sourceId}".`,
            cause: error,
          });
        }
      },
      cleanup,
    };
  } catch (error) {
    await fs.remove(stagingDir).catch(() => undefined);
    if (error instanceof CatalogGenerationError) throw error;
    throw new CatalogGenerationError({
      code: 'catalogGenerationPublishFailed',
      sourceId: options.resolution.sourceId,
      message: `Cannot prepare the Catalog store repair for source "${options.resolution.sourceId}".`,
      cause: error,
    });
  }
}

export async function replaceDamagedCatalogStoreEntry(options: {
  resolution: CatalogSourceResolution;
  logicalIdentity: string;
  snapshotDigest: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<CatalogStoreEntry> {
  const prepared = await prepareCatalogStoreEntryRepair(options);
  try {
    return await prepared.commit();
  } finally {
    await prepared.cleanup();
  }
}
