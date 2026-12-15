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

  // Test Value Gate: dual-Native joint install and configApply of a dependency-bearing command plugin
  // must not create cyclic group dependencies across native platforms, must publish once, and must keep
  // healthy platforms independent on partial dependency failure.
  it('avoids cyclic scheduling across dual-Native targets for dependency-bearing command plugins', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const makeHost = (agent: 'codex' | 'opencode', name: string, dependencies: HostProvider[] = []): HostProvider => {
      const pluginId = `team/${name}`;
      return {
        kind: 'host', key: providerKey(agent, 'user', pluginId), pluginId, physicalScope: 'user', target: agent,
        bindings: [], renderUnits: [], physicalIdentities: [], declaredConsumers: [],
        edges: dependencies.map((dep) => ({ kind: 'bound', dependencyPluginId: dep.pluginId, provider: dep.key })),
      };
    };
    const makeTarget = (node: HostProvider): RecoveryTarget => ({
      pluginId: node.pluginId, agent: node.target, scope: 'user',
      delivery: { kind: 'native', platform: node.target },
      execution: 'not-run', observation: 'verified', blockers: [], requiredBy: [],
    });
    const makeChild = (targets: RecoveryTarget[]): RecoveryPlan => ({
      command: 'sync',
      options: { scope: 'user', cwd: layout.fixtureCwd, env },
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
        ok: true, command: 'sync', scope: 'user',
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
      // 1. Ordinary dual-Native install (no scheduledCommandPackages, command-package node from operationPlans)
      const codexDep = makeHost('codex', 'dep');
      const codexApp = makeHost('codex', 'app', [codexDep]);
      const ocDep = makeHost('opencode', 'dep');
      const ocApp = makeHost('opencode', 'app', [ocDep]);
      const producer = { sourceId: 'team', sourceIdentity: `sha256:${'1'.repeat(64)}`, pluginName: 'app' };
      const codexTargets = [makeTarget(codexDep), makeTarget(codexApp)];
      const ocTargets = [makeTarget(ocDep), makeTarget(ocApp)];
      const installChildren = [makeChild(codexTargets), makeChild(ocTargets)];
      const installGraph = sealExecutionGraph(projectRecoveryActionGraph(
        graph(codexDep, codexApp, ocDep, ocApp),
        [...codexTargets, ...ocTargets],
        {
          command: 'sync',
          operationPlans: (['codex', 'opencode'] as const).map((platform) => ({
            schemaVersion: 1, planFingerprint: `sha256:${platform === 'codex' ? '2' : '3'}`.padEnd(71, '0'),
            evidence: {
              catalogDigests: [], intentDigests: [], configDigests: [],
              targetOwnerFingerprints: [{ pluginId: 'team/app', platform, scope: 'user', fingerprint: `sha256:${'4'.repeat(64)}` }],
            },
            actions: [{
              kind: 'syncManagedCommandPackage' as const, pluginId: 'team/app', scope: 'user' as const, producer,
              record: {
                schemaVersion: 3 as const, pluginKind: 'host' as const, producer, pluginVersion: '1.0.0',
                sourceContentDigest: `sha256:${'5'.repeat(64)}`, runtimeConfigScope: 'platform' as const,
                runtimeConfigPlatforms: ['codex', 'opencode'] as const, runtimeConfigKeys: ['mode'],
                routes: { subcommands: [] },
              },
              expectedPackage: null,
              routeReview: { routeChanges: [], affectedPermissions: [], permissionReadFailures: [], otherProjects: 'unobserved' as const, existingApprovalsMayMatch: false },
              runtimeConfigChanges: [], contentDigest: `sha256:${'6'.repeat(64)}`,
            }],
            changes: [],
          })),
        },
      ), installChildren, token);
      const installEvents: string[] = [];
      const installOutcome = await executeJointInstall({
        children: installChildren, actionGraph: installGraph, providerChecks: [], surplusCleanups: [],
        observeProviders: async () => ({} as never), token,
        runtime: { awHomeMutationToken: token },
        transitionDispatch: async (child, targets) => {
          const receipt: RecoveryReceipt = structuredClone({ ...child.receipt, targetResults: targets });
          for (const item of receipt.targetResults) {
            installEvents.push(`${item.agent}:${item.pluginId}`);
            item.execution = 'applied';
            item.observation = 'verified';
            item.content = 'satisfied';
          }
          return receipt;
        },
      });
      expect(installOutcome.blockers).toEqual([]);
      expect(installEvents.sort()).toEqual([
        'codex:team/app', 'codex:team/dep', 'opencode:team/app', 'opencode:team/dep',
      ]);

      // 2. Dual-Native configApply with scheduledCommandPackages (both platforms are internal owners)
      const cfgCodexTargets = [makeTarget(codexDep), makeTarget(codexApp)];
      const cfgOcTargets = [makeTarget(ocDep), makeTarget(ocApp)];
      const cfgChildren = [makeChild(cfgCodexTargets), makeChild(cfgOcTargets)];
      const cfgGraph = sealExecutionGraph(projectRecoveryActionGraph(
        graph(codexDep, codexApp, ocDep, ocApp),
        [...cfgCodexTargets, ...cfgOcTargets],
        {
          command: 'sync', configApply: true,
          commandPackages: [{
            pluginId: 'team/app', packageId: 'pkg-app', selector: 'team/app',
            scope: 'user', platforms: ['codex', 'opencode'], action: 'sync',
          }],
        },
      ), cfgChildren, token);
      let publications = 0;
      const cfgOutcome = await executeJointInstall({
        children: cfgChildren, actionGraph: cfgGraph, providerChecks: [], surplusCleanups: [],
        observeProviders: async () => ({} as never), token,
        runtime: {
          awHomeMutationToken: token,
          scheduledCommandPackages: {
            targets: [{ pluginId: 'team/app', scope: 'user', packageId: 'pkg-app', platforms: ['codex', 'opencode'], dependencies: ['team/dep'] }],
            evidence: [],
            blocked: (_id, _scope, code, packageId) => [{
              packageId: packageId!, producer: { sourceId: 'team', pluginName: 'app' }, selector: 'team/app',
              state: 'failed', action: 'unchanged', availability: 'unavailable', subcommands: [], hasFallback: false,
              errors: [{ code, message: code }], recoveryActions: [],
            }],
            execute: async (_id, _scope, _tok, packageId) => {
              publications += 1;
              return [makePackageResult(packageId!, 'team/app')];
            },
          },
        },
        transitionDispatch: async (child, targets, runtime) => {
          const receipt: RecoveryReceipt = structuredClone({ ...child.receipt, targetResults: targets });
          for (const item of receipt.targetResults) {
            if (runtime.nativeTargetExecution?.produces?.({ pluginId: item.pluginId, platform: item.agent as 'codex', scope: item.scope })) {
              await runtime.nativeTargetExecution.beforeApply({ pluginId: item.pluginId, platform: item.agent as 'codex', scope: item.scope });
            }
            item.execution = 'applied';
            item.observation = 'verified';
            item.content = 'satisfied';
          }
          return receipt;
        },
      });
      expect(cfgOutcome.blockers).toEqual([]);
      expect(publications).toBe(1);
      expect(cfgOutcome.commands).toHaveLength(1);
      expect(cfgOutcome.commands[0]?.state).toBe('completed');

      // 3. Partial dependency failure on codex must not poison pkg-app for healthy opencode
      const partialCodexTargets = [makeTarget(codexDep), makeTarget(codexApp)];
      const partialOcTargets = [makeTarget(ocDep), makeTarget(ocApp)];
      const partialChildren = [makeChild(partialCodexTargets), makeChild(partialOcTargets)];
      const partialGraph = sealExecutionGraph(projectRecoveryActionGraph(
        graph(codexDep, codexApp, ocDep, ocApp),
        [...partialCodexTargets, ...partialOcTargets],
        {
          command: 'sync', configApply: true,
          commandPackages: [{
            pluginId: 'team/app', packageId: 'pkg-app', selector: 'team/app',
            scope: 'user', platforms: ['codex', 'opencode'], action: 'sync',
          }],
        },
      ), partialChildren, token);
      let partialPublications = 0;
      const partialOutcome = await executeJointInstall({
        children: partialChildren, actionGraph: partialGraph, providerChecks: [], surplusCleanups: [],
        observeProviders: async () => ({} as never), token,
        runtime: {
          awHomeMutationToken: token,
          scheduledCommandPackages: {
            targets: [{ pluginId: 'team/app', scope: 'user', packageId: 'pkg-app', platforms: ['codex', 'opencode'], dependencies: ['team/dep'] }],
            evidence: [],
            blocked: (_id, _scope, code, packageId) => [{
              packageId: packageId!, producer: { sourceId: 'team', pluginName: 'app' }, selector: 'team/app',
              state: 'failed', action: 'unchanged', availability: 'unavailable', subcommands: [], hasFallback: false,
              errors: [{ code, message: code }], recoveryActions: [],
            }],
            execute: async (_id, _scope, _tok, packageId) => {
              partialPublications += 1;
              return [makePackageResult(packageId!, 'team/app')];
            },
          },
        },
        transitionDispatch: async (child, targets, runtime) => {
          const receipt: RecoveryReceipt = structuredClone({ ...child.receipt, targetResults: targets });
          for (const item of receipt.targetResults) {
            if (item.agent === 'codex' && item.pluginId === 'team/dep') {
              item.execution = 'failed';
              item.blockers.push({ code: 'nativeInstallFailed', message: 'codex dep failed' });
              continue;
            }
            if (item.agent === 'codex' && item.pluginId === 'team/app') {
              runtime.nativeTargetExecution?.blocked?.({ pluginId: item.pluginId, platform: 'codex', scope: item.scope }, 'dependencyInstallFailed');
              item.execution = 'not-run';
              item.blockers.push({ code: 'dependencyInstallFailed', message: 'codex dep failed' });
              continue;
            }
            if (runtime.nativeTargetExecution?.produces?.({ pluginId: item.pluginId, platform: item.agent as 'opencode', scope: item.scope })) {
              const res = await runtime.nativeTargetExecution.beforeApply({ pluginId: item.pluginId, platform: item.agent as 'opencode', scope: item.scope });
              expect(res.every((entry) => entry.state === 'completed')).toBe(true);
            }
            item.execution = 'applied';
            item.observation = 'verified';
            item.content = 'satisfied';
          }
          return receipt;
        },
      });
      expect(partialOutcome.blockers).toEqual([]);
      expect(partialPublications).toBe(1);
      expect(partialOutcome.commands).toHaveLength(1);
      expect(partialOutcome.commands[0]?.state).toBe('completed');
      const partialTargets = partialOutcome.receipts.flatMap((r) => r.targetResults);
      expect(partialTargets.find((t) => t.agent === 'opencode' && t.pluginId === 'team/app')?.execution).toBe('applied');
      expect(partialTargets.find((t) => t.agent === 'codex' && t.pluginId === 'team/app')?.execution).toBe('not-run');

      // 4. When all shared owners fail, external consumers and downstream packages must see
      // the failed package before executing (never deferred until after the DAG completes).
      const genDep = makeHost('generic', 'dep');
      const genApp = makeHost('generic', 'app', [genDep]);
      const genDown = makeHost('generic', 'down', [genApp]);
      const failCodexTargets = [makeTarget(codexDep), makeTarget(codexApp)];
      const failOcTargets = [makeTarget(ocDep), makeTarget(ocApp)];
      const failGenericTargets = [makeTarget(genApp), makeTarget(genDown)];
      const failChildren = [makeChild(failCodexTargets), makeChild(failOcTargets), makeChild(failGenericTargets)];
      const failGraph = sealExecutionGraph(projectRecoveryActionGraph(
        graph(codexDep, codexApp, ocDep, ocApp, genDep, genApp, genDown),
        [...failCodexTargets, ...failOcTargets, ...failGenericTargets],
        {
          command: 'sync', configApply: true,
          commandPackages: [
            {
              pluginId: 'team/app', packageId: 'pkg-app', selector: 'team/app',
              scope: 'user', platforms: ['codex', 'opencode', 'generic'], action: 'sync',
            },
            {
              pluginId: 'team/down', packageId: 'pkg-down', selector: 'team/down',
              scope: 'user', platforms: ['generic'], dependencies: ['team/app'], action: 'sync',
            },
          ],
        },
      ), failChildren, token);
      const allFailExecuted: string[] = [];
      const genAppBlockersAtDispatch: string[] = [];
      const allFailOutcome = await executeJointInstall({
        children: failChildren, actionGraph: failGraph, providerChecks: [], surplusCleanups: [],
        observeProviders: async () => ({} as never), token,
        runtime: {
          awHomeMutationToken: token,
          scheduledCommandPackages: {
            targets: [
              { pluginId: 'team/app', scope: 'user', packageId: 'pkg-app', platforms: ['codex', 'opencode', 'generic'], dependencies: ['team/dep'] },
              { pluginId: 'team/down', scope: 'user', packageId: 'pkg-down', platforms: ['generic'], dependencies: ['team/app'] },
            ],
            evidence: [],
            blocked: (pluginId, _scope, code, packageId) => [{
              packageId: packageId!, producer: { sourceId: 'team', pluginName: pluginId.split('/')[1]! }, selector: pluginId,
              state: 'failed', action: 'unchanged', availability: 'unavailable', subcommands: [], hasFallback: false,
              errors: [{ code, message: code }], recoveryActions: [],
            }],
            execute: async (pluginId, _scope, _tok, packageId) => {
              allFailExecuted.push(packageId!);
              return [makePackageResult(packageId!, pluginId)];
            },
          },
        },
        transitionDispatch: async (child, targets, runtime) => {
          const receipt: RecoveryReceipt = structuredClone({ ...child.receipt, targetResults: targets });
          for (const item of receipt.targetResults) {
            if (item.agent === 'generic' && item.pluginId === 'team/app') {
              genAppBlockersAtDispatch.push(...item.blockers.map((b) => b.code));
            }
            if (item.agent !== 'generic' && item.pluginId === 'team/dep') {
              item.execution = 'failed';
              item.blockers.push({ code: 'nativeInstallFailed', message: 'dep failed' });
              continue;
            }
            if (item.agent !== 'generic' && item.pluginId === 'team/app') {
              runtime.nativeTargetExecution?.blocked?.({ pluginId: item.pluginId, platform: item.agent as 'codex', scope: item.scope }, 'dependencyInstallFailed');
              item.execution = 'not-run';
              item.blockers.push({ code: 'dependencyInstallFailed', message: 'dep failed' });
              continue;
            }
            item.execution = item.blockers.length ? 'not-run' : 'applied';
          }
          return receipt;
        },
      });
      expect(allFailExecuted).toEqual([]);
      expect(genAppBlockersAtDispatch).toContain('commandPackageProviderNotSatisfied');
      expect(allFailOutcome.commands.find((c) => c.packageId === 'pkg-app')?.state).toBe('failed');
      expect(allFailOutcome.commands.find((c) => c.packageId === 'pkg-down')?.state).toBe('failed');

      // 5. Nested command package owned by a subset of downstream shared owners must still
      // order before the other owners and block downstream execution on failure.
      const codexMid = makeHost('codex', 'mid', [codexDep]);
      const ocMid = makeHost('opencode', 'mid', [ocDep]);
      const codexNestedApp = makeHost('codex', 'nested', [codexMid]);
      const ocNestedApp = makeHost('opencode', 'nested', [ocMid]);
      const nestedCodexTargets = [makeTarget(codexDep), makeTarget(codexMid), makeTarget(codexNestedApp)];
      const nestedOcTargets = [makeTarget(ocDep), makeTarget(ocMid), makeTarget(ocNestedApp)];
      const nestedChildren = [makeChild(nestedCodexTargets), makeChild(nestedOcTargets)];
      const nestedGraph = sealExecutionGraph(projectRecoveryActionGraph(
        graph(codexDep, codexMid, codexNestedApp, ocDep, ocMid, ocNestedApp),
        [...nestedCodexTargets, ...nestedOcTargets],
        {
          command: 'sync', configApply: true,
          commandPackages: [
            {
              pluginId: 'team/mid', packageId: 'pkg-mid', selector: 'team/mid',
              scope: 'user', platforms: ['codex'], dependencies: ['team/dep'], action: 'sync',
            },
            {
              pluginId: 'team/nested', packageId: 'pkg-nested', selector: 'team/nested',
              scope: 'user', platforms: ['codex', 'opencode'], dependencies: ['team/mid'], action: 'sync',
            },
          ],
        },
      ), nestedChildren, token);
      const nestedOrder: string[] = [];
      const nestedOutcome = await executeJointInstall({
        children: nestedChildren, actionGraph: nestedGraph, providerChecks: [], surplusCleanups: [],
        observeProviders: async () => ({} as never), token,
        runtime: {
          awHomeMutationToken: token,
          scheduledCommandPackages: {
            targets: [
              { pluginId: 'team/mid', scope: 'user', packageId: 'pkg-mid', platforms: ['codex'], dependencies: ['team/dep'] },
              { pluginId: 'team/nested', scope: 'user', packageId: 'pkg-nested', platforms: ['codex', 'opencode'], dependencies: ['team/mid'] },
            ],
            evidence: [],
            blocked: (pluginId, _scope, code, packageId) => [{
              packageId: packageId!, producer: { sourceId: 'team', pluginName: pluginId.split('/')[1]! }, selector: pluginId,
              state: 'failed', action: 'unchanged', availability: 'unavailable', subcommands: [], hasFallback: false,
              errors: [{ code, message: code }], recoveryActions: [],
            }],
            execute: async (pluginId, _scope, _tok, packageId) => {
              nestedOrder.push(packageId!);
              if (packageId === 'pkg-mid') {
                return [{
                  packageId, producer: { sourceId: 'team', pluginName: 'mid' }, selector: 'team/mid',
                  state: 'failed', action: 'unchanged', availability: 'unavailable', subcommands: [], hasFallback: false,
                  errors: [{ code: 'commandPackageApplyFailed', message: 'mid failed' }], recoveryActions: [],
                }];
              }
              return [makePackageResult(packageId!, pluginId)];
            },
          },
        },
        transitionDispatch: async (child, targets, runtime) => {
          const receipt: RecoveryReceipt = structuredClone({ ...child.receipt, targetResults: targets });
          for (const item of receipt.targetResults) {
            if (runtime.nativeTargetExecution?.produces?.({ pluginId: item.pluginId, platform: item.agent as 'codex', scope: item.scope })) {
              const res = await runtime.nativeTargetExecution.beforeApply({ pluginId: item.pluginId, platform: item.agent as 'codex', scope: item.scope });
              if (res.some((entry) => entry.state !== 'completed')) {
                item.execution = 'not-run';
                item.blockers.push({ code: 'commandPackageProviderNotSatisfied', message: 'package failed' });
                continue;
              }
            }
            item.execution = 'applied';
            item.observation = 'verified';
            item.content = 'satisfied';
          }
          return receipt;
        },
      });
      expect(nestedOrder).toEqual(['pkg-mid']);
      expect(nestedOutcome.commands.find((c) => c.packageId === 'pkg-mid')?.state).toBe('failed');
      expect(nestedOutcome.commands.find((c) => c.packageId === 'pkg-nested')?.state).toBe('failed');
    } });
  });
});
