import path from 'node:path';
import { Readable } from 'node:stream';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import { runCli } from '../../src/index.js';
import { addRoot } from '../../src/intent/intent-store.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { setProcessLockTestHooksForTests } from '../../src/utils/process-lock.js';
import { withResolvedCatalogPlugin } from '../../src/utils/multi-source-catalog.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { resolvePluginConfigStorePath } from '../../src/utils/plugin-config.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const pluginId = 'team/demo';
async function fixture() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const root = path.join(cwd, 'catalog');
  await fs.outputFile(path.join(root, 'plugins/demo/tools/run.mjs'), 'console.log(1);');
  const snapshot = (version = '1.0.0') => createCatalogSnapshotFixture(root, 'demo', [], 'demo', (manifest) => {
    manifest.version = version;
    manifest.platforms = ['codex'];
    manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' }, token: { type: 'string', sensitive: true } } };
    manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
      routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { scope: 'common', keys: ['mode'] } }, manifest);
  });
  await snapshot();
  const cli = await activateCatalog(root);
  const file = resolvePluginConfigStorePath({ cwd, env, sourceId: 'team', pluginName: 'demo', scope: 'user' });
  return { ...cli, file, home: layout.awHomeDir, root, env, snapshot, cwd };
}

async function activateCatalog(root: string) {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const run = async (args: string[], input?: unknown) => {
    const io = createCapturedCliIo();
    const exitCode = await runCli(args.includes('--progress-jsonl') ? args : [...args, '--json'], { cwd, env, io: io.io, interactive: false,
      ...(input === undefined ? {} : { stdin: Readable.from([JSON.stringify(input)]) }) });
    return { exitCode, ...JSON.parse(io.readStdout()), stderr: io.readStderr() };
  };
  const profile = (args: string[], input?: unknown) => run(['config', 'profile', ...args], input);
  return { run, profile };
}

async function hostPackageFixture() {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  const root = path.join(cwd, 'catalog');
  await fs.outputFile(path.join(root, 'plugins/demo/tools/run.mjs'), 'console.log(1);');
  await fs.outputFile(path.join(root, 'plugins/demo/skills/demo/SKILL.md'), '---\nname: demo\ndescription: Demo.\n---\nDemo.\n');
  await fs.outputFile(path.join(root, 'plugins/demo/skills/demo/README.md'), '# Demo\n');
  const snapshot = (version: string) => createDependencyCatalogSnapshotFixture(root, [
    { name: 'demo', configureManifest(manifest) {
      manifest.version = version;
      manifest.platforms = ['generic'];
      manifest.extensions = undefined;
      manifest.skills = './skills';
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' } } };
      manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
        routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { scope: 'common', keys: ['mode'] } }, manifest);
    } },
    { name: 'uninstalled', configureManifest(manifest) {
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
    } },
    { name: 'other' },
  ]);
  await snapshot('1.0.0');
  const cli = await activateCatalog(root);
  const upgrade = async () => {
    await snapshot('2.0.0');
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  };
  return { ...cli, env, cwd, upgrade };
}

describe('public configuration profiles', () => {
  it('isolates a damaged secondary Active manifest when listing profiles', async () => {
    const { profile, root, env, cwd } = await fixture();
    const second = path.join(cwd, 'secondary');
    await createCatalogSnapshotFixture(second, 'extra', [], 'extra', (manifest) => {
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
    });
    await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true },
        { id: 'second', type: 'path', path: second, primary: false }] } });
    await syncCatalogSourceGeneration({ sourceId: 'second', cliVersion: '1.0.0', env });
    expect(await profile(['save', 'healthy', '--plugin', pluginId])).toMatchObject({ exitCode: 0 });
    expect(await profile(['save', 'mixed', '--plugin', pluginId, '--plugin', 'second/extra'])).toMatchObject({ exitCode: 0 });
    await withResolvedCatalogPlugin({ selector: 'second/extra', cliVersion: '1.0.0', env,
      consume: ({ plugin }) => fs.writeFile(plugin.manifestPath, '{') });
    expect(await profile(['list'])).toMatchObject({ exitCode: 0, data: { profiles: [
      { id: 'healthy', status: 'matched' }, { id: 'mixed', status: 'invalid' },
    ] } });
  });

  it('preserves deployment preference recovery instructions for profile reads and preflight', async () => {
    const { profile, home } = await fixture();
    expect(await profile(['save', 'work', '--plugin', pluginId])).toMatchObject({ exitCode: 0 });
    await fs.writeFile(path.join(home, 'deployment-preferences.json'), '{');
    for (const args of [['list'], ['show', 'work'], ['apply', 'work', '--dry-run'], ['apply', 'work']]) {
      expect.soft(await profile(args), args.join(' ')).toMatchObject({ exitCode: 3, status: 'blocked',
        diagnostics: [{ code: 'deploymentPreferencesInvalid' }],
        nextActions: [{ kind: 'manual', message: expect.stringContaining('deployment-preferences.json') }],
        ...(args[0] === 'apply' && { data: { configWrite: 'notStarted', operationId: expect.any(String) } }),
      });
    }
  });

  it('blocks invalid offline profiles consistently on get and suggestions without exposing values', async () => {
    const { run, profile } = await fixture();
    const { document } = (await profile(['save', 'work', '--plugin', pluginId])).data;
    document.plugins[pluginId].common = { set: { token: 'private-fixture' } };
    for (const [code, draft] of [['profileInvalid', { ...document, plugins: {} }], ['profileNotFound', undefined],
      ['profileSensitiveFieldDenied', document]] as const) {
      const args = draft ? ['--profile-draft-stdin'] : ['--profile', 'absent'];
      for (const read of [['get', pluginId], ['suggestions', pluginId, 'mode']]) {
        const result = await run(['plugin', 'config', ...read, ...args], draft);
        expect.soft(result, read[0]).toMatchObject({ exitCode: 3, status: 'blocked', diagnostics: [{ code }] });
        expect(JSON.stringify(result)).not.toContain('private-fixture');
      }
    }
  });

  it('honors an external abort before profile apply can write', async () => {
    const { profile, cwd, env, file } = await fixture();
    const { document } = (await profile(['save', 'work', '--plugin', pluginId])).data;
    document.plugins[pluginId].common = { set: { mode: 'new' } };
    expect(await profile(['edit', 'work', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    const io = createCapturedCliIo();
    const exit = await runCli(['config', 'profile', 'apply', 'work', '--no-apply', '--json'],
      { cwd, env, io: io.io, interactive: false, signal: AbortSignal.abort() });
    expect(exit).toBe(1);
    expect(JSON.parse(io.readStdout())).toMatchObject({ status: 'failed', diagnostics: [{ code: 'operationInterrupted' }],
      nextActions: [], data: { operationId: expect.any(String), profileId: 'work', mode: 'save-only',
        configWrite: 'notStarted', apply: { state: 'skipped' }, confirmation: null } });
    expect(await fs.pathExists(file)).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each([['SIGINT', 130], ['SIGTERM', 143]] as const)(
    'reports an unstarted profile when %s interrupts lock contention', async (signal, exitCode) => {
      const { profile, env } = await fixture();
      expect(await profile(['save', 'work', '--plugin', pluginId])).toMatchObject({ exitCode: 0 });
      await withAwHomeMutationLock({ env, action: async () => {
        setProcessLockTestHooksForTests({ onContention() { process.emit(signal, signal); } });
        try {
          expect(await profile(['apply', 'work'])).toMatchObject({ exitCode, status: 'failed',
            diagnostics: [{ code: 'operationInterrupted' }], nextActions: [],
            data: { operationId: expect.any(String), profileId: 'work', mode: 'apply', confirmation: null,
              configWrite: 'notStarted', configWriteDetails: { writtenPlugins: [] }, apply: { state: 'skipped' } } });
        } finally {
          setProcessLockTestHooksForTests(undefined);
        }
      } });
    });

  it('cancels the running profile renderer before it can finish or run again', async () => {
    const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
    const root = path.join(cwd, 'catalog');
    const log = path.join(cwd, 'renderer.log');
    await fs.outputFile(path.join(root, 'plugins/demo/render.mjs'), `
import fs from 'node:fs';
const { config, allowedOutputKinds } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
if (config.values.mode === 'slow') {
  fs.appendFileSync(${JSON.stringify(log)}, 'start');
  await new Promise(resolve => setTimeout(resolve, 3000));
  fs.appendFileSync(${JSON.stringify(log)}, 'finish');
}
const files = { 'SKILL.md': { text: '---\\nname: demo\\ndescription: Demo skill.\\n---\\nDemo.\\n' }, 'README.md': { text: 'Demo.' } };
console.log(JSON.stringify({ version: 3, omitted: [], unmet: [], components: allowedOutputKinds.includes('skill')
  ? [{ id: 'demo', kind: 'skill', name: 'demo', content: { files } }] : [] }));
`);
    await createCatalogSnapshotFixture(root, 'demo', [], 'demo', (manifest) => {
      manifest.platforms = ['generic'];
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' } } };
      manifest.artifacts = { configKeys: ['mode'] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
    });
    const { run, profile } = await activateCatalog(root);
    expect(await run(['target', 'set', 'generic', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', pluginId, '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
    const { document } = (await profile(['save', 'work', '--plugin', pluginId, '--layer', 'common'])).data;
    document.plugins[pluginId].common = { set: { mode: 'slow' } };
    expect(await profile(['edit', 'work', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    const io = createCapturedCliIo();
    const controller = new AbortController();
    const applying = runCli(['config', 'profile', 'apply', 'work', '--yes', '--json'],
      { cwd, env, io: io.io, interactive: false, signal: controller.signal });
    try {
      await vi.waitFor(async () => {
        expect(await fs.pathExists(log)).toBe(true);
        expect(await fs.readFile(log, 'utf8')).toBe('start');
      }, { timeout: 10_000 });
    } finally {
      controller.abort();
      expect.soft(await applying).toBe(1);
    }
    expect(await fs.readFile(log, 'utf8')).toBe('start');
    expect(JSON.parse(io.readStdout())).toMatchObject({ status: 'failed', diagnostics: [{ code: 'operationInterrupted' }],
      nextActions: [], data: { operationId: expect.any(String), profileId: 'work', mode: 'apply',
        configWrite: 'notStarted', apply: { state: 'skipped' }, confirmation: null } });
  }, 30_000);

  it.each([false, true])('applies an uninstalled plugin without unrelated host targets (with package: %s)', async (mixed) => {
    const { run, profile, cwd, env, upgrade } = await hostPackageFixture();
    const identity = await withResolvedCatalogPlugin({ selector: pluginId, cliVersion: '1.0.0', env,
      consume: ({ plugin }) => plugin.catalogLogicalIdentity! });
    await addRoot({ scope: 'user', cwd, env }, 'team/other', identity);
    expect(await run(['target', 'set', '--none', '--yes'])).toMatchObject({ exitCode: 0 });
    if (mixed) expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    const ids = mixed ? ['team/uninstalled', pluginId] : ['team/uninstalled'];
    const { document } = (await profile(['save', 'work', ...ids.flatMap((id) => ['--plugin', id])])).data;
    for (const id of ids) document.plugins[id].common = { set: { mode: 'new' } };
    expect(await profile(['edit', 'work', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    if (mixed) await upgrade();
    const args = ['apply', 'work', ...(mixed ? ['--sync'] : [])];
    const preview = await profile([...args, '--dry-run']);
    expect.soft(preview, JSON.stringify(preview.diagnostics)).toMatchObject({ exitCode: 0, data: {
      previewTargets: [], previewCommandPackages: mixed ? [{ action: 'upgrade' }] : [],
    } });
    const result = await profile([...args, '--yes']);
    expect(result, JSON.stringify(result.diagnostics)).toMatchObject({ exitCode: 0, data: {
      configWrite: 'succeeded', apply: { state: 'succeeded', commandResults: mixed ? [{ action: 'updated' }] : [] },
    } });
    expect(await profile(['show', 'work'])).toMatchObject({ data: { status: 'matched' } });
  });

  it('lists the same host and command package version mismatch once per target', async () => {
    const { run, profile, upgrade } = await hostPackageFixture();
    expect(await run(['target', 'set', 'generic', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', pluginId, '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await profile(['save', 'work', '--plugin', pluginId, '--layer', 'common'])).toMatchObject({ exitCode: 0 });
    await upgrade();
    const result = await profile(['apply', 'work', '--dry-run']);
    expect(result.data.previewTargets, JSON.stringify(result.diagnostics)).toMatchObject([{ pluginId, blockerCodes: ['configApplyVersionMismatch'] }]);
  });

  it('returns configurable layers on get and schema, respecting manifest support, exclusions and unavailable preferences', async () => {
    const { run, home } = await fixture();
    const get = () => run(['plugin', 'config', 'get', pluginId]);
    expect.soft(await get()).toMatchObject({ exitCode: 0, data: { configurableLayers: ['common'] } });
    expect(await run(['target', 'set', 'codex', 'generic', '--force', '--yes'])).toMatchObject({ exitCode: 0 });
    expect.soft(await get()).toMatchObject({ exitCode: 0, data: { configurableLayers: ['common', 'codex'] } });
    expect.soft(await run(['plugin', 'config', 'schema', pluginId])).toMatchObject({ exitCode: 0,
      data: { configurableLayers: ['common', 'codex'] } });
    expect(await run(['target', 'exclude', pluginId, '--target', 'codex'])).toMatchObject({ exitCode: 0 });
    expect.soft(await get()).toMatchObject({ exitCode: 0, data: { configurableLayers: ['common'] } });
    await fs.writeFile(path.join(home, 'deployment-preferences.json'), '{');
    const degraded = await get();
    expect(degraded.exitCode).toBe(0);
    expect(degraded.data).not.toHaveProperty('configurableLayers');
  });

  it('upgrades a standalone package with no host targets only after explicit sync confirmation', async () => {
    const { run, profile, env, snapshot, file, cwd } = await fixture();
    // Unrelated host demand must not gate a separately installed command package.
    const identity = await withResolvedCatalogPlugin({ selector: pluginId, cliVersion: '1.0.0', env,
      consume: ({ plugin }) => plugin.catalogLogicalIdentity! });
    await addRoot({ scope: 'user', cwd, env }, 'team/other', identity);
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    const { document } = (await profile(['save', 'work', '--plugin', pluginId])).data;
    document.plugins[pluginId].common = { set: { mode: 'upgraded' } };
    expect(await profile(['edit', 'work', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    await snapshot('2.0.0');
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const apply = ['apply', 'work'];
    const blocked = await profile([...apply, '--dry-run']);
    expect(blocked.diagnostics.map(({ code }: { code: string }) => code)).toEqual(['configApplyVersionMismatch']);
    expect(await profile([...apply, '--sync', '--dry-run'])).toMatchObject({ exitCode: 0, data: {
      previewTargets: [], confirmation: { required: true, effects: expect.arrayContaining([expect.objectContaining({ code: 'upgradeCommandPackage' })]) },
      previewCommandPackages: [{ hasPluginIntent: false, action: 'upgrade' }],
    } });
    expect(await profile([...apply, '--sync'])).toMatchObject({ exitCode: 3, nextActions: expect.arrayContaining([
      expect.objectContaining({ kind: 'command', argv: expect.arrayContaining(['--sync']) }),
    ]) });
    expect(await fs.pathExists(file)).toBe(false);
    expect(await profile([...apply, '--sync', '--yes'])).toMatchObject({ exitCode: 0, data: { apply: { state: 'succeeded' } } });
    const command = (await run(['command', 'show', pluginId])).data.commands[0];
    expect(await fs.readJson(path.join(command.resourceRoot, '.aw/runtime-config/common.json')))
      .toMatchObject({ pluginVersion: '2.0.0', effectiveValues: { mode: 'upgraded' } });
  });

  it('rejects invalid layers and mixing a spec with overwrite, and marks dry runs', async () => {
    const { profile } = await fixture();
    const spec = { id: 'work', name: 'Work', selections: [{ pluginId, layers: [{ layer: 'common' }] }] };
    expect.soft(await profile(['save', 'work', '--layer', 'bogus'])).toMatchObject({ exitCode: 2, diagnostics: [{ code: 'invalidArguments' }] });
    expect(await profile(['save', '--spec-stdin'], spec)).toMatchObject({ exitCode: 0 });
    expect.soft(await profile(['save', '--spec-stdin', '--overwrite'], { ...spec, overwrite: true })).toMatchObject({ exitCode: 2 });
    expect.soft(await profile(['apply', 'work', '--dry-run'])).toMatchObject({ data: { dryRun: true } });
    expect.soft(await profile(['delete', 'work'])).toMatchObject({ nextActions: expect.arrayContaining([
      expect.objectContaining({ kind: 'command', argv: expect.arrayContaining(['aw', 'config', 'profile', 'delete', 'work']) }),
    ]) });
  });

  it.each(['apply', 'apply --sync'])('refreshes an OpenCode skill and a shared command package together on %s', async (mode) => {
    const { env, layout } = getCurrentSourceTestIsolation();
    installNativeTestDiscovery({ platforms: ['opencode'], executable: process.execPath });
    const root = path.join(layout.fixtureCwd, 'catalog');
    await fs.outputFile(path.join(root, 'plugins/host/render.mjs'), `
import fs from 'node:fs';
const { config, allowedOutputKinds } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const skill = '---\\nname: demo\\ndescription: Demo skill.\\n---\\n' + config.values.mode + '\\n';
const files = { 'SKILL.md': { text: skill }, 'README.md': { text: '# Demo\\n' } };
console.log(JSON.stringify({ version: 3, omitted: [], unmet: [], components: allowedOutputKinds.includes('skill')
  ? [{ id: 'demo', kind: 'skill', name: 'demo', content: { files } }] : [] }));
`);
    await fs.outputFile(path.join(root, 'plugins/tool/tools/run.mjs'), 'console.log(1);');
    const snapshot = (version: string) => createDependencyCatalogSnapshotFixture(root, [
      { name: 'host', configureManifest(manifest) {
        manifest.platforms = ['opencode'];
        manifest.extensions = undefined;
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' } } };
        manifest.artifacts = { configKeys: ['mode'] };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      } },
      { name: 'tool', configureManifest(manifest) {
        manifest.kind = 'command';
        manifest.version = version;
        manifest.extensions = undefined;
        manifest.config = { schemaVersion: 5, fields: { format: { type: 'string', default: 'text' } } };
        manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
          routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { scope: 'common', keys: ['format'] } }, manifest);
      } },
    ]);
    await snapshot('1.0.0');
    const { run, profile } = await activateCatalog(root);
    expect(await run(['target', 'set', 'opencode', '--force', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', 'team/host', 'team/tool', '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
    const saved = await profile(['save', 'base', '--plugin', 'team/host', '--plugin', 'team/tool', '--layer', 'common']);
    expect(saved).toMatchObject({ exitCode: 0 });
    const { document } = saved.data;
    document.id = 'fast';
    document.plugins['team/host'].common = { set: { mode: 'fast' } };
    document.plugins['team/tool'].common = { set: { format: 'json' } };
    expect(await profile(['edit', 'fast', '--create', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    const args = ['apply', 'fast'];
    if (mode === 'apply --sync') {
      await snapshot('2.0.0');
      await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
      args.push('--sync');
    }
    const staged = async () => (await fs.readdir(layout.tmpDir))
      .filter((name) => name.startsWith('aw-command-package-') || name.startsWith('aw-deployment-'));
    expect(await profile([...args, '--dry-run'])).toMatchObject({ exitCode: 0, data: {
      previewCommandPackages: [{ selector: 'team/tool', action: mode === 'apply' ? 'update' : 'upgrade' }],
    } });
    expect(await staged()).toEqual([]);
    expect(await profile(args)).toMatchObject({ exitCode: 3, data: { configWrite: 'notStarted', confirmation: { required: true } } });
    expect(await staged()).toEqual([]);
    const result = await profile([...args, '--yes']);
    expect(result, JSON.stringify(result.diagnostics)).toMatchObject({ exitCode: 0, status: 'success', data: {
      configWrite: 'succeeded', apply: { state: 'succeeded', commandResults: [{ selector: 'team/tool', action: 'updated', state: 'completed' }] },
    } });
    expect(await staged()).toEqual([]);
    const skill = path.join(env.XDG_CONFIG_HOME!, 'opencode/plugins/aw-team-host/skills/demo/SKILL.md');
    expect(await fs.readFile(skill, 'utf8')).toContain('fast');
    const tool = await run(['command', 'show', 'team/tool']);
    expect(await fs.readJson(path.join(tool.data.commands[0].resourceRoot, '.aw/runtime-config/common.json')))
      .toMatchObject({ effectiveValues: { format: 'json' } });
  }, 30_000);

  it('keeps recovery warnings in diagnostics and verbose stderr exclusively in the progress protocol', async () => {
    const { env, root, run, profile, snapshot, cwd } = await fixture();
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await profile(['save', 'review', '--plugin', pluginId, '--layer', 'common'])).toMatchObject({ exitCode: 0 });
    await fs.outputFile(path.join(root, 'plugins/demo/tools/run.mjs'), 'console.log(2);');
    await snapshot();
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    await fs.ensureDir(path.join(cwd, '.git'));
    const identity = await withResolvedCatalogPlugin({ selector: pluginId, cliVersion: '1.0.0', env,
      consume: ({ plugin }) => plugin.catalogLogicalIdentity! });
    await addRoot({ scope: 'project', cwd, env }, pluginId, identity);
    const recovery = await import('../../src/lifecycle/operation.js');
    const prepare = recovery.prepareRecovery;
    const warning = 'Review the shared output.';
    const spy = vi.spyOn(recovery, 'prepareRecovery').mockImplementationOnce(async (...args) => {
      const plan = await prepare(...args);
      plan.warnings.push(warning);
      return plan;
    });
    try {
      const result = await profile(['apply', 'review', '--context', 'project', '--progress-jsonl', '--verbose', '--dry-run']);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', message: warning }));
      expect(result.data.upgradeBlockers).toMatchObject([{ kind: 'commandPackage', code: 'sourceContentMismatch' }]);
      for (const line of result.stderr.trim().split('\n')) expect(JSON.parse(line).protocol).toBe('aw.progress.v1');
      expect(result.data.previewCommandPackages).toMatchObject([{ hasPluginIntent: true }]);
    } finally { spy.mockRestore(); }
  });

  it('redacts unknown profile values and preserves the operation ID and v3 result on failed preflight', async () => {
    const { profile, home, file } = await fixture();
    const pathToProfile = path.join(home, 'config-profiles/stale.json');
    const unknown = 'private-unknown-fixture';
    const binding = { kind: 'source', sourceIdentity: 'sha256:' + 'a'.repeat(64) };
    await fs.outputJson(pathToProfile, { schemaVersion: 1, id: 'stale', name: 'Stale',
      plugins: { [pluginId]: { binding, common: { set: { mode: unknown } } } } });
    const show = await profile(['show', 'stale']);
    expect(show.data).toMatchObject({ status: 'invalid', redactedFields: [{ pluginId, layer: 'common', fieldKey: 'mode' }], document: { plugins: {
      [pluginId]: { common: { set: { mode: '[redacted]' } } },
    } } });
    expect(JSON.stringify(show)).not.toContain(unknown);
    const failure = await profile(['apply', 'stale', '--progress-jsonl', '--verbose']);
    expect(failure).toMatchObject({ exitCode: 3, data: { operationId: expect.any(String), configWrite: 'notStarted',
      previewTargets: [], previewCommandPackages: [], confirmation: null, apply: { schemaVersion: 3, nodeResults: [], rootResults: [], commandResults: [] } } });
    expect(JSON.parse(failure.stderr.trim().split('\n').at(-1))).toMatchObject({
      operationId: failure.data.operationId, protocol: 'aw.progress.v1', stage: 'preflight', state: 'failed' });
    expect(JSON.stringify(failure)).not.toContain(unknown);
    expect(await fs.pathExists(file)).toBe(false);
  });

  it('captures, edits and previews offline, gates publication, then emits a single public receipt with isolated progress', async () => {
    const { run, profile, file, home } = await fixture();
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    const saved = await profile(['save', 'base', '--plugin', pluginId, '--layer', 'common']);
    expect(saved, JSON.stringify(saved)).toMatchObject({ exitCode: 0, data: { excludedSensitiveFields: [{ fieldKey: 'token' }], confirmation: null } });
    const document = (await profile(['show', 'base'])).data.document;
    expect(document.plugins[pluginId].common.unset).toEqual(['mode']);
    document.id = 'fast';
    document.plugins[pluginId].common = { set: { mode: 'speed' } };
    const edit = ['edit', 'fast', '--create', '--value-stdin'];
    expect(await profile([...edit, '--dry-run'], document)).toMatchObject({ exitCode: 0 });
    expect(await fs.pathExists(path.join(home, 'config-profiles/fast.json'))).toBe(false);
    expect(await profile(edit, document)).toMatchObject({ exitCode: 0 });
    expect(await profile(['show', 'fast'])).toMatchObject({ data: { status: 'drifted', document, diffCount: 1, diffs: [{ kind: 'add' }] } });
    expect(await profile(['list'])).toMatchObject({ data: { profiles: [{ id: 'base' }, { id: 'fast' }] } });
    const apply = ['apply', 'fast', '--context', 'user', '--progress-jsonl'];
    const preview = await profile([...apply, '--dry-run']);
    expect(preview).toMatchObject({ exitCode: 0, data: { confirmation: { required: true }, previewTargets: [],
      previewCommandPackages: [{ selector: pluginId, hasPluginIntent: false, includeCommon: true, action: 'update' }] } });
    const blocked = await profile(apply);
    expect(blocked).toMatchObject({ exitCode: 3, status: 'blocked', diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      data: { configWrite: 'notStarted', previewCommandPackages: preview.data.previewCommandPackages } });
    expect(await fs.pathExists(file)).toBe(false);
    const result = await profile([...apply, '-y']);
    expect(result).toMatchObject({ exitCode: 0, schemaVersion: 2, command: 'config.profile.apply', status: 'success', data: {
      profileId: 'fast', mode: 'apply', configWrite: 'succeeded', configWriteDetails: { writtenPlugins: [pluginId] },
      apply: { schemaVersion: 3, nodeResults: [], rootResults: [], commandResults: [{ state: 'completed', action: 'updated' }] },
    } });
    for (const receipt of [blocked, result]) {
      const frames = receipt.stderr.trim().split('\n').map((line: string) => JSON.parse(line));
      for (const frame of frames) expect(frame).toMatchObject({ event: 'progress', operationId: receipt.data.operationId, protocol: 'aw.progress.v1' });
    }
    expect(await profile([...apply, '--apply-only', '--sync', '--no-progress'])).toMatchObject({ exitCode: 0, stderr: '', data: { configWrite: 'notStarted' } });
    expect(await profile(['save', 'base', '--overwrite'])).toMatchObject({ data: { document: { plugins: { [pluginId]: { common: { set: { mode: 'speed' } } } } } } });
    expect(await profile(['save', '--spec-stdin'], { id: 'subset', name: 'Subset', selections: [
      { pluginId, layers: [{ layer: 'common', includeFields: ['mode'] }] },
    ] })).toMatchObject({ exitCode: 0 });
    expect(await profile(['apply', 'base', '--no-apply'])).toMatchObject({ exitCode: 0, data: {
      configWrite: 'succeeded', confirmation: null, apply: { schemaVersion: 3, state: 'skipped', skipReason: 'saveOnly', nodeResults: [], rootResults: [], commandResults: [] },
    } });
    expect(await profile(['delete', 'fast'])).toMatchObject({ exitCode: 3 });
    expect(await profile(['delete', 'fast', '--yes'])).toMatchObject({ exitCode: 0 });
    expect((await fs.readJson(file)).common).toEqual({ mode: 'speed' });
  }, 30_000);
});
