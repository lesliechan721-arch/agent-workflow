import type { DebugLogger } from '../output/model.js';
import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import type {
  CatalogActivationMode,
  CatalogGenerationActiveV1,
  CatalogGenerationCandidateComparison,
  CatalogGenerationCandidateEvidence,
  CatalogGenerationLastSyncV1,
  CatalogGenerationSyncResult,
  CatalogManifestV7,
  CatalogSourceImpact,
  CatalogSourceGenerationStateV1,
  CatalogSource,
  CatalogSourceResolution,
} from '../types.js';
import {
  isCurrentProcessHoldingAwHomeMutationLock,
  withAwHomeMutationLock,
} from './aw-home-mutation-lock.js';
import { CatalogGenerationError, catalogGenerationErrorCode } from './catalog-generation-error.js';
import {
  createCatalogStoreKey,
  prepareCatalogStoreEntryRepair,
  publishCatalogStoreEntry,
  readCatalogSnapshotLogicalIdentity,
  readCatalogStoreEntry,
  type CatalogStoreEntry,
} from './catalog-generation-store.js';
import {
  readCatalogGenerationState,
  replaceInvalidCatalogGenerationState,
  withCatalogGenerationStateTransaction,
} from './catalog-generation-state.js';
export { removeCatalogSourceGenerationState } from './catalog-generation-state.js';
import { transportValidationCache, validateCatalogSnapshotTransport } from './catalog-snapshot.js';
import { calculateCatalogSourceConfigFingerprint, calculateCatalogSourceIdentity } from './catalog-source-identity.js';
import { readCatalogSourcesConfigSnapshot, resolveCatalogSourceRef } from './catalog-sources.js';
import { measureCatalogPerformanceStage } from './catalog-performance.js';
import { CatalogProviderCompatibilityError, sanitizeCatalogSourceError } from './catalog-public-error.js';
import { catalogGitProviderInternal, matchObservedGitRef } from './git-catalog-provider.js';
import { catalogPathProviderInternal } from './path-catalog-provider.js';
import {
  readValidatedCatalogGenerationStoreEntry,
  readVerifiedCatalogStoreManifest,
  type VerifiedCatalogStoreManifest,
  resolveValidatedActiveCatalogGeneration,
} from './catalog-generation-resolver.js';
import { compareStrictSemVer } from './manifest.js';
import {
  projectCatalogCapabilityCompatibility,
  type CatalogCapabilityCompatibility,
} from './catalog-capability-projection.js';
import {
  calculateCatalogSourceImpactDigest,
  catalogSourceImpactRequiresConfirmation,
  inspectCatalogSourceImpact,
  readCatalogFragmentGraphSnapshot,
  type CatalogFragmentGraphSnapshot,
} from './catalog-source-impact.js';

export interface CatalogGenerationProviderSet {
  git: typeof catalogGitProviderInternal.resolve;
  path: typeof catalogPathProviderInternal.resolve;
}

export interface CatalogGenerationServiceRuntime {
  onContention?: (status: 'start' | 'done' | 'fail') => void;
  providers?: CatalogGenerationProviderSet;
  prepareGit?: typeof catalogGitProviderInternal.prepare;
  preparePath?: typeof catalogPathProviderInternal.prepare;
  debugLogger?: DebugLogger;
  probeGitRef?: typeof catalogGitProviderInternal.probeRef;
  now?: () => Date;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  validatingStoreEntries?: Map<string, Promise<CatalogStoreEntry>>;
  afterCandidateResolved?: () => Promise<void>;
  afterRecoveryStorePublished?: () => Promise<void>;
  afterInactiveStoreRepairPrepared?: () => Promise<void>;
  inspectSourceImpact?: typeof inspectCatalogSourceImpact;
}

export interface CatalogGenerationProbeResult {
  sourceId: string;
  candidate: CatalogGenerationCandidateEvidence;
  manifest: CatalogManifestV7;
  fragmentSnapshot?: CatalogFragmentGraphSnapshot;
}

export type CatalogGenerationFreshnessState =
  | 'current'
  | 'updateAvailable'
  | 'localChangesAvailable'
  | 'versionConflict'
  | 'rollbackDetected'
  | 'incompatible'
  | 'fixed';

export interface CatalogGenerationFreshnessResult {
  sourceId: string;
  state: CatalogGenerationFreshnessState;
  activeVersion?: string;
  activeResolvedCommit?: string;
  candidate?: CatalogGenerationCandidateEvidence;
  errorCode?: 'catalogLogicalIdentityChanged';
  reusableCandidate?: CatalogGenerationReusableCandidate;
}

export interface CatalogGenerationReusableCandidate {
  probe: CatalogGenerationProbeResult;
  sourceConfigFingerprint: string;
  activeStoreKey: string | null;
}

export interface CatalogGenerationStatusEntry {
  sourceId: string;
  configuredSourceIdentity: string;
  active?: CatalogGenerationActiveV1;
  activeReady: boolean;
  configMatchesActive: boolean;
  catalogVersion?: string;
  channel?: 'latest' | 'beta';
  storeKey?: string;
  lastSync?: CatalogGenerationLastSyncV1;
  compatibility: CatalogCapabilityCompatibility | null;
  errorCode?: string;
}

export interface CatalogGenerationStatusPayload {
  catalogGenerationStatusSchemaVersion: 2;
  sources: CatalogGenerationStatusEntry[];
}

type ResolvedCandidate = {
  source: CatalogSource;
  resolution: CatalogSourceResolution;
  candidate: CatalogGenerationCandidateEvidence;
  reusedActive?: ReusedActiveCandidate;
};

export interface ReusedActiveCandidate {
  readonly kind: CatalogSource['type'];
  readonly active: CatalogGenerationActiveV1;
  readonly reviewedStore?: CatalogStoreEntry;
  materialize(): Promise<ResolvedCandidate>;
}

export interface PreparedCatalogSourceCandidate {
  readonly sourceId: string;
  readonly resolution: CatalogSourceResolution;
  readonly candidate: CatalogGenerationCandidateEvidence;
  readonly reusedActive?: ReusedActiveCandidate;
  readonly opaqueScriptRan: () => boolean;
}

function assertNotHoldingAwHomeMutationLock(env: NodeJS.ProcessEnv, sourceId: string): void {
  if (isCurrentProcessHoldingAwHomeMutationLock(env)) {
    throw new Error(
      `Internal invariant violation: Catalog source "${sourceId}" resolution or activation must not run while holding the AW_HOME mutation lock.`,
    );
  }
}

function logCatalogActivateEvent(
  debugLogger: DebugLogger | undefined,
  event: 'catalog.activate.reusePrepared' | 'catalog.activate.reverifyAfterScript' | 'catalog.activate.stale',
  data: { sourceId: string; reasonCode?: string },
): void {
  if (!debugLogger) return;
  void Promise.resolve().then(() => debugLogger.log({
    type: event,
    level: 'debug',
    target: 'debugLog',
    message: `Catalog activation event: ${event}.`,
    data,
  })).catch(() => undefined);
}

type CandidateContinuity = Pick<
  CatalogGenerationCandidateEvidence,
  'sourceConfigFingerprint' | 'sourceIdentity'
> & { resolvedCommit?: string };

const CANDIDATE_FIELDS: ReadonlyArray<keyof CatalogGenerationCandidateEvidence> = [
  'sourceConfigFingerprint', 'sourceIdentity', 'logicalIdentity', 'requestedRef',
  'resolvedCommit', 'catalogVersion', 'channel', 'manifestDigest', 'snapshotDigest',
];

function now(runtime?: CatalogGenerationServiceRuntime): string {
  return (runtime?.now?.() ?? new Date()).toISOString();
}

function warnCleanupFailure(sourceId: string): void {
  try {
    process.emitWarning(`Catalog provider staging cleanup failed for source "${sourceId}".`, {
      code: 'AW_CATALOG_PROVIDER_CLEANUP_FAILED',
    });
  } catch {
    // Cleanup diagnostics cannot replace the operation result.
  }
}

async function resolveProvider(options: {
  source: CatalogSource;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<CatalogSourceResolution> {
  const providers = options.runtime?.providers ?? {
    git: catalogGitProviderInternal.resolve,
    path: catalogPathProviderInternal.resolve,
  };
  const runtime = {
    cliVersion: options.cliVersion, env: options.env, signal: options.signal,
    debugLogger: options.runtime?.debugLogger,
  };
  return options.source.type === 'git'
    ? providers.git(options.source, runtime)
    : providers.path(options.source, runtime);
}

function assertProviderIdentity(source: CatalogSource, sourceIdentity: string, result: {
  sourceId: string; sourceIdentity: string;
}): void {
  if (result.sourceId !== source.id || result.sourceIdentity !== sourceIdentity) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationIdentityMismatch', sourceId: source.id,
      message: `Catalog provider returned mismatched identity for source "${source.id}".`,
    });
  }
}

function assertCapabilitySupport(sourceId: string, store: VerifiedCatalogStoreManifest): void {
  const compatibility = projectCatalogCapabilityCompatibility(store.metadata.requiredAwCapabilities);
  if (compatibility.state === 'unsupported') {
    throw new CatalogProviderCompatibilityError({
      sourceId, ...compatibility, availableCapabilities: IMPLEMENTED_AW_CAPABILITIES,
    });
  }
}

async function validateResolution(source: CatalogSource, sourceIdentity: string,
  resolution: CatalogSourceResolution, debugLogger?: DebugLogger): Promise<ResolvedCandidate> {
  try {
    assertProviderIdentity(source, sourceIdentity, resolution);
    const validation = transportValidationCache.get(resolution)
      ?? await validateCatalogSnapshotTransport(resolution.rootDir, debugLogger, 'staging');
    if (
      validation.rootDir !== resolution.rootDir
      || validation.manifestDigest !== resolution.manifestDigest
      || validation.snapshotDigest !== resolution.snapshotDigest
    ) throw new CatalogGenerationError({
      code: 'catalogGenerationIdentityMismatch', sourceId: source.id,
      message: `Catalog provider returned mismatched snapshot evidence for source "${source.id}".`,
    });
    return {
      source,
      resolution,
      candidate: {
        sourceConfigFingerprint: calculateCatalogSourceConfigFingerprint(source),
        sourceIdentity,
        logicalIdentity: await readCatalogSnapshotLogicalIdentity(resolution.rootDir),
        catalogVersion: validation.manifest.catalogVersion,
        channel: validation.manifest.channel,
        requestedRef: resolution.requestedRef,
        resolvedCommit: resolution.resolvedCommit,
        manifestDigest: validation.manifestDigest,
        snapshotDigest: validation.snapshotDigest,
      },
    };
  } catch (error) {
    await resolution.cleanup().catch(() => warnCleanupFailure(source.id));
    throw error;
  }
}

function storeMatchesActive(store: VerifiedCatalogStoreManifest, active: CatalogGenerationActiveV1): boolean {
  return store.metadata.logicalIdentity === active.logicalIdentity
    && store.metadata.snapshotDigest === active.snapshotDigest
    && store.metadata.manifestDigest === active.manifestDigest;
}

async function readActiveStore(active: CatalogGenerationActiveV1, env: NodeJS.ProcessEnv,
  debugLogger?: DebugLogger): Promise<CatalogStoreEntry> {
  const store = await readCatalogStoreEntry({ ...active, env, debugLogger });
  if (!storeMatchesActive(store, active)) throw new CatalogGenerationError({
    code: 'catalogGenerationIdentityMismatch', message: 'Active does not match store metadata.',
  });
  return store;
}

async function resolveCandidate(options: {
  sourceId: string;
  source?: CatalogSource;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
  reuseActive?: CatalogGenerationActiveV1;
  reviewedStore?: CatalogStoreEntry | null;
  reviewedManifest?: VerifiedCatalogStoreManifest;
  preferRemoteObservation?: boolean;
}): Promise<ResolvedCandidate> {
  const source = options.source ?? (await readCatalogSourcesConfigSnapshot(options.env)).config.sources
    .find((entry) => entry.id === options.sourceId);
  if (!source) throw new CatalogGenerationError({
    code: 'catalogGenerationSourceMissing', sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" is not configured.`,
  });
  const sourceIdentity = await calculateCatalogSourceIdentity(source);
  const active = options.reuseActive;
  if (active?.sourceIdentity === sourceIdentity
    && active.sourceConfigFingerprint === calculateCatalogSourceConfigFingerprint(source)) {
    const providers = options.runtime?.providers;
    const prepareGit = options.runtime?.prepareGit
      ?? (!providers || providers.git === catalogGitProviderInternal.resolve ? catalogGitProviderInternal.prepare : undefined);
    const preparePath = options.runtime?.preparePath
      ?? (!providers || providers.path === catalogPathProviderInternal.resolve ? catalogPathProviderInternal.prepare : undefined);
    const runtime = {
      cliVersion: options.cliVersion, env: options.env, signal: options.signal, debugLogger: options.runtime?.debugLogger,
    };
    const prepared = source.type === 'git'
      ? await prepareGit?.(source, {
        ...runtime,
        preferRemoteObservation: options.preferRemoteObservation === true
          && active.resolvedCommit.length === 40 && !active.resolvedRefObject,
      })
      : await preparePath?.(source, runtime);
    if (prepared) {
      try {
        assertProviderIdentity(source, sourceIdentity, prepared);
        const materialize = async () => validateResolution(source, sourceIdentity,
          await prepared.materialize(), runtime.debugLogger);
        const matched = 'fixed' in prepared
          ? !prepared.fixed && matchObservedGitRef(prepared, active)
          : prepared.snapshotDigest === active.snapshotDigest && prepared.manifestDigest === active.manifestDigest
            && prepared.logicalIdentity === active.logicalIdentity && { resolvedCommit: prepared.resolvedCommit };
        if (matched) {
          const reviewedStore = options.reviewedStore === undefined && !options.reviewedManifest
            ? await readActiveStore(active, options.env, runtime.debugLogger).catch(() => null)
            : options.reviewedStore;
          const store = reviewedStore ?? options.reviewedManifest;
          if (store && storeMatchesActive(store, active)) {
            assertCapabilitySupport(source.id, store);
            const candidate = {
              sourceConfigFingerprint: active.sourceConfigFingerprint,
              sourceIdentity, logicalIdentity: active.logicalIdentity,
              requestedRef: prepared.requestedRef, resolvedCommit: matched.resolvedCommit,
              manifestDigest: active.manifestDigest, snapshotDigest: active.snapshotDigest,
              catalogVersion: store.metadata.catalogVersion, channel: store.metadata.channel,
            };
            return {
              source, candidate,
              resolution: {
                ...candidate, ...matched, sourceId: source.id, transport: source.type, rootDir: store.snapshotRoot,
                manifest: store.manifest, cleanup: () => prepared.cleanup(),
              },
              reusedActive: {
                kind: source.type, active, materialize,
                reviewedStore: reviewedStore ?? undefined,
              },
            };
          }
        }
        return await materialize();
      } catch (error) {
        await prepared.cleanup().catch(() => warnCleanupFailure(source.id));
        throw error;
      }
    }
  }
  return validateResolution(source, sourceIdentity,
    await resolveProvider({ ...options, source }), options.runtime?.debugLogger);
}

export function compareCatalogGenerationCandidates(
  expected: CatalogGenerationCandidateEvidence,
  actual: CatalogGenerationCandidateEvidence,
): CatalogGenerationCandidateComparison {
  const changedFields = CANDIDATE_FIELDS.filter((field) => expected[field] !== actual[field]);
  return { matches: changedFields.length === 0, changedFields };
}

export function compareCatalogGenerationFreshness(options: {
  sourceType: CatalogSource['type'];
  active?: {
    logicalIdentity: string;
    catalogVersion: string;
    snapshotDigest: string;
    resolvedCommit: string;
  };
  candidate: CatalogGenerationCandidateEvidence;
}): Omit<CatalogGenerationFreshnessResult, 'sourceId'> {
  const active = options.active;
  if (!active) {
    return {
      state: options.sourceType === 'path' ? 'localChangesAvailable' : 'updateAvailable',
      candidate: options.candidate,
    };
  }
  const base = {
    activeVersion: active.catalogVersion,
    activeResolvedCommit: active.resolvedCommit,
    candidate: options.candidate,
  };
  if (active.logicalIdentity !== options.candidate.logicalIdentity) {
    return { ...base, state: 'incompatible', errorCode: 'catalogLogicalIdentityChanged' };
  }
  if (active.snapshotDigest === options.candidate.snapshotDigest) {
    return { ...base, state: 'current' };
  }
  if (options.sourceType === 'path') {
    return { ...base, state: 'localChangesAvailable' };
  }
  const relation = compareStrictSemVer(options.candidate.catalogVersion, active.catalogVersion);
  if (relation > 0) return { ...base, state: 'updateAvailable' };
  if (relation < 0) return { ...base, state: 'rollbackDetected' };
  return { ...base, state: 'versionConflict' };
}

function publicEvidence(candidate: CatalogGenerationCandidateEvidence) {
  const { sourceConfigFingerprint: _fingerprint, ...evidence } = candidate;
  return evidence;
}

function gitRefProvenance(resolution: CatalogSourceResolution): Pick<CatalogGenerationActiveV1, 'resolvedRefObject'> {
  return resolution.transport === 'git' && resolution.resolvedRefObject
    ? { resolvedRefObject: resolution.resolvedRefObject } : {};
}

function sameActive(
  active: CatalogGenerationActiveV1 | undefined,
  next: Omit<CatalogGenerationActiveV1, 'activatedAt'>,
): active is CatalogGenerationActiveV1 {
  return Boolean(active)
    && active!.sourceConfigFingerprint === next.sourceConfigFingerprint
    && active!.sourceIdentity === next.sourceIdentity
    && active!.requestedRef === next.requestedRef
    && active!.resolvedCommit === next.resolvedCommit
    && active!.logicalIdentity === next.logicalIdentity
    && active!.manifestDigest === next.manifestDigest
    && active!.snapshotDigest === next.snapshotDigest;
}

const ACTIVE_FIELDS: ReadonlyArray<keyof CatalogGenerationActiveV1> = [
  'sourceConfigFingerprint', 'sourceIdentity', 'requestedRef', 'resolvedCommit', 'resolvedRefObject',
  'logicalIdentity', 'manifestDigest', 'snapshotDigest', 'activatedAt',
];

function assertExpectedActive(
  sourceId: string,
  current: CatalogGenerationActiveV1 | undefined,
  expected: CatalogGenerationActiveV1 | null | undefined,
): void {
  if (expected === undefined) return;
  const matches = expected === null
    ? current === undefined
    : current !== undefined && ACTIVE_FIELDS.every((field) => current[field] === expected[field]);
  if (!matches) throw new CatalogGenerationError({
    code: 'catalogGenerationReviewStale',
    sourceId,
    message: `Active Catalog for source "${sourceId}" changed after review. Review it again.`,
  });
}

async function assertCurrentSource(options: {
  sourceId: string;
  candidate: CandidateContinuity;
  env: NodeJS.ProcessEnv;
  expectedConfigDigest?: string;
}): Promise<CatalogSource> {
  const config = await readCatalogSourcesConfigSnapshot(options.env);
  if (options.expectedConfigDigest && config.digest !== options.expectedConfigDigest) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" configuration changed after review. Review it again.`,
    });
  }
  const source = config.config.sources.find((entry) => entry.id === options.sourceId);
  if (!source) throw new CatalogGenerationError({
    code: 'catalogGenerationSourceMissing', sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" was removed during sync.`,
  });
  if (
    calculateCatalogSourceConfigFingerprint(source) !== options.candidate.sourceConfigFingerprint
    || await calculateCatalogSourceIdentity(source) !== options.candidate.sourceIdentity
  ) throw new CatalogGenerationError({
    code: 'catalogGenerationIdentityMismatch', sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" changed during sync. Run sync again.`,
  });
  return source;
}

async function enforceCatalogActivationCandidatePolicy(options: {
  sourceId: string;
  source: CatalogSource;
  active: CatalogGenerationActiveV1 | undefined;
  candidate: CatalogGenerationCandidateEvidence;
  mode: CatalogActivationMode;
  env: NodeJS.ProcessEnv;
  currentStore?: VerifiedCatalogStoreManifest;
  debugLogger?: DebugLogger;
}): Promise<{ preserveActive: boolean; currentManifest?: CatalogManifestV7; currentSnapshotRoot?: string }> {
  const configuredChanged = Boolean(options.active)
    && (options.active!.sourceConfigFingerprint !== options.candidate.sourceConfigFingerprint
      || options.active!.sourceIdentity !== options.candidate.sourceIdentity);
  if (options.mode === 'explicitSourceChange' && options.active && !configuredChanged) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" no longer has a verified source configuration change.`,
    });
  }
  if (options.mode === 'exactRepair') {
    if (!options.active
      || options.active.logicalIdentity !== options.candidate.logicalIdentity
      || options.active.snapshotDigest !== options.candidate.snapshotDigest
      || options.active.manifestDigest !== options.candidate.manifestDigest
      || options.active.resolvedCommit !== options.candidate.resolvedCommit) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" no longer matches the exact repair target.`,
      });
    }
    await readCatalogStoreEntry({
      logicalIdentity: options.active.logicalIdentity,
      snapshotDigest: options.active.snapshotDigest,
      env: options.env,
    }).then(() => {
      throw new CatalogGenerationError({
        code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" Active entry is no longer damaged. Review it again.`,
      });
    }).catch((error) => {
      if (error instanceof CatalogGenerationError
        && error.code === 'catalogGenerationReviewStale') throw error;
    });
    return { preserveActive: true };
  }
  if (!options.active) return { preserveActive: false };
  if (options.mode === 'normal'
    && options.active.logicalIdentity !== options.candidate.logicalIdentity) {
    throw new CatalogGenerationError({
      code: 'catalogLogicalIdentityChanged', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" changed logical identity without a verified source configuration change.`,
    });
  }
  if (options.mode === 'replaceDamaged') {
    if (options.active.logicalIdentity !== options.candidate.logicalIdentity && !configuredChanged) {
      throw new CatalogGenerationError({
        code: 'catalogLogicalIdentityChanged', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" changed logical identity without a verified source configuration change.`,
      });
    }
    await readCatalogStoreEntry({
      logicalIdentity: options.active.logicalIdentity,
      snapshotDigest: options.active.snapshotDigest,
      env: options.env,
    }).then(() => {
      throw new CatalogGenerationError({
        code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" Active entry is no longer damaged. Review it again.`,
      });
    }).catch((error) => {
      if (error instanceof CatalogGenerationError
        && error.code === 'catalogGenerationReviewStale') throw error;
    });
    return { preserveActive: false };
  }
  let previous;
  try {
    previous = options.currentStore && storeMatchesActive(options.currentStore, options.active)
      ? options.currentStore : await readActiveStore(options.active, options.env, options.debugLogger);
  } catch (error) {
    throw new CatalogGenerationError({
      code: 'catalogReplaceDamagedRequired', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" Active entry is damaged. Repair it or use --replace-damaged --yes.`,
      cause: error,
    });
  }
  if (options.source.type === 'git'
    && options.active.logicalIdentity === options.candidate.logicalIdentity
    && options.active.snapshotDigest === options.candidate.snapshotDigest) {
    return {
      currentManifest: previous.manifest,
      currentSnapshotRoot: previous.snapshotRoot,
      preserveActive: true,
    };
  }
  if (options.mode === 'explicitSourceChange') {
    return {
      currentManifest: previous.manifest,
      currentSnapshotRoot: previous.snapshotRoot,
      preserveActive: false,
    };
  }
  if (options.source.type === 'path') {
    return {
      currentManifest: previous.manifest,
      currentSnapshotRoot: previous.snapshotRoot,
      preserveActive: options.active.snapshotDigest === options.candidate.snapshotDigest,
    };
  }
  if (options.active.snapshotDigest === options.candidate.snapshotDigest) {
    return {
      currentManifest: previous.manifest,
      currentSnapshotRoot: previous.snapshotRoot,
      preserveActive: true,
    };
  }
  const relation = compareStrictSemVer(
    options.candidate.catalogVersion,
    previous.metadata.catalogVersion,
  );
  if (relation === 0) throw new CatalogGenerationError({
    code: 'catalogVersionConflict', sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" candidate has the same version with different content.`,
  });
  if (relation < 0) throw new CatalogGenerationError({
    code: 'catalogRollbackDetected', sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" candidate version is lower than the Active version.`,
  });
  return {
    currentManifest: previous.manifest,
    currentSnapshotRoot: previous.snapshotRoot,
    preserveActive: false,
  };
}

function enforceCatalogActivationImpactPolicy(options: {
  sourceId: string;
  impact: CatalogSourceImpact;
  impactConfirmed: boolean;
}): void {
  if (catalogSourceImpactRequiresConfirmation(options.impact) && !options.impactConfirmed) {
    throw new CatalogGenerationError({
      code: 'catalogImpactConfirmationRequired', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" has affected or unknown references. Use --yes after reviewing the impact.`,
      impact: options.impact,
    });
  }
}

function assertExpectedImpact(options: {
  sourceId: string;
  impact: CatalogSourceImpact;
  expectedImpactDigest?: string;
}): void {
  if (options.expectedImpactDigest
    && calculateCatalogSourceImpactDigest(options.impact) !== options.expectedImpactDigest) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationReviewStale',
      sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" impact changed after review. Review it again.`,
      impact: options.impact,
    });
  }
}

async function inspectActivationImpact(options: {
  sourceId: string;
  source: CatalogSource;
  cwd: string;
  env: NodeJS.ProcessEnv;
  mode: 'generation' | 'identityChange';
  candidateManifest: CatalogManifestV7;
  candidateSnapshotRoot: string;
  currentManifest?: CatalogManifestV7 | null;
  currentSnapshotRoot?: string;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<CatalogSourceImpact> {
  const inspect = options.runtime?.inspectSourceImpact ?? inspectCatalogSourceImpact;
  return measureCatalogPerformanceStage(options.runtime?.debugLogger, 'catalog.impact', () => inspect({
    sourceId: options.sourceId,
    cwd: options.cwd,
    env: options.env,
    sourcePrimary: options.source.primary,
    mode: options.mode,
    ...(options.mode === 'generation'
      ? {
          candidateManifest: options.candidateManifest,
          candidateSnapshotRoot: options.candidateSnapshotRoot,
          currentManifest: options.currentManifest,
          ...(options.currentSnapshotRoot ? { currentSnapshotRoot: options.currentSnapshotRoot } : {}),
        }
      : {}),
  }));
}

function assertStoreMatchesCandidate(
  sourceId: string,
  store: CatalogStoreEntry,
  candidate: CatalogGenerationCandidateEvidence,
): void {
  if (
    store.metadata.logicalIdentity !== candidate.logicalIdentity
    || store.metadata.manifestDigest !== candidate.manifestDigest
    || store.metadata.snapshotDigest !== candidate.snapshotDigest
  ) throw new CatalogGenerationError({
    code: 'catalogGenerationPublishFailed', sourceId,
    message: `Catalog store evidence does not match the validated candidate for source "${sourceId}".`,
  });
}

async function recordFailure(options: {
  sourceId: string;
  candidate?: CandidateContinuity;
  errorCode: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<void> {
  const candidate = options.candidate;
  if (!candidate || isCurrentProcessHoldingAwHomeMutationLock(options.env)) return;
  await withAwHomeMutationLock({
    env: options.env,
    signal: options.signal,
    onContention: options.runtime?.onContention,
    action: async () => {
      const binding = { ...options, candidate };
      await assertCurrentSource(binding);
      const lastSync: CatalogGenerationLastSyncV1 = {
        syncedAt: now(options.runtime), mode: 'sync', state: 'failed', errorCode: options.errorCode,
      };
      await withCatalogGenerationStateTransaction({
        env: options.env,
        beforeReplace: async () => { await assertCurrentSource(binding); },
        action: async (current) => ({
          state: {
            schemaVersion: 1,
            sources: {
              ...current.sources,
              [options.sourceId]: { ...current.sources[options.sourceId], lastSync },
            },
          },
          result: undefined,
        }),
      });
    },
  }).catch(() => undefined);
}

async function readCandidateContinuity(
  sourceId: string,
  env: NodeJS.ProcessEnv,
): Promise<CandidateContinuity | undefined> {
  const source = (await readCatalogSourcesConfigSnapshot(env)).config.sources
    .find((entry) => entry.id === sourceId);
  if (!source) return undefined;
  return {
    sourceConfigFingerprint: calculateCatalogSourceConfigFingerprint(source),
    sourceIdentity: await calculateCatalogSourceIdentity(source),
  };
}

/** Keep a validated temporary candidate available for read-only operation preparation. */
export async function withCatalogSourceCandidate<T>(options: {
  sourceId: string;
  cliVersion: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
  reuseActive?: CatalogGenerationActiveV1;
  preferRemoteObservation?: boolean;
  opaqueScriptRan?: () => boolean;
}, action: (value: PreparedCatalogSourceCandidate) => Promise<T>): Promise<T> {
  const env = options.env ?? process.env;
  const resolved = await resolveCandidate({
    ...options,
    env,
    reuseActive: options.reuseActive,
    preferRemoteObservation: options.preferRemoteObservation,
  });
  const prepared: PreparedCatalogSourceCandidate = {
    sourceId: options.sourceId,
    resolution: resolved.resolution,
    candidate: resolved.candidate,
    ...(resolved.reusedActive ? { reusedActive: resolved.reusedActive } : {}),
    opaqueScriptRan: options.opaqueScriptRan ?? (() => false),
  };
  try { return await action(prepared); }
  finally { await resolved.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId)); }
}

export async function probeCatalogSourceGeneration(options: {
  sourceId: string;
  source?: CatalogSource;
  cliVersion: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<CatalogGenerationProbeResult> {
  const env = options.env ?? process.env;
  let resolved: ResolvedCandidate | undefined;
  try {
    resolved = await resolveCandidate({ ...options, env });
    const fragmentSnapshot = await readCatalogFragmentGraphSnapshot(
      resolved.resolution.rootDir,
      resolved.resolution.manifest,
    ).catch(() => undefined);
    return {
      sourceId: options.sourceId,
      candidate: resolved.candidate,
      manifest: resolved.resolution.manifest,
      ...(fragmentSnapshot ? { fragmentSnapshot } : {}),
    };
  } finally {
    if (resolved) await resolved.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId));
  }
}

export async function probeCatalogSourceRepairGeneration(options: {
  sourceId: string;
  cliVersion: string;
  expectedActive?: CatalogGenerationActiveV1;
  expectedConfigDigest?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<CatalogGenerationProbeResult> {
  const env = options.env ?? process.env;
  const config = await readCatalogSourcesConfigSnapshot(env);
  if (options.expectedConfigDigest && config.digest !== options.expectedConfigDigest) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" configuration changed after review.`,
    });
  }
  const source = config.config.sources.find((entry) => entry.id === options.sourceId);
  const active = options.expectedActive
    ?? (await readCatalogGenerationState(env)).sources[options.sourceId]?.active;
  if (!source || !active) throw new CatalogGenerationError({
    code: 'catalogGenerationUnavailable', sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" has no Active snapshot to repair.`,
  });
  const exactSource: CatalogSource = source.type === 'git'
    ? { ...source, refPolicy: { type: 'explicit', ref: active.resolvedCommit } }
    : source;
  let resolved: ResolvedCandidate | undefined;
  try {
    resolved = await resolveCandidate({ ...options, source: exactSource, env });
    const candidate: CatalogGenerationCandidateEvidence = {
      ...resolved.candidate,
      sourceConfigFingerprint: calculateCatalogSourceConfigFingerprint(source),
      sourceIdentity: await calculateCatalogSourceIdentity(source),
      requestedRef: active.requestedRef,
    };
    if (candidate.logicalIdentity !== active.logicalIdentity
      || candidate.snapshotDigest !== active.snapshotDigest
      || candidate.manifestDigest !== active.manifestDigest
      || candidate.resolvedCommit !== active.resolvedCommit) {
      throw new CatalogGenerationError({
        code: 'catalogReplaceDamagedRequired', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" cannot reproduce the damaged Active entry. Use the current candidate replacement Review.`,
      });
    }
    return { sourceId: options.sourceId, candidate, manifest: resolved.resolution.manifest };
  } catch (error) {
    if (error instanceof CatalogGenerationError) throw error;
    throw new CatalogGenerationError({
      code: 'catalogReplaceDamagedRequired', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" cannot reproduce the damaged Active entry. Use the current candidate replacement Review.`,
      cause: error,
    });
  } finally {
    if (resolved) await resolved.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId));
  }
}

export async function probeCatalogSourceFreshness(options: {
  sourceId: string;
  cliVersion: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  fullValidation?: boolean;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<CatalogGenerationFreshnessResult> {
  const env = options.env ?? process.env;
  options.signal?.throwIfAborted();
  const source = (await readCatalogSourcesConfigSnapshot(env)).config.sources
    .find((entry) => entry.id === options.sourceId);
  if (!source) throw new CatalogGenerationError({
    code: 'catalogGenerationSourceMissing',
    sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" is not configured.`,
  });
  const active = await resolveValidatedActiveCatalogGeneration({
    sourceId: source.id,
    env,
    validatedStoreEntries: options.runtime?.validatedStoreEntries,
    validatingStoreEntries: options.runtime?.validatingStoreEntries,
  }).catch(() => undefined);
  const activeEvidence = active ? {
    logicalIdentity: active.logicalIdentity,
    catalogVersion: active.catalogVersion,
    snapshotDigest: active.snapshotDigest,
    resolvedCommit: active.resolvedCommit,
  } : undefined;

  if (source.type === 'git' && active && options.fullValidation !== true) {
    const remote = await (options.runtime?.probeGitRef ?? catalogGitProviderInternal.probeRef)(source, {
      cliVersion: options.cliVersion,
      env,
      signal: options.signal,
      debugLogger: options.runtime?.debugLogger,
    });
    if (remote.sourceId !== source.id || remote.sourceIdentity !== active.sourceIdentity) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationIdentityMismatch',
        sourceId: source.id,
        message: `Catalog provider returned mismatched identity for source "${source.id}".`,
      });
    }
    if (remote.fixed) {
      return {
        sourceId: source.id,
        state: 'fixed',
        activeVersion: active.catalogVersion,
        activeResolvedCommit: active.resolvedCommit,
      };
    }
    const matched = matchObservedGitRef(remote, active.active);
    if (matched) {
      return {
        sourceId: source.id,
        state: 'current',
        activeVersion: active.catalogVersion,
        activeResolvedCommit: matched.resolvedCommit,
      };
    }
  }

  const probe = await probeCatalogSourceGeneration({
    sourceId: source.id,
    source,
    cliVersion: options.cliVersion,
    env,
    signal: options.signal,
    runtime: options.runtime,
  });
  return {
    ...compareCatalogGenerationFreshness({
      sourceType: source.type,
      ...(activeEvidence ? { active: activeEvidence } : {}),
      candidate: probe.candidate,
    }),
    sourceId: source.id,
    reusableCandidate: {
      probe,
      sourceConfigFingerprint: calculateCatalogSourceConfigFingerprint(source),
      activeStoreKey: active?.storeKey ?? null,
    },
  };
}

async function activateResolvedCandidate(options: {
  sourceId: string;
  resolved: ResolvedCandidate;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
  expectedActive?: CatalogGenerationActiveV1 | null;
  expectedCandidate?: CatalogGenerationCandidateEvidence;
  expectedConfigDigest?: string;
  activationMode: CatalogActivationMode;
  impactMode?: 'generation' | 'identityChange';
  expectedImpactDigest?: string;
  impactConfirmed: boolean;
}): Promise<CatalogGenerationSyncResult> {
  const candidate = options.resolved.candidate;
  const reused = options.resolved.reusedActive;
  const debugLogger = options.runtime?.debugLogger;
  if (!reused) {
    const store = await measureCatalogPerformanceStage(
      debugLogger, 'catalog.store.publish', () => publishCatalogStoreEntry({
        resolution: options.resolved.resolution, env: options.env, signal: options.signal,
        afterInactiveRepairPrepared: options.runtime?.afterInactiveStoreRepairPrepared,
        onContention: options.runtime?.onContention,
      }));
    assertStoreMatchesCandidate(options.sourceId, store, candidate);
  }
  const needsOutOfLockMaterialize = Symbol('needsOutOfLockMaterialize');
  type CommitResult = CatalogGenerationSyncResult | typeof needsOutOfLockMaterialize;
  const commit = (repair?: {
    fresh: ResolvedCandidate;
    prepared: Awaited<ReturnType<typeof prepareCatalogStoreEntryRepair>>;
  }) => withAwHomeMutationLock<CommitResult>({
    env: options.env,
    signal: options.signal,
    onContention: options.runtime?.onContention,
    action: async () => {
      const source = await assertCurrentSource({
        sourceId: options.sourceId,
        candidate,
        env: options.env,
        expectedConfigDigest: options.expectedConfigDigest,
      });
      const syncedAt = now(options.runtime);
      return withCatalogGenerationStateTransaction<CommitResult>({
        env: options.env,
        beforeReplace: async () => { await assertCurrentSource({
          sourceId: options.sourceId,
          candidate,
          env: options.env,
          expectedConfigDigest: options.expectedConfigDigest,
        }); },
        action: async (current) => {
          const previous = current.sources[options.sourceId]?.active;
          assertExpectedActive(options.sourceId, previous, options.expectedActive);
          if (reused) assertExpectedActive(options.sourceId, previous, reused.active);
          assertReviewedCandidate(options.sourceId, options.expectedCandidate, candidate);
          if (repair) assertReviewedCandidate(options.sourceId, candidate, repair.fresh.candidate);
          const lockedStore = await readCatalogStoreEntry({
            logicalIdentity: candidate.logicalIdentity, snapshotDigest: candidate.snapshotDigest, env: options.env,
            debugLogger,
          }).catch((error: unknown) => {
            if (!reused) throw error;
            return undefined;
          });
          if (!lockedStore && !repair) return { state: current, result: needsOutOfLockMaterialize };
          // A concurrent exact repair wins. Otherwise use the freshly reproduced
          // snapshot for both sides of the same-key impact comparison.
          const repairResolution = lockedStore ? undefined : repair?.fresh.resolution;
          if (lockedStore) {
            assertStoreMatchesCandidate(options.sourceId, lockedStore, candidate);
            if (reused) assertCapabilitySupport(options.sourceId, lockedStore);
          }
          const policy = lockedStore ? await enforceCatalogActivationCandidatePolicy({
            sourceId: options.sourceId,
            source,
            active: previous,
            candidate,
            mode: options.activationMode,
            env: options.env,
            currentStore: lockedStore,
            debugLogger,
          }) : {
            preserveActive: true,
            currentManifest: repairResolution!.manifest,
            currentSnapshotRoot: repairResolution!.rootDir,
          };
          const impact = await inspectActivationImpact({
            sourceId: options.sourceId,
            source,
            cwd: options.cwd ?? process.cwd(),
            env: options.env,
            mode: options.impactMode ?? 'generation',
            candidateManifest: lockedStore?.manifest ?? repairResolution!.manifest,
            candidateSnapshotRoot: lockedStore?.snapshotRoot ?? repairResolution!.rootDir,
            currentManifest: policy.currentManifest,
            currentSnapshotRoot: policy.currentSnapshotRoot,
            runtime: options.runtime,
          });
          assertExpectedImpact({
            sourceId: options.sourceId,
            impact,
            expectedImpactDigest: options.expectedImpactDigest,
          });
          enforceCatalogActivationImpactPolicy({
            sourceId: options.sourceId,
            impact,
            impactConfirmed: options.impactConfirmed,
          });
          if (repair && !lockedStore) {
            assertStoreMatchesCandidate(options.sourceId, await repair.prepared.commit(), candidate);
          }
          const activeInput = {
            sourceConfigFingerprint: candidate.sourceConfigFingerprint,
            sourceIdentity: candidate.sourceIdentity,
            requestedRef: candidate.requestedRef,
            resolvedCommit: candidate.resolvedCommit,
            ...gitRefProvenance(repairResolution ?? options.resolved.resolution),
            logicalIdentity: candidate.logicalIdentity,
            manifestDigest: candidate.manifestDigest,
            snapshotDigest: candidate.snapshotDigest,
          };
          const unchanged = policy.preserveActive || sameActive(previous, activeInput);
          const active: CatalogGenerationActiveV1 = unchanged
            ? source.type === 'git'
              ? { ...activeInput, activatedAt: previous!.activatedAt }
              : previous!
            : { ...activeInput, activatedAt: syncedAt };
          const lastSync: CatalogGenerationLastSyncV1 = {
            syncedAt, mode: 'sync', state: 'succeeded', resolvedCommit: candidate.resolvedCommit,
          };
          return {
            state: {
              schemaVersion: 1,
              sources: { ...current.sources, [options.sourceId]: { active, lastSync } },
            },
            result: {
              catalogGenerationSchemaVersion: 1 as const, sourceId: options.sourceId,
              mode: 'sync' as const, outcome: unchanged ? 'unchanged' as const : 'activated' as const,
              activeChanged: !unchanged, resolution: publicEvidence(candidate), active, lastSync,
              impact,
            },
          };
        },
      });
    },
  });
  const result = reused
    ? await measureCatalogPerformanceStage(debugLogger, `catalog.reuse.${reused.kind}`, () => commit())
    : await commit();
  if (result !== needsOutOfLockMaterialize) return result;
  if (!reused) throw new Error('Invalid Catalog repair lock ownership.');
  return measureCatalogPerformanceStage(debugLogger, `catalog.reuse.${reused.kind}.repair`, async () => {
    const fresh = await reused.materialize();
    try {
      assertReviewedCandidate(options.sourceId, candidate, fresh.candidate);
      const prepared = await prepareCatalogStoreEntryRepair({
        resolution: fresh.resolution, logicalIdentity: candidate.logicalIdentity,
        snapshotDigest: candidate.snapshotDigest, env: options.env, signal: options.signal,
      });
      try {
        const repaired = await commit({ fresh, prepared });
        if (repaired === needsOutOfLockMaterialize) throw new Error('Missing prepared Catalog repair.');
        return repaired;
      } finally {
        await prepared.cleanup();
      }
    } finally {
      await fresh.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId));
    }
  });
}

export interface ActivateCatalogSourceOptions {
  sourceId: string;
  cliVersion: string;
  cwd?: string;
  activationMode?: CatalogActivationMode;
  impactConfirmed?: boolean;
  impactMode?: 'generation' | 'identityChange';
  expectedImpactDigest?: string;
  expectedCandidate?: CatalogGenerationCandidateEvidence;
  expectedActive?: CatalogGenerationActiveV1 | null;
  expectedConfigDigest?: string;
  /** Out-of-lock prepared candidate reused for activation without re-fetching. */
  preparedCandidate?: PreparedCatalogSourceCandidate;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}

function assertReviewedCandidate(sourceId: string, expected: CatalogGenerationCandidateEvidence | undefined,
  actual: CatalogGenerationCandidateEvidence): void {
  if (expected && !compareCatalogGenerationCandidates(expected, actual).matches) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationReviewStale', sourceId,
      message: `Catalog source "${sourceId}" changed after review. Review it again.`,
    });
  }
}

export function activateCatalogSourceGeneration(options: ActivateCatalogSourceOptions): Promise<CatalogGenerationSyncResult> {
  return activateReviewedSource(options);
}

async function resolvePreparedCandidateForActivation(
  options: ActivateCatalogSourceOptions,
  env: NodeJS.ProcessEnv,
): Promise<ResolvedCandidate> {
  const prepared = options.preparedCandidate!;
  const debugLogger = options.runtime?.debugLogger;
  if (prepared.sourceId !== options.sourceId) {
    throw new CatalogGenerationError({
      code: 'catalogGenerationIdentityMismatch',
      sourceId: options.sourceId,
      message: `Prepared Catalog candidate "${prepared.sourceId}" does not match source "${options.sourceId}".`,
    });
  }
  logCatalogActivateEvent(debugLogger, 'catalog.activate.reusePrepared', { sourceId: options.sourceId });
  if (prepared.opaqueScriptRan()) {
    logCatalogActivateEvent(debugLogger, 'catalog.activate.reverifyAfterScript', { sourceId: options.sourceId });
    transportValidationCache.delete(prepared.resolution);
    try {
      const rechecked = await validateCatalogSnapshotTransport(
        prepared.resolution.rootDir,
        debugLogger,
        'staging',
      );
      const actualLogicalIdentity = await readCatalogSnapshotLogicalIdentity(prepared.resolution.rootDir);
      if (
        rechecked.rootDir !== prepared.resolution.rootDir
        || rechecked.manifestDigest !== prepared.candidate.manifestDigest
        || rechecked.snapshotDigest !== prepared.candidate.snapshotDigest
        || actualLogicalIdentity !== prepared.candidate.logicalIdentity
      ) {
        throw new Error('Prepared Catalog snapshot integrity changed after opaque script execution.');
      }
      transportValidationCache.set(prepared.resolution, Object.freeze({ ...rechecked }));
    } catch (error) {
      if (error instanceof CatalogGenerationError) throw error;
      throw new CatalogGenerationError({
        code: 'catalogGenerationIdentityMismatch',
        sourceId: options.sourceId,
        message: `Prepared Catalog snapshot for source "${options.sourceId}" failed transport re-verification after script execution.`,
        cause: error,
      });
    }
  }
  const source = await assertCurrentSource({
    sourceId: options.sourceId,
    candidate: prepared.candidate,
    env,
    expectedConfigDigest: options.expectedConfigDigest,
  });
  return {
    source,
    resolution: prepared.resolution,
    candidate: prepared.candidate,
    ...(prepared.reusedActive ? { reusedActive: prepared.reusedActive } : {}),
  };
}

async function activateReviewedSource(options: ActivateCatalogSourceOptions,
  review?: { store: CatalogStoreEntry }
    | { manifest: VerifiedCatalogStoreManifest; verifyForChange(): Promise<CatalogStoreEntry> },
): Promise<CatalogGenerationSyncResult> {
  const env = options.env ?? process.env;
  assertNotHoldingAwHomeMutationLock(env, options.sourceId);
  const initialCandidate = await readCandidateContinuity(options.sourceId, env);
  let resolved: ResolvedCandidate | undefined;
  let ownsResolution = false;
  try {
    const activationMode = options.activationMode ?? 'normal';
    const active = (await readCatalogGenerationState(env)).sources[options.sourceId]?.active;
    assertExpectedActive(options.sourceId, active, options.expectedActive);
    let reviewedStore = review && 'store' in review ? review.store : undefined;
    const deferred = review && 'manifest' in review ? review : undefined;
    if (options.preparedCandidate) {
      resolved = await resolvePreparedCandidateForActivation(options, env);
    } else {
      try {
        resolved = await resolveCandidate({
          ...options, env, reuseActive: activationMode === 'normal' ? active : undefined,
          reviewedStore, reviewedManifest: deferred?.manifest,
          preferRemoteObservation: true,
        });
        ownsResolution = true;
      } finally {
        // Only a matching observation can defer payload verification to the
        // commit lock. On a change or failed probe, still repair prior damage.
        if (deferred && !resolved?.reusedActive && !options.signal?.aborted) {
          reviewedStore = await deferred.verifyForChange();
        }
      }
    }
    assertReviewedCandidate(options.sourceId, options.expectedCandidate, resolved.candidate);
    const policy = await enforceCatalogActivationCandidatePolicy({
      sourceId: options.sourceId,
      source: resolved.source,
      active,
      candidate: resolved.candidate,
      mode: activationMode,
      currentStore: resolved.reusedActive?.reviewedStore ?? reviewedStore ?? deferred?.manifest,
      debugLogger: options.runtime?.debugLogger,
      env,
    });
    const impact = await inspectActivationImpact({
      sourceId: options.sourceId,
      cwd: options.cwd ?? process.cwd(),
      env,
      source: resolved.source,
      mode: options.impactMode ?? 'generation',
      candidateManifest: resolved.resolution.manifest,
      candidateSnapshotRoot: resolved.resolution.rootDir,
      currentManifest: policy.currentManifest,
      currentSnapshotRoot: policy.currentSnapshotRoot,
      runtime: options.runtime,
    });
    assertExpectedImpact({
      sourceId: options.sourceId,
      impact,
      expectedImpactDigest: options.expectedImpactDigest,
    });
    await options.runtime?.afterCandidateResolved?.();
    return await activateResolvedCandidate({
      ...options,
      env,
      resolved,
      activationMode,
      impactConfirmed: options.impactConfirmed === true,
    });
  } catch (error) {
    if (error instanceof CatalogGenerationError && error.code === 'catalogGenerationReviewStale') {
      logCatalogActivateEvent(options.runtime?.debugLogger, 'catalog.activate.stale', {
        sourceId: options.sourceId,
        reasonCode: error.code,
      });
    } else {
      await recordFailure({
        sourceId: options.sourceId, candidate: resolved?.candidate ?? initialCandidate,
        errorCode: error instanceof CatalogGenerationError
          ? error.code : 'catalogGenerationRefreshFailed',
        env, signal: options.signal, runtime: options.runtime,
      });
    }
    if (error instanceof CatalogGenerationError) throw error;
    throw new CatalogGenerationError({
      code: 'catalogGenerationRefreshFailed', sourceId: options.sourceId,
      message: `Cannot sync Catalog source "${options.sourceId}". The previous Active snapshot is unchanged.`,
      cause: error,
    });
  } finally {
    if (resolved && ownsResolution) {
      await resolved.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId));
    }
  }
}

export async function recoverCatalogGenerationStateAndActivate(options: {
  sourceId: string;
  cliVersion: string;
  cwd?: string;
  impactConfirmed?: boolean;
  expectedImpactDigest?: string;
  expectedCandidate: CatalogGenerationCandidateEvidence;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<CatalogGenerationSyncResult> {
  const env = options.env ?? process.env;
  assertNotHoldingAwHomeMutationLock(env, options.sourceId);
  let resolved: ResolvedCandidate | undefined;
  try {
    resolved = await resolveCandidate({ ...options, env });
    if (!compareCatalogGenerationCandidates(options.expectedCandidate, resolved.candidate).matches) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" changed after review. Review it again.`,
      });
    }
    const impact = await inspectCatalogSourceImpact({
      sourceId: options.sourceId,
      cwd: options.cwd ?? process.cwd(),
      env,
      sourcePrimary: resolved.source.primary,
      mode: 'generation',
      candidateManifest: resolved.resolution.manifest,
      candidateSnapshotRoot: resolved.resolution.rootDir,
    });
    assertExpectedImpact({
      sourceId: options.sourceId,
      impact,
      expectedImpactDigest: options.expectedImpactDigest,
    });
    await options.runtime?.afterCandidateResolved?.();
    const store = await publishCatalogStoreEntry({
      resolution: resolved.resolution, env, signal: options.signal,
      afterInactiveRepairPrepared: options.runtime?.afterInactiveStoreRepairPrepared,
      onContention: options.runtime?.onContention,
    });
    assertStoreMatchesCandidate(options.sourceId, store, resolved.candidate);
    await options.runtime?.afterRecoveryStorePublished?.();
    return await withAwHomeMutationLock({
      env,
      signal: options.signal,
      onContention: options.runtime?.onContention,
      action: async () => {
        const lockedStore = await readCatalogStoreEntry({
          logicalIdentity: store.metadata.logicalIdentity,
          snapshotDigest: store.metadata.snapshotDigest,
          env,
        });
        assertStoreMatchesCandidate(options.sourceId, lockedStore, resolved!.candidate);
        const source = await assertCurrentSource({
          sourceId: options.sourceId,
          candidate: resolved!.candidate,
          env,
        });
        await enforceCatalogActivationCandidatePolicy({
          sourceId: options.sourceId,
          source,
          active: undefined,
          candidate: resolved!.candidate,
          mode: 'normal',
          env,
        });
        const lockedImpact = await inspectActivationImpact({
          sourceId: options.sourceId,
          source,
          cwd: options.cwd ?? process.cwd(),
          env,
          mode: 'generation',
          candidateManifest: resolved!.resolution.manifest,
          candidateSnapshotRoot: resolved!.resolution.rootDir,
          runtime: options.runtime,
        });
        assertExpectedImpact({
          sourceId: options.sourceId,
          impact: lockedImpact,
          expectedImpactDigest: options.expectedImpactDigest,
        });
        enforceCatalogActivationImpactPolicy({
          sourceId: options.sourceId,
          impact: lockedImpact,
          impactConfirmed: options.impactConfirmed === true,
        });
        const syncedAt = now(options.runtime);
        const candidate = resolved!.candidate;
        const active: CatalogGenerationActiveV1 = {
          sourceConfigFingerprint: candidate.sourceConfigFingerprint,
          sourceIdentity: candidate.sourceIdentity,
          requestedRef: candidate.requestedRef,
          resolvedCommit: candidate.resolvedCommit,
          ...gitRefProvenance(resolved!.resolution),
          logicalIdentity: store.metadata.logicalIdentity,
          manifestDigest: store.metadata.manifestDigest,
          snapshotDigest: store.metadata.snapshotDigest,
          activatedAt: syncedAt,
        };
        const lastSync: CatalogGenerationLastSyncV1 = {
          syncedAt, mode: 'sync', state: 'succeeded', resolvedCommit: candidate.resolvedCommit,
        };
        await replaceInvalidCatalogGenerationState({
          env,
          state: { schemaVersion: 1, sources: { [options.sourceId]: { active, lastSync } } },
          beforeReplace: async () => { await assertCurrentSource({
            sourceId: options.sourceId, candidate, env,
          }); },
        });
        return {
          catalogGenerationSchemaVersion: 1,
          sourceId: options.sourceId,
          mode: 'sync',
          outcome: 'activated',
          activeChanged: true,
          resolution: publicEvidence(candidate),
          active,
          lastSync,
          impact: lockedImpact,
        };
      },
    });
  } finally {
    if (resolved) await resolved.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId));
  }
}

export async function repairCatalogSourceGeneration(options: {
  sourceId: string;
  cliVersion: string;
  cwd?: string;
  expectedCandidate?: CatalogGenerationCandidateEvidence;
  expectedActive?: CatalogGenerationActiveV1 | null;
  expectedConfigDigest?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<CatalogGenerationSyncResult> {
  const env = options.env ?? process.env;
  assertNotHoldingAwHomeMutationLock(env, options.sourceId);
  const target = options.expectedActive === undefined
    ? (await readCatalogGenerationState(env)).sources[options.sourceId]?.active
    : options.expectedActive ?? undefined;
  if (!target) throw new CatalogGenerationError({
    code: 'catalogGenerationUnavailable', sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" has no Active snapshot to repair.`,
  });
  let resolved: ResolvedCandidate | undefined;
  let preparedRepair: Awaited<ReturnType<typeof prepareCatalogStoreEntryRepair>> | undefined;
  try {
    const config = await readCatalogSourcesConfigSnapshot(env);
    if (options.expectedConfigDigest && config.digest !== options.expectedConfigDigest) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" configuration changed after review.`,
      });
    }
    const source = config.config.sources.find((entry) => entry.id === options.sourceId);
    if (!source) throw new CatalogGenerationError({
      code: 'catalogGenerationSourceMissing', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" is not configured.`,
    });
    const exactSource: CatalogSource = source.type === 'git'
      ? { ...source, refPolicy: { type: 'explicit', ref: target.resolvedCommit } }
      : source;
    const exact = await resolveCandidate({ ...options, source: exactSource, env });
    resolved = {
      ...exact,
      source,
      candidate: {
        ...exact.candidate,
        sourceConfigFingerprint: calculateCatalogSourceConfigFingerprint(source),
        sourceIdentity: await calculateCatalogSourceIdentity(source),
        requestedRef: target.requestedRef,
      },
    };
    if (options.expectedCandidate
      && !compareCatalogGenerationCandidates(options.expectedCandidate, resolved.candidate).matches) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" changed after review. Review it again.`,
      });
    }
    await options.runtime?.afterCandidateResolved?.();
    if (resolved.candidate.logicalIdentity !== target.logicalIdentity
      || resolved.candidate.snapshotDigest !== target.snapshotDigest
      || resolved.candidate.manifestDigest !== target.manifestDigest
      || resolved.candidate.resolvedCommit !== target.resolvedCommit) {
      throw new CatalogGenerationError({
        code: 'catalogReplaceDamagedRequired', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" cannot reproduce the damaged Active entry. Use the current candidate replacement Review.`,
      });
    }
    preparedRepair = await prepareCatalogStoreEntryRepair({
      resolution: resolved.resolution,
      logicalIdentity: target.logicalIdentity,
      snapshotDigest: target.snapshotDigest,
      env,
      signal: options.signal,
    });
    return await withAwHomeMutationLock({
      env,
      signal: options.signal,
      onContention: options.runtime?.onContention,
      action: async () => {
        const currentSource = await assertCurrentSource({
          sourceId: options.sourceId,
          candidate: resolved!.candidate,
          env,
          expectedConfigDigest: options.expectedConfigDigest,
        });
        const currentState = await readCatalogGenerationState(env);
        const current = currentState.sources[options.sourceId]?.active;
        assertExpectedActive(options.sourceId, current, options.expectedActive);
        if (options.expectedActive === undefined) assertExpectedActive(options.sourceId, current, target);
        await enforceCatalogActivationCandidatePolicy({
          sourceId: options.sourceId,
          source: currentSource,
          active: current,
          candidate: resolved!.candidate,
          mode: 'exactRepair',
          env,
        });
        const store = await preparedRepair!.commit();
        assertStoreMatchesCandidate(options.sourceId, store, resolved!.candidate);
        const syncedAt = now(options.runtime);
        const lastSync: CatalogGenerationLastSyncV1 = {
          syncedAt,
          mode: 'sync',
          state: 'succeeded',
          resolvedCommit: target.resolvedCommit,
        };
        await withCatalogGenerationStateTransaction({
          env,
          beforeReplace: async () => {
            await assertCurrentSource({
              sourceId: options.sourceId,
              candidate: resolved!.candidate,
              env,
              expectedConfigDigest: options.expectedConfigDigest,
            });
            const active = (await readCatalogGenerationState(env)).sources[options.sourceId]?.active;
            assertExpectedActive(options.sourceId, active, options.expectedActive ?? target);
          },
          action: async (latest) => ({
            state: {
              schemaVersion: 1,
              sources: {
                ...latest.sources,
                [options.sourceId]: { active: target, lastSync },
              },
            },
            result: undefined,
          }),
        });
        return {
          catalogGenerationSchemaVersion: 1,
          sourceId: options.sourceId,
          mode: 'sync',
          outcome: 'unchanged',
          activeChanged: false,
          resolution: publicEvidence(resolved!.candidate),
          active: target,
          lastSync,
        };
      },
    });
  } catch (error) {
    if (error instanceof CatalogGenerationError) throw error;
    throw new CatalogGenerationError({
      code: 'catalogReplaceDamagedRequired', sourceId: options.sourceId,
      message: `Catalog source "${options.sourceId}" cannot reproduce the damaged Active entry. Use --replace-damaged --yes to use the current candidate.`,
      cause: error,
    });
  } finally {
    if (preparedRepair) await preparedRepair.cleanup();
    if (resolved) await resolved.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId));
  }
}

export async function replaceDamagedCatalogSourceGeneration(options: {
  sourceId: string;
  cliVersion: string;
  cwd?: string;
  expectedCandidate?: CatalogGenerationCandidateEvidence;
  expectedActive: CatalogGenerationActiveV1;
  expectedConfigDigest: string;
  impactConfirmed?: boolean;
  expectedImpactDigest?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}): Promise<CatalogGenerationSyncResult> {
  const env = options.env ?? process.env;
  assertNotHoldingAwHomeMutationLock(env, options.sourceId);
  let resolved: ResolvedCandidate | undefined;
  let preparedRepair: Awaited<ReturnType<typeof prepareCatalogStoreEntryRepair>> | undefined;
  try {
    resolved = await resolveCandidate({ ...options, env });
    if (options.expectedCandidate
      && !compareCatalogGenerationCandidates(options.expectedCandidate, resolved.candidate).matches) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" changed after review. Review it again.`,
      });
    }
    const targetKey = createCatalogStoreKey(
      options.expectedActive.logicalIdentity,
      options.expectedActive.snapshotDigest,
    );
    const candidateKey = createCatalogStoreKey(
      resolved.candidate.logicalIdentity,
      resolved.candidate.snapshotDigest,
    );
    const impact = await inspectCatalogSourceImpact({
      sourceId: options.sourceId,
      cwd: options.cwd ?? process.cwd(),
      env,
      sourcePrimary: resolved.source.primary,
      mode: 'generation',
      candidateManifest: resolved.resolution.manifest,
      candidateSnapshotRoot: resolved.resolution.rootDir,
    });
    assertExpectedImpact({
      sourceId: options.sourceId,
      impact,
      expectedImpactDigest: options.expectedImpactDigest,
    });
    await options.runtime?.afterCandidateResolved?.();
    if (targetKey === candidateKey) {
      preparedRepair = await prepareCatalogStoreEntryRepair({
        resolution: resolved.resolution,
        logicalIdentity: resolved.candidate.logicalIdentity,
        snapshotDigest: resolved.candidate.snapshotDigest,
        env,
        signal: options.signal,
      });
      return await withAwHomeMutationLock({
        env,
        signal: options.signal,
        onContention: options.runtime?.onContention,
        action: async () => {
          const source = await assertCurrentSource({
            sourceId: options.sourceId,
            candidate: resolved!.candidate,
            env,
            expectedConfigDigest: options.expectedConfigDigest,
          });
          const syncedAt = now(options.runtime);
          return withCatalogGenerationStateTransaction({
            env,
            beforeReplace: async () => { await assertCurrentSource({
              sourceId: options.sourceId,
              candidate: resolved!.candidate,
              env,
              expectedConfigDigest: options.expectedConfigDigest,
            }); },
            action: async (current) => {
              const previous = current.sources[options.sourceId]?.active;
              assertExpectedActive(options.sourceId, previous, options.expectedActive);
              await enforceCatalogActivationCandidatePolicy({
                sourceId: options.sourceId,
                source,
                active: previous,
                candidate: resolved!.candidate,
                mode: 'replaceDamaged',
                env,
              });
              const lockedImpact = await inspectActivationImpact({
                sourceId: options.sourceId,
                source,
                cwd: options.cwd ?? process.cwd(),
                env,
                mode: 'generation',
                candidateManifest: resolved!.resolution.manifest,
                candidateSnapshotRoot: resolved!.resolution.rootDir,
                runtime: options.runtime,
              });
              assertExpectedImpact({
                sourceId: options.sourceId,
                impact: lockedImpact,
                expectedImpactDigest: options.expectedImpactDigest,
              });
              enforceCatalogActivationImpactPolicy({
                sourceId: options.sourceId,
                impact: lockedImpact,
                impactConfirmed: options.impactConfirmed === true,
              });
              const store = await preparedRepair!.commit();
              assertStoreMatchesCandidate(options.sourceId, store, resolved!.candidate);
              const activeInput = {
                sourceConfigFingerprint: resolved!.candidate.sourceConfigFingerprint,
                sourceIdentity: resolved!.candidate.sourceIdentity,
                requestedRef: resolved!.candidate.requestedRef,
                resolvedCommit: resolved!.candidate.resolvedCommit,
                ...gitRefProvenance(resolved!.resolution),
                logicalIdentity: store.metadata.logicalIdentity,
                manifestDigest: store.metadata.manifestDigest,
                snapshotDigest: store.metadata.snapshotDigest,
              };
              const unchanged = sameActive(previous, activeInput);
              const active: CatalogGenerationActiveV1 = unchanged
                ? { ...activeInput, activatedAt: previous!.activatedAt }
                : { ...activeInput, activatedAt: syncedAt };
              const lastSync: CatalogGenerationLastSyncV1 = {
                syncedAt,
                mode: 'sync',
                state: 'succeeded',
                resolvedCommit: resolved!.candidate.resolvedCommit,
              };
              return {
                state: {
                  schemaVersion: 1,
                  sources: { ...current.sources, [options.sourceId]: { active, lastSync } },
                },
                result: {
                  catalogGenerationSchemaVersion: 1 as const,
                  sourceId: options.sourceId,
                  mode: 'sync' as const,
                  outcome: unchanged ? 'unchanged' as const : 'activated' as const,
                  activeChanged: !unchanged,
                  resolution: publicEvidence(resolved!.candidate),
                  active,
                  lastSync,
                  impact: lockedImpact,
                },
              };
            },
          });
        },
      });
    }
    return await activateResolvedCandidate({
      ...options,
      env,
      resolved,
      expectedActive: options.expectedActive,
      activationMode: 'replaceDamaged',
      impactConfirmed: options.impactConfirmed === true,
    });
  } finally {
    if (preparedRepair) await preparedRepair.cleanup();
    if (resolved) await resolved.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId));
  }
}

export async function syncCatalogSourceGeneration(options: {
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
}): Promise<CatalogGenerationSyncResult> {
  const env = options.env ?? process.env;
  if (!options.check) {
    const config = await readCatalogSourcesConfigSnapshot(env);
    if (options.expectedConfigDigest && config.digest !== options.expectedConfigDigest) {
      throw new CatalogGenerationError({
        code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
        message: `Catalog source "${options.sourceId}" configuration changed after review.`,
      });
    }
    const active = (await readCatalogGenerationState(env)).sources[options.sourceId]?.active;
    if (options.replaceDamaged === true && options.impactConfirmed !== true) {
      throw new CatalogGenerationError({
        code: 'catalogImpactConfirmationRequired', sourceId: options.sourceId,
        message: '--replace-damaged requires --yes.',
      });
    }
    assertExpectedActive(options.sourceId, active, options.expectedActive);
    const activation = { ...options, env, expectedActive: active ?? null };
    if (!active) return activateReviewedSource(activation);
    const source = config.config.sources.find((entry) => entry.id === options.sourceId);
    const changed = source && (active.sourceConfigFingerprint !== calculateCatalogSourceConfigFingerprint(source)
      || active.sourceIdentity !== await calculateCatalogSourceIdentity(source));
    const verifyForChange = async (): Promise<CatalogStoreEntry> => {
      const store = await readActiveStore(active, env, options.runtime?.debugLogger).catch(() => undefined);
      if (store) {
        if (options.replaceDamaged) throw new CatalogGenerationError({
          code: 'catalogGenerationReviewStale', sourceId: options.sourceId,
          message: `Catalog source "${options.sourceId}" Active entry is not damaged.`,
        });
        return store;
      }
      await repairCatalogSourceGeneration({ ...options, env, expectedActive: active, expectedConfigDigest: config.digest });
      return readActiveStore(active, env, options.runtime?.debugLogger);
    };
    // A manifest can supply version/channel and review inputs, never proof
    // that the Active payload is healthy. Preserve the full entry check for
    // replacement, custom resolvers and ref/config transitions.
    const canObserve = !changed && !options.replaceDamaged && source && !options.runtime?.providers
      && (source.type === 'path' || resolveCatalogSourceRef(source.refPolicy, options.cliVersion) === active.requestedRef);
    if (canObserve) {
      const manifest = await readVerifiedCatalogStoreManifest({ ...active, env }).catch(() => undefined);
      if (manifest && storeMatchesActive(manifest, active)) {
        return activateReviewedSource(activation, { manifest, verifyForChange });
      }
    }
    let store: CatalogStoreEntry;
    try {
      store = await verifyForChange();
    } catch (error) {
      if (!(error instanceof CatalogGenerationError)
        || error.code !== 'catalogReplaceDamagedRequired' || !options.replaceDamaged) throw error;
      return replaceDamagedCatalogSourceGeneration({
        ...options, env, expectedActive: active, expectedConfigDigest: config.digest, impactConfirmed: true,
      });
    }
    return activateReviewedSource({
      ...activation, activationMode: changed ? 'explicitSourceChange' : 'normal',
    }, { store });
  }
  const state = (await readCatalogGenerationState(env)).sources[options.sourceId];
  return checkCatalogSourceGeneration({ ...options, env }, state);
}

interface CheckCatalogSourceOptions {
  sourceId: string;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  signal?: AbortSignal;
  runtime?: CatalogGenerationServiceRuntime;
}

async function checkCatalogSourceGeneration(options: CheckCatalogSourceOptions,
  state?: CatalogSourceGenerationStateV1, observedStore?: CatalogStoreEntry | null): Promise<CatalogGenerationSyncResult> {
  const { env } = options;
  const reviewedStore = observedStore === undefined && state?.active
    ? await readActiveStore(state.active, env, options.runtime?.debugLogger).catch(() => null)
    : observedStore;
  let resolved: ResolvedCandidate | undefined;
  try {
    resolved = await resolveCandidate({ ...options, env, reuseActive: state?.active, reviewedStore });
    const impact = await inspectActivationImpact({
      sourceId: options.sourceId, source: resolved.source, cwd: options.cwd ?? process.cwd(), env,
      mode: 'generation', candidateManifest: resolved.resolution.manifest,
      candidateSnapshotRoot: resolved.resolution.rootDir,
      currentManifest: reviewedStore === null ? null : reviewedStore?.manifest,
      currentSnapshotRoot: reviewedStore?.snapshotRoot,
      runtime: options.runtime,
    });
    await assertCurrentSource({ ...options, env, candidate: resolved.candidate });
    return {
      catalogGenerationSchemaVersion: 1, sourceId: options.sourceId, mode: 'check', outcome: 'checked',
      activeChanged: false, resolution: publicEvidence(resolved.candidate),
      ...(state?.active ? { active: state.active } : {}),
      ...(state?.lastSync ? { lastSync: state.lastSync } : {}),
      impact,
    };
  } catch (error) {
    if (error instanceof CatalogGenerationError) throw error;
    throw new CatalogGenerationError({
      code: 'catalogGenerationRefreshFailed', sourceId: options.sourceId,
      message: `Cannot check Catalog source "${options.sourceId}".`, cause: error,
    });
  } finally {
    if (resolved) await resolved.resolution.cleanup().catch(() => warnCleanupFailure(options.sourceId));
  }
}

interface CatalogStatusOptions {
  debugLogger?: DebugLogger;
  sourceId?: string;
  env?: NodeJS.ProcessEnv;
  validatedStoreEntries?: Map<string, CatalogStoreEntry>;
  validatingStoreEntries?: Map<string, Promise<CatalogStoreEntry>>;
}

export function readCatalogGenerationStatus(options: CatalogStatusOptions = {}): Promise<CatalogGenerationStatusPayload> {
  return observeCatalogGenerationStatus(options);
}

export async function readRemoteCatalogGenerationStatus(options: Omit<CheckCatalogSourceOptions, 'sourceId'> & {
  sourceId?: string;
  onCheckProgress?: (event: { sourceId: string; status: 'start' | 'done' | 'fail'; durationMs?: number }) => void;
}) {
  // Each source's status and impact refer to the very same local observation,
  // including when two aliases share a physical store. Never reuse this map for sync.
  const activeStores = new Map<string, CatalogStoreEntry>();
  const status = await observeCatalogGenerationStatus({ ...options, debugLogger: options.runtime?.debugLogger },
    (id, entry) => activeStores.set(id, entry));
  const remote = await Promise.all(status.sources.map(async ({ sourceId, active, lastSync }) => {
    const started = performance.now();
    const report = (status: 'start' | 'done' | 'fail'): void => {
      try {
        options.onCheckProgress?.({ sourceId, status,
          ...(status === 'start' ? {} : { durationMs: performance.now() - started }) });
      } catch { /* Progress observers cannot change a remote check's result. */ }
    };
    report('start');
    try {
      const result = await checkCatalogSourceGeneration({ ...options, sourceId }, { active, lastSync },
        active ? activeStores.get(sourceId) ?? null : undefined);
      report('done');
      return {
        sourceId, checked: true as const, candidate: result.resolution, outcome: result.outcome, impact: result.impact,
      };
    } catch (error) {
      report('fail');
      return {
        sourceId, checked: false as const,
        error: { code: catalogGenerationErrorCode(error), message: sanitizeCatalogSourceError(error, options.env).message },
      };
    }
  }));
  return { ...status, remote };
}

async function observeCatalogGenerationStatus(options: CatalogStatusOptions,
  onValidated?: (sourceId: string, entry: CatalogStoreEntry) => void): Promise<CatalogGenerationStatusPayload> {
  const env = options.env ?? process.env;
  const config = await readCatalogSourcesConfigSnapshot(env);
  const state = await readCatalogGenerationState(env);
  const selected = options.sourceId
    ? config.config.sources.filter((source) => source.id === options.sourceId)
    : config.config.sources;
  if (options.sourceId && selected.length === 0) throw new CatalogGenerationError({
    code: 'catalogGenerationSourceMissing', sourceId: options.sourceId,
    message: `Catalog source "${options.sourceId}" is not configured.`,
  });
  const sources = await Promise.all(selected.map(async (source): Promise<CatalogGenerationStatusEntry> => {
    const configuredSourceIdentity = await calculateCatalogSourceIdentity(source);
    const sourceState = state.sources[source.id];
    const active = sourceState?.active;
    const configMatchesActive = Boolean(active)
      && active!.sourceIdentity === configuredSourceIdentity
      && active!.sourceConfigFingerprint === calculateCatalogSourceConfigFingerprint(source);
    if (!active) return {
      sourceId: source.id, configuredSourceIdentity, activeReady: false,
      configMatchesActive: false, lastSync: sourceState?.lastSync,
      compatibility: null,
    };
    try {
      const entry = await readValidatedCatalogGenerationStoreEntry({
        logicalIdentity: active.logicalIdentity,
        snapshotDigest: active.snapshotDigest,
        env,
        debugLogger: options.debugLogger,
        validatedStoreEntries: options.validatedStoreEntries,
        validatingStoreEntries: options.validatingStoreEntries,
      });
      if (entry.metadata.manifestDigest !== active.manifestDigest) throw new CatalogGenerationError({
        code: 'catalogGenerationIdentityMismatch', message: 'Active does not match store metadata.',
      });
      onValidated?.(source.id, entry);
      const compatibility = projectCatalogCapabilityCompatibility(
        entry.metadata.requiredAwCapabilities,
      );
      return {
        sourceId: source.id, configuredSourceIdentity, active,
        activeReady: configMatchesActive && compatibility.state === 'supported',
        configMatchesActive,
        catalogVersion: entry.metadata.catalogVersion, channel: entry.metadata.channel,
        storeKey: createCatalogStoreKey(active.logicalIdentity, active.snapshotDigest),
        lastSync: sourceState?.lastSync, compatibility,
      };
    } catch (error) {
      return {
        sourceId: source.id, configuredSourceIdentity, active, activeReady: false,
        configMatchesActive, lastSync: sourceState?.lastSync,
        compatibility: null,
        errorCode: catalogGenerationErrorCode(error),
      };
    }
  }));
  return { catalogGenerationStatusSchemaVersion: 2, sources };
}
