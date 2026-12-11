import { runCli } from '../../src/index.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery, getNativeTestLayout } from '../helpers/native-execution-fixture.js';
import { describe, beforeEach, expect, it } from 'vitest';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import {
  observePreferences,
  resolvePreferencesPath,
  writePreferences,
  createEmptyPreferences,
} from '../../src/intent/deployment-preferences.js';
import { observeIntent, resolveIntentPath } from '../../src/intent/intent-store.js';
import { setRebuildCommandTestHooksForTests } from '../../src/commands/rebuild-command.js';
import { deriveReceiptRecoveryFrontier } from '../../src/lifecycle/recovery-advisor.js';
import { projectLifecycleResults } from '../../src/commands/public-lifecycle-result.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { createCliExecutionContext } from '../../src/commands/runtime.js';
import { createTuiControllerDependencies } from '../../src/tui/controller-runtime.js';
import { TuiController } from '../../src/tui/controller.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import path from 'node:path';
import fs from 'fs-extra';
import { sanitizeTestDiagnostic } from '../helpers/test-command-diagnostics.js';
import { createCommandTestTiming } from '../helpers/command-timing.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { readCatalogSourcesConfigSnapshot } from '../../src/utils/catalog-sources.js';
import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import {
  readPluginConfigStore,
  setAtomicConfigBeforeRenameHookForTests,
  writePluginConfigStore,
} from '../../src/utils/plugin-config.js';
import type { CatalogSource } from '../../src/types.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { listManagedCommandPackages, syncManagedCommandPackage } from '../../src/utils/managed-command-store.js';
import { normalizeCommandRoutes, normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import { runSafeCli } from '../helpers/cli-runtime.js';

import {
  installFixturePlugin,
  syncFixturePlugin,
  readFixtureRequirements,
  replaceCatalogSourcesConfig,
  readCatalogLogicalIdentity,
  createCodexNativeTestRuntime,
} from '../helpers/write-command-fixture.js';

describe('five namespaced write commands', () => {
  beforeEach(async () => {
    installNativeTestDiscovery();
    await fs.ensureDir(path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, '.git'));
  });

  it('adds a missing dependency when sync --all starts from intent roots', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'upgrade-all-dependency-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf' },
      { name: 'root' },
    ]);
    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] }, expectedDigest: snapshot.digest, env: isolation.env,
    });
    const runtime = {
      env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
    };
    const projectInstall = await installFixturePlugin(['team/root'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, runtime);
    expect(projectInstall.overallState, JSON.stringify(projectInstall.rebuildResults)).toBe('succeeded');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf' },
      { name: 'root', dependencies: ['leaf'] },
    ]);
    await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, impactConfirmed: true,
    });

    const upgraded = await syncFixturePlugin([], {
      cwd: isolation.layout.fixtureCwd, env: isolation.env,
      platform: 'codex', scope: 'project', all: true, interactive: false,
    }, runtime);

    expect(upgraded.overallState, JSON.stringify(upgraded.rebuildResults)).toBe('succeeded');
    expect(upgraded.dependencyPlan?.requestedPluginIds).toEqual(['team/root']);
    expect(upgraded.rebuildResults.map((entry) => entry.target.pluginName)).toEqual(['leaf', 'root']);
    expect(upgraded.dependencyPlan?.targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/leaf', relation: 'dependency', state: 'partial', action: 'reinstall' }),
    ]));
  });

  it('keeps the blocked dependency identity and reason in TUI preparation diagnostics', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
      ...createEmptyPreferences(), targets: ['codex'],
    });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'tui-blocked-dependency-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf', configureManifest: (manifest) => {
        manifest.extensions = { agents: [{
          name: 'leaf-role', description: 'Leaf role.', prompt: 'Use leaf.',
        }] };
      } },
      { name: 'root', dependencies: ['leaf'] },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
      expectedDigest: snapshot.digest, env: isolation.env,
    });
    const layout = await getNativeTestLayout({ platform: 'codex', pluginId: 'team/leaf',
      cwd: isolation.layout.fixtureCwd, env: isolation.env });
    const foreignPath = path.join(layout.supplementRoot!, 'aw-team-leaf-leaf-role.toml');
    await fs.outputFile(foreignPath, 'developer_instructions = "foreign"\n');
    const nativeCliRunner = (await createCodexNativeTestRuntime(isolation)).nativeCliRunner;
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd, env: isolation.env, interactive: false,
      nativeCliRunner,
    }));
    const controller = new TuiController(dependencies);
    const plan = await controller.prepareScopedTask({
      kind: 'recovery', command: 'install', selectors: ['team/root'],
      scope: 'project',
    });
    expect(plan.kind).toBe('recovery');
    expect(plan.plan.receipt.targetResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/root', agent: 'codex', scope: 'project', execution: 'not-run', blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'artifactCollision', pluginId: 'team/leaf' }),
      ]) }),
    ]));
    expect(plan.plan.receipt.targetResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/leaf', agent: 'codex', scope: 'project', execution: 'not-run', blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'artifactCollision' }),
      ]) }),
    ]));
    expect(nativeCliRunner.mock.calls.every(([invocation]) => !invocation.args.includes('plugin')
      || invocation.args.includes('list'))).toBe(true);
    expect(deriveReceiptRecoveryFrontier(plan.plan.receipt).every((step) =>
      step.kind !== 'command' || !step.argv.includes('--force'))).toBe(true);
    expect(await fs.readFile(foreignPath, 'utf8')).toBe('developer_instructions = "foreign"\n');
    await controller.discardScopedPlan(plan);
    controller.dispose();
    const force = () => runCli(['plugin', 'remove', 'team/leaf', '--only', 'outputs', '--scope', 'project', '--target', 'codex',
      '--force', '--yes', '--json'], { cwd: isolation.layout.fixtureCwd, env: isolation.env, nativeCliRunner,
      interactive: false, io: createCapturedCliIo().io });
    await force();
    await expect(fs.readFile(foreignPath, 'utf8')).resolves.toBe('developer_instructions = "foreign"\n');
    await fs.outputFile(foreignPath, '# agent-workflows-owner: {damaged\ndeveloper_instructions = "recoverable"\n');
    expect(await force()).toBe(0);
    await expect(fs.pathExists(foreignPath)).resolves.toBe(false);
  });

  it.each([['user', ['codex']], ['project', ['codex']], ['project', ['codex', 'claude']]] as const)('previews the complete dependency closure for saved machine targets in %s %s', async (scope, platforms) => {
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
      ...createEmptyPreferences(), targets: [...platforms],
    });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'tui-placement-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf' }, { name: 'root', dependencies: ['leaf'] },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
      { id: 'team', type: 'path', primary: true, path: sourceRoot },
    ] }, expectedDigest: snapshot.digest, env: isolation.env });
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd, env: isolation.env, interactive: false,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
    }));
    const controller = new TuiController(dependencies);
    const originalPreferences = await observePreferences({ scope: 'user',
      cwd: isolation.layout.fixtureCwd, env: isolation.env });
    const plan = await controller.prepareScopedTask({ kind: 'recovery', command: 'install',
      selectors: ['team/root'], scope });
    if (plan.kind !== 'recovery') throw new Error('Expected recovery plan');
    expect(plan.plan.receipt.selection).toMatchObject({ agents: [...platforms].sort(), origin: 'preference' });
    expect(plan.plan.receipt.requestedTargets.map(({ pluginId, agent, scope }) =>
      `${pluginId}#${agent}#${scope}`).sort()).toEqual(platforms.flatMap((platform) =>
      ['team/leaf', 'team/root'].map((pluginId) => `${pluginId}#${platform}#${scope}`)).sort());
    expect(await observeIntent({ scope, cwd: isolation.layout.fixtureCwd, env: isolation.env }))
      .toMatchObject({ state: 'absent' });
    expect(await observePreferences({ scope, cwd: isolation.layout.fixtureCwd, env: isolation.env }))
      .toEqual(originalPreferences);
    await controller.discardScopedPlan(plan);
    controller.dispose();
  });

  it.each(['save', 'cancel', 'stale', 'write-failure'] as const)(
    'preserves machine preferences across a reviewed TUI install %s', async (outcome) => {
    const isolation = getCurrentSourceTestIsolation();
    const location = { scope: 'project' as const, cwd: isolation.layout.fixtureCwd, env: isolation.env };
    const sourceRoot = path.join(location.cwd, 'tui-save-placement-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf' }, { name: 'root', dependencies: ['leaf'] },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(location.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
      { id: 'team', type: 'path', primary: true, path: sourceRoot },
    ] }, expectedDigest: snapshot.digest, env: location.env });
    const retainedExclusion = { plugin: 'other/retained', target: 'claude' as const };
    await writePreferences(location, { ...createEmptyPreferences(), targets: ['codex'],
      exclusions: [retainedExclusion] });
    const prefsPath = await resolvePreferencesPath(location);
    expect(await resolvePreferencesPath({ ...location, scope: 'user' })).toBe(prefsPath);
    const original = await fs.readFile(prefsPath);
    const intentPath = await resolveIntentPath(location);
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      ...location, interactive: false,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
    }));
    const controller = new TuiController(dependencies);
    const plan = await controller.prepareScopedTask({ kind: 'recovery', command: 'install',
      selectors: ['team/root'], scope: 'project' });
    if (plan.kind !== 'recovery') throw new Error('Expected recovery plan');
    expect(plan.plan.plannedImpact.preferences).toBe(false);
    expect(plan.plan.receipt.selection).toMatchObject({ agents: ['codex'], origin: 'preference' });
    expect(await fs.readFile(prefsPath)).toEqual(original);
    expect(await observeIntent(location)).toMatchObject({ state: 'absent' });
    if (outcome === 'cancel') {
      await controller.discardScopedPlan(plan);
      expect(await observeIntent(location)).toMatchObject({ state: 'absent' });
    } else {
      if (outcome === 'stale') await fs.appendFile(prefsPath, '\n');
      if (outcome === 'write-failure') setAtomicConfigBeforeRenameHookForTests(async (filePath) => {
        if (filePath === intentPath) throw new Error('fixtureIntentWriteFailure');
      });
      if (outcome === 'write-failure') {
        try {
          await expect(controller.executeScopedTask(plan)).rejects.toThrow('fixtureIntentWriteFailure');
        } finally {
          setAtomicConfigBeforeRenameHookForTests(undefined);
        }
        expect(await observeIntent(location)).toMatchObject({ state: 'absent' });
      } else {
        const result = await controller.executeScopedTask(plan);
        if (result.kind !== 'recovery') throw new Error('Expected recovery receipt');
        if (outcome === 'stale') {
          expect(result.receipt).toMatchObject({ declarationChanged: false, preferencesChanged: false,
            outputsMayHaveChanged: false, blockers: [expect.objectContaining({ code: 'operationReviewStale' })] });
          expect(await observeIntent(location)).toMatchObject({ state: 'absent' });
        } else {
          expect(result.receipt).toMatchObject({ ok: true, declarationChanged: true, preferencesChanged: false });
          expect(await observeIntent(location)).toMatchObject({ state: 'valid', value: {
            roots: [{ pluginId: 'team/root' }],
          } });
          expect(await observePreferences(location)).toMatchObject({ state: 'valid', value: {
            schemaVersion: 2, targets: ['codex'], exclusions: [retainedExclusion],
          } });
        }
      }
    }
    expect(await fs.readFile(prefsPath)).toEqual(outcome === 'stale'
      ? Buffer.from(original.toString() + '\n') : original);
    if (outcome !== 'save') expect(await fs.pathExists(path.join(location.cwd, '.codex'))).toBe(false);
    controller.dispose();
  });

  it('executes dependency installation through the reviewed TUI backend', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
      ...createEmptyPreferences(), targets: ['codex'],
    });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'tui-dependency-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf' },
      { name: 'root', dependencies: ['leaf'] },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
      interactive: false,
    }));
    const plan = await dependencies.prepareScopedTask({
      kind: 'recovery', command: 'install', selectors: ['team/root'],
      scope: 'project',
    }, new AbortController().signal);
    expect(plan.kind).toBe('recovery');
    const result = await dependencies.executeScopedTask(plan);
    expect(result).toMatchObject({ kind: 'recovery', receipt: { ok: true } });
    if (result.kind !== 'recovery') throw new Error('Expected recovery receipt.');
    const { nodeResults, rootResults } = projectLifecycleResults(result.receipt);
    expect(nodeResults).toEqual([expect.objectContaining({
      pluginId: 'team/leaf', target: 'codex', scope: 'project', execution: 'applied',
      requiredBy: ['team/root'], blockerCodes: [],
    }), expect.objectContaining({ pluginId: 'team/root', execution: 'applied' })]);
    expect(rootResults.find((root) => root.pluginId === 'team/root')?.dependencies).toEqual([
      expect.objectContaining({ kind: 'bound', pluginId: 'team/leaf', providerScope: 'project' }),
    ]);
  });

  it('fails closed before a dependency write when the operation plan no longer matches', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'tui-dependency-plan-stale-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf' },
      { name: 'root', dependencies: ['leaf'] },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const runtime = {
      env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
    };
    const preview = await installFixturePlugin(['team/root'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, { ...runtime, previewOperationPlan: true });
    const stalePlan = {
      ...preview.dependencyPlan!,
      resolvedPluginIds: ['team/root'],
    };

    const result = await installFixturePlugin(['team/root'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, { ...runtime, expectedPlanFingerprint: 'sha256:stale' });

    expect(result.overallState).toBe('failed');
    expect(result.targetResults).toEqual([
      expect.objectContaining({ errorCode: 'operationPlanStale', state: 'failed' }),
      expect.objectContaining({ errorCode: 'operationPlanStale', state: 'failed' }),
    ]);
    await expect(fs.pathExists(path.join(isolation.layout.fixtureCwd, '.codex', 'config.toml')))
      .resolves.toBe(false);
  });

  it('runs TUI project install and cleanup while retaining the declared root', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
      ...createEmptyPreferences(), targets: ['codex'],
    });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'tui-inventory-owner-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [{ name: 'demo' }]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
      interactive: false,
    }));
    const installPlan = await dependencies.prepareScopedTask!({
      kind: 'recovery', scope: 'project', command: 'install', selectors: ['team/demo'],
    }, new AbortController().signal);
    const installed = await dependencies.executeScopedTask!(installPlan);
    expect(installed).toMatchObject({ kind: 'recovery', receipt: { ok: true } });
    const cleanupPlan = await dependencies.prepareScopedTask!({
      kind: 'recovery', scope: 'project', command: 'cleanup', selectors: ['team/demo'],
    }, new AbortController().signal);
    const cleaned = await dependencies.executeScopedTask!(cleanupPlan);
    expect(cleaned).toMatchObject({ kind: 'recovery', receipt: { ok: true } });
    await expect(readFixtureRequirements({ scope: 'project', cwd: isolation.layout.fixtureCwd, env: isolation.env }))
      .resolves.toMatchObject({ roots: [{ pluginId: 'team/demo' }] });
  });

  it('rejects a stale TUI recovery plan before changing an already advanced target', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
      ...createEmptyPreferences(), targets: ['codex'],
    });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'tui-inventory-stale-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [{ name: 'demo' }]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const context = createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
      interactive: false,
    });
    const dependencies = createTuiControllerDependencies(context);
    const plan = await dependencies.prepareScopedTask!({
      kind: 'recovery', scope: 'project', command: 'install', selectors: ['team/demo'],
    }, new AbortController().signal);
    await expect(installFixturePlugin(['team/demo'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, context)).resolves.toMatchObject({ overallState: 'succeeded' });
    const targetPath = path.join(isolation.layout.fixtureCwd, '.codex', 'config.toml');
    const before = await fs.readFile(targetPath, 'utf8');
    const beforeMtime = (await fs.stat(targetPath)).mtimeMs;
    await expect(dependencies.executeScopedTask!(plan)).resolves.toMatchObject({
      kind: 'recovery', receipt: {
        ok: false, outputsMayHaveChanged: false,
        blockers: [expect.objectContaining({ code: 'operationReviewStale' })],
      },
    });
    await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe(before);
    await expect(fs.stat(targetPath)).resolves.toMatchObject({ mtimeMs: beforeMtime });
  });

  it('reviews exact force cleanup through the real controller and rejects changed output evidence', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const location = { scope: 'project' as const, cwd: isolation.layout.fixtureCwd, env: isolation.env };
    const sourceRoot = path.join(location.cwd, 'tui-force-owned-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [{ name: 'demo', configureManifest: (manifest) => {
      manifest.extensions = { agents: [{ name: 'reviewer', description: 'Review.', prompt: 'Review changes.' }] };
    } }]);
    const snapshot = await readCatalogSourcesConfigSnapshot(location.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
      { id: 'team', type: 'path', primary: true, path: sourceRoot },
    ] }, expectedDigest: snapshot.digest, env: location.env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: location.env });
    const context = createCliExecutionContext({ ...location, interactive: false,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner });
    const dependencies = createTuiControllerDependencies(context);
    const controller = new TuiController(dependencies);
    const agentPath = path.join(location.cwd, '.codex', 'agents', 'aw-team-demo-reviewer.toml');
    const foreignPath = path.join(location.cwd, '.codex', 'agents', 'foreign.toml');
    await fs.outputFile(agentPath, '# agent-workflows-owner: {invalid\nowned damaged output\n');
    await fs.outputFile(foreignPath, 'foreign bytes\n');
    const original = await fs.readFile(agentPath);
    const candidate = await controller.getForceCleanupCandidate('team/demo', 'codex', 'project');
    expect(candidate).toMatchObject({ pluginId: 'team/demo', platform: 'codex', scope: 'project', actionCount: 1 });
    const cancelled = await controller.startForceCleanupReview(candidate!);
    expect(cancelled.kind).toBe('recovery');
    await controller.discardScopedPlan(cancelled);
    expect(await fs.readFile(agentPath)).toEqual(original);
    const stale = await controller.startForceCleanupReview(candidate!);
    await fs.appendFile(agentPath, 'changed\n');
    expect(await controller.executeScopedTask(stale)).toMatchObject({ kind: 'recovery', receipt: {
      ok: false, outputsMayHaveChanged: false, blockers: expect.arrayContaining([expect.objectContaining({ code: 'operationReviewStale' })]),
    } });
    expect(await fs.readFile(agentPath, 'utf8')).toBe(original.toString() + 'changed\n');
    const reviewed = await controller.startForceCleanupReview(candidate!);
    if (reviewed.kind !== 'recovery') throw new Error('Expected recovery plan');
    expect(reviewed.plan.receipt.requestedTargets).toEqual([
      expect.objectContaining({ pluginId: 'team/demo', agent: 'codex', scope: 'project' }),
    ]);
    const result = await controller.executeScopedTask(reviewed);
    expect(result).toMatchObject({ kind: 'recovery', receipt: { declarationChanged: false, preferencesChanged: false } });
    expect(await fs.pathExists(agentPath)).toBe(false);
    expect(await fs.readFile(foreignPath, 'utf8')).toBe('foreign bytes\n');
    expect(await observeIntent(location)).toMatchObject({ state: 'absent' });
    controller.dispose();
  });

  it('does not offer shared-only force cleanup without an Intent change or exact path', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'tui-force-cleanup-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf' },
      { name: 'root', dependencies: ['leaf'] },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const context = createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
      interactive: false,
    });
    await expect(installFixturePlugin(['team/root'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, context)).resolves.toMatchObject({ overallState: 'succeeded' });
    const dependencies = createTuiControllerDependencies(context);
    const controller = new TuiController(dependencies);
    await controller.load();
    await expect(controller.getForceCleanupCandidate('team/leaf', 'codex', 'project'))
      .resolves.toBeUndefined();
    controller.dispose();
    const status = await readRecoveryStatus({
      cwd: isolation.layout.fixtureCwd, env: isolation.env,
      cliVersion: '1.0.0', targets: ['codex'], scope: 'project', nativeCliRunner: context.nativeCliRunner,
    });
    expect(status.observedTargets).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/root', agent: 'codex', scope: 'project', content: 'satisfied', observation: 'verified' }),
    ]));
  });

  it.each(['path', 'git'] as const)(
    'blocks a reviewed %s source update at locked evidence capture without writes',
    async (provider) => {
      const isolation = getCurrentSourceTestIsolation();
      await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
        ...createEmptyPreferences(), targets: ['codex'],
      });
      const workRoot = path.join(isolation.layout.fixtureCwd, `tui-${provider}-review-work`);
      const sourceRoot = provider === 'git' ? path.join(workRoot, 'catalog') : workRoot;
      await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'review A\n', (manifest) => {
        manifest.platforms = ['codex'];
        manifest.extensions = { instructions: [{ name: 'review', title: 'Review',
          content: 'Review source content.', coverage: ['main'] }] };
      });
      let source: CatalogSource;
      if (provider === 'git') {
        const remote = path.join(isolation.layout.fixtureCwd, 'tui-review-remote.git');
        await git(workRoot, ['init', '--initial-branch=main']);
        await git(workRoot, ['config', 'user.email', 'test@example.test']);
        await git(workRoot, ['config', 'user.name', 'AW Test']);
        await git(workRoot, ['add', '.']);
        await git(workRoot, ['-c', 'commit.gpgSign=false', 'commit', '-m', 'review A']);
        await git(isolation.layout.fixtureCwd, ['clone', '--bare', workRoot, remote]);
        source = {
          id: 'team', type: 'git', primary: true, url: remote, subdir: 'catalog',
          refPolicy: { type: 'explicit', ref: 'refs/heads/main' },
        };
      } else {
        source = { id: 'team', type: 'path', primary: true, path: sourceRoot };
      }
      const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
      await replaceCatalogSourcesConfig({
        config: { schemaVersion: 2, sources: [source] },
        expectedDigest: snapshot.digest,
        env: isolation.env,
      });
      await syncCatalogSourceGeneration({
        sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
      });
      const dependencies = createTuiControllerDependencies(createCliExecutionContext({
        cwd: isolation.layout.fixtureCwd,
        env: isolation.env,
        nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
        interactive: false,
      }));
      const plan = await dependencies.prepareScopedTask!({
        kind: 'recovery', scope: 'project', command: 'install', selectors: ['team/demo'],
        }, new AbortController().signal);
      await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'review B\n', (manifest) => {
        manifest.platforms = ['codex'];
        manifest.extensions = { instructions: [{ name: 'review', title: 'Review',
          content: 'Review source content.', coverage: ['main'] }] };
      });
      if (provider === 'git') {
        const manifestPath = path.join(sourceRoot, 'catalog-manifest.json');
        const manifest = await fs.readJson(manifestPath);
        manifest.catalogVersion = '2.0.0';
        await fs.writeJson(manifestPath, manifest, { spaces: 2 });
        await git(workRoot, ['add', '.']);
        await git(workRoot, ['-c', 'commit.gpgSign=false', 'commit', '-m', 'review B']);
        await git(workRoot, ['push', source.url, 'HEAD:refs/heads/main']);
      }
    await syncCatalogSourceGeneration({
        sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
      });
      await expect(dependencies.executeScopedTask!(plan)).resolves.toMatchObject({
        kind: 'recovery', receipt: {
          ok: false, outputsMayHaveChanged: false,
          blockers: [expect.objectContaining({ code: 'operationReviewStale' })],
        },
      });
      await expect(fs.pathExists(path.join(isolation.layout.fixtureCwd, '.codex', 'config.toml')))
        .resolves.toBe(false);
    },
  );

  it('returns a new Review before plugin or config writes when actual source evidence advances', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
      ...createEmptyPreferences(), targets: ['codex'],
    });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'tui-actual-source-review');
    const writeSource = async (content: string): Promise<void> => createCatalogSnapshotFixture(
      sourceRoot,
      'demo',
      [],
      `${content}\n`,
      (manifest) => {
        manifest.platforms = ['codex'];
        manifest.extensions = {
          instructions: [{ name: 'review', title: 'Review', content, coverage: ['main'] }],
        };
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', title: 'Mode' } } };
      },
    );
    await writeSource('review B');
    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const logicalIdentity = await readCatalogLogicalIdentity(sourceRoot);
    const context = createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
      interactive: false,
    });
    const executeWithSourceAdvance = async (
      intent: Parameters<TuiController['buildOperationReview']>[0],
    ) => {
      await writeSource('review B');
    await syncCatalogSourceGeneration({
        sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
      });
      const controller = new TuiController(createTuiControllerDependencies(context));
      await controller.load();
      const review = await controller.buildOperationReview(intent);
      await writeSource('actual C');
    await syncCatalogSourceGeneration({
        sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
      });
      try {
        return await controller.executeOperation(review.reviewToken);
      } finally {
        controller.dispose();
      }
    };

    await writeSource('review B');
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
    const dependencies = createTuiControllerDependencies(context);
    const plan = await dependencies.prepareScopedTask!({
      kind: 'recovery', scope: 'project', command: 'install', selectors: ['team/demo'],
    }, new AbortController().signal);
    await writeSource('actual C');
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
    await expect(dependencies.executeScopedTask!(plan)).resolves.toMatchObject({
      kind: 'recovery', receipt: {
        ok: false, outputsMayHaveChanged: false,
        blockers: [expect.objectContaining({ code: 'operationReviewStale' })],
      },
    });
    await expect(fs.pathExists(path.join(isolation.layout.fixtureCwd, '.codex', 'config.toml')))
      .resolves.toBe(false);

    const saveResult = await executeWithSourceAdvance({
      kind: 'configSave', pluginId: 'team/demo', scope: 'user', context: 'project',
      updates: { mode: 'strict' },
    });
    expect(saveResult).toMatchObject({ state: 'stale', review: { title: '保存插件设置' } });
    await expect(readPluginConfigStore({
      sourceId: 'team', sourceIdentity, logicalIdentity,
      pluginName: 'demo', scope: 'user',
      cwd: isolation.layout.fixtureCwd, env: isolation.env,
    })).resolves.toMatchObject({ exists: false });

    await writePluginConfigStore({
      sourceId: 'team', sourceIdentity, logicalIdentity,
      pluginName: 'demo', scope: 'user',
      cwd: isolation.layout.fixtureCwd, env: isolation.env, values: { mode: 'preserved' },
    });
    const resetResult = await executeWithSourceAdvance({
      kind: 'configReset', pluginId: 'team/demo', scope: 'user', context: 'project',
    });
    expect(resetResult).toMatchObject({ state: 'stale', review: { title: '重置插件设置' } });
    await expect(readPluginConfigStore({
      sourceId: 'team', sourceIdentity, logicalIdentity,
      pluginName: 'demo', scope: 'user',
      cwd: isolation.layout.fixtureCwd, env: isolation.env,
    })).resolves.toMatchObject({ exists: true, values: { mode: 'preserved' } });
  });

  it('projects dynamic config and saves or resets it only through the real Controller review bridge', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'review-config-source');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
      manifest.config = {
        schemaVersion: 5,
        fields: {
          level: {
            type: 'string',
            title: '审查级别',
            choices: {
              allowCustom: false,
              presets: [
                { id: 'fast', title: '快速', value: 'fast' },
                { id: 'strict', title: '严格', value: 'strict', recommended: true },
              ],
            },
          },
          count: { type: 'number', validation: { minimum: 1, maximum: 10 }, title: '重试次数' },
          token: { type: 'string', sensitive: true, title: '令牌' },
          rules: { type: 'string', title: '规则文件' },
        },
        presentation: {
          groups: [{ id: 'basic', title: '基本设置', fields: ['level', 'count', 'token', 'rules'] }],
        },
      };
    });
    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
      interactive: false,
    }));
    const page = await dependencies.getConfigPage!(
      'team/demo',
      { scope: 'user', projectLayer: 'shared' },
      new AbortController().signal,
    );
    expect(page.groups).toEqual([
      expect.objectContaining({
        title: '基本设置',
        fields: expect.arrayContaining([
          expect.objectContaining({
            key: 'level',
            choices: expect.arrayContaining([
              expect.objectContaining({ id: 'fast', title: '快速', value: 'fast' }),
              expect.objectContaining({ id: 'strict', title: '严格', value: 'strict', recommended: true }),
            ]),
          }),
          expect.objectContaining({ key: 'count', min: 1, max: 10 }),
          expect.objectContaining({ key: 'token', sensitive: true }),
        ]),
      }),
    ]);
    expect(page.presets).toEqual([]);

    const controller = new TuiController(dependencies);
    await controller.load();
    const save = await controller.buildOperationReview({
      kind: 'configSave',
      pluginId: 'team/demo',
      scope: 'user',
      projectLayer: 'shared',
      updates: { level: 'strict', count: '7', token: 'sk-private' },
      sensitiveKeys: ['token'],
    });
    expect(JSON.stringify(save)).not.toContain('sk-private');
    await expect(controller.executeOperation(save.reviewToken)).resolves.toMatchObject({ state: 'succeeded' });

    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    await expect(readPluginConfigStore({
      sourceId: 'team',
      sourceIdentity,
      pluginName: 'demo',
      scope: 'user',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
    })).resolves.toMatchObject({ exists: true, values: { level: 'strict', count: 7, token: 'sk-private' } });

    await expect(controller.buildOperationReview({
      kind: 'configSave',
      pluginId: 'team/demo',
      scope: 'user',
      projectLayer: 'shared',
      updates: { count: 99 },
    })).rejects.toThrow('操作未建立。请检查当前设置后重试。');

    const unavailableRoot = `${sourceRoot}-unavailable`;
    await fs.move(sourceRoot, unavailableRoot);
    const availability = await controller.getConfigResetAvailability(
      'team/demo',
      { scope: 'user', projectLayer: 'shared' },
    );
    expect(availability).toMatchObject({
      exists: true,
      sourceIdentityPresent: true,
      sourceIdentity: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    });
    expect(JSON.stringify(availability)).not.toContain('sk-private');
    expect(JSON.stringify(availability)).not.toContain(sourceRoot);

    await expect(controller.buildOperationReview({
      kind: 'configReset',
      pluginId: 'team/demo',
      scope: 'user',
      projectLayer: 'shared',
    })).resolves.toMatchObject({ title: '重置插件设置' });
    await expect(readPluginConfigStore({
      sourceId: 'team',
      sourceIdentity,
      pluginName: 'demo',
      scope: 'user',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
    })).resolves.toMatchObject({
      exists: true,
      values: { level: 'strict', count: 7, token: 'sk-private' },
    });

    await fs.move(unavailableRoot, sourceRoot);
    const restoredSave = await controller.buildOperationReview({
      kind: 'configSave', pluginId: 'team/demo', scope: 'user', projectLayer: 'shared', updates: { level: 'fast' },
    });
    await expect(controller.executeOperation(restoredSave.reviewToken)).resolves.toMatchObject({ state: 'succeeded' });
    const onlineReset = await controller.buildOperationReview({
      kind: 'configReset', pluginId: 'team/demo', scope: 'user', projectLayer: 'shared',
    });
    await expect(controller.executeOperation(onlineReset.reviewToken)).resolves.toMatchObject({ state: 'succeeded' });
    controller.dispose();
  });

  it('executes a real dual-platform TUI write under one complete locked review', async (test) => {
    const timing = createCommandTestTiming(test);
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
      ...createEmptyPreferences(), targets: ['codex', 'claude'],
    });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'review-both-source');
    const pluginRoot = path.join(sourceRoot, 'plugins', 'demo');
    await fs.outputFile(path.join(pluginRoot, 'scripts', 'render.mjs'), [
      'import { readFile } from "node:fs/promises";',
      'const context = JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'const files = { "SKILL.md": "---\\nname: review\\ndescription: Review.\\n---\\n", "README.md": "Review.\\n" };',
      'if (context.platform === "codex") files["agents/openai.yaml"] = "policy:\\n  allow_implicit_invocation: true\\n";',
      'console.log(JSON.stringify({ version: 3, omitted: [], unmet: [], components: context.allowedOutputKinds.includes("skill") ? [{',
      '  id: `${context.platform}-review`, kind: "skill", name: "review",',

      '  content: { files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, { text }])) }',
      '}] : [] }));',
    ].join('\n'));
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
      manifest.platforms = ['codex', 'claude'];
      manifest.scripts = {
        artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } },
      };
      manifest.artifacts = { configKeys: [] };
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', title: '模式' } } };
    });
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }],
      },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const codex = await createCodexNativeTestRuntime(isolation);
    const claude = await createClaudeNativeTestRuntime(isolation);
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      nativeCliRunner: (invocation) => claude.isClaudeInvocation(invocation)
        ? claude.nativeCliRunner(invocation) : codex.nativeCliRunner(invocation),
      interactive: false,
    }));

    await fs.ensureDir(path.join(isolation.layout.fixtureCwd, '.git'));
    const request = { kind: 'recovery' as const, command: 'install' as const,
      scope: 'project' as const, selectors: ['team/demo'] };
    const installPlan = await timing.measure('review', 'prepare install', () =>
      dependencies.prepareScopedTask!(request, new AbortController().signal));
    expect(installPlan).toMatchObject({ kind: 'recovery', scope: 'project' });
    if (installPlan.kind !== 'recovery') throw new Error('Expected recovery plan.');
    expect(installPlan.plan.receipt.requestedTargets.map((target) => target.agent))
      .toEqual(['claude', 'codex']);
    const installed = await timing.measure('command', 'install', () => dependencies.executeScopedTask!(installPlan));
    expect(installed).toMatchObject({ kind: 'recovery',
      receipt: { scope: 'project', command: 'install', ok: true } });
    if (installed.kind !== 'recovery') throw new Error('Expected recovery receipt.');
    expect(installed.receipt.targetResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/demo', agent: 'codex', scope: 'project' }),
      expect.objectContaining({ pluginId: 'team/demo', agent: 'claude', scope: 'project' }),
    ]));
    expect(installed.receipt.targetResults.flatMap((target) =>
      target.blockers.map((blocker) => blocker.code))).not.toContain('operationReviewStale');

    const reinstallRequest = { ...request, command: 'reinstall' as const };
    const failedPlan = await timing.measure('review', 'prepare cleanup failure', () =>
      dependencies.prepareScopedTask!(reinstallRequest, new AbortController().signal));
    setRebuildCommandTestHooksForTests({
      async afterTargetBuilt() {
        throw new Error('durableCleanupFailed: retained backup cleanup failed');
      },
    });
    try {
      const outcome = await timing.measure('command', 'injected cleanup failure', () =>
        dependencies.executeScopedTask!(failedPlan));
      expect(outcome).toMatchObject({ kind: 'recovery',
        receipt: { scope: 'project', command: 'reinstall', ok: false } });
      if (outcome.kind !== 'recovery') throw new Error('Expected recovery receipt.');
      expect(outcome.receipt.targetResults.map((target) => target.agent))
        .toEqual(expect.arrayContaining(['codex', 'claude']));
    } finally {
      setRebuildCommandTestHooksForTests(undefined);
    }
    const configIntent = {
      kind: 'configSave', pluginId: 'team/demo', scope: 'user', context: 'project',
      updates: { mode: 'strict' },
    } as const;
    const reinstallPlan = await timing.measure('review', 'prepare concurrent reinstall', () =>
      dependencies.prepareScopedTask!(reinstallRequest, new AbortController().signal));
    const configController = new TuiController(dependencies);
    test.onTestFinished(() => configController.dispose());
    await timing.measure('review', 'load config controller', () => configController.load());
    const configReview = await timing.measure('review', 'prepare config', () =>
      configController.buildOperationReview(configIntent));
    // Await both writers before fixture cleanup; the test deadline still catches deadlocks.
    const concurrentResults = await timing.measure('command', 'concurrent reinstall and config', () => Promise.allSettled([
      dependencies.executeScopedTask!(reinstallPlan),
      configController.executeOperation(configReview.reviewToken),
    ]));
    const safeMessage = (message: string) => sanitizeTestDiagnostic(message, isolation.env).slice(0, 1000);
    const rejection = (result: PromiseSettledResult<unknown>) => result.status === 'rejected' ? {
      code: typeof result.reason?.code === 'string' ? safeMessage(result.reason.code) : undefined,
      message: safeMessage(result.reason instanceof Error ? result.reason.message : String(result.reason)),
    } : undefined;
    const reinstallReceipt = concurrentResults[0].status === 'fulfilled'
      && concurrentResults[0].value.kind === 'recovery' ? concurrentResults[0].value.receipt : undefined;
    const configResult = concurrentResults[1].status === 'fulfilled' ? concurrentResults[1].value : undefined;
    const configDiagnostics = configResult?.operationRecordId
      ? configController.getOperationDiagnostic(configResult.operationRecordId)?.diagnostics : undefined;
    console.log('AW_TEST_RESULT', JSON.stringify({
      test: test.task.name,
      reinstall: {
        status: concurrentResults[0].status,
        ok: reinstallReceipt?.ok,
        blockers: reinstallReceipt?.blockers.map(({ code }) => code),
        errors: reinstallReceipt?.errors.map(({ code, message }) => ({ code, message: safeMessage(message) })),
        rejection: rejection(concurrentResults[0]),
      },
      configSave: {
        status: concurrentResults[1].status,
        state: configResult?.state,
        code: configResult && 'code' in configResult ? configResult.code : undefined,
        message: configResult && 'message' in configResult ? safeMessage(configResult.message) : undefined,
        summaryCode: configResult && 'summary' in configResult ? configResult.summary?.code : undefined,
        effects: configResult?.effects,
        diagnostics: configDiagnostics?.map(({ code, stage, safeMessage: message }) => ({ code, stage, message: safeMessage(message) })),
        rejection: rejection(concurrentResults[1]),
      },
    }));
    if (concurrentResults[0].status === 'rejected') {
      expect(concurrentResults[0].reason).toMatchObject({ code: 'operationReviewStale' });
    } else {
      expect(concurrentResults[0].value).toMatchObject({ kind: 'recovery',
        receipt: { scope: 'project', command: 'reinstall' } });
    }
    if (concurrentResults[1].status === 'rejected') {
      expect(concurrentResults[1].reason).toMatchObject({ code: 'operationReviewStale' });
    } else {
      expect(concurrentResults[1].value.state).toMatch(/succeeded|stale/);
      if (concurrentResults[1].value.state === 'succeeded') {
        const logicalIdentity = await readCatalogLogicalIdentity(sourceRoot);
        await expect(readPluginConfigStore({
          sourceId: 'team',
          sourceIdentity: (await calculateCatalogSourceIdentity({
            id: 'team', type: 'path', primary: true, path: sourceRoot,
          })),
          logicalIdentity, pluginName: 'demo', scope: 'user',
          cwd: isolation.layout.fixtureCwd, env: isolation.env,
        })).resolves.toMatchObject({ values: { mode: 'strict' } });
      }
    }
  }, ['darwin', 'win32'].includes(process.platform) ? 30_000 : 15_000);

  it('rejects a reviewed User install after concurrent Project demand changes without touching output', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, {
      ...createEmptyPreferences(), targets: ['codex'],
    });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'review-scope-source');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
      manifest.platforms = ['codex'];
      manifest.extensions = {
        instructions: [{ name: 'review', title: 'Review', content: 'scope evidence', coverage: ['main'] }],
        agents: [{ name: 'reviewer', description: 'Review.', prompt: 'scope evidence' }],
      };
    });
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }],
      },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const nativeCliRunner = (await createCodexNativeTestRuntime(isolation)).nativeCliRunner;
    await fs.ensureDir(path.join(isolation.layout.fixtureCwd, '.git'));

    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd, env: isolation.env, nativeCliRunner, interactive: false,
    }));
    const request = { kind: 'recovery' as const, command: 'install' as const,
      scope: 'user' as const, selectors: ['team/demo'] };
    const review = await dependencies.prepareScopedTask!(request, new AbortController().signal);
    expect(review).toMatchObject({ kind: 'recovery', scope: 'user' });
    const concurrent = await installFixturePlugin(['team/demo'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, { env: isolation.env, nativeCliRunner });
    expect(concurrent.overallState).toBe('succeeded');
    const projectIntent = await readFixtureRequirements({ scope: 'project',
      cwd: isolation.layout.fixtureCwd, env: isolation.env });
    const projectAgentPath = path.join(isolation.layout.fixtureCwd, '.codex', 'agents', 'aw-team-demo-reviewer.toml');
    const projectConfigPath = path.join(isolation.layout.fixtureCwd, '.codex', 'config.toml');
    const projectAgent = await fs.readFile(projectAgentPath);
    const projectConfig = await fs.readFile(projectConfigPath);

    const result = await dependencies.executeScopedTask!(review);
    expect(result).toMatchObject({ kind: 'recovery', receipt: {
      scope: 'user', ok: false, declarationChanged: false, outputsMayHaveChanged: false,
      blockers: [expect.objectContaining({ code: 'operationReviewStale' })],
    } });
    await expect(fs.pathExists(path.join(isolation.env.CODEX_HOME!, 'agents', 'aw-team-demo-reviewer.toml')))
      .resolves.toBe(false);
    await expect(observeIntent({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }))
      .resolves.toMatchObject({ state: 'absent' });
    await expect(readFixtureRequirements({ scope: 'project',
      cwd: isolation.layout.fixtureCwd, env: isolation.env })).resolves.toEqual(projectIntent);
    await expect(fs.readFile(projectAgentPath)).resolves.toEqual(projectAgent);
    await expect(fs.readFile(projectConfigPath)).resolves.toEqual(projectConfig);
  });

  it('reviews and executes I03 partial removal through the real TUI write bridge', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'review-partial-remove-source');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
      manifest.platforms = ['codex'];
      manifest.extensions = {
        instructions: [{ name: 'review', title: 'Review', content: 'Review changes.', coverage: ['main'] }],
        agents: [{ name: 'reviewer', description: 'Review.', prompt: 'Review changes.' }],
      };
    });
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const nativeCliRunner = (await createCodexNativeTestRuntime(isolation)).nativeCliRunner;
    await expect(installFixturePlugin(['team/demo'], {
      cwd: isolation.layout.fixtureCwd,
      platform: 'codex',
      scope: 'project',
    }, { env: isolation.env, nativeCliRunner })).resolves.toMatchObject({ overallState: 'succeeded' });
    const agentPath = path.join(isolation.layout.fixtureCwd, '.codex', 'agents', 'aw-team-demo-reviewer.toml');
    await expect(fs.pathExists(agentPath)).resolves.toBe(true);
    await fs.remove(agentPath);
    const foreignPath = path.join(path.dirname(agentPath), 'foreign.toml');
    await fs.outputFile(foreignPath, 'foreign bytes\n');
    const controller = new TuiController(createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd, env: isolation.env, nativeCliRunner, interactive: false,
    })));
    await controller.load();
    const issue = controller.listUserIssues().find((entry) =>
      entry.category === 'incompleteInstallation'
      && entry.pluginId === 'team/demo'
      && entry.platform === 'codex'
      && entry.scope === 'project');
    expect(issue, JSON.stringify(controller.snapshot.viewModel?.issues)).toBeDefined();
    const review = await controller.prepareScopedTask({ kind: 'recovery', command: 'uninstall',
      scope: 'project', selectors: ['team/demo'] });
    expect(review).toMatchObject({ kind: 'recovery', scope: 'project' });

    const removal = await controller.executeScopedTask(review);
    expect(removal, JSON.stringify(removal)).toMatchObject({ kind: 'recovery', receipt: {
      scope: 'project', command: 'uninstall', declarationChanged: true,
      preferencesChanged: false, configChanged: false,
    } });
    await expect(readFixtureRequirements({ scope: 'project', cwd: isolation.layout.fixtureCwd,
      env: isolation.env })).resolves.toMatchObject({
        roots: [],
      });
    await expect(fs.pathExists(agentPath)).resolves.toBe(false);
    await expect(fs.readFile(foreignPath, 'utf8')).resolves.toBe('foreign bytes\n');
    controller.dispose();
  });

  it('returns a new Review when source evidence changes before dispatch', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env },
      { ...createEmptyPreferences(), targets: ['codex'] });
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'review-stale-source');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
      manifest.platforms = ['codex'];
      manifest.extensions = {
        instructions: [{ name: 'review', title: 'Review', content: 'must not be written', coverage: ['main'] }],
      };
    });
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }],
      },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });

    await fs.ensureDir(path.join(isolation.layout.fixtureCwd, '.git'));
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd: isolation.layout.fixtureCwd, env: isolation.env,
      nativeCliRunner: (await createCodexNativeTestRuntime(isolation)).nativeCliRunner,
      interactive: false,
    }));
    const request = { kind: 'recovery' as const, command: 'install' as const,
      scope: 'project' as const, selectors: ['team/demo'] };
    const review = await dependencies.prepareScopedTask!(request, new AbortController().signal);
    expect(review).toMatchObject({ kind: 'recovery', scope: 'project' });
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'changed\n', (manifest) => {
      manifest.platforms = ['codex'];
      manifest.extensions = {
        instructions: [{ name: 'review', title: 'Review', content: 'changed content', coverage: ['main'] }],
      };
    });
    await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const result = await dependencies.executeScopedTask!(review);
    expect(result).toMatchObject({ kind: 'recovery', receipt: { scope: 'project', ok: false } });
    if (result.kind !== 'recovery') throw new Error('Expected recovery receipt.');
    expect(result.receipt.blockers.concat(result.receipt.errors).map((entry) => entry.code))
      .toContain('operationReviewStale');
    await expect(readFixtureRequirements({ scope: 'project', cwd: isolation.layout.fixtureCwd,
      env: isolation.env })).resolves.toMatchObject({ roots: [] });
    await expect(fs.pathExists(path.join(isolation.layout.fixtureCwd, '.codex', 'config.toml')))
      .resolves.toBe(false);
  });

  // Test Value Gate: real unmocked configSaveBatch must allow sequential layers in the same lock to advance a shared
  // platform-scoped command package revision ([generic, common], [codex, generic], [common, generic], and skill+command),
  // while still failing closed with operationReviewStale on out-of-band drift.
  it('applies multi-layer TUI configSaveBatch updates to a shared platform command package without false operationReviewStale', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const { fixtureCwd: cwd, homeDir } = isolation.layout;
    const env = isolation.env;
    const codex = await createCodexNativeTestRuntime(isolation);
    const sourceRoot = path.join(cwd, 'tui-batch-cmd-source');
    const pluginRoot = path.join(sourceRoot, 'plugins/batch-cmd');
    await fs.outputFile(path.join(pluginRoot, 'tools/run.mjs'), 'console.log("ok");\n');
    await fs.outputFile(path.join(pluginRoot, 'scripts/render.mjs'), [
      "import fs from 'node:fs';",
      "const ctx = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));",
      "const files = { 'SKILL.md': { text: '---\\nname: batch-skill\\ndescription: Batch fixture.\\n---\\nmode=' + ctx.config.values.mode + '\\n' }, 'README.md': { text: 'mode=' + ctx.config.values.mode + '\\n' } };",
      "const components = ctx.allowedOutputKinds.includes('skill') ? [{ id: 'batch-skill', kind: 'skill', name: 'batch-skill', content: { files } }] : [];",
      "console.log(JSON.stringify({ version: 3, components, omitted: [], unmet: [] }));",
    ].join('\n'));
    await createCatalogSnapshotFixture(sourceRoot, 'batch-cmd', [], 'Batch command fixture.\n', (manifest) => {
      manifest.platforms = ['codex', 'generic'];
      manifest.config = {
        schemaVersion: 5,
        fields: {
          retention: { type: 'number', default: 72 },
          mode: { type: 'string', default: 'base' },
        },
      };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
      manifest.artifacts = { configKeys: ['mode'], scopes: ['user'] };
      manifest.command = normalizePluginCommand({
        sourceDir: './tools',
        mode: 'static',
        runtimeConfig: { scope: 'platform', keys: ['retention', 'mode'] },
        routes: { subcommands: [{ name: 'ping', runner: 'node', entry: 'run.mjs' }] },
      }, manifest);
    });
    const runPublic = async (args: string[]) => {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], {
        cwd, env, io: output.io, interactive: false, nativeCliRunner: codex.nativeCliRunner,
      });
      return { exitCode, payload: JSON.parse(output.readStdout()) };
    };
    expect(await runPublic(['source', 'add', 'team', '--path', sourceRoot, '--no-auto-check'])).toMatchObject({ exitCode: 0 });
    expect(await runPublic(['source', 'sync', 'team'])).toMatchObject({ exitCode: 0 });
    expect(await runPublic(['target', 'set', 'codex', 'generic'])).toMatchObject({ exitCode: 0 });
    expect(await runPublic(['plugin', 'install', 'team/batch-cmd', '--scope', 'user', '--target', 'codex', '--target', 'generic', '--yes']))
      .toMatchObject({ exitCode: 0 });

    const readSnapshots = async () => {
      const pkg = (await listManagedCommandPackages(env)).packages[0]!;
      return {
        pkg,
        codex: (await fs.readJson(path.join(pkg.resourceRoot!, '.aw/runtime-config/codex.json'))).effectiveValues,
        generic: (await fs.readJson(path.join(pkg.resourceRoot!, '.aw/runtime-config/generic.json'))).effectiveValues,
      };
    };

    const dependencies = createTuiControllerDependencies(createCliExecutionContext({
      cwd, env, interactive: false, nativeCliRunner: codex.nativeCliRunner,
    }));
    const runBatch = async (groups: Array<{ scope: 'user'; platform?: 'codex' | 'generic'; updates: Record<string, unknown>; removeKeys: string[] }>) => {
      const intent = {
        kind: 'configSaveBatch' as const,
        pluginId: 'team/batch-cmd',
        context: 'user' as const,
        apply: true,
        groups,
      };
      const evidence = await dependencies.captureEvidence(intent, new AbortController().signal);
      return dependencies.executeIntent(intent, evidence, new AbortController().signal);
    };

    // 1. [generic, common] runtime-only key
    const r1 = await runBatch([
      { scope: 'user', platform: 'generic', updates: { retention: 12 }, removeKeys: [] },
      { scope: 'user', updates: { retention: 48 }, removeKeys: [] },
    ]);
    expect(r1, JSON.stringify(r1)).toMatchObject({
      status: 'succeeded',
      groups: [
        expect.objectContaining({ platform: 'generic', status: 'succeeded', configSaved: true, applyStatus: 'succeeded' }),
        expect.objectContaining({ platform: undefined, status: 'succeeded', configSaved: true, applyStatus: 'succeeded' }),
      ],
    });
    expect(await readSnapshots()).toMatchObject({
      codex: { retention: 48, mode: 'base' },
      generic: { retention: 12, mode: 'base' },
    });

    // 2. [codex, generic] runtime-only key
    const r2 = await runBatch([
      { scope: 'user', platform: 'codex', updates: { retention: 24 }, removeKeys: [] },
      { scope: 'user', platform: 'generic', updates: { retention: 36 }, removeKeys: [] },
    ]);
    expect(r2, JSON.stringify(r2)).toMatchObject({
      status: 'succeeded',
      groups: [
        expect.objectContaining({ platform: 'codex', status: 'succeeded', configSaved: true, applyStatus: 'succeeded' }),
        expect.objectContaining({ platform: 'generic', status: 'succeeded', configSaved: true, applyStatus: 'succeeded' }),
      ],
    });
    expect(await readSnapshots()).toMatchObject({
      codex: { retention: 24, mode: 'base' },
      generic: { retention: 36, mode: 'base' },
    });

    // 3. [common, generic] reverse order (changes before-value of generic between group 1 and group 2)
    const r3 = await runBatch([
      { scope: 'user', updates: { retention: 60 }, removeKeys: [] },
      { scope: 'user', platform: 'generic', updates: { retention: 18 }, removeKeys: [] },
    ]);
    expect(r3, JSON.stringify(r3)).toMatchObject({ status: 'succeeded' });
    expect(await readSnapshots()).toMatchObject({
      codex: { retention: 24, mode: 'base' },
      generic: { retention: 18, mode: 'base' },
    });

    // 4. [generic, common] key affecting both Skill rendering and command package snapshots
    const r4 = await runBatch([
      { scope: 'user', platform: 'generic', updates: { mode: 'ext-g' }, removeKeys: [] },
      { scope: 'user', updates: { mode: 'ext-c' }, removeKeys: [] },
    ]);
    expect(r4, JSON.stringify(r4)).toMatchObject({ status: 'succeeded' });
    expect(await readSnapshots()).toMatchObject({
      codex: { retention: 24, mode: 'ext-c' },
      generic: { retention: 18, mode: 'ext-g' },
    });
    expect(await fs.readFile(path.join(homeDir, '.agents/skills/batch-skill/README.md'), 'utf8')).toBe('mode=ext-g\n');

    // 5. Out-of-band command package mutation between Review and execution still fails with operationReviewStale
    const staleIntent = {
      kind: 'configSaveBatch' as const,
      pluginId: 'team/batch-cmd',
      context: 'user' as const,
      apply: true,
      groups: [
        { scope: 'user' as const, platform: 'generic' as const, updates: { retention: 9 }, removeKeys: [] },
        { scope: 'user' as const, updates: { retention: 30 }, removeKeys: [] },
      ],
    };
    const staleEvidence = await dependencies.captureEvidence(staleIntent, new AbortController().signal);
    const { pkg } = await readSnapshots();
    const tamperedDir = path.join(cwd, 'tampered-cmd');
    await fs.copy(path.join(pluginRoot, 'tools'), tamperedDir);
    await syncManagedCommandPackage({
      producer: pkg.owner.producer,
      sourceDirectory: tamperedDir,
      env,
      record: {
        schemaVersion: 3, pluginKind: 'host', producer: pkg.owner.producer,
        pluginVersion: pkg.pluginVersion!, sourceContentDigest: pkg.sourceContentDigest!,
        runtimeConfigPlatforms: [],
        routes: normalizeCommandRoutes({ subcommands: [{ name: 'other', runner: 'node', entry: 'run.mjs' }] }),
      },
    });
    await expect(dependencies.executeIntent(staleIntent, staleEvidence, new AbortController().signal))
      .rejects.toMatchObject({ code: 'operationReviewStale' });
  }, 60_000);
});
