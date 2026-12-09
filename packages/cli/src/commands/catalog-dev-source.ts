import { CATALOG_SOURCE_ID_PATTERN } from '../utils/catalog-source-id.js';
import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';

import {
  DEFAULT_CATALOG_OUTPUT_PATH,
  GENERATED_OUTPUT_MARKER_FILENAME,
  readCatalogWorkspace,
  validateCatalogSnapshotComplete,
} from '@lesliechan721/aw-plugin-core';

import { runCatalogBuildCommand } from '../authoring/workspace-commands.js';
import { commandResult, type CommandResult, type Confirmation, type Diagnostic, type NextAction } from '../output/public-result.js';
import { readIntentReferences } from '../recovery/demand.js';
import { CatalogGenerationError } from '../utils/catalog-generation-error.js';
import { assertSafeFileMutationPath } from '../utils/safe-fs.js';
import { resolveRequiredCanonicalRepoRoot } from '../utils/state-paths.js';
import type {
  CatalogGenerationActiveV1,
  CatalogGenerationCandidateEvidence,
  CatalogSource,
  CatalogSourceImpact,
  PathCatalogSource,
} from '../types.js';
import {
  probeCatalogSourceGeneration,
  readCatalogGenerationStatus,
  type CatalogGenerationStatusEntry,
} from '../utils/catalog-generation-service.js';
import { readCatalogGenerationState } from '../utils/catalog-generation-state.js';
import {
  calculateCatalogSourceImpactDigest,
  inspectCatalogSourceImpact,
} from '../utils/catalog-source-impact.js';
import { CLI_RESERVED_IMPORTS } from '../utils/manifest.js';
import {
  addCatalogSource,
  calculateCatalogSourcesConfigDigest,
  CatalogSourcesConfigConflictError,
  isDefaultOfficialCatalogSource,
  readCatalogSourcesConfigSnapshot,
  setPrimaryCatalogSource,
  updateCatalogSource,
} from '../utils/catalog-sources.js';
import {
  addCatalogSourceCommand,
  preflightCatalogSourceMutation,
  removeCatalogSourceCommand,
  setPrimaryCatalogSourceCommand,
  updateCatalogSourceCommand,
  type CatalogSourceCommandRuntime,
  type CatalogSourceMutationReceipt,
  type CatalogSourcePreflightInventory,
} from './catalog-source.js';
import { syncCatalogSourceCommand } from './catalog-generation.js';
import { getCatalogStatus } from './catalog-status.js';
import { CatalogWorkspaceMissingError, resolveCatalogWorkspaceRoot } from './catalog-workspace-resolution.js';

type Issue = { code: string; message: string; blocking: boolean };

export interface DevSourceSyncData {
  workspaceIdentity: string;
  sourceId: string;
  snapshot: { action: 'reused' | 'built'; digest: string };
  active: { changed: boolean; snapshotDigest: string };
  affectedPlugins: string[] | null;
  confirmation: Confirmation | null;
}

type DevSourceSyncBlocked = Omit<DevSourceSyncData, 'active'> & {
  active: { changed: false; snapshotDigest: string | null };
};

export interface CatalogDevActivateReceipt {
  receiptSchemaVersion: 2;
  command: 'catalog:dev:activate';
  ok: boolean;
  state: 'completed' | 'partial' | 'failed';
  workspaceIdentity: string | null;
  snapshot: { action: 'reused' | 'built'; digest: string | null };
  source: { id: string; action: 'added' | 'updated' | 'reused'; primary: boolean };
  active: { ready: boolean; snapshotDigest: string | null };
  confirmation: Confirmation | null;
  recovery: string[];
  errors: Array<{ code: string; message: string }>;
}

export interface CatalogDevActivationReviewEvidence {
  workspaceIdentity: string;
  snapshotDigest: string;
  sourceId: string;
  initialConfigDigest: string;
  finalConfigDigest: string;
  sourceMutation?: {
    proposedConfigDigest: string;
    impactDigest: string;
  };
  primaryImpactDigest?: string;
  candidate: CatalogGenerationCandidateEvidence;
  active: CatalogGenerationActiveV1 | null;
  generationImpactDigest: string;
}

export interface CatalogDevActivationPreflight {
  review: CatalogDevActivationReviewEvidence;
  impacts: CatalogSourceImpact[];
  sourceImpact?: CatalogSourcePreflightInventory;
}

export interface CatalogDevStatusReceipt {
  receiptSchemaVersion: 4;
  command: 'catalog:dev:status';
  ok: boolean;
  ready: boolean;
  workspaceIdentity: string | null;
  snapshot: {
    state: 'absent' | 'current' | 'stale' | 'invalid';
    valid: boolean;
    digest: string | null;
  };
  source: {
    exists: boolean;
    id: string | null;
    pathMatches: boolean | null;
    primary: boolean | null;
  };
  active: {
    exists: boolean;
    ready: boolean;
    digestMatchesSnapshot: boolean;
    snapshotDigest: string | null;
    compatibility: CatalogGenerationStatusEntry['compatibility'];
  };
  issues: Issue[];
}

export interface CatalogDevDeactivateReceipt {
  receiptSchemaVersion: 4;
  command: 'catalog:dev:deactivate';
  ok: boolean;
  state: 'completed' | 'partial' | 'failed';
  workspaceIdentity: string | null;
  source: { id: string | null; action: 'removed' | 'absent' | 'retained'; previousPrimary: boolean };
  replacementPrimarySourceId: string | null;
  impact: CatalogSourcePreflightInventory | null;
  confirmation: Confirmation | null;
  recovery: string[];
  errors: Array<{ code: string; message: string }>;
}

export type CatalogDevSourceRuntime = {
  sourceRuntime?: CatalogSourceCommandRuntime;
  beforeSync?: () => Promise<void> | void;
  afterSync?: () => Promise<void> | void;
};

function managedSources(sources: CatalogSource[], workspaceIdentity: string): PathCatalogSource[] {
  return sources.filter((source): source is PathCatalogSource => source.type === 'path'
    && source.managedBy?.kind === 'catalog-workspace'
    && source.managedBy.workspaceIdentity === workspaceIdentity);
}

function normalizeSuggestedSourceId(workspaceRoot: string): string {
  const stem = path.basename(workspaceRoot).toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '');
  const prefixed = /^[a-z]/u.test(stem) ? stem : `catalog-${stem}`;
  const basename = (prefixed || 'catalog').slice(0, 28).replace(/-+$/u, '') || 'catalog';
  return `${basename}-dev`;
}

function suffixedSourceId(base: string, workspaceIdentity: string): string {
  const suffix = crypto.createHash('sha256').update(workspaceIdentity).digest('hex').slice(0, 6);
  const prefix = base.slice(0, 32 - suffix.length - 1).replace(/-+$/u, '');
  return `${prefix}-${suffix}`;
}

export function suggestedCatalogDevSourceId(
  workspaceRoot: string,
  workspaceIdentity?: string,
  occupiedSourceIds: readonly string[] = [],
): string {
  const base = normalizeSuggestedSourceId(workspaceRoot);
  return workspaceIdentity && occupiedSourceIds.includes(base)
    ? suffixedSourceId(base, workspaceIdentity)
    : base;
}

class CatalogDevSourceError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'CatalogDevSourceError';
  }
}

function assertExplicitSourceId(sourceId: string): void {
  if (!CATALOG_SOURCE_ID_PATTERN.test(sourceId)) {
    throw new CatalogDevSourceError('invalidSourceId', 'Invalid Catalog development source ID.');
  }
}

export type CatalogDevCommand = 'activate' | 'status' | 'deactivate';

export function createCatalogDevFailureReceipt(options: {
  command: CatalogDevCommand;
  cwd: string;
  workspaceRoot?: string;
  sourceId?: string;
  code: string;
  message: string;
}): CatalogDevActivateReceipt | CatalogDevStatusReceipt | CatalogDevDeactivateReceipt {
  const workspaceRoot = path.resolve(options.cwd, options.workspaceRoot ?? '.');
  if (options.command === 'activate') {
    return {
      receiptSchemaVersion: 2, command: 'catalog:dev:activate', ok: false, state: 'failed',
      workspaceIdentity: null,
      snapshot: { action: 'reused', digest: null },
      source: { id: options.sourceId ?? suggestedCatalogDevSourceId(workspaceRoot), action: 'reused', primary: false },
      active: { ready: false, snapshotDigest: null },
      confirmation: null,
      recovery: ['Fix the reported problem, then rerun catalog dev activate.'],
      errors: [{ code: options.code, message: options.message }],
    };
  }
  if (options.command === 'status') {
    return {
      receiptSchemaVersion: 4, command: 'catalog:dev:status', ok: false, ready: false,
      workspaceIdentity: null,
      snapshot: { state: 'absent', valid: false, digest: null },
      source: { exists: false, id: null, pathMatches: null, primary: null },
      active: {
        exists: false, ready: false, digestMatchesSnapshot: false, snapshotDigest: null,
        compatibility: null,
      },
      issues: [{ code: options.code, message: options.message, blocking: true }],
    };
  }
  return {
    receiptSchemaVersion: 4, command: 'catalog:dev:deactivate', ok: false, state: 'failed',
    workspaceIdentity: null,
    source: { id: null, action: 'absent', previousPrimary: false },
    replacementPrimarySourceId: null,
    impact: null,
    confirmation: null,
    recovery: ['Fix the reported problem, then rerun catalog dev deactivate.'],
    errors: [{ code: options.code, message: options.message }],
  };
}

function codedFailure(error: unknown, fallbackCode: string): { code: string; message: string } {
  const candidateCode = typeof error === 'object' && error !== null && 'code' in error
    && typeof error.code === 'string' ? error.code : undefined;
  const typedCode = candidateCode === 'catalogImpactConfirmationRequired'
    || candidateCode === 'catalogSourceImpactConfirmationRequired'
    || candidateCode === 'catalogSourceIdentityChangeConfirmationRequired'
    || candidateCode === 'catalogWorkspaceMissing'
    || candidateCode === 'operationReviewStale'
    ? candidateCode
    : undefined;
  return {
    code: error instanceof CatalogDevSourceError ? error.code : typedCode ?? fallbackCode,
    message: error instanceof CatalogDevSourceError || error instanceof CatalogWorkspaceMissingError
      ? error.message : 'The Catalog development operation failed.',
  };
}

function failureImpact(
  error: unknown,
  fallback: CatalogSourcePreflightInventory,
): CatalogSourcePreflightInventory {
  if (typeof error !== 'object' || error === null || !('impact' in error)) return fallback;
  const impact = error.impact;
  return typeof impact === 'object' && impact !== null && 'inventorySchemaVersion' in impact
    && impact.inventorySchemaVersion === 2
    ? impact as CatalogSourcePreflightInventory
    : fallback;
}

function sourceImpactConfirmation(
  sourceId: string,
  provided: boolean,
  impact: Pick<CatalogSourcePreflightInventory, 'inventoryComplete' | 'references'>,
  explicitConfirmation = false,
): Confirmation {
  const required = explicitConfirmation || !impact.inventoryComplete || impact.references.length > 0;
  return { required, provided, effects: required ? [{
    code: 'changeSource',
    message: 'Change the development Catalog source and any affected plugin references.',
    subject: { sourceId },
    impact: !impact.inventoryComplete ? 'unknown' : impact.references.length > 0 ? 'shared' : 'user-wide',
  }] : [] };
}

function mutationConfirmation(mutation: CatalogSourceMutationReceipt, provided: boolean, identityChanged = false): Confirmation {
  // Mutation receipts retain exactly the affected references and inventory errors
  // from the lock-protected source preflight, not an independent inventory guess.
  return sourceImpactConfirmation(mutation.sourceId, provided, {
    inventoryComplete: mutation.errors.length === 0, references: mutation.references,
  }, identityChanged);
}

function combineConfirmations(provided: boolean, confirmations: readonly Confirmation[]): Confirmation {
  const effects = [...new Map(confirmations.flatMap((entry) => entry.effects).map((entry) => [JSON.stringify(entry), entry])).values()];
  return { required: confirmations.some((entry) => entry.required), provided, effects };
}

function confirmationFromFailure(error: unknown, sourceId: string, provided: boolean): Confirmation | null {
  if (!error || typeof error !== 'object' || !('impact' in error) || !error.impact || typeof error.impact !== 'object') return null;
  const impact = error.impact;
  if ('inventorySchemaVersion' in impact && impact.inventorySchemaVersion === 2) {
    return sourceImpactConfirmation(sourceId, provided, impact as CatalogSourcePreflightInventory,
      'code' in error && error.code === 'catalogSourceIdentityChangeConfirmationRequired');
  }
  if ('impactSchemaVersion' in impact && impact.impactSchemaVersion === 3) {
    const generationImpact = impact as CatalogSourceImpact;
    return sourceImpactConfirmation(sourceId, provided, {
      inventoryComplete: generationImpact.inventoryComplete, references: generationImpact.affectedReferences,
    });
  }
  return null;
}

async function resolveWorkspace(cwd: string, workspaceRoot?: string) {
  try {
    const resolved = await resolveCatalogWorkspaceRoot({
      cwd,
      ...(workspaceRoot === undefined ? {} : { explicitRoot: workspaceRoot }),
      mode: 'existing',
    });
    const workspace = await readCatalogWorkspace(resolved.workspaceRoot, { reservedImports: CLI_RESERVED_IMPORTS });
    return { resolved, workspace };
  } catch (error) {
    if (error instanceof CatalogWorkspaceMissingError) throw error;
    throw new CatalogDevSourceError('workspaceInvalid', 'Catalog Workspace is missing or invalid.');
  }
}

export function catalogDevSourceError(error: unknown, fallbackCode = 'catalogDevSourceFailed') {
  return codedFailure(error, fallbackCode);
}

export async function syncCatalogDevSource(options: {
  cwd: string;
  workspaceRoot?: string;
  forceBuild?: boolean;
  yes?: boolean;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
}): Promise<CommandResult<DevSourceSyncData | DevSourceSyncBlocked>> {
  const command = 'dev.source.sync';
  const { cwd, env } = options;
  const { resolved, workspace } = await resolveWorkspace(cwd, options.workspaceRoot);
  const config = await readCatalogSourcesConfigSnapshot(env);
  const owned = managedSources(config.config.sources, workspace.workspaceIdentity);
  const snapshotPath = path.join(workspace.workspaceRoot, DEFAULT_CATALOG_OUTPUT_PATH);
  const blocked = (code: string, message: string, nextActions: NextAction[] = []) =>
    commandResult<never>(command, {}, { status: 'blocked', diagnostics: [{ code, severity: 'error', message }], nextActions });

  if (owned.length > 1) return blocked('multipleManagedSources', 'Workspace owns multiple development sources.');
  const source = owned[0];
  if (!source) {
    return blocked('devSourceNotActivated', 'Activate this Workspace development source before syncing it.', [{
      kind: 'command', argv: ['aw', 'dev', 'source', 'activate',
        ...(options.workspaceRoot === undefined ? [] : ['--workspace-root', options.workspaceRoot])],
      requiresConfirmation: false, reason: 'Register and activate the Workspace development source.',
    }]);
  }
  if (source.path !== snapshotPath) {
    return blocked('sourcePathMismatch', 'The managed development source points at a different checkout. Activate this checkout explicitly to change the binding.');
  }

  const { snapshot } = await getCatalogStatus({ cwd, workspaceRoot: workspace.workspaceRoot, env });
  try {
    const filePath = path.join(snapshotPath, GENERATED_OUTPUT_MARKER_FILENAME);
    await assertSafeFileMutationPath({ filePath, allowedRoot: workspace.workspaceRoot, label: 'Development snapshot' });
    if (snapshot.state === 'invalid' || (snapshot.state !== 'absent'
      && (await fs.readJson(filePath)).workspaceIdentity !== workspace.workspaceIdentity)) {
      throw new Error('Invalid development snapshot.');
    }
  } catch {
    return blocked('devSourceSnapshotInvalid', 'Move or repair the damaged development snapshot directory, then retry.');
  }

  let digest = snapshot.snapshotDigest;
  let action: DevSourceSyncData['snapshot']['action'] = 'reused';
  if (options.forceBuild || snapshot.state !== 'current' || digest === null) {
    try {
      await runCatalogBuildCommand({
        workspaceRoot: workspace.workspaceRoot,
        workspaceRootResolvedFrom: resolved.workspaceRootResolvedFrom,
        force: snapshot.state !== 'absent',
        io: { stdout: () => undefined, stderr: () => undefined },
      });
      digest = (await validateCatalogSnapshotComplete(snapshotPath)).snapshotDigest;
      action = 'built';
    } catch {
      return commandResult<never>(command, {}, { status: 'failed', diagnostics: [{
        code: 'snapshotBuildFailed', severity: 'error', message: 'Could not build and validate the development snapshot.',
      }] });
    }
  }

  const { workspaceIdentity } = workspace;
  const sourceId = source.id;
  const previous = (await readCatalogGenerationStatus({ sourceId, env })).sources[0];
  let active = { changed: false, snapshotDigest: digest };
  let confirmation: Confirmation | null = null;
  if (!previous?.activeReady || previous.active?.snapshotDigest !== digest) {
    try {
      const { candidate } = await probeCatalogSourceGeneration({ sourceId, source, cliVersion: options.cliVersion, env });
      if (candidate.snapshotDigest !== digest) {
        return blocked('catalogGenerationReviewStale', 'The development snapshot changed during sync. Run the command again.');
      }
      const synced = await syncCatalogSourceCommand({
        sourceId, cwd, env, cliVersion: options.cliVersion, impactConfirmed: options.yes,
        expectedCandidate: candidate, expectedConfigDigest: config.digest, expectedActive: previous?.active ?? null,
      });
      active = { changed: synced.activeChanged, snapshotDigest: synced.active?.snapshotDigest ?? candidate.snapshotDigest };
      if (synced.impact) {
        const review = sourceImpactConfirmation(sourceId, options.yes === true, {
          inventoryComplete: synced.impact.inventoryComplete, references: synced.impact.affectedReferences,
        });
        if (review.required) confirmation = review;
      }
    } catch (error) {
      const code = error instanceof CatalogGenerationError ? error.code : 'catalogDevSourceFailed';
      if (code === 'catalogGenerationReviewStale') {
        return blocked(code, 'The development source changed during sync. Run the command again.');
      }
      if (code === 'catalogImpactConfirmationRequired') {
        return commandResult(command, {
          workspaceIdentity, sourceId, snapshot: { action, digest },
          active: { changed: false, snapshotDigest: previous?.active?.snapshotDigest ?? null },
          affectedPlugins: null, confirmation: confirmationFromFailure(error, sourceId, false),
        }, { status: 'blocked', diagnostics: [{
          code: 'confirmationRequired', severity: 'error', message: 'Repeat the command with --yes to confirm the listed effects.',
        }] });
      }
      return commandResult<never>(command, {}, { status: 'failed', diagnostics: [{
        code, severity: 'error', message: 'Could not refresh Active for the development source.',
      }] });
    }
  }

  let affectedPlugins: string[] | null = null;
  const diagnostics: Diagnostic[] = [];
  try {
    const projectRoot = await resolveRequiredCanonicalRepoRoot(cwd).catch((error: Error) => {
      if (error.message.startsWith('projectRootUnavailable:')) return null;
      throw error;
    });
    const references = await Promise.all([
      readIntentReferences({ scope: 'user', cwd, env }),
      ...(projectRoot ? [readIntentReferences({ scope: 'project', cwd: projectRoot, env })] : []),
    ]);
    affectedPlugins = [...new Set(references.flat().filter((id) => id.startsWith(`${sourceId}/`)))].sort();
  } catch {
    diagnostics.push({
      code: 'devSourceAffectedPluginsUnavailable', severity: 'warning',
      message: 'Active is ready, but affected plugins could not be read from the current intents.',
    });
  }
  return commandResult(command, {
    workspaceIdentity, sourceId, snapshot: { action, digest }, active, affectedPlugins, confirmation,
  }, {
    diagnostics,
    nextActions: (affectedPlugins ?? []).map((pluginId) => ({
      kind: 'command', argv: ['aw', 'plugin', 'sync', pluginId], requiresConfirmation: false,
      reason: 'Sync this plugin separately to apply the updated development snapshot.',
    })),
  });
}

export async function preflightCatalogDevSourceActivation(options: {
  cwd: string;
  workspaceRoot?: string;
  sourceId?: string;
  primary?: boolean;
  forceBuild?: boolean;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
}): Promise<CatalogDevActivationPreflight> {
  const { workspace } = await resolveWorkspace(options.cwd, options.workspaceRoot);
  const status = await getCatalogStatus({
    cwd: options.cwd,
    workspaceRoot: workspace.workspaceRoot,
    env: options.env,
  });
  if (options.forceBuild === true || status.snapshot.state !== 'current'
    || status.snapshot.snapshotDigest === null) {
    throw new CatalogDevSourceError(
      'catalogDevBuildRequired',
      'Build and Review the current Catalog snapshot before activating the development source.',
    );
  }

  const configSnapshot = await readCatalogSourcesConfigSnapshot(options.env);
  const owned = managedSources(configSnapshot.config.sources, workspace.workspaceIdentity);
  if (owned.length > 1) {
    throw new CatalogDevSourceError('multipleManagedSources', 'Workspace owns multiple development sources.');
  }
  const existing = owned[0];
  let sourceId = options.sourceId ?? suggestedCatalogDevSourceId(
    workspace.workspaceRoot,
    workspace.workspaceIdentity,
    configSnapshot.config.sources.map((source) => source.id),
  );
  if (options.sourceId !== undefined) {
    assertExplicitSourceId(options.sourceId);
    if (existing && existing.id !== options.sourceId) {
      throw new CatalogDevSourceError('sourceIdConflict', 'Workspace already owns another development source.');
    }
    const collision = configSnapshot.config.sources.find((source) => source.id === options.sourceId);
    if (collision && collision !== existing) {
      throw new CatalogDevSourceError('sourceIdConflict', 'The selected source ID is already in use.');
    }
  }
  if (existing) sourceId = existing.id;

  const snapshotPath = path.join(workspace.workspaceRoot, DEFAULT_CATALOG_OUTPUT_PATH);
  let proposedConfig = configSnapshot.config;
  let sourceMutation: CatalogDevActivationReviewEvidence['sourceMutation'];
  let sourceImpact: CatalogSourcePreflightInventory | undefined;
  const impacts: CatalogSourceImpact[] = [];
  if (!existing) {
    const source: PathCatalogSource = {
      id: sourceId,
      type: 'path',
      path: snapshotPath,
      primary: false,
      managedBy: { kind: 'catalog-workspace', workspaceIdentity: workspace.workspaceIdentity },
    };
    const preview = await preflightCatalogSourceMutation({
      request: { action: 'add', source },
      cwd: workspace.workspaceRoot,
      env: options.env,
      managedByWorkspaceIdentity: workspace.workspaceIdentity,
    });
    proposedConfig = await addCatalogSource(configSnapshot.config, source, workspace.workspaceRoot);
    sourceMutation = {
      proposedConfigDigest: preview.proposedConfigDigest,
      impactDigest: preview.impactDigest,
    };
    sourceImpact = preview.references;
  } else if (existing.path !== snapshotPath) {
    const preview = await preflightCatalogSourceMutation({
      request: { action: 'update', sourceId, update: { type: 'path', path: snapshotPath } },
      cwd: workspace.workspaceRoot,
      env: options.env,
      managedByWorkspaceIdentity: workspace.workspaceIdentity,
    });
    proposedConfig = await updateCatalogSource(
      configSnapshot.config,
      sourceId,
      { type: 'path', path: snapshotPath },
      workspace.workspaceRoot,
    );
    sourceMutation = {
      proposedConfigDigest: preview.proposedConfigDigest,
      impactDigest: preview.impactDigest,
    };
    sourceImpact = preview.references;
  }

  let primaryImpactDigest: string | undefined;
  const configured = proposedConfig.sources.find((source) => source.id === sourceId)!;
  if (options.primary === true && !configured.primary) {
    const fromSourceId = proposedConfig.sources.find((source) => source.primary)?.id;
    if (!fromSourceId) throw new CatalogDevSourceError('sourceConfigInvalid', 'Catalog primary source is missing.');
    const primaryImpact = await inspectCatalogSourceImpact({
      sourceId,
      cwd: workspace.workspaceRoot,
      env: options.env,
      primaryChange: { fromSourceId, toSourceId: sourceId },
      mode: 'none',
    });
    impacts.push(primaryImpact);
    primaryImpactDigest = calculateCatalogSourceImpactDigest(primaryImpact);
    proposedConfig = setPrimaryCatalogSource(proposedConfig, sourceId);
  }

  const intendedSource = proposedConfig.sources.find((source) => source.id === sourceId)!;
  const probe = await probeCatalogSourceGeneration({
    sourceId,
    source: intendedSource,
    cliVersion: options.cliVersion,
    env: options.env,
  });
  const generationImpact = await inspectCatalogSourceImpact({
    sourceId,
    cwd: workspace.workspaceRoot,
    env: options.env,
    sourcePrimary: intendedSource.primary,
    mode: 'generation',
    candidateManifest: probe.manifest,
    ...(probe.fragmentSnapshot ? { candidateFragmentSnapshot: probe.fragmentSnapshot } : {}),
  });
  impacts.push(generationImpact);
  const active = (await readCatalogGenerationState(options.env)).sources[sourceId]?.active ?? null;
  return {
    review: {
      workspaceIdentity: workspace.workspaceIdentity,
      snapshotDigest: status.snapshot.snapshotDigest,
      sourceId,
      initialConfigDigest: configSnapshot.digest,
      finalConfigDigest: calculateCatalogSourcesConfigDigest(proposedConfig),
      ...(sourceMutation ? { sourceMutation } : {}),
      ...(primaryImpactDigest ? { primaryImpactDigest } : {}),
      candidate: probe.candidate,
      active,
      generationImpactDigest: calculateCatalogSourceImpactDigest(generationImpact),
    },
    impacts,
    ...(sourceImpact ? { sourceImpact } : {}),
  };
}

export async function activateCatalogDevSource(options: {
  cwd: string;
  workspaceRoot?: string;
  sourceId?: string;
  primary?: boolean;
  forceBuild?: boolean;
  yes?: boolean;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
  expectedReview?: CatalogDevActivationReviewEvidence;
  runtime?: CatalogDevSourceRuntime;
}): Promise<CatalogDevActivateReceipt> {
  const { resolved, workspace } = await resolveWorkspace(options.cwd, options.workspaceRoot);
  const snapshotPath = path.join(workspace.workspaceRoot, DEFAULT_CATALOG_OUTPUT_PATH);
  const staticStatus = await getCatalogStatus({
    cwd: options.cwd, workspaceRoot: workspace.workspaceRoot, env: options.env,
  });
  let snapshotAction: 'reused' | 'built' = 'reused';
  let snapshotDigest = staticStatus.snapshot.snapshotDigest;
  if (options.expectedReview) {
    if (options.forceBuild === true
      || staticStatus.snapshot.state !== 'current'
      || snapshotDigest !== options.expectedReview.snapshotDigest
      || workspace.workspaceIdentity !== options.expectedReview.workspaceIdentity) {
      throw new CatalogDevSourceError(
        'operationReviewStale',
        'Catalog Workspace snapshot changed after Review. Review it again.',
      );
    }
  }
  if (options.forceBuild === true || staticStatus.snapshot.state !== 'current') {
    try {
      await runCatalogBuildCommand({
        workspaceRoot: workspace.workspaceRoot,
        workspaceRootResolvedFrom: resolved.workspaceRootResolvedFrom,
        force: options.forceBuild === true || staticStatus.snapshot.state !== 'absent',
        io: { stdout: () => undefined, stderr: () => undefined },
      });
      snapshotDigest = (await validateCatalogSnapshotComplete(snapshotPath)).snapshotDigest;
      snapshotAction = 'built';
    } catch (error) {
      return {
        receiptSchemaVersion: 2, command: 'catalog:dev:activate', ok: false, state: 'failed',
        workspaceIdentity: workspace.workspaceIdentity,
        snapshot: { action: 'built', digest: null },
        source: { id: options.sourceId ?? normalizeSuggestedSourceId(workspace.workspaceRoot), action: 'reused', primary: false },
        active: { ready: false, snapshotDigest: null },
        confirmation: null,
        recovery: ['Fix the Catalog Workspace, then rerun catalog dev activate.'],
        errors: [codedFailure(error, 'snapshotBuildFailed')],
      };
    }
  }

  let selectedId = options.sourceId ?? normalizeSuggestedSourceId(workspace.workspaceRoot);
  let sourceAction: 'added' | 'updated' | 'reused' = 'reused';
  let sourceCommitted = false;
  let confirmation: Confirmation | null = null;
  const completedConfirmations: Confirmation[] = [];
  try {
    const configSnapshot = await readCatalogSourcesConfigSnapshot(options.env);
    if (options.expectedReview && configSnapshot.digest !== options.expectedReview.initialConfigDigest) {
      throw new CatalogDevSourceError(
        'operationReviewStale',
        'Catalog source configuration changed after Review. Review it again.',
      );
    }
    const owned = managedSources(configSnapshot.config.sources, workspace.workspaceIdentity);
    if (owned.length > 1) {
      throw new CatalogDevSourceError('multipleManagedSources', 'Workspace owns multiple development sources.');
    }
    const existing = owned[0];
    if (options.sourceId !== undefined) {
      assertExplicitSourceId(options.sourceId);
      if (existing && existing.id !== options.sourceId) {
        throw new CatalogDevSourceError('sourceIdConflict', 'Workspace already owns another development source.');
      }
      const collision = configSnapshot.config.sources.find((source) => source.id === options.sourceId);
      if (collision && collision !== existing) {
        throw new CatalogDevSourceError('sourceIdConflict', 'The selected source ID is already in use.');
      }
    } else if (!existing && configSnapshot.config.sources.some((source) => source.id === selectedId)) {
      selectedId = suffixedSourceId(selectedId, workspace.workspaceIdentity);
      if (configSnapshot.config.sources.some((source) => source.id === selectedId)) {
        throw new CatalogDevSourceError('sourceIdConflict', 'The generated development source ID is already in use.');
      }
    }
    if (existing) selectedId = existing.id;
    if (options.expectedReview && selectedId !== options.expectedReview.sourceId) {
      throw new CatalogDevSourceError(
        'operationReviewStale',
        'Catalog development source selection changed after Review.',
      );
    }
    let currentConfigDigest = configSnapshot.digest;
    if (!existing) {
      sourceAction = 'added';
      const mutation = await addCatalogSourceCommand({
        source: {
          id: selectedId, type: 'path', path: snapshotPath, primary: false,
          managedBy: { kind: 'catalog-workspace', workspaceIdentity: workspace.workspaceIdentity },
        },
        cliVersion: options.cliVersion, cwd: workspace.workspaceRoot, env: options.env,
        runtime: options.runtime?.sourceRuntime,
        managedByWorkspaceIdentity: workspace.workspaceIdentity,
        expectedConfigDigest: options.expectedReview?.initialConfigDigest,
        expectedProposedConfigDigest: options.expectedReview?.sourceMutation?.proposedConfigDigest,
        expectedImpactDigest: options.expectedReview?.sourceMutation?.impactDigest,
      });
      currentConfigDigest = mutation.configDigest ?? currentConfigDigest;
      completedConfirmations.push(mutationConfirmation(mutation, options.yes === true));
      sourceCommitted = true;
    } else if (existing.path !== snapshotPath) {
      sourceAction = 'updated';
      const mutation = await updateCatalogSourceCommand({
        sourceId: existing.id, update: { type: 'path', path: snapshotPath },
        cliVersion: options.cliVersion, cwd: workspace.workspaceRoot, env: options.env,
        runtime: options.runtime?.sourceRuntime,
        managedByWorkspaceIdentity: workspace.workspaceIdentity,
        expectedConfigDigest: options.expectedReview?.initialConfigDigest,
        expectedProposedConfigDigest: options.expectedReview?.sourceMutation?.proposedConfigDigest,
        expectedImpactDigest: options.expectedReview?.sourceMutation?.impactDigest,
        requireIdentityChangeConfirmation: true,
        confirmIdentityChange: options.yes === true,
      });
      currentConfigDigest = mutation.configDigest ?? currentConfigDigest;
      completedConfirmations.push(mutationConfirmation(mutation, options.yes === true, true));
      sourceCommitted = true;
    }
    const current = (await readCatalogSourcesConfigSnapshot(options.env)).config.sources
      .find((source) => source.id === selectedId)!;
    if (options.primary === true && !current.primary) {
      const mutation = await setPrimaryCatalogSourceCommand({
        sourceId: selectedId, cwd: workspace.workspaceRoot, env: options.env,
        runtime: options.runtime?.sourceRuntime,
        requireImpactConfirmation: true,
        confirmImpact: options.yes === true,
        expectedConfigDigest: options.expectedReview ? currentConfigDigest : undefined,
        expectedImpactDigest: options.expectedReview?.primaryImpactDigest,
      });
      currentConfigDigest = mutation.configDigest ?? currentConfigDigest;
      completedConfirmations.push(mutationConfirmation(mutation, options.yes === true));
      sourceCommitted = true;
    }
    if (options.expectedReview && currentConfigDigest !== options.expectedReview.finalConfigDigest) {
      throw new CatalogDevSourceError(
        'operationReviewStale',
        'Catalog source configuration no longer matches Review.',
      );
    }
    await options.runtime?.beforeSync?.();
    const sync = await syncCatalogSourceCommand({
      sourceId: selectedId,
      cliVersion: options.cliVersion,
      cwd: workspace.workspaceRoot,
      impactConfirmed: options.yes === true,
      env: options.env,
      expectedCandidate: options.expectedReview?.candidate,
      expectedActive: options.expectedReview?.active,
      expectedConfigDigest: options.expectedReview?.finalConfigDigest,
      expectedImpactDigest: options.expectedReview?.generationImpactDigest,
    });
    // Exact repair can return no impact because it restores the same verified
    // candidate. Other activation paths return their actual lock-protected impact.
    if (sync.impact) completedConfirmations.push(sourceImpactConfirmation(selectedId, options.yes === true, {
      inventoryComplete: sync.impact.inventoryComplete, references: sync.impact.affectedReferences,
    }));
    confirmation = combineConfirmations(options.yes === true, completedConfirmations);
    await options.runtime?.afterSync?.();
    const finalStatus = await getCatalogDevSourceStatus({
      cwd: options.cwd,
      workspaceRoot: workspace.workspaceRoot,
      cliVersion: options.cliVersion,
      env: options.env,
    });
    if (
      !finalStatus.ok
      || !finalStatus.ready
      || finalStatus.active.snapshotDigest !== snapshotDigest
    ) throw new CatalogDevSourceError(
      'activeNotReady',
      'Catalog development source sync completed, but final Active status is not ready.',
    );
    const configured = (await readCatalogSourcesConfigSnapshot(options.env)).config.sources
      .find((source) => source.id === selectedId)!;
    return {
      receiptSchemaVersion: 2, command: 'catalog:dev:activate', ok: true, state: 'completed',
      workspaceIdentity: workspace.workspaceIdentity,
      snapshot: { action: snapshotAction, digest: snapshotDigest },
      source: { id: selectedId, action: sourceAction, primary: configured.primary },
      active: { ready: true, snapshotDigest: finalStatus.active.snapshotDigest },
      confirmation,
      recovery: [], errors: [],
    };
  } catch (error) {
    const blockedConfirmation = confirmationFromFailure(error, selectedId, options.yes === true);
    if (blockedConfirmation) confirmation = combineConfirmations(options.yes === true, [...completedConfirmations, blockedConfirmation]);
    else if (confirmation === null && completedConfirmations.some((entry) => entry.required)) {
      // A later failure cannot erase an already confirmed source mutation.
      // Without a known important effect, incomplete sync preparation remains unknown.
      confirmation = combineConfirmations(options.yes === true, completedConfirmations);
    }
    return {
      receiptSchemaVersion: 2, command: 'catalog:dev:activate', ok: false,
      state: snapshotAction === 'built' || sourceCommitted ? 'partial' : 'failed',
      workspaceIdentity: workspace.workspaceIdentity,
      snapshot: { action: snapshotAction, digest: snapshotDigest },
      source: { id: selectedId, action: sourceAction, primary: false },
      active: { ready: false, snapshotDigest: null },
      confirmation,
      recovery: ['The source configuration and snapshot were kept. Fix the problem, then rerun catalog dev activate.'],
      errors: [codedFailure(error, sourceCommitted ? 'sourceSyncFailed' : 'sourceConfigFailed')],
    };
  }
}

export async function getCatalogDevSourceStatus(options: {
  cwd: string;
  workspaceRoot?: string;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
}): Promise<CatalogDevStatusReceipt> {
  const empty: CatalogDevStatusReceipt = {
    receiptSchemaVersion: 4, command: 'catalog:dev:status', ok: false, ready: false,
    workspaceIdentity: null,
    snapshot: { state: 'absent', valid: false, digest: null },
    source: { exists: false, id: null, pathMatches: null, primary: null },
    active: {
      exists: false, ready: false, digestMatchesSnapshot: false, snapshotDigest: null,
      compatibility: null,
    },
    issues: [],
  };
  let workspace: Awaited<ReturnType<typeof resolveWorkspace>>;
  try {
    workspace = await resolveWorkspace(options.cwd, options.workspaceRoot);
  } catch (error) {
    empty.issues.push({ ...codedFailure(error, 'workspaceInvalid'), blocking: true });
    return empty;
  }
  empty.workspaceIdentity = workspace.workspace.workspaceIdentity;
  const staticStatus = await getCatalogStatus({
    cwd: options.cwd, workspaceRoot: workspace.workspace.workspaceRoot, env: options.env,
  }).catch(() => null);
  if (!staticStatus) {
    empty.issues.push({ code: 'catalogStatusInvalid', message: 'Catalog snapshot status is invalid.', blocking: true });
    return empty;
  }
  empty.snapshot = {
    state: staticStatus.snapshot.state,
    valid: staticStatus.snapshot.valid,
    digest: staticStatus.snapshot.snapshotDigest,
  };
  const workspaceIssues = staticStatus.issues.filter((issue) => issue.blocking);
  empty.issues.push(...workspaceIssues.map((issue) => ({
    code: issue.code,
    message: 'Catalog Workspace status has a blocking issue.',
    blocking: true,
  })));
  if (staticStatus.snapshot.state !== 'current') {
    empty.issues.push({
      code: `snapshot${staticStatus.snapshot.state[0]!.toUpperCase()}${staticStatus.snapshot.state.slice(1)}`,
      message: `Catalog development snapshot is ${staticStatus.snapshot.state}.`, blocking: true,
    });
  }
  const config = await readCatalogSourcesConfigSnapshot(options.env).catch(() => null);
  if (!config) {
    empty.issues.push({ code: 'sourceConfigInvalid', message: 'Catalog source configuration is invalid.', blocking: true });
    return empty;
  }
  const owned = managedSources(config.config.sources, workspace.workspace.workspaceIdentity);
  if (owned.length !== 1) {
    empty.issues.push({
      code: owned.length === 0 ? 'sourceInactive' : 'multipleManagedSources',
      message: owned.length === 0
        ? 'Workspace has no configured development source.'
        : 'Workspace owns multiple development sources.',
      blocking: true,
    });
  }
  const source = owned.length === 1 ? owned[0]! : null;
  if (source) {
    const snapshotPath = path.join(workspace.workspace.workspaceRoot, DEFAULT_CATALOG_OUTPUT_PATH);
    const pathMatches = source.path === snapshotPath;
    empty.source = { exists: true, id: source.id, pathMatches, primary: source.primary };
    if (!pathMatches) {
      empty.issues.push({ code: 'sourcePathMismatch', message: 'Managed source path does not match this Workspace.', blocking: true });
    }
    const status = await readCatalogGenerationStatus({ sourceId: source.id, env: options.env }).catch(() => null);
    const entry = status?.sources[0];
    const snapshotDigest = entry?.active?.snapshotDigest ?? null;
    const digestMatchesSnapshot = snapshotDigest !== null && snapshotDigest === empty.snapshot.digest;
    empty.active = {
      exists: entry?.active !== undefined,
      ready: entry?.activeReady === true,
      digestMatchesSnapshot,
      snapshotDigest,
      compatibility: entry?.compatibility ?? null,
    };
    if (!entry?.active) {
      empty.issues.push({ code: 'activeAbsent', message: 'Development source has no Active snapshot.', blocking: true });
    } else if (entry.compatibility?.state === 'unsupported') {
      empty.issues.push({
        code: 'awCapabilityUnsupported',
        message: 'Development source Active snapshot is incompatible with this AW.',
        blocking: true,
      });
    } else if (!entry.activeReady) {
      empty.issues.push({ code: entry.errorCode ?? 'activeNotReady', message: 'Development source Active snapshot is not ready.', blocking: true });
    }
    if (entry?.active && !digestMatchesSnapshot) {
      empty.issues.push({ code: 'activeSnapshotDigestMismatch', message: 'Active digest does not match the Workspace snapshot.', blocking: true });
    }
  }
  empty.ok = true;
  empty.ready = empty.snapshot.state === 'current'
    && staticStatus.ok
    && workspaceIssues.length === 0
    && source !== null
    && empty.source.pathMatches === true
    && empty.active.ready
    && empty.active.digestMatchesSnapshot;
  return empty;
}

export async function deactivateCatalogDevSource(options: {
  cwd: string;
  workspaceRoot?: string;
  sourceId?: string;
  replacementPrimary?: string;
  yes?: boolean;
  env: NodeJS.ProcessEnv;
  runtime?: CatalogDevSourceRuntime;
}): Promise<CatalogDevDeactivateReceipt> {
  if (options.workspaceRoot !== undefined && options.sourceId !== undefined) {
    throw new CatalogDevSourceError('invalidArguments', '--workspace-root and --source-id are mutually exclusive.');
  }
  const config = await readCatalogSourcesConfigSnapshot(options.env).catch(() => {
    throw new CatalogDevSourceError('sourceConfigInvalid', 'Catalog source configuration is invalid.');
  });
  let source: PathCatalogSource | undefined;
  let workspaceIdentity: string;
  let workspaceRoot: string;
  if (options.sourceId !== undefined) {
    assertExplicitSourceId(options.sourceId);
    const configuredSource = config.config.sources.find((entry) => entry.id === options.sourceId);
    if (configuredSource?.type !== 'path' || configuredSource.managedBy?.kind !== 'catalog-workspace') {
      throw new CatalogDevSourceError('managedSourceNotFound', 'The source is not a Workspace-managed path source.');
    }
    source = configuredSource;
    workspaceIdentity = configuredSource.managedBy.workspaceIdentity;
    workspaceRoot = options.cwd;
  } else {
    const resolved = await resolveWorkspace(options.cwd, options.workspaceRoot);
    workspaceIdentity = resolved.workspace.workspaceIdentity;
    workspaceRoot = resolved.workspace.workspaceRoot;
    const owned = managedSources(config.config.sources, workspaceIdentity);
    if (owned.length > 1) {
      throw new CatalogDevSourceError('multipleManagedSources', 'Workspace owns multiple development sources.');
    }
    source = owned[0];
  }
  if (!source) {
    return {
      receiptSchemaVersion: 4, command: 'catalog:dev:deactivate', ok: true, state: 'completed',
      workspaceIdentity, source: { id: null, action: 'absent', previousPrimary: false },
      replacementPrimarySourceId: null, impact: null, recovery: [], errors: [],
      confirmation: { required: false, provided: options.yes === true, effects: [] },
    };
  }
  let replacementPrimarySourceId: string | null = null;
  if (source.primary) {
    const others = config.config.sources.filter((entry) => entry.id !== source!.id);
    const requested = options.replacementPrimary === undefined
      ? others.find(isDefaultOfficialCatalogSource)
        ?? (others.length === 1 ? others[0] : undefined)
      : others.find((entry) => entry.id === options.replacementPrimary);
    if (!requested) {
      return {
        receiptSchemaVersion: 4, command: 'catalog:dev:deactivate', ok: false, state: 'failed',
        workspaceIdentity, source: { id: source.id, action: 'retained', previousPrimary: true },
        replacementPrimarySourceId: null,
        impact: null,
        confirmation: null,
        recovery: ['Select an existing replacement primary source.'],
        errors: [{ code: 'replacementPrimaryUnavailable', message: 'A replacement primary source is required.' }],
      };
    }
    replacementPrimarySourceId = requested.id;
  } else if (options.replacementPrimary !== undefined) {
    throw new CatalogDevSourceError('replacementPrimaryInvalid', '--replacement-primary requires a primary target source.');
  }
  const preview = await preflightCatalogSourceMutation({
    request: {
      action: 'remove',
      sourceId: source.id,
      ...(replacementPrimarySourceId === null ? {} : { replacementPrimarySourceId }),
    },
    cwd: workspaceRoot,
    env: options.env,
    managedByWorkspaceIdentity: workspaceIdentity,
  });
  const impact = preview.references;
  const confirmation = sourceImpactConfirmation(source.id, options.yes === true, impact, options.sourceId !== undefined);
  if (options.sourceId !== undefined && options.yes !== true) {
    return {
      receiptSchemaVersion: 4, command: 'catalog:dev:deactivate', ok: false, state: 'failed',
      workspaceIdentity,
      source: { id: source.id, action: 'retained', previousPrimary: source.primary },
      replacementPrimarySourceId,
      impact,
      confirmation,
      recovery: ['Rerun with --source-id and --yes.'],
      errors: [{ code: 'confirmationRequired', message: 'Recovery by source ID requires --yes.' }],
    };
  }
  if ((!impact.inventoryComplete || impact.references.length > 0) && options.yes !== true) {
    return {
      receiptSchemaVersion: 4, command: 'catalog:dev:deactivate', ok: false, state: 'failed',
      workspaceIdentity,
      source: { id: source.id, action: 'retained', previousPrimary: source.primary },
      replacementPrimarySourceId,
      impact,
      confirmation,
      recovery: ['Review the source impact, then rerun catalog dev deactivate with --yes.'],
      errors: [{
        code: 'catalogSourceImpactConfirmationRequired',
        message: 'Affected or unknown Catalog source references require --yes.',
      }],
    };
  }
  try {
    await removeCatalogSourceCommand({
      sourceId: source.id, cwd: workspaceRoot, env: options.env,
      runtime: options.runtime?.sourceRuntime,
      managedByWorkspaceIdentity: workspaceIdentity,
      expectedConfigDigest: preview.configDigest,
      expectedImpactDigest: preview.impactDigest,
      requireImpactConfirmation: true,
      confirmImpact: options.yes === true,
      ...(replacementPrimarySourceId === null ? {} : { replacementPrimarySourceId }),
    });
    return {
      receiptSchemaVersion: 4, command: 'catalog:dev:deactivate', ok: true, state: 'completed',
      workspaceIdentity, source: { id: source.id, action: 'removed', previousPrimary: source.primary },
      replacementPrimarySourceId, impact, recovery: [], errors: [],
      confirmation,
    };
  } catch (error) {
    const after = await readCatalogSourcesConfigSnapshot(options.env).catch(() => null);
    const stillExists = after?.config.sources.some((entry) => entry.id === source!.id) ?? true;
    const configChanged = after !== null && after.digest !== preview.configDigest;
    const stale = error instanceof CatalogSourcesConfigConflictError || configChanged;
    return {
      receiptSchemaVersion: 4, command: 'catalog:dev:deactivate', ok: false,
      state: stale ? 'failed' : !stillExists ? 'partial' : 'failed', workspaceIdentity,
      source: { id: source.id, action: stillExists ? 'retained' : 'removed', previousPrimary: source.primary },
      replacementPrimarySourceId,
      impact: failureImpact(error, impact),
      confirmation: sourceImpactConfirmation(source.id, options.yes === true, failureImpact(error, impact), options.sourceId !== undefined),
      recovery: ['Fix the source configuration, then rerun catalog dev deactivate.'],
      errors: [stale
        ? { code: 'operationReviewStale', message: 'Catalog source evidence changed. Review it again.' }
        : codedFailure(error, 'sourceConfigFailed')],
    };
  }
}
