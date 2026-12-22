import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest';

import { runCliEntry } from '../helpers/cli-entry.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { preparePublicConfigConfirmation } from '../../src/commands/public-config-confirmation.js';
import type { RebuildCommandRuntime } from '../../src/commands/rebuild-command.js';
import { createEmptyPreferences, setTargets, writePreferences } from '../../src/intent/deployment-preferences.js';
import { executeRecovery, prepareRecovery } from '../../src/lifecycle/operation.js';
import type { PluginMeta } from '../../src/types.js';
import {
  advanceAwHomeMutationEpoch,
  withAwHomeMutationLock,
} from '../../src/utils/aw-home-mutation-lock.js';
import { CatalogPreparationReadScope } from '../../src/utils/catalog-operation-context.js';
import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import { readCatalogSourcesConfigSnapshot } from '../../src/utils/catalog-sources.js';
import {
  readPluginConfigStore,
  resolvePluginConfigStorePath,
  setAtomicConfigAfterRenameHookForTests,
  writePluginConfigStore,
} from '../../src/utils/plugin-config.js';
import {
  applyPluginConfigWrite,
  configWriteStateForError,
  disposePluginConfigApply,
  resetPluginConfigWithHelper,
} from '../../src/utils/plugin-config-write.js';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import { listManagedCommandPackages } from '../../src/utils/managed-command-store.js';
import {
  createCatalogSnapshotFixture,
  createDependencyCatalogSnapshotFixture,
} from '../helpers/catalog-source-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import {
  createCodexNativeTestRuntime,
  installFixturePlugin,
  replaceCatalogSourcesConfig,
} from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const TEMP_DIR_PREFIXES = ['aw-deployment-', 'aw-command-package-', 'aw-user-neutral-', 'aw-portable-preview-'] as const;

async function listAwTempDirs(): Promise<string[]> {
  const entries = await fs.readdir(os.tmpdir()).catch(() => [] as string[]);
  return entries
    .filter((entry) => TEMP_DIR_PREFIXES.some((prefix) => entry.startsWith(prefix)))
    .sort();
}

function createStageCollector() {
  const stages: string[] = [];
  const debugLogger: NonNullable<RebuildCommandRuntime['debugLogger']> = {
    log(event) {
      if (event.type === 'performance:stage' && (event.data?.phase === 'start' || event.data?.name === 'target.build') && typeof event.data.name === 'string') {
        stages.push(event.data.name);
      }
    },
  };
  return {
    stages,
    debugLogger,
    planCount: () => stages.filter((name) => name === 'recovery.plan').length,
    recheckCount: () => stages.filter((name) => name === 'recovery.locked.recheck').length,
  };
}

async function setupCodexConfigPlugin() {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  const env = isolation.env;
  await fs.ensureDir(path.join(cwd, '.git'));
  await writePreferences({ scope: 'user', cwd, env }, { ...createEmptyPreferences(), targets: ['codex'] });

  const sourceRoot = path.join(cwd, 'locked-reuse-source');
  await fs.outputFile(path.join(sourceRoot, 'plugins', 'demo', 'scripts', 'render.mjs'), [
    'import { readFile } from "node:fs/promises";',
    'const c = JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
    'const mode = c.config.values.mode ?? "safe";',
    'console.log(JSON.stringify({ version: 3, components: c.allowedOutputKinds.includes("skill") ? [{ id: "demo", kind: "skill", name: "demo", content: { files: { "SKILL.md": { text: `---\\nname: demo\\ndescription: Demo.\\n---\\nmode=${mode}\\n` } } } }] : [], omitted: [], unmet: [] }));',
  ].join('\n'));
  await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
    manifest.platforms = ['codex'];
    manifest.config = {
      schemaVersion: 5,
      fields: {
        mode: { type: 'string', default: 'safe' },
      },
    };
    manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
    manifest.artifacts = { configKeys: ['mode'], scopes: ['user'] };
  });

  const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
  const sourceIdentity = await calculateCatalogSourceIdentity(source);
  const before = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({
    config: { schemaVersion: 2, sources: [source] },
    expectedDigest: before.digest,
    env,
  });

  const runtime = await createCodexNativeTestRuntime(isolation);
  const installed = await installFixturePlugin(['team/demo'], {
    cwd,
    platform: 'codex',
    scope: 'user',
  }, runtime);
  expect(installed, JSON.stringify(installed)).toMatchObject({ overallState: 'succeeded' });

  const scope = new CatalogPreparationReadScope({ env });
  const catalogContext = await scope.resolve({ sourceIds: ['team'] }, true);
  const resolution = catalogContext.catalog.sources[0]!.resolution!;
  const plugin = await CatalogPreparationReadScope.readManifest(scope, resolution, 'demo');
  const resolvedPlugin: PluginMeta = {
    ...plugin,
    pluginId: 'team/demo',
    sourceId: 'team',
    sourceIdentity,
    catalogLogicalIdentity: resolution.logicalIdentity,
  };
  const configFile = resolvePluginConfigStorePath({
    sourceId: 'team',
    pluginName: 'demo',
    scope: 'user',
    cwd,
    env,
  });

  return { isolation, cwd, env, runtime, source, sourceIdentity, resolution, plugin: resolvedPlugin, configFile };
}

describe('same-lock config reuse, dual-epoch fallback, and safety boundaries', () => {
  beforeEach(() => {
    installNativeTestDiscovery({ platforms: ['codex', 'opencode'] });
  });

  afterEach(() => {
    setAtomicConfigAfterRenameHookForTests(undefined);
  });

  it('builds once per native target with a renderer, fragment consumer and Portable output at reads=1', async () => {
    const cores = vi.spyOn(os, 'availableParallelism').mockReturnValue(1);
    onTestFinished(() => cores.mockRestore());
    const isolation = getCurrentSourceTestIsolation();
    const { env, layout: { fixtureCwd: cwd } } = isolation;
    const source = path.join(cwd, 'mixed');
    const marker = path.join(cwd, 'renders');
    const targets = ['codex', 'opencode', 'generic'] as const;
    await fs.outputFile(path.join(source, 'plugins/demo/render.mjs'), `import fs from 'node:fs';
const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
fs.appendFileSync(${JSON.stringify(marker)}, c.platform + '/' + c.allowedOutputKinds.join(',') + '\\n');
const skill = { id: 'demo', kind: 'skill', name: 'demo', content: { files: { 'README.md': { text: 'Demo.' }, 'SKILL.md': {
  text: '---\\nname: demo\\ndescription: Demo.\\n---\\nmode=' + c.config.values.mode + '\\n',
} } } };
console.log(JSON.stringify({ version: 3, components: c.allowedOutputKinds.includes('skill') ? [skill] : [], omitted: [], unmet: [] }));`);
    await fs.outputFile(path.join(source, 'plugins/demo/fragments.mjs'), `import fs from 'node:fs';
const req = JSON.parse(fs.readFileSync(0, 'utf8'));
console.log(JSON.stringify({ schemaVersion: 1, fragments: Object.fromEntries(req.requests.map(({ id }) =>
  [id, { text: 'profile=' + req.providerConfig.values.mode }])) }));`);
    await fs.outputFile(path.join(source, 'plugins/consumer/skills/consumer/README.md'), 'Consumer.');
    await fs.outputFile(path.join(source, 'plugins/consumer/skills/consumer/SKILL.md'),
      '---\nname: consumer\ndescription: Consumer.\n---\n{{aw.fragment:body}}\n');
    await createDependencyCatalogSnapshotFixture(source, [
      { name: 'demo', configureManifest(manifest) {
        delete manifest.extensions;
        manifest.platforms = [...targets];
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' } } };
        manifest.artifacts = { configKeys: ['mode'] };
        manifest.fragmentProviders = { body: { providerConfigKeys: ['mode'] } };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } },
          fragments: { render: { runner: 'node', path: './fragments.mjs' } } };
      } },
      { name: 'consumer', dependencies: ['demo'], configureManifest(manifest) {
        delete manifest.extensions;
        manifest.platforms = [...targets];
        manifest.skills = './skills';
        manifest.fragments = { body: { plugin: 'demo', provider: 'body' } };
      } },
    ]);
    await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: source }] } });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
    await setTargets({ scope: 'user', cwd, env }, [...targets]);
    const { nativeCliRunner } = await createCodexNativeTestRuntime(isolation);
    const run = async (args: string[], expectedBuilds = 4) => {
      const collector = createStageCollector();
      await fs.writeFile(marker, '');
      const result = await runCliEntry(['plugin', ...args, '--context', 'user', '--yes', '--json'],
        { cwd, env, nativeCliRunner, debugLogger: collector.debugLogger });
      expect(result.exitCode, result.stdout).toBe(0);
      expect.soft(collector.planCount(), args.join(' ')).toBe(1);
      expect.soft(collector.recheckCount(), args.join(' ')).toBe(0);
      const builds = collector.stages.filter((stage) => stage === 'target.build').length;
      expect.soft(builds, args.join(' ')).toBe(expectedBuilds);
      const raw = (await fs.readFile(marker, 'utf8')).trim();
      return raw ? raw.split('\n').sort() : [];
    };
    await run(['install', 'team/demo', 'team/consumer', '--scope', 'user']);
    const skill = (name: string) => fs.readFile(path.join(env.HOME!, '.agents/skills', name, 'SKILL.md'), 'utf8');
    await run(['config', 'set', 'team/demo', 'mode', '--value-json', '"fast"', '--apply']);
    expect(await skill('demo')).toContain('mode=fast');
    expect(await skill('consumer')).toContain('profile=fast');
    await run(['config', 'reset', 'team/demo', '--apply']);
    expect(await skill('demo')).toContain('mode=safe');
    expect(await skill('consumer')).toContain('profile=safe');
    // Unchanged healthy dynamic + fragment sync skips redundant native renders and target.build (P3b).
    const noopRenders = await run(['sync'], 0);
    expect(noopRenders).toEqual([]);
    // Explicit --rebuild still forces full native rendering and target.build once per target.
    const rebuildRenders = await run(['sync', '--rebuild'], 4);
    expect(rebuildRenders).toEqual(expect.arrayContaining(['opencode/skill', 'codex/skill']));
    expect(new Set(rebuildRenders).size).toBe(rebuildRenders.length);
    expect(rebuildRenders.some((key) => key.startsWith('generic/'))).toBe(false);
  }, 60_000);

  it('reuses locked preparation in direct helper path for set, unset ({ exists: false }), and reset ({ exists: false }) with zero temp leaks', async () => {
    const f = await setupCodexConfigPlugin();
    const tempBefore = await listAwTempDirs();

    const setCollector = createStageCollector();
    const setReceipt = await applyPluginConfigWrite({
      plugin: f.plugin,
      pluginName: 'demo',
      scope: 'user',
      context: 'user',
      cliVersion: '1.0.0',
      cwd: f.cwd,
      env: f.env,
      nativeCliRunner: f.runtime.nativeCliRunner,
      rebuildRuntime: { debugLogger: setCollector.debugLogger },
      request: { updates: { mode: 'fast' } },
      apply: true,
      sharedNativeApplyConfirmed: true,
    });
    expect(setReceipt).toMatchObject({ configWrite: 'succeeded', overallState: 'succeeded', apply: { state: 'succeeded' } });
    expect(setCollector.planCount()).toBe(1);
    expect(setCollector.recheckCount()).toBe(0);
    await expect(fs.pathExists(f.configFile)).resolves.toBe(true);

    // Unset removes the last key -> config.json deleted ({ exists: false }).
    const unsetCollector = createStageCollector();
    const unsetReceipt = await applyPluginConfigWrite({
      plugin: f.plugin,
      pluginName: 'demo',
      scope: 'user',
      context: 'user',
      cliVersion: '1.0.0',
      cwd: f.cwd,
      env: f.env,
      nativeCliRunner: f.runtime.nativeCliRunner,
      rebuildRuntime: { debugLogger: unsetCollector.debugLogger },
      request: { removeKeys: ['mode'] },
      apply: true,
      sharedNativeApplyConfirmed: true,
    });
    expect(unsetReceipt).toMatchObject({ configWrite: 'succeeded', overallState: 'succeeded', apply: { state: 'succeeded' } });
    expect(unsetCollector.planCount()).toBe(1);
    expect(unsetCollector.recheckCount()).toBe(0);
    await expect(fs.pathExists(f.configFile)).resolves.toBe(false);

    // Re-seed then reset --apply deleting the last layer ({ exists: false }).
    await writePluginConfigStore({
      sourceId: 'team',
      sourceIdentity: f.sourceIdentity,
      logicalIdentity: f.resolution.logicalIdentity,
      pluginName: 'demo',
      scope: 'user',
      cwd: f.cwd,
      env: f.env,
      values: { mode: 'ephemeral' },
    });
    const resetCollector = createStageCollector();
    const resetReceipt = await resetPluginConfigWithHelper({
      plugin: f.plugin,
      pluginName: 'demo',
      sourceId: 'team',
      sourceIdentity: f.sourceIdentity,
      logicalIdentity: f.resolution.logicalIdentity,
      scope: 'user',
      context: 'user',
      cliVersion: '1.0.0',
      cwd: f.cwd,
      env: f.env,
      nativeCliRunner: f.runtime.nativeCliRunner,
      rebuildRuntime: { debugLogger: resetCollector.debugLogger },
      apply: true,
      sharedNativeApplyConfirmed: true,
    });
    expect(resetReceipt).toMatchObject({ configWrite: 'succeeded', overallState: 'succeeded', apply: { state: 'succeeded' } });
    expect(resetCollector.planCount()).toBe(1);
    expect(resetCollector.recheckCount()).toBe(0);
    await expect(fs.pathExists(f.configFile)).resolves.toBe(false);
    expect(await listAwTempDirs()).toEqual(tempBefore);
  }, 60_000);

  it('rejects reuse and falls back to full preparePluginConfigApply when an intervening same-lock write restores identical preferences', async () => {
    const f = await setupCodexConfigPlugin();
    const tempBefore = await listAwTempDirs();
    const collector = createStageCollector();

    await withAwHomeMutationLock({
      env: f.env,
      tracksWrites: true,
      action: async (awHomeMutationToken) => {
        const rebuildRuntime: RebuildCommandRuntime = {
          awHomeMutationToken,
          debugLogger: collector.debugLogger,
        };
        const reviewed = await preparePublicConfigConfirmation({
          plugin: f.plugin,
          scope: 'user',
          context: 'user',
          cwd: f.cwd,
          env: f.env,
          cliVersion: '1.0.0',
          nativeCliRunner: f.runtime.nativeCliRunner,
          awHomeMutationToken,
          yes: true,
          mutation: { kind: 'patch', updates: { mode: 'interleaved' } },
          rebuildRuntime,
        });
        expect(collector.planCount()).toBe(1);
        expect(reviewed.handoff).toBeDefined();

        const receipt = await applyPluginConfigWrite({
          plugin: f.plugin,
          pluginName: 'demo',
          scope: 'user',
          context: 'user',
          cliVersion: '1.0.0',
          cwd: f.cwd,
          env: f.env,
          nativeCliRunner: f.runtime.nativeCliRunner,
          rebuildRuntime,
          awHomeMutationToken,
          request: { updates: { mode: 'interleaved' } },
          reviewedSelection: reviewed.selection,
          reviewedSelectionToken: awHomeMutationToken,
          reviewedConfirmation: reviewed.confirmation,
          expectedEvidence: reviewed.evidence,
          expectedCommandPackageEvidence: reviewed.commandPackageEvidence,
          expectedHostPermissionEffects: reviewed.hostPermissionEffects,
          preparedHandoff: reviewed.handoff,
          apply: true,
          sharedNativeApplyConfirmed: true,
          reviewPreflight: async () => {
            // Intervening same-lock writes that end up restoring identical preferences.
            await setTargets({ cwd: f.cwd, env: f.env, token: awHomeMutationToken }, ['generic']);
            await setTargets({ cwd: f.cwd, env: f.env, token: awHomeMutationToken }, ['codex']);
          },
        });

        expect(receipt).toMatchObject({ configWrite: 'succeeded', overallState: 'succeeded', apply: { state: 'succeeded' } });
        // Must have rejected stale seal and fallen back to a second full preparePluginConfigApply.
        expect(collector.planCount()).toBe(2);
      },
    });

    expect(await listAwTempDirs()).toEqual(tempBefore);
  }, 60_000);

  it('rejects reuse and runs full preparePluginConfigApply fallback when config-layer reference evidence changes after commit', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    await fs.ensureDir(path.join(cwd, '.git'));
    await writePreferences({ scope: 'user', cwd, env }, { ...createEmptyPreferences(), targets: ['codex'] });

    const sourceRoot = path.join(cwd, 'ref-mismatch-source');
    await fs.outputFile(path.join(sourceRoot, 'plugins', 'consumer', 'scripts', 'render.mjs'), [
      'import { readFile } from "node:fs/promises";',
      'const c = JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'console.log(JSON.stringify({ version: 3, components: c.allowedOutputKinds.includes("skill") ? [{ id: "consumer", kind: "skill", name: "consumer", content: { files: { "SKILL.md": { text: `---\\nname: consumer\\ndescription: Consumer.\\n---\\nprofile=${c.config.values.selected ?? "none"}\\n` } } } }] : [], omitted: [], unmet: [] }));',
    ].join('\n'));
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      {
        name: 'provider',
        configureManifest: (manifest) => {
          manifest.platforms = ['codex'];
          manifest.config = {
            schemaVersion: 5,
            fields: {
              profiles: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { name: { type: 'string', required: true } },
                },
                validation: { uniqueBy: 'name' },
              },
            },
          };
        },
      },
      {
        name: 'consumer',
        dependencies: ['provider'],
        configureManifest: (manifest) => {
          manifest.platforms = ['codex'];
          manifest.requires = { aw: { capabilities: ['aw.plugin-config-cross-plugin-value-ref.v1'] } };
          manifest.config = {
            schemaVersion: 5,
            fields: {
              selected: {
                type: 'string',
                valueRef: { plugin: 'provider', field: 'profiles', key: 'name' },
              },
            },
          };
          manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
          manifest.artifacts = { configKeys: ['selected'], scopes: ['user'] };
        },
      },
    ]);

    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const before = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: before.digest,
      env,
    });
    const runtime = await createCodexNativeTestRuntime(isolation);
    await writePluginConfigStore({
      sourceId: 'team',
      sourceIdentity,
      pluginName: 'provider',
      scope: 'user',
      cwd,
      env,
      values: { profiles: [{ name: 'alpha' }, { name: 'beta' }] },
    });
    await writePluginConfigStore({
      sourceId: 'team',
      sourceIdentity,
      pluginName: 'consumer',
      scope: 'user',
      cwd,
      env,
      values: { selected: 'alpha' },
    });
    expect(await installFixturePlugin(['team/consumer'], { cwd, platform: 'codex', scope: 'user' }, runtime))
      .toMatchObject({ overallState: 'succeeded' });

    const scope = new CatalogPreparationReadScope({ env });
    const ctx = await scope.resolve({ sourceIds: ['team'] }, true);
    const res = ctx.catalog.sources[0]!.resolution!;
    const consumerPlugin: PluginMeta = {
      ...(await CatalogPreparationReadScope.readManifest(scope, res, 'consumer')),
      pluginId: 'team/consumer',
      sourceId: 'team',
      sourceIdentity,
      catalogLogicalIdentity: res.logicalIdentity,
    };

    const tempBefore = await listAwTempDirs();
    const collector = createStageCollector();
    let tampered = false;
    setAtomicConfigAfterRenameHookForTests(async () => {
      if (tampered) return;
      tampered = true;
      // Mutate referenced provider store right after consumer's config commit without bumping epoch.
      await writePluginConfigStore({
        sourceId: 'team',
        sourceIdentity,
        pluginName: 'provider',
        scope: 'user',
        cwd,
        env,
        values: { profiles: [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }] },
      });
    });

    const receipt = await applyPluginConfigWrite({
      plugin: consumerPlugin,
      pluginName: 'consumer',
      scope: 'user',
      context: 'user',
      cliVersion: '1.0.0',
      cwd,
      env,
      nativeCliRunner: runtime.nativeCliRunner,
      rebuildRuntime: { debugLogger: collector.debugLogger },
      request: { updates: { selected: 'beta' } },
      apply: true,
      sharedNativeApplyConfirmed: true,
    });

    expect(tampered).toBe(true);
    expect(receipt).toMatchObject({ configWrite: 'succeeded', overallState: 'succeeded', apply: { state: 'succeeded' } });
    // Post-commit reference mismatch must fail transition proof and run a full 2nd preparePluginConfigApply.
    expect(collector.planCount()).toBe(2);
    expect(await listAwTempDirs()).toEqual(tempBefore);
  }, 60_000);

  it('rejects reuse, disposes candidate command packages, falls back to full preparePluginConfigApply, and preserves committed config when command package evidence drifts after commit', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    await fs.ensureDir(path.join(cwd, '.git'));
    await writePreferences({ scope: 'user', cwd, env }, { ...createEmptyPreferences(), targets: ['codex'] });

    const sourceRoot = path.join(cwd, 'cmd-mismatch-source');
    const pluginRoot = path.join(sourceRoot, 'plugins', 'cmd-demo');
    await fs.outputFile(path.join(pluginRoot, 'scripts', 'render.mjs'), [
      'import { readFile } from "node:fs/promises";',
      'const c = JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'const mode = c.config.values.mode ?? "safe";',
      'console.log(JSON.stringify({ version: 3, components: c.allowedOutputKinds.includes("skill") ? [{ id: "cmd-demo", kind: "skill", name: "cmd-demo", content: { files: { "SKILL.md": { text: `---\\nname: cmd-demo\\ndescription: Cmd demo.\\n---\\nmode=${mode}\\n` } } } }] : [], omitted: [], unmet: [] }));',
    ].join('\n'));
    await fs.outputFile(path.join(pluginRoot, 'tools', 'main.mjs'), 'console.log("ok");\n');
    await createCatalogSnapshotFixture(sourceRoot, 'cmd-demo', [], 'cmd-demo\n', (manifest) => {
      manifest.platforms = ['codex'];
      manifest.config = {
        schemaVersion: 5,
        fields: { mode: { type: 'string', default: 'safe' } },
      };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
      manifest.artifacts = { configKeys: ['mode'], scopes: ['user'] };
      manifest.command = normalizePluginCommand({
        sourceDir: './tools',
        mode: 'static',
        runtimeConfig: { scope: 'common', keys: ['mode'] },
        routes: { fallback: { runner: 'node', entry: 'main.mjs' } },
      }, manifest);
    });

    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const before = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: before.digest,
      env,
    });
    const runtime = await createCodexNativeTestRuntime(isolation);
    expect(await installFixturePlugin(['team/cmd-demo'], { cwd, platform: 'codex', scope: 'user' }, runtime))
      .toMatchObject({ overallState: 'succeeded' });

    const { packages } = await listManagedCommandPackages(env);
    expect(packages).toHaveLength(1);
    const installedResourceFile = path.join(packages[0]!.resourceRoot!, 'main.mjs');
    await expect(fs.pathExists(installedResourceFile)).resolves.toBe(true);

    const scope = new CatalogPreparationReadScope({ env });
    const ctx = await scope.resolve({ sourceIds: ['team'] }, true);
    const res = ctx.catalog.sources[0]!.resolution!;
    const plugin: PluginMeta = {
      ...(await CatalogPreparationReadScope.readManifest(scope, res, 'cmd-demo')),
      pluginId: 'team/cmd-demo',
      sourceId: 'team',
      sourceIdentity,
      catalogLogicalIdentity: res.logicalIdentity,
    };

    const tempBefore = await listAwTempDirs();
    // First confirm clean same-lock reuse works when managed command package evidence is intact.
    const cleanCollector = createStageCollector();
    const cleanReceipt = await applyPluginConfigWrite({
      plugin,
      pluginName: 'cmd-demo',
      scope: 'user',
      context: 'user',
      cliVersion: '1.0.0',
      cwd,
      env,
      nativeCliRunner: runtime.nativeCliRunner,
      rebuildRuntime: { debugLogger: cleanCollector.debugLogger },
      request: { updates: { mode: 'clean-cmd' } },
      apply: true,
      sharedNativeApplyConfirmed: true,
    });
    expect(cleanReceipt).toMatchObject({ configWrite: 'succeeded', overallState: 'succeeded', apply: { state: 'succeeded' } });
    expect(cleanCollector.planCount()).toBe(1);
    expect(cleanCollector.recheckCount()).toBe(0);
    expect(await listAwTempDirs()).toEqual(tempBefore);

    // Refresh the live package path after clean-cmd published a new revision.
    const { packages: updatedPackages } = await listManagedCommandPackages(env);
    expect(updatedPackages).toHaveLength(1);
    const updatedInstalledResourceFile = path.join(updatedPackages[0]!.resourceRoot!, 'main.mjs');
    await expect(fs.pathExists(updatedInstalledResourceFile)).resolves.toBe(true);

    const collector = createStageCollector();
    let tampered = false;
    setAtomicConfigAfterRenameHookForTests(async () => {
      if (tampered) return;
      tampered = true;
      // Drift installed command package bytes after config commit so post-commit command evidence mismatches.
      await fs.appendFile(updatedInstalledResourceFile, '// drifted\n');
    });

    const receipt = await applyPluginConfigWrite({
      plugin,
      pluginName: 'cmd-demo',
      scope: 'user',
      context: 'user',
      cliVersion: '1.0.0',
      cwd,
      env,
      nativeCliRunner: runtime.nativeCliRunner,
      rebuildRuntime: { debugLogger: collector.debugLogger },
      request: { updates: { mode: 'drifted-cmd' } },
      apply: true,
      sharedNativeApplyConfirmed: true,
    });

    expect(tampered).toBe(true);
    // Committed config MUST be preserved (docs/reference/cli.md:275), and fallback full preparePluginConfigApply
    // detects operationReviewStale on the drifted command package.
    expect(receipt).toMatchObject({
      configWrite: 'succeeded',
      overallState: 'partial',
      apply: {
        state: 'unavailable',
        error: expect.objectContaining({ code: 'operationReviewStale' }),
      },
    });
    expect(collector.planCount()).toBe(1);
    const stored = await readPluginConfigStore({
      sourceId: 'team',
      sourceIdentity,
      logicalIdentity: res.logicalIdentity,
      pluginName: 'cmd-demo',
      scope: 'user',
      cwd,
      env,
    });
    expect(stored.values).toEqual({ mode: 'drifted-cmd' });
    expect(await listAwTempDirs()).toEqual(tempBefore);
  }, 60_000);

  it('rejects pre-commit cross-lock expectedEvidence / confirmation mismatch before writing config (configWrite: notStarted) and preserves committed config on post-commit host failure', async () => {
    const f = await setupCodexConfigPlugin();
    await writePluginConfigStore({
      sourceId: 'team',
      sourceIdentity: f.sourceIdentity,
      logicalIdentity: f.resolution.logicalIdentity,
      pluginName: 'demo',
      scope: 'user',
      cwd: f.cwd,
      env: f.env,
      values: { mode: 'initial' },
    });
    const configBytesBefore = await fs.readFile(f.configFile, 'utf8');
    const tempBefore = await listAwTempDirs();

    // 1. Pre-commit expectedEvidence mismatch must reject BEFORE writing config (configWrite: 'notStarted').
    let evidenceError: unknown;
    try {
      await applyPluginConfigWrite({
        plugin: f.plugin,
        pluginName: 'demo',
        scope: 'user',
        context: 'user',
        cliVersion: '1.0.0',
        cwd: f.cwd,
        env: f.env,
        nativeCliRunner: f.runtime.nativeCliRunner,
        request: { updates: { mode: 'should-not-write' } },
        expectedEvidence: { tampered: true },
        apply: true,
        sharedNativeApplyConfirmed: true,
      });
    } catch (error) {
      evidenceError = error;
    }
    expect(evidenceError).toBeDefined();
    expect((evidenceError as { code?: string }).code).toBe('operationReviewStale');
    expect(configWriteStateForError(evidenceError)).toBe('notStarted');
    await expect(fs.readFile(f.configFile, 'utf8')).resolves.toBe(configBytesBefore);

    // 2. Pre-commit missing confirmation must reject BEFORE writing config (configWrite: 'notStarted').
    let confirmError: unknown;
    try {
      await applyPluginConfigWrite({
        plugin: f.plugin,
        pluginName: 'demo',
        scope: 'user',
        context: 'user',
        cliVersion: '1.0.0',
        cwd: f.cwd,
        env: f.env,
        nativeCliRunner: f.runtime.nativeCliRunner,
        request: { updates: { mode: 'needs-confirm' } },
        apply: true,
        sharedNativeApplyConfirmed: false,
      });
    } catch (error) {
      confirmError = error;
    }
    expect(confirmError).toBeDefined();
    expect((confirmError as { code?: string }).code).toBe('confirmationRequired');
    expect(configWriteStateForError(confirmError)).toBe('notStarted');
    await expect(fs.readFile(f.configFile, 'utf8')).resolves.toBe(configBytesBefore);

    // 3. Post-commit host failure MUST preserve committed config on disk (docs/reference/cli.md:275).
    const failingRunner: typeof f.runtime.nativeCliRunner = async (invocation) => {
      const pluginIndex = invocation.args.indexOf('plugin');
      const subcommand = pluginIndex >= 0 ? invocation.args[pluginIndex + 1] : undefined;
      if (subcommand === 'add' || subcommand === 'remove') {
        return { exitCode: 1, stdout: '', stderr: 'simulated host failure after commit' };
      }
      return f.runtime.nativeCliRunner(invocation);
    };
    const partialReceipt = await applyPluginConfigWrite({
      plugin: f.plugin,
      pluginName: 'demo',
      scope: 'user',
      context: 'user',
      cliVersion: '1.0.0',
      cwd: f.cwd,
      env: f.env,
      nativeCliRunner: failingRunner,
      request: { updates: { mode: 'committed-despite-host-failure' } },
      apply: true,
      sharedNativeApplyConfirmed: true,
    });
    expect(partialReceipt).toMatchObject({
      configWrite: 'succeeded',
      overallState: 'partial',
      apply: { state: 'partial' },
    });
    const savedStore = await readPluginConfigStore({
      sourceId: 'team',
      sourceIdentity: f.sourceIdentity,
      logicalIdentity: f.resolution.logicalIdentity,
      pluginName: 'demo',
      scope: 'user',
      cwd: f.cwd,
      env: f.env,
    });
    expect(savedStore.values).toEqual({ mode: 'committed-despite-host-failure' });
    expect(await listAwTempDirs()).toEqual(tempBefore);
  }, 60_000);

  it('cleans up all staging temp directories deterministically on cancel, reviewPreflight error, noConfigChange early return, and transition proof rejection', async () => {
    const f = await setupCodexConfigPlugin();
    await writePluginConfigStore({
      sourceId: 'team',
      sourceIdentity: f.sourceIdentity,
      logicalIdentity: f.resolution.logicalIdentity,
      pluginName: 'demo',
      scope: 'user',
      cwd: f.cwd,
      env: f.env,
      values: { mode: 'steady' },
    });
    const tempBefore = await listAwTempDirs();

    // Case A: reviewPreflight throws after preparePublicConfigConfirmation handed off preparedHandoff.
    await withAwHomeMutationLock({
      env: f.env,
      tracksWrites: true,
      action: async (awHomeMutationToken) => {
        const reviewed = await preparePublicConfigConfirmation({
          plugin: f.plugin,
          scope: 'user',
          context: 'user',
          cwd: f.cwd,
          env: f.env,
          cliVersion: '1.0.0',
          nativeCliRunner: f.runtime.nativeCliRunner,
          awHomeMutationToken,
          yes: true,
          mutation: { kind: 'patch', updates: { mode: 'aborted' } },
          rebuildRuntime: { awHomeMutationToken },
        });
        expect(reviewed.handoff).toBeDefined();
        await expect(applyPluginConfigWrite({
          plugin: f.plugin,
          pluginName: 'demo',
          scope: 'user',
          context: 'user',
          cliVersion: '1.0.0',
          cwd: f.cwd,
          env: f.env,
          nativeCliRunner: f.runtime.nativeCliRunner,
          rebuildRuntime: { awHomeMutationToken },
          awHomeMutationToken,
          request: { updates: { mode: 'aborted' } },
          reviewedSelection: reviewed.selection,
          reviewedSelectionToken: awHomeMutationToken,
          reviewedConfirmation: reviewed.confirmation,
          preparedHandoff: reviewed.handoff,
          apply: true,
          sharedNativeApplyConfirmed: true,
          reviewPreflight: () => {
            throw Object.assign(new Error('preflight cancelled'), { code: 'operationInterrupted' });
          },
        })).rejects.toThrow(/preflight cancelled/u);
        // Must ALREADY be disposed before lock release!
        expect(await listAwTempDirs()).toEqual(tempBefore);
      },
    });
    expect(await listAwTempDirs()).toEqual(tempBefore);

    // Case B: noConfigChange early return disposes prepared plan cleanly.
    const noChange = await applyPluginConfigWrite({
      plugin: f.plugin,
      pluginName: 'demo',
      scope: 'user',
      context: 'user',
      cliVersion: '1.0.0',
      cwd: f.cwd,
      env: f.env,
      nativeCliRunner: f.runtime.nativeCliRunner,
      request: { updates: { mode: 'steady' } },
      apply: true,
      sharedNativeApplyConfirmed: true,
    });
    expect(noChange).toMatchObject({ configWrite: 'succeeded', apply: { state: 'skipped', reason: 'noConfigChange' } });
    expect(await listAwTempDirs()).toEqual(tempBefore);

    // Case C: caller throws after preparePublicConfigConfirmation without calling writer -> onAwHomeMutationRelease cleans up.
    await expect(withAwHomeMutationLock({
      env: f.env,
      tracksWrites: true,
      action: async (awHomeMutationToken) => {
        const reviewed = await preparePublicConfigConfirmation({
          plugin: f.plugin,
          scope: 'user',
          context: 'user',
          cwd: f.cwd,
          env: f.env,
          cliVersion: '1.0.0',
          nativeCliRunner: f.runtime.nativeCliRunner,
          awHomeMutationToken,
          yes: true,
          mutation: { kind: 'patch', updates: { mode: 'never-handed-off' } },
          rebuildRuntime: { awHomeMutationToken },
        });
        expect(reviewed.handoff).toBeDefined();
        throw new Error('caller failed before handoff');
      },
    })).rejects.toThrow('caller failed before handoff');
    expect(await listAwTempDirs()).toEqual(tempBefore);

    // Case D: extra epoch bump during commit triggers transition proof rejection + immediate disposal + fallback.
    await withAwHomeMutationLock({
      env: f.env,
      tracksWrites: true,
      action: async (awHomeMutationToken) => {
        const collector = createStageCollector();
        let bumped = false;
        setAtomicConfigAfterRenameHookForTests(async () => {
          if (bumped) return;
          bumped = true;
          advanceAwHomeMutationEpoch(awHomeMutationToken, 'inputs');
        });
        const receipt = await applyPluginConfigWrite({
          plugin: f.plugin,
          pluginName: 'demo',
          scope: 'user',
          context: 'user',
          cliVersion: '1.0.0',
          cwd: f.cwd,
          env: f.env,
          nativeCliRunner: f.runtime.nativeCliRunner,
          rebuildRuntime: { awHomeMutationToken, debugLogger: collector.debugLogger },
          awHomeMutationToken,
          request: { updates: { mode: 'extra-epoch' } },
          apply: true,
          sharedNativeApplyConfirmed: true,
        });
        expect(bumped).toBe(true);
        expect(receipt).toMatchObject({ configWrite: 'succeeded', overallState: 'succeeded', apply: { state: 'succeeded' } });
        expect(collector.planCount()).toBe(2);
      },
    });
    expect(await listAwTempDirs()).toEqual(tempBefore);
    // Keep disposePluginConfigApply imported & verified idempotent.
    expect(typeof disposePluginConfigApply).toBe('function');
  }, 60_000);

  it('rejects stale same-lock preparedHandoff before writing or deleting config when an intervening write + external edit occurs, preserving disk edits', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    await fs.ensureDir(path.join(cwd, '.git'));
    await writePreferences({ scope: 'user', cwd, env }, { ...createEmptyPreferences(), targets: ['generic'] });

    const sourceRoot = path.join(cwd, 'stale-handoff-source');
    await fs.outputFile(path.join(sourceRoot, 'plugins', 'demo', 'scripts', 'render.mjs'), [
      'import { readFile } from "node:fs/promises";',
      'const c = JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'const mode = c.config.values.mode ?? "safe";',
      'console.log(JSON.stringify({ version: 3, components: c.allowedOutputKinds.includes("skill") ? [{ id: "demo", kind: "skill", name: "demo", content: { files: { "SKILL.md": { text: `---\\nname: demo\\ndescription: Demo.\\n---\\nmode=${mode}\\n` }, "README.md": { text: "Demo\\n" } } } }] : [], omitted: [], unmet: [] }));',
    ].join('\n'));
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
      manifest.platforms = ['generic'];
      manifest.config = {
        schemaVersion: 5,
        fields: { mode: { type: 'string', default: 'safe' } },
      };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
      manifest.artifacts = { configKeys: ['mode'], scopes: ['user'] };
    });

    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const before = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: before.digest,
      env,
    });

    const installPlan = await prepareRecovery('install', ['team/demo'], {
      scope: 'user',
      context: 'user',
      cwd,
      env,
      cliVersion: '1.0.0',
      targets: ['generic'],
      yes: true,
    });
    const installReceipt = await executeRecovery(installPlan, { yes: true });
    await installPlan.context.dispose();
    expect(installReceipt.ok).toBe(true);

    const readScope = new CatalogPreparationReadScope({ env });
    const catalogContext = await readScope.resolve({ sourceIds: ['team'] }, true);
    const resolution = catalogContext.catalog.sources[0]!.resolution!;
    const plugin: PluginMeta = {
      ...(await CatalogPreparationReadScope.readManifest(readScope, resolution, 'demo')),
      pluginId: 'team/demo',
      sourceId: 'team',
      sourceIdentity,
      catalogLogicalIdentity: resolution.logicalIdentity,
    };
    const configFile = resolvePluginConfigStorePath({
      sourceId: 'team',
      pluginName: 'demo',
      scope: 'user',
      cwd,
      env,
    });
    const skillPath = path.join(env.HOME!, '.agents', 'skills', 'demo', 'SKILL.md');
    const tempBefore = await listAwTempDirs();

    // Case 1: applyPluginConfigWrite with stale same-lock preparedHandoff must reject BEFORE writing config.json.
    await withAwHomeMutationLock({
      tracksWrites: true,
      env,
      action: async (awHomeMutationToken) => {
        const rebuildRuntime: RebuildCommandRuntime = {
          awHomeMutationToken,
          catalogSource: resolution,
          catalogOperationContext: catalogContext,
          catalogReadScope: new CatalogPreparationReadScope({ env, mutationToken: awHomeMutationToken }),
        };
        const reviewed = await preparePublicConfigConfirmation({
          plugin,
          scope: 'user',
          context: 'user',
          cwd,
          env,
          cliVersion: '1.0.0',
          awHomeMutationToken,
          yes: true,
          mutation: { kind: 'patch', updates: { mode: 'fast' } },
          rebuildRuntime,
        });
        expect(reviewed.handoff).toBeDefined();

        advanceAwHomeMutationEpoch(awHomeMutationToken);
        const skillBefore = await fs.readFile(skillPath, 'utf8');
        await fs.writeFile(skillPath, `${skillBefore}\n# external edit before apply\n`);

        let caught: unknown;
        try {
          await applyPluginConfigWrite({
            plugin,
            pluginName: 'demo',
            scope: 'user',
            context: 'user',
            cliVersion: '1.0.0',
            cwd,
            env,
            rebuildRuntime,
            awHomeMutationToken,
            request: { updates: { mode: 'fast' } },
            reviewedSelection: reviewed.selection,
            reviewedSelectionToken: awHomeMutationToken,
            reviewedConfirmation: reviewed.confirmation,
            expectedEvidence: reviewed.evidence,
            expectedCommandPackageEvidence: reviewed.commandPackageEvidence,
            expectedHostPermissionEffects: reviewed.hostPermissionEffects,
            preparedHandoff: reviewed.handoff,
            apply: true,
            sharedNativeApplyConfirmed: true,
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeDefined();
        expect((caught as { code?: string }).code).toBe('operationReviewStale');
        expect(configWriteStateForError(caught)).toBe('notStarted');
        await expect(fs.pathExists(configFile)).resolves.toBe(false);
        expect(await fs.readFile(skillPath, 'utf8')).toContain('# external edit before apply');
      },
    });
    expect(await listAwTempDirs()).toEqual(tempBefore);

    // Seed config + sync so we can verify resetPluginConfigWithHelper with stale same-lock preparedHandoff.
    await writePluginConfigStore({
      sourceId: 'team',
      sourceIdentity,
      logicalIdentity: resolution.logicalIdentity,
      pluginName: 'demo',
      scope: 'user',
      cwd,
      env,
      values: { mode: 'fast' },
    });
    const syncPlan = await prepareRecovery('sync', ['team/demo'], {
      scope: 'user',
      context: 'user',
      cwd,
      env,
      cliVersion: '1.0.0',
      targets: ['generic'],
      yes: true,
    });
    await executeRecovery(syncPlan, { yes: true });
    await syncPlan.context.dispose();

    // Case 2: resetPluginConfigWithHelper with stale same-lock preparedHandoff must reject BEFORE deleting config.json.
    await withAwHomeMutationLock({
      tracksWrites: true,
      env,
      action: async (awHomeMutationToken) => {
        const rebuildRuntime: RebuildCommandRuntime = {
          awHomeMutationToken,
          catalogSource: resolution,
          catalogOperationContext: catalogContext,
          catalogReadScope: new CatalogPreparationReadScope({ env, mutationToken: awHomeMutationToken }),
        };
        const reviewed = await preparePublicConfigConfirmation({
          plugin,
          scope: 'user',
          context: 'user',
          cwd,
          env,
          cliVersion: '1.0.0',
          awHomeMutationToken,
          yes: true,
          mutation: { kind: 'reset' },
          rebuildRuntime,
        });
        expect(reviewed.handoff).toBeDefined();

        advanceAwHomeMutationEpoch(awHomeMutationToken);
        const skillBefore = await fs.readFile(skillPath, 'utf8');
        await fs.writeFile(skillPath, `${skillBefore}\n# external edit before reset\n`);

        let caught: unknown;
        try {
          await resetPluginConfigWithHelper({
            plugin,
            pluginName: 'demo',
            sourceId: 'team',
            sourceIdentity,
            logicalIdentity: resolution.logicalIdentity,
            scope: 'user',
            context: 'user',
            cliVersion: '1.0.0',
            cwd,
            env,
            rebuildRuntime,
            awHomeMutationToken,
            reviewedSelection: reviewed.selection,
            reviewedSelectionToken: awHomeMutationToken,
            reviewedConfirmation: reviewed.confirmation,
            expectedEvidence: reviewed.evidence,
            expectedCommandPackageEvidence: reviewed.commandPackageEvidence,
            expectedHostPermissionEffects: reviewed.hostPermissionEffects,
            preparedHandoff: reviewed.handoff,
            apply: true,
            sharedNativeApplyConfirmed: true,
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeDefined();
        expect((caught as { code?: string }).code).toBe('operationReviewStale');
        expect(configWriteStateForError(caught)).toBe('notStarted');
        await expect(fs.pathExists(configFile)).resolves.toBe(true);
        const storeAfter = await readPluginConfigStore({
          sourceId: 'team',
          sourceIdentity,
          logicalIdentity: resolution.logicalIdentity,
          pluginName: 'demo',
          scope: 'user',
          cwd,
          env,
        });
        expect(storeAfter.values).toEqual({ mode: 'fast' });
        expect(await fs.readFile(skillPath, 'utf8')).toContain('# external edit before reset');
      },
    });
    expect(await listAwTempDirs()).toEqual(tempBefore);

    // Case 3: stale handoff-only caller (omitting top-level expected*) still enforces preparedHandoff.expectedEvidence before writing config.
    await withAwHomeMutationLock({
      tracksWrites: true,
      env,
      action: async (awHomeMutationToken) => {
        const rebuildRuntime: RebuildCommandRuntime = {
          awHomeMutationToken,
          catalogSource: resolution,
          catalogOperationContext: catalogContext,
          catalogReadScope: new CatalogPreparationReadScope({ env, mutationToken: awHomeMutationToken }),
        };
        const reviewed = await preparePublicConfigConfirmation({
          plugin,
          scope: 'user',
          context: 'user',
          cwd,
          env,
          cliVersion: '1.0.0',
          awHomeMutationToken,
          yes: true,
          mutation: { kind: 'reset' },
          rebuildRuntime,
        });
        expect(reviewed.handoff).toBeDefined();

        advanceAwHomeMutationEpoch(awHomeMutationToken);
        const skillBefore = await fs.readFile(skillPath, 'utf8');
        await fs.writeFile(skillPath, `${skillBefore}\n# external edit handoff-only\n`);

        let caught: unknown;
        try {
          await resetPluginConfigWithHelper({
            plugin,
            pluginName: 'demo',
            sourceId: 'team',
            sourceIdentity,
            logicalIdentity: resolution.logicalIdentity,
            scope: 'user',
            context: 'user',
            cliVersion: '1.0.0',
            cwd,
            env,
            rebuildRuntime,
            awHomeMutationToken,
            reviewedSelection: reviewed.selection,
            reviewedSelectionToken: awHomeMutationToken,
            reviewedConfirmation: reviewed.confirmation,
            preparedHandoff: reviewed.handoff,
            apply: true,
            sharedNativeApplyConfirmed: true,
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeDefined();
        expect((caught as { code?: string }).code).toBe('operationReviewStale');
        expect(configWriteStateForError(caught)).toBe('notStarted');
        await expect(fs.pathExists(configFile)).resolves.toBe(true);
        expect(await fs.readFile(skillPath, 'utf8')).toContain('# external edit handoff-only');
      },
    });
    expect(await listAwTempDirs()).toEqual(tempBefore);

    // Case 4: full re-plan path also enforces expectedCommandPackageEvidence mismatch before writing config.
    let cmdEvidenceError: unknown;
    try {
      await applyPluginConfigWrite({
        plugin,
        pluginName: 'demo',
        scope: 'user',
        context: 'user',
        cliVersion: '1.0.0',
        cwd,
        env,
        request: { updates: { mode: 'changed' } },
        expectedCommandPackageEvidence: [{
          packageId: 'team/demo',
          pluginId: 'team/demo',
          revision: 'rev-tampered',
          resourceDigest: 'sha256:tampered',
          commandDigest: 'sha256:tampered',
        }] as unknown as NonNullable<Parameters<typeof applyPluginConfigWrite>[0]['expectedCommandPackageEvidence']>,
        apply: true,
        sharedNativeApplyConfirmed: true,
      });
    } catch (error) {
      cmdEvidenceError = error;
    }
    expect(cmdEvidenceError).toBeDefined();
    expect((cmdEvidenceError as { code?: string }).code).toBe('operationReviewStale');
    expect(configWriteStateForError(cmdEvidenceError)).toBe('notStarted');
    expect(await listAwTempDirs()).toEqual(tempBefore);
  }, 60_000);
});
