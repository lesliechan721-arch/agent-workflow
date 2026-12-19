import path from 'node:path';

import fs from 'fs-extra';
import { createOrdinaryTempDir, copyFilterExcludingOsMetadata } from '@lesliechan721/aw-plugin-core/fs-entries';

import type {
  CatalogProviderRuntimeOptions,
  CatalogSourceResolution,
  PathCatalogSource,
} from '../types.js';
import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import { CatalogProviderCompatibilityError } from './catalog-public-error.js';
import type { DebugLogger } from '../output/model.js';
import { transportValidationCache, validateCatalogSnapshotTransport } from './catalog-snapshot.js';
import { calculateCatalogSourceIdentity } from './catalog-source-identity.js';
import { checkAwCapabilitySupport } from './manifest.js';
import { readCatalogSnapshotLogicalIdentity } from './catalog-generation-store.js';
import {
  canonicalizePathThroughExistingAncestorSync,
  ensureRegularDirectoryPath,
  resolveAwHome,
} from './state-paths.js';

type PathProviderOptions = CatalogProviderRuntimeOptions & { debugLogger?: DebugLogger };

export interface PreparedPathCatalogSource {
  readonly sourceId: string;
  readonly sourceIdentity: string;
  readonly logicalIdentity: string;
  readonly requestedRef: 'path';
  readonly resolvedCommit: `path:${string}`;
  readonly manifest: CatalogSourceResolution['manifest'];
  readonly manifestDigest: string;
  readonly snapshotDigest: string;
  materialize(): Promise<CatalogSourceResolution>;
  cleanup(): Promise<void>;
}

async function preparePathCatalogSource(
  source: PathCatalogSource,
  options: PathProviderOptions,
): Promise<PreparedPathCatalogSource> {
  options.signal?.throwIfAborted();
  const sourceIdentity = await calculateCatalogSourceIdentity(source);
  const sourceRoot = await fs.realpath(source.path);
  const before = await validateCatalogSnapshotTransport(sourceRoot, options.debugLogger, 'source');
  const requiredCapabilities = before.manifest.requires.aw.capabilities ?? [];
  const support = checkAwCapabilitySupport(requiredCapabilities, IMPLEMENTED_AW_CAPABILITIES);
  if (!support.supported) {
    throw new CatalogProviderCompatibilityError({
      sourceId: source.id,
      requiredCapabilities,
      missingCapabilities: support.missing,
      availableCapabilities: IMPLEMENTED_AW_CAPABILITIES,
    });
  }
  const observation = {
    sourceId: source.id, sourceIdentity,
    logicalIdentity: await readCatalogSnapshotLogicalIdentity(sourceRoot),
    requestedRef: 'path' as const,
    resolvedCommit: `path:${before.snapshotDigest}` as const,
    manifest: before.manifest, manifestDigest: before.manifestDigest, snapshotDigest: before.snapshotDigest,
  };
  let stagingDir: string | undefined;
  let resolution: CatalogSourceResolution | undefined;
  let materializing: Promise<CatalogSourceResolution> | undefined;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (resolution) transportValidationCache.delete(resolution);
    if (stagingDir) await fs.remove(stagingDir);
  };
  const materialize = async (): Promise<CatalogSourceResolution> => {
    options.signal?.throwIfAborted();
    const temporaryRoot = path.join(
      canonicalizePathThroughExistingAncestorSync(resolveAwHome(options.env ?? process.env)), 'tmp',
    );
    await ensureRegularDirectoryPath(temporaryRoot, 'Catalog provider temporary directory');
    stagingDir = await createOrdinaryTempDir(temporaryRoot, 'catalog-path-');
    try {
      await fs.copy(sourceRoot, stagingDir, {
        dereference: false,
        preserveTimestamps: true,
        filter: async (sourcePath) => {
          options.signal?.throwIfAborted();
          return copyFilterExcludingOsMetadata(sourcePath);
        },
      });
      const copied = await validateCatalogSnapshotTransport(stagingDir, options.debugLogger, 'staging');
      const after = await validateCatalogSnapshotTransport(sourceRoot, options.debugLogger, 'source');
      if (
        before.manifestDigest !== copied.manifestDigest
        || before.snapshotDigest !== copied.snapshotDigest
        || after.manifestDigest !== copied.manifestDigest
        || after.snapshotDigest !== copied.snapshotDigest
        || await readCatalogSnapshotLogicalIdentity(stagingDir) !== observation.logicalIdentity
      ) throw new Error(`Catalog path source "${source.id}" changed during snapshot copy.`);
      resolution = { ...observation, ...copied, transport: 'path', cleanup };
      transportValidationCache.set(resolution, Object.freeze({ ...copied }));
      return resolution;
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw error;
    }
  };
  return {
    ...observation,
    materialize() {
      if (cleaned) throw new Error('Cannot materialize cleaned Catalog Path staging.');
      return materializing ??= materialize();
    },
    cleanup,
  };
}

/** @internal Provider bridge for source sync. */
export const catalogPathProviderInternal = {
  prepare: preparePathCatalogSource,
  async resolve(source: PathCatalogSource, options: PathProviderOptions): Promise<CatalogSourceResolution> {
    return (await preparePathCatalogSource(source, options)).materialize();
  },
};
