import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { observeIntent, writeIntent } from '../../src/intent/intent-store.js';
import type { RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';
import type { CommandResult } from '../../src/output/public-result.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function fixture(target: 'generic' | 'opencode') {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  await git(cwd, ['init', '--quiet'], env);
  if (target === 'opencode') installNativeTestDiscovery({ platforms: ['opencode'] });
  const catalog = path.join(cwd, 'catalog');
  await Promise.all(['leaf', 'root'].map(async (name) => {
    const dir = path.join(catalog, 'plugins', name, 'skills', `${name}-skill`);
    await fs.outputFile(path.join(dir, 'README.md'), `Use ${name}.\n`);
    await fs.outputFile(path.join(dir, 'SKILL.md'), `---\nname: ${name}-skill\ndescription: Fixture ${name}.\n---\n`);
  }));
  const writeCatalog = (leafVersion: string, rootVersion: string) => createDependencyCatalogSnapshotFixture(catalog, [
    { name: 'leaf', version: leafVersion },
    { name: 'root', dependencies: ['leaf'], version: rootVersion },
  ].map(({ name, dependencies, version }) => ({
    name, dependencies,
    configureManifest(manifest) {
      manifest.platforms = [target];
      manifest.version = version;
      manifest.skills = './skills';
      delete manifest.extensions;
    },
  })));
  await writeCatalog('1.0.0', '1.0.0');
  await replaceCatalogSourcesConfig({
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: catalog }] },
    expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest, env,
  });
  const activate = () => syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env, impactConfirmed: true });
  const publish = async (leafVersion: string, rootVersion = '1.0.0') => {
    await writeCatalog(leafVersion, rootVersion);
    await activate();
  };
  await activate();
  await setTargets({ cwd, env, scope: 'user' }, [target]);
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env });
  const install = async (name: string, scope: 'user' | 'project') => {
    const result = await cli('install', `team/${name}`, '--scope', scope, '--context', scope, '--yes');
    expect(result.exitCode, result.stdout).toBe(0);
  };
  return { cli, cwd, env, install, publish };
}

// Test Value Gate: observing an intact old dependency is complete even while it needs an update.
it('keeps a Project status query complete when its User dependency has an update', async () => {
  const { cli, cwd, env, install, publish } = await fixture('generic');
  await install('leaf', 'user');
  await install('root', 'project');
  await publish('2.0.0');

  type StatusData = {
    coverage: { requestComplete: boolean };
    inventory: Array<{ pluginId: string; targetResults: RootTargetStatus[] }>;
  };
  const full = await cli('status', '--context', 'project');
  const exact = await cli('status', 'team/root', '--context', 'project');
  const fullReport = full.parseJsonStdout<CommandResult<StatusData>>();
  const exactReport = exact.parseJsonStdout<CommandResult<StatusData>>();
  const fullRoot = fullReport.data.inventory.find(({ pluginId }) => pluginId === 'team/root');
  expect(full.exitCode, full.stdout).toBe(0);
  expect(fullReport).toMatchObject({ status: 'success', data: { coverage: { requestComplete: true } } });
  expect(fullRoot?.targetResults).toMatchObject([{
    summary: 'dependency-update-needed', dependencies: [{ pluginId: 'team/leaf', providerScope: 'user', assessment: {
      alignment: { inputMatch: 'outdated', outputHealth: 'intact' },
    } }],
  }]);
  expect(exactReport.data.inventory).toEqual([fullRoot]);
  expect.soft(exactReport).toMatchObject({ schemaVersion: 2, status: 'success', data: { coverage: { requestComplete: true } } });
  expect(exact.exitCode).toBe(0);

  const project = { cwd, env, scope: 'project' as const };
  const intent = await observeIntent(project);
  if (intent.state !== 'valid') throw new Error('Missing Project declaration.');
  await writeIntent(project, { ...intent.value,
    sources: { ...intent.value.sources, missing: { logicalIdentity: 'catalog:missing' } },
    roots: [...intent.value.roots, { pluginId: 'missing/other' }],
  });
  const partial = await cli('status', '--context', 'project');
  expect(partial.exitCode, partial.stdout).toBe(4);
  expect(partial.parseJsonStdout()).toMatchObject({
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'sourceMissing' })]),
  });
  const selected = await cli('status', 'team/root', '--context', 'project');
  expect(selected.exitCode, selected.stdout).toBe(0);
  expect(selected.parseJsonStdout()).toMatchObject({
    status: 'success', data: { coverage: { requestComplete: true }, inventory: [fullRoot] },
  });
});

// Test Value Gate: a copied dependency blocker must lead to one action for the physical conflict.
it.each(['user', 'project'] as const)('gives one recovery action for a foreign dependency in %s', async (scope) => {
  const { cli, cwd, env, install, publish } = await fixture('opencode');
  if (scope === 'user') await install('leaf', 'user');
  await install('root', 'project');

  const userPackage = path.join(env.XDG_CONFIG_HOME!, 'opencode', 'plugins', 'aw-team-leaf');
  const projectPackage = path.join(cwd, '.opencode', 'plugins', 'aw-team-leaf');
  const packageDir = scope === 'user' ? userPackage : projectPackage;
  const foreign = path.join(packageDir, 'foreign.txt');
  expect(await fs.pathExists(packageDir)).toBe(true);
  await fs.remove(packageDir);
  await fs.outputFile(foreign, 'Foreign package.\n');
  await publish('2.0.0', '2.0.0');

  const sync = await cli('sync', 'team/root', '--context', 'project', '--yes');
  const receipt = sync.parseJsonStdout<CommandResult>();
  expect(sync.exitCode, sync.stdout).toBe(3);
  expect(receipt).toMatchObject({ schemaVersion: 2, status: 'blocked' });
  expect(await fs.readFile(foreign, 'utf8')).toBe('Foreign package.\n');
  expect(await fs.pathExists(scope === 'user' ? projectPackage : userPackage)).toBe(false);
  const collisions = receipt.diagnostics.filter(({ code }) => code === 'artifactCollision');
  expect.soft(collisions.map(({ subject }) => subject), JSON.stringify(collisions)).toEqual([{ pluginId: 'team/leaf', target: 'opencode', scope }]);
  expect(receipt.nextActions.filter(({ kind }) => kind === 'manual')).toMatchObject([
    { kind: 'manual', message: expect.stringContaining(`team/leaf / opencode / ${scope}`) },
  ]);
});

it('projects a dependency installation consistently for full and single-plugin status without adding an intent', async () => {
  const { cli, install, env } = await fixture('generic');
  await install('root', 'user');
  for (const selectors of [[], ['team/leaf']]) {
    const result = await cli('status', ...selectors, '--context', 'user');
    expect(result.parseJsonStdout()).toMatchObject({ data: {
      requirements: { declarations: [{ roots: ['team/root'] }] },
      residualConfigs: [],
      dependencyInstallations: [{ pluginId: 'team/leaf', requiredBy: ['team/root'], targetResults: [{
        target: 'generic', physicalScope: 'user', summary: 'ready', installedVersion: '1.0.0',
        expectedVersion: '1.0.0', blockerCodes: [], deliveryPath: expect.stringContaining('skills'),
      }] }],
    } });
  }
  expect((await cli('status', 'team/root')).parseJsonStdout()).toMatchObject({ data: { dependencyInstallations: [] } });
  await fs.outputFile(path.join(env.AW_HOME!, 'plugin-config/team/leaf/config.json'), '{');
  expect((await cli('status', 'team/leaf')).parseJsonStdout()).toMatchObject({ data: {
    residualConfigs: [], dependencyInstallations: [{ pluginId: 'team/leaf', targetResults: [{
      summary: 'blocked', blockerCodes: expect.arrayContaining(['configInvalid']),
    }] }],
  } });
});
