import {
  compareCatalogGenerationFreshness,
  probeCatalogSourceRepairGeneration,
  readCatalogGenerationStatus,
  syncCatalogSourceGeneration,
  type CatalogGenerationServiceRuntime,
} from '../utils/catalog-generation-service.js';
import { CatalogGenerationError } from '../utils/catalog-generation-error.js';
import { readCatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import type {
  CatalogGenerationActiveV1,
  CatalogGenerationCandidateEvidence,
} from '../types.js';

interface SyncOptions {
  sourceId: string;
  cliVersion: string;
  cwd?: string;
  check?: boolean;
  impactConfirmed?: boolean;
  replaceDamaged?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
  expectedCandidate?: CatalogGenerationCandidateEvidence;
  expectedActive?: CatalogGenerationActiveV1 | null;
  expectedConfigDigest?: string;
  expectedImpactDigest?: string;
}

export async function syncCatalogSourceCommand(options: SyncOptions): Promise<Awaited<ReturnType<typeof syncCatalogSourceGeneration>>> {
  const env = options.env ?? process.env;
  return syncCatalogSourceGeneration({ ...options, env });
}

// A successful remote check proves that the candidate can be read. A sync
// preview must also reject a stale replacement or an ineligible generation.
export async function previewCatalogSourceSync(options: SyncOptions) {
  const { sourceId } = options;
  const env = { ...(options.env ?? process.env) };
  const result = await syncCatalogSourceCommand({ ...options, env, check: true });
  const { active, impact, resolution } = result;
  if (!active) return result;
  const [status] = (await readCatalogGenerationStatus({ sourceId, env })).sources;
  if (!status || status.active?.snapshotDigest !== active.snapshotDigest || options.replaceDamaged && !status.errorCode) {
    throw new CatalogGenerationError({ code: 'catalogGenerationReviewStale', sourceId, impact,
      message: 'The Active source changed or does not need replacement.' });
  }
  if (status.errorCode && !options.replaceDamaged) {
    await probeCatalogSourceRepairGeneration({ ...options, env, expectedActive: active });
  }
  if (!status.configMatchesActive) return result;
  if (active.logicalIdentity !== resolution.logicalIdentity) {
    throw new CatalogGenerationError({ code: 'catalogLogicalIdentityChanged', sourceId, impact,
      message: 'The candidate has a different Catalog identity.' });
  }
  if (status.catalogVersion && active.snapshotDigest !== resolution.snapshotDigest) {
    const source = (await readCatalogSourcesConfigSnapshot(env)).config.sources.find(entry => entry.id === sourceId);
    if (!source) throw new CatalogGenerationError({ code: 'catalogGenerationSourceMissing', sourceId, impact,
      message: 'The selected Catalog source is no longer configured.' });
    const { state } = compareCatalogGenerationFreshness({ sourceType: source.type,
      active: { ...active, catalogVersion: status.catalogVersion },
      candidate: { ...resolution, sourceConfigFingerprint: active.sourceConfigFingerprint } });
    if (state === 'versionConflict' || state === 'rollbackDetected') {
      throw new CatalogGenerationError({ code: state === 'versionConflict' ? 'catalogVersionConflict' : 'catalogRollbackDetected',
        sourceId, impact, message: 'Changed Git Catalog content requires a newer Catalog version.' });
    }
  }
  return result;
}

export {
  readCatalogGenerationStatus as catalogSourceStatusCommand,
  readRemoteCatalogGenerationStatus as catalogSourceRemoteStatusCommand,
} from '../utils/catalog-generation-service.js';
