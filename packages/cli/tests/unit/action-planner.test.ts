import { describe, expect, it } from 'vitest';
import { projectRecoveryActionGraph, type SourceActivationEvidence } from '../../src/lifecycle/action-planner.js';
import { providerKey, type BoundProviderGraph, type BoundProviderNode, type ProviderKey } from '../../src/lifecycle/bound-graph.js';
import type { RecoveryTarget } from '../../src/recovery/receipt.js';

type HostProvider = Extract<BoundProviderNode, { kind: 'host' }>;

function provider(name: string, scope: 'user' | 'project', dependencies: BoundProviderNode[] = []): HostProvider {
  const pluginId = `team/${name}`;
  return { kind: 'host', key: providerKey('grok', scope, pluginId), pluginId, physicalScope: scope, target: 'grok',
    bindings: [], renderUnits: [], physicalIdentities: [], declaredConsumers: [],
    edges: dependencies.map((dependency) => ({ kind: 'bound', dependencyPluginId: dependency.pluginId, provider: dependency.key })) };
}

function graph(...nodes: BoundProviderNode[]): BoundProviderGraph {
  return { phase: 'review', providers: new Map(nodes.map((node) => [node.key, node])), roots: [], errors: [], complete: true };
}

function target(node: HostProvider): RecoveryTarget {
  return { pluginId: node.pluginId, agent: node.target, scope: node.physicalScope,
    delivery: { kind: 'native', platform: 'grok' }, execution: 'not-run', observation: 'verified', blockers: [], requiredBy: [] };
}

describe('frozen action graph', () => {
  it('gates a project consumer on retiring every Grok shadow on its inherited chain, without selecting siblings', () => {
    const d = provider('d', 'user'), c = provider('c', 'user', [d]);
    const b = provider('b', 'project', [c]);
    const shadow = provider('d', 'project'), sibling = provider('s', 'user');
    const actions = projectRecoveryActionGraph(graph(d, c, b, sibling), [target(b), target(shadow)], {
      scope: 'project', command: 'sync', surplusCopies: [target(shadow)],
    }).nodes;
    const predecessors = (key: ProviderKey) => actions.find((node) => node.id === `provider:${key}`)?.dependsOn;
    expect(predecessors(shadow.key)).toEqual(['provider:grok:user:team/d']);
    expect(predecessors(b.key)).toContain('provider:grok:project:team/d');
    expect(predecessors(c.key)).toContain('provider:grok:user:team/d');
    expect(predecessors(sibling.key)).toBeUndefined();
  });
  it('retires the old placement only after its replacement and the removed consumer', () => {
    const old = provider('c', 'user'), removed = provider('a', 'user', [old]);
    const replacement = provider('c', 'project');
    const actions = projectRecoveryActionGraph(graph(replacement), [target(removed), target(old), target(replacement)], {
      command: 'uninstall', previousGraph: graph(removed, old), removalTargets: [target(old), target(removed)],
    }).nodes;
    expect(actions.find((node) => node.id === 'provider:grok:user:team/c')).toMatchObject({
      action: 'remove', dependsOn: ['provider:grok:project:team/c', 'provider:grok:user:team/a'],
    });
    expect(actions.find((node) => node.id === 'provider:grok:project:team/c')).toMatchObject({ action: 'no-write-settle' });
  });
  it('freezes provider and package prerequisites for a config snapshot, including a no-write revision', () => {
    const old = provider('dep', 'user'), projectDep = provider('dep', 'project');
    const a = provider('a', 'project', [old]);
    const actions = projectRecoveryActionGraph(graph(a, old, projectDep), [target(a), target(projectDep)], {
      command: 'sync', configApply: true, commandPackages: [
        { pluginId: 'team/a', packageId: 'pkg-a', selector: 'team/a', platforms: ['grok'], dependencies: ['team/dep'], action: 'sync' },
        { pluginId: 'team/dep', packageId: 'pkg-dep', selector: 'team/dep', platforms: ['grok'], action: 'keep-revision' },
      ],
    }).nodes;
    expect(actions.find((node) => node.id === 'command:pkg-a')).toMatchObject({
      dependsOn: ['command:pkg-dep', 'provider:grok:user:team/dep'],
    });
    expect(actions.find((node) => node.id === 'command:pkg-dep')).toMatchObject({ action: 'keep-revision' });
  });
  it('makes source activation a separate stage and drops the previous target actions', () => {
    const a = provider('a', 'project');
    const source: SourceActivationEvidence = { sourceId: 'team', configDigest: 'config', previousActive: null, requiresConfirmation: true,
      candidate: { sourceIdentity: 'team', logicalIdentity: 'logical', catalogVersion: '2.0.0', channel: 'latest',
        requestedRef: 'main', resolvedCommit: 'new', manifestDigest: 'manifest', snapshotDigest: 'snapshot', sourceConfigFingerprint: 'frozen' } };
    expect(projectRecoveryActionGraph(graph(a), [target(a)], {
      command: 'sync', sourceCandidates: [source],
    }).nodes).toEqual([{ id: 'activate-sources', kind: 'source-activation', sourceIds: ['team'], candidates: [source], dependsOn: [] }]);
  });

  it('adds a renderer script-barrier carrying fragmentProviderPluginIds for mutating fragment consumers even without artifacts.render', () => {
    const prov = provider('frag-provider', 'user');
    const cons: HostProvider = {
      ...provider('frag-consumer', 'user', [prov]),
      plugin: {
        rootDir: '/tmp/frag-consumer',
        sourceId: 'team',
        pluginId: 'team/frag-consumer',
        manifest: {
          schemaVersion: 4,
          name: 'frag-consumer',
          version: '1.0.0',
          description: 'Fragment consumer',
          platforms: ['grok'],
          dependencies: ['frag-provider'],
          skills: './skills',
          marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
          fragments: {
            slot: { plugin: 'frag-provider', provider: 'pool' },
          },
          requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
        },
      },
    };
    const actions = projectRecoveryActionGraph(graph(prov, cons), [target(cons)], {
      command: 'sync',
    }).nodes;
    const barrier = actions.find((node) => node.kind === 'script-barrier' && node.id === `renderer:${cons.key}`);
    expect(barrier).toMatchObject({
      kind: 'script-barrier',
      scriptKind: 'renderer',
      providerKey: cons.key,
      fragmentProviderPluginIds: ['team/frag-provider'],
      invalidateAllPlatformObservations: true,
    });
    const consNode = actions.find((node) => node.id === `provider:${cons.key}`);
    expect(consNode?.dependsOn).toContain(`renderer:${cons.key}`);
  });

  it('orders policy-retired consumers before dependencies via removalDependencies when absent from the bound graph', () => {
    const unit = (agent: 'opencode' | 'codex', scope: 'user' | 'project', name: string): RecoveryTarget => ({
      pluginId: `team/${name}`, agent, scope, delivery: { kind: 'native', platform: agent },
      execution: 'not-run', observation: 'verified', blockers: [], requiredBy: [],
    });
    const opencodeTargets = [
      unit('opencode', 'user', 'a'),
      unit('opencode', 'user', 'd'),
      unit('opencode', 'project', 'b'),
      unit('opencode', 'project', 'd'),
      unit('opencode', 'project', 'c'),
      unit('opencode', 'user', 'e'),
    ];
    const codexTargets = [
      unit('codex', 'project', 'b'),
      unit('codex', 'project', 'd'),
      unit('codex', 'user', 'd'),
    ];
    const allTargets = [...opencodeTargets, ...codexTargets];
    // Include an excluded consumer node present in graph.providers with empty edges.
    const excludedConsumer: HostProvider = {
      kind: 'host', key: providerKey('opencode', 'user', 'team/a'), pluginId: 'team/a',
      physicalScope: 'user', target: 'opencode', bindings: [], renderUnits: [],
      physicalIdentities: [], declaredConsumers: [], edges: [],
    };
    const actions = projectRecoveryActionGraph(graph(excludedConsumer), allTargets, {
      command: 'sync',
      removalTargets: allTargets,
      removalDependencies: new Map([
        ['team/a', ['team/d']],
        ['team/b', ['team/d']],
        ['team/c', ['team/e']],
      ]),
    }).nodes;
    const dependsOn = (id: string) => actions.find((node) => node.id === id)?.dependsOn;
    expect(dependsOn('provider:opencode:user:team/d')).toEqual(['provider:opencode:user:team/a']);
    expect(dependsOn('provider:opencode:project:team/d')).toEqual(['provider:opencode:project:team/b']);
    expect(dependsOn('provider:opencode:user:team/e')).toEqual(['provider:opencode:project:team/c']);
    expect(dependsOn('provider:codex:project:team/d')).toEqual(['provider:codex:project:team/b']);
    expect(dependsOn('provider:codex:user:team/d')).toEqual(['provider:codex:project:team/b']);
  });
});
