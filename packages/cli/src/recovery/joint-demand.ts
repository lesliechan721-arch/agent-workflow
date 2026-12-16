import type { PluginMeta, Scope } from '../types.js';
import { resolveWorkContext, type WorkContext } from '../intent/work-context.js';
import { createEmptyPreferences, type AgentId, type DeploymentPreferences } from '../intent/deployment-preferences.js';
import { ensureDemandCatalogOperationContext, readDemand, type DemandSnapshot, type ReadDemandOptions } from './demand.js';
import type { RecoveryDiagnostic, RecoveryTarget } from './receipt.js';
import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import type { DeploymentObservation } from '../platforms/contracts.js';
import type { NativeSharedReference, NativeSharedReferenceView } from '../utils/native-demand.js';
import type { RecoveryStatus } from '../lifecycle/world-observer.js';
import {
  deriveCandidateBindings, freezeBoundProviderGraph, providerKey,
  type BoundProviderGraph, type CandidateBindings, type ProviderKey,
} from '../lifecycle/bound-graph.js';
import { observeIntent } from '../intent/intent-store.js';
import { readCatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { CatalogPreparationReadScope } from '../utils/catalog-operation-context.js';

export interface JointDemandSnapshot {
  context: WorkContext;
  user: DemandSnapshot;
  project?: DemandSnapshot;
  preferences: DeploymentPreferences | null;
}
export interface DemandContribution {
  root: string;
  scope: Scope;
  path: string[];
}
export interface JointPlacement {
  pluginId: string;
  target: AgentId;
  scope: Scope;
  plugin: PluginMeta;
  contributions: DemandContribution[];
}
export interface JointRootTarget {
  pluginId: string;
  scope: Scope;
  target: AgentId;
  state: 'required' | 'excluded' | 'unsupported' | 'blocked' | 'unknown';
  dependencies: string[];
  blockers: RecoveryDiagnostic[];
  reasons?: RecoveryDiagnostic[];
}
export interface JointDemandPlan {
  roots: JointRootTarget[];
  placements: JointPlacement[];
  errors: RecoveryDiagnostic[];
  complete: boolean;
  graph: BoundProviderGraph;
}

export function isInstalledSkillProvider(target: RecoveryTarget): boolean {
  return target.scope === 'user' && target.observation === 'verified' && hasReadyProviderSkills(target);
}

export function hasReadyProviderSkills(target: Pick<RecoveryTarget, 'content' | 'blockers' | 'componentGaps' | 'installedComponentCount' | 'reasons'>): boolean {
  return target.content === 'satisfied'
    && !target.blockers.length && !target.componentGaps?.some((gap) => !isDeliveryCapabilityGap(gap)) && (target.installedComponentCount ?? 0) > 0
    && !target.reasons?.some((entry) => entry.code === 'opencodePluginLoadFailed');
}

export function isSupplementOnlyProvider(target: Pick<RecoveryTarget, 'scope' | 'observation' | 'content' | 'blockers' | 'deploymentObservations'>): boolean {
  return target.observation === 'verified' && target.content === 'satisfied' && !target.blockers.length
    && (target.deploymentObservations?.length ?? 0) > 0
    && target.deploymentObservations!.every(({ after }) => after.package === 'absent'
      && (after.packageOwnership ?? after.ownership) === 'absent'
      && (after.supplements?.length ?? 0) > 0
      && after.supplements!.every((entry) => entry.scope === target.scope && entry.presence === 'present'
        && entry.ownership === 'aw' && entry.integrity === 'intact'));
}

export interface ProjectSkillProvider {
  pluginId: string;
  target: AgentId;
  sourceIdentity: string;
  projectCopy: 'absent' | 'owned' | 'blocked';
  userState: 'ready' | 'absent' | 'needs-repair';
}

/** Account for the package and every independently installed part before offering retirement. */
export function projectCopyOwnership(after: DeploymentObservation): ProjectSkillProvider['projectCopy'] {
  const ownership = after.packageOwnership ?? after.ownership;
  if (after.package === 'unknown' || after.packageIntegrity === 'corrupted'
    || ['foreign', 'shared', 'unknown'].includes(ownership) || ['foreign', 'shared', 'unknown'].includes(after.ownership)
    || after.antigravityLegacyProjectPackage?.state === 'unconfirmed'
    || after.supplements?.some((unit) => unit.presence === 'unknown'
      || unit.presence === 'present' && (unit.ownership !== 'aw' || unit.integrity !== 'intact'))) return 'blocked';
  if (after.package === 'present' && ownership !== 'aw') return 'blocked';
  if (after.package === 'present' || after.antigravityLegacyProjectPackage?.state === 'owned'
    || after.supplements?.some((unit) => unit.presence === 'present')) return 'owned';
  return 'absent';
}

type PlacementPosition = Pick<JointPlacement, 'pluginId' | 'target' | 'scope'>;
const placementKey = ({ pluginId, target, scope }: PlacementPosition): ProviderKey => providerKey(target, scope, pluginId);

export function indexJointDependencies(demand: JointDemandPlan) {
  const placements = new Map(demand.placements.map((item) => [placementKey(item), item]));
  const byPlugin = new Map<string, ProviderKey[]>();
  for (const node of demand.graph.providers.values()) {
    const keys = byPlugin.get(node.pluginId) ?? [];
    keys.push(node.key);
    byPlugin.set(node.pluginId, keys);
  }
  function directProviders(consumer: PlacementPosition): JointPlacement[] {
    return (demand.graph.providers.get(placementKey(consumer))?.edges ?? []).flatMap((edge) => {
      const provider = edge.kind === 'bound' ? placements.get(edge.provider) : undefined;
      return provider ? [provider] : [];
    });
  }
  function providers(consumer: PlacementPosition): Set<JointPlacement> {
    const closure = new Set<JointPlacement>();
    const visit = (position: PlacementPosition) => {
      for (const provider of directProviders(position)) {
        if (closure.has(provider)) continue;
        closure.add(provider);
        visit(provider);
      }
    };
    visit(consumer);
    return closure;
  }
  const dependencies = new Map<string, Set<string>>();
  function reaches(root: string, dependency: string): boolean {
    if (root === dependency) return true;
    const known = dependencies.get(root);
    if (known) return known.has(dependency);
    const ids = new Set<string>();
    const keys = new Set<ProviderKey>();
    const visit = (key: ProviderKey): void => {
      if (keys.has(key)) return;
      keys.add(key);
      const provider = demand.graph.providers.get(key);
      if (!provider) return;
      ids.add(provider.pluginId);
      for (const edge of provider.edges) if (edge.kind === 'bound') visit(edge.provider);
    };
    for (const key of byPlugin.get(root) ?? []) visit(key);
    dependencies.set(root, ids);
    return ids.has(dependency);
  }
  return { reaches, directProviders, providers };
}

export async function readJointDemand(options: Omit<ReadDemandOptions, 'scope' | 'preferences' | 'resolveCatalog'> & {
  scope?: Scope; context?: Scope; preferences?: DeploymentPreferences; expectedProjectRoot?: string;
  resetInvalidPreferences?: boolean;
  /** Under the write lock bind reviewed source IDs and current roots in one disk read window. */
  rebindCatalog?: boolean;
}): Promise<JointDemandSnapshot> {
  const context = await resolveWorkContext(options);
  if (options.expectedProjectRoot && context.projectRoot !== options.expectedProjectRoot) {
    throw new Error('projectRootUnavailable: the reviewed project root is no longer available.');
  }
  const { preferences: draftPreferences, resetInvalidPreferences, ...readOptions } = options;
  const [userIntent, projectIntent] = await Promise.all([
    options.intent ?? observeIntent({ ...options, scope: 'user' }),
    context.projectRoot ? options.intent ?? observeIntent({ ...options, scope: 'project', cwd: context.projectRoot }) : undefined,
  ]);
  const catalogReadScope = options.catalogReadScope ?? new CatalogPreparationReadScope(options);
  const roots = [userIntent, projectIntent].flatMap((intent) => intent?.state === 'valid' ? intent.value.roots : []);
  let catalog: ReturnType<NonNullable<ReadDemandOptions['resolveCatalog']>> | undefined;
  const resolveCatalog = () => catalog ??= (async () => {
    const snapshot = await readCatalogSourcesConfigSnapshot(options.env);
    const configured = new Set(snapshot.config.sources.map((source) => source.id));
    const sourceIds = roots.map((root) => root.pluginId.split('/')[0]!);
    const reviewed = options.catalogOperationContext;
    if (options.rebindCatalog && reviewed) sourceIds.push(...reviewed.catalog.sources.map((entry) => entry.sourceId));
    const resolved = await ensureDemandCatalogOperationContext({
      base: options.rebindCatalog ? undefined : reviewed,
      baseMode: options.catalogContextMode,
      env: options.env, configSnapshot: snapshot, signal: options.signal, sourceIds: sourceIds.filter((id) => configured.has(id)),
    }, catalogReadScope);
    // Without roots a rejected base has no replacement to pass to either scope.
    const context = roots.length || resolved === reviewed || options.rebindCatalog ? resolved : undefined;
    return { context, configured };
  })();
  // As with standalone rebind, control file errors must reach the locked caller.
  if (options.rebindCatalog && options.catalogOperationContext) await resolveCatalog();
  const shared = { resolveCatalog: roots.length || options.catalogOperationContext ? resolveCatalog : undefined, catalogReadScope };
  const user = await readDemand({ ...readOptions, ...shared, intent: userIntent, scope: 'user' });
  const project = context.projectRoot ? await readDemand({ ...readOptions, ...shared, intent: projectIntent,
    scope: 'project', cwd: context.projectRoot, preferences: user.preferences }) : undefined;
  const observed = user.preferences;
  const resetCandidate = resetInvalidPreferences && observed.state === 'invalid' && 'rawDigest' in observed
    && draftPreferences?.targets.length === 0 && draftPreferences.exclusions.length === 0 ? draftPreferences : undefined;
  if (resetCandidate) {
    // Keep the actual observations for Review and the locked evidence comparison.
    user.errors = user.errors.filter(({ code }) => code !== 'deploymentPreferencesInvalid');
    if (project) project.errors = project.errors.filter(({ code }) => code !== 'deploymentPreferencesInvalid');
  }
  const preferences = resetInvalidPreferences ? resetCandidate ?? null
    : draftPreferences ?? (observed.state === 'valid' ? observed.value
      : observed.state === 'absent' ? createEmptyPreferences() : null);
  return { context, user, project, preferences };
}

/** Project the frozen provider graph for lifecycle callers still using placement contributions. */
export function projectJointDemand(graph: BoundProviderGraph): JointDemandPlan {
  const placements = new Map<ProviderKey, JointPlacement>();
  const placementGroups = new Map<string, number>();
  const placementGroup = (item: JointPlacement): string => `${item.target}:${item.pluginId}`;
  const roots = graph.roots.flatMap((root): JointRootTarget[] => {
    if (root.target === null) return [];
    const blockers = root.blockers;
    const unobserved = blockers.some((entry) => entry.code === 'providerUnobserved' || entry.code === 'intentUnreadable');
    const state = root.state === 'unresolved' || unobserved ? 'unknown'
      : blockers.length ? 'blocked' : root.state;
    const dependencies = new Set(root.protectedDependencies);
    const seen = new Set<ProviderKey>();
    function walk(key: ProviderKey, priorPath: string[]): void {
      if (seen.has(key)) return;
      seen.add(key);
      const node = graph.providers.get(key);
      if (!node) return;
      const path = [...priorPath, node.pluginId];
      for (const edge of node.edges) {
        if (edge.kind === 'bound') walk(edge.provider, path);
        else dependencies.add(edge.dependencyPluginId);
      }
      dependencies.add(node.pluginId);
      if (state !== 'required' || !node.plugin || node.kind === 'command') return;
      const contribution = { root: root.rootPluginId, scope: root.requirementScope, path };
      const existing = placements.get(key);
      if (existing) { existing.contributions.push(contribution); return; }
      const placement = { pluginId: node.pluginId, target: node.target, scope: node.physicalScope,
        plugin: node.plugin, contributions: [contribution] };
      placements.set(key, placement);
      const group = placementGroup(placement);
      if (!placementGroups.has(group)) placementGroups.set(group, placementGroups.size);
    }
    if (root.ownProvider && root.state === 'required') walk(root.ownProvider, []);
    return [{ pluginId: root.rootPluginId, scope: root.requirementScope, target: root.target, state,
      dependencies: [...dependencies], blockers: [...blockers] }];
  });
  return { graph, roots, complete: graph.complete,
    errors: [...graph.errors],
    placements: [...placements.values()].sort((left, right) =>
      placementGroups.get(placementGroup(left))! - placementGroups.get(placementGroup(right))!
      || (left.scope === right.scope ? 0 : left.scope === 'user' ? -1 : 1)),
  };
}

/** Declaration-only consumers need the scoped candidate preview before any physical observation. */
export function deriveJointDemand(snapshot: JointDemandSnapshot): JointDemandPlan {
  const candidates = deriveCandidateBindings(snapshot);
  const edges: CandidateBindings['edges'] = new Map([...candidates.edges].map(([key, outgoing]) => [key, outgoing.map((edge) =>
    edge.kind === 'inherit-static' ? { kind: 'bound' as const, dependencyPluginId: edge.dependencyPluginId, provider: edge.project } : edge)]));
  const graph = freezeBoundProviderGraph({ ...candidates, edges }, new Map(), 'review');
  return projectJointDemand(graph);
}

/** These facts cover only the authorized User and current-project observations. */
export function deriveSharedReferenceView(snapshot: JointDemandSnapshot, demand: JointDemandPlan,
  status: RecoveryStatus): NativeSharedReferenceView {
  const desired: NativeSharedReference[] = demand.placements.flatMap((placement) => placement.target !== 'generic'
    && placement.plugin.sourceIdentity ? [{ pluginId: placement.pluginId, sourceIdentity: placement.plugin.sourceIdentity,
      platform: placement.target, scope: placement.scope,
      projectRoot: placement.scope === 'project' ? snapshot.context.projectRoot ?? null : null }] : []);
  const plugins = new Map([...snapshot.user.plugins, ...(snapshot.project?.plugins ?? [])].map((plugin) => [plugin.pluginId, plugin]));
  const observed: NativeSharedReference[] = [];
  const observations: NativeSharedReferenceView['observations'] = [];
  for (const target of [...(status.observedTargets ?? status.inventory?.flatMap((root) => root.targetResults) ?? []), ...status.extraObserved]) {
    const sourceIdentity = plugins.get(target.pluginId)?.sourceIdentity;
    if (target.agent === null || target.agent === 'generic' || !sourceIdentity) continue;
    const reference: NativeSharedReference = { pluginId: target.pluginId, sourceIdentity, platform: target.agent,
      scope: target.scope, projectRoot: target.scope === 'project' ? snapshot.context.projectRoot ?? null : null };
    if (!target.deploymentObservations?.length) { observations.push({ ...reference, complete: false }); continue; }
    for (const deployment of target.deploymentObservations) {
      const { after } = deployment;
      const actual = { ...reference, physicalKey: after.physicalKey };
      const sharedActivation = target.scope === 'project' && ['codex', 'copilot'].includes(target.agent);
      const scopedRegistration = target.agent === 'claude';
      // Project activation can be inherited. User neutral activation is already
      // independent and must not be denied by a supplemental declaration.
      const declared = sharedActivation ? after.configuration?.activation : undefined;
      observations.push({ ...actual, complete: after.registration !== 'unknown' && after.package !== 'unknown'
        && after.consumers.every((consumer) => consumer.activation !== 'unknown')
        && (!sharedActivation || declared !== undefined && declared !== 'unknown')
        && (!scopedRegistration || after.scopeRegistration !== undefined && after.scopeRegistration !== 'unknown') });
      if (scopedRegistration ? after.scopeRegistration === 'present' : sharedActivation ? declared === 'enabled'
        : after.consumers.some((consumer) => consumer.activation === 'enabled')) observed.push(actual);
    }
  }
  return { scopes: [...snapshot.context.scopes], projectRoot: snapshot.context.projectRoot ?? null,
    desiredComplete: demand.complete, desired, observed, observations };
}

/** Used before saving an exclusion; placements can be blocked without rejecting targets. */
export async function validateExclusions(options: Parameters<typeof readJointDemand>[0], preferences: DeploymentPreferences): Promise<void> {
  const plan = deriveJointDemand(await readJointDemand({ ...options, preferences }));
  const conflicts = plan.errors.filter((error) => error.code === 'dependencyExcluded');
  if (conflicts.length) throw new Error(`dependencyExcluded: ${conflicts.map((error) => error.message).join('\n')}`);
  if (!plan.complete) throw new Error('jointDemandUnknown: cannot validate exclusions.');
}
