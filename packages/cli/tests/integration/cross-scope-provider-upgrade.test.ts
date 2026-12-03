import path from 'node:path';
import fs from 'fs-extra';
import { expect, it, onTestFinished, vi } from 'vitest';

import { resolvePreferencesPath, setTargets } from '../../src/intent/deployment-preferences.js';
import { resolveIntentPath } from '../../src/intent/intent-store.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import type { CommandResult, Confirmation } from '../../src/output/public-result.js';
import * as registry from '../../src/platforms/registry.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { applyCodexConfigTransactionFile } from '../../src/utils/codex-config.js';
import type { NativeCliRunner } from '../../src/utils/native-cli.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { git } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog, snapshotRegularTree } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

// An expected Codex supplement is missing both before the first install and after local damage.
it('distinguishes an uninstalled Codex User provider from a missing supplement in Project Review', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  await git(cwd, ['init', '--quiet']);
  const catalog = path.join(cwd, 'catalog');
  await createNativeDependencyCatalog(catalog, [
    { name: 'provider', configureManifest(manifest) {
      manifest.extensions = { agents: [{ name: 'reviewer', description: 'Reviewer.', prompt: 'Review the changes.' }] };
    } },
    { name: 'root', dependencies: ['provider'] },
  ]);
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  await setTargets({ cwd, env, scope: 'user' }, ['codex']);
  const codex = await createCodexNativeTestRuntime(isolation);
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner: codex.nativeCliRunner });
  for (const [id, scope] of [['provider', 'user'], ['root', 'project']] as const) {
    const declared = await cli('install', `local/${id}`, '--scope', scope, '--context', scope, '--only', 'requirements', '--yes');
    expect(declared.exitCode, declared.stdout).toBe(0);
  }
  const role = path.join(env.CODEX_HOME!, 'agents', 'aw-local-provider-reviewer.toml');
  const sync = (...args: string[]) => cli('sync', 'local/root', '--context', 'project', ...args);
  const providerEffect = (actionLevel: string) => ({ actionLevel,
    subject: { pluginId: 'local/provider', target: 'codex', scope: 'user' } });
  const expectReview = async (actionLevel: string) => {
    const review = await sync();
    expect(review.exitCode, review.stdout).toBe(3);
    expect(review.parseJsonStdout()).toMatchObject({ data: { changes: { outputs: 'none' }, confirmation: {
      required: true, provided: false, effects: expect.arrayContaining([expect.objectContaining(providerEffect(actionLevel))]),
    } } });
    await expect(fs.pathExists(role)).resolves.toBe(false);
  };
  await expectReview('install-declared-user');
  const installed = await sync('--yes');
  expect(installed.exitCode, installed.stdout).toBe(0);
  const expectedRole = await fs.readFile(role, 'utf8');
  await fs.remove(role);
  await expectReview('repair-damaged');
  const repaired = await sync('--yes');
  expect(repaired.exitCode, repaired.stdout).toBe(0);
  await expect(fs.readFile(role, 'utf8')).resolves.toBe(expectedRole);
}, 45_000);

// Both platform layouts must resolve the same dependency revision and disclose a User write before making it.
it('upgrades the personal provider of a project chain on Codex and Antigravity after confirmation', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const env = isolation.env;
  const cwd = await fs.realpath(isolation.layout.fixtureCwd);
  const catalog = path.join(cwd, 'catalog');
  await git(cwd, ['init', '--quiet']);
  const codex = await createCodexNativeTestRuntime(isolation);
  const adapterFor = registry.getAgentPluginAdapter;
  const antigravity = adapterFor('antigravity');
  const discovery = vi.spyOn(registry, 'getAgentPluginAdapter').mockImplementation(target =>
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
  const selection = ['codex', 'antigravity'] as const;
  const configured = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ env, expectedDigest: configured.digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  async function publish(version: string, providerContent = 'provider skill.\n') {
    const plugins = ['provider', 'middle', 'root'];
    for (const name of plugins) {
      await fs.outputFile(path.join(catalog, 'plugins', name, 'skills', name + '-skill', 'README.md'), name === 'provider' ? providerContent : name + ' skill.\n');
    }
    await createNativeDependencyCatalog(catalog, plugins.map((name, i, names) => ({
      name, dependencies: i ? [names[i - 1]!] : [],
      configureManifest(manifest) { manifest.version = version; manifest.platforms = [...selection]; },
    })));
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env, impactConfirmed: true });
  }
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner: codex.nativeCliRunner });
  const user = { cwd, env, scope: 'user' as const };
  const project = { cwd, env, scope: 'project' as const };
  await publish('1.0.0');
  await setTargets(user, [...selection]);
  for (const [id, scope] of [['provider', 'user'], ['root', 'project']] as const) {
    const installed = await cli('install', `local/${id}`, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }
  const strongPaths = await Promise.all([resolveIntentPath(user), resolveIntentPath(project), resolvePreferencesPath(user)]);
  const readStrong = () => Promise.all(strongPaths.map(file => fs.readFile(file, 'utf8')));
  const original = await readStrong();
  const host = resolvePlatformConfigRoot('antigravity', { cwd, env });
  const userPackages = path.join(host, 'plugins');
  const projectPackages = path.join(cwd, '.agents', 'plugins');
  const readOutputs = () => Promise.all([userPackages, projectPackages, env.CODEX_HOME!, path.join(cwd, '.codex')].map(snapshotRegularTree));
  const before = await readOutputs();
  await publish('2.0.0');
  const query = await cli('status', 'local/root', '--context', 'project');
  expect(query.exitCode, query.stdout).toBe(0);
  const status = query.parseJsonStdout();
  expect(status).toMatchObject({ schemaVersion: 2, data: { schemaVersion: 3, allSatisfied: false, inSync: false,
    targetCounts: { unit: 'target', updateAvailable: 2 }, rootCounts: { unit: 'root', updateAvailable: 1 },
    inventory: [{ pluginId: 'local/root', targetResults: expect.arrayContaining(selection.map(target => expect.objectContaining({
      target, own: expect.objectContaining({ alignment: expect.objectContaining({ inputMatch: 'outdated' }) }),
      dependencies: expect.arrayContaining([expect.objectContaining({ kind: 'bound', pluginId: 'local/provider', providerScope: 'user',
        assessment: expect.objectContaining({ deployments: expect.arrayContaining([expect.objectContaining({
          package: 'present', integrity: 'intact', installedVersion: '1.0.0',
        })]) }),
      })]),
    }))) }],
  } });
  // Codex reports effective consumption, while its Project-only activation switch is unconfirmed for this inherited package.
  expect(status).toMatchObject({ data: { inventory: [{ targetResults: expect.arrayContaining([
    expect.objectContaining({ target: 'codex', dependencies: expect.arrayContaining([
      expect.objectContaining({ pluginId: 'local/provider', providerScope: 'user', assessment: expect.objectContaining({
        alignment: expect.objectContaining({ activationHealth: 'active' }),
        deployments: expect.arrayContaining([expect.objectContaining({ scopeActivation: 'unknown' })]),
      }) }),
    ]) }),
  ]) }] } });
  const sync = (...args: string[]) => cli('sync', 'local/root', '--context', 'project', ...args);
  const denied = await sync();
  expect(denied.exitCode, denied.stdout).toBe(3);
  expect(denied.parseJsonStdout()).toMatchObject({ status: 'blocked', data: {
    confirmation: { required: true, provided: false },
    changes: { requirements: 'none', preferences: 'none', config: 'none', sources: 'none', outputs: 'none' },
  } });
  const review = denied.parseJsonStdout<{ data: { confirmation: Confirmation } }>().data.confirmation;
  const replacement = review.effects.filter(({ code, subject }) => code === 'replaceSharedOutput'
    && subject?.pluginId === 'local/root' && subject.target === 'codex' && subject.scope === 'project');
  expect(replacement).toEqual([expect.objectContaining({ actionLevel: 'update-shared-package' })]);
  expect(await readStrong()).toEqual(original);
  expect(await readOutputs()).toEqual(before);
  const upgraded = await sync('--yes');
  expect(upgraded.exitCode, upgraded.stdout).toBe(0);
  expect(upgraded.parseJsonStdout()).toMatchObject({ status: 'success', data: {
    nodeResults: expect.arrayContaining(selection.map(target => expect.objectContaining({
      providerKey: `${target}:user:local/provider`, execution: 'applied',
    }))),
  } });
  expect(await fs.pathExists(path.join(projectPackages, 'provider'))).toBe(false);
  const after = await readOutputs();
  expect(after).not.toEqual(before);
  const repeated = await sync();
  expect(repeated.exitCode, repeated.stdout).toBe(0);
  expect(repeated.parseJsonStdout()).toMatchObject({ status: 'success', data: { changes: { outputs: 'none' },
    nodeResults: expect.arrayContaining(selection.map(target => expect.objectContaining({
      providerKey: `${target}:project:local/root`, execution: 'no-op',
    }))),
  } });
  expect(await readOutputs()).toEqual(after);
  expect(await readStrong()).toEqual(original);

  await publish('2.0.0', 'Revised provider skill at the same version.\n');
  const revised = await sync();
  expect(revised.exitCode, revised.stdout).toBe(3);
  expect(revised.parseJsonStdout()).toMatchObject({ data: { confirmation: { effects: expect.arrayContaining([
    expect.objectContaining({ subject: { pluginId: 'local/provider', target: 'antigravity', scope: 'user' },
      actionLevel: 'upgrade-outdated' }),
  ]) } } });
  expect(await readOutputs()).toEqual(after);

  // The next release can still update Codex if someone replaces the personal Antigravity package.
  const personal = path.join(userPackages, 'aw-local-provider');
  await fs.move(personal, path.join(cwd, 'saved-owned-provider'));
  await fs.outputFile(path.join(personal, 'README.md'), 'Hand-installed personal plugin.\n');
  await publish('3.0.0');
  const partial = await sync('--yes');
  expect(partial.exitCode, partial.stdout).toBe(4);
  expect(partial.parseJsonStdout()).toMatchObject({ status: 'partial', data: {
    nodeResults: expect.arrayContaining([
      expect.objectContaining({ providerKey: 'codex:user:local/provider', execution: 'applied' }),
      expect.objectContaining({ providerKey: 'antigravity:project:local/root', execution: 'not-run' }),
    ]),
  } });
  const actions = partial.parseJsonStdout<CommandResult>().nextActions;
  const prerequisite = actions.findIndex(action => action.kind === 'manual' && /owner|foreign|conflict/i.test(action.message));
  const retry = actions.findIndex(action => action.kind === 'command' && action.argv.includes('local/root')
    && action.argv.includes('antigravity'));
  expect(prerequisite, JSON.stringify(actions)).toBeGreaterThanOrEqual(0);
  expect(retry, JSON.stringify(actions)).toBeGreaterThan(prerequisite);
  expect(new Set(actions.map(action => action.kind === 'command' ? JSON.stringify(action.argv) : action.message)).size).toBe(actions.length);
  expect(await fs.readdir(personal)).toEqual(['README.md']);
  expect(await fs.readFile(path.join(personal, 'README.md'), 'utf8')).toBe('Hand-installed personal plugin.\n');
  expect(await readStrong()).toEqual(original);
}, 60_000);

async function prepareSharedProject(platform: 'claude' | 'codex', nativeCliRunner: NativeCliRunner) {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  const catalog = path.join(cwd, 'catalog');
  const hookTrace = path.join(cwd, 'observed-activation');
  await git(cwd, ['init', '--quiet']);
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  await setTargets({ cwd, env, scope: 'user' }, [platform]);
  const root = path.join(catalog, 'plugins', 'root');
  if (platform === 'codex') {
    await fs.outputFile(path.join(root, 'pre-apply.mjs'), `import fs from 'node:fs';
const file = ${JSON.stringify(path.join(cwd, '.codex', 'config.toml'))};
fs.writeFileSync(${JSON.stringify(hookTrace)}, fs.existsSync(file) ? fs.readFileSync(file) : 'absent');
`);
  } else {
    await fs.outputFile(path.join(root, 'render.mjs'), `import fs from 'node:fs';
const { config, allowedOutputKinds } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
console.log(JSON.stringify({ version: 3, components: allowedOutputKinds.includes('skill') ? [{
  kind: 'skill', id: 'configured', name: 'configured', content: { files: {
    'SKILL.md': { text: '---\\nname: configured\\ndescription: Configured.\\n---\\n' + config.values.mode },
    'README.md': { text: 'Configured.\\n' },
  } }
}] : [], omitted: [], unmet: [] }));
`);
  }
  const publish = async (version: string) => {
    for (const name of ['provider', 'root']) {
      await fs.outputFile(path.join(catalog, 'plugins', name, 'skills', name + '-skill', 'README.md'), name + ' skill.\n');
    }
    await createNativeDependencyCatalog(catalog, [
      { name: 'provider', configureManifest(m) { m.version = version; m.platforms = [platform]; } },
      { name: 'root', dependencies: ['provider'], configureManifest(m) {
        m.version = version; m.platforms = [platform];
        if (platform === 'codex') m.scripts = { preApply: { path: './pre-apply.mjs' } };
        else {
          m.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'initial' } } };
          m.artifacts = { configKeys: ['mode'] };
          m.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        }
      } },
    ]);
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env, impactConfirmed: true });
  };
  await publish('1.0.0');
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
  for (const [name, scope] of [['provider', 'user'], ['root', 'project']] as const) {
    const installed = await run('install', 'local/' + name, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }
  return { cwd, run, publish, hookTrace, root };
}

it('runs the Codex project hook only after enabling its provider in this workspace', async () => {
  const codex = await createCodexNativeTestRuntime(getCurrentSourceTestIsolation());
  const { cwd, run, publish, hookTrace, root } = await prepareSharedProject('codex', codex.nativeCliRunner);
  const provider = [...codex.installed].find((id) => id.startsWith('provider@'))!;
  await applyCodexConfigTransactionFile(path.join(cwd, '.codex', 'config.toml'), { upsertPluginActivations: { [provider]: false } });
  await publish('2.0.0');
  await fs.remove(hookTrace);
  const synced = await run('sync', 'local/root', '--context', 'project', '--yes');
  expect(synced.exitCode, synced.stdout).toBe(0);
  const enabled = `[plugins."${provider}"]\nenabled = true`;
  expect(await fs.readFile(hookTrace, 'utf8')).toContain(enabled);

  // The hook can invalidate the verified Project view without touching User.
  await fs.writeFile(path.join(root, 'pre-apply.mjs'), `import fs from 'node:fs';
const config = ${JSON.stringify(path.join(cwd, '.codex', 'config.toml'))};
fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(${JSON.stringify(enabled)}, ${JSON.stringify(enabled.replace('true', 'false'))}));
`);
  await publish('3.0.0');
  const interrupted = await run('sync', 'local/root', '--context', 'project', '--yes');
  expect(interrupted.exitCode).toBe(4);
  expect(interrupted.parseJsonStdout()).toMatchObject({ data: { nodeResults: expect.arrayContaining([
    expect.objectContaining({ pluginId: 'local/root', blockerCodes: expect.arrayContaining(['dependencyInstallFailed']) }),
  ]) } });
  const status = await run('status', 'local/root', '--context', 'project');
  expect(status.parseJsonStdout()).toMatchObject({ data: { inventory: [{ pluginId: 'local/root', targetResults: [
    expect.objectContaining({ own: expect.objectContaining({ deployments: expect.arrayContaining([
      expect.objectContaining({ package: 'present', installedVersion: '2.0.0' }),
    ]) }) }),
  ] }] } });
}, 60_000);

it('repairs an inherited Claude provider without a local registration and gates writes on an explicit project activation', async () => {
  const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
  let rejectLocalActivation = false;
  const mutations: string[][] = [];
  const { cwd, run, publish } = await prepareSharedProject('claude', (invocation) => {
    const args = invocation.args.slice(invocation.args.indexOf('plugin'));
    if (['install', 'update', 'enable'].includes(args[1]!)) {
      mutations.push([...args]);
      if (rejectLocalActivation && args[2]?.startsWith('provider@') && args.includes('local')) {
        return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Local provider activation failed.' });
      }
    }
    return claude.nativeCliRunner(invocation);
  });
  const provider = Object.keys((await fs.readJson(claude.installedPath)).plugins).find((id) => id.startsWith('provider@'))!;
  const userPath = path.join(claude.claudeHome, 'settings.json');
  const projectPath = path.join(cwd, '.claude', 'settings.local.json');
  const setEnabled = async (file: string, enabled: boolean) => {
    const settings = await fs.readJson(file);
    await fs.writeJson(file, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [provider]: enabled } });
  };
  await setEnabled(userPath, false);
  const applied = await run('config', 'set', 'local/root', 'mode', '--context', 'project', '--value-json', '"updated"', '--apply', '--yes');
  const data = applied.parseJsonStdout<{ data: { apply: { nodeResults: Array<{
    pluginId: string; scope: string; postAssessment: { deployments: Array<{ observationStatus: string }> };
  }> } } }>().data;
  const providers = data.apply.nodeResults.filter((node) => node.pluginId === 'local/provider');
  expect(applied.exitCode, applied.stdout).toBe(0);
  expect(providers.map((node) => node.scope)).toEqual(['user']);
  expect(providers[0]!.postAssessment.deployments.map((unit) => unit.observationStatus)).toEqual(['observed']);
  expect((await fs.readJson(userPath)).enabledPlugins[provider]).toBe(true);
  await publish('2.0.0');
  const synced = await run('sync', 'local/root', '--context', 'project', '--yes');
  expect(synced.exitCode, synced.stdout).toBe(0);
  expect((await fs.readJson(projectPath)).enabledPlugins[provider]).toBeUndefined();
  expect((await fs.readJson(claude.installedPath)).plugins[provider].map((row: { scope: string }) => row.scope)).toEqual(['user']);

  await setEnabled(projectPath, true);
  await publish('2.1.0');
  const enabled = await run('sync', 'local/root', '--context', 'project', '--yes');
  expect(enabled.exitCode, enabled.stdout).toBe(0);
  expect((await fs.readJson(claude.installedPath)).plugins[provider].map((row: { scope: string }) => row.scope)).toEqual(['user']);

  await setEnabled(projectPath, false);
  await publish('3.0.0');
  rejectLocalActivation = true;
  mutations.length = 0;
  const failed = await run('sync', 'local/root', '--context', 'project', '--yes');
  expect(failed.exitCode).toBe(4);
  expect(failed.parseJsonStdout()).toMatchObject({ data: { nodeResults: expect.arrayContaining([
    expect.objectContaining({ providerKey: 'claude:project:local/root', execution: 'not-run' }),
  ]) } });
  expect(mutations.some((args) => args[2]?.startsWith('provider@') && args.includes('local'))).toBe(true);
  expect(mutations.some((args) => args[2]?.startsWith('root@'))).toBe(false);
}, 60_000);
