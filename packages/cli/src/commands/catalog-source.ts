import type { CatalogSourceRefPolicy, SourceMutationData } from '../ui/ui-contract.js';
import type { Confirmation } from '../output/public-result.js';
import type {
  CatalogSource,
  CatalogSourcePrimaryChange,
  CatalogSourcesConfig,
} from '../types.js';
import { calculateCatalogSourceIdentity } from '../utils/catalog-source-identity.js';
import {
  calculateCatalogSourceImpactDigest,
  catalogSourceImpactRequiresConfirmation,
  inspectCatalogSourceImpact,
  type CatalogSourceImpact,
  type CatalogSourceImpactError,
  type CatalogSourceImpactReference,
} from '../utils/catalog-source-impact.js';
import {
  addCatalogSource,
  calculateCatalogSourcesConfigDigest,
  CatalogSourcesConfigConflictError,
  readCatalogSourcesConfigSnapshot,
  removeCatalogSource,
  replaceCatalogSourcesConfig,
  setPrimaryCatalogSource,
  updateCatalogSource,
  isCatalogSourceAutoCheckEnabled,
  type CatalogSourceUpdate,
} from '../utils/catalog-sources.js';
import {
  withAwHomeMutationLock,
  type AwHomeMutationToken,
} from '../utils/aw-home-mutation-lock.js';
import { removeCatalogSourceGenerationState } from '../utils/catalog-generation-state.js';

export interface CatalogSourceMutationReceipt extends Required<Pick<SourceMutationData, 'changed' | 'sourceId'>> {
  receiptSchemaVersion: 6;
  command: 'catalog:source:add' | 'catalog:source:update' | 'catalog:source:set-primary' | 'catalog:source:remove';
  ok: boolean;
  primarySourceId?: string;
  configDigest?: string;
  primaryChange: CatalogSourcePrimaryChange | null;
  references: CatalogSourceImpactReference[];
  errors: Array<{ code: string; message: string }>;
}

export interface CatalogSourceListPayload {
  catalogSourcesSchemaVersion: 2;
  primarySourceId: string;
  configDigest: string;
  sources: Array<CatalogSource & { sourceIdentity: string; autoCheck: boolean }>;
}

export type CatalogSourceCommandRuntime = {
  onContention?: (status: 'start' | 'done' | 'fail') => void;
  onProgress?: (event: CatalogSourceMutationProgress) => Promise<void> | void;
  awHomeMutationToken?: AwHomeMutationToken;
  afterImpactInspected?: () => Promise<void>;
};

export type CatalogSourceMutationProgressStage = 'savingConfig';

export interface CatalogSourceMutationProgress {
  action: CatalogSourceMutationRequest['action'];
  stage: CatalogSourceMutationProgressStage;
}

export type CatalogSourceMutationRequest =
  | { action: 'add'; source: CatalogSource }
  | { action: 'update'; sourceId: string; update: CatalogSourceUpdate; primary?: boolean }
  | { action: 'setPrimary'; sourceId: string }
  | { action: 'remove'; sourceId: string; replacementPrimarySourceId?: string };

export interface CatalogSourceMutationPreflight {
  sourceId: string;
  configDigest: string;
  proposedConfigDigest: string;
  sourceIdentity?: string;
  identityChanged: boolean;
  proposedSource?: CatalogSource;
  impactDigest: string;
  references: CatalogSourcePreflightInventory;
}

export interface CatalogSourcePreflightInventory {
  inventorySchemaVersion: 2;
  primaryChange: CatalogSourcePrimaryChange | null;
  inventoryComplete: boolean;
  references: CatalogSourceImpactReference[];
  errors: CatalogSourceImpactError[];
}

export class CatalogSourceImpactConfirmationRequiredError extends Error {
  readonly code = 'catalogSourceImpactConfirmationRequired';
  readonly impact: CatalogSourcePreflightInventory;

  constructor(impact: CatalogSourcePreflightInventory) {
    super('catalogSourceImpactConfirmationRequired: use --yes to confirm affected or unknown Catalog source references.');
    this.name = 'CatalogSourceImpactConfirmationRequiredError';
    this.impact = impact;
  }
}

function describeSourceCommandRebinding(sourceId: string): string {
  return `After installing a same-named plugin from the new source, existing approvals for aw command run ${sourceId}/<plugin>[/<platform>] -- can authorize the new code. This review covers the current user and project. Other projects may have matching rules.`;
}

export function sourceMutationConfirmation(
  sourceId: string,
  yes: boolean | undefined,
  preview?: Awaited<ReturnType<typeof preflightCatalogSourceMutation>>,
): Confirmation {
  const required = preview !== undefined && (preview.identityChanged || !preview.references.inventoryComplete || preview.references.references.length > 0);
  const message = preview?.identityChanged ? describeSourceCommandRebinding(sourceId)
    : 'Change the source used by the affected or unobserved plugin references.';
  return { required, provided: yes === true, effects: required ? [{ code: 'changeSource', message, subject: { sourceId }, impact: preview?.references.inventoryComplete ? 'shared' : 'unknown' }] : [] };
}

export class CatalogSourceIdentityChangeConfirmationRequiredError extends Error {
  readonly code = 'catalogSourceIdentityChangeConfirmationRequired';
  readonly impact: CatalogSourcePreflightInventory;

  constructor(impact: CatalogSourcePreflightInventory, sourceId: string) {
    super(`catalogSourceIdentityChangeConfirmationRequired: ${describeSourceCommandRebinding(sourceId)} Use --yes to confirm the source change.`);
    this.name = 'CatalogSourceIdentityChangeConfirmationRequiredError';
    this.impact = impact;
  }
}

export class CatalogSourceReviewStaleError extends Error {
  readonly code = 'operationReviewStale';
  readonly impact: CatalogSourcePreflightInventory;

  constructor(impact: CatalogSourcePreflightInventory) {
    super('operationReviewStale: Catalog source impact changed after review. Review it again.');
    this.name = 'CatalogSourceReviewStaleError';
    this.impact = impact;
  }
}

export class CatalogManagedSourceProtectedError extends Error {
  readonly code = 'managedSourceProtected';

  constructor(sourceId: string) {
    super(`Catalog source "${sourceId}" is managed by a Catalog Workspace. Use aw dev source commands.`);
    this.name = 'CatalogManagedSourceProtectedError';
  }
}

function assertManagedSourceAccess(options: {
  source: CatalogSource | undefined;
  managedByWorkspaceIdentity?: string;
}): void {
  const owner = options.source?.type === 'path' ? options.source.managedBy : undefined;
  if (!owner) return;
  if (owner.workspaceIdentity !== options.managedByWorkspaceIdentity) {
    throw new CatalogManagedSourceProtectedError(options.source!.id);
  }
}

async function reportMutationProgress(
  runtime: CatalogSourceCommandRuntime | undefined,
  event: CatalogSourceMutationProgress,
): Promise<void> {
  try {
    await runtime?.onProgress?.(event);
  } catch {
    // Progress observers must not change the source transaction result.
  }
}

function warnStateCleanupFailure(sourceId: string): void {
  try {
    process.emitWarning(
      `Catalog source "${sourceId}" was committed, but its orphan state cleanup failed.`,
      { code: 'AW_CATALOG_SOURCE_STATE_CLEANUP_FAILED' },
    );
  } catch {
    // Cleanup diagnostics cannot replace the config mutation result.
  }
}

async function withCatalogSourceMutationLock<T>(options: {
  env?: NodeJS.ProcessEnv;
  runtime?: CatalogSourceCommandRuntime;
  action: (locked: {
    env: NodeJS.ProcessEnv;
    runtime: CatalogSourceCommandRuntime;
  }) => Promise<T>;
}): Promise<T> {
  const env = options.env ?? process.env;
  return withAwHomeMutationLock({
    env,
    token: options.runtime?.awHomeMutationToken,
    onContention: options.runtime?.onContention,
    action: (awHomeMutationToken) => options.action({
      env,
      runtime: { ...options.runtime, awHomeMutationToken },
    }),
  });
}

function primarySourceId(config: CatalogSourcesConfig): string {
  return config.sources.find((source) => source.primary)!.id;
}

function catalogPrimaryChange(
  current: CatalogSourcesConfig,
  proposed: CatalogSourcesConfig,
): CatalogSourcePrimaryChange | undefined {
  const fromSourceId = primarySourceId(current);
  const toSourceId = primarySourceId(proposed);
  return fromSourceId === toSourceId ? undefined : { fromSourceId, toSourceId };
}

function unchangedReceipt(options: {
  command: CatalogSourceMutationReceipt['command'];
  sourceId: string;
  snapshot: Awaited<ReturnType<typeof readCatalogSourcesConfigSnapshot>>;
}): CatalogSourceMutationReceipt {
  return {
    receiptSchemaVersion: 6,
    command: options.command,
    ok: true,
    changed: false,
    sourceId: options.sourceId,
    primarySourceId: primarySourceId(options.snapshot.config),
    configDigest: options.snapshot.digest,
    primaryChange: null,
    references: [],
    errors: [],
  };
}

async function identityChanged(
  before: CatalogSource,
  after: CatalogSource,
): Promise<boolean> {
  return await calculateCatalogSourceIdentity(before) !== await calculateCatalogSourceIdentity(after);
}

function preflightInventory(impact: CatalogSourceImpact): CatalogSourcePreflightInventory {
  return {
    inventorySchemaVersion: 2,
    primaryChange: impact.primaryChange,
    inventoryComplete: impact.inventoryComplete,
    references: impact.affectedReferences,
    errors: impact.errors,
  };
}

export function sourceMutationPreview(preview: CatalogSourceMutationPreflight) {
  const { sourceId, references: impact } = preview;
  return {
    sourceId, dryRun: true, ok: true, changed: false,
    primaryChange: impact.primaryChange, references: impact.references, impact,
    confirmation: sourceMutationConfirmation(sourceId, false, preview),
  };
}

export async function preflightCatalogSourceMutation(options: {
  request: CatalogSourceMutationRequest;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  runtime?: CatalogSourceCommandRuntime;
  managedByWorkspaceIdentity?: string;
}): Promise<CatalogSourceMutationPreflight> {
  const env = options.env ?? process.env;
  const snapshot = await readCatalogSourcesConfigSnapshot(env);
  const request = options.request;
  const sourceId = request.action === 'add' ? request.source.id : request.sourceId;
  const before = snapshot.config.sources.find((source) => source.id === sourceId);
  const primaryOnly = request.action === 'update' && request.primary === true
    && Object.values(request.update).every((value) => value === undefined);
  assertManagedSourceAccess({
    source: request.action === 'add' ? request.source
      : (request.action === 'update' && !primaryOnly) || request.action === 'remove' ? before : undefined,
    managedByWorkspaceIdentity: options.managedByWorkspaceIdentity,
  });
  let proposedConfig = request.action === 'add'
    ? await addCatalogSource(snapshot.config, request.source, options.cwd)
    : request.action === 'update'
      ? await updateCatalogSource(snapshot.config, sourceId, request.update, options.cwd)
      : request.action === 'setPrimary'
        ? setPrimaryCatalogSource(snapshot.config, sourceId)
        : removeCatalogSource(snapshot.config, sourceId, request.replacementPrimarySourceId);
  if (request.action === 'update' && request.primary) {
    proposedConfig = setPrimaryCatalogSource(proposedConfig, sourceId);
  }
  const primaryChange = catalogPrimaryChange(snapshot.config, proposedConfig);
  const after = proposedConfig.sources.find((source) => source.id === sourceId);
  const changedIdentity = Boolean(before && after && await identityChanged(before, after));
  const sourceIdentity = after ? await calculateCatalogSourceIdentity(after) : undefined;
  const impact = request.action === 'remove' || changedIdentity || primaryChange
    ? await inspectCatalogSourceImpact({
        sourceId,
        cwd: options.cwd,
        env,
        sourcePrimary: before?.primary === true,
        ...(primaryChange ? { primaryChange } : {}),
        mode: request.action === 'remove' ? 'remove'
          : changedIdentity ? 'identityChange' : 'none',
      })
    : {
        impactSchemaVersion: 3 as const,
        sourceId,
        primaryChange: null,
        inventoryComplete: true,
        references: [] as CatalogSourceImpactReference[],
        affectedReferences: [] as CatalogSourceImpactReference[],
        changes: {
          added: [], removed: [], changed: [], newlyIncompatible: [],
          dependencyChanged: [], platformSupportChanged: [],
        },
        errors: [] as CatalogSourceImpactError[],
      };
  return {
    sourceId,
    configDigest: snapshot.digest,
    proposedConfigDigest: calculateCatalogSourcesConfigDigest(proposedConfig),
    ...(sourceIdentity ? { sourceIdentity } : {}),
    identityChanged: changedIdentity,
    ...(after ? { proposedSource: after } : {}),
    impactDigest: calculateCatalogSourceImpactDigest(impact),
    references: preflightInventory(impact),
  };
}

async function commitConfig(options: {
  command: CatalogSourceMutationReceipt['command'];
  sourceId: string;
  config: CatalogSourcesConfig;
  expectedDigest: string;
  references?: CatalogSourcePreflightInventory;
  env: NodeJS.ProcessEnv;
  runtime?: CatalogSourceCommandRuntime;
}): Promise<CatalogSourceMutationReceipt> {
  const written = await replaceCatalogSourcesConfig({
    config: options.config,
    expectedDigest: options.expectedDigest,
    env: options.env,
    beforeReplace: async () => {
      await reportMutationProgress(options.runtime, {
        action: options.command === 'catalog:source:add' ? 'add'
          : options.command === 'catalog:source:update' ? 'update'
            : options.command === 'catalog:source:set-primary' ? 'setPrimary' : 'remove',
        stage: 'savingConfig',
      });
    },
  });
  return {
    receiptSchemaVersion: 6,
    command: options.command,
    ok: true,
    changed: true,
    sourceId: options.sourceId,
    primarySourceId: primarySourceId(written.config),
    configDigest: written.digest,
    primaryChange: options.references?.primaryChange ?? null,
    references: options.references?.references ?? [],
    errors: (options.references?.errors ?? []).map((error) => ({
      code: error.code,
      message: error.code === 'stateInventoryFailed'
        ? 'Catalog source reference inventory is incomplete.'
        : 'The previous Catalog manifest is unavailable.',
    })),
  };
}

export async function listCatalogSources(options: {
  env?: NodeJS.ProcessEnv;
} = {}): Promise<CatalogSourceListPayload> {
  const snapshot = await readCatalogSourcesConfigSnapshot(options.env);
  return {
    catalogSourcesSchemaVersion: 2,
    primarySourceId: primarySourceId(snapshot.config),
    configDigest: snapshot.digest,
    sources: await Promise.all(snapshot.config.sources.map(async (source) => ({
      ...source,
      autoCheck: isCatalogSourceAutoCheckEnabled(source),
      sourceIdentity: await calculateCatalogSourceIdentity(source),
    }))),
  };
}

export async function addCatalogSourceCommand(options: {
  source: CatalogSource;
  cliVersion: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  runtime?: CatalogSourceCommandRuntime;
  expectedConfigDigest?: string;
  expectedProposedConfigDigest?: string;
  expectedImpactDigest?: string;
  managedByWorkspaceIdentity?: string;
  requireImpactConfirmation?: boolean;
  confirmImpact?: boolean;
}): Promise<CatalogSourceMutationReceipt> {
  const preview = options.source.primary
    ? await preflightCatalogSourceMutation({
        request: { action: 'add', source: options.source },
        cwd: options.cwd,
        env: options.env,
        managedByWorkspaceIdentity: options.managedByWorkspaceIdentity,
      })
    : undefined;
  if (preview) await options.runtime?.afterImpactInspected?.();
  return withCatalogSourceMutationLock({
    env: options.env,
    runtime: options.runtime,
    action: async ({ env, runtime }) => {
      const snapshot = await readCatalogSourcesConfigSnapshot(env);
      assertManagedSourceAccess({
        source: options.source,
        managedByWorkspaceIdentity: options.managedByWorkspaceIdentity,
      });
      if (preview && snapshot.digest !== preview.configDigest) {
        throw new CatalogSourceReviewStaleError(preview.references);
      }
      if (options.expectedConfigDigest && snapshot.digest !== options.expectedConfigDigest) {
        throw new CatalogSourcesConfigConflictError(options.expectedConfigDigest, snapshot.digest);
      }
      const sourceIsNew = !snapshot.config.sources.some((source) => source.id === options.source.id);
      const hasProposedConfigEvidence = options.expectedProposedConfigDigest !== undefined;
      if (!preview && !hasProposedConfigEvidence && sourceIsNew) {
        await removeCatalogSourceGenerationState({ sourceId: options.source.id, env });
      }
      const config = await addCatalogSource(snapshot.config, options.source, options.cwd);
      if (preview || hasProposedConfigEvidence) {
        const expectedProposedConfigDigest = options.expectedProposedConfigDigest
          ?? preview!.proposedConfigDigest;
        if (calculateCatalogSourcesConfigDigest(config) !== expectedProposedConfigDigest) {
          throw new CatalogSourceReviewStaleError(preview?.references ?? {
            inventorySchemaVersion: 2,
            primaryChange: null,
            inventoryComplete: true,
            references: [],
            errors: [],
          });
        }
      }
      const primaryChange = catalogPrimaryChange(snapshot.config, config);
      let references = preview?.references;
      if (primaryChange) {
        const impact = await inspectCatalogSourceImpact({
          sourceId: options.source.id,
          cwd: options.cwd,
          env,
          primaryChange,
          mode: 'none',
        });
        references = preflightInventory(impact);
        const expectedImpactDigest = options.expectedImpactDigest ?? preview!.impactDigest;
        if (calculateCatalogSourceImpactDigest(impact) !== expectedImpactDigest) {
          throw new CatalogSourceReviewStaleError(references);
        }
        if (options.requireImpactConfirmation === true
          && catalogSourceImpactRequiresConfirmation(impact)
          && options.confirmImpact !== true) {
          throw new CatalogSourceImpactConfirmationRequiredError(references);
        }
      }
      if (calculateCatalogSourcesConfigDigest(config) === snapshot.digest) {
        return unchangedReceipt({ command: 'catalog:source:add', sourceId: options.source.id, snapshot });
      }
      if ((preview || hasProposedConfigEvidence) && sourceIsNew) {
        await removeCatalogSourceGenerationState({ sourceId: options.source.id, env });
      }
      const receipt = await commitConfig({
        command: 'catalog:source:add',
        sourceId: options.source.id,
        config,
        expectedDigest: snapshot.digest,
        references,
        env,
        runtime,
      });
      return receipt;
    },
  });
}

export async function updateCatalogSourceCommand(options: {
  sourceId: string;
  update: CatalogSourceUpdate;
  primary?: boolean;
  cliVersion: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  runtime?: CatalogSourceCommandRuntime;
  expectedConfigDigest?: string;
  expectedProposedConfigDigest?: string;
  managedByWorkspaceIdentity?: string;
  requireIdentityChangeConfirmation?: boolean;
  confirmIdentityChange?: boolean;
  requireImpactConfirmation?: boolean;
  confirmImpact?: boolean;
  expectedImpactDigest?: string;
}): Promise<CatalogSourceMutationReceipt> {
  const preview = await preflightCatalogSourceMutation({
    request: { action: 'update', sourceId: options.sourceId, update: options.update, primary: options.primary },
    cwd: options.cwd,
    env: options.env,
    managedByWorkspaceIdentity: options.managedByWorkspaceIdentity,
  });
  await options.runtime?.afterImpactInspected?.();
  return withCatalogSourceMutationLock({
    env: options.env,
    runtime: options.runtime,
    action: async ({ env, runtime }) => {
      const snapshot = await readCatalogSourcesConfigSnapshot(env);
      const primaryOnly = options.primary === true
        && Object.values(options.update).every((value) => value === undefined);
      assertManagedSourceAccess({
        source: primaryOnly ? undefined : snapshot.config.sources.find((source) => source.id === options.sourceId),
        managedByWorkspaceIdentity: options.managedByWorkspaceIdentity,
      });
      if (snapshot.digest !== preview.configDigest) {
        throw new CatalogSourcesConfigConflictError(preview.configDigest, snapshot.digest);
      }
      if (options.expectedConfigDigest && snapshot.digest !== options.expectedConfigDigest) {
        throw new CatalogSourcesConfigConflictError(options.expectedConfigDigest, snapshot.digest);
      }
      let config = await updateCatalogSource(snapshot.config, options.sourceId, options.update, options.cwd);
      if (options.primary) config = setPrimaryCatalogSource(config, options.sourceId);
      const expectedProposedConfigDigest = options.expectedProposedConfigDigest
        ?? preview.proposedConfigDigest;
      if (calculateCatalogSourcesConfigDigest(config) !== expectedProposedConfigDigest) {
        throw new CatalogSourceReviewStaleError(preview.references);
      }
      const before = snapshot.config.sources.find((source) => source.id === options.sourceId)!;
      const after = config.sources.find((source) => source.id === options.sourceId)!;
      const changedIdentity = await identityChanged(before, after);
      const primaryChange = catalogPrimaryChange(snapshot.config, config);
      let references = preview.references;
      if (changedIdentity || primaryChange) {
        const impact = await inspectCatalogSourceImpact({
          sourceId: options.sourceId,
          cwd: options.cwd,
          env,
          sourcePrimary: before.primary,
          ...(primaryChange ? { primaryChange } : {}),
          mode: changedIdentity ? 'identityChange' : 'none',
        });
        references = preflightInventory(impact);
        if (options.expectedImpactDigest
          && calculateCatalogSourceImpactDigest(impact) !== options.expectedImpactDigest) {
          throw new CatalogSourceReviewStaleError(references);
        }
        if (changedIdentity && options.requireIdentityChangeConfirmation && options.confirmIdentityChange !== true) {
          throw new CatalogSourceIdentityChangeConfirmationRequiredError(references, options.sourceId);
        }
        if (primaryChange && options.requireImpactConfirmation === true
          && catalogSourceImpactRequiresConfirmation(impact)
          && options.confirmImpact !== true) {
          throw new CatalogSourceImpactConfirmationRequiredError(references);
        }
      }
      if (calculateCatalogSourcesConfigDigest(config) === snapshot.digest) {
        return unchangedReceipt({ command: 'catalog:source:update', sourceId: options.sourceId, snapshot });
      }
      const receipt = await commitConfig({
        command: 'catalog:source:update',
        sourceId: options.sourceId,
        config,
        expectedDigest: snapshot.digest,
        references,
        env,
        runtime,
      });
      return receipt;
    },
  });
}

export async function setPrimaryCatalogSourceCommand(options: {
  sourceId: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  runtime?: CatalogSourceCommandRuntime;
  expectedConfigDigest?: string;
  expectedImpactDigest?: string;
  requireImpactConfirmation?: boolean;
  confirmImpact?: boolean;
}): Promise<CatalogSourceMutationReceipt> {
  const preview = await preflightCatalogSourceMutation({
    request: { action: 'setPrimary', sourceId: options.sourceId },
    cwd: options.cwd,
    env: options.env,
  });
  await options.runtime?.afterImpactInspected?.();
  return withCatalogSourceMutationLock({
    env: options.env,
    runtime: options.runtime,
    action: async ({ env, runtime }) => {
      const snapshot = await readCatalogSourcesConfigSnapshot(env);
      if (snapshot.digest !== preview.configDigest) {
        throw new CatalogSourcesConfigConflictError(preview.configDigest, snapshot.digest);
      }
      if (options.expectedConfigDigest && snapshot.digest !== options.expectedConfigDigest) {
        throw new CatalogSourcesConfigConflictError(options.expectedConfigDigest, snapshot.digest);
      }
      const config = setPrimaryCatalogSource(snapshot.config, options.sourceId);
      const primaryChange = catalogPrimaryChange(snapshot.config, config);
      if (!primaryChange) {
        return unchangedReceipt({ command: 'catalog:source:set-primary', sourceId: options.sourceId, snapshot });
      }
      const impact = await inspectCatalogSourceImpact({
        sourceId: options.sourceId,
        cwd: options.cwd,
        env,
        ...(primaryChange ? { primaryChange } : {}),
        mode: 'none',
      });
      const references = preflightInventory(impact);
      const impactDigest = calculateCatalogSourceImpactDigest(impact);
      if (options.expectedImpactDigest && impactDigest !== options.expectedImpactDigest) {
        throw new CatalogSourceReviewStaleError(references);
      }
      if (options.requireImpactConfirmation === true
        && catalogSourceImpactRequiresConfirmation(impact)
        && options.confirmImpact !== true) {
        throw new CatalogSourceImpactConfirmationRequiredError(references);
      }
      return commitConfig({
        command: 'catalog:source:set-primary',
        sourceId: options.sourceId,
        config,
        expectedDigest: snapshot.digest,
        references,
        env,
        runtime,
      });
    },
  });
}

export async function removeCatalogSourceCommand(options: {
  sourceId: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  runtime?: CatalogSourceCommandRuntime;
  expectedConfigDigest?: string;
  managedByWorkspaceIdentity?: string;
  requireImpactConfirmation?: boolean;
  confirmImpact?: boolean;
  expectedImpactDigest?: string;
  replacementPrimarySourceId?: string;
}): Promise<CatalogSourceMutationReceipt> {
  const preview = await preflightCatalogSourceMutation({
    request: {
      action: 'remove',
      sourceId: options.sourceId,
      ...(options.replacementPrimarySourceId === undefined
        ? {}
        : { replacementPrimarySourceId: options.replacementPrimarySourceId }),
    },
    cwd: options.cwd,
    env: options.env,
    managedByWorkspaceIdentity: options.managedByWorkspaceIdentity,
  });
  await options.runtime?.afterImpactInspected?.();
  return withCatalogSourceMutationLock({
    env: options.env,
    runtime: options.runtime,
    action: async ({ env, runtime }) => {
      const snapshot = await readCatalogSourcesConfigSnapshot(env);
      assertManagedSourceAccess({
        source: snapshot.config.sources.find((source) => source.id === options.sourceId),
        managedByWorkspaceIdentity: options.managedByWorkspaceIdentity,
      });
      if (snapshot.digest !== preview.configDigest) {
        throw new CatalogSourcesConfigConflictError(preview.configDigest, snapshot.digest);
      }
      if (options.expectedConfigDigest && snapshot.digest !== options.expectedConfigDigest) {
        throw new CatalogSourcesConfigConflictError(options.expectedConfigDigest, snapshot.digest);
      }
      const before = snapshot.config.sources.find((source) => source.id === options.sourceId)!;
      const config = removeCatalogSource(
        snapshot.config,
        options.sourceId,
        options.replacementPrimarySourceId,
      );
      const primaryChange = catalogPrimaryChange(snapshot.config, config);
      const impact = await inspectCatalogSourceImpact({
        sourceId: options.sourceId,
        cwd: options.cwd,
        env,
        sourcePrimary: before.primary,
        ...(primaryChange ? { primaryChange } : {}),
        mode: 'remove',
      });
      const references = preflightInventory(impact);
      if (options.expectedImpactDigest
        && calculateCatalogSourceImpactDigest(impact) !== options.expectedImpactDigest) {
        throw new CatalogSourceReviewStaleError(references);
      }
      if (options.requireImpactConfirmation === true
        && catalogSourceImpactRequiresConfirmation(impact)
        && options.confirmImpact !== true) {
        throw new CatalogSourceImpactConfirmationRequiredError(references);
      }
      if (calculateCatalogSourcesConfigDigest(config) === snapshot.digest) {
        return unchangedReceipt({ command: 'catalog:source:remove', sourceId: options.sourceId, snapshot });
      }
      const receipt = await commitConfig({
        command: 'catalog:source:remove',
        sourceId: options.sourceId,
        config,
        expectedDigest: snapshot.digest,
        references,
        env,
        runtime,
      });
      await removeCatalogSourceGenerationState({ sourceId: options.sourceId, env })
        .catch(() => warnStateCleanupFailure(options.sourceId));
      return receipt;
    },
  });
}

export function explicitRefPolicy(ref: string | undefined, defaultRef: boolean): CatalogSourceRefPolicy {
  return defaultRef ? { type: 'cliChannel' } : { type: 'explicit', ref: ref! };
}
