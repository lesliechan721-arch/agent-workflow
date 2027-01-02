import path from 'node:path';
import fs from 'fs-extra';
import { parse as parseJsonc } from 'jsonc-parser';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { describe, expect, it } from 'vitest';

import { setAtomicConfigAfterRenameHookForTests, setAtomicConfigBeforeRenameHookForTests } from '../../src/utils/plugin-config.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { inventoryCatalogSourceReferences } from '../../src/utils/catalog-source-references.js';
import { prepareRecovery, runRecovery } from '../../src/lifecycle/operation.js';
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
import { grokDirectoryRunner, installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const createEmptyGitRepository = useEmptyGitRepositoryFixture();

async function setupCatalog(platform: 'codex' | 'copilot' | 'grok', names: readonly string[], options: {
  permissions?: boolean | Record<string, string>;
  dependencies?: Record<string, string[]>;
} = {}) {
  const discovery = installNativeTestDiscovery({ platforms: [platform], executable: process.execPath });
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
    dependencies: options.dependencies?.[name] ?? [],
    configureManifest(manifest) {
      manifest.platforms = [platform];
      manifest.skills = './skills';
      delete manifest.extensions;
      const rule = options.permissions === true ? `sample-${name}` : options.permissions && options.permissions[name];
      if (rule && platform === 'grok') {
        manifest.extensions = { permissions: [{ name: 'report', allow: [rule] }] };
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
  return { cwd, env, host: resolvePlatformConfigRoot(platform, { cwd, env }), discovery };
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

    const priorDecision = (await fs.readFile(trustFile, 'utf8')).replace(/decided_at = \d+/u, 'decided_at = 42');
    await fs.writeFile(trustFile, priorDecision);
    const synced = await cli('sync', '--context', 'project');
    expect(synced.status, JSON.stringify(synced.diagnostics)).toBe('success');
    expect(synced.data.confirmation?.effects.map(({ code }) => code) ?? []).not.toContain('trustHostProject');
    expect(await fs.readFile(trustFile, 'utf8')).toBe(priorDecision);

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

it.each(['online', 'offline'] as const)('separates Grok %s removal when activation conflicts', async (mode) => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha']);
  const nativeCliRunner = grokDirectoryRunner(host, cwd);
  const run = (...argv: string[]) => runCliEntry(['plugin', ...argv, '--scope', 'user', '--yes', '--json'], { cwd, env, nativeCliRunner });
  const installed = await run('install', 'local/alpha');
  expect(installed.exitCode, installed.stdout).toBe(0);
  const config = path.join(host, 'config.toml');
  const directory = path.join(host, 'plugins', 'aw-local-alpha');
  const conflict = '[plugins]\nenabled = ["alpha"]\ndisabled = ["alpha"]\n';
  await fs.writeFile(config, conflict);
  const removed = await run('remove', 'local/alpha', ...mode === 'offline' ? ['--only', 'outputs', '--target', 'grok'] : []);
  const result = removed.parseJsonStdout<CommandResult<LifecycleData>>();
  expect(await fs.readFile(config, 'utf8')).toBe(conflict);
  expect(await fs.pathExists(directory), JSON.stringify(result.diagnostics)).toBe(mode === 'online');
  expect(removed.exitCode).not.toBe(0);
  expect(result.diagnostics.map(({ code }) => code)).toContain('configurationActivationConflict');
  if (mode === 'offline') {
    expect(result.status).toBe('partial');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'configurationActivationConflict',
      detail: { reasonCode: 'grokOfflineDeactivationResidual', path: config },
      message: expect.stringMatching(/directory was removed.*config\.toml.*manually.*\[plugins\]/iu),
    }));
    const nextActionText = JSON.stringify(result.nextActions);
    expect(nextActionText).toMatch(/already removed.*manually remove.*\[plugins\]/iu);
    expect(nextActionText).not.toMatch(/Resolve the conflicting enabled and disabled entries.*then retry/iu);
    expect(nextActionText).not.toMatch(/Resolve it before retrying; it was not removed/iu);
    const repaired = conflict.replace('disabled = ["alpha"]', 'disabled = []');
    await fs.writeFile(config, repaired);
    await run('remove', 'local/alpha', '--only', 'outputs', '--target', 'grok');
    expect(await fs.readFile(config, 'utf8')).toBe(repaired);
  }
});

it.each(['conflicting', 'malformed'])('reports manual Grok cleanup for a %s config after the owner marker is gone', async (kind) => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha']);
  const installed = await runCliEntry(['plugin', 'install', 'local/alpha', '--scope', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const config = path.join(host, 'config.toml');
  const damaged = kind === 'conflicting' ? '[plugins]\nenabled = ["alpha"]\ndisabled = ["alpha"]\n' : '[plugins\n';
  await fs.writeFile(config, damaged);
  const cliResult = (await runCliEntry(['plugin', 'remove', 'local/alpha', '--scope', 'user', '--only', 'outputs', '--target', 'grok', '--yes', '--json'],
    { cwd, env })).parseJsonStdout<CommandResult<LifecycleData>>();
  expect(cliResult.status).toBe('partial');
  expect(await fs.pathExists(path.join(host, 'plugins/aw-local-alpha'))).toBe(false);
  expect(await fs.readFile(config, 'utf8')).toBe(damaged);
  const expectedCode = kind === 'conflicting' ? 'configurationActivationConflict' : 'hostConfigInvalid';
  const publicFailure = cliResult.diagnostics.find(({ detail }) => detail?.reasonCode === 'grokOfflineDeactivationResidual');
  expect(publicFailure, JSON.stringify(cliResult.diagnostics)).toMatchObject({
    code: expectedCode,
    detail: { reasonCode: 'grokOfflineDeactivationResidual', path: config },
    message: expect.stringMatching(/directory was removed.*config\.toml.*ownership.*manually.*alpha.*\[plugins\]/iu),
  });
  expect(publicFailure?.message).not.toMatch(/retry cleanup/iu);
  const actionMessages = cliResult.nextActions.map((entry) => entry.kind === 'manual' ? entry.message : entry.reason);
  expect(actionMessages.some((msg) => /already removed.*manually remove.*\[plugins\]/iu.test(msg)), JSON.stringify(cliResult.nextActions)).toBe(true);
  expect(actionMessages.some((msg) => /Resolve it before retrying; it was not removed/iu.test(msg)), JSON.stringify(cliResult.nextActions)).toBe(false);
  if (kind === 'malformed') {
    expect(cliResult.nextActions.some((entry) => entry.kind === 'command' && entry.argv.includes('recover-config')), JSON.stringify(cliResult.nextActions)).toBe(true);
  }
});

it('cleans two Grok permissions offline when the first owner shares a rule and config.toml has a BOM', async () => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta'], {
    permissions: { alpha: 'sample-shared', beta: 'sample-shared' },
  });
  const config = path.join(host, 'config.toml');
  await fs.outputFile(config, '# manual\n');
  const args = ['local/alpha', 'local/beta', '--target', 'grok', '--scope', 'user', '--yes', '--json'];
  const installed = await runCliEntry(['plugin', 'install', ...args], { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const text = await fs.readFile(config, 'utf8');
  expect(text).toContain('sample-shared');
  await fs.writeFile(config, '\uFEFF' + text);
  const cleaned = await runCliEntry(['plugin', 'remove', ...args, '--only', 'outputs'], { cwd, env });
  expect(cleaned.exitCode, JSON.stringify(cleaned.parseJsonStdout<CommandResult<LifecycleData>>().diagnostics)).toBe(0);
  const remaining = await fs.readFile(config, 'utf8');
  expect(remaining).toContain('# manual');
  expect(remaining).not.toMatch(/alpha|beta|sample-shared/u);
  expect(await fs.readdir(path.join(host, 'plugins'))).toEqual([]);
});

it('deactivates a deleted package when offline inventory uses an equivalent Grok path', async () => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha']);
  const args = ['local/alpha', '--target', 'grok', '--scope', 'user', '--yes', '--json'];
  const installed = await runCliEntry(['plugin', 'install', ...args], { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const cleaned = await runCliEntry(['plugin', 'remove', ...args, '--only', 'outputs'], {
    cwd, env, inventoryCatalogSourceReferences: async (request) => {
      const inventory = await inventoryCatalogSourceReferences(request);
      for (const { ownedComponent } of inventory.references) {
        if (ownedComponent?.kind !== 'owned-directory' || ownedComponent.identity.platform !== 'grok') continue;
        ownedComponent.path = [path.dirname(ownedComponent.path), '.', path.basename(ownedComponent.path)].join(path.sep);
      }
      return inventory;
    },
  });
  expect(cleaned.exitCode, cleaned.stdout).toBe(0);
  expect(await fs.readdir(path.join(host, 'plugins'))).toEqual([]);
  expect(await fs.readFile(path.join(host, 'config.toml'), 'utf8')).not.toContain('alpha');
});

it('rejects a linked AW package slot during offline cleanup while leaving unrelated links alone', async () => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha']);
  const args = ['local/alpha', '--target', 'grok', '--scope', 'user', '--yes', '--json'];
  const installed = await runCliEntry(['plugin', 'install', ...args], { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const slot = path.join(host, 'plugins/aw-local-alpha');
  const foreign = path.join(host, 'plugins/foreign');
  const target = path.join(cwd, 'external');
  const config = await fs.readFile(path.join(host, 'config.toml'));
  const skill = 'skills/alpha/SKILL.md';
  const bytes = await fs.readFile(path.join(slot, skill));
  await fs.move(slot, target);
  await fs.symlink(target, foreign, 'junction');
  const inventory = () => inventoryCatalogSourceReferences({ cwd, env, scope: 'user', platforms: ['grok'] });
  expect((await inventory()).errors).toEqual([]);
  await fs.symlink(target, slot, 'junction');
  const links = await Promise.all([fs.readlink(slot), fs.readlink(foreign)]);
  const result = await runCliEntry(['plugin', 'remove', ...args, '--only', 'outputs'], { cwd, env });
  expect(result.exitCode, result.stdout).not.toBe(0);
  expect(result.parseJsonStdout<CommandResult<LifecycleData>>().diagnostics).toContainEqual(expect.objectContaining({
    detail: expect.objectContaining({ reasonCode: 'nativeNamespaceUnsafe', path: slot }),
  }));
  expect((await inventory()).errors).toMatchObject([{ kind: 'nativeNamespaceUnsafe', relevance: { platform: 'grok', scope: 'user' } }]);
  expect(await Promise.all([fs.readlink(slot), fs.readlink(foreign)])).toEqual(links);
  expect(await fs.readFile(path.join(target, skill))).toEqual(bytes);
  expect(await fs.readFile(path.join(host, 'config.toml'))).toEqual(config);
});

it.each(['ordinary', 'offline', 'recover', 'install', 'activate'] as const)('rejects an ambiguous parent segment before Grok %s', async (mode) => {
  const { cwd, env, host, discovery } = await setupCatalog('grok', ['alpha']);
  const args = ['local/alpha', '--scope', 'user'];
  if (mode !== 'install' && mode !== 'recover') {
    const installed = await runCliEntry(['plugin', 'install', ...args, '--yes', '--json'],
      { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
    expect(installed.exitCode, installed.stdout).toBe(0);
  }
  discovery.restore();
  const parent = path.dirname(host);
  const link = path.join(parent, 'link');
  const child = path.join(cwd, 'real/child');
  await fs.ensureDir(parent);
  await fs.ensureDir(child);
  await fs.symlink(child, link, 'junction');
  const original = path.join(host, 'config.toml');
  const other = path.join(cwd, 'real', path.basename(host), 'config.toml');
  if (mode === 'recover') await fs.outputFile(original, '[plugins\n');
  if (mode === 'activate') await fs.outputFile(original, '[plugins]\ndisabled = ["alpha"]\n');
  await fs.outputFile(other, '# independent\n');
  const commands = {
    recover: ['target', 'recover-config', 'grok', '--scope', 'user'],
    ordinary: ['plugin', 'remove', ...args],
    offline: ['plugin', 'remove', ...args, '--only', 'outputs', '--target', 'grok'],
    install: ['plugin', 'install', ...args, '--target', 'grok'],
    activate: ['plugin', 'sync', '--context', 'user', '--target', 'grok'],
  };
  const snapshot = () => Promise.all([original, other, path.join(host, 'plugins/aw-local-alpha/.agent-workflows-owner.json'),
    path.join(env.AW_HOME!, 'plugin-intents.json')].map(async (file) => await fs.pathExists(file) ? fs.readFile(file) : null));
  const before = await snapshot();
  const grokHome = [link, '..', path.basename(host)].join(path.sep);
  if (process.platform === 'win32') expect(path.resolve(grokHome)).toBe(host);
  else expect(await fs.readFile(grokHome + '/config.toml', 'utf8')).toBe('# independent\n');
  const result = await runCliEntry([...commands[mode], '--yes', '--json'], {
    cwd, env: { ...env, GROK_HOME: grokHome },
  });
  expect(result.exitCode, result.stdout).not.toBe(0);
  expect(await snapshot()).toEqual(before);
});

it.each(['ordinary', 'external permission edit'] as const)('retires Grok User dependency chains in one batch under %s', async (scenario) => {
  const { cwd, env, host } = await setupCatalog('grok', ['advisor', 'subagent', 'kit', 'feedback'], {
    dependencies: { advisor: ['subagent'], kit: ['feedback'] },
    permissions: { subagent: 'run-subagent', feedback: 'run-feedback' },
  });
  const catalog = path.join(cwd, 'other-catalog');
  await createDependencyCatalogSnapshotFixture(catalog, [{ name: 'solo', configureManifest(manifest) { manifest.platforms = ['grok']; } }]);
  const snapshot = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ env, expectedDigest: snapshot.digest,
    config: { schemaVersion: 2, sources: [...snapshot.config.sources, { id: 'other', type: 'path', path: catalog, primary: false }] } });
  await syncCatalogSourceGeneration({ sourceId: 'other', cliVersion: '1.0.0', env });
  const ids = ['local/feedback', 'local/kit', 'local/advisor', 'other/solo'];
  const nativeCliRunner = grokDirectoryRunner(host, cwd);
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner });
  const installed = await cli('install', ...ids);
  expect(installed.exitCode, installed.stdout).toBe(0);
  const file = path.join(host, 'config.toml');
  const original = await fs.readFile(file, 'utf8');
  expect(original).toContain('run-feedback');
  expect(original).toContain('run-subagent');
  const plan = await prepareRecovery('uninstall', ids, { cwd, env, cliVersion: '1.0.0', scope: 'user', context: 'user', yes: true }, { nativeCliRunner });
  try {
    const reviews = plan.joint!.children.flatMap((child) => child.nativeGroups.flatMap(({ preview }) => preview.operationPlan ?? []));
    const permissions = reviews.flatMap((review) => review.deploymentPlans ?? []).filter(({ evidence }) => evidence.permissionBatch);
    expect(permissions.map(({ binding }) => binding.plugin.pluginId)).toEqual(expect.arrayContaining(['local/subagent', 'local/feedback']));
    expect.soft(reviews.flatMap(({ actions }) => actions.flatMap((action) =>
      action.kind === 'removeOwnedArtifact' && action.permissionRemoval ? [action.pluginId] : []))).toEqual([]);
  } finally {
    await plan.context.dispose();
  }
  const deactivated: string[] = [];
  const enabled = async (config: string) => (getStaticTOMLValue(parseTOML(await fs.readFile(config, 'utf8'))) as { plugins: { enabled: string[] } }).plugins.enabled;
  setAtomicConfigBeforeRenameHookForTests(async (target, temporary) => {
    if (target !== file) return;
    const next = await enabled(temporary);
    deactivated.push(...(await enabled(file)).filter((name) => !next.includes(name)));
  });
  let edited = false;
  setAtomicConfigAfterRenameHookForTests(async (target) => {
    if (target !== file || scenario === 'ordinary' || edited) return;
    edited = true;
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('run-subagent', 'foreign-rule'));
  });
  try {
    const removed = await cli('remove', ...ids);
    const result = removed.parseJsonStdout<CommandResult<LifecycleData>>();
    const remaining = await fs.readFile(file, 'utf8');
    if (scenario !== 'ordinary') {
      expect(edited).toBe(true);
      expect(removed.exitCode).not.toBe(0);
      expect(removed.stdout).toMatch(/operationPlanStale|permissionConfigurationConflict/u);
      expect(remaining).toContain('foreign-rule');
      return;
    }
    expect(removed.exitCode, JSON.stringify(result.diagnostics)).toBe(0);
    expect(removed.stdout).not.toMatch(/operationReviewStale|operationPlanStale/u);
    expect(result.data!.nodeResults).toContainEqual(expect.objectContaining({
      pluginId: 'local/subagent', relation: 'dependency', requiredBy: ['local/advisor'], execution: 'applied',
    }));
    for (const id of ids) {
      const root = result.data!.nodeResults.find(({ pluginId }) => pluginId === id);
      expect(root?.execution).toBe('applied');
      expect(root?.relation).not.toBe('dependency');
    }
    expect([...deactivated].sort()).toEqual(['advisor', 'feedback', 'kit', 'subagent']);
    expect(deactivated.indexOf('advisor')).toBeLessThan(deactivated.indexOf('subagent'));
    expect(deactivated.indexOf('kit')).toBeLessThan(deactivated.indexOf('feedback'));
    expect(getStaticTOMLValue(parseTOML(remaining))).toMatchObject({ plugins: { enabled: [] }, permission: { rules: [] } });
    expect(await fs.readdir(path.join(host, 'plugins'))).toEqual([]);
    expect(await fs.readdir(path.join(host, 'rules'))).toEqual([]);
  } finally {
    setAtomicConfigBeforeRenameHookForTests(undefined);
    setAtomicConfigAfterRenameHookForTests(undefined);
  }
}, 30_000);

it.each(['user', 'project'] as const)('cleans two Grok %s permissions and activations offline in one batch', async (scope) => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta'], { permissions: true });
  const root = scope === 'user' ? host : path.join(cwd, '.grok');
  const config = path.join(root, 'config.toml');
  await fs.outputFile(config, '# Preserve\n[plugins]\nenabled = ["manual"]\n');
  const args = ['local/alpha', 'local/beta', '--target', 'grok', '--scope', scope, '--yes', '--json'];
  const installed = await runCliEntry(['plugin', 'install', ...args], { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  expect(installed.exitCode, installed.stdout).toBe(0);
  expect(await fs.readFile(config, 'utf8')).toContain('sample-beta');
  const cleaned = await runCliEntry(['plugin', 'remove', ...args, '--only', 'outputs'], { cwd, env });
  expect(cleaned.exitCode, cleaned.stdout).toBe(0);
  const remaining = await fs.readFile(config, 'utf8');
  expect(remaining).not.toMatch(/alpha|beta/u);
  expect(remaining).toContain('# Preserve');
  expect(remaining).toContain('"manual"');
  for (const name of ['alpha', 'beta']) expect(await fs.pathExists(path.join(root, 'plugins', 'aw-local-' + name))).toBe(false);
});

it.each(['invalid', 'oversized'] as const)('reports an %s Grok configuration and still cleans both owned packages offline', async (kind) => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta']);
  const nativeCliRunner = grokDirectoryRunner(host, cwd);
  const cli = (...args: string[]) => runCliEntry([...args, '--yes', '--json'], { cwd, env, nativeCliRunner });
  const ids = ['local/alpha', 'local/beta'];
  expect((await cli('plugin', 'install', ...ids, '--scope', 'user')).exitCode).toBe(0);
  const config = path.join(host, 'config.toml');
  const damaged = kind === 'invalid' ? '[plugins\n' : '#'.repeat(1024 * 1024 + 1);
  await fs.writeFile(config, damaged);
  const blocked = await cli('plugin', 'sync', '--context', 'user');
  expect(blocked.stdout).toContain(kind === 'invalid' ? 'hostConfigInvalid' : 'nativeConfigurationUnreadable');
  const cleaned = await cli('plugin', 'remove', ...ids, '--scope', 'user', '--only', 'outputs', '--target', 'grok');
  expect(cleaned.parseJsonStdout()).toMatchObject({ status: 'partial' });
  for (const name of ['alpha', 'beta']) expect(await fs.pathExists(path.join(host, 'plugins', 'aw-local-' + name))).toBe(false);
  expect(await fs.readFile(config, 'utf8')).toBe(damaged);
  const recovered = await cli('target', 'recover-config', 'grok', '--scope', 'user');
  expect(recovered.exitCode === 0, recovered.stdout).toBe(kind === 'invalid');
  expect(await fs.pathExists(config)).toBe(kind === 'oversized');
});

it.each(['user', 'project'] as const)('deactivates Grok %s before online deletion and after offline deletion', async (scope) => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta'], { permissions: true });
  const root = scope === 'user' ? host : path.join(cwd, '.grok');
  const file = path.join(root, 'config.toml');
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--scope', scope, '--yes', '--json'],
    { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  const ids = ['local/alpha', 'local/beta'];
  const installed = await cli('install', ...ids);
  expect(installed.exitCode, installed.stdout).toBe(0);
  const observations: string[] = [];
  setAtomicConfigBeforeRenameHookForTests(async (target, temporary) => {
    if (target !== file) return;
    const enabled = async (config: string) => (getStaticTOMLValue(parseTOML(await fs.readFile(config, 'utf8'))) as { plugins: { enabled: string[] } }).plugins.enabled;
    const next = await enabled(temporary);
    for (const name of await enabled(file)) {
      if (next.includes(name)) continue;
      const present = await fs.pathExists(path.join(root, 'plugins', 'aw-local-' + name));
      observations.push(name + (present ? ' present' : ' absent'));
    }
  });
  try {
    const online = await cli('remove', ids[0]!);
    expect(online.exitCode, online.stdout).toBe(0);
    const offline = await cli('remove', ids[1]!, '--only', 'outputs', '--target', 'grok');
    expect(offline.exitCode, offline.stdout).toBe(0);
  } finally {
    setAtomicConfigBeforeRenameHookForTests(undefined);
  }
  expect(observations).toEqual(['alpha present', 'beta absent']);
  expect(await fs.readFile(file, 'utf8')).not.toMatch(/alpha|beta/u);
});

it.each([
  { mode: 'installation', args: ['install', 'local/beta'] },
  { mode: 'online removal', args: ['remove', 'local/alpha'] },
  { mode: 'offline cleanup', args: ['remove', 'local/alpha', '--only', 'outputs', '--target', 'grok'] },
])('refuses a linked Grok plugins directory for $mode', async ({ args }) => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta']);
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--scope', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  const installed = await cli('install', 'local/alpha');
  expect(installed.exitCode, installed.stdout).toBe(0);
  const plugins = path.join(host, 'plugins');
  const elsewhere = path.join(cwd, 'external');
  const config = path.join(host, 'config.toml');
  const prior = await fs.readFile(config);
  await fs.move(plugins, elsewhere);
  await fs.symlink(elsewhere, plugins, 'junction');
  const result = await cli(...args);
  expect(result.exitCode, result.stdout).not.toBe(0);
  expect(await fs.readFile(config)).toEqual(prior);
  expect(await fs.readdir(elsewhere)).toEqual(['aw-local-alpha']);
});

it('exposes the User winner after ordinary Project removal and keeps its activation and bytes', async () => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta']);
  const nativeCliRunner = grokDirectoryRunner(host, cwd);
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--yes', '--json'], { cwd, env, nativeCliRunner });
  const ids = ['local/alpha', 'local/beta'];
  for (const scope of ['user', 'project']) {
    const result = await cli('install', ...ids, '--scope', scope);
    expect(result.exitCode, result.stdout).toBe(0);
  }
  const config = await fs.readFile(path.join(host, 'config.toml'));
  const removed = await cli('remove', ...ids, '--scope', 'project');
  expect(removed.exitCode, removed.stdout).toBe(0);
  expect(await fs.readFile(path.join(host, 'config.toml'))).toEqual(config);
  for (const name of ['alpha', 'beta']) {
    expect(await fs.pathExists(path.join(cwd, '.grok/plugins/aw-local-' + name))).toBe(false);
    expect(await fs.readFile(path.join(host, 'plugins/aw-local-' + name, 'skills', name, 'SKILL.md'), 'utf8')).toContain('Use ' + name);
  }
  const status = await runCliEntry(['plugin', 'status', '--context', 'project', '--json'], { cwd, env, nativeCliRunner });
  expect(status.exitCode, status.stdout).toBe(0);
  expect(status.parseJsonStdout()).toMatchObject({ data: { allSatisfied: true, inSync: true } });
});

it('preserves both the external file and owned directory when offline Grok config is linked', async () => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha']);
  const args = ['local/alpha', '--target', 'grok', '--scope', 'user', '--yes', '--json'];
  const installed = await runCliEntry(['plugin', 'install', ...args], { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const file = path.join(host, 'config.toml');
  const external = path.join(cwd, 'external.toml');
  const before = await fs.readFile(file);
  await fs.move(file, external);
  await fs.symlink(external, file, 'file');
  const cleaned = await runCliEntry(['plugin', 'remove', ...args, '--only', 'outputs'], { cwd, env });
  expect(cleaned.exitCode, cleaned.stdout).not.toBe(0);
  expect(await fs.readFile(external)).toEqual(before);
  expect(await fs.pathExists(path.join(host, 'plugins', 'aw-local-alpha')), cleaned.stdout).toBe(true);
});

it('detects an external edit between offline Grok permission removals without losing either deletion', async () => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta'], { permissions: true });
  const args = ['local/alpha', 'local/beta', '--target', 'grok', '--scope', 'user', '--yes', '--json'];
  const installed = await runCliEntry(['plugin', 'install', ...args], { cwd, env, nativeCliRunner: grokDirectoryRunner(host, cwd) });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const file = path.join(host, 'config.toml');
  let changed = false;
  setAtomicConfigAfterRenameHookForTests(async (target) => {
    if (target !== file || changed || (await fs.readFile(file, 'utf8')).includes('"alpha"')) return;
    changed = true;
    await fs.appendFile(file, '# external edit\n');
  });
  try {
    const cleaned = await runCliEntry(['plugin', 'remove', ...args, '--only', 'outputs'], { cwd, env });
    expect(changed).toBe(true);
    expect(cleaned.parseJsonStdout()).toMatchObject({ status: 'partial' });
    expect(cleaned.stdout).toContain('permissionConfigurationConflict');
    const remaining = await fs.readFile(file, 'utf8');
    expect(remaining).toContain('# external edit');
    expect(remaining).toContain('sample-beta');
    for (const name of ['alpha', 'beta']) expect(await fs.pathExists(path.join(host, 'plugins', 'aw-local-' + name))).toBe(false);
  } finally {
    setAtomicConfigAfterRenameHookForTests(undefined);
  }
});

it('retires Grok Project dependency chains with dual permissions in one batch in consumer-before-provider order', async () => {
  const { cwd, env, host } = await setupCatalog('grok', ['agent-advisor', 'agent-subagent', 'web-feedback', 'aw-help'], {
    dependencies: { 'agent-advisor': ['agent-subagent'] },
    permissions: { 'agent-subagent': 'run-subagent', 'web-feedback': 'run-feedback' },
  });
  const ids = ['local/agent-advisor', 'local/web-feedback', 'local/aw-help'];
  const nativeCliRunner = grokDirectoryRunner(host, cwd);
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--scope', 'project', '--context', 'project', '--yes', '--json'],
    { cwd, env, nativeCliRunner });
  const installed = await cli('install', ...ids);
  expect(installed.exitCode, installed.stdout).toBe(0);
  const projectRoot = path.join(cwd, '.grok');
  const file = path.join(projectRoot, 'config.toml');
  const original = await fs.readFile(file, 'utf8');
  expect(original).toContain('run-subagent');
  expect(original).toContain('run-feedback');

  const plan = await prepareRecovery('uninstall', ids, { cwd, env, cliVersion: '1.0.0', scope: 'project', context: 'project', yes: true }, { nativeCliRunner });
  try {
    const cleanupChildren = plan.joint!.children.filter((child) => child.command === 'cleanup');
    expect(cleanupChildren).toHaveLength(1);
    const reviews = cleanupChildren.flatMap((child) => child.nativeGroups.flatMap(({ preview }) => preview.operationPlan ?? []));
    const permissions = reviews.flatMap((review) => review.deploymentPlans ?? []).filter(({ evidence }) => evidence.permissionBatch);
    expect(permissions.map(({ binding }) => binding.plugin.pluginId)).toEqual(expect.arrayContaining(['local/agent-subagent', 'local/web-feedback']));
  } finally {
    await plan.context.dispose();
  }

  const deactivated: string[] = [];
  const enabled = async (config: string) => (getStaticTOMLValue(parseTOML(await fs.readFile(config, 'utf8'))) as { plugins: { enabled: string[] } }).plugins.enabled;
  setAtomicConfigBeforeRenameHookForTests(async (target, temporary) => {
    if (target !== file) return;
    const next = await enabled(temporary);
    deactivated.push(...(await enabled(file)).filter((name) => !next.includes(name)));
  });
  try {
    const removed = await cli('remove', ...ids);
    const result = removed.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(removed.exitCode, JSON.stringify(result.diagnostics)).toBe(0);
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('success');
    expect(removed.stdout).not.toMatch(/operationReviewStale|operationPlanStale/u);
    expect(result.data!.nodeResults).toContainEqual(expect.objectContaining({
      pluginId: 'local/agent-subagent', scope: 'project', relation: 'dependency', requiredBy: ['local/agent-advisor'], execution: 'applied',
    }));
    for (const id of ids) {
      const root = result.data!.nodeResults.find(({ pluginId, scope }) => pluginId === id && scope === 'project');
      expect(root?.execution).toBe('applied');
      expect(root?.relation).not.toBe('dependency');
    }
    expect([...deactivated].sort()).toEqual(['agent-advisor', 'agent-subagent', 'aw-help', 'web-feedback']);
    expect(deactivated.indexOf('agent-advisor')).toBeLessThan(deactivated.indexOf('agent-subagent'));
    const remaining = await fs.readFile(file, 'utf8');
    expect(getStaticTOMLValue(parseTOML(remaining))).toMatchObject({ plugins: { enabled: [] }, permission: { rules: [] } });
    expect(await fs.readdir(path.join(projectRoot, 'plugins'))).toEqual([]);
  } finally {
    setAtomicConfigBeforeRenameHookForTests(undefined);
  }
}, 30_000);

it('preserves per-plugin grokOfflineDeactivationResidual diagnostics without detail-less hostConfigInvalid leakage on malformed config.toml', async () => {
  const { cwd, env, host } = await setupCatalog('grok', ['alpha', 'beta']);
  const nativeCliRunner = grokDirectoryRunner(host, cwd);
  const ids = ['local/alpha', 'local/beta'];
  const installed = await runCliEntry(['plugin', 'install', ...ids, '--scope', 'user', '--yes', '--json'], { cwd, env, nativeCliRunner });
  expect(installed.exitCode, installed.stdout).toBe(0);
  const config = path.join(host, 'config.toml');
  const damaged = '[plugins\n';
  await fs.writeFile(config, damaged);
  const cleaned = (await runCliEntry(['plugin', 'remove', ...ids, '--scope', 'user', '--only', 'outputs', '--target', 'grok', '--yes', '--json'],
    { cwd, env })).parseJsonStdout<CommandResult<LifecycleData>>();
  expect(cleaned.status).toBe('partial');
  for (const name of ['alpha', 'beta']) expect(await fs.pathExists(path.join(host, 'plugins', 'aw-local-' + name))).toBe(false);
  expect(await fs.readFile(config, 'utf8')).toBe(damaged);

  const residuals = cleaned.diagnostics.filter(({ code, detail }) =>
    code === 'hostConfigInvalid' && detail?.reasonCode === 'grokOfflineDeactivationResidual');
  expect(residuals, JSON.stringify(cleaned.diagnostics)).toHaveLength(2);
  expect(residuals).toEqual(expect.arrayContaining([
    expect.objectContaining({
      code: 'hostConfigInvalid',
      subject: { pluginId: 'local/alpha', target: 'grok', scope: 'user' },
      detail: { reasonCode: 'grokOfflineDeactivationResidual', path: config },
      message: expect.stringContaining('"alpha"'),
    }),
    expect.objectContaining({
      code: 'hostConfigInvalid',
      subject: { pluginId: 'local/beta', target: 'grok', scope: 'user' },
      detail: { reasonCode: 'grokOfflineDeactivationResidual', path: config },
      message: expect.stringContaining('"beta"'),
    }),
  ]));
  expect(cleaned.diagnostics, JSON.stringify(cleaned.diagnostics)).toContainEqual(expect.objectContaining({
    code: 'hostConfigInvalid',
    subject: { target: 'grok', scope: 'user' },
    detail: expect.objectContaining({ reasonCode: 'hostConfigSyntaxInvalid', path: config, format: 'toml', line: 2, column: 1 }),
  }));
  expect(cleaned.diagnostics.filter(({ code, detail }) => code === 'hostConfigInvalid' && !detail),
    JSON.stringify(cleaned.diagnostics)).toEqual([]);

  const recoverCommands = cleaned.nextActions.filter((action) => action.kind === 'command' && action.argv.includes('recover-config'));
  expect(recoverCommands, JSON.stringify(cleaned.nextActions)).toHaveLength(1);
  expect(recoverCommands[0]).toMatchObject({ kind: 'command', argv: ['aw', 'target', 'recover-config', 'grok', '--scope', 'user', '--apply'] });
  const manualMessages = cleaned.nextActions.filter((action) => action.kind === 'manual').map((action) => action.message);
  expect(manualMessages.some((msg) => msg.includes('local/alpha') && /manually remove.*\[plugins\]/iu.test(msg)), JSON.stringify(manualMessages)).toBe(true);
  expect(manualMessages.some((msg) => msg.includes('local/beta') && /manually remove.*\[plugins\]/iu.test(msg)), JSON.stringify(manualMessages)).toBe(true);
});
