import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import path from 'node:path';
import { addRequirements, assertProjectCommandScope } from '../../src/commands/intent-command.js';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import { deriveJointDemand, deriveSharedReferenceView, projectJointDemand, readJointDemand, type JointDemandSnapshot } from '../../src/recovery/joint-demand.js';
import { aggregateConvergence, readRecoveryStatus, readScopedRecoveryStatus, type RecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { executeRecovery, prepareRecovery } from '../../src/lifecycle/operation.js';
import { executeScopedRecovery, prepareScopedRecovery } from '../../src/lifecycle/scoped-delivery.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { createEmptyPreferences, parsePreferences, type AgentId } from '../../src/intent/deployment-preferences.js';
import { addRoot, observeIntent } from '../../src/intent/intent-store.js';
import { writePreferences } from '../../src/intent/deployment-preferences.js';
import { demandNativeProjection, readDemand, resolveDelivery, type DemandSnapshot } from '../../src/recovery/demand.js';
import { selectConfigMutationApply } from '../../src/utils/plugin-config-impact.js';
import { disposePluginConfigApply, preparePluginConfigApply } from '../../src/utils/plugin-config-write.js';
import { withResolvedCatalogPlugin, withResolvedConfigPlugin } from '../../src/utils/multi-source-catalog.js';
import { resolvePluginConfigReferencePlugins } from '../../src/utils/plugin-config-references.js';
import type { DeploymentObservation } from '../../src/platforms/contracts.js';
import type { PluginMeta, Scope } from '../../src/types.js';
import { deriveCandidateBindings, freezeBoundProviderGraph, providerKey, type ProviderBindingEvidence } from '../../src/lifecycle/bound-graph.js';
import { platformPlacementPolicy } from '../../src/lifecycle/platform-policy.js';
import {
  CatalogPreparationReadScope,
  catalogOperationBinding,
  catalogOperationBindingsMatch,
  resolveCatalogOperationContext,
  resolvePartialCatalogOperationContext,
  selectCatalogOperationContext,
} from '../../src/utils/catalog-operation-context.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { withSandboxFsProbe } from '../perf/workload-probe.js';

async function setupCatalogPair() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  execFileSync('git', ['init', '-q'], { cwd });
  const sources = ['ch', 'd'].map((id) => ({
    id, type: 'path' as const, primary: id === 'ch', path: path.join(cwd, id),
  }));
  for (const source of sources) {
    await createDependencyCatalogSnapshotFixture(source.path, [{
      name: source.id === 'ch' ? 'alpha' : 'beta',
      configureManifest(manifest) { manifest.platforms = ['generic']; },
    }]);
  }
  const initial = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources }, expectedDigest: initial.digest, env });
  const sync = (sourceId: string) => syncCatalogSourceGeneration({ sourceId, env, cliVersion: '1.0.0', impactConfirmed: true });
  await sync('ch');
  const base = await resolveCatalogOperationContext({ sourceIds: ['ch'], env });
  return { cwd, env, sources, sync, base };
}

describe('recovery catalog evidence', () => {
  it.each(['joint', 'scoped'])('rebinds only reviewed sources for %s execution and still blocks later drift', async (mode) => {
    const { cwd, env, base, sync, sources } = await setupCatalogPair();
    await sync('d');
    const active = await resolveCatalogOperationContext({ env, sourceIds: ['d'] });
    await writePreferences({ cwd, env, scope: 'user' }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['generic'], exclusions: [],
    });
    for (const scope of ['user', 'project'] as const) {
      await addRoot({ scope, cwd, env }, 'd/beta', active.catalog.sources[0]!.resolution!.logicalIdentity);
    }
    const switchPrimary = async (id: string) => replaceCatalogSourcesConfig({
      env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
      config: { schemaVersion: 2, sources: sources.map((source) => ({ ...source, primary: source.id === id })) },
    });
    await switchPrimary('d');
    const prepare = mode === 'joint' ? prepareRecovery : prepareScopedRecovery;
    const execute = mode === 'joint' ? executeRecovery : executeScopedRecovery;
    const review = () => prepare('sync', ['d/beta'], { cwd, env, scope: 'project', context: 'project',
      cliVersion: '1.0.0', catalogOperationContext: base, yes: true });
    const plan = await review();
    expect(plan.blockExecution).toBe(false);
    expect(await execute(plan, { yes: true })).toMatchObject({ ok: true, blockers: [] });

    const next = await review();
    expect(next.blockExecution).toBe(false);
    await switchPrimary('ch');
    const stale = await execute(next, { yes: true });
    expect(stale.ok).toBe(false);
    expect(stale.blockers.map((blocker) => blocker.code)).toContain('operationReviewStale');
  });

  it('reports an unavailable undeclared selection after source config drift even with a supplied context', async () => {
    const { env, cwd, base, sources } = await setupCatalogPair();
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ expectedDigest: config.digest, env, config: {
      schemaVersion: 2, sources: [{ ...sources[0]!, path: sources[1]!.path }],
    } });
    const status = await readRecoveryStatus({ context: 'project', cwd, env, catalogOperationContext: base,
      plugins: ['ch/alpha'], targets: ['generic'], cliVersion: '1.0.0' });
    expect(status.coverage.requestComplete).toBe(false);
    expect(status.errors).toContainEqual(expect.objectContaining({ code: 'sourceActiveUnavailable', pluginId: 'ch/alpha' }));
  });

  it('shares the resolved context with an empty scope and drops stale evidence with no roots', async () => {
    const { env, cwd, base, sync, sources } = await setupCatalogPair();
    await sync('d');
    const options = { context: 'project' as const, env, cwd, catalogOperationContext: base };
    const empty = await readJointDemand(options);
    expect(catalogOperationBindingsMatch(empty.user.catalogOperationContext, base)).toBe(true);
    expect(empty.project?.catalogOperationContext).toBe(empty.user.catalogOperationContext);
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ expectedDigest: config.digest, env, config: {
      schemaVersion: 2, sources: sources.map((source) => ({ ...source, primary: !source.primary })),
    } });
    const stale = await readJointDemand(options);
    expect.soft(stale.user.catalogOperationContext).toBeUndefined();
    expect.soft(stale.project?.catalogOperationContext).toBeUndefined();
    expect.soft((await readDemand({ ...options, scope: 'user' })).catalogOperationContext).toBeUndefined();

    const current = await resolveCatalogOperationContext({ env });
    await addRoot({ cwd, env, scope: 'project' }, 'd/beta', current.catalog.sources[1]!.resolution!.logicalIdentity);
    for (const catalogOperationContext of [base, selectCatalogOperationContext(current, ['ch'])]) {
      const joint = await readJointDemand({ ...options, catalogOperationContext });
      expect.soft(joint.user.catalogOperationContext).toBe(joint.project!.catalogOperationContext);
      expect.soft(joint.user.catalogOperationContext?.catalog.sources.map((entry) => entry.sourceId))
        .toEqual(catalogOperationContext === base ? ['d'] : ['ch', 'd']);
    }
  });

  it('discards the whole base in current mode on activation or Active replacement while keeping pinned views explicit', async () => {
    const { cwd, env, sources, sync } = await setupCatalogPair();
    const inactive = await resolvePartialCatalogOperationContext({ env });
    await sync('d');
    const active = await resolveCatalogOperationContext({ env });
    const options = { scope: 'user' as const, cwd, env };
    await addRoot(options, 'd/beta', active.catalog.sources[1]!.resolution!.logicalIdentity);
    const recovered = await readDemand({ ...options, catalogOperationContext: inactive, catalogContextMode: 'current' });
    expect.soft(recovered.roots?.[0]?.sourceState).toBe('ready');
    expect.soft(recovered.catalogOperationContext?.catalog.sources.map((entry) => entry.sourceId)).toEqual(['d']);

    await createDependencyCatalogSnapshotFixture(sources[1]!.path, [{
      name: 'beta',
      configureManifest(manifest) { manifest.platforms = ['generic']; manifest.version = '2.0.0'; },
    }]);
    await sync('d');
    const pinned = await readDemand({ ...options, catalogOperationContext: active });
    expect.soft(pinned.roots?.[0]?.plugin?.manifest.version).toBe('1.0.0');
    const refreshed = await readDemand({ ...options, catalogOperationContext: active, catalogContextMode: 'current' });
    expect(refreshed.roots?.[0]?.plugin?.manifest.version).toBe('2.0.0');
    expect(refreshed.catalogOperationContext?.catalog.sources.map((entry) => entry.sourceId)).toEqual(['d']);
  });

  it('preserves source binding order through partial resolution and merge even in Czech', async () => {
    const { env, cwd, sync, base } = await setupCatalogPair();
    await sync('d');
    const full = await resolveCatalogOperationContext({ env });
    const partial = await resolvePartialCatalogOperationContext({ env });
    await addRoot({ scope: 'user', cwd, env }, 'd/beta', full.catalog.sources[1]!.resolution!.logicalIdentity);
    const demand = await readDemand({ scope: 'user', cwd, env, catalogOperationContext: base });
    for (const context of [partial, demand.catalogOperationContext!]) {
      expect.soft(context.generationSet.sources.map((source) => source.sourceId)).toEqual(['ch', 'd']);
      expect.soft(catalogOperationBindingsMatch(context, full)).toBe(true);
    }
  });

  // Test Value Gate: install selector resolution must cover all required current
  // sources even when a supplied context is stale or narrowed, blocking ambiguous
  // short names without writing while resolving explicit IDs cleanly.
  it.each(['joint', 'scoped'])('blocks ambiguous short-name %s install after config drift with a stale context', async (mode) => {
    const { cwd, env, sources, sync } = await setupCatalogPair();
    await sync('d');
    const oldFull = await resolveCatalogOperationContext({ env });
    await writePreferences({ cwd, env, scope: 'user' }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['generic'], exclusions: [],
    });
    await addRoot({ scope: 'user', cwd, env }, 'ch/alpha', oldFull.catalog.sources[0]!.resolution!.logicalIdentity);

    const ePath = path.join(cwd, 'e');
    await createDependencyCatalogSnapshotFixture(ePath, [{
      name: 'alpha',
      configureManifest(manifest) { manifest.platforms = ['generic']; },
    }]);
    const currentConfig = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      env, expectedDigest: currentConfig.digest,
      config: { schemaVersion: 2, sources: [...sources, { id: 'e', type: 'path', primary: false, path: ePath }] },
    });
    await sync('e');

    const prepare = mode === 'joint' ? prepareRecovery : prepareScopedRecovery;
    const execute = mode === 'joint' ? executeRecovery : executeScopedRecovery;
    const plan = await prepare('install', ['alpha'], {
      cwd, env, scope: 'project', context: 'project', cliVersion: '1.0.0', catalogOperationContext: oldFull, yes: true,
    });
    expect(plan.receipt.blockers.map((blocker) => blocker.code)).toContain('pluginSelectorAmbiguous');
    const receipt = await execute(plan, { yes: true });
    expect(receipt.ok).toBe(false);
    expect(receipt.blockers.map((blocker) => blocker.code)).toContain('pluginSelectorAmbiguous');
    expect((await observeIntent({ scope: 'project', cwd, env })).state).toBe('absent');
    expect(await fs.pathExists(path.join(cwd, '.agents'))).toBe(false);
  });

  it('resolves explicit install IDs after primary switch and detects same-snapshot Git commit drift before joint execution', async () => {
    const { cwd, env, sources, sync } = await setupCatalogPair();
    const gitSourceDir = path.join(cwd, 'd-git');
    await createDependencyCatalogSnapshotFixture(gitSourceDir, [{
      name: 'beta',
      configureManifest(manifest) { manifest.platforms = ['generic']; },
    }]);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: gitSourceDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitSourceDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitSourceDir });
    execFileSync('git', ['add', '-A'], { cwd: gitSourceDir });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: gitSourceDir });

    const gitSources = [
      sources[0]!,
      { id: 'd', type: 'git' as const, primary: false, url: gitSourceDir, refPolicy: { type: 'explicit' as const, ref: 'main' } },
    ];
    await replaceCatalogSourcesConfig({
      env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
      config: { schemaVersion: 2, sources: gitSources },
    });
    await sync('d');
    const oldFull = await resolveCatalogOperationContext({ env });
    await writePreferences({ cwd, env, scope: 'user' }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['generic'], exclusions: [],
    });
    await addRoot({ scope: 'user', cwd, env }, 'ch/alpha', oldFull.catalog.sources[0]!.resolution!.logicalIdentity);

    // Switch primary ch -> d; stale oldFull must still resolve explicit d/beta.
    await replaceCatalogSourcesConfig({
      env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
      config: { schemaVersion: 2, sources: gitSources.map((source) => ({ ...source, primary: source.id === 'd' })) },
    });

    // Empty Git commit keeps snapshotDigest identical while changing resolvedCommit;
    // locked joint execution must still reject the stale review without writing.
    const commitBefore = (await resolveCatalogOperationContext({ env, sourceIds: ['d'] })).generationSet.sources[0]!;
    const stalePlan = await prepareRecovery('install', ['d/beta'], {
      cwd, env, scope: 'project', context: 'project', cliVersion: '1.0.0', catalogOperationContext: oldFull, yes: true,
    });
    expect(stalePlan.receipt.blockers).toEqual([]);
    execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'empty'], { cwd: gitSourceDir });
    await sync('d');
    const commitAfter = (await resolveCatalogOperationContext({ env, sourceIds: ['d'] })).generationSet.sources[0]!;
    expect(commitAfter.snapshotDigest).toBe(commitBefore.snapshotDigest);
    expect(commitAfter.resolvedCommit).not.toBe(commitBefore.resolvedCommit);

    const staleReceipt = await executeRecovery(stalePlan, { yes: true });
    expect(staleReceipt.ok).toBe(false);
    expect(staleReceipt.blockers.map((blocker) => blocker.code)).toContain('operationReviewStale');
    expect((await observeIntent({ scope: 'project', cwd, env })).state).toBe('absent');
    expect(await fs.pathExists(path.join(cwd, '.agents'))).toBe(false);

    // Without drift after review, installing explicit d/beta with stale oldFull succeeds cleanly.
    const freshPlan = await prepareRecovery('install', ['d/beta'], {
      cwd, env, scope: 'project', context: 'project', cliVersion: '1.0.0', catalogOperationContext: oldFull, yes: true,
    });
    expect(freshPlan.receipt.blockers).toEqual([]);
    const freshReceipt = await executeRecovery(freshPlan, { yes: true });
    expect(freshReceipt.ok).toBe(true);
    const projectIntent = await observeIntent({ scope: 'project', cwd, env });
    expect(projectIntent.state === 'valid' ? projectIntent.value.roots.map((root) => root.pluginId) : []).toEqual(['d/beta']);
  });

  it('detects short-selector sibling Active drift before scoped execution on an empty project', async () => {
    const { cwd, env, sources, sync } = await setupCatalogPair();
    await sync('d');
    await writePreferences({ cwd, env, scope: 'user' }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['generic'], exclusions: [],
    });

    const scopedPlan = await prepareScopedRecovery('install', ['alpha'], {
      cwd, env, scope: 'project', cliVersion: '1.0.0', yes: true,
    });
    expect(scopedPlan.blockExecution).toBe(false);
    await createDependencyCatalogSnapshotFixture(sources[1]!.path, [
      { name: 'beta', configureManifest(manifest) { manifest.platforms = ['generic']; } },
      { name: 'alpha', configureManifest(manifest) { manifest.platforms = ['generic']; } },
    ]);
    await sync('d');
    const stale = await executeScopedRecovery(scopedPlan, { yes: true });
    expect(stale.ok).toBe(false);
    expect(stale.blockers.map((blocker) => blocker.code)).toContain('operationReviewStale');
    expect((await observeIntent({ scope: 'project', cwd, env })).state).toBe('absent');
    expect(await fs.pathExists(path.join(cwd, '.agents'))).toBe(false);
  });

  it('blocks scoped install with operationReviewStale when source config drifts between selector resolution and demand read', async () => {
    const { cwd, env, sources, sync } = await setupCatalogPair();
    await sync('d');
    const full = await resolveCatalogOperationContext({ env });
    await writePreferences({ cwd, env, scope: 'user' }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['generic'], exclusions: [],
    });
    const ePath = path.join(cwd, 'e');
    await createDependencyCatalogSnapshotFixture(ePath, [{
      name: 'alpha',
      configureManifest(manifest) { manifest.platforms = ['generic']; },
    }]);

    let drifted = false;
    class DriftAfterSelectorResolveScope extends CatalogPreparationReadScope {
      override async resolve(input: Parameters<CatalogPreparationReadScope['resolve']>[0], requireAll?: boolean) {
        const resolved = await super.resolve(input, requireAll);
        if (!drifted && input.sourceIds?.includes('ch') && input.sourceIds.includes('d')) {
          drifted = true;
          const cfg = await readCatalogSourcesConfigSnapshot(env);
          await replaceCatalogSourcesConfig({
            env, expectedDigest: cfg.digest,
            config: { schemaVersion: 2, sources: [...sources, { id: 'e', type: 'path', primary: false, path: ePath }] },
          });
          await sync('e');
        }
        return resolved;
      }
    }

    const plan = await prepareScopedRecovery('install', ['alpha'], {
      cwd, env, scope: 'project', cliVersion: '1.0.0', catalogOperationContext: full, yes: true,
    }, {}, { catalogReadScope: new DriftAfterSelectorResolveScope({ env }) });
    expect(drifted).toBe(true);
    expect(plan.blockExecution).toBe(true);
    expect(plan.receipt.blockers.map((blocker) => blocker.code)).toContain('operationReviewStale');
    const receipt = await executeScopedRecovery(plan, { yes: true });
    expect(receipt.ok).toBe(false);
    expect(receipt.blockers.map((blocker) => blocker.code)).toContain('operationReviewStale');
    expect((await observeIntent({ scope: 'project', cwd, env })).state).toBe('absent');
    expect(await fs.pathExists(path.join(cwd, '.agents'))).toBe(false);
  });

  it('forwards catalogContextMode in standalone readScopedRecoveryStatus', async () => {
    const { cwd, env, sources, sync } = await setupCatalogPair();
    await sync('d');
    const active = await resolveCatalogOperationContext({ env });
    await addRoot({ scope: 'user', cwd, env }, 'd/beta', active.catalog.sources[1]!.resolution!.logicalIdentity);
    await createDependencyCatalogSnapshotFixture(sources[1]!.path, [{
      name: 'beta',
      configureManifest(manifest) { manifest.platforms = ['generic']; manifest.version = '2.0.0'; },
    }]);
    await sync('d');

    let pinnedVersion: string | undefined;
    await readScopedRecoveryStatus({
      scope: 'user', cwd, env, targets: ['generic'], catalogOperationContext: active, cliVersion: '1.0.0',
      onDemand(demand) { pinnedVersion = demand.roots?.[0]?.plugin?.manifest.version; return undefined; },
    });
    expect(pinnedVersion).toBe('1.0.0');

    let currentVersion: string | undefined;
    await readScopedRecoveryStatus({
      scope: 'user', cwd, env, targets: ['generic'], catalogOperationContext: active, catalogContextMode: 'current', cliVersion: '1.0.0',
      onDemand(demand) { currentVersion = demand.roots?.[0]?.plugin?.manifest.version; return undefined; },
    });
    expect(currentVersion).toBe('2.0.0');
  });

  it('rejects a current-mode catalog context whose store root belongs to another AW_HOME', async () => {
    const { cwd, env, base } = await setupCatalogPair();

    const otherAwHome = path.join(cwd, 'other-aw-home');
    await fs.ensureDir(otherAwHome);
    await fs.copyFile(path.join(env.AW_HOME!, 'catalog-sources.json'), path.join(otherAwHome, 'catalog-sources.json'));
    await fs.copyFile(path.join(env.AW_HOME!, 'catalog-state.json'), path.join(otherAwHome, 'catalog-state.json'));
    const envB = { ...env, AW_HOME: otherAwHome };
    await addRoot({ scope: 'user', cwd, env: envB }, 'ch/alpha', base.catalog.sources[0]!.resolution!.logicalIdentity);

    const demand = await readDemand({
      scope: 'user', cwd, env: envB, catalogOperationContext: base, catalogContextMode: 'current',
    });
    expect(demand.roots?.[0]?.sourceState).toBe('unavailable');

    const status = await readRecoveryStatus({
      context: 'project', cwd, env: envB, catalogOperationContext: base, catalogContextMode: 'current',
      plugins: ['ch/alpha'], targets: ['generic'], cliVersion: '1.0.0',
    });
    expect(status.coverage.requestComplete).toBe(false);
    expect(status.errors).toContainEqual(expect.objectContaining({ code: 'sourceActiveUnavailable', pluginId: 'ch/alpha' }));
  });

  it('rejects reusing CatalogPreparationReadScope across different AW_HOME environments and freezes construction env', async () => {
    const { cwd, env, base } = await setupCatalogPair();
    const mutableEnv: NodeJS.ProcessEnv = { ...env };
    const scopeA = new CatalogPreparationReadScope({ env: mutableEnv });
    await resolvePartialCatalogOperationContext({ env: mutableEnv, sourceIds: ['ch'] }, scopeA);

    const otherAwHome = path.join(cwd, 'other-scope-aw-home');
    await fs.ensureDir(otherAwHome);
    await fs.copyFile(path.join(env.AW_HOME!, 'catalog-sources.json'), path.join(otherAwHome, 'catalog-sources.json'));
    await fs.copyFile(path.join(env.AW_HOME!, 'catalog-state.json'), path.join(otherAwHome, 'catalog-state.json'));
    const envB = { ...env, AW_HOME: otherAwHome };
    await addRoot({ scope: 'user', cwd, env: envB }, 'ch/alpha', base.catalog.sources[0]!.resolution!.logicalIdentity);

    await expect(resolvePartialCatalogOperationContext({ env: envB, sourceIds: ['ch'] }, scopeA))
      .rejects.toMatchObject({ code: 'catalogGenerationIdentityMismatch' });
    await expect(resolveCatalogOperationContext({ env: envB, sourceIds: ['ch'] }, scopeA))
      .rejects.toMatchObject({ code: 'catalogGenerationIdentityMismatch' });
    await expect(scopeA.resolveManifestOnly({ env: envB, sourceIds: ['ch'] }))
      .rejects.toMatchObject({ code: 'catalogGenerationIdentityMismatch' });
    await expect(withResolvedConfigPlugin({
      selector: 'ch/alpha', cliVersion: '1.0.0', env: envB, catalogReadScope: scopeA,
      consume: async ({ pluginId }) => pluginId,
    })).rejects.toMatchObject({ code: 'catalogGenerationIdentityMismatch' });
    await expect(resolvePluginConfigReferencePlugins({
      sourceId: 'ch', env: envB, catalogReadScope: scopeA,
    })).rejects.toMatchObject({ code: 'catalogGenerationIdentityMismatch' });

    const demand = await readDemand({ scope: 'user', cwd, env: envB, catalogReadScope: scopeA });
    expect(demand.errors).toContainEqual(expect.objectContaining({ code: 'catalogReadFailed' }));
    expect(demand.roots?.[0]?.sourceState).toBe('unavailable');

    // Mutating the original env object after construction must neither bypass rejection nor retarget the scope.
    mutableEnv.AW_HOME = otherAwHome;
    await expect(resolvePartialCatalogOperationContext({ env: mutableEnv, sourceIds: ['ch'] }, scopeA))
      .rejects.toMatchObject({ code: 'catalogGenerationIdentityMismatch' });
    const omittedAfterMutation = await scopeA.resolve({ sourceIds: ['ch'] });
    expect(omittedAfterMutation.catalog.sources[0]?.resolution?.rootDir).toContain(env.AW_HOME!);
    const clonedSameHome = await resolvePartialCatalogOperationContext({ env: { ...env }, sourceIds: ['ch'] }, scopeA);
    expect(clonedSameHome.catalog.sources[0]?.resolution?.rootDir).toContain(env.AW_HOME!);

    // Omitting env at construction still snapshots process.env.AW_HOME.
    const previousAwHome = process.env.AW_HOME;
    try {
      process.env.AW_HOME = env.AW_HOME;
      const defaultEnvScope = new CatalogPreparationReadScope({});
      process.env.AW_HOME = otherAwHome;
      await expect(resolvePartialCatalogOperationContext({ env: process.env, sourceIds: ['ch'] }, defaultEnvScope))
        .rejects.toMatchObject({ code: 'catalogGenerationIdentityMismatch' });
      const stillBound = await resolvePartialCatalogOperationContext({ env: { ...env }, sourceIds: ['ch'] }, defaultEnvScope);
      expect(stillBound.catalog.sources[0]?.resolution?.rootDir).toContain(env.AW_HOME!);
    } finally {
      if (previousAwHome === undefined) delete process.env.AW_HOME;
      else process.env.AW_HOME = previousAwHome;
    }
  });

  it('rejects project and user addRequirements against stale historical contexts after Active changes', async () => {
    const { cwd, env, sources, sync, base } = await setupCatalogPair();
    const chDir = sources[0]!.path;
    await fs.remove(chDir);
    await fs.outputFile(path.join(chDir, 'plugins/alpha/tools/serve.mjs'), 'console.log("ok");\n');
    await createDependencyCatalogSnapshotFixture(chDir, [{
      name: 'alpha',
      version: '2.0.0',
      configureManifest(manifest) {
        manifest.kind = 'command';
        delete (manifest as { platforms?: unknown }).platforms;
        manifest.skills = undefined;
        manifest.extensions = undefined;
        manifest.requires = { aw: { capabilities: ['aw.command-plugin.v1', 'aw.managed-commands.v3', 'aw.plugin-manifest.v4'] } };
        manifest.command = normalizePluginCommand({
          sourceDir: './tools', mode: 'static',
          routes: { subcommands: [{ name: 'serve', runner: 'node', entry: 'serve.mjs' }] },
        }, manifest);
      },
    }]);
    await sync('ch');

    await expect(assertProjectCommandScope({
      cwd, env, selectors: ['ch/alpha'], catalogOperationContext: base,
    })).rejects.toThrow('commandPluginUserScopeOnly');

    const projectResult = await addRequirements({
      scope: 'project', cwd, env, selectors: ['ch/alpha'], dryRun: true, catalogOperationContext: base,
    });
    expect(projectResult.changed).toBe(false);
    expect(projectResult.errors).toContainEqual(expect.objectContaining({ code: 'commandPluginUserScopeOnly' }));

    // Exercise addRequirements' own current-mode resolution directly (scope='user' bypasses assertProjectCommandScope).
    await fs.remove(chDir);
    await createDependencyCatalogSnapshotFixture(chDir, [{
      name: 'replaced',
      version: '3.0.0',
      configureManifest(manifest) { manifest.platforms = ['generic']; },
    }]);
    await sync('ch');

    const userResult = await addRequirements({
      scope: 'user', cwd, env, selectors: ['ch/alpha'], dryRun: true, catalogOperationContext: base,
    });
    expect(userResult.changed).toBe(false);
    expect(userResult.errors).toContainEqual(expect.objectContaining({ code: 'pluginUnavailable' }));

    // Actual writes ignore pinned preview mode and always validate against current disk Active.
    const writeResult = await addRequirements({
      scope: 'user', cwd, env, selectors: ['ch/alpha'], dryRun: false, catalogOperationContext: base, catalogContextMode: 'pinned',
    });
    expect(writeResult.changed).toBe(false);
    expect(writeResult.errors).toContainEqual(expect.objectContaining({ code: 'pluginUnavailable' }));
  });
});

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

  // Test Value Gate: a single-source CatalogOperationContext passed to multi-source
  // demand readers must reuse the already-verified source without rescanning it while
  // resolving any missing active sources, preserving partial-unavailable errors and
  // rejecting stale config digests.
  it('reuses a supplied single-source catalog context while resolving missing sources in joint and scoped demand', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    execFileSync('git', ['init', '-q'], { cwd });
    const teamRoot = path.join(cwd, 'team-source');
    const probeRoot = path.join(cwd, 'probe-source');
    const brokenRoot = path.join(cwd, 'broken-source');
    await createDependencyCatalogSnapshotFixture(teamRoot, [{
      name: 'beta',
      configureManifest(manifest) { manifest.platforms = ['generic']; },
    }]);
    await createDependencyCatalogSnapshotFixture(probeRoot, [{
      name: 'alpha',
      configureManifest(manifest) { manifest.platforms = ['generic']; },
    }]);
    await createDependencyCatalogSnapshotFixture(brokenRoot, [{
      name: 'gamma',
      configureManifest(manifest) { manifest.platforms = ['generic']; },
    }]);

    const initial = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [
          { id: 'team', type: 'path', primary: true, path: teamRoot },
          { id: 'probe', type: 'path', primary: false, path: probeRoot },
          { id: 'broken', type: 'path', primary: false, path: brokenRoot },
        ],
      },
      expectedDigest: initial.digest,
      env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    await syncCatalogSourceGeneration({ sourceId: 'probe', cliVersion: '1.0.0', env });

    const teamOnly = await resolveCatalogOperationContext({ sourceIds: ['team'], env });
    const fullBoth = await resolvePartialCatalogOperationContext({ sourceIds: ['team', 'probe'], env });
    const teamSource = teamOnly.catalog.sources[0]!.resolution!;
    const probeSource = fullBoth.catalog.sources.find((entry) => entry.sourceId === 'probe')!.resolution!;
    await addRoot({ scope: 'user', cwd, env }, 'probe/alpha', probeSource.logicalIdentity);
    await addRoot({ scope: 'project', cwd, env }, 'team/beta', teamSource.logicalIdentity);

    const teamManifestPath = path.join(teamSource.rootDir, 'catalog-manifest.json');
    const probeManifestPath = path.join(probeSource.rootDir, 'catalog-manifest.json');
    const jointProbe = await withSandboxFsProbe(layout.rootDir, () => readJointDemand({
      context: 'project', cwd, env, catalogOperationContext: teamOnly,
    }), { includePaths: true });
    const joint = jointProbe.result;
    expect(joint.user.roots).toEqual([expect.objectContaining({ pluginId: 'probe/alpha', sourceState: 'ready', blockers: [] })]);
    expect(joint.project?.roots).toEqual([expect.objectContaining({ pluginId: 'team/beta', sourceState: 'ready', blockers: [] })]);
    const merged = joint.user.catalogOperationContext!;
    expect(joint.project?.catalogOperationContext).toBe(merged);
    expect(merged.generationSetDigest).toBe(fullBoth.generationSetDigest);
    expect(catalogOperationBinding(merged)).toBe(catalogOperationBinding(fullBoth));
    expect(catalogOperationBindingsMatch(selectCatalogOperationContext(merged, ['team']), teamOnly)).toBe(true);
    expect(jointProbe.byPath?.get(teamManifestPath)?.readFile ?? 0).toBe(0);
    expect(jointProbe.byPath?.get(probeManifestPath)?.readFile ?? 0).toBeGreaterThan(0);

    // Single-scope readDemand also fills missing sources without rescanning team.
    await addRoot({ scope: 'user', cwd, env }, 'team/beta', teamSource.logicalIdentity);
    const scopedProbe = await withSandboxFsProbe(layout.rootDir, () => readDemand({
      scope: 'user', cwd, env, catalogOperationContext: teamOnly,
    }), { includePaths: true });
    expect(scopedProbe.result.roots).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'probe/alpha', sourceState: 'ready', blockers: [] }),
      expect.objectContaining({ pluginId: 'team/beta', sourceState: 'ready', blockers: [] }),
    ]));
    expect(scopedProbe.byPath?.get(teamManifestPath)?.readFile ?? 0).toBe(0);
    expect(scopedProbe.byPath?.get(probeManifestPath)?.readFile ?? 0).toBeGreaterThan(0);

    // A configured-but-inactive missing source surfaces sourceActiveUnavailable while keeping team ready.
    await addRoot({ scope: 'user', cwd, env }, 'broken/gamma', 'catalog:broken');
    const withBroken = await readJointDemand({ context: 'project', cwd, env, catalogOperationContext: teamOnly });
    expect(withBroken.user.roots).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'probe/alpha', sourceState: 'ready', blockers: [] }),
      expect.objectContaining({ pluginId: 'team/beta', sourceState: 'ready', blockers: [] }),
      expect.objectContaining({ pluginId: 'broken/gamma', sourceState: 'unavailable', blockers: ['sourceActiveUnavailable'] }),
    ]));
    expect(catalogOperationBinding(withBroken.user.catalogOperationContext)).toBeDefined();

    // After catalog-sources.json changes, a stale base context is discarded instead of mixed across config digests.
    const beforeChange = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [
          { id: 'team', type: 'path', primary: false, path: teamRoot },
          { id: 'probe', type: 'path', primary: true, path: probeRoot },
        ],
      },
      expectedDigest: beforeChange.digest,
      env,
    });
    const afterChange = await readCatalogSourcesConfigSnapshot(env);
    const refreshed = await readJointDemand({ context: 'project', cwd, env, catalogOperationContext: teamOnly });
    expect(refreshed.user.catalogOperationContext?.generationSet.configDigest).toBe(afterChange.digest);
    expect(refreshed.user.catalogOperationContext?.generationSet.primarySourceId).toBe('probe');
    expect(refreshed.project?.roots).toEqual([expect.objectContaining({ pluginId: 'team/beta', sourceState: 'ready', blockers: [] })]);
  });

  // Test Value Gate: config apply selection must pass its verified single-source context to
  // multi-source status observation so the target source is not rehashed while other sources stay visible.
  it('avoids rescanning the verified target source during multi-source config apply selection', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    execFileSync('git', ['init', '-q'], { cwd });
    const teamRoot = path.join(cwd, 'team-cfg-source');
    const probeRoot = path.join(cwd, 'probe-cfg-source');
    await fs.outputFile(path.join(teamRoot, 'plugins/cfg/render.mjs'), 'console.log(JSON.stringify({ version: 3, components: [], omitted: [], unmet: [] }));\n');
    await createDependencyCatalogSnapshotFixture(teamRoot, [{
      name: 'cfg',
      configureManifest(manifest) {
        manifest.platforms = ['opencode'];
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'initial' } } };
        manifest.artifacts = { configKeys: ['mode'], scopes: ['project'] };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      },
    }, {
      name: 'unrelated',
      configureManifest(manifest) { manifest.platforms = ['opencode']; },
    }]);
    await createDependencyCatalogSnapshotFixture(probeRoot, [{
      name: 'alpha',
      configureManifest(manifest) { manifest.platforms = ['opencode']; },
    }]);
    const initial = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [
          { id: 'team', type: 'path', primary: true, path: teamRoot },
          { id: 'probe', type: 'path', primary: false, path: probeRoot },
        ],
      },
      expectedDigest: initial.digest,
      env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    await syncCatalogSourceGeneration({ sourceId: 'probe', cliVersion: '1.0.0', env });
    await writePreferences({ scope: 'user', cwd, env }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['opencode'], exclusions: [],
    });
    const teamOnly = await resolveCatalogOperationContext({ sourceIds: ['team'], env });
    const probeOnly = await resolveCatalogOperationContext({ sourceIds: ['probe'], env });
    const teamSource = teamOnly.catalog.sources[0]!.resolution!;
    const probeSource = probeOnly.catalog.sources[0]!.resolution!;
    await addRoot({ scope: 'user', cwd, env }, 'probe/alpha', probeSource.logicalIdentity);
    await addRoot({ scope: 'project', cwd, env }, 'team/cfg', teamSource.logicalIdentity);

    const unrelatedPayloadPath = path.join(teamSource.rootDir, 'plugins/unrelated/README.md');
    const probeManifestPath = path.join(probeSource.rootDir, 'catalog-manifest.json');
    const probed = await withSandboxFsProbe(layout.rootDir, () => withResolvedCatalogPlugin({
      selector: 'team/cfg', cliVersion: '1.0.0', env, operationContext: teamOnly,
      consume: async ({ plugin }) => {
        const selection = await selectConfigMutationApply({
          cwd, env, cliVersion: '1.0.0', scope: 'project', context: 'project',
          plugin, platform: 'opencode',
          rebuildRuntime: { catalogOperationContext: teamOnly, expectedGenerationSetDigest: teamOnly.generationSetDigest },
        }, { kind: 'patch', updates: { mode: 'updated' } });
        return {
          candidateTargetsUnverified: selection.candidateTargetsUnverified,
          applyTargets: selection.applyTargets,
        };
      },
    }), { includePaths: true });

    expect(probed.result.candidateTargetsUnverified).toBeUndefined();
    expect(probed.result.applyTargets).toEqual([expect.objectContaining({ pluginId: 'team/cfg', platform: 'opencode', scope: 'project' })]);
    expect(probed.byPath?.get(unrelatedPayloadPath)?.readFile ?? 0).toBe(0);
    expect(probed.byPath?.get(probeManifestPath)?.readFile ?? 0).toBeGreaterThan(0);

    // Without a shared read scope the plan needs its own Transport check. The
    // preceding exact-target observation must not add another full source scan.
    const preparation = await withSandboxFsProbe(layout.rootDir, () => withResolvedCatalogPlugin({
      selector: 'team/cfg', cliVersion: '1.0.0', env, operationContext: teamOnly,
      consume: async ({ plugin }) => {
        const prepared = await preparePluginConfigApply({
          cwd, env, cliVersion: '1.0.0', scope: 'project', context: 'project', plugin, platform: 'opencode',
          applyTargets: [{ pluginId: 'team/cfg', pluginName: 'cfg', platform: 'opencode', scope: 'project' }],
          allNativeTargetsLive: false,
          rebuildRuntime: { catalogOperationContext: teamOnly, expectedGenerationSetDigest: teamOnly.generationSetDigest },
        });
        try {
          expect(prepared.plan.receipt.blockers).toEqual([]);
          expect(prepared.retainedLegacyTargets).toEqual([]);
        } finally {
          await disposePluginConfigApply(prepared.plan);
        }
      },
    }), { includePaths: true });
    expect(preparation.byPath?.get(unrelatedPayloadPath)?.readFile).toBe(1);
  });
});
