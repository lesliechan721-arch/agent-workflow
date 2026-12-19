import type { CommandPluginObservationState } from '../ui/ui-contract.js';
import path from 'node:path';
import { selectsCatalogPluginKind } from '../commands/intent-command.js';
import { resolvePartialCatalogOperationContext } from '../utils/catalog-operation-context.js';
import { checkAwCapabilitySupport, getCommandPackageId } from '@lesliechan721/aw-plugin-core/manifest';
import { AwCapabilityUnsupportedError, IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import { prepareLifecycleCommandPackage, prepareWithdrawal, installedPackage, type PublicationAction } from '../commands/lifecycle-command-package.js';
import type { RebuildCommandRuntime } from '../commands/rebuild-command.js';
import { observeIntent } from '../intent/intent-store.js';
import { scanPortableSkills } from '../portable/writer.js';
import { deriveJointDemand, readJointDemand } from '../recovery/joint-demand.js';
import type { PluginMeta } from '../types.js';
import { assertCatalogSourceInventoryComplete, inventoryCatalogSourceReferences } from '../utils/catalog-source-references.js';
import { canonicalizePathThroughExistingAncestorSync, resolveRepoRootSync, resolveUserHome } from '../utils/state-paths.js';
import {
  inspectManagedCommandConfigApply, managedCommandProducerIdentity,
  type PreparedManagedCommandPackage,
} from '../utils/managed-command-materialization.js';
import {
  listManagedCommandPackages, ManagedCommandError, managedCommandDiagnostic, resolveManagedCommandPackageId, type ManagedCommandPackageView,
} from '../utils/managed-command-store.js';
import { providerKey, type BoundProviderGraph, type ProviderKey } from './bound-graph.js';
import type { RecoveryOptions } from './operation-types.js';

export interface CommandPluginObservation {
  pluginId: string;
  state: CommandPluginObservationState;
  required: boolean;
  expectedVersion?: string;
  package?: ManagedCommandPackageView;
  issue?: ReturnType<typeof managedCommandDiagnostic>;
}

export async function observeCommandPlugin(options: {
  pluginId: string; plugin?: PluginMeta; package?: ManagedCommandPackageView;
  required: boolean; retired?: boolean; cwd: string; env: NodeJS.ProcessEnv; referencePlugins?: readonly PluginMeta[];
}): Promise<CommandPluginObservation> {
  const { pluginId, plugin, required, env } = options;
  const observation: CommandPluginObservation = { pluginId, required, state: 'uninstalled', expectedVersion: plugin?.manifest.version };
  try {
    const view = options.package ?? (plugin && await installedPackage(getCommandPackageId(managedCommandProducerIdentity({ plugin })), env));
    if (view) observation.package = view;
    if (options.retired) observation.state = 'retired';
    else if (view?.pluginKind === 'host') throw kindConflict();
    else if (view?.availability === 'unavailable') observation.state = 'damaged';
    else if (view && plugin) {
      const drift = await inspectManagedCommandConfigApply({ ...options, plugin, activePlatforms: [] });
      observation.state = drift ? 'configDrifted' : 'installed';
    } else if (view) observation.state = 'installed';
  } catch (error) {
    observation.issue = managedCommandDiagnostic(error);
    observation.state = observation.issue.code === 'configApplyVersionMismatch' || observation.issue.code === 'nativeToolSyncRequired'
      ? 'outdated' : 'damaged';
    if (observation.state === 'outdated') delete observation.issue;
  }
  return observation;
}

export function kindConflict(): ManagedCommandError {
  return new ManagedCommandError('pluginKindConflict', 'Remove or retire the previously installed plugin kind before installing the new kind.');
}

export async function assertNoHostOutputs(pluginIds: readonly string[], options: Pick<RecoveryOptions, 'env' | 'cwd' | 'signal'>): Promise<void> {
  if (!pluginIds.length) return;
  // Ownership inventory reads filesystem evidence without invoking host adapters.
  const names = new Set(pluginIds.map((id) => id.split('/')[1]!));
  const inventory = await inventoryCatalogSourceReferences({ ...options, scope: 'project', platforms: 'all',
    includePlatformHistoricalProjects: true, includeProjectAgentSkills: true, collectPathEvidence: false,
    knownPluginNames: [...names], observationPlugins: new Set(pluginIds) });
  if (inventory.references.some((ref) => ref.sourceId && ref.pluginName && pluginIds.includes(`${ref.sourceId}/${ref.pluginName}`)
    && (ref.kind === 'namespacedOwner' || ref.kind === 'legacyOwner'
      || ref.managedNativeRegistration || ref.ownedComponent || ref.recoveryCandidate)
    && !ref.disabledNativeActivation)) throw kindConflict();
  const blockingRootErrors = inventory.errors.filter((error) => error.kind === 'platformConfigRootInvalid');
  if (blockingRootErrors.length > 0) {
    assertCatalogSourceInventoryComplete({ ...inventory, errors: blockingRootErrors });
  }
  const env = options.env ?? process.env;
  const portableRoots: Array<{ destinationRoot: string; scope: 'user' | 'project' }> = [];
  try {
    portableRoots.push({
      destinationRoot: path.join(canonicalizePathThroughExistingAncestorSync(resolveUserHome(env)), '.agents', 'skills'),
      scope: 'user',
    });
  } catch { /* Ignore unresolved user home. */ }
  try {
    portableRoots.push({
      destinationRoot: path.join(canonicalizePathThroughExistingAncestorSync(resolveRepoRootSync(options.cwd)), '.agents', 'skills'),
      scope: 'project',
    });
  } catch { /* Ignore outside repo. */ }
  for (const root of portableRoots) {
    const scanned = await scanPortableSkills({
      destinationRoot: root.destinationRoot,
      platform: 'generic',
      scope: root.scope,
      signal: options.signal,
      checkContent: () => false,
    });
    if (scanned.targets.some((target) => {
      const identity = target.owner ?? target.recoverableIdentity;
      return Boolean(identity && pluginIds.includes(identity.pluginId));
    })) throw kindConflict();
  }
}

export function commandConsumers(graph: BoundProviderGraph, pluginId: string): string[] {
  const key = providerKey(null, 'user', pluginId);
  return [...new Set(graph.roots.filter((root) => root.rootPluginId !== pluginId && (
    root.transitiveProviders.includes(key) || root.protectedDependencies?.includes(pluginId)
    || root.unboundEdges.some((edge) => edge.dependencyPluginId === pluginId)))
    .map((root) => root.rootPluginId))];
}

function stillRequired(pluginId: string, consumers: readonly string[]): ManagedCommandError {
  return new ManagedCommandError('dependencyStillRequired', `${pluginId} is still required by ${consumers.join(', ')}. Review removal with aw plugin remove.`);
}

export async function assertCommandPackageMaintenance(options: {
  action: 'sync' | 'remove'; plugin?: PluginMeta; package?: ManagedCommandPackageView; force?: boolean;
  command: Pick<RecoveryOptions, 'env' | 'cwd' | 'cliVersion' | 'signal'>;
}): Promise<void> {
  const { action, plugin, package: view, force = false, command } = options;
  const pluginId = plugin?.pluginId ?? view?.selector ?? `${plugin!.sourceId}/${plugin!.manifest.name}`;
  if (action === 'remove' && view
    && await resolveManagedCommandPackageId(pluginId, command.env).catch(() => undefined) !== view.packageId) return;
  const damagedForceRemove = action === 'remove' && force && view?.availability === 'unavailable';
  if (plugin?.manifest.kind !== 'command' && view?.pluginKind !== 'command') {
    if (view?.pluginKind !== null || action !== 'remove') return;
    try {
      const catalog = await resolvePartialCatalogOperationContext({ env: command.env, sourceIds: [view.owner.producer.sourceId] });
      if (selectsCatalogPluginKind(catalog, [view.selector], 'host')) return;
    } catch (error) {
      if (damagedForceRemove) return;
      if (error instanceof Error && error.name === 'AbortError') throw error;
    }
  }
  const intent = await observeIntent({ ...command, scope: 'user' });
  if (intent.state !== 'valid' && intent.state !== 'absent') {
    if (damagedForceRemove) return;
    throw new ManagedCommandError('pluginIntentStateInvalid', 'The User plugin requirements cannot be verified.');
  }
  const required = intent.state === 'valid' && intent.value.roots.some((root) => root.pluginId === pluginId);
  const guidance = new ManagedCommandError('commandPackageManagedByPlugin', action === 'remove' ? `Use aw plugin remove ${pluginId} --scope user.` : `Use aw plugin install ${pluginId} --scope user or aw plugin sync ${pluginId}.`);
  if (action === 'remove') {
    let demand;
    try {
      demand = deriveJointDemand(await readJointDemand(command));
    } catch (error) {
      if (damagedForceRemove) return;
      if (required) throw guidance;
      throw error;
    }
    const consumers = commandConsumers(demand.graph, pluginId);
    if (consumers.length) throw stillRequired(pluginId, consumers);
    if (required) {
      if (damagedForceRemove) {
        const catalogHealthy = await resolvePartialCatalogOperationContext({ env: command.env, sourceIds: [view!.owner.producer.sourceId] })
          .then((catalog) => Boolean(catalog.catalog.sources.find((entry) => entry.sourceId === view!.owner.producer.sourceId)?.resolution))
          .catch(() => false);
        if (!catalogHealthy) return;
      }
      throw guidance;
    }
  } else {
    if (!view) throw guidance;
    const demand = deriveJointDemand(await readJointDemand(command));
    const consumers = commandConsumers(demand.graph, pluginId);
    if (!required && !consumers.length) throw guidance;
    if (plugin?.manifest.dependencies?.length) {
      const installed = await listCommandPluginPackages(command.env);
      const readyIds = new Set(installed.filter((pkg) => pkg.availability === 'ready').map((pkg) => pkg.selector));
      for (const dependency of plugin.manifest.dependencies) {
        if (!readyIds.has(`${plugin.sourceId}/${dependency}`)) throw guidance;
      }
    }
  }
}

export interface CommandPluginAction {
  action: PublicationAction;
  key: ProviderKey;
  dependencies: string[];
  plugin?: PluginMeta;
}

export async function prepareCommandPlugins(options: {
  operation: 'sync' | 'remove'; graph: BoundProviderGraph; previousGraph: BoundProviderGraph;
  ids: readonly string[]; scope: 'user' | 'project'; targetFilter?: readonly string[];
  keepDependencies?: boolean; outputsOnly?: boolean;
  observations: readonly CommandPluginObservation[]; context: RecoveryOptions; runtime: RebuildCommandRuntime;
}): Promise<{ entries: CommandPluginAction[]; candidates: Map<string, Promise<PreparedManagedCommandPackage>> }> {
  const { operation, graph, previousGraph, ids, scope, observations, context, runtime } = options;
  const env = context.env ?? process.env;
  const candidates = new Map<string, Promise<PreparedManagedCommandPackage>>();
  const entries: CommandPluginAction[] = [];
  if (operation === 'remove') {
    for (const { pluginId, package: view, issue } of observations) {
      const key = providerKey(null, 'user', pluginId);
      const explicit = scope === 'user' && ids.includes(pluginId);
      const old = previousGraph.providers.get(key);
      // Shared User command packages cannot observe other projects' requirements,
      // so Project-scope removals never auto-withdraw User command dependencies.
      const unused = scope === 'user' && !options.keepDependencies && !options.outputsOnly && old
        && !graph.providers.has(key) && old.declaredConsumers.some((consumer) => consumer.requirementScope === 'user'
          && ids.includes(consumer.rootPluginId));
      if (!explicit && !unused) continue;
      const consumers = commandConsumers(graph, pluginId);
      if (explicit && !context.force && consumers.length) throw stillRequired(pluginId, consumers);
      if (!explicit && consumers.length) continue;
      if (issue && !view) throw new ManagedCommandError(issue.code, issue.message);
      if (view && view.pluginKind !== 'host') entries.push({ key, action: await prepareWithdrawal(view, context.cwd, env),
        dependencies: [] });
    }
    return { entries, candidates };
  }

  const selected = new Set<ProviderKey>();
  for (const root of graph.roots) {
    if (!ids.includes(root.rootPluginId) || root.state !== 'required'
      || root.target !== null && options.targetFilter && !options.targetFilter.includes(root.target)
      || context.scope && root.requirementScope !== scope) continue;
    if (root.ownProvider) selected.add(root.ownProvider);
    for (const key of root.transitiveProviders) selected.add(key);
  }
  const visited = new Set<ProviderKey>();
  const plugins: PluginMeta[] = [];
  function visit(key: ProviderKey): void {
    if (visited.has(key)) return;
    visited.add(key);
    const node = graph.providers.get(key);
    if (node?.kind !== 'command' || !node.plugin) return;
    for (const edge of node.edges) if (edge.kind === 'bound') visit(edge.provider);
    plugins.push(node.plugin);
  }
  for (const key of selected) visit(key);
  if (!plugins.length) return { entries, candidates };
  for (const plugin of plugins) {
    const support = checkAwCapabilitySupport(plugin.manifest.requires?.aw.capabilities ?? [], IMPLEMENTED_AW_CAPABILITIES);
    if (!support.supported) throw new AwCapabilityUnsupportedError(plugin.pluginId!, support.missing);
  }
  await assertNoHostOutputs(plugins.map((plugin) => plugin.pluginId!), context);
  const referencePlugins = [...new Set([...graph.providers.values()].flatMap(({ plugin }) => plugin ? [plugin] : []))];
  try {
    for (const plugin of plugins) {
      const key = providerKey(null, 'user', plugin.pluginId!);
      const dependencies = graph.providers.get(key)!.edges.flatMap((edge) => edge.kind === 'bound' ? [edge.dependencyPluginId] : []);
      const { actions } = await prepareLifecycleCommandPackage({ plugin, platforms: [], cwd: context.cwd, removing: false,
        context: { ...runtime, env, packagePreparationCache: candidates, referencePlugins } });
      const action = actions.find((item) => item.kind === 'syncManagedCommandPackage');
      if (action?.kind !== 'syncManagedCommandPackage') continue;
      entries.push({ key, action, dependencies, plugin });
    }
    return { entries, candidates };
  } catch (error) {
    await disposeCommandCandidates(candidates);
    throw error;
  }
}

export async function listCommandPluginPackages(env?: NodeJS.ProcessEnv): Promise<ManagedCommandPackageView[]> {
  const inventory = await listManagedCommandPackages(env);
  return [...inventory.packages, ...inventory.orphanedPackages];
}

export async function disposeCommandCandidates(candidates: ReadonlyMap<string, Promise<PreparedManagedCommandPackage>>): Promise<void> {
  await Promise.all([...candidates.values()].map(async (candidate) => {
    const prepared = await candidate.catch(() => undefined);
    await prepared?.cleanup();
  }));
}
