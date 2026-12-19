import path from 'node:path';

import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import fs from 'fs-extra';
import { expect, it } from 'vitest';

import { runCli } from '../../src/index.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { observeIntent } from '../../src/intent/intent-store.js';
import { createCodexNativeTestRuntime } from '../helpers/codex-native-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { resolveCatalogStoreLocation } from '../../src/utils/catalog-generation-store.js';
import { readCatalogGenerationState } from '../../src/utils/catalog-generation-state.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { snapshotRegularTree } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function fixture() {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout } = isolation;
  const runtime = await createCodexNativeTestRuntime(isolation);
  const cwd = layout.fixtureCwd;
  const source = path.join(cwd, 'source');
  await createCatalogSnapshotFixture(source, 'demo', [], 'demo', manifest => {
    manifest.platforms = ['codex'];
    manifest.extensions = { instructions: [{ name: 'demo', title: 'Demo', content: 'Demo.', coverage: ['main'] }] };
  });
  const snapshot = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ env, expectedDigest: snapshot.digest, config: {
    schemaVersion: 2, sources: [
      { id: 'team', type: 'path', primary: true, path: source },
      { id: 'spare', type: 'path', primary: false, path: cwd },
    ],
  } });
  const run = async (args: string[]) => {
    const captured = createCapturedCliIo();
    const exitCode = await runCli([...args, '--json'], { cwd, env, interactive: false, io: captured.io, nativeCliRunner: runtime.nativeCliRunner });
    return { exitCode, ...JSON.parse(captured.readStdout()) };
  };
  const preview = async (args: string[]) => {
    expect(await run([...args, '--dry-run', '--yes'])).toMatchObject({ exitCode: 2, status: 'failed' });
    expect(await run([...args, '--dry-run', '--script-timeout', '1'])).toMatchObject({ exitCode: 2, status: 'failed' });
    const before = await snapshotRegularTree(env.AW_HOME!);
    const result = await withAwHomeMutationLock({ env, action: () => run([...args, '--dry-run', '--script-timeout', '5000']) });
    const after = await snapshotRegularTree(env.AW_HOME!);
    // The User planner may create its neutral cwd. No file or candidate may remain inside either workspace.
    for (const dir of ['tmp/', 'runtime/', path.join('runtime', 'user') + '/']) {
      if (!(dir in before) && after[dir] === 'directory') before[dir] = 'directory';
    }
    expect(after).toEqual(before);
    return result;
  };
  return { env, cwd, run, preview, runtime, source };
}

it('previews source changes and checks candidates under an already held lock without saving or activating', async () => {
  const { env, cwd, preview } = await fixture();
  const config = await readCatalogSourcesConfigSnapshot(env);
  const state = await readCatalogGenerationState(env);
  for (const args of [
    ['add', 'another', '--path', cwd],
    ['update', 'team', '--path', cwd],
    ['remove', 'spare'],
    ['sync', 'team'],
  ]) {
    const result = await preview(['source', ...args]);
    expect(result).toMatchObject({ exitCode: 0, command: `source.${args[0]}`, status: 'success', data: {
      dryRun: true, sourceId: args[1], impact: { inventoryComplete: true },
      confirmation: { required: args[0] === 'update', provided: false },
      ...(args[0] === 'sync' ? { mode: 'check', activeChanged: false } : { changed: false }),
    } });
    expect(await readCatalogSourcesConfigSnapshot(env)).toEqual(config);
    expect(await readCatalogGenerationState(env)).toEqual(state);
  }
  for (const args of [['remove', 'team'], ['sync', 'missing']]) {
    expect(await preview(['source', ...args])).toMatchObject({ exitCode: 3, status: 'blocked', data: { dryRun: true } });
  }
});

it('plans lifecycle changes from candidates and active sources without acquiring a write lock', async () => {
  installNativeTestDiscovery({ platforms: ['codex'] });
  const { env, cwd, preview, run, runtime, source } = await fixture();
  const location = { env, cwd, scope: 'user' as const };
  const install = ['plugin', 'install', 'team/demo', '--scope', 'user'];
  const remove = ['plugin', 'remove', 'team/demo', '--scope', 'user'];
  const sync = ['plugin', 'sync', 'team/demo', '--context', 'user'];
  const changes = { requirements: 'none', preferences: 'none', sources: 'none', config: 'none', outputs: 'none' };
  const before = await readCatalogGenerationState(env);
  expect(await preview(install)).toMatchObject({ exitCode: 3, status: 'blocked', data: { dryRun: true, changes },
    diagnostics: [expect.objectContaining({ code: 'noTargetsEnabled' })] });
  await setTargets(location, ['codex']);
  const intent = await observeIntent(location);
  const candidate = await preview(install);
  expect(candidate).toMatchObject({ exitCode: 0, status: 'success', data: { dryRun: true, changes,
    confirmation: { provided: false }, nodeResults: [{ pluginId: 'team/demo', target: 'codex',
      deploymentPlans: expect.arrayContaining([expect.objectContaining({ bindingId: expect.any(String) })]) }] } });
  expect(await preview([...install, '--only', 'requirements'])).toMatchObject({ exitCode: 2 });
  expect(await run([...install, '--only', 'requirements', '--dry-run'])).toMatchObject({ exitCode: 0, data: { dryRun: true, changes } });
  expect(await readCatalogGenerationState(env)).toEqual(before);
  expect(await observeIntent(location)).toEqual(intent);
  expect(runtime.installed.size).toBe(0);
  expect(await run([...install, '--yes'])).toMatchObject({ exitCode: 0 });
  const saved = await observeIntent(location);
  const active = await readCatalogGenerationState(env);
  const installed = [...runtime.installed];
  expect(installed.length).toBeGreaterThan(0);
  for (const args of [remove, [...remove, '--only', 'outputs', '--target', 'codex'], sync]) {
    expect(await preview(args)).toMatchObject({ exitCode: 0, status: 'success', data: { dryRun: true, changes,
      confirmation: { provided: false, ...(args === sync ? {} : { required: true }) },
      nodeResults: [expect.objectContaining({ pluginId: 'team/demo' })] } });
  }
  expect(await run([...remove, '--only', 'requirements', '--dry-run'])).toMatchObject({ exitCode: 0, data: { dryRun: true, changes } });
  await createCatalogSnapshotFixture(source, 'demo', [], 'updated', manifest => {
    manifest.platforms = ['codex'];
    manifest.extensions = { instructions: [{ name: 'demo', title: 'Demo', content: 'Updated.', coverage: ['main'] }] };
  });
  expect(await preview([...sync, '--refresh'])).toMatchObject({ exitCode: 0, data: { dryRun: true, changes,
    nodeResults: [{ pluginId: 'team/demo' }], confirmation: { required: true, provided: false,
      effects: expect.arrayContaining([expect.objectContaining({ code: 'changeSource' })]) } } });
  expect(await observeIntent(location)).toEqual(saved);
  expect(await readCatalogGenerationState(env)).toEqual(active);
  expect([...runtime.installed]).toEqual(installed);
});

it.each(['uninstall', 'retire'])('previews %s with a read-only AW_HOME and no tmp directory', async (action) => {
  installNativeTestDiscovery({ platforms: ['codex'] });
  const { env, cwd, source, run } = await fixture();
  await setTargets({ env, cwd, scope: 'user' }, ['codex']);
  expect(await run(['plugin', 'install', 'team/demo', '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
  if (action === 'retire') {
    await fs.remove(path.join(source, 'plugins', 'demo'));
    await createCatalogSnapshotFixture(source, 'other');
    expect(await run(['source', 'sync', 'team', '--yes'])).toMatchObject({ exitCode: 0 });
  }
  const home = env.AW_HOME!;
  const tmp = path.join(home, 'tmp');
  await fs.remove(tmp);
  const before = await snapshotRegularTree(home);
  const mode = (await fs.stat(home)).mode & 0o777;
  try {
    await fs.chmod(home, 0o555);
    const result = await run(['plugin', 'remove', 'team/demo', '--scope', 'user', '--dry-run']);
    expect(result).toMatchObject({ exitCode: 0, status: 'success', data: { dryRun: true,
      confirmation: { required: true }, changes: { requirements: 'none', outputs: 'none' } } });
    expect(await fs.pathExists(tmp)).toBe(false);
    expect(await snapshotRegularTree(home)).toEqual(before);
  } finally {
    await fs.chmod(home, mode);
  }
});

it('shows planned standalone command routes without publishing the package', async () => {
  const { preview, source, env } = await fixture();
  await fs.outputFile(path.join(source, 'plugins/demo/commands/run.mjs'), 'console.log("ready");');
  await createCatalogSnapshotFixture(source, 'demo', [], 'command', manifest => {
    manifest.kind = 'command';
    manifest.command = normalizePluginCommand({ sourceDir: './commands', mode: 'static', routes: {
      subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }],
    } }, manifest);
  });
  const result = await preview(['plugin', 'install', 'team/demo', '--scope', 'user']);
  expect(result).toMatchObject({ exitCode: 0, data: { dryRun: true, changes: { outputs: 'none' },
    commandResults: [{ selector: 'team/demo', action: 'created', state: 'planned', subcommands: ['run'] }] } });
  expect(await fs.pathExists(path.join(env.AW_HOME!, 'commands', 'packages', result.data.commandResults[0].packageId))).toBe(false);
});

it('limits the generic skill renderer during preview without activating the candidate', async () => {
  const { env, cwd, source, run } = await fixture();
  const plan = { version: 3, components: [{ id: 'demo', kind: 'skill', name: 'demo', content: { files: {
    'SKILL.md': { text: '---\nname: demo\ndescription: Demo skill\n---\nUse demo.\n' },
    'README.md': { text: 'Use demo.\n' },
  } } }], omitted: [], unmet: [] };
  await fs.outputFile(path.join(source, 'plugins/demo/render.mjs'), `
    import fs from 'node:fs';
    const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
    const plan = ${JSON.stringify(plan)};
    if (context.allowedOutputKinds.includes('skill')) await new Promise(resolve => setTimeout(resolve, 2500));
    else plan.components = [];
    console.log(JSON.stringify(plan));
  `);
  await createCatalogSnapshotFixture(source, 'demo', [], 'slow', manifest => {
    manifest.platforms = ['generic'];
    manifest.artifacts = { configKeys: [] };
    manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
  });
  await setTargets({ env, cwd, scope: 'user' }, ['generic']);
  const args = ['plugin', 'install', 'team/demo', '--scope', 'user', '--dry-run', '--script-timeout'];
  const ready = await run([...args, '10000']);
  expect(ready, JSON.stringify(ready)).toMatchObject({ exitCode: 0, data: { nodeResults: [{ target: 'generic' }] } });
  expect(await run([...args, '1000'])).toMatchObject({ exitCode: 3, status: 'blocked', data: { dryRun: true } });
  expect((await readCatalogGenerationState(env)).sources.team).toBeUndefined();
});

it('limits the standalone route renderer during preview using the requested script timeout', async () => {
  const { run, source, env } = await fixture();
  const root = path.join(source, 'plugins/demo');
  await fs.outputFile(path.join(root, 'commands/run.mjs'), 'console.log("ready");');
  await fs.outputFile(path.join(root, 'render.mjs'), `
    await new Promise(resolve => setTimeout(resolve, 1800));
    console.log(JSON.stringify({ version: 2, artifacts: [{
      id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['route'],
      routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
    }] }));
  `);
  await createCatalogSnapshotFixture(source, 'demo', [], 'command', manifest => {
    manifest.kind = 'command';
    manifest.config = { schemaVersion: 5, fields: { route: { type: 'string', default: 'run' } } };
    manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
    manifest.command = { sourceDir: './commands', mode: 'dynamic', refreshKeys: ['route'] };
  });
  const args = ['plugin', 'install', 'team/demo', '--scope', 'user', '--dry-run', '--script-timeout'];
  expect(await run([...args, '10000'])).toMatchObject({ exitCode: 0, data: { commandResults: [{ subcommands: ['run'] }] } });
  expect(await run([...args, '1000'])).toMatchObject({ exitCode: 3, status: 'blocked', data: { dryRun: true } });
  expect((await readCatalogGenerationState(env)).sources.team).toBeUndefined();
});

it('blocks a replacement preview for a healthy Active and requires confirmation when replacement is needed', async () => {
  const { preview, run, env, source } = await fixture();
  const sync = ['source', 'sync', 'team'];
  const replace = [...sync, '--replace-damaged'];
  expect(await run(sync)).toMatchObject({ exitCode: 0 });
  expect(await preview(replace)).toMatchObject({ exitCode: 3, status: 'blocked',
    diagnostics: [expect.objectContaining({ code: 'catalogGenerationReviewStale' })] });
  const { active } = (await readCatalogGenerationState(env)).sources.team!;
  const { entryDir } = resolveCatalogStoreLocation({ ...active!, env });
  await fs.remove(entryDir);
  await createCatalogSnapshotFixture(source, 'demo', [], 'updated');
  expect(await preview(sync)).toMatchObject({ exitCode: 3, status: 'blocked',
    diagnostics: [expect.objectContaining({ code: 'catalogReplaceDamagedRequired' })] });
  expect(await preview(replace)).toMatchObject({ exitCode: 0, status: 'success', data: {
    dryRun: true, activeChanged: false, confirmation: { required: true, provided: false },
  } });
  expect(await fs.pathExists(entryDir)).toBe(false);
});

it('previews first-time generic portable install from an unactivated source without activating it', async () => {
  const { env, cwd, preview } = await fixture();
  const genericSource = path.join(cwd, 'generic-source');
  await fs.outputFile(
    path.join(genericSource, 'plugins/demo/skills/demo/SKILL.md'),
    '---\nname: demo\ndescription: Demo skill\n---\n\n# Demo\n',
  );
  await fs.outputFile(path.join(genericSource, 'plugins/demo/skills/demo/README.md'), '# Demo\n');
  await createCatalogSnapshotFixture(genericSource, 'demo', [], 'generic-demo', manifest => {
    manifest.platforms = ['generic'];
    manifest.skills = './skills';
  });
  const currentConfig = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({
    env,
    expectedDigest: currentConfig.digest,
    config: { schemaVersion: 2, sources: [{ id: 'fresh', type: 'path', primary: true, path: genericSource }] },
  });
  await setTargets({ env, cwd, scope: 'user' }, ['generic']);
  expect((await readCatalogGenerationState(env)).sources.fresh?.active).toBeUndefined();
  const result = await preview(['plugin', 'install', 'fresh/demo', '--scope', 'user']);
  expect(result).toMatchObject({
    exitCode: 0,
    status: 'success',
    diagnostics: [],
    data: {
      dryRun: true,
      changes: { requirements: 'none', preferences: 'none', sources: 'none', config: 'none', outputs: 'none' },
      nodeResults: [expect.objectContaining({ pluginId: 'fresh/demo', target: 'generic', execution: 'not-run', blockerCodes: [] })],
    },
  });
  expect((await readCatalogGenerationState(env)).sources.fresh?.active).toBeUndefined();
});
