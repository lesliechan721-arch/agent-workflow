import path from 'node:path';
import fs from 'fs-extra';
import { parse as parseJsonc } from 'jsonc-parser';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { describe, expect, it } from 'vitest';

import { setTargets } from '../../src/intent/deployment-preferences.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCodexConfigFile, upsertCodexMarketplaceFile, upsertCodexPluginEnabledFile } from '../../src/utils/codex-config.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import type { CommandResult } from '../../src/output/public-result.js';
import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { useEmptyGitRepositoryFixture } from '../helpers/git-repository-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const createEmptyGitRepository = useEmptyGitRepositoryFixture();

async function setupCatalog(platform: 'codex' | 'copilot' | 'grok', names: readonly string[], options: {
  permissions?: boolean;
} = {}) {
  installNativeTestDiscovery({ platforms: [platform], executable: process.execPath });
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await createEmptyGitRepository(cwd);
  const catalog = path.join(cwd, `${platform}-trust-catalog`);
  for (const name of names) {
    const skill = path.join(catalog, 'plugins', name, 'skills', name);
    await fs.outputFile(path.join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: Use ${name}.\n---\nUse ${name}.\n`);
    await fs.outputFile(path.join(skill, 'README.md'), `Use ${name}.\n`);
  }
  await createDependencyCatalogSnapshotFixture(catalog, names.map((name) => ({
    name,
    dependencies: [],
    configureManifest(manifest) {
      manifest.platforms = [platform];
      manifest.skills = './skills';
      delete manifest.extensions;
      if (options.permissions && platform === 'grok') {
        manifest.extensions = { permissions: [{ name: 'report', allow: [`sample-${name}`] }] };
      }
    },
  })));
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] },
    expectedDigest: config.digest, env,
  });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  await setTargets({ cwd, env, scope: 'user' }, [platform]);
  return { cwd, env, host: resolvePlatformConfigRoot(platform, { cwd, env }) };
}

describe('unified host project auto-trust dispatch', () => {
  it('auto-trusts a Codex project across a multi-plugin batch, blocks explicit untrusted, and aborts on B1 refusal before User activation restore', async () => {
    const { cwd, env, host } = await setupCatalog('codex', ['alpha', 'beta']);
    const userConfig = path.join(host, 'config.toml');
    const projectConfig = path.join(cwd, '.codex', 'config.toml');
    const installedIds = new Set<string>();
    let flipUntrustedOnAdd: string | null = null;
    const runner = async ({ args, cwd: callCwd }: NativeCliInvocation) => {
      if (args.includes('--version')) return { exitCode: 0, stdout: 'codex-cli 0.169.0', stderr: '' };
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') {
        const marketplaceRoot = args[3]!;
        const manifest = await fs.readJson(path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json')) as { name: string };
        await upsertCodexMarketplaceFile(userConfig, manifest.name, { source: marketplaceRoot, sourceType: 'local' });
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'add') {
        const id = args[2]!;
        installedIds.add(id);
        await upsertCodexPluginEnabledFile(userConfig, id, { enabled: true });
        if (flipUntrustedOnAdd === id) {
          flipUntrustedOnAdd = null;
          const current = await fs.readFile(userConfig, 'utf8');
          await fs.writeFile(userConfig, current.replace('trust_level = "trusted"', 'trust_level = "untrusted"'));
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'list') {
        const userSnap = (await readCodexConfigFile(userConfig)).snapshot;
        const projSnap = (await readCodexConfigFile(projectConfig)).snapshot;
        const isProject = callCwd === cwd;
        const trusted = userSnap.projects[cwd]?.trustLevel === 'trusted';
        const installed = [...installedIds].map((pluginId) => {
          const userEnabled = userSnap.plugins[pluginId]?.enabled === true;
          const projectEnabled = isProject && trusted ? projSnap.plugins[pluginId]?.enabled : undefined;
          return { pluginId, installed: true, enabled: projectEnabled ?? userEnabled };
        });
        return { exitCode: 0, stdout: JSON.stringify({ installed, available: [] }), stderr: '' };
      }
      throw new Error(`Unexpected Codex invocation: ${args.join(' ')}`);
    };
    const cli = async (...argv: string[]) => (await runCliEntry(['plugin', ...argv, '--json'],
      { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();

    // 1. Preview requires trustHostProject confirmation bound to canonical cwd and ~/.codex/config.toml.
    const preview = await cli('install', 'local/alpha', 'local/beta', '--scope', 'project', '--context', 'project');
    expect(preview.status).toBe('blocked');
    expect(preview.data.confirmation?.effects).toContainEqual(expect.objectContaining({
      code: 'trustHostProject',
      subject: { target: 'codex', scope: 'project' },
      message: expect.stringContaining(`Trust project ${cwd} in Codex (${userConfig})`),
    }));
    expect(await fs.pathExists(userConfig)).toBe(false);

    // 2. Confirmed multi-plugin install grants trust once and installs both plugins cleanly without operationPlanStale.
    const applied = await cli('install', 'local/alpha', 'local/beta', '--scope', 'project', '--context', 'project', '--yes');
    expect(applied.status, JSON.stringify(applied.diagnostics)).toBe('success');
    expect(applied.data.nodeResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'local/alpha', target: 'codex', scope: 'project', execution: 'applied' }),
      expect.objectContaining({ pluginId: 'local/beta', target: 'codex', scope: 'project', execution: 'applied' }),
    ]));
    const userAfter = (await readCodexConfigFile(userConfig)).snapshot;
    expect(userAfter.projects[cwd]?.trustLevel).toBe('trusted');

    // 3. Explicit untrusted blocks cleanly with codexProjectTrustDenied and preserves refusal.
    const refusedRaw = `[projects.${JSON.stringify(cwd)}]\ntrust_level = "untrusted"\n`;
    await fs.writeFile(userConfig, refusedRaw);
    const denied = await cli('sync', 'local/alpha', '--context', 'project', '--yes');
    expect(denied.diagnostics).toContainEqual(expect.objectContaining({ code: 'codexProjectTrustDenied' }));
    expect(await fs.readFile(userConfig, 'utf8')).toBe(refusedRaw);

    // 4. B1 anti-example + A-B04: untrusted flip during `codex plugin add` before User activation restore aborts with codexProjectTrustDenied
    // while honestly reporting mutation: 'confirmed' on the register effect because `plugin add` already mutated User state.
    installedIds.clear();
    await fs.remove(userConfig);
    await fs.remove(projectConfig);
    flipUntrustedOnAdd = 'alpha@aw-local';
    const b1 = await cli('sync', 'local/alpha', '--context', 'project', '--yes');
    expect(b1.diagnostics, JSON.stringify(b1.diagnostics)).toContainEqual(expect.objectContaining({ code: 'codexProjectTrustDenied' }));
    expect((await readCodexConfigFile(userConfig)).snapshot.projects[cwd]?.trustLevel).toBe('untrusted');
    const b1Node = b1.data.nodeResults.find((node) => node.pluginId === 'local/alpha' && node.target === 'codex' && node.scope === 'project');
    const b1RegisterEffectId = b1Node?.deploymentPlans?.[0]?.effects.find((effect) => effect.kind === 'register')?.id;
    const b1RegisterResult = b1Node?.deploymentReceipts?.[0]?.effects.find((effect) => effect.id === b1RegisterEffectId);
    expect(b1RegisterResult, JSON.stringify(b1Node)).toMatchObject({ status: 'failed', mutation: 'confirmed' });

    // 5a. A-B03: External concurrent comment edit WITHOUT pre-seeded marketplace (first plugin registers marketplace + activates,
    // advancing sibling baseline via acceptMarketplaceRegistration) must still fail sibling with operationPlanStale.
    installedIds.clear();
    await fs.remove(projectConfig);
    await fs.remove(userConfig);
    let tamperWithoutPreseededMarketplace = true;
    const freshTamperedRunner = async (invocation: NativeCliInvocation) => {
      if (tamperWithoutPreseededMarketplace && invocation.args[0] === 'plugin' && invocation.args[1] === 'list'
        && installedIds.has('alpha@aw-local') && !installedIds.has('beta@aw-local')) {
        const projSnap = (await readCodexConfigFile(projectConfig)).snapshot;
        if (projSnap.plugins['alpha@aw-local']?.enabled === true) {
          tamperWithoutPreseededMarketplace = false;
          await fs.appendFile(userConfig, '\n# external comment after fresh marketplace registration\n');
        }
      }
      return runner(invocation);
    };
    const freshTampered = (await runCliEntry(['plugin', 'sync', 'local/alpha', 'local/beta', '--context', 'project', '--yes', '--json'],
      { cwd, env, nativeCliRunner: freshTamperedRunner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
    expect(tamperWithoutPreseededMarketplace).toBe(false);
    expect(freshTampered.status).not.toBe('success');
    expect(freshTampered.diagnostics, JSON.stringify(freshTampered.diagnostics)).toContainEqual(expect.objectContaining({
      code: 'operationPlanStale',
      subject: expect.objectContaining({ pluginId: 'local/beta', target: 'codex', scope: 'project' }),
    }));

    // 5b. External concurrent tampering of ~/.codex/config.toml between sibling plugins (with pre-seeded marketplace) must still trigger operationPlanStale.
    installedIds.clear();
    await fs.remove(projectConfig);
    const savedMarketplace = (await readCodexConfigFile(userConfig)).snapshot.marketplaces['aw-local']!;
    await fs.remove(userConfig);
    await upsertCodexMarketplaceFile(userConfig, 'aw-local', { source: savedMarketplace.source, sourceType: 'local' });
    let tamperBeforeBeta = true;
    const tamperedRunner = async (invocation: NativeCliInvocation) => {
      if (tamperBeforeBeta && invocation.args[0] === 'plugin' && invocation.args[1] === 'list'
        && installedIds.has('alpha@aw-local') && !installedIds.has('beta@aw-local')) {
        const projSnap = (await readCodexConfigFile(projectConfig)).snapshot;
        if (projSnap.plugins['alpha@aw-local']?.enabled === true) {
          tamperBeforeBeta = false;
          await fs.appendFile(userConfig, '\n# external concurrent edit\n');
        }
      }
      return runner(invocation);
    };
    const tampered = (await runCliEntry(['plugin', 'sync', 'local/alpha', 'local/beta', '--context', 'project', '--yes', '--json'],
      { cwd, env, nativeCliRunner: tamperedRunner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
    expect(tamperBeforeBeta).toBe(false);
    expect(tampered.status).not.toBe('success');
    expect(tampered.diagnostics, JSON.stringify(tampered.diagnostics)).toContainEqual(expect.objectContaining({
      code: 'operationPlanStale',
      subject: expect.objectContaining({ pluginId: 'local/beta', target: 'codex', scope: 'project' }),
    }));

    // 5c. R2-2 / A-B03: External edits occurring INSIDE native Codex CLI execution windows (comment append or unrelated TOML section
    // during `plugin add` or `plugin marketplace add`) must NOT be blessed into hostConfigWrites to advance sibling baselines.
    for (const inFlightCase of ['add-comment', 'add-section', 'marketplace-comment'] as const) {
      installedIds.clear();
      await fs.remove(projectConfig);
      await fs.remove(userConfig);
      let injected = false;
      const inFlightRunner = async (invocation: NativeCliInvocation) => {
        const result = await runner(invocation);
        if (!injected && inFlightCase !== 'marketplace-comment'
          && invocation.args[0] === 'plugin' && invocation.args[1] === 'add' && invocation.args[2] === 'alpha@aw-local') {
          injected = true;
          await fs.appendFile(userConfig, inFlightCase === 'add-comment'
            ? '\n# external in-flight comment\n'
            : '\n[external_section]\nflag = true\n');
        } else if (!injected && inFlightCase === 'marketplace-comment'
          && invocation.args[0] === 'plugin' && invocation.args[1] === 'marketplace' && invocation.args[2] === 'add') {
          injected = true;
          await fs.appendFile(userConfig, '\n# external marketplace in-flight comment\n');
        }
        return result;
      };
      const inFlight = (await runCliEntry(['plugin', 'sync', 'local/alpha', 'local/beta', '--context', 'project', '--yes', '--json'],
        { cwd, env, nativeCliRunner: inFlightRunner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
      expect(injected, inFlightCase).toBe(true);
      expect(inFlight.status, `${inFlightCase}: ${JSON.stringify(inFlight.diagnostics)}`).not.toBe('success');
      expect(inFlight.diagnostics, `${inFlightCase}: ${JSON.stringify(inFlight.diagnostics)}`).toContainEqual(expect.objectContaining({
        code: 'operationPlanStale',
        subject: expect.objectContaining({ pluginId: 'local/beta', target: 'codex', scope: 'project' }),
      }));
      const alphaNode = inFlight.data.nodeResults.find((node) => node.pluginId === 'local/alpha' && node.target === 'codex' && node.scope === 'project');
      const alphaRegisterEffectId = alphaNode?.deploymentPlans?.[0]?.effects.find((effect) => effect.kind === 'register')?.id;
      const alphaRegisterResult = alphaNode?.deploymentReceipts?.[0]?.effects.find((effect) => effect.id === alphaRegisterEffectId);
      if (inFlightCase === 'marketplace-comment') {
        expect(alphaRegisterResult, `${inFlightCase}: ${JSON.stringify(alphaNode)}`).toMatchObject({ status: 'unknown', mutation: 'possible' });
      } else {
        expect(alphaRegisterResult, `${inFlightCase}: ${JSON.stringify(alphaNode)}`).toMatchObject({ status: 'applied', mutation: 'confirmed' });
      }
    }
  }, 30_000);

  it('auto-trusts a Copilot project preserving JSONC comments across a multi-plugin batch and fails closed on duplicate trusted_folders', async () => {
    const { cwd, env, host } = await setupCatalog('copilot', ['alpha', 'beta']);
    const configPath = path.join(host, 'config.json');
    const initialJsonc = '{\n  // keep personal comment\n  "trusted_folders": []\n}\n';
    await fs.outputFile(configPath, initialJsonc);
    let marketplaceRoot: string | undefined;
    let marketplaceName: string | undefined;
    const installed = new Set<string>();
    const runner = async ({ args, cwd: callCwd }: NativeCliInvocation) => {
      if (args.includes('--version')) return { exitCode: 0, stdout: 'GitHub Copilot CLI 1.0.95', stderr: '' };
      if (args.join(' ') === 'plugin marketplace list --json') {
        return { exitCode: 0, stdout: JSON.stringify(marketplaceRoot ? [{ name: marketplaceName, source: `Local: ${marketplaceRoot}` }] : []), stderr: '' };
      }
      if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
        marketplaceRoot = args[3]!;
        marketplaceName = (await fs.readJson(path.join(marketplaceRoot, '.github/plugin/marketplace.json')) as { name: string }).name;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args.slice(0, 2).join(' ') === 'plugin install') {
        installed.add(args[2]!.split('@', 1)[0]!);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args.join(' ') === 'plugin list --json') {
        const localSettingsPath = path.join(callCwd, '.github', 'copilot', 'settings.local.json');
        const settings = await fs.pathExists(localSettingsPath) ? await fs.readJson(localSettingsPath) as { enabledPlugins?: Record<string, boolean> } : {};
        return { exitCode: 0, stdout: JSON.stringify([...installed].map((name) => ({
          name, marketplace: marketplaceName, source: marketplaceRoot,
          enabled: settings.enabledPlugins?.[`${name}@${marketplaceName}`] === true,
        }))), stderr: '' };
      }
      throw new Error(`Unexpected Copilot invocation: ${args.join(' ')}`);
    };
    const cli = async (...argv: string[]) => (await runCliEntry(['plugin', ...argv, '--json'],
      { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();

    const preview = await cli('install', 'local/alpha', 'local/beta', '--scope', 'project', '--context', 'project');
    expect(preview.status).toBe('blocked');
    expect(preview.data.confirmation?.effects).toContainEqual(expect.objectContaining({
      code: 'trustHostProject',
      subject: { target: 'copilot', scope: 'project' },
      message: expect.stringContaining(`Trust project ${cwd} in Copilot (${configPath})`),
    }));

    const applied = await cli('install', 'local/alpha', 'local/beta', '--scope', 'project', '--context', 'project', '--yes');
    expect(applied.status, JSON.stringify(applied.diagnostics)).toBe('success');
    const afterConfig = await fs.readFile(configPath, 'utf8');
    expect(afterConfig).toContain('// keep personal comment');
    expect(parseJsonc(afterConfig)).toMatchObject({ trusted_folders: [cwd] });

    // Duplicate trusted_folders must fail closed without rewriting config.json.
    const duplicate = '{\n  "trusted_folders": [],\n  "trusted_folders": []\n}\n';
    await fs.writeFile(configPath, duplicate);
    const blocked = await cli('sync', 'local/alpha', '--context', 'project', '--rebuild', '--yes');
    expect(blocked.status).not.toBe('success');
    expect(blocked.diagnostics).toContainEqual(expect.objectContaining({ code: 'nativeObservationUnknown' }));
    expect(await fs.readFile(configPath, 'utf8')).toBe(duplicate);
  }, 30_000);

  it('auto-trusts a Grok project with dual-auth inspect, [plugins] activation, planned-grant permissions, and clean deactivation', async () => {
    const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta'], { permissions: true });
    const trustFile = path.join(host, 'trusted_folders.toml');
    const projectConfig = path.join(cwd, '.grok', 'config.toml');
    const projectPlugins = path.join(cwd, '.grok', 'plugins');
    await fs.outputFile(projectConfig, '# project header\n[plugins]\nenabled = ["foreign-plugin"]\n');
    let rejectLiveTrust = false;
    const runner = async ({ args, cwd: callCwd }: NativeCliInvocation) => {
      if (args.includes('--version')) return { exitCode: 0, stdout: 'grok 1.0.77', stderr: '' };
      if (args[0] === 'plugin' && args[1] === 'list') return { exitCode: 0, stdout: '[]', stderr: '' };
      if (args[0] === 'inspect') {
        const isProject = callCwd === cwd;
        const trustRaw = await fs.pathExists(trustFile) ? await fs.readFile(trustFile, 'utf8') : '';
        const folders = trustRaw ? (getStaticTOMLValue(parseTOML(trustRaw)) as { folders?: Record<string, { trusted?: boolean }> }).folders : undefined;
        const fileTrusted = folders?.[cwd]?.trusted === true;
        const projectTrusted = !isProject ? true : rejectLiveTrust ? false : fileTrusted;
        const configRaw = isProject && await fs.pathExists(projectConfig) ? await fs.readFile(projectConfig, 'utf8') : '';
        const configParsed = configRaw ? getStaticTOMLValue(parseTOML(configRaw)) as { plugins?: { enabled?: string[] }; permission?: { rules?: unknown[] } } : {};
        const enabledSet = new Set(configParsed.plugins?.enabled ?? []);
        const dirs = isProject && await fs.pathExists(projectPlugins) ? await fs.readdir(projectPlugins) : [];
        const plugins = (await Promise.all(dirs.map(async (dir) => {
          const root = path.join(projectPlugins, dir);
          const manifest = await fs.readJson(path.join(root, '.grok-plugin', 'plugin.json'), { throws: false }).catch(() => null) as { name?: string } | null;
          return manifest?.name ? [{ name: manifest.name, scope: 'project', path: root, enabled: projectTrusted && enabledSet.has(manifest.name) }] : [];
        }))).flat();
        const loadedRules = configParsed.permission?.rules?.length ?? 0;
        return { exitCode: 0, stdout: JSON.stringify({
          grokVersion: '1.0.77', projectRoot: isProject ? cwd : null, projectTrusted,
          plugins, skills: [], agents: [], mcpServers: [],
          permissions: { sources: loadedRules ? [`${projectConfig} (config)`] : [], loaded: loadedRules },
          configSources: { layers: configRaw ? [{ role: 'project', path: projectConfig }] : [] },
        }), stderr: '' };
      }
      throw new Error(`Unexpected Grok invocation: ${args.join(' ')}`);
    };
    const cli = async (...argv: string[]) => (await runCliEntry(['plugin', ...argv, '--json'],
      { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();

    // 1. Live grok inspect refusing after trusted_folders.toml write must block publication/activation/permissions.
    rejectLiveTrust = true;
    const refused = await cli('install', 'local/alpha', '--scope', 'project', '--context', 'project', '--yes');
    expect(refused.diagnostics).toContainEqual(expect.objectContaining({ code: 'grokProjectAuthorizationDenied' }));
    expect(await fs.pathExists(path.join(projectPlugins, 'aw-local-alpha'))).toBe(false);
    expect(await fs.readFile(projectConfig, 'utf8')).not.toContain('sample-alpha');
    await fs.remove(trustFile);
    rejectLiveTrust = false;

    // 2. Confirmed dual-plugin project install grants trust, activates [plugins].enabled, and advances planned-grant permissions.
    const preview = await cli('install', 'local/alpha', 'local/beta', '--scope', 'project', '--context', 'project');
    expect(preview.status).toBe('blocked');
    expect(preview.data.confirmation?.effects).toContainEqual(expect.objectContaining({
      code: 'trustHostProject', subject: { target: 'grok', scope: 'project' },
    }));

    const applied = await cli('install', 'local/alpha', 'local/beta', '--scope', 'project', '--context', 'project', '--yes');
    expect(applied.status, JSON.stringify(applied.diagnostics)).toBe('success');
    const configAfterInstall = await fs.readFile(projectConfig, 'utf8');
    expect(configAfterInstall).toContain('# project header');
    const parsedAfterInstall = getStaticTOMLValue(parseTOML(configAfterInstall)) as {
      plugins: { enabled: string[] };
      permission: { rules: Array<{ action: string; tool: string; pattern: string }> };
    };
    expect(parsedAfterInstall.plugins.enabled).toEqual(expect.arrayContaining(['foreign-plugin', 'alpha', 'beta']));
    expect(parsedAfterInstall.permission.rules).toEqual(expect.arrayContaining([
      { action: 'allow', tool: 'bash', pattern: 'sample-alpha' },
      { action: 'allow', tool: 'bash', pattern: 'sample-beta' },
    ]));

    // 3. Removing alpha deactivates only alpha, keeping foreign-plugin, beta, and comments intact.
    const removed = await cli('remove', 'local/alpha', '--scope', 'project', '--context', 'project', '--yes');
    expect(removed.status, JSON.stringify(removed.diagnostics)).toBe('success');
    const configAfterRemove = await fs.readFile(projectConfig, 'utf8');
    expect(configAfterRemove).toContain('# project header');
    const parsedAfterRemove = getStaticTOMLValue(parseTOML(configAfterRemove)) as {
      plugins: { enabled: string[] };
      permission: { rules: Array<{ action: string; tool: string; pattern: string }> };
    };
    expect(parsedAfterRemove.plugins.enabled).toEqual(expect.arrayContaining(['foreign-plugin', 'beta']));
    expect(parsedAfterRemove.plugins.enabled).not.toContain('alpha');
    expect(parsedAfterRemove.permission.rules).not.toContainEqual({ action: 'allow', tool: 'bash', pattern: 'sample-alpha' });
    expect(parsedAfterRemove.permission.rules).toContainEqual({ action: 'allow', tool: 'bash', pattern: 'sample-beta' });
  }, 30_000);

  // B-CE1: Symlinked ancestor directory on CODEX_HOME / COPILOT_HOME must not break sibling batch trust matching.
  it.each(['codex', 'copilot'] as const)('auto-trusts %s multi-plugin project batch when host config root is under a symlinked ancestor', async (platform) => {
    const { cwd, env: baseEnv } = await setupCatalog(platform, ['alpha', 'beta']);
    const { layout } = getCurrentSourceTestIsolation();
    const baseDir = path.join(layout.tmpDir, `ce1-${platform}-base`);
    const realBase = path.join(baseDir, 'real');
    const linkBase = path.join(baseDir, 'link');
    const realHost = path.join(realBase, `${platform}-home`);
    const aliasedHost = path.join(linkBase, `${platform}-home`);
    await fs.ensureDir(realHost);
    await fs.symlink(realBase, linkBase);
    const env = {
      ...baseEnv,
      ...(platform === 'codex' ? { CODEX_HOME: aliasedHost } : { COPILOT_HOME: aliasedHost }),
    };

    if (platform === 'codex') {
      const userConfig = path.join(realHost, 'config.toml');
      const projectConfig = path.join(cwd, '.codex', 'config.toml');
      await fs.writeFile(userConfig, 'model = "o3"\n');
      const installedIds = new Set<string>();
      const runner = async ({ args, cwd: callCwd }: NativeCliInvocation) => {
        if (args.includes('--version')) return { exitCode: 0, stdout: 'codex-cli 0.169.0', stderr: '' };
        if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') {
          const marketplaceRoot = args[3]!;
          const manifest = await fs.readJson(path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json')) as { name: string };
          await upsertCodexMarketplaceFile(userConfig, manifest.name, { source: marketplaceRoot, sourceType: 'local' });
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'plugin' && args[1] === 'add') {
          installedIds.add(args[2]!);
          await upsertCodexPluginEnabledFile(userConfig, args[2]!, { enabled: true });
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'plugin' && args[1] === 'list') {
          const userSnap = (await readCodexConfigFile(userConfig)).snapshot;
          const projSnap = (await readCodexConfigFile(projectConfig)).snapshot;
          const trusted = userSnap.projects[cwd]?.trustLevel === 'trusted';
          const installed = [...installedIds].map((pluginId) => ({
            pluginId, installed: true,
            enabled: (callCwd === cwd && trusted ? projSnap.plugins[pluginId]?.enabled : undefined) ?? (userSnap.plugins[pluginId]?.enabled === true),
          }));
          return { exitCode: 0, stdout: JSON.stringify({ installed, available: [] }), stderr: '' };
        }
        throw new Error(`Unexpected Codex invocation: ${args.join(' ')}`);
      };
      const applied = (await runCliEntry(['plugin', 'install', 'local/alpha', 'local/beta', '--scope', 'project', '--context', 'project', '--yes', '--json'],
        { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
      expect(applied.status, JSON.stringify(applied.diagnostics)).toBe('success');
      expect(applied.data.nodeResults).toEqual(expect.arrayContaining([
        expect.objectContaining({ pluginId: 'local/alpha', execution: 'applied' }),
        expect.objectContaining({ pluginId: 'local/beta', execution: 'applied' }),
      ]));
    } else {
      const configPath = path.join(realHost, 'config.json');
      await fs.writeFile(configPath, '// keep\n{\n  "trusted_folders": []\n}\n');
      let marketplaceRoot: string | undefined;
      let marketplaceName: string | undefined;
      const installed = new Set<string>();
      const runner = async ({ args, cwd: callCwd }: NativeCliInvocation) => {
        if (args.includes('--version')) return { exitCode: 0, stdout: 'GitHub Copilot CLI 1.0.95', stderr: '' };
        if (args.join(' ') === 'plugin marketplace list --json') {
          return { exitCode: 0, stdout: JSON.stringify(marketplaceRoot ? [{ name: marketplaceName, source: `Local: ${marketplaceRoot}` }] : []), stderr: '' };
        }
        if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
          marketplaceRoot = args[3]!;
          marketplaceName = (await fs.readJson(path.join(marketplaceRoot, '.github/plugin/marketplace.json')) as { name: string }).name;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args.slice(0, 2).join(' ') === 'plugin install') {
          installed.add(args[2]!.split('@', 1)[0]!);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args.join(' ') === 'plugin list --json') {
          const localSettingsPath = path.join(callCwd, '.github', 'copilot', 'settings.local.json');
          const settings = await fs.pathExists(localSettingsPath) ? await fs.readJson(localSettingsPath) as { enabledPlugins?: Record<string, boolean> } : {};
          return { exitCode: 0, stdout: JSON.stringify([...installed].map((name) => ({
            name, marketplace: marketplaceName, source: marketplaceRoot,
            enabled: settings.enabledPlugins?.[`${name}@${marketplaceName}`] === true,
          }))), stderr: '' };
        }
        throw new Error(`Unexpected Copilot invocation: ${args.join(' ')}`);
      };
      const applied = (await runCliEntry(['plugin', 'install', 'local/alpha', 'local/beta', '--scope', 'project', '--context', 'project', '--yes', '--json'],
        { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
      expect(applied.status, JSON.stringify(applied.diagnostics)).toBe('success');
      expect(applied.data.nodeResults).toEqual(expect.arrayContaining([
        expect.objectContaining({ pluginId: 'local/alpha', execution: 'applied' }),
        expect.objectContaining({ pluginId: 'local/beta', execution: 'applied' }),
      ]));
    }
  }, 30_000);

  // A-B02: Grok post-trust live inspect must verify bound projectRoot AND re-verify persisted trusted_folders.toml decision.
  it.each(['wrong-project-root', 'missing-project-root', 'persisted-tampered'] as const)(
    'blocks Grok project trust when post-trust verification encounters %s', async (scenario) => {
      const { cwd, env, host } = await setupCatalog('grok', ['alpha']);
      const trustFile = path.join(host, 'trusted_folders.toml');
      const projectPlugins = path.join(cwd, '.grok', 'plugins');
      const projectConfig = path.join(cwd, '.grok', 'config.toml');
      let tampered = false;
      let forceValidProjectRoot = false;
      const runner = async ({ args, cwd: callCwd }: NativeCliInvocation) => {
        if (args.includes('--version')) return { exitCode: 0, stdout: 'grok 1.0.77', stderr: '' };
        if (args[0] === 'plugin' && args[1] === 'list') return { exitCode: 0, stdout: '[]', stderr: '' };
        if (args[0] === 'inspect') {
          const isProject = callCwd === cwd;
          const trustExists = await fs.pathExists(trustFile);
          if (isProject && trustExists && scenario === 'persisted-tampered' && !tampered) {
            tampered = true;
            const raw = await fs.readFile(trustFile, 'utf8');
            await fs.writeFile(trustFile, raw.replace(/decided_at = \d+/u, 'decided_at = 42'));
          }
          const projectRootField = !isProject ? null
            : !trustExists || forceValidProjectRoot ? cwd
              : scenario === 'wrong-project-root' ? path.join(path.dirname(cwd), 'other-project')
                : scenario === 'missing-project-root' ? undefined : cwd;
          const configRaw = isProject && await fs.pathExists(projectConfig) ? await fs.readFile(projectConfig, 'utf8') : '';
          const configParsed = configRaw ? getStaticTOMLValue(parseTOML(configRaw)) as { plugins?: { enabled?: string[] } } : {};
          const enabledSet = new Set(configParsed.plugins?.enabled ?? []);
          const dirs = isProject && await fs.pathExists(projectPlugins) ? await fs.readdir(projectPlugins) : [];
          const plugins = (await Promise.all(dirs.map(async (dir) => {
            const root = path.join(projectPlugins, dir);
            const manifest = await fs.readJson(path.join(root, '.grok-plugin', 'plugin.json'), { throws: false }).catch(() => null) as { name?: string } | null;
            return manifest?.name ? [{ name: manifest.name, scope: 'project', path: root, enabled: trustExists && enabledSet.has(manifest.name) }] : [];
          }))).flat();
          return {
            exitCode: 0, stderr: '',
            stdout: JSON.stringify({
              grokVersion: '1.0.77',
              ...(projectRootField !== undefined ? { projectRoot: projectRootField } : {}),
              projectTrusted: !isProject || trustExists,
              plugins, skills: [], agents: [], mcpServers: [],
              permissions: { sources: [], loaded: 0 },
              configSources: { layers: configRaw ? [{ role: 'project', path: projectConfig }] : [] },
            }),
          };
        }
        throw new Error(`Unexpected Grok invocation: ${args.join(' ')}`);
      };
      const result = (await runCliEntry(['plugin', 'install', 'local/alpha', '--scope', 'project', '--context', 'project', '--yes', '--json'],
        { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
      expect(result.status).not.toBe('success');
      expect(result.diagnostics, JSON.stringify(result.diagnostics)).toContainEqual(expect.objectContaining({
        code: 'grokProjectAuthorizationDenied',
      }));
      expect(await fs.pathExists(path.join(projectPlugins, 'aw-local-alpha'))).toBe(false);
      expect(await fs.pathExists(projectConfig)).toBe(false);

      // R2-1: Retrying the exact same command while trusted_folders.toml already records trusted = true
      // must STILL fail closed when live grok inspect omits projectRoot or reports another project root.
      if (scenario === 'wrong-project-root' || scenario === 'missing-project-root') {
        const retry = (await runCliEntry(['plugin', 'install', 'local/alpha', '--scope', 'project', '--context', 'project', '--yes', '--json'],
          { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
        expect(retry.status, JSON.stringify(retry.diagnostics)).toBe('blocked');
        expect(retry.diagnostics, JSON.stringify(retry.diagnostics)).toContainEqual(expect.objectContaining({
          code: 'nativeObservationUnknown',
        }));
        expect(await fs.pathExists(path.join(projectPlugins, 'aw-local-alpha'))).toBe(false);
        expect(await fs.pathExists(projectConfig)).toBe(false);

        // Once live grok inspect reports the matching canonical projectRoot, the persisted trust decision recovers cleanly.
        forceValidProjectRoot = true;
        const recovered = (await runCliEntry(['plugin', 'install', 'local/alpha', '--scope', 'project', '--context', 'project', '--yes', '--json'],
          { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
        expect(recovered.status, JSON.stringify(recovered.diagnostics)).toBe('success');
      }
    }, 30_000);
});
