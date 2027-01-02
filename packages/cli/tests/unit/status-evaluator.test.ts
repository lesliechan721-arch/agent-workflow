import { describe, expect, it } from 'vitest';
import { providerKey, type BoundProviderGraph, type BoundProviderNode, type BoundRootBinding } from '../../src/lifecycle/bound-graph.js';
import { evaluateStatus, projectProviderAssessment } from '../../src/lifecycle/status-evaluator.js';
import type { ScopedObservation } from '../../src/lifecycle/world-observer.js';
import type { DeploymentObservation } from '../../src/platforms/contracts.js';

function statusRoot(rootPluginId: string, target: BoundRootBinding['target'], requirementScope: BoundRootBinding['requirementScope'] = 'user',
  state: BoundRootBinding['state'] = 'required'): BoundRootBinding {
  return { rootPluginId, target, requirementScope, state, ownProvider: providerKey(target, requirementScope, rootPluginId),
    blockers: [], unboundEdges: [], transitiveProviders: [] };
}

type HostProvider = Extract<BoundProviderNode, { kind: 'host' }>;

function statusProvider({ rootPluginId, target, requirementScope, ownProvider }: BoundRootBinding,
  edges: BoundProviderNode['edges'] = []): HostProvider {
  if (target === null) throw new Error('This fixture requires a host provider.');
  return { kind: 'host', key: ownProvider!, pluginId: rootPluginId, target, physicalScope: requirementScope, edges,
    bindings: [], renderUnits: [], physicalIdentities: [], declaredConsumers: [{ rootPluginId, requirementScope }] };
}

function graphFor(roots: readonly BoundRootBinding[], providers: readonly BoundProviderNode[]): BoundProviderGraph {
  return { phase: 'status', roots, providers: new Map(providers.map((node) => [node.key, node])), complete: true, errors: [] };
}

function observation(node: HostProvider, observed: Partial<ScopedObservation> = {},
  after: Partial<DeploymentObservation> = {}): ScopedObservation {
  return { pluginId: node.pluginId, agent: node.target, scope: node.physicalScope, delivery: null,
    execution: 'not-run', observation: 'verified', content: 'satisfied', blockers: [], requiredBy: [],
    deploymentObservations: [{ bindingId: node.key, products: [], after: {
      physicalKey: node.key, package: 'present', packageVersion: '1.0.0', packageIntegrity: 'intact',
      ownership: 'aw', registration: 'present', scopeActivation: 'enabled',
      consumers: [], nativeIdentity: null, components: [], diagnostics: [],
      prerequisites: { agentConsumers: { observation: 'unknown', candidates: [], reasonCodes: [] } }, ...after,
    } }], ...observed };
}

describe('evaluateStatus', () => {
  // Test Value Gate: one target and one declared root have different precedence and must each count once across orthogonal failures.
  it('retains outdated and damaged together and counts target and scoped root summaries independently', () => {
    const roots = [statusRoot('team/demo', 'codex'), statusRoot('team/demo', 'pi'),
      statusRoot('team/demo', 'codex', 'project', 'excluded')];
    const [codex, , project] = roots.map((root) => statusProvider(root));
    const report = evaluateStatus(graphFor(roots, roots.map((root) => statusProvider(root))), { targets: [
      observation(codex!, { expectedVersion: '2.0.0', observation: 'unknown', content: 'drifted' }, { packageIntegrity: 'corrupted' }),
      observation(project!, {}, { scopeActivation: 'disabled' }),
    ] });
    expect(report.rootResults).toMatchObject([
      { summary: 'damaged', own: { alignment: { inputMatch: 'outdated', outputHealth: 'damaged', activationHealth: 'active' } } },
      { summary: 'unconfirmed' },
      { summary: 'excluded', satisfaction: 'not-applicable', own: { alignment: { activationHealth: 'disabled' } } },
    ]);
    expect(report.targetCounts).toEqual({ unit: 'target', ready: 0, updateAvailable: 0, notInstalled: 0, actionRequired: 0,
      damaged: 1, blocked: 0, unconfirmed: 1, notApplicable: 1 });
    expect(report.rootCounts).toEqual({ unit: 'root', ready: 0, updateAvailable: 0, notInstalled: 0, actionRequired: 0,
      damaged: 1, blocked: 0, unconfirmed: 0, notApplicable: 1 });
  });

  // Test Value Gate: a complete exact dependency query can leave global results unknown and explain the actual declaration that contributed it.
  it('keeps the selected dependency tied to its declaring root and the global unknowns', () => {
    const project = statusRoot('team/consumer', 'codex', 'project');
    const dependency = statusProvider(statusRoot('team/provider', 'codex'));
    const unobserved = statusRoot('team/unobserved', 'pi');
    const graph = graphFor([{ ...project, transitiveProviders: [dependency.key] }, unobserved], [
      statusProvider(project, [{ kind: 'bound', dependencyPluginId: dependency.pluginId, provider: dependency.key }]),
      dependency, statusProvider(unobserved),
    ]);
    const report = evaluateStatus(graph, { targets: [observation(dependency, { capabilityOnlyEmpty: true },
      { package: 'absent', packageVersion: undefined, packageIntegrity: 'not-applicable', ownership: 'absent', registration: 'absent',
        scopeActivation: 'not-applicable' })], complete: false, requestComplete: true }, { plugins: [dependency.pluginId] });
    expect(report).toMatchObject({
      allSatisfied: null, inSync: null, requestComplete: true,
      targetCounts: { ready: 0, notInstalled: 0, blocked: 0 }, rootCounts: { ready: 0 }, rootSummaries: [], rootResults: [],
      selectedTargets: [{ pluginId: 'team/provider', requirementScope: 'project', summary: 'ready', satisfaction: 'not-applicable',
        own: { physicalScope: 'user', alignment: { capabilityOnlyEmpty: true } },
        contributions: [{ root: 'team/consumer', scope: 'project', path: ['team/consumer', 'team/provider'] }] }],
    });
    expect(graph.roots.map(({ rootPluginId }) => rootPluginId)).toEqual(['team/consumer', 'team/unobserved']);
  });

  // Test Value Gate: querying a dependency directly must preserve its conflict and the conflicts of its own dependencies.
  it('associates foreign project copies with the selected dependency closure', () => {
    const root = statusRoot('team/root', 'antigravity', 'project');
    const middle = statusRoot('team/middle', 'antigravity', 'project');
    const userDep = statusRoot('team/dep', 'antigravity');
    const userLeaf = statusRoot('team/leaf', 'antigravity');
    const userUnrelated = statusRoot('team/unrelated', 'antigravity');
    const bind = (dependency: BoundRootBinding) =>
      ({ kind: 'bound', dependencyPluginId: dependency.rootPluginId, provider: dependency.ownProvider! } as const);
    const providers = [statusProvider(root, [bind(middle), bind(userUnrelated)]), statusProvider(middle, [bind(userDep)]),
      statusProvider(userDep, [bind(userLeaf)]), statusProvider(userLeaf), statusProvider(userUnrelated)];
    const graph = graphFor([{ ...root, transitiveProviders: providers.slice(1).map(({ key }) => key) }, {
      ...userDep, transitiveProviders: [userLeaf.ownProvider!],
    }], providers);
    const extraCopies = [userDep, userLeaf, userUnrelated].map((entry) => observation(
      statusProvider(statusRoot(entry.rootPluginId, entry.target, 'project')), { content: 'conflict' }, { ownership: 'foreign' }));
    const world = { targets: [...providers.map((provider) => observation(provider)), ...extraCopies] };

    const report = evaluateStatus(graph, world, { plugins: ['team/dep'] });
    expect(report.rootResults).toMatchObject([{ pluginId: 'team/dep', requirementScope: 'user', summary: 'ready' }]);
    expect(report.selectedTargets).toMatchObject([
      { pluginId: 'team/dep', requirementScope: 'user', summary: 'ready' },
      { pluginId: 'team/dep', requirementScope: 'project', summary: 'blocked', surplusCopies: [
        { pluginId: 'team/dep', physicalScope: 'project', deployments: [{ ownership: 'foreign' }] },
        { pluginId: 'team/leaf', physicalScope: 'project', deployments: [{ ownership: 'foreign' }] },
      ] },
    ]);
    expect(report.diagnostics.filter(({ code }) => code === 'projectSkillProviderConflict').map(({ subject }) => subject)).toEqual([
      { pluginId: 'team/dep', scope: 'project', target: 'antigravity' },
      { pluginId: 'team/leaf', scope: 'project', target: 'antigravity' },
    ]);
  });

  // Test Value Gate: a transitive User dependency can also be a legal Project root, with a separate Project copy.
  it('only marks a project copy surplus if the graph has no project requirement for it', () => {
    const a = statusRoot('team/a', 'opencode', 'project');
    const b = statusRoot('team/b', 'opencode', 'project');
    const c = statusRoot('team/c', 'opencode');
    const userD = statusRoot('team/d', 'opencode');
    const projectD = statusRoot('team/d', 'opencode', 'project');
    const bind = (dependency: BoundRootBinding) =>
      [{ kind: 'bound', dependencyPluginId: dependency.rootPluginId, provider: dependency.ownProvider! }] as const;
    const providers = [statusProvider(a, bind(b)), statusProvider(b, bind(c)), statusProvider(c, bind(userD)),
      statusProvider(userD), statusProvider(projectD)];
    const projectRoot = { ...a, transitiveProviders: [b.ownProvider!, c.ownProvider!, userD.ownProvider!] };
    const userRoot = { ...c, transitiveProviders: [userD.ownProvider!] };
    const world = { targets: providers.map((provider) => observation(provider)) };
    const selection = { plugins: ['team/a'] };

    const expected = evaluateStatus(graphFor([projectRoot, userRoot, projectD], providers), world, selection);
    expect(expected).toMatchObject({ allSatisfied: true, inSync: true, rootResults: [{ summary: 'ready',
      dependencies: expect.arrayContaining([expect.objectContaining({ pluginId: 'team/d', providerScope: 'user' })]),
    }] });
    expect(expected.rootResults[0]?.surplusCopies).toBeUndefined();

    const residue = evaluateStatus(graphFor([projectRoot, userRoot], providers.slice(0, -1)), world, selection);
    expect(residue.rootResults).toMatchObject([{ summary: 'action-required',
      surplusCopies: [{ pluginId: 'team/d', physicalScope: 'project',
        alignment: { issues: expect.arrayContaining([expect.objectContaining({ code: 'projectSkillDuplicatePending' })]) } }],
    }]);
  });

  // Test Value Gate: uncertain inputs on one provider cannot erase conclusively missing output in the same requirement.
  it('reports a missing root as unsatisfied even when its dependency input is unknown', () => {
    const root = statusRoot('team/root', 'generic');
    const dep = statusProvider(statusRoot('team/support', 'generic'));
    const own = statusProvider(root, [{ kind: 'bound', dependencyPluginId: dep.pluginId, provider: dep.key }]);
    const graph = graphFor([{ ...root, transitiveProviders: [dep.key] }], [own, dep]);
    const world = { targets: [
      observation(own, { content: 'absent', observation: 'missing' },
        { package: 'absent', packageVersion: undefined, packageIntegrity: 'not-applicable', ownership: 'absent' }),
      observation(dep, { content: 'unknown', expectedVersion: '1.0.0', observation: 'unknown' }, { packageVersion: undefined }),
    ] };

    expect(evaluateStatus(graph, world)).toMatchObject({
      allSatisfied: false, inSync: false,
      rootResults: [{ summary: 'unconfirmed', own: { alignment: { outputHealth: 'missing' } },
        dependencies: [{ assessment: { alignment: { outputHealth: 'intact', inputMatch: 'unverifiable' } } }] }],
    });
    expect(evaluateStatus(graph, { targets: [observation(own), world.targets[1]!] })).toMatchObject({
      allSatisfied: null, inSync: null,
    });
  });

  // Test Value Gate: an intact native copy of an earlier publication needs an update. Modified copy bytes need repair.
  it('distinguishes an intact older native copy from a damaged copy at the same plugin version', () => {
    const antigravity = statusProvider(statusRoot('team/demo', 'antigravity'));
    const drift: Partial<ScopedObservation> = { expectedVersion: '1.0.0', observation: 'unknown', content: 'drifted',
      reasons: [{ code: 'nativePackageContentDrift', message: 'The native copy bytes differ from the package.' }],
    };
    const copy: Partial<DeploymentObservation> = { nativePackage: 'present', nativePackageIntegrity: 'intact',
      packageContentDigest: 'new-package', nativePackageContentDigest: 'old-copy' };
    expect(projectProviderAssessment(observation(antigravity, drift, copy))).toMatchObject({
      alignment: { inputMatch: 'outdated', outputHealth: 'intact' },
    });
    expect(projectProviderAssessment(observation(antigravity, drift, {
      ...copy, nativePackageIntegrity: 'corrupted', nativePackageContentDigest: 'modified-copy',
    }))).toMatchObject({ alignment: { inputMatch: 'current', outputHealth: 'damaged' } });
  });

  // Test Value Gate: registering a native product does not prove a package exists, and permission drift does not damage intact package bytes.
  it('keeps missing package and independent registration observable and classifies permission drift independently', () => {
    const copilot = statusProvider(statusRoot('team/demo', 'copilot'));
    const missing = observation(copilot, { observation: 'missing', content: 'absent', reasons: [
      { code: 'platformPackageMissing', message: 'AW source package is missing.' },
    ] }, { package: 'absent', packageVersion: undefined, packageIntegrity: 'not-applicable', ownership: 'absent',
      copilotRegistration: { marketplace: 'canonical', source: 'canonical' } });
    expect(projectProviderAssessment(missing)).toMatchObject({ alignment: { outputHealth: 'missing' }, deployments: [{
      package: 'absent', registration: 'present', platformObservation: { after: { copilotRegistration: { source: 'canonical' } } },
    }] });
    const grok = statusProvider(statusRoot('team/demo', 'grok'));
    const permission = observation(grok, { observation: 'unknown', content: 'drifted', reasons: [{
      code: 'platformContentDrift', message: 'Permission inputs changed.', subject: { field: 'permissions' },
      detail: { reasonCode: 'permissionInputDrift' },
    }] });
    expect(projectProviderAssessment(permission)).toMatchObject({
      alignment: { outputHealth: 'intact', permissionHealth: 'input-drift' },
    });
  });

  it('requires no activation for an aligned Grok permission-only delivery', () => {
    const provider = statusProvider(statusRoot('team/demo', 'grok'));
    const target = observation(provider, {}, { registration: 'not-applicable', scopeActivation: undefined,
      package: 'absent', ownership: 'absent', packageVersion: undefined, packageIntegrity: 'not-applicable', permissionsVerified: true });
    expect(projectProviderAssessment(target).alignment).toMatchObject({ permissionHealth: 'aligned', activationHealth: 'not-applicable' });
  });

  it('blocks only project Grok deployments when folder trust is denied', () => {
    const userRoot = statusRoot('matrix/single-hook', 'grok', 'user');
    const projectRoot = statusRoot('matrix/single-hook', 'grok', 'project');
    const userNode = statusProvider(userRoot);
    const projectNode = statusProvider(projectRoot);
    const consumer = { productId: 'grok:cli', activationKey: 'act', activation: 'enabled' as const, load: 'not-observed' as const };

    const userReport = evaluateStatus(graphFor([userRoot], [userNode]), { targets: [
      observation(userNode, {}, {
        scopeActivation: undefined,
        grokScopeAuthorization: 'denied',
        consumers: [consumer],
        registration: 'not-applicable', hostProjectTrust: 'denied',
        nativeIdentity: { route: 'grok-directory', packageId: 'single-hook', sourceLocation: '/home/.grok/plugins/aw-matrix-single-hook' },
      }),
    ] });
    expect(userReport).toMatchObject({
      allSatisfied: true,
      inSync: true,
      rootResults: [{
        requirementScope: 'user',
        summary: 'ready',
        satisfaction: 'satisfied',
        own: { alignment: { outputHealth: 'intact', activationHealth: 'active' } },
      }],
    });

    const projectReport = evaluateStatus(graphFor([projectRoot], [projectNode]), { targets: [
      observation(projectNode, {}, {
        registration: 'not-applicable',
        scopeActivation: undefined,
        grokScopeAuthorization: 'denied',
        consumers: [{ ...consumer, activation: 'disabled' }],
        nativeIdentity: { route: 'grok-directory', packageId: 'single-hook', sourceLocation: '/project/.grok/plugins/aw-matrix-single-hook' },
      }),
    ] });
    expect(projectReport).toMatchObject({
      allSatisfied: false,
      inSync: false,
      rootResults: [{
        requirementScope: 'project',
        summary: 'blocked',
        satisfaction: 'pending',
        own: { alignment: { outputHealth: 'intact', activationHealth: 'blocked' } },
      }],
    });
  });
});
