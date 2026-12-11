import { describe, expect, it } from 'vitest';
import { projectRecoveryActionGraph, type SourceActivationEvidence } from '../../src/lifecycle/action-planner.js';
import { providerKey, type BoundProviderGraph, type BoundProviderNode, type ProviderKey } from '../../src/lifecycle/bound-graph.js';
import { executeJointInstall } from '../../src/lifecycle/dag-executor.js';
import { sealExecutionGraph } from '../../src/lifecycle/locked-preparation.js';
import type { RecoveryPlan } from '../../src/lifecycle/operation-types.js';
import type { RecoveryReceipt, RecoveryTarget } from '../../src/recovery/receipt.js';
import type { CommandProducerResult } from '../../src/types.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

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

  it('avoids cyclic command-package scheduling in mixed Grok/generic configApply with in-batch provider and orders Grok before claude/generic', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const makeHost = (agent: 'grok' | 'generic' | 'claude', name: string, deps: HostProvider[] = []): HostProvider => {
      const pluginId = `team/${name}`;
      return {
        kind: 'host', key: providerKey(agent, 'user', pluginId), pluginId, physicalScope: 'user', target: agent,
        bindings: [], renderUnits: [], physicalIdentities: [], declaredConsumers: [],
        edges: deps.map((dep) => ({ kind: 'bound', dependencyPluginId: dep.pluginId, provider: dep.key })),
      };
    };
    const makeTarget = (node: HostProvider): RecoveryTarget => ({
      pluginId: node.pluginId, agent: node.target, scope: node.physicalScope,
      delivery: node.target === 'generic'
        ? { kind: 'agent-skills', provider: 'aw', agentId: 'generic' }
        : { kind: 'native', platform: node.target },
      execution: 'not-run', observation: 'verified', blockers: [], requiredBy: [],
    });
    const makeChild = (targets: RecoveryTarget[], command: 'sync' | 'cleanup' = 'sync'): RecoveryPlan => ({
      command,
      options: { cwd: layout.fixtureCwd, env, scope: 'user' },
      context: { awHome: env.AW_HOME!, executionCwd: layout.fixtureCwd, callerCwd: layout.fixtureCwd, env, targetHomes: {}, generationRoot: env.AW_HOME!, dispose: async () => {} },
      runtime: {},
      nativeGroups: [],
      portableGroups: [],
      portableProtectionGroups: [],
      portableResidues: [],
      sourceRefreshes: [],
      sourceRefreshFailures: [],
      changes: [],
      warnings: [],
      plannedImpact: { declaration: false, outputs: true },
      blockExecution: false,
      receipt: {
        ok: true, command, scope: 'user',
        requestedRoots: [...new Set(targets.map((t) => t.pluginId))],
        requestedTargets: targets, targetResults: targets, remainingTargets: [],
        blockers: [], errors: [], warnings: [], recoveryActions: [], outputsMayHaveChanged: false,
        selection: { agents: [...new Set(targets.map((t) => t.agent))], preferences: 'valid' },
      },
    } as unknown as RecoveryPlan);
    const makePackageResult = (packageId: string, pluginId: string): CommandProducerResult => ({
      packageId, producer: { sourceId: 'team', pluginName: pluginId.split('/')[1]! }, selector: pluginId,
      state: 'completed', action: 'updated', availability: 'available', subcommands: [], hasFallback: false,
      errors: [], recoveryActions: [],
    });

    await withAwHomeMutationLock({ env, tracksWrites: true, action: async (token) => {
      // 1. Mixed configApply where grok batch contains both provider (base) and consumer (app).
      const grokBase = makeHost('grok', 'base');
      const grokApp = makeHost('grok', 'app', [grokBase]);
      const genericBase = makeHost('generic', 'base');
      const genericApp = makeHost('generic', 'app', [genericBase]);
      const grokTargets = [makeTarget(grokBase), makeTarget(grokApp)];
      const genericTargets = [makeTarget(genericBase), makeTarget(genericApp)];
      const children = [makeChild(genericTargets), makeChild(grokTargets)];
      const rawGraph = projectRecoveryActionGraph(
        graph(grokBase, grokApp, genericBase, genericApp),
        [...genericTargets, ...grokTargets],
        {
          command: 'sync', configApply: true,
          commandPackages: [{
            pluginId: 'team/app', packageId: 'pkg-app', selector: 'team/app',
            scope: 'user', platforms: ['generic', 'grok'], action: 'sync',
          }],
        },
      );
      const sealed = sealExecutionGraph(rawGraph, children, token);
      const events: string[] = [];
      let publications = 0;
      const outcome = await executeJointInstall({
        children, actionGraph: sealed, providerChecks: [], surplusCleanups: [],
        observeProviders: async () => ({} as never), token,
        runtime: {
          awHomeMutationToken: token,
          scheduledCommandPackages: {
            targets: [{ pluginId: 'team/app', scope: 'user', packageId: 'pkg-app', platforms: ['generic', 'grok'], dependencies: [] }],
            evidence: [],
            blocked: () => [],
            execute: async (_id, _scope, _tok, packageId) => {
              publications += 1;
              events.push(`pkg:${packageId}`);
              return [makePackageResult(packageId!, 'team/app')];
            },
          },
        },
        transitionDispatch: async (child, targets, runtime) => {
          const receipt: RecoveryReceipt = structuredClone({ ...child.receipt, targetResults: targets });
          for (const item of receipt.targetResults) {
            if (runtime.nativeTargetExecution?.produces?.({ pluginId: item.pluginId, platform: item.agent as 'grok', scope: item.scope })) {
              await runtime.nativeTargetExecution.beforeApply({ pluginId: item.pluginId, platform: item.agent as 'grok', scope: item.scope });
            }
            events.push(`${item.agent}:${item.pluginId}`);
            item.execution = 'applied';
            item.observation = 'verified';
            item.content = 'satisfied';
          }
          return receipt;
        },
      });
      expect(outcome.blockers).toEqual([]);
      expect(publications).toBe(1);
      expect(outcome.receipts).toHaveLength(3);
      expect(events.indexOf('generic:team/base')).toBeLessThan(events.indexOf('pkg:pkg-app'));
      expect(events.indexOf('grok:team/base')).toBeLessThan(events.indexOf('pkg:pkg-app'));
      expect(events.indexOf('pkg:pkg-app')).toBeLessThan(events.indexOf('grok:team/app'));
      expect(events.indexOf('pkg:pkg-app')).toBeLessThan(events.indexOf('generic:team/app'));

      // 2. Standalone mixed grok + claude orders grok ahead of claude without cycles.
      const gOnly = makeHost('grok', 'solo');
      const cOnly = makeHost('claude', 'solo');
      const gTarget = makeTarget(gOnly);
      const cTarget = makeTarget(cOnly);
      const mixedChildren = [makeChild([cTarget]), makeChild([gTarget])];
      const mixedGraph = sealExecutionGraph(
        projectRecoveryActionGraph(graph(gOnly, cOnly), [cTarget, gTarget], { command: 'sync' }),
        mixedChildren,
        token,
      );
      const order: string[] = [];
      const mixed = await executeJointInstall({
        children: mixedChildren, actionGraph: mixedGraph, providerChecks: [], surplusCleanups: [],
        observeProviders: async () => ({} as never), token,
        runtime: { awHomeMutationToken: token },
        transitionDispatch: async (child, targets) => {
          const receipt: RecoveryReceipt = structuredClone({ ...child.receipt, targetResults: targets });
          for (const item of receipt.targetResults) {
            order.push(item.agent);
            item.execution = 'applied';
            item.observation = 'verified';
          }
          return receipt;
        },
      });
      expect(mixed.blockers).toEqual([]);
      expect(order).toEqual(['grok', 'claude']);

      // 3. Reverse replacement (claude replaces grok): respects claude -> grok without cycle.
      const gRetire = makeTarget(makeHost('grok', 'swap'));
      const cInstall = makeTarget(makeHost('claude', 'swap'));
      const swapChildren = [makeChild([cInstall], 'sync'), makeChild([gRetire], 'cleanup')];
      const swapGraph = sealExecutionGraph(
        projectRecoveryActionGraph(graph(makeHost('claude', 'swap')), [cInstall, gRetire], {
          command: 'sync', removalTargets: [gRetire],
        }),
        swapChildren,
        token,
      );
      const swapOrder: string[] = [];
      const swapped = await executeJointInstall({
        children: swapChildren, actionGraph: swapGraph, providerChecks: [], surplusCleanups: [],
        observeProviders: async () => ({} as never), token,
        runtime: { awHomeMutationToken: token },
        transitionDispatch: async (child, targets) => {
          const receipt: RecoveryReceipt = structuredClone({ ...child.receipt, targetResults: targets });
          for (const item of receipt.targetResults) {
            swapOrder.push(`${child.command}:${item.agent}`);
            item.execution = 'applied';
            item.observation = 'verified';
          }
          return receipt;
        },
      });
      expect(swapped.blockers).toEqual([]);
      expect(swapOrder).toEqual(['sync:claude', 'cleanup:grok']);
    } });
  });

  // Test Value Gate: registering generic scheduled command packages must merge into (not overwrite) native command-package
  // nodes so native prerequisite provider edges are preserved.
  it('merges native operationPlan and generic commandPackages platforms without dropping native dependency edges', () => {
    const makeHost = (agent: 'opencode' | 'generic', name: string, dependencies: HostProvider[] = []): HostProvider => {
      const pluginId = `team/${name}`;
      return {
        kind: 'host', key: providerKey(agent, 'user', pluginId), pluginId, physicalScope: 'user', target: agent,
        bindings: [], renderUnits: [], physicalIdentities: [], declaredConsumers: [],
        edges: dependencies.map((dep) => ({ kind: 'bound', dependencyPluginId: dep.pluginId, provider: dep.key })),
      };
    };
    const makeTarget = (node: HostProvider): RecoveryTarget => ({
      pluginId: node.pluginId, agent: node.target, scope: 'user',
      delivery: node.target === 'generic' ? { kind: 'agent-skills', provider: 'aw', agentId: 'generic' } : { kind: 'native', platform: node.target },
      execution: 'not-run', observation: 'verified', blockers: [], requiredBy: [],
    });
    const ocBase = makeHost('opencode', 'dep-base');
    const ocCmd = makeHost('opencode', 'upstream-cmd', [ocBase]);
    const gBase = makeHost('generic', 'dep-base');
    const gCmd = makeHost('generic', 'upstream-cmd', [gBase]);
    const producer = { sourceId: 'team', sourceIdentity: `sha256:${'1'.repeat(64)}`, pluginName: 'upstream-cmd' };
    const actions = projectRecoveryActionGraph(
      graph(ocBase, ocCmd, gBase, gCmd),
      [makeTarget(ocBase), makeTarget(ocCmd), makeTarget(gBase), makeTarget(gCmd)],
      {
        command: 'sync',
        operationPlans: [{
          schemaVersion: 1, planFingerprint: `sha256:${'2'.repeat(64)}`,
          evidence: {
            catalogDigests: [], intentDigests: [], configDigests: [],
            targetOwnerFingerprints: [{ pluginId: 'team/upstream-cmd', platform: 'opencode', scope: 'user', fingerprint: `sha256:${'3'.repeat(64)}` }],
          },
          actions: [{
            kind: 'syncManagedCommandPackage', pluginId: 'team/upstream-cmd', scope: 'user', producer,
            record: {
              schemaVersion: 3, pluginKind: 'host', producer, pluginVersion: '1.0.0',
              sourceContentDigest: `sha256:${'4'.repeat(64)}`, runtimeConfigScope: 'platform',
              runtimeConfigPlatforms: ['opencode', 'generic'], runtimeConfigKeys: ['mode'],
              routes: { subcommands: [] },
            },
            expectedPackage: null,
            routeReview: { routeChanges: [], affectedPermissions: [], permissionReadFailures: [], otherProjects: 'unobserved', existingApprovalsMayMatch: false },
            runtimeConfigChanges: [], contentDigest: `sha256:${'5'.repeat(64)}`,
          }],
          changes: [],
        }],
        commandPackages: [{
          pluginId: 'team/upstream-cmd', selector: 'team/upstream-cmd',
          packageId: 'team-upstream-cmd-pkg',
          scope: 'user', platforms: ['generic'], dependencies: ['team/dep-base'], action: 'sync',
        }],
      },
    ).nodes;
    const pkgNodes = actions.filter((node) => node.kind === 'command-package');
    expect(pkgNodes).toHaveLength(2); // different packageId above — verify exact same packageId merges cleanly!
    const exactId = actions.find((node) => node.kind === 'command-package' && node.packageId !== 'team-upstream-cmd-pkg')!.packageId!;
    const mergedActions = projectRecoveryActionGraph(
      graph(ocBase, ocCmd, gBase, gCmd),
      [makeTarget(ocBase), makeTarget(ocCmd), makeTarget(gBase), makeTarget(gCmd)],
      {
        command: 'sync',
        operationPlans: [{
          schemaVersion: 1, planFingerprint: `sha256:${'2'.repeat(64)}`,
          evidence: {
            catalogDigests: [], intentDigests: [], configDigests: [],
            targetOwnerFingerprints: [{ pluginId: 'team/upstream-cmd', platform: 'opencode', scope: 'user', fingerprint: `sha256:${'3'.repeat(64)}` }],
          },
          actions: [{
            kind: 'syncManagedCommandPackage', pluginId: 'team/upstream-cmd', scope: 'user', producer,
            record: {
              schemaVersion: 3, pluginKind: 'host', producer, pluginVersion: '1.0.0',
              sourceContentDigest: `sha256:${'4'.repeat(64)}`, runtimeConfigScope: 'platform',
              runtimeConfigPlatforms: ['opencode', 'generic'], runtimeConfigKeys: ['mode'],
              routes: { subcommands: [] },
            },
            expectedPackage: null,
            routeReview: { routeChanges: [], affectedPermissions: [], permissionReadFailures: [], otherProjects: 'unobserved', existingApprovalsMayMatch: false },
            runtimeConfigChanges: [], contentDigest: `sha256:${'5'.repeat(64)}`,
          }],
          changes: [],
        }],
        commandPackages: [{
          pluginId: 'team/upstream-cmd', selector: 'team/upstream-cmd',
          packageId: exactId,
          scope: 'user', platforms: ['generic'], dependencies: ['team/dep-base'], action: 'sync',
        }],
      },
    ).nodes;
    const mergedPkg = mergedActions.find((node) => node.kind === 'command-package' && node.packageId === exactId);
    expect(mergedPkg).toBeDefined();
    expect(mergedPkg!.dependsOn).toEqual(expect.arrayContaining([
      `provider:${ocBase.key}`,
      `provider:${gBase.key}`,
    ]));
    expect(mergedActions.find((node) => node.id === `provider:${ocCmd.key}`)?.dependsOn).toContain(mergedPkg!.id);
    expect(mergedActions.find((node) => node.id === `provider:${gCmd.key}`)?.dependsOn).toContain(mergedPkg!.id);
  });
});
