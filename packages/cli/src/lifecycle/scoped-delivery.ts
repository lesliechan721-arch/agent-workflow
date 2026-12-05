import { describeNativeToolClosure } from '../utils/native-tool-review.js';
import path from 'node:path';
import { providerKey } from './bound-graph.js';
import { deriveReceiptRecoveryFrontier, formatRecoveryFrontier } from './recovery-advisor.js';
import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import { CatalogSourceInventoryIncompleteError } from '../utils/catalog-source-references.js';
import { inventoryRecoveryDiagnostic } from '../utils/inventory-recovery-diagnostic.js';
import type { CommandProducerResult, PlatformName, PlatformSelection, ReceiptTargetResult, Scope } from '../types.js';
import { commandPackageProviderSatisfied } from '../commands/lifecycle-command-package.js';
import { refreshSealedNativePreview, runRebuildCommand } from '../commands/rebuild-command.js';
import { createOperationPlan } from '../commands/operation-plan.js';
import type {
  PreApplyAuthorizationTarget,
  RebuildCommandResult,
  RebuildCommandRuntime,
} from '../commands/rebuild-command.js';
import { buildRebuildReceiptJson } from '../output/command-receipt.js';
import { reportCliPhase } from '../output/model.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import {
  bindNativeCliRunnerSignal,
  getDefaultNativeCliRunner,
  prepareNativeCliExecution,
} from '../utils/native-cli.js';
import { portableRecoveryLayout } from '../portable/recovery-layout.js';
import type { PortableAgent } from '../portable/recovery-layout.js';
import {
  canonicalizePathThroughExistingAncestor,
  resolveClaudeProjectKey,
  resolveCodexProjectKey,
} from '../utils/state-paths.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import {
  CatalogPreparationReadScope,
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
  unobservedPortableTarget,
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
import type { RecoveryDiagnostic, RecoveryReceipt, RecoveryTarget } from '../recovery/receipt.js';
import { createEmptyNativeDemandView } from '../utils/native-demand.js';
import { resolvePluginMetaDependencyClosure } from '../utils/plugin-dependencies.js';
import { runPreApplyScript } from '../utils/plugin-scripts.js';
import { readSafeOperationError } from '../utils/safe-operation-diagnostic.js';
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
  RecoveryOptions,
  NativeTarget,
  NativeGroup,
  Footprint,
  RecoverySourceRefresh,
  RecoveryPlan,
} from './operation-types.js';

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
  return [...new Set(selectors.map((selector) => {
    const parsed = parsePluginId(selector);
    const matches = roots.filter((id) => parsed.sourceId ? id === selector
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
    const matchesTarget = (entry: ReceiptTargetResult) => entry.target.pluginId === pluginId
      && entry.target.platform === platform && entry.target.scope === plan.options.scope;
    const backendTargets = result.targetResults.filter(matchesTarget);
    const rebuildTargets = result.rebuildResults.filter((entry) => entry.target.pluginId === pluginId
      && entry.target.platform === platform && entry.target.scope === plan.options.scope);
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
      const succeeded = commandFailures.length === 0 && backendTargets.length > 0
        && backendTargets.every((entry) => entry.state === 'completed');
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
          && result.rebuildResults.filter((entry) => entry.target.pluginId === pluginId && entry.target.platform === platform
            && entry.target.scope === plan.options.scope).every((entry) => !entry.cleanupAttempted && entry.actions.length === 0);
        target.execution = blockedByDependency ? 'not-run'
          : changed || backendTargets.some((entry) => entry.state === 'completed') ? 'partial' : 'failed';
      }
      plan.receipt.outputsMayHaveChanged ||= changed;
      if (succeeded && (plan.command === 'cleanup' || plan.command === 'uninstall')) {
        const completed = result.rebuildResults.filter((entry) => entry.target.pluginId === pluginId
          && entry.target.platform === platform && entry.target.scope === plan.options.scope);
        const footprints = result.nativeFootprints?.filter((entry) => entry.pluginId === pluginId
          && entry.platform === platform && entry.scope === plan.options.scope);
        const absent = completed.length > 0 && footprints !== undefined && footprints.length > 0
          && footprints.every((entry) => !entry.shared)
          && completed.every((entry) => entry.status === 'succeeded' && entry.cleanupAttempted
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
    group.preview = previews[index]!;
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

function portablePluginClosure(plan: RecoveryPlan, prepared: PortablePreparation) {
  const bound = boundPortableClosure(plan.options, prepared.options.selector);
  if (bound) return bound.plugins;
  const { sourceId, pluginName } = parsePluginId(prepared.options.selector);
  return resolvePluginMetaDependencyClosure(plan.demand.plugins.filter((plugin) => plugin.sourceId === sourceId), [pluginName!])
    .filter((plugin) => plugin.manifest.kind !== 'command' && !prepared.options.excludedPluginIds?.includes(plugin.pluginId!));
}

function isHealthyPortableProvider(group: PortablePreparation): boolean {
  return !group.blockers.length && group.unmet.every(isDeliveryCapabilityGap)
    && (group.intentionalEmpty || group.unmet.length > 0 || group.targets.length > 0)
    && group.targets.every((target) => target.disposition === 'write' && target.ownership === 'aw'
      && target.observation === 'satisfied' && target.installedDigest === target.expectedDigest);
}

/** Old config may hide the hooks a subsequent valid mutation must authorize. */
export function isPortableConfigRepairBlocker(entry: RecoveryDiagnostic): boolean {
  return entry.code === 'requiredConfigMissing' && entry.detail?.reasonCode === 'missingRequired'
    || entry.code === 'configInvalid' && (entry.detail?.reasonCode === 'invalidConfig' || entry.detail?.reasonCode === 'configReadFailed');
}

export function collectPortablePreApplyAuthorization(plan: RecoveryPlan, configRepair = false): PreApplyAuthorizationTarget[] {
  if (plan.command === 'cleanup' || plan.command === 'uninstall') return [];
  const authorization = new Map<string, PreApplyAuthorizationTarget>();
  const verifiedProviders = new Set(plan.portableGroups.filter((group) =>
    plan.options.inheritedPortableProviderIds?.includes(group.options.selector) && isHealthyPortableProvider(group))
    .map((group) => group.options.selector));
  for (const prepared of plan.portableGroups) {
    for (const plugin of portablePluginClosure(plan, prepared)) {
      if (!plugin.manifest.scripts?.preApply || verifiedProviders.has(plugin.pluginId!)) continue;
      for (const platform of prepared.options.agents) {
        const blockers = pair(plan, prepared.options.selector, platform)?.blockers ?? [];
        if (blockers.length && !(configRepair && blockers.every(isPortableConfigRepairBlocker))) continue;
        const target: PreApplyAuthorizationTarget = {
          pluginId: plugin.pluginId!, pluginName: plugin.manifest.name,
          sourceId: plugin.sourceId!, sourceIdentity: plugin.sourceIdentity!,
          platform, scope: plan.options.scope,
          relation: plugin.pluginId === prepared.options.selector ? 'requested'
            : plan.demand.plugins.find((entry) => entry.pluginId === prepared.options.selector)?.manifest.dependencies?.includes(plugin.manifest.name)
              ? 'direct' : 'transitive',
        };
        authorization.set([target.pluginId, target.platform, target.scope].join('\0'), target);
      }
    }
  }
  return [...authorization.values()];
}

function preparePortablePreApplyAuthorization(plan: RecoveryPlan): void {
  if (plan.command === 'cleanup' || plan.command === 'uninstall') return;
  plan.preApplyAuthorization = collectPortablePreApplyAuthorization(plan);
  plan.changes.push(...plan.preApplyAuthorization.map((target) =>
    `运行插件 preApply 脚本：${target.pluginId} / ${target.platform} / ${target.scope}。`));
}

async function executePortablePreApply(plan: RecoveryPlan, prepared: PortablePreparation,
  agent: PortableAgent, runtime: RebuildCommandRuntime): Promise<string | undefined> {
  if (prepared.mode === 'cleanup' || plan.command === 'cleanup' || plan.command === 'uninstall') return;
  const plugins = portablePluginClosure(plan, prepared);
  const required = plan.preApplyAuthorization?.filter((target) => target.platform === agent
    && plugins.some((plugin) => plugin.pluginId === target.pluginId)) ?? [];
  return executePreApplyAuthorization(plan, required, runtime);
}

async function executePreApplyAuthorization(plan: RecoveryPlan, required: readonly PreApplyAuthorizationTarget[],
  runtime: RebuildCommandRuntime): Promise<string | undefined> {
  if (!required.length) return;
  if (plan.options.yes !== true && runtime.preApplyConfirmed !== true) return 'preApplyAuthorizationRequired';
  const cache = runtime.preApplyExecutionCache ??= new Map<string, Promise<void>>();
  for (const target of required) {
    runtime.signal?.throwIfAborted();
    const plugin = plan.demand.plugins.find((entry) => entry.pluginId === target.pluginId);
    if (!plugin || plugin.sourceIdentity !== target.sourceIdentity) return 'sourceUnavailable';
    const context = target.scope === plan.options.scope ? plan.context
      : await createScopeContext({ scope: target.scope, cwd: plan.context.callerCwd, env: plan.options.env });
    try {
      const projectKey = target.scope !== 'project' ? '' : target.platform === 'codex'
        ? await resolveCodexProjectKey(context.executionCwd) : target.platform === 'claude'
          ? await resolveClaudeProjectKey(context.executionCwd) : context.projectKey;
      const key = [target.sourceIdentity, target.pluginId, target.platform, target.scope, projectKey].join('\0');
      let execution = cache.get(key);
      if (!execution) {
        execution = runPreApplyScript({ executionWindow: runtime.preparedArtifactRenderResults, plugin,
          target: { kind: 'host', platform: target.platform, scope: target.scope,
            ...(target.scope === 'project' ? { projectRoot: context.executionCwd } : {}) },
          cwd: context.executionCwd, context: { env: context.env, interruption: runtime.interruption },
          referencePlugins: plan.demand.plugins, scriptTimeoutMs: plan.options.scriptTimeoutMs,
          onScriptExecuted: () => { runtime.nativeObservationBatch?.invalidateAll(); runtime.catalogReadScope?.invalidateBundleReads(); } });
        cache.set(key, execution);
      }
      await execution;
    }
    catch (error) {
      const interrupted = recoveryInterruptionCode(error, runtime.signal);
      if (interrupted) {
        const affected = pair(plan, target.pluginId, target.platform);
        if (affected) {
          affected.execution = 'partial'; affected.observation = 'unknown'; affected.content = 'unknown';
          block(affected, interrupted);
        }
        plan.receipt.outputsMayHaveChanged = true;
        throw error;
      }
      const operationDiagnostic = readSafeOperationError(error);
      const affected = pair(plan, target.pluginId, target.platform);
      if (affected) {
        affected.execution = 'failed';
        block(affected, 'preApplyFailed');
        if (affected.delivery?.kind === 'native') {
          const identity = { pluginId: target.pluginId, pluginName: plugin.manifest.name, pluginVersion: plugin.manifest.version,
            sourceId: plugin.sourceId, sourceIdentity: target.sourceIdentity, platform: affected.delivery.platform,
            scope: target.scope, cwd: context.executionCwd };
          const failure = { phase: 'preApply' as const, message: operationDiagnostic?.safeMessage ?? 'The preApply script failed.',
            ...(operationDiagnostic ? { operationDiagnostic } : {}) };
          affected.backend = buildRebuildReceiptJson(plan.command, { platforms: [target.platform], plugins: [], warnings: [],
            targetResults: [{ target: identity, action: 'install', state: 'failed', errorCode: 'preApplyFailed' }],
            rebuildResults: [{ status: 'failed', command: plan.command, target: identity, actions: [{ name: 'preApply', status: 'failed' }],
              cleanupAttempted: false, removed: [], absent: [], residual: [], quarantined: [], failures: [failure], error: failure }] });
        }
      }
      return 'preApplyFailed';
    } finally { if (context !== plan.context) await context.dispose(); }
  }
}

/** Run the reviewed replacement's hooks before any dependent old-output cleanup. */
export async function executeRecoveryPreApply(plan: RecoveryPlan, pluginId: string, agent: AgentId,
  runtime: RebuildCommandRuntime): Promise<string | undefined> {
  if (plan.command === 'cleanup' || plan.command === 'uninstall') return;
  if (plan.receipt.nativeToolChanges?.length && plan.options.yes !== true) return 'nativeToolAuthorizationRequired';
  const target = pair(plan, pluginId, agent);
  if (!target) return 'preApplyTargetUnavailable';
  if (target.blockers.length) return target.blockers[0]!.code;
  if (target.delivery?.kind === 'native') {
    const platform = target.delivery.platform;
    try {
      const authorization = await nativeOperation(plan, [pluginId], platform, true,
        { ...runtime, resolvePreApplyAuthorization: true }, plan.command, [{ pluginId, platform }]);
      if (authorization.overallState !== 'succeeded' || !authorization.preApplyAuthorization) {
        return authorization.targetResults.find((result) => result.errorCode)?.errorCode ?? 'preApplyAuthorizationUnavailable';
      }
      const blocked = authorization.dependencyPlan?.targets.find((entry) => entry.action === 'block'
        && (entry.pluginId === pluginId || entry.requiredBy.includes(pluginId)));
      if (blocked) return blocked.errorCode ?? 'nativePreparationFailed';
      return executePreApplyAuthorization(plan, authorization.preApplyAuthorization, runtime);
    } catch (error) {
      if (recoveryInterruptionCode(error, runtime.signal)) throw error;
      return readSafeOperationError(error)?.code ?? errorCode(error, 'nativePreparationFailed');
    }
  }
  if (isPortableAgent(agent)) {
    const prepared = plan.portableGroups.find((group) => group.options.selector === pluginId
      && group.options.agents.includes(agent));
    if (prepared) return executePortablePreApply(plan, prepared, agent, runtime);
  }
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

export async function prepareScopedRecovery(command: RecoveryCommand, selectors: readonly string[],
  options: RecoveryOptions & { scope: Scope }, runtime: RebuildCommandRuntime = {},
  { catalogReadScope = new CatalogPreparationReadScope(options), nativeObservationBatch, portableGenerations = new Map(), portableRenderResults = new Map() }: RecoveryPreparationReads = {}): Promise<RecoveryPlan> {
  runtime = { ...runtime, preparedArtifactRenderResults: runtime.preparedArtifactRenderResults ?? new Map() };
  options.signal?.throwIfAborted();
  const context = await createScopeContext({ scope: options.scope, cwd: options.cwd, env: options.env });
  try {
  options.signal?.throwIfAborted();
  options = { ...options, cwd: context.executionCwd, env: context.env };
  let demand = options.demandOverride ?? (command === 'cleanup' ? await readOfflineCleanupInputs(options)
    : await readDemand({ ...options, catalogReadScope, preferences: undefined }));
  const refreshFailures = new Map<string, string>();
  const sourceRefreshes: RecoverySourceRefresh[] = [];
  if (options.refresh && command === 'sync') {
    let selected: string[] = [];
    try { selected = selectRoots(demand, selectors, options.all ?? false); }
    catch { /* Selection below reports the invalid request without refreshing any source. */ }
    if (selected.length > 0) {
      const config = await readCatalogSourcesConfigSnapshot(options.env);
      const generationState = await readCatalogGenerationState(options.env);
      for (const sourceId of new Set(selected.map((id) => parsePluginId(id).sourceId!))) {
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
  options.signal?.throwIfAborted();
  const originalIntent = intentEvidence(demand.intent);
  const proposed = command === 'install'
    ? await addRequirements({ ...options, catalogReadScope, selectors, dryRun: true, installSelectors: true }) : undefined;
  if (proposed?.state && proposed.errors.length === 0) {
    const rawBytes = Buffer.from(JSON.stringify(proposed.state));
    demand = await readDemand({ ...options, catalogReadScope, preferences: undefined, intent: {
      state: 'valid', value: proposed.state, rawBytes,
      digest: calculateIntentDigest(proposed.state), rawDigest: originalIntent,
    } });
  }
  const receipt: RecoveryReceipt = {
    schemaVersion: 1, kind: 'aw-recovery', scope: options.scope, command, ok: false,
    intent: { state: demand.intent.state, ...('digest' in demand.intent ? { digest: demand.intent.digest } : {}),
      roots: demand.roots?.map((root) => root.pluginId) ?? null },
    requestedRoots: [], requestedTargets: [], selection: { agents: [], origin: 'none', preferences: demand.preferences.state },
    blockers: proposed?.errors ?? [], errors: [], targetResults: [], remainingTargets: [], recoveryActions: [],
    declarationChanged: false, preferencesChanged: false, configChanged: false, outputsMayHaveChanged: false,
  };
  const { signal: _signal, ...executionOptions } = options;
  const plan: RecoveryPlan = { command, options: executionOptions, receipt, demand, context, originalIntent,
    plannedImpact: { declaration: proposed?.changed === true, preferences: false, config: false, outputs: false },
    preferencesEvidence: preferenceEvidence(demand), changes: [], warnings: [],
    nativeGroups: [], portableGroups: [],
    portableProtectionGroups: [], runtime,
    portableResidues: [], sourceRefreshes,
    sourceRefreshFailures: [...refreshFailures].map(([sourceId, code]) => ({ sourceId, code })),
    blockExecution: false,
    ...(proposed?.state && proposed.errors.length === 0 ? { declaration: proposed.roots } : {}),
  };
  if (proposed?.changed) plan.changes.push(`保存 ${options.scope} 插件需求：${proposed.roots.join('、')}。`);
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
      const configPackageBlocker = delivery?.kind === 'native' && options.existingOnly
        ? runtime.configApplyPackages?.targets.find((target) => target.pluginId === pluginId
          && target.platforms.includes(delivery.platform))?.blocker : undefined;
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
  for (const target of receipt.targetResults) {
    if (target.blockers.length || target.delivery?.kind !== 'native') continue;
    const command = selectedAction(plan, target.pluginId, target.agent);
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
  const previews = await readNativeGroups(pendingGroups, async (group) => {
    try {
      const preview = await nativeOperation(plan, group.pluginIds, group.platform, true,
        preparationRuntime, group.command, group.targets, catalogReadScope);
      return { ok: true as const, preview };
    } catch (error) {
      if (recoveryInterruptionCode(error, options.signal)) throw error;
      return { ok: false as const, error };
    }
  }, options.signal);
  for (const [index, group] of pendingGroups.entries()) {
    const result = previews[index]!;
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
      if (error instanceof CatalogSourceInventoryIncompleteError) {
        receipt.blockers.push(...error.inventory.errors.map(inventoryRecoveryDiagnostic));
      }
      for (const { pluginId, platform } of group.targets) {
        block(pair(plan, pluginId, agentForPlatform(platform))!, errorCode(error, 'nativePreparationFailed'));
      }
    }
  }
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
          catalogOperationContext: demand.catalogOperationContext,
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
  preparePortablePreApplyAuthorization(plan);
  // A confirmed Portable no-op has no output to share, replace or retire. Its own
  // generation, owner and bytes are still rechecked before execution and after it.
  const portableNoOp = command === 'sync' && !plan.nativeGroups.length && !plan.preApplyAuthorization?.length
    && plan.portableGroups.length > 0 && plan.portableGroups.every((group) => isHealthyPortableProvider(group)
      && group.options.agents.every((agent) => selectedAction(plan, group.options.selector, agent) === 'sync'));
  if (command !== 'cleanup' && command !== 'uninstall' && !portableNoOp) {
    // Complete scope demand protects copies contributed by unselected roots and their dependencies.
    const desiredAgents = new Set([...receipt.selection.agents,
      ...(demand.preferences.state === 'valid' ? demand.preferences.value.targets : [])]);
    const protection = await mapInstallReads(demand.roots ?? [], async (root) => {
      const portableAgents = [...desiredAgents].filter(isPortableAgent).filter((agent) => root.plugin
        && resolveDelivery(root.plugin.manifest, agent, options.scope)?.kind === 'agent-skills');
      if (!portableAgents.length || plan.portableGroups.some((group) => group.options.selector === root.pluginId
        && portableAgents.every((agent) => group.options.agents.includes(agent)))) return;
      try {
        const prepared = await preparePortableRecovery({ scope: options.scope, context, selector: root.pluginId,
            env: options.env, agents: portableAgents, cliVersion: options.cliVersion, signal: options.signal,
            catalogOperationContext: demand.catalogOperationContext,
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

async function recheckPortableRecovery(plan: RecoveryPlan, groups: readonly PortablePreparation[] = plan.portableGroups,
  progress?: CheckedPortableProgress,
  readScope?: CatalogPreparationReadScope): Promise<RecoveryDiagnostic | undefined> {
  const executable = groups.filter(({ options }) => !options.agents.every((agent) => pair(plan, options.selector, agent)?.blockers.length));
  const providers = new Set(executable.flatMap((group) => plan.options.portableProviderChecks?.get(group.options.selector) ?? []));
  const inspections = [
    ...executable,
    ...plan.portableProtectionGroups,
    ...providers,
  ];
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
    // The provider ran first. Its original missing state is never sufficient for a consumer.
    if (providers.has(prepared) && !isHealthyPortableProvider(checked)
      || !await portableReviewMatches(prepared, checked, progress?.completed)) return diagnostic('operationReviewStale');
  }, { signal: plan.runtime.signal });
  return problems.find((problem) => problem !== undefined);
}

async function executeNativeGroup(plan: RecoveryPlan, group: NativeGroup, nativeRuntime: RebuildCommandRuntime): Promise<void> {
  const { receipt } = plan;
  const running = new Set<RecoveryTarget>();
  try {
    const result = await nativeOperation(plan, group.pluginIds, group.platform, false,
      { ...nativeRuntime, onInstallTargetState(identity, state) {
        const target = identity.scope === plan.options.scope && identity.pluginId
          ? pair(plan, identity.pluginId, identity.platform) : undefined;
        if (target && state === 'running') running.add(target);
        else if (target) running.delete(target);
        nativeRuntime.onInstallTargetState?.(identity, state);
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
    receipt.outputsMayHaveChanged ||= code !== 'preApplyAuthorizationRequired';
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
    const providers = plan.options.portableProviderChecks?.get(prepared.options.selector);
    const checkPrewrite = jointChecked || providers?.length ? () => recheckPortableRecovery(plan, [prepared], progress) : undefined;
    const agents: PortableAgent[] = [];
    await nativeRuntime.rootHookPhase?.before();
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
      const hasScript = plan.preApplyAuthorization?.some((target) => target.platform === agent
        && portablePluginClosure(plan, prepared).some((plugin) => plugin.pluginId === target.pluginId));
      const preApply = async () => {
        onStart();
        const stale = await checkPrewrite?.();
        if (stale) { receipt.blockers.push(stale); return stale.code; }
        return executePortablePreApply(plan, prepared, agent, nativeRuntime);
      };
      const preApplyFailure = !hasScript ? undefined : nativeRuntime.installAdmission
        ? await nativeRuntime.installAdmission.run([{ kind: 'exclusive' }], preApply, nativeRuntime.signal) : await preApply();
      if (preApplyFailure) {
        const target = pair(plan, prepared.options.selector, agent)!;
        portableOutcomes(plan, prepared, agent, prepared.targets.filter((entry) => entry.agent === agent)
          .map((entry) => unobservedPortableTarget(entry, preApplyFailure)), [preApplyFailure]);
        if (preApplyFailure !== 'operationReviewStale') target.execution = 'failed';
        continue;
      }
      agents.push(agent);
    }
    await nativeRuntime.rootHookPhase?.after();
    if (!agents.length) continue;
    let interruption: PortableInterruptedError | undefined;
    const result = await executePortableRecovery({ prepared, token: nativeRuntime.awHomeMutationToken!, authorizeUpdate: plan.options.yes,
      action: selectedAction(plan, prepared.options.selector, 'generic'), force: plan.options.force,
      targets: prepared.targets.filter((target) => agents.includes(target.agent)).map(({ skill, agent }) => ({ skill, agent })),
      progress, checkPrewrite, readProviders: providers, onStart, admission: nativeRuntime.installAdmission, signal: nativeRuntime.signal }).catch((error) => {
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
