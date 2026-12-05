import path from 'node:path';
import fs from 'fs-extra';
import { beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../../src/index.js';
import type { PluginMeta } from '../../src/types.js';
import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import { readCatalogSourcesConfigSnapshot } from '../../src/utils/catalog-sources.js';
import {
  readPluginConfigStore,
  resolvePluginConfigStorePath,
} from '../../src/utils/plugin-config.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { createCommandTestTiming } from '../helpers/command-timing.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import {
  addProjectFixtureRoots,
  createCodexNativeTestRuntime,
  installFixturePlugin,
  readCatalogLogicalIdentity,
  readFixtureRequirements,
  reinstallWriteCommand,
  replaceCatalogSourcesConfig,
  snapshotRegularTree,
  syncWriteCommand,
  writeDynamicRoleRenderer,
} from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

describe('five namespaced write commands', () => {
  beforeEach(async () => {
    installNativeTestDiscovery({ platforms: ['codex', 'claude'] });
    await fs.ensureDir(path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, '.git'));
  });

  it('requires confirmation before resetting and applying config, then applies after confirmation', async (test) => {
    const timing = createCommandTestTiming(test);
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'dependency-config-source');
    const definitions: Array<{
      name: string;
      dependencies?: string[];
      configureManifest?: (manifest: PluginMeta['manifest']) => void;
    }> = [
      { name: 'leaf' },
      {
        name: 'root',
        dependencies: ['leaf'],
        configureManifest: (manifest: PluginMeta['manifest']) => {
          manifest.platforms = ['codex'];
          manifest.config = {
            schemaVersion: 5,
            fields: { mode: { type: 'string', default: 'safe' } },
          };
          manifest.artifacts = { configKeys: ['mode'], scopes: ['project'] };
          manifest.scripts = {
            artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } },
          };
        },
      },
    ];
    await fs.outputFile(path.join(sourceRoot, 'plugins', 'root', 'scripts', 'render.mjs'), [
      'import fs from "node:fs"; const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'console.log(JSON.stringify({ version: 3, components: c.allowedOutputKinds.includes("instruction") ? [{ id: "mode", name: "mode", kind: "instruction", content: { title: "Mode", content: `mode=${c.config.values.mode}`, coverage: ["main"] } }] : [], omitted: [], unmet: [] }));',
    ].join('\n'));
    await createDependencyCatalogSnapshotFixture(sourceRoot, definitions);
    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });
    const runtime = await createCodexNativeTestRuntime(isolation);
    const nativeCliRunner = runtime.nativeCliRunner;
    const installed = await timing.measure('command', 'fixture install', () => installFixturePlugin(['team/root'], {
      cwd: isolation.layout.fixtureCwd,
      platform: 'codex',
      scope: 'project',
    }, { env: isolation.env, nativeCliRunner }));
    expect(installed.overallState, JSON.stringify(installed.rebuildResults)).toBe('succeeded');

    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const logicalIdentity = await readCatalogLogicalIdentity(sourceRoot);
    const outputRoots = [
      path.join(isolation.layout.fixtureCwd, '.codex'),
      isolation.env.CODEX_HOME!,
      path.join(isolation.env.AW_HOME!, 'platforms', 'codex'),
    ];
    const readOutputs = () => Promise.all(outputRoots.map(async (root) => (
      await fs.pathExists(root) ? snapshotRegularTree(root) : null
    )));
    const configFile = resolvePluginConfigStorePath({
      sourceId: 'team',
      pluginName: 'root',
      scope: 'user',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
    });
    const saveMode = async (mode: string) => {
      const output = createCapturedCliIo();
      expect(await runCli([
        'plugin', 'config', 'set', 'team/root', 'mode', '--value-json', JSON.stringify(mode),
        '--context', 'project', '--platform', 'codex', '--json',
      ], {
        cwd: isolation.layout.fixtureCwd,
        env: isolation.env,
        io: output.io,
        interactive: false,
        nativeCliRunner,
      })).toBe(0);
      expect(JSON.parse(output.readStdout())).toMatchObject({
        status: 'success',
        data: { configWrite: 'succeeded', apply: { reason: 'notRequested' } },
      });
    };

    await saveMode('fast');
    const applyOutput = createCapturedCliIo();
    expect(await timing.measure('command', 'plugin config apply', () => runCli([
      'plugin', 'config', 'apply', 'team/root', '--context', 'project',
      '--platform', 'codex', '--target', 'codex', '--script-timeout', '5000', '--yes', '--json',
    ], {
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      io: applyOutput.io,
      interactive: false,
      nativeCliRunner,
    })), applyOutput.readStdout()).toBe(0);
    expect(JSON.parse(applyOutput.readStdout())).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        configWrite: 'notStarted',
        apply: {
          state: 'succeeded',
          nodeResults: expect.arrayContaining([
            expect.objectContaining({
              pluginId: 'team/root',
              execution: expect.stringMatching(/^(?:applied|no-op)$/u),
            }),
            expect.objectContaining({
              pluginId: 'team/leaf',
              execution: expect.stringMatching(/^(?:applied|no-op)$/u),
            }),
          ]),
        },
      },
    });

    const configBeforeReset = await fs.readFile(configFile);
    const outputsBeforeReset = await readOutputs();
    const resetArgs = ['plugin', 'config', 'reset', 'team/root', '--context', 'project', '--platform', 'codex', '--apply'];
    const reset = async (...flags: string[]) => {
      const output = createCapturedCliIo();
      const exitCode = await runCli([...resetArgs, ...flags, '--json'], {
        cwd: isolation.layout.fixtureCwd,
        env: isolation.env,
        io: output.io,
        interactive: false,
        nativeCliRunner,
      });
      return { exitCode, receipt: JSON.parse(output.readStdout()) };
    };
    const preview = await reset();
    expect(preview).toMatchObject({
      exitCode: 3,
      receipt: {
        status: 'blocked',
        data: {
          configWrite: 'notStarted',
          confirmation: {
            required: true,
            provided: false,
            effects: expect.arrayContaining([
              expect.objectContaining({
                code: 'deletePluginConfig',
                subject: { pluginId: 'team/root', scope: 'user', target: 'codex' },
              }),
            ]),
          },
        },
        diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      },
    });
    expect(await fs.readFile(configFile)).toEqual(configBeforeReset);
    expect(await readOutputs()).toEqual(outputsBeforeReset);

    const resetApproved = await reset('--yes');
    expect(resetApproved, JSON.stringify(resetApproved)).toMatchObject({
      exitCode: 0,
      receipt: {
        status: 'success',
        data: {
          configWrite: 'succeeded',
          apply: { state: 'succeeded' },
          confirmation: { ...preview.receipt.data.confirmation, provided: true },
        },
      },
    });
    await expect(readPluginConfigStore({
      sourceId: 'team',
      sourceIdentity,
      logicalIdentity,
      pluginName: 'root',
      scope: 'user',
      platform: 'codex',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
    })).resolves.toMatchObject({ values: {} });
  }, 30_000);

  it('keeps a dual-platform dependency on the platform required by a Codex-only root', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'platform-closure-source');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf' },
      {
        name: 'root',
        dependencies: ['leaf'],
        configureManifest: (manifest) => {
          manifest.platforms = ['codex'];
        },
      },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }],
      },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });

    const result = await installFixturePlugin(['team/root'], {
      cwd: isolation.layout.fixtureCwd,
      platform: 'codex',
      scope: 'project',
    }, await createCodexNativeTestRuntime(isolation));

    expect(result.overallState, JSON.stringify(result.rebuildResults)).toBe('succeeded');
    expect(result.rebuildResults.every((entry) => entry.target.platform === 'codex')).toBe(true);
    expect(result.receiptTargets).toEqual([
      expect.objectContaining({ pluginId: 'team/leaf', platform: 'codex' }),
      expect.objectContaining({ pluginId: 'team/root', platform: 'codex' }),
    ]);
    expect(result.dependencyPlan?.targets.find((target) => target.pluginId === 'team/leaf'))
      .toMatchObject({ platform: 'codex', requiredBy: ['team/root'] });
    await expect(fs.pathExists(path.join(isolation.layout.fixtureCwd, '.claude'))).resolves.toBe(false);
  });

  it('reuses each successful renderer batch per render unit during execution', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const runtime = { env: isolation.env, ...await createCodexNativeTestRuntime(isolation) };
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'prepared-renderer-source');
    const counterRoot = path.join(isolation.layout.fixtureCwd, 'prepared-renderer-counts');
    await fs.ensureDir(counterRoot);
    const configure = () => (manifest: PluginMeta['manifest']) => {
      manifest.platforms = ['codex'];
      manifest.scripts = {
        artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } },
      };
      manifest.artifacts = { configKeys: [], scopes: ['project'] };
    };
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf', configureManifest: configure() },
      { name: 'root', dependencies: ['leaf'], configureManifest: configure() },
    ]);
    await Promise.all([
      writeDynamicRoleRenderer({
        pluginRoot: path.join(sourceRoot, 'plugins', 'leaf'),
        roleKey: 'leaf-role',
        counterRoot,
      }),
      writeDynamicRoleRenderer({
        pluginRoot: path.join(sourceRoot, 'plugins', 'root'),
        roleKey: 'root-role',
        counterRoot,
      }),
    ]);
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'leaf', configureManifest: configure() },
      { name: 'root', dependencies: ['leaf'], configureManifest: configure() },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }],
      },
      expectedDigest: snapshot.digest,
      env: isolation.env,
    });

    const result = await installFixturePlugin(['team/root'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, runtime);

    expect(result.overallState, JSON.stringify(result.rebuildResults)).toBe('succeeded');
    await expect(fs.readFile(path.join(counterRoot, 'render-count-leaf.txt'), 'utf8'))
      .resolves.toBe('1');
    await expect(fs.readFile(path.join(counterRoot, 'render-count-root.txt'), 'utf8'))
      .resolves.toBe('1');
    await expect(syncWriteCommand(['team/root'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, runtime)).resolves.toMatchObject({ overallState: 'succeeded' });
    await expect(reinstallWriteCommand(['team/root'], {
      cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project',
    }, runtime)).resolves.toMatchObject({ overallState: 'succeeded' });
    for (const pluginName of ['leaf', 'root']) {
      await expect(fs.readFile(path.join(counterRoot, `render-count-${pluginName}.txt`), 'utf8'))
        .resolves.toBe('3');
    }
  });

  it('rejects a reviewed target after a save-only effective config change', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'reviewed-config-stale-source');
    const pluginRoot = path.join(sourceRoot, 'plugins', 'demo');
    await fs.outputFile(path.join(pluginRoot, 'scripts', 'render.mjs'), [
      'import fs from "node:fs"; const c=JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT,"utf8"));',
      'console.log(JSON.stringify({version:3,components:c.allowedOutputKinds.includes("instruction")?[{id:"instruction",name:"instruction",kind:"instruction",content:{title:"Reviewed",content:"reviewed output",coverage:["main"]}}]:[],omitted:[],unmet:[]}));',
    ].join('\n'));
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
      manifest.config = {
        fields: {
          mode: { type: 'string', default: 'safe' },
        },
      };
      manifest.scripts = {
        artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } },
      };
      manifest.artifacts = { configKeys: [], scopes: ['user', 'project'] };
      manifest.platforms = ['codex'];
    });
    const source = { id: 'team', type: 'path', primary: true, path: sourceRoot } as const;
    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const logicalIdentity = await readCatalogLogicalIdentity(sourceRoot);
    const initial = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: initial.digest,
      env: isolation.env,
    });
    const { nativeCliRunner } = await createCodexNativeTestRuntime(isolation);
    const runtime = { env: isolation.env, nativeCliRunner };
    const reviewed = await installFixturePlugin(['team/demo'], {
      cwd: isolation.layout.fixtureCwd,
      platform: 'codex',
      scope: 'project',
    }, { ...runtime, previewOperationPlan: true });

    expect(reviewed.operationPlan?.evidence.configDigests).toEqual(['project', 'user'].map((scope) => ({
      pluginId: 'team/demo', scope, platform: 'codex', digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    })));
    expect(reviewed.operationPlan?.deploymentPlans?.flatMap((plan) => plan.effects)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'publish-package' }),
    ]));
    const configWrite = createCapturedCliIo();
    expect(await runCli([
      'plugin', 'config', 'set', 'team/demo', 'mode', '--value-json', '"strict"', '--context', 'project', '--json',
    ], {
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      io: configWrite.io,
      interactive: false,
      nativeCliRunner,
    })).toBe(0);
    expect(JSON.parse(configWrite.readStdout())).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        configWrite: 'succeeded',
        apply: { state: 'skipped', reason: 'notRequested', nodeResults: [], rootResults: [] },
      },
    });
    const intentLocation = {
      scope: 'project' as const,
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
    };
    await addProjectFixtureRoots({ cwd: isolation.layout.fixtureCwd, env: isolation.env, selectors: ['team/demo'] });
    const intentBeforeExecution = await readFixtureRequirements(intentLocation);
    const nativeCallsBeforeExecution = nativeCliRunner.mock.calls.length;

    const stale = await installFixturePlugin(['team/demo'], {
      cwd: isolation.layout.fixtureCwd,
      platform: 'codex',
      scope: 'project',
    }, {
      ...runtime,
      expectedPlanFingerprint: reviewed.operationPlan!.planFingerprint,
    });

    expect(stale.targetResults).toEqual([
      expect.objectContaining({ errorCode: 'operationPlanStale', state: 'failed' }),
    ]);
    await expect(readFixtureRequirements(intentLocation)).resolves.toEqual(intentBeforeExecution);
    await expect(readPluginConfigStore({
      sourceId: 'team',
      sourceIdentity,
      logicalIdentity,
      pluginName: 'demo',
      scope: 'project',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
    })).resolves.toMatchObject({ values: { mode: 'strict' } });
    await expect(fs.pathExists(path.join(isolation.layout.fixtureCwd, '.codex', 'config.toml')))
      .resolves.toBe(false);
    const nativeWriteCalls = nativeCliRunner.mock.calls.slice(nativeCallsBeforeExecution)
      .filter(([invocation]) => invocation.args.some((arg) =>
        arg === 'add' || arg === 'remove'));
    expect(nativeWriteCalls).toEqual([]);
  });
});
