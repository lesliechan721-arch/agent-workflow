import path from 'node:path';
import os from 'node:os';
import { useEmptyGitRepositoryFixture } from '../helpers/git-repository-fixture.js';
import { useCatalogTemplate } from '../helpers/fixture-template.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { runCli } from '../../src/index.js';
import { createCapturedCliIo, runCliEntry } from '../helpers/cli-entry.js';
import { expectNoPathLeak } from '../helpers/no-path-leak.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import fs from 'fs-extra';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig, resolveCatalogSourcesConfigPath } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration, withCatalogSourceCandidate } from '../../src/utils/catalog-generation-service.js';
import { isCurrentProcessHoldingAwHomeMutationLock, withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { catalogPathProviderInternal } from '../../src/utils/path-catalog-provider.js';
import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import { catalogGitProviderInternal } from '../../src/utils/git-catalog-provider.js';
import { publishCatalogStoreEntry, resolveCatalogStoreLocation } from '../../src/utils/catalog-generation-store.js';
import { readCatalogGenerationState, resolveCatalogGenerationStatePath } from '../../src/utils/catalog-generation-state.js';
import { resolveActiveCatalogGeneration } from '../../src/utils/catalog-generation-resolver.js';
import { applyCodexConfigTransactionFile } from '../../src/utils/codex-config.js';
import { writeOwnedTextFile } from '../../src/utils/ownership.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { observeIntent, resolveIntentPath } from '../../src/intent/intent-store.js';
import { createAwPluginRequirementsReceipt, readPluginManifest } from '../../src/utils/manifest.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { runPublicLifecycle as executePublicLifecycle, type LifecycleData } from '../../src/commands/public-lifecycle.js';
import { runPublicPluginList, runPublicPluginShow, runPublicPluginStatus } from '../../src/commands/public-plugin-query.js';
import { createNativeDependencyCatalog, createCodexNativeTestRuntime, snapshotRegularTree } from '../helpers/write-command-fixture.js';
import { syncManagedCommandPackage, resolveManagedCommand } from '../../src/utils/managed-command-store.js';
import { normalizeCommandRoutes } from '@lesliechan721/aw-plugin-core/manifest';
import { NativeCliError, type NativeCliRunner } from '../../src/utils/native-cli.js';
import { publicExitCode, type CommandResult } from '../../src/output/public-result.js';
import type { RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';

// The real adapter publishes and inspects the package. The Pi command boundary
// reports registration only; it does not report activation, trust or loading.
const intact = expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) });

const piRunner: NativeCliRunner = async (invocation) => {
  if (!['pi', 'pi.exe'].includes(path.basename(invocation.command).toLowerCase()) || !invocation.cwd) throw new Error('Unexpected Native test command.');
  const cwd = invocation.cwd;
  if (invocation.args[0] === 'list') {
    expect(invocation.args).toEqual(['list']);
    const user = resolvePlatformConfigRoot('pi', { cwd, env: invocation.env ?? getCurrentSourceTestIsolation().env });
    const sections: string[] = [];
    for (const [title, root] of [['User', user], ['Project', path.join(cwd, '.pi')]] as const) {
      const settings = await fs.readJson(path.join(root, 'settings.json')).catch(() => ({}));
      const packages: string[] = settings.packages ?? [];
      if (!packages.length) continue;
      const entries: string[] = [];
      for (const source of packages) {
        const installed = path.resolve(root, source);
        entries.push(`  ${source}`, ...(await fs.pathExists(installed) ? [`    ${installed}`] : []));
      }
      sections.push(`${title} packages:\n${entries.join('\n')}`);
    }
    return { exitCode: 0, stderr: '', stdout: sections.length ? `${sections.join('\n\n')}\n` : 'No packages installed.\n' };
  }
  if (!['install', 'remove'].includes(invocation.args[0]!) || !invocation.args.includes('--local')) throw new Error('Unexpected Native test command.');
  const file = path.join(cwd, '.pi', 'settings.json');
  const settings = await fs.readJson(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return {}; throw error;
  });
  const source = invocation.args.at(-1)!;
  const packages: string[] = settings.packages ?? [];
  await fs.outputJson(file, { ...settings, packages: invocation.args[0] === 'install'
    ? [...new Set([...packages, source])] : packages.filter((entry) => entry !== source) });
  const stdout = invocation.args[0] === 'remove' ? `Removing ${source}...\nRemoved ${source}\n` : '';
  return { exitCode: 0, stdout, stderr: '' };
};

async function runPublicLifecycle(...args: Parameters<typeof executePublicLifecycle>) {
  const [command, plugins, options, input] = args;
  return executePublicLifecycle(command, plugins, options, { ...input,
    nativeCliRunner: input?.nativeCliRunner ?? piRunner,
  });
}

type FixtureOptions = { active?: boolean; confirmCommand?: boolean; targets?: string[]; sourceId?: string; name?: string; platforms?: Array<'generic' | 'pi' | 'claude'>; manualSkill?: boolean; manualSkills?: string[] };

async function writePublicCatalog(source: string, options: FixtureOptions) {
  const name = options.name ?? 'demo';
  const root=path.join(source, 'plugins', name);
  const platforms = options.platforms ?? ['generic', 'pi'];
  const skillNames = options.manualSkills?.length ? options.manualSkills : [name];
  for(const folder of ['skills', ...platforms.map((platform) => `${platform}/skills`)]) {
    for (const skillName of skillNames) {
      const policy = options.manualSkill || options.manualSkills?.includes(skillName)
        ? 'user-invocable: true\ndisable-model-invocation: true\n' : '';
      await fs.outputFile(path.join(root, folder, skillName, 'SKILL.md'), `---\nname: ${skillName}\ndescription: Test ${skillName}\n${policy}---\nUse ${skillName}.\n`);
      await fs.outputFile(path.join(root, folder, skillName, 'README.md'), `Use ${skillName}.\n`);
    }
  }
  if (options.confirmCommand) {
    await fs.outputFile(path.join(source, 'plugins', 'helper', 'commands', 'run.mjs'), 'console.log("ready");\n');
  }
  await createDependencyCatalogSnapshotFixture(source, [
    {
      name, configureManifest: (manifest) => {
        manifest.platforms=platforms; manifest.skills='./skills'; delete manifest.extensions;
        if (options.confirmCommand) manifest.dependencies = ['helper'];
      },
    },
    ...(options.confirmCommand ? [commandDefinition('helper')] : []),
  ]);
  const plugin=await readPluginManifest(root, { mode: 'bundle' });
  for(const target of platforms) {
    for (const skillName of skillNames) {
      await fs.outputJson(path.join(root, target, 'skills', skillName, 'aw-plugin-requirements.json'),
        createAwPluginRequirementsReceipt({ name, version: '1.0.0' }, plugin.manifest.requires?.aw.capabilities??[]));
    }
  }
  const catalog=path.join(source, 'catalog-manifest.json');
  const entries = [await createCatalogManifestV7Entry(plugin, root)];
  if (options.confirmCommand) {
    const helperRoot = path.join(source, 'plugins', 'helper');
    entries.push(await createCatalogManifestV7Entry(await readPluginManifest(helperRoot, { mode: 'bundle' }), helperRoot));
  }
  await fs.writeJson(catalog, { ...await fs.readJson(catalog), entries });
}

const createEmptyGitRepository = useEmptyGitRepositoryFixture();
const copyDemo = useCatalogTemplate((source) => writePublicCatalog(source, {}));

async function fixture(options: FixtureOptions = {}) {
  const isolation=getCurrentSourceTestIsolation();
  const sourceId = options.sourceId ?? 'team';
  const name = options.name ?? 'demo';
  const cwd=path.join(isolation.layout.fixtureCwd, 'public-project');
  const source=path.join(isolation.layout.fixtureCwd, `public-source-${sourceId}`);
  if (!await fs.pathExists(path.join(cwd, '.git'))) await createEmptyGitRepository(cwd);
  const root = path.join(source, 'plugins', name);
  if (name === 'demo' && !options.platforms && !options.manualSkill && !options.confirmCommand) {
    await copyDemo(source);
  } else {
    await writePublicCatalog(source, options);
  }
  const current=await readCatalogSourcesConfigSnapshot(isolation.env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: sourceId, type: 'path', primary: true, path: source }] }, expectedDigest: current.digest, env: isolation.env });
  if(options.active!==false) await syncCatalogSourceGeneration({ sourceId, cliVersion: '1.0.0', env: isolation.env });
  const location={ cwd, env: isolation.env, cliVersion: '1.0.0', scope: 'project' as const, context: 'project' as const };
  await setTargets(location, options.targets??['generic']);
  return { location, source, root, output: path.join(cwd, '.agents', 'skills', name) };
}

// Test Value Gate: protect public results and real writes at the confirmation, source, and ownership boundaries.
describe('public plugin lifecycle', () => {
  beforeEach(async () => {
    installNativeTestDiscovery();
    const isolation = getCurrentSourceTestIsolation();
    await fs.outputJson(path.join(resolvePlatformConfigRoot('pi', { cwd: isolation.layout.fixtureCwd, env: isolation.env }), 'settings.json'), { packages: [], defaultProjectTrust: 'always' });
    const bin = path.join(isolation.layout.fixtureCwd, 'pi-controlled-bin');
    await fs.outputFile(path.join(bin, process.platform === 'win32' ? 'pi.exe' : 'pi'), 'controlled client entry');
    await fs.chmod(path.join(bin, process.platform === 'win32' ? 'pi.exe' : 'pi'), 0o755);
    isolation.env.PATH = `${bin}${path.delimiter}${isolation.env.PATH ?? ''}`;
  });
  const projectOutputs = ['plugin', 'remove', '--only', 'outputs', '--scope', 'project'];
  it('isolates a shared project config without dropping foreign platform source evidence', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const { env, layout: { fixtureCwd: cwd } } = isolation;
    await fs.ensureDir(path.join(cwd, '.git'));
    const source = path.join(cwd, 'multi-host');
    const names = ['one', 'two'];
    for (const name of names) {
      const root = path.join(source, 'plugins', name, 'skills', name);
      await fs.outputFile(path.join(root, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Example skill\n---\nUse the skill.\n');
      await fs.outputFile(path.join(root, 'README.md'), 'Example skill.\n');
    }
    await createDependencyCatalogSnapshotFixture(source, names.map(name => ({
      name, configureManifest(manifest) { manifest.platforms = ['codex', 'antigravity']; manifest.skills = './skills'; delete manifest.extensions; },
    })));
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: source }] },
      expectedDigest: config.digest, env });
    const generation = await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    expect(generation.outcome).toBe('activated');
    const { nativeCliRunner } = await createCodexNativeTestRuntime(isolation);
    await setTargets({ env, cwd, scope: 'user' }, ['codex', 'antigravity']);
    const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
    const installed = await run('install', 'team/one', 'team/two', '--scope', 'project', '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
    const file = path.join(cwd, '.codex/config.toml');
    const malformed = '\naw[plugins."private-value"]\nenabled = true\n';
    await fs.outputFile(file, malformed);
    const sync = (...args: string[]) => run('sync', '--context', 'project', '--dry-run', ...args);
    const healthy = await sync('--target', 'antigravity');
    expect(healthy.exitCode, healthy.stdout).toBe(0);
    const preview = await sync();
    expect(preview.exitCode, preview.stdout).toBe(4);
    const blocked = await sync('--target', 'codex');
    expect(blocked.exitCode, blocked.stdout).toBe(3);
    for (const result of [preview, blocked]) {
      const receipt = result.parseJsonStdout<CommandResult<LifecycleData>>();
      expect(receipt.data.proceedable).toBe(result === preview);
      expect(receipt.data.skippedBlockedTargets).toMatchObject(['one', 'two'].map(name =>
        ({ pluginId: 'team/' + name, target: 'codex', blockerCode: 'hostConfigInvalid' })));
      for (const rows of [receipt.data.nodeResults, receipt.data.rootResults]) {
        expect(rows.filter(row => row.target === 'codex')).toMatchObject(['one', 'two'].map(name =>
          ({ pluginId: 'team/' + name, blockerCodes: expect.arrayContaining(['hostConfigInvalid']) })));
      }
    }
    for (const result of [preview, blocked, await run('status', '--context', 'project')]) {
      const receipt = result.parseJsonStdout<CommandResult>();
      expect(receipt.diagnostics.filter(({ code }) => code === 'hostConfigInvalid')).toEqual([expect.objectContaining({
        subject: { target: 'codex', scope: 'project' },
        detail: { path: file, format: 'toml', reasonCode: 'hostConfigSyntaxInvalid', line: 2, column: 3 },
      })]);
      expect(receipt.nextActions.filter(action => action.kind === 'command' && action.argv.includes('recover-config'))).toHaveLength(1);
      expect(result.stdout).not.toMatch(/private-value|stateInventoryFailed|nativeStateUnreadable|scan location/u);
    }
    expect(await fs.readFile(file, 'utf8')).toBe(malformed);
    const healthyStatus = await runPublicPluginStatus([], { cwd, env, context: 'project', targets: ['antigravity'] }, { nativeCliRunner });
    expect(healthyStatus.status, JSON.stringify(healthyStatus)).toBe('success');
    expect(healthyStatus.diagnostics).toEqual([]);
    for (const result of [await run('status', '--context', 'user'), await run('sync', '--context', 'user', '--dry-run')]) {
      expect(result.parseJsonStdout<CommandResult>().command).toMatch(/^plugin\.(sync|status)$/u);
      expect(result.stdout).not.toMatch(/hostConfigInvalid|recover-config|nativeStateUnreadable|stateInventoryFailed/u);
    }
    const teamFile = path.join(cwd, '.claude/settings.json');
    await fs.outputFile(teamFile, '{');
    const sharedError = await sync('--target', 'antigravity');
    expect(sharedError.exitCode, sharedError.stdout).toBe(3);
    expect(sharedError.stdout).not.toMatch(/hostConfigInvalid|recover-config/u);
    await fs.writeJson(teamFile, {});
    const agents = path.join(cwd, '.codex/agents');
    const supplement = path.join(agents, 'aw-team-other-role.toml');
    await writeOwnedTextFile({ path: supplement, allowedRoot: agents, content: 'description = "Fixture role"\n',
      identity: { owner: 'agent-workflows', sourceId: 'team', sourceIdentity: `sha256:${'a'.repeat(64)}`,
        pluginId: 'team/other', plugin: 'other', platform: 'codex', scope: 'project',
        physicalKey: `sha256:${'b'.repeat(64)}`, artifactKey: path.basename(supplement) } });
    const changed = await sync('--target', 'antigravity');
    expect(changed.exitCode, changed.stdout).toBe(3);
    expect(changed.parseJsonStdout<CommandResult>().diagnostics).toContainEqual(expect.objectContaining({ code: 'sourceChanged' }));
  });
  it('blocks Pi sync on a damaged project settings file and identifies the recoverable slot', async () => {
    const { location } = await fixture({ targets: ['pi'], platforms: ['pi'] });
    const installed = await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true });
    expect(installed.status, JSON.stringify(installed)).toBe('success');
    const file = path.join(location.cwd, '.pi/settings.json');
    await fs.outputFile(file, '{"private-value":');
    const result = await runPublicLifecycle('sync', ['team/demo'], { ...location, dryRun: true });
    expect(result.status, JSON.stringify(result)).toBe('blocked');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'hostConfigInvalid',
      subject: { target: 'pi', scope: 'project' }, detail: expect.objectContaining({ path: file }) }));
    expect(JSON.stringify(result)).not.toContain('private-value');
  });
  it.each([
    { mode: 'ordinary', clearActivation: false },
    { mode: 'outputs-only', clearActivation: false },
    { mode: 'ordinary', clearActivation: true },
  ])('reports and removes the Claude local registration ($mode, clearActivation=$clearActivation)', async ({ mode, clearActivation }) => {
    const { location: { cwd, env } } = await fixture({ targets: ['claude'], platforms: ['claude'] });
    const claude = await createClaudeNativeTestRuntime({ layout: { fixtureCwd: cwd }, env });
    const run = async (command: 'install' | 'remove', options: string[] = []) => {
      const result = await runCliEntry(['plugin', command, 'team/demo', '--scope', 'project', ...options, '--yes', '--json'],
        { cwd, env, nativeCliRunner: claude.nativeCliRunner });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      return result.parseJsonStdout<CommandResult<LifecycleData>>().data;
    };
    await run('install');
    const [[id, packageRoot]] = [...claude.packageRoots];
    expect((await fs.readJson(claude.installedPath)).plugins[id]).toContainEqual(
      expect.objectContaining({ scope: 'local', projectPath: claude.projectRoot }));
    expect(await fs.pathExists(packageRoot)).toBe(true);
    if (clearActivation) await fs.writeJson(path.join(cwd, '.claude', 'settings.local.json'), { enabledPlugins: {} });

    const outputsOnly = mode === 'outputs-only';
    const removed = await run('remove', outputsOnly ? ['--only', 'outputs', '--target', 'claude'] : []);
    expect((await fs.readJson(claude.installedPath)).plugins).not.toHaveProperty([id]);
    expect(claude.nativeCliRunner.mock.calls.map(([call]) => call.args.slice(call.args.indexOf('plugin'))))
      .toContainEqual(['plugin', 'uninstall', id, '--scope', 'local']);
    expect(await fs.pathExists(packageRoot)).toBe(outputsOnly);
    expect(removed.changes).toMatchObject({ outputs: 'changed', requirements: outputsOnly ? 'none' : 'changed' });
  });

  it('reviews and retracts only linked worktree outputs, then removes the main project despite a deleted worktree', async () => {
    const { location, source } = await fixture({ active: false, targets: ['claude'] });
    const { cwd, env } = location;
    const claude = await createClaudeNativeTestRuntime({ layout: { fixtureCwd: cwd }, env });
    await fs.remove(path.join(source, 'plugins'));
    await createNativeDependencyCatalog(source, ['shared', 'demo', 'middle', 'leaf'].map((name, index, names) => ({
      name, dependencies: index ? names.slice(index + 1, index + 2) : [], configureManifest(manifest) { manifest.platforms = ['claude']; },
    })));
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: location.cliVersion, env });
    const run = async (root: string, args: string[], expected = 0) => {
      const result = await runCliEntry(args, { cwd: root, env, nativeCliRunner: claude.nativeCliRunner });
      expect(result.exitCode, result.stdout + result.stderr).toBe(expected);
      return result.parseJsonStdout<CommandResult<LifecycleData>>();
    };
    await run(cwd, ['plugin', 'install', 'team/shared', '--scope', 'user', '--yes', '--json']);
    await run(cwd, ['plugin', 'install', 'team/shared', 'team/demo', '--scope', 'project', '--yes', '--json']);
    const repository = (args: string[]) => git(cwd, ['-c', 'core.longpaths=true', '-c', 'core.hooksPath=/dev/null', ...args],
      { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
    await repository(['add', '-f', '.agent-workflows/plugin-intents.json']);
    await repository(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'Project roots']);
    const linked = path.join(path.dirname(cwd), 'linked');
    const stale = path.join(path.dirname(cwd), 'stale');
    for (const root of [linked, stale]) {
      await repository(['worktree', 'add', '--detach', root, 'HEAD']);
      await run(root, ['plugin', 'sync', '--yes', '--json']);
    }
    const canonical = await fs.realpath(linked);
    const alias = process.platform === 'darwin' ? canonical.replace(/^\/private\/var\//u, '/var/') : canonical;
    const intent = await resolveIntentPath({ ...location, cwd: linked });
    const preserved = await Promise.all([intent, await resolveIntentPath({ ...location, scope: 'user' }),
      path.join(env.AW_HOME!, 'deployment-preferences.json')].map(async file => ({ file, bytes: await fs.readFile(file) })));
    const before = await fs.readJson(claude.installedPath);
    const registrations = [...claude.packageRoots.keys()];
    expect(registrations).toHaveLength(4);
    for (const id of registrations) expect(before.plugins[id]).toContainEqual(expect.objectContaining({ projectPath: canonical }));
    const snapshot = () => Promise.all([linked, env.AW_HOME!, claude.claudeHome].map(snapshotRegularTree));
    const original = await snapshot();
    const dry = await run(alias, [...projectOutputs, '--dry-run', '--json']);
    expect(dry.data).toMatchObject({ dryRun: true, confirmation: { required: true }, request: { targetOrigin: 'preference' },
      changes: { outputs: 'none', requirements: 'none', preferences: 'none', config: 'none', sources: 'none' } });
    const preview = await run(alias, [...projectOutputs, '--json'], 3);
    expect(preview.diagnostics).toContainEqual(expect.objectContaining({ code: 'confirmationRequired' }));
    expect(preview.data.confirmation).toEqual(dry.data.confirmation);
    const retry = preview.nextActions.find(action => action.kind === 'command' && action.requiresConfirmation);
    expect(retry).toMatchObject({ argv: ['aw', 'plugin', 'remove', '--scope', 'project', '--only', 'outputs', '--json'] });
    expect(await snapshot()).toEqual(original);
    if (retry?.kind !== 'command') throw new Error('Missing retry');
    const result = await run(alias, [...retry.argv.slice(1), '--yes']);
    expect(result.data.changes).toMatchObject({ outputs: 'changed', requirements: 'none' });
    for (const { file, bytes } of preserved) expect(await fs.readFile(file)).toEqual(bytes);
    const after = await fs.readJson(claude.installedPath);
    const settings = await fs.readJson(path.join(linked, '.claude', 'settings.local.json'));
    for (const id of registrations) {
      expect(after.plugins[id]).toEqual(before.plugins[id].filter((item: { projectPath?: string }) => item.projectPath !== canonical));
      expect(settings.enabledPlugins).not.toHaveProperty([id]);
      expect(await fs.pathExists(claude.packageRoots.get(id)!)).toBe(true);
    }
    const empty = await run(alias, [...projectOutputs, '--json']);
    expect(empty.data.changes.outputs).toBe('none');
    for (const root of [linked, stale]) await repository(['worktree', 'remove', '--force', root]);
    await run(cwd, ['plugin', 'remove', 'team/demo', 'team/shared', '--scope', 'project', '--yes', '--json']);
    for (const id of registrations) {
      expect((await fs.readJson(claude.installedPath)).plugins[id]).not.toContainEqual(expect.objectContaining({ projectPath: claude.projectRoot }));
      if (id.startsWith('shared@')) expect((await fs.readJson(path.join(claude.claudeHome, 'settings.json'))).enabledPlugins[id]).toBe(true);
    }
  }, 30_000);

  it('recovers selected project outputs offline without intent or readable preferences', async () => {
    const { location, output } = await fixture({ targets: ['generic', 'pi'] });
    const { cwd, env } = location;
    const installed = await runPublicLifecycle('install', ['team/demo'], location);
    expect(installed.status, JSON.stringify(installed.diagnostics)).toBe('success');
    const preferences = path.join(env.AW_HOME!, 'deployment-preferences.json');
    const settings = path.join(cwd, '.pi/settings.json');
    const original = await fs.readFile(settings);
    await fs.remove(resolveCatalogGenerationStatePath(env));
    await fs.remove(await resolveIntentPath(location));
    await fs.writeFile(preferences, '{');
    const runner = vi.fn(piRunner);
    const clean = (...flags: string[]) => runCliEntry([...projectOutputs, ...flags, '--json'], { cwd, env, nativeCliRunner: runner });
    const blocked = await clean('--yes');
    expect(blocked.exitCode, blocked.stdout).toBe(3);
    expect(blocked.parseJsonStdout()).toMatchObject({ diagnostics: [{ code: 'deploymentPreferencesInvalid' }] });
    const preview = await clean('--target', 'generic');
    expect(preview.exitCode, preview.stdout).toBe(3);
    expect(preview.parseJsonStdout()).toMatchObject({ nextActions: [{ requiresConfirmation: true,
      argv: ['aw', 'plugin', 'remove', '--scope', 'project', '--target', 'generic', '--only', 'outputs', '--json'] }] });
    const removed = await clean('--target', 'generic', '--yes');
    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(await fs.pathExists(output)).toBe(false);
    expect(await fs.readFile(settings)).toEqual(original);
    expect(await fs.readFile(preferences, 'utf8')).toBe('{');
    expect(runner).not.toHaveBeenCalled();
    await fs.remove(preferences);
    const pi = await clean('--target', 'pi', '--yes');
    expect(pi.exitCode, pi.stdout).toBe(0);
    expect((await fs.readJson(settings)).packages).toEqual([]);
    expect(await fs.pathExists(await resolveIntentPath(location))).toBe(false);
    expect(await fs.pathExists(preferences)).toBe(false);
  });

  it('blocks missing and empty targets, but treats a known empty project as clean', async () => {
    const { location } = await fixture({ targets: [] });
    for (const state of ['empty', 'missing']) {
      if (state === 'missing') await fs.remove(path.join(location.env.AW_HOME!, 'deployment-preferences.json'));
      const blocked = await runCliEntry([...projectOutputs, '--dry-run', '--json'], location);
      expect(blocked.exitCode, blocked.stdout).toBe(3);
      expect(blocked.parseJsonStdout()).toMatchObject({ data: { dryRun: true }, diagnostics: [
        { code: 'noTargetsEnabled', message: expect.stringMatching(/--target|aw target set/u) },
      ] });
    }
    for (const flags of [[], ['--dry-run']]) {
      const empty = await runCliEntry([...projectOutputs, '--target', 'generic', ...flags, '--json'], location);
      expect(empty.exitCode, empty.stdout).toBe(0);
      expect(empty.parseJsonStdout()).toMatchObject({ status: 'success', data: {
        ...(flags.length ? { dryRun: true } : {}), changes: { outputs: 'none' }, nodeResults: [],
      } });
    }
  });

  it('reports an unreadable project inventory while cleaning independent outputs and retaining foreign files', async () => {
    const { location, output } = await fixture();
    expect((await runPublicLifecycle('install', ['team/demo'], location)).status).toBe('success');
    // A broken declaration is independent of the portable writer's own scan.
    const damaged = await resolveIntentPath(location);
    const foreign = path.join(location.cwd, '.agents/skills/manual/SKILL.md');
    await fs.outputFile(damaged, '{');
    await fs.outputFile(foreign, 'manual');
    for (const [flags, status] of [[['--dry-run'], 'blocked'], [['--yes'], 'partial'], [['--yes'], 'blocked']] as const) {
      const result = await runCliEntry([...projectOutputs, ...flags, '--json'], location);
      expect(result.parseJsonStdout(), result.stdout).toMatchObject({ status, diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'stateInventoryFailed', detail: expect.objectContaining({ path: damaged }) }),
      ]), nextActions: expect.arrayContaining([expect.objectContaining({ kind: 'manual' })]) });
      expect(await fs.pathExists(output)).toBe(flags[0] === '--dry-run');
      expect(await fs.readFile(damaged, 'utf8')).toBe('{');
      expect(await fs.readFile(foreign, 'utf8')).toBe('manual');
    }
  });

  it('preserves a foreign Skill while withdrawing independent Pi output', async () => {
    const { location, output } = await fixture({ targets: ['generic', 'pi'] });
    expect((await runPublicLifecycle('install', ['team/demo'], location)).status).toBe('success');
    const marker = path.join(output, '.agent-workflows-owner.json');
    await fs.writeJson(marker, { ...await fs.readJson(marker), owner: 'foreign' });
    const foreign = await snapshotRegularTree(output);
    const result = await runCliEntry([...projectOutputs, '--yes', '--json'], { ...location, nativeCliRunner: piRunner });
    expect(result.exitCode, result.stdout).toBe(4);
    expect(result.parseJsonStdout()).toMatchObject({ status: 'partial', diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'stateInventoryFailed', detail: expect.objectContaining({ path: marker }) }),
    ]) });
    expect(await snapshotRegularTree(output)).toEqual(foreign);
    expect((await fs.readJson(path.join(location.cwd, '.pi/settings.json'))).packages).toEqual([]);
  });

  async function projectPermissions(platform: 'opencode' | 'grok') {
    const { location, source, output } = await fixture({ active: false, targets: [platform], name: 'good', platforms: ['generic'] });
    const { cwd, env } = location;
    await createDependencyCatalogSnapshotFixture(source, [{ name: 'demo', configureManifest(manifest) {
      manifest.platforms = [platform];
      manifest.extensions = { permissions: [{ name: 'report', deny: ['fixture-report check'] }] };
    } }, { name: 'good', configureManifest(manifest) {
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
      delete manifest.extensions;
    } }]);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: location.cliVersion, env });
    const project = await fs.realpath(cwd);
    const file = path.join(project, platform === 'grok' ? '.grok/config.toml' : 'opencode.json');
    if (platform === 'grok') {
      installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath });
      const host = resolvePlatformConfigRoot(platform, location);
      await fs.outputFile(path.join(host, 'trusted_folders.toml'), `[folders.${JSON.stringify(project)}]\ntrusted = true\ndecided_at = 1\n`);
    }
    const nativeCliRunner: NativeCliRunner = async ({ command, args }) => {
      if (platform === 'grok') expect(command).toBe(process.execPath);
      const loaded = (await fs.readFile(file, 'utf8').catch(() => '')).includes('fixture-report check');
      const stdout = args.includes('--version') ? 'grok 1.0.77' : args[0] === 'inspect' ? JSON.stringify({
        grokVersion: '1.0.77', projectRoot: project, projectTrusted: true, plugins: [], skills: [], agents: [], mcpServers: [],
        permissions: { sources: loaded ? [file + ' (config)'] : [], loaded: Number(loaded) },
        configSources: { layers: loaded ? [{ role: 'project', path: file }] : [] },
      }) : '[]';
      return { exitCode: 0, stdout, stderr: '' };
    };
    const installed = await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true }, { nativeCliRunner });
    expect(installed.status, JSON.stringify(installed.diagnostics)).toBe('success');
    const directory = path.join(env.AW_HOME!, 'platforms', platform, 'permission-ownership');
    const records = await fs.readdir(directory);
    expect(records).toHaveLength(1);
    expect(await fs.readFile(file, 'utf8')).toContain('fixture-report check');
    return { cwd, env, file, sidecar: path.join(directory, records[0]!), nativeCliRunner, output };
  }

  it.each(['opencode', 'grok'] as const)('drops the last project permission sidecar for %s', async (platform) => {
    const { cwd, env, file, sidecar, nativeCliRunner } = await projectPermissions(platform);
    const removed = await runCliEntry([...projectOutputs, '--yes', '--json'], { cwd, env, nativeCliRunner });
    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(await fs.pathExists(sidecar)).toBe(false);
    expect(await fs.readFile(file, 'utf8').catch(() => '')).not.toContain('fixture-report check');
  });

  it.each(['opencode', 'grok'] as const)('reports inaccessible project permission residue for %s with and without independent outputs', async (platform) => {
    const { cwd, env, file, sidecar, nativeCliRunner, output } = await projectPermissions(platform);
    await setTargets({ cwd, env, scope: 'project' }, [platform, 'generic']);
    const intent = await resolveIntentPath({ cwd, env, scope: 'project' });
    await fs.remove(intent);
    await fs.remove(path.join(cwd, '.' + platform, 'plugins'));
    if (platform === 'opencode') env.OPENCODE_CONFIG_DIR = 'rel-opencode';
    else await fs.remove(path.join(resolvePlatformConfigRoot(platform, { cwd, env }), 'trusted_folders.toml'));
    const original = await fs.readFile(file);
    const remove = (selectors: string[], ...targets: string[]) => runCliEntry(['plugin', 'remove', ...selectors, '--only', 'outputs',
      '--scope', 'project', '--target', platform, ...targets, '--yes', '--json'], { cwd, env, nativeCliRunner });
    for (const bytes of [await fs.readFile(sidecar), Buffer.from('{broken')]) {
      await fs.writeFile(sidecar, bytes);
      for (const selectors of [[], ['team/demo']]) {
        const result = await remove(selectors);
        expect.soft(result.exitCode, result.stdout).toBe(3);
        const body = result.parseJsonStdout<CommandResult<LifecycleData>>();
        expect.soft(body).toMatchObject({ status: 'blocked', data: { changes: { outputs: 'none' } } });
        expect.soft(body.diagnostics).toContainEqual(expect.objectContaining({ severity: 'error',
          code: platform === 'grok' ? 'grokProjectAuthorizationDenied' : 'permissionConfigurationPathUnconfirmed' }));
        expect.soft(body.nextActions.map(action => action.message).join(' ')).toMatch(
          platform === 'grok' ? /trust/i : /absolute OPENCODE_CONFIG_DIR/i);
        expect(await fs.readFile(file)).toEqual(original);
        expect(await fs.readFile(sidecar)).toEqual(bytes);
      }
      const installed = await runCliEntry(['plugin', 'install', 'team/good', '--scope', 'project', '--target', 'generic',
        '--yes', '--json'], { cwd, env, nativeCliRunner });
      expect(installed.exitCode, installed.stdout).toBe(0);
      await fs.remove(intent);
      expect(await fs.pathExists(output)).toBe(true);
      const mixed = await remove(['team/demo', 'team/good'], '--target', 'generic');
      expect(mixed.exitCode, mixed.stdout).toBe(0);
      const body = mixed.parseJsonStdout<CommandResult<LifecycleData>>();
      expect(body).toMatchObject({ status: 'success', data: { changes: { outputs: 'changed' } } });
      expect.soft(body.diagnostics.filter(entry => entry.code === 'permissionOwnershipDegraded')).toMatchObject([{
        severity: 'warning', subject: { target: platform, scope: 'project' },
        detail: { reasonCode: platform === 'grok' ? 'grok-project-trust-required' : 'permission-config-path-unconfirmed' },
      }]);
      expect(await fs.pathExists(output)).toBe(false);
      expect(await fs.readFile(file)).toEqual(original);
      expect(await fs.readFile(sidecar)).toEqual(bytes);
    }
    await fs.remove(file);
    await fs.remove(sidecar);
    for (const selectors of [[], ['team/demo']]) {
      const clean = await remove(selectors);
      expect(clean.exitCode, clean.stdout).toBe(0);
      const body = clean.parseJsonStdout<CommandResult<LifecycleData>>();
      expect(body).toMatchObject({ status: 'success', data: { changes: { outputs: 'none' } } });
      expect(body.diagnostics.map(entry => entry.code)).not.toContain('permissionOwnershipDegraded');
    }
  });

  it.each(['opencode', 'grok'] as const)('reports damaged %s permission ownership without a package during named mixed cleanup', async (platform) => {
    const { cwd, env, file, sidecar, nativeCliRunner, output } = await projectPermissions(platform);
    await setTargets({ cwd, env, scope: 'project' }, [platform, 'generic']);
    const installed = await runCliEntry(['plugin', 'install', 'team/good', '--scope', 'project', '--target', 'generic',
      '--yes', '--json'], { cwd, env, nativeCliRunner });
    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(await fs.pathExists(output)).toBe(true);
    await fs.remove(await resolveIntentPath({ cwd, env, scope: 'project' }));
    await fs.remove(path.join(cwd, '.' + platform, 'plugins'));
    const original = await fs.readFile(file);
    const broken = Buffer.from('{broken');
    await fs.writeFile(sidecar, broken);

    const mixed = await runCliEntry(['plugin', 'remove', 'team/demo', 'team/good', '--only', 'outputs', '--scope', 'project',
      '--target', platform, '--target', 'generic', '--yes', '--json'], { cwd, env, nativeCliRunner });
    expect(mixed.exitCode).toBe(4);
    const body = mixed.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(body).toMatchObject({ status: 'partial', data: { changes: { outputs: 'changed' } } });
    expect(body.diagnostics.filter(entry => entry.code === 'stateInventoryFailed')).toMatchObject([{
      severity: 'error', subject: { target: platform, scope: 'project' }, detail: { reasonCode: 'permissionOwnershipRead', path: sidecar },
    }]);
    expect(body.nextActions).toContainEqual(expect.objectContaining({ kind: 'manual', message: expect.stringContaining(JSON.stringify(sidecar)) }));
    expect(await fs.pathExists(output)).toBe(false);
    expect(await fs.readFile(file)).toEqual(original);
    expect(await fs.readFile(sidecar)).toEqual(broken);
  });

  it('continues cleaning healthy outputs offline when one portable owner has an invalid pluginId', async () => {
    const { location, source } = await fixture({ active: false, targets: ['generic', 'opencode'] });
    const { cwd, env } = location;
    await fs.remove(path.join(source, 'plugins'));
    for (const name of ['main', 'dep']) {
      await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\nUse ${name}.\n`);
      await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'README.md'), `Use ${name}.`);
    }
    await createDependencyCatalogSnapshotFixture(source, [
      { name: 'main', dependencies: ['dep'], configureManifest(manifest) { manifest.platforms = ['generic', 'opencode']; manifest.skills = './skills'; } },
      { name: 'dep', configureManifest(manifest) { manifest.platforms = ['generic', 'opencode']; manifest.skills = './skills'; } },
    ]);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: location.cliVersion, env });
    expect((await runPublicLifecycle('install', ['team/main'], { ...location, yes: true })).status).toBe('success');
    await fs.remove(resolveCatalogGenerationStatePath(env));
    await fs.remove(path.join(env.AW_HOME!, 'catalog-store'));
    await fs.remove(await resolveIntentPath(location));
    const badSkill = path.join(cwd, '.agents', 'skills', 'dep');
    const badMarker = path.join(badSkill, '.agent-workflows-owner.json');
    await fs.writeJson(badMarker, { ...await fs.readJson(badMarker), pluginId: 'BAD/dep' });
    const result = await runCliEntry([...projectOutputs, '--yes', '--json'], location);
    expect(result.exitCode, result.stdout).toBe(4);
    const parsed = result.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(parsed.status).toBe('partial');
    expect(parsed.diagnostics.map(({ code }) => code)).not.toContain('projectSelectionInvalid');
    expect(parsed.diagnostics).toContainEqual(expect.objectContaining({
      code: 'stateInventoryFailed', detail: expect.objectContaining({ path: badMarker }),
    }));
    expect(await fs.pathExists(path.join(cwd, '.agents', 'skills', 'main'))).toBe(false);
    expect(await fs.pathExists(path.join(cwd, '.opencode', 'plugins', 'aw-team-main'))).toBe(false);
    expect(await fs.pathExists(badSkill)).toBe(true);
  });

  it('keeps --dry-run zero-write on clean project outputs even when AW_HOME sits under a read-only parent', async () => {
    const { location } = await fixture({ targets: ['generic'] });
    const { cwd } = location;
    expect((await runPublicLifecycle('install', ['team/demo'], { ...location, only: 'requirements' })).status).toBe('success');
    const freshAwHome = path.join(location.env.AW_HOME!, 'dry-run-fresh-aw');
    const freshEnv = { ...location.env, AW_HOME: freshAwHome };
    const dry = await runCliEntry([...projectOutputs, '--target', 'generic', '--dry-run', '--json'], { cwd, env: freshEnv });
    expect(dry.exitCode, dry.stdout).toBe(0);
    expect(dry.parseJsonStdout()).toMatchObject({ status: 'success', data: { dryRun: true, changes: { outputs: 'none' } } });
    expect(await fs.pathExists(path.join(freshAwHome, 'tmp'))).toBe(false);

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const readOnlyParent = path.join(location.env.AW_HOME!, 'dry-run-ro-parent');
      await fs.ensureDir(readOnlyParent);
      await fs.chmod(readOnlyParent, 0o555);
      try {
        const roEnv = { ...location.env, AW_HOME: path.join(readOnlyParent, 'aw') };
        const roDry = await runCliEntry([...projectOutputs, '--target', 'generic', '--dry-run', '--json'], { cwd, env: roEnv });
        expect(roDry.exitCode, roDry.stdout).toBe(0);
        expect(roDry.parseJsonStdout()).toMatchObject({ status: 'success', data: { dryRun: true, changes: { outputs: 'none' } } });
      } finally {
        await fs.chmod(readOnlyParent, 0o755);
      }
    }
  });

  it('deduplicates inventory diagnostics and manual recovery actions when merging omitted cleanup failures', async () => {
    const { location, source, output } = await fixture({ active: false, targets: ['generic', 'opencode'] });
    const { cwd, env } = location;
    await fs.remove(path.join(source, 'plugins'));
    await fs.outputFile(path.join(source, 'plugins', 'demo', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\nUse demo.\n');
    await fs.outputFile(path.join(source, 'plugins', 'demo', 'skills', 'demo', 'README.md'), 'Use demo.');
    await createDependencyCatalogSnapshotFixture(source, [
      { name: 'demo', configureManifest(manifest) { manifest.platforms = ['generic', 'opencode']; manifest.skills = './skills'; } },
    ]);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: location.cliVersion, env });
    expect((await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true })).status).toBe('success');
    await fs.remove(resolveCatalogGenerationStatePath(env));
    await fs.remove(path.join(env.AW_HOME!, 'catalog-store'));
    await fs.remove(await resolveIntentPath(location));
    const brokenMarker = path.join(cwd, '.opencode', 'plugins', 'aw-team-demo', '.agent-workflows-owner.json');
    await fs.writeFile(brokenMarker, '{');
    const result = await runCliEntry([...projectOutputs, '--yes', '--json'], location);
    expect(result.exitCode, result.stdout).toBe(4);
    const parsed = result.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(parsed.status).toBe('partial');
    expect(await fs.pathExists(output)).toBe(false);
    expect(await fs.pathExists(path.dirname(brokenMarker))).toBe(true);
    const inventoryDiags = parsed.diagnostics.filter(entry => entry.code === 'stateInventoryFailed'
      && (entry.detail as { path?: string } | undefined)?.path === brokenMarker);
    expect(inventoryDiags).toHaveLength(1);
    const ownerHints = parsed.nextActions.filter(action => action.kind === 'manual' && action.message.includes('nativeOwnerRead'));
    expect(ownerHints).toHaveLength(1);
  });

  it('does not swallow AW_HOME inventory errors when PI_CODING_AGENT_DIR points at HOME and ignores unselected invalid platform roots', async () => {
    const { location } = await fixture({ targets: ['generic'] });
    const { cwd, env } = location;
    const isolatedEnv = {
      ...env,
      GROK_HOME: 'rel-grok',
      XDG_CONFIG_HOME: 'rel-xdg',
      COPILOT_HOME: 'rel-copilot',
    };
    const isolated = await runCliEntry([...projectOutputs, '--target', 'generic', '--dry-run', '--json'], { cwd, env: isolatedEnv });
    expect(isolated.exitCode, isolated.stdout).toBe(0);
    expect(isolated.parseJsonStdout()).toMatchObject({ status: 'success', data: { dryRun: true } });

    const home = env.HOME!;
    const shadowedAwHome = path.join(home, '.aw-shadow-test');
    await fs.outputFile(path.join(shadowedAwHome, 'marketplaces'), 'not-a-directory');
    const shadowed = await runCliEntry([...projectOutputs, '--target', 'codex', '--dry-run', '--json'], {
      cwd, env: { ...env, AW_HOME: shadowedAwHome, PI_CODING_AGENT_DIR: '~' },
    });
    expect(shadowed.exitCode, shadowed.stdout).toBe(3);
    expect(shadowed.parseJsonStdout<CommandResult<LifecycleData>>()).toMatchObject({
      status: 'blocked',
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'stateInventoryFailed' })]),
    });
  });

  it('points ownerIdentityInvalid recovery actions at the project host config rather than AW_HOME marketplace config.json', async () => {
    const { location } = await fixture({ targets: ['claude'] });
    const { cwd, env } = location;
    const { canonicalNamespaceRoot } = await import('../../src/platforms/identity.js');
    const { getManagedPlatformRoot } = await import('../../src/platforms/layout.js');
    const awRoot = await canonicalNamespaceRoot(env.AW_HOME!);
    const claudeHome = await canonicalNamespaceRoot(resolvePlatformConfigRoot('claude', location));
    const marketRoot = path.join(getManagedPlatformRoot(awRoot, 'claude', 'claude-marketplace', claudeHome), 'marketplaces', 'lp');
    const sharedConfig = path.join(marketRoot, 'config.json');
    await fs.outputJson(sharedConfig, { schemaVersion: 2, sourceId: 'lp', sourceIdentity: `sha256:${'a'.repeat(64)}`, marketplaceName: 'aw-lp' });
    await fs.outputJson(path.join(marketRoot, '.claude-plugin/marketplace.json'), { name: 'aw-lp', owner: { name: 'Probe' }, plugins: [] });
    const localSettings = path.join(await fs.realpath(cwd), '.claude', 'settings.local.json');
    await fs.outputJson(localSettings, { enabledPlugins: { 'Bad_Plugin@aw-lp': true } });
    const result = await runCliEntry([...projectOutputs, '--target', 'claude', '--dry-run', '--json'], { cwd, env });
    expect(result.exitCode, result.stdout).toBe(3);
    const parsed = result.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(parsed.status).toBe('blocked');
    expect(parsed.diagnostics).toContainEqual(expect.objectContaining({
      code: 'stateInventoryFailed',
      detail: expect.objectContaining({ reasonCode: 'ownerIdentityInvalid', path: localSettings }),
    }));
    const actionMessages = parsed.nextActions.map(action => action.message).join('\n');
    expect(actionMessages).toContain(JSON.stringify(localSettings));
    expect(actionMessages).not.toContain(JSON.stringify(sharedConfig));
  });

  it('points corrupt permission sidecar recovery at the sidecar file without telling users to move the shared directory', async () => {
    const { location, source } = await fixture({ active: false, targets: ['opencode'] });
    const { cwd, env } = location;
    await fs.remove(path.join(source, 'plugins'));
    await createDependencyCatalogSnapshotFixture(source, [{ name: 'demo', configureManifest(manifest) {
      manifest.platforms = ['opencode'];
      manifest.extensions = { permissions: [{ name: 'report', deny: ['fixture-report check'] }] };
    } }]);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: location.cliVersion, env });
    expect((await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true })).status).toBe('success');
    const sidecarDir = path.join(await fs.realpath(env.AW_HOME!), 'platforms', 'opencode', 'permission-ownership');
    const [sidecarName] = (await fs.readdir(sidecarDir)).filter(name => name.endsWith('.json'));
    const sidecarFile = path.join(sidecarDir, sidecarName!);
    await fs.writeFile(sidecarFile, '{broken');
    const result = await runCliEntry([...projectOutputs, '--target', 'opencode', '--dry-run', '--json'], { cwd, env });
    expect(result.exitCode, result.stdout).toBe(3);
    const parsed = result.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(parsed.diagnostics).toContainEqual(expect.objectContaining({
      code: 'stateInventoryFailed',
      detail: expect.objectContaining({ reasonCode: 'permissionOwnershipRead', path: sidecarFile }),
    }));
    const actionMessages = parsed.nextActions.map(action => action.message).join('\n');
    expect(actionMessages).toContain(JSON.stringify(sidecarFile));
    expect(actionMessages).not.toMatch(/move only this item outside the host scan directories/iu);
  });

  it('cleans non-empty native project outputs with --target even when unselected platform env roots are invalid', async () => {
    const { location } = await fixture({ targets: ['opencode'], platforms: ['opencode'] });
    const { cwd, env } = location;
    expect((await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true })).status).toBe('success');
    const outputDir = path.join(cwd, '.opencode', 'plugins', 'aw-team-demo');
    expect(await fs.pathExists(outputDir)).toBe(true);
    const dirtyEnv = { ...env, GROK_HOME: 'rel-grok', COPILOT_HOME: 'rel-copilot' };
    const dry = await runCliEntry([...projectOutputs, '--target', 'opencode', '--dry-run', '--json'], { cwd, env: dirtyEnv });
    expect(dry.exitCode, dry.stdout).toBe(0);
    expect(dry.parseJsonStdout<CommandResult<LifecycleData>>().status).toBe('success');
    const applied = await runCliEntry([...projectOutputs, '--target', 'opencode', '--yes', '--json'], { cwd, env: dirtyEnv });
    expect(applied.exitCode, applied.stdout).toBe(0);
    expect(applied.parseJsonStdout<CommandResult<LifecycleData>>().status).toBe('success');
    expect(await fs.pathExists(outputDir)).toBe(false);
  });

  it('prepares a confirmed public sync under one lock without rebuilding the approved native targets', async () => {
    const { location } = await fixture({ targets: ['pi'], platforms: ['pi'] });
    const installed = await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true });
    expect(installed.status, JSON.stringify(installed)).toBe('success');
    const stages: string[] = [];
    const staticSkips: string[] = [];
    let finalRead = false;
    let finalLists = 0;
    const synced = await runPublicLifecycle('sync', ['team/demo'], { ...location, yes: true }, {
      nativeCliRunner: async (invocation) => {
        if (finalRead && invocation.args[0] === 'list') finalLists++;
        return piRunner(invocation);
      },
      debugLogger: { log(event) {
        if (event.data?.name === 'recovery.status' && event.data.phase === 'start') finalRead = true;
        if (event.type === 'recovery.sync.skipStaticHealthyBuild' && typeof event.data?.pluginId === 'string') {
          staticSkips.push(event.data.pluginId);
        }
        if (event.type === 'performance:stage' && event.data?.phase === 'success'
          && typeof event.data.name === 'string') stages.push(event.data.name);
      } },
    });
    expect(synced.status, JSON.stringify(synced)).toBe('success');
    expect(synced.data.nodeResults).toContainEqual(expect.objectContaining({
      pluginId: 'team/demo', target: 'pi', scope: 'project', execution: 'no-op', postAssessment: intact,
    }));
    expect(stages.filter((name) => name === 'recovery.plan')).toHaveLength(1);
    expect(stages).not.toContain('recovery.locked.recheck');
    expect(stages.filter((name) => name === 'target.build')).toHaveLength(0);
    expect(staticSkips).toEqual(['team/demo']);
    expect(finalRead).toBe(true);
    expect(finalLists).toBe(0);
  });

  it('reports a running generic target before its verified install and sync completions', async () => {
    const { location } = await fixture({ targets: ['generic'], platforms: ['generic'] });
    for (const action of ['install', 'sync'] as const) {
      const events: unknown[] = [];
      const output = await runCliEntry(['plugin', action, 'team/demo',
        ...(action === 'install' ? ['--scope', 'project'] : ['--context', 'project', '--rebuild']), '--yes', '--no-progress'],
      { ...location, reporter: {
        event: (event) => { if (event.type === 'rebuild:target') events.push(event.data); },
        notice: () => {},
      } });
      expect(output.exitCode, output.stdout + output.stderr).toBe(0);
      expect(events).toEqual([
        expect.objectContaining({ phase: 'start', pluginId: 'team/demo', target: 'generic' }),
        expect.objectContaining({ phase: 'success', pluginId: 'team/demo', target: 'generic', durationMs: expect.any(Number) }),
      ]);
    }
  });

  it('publishes a manual Skill and reports the invocation limit in text and the v3 receipt', async () => {
    const { location, output } = await fixture({ targets: ['generic'], platforms: ['generic'], manualSkill: true });
    const installed = await runCliEntry(['plugin', 'install', 'team/demo', '--scope', 'project', '--yes'], location);
    expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);
    expect(installed.stdout.match(/! \[skillInvocationPolicyNotGuaranteed\] team\/demo · generic\/project/gu)).toHaveLength(1);
    expect(installed.stdout).toContain('no bound host');
    expect(installed.stdout).toContain('skill.invocation.manual=true');
    expect(installed.stdout).toContain('skill.invocation.model=false');
    expect(installed.stderr).not.toContain('skillInvocationPolicyNotGuaranteed');
    await expect(fs.readFile(path.join(output, 'SKILL.md'), 'utf8')).resolves.toContain('Use demo.');

    const synced = await runCliEntry(['plugin', 'sync', 'team/demo', '--context', 'project', '--rebuild', '--yes', '--json'], location);
    expect(synced.exitCode, synced.stdout + synced.stderr).toBe(0);
    const receipt = synced.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(receipt).toMatchObject({ schemaVersion: 2, status: 'success', data: { schemaVersion: 3, remainingTargets: [],
      nodeResults: [expect.objectContaining({ pluginId: 'team/demo', target: 'generic', scope: 'project', blockerCodes: [], postAssessment: intact })],
      rootResults: [expect.objectContaining({ pluginId: 'team/demo', target: 'generic', requirementScope: 'project', summary: 'ready' })] },
      nextActions: [] });
    expect(receipt.data).not.toHaveProperty('targetResults');
    expect(receipt.diagnostics.filter(({ code }) => code === 'skillInvocationPolicyNotGuaranteed')).toEqual([
      expect.objectContaining({ severity: 'warning', subject: { pluginId: 'team/demo', target: 'generic', scope: 'project', field: 'skill.demo' },
        detail: { reasonCode: 'noBoundExecutor', skillInvocationControls: expect.arrayContaining([
          { feature: 'skill.invocation.manual', values: ['true'], reasonCode: 'noBoundExecutor' },
          { feature: 'skill.invocation.model', values: ['false'], reasonCode: 'noBoundExecutor' },
          { feature: 'skill.visibility', values: ['visible'], reasonCode: 'noBoundExecutor' },
        ]) } }),
    ]);
  });

  it('retains distinct generic invocation warnings for multiple manual Skills in the same plugin', async () => {
    const { location } = await fixture({ targets: ['generic'], platforms: ['generic'], manualSkills: ['alpha', 'beta'] });
    const installed = await runCliEntry(['plugin', 'install', 'team/demo', '--scope', 'project', '--yes', '--json'], location);
    expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);
    const receipt = installed.parseJsonStdout<CommandResult<LifecycleData>>();
    const notices = receipt.diagnostics
      .filter(({ code }) => code === 'skillInvocationPolicyNotGuaranteed')
      .sort((a, b) => String(a.subject?.field).localeCompare(String(b.subject?.field)));
    expect(notices).toHaveLength(2);
    expect(notices.map((notice) => notice.subject)).toEqual([
      { pluginId: 'team/demo', target: 'generic', scope: 'project', field: 'skill.alpha' },
      { pluginId: 'team/demo', target: 'generic', scope: 'project', field: 'skill.beta' },
    ]);
    for (const notice of notices) {
      expect(notice).toMatchObject({
        severity: 'warning',
        detail: {
          reasonCode: 'noBoundExecutor',
          skillInvocationControls: expect.arrayContaining([
            { feature: 'skill.invocation.model', values: ['false'], reasonCode: 'noBoundExecutor' },
          ]),
        },
      });
    }
  });

  it('retains a delivered Skill warning when an independent platform fails', async () => {
    const { location, output } = await fixture({ targets: ['generic', 'pi'], manualSkill: true });
    const installed = await runCliEntry(['plugin', 'install', 'team/demo', '--scope', 'project', '--yes', '--json'],
      { ...location, nativeCliRunner: async (invocation) => {
        if (invocation.args[0] === 'install') {
          throw new NativeCliError({ invocation, exitCode: 7, stdout: '', stderr: 'pi install failed', reason: 'exit' });
        }
        return piRunner(invocation);
      } });
    expect(installed.exitCode, installed.stdout + installed.stderr).toBe(4);
    const receipt = installed.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(receipt).toMatchObject({ status: 'partial', data: { remainingTargets: [{ pluginId: 'team/demo', target: 'pi', scope: 'project' }] },
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'skillInvocationPolicyNotGuaranteed', severity: 'warning',
          subject: { pluginId: 'team/demo', target: 'generic', scope: 'project', field: 'skill.demo' } }),
        expect.objectContaining({ severity: 'error', subject: expect.objectContaining({ target: 'pi' }) }),
      ]) });
    await expect(fs.readFile(path.join(output, 'SKILL.md'), 'utf8')).resolves.toContain('Use demo.');
  });
  it.each([
    { cores: 4, overlap: true }, { cores: 1, overlap: false },
  ])('overlaps independent Claude and Pi installs only with capacity (cores=$cores)', async ({ cores, overlap }) => {
    const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
    const events: string[] = [];
    const { location } = await fixture({ targets: ['claude', 'pi'], platforms: ['claude', 'pi'] });
    const activeInstalls = new Set<string>();
    const gate = Promise.withResolvers<void>();
    const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(cores);
    let timer: NodeJS.Timeout | undefined;

    const runner: NativeCliRunner = async (invocation) => {
      const pi = ['pi', 'pi.exe'].includes(path.basename(invocation.command).toLowerCase());
      const run = pi ? piRunner : claude.nativeCliRunner;
      const host = pi ? 'pi' : 'claude';
      if (!invocation.args.includes('install')) return run(invocation);
      events.push('start-install-' + host);
      activeInstalls.add(host);
      try {
        if (activeInstalls.size === 2) { clearTimeout(timer); gate.resolve(); }
        else timer ??= setTimeout(() => { events.push('install-gate-expired'); gate.resolve(); }, 3000);
        await gate.promise;
        return await run(invocation);
      } finally {
        activeInstalls.delete(host);
        events.push('end-install-' + host);
      }
    };
    try {
      const result = await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true }, { nativeCliRunner: runner });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe('success');
      const claudeStart = events.indexOf('start-install-claude');
      const piStart = events.indexOf('start-install-pi');
      const claudeEnd = events.indexOf('end-install-claude');
      const piEnd = events.indexOf('end-install-pi');
      expect(Math.min(claudeStart, piStart, claudeEnd, piEnd), events.join(', ')).toBeGreaterThanOrEqual(0);
      expect(Math.max(claudeStart, piStart) < Math.min(claudeEnd, piEnd), events.join(', ')).toBe(overlap);
      expect(events.includes('install-gate-expired'), events.join(', ')).toBe(!overlap);
      expect(result.data).toMatchObject({ nodeResults: expect.arrayContaining([
        expect.objectContaining({ target: 'claude', execution: 'applied', postAssessment: intact }),
        expect.objectContaining({ target: 'pi', execution: 'applied', postAssessment: intact }),
      ]) });
    } finally { clearTimeout(timer); gate.resolve(); parallelism.mockRestore(); }
  });

  it.each([false, true])('stops the other host when its peer cannot clean up a native command (SIGINT %s)', async (interrupt) => {
    const isolation = getCurrentSourceTestIsolation();
    const claude = await createClaudeNativeTestRuntime(isolation);
    const { location } = await fixture({ targets: ['claude', 'pi'], platforms: ['claude', 'pi'] });
    const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(1);
    const controller = new AbortController();
    const interruption = { signal: controller.signal, exitCode: 130 as const, cleanupFailed: false };
    const writes: string[] = [];
    try {
      const result = await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true }, {
        interruption, signal: controller.signal, nativeCliRunner: async (invocation) => {
          const pi = ['pi', 'pi.exe'].includes(path.basename(invocation.command).toLowerCase());
          const host = pi ? 'pi' : 'claude';
          if (['add', 'install', 'enable'].some((command) => invocation.args.includes(command))) {
            writes.push(host);
            if (interrupt) controller.abort(Object.assign(new Error('SIGINT'), { name: 'AbortError' }));
            throw new NativeCliError({ invocation, stdout: '', stderr: '', exitCode: 1,
              cleanupError: new Error('Unconfirmed descendants') });
          }
          return pi ? piRunner(invocation) : claude.nativeCliRunner(invocation);
        },
      });
      expect(writes).toHaveLength(1);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'processCleanupUnconfirmed' }));
      expect(result.data).toMatchObject({ changes: { outputs: 'unknown' }, nodeResults: expect.arrayContaining([
        expect.objectContaining({ target: writes[0], execution: 'partial',
          postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'unverifiable' }) }) }),
        expect.objectContaining({ target: writes[0] === 'pi' ? 'claude' : 'pi', execution: 'not-run' }),
      ]) });
    } finally { parallelism.mockRestore(); }
  });

  // Test Value Gate: public status must use the recovered scoped value and keep fatal read failures visible to recovery.
  it('recovers a Windows Codex scoped timeout in public status', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const source = path.join(cwd, 'codex-status-source');
    await createNativeDependencyCatalog(source, [{ name: 'demo' }]);
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env: isolation.env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
    const runtime = await createCodexNativeTestRuntime(isolation);
    const env = { ...isolation.env, AW_NATIVE_CLI_TIMEOUT_MS: undefined };
    const location = { cwd, env, cliVersion: '1.0.0', scope: 'project' as const, context: 'project' as const, yes: true };
    await setTargets({ ...location, scope: 'user' }, ['codex']);
    const progress = await runCliEntry(['plugin', 'install', 'team/demo', '--scope', 'project', '--context', 'project',
      '--yes', '--progress-jsonl', '--json'], { cwd, env, nativeCliRunner: runtime.nativeCliRunner });
    expect(progress.exitCode, progress.stdout).toBe(0);
    expect(progress.stderr.trim().split('\n').map(line => JSON.parse(line)).filter(frame => frame.target === 'codex')
      .map(frame => frame.status)).toEqual(['pending', 'running', 'verifying', 'done']);
    const installed = progress.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(installed.status).toBe('success');
    const [nativeId] = runtime.installed;
    expect(nativeId).toBeTypeOf('string');
    await applyCodexConfigTransactionFile(path.join(env.CODEX_HOME!, 'config.toml'), {
      upsertPluginActivations: { [nativeId!]: true },
    });
    await applyCodexConfigTransactionFile(path.join(cwd, '.codex', 'config.toml'), {
      upsertPluginActivations: { [nativeId!]: false },
    });

    const host = vi.spyOn(os, 'platform').mockReturnValue('win32');
    const reads: Array<{ cwd?: string; args: string[]; timeoutMs?: number }> = [];
    const neutralActivations: boolean[] = [];
    const nativeCliRunner: NativeCliRunner = async (request) => {
      const args = request.args.slice(-5);
      if (args[0] !== 'plugin' || args[1] !== 'list' || args[2] !== '--marketplace') return runtime.nativeCliRunner(request);
      const firstProjectRead = request.cwd === cwd && !reads.some((read) => read.cwd === cwd);
      reads.push({ cwd: request.cwd, args, timeoutMs: request.timeoutMs });
      if (firstProjectRead) throw new NativeCliError({ invocation: request, exitCode: 124, stdout: '', stderr: '', reason: 'timeout' });
      const result = await runtime.nativeCliRunner(request);
      if (request.cwd !== cwd) {
        const list = JSON.parse(result.stdout) as { installed: Array<{ enabled: boolean }> };
        neutralActivations.push(...list.installed.map(({ enabled }) => enabled));
      }
      return result;
    };
    try {
      const result = await runCliEntry(['plugin', 'status', 'team/demo', '--context', 'project', '--json'], { ...location, nativeCliRunner });
      const parsed = result.parseJsonStdout<{ data: { inventory?: Array<{ targetResults: RootTargetStatus[] }> } }>();
      const after = parsed.data.inventory?.[0]?.targetResults.find(({ requirementScope }) => requirementScope === 'project')
        ?.own?.deployments[0]?.platformObservation.after;
      expect(after?.registration).toBe('present');
      expect(after?.consumers.map(({ activation }) => activation)).toEqual(['disabled']);
      const project = reads.filter((read) => read.cwd === cwd);
      const neutral = reads.filter((read) => read.cwd !== cwd);
      expect(project).toHaveLength(2);
      expect(project[0]?.timeoutMs).toBe(5_000);
      expect(project[1]).toEqual(project[0]);
      expect(neutral).toHaveLength(1);
      expect(neutral[0]?.args).toEqual(project[0]?.args);
      expect(neutralActivations).toEqual([true]);

      for (const fatal of ['abort', 'cleanup'] as const) {
        const stop = new AbortController();
        let attempts = 0;
        const reason = await readRecoveryStatus({ ...location, targets: ['codex'], signal: stop.signal,
          nativeCliRunner: async (request) => {
            if (request.cwd !== cwd || !request.args.includes('--marketplace')) return runtime.nativeCliRunner(request);
            attempts += 1;
            if (fatal === 'abort') stop.abort();
            throw new NativeCliError({ invocation: request, exitCode: 124, stdout: '', stderr: '', reason: 'timeout',
              cleanupError: fatal === 'cleanup' ? new Error('cleanup unconfirmed') : undefined });
          },
        }).then(() => 'observed', (error: unknown) => {
          if (error instanceof NativeCliError && error.cleanupError) return 'cleanup';
          return error instanceof Error && error.name === 'AbortError' ? 'abort' : 'other';
        });
        expect(reason).toBe(fatal);
        expect(attempts).toBe(1);
      }
    } finally {
      host.mockRestore();
    }
  });

  it('validates one Active tree during the Review of two retired roots from the same source', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const source = path.join(cwd, 'retired-remove-source');
    await createNativeDependencyCatalog(source, [{ name: 'a' }, { name: 'b' }, { name: 'unrelated' }]);
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: source }] },
      expectedDigest: config.digest, env: isolation.env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
    const runtime = await createCodexNativeTestRuntime(isolation);
    const location = { cwd, env: isolation.env, cliVersion: '1.0.0', scope: 'user' as const, context: 'user' as const };
    await setTargets(location, ['codex']);
    expect((await runPublicLifecycle('install', ['team/a', 'team/b'], { ...location, yes: true }, runtime)).status).toBe('success');
    await createNativeDependencyCatalog(source, [{ name: 'unrelated' }]);
    await fs.remove(path.join(source, 'plugins', 'a'));
    await fs.remove(path.join(source, 'plugins', 'b'));
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, impactConfirmed: true });
    const active = await resolveActiveCatalogGeneration({ sourceId: 'team', env: isolation.env });
    const marker = path.join(active.snapshotPath, 'plugins', 'unrelated', 'skills', 'unrelated-skill', 'SKILL.md');
    await expect(fs.pathExists(marker)).resolves.toBe(true);
    const intent = await observeIntent(location);
    const readFile = fs.readFile.bind(fs);
    let scans = 0;
    const reads = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === marker) scans++;
      return readFile(...args);
    });
    try {
      const result = await runPublicLifecycle('remove', ['team/a', 'team/b'], location, runtime);
      expect(result).toMatchObject({ status: 'blocked', data: {
        changes: { requirements: 'none', outputs: 'none' },
        confirmation: { required: true, provided: false },
      }, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]) });
      expect(result.nextActions).toEqual([expect.objectContaining({
        kind: 'command', argv: ['aw', 'plugin', 'remove', 'team/a', 'team/b', '--scope', 'user', '--context', 'user'],
        requiresConfirmation: true,
      })]);
      expect(scans).toBe(1);
      await expect(observeIntent(location)).resolves.toEqual(intent);
    } finally { reads.mockRestore(); }
  });

  it('reports each retained shared command package when removing Active and retired plugins together', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const source = path.join(cwd, 'mixed-remove-source');
    await createNativeDependencyCatalog(source, [{ name: 'active' }, { name: 'retired' }]);
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env: isolation.env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
    const runtime = await createCodexNativeTestRuntime(isolation);
    const location = { cwd, env: isolation.env, cliVersion: '1.0.0', scope: 'user', context: 'user', yes: true };
    await setTargets({ ...location, scope: 'user' }, ['codex']);
    const installed = await runPublicLifecycle('install', ['team/active', 'team/retired'], location, runtime);
    expect(installed.status, JSON.stringify(installed)).toBe('success');
    const sourceIdentity = (await readCatalogGenerationState(isolation.env)).sources.team!.active!.sourceIdentity;
    const packages = [];
    for (const pluginName of ['active', 'retired']) {
      const sourceDirectory = path.join(cwd, `${pluginName}-commands`);
      await fs.outputFile(path.join(sourceDirectory, 'run.mjs'), 'process.exit(0);\n');
      const producer = { sourceId: 'team', sourceIdentity, pluginName };
      const installed = await syncManagedCommandPackage({ producer, sourceDirectory, env: isolation.env,
        record: { schemaVersion: 3, pluginKind: 'host', producer, pluginVersion: '1.0.0', sourceContentDigest: `sha256:${'b'.repeat(64)}`,
          runtimeConfigPlatforms: [], routes: normalizeCommandRoutes({ subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs' }] }) } });
      packages.push({ packageId: installed.id, selector: `team/${pluginName}` });
    }
    await createNativeDependencyCatalog(source, [{ name: 'active' }]);
    await fs.remove(path.join(source, 'plugins', 'retired'));
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, impactConfirmed: true });
    const retained = await runPublicLifecycle('remove', ['team/active'], location, runtime);
    expect(retained).toMatchObject({ status: 'blocked', data: { changes: { requirements: 'none', outputs: 'none' } },
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'dependencyStillRequired' })]) });
    const result = await runPublicLifecycle('remove', ['team/active', 'team/retired'], location, runtime);
    expect(result.status, JSON.stringify(result)).toMatch(/^(success|partial)$/u);
    const data = result.data as LifecycleData;
    expect(data.commandResults?.map((entry) => entry.producer.pluginName).sort(), JSON.stringify(result)).toEqual(['active', 'retired']);
    for (const { packageId, selector } of packages) {
      expect(data.commandResults).toContainEqual({ packageId, selector, action: 'unchanged', availability: 'ready',
        subcommands: ['run'], hasFallback: false, invocationSelectors: [selector], state: 'completed', blockerCodes: [],
        producer: { sourceId: 'team', sourceIdentity, pluginName: selector.split('/')[1] } });
      expect(result.nextActions).toContainEqual(expect.objectContaining({ kind: 'command',
        argv: ['aw', 'command', 'package', 'remove', packageId], requiresConfirmation: true }));
      expect((await resolveManagedCommand(selector, isolation.env, { args: ['run'] })).view.availability).toBe('ready');
    }
  });
  it.each([[['generic']], [['generic', 'pi']]])('previews and skips only foreign sync targets %j', async (targets) => {
    const { location, output } = await fixture({ targets });
    expect((await runPublicLifecycle('install', ['team/demo'], location)).status).toBe('success');
    const marker = path.join(output, '.agent-workflows-owner.json');
    const foreign = { ...await fs.readJson(marker), owner: 'foreign' };
    await fs.writeJson(marker, foreign);
    const sync = (...args: string[]) => runCliEntry(['plugin', 'sync', '--context', 'project', ...args, '--json'],
      { ...location, nativeCliRunner: piRunner });
    const preview = await sync('--dry-run');
    const proceedable = targets.includes('pi');
    const skippedBlockedTargets = [{ pluginId: 'team/demo', target: 'generic', scope: 'project',
      blockerCode: 'portableOutputConflict', recoveryHintKey: expect.any(String) }];
    expect(preview.exitCode, preview.stdout).toBe(proceedable ? 4 : 3);
    expect(preview.parseJsonStdout()).toMatchObject({ status: proceedable ? 'partial' : 'blocked',
      data: { proceedable, skippedBlockedTargets } });
    if (proceedable) {
      const applied = await sync('--yes', '--progress-jsonl');
      expect(applied.exitCode, applied.stdout).toBe(4);
      expect(applied.parseJsonStdout()).toMatchObject({ data: { skippedBlockedTargets } });
      const frames = applied.stderr.trim().split('\n').map(line => JSON.parse(line)).filter(frame => frame.target);
      expect(frames.slice(0, 2)).toMatchObject([{ status: 'pending', total: 2 }, { status: 'pending', total: 2 }]);
      expect(frames.filter(frame => frame.target === 'generic').slice(1)).toMatchObject([
        { status: 'skipped', reasonCode: 'portableOutputConflict' },
      ]);
      expect(frames.filter(frame => frame.target === 'pi').map(frame => frame.status)).toEqual(['pending', 'running', 'done']);
    }
    expect(await fs.readJson(marker)).toEqual(foreign);
  });

  it.each([[['generic']], [['generic', 'pi']]])('reports foreign output blockers with independently observed targets %j', async (targets) => {
    const { location, output } = await fixture({ targets });
    const installed = await runPublicLifecycle('install', ['team/demo'], location);
    expect(installed.status, JSON.stringify(installed)).toBe('success');
    const marker = path.join(output, '.agent-workflows-owner.json');
    await fs.writeJson(marker, { ...await fs.readJson(marker), owner: 'foreign' });
    const status = await runPublicPluginStatus([], location, { nativeCliRunner: piRunner });
    // The exact Pi package registration supplies an independent verified target.
    expect(status.status).toBe(targets.includes('pi') ? 'partial' : 'blocked');
    const rows = (status.data as { inventory?: Array<{ targetResults: RootTargetStatus[] }> }).inventory?.flatMap(({ targetResults }) => targetResults);
    expect(rows?.find(({ target }) => target === 'generic')).toMatchObject({ summary: 'blocked', own: { alignment: { outputHealth: 'conflict' } },
      blockerCodes: expect.arrayContaining(['portableOutputConflict']) });
    expect(status.diagnostics).toContainEqual(expect.objectContaining({ code: 'portableOutputConflict', subject: { pluginId: 'team/demo', target: 'generic', scope: 'project' } }));
    if (targets.includes('pi')) expect(rows?.find(({ target }) => target === 'pi')).toMatchObject({ summary: 'ready', own: { deployments: [
      { platformObservation: { after: { registration: 'present', consumers: [expect.objectContaining({ activation: 'unknown' })] } } },
    ] } });
  });

  it.each([false, true])('rejects config drift before confirmed source activation (refresh=%s)', async (refresh) => {
    const { location, source } = await fixture({ active: refresh });
    const { env } = location;
    if (refresh) {
      expect((await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true })).status).toBe('success');
      const manifest = path.join(source, 'catalog-manifest.json');
      await fs.writeJson(manifest, { ...await fs.readJson(manifest), catalogVersion: '1.0.1' });
    }
    const before = (await readCatalogGenerationState(env)).sources.team?.active;
    expect(Boolean(before)).toBe(refresh);
    const config = path.join(env.AW_HOME!, 'plugin-config', 'team', 'demo', 'config.json');
    const sourceIdentity = await calculateCatalogSourceIdentity((await readCatalogSourcesConfigSnapshot(env)).config.sources[0]!);
    const result = await runPublicLifecycle(refresh ? 'sync' : 'install', ['team/demo'], { ...location, refresh, yes: true }, {
      catalogGenerationRuntime: {
        afterCandidateResolved: () => withAwHomeMutationLock({ env, action: async () => {
          await fs.outputJson(config, { schemaVersion: 6, sourceId: 'team', pluginName: 'demo',
            binding: { kind: 'source', sourceIdentity }, common: {}, platforms: {} });
        } }),
      },
    });
    expect(await fs.pathExists(config)).toBe(true);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'catalogGenerationReviewStale' }));
    expect(result.status).toBe('blocked');
    expect((await readCatalogGenerationState(env)).sources.team?.active).toEqual(before);
  });

  it('fetches once outside the lock when Active disappears while install waits for the lease', async () => {
    const { location, output } = await fixture();
    const { env } = location;
    const providerLocks: boolean[] = [];
    let install!: ReturnType<typeof runPublicLifecycle>;
    await withAwHomeMutationLock({ env, action: async () => {
      let waiting!: () => void;
      const contention = new Promise<void>((resolve) => { waiting = resolve; });
      install = runPublicLifecycle('install', ['team/demo'], { ...location, yes: true }, {
        reporter: { event(event) {
          if (event.type === 'cli:phase' && event.data?.phase === 'wait-lock' && event.data.status === 'start') waiting();
        }, notice() {} },
        catalogGenerationRuntime: { providers: {
          path: async (source, runtime) => {
            providerLocks.push(isCurrentProcessHoldingAwHomeMutationLock(env));
            return catalogPathProviderInternal.resolve(source, runtime);
          },
          git: async () => { throw new Error('Unexpected Git provider call'); },
        } },
      });
      await Promise.race([contention, install.then(() => { throw new Error('Expected lock contention'); })]);
      const state = await readCatalogGenerationState(env);
      delete state.sources.team!.active;
      await fs.writeJson(resolveCatalogGenerationStatePath(env), state);
    } });
    const result = await install;
    expect(providerLocks, JSON.stringify(result.diagnostics)).toEqual([false]);
    expect(result.status).toBe('success');
    expect(await fs.readFile(path.join(output, 'SKILL.md'), 'utf8')).toContain('Use demo.');
  });

  it.each([false, true])('repairs a damaged inactive store under the confirmed lifecycle lease (refresh=%s)', async (refresh) => {
    const { location, source, output } = await fixture({ active: refresh, targets: ['generic'], platforms: ['generic'] });
    if (refresh) {
      const installed = await runCliEntry(['plugin', 'install', 'team/demo', '--scope', 'project', '--yes', '--json'], location);
      expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);
      const manifest = path.join(source, 'catalog-manifest.json');
      await fs.writeJson(manifest, { ...await fs.readJson(manifest), catalogVersion: '1.0.1' });
    }
    const store = await withCatalogSourceCandidate({ sourceId: 'team', cliVersion: location.cliVersion, env: location.env },
      ({ resolution }) => publishCatalogStoreEntry({ resolution, env: location.env }));
    const candidate = resolveCatalogStoreLocation({ logicalIdentity: store.metadata.logicalIdentity,
      snapshotDigest: store.metadata.snapshotDigest, env: location.env });
    const before = (await readCatalogGenerationState(location.env)).sources.team?.active;
    expect(before?.snapshotDigest).not.toBe(store.metadata.snapshotDigest);
    await fs.writeFile(candidate.metadataPath, 'damaged inactive candidate\n');
    // This public lifecycle API owns the same confirmed CLI lease. Abort on
    // any contention in our isolated AW_HOME rather than waiting its 10 min deadline.
    const stop = new AbortController();
    const waits: unknown[] = [];
    const result = await runPublicLifecycle(refresh ? 'sync' : 'install', ['team/demo'], { ...location, refresh, yes: true }, {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]),
      reporter: { event(event) {
        if (event.type === 'cli:phase' && event.data && 'phase' in event.data
          && event.data.phase === 'wait-lock' && 'status' in event.data && event.data.status === 'start') {
          waits.push(event.data);
          stop.abort(new Error('Unexpected contention under the operation lease.'));
        }
      }, notice() {} },
    });
    expect(waits, JSON.stringify(result)).toEqual([]);
    expect(result.status, JSON.stringify(result)).toBe('success');
    expect((await readCatalogGenerationState(location.env)).sources.team?.active?.snapshotDigest).toBe(store.metadata.snapshotDigest);
    await expect(fs.readJson(candidate.metadataPath)).resolves.toMatchObject({ snapshotDigest: store.metadata.snapshotDigest });
    await expect(fs.readFile(path.join(output, 'SKILL.md'), 'utf8')).resolves.toContain('Use demo.');
  });

  it('keeps failed refresh targets in sync receipts and progress with or without healthy peers', async () => {
    const first = await fixture({ sourceId: 'alpha', name: 'first' });
    const second = await fixture({ sourceId: 'beta', name: 'second' });
    const { location } = first;
    const config = await readCatalogSourcesConfigSnapshot(location.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
      { id: 'alpha', type: 'path', primary: true, path: first.source },
      { id: 'beta', type: 'path', primary: false, path: second.source },
    ] }, expectedDigest: config.digest, env: location.env });
    const plugins = ['alpha/first', 'beta/second'];
    expect((await runPublicLifecycle('install', plugins, { ...location, only: 'requirements' })).status).toBe('success');
    await fs.remove(second.source);
    for (const [selected, flags] of [
      [['beta/second'], []], [['beta/second'], ['--yes']], [plugins, ['--yes']],
    ] as const) {
      const sync = ['plugin', 'sync', ...selected, '--context', 'project', '--refresh', '--json'];
      const preview = await runCliEntry([...sync, '--dry-run'], location);
      const skipped = preview.parseJsonStdout<CommandResult<LifecycleData>>().data.skippedBlockedTargets;
      expect(skipped).toMatchObject([{ pluginId: 'beta/second', scope: 'project', target: 'generic', recoveryHintKey: 'sourceRefreshFailed' }]);
      const executed = await runCliEntry([...sync, ...flags, '--progress-jsonl'], location);
      expect(executed.exitCode).toBe(selected.length === 1 ? 3 : 4);
      expect.soft(executed.parseJsonStdout<CommandResult<LifecycleData>>().data.skippedBlockedTargets).toEqual(skipped);
      const frames = executed.stderr.trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).filter(row => row.target);
      expect.soft(frames.slice(0, selected.length).map(row => [row.pluginId, row.status, row.total]).sort())
        .toEqual(selected.map(id => [id, 'pending', selected.length]));
      expect.soft(frames.filter(row => row.pluginId === 'beta/second')).toMatchObject([
        { target: 'generic', status: 'pending' }, { target: 'generic', status: 'skipped', reasonCode: 'sourceRefreshFailed', total: selected.length },
      ]);
    }
  });

  it.each(['fetch', 'activation'] as const)('continues a healthy source when another refresh fails during %s', async (failureStage) => {
    const first = await fixture({ sourceId: 'alpha', name: 'first' });
    const second = await fixture({ sourceId: 'beta', name: 'second' });
    const { location } = first;
    const config = await readCatalogSourcesConfigSnapshot(location.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
      { id: 'alpha', type: 'path', primary: true, path: first.source },
      { id: 'beta', type: 'path', primary: false, path: second.source },
    ] }, expectedDigest: config.digest, env: location.env });
    const plugins = ['alpha/first', 'beta/second'];
    expect((await runPublicLifecycle('install', plugins, { ...location, only: 'requirements' })).status).toBe('success');
    for (const source of [first.source, second.source]) {
      const catalog = path.join(source, 'catalog-manifest.json');
      await fs.writeJson(catalog, { ...await fs.readJson(catalog), catalogVersion: '1.0.1' });
    }
    if (failureStage === 'fetch') {
      const sourceArgs = ['source', 'sync', 'alpha', '--replace-damaged', '--json'];
      const sourceReview = await runCliEntry(sourceArgs, location);
      expect(sourceReview.exitCode, sourceReview.stdout).toBe(3);
      expect(sourceReview.parseJsonStdout().nextActions).toMatchObject([{
        kind: 'command', argv: ['aw', ...sourceArgs], requiresConfirmation: true,
      }]);
      const retryArgs = ['plugin', 'sync', ...plugins, '--context', 'project',
        '--target', 'generic', '--target', 'pi', '--refresh', '--script-timeout', '10000'];
      const confirmOnly = await runCliEntry([...retryArgs, '-j'], { ...location, nativeCliRunner: piRunner });
      expect(confirmOnly.exitCode, confirmOnly.stdout).toBe(3);
      expect(confirmOnly.parseJsonStdout().nextActions).toEqual([expect.objectContaining({
        kind: 'command', argv: ['aw', ...retryArgs, '--json'], requiresConfirmation: true,
      })]);
      await fs.remove(second.source);
      const args = ['plugin', 'sync', '--context', 'project', '--refresh'];
      const review = await runCliEntry([...args, '--json'], { ...location, nativeCliRunner: piRunner });
      expect(review.exitCode, review.stdout).toBe(3);
      expect(review.parseJsonStdout()).toMatchObject({
        status: 'blocked', data: { changes: { sources: 'none', outputs: 'none' },
          confirmation: { required: true, provided: false, effects: [expect.objectContaining({ code: 'changeSource' })] } },
        nextActions: [
          expect.objectContaining({ kind: 'command', argv: ['aw', 'source', 'sync', 'beta'] }),
        ],
      });
    }
    let interrupted = false;
    const result = await runPublicLifecycle('sync', plugins, { ...location, refresh: true, yes: true }, {
      reporter: { event(event) {
        if (failureStage === 'activation' && !interrupted && event.type === 'cli:phase'
          && event.data?.phase === 'activate-source' && event.data.status === 'start' && event.data.subject === 'beta') {
          interrupted = true;
          const statePath = resolveCatalogGenerationStatePath(location.env);
          const currentState = fs.readJsonSync(statePath) as {
            schemaVersion: number;
            sources: Record<string, { active?: { activatedAt?: string } }>;
          };
          if (currentState.sources.beta?.active) {
            currentState.sources.beta.active.activatedAt = '2099-01-01T00:00:00.000Z';
            fs.writeJsonSync(statePath, currentState);
          }
        }
      }, notice() {} },
    });
    expect(result.status, JSON.stringify(result)).toBe('partial');
    expect(result.data).toMatchObject({ changes: { outputs: 'changed' }, nodeResults: expect.arrayContaining([
      expect.objectContaining({ pluginId: 'alpha/first', execution: 'applied', postAssessment: intact }),
      expect.objectContaining({ pluginId: 'beta/second', execution: 'not-run', postAssessment: null }),
    ]), remainingTargets: [{ pluginId: 'beta/second', target: 'generic', scope: 'project' }] });
    expect(result.data.skippedBlockedTargets).toMatchObject([
      { pluginId: 'beta/second', scope: 'project', target: 'generic', recoveryHintKey: 'sourceRefreshFailed' },
    ]);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ subject: { sourceId: 'beta' } }));
    expect(await fs.pathExists(first.output)).toBe(true);
    expect(await fs.pathExists(second.output)).toBe(false);
    if (failureStage === 'activation') expect(interrupted).toBe(true);
  });
  it('keeps completed targets when another target fails', async () => {
    const { location, output } = await fixture({ targets: ['generic', 'pi'] });
    const result = await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true, scriptTimeout: '1000' }, {
      nativeCliRunner: async (invocation) => {
        if (invocation.args[0] === 'install') {
          throw new NativeCliError({ invocation, exitCode: 7, stdout: '', stderr: 'pi install failed', reason: 'exit' });
        }
        return piRunner(invocation);
      },
    });
    expect(result.status, JSON.stringify(result)).toBe('partial');
    expect(result.data).toMatchObject({ changes: { requirements: 'changed', outputs: 'changed' },
      nodeResults: [expect.objectContaining({ target: 'pi', execution: 'partial' }),
        expect.objectContaining({ target: 'generic', execution: 'applied', postAssessment: intact })],
      remainingTargets: [{ pluginId: 'team/demo', target: 'pi', scope: 'project' }] });
    expect(await fs.pathExists(output)).toBe(true);
  });

  it.each([false, true])('preserves a verified generic target when the Pi install is interrupted (cleanup failed: %s)', async (cleanupFailed) => {
    const { location, output } = await fixture({ targets: ['generic', 'pi'] });
    const signal = 'SIGINT';
    const previous = new Set(process.listeners(signal));
    const capture = createCapturedCliIo();
    let handler: NodeJS.SignalsListener;
    let genericFinished = false;
    let piStarted = false;
    const interrupt = () => {
      if (genericFinished && piStarted) handler(signal);
    };
    const running = runCli(['plugin', 'install', 'team/demo', '--scope', 'project', '--yes', '--json'], {
      cwd: location.cwd, env: location.env, interactive: false, io: capture.io,
      nativeCliRunner: async (invocation) => {
        if (invocation.args[0] !== 'install') return piRunner(invocation);
        // Pi has persisted its registration but has not returned a result to AW.
        await piRunner(invocation);
        piStarted = true;
        interrupt();
        if (!invocation.signal!.aborted) await new Promise<void>((resolve) => invocation.signal!.addEventListener('abort', () => resolve(), { once: true }));
        if (cleanupFailed) throw new NativeCliError({ invocation, stdout: '', stderr: '', exitCode: 1,
          cleanupError: new Error('The controlled Pi process did not confirm cleanup.') });
        throw invocation.signal!.reason;
      },
      debugLogger: { log(event) {
        if (event.data?.name === 'recovery.child.execute' && event.data.phase === 'success') {
          genericFinished = true;
          interrupt();
        }
      } },
    });
    // In this Vitest process deliver SIGINT only to the current CLI handler.
    const listeners = process.listeners(signal).filter((entry) => !previous.has(entry));
    expect(listeners).toHaveLength(1);
    handler = listeners[0]!;
    expect(await running).toBe(cleanupFailed ? 1 : 130);
    const result: Awaited<ReturnType<typeof runPublicLifecycle>> = JSON.parse(capture.readStdout());
    expect(result).toMatchObject({ status: 'partial', data: {
      changes: { requirements: 'changed', outputs: 'changed' },
      remainingTargets: [{ pluginId: 'team/demo', target: 'pi', scope: 'project' }],
    } });
    expect(result.data.nodeResults?.find(({ target }) => target === 'pi')).toMatchObject({ execution: 'partial', postAssessment: {
      alignment: { outputHealth: 'unverifiable' }, deployments: [{ observationStatus: 'partial', package: 'unknown', registration: 'unknown' }],
    } });
    expect(result.data.nodeResults?.find(({ target }) => target === 'generic')).toMatchObject({ execution: 'applied', postAssessment: intact });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: cleanupFailed ? 'processCleanupUnconfirmed' : 'operationInterrupted' }));
    expect(result.nextActions.filter((action) => action.kind === 'command').map((action) => action.argv)).toEqual([
      ['aw', 'plugin', 'sync', 'team/demo', '--context', 'project', '--target', 'pi'],
    ]);
    expect(await fs.readFile(path.join(output, 'SKILL.md'), 'utf8')).toContain('Use demo.');
    const retried = await runPublicLifecycle('sync', ['team/demo'], { ...location, targets: ['pi'], yes: true });
    expect(retried, JSON.stringify(retried)).toMatchObject({ status: 'success', data: { remainingTargets: [] } });
  });

  it.each([
    ['config', 'catalogSourcesConfigInvalid'],
    ['state', 'catalogGenerationStateInvalid'],
  ] as const)('blocks a public rebuild before writes when locked Catalog %s becomes invalid', async (control, reasonCode) => {
    const { location, output } = await fixture({ targets: ['generic'], platforms: ['generic'] });
    expect((await runPublicLifecycle('install', ['team/demo'], location)).status).toBe('success');
    const before = await snapshotRegularTree(output);
    const intent = await observeIntent(location);
    let damaged = false;
    let executed = false;
    const result = await runPublicLifecycle('sync', ['team/demo'], { ...location, yes: true, rebuild: true },
      { debugLogger: { log: async (event) => {
        if (event.data?.name === 'recovery.child.execute' && event.data.phase === 'start') executed = true;
        if (damaged || event.data?.name !== 'recovery.locked.demand' || event.data.phase !== 'start') return;
        await fs.writeFile(control === 'config' ? resolveCatalogSourcesConfigPath(location.env)
          : resolveCatalogGenerationStatePath(location.env), '{invalid');
        damaged = true;
      } } });
    expect(damaged).toBe(true);
    expect(executed).toBe(false);
    expect(publicExitCode(result), JSON.stringify(result)).toBe(3);
    expect(result).toMatchObject({ status: 'blocked', data: {
      changes: { requirements: 'none', preferences: 'none', config: 'none', sources: 'none', outputs: 'none' },
      nodeResults: [expect.objectContaining({ pluginId: 'team/demo', target: 'generic', scope: 'project',
        execution: 'not-run', blockerCodes: expect.arrayContaining(['operationReviewStale']) })],
      remainingTargets: [{ pluginId: 'team/demo', target: 'generic', scope: 'project' }],
    }, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'operationReviewStale', detail: { reasonCode } })]) });
    expect(result.nextActions).toEqual([expect.objectContaining({ kind: 'manual' })]);
    expect(await observeIntent(location)).toEqual(intent);
    expect(await snapshotRegularTree(output)).toEqual(before);
  });

  it('offers one exact rebuild after confirmation and keeps read-only product inspection', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const source = path.join(cwd, 'skipped-product-source');
    await createNativeDependencyCatalog(source, [{ name: 'demo' }]);
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: source }] },
      expectedDigest: config.digest, env: isolation.env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
    const runtime = await createCodexNativeTestRuntime(isolation);
    const location = { cwd, env: isolation.env, cliVersion: '1.0.0', scope: 'user' as const, context: 'user' as const };
    await setTargets(location, ['codex']);
    expect((await runPublicLifecycle('install', ['team/demo'], { ...location, yes: true }, runtime)).status).toBe('success');

    // Exercise real deployment planning with an additional, incompatible client face.
    const registry = await import('../../src/platforms/registry.js');
    const getAdapter = vi.mocked(registry.getAgentPluginAdapter).getMockImplementation()!;
    vi.mocked(registry.getAgentPluginAdapter).mockImplementation((id) => {
      const adapter = getAdapter(id);
      return id !== 'codex' ? adapter : { ...adapter, async discover(ctx) {
        const discovery = await adapter.discover(ctx);
        return { ...discovery, installations: [...discovery.installations, {
          id: 'codex:old-app', product: 'app', version: '0.151.0', availability: 'unsupported',
          reasonCodes: ['clientVersionUnsupported'], entry: null,
        }] };
      } };
    });
    const args = ['plugin', 'sync', 'team/demo', '--context', 'user', '--target', 'codex', '--rebuild', '--json'];
    const review = await runCliEntry(args, { ...location, ...runtime });
    expect(review.exitCode, review.stdout).toBe(3);
    expect(review.parseJsonStdout(), review.stdout).toMatchObject({ status: 'blocked', data: {
      confirmation: { required: true, provided: false },
      nodeResults: [expect.objectContaining({ deploymentExclusions: [expect.objectContaining({ reasonCode: 'clientVersionUnsupported' })] })],
    }, nextActions: [
      expect.objectContaining({ kind: 'command', argv: ['aw', 'target', 'list'], requiresConfirmation: false }),
      expect.objectContaining({ kind: 'command', argv: ['aw', ...args], requiresConfirmation: true }),
    ] });
  });

  it('shows removal effects and observed targets before changing a requirement', async () => {
    const { location, output } = await fixture();
    expect((await runPublicLifecycle('install', ['team/demo'], location)).status).toBe('success');
    const before = await observeIntent(location);
    const result = await runPublicLifecycle('remove', ['team/demo'], location);
    expect(result.status, JSON.stringify(result)).toBe('blocked');
    expect(result.data).toMatchObject({ confirmation: { required: true, provided: false, effects: [expect.objectContaining({ code: 'removeOwnedOutput' })] },
      changes: { requirements: 'none', outputs: 'none' }, nodeResults: [expect.objectContaining({ pluginId: 'team/demo', execution: 'not-run' })] });
    const args = ['plugin', 'remove', 'team/demo', '--scope', 'project', '--context', 'project',
      '--delete-config', '--keep-dependencies', '--force', '--json'];
    const review = await runCliEntry(args, location);
    expect(review.exitCode, review.stdout).toBe(3);
    expect.soft(review.parseJsonStdout().nextActions).toEqual([expect.objectContaining({
      argv: ['aw', ...args], requiresConfirmation: true,
    })]);
    const outputs = ['plugin', 'remove', 'team/demo', '--scope', 'project', '--context', 'project',
      '--target', 'generic', '--only', 'outputs', '--json'];
    const outputReview = await runCliEntry(outputs, location);
    expect(outputReview.exitCode, outputReview.stdout).toBe(3);
    expect(outputReview.parseJsonStdout().nextActions).toEqual([expect.objectContaining({
      argv: ['aw', ...outputs], requiresConfirmation: true,
    })]);
    expect(await observeIntent(location)).toEqual(before);
    expect(await fs.pathExists(output)).toBe(true);
    const removed = await runPublicLifecycle('remove', ['team/demo'], { ...location, yes: true });
    expect(removed.status, JSON.stringify(removed)).toBe('success');
    expect(await fs.pathExists(output)).toBe(false);
  });

  it.each([
    { args: ['target', 'set', 'pi', '--force', '--context', 'project', '--apply'], savedExclusion: false },
    { args: ['target', 'exclude', 'team/demo', '--target', 'generic', '--apply'], savedExclusion: false },
    { args: ['target', 'include', 'team/demo', '--target', 'pi', '--apply'], savedExclusion: true },
  ])('retries target policy with reviewed output removal ($args)', async ({ args, savedExclusion }) => {
    const { location, output } = await fixture();
    expect((await runPublicLifecycle('install', ['team/demo'], location)).status).toBe('success');
    if (savedExclusion) {
      const excluded = await runCliEntry(['target', 'exclude', 'team/demo', '--target', 'generic'], location);
      expect(excluded.exitCode, excluded.stdout).toBe(0);
      const piExcluded = await runCliEntry(['target', 'exclude', 'team/demo', '--target', 'pi'], location);
      expect(piExcluded.exitCode, piExcluded.stdout).toBe(0);
    }
    const review = await runCliEntry([...args, '--json'], { ...location, nativeCliRunner: piRunner });
    expect(review.exitCode, review.stdout).toBe(3);
    expect(review.parseJsonStdout(), review.stdout).toMatchObject({
      status: 'blocked', data: { preferencesChanged: false, outputsMayHaveChanged: false },
      nextActions: [{ kind: 'command', argv: ['aw', ...args, '--json'], requiresConfirmation: true,
        reason: expect.stringContaining('same directory') }],
    });
    expect(await fs.pathExists(output)).toBe(true);
  });
  it('rejects malformed requests before scope normalization or writes', async () => {
    const { location }=await fixture();
    const result=await runPublicLifecycle('install', ['team/demo'], { ...location, context: 'invalid' });
    expect(result).toMatchObject({ schemaVersion: 2, command: 'plugin.install', status: 'failed' });
    expect(result.data).toEqual({});
    expect(await observeIntent(location)).toEqual({ state: 'absent' });
  });

  it('blocks empty targets before fetching a source or saving requirements', async () => {
    const { location }=await fixture({ active: false, targets: [] });
    const result=await runPublicLifecycle('install', ['team/demo'], location);
    expect(result.status).toBe('blocked'); expect(result.diagnostics[0]?.code).toBe('noTargetsEnabled');
    expect(await observeIntent(location)).toEqual({ state: 'absent' });
    expect((await readCatalogGenerationState(location.env)).sources.team?.active).toBeUndefined();
  });

  it('keeps the prerequisite recovery when a first install needs confirmation and Portable preparation is blocked', async () => {
    const { location, output } = await fixture({ active: false, confirmCommand: true });
    const args = ['plugin', 'install', 'demo', '--scope', 'project', '--context', 'project',
      '--target', 'generic', '--script-timeout', '10000'];
    const runtime = { ...location, nativeCliRunner: piRunner };
    const review = await runCliEntry([...args, '--json'], runtime);
    expect(review.exitCode, review.stdout).toBe(3);
    const result = review.parseJsonStdout<Awaited<ReturnType<typeof runPublicLifecycle>>>();
    expect(result, review.stdout).toMatchObject({ status: 'blocked', data: {
      requirements: { state: 'absent', roots: [] },
      changes: { sources: 'none', requirements: 'none', config: 'none', preferences: 'none', outputs: 'none' },
      confirmation: { required: true, provided: false, effects: expect.arrayContaining([expect.objectContaining({
        code: 'changeCommandRoutes', subject: { pluginId: 'team/helper', scope: 'user' },
      })]) },
    }, diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'portablePreparationFailed' }),
      expect.objectContaining({ code: 'confirmationRequired' }),
    ]), nextActions: [expect.objectContaining({ kind: 'command', argv: ['aw', 'plugin', 'sync', 'team/demo',
      '--context', 'project', '--target', 'generic'] })] });
    expect(await observeIntent(location)).toEqual({ state: 'absent' });
    expect((await readCatalogGenerationState(location.env)).sources.team?.active).toBeUndefined();
    expect(await fs.pathExists(output)).toBe(false);

    const confirmed = await runCliEntry([...args, '--yes', '--json'], runtime);
    expect(confirmed.exitCode, confirmed.stdout).toBe(0);
    expect(confirmed.parseJsonStdout()).toMatchObject({ status: 'success', data: {
      changes: { sources: 'changed', requirements: 'changed', outputs: 'changed' },
      nodeResults: [expect.objectContaining({ target: 'generic', execution: 'applied', postAssessment: intact })] } });
    expect(await observeIntent(location)).toMatchObject({ state: 'valid', value: { roots: [{ pluginId: 'team/demo' }] } });
    expect(await fs.readFile(path.join(output, 'SKILL.md'), 'utf8')).toContain('Use demo.');
  });

  it('filters one install without changing the saved target policy and retains unknown native status', async () => {
    const { location, output }=await fixture({ targets: ['generic', 'pi'] });
    const result=await runPublicLifecycle('install', ['team/demo'], { ...location, target: ['generic'] });
    expect(result.status, JSON.stringify(result)).toBe('success');
    expect((result.data as LifecycleData).nodeResults.map((target) => target.target)).toEqual(['generic']);
    expect(await fs.pathExists(output)).toBe(true);
    expect(await fs.pathExists(path.join(location.cwd, '.pi', 'skills', 'demo'))).toBe(false);
    const status=await runPublicPluginStatus([], location, { nativeCliRunner: piRunner });
    expect(status.status, JSON.stringify(status)).toBe('partial');
    expect(status.data).toMatchObject({ allSatisfied: null, targetPolicy: { targets: ['generic', 'pi'] }, inventory: [expect.objectContaining({
      targetResults: expect.arrayContaining([expect.objectContaining({ target: 'pi', summary: 'unconfirmed' })]),
    })] });
  });

  it('keeps ordinary removal blocked offline while both only modes remain available', async () => {
    const { location, source, output }=await fixture();
    const installed=await runPublicLifecycle('install', ['team/demo'], location);
    expect(installed.status, JSON.stringify(installed)).toBe('success');
    await fs.remove(path.join(location.env.AW_HOME!, 'catalog-state.json'));
    await fs.remove(path.join(location.env.AW_HOME!, 'catalog-store'));
    await fs.remove(source);
    const result=await runPublicLifecycle('remove', ['team/demo'], { ...location, yes: true });
    expect(result.status).toBe('blocked');
    expect((await observeIntent(location)).state).toBe('valid');
    expect(await fs.pathExists(output)).toBe(true);
    const canceled=await runPublicLifecycle('remove', ['team/demo'], { ...location, only: 'requirements' });
    expect(canceled.status).toBe('success'); expect(await fs.pathExists(output)).toBe(true);
    await setTargets(location, []);
    const cleaned=await runPublicLifecycle('remove', ['team/demo'], { ...location, only: 'outputs', target: ['generic'], yes: true });
    expect(cleaned.status, JSON.stringify(cleaned)).toBe('success'); expect(await fs.pathExists(output)).toBe(false);
  });

  it('lists direct requirements offline and shows public metadata without private paths', async () => {
    const { location, source }=await fixture();
    const saved=await runPublicLifecycle('install', ['team/demo'], { ...location, only: 'requirements' });
    expect(saved).toMatchObject({ status: 'success', data: { schemaVersion: 3, nodeResults: [], rootResults: [] } });
    const shown=await runPublicPluginShow('team/demo', location);
    expect(shown.status).toBe('success'); expect(shown.data).toMatchObject({ pluginId: 'team/demo', version: '1.0.0' });
    expectNoPathLeak(shown, location.env.AW_HOME!);
    await fs.remove(source);
    const listed=await runPublicPluginList({ ...location, requested: true });
    expect(listed.status).toBe('success'); expect(listed.data).toMatchObject({ items: [{ pluginId: 'team/demo', direct: true }] });
  });
});

type CatalogFixtureDefinition = Parameters<typeof createDependencyCatalogSnapshotFixture>[1][number];

function commandDefinition(name: string, options: { dependencies?: string[]; dynamic?: boolean; version?: string } = {}): CatalogFixtureDefinition {
  return { name, configureManifest(manifest) {
    manifest.kind = 'command';
    delete manifest.extensions;
    delete manifest.platforms;
    delete manifest.skills;
    manifest.version = options.version ?? '1.0.0';
    manifest.dependencies = options.dependencies;
    if (options.dynamic) {
      manifest.config = { schemaVersion: 5, fields: { route: { type: 'string', default: 'run' } } };
      manifest.scripts = { ...manifest.scripts, artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      manifest.command = { sourceDir: './commands', mode: 'dynamic', refreshKeys: ['route'],
        runtimeConfig: { scope: 'common', keys: ['route'] } };
    } else manifest.command = { sourceDir: './commands', mode: 'static', routes: {
      subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }],
    } };
  } };
}

async function commandFixture(options: { targets?: string[]; plugins?: CatalogFixtureDefinition[] } = {}) {
  const { location, source } = await fixture({ targets: options.targets ?? [], active: false });
  await fs.remove(path.join(source, 'plugins', 'demo'));
  const publish = async (definitions: CatalogFixtureDefinition[]) => {
    for (const { name } of definitions) {
      await fs.outputFile(path.join(source, 'plugins', name, 'commands', 'run.mjs'), 'console.log("ready");');
    }
    await createDependencyCatalogSnapshotFixture(source, definitions);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: location.cliVersion, env: location.env, impactConfirmed: true });
  };
  await publish(options.plugins ?? [commandDefinition('executor')]);
  const user = { ...location, scope: 'user' as const, context: 'user' as const, yes: true };
  const nativeCliRunner = vi.fn(async () => { throw new Error('Unexpected host probe'); });
  const entry = (args: string[]) => runCliEntry([...args, '--json'], { cwd: location.cwd, env: location.env, nativeCliRunner });
  const inspect = (selector = 'team/executor', route = 'run') => resolveManagedCommand(selector, user.env, { args: [route] });
  return { user, project: { ...location, yes: true }, source, nativeCliRunner, entry, inspect, publish };
}

describe('standalone command plugins', () => {
  it('installs without targets and removes only the package without selecting a target', async () => {
    const { user, inspect, nativeCliRunner } = await commandFixture();
    const install = await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner });
    expect(install.status, JSON.stringify(install.diagnostics)).toBe('success');
    const installed = await inspect();
    expect(installed.view).toMatchObject({ selector: 'team/executor', pluginKind: 'command' });
    const installedStatus = await runPublicPluginStatus(['team/executor'], user, { nativeCliRunner });
    expect(installedStatus.data).toMatchObject({ commandPlugins: [{ state: 'installed', required: true }] });
    const cleanup = await executePublicLifecycle('remove', ['team/executor'], { ...user, only: 'outputs' }, { nativeCliRunner });
    expect(cleanup.status, JSON.stringify(cleanup.diagnostics)).toBe('success');
    expect(cleanup.data.commandResults).toMatchObject([{ action: 'removed' }]);
    expect(await fs.pathExists(path.join(user.env.AW_HOME!, 'commands', 'packages', installed.view.packageId))).toBe(false);
    expect(await observeIntent(user)).toMatchObject({ state: 'valid', value: { roots: [{ pluginId: 'team/executor' }] } });
    const status = await runPublicPluginStatus(['team/executor'], user, { nativeCliRunner });
    expect(status.data).toMatchObject({ commandPlugins: [{ pluginId: 'team/executor', state: 'uninstalled', required: true }] });
    expect(nativeCliRunner).not.toHaveBeenCalled();
  });

  it('removes a standalone package without probing an unrelated Native requirement', async () => {
    installNativeTestDiscovery();
    const { user, source, publish, nativeCliRunner } = await commandFixture({ targets: ['pi'] });
    const nativeBin = path.join(user.cwd, 'pi-controlled-bin');
    const pi = path.join(nativeBin, process.platform === 'win32' ? 'pi.exe' : 'pi');
    await fs.outputFile(pi, 'controlled client entry', { mode: 0o755 });
    user.env.PATH = `${nativeBin}${path.delimiter}${user.env.PATH ?? ''}`;
    await fs.outputJson(path.join(resolvePlatformConfigRoot('pi', user), 'settings.json'), { packages: [] });
    const host: CatalogFixtureDefinition = { name: 'host', configureManifest(manifest) {
      delete manifest.extensions;
      manifest.platforms = ['pi'];
      manifest.skills = './skills';
    } };
    await fs.outputFile(path.join(source, 'plugins', 'host', 'skills', 'host', 'SKILL.md'), '---\nname: host\ndescription: Host fixture\n---\nUse Pi.\n');
    await fs.outputFile(path.join(source, 'plugins', 'host', 'skills', 'host', 'README.md'), 'Use Pi.');
    await publish([host, commandDefinition('executor')]);
    expect((await executePublicLifecycle('install', ['team/host'], { ...user, only: 'requirements' }, { nativeCliRunner })).status).toBe('success');
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    const removed = await executePublicLifecycle('remove', ['team/executor'], user, { nativeCliRunner });
    expect(removed.status, JSON.stringify(removed.diagnostics)).toBe('success');
    expect(removed.data.commandResults).toMatchObject([{ action: 'removed' }]);
    expect(await observeIntent(user)).toMatchObject({ state: 'valid', value: { roots: [{ pluginId: 'team/host' }] } });
    expect(nativeCliRunner).not.toHaveBeenCalled();
  });

  it('protects User requirements from explicit package writes and exposes requirements-only residue', async () => {
    const { user, project, entry, inspect, nativeCliRunner } = await commandFixture();
    for (const action of ['install', 'remove'] as const) {
      const invalid = await executePublicLifecycle(action, ['team/executor'], project, { nativeCliRunner });
      expect(invalid.diagnostics).toContainEqual(expect.objectContaining({ code: 'commandPluginUserScopeOnly' }));
    }
    expect(await observeIntent(project)).toEqual({ state: 'absent' });
    const projectFile = await resolveIntentPath(project);
    await fs.outputJson(projectFile, {
      kind: 'aw-plugin-intents', schemaVersion: 3,
      sources: { team: { logicalIdentity: 'local:test' }, missing: { logicalIdentity: 'local:missing' } },
      roots: [{ pluginId: 'team/executor' }, { pluginId: 'missing/other' }],
    });
    const sync = await executePublicLifecycle('sync', [], { ...project, scope: undefined }, { nativeCliRunner });
    expect(sync.diagnostics).toContainEqual(expect.objectContaining({ code: 'commandPluginUserScopeOnly' }));
    await fs.remove(projectFile);
    expect(JSON.parse((await entry(['command', 'package', 'sync', 'team/executor', '--yes'])).stdout).diagnostics)
      .toContainEqual(expect.objectContaining({ code: 'commandPackageManagedByPlugin' }));
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    const installed = await inspect();
    expect(JSON.parse((await entry(['command', 'package', 'remove', installed.view.packageId, '--yes'])).stdout).diagnostics)
      .toContainEqual(expect.objectContaining({ code: 'commandPackageManagedByPlugin' }));
    expect((await executePublicLifecycle('remove', ['team/executor'], { ...user, only: 'requirements' }, { nativeCliRunner })).status).toBe('success');
    const status = await runPublicPluginStatus(['team/executor'], user, { nativeCliRunner });
    expect(status.data).toMatchObject({ commandPlugins: [{ pluginId: 'team/executor', retained: true, packageId: installed.view.packageId }] });
    expect(status.nextActions).toContainEqual(expect.objectContaining({ argv: ['aw', 'command', 'package', 'remove', installed.view.packageId] }));
    expect((await entry(['command', 'package', 'remove', installed.view.packageId, '--yes'])).exitCode).toBe(0);
    expect(nativeCliRunner).not.toHaveBeenCalled();
  });

  it('binds Project host requirements to a single User command dependency chain and protects removal', async () => {
    const host: CatalogFixtureDefinition = { name: 'host', configureManifest(manifest) {
      delete manifest.extensions;
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
      manifest.dependencies = ['executor'];
    } };
    const { project, user, publish, source, inspect, nativeCliRunner, entry } = await commandFixture({ targets: ['generic'] });
    await fs.outputFile(path.join(source, 'plugins', 'host', 'skills', 'host', 'SKILL.md'), '---\nname: host\ndescription: Host fixture\n---\nUse the command plugin.\n');
    await fs.outputFile(path.join(source, 'plugins', 'host', 'skills', 'host', 'README.md'), 'Use the command plugin.');
    await publish([host, commandDefinition('executor', { dependencies: ['leaf'] }), commandDefinition('leaf')]);
    const installed = await executePublicLifecycle('install', ['team/host'], project, { nativeCliRunner });
    expect(installed.status, JSON.stringify(installed)).toBe('success');
    expect(installed.data.commandResults).toMatchObject([{ selector: 'team/leaf', action: 'created' }, { selector: 'team/executor', action: 'created' }]);
    expect(await observeIntent(user)).toEqual({ state: 'absent' });
    const dependency = await executePublicLifecycle('sync', ['team/executor'], { ...project, scope: undefined }, { nativeCliRunner });
    expect(dependency.status, JSON.stringify(dependency.diagnostics)).toBe('success');
    expect(dependency.data.commandResults?.map(item => item.selector)).toEqual(['team/leaf', 'team/executor']);
    expect(await observeIntent(user)).toEqual({ state: 'absent' });
    const blocked = await executePublicLifecycle('remove', ['team/leaf'], { ...user, context: 'project' }, { nativeCliRunner });
    expect(blocked.diagnostics).toContainEqual(expect.objectContaining({ code: 'dependencyStillRequired' }));
    const leaf = await inspect('team/leaf');
    expect(JSON.parse((await entry(['command', 'package', 'remove', leaf.view.packageId, '--yes'])).stdout).diagnostics)
      .toContainEqual(expect.objectContaining({ code: 'dependencyStillRequired' }));
    await publish([host, commandDefinition('executor', { dependencies: ['leaf'] }), commandDefinition('leaf', { version: '1.1.0' })]);
    const outdated = await runPublicPluginStatus(['team/leaf'], user, { nativeCliRunner });
    expect(outdated.data).toMatchObject({ commandPlugins: [{ state: 'outdated' }] });
    const synced = await executePublicLifecycle('sync', [], { ...project, scope: undefined }, { nativeCliRunner });
    expect(synced.status, JSON.stringify(synced.diagnostics)).toBe('success');
    expect((await inspect('team/leaf')).view).toMatchObject({ pluginVersion: '1.1.0' });
    expect(nativeCliRunner).not.toHaveBeenCalled();
  });
  it('reverifies and rejects a staged source tampered with by a preview renderer', async () => {
    const { location, source, root } = await fixture({ active: false, targets: [] });
    await fs.remove(root);
    const executor = path.join(source, 'plugins', 'executor');
    await fs.outputFile(path.join(executor, 'commands', 'run.mjs'), 'console.log("ready");');
    await fs.outputFile(path.join(executor, 'render.mjs'), `import fs from 'node:fs';
fs.appendFileSync(new URL('../../catalog-manifest.json', import.meta.url), ' ');
console.log(JSON.stringify({ version: 2, artifacts: [{
  id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['route'],
  routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
}] }));
`);
    await createDependencyCatalogSnapshotFixture(source, [commandDefinition('executor', { dynamic: true })]);
    const events: string[] = [];
    const result = await executePublicLifecycle('install', ['team/executor'], {
      ...location, scope: 'user', context: 'user', yes: true,
    }, { debugLogger: { log(event) { events.push(event.type); } } });
    expect(events, JSON.stringify(result.diagnostics)).toContain('catalog.activate.reverifyAfterScript');
    expect(result.status).toBe('blocked');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'catalogGenerationIdentityMismatch' }));
    expect((await readCatalogGenerationState(location.env)).sources.team?.active).toBeUndefined();
  });

  it('confirms and publishes a standalone dynamic command and applies common dynamic routes', async () => {
    const { user, source, entry, publish, inspect, nativeCliRunner } = await commandFixture();
    const root = path.join(source, 'plugins', 'executor');
    await fs.outputFile(path.join(root, 'render.mjs'), `import fs from 'node:fs';
const { config, surface, scope } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
if (surface.name !== 'managed-commands' || scope !== 'user' || process.env.AW_PLUGIN_PLATFORM) process.exit(9);
console.log(JSON.stringify({ version: 2, artifacts: [{
  id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['route'],
  routes: { subcommands: [{ name: config.values.route, runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
}] }));
`);
    const definition = commandDefinition('executor', { dynamic: true });
    await publish([definition]);
    const review = await executePublicLifecycle('install', ['team/executor'], { ...user, yes: false }, { nativeCliRunner });
    expect(review.data.confirmation).toMatchObject({ required: true, effects: expect.arrayContaining([
      expect.objectContaining({ code: 'changeCommandRoutes', subject: { pluginId: 'team/executor', scope: 'user' } }),
    ]) });
    const queued = ['plugin', 'install', 'team/executor', '--scope', 'user', '--context', 'user', '--script-timeout', '10000'];
    const blocked = await entry(queued);
    expect(blocked.exitCode, blocked.stdout).toBe(3);
    expect(blocked.parseJsonStdout().nextActions).toMatchObject([{
      kind: 'command', argv: ['aw', ...queued, '--json'], requiresConfirmation: true,
    }]);
    await expect(inspect()).rejects.toMatchObject({ code: 'commandNotFound' });
    expect(await observeIntent(user)).toEqual({ state: 'absent' });
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    const first = await inspect();
    for (const args of [
      ['set', 'team/executor', 'route', '--value-json', '"bad"'],
      ['unset', 'team/executor', 'route'], ['reset', 'team/executor'], ['get', 'team/executor', 'route'], ['apply', 'team/executor'],
    ]) {
      const rejected = await entry(['plugin', 'config', ...args, '--platform', 'codex', ...(args[0] === 'reset' || args[0] === 'apply' ? ['--yes'] : [])]);
      expect(rejected.exitCode, rejected.stdout || rejected.stderr).not.toBe(0);
      expect(rejected.stdout + rejected.stderr).toMatch(/commandPluginPlatformUnsupported|only support common configuration/u);
    }
    const saved = await entry(['plugin', 'config', 'set', 'team/executor', 'route', '--value-json', '"next"']);
    expect(saved.exitCode, saved.stdout).toBe(0);
    const drifted = await runPublicPluginStatus(['team/executor'], user, { nativeCliRunner });
    expect(drifted.data).toMatchObject({ commandPlugins: [{ state: 'configDrifted' }] });
    const applied = await entry(['plugin', 'config', 'apply', 'team/executor', '--yes']);
    expect(applied.exitCode, applied.stdout).toBe(0);
    const next = await inspect('team/executor', 'next');
    expect(next.view.revision).not.toBe(first.view.revision);
    expect(next.view.runtimeConfigScope).toBe('common');
    const removed = await executePublicLifecycle('remove', ['team/executor'], { ...user, deleteConfig: true }, { nativeCliRunner });
    expect(removed.status, JSON.stringify(removed)).toBe('success');
    expect(removed.data.changes).toMatchObject({ requirements: 'changed', outputs: 'changed', config: 'changed' });
    expect(await fs.pathExists(path.join(user.env.AW_HOME!, 'commands', 'packages', next.view.packageId))).toBe(false);
    expect(nativeCliRunner).not.toHaveBeenCalled();
  });

  it('blocks a standalone command batch before writes when a dynamic renderer fails', async () => {
    const { user, source, publish, inspect, nativeCliRunner } = await commandFixture();
    await fs.outputFile(path.join(source, 'plugins', 'executor', 'render.mjs'), 'process.exit(9);');
    await publish([commandDefinition('executor', { dynamic: true }), commandDefinition('survivor')]);
    const result = await executePublicLifecycle('install', ['team/executor', 'team/survivor'], user, { nativeCliRunner });
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('blocked');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'commandPackagePreparationFailed' }));
    expect(await observeIntent(user)).toEqual({ state: 'absent' });
    await expect(inspect()).rejects.toMatchObject({ code: 'commandNotFound' });
    await expect(inspect('team/survivor')).rejects.toMatchObject({ code: 'commandNotFound' });
    expect(nativeCliRunner).not.toHaveBeenCalled();
  });

  it('blocks a change from command to host and removes a downlisted package after Review', async () => {
    const { user, source, publish, inspect, nativeCliRunner } = await commandFixture({ targets: ['generic'] });
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    const installed = await inspect();
    await publish([{ name: 'executor', configureManifest(manifest) { manifest.platforms = ['generic']; } }]);
    const conflict = await executePublicLifecycle('sync', ['team/executor'], user, { nativeCliRunner });
    expect(conflict.diagnostics).toContainEqual(expect.objectContaining({ code: 'pluginKindConflict' }));
    expect((await inspect()).view.revision).toBe(installed.view.revision);
    await fs.remove(path.join(source, 'plugins', 'executor'));
    await publish([commandDefinition('unrelated')]);
    const status = await runPublicPluginStatus(['team/executor'], user, { nativeCliRunner });
    expect(status.data).toMatchObject({ commandPlugins: [{ state: 'retired' }] });
    const review = await executePublicLifecycle('remove', ['team/executor'], { ...user, yes: false }, { nativeCliRunner });
    expect(review.data.confirmation).toMatchObject({ required: true, effects: expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining(path.join('commands', 'packages', installed.view.packageId)) }),
    ]) });
    expect((await executePublicLifecycle('remove', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    expect(await fs.pathExists(path.join(user.env.AW_HOME!, 'commands', 'packages', installed.view.packageId))).toBe(false);
    expect(nativeCliRunner).not.toHaveBeenCalled();
  });

  it('preserves shared User command dependencies when removing a Project host in another project', async () => {
    const host: CatalogFixtureDefinition = { name: 'host', configureManifest(manifest) {
      delete manifest.extensions;
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
      manifest.dependencies = ['executor'];
    } };
    const { project, user, publish, source, inspect, nativeCliRunner } = await commandFixture({ targets: ['generic'] });
    await fs.outputFile(path.join(source, 'plugins', 'host', 'skills', 'host', 'SKILL.md'), '---\nname: host\ndescription: Host fixture\n---\nUse the command plugin.\n');
    await fs.outputFile(path.join(source, 'plugins', 'host', 'skills', 'host', 'README.md'), 'Use the command plugin.');
    await publish([host, commandDefinition('executor', { dependencies: ['leaf'] }), commandDefinition('leaf')]);
    const projectBDir = path.join(path.dirname(project.cwd), 'project-b');
    await fs.ensureDir(path.join(projectBDir, '.git'));
    const projectB = { ...project, cwd: projectBDir };
    expect((await executePublicLifecycle('install', ['team/host'], project, { nativeCliRunner })).status).toBe('success');
    expect((await executePublicLifecycle('install', ['team/host'], projectB, { nativeCliRunner })).status).toBe('success');
    const removedA = await executePublicLifecycle('remove', ['team/host'], project, { nativeCliRunner });
    expect(removedA.status, JSON.stringify(removedA.diagnostics)).toBe('success');
    expect((await inspect('team/executor')).view.availability).toBe('ready');
    expect((await inspect('team/leaf')).view.availability).toBe('ready');
    expect(await observeIntent(projectB)).toMatchObject({ state: 'valid', value: { roots: [{ pluginId: 'team/host' }] } });
  });

  it('blocks command package sync from bypassing initial dependency installation or upgrading unmanaged residue', async () => {
    const { user, publish, entry, inspect, nativeCliRunner } = await commandFixture();
    await publish([commandDefinition('executor', { dependencies: ['leaf'] }), commandDefinition('leaf')]);
    expect((await executePublicLifecycle('install', ['team/executor'], { ...user, only: 'requirements' }, { nativeCliRunner })).status).toBe('success');
    const syncUninstalled = JSON.parse((await entry(['command', 'package', 'sync', 'team/executor', '--yes'])).stdout);
    expect(syncUninstalled.diagnostics).toContainEqual(expect.objectContaining({ code: 'commandPackageManagedByPlugin' }));
    await expect(inspect('team/executor')).rejects.toMatchObject({ code: 'commandNotFound' });

    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    expect((await executePublicLifecycle('remove', ['team/executor'], { ...user, only: 'requirements' }, { nativeCliRunner })).status).toBe('success');
    await publish([commandDefinition('executor', { version: '2.0.0', dependencies: ['leaf'] }), commandDefinition('leaf')]);
    const syncResidue = JSON.parse((await entry(['command', 'package', 'sync', 'team/executor', '--yes'])).stdout);
    expect(syncResidue.diagnostics).toContainEqual(expect.objectContaining({ code: 'commandPackageManagedByPlugin' }));
    expect((await inspect('team/executor')).view.pluginVersion).toBe('1.0.0');
  });

  it('keeps Intent protection for offline damaged packages while allowing --force cleanup under corrupt weak state', async () => {
    const { user, entry, inspect, nativeCliRunner } = await commandFixture();
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    const installed = await inspect();
    const pkgDir = path.join(user.env.AW_HOME!, 'commands', 'packages', installed.view.packageId);
    await fs.remove(path.join(pkgDir, 'current.json'));
    const catalogStatePath = path.join(user.env.AW_HOME!, 'catalog-state.json');
    const savedCatalogState = await fs.readFile(catalogStatePath, 'utf8');
    await fs.writeFile(catalogStatePath, '{broken');
    // Without --force, active User Intent still protects the damaged command package even offline.
    const normalRemove = JSON.parse((await entry(['command', 'package', 'remove', installed.view.packageId])).stdout);
    expect(normalRemove.diagnostics).toContainEqual(expect.objectContaining({ code: 'commandPackageManagedByPlugin' }));
    // With --force, corrupted catalog-state.json must not deadlock cleanup of a damaged package.
    const forceRemoveCatalog = await entry(['command', 'package', 'remove', installed.view.packageId, '--force', '--yes']);
    expect(forceRemoveCatalog.exitCode, forceRemoveCatalog.stdout).toBe(0);
    expect(await fs.pathExists(pkgDir)).toBe(false);

    // Restore catalog state, reinstall, corrupt both current.json and plugin-intents.json, then verify --force succeeds.
    await fs.writeFile(catalogStatePath, savedCatalogState);
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    await fs.writeFile(path.join(pkgDir, 'current.json'), '{broken');
    const intentFile = await resolveIntentPath(user);
    await fs.writeFile(intentFile, '{broken');
    const forceRemoveIntent = await entry(['command', 'package', 'remove', installed.view.packageId, '--force', '--yes']);
    expect(forceRemoveIntent.exitCode, forceRemoveIntent.stdout).toBe(0);
    expect(await fs.pathExists(pkgDir)).toBe(false);
  });

  it('cleans both command and host outputs in mixed --only outputs batches and resolves retired bare command names', async () => {
    const host: CatalogFixtureDefinition = { name: 'host', configureManifest(manifest) {
      delete manifest.extensions;
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
    } };
    const { user, source, publish, inspect, nativeCliRunner } = await commandFixture({ targets: ['generic'] });
    await fs.outputFile(path.join(source, 'plugins', 'host', 'skills', 'host', 'SKILL.md'), '---\nname: host\ndescription: Host fixture\n---\nHost skill.\n');
    await fs.outputFile(path.join(source, 'plugins', 'host', 'skills', 'host', 'README.md'), 'Host skill.');
    await publish([host, commandDefinition('executor')]);
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    expect((await executePublicLifecycle('install', ['team/host'], { ...user, targets: ['generic'] }, { nativeCliRunner })).status).toBe('success');
    const hostSkill = path.join(user.env.HOME!, '.agents', 'skills', 'host');
    const installed = await inspect();
    expect(await fs.pathExists(hostSkill)).toBe(true);
    const args = ['plugin', 'remove', 'team/executor', 'team/host', '--scope', 'user', '--context', 'user',
      '--target', 'generic', '--only', 'outputs', '--json'];
    const preview = await runCliEntry(args, { ...user, nativeCliRunner });
    expect(preview.exitCode, preview.stdout).toBe(3);
    expect(preview.parseJsonStdout().nextActions).toEqual([expect.objectContaining({
      kind: 'command', argv: ['aw', ...args], requiresConfirmation: true,
    })]);
    expect(await fs.pathExists(hostSkill)).toBe(true);
    expect((await inspect()).view).toEqual(installed.view);
    const mixed = await executePublicLifecycle('remove', ['team/executor', 'team/host'],
      { ...user, only: 'outputs', targets: ['generic'] }, { nativeCliRunner });
    expect(mixed.status, JSON.stringify(mixed.diagnostics)).toBe('success');
    expect(await fs.pathExists(hostSkill)).toBe(false);
    expect(await fs.pathExists(path.join(user.env.AW_HOME!, 'commands', 'packages', installed.view.packageId))).toBe(false);

    // Reinstall executor, retire it from Active, and verify bare name works with --only outputs without --target.
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    await fs.remove(path.join(source, 'plugins', 'executor'));
    await publish([host, commandDefinition('other')]);
    const retiredBare = await executePublicLifecycle('remove', ['executor'], { ...user, only: 'outputs' }, { nativeCliRunner });
    expect(retiredBare.status, JSON.stringify(retiredBare.diagnostics)).toBe('success');
    expect(await fs.pathExists(path.join(user.env.AW_HOME!, 'commands', 'packages', installed.view.packageId))).toBe(false);
  });

  it('blocks kind transitions over Portable generic host outputs and over damaged command packages', async () => {
    const { user, project, source, publish, inspect, nativeCliRunner } = await commandFixture({ targets: ['generic'] });
    const hostMorph: CatalogFixtureDefinition = { name: 'morph', configureManifest(manifest) {
      delete manifest.extensions;
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
    } };
    const hostProjectMorph: CatalogFixtureDefinition = { name: 'proj-morph', configureManifest(manifest) {
      delete manifest.extensions;
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
    } };
    await fs.outputFile(path.join(source, 'plugins', 'morph', 'skills', 'morph', 'SKILL.md'), '---\nname: morph\ndescription: Morph fixture\n---\nMorph skill.\n');
    await fs.outputFile(path.join(source, 'plugins', 'morph', 'skills', 'morph', 'README.md'), 'Morph skill.');
    await fs.outputFile(path.join(source, 'plugins', 'proj-morph', 'skills', 'proj-morph', 'SKILL.md'), '---\nname: proj-morph\ndescription: Project morph fixture\n---\nProject morph skill.\n');
    await fs.outputFile(path.join(source, 'plugins', 'proj-morph', 'skills', 'proj-morph', 'README.md'), 'Project morph skill.');
    await publish([hostMorph, hostProjectMorph, commandDefinition('executor')]);
    expect((await executePublicLifecycle('install', ['team/morph'], { ...user, targets: ['generic'] }, { nativeCliRunner })).status).toBe('success');
    expect((await executePublicLifecycle('install', ['team/proj-morph'], { ...project, targets: ['generic'] }, { nativeCliRunner })).status).toBe('success');
    await fs.remove(path.join(source, 'plugins', 'morph'));
    await fs.remove(path.join(source, 'plugins', 'proj-morph'));
    await publish([commandDefinition('morph', { version: '2.0.0' }), commandDefinition('proj-morph', { version: '2.0.0' }), commandDefinition('executor')]);
    const hostToCmd = await executePublicLifecycle('install', ['team/morph'], user, { nativeCliRunner });
    expect(hostToCmd.diagnostics).toContainEqual(expect.objectContaining({ code: 'pluginKindConflict' }));
    const projHostToCmd = await executePublicLifecycle('install', ['team/proj-morph'], user, { nativeCliRunner });
    expect(projHostToCmd.diagnostics).toContainEqual(expect.objectContaining({ code: 'pluginKindConflict' }));

    // Damaged command package still blocks installing a host plugin of the same ID.
    expect((await executePublicLifecycle('install', ['team/executor'], user, { nativeCliRunner })).status).toBe('success');
    const installed = await inspect();
    await fs.writeFile(path.join(user.env.AW_HOME!, 'commands', 'packages', installed.view.packageId, 'current.json'), '{broken');
    await fs.remove(path.join(source, 'plugins', 'executor'));
    await fs.outputFile(path.join(source, 'plugins', 'executor', 'skills', 'executor', 'SKILL.md'), '---\nname: executor\ndescription: Host morph\n---\nHost.\n');
    await fs.outputFile(path.join(source, 'plugins', 'executor', 'skills', 'executor', 'README.md'), 'Host.');
    await publish([commandDefinition('morph', { version: '2.0.0' }), commandDefinition('proj-morph', { version: '2.0.0' }), { name: 'executor', configureManifest(manifest) {
      delete manifest.extensions;
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
    } }]);
    const damagedCmdToHost = await executePublicLifecycle('install', ['team/executor'], { ...user, targets: ['generic'] }, { nativeCliRunner });
    expect(damagedCmdToHost.diagnostics).toContainEqual(expect.objectContaining({ code: 'pluginKindConflict' }));
  });

  const createW1GitCatalogRepo = async (repoDir: string, gitEnv: NodeJS.ProcessEnv) => {
    const pluginRoot = path.join(repoDir, 'plugins', 'demo');
    for (const folder of ['skills', 'generic/skills']) {
      await fs.outputFile(path.join(pluginRoot, folder, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: W1 demo\n---\nUse demo.\n');
      await fs.outputFile(path.join(pluginRoot, folder, 'demo', 'README.md'), 'Use demo.\n');
    }
    await createDependencyCatalogSnapshotFixture(repoDir, [{
      name: 'demo',
      configureManifest(manifest) {
        delete manifest.extensions;
        manifest.platforms = ['generic'];
        manifest.skills = './skills';
      },
    }]);
    const pluginMeta = await readPluginManifest(pluginRoot, { mode: 'bundle' });
    await fs.outputJson(
      path.join(pluginRoot, 'generic', 'skills', 'demo', 'aw-plugin-requirements.json'),
      createAwPluginRequirementsReceipt({ name: 'demo', version: '1.0.0' }, pluginMeta.manifest.requires?.aw.capabilities ?? []),
    );
    const catalogManifestPath = path.join(repoDir, 'catalog-manifest.json');
    await fs.writeJson(catalogManifestPath, {
      ...await fs.readJson(catalogManifestPath),
      entries: [await createCatalogManifestV7Entry(pluginMeta, pluginRoot)],
    });
    await git(repoDir, ['init', '-b', 'main'], gitEnv);
    await git(repoDir, ['add', '.'], gitEnv);
    await git(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'v1'], gitEnv);
  };

  it('fetches an unactivated Git source once outside AW_HOME lock, allows concurrent writes while paused, and short-circuits unchanged sync --refresh', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    const remoteRepo = path.join(cwd, 'w1-git-remote');
    const gitEnv = { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
    await createW1GitCatalogRepo(remoteRepo, gitEnv);

    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'git', primary: true, url: remoteRepo, refPolicy: { type: 'explicit', ref: 'refs/heads/main' } }],
      },
      expectedDigest: config.digest,
      env,
    });
    const location = { cwd, env, cliVersion: '1.0.0', scope: 'user' as const, context: 'user' as const };
    await setTargets(location, ['generic']);

    const traceFile = path.join(cwd, 'w1-install.trace');
    const tracedEnv = { ...env, GIT_TRACE: traceFile };
    let concurrentWriteCompleted = false;
    let releaseFetch!: () => void;
    let enteredFetch!: () => void;
    const fetchEntered = new Promise<void>((resolve) => { enteredFetch = resolve; });
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });

    const installPromise = executePublicLifecycle('install', ['team/demo'], { ...location, env: tracedEnv, yes: true }, {
      catalogGenerationRuntime: {
        providers: {
          git: async (source, runtime) => {
            enteredFetch();
            await fetchGate;
            return catalogGitProviderInternal.resolve(source, runtime);
          },
          path: async () => { throw new Error('Unexpected path provider call'); },
        },
      },
    });

    await fetchEntered;
    await withAwHomeMutationLock({
      env: tracedEnv,
      signal: AbortSignal.timeout(3_000),
      action: async () => { concurrentWriteCompleted = true; },
    });
    expect(concurrentWriteCompleted).toBe(true);
    releaseFetch();

    const installed = await installPromise;
    expect(installed.status, JSON.stringify(installed.diagnostics)).toBe('success');
    expect(installed.data.changes).toMatchObject({ sources: 'changed', requirements: 'changed', outputs: 'changed' });
    const installTrace = await fs.readFile(traceFile, 'utf8');
    expect(installTrace.match(/built-in: git fetch /gu) ?? []).toHaveLength(1);
    const tmpEntries = await fs.readdir(path.join(env.AW_HOME!, 'tmp')).catch(() => []);
    expect(tmpEntries.filter((entry) => entry.startsWith('catalog-git-'))).toEqual([]);

    // Unchanged sync --refresh short-circuits without git fetch.
    await fs.writeFile(traceFile, '');
    const refreshed = await executePublicLifecycle('sync', ['team/demo'], {
      cwd, env: tracedEnv, cliVersion: '1.0.0', context: 'user', refresh: true, yes: true,
    });
    expect(refreshed.status, JSON.stringify(refreshed.diagnostics)).toBe('success');
    const refreshTrace = await fs.readFile(traceFile, 'utf8');
    expect(refreshTrace.match(/built-in: git fetch /gu) ?? []).toHaveLength(0);
    expect(refreshTrace).toContain('built-in: git ls-remote');

    // Warm install --yes (already active) keeps the single-lock fast path (recovery.plan=1, locked.recheck=0).
    const stages: string[] = [];
    const warm = await executePublicLifecycle('install', ['team/demo'], { ...location, yes: true }, {
      debugLogger: {
        log(event) {
          if (event.type === 'performance:stage' && event.data?.phase === 'start') {
            stages.push(String(event.data.name));
          }
        },
      },
    });
    expect(warm.status, JSON.stringify(warm.diagnostics)).toBe('success');
    expect(stages.filter((name) => name === 'recovery.plan')).toHaveLength(1);
    expect(stages.filter((name) => name === 'recovery.locked.recheck')).toHaveLength(0);
  });

  it('fetches an unactivated project-scope install once and cleans up temporary candidate directories on abort', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    await fs.ensureDir(path.join(cwd, '.git'));
    const remoteRepo = path.join(cwd, 'w1-project-git-remote');
    const gitEnv = { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
    await createW1GitCatalogRepo(remoteRepo, gitEnv);

    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'git', primary: true, url: remoteRepo, refPolicy: { type: 'explicit', ref: 'refs/heads/main' } }],
      },
      expectedDigest: config.digest,
      env,
    });
    const location = { cwd, env, cliVersion: '1.0.0', scope: 'project' as const, context: 'project' as const };
    await setTargets(location, ['generic']);

    // Abort during out-of-lock source preparation cleans up and never leaves Active written.
    const abortController = new AbortController();
    const aborted = await executePublicLifecycle('install', ['team/demo'], { ...location, yes: true }, {
      signal: abortController.signal,
      catalogGenerationRuntime: {
        providers: {
          git: async (source, runtime) => {
            const resolved = await catalogGitProviderInternal.resolve(source, runtime);
            abortController.abort(new Error('Cancelled during W1 fetch'));
            return resolved;
          },
          path: async () => { throw new Error('Unexpected path provider call'); },
        },
      },
    });
    expect(aborted.status).toBe('blocked');
    expect((await readCatalogGenerationState(env)).sources.team?.active).toBeUndefined();
    const tmpAfterAbort = await fs.readdir(path.join(env.AW_HOME!, 'tmp')).catch(() => []);
    expect(tmpAfterAbort.filter((entry) => entry.startsWith('catalog-git-'))).toEqual([]);

    // Project-scope first install executes git fetch exactly once (not twice due to command-kind precheck or activation).
    const traceFile = path.join(cwd, 'w1-project-install.trace');
    const tracedEnv = { ...env, GIT_TRACE: traceFile };
    const projectInstalled = await executePublicLifecycle('install', ['team/demo'], { ...location, env: tracedEnv, yes: true });
    expect(projectInstalled.status, JSON.stringify(projectInstalled.diagnostics)).toBe('success');
    const projectTrace = await fs.readFile(traceFile, 'utf8');
    expect(projectTrace.match(/built-in: git fetch /gu) ?? []).toHaveLength(1);
  });

});
