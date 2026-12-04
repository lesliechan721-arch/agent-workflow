import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { activateCatalogSourceGeneration } from '../utils/catalog-generation-service.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import type { RecoveryReceipt } from '../recovery/receipt.js';
import { measureRecoveryPerformanceStage } from '../recovery/performance.js';
import { disposePreparedPlatformRebuildSession } from '../commands/rebuild-integration.js';
import type { RecoveryCommand, RecoveryOptions, RecoveryPlan } from './operation-types.js';
import {
  diagnostic,
  errorCode,
  completeReceipt,
  blockScopedRecoveryBeforeExecution,
  prepareScopedRecovery,
} from './scoped-delivery.js';
import { planOfflineOutputsCleanup, type SourceActivationEvidence } from './action-planner.js';
import { prepareJointRecovery } from './prepare-operation.js';
import { sealExecutionGraph, executionGraphMatches } from './locked-preparation.js';
import { dispatchTransition } from './transition-dispatch.js';
import { executeJointRecovery } from './execute-operation.js';

export function activatePlannedSource(source: SourceActivationEvidence, options: {
  cliVersion: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  confirmed: boolean;
  runtime: RebuildCommandRuntime;
}): ReturnType<typeof activateCatalogSourceGeneration> {
  if (source.requiresConfirmation && !options.confirmed) throw new Error('sourceRefreshConfirmationRequired');
  return activateCatalogSourceGeneration({
    sourceId: source.sourceId, expectedCandidate: source.candidate, expectedActive: source.previousActive,
    expectedConfigDigest: source.configDigest, expectedImpactDigest: source.impactDigest,
    cliVersion: options.cliVersion, cwd: options.cwd, env: options.env, signal: options.signal,
    impactConfirmed: options.confirmed, runtime: options.runtime.catalogGenerationRuntime,
    token: options.runtime.awHomeMutationToken,
  });
}

export async function activateRecoverySourcesAndReprepare(
  plan: RecoveryPlan,
  execution: { runtime?: RebuildCommandRuntime } = {},
): Promise<RecoveryPlan> {
  const activation = plan.actionGraph?.nodes.find((node) => node.kind === 'source-activation');
  if (!activation) return plan;
  const runtime = { ...plan.runtime, ...execution.runtime };
  const failures = new Map(plan.sourceRefreshFailures.map(({ sourceId, code }) => [sourceId, code]));
  try {
    const signal = runtime.signal ?? plan.options.signal;
    await withAwHomeMutationLock({ env: plan.options.env, signal, token: runtime.awHomeMutationToken,
      onContention: runtime.catalogGenerationRuntime?.onContention, action: async (token) => {
      for (const refresh of activation.candidates) {
        signal?.throwIfAborted();
        try {
          await activatePlannedSource(refresh, { ...plan.options, signal, confirmed: true,
            runtime: { ...runtime, awHomeMutationToken: token } });
        } catch (error) {
          signal?.throwIfAborted();
          const code = errorCode(error, 'catalogGenerationRefreshFailed');
          failures.set(refresh.sourceId, code.startsWith('catalog') ? code : 'catalogGenerationRefreshFailed');
        }
      }
    } });
    const failedSourceIds = new Set(failures.keys());
    const originalExactTargets = plan.options.exactTargets
      ?? plan.receipt.targetResults.map(({ pluginId, agent }) => ({ pluginId, agent }));
    const exactTargets = failures.size > 0
      ? originalExactTargets.filter((target) =>
        !failedSourceIds.has(parsePluginId(target.pluginId).sourceId!))
      : plan.options.exactTargets;
    const next = await prepareRecovery(plan.command, plan.receipt.requestedRoots, {
      ...plan.options,
      all: false,
      refresh: false,
      signal,
      catalogOperationContext: undefined,
      ...(exactTargets ? { exactTargets } : {}),
    }, { ...runtime, catalogReadScope: undefined, preparedArtifactRenderResults: new Map() });
    if (failures.size === 0) return next;
    if (exactTargets?.length === 0) {
      next.receipt.blockers = next.receipt.blockers.filter((entry) => entry.code !== 'invalidExactTargets');
      next.blockExecution = true;
    }
    for (const [sourceId, code] of failures) {
      next.receipt.blockers.push({ code, subject: { sourceId }, detail: { reasonCode: 'sourceRefreshFailed' }, message: `${sourceId}：${diagnostic('sourceRefreshFailed').message}` });
    }
    for (const target of plan.receipt.targetResults) {
      const sourceId = parsePluginId(target.pluginId).sourceId!;
      const code = failures.get(sourceId);
      if (!code || next.receipt.targetResults.some((entry) =>
        entry.pluginId === target.pluginId && entry.agent === target.agent)) continue;
      const failed = structuredClone(target);
      failed.blockers.push(diagnostic(code));
      next.receipt.targetResults.push(failed);
    }
    next.receipt = completeReceipt(next.receipt);
    return next;
  } finally {
    await plan.context.dispose();
  }
}
export async function runRecovery(command: RecoveryCommand, selectors: readonly string[],
  options: RecoveryOptions, runtime: RebuildCommandRuntime = {}): Promise<RecoveryReceipt> {
  let plan = await prepareRecovery(command, selectors, options, runtime);
  if (plan.sourceRefreshes.length > 0) {
    if (options.yes !== true) {
      if (!options.interactive || !options.prompt?.confirm) {
        plan.receipt.blockers.push(diagnostic('sourceRefreshConfirmationRequired'));
        await plan.context.dispose();
        return completeReceipt(plan.receipt);
      }
      const response = await options.prompt.confirm({ defaultValue: false, message: [
        `先更新来源：${plan.sourceRefreshes.map((entry) => entry.sourceId).join('、')}。`,
        ...plan.changes,
        ...plan.warnings,
        '确认后只激活已检查的来源候选；随后会基于新的 Active 重新准备插件恢复，并再次确认。',
      ].join('\n') });
      if (response.cancelled || response.value !== true) {
        plan.receipt.blockers.push(diagnostic('operationCancelled'));
        await plan.context.dispose();
        return completeReceipt(plan.receipt);
      }
    }
    plan = await activateRecoverySourcesAndReprepare(plan, { runtime });
  }
  if (options.interactive && options.yes !== true && options.prompt?.confirm
    && (plan.declaration || plan.receipt.targetResults.some((target) => target.blockers.length === 0))) {
    const response = await options.prompt.confirm({ defaultValue: false, message: [
      `${options.scope} 请求：${plan.receipt.requestedRoots.join('、')}；Agent：${plan.receipt.selection.agents.join('、') || '未选择'}。`,
      ...plan.receipt.targetResults.map((target) => `${target.pluginId} / ${target.agent}：${target.blockers.length
        ? `受阻（${target.blockers.map((entry) => entry.code).join('、')}）` : '可执行'}`),
      ...plan.changes, ...plan.warnings, ...plan.receipt.blockers.map((entry) => entry.message),
      '是否执行以上可处理变更及计划中的 preApply 脚本？',
    ].join('\n') });
    if (response.cancelled || response.value !== true) {
      plan.receipt.blockers.push(diagnostic('operationCancelled'));
      await plan.context.dispose();
      return completeReceipt(plan.receipt);
    }
    return executeRecovery(plan, { yes: true, runtime: { preApplyConfirmed: true } });
  }
  return executeRecovery(plan);
}

export async function prepareRecovery(command: RecoveryCommand, selectors: readonly string[],
  options: RecoveryOptions, runtime: RebuildCommandRuntime = {}): Promise<RecoveryPlan> {
  const preparedResults = runtime.preparedArtifactRenderResults ?? new Map();
  runtime = { ...runtime, preparedArtifactRenderResults: preparedResults };
  return measureRecoveryPerformanceStage(runtime, 'recovery.plan', async () => {
    try {
      if (command === 'cleanup' && !options.scope) throw new Error('cleanupScopeRequired');
      const plan = command === 'cleanup'
        ? await prepareScopedRecovery(command, selectors, { ...options, scope: options.scope! }, runtime)
        : await prepareJointRecovery(command, selectors, options, runtime);
      if (command === 'cleanup') plan.actionGraph = sealExecutionGraph(planOfflineOutputsCleanup(plan.receipt.targetResults, {
        scope: plan.options.scope, portableGroups: plan.portableGroups,
        operationPlans: plan.nativeGroups.flatMap((group) => group.preview.operationPlan ?? []),
      }), [plan]);
      const dispose = plan.context.dispose;
      let disposed = false;
      plan.context.dispose = async () => {
        if (disposed) return;
        disposed = true;
        try { await dispose(); }
        finally { await disposePreparedPlatformRebuildSession(preparedResults); }
      };
      return plan;
    } catch (error) {
      await disposePreparedPlatformRebuildSession(preparedResults);
      throw error;
    }
  });
}

export async function executeRecovery(plan: RecoveryPlan,
  execution: { yes?: boolean; runtime?: RebuildCommandRuntime } = {}): Promise<RecoveryReceipt> {
  if (plan.joint) return executeJointRecovery(plan, execution);
  try {
    if (!plan.actionGraph || !executionGraphMatches(plan.actionGraph, [plan])) {
      return blockScopedRecoveryBeforeExecution(structuredClone(plan.receipt), diagnostic('operationReviewStale'));
    }
    return await dispatchTransition({ plan, graph: plan.actionGraph, targets: plan.receipt.targetResults,
      runtime: { ...plan.runtime, ...execution.runtime }, yes: execution.yes ?? plan.options.yes });
  } finally { await plan.context.dispose(); }
}

/** Review evidence uses existing backend fingerprints and observation digests; it is not stored state. */
export function describeRecoveryPlan(plan: RecoveryPlan): unknown {
  const describe = (child: RecoveryPlan) => ({ scope: child.options.scope, targets: child.receipt.requestedTargets,
    native: child.nativeGroups.map((group) => group.preview.operationPlan?.planFingerprint),
    preApplyAuthorization: child.preApplyAuthorization,
    nativeActivationOnlyTargets: child.options.nativeActivationOnlyTargets,
    nativePlannedRetirements: child.options.nativePlannedRetirements,
    portable: child.portableGroups.map((group) => group.evidenceDigest),
    inheritedPortable: child.options.portableProviderChecks?.size
      ? [...child.options.portableProviderChecks].map(([root, providers]) => [root, providers.map((item) => item.evidenceDigest)]) : undefined,
    protectedPortable: child.portableProtectionGroups.map((group) => group.evidenceDigest),
    residue: child.portableResidues, blockers: child.receipt.blockers,
    targetBlockers: child.receipt.targetResults.map((target) => target.blockers),
    environment: { homes: child.context.targetHomes, projectRoot: child.context.projectRoot, awHome: child.context.awHome },
  });
  return { inputs: plan.joint?.evidence ?? [plan.originalIntent, plan.preferencesEvidence],
    catalog: plan.command === 'install' ? plan.demand.catalogOperationContext?.generationSetDigest : undefined,
    actionGraph: plan.actionGraph?.nodes.map((node) => node.kind === 'unit-mutation'
      ? { ...node, frozenDeploymentPlans: node.frozenDeploymentPlans.map((deployment) => deployment.evidence.fingerprint) } : node),
    providerChecks: plan.joint?.providerChecks,
    providerRetirements: plan.joint ? [...plan.joint.providerRetirements] : undefined,
    command: plan.command, dependencyCleanupTargets: plan.dependencyCleanupTargets,
    declaration: plan.joint?.declaration, packages: plan.runtime.configApplyPackages ? { targets: plan.runtime.configApplyPackages.targets, evidence: plan.runtime.configApplyPackages.evidence } : undefined,
    standaloneCommands: plan.standaloneCommands?.entries.map(({ plugin, ...entry }) => ({
      ...entry, plugin: plugin?.catalogLogicalIdentity,
    })),
    portableCommandWithdrawals: plan.portableCommandWithdrawals, blockers: plan.receipt.blockers,
    children: (plan.joint?.children ?? [plan]).map(describe) };
}

export type { RecoveryCommand, RecoveryOptions, RecoveryPlan, RecoveryPreparationReads, RecoverySourceRefresh } from './operation-types.js';
export { collectPortablePreApplyAuthorization, isPortableConfigRepairBlocker } from './scoped-delivery.js';
