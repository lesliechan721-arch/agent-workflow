import path from 'node:path';
import fs from 'fs-extra';
import { expect, it, onTestFinished, vi } from 'vitest';

import { resolvePreferencesPath, setTargets } from '../../src/intent/deployment-preferences.js';
import { resolveIntentPath } from '../../src/intent/intent-store.js';
import { runRecovery } from '../../src/lifecycle/operation.js';
import type { Confirmation } from '../../src/output/public-result.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import * as registry from '../../src/platforms/registry.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { applyCodexConfigTransactionFile, readCodexConfigFile } from '../../src/utils/codex-config.js';
import { resolvePluginConfigStorePath } from '../../src/utils/plugin-config.js';
import { git } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog, snapshotRegularTree } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function createConfiguredDependencyCatalog(catalog: string, platform: 'codex' | 'antigravity' | 'generic' | 'opencode', rootDependencies = ['provider'], dynamicSkillsOnly = false) {
  await fs.outputFile(path.join(catalog, 'plugins', 'root', 'render.mjs'), `import fs from 'node:fs';
const { allowedOutputKinds, config } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const files = {
  'SKILL.md': { text: '---\\nname: configured\\ndescription: Configured project skill.\\n---\\n' + config.values.mode + '\\n' },
  'README.md': { text: 'Project skill.\\n' },
};
console.log(JSON.stringify({ version: 3, components: allowedOutputKinds.includes('skill') && config.values.mode !== 'empty'
  ? [{ id: 'configured', kind: 'skill', name: 'configured', content: { files } }] : [], omitted: [], unmet: [] }));
`);
  for (const name of ['provider', 'root']) {
    await fs.outputFile(path.join(catalog, 'plugins', name, 'skills', name + '-skill', 'README.md'), name + ' skill.\n');
  }
  await createNativeDependencyCatalog(catalog, [
    { name: 'provider', configureManifest: (manifest) => { manifest.platforms = [platform]; } },
    { name: 'root', dependencies: rootDependencies, configureManifest: (manifest) => {
      manifest.platforms = [platform];
      if (dynamicSkillsOnly) manifest.skills = undefined;
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'original' } } };
      manifest.artifacts = { configKeys: ['mode'] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
    } },
  ]);
}

it.each(['generic', 'opencode'] as const)('requires confirmation before config withdraws installed %s output', async (platform) => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  const user = { cwd, env, scope: 'user' as const };
  if (platform === 'opencode') installNativeTestDiscovery({ platforms: [platform], executable: process.execPath });
  const catalog = path.join(cwd, 'catalog');
  await createConfiguredDependencyCatalog(catalog, platform, [], true);
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  await setTargets(user, [platform]);
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--context', 'user', '--json'], { cwd, env });
  const installed = await run('install', 'local/root', '--scope', 'user', '--yes');
  expect(installed.exitCode, installed.stdout).toBe(0);
  const output = platform === 'generic' ? path.join(env.HOME!, '.agents/skills/configured')
    : path.join(resolvePlatformConfigRoot(platform, { cwd, env }), 'plugins/aw-local-root');
  const config = resolvePluginConfigStorePath({ ...user, sourceId: 'local', pluginName: 'root' });
  expect(await fs.pathExists(output)).toBe(true);
  const args = ['config', 'set', 'local/root', 'mode', '--value-json', '"empty"', '--apply'];
  const review = await run(...args);
  expect(review.exitCode, review.stdout).toBe(3);
  expect(review.parseJsonStdout()).toMatchObject({ status: 'blocked', data: { configWrite: 'notStarted',
    confirmation: { required: true, provided: false, effects: expect.arrayContaining([expect.objectContaining({
      code: 'removeOwnedOutput', subject: { pluginId: 'local/root', target: platform, scope: 'user' },
    })]) } } });
  expect(await fs.pathExists(output)).toBe(true);
  expect(await fs.pathExists(config)).toBe(false);
  const applied = await run(...args, '--yes');
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(await fs.readJson(config)).toMatchObject({ common: { mode: 'empty' } });
  expect(await fs.pathExists(output)).toBe(false);
  const repeat = await run('config', 'apply', 'local/root');
  expect(repeat.exitCode, repeat.stdout).toBe(0);
  expect(repeat.parseJsonStdout()).toMatchObject({ status: 'success', nextActions: [] });
  expect(await fs.pathExists(output)).toBe(false);
}, 60_000);

it('requires confirmation before saving config and restoring its missing declared personal dependency', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await git(cwd, ['init', '--quiet']);
  const adapterFor = registry.getAgentPluginAdapter;
  const antigravity = adapterFor('antigravity');
  const discovery = vi.spyOn(registry, 'getAgentPluginAdapter').mockImplementation((target) =>
    target === 'antigravity' ? {
      ...antigravity,
      async discover(context) {
        return { platform: 'antigravity', availability: 'available', diagnostics: [], installations: [{
          id: 'antigravity-app', product: 'app', version: '1.3.4', availability: 'available', reasonCodes: [],
          entry: { kind: 'directory', configRoot: resolvePlatformConfigRoot('antigravity', context) },
        }] };
      },
    } : adapterFor(target));
  onTestFinished(() => discovery.mockRestore());

  const catalog = path.join(cwd, 'catalog');
  await createConfiguredDependencyCatalog(catalog, 'antigravity');
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  const user = { cwd, env, scope: 'user' as const };
  await setTargets(user, ['antigravity']);
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env });
  for (const [id, scope] of [['provider', 'user'], ['root', 'project']] as const) {
    const result = await run('install', `local/${id}`, '--scope', scope, '--context', scope, '--yes');
    expect(result.exitCode, result.stdout).toBe(0);
  }

  const providerOutput = path.join(resolvePlatformConfigRoot('antigravity', { cwd, env }), 'plugins', 'aw-local-provider');
  const projectPackages = path.join(cwd, '.agents', 'plugins');
  const rootSkill = path.join(projectPackages, 'root', 'skills', 'configured', 'SKILL.md');
  expect(await fs.readFile(rootSkill, 'utf8')).toContain('original');
  expect(await fs.pathExists(providerOutput)).toBe(true);
  await fs.remove(providerOutput);
  const configPath = resolvePluginConfigStorePath({ ...user, sourceId: 'local', pluginName: 'root' });
  const strongPaths = await Promise.all([resolveIntentPath(user), resolveIntentPath({ ...user, scope: 'project' }), resolvePreferencesPath(user)]);
  const readStrongState = () => Promise.all(strongPaths.map((file) => fs.readFile(file, 'utf8')));
  const previousStrongState = await readStrongState();
  const previousProjectOutputs = await snapshotRegularTree(projectPackages);

  const args = ['config', 'set', 'local/root', 'mode', '--context', 'project', '--value-json', '"updated"', '--apply'];
  const denied = await run(...args);
  expect(denied.exitCode, denied.stdout).toBe(3);
  expect(denied.parseJsonStdout()).toMatchObject({ schemaVersion: 2, status: 'blocked', data: {
    configWrite: 'notStarted',
    confirmation: { required: true, provided: false, effects: expect.arrayContaining([expect.objectContaining({
      code: 'changeCrossScopeProvider', actionLevel: 'install-declared-user', impact: 'user-wide',
      subject: { pluginId: 'local/provider', target: 'antigravity', scope: 'user' },
    })]) },
  } });
  expect(await fs.pathExists(configPath)).toBe(false);
  expect(await fs.pathExists(providerOutput)).toBe(false);
  expect(await snapshotRegularTree(projectPackages)).toEqual(previousProjectOutputs);
  expect(await readStrongState()).toEqual(previousStrongState);

  const applied = await run(...args, '--yes');
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(applied.parseJsonStdout()).toMatchObject({ schemaVersion: 2, status: 'success', data: {
    configWrite: 'succeeded', apply: { schemaVersion: 3, nodeResults: expect.arrayContaining([
      expect.objectContaining({ providerKey: 'antigravity:user:local/provider', execution: 'applied' }),
      expect.objectContaining({ providerKey: 'antigravity:project:local/root', execution: 'applied' }),
    ]) },
  } });
  expect(await fs.pathExists(providerOutput)).toBe(true);
  expect(await fs.pathExists(path.join(projectPackages, 'provider'))).toBe(false);
  expect(await fs.readFile(rootSkill, 'utf8')).toContain('updated');
  expect(await readStrongState()).toEqual(previousStrongState);
}, 60_000);

async function prepareCodexProject(rootDependencies?: string[], dynamicSkillsOnly = false) {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout } = isolation;
  const cwd = await fs.realpath(layout.fixtureCwd);
  const catalog = path.join(cwd, 'catalog');
  const { installed, nativeCliRunner } = await createCodexNativeTestRuntime(isolation);
  await git(cwd, ['init', '--quiet']);
  await createConfiguredDependencyCatalog(catalog, 'codex', rootDependencies, dynamicSkillsOnly);
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  await setTargets({ cwd, env, scope: 'user' }, ['codex']);
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
  const install = async (plugin: string, scope: 'user' | 'project') => {
    const result = await run('install', plugin, '--scope', scope, '--context', scope, '--yes');
    expect(result.exitCode, result.stdout).toBe(0);
    return result;
  };
  return { cwd, env, installed, nativeCliRunner, run, install };
}

it('reviews and applies a config change to a single installed Codex User package', async () => {
  const { cwd, env, installed, run, install } = await prepareCodexProject([]);
  await install('local/root', 'user');
  const [registrationId] = installed;
  expect([...installed]).toEqual([expect.stringMatching(/^root@/u)]);
  const marketplace = registrationId!.slice(registrationId!.lastIndexOf('@') + 1);
  const pluginCache = path.join(env.CODEX_HOME!, 'plugins', 'cache', marketplace, 'root', '1.0.0');
  const skill = path.join(pluginCache, 'skills', 'configured', 'SKILL.md');
  expect(await fs.readFile(skill, 'utf8')).toContain('original');
  const config = resolvePluginConfigStorePath({ cwd, env, scope: 'user', sourceId: 'local', pluginName: 'root' });
  const initialCache = await snapshotRegularTree(pluginCache);
  const args = ['config', 'set', 'local/root', 'mode', '--context', 'user', '--value-json', '"updated"', '--apply'];
  const blocked = await run(...args);
  expect(blocked.exitCode, blocked.stdout).toBe(3);
  expect(blocked.parseJsonStdout()).toMatchObject({ status: 'blocked', data: { configWrite: 'notStarted' } });
  const preview = blocked.parseJsonStdout<{ data: { confirmation: Confirmation } }>().data.confirmation;
  expect(preview).toMatchObject({ required: true, provided: false, effects: [expect.objectContaining({
    code: 'replaceSharedOutput', subject: { pluginId: 'local/root', target: 'codex', scope: 'user' },
  })] });
  expect(await fs.pathExists(config)).toBe(false);
  expect(await snapshotRegularTree(pluginCache)).toEqual(initialCache);

  const applied = await run(...args, '--yes');
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(applied.parseJsonStdout()).toMatchObject({ status: 'success', data: {
    configWrite: 'succeeded', confirmation: { ...preview, provided: true },
    apply: { state: 'succeeded', nodeResults: [expect.objectContaining({
      providerKey: 'codex:user:local/root', execution: 'applied',
    })] },
  } });
  expect(preview.effects[0]).not.toHaveProperty('actionLevel');
  expect(await fs.readJson(config)).toMatchObject({ common: { mode: 'updated' } });
  expect(await fs.readFile(skill, 'utf8')).toContain('updated');
}, 60_000);

it('reviews the Codex Project withdrawal before saving its new configuration', async () => {
  const { cwd, env, installed, run, install } = await prepareCodexProject([], true);
  await install('local/root', 'project');
  const config = resolvePluginConfigStorePath({ cwd, env, scope: 'user', sourceId: 'local', pluginName: 'root' });
  const args = ['config', 'set', 'local/root', 'mode', '--context', 'project', '--value-json', '"empty"', '--apply'];
  const review = await run(...args);
  expect(review.exitCode, review.stdout).toBe(3);
  expect(await fs.pathExists(config)).toBe(false);
  expect(installed.size).toBe(1);
  expect(review.parseJsonStdout()).toMatchObject({ data: { confirmation: { effects: expect.arrayContaining([
    expect.objectContaining({ code: 'removeOwnedOutput', subject: { pluginId: 'local/root', target: 'codex', scope: 'project' } }),
  ]) } } });
  const applied = await run(...args, '--yes');
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(await fs.readJson(config)).toMatchObject({ common: { mode: 'empty' } });
}, 60_000);

it.each([false, true])('reenables a disabled Codex User provider during config apply (explicit Project disable: %s)', async (projectDisabled) => {
  const { cwd, env, installed, run, install } = await prepareCodexProject();
  await install('local/provider', 'user');
  const [providerId] = installed;
  expect(providerId).toMatch(/^provider@/);
  await install('local/root', 'project');
  const userConfig = path.join(env.CODEX_HOME!, 'config.toml');
  const projectConfig = path.join(cwd, '.codex', 'config.toml');
  await applyCodexConfigTransactionFile(userConfig, { upsertPluginActivations: { [providerId!]: false } });
  if (projectDisabled) await applyCodexConfigTransactionFile(projectConfig, { upsertPluginActivations: { [providerId!]: false } });
  const providerActivation = async (file: string) => (await readCodexConfigFile(file)).snapshot.plugins[providerId!]?.enabled;
  expect(await providerActivation(projectConfig)).toBe(projectDisabled ? false : undefined);
  const configPath = resolvePluginConfigStorePath({ cwd, env, scope: 'user', sourceId: 'local', pluginName: 'root' });

  const args = ['config', 'set', 'local/root', 'mode', '--context', 'project', '--value-json', '"updated"', '--apply'];
  const denied = await run(...args);
  expect(denied.exitCode, denied.stdout).toBe(3);
  const review = denied.parseJsonStdout<{ data: { confirmation: Confirmation; configWrite: string } }>().data;
  expect(review.configWrite).toBe('notStarted');
  expect(review.confirmation.effects).toContainEqual(expect.objectContaining({
    actionLevel: 'reenable-disabled', subject: { pluginId: 'local/provider', target: 'codex', scope: 'user' },
  }));
  expect.soft(review.confirmation.effects.filter((effect) => effect.code === 'replaceSharedOutput'
    && effect.subject?.pluginId === 'local/root')).toEqual([
    expect.objectContaining({ actionLevel: 'update-shared-package', subject: { pluginId: 'local/root', target: 'codex', scope: 'project' } }),
  ]);
  expect(await fs.pathExists(configPath)).toBe(false);
  expect(await providerActivation(userConfig)).toBe(false);

  const applied = await run(...args, '--yes');
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(applied.parseJsonStdout()).toMatchObject({ status: 'success', data: {
    configWrite: 'succeeded', apply: { nodeResults: expect.arrayContaining([
      expect.objectContaining({ providerKey: 'codex:user:local/provider', scope: 'user', execution: 'applied' }),
      expect.objectContaining({ providerKey: 'codex:project:local/root', scope: 'project', execution: 'applied' }),
    ]) },
  } });
  expect(await providerActivation(userConfig)).toBe(true);
  const nodes = applied.parseJsonStdout<{ data: { apply: { nodeResults: Array<{ pluginId: string; scope: string; execution: string }> } } }>()
    .data.apply.nodeResults.filter((node) => node.pluginId === 'local/provider');
  expect(nodes.map(({ scope, execution }) => [scope, execution])).toEqual(projectDisabled
    ? [['user', 'applied'], ['project', 'applied']] : [['user', 'applied']]);
  expect(await providerActivation(projectConfig)).toBe(projectDisabled ? true : undefined);
}, 60_000);

it('asks for confirmation before a direct rebuild', async () => {
  const { cwd, env, install, nativeCliRunner } = await prepareCodexProject();
  await install('local/provider', 'user');
  const denied = await runRecovery('reinstall', ['local/provider'], { cwd, env, scope: 'user', context: 'user', cliVersion: '1.0.0' }, { nativeCliRunner });
  expect(denied.blockers).toContainEqual(expect.objectContaining({ code: 'confirmationRequired' }));
  expect(denied.outputsMayHaveChanged).toBe(false);
}, 60_000);
