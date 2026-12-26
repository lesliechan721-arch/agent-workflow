import fs from 'fs-extra';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readRecoveryStatus, readScopedRecoveryStatus, statusFromObservations, type NativeObservation } from '../../src/lifecycle/world-observer.js';
import { runPublicPluginStatus } from '../../src/commands/public-plugin-query.js';
import * as inventory from '../../src/utils/catalog-source-references.js';
import * as registry from '../../src/platforms/registry.js';
import type { AgentId } from '../../src/intent/deployment-preferences.js';
import type { DemandSnapshot } from '../../src/recovery/demand.js';
import type { ScopeContext } from '../../src/intent/scope-context.js';
import type { NativeCliResult } from '../../src/utils/native-cli.js';
import * as portableRecovery from '../../src/portable/recovery.js';
import * as demandService from '../../src/recovery/demand.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { getNativeTestLayout } from '../helpers/native-execution-fixture.js';
import { deploymentPackageComponent } from '../../src/platforms/inspection.js';
import { writeSkillOwnerMarker } from '../../src/utils/ownership.js';

const context = { scope: 'user', executionCwd: '/tmp/aw-status', env: {},
  dispose: async () => undefined } as ScopeContext;

function demand(ids: string[], targets: AgentId[]): DemandSnapshot {
  return {
    scope: 'user', intent: { state: 'valid', value: { schemaVersion: 3, kind: 'aw-plugin-intents',
      sources: { local: { logicalIdentity: 'local' } }, roots: ids.map((pluginId) => ({ pluginId })) },
      digest: 'sha256:test', rawDigest: 'sha256:test', rawBytes: Buffer.from('{}') },
    preferences: { state: 'valid', value: { schemaVersion: 2, kind: 'aw-deployment-preferences',
      targets, exclusions: [] }, digest: 'sha256:test', rawDigest: 'sha256:test', rawBytes: Buffer.from('{}') },
    roots: ids.map((pluginId) => ({ pluginId, sourceId: 'local', sourceState: 'ready' as const,
      blockers: [], plugin: { manifest: { name: pluginId.split('/')[1],
        platforms: ['claude', 'opencode', 'generic'], skills: './skills' } } as never })),
    plugins: [], errors: [],
  };
}

async function multiPlatformStatusFixture() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const bin = path.join(layout.fixtureCwd, 'bin');
  await Promise.all(['claude', 'pi'].map((name) => fs.outputFile(
    path.join(bin, process.platform === 'win32' ? `${name}.exe` : name), 'fixture entry', { mode: 0o755 })));
  const demandOverride = demand(['local/one', 'local/two'], ['claude', 'pi']);
  demandOverride.plugins = await Promise.all(demandOverride.roots!.map(async ({ plugin, pluginId }) => {
    const rootDir = path.join(layout.fixtureCwd, pluginId);
    const name = plugin!.manifest.name;
    await fs.outputFile(path.join(rootDir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: A fixture skill\n---\nHi\n`);
    Object.assign(plugin!, { rootDir, sourceId: 'local', pluginId, sourceIdentity: `sha256:${'a'.repeat(64)}` });
    Object.assign(plugin!.manifest, { schemaVersion: 4, version: '1.0.0', platforms: ['claude', 'pi'] });
    return plugin!;
  }));
  return { cwd: layout.fixtureCwd, env: { ...env, PATH: bin }, scope: 'user' as const, demandOverride };
}

describe('recovery status satisfaction', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps distinct User and Project faults on their actual Codex files', async () => {
    const { layout, env } = getCurrentSourceTestIsolation();
    const cwd = await fs.realpath(layout.fixtureCwd);
    await fs.ensureDir(path.join(cwd, '.git'));
    const locations = { user: path.join(env.AW_CODEX_HOME!, 'config.toml'), project: path.join(cwd, '.codex/config.toml') };
    for (const file of Object.values(locations)) await fs.outputFile(file, '\naw[plugins."private-value"]\n');
    const result = await runPublicPluginStatus([], { cwd, env, context: 'project', targets: ['codex'] });
    const faults = result.diagnostics.filter(({ code }) => code === 'hostConfigInvalid');
    expect(faults).toHaveLength(2);
    for (const scope of ['user', 'project'] as const) {
      expect(faults).toContainEqual(expect.objectContaining({ subject: { target: 'codex', scope },
        detail: { reasonCode: 'hostConfigSyntaxInvalid', format: 'toml', path: locations[scope], line: 2, column: 3 } }));
      expect(result.nextActions).toContainEqual(expect.objectContaining({ kind: 'command', requiresConfirmation: true,
        argv: ['aw', 'target', 'recover-config', 'codex', '--scope', scope, '--apply'] }));
    }
    expect(JSON.stringify(result)).not.toMatch(/private-value|stateInventoryFailed|nativeStateUnreadable|scan location/u);
  });

  // Test Value Gate: native absence and unreadable config cannot mask platform-specific actionable blockers.
  it('reports required field names on every active Native target even before the client is installed', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const platforms: AgentId[] = ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok'];
    const snapshot = demand(['local/demo'], platforms);
    const plugin = snapshot.roots![0]!.plugin!;
    Object.assign(plugin, { rootDir: path.join(layout.fixtureCwd, 'demo'), sourceId: 'local', pluginId: 'local/demo',
      sourceIdentity: `sha256:${'a'.repeat(64)}` });
    Object.assign(plugin.manifest, { version: '1.0.0', platforms, config: { schemaVersion: 5, fields: { profile: { type: 'string', required: true } } } });
    snapshot.plugins = [plugin];
    const adapter = registry.getAgentPluginAdapter('opencode');
    vi.spyOn(registry, 'getAgentPluginAdapter').mockImplementation((platform) => ({ ...adapter,
      discover: async () => ({ platform, availability: 'missing', installations: [], diagnostics: [] }),
      resolve: async () => ({ bindings: [], renderUnits: [], exclusions: [], diagnostics: [] }),
    }));
    const options = { cwd: layout.fixtureCwd, env, scope: 'user' as const, demandOverride: snapshot };
    const missing = await readScopedRecoveryStatus(options);
    for (const target of missing.inventory![0]!.targetResults) {
      expect(target.blockers).toContainEqual(expect.objectContaining({ code: 'requiredConfigMissing',
        subject: { pluginId: 'local/demo', target: target.agent, scope: 'user' }, detail: { reasonCode: 'missingRequired', fieldKeys: ['profile'] } }));
    }
    expect(missing.inventory![0]!.targetResults).toHaveLength(platforms.length);
    await fs.outputFile(path.join(env.AW_HOME!, 'plugin-config/local/demo/config.json'), '{private invalid store');
    const invalid = await readScopedRecoveryStatus(options);
    for (const target of invalid.inventory![0]!.targetResults) {
      expect(target.blockers).toContainEqual(expect.objectContaining({ code: 'configInvalid', detail: { reasonCode: 'configReadFailed' } }));
      expect(target.blockers).not.toContainEqual(expect.objectContaining({ code: 'nativeObservationFailed' }));
    }
    expect(JSON.stringify(invalid)).not.toContain('private invalid store');
  });

  it('does not report an undeclared plugin complete when its source is missing', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const options = { cwd: layout.fixtureCwd, env, context: 'user' as const, targets: ['opencode'] };
    const domain = await readRecoveryStatus({ ...options, plugins: ['ghost/missing'] });
    expect(domain.inventory).toEqual([]);
    expect(domain.coverage.requestComplete).toBe(false);
    expect(domain.errors).toContainEqual(expect.objectContaining({ code: 'sourceMissing', pluginId: 'ghost/missing' }));
    const result = await runPublicPluginStatus(['ghost/missing'], options);
    expect(result.status).toBe('blocked');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'sourceMissing', subject: {
      pluginId: 'ghost/missing', sourceId: 'ghost',
    } }));
  });

  // Test Value Gate: downlisted/unavailable plugins must remain discoverable
  // from their actual scoped residue until cleanup removes the last evidence.
  it('keeps shared marketplace residue visible only in its observed scope without a Catalog entry', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const sourceIdentity = `sha256:${'a'.repeat(64)}`;
    const pluginId = 'local/demo';
    const platform = 'codex' as const;
    const native = await getNativeTestLayout({ cwd, env, platform, pluginId, sourceIdentity, scope: 'user' });
    const root = native.marketplaceRoot!;
    const marketplaceName = native.marketplaceName!;
    const manifest = path.join(root, '.agents/plugins/marketplace.json');
    await fs.outputJson(path.join(root, 'config.json'), { schemaVersion: 2, sourceId: 'local', sourceIdentity, marketplaceName });
    await fs.outputJson(manifest, { name: marketplaceName, plugins: [{ name: 'demo', source: './plugins/demo' }] });
    const userConfig = path.join(native.activationPath, 'config.toml');
    const projectConfig = path.join(cwd, '.codex/config.toml');
    await fs.outputFile(userConfig, `[plugins."demo@${marketplaceName}"]\nenabled = false\n`);
    await fs.outputFile(projectConfig, `[plugins."demo@${marketplaceName}"]\nenabled = true\n`);
    const readScope = (scope: 'user' | 'project') => readScopedRecoveryStatus({ cwd, env, scope, targets: [platform],
      demandOverride: { ...demand([], [platform]), scope } });
    const expected = (scope: 'user' | 'project') => expect.objectContaining({ pluginId, agent: platform, scope,
      observation: 'unknown', content: 'unknown' });
    expect((await readScope('user')).extraObserved).toContainEqual(expected('user'));
    expect((await readScope('project')).extraObserved).toContainEqual(expected('project'));
    const current = demand([pluginId], [platform]);
    const plugin = current.roots![0]!.plugin!;
    Object.assign(plugin, { pluginId, sourceId: 'local', sourceIdentity, rootDir: cwd });
    Object.assign(plugin.manifest, { platforms: [platform], version: '1.0.0' });
    const adapter = registry.getAgentPluginAdapter(platform);
    const missingClient = vi.spyOn(registry, 'getAgentPluginAdapter').mockReturnValue({ ...adapter,
      discover: async () => ({ platform, availability: 'missing', installations: [], diagnostics: [] }),
      resolve: async () => ({ bindings: [], renderUnits: [], exclusions: [], diagnostics: [] }),
    });
    const knownGraph = await readScopedRecoveryStatus({ cwd, env, scope: 'project', targets: [platform],
      demandOverride: { ...demand([], [platform]), scope: 'project', plugins: [plugin] } });
    expect(knownGraph.extraObserved).not.toContainEqual(expected('project'));
    missingClient.mockRestore();
    await fs.remove(projectConfig);
    expect((await readScope('project')).extraObserved).not.toContainEqual(expected('project'));
    await fs.remove(userConfig);
    expect((await readScope('user')).extraObserved).toContainEqual(expected('user'));
    const component = deploymentPackageComponent(native.binding, native);
    if (component.kind !== 'owned-directory') throw new Error('Expected the native package directory.');
    await fs.ensureDir(component.path);
    await writeSkillOwnerMarker({ skillRoot: component.path, allowedRoot: component.allowedRoot, identity: component.identity });
    await fs.outputJson(manifest, { name: marketplaceName, plugins: [] });
    expect((await readScope('user')).extraObserved).toContainEqual(expected('user'));
    expect((await readScope('project')).extraObserved).not.toContainEqual(expected('project'));
    await fs.remove(component.path);
    expect((await readScope('user')).extraObserved).not.toContainEqual(expected('user'));
  });

  // Test Value Gate: Claude's persisted disable preference is not an extra
  // installation after retirement, but independent registration/owner evidence is.
  it('distinguishes a Claude disabled preference from actual removed-plugin residue', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const sourceIdentity = `sha256:${'a'.repeat(64)}`;
    const pluginId = 'local/demo';
    const native = await getNativeTestLayout({ cwd, env, platform: 'claude', pluginId, sourceIdentity, scope: 'user' });
    const marketplaceName = native.marketplaceName!;
    const nativeId = `demo@${marketplaceName}`;
    const root = native.marketplaceRoot!;
    const manifest = path.join(root, '.claude-plugin/marketplace.json');
    const userSettings = path.join(native.activationPath, 'settings.json');
    const installed = path.join(native.activationPath, 'plugins/installed_plugins.json');
    const projectSettings = path.join(cwd, '.claude/settings.local.json');
    const disabled = { enabledPlugins: { [nativeId]: false } };
    await fs.outputJson(path.join(root, 'config.json'), { schemaVersion: 2, sourceId: 'local', sourceIdentity, marketplaceName });
    await fs.outputJson(manifest, { name: marketplaceName, plugins: [] });
    await fs.outputJson(path.join(native.activationPath, 'plugins/known_marketplaces.json'), {
      [marketplaceName]: { source: { source: 'directory', path: root }, installLocation: root },
    });
    await fs.outputJson(userSettings, disabled);
    await fs.outputJson(projectSettings, disabled);
    const readScope = (scope: 'user' | 'project') => readScopedRecoveryStatus({ cwd, env, scope, targets: ['claude'],
      demandOverride: { ...demand([], ['claude']), scope } });
    const residual = (scope: 'user' | 'project') => expect.objectContaining({ pluginId, agent: 'claude', scope });
    expect((await readScope('user')).extraObserved).not.toContainEqual(residual('user'));
    expect((await readScope('project')).extraObserved).not.toContainEqual(residual('project'));
    await fs.outputJson(userSettings, { ...disabled, plugins: { installed: { [nativeId]: { marketplace: marketplaceName } } } });
    expect((await readScope('user')).extraObserved).toContainEqual(residual('user'));
    await fs.outputJson(userSettings, disabled);
    await fs.outputJson(installed, { plugins: { [nativeId]: [{ scope: 'local', projectPath: cwd }, { scope: 'managed' }] } });
    expect((await readScope('user')).extraObserved).toContainEqual(residual('user'));
    expect((await readScope('project')).extraObserved).toContainEqual(residual('project'));
    await fs.outputJson(installed, { plugins: {} });
    await fs.outputJson(manifest, { name: marketplaceName, plugins: [{ name: 'demo', source: './plugins/demo' }] });
    expect((await readScope('user')).extraObserved).toContainEqual(residual('user'));
    expect((await readScope('project')).extraObserved).not.toContainEqual(residual('project'));
    await fs.outputJson(manifest, { name: marketplaceName, plugins: [] });
    const component = deploymentPackageComponent(native.binding, native);
    if (component.kind !== 'owned-directory') throw new Error('Expected the native package directory.');
    await fs.ensureDir(component.path);
    await writeSkillOwnerMarker({ skillRoot: component.path, allowedRoot: component.allowedRoot, identity: component.identity });
    expect((await readScope('user')).extraObserved).toContainEqual(residual('user'));
    await fs.remove(component.path);
    await fs.outputFile(installed, '{ invalid json');
    const unreadable = await readScope('project');
    expect(unreadable.errors).toContainEqual(expect.objectContaining({ code: 'nativeStateUnreadable' }));
    expect(unreadable.coverage.native).toBe(false);
    await fs.outputJson(installed, { plugins: {} });
    expect((await readScope('user')).extraObserved).not.toContainEqual(residual('user'));
    expect((await readScope('project')).extraObserved).not.toContainEqual(residual('project'));
    await expect(fs.readJson(userSettings)).resolves.toEqual(disabled);
    await expect(fs.readJson(projectSettings)).resolves.toEqual(disabled);
  });

  it('keeps a source-scoped inventory error off another source with the same plugin name', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    vi.spyOn(inventory, 'inventoryCatalogSourceReferences').mockResolvedValue({ references: [], errors: [{
      code: 'stateInventoryFailed', kind: 'configRead', location: 'safe-location', message: 'Incomplete',
      recoveryPath: path.join(layout.fixtureCwd, 'broken.json'),
      relevance: { global: false, sourceId: 'a', pluginName: 'demo', platform: 'opencode', scope: 'user' },
    }] });
    const adapter = registry.getAgentPluginAdapter('opencode');
    vi.spyOn(registry, 'getAgentPluginAdapter').mockReturnValue({ ...adapter,
      discover: async () => ({ platform: 'opencode', availability: 'missing', installations: [], diagnostics: [] }),
      resolve: async () => ({ bindings: [], exclusions: [], diagnostics: [] }),
    });
    const value = await readScopedRecoveryStatus({ cwd: layout.fixtureCwd, env, scope: 'user',
      demandOverride: demand(['a/demo', 'b/demo'], ['opencode']) });
    const targets = value.inventory!.flatMap((entry) => entry.targetResults);
    expect(targets.find((target) => target.pluginId === 'a/demo')!.blockers)
      .toContainEqual(expect.objectContaining({ code: 'stateInventoryFailed' }));
    expect(targets.find((target) => target.pluginId === 'b/demo')!.blockers)
      .not.toContainEqual(expect.objectContaining({ code: 'stateInventoryFailed' }));
  });

  // Test Value Gate: cancellation must escape the status fallback and stop observation of later roots.
  it('propagates Portable inventory cancellation without observing later roots', async () => {
    const snapshot = demand(['local/one', 'local/two'], ['generic']);
    const abort = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const inspect = vi.spyOn(portableRecovery, 'inspectPortableRecovery').mockImplementation(async (options) => {
      observedSignal = options.signal;
      abort.abort();
      throw new DOMException('cancelled', 'AbortError');
    });
    await expect(statusFromObservations({ scope: 'user', cwd: '/tmp/aw-status', context,
      demand: snapshot, nativeObservations: [], signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(observedSignal).toBe(abort.signal);
    expect(inspect).toHaveBeenCalledOnce();
  });

  // Test Value Gate: the operation cwd must remain available until a pending Portable observation ends, including cancellation.
  it('keeps the scoped status context until Portable observation cancellation settles', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const snapshot = demand(['local/one', 'local/two'], ['generic']);
    vi.spyOn(demandService, 'readDemand').mockResolvedValue(snapshot);
    let finish: ((value: portableRecovery.PortablePreparation) => void) | undefined;
    let observedCwd: string | undefined;
    const inspect = vi.spyOn(portableRecovery, 'inspectPortableRecovery').mockImplementation(async (options) => {
      observedCwd = options.context.executionCwd;
      return new Promise((resolve) => { finish = resolve; });
    });
    const abort = new AbortController();
    const read = readScopedRecoveryStatus({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env,
      nativeObservations: [], signal: abort.signal });
    const rejected = expect(read).rejects.toMatchObject({ name: 'AbortError' });
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(await fs.pathExists(observedCwd!)).toBe(true);
      abort.abort();
    } finally {
      abort.abort();
      finish!({ targets: [], blockers: [] } as unknown as portableRecovery.PortablePreparation);
      await rejected;
    }
    expect(await fs.pathExists(observedCwd!)).toBe(false);
    expect(inspect).toHaveBeenCalledOnce();
  });

  // Test Value Gate: independent native reads can overlap, and one client's
  // failing inventory is reused by its roots without affecting other results.
  it.skipIf(availableParallelism() < 2)('observes independent clients concurrently and shares each inventory within the observation', async () => {
    const options = await multiPlatformStatusFixture();
    const releaseClaude = Promise.withResolvers<void>();
    const calls: Array<{ client: string; args: string[] }> = [];
    const read = readScopedRecoveryStatus({ ...options, nativeCliRunner: async ({ command, args }) => {
      const client = path.basename(command, '.exe');
      calls.push({ client, args });
      if (args.includes('--version')) return { exitCode: 0, stdout: client === 'claude'
        ? '2.1.317 (Claude Code)' : 'pi-coding-agent 1.5.0', stderr: '' };
      if (client === 'claude' && args[0] === 'plugin' && args[1] === 'list') {
        await releaseClaude.promise;
        return { exitCode: 1, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: client === 'claude' ? '[]' : 'No packages installed.', stderr: '' };
    } });
    try {
      await vi.waitFor(() => {
        expect(calls).toContainEqual({ client: 'claude', args: ['plugin', 'list', '--json'] });
        expect(calls).toContainEqual({ client: 'pi', args: ['list'] });
      });
    } finally { releaseClaude.resolve(); await read; }
    const status = await read;
    expect(calls.filter(({ client, args }) => client === 'claude' && args[0] === 'plugin' && args[1] === 'list')).toHaveLength(1);
    expect(calls.filter(({ client, args }) => client === 'pi' && args[0] === 'list')).toHaveLength(1);
    expect(status.inventory!.map(({ pluginId, targetResults }) => [pluginId, ...targetResults.map(({ agent }) => agent)]))
      .toEqual([['local/one', 'claude', 'pi'], ['local/two', 'claude', 'pi']]);
    for (const { targetResults } of status.inventory!) {
      expect(targetResults).toMatchObject([{ content: 'unknown' }, { content: 'absent' }]);
    }
  });

  // Test Value Gate: a canceled scoped read retains its cwd until every process
  // already started by that scope has settled, including a slow sibling.
  it.skipIf(availableParallelism() < 2)('waits for other active platforms before releasing a canceled status scope', async () => {
    const options = await multiPlatformStatusFixture();
    const controller = new AbortController();
    const cancellation = new DOMException('cancelled', 'AbortError');
    const probes = new Map<string, { cwd: string; release: (result: NativeCliResult) => void }>();
    const read = readScopedRecoveryStatus({ ...options, signal: controller.signal,
      nativeCliRunner: ({ command, args, cwd }) => {
        expect(args).toEqual(['--version']);
        const probe = Promise.withResolvers<NativeCliResult>();
        probes.set(path.basename(command, '.exe'), { cwd: cwd!, release: probe.resolve });
        return probe.promise;
      } });
    const rejected = expect(read).rejects.toBe(cancellation);
    const result = { exitCode: 0, stdout: '', stderr: '' };
    try {
      await vi.waitFor(() => expect([...probes.keys()].sort()).toEqual(['claude', 'pi']));
      controller.abort(cancellation);
      probes.get('claude')!.release(result);
      expect(await fs.pathExists(probes.get('pi')!.cwd)).toBe(true);
    } finally {
      controller.abort(cancellation);
      for (const { release } of probes.values()) release(result);
      await rejected;
    }
    expect(await fs.pathExists(probes.get('pi')!.cwd)).toBe(false);
  });

  // Test Value Gate: one joint status shares client identity across scopes,
  // while User and Project inventories require separate cwd evidence.
  it('shares client discovery across scopes without reusing Project and User inventories', async () => {
    const { cwd, env, demandOverride: user } = await multiPlatformStatusFixture();
    const projectRoot = await fs.realpath(cwd);
    await fs.ensureDir(path.join(projectRoot, '.git'));
    if (user.preferences.state !== 'valid') throw new Error('Expected valid fixture preferences.');
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const status = await readRecoveryStatus({ cwd, env, targets: ['pi'], nativeCliRunner: async (invocation) => {
      calls.push({ args: invocation.args, cwd: invocation.cwd! });
      return { exitCode: 0, stdout: invocation.args[0] === '--version'
        ? 'pi-coding-agent 1.5.0' : 'No packages installed.', stderr: '' };
    } }, {
      context: { context: 'project', cwd, projectRoot, scopes: ['user', 'project'] },
      preferences: user.preferences.value, user, project: { ...user, scope: 'project' },
    });
    const probes = calls.filter(({ args }) => args[0] === '--version');
    expect(probes).toHaveLength(1);
    expect(probes[0]!.cwd).not.toBe(projectRoot);
    const inventories = calls.filter(({ args }) => args[0] === 'list');
    expect(inventories.map((query) => query.cwd === projectRoot)).toEqual([false, true]);
    expect(status.observedTargets?.map(({ scope, deploymentObservations }) =>
      [scope, deploymentObservations?.[0]?.after?.registration])).toEqual([
      ['user', 'absent'], ['user', 'absent'], ['project', 'unknown'], ['project', 'unknown'],
    ]);
  });

  // Test Value Gate: ordering the first dispatch must not serialize the two
  // independent scope observations. A pending User inventory cannot block Project.
  it.skipIf(availableParallelism() < 2)('starts exact Project inventory while User inventory is pending', async () => {
    const { cwd, env, demandOverride: user } = await multiPlatformStatusFixture();
    const projectRoot = await fs.realpath(cwd);
    await fs.ensureDir(path.join(projectRoot, '.git'));
    if (user.preferences.state !== 'valid') throw new Error('Expected valid fixture preferences.');
    const release = Promise.withResolvers<void>();
    const inventories: Array<boolean> = [];
    const read = readRecoveryStatus({ cwd, env, targets: ['pi'], nativeCliRunner: async (invocation) => {
      if (invocation.args[0] === '--version') return { exitCode: 0, stdout: 'pi-coding-agent 1.5.0', stderr: '' };
      const exact = invocation.cwd === projectRoot;
      inventories.push(exact);
      if (!exact) await release.promise;
      return { exitCode: 0, stdout: 'No packages installed.', stderr: '' };
    } }, {
      context: { context: 'project', cwd, projectRoot, scopes: ['user', 'project'] },
      preferences: user.preferences.value, user, project: { ...user, scope: 'project' },
    });
    try { await vi.waitFor(() => expect(inventories).toEqual([false, true])); }
    finally { release.resolve(); await read; }
    expect((await read).observedTargets?.map(({ scope }) => scope)).toEqual(['user', 'user', 'project', 'project']);
  });

  // Test Value Gate: even without User placements, Project-only status must
  // discover the client outside the project while retaining exact scope reads.
  it('discovers a project-only client from neutral cwd', async () => {
    const { cwd, env, demandOverride: project } = await multiPlatformStatusFixture();
    const projectRoot = await fs.realpath(cwd);
    await fs.ensureDir(path.join(projectRoot, '.git'));
    if (project.preferences.state !== 'valid') throw new Error('Expected valid fixture preferences.');
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const status = await readRecoveryStatus({ cwd, env, targets: ['pi'], nativeCliRunner: async (invocation) => {
      calls.push({ args: invocation.args, cwd: invocation.cwd! });
      return { exitCode: 0, stdout: invocation.args[0] === '--version'
        ? 'pi-coding-agent 1.5.0' : 'No packages installed.', stderr: '' };
    } }, {
      context: { context: 'project', cwd, projectRoot, scopes: ['user', 'project'] },
      preferences: project.preferences.value,
      user: { ...project, roots: [], intent: { state: 'absent' } }, project: { ...project, scope: 'project' },
    });
    const probes = calls.filter(({ args }) => args[0] === '--version');
    expect(probes).toHaveLength(1);
    expect(probes[0]!.cwd).not.toBe(projectRoot);
    const inventories = calls.filter(({ args }) => args[0] === 'list');
    expect(inventories.map((query) => query.cwd)).toEqual([projectRoot]);
    expect(status.observedTargets?.map(({ scope, deploymentObservations }) =>
      [scope, deploymentObservations?.[0]?.after?.registration])).toEqual([
      ['project', 'unknown'], ['project', 'unknown'],
    ]);
  });

  // Test Value Gate: project status must observe the same consumer for both spellings of the Pi agent directory.
  it.each(['absolute', 'relative'])('finds project Pi consumers with an %s agent directory', async (spelling) => {
    const { cwd, env, demandOverride } = await multiPlatformStatusFixture();
    const projectRoot = await fs.realpath(cwd);
    const agentRoot = path.join(projectRoot, 'pi-agent');
    const extensionRoot = path.join(agentRoot, 'extensions', 'pi-subagents');
    await fs.ensureDir(path.join(projectRoot, '.git'));
    await fs.outputJson(path.join(extensionRoot, 'package.json'), {
      name: 'pi-subagents', version: '1.0.0', pi: { extensions: ['./index.ts'] },
    });
    await fs.outputFile(path.join(extensionRoot, 'index.ts'), 'export default function () {}');
    if (demandOverride.preferences.state !== 'valid') throw new Error('Expected valid fixture preferences.');
    const status = await readRecoveryStatus({ cwd: projectRoot, env: {
      ...env, PI_CODING_AGENT_DIR: spelling === 'absolute' ? agentRoot : 'pi-agent',
    }, targets: ['pi'], nativeCliRunner: async ({ args }) => ({ exitCode: 0, stdout: args[0] === '--version'
        ? 'pi-coding-agent 1.5.0' : 'No packages installed.', stderr: '' }),
    }, {
      context: { context: 'project', cwd, projectRoot, scopes: ['user', 'project'] },
      preferences: demandOverride.preferences.value,
      user: { ...demandOverride, roots: [], intent: { state: 'absent' } },
      project: { ...demandOverride, scope: 'project' },
    });
    for (const target of status.observedTargets ?? []) {
      expect(target.deploymentObservations?.[0]?.after?.prerequisites.agentConsumers?.candidates)
        .toContainEqual(expect.objectContaining({ id: 'pi-subagents', enabled: 'yes' }));
      expect(target.deploymentObservations?.[0]?.products?.[0]?.entry)
        .toEqual(expect.objectContaining({ configRoot: agentRoot }));
    }
    expect(status.observedTargets).toHaveLength(2);
  });

  it('treats a valid empty demand as satisfied and an unselected demand as unknown', async () => {
    const empty = await statusFromObservations({ scope: 'user', cwd: '/tmp/aw-status', context,
      demand: demand([], []), nativeObservations: [] });
    expect(empty.allSatisfied).toBe(true);
    const unselected = await statusFromObservations({ scope: 'user', cwd: '/tmp/aw-status', context,
      demand: demand(['local/one'], []), nativeObservations: [] });
    expect(unselected.counts.blocked).toBe(1);
    expect(unselected.allSatisfied).toBeNull();
  });

  it('reports incomplete Portable coverage when extra installation observation is unavailable', async () => {
    const status = await statusFromObservations({ scope: 'user', cwd: '/tmp/aw-status', context,
      demand: demand([], []), nativeObservations: [], portableCoverage: false });
    expect(status.coverage).toEqual({ native: true, portable: false });
  });

  it('keeps a known missing target false when another target is unknown', async () => {
    const observations: NativeObservation[] = [
      { pluginId: 'local/one', platform: 'claude', content: 'absent', blockers: [] },
      { pluginId: 'local/two', platform: 'claude', content: 'unknown', blockers: [] },
    ];
    const status = await statusFromObservations({ scope: 'user', cwd: '/tmp/aw-status', context,
      demand: demand(['local/one', 'local/two'], ['claude']), nativeObservations: observations });
    expect(status.allSatisfied).toBe(false);
    expect(status.counts).toEqual({ blocked: 0, unconfirmed: 1, pending: 1, ready: 0 });
    expect(status.ok).toBe(true);
  });

  // Test Value Gate: a live package cannot prove the current complete dynamic set without matching preparation evidence.
  it.each(['satisfied', 'absent'] as const)('keeps dynamic expectations unknown beside a %s package', async (content) => {
    const snapshot = demand(['local/one'], ['opencode']);
    snapshot.roots![0]!.plugin!.manifest.artifacts = { configKeys: [] };
    const status = await statusFromObservations({ scope: 'user', cwd: '/tmp/aw-status', context,
      demand: snapshot, nativeObservations: [{ pluginId: 'local/one', platform: 'opencode', content, blockers: [] }] });
    expect(status.allSatisfied).toBeNull();
    expect(status.inventory![0]!.targetResults[0]).toMatchObject({
      delivery: { kind: 'native', platform: 'opencode' }, content: 'unknown', observation: 'unknown',
      reasons: [expect.objectContaining({ code: 'dynamicExpectationUnconfirmed' })],
    });
  });

  // Test Value Gate: normal status must observe a concrete Agent through its native adapter without executing plugin code.
  it('observes a dynamic OpenCode requirement without running its renderer or creating generic output', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const rootDir = path.join(isolation.layout.fixtureCwd, 'dynamic-plugin');
    const bin = path.join(isolation.layout.fixtureCwd, 'bin');
    const marker = path.join(rootDir, 'renderer-ran');
    await fs.ensureDir(rootDir);
    await fs.ensureDir(bin);
    const executable = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
    await fs.writeFile(path.join(bin, executable), 'fixture entry', { mode: 0o755 });
    await fs.writeFile(path.join(rootDir, 'render.mjs'), 'import fs from "node:fs"; fs.writeFileSync("renderer-ran", "ran"); throw new Error("status must not render");\n');
    const snapshot = demand(['local/one'], ['opencode']);
    const plugin = snapshot.roots![0]!.plugin!;
    Object.assign(plugin, { rootDir, sourceId: 'local', pluginId: 'local/one', sourceIdentity: `sha256:${'a'.repeat(64)}` });
    Object.assign(plugin.manifest, { schemaVersion: 4, version: '1.0.0',
      artifacts: { configKeys: [] }, scripts: { artifacts: { render: { runner: 'node', path: './render.mjs' } } } });
    delete plugin.manifest.skills;
    snapshot.plugins = [plugin];
    const invocations: string[][] = [];
    const status = await readScopedRecoveryStatus({ scope: 'user', cwd: isolation.layout.fixtureCwd,
      env: { ...isolation.env, PATH: bin }, demandOverride: snapshot, nativeCliRunner: async ({ command, args }) => {
        invocations.push([path.basename(command), ...args]);
        return { exitCode: 0, stdout: 'OpenCode 2.2.6', stderr: '' };
      } });
    expect(invocations).toContainEqual([executable, '--version']);
    expect(status.inventory![0]!.targetResults[0]).toMatchObject({
      delivery: { kind: 'native', platform: 'opencode' }, content: 'unknown',
      reasons: expect.arrayContaining([expect.objectContaining({ code: 'dynamicExpectationUnconfirmed' })]),
      deploymentObservations: [expect.objectContaining({
        products: [expect.objectContaining({ product: 'cli', version: '2.2.6' })],
        after: expect.objectContaining({ package: 'absent', nativeIdentity: expect.objectContaining({ route: 'opencode-directory' }) }),
      })],
    });
    expect(await fs.pathExists(marker)).toBe(false);
    expect(await fs.pathExists(path.join(isolation.env.HOME!, '.agents', 'skills'))).toBe(false);
  });

  it.each(['sourceUnavailable', 'sourceActiveUnavailable', 'pluginManifestUnavailable'])(
    'keeps an unobservable delivery unknown for %s', async (code) => {
      const snapshot = demand(['local/one'], ['claude']);
      snapshot.roots![0] = { pluginId: 'local/one', sourceId: 'local', sourceState: 'unavailable',
        blockers: [code] };
      const status = await statusFromObservations({ scope: 'user', cwd: '/tmp/aw-status', context,
        demand: snapshot, nativeObservations: [] });
      expect(status.allSatisfied).toBeNull();
      expect(status.counts).toEqual({ blocked: 1, unconfirmed: 0, pending: 0, ready: 0 });
      expect(status.inventory![0]!.targetResults).toEqual([expect.objectContaining({
        delivery: null, content: 'unknown', observation: 'unknown',
        blockers: [expect.objectContaining({ code })],
      })]);
    });

  it.each(['absent', 'conflict', 'unsupported'] as const)(
    'keeps a definite %s failure false beside an unobservable delivery', async (failure) => {
      const snapshot = demand(['local/one', 'local/two'], [failure === 'unsupported' ? 'codex' : 'claude']);
      snapshot.roots![1] = { pluginId: 'local/two', sourceId: 'local', sourceState: 'unavailable',
        blockers: ['sourceActiveUnavailable'] };
      const status = await statusFromObservations({ scope: 'user', cwd: '/tmp/aw-status', context,
        demand: snapshot, nativeObservations: failure === 'unsupported' ? [] : [
          { pluginId: 'local/one', platform: 'claude', content: failure, blockers: [] },
        ] });
      expect(status.allSatisfied).toBe(false);
      if (failure === 'unsupported') expect(status.inventory![0]!.targetResults[0]!.blockers)
        .toEqual([expect.objectContaining({ code: 'deliveryUnsupported' })]);
    });
});

// Test Value Gate: requesting a status snapshot callback must not activate the retired Native backend.
describe('current observer callbacks', () => {
  it('returns the same scoped current snapshot without starting a legacy Native read', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const snapshot = demand(['local/one'], ['opencode']);
    const callback = vi.fn();
    const runner = vi.fn(async () => { throw new Error('No external read is expected for supplied observations.'); });
    const status = await readScopedRecoveryStatus({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env,
      demandOverride: snapshot, nativeObservations: [{ pluginId: 'local/one', platform: 'opencode', content: 'satisfied', blockers: [] }],
      nativeCliRunner: runner, onNativeStatus: callback });
    expect(status.kind).toBe('aw-recovery-status');
    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith(status, snapshot);
    expect(runner).not.toHaveBeenCalled();
  });
});
