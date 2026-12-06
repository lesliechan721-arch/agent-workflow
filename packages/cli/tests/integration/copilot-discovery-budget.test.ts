import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';

import { setTargets } from '../../src/intent/deployment-preferences.js';
import { observeIntent } from '../../src/intent/intent-store.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { resolvePluginConfigStorePath } from '../../src/utils/plugin-config.js';
import { renderNpmCmdShim } from '../../src/utils/windows-npm-shim.js';
import { NativeCliError, type NativeCliInvocation } from '../../src/utils/native-cli.js';
import { createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

// Test Value Gate: repeated native inventory startup can exhaust the public
// install deadline. Measure external requests through real discovery and CLI,
// while preserving the completed package, descriptor and project activation.
describe('public Copilot discovery budget', () => {
  it.each([
    ['healthy', null], ['marketplace timeout', 'nativeMarketplaceUnconfirmed'],
    ['marketplace exit', 'nativeMarketplaceUnconfirmed'], ['invalid marketplace JSON', 'nativeMarketplaceUnconfirmed'],
    ['invalid marketplace row', 'nativeMarketplaceUnconfirmed'],
    ['timeout with unconfirmed cleanup', 'nativeCliTimedOut'], ['unknown source format', null],
    ['configuration read failure', 'nativeConfigurationUnreadable'],
  ] as const)('installs a project with bounded requests when the final read reports %s', async (scenario, failure) => {
    const { env: isolatedEnv, layout } = getCurrentSourceTestIsolation();
    const cwd = path.join(layout.fixtureCwd, 'copilot-project');
    const source = path.join(layout.fixtureCwd, 'copilot-source');
    const bin = path.join(layout.fixtureCwd, 'copilot-bin');
    const env = { ...isolatedEnv, PATH: bin };
    await fs.ensureDir(cwd);
    await git(cwd, ['init', '--quiet']);
    const content = '---\nname: demo\ndescription: Copilot budget fixture\n---\nUse demo.\n';
    await fs.outputFile(path.join(source, 'plugins/demo/skills/demo/SKILL.md'), content);
    await fs.outputFile(path.join(source, 'plugins/demo/skills/demo/README.md'), 'Use demo.\n');
    await createDependencyCatalogSnapshotFixture(source, [{ name: 'demo', configureManifest(manifest) {
      manifest.platforms = ['copilot']; manifest.skills = './skills'; delete manifest.extensions;
    } }]);
    const configured = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: configured.digest, env });
    await setTargets({ cwd, env, scope: 'user' }, ['copilot']);
    const packageRoot = path.join(bin, 'node_modules/@github/copilot');
    const entry = path.join(packageRoot, 'npm-loader.js');
    await fs.outputFile(entry, '#!/usr/bin/env node\n', { mode: 0o755 });
    await fs.outputJson(path.join(packageRoot, 'package.json'), {
      name: '@github/copilot', version: '1.0.95', bin: { copilot: 'npm-loader.js' },
    });
    if (process.platform === 'win32') await fs.outputFile(path.join(bin, 'copilot.cmd'),
      renderNpmCmdShim('node_modules\\@github\\copilot\\npm-loader.js'));
    else await fs.symlink(entry, path.join(bin, 'copilot'));
    const actualEntry = await fs.realpath(entry);
    const calls: string[][] = [];
    let marketplaceRoot: string | undefined;
    let marketplaceName: string | undefined;
    let installed = false;
    let finalRead = false;
    const runner = async (invocation: NativeCliInvocation) => {
      const args = invocation.args[0] === actualEntry ? invocation.args.slice(1) : invocation.args;
      calls.push(args);
      let stdout = '';
      if (args.join(' ') === '--version') stdout = 'GitHub Copilot CLI 1.0.95';
      else if (args.join(' ') === 'plugin marketplace list --json') {
        if (finalRead && (scenario === 'marketplace timeout' || scenario === 'timeout with unconfirmed cleanup')) {
          throw new NativeCliError({ invocation, exitCode: 124, reason: 'timeout', stdout: '', stderr: 'controlled timeout',
            ...(scenario === 'timeout with unconfirmed cleanup' ? { cleanupError: new Error('controlled cleanup failure') } : {}) });
        }
        if (finalRead && scenario === 'marketplace exit') return { exitCode: 1, stdout: '', stderr: 'controlled failure' };
        if (finalRead && scenario === 'invalid marketplace JSON') return { exitCode: 0, stdout: '{', stderr: '' };
        if (finalRead && scenario === 'invalid marketplace row') return { exitCode: 0, stdout: '[null]', stderr: '' };
        stdout = JSON.stringify(marketplaceRoot ? [{ name: marketplaceName,
          source: finalRead && scenario === 'unknown source format' ? {} : marketplaceRoot }] : []);
      } else if (args.join(' ') === 'plugin list --json') {
        const settingsPath = path.join(invocation.cwd, '.github/copilot/settings.local.json');
        const settings = await fs.pathExists(settingsPath) ? await fs.readJson(settingsPath) : {};
        stdout = JSON.stringify(installed ? [{ name: 'demo', marketplace: marketplaceName, source: marketplaceRoot,
          enabled: settings.enabledPlugins?.[`demo@${marketplaceName}`] === true }] : []);
      } else if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
        marketplaceRoot = args[3]!;
        marketplaceName = (await fs.readJson(path.join(marketplaceRoot, '.github/plugin/marketplace.json'))).name;
      } else if (args.slice(0, 2).join(' ') === 'plugin install') {
        expect(args[2]).toBe(`demo@${marketplaceName}`);
        installed = true;
      } else throw new Error(`Unexpected controlled native request: ${args.join(' ')}`);
      return { exitCode: 0, stdout, stderr: '' };
    };
    const settingsPath = path.join(cwd, '.github/copilot/settings.local.json');
    const readFile = fs.readFile.bind(fs);
    let restoreRead: (() => void) | undefined;
    const result = await runCliEntry(['plugin', 'install', 'team/demo', '--scope', 'project', '--target', 'copilot', '--yes', '--json'],
      { cwd, env, nativeCliRunner: runner, debugLogger: { log(event) {
        if (event.data?.name !== 'recovery.status' || event.data.phase !== 'start') return;
        finalRead = true;
        if (scenario === 'configuration read failure') {
          const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
            if (String(args[0]) === settingsPath) throw Object.assign(new Error('controlled read failure'), { code: 'EIO' });
            return readFile(...args);
          });
          restoreRead = () => spy.mockRestore();
        }
      } } }).finally(() => restoreRead?.());
    expect(finalRead).toBe(true);
    expect(result.exitCode, result.stdout + result.stderr).toBe(failure ? 4 : 0);
    expect(result.parseJsonStdout()).toMatchObject({ status: failure ? 'partial' : 'success', data: {
      changes: { requirements: 'changed', outputs: 'changed' }, remainingTargets: [],
      allSatisfied: scenario === 'healthy' ? true : null,
      nodeResults: [expect.objectContaining({ pluginId: 'team/demo', target: 'copilot', scope: 'project',
        execution: 'applied', postAssessment: expect.objectContaining({
          alignment: expect.objectContaining({ outputHealth: 'intact' }),
        }) })] },
      ...(failure ? { diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'statusUnavailable',
        ...(scenario === 'timeout with unconfirmed cleanup'
          ? { message: expect.stringContaining('process cleanup could not be confirmed') }
          : { subject: { pluginId: 'team/demo', target: 'copilot', scope: 'project' } }),
        detail: { reasonCode: failure } })]),
        nextActions: [expect.objectContaining({ argv: ['aw', 'plugin', 'status', '--context', 'project', '--json'], requiresConfirmation: false })] }
        : { nextActions: [] }) });
    expect(installed).toBe(true);
    expect(await fs.readFile(path.join(marketplaceRoot!, 'plugins/demo/skills/demo/SKILL.md'), 'utf8')).toBe(content);
    const settings = await fs.readJson(settingsPath);
    expect(settings.enabledPlugins[`demo@${marketplaceName}`]).toBe(true);
    expect(calls.length).toBeLessThanOrEqual(85);
  });

  // Test Value Gate: public Copilot remove --yes must bound subprocess startups
  // across project and user scopes while still rejecting pre-intent host failure,
  // post-intent host drift, and external user settings.json activation drift.
  it.each([
    { scope: 'project' as const, maxCalls: 20, driftMode: 'none' as const },
    { scope: 'user' as const, maxCalls: 16, driftMode: 'none' as const },
    { scope: 'project' as const, maxCalls: 20, driftMode: 'post-intent' as const },
    { scope: 'user' as const, maxCalls: 16, driftMode: 'pre-intent-unreadable' as const },
    { scope: 'project' as const, maxCalls: 20, driftMode: 'user-settings-drift' as const },
  ])('bounds public Copilot remove --yes requests ($scope, drift: $driftMode)', async ({ scope, maxCalls, driftMode }) => {
    const { env: isolatedEnv, layout } = getCurrentSourceTestIsolation();
    const cwd = path.join(layout.fixtureCwd, `copilot-remove-${scope}-${driftMode}`);
    const source = path.join(layout.fixtureCwd, `copilot-remove-src-${scope}-${driftMode}`);
    const bin = path.join(layout.fixtureCwd, `copilot-remove-bin-${scope}-${driftMode}`);
    const env = { ...isolatedEnv, PATH: bin };
    await fs.ensureDir(cwd);
    await git(cwd, ['init', '--quiet']);
    const content = '---\nname: demo\ndescription: Copilot remove budget fixture\n---\nUse demo.\n';
    await fs.outputFile(path.join(source, 'plugins/demo/skills/demo/SKILL.md'), content);
    await fs.outputFile(path.join(source, 'plugins/demo/skills/demo/README.md'), 'Use demo.\n');
    await createDependencyCatalogSnapshotFixture(source, [{ name: 'demo', configureManifest(manifest) {
      if (driftMode === 'pre-intent-unreadable') {
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'default' } } };
      }
      manifest.platforms = ['copilot']; manifest.skills = './skills'; delete manifest.extensions;
    } }]);
    const configured = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: configured.digest, env });
    await setTargets({ cwd, env, scope: 'user' }, ['copilot']);
    const packageRoot = path.join(bin, 'node_modules/@github/copilot');
    const entry = path.join(packageRoot, 'npm-loader.js');
    await fs.outputFile(entry, '#!/usr/bin/env node\n', { mode: 0o755 });
    await fs.outputJson(path.join(packageRoot, 'package.json'), {
      name: '@github/copilot', version: '1.0.95', bin: { copilot: 'npm-loader.js' },
    });
    if (process.platform === 'win32') await fs.outputFile(path.join(bin, 'copilot.cmd'),
      renderNpmCmdShim('node_modules\\@github\\copilot\\npm-loader.js'));
    else await fs.symlink(entry, path.join(bin, 'copilot'));
    const actualEntry = await fs.realpath(entry);
    const copilotHome = resolvePlatformConfigRoot('copilot', { cwd, env });
    const userSettingsPath = path.join(copilotHome, 'settings.json');
    const calls: string[][] = [];
    let marketplaceRoot: string | undefined;
    let marketplaceName: string | undefined;
    let installed = false;
    let recording = false;
    let drifted = false;
    let unreadableInventory = false;
    const runner = async (invocation: NativeCliInvocation) => {
      const args = invocation.args[0] === actualEntry ? invocation.args.slice(1) : invocation.args;
      if (recording) calls.push(args);
      let stdout = '';
      if (args.join(' ') === '--version') stdout = 'GitHub Copilot CLI 1.0.95';
      else if (args.join(' ') === 'plugin marketplace list --json') {
        stdout = JSON.stringify(marketplaceRoot ? [{ name: marketplaceName, source: marketplaceRoot }] : []);
      } else if (args.join(' ') === 'plugin list --json') {
        if (unreadableInventory) return { exitCode: 0, stdout: '[temporarily invalid inventory]', stderr: '' };
        const projectSettingsPath = path.join(invocation.cwd, '.github/copilot/settings.local.json');
        const userSettings = await fs.pathExists(userSettingsPath) ? await fs.readJson(userSettingsPath) : {};
        const projectSettings = await fs.pathExists(projectSettingsPath) ? await fs.readJson(projectSettingsPath) : {};
        const key = `demo@${marketplaceName}`;
        const enabled = projectSettings.enabledPlugins && key in projectSettings.enabledPlugins
          ? projectSettings.enabledPlugins[key] === true
          : userSettings.enabledPlugins && key in userSettings.enabledPlugins
            ? userSettings.enabledPlugins[key] === true
            : true;
        stdout = JSON.stringify(installed ? [{ name: 'demo', marketplace: marketplaceName, source: marketplaceRoot,
          enabled: drifted ? false : enabled }] : []);
      } else if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
        marketplaceRoot = args[3]!;
        marketplaceName = (await fs.readJson(path.join(marketplaceRoot, '.github/plugin/marketplace.json'))).name;
      } else if (args.slice(0, 2).join(' ') === 'plugin install') {
        installed = true;
      } else if (args.slice(0, 2).join(' ') === 'plugin uninstall') {
        installed = false;
      } else throw new Error(`Unexpected controlled native request: ${args.join(' ')}`);
      return { exitCode: 0, stdout, stderr: '' };
    };

    const installResult = await runCliEntry(
      ['plugin', 'install', 'team/demo', '--scope', scope, '--target', 'copilot', '--yes', '--json'],
      { cwd, env, nativeCliRunner: runner },
    );
    expect(installResult.exitCode, installResult.stdout + installResult.stderr).toBe(0);
    const projectSettingsPath = path.join(cwd, '.github/copilot/settings.local.json');
    const configPath = resolvePluginConfigStorePath({ env, cwd, scope: 'user', sourceId: 'team', pluginName: 'demo' });
    if (driftMode === 'pre-intent-unreadable') {
      const savedConfig = await runCliEntry(
        ['plugin', 'config', 'set', 'team/demo', 'mode', '--value-json', '"custom"', '--json'],
        { cwd, env, nativeCliRunner: runner },
      );
      expect(savedConfig.exitCode, savedConfig.stdout + savedConfig.stderr).toBe(0);
    }

    recording = true;
    const removeArgs = ['plugin', 'remove', 'team/demo', '--scope', scope, '--yes', '--json'];
    if (driftMode === 'pre-intent-unreadable') removeArgs.splice(5, 0, '--delete-config');
    const removeResult = await runCliEntry(removeArgs, {
      cwd,
      env,
      nativeCliRunner: runner,
      debugLogger: {
        log(event) {
          if (event.type !== 'performance:stage') return;
          if (driftMode === 'post-intent' && event.data?.name === 'recovery.child.execute' && event.data.phase === 'start') {
            drifted = true;
          } else if (driftMode === 'pre-intent-unreadable' && event.data?.name === 'recovery.locked.demand' && event.data.phase === 'start') {
            unreadableInventory = true;
          } else if (driftMode === 'user-settings-drift' && event.data?.name === 'recovery.child.execute' && event.data.phase === 'start') {
            const current = fs.existsSync(userSettingsPath) ? fs.readJsonSync(userSettingsPath) : {};
            fs.writeJsonSync(userSettingsPath, {
              ...current,
              enabledPlugins: { ...(current.enabledPlugins ?? {}), [`demo@${marketplaceName}`]: true },
            });
          }
        },
      },
    });
    expect(calls.length).toBeLessThanOrEqual(maxCalls);
    if (driftMode === 'pre-intent-unreadable') {
      expect(removeResult.exitCode).toBe(3);
      expect(removeResult.parseJsonStdout()).toMatchObject({
        status: 'blocked',
        data: {
          changes: { requirements: 'none', config: 'none', outputs: 'none' },
          nodeResults: [expect.objectContaining({
            pluginId: 'team/demo', target: 'copilot', scope: 'user', execution: 'not-run',
            blockerCodes: expect.arrayContaining(['operationReviewStale']),
          })],
        },
      });
      const intent = await observeIntent({ cwd, env, scope: 'user' });
      expect(intent.state === 'valid' && intent.value.roots.map((root) => root.pluginId)).toEqual(['team/demo']);
      expect(await fs.pathExists(configPath)).toBe(true);
      expect((await fs.readJson(configPath)).common).toEqual({ mode: 'custom' });
    } else if (driftMode === 'post-intent' || driftMode === 'user-settings-drift') {
      expect(removeResult.exitCode).not.toBe(0);
      expect(removeResult.parseJsonStdout()).toMatchObject({
        status: 'partial',
        data: {
          nodeResults: [expect.objectContaining({
            pluginId: 'team/demo', target: 'copilot', scope: 'project',
            blockerCodes: expect.arrayContaining(['operationPlanStale']),
          })],
        },
      });
      const settings = await fs.readJson(projectSettingsPath);
      expect(settings.enabledPlugins[`demo@${marketplaceName}`]).toBe(true);
      if (driftMode === 'user-settings-drift') {
        const userSettings = await fs.readJson(userSettingsPath);
        expect(userSettings.enabledPlugins[`demo@${marketplaceName}`]).toBe(true);
      }
    } else {
      expect(removeResult.exitCode, removeResult.stdout + removeResult.stderr).toBe(0);
      expect(removeResult.parseJsonStdout()).toMatchObject({
        status: 'success',
        data: {
          changes: { requirements: 'changed' },
          remainingTargets: [],
          nodeResults: [expect.objectContaining({
            pluginId: 'team/demo', target: 'copilot', scope, execution: 'applied', blockerCodes: [],
          })],
        },
      });
      if (scope === 'project') {
        const settings = await fs.readJson(projectSettingsPath);
        expect(settings.enabledPlugins[`demo@${marketplaceName}`]).toBe(false);
      }
    }
  });
});
