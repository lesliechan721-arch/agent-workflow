import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';

import { runPublicPluginStatus } from '../../src/commands/public-plugin-query.js';
import { setExclusions, setTargets } from '../../src/intent/deployment-preferences.js';
import type { RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { applyCodexConfigTransactionFile } from '../../src/utils/codex-config.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function codexStatusFixture(plugins: Parameters<typeof createNativeDependencyCatalog>[1], targets: Array<'codex' | 'generic'> = ['codex']) {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  await fs.ensureDir(path.join(cwd, '.git'));
  const source = path.join(cwd, 'catalog');
  await Promise.all(plugins.map(({ name }) => fs.outputFile(path.join(source, 'plugins', name, 'skills', `${name}-skill`, 'README.md'), `Use ${name}.\n`)));
  await createNativeDependencyCatalog(source, plugins.map((plugin) => ({ ...plugin, configureManifest(manifest) {
    manifest.platforms = targets;
    plugin.configureManifest?.(manifest);
  } })));
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env, impactConfirmed: true });
  const { nativeCliRunner } = await createCodexNativeTestRuntime(isolation);
  const user = { cwd, env, scope: 'user' as const };
  await setTargets(user, targets);
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
  async function install(name: string, scope: 'user' | 'project') {
    const result = await cli('install', `team/${name}`, '--scope', scope, '--context', scope, '--yes');
    expect(result.exitCode, result.stdout).toBe(0);
    return result;
  }
  return { cwd, env, user, cli, install, nativeCliRunner };
}

// Test Value Gate: a shared physical package and its Project consumer have different recovery destinations.
it('attributes inherited Claude package drift and loss to User and local activation to Project', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  await fs.ensureDir(path.join(cwd, '.git'));
  const source = path.join(cwd, 'catalog');
  const publish = async (providerVersion: string) => {
    await createNativeDependencyCatalog(source, [
      { name: 'app', dependencies: ['leaf'], configureManifest(manifest) { manifest.platforms = ['claude']; } },
      { name: 'leaf', configureManifest(manifest) { manifest.platforms = ['claude']; manifest.version = providerVersion; } },
    ]);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env, impactConfirmed: true });
  };
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: source }] },
    expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest, env });
  await publish('1.0.0');
  await setTargets({ cwd, env, scope: 'user' }, ['claude']);
  const claude = await createClaudeNativeTestRuntime(isolation);
  let projectTrusted = true;
  let supportedHost = true;
  const nativeCliRunner = (invocation: NativeCliInvocation) => {
    if (!supportedHost && invocation.args.includes('--version')) {
      return Promise.resolve({ exitCode: 0, stdout: '0.0.1 (Claude Code)', stderr: '' });
    }
    if (!projectTrusted && invocation.cwd === claude.projectRoot && invocation.args.slice(-3).join(' ') === 'plugin list --json') {
      return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'The project is not trusted.' });
    }
    return claude.nativeCliRunner(invocation);
  };
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
  for (const [plugin, scope] of [['leaf', 'user'], ['app', 'project']] as const) {
    const installed = await cli('install', `team/${plugin}`, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }
  const providerId = [...claude.packageRoots.keys()].find((key) => key.startsWith('leaf@'))!;
  const projectSettings = path.join(cwd, '.claude', 'settings.local.json');
  const settings = await fs.readJson(projectSettings);
  const query = () => cli('status', 'team/app', '--context', 'project');
  const diagnosticScopes = (report: Awaited<ReturnType<typeof query>>, issueCode: string) => report
    .parseJsonStdout<{ diagnostics: Array<{ code: string; subject?: { pluginId: string; scope: string } }> }>()
    .diagnostics.filter(({ code, subject }) => code === issueCode && subject?.pluginId === 'team/leaf')
    .map(({ subject }) => subject!.scope);

  await fs.writeJson(projectSettings, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [providerId]: false } });
  const disabled = await query();
  expect(diagnosticScopes(disabled, 'nativeActivationDisabled')).toEqual(['project']);
  expect(disabled.parseJsonStdout()).toMatchObject({ data: { inventory: [{ targetResults: [{
    dependencies: [{ pluginId: 'team/leaf', providerScope: 'user', assessment: {
      alignment: { activationHealth: 'disabled', outputHealth: 'intact' },
      deployments: [{ package: 'present', renderScope: 'user', platformObservation: { after: {
        configuration: { scope: 'project', activation: 'disabled' },
      } } }],
    } }],
  }] }] } });
  await fs.writeJson(projectSettings, settings);

  projectTrusted = false;
  const untrusted = await query();
  const projectObservationFailure = expect.objectContaining({ code: 'nativeObservationFailed',
    subject: { pluginId: 'team/leaf', target: 'claude', scope: 'project' } });
  expect(diagnosticScopes(untrusted, 'nativeObservationFailed')).toContain('project');
  expect(untrusted.parseJsonStdout()).toMatchObject({ data: { inventory: [{ targetResults: [{
    dependencies: [{ assessment: { physicalScope: 'user',
      alignment: { activationHealth: 'unverifiable', outputHealth: 'intact',
        issues: expect.arrayContaining([projectObservationFailure]) },
      deployments: [{ observationDiagnostics: expect.arrayContaining([projectObservationFailure]) }],
    } }],
  }] }] } });
  projectTrusted = true;

  const registrations = await fs.readJson(claude.installedPath);
  const [provider] = registrations.plugins[providerId];
  await fs.writeJson(claude.installedPath, { ...registrations, plugins: { ...registrations.plugins, [providerId]: [
    { ...provider, installPath: path.join(cwd, 'different-user-package') },
  ] } });
  const foreign = await query();
  await fs.writeJson(claude.installedPath, registrations);

  await publish('2.0.0');
  const outdated = await query();
  await fs.remove(claude.packageRoots.get(providerId)!);
  const missing = await query();

  supportedHost = false;
  const excluded = await query();
  const { data } = excluded.parseJsonStdout<{ data: { inventory: Array<{ targetResults: RootTargetStatus[] }> } }>();
  const [dependency] = data.inventory[0]!.targetResults[0]!.dependencies;
  expect(dependency?.kind).toBe('bound');
  const exclusions = dependency?.kind === 'bound' ? dependency.assessment.exclusions ?? [] : [];
  expect(exclusions.length).toBeGreaterThan(0);
  expect({
    inputDrift: diagnosticScopes(outdated, 'platformInputDrift'),
    missingPackage: diagnosticScopes(missing, 'platformPackageMissing'),
    ownershipConflict: diagnosticScopes(foreign, 'deploymentOwnershipConflict'),
    excludedScopes: [...new Set(exclusions.map(({ scope }) => scope))],
    recoveryActions: [...new Set(exclusions.flatMap((exclusion) => exclusion.recoveryActions))],
  }).toEqual({
    inputDrift: ['user'], missingPackage: ['user'], ownershipConflict: ['user'], excludedScopes: ['user'],
    recoveryActions: ['aw target list', 'aw plugin sync team/leaf --context user --target claude'],
  });
});

it.each([false, true])('rechecks a supplement-only Codex dependency after the project hook (role changed: %s)', async (changed) => {
  const { env, layout: { fixtureCwd } } = getCurrentSourceTestIsolation();
  const rolePath = path.join(env.CODEX_HOME!, 'agents', 'aw-team-support-helper.toml');
  const script = changed
    ? `import { appendFile } from 'node:fs/promises'; await appendFile(${JSON.stringify(rolePath)}, '\\n# changed\\n');`
    : 'process.exitCode = 0;';
  await fs.outputFile(path.join(fixtureCwd, 'catalog', 'plugins', 'root', 'pre-apply.mjs'), script);
  const { cli, install } = await codexStatusFixture([
    { name: 'root', dependencies: ['support'], configureManifest(manifest) {
      manifest.scripts = { preApply: { path: './pre-apply.mjs' } };
    } },
    { name: 'support', configureManifest(manifest) {
      delete manifest.skills;
      manifest.extensions = { agents: [{ name: 'helper', description: 'Help the root.', prompt: 'Review the work.' }] };
    } },
  ]);
  await install('support', 'user');
  const result = await cli('install', 'team/root', '--scope', 'project', '--context', 'project', '--yes');
  expect(result.exitCode, result.stdout).toBe(changed ? 4 : 0);
  expect(result.parseJsonStdout()).toMatchObject({ data: { nodeResults: expect.arrayContaining([
    expect.objectContaining(changed
      ? { pluginId: 'team/root', execution: 'not-run', blockerCodes: expect.arrayContaining(['dependencyInstallFailed']) }
      : { pluginId: 'team/root', execution: 'applied' }),
  ]) } });
});

it('accepts a verified empty User delivery after a project hook', async () => {
  const { layout: { fixtureCwd } } = getCurrentSourceTestIsolation();
  const plugins = path.join(fixtureCwd, 'catalog', 'plugins');
  await fs.outputFile(path.join(plugins, 'root', 'hook.mjs'), 'process.exitCode = 0;');
  await fs.outputFile(path.join(plugins, 'support', 'render.mjs'),
    'console.log(JSON.stringify({version: 3, components: [], omitted: [], unmet: []}));');
  const { install } = await codexStatusFixture([
    { name: 'support', configureManifest(manifest) {
      delete manifest.skills;
      manifest.artifacts = { configKeys: [] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
    } },
    { name: 'root', dependencies: ['support'], configureManifest(manifest) {
      manifest.scripts = { preApply: { path: './hook.mjs' } };
    } },
  ]);
  await install('support', 'user');
  const result = await install('root', 'project');
  expect(result.parseJsonStdout()).toMatchObject({ data: {
    rootResults: [{ summary: 'ready', dependencies: [{ assessment: { alignment: { intentionallyEmpty: true } } }] }],
  } });
});

// Test Value Gate: a Project consumer of a User provider reads the User Agent bytes and reports damage at their actual scope.
it('reports a Codex inherited provider with its actual User agent supplement', async () => {
  const { cwd, env, cli, install } = await codexStatusFixture([
    { name: 'root', dependencies: ['support'] },
    { name: 'support', configureManifest(manifest) {
      manifest.extensions = { agents: [{ name: 'helper', description: 'Help the root.', prompt: 'Review the work.' }] };
    } },
  ]);
  await install('support', 'user');
  const installed = await install('root', 'project');
  const synced = await cli('sync', 'team/root', '--context', 'project', '--yes');
  expect(synced.exitCode, synced.stdout).toBe(0);
  for (const result of [installed, synced]) {
    expect(result.parseJsonStdout()).toMatchObject({ data: { allSatisfied: true, inSync: true } });
  }

  const fileName = 'aw-team-support-helper.toml';
  const userAgent = path.join(env.CODEX_HOME!, 'agents', fileName);
  expect(await fs.pathExists(userAgent)).toBe(true);
  expect(await fs.pathExists(path.join(cwd, '.codex', 'agents', fileName))).toBe(false);
  const status = () => cli('status', 'team/root', '--context', 'project');
  const healthy = await status();
  expect(healthy.exitCode).toBe(0);
  expect(healthy.parseJsonStdout()).toMatchObject({ status: 'success', data: { inventory: [{ targetResults: [{
    summary: 'ready', dependencies: [{ pluginId: 'team/support', providerScope: 'user', assessment: {
      alignment: { outputHealth: 'intact', activationHealth: 'active' },
      deployments: [{ package: 'present', scopeActivation: 'unknown',
        supplements: [{ scope: 'user', kind: 'agent', presence: 'present', ownership: 'aw', integrity: 'intact' }],
        installedComponents: expect.arrayContaining([expect.objectContaining({ id: 'agent:helper' })]) }],
    } }],
  }] }] } });

  const projectConfig = path.join(cwd, '.codex', 'config.toml');
  await applyCodexConfigTransactionFile(projectConfig, { upsertPluginActivations: { 'support@aw-team': false } });
  const disabled = await status();
  expect(disabled.parseJsonStdout()).toMatchObject({ data: { inventory: [{ targetResults: [{
    summary: 'action-required', dependencies: [{ assessment: {
      alignment: { outputHealth: 'intact', activationHealth: 'disabled' },
      deployments: [{ scopeActivation: 'disabled', supplements: [{ scope: 'user', integrity: 'intact' }] }],
    } }],
  }] }] } });
  await applyCodexConfigTransactionFile(projectConfig, { removePluginActivations: ['support@aw-team'] });

  await fs.writeFile(userAgent, 'description = "Hand-installed role"\n');
  const conflicted = await status();
  expect(conflicted.exitCode).toBe(3);
  expect(conflicted.parseJsonStdout()).toMatchObject({ status: 'blocked',
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'supplementOwnershipConflict',
      subject: expect.objectContaining({ pluginId: 'team/support', scope: 'user' }) })]),
    data: { inventory: [{ targetResults: [{ summary: 'blocked', dependencies: [{ assessment: {
      alignment: { outputHealth: 'conflict' },
      deployments: [{ supplements: [{ scope: 'user', ownership: 'foreign' }] }],
    } }] }] }] },
  });
});

// Test Value Gate: a blocked dependency in a separate tree must appear in the broad read and stay outside an exact healthy selection.
it('limits dependency blockers and recovery suggestions to the requested closure', async () => {
  const { user, cli, install, nativeCliRunner } = await codexStatusFixture([
    { name: 'solo' }, { name: 'root', dependencies: ['middle'] },
    { name: 'middle', dependencies: ['support'] }, { name: 'support' },
  ], ['codex', 'generic']);
  await install('solo', 'user');
  await install('root', 'user');
  await setExclusions(user, [{ plugin: 'team/support', target: 'codex' }], async () => {});

  const exact = await cli('status', 'team/solo', '--context', 'user');
  expect(exact.exitCode, exact.stdout).toBe(0);
  expect(exact.parseJsonStdout()).toMatchObject({ status: 'success', diagnostics: [], nextActions: [],
    data: { allSatisfied: false, inSync: false, coverage: { requestComplete: true },
      inventory: [{ pluginId: 'team/solo', targetResults: [
        { target: 'codex', summary: 'ready', blockerCodes: [] },
        { target: 'generic', summary: 'ready', blockerCodes: [] },
      ] }] },
  });

  const exactTarget = await runPublicPluginStatus(['team/root'], { ...user, context: 'user', targets: ['generic'] }, { nativeCliRunner });
  expect(exactTarget).toMatchObject({ status: 'success', diagnostics: [], nextActions: [],
    data: { allSatisfied: false, inSync: false, coverage: { requestComplete: true },
      inventory: [{ pluginId: 'team/root', targetResults: [{ target: 'generic', summary: 'ready' }] }] },
  });

  const blocked = await cli('status', 'team/root', '--context', 'user');
  expect(blocked.exitCode, blocked.stdout).toBe(4);
  const broad = await cli('status', '--context', 'user');
  expect(broad.exitCode, broad.stdout).toBe(4);
  for (const report of [blocked, broad]) {
    expect(report.parseJsonStdout()).toMatchObject({
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'dependencyExcluded' })]),
      nextActions: expect.arrayContaining([expect.objectContaining({ argv: ['aw', 'target', 'include', 'team/support', '--target', 'codex'] })]),
    });
  }
});
