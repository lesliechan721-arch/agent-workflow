import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PluginMeta } from '../../src/types.js';
import { writePreferences } from '../../src/intent/deployment-preferences.js';
import { createEmptyIntent } from '../../src/intent/intent-codec.js';
import { writeIntent } from '../../src/intent/intent-store.js';
import { createCliExecutionContext } from '../../src/commands/runtime.js';
import { runCli } from '../../src/index.js';
import { runPublicLifecycle } from '../../src/commands/public-lifecycle.js';
import { runPublicPluginStatus } from '../../src/commands/public-plugin-query.js';
import { installWriteCommand } from '../../src/commands/write-commands.js';
import type { CommandEvent } from '../../src/output/model.js';
import { runRecovery } from '../../src/lifecycle/operation.js';
import { createTuiControllerDependencies } from '../../src/tui/controller-runtime.js';
import { TuiController } from '../../src/tui/controller.js';
import { readCatalogSourcesConfigSnapshot } from '../../src/utils/catalog-sources.js';
import { readCatalogGenerationState } from '../../src/utils/catalog-generation-state.js';
import { resolveCatalogStoreLocation } from '../../src/utils/catalog-generation-store.js';
import { normalizePluginConfigDefinition } from '../../src/utils/manifest.js';
import { catalogGitProviderInternal } from '../../src/utils/git-catalog-provider.js';
import {
  withResolvedCatalogPlugin,
  withResolvedMultiSourceCatalog,
} from '../../src/utils/multi-source-catalog.js';
import { catalogPathProviderInternal } from '../../src/utils/path-catalog-provider.js';
import {
  syncCatalogSourceGeneration,
} from '../../src/utils/catalog-generation-service.js';
import {
  NativeCliError,
  setNativeCliRunnerOverrideForTests,
  type NativeCliRunner,
} from '../../src/utils/native-cli.js';
import {
  createDependencyCatalogSnapshotFixture,
} from '../helpers/catalog-source-fixture.js';
import { createCodexNativeTestRuntime } from '../helpers/codex-native-fixture.js';
import {
  createNativeTestExecution,
  getNativeTestLayout,
  installNativeTestDiscovery,
} from '../helpers/native-execution-fixture.js';
import { createIsolatedTestEnv } from '../helpers/test-isolation.js';
import { createPerfSummary, printPerfSummary } from './perf-metrics.js';

const SAMPLES = 20;
const BUDGET_MS = 500;
const DIAGNOSTIC_COMMAND_BUDGET_MS = 5_000;
const execFileAsync = promisify(execFile);
const syntheticProcessPath = fileURLToPath(
  new URL('../../../../scripts/test/synthetic-process.mjs', import.meta.url),
);

async function sample(operation: () => Promise<void>, samples = SAMPLES): Promise<number[]> {
  await operation();
  const durations: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const startedAt = performance.now();
    await operation();
    durations.push(performance.now() - startedAt);
  }
  return durations;
}

describe('multi-source performance budgets', () => {
  let root: string;
  let sourceRoot: string;
  let env: NodeJS.ProcessEnv;
  let fanoutEnv: NodeJS.ProcessEnv;
  let nativeCliRunner: NativeCliRunner;
  let fanoutNativeCliRunner: NativeCliRunner;
  let fanoutProviderInvocations = 0;
  let providerObservers: Array<{ mockRestore(): void }> = [];

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-multi-source-perf-')));
    await fs.ensureDir(path.join(root, '.git'));
    sourceRoot = path.join(root, 'catalog');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [{
      name: 'demo',
      configureManifest: (manifest) => { manifest.platforms = ['codex']; },
    }]);
    env = (await createIsolatedTestEnv({ rootDir: path.join(root, 'local-isolation') })).env;
    ({ nativeCliRunner } = await createCodexNativeTestRuntime({ env, layout: { fixtureCwd: root } }));
    await fs.outputJson(path.join(env.AW_HOME!, 'catalog-sources.json'), {
      schemaVersion: 2,
      sources: [{ id: 'local', type: 'path', primary: true, path: sourceRoot }],
    });
    await syncCatalogSourceGeneration({
      sourceId: 'local',
      cliVersion: '1.0.0',
      env,
      impactConfirmed: true,
    });

    const gitWork = path.join(root, 'git-work');
    const gitRemote = path.join(root, 'catalog.git');
    const firstPath = path.join(root, 'catalog-path-a');
    const secondPath = path.join(root, 'catalog-path-b');
    const agentPlugin = (name: string) => ({
      name,
      configureManifest: (manifest: PluginMeta['manifest']) => {
        manifest.platforms = ['codex'];
        manifest.extensions = {
          agents: [{ name: `${name}-role`, description: `${name} role.`, prompt: `${name}.` }],
        };
      },
    });
    await createDependencyCatalogSnapshotFixture(gitWork, [
      agentPlugin('leaf'),
      { ...agentPlugin('root'), dependencies: ['leaf'] },
      { name: 'write-leaf' },
      { name: 'write-root', dependencies: ['write-leaf'] },
      {
        name: 'config-target',
        configureManifest: (manifest) => {
          manifest.platforms = ['codex'];
          manifest.extensions = {
            instructions: [{ name: 'config-target', title: 'Config target', content: 'Config target.', coverage: ['main'] }],
          };
          manifest.config = { fields: { mode: { type: 'string', title: 'Mode' } } };
        },
      },
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `bulk-${String(index).padStart(2, '0')}`,
      })),
    ]);
    await Promise.all([
      fs.copy(gitWork, firstPath),
      fs.copy(gitWork, secondPath),
    ]);
    await execFileAsync('git', ['init', '--initial-branch=main', '--quiet'], { cwd: gitWork });
    await execFileAsync('git', ['config', 'user.email', 'perf@example.test'], { cwd: gitWork });
    await execFileAsync('git', ['config', 'user.name', 'AW Perf'], { cwd: gitWork });
    await execFileAsync('git', ['add', '.'], { cwd: gitWork });
    await execFileAsync('git', ['commit', '--quiet', '-m', 'catalog'], { cwd: gitWork });
    await execFileAsync('git', ['clone', '--bare', '--quiet', gitWork, gitRemote]);
    fanoutEnv = (await createIsolatedTestEnv({ rootDir: path.join(root, 'fanout-isolation') })).env;
    ({ nativeCliRunner: fanoutNativeCliRunner } = await createCodexNativeTestRuntime({
      env: fanoutEnv, layout: { fixtureCwd: root },
    }));
    // Active-only budgets exclude the TUI's separate background freshness probes.
    await fs.outputJson(path.join(fanoutEnv.AW_HOME!, 'catalog-sources.json'), {
      schemaVersion: 2,
      sources: [
        {
          id: 'git-a',
          type: 'git',
          primary: true,
          autoCheck: false,
          url: gitRemote,
          refPolicy: { type: 'explicit', ref: 'refs/heads/main' },
        },
        {
          id: 'git-b',
          type: 'git',
          primary: false,
          autoCheck: false,
          url: gitRemote,
          refPolicy: { type: 'explicit', ref: 'refs/heads/main' },
        },
        { id: 'path-a', type: 'path', primary: false, autoCheck: false, path: firstPath },
        { id: 'path-b', type: 'path', primary: false, autoCheck: false, path: secondPath },
      ],
    });
    for (const sourceId of ['git-a', 'git-b', 'path-a', 'path-b']) {
      await syncCatalogSourceGeneration({
        sourceId,
        cliVersion: '1.0.0',
        env: fanoutEnv,
        impactConfirmed: true,
      });
    }
    for (const fixtureEnv of [env, fanoutEnv]) {
      await writePreferences({ scope: 'user', cwd: root, env: fixtureEnv }, {
        schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['codex'], exclusions: [],
      });
    }
  });

  beforeEach(() => {
    installNativeTestDiscovery();
    const gitResolve = catalogGitProviderInternal.resolve;
    const pathResolve = catalogPathProviderInternal.resolve;
    fanoutProviderInvocations = 0;
    providerObservers = [
      vi.spyOn(catalogGitProviderInternal, 'resolve').mockImplementation((...args) => {
        fanoutProviderInvocations += 1;
        return gitResolve(...args);
      }),
      vi.spyOn(catalogPathProviderInternal, 'resolve').mockImplementation((...args) => {
        fanoutProviderInvocations += 1;
        return pathResolve(...args);
      }),
    ];
  });

  afterEach(() => {
    for (const observer of providerObservers) observer.mockRestore();
    setNativeCliRunnerOverrideForTests(null);
  });

  afterAll(async () => {
    setNativeCliRunnerOverrideForTests(null);
    await fs.remove(root);
  });

  it('keeps warm path source resolution within budget', async () => {
    const configSnapshot = await readCatalogSourcesConfigSnapshot(env);
    const durations = await sample(async () => {
      await withResolvedMultiSourceCatalog({
        cliVersion: '1.0.0', configSnapshot, env,
        consume: (catalog) => { expect(catalog.sources[0]?.resolution).toBeDefined(); },
      });
    });
    const summary = createPerfSummary('path-source-resolution-warm', durations, BUDGET_MS);
    printPerfSummary(summary);
    expect(summary.p95Ms).toBeLessThanOrEqual(BUDGET_MS);
  });

  it('keeps repeated Active path validation within budget', async () => {
    const configSnapshot = await readCatalogSourcesConfigSnapshot(env);
    const durations = await sample(async () => {
      await withResolvedMultiSourceCatalog({
        cliVersion: '1.0.0', configSnapshot, env,
        consume: () => undefined,
      });
    });
    const summary = createPerfSummary('path-source-force-validation', durations, BUDGET_MS);
    printPerfSummary(summary);
    expect(summary.p95Ms).toBeLessThanOrEqual(BUDGET_MS);
  });

  it('keeps the first source read after a namespaced marketplace rebuild within budget', async () => {
    const installed = await runRecovery('install', ['local/demo'], {
      cwd: root, env, targets: ['codex'], scope: 'user', context: 'user', cliVersion: '1.0.0', yes: true,
    }, { env, nativeCliRunner });
    expect(installed.ok, JSON.stringify(installed)).toBe(true);
    const layout = await getNativeTestLayout({
      platform: 'codex', sourceId: 'local', pluginId: 'local/demo', scope: 'user', cwd: root, env,
    });
    await expect(fs.pathExists(path.join(layout.marketplaceRoot!, 'config.json'))).resolves.toBe(true);

    const configSnapshot = await readCatalogSourcesConfigSnapshot(env);
    const startedAt = performance.now();
    await withResolvedMultiSourceCatalog({
      cliVersion: '1.0.0', configSnapshot, env,
      consume: () => undefined,
    });
    const summary = createPerfSummary(
      'path-source-after-marketplace-rebuild',
      [performance.now() - startedAt],
      BUDGET_MS,
    );
    printPerfSummary(summary);
    expect(summary.maxMs).toBeLessThanOrEqual(BUDGET_MS);
  });

  it('keeps warm multi-source status and console loading within budget', async () => {
    setNativeCliRunnerOverrideForTests(nativeCliRunner);
    // Current status observes declarations/residue rather than all Catalog entries.
    // Establish a real requested deployment independently of other benchmark cases.
    const installed = await runRecovery('install', ['local/demo'], {
      cwd: root, env, targets: ['codex'], scope: 'user', context: 'user', cliVersion: '1.0.0', yes: true,
    }, { env, nativeCliRunner });
    expect(installed.ok, JSON.stringify(installed)).toBe(true);
    const durations = await sample(async () => {
      const result = await runPublicPluginStatus(['local/demo'], {
        cwd: root, env, cliVersion: '1.0.0', context: 'user',
      }, { nativeCliRunner });
      const consoleResult = await createTuiControllerDependencies(createCliExecutionContext({
        cwd: root, env, interactive: false, nativeCliRunner,
      })).loadStatus(new AbortController().signal);
      expect(result).toMatchObject({ status: 'success', data: { inventory: [
        expect.objectContaining({ pluginId: 'local/demo', targetResults: [expect.objectContaining({ summary: 'ready' })] }),
      ] } });
      expect(consoleResult.payload.catalog.sources[0]?.id).toBe('local');
      expect(consoleResult.pluginSummaries[0]?.pluginId).toBe('local/demo');
      expect(consoleResult.scopedRecovery?.user?.inventory).toContainEqual(expect.objectContaining({
        pluginId: 'local/demo', targetResults: [expect.objectContaining({ content: 'satisfied' })],
      }));
    });
    const summary = createPerfSummary(
      'multi-source-status-console-warm',
      durations,
      DIAGNOSTIC_COMMAND_BUDGET_MS,
    );
    printPerfSummary(summary);
    expect(summary.p95Ms).toBeLessThanOrEqual(DIAGNOSTIC_COMMAND_BUDGET_MS);
  });

  it('keeps source config reads within budget', async () => {
    const durations = await sample(async () => {
      const snapshot = await readCatalogSourcesConfigSnapshot(env);
      expect(snapshot.config.sources[0]?.id).toBe('local');
    });
    const summary = createPerfSummary('catalog-source-config-warm', durations, BUDGET_MS);
    printPerfSummary(summary);
    expect(summary.p95Ms).toBeLessThanOrEqual(BUDGET_MS);
  });

  it('keeps a qualified selector on a warm current Git snapshot within budget', async () => {
    const configSnapshot = await readCatalogSourcesConfigSnapshot(fanoutEnv);
    const durations = await sample(async () => {
      const selected = await withResolvedCatalogPlugin({
        cliVersion: '1.0.0',
        configSnapshot,
        env: fanoutEnv,
        selector: 'git-a/root',
        consume: ({ pluginId }) => pluginId,
      });
      expect(selected).toBe('git-a/root');
    });
    const summary = createPerfSummary('git-source-current-snapshot-warm', durations, BUDGET_MS);
    printPerfSummary(summary);
    expect(summary.p95Ms).toBeLessThanOrEqual(BUDGET_MS);
  });

  it('reads four Active sources without invoking a provider', async () => {
    const configSnapshot = await readCatalogSourcesConfigSnapshot(fanoutEnv);
    fanoutProviderInvocations = 0;
    const durations = await sample(async () => {
      await withResolvedMultiSourceCatalog({
        cliVersion: '1.0.0',
        configSnapshot,
        env: fanoutEnv,
        consume: (catalog) => {
          expect(catalog.sources).toHaveLength(4);
        },
      });
    });
    expect(fanoutProviderInvocations).toBe(0);
    const summary = createPerfSummary(
      'active-four-source-read-warm',
      durations,
      DIAGNOSTIC_COMMAND_BUDGET_MS,
    );
    printPerfSummary(summary);
    expect(summary.p95Ms).toBeLessThanOrEqual(DIAGNOSTIC_COMMAND_BUDGET_MS);
  });

  it('keeps a large Active-only TUI load plus Review within the local budget', async () => {
    const installed = await runRecovery('install', [
      'path-a/root', 'path-a/write-root', 'path-a/config-target',
    ], { cwd: root, env: fanoutEnv, targets: ['codex'], scope: 'project', context: 'project',
      cliVersion: '1.0.0', yes: true }, {
      env: fanoutEnv, nativeCliRunner: fanoutNativeCliRunner,
    });
    expect(installed.ok, JSON.stringify(installed)).toBe(true);
    const leafLayout = await getNativeTestLayout({
      platform: 'codex', sourceId: 'path-a', pluginId: 'path-a/leaf', cwd: root, env: fanoutEnv,
    });
    const leafAgent = path.join(leafLayout.supplementRoot!, 'aw-path-a-leaf-leaf-role.toml');
    await expect(fs.pathExists(leafAgent)).resolves.toBe(true);
    await fs.remove(leafAgent);
    await fs.ensureDir(leafAgent);
    fanoutProviderInvocations = 0;
    const catalogStageDurations: number[] = [];
    const durations = await sample(async () => {
      const events: CommandEvent[] = [];
      const context = createCliExecutionContext({
        cwd: root,
        env: fanoutEnv,
        interactive: false,
        nativeCliRunner: fanoutNativeCliRunner,
        debugLogger: { log: (event) => { events.push(event); } },
      });
      const controller = new TuiController(createTuiControllerDependencies(context));
      try {
        await controller.load();
        expect(controller.snapshot.phase).toBe('ready');
        await controller.buildOperationReview({
          kind: 'configSave',
          apply: false,
          pluginId: 'path-a/config-target',
          scope: 'user',
          context: 'project',
          updates: { mode: 'strict' },
        });
      } finally {
        controller.dispose();
      }
      const contextStages = events.filter((event) =>
        event.type === 'performance:stage' && event.data?.name === 'catalog.load');
      const validationStages = events.filter((event) =>
        event.type === 'performance:stage' && event.data?.name === 'catalog.validation');
      expect(contextStages).toHaveLength(1);
      expect(contextStages[0]?.data).toMatchObject({ sourceCount: 4 });
      expect(validationStages).toHaveLength(1);
      expect(validationStages[0]?.data).toMatchObject({
        pointerCount: 4,
        fullValidationCount: 0,
        reusedValidationCount: 4,
      });
      catalogStageDurations.push([...contextStages, ...validationStages].reduce(
        (total, event) => total
          + (typeof event.data?.durationMs === 'number' ? event.data.durationMs : 0),
        0,
      ));
      expect(events.some((event) => event.type === 'review.prepare.config')).toBe(true);
      expect(events.some((event) => event.type === 'review.prepare.evidence')).toBe(true);
    }, 8);
    expect(fanoutProviderInvocations).toBe(0);
    const summary = createPerfSummary(
      'tui-review-preparation-warm-large',
      durations,
      DIAGNOSTIC_COMMAND_BUDGET_MS,
    );
    printPerfSummary(summary);
    expect(summary.p95Ms).toBeLessThanOrEqual(DIAGNOSTIC_COMMAND_BUDGET_MS);
    const catalogSummary = createPerfSummary(
      'tui-catalog-local-stages-warm',
      catalogStageDurations.slice(1),
      BUDGET_MS,
    );
    printPerfSummary(catalogSummary);
    expect(catalogSummary.p95Ms).toBeLessThanOrEqual(BUDGET_MS);
  });

  it('keeps a real warm install path observable with local stage budgets', async () => {
    const installed = await runRecovery('install', ['path-a/write-root'], {
      cwd: root, env: fanoutEnv, targets: ['codex'], scope: 'project', context: 'project',
      cliVersion: '1.0.0', yes: true,
    }, { env: fanoutEnv, nativeCliRunner: fanoutNativeCliRunner });
    expect(installed.ok, JSON.stringify(installed)).toBe(true);
    fanoutProviderInvocations = 0;
    const native = await createNativeTestExecution({ scope: 'project', cwd: root, env: fanoutEnv,
      selectedTargets: [{ pluginId: 'path-a/write-root', platform: 'codex' }],
      includeSelectedInDemand: true });
    const commandDurations: number[] = [];
    const localStageDurations: number[] = [];
    const runInstall = async (record: boolean): Promise<void> => {
      const events: CommandEvent[] = [];
      const startedAt = performance.now();
      const result = await installWriteCommand(['path-a/write-root'], {
        cwd: root,
        platform: 'codex',
        scope: 'project',
      }, {
        env: fanoutEnv,
        executionInput: native.executionInput,
        nativeCliRunner: fanoutNativeCliRunner,
        debugLogger: { log: (event) => { events.push(event); } },
      });
      const durationMs = performance.now() - startedAt;
      expect(result.overallState, JSON.stringify(result.rebuildResults)).toBe('succeeded');
      const stageEvents = events.filter((event) => event.type === 'performance:stage');
      expect(new Set(stageEvents.map((event) => event.data?.name))).toEqual(new Set([
        'catalog.load',
        'catalog.validation',
        'inventory',
        'dependency.plan',
        'target.build',
      ]));
      const actionNames = new Set(events.flatMap((event) =>
        event.type === 'rebuild:action'
        && event.data?.phase === 'success'
        && typeof event.data.name === 'string'
          ? [event.data.name]
          : []));
      expect(actionNames.has('preflight.inspect')).toBe(true);
      const rebuilt = result.rebuildResults.filter((entry) => entry.target.pluginId === 'path-a/write-root'
        && entry.target.platform === 'codex' && entry.target.scope === 'project');
      expect(rebuilt).toHaveLength(1);
      expect(rebuilt[0]!.deploymentReceipts).toHaveLength(1);
      expect(rebuilt[0]!.deploymentReceipts![0]).toMatchObject({
        unmet: [],
        after: {
          package: 'present', registration: 'present', ownership: 'aw',
          nativeIdentity: { route: 'codex-marketplace', packageId: 'write-root' },
          consumers: [expect.objectContaining({ activation: 'enabled' })],
        },
      });
      if (record) {
        commandDurations.push(durationMs);
        localStageDurations.push(stageEvents.reduce((total, event) =>
          total + (typeof event.data?.durationMs === 'number' ? event.data.durationMs : 0), 0));
      }
    };
    try {
      await runInstall(false);
      for (let index = 0; index < 8; index += 1) await runInstall(true);
    } finally {
      await native.dispose();
    }
    expect(fanoutProviderInvocations).toBe(0);
    const commandSummary = createPerfSummary(
      'install-write-command-warm',
      commandDurations,
      DIAGNOSTIC_COMMAND_BUDGET_MS,
    );
    printPerfSummary(commandSummary);
    const localSummary = createPerfSummary(
      'install-local-stages-warm',
      localStageDurations,
      BUDGET_MS,
    );
    printPerfSummary(localSummary);
    expect(localSummary.p95Ms).toBeLessThanOrEqual(BUDGET_MS);
  });

  it('bounds installed Skill reads for a warm generic graph across scopes', async () => {
    const catalog = path.join(root, 'generic-dependency-catalog');
    const sourceId = 'local';
    const plugins = [
      { name: 'leaf', dependencies: [] },
      { name: 'util', dependencies: [] },
      { name: 'mid', dependencies: ['leaf'] },
      { name: 'app', dependencies: ['mid', 'util'] },
      { name: 'solo', dependencies: [] },
    ];
    // The supporting file tracks content hashing independently of entrypoint
    // parsing and runtime closure validation.
    const payload = path.join('assets', 'payload.txt');
    await Promise.all(plugins.flatMap(({ name }) => {
      const skill = path.join(catalog, 'plugins', name, 'skills', name);
      return [
        fs.outputFile(path.join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: Use ${name}.\n---\nFixture for ${name}.\n`),
        fs.outputFile(path.join(skill, 'README.md'), `Use ${name}.\n`),
        fs.outputFile(path.join(skill, payload), `Installed content for ${name}.\n`),
      ];
    }));
    await createDependencyCatalogSnapshotFixture(catalog, plugins.map((plugin) => ({
      ...plugin,
      configureManifest: (manifest) => {
        manifest.platforms = ['generic'];
        manifest.skills = './skills';
        delete manifest.extensions;
      },
    })));
    const { env, layout } = await createIsolatedTestEnv({ rootDir: path.join(root, 'generic-dependency-isolation') });
    const cwd = layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    await fs.outputJson(path.join(layout.awHomeDir, 'catalog-sources.json'), {
      schemaVersion: 2,
      sources: [{ id: sourceId, type: 'path', primary: true, autoCheck: false, path: catalog }],
    });
    const { active } = await syncCatalogSourceGeneration({
      sourceId, cliVersion: '1.0.0', cwd, env, impactConfirmed: true,
    });
    expect(active).toBeTruthy();
    await writePreferences({ scope: 'user', cwd, env }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['generic'], exclusions: [],
    });
    const options = { cwd, env, cliVersion: '1.0.0', yes: true };
    for (const [scope, names] of [['user', ['leaf', 'util']], ['project', ['app', 'solo']]] as const) {
      const installed = await runPublicLifecycle('install', names.map((name) => `${sourceId}/${name}`), {
        ...options, context: scope, scope,
      });
      expect(installed, JSON.stringify(installed.diagnostics)).toMatchObject({
        status: 'success', data: { allSatisfied: true, inSync: true },
      });
    }
    const skillPath = (scope: 'user' | 'project', name: string) =>
      path.join(scope === 'user' ? layout.homeDir : cwd, '.agents', 'skills', name);
    const installedFiles = {
      userLeaf: path.join(skillPath('user', 'leaf'), payload),
      userUtil: path.join(skillPath('user', 'util'), payload),
      projectApp: path.join(skillPath('project', 'app'), payload),
      projectMid: path.join(skillPath('project', 'mid'), payload),
      projectSolo: path.join(skillPath('project', 'solo'), payload),
    };
    for (const file of Object.values(installedFiles)) await expect(fs.pathExists(file)).resolves.toBe(true);
    const outputRoots = { user: path.dirname(skillPath('user', 'leaf')), project: path.dirname(skillPath('project', 'leaf')) };
    for (const name of ['leaf', 'util']) await expect(fs.pathExists(skillPath('project', name))).resolves.toBe(false);

    fanoutProviderInvocations = 0;
    const readFile = vi.spyOn(fs, 'readFile');
    const readdir = vi.spyOn(fs, 'readdir');
    const count = (paths: Record<string, string>, calls: ReadonlyArray<readonly [unknown, ...unknown[]]>) =>
      Object.fromEntries(Object.entries(paths).map(([key, target]) =>
        [key, calls.filter(([file]) => file === target).length]));
    const measure = async <T>(run: () => Promise<T>) => {
      readFile.mockClear();
      readdir.mockClear();
      const result = await run();
      return { result, work: { reads: count(installedFiles, readFile.mock.calls), listings: count(outputRoots, readdir.mock.calls) } };
    };
    const request = { ...options, context: 'project' };
    try {
      const project = await measure(() => runPublicPluginStatus([], request));
      const app = await measure(() => runPublicPluginStatus(['local/app'], request));
      const solo = await measure(() => runPublicPluginStatus(['local/solo'], request));
      const sync = await measure(() => runPublicLifecycle('sync', ['local/solo'], request));
      const cases = { projectStatus: project.work, exactAppStatus: app.work, exactSoloStatus: solo.work, exactSoloSync: sync.work };
      const budget = {
        projectStatus: { reads: { userLeaf: 1, userUtil: 1, projectApp: 1, projectMid: 1, projectSolo: 1 },
          listings: { user: 1, project: 1 } },
        exactAppStatus: { reads: { userLeaf: 1, userUtil: 1, projectApp: 1, projectMid: 1, projectSolo: 0 },
          listings: { user: 1, project: 1 } },
        exactSoloStatus: { reads: { userLeaf: 0, userUtil: 0, projectApp: 0, projectMid: 0, projectSolo: 1 },
          listings: { user: 1, project: 1 } },
        // Only the final context-wide status reads the other outputs. The
        // selected Skill also needs preparation and fresh execution evidence.
        exactSoloSync: { reads: { userLeaf: 1, userUtil: 1, projectApp: 1, projectMid: 1, projectSolo: 5 },
          listings: { user: 2, project: 4 } },
      };
      const summary = { name: 'generic-cross-scope-observation-warm', cases, budget };
      printPerfSummary(summary);
      for (const name of Object.keys(budget) as (keyof typeof budget)[]) {
        const { reads, listings } = cases[name];
        for (const [position, limit] of Object.entries(budget[name].reads)) {
          expect.soft(reads[position], `${name} ${position} payload reads`).toBeLessThanOrEqual(limit);
          if (limit > 0) expect.soft(reads[position], `${name} ${position} payload reads`).toBeGreaterThan(0);
        }
        for (const [scope, limit] of Object.entries(budget[name].listings)) {
          expect.soft(listings[scope], `${name} ${scope} directory listings`).toBeLessThanOrEqual(limit);
        }
      }
      for (const queried of [project.result, app.result, solo.result]) {
        expect(queried).toMatchObject({ status: 'success', data: {
          coverage: { requestComplete: true },
        } });
      }
      expect(project.result.data).toMatchObject({ rootCounts: { ready: 4 }, allSatisfied: true, inSync: true });
      expect(app.result.data.inventory).toMatchObject([{ pluginId: 'local/app', targetResults: [{
        target: 'generic', requirementScope: 'project', summary: 'ready',
        dependencies: expect.arrayContaining([
          expect.objectContaining({ kind: 'bound', pluginId: 'local/mid', providerScope: 'project' }),
          expect.objectContaining({ kind: 'bound', pluginId: 'local/leaf', providerScope: 'user', viaPath: ['local/app', 'local/mid', 'local/leaf'] }),
          expect.objectContaining({ kind: 'bound', pluginId: 'local/util', providerScope: 'user' }),
        ]),
      }] }]);
      expect(solo.result.data.inventory).toMatchObject([{ pluginId: 'local/solo', targetResults: [{
        target: 'generic', requirementScope: 'project', summary: 'ready', dependencies: [],
      }] }]);
      expect(sync.result).toMatchObject({ status: 'success', data: {
        allSatisfied: true, inSync: true, changes: { outputs: 'none' }, remainingTargets: [],
        nodeResults: [{ pluginId: 'local/solo', target: 'generic', scope: 'project', execution: 'no-op' }],
        rootResults: [expect.objectContaining({ pluginId: 'local/solo', target: 'generic', requirementScope: 'project', summary: 'ready' })],
      } });
      expect(fanoutProviderInvocations).toBe(0);
    } finally {
      readdir.mockRestore();
      readFile.mockRestore();
    }
  });

  it('bounds Active Catalog tree reads in warm generic TUI install preparation', async () => {
    // Selecting more same-source roots must not multiply full Catalog reads, and
    // confirming the Review must still read the current Active tree under the lock.
    const catalog = path.join(root, 'tui-generic-catalog');
    const sourceId = 'local';
    const shared = 'shared-skill';
    const savedRoot = 'saved-root';
    const roots = ['first-root', 'second-root', 'third-root'];
    const plugins = [shared, savedRoot, ...roots];
    const skillText = (name: string) => `---\nname: ${name}\ndescription: Use ${name}.\n---\nFixture for ${name}.\n`;
    await Promise.all(plugins.flatMap((name) => {
      const skill = path.join(catalog, 'plugins', name, 'skills', name);
      return [fs.outputFile(path.join(skill, 'SKILL.md'), skillText(name)),
        fs.outputFile(path.join(skill, 'README.md'), `Use ${name}.\n`)];
    }));
    await createDependencyCatalogSnapshotFixture(catalog, plugins.map((name) => ({
      name,
      dependencies: name === shared ? [] : [shared],
      configureManifest: (manifest) => {
        manifest.platforms = ['generic'];
        manifest.skills = './skills';
        delete manifest.extensions;
      },
    })));

    const cases = [];
    for (const selected of [roots.slice(0, 1), roots]) {
      const { env, layout } = await createIsolatedTestEnv({
        rootDir: path.join(root, `tui-generic-${selected.length}`),
      });
      const cwd = layout.fixtureCwd;
      await fs.ensureDir(path.join(cwd, '.git'));
      await fs.outputJson(path.join(layout.awHomeDir, 'catalog-sources.json'), {
        schemaVersion: 2,
        sources: [{ id: sourceId, type: 'path', primary: true, autoCheck: false, path: catalog }],
      });
      const { active } = await syncCatalogSourceGeneration({
        sourceId, cliVersion: '1.0.0', cwd, env, impactConfirmed: true,
      });
      if (!active) throw new Error('Expected an Active Catalog snapshot');
      await writePreferences({ scope: 'user', cwd, env }, {
        schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['generic'], exclusions: [],
      });
      await writeIntent({ scope: 'user', cwd, env }, {
        ...createEmptyIntent(),
        sources: { [sourceId]: { logicalIdentity: active.logicalIdentity } },
        roots: [{ pluginId: `${sourceId}/${savedRoot}` }],
      });

      const { snapshotRoot } = resolveCatalogStoreLocation({
        logicalIdentity: active.logicalIdentity, snapshotDigest: active.snapshotDigest, env,
      });
      // The tree digest reads this snapshot-wide file's bytes. Marketplace JSON
      // parsing uses readJson, and individual plugin reads never touch this path.
      const treeDigestProbe = path.join(snapshotRoot, '.agents', 'plugins', 'marketplace.json');
      const readFile = vi.spyOn(fs, 'readFile');
      const treeReads = () => readFile.mock.calls.filter(([file]) => file === treeDigestProbe).length;
      let lockedStart: number | undefined;
      let lockedPreparation: number | undefined;
      let statusStart: number | undefined;
      let finalStatus: number | undefined;
      const nativeCliRunner = vi.fn<NativeCliRunner>(async () => { throw new Error('Unexpected native CLI call'); });
      const controller = new TuiController(createTuiControllerDependencies(createCliExecutionContext({
        cwd, env, interactive: false, nativeCliRunner,
        debugLogger: { log: (event) => {
          if (event.type !== 'performance:stage') return;
          const { name, phase } = event.data ?? {};
          if (name === 'recovery.locked.demand' && phase === 'start') lockedStart = treeReads();
          if (name === 'recovery.locked.recheck' && phase === 'success' && lockedStart !== undefined) {
            lockedPreparation = treeReads() - lockedStart;
          }
          if (name === 'recovery.status' && phase === 'start') statusStart = treeReads();
          if (name === 'recovery.status' && phase === 'success' && statusStart !== undefined) {
            finalStatus = treeReads() - statusStart;
          }
        } },
      })));
      try {
        fanoutProviderInvocations = 0;
        const selectors = selected.map((name) => `${sourceId}/${name}`);
        const request = { kind: 'recovery', command: 'install', scope: 'project', selectors } as const;
        // Prime only temporary materializations. Staging each new generation
        // has its own validation before commit, so report this Review separately.
        await controller.discardScopedPlan(await controller.prepareScopedTask(request));
        const materializingReview = treeReads();
        await expect(fs.pathExists(path.join(cwd, '.agents', 'skills'))).resolves.toBe(false);
        await expect(fs.pathExists(path.join(layout.homeDir, '.agents', 'skills'))).resolves.toBe(false);
        const review = await controller.prepareScopedTask(request);
        const afterReview = treeReads();
        const result = await controller.executeScopedTask(review);
        cases.push({
          roots: selected.length,
          materializingReview,
          review: afterReview - materializingReview,
          lockedPreparation,
          finalStatus,
          execution: treeReads() - afterReview,
        });
        expect(result, JSON.stringify(result)).toMatchObject({
          kind: 'recovery', receipt: { ok: true, declarationChanged: true, intent: { roots: selectors },
            allSatisfied: false, inSync: false, coverage: { scopes: ['user', 'project'] }, remainingTargets: [] },
        });
        expect(fanoutProviderInvocations).toBe(0);
        expect(nativeCliRunner).not.toHaveBeenCalled();
        const outputs = [[layout.homeDir, shared] as const, ...selected.map((name) => [cwd, name] as const)];
        for (const [directory, name] of outputs) {
          await expect(fs.readFile(path.join(directory, '.agents', 'skills', name, 'SKILL.md'), 'utf8'))
            .resolves.toContain(`Fixture for ${name}.`);
        }
      } finally {
        readFile.mockRestore();
        controller.dispose();
      }
    }

    const budget = { review: 1, lockedPreparation: 1, finalStatus: 1 };
    const summary = { name: 'tui-install-active-tree-reads-warm', budget, cases };
    printPerfSummary(summary);
    for (const result of cases) expect(result).toMatchObject(budget);
  });

  it('bounds Active catalog reads across CLI and TUI configuration paths', async () => {
    const scenarioRoot = path.join(root, 'config-reads-warm');
    const cwd = path.join(scenarioRoot, 'project');
    const catalogRoot = path.join(scenarioRoot, 'catalog');
    const { env: configEnv } = await createIsolatedTestEnv({ rootDir: path.join(scenarioRoot, 'isolation') });
    await fs.ensureDir(cwd);
    await fs.outputFile(
      path.join(catalogRoot, 'plugins', 'provider', 'scripts', 'suggest.mjs'),
      "process.stdout.write(JSON.stringify({ schemaVersion: 2, status: 'ok', items: [{ value: 'remote', title: 'Remote' }] }));\n",
    );
    await createDependencyCatalogSnapshotFixture(catalogRoot, [
      {
        name: 'provider',
        configureManifest: (manifest) => {
          manifest.config = normalizePluginConfigDefinition({
            schemaVersion: 5,
            fields: {
              registry: {
                type: 'array',
                default: [
                  { key: 'remote', label: 'Remote' },
                  { key: 'extra', label: 'Extra' },
                ],
                validation: { uniqueBy: 'key' },
                items: {
                  type: 'object',
                  properties: {
                    key: { type: 'string', required: true },
                    label: { type: 'string', required: true },
                  },
                  additionalProperties: false,
                },
              },
            },
          });
          manifest.scripts = {
            config: { suggestions: { runner: 'node', path: './scripts/suggest.mjs', timeoutMs: 5_000 } },
          };
        },
      },
      {
        name: 'consumer',
        dependencies: ['provider'],
        configureManifest: (manifest) => {
          manifest.config = normalizePluginConfigDefinition({
            schemaVersion: 5,
            fields: {
              selected: {
                type: 'string',
                default: 'native',
                valueRef: {
                  plugin: 'provider',
                  field: 'registry',
                  key: 'key',
                  label: 'label',
                  include: ['native'],
                },
              },
              suggested: {
                type: 'string',
                suggestions: { plugin: 'provider', provider: 'registry-items' },
              },
            },
          });
        },
      },
      { name: 'unrelated' },
    ]);
    await fs.outputJson(path.join(configEnv.AW_HOME!, 'catalog-sources.json'), {
      schemaVersion: 2,
      sources: [{ id: 'team', type: 'path', primary: true, path: catalogRoot }],
    });
    await syncCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      env: configEnv,
      impactConfirmed: true,
    });
    await writePreferences({ scope: 'user', cwd, env: configEnv }, {
      schemaVersion: 2,
      kind: 'aw-deployment-preferences',
      targets: ['codex'],
      exclusions: [],
    });
    const active = (await readCatalogGenerationState(configEnv)).sources.team?.active;
    expect(active).toBeDefined();
    const { snapshotRoot } = resolveCatalogStoreLocation({
      logicalIdentity: active!.logicalIdentity,
      snapshotDigest: active!.snapshotDigest,
      env: configEnv,
    });

    const treeDigestProbe = path.join(snapshotRoot, '.agents', 'plugins', 'marketplace.json');
    const pluginsRoot = path.join(snapshotRoot, 'plugins');
    const pluginManifest = (name: string) => path.join(pluginsRoot, name, '.agents-plugin', 'plugin.json');
    const consumerManifest = pluginManifest('consumer');
    const providerManifest = pluginManifest('provider');
    const unrelatedManifest = pluginManifest('unrelated');
    const unrelatedPrefix = `${path.join(pluginsRoot, 'unrelated')}${path.sep}`;
    const providerRoot = path.join(pluginsRoot, 'provider');
    const isInside = (target: string, parent: string) => target === parent || target.startsWith(`${parent}${path.sep}`);

    const readFile = vi.spyOn(fs, 'readFile');
    const readdir = vi.spyOn(fs, 'readdir');
    const measure = async <T>(operation: () => Promise<T>) => {
      const readStart = readFile.mock.calls.length;
      const readdirStart = readdir.mock.calls.length;
      const value = await operation();
      const reads = readFile.mock.calls.slice(readStart).map(([file]) => String(file));
      const dirs = readdir.mock.calls.slice(readdirStart).map(([dir]) => String(dir));
      const pluginDirs = dirs.filter((dir) => isInside(dir, pluginsRoot));
      return {
        value,
        counts: {
          treeReads: reads.filter((file) => file === treeDigestProbe).length,
          consumerManifestReads: reads.filter((file) => file === consumerManifest).length,
          providerManifestReads: reads.filter((file) => file === providerManifest).length,
          unrelatedManifestReads: reads.filter((file) => file === unrelatedManifest).length,
          unrelatedPayloadReads: reads.filter((file) => file.startsWith(unrelatedPrefix) && file !== unrelatedManifest).length,
          pluginDirReaddirs: pluginDirs.length,
          nonProviderPluginReaddirs: pluginDirs.filter((dir) => !isInside(dir, providerRoot)).length,
        },
      };
    };

    const unexpectedNativeCliRunner = vi.fn<NativeCliRunner>(async () => {
      throw new Error('Unexpected native CLI call');
    });
    const runConfigCli = async (args: string[]) => {
      let stdout = '';
      let stderr = '';
      const measured = await measure(() => runCli(['plugin', 'config', ...args, '--json'], {
        cwd,
        env: configEnv,
        interactive: false,
        nativeCliRunner: unexpectedNativeCliRunner,
        io: {
          stdout: (text) => { stdout += text; },
          stderr: (text) => { stderr += text; },
        },
      }));
      expect(measured.value, `${args.join(' ')}: ${stdout}\n${stderr}`).toBe(0);
      return measured.counts;
    };

    try {
      const cliConsumerSet = await runConfigCli(['set', 'team/consumer', 'selected', '--value-json', '"remote"']);
      const cliConsumerGet = await runConfigCli(['get', 'team/consumer', 'selected']);
      const cliConsumerUnset = await runConfigCli(['unset', 'team/consumer', 'selected']);
      const cliProviderSet = await runConfigCli([
        'set', 'team/provider', 'registry', '--value-json', '[{"key":"remote","label":"Remote"}]',
      ]);
      const cliProviderUnset = await runConfigCli(['unset', 'team/provider', 'registry']);
      const cliSuggestions = await runConfigCli(['suggestions', 'team/consumer', 'suggested']);
      const cliSetApply = await runConfigCli([
        'set', 'team/consumer', 'selected', '--value-json', '"remote"', '--apply', '--yes',
      ]);
      const cliApply = await runConfigCli(['apply', 'team/consumer', '--yes']);

      const dependencies = createTuiControllerDependencies(createCliExecutionContext({
        cwd,
        env: configEnv,
        interactive: false,
        nativeCliRunner: unexpectedNativeCliRunner,
      }));
      const signal = new AbortController().signal;
      const tuiGetConfigPage = await measure(async () => {
        const page = await dependencies.getConfigPage!('team/consumer', {}, signal);
        expect(page.groups.length).toBeGreaterThan(0);
      });
      const tuiGetConfigReferenceContext = await measure(async () => {
        const referenceContext = await dependencies.getConfigReferenceContext!(
          'team/consumer', {}, { updates: {}, removes: [] }, signal,
        );
        expect(Object.keys(referenceContext.selections).length).toBeGreaterThan(0);
      });
      const tuiGetConfigSuggestions = await measure(async () => {
        const suggestionResult = await dependencies.getConfigSuggestions!(
          { pluginId: 'team/consumer', options: {}, fieldPath: ['suggested'] },
          (prepared) => prepared.run(),
          signal,
        );
        expect(suggestionResult).toMatchObject({ status: 'ok', items: [{ value: 'remote' }] });
      });
      const tuiConfigResetReview = await measure(async () => {
        const evidence = await dependencies.prepareReviewEvidence!(
          { kind: 'configReset', pluginId: 'team/consumer', scope: 'user' },
          signal,
          () => undefined,
        );
        expect(evidence.config?.impactState).toBe('known');
      });

      const cases = {
        cliConsumerSet,
        cliConsumerGet,
        cliConsumerUnset,
        cliProviderSet,
        cliProviderUnset,
        cliSuggestions,
        cliSetApply,
        cliApply,
        tuiGetConfigPage: tuiGetConfigPage.counts,
        tuiGetConfigReferenceContext: tuiGetConfigReferenceContext.counts,
        tuiGetConfigSuggestions: tuiGetConfigSuggestions.counts,
        tuiConfigResetReview: tuiConfigResetReview.counts,
      };
      const exactConsumerRead = {
        treeReads: 0,
        consumerManifestReads: 1,
        providerManifestReads: 1,
        unrelatedManifestReads: 0,
        unrelatedPayloadReads: 0,
        pluginDirReaddirs: 0,
      };
      const summary = {
        name: 'plugin-config-catalog-reads-warm',
        budget: {
          pureConsumer: exactConsumerRead,
          pureProviderMaxManifestReads: 1,
          suggestions: { treeReads: 0, consumerManifestReads: 1, unrelatedManifestReads: 0, unrelatedPayloadReads: 0, nonProviderPluginReaddirs: 0 },
          apply: { treeReads: 1 },
        },
        cases,
      };
      printPerfSummary(summary);

      expect(cliConsumerSet).toMatchObject(exactConsumerRead);
      expect(cliConsumerGet).toMatchObject(exactConsumerRead);
      expect(cliConsumerUnset).toMatchObject(exactConsumerRead);

      for (const providerCase of [cliProviderSet, cliProviderUnset]) {
        expect(providerCase).toMatchObject({
          treeReads: 0,
          unrelatedPayloadReads: 0,
          pluginDirReaddirs: 0,
        });
        expect(providerCase.providerManifestReads).toBeLessThanOrEqual(1);
        expect(providerCase.consumerManifestReads).toBeLessThanOrEqual(1);
        expect(providerCase.unrelatedManifestReads).toBeLessThanOrEqual(1);
      }

      for (const suggestionCase of [cliSuggestions, tuiGetConfigSuggestions.counts]) {
        expect(suggestionCase).toMatchObject({
          treeReads: 0,
          consumerManifestReads: 1,
          unrelatedManifestReads: 0,
          unrelatedPayloadReads: 0,
          nonProviderPluginReaddirs: 0,
        });
        expect(suggestionCase.providerManifestReads).toBeGreaterThanOrEqual(1);
      }

      expect(cliSetApply.treeReads).toBe(1);
      expect(cliSetApply.pluginDirReaddirs).toBeGreaterThan(0);
      expect(cliApply.treeReads).toBe(1);

      expect(tuiGetConfigPage.counts).toMatchObject(exactConsumerRead);
      expect(tuiGetConfigReferenceContext.counts).toMatchObject(exactConsumerRead);
      expect(tuiConfigResetReview.counts).toMatchObject(exactConsumerRead);
    } finally {
      readdir.mockRestore();
      readFile.mockRestore();
    }
  });

  it('fans out remote work only through explicit sync', async () => {
    let active = 0;
    let maximumActive = 0;
    const observe = async <T>(operation: () => Promise<T>): Promise<T> => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 25));
      try {
        return await operation();
      } finally {
        active -= 1;
      }
    };
    const providers = {
      git: (source: Parameters<typeof catalogGitProviderInternal.resolve>[0], options: Parameters<typeof catalogGitProviderInternal.resolve>[1]) =>
        observe(() => catalogGitProviderInternal.resolve(source, options)),
      path: (source: Parameters<typeof catalogPathProviderInternal.resolve>[0], options: Parameters<typeof catalogPathProviderInternal.resolve>[1]) =>
        observe(() => catalogPathProviderInternal.resolve(source, options)),
    };

    await Promise.all(['git-a', 'git-b', 'path-a', 'path-b'].map((sourceId) =>
      syncCatalogSourceGeneration({
        sourceId,
        cliVersion: '1.0.0',
        env: fanoutEnv,
        impactConfirmed: true,
        runtime: { providers },
      })));

    expect(maximumActive).toBe(4);
  });

  it('fails a local remote deadline within budget and confirms process cleanup', async () => {
    let pid = 0;
    setNativeCliRunnerOverrideForTests((invocation) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [syntheticProcessPath], {
        env: invocation.env,
        stdio: 'ignore',
      });
      pid = child.pid ?? 0;
      const abort = () => child.kill('SIGKILL');
      invocation.signal?.addEventListener('abort', abort, { once: true });
      child.once('exit', (code) => {
        invocation.signal?.removeEventListener('abort', abort);
        if (invocation.signal?.aborted) {
          reject(new NativeCliError({
            invocation,
            exitCode: 1,
            stdout: '',
            stderr: '',
            cause: invocation.signal.reason,
            reason: 'aborted',
          }));
          return;
        }
        resolve({ exitCode: code ?? 1, stdout: '', stderr: '' });
      });
    }));
    const deadlineEnv = {
      ...fanoutEnv,
      AW_HOME: path.join(root, 'deadline-aw-home'),
      AW_CATALOG_REMOTE_TIMEOUT_MS: '100',
    };
    const startedAt = performance.now();
    let failure: Error;
    try {
      failure = await catalogGitProviderInternal.resolve({
        id: 'deadline',
        type: 'git',
        primary: true,
        url: path.join(root, 'deadline-remote.git'),
        refPolicy: { type: 'explicit', ref: 'refs/heads/main' },
      }, {
        cliVersion: '1.0.0',
        env: deadlineEnv,
      }).then(
        () => new Error('Expected the remote deadline to fail.'),
        (error: unknown) => error as Error,
      );
    } finally {
      setNativeCliRunnerOverrideForTests(null);
    }
    const elapsedMs = performance.now() - startedAt;
    expect(failure.message).toContain('AW_CATALOG_REMOTE_TIMEOUT_MS=100');
    expect(pid).toBeGreaterThan(0);
    const deadline = performance.now() + BUDGET_MS;
    let alive = true;
    while (alive && performance.now() < deadline) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 10));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    const summary = createPerfSummary('git-source-remote-deadline-cleanup', [elapsedMs], BUDGET_MS);
    printPerfSummary(summary);
    expect(summary.maxMs).toBeLessThanOrEqual(BUDGET_MS);
  });
});
