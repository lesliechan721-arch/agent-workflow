import { getCommandPackageId, NATIVE_PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/manifest';
import { deriveReceiptRecoveryFrontier, formatRecoveryFrontier } from './recovery-advisor.js';
import { unitActionId } from './action-planner.js';
import { providerKey, type ProviderKey } from './bound-graph.js';
import { deriveConfirmation, reviewConfirmationMatches } from './confirmation.js';
import { runWithInventoryReadAdmission, verifyOrdinaryNativeRemovalCatalog, type RebuildCommandRuntime } from '../commands/rebuild-command.js';
import { handoffReviewedArtifactRenderResults } from '../utils/artifact-renderer.js';
import {
  disposePreparedPlatformRebuildSession,
} from '../commands/rebuild-integration.js';
import {
  commandPackageProviderSatisfied, discoverRetainedManagedCommandPackages,
  publishLifecycleCommandPackage, retainedManagedCommandPackageResult,
} from '../commands/lifecycle-command-package.js';
import { calculateIntentDigest, removeIntentRoot } from '../intent/intent-codec.js';
import { observeIntent, writeIntent, resolveIntentPath } from '../intent/intent-store.js';
import { describeStrongStateProblem } from '../intent/diagnostics.js';
import { createEmptyPreferences, observePreferences, resetTargets, writePreferences } from '../intent/deployment-preferences.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import { reportCliPhase } from '../output/model.js';
import { LockedPreparedExecution, executionGraphMatches } from './locked-preparation.js';
import { awHomeMutationEpoch, isActiveAwHomeMutationToken, withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import { readSafeOperationError } from '../utils/safe-operation-diagnostic.js';
import { CatalogPreparationReadScope } from '../utils/catalog-operation-context.js';
import { CatalogGenerationError } from '../utils/catalog-generation-error.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import type { CheckedPortableProgress } from '../portable/recovery.js';
import { evaluateObservedStatus } from './status-evaluator.js';
import { readJointDemand } from '../recovery/joint-demand.js';
import { readRecoveryStatus } from './world-observer.js';
import { recoveryStatusContext, retriesFromRequestedRoots } from '../recovery/receipt.js';
import type { RecoveryReceipt, RecoveryDiagnostic } from '../recovery/receipt.js';
import { limitInstallNativeRunner } from '../recovery/install-concurrency.js';
import { dispatchTransition, verifyProviderReplacement, verifyUserReplacementAfterRetirement } from './transition-dispatch.js';
import { executeJointInstall } from './dag-executor.js';
import { RecoveryInterruptedError, recoveryInterruptionCode } from '../recovery/interruption.js';
import { measureRecoveryPerformanceStage, recordRecoveryPerformanceStage } from '../recovery/performance.js';
import type { RecoveryPlan } from './operation-types.js';
import {
  errorCode,
  catalogRecheckDiagnostic,
  blockScopedRecoveryBeforeExecution,
  recheckPortableRecovery,
} from './scoped-delivery.js';
import { describeRecoveryPlan } from './operation.js';
import {
  diagnostic,
  intentReceipt,
  isInstallBatch,
  observationEvidence,
  snapshotEvidence,
  targetKey,
  mergeReceipts,
  finalStatusReadFailure,
  blockedBeforeDeployment,
  readJointPreparation,
} from './operation-evidence.js';
import { prepareJointRecovery, projectExistingOutputDemand } from './prepare-operation.js';

export async function executeJointRecovery(plan: RecoveryPlan,
  execution: { yes?: boolean; runtime?: RebuildCommandRuntime }): Promise<RecoveryReceipt> {
  const joint = plan.joint!;
  const performanceRuntime = { ...plan.runtime, ...execution.runtime };
  const reviewedToken = plan.runtime.awHomeMutationToken;
  const expired = reviewedToken !== undefined && !isActiveAwHomeMutationToken(reviewedToken);
  const tokenForExecution = execution.runtime?.awHomeMutationToken ?? (expired ? undefined : reviewedToken);
  if (expired) {
    performanceRuntime.preparedArtifactRenderResults = undefined;
  }
  const override = execution.runtime?.nativeCliRunner;
  const sameNativeRunner = !override || override === joint.originalNativeRunner || override === plan.runtime.nativeCliRunner;
  if (isInstallBatch(plan.command) || plan.command === 'uninstall') {
    if (sameNativeRunner) {
      performanceRuntime.nativeCliRunner = plan.runtime.nativeCliRunner;
    } else {
      performanceRuntime.nativeCliRunner = limitInstallNativeRunner(override);
    }
  }
  let lockedPlan: RecoveryPlan | undefined;
  let completedReceipt: RecoveryReceipt | undefined;
  let lockWaitStartedAt: number | undefined;
  try {
    if (plan.sourceRefreshes.length) {
      plan.receipt.blockers.push(diagnostic('sourceRefreshConfirmationRequired'));
      const receipt = mergeReceipts(plan, joint.children.map((child) => child.receipt));
      if (retriesFromRequestedRoots(receipt)) receipt.recoveryActions = formatRecoveryFrontier(deriveReceiptRecoveryFrontier(receipt));
      return receipt;
    }
    if ((execution.yes ?? plan.options.yes) !== true && deriveConfirmation({ kind: 'lifecycle', plans: [plan] }).required) {
      return blockedBeforeDeployment(plan, diagnostic('confirmationRequired'));
    }
    lockWaitStartedAt = performance.now();
    await recordRecoveryPerformanceStage(performanceRuntime, 'recovery.lock.wait', 'start', lockWaitStartedAt);
    return await withAwHomeMutationLock({ env: plan.options.env, tracksWrites: true, signal: performanceRuntime.signal, token: tokenForExecution,
      onContention: (status) => {
        if (performanceRuntime.directCli && performanceRuntime.reporter) reportCliPhase(performanceRuntime.reporter, 'wait-lock', status);
      },
      action: async (token) => {
        const acquiredAt = lockWaitStartedAt!;
        lockWaitStartedAt = undefined;
        await recordRecoveryPerformanceStage(performanceRuntime, 'recovery.lock.wait', 'success', acquiredAt);
        let preparation: Awaited<ReturnType<typeof readJointPreparation>>;
        try {
          preparation = await measureRecoveryPerformanceStage(performanceRuntime, 'recovery.locked.demand', () =>
            readJointPreparation({ ...joint.originalOptions, signal: performanceRuntime.signal }, true));
        } catch (error) {
          // A control-file failure during rebind is a known pre-write stop, not
          // an uncertain execution failure. Keep the original reviewed targets.
          if (!(error instanceof CatalogGenerationError)) throw error;
          return blockedBeforeDeployment(plan, catalogRecheckDiagnostic(error, performanceRuntime.signal));
        }
        const actual = preparation.snapshot;
        const currentIntent = (plan.options.scope === 'project' ? actual.project! : actual.user).intent;
        plan.receipt.intent = intentReceipt(currentIntent);
        if (currentIntent.state !== 'valid' && currentIntent.state !== 'absent') {
          plan.receipt.blockers.push(describeStrongStateProblem({ kind: 'intent', scope: plan.options.scope,
            state: currentIntent.state, filePath: await resolveIntentPath(plan.options) }));
        }
        if (snapshotEvidence(actual) !== joint.evidence) return blockedBeforeDeployment(plan);
        if (plan.blockExecution) return plan.receipt;
        // Recheck all backend candidates before any strong-state or output write.
        // A prospective declaration/policy can depend on a live provider that
        // needed no staged target. Re-derive placement before committing such
        // strong state; the private handle alone cannot prove that provider.
        // A pure locked removal with no provider switches shrinks only the
        // reviewed roots and still verifies each live target before writing.
        const completeReadableDemand = joint.demand.complete
          && !joint.demand.roots.some((root) => root.state === 'unknown')
          && !actual.user.unreadableManifestIds?.size
          && !actual.project?.unreadableManifestIds?.size
          && !joint.snapshot.user.unreadableManifestIds?.size
          && !joint.snapshot.project?.unreadableManifestIds?.size
          && !actual.user.errors.length
          && !actual.project?.errors.length
          && !(actual.user.roots ?? []).some((root) => root.blockers.length > 0 || root.unreadableDependency)
          && !(actual.project?.roots ?? []).some((root) => root.blockers.length > 0 || root.unreadableDependency);
        const sameSession = sameNativeRunner && performanceRuntime.signal === plan.runtime.signal;
        const stableProviders = completeReadableDemand && !joint.originalOptions.preferences
          && joint.providerRetirements.size === 0 && joint.providerChecks.length === 0;
        const pureLockedUninstall = plan.command === 'uninstall' && stableProviders
          && joint.children.every((child) => child.command === 'cleanup' && child.portableResidues.length === 0)
          && LockedPreparedExecution.hasCompleteCleanupGroups(plan, token);
        const pureLockedUserInstall = plan.command === 'install' && !!joint.declaration
          && plan.options.yes === true && execution.yes !== false && sameSession && stableProviders
          && plan.options.scope === 'user' && joint.snapshot.context.scopes.length === 1
          && joint.snapshot.context.scopes[0] === 'user' && !joint.sourceActivatedInCurrentCommand
          && !plan.standaloneCommands?.entries.some(({ action }) => action.kind === 'syncManagedCommandPackage')
          && LockedPreparedExecution.hasCompleteRebuildGroups(plan, token);
        let prepared = sameSession && ((!joint.declaration && !joint.originalOptions.preferences)
          || pureLockedUninstall || pureLockedUserInstall)
          ? LockedPreparedExecution.consume(plan, token, describeRecoveryPlan) : undefined;
        // Keep validated renderer output, while giving locked target drivers, staging
        // and marketplace generations a separate owner from the unlocked Review.
        const lockedResults = prepared ? plan.runtime.preparedArtifactRenderResults!
          : handoffReviewedArtifactRenderResults(performanceRuntime.preparedArtifactRenderResults, performanceRuntime.signal);
        const lockedPreparation = preparation.options.refresh
          ? {
              ...preparation,
              options: {
                ...preparation.options,
                refresh: false,
                ...(plan.sourceRefreshFailures.length > 0
                  ? { recordedSourceRefreshFailures: plan.sourceRefreshFailures }
                  : {}),
              },
            }
          : preparation;
        const checked = prepared ? plan : await measureRecoveryPerformanceStage(performanceRuntime, 'recovery.locked.recheck', () =>
          prepareJointRecovery(plan.command, joint.selectors, lockedPreparation.options,
            { ...performanceRuntime, awHomeMutationToken: token, prepareLockedExecution: true,
              preparedArtifactRenderResults: lockedResults, platformRebuildSession: undefined, packagePreparationCache: undefined },
            lockedPreparation)).catch(async (error) => { await disposePreparedPlatformRebuildSession(lockedResults); throw error; });
        if (checked !== plan) {
          const disposeContext = checked.context.dispose;
          checked.context.dispose = async () => {
            try { await disposeContext(); } finally { await disposePreparedPlatformRebuildSession(lockedResults); }
          };
        }
        prepared ??= LockedPreparedExecution.consume(checked, token, describeRecoveryPlan);
        const stable = !checked.blockExecution && JSON.stringify(describeRecoveryPlan(plan)) === JSON.stringify(describeRecoveryPlan(checked))
          && reviewConfirmationMatches(deriveConfirmation({ kind: 'lifecycle', plans: [plan] }),
            deriveConfirmation({ kind: 'lifecycle', plans: [checked] }));
        lockedPlan = checked;
        const cleanups = checked.joint!.children.filter((child) => child.command === 'cleanup');
        const surplusCleanups = cleanups.filter((child) => child.receipt.requestedTargets.every((target) =>
          target.scope === 'project' && checked.joint!.providerRetirements.has(targetKey(target))
          && checked.joint!.providerChecks.some((item) => item.pluginId === target.pluginId && item.target === target.agent)));
        const specialTransitions = plan.command === 'uninstall' || cleanups.length !== surplusCleanups.length;
        const children = checked.joint!.children;
        if (!stable || !checked.actionGraph || !executionGraphMatches(checked.actionGraph, children)) return blockedBeforeDeployment(plan);
        const removals = new Map(checked.actionGraph.nodes.flatMap((node) => node.kind === 'command-package' && node.action === 'remove'
          ? [[node.packageId, node] as const] : []));
        const withdrawals = checked.portableCommandWithdrawals ?? [];
        if (!withdrawals.every((action) => {
          const node = removals.get(action.packageId);
          return node?.pluginId === action.pluginId && node.selector === action.selector
            && (!node.portableWithdrawal || node.dependsOn.length > 0);
        })) return blockedBeforeDeployment(plan);
        performanceRuntime.signal?.throwIfAborted();
        if (prepared && checked === plan && joint.declaration) {
          try {
            const refreshedPlatforms = new Set<string>();
            for (const child of children) {
              if (child.portableGroups.length || child.portableProtectionGroups.length) {
                const problem = await recheckPortableRecovery(
                  { ...child, runtime: { ...child.runtime, signal: performanceRuntime.signal } },
                  child.portableGroups,
                  undefined,
                  preparation.catalogReadScope,
                );
                if (problem) return blockedBeforeDeployment(plan, pureLockedUserInstall ? diagnostic('operationReviewStale') : problem);
              }
              for (const group of child.nativeGroups) {
                const key = group.preview.operationPlan;
                const rebuild = pureLockedUserInstall ? prepared.peekRebuildGroup(key) : undefined;
                const cleanup = pureLockedUninstall ? prepared.peekCleanupGroup(key) : undefined;
                if (!rebuild && !cleanup?.fullNativeCoverage) return blockedBeforeDeployment(plan);
                if (cleanup && child.options.ordinaryNativeRemoval) {
                  await verifyOrdinaryNativeRemovalCatalog({
                    removal: child.options.ordinaryNativeRemoval,
                    env: plan.context.env,
                    runtime: { ...performanceRuntime, catalogReadScope: preparation.catalogReadScope },
                  });
                }
                const context = rebuild?.context ?? cleanup!.nativePreparation.context;
                const session = rebuild?.context.platformRebuildSession ?? cleanup?.nativePreparation.platformSession;
                if (!session) return blockedBeforeDeployment(plan);
                session.updateContext({
                  ...context,
                  signal: performanceRuntime.signal,
                  nativeCliRunner: performanceRuntime.nativeCliRunner ?? context.nativeCliRunner,
                  awHomeMutationToken: token,
                  nativeObservationBatch: prepared.batch,
                  catalogReadScope: preparation.catalogReadScope,
                });
                const targets = rebuild ? [...rebuild.preparedTargets.values()].map(({ target }) => target)
                  : cleanup!.nativePreparation.targets.values();
                for (const target of targets) {
                  if (!target.platformDeployment) return blockedBeforeDeployment(plan, diagnostic('operationReviewStale'));
                  if (!refreshedPlatforms.has(target.identity.platform)) {
                    refreshedPlatforms.add(target.identity.platform);
                    if (pureLockedUserInstall) prepared.batch.refreshExecutionInspectionIfDirty(target.identity.platform);
                    else prepared.batch.refreshExecutionInspection(target.identity.platform);
                  }
                  await target.platformDeployment.verify();
                }
              }
            }
          } catch (error) {
            if (recoveryInterruptionCode(error, performanceRuntime.signal)) throw error;
            return blockedBeforeDeployment(plan, diagnostic('operationReviewStale'));
          }
        }
        performanceRuntime.signal?.throwIfAborted();
        if (prepared && checked === plan && joint.declaration && !prepared.epochsMatch()) return blockedBeforeDeployment(plan);
        try { performanceRuntime.onInstallPlan?.(checked); }
        catch { /* Progress cannot alter the locked execution. */ }
        const packageResults: NonNullable<RecoveryReceipt['commandResults']> = [];
        const commandEntries = checked.standaloneCommands?.entries ?? [];
        const commandReferences = [...checked.joint!.snapshot.user.plugins, ...(checked.joint!.snapshot.project?.plugins ?? [])];
        const commandCatalogs = [checked.joint!.snapshot.user, checked.joint!.snapshot.project].flatMap((snapshot) =>
          snapshot?.catalogOperationContext?.generationSet.sources ?? []);
        async function assertCommandActive(plugin: NonNullable<typeof commandEntries[number]['plugin']>): Promise<void> {
          const expected = commandCatalogs.find(({ sourceId }) => sourceId === plugin.sourceId);
          if (!expected) throw new Error('operationReviewStale');
          const reads = new CatalogPreparationReadScope({ env: plan.options.env, signal: performanceRuntime.signal });
          const fresh = await reads.resolve({ sourceIds: [expected.sourceId] });
          const source = fresh.generationSet.sources.find(({ sourceId }) => sourceId === expected.sourceId);
          if (source?.snapshotDigest !== expected.snapshotDigest || source.logicalIdentity !== expected.logicalIdentity) {
            throw new Error('operationReviewStale');
          }
        }
        const executeCommand = async ({ action, plugin }: typeof commandEntries[number], dependencyFailed = false) => {
          const env = plan.context.env;
          const cwd = plan.options.cwd;
          try {
            if (dependencyFailed) throw new Error('commandPackageProviderNotSatisfied');
            if (plugin) await assertCommandActive(plugin);
            const result = await publishLifecycleCommandPackage(action, { cwd, plugin }, {
              env, reporter: performanceRuntime.reporter, awHomeMutationToken: token,
              packagePreparationCache: checked.standaloneCommands?.candidates, referencePlugins: commandReferences,
            });
            packageResults.push(result);
            return commandPackageProviderSatisfied(result);
          } catch (error) {
            if (recoveryInterruptionCode(error, performanceRuntime.signal)) throw error;
            const safe = readSafeOperationError(error);
            const { code, message } = diagnostic(safe?.code ?? errorCode(error, 'commandPackageApplyFailed'), safe?.safeMessage);
            packageResults.push({ packageId: getCommandPackageId(action.producer), producer: action.producer, selector: action.pluginId,
              state: 'failed', action: 'unchanged', availability: 'unavailable', subcommands: [], hasFallback: false,
              errors: [{ code, message }], recoveryActions: [`aw plugin sync ${action.pluginId} --context user --yes`] });
            return false;
          }
        };
        const failedCommands = new Set<string>();
        for (const entry of commandEntries) {
          if (entry.action.kind !== 'syncManagedCommandPackage') continue;
          if (!await executeCommand(entry, entry.dependencies.some((id) => failedCommands.has(id)))) {
            failedCommands.add(entry.action.pluginId);
          }
        }
        const graph = checked.joint!.demand.graph;
        const blockedProviders = new Map<ProviderKey, boolean>();
        function requiresFailedCommand(key: ProviderKey): boolean {
          const known = blockedProviders.get(key);
          if (known !== undefined) return known;
          const node = graph.providers.get(key);
          blockedProviders.set(key, false);
          const blocked = Boolean(node && (node.kind === 'command' && failedCommands.has(node.pluginId)
            || node.edges.some((edge) => edge.kind === 'bound' && requiresFailedCommand(edge.provider))));
          blockedProviders.set(key, blocked);
          return blocked;
        }
        let declaration = joint.declaration;
        if (failedCommands.size) {
          const prevent = diagnostic('commandPackageProviderNotSatisfied', 'A required User command package could not be published.');
          for (const child of children) for (const target of child.receipt.targetResults) {
            if (requiresFailedCommand(providerKey(target.agent, target.scope, target.pluginId))) target.blockers.push(prevent);
          }
          if (declaration && plan.command === 'install' && declaration.scope === 'user') {
            const oldRoots = new Set(currentIntent.state === 'valid' ? currentIntent.value.roots.map(({ pluginId }) => pluginId) : []);
            let value = declaration.value;
            for (const id of failedCommands) {
              if (!oldRoots.has(id) && value.roots.some((root) => root.pluginId === id)) value = removeIntentRoot(value, id);
            }
            const previousDigest = currentIntent.state === 'valid' ? calculateIntentDigest(currentIntent.value) : undefined;
            declaration = currentIntent.state === 'absent' && !value.roots.length || previousDigest === calculateIntentDigest(value)
              ? undefined : { ...declaration, value };
          }
        }
        if (joint.originalOptions.preferences) {
          const location = { ...plan.options, scope: 'user' as const, token };
          const saved = joint.originalOptions.resetInvalidPreferences ? await resetTargets(location)
            : await writePreferences(location, joint.originalOptions.preferences);
          plan.receipt.preferencesChanged = saved.changed;
          const committed = await observePreferences({ ...plan.options, scope: 'user' });
          plan.receipt.selection.preferences = committed.state;
          if (committed.state === 'valid') {
            if (JSON.stringify(committed.value) !== JSON.stringify(saved.value)) {
              return blockedBeforeDeployment(plan, diagnostic('operationReviewStale'), 'preferences');
            }
          } else if (committed.state !== 'absent' || saved.changed
            || JSON.stringify(saved.value) !== JSON.stringify(createEmptyPreferences())) {
            return blockedBeforeDeployment(plan, diagnostic(committed.state === 'invalid'
              ? 'deploymentPreferencesInvalid' : 'deploymentPreferencesUnavailable'), 'preferences');
          }
          for (const child of children) {
            child.demand.preferences = committed;
            if (child.options.demandOverride) child.options.demandOverride.preferences = committed;
            child.preferencesEvidence = observationEvidence(committed);
          }
        }
        if (declaration) {
          const beforeInputEpoch = awHomeMutationEpoch(token, 'inputs');
          const saved = await writeIntent({ ...plan.options, scope: declaration.scope, token }, declaration.value);
          plan.receipt.declarationChanged = saved.changed;
          const committed = await observeIntent({ ...plan.options, scope: declaration.scope });
          plan.receipt.intent = intentReceipt(committed);
          if (committed.state !== 'valid') {
            return blockedBeforeDeployment(plan, committed.state === 'absent'
              ? diagnostic('pluginIntentStateUnavailable', '保存后未找到插件声明，未执行输出变更。')
              : describeStrongStateProblem({ kind: 'intent', scope: declaration.scope,
                state: committed.state, filePath: await resolveIntentPath({ ...plan.options, scope: declaration.scope }) }), 'intent');
          }
          for (const child of children.filter((entry) => entry.options.scope === declaration.scope)) {
            child.originalIntent = observationEvidence(committed);
            child.demand.intent = committed;
          }
          if (calculateIntentDigest(committed.value) !== calculateIntentDigest(saved.value)) {
            return blockedBeforeDeployment(plan, diagnostic('operationReviewStale'), 'intent');
          }
          if (saved.changed) {
            prepared?.acceptCommittedInputEpoch(beforeInputEpoch, awHomeMutationEpoch(token, 'inputs'),
              checked === plan && pureLockedUserInstall ? 'all-groups' : 'cleanup-only');
          }
        }
        const results: RecoveryReceipt[] = joint.children.filter((child) => child.blockExecution
          && child.receipt.requestedTargets.length === 0).map((child) => child.receipt);
        const runtime: RebuildCommandRuntime = { ...performanceRuntime, awHomeMutationToken: token,
          nativeObservationBatch: prepared?.batch, preparedArtifactRenderResults: lockedResults,
          catalogReadScope: preparation.catalogReadScope,
          platformRebuildSession: checked.runtime.platformRebuildSession, packagePreparationCache: checked.runtime.packagePreparationCache,
          commandPackagePlatforms: checked.runtime.commandPackagePlatforms,
          scheduledCommandPackages: checked.runtime.scheduledCommandPackages,
          managedCommandProducerCache: checked.runtime.managedCommandProducerCache ?? performanceRuntime.managedCommandProducerCache,
          retainCommandPackages: checked.runtime.retainCommandPackages };
        runtime.managedCommandProducerCache ??= new Map();
        const executionBatch = runtime.nativeObservationBatch;
        const executionEpoch = executionBatch?.writeEpoch;
        const executionAllWriteEpoch = executionBatch?.allWriteEpoch;
        const beforeExecutionPlatformEpochs = new Map(
          NATIVE_PLATFORM_TARGETS.map((platform) => [platform, executionBatch?.platformWriteEpoch(platform) ?? 0] as const),
        );
        const beforeExecutionAwEpoch = awHomeMutationEpoch(token);
        const beforeExecutionCatalogInvalidationEpoch = preparation.catalogReadScope.invalidationEpoch;
        let interrupted: unknown;
        const readCurrentProviders = async (plugins: string[], targets: AgentId[], projectPlugins?: string[]) => {
          const { cwd, env, cliVersion } = joint.originalOptions;
          const options = { cwd, env, cliVersion, evidencePhase: 'postcheck' as const, context: joint.snapshot.context.context,
            expectedProjectRoot: joint.snapshot.context.projectRoot, plugins: [...new Set(plugins)], targets: [...new Set(targets)],
            nativeCliRunner: runtime.nativeCliRunner, signal: runtime.signal,
            catalogReadScope: new CatalogPreparationReadScope({ env, signal: runtime.signal }) };
          const selectedOutputs = checked.joint!.existingOutputTargets;
          if (!selectedOutputs?.length && !projectPlugins?.length) return readRecoveryStatus(options);
          // Reapply the reviewed output selection to freshly read declarations and Active data.
          const fresh = await readJointDemand(options);
          if (selectedOutputs?.length && snapshotEvidence(fresh) !== joint.evidence) throw new Error('operationReviewStale');
          const synthetic = [
            ...(selectedOutputs ?? []),
            ...(projectPlugins ?? []).flatMap((pluginId) => targets.map((agent) => ({ pluginId, agent, scope: 'project' as const }))),
          ];
          const projected = await projectExistingOutputDemand(fresh, synthetic, options);
          return readRecoveryStatus(options, projected);
        };
        const portableProgress: CheckedPortableProgress = { completed: [], failed: [] };
        const installed = await executeJointInstall({ children, runtime, token,
          actionGraph: checked.actionGraph!, providerChecks: checked.joint!.providerChecks, surplusCleanups,
          observeProviders: readCurrentProviders,
          yes: execution.yes ?? plan.options.yes, existingOnly: joint.originalOptions.existingOnly,
          transitionDispatch: !specialTransitions ? undefined : async (child, targets, runtime) => {
            const observeProviders = (plugins: string[], agents: AgentId[], projectPlugins?: string[]) =>
              runWithInventoryReadAdmission(
                runtime.installAdmission,
                {
                  cwd: joint.originalOptions.cwd,
                  env: joint.originalOptions.env ?? plan.context.env,
                  includeGenericUser: agents.includes('generic'),
                  platforms: NATIVE_PLATFORM_TARGETS.filter((platform) => agents.includes(platform)),
                },
                () => readCurrentProviders(plugins, agents, projectPlugins),
                runtime.signal,
              );
            if (child.command === 'cleanup' && !await verifyProviderReplacement(checked, child, observeProviders)) {
              return blockScopedRecoveryBeforeExecution(structuredClone(child.receipt),
                diagnostic('providerSwitchVerificationFailed', '替代位置尚未确认就绪，保留原输出。'));
            }
            const receipt = await dispatchTransition({ plan: child, graph: checked.actionGraph!, targets, runtime,
              yes: execution.yes ?? plan.options.yes, portableProgress, jointChecked: true });
            if (child.command === 'cleanup' && receipt.ok
              && !await verifyUserReplacementAfterRetirement(checked, child, observeProviders, runtime)) {
              const issue = diagnostic('userProviderNotSatisfied', '清理旧项目副本后，无法从当前项目确认个人提供者可见。');
              receipt.ok = false;
              receipt.blockers.push(issue);
              for (const target of receipt.targetResults) target.blockers.push(issue);
            }
            return receipt;
          },
        });
        interrupted = installed.interruption;
        results.push(...installed.receipts);
        packageResults.push(...installed.commands);
        if (!interrupted && installed.receipts.every((receipt) => receipt.ok)) {
          for (const entry of commandEntries) if (entry.action.kind === 'removeManagedCommandPackage') await executeCommand(entry);
        }
        plan.receipt.blockers.push(...installed.blockers);
        const receipt = mergeReceipts(plan, results);
        delete receipt.rootResults;
        completedReceipt = receipt;
        const commandResults = new Map([...packageResults, ...(receipt.commandResults ?? [])].map((result) => [result.packageId, result]));
        if (plan.command === 'uninstall') {
          const portableRemovals = new Set(results.filter((result) => result.command === 'cleanup')
            .flatMap((result) => result.targetResults
              .filter((target) => target.agent === 'generic' && target.execution === 'applied' && !target.blockers.length)
              .map((target) => target.pluginId)));
          if (portableRemovals.size) {
            const retained = await discoverRetainedManagedCommandPackages({
              selectors: [...portableRemovals].map(parsePluginId), env: plan.context.env,
            });
            for (const entry of retained) {
              if (!commandResults.has(entry.packageId)) commandResults.set(entry.packageId, retainedManagedCommandPackageResult(entry));
            }
          }
        }
        const verifiedPortable = new Set(receipt.targetResults.filter((target) => target.delivery?.kind === 'agent-skills'
          && !target.blockers.length && target.observation === 'verified' && ['applied', 'no-op'].includes(target.execution))
          .map(unitActionId));
        for (const action of withdrawals) {
          if (interrupted || runtime.signal?.aborted) break;
          const node = removals.get(action.packageId)!;
          if (!node.portableWithdrawal || !node.dependsOn.every((id) => verifiedPortable.has(id))) continue;
          const result = await runtime.managedCommandProducerCache.get(action.packageId)
            ?? await publishLifecycleCommandPackage(action, { cwd: joint.snapshot.context.projectRoot ?? plan.context.executionCwd },
              { env: plan.context.env, reporter: runtime.reporter, awHomeMutationToken: token });
          commandResults.set(result.packageId, result);
          receipt.outputsMayHaveChanged ||= result.action === 'removed' || result.state === 'partial';
        }
        receipt.commandResults = [...commandResults.values()];
        receipt.recoveryActions = [...new Set([...receipt.recoveryActions,
          ...receipt.commandResults.flatMap((result) => result.recoveryActions)])];
        receipt.ok &&= receipt.commandResults.every((result) => result.state === 'completed');
        receipt.outputsMayHaveChanged ||= plan.receipt.outputsMayHaveChanged || [...commandResults.values()].some(({ action, state }) => action !== 'unchanged' || state === 'partial');
        receipt.errors.push(...results.flatMap((result) => result.targetResults.flatMap((target) => target.blockers)));
        if (interrupted) throw interrupted;
        runtime.signal?.throwIfAborted();
        const { cwd, scope, env, cliVersion } = joint.originalOptions;
        const context = joint.snapshot.context.context;
        let statusFailure: RecoveryDiagnostic | undefined;
        let statusFailureMessage = 'Could not read the final plugin status.';
        try {
          // The reviewed Catalog may still be readable after Active has moved. Bind the
          // final read to the current sources, once per binding across both scopes.
          // On a verified clean no-op (zero AW_HOME writes, zero native mutations, zero
          // bundle invalidations), reuse the lease's read scope for immutable Active
          // snapshot validation while still re-reading live control files, intents,
          // preferences, and outputs from disk.
          const canReuseCatalogReadScope = receipt.ok
            && executionEpoch !== undefined
            && runtime.nativeObservationBatch?.writeEpoch === executionEpoch
            && !receipt.outputsMayHaveChanged
            && !receipt.declarationChanged
            && !receipt.preferencesChanged
            && awHomeMutationEpoch(token) === beforeExecutionAwEpoch
            && preparation.catalogReadScope.invalidationEpoch === beforeExecutionCatalogInvalidationEpoch;
          const catalogReadScope = canReuseCatalogReadScope
            ? preparation.catalogReadScope
            : new CatalogPreparationReadScope({ env, signal: runtime.signal });
          // A successful execution with no global/opaque-script invalidation can
          // hand off the locked batch for per-platform status observation: unchanged
          // platforms reuse their execution inventory, while mutated platforms get a
          // fresh native inventory session and still share verified discovery.
          const canShareStatusBatch = receipt.ok
            && executionBatch !== undefined
            && executionBatch.phase === 'locked-execution'
            && executionAllWriteEpoch !== undefined
            && executionBatch.allWriteEpoch === executionAllWriteEpoch;
          // Grok observes `.agents/skills` and Claude compatibility surfaces in
          // `recovery.status`; invalidate its reused inventory whenever either mutated.
          const grokCrossPlatformMutated = canShareStatusBatch && (
            executionBatch.platformWriteEpoch('claude') !== beforeExecutionPlatformEpochs.get('claude')
            || receipt.targetResults.some((target) =>
              target.agent === 'generic' && target.execution !== 'no-op' && target.execution !== 'not-run')
            || results.some((entry) => entry.targetResults.some((target) =>
              target.agent === 'generic' && target.execution !== 'no-op' && target.execution !== 'not-run'))
          );
          const reusableNativeInventoryPlatforms = canShareStatusBatch
            ? new Set(NATIVE_PLATFORM_TARGETS.filter((platform) =>
              executionBatch.platformWriteEpoch(platform) === beforeExecutionPlatformEpochs.get(platform)
              && (platform !== 'grok' || !grokCrossPlatformMutated)))
            : undefined;
          const configStatusTargets = runtime.configApply
            ? [...new Set([...(joint.originalOptions.targets ?? []), ...receipt.targetResults.map((target) => target.agent)])]
            : undefined;
          const configStatusPlugins = runtime.configApply && receipt.targetResults.length
            ? [...new Set(receipt.targetResults.map((target) => target.pluginId))]
            : !receipt.targetResults.length && commandEntries.length ? receipt.requestedRoots : undefined;
          const status = await measureRecoveryPerformanceStage(runtime, 'recovery.status', () =>
            readRecoveryStatus({ cwd, scope, context, env, cliVersion, evidencePhase: 'postcheck', expectedProjectRoot: joint.snapshot.context.projectRoot,
              catalogReadScope, signal: runtime.signal, nativeCliRunner: runtime.nativeCliRunner,
              ...(configStatusTargets?.length ? { targets: configStatusTargets } : {}),
              ...(configStatusPlugins?.length ? { plugins: configStatusPlugins } : {}),
              ...(canShareStatusBatch ? {
                nativeObservationBatch: executionBatch,
                reusableNativeInventoryPlatforms,
                expectedPlatformWriteEpochs: beforeExecutionPlatformEpochs,
              } : {}) }));
          receipt.finalGraph = status.boundGraph;
          const assessed = evaluateObservedStatus(status, {
            plugins: receipt.requestedRoots, targets: receipt.selection.agents,
            scope: receipt.command === 'install' ? receipt.scope : undefined,
          });
          if (assessed.rootResults.length) receipt.rootResults = [...assessed.rootResults];
          receipt.allSatisfied = assessed.allSatisfied;
          receipt.inSync = assessed.inSync;
          statusFailure = finalStatusReadFailure(status, receipt);
        } catch (error) {
          const interruption = recoveryInterruptionCode(error, runtime.signal);
          if (runtime.signal?.aborted || interruption === 'operationInterrupted') throw error;
          // All writes have settled. A failed final query leaves its own cleanup
          // uncertain without invalidating the previously verified target receipts.
          if (interruption === 'processCleanupUnconfirmed') {
            statusFailureMessage = 'Could not read the final plugin status. The status query process cleanup could not be confirmed.';
          }
          receipt.allSatisfied = null;
          receipt.inSync = null;
          statusFailure = diagnostic(readSafeOperationError(error)?.code ?? errorCode(error, 'statusUnavailable'));
        }
        if (statusFailure) {
          receipt.ok = false;
          receipt.errors.push({ code: 'statusUnavailable', message: statusFailureMessage,
            subject: statusFailure.subject, detail: { reasonCode: statusFailure.code } });
          if (!retriesFromRequestedRoots(receipt)) receipt.recoveryActions.push(`aw plugin status --context ${recoveryStatusContext(receipt)} --json`);
        }
        if (!receipt.ok && retriesFromRequestedRoots(receipt)) receipt.recoveryActions = formatRecoveryFrontier(deriveReceiptRecoveryFrontier(receipt));
        return receipt;
      } });
  } catch (error) {
    if (lockWaitStartedAt !== undefined) {
      await recordRecoveryPerformanceStage(performanceRuntime, 'recovery.lock.wait', 'failure', lockWaitStartedAt);
    }
    const code = recoveryInterruptionCode(error, performanceRuntime.signal);
    if (code) {
      const receipt = completedReceipt ?? structuredClone(plan.receipt);
      receipt.ok = false;
      receipt.allSatisfied = null;
      receipt.inSync = null;
      if (!receipt.errors.some((entry) => entry.code === code)) receipt.errors.push(diagnostic(code));
      receipt.remainingTargets = receipt.targetResults.filter((target) => target.blockers.length || !['applied', 'no-op'].includes(target.execution))
        .map(({ pluginId, agent, scope, delivery }) => ({ pluginId, agent, scope, delivery }));
      if (completedReceipt && retriesFromRequestedRoots(receipt)) receipt.recoveryActions = formatRecoveryFrontier(deriveReceiptRecoveryFrontier(receipt));
      throw new RecoveryInterruptedError(receipt, error);
    }
    throw error;
  } finally { try { await lockedPlan?.context.dispose(); } finally { await plan.context.dispose(); } }
}
