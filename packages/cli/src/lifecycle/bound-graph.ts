import { hasDeclaredFragments, resolvePluginKind } from '@lesliechan721/aw-plugin-core/manifest';
import type { AgentId } from '../intent/deployment-preferences.js';
import type { DeploymentBinding, PhysicalIdentity, ProductInstallation, RenderUnit } from '../platforms/contracts.js';
import { identityDigest } from '../platforms/identity.js';
import type { Diagnostic as PublicDiagnostic } from '../output/public-result.js';
import type { PluginMeta, Scope } from '../types.js';
import { resolveDelivery, type DemandRoot, type DemandSnapshot } from '../recovery/demand.js';
import type { JointDemandSnapshot } from '../recovery/joint-demand.js';
import type { RecoveryDiagnostic } from '../recovery/receipt.js';
import {
  MAX_DIRECT_PLUGIN_DEPENDENCIES, MAX_PLUGIN_DEPENDENCY_CLOSURE, MAX_PLUGIN_DEPENDENCY_DEPTH,
  resolvePluginDependencyClosure,
} from '../utils/plugin-dependencies.js';
import { CatalogProviderCompatibilityError } from '../utils/catalog-public-error.js';
import { platformPlacementPolicy } from './platform-policy.js';

type Diagnostic = RecoveryDiagnostic & Pick<PublicDiagnostic, 'severity'>;
export type ProviderKey = `${AgentId}:${Scope}:${string}` | `command:user:${string}`;
type UnboundReason = 'deliveryUnsupported' | 'dependencyExcluded' | 'dependencyContractInvalid'
  | 'sourceIdentityMismatch' | 'intentUnreadable' | 'providerUnobserved';
export type EdgeBinding =
  | { readonly kind: 'bound'; readonly dependencyPluginId: string; readonly provider: ProviderKey }
  | { readonly kind: 'unbound'; readonly dependencyPluginId: string; readonly reasonCode: UnboundReason; readonly diagnostic: Diagnostic };
type UnboundEdge = Extract<EdgeBinding, { kind: 'unbound' }>;

interface Consumer {
  readonly rootPluginId: string;
  readonly requirementScope: Scope;
}
interface ProviderIdentity {
  readonly key: ProviderKey;
  readonly pluginId: string;
  readonly plugin?: PluginMeta;
}
export type CandidateProviderNode = ProviderIdentity & (
  | { readonly kind: 'host'; readonly target: AgentId; readonly physicalScope: Scope }
  | { readonly kind: 'command'; readonly target: null; readonly physicalScope: 'user' }
);
export type BoundProviderNode = CandidateProviderNode & {
  readonly bindings: readonly DeploymentBinding[];
  readonly renderUnits: readonly RenderUnit[];
  readonly physicalIdentities: readonly PhysicalIdentity[];
  readonly edges: readonly EdgeBinding[];
  readonly declaredConsumers: readonly Consumer[];
}

export interface BoundRootBinding extends Consumer {
  readonly target: AgentId | null;
  readonly state: 'required' | 'excluded' | 'unsupported' | 'unresolved';
  readonly ownProvider?: ProviderKey;
  readonly transitiveProviders: readonly ProviderKey[];
  readonly unboundEdges: readonly UnboundEdge[];
  readonly blockers: readonly Diagnostic[];
  /** Active Catalog protection for a dependency whose manifest could not be read. */
  readonly protectedDependencies?: readonly string[];
}

export interface BoundProviderGraph {
  readonly phase: 'status' | 'review' | 'locked-execution' | 'postcheck';
  readonly roots: readonly BoundRootBinding[];
  readonly providers: ReadonlyMap<ProviderKey, BoundProviderNode>;
  readonly complete: boolean;
  readonly errors: readonly Diagnostic[];
}

export interface ProviderBindingEvidence {
  readonly presence: 'present' | 'safe-absent' | 'unknown';
  readonly bindings?: readonly DeploymentBinding[];
  readonly renderUnits?: readonly RenderUnit[];
  readonly physicalIdentities?: readonly PhysicalIdentity[];
}

interface InheritanceCandidate {
  readonly user: ProviderKey;
  readonly project: ProviderKey;
  readonly directlyDeclared: boolean;
}

type CandidateEdge = EdgeBinding | ({ readonly kind: 'inherit-static'; readonly dependencyPluginId: string } & InheritanceCandidate);
type CandidateRoot = Omit<BoundRootBinding, 'transitiveProviders' | 'unboundEdges'>;
export interface CandidateBindings {
  readonly roots: readonly CandidateRoot[];
  readonly providers: ReadonlyMap<ProviderKey, CandidateProviderNode>;
  readonly inheritanceCandidates: readonly InheritanceCandidate[];
  readonly edges: ReadonlyMap<ProviderKey, readonly CandidateEdge[]>;
  readonly errors: readonly Diagnostic[];
  readonly complete: boolean;
}

export function providerKey(target: AgentId | null, scope: Scope, pluginId: string): ProviderKey {
  return target === null ? `command:user:${pluginId}` : `${target}:${scope}:${pluginId}`;
}

// Resolve selectors only through reachable edges of the original root bindings.
// In particular, never manufacture a Project copy of an inherited User provider.
export function selectedProviderKeys(graph: BoundProviderGraph, ids?: readonly string[],
  targets?: readonly string[], scope?: Scope): Set<ProviderKey> {
  const selected = new Set<ProviderKey>();
  for (const root of graph.roots) {
    if (root.state !== 'required' || !root.ownProvider || scope && root.requirementScope !== scope
      || root.target !== null && targets && !targets.includes(root.target)) continue;
    for (const key of [root.ownProvider, ...root.transitiveProviders]) {
      const provider = graph.providers.get(key);
      if (provider && (!ids || ids.includes(provider.pluginId))) selected.add(key);
    }
  }
  for (const key of selected) for (const edge of graph.providers.get(key)?.edges ?? []) {
    if (edge.kind === 'bound') selected.add(edge.provider);
  }
  return selected;
}

/** Independently installed native packages can provide static Skills to a project. */
export function hasInheritableSkills({ manifest }: PluginMeta): boolean {
  return Boolean(manifest.skills) && !manifest.extensions && !manifest.mcpServers && !manifest.artifacts
    && !manifest.config && !manifest.command && !manifest.nativeTools && !hasDeclaredFragments(manifest)
    && !manifest.scripts?.artifacts?.render;
}

function bound(dependencyPluginId: string, provider: ProviderKey): EdgeBinding {
  return { kind: 'bound', dependencyPluginId, provider };
}

const edgeReason: Record<UnboundReason, string> = {
  deliveryUnsupported: 'does not support the required target or scope',
  dependencyExcluded: 'is excluded by local preferences',
  dependencyContractInvalid: 'has an invalid dependency contract',
  sourceIdentityMismatch: 'has a different Catalog source identity',
  intentUnreadable: 'may depend on an unreadable User declaration',
  providerUnobserved: 'has no conclusive provider observation',
};

function unbound(consumer: CandidateProviderNode, dependencyPluginId: string, reasonCode: UnboundReason,
  readFailure?: 'pluginManifestUnavailable' | 'jointDemandUnknown'): UnboundEdge {
  return { kind: 'unbound', dependencyPluginId, reasonCode, diagnostic: {
    code: reasonCode, severity: 'error', pluginId: dependencyPluginId,
    subject: { pluginId: dependencyPluginId, scope: consumer.physicalScope, target: consumer.target ?? undefined },
    message: `${consumer.pluginId} → ${dependencyPluginId} @ ${consumer.target ?? 'User commands'}: ${edgeReason[reasonCode]}.`,
    ...(readFailure ? { detail: { reasonCode: readFailure } } : {}),
  } };
}

function protectedCatalogDependencies(demand: DemandSnapshot, root: DemandRoot): string[] {
  if (root.sourceState !== 'ready' || !(root.unreadableDependency || root.blockers.includes('pluginManifestUnavailable'))) return [];
  const source = demand.catalogOperationContext?.catalog.sources.find((entry) => entry.sourceId === root.sourceId)?.resolution;
  if (!source) return [];
  try {
    return resolvePluginDependencyClosure(source.manifest.entries, [root.pluginId.split('/')[1]!])
      .map((entry) => `${root.sourceId}/${entry.name}`);
  } catch { return []; }
}

function sameSource(user: PluginMeta, project: PluginMeta): boolean {
  return user.sourceId === project.sourceId && user.sourceIdentity === project.sourceIdentity
    && user.catalogLogicalIdentity === project.catalogLogicalIdentity;
}

function rootReachability(root: ProviderKey, edgesFor: (key: ProviderKey) => readonly EdgeBinding[],
  onLimit: (key: ProviderKey, edge: Extract<EdgeBinding, { kind: 'bound' }>, cycle: boolean) => UnboundEdge) {
  const providers = new Set<ProviderKey>();
  const pluginIds = new Set<string>();
  const unboundEdges = new Set<UnboundEdge>();
  const active = new Set<ProviderKey>();
  const deepest = new Map<ProviderKey, number>();
  function visit(key: ProviderKey, depth: number): void {
    if ((deepest.get(key) ?? -1) >= depth) return;
    deepest.set(key, depth);
    active.add(key);
    for (const edge of edgesFor(key)) {
      if (edge.kind === 'unbound') unboundEdges.add(edge);
      else if (active.has(edge.provider) || depth >= MAX_PLUGIN_DEPENDENCY_DEPTH
        || !pluginIds.has(edge.dependencyPluginId) && pluginIds.size >= MAX_PLUGIN_DEPENDENCY_CLOSURE - 1) {
        unboundEdges.add(onLimit(key, edge, active.has(edge.provider)));
      } else {
        providers.add(edge.provider);
        pluginIds.add(edge.dependencyPluginId);
        visit(edge.provider, depth + 1);
      }
    }
    active.delete(key);
  }
  visit(root, 0);
  return { providers, unboundEdges };
}

export function deriveCandidateBindings(snapshot: JointDemandSnapshot): CandidateBindings {
  const demands = [snapshot.user, ...(snapshot.project ? [snapshot.project] : [])];
  const roots: CandidateRoot[] = [];
  const providers = new Map<ProviderKey, CandidateProviderNode>();
  const edges = new Map<ProviderKey, readonly CandidateEdge[]>();
  const inheritanceCandidates = new Map<ProviderKey, InheritanceCandidate>();
  const errors: Diagnostic[] = demands.flatMap((demand) => demand.errors.map((error) => ({ ...error, severity: 'error' as const })));
  const preferences = snapshot.preferences;
  const complete = Boolean(preferences && demands.every((demand) => demand.roots !== null));
  if (!preferences) return { roots, providers, edges, inheritanceCandidates: [], errors, complete };
  if (!preferences.targets.length && demands.some((demand) => demand.roots?.some((root) => root.kind !== 'command'))) {
    errors.push({ code: 'targetsNotConfigured', severity: 'error', message: 'No local Agent targets are configured.' });
  }
  const excluded = new Set(preferences.exclusions.map(({ plugin, target }) => `${target}:${plugin}`));
  const isExcluded = (id: string, target: AgentId) => excluded.has(`${target}:${id}`);
  const plugins = new Map(demands.map((demand) =>
    [demand.scope, new Map(demand.plugins.flatMap((plugin) => plugin.pluginId ? [[plugin.pluginId, plugin] as const] : []))]));
  for (const demand of demands) for (const root of demand.roots ?? []) {
    if (root.plugin && !plugins.get(demand.scope)?.has(root.pluginId)) plugins.get(demand.scope)?.set(root.pluginId, root.plugin);
  }
  const getPlugin = (scope: Scope, id: string) => plugins.get(scope)?.get(id);
  function addProvider(target: AgentId | null, scope: Scope, pluginId: string, plugin = getPlugin(scope, pluginId)): ProviderKey {
    const key = providerKey(target, scope, pluginId);
    if (!providers.has(key)) {
      const identity = { key, pluginId, plugin };
      providers.set(key, target === null ? { ...identity, kind: 'command', target, physicalScope: 'user' }
        : { ...identity, kind: 'host', target, physicalScope: scope });
    }
    return key;
  }
  for (const demand of demands) for (const root of demand.roots ?? []) for (const target of root.kind === 'command' ? [null] : preferences.targets) {
    const ownProvider = addProvider(target, demand.scope, root.pluginId);
    const node = providers.get(ownProvider)!;
    const state = target !== null && isExcluded(root.pluginId, target) ? 'excluded'
      : !node.plugin || root.blockers.length ? 'unresolved'
        : target !== null && !resolveDelivery(node.plugin.manifest, target, demand.scope) ? 'unsupported' : 'required';
    const sourceError = demand.catalogOperationContext?.catalog.sources.find(({ sourceId }) => sourceId === root.sourceId)?.error;
    const unsupportedCapability = sourceError instanceof CatalogProviderCompatibilityError;
    const legacyRecoveryCapability = unsupportedCapability && sourceError.missingCapabilities.length === 1
      && sourceError.missingCapabilities[0] === 'aw.plugin-recovery.v2';
    const blockers: Diagnostic[] = state === 'unresolved' ? root.blockers.map((code) => ({
      code, severity: 'error', pluginId: root.pluginId,
      message: code === 'awCapabilityUnsupported' && unsupportedCapability ? sourceError.message : `${root.pluginId}: ${code}.`,
      subject: { pluginId: root.pluginId, sourceId: root.sourceId, scope: demand.scope, target: target ?? undefined },
      ...(code === 'awCapabilityUnsupported' && legacyRecoveryCapability ? { detail: { reasonCode: 'legacyPluginRecoveryCapability' } } : {}),
    })) : [];
    const protectedDependencies = state === 'unresolved' || root.unreadableDependency
      ? protectedCatalogDependencies(demand, root) : [];
    roots.push({ rootPluginId: root.pluginId, requirementScope: demand.scope, target, state, ownProvider, blockers,
      ...(protectedDependencies.length ? { protectedDependencies } : {}) });
  }

  const explicitProject = new Set(roots.filter((entry) => entry.state === 'required' && entry.requirementScope === 'project')
    .map((entry) => entry.ownProvider!));
  const explicitUser = new Set(roots.filter((entry) => entry.state === 'required' && entry.requirementScope === 'user')
    .map((entry) => entry.ownProvider!));
  const unresolvedUser = roots.filter((entry) => entry.requirementScope === 'user'
    && (entry.state === 'unresolved' || entry.state === 'required' && entry.protectedDependencies?.length));
  const requiredUser = new Set<ProviderKey>();
  const expanded = new Set<ProviderKey>(explicitUser);
  const unreadableManifests = new Map(demands.map((demand) => [demand.scope, demand.unreadableManifestIds]));
  // Queue both sides of every unresolved placement, so observation covers either outcome.
  const pending = [...explicitUser];
  function enqueue(key: ProviderKey): void {
    if (expanded.has(key)) return;
    expanded.add(key);
    pending.push(key);
  }
  function expand(key: ProviderKey): void {
    if (edges.has(key)) return;
    const node = providers.get(key)!;
    if (!node.plugin) return;
    const { manifest } = node.plugin;
    const sourceId = node.plugin.sourceId ?? node.pluginId.split('/')[0]!;
    const deps = [...new Set(manifest.dependencies ?? [])].sort();
    const derived = deps.map((name): CandidateEdge => {
      const id = `${sourceId}/${name}`;
      if (deps.length > MAX_DIRECT_PLUGIN_DEPENDENCIES) return unbound(node, id, 'dependencyContractInvalid');
      const dependency = getPlugin(node.physicalScope, id) ?? (node.kind === 'command' ? getPlugin('project', id) : undefined);
      if (!dependency) return unreadableManifests.get(node.physicalScope)?.has(id)
        ? unbound(node, id, 'providerUnobserved', 'pluginManifestUnavailable')
        : unbound(node, id, 'dependencyContractInvalid');
      if (resolvePluginKind(dependency.manifest) === 'command') {
        if (!sameSource(node.plugin!, dependency)) return unbound(node, id, 'sourceIdentityMismatch');
        const commandKey = addProvider(null, 'user', id, dependency);
        const command = providers.get(commandKey)!;
        if (!command.plugin || !sameSource(command.plugin, dependency)) return unbound(node, id, 'sourceIdentityMismatch');
        enqueue(commandKey);
        return bound(id, commandKey);
      }
      if (node.kind === 'command') return unbound(node, id, 'dependencyContractInvalid');
      const scopedKey = addProvider(node.target, node.physicalScope, id, dependency);
      if (isExcluded(id, node.target)) return unbound(node, id, 'dependencyExcluded');
      if (!resolveDelivery(dependency.manifest, node.target, node.physicalScope)) return unbound(node, id, 'deliveryUnsupported');
      enqueue(scopedKey);
      if (node.physicalScope === 'user' || explicitProject.has(scopedKey)) return bound(id, scopedKey);

      const policy = platformPlacementPolicy(node.target);
      const needsStaticSkill = policy.projectInheritance === 'declared-or-present-static-skills';
      if (needsStaticSkill && (!dependency.sourceIdentity || !hasInheritableSkills(dependency))) return bound(id, scopedKey);
      if (snapshot.user.roots === null) return unbound(node, id, 'intentUnreadable');
      const userKey = providerKey(node.target, 'user', id);
      if (!requiredUser.has(userKey)) {
        const uncertain = unresolvedUser.find((root) =>
          root.target === node.target && root.rootPluginId.split('/')[0] === sourceId
          && (!root.protectedDependencies?.length || root.protectedDependencies.includes(id)));
        if (uncertain) return uncertain.blockers.some((item) => item.code === 'sourceIdentityMismatch')
          ? unbound(node, id, 'sourceIdentityMismatch') : unbound(node, id, 'providerUnobserved', 'jointDemandUnknown');
        return bound(id, scopedKey);
      }
      const userPlugin = getPlugin('user', id);
      if (!userPlugin || !sameSource(userPlugin, dependency)) return unbound(node, id, 'sourceIdentityMismatch');
      if (policy.projectInheritance === 'shared-package') return bound(id, userKey);
      if (needsStaticSkill && !hasInheritableSkills(userPlugin)) return bound(id, scopedKey);
      const candidate = { user: userKey, project: scopedKey, directlyDeclared: explicitUser.has(userKey) };
      inheritanceCandidates.set(scopedKey, candidate);
      return needsStaticSkill ? { kind: 'inherit-static', dependencyPluginId: id, ...candidate } : bound(id, userKey);
    });
    edges.set(key, derived);
  }

  for (const key of pending) expand(key);
  for (const root of explicitUser) {
    const closure = rootReachability(root, (key) => (edges.get(key) ?? []).filter((edge) => edge.kind !== 'inherit-static'),
      (key, edge) => unbound(providers.get(key)!, edge.dependencyPluginId, 'dependencyContractInvalid'));
    if ([...closure.unboundEdges].some((edge) => edge.reasonCode === 'providerUnobserved')) {
      unresolvedUser.push(roots.find((entry) => entry.ownProvider === root)!);
    }
    requiredUser.add(root);
    for (const key of closure.providers) requiredUser.add(key);
  }
  const userCount = pending.length;
  for (const root of explicitProject) enqueue(root);
  for (let index = userCount; index < pending.length; index++) expand(pending[index]!);

  return { roots, providers, edges, inheritanceCandidates: [...inheritanceCandidates.values()], errors, complete };
}

/** Physical Project copies can predate a switch to User, including dependencies below the inherited Skill. */
export function projectCopyCandidates(candidates: CandidateBindings): Extract<CandidateProviderNode, { kind: 'host' }>[] {
  const possible = new Set(candidates.inheritanceCandidates.map((candidate) => candidate.user));
  const personal: Extract<CandidateProviderNode, { kind: 'host' }>[] = [];
  for (const key of possible) {
    for (const edge of candidates.edges.get(key) ?? []) {
      if (edge.kind === 'bound') possible.add(edge.provider);
    }
    const user = candidates.providers.get(key)!;
    if (user.kind === 'command') continue;
    const project = candidates.providers.get(providerKey(user.target, 'project', user.pluginId));
    if (user.plugin && project?.plugin && sameSource(user.plugin, project.plugin)) personal.push(user);
  }
  return personal;
}

function mergeProductConsumers<T extends { id: string; consumers: ProductInstallation[] }>(items: readonly T[]): T[] {
  const merged = new Map<string, T>();
  for (const item of items) {
    const previous = merged.get(item.id);
    const consumers = previous ? new Map([...previous.consumers, ...item.consumers].map((product) => [product.id, product])) : undefined;
    merged.set(item.id, consumers ? { ...item, consumers: [...consumers.values()] } : item);
  }
  return [...merged.values()];
}

export function freezeBoundProviderGraph(candidates: CandidateBindings, evidence: ReadonlyMap<ProviderKey, ProviderBindingEvidence>,
  phase: BoundProviderGraph['phase']): BoundProviderGraph {
  const chosenEdges = new Map<ProviderKey, EdgeBinding[]>();
  function choices(key: ProviderKey): EdgeBinding[] {
    const known = chosenEdges.get(key);
    if (known) return known;
    const node = candidates.providers.get(key)!;
    const selected = (candidates.edges.get(key) ?? []).map((edge) => {
      if (edge.kind !== 'inherit-static') return edge;
      const presence = evidence.get(edge.user)?.presence;
      if (!presence || presence === 'unknown') return unbound(node, edge.dependencyPluginId, 'providerUnobserved');
      return bound(edge.dependencyPluginId, presence === 'present' || edge.directlyDeclared ? edge.user : edge.project);
    });
    chosenEdges.set(key, selected);
    return selected;
  }

  const consumers = new Map<ProviderKey, Consumer[]>();
  const roots = candidates.roots.map((candidate): BoundRootBinding => {
    const { ownProvider, rootPluginId, requirementScope, state } = candidate;
    const transitiveProviders: ProviderKey[] = [];
    const unboundEdges: UnboundEdge[] = [];
    if (ownProvider && state === 'required') {
      const closure = rootReachability(ownProvider, choices, (key, edge, cycle) => {
        const invalid = unbound(candidates.providers.get(key)!, edge.dependencyPluginId, 'dependencyContractInvalid');
        if (cycle) {
          const outgoing = choices(key);
          outgoing[outgoing.indexOf(edge)] = invalid;
        }
        return invalid;
      });
      transitiveProviders.push(...closure.providers);
      unboundEdges.push(...closure.unboundEdges);
    }
    for (const provider of [...(ownProvider ? [ownProvider] : []), ...transitiveProviders]) {
      const entry = { rootPluginId, requirementScope };
      const existing = consumers.get(provider);
      if (existing) existing.push(entry);
      else consumers.set(provider, [entry]);
    }
    return { ...candidate, transitiveProviders, unboundEdges, blockers: [
      ...candidate.blockers, ...unboundEdges.map((edge) => edge.diagnostic),
    ] };
  });
  const providers = new Map<ProviderKey, BoundProviderNode>();
  for (const [key, declaredConsumers] of consumers) {
    const node = candidates.providers.get(key)!;
    const own = evidence.get(key);
    const project = node.kind === 'host' && node.physicalScope === 'user' && platformPlacementPolicy(node.target).packageLayout === 'shared-user-package'
      && declaredConsumers.some((entry) => entry.requirementScope === 'project')
      ? evidence.get(providerKey(node.target, 'project', node.pluginId)) : undefined;
    providers.set(key, {
      ...node,
      bindings: mergeProductConsumers([...(own?.bindings ?? []), ...(project?.bindings ?? [])]),
      renderUnits: mergeProductConsumers([...(own?.renderUnits ?? []), ...(project?.renderUnits ?? [])]),
      physicalIdentities: [...new Map([...(own?.physicalIdentities ?? []), ...(project?.physicalIdentities ?? [])]
        .map((identity) => [identityDigest(identity), identity])).values()],
      edges: chosenEdges.get(key) ?? [],
      declaredConsumers,
    });
  }
  const complete = candidates.complete && roots.every((root) => root.state !== 'unresolved'
    && root.unboundEdges.every((edge) => edge.reasonCode !== 'providerUnobserved' && edge.reasonCode !== 'intentUnreadable'));
  return { phase, roots, providers, complete, errors: [...new Set([...candidates.errors, ...roots.flatMap((root) => root.blockers)])] };
}
