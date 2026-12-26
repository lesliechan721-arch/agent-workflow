import path from 'node:path';
import fs from 'fs-extra';
import { expect, it, vi } from 'vitest';
import { runCli } from '../../src/index.js';
import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import type { CommandResult } from '../../src/output/public-result.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

it('rebuilds selected Native roots only after their dependencies succeed', async () => {
  installNativeTestDiscovery({ platforms: ['opencode'], executable: process.execPath });
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  const projectPluginRoot = (name: string, source = 'local') =>
    path.join(cwd, '.opencode', 'plugins', `aw-${source}-${name}`);
  const projectSkill = (name: string, source = 'local') =>
    path.join(projectPluginRoot(name, source), 'skills', name, 'SKILL.md');
  const catalogs: Array<{ id: string; plugins: Array<{ name: string; provider?: string }> }> = [
    { id: 'local', plugins: [{ name: 'leaf' }, { name: 'middle', provider: 'leaf' },
      { name: 'root', provider: 'middle' }, { name: 'sibling' }] },
    { id: 'independent', plugins: [{ name: 'separate' }] },
  ];
  const skill = (name: string, version: string) => `---\nname: ${name}\ndescription: Use ${name}.\n---\nVersion ${version}.\n`;
  const publish = async (version: string) => {
    for (const { id, plugins } of catalogs) {
      const source = path.join(cwd, id);
      for (const { name } of plugins) {
        const bundle = path.join(source, 'plugins', name);
        await fs.outputFile(path.join(bundle, 'skills', name, 'SKILL.md'), skill(name, version));
        await fs.outputFile(path.join(bundle, 'skills', name, 'README.md'), 'Skill fixture.');
      }
      await createDependencyCatalogSnapshotFixture(source, plugins.map(({ name, provider }) => ({
        name, dependencies: provider ? [provider] : [],
        configureManifest(manifest) {
          manifest.platforms = ['opencode'];
          manifest.version = version;
          manifest.extensions = {};
          manifest.skills = './skills';
        },
      })));
    }
  };
  async function cli(...args: string[]) {
    const captured = createCapturedCliIo();
    const exitCode = await runCli(['plugin', ...args, '--context', 'project', '--yes', '--json'], {
      cwd, env, io: captured.io, interactive: false,
    });
    return { exitCode, stderr: captured.readStderr(), result: JSON.parse(captured.readStdout()) as CommandResult<LifecycleData> };
  }
  const activate = async () => {
    for (const { id } of catalogs) {
      await syncCatalogSourceGeneration({ sourceId: id, cliVersion: '1.0.0', cwd, env, impactConfirmed: true });
    }
  };
  const nodes = ({ data }: CommandResult<LifecycleData>) => data.nodeResults.map(({ pluginId, execution, blockerCodes }) =>
    ({ pluginId, execution, blockerCodes }));

  await fs.ensureDir(path.join(cwd, '.git'));
  await publish('1.0.0');
  const { digest } = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: catalogs.map(({ id }) => ({ id, type: 'path', primary: id === 'local', path: path.join(cwd, id) })),
  }, expectedDigest: digest, env });
  await activate();
  await setTargets({ cwd, env, scope: 'user' }, ['opencode']);
  const selected = ['local/leaf', 'local/root', 'local/sibling', 'independent/separate'];
  const installed = await cli('install', ...selected, '--scope', 'project');
  expect(installed.exitCode, JSON.stringify(installed.result.diagnostics)).toBe(0);

  const active = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { ...active.config, sources: [...active.config.sources,
    { id: 'inactive', type: 'path', primary: false, path: path.join(cwd, 'inactive') }] }, expectedDigest: active.digest, env });
  await fs.writeFile(projectSkill('middle'), 'damaged');
  const repaired = await cli('sync', 'middle');
  expect(repaired.exitCode, JSON.stringify(repaired.result.diagnostics)).toBe(0);
  expect(nodes(repaired.result).map(node => node.pluginId).sort()).toEqual(['local/leaf', 'local/middle']);
  expect(repaired.result.data.requirements.roots).not.toContain('local/middle');
  await expect(fs.readFile(projectSkill('middle'), 'utf8')).resolves.toBe(skill('middle', '1.0.0'));
  await publish('2.0.0');
  await activate();
  const move = fs.move.bind(fs);
  const publishOrder: string[] = [];
  let failMiddle = true;
  const moveSpy = vi.spyOn(fs, 'move').mockImplementation(async (source: string, destination: string, options?: fs.MoveOptions) => {
    for (const [name, provider] of [['middle', 'leaf'], ['root', 'middle']] as const) {
      if (destination === projectPluginRoot(name) && !source.endsWith('.previous')) {
        const providerCurrent = (await fs.readFile(projectSkill(provider), 'utf8')).includes('Version 2.0.0');
        publishOrder.push(`${name}:${providerCurrent ? 'current' : 'stale'}`);
        if (name === 'middle' && failMiddle) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
    }
    return move(source, destination, options);
  });
  try {
    const failed = await cli('sync', ...selected, '--rebuild', '--progress-jsonl');
    expect(failed.exitCode, JSON.stringify(failed.result.diagnostics)).toBe(4);
    const frames = failed.stderr.trim().split('\n').map(line => JSON.parse(line));
    expect(frames.filter(frame => frame.pluginId === 'local/middle')).toMatchObject([
      { status: 'pending' }, { status: 'running' }, { status: 'failed', reasonCode: expect.any(String) },
    ]);
    expect(frames.filter(frame => frame.pluginId === 'local/root')).toMatchObject([
      { status: 'pending' }, { status: 'skipped', reasonCode: 'dependencyInstallFailed' },
    ]);
    expect(publishOrder, JSON.stringify(nodes(failed.result))).toEqual(['middle:current']);
    expect(nodes(failed.result)).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'local/middle', execution: expect.stringMatching(/^(?:failed|partial)$/u) }),
      expect.objectContaining({ pluginId: 'local/root', execution: 'not-run',
        blockerCodes: expect.arrayContaining(['dependencyInstallFailed']) }),
      expect.objectContaining({ pluginId: 'local/sibling', execution: 'applied' }),
      expect.objectContaining({ pluginId: 'independent/separate', execution: 'applied' }),
    ]));
    await expect(fs.readFile(projectSkill('root'), 'utf8')).resolves.toBe(skill('root', '1.0.0'));
    await expect(fs.readFile(projectSkill('sibling'), 'utf8')).resolves.toBe(skill('sibling', '2.0.0'));
    await expect(fs.readFile(projectSkill('separate', 'independent'), 'utf8')).resolves.toBe(skill('separate', '2.0.0'));

    failMiddle = false;
    publishOrder.length = 0;
    const retried = await cli('sync', 'local/root', 'local/leaf', '--rebuild');
    expect(retried.exitCode, JSON.stringify(retried.result.diagnostics)).toBe(0);
    expect(publishOrder).toEqual(['middle:current', 'root:current']);
    await expect(fs.readFile(projectSkill('root'), 'utf8')).resolves.toBe(skill('root', '2.0.0'));

    const rebuilt = await cli('sync', 'local/root', '--rebuild');
    expect(rebuilt.exitCode, JSON.stringify(rebuilt.result.diagnostics)).toBe(0);
    expect(nodes(rebuilt.result)).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'local/middle', execution: 'no-op' }),
      expect.objectContaining({ pluginId: 'local/root', execution: 'applied' }),
    ]));
  } finally { moveSpy.mockRestore(); }
}, 60_000);
