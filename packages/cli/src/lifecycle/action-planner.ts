import { getCommandPackageId, hasDeclaredFragments } from '@lesliechan721/aw-plugin-core/manifest';
import type { OperationPlan } from '../commands/operation-plan.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import type { FrozenDeploymentPlan } from '../platforms/contracts.js';
import type { PortablePreparation, PortableTarget } from '../portable/recovery.js';
import type { RecoveryDiagnostic, RecoveryTarget } from '../recovery/receipt.js';
import type {
  CatalogGenerationActiveV1, CatalogGenerationCandidateEvidence, CatalogSourceImpact, PlatformName, Scope,
} from '../types.js';
import { providerKey, type BoundProviderGraph, type BoundProviderNode, type ProviderKey } from './bound-graph.js';
import { platformPlacementPolicy } from './platform-policy.js';
import { projectProviderAssessment } from './status-evaluator.js';

interface NativePosition {
  pluginId: string;
  platform: PlatformName;
  scope: Scope;
}

export interface FrozenNativeTarget {
  pluginId: string;
  pluginName: string;
  platform: PlatformName;
  requestedScope: Scope;
  resolvedScope: Scope;
  relation: 'requested' | 'dependency';
  requiredBy: string[];
  requiredByTargets: NativePosition[];
  state: 'absent' | 'present' | 'partial' | 'error';
  action: 'install' | 'reinstall' | 'keep' | 'block';
  errorCode?: string;
  configDiagnostic?: RecoveryDiagnostic;
  recoveryDiagnostic?: RecoveryDiagnostic;
  order: number;
}

export interface FrozenTargetPlan {
  requestedPluginIds: string[];
  resolvedPluginIds: string[];
  dependencyEdges: Array<{ from: string; to: string; platform: PlatformName; consumerScope: Scope; providerScope: Scope }>;
  targets: FrozenNativeTarget[];
}

type HostProvider = Extract<BoundProviderNode, { kind: 'host' }>;
type ProviderStep = Pick<HostProvider, 'key' | 'pluginId' | 'target' | 'physicalScope'>;

/** Project activation gates onto the frozen bindings. A User provider (and its
 * dependencies) stays usable by other User consumers without waiting for Project. */
export function indexProviderSteps(graph: BoundProviderGraph | undefined, activationTargets: readonly NativePosition[] = []):
(key: ProviderKey) => readonly ProviderStep[] {
  const activations = new Map<ProviderKey, ProviderStep>();
  const bodies = new Map<ProviderKey, HostProvider>();
  for (const { platform, pluginId, scope } of activationTargets) {
    const body = graph?.providers.get(providerKey(platform, 'user', pluginId));
    if (body?.kind !== 'host') continue;
    const key = providerKey(platform, scope, pluginId);
    activations.set(body.key, { key, pluginId, target: platform, physicalScope: scope });
    bodies.set(key, body);
  }
  const cache = new Map<ProviderKey, ProviderStep[]>();
  return function prerequisites(key: ProviderKey): ProviderStep[] {
    const known = cache.get(key);
    if (known) return known;
    const body = bodies.get(key);
    const provider = body ?? graph?.providers.get(key);
    const steps = new Map<ProviderKey, ProviderStep>();
    if (body) steps.set(body.key, body);
    const visit = new Set<HostProvider>();
    for (const edge of provider?.edges ?? []) {
      const dependency = edge.kind === 'bound' && graph?.providers.get(edge.provider);
      if (!dependency || dependency.kind !== 'host') continue;
      if (!body) steps.set(dependency.key, dependency);
      if (activations.size && (body || provider?.physicalScope === 'project') && dependency.physicalScope === 'user') visit.add(dependency);
    }
    // A Project consumer can reach a disabled activation through a healthy
    // User intermediate which needs no separate Project step.
    for (const dependency of visit) {
      const activation = activations.get(dependency.key);
      if (activation) steps.set(activation.key, activation);
      else for (const edge of dependency.edges) {
        const next = edge.kind === 'bound' ? graph?.providers.get(edge.provider) : undefined;
        if (next?.kind === 'host') visit.add(next);
      }
    }
    const result = [...steps.values()];
    cache.set(key, result);
    return result;
  };
}

/** Project exact provider edges into the native adapter's prepared batch. An edge
 * can end outside the batch; orchestration settles that provider independently. */
export function freezeNativeTargets(
  requested: readonly string[], observations: readonly FrozenNativeTarget[],
  dependenciesOf: (target: FrozenNativeTarget) => readonly NativePosition[],
): FrozenTargetPlan {
  const targets: FrozenNativeTarget[] = observations.map((target) => ({ ...target, requiredBy: [], requiredByTargets: [] }));
  const byKey = new Map(targets.map((target) =>
    [providerKey(target.platform, target.resolvedScope, target.pluginId), target]));
  const edges = targets.flatMap((consumer) => dependenciesOf(consumer).map((dependency) => {
    const provider = byKey.get(providerKey(dependency.platform, dependency.scope, dependency.pluginId));
    if (provider) {
      if (!provider.requiredBy.includes(consumer.pluginId)) provider.requiredBy.push(consumer.pluginId);
      provider.requiredByTargets.push({ pluginId: consumer.pluginId, platform: consumer.platform, scope: consumer.resolvedScope });
    }
    return { from: consumer.pluginId, to: dependency.pluginId, platform: consumer.platform,
      consumerScope: consumer.resolvedScope, providerScope: dependency.scope };
  }));
  return { requestedPluginIds: [...new Set(requested)].sort(),
    resolvedPluginIds: [...new Set(targets.map((entry) => entry.pluginId))].sort(), dependencyEdges: edges, targets };
}

export type CrossScopeActionLevel = 'upgrade-outdated' | 'reenable-disabled' | 'repair-damaged'
  | 'install-declared-user' | 'update-shared-package';
type UnitAction = 'keep' | 'no-write-settle' | 'install' | 'upgrade' | 'reenable' | 'repair'
  | 'reinstall' | 'activate' | 'remove' | 'retire' | 'cleanup-surplus' | 'withdraw-portable-skills';
type Position = Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>;
type Postcheck = {
  readonly consumerScopes: readonly Scope[];
  readonly invalidatePlatformInspectBeforeConsumerCheck?: AgentId;
};
type GraphNode = { readonly id: string; readonly dependsOn: readonly string[] };
type UnitNode = GraphNode & {
  readonly kind: 'unit-mutation';
  readonly action: UnitAction;
  readonly subject: { readonly pluginId: string; readonly target: AgentId; readonly scope: Scope };
  readonly providerKey: ProviderKey;
  readonly crossScopeLevel?: CrossScopeActionLevel;
  readonly versionChange?: { readonly from?: string; readonly to?: string };
  readonly affectedLocalConsumers: readonly string[];
  readonly physicalKeys: readonly string[];
  readonly portableEvidenceDigests: readonly string[];
  readonly blockerCodes: readonly string[];
  readonly frozenDeploymentPlans: readonly FrozenDeploymentPlan[];
  readonly postcheck: Postcheck;
};
type PackageNode = GraphNode & { readonly kind: 'command-package'; readonly selector: string; readonly packageId?: string;
  readonly pluginId: string; readonly scope: Scope; readonly platforms?: readonly AgentId[]; readonly portableWithdrawal?: true;
  readonly action: 'keep-revision' | 'sync' | 'remove' | 'retain' };
export interface SourceActivationEvidence {
  readonly sourceId: string;
  readonly candidate: CatalogGenerationCandidateEvidence;
  readonly previousActive: CatalogGenerationActiveV1 | null;
  readonly configDigest: string;
  readonly requiresConfirmation: boolean;
  readonly impact?: CatalogSourceImpact;
  readonly impactDigest?: string;
}
export type SourceActivationNode = GraphNode & {
  readonly kind: 'source-activation';
  readonly sourceIds: readonly string[];
  readonly candidates: readonly SourceActivationEvidence[];
};
export type ActionNode = UnitNode | PackageNode
  | GraphNode & { readonly kind: 'marketplace-seal-batch'; readonly marketplaceKey: string; readonly memberProviderKeys: readonly ProviderKey[] }
  | GraphNode & { readonly kind: 'script-barrier'; readonly scriptKind: 'renderer'; readonly providerKey: ProviderKey;
      readonly fragmentProviderPluginIds?: readonly string[];
      readonly invalidateAllPlatformObservations: true; readonly revalidateProviders: readonly ProviderKey[] }
  | SourceActivationNode;
export interface ActionGraph { readonly nodes: readonly ActionNode[] }

interface ProjectionOptions {
  command: string;
  scope?: Scope;
  observations?: readonly RecoveryTarget[];
  operationPlans?: readonly OperationPlan[];
  sourceCandidates?: readonly SourceActivationEvidence[];
  surplusCopies?: readonly Position[];
  removalTargets?: readonly Position[];
  removalDependencies?: ReadonlyMap<string, readonly string[]>;
  rebuildTargets?: readonly Position[];
  previousGraph?: BoundProviderGraph;
  configApply?: boolean;
  commandPackages?: readonly { selector: string; pluginId: string; packageId?: string; scope?: Scope; platforms?: readonly AgentId[];
    dependencies?: readonly string[]; portableWithdrawal?: true; action: PackageNode['action'] }[];
  activationOnlyTargets?: readonly NativePosition[];
  portableGroups?: readonly PortablePreparation[];
}

function unique<T extends string>(items: readonly T[]): T[] { return [...new Set(items)].sort(); }
function positionKey(item: Position) { return providerKey(item.agent, item.scope, item.pluginId); }
export function unitActionId(item: Position): string { return `provider:${positionKey(item)}`; }

export function planSourceActivation(candidates: readonly SourceActivationEvidence[]): SourceActivationNode {
  return { id: 'activate-sources', kind: 'source-activation', dependsOn: [],
    sourceIds: unique(candidates.map((candidate) => candidate.sourceId)), candidates };
}

function classifyUnit(target: RecoveryTarget, provider: BoundProviderNode | undefined,
  prior: RecoveryTarget | undefined, plans: readonly FrozenDeploymentPlan[], portable: readonly PortableTarget[], options: ProjectionOptions): UnitAction {
  if (target.blockers.length || ['excluded', 'unsupported'].includes(target.satisfaction ?? '')) return 'keep';
  if (options.command === 'retire') return 'retire';
  if (['remove', 'uninstall', 'cleanup'].includes(options.command)) return 'remove';
  if (options.surplusCopies?.some((item) => positionKey(item) === positionKey(target))) return 'cleanup-surplus';
  if (provider?.edges.some((edge) => edge.kind === 'unbound')) return 'keep';
  const physical = (prior?.deploymentObservations ?? []).map((item) => item.after);
  const effects = plans.flatMap((plan) => plan.effects);
  const portableChange = options.portableGroups
    ? portable.some((unit) => unit.disposition !== 'retain' && (unit.disposition === 'remove' ? unit.observation !== 'absent' : unit.observation !== 'satisfied'))
    : prior && target.agent === 'generic' && prior.content !== 'satisfied';
  const changed = effects.length > 0 || portableChange;
  if (target.agent === 'generic' && options.portableGroups && !portableChange) {
    const rebuild = options.command === 'reinstall' && portable.some((unit) => unit.observation === 'satisfied'
      && unit.ownership === 'aw' && unit.disposition !== 'retain' && unit.disposition !== 'remove');
    return rebuild ? 'reinstall' : 'no-write-settle';
  }
  if (!changed && (options.command !== 'reinstall' || options.scope === 'project' && target.scope === 'user'
    && prior?.content === 'satisfied' && provider?.declaredConsumers.some((item) => item.requirementScope === 'project'))) return 'no-write-settle';
  // A sync can apply a prepared set that only withdraws old Skills. The
  // strong requirement stays in place and the exact removals carry confirmation.
  if (portableChange && portable.length && portable.every(({ disposition }) => disposition !== 'write')) {
    return 'withdraw-portable-skills';
  }
  // Expected supplements are also absent on a first install. Inspect the whole deployed footprint.
  const footprintAbsent = physical.length > 0 && physical.every((unit) => unit.package === 'absent' && unit.ownership === 'absent'
    && (unit.registration === 'absent' || unit.registration === 'not-applicable')
    && (unit.nativePackage === undefined || unit.nativePackage === 'absent' || unit.nativePackage === 'not-applicable')
    && unit.supplements?.every((supplement) => supplement.presence === 'absent' && supplement.ownership === 'absent') !== false);
  // Generic status can describe an inherited User location. The prepared
  // Portable units observe the exact destination of the planned action.
  const destinationAbsent = portable.length > 0
    ? portable.every((unit) => unit.observation === 'absent')
    : footprintAbsent;
  if (destinationAbsent) return 'install';
  if (portable.some(({ inputDrift }) => inputDrift)
    || prior && projectProviderAssessment(prior, provider).alignment.inputMatch === 'outdated') return 'upgrade';
  if (physical.some((item) => item.packageIntegrity === 'corrupted' || item.nativePackageIntegrity === 'corrupted'
    || item.supplements?.some((supplement) => supplement.presence === 'absent' || supplement.integrity === 'corrupted'))) return 'repair';
  if (physical.some((item) => item.scopeActivation === 'disabled' || item.consumers.some((consumer) => consumer.activation === 'disabled'))) return 'reenable';
  if (!physical.length && !portable.length && (prior?.content === 'absent' || prior?.observation === 'missing')) return 'install';
  if (options.command === 'reinstall') return 'reinstall';
  if (effects.length && effects.every((effect) => effect.kind === 'activate')) return 'activate';
  return 'repair';
}

function crossScopeLevel(target: RecoveryTarget, provider: BoundProviderNode | undefined, action: UnitAction,
  plans: readonly FrozenDeploymentPlan[], options: ProjectionOptions): CrossScopeActionLevel | undefined {
  if (['keep', 'no-write-settle', 'remove', 'retire', 'cleanup-surplus', 'withdraw-portable-skills'].includes(action)) return;
  const inherited = target.scope === 'user' && provider?.declaredConsumers.some((item) => item.requirementScope === 'project');
  const sharedReplace = platformPlacementPolicy(target.agent).packageLayout === 'shared-user-package'
    && plans.some((plan) => plan.effects.some((effect) => effect.kind === 'publish-package')
      && plan.evidence.ownership.some((slot) => (slot.state === 'present' || slot.state === 'partial') && 'path' in slot.component
        && slot.component.path === plan.evidence.layout.packageRoot));
  if (sharedReplace && (options.scope === 'project' || inherited || plans.some((plan) => plan.evidence.sharedReferences === 'present'))) return 'update-shared-package';
  if (options.scope !== 'project' || !inherited) return;
  if (action === 'install') return 'install-declared-user';
  if (action === 'upgrade') return 'upgrade-outdated';
  if (action === 'reenable' || action === 'activate') return 'reenable-disabled';
  return 'repair-damaged';
}

/** Joins authorized writes with this observation window's provider identities.
 * Source activation is its own stage: its successor is prepared from the new Active. */
function assembleActions(graph: BoundProviderGraph | undefined,
  targets: readonly RecoveryTarget[], options: ProjectionOptions): ActionGraph {
  if (options.sourceCandidates?.length) return { nodes: [planSourceActivation(options.sourceCandidates)] };
  const nodes: ActionNode[] = [];
  const items = new Map(targets.map((target) => [positionKey(target), target]));
  const observations = new Map(options.observations?.map((target) => [positionKey(target), target]));
  const deployments = new Map<string, Map<string, FrozenDeploymentPlan>>();
  const packages = new Map<string, PackageNode>();
  for (const plan of options.operationPlans ?? []) {
    for (const candidate of plan.deploymentPlans ?? []) {
      const binding = candidate.binding;
      const key = providerKey(binding.platform, binding.scope.kind, binding.plugin.pluginId);
      const exact = deployments.get(key) ?? new Map();
      exact.set(binding.id, candidate);
      deployments.set(key, exact);
    }
    for (const action of plan.actions) {
      if (action.kind !== 'syncManagedCommandPackage' && action.kind !== 'removeManagedCommandPackage'
        && action.kind !== 'retainManagedCommandPackage') continue;
      const selector = action.kind === 'syncManagedCommandPackage' ? action.pluginId : action.selector;
      const disposition = action.kind === 'syncManagedCommandPackage' ? action.keepRevision ? 'keep-revision' : 'sync'
        : action.kind === 'removeManagedCommandPackage' ? 'remove' : 'retain';
      const packageId = getCommandPackageId(action.producer);
      const existing = packages.get(packageId);
      if (existing && existing.action !== disposition) {
        if (disposition === 'retain') continue;
        if (existing.action !== 'retain') throw new Error(`operationPlanStale: conflicting reviewed actions for command package ${packageId}.`);
      }
      const planPlatforms = unique([
        ...(plan.deploymentPlans ?? []).filter((dp) => dp.binding.plugin.pluginId === action.pluginId).map((dp) => dp.binding.platform),
        ...plan.evidence.targetOwnerFingerprints.filter((owner) => owner.pluginId === action.pluginId).map((owner) => owner.platform),
        ...plan.actions.flatMap((entry) => entry.pluginId === action.pluginId && 'platform' in entry && entry.platform ? [entry.platform] : []),
      ]);
      const prevPlatforms = existing?.action === disposition ? existing.platforms : undefined;
      const mergedPlatforms = prevPlatforms || planPlatforms.length
        ? unique([...(prevPlatforms ?? []), ...planPlatforms])
        : undefined;
      packages.set(packageId, { id: `command:${packageId}`, kind: 'command-package', pluginId: action.pluginId, packageId, scope: 'user', selector, action: disposition,
        ...(mergedPlatforms?.length ? { platforms: mergedPlatforms } : {}), dependsOn: [] });
    }
  }
  for (const entry of options.commandPackages ?? []) {
    const key = entry.packageId ?? entry.selector;
    const recorded = packages.get(key);
    if (recorded && recorded.action !== 'retain' && recorded.action !== entry.action) {
      throw new Error(`operationPlanStale: the frozen command package disposition changed for ${key}.`);
    }
    // The checked native writer already owns this package when both deliveries withdraw it.
    if (entry.portableWithdrawal && recorded?.action === 'remove') continue;
    const mergeRecorded = recorded && (recorded.action === entry.action || entry.action === 'retain');
    const recordedPlatforms = mergeRecorded
      ? recorded.platforms ?? unique(targets.filter((target) => target.pluginId === recorded.pluginId && target.agent !== 'generic').map((target) => target.agent))
      : undefined;
    const mergedPlatforms = recordedPlatforms && entry.platforms
      ? unique([...recordedPlatforms, ...entry.platforms])
      : entry.platforms ?? (mergeRecorded ? recorded.platforms : undefined);
    packages.set(key, { id: `command:${key}`, kind: 'command-package', pluginId: entry.pluginId, packageId: entry.packageId,
      ...(entry.portableWithdrawal ? { portableWithdrawal: true } : {}),
      scope: entry.scope ?? 'user', selector: entry.selector, action: entry.action,
      ...(mergedPlatforms !== undefined ? { platforms: mergedPlatforms } : {}), dependsOn: [] });
  }
  const prerequisitesFor = indexProviderSteps(graph, options.activationOnlyTargets);
  // Include each selected node's provider closure. Sibling declarations only
  // describe impact; they never add an execution dependency.
  const removal = ['remove', 'uninstall', 'cleanup', 'retire'].includes(options.command);
  const removals = new Set((options.removalTargets ?? (removal ? targets : [])).map(positionKey));
  const needed = new Set(items.keys());
  const surplus = new Map((removal ? [] : options.surplusCopies)?.map((copy) => [positionKey(copy), copy]));
  for (const key of needed) {
    if (!removals.has(key)) for (const step of prerequisitesFor(key)) needed.add(step.key);
    const copy = surplus.get(key);
    if (copy) needed.add(providerKey(copy.agent, 'user', copy.pluginId));
  }
  const markets = new Map<string, ProviderKey[]>();
  function dependencyClosure(predecessors: readonly ProviderKey[]): Set<ProviderKey> {
    const seen = new Set(predecessors);
    for (const id of seen) {
      for (const step of prerequisitesFor(id)) seen.add(step.key);
    }
    return seen;
  }
  for (const pkg of packages.values()) {
    const input = options.commandPackages?.find((entry) => (entry.packageId ?? entry.selector) === (pkg.packageId ?? pkg.selector));
    const prerequisites = new Set<string>();
    if (pkg.portableWithdrawal) {
      for (const [key, target] of items) if (target.pluginId === pkg.pluginId && target.delivery?.kind === 'agent-skills'
        && !target.blockers.length && !removals.has(key)) prerequisites.add(`provider:${key}`);
      nodes.push({ ...pkg, dependsOn: unique([...prerequisites]) });
      continue;
    }
    for (const key of needed) {
      const consumer = graph?.providers.get(key);
      if (consumer?.kind !== 'host' || consumer.pluginId !== pkg.pluginId
        || (consumer.target === 'generic' && !pkg.platforms?.includes('generic'))
        || (pkg.platforms && !pkg.platforms.includes(consumer.target))) continue;
      for (const step of prerequisitesFor(key)) prerequisites.add(`provider:${step.key}`);
    }
    for (const other of packages.values()) {
      if (input?.dependencies?.includes(other.pluginId) && pkg !== other
        && (!pkg.platforms?.length || !other.platforms?.length || pkg.platforms.some((host) => other.platforms!.includes(host)))) {
        prerequisites.add(other.id);
      }
    }
    nodes.push({ ...pkg, dependsOn: unique([...prerequisites]) });
  }
  const reverse = new Map<ProviderKey, ProviderKey[]>();
  const priorGraph = options.previousGraph ?? graph;
  for (const key of removals) {
    const target = items.get(key);
    const node = priorGraph?.providers.get(key)
      ?? (target?.scope === 'project' ? priorGraph?.providers.get(providerKey(target.agent, 'user', target.pluginId)) : undefined);
    const boundDependencies = new Set<string>();
    for (const edge of node?.edges ?? []) {
      if (edge.kind !== 'bound') continue;
      boundDependencies.add(edge.dependencyPluginId);
      const dependency = removals.has(edge.provider) ? edge.provider
        : target?.scope === 'project' ? providerKey(target.agent, 'project', edge.dependencyPluginId) : undefined;
      if (dependency && dependency !== key && removals.has(dependency)) {
        reverse.set(dependency, [...reverse.get(dependency) ?? [], key]);
      }
    }
    if (!target) continue;
    const sharedPackage = platformPlacementPolicy(target.agent).packageLayout === 'shared-user-package';
    for (const dependencyPluginId of options.removalDependencies?.get(target.pluginId) ?? []) {
      if (boundDependencies.has(dependencyPluginId)) continue;
      const projectDependency = providerKey(target.agent, 'project', dependencyPluginId);
      const scopes: readonly Scope[] = target.scope === 'user' ? ['user']
        : sharedPackage ? ['project', 'user']
        : removals.has(projectDependency) ? ['project'] : ['user'];
      for (const dependencyScope of scopes) {
        const dependency = providerKey(target.agent, dependencyScope, dependencyPluginId);
        if (dependency !== key && removals.has(dependency)) {
          reverse.set(dependency, [...reverse.get(dependency) ?? [], key]);
        }
      }
    }
  }

  for (const key of [...needed].sort()) {
    const provider = graph?.providers.get(key);
    const item = items.get(key);
    const prior = observations.get(key);
    const target = item ?? prior;
    const pluginId = target?.pluginId ?? provider?.pluginId;
    const agent = target?.agent ?? provider?.target;
    const scope = target?.scope ?? provider?.physicalScope;
    if (!agent || !scope || !pluginId) continue;
    const plans = [...(deployments.get(key)?.values() ?? item?.deploymentPlans ?? [])]
      .sort((left, right) => left.binding.id.localeCompare(right.binding.id, 'en'));
    const portableGroups = agent === 'generic' ? options.portableGroups?.filter((group) =>
      group.options.scope === scope && (group.options.selector === pluginId || group.targets.some((unit) => unit.providerPluginId === pluginId))) ?? [] : [];
    const portable = portableGroups.flatMap((group) => group.targets.filter((unit) => unit.providerPluginId === pluginId && unit.agent === agent));
    const removing = removals.has(key);
    const unitOptions = surplus.has(key) ? options
      : removing && !removal ? { ...options, command: 'cleanup' }
      : removal && !removing ? { ...options, command: 'sync', surplusCopies: undefined }
      : options.command === 'reinstall' && options.rebuildTargets && !options.rebuildTargets.some((target) => positionKey(target) === key)
        ? { ...options, command: 'sync' } : options;
    const action = item ? classifyUnit(item, provider, prior, plans, portable, unitOptions) : 'keep';
    const level = item && crossScopeLevel(item, provider, action, plans, options);
    const predecessors = removing ? reverse.get(key) ?? []
      : prerequisitesFor(key).map((step) => step.key);
    if (removing && !surplus.has(key)) {
      const replacement = providerKey(agent, scope === 'user' ? 'project' : 'user', pluginId);
      if (items.has(replacement) && !removals.has(replacement)) predecessors.push(replacement);
      else for (const [candidate, position] of items) {
        if (position.pluginId === pluginId && position.agent !== agent && !removals.has(candidate)) predecessors.push(candidate);
      }
    }
    if (!removal && scope === 'project' && !surplus.has(key) && surplus.size && platformPlacementPolicy(agent).projectCopyShadowsUser) {
      for (const ancestor of dependencyClosure(predecessors)) {
        const inherited = graph?.providers.get(ancestor);
        if (inherited?.physicalScope !== 'user') continue;
        const copy = providerKey(agent, 'project', inherited.pluginId);
        if (surplus.has(copy)) predecessors.push(copy);
      }
    }
    if (surplus.has(key)) predecessors.push(providerKey(agent, 'user', pluginId));
    let dependsOn = unique(predecessors.map((id) => `provider:${id}`));
    for (const pkg of packages.values()) {
      if (pkg.pluginId === pluginId && !pkg.portableWithdrawal && pkg.action !== 'retain'
        && (!pkg.platforms || pkg.platforms.includes(agent))) dependsOn.push(pkg.id);
    }
    for (const edge of provider?.edges ?? []) {
      if (edge.kind !== 'bound' || graph?.providers.get(edge.provider)?.kind !== 'command') continue;
      const pkg = [...packages.values()].find((entry) => entry.pluginId === edge.dependencyPluginId && entry.action !== 'remove');
      if (pkg) dependsOn.push(pkg.id);
    }
    const fragmentProviderPluginIds = provider?.plugin && hasDeclaredFragments(provider.plugin.manifest)
      ? unique(Object.values(provider.plugin.manifest.fragments!).map((binding) =>
        provider.plugin!.sourceId ? `${provider.plugin!.sourceId}/${binding.plugin}` : binding.plugin))
      : [];
    if (item && action !== 'keep' && !['remove', 'retire', 'cleanup-surplus'].includes(action)
      && (provider?.plugin?.manifest.scripts?.artifacts?.render || fragmentProviderPluginIds.length > 0)) {
      const id = `renderer:${key}`;
      nodes.push({ id, kind: 'script-barrier', scriptKind: 'renderer', providerKey: key,
        ...(fragmentProviderPluginIds.length > 0 ? { fragmentProviderPluginIds } : {}),
        invalidateAllPlatformObservations: true,
        revalidateProviders: unique([...dependencyClosure(predecessors)]), dependsOn });
      dependsOn = [id];
    }
    const consumers = provider?.declaredConsumers ?? [];
    const from = prior?.installedVersion, to = provider?.plugin?.manifest.version;
    nodes.push({ id: `provider:${key}`, kind: 'unit-mutation', providerKey: key, action, subject: { pluginId, target: agent, scope },
      ...(level ? { crossScopeLevel: level } : {}), ...(to && from !== to ? { versionChange: { from, to } } : {}),
      affectedLocalConsumers: unique(consumers.filter((consumer) => consumer.requirementScope === 'user').map((c) => c.rootPluginId)),
      portableEvidenceDigests: unique(portableGroups.map((group) => group.evidenceDigest)),
      physicalKeys: unique([...portable.map((unit) => unit.physicalPath), ...(provider?.bindings ?? []).map((b) => b.physicalKey), ...(provider?.renderUnits ?? []).map((u) => u.physicalKey),
        ...plans.flatMap((plan) => [plan.binding.physicalKey, ...plan.effects.map((effect) => effect.physicalKey)])]),
      blockerCodes: unique([...(item?.blockers ?? []).map((b) => b.code), ...provider?.edges.flatMap((edge) =>
        edge.kind === 'unbound' ? [edge.reasonCode] : []) ?? []]),
      frozenDeploymentPlans: plans, postcheck: { consumerScopes: unique([scope, ...consumers.map((c) => c.requirementScope)]),
        ...(action === 'cleanup-surplus' && platformPlacementPolicy(agent).projectCopyShadowsUser
          ? { invalidatePlatformInspectBeforeConsumerCheck: agent } : {}) }, dependsOn });
    for (const plan of plans) {
      if (!plan.evidence.layout.marketplaceRoot || !plan.effects.length) continue;
      const marketKey = `${agent}:${plan.evidence.layout.marketplaceRoot}`;
      const members = markets.get(marketKey) ?? [];
      members.push(key);
      markets.set(marketKey, members);
    }
  }
  for (const [marketplaceKey, keys] of markets) {
    const memberProviderKeys = unique(keys);
    const id = `marketplace:${marketplaceKey}`;
    // This seals the staged membership. Publication stays lazy: only the
    // first eligible native member can publish it once it is ready.
    nodes.push({ id, kind: 'marketplace-seal-batch', marketplaceKey, memberProviderKeys, dependsOn: [] });
    for (const [index, node] of nodes.entries()) {
      if (node.kind === 'unit-mutation' && memberProviderKeys.includes(node.providerKey)) {
        nodes[index] = { ...node, dependsOn: [...node.dependsOn, id] };
      }
    }
  }
  return { nodes: nodes.sort((left, right) => left.id.localeCompare(right.id, 'en')) };
}

/** Only provider positions selected by the prepared request carry write authority. */
export function planNormalSyncOrInstall(graph: BoundProviderGraph, targets: readonly RecoveryTarget[], options: ProjectionOptions): ActionGraph {
  return assembleActions(graph, targets, options);
}

export function planConfigApply(graph: BoundProviderGraph | undefined, targets: readonly RecoveryTarget[], options: ProjectionOptions): ActionGraph {
  // A saved command profile can be the only affected consumer.
  return assembleActions(graph, targets, { ...options, configApply: true });
}

export function planNormalRemove(graph: BoundProviderGraph | undefined, authorizedRemovals: readonly RecoveryTarget[],
  options: ProjectionOptions): ActionGraph {
  return assembleActions(graph, authorizedRemovals, { ...options, command: 'uninstall' });
}

export function planOfflineOutputsCleanup(authorizedTargets: readonly RecoveryTarget[],
  options: Pick<ProjectionOptions, 'scope' | 'operationPlans' | 'portableGroups'> = {}): ActionGraph {
  return assembleActions(undefined, authorizedTargets, { ...options, command: 'cleanup' });
}

export function planCatalogRetirement(operationPlan: OperationPlan | undefined, targets: readonly RecoveryTarget[]): ActionGraph {
  const proof = operationPlan?.evidence.confirmedCatalogRetirement;
  const native = targets.filter((target) => target.pluginId === proof?.pluginId && target.delivery?.kind === 'native' && !target.blockers.length);
  return assembleActions(undefined, native, { command: 'retire', operationPlans: operationPlan ? [operationPlan] : [] });
}

export function projectRecoveryActionGraph(graph: BoundProviderGraph | undefined,
  targets: readonly RecoveryTarget[], options: ProjectionOptions): ActionGraph {
  if (options.command === 'cleanup') return planOfflineOutputsCleanup(targets, options);
  if (options.command === 'uninstall' || options.command === 'remove') return planNormalRemove(graph, targets, options);
  if (options.configApply) return planConfigApply(graph, targets, options);
  return graph ? planNormalSyncOrInstall(graph, targets, options) : assembleActions(undefined, targets, options);
}
