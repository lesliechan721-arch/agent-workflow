import path from 'node:path';
import { NATIVE_PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core';

import type {
  GeneratedArtifact,
  CommandProducerResult,
  CatalogResolution,
  PlatformName,
  PluginMeta,
  RebuildActionEvent,
  RebuildActionName,
  RebuildCommand,
  Scope,
} from '../types.js';
import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import { readSafeOperationError, type SafeOperationErrorMetadata } from '../utils/safe-operation-diagnostic.js';
import type { OperationAction } from './operation-plan.js';
import type { CodexActivationMigration, PreparedPlatformTarget } from './rebuild-platform-integration.js';
import type { DeploymentReceipt } from '../platforms/contracts.js';
import {
  cleanupOwnedComponents,
  inspectOwnedComponents,
  type CleanupResult,
  type NativeOwnershipProbe,
  type NativeOwnershipRemove,
  type OwnedComponent,
  type OwnedComponentExecutor,
  type OwnershipInspection,
  validateOwnerIdentity,
} from '../utils/ownership.js';

export type { RebuildActionName, RebuildCommand } from '../types.js';

export interface RebuildTargetIdentity {
  sourceId?: string;
  sourceIdentity?: string;
  pluginId?: string;
  marketplaceName?: string;
  marketplaceRoot?: string;
  pluginName: string;
  pluginVersion: string;
  platform: PlatformName;
  scope: Scope;
  cwd: string;
}

export interface DesiredTarget {
  deploymentExclusions?: import('../platforms/contracts.js').DeploymentExclusion[];
  /** Operation-local observations from the resolved physical deployments. */
  platformObservations?: readonly {
    binding: import('../platforms/contracts.js').DeploymentBinding;
    observation: import('../platforms/contracts.js').DeploymentObservation;
  }[];
  platformDeployment?: PreparedPlatformTarget;
  plugin: PluginMeta;
  identity: RebuildTargetIdentity;
  ownedComponents: readonly OwnedComponent[];
  desiredOwnedComponents?: readonly OwnedComponent[];
  optionalOwnedComponents?: readonly OwnedComponent[];
  requiresNative: boolean;
  writeNativeRequired?: boolean;
  artifacts: readonly GeneratedArtifact[];
  operationActions?: readonly OperationAction[];
  catalog?: CatalogResolution;
  preApplySource: PluginMeta;
  forceExclusiveCleanup?: boolean;
  commandResults?: CommandProducerResult[];
}

export interface RebuildAction {
  name: RebuildActionName;
  status: 'succeeded' | 'failed';
}

export interface RebuildFailure {
  phase: RebuildActionName | 'preflight';
  message: string;
  label?: string;
  operationDiagnostic?: SafeOperationErrorMetadata;
}

interface RebuildResultBase {
  cleanupNotices?: import('../platforms/contracts.js').Diagnostic[];
  cleanupMutation?: 'confirmed' | 'possible';
  deploymentExclusions?: import('../platforms/contracts.js').DeploymentExclusion[];
  deploymentReceipts?: DeploymentReceipt[];
  command: RebuildCommand;
  target: RebuildTargetIdentity;
  actions: RebuildAction[];
  cleanupAttempted: boolean;
  removed: string[];
  absent: string[];
  residual: string[];
  quarantined: string[];
  failures: RebuildFailure[];
}

export interface RebuildSucceededResult extends RebuildResultBase {
  status: 'succeeded';
}

export interface RebuildFailedResult extends RebuildResultBase {
  status: 'failed';
  error: {
    phase: RebuildFailure['phase'];
    message: string;
    operationDiagnostic?: SafeOperationErrorMetadata;
  };
}

export type RebuildResult = RebuildSucceededResult | RebuildFailedResult;

export interface RebuildPreApplyInvocation {
  target: DesiredTarget;
  plugin: PluginMeta;
}

export interface RebuildTargetDriver {
  ownership: OwnedComponentExecutor;
  applyManagedCommands?(target: DesiredTarget): Promise<void>;
  preflightMutation?(target: DesiredTarget): Promise<void>;
  beforeCleanupMutation?(component: OwnedComponent): Promise<void>;
  preflightMaterialize?(target: DesiredTarget): Promise<void>;
  selectRecoveryCleanupComponents?(
    target: DesiredTarget,
    components: readonly OwnedComponent[],
  ): readonly OwnedComponent[];
  deferPostcheck?(target: DesiredTarget, postcheck: () => Promise<void>): boolean;
  completePostchecks?(): Promise<readonly DeferredRebuildPostcheckFailure[]>;
  finalizeCleanup?(target: DesiredTarget): Promise<void>;
  writeNative(target: DesiredTarget): Promise<void>;
  writeArtifacts(target: DesiredTarget): Promise<void | readonly GeneratedArtifact[]>;
  probeNative?: NativeOwnershipProbe;
  probeNativeHealth?: NativeOwnershipProbe;
  removeNative?: NativeOwnershipRemove;
  runPreApply(invocation: RebuildPreApplyInvocation): Promise<void>;
}

export interface DeferredRebuildPostcheckFailure {
  target: DesiredTarget;
  error: unknown;
}

function artifactIdentity(artifact: GeneratedArtifact): string {
  return [
    artifact.platform,
    artifact.kind,
    path.resolve(artifact.path),
    artifact.artifactKey ?? '',
    artifact.id ?? '',
    artifact.target ?? '',
    artifact.state ?? '',
  ].join('\0');
}

function bindWrittenArtifacts(
  target: DesiredTarget,
  written: void | readonly GeneratedArtifact[],
): void {
  if (written === undefined) return;
  const expected = target.artifacts.map(artifactIdentity).sort();
  const actual = written.map(artifactIdentity).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('Artifact writer result does not match the precomputed desired artifact plan.');
  }
  target.artifacts = [...written];
}

interface ResultAccumulator {
  actions: RebuildAction[];
  cleanupAttempted: boolean;
  removed: string[];
  absent: string[];
  residual: string[];
  quarantined: string[];
  failures: RebuildFailure[];
}

interface RebuildActionEvents {
  command: RebuildCommand;
  target: RebuildTargetIdentity;
  emit: ((event: RebuildActionEvent) => void | Promise<void>) | undefined;
  now: () => number;
}

export interface PreparedRebuildOperation {
  command: RebuildCommand;
  target: DesiredTarget;
  inspection: OwnershipInspection;
  actions: RebuildAction[];
}

export type PrepareRebuildOperationResult =
  | { status: 'ready'; preparation: PreparedRebuildOperation }
  | { status: 'failed'; result: RebuildResult };

function createAccumulator(): ResultAccumulator {
  return {
    actions: [],
    cleanupAttempted: false,
    removed: [],
    absent: [],
    residual: [],
    quarantined: [],
    failures: [],
  };
}

function rebuildFailureDiagnostic(error: unknown): SafeOperationErrorMetadata | undefined {
  if (recoveryInterruptionCode(error) === 'processCleanupUnconfirmed') {
    return { code: 'processCleanupUnconfirmed', safeMessage: 'Process cleanup could not be confirmed.' };
  }
  return readSafeOperationError(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const REBUILD_ACTION_FAILURE_MESSAGES: Record<RebuildActionName, string> = {
  'preflight.inspect': '检查当前组件失败。',
  'stale.cleanup': '清理过期组件失败。',
  'native.write': '写入平台插件失败。',
  'artifacts.write': '写入插件文件失败。',
  preApply: '运行 preApply 失败。',
  'postcheck.inspect': '检查写入结果失败。',
  'recovery.cleanup': '清理失败写入失败。',
  'cleanup.owned': '清理 AW 组件失败。',
};

function rebuildActionFailureMessage(name: RebuildActionName): string {
  return REBUILD_ACTION_FAILURE_MESSAGES[name];
}

async function emitRebuildAction(
  events: RebuildActionEvents,
  event: RebuildActionEvent,
): Promise<void> {
  try {
    await events.emit?.(event);
  } catch {
    // Progress diagnostics must not change the rebuild result.
  }
}

function pushUnique(target: string[], values: readonly string[]): void {
  for (const value of values) {
    if (!target.includes(value)) target.push(value);
  }
}

function mergeCleanup(
  accumulator: ResultAccumulator,
  cleanup: CleanupResult,
  phase: RebuildActionName,
): void {
  pushUnique(accumulator.removed, cleanup.removed);
  pushUnique(accumulator.absent, cleanup.absent);
  pushUnique(accumulator.residual, cleanup.residual);
  pushUnique(accumulator.quarantined, cleanup.quarantined);
  accumulator.failures.push(...cleanup.failures.map((failure) => ({
    phase,
    label: failure.label,
    message: failure.message,
    ...(failure.operationDiagnostic ? { operationDiagnostic: failure.operationDiagnostic } : {}),
  })));
}

function succeeded(
  command: RebuildCommand,
  target: DesiredTarget,
  accumulator: ResultAccumulator,
): RebuildSucceededResult {
  return { status: 'succeeded', command, target: target.identity, ...accumulator,
    ...(target.deploymentExclusions?.length ? { deploymentExclusions: target.deploymentExclusions } : {}) };
}

function failed(
  command: RebuildCommand,
  target: DesiredTarget,
  accumulator: ResultAccumulator,
  phase: RebuildFailure['phase'],
  message: string,
  operationDiagnostic?: SafeOperationErrorMetadata,
): RebuildFailedResult {
  operationDiagnostic ??= accumulator.failures.find((failure) =>
    failure.phase === phase && failure.message === message)?.operationDiagnostic;
  if (!accumulator.failures.some((failure) => failure.phase === phase && failure.message === message)) {
    accumulator.failures.unshift({ phase, message, ...(operationDiagnostic ? { operationDiagnostic } : {}) });
  }
  return {
    status: 'failed',
    command,
    target: target.identity,
    ...(target.deploymentExclusions?.length ? { deploymentExclusions: target.deploymentExclusions } : {}),
    ...accumulator,
    error: { phase, message, ...(operationDiagnostic ? { operationDiagnostic } : {}) },
  };
}

async function action<T>(
  accumulator: ResultAccumulator,
  name: RebuildActionName,
  operation: () => Promise<T>,
  events: RebuildActionEvents,
  failureMessage?: (value: T) => string | null | undefined,
): Promise<T> {
  const startedAt = events.now();
  await emitRebuildAction(events, {
    type: 'rebuild:action',
    source: {
      plugin: events.target.pluginName,
      platform: events.target.platform,
      scope: events.target.scope,
      action: events.command,
    },
    data: { name, phase: 'start' },
  });
  let value: T;
  let message: string | null | undefined;
  try {
    value = await operation();
    message = failureMessage?.(value);
    accumulator.actions.push({ name, status: message ? 'failed' : 'succeeded' });
  } catch (error) {
    accumulator.actions.push({ name, status: 'failed' });
    await emitRebuildAction(events, {
      type: 'rebuild:action',
      source: {
        plugin: events.target.pluginName,
        platform: events.target.platform,
        scope: events.target.scope,
        action: events.command,
      },
      data: {
        name,
        phase: 'failure',
        durationMs: Math.max(0, events.now() - startedAt),
        message: rebuildActionFailureMessage(name),
      },
    });
    throw error;
  }
  await emitRebuildAction(events, {
    type: 'rebuild:action',
    source: {
      plugin: events.target.pluginName,
      platform: events.target.platform,
      scope: events.target.scope,
      action: events.command,
    },
    data: message
      ? {
          name,
          phase: 'failure',
          durationMs: Math.max(0, events.now() - startedAt),
          message: rebuildActionFailureMessage(name),
        }
      : {
          name,
          phase: 'success',
          durationMs: Math.max(0, events.now() - startedAt),
        },
  });
  return value;
}

function validateDesiredTarget(target: DesiredTarget): void {
  const { sourceId, sourceIdentity, pluginId, pluginName, pluginVersion, platform, scope } = target.identity;
  if (sourceId !== undefined && (
    !sourceIdentity
    || pluginId !== `${sourceId}/${pluginName}`
  )) {
    throw new Error('Desired target has an invalid namespaced source identity.');
  }
  if (
    target.plugin.manifest.name !== pluginName
    || target.preApplySource.manifest.name !== pluginName
    || target.plugin.manifest.version !== pluginVersion
    || target.preApplySource.manifest.version !== pluginVersion
  ) {
    throw new Error('Desired target plugin name/version does not match its preApply source and identity.');
  }
  if (!NATIVE_PLATFORM_TARGETS.includes(platform)) {
    throw new Error(`Desired target platform is invalid: ${String(platform)}`);
  }
  if (scope !== 'user' && scope !== 'project') {
    throw new Error(`Desired target scope is invalid: ${String(scope)}`);
  }

  const identityKeys = new Set<string>();
  const componentPaths = new Set<string>();
  const desiredComponents = target.desiredOwnedComponents ?? target.ownedComponents;
  let nativeCount = 0;
  for (const component of target.ownedComponents) {
    validateOwnerIdentity(component.identity);
    if (
      component.identity.plugin !== pluginName
      || component.identity.sourceId !== sourceId
      || component.identity.pluginId !== pluginId
      || component.identity.platform !== platform
      || component.identity.scope !== scope
    ) {
      throw new Error('Owned component identity does not match the desired target.');
    }
    const identityKey = [
      component.identity.owner,
      component.identity.plugin,
      component.identity.artifactKey,
      component.identity.platform,
      component.identity.scope,
      component.kind,
    ].join('\0');
    if (identityKeys.has(identityKey)) {
      throw new Error(`Desired target has a duplicate owned component identity: ${component.identity.artifactKey}`);
    }
    identityKeys.add(identityKey);

    if ('path' in component) {
      const componentPath = path.resolve(component.path);
      if (componentPaths.has(componentPath)) {
        throw new Error(`Desired target has a duplicate owned component path: ${component.path}`);
      }
      componentPaths.add(componentPath);
    }
    if (component.kind === 'native-plugin') {
      const expectedNativePluginId = `${pluginName}@${target.identity.marketplaceName ?? 'aw'}`;
      if (component.pluginId !== expectedNativePluginId) {
        throw new Error(`Native plugin identity must be ${expectedNativePluginId}.`);
      }
    }
  }

  if (target.forceExclusiveCleanup && target.ownedComponents.some((component) =>
    component.kind !== 'skill-directory' && component.kind !== 'owned-text-file')) {
    throw new Error('Force cleanup only supports exclusive skill directories and owned text files.');
  }
  nativeCount = desiredComponents.filter((component) => component.kind === 'native-plugin').length;

  if (target.requiresNative ? nativeCount !== 1 : nativeCount !== 0) {
    throw new Error(
      target.requiresNative
        ? 'A native desired target must have exactly one matching native component.'
        : 'A non-native desired target must not have a native component.',
    );
  }
  if (target.artifacts.some((artifact) => artifact.platform !== platform)) {
    throw new Error('Artifact platform does not match the desired target.');
  }
  const owned = new Set(target.ownedComponents);
  if ((target.desiredOwnedComponents ?? target.ownedComponents).some((component) => !owned.has(component))) {
    throw new Error('Desired owned components must be a subset of all owned components.');
  }
  const desired = new Set(target.desiredOwnedComponents ?? target.ownedComponents);
  if ((target.optionalOwnedComponents ?? []).some((component) => !owned.has(component))) {
    throw new Error('Optional owned components must be a subset of all owned components.');
  }
  if ((target.optionalOwnedComponents ?? []).some((component) => desired.has(component))) {
    throw new Error('Optional owned components must not also be required desired components.');
  }
}

function collisionMessage(inspection: OwnershipInspection): string | null {
  if (inspection.errors.length > 0) {
    return inspection.errors.map((error) => `${error.label}: ${error.message}`).join('; ');
  }
  const collision = inspection.components.find((component) => (
    component.state === 'partial' || component.state === 'foreign' || component.state === 'error'
  ));
  if (collision) {
    return collision.diagnostic ?? 'Owned component preflight failed.';
  }
  return null;
}

function ownedComponentLabel(component: OwnedComponent): string {
  if ('path' in component) return component.path;
  if (component.kind === 'native-plugin') return component.pluginId;
  return component.label;
}

function isUninstallLiveOwnershipComponent(component: OwnedComponent): boolean {
  return component.kind !== 'shared-config'
    || !component.identity.artifactKey.startsWith('marketplace-');
}

function recordInspectionResiduals(
  accumulator: ResultAccumulator,
  inspection: OwnershipInspection,
): void {
  pushUnique(
    accumulator.residual,
    inspection.components
      .filter((component) => (
        component.state === 'partial' || component.state === 'foreign' || component.state === 'error'
      ))
      .map((component) => ownedComponentLabel(component.component)),
  );
}

function postcheckMessage(
  accumulator: ResultAccumulator,
  inspection: OwnershipInspection,
): string | null {
  if (inspection.components.length === 0) return null;
  const invalid = inspection.components.filter((component) => component.state !== 'present');
  if (invalid.length === 0) return null;
  pushUnique(
    accumulator.residual,
    invalid.map((component) => ownedComponentLabel(component.component)),
  );
  if (inspection.errors.length > 0) {
    accumulator.failures.push(...inspection.errors.map((error) => ({
      phase: 'postcheck.inspect' as const,
      label: error.label,
      message: error.message,
    })));
    return inspection.errors.map((error) => `${error.label}: ${error.message}`).join('; ');
  }
  if (invalid.some((component) =>
    component.state === 'partial'
    && component.component.kind === 'native-plugin'
    && component.component.identity.platform === 'codex')) {
    return 'codexActivationPostcheckFailed: Codex scope activation was not observed as enabled.';
  }
  const diagnostics = invalid
    .map((component) => component.diagnostic)
    .filter((diagnostic): diagnostic is string => diagnostic !== undefined);
  if (diagnostics.length > 0) return diagnostics.join('; ');
  return `Post-install ownership inspection failed for ${invalid.length} component(s).`;
}

async function cleanupOwned(
  target: DesiredTarget,
  driver: RebuildTargetDriver,
  components: readonly OwnedComponent[] = target.ownedComponents,
  hooks: {
    beforeMutation?: (component: OwnedComponent) => Promise<void>;
    afterQuarantine?: (component: OwnedComponent, quarantinePath: string) => Promise<void>;
  } = {},
): Promise<CleanupResult> {
  return cleanupOwnedComponents({
    components,
    executor: driver.ownership,
    nativeProbe: driver.probeNative,
    nativeRemove: driver.removeNative,
    forceExclusive: target.forceExclusiveCleanup,
    ...hooks,
    beforeMutation: async (component) => {
      await hooks.beforeMutation?.(component);
      await driver.beforeCleanupMutation?.(component);
    },
  });
}

async function cleanupTarget(
  target: DesiredTarget,
  driver: RebuildTargetDriver,
  accumulator: ResultAccumulator,
  ownedAction: 'cleanup.owned' | 'recovery.cleanup',
  events: RebuildActionEvents,
  components: readonly OwnedComponent[] = target.ownedComponents,
  hooks: {
    beforeMutation?: (component: OwnedComponent) => Promise<void>;
    afterQuarantine?: (component: OwnedComponent, quarantinePath: string) => Promise<void>;
  } = {},
): Promise<{ phase: RebuildFailure['phase']; message: string } | null> {
  accumulator.cleanupAttempted = true;
  try {
    const cleanup = await action(
      accumulator,
      ownedAction,
      () => cleanupOwned(target, driver, components, hooks),
      events,
      (value) => value.failures[0]?.message
        ?? (value.residual.length > 0
          ? `Ownership cleanup left residual components: ${value.residual.join(', ')}`
          : value.quarantined.length > 0
            ? `Ownership cleanup left quarantined components: ${value.quarantined.join(', ')}`
            : undefined),
    );
    mergeCleanup(accumulator, cleanup, ownedAction);
    if (
      cleanup.failures.length > 0
      || cleanup.residual.length > 0
      || cleanup.quarantined.length > 0
    ) {
      return {
        phase: ownedAction,
        message: cleanup.failures[0]?.message
          ?? (cleanup.residual.length > 0
            ? `Ownership cleanup left residual components: ${cleanup.residual.join(', ')}`
            : `Ownership cleanup left quarantined components: ${cleanup.quarantined.join(', ')}`),
      };
    }
  } catch (error) {
    const message = errorMessage(error);
    accumulator.failures.push({ phase: ownedAction, message });
    return { phase: ownedAction, message };
  }

  return null;
}

export async function executeRebuildComponentCleanup(options: {
  command: RebuildCommand;
  target: DesiredTarget;
  driver: RebuildTargetDriver;
  components: readonly OwnedComponent[];
  actions?: readonly RebuildAction[];
  onActionEvent?: (event: RebuildActionEvent) => void | Promise<void>;
  now?: () => number;
  beforeMutation?: (component: OwnedComponent) => Promise<void>;
  afterQuarantine?: (component: OwnedComponent, quarantinePath: string) => Promise<void>;
}): Promise<RebuildResult> {
  const accumulator = createAccumulator();
  accumulator.actions.push(...(options.actions ?? []));
  const cleanupError = await cleanupTarget(
    options.target,
    options.driver,
    accumulator,
    'cleanup.owned',
    {
      command: options.command,
      target: options.target.identity,
      emit: options.onActionEvent,
      now: options.now ?? Date.now,
    },
    options.components,
    {
      ...(options.beforeMutation ? { beforeMutation: options.beforeMutation } : {}),
      ...(options.afterQuarantine ? { afterQuarantine: options.afterQuarantine } : {}),
    },
  );
  return cleanupError
    ? failed(
        options.command,
        options.target,
        accumulator,
        cleanupError.phase,
        cleanupError.message,
      )
    : succeeded(options.command, options.target, accumulator);
}

async function materializeTarget(options: {
  command: 'install' | 'reinstall';
  target: DesiredTarget;
  driver: RebuildTargetDriver;
  accumulator: ResultAccumulator;
  events: RebuildActionEvents;
  inspection?: OwnershipInspection;
  preApplyCompleted?: boolean;
  skipStaleCleanup?: boolean;
}): Promise<RebuildResult> {
  const { command, target, driver, accumulator, events } = options;
  let inspection = options.inspection;
  if (!inspection) {
    try {
      inspection = await action(
        accumulator,
        'preflight.inspect',
        async () => {
          await driver.preflightMaterialize?.(target);
          return inspectOwnedComponents({
            components: target.ownedComponents,
            executor: driver.ownership,
            nativeProbe: driver.probeNative,
          });
        },
        events,
        collisionMessage,
      );
    } catch (error) {
      return failed(command, target, accumulator, 'preflight.inspect', errorMessage(error), readSafeOperationError(error));
    }
  }
  const collision = collisionMessage(inspection);
  if (collision) {
    recordInspectionResiduals(accumulator, inspection);
    return failed(command, target, accumulator, 'preflight.inspect', collision);
  }

  if (!options.preApplyCompleted && target.preApplySource.manifest.scripts?.preApply) {
    try {
      await action(accumulator, 'preApply', () => driver.runPreApply({
        target,
        plugin: target.preApplySource,
      }), events);
    } catch (error) {
      return failed(command, target, accumulator, 'preApply', errorMessage(error), readSafeOperationError(error));
    }
  }

  const desiredComponents = new Set(target.desiredOwnedComponents ?? target.ownedComponents);
  const optionalComponents = new Set(target.optionalOwnedComponents ?? []);
  const staleComponents = target.ownedComponents.filter((component) =>
    !desiredComponents.has(component) && !optionalComponents.has(component));
  const staleInspection = inspection.components.filter((entry) => staleComponents.includes(entry.component));
  if (!options.skipStaleCleanup
    && staleInspection.some((component) => component.state === 'present')) {
    accumulator.cleanupAttempted = true;
    let stale: CleanupResult;
    try {
      stale = await action(
        accumulator,
        'stale.cleanup',
        () => cleanupOwned(target, driver, staleComponents),
        events,
        (value) => value.failures[0]?.message
          ?? (value.residual.length > 0
            ? `Stale cleanup left residual components: ${value.residual.join(', ')}`
            : undefined),
      );
    } catch (error) {
      return failed(command, target, accumulator, 'stale.cleanup', errorMessage(error), readSafeOperationError(error));
    }
    mergeCleanup(accumulator, stale, 'stale.cleanup');
    if (stale.failures.length > 0 || stale.residual.length > 0) {
      const message = stale.failures[0]?.message
        ?? `Stale cleanup left residual components: ${stale.residual.join(', ')}`;
      return failed(command, target, accumulator, 'stale.cleanup', message);
    }
  }

  let failurePhase: RebuildActionName = 'native.write';
  try {
    if (target.writeNativeRequired ?? target.requiresNative) {
      failurePhase = 'native.write';
      await action(accumulator, failurePhase, () => driver.writeNative(target), events);
    }
    failurePhase = 'artifacts.write';
    await action(
      accumulator,
      failurePhase,
      async () => {
        const writtenArtifacts = await driver.writeArtifacts(target);
        bindWrittenArtifacts(target, writtenArtifacts);
      },
      events,
    );
    const postcheck = () => action(accumulator, 'postcheck.inspect', async () => {
      const optional = new Set(target.optionalOwnedComponents ?? []);
      const postcheck = await inspectOwnedComponents({
        components: (target.desiredOwnedComponents ?? target.ownedComponents)
          .filter((component) => !optional.has(component)),
        nativeProbe: driver.probeNativeHealth ?? driver.probeNative,
        executor: driver.ownership,
        verifyHealth: true,
      });
      const postcheckFailure = postcheckMessage(accumulator, postcheck);
      if (postcheckFailure) throw new Error(postcheckFailure);
    }, events);
    failurePhase = 'postcheck.inspect';
    if (driver.deferPostcheck?.(target, postcheck) !== true) {
      await postcheck();
    }
    return succeeded(command, target, accumulator);
  } catch (error) {
    const primary = errorMessage(error);
    if ((error as { nativeMarketplaceGroupFailure?: unknown }).nativeMarketplaceGroupFailure === true) {
      return failed(command, target, accumulator, failurePhase, primary, readSafeOperationError(error));
    }
    if (target.identity.platform === 'codex') {
      const recoveryComponents = target.ownedComponents.filter((component) =>
        component.kind === 'skill-directory' || component.kind === 'owned-text-file');
      await cleanupTarget(
        target,
        driver,
        accumulator,
        'recovery.cleanup',
        events,
        driver.selectRecoveryCleanupComponents?.(target, recoveryComponents)
          ?? recoveryComponents,
      );
    } else {
      await cleanupTarget(target, driver, accumulator, 'recovery.cleanup', events);
    }
    return failed(command, target, accumulator, failurePhase, primary, readSafeOperationError(error));
  }
}

async function executeCleanup(options: {
  command: 'cleanup' | 'reinstall';
  target: DesiredTarget;
  driver: RebuildTargetDriver;
  accumulator: ResultAccumulator;
  events: RebuildActionEvents;
}): Promise<RebuildResult> {
  const cleanupError = await cleanupTarget(
    options.target,
    options.driver,
    options.accumulator,
    'cleanup.owned',
    options.events,
  );
  if (cleanupError) {
    return failed(
      options.command,
      options.target,
      options.accumulator,
      cleanupError.phase,
      cleanupError.message,
    );
  }
  if (options.command === 'cleanup' && options.driver.finalizeCleanup) {
    try {
      await options.driver.finalizeCleanup(options.target);
    } catch (error) {
      return failed(
        options.command,
        options.target,
        options.accumulator,
        'cleanup.owned',
        errorMessage(error),
      );
    }
  }
  return succeeded(options.command, options.target, options.accumulator);
}

async function executeUninstall(options: {
  target: DesiredTarget;
  driver: RebuildTargetDriver;
  accumulator: ResultAccumulator;
  events: RebuildActionEvents;
}): Promise<RebuildResult> {
  const { target, driver, accumulator, events } = options;
  let inspection: OwnershipInspection;
  try {
    inspection = await action(
      accumulator,
      'preflight.inspect',
      () => inspectOwnedComponents({
        components: target.ownedComponents,
        executor: driver.ownership,
        nativeProbe: driver.probeNative,
      }),
      events,
      collisionMessage,
    );
  } catch (error) {
    return failed('uninstall', target, accumulator, 'preflight.inspect', errorMessage(error));
  }
  const preflightCollision = collisionMessage(inspection);
  if (preflightCollision) {
    recordInspectionResiduals(accumulator, inspection);
    return failed('uninstall', target, accumulator, 'preflight.inspect', preflightCollision);
  }
  const live = inspection.components.filter((component) =>
    component.state !== 'absent'
    && isUninstallLiveOwnershipComponent(component.component));
  if (live.length > 0) {
    const cleanupError = await cleanupTarget(target, driver, accumulator, 'cleanup.owned', events);
    if (cleanupError) {
      return failed('uninstall', target, accumulator, cleanupError.phase, cleanupError.message);
    }
  }
  if (driver.finalizeCleanup) {
    try {
      await driver.finalizeCleanup(target);
    } catch (error) {
      return failed('uninstall', target, accumulator, 'cleanup.owned', errorMessage(error));
    }
  }
  return succeeded('uninstall', target, accumulator);
}

export function hasPlannedPreApply(target: DesiredTarget): boolean {
  return !!target.preApplySource.manifest.scripts?.preApply
    && (!target.platformDeployment || !target.operationActions || target.operationActions.some((action) => action.kind === 'runPreApply'));
}

function canVerifyPlatformAtExecution(command: RebuildCommand, target: DesiredTarget): boolean {
  return (command === 'install' || command === 'sync' || command === 'reinstall' && target.identity.platform === 'codex')
    && !hasPlannedPreApply(target)
    && target.platformDeployment?.canVerifyAtExecution() === true;
}

export async function executeRebuildOperation(options: {
  command: RebuildCommand;
  target: DesiredTarget;
  driver: RebuildTargetDriver;
  preparation?: PreparedRebuildOperation;
  codexActivationMigration?: CodexActivationMigration;
  onActionEvent?: (event: RebuildActionEvent) => void | Promise<void>;
  now?: () => number;
}): Promise<RebuildResult> {
  const accumulator = createAccumulator();
  const events: RebuildActionEvents = {
    command: options.command,
    target: options.target.identity,
    emit: options.onActionEvent,
    now: options.now ?? Date.now,
  };
  if (options.target.platformDeployment) {
    try {
      if (options.preparation && (options.preparation.command !== options.command || options.preparation.target !== options.target)) {
        throw new Error('Prepared rebuild operation does not match the requested target.');
      }
      accumulator.actions.push(...options.preparation?.actions ?? []);
      const verifyAtExecution = canVerifyPlatformAtExecution(options.command, options.target);
      if (!verifyAtExecution) await options.target.platformDeployment.verify();
      if (!options.preparation && options.command !== 'cleanup' && options.command !== 'uninstall'
        && hasPlannedPreApply(options.target)) {
        await action(accumulator, 'preApply', () => options.driver.runPreApply({ target: options.target, plugin: options.target.preApplySource }), events);
        await options.target.platformDeployment.verify();
      }
      const managedCommandsApplied = !verifyAtExecution && options.driver.applyManagedCommands !== undefined;
      if (managedCommandsApplied) await options.driver.applyManagedCommands!(options.target);
      const codexActivationMigration = options.codexActivationMigration;
      const receipts = await options.target.platformDeployment.execute({
        ...(verifyAtExecution ? { verifyBeforeExecution: true } : managedCommandsApplied ? { managedCommandsApplied: true } : {}),
        codexActivationMigration,
      });
      for (const cleanup of options.target.platformDeployment.cleanupResults) {
        accumulator.cleanupAttempted = true;
        mergeCleanup(accumulator, cleanup, 'cleanup.owned');
        accumulator.actions.push({ name: 'cleanup.owned', status: cleanup.failures.length || cleanup.residual.length || cleanup.quarantined.length
          ? 'failed' : 'succeeded' });
      }
      const failure = receipts.flatMap((receipt) => receipt.effects).find((effect) => ['failed', 'unknown', 'blocked', 'skipped'].includes(effect.status));
      const gaps = receipts.flatMap((receipt) => receipt.unmet).filter((gap) => !isDeliveryCapabilityGap(gap));
      const diagnostics = receipts.flatMap((receipt) => receipt.diagnostics).filter((item) => item.severity === 'error');
      const failureDiagnostics = failure?.diagnostics.length ? failure.diagnostics
        : gaps.some((gap) => gap.reasonCode !== 'packageUpdateBlockedByUnmet') ? [] : diagnostics;
      let result = failure || gaps.length || diagnostics.length
        ? failed(options.command, options.target, accumulator, 'native.write',
          failureDiagnostics.map((item) => `${item.code}: ${item.message}`).join('; ') || 'platformComponentsUnmet')
        : succeeded(options.command, options.target, accumulator);
      if (result.status === 'succeeded' && options.command !== 'cleanup' && options.command !== 'uninstall') {
        const deployment = options.target.platformDeployment;
        if (options.driver.deferPostcheck?.(options.target, () => deployment.postcheck(receipts, {
          codexActivationMigration,
          ...(deployment.hasCurrentNoWriteSettlement?.() ? {} : { refresh: true }),
        })) !== true) {
          try { await deployment.postcheck(receipts, { codexActivationMigration }); }
          catch (error) { result = failed(options.command, options.target, accumulator, 'postcheck.inspect', errorMessage(error), rebuildFailureDiagnostic(error)); }
        }
      } else if (result.status !== 'succeeded' && options.command !== 'cleanup' && options.command !== 'uninstall') {
        // A hard gap can coexist with a freshly published package of independent Skills.
        const published = receipts.filter((receipt) => receipt.after.package === 'present'
          && receipt.effects.every((effect) => effect.status === 'applied' || effect.status === 'unchanged')
          && !receipt.diagnostics.some((issue) => issue.severity === 'error'));
        if (published.length) {
          try { await options.target.platformDeployment.postcheck(published, { deliveredSkillsOnly: true }); }
          catch { /* Keep the original failure when delivery cannot be confirmed. */ }
        }
      }
      if (options.command === 'cleanup' || options.command === 'uninstall') await options.driver.finalizeCleanup?.(options.target);
      result.deploymentReceipts = receipts;
      return result;
    } catch (error) { return failed(options.command, options.target, accumulator, 'preflight', errorMessage(error), rebuildFailureDiagnostic(error)); }
  }
  if (options.preparation) {
    if (options.preparation.command !== options.command
      || options.preparation.target !== options.target) {
      return failed(
        options.command,
        options.target,
        accumulator,
        'preflight',
        'Prepared rebuild operation does not match the requested target.',
      );
    }
    accumulator.actions.push(...options.preparation.actions);
    try {
      await options.driver.preflightMutation?.(options.target);
    } catch (error) {
      return failed(
        options.command,
        options.target,
        accumulator,
        'preflight',
        errorMessage(error),
      );
    }
    try {
      return await executeRebuildOperationCore(
        options,
        accumulator,
        events,
        options.preparation,
      );
    } catch (error) {
      return failed(options.command, options.target, accumulator, 'preflight', errorMessage(error));
    }
  }
  try {
    validateDesiredTarget(options.target);
  } catch (error) {
    return failed(
      options.command,
      options.target,
      accumulator,
      'preflight',
      errorMessage(error),
    );
  }

  try {
    await options.driver.preflightMutation?.(options.target);
  } catch (error) {
    return failed(
      options.command,
      options.target,
      accumulator,
      'preflight',
      errorMessage(error),
    );
  }

  try {
    return await executeRebuildOperationCore(options, accumulator, events);
  } catch (error) {
    return failed(options.command, options.target, accumulator, 'preflight', errorMessage(error));
  }
}

async function executeRebuildOperationCore(
  options: {
    command: RebuildCommand;
    target: DesiredTarget;
    driver: RebuildTargetDriver;
    onActionEvent?: (event: RebuildActionEvent) => void | Promise<void>;
    now?: () => number;
  },
  accumulator: ResultAccumulator,
  events: RebuildActionEvents,
  preparation?: PreparedRebuildOperation,
): Promise<RebuildResult> {

  if (options.command === 'install') {
    return materializeTarget({
      command: options.command,
      target: options.target,
      driver: options.driver,
      accumulator,
      events,
      ...(preparation ? {
        inspection: preparation.inspection,
        preApplyCompleted: true,
      } : {}),
    });
  }
  if (options.command === 'cleanup') {
    return executeCleanup({
      command: 'cleanup',
      target: options.target,
      driver: options.driver,
      accumulator,
      events,
    });
  }
  if (options.command === 'uninstall') {
    return executeUninstall({
      target: options.target,
      driver: options.driver,
      accumulator,
      events,
    });
  }

  let inspection = preparation?.inspection;
  if (!inspection) {
    try {
      inspection = await action(
        accumulator,
        'preflight.inspect',
        async () => {
          await options.driver.preflightMaterialize?.(options.target);
          return inspectOwnedComponents({
            components: options.target.ownedComponents,
            executor: options.driver.ownership,
            nativeProbe: options.driver.probeNative,
          });
        },
        events,
        collisionMessage,
      );
    } catch (error) {
      return failed(
        'reinstall',
        options.target,
        accumulator,
        'preflight.inspect',
        errorMessage(error),
      );
    }
    const collision = collisionMessage(inspection);
    if (collision) {
      recordInspectionResiduals(accumulator, inspection);
      return failed('reinstall', options.target, accumulator, 'preflight.inspect', collision);
    }

    if (options.target.preApplySource.manifest.scripts?.preApply) {
      try {
        await action(accumulator, 'preApply', () => options.driver.runPreApply({
          target: options.target,
          plugin: options.target.preApplySource,
        }), events);
      } catch (error) {
        return failed(
          'reinstall',
          options.target,
          accumulator,
          'preApply',
          errorMessage(error),
          readSafeOperationError(error),
        );
      }
    }
  }

  const cleanupResult = await executeCleanup({
    command: 'reinstall',
    target: options.target,
    driver: options.driver,
    accumulator,
    events,
  });
  if (cleanupResult.status === 'failed') return cleanupResult;
  return materializeTarget({
    command: 'reinstall',
    target: options.target,
    driver: options.driver,
    accumulator,
    events,
    inspection,
    preApplyCompleted: true,
    skipStaleCleanup: true,
  });
}

export async function prepareRebuildOperation(options: {
  command: 'install' | 'sync' | 'reinstall';
  target: DesiredTarget;
  driver: RebuildTargetDriver;
  skipPreApply?: boolean;
  onActionEvent?: (event: RebuildActionEvent) => void | Promise<void>;
  now?: () => number;
}): Promise<PrepareRebuildOperationResult> {
  const accumulator = createAccumulator();
  const events: RebuildActionEvents = {
    command: options.command,
    target: options.target.identity,
    emit: options.onActionEvent,
    now: options.now ?? Date.now,
  };
  try {
    if (options.target.platformDeployment) {
      if (!canVerifyPlatformAtExecution(options.command, options.target)) await options.target.platformDeployment.verify();
    } else validateDesiredTarget(options.target);
  } catch (error) {
    return {
      status: 'failed',
      result: failed(
        options.command,
        options.target,
        accumulator,
        'preflight',
        errorMessage(error),
        rebuildFailureDiagnostic(error),
      ),
    };
  }

  let inspection: OwnershipInspection;
  try {
    inspection = await action(
      accumulator,
      'preflight.inspect',
      async () => {
        await options.driver.preflightMaterialize?.(options.target);
        return inspectOwnedComponents({
          components: options.target.ownedComponents,
          executor: options.driver.ownership,
          nativeProbe: options.driver.probeNative,
        });
      },
      events,
      collisionMessage,
    );
  } catch (error) {
    return {
      status: 'failed',
      result: failed(
        options.command,
        options.target,
        accumulator,
        'preflight.inspect',
        errorMessage(error),
      ),
    };
  }
  const collision = collisionMessage(inspection);
  if (collision) {
    recordInspectionResiduals(accumulator, inspection);
    return {
      status: 'failed',
      result: failed(
        options.command,
        options.target,
        accumulator,
        'preflight.inspect',
        collision,
      ),
    };
  }

  if (!options.skipPreApply && hasPlannedPreApply(options.target)) {
    try {
      await action(accumulator, 'preApply', () => options.driver.runPreApply({
        target: options.target,
        plugin: options.target.preApplySource,
      }), events);
    } catch (error) {
      return {
        status: 'failed',
        result: failed(
          options.command,
          options.target,
          accumulator,
          'preApply',
          errorMessage(error),
          readSafeOperationError(error),
        ),
      };
    }
  }

  return {
    status: 'ready',
    preparation: {
      command: options.command,
      target: options.target,
      inspection,
      actions: accumulator.actions,
    },
  };
}

export async function executeRebuildTargets(options: {
  command: RebuildCommand;
  targets: readonly DesiredTarget[];
  driver: RebuildTargetDriver;
  onActionEvent?: (event: RebuildActionEvent) => void | Promise<void>;
  now?: () => number;
}): Promise<RebuildResult[]> {
  const results: RebuildResult[] = [];
  for (const target of options.targets) {
    results.push(await executeRebuildOperation({
      command: options.command,
      target,
      driver: options.driver,
      ...(options.onActionEvent ? { onActionEvent: options.onActionEvent } : {}),
      ...(options.now ? { now: options.now } : {}),
    }));
  }
  const postcheckFailures = await options.driver.completePostchecks?.() ?? [];
  for (const failure of postcheckFailures) {
    const index = results.findIndex((result) => result.target === failure.target.identity);
    if (index === -1 || results[index]!.status === 'failed') continue;
    const result = results[index]!;
    const message = errorMessage(failure.error);
    result.failures.unshift({ phase: 'postcheck.inspect', message });
    results[index] = {
      ...result,
      status: 'failed',
      error: { phase: 'postcheck.inspect', message },
    };
  }
  return results;
}
