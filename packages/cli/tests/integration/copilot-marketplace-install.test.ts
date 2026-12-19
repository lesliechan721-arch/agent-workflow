import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';

import { setTargets } from '../../src/intent/deployment-preferences.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function copilotFixture() {
  installNativeTestDiscovery({ platforms: ['copilot'], executable: process.execPath });
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const source = path.join(cwd, 'catalog');
  const host = resolvePlatformConfigRoot('copilot', { cwd, env });
  const userSettings = path.join(host, 'settings.json');
  const projectSettings = path.join(cwd, '.github', 'copilot', 'settings.local.json');
  const plugins = [{ name: 'helper', roles: ['reviewer'], dependencies: [] },
    { name: 'review', roles: ['reviewer', 'planner'], dependencies: ['helper'] }];
  const ids = plugins.map(({ name }) => `team/${name}`);
  const prompt = (name: string) => `Carry out the ${name} role.`;
  await fs.ensureDir(path.join(cwd, '.git'));
  await createDependencyCatalogSnapshotFixture(source, plugins.map(({ name, roles, dependencies }) => ({ name, dependencies,
    configureManifest(manifest) {
      manifest.platforms = ['copilot'];
      delete manifest.skills;
      manifest.extensions = { agents: roles.map((role) => ({ name: role, description: `${role} role`, prompt: prompt(role) })) };
    },
  })));
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await setTargets({ cwd, env, scope: 'user' }, ['copilot']);

  let market: { root: string; name: string } | undefined;
  const installed: string[] = [];
  let observedUnpublishedSibling = false;
  let projectTrusted = true;
  const readSettings = async (file: string) => await fs.pathExists(file) ? await fs.readJson(file) : {};
  const nativeCliRunner = async ({ args, cwd: observedCwd }: NativeCliInvocation) => {
    let value: unknown = [];
    if (args.join(' ') === 'plugin marketplace list --json') {
      value = market ? [{ name: market.name, source: `Local: ${market.root}` }] : [];
    } else if (args.join(' ') === 'plugin list --json') {
      if (market) {
        const { root, name } = market;
        const { plugins: entries } = await fs.readJson(path.join(root, '.github', 'plugin', 'marketplace.json')) as {
          plugins: Array<{ name: string; version: string }>;
        };
        const user = await readSettings(userSettings);
        const project = projectTrusted && observedCwd === cwd ? await readSettings(projectSettings) : {};
        value = await Promise.all(entries.map(async (entry) => {
          const id = `${entry.name}@${name}`;
          const enabled = (project.enabledPlugins?.[id] ?? user.enabledPlugins?.[id]) === true;
          if (entry.name === 'review' && !enabled && installed.includes('helper')
            && !await fs.pathExists(path.join(root, 'plugins', entry.name))) observedUnpublishedSibling = true;
          return { ...entry, marketplace: name, source: 'live', installedFrom: root, enabled };
        }));
      }
    } else if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
      expect(market).toBeUndefined();
      const root = args[3]!;
      const { name } = await fs.readJson(path.join(root, '.github', 'plugin', 'marketplace.json'));
      market = { root, name };
    } else if (args.slice(0, 2).join(' ') === 'plugin install') {
      const [name, marketplace] = args[2]!.split('@');
      expect(marketplace).toBe(market!.name);
      expect(await fs.pathExists(path.join(market!.root, 'plugins', name!))).toBe(true);
      installed.push(name!);
    } else throw new Error(`Unexpected Copilot request ${args.join(' ')}`);
    return { exitCode: 0, stdout: JSON.stringify(value), stderr: '' };
  };
  const invoke = (context: 'user' | 'project', ...args: string[]) =>
    runCliEntry(['plugin', ...args, '--context', context, '--json'], { cwd, env, nativeCliRunner, interactive: false });
  const run = async (context: 'user' | 'project', ...args: string[]) => {
    const result = await invoke(context, ...args);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    return result.parseJsonStdout();
  };
  const install = (context: 'user' | 'project', selected: string[]) => run(context, 'install', ...selected, '--scope', context, '--target', 'copilot', '--yes');
  return { install, run, invoke, plugins, ids, prompt, installed, projectSettings, userSettings,
    setProjectTrust(trusted: boolean) { projectTrusted = trusted; },
    async listProjectPlugins() {
      const result = await nativeCliRunner({ command: process.execPath, args: ['plugin', 'list', '--json'], cwd });
      return JSON.parse(result.stdout);
    },
    get market() { return market; },
    get observedUnpublishedSibling() { return observedUnpublishedSibling; } };
}

it.each(['omitted', 'named'])('revokes local Copilot activation in an untrusted project (%s selector)', async (selector) => {
  const { install, run, projectSettings, userSettings, setProjectTrust, listProjectPlugins } = await copilotFixture();
  const plugin = 'team/helper';
  const id = 'helper@aw-team';
  await install('project', [plugin]);
  await run('project', 'remove', plugin, '--scope', 'project', '--only', 'requirements', '--yes');
  const user = await fs.readFile(userSettings, 'utf8');
  expect((await fs.readJson(projectSettings)).enabledPlugins[id]).toBe(true);
  setProjectTrust(false);
  const disabled = expect.objectContaining({ name: 'helper', enabled: false });
  expect(await listProjectPlugins()).toContainEqual(disabled);
  const removed = await run('project', 'remove', ...(selector === 'named' ? [plugin] : []),
    '--only', 'outputs', '--scope', 'project', '--target', 'copilot', '--yes');
  expect(removed).toMatchObject({ status: 'success', data: { changes: { outputs: 'changed' } } });
  expect((await fs.readJson(projectSettings)).enabledPlugins[id]).toBe(false);
  expect(await fs.readFile(userSettings, 'utf8')).toBe(user);
  setProjectTrust(true);
  expect(await listProjectPlugins()).toContainEqual(disabled);
});

// Test Value Gate: a local marketplace exposes its other live entries before
// their packages are published. Both roots must still be registered. A Project
// consumer of an inherited package must report its actual User recovery scope.
it.each([
  { scope: 'user', inherited: false },
  { scope: 'project', inherited: false },
  { scope: 'project', inherited: true },
] as const)('installs two Copilot roots with live marketplace entries ($scope, inherited: $inherited)', async ({ scope, inherited }) => {
  const fixture = await copilotFixture();
  const { install, run, invoke, plugins, ids, prompt, installed } = fixture;
  const deployment = (roles: string[]) => expect.objectContaining({
    installedComponents: roles.map((role) => expect.objectContaining({ id: `agent:${role}`, presence: 'present' })),
  });
  const applied = (context: 'user' | 'project', units: typeof plugins) => ({ status: 'success', data: {
    remainingTargets: [], nodeResults: units.map(({ name, roles }) => ({
      pluginId: `team/${name}`, target: 'copilot', scope: context, execution: 'applied',
      postAssessment: { alignment: { outputHealth: 'intact' }, deployments: [deployment(roles)] },
    })),
  } });
  if (inherited) {
    await expect(install('user', ids.slice(0, 1))).resolves.toMatchObject(applied('user', plugins.slice(0, 1)));
    await expect(install('project', ids.slice(1))).resolves.toMatchObject(applied('project', plugins.slice(1)));
  } else await expect(install(scope, ids)).resolves.toMatchObject(applied(scope, plugins));
  const { market, observedUnpublishedSibling } = fixture;
  if (!inherited) expect(observedUnpublishedSibling).toBe(true);
  expect(installed).toEqual(plugins.map(({ name }) => name));
  for (const { name, roles } of plugins) for (const role of roles) {
    expect(await fs.readFile(path.join(market!.root, 'plugins', name, 'com.github.copilot', 'agents', `aw-team-${name}-${role}.agent.md`), 'utf8'))
      .toContain(prompt(role));
  }
  expect(await run(scope, 'status')).toMatchObject({ status: 'success', data: { allSatisfied: true, inSync: true,
    inventory: expect.arrayContaining(plugins.map(({ name, roles }) => expect.objectContaining({ pluginId: `team/${name}`,
      targetResults: [expect.objectContaining({ target: 'copilot', requirementScope: inherited && name === 'helper' ? 'user' : scope, summary: 'ready',
        own: expect.objectContaining({ deployments: [deployment(roles)] }),
      })] }))),
  } });
  expect(await run(scope, 'sync', '--yes')).toMatchObject({ status: 'success', data: { changes: { outputs: 'none' }, remainingTargets: [] } });
  expect(installed).toEqual(plugins.map(({ name }) => name));

  if (inherited) {
    await fs.remove(path.join(market!.root, 'plugins', 'helper'));
    const result = await invoke('project', 'status', 'team/review');
    expect(result.parseJsonStdout()).toMatchObject({
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'platformPackageMissing',
        subject: { pluginId: 'team/helper', target: 'copilot', scope: 'user' } })]),
      data: { inventory: [{ targetResults: [{ dependencies: [{ pluginId: 'team/helper', providerScope: 'user',
        assessment: { alignment: { outputHealth: 'missing' } },
      }] }] }] },
    });
  }
});
