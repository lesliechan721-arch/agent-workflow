import path from 'node:path';

import {
  readCatalogSnapshotTransport as readCoreCatalogSnapshotTransport,
  validateCatalogSnapshotComplete as validateCoreCatalogSnapshotComplete,
  validateCatalogSnapshotPluginEntriesComplete as validateCoreCatalogSnapshotPluginEntriesComplete,
  validateCatalogSnapshotTransport as validateCoreCatalogSnapshotTransport,
} from '@lesliechan721/aw-plugin-core';

import { CURRENT_CATALOG_MANIFEST_FILE } from '../constants.js';
import type { DebugLogger } from '../output/model.js';
import { measureCatalogPerformanceStage } from './catalog-performance.js';
import type { CatalogManifestV7 } from '../types.js';
import { calculateFileDigest } from './bundle-integrity.js';

export interface CatalogSnapshotValidation {
  rootDir: string;
  manifest: CatalogManifestV7;
  manifestDigest: string;
  snapshotDigest: string;
}

async function withManifestDigest<T extends Omit<CatalogSnapshotValidation, 'manifestDigest'>>(
  validation: T,
): Promise<T & { manifestDigest: string }> {
  return {
    ...validation,
    manifestDigest: await calculateFileDigest(
      path.join(validation.rootDir, CURRENT_CATALOG_MANIFEST_FILE),
    ),
  };
}

export async function readCatalogSnapshotTransport(rootDir: string): Promise<CatalogSnapshotValidation & {
  validateEntries: Awaited<ReturnType<typeof readCoreCatalogSnapshotTransport>>['validateEntries'];
  invalidateEntryReads: Awaited<ReturnType<typeof readCoreCatalogSnapshotTransport>>['invalidateEntryReads'];
}> {
  return withManifestDigest(await readCoreCatalogSnapshotTransport(rootDir));
}

export async function validateCatalogSnapshotTransport(rootDir: string, debugLogger?: DebugLogger): Promise<CatalogSnapshotValidation> {
  return measureCatalogPerformanceStage(debugLogger, 'catalog.transport.validate', async () =>
    withManifestDigest(await validateCoreCatalogSnapshotTransport(rootDir)));
}

export async function validateCatalogSnapshotComplete(rootDir: string): Promise<CatalogSnapshotValidation> {
  return withManifestDigest(await validateCoreCatalogSnapshotComplete(rootDir));
}

export async function validateCatalogSnapshotPluginEntriesComplete(
  rootDir: string,
  pluginNames: readonly string[],
): Promise<CatalogSnapshotValidation> {
  return withManifestDigest(await validateCoreCatalogSnapshotPluginEntriesComplete(rootDir, pluginNames));
}
