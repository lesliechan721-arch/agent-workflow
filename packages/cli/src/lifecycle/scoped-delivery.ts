import crypto from 'node:crypto';
import fs from 'fs-extra';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { genericLifecycleCommandRecord } from '../commands/lifecycle-command-package.js';
import { describeNativeToolClosure } from '../utils/native-tool-review.js';
import path from 'node:path';
import { providerKey } from './bound-graph.js';
import { deriveReceiptRecoveryFrontier, formatRecoveryFrontier } from './recovery-advisor.js';
import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import {
  CatalogSourceInventoryIncompleteError,
  inventoryCatalogSourceReferences,
} from '../utils/catalog-source-references.js';
import { hostConfigDiagnostic, inventoryBlocksPlatform, inventoryRecoveryDiagnostic } from '../utils/inventory-recovery-diagnostic.js';
import type { CommandProducerResult, PlatformName, PlatformSelection, ReceiptTargetIdentity, Scope } from '../types.js';
import { commandPackageProviderSatisfied } from '../commands/lifecycle-command-package.js';
import { refreshSealedNativePreview, runRebuildCommand } from '../commands/rebuild-command.js';
import { createOperationPlan } from '../commands/operation-plan.js';
import type {
  RebuildCommandResult,
  RebuildCommandRuntime,
} from '../commands/rebuild-command.js';
import { buildRebuildReceiptJson } from '../output/command-receipt.js';
import { reportCliPhase } from '../output/model.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import { LockedPreparedExecution } from './locked-preparation.js';
import {
  bindNativeCliRunnerSignal,
  getDefaultNativeCliRunner,
  prepareNativeCliExecution,
} from '../utils/native-cli.js';
import { portableRecoveryLayout } from '../portable/recovery-layout.js';
import type { PortableAgent } from '../portable/recovery-layout.js';
import {
  canonicalizePathThroughExistingAncestor,
} from '../utils/state-paths.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import {
  CatalogPreparationReadScope,
  catalogContextRetains,
  catalogOperationBindingsMatch,
  recheckCatalogClosureForCommit,
  selectCatalogOperationContext,
} from '../utils/catalog-operation-context.js';
import type { CatalogOperationContext } from '../utils/catalog-operation-context.js';
import { CatalogGenerationError } from '../utils/catalog-generation-error.js';
import { probeCatalogSourceGeneration } from '../utils/catalog-generation-service.js';
import { readCatalogGenerationState } from '../utils/catalog-generation-state.js';
import { readCatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { calculateCatalogSourceImpactDigest, inspectCatalogSourceImpact } from '../utils/catalog-source-impact.js';
import {
  preparePortableRecovery,
  portablePreparationDiagnostic,
  portableReviewMatches,
  preparePortableCleanup,
  inspectPortableRecovery,
  inspectPortableResidue,
  executePortableRecovery,
  PortableInterruptedError,
} from '../portable/recovery.js';
import type {
  CheckedPortableProgress,
  PortablePreparation,
  PortableExecutionTarget,
  PortableResidue,
  PortableTarget,
} from '../portable/recovery.js';
import { addRequirements } from '../commands/intent-command.js';
import { readDemand, demandNativeProjection, resolveDelivery } from '../recovery/demand.js';
import type { DemandSnapshot } from '../recovery/demand.js';
import { selectAgents, writePreferences, observePreferences } from '../intent/deployment-preferences.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import { calculateIntentDigest } from '../intent/intent-codec.js';
import { observeIntent } from '../intent/intent-store.js';
import { assertNeutralAncestorChain, createScopeContext } from '../intent/scope-context.js';
import {
  retainedOutputDiagnostic,
  scopeNativeComponentGaps,
  uniqueRecoveryComponentGaps,
} from '../recovery/receipt.js';
import { getAgentPluginAdapter } from '../platforms/registry.js';
import {
  inspectHostPermissionDelivery,
  permissionComponent,
  permissionOwnerContentDigest,
} from '../platforms/permission-ownership.js';
import {
  inspectPlatformSupplementState,
  verifySupplementDirectoryClean,
} from '../platforms/supplement-state.js';
import { ownedSupplementFile } from '../platforms/supplement-layout.js';
import { readClaudeSettings } from '../adapters/helpers.js';
import type { ClaudePermissions } from '../generators/permissions.js';
import type { DeploymentBinding } from '../platforms/contracts.js';
import { INVOCATION_POLICY_NOT_APPLIED } from '../output/component-delivery.js';
import { resolvePlatformConfigRoot } from '../platforms/discovery.js';
import { withNativeObservationBatch, type NativeObservationBatch } from '../platforms/inspection-query.js';
import { getDeploymentLayout } from '../platforms/layout.js';
import { identityDigest } from '../platforms/identity.js';
import { deploymentPackageComponent, requiredDeploymentActivation } from '../platforms/inspection.js';
import { parseOwnedTextHeader, readSkillOwnerMarker } from '../utils/ownership.js';
import { readPlatformPackageContentDigest } from '../utils/platform-empty-state.js';
import type { RecoveryDiagnostic, RecoveryReceipt, RecoveryTarget } from '../recovery/receipt.js';
import { createEmptyNativeDemandView } from '../utils/native-demand.js';
import {
  RebuildInterruptedError,
  RecoveryInterruptedError,
  recoveryInterruptionCode,
} from '../recovery/interruption.js';
import { mapInstallReads } from '../recovery/install-concurrency.js';
import { operationPlanNativeToolChanges } from '../commands/operation-plan.js';
import type {
  RecoveryCommand,
  RecoveryPreparationReads,
  NativePreparationPhases,
  RecoveryOptions,
  NativeTarget,
  NativeGroup,
  Footprint,
  RecoverySourceRefresh,
  RecoveryPlan,
} from './operation-types.js';

export async function verifyClaudePermissionDelivery(
  settingsPath: string,
  ownerKey: string,
  desired: ClaudePermissions,
): Promise<boolean> {
  try {
    const settings = await readClaudeSettings(settingsPath);
    const recorded = settings.awGenerated?.permissions?.[ownerKey];
    if (!recorded || JSON.stringify(recorded) !== JSON.stringify(desired)) return false;
    const allow = new Set(settings.permissions?.allow ?? []);
    const ask = new Set(settings.permissions?.ask ?? []);
    const deny = new Set(settings.permissions?.deny ?? []);
    const excluded = new Set(settings.sandbox?.excludedCommands ?? []);
    if (desired.allow.some((rule) => !allow.has(rule))) return false;
    if (desired.ask.some((rule) => !ask.has(rule))) return false;
    if (desired.deny.some((rule) => !deny.has(rule))) return false;
    if ((desired.excludedCommands ?? []).some((rule) => !excluded.has(rule))) return false;
    return true;
  } catch {
    return false;
  }
}

export async function verifyClaudePermissionAbsent(
  settingsPath: string,
  ownerKey: string,
): Promise<boolean> {
  try {
    const settings = await readClaudeSettings(settingsPath);
    return settings.awGenerated?.permissions?.[ownerKey] === undefined;
  } catch {
    return false;
  }
}

export async function verifyCodexPermissionDelivery(
  binding: DeploymentBinding,
  rulesDir: string,
  policyKey: string,
  files: ReadonlyArray<{ readonly path: string; readonly contentDigest: string }>,
): Promise<boolean> {
  try {
    const expectedPaths = new Set<string>();
    for (const file of files) {
      const resolved = path.resolve(file.path);
      expectedPaths.add(resolved);
      const stat = await fs.lstat(resolved);
      if (!stat.isFile() || stat.isSymbolicLink()) return false;
      const component = ownedSupplementFile(binding, policyKey, file.path);
      const parsed = parseOwnedTextHeader(await fs.readFile(resolved, 'utf8'), component.identity);
      if (!parsed) return false;
      const actualDigest = `sha256:${crypto.createHash('sha256').update(parsed.content).digest('hex')}`;
      if (actualDigest !== file.contentDigest) return false;
    }
    let entries;
    try {
      entries = await readDirectoryEntries(rulesDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' && expectedPaths.size === 0) return true;
      return false;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const location = path.resolve(rulesDir, entry.name);
      if (expectedPaths.has(location)) continue;
      const parsed = parseOwnedTextHeader(await fs.readFile(location, 'utf8'));
      const identity = parsed?.identity;
      if (identity
        && identity.sourceId === binding.plugin.sourceId
        && identity.pluginId === binding.plugin.pluginId
        && identity.sourceIdentity === binding.plugin.sourceIdentity
        && identity.physicalKey === policyKey
        && identity.platform === 'codex'
        && identity.scope === binding.scope.kind) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isPortableAgent(agent: AgentId): agent is PortableAgent {
  return agent === 'generic';
}

export function diagnostic(code: string): RecoveryDiagnostic {
  const messages: Record<string, string> = {
    nativeToolAuthorizationRequired: '原生工具声明有变化，请使用 --yes 或确认当前 Review 后执行。',
    localTargetsRequired: '已有需求，请先设置本机 Agent。',
    deliveryUnsupported: '此插件没有适用于所选 Agent 的交付。',
    operationReviewStale: '确认依据已改变，请重新检查并确认。',
    syncPluginNotDesired: '所选插件尚未声明，请先运行 aw plugin install --only requirements。',
    syncSelectionRequired: '请指定插件或使用 --all。',
    invalidExactTargets: '精确重试目标不属于当前请求，请重新检查并选择。',
    sourceRefreshFailed: '来源刷新失败，此来源的插件未恢复。',
    sourceRefreshConfirmationRequired: '来源更新必须先单独确认，再重新准备插件恢复。',
    artifactCollision: '多个交付占用相同输出位置，请先处理冲突。',
    deliverySwitchCleanupRequired: '此目标仍有旧 Native 输出；请先清理旧交付，再恢复 Portable。',
    deliverySwitchObservationFailed: '无法确认此目标是否仍有旧 Native 输出；请先恢复 Native 观察能力或人工核验。',
    deliverySwitchPortableCleanupRequired: '此目标仍有旧 Portable 输出；请先核验并移开旧交付，再恢复 Native。',
    deliverySwitchPortableObservationFailed: '无法确认此目标是否仍有旧 Portable 输出；请先核验 Portable 现场。',
    'backend-action-unsupported': '此后端尚不支持安全移除，请检查精确的 Portable 输出。',
  };
  return { code, message: messages[code] ?? `操作受阻：${code}。` };
}
export function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9-]*$/u.test(code)) return code;
  const prefix = error instanceof Error ? error.message.split(':')[0] : '';
  return /^[A-Za-z][A-Za-z0-9-]*$/u.test(prefix ?? '') ? prefix! : fallback;
}
function intentEvidence(intent: DemandSnapshot['intent']): string {
  return 'rawDigest' in intent ? `${intent.state}:${intent.rawDigest}` : intent.state;
}
function preferenceEvidence(demand: DemandSnapshot): string {
  return 'rawDigest' in demand.preferences
    ? `${demand.preferences.state}:${demand.preferences.rawDigest}` : demand.preferences.state;
}
function agentForPlatform(platform: PlatformName): AgentId {
  return platform;
}
function pair(plan: RecoveryPlan, pluginId: string, agent: AgentId): RecoveryTarget | undefined {
  return plan.receipt.targetResults.find((target) => target.pluginId === pluginId && target.agent === agent);
}
function block(target: RecoveryTarget, code: string, detail = diagnostic(code)): void {
  if (!target.blockers.some((entry) => entry.code === code)) target.blockers.push(detail);
}
export function completeReceipt(receipt: RecoveryReceipt): RecoveryReceipt {
  receipt.requestedTargets = receipt.targetResults.map(({ pluginId, agent, scope, delivery }) => ({ pluginId, agent, scope, delivery }));
  receipt.remainingTargets = receipt.targetResults.filter((target) => target.blockers.length > 0
    || !['applied', 'no-op'].includes(target.execution))
    .map(({ pluginId, agent, scope, delivery }) => ({ pluginId, agent, scope, delivery }));
  receipt.ok = receipt.blockers.length === 0 && receipt.remainingTargets.length === 0
    && (receipt.commandResults ?? []).every((result) => result.state === 'completed');
  receipt.errors = [...receipt.blockers];
  receipt.recoveryActions = formatRecoveryFrontier(deriveReceiptRecoveryFrontier(receipt));
  return receipt;
}

function displayPortablePath(plan: RecoveryPlan, physicalPath: string): string {
  if (plan.options.scope === 'user' || !plan.context.projectRoot) return physicalPath;
  const relative = path.relative(plan.context.projectRoot, physicalPath);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    ? `项目根目录/${relative.split(path.sep).join('/')}` : physicalPath;
}

function recordPortableRecoveryLocations(target: RecoveryTarget,
  entries: readonly (PortableTarget | PortableResidue['targets'][number])[]): void {
  if (!entries.length) return;
  const reasons = target.reasons ??= [];
  for (const entry of entries) {
    const pluginId = 'providerPluginId' in entry ? entry.providerPluginId : target.pluginId;
    const issue: RecoveryDiagnostic = { code: 'portableOutputRecovery', message: 'Review the exact Portable output and its ownership.',
      subject: { pluginId, target: entry.agent, scope: target.scope },
      detail: { reasonCode: 'portableOutputRecovery', path: entry.physicalPath } };
    if (!reasons.some((previous) => JSON.stringify(previous) === JSON.stringify(issue))) reasons.push(issue);
  }
}

function selectRoots(demand: DemandSnapshot, selectors: readonly string[], all: boolean): string[] {
  const roots = demand.roots?.map((root) => root.pluginId) ?? [];
  if (all && selectors.length) throw new Error('syncSelectorConflict');
  if (all) return roots;
  if (!selectors.length) return roots;
  // The joint planner has already bound these scoped positions to their original roots.
  const selectable = [...new Set([...roots, ...demand.targetRequirements?.map(item => item.pluginId) ?? []])];
  return [...new Set(selectors.map((selector) => {
    const parsed = parsePluginId(selector);
    const matches = selectable.filter((id) => parsed.sourceId ? id === selector
      : parsePluginId(id).pluginName === parsed.pluginName);
    if (matches.length !== 1) throw new Error('syncPluginNotDesired');
    return matches[0]!;
  }))];
}

function selectedAction(plan: RecoveryPlan, pluginId: string, agent: AgentId): Exclude<RecoveryCommand, 'install'> {
  if (plan.command === 'install') return 'sync';
  return plan.command === 'reinstall' && plan.options.rebuildTargets && !plan.options.rebuildTargets.some((target) =>
    target.pluginId === pluginId && target.agent === agent && target.scope === plan.options.scope) ? 'sync' : plan.command;
}

function nativeGroupTargets(group: Pick<NativeGroup, 'pluginIds' | 'platform' | 'targets'>): NativeTarget[] {
  return group.targets ?? group.pluginIds.flatMap((pluginId) =>
    (group.platform === 'both' ? ['codex', 'claude'] as const : [group.platform])
      .map((platform) => ({ pluginId, platform })));
}

function nativeTargetSelection(targets: readonly NativeTarget[]): {
  pluginIds: string[]; platform: PlatformSelection; targets: NativeTarget[];
} {
  const platforms = new Set(targets.map((target) => target.platform));
  return { pluginIds: [...new Set(targets.map((target) => target.pluginId))],
    platform: platforms.size === 1 ? targets[0]!.platform : 'both', targets: [...targets] };
}

// Rebuild accumulates one marketplace generation per platform across sources and scopes.
async function readNativeGroups<G extends { platform: PlatformSelection; command: RecoveryCommand }, T>(
  groups: readonly G[], read: (group: G) => Promise<T>, signal?: AbortSignal,
): Promise<T[]> {
  const lanes = new Map<string, G[]>();
  for (const group of groups) {
    const key = group.command === 'install' || group.command === 'sync' ? group.platform : 'serial';
    const lane = lanes.get(key) ?? [];
    lane.push(group);
    lanes.set(key, lane);
  }
  const results = new Map<G, T>();
  await mapInstallReads([...lanes.values()], async (lane) => {
    for (const group of lane) {
      signal?.throwIfAborted();
      results.set(group, await read(group));
    }
  }, { signal });
  return groups.map((group) => results.get(group)!);
}

async function nativeOperation(plan: RecoveryPlan, pluginIds: string[], platform: PlatformSelection,
  preview: boolean, runtime: RebuildCommandRuntime = plan.runtime,
  command: RecoveryCommand = plan.command, selectedTargets?: readonly NativeTarget[],
  catalogReadScope?: CatalogPreparationReadScope): Promise<RebuildCommandResult> {
  if (!runtime.awHomeMutationToken) {
    await prepareNativeCliExecution({ env: plan.context.env, runner: runtime.nativeCliRunner });
  }
  const rebuildCommand = command === 'install' ? 'sync' : command;
  const requirements = command === 'cleanup' && (plan.demand.intent.state !== 'valid'
    || plan.demand.preferences.state === 'invalid' || plan.demand.preferences.state === 'unreadable')
    ? createEmptyNativeDemandView() : demandNativeProjection(plan.demand, plan.options.preferences);
  if (plan.options.sharedReferenceView) requirements.sharedReferenceView = plan.options.sharedReferenceView;
  const catalogOperationContext = plan.demand.catalogOperationContext;
  const reviewedCatalog = runtime.catalogOperationContext;
  let expectedGenerationSetDigest = runtime.expectedGenerationSetDigest;
  if (expectedGenerationSetDigest && reviewedCatalog && catalogOperationContext
    && expectedGenerationSetDigest !== catalogOperationContext.generationSetDigest) {
    // Config Review may bind just the edited plugin's source while joint demand includes other sources.
    const reviewedSources = reviewedCatalog.generationSet.sources.map(({ sourceId }) => sourceId);
    if (reviewedSources.every((sourceId) => catalogOperationContext.generationSet.sources.some((source) => source.sourceId === sourceId))
      && selectCatalogOperationContext(catalogOperationContext, reviewedSources).generationSetDigest === expectedGenerationSetDigest) {
      expectedGenerationSetDigest = catalogOperationContext.generationSetDigest;
    }
  }
  const scopedTargets = (selectedTargets ?? nativeGroupTargets({ pluginIds, platform }))
    .map((target) => ({ ...target, scope: plan.options.scope }));
  const result = await runRebuildCommand({
    command: rebuildCommand,
    ...(command === 'reinstall' && plan.options.rebuildTargets ? {
      taskTargets: scopedTargets.map((target) => ({ ...target,
        method: selectedAction(plan, target.pluginId, target.platform) === 'reinstall' ? 'reinstall' : 'sync' })),
    } : {}),
    pluginNames: pluginIds,
    commandOptions: {
      cwd: plan.context.executionCwd, scope: plan.options.scope, platform,
      yes: plan.options.yes,
      scriptTimeoutMs: plan.options.scriptTimeoutMs,
      ...(command === 'cleanup' || command === 'uninstall' ? { force: plan.options.force } : {}),
    },
    runtime: {
      ...runtime,
      referencePlugins: runtime.referencePlugins ?? plan.demand.plugins,
      preserveLegacyNativeSkills: plan.options.existingOnly === true,
      nativeActivationOnlyTargets: plan.options.nativeActivationOnlyTargets,
      nativePlannedRetirements: plan.options.nativePlannedRetirements,
      ordinaryNativeRemoval: command === 'cleanup' ? plan.options.ordinaryNativeRemoval : undefined,
      ...(preview ? { nativeCliRunner: bindNativeCliRunnerSignal(
        runtime.nativeCliRunner ?? getDefaultNativeCliRunner(), runtime.signal) } : {}),
      env: plan.options.env,
      catalogOperationContext, expectedGenerationSetDigest,
      catalogReadScope: catalogReadScope ?? (runtime.nativeObservationBatch?.phase === 'locked-execution'
        ? runtime.catalogReadScope : undefined),
      previewOperationPlan: preview,
      executionInput: {
        context: plan.context,
        requirements,
        boundGraph: plan.options.boundGraph,
        selectedTargets: scopedTargets,
        preserveOtherObservedTargets: true,
      },
    },
  });
  if (preview) runtime.signal?.throwIfAborted();
  return result;
}

function nativeResults(plan: RecoveryPlan, group: NativeGroup,
  result: RebuildCommandResult, executed: boolean): void {
  for (const diagnostic of result.recoveryDiagnostics ?? []) {
    if (!plan.receipt.blockers.some((entry) => JSON.stringify(entry) === JSON.stringify(diagnostic))) plan.receipt.blockers.push(diagnostic);
  }
  if (executed && result.commandResults?.length) {
    plan.receipt.commandResults = [...new Map([
      ...(plan.receipt.commandResults ?? []), ...result.commandResults,
    ].map((entry) => [entry.packageId, entry])).values()];
  }
  const backend = buildRebuildReceiptJson(group.command === 'install' ? 'sync' : group.command, result);
  for (const { pluginId, platform } of nativeGroupTargets(group)) {
    const agent = agentForPlatform(platform);
    const target = pair(plan, pluginId, agent)!;
    if (!target) continue;
    target.backend = backend;
    const matchesTarget = (identity: Pick<ReceiptTargetIdentity, 'pluginId' | 'platform' | 'scope'>) =>
      identity.pluginId === pluginId && identity.platform === platform && identity.scope === plan.options.scope;
    const backendTargets = result.targetResults.filter((entry) => matchesTarget(entry.target));
    const rebuildTargets = result.rebuildResults.filter((entry) => matchesTarget(entry.target));
    const deploymentPlans = new Map([
      ...(group.preview.operationPlan?.deploymentPlans ?? []),
      ...(result.operationPlan?.deploymentPlans ?? []),
    ].filter((deployment) => deployment.binding.plugin.pluginId === pluginId
      && deployment.binding.platform === platform && deployment.binding.scope.kind === plan.options.scope)
      .map((deployment) => [deployment.binding.id, deployment]));
    if (deploymentPlans.size) {
      target.deploymentPlans = [...deploymentPlans.values()];
      const gaps = target.deploymentPlans.flatMap(({ expected, evidence }) =>
        scopeNativeComponentGaps(expected.unmet, target, evidence.renderUnits));
      if (gaps.length) target.componentGaps = uniqueRecoveryComponentGaps(gaps);
    }
    const exclusions = [
      ...(group.preview.deploymentExclusions ?? []),
      ...(result.deploymentExclusions ?? []),
      ...(group.preview.operationPlan?.deploymentExclusions ?? []),
      ...(result.operationPlan?.deploymentExclusions ?? []),
      ...result.rebuildResults.flatMap((entry) => entry.deploymentExclusions ?? []),
    ].filter((entry) => entry.pluginId === pluginId && entry.platform === platform && entry.scope.kind === plan.options.scope);
    if (exclusions.length) target.deploymentExclusions = [...new Map(exclusions.map((entry) =>
      [JSON.stringify([entry.pluginId, entry.platform, entry.scope, entry.productId, entry.reasonCode]), entry])).values()];
    const dependencies = result.dependencyPlan?.targets.filter((entry) =>
      entry.platform === platform && (entry.pluginId === pluginId || entry.requiredBy?.includes(pluginId))) ?? [];
    const producers = (result.commandResults ?? []).filter((entry) => {
      const producerPluginId = entry.selector;
      const plugin = plan.demand.plugins.find((plugin) => plugin.pluginId === producerPluginId);
      if (plugin && plugin.sourceIdentity !== entry.producer.sourceIdentity) return false;
      const declaration = plugin?.manifest.command;
      if (!declaration?.platforms.includes(platform)) return false;
      return producerPluginId === pluginId
        || dependencies.some((dependency) => dependency.pluginId === producerPluginId)
        || result.targetResults.some((target) => target.target.pluginId === producerPluginId
          && target.target.platform === platform && target.requiredBy?.includes(pluginId)
          && target.target.scope === (result.dependencyPlan?.targets.find((dependency) =>
            dependency.pluginId === producerPluginId && dependency.platform === platform)?.resolvedScope
            ?? plan.options.scope));
    });
    for (const dependency of dependencies.filter((entry) => entry.action === 'block')) {
      const blocker = dependency.configDiagnostic ?? dependency.recoveryDiagnostic;
      if (blocker && !target.blockers.some((entry) => JSON.stringify(entry) === JSON.stringify(blocker))) target.blockers.push(blocker);
    }
    for (const failure of backendTargets.filter((entry) => entry.state === 'failed')) {
      block(target, failure.errorCode ?? 'nativeRecoveryFailed');
    }
    // Keep checked recovery locations even when preparation stops before execution.
    const nativeDiagnostics = rebuildTargets
      .flatMap((entry) => [...(entry.cleanupNotices ?? []), ...(entry.deploymentReceipts ?? []).flatMap((deployment) =>
        [...deployment.diagnostics, ...deployment.effects.flatMap((effect) => effect.diagnostics)])])
      .filter((entry) => entry.detail);
    for (const entry of nativeDiagnostics) {
      const destination = entry.severity === 'error' ? target.blockers : (target.reasons ??= []);
      const detail: RecoveryDiagnostic = { code: entry.code, message: entry.message, subject: entry.subject, detail: entry.detail };
      if (!destination.some((previous) => JSON.stringify(previous) === JSON.stringify(detail))) destination.push(detail);
    }
    for (const dependency of dependencies.filter((entry) => entry.action === 'block')) {
      const code = dependency.errorCode ?? 'dependencyNotReady';
      block(target, code, { ...diagnostic(code), pluginId: dependency.pluginId,
        subject: { pluginId: dependency.pluginId, target: dependency.platform, scope: dependency.resolvedScope } });
    }
    for (const dependency of dependencies.filter((entry) => entry.pluginId !== pluginId)) {
      for (const failure of result.targetResults.filter((entry) => entry.target.pluginId === dependency.pluginId
        && entry.target.platform === dependency.platform && entry.target.scope === dependency.resolvedScope && entry.state === 'failed')) {
        const code = failure.errorCode ?? 'dependencyNotReady';
        block(target, code, { ...diagnostic(code), pluginId: dependency.pluginId,
          subject: { pluginId: dependency.pluginId, target: dependency.platform, scope: dependency.resolvedScope } });
      }
    }
    if (executed) {
      const deployments = rebuildTargets.flatMap((entry) => entry.deploymentReceipts ?? []);
      if (deployments.length) target.deploymentReceipts = deployments.map((entry) => ({ ...entry,
        products: deploymentPlans.get(entry.bindingId)?.binding.consumers ?? [],
      }));
      const commandFailures = producers.filter((entry) => !commandPackageProviderSatisfied(entry));
      for (const producer of commandFailures) {
        for (const error of producer.errors) block(target, error.code);
        if (producer.errors.length === 0) block(target, 'managedCommandRecoveryFailed');
      }
      // Cleanup omits selectors with no output or intent. A fingerprint means this
      // specific target was planned and still requires an execution result.
      const succeeded = commandFailures.length === 0 && (backendTargets.length > 0
        ? backendTargets.every((entry) => entry.state === 'completed')
        : group.command === 'cleanup' && result.overallState === 'succeeded'
          && !target.blockers.length && !result.recoveryDiagnostics?.length && !rebuildTargets.length
          && result.operationPlan?.evidence.targetOwnerFingerprints.some(matchesTarget) === false);
      const effects = deployments.flatMap((entry) => entry.effects);
      const changed = effects.some((effect) => effect.mutation !== 'none')
        || rebuildTargets.some((entry) => entry.cleanupMutation !== undefined);
      if (succeeded) {
        const unchanged = deployments.length > 0 ? effects.every((effect) => effect.status === 'unchanged')
          : backendTargets.every((entry) => entry.action === 'skipped');
        target.execution = unchanged ? 'no-op' : 'applied';
      } else {
        const blockedByDependency = !changed && backendTargets.length > 0
          && backendTargets.every((entry) => entry.errorCode === 'dependencyInstallFailed')
          && rebuildTargets.every((entry) => !entry.cleanupAttempted && entry.actions.length === 0);
        target.execution = blockedByDependency ? 'not-run'
          : changed || backendTargets.some((entry) => entry.state === 'completed') ? 'partial' : 'failed';
      }
      plan.receipt.outputsMayHaveChanged ||= changed;
      if (succeeded && (plan.command === 'cleanup' || plan.command === 'uninstall')) {
        const footprints = result.nativeFootprints?.filter(matchesTarget);
        const absent = rebuildTargets.length > 0 && footprints !== undefined && footprints.length > 0
          && footprints.every((entry) => !entry.shared)
          && rebuildTargets.every((entry) => entry.status === 'succeeded' && entry.cleanupAttempted
            && entry.removed.length + entry.absent.length > 0 && entry.residual.length === 0
            && entry.quarantined.length === 0 && entry.failures.length === 0);
        target.observation = absent ? 'missing' : 'unknown';
        target.content = absent ? 'absent' : 'unknown';
      } else {
        target.observation = succeeded ? 'verified' : 'unknown';
        target.content = succeeded ? 'satisfied' : 'unknown';
      }
      if (deployments.length && plan.command !== 'cleanup' && plan.command !== 'uninstall') {
        const gaps = deployments.flatMap((entry) =>
          scopeNativeComponentGaps(entry.unmet, target, deploymentPlans.get(entry.bindingId)?.evidence.renderUnits));
        if (gaps.length) target.componentGaps = uniqueRecoveryComponentGaps(gaps);
        const installed = new Set(deployments.flatMap((entry) => {
          const deployment = deploymentPlans.get(entry.bindingId);
          if (!deployment) return [];
          const ids = new Set(deployment.expected.components.map(({ id }) => id));
          if (!succeeded) {
            const partial = new Set(deployment.effects.filter((effect) => (effect.kind === 'publish-package' || effect.kind === 'write-supplement')
              && entry.effects.some((actual) => actual.id === effect.id && actual.status === 'applied' && actual.mutation === 'confirmed'))
              .flatMap((effect) => effect.componentIds));
            for (const id of ids) if (!partial.has(id)) ids.delete(id);
          }
          for (const gap of entry.unmet) if (!isDeliveryCapabilityGap(gap)) ids.delete(gap.componentId ?? gap.id);
          return entry.after.components.filter(({ id, presence, reasonCodes }) =>
            ids.has(id) && presence === 'present' && !reasonCodes.length).map(({ id }) => id);
        }));
        if (installed.size || succeeded && target.deploymentPlans?.every(({ expected }) => !expected.components.length)) {
          target.installedComponentCount = installed.size;
          target.installedComponentIds = [...installed];
        }
        if (succeeded && !target.blockers.length && gaps.every(isDeliveryCapabilityGap)) {
          if (installed.size) target.satisfaction = 'installed';
          else if (gaps.length && target.deploymentPlans?.every(({ expected }) => !expected.components.length)) target.satisfaction = 'not-applicable';
        }
      }
      if (!succeeded && !target.blockers.length) block(target, 'nativeRecoveryFailed');
    }
  }
}

/** All scopes share one final marketplace generation before Review is returned. */
export async function refreshRecoveryNativePreviews(plan: RecoveryPlan, catalogReadScope?: CatalogPreparationReadScope,
  signal: AbortSignal | undefined = plan.runtime.signal, groups = plan.nativeGroups,
  nativeObservationBatch = plan.runtime.nativeObservationBatch, useSealedPreview = false): Promise<void> {
  const previews = await readNativeGroups(groups, (group) =>
    (useSealedPreview && nativeObservationBatch ? refreshSealedNativePreview(nativeObservationBatch, group.preview) : undefined)
    ?? nativeOperation(plan, group.pluginIds, group.platform, true,
      { ...plan.runtime, signal, nativeObservationBatch }, group.command, nativeGroupTargets(group), catalogReadScope), signal);
  for (const [index, group] of groups.entries()) {
    const previous = group.preview.operationPlan;
    group.preview = previews[index]!;
    if (previous !== group.preview.operationPlan) LockedPreparedExecution.retireGroup(nativeObservationBatch, previous);
    nativeResults(plan, group, group.preview, false);
  }
  completeReceipt(plan.receipt);
}

function portableRequiredBy(plan: RecoveryPlan, prepared: PortablePreparation,
  target: PortableTarget): string[] {
  return plan.portableGroups.filter((group) => group.logicalIdentity === prepared.logicalIdentity
    && group.targets.some((entry) => entry.providerPluginId === target.providerPluginId
      && entry.expectedDigest === target.expectedDigest && entry.physicalPath === target.physicalPath))
    .map((group) => group.options.selector);
}

function portableResults(plan: RecoveryPlan, prepared: PortablePreparation): void {
  for (const agent of prepared.options.agents) {
    const target = pair(plan, prepared.options.selector, agent)!;
    const observations = prepared.targets.filter((entry) => entry.agent === agent);
    const gaps = (prepared.unmet ?? []).filter((gap) => gap.agent === agent);
    if (gaps.length) target.componentGaps = gaps;
    const blockingGap = gaps.some((gap) => !isDeliveryCapabilityGap(gap));
    target.content = observations.some((entry) => entry.observation === 'conflict') ? 'conflict'
      : observations.some((entry) => entry.observation === 'unknown') ? 'unknown'
      : observations.some((entry) => entry.observation === 'drifted') ? 'drifted'
      : observations.some((entry) => entry.observation === 'absent') ? 'absent'
      : observations.length || prepared.intentionalEmpty || gaps.length && !blockingGap && !prepared.blockers.length ? 'satisfied' : 'unknown';
    if ((blockingGap || observations.some((entry) => entry.disposition === 'retain')) && target.content !== 'conflict') target.content = 'unknown';
    target.observation = target.content === 'satisfied' ? 'verified'
      : target.content === 'absent' ? 'missing' : 'unknown';
    for (const gap of gaps) plan.changes.push(`组件未满足 · ${gap.providerPluginId} · ${gap.componentId ?? gap.id} · ${gap.reasonCode}`
      + gap.requiredFeatures.map((requirement) => ` · ${requirement.feature}${requirement.values ? `: ${requirement.values.join(', ')}` : ''}`).join(''));
    for (const code of [...prepared.globalBlockers, ...observations.flatMap((entry) => entry.blocker
      && !(entry.disposition === 'retain' && entry.blocker === 'previousDeploymentRetained') ? [entry.blocker] : [])]) {
      block(target, code, portablePreparationDiagnostic(prepared, diagnostic(code), agent));
    }
    const retained = observations.filter((entry) => entry.disposition === 'retain');
    if (retained.length) target.reasons = retained.map((entry) => retainedOutputDiagnostic(
      entry.providerPluginId, agent, target.scope, entry.physicalPath, `skill.${entry.skill}`));
    const policyNotices = prepared.policyNotices?.filter((notice) => notice.subject?.target === agent);
    if (policyNotices?.length) (target.reasons ??= []).push(...policyNotices);
    target.backend = observations.map((entry) => ({ skill: entry.skill, providerPluginId: entry.providerPluginId,
      requiredBy: portableRequiredBy(plan, prepared, entry), observation: entry.observation,
      ownership: entry.ownership, associatedAgents: entry.associatedAgents }));
    recordPortableRecoveryLocations(target, observations.filter((entry) => ['conflict', 'unknown'].includes(entry.observation)));
  }
}

function portableOutcomes(plan: RecoveryPlan, prepared: PortablePreparation,
  agent: AgentId, outcomes: PortableExecutionTarget[], globalBlockers: string[]): void {
  const target = pair(plan, prepared.options.selector, agent)!;
  const contentOutcomes = outcomes.filter((entry) => entry.disposition !== 'remove');
  for (const entry of contentOutcomes) {
    if (entry.invocationWarning && entry.disposition === 'write' && entry.observation === 'satisfied'
      && (entry.execution === 'applied' || entry.execution === 'no-op') && !entry.blockers.length) {
      (target.reasons ??= []).push(entry.invocationWarning);
    }
  }
  const preparedTargets = prepared.targets.filter((entry) => entry.agent === agent);
  const gaps = (prepared.unmet ?? []).filter((gap) => gap.agent === agent);
  if (gaps.length) target.componentGaps = gaps;
  const blockingGap = gaps.some((gap) => !isDeliveryCapabilityGap(gap));
  const completeEmpty = prepared.mode === 'deploy' && (prepared.intentionalEmpty || gaps.length > 0 && !blockingGap) && prepared.blockers.length === 0
    && globalBlockers.length === 0 && preparedTargets.every((entry) => entry.disposition === 'remove')
    && outcomes.length === preparedTargets.length
    && outcomes.every((entry) => entry.observation === 'absent' && entry.blockers.length === 0
      && ['applied', 'no-op'].includes(entry.execution));
  target.execution = (prepared.mode === 'cleanup' || completeEmpty) && outcomes.length === 0 && !globalBlockers.length ? 'no-op' : outcomes.length > 0 && outcomes.every((entry) => entry.execution === 'no-op') ? 'no-op'
    : outcomes.length > 0 && outcomes.every((entry) => ['applied', 'no-op'].includes(entry.execution)) ? 'applied'
    : outcomes.some((entry) => ['applied', 'no-op'].includes(entry.execution)) ? 'partial'
    : outcomes.some((entry) => entry.execution === 'failed') ? 'failed' : 'not-run';
  target.observation = contentOutcomes.length > 0 && contentOutcomes.every((entry) => entry.observation === 'satisfied')
    && globalBlockers.length === 0 ? 'verified'
    : globalBlockers.length === 0 && contentOutcomes.some((entry) => entry.observation === 'absent'
      || entry.observation === 'drifted') && contentOutcomes.every((entry) => entry.observation !== 'unknown'
      && entry.observation !== 'conflict') ? 'missing' : 'unknown';
  target.content = contentOutcomes.some((entry) => entry.observation === 'conflict') ? 'conflict'
    : contentOutcomes.some((entry) => entry.observation === 'unknown') ? 'unknown'
    : contentOutcomes.some((entry) => entry.observation === 'drifted') ? 'drifted'
    : contentOutcomes.some((entry) => entry.observation === 'absent') ? 'absent'
    : contentOutcomes.length ? 'satisfied' : 'unknown';
  if (prepared.mode === 'cleanup' && globalBlockers.length === 0
    && outcomes.every((entry) => entry.observation === 'absent' && entry.blockers.length === 0)) {
    target.observation = 'missing'; target.content = 'absent';
  } else if (completeEmpty) {
    target.observation = 'verified'; target.content = 'satisfied';
  }
  if (prepared.mode === 'deploy') {
    const installed = contentOutcomes.filter((entry) => entry.providerPluginId === target.pluginId
      && entry.disposition === 'write' && entry.observation === 'satisfied' && !entry.blockers.length);
    if (installed.length || !globalBlockers.length && contentOutcomes.every((entry) =>
      entry.disposition === 'retain' || entry.observation === 'satisfied' || entry.observation === 'absent')) {
      target.installedComponentCount = installed.length;
      if (installed.every((entry) => entry.componentId)) target.installedComponentIds = installed.map((entry) => entry.componentId!);
    }
    if (target.content === 'satisfied' && !blockingGap && !globalBlockers.length && outcomes.every((entry) => !entry.blockers.length)
      && (target.execution === 'applied' || target.execution === 'no-op')) {
      if (installed.length) target.satisfaction = 'installed';
      else if (gaps.some((gap) => gap.providerPluginId === target.pluginId)) target.satisfaction = 'not-applicable';
    }
  }
  if (blockingGap || contentOutcomes.some((entry) => entry.disposition === 'retain')) {
    if (target.execution === 'applied' || target.execution === 'no-op') target.execution = 'partial';
    if (target.content !== 'conflict') target.content = 'unknown';
    target.observation = 'unknown';
    if (blockingGap) block(target, 'portableComponentsUnmet');
  }
  target.backend = outcomes.map((entry) => ({ skill: entry.skill, providerPluginId: entry.providerPluginId,
    requiredBy: portableRequiredBy(plan, prepared, entry), observation: entry.observation,
    ownership: entry.ownership, associatedAgents: entry.associatedAgents,
    execution: entry.execution, blockers: entry.blockers }));
  for (const code of [...globalBlockers, ...outcomes.flatMap((entry) => entry.blockers)]) block(target, code);
  recordPortableRecoveryLocations(target, outcomes.filter((entry) =>
    entry.observation === 'conflict' || entry.observation === 'unknown' && entry.observationEvidence !== undefined
      && !entry.blockers.includes('operationReviewStale')));
}

/** A Project selector can reach a different copy of a plugin than its independent declaration. */
function boundPortableClosure(options: RecoveryPlan['options'], selector: string) {
  const graph = options.boundGraph;
  if (!graph) return;
  const plugins = new Map<string, DemandSnapshot['plugins'][number]>();
  const inherited = new Set<string>();
  const seen = new Set<ReturnType<typeof providerKey>>();
  const visit = (key: ReturnType<typeof providerKey>): void => {
    if (seen.has(key)) return;
    seen.add(key);
    const node = graph.providers.get(key);
    if (!node || node.kind === 'command') return;
    for (const edge of node.edges) if (edge.kind === 'bound') visit(edge.provider);
    if (node.physicalScope !== options.scope) inherited.add(node.pluginId);
    else if (node.plugin) plugins.set(node.pluginId, node.plugin);
  };
  visit(providerKey('generic', options.scope, selector));
  return { plugins: [...plugins.values()], excludedPluginIds: [...inherited].filter((id) => !plugins.has(id)) };
}

function isHealthyPortableProvider(group: PortablePreparation): boolean {
  return !group.blockers.length && group.unmet.every(isDeliveryCapabilityGap)
    && (group.intentionalEmpty || group.unmet.length > 0 || group.targets.length > 0)
    && group.targets.every((target) => target.disposition === 'write' && target.ownership === 'aw'
      && target.observation === 'satisfied' && target.installedDigest === target.expectedDigest);
}

export async function checkFootprints(plan: RecoveryPlan): Promise<void> {
  const footprints: Footprint[] = [];
  for (const [nativeGroup, group] of plan.nativeGroups.entries()) {
    const actions = group.preview.operationPlan?.actions.filter((action) =>
      (action.kind === 'writeOwnedArtifact' || action.kind === 'removeOwnedArtifact')
      && !group.preview.nativeFootprints?.some((footprint) => footprint.path === action.path
        && footprint.pluginId === action.pluginId && footprint.platform === action.platform)) ?? [];
    for (const action of [...(group.preview.nativeFootprints ?? []), ...actions]) {
      if (!('path' in action)) continue;
      const consumers = group.preview.dependencyPlan?.targets.filter((target) => target.pluginId === action.pluginId)
        .flatMap((target) => target.requiredBy ?? []) ?? [];
      footprints.push({ path: action.path,
        pluginIds: group.pluginIds.filter((id) => id === action.pluginId || consumers.includes(id)),
        agent: agentForPlatform(action.platform), identity: `native:${action.platform}:${action.pluginId}`,
        sharedNative: 'shared' in action && action.shared,
        ...('sharedMarketplace' in action && action.sharedMarketplace
          ? { sharedMarketplaceSource: parsePluginId(action.pluginId).sourceId } : {}),
        nativeGroup });
    }
  }
  for (const entry of plan.staticHealthyNoopTargets ?? []) {
    for (const footprint of entry.footprintPaths) {
      footprints.push({
        path: footprint.path,
        pluginIds: [entry.pluginId],
        agent: agentForPlatform(entry.platform),
        identity: `native:${entry.platform}:${entry.pluginId}`,
        sharedNative: Boolean(footprint.shared),
      });
    }
  }
  for (const prepared of plan.portableGroups) {
    for (const target of prepared.targets) footprints.push({
      path: target.physicalPath,
      pluginIds: [prepared.options.selector], agent: target.agent,
      identity: JSON.stringify(['agent-skills', prepared.logicalIdentity, target.providerPluginId, target.expectedDigest,
        target.configDigest, target.disposition]),
    });
  }
  const paths = [...new Set(footprints.map((entry) => entry.path))];
  const canonical = new Map(await mapInstallReads(paths, async (value) =>
    [value, await canonicalizePathThroughExistingAncestor(value)] as const, { signal: plan.runtime.signal }));
  for (const item of footprints) item.path = canonical.get(item.path)!;
  for (let index = 0; index < footprints.length; index += 1) {
    const left = footprints[index]!;
    for (const right of footprints.slice(index + 1)) {
      const overlap = left.path === right.path || left.path.startsWith(right.path + path.sep) || right.path.startsWith(left.path + path.sep);
      if (!overlap || left.identity === right.identity
        || (left.nativeGroup !== undefined && left.nativeGroup === right.nativeGroup)
        || (left.sharedMarketplaceSource !== undefined && left.agent === right.agent
          && left.sharedMarketplaceSource === right.sharedMarketplaceSource)
        || (left.sharedNative && right.sharedNative && left.agent === right.agent)) continue;
      for (const footprint of [left, right]) {
        for (const pluginId of footprint.pluginIds) {
          const target = pair(plan, pluginId, footprint.agent);
          if (target) block(target, 'artifactCollision');
        }
      }
    }
  }
  for (const prepared of plan.portableGroups) {
    const layout = portableRecoveryLayout(plan.context);
    plan.changes.push(`${prepared.options.selector}：AW 写入所选 Agent 的 owned Skill 目录；准备目录 ${layout.generationRoot}。`);
  }
}

async function readOfflineCleanupInputs(options: RecoveryOptions & { scope: Scope }): Promise<DemandSnapshot> {
  const [intent, preferences] = await Promise.all([observeIntent(options), observePreferences(options)]);
  const roots = intent.state === 'valid' ? intent.value.roots.map(({ pluginId }) => ({
    pluginId, sourceId: parsePluginId(pluginId).sourceId!, sourceState: 'unavailable' as const, blockers: [],
  })) : intent.state === 'absent' ? [] : null;
  return { scope: options.scope, intent, preferences, roots, plugins: [], errors: [] };
}

function scheduledCommandPackageBlocker(
  pluginId: string,
  deliveryPlatform: AgentId,
  options: RecoveryOptions & { scope: Scope },
  demand: DemandSnapshot,
  runtime: RebuildCommandRuntime,
): RecoveryDiagnostic | undefined {
  const scheduled = runtime.scheduledCommandPackages?.targets;
  if (!options.existingOnly || !scheduled?.length) return undefined;
  const matchesTarget = (target: NonNullable<RebuildCommandRuntime['scheduledCommandPackages']>['targets'][number]) =>
    Boolean(target.blocker) && (target.platforms.length === 0 || target.platforms.includes(deliveryPlatform));
  const direct = scheduled.find((target) => target.pluginId === pluginId && matchesTarget(target))?.blocker;
  if (direct) return direct;
  if (!isPortableAgent(deliveryPlatform)) return undefined;
  const closureIds = new Set<string>([pluginId]);
  const graph = options.boundGraph;
  if (graph) {
    const visited = new Set<ReturnType<typeof providerKey>>();
    const visit = (key: ReturnType<typeof providerKey>): void => {
      if (visited.has(key)) return;
      visited.add(key);
      const node = graph.providers.get(key);
      if (!node) return;
      closureIds.add(node.pluginId);
      for (const edge of node.edges) {
        if (edge.kind === 'bound') visit(edge.provider);
        else closureIds.add(edge.dependencyPluginId);
      }
    };
    visit(providerKey(deliveryPlatform, options.scope, pluginId));
  }
  const parsed = parsePluginId(pluginId);
  const byName = new Map<string, DemandSnapshot['plugins'][number]>();
  for (const entry of [...(demand.plugins ?? []), ...(runtime.referencePlugins ?? [])]) {
    if (parsed.sourceId && entry.sourceId && entry.sourceId !== parsed.sourceId) continue;
    if (!byName.has(entry.manifest.name)) byName.set(entry.manifest.name, entry);
  }
  const seenNames = new Set<string>();
  const walkManifest = (name: string): void => {
    if (seenNames.has(name)) return;
    seenNames.add(name);
    const entry = byName.get(name);
    if (!entry) return;
    closureIds.add(entry.pluginId ?? (parsed.sourceId ? `${parsed.sourceId}/${entry.manifest.name}` : entry.manifest.name));
    for (const depName of entry.manifest.dependencies ?? []) {
      closureIds.add(parsed.sourceId ? `${parsed.sourceId}/${depName}` : depName);
      walkManifest(depName);
    }
  };
  walkManifest(parsed.pluginName);
  return scheduled.find((target) => closureIds.has(target.pluginId) && matchesTarget(target))?.blocker;
}

// A preview owns one Catalog lease through all phases. Yield its read slot at
// each boundary, including when another source is queued on the same platform.
function previewTurn() {
  let arrive!: () => void;
  let resume!: () => void;
  const ready = new Promise<void>((resolve) => { arrive = resolve; });
  const next = new Promise<void>((resolve) => { resume = resolve; });
  return { ready, resume, wait() { arrive(); return next; } };
}

async function stageNativePreview<T>(phases: NativePreparationPhases,
  read: (hooks: RebuildCommandRuntime['nativePreviewPhases']) => Promise<T>): Promise<() => Promise<T>> {
  const ordinary = previewTurn();
  const rendered = previewTurn();
  const stop = new AbortController();
  const result = read({
    async beforeRender() { await ordinary.wait(); stop.signal.throwIfAborted(); },
    async beforeSeal() { await rendered.wait(); stop.signal.throwIfAborted(); },
  });
  phases.cancel.push(() => {
    stop.abort();
    ordinary.resume();
    rendered.resume();
    return result;
  });
  // A blocked group may finish before either yield. An interruption must
  // propagate to the scheduler in the phase in which it actually happened.
  await Promise.race([ordinary.ready, result]);
  phases.render.push(async () => {
    ordinary.resume();
    await Promise.race([rendered.ready, result]);
  });
  return () => {
    rendered.resume();
    return result;
  };
}

export async function prepareScopedRecovery(command: RecoveryCommand, selectors: readonly string[],
  options: RecoveryOptions & { scope: Scope }, runtime: RebuildCommandRuntime = {},
  { phases, catalogReadScope = new CatalogPreparationReadScope(options), nativeObservationBatch, portableGenerations = new Map(), portableRenderResults = new Map() }: RecoveryPreparationReads = {}): Promise<RecoveryPlan> {
  runtime = { ...runtime, preparedArtifactRenderResults: runtime.preparedArtifactRenderResults ?? new Map() };
  options.signal?.throwIfAborted();
  const context = await createScopeContext({
    scope: options.scope,
    cwd: options.cwd,
    env: options.env,
    ...(options.dryRun
      ? { readOnly: true, ...(command !== 'cleanup' && command !== 'uninstall' ? { ephemeralGeneration: true } : {}) }
      : {}),
  });
  try {
  options.signal?.throwIfAborted();
  options = { ...options, cwd: context.executionCwd, env: context.env };
  let demand = options.demandOverride ?? (command === 'cleanup' ? await readOfflineCleanupInputs(options)
    : await readDemand({ ...options, catalogReadScope, preferences: undefined }));
  const refreshFailures = new Map<string, string>();
  const sourceRefreshes: RecoverySourceRefresh[] = [];
  if ((options.refresh || options.recordedSourceRefreshFailures?.length) && command === 'sync') {
    let selected: string[] = [];
    try { selected = selectRoots(demand, selectors, options.all ?? false); }
    catch { /* Selection below reports the invalid request without refreshing any source. */ }
    if (selected.length > 0) {
      const selectedSources = new Set(selected.map((id) => parsePluginId(id).sourceId!));
      if (options.recordedSourceRefreshFailures?.length) {
        for (const { sourceId, code } of options.recordedSourceRefreshFailures) {
          if (selectedSources.has(sourceId)) refreshFailures.set(sourceId, code);
        }
      }
      if (options.refresh) {
        if (runtime.awHomeMutationToken) {
          throw new Error(
            'Internal invariant violation: Catalog source refresh probing must not run while holding the AW_HOME mutation lock.',
          );
        }
        const config = await readCatalogSourcesConfigSnapshot(options.env);
        const generationState = await readCatalogGenerationState(options.env);
        for (const sourceId of selectedSources) {
          try {
            const source = config.config.sources.find((entry) => entry.id === sourceId);
            const probe = await probeCatalogSourceGeneration({ sourceId, env: options.env,
              cliVersion: options.cliVersion, signal: options.signal, runtime: runtime.catalogGenerationRuntime });
            const previousActive = generationState.sources[sourceId]?.active ?? null;
            const candidateChanged = !previousActive
              || previousActive.sourceConfigFingerprint !== probe.candidate.sourceConfigFingerprint
              || previousActive.sourceIdentity !== probe.candidate.sourceIdentity
              || previousActive.logicalIdentity !== probe.candidate.logicalIdentity
              || previousActive.requestedRef !== probe.candidate.requestedRef
              || previousActive.manifestDigest !== probe.candidate.manifestDigest
              || previousActive.snapshotDigest !== probe.candidate.snapshotDigest
              || previousActive.resolvedCommit !== probe.candidate.resolvedCommit;
            if (!candidateChanged) continue;
            const inspectImpact = runtime.catalogGenerationRuntime?.inspectSourceImpact
              ?? inspectCatalogSourceImpact;
            const impact = await inspectImpact({ sourceId, cwd: options.cwd, env: options.env,
              sourcePrimary: source?.primary === true, mode: 'generation', candidateManifest: probe.manifest,
              ...(probe.fragmentSnapshot ? { candidateFragmentSnapshot: probe.fragmentSnapshot } : {}) });
            sourceRefreshes.push({ sourceId, candidate: probe.candidate, previousActive,
              configDigest: config.digest, impact, impactDigest: calculateCatalogSourceImpactDigest(impact) });
          }
          catch (error) {
            if (recoveryInterruptionCode(error, options.signal)) throw error;
            const code = errorCode(error, 'catalogGenerationRefreshFailed');
            refreshFailures.set(sourceId, code.startsWith('catalog') ? code : 'catalogGenerationRefreshFailed');
          }
        }
      }
    }
  }
  options.signal?.throwIfAborted();
  const originalIntent = intentEvidence(demand.intent);
  const proposed = command === 'install'
    ? await addRequirements({ ...options, catalogReadScope, selectors, dryRun: true, installSelectors: true }) : undefined;
  let selectorCatalogStale = false;
  if (proposed?.state && proposed.errors.length === 0) {
    const rawBytes = Buffer.from(JSON.stringify(proposed.state));
    demand = await readDemand({ ...options, catalogReadScope, preferences: undefined,
      ...(proposed.catalogOperationContext ? { catalogOperationContext: proposed.catalogOperationContext } : {}),
      intent: {
        state: 'valid', value: proposed.state, rawBytes,
        digest: calculateIntentDigest(proposed.state), rawDigest: originalIntent,
      } });
    selectorCatalogStale = Boolean(proposed.catalogOperationContext
      && !catalogContextRetains(demand.catalogOperationContext, proposed.catalogOperationContext));
  }
  const receipt: RecoveryReceipt = {
    schemaVersion: 1, kind: 'aw-recovery', scope: options.scope, command, ok: false,
    intent: { state: demand.intent.state, ...('digest' in demand.intent ? { digest: demand.intent.digest } : {}),
      roots: demand.roots?.map((root) => root.pluginId) ?? null },
    requestedRoots: [], requestedTargets: [], selection: { agents: [], origin: 'none', preferences: demand.preferences.state },
    blockers: [...(proposed?.errors ?? []), ...(selectorCatalogStale ? [diagnostic('operationReviewStale')] : [])],
    errors: [], targetResults: [], remainingTargets: [], recoveryActions: [],
    declarationChanged: false, preferencesChanged: false, configChanged: false, outputsMayHaveChanged: false,
  };
  const { signal: _signal, ...executionOptions } = options;
  if (executionOptions.catalogOperationContext || proposed?.catalogOperationContext) {
    executionOptions.catalogOperationContext = demand.catalogOperationContext;
  }
  const plan: RecoveryPlan = { command, options: executionOptions, receipt, demand, context, originalIntent,
    plannedImpact: { declaration: proposed?.changed === true && !selectorCatalogStale, preferences: false, config: false, outputs: false },
    preferencesEvidence: preferenceEvidence(demand), changes: [], warnings: [],
    nativeGroups: [], portableGroups: [],
    portableProtectionGroups: [], runtime,
    portableResidues: [], sourceRefreshes,
    sourceRefreshFailures: [...refreshFailures].map(([sourceId, code]) => ({ sourceId, code })),
    blockExecution: false,
    ...(proposed?.state && proposed.errors.length === 0 && !selectorCatalogStale ? { declaration: proposed.roots } : {}),
  };
  if (proposed?.changed && !selectorCatalogStale) plan.changes.push(`保存 ${options.scope} 插件需求：${proposed.roots.join('、')}。`);
  const preciseCleanup = (command === 'cleanup' || command === 'uninstall') && selectors.length > 0
    && options.targets !== undefined;
  try {
    receipt.selection = selectAgents({ preferences: preciseCleanup ? { state: 'absent' } : demand.preferences,
      targets: options.targets });
    receipt.requestedRoots = preciseCleanup ? [...new Set(selectors.map((selector) => {
      const parsed = parsePluginId(selector);
      if (!parsed.sourceId) throw new Error('cleanupPluginIdRequired');
      return `${parsed.sourceId}/${parsed.pluginName}`;
    }))] : selectRoots(demand, selectors, options.all ?? false);
  } catch (error) { receipt.blockers.push(diagnostic(errorCode(error, 'projectSelectionInvalid'))); }
  if (options.exactTargets && (options.exactTargets.length === 0 || options.exactTargets.some((target) =>
    !receipt.requestedRoots.includes(target.pluginId) || !receipt.selection.agents.includes(target.agent)))) {
    receipt.blockers.push(diagnostic('invalidExactTargets'));
  }
  if (!preciseCleanup) {
    if (!['valid', 'absent'].includes(demand.intent.state)) receipt.blockers.push(diagnostic('pluginIntentStateInvalid'));
  }
  if (receipt.requestedRoots.length && !receipt.selection.agents.length) receipt.blockers.push(diagnostic('localTargetsRequired'));
  if (!preciseCleanup) receipt.blockers.push(...demand.errors);
  plan.blockExecution = Boolean(proposed?.errors.length)
    || receipt.blockers.length > 0;
  for (const [sourceId, code] of refreshFailures) {
    receipt.blockers.push({ code, subject: { sourceId }, detail: { reasonCode: 'sourceRefreshFailed' }, message: `${sourceId}：${diagnostic('sourceRefreshFailed').message}` });
  }
  for (const root of demand.roots ?? []) {
    if (!receipt.requestedRoots.includes(root.pluginId) || preciseCleanup) continue;
    receipt.blockers.push(...root.blockers.map((code) => ({ ...diagnostic(code), message: `${root.pluginId}：${diagnostic(code).message}` })));
  }
  for (const pluginId of receipt.requestedRoots) {
    const root = demand.roots?.find((entry) => entry.pluginId === pluginId);
    const agents = receipt.selection.agents;
    for (const agent of agents) {
      if (options.exactTargets
        && !options.exactTargets.some((target) => target.pluginId === pluginId && target.agent === agent)) continue;
      const offlineDelivery = command === 'cleanup' || preciseCleanup;
      const delivery = offlineDelivery ? isPortableAgent(agent)
        ? { kind: 'agent-skills' as const, provider: 'aw' as const, agentId: 'generic' as const }
        : { kind: 'native' as const, platform: agent }
        : root?.plugin ? resolveDelivery(root.plugin.manifest, agent, options.scope) ?? null : null;
      const deliveryPlatform = delivery?.kind === 'native'
        ? delivery.platform
        : delivery?.kind === 'agent-skills'
          ? delivery.agentId
          : undefined;
      const configPackageBlocker = deliveryPlatform
        ? scheduledCommandPackageBlocker(pluginId, deliveryPlatform, options, demand, runtime)
        : undefined;
      receipt.targetResults.push({ pluginId, agent, scope: options.scope, delivery, execution: 'not-run', observation: 'unknown',
        blockers: [...(preciseCleanup ? [] : root?.blockers ?? []).map(diagnostic),
          ...(configPackageBlocker ? [configPackageBlocker] : []),
          ...(refreshFailures.has(parsePluginId(pluginId).sourceId!)
            ? [diagnostic(refreshFailures.get(parsePluginId(pluginId).sourceId!)!)] : []),

          ...(!delivery ? [diagnostic(preciseCleanup ? 'backend-action-unsupported' : 'deliveryUnsupported')] : [])],
        requiredBy: [pluginId] });
    }
  }
  if (plan.blockExecution) return { ...plan, receipt: completeReceipt(receipt) };
  if (sourceRefreshes.length > 0) {
    for (const refresh of sourceRefreshes) {
      plan.changes.push(`刷新 Catalog 来源 ${refresh.sourceId}，确认后激活已检查的候选 generation。`);
      if (!refresh.impact.inventoryComplete) {
        plan.warnings.push(`${refresh.sourceId}：来源影响清单不完整，需要明确确认。`);
      } else if (refresh.impact.affectedReferences.length > 0) {
        plan.warnings.push(`${refresh.sourceId}：来源更新会影响 ${refresh.impact.affectedReferences.length} 个已知引用，需要明确确认。`);
      }
    }
    return { ...plan, receipt: completeReceipt(receipt) };
  }
  const groups = new Map<string, { command: RecoveryCommand; targets: NativeTarget[] }>();
  // These hosts have no marketplace activation inventory. Check their shared files once per
  // selected platform before the driver can collapse a parse failure into an observation error.
  const hostIssues = new Map<PlatformName, RecoveryDiagnostic[]>();
  for (const target of receipt.targetResults) {
    if (target.blockers.length || target.delivery?.kind !== 'native') continue;
    const command = selectedAction(plan, target.pluginId, target.agent);
    const { platform } = target.delivery;
    if (command !== 'cleanup' && command !== 'uninstall'
      && (platform === 'pi' || platform === 'grok' || platform === 'opencode' || platform === 'antigravity')) {
      if (!hostIssues.has(platform)) {
        const ctx = { cwd: context.executionCwd, env: context.env, signal: options.signal, runner: runtime.nativeCliRunner };
        const scopes: Scope[] = options.scope === 'project' && platform !== 'antigravity' ? ['user', 'project'] : ['user'];
        const issues = await Promise.all(scopes.map(scope => hostConfigDiagnostic(ctx, platform, scope)));
        hostIssues.set(platform, issues.filter(issue => issue !== undefined));
      }
      target.blockers.push(...hostIssues.get(platform)!);
      if (target.blockers.length) continue;
    }
    // Manifest dependencies share source, platform and scope with their local consumers.
    // Keep sync dependencies and forced roots in one native scheduler.
    const key = `${parsePluginId(target.pluginId).sourceId}\0${target.delivery.platform}`;
    const group = groups.get(key) ?? { command, targets: [] };
    if (command === 'reinstall') group.command = command;
    group.targets.push({ pluginId: target.pluginId, platform: target.delivery.platform });
    groups.set(key, group);
  }
  const preparationRuntime = { ...runtime, signal: options.signal, nativeObservationBatch };
  const pendingGroups = [...groups.values()].map((pending) => ({
    ...nativeTargetSelection(pending.targets), command: pending.command,
  }));
  const readPreview = async (group: typeof pendingGroups[number], nativePreviewPhases?: RebuildCommandRuntime['nativePreviewPhases']) => {
    try {
      const preview = await nativeOperation(plan, group.pluginIds, group.platform, true,
        { ...preparationRuntime, nativePreviewPhases }, group.command, group.targets, catalogReadScope);
      return { ok: true as const, preview };
    } catch (error) {
      if (recoveryInterruptionCode(error, options.signal)) throw error;
      return { ok: false as const, error };
    }
  };
  const previews = await readNativeGroups(pendingGroups, async (group) => {
    if (phases) return stageNativePreview(phases, (hooks) => readPreview(group, hooks));
    const result = await readPreview(group);
    return async () => result;
  }, options.signal);
  const finishNative = async () => {
    for (const [index, group] of pendingGroups.entries()) {
      const result = await previews[index]!();
      if (result.ok) {
        const { preview } = result;
        const nativeGroup = { ...group, preview };
        plan.nativeGroups.push(nativeGroup);
        nativeResults(plan, nativeGroup, preview, false);
        plan.changes.push(...(preview.operationPlan?.changes ?? []));
        const nativeToolChanges = preview.operationPlan ? operationPlanNativeToolChanges(preview.operationPlan) : [];
        if (nativeToolChanges.length) receipt.nativeToolChanges = [...(receipt.nativeToolChanges ?? []), ...nativeToolChanges];
        for (const change of nativeToolChanges) {
          for (const [verb, closure] of [['撤销', change.before], ['使用', change.after]] as const) {
            if (closure) plan.changes.push(...describeNativeToolClosure(closure).map((description) =>
              `${verb}原生工具 · ${change.producer.sourceId}/${change.producer.pluginName} · ${description}`));
          }
        }
        plan.warnings.push(...preview.warnings);
      } else {
        const { error } = result;
        const issues = error instanceof CatalogSourceInventoryIncompleteError
          ? error.inventory.errors.map(inventoryRecoveryDiagnostic) : [];
        receipt.blockers.push(...issues);
        for (const { pluginId, platform } of group.targets) {
          const target = pair(plan, pluginId, agentForPlatform(platform))!;
          if (!issues.length) block(target, errorCode(error, 'nativePreparationFailed'));
          else target.blockers.push(...issues);
        }
      }
    }
  };
  const preparePortable = async () => {
    const portableReads = receipt.requestedRoots.flatMap((pluginId) => {
      const agents = receipt.targetResults.filter((target) => target.pluginId === pluginId
        && !target.blockers.length && target.delivery?.kind === 'agent-skills').map((target) => target.agent).filter(isPortableAgent);
      return agents.length ? [{ pluginId, agents }] : [];
    });
    const preparedGroups = await mapInstallReads(portableReads, async ({ pluginId, agents }) => {
      try {
        const prepared = command === 'cleanup' || command === 'uninstall'
          ? await preparePortableCleanup({ scope: options.scope, context, selector: pluginId, agents, force: options.force, signal: options.signal })
          : await preparePortableRecovery({ scope: options.scope, context, selector: pluginId, agents,
            env: options.env, cliVersion: options.cliVersion, signal: options.signal,
            resolveCommandRecord: (plugin) => genericLifecycleCommandRecord(plugin, context.env, runtime),
            catalogOperationContext: demand.catalogOperationContext,
            catalogContextMode: options.catalogContextMode,
            dryRun: options.dryRun,
            scriptTimeoutMs: options.scriptTimeoutMs,
            excludedPluginIds: boundPortableClosure(options, pluginId)?.excludedPluginIds,
            onScriptExecuted: () => { nativeObservationBatch?.invalidateAll(); catalogReadScope.invalidateBundleReads(); }
          }, catalogReadScope, portableGenerations, portableRenderResults);
        return { ok: true as const, prepared };
      } catch (error) {
        if (recoveryInterruptionCode(error, options.signal)) throw error;
        return { ok: false as const, agents, pluginId, code: errorCode(error, 'portablePreparationFailed') };
      }
    }, { signal: options.signal });
    for (const result of preparedGroups) {
      if (result.ok) plan.portableGroups.push(result.prepared);
      else for (const agent of result.agents) block(pair(plan, result.pluginId, agent)!, result.code);
    }
    for (const prepared of plan.portableGroups) portableResults(plan, prepared);
    // A confirmed Portable no-op has no output to share, replace or retire. Its own
    // generation, owner and bytes are still rechecked before execution and after it.
    const portableNoOp = command === 'sync' && !pendingGroups.length && !plan.nativeGroups.length
      && plan.portableGroups.length > 0 && plan.portableGroups.every((group) => isHealthyPortableProvider(group)
        && group.options.agents.every((agent) => selectedAction(plan, group.options.selector, agent) === 'sync'));
    if (command !== 'cleanup' && command !== 'uninstall' && !portableNoOp) {
      // Complete scope demand protects copies contributed by unselected roots and their dependencies.
      const desiredAgents = new Set([...receipt.selection.agents,
        ...(demand.preferences.state === 'valid' ? demand.preferences.value.targets : [])]);
      const protection = await mapInstallReads(demand.roots ?? [], async (root) => {
        const portableAgents = [...desiredAgents].filter(isPortableAgent).filter((agent) => root.plugin
          && resolveDelivery(root.plugin.manifest, agent, options.scope)?.kind === 'agent-skills'
          && !pair(plan, root.pluginId, agent)?.blockers.length
          && !scheduledCommandPackageBlocker(root.pluginId, agent, options, demand, runtime));
        if (!portableAgents.length || plan.portableGroups.some((group) => group.options.selector === root.pluginId
          && portableAgents.every((agent) => group.options.agents.includes(agent)))) return;
        try {
          const prepared = await preparePortableRecovery({ scope: options.scope, context, selector: root.pluginId,
              env: options.env, agents: portableAgents, cliVersion: options.cliVersion, signal: options.signal,
            resolveCommandRecord: (plugin) => genericLifecycleCommandRecord(plugin, context.env, runtime),
              catalogOperationContext: demand.catalogOperationContext,
              catalogContextMode: options.catalogContextMode,
              dryRun: options.dryRun,
              scriptTimeoutMs: options.scriptTimeoutMs,
              excludedPluginIds: boundPortableClosure(options, root.pluginId)?.excludedPluginIds,
            onScriptExecuted: () => { nativeObservationBatch?.invalidateAll(); catalogReadScope.invalidateBundleReads(); }
          }, catalogReadScope, portableGenerations, portableRenderResults);
          if (!prepared.globalBlockers.length) return prepared;
        } catch (error) {
          if (recoveryInterruptionCode(error, options.signal)) throw error;
          // Missing current Portable evidence cannot protect historical residue.
        }
      }, { signal: options.signal });
      plan.portableProtectionGroups = protection.filter((prepared) => prepared !== undefined);
    }

  };
  const finish = async () => {
    options.signal?.throwIfAborted();
    await checkFootprints(plan);
    options.signal?.throwIfAborted();
    for (const prepared of [...plan.portableGroups, ...plan.portableProtectionGroups]) {
      delete prepared.options.signal;
      delete prepared.options.onScriptExecuted;
    }
    plan.plannedImpact.outputs = !plan.blockExecution && (
      plan.nativeGroups.some((group) => (group.preview.operationPlan?.actions.length ?? 0) > 0
        && nativeGroupTargets(group).some(({ pluginId, platform }) =>
          pair(plan, pluginId, agentForPlatform(platform))?.blockers.length === 0))
      || (plan.portableGroups.some((group) =>
        group.targets.some((target) => pair(plan, group.options.selector, target.agent)?.blockers.length === 0
          && (group.mode === 'cleanup' || target.observation === 'absent' || target.observation === 'drifted'
            || (selectedAction(plan, group.options.selector, target.agent) === 'reinstall' && target.observation === 'satisfied' && target.ownership === 'aw'))))));
    completeReceipt(receipt);
  };
  if (phases) {
    phases.render.push(preparePortable);
    phases.seal.push(finishNative, finish);
  } else {
    await finishNative();
    await preparePortable();
    await finish();
  }
  return plan;
  } catch (error) {
    await context.dispose();
    throw error;
  }
}
export function catalogRecheckDiagnostic(error: unknown, signal?: AbortSignal, sourceId?: string): RecoveryDiagnostic {
  if (recoveryInterruptionCode(error, signal)) {
    if (error === undefined) signal?.throwIfAborted();
    throw error;
  }
  const reasonCode = error instanceof CatalogGenerationError ? error.code : 'catalogReadFailed';
  sourceId ??= error instanceof CatalogGenerationError ? error.sourceId : undefined;
  return { ...diagnostic('operationReviewStale'), ...(sourceId ? { subject: { sourceId } } : {}),
    detail: { reasonCode } };
}

/** Report a safety stop without discarding any recorded execution evidence. */
export function blockScopedRecoveryBeforeExecution(receipt: RecoveryReceipt, blocker: RecoveryDiagnostic): RecoveryReceipt {
  receipt.blockers.push(blocker);
  for (const target of receipt.targetResults) {
    if (target.execution !== 'not-run' || target.satisfaction === 'excluded' || target.satisfaction === 'unsupported') continue;
    block(target, blocker.code, blocker);
    target.observation = 'unknown';
    target.content = 'unknown';
    target.satisfaction = 'unknown';
  }
  return completeReceipt(receipt);
}

export async function recheckPortableRecovery(plan: RecoveryPlan, groups: readonly PortablePreparation[] = plan.portableGroups,
  progress?: CheckedPortableProgress,
  readScope?: CatalogPreparationReadScope): Promise<RecoveryDiagnostic | undefined> {
  const executable = groups.filter(({ options }) => !options.agents.every((agent) => pair(plan, options.selector, agent)?.blockers.length));
  const inspections = [...executable, ...plan.portableProtectionGroups];
  if (!inspections.length) return;
  const useClosureRecheck = readScope === undefined;
  const fallbackScope = readScope ?? new CatalogPreparationReadScope({ env: plan.context.env, signal: plan.runtime.signal });
  const closurePluginsBySource = new Map<string, Set<string>>();
  if (useClosureRecheck) {
    for (const prepared of inspections) {
      if (prepared.mode !== 'deploy' || !prepared.options.catalogOperationContext) continue;
      const parsed = parsePluginId(prepared.options.selector);
      if (!parsed.sourceId) continue;
      let set = closurePluginsBySource.get(parsed.sourceId);
      if (!set) { set = new Set(); closurePluginsBySource.set(parsed.sourceId, set); }
      set.add(parsed.pluginName);
    }
  }
  const active = new Map<string, Promise<{ current: CatalogOperationContext | undefined; scope: CatalogPreparationReadScope }>>();
  const problems = await mapInstallReads(inspections, async (prepared) => {
    let current: CatalogOperationContext | undefined;
    let effectiveScope = fallbackScope;
    const parsedSelector = parsePluginId(prepared.options.selector);
    const sourceId = parsedSelector.sourceId;
    const reviewed = prepared.options.catalogOperationContext;
    if (sourceId && reviewed && prepared.mode === 'deploy') {
      try {
        const original = selectCatalogOperationContext(reviewed, [sourceId]);
        let pending = active.get(sourceId);
        if (!pending) {
          pending = useClosureRecheck
            ? recheckCatalogClosureForCommit({
                debugLogger: plan.runtime.debugLogger,
                env: plan.context.env,
                signal: plan.runtime.signal,
                sourceId,
                original,
                closurePluginNames: [...(closurePluginsBySource.get(sourceId) ?? [parsedSelector.pluginName])],
              }).then((result) => ({ current: result.current, scope: result.readScope }))
            : fallbackScope.resolve({ sourceIds: [sourceId] }, true).then((ctx) => ({ current: ctx, scope: fallbackScope }));
          active.set(sourceId, pending);
        }
        const resolved = await pending;
        current = resolved.current;
        effectiveScope = resolved.scope;
        if (!catalogOperationBindingsMatch(original, current)) {
          return diagnostic('operationReviewStale');
        }
      } catch (error) {
        return catalogRecheckDiagnostic(error, plan.runtime.signal, sourceId);
      }
    }
    const checked = await inspectPortableRecovery({ ...prepared.options, catalogOperationContext: current,
      signal: plan.runtime.signal }, effectiveScope);
    if (!await portableReviewMatches(prepared, checked, progress?.completed)) return diagnostic('operationReviewStale');
  }, { signal: plan.runtime.signal });
  return problems.find((problem) => problem !== undefined);
}

async function executeNativeGroup(plan: RecoveryPlan, group: NativeGroup, nativeRuntime: RebuildCommandRuntime): Promise<void> {
  const { receipt } = plan;
  const running = new Set<RecoveryTarget>();
  try {
    const result = await nativeOperation(plan, group.pluginIds, group.platform, false,
      { ...nativeRuntime, onInstallTargetState(identity, state, reasonCode) {
        const target = identity.scope === plan.options.scope && identity.pluginId
          ? pair(plan, identity.pluginId, identity.platform) : undefined;
        if (target && state === 'running') running.add(target);
        else if (target && state !== 'verifying') running.delete(target);
        nativeRuntime.onInstallTargetState?.(identity, state, reasonCode);
      }, reviewedNativePlan: group.preview.operationPlan, expectedPlanFingerprint: group.preview.operationPlan?.planFingerprint },
      group.command, nativeGroupTargets(group));
    receipt.outputsMayHaveChanged ||= result.rebuildResults.some((result) => result.actions.some((action) =>
      action.name === 'stale.cleanup' || action.name === 'native.write' || action.name === 'artifacts.write'
        || action.name === 'recovery.cleanup' || action.name === 'cleanup.owned'))
      || (result.commandResults ?? []).some(({ action, state }) => action !== 'unchanged' || state === 'partial');
    nativeResults(plan, group, result, true);
  } catch (error) {
    if (error instanceof RebuildInterruptedError) {
      const recorded = error.result;
      const targets = nativeGroupTargets(group).filter(({ pluginId, platform }) =>
        recorded.targetResults.some((entry) => entry.target.pluginId === pluginId && entry.target.platform === platform));
      nativeResults(plan, { ...group, targets }, recorded, true);
      receipt.outputsMayHaveChanged ||= recorded.rebuildResults.some((entry) =>
        entry.actions.length > 0 || entry.deploymentReceipts?.some((deployment) =>
          deployment.effects.some((effect) => effect.mutation !== 'none')))
        || recorded.commandResults?.some((command) => command.state === 'completed') === true;
    }
    const interruption = recoveryInterruptionCode(error, nativeRuntime.signal);
    if (interruption) {
      for (const target of running) {
        target.execution = 'partial'; target.observation = 'unknown'; target.content = 'unknown';
        block(target, interruption);
        receipt.outputsMayHaveChanged = true;
      }
      throw error;
    }
    const code = errorCode(error, 'nativeRecoveryFailed');
    receipt.outputsMayHaveChanged = true;
    for (const { pluginId, platform } of nativeGroupTargets(group)) {
      const target = pair(plan, pluginId, agentForPlatform(platform))!;
      target.execution = 'failed'; block(target, code); }
  }
}

async function executePortableGroups(plan: RecoveryPlan, groups: readonly PortablePreparation[],
  nativeRuntime: RebuildCommandRuntime, progress: CheckedPortableProgress, jointChecked = false): Promise<void> {
  const { receipt } = plan;
  for (const prepared of groups) {
    let started = false;
    const onStart = () => {
      if (started) return;
      started = true;
      try { nativeRuntime.onInstallTargetState?.({ pluginId: prepared.options.selector,
        platform: 'generic', scope: plan.options.scope }, 'running'); }
      catch { /* Display callbacks don't control execution. */ }
    };
    const checkPrewrite = jointChecked ? () => recheckPortableRecovery(plan, [prepared], progress) : undefined;
    const agents: PortableAgent[] = [];
    for (const agent of prepared.options.agents) {
      if (pair(plan, prepared.options.selector, agent)!.blockers.length) continue;
      const outcomes: PortableExecutionTarget[] = prepared.targets.filter((entry) => entry.agent === agent).map((entry) => {
        const failed = progress.failed.find((failure) => failure.logicalIdentity === prepared.logicalIdentity
          && failure.outcome.physicalPath === entry.physicalPath && failure.outcome.expectedDigest === entry.expectedDigest
          && failure.outcome.providerPluginId === entry.providerPluginId);
        return failed ? { ...failed.outcome, agent } : { ...entry, execution: 'not-run', blockers: [] };
      });
      if (outcomes.some((entry) => entry.execution === 'failed')) {
        portableOutcomes(plan, prepared, agent, outcomes, []);
        continue;
      }
      agents.push(agent);
    }
    if (!agents.length) continue;
    let interruption: PortableInterruptedError | undefined;
    const result = await executePortableRecovery({ prepared, token: nativeRuntime.awHomeMutationToken!, authorizeUpdate: plan.options.yes,
      debugLogger: nativeRuntime.debugLogger,
      action: selectedAction(plan, prepared.options.selector, 'generic'), force: plan.options.force,
      targets: prepared.targets.filter((target) => agents.includes(target.agent)).map(({ skill, agent }) => ({ skill, agent })),
      progress, checkPrewrite, onStart,
      onOutputWriteEpoch: (before, after) => LockedPreparedExecution.acceptExecutingOutputWriteInputEpoch(
        nativeRuntime.nativeObservationBatch, nativeRuntime.awHomeMutationToken, before, after),
      admission: nativeRuntime.installAdmission, signal: nativeRuntime.signal }).catch((error) => {
      if (!(error instanceof PortableInterruptedError)) throw error;
      interruption = error;
      return error.result;
    });
    if (result.reviewProblem) receipt.blockers.push(result.reviewProblem);
    receipt.outputsMayHaveChanged ||= result.outputsMayHaveChanged;
    for (const agent of agents) {
      portableOutcomes(plan, prepared, agent, result.targets.filter((entry) => entry.agent === agent), result.globalBlockers);
      if (interruption && result.outputsMayHaveChanged) {
        const target = pair(plan, prepared.options.selector, agent)!;
        if (target.execution === 'failed') target.execution = 'partial';
      }
    }
    if (interruption) throw interruption.cause;
  }
}

/** The joint coordinator holds the write lock, checked this child against Review, and retained its native cleanup preparation. */
export function canExecuteCheckedScopedCleanup(child: RecoveryPlan, runtime: RebuildCommandRuntime): boolean {
  if (!runtime.awHomeMutationToken || child.command !== 'cleanup' || child.declaration || child.preferences
    || child.portableResidues.length > 0 || child.nativeGroups.length === 0) return false;
  return child.nativeGroups.every((group) => {
    const targets = nativeGroupTargets(group);
    return targets.length > 0
      && targets.every(({ pluginId, platform }) => !pair(child, pluginId, agentForPlatform(platform))?.blockers.length)
      && LockedPreparedExecution.hasCleanupGroup(runtime.nativeObservationBatch, runtime.awHomeMutationToken, group.preview.operationPlan);
  });
}

export async function executeCheckedScopedCleanup(child: RecoveryPlan, execution: {
  runtime: RebuildCommandRuntime; yes?: boolean; portableProgress: CheckedPortableProgress;
}): Promise<RecoveryReceipt> {
  if (!canExecuteCheckedScopedCleanup(child, execution.runtime)) {
    throw new Error('checkedScopedCleanupUnavailable');
  }
  const receipt = structuredClone(child.receipt);
  const plan = { ...child, receipt, runtime: { ...child.runtime, ...execution.runtime },
    options: { ...child.options, yes: execution.yes ?? child.options.yes } };
  if (receipt.nativeToolChanges?.length && plan.options.yes !== true) {
    receipt.blockers.push(diagnostic('nativeToolAuthorizationRequired'));
    return completeReceipt(receipt);
  }
  if (plan.blockExecution) return completeReceipt(receipt);
  const runtime = plan.runtime;
  try {
    for (const group of plan.nativeGroups) {
      await executeNativeGroup(plan, group, runtime);
    }
    await executePortableGroups(plan, plan.portableGroups, runtime, execution.portableProgress, true);
    return completeReceipt(receipt);
  } catch (error) {
    const code = recoveryInterruptionCode(error, runtime.signal);
    if (!code) throw error;
    receipt.blockers.push(diagnostic(code));
    throw new RecoveryInterruptedError(completeReceipt(receipt), error);
  }
}

async function executeStaticHealthyNoopTargets(
  plan: RecoveryPlan,
  runtime: RebuildCommandRuntime,
): Promise<void> {
  const entries = plan.staticHealthyNoopTargets;
  if (!entries?.length) return;
  const runWithBatch = async (batch: NativeObservationBatch): Promise<void> => {
    const platforms = [...new Set(entries.map((entry) => entry.platform))];
    const touched = new Set(entries.map((entry) => entry.pluginId));
    const inventoryErrors = new Map<PlatformName, RecoveryDiagnostic[]>();
    try {
      const inventory = await inventoryCatalogSourceReferences({
        cwd: plan.context.executionCwd,
        env: plan.context.env,
        scope: plan.options.scope,
        platforms,
        includeProjectAgentSkills: false,
        nativePathEvidencePlugins: touched,
      });
      for (const platform of platforms) {
        inventoryErrors.set(platform, inventory.errors.filter((error) =>
          inventoryBlocksPlatform(error, plan.options.scope, [platform])).map(inventoryRecoveryDiagnostic));
      }
    } catch (error) {
      const interruption = recoveryInterruptionCode(error, runtime.signal);
      if (interruption) throw error;
      for (const platform of platforms) inventoryErrors.set(platform, [diagnostic(errorCode(error, 'stateInventoryFailed'))]);
    }

    const boundGraph = plan.options.boundGraph;
    const entryByKey = new Map(entries.map((entry) => [providerKey(entry.platform, entry.scope, entry.pluginId), entry] as const));
    const orderedEntries: typeof entries[number][] = [];
    const visited = new Set<string>();
    const visitEntry = (entry: typeof entries[number]) => {
      const key = providerKey(entry.platform, entry.scope, entry.pluginId);
      if (visited.has(key)) return;
      visited.add(key);
      const node = boundGraph?.providers.get(key);
      for (const edge of node?.edges ?? []) {
        if (edge.kind !== 'bound') continue;
        const dep = entryByKey.get(edge.provider);
        if (dep) visitEntry(dep);
      }
      orderedEntries.push(entry);
    };
    for (const entry of entries) visitEntry(entry);

    const failedProviderReasons = new Map<string, string>();
    const hasFailedDependency = (entry: typeof entries[number]): string | undefined => {
      const seen = new Set<string>();
      const queue = [providerKey(entry.platform, entry.scope, entry.pluginId)];
      while (queue.length > 0) {
        const key = queue.pop()!;
        const node = boundGraph?.providers.get(key);
        for (const edge of node?.edges ?? []) {
          if (edge.kind !== 'bound' || seen.has(edge.provider)) continue;
          seen.add(edge.provider);
          const failureReason = failedProviderReasons.get(edge.provider);
          if (failureReason) return failureReason;
          queue.push(edge.provider);
        }
      }
      return undefined;
    };

    for (const entry of orderedEntries) {
      runtime.signal?.throwIfAborted();
      const target = pair(plan, entry.pluginId, entry.platform);
      const entryProviderKey = providerKey(entry.platform, entry.scope, entry.pluginId);
      if (!target) continue;
      if (target.blockers.length > 0) {
        failedProviderReasons.set(
          entryProviderKey,
          target.blockers.some((item) => item.code === 'commandPackageProviderNotSatisfied')
            ? 'commandPackageProviderNotSatisfied'
            : 'dependencyApplyFailed',
        );
        continue;
      }
      const targetIdentity = {
        pluginId: entry.pluginId,
        pluginName: parsePluginId(entry.pluginId).pluginName,
        pluginVersion: target.expectedVersion ?? '0.0.0',
        platform: entry.platform,
        scope: entry.scope,
        cwd: plan.context.executionCwd,
      };
      const upstreamFailure = hasFailedDependency(entry);
      if (upstreamFailure) {
        target.execution = 'not-run';
        target.observation = 'unknown';
        target.content = 'unknown';
        block(target, upstreamFailure);
        failedProviderReasons.set(entryProviderKey, upstreamFailure);
        runtime.nativeTargetExecution?.blocked?.(targetIdentity, upstreamFailure);
        try {
          runtime.onInstallTargetState?.({ pluginId: entry.pluginId, platform: entry.platform, scope: entry.scope }, 'skipped', upstreamFailure);
        } catch { /* Display callbacks don't control execution. */ }
        continue;
      }
      try {
        runtime.onInstallTargetState?.({ pluginId: entry.pluginId, platform: entry.platform, scope: entry.scope }, 'running');
      } catch { /* Display callbacks don't control execution. */ }
      try {
        const issues = inventoryErrors.get(entry.platform);
        if (issues?.length) {
          target.execution = 'failed';
          target.observation = 'unknown';
          target.content = 'unknown';
          target.blockers.push(...issues);
          failedProviderReasons.set(entryProviderKey, 'dependencyApplyFailed');
          runtime.nativeTargetExecution?.blocked?.(targetIdentity, issues[0]!.code);
          continue;
        }
        const adapter = getAgentPluginAdapter(entry.platform);
        const executionCtx = {
          ...batch.readContextFor(entry.platform, 'execution', {
            cwd: plan.context.executionCwd,
            env: plan.context.env,
            signal: runtime.signal,
            runner: runtime.nativeCliRunner,
          }),
          cwd: plan.context.executionCwd,
        };
        const neutralCwd = await executionCtx.nativeQuerySession!.userCwd(plan.context.env, entry.platform === 'grok');
        const discoveryCwd = entry.platform === 'pi' && entry.scope === 'project'
          && resolvePlatformConfigRoot(entry.platform, executionCtx) !== resolvePlatformConfigRoot(entry.platform, { ...executionCtx, cwd: neutralCwd })
          ? executionCtx.cwd : neutralCwd;
        const liveDiscovery = await adapter.discover({ ...executionCtx, cwd: discoveryCwd });
        const liveProducts = liveDiscovery.installations
          .map((product) => ({
            id: product.id,
            product: product.product,
            version: product.version,
            availability: product.availability,
            entry: product.entry,
          }))
          .sort((left, right) => left.id.localeCompare(right.id));
        const discoveryMatches = liveDiscovery.availability === 'available'
          && liveDiscovery.diagnostics.every((item) => item.code === 'appDiscoveryUnverified')
          && JSON.stringify(liveProducts) === JSON.stringify(entry.clientProducts);
        const verifiedObservations: NonNullable<RecoveryTarget['deploymentObservations']> = [];
        let stale = !discoveryMatches;
        for (const binding of entry.bindings) {
          if (stale) break;
          runtime.signal?.throwIfAborted();
          const expected = entry.expectedDeployments[binding.id];
          if (!expected) { stale = true; break; }
          const live = await adapter.inspect(executionCtx, binding);
          const layout = await getDeploymentLayout(executionCtx, binding);
          const component = deploymentPackageComponent(binding, layout);
          const marker = await readSkillOwnerMarker({
            skillRoot: layout.packageRoot,
            allowedRoot: component.allowedRoot,
            expectedIdentity: component.identity,
          });
          const projection = marker?.nativeProjection;
          const contentDigest = projection
            ? live.packageContentDigest ?? await readPlatformPackageContentDigest(layout.packageRoot)
            : undefined;
          const intact = Boolean(
            projection?.preparation === 'complete'
            && contentDigest
            && identityDigest(projection.physicalIdentity) === identityDigest(layout.physicalIdentity)
            && projection.contentDigest === contentDigest,
          );
          live.packageIntegrity = intact ? 'intact' : 'unverifiable';
          if (intact && contentDigest && !live.packageContentDigest) {
            live.packageContentDigest = contentDigest;
          }
          if (intact && projection?.inputDigest) {
            live.packageInputDigest = projection.inputDigest;
          }
          const registrationOk = live.registration === 'present' || live.registration === 'not-applicable';
          const scopeRegistrationOk = live.scopeRegistration === undefined
            || live.scopeRegistration === 'present'
            || live.scopeRegistration === 'not-applicable';
          const nativePackageOk = live.nativePackage === undefined
            || (live.nativePackage === 'present' && live.nativePackageIntegrity === 'intact');
          const isAdvisoryDiagnostic = (code: string): boolean =>
            (binding.route === 'opencode-directory' && code === 'opencodeNativeObservationRequired')
            || code === INVOCATION_POLICY_NOT_APPLIED;
          const requiredActivation = requiredDeploymentActivation(binding, live);
          const activationOk = live.configuration?.activation !== 'disabled'
            && live.configuration?.activation !== 'unknown'
            && (requiredActivation === 'enabled' || requiredActivation === 'not-applicable');
          let permissionsOk = true;
          if (expected.permissions) {
            if (expected.permissions.kind === 'host-permissions') {
              const permResult = await inspectHostPermissionDelivery(
                executionCtx,
                binding,
                [...expected.permissions.claims],
                live.grokScopeAuthorization,
              );
              if (permResult?.content === 'satisfied') {
                const { locator } = permissionComponent(
                  binding,
                  expected.permissions.settingsPath,
                  expected.permissions.policyKey,
                );
                const livePermDigest = await permissionOwnerContentDigest(executionCtx, locator).catch(() => undefined);
                permissionsOk = livePermDigest === expected.permissions.contentDigest;
              } else {
                permissionsOk = false;
              }
              if (permissionsOk) live.permissionsVerified = true;
            } else if (expected.permissions.kind === 'claude-permissions') {
              permissionsOk = await verifyClaudePermissionDelivery(
                expected.permissions.settingsPath,
                expected.permissions.ownerKey,
                expected.permissions.desired,
              );
            } else if (expected.permissions.kind === 'claude-permissions-absent') {
              permissionsOk = await verifyClaudePermissionAbsent(
                expected.permissions.settingsPath,
                expected.permissions.ownerKey,
              );
            } else if (expected.permissions.kind === 'codex-rules') {
              permissionsOk = await verifyCodexPermissionDelivery(
                binding,
                expected.permissions.rulesDir,
                expected.permissions.policyKey,
                expected.permissions.files,
              );
            }
          }
          let supplementOk = true;
          if (expected.supplement) {
            const suppResult = await inspectPlatformSupplementState(
              executionCtx,
              binding,
              expected.supplement.inputDigest,
            );
            supplementOk = Boolean(
              suppResult
              && suppResult.inputMatches
              && suppResult.outputDigest === expected.supplement.outputDigest
              && JSON.stringify([...suppResult.fileNames].sort()) === JSON.stringify([...expected.supplement.fileNames].sort())
              && suppResult.components.every((component) => component.presence === 'present' && component.reasonCodes.length === 0),
            );
            if (supplementOk && expected.supplement.supplementRoot && expected.supplement.physicalKey) {
              supplementOk = await verifySupplementDirectoryClean(
                binding,
                expected.supplement.supplementRoot,
                expected.supplement.physicalKey,
                expected.supplement.fileNames,
              );
            }
            if (supplementOk && suppResult) {
              for (const component of suppResult.components) {
                if (!live.components.some((existing) => existing.id === component.id)) {
                  live.components.push(component);
                }
              }
              const supplementUnit = layout.renderUnits.find((unit) => unit.output === 'supplement');
              if (supplementUnit) {
                const hasComponents = suppResult.components.length > 0;
                live.supplements = [{
                  physicalKey: supplementUnit.physicalKey,
                  kind: supplementUnit.kinds.includes('agent') ? 'agent' : 'instruction',
                  scope: supplementUnit.renderScope.kind,
                  presence: hasComponents ? 'present' : 'absent',
                  ownership: hasComponents ? 'aw' : 'absent',
                  integrity: hasComponents ? 'intact' : 'not-applicable',
                }];
              }
            }
          } else if (expected.cleanSupplementDir) {
            supplementOk = await verifySupplementDirectoryClean(
              binding,
              expected.cleanSupplementDir.supplementRoot,
              expected.cleanSupplementDir.physicalKey,
              [],
            );
          }
          const matchesReviewed = Boolean(
            live.ownership === 'aw'
            && live.package === 'present'
            && intact
            && registrationOk
            && scopeRegistrationOk
            && nativePackageOk
            && activationOk
            && permissionsOk
            && supplementOk
            && live.antigravityLegacyProjectPackage === undefined
            && live.diagnostics.every((item) => isAdvisoryDiagnostic(item.code))
            && contentDigest === expected.packageContentDigest
            && projection?.inputDigest === expected.packageInputDigest
            && live.packageVersion === expected.packageVersion
            && live.nativePackageContentDigest === expected.nativePackageContentDigest
            && (live.nativePackageContentDigest === undefined || live.nativePackageContentDigest === contentDigest),
          );
          if (!matchesReviewed) { stale = true; break; }
          verifiedObservations.push({ bindingId: binding.id, products: binding.consumers, after: live });
        }
        if (stale) {
          target.execution = 'failed';
          target.observation = 'unknown';
          target.content = 'unknown';
          block(target, 'operationPlanStale');
          failedProviderReasons.set(entryProviderKey, 'dependencyApplyFailed');
          runtime.nativeTargetExecution?.blocked?.(targetIdentity, 'operationPlanStale');
          continue;
        }
        if (runtime.nativeTargetExecution?.beforeApply
          && (runtime.nativeTargetExecution.produces?.(targetIdentity) ?? true)) {
          const cmdResults = await runtime.nativeTargetExecution.beforeApply(targetIdentity);
          if (cmdResults.length > 0) {
            plan.receipt.commandResults = [...new Map([
              ...(plan.receipt.commandResults ?? []),
              ...cmdResults,
            ].map((item) => [item.packageId, item])).values()];
          }
          const cmdFailures = cmdResults.filter((item) => !commandPackageProviderSatisfied(item));
          if (cmdFailures.length > 0) {
            for (const failure of cmdFailures) {
              for (const err of failure.errors) block(target, err.code);
              if (failure.errors.length === 0) block(target, 'managedCommandRecoveryFailed');
            }
            target.execution = 'failed';
            target.observation = 'unknown';
            target.content = 'unknown';
            failedProviderReasons.set(entryProviderKey, 'commandPackageProviderNotSatisfied');
            continue;
          }
        }
        {
          const parsed = parsePluginId(entry.pluginId);
          target.execution = 'no-op';
          target.observation = 'verified';
          target.content = 'satisfied';
          target.satisfaction = 'installed';
          target.deploymentObservations = verifiedObservations;
          target.deploymentReceipts = verifiedObservations.map((obs) => ({
            bindingId: obs.bindingId,
            effects: [],
            after: obs.after,
            unmet: [],
            reload: 'none' as const,
            diagnostics: [...obs.after.diagnostics],
            products: obs.products,
          }));
          const installedIds = [...new Set(verifiedObservations.flatMap((obs) =>
            obs.after.components
              .filter((component) => component.presence === 'present' && component.reasonCodes.length === 0)
              .map((component) => component.id)))];
          target.installedComponentIds = installedIds;
          target.installedComponentCount = installedIds.length;
          target.backend = {
            ok: true,
            command: 'sync',
            receiptSchemaVersion: 6,
            overallState: 'succeeded',
            changes: [],
            targetResults: [{
              target: {
                pluginName: parsed.pluginName,
                pluginId: entry.pluginId,
                ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
                platform: entry.platform,
                scope: entry.scope,
              },
              action: 'sync',
              state: 'completed',
              relation: target.relation === 'dependency' ? 'dependency' : 'requested',
              requiredBy: [...target.requiredBy],
              changes: [],
              recoveryActions: [],
              cleanupAttempted: false,
              actions: [{ name: 'preflight.inspect', status: 'succeeded' }],
              removed: [],
              absent: [],
              residual: [],
              quarantined: [],
              failures: [],
            }],
            warnings: [],
            recoveryActions: [],
            errors: [],
          };
        }
      } catch (error) {
        const interruption = recoveryInterruptionCode(error, runtime.signal);
        if (interruption) throw error;
        target.execution = 'failed';
        target.observation = 'unknown';
        target.content = 'unknown';
        const code = errorCode(error, 'operationPlanStale');
        block(target, code);
        failedProviderReasons.set(entryProviderKey, 'dependencyApplyFailed');
        runtime.nativeTargetExecution?.blocked?.(targetIdentity, code);
      } finally {
        try {
          runtime.onInstallTargetState?.({ pluginId: entry.pluginId, platform: entry.platform, scope: entry.scope },
            target.blockers.length ? 'failed' : 'unchanged', target.blockers[0]?.code);
        } catch { /* Display callbacks don't control execution. */ }
      }
    }
  };

  const existingBatch = runtime.nativeObservationBatch;
  if (existingBatch) {
    if (existingBatch.phase !== 'locked-execution') {
      for (const entry of entries) {
        const target = pair(plan, entry.pluginId, entry.platform);
        if (!target || target.blockers.length > 0) continue;
        target.execution = 'failed';
        target.observation = 'unknown';
        target.content = 'unknown';
        block(target, 'operationPlanStale');
      }
      return;
    }
    await runWithBatch(existingBatch);
    return;
  }
  await withNativeObservationBatch({
    phase: 'locked-execution',
    mutationToken: runtime.awHomeMutationToken,
    runner: runtime.nativeCliRunner,
    signal: runtime.signal,
    debugLogger: runtime.debugLogger,
  }, runWithBatch);
}

/** The joint coordinator holds the write lock and has checked this complete child against Review. */
export async function executeCheckedScopedInstall(child: RecoveryPlan, execution: {
  runtime: RebuildCommandRuntime; yes?: boolean; pluginIds?: readonly string[]; portableProgress: CheckedPortableProgress;
}): Promise<RecoveryReceipt> {
  if (!execution.runtime.awHomeMutationToken || child.command !== 'sync' && child.command !== 'reinstall') {
    throw new Error('checkedScopedInstallUnavailable');
  }
  const selected = (pluginId: string) => !execution.pluginIds || execution.pluginIds.includes(pluginId);
  const receipt = structuredClone({ ...child.receipt,
    targetResults: child.receipt.targetResults.filter((target) => selected(target.pluginId)),
    requestedRoots: child.receipt.requestedRoots.filter(selected),
  });
  const plan = { ...child, receipt, runtime: { ...child.runtime, ...execution.runtime }, options: { ...child.options, yes: execution.yes ?? child.options.yes } };
  if (receipt.nativeToolChanges?.length && plan.options.yes !== true) {
    receipt.blockers.push(diagnostic('nativeToolAuthorizationRequired'));
    return completeReceipt(receipt);
  }
  if (plan.blockExecution) return completeReceipt(receipt);
  const runtime = plan.runtime;
  try {
    await executeStaticHealthyNoopTargets(plan, runtime);
    for (const group of plan.nativeGroups) {
      const targets = nativeGroupTargets(group);
      const blocked = new Map<string, string>();
      for (const { pluginId, platform } of targets) {
        const code = pair(plan, pluginId, platform)?.blockers[0]?.code;
        if (code) blocked.set([pluginId, platform, plan.options.scope].join('\0'), code);
      }
      if (blocked.size === targets.length) continue;
      await executeNativeGroup(plan, group, { ...runtime, nativeInstallBlockers: blocked });
    }
    await executePortableGroups(plan, plan.portableGroups.filter((group) => selected(group.options.selector)), runtime, execution.portableProgress, true);
    return completeReceipt(receipt);
  } catch (error) {
    const code = recoveryInterruptionCode(error, runtime.signal);
    if (!code) throw error;
    receipt.blockers.push(diagnostic(code));
    throw new RecoveryInterruptedError(completeReceipt(receipt), error);
  }
}

/** A confirmed Project publication may change only its retained shared package's bytes. */
function matchesCodexCleanupAfterProjectPublication(reviewed: RebuildCommandResult, current: RebuildCommandResult,
  migrations: RebuildCommandRuntime['codexActivationMigrations']): boolean {
  const previous = reviewed.operationPlan;
  const next = current.operationPlan;
  const oldCleanup = reviewed.offlineCleanupPlans?.[0];
  const liveCleanup = current.offlineCleanupPlans?.[0];
  if (!previous || !next || !oldCleanup || !liveCleanup || reviewed.offlineCleanupPlans?.length !== 1
    || current.offlineCleanupPlans?.length !== 1 || oldCleanup.platform !== 'codex' || oldCleanup.scope !== 'user') return false;
  const migration = migrations?.get(oldCleanup.pluginId);
  if (migration?.kind !== 'deactivate-user' || !migration.replacementPackageDigest) return false;
  const oldPlan = previous.deploymentPlans?.find((plan) => plan.binding.id === migration.bindingId);
  const livePlan = next.deploymentPlans?.find((plan) => plan.binding.id === migration.bindingId);
  if (!oldPlan || !livePlan) return false;
  const { packageRoot } = oldPlan.evidence.layout;
  const isPackage = (slot: typeof oldPlan.evidence.ownership[number]) =>
    slot.component.kind === 'owned-directory' && slot.component.path === packageRoot
    && slot.physicalKey === oldPlan.binding.physicalKey && slot.state === 'present';
  const oldPackage = oldPlan.evidence.ownership.find(isPackage);
  const livePackage = livePlan.evidence.ownership.find(isPackage);
  if (!oldPackage?.contentDigest || livePackage?.contentDigest !== migration.replacementPackageDigest) return false;
  const actions = liveCleanup.plan.actions.map((action) => {
    if (action.target !== packageRoot || action.recoveryCandidate?.binding.physicalKey !== oldPlan.binding.physicalKey) return action;
    const prior = oldCleanup.plan.actions.find((entry) => entry.target === action.target);
    return { ...action, pathEvidence: prior?.pathEvidence };
  });
  if (JSON.stringify({ ...liveCleanup, plan: { ...liveCleanup.plan, actions }, planDigest: oldCleanup.planDigest,
    targetFingerprint: oldCleanup.targetFingerprint }) !== JSON.stringify(oldCleanup)) return false;
  return createOperationPlan({ ...next,
    actions: next.actions.map((action) => action.kind === 'removeOwnedArtifact' && action.ownerFingerprint === liveCleanup.targetFingerprint
      ? { ...action, ownerFingerprint: oldCleanup.targetFingerprint } : action),
    evidence: { ...next.evidence, targetOwnerFingerprints: next.evidence.targetOwnerFingerprints.map((owner) =>
      owner.fingerprint === liveCleanup.targetFingerprint ? { ...owner, fingerprint: oldCleanup.targetFingerprint } : owner) },
    deploymentPlans: next.deploymentPlans?.map((plan) => plan === livePlan ? { ...plan, evidence: { ...plan.evidence,
      ownership: plan.evidence.ownership.map((slot) => slot === livePackage ? { ...slot, contentDigest: oldPackage.contentDigest } : slot),
    }} : plan),
  }).planFingerprint === previous.planFingerprint;
}

export async function executeScopedRecovery(plan: RecoveryPlan,
  execution: { yes?: boolean; runtime?: RebuildCommandRuntime; portableProgress?: CheckedPortableProgress } = {}): Promise<RecoveryReceipt> {
  if (plan.sourceRefreshes.length > 0) {
    const receipt = structuredClone(plan.receipt);
    receipt.blockers.push(diagnostic('sourceRefreshConfirmationRequired'));
    await plan.context.dispose();
    return completeReceipt(receipt);
  }
  const receipt = structuredClone(plan.receipt);
  plan = { ...plan, receipt, options: { ...plan.options, yes: execution.yes ?? plan.options.yes },
    runtime: { ...plan.runtime, ...execution.runtime } };
  try {
  if (receipt.nativeToolChanges?.length && plan.options.yes !== true) {
    receipt.blockers.push(diagnostic('nativeToolAuthorizationRequired'));
    return completeReceipt(receipt);
  }
  const freshContext = await createScopeContext({ scope: plan.options.scope,
    cwd: plan.context.callerCwd, env: plan.options.env });
  const environmentStable = freshContext.awHome === plan.context.awHome
    && freshContext.generationRoot === plan.context.generationRoot
    && freshContext.projectKey === plan.context.projectKey
    && JSON.stringify(freshContext.targetHomes) === JSON.stringify(plan.context.targetHomes);
  await freshContext.dispose();
  const executionCwdStable = plan.options.scope !== 'user'
    || await assertNeutralAncestorChain(plan.context.executionCwd)
      .then((value) => value === plan.context.executionCwd, () => false);
  if (!environmentStable || !executionCwdStable) {
    receipt.blockers.push(diagnostic('operationReviewStale'));
    return completeReceipt(receipt);
  }
  return await withAwHomeMutationLock({ env: plan.options.env, token: plan.runtime.awHomeMutationToken,
    onContention: (status) => {
      if (plan.runtime?.directCli && plan.runtime.reporter) reportCliPhase(plan.runtime.reporter, 'wait-lock', status);
    },
    action: async (token) => {
      const catalogReadScope = new CatalogPreparationReadScope({ env: plan.context.env, signal: plan.runtime.signal });
      const reviewedCatalog = plan.options.catalogOperationContext;
      let catalogOperationContext = reviewedCatalog;
      if (plan.command !== 'cleanup' && reviewedCatalog) {
        try {
          catalogOperationContext = await catalogReadScope.rebind(reviewedCatalog);
        } catch (error) {
          return blockScopedRecoveryBeforeExecution(receipt, catalogRecheckDiagnostic(error, plan.runtime.signal));
        }
      }
      const [actualIntent, current] = await Promise.all([
        observeIntent(plan.options),
        plan.command === 'cleanup' && !plan.options.demandOverride ? readOfflineCleanupInputs(plan.options)
          : readDemand({ ...plan.options, catalogReadScope, catalogOperationContext, signal: plan.runtime.signal, preferences: undefined,
          ...(plan.declaration || plan.options.demandOverride ? { intent: plan.demand.intent } : {}) }),
      ]);
      if (plan.command !== 'cleanup' && current.errors.some((entry) => entry.code === 'catalogReadFailed')) {
        return blockScopedRecoveryBeforeExecution(receipt, catalogRecheckDiagnostic(undefined, plan.runtime.signal));
      }
      const catalogStable = plan.command === 'cleanup'
        ? current.catalogOperationContext?.generationSetDigest === plan.demand.catalogOperationContext?.generationSetDigest
        : catalogOperationBindingsMatch(plan.demand.catalogOperationContext, current.catalogOperationContext);
      if (intentEvidence(actualIntent) !== plan.originalIntent || preferenceEvidence(current) !== plan.preferencesEvidence || !catalogStable) {
        return blockScopedRecoveryBeforeExecution(receipt, diagnostic('operationReviewStale'));
      }
      const nativeRuntime = { ...plan.runtime, awHomeMutationToken: token,
        managedCommandProducerCache: plan.runtime.managedCommandProducerCache
          ?? new Map<string, Promise<CommandProducerResult>>() };
      // The lock has supplied fresh, bound Active evidence. Reuse it only for
      // this recheck, not the subsequent writers or their prewrite checks.
      const checkedPlan = { ...plan, demand: { ...plan.demand, catalogOperationContext: current.catalogOperationContext } };
      // Freeze every backend before the first declaration or output write.
      const recheckedGroups = await readNativeGroups(plan.nativeGroups, async (group) => {
        const targets = nativeGroupTargets(group);
        const executable = targets.filter(({ pluginId, platform }) =>
          !pair(plan, pluginId, agentForPlatform(platform))!.blockers.length);
        if (!executable.length) return;
        const checked = await nativeOperation(checkedPlan, group.pluginIds, group.platform, true,
          nativeRuntime, group.command, targets, catalogReadScope);
        if (checked.operationPlan?.planFingerprint !== group.preview.operationPlan?.planFingerprint
          && !matchesCodexCleanupAfterProjectPublication(group.preview, checked, nativeRuntime.codexActivationMigrations)) return 'stale' as const;
        const selection = nativeTargetSelection(executable);
        const preview = executable.length === targets.length ? checked
          : await nativeOperation(checkedPlan, selection.pluginIds, selection.platform, true,
              nativeRuntime, group.command, executable, catalogReadScope);
        return { ...group, ...selection, preview };
      }, nativeRuntime.signal);
      if (recheckedGroups.includes('stale')) {
        receipt.blockers.push(diagnostic('operationReviewStale'));
        return completeReceipt(receipt);
      }
      const executableNativeGroups = recheckedGroups.filter((group) => group !== undefined && group !== 'stale');
      const portableProgress = execution.portableProgress ?? { completed: [], failed: [] };
      const portableBlocker = await recheckPortableRecovery(plan, plan.portableGroups, portableProgress, catalogReadScope);
      if (portableBlocker) {
        receipt.blockers.push(portableBlocker);
        return completeReceipt(receipt);
      }
      for (const residue of plan.portableResidues) {
        const checked = await inspectPortableResidue({ scope: plan.options.scope, context: plan.context,
          selector: residue.pluginId, env: plan.options.env, agents: residue.agents.filter(isPortableAgent),
          retainedTargets: residue.retainedTargets }).catch(() => undefined);
        if (!checked || JSON.stringify(checked) !== JSON.stringify(residue.observation)) {
          receipt.blockers.push(diagnostic('operationReviewStale'));
          return completeReceipt(receipt);
        }
      }
      if (plan.declaration) {
        const declared = await addRequirements({ ...plan.options, selectors: plan.declaration, token });
        receipt.declarationChanged = declared.changed;
        receipt.blockers.push(...declared.errors);
        plan.blockExecution ||= declared.errors.length > 0;
        const intent = await observeIntent(plan.options);
        receipt.intent = { ...receipt.intent, state: intent.state, ...('digest' in intent ? { digest: intent.digest } : {}) };
      }
      if (plan.blockExecution) return completeReceipt(receipt);
      if (plan.preferences) {
        try {
          const saved = await writePreferences({ ...plan.options, token }, plan.preferences);
          receipt.preferencesChanged = saved.changed;
        } catch (error) {
          receipt.blockers.push(diagnostic(errorCode(error, 'deploymentPreferencesWriteFailed')));
          return completeReceipt(receipt);
        }
      }
      await executeStaticHealthyNoopTargets(plan, nativeRuntime);
      for (const group of executableNativeGroups) await executeNativeGroup(plan, group, nativeRuntime);
      await executePortableGroups(plan, plan.portableGroups, nativeRuntime, portableProgress);
      for (const { kind, pluginId, observation } of plan.portableResidues) {
        if (kind !== 'cleanup') continue;
        if (observation.state === 'absent') continue;
        const targets = receipt.targetResults.filter((target) => target.pluginId === pluginId
          && (observation.targets.some((entry) => entry.agent === target.agent)
            || (observation.unknownAgents?.some((item) => item === target.agent)
              ?? (observation.blockers.length > 0))));
        for (const target of targets) {
          block(target, isPortableAgent(target.agent) && observation.unknownAgents?.some((item) => item === target.agent)
            || !observation.targets.some((entry) => entry.agent === target.agent)
              ? 'portableObservationFailed' : 'backend-action-unsupported');
          if (target.execution === 'applied') target.execution = 'partial';
          target.backend = { ...(target.delivery?.kind === 'native' ? { native: target.backend } : { portable: target.backend }), portableRemaining: {
            state: observation.state, targets: observation.targets.map(({ skill, agent, physicalPath }) =>
              ({ skill, agent, physicalPath: displayPortablePath(plan, physicalPath) })),
          } };
          recordPortableRecoveryLocations(target, observation.targets.filter((entry) => entry.agent === target.agent));
        }
      }
      if (receipt.declarationChanged) {
        const intent = await observeIntent(plan.options);
        receipt.intent = { state: intent.state, ...('digest' in intent ? { digest: intent.digest } : {}),
          roots: intent.state === 'valid' ? intent.value.roots.map((root) => root.pluginId) : null };
      }
      return completeReceipt(receipt);
    } });
  } catch (error) {
    const code = recoveryInterruptionCode(error, plan.runtime.signal);
    if (!code) throw error;
    receipt.blockers.push(diagnostic(code));
    for (const target of receipt.targetResults) if (target.execution === 'not-run') block(target, code);
    throw new RecoveryInterruptedError(completeReceipt(receipt), error);
  } finally {
    await plan.context.dispose();
  }
}
