import { describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import path from 'node:path';
import { deriveJointDemand, deriveSharedReferenceView, projectJointDemand, type JointDemandSnapshot } from '../../src/recovery/joint-demand.js';
import { aggregateConvergence, readRecoveryStatus, type RecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { createEmptyPreferences, parsePreferences, type AgentId } from '../../src/intent/deployment-preferences.js';
import { demandNativeProjection, resolveDelivery, type DemandSnapshot } from '../../src/recovery/demand.js';
import type { DeploymentObservation } from '../../src/platforms/contracts.js';
import type { PluginMeta, Scope } from '../../src/types.js';
import { deriveCandidateBindings, freezeBoundProviderGraph, providerKey, type ProviderBindingEvidence } from '../../src/lifecycle/bound-graph.js';
import { platformPlacementPolicy } from '../../src/lifecycle/platform-policy.js';

function snapshot(user: string[], project: string[], targets: AgentId[] = ['opencode']): JointDemandSnapshot {
  const plugins = [plugin('a', ['d']), plugin('b', ['d']), plugin('d')];
  const demand = (scope: Scope, roots: string[]): DemandSnapshot => ({ scope,
    intent: { state: 'absent' }, preferences: { state: 'absent' }, plugins, errors: [],
    roots: roots.map((name) => ({ pluginId: `local/${name}`, sourceId: 'local', sourceState: 'ready', blockers: [],
      plugin: plugins.find((entry) => entry.manifest.name === name)! })) });
  return { context: { context: 'project', cwd: '/project', projectRoot: '/project', scopes: ['user', 'project'] },
    user: demand('user', user), project: demand('project', project), preferences: { ...createEmptyPreferences(), targets } };
}
function plugin(name: string, dependencies: string[] = []): PluginMeta {
  return { pluginId: `local/${name}`, sourceId: 'local', sourceIdentity: 'path:local', catalogLogicalIdentity: 'catalog:local',
    manifest: { schemaVersion: 4, name, version: '1.0.0', description: name, dependencies, skills: './skills', platforms: ['opencode'] },
  } as PluginMeta;
}
describe('joint requirements', () => {
  it.each(['unknown', 'blocked'] as const)('keeps a selected dependency incomplete when its own dependency is %s', async (state) => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const input = snapshot(['a'], []);
    input.context = { context: 'user', cwd: layout.fixtureCwd, scopes: ['user'] };
    input.project = undefined;
    input.user.plugins.find((entry) => entry.manifest.name === 'd')!.manifest.dependencies = ['e'];
    input.user.plugins.push(plugin('e'));
    input.user.preferences = { state: 'valid', value: input.preferences!, digest: 'test', rawDigest: 'test', rawBytes: Buffer.from('{}') };
    const result = await readRecoveryStatus({ cwd: layout.fixtureCwd, env, plugins: ['local/d'], targets: ['opencode'],
      nativeObservations: ['a', 'd', 'e'].map((name) => ({ pluginId: `local/${name}`, platform: 'opencode',
        content: name === 'e' && state === 'unknown' ? 'unknown' : 'satisfied',
        blockers: name === 'e' && state === 'blocked' ? [{ code: 'nativeActivationUnconfirmed', message: 'Activation unknown.' }] : [] })) }, input);
    expect(result.inventory?.map((entry) => entry.pluginId)).toEqual(['local/d']);
    expect(result.inventory![0]!.targetResults[0]!.content).toBe('satisfied');
    expect(result.coverage.requestComplete).toBe(false);
    expect(result.counts.ready).toBe(1);
  });

  it('does not let an unrelated Generic root failure change a Native-only query', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const input = snapshot(['d'], []);
    input.context = { context: 'user', cwd: layout.fixtureCwd, scopes: ['user'] };
    input.project = undefined;
    input.user.preferences = { state: 'valid', value: input.preferences!, digest: 'test', rawDigest: 'test', rawBytes: Buffer.from('{}') };
    await fs.outputFile(path.join(env.HOME!, '.agents', 'skills'), 'unrelated invalid Generic root');
    const result = await readRecoveryStatus({ cwd: layout.fixtureCwd, env, plugins: ['local/d'], targets: ['opencode'],
      nativeObservations: [{ pluginId: 'local/d', platform: 'opencode', content: 'satisfied', blockers: [] }] }, input);
    expect(result.coverage.requestComplete).toBe(true);
    expect(result.inventory![0]!.targetResults[0]!.content).toBe('satisfied');
  });

  it('projects a selected dependency while retaining unobserved global demand as unknown', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const input = snapshot(['a', 'b'], []);
    input.context = { context: 'user', cwd: layout.fixtureCwd, scopes: ['user'] };
    input.project = undefined;
    input.user.preferences = { state: 'valid', value: input.preferences!, digest: 'test', rawDigest: 'test', rawBytes: Buffer.from('{}') };
    const observations = ['a', 'b', 'd'].map((name) => ({ pluginId: `local/${name}`, platform: 'opencode' as const,
      content: 'satisfied' as const, blockers: [] }));
    const selected = await readRecoveryStatus({ cwd: layout.fixtureCwd, env, plugins: ['local/d'], nativeObservations: observations }, input);
    expect(selected.inventory).toHaveLength(1);
    expect(selected.inventory![0]!.targetResults).toEqual([expect.objectContaining({ pluginId: 'local/d',
      relation: 'dependency', requiredBy: ['local/a', 'local/b'], providerScope: 'user', content: 'satisfied' })]);
    expect(selected.allSatisfied).toBeNull();
    expect(selected.inSync).toBeNull();
    expect(selected.coverage).toMatchObject({ requestComplete: true, native: false });
    const full = await readRecoveryStatus({ cwd: layout.fixtureCwd, env, nativeObservations: observations }, input);
    expect(full.allSatisfied).toBe(true);
    expect(full.observedTargets?.find((target) => target.pluginId === 'local/d')?.content)
      .toBe(selected.inventory![0]!.targetResults[0]!.content);
  });

  // Test Value Gate: both root paths must survive while a shared dependency has one provider.
  it('expands both closures and assigns the shared dependency to user', () => {
    const input = snapshot(['a'], ['b'], ['generic']);
    for (const plugin of input.user.plugins) plugin.manifest.platforms = ['generic'];
    const plan = deriveJointDemand(input);
    expect(plan.errors).toEqual([]);
    expect(plan.placements.map((item) => [item.pluginId, item.scope])).toEqual([
      ['local/d', 'user'], ['local/a', 'user'], ['local/b', 'project'],
    ]);
    expect(plan.placements[0]!.contributions).toEqual([
      { root: 'local/a', scope: 'user', path: ['local/a', 'local/d'] },
      { root: 'local/b', scope: 'project', path: ['local/b', 'local/d'] },
    ]);
  });
  it('rejects an excluded dependency even when user requests that provider directly', () => {
    const input = snapshot(['d'], ['b']);
    input.preferences!.exclusions = [{ plugin: 'local/d', target: 'opencode' }];
    const plan = deriveJointDemand(input);
    expect(plan.roots.map((entry) => entry.state)).toEqual(['excluded', 'blocked']);
    expect(plan.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'dependencyExcluded', message: expect.stringContaining('local/b → local/d') })]));
    expect(plan.placements).toEqual([]);
  });
  // Test Value Gate: explicit roots retain both scopes; separate native directories also require their own dependency closure.
  it.each(['grok', 'opencode', 'pi', 'codex', 'generic'] as const)('keeps an explicit %s root and its required dependency placements', (target) => {
    const input = snapshot(['a'], ['a'], [target]);
    for (const plugin of input.user.plugins) plugin.manifest.platforms = [target];
    const plan = deriveJointDemand(input);
    expect(plan.placements.map((item) => [item.pluginId, item.scope])).toEqual(
      target === 'codex' || target === 'generic'
        ? [['local/d', 'user'], ['local/a', 'user'], ['local/a', 'project']]
        : [['local/d', 'user'], ['local/d', 'project'], ['local/a', 'user'], ['local/a', 'project']],
    );
    expect(plan.placements.find((item) => item.pluginId === 'local/a' && item.scope === 'project')!.contributions)
      .toEqual([{ root: 'local/a', scope: 'project', path: ['local/a'] }]);
  });
  it('considers only same-source static Skill dependencies for inherited native placements', () => {
    const targets = ['antigravity', 'opencode', 'pi', 'grok'] as const;
    const input = snapshot(['a'], ['b'], [...targets]);
    for (const plugin of input.user.plugins) plugin.manifest.platforms = [...targets];
    const dependency = input.user.plugins.find((item) => item.pluginId === 'local/d')!;
    dependency.manifest.scripts = { node: { build: { runner: 'node', path: './build.mjs' } }, tests: { node: ['./test.mjs'] } };
    const candidates = () => {
      const result = deriveCandidateBindings(input);
      return result.inheritanceCandidates.map(({ project }) => {
        const { pluginId, target } = result.providers.get(project)!;
        return [pluginId, target];
      });
    };
    expect(candidates()).toEqual(targets.map((target) => ['local/d', target]));
    dependency.manifest.extensions = { permissions: [{ name: 'scope-permission' }] };
    expect(candidates()).toEqual([]);
    delete dependency.manifest.extensions;
    input.project!.plugins = structuredClone(input.user.plugins);
    for (const plugin of input.project!.plugins) plugin.sourceIdentity = 'path:other';
    expect(candidates()).toEqual([]);
  });
  // Test Value Gate: every concrete Agent remains a native requirement, including dynamic-only or intentionally empty plugins.
  it('routes all concrete Agents to native and preserves their provider protection', () => {
    const targets: AgentId[] = ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok'];
    const input = snapshot(['a'], [], [...targets, 'generic']);
    const root = input.user.roots![0]!;
    root.plugin!.manifest.platforms = [...targets, 'generic'];
    delete root.plugin!.manifest.skills;
    root.plugin!.manifest.artifacts = { configKeys: [] };
    input.user.preferences = { state: 'valid', value: input.preferences!, digest: 'sha256:test', rawDigest: 'sha256:test', rawBytes: Buffer.from('{}') };
    expect(targets.map((target) => resolveDelivery(root.plugin!.manifest, target, 'user')))
      .toEqual(targets.map((platform) => ({ kind: 'native', platform })));
    expect(resolveDelivery(root.plugin!.manifest, 'generic', 'user'))
      .toEqual({ kind: 'agent-skills', provider: 'aw', agentId: 'generic' });
    expect(demandNativeProjection(input.user).roots).toEqual([{ pluginId: 'local/a', platforms: targets }]);
  });
  it('retains a dependency contributed by an unexcluded project root', () => {
    const input = snapshot(['a'], ['b']);
    input.preferences!.exclusions = [{ plugin: 'local/a', target: 'opencode' }];
    expect(deriveJointDemand(input).placements.map((item) => [item.pluginId, item.scope])).toEqual([
      ['local/d', 'project'], ['local/b', 'project'],
    ]);
  });
  it('keeps descendants of an inherited Skill in User even when the descendant is a Project root', () => {
    const input = snapshot(['a'], ['b']);
    const leaf = plugin('e');
    input.user.plugins.push(leaf);
    input.user.plugins.find((entry) => entry.pluginId === 'local/d')!.manifest.dependencies = ['e'];
    input.project!.roots!.push({ pluginId: 'local/e', sourceId: 'local', sourceState: 'ready', blockers: [], plugin: leaf });
    const graph = freezeBoundProviderGraph(deriveCandidateBindings(input),
      new Map([[providerKey('opencode', 'user', 'local/d'), { presence: 'present' }]]), 'review');
    const plan = projectJointDemand(graph);
    expect(plan.placements.find((item) => item.pluginId === 'local/e' && item.scope === 'project')?.contributions)
      .toEqual([{ root: 'local/e', scope: 'project', path: ['local/e'] }]);
    expect(plan.placements.find((item) => item.pluginId === 'local/e' && item.scope === 'user')?.contributions)
      .toContainEqual({ root: 'local/b', scope: 'project', path: ['local/b', 'local/d', 'local/e'] });
  });
  it('places a safely absent Skill in User only when it is directly declared there', () => {
    const user = providerKey('opencode', 'user', 'local/d');
    const project = providerKey('opencode', 'project', 'local/d');
    const projectProvider = (userRoot: string) => {
      const graph = freezeBoundProviderGraph(deriveCandidateBindings(snapshot([userRoot], ['b'])),
        new Map([[user, { presence: 'safe-absent' }]]), 'review');
      return graph.providers.get(providerKey('opencode', 'project', 'local/b'))?.edges[0];
    };
    expect(projectProvider('d')).toMatchObject({ kind: 'bound', provider: user });
    expect(projectProvider('a')).toMatchObject({ kind: 'bound', provider: project });
  });
  it('keeps inconclusive static Skill evidence unbound on only the affected platform', () => {
    const input = snapshot(['a'], ['b'], ['opencode', 'codex']);
    input.user.plugins.forEach((entry) => { entry.manifest.platforms = ['opencode', 'codex']; });
    const candidates = deriveCandidateBindings(input);
    const graph = freezeBoundProviderGraph(candidates, new Map(), 'status');
    const project = graph.roots.filter((entry) => entry.requirementScope === 'project');
    expect(project).toEqual([
      expect.objectContaining({ target: 'opencode', unboundEdges: [expect.objectContaining({
        kind: 'unbound', dependencyPluginId: 'local/d', reasonCode: 'providerUnobserved',
      })], transitiveProviders: [] }),
      expect.objectContaining({ target: 'codex', unboundEdges: [], transitiveProviders: [providerKey('codex', 'user', 'local/d')] }),
    ]);
    expect(graph.providers.get(providerKey('opencode', 'project', 'local/b'))?.edges).toEqual(project[0]?.unboundEdges);
  });
  it('does not fall back to a Project provider if the User source identity differs', () => {
    const input = snapshot(['a'], ['b']);
    input.project!.plugins = structuredClone(input.user.plugins);
    for (const entry of input.project!.plugins) entry.sourceIdentity = 'path:other';
    const graph = freezeBoundProviderGraph(deriveCandidateBindings(input), new Map(), 'review');
    const project = graph.roots.find((entry) => entry.requirementScope === 'project');
    expect(project?.unboundEdges).toEqual([expect.objectContaining({ dependencyPluginId: 'local/d',
      reasonCode: 'sourceIdentityMismatch' })]);
    expect(project?.transitiveProviders).toEqual([]);
  });
  it('binds a reachable Skill even when a different User dependency is excluded', () => {
    const input = snapshot(['a'], ['b']);
    input.user.plugins.push(plugin('unrelated'));
    input.user.roots![0]!.plugin!.manifest.dependencies = ['d', 'unrelated'];
    input.preferences!.exclusions = [{ plugin: 'local/unrelated', target: 'opencode' }];
    const user = providerKey('opencode', 'user', 'local/d');
    const graph = freezeBoundProviderGraph(deriveCandidateBindings(input),
      new Map([[user, { presence: 'present' }]]), 'review');
    const project = graph.roots.find((entry) => entry.requirementScope === 'project');
    expect(project?.transitiveProviders).toEqual([user]);
    expect(project?.unboundEdges).toEqual([]);
    expect(graph.roots.find((entry) => entry.requirementScope === 'user')?.unboundEdges)
      .toEqual([expect.objectContaining({ dependencyPluginId: 'local/unrelated', reasonCode: 'dependencyExcluded' })]);
  });
  it('preserves shared package and both distinct activation and render bindings', () => {
    const input = snapshot(['a'], ['b'], ['codex']);
    input.user.plugins.forEach((entry) => { entry.manifest.platforms = ['codex']; });
    const registration = (scope: Scope): ProviderBindingEvidence => {
      const at = scope === 'project' ? { kind: scope, projectRoot: '/project' } as const : { kind: scope } as const;
      const consumers = [{ id: scope, product: 'cli' as const, availability: 'available' as const,
        version: null, reasonCodes: [], entry: null }];
      return { presence: 'present', bindings: [{ id: scope, scope: at, platform: 'codex', route: 'codex-marketplace',
        plugin: { pluginId: 'local/d', sourceId: 'local', sourceIdentity: 'path:local', version: '1.0.0' },
        physicalKey: 'shared-package', activationKey: `${scope}-activation`, consumers, renderUnitIds: ['package', `${scope}-agents`] }],
      renderUnits: [
        { id: 'package', renderScope: { kind: 'user' }, output: 'package', physicalKey: 'shared-package', kinds: ['skill'], consumers },
        { id: `${scope}-agents`, renderScope: at, output: 'supplement', physicalKey: `${scope}-agents`, kinds: ['agent'], consumers },
      ] };
    };
    const user = providerKey('codex', 'user', 'local/d');
    const graph = freezeBoundProviderGraph(deriveCandidateBindings(input), new Map([
      [user, registration('user')],
      [providerKey('codex', 'project', 'local/d'), registration('project')],
    ]), 'review');
    const node = graph.providers.get(user)!;
    expect(platformPlacementPolicy('codex').packageLayout).toBe('shared-user-package');
    expect(node.bindings.map(({ physicalKey, activationKey }) => [physicalKey, activationKey]))
      .toEqual([['shared-package', 'user-activation'], ['shared-package', 'project-activation']]);
    expect(node.renderUnits.map((unit) => unit.physicalKey)).toEqual(['shared-package', 'user-agents', 'project-agents']);
    expect(node.renderUnits.find((unit) => unit.id === 'package')?.consumers.map(({ id }) => id)).toEqual(['user', 'project']);
    expect(node.declaredConsumers).toEqual([{ rootPluginId: 'local/a', requirementScope: 'user' },
      { rootPluginId: 'local/b', requirementScope: 'project' }]);
  });
  it.each(['intent', 'manifest'] as const)('marks only reusable Project providers uncertain when User %s is unreadable', (failure) => {
    const input = snapshot(['a'], ['b'], ['opencode', 'codex']);
    input.user.plugins.forEach((item) => { item.manifest.platforms = ['opencode', 'codex']; });
    input.user.plugins.find((item) => item.pluginId === 'local/d')!.manifest.artifacts = { configKeys: [] };
    if (failure === 'intent') input.user.roots = null;
    else {
      input.user.roots![0]!.plugin = undefined;
      input.user.roots![0]!.blockers = ['pluginManifestUnavailable'];
    }
    const plan = deriveJointDemand(input);
    expect(plan.complete).toBe(false);
    expect(plan.roots.filter((entry) => entry.scope === 'project').map((entry) => [entry.target, entry.state]))
      .toEqual([['opencode', 'required'], ['codex', 'unknown']]);
    expect(plan.placements.map((item) => [item.pluginId, item.target, item.scope]))
      .toEqual([['local/d', 'opencode', 'project'], ['local/b', 'opencode', 'project']]);
  });
  // Test Value Gate: renderer scopes select dynamic render units and must not remove native demand before preparation.
  it('retains both native requirements when dynamic output is restricted to project rendering', () => {
    const input = snapshot(['a'], ['b']);
    const dependency = input.user.plugins.find((entry) => entry.pluginId === 'local/d')!;
    delete dependency.manifest.skills;
    dependency.manifest.artifacts = { configKeys: [], scopes: ['project'] };
    const plan = deriveJointDemand(input);
    expect(plan.complete).toBe(true);
    expect(plan.errors).toEqual([]);
    expect(plan.roots).toEqual([
      expect.objectContaining({ pluginId: 'local/a', scope: 'user', target: 'opencode', state: 'required', blockers: [] }),
      expect.objectContaining({ pluginId: 'local/b', scope: 'project', target: 'opencode', state: 'required', blockers: [] }),
    ]);
    expect(plan.placements.map((entry) => [entry.pluginId, entry.scope])).toEqual([
      ['local/d', 'user'], ['local/d', 'project'], ['local/a', 'user'], ['local/b', 'project'],
    ]);
  });
  it('keeps invalid dependency platform declarations blocked instead of unsupported', () => {
    const input = snapshot(['a'], ['b']);
    input.user.plugins.find((entry) => entry.pluginId === 'local/d')!.manifest.platforms = ['pi'];
    const plan = deriveJointDemand(input);
    expect(plan.roots.map((entry) => entry.state)).toEqual(['blocked', 'blocked']);
    expect(plan.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'deliveryUnsupported' }),
    ]));
    expect(plan.roots.every((entry) => entry.reasons === undefined)).toBe(true);
    expect(plan.placements).toEqual([]);
  });
  it('rejects old scoped preferences and legacy target IDs', () => {
    expect(() => parsePreferences({ schemaVersion: 1, kind: 'aw-deployment-preferences', agents: ['codex'], dependencyScopeOverrides: [] })).toThrow();
    expect(() => parsePreferences({ ...createEmptyPreferences(), targets: ['claude-code'] })).toThrow();
    expect(parsePreferences({ ...createEmptyPreferences(), targets: ['claude', 'antigravity', 'generic'] }).targets).toEqual(['antigravity', 'claude', 'generic']);
  });
});
describe('native placement and convergence', () => {
  // Test Value Gate: generic Skills and native packages use separate layouts; target IDs cannot establish a path collision.
  it('retains native and generic placements across both requirement scopes', () => {
    const input = snapshot(['a'], ['b'], ['antigravity', 'opencode', 'generic']);
    for (const plugin of input.user.plugins) plugin.manifest.platforms = ['antigravity', 'opencode', 'generic'];
    const plan = deriveJointDemand(input);
    expect(plan.errors).toEqual([]);
    expect(plan.placements).toHaveLength(11);
    expect(plan.roots.every((root) => root.state === 'required')).toBe(true);
  });
  it.each([[false, 'absent', false], [null, 'absent', null], [true, 'unknown', null],
    [null, 'present', false], [true, 'absent', true]] as const)('keeps known failure before unknown: %s, %s', (satisfied, residue, expected) => {
    expect(aggregateConvergence(satisfied, residue)).toBe(expected);
  });
});

// Test Value Gate: shared removal uses desired demand after revocation and keeps the scope and completeness of actual observations.
describe('operation-local shared reference coverage', () => {
  it('keeps remaining user demand separate from a revoked project activation', () => {
    const input = snapshot(['d'], [], ['codex']);
    for (const plugin of input.user.plugins) plugin.manifest.platforms = ['codex'];
    const after: DeploymentObservation = { physicalKey: 'shared-codex-package', package: 'present', registration: 'present',
      configuration: { scope: 'project', activation: 'enabled', reasonCodes: [] },
      ownership: 'aw', consumers: [{ productId: 'codex-cli', activationKey: 'project-activation', activation: 'enabled',
        load: 'not-observed' }], components: [], nativeIdentity: null,
      prerequisites: { agentConsumers: { observation: 'complete', candidates: [], reasonCodes: [] } }, diagnostics: [] };
    const current: RecoveryStatus = { schemaVersion: 1, kind: 'aw-recovery-status', scope: 'project', ok: true,
      intent: { state: 'valid' }, selection: { agents: ['codex'], origin: 'preference', preferences: 'valid' },
      inventory: null, extraObserved: [{ pluginId: 'local/d', agent: 'codex', scope: 'project',
        delivery: { kind: 'native', platform: 'codex' }, observation: 'verified', content: 'satisfied',
        deploymentObservations: [{ bindingId: 'project-binding', products: [], after }] }],
      coverage: { native: true, portable: true }, inSync: null, counts: { blocked: 0, unconfirmed: 0, pending: 0, ready: 0 },
      allSatisfied: null, errors: [] };
    const view = deriveSharedReferenceView(input, deriveJointDemand(input), current);
    expect(view).toMatchObject({ scopes: ['user', 'project'], projectRoot: '/project', desiredComplete: true,
      desired: [{ pluginId: 'local/d', platform: 'codex', scope: 'user', projectRoot: null }],
      observed: [{ pluginId: 'local/d', platform: 'codex', scope: 'project', projectRoot: '/project', physicalKey: 'shared-codex-package' }],
      observations: [{ complete: true }] });

    after.configuration!.activation = 'absent';
    const inherited = deriveSharedReferenceView(input, deriveJointDemand(input), current);
    expect(inherited.observed).toEqual([]);
    expect(inherited.observations[0]?.complete).toBe(true);
    expect(after.consumers[0]?.activation).toBe('enabled');
    after.configuration!.activation = 'unknown';
    expect(deriveSharedReferenceView(input, deriveJointDemand(input), current).observations[0]?.complete).toBe(false);

    // Neutral User activation is independent; local declarations cannot remove
    // a real native consumer from the shared-package deletion guard.
    const observed = current.extraObserved![0]!;
    observed.scope = 'user';
    after.configuration!.scope = 'user';
    for (const platform of ['codex', 'copilot'] as const) {
      observed.agent = platform;
      for (const activation of ['absent', 'disabled', 'unknown'] as const) {
        after.configuration!.activation = activation;
        const neutral = deriveSharedReferenceView(input, deriveJointDemand(input), current);
        expect(neutral.observed).toContainEqual(expect.objectContaining({ platform, scope: 'user' }));
        expect(neutral.observations[0]?.complete).toBe(true);
      }
    }
    observed.agent = 'codex';
    observed.scope = 'project';
    after.configuration!.scope = 'project';

    after.registration = 'unknown';
    expect(deriveSharedReferenceView(input, deriveJointDemand(input), current).observations[0]?.complete).toBe(false);
    input.context = { context: 'user', cwd: '/neutral', scopes: ['user'] };
    input.project = undefined;
    current.extraObserved = [];
    const userOnly = deriveSharedReferenceView(input, deriveJointDemand(input), current);
    expect(userOnly.scopes).toEqual(['user']);
    expect(userOnly.projectRoot).toBeNull();
    expect(userOnly.observations).toEqual([]);
  });
});
