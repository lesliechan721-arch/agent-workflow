import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';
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
  const orderPath = path.join(cwd, 'script-order');
  const failPath = path.join(cwd, 'fail-middle');
  const projectSkill = (name: string, source = 'local') =>
    path.join(cwd, '.opencode', 'plugins', `aw-${source}-${name}`, 'skills', name, 'SKILL.md');
  const catalogs: Array<{ id: string; plugins: Array<{ name: string; provider?: string }> }> = [
    { id: 'local', plugins: [{ name: 'leaf' }, { name: 'middle', provider: 'leaf' },
      { name: 'root', provider: 'middle' }, { name: 'sibling' }] },
    { id: 'independent', plugins: [{ name: 'separate' }] },
  ];
  const skill = (name: string, version: string) => `---\nname: ${name}\ndescription: Use ${name}.\n---\nVersion ${version}.\n`;
  const publish = async (version: string) => {
    for (const { id, plugins } of catalogs) {
      const source = path.join(cwd, id);
      for (const { name, provider } of plugins) {
        const bundle = path.join(source, 'plugins', name);
        await fs.outputFile(path.join(bundle, 'skills', name, 'SKILL.md'), skill(name, version));
        await fs.outputFile(path.join(bundle, 'skills', name, 'README.md'), 'Skill fixture.');
        if (provider) await fs.outputFile(path.join(bundle, 'pre.mjs'), [
          "import fs from 'node:fs';",
          `const current = fs.readFileSync(${JSON.stringify(projectSkill(provider))}, 'utf8').includes(${JSON.stringify('Version ' + version)});`,
          `fs.appendFileSync(${JSON.stringify(orderPath)}, '${name}:' + (current ? 'current' : 'stale') + '\\n');`,
          ...(name === 'middle' ? [`if (fs.existsSync(${JSON.stringify(failPath)})) process.exit(12);`] : []),
        ].join('\n'));
      }
      await createDependencyCatalogSnapshotFixture(source, plugins.map(({ name, provider }) => ({
        name, dependencies: provider ? [provider] : [],
        configureManifest(manifest) {
          manifest.platforms = ['opencode'];
          manifest.version = version;
          manifest.extensions = {};
          manifest.skills = './skills';
          if (provider) manifest.scripts = { preApply: { path: './pre.mjs' } };
        },
      })));
    }
  };
  async function cli(...args: string[]) {
    const captured = createCapturedCliIo();
    const exitCode = await runCli(['plugin', ...args, '--context', 'project', '--yes', '--json'], {
      cwd, env, io: captured.io, interactive: false,
    });
    return { exitCode, result: JSON.parse(captured.readStdout()) as CommandResult<LifecycleData> };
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

  await publish('2.0.0');
  await activate();
  await fs.writeFile(orderPath, '');
  await fs.writeFile(failPath, '');
  const failed = await cli('sync', ...selected, '--rebuild');
  expect(failed.exitCode, JSON.stringify(failed.result.diagnostics)).toBe(4);
  expect(await fs.readFile(orderPath, 'utf8'), JSON.stringify(nodes(failed.result))).toBe('middle:current\n');
  expect(nodes(failed.result)).toEqual(expect.arrayContaining([
    expect.objectContaining({ pluginId: 'local/middle', execution: 'failed',
      blockerCodes: expect.arrayContaining(['preApplyFailed']) }),
    expect.objectContaining({ pluginId: 'local/root', execution: 'not-run',
      blockerCodes: expect.arrayContaining(['dependencyInstallFailed']) }),
    expect.objectContaining({ pluginId: 'local/sibling', execution: 'applied' }),
    expect.objectContaining({ pluginId: 'independent/separate', execution: 'applied' }),
  ]));
  await expect(fs.readFile(projectSkill('root'), 'utf8')).resolves.toBe(skill('root', '1.0.0'));
  await expect(fs.readFile(projectSkill('sibling'), 'utf8')).resolves.toBe(skill('sibling', '2.0.0'));
  await expect(fs.readFile(projectSkill('separate', 'independent'), 'utf8')).resolves.toBe(skill('separate', '2.0.0'));

  await fs.remove(failPath);
  await fs.writeFile(orderPath, '');
  const retried = await cli('sync', 'local/root', 'local/leaf', '--rebuild');
  expect(retried.exitCode, JSON.stringify(retried.result.diagnostics)).toBe(0);
  expect(await fs.readFile(orderPath, 'utf8')).toBe('middle:current\nroot:current\n');
  await expect(fs.readFile(projectSkill('root'), 'utf8')).resolves.toBe(skill('root', '2.0.0'));

  const rebuilt = await cli('sync', 'local/root', '--rebuild');
  expect(rebuilt.exitCode, JSON.stringify(rebuilt.result.diagnostics)).toBe(0);
  expect(nodes(rebuilt.result)).toEqual(expect.arrayContaining([
    expect.objectContaining({ pluginId: 'local/middle', execution: 'no-op' }),
    expect.objectContaining({ pluginId: 'local/root', execution: 'applied' }),
  ]));
}, 60_000);
