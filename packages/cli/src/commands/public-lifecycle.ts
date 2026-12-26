import { getCommandPackageId, getManagedCommandInvocationSelectors } from '@lesliechan721/aw-plugin-core/manifest';

import { operationPlanNativeToolChanges, type OperationAction } from './operation-plan.js';
import { listCommandPluginPackages } from '../lifecycle/command-plugins.js';
import { discoverProjectOutputCleanupSelectors } from '../lifecycle/project-output-discovery.js';
import { inventoryRecoveryDiagnostic } from '../utils/inventory-recovery-diagnostic.js';
import { inventoryPermissionComponents, type CatalogSourceInventoryError } from '../utils/catalog-source-references.js';
import type { Scope } from '../types.js';
import type { CommandExecutionContextInput } from './runtime.js';
import { reportCliPhase, withCliPhase, type CommandReporter } from '../output/model.js';
import type { PublicResultCommandId } from '../output/public-command-ids.js';
import { createCommandExecutionContext } from './runtime.js';
import { commandResult, type CommandResult, type PublicCommandProducerResult } from '../output/public-result.js';
import { buildConfirmationRetryAction } from '../output/confirmation-retry.js';
import { projectPlanReadiness, createLifecycleData, emptyLifecycleChanges, type LifecycleData, publicDiagnostic, receiptResult, mergeProducerResults, projectLifecycleNode } from './public-lifecycle-result.js';
import { projectRootTarget } from '../lifecycle/status-evaluator.js';
import { deriveReceiptRecoveryFrontier, deriveRecoveryFrontier, projectPublicNextAction } from '../lifecycle/recovery-advisor.js';
import { addRequirements, intentRemove, intentReceipt, selectsCatalogPluginKind } from './intent-command.js';
import { observeIntent } from '../intent/intent-store.js';
import { normalizeAgents, observePreferences, type AgentId } from '../intent/deployment-preferences.js';
import { resolveWorkContext } from '../intent/work-context.js';
import { activatePlannedSource, prepareRecovery, executeRecovery, type RecoveryPlan, type RecoveryOptions } from '../lifecycle/operation.js';
import { prepareRetire, executeRetire, type RetirePlan } from '../lifecycle/retirement.js';
import type { RebuildCommandRuntime } from './rebuild-command.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { readCatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { readCatalogGenerationState } from '../utils/catalog-generation-state.js';
import { calculateCatalogSourceImpactDigest, inspectCatalogSourceImpact, readCatalogFragmentGraphSnapshot } from '../utils/catalog-source-impact.js';
import { CatalogPreparationReadScope, type CatalogOperationContext } from '../utils/catalog-operation-context.js';
import { calculateCatalogGenerationSetDigest } from '../utils/catalog-generation-resolver.js';
import {
  withCatalogSourceCandidate,
  type CatalogGenerationServiceRuntime,
  type PreparedCatalogSourceCandidate,
} from '../utils/catalog-generation-service.js';
import { advanceAwHomeMutationEpoch, withAwHomeMutationLock, type AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import { deletePluginConfigStore } from '../utils/plugin-config.js';
import { parseScriptTimeoutMs } from './options.js';
import { RecoveryInterruptedError, recoveryInterruptionCode } from '../recovery/interruption.js';
import type { RecoveryReceipt, RecoveryTarget } from '../recovery/receipt.js';
import { readJointDemand, deriveJointDemand, type JointRootTarget } from '../recovery/joint-demand.js';
import { deriveConfirmation, type ConfirmationPlan } from '../lifecycle/confirmation.js';
import { planSourceActivation, type SourceActivationEvidence, type SourceActivationNode } from '../lifecycle/action-planner.js';
import { isInstallConfigBlocked } from '../utils/plugin-config-diagnostics.js';

type LifecycleConfirmation = Omit<Extract<ConfirmationPlan, { kind: 'lifecycle' }>, 'kind' | 'provided'>;

export type { LifecycleData } from './public-lifecycle-result.js';
export interface PublicLifecycleOptions {
  cwd: string; env?: NodeJS.ProcessEnv; cliVersion: string;
  scope?: string; context?: string; target?: string[]; targets?: string[];
  only?: string; yes?: boolean; force?: boolean; keepDependencies?: boolean; deleteConfig?: boolean;
  refresh?: boolean; rebuild?: boolean; all?: boolean; scriptTimeout?: number | string; scriptTimeoutMs?: number;
  explicitJson?: boolean; dryRun?: boolean;
  onInstallPlan?: RebuildCommandRuntime['onInstallPlan'];
}

export function lifecycleArgumentError(command: PublicResultCommandId, code: string, message: string, field?: string): CommandResult<LifecycleData> {
  return commandResult<LifecycleData>(command, {} as Record<string, never>, { status: 'failed', diagnostics: [{ code, severity: 'error', message, ...(field ? { subject: { field } } : {}) }] });
}

function codeOf(error: unknown): string {
  const interrupted = recoveryInterruptionCode(error);
  if (interrupted) return interrupted;
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9-]*$/u.test(code)) return code;
  const first = error instanceof Error ? error.message.split(':')[0] : '';
  return /^[A-Za-z][A-Za-z0-9-]*$/u.test(first ?? '') ? first! : 'lifecycleFailed';
}

type Candidate = Required<Pick<SourceActivationEvidence, 'sourceId' | 'candidate' | 'previousActive' | 'impactDigest'>>;
interface SourceFailure { sourceId: string; code: string }
class OutOfLockSourcePreparationRequiredError extends Error {}

/** Temporary candidates are read and disposed without publishing store entries or Active. */
async function withPreparedSources<T>(options: RecoveryOptions, plugins: string[], refresh: boolean, fetchMissing: boolean, runtime: RebuildCommandRuntime & { reporter: CommandReporter },
  action: (
    catalog: CatalogOperationContext,
    candidates: Candidate[],
    failures: SourceFailure[],
    catalogReadScope: CatalogPreparationReadScope,
    preparedCandidates: ReadonlyMap<string, PreparedCatalogSourceCandidate>,
  ) => Promise<T>,
  projectIntentRoots: readonly string[] = []): Promise<T> {
  const config = await readCatalogSourcesConfigSnapshot(options.env);
  const state = await readCatalogGenerationState(options.env);
  const catalogReadScope = new CatalogPreparationReadScope({ ...options, mutationToken: runtime.awHomeMutationToken });
  const initialInvalidationEpoch = catalogReadScope.invalidationEpoch;
  const opaqueScriptRan = () => catalogReadScope.invalidationEpoch > initialInvalidationEpoch;
  const catalog = await catalogReadScope.resolve({ configSnapshot: config });
  if (projectIntentRoots.length && selectsCatalogPluginKind(catalog, projectIntentRoots, 'command')) {
    throw new Error('commandPluginUserScopeOnly');
  }
  const selected = new Set<string>();
  for (const plugin of plugins) {
    const parsed = parsePluginId(plugin);
    if (parsed.sourceId) selected.add(parsed.sourceId);
    // Without a source operation the desired provider graph resolves short
    // names. An unrelated inactive Catalog cannot make that binding ambiguous.
    else if (refresh || fetchMissing) {
      const matches = catalog.catalog.sources.filter((source) => source.resolution?.manifest.entries.some((entry) => entry.name === parsed.pluginName));
      if (matches.length === 1 && catalog.catalog.sources.every((source) => source.resolution)) selected.add(matches[0]!.sourceId);
      else if (config.config.sources.length === 1) selected.add(config.config.sources[0]!.id);
      else throw new Error('pluginSelectorAmbiguous');
    }
  }
  const failures: SourceFailure[] = [...selected].filter((id) => !config.config.sources.some((source) => source.id === id))
    .map((sourceId) => ({ sourceId, code: 'sourceMissing' }));
  if (failures.length && !refresh) throw new Error('sourceMissing');
  const missing = [...selected].filter((id) => !failures.some((failure) => failure.sourceId === id)
    && (refresh || fetchMissing && !state.sources[id]?.active));
  // Active may have disappeared while the warm install waited for its lease.
  if (missing.length && runtime.awHomeMutationToken !== undefined) throw new OutOfLockSourcePreparationRequiredError();
  const visit = async (
    index: number,
    current: CatalogOperationContext,
    candidates: Candidate[],
    preparedCandidates: Map<string, PreparedCatalogSourceCandidate>,
  ): Promise<T> => {
    const sourceId = missing[index];
    if (!sourceId) return action(current, candidates, failures, catalogReadScope, preparedCandidates);
    let entered = false;
    const started = performance.now();
    reportCliPhase(runtime.reporter, 'prepare-source', 'start', { subject: sourceId });
    const previousActive = state.sources[sourceId]?.active ?? null;
    try { return await withCatalogSourceCandidate({
      sourceId,
      cliVersion: options.cliVersion,
      env: options.env,
      signal: options.signal,
      runtime: runtime.catalogGenerationRuntime,
      ...(refresh && previousActive ? { reuseActive: previousActive, preferRemoteObservation: true } : {}),
      opaqueScriptRan,
    }, async (prepared) => {
      entered = true;
      const { resolution, candidate } = prepared;
      reportCliPhase(runtime.reporter, 'prepare-source', 'done', { subject: sourceId, durationMs: performance.now() - started });
      if (previousActive?.snapshotDigest === candidate.snapshotDigest && previousActive.sourceIdentity === candidate.sourceIdentity) {
        return visit(index + 1, current, candidates, preparedCandidates);
      }
      const source = config.config.sources.find((entry) => entry.id === sourceId);
      const inspectImpact = runtime.catalogGenerationRuntime?.inspectSourceImpact ?? inspectCatalogSourceImpact;
      const impact = await inspectImpact({
        sourceId, cwd: options.cwd, env: options.env, sourcePrimary: source?.primary === true,
        mode: 'generation', candidateManifest: resolution.manifest,
        candidateFragmentSnapshot: await readCatalogFragmentGraphSnapshot(resolution.rootDir, resolution.manifest).catch(() => undefined),
      });
      const impactDigest = calculateCatalogSourceImpactDigest(impact);
      const sources = [...current.generationSet.sources.filter((source) => source.sourceId !== sourceId), { ...candidate, sourceId, storeKey: candidate.snapshotDigest, snapshotPath: resolution.rootDir, manifest: resolution.manifest }];
      const generationSetDigest = calculateCatalogGenerationSetDigest(config.digest, current.generationSet.primarySourceId, sources);
      const next: CatalogOperationContext = { generationSet: { ...current.generationSet, sources, generationSetDigest }, generationSetDigest,
        catalog: { ...current.catalog, compositeDigest: generationSetDigest, sources: [...current.catalog.sources.filter((source) => source.sourceId !== sourceId), { sourceId, resolution }] } };
      const nextPrepared = new Map(preparedCandidates);
      nextPrepared.set(sourceId, prepared);
      return visit(index + 1, next, [...candidates, { sourceId, candidate, previousActive, impactDigest }], nextPrepared);
    }); } catch (error) {
      // Failures after entry belong to the callback, not to this provider fetch.
      if (!entered) reportCliPhase(runtime.reporter, 'prepare-source', 'fail', { subject: sourceId, durationMs: performance.now() - started });
      if (entered || !refresh || recoveryInterruptionCode(error, options.signal)) throw error;
      failures.push({ sourceId, code: codeOf(error) });
      return visit(index + 1, current, candidates, preparedCandidates);
    }
  };
  return visit(0, catalog, [], new Map());
}

/** Check without taking AW_HOME write lock whether this command may need out-of-lock source fetch/refresh. */
async function mayRequireOutOfLockSourcePreparation(
  command: 'install' | 'remove' | 'sync',
  plugins: readonly string[],
  options: PublicLifecycleOptions,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (command === 'sync') return options.refresh === true;
  if (command !== 'install') return false;
  try {
    const [config, state] = await Promise.all([
      readCatalogSourcesConfigSnapshot(env),
      readCatalogGenerationState(env),
    ]);
    if (config.config.sources.every((source) => Boolean(state.sources[source.id]?.active))) return false;
    if (plugins.length > 0 && plugins.every((plugin) => {
      const parsed = parsePluginId(plugin);
      return Boolean(parsed.sourceId && state.sources[parsed.sourceId]?.active);
    })) return false;
    return true;
  } catch {
    return true;
  }
}

type PlannedPackage = Omit<PublicCommandProducerResult, 'state'> & { state: 'planned' };
type LifecycleResponse = Omit<Partial<LifecycleData>, 'commandResults'> & {
  dryRun?: true;
  commandResults?: PublicCommandProducerResult[] | PlannedPackage[];
};

// Execution fills commandResults only after publication. Project the frozen actions
// instead, once per shared package, without exposing package records or paths.
function previewPackages(plans: readonly (RecoveryPlan | RetirePlan)[]) {
  const actions: OperationAction[] = plans.flatMap(plan => 'command' in plan ? [
    ...plan.standaloneCommands?.entries.map(entry => entry.action) ?? [],
    ...plan.genericCommandPublications ?? [], ...plan.portableCommandWithdrawals ?? [],
    ...(plan.joint?.children ?? [plan]).flatMap(child => child.nativeGroups.flatMap(group => group.preview.operationPlan?.actions ?? [])),
  ] : [...plan.operationPlan?.actions ?? [], ...(plan.commandWithdrawal ? [plan.commandWithdrawal] : [])]);
  const packages = new Map<string, PlannedPackage>();
  for (const action of actions) {
    if (action.kind === 'syncManagedCommandPackage') {
      const { producer, record, pluginId: selector } = action;
      const packageId = getCommandPackageId(producer);
      const subcommands = record.routes.subcommands.map(({ name }) => name);
      const hasFallback = Boolean(record.routes.fallback);
      packages.set(packageId, { producer, packageId, selector, subcommands, hasFallback,
        invocationSelectors: getManagedCommandInvocationSelectors(selector, record.runtimeConfigScope === 'platform', record.runtimeConfigPlatforms),
        action: action.keepRevision ? 'unchanged' : action.expectedPackage ? 'updated' : 'created',
        availability: subcommands.length || hasFallback ? 'ready' : 'empty', state: 'planned', blockerCodes: [] });
    } else if (action.kind === 'removeManagedCommandPackage') {
      const { producer, packageId, selector } = action;
      packages.set(packageId, { producer, packageId, selector, subcommands: [], hasFallback: false,
        action: 'removed', availability: 'removed', state: 'planned', blockerCodes: [] });
    } else if (action.kind === 'retainManagedCommandPackage' && !packages.has(action.packageId)) {
      const { producer, packageId, selector, subcommands, hasFallback, invocationSelectors, availability } = action;
      packages.set(packageId, { producer, packageId, selector, subcommands, hasFallback, invocationSelectors, availability,
        action: 'unchanged', state: 'planned', blockerCodes: action.errors.map(error => error.code) });
    }
  }
  const nativeToolChanges = operationPlanNativeToolChanges({ actions,
    nativeToolChanges: plans.flatMap(plan => plan.receipt.nativeToolChanges ?? []) });
  return { commandResults: [...packages.values()], nativeToolChanges };
}

export async function runPublicLifecycle(command: 'install' | 'remove' | 'sync', plugins: string[], options: PublicLifecycleOptions,
  input: CommandExecutionContextInput & { catalogGenerationRuntime?: CatalogGenerationServiceRuntime } = {}): Promise<CommandResult<LifecycleResponse>> {
  const id = `plugin.${command}` as const;
  const invalid = (message: string, field?: string) => lifecycleArgumentError(id, 'invalidOptionValue', message, field);
  if (options.dryRun && options.yes) return invalid('--dry-run cannot be combined with --yes.');
  if (options.scope !== undefined && !['user', 'project'].includes(options.scope)) return invalid('Invalid scope. Expected user or project.', 'scope');
  if (options.context !== undefined && !['user', 'project'].includes(options.context)) return invalid('Invalid context. Expected user or project.', 'context');
  if (command !== 'sync' && !options.scope) return lifecycleArgumentError(id, 'missingRequiredOption', 'Specify --scope user or --scope project.', 'scope');
  if (command !== 'sync' && !plugins.length) {
    if (command !== 'remove' || options.only !== 'outputs' || options.scope !== 'project') {
      return lifecycleArgumentError(id, 'missingArgument', 'Specify at least one plugin.');
    }
    if (options.force) return invalid('--force requires an explicit plugin list.', 'force');
  }
  if (command !== 'sync' && options.all) return invalid('--all is only supported for sync.', 'all');
  if (command === 'sync' && options.all && plugins.length) return invalid('Choose either explicit plugins or --all.', 'all');
  if (options.scope === 'project' && options.context === 'user') return invalid('Project scope requires project context.', 'context');
  if (options.only && !['requirements', 'outputs'].includes(options.only)) return invalid('Expected requirements or outputs.', 'only');
  if (options.only === 'outputs' && command !== 'remove' || command === 'sync' && options.only) return invalid('This effect mode is not supported by this command.', 'only');
  if (options.deleteConfig && (command !== 'remove' || options.only)) return invalid('--delete-config requires normal remove.', 'deleteConfig');
  if (options.force && (command !== 'remove' || options.only === 'requirements')) return invalid('--force requires normal remove or remove --only outputs.', 'force');
  if (options.keepDependencies && (command !== 'remove' || options.only)) return invalid('--keep-dependencies requires normal remove.', 'keepDependencies');
  const argumentsTargets = options.targets ?? options.target;
  if (options.only === 'requirements' && (argumentsTargets !== undefined || options.scriptTimeout !== undefined || options.scriptTimeoutMs !== undefined)) return invalid('Requirements-only does not accept target or script timeout options.');
  if (command === 'remove' && options.only !== 'outputs' && argumentsTargets !== undefined) return invalid('Use --only outputs to select removal targets.', 'target');
  let selected: AgentId[] | undefined;
  try { if (argumentsTargets) { selected = normalizeAgents(argumentsTargets); if (!selected.length) return invalid('Specify at least one target.', 'target'); } for (const plugin of plugins) parsePluginId(plugin); }
  catch { return invalid('Invalid plugin selector or target.'); }
  let timeout: number | undefined;
  try { if (options.scriptTimeoutMs !== undefined || options.scriptTimeout !== undefined) timeout = parseScriptTimeoutMs(options.scriptTimeoutMs ?? options.scriptTimeout); }
  catch { return invalid('Script timeout must be between 1000 and 1800000 milliseconds.', 'scriptTimeout'); }
  const context = createCommandExecutionContext({ ...input, env: options.env ?? input.env, interactive: false });
  const env = options.dryRun ? { ...context.env } : context.env;
  const earlyBlocked = (code: string) => commandResult<LifecycleResponse>(id,
    options.dryRun ? { schemaVersion: 3, dryRun: true, proceedable: false, changes: emptyLifecycleChanges(), confirmation: null } : {},
    { status: 'blocked', diagnostics: [publicDiagnostic(code)] });
  let hasUnresolvedSourceForProjectInstall = false;
  if (options.scope === 'project' && plugins.length) {
    try {
      const catalog = await new CatalogPreparationReadScope({ env }).resolve({});
      const commandPlugin = selectsCatalogPluginKind(catalog, plugins, 'command')
        || command === 'remove' && (await listCommandPluginPackages(env)).some((view) => view.pluginKind === 'command'
          && plugins.some((id) => id === view.selector || id === view.owner.producer.pluginName));
      if (commandPlugin) {
        return earlyBlocked('commandPluginUserScopeOnly');
      }
      hasUnresolvedSourceForProjectInstall = command === 'install'
        && catalog.catalog.sources.some(({ resolution }) => !resolution);
    } catch { /* Report concrete source and workspace failures through normal preparation. */ }
  }
  let work: Awaited<ReturnType<typeof resolveWorkContext>>;
  try { work = await resolveWorkContext({ cwd: options.cwd, scope: options.scope as Scope | undefined, context: options.context as Scope | undefined }); }
  catch (error) {
    if (hasUnresolvedSourceForProjectInstall) {
      try {
        const recovery = { cwd: options.cwd, cliVersion: options.cliVersion, env, signal: context.signal };
        const commandPlugin = await withPreparedSources(recovery, plugins, false, true, context,
          async (candidate) => selectsCatalogPluginKind(candidate, plugins, 'command'));
        if (commandPlugin) return earlyBlocked('commandPluginUserScopeOnly');
      } catch { /* Keep the original work-context error. */ }
    }
    return earlyBlocked(codeOf(error));
  }
  const execute = (token?: AwHomeMutationToken) =>
    executePublicLifecycle(command, plugins, options, context, { work, selected, timeout, token, catalogGenerationRuntime: input.catalogGenerationRuntime });
  if (options.dryRun) {
    try {
      const packages: ReturnType<typeof previewPackages> = { commandResults: [], nativeToolChanges: [] };
      const result = await executePublicLifecycle(command, plugins, options, { ...context, env }, { work, selected, timeout, packages, catalogGenerationRuntime: input.catalogGenerationRuntime });
      if (result.status === 'failed') return result;
      return { ...result, data: { ...result.data, ...packages, dryRun: true, proceedable: result.data.proceedable ?? result.status === 'success', changes: emptyLifecycleChanges() } };
    } catch (error) { return earlyBlocked(codeOf(error)); }
  }
  // Never hold AW_HOME write lock across remote source fetch/refresh or unconfirmed previews.
  // Warm confirmed commands with all needed sources already Active keep the single-lock fast path.
  if (options.yes !== true || await mayRequireOutOfLockSourcePreparation(command, plugins, options, env)) {
    return execute();
  }
  let entered = false;
  try {
    return await withAwHomeMutationLock({ env, signal: context.signal,
      onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status), action: (token) => {
        entered = true;
        return execute(token);
      } });
  } catch (error) {
    if (error instanceof OutOfLockSourcePreparationRequiredError) return execute();
    // Before this lease's action starts, we know no effects were dispatched,
    // but have not observed intent, preferences or the selected placements.
    const data: Partial<LifecycleData> = entered ? {} : {
      schemaVersion: 3, changes: emptyLifecycleChanges(),
    };
    return commandResult(id, data, { status: 'blocked', diagnostics: [publicDiagnostic(codeOf(error))] });
  }
}

async function executePublicLifecycle(
  command: 'install' | 'remove' | 'sync', plugins: string[], options: PublicLifecycleOptions,
  context: ReturnType<typeof createCommandExecutionContext>,
  prepared: { work: Awaited<ReturnType<typeof resolveWorkContext>>; selected?: AgentId[]; timeout?: number; token?: AwHomeMutationToken; packages?: ReturnType<typeof previewPackages>; catalogGenerationRuntime?: CatalogGenerationServiceRuntime },
): Promise<CommandResult<LifecycleData>> {
  const id = `plugin.${command}` as const;
  const { work, selected, timeout, token } = prepared;
  const env = context.env;
  const argumentsTargets = options.targets ?? options.target;
  const scope = options.scope as Scope | undefined;
  const onContention = (status: 'start' | 'done' | 'fail') => reportCliPhase(context.reporter, 'wait-lock', status);
  const location = { cwd: work.projectRoot ?? options.cwd, scope: scope ?? work.context, env, signal: context.signal, onContention, token };
  const preferences = await observePreferences(location);
  if (!options.only && preferences.state !== 'valid' && preferences.state !== 'absent' && !options.dryRun) return commandResult<LifecycleData>(id, {}, { status: 'blocked', diagnostics: [publicDiagnostic('deploymentPreferencesInvalid')] });
  const enabled = preferences.state === 'valid' ? preferences.value.targets : [];
  const targets = options.only === 'requirements' ? [] : options.only === 'outputs' ? selected ?? (plugins.length ? [] : enabled)
    : enabled.filter(target => !selected || selected.includes(target));
  const observation = await observeIntent(location);
  const data = createLifecycleData({ plugins: [...plugins], scope: scope ?? null, context: work.context, targets,
    targetOrigin: selected ? 'argument' : targets.length ? 'preference' : 'none',
    mode: options.only === 'requirements' ? 'requirements-only' : options.only === 'outputs' ? 'outputs-only' : 'apply' },
  { state: observation.state, ...('digest' in observation ? { digest: observation.digest } : {}),
    roots: observation.state === 'valid' ? observation.value.roots.map((root) => root.pluginId) : observation.state === 'absent' ? [] : null },
  { scopes: work.scopes, currentProject: work.context === 'project', otherProjects: 'unobserved' });
  const blocked = (code: string) => {
    const diagnostics = [publicDiagnostic(code)];
    return commandResult(id, data, { status: Object.values(data.changes).some((value) => value !== 'none') ? 'partial' : 'blocked', diagnostics,
      nextActions: projectPublicNextAction(deriveRecoveryFrontier({ diagnostics })) });
  };
  const confirm = (plan: LifecycleConfirmation = {}): boolean => {
    const review = deriveConfirmation({ kind: 'lifecycle', ...plan, provided: options.yes });
    data.confirmation = review;
    if (prepared.packages && plan.plans) Object.assign(prepared.packages, previewPackages(plan.plans));
    return !review.required || review.provided;
  };
  const addConfirmationRetry = (result: CommandResult<LifecycleData>, canRetry: boolean, previews: readonly RecoveryReceipt[]): void => {
    const hasOtherError = result.diagnostics.some(({ severity }) => severity === 'error');
    result.diagnostics.push(publicDiagnostic('confirmationRequired'));
    if (!canRetry || hasOtherError && !data.proceedable) {
      if (hasOtherError && !result.nextActions.length) result.nextActions.push({
        kind: 'manual', message: 'Resolve the reported diagnostics before retrying the operation.',
      });
      return;
    }

    // The preview has not executed. Keep prerequisites from its actual evidence.
    const prerequisites = previews.flatMap((receipt) => projectPublicNextAction(deriveReceiptRecoveryFrontier(receipt, {
      confirmationPreview: true, includeDeploymentExclusions: data.request.mode === 'apply' && command !== 'remove',
    })));
    result.nextActions = [...new Map(prerequisites.map((action) => [JSON.stringify(action), action])).values()];

    const argv = ['aw', 'plugin', command, ...plugins];
    if (scope) argv.push('--scope', scope);
    if (options.context) argv.push('--context', options.context);
    for (const target of argumentsTargets ?? []) argv.push('--target', target);
    if (options.only) argv.push('--only', options.only);
    if (options.refresh) argv.push('--refresh');
    if (options.rebuild) argv.push('--rebuild');
    if (options.deleteConfig) argv.push('--delete-config');
    if (options.keepDependencies) argv.push('--keep-dependencies');
    if (options.force) argv.push('--force');
    if (timeout !== undefined) argv.push('--script-timeout', String(timeout));
    result.nextActions.push(buildConfirmationRetryAction({ commandId: id, argv,
      requiresSameCwd: scope === 'project' || options.context !== 'user', preserveExplicitJson: options.explicitJson }));
  };
  const confirmationRequired = (receipt: RecoveryReceipt | undefined, canRetry: boolean): CommandResult<LifecycleData> => {
    const result = receipt ? receiptResult(id, data, receipt) : commandResult(id, data);
    result.status = Object.values(data.changes).some((value) => value !== 'none') ? 'partial' : 'blocked';
    addConfirmationRetry(result, canRetry, receipt ? [receipt] : []);
    return result;
  };
  // The existing install scheduler knows when each actual target starts and
  // settles. Keep timing in the invocation's observer, never in the receipt.
  const targetTiming = new Map<string, number>();
  const settled = new Set<string>();
  const targetKey = (pluginId: string, target: string | null, scope: Scope): string => JSON.stringify([pluginId, target, scope]);
  const reportTargetPhase = (pluginId: string, target: RecoveryReceipt['targetResults'][number]['agent'], scope: Scope,
    phase: 'start' | 'verifying' | 'success' | 'failure' | 'skipped', details: { durationMs?: number; unchanged?: boolean; reasonCode?: string } = {}): void => {
    try {
      const plugin = parsePluginId(pluginId);
      void Promise.resolve(context.reporter.event({ type: 'rebuild:target',
        source: { plugin: plugin.pluginName, ...(target !== 'generic' ? { platform: target } : {}), scope, action: command },
        data: { phase, pluginId, target, ...details },
      })).catch(() => undefined);
    } catch { /* progress observers cannot fail the command */ }
  };
  const runtime: RebuildCommandRuntime & { reporter: CommandReporter } = { ...context, scriptTimeoutMs: timeout, directCli: true, invocationCwd: options.cwd,
    onInstallPlan: options.onInstallPlan,
    awHomeMutationToken: token, prepareLockedExecution: token !== undefined && options.yes === true && command !== 'remove' && !options.only,
    onInstallTargetState: (identity, state, reasonCode) => {
      if (!identity.pluginId) return;
      const key = targetKey(identity.pluginId, identity.platform, identity.scope);
      const start = targetTiming.get(key);
      if (state === 'running') {
        if (start !== undefined) return;
        settled.delete(key);
        targetTiming.set(key, performance.now());
        reportTargetPhase(identity.pluginId, identity.platform, identity.scope, 'start');
      } else if (state === 'verifying') {
        reportTargetPhase(identity.pluginId, identity.platform, identity.scope, state);
      } else {
        targetTiming.delete(key);
        settled.add(key);
        reportTargetPhase(identity.pluginId, identity.platform, identity.scope,
          state === 'failed' ? 'failure' : state === 'skipped' ? 'skipped' : 'success', {
            ...(start !== undefined ? { durationMs: performance.now() - start } : {}),
            ...(state === 'unchanged' ? { unchanged: true } : {}),
            ...(reasonCode ? { reasonCode } : {}),
          });
      }
    },
    onInstallProgress: (progress) => {
      try { void Promise.resolve(context.reporter.event({ type: 'install:progress', data: progress })).catch(() => undefined); }
      catch { /* progress observers cannot fail the command */ }
    },
  };
  runtime.catalogGenerationRuntime = { debugLogger: context.debugLogger, ...prepared.catalogGenerationRuntime, onContention };
  // Interrupted and cleanup paths can settle without a scheduler callback.
  const reportFinishedTargets = (receipt: RecoveryReceipt): void => {
    for (const target of receipt.targetResults) {
      const key = targetKey(target.pluginId, target.agent, target.scope);
      if (settled.has(key)) continue;
      const timing = targetTiming.get(key);
      targetTiming.delete(key);
      const executed = ['applied', 'failed', 'partial'].includes(target.execution);
      if (!executed && !timing) continue;
      const unchanged = !executed && !target.blockers.length;
      const phase = (target.execution === 'applied' || unchanged) && !target.blockers.length ? 'success' : 'failure';
      reportTargetPhase(target.pluginId, target.agent, target.scope, phase, {
        ...(timing !== undefined ? { durationMs: performance.now() - timing } : {}),
        ...(phase === 'failure' ? { reasonCode: target.blockers[0]?.code ?? 'targetApplyFailed' } : {}),
        ...(unchanged ? { unchanged: true } : {}),
      });
    }
  };
  const preparePlan = (...args: Parameters<typeof prepareRecovery>) => withCliPhase(context.reporter, 'prepare-recovery',
    () => prepareRecovery(...args), { failed: (plan) => plan.blockExecution === true });
  const recovery: RecoveryOptions = { ...location, scope, context: work.context, signal: context.signal, cliVersion: options.cliVersion, targets: selected ? targets : undefined, yes: options.yes, force: options.force, keepDependencies: options.keepDependencies, scriptTimeoutMs: timeout, interactive: false, ...(options.dryRun ? { dryRun: true } : {}) };
  try {
    if (command === 'remove' && options.only === 'requirements') {
      if (plugins.some((plugin) => !parsePluginId(plugin).sourceId)) return lifecycleArgumentError(id, 'invalidArguments', 'Requirements-only removal requires source-qualified plugin IDs.');
      confirm();
      if (options.dryRun) return observation.state === 'valid' || observation.state === 'absent'
        ? commandResult(id, data) : blocked('pluginIntentStateInvalid');
      return receiptResult(id, data, await intentRemove({ ...location, selectors: plugins }));
    }
    if (options.only !== 'outputs' && options.only !== 'requirements' && preferences.state !== 'valid' && preferences.state !== 'absent') return blocked('deploymentPreferencesInvalid');
    const previewResult = (result: CommandResult<LifecycleData>, invalid: boolean): CommandResult<LifecycleData> => {
      const blocked = invalid || result.diagnostics.some(entry => entry.severity === 'error');
      result.status = data.proceedable === undefined ? blocked ? 'blocked' : 'success'
        : !data.proceedable ? 'blocked' : data.skippedBlockedTargets?.length ? 'partial' : 'success';
      return result;
    };
    const applyPlan = async (
      plan: RecoveryPlan,
      sourceActivation?: SourceActivationNode,
      executionRuntime: RebuildCommandRuntime & { reporter: CommandReporter } = runtime,
    ): Promise<CommandResult<LifecycleData>> => {
      if (command !== 'remove') Object.assign(data, projectPlanReadiness(plan));
      if (options.dryRun) {
        try {
          confirm({ plans: [plan], sourceActivation });
          return previewResult(receiptResult(id, data, plan.receipt), plan.blockExecution);
        }
        finally { await plan.context.dispose(); }
      }
      if (!confirm({ plans: [plan], sourceActivation })) {
        const result = confirmationRequired(plan.receipt,
          data.proceedable ?? (!plan.blockExecution && !plan.receipt.targetResults.some(({ blockers }) => blockers.length)));
        await plan.context.dispose();
        return result;
      }
      receiptResult(id, data, plan.receipt);
      try {
        const receipt = await executeRecovery(plan, { yes: options.yes, runtime: executionRuntime });
        reportFinishedTargets(receipt);
        return receiptResult(id, data, receipt);
      } catch (error) {
        if (error instanceof RecoveryInterruptedError) {
          reportFinishedTargets(error.receipt);
          return receiptResult(id, data, error.receipt);
        }
        const current = await observeIntent(location);
        if (current.state === 'valid') {
          if (current.digest !== data.requirements.digest) data.changes.requirements = 'changed';
          data.requirements = { state: 'valid', digest: current.digest, roots: current.value.roots.map((root) => root.pluginId) };
        } else if (current.state !== data.requirements.state) data.changes.requirements = 'unknown';
        if (!['operationReviewStale', 'awHomeMutationLocked', 'awHomeMutationLockTimeout'].includes(codeOf(error))) data.changes.outputs = 'unknown';
        return blocked(codeOf(error));
      }
    };
    if (options.only === 'outputs') {
      if (!plugins.length && !selected) {
        if (preferences.state !== 'valid' && preferences.state !== 'absent') return blocked('deploymentPreferencesInvalid');
        if (!targets.length) return blocked('noTargetsEnabled');
      }
      const catalog = await new CatalogPreparationReadScope(recovery).resolve({}).catch(() => undefined);
      const installed = await listCommandPluginPackages(env);
      const matchesInstalledCommand = (selector: string): boolean => {
        const parsed = parsePluginId(selector);
        const matches = installed.filter((view) => view.pluginKind === 'command'
          && (parsed.sourceId ? view.selector === selector : parsePluginId(view.selector).pluginName === parsed.pluginName));
        return parsed.sourceId ? matches.length > 0 : matches.length === 1;
      };
      const commandIds = plugins.filter((selector) => (catalog ? selectsCatalogPluginKind(catalog, [selector], 'command') : false)
        || matchesInstalledCommand(selector));
      const hostIds = plugins.filter((selector) => !commandIds.includes(selector));
      if (hostIds.length && !targets.length) {
        return lifecycleArgumentError(id, 'invalidOptionValue', 'Outputs-only requires at least one explicit target for host plugins.', 'target');
      }
      if (commandIds.length && location.scope === 'project') return blocked('commandPluginUserScopeOnly');
      if (location.scope === 'project') {
        const discovery = plugins.length ? undefined : await discoverProjectOutputCleanupSelectors({
          projectRoot: location.cwd, env, targets, intent: observation, catalog, installedCommands: installed,
        });
        const hostPluginIds = discovery?.hostPluginIds ?? hostIds;
        const inventoryErrors: CatalogSourceInventoryError[] = [...(discovery?.inventoryErrors ?? [])];
        const plan = hostPluginIds.length ? await preparePlan('cleanup', hostPluginIds, { ...recovery, targets }, runtime) : undefined;
        // Native unregistration may exist only in the frozen deployment effects.
        const hasOutputs = plan?.plannedImpact.outputs || plan?.nativeGroups.some(group =>
          group.preview.operationPlan?.deploymentPlans?.some(deployment => deployment.effects.length));
        // Explicit selectors bypass discovery. Another platform's outputs say nothing about retained rules.
        if (plugins.length) {
          for (const target of targets) {
            if (target === 'opencode' || target === 'grok') {
              await inventoryPermissionComponents(location, target, location.cwd, inventoryErrors, { strict: true, pluginIds: hostPluginIds });
            }
          }
        }
        let result = commandResult<LifecycleData>(id, data);
        if (plan) {
          if (hasOutputs || plugins.length && !inventoryErrors.length) result = await applyPlan(plan);
          else {
            // A retained intent alone needs no confirmation. Never execute a blocked, empty cleanup.
            await plan.context.dispose();
            if (plan.blockExecution || plan.receipt.blockers.length || plan.receipt.targetResults.some(target => target.blockers.length)) {
              result = previewResult(receiptResult(id, data, plan.receipt), true);
            }
          }
        }
        const diagnostics: typeof result.diagnostics = [];
        for (const error of inventoryErrors) {
          const diagnostic = inventoryRecoveryDiagnostic(error);
          if (error.kind !== 'permissionConfigurationPathUnconfirmed' && error.kind !== 'grokProjectAuthorizationDenied') {
            // A named cleanup may have outputs only on another platform. Deduplicate against the affected host.
            if (discovery || !hasOutputs || !result.diagnostics.some(entry =>
              (entry.code === 'permissionOwnershipDegraded' || entry.code === 'stateInventoryFailed')
              && entry.subject?.target === diagnostic.subject?.target)) {
              diagnostics.push(publicDiagnostic(diagnostic));
            }
          } else if (!hasOutputs) {
            diagnostics.push(publicDiagnostic({ ...diagnostic, code: error.kind, message: error.message }));
          } else if (!result.diagnostics.some(entry => entry.code === 'permissionOwnershipDegraded'
            && entry.subject?.target === diagnostic.subject?.target)) {
            // The batch may only have outputs on another platform, with no package to report the retained rules.
            const reasonCode = error.kind === 'grokProjectAuthorizationDenied' ? 'grok-project-trust-required' : 'permission-config-path-unconfirmed';
            result.diagnostics.push(publicDiagnostic({ code: 'permissionOwnershipDegraded', message: error.message,
              detail: { reasonCode } }, diagnostic.subject, 'warning'));
          }
        }
        if (diagnostics.length) {
          const existingDiagnostics = new Set(result.diagnostics.map(entry => JSON.stringify(entry)));
          for (const entry of diagnostics) {
            const key = JSON.stringify(entry);
            if (!existingDiagnostics.has(key)) {
              existingDiagnostics.add(key);
              result.diagnostics.push(entry);
            }
          }
          const existingActions = new Set(result.nextActions.map(action => JSON.stringify(action)));
          const addedActions: typeof result.nextActions = [];
          const actions = projectPublicNextAction(deriveRecoveryFrontier({ diagnostics }));
          for (const diagnostic of diagnostics) {
            if (diagnostic.code === 'permissionConfigurationPathUnconfirmed') actions.push({ kind: 'manual', message: diagnostic.message });
          }
          for (const action of actions) {
            const key = JSON.stringify(action);
            if (!existingActions.has(key)) {
              existingActions.add(key);
              addedActions.push(action);
            }
          }
          if (addedActions.length) result.nextActions.unshift(...addedActions);
          result.status = data.changes.outputs === 'none' ? 'blocked' : 'partial';
        }
        return result;
      }
      if (!commandIds.length) {
        return await applyPlan(await preparePlan('cleanup', hostIds, { ...recovery, targets }, runtime));
      }
      if (!hostIds.length) {
        return await applyPlan(await preparePlan('uninstall', commandIds, { ...recovery, targets, commandOutputsOnly: true }, runtime));
      }
      const plans: RecoveryPlan[] = [];
      let result: CommandResult<LifecycleData> = commandResult(id, data);
      const appendOutputsReceipt = (receipt: RecoveryReceipt) => {
        const { nodeResults, rootResults, remainingTargets } = data;
        const previousProducers = { commandResults: data.commandResults, nativeToolChanges: data.nativeToolChanges };
        const previousDiagnostics = result.diagnostics;
        const previousActions = result.nextActions;
        result = receiptResult(id, data, receipt);
        mergeProducerResults(previousProducers, data);
        data.nodeResults = [...nodeResults, ...data.nodeResults];
        data.rootResults = [...rootResults, ...data.rootResults];
        data.remainingTargets = [...remainingTargets, ...data.remainingTargets];
        data.request.plugins = plugins;
        result.diagnostics.unshift(...previousDiagnostics);
        result.nextActions = [...new Map([...previousActions, ...result.nextActions].map((entry) => [JSON.stringify(entry), entry])).values()];
      };
      try {
        plans.push(await preparePlan('uninstall', commandIds, { ...recovery, targets, commandOutputsOnly: true }, runtime));
        plans.push(await preparePlan('cleanup', hostIds, { ...recovery, targets }, runtime));
        const invalidPlan = plans.find((plan) => plan.blockExecution || plan.receipt.targetResults.some((target) => target.blockers.length > 0));
        const authorized = confirm({ plans });
        if (options.dryRun || invalidPlan || !authorized) {
          for (const plan of plans) appendOutputsReceipt(plan.receipt);
          if (options.dryRun) return previewResult(result, Boolean(invalidPlan));
          result.status = 'blocked';
          if (!invalidPlan) addConfirmationRetry(result, true, plans.map(({ receipt }) => receipt));
          return result;
        }
        return await withAwHomeMutationLock({ env, token, signal: context.signal, onContention, action: async (lockToken) => {
          const receipts: RecoveryReceipt[] = [];
          for (let index = 0; index < plans.length; index++) {
            const plan = plans[index]!;
            try {
              const receipt = await executeRecovery(plan, { yes: options.yes, runtime: { ...runtime, awHomeMutationToken: lockToken } });
              reportFinishedTargets(receipt);
              receipts.push(receipt);
              appendOutputsReceipt(receipt);
            } catch (error) {
              for (const remaining of plans.slice(index)) appendOutputsReceipt(remaining.receipt);
              data.changes.outputs = 'unknown';
              result.status = 'partial';
              result.diagnostics.push(publicDiagnostic(codeOf(error)));
              return result;
            }
          }
          data.request.plugins = plugins;
          if (receipts.some((receipt) => !receipt.ok)) result.status = Object.values(data.changes).some((value) => value !== 'none') ? 'partial' : 'blocked';
          return result;
        } });
      } finally {
        await Promise.all(plans.map((plan) => plan.context.dispose()));
      }
    }
    if (command === 'remove') {
      const catalogReadScope = new CatalogPreparationReadScope({ ...recovery, mutationToken: runtime.awHomeMutationToken });
      const catalog = await catalogReadScope.resolve({});
      let selectable = data.requirements.roots ?? [];
      if (plugins.some((selector) => !parsePluginId(selector).sourceId)) {
        const snapshot = await readJointDemand({ ...recovery, catalogOperationContext: catalog, catalogReadScope });
        const original = location.scope === 'project' ? snapshot.project! : snapshot.user;
        const demand = deriveJointDemand(snapshot);
        const commandIds = location.scope === 'user'
          ? [...demand.graph.providers.values()].filter((node) => node.kind === 'command').map(({ pluginId }) => pluginId) : [];
        const packages = location.scope === 'user' ? await listCommandPluginPackages(env) : [];
        selectable = [...new Set([...commandIds, ...packages.filter((view) => view.pluginKind === 'command').map(({ selector }) => selector), ...(original.roots ?? []).map((root) => root.pluginId),
          ...demand.placements.filter((placement) => placement.scope === location.scope).map((placement) => placement.pluginId)])];
      }
      const exact: string[] = [];
      for (const selector of plugins) {
        const parsed = parsePluginId(selector);
        const matches = parsed.sourceId ? [selector] : selectable.filter((pluginId) => parsePluginId(pluginId).pluginName === parsed.pluginName);
        if (matches.length !== 1) return blocked('pluginSelectorAmbiguous');
        exact.push(matches[0]!);
      }
      const retired: string[] = []; const active: string[] = [];
      const validatedSources = new Set<string>();
      for (const plugin of exact) {
        const parsed = parsePluginId(plugin); const source = catalog.catalog.sources.find((entry) => entry.sourceId === parsed.sourceId)?.resolution;
        if (!source) return blocked('sourceActiveUnavailable');
        if (!validatedSources.has(source.sourceId)) {
          await CatalogPreparationReadScope.validateEntries(catalogReadScope, source);
          validatedSources.add(source.sourceId);
        }
        (source.manifest.entries.some((entry) => entry.name === parsed.pluginName) ? active : retired).push(plugin);
      }
      const plans: Array<RecoveryPlan | RetirePlan> = [];
      let result: CommandResult<LifecycleData> = commandResult(id, data);
      const appendReceipt = (receipt: RecoveryReceipt) => {
        const { nodeResults, rootResults, remainingTargets } = data;
        const previousProducers = { commandResults: data.commandResults, nativeToolChanges: data.nativeToolChanges };
        const previousDiagnostics = result.diagnostics;
        const previousActions = result.nextActions;
        result = receiptResult(id, data, receipt);
        mergeProducerResults(previousProducers, data);
        data.nodeResults = [...nodeResults, ...data.nodeResults];
        data.rootResults = [...rootResults, ...data.rootResults];
        data.remainingTargets = [...remainingTargets, ...data.remainingTargets];
        data.request.plugins = exact;
        result.diagnostics.unshift(...previousDiagnostics);
        result.nextActions = [...new Map([...previousActions, ...result.nextActions].map((entry) => [JSON.stringify(entry), entry])).values()];
      };
      const singleActiveRemove = token !== undefined && options.yes === true && !options.only && active.length > 0 && retired.length === 0;
      try {
        if (active.length) plans.push(await preparePlan('uninstall', active, { ...recovery, retiringCatalogRoots: retired },
          { ...runtime, catalogReadScope, prepareLockedExecution: singleActiveRemove }));
        for (const selector of retired) plans.push(await withCliPhase(context.reporter, 'prepare-recovery', () => prepareRetire({ ...location, selector, signal: context.signal, cliVersion: options.cliVersion, yes: options.yes, ...(options.dryRun ? { dryRun: true } : {}), deleteConfig: options.deleteConfig, force: options.force, preservePreferences: true }, runtime,
          { catalogReadScope, catalogOperationContext: catalog }), { failed: (plan) => plan.receipt.blockers.length > 0 }));
        const invalidPlan = plans.find((plan) => 'blockExecution' in plan
          ? plan.blockExecution || plan.receipt.targetResults.some((target) => target.blockers.length > 0)
          : plan.receipt.blockers.length > 0);
        const authorized = confirm({ plans, deleteConfigPluginIds: options.deleteConfig ? exact : undefined });
        if (options.dryRun || invalidPlan || !authorized) {
          for (const plan of plans) appendReceipt(plan.receipt);
          if (options.dryRun) return previewResult(result, Boolean(invalidPlan));
          result.status = 'blocked';
          if (!invalidPlan) addConfirmationRetry(result, true, plans.map(({ receipt }) => receipt));
          return result;
        }
        return await withAwHomeMutationLock({ env, token, ...(singleActiveRemove ? { tracksWrites: true as const } : {}), signal: context.signal, onContention, action: async (token) => {
          const receipts: RecoveryReceipt[] = [];
          for (let index = 0; index < plans.length; index++) {
            const plan = plans[index]!;
            // Previous removals in this same lock changed only the selected roots.
            // Retain all original output and ownership evidence for subsequent plans.
            if (index > 0 && !('command' in plan)) {
              const current = await observeIntent(location);
              plan.intentEvidence = `${current.state}:${'rawDigest' in current ? current.rawDigest ?? '' : ''}`;
            }
            try {
              const receipt = 'command' in plan ? await executeRecovery(plan, { yes: options.yes, runtime: { ...runtime, awHomeMutationToken: token } })
                : await executeRetire(plan, { yes: true, runtime: { ...runtime, awHomeMutationToken: token } });
              reportFinishedTargets(receipt);
              receipts.push(receipt); appendReceipt(receipt);
            } catch (error) {
              for (const remaining of plans.slice(index)) appendReceipt(remaining.receipt);
              const current = await observeIntent(location);
              if (current.state === 'valid') {
                if (observation.state !== 'valid' || current.digest !== observation.digest) data.changes.requirements = 'changed';
                data.requirements = { state: 'valid', digest: current.digest, roots: current.value.roots.map((root) => root.pluginId) };
              } else data.changes.requirements = 'unknown';
              data.changes.outputs = 'unknown'; result.status = 'partial'; result.diagnostics.push(publicDiagnostic(codeOf(error)));
              return result;
            }
          }
          data.request.plugins = exact;
          if (options.deleteConfig && receipts.every((receipt) => receipt.declarationChanged || receipt.ok)) {
            advanceAwHomeMutationEpoch(token);
            for (const plugin of active) {
              const parsed = parsePluginId(plugin); const source = catalog.catalog.sources.find((entry) => entry.sourceId === parsed.sourceId)!.resolution!;
              const deleted = await deletePluginConfigStore({ ...location, scope: 'user', sourceId: parsed.sourceId, sourceIdentity: source.sourceIdentity, pluginName: parsed.pluginName });
              if (deleted.deleted) data.changes.config = 'changed';
            }
          }
          if (receipts.some((receipt) => !receipt.ok)) result.status = Object.values(data.changes).some((value) => value !== 'none') ? 'partial' : 'blocked';
          return result;
        } });
      } catch (error) {
        result.status = Object.values(data.changes).some((value) => value !== 'none') ? 'partial' : 'blocked';
        result.diagnostics.push(publicDiagnostic(codeOf(error))); return result;
      } finally { await Promise.all(plans.map((plan) => plan.context.dispose())); }
    }
    let selectedPlugins = plugins;
    let projectIntentRoots: string[] = location.scope === 'project' && observation.state === 'valid'
      ? observation.value.roots.map((root) => root.pluginId) : [];
    if (command === 'sync' && !plugins.length) {
      const intents = await Promise.all(work.scopes.map((scope) => observeIntent({ ...location, scope })));
      selectedPlugins = [...new Set(intents.flatMap((intent) => intent.state === 'valid' ? intent.value.roots.map((root) => root.pluginId) : []))];
      const projectIntent = intents[work.scopes.indexOf('project')];
      if (projectIntent?.state === 'valid') projectIntentRoots = projectIntent.value.roots.map((root) => root.pluginId);
    }
    type PreparedSourcesOutcome =
      | { kind: 'done'; result: CommandResult<LifecycleData> }
      | {
          kind: 'execute-locked';
          selectors: string[];
          sourceActivation?: SourceActivationNode;
          sourceActivatedInCurrentCommand: boolean;
          failures: SourceFailure[];
          reviewedRoots?: JointRootTarget[];
        }
      | { kind: 'add-requirements' };
    const runWithSourceFailures = async (
      run: () => CommandResult<LifecycleData> | Promise<CommandResult<LifecycleData>>,
      failures: readonly SourceFailure[],
      reviewedRoots?: JointRootTarget[],
    ): Promise<CommandResult<LifecycleData>> => {
      if (!failures.length) return run();
      const roots = reviewedRoots ?? deriveJointDemand(await readJointDemand(recovery)).roots;
      const failedSources = new Map(failures.map(({ sourceId, code }) => [sourceId, code]));
      const failedTargets = new Map<string, { root: JointRootTarget; diagnostic: ReturnType<typeof publicDiagnostic> }>();
      for (const root of roots) {
        const { pluginId, target, scope } = root;
        const { sourceId, pluginName } = parsePluginId(pluginId);
        const code = sourceId && failedSources.get(sourceId);
        if (!code || !targets.includes(target) || !(selectedPlugins.includes(pluginId) || selectedPlugins.includes(pluginName))) continue;
        const diagnostic = publicDiagnostic(code, { pluginId, sourceId, target, scope });
        failedTargets.set(targetKey(pluginId, target, scope), { root, diagnostic });
      }
      // The scheduler only sees healthy selectors. Announce the other roots before its plan starts.
      if (!options.dryRun) {
        for (const { root } of failedTargets.values()) {
          reportTargetPhase(root.pluginId, root.target, root.scope, 'skipped', { reasonCode: 'sourceRefreshFailed' });
        }
      }
      const result = await run();
      const validResults = !options.dryRun && result.status !== 'blocked' && data.nodeResults.some((target) =>
        !failedSources.has(parsePluginId(target.pluginId).sourceId!) && ['applied', 'no-op'].includes(target.execution));
      const sourceDiagnostics = failures.map(({ code, sourceId }) => publicDiagnostic({ code, message: 'The Catalog source could not be refreshed.',
        detail: { reasonCode: 'sourceRefreshFailed' }, subject: { sourceId } }));
      result.diagnostics.push(...sourceDiagnostics);
      const skipped = new Map(data.skippedBlockedTargets?.map(item => [targetKey(item.pluginId, item.target, item.scope), item]));
      for (const [key, { root: { pluginId, target, scope }, diagnostic }] of failedTargets) {
        const failed: RecoveryTarget = { pluginId, agent: target, scope, delivery: null,
          execution: 'not-run', observation: 'unknown', requiredBy: [pluginId], blockers: [diagnostic], relation: 'root',
          requirementScope: scope, satisfaction: 'unknown' };
        data.nodeResults.push(projectLifecycleNode(failed));
        data.rootResults.push(projectRootTarget(failed));
        data.remainingTargets.push({ pluginId, target, scope });
        result.diagnostics.push(diagnostic);
        skipped.set(key, { pluginId, target, scope, blockerCode: diagnostic.code, recoveryHintKey: 'sourceRefreshFailed' });
      }
      data.skippedBlockedTargets = [...skipped.values()];
      const sourceActions = projectPublicNextAction(deriveRecoveryFrontier({ diagnostics: sourceDiagnostics }));
      const sourceCommands = new Set(sourceActions.flatMap((action) => action.kind === 'command' ? [JSON.stringify(action.argv)] : []));
      result.nextActions = [...sourceActions, ...result.nextActions.filter((action) =>
        action.kind !== 'command' || !sourceCommands.has(JSON.stringify(action.argv)))];
      data.request.plugins = [...selectedPlugins];
      data.allSatisfied = null; data.inSync = null;
      if (options.dryRun) data.proceedable ??= false;
      result.status = options.dryRun && data.proceedable || validResults || Object.values(data.changes).some((value) => value !== 'none') ? 'partial' : 'blocked';
      return result;
    };
    const outcome = await withPreparedSources<PreparedSourcesOutcome>(recovery, selectedPlugins, command === 'sync' && options.refresh === true, command === 'install', runtime, async (catalog, candidates, failures, catalogReadScope, preparedCandidates) => {
      const belongsToFailedSource = (selector: string) => {
        const parsed = parsePluginId(selector);
        if (parsed.sourceId) return failures.some((failure) => failure.sourceId === parsed.sourceId);
        const sources = catalog.catalog.sources.filter((source) => source.resolution?.manifest.entries.some((entry) => entry.name === parsed.pluginName));
        return sources.length === 1 && failures.some((failure) => failure.sourceId === sources[0]!.sourceId);
      };
      const healthySelectors = () => selectedPlugins.filter((selector) => !belongsToFailedSource(selector));
      let reviewedRoots: JointRootTarget[] | undefined;
      const withSourceFailures = (run: Parameters<typeof runWithSourceFailures>[0]) => runWithSourceFailures(run, failures, reviewedRoots);
      if (scope === 'project' && selectsCatalogPluginKind(catalog, healthySelectors(), 'command')) return { kind: 'done', result: blocked('commandPluginUserScopeOnly') };
      if (command === 'install' && !options.only && !targets.length && selectsCatalogPluginKind(catalog, healthySelectors(), 'host')) return { kind: 'done', result: blocked('noTargetsEnabled') };
      const candidatePreviewMode = candidates.length ? { catalogContextMode: 'pinned' as const } : {};
      const preparedOptions = { ...recovery, catalogOperationContext: catalog, ...candidatePreviewMode };
      const sourceStageOnly = command === 'sync' && options.refresh === true && candidates.length > 0;
      const sourceActivation = candidates.length ? planSourceActivation(candidates.map((candidate) => ({
        ...candidate, configDigest: catalog.generationSet.configDigest,
        requiresConfirmation: sourceStageOnly || candidate.previousActive !== null,
      }))) : undefined;
      let preview: RecoveryPlan | undefined;
      if (failures.length && !healthySelectors().length) {
        confirm();
        return { kind: 'done', result: await withSourceFailures(() => commandResult(id, data)) };
      }
      if (!candidates.length && token === undefined && options.yes === true && !options.dryRun && options.only !== 'requirements') {
        return {
          kind: 'execute-locked',
          selectors: healthySelectors(),
          sourceActivatedInCurrentCommand: false,
          failures,
        };
      }
      if (sourceStageOnly && !options.dryRun) {
        if (!confirm({ sourceActivation })) return { kind: 'done', result: await withSourceFailures(() => confirmationRequired(undefined, failures.length === 0)) };
      } else if (options.only === 'requirements') {
        const proposed = await addRequirements({ ...location, selectors: plugins, installSelectors: true, dryRun: true, catalogOperationContext: catalog, ...candidatePreviewMode, catalogReadScope });
        if (options.dryRun) {
          confirm({ sourceActivation });
          return { kind: 'done', result: receiptResult(id, data, await intentReceipt('install', location, { ...proposed, changed: false })) };
        }
        if (proposed.errors.length) return { kind: 'done', result: receiptResult(id, data, await intentReceipt('install', location, { ...proposed, changed: false })) };
        if (!confirm({ sourceActivation })) return { kind: 'done', result: await withSourceFailures(() => confirmationRequired(undefined, failures.length === 0)) };
      } else {
        preview = await preparePlan(command === 'sync' && options.rebuild ? 'reinstall' : command, healthySelectors(), preparedOptions, { ...runtime, catalogReadScope,
          // A temporary source candidate is not Active yet. Prepare its review first,
          // then use a new locked preparation after its confirmed activation.
          prepareLockedExecution: runtime.prepareLockedExecution && candidates.length === 0 });
        reviewedRoots = preview.joint?.demand.roots;
        Object.assign(data, projectPlanReadiness(preview));
        if (preview.blockExecution || options.dryRun) {
          const result = options.dryRun ? await applyPlan(preview, sourceActivation) : receiptResult(id, data, preview.receipt);
          if (preview.blockExecution && isInstallConfigBlocked(preview.receipt)) for (const candidate of candidates) {
            if (candidate.previousActive) continue;
            result.nextActions.unshift({ kind: 'command', argv: ['aw', 'source', 'sync', candidate.sourceId],
              reason: 'Activate the source explicitly before configuring the plugin.', requiresConfirmation: true });
          }
          if (!options.dryRun) await preview.context.dispose();
          return { kind: 'done', result: await withSourceFailures(() => result) };
        }
        if (!confirm({ plans: [preview], sourceActivation })) {
          const result = confirmationRequired(preview.receipt,
            failures.length === 0 && data.proceedable === true);
          await preview.context.dispose();
          return { kind: 'done', result: await withSourceFailures(() => result) };
        }
        receiptResult(id, data, preview.receipt);
      }
      try {
        for (const candidate of sourceActivation?.candidates ?? []) {
          try {
            const activated = await withCliPhase(context.reporter, 'activate-source', () => activatePlannedSource(candidate, {
              cliVersion: options.cliVersion, cwd: location.cwd, env, signal: context.signal, confirmed: options.yes === true,
              preparedCandidate: preparedCandidates.get(candidate.sourceId), runtime,
            }), { subject: candidate.sourceId });
            if (activated.activeChanged) data.changes.sources = 'changed';
          } catch (error) {
            if (command !== 'sync' || !options.refresh || recoveryInterruptionCode(error, context.signal)) throw error;
            failures.push({ sourceId: candidate.sourceId, code: codeOf(error) });
            const state = await readCatalogGenerationState(env).catch(() => null);
            if (!state) data.changes.sources = 'unknown';
            else if (state.sources[candidate.sourceId]?.active?.snapshotDigest === candidate.candidate.snapshotDigest) data.changes.sources = 'changed';
          }
        }
        if (options.only === 'requirements') return { kind: 'add-requirements' };
        if (!candidates.length) return { kind: 'done', result: await withSourceFailures(() => applyPlan(preview!)) };
        await preview?.context.dispose(); preview = undefined;
        data.nodeResults = []; data.rootResults = []; data.remainingTargets = [];
        const remainingSelectors = healthySelectors();
        if (!remainingSelectors.length) return { kind: 'done', result: await withSourceFailures(() => commandResult(id, data)) };
        return {
          kind: 'execute-locked',
          selectors: remainingSelectors,
          sourceActivation,
          sourceActivatedInCurrentCommand: true,
          failures,
          reviewedRoots,
        };
      } finally { await preview?.context.dispose(); }
    }, projectIntentRoots);
    if (outcome.kind === 'done') return outcome.result;
    if (outcome.kind === 'add-requirements') {
      return receiptResult(id, data, await intentReceipt('install', location, await addRequirements({ ...location, selectors: plugins, installSelectors: true })));
    }
    const runLockedPhase = async (lockToken?: AwHomeMutationToken): Promise<CommandResult<LifecycleData>> => {
      const lockedRuntime: RebuildCommandRuntime & { reporter: CommandReporter } = {
        ...runtime,
        awHomeMutationToken: lockToken,
        prepareLockedExecution: lockToken !== undefined && options.yes === true && !options.only,
        catalogReadScope: new CatalogPreparationReadScope({ ...recovery, mutationToken: lockToken }),
      };
      const lockedRecovery: RecoveryOptions = {
        ...recovery,
        ...(outcome.sourceActivatedInCurrentCommand ? { sourceActivatedInCurrentCommand: true as const } : {}),
      };
      const plan = await preparePlan(
        command === 'sync' && options.rebuild ? 'reinstall' : command,
        outcome.selectors,
        lockedRecovery,
        lockedRuntime,
      );
      return runWithSourceFailures(
        () => applyPlan(plan, outcome.sourceActivation, lockedRuntime),
        outcome.failures,
        plan.joint?.demand.roots ?? outcome.reviewedRoots,
      );
    };
    return await withAwHomeMutationLock({
      env,
      token,
      signal: context.signal,
      onContention,
      action: (lockToken) => runLockedPhase(lockToken),
    });
  } catch (error) {
    if (error instanceof OutOfLockSourcePreparationRequiredError) throw error;
    const code = codeOf(error);
    return blocked(command === 'install' && !options.only && !targets.length && code === 'sourceMissing'
      ? 'noTargetsEnabled' : code);
  }
}
