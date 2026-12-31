import path from 'node:path';
import { Readable } from 'node:stream';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import { runCli } from '../../src/index.js';
import { addRoot } from '../../src/intent/intent-store.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { setProcessLockTestHooksForTests } from '../../src/utils/process-lock.js';
import { withResolvedCatalogPlugin } from '../../src/utils/multi-source-catalog.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { resolvePluginConfigStorePath, setAtomicConfigAfterRenameHookForTests } from '../../src/utils/plugin-config.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const pluginId = 'team/demo';
async function fixture() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const root = path.join(cwd, 'catalog');
  await fs.outputFile(path.join(root, 'plugins/demo/tools/run.mjs'), 'console.log(1);');
  const snapshot = (version = '1.0.0') => createCatalogSnapshotFixture(root, 'demo', [], 'demo', (manifest) => {
    manifest.version = version;
    manifest.platforms = ['codex'];
    manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' }, token: { type: 'string', sensitive: true } } };
    manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
      routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { scope: 'common', keys: ['mode'] } }, manifest);
  });
  await snapshot();
  const cli = await activateCatalog(root);
  const file = resolvePluginConfigStorePath({ cwd, env, sourceId: 'team', pluginName: 'demo', scope: 'user' });
  return { ...cli, file, home: layout.awHomeDir, root, env, snapshot, cwd };
}

async function activateCatalog(root: string) {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const run = async (args: string[], input?: unknown) => {
    const io = createCapturedCliIo();
    const exitCode = await runCli(args.includes('--progress-jsonl') ? args : [...args, '--json'], { cwd, env, io: io.io, interactive: false,
      ...(input === undefined ? {} : { stdin: Readable.from([Buffer.isBuffer(input) ? input : JSON.stringify(input)]) }) });
    return { exitCode, ...JSON.parse(io.readStdout()), stderr: io.readStderr() };
  };
  const profile = (args: string[], input?: unknown) => run(['config', 'profile', ...args], input);
  return { run, profile };
}

async function profileEntry(id: string, set: Record<string, unknown>) {
  const { env } = getCurrentSourceTestIsolation();
  const sourceIdentity = await withResolvedCatalogPlugin({ selector: id, cliVersion: '1.0.0', env,
    consume: ({ plugin }) => plugin.sourceIdentity! });
  return { binding: { kind: 'source', sourceIdentity }, common: { set } };
}

async function hostPackageFixture() {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  const root = path.join(cwd, 'catalog');
  await fs.outputFile(path.join(root, 'plugins/demo/tools/run.mjs'), 'console.log(1);');
  await fs.outputFile(path.join(root, 'plugins/demo/skills/demo/SKILL.md'), '---\nname: demo\ndescription: Demo.\n---\nDemo.\n');
  await fs.outputFile(path.join(root, 'plugins/demo/skills/demo/README.md'), '# Demo\n');
  const snapshot = (version: string) => createDependencyCatalogSnapshotFixture(root, [
    { name: 'demo', configureManifest(manifest) {
      manifest.version = version;
      manifest.platforms = ['generic'];
      manifest.extensions = undefined;
      manifest.skills = './skills';
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' } } };
      manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
        routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { scope: 'common', keys: ['mode'] } }, manifest);
    } },
    { name: 'uninstalled', configureManifest(manifest) {
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
    } },
    { name: 'other' },
  ]);
  await snapshot('1.0.0');
  const cli = await activateCatalog(root);
  const upgrade = async () => {
    await snapshot('2.0.0');
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  };
  return { ...cli, env, cwd, upgrade };
}

describe('public configuration profiles', () => {
  it('previews prune without the write lock, confirms file-only removal, then returns a no-op', async () => {
    const { profile, run, file, home, env } = await fixture();
    const saved = path.join(home, 'config-profiles/default.json');
    expect((await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { token: 'local-secret', mode: 'keep' } })).exitCode).toBe(0);
    const document = await fs.readJson(saved);
    Object.assign(document.plugins[pluginId].common.set, { legacy: 'private-legacy', token: 'private-secret' });
    await fs.writeJson(saved, document);
    const before = await fs.readFile(file);
    const args = ['prune', 'default'];
    const shown = await profile(['show', 'default']);
    expect(shown.data).toMatchObject({ status: 'invalid', canEdit: true, obsoleteCount: 1, blockingIssueCount: 1,
      prunableIssueCount: 2, issues: [{ kind: 'unknownField' }, { kind: 'sensitiveField' }] });
    const preview = await withAwHomeMutationLock({ env, action: () => profile([...args, '--dry-run']) });
    expect(preview).toMatchObject({ exitCode: 0, command: 'config.profile.prune', data: { dryRun: true,
      confirmation: { required: true, effects: [{ code: 'pruneConfigProfile' }] }, remainingBlockingIssues: [],
      removedIssues: [{ kind: 'unknownField' }, { kind: 'sensitiveField' }] } });
    expect(await profile(args)).toMatchObject({ exitCode: 3, diagnostics: [{ code: 'confirmationRequired' }] });
    expect(await fs.readJson(saved)).toEqual(document);
    const result = await profile([...args, '--yes']);
    expect(result).toMatchObject({ exitCode: 0, data: { configWrite: 'notStarted' } });
    expect(JSON.stringify([shown, preview, result])).not.toMatch(/private-|local-secret/u);
    expect((await fs.readJson(saved)).plugins[pluginId].common.set).toEqual({ mode: 'keep' });
    expect(await fs.readFile(file)).toEqual(before);
    const stat = await fs.stat(saved);
    expect(await profile(args)).toMatchObject({ exitCode: 0, data: { removedIssues: [], confirmation: { required: false, provided: false, effects: [] } } });
    expect((await fs.stat(saved)).ino).toBe(stat.ino);
    document.plugins = { 'lost/plugin': document.plugins[pluginId] };
    await fs.writeJson(saved, document);
    const missing = await profile([...args, '--yes']);
    expect(missing).toMatchObject({ exitCode: 3, data: { removedIssues: [], remainingBlockingIssues: [{ kind: 'sourceMissing', prunable: false }] } });
    expect(JSON.stringify(missing)).not.toContain('private-');
    expect(await fs.readJson(saved)).toEqual(document);
  });

  it('refreshes a command package when active prune removes an invalid override', async () => {
    const { profile, run, file, home } = await fixture();
    const saved = path.join(home, 'config-profiles/default.json');
    expect((await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { mode: 'custom', token: 'secret' } })).exitCode).toBe(0);
    expect((await run(['command', 'package', 'sync', pluginId, '--yes'])).exitCode).toBe(0);
    const document = await fs.readJson(saved);
    document.plugins[pluginId].common.set.mode = { privateKey: 'private' };
    await fs.writeJson(saved, document);
    const result = await profile(['prune', 'default', '--yes', '--progress-jsonl']);
    expect(result).toMatchObject({ exitCode: 0, data: { configWrite: 'succeeded', removedIssues: [{ kind: 'invalidValue', reasonCode: 'type' }],
      apply: { commandResults: [{ state: 'completed', action: 'updated' }] } } });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(JSON.parse(result.stderr.trim().split('\n').at(-1))).toMatchObject({ operationId: result.data.operationId, status: 'done' });
    expect((await fs.readJson(saved)).plugins).toEqual({});
    expect((await fs.readJson(file)).common).toEqual({ token: 'secret' });
    expect(await profile(['prune', 'default', '--apply-only', '--yes'])).toMatchObject({ exitCode: 0, data: { configWrite: 'notStarted' } });
  });

  it('blocks overwriting damaged non-default profiles but permits confirmed deletion', async () => {
    const { profile, home } = await fixture();
    const file = path.join(home, 'config-profiles/old.json');
    for (const [bytes, code] of [['{"schemaVersion":1}', 'profileVersionUnsupported'], ['{', 'profileInvalid']] as const) {
      await fs.outputFile(file, bytes);
      expect.soft(await profile(['show', 'old'])).toMatchObject({ data: { invalidCode: code, canEdit: false,
        safeRegularFile: true, canRebuildFromCurrent: false } });
      const result = await profile(['update', 'old', '--from', 'current', '--yes']);
      expect.soft(result).toMatchObject({ status: 'blocked', exitCode: 3, diagnostics: [{ code }] });
      expect.soft(await fs.readFile(file, 'utf8')).toBe(bytes);
      expect((await profile(['delete', 'old', '--yes'])).exitCode).toBe(0);
      expect(await fs.pathExists(file)).toBe(false);
    }
  });

  it('rebuilds only a safe damaged default from current after confirmation', async () => {
    const { profile, run, home } = await fixture();
    const saved = path.join(home, 'config-profiles/default.json');
    expect((await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { mode: 'keep' } })).exitCode).toBe(0);
    const args = ['update', 'default', '--from', 'current'];
    for (const bytes of ['{', '{"schemaVersion":1}']) {
      await fs.writeFile(saved, bytes);
      expect(await profile(['show', 'default'])).toMatchObject({ exitCode: 0, data: { status: 'invalid', canEdit: false, safeRegularFile: true, canRebuildFromCurrent: true } });
      expect(await profile([...args, '--dry-run'])).toMatchObject({ exitCode: 0,
        data: { confirmation: { required: true, effects: [{ code: 'replaceConfigProfile' }] } } });
      expect(await profile(args)).toMatchObject({ exitCode: 3, diagnostics: [{ code: 'confirmationRequired' }] });
      expect(await fs.readFile(saved, 'utf8')).toBe(bytes);
      expect(await profile([...args, '--yes'])).toMatchObject({ exitCode: 0 });
      expect(await fs.readJson(saved)).toMatchObject({ schemaVersion: 2, id: 'default', plugins: { [pluginId]: { common: { set: { mode: 'keep' } } } } });
    }
    const foreign = saved + '.original';
    await fs.rename(saved, foreign);
    const reject = async () => {
      expect(await profile(['show', 'default'])).toMatchObject({ data: { status: 'invalid', safeRegularFile: false, canRebuildFromCurrent: false } });
      expect(await profile([...args, '--yes'])).toMatchObject({ exitCode: 3 });
    };
    if (process.platform !== 'win32') {
      await fs.symlink(foreign, saved);
      await reject();
      expect((await fs.lstat(saved)).isSymbolicLink()).toBe(true);
      await fs.unlink(saved);
    }
    await fs.mkdir(saved);
    await reject();
    expect((await fs.stat(saved)).isDirectory()).toBe(true);
  });

  it('unsets only an existing residual key and synchronizes the active profile', async () => {
    const { run, file, home } = await fixture();
    const patch = ['plugin', 'config', 'patch', pluginId, '--value-stdin'];
    expect((await run(patch, { set: { mode: 'live' } })).exitCode).toBe(0);
    const saved = path.join(home, 'config-profiles/default.json');
    const document = await fs.readJson(saved);
    const store = await fs.readJson(file);
    document.plugins[pluginId].common.set.legacy = store.common.legacy = 'private';
    await fs.writeJson(saved, document);
    await fs.writeJson(file, store);
    const change = (common: object) => run(patch, { layers: { common } });
    expect((await change({ set: { legacy: 'no' } })).exitCode).toBe(2);
    expect((await change({ unset: ['absent'] })).exitCode).toBe(2);
    const result = await run([...patch, '--apply', '--yes'], { layers: { common: { unset: ['legacy'] } } });
    expect(result).toMatchObject({ exitCode: 0, data: { configWrite: 'succeeded',
      apply: { state: 'skipped', reason: 'noEffectiveConfigChange' } } });
    expect(JSON.stringify(result)).not.toContain('private');
    expect((await fs.readJson(file)).common).toEqual({ mode: 'live' });
    expect((await fs.readJson(saved)).plugins[pluginId].common.set).toEqual({ mode: 'live' });
  });

  it('preserves disabled layers on single-layer resets except the explicitly cleared layer', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    const root = path.join(cwd, 'catalog');
    await createCatalogSnapshotFixture(root, 'demo', [], 'demo', manifest => {
      manifest.platforms = ['codex', 'pi', 'claude'];
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
    });
    const { run, profile } = await activateCatalog(root);
    await setTargets({ cwd, env, scope: 'user' }, ['codex', 'pi', 'claude']);
    const patch = (mode: string) => ({ set: { mode } });
    expect((await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { layers: { common: patch('shared'),
      platforms: { codex: patch('active'), pi: patch('keep'), claude: patch('reset') } } })).exitCode).toBe(0);
    await setTargets({ cwd, env, scope: 'user' }, ['codex']);
    expect((await profile(['show', 'default'])).data.inactiveLayerCount).toBe(2);
    const saved = path.join(layout.awHomeDir, 'config-profiles/default.json');
    for (const platform of ['codex', undefined, 'claude']) {
      const args = ['plugin', 'config', 'reset', pluginId, '--yes', ...platform ? ['--platform', platform] : []];
      expect((await run(args)).exitCode).toBe(0);
      expect.soft((await fs.readJson(saved)).plugins[pluginId]?.platforms).toEqual({
        pi: patch('keep'), ...platform !== 'claude' && { claude: patch('reset') },
      });
    }
    expect((await run(['plugin', 'config', 'purge', pluginId, '--yes'])).exitCode).toBe(0);
    expect((await fs.readJson(saved)).plugins).toEqual({});
  });

  it('preserves disabled layers when single-layer reset deletes the last valid Store layer or finds an absent Store', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    const root = path.join(cwd, 'catalog');
    await createCatalogSnapshotFixture(root, 'demo', [], 'demo', manifest => {
      manifest.platforms = ['codex', 'pi', 'claude'];
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
    });
    const { run, profile } = await activateCatalog(root);
    await setTargets({ cwd, env, scope: 'user' }, ['codex', 'pi', 'claude']);
    const patch = (mode: string) => ({ set: { mode } });
    expect((await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { layers: {
      common: patch('shared'), platforms: { pi: patch('keep'), claude: patch('reset') },
    } })).exitCode).toBe(0);
    expect((await profile(['save', 'work', '--name', 'Work'])).exitCode).toBe(0);
    // Clear live Store and disable pi/claude before applying work so live Store only holds common.
    expect((await run(['plugin', 'config', 'purge', pluginId, '--yes'])).exitCode).toBe(0);
    await setTargets({ cwd, env, scope: 'user' }, ['codex']);
    expect((await profile(['apply', 'work', '--no-apply', '--yes'])).exitCode).toBe(0);
    const workFile = path.join(layout.awHomeDir, 'config-profiles/work.json');
    const storeFile = path.join(layout.awHomeDir, 'plugin-config/team/demo/config.json');
    // Case 1A: resetting common deletes the last valid Store layer (deletedFile), yet must preserve pi & claude.
    const resetCommon = await run(['plugin', 'config', 'reset', pluginId, '--yes']);
    expect(resetCommon).toMatchObject({ exitCode: 0, data: { resetDisposition: 'deletedFile' } });
    expect.soft((await fs.readJson(workFile)).plugins[pluginId]?.platforms).toEqual({
      pi: patch('keep'), claude: patch('reset'),
    });
    // Case 1B: resetting an active layer when Store is absent (absent) must preserve pi & claude.
    const resetAbsent = await run(['plugin', 'config', 'reset', pluginId, '--platform', 'codex', '--yes']);
    expect(resetAbsent).toMatchObject({ exitCode: 0, data: { resetDisposition: 'absent' } });
    expect.soft((await fs.readJson(workFile)).plugins[pluginId]?.platforms).toEqual({
      pi: patch('keep'), claude: patch('reset'),
    });
    // Case 1C: Store contains only disabled claude; resetting --platform claude (deletedFile) removes claude but keeps pi.
    const sourceIdentity = (await fs.readJson(workFile)).plugins[pluginId].binding.sourceIdentity;
    await fs.outputJson(storeFile, {
      schemaVersion: 6, sourceId: 'team', pluginName: 'demo',
      binding: { kind: 'source', sourceIdentity }, common: {}, platforms: { claude: { mode: 'reset' } },
    });
    const resetClaude = await run(['plugin', 'config', 'reset', pluginId, '--platform', 'claude', '--yes']);
    expect(resetClaude).toMatchObject({ exitCode: 0, data: { resetDisposition: 'deletedFile' } });
    expect.soft((await fs.readJson(workFile)).plugins[pluginId]?.platforms).toEqual({ pi: patch('keep') });
    // Whole-file broken Store recovery still removes the plugin entry cleanly.
    await fs.outputFile(storeFile, '{corrupt');
    const resetCorrupt = await run(['plugin', 'config', 'reset', pluginId, '--yes']);
    expect(resetCorrupt).toMatchObject({ exitCode: 0, data: { resetDisposition: 'deletedFile' } });
    expect((await fs.readJson(workFile)).plugins).toEqual({});
  });

  it('retains disabled profile settings while clearing local historical keys, including on a disabled layer', async () => {
    const { run, file, home } = await fixture();
    const patch = ['plugin', 'config', 'patch', pluginId, '--value-stdin'];
    expect((await run(patch, { set: { mode: 'live' } })).exitCode).toBe(0);
    const saved = path.join(home, 'config-profiles/default.json');
    const document = await fs.readJson(saved);
    const store = await fs.readJson(file);
    store.common.legacy = 'private';
    store.platforms.codex = { legacy: 'private', mode: 'local' };
    document.plugins[pluginId].platforms = { codex: { set: { mode: 'saved' } } };
    await fs.writeJson(saved, document);
    await fs.writeJson(file, store);
    const unset = { unset: ['legacy'] };
    expect((await run(patch, { layers: { common: unset } })).exitCode).toBe(0);
    expect.soft((await fs.readJson(saved)).plugins[pluginId].platforms).toEqual(document.plugins[pluginId].platforms);
    expect((await run(patch, { layers: { platforms: { codex: unset } } })).exitCode).toBe(0);
    expect((await fs.readJson(file)).platforms.codex).toEqual({ mode: 'local' });
    expect((await fs.readJson(saved)).plugins[pluginId].platforms).toEqual(document.plugins[pluginId].platforms);
  });

  it('rejects invalid live settings as an update source without discarding the saved profile', async () => {
    const { run, profile, file, home } = await fixture();
    expect((await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { mode: 'valid' } })).exitCode).toBe(0);
    const saved = path.join(home, 'config-profiles/default.json');
    const before = await fs.readFile(saved);
    const store = await fs.readJson(file);
    store.common.mode = { privateKey: 'private' };
    await fs.writeJson(file, store);
    const result = await profile(['update', 'default', '--from', 'current', '--yes']);
    expect(result).toMatchObject({ exitCode: 3, status: 'blocked' });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(await fs.readFile(saved)).toEqual(before);
  });

  it('materializes a virtual default, switches the whole workspace, and isolates broken state during recovery', async () => {
    const { run, profile, home, file } = await fixture();
    const dir = path.join(home, 'config-profiles');
    const state = path.join(dir, '_state.json');
    const active = path.join(dir, 'work.json');
    const patch = ['plugin', 'config', 'patch', pluginId, '--value-stdin'];
    const token = 'private-fixture';
    expect(await profile(['list'])).toMatchObject({ data: { activeProfileId: 'default', profiles: [
      { id: 'default', active: true, isDefault: true, isImplicitDefault: true, status: 'matched', pluginCount: 0 },
    ] } });
    expect(await profile(['show', 'default'])).toMatchObject({ data: { document: { schemaVersion: 2, plugins: {} } } });
    expect(await profile(['diff', 'default', '--from', 'current'])).toMatchObject({ data: { isActiveTarget: true, diffs: [] } });
    expect(await fs.pathExists(dir)).toBe(false);
    expect(await run(patch, { set: { token } })).toMatchObject({ exitCode: 0 });
    expect(await fs.readJson(state)).toEqual({ schemaVersion: 1, activeProfileId: 'default' });
    expect((await fs.readJson(path.join(dir, 'default.json'))).plugins).toEqual({});
    expect(await profile(['copy', 'default', 'work', '--name', 'Work'])).toMatchObject({ exitCode: 0 });
    expect(await run(patch, { set: { mode: 'live' } })).toMatchObject({ exitCode: 0 });
    for (const [target, source, change] of [
      ['work', 'default', { kind: 'add', targetValue: 'live' }],
      ['default', 'work', { kind: 'unset', currentValue: 'live', effectiveAfterUnset: { value: 'standard' } }],
    ] as const) {
      const args = [target, '--from', source];
      const diff = await profile(['diff', ...args]);
      expect(diff).toMatchObject({ exitCode: 0, data: { from: source, isActiveTarget: target === 'default', diffs: [change] } });
      expect((await profile(['update', ...args, '--dry-run'])).data.diffs).toEqual(diff.data.diffs);
    }
    expect(await profile(['apply', 'work', '--yes'])).toMatchObject({ exitCode: 0 });
    expect((await fs.readJson(file)).common).toEqual({ token });
    expect((await fs.readJson(state)).activeProfileId).toBe('work');
    expect(await profile(['update', 'work', '--from', 'default', '--yes', '--progress-jsonl'])).toMatchObject({
      exitCode: 0, data: { configWrite: 'succeeded', isActiveTarget: true },
    });
    expect((await fs.readJson(file)).common).toEqual({ mode: 'live', token });
    const document = await fs.readJson(active);
    expect(JSON.stringify(document)).not.toContain(token);
    document.plugins[pluginId].common.set.mode = 'edited';
    expect(await profile(['edit', 'work', '--yes', '--value-stdin', '--no-apply'], document)).toMatchObject({ exitCode: 0 });
    expect((await fs.readJson(file)).common).toEqual({ mode: 'edited', token });
    await fs.writeJson(file, { ...await fs.readJson(file), common: { mode: 'drift', token } });
    expect((await profile(['show', 'work'])).data.status).toBe('drifted');
    expect(await profile(['update', 'work', '--from', 'current', '--yes'])).toMatchObject({ exitCode: 0 });
    expect((await fs.readJson(active)).plugins[pluginId].common.set).toEqual({ mode: 'drift' });
    for (const [id, code] of [['work', 'profileActiveProtected'], ['default', 'profileDefaultProtected']]) {
      expect(await profile(['delete', id!, '--yes'])).toMatchObject({ exitCode: 3, diagnostics: [{ code }] });
    }
    await fs.writeFile(active, '{');
    expect((await run(patch, { set: { mode: 'blocked' } })).exitCode).toBe(3);
    expect((await fs.readJson(file)).common).toEqual({ mode: 'drift', token });
    expect(await run(['plugin', 'config', 'reset', pluginId, '--yes'])).toMatchObject({
      exitCode: 0, diagnostics: expect.arrayContaining([expect.objectContaining({ severity: 'warning', code: 'profileAutoSyncSkipped' })]),
    });
    expect(await fs.readFile(active, 'utf8')).toBe('{');
    await fs.writeFile(state, '{"schemaVersion":99}');
    expect((await profile(['list'])).exitCode).toBe(3);
    expect(await run(['plugin', 'config', 'purge', pluginId, '--yes'])).toMatchObject({
      exitCode: 0, diagnostics: expect.arrayContaining([expect.objectContaining({ severity: 'warning', code: 'profileAutoSyncSkipped' })]),
    });
    expect(await fs.readFile(state, 'utf8')).toBe('{"schemaVersion":99}');
  });

  it('round-trips a saved profile named current through diff, update preview and execution', async () => {
    const { profile, run } = await fixture();
    const set = (mode: string) => run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { mode } });
    expect((await set('saved')).exitCode).toBe(0);
    expect((await profile(['copy', 'default', 'current', '--name', 'Saved'])).exitCode).toBe(0);
    expect((await set('live')).exitCode).toBe(0);
    const args = ['default', '--from', 'profile:current'];
    const preview = await profile(['update', ...args, '--dry-run']);
    expect.soft(preview).toMatchObject({ exitCode: 0, data: { from: 'profile:current',
      diffs: [{ kind: 'change', currentValue: 'live', targetValue: 'saved' }] } });
    const diff = await profile(['diff', ...args]);
    expect.soft(diff.data.from).toBe('profile:current');
    expect.soft(diff.data.diffs).toEqual(preview.data.diffs);
    expect.soft((await profile(['update', 'default', '--from', preview.data.from, '--dry-run'])).data.diffs).toEqual(preview.data.diffs);
    expect(await profile(['update', ...args, '--yes'])).toMatchObject({ exitCode: 0, data: { from: 'profile:current',
      document: { plugins: { [pluginId]: { common: { set: { mode: 'saved' } } } } } } });
  });

  it('isolates a damaged secondary Active manifest when listing profiles and saving unrelated config', async () => {
    const { profile, run, root, env, cwd, home } = await fixture();
    expect((await run(['target', 'set', 'codex', '--force', '--yes'])).exitCode).toBe(0);
    const second = path.join(cwd, 'secondary');
    await createCatalogSnapshotFixture(second, 'extra', [], 'extra', (manifest) => {
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
    });
    await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true },
        { id: 'second', type: 'path', path: second, primary: false }] } });
    await syncCatalogSourceGeneration({ sourceId: 'second', cliVersion: '1.0.0', env });
    const saveMode = (id: string) => run(['plugin', 'config', 'patch', id, '--value-stdin'], { set: { mode: 'saved' } });
    expect(await saveMode(pluginId)).toMatchObject({ exitCode: 0 });
    expect(await profile(['save', 'healthy', '--name', 'Healthy'])).toMatchObject({ exitCode: 0 });
    expect(await saveMode('second/extra')).toMatchObject({ exitCode: 0 });
    expect(await profile(['save', 'mixed', '--name', 'Mixed'])).toMatchObject({ exitCode: 0 });
    const active = path.join(home, 'config-profiles/default.json');
    const peer = (await fs.readJson(active)).plugins['second/extra'];
    await withResolvedCatalogPlugin({ selector: 'second/extra', cliVersion: '1.0.0', env,
      consume: ({ plugin }) => fs.writeFile(plugin.manifestPath, '{') });
    expect(await profile(['list'])).toMatchObject({ exitCode: 0, data: { profiles: [
      { id: 'default', status: 'invalid' }, { id: 'healthy', status: 'matched' }, { id: 'mixed', status: 'invalid' },
    ] } });
    const offline = await run(['plugin', 'config', 'get', pluginId, '--profile', 'mixed']);
    expect(offline).toMatchObject({ exitCode: 0, data: { fields: expect.arrayContaining([
      expect.objectContaining({ key: 'mode', effectiveValue: 'saved' }),
    ]) } });
    expect((await saveMode('second/extra')).exitCode).not.toBe(0);
    for (const [args, patch, expected] of [
      [['set', pluginId, 'mode', '--value-json', '"new"'], undefined, 'new'],
      [['unset', pluginId, 'mode'], undefined, undefined],
      [['patch', pluginId, '--value-stdin'], { set: { mode: 'patched' } }, 'patched'],
      [['patch', pluginId, '--value-stdin'], { layers: { common: { set: { mode: 'multi' } },
        platforms: { codex: { set: { mode: 'override' } } } } }, 'multi'],
    ] as const) {
      const result = await run(['plugin', 'config', ...args], patch);
      expect.soft(result.exitCode, result.stderr).toBe(0);
      const { plugins } = await fs.readJson(active);
      expect.soft(plugins['second/extra']).toEqual(peer);
      if (expected === undefined) expect.soft(plugins[pluginId]).toBeUndefined();
      else expect.soft(plugins[pluginId]?.common.set.mode).toBe(expected);
    }
    expect((await fs.readJson(active)).plugins[pluginId].platforms?.codex.set.mode).toBe('override');
  });

  it('preserves deployment preference recovery instructions for profile reads and preflight', async () => {
    const { profile, home } = await fixture();
    expect(await profile(['save', 'work', '--name', 'work'])).toMatchObject({ exitCode: 0 });
    await fs.writeFile(path.join(home, 'deployment-preferences.json'), '{');
    for (const args of [['list'], ['show', 'work'], ['apply', 'work', '--dry-run'], ['apply', 'work']]) {
      expect.soft(await profile(args), args.join(' ')).toMatchObject({ exitCode: 3, status: 'blocked',
        diagnostics: [{ code: 'deploymentPreferencesInvalid' }],
        nextActions: [{ kind: 'manual', message: expect.stringContaining('deployment-preferences.json') }],
        ...(args[0] === 'apply' && { data: { configWrite: 'notStarted', operationId: expect.any(String) } }),
      });
    }
  });

  it('blocks invalid offline profiles consistently on get and suggestions without exposing values', async () => {
    const { run, profile } = await fixture();
    const { document } = (await profile(['save', 'work', '--name', 'work'])).data;
    document.plugins[pluginId] = await profileEntry(pluginId, { token: 'private-fixture' });
    for (const [code, draft] of [['profileInvalid', { ...document, schemaVersion: 1 }], ['profileNotFound', undefined],
      ['profileSensitiveFieldDenied', document]] as const) {
      const args = draft ? ['--profile-draft-stdin'] : ['--profile', 'absent'];
      for (const read of [['get', pluginId], ['suggestions', pluginId, 'mode']]) {
        const result = await run(['plugin', 'config', ...read, ...args], draft);
        expect.soft(result, read[0]).toMatchObject({ exitCode: 3, status: 'blocked', diagnostics: [{ code }] });
        expect(JSON.stringify(result)).not.toContain('private-fixture');
      }
    }
  });

  it('honors an external abort before deleting a profile', async () => {
    const { profile, cwd, env, home } = await fixture();
    expect((await profile(['save', 'work', '--name', 'work'])).exitCode).toBe(0);
    const io = createCapturedCliIo();
    const exit = await runCli(['config', 'profile', 'delete', 'work', '--yes', '--json'],
      { cwd, env, io: io.io, interactive: false, signal: AbortSignal.abort() });
    expect(exit).toBe(1);
    expect(JSON.parse(io.readStdout())).toMatchObject({ status: 'failed', diagnostics: [{ code: 'operationInterrupted' }] });
    expect(await fs.pathExists(path.join(home, 'config-profiles/work.json'))).toBe(true);
  });

  it('honors an external abort before profile apply can write', async () => {
    const { profile, cwd, env, file } = await fixture();
    const { document } = (await profile(['save', 'work', '--name', 'work'])).data;
    document.plugins[pluginId] = await profileEntry(pluginId, { mode: 'new' });
    expect(await profile(['edit', 'work', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    const io = createCapturedCliIo();
    const exit = await runCli(['config', 'profile', 'apply', 'work', '--no-apply', '--json'],
      { cwd, env, io: io.io, interactive: false, signal: AbortSignal.abort() });
    expect(exit).toBe(1);
    expect(JSON.parse(io.readStdout())).toMatchObject({ status: 'failed', diagnostics: [{ code: 'operationInterrupted' }],
      nextActions: [], data: { operationId: expect.any(String), profileId: 'work', mode: 'save-only',
        configWrite: 'notStarted', apply: { state: 'skipped' }, confirmation: null } });
    expect(await fs.pathExists(file)).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each([['SIGINT', 130], ['SIGTERM', 143]] as const)(
    'reports an unstarted profile when %s interrupts lock contention', async (signal, exitCode) => {
      const { profile, env } = await fixture();
      expect(await profile(['save', 'work', '--name', 'work'])).toMatchObject({ exitCode: 0 });
      await withAwHomeMutationLock({ env, action: async () => {
        setProcessLockTestHooksForTests({ onContention() { process.emit(signal, signal); } });
        try {
          expect(await profile(['apply', 'work'])).toMatchObject({ exitCode, status: 'failed',
            diagnostics: [{ code: 'operationInterrupted' }], nextActions: [],
            data: { operationId: expect.any(String), profileId: 'work', mode: 'apply', confirmation: null,
              configWrite: 'notStarted', configWriteDetails: { writtenPlugins: [] }, apply: { state: 'skipped' } } });
        } finally {
          setProcessLockTestHooksForTests(undefined);
        }
      } });
    });

  it('cancels the running profile renderer before it can finish or run again', async () => {
    const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
    const root = path.join(cwd, 'catalog');
    const log = path.join(cwd, 'renderer.log');
    await fs.outputFile(path.join(root, 'plugins/demo/render.mjs'), `
import fs from 'node:fs';
const { config, allowedOutputKinds } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
if (config.values.mode === 'slow') {
  fs.appendFileSync(${JSON.stringify(log)}, 'start');
  await new Promise(resolve => setTimeout(resolve, 3000));
  fs.appendFileSync(${JSON.stringify(log)}, 'finish');
}
const files = { 'SKILL.md': { text: '---\\nname: demo\\ndescription: Demo skill.\\n---\\nDemo.\\n' }, 'README.md': { text: 'Demo.' } };
console.log(JSON.stringify({ version: 3, omitted: [], unmet: [], components: allowedOutputKinds.includes('skill')
  ? [{ id: 'demo', kind: 'skill', name: 'demo', content: { files } }] : [] }));
`);
    await createCatalogSnapshotFixture(root, 'demo', [], 'demo', (manifest) => {
      manifest.platforms = ['generic'];
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' } } };
      manifest.artifacts = { configKeys: ['mode'] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
    });
    const { run, profile } = await activateCatalog(root);
    expect(await run(['target', 'set', 'generic', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', pluginId, '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
    const { document } = (await profile(['save', 'work', '--name', 'work'])).data;
    document.plugins[pluginId] = await profileEntry(pluginId, { mode: 'slow' });
    expect(await profile(['edit', 'work', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    const io = createCapturedCliIo();
    const controller = new AbortController();
    const applying = runCli(['config', 'profile', 'apply', 'work', '--yes', '--json'],
      { cwd, env, io: io.io, interactive: false, signal: controller.signal });
    try {
      await vi.waitFor(async () => {
        expect(await fs.pathExists(log)).toBe(true);
        expect(await fs.readFile(log, 'utf8')).toBe('start');
      }, { timeout: 10_000 });
    } finally {
      controller.abort();
      expect.soft(await applying).toBe(1);
    }
    expect(await fs.readFile(log, 'utf8')).toBe('start');
    expect(JSON.parse(io.readStdout())).toMatchObject({ status: 'failed', diagnostics: [{ code: 'operationInterrupted' }],
      nextActions: [], data: { operationId: expect.any(String), profileId: 'work', mode: 'apply',
        configWrite: 'notStarted', apply: { state: 'skipped' }, confirmation: null } });
  }, 30_000);

  it.each([false, true])('applies an uninstalled plugin without unrelated host targets (with package: %s)', async (mixed) => {
    const { run, profile, cwd, env, upgrade } = await hostPackageFixture();
    const identity = await withResolvedCatalogPlugin({ selector: pluginId, cliVersion: '1.0.0', env,
      consume: ({ plugin }) => plugin.catalogLogicalIdentity! });
    await addRoot({ scope: 'user', cwd, env }, 'team/other', identity);
    expect(await run(['target', 'set', '--none', '--yes'])).toMatchObject({ exitCode: 0 });
    if (mixed) expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    const ids = mixed ? ['team/uninstalled', pluginId] : ['team/uninstalled'];
    const { document } = (await profile(['save', 'work', '--name', 'Work'])).data;
    for (const id of ids) document.plugins[id] = await profileEntry(id, { mode: 'new' });
    expect(await profile(['edit', 'work', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    if (mixed) await upgrade();
    const args = ['apply', 'work', ...(mixed ? ['--sync'] : [])];
    const preview = await profile([...args, '--dry-run']);
    expect.soft(preview, JSON.stringify(preview.diagnostics)).toMatchObject({ exitCode: 0, data: {
      previewTargets: [], previewCommandPackages: mixed ? [{ action: 'upgrade' }] : [],
    } });
    const result = await profile([...args, '--yes']);
    expect(result, JSON.stringify(result.diagnostics)).toMatchObject({ exitCode: 0, data: {
      configWrite: 'succeeded', apply: { state: 'succeeded', commandResults: mixed ? [{ action: 'updated' }] : [] },
    } });
    expect(await profile(['show', 'work'])).toMatchObject({ data: { status: 'matched' } });
  });

  it('lists the same host and command package version mismatch once per target', async () => {
    const { run, profile, upgrade } = await hostPackageFixture();
    expect(await run(['target', 'set', 'generic', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', pluginId, '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { mode: 'current' } })).toMatchObject({ exitCode: 0 });
    expect(await profile(['save', 'work', '--name', 'work'])).toMatchObject({ exitCode: 0 });
    await upgrade();
    const result = await profile(['apply', 'work', '--dry-run']);
    expect(result.data.previewTargets, JSON.stringify(result.diagnostics)).toMatchObject([{ pluginId, blockerCodes: ['configApplyVersionMismatch'] }]);
  });

  it('returns configurable layers on get and schema, respecting manifest support, exclusions and unavailable preferences', async () => {
    const { run, home } = await fixture();
    const get = () => run(['plugin', 'config', 'get', pluginId]);
    expect.soft(await get()).toMatchObject({ exitCode: 0, data: { configurableLayers: ['common'] } });
    expect(await run(['target', 'set', 'codex', 'generic', '--force', '--yes'])).toMatchObject({ exitCode: 0 });
    expect.soft(await get()).toMatchObject({ exitCode: 0, data: { configurableLayers: ['common', 'codex'] } });
    expect.soft(await run(['plugin', 'config', 'schema', pluginId])).toMatchObject({ exitCode: 0,
      data: { configurableLayers: ['common', 'codex'] } });
    expect(await run(['target', 'exclude', pluginId, '--target', 'codex'])).toMatchObject({ exitCode: 0 });
    expect.soft(await get()).toMatchObject({ exitCode: 0, data: { configurableLayers: ['common'] } });
    await fs.writeFile(path.join(home, 'deployment-preferences.json'), '{');
    const degraded = await get();
    expect(degraded.exitCode).toBe(0);
    expect(degraded.data).not.toHaveProperty('configurableLayers');
  });

  it('upgrades a standalone package with no host targets only after explicit sync confirmation', async () => {
    const { run, profile, env, snapshot, file, cwd } = await fixture();
    // Unrelated host demand must not gate a separately installed command package.
    const identity = await withResolvedCatalogPlugin({ selector: pluginId, cliVersion: '1.0.0', env,
      consume: ({ plugin }) => plugin.catalogLogicalIdentity! });
    await addRoot({ scope: 'user', cwd, env }, 'team/other', identity);
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    const { document } = (await profile(['save', 'work', '--name', 'work'])).data;
    document.plugins[pluginId] = await profileEntry(pluginId, { mode: 'upgraded' });
    expect(await profile(['edit', 'work', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    await snapshot('2.0.0');
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const apply = ['apply', 'work'];
    const blocked = await profile([...apply, '--dry-run']);
    expect(blocked.diagnostics.map(({ code }: { code: string }) => code)).toEqual(['configApplyVersionMismatch']);
    expect(await profile([...apply, '--sync', '--dry-run'])).toMatchObject({ exitCode: 0, data: {
      previewTargets: [], confirmation: { required: true, effects: expect.arrayContaining([expect.objectContaining({ code: 'upgradeCommandPackage' })]) },
      previewCommandPackages: [{ hasPluginIntent: false, action: 'upgrade' }],
    } });
    expect(await profile([...apply, '--sync'])).toMatchObject({ exitCode: 3, nextActions: expect.arrayContaining([
      expect.objectContaining({ kind: 'command', argv: expect.arrayContaining(['--sync']) }),
    ]) });
    expect(await fs.pathExists(file)).toBe(false);
    expect(await profile([...apply, '--sync', '--yes'])).toMatchObject({ exitCode: 0, data: { apply: { state: 'succeeded' } } });
    const command = (await run(['command', 'show', pluginId])).data.commands[0];
    expect(await fs.readJson(path.join(command.resourceRoot, '.aw/runtime-config/common.json')))
      .toMatchObject({ pluginVersion: '2.0.0', effectiveValues: { mode: 'upgraded' } });
  });

  it('rejects retired partial capture arguments, and marks dry runs', async () => {
    const { profile } = await fixture();
    const spec = { id: 'work', name: 'Work', selections: [{ pluginId, layers: [{ layer: 'common' }] }] };
    expect.soft(await profile(['save', 'work', '--layer', 'bogus'])).toMatchObject({ exitCode: 2, diagnostics: [{ code: 'invalidArguments' }] });
    expect(await profile(['save', '--spec-stdin'], spec)).toMatchObject({ exitCode: 2 });
    expect(await profile(['save', 'work', '--name', 'Work'])).toMatchObject({ exitCode: 0 });
    expect.soft(await profile(['save', '--spec-stdin', '--overwrite'], { ...spec, overwrite: true })).toMatchObject({ exitCode: 2 });
    expect.soft(await profile(['apply', 'work', '--dry-run'])).toMatchObject({ data: { dryRun: true } });
    expect.soft(await profile(['delete', 'work'])).toMatchObject({ nextActions: expect.arrayContaining([
      expect.objectContaining({ kind: 'command', argv: expect.arrayContaining(['aw', 'config', 'profile', 'delete', 'work']) }),
    ]) });
  });

  it.each(['apply', 'apply --sync'])('refreshes an OpenCode skill and a shared command package together on %s', async (mode) => {
    const { env, layout } = getCurrentSourceTestIsolation();
    installNativeTestDiscovery({ platforms: ['opencode'], executable: process.execPath });
    const root = path.join(layout.fixtureCwd, 'catalog');
    await fs.outputFile(path.join(root, 'plugins/host/render.mjs'), `
import fs from 'node:fs';
const { config, allowedOutputKinds } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const skill = '---\\nname: demo\\ndescription: Demo skill.\\n---\\n' + config.values.mode + '\\n';
const files = { 'SKILL.md': { text: skill }, 'README.md': { text: '# Demo\\n' } };
console.log(JSON.stringify({ version: 3, omitted: [], unmet: [], components: allowedOutputKinds.includes('skill')
  ? [{ id: 'demo', kind: 'skill', name: 'demo', content: { files } }] : [] }));
`);
    await fs.outputFile(path.join(root, 'plugins/tool/tools/run.mjs'), 'console.log(1);');
    const snapshot = (version: string) => createDependencyCatalogSnapshotFixture(root, [
      { name: 'host', configureManifest(manifest) {
        manifest.platforms = ['opencode'];
        manifest.extensions = undefined;
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' } } };
        manifest.artifacts = { configKeys: ['mode'] };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      } },
      { name: 'tool', configureManifest(manifest) {
        manifest.kind = 'command';
        manifest.version = version;
        manifest.extensions = undefined;
        manifest.config = { schemaVersion: 5, fields: { format: { type: 'string', default: 'text' } } };
        manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
          routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { scope: 'common', keys: ['format'] } }, manifest);
      } },
    ]);
    await snapshot('1.0.0');
    const { run, profile } = await activateCatalog(root);
    expect(await run(['target', 'set', 'opencode', '--force', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', 'team/host', 'team/tool', '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
    const saved = await profile(['save', 'base', '--name', 'base']);
    expect(saved).toMatchObject({ exitCode: 0 });
    const { document } = saved.data;
    document.id = 'fast';
    document.plugins['team/host'] = await profileEntry('team/host', { mode: 'fast' });
    document.plugins['team/tool'] = await profileEntry('team/tool', { format: 'json' });
    expect(await profile(['edit', 'fast', '--create', '--value-stdin'], document)).toMatchObject({ exitCode: 0 });
    const args = ['apply', 'fast'];
    if (mode === 'apply --sync') {
      await snapshot('2.0.0');
      await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
      args.push('--sync');
    }
    const staged = async () => (await fs.readdir(layout.tmpDir))
      .filter((name) => name.startsWith('aw-command-package-') || name.startsWith('aw-deployment-'));
    expect(await profile([...args, '--dry-run'])).toMatchObject({ exitCode: 0, data: {
      previewCommandPackages: [{ selector: 'team/tool', action: mode === 'apply' ? 'update' : 'upgrade' }],
    } });
    expect(await staged()).toEqual([]);
    expect(await profile(args)).toMatchObject({ exitCode: 3, data: { configWrite: 'notStarted', confirmation: { required: true } } });
    expect(await staged()).toEqual([]);
    const result = await profile([...args, '--yes']);
    expect(result, JSON.stringify(result.diagnostics)).toMatchObject({ exitCode: 0, status: 'success', data: {
      configWrite: 'succeeded', apply: { state: 'succeeded', commandResults: [{ selector: 'team/tool', action: 'updated', state: 'completed' }] },
    } });
    expect(await staged()).toEqual([]);
    const skill = path.join(env.XDG_CONFIG_HOME!, 'opencode/plugins/aw-team-host/skills/demo/SKILL.md');
    expect(await fs.readFile(skill, 'utf8')).toContain('fast');
    const tool = await run(['command', 'show', 'team/tool']);
    expect(await fs.readJson(path.join(tool.data.commands[0].resourceRoot, '.aw/runtime-config/common.json')))
      .toMatchObject({ effectiveValues: { format: 'json' } });
  }, 30_000);

  it('keeps recovery warnings in diagnostics and verbose stderr exclusively in the progress protocol', async () => {
    const { env, root, run, profile, snapshot, cwd } = await fixture();
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { mode: 'review' } })).toMatchObject({ exitCode: 0 });
    expect(await profile(['save', 'review', '--name', 'review'])).toMatchObject({ exitCode: 0 });
    await fs.outputFile(path.join(root, 'plugins/demo/tools/run.mjs'), 'console.log(2);');
    await snapshot();
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    await fs.ensureDir(path.join(cwd, '.git'));
    const identity = await withResolvedCatalogPlugin({ selector: pluginId, cliVersion: '1.0.0', env,
      consume: ({ plugin }) => plugin.catalogLogicalIdentity! });
    await addRoot({ scope: 'project', cwd, env }, pluginId, identity);
    const recovery = await import('../../src/lifecycle/operation.js');
    const prepare = recovery.prepareRecovery;
    const warning = 'Review the shared output.';
    const spy = vi.spyOn(recovery, 'prepareRecovery').mockImplementationOnce(async (...args) => {
      const plan = await prepare(...args);
      plan.warnings.push(warning);
      return plan;
    });
    try {
      const result = await profile(['apply', 'review', '--context', 'project', '--progress-jsonl', '--verbose', '--dry-run']);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', message: warning }));
      expect(result.data.upgradeBlockers).toMatchObject([{ kind: 'commandPackage', code: 'sourceContentMismatch' }]);
      for (const line of result.stderr.trim().split('\n')) expect(JSON.parse(line).protocol).toBe('aw.progress.v1');
      expect(result.data.previewCommandPackages).toMatchObject([{ hasPluginIntent: true }]);
    } finally { spy.mockRestore(); }
  });

  it('redacts unknown profile values and preserves the operation ID and v3 result on failed preflight', async () => {
    const { profile, home, file } = await fixture();
    const pathToProfile = path.join(home, 'config-profiles/stale.json');
    const unknown = 'private-unknown-fixture';
    const binding = { kind: 'source', sourceIdentity: 'sha256:' + 'a'.repeat(64) };
    await fs.outputJson(pathToProfile, { schemaVersion: 2, id: 'stale', name: 'Stale',
      plugins: { [pluginId]: { binding, common: { set: { mode: unknown } } } } });
    const show = await profile(['show', 'stale']);
    expect(show.data).toMatchObject({ status: 'invalid', redactedFields: [{ pluginId, layer: 'common', fieldKey: 'mode' }], document: { plugins: {
      [pluginId]: { common: { set: { mode: '[redacted]' } } },
    } } });
    expect(JSON.stringify(show)).not.toContain(unknown);
    const failure = await profile(['apply', 'stale', '--progress-jsonl', '--verbose']);
    expect(failure).toMatchObject({ exitCode: 3, data: { operationId: expect.any(String), configWrite: 'notStarted',
      previewTargets: [], previewCommandPackages: [], confirmation: null, apply: { schemaVersion: 3, nodeResults: [], rootResults: [], commandResults: [] } } });
    expect(JSON.parse(failure.stderr.trim().split('\n').at(-1))).toMatchObject({
      operationId: failure.data.operationId, protocol: 'aw.progress.v1', operationKind: 'profile', stage: 'verify', status: 'blocked' });
    expect(JSON.stringify(failure)).not.toContain(unknown);
    expect(await fs.pathExists(file)).toBe(false);
  });

  it('captures, edits and previews offline, gates publication, then emits a single public receipt with isolated progress', async () => {
    const { run, profile, file, home } = await fixture();
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { token: 'private' } })).toMatchObject({ exitCode: 0 });
    const saved = await profile(['save', 'base', '--name', 'base']);
    expect(saved, JSON.stringify(saved)).toMatchObject({ exitCode: 0, data: { excludedSensitiveFields: [{ fieldKey: 'token' }], confirmation: null } });
    const document = (await profile(['show', 'base'])).data.document;
    expect(document.plugins).toEqual({});
    document.id = 'fast';
    document.plugins[pluginId] = await profileEntry(pluginId, { mode: 'speed' });
    const edit = ['edit', 'fast', '--create', '--value-stdin'];
    expect(await profile([...edit, '--dry-run'], document)).toMatchObject({ exitCode: 0 });
    expect(await fs.pathExists(path.join(home, 'config-profiles/fast.json'))).toBe(false);
    expect(await profile(edit, document)).toMatchObject({ exitCode: 0 });
    expect(await profile(['show', 'fast'])).toMatchObject({ data: { status: 'drifted', document, changedFieldCount: 1, diffs: [{ kind: 'add' }] } });
    expect(await profile(['list'])).toMatchObject({ data: { profiles: [{ id: 'base' }, { id: 'default', active: true }, { id: 'fast' }] } });
    const apply = ['apply', 'fast', '--context', 'user', '--progress-jsonl'];
    const preview = await profile([...apply, '--dry-run']);
    expect(preview).toMatchObject({ exitCode: 0, data: { confirmation: { required: true }, previewTargets: [],
      previewCommandPackages: [{ selector: pluginId, hasPluginIntent: false, includeCommon: true, action: 'update' }] } });
    const blocked = await profile(apply);
    expect(blocked).toMatchObject({ exitCode: 3, status: 'blocked', diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      data: { configWrite: 'notStarted', previewCommandPackages: preview.data.previewCommandPackages } });
    expect((await fs.readJson(file)).common).toEqual({ token: 'private' });
    const result = await profile([...apply, '-y']);
    expect(result).toMatchObject({ exitCode: 0, schemaVersion: 2, command: 'config.profile.apply', status: 'success', data: {
      profileId: 'fast', mode: 'apply', configWrite: 'succeeded', configWriteDetails: { writtenPlugins: [pluginId] },
      apply: { schemaVersion: 3, nodeResults: [], rootResults: [], commandResults: [{ state: 'completed', action: 'updated' }] },
    } });
    const steps = result.stderr.trim().split('\n').map((line: string) => JSON.parse(line)).filter((frame: { pluginId?: string }) => frame.pluginId === pluginId);
    for (const stage of ['config-write', 'deliver']) {
      expect(steps.filter((frame: { stage: string }) => frame.stage === stage)).toMatchObject([
        { status: 'pending', total: expect.any(Number) }, { status: 'running' }, { status: 'done', total: expect.any(Number) },
      ]);
    }
    for (const receipt of [blocked, result]) {
      const frames = receipt.stderr.trim().split('\n').map((line: string) => JSON.parse(line));
      for (const frame of frames) expect(frame).toMatchObject({ event: 'progress', operationId: receipt.data.operationId, protocol: 'aw.progress.v1' });
    }
    expect(await profile([...apply, '--apply-only', '--sync', '--no-progress'])).toMatchObject({ exitCode: 0, stderr: '', data: { configWrite: 'notStarted' } });
    expect(await profile(['update', 'base', '--from', 'current', '--yes'])).toMatchObject({ data: {
      document: { plugins: { [pluginId]: { common: { set: { mode: 'speed' } } } } },
    } });
    expect(await profile(['apply', 'base', '--no-apply'])).toMatchObject({ exitCode: 0, data: {
      configWrite: 'succeeded', confirmation: null, apply: { schemaVersion: 3, state: 'skipped', skipReason: 'saveOnly', nodeResults: [], rootResults: [], commandResults: [] },
    } });
    expect(await profile(['delete', 'fast'])).toMatchObject({ exitCode: 3 });
    expect(await profile(['delete', 'fast', '--yes'])).toMatchObject({ exitCode: 0 });
    expect((await fs.readJson(file)).common).toEqual({ mode: 'speed', token: 'private' });
  }, 30_000);
});

describe('plugin configuration and streaming write commands', () => {
  const patch = ['plugin', 'config', 'patch', pluginId, '--value-stdin'];
  const secret = 'private-fixture-value';
  const payload = { layers: { common: { set: { mode: 'fast', token: secret } }, platforms: { codex: { set: { mode: 'slow' } } } } };

  it('clears input bytes on parse errors and rejects mixed shapes before saving any layer', async () => {
    const { run, file } = await fixture();
    expect(await run(['target', 'set', 'codex', '--force', '--yes'])).toMatchObject({ exitCode: 0 });
    const malformed = Buffer.from(JSON.stringify(payload).slice(0, -1));
    expect(await run(patch, malformed)).toMatchObject({ exitCode: 2 });
    expect.soft(malformed.every(byte => byte === 0)).toBe(true);
    expect(await run([...patch, '--platform', 'codex'], payload)).toMatchObject({ exitCode: 2 });
    for (const invalid of [{ ...payload, unset: ['mode'] }, { layers: {} }, { layers: { ...payload.layers,
      platforms: { codex: { set: { mode: 42 } } } } }]) {
      expect(await run(patch, invalid)).toMatchObject({ exitCode: 2 });
    }
    expect(await fs.pathExists(file)).toBe(false);
  });

  it('reviews all layers before a single commit and shared package refresh, without disclosing credentials', async () => {
    const { run, file, home } = await fixture();
    expect(await run(['target', 'set', 'codex', '--force', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    const args = [...patch, '--apply', '--progress-jsonl', '--json'];
    const bytes = Buffer.from(JSON.stringify(payload));
    const blocked = await run(args, bytes);
    expect(JSON.stringify(blocked)).not.toContain(secret);
    expect(blocked).toMatchObject({ exitCode: 3, status: 'blocked', data: { configWrite: 'notStarted',
      confirmation: { required: true, effects: expect.arrayContaining([expect.objectContaining({ impact: 'shared' })]) } } });
    expect(bytes.every(byte => byte === 0)).toBe(true);
    expect(await fs.pathExists(file)).toBe(false);
    let commits = 0;
    setAtomicConfigAfterRenameHookForTests(async target => { if (target === file) commits++; });
    try {
      const saved = await run([...args, '--yes'], payload);
      expect(JSON.stringify(saved)).not.toContain(secret);
      expect(saved).toMatchObject({ exitCode: 0, data: { configWrite: 'succeeded', apply: { state: 'succeeded',
        commandResults: [{ state: 'completed', action: 'updated' }] } } });
      expect(commits).toBe(1);
      const snapshot = await fs.readJson(path.join(home, 'config-profiles/default.json'));
      expect(snapshot.plugins[pluginId]).toMatchObject({ common: { set: { mode: 'fast' } }, platforms: { codex: { set: { mode: 'slow' } } } });
      expect(JSON.stringify(snapshot)).not.toContain(secret);
      expect(await fs.readJson(file)).toMatchObject({ common: payload.layers.common.set, platforms: { codex: { mode: 'slow' } } });
    } finally { setAtomicConfigAfterRenameHookForTests(undefined); }
    const status = await run(['plugin', 'status', pluginId]);
    expect(JSON.stringify(status)).not.toContain(secret);
    expect(status.data.residualConfigs).toMatchObject([{ pluginId, configState: 'valid', layers: ['common', 'codex'], hasSensitive: true }]);
    const refresh = await run([...args, '--yes'], { set: { mode: 'custom' } });
    expect(refresh).toMatchObject({ exitCode: 0, data: { apply: { commandResults: [{ state: 'completed' }] } } });
    expect(refresh.stderr.trim().split('\n').map((line: string) => JSON.parse(line))
      .filter((frame: { pluginId?: string }) => frame.pluginId === pluginId)).toMatchObject([
      { stage: 'config-write', status: 'pending', total: 2 }, { detailKey: 'command-package', status: 'pending', total: 2 },
      { stage: 'config-write', status: 'running' }, { stage: 'config-write', status: 'done' },
      { detailKey: 'command-package', status: 'running' }, { detailKey: 'command-package', status: 'done', current: 2 },
    ]);
    expect(await run(patch, { set: { mode: 'legacy' } })).toMatchObject({ exitCode: 0 });
    expect((await fs.readJson(file)).common.token).toBe(secret);
  });

  it('reports and purges a retired broken document independently of the Catalog, without touching neighbors', async () => {
    const { run, home } = await fixture();
    const id = 'gone/tool';
    const file = path.join(home, 'plugin-config', id, 'config.json');
    const other = path.join(home, 'plugin-config/gone/other/config.json');
    for (const target of [file, other]) await fs.outputFile(target, secret);
    const result = await run(['plugin', 'status', id]);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.data.residualConfigs).toMatchObject([{ pluginId: id, sourceId: 'gone', pluginName: 'tool', configState: 'invalid' }]);
    const purge = ['plugin', 'config', 'purge', id];
    const io = createCapturedCliIo();
    const { env, layout } = getCurrentSourceTestIsolation();
    expect(await runCli([...purge, '--dry-run'], { env, cwd: layout.fixtureCwd, io: io.io })).toBe(0);
    expect(io.readStdout()).toContain('Existed');
    expect(await run(purge)).toMatchObject({ exitCode: 3, data: { confirmation: { required: true, effects: [{ code: 'configPurge' }] } } });
    expect(await run([...purge, '--dry-run'])).toMatchObject({ exitCode: 0, data: { dryRun: true, existed: true } });
    expect(await fs.readFile(file, 'utf8')).toBe(secret);
    for (const deleted of [true, false]) expect(await run([...purge, '--yes'])).toMatchObject({ exitCode: 0, data: { deleted } });
    expect(await fs.pathExists(file)).toBe(false);
    expect(await fs.readFile(other, 'utf8')).toBe(secret);
    expect(await run(['plugin', 'config', 'purge', '../other', '--yes'])).toMatchObject({ exitCode: 2 });
  });

  it('refuses a linked source directory while keeping the foreign configuration intact', async () => {
    const { run, home, cwd } = await fixture();
    const outside = path.join(cwd, 'other');
    const file = path.join(outside, 'tool/config.json');
    await fs.outputFile(file, secret);
    await fs.ensureSymlink(outside, path.join(home, 'plugin-config/gone'), 'junction');
    expect((await run(['plugin', 'config', 'purge', 'gone/tool', '--yes'])).exitCode).toBe(3);
    expect(await fs.readFile(file, 'utf8')).toBe(secret);
  });

  it('projects the same minimum used for discovery together with product paths', async () => {
    const { run } = await fixture();
    const list = await run(['target', 'list']);
    expect(list.data.availability).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'opencode', minimumVersion: '2.0.0' }),
      expect.objectContaining({ id: 'codex', minimumVersion: expect.any(String) }),
      expect.objectContaining({ id: 'grok', minimumVersion: null }),
      expect.objectContaining({ id: 'generic', minimumVersion: null, installations: [
        expect.objectContaining({ entry: { kind: 'generic', root: expect.any(String) } }),
      ] }),
    ]));
  });

  it('streams one correlated operation per write, including live plugin and target transitions', async () => {
    const { run, cwd } = await hostPackageFixture();
    const source = path.join(cwd, 'second');
    await createCatalogSnapshotFixture(source, 'second');
    const ids = new Set<string>();
    async function stream(kind: string, args: string[], input?: unknown) {
      const result = await run([...args, '--progress-jsonl', '--yes'], input);
      expect(result.exitCode, args.join(' ') + JSON.stringify(result.diagnostics)).toBe(0);
      const frames = result.stderr.trim().split('\n').map((line: string) => JSON.parse(line));
      expect(frames[0]).toMatchObject({ stage: 'preflight', status: 'running' });
      expect(frames.at(-1)).toMatchObject({ stage: 'verify', status: 'done' });
      expect(ids.has(result.data.operationId)).toBe(false);
      ids.add(result.data.operationId);
      for (const frame of frames) expect(frame).toMatchObject({ operationKind: kind, protocol: 'aw.progress.v1',
        event: 'progress', operationId: result.data.operationId, status: expect.any(String) });
      return frames;
    }
    await stream('source', ['source', 'add', 'second', '--path', source]);
    await stream('source', ['source', 'update', 'second', '--no-auto-check']);
    await stream('source', ['source', 'sync', 'second']);
    await stream('source', ['source', 'remove', 'second']);
    await stream('target', ['target', 'set', 'generic', '--apply']);
    const installed = await stream('lifecycle', ['plugin', 'install', pluginId, '--scope', 'user']);
    const delivery = installed.filter((frame: { target?: string; pluginId?: string }) => frame.target === 'generic' && frame.pluginId === pluginId);
    expect(delivery).toEqual(expect.arrayContaining([expect.objectContaining({ stage: 'deliver', status: 'running' })]));
    expect(delivery.at(-1)).toMatchObject({ stage: 'deliver', status: 'done' });
    await stream('lifecycle', ['plugin', 'sync', pluginId]);
    const publication = await stream('command-package', ['command', 'package', 'sync', pluginId]);
    expect(publication.filter((frame: { pluginId?: string }) => frame.pluginId === pluginId)).toMatchObject([
      { stage: 'deliver', status: 'pending', total: 1 }, { stage: 'deliver', status: 'running' }, { stage: 'deliver', status: 'done' },
    ]);
    const saved = await stream('config', patch, { set: { mode: 'custom' } });
    expect(saved.filter((frame: { pluginId?: string }) => frame.pluginId === pluginId)).toMatchObject([
      { stage: 'config-write', status: 'pending', total: 1 }, { status: 'running' }, { status: 'done', current: 1 },
    ]);
    const applied = await stream('config', ['plugin', 'config', 'apply', pluginId]);
    expect(applied.filter((frame: { detailKey?: string }) => frame.detailKey === 'command-package')).toMatchObject([
      { status: 'pending' }, { status: 'running' }, { status: 'done' },
    ]);
    await stream('config', ['plugin', 'config', 'reset', pluginId]);
    await stream('config', ['plugin', 'config', 'purge', 'gone/tool']);
    for (const verb of ['exclude', 'include']) {
      const changed = await stream('target', ['target', verb, pluginId, '--target', 'generic', '--apply']);
      expect(changed.filter((frame: { target?: string }) => frame.target === 'generic')).toMatchObject([
        { status: 'pending', total: expect.any(Number) }, { status: 'running' }, { status: 'done' },
      ]);
    }
    await stream('lifecycle', ['plugin', 'remove', pluginId, '--scope', 'user']);
  });
});

it('synchronizes only the written plugin and blocks invalid sources before overwriting a profile', async () => {
  const { profile, run, home, file } = await fixture();
  const dir = path.join(home, 'config-profiles');
  const active = path.join(dir, 'default.json');
  expect(await profile(['copy', 'default', 'other', '--name', 'Other'])).toMatchObject({ exitCode: 0 });
  const other = path.join(dir, 'other.json');
  for (const version of [1, 3]) {
    const bytes = JSON.stringify({ schemaVersion: version });
    await fs.writeFile(other, bytes);
    const before = await fs.readFile(active);
    for (const args of [['update', 'default', '--from', 'other', '--yes'], ['diff', 'default', '--from', 'other'],
      ['copy', 'other', 'bad', '--name', 'Bad'], ['apply', 'other', '--yes']]) {
      expect(await profile(args)).toMatchObject({ exitCode: 3, diagnostics: [{ code: 'profileVersionUnsupported' }] });
    }
    expect(await fs.readFile(other, 'utf8')).toBe(bytes);
    expect(await fs.readFile(active)).toEqual(before);
    expect(await profile(['delete', 'other', '--yes'])).toMatchObject({ exitCode: 0, data: { deleted: true } });
    expect(await fs.pathExists(other)).toBe(false);
  }
  const set = ['plugin', 'config', 'set', pluginId, 'mode', '--value-json', '"live"'];
  for (const clear of [['unset', pluginId, 'mode'], ['reset', pluginId, '--yes'], ['purge', pluginId, '--yes']]) {
    expect((await run(set)).exitCode).toBe(0);
    expect((await fs.readJson(active)).plugins[pluginId].common.set).toEqual({ mode: 'live' });
    expect((await run(['plugin', 'config', ...clear])).exitCode).toBe(0);
    expect((await fs.readJson(active)).plugins).toEqual({});
  }
  const state = path.join(dir, '_state.json');
  for (const bytes of ['{"schemaVersion":1,"activeProfileId":"default","activeProfileId":"other"}', '{"schemaVersion":2}']) {
    await fs.writeFile(state, bytes);
    expect(await run(set)).toMatchObject({ exitCode: 3, diagnostics: [{ code: 'profileStateInvalid' }] });
    expect(await fs.pathExists(file)).toBe(false);
    expect(await fs.readFile(state, 'utf8')).toBe(bytes);
  }
  if (process.platform !== 'win32') {
    await fs.unlink(state);
    await fs.symlink(other, state);
    expect((await run(set)).exitCode).toBe(3);
    expect((await fs.lstat(state)).isSymbolicLink()).toBe(true);
  }
});

it('retries a cleared command package after the last saved value disappeared', async () => {
  const { run, profile, file } = await fixture();
  expect((await profile(['save', 'empty', '--name', 'Empty'])).exitCode).toBe(0);
  expect((await run(['plugin', 'config', 'patch', pluginId, '--value-stdin'], { set: { mode: 'custom' } })).exitCode).toBe(0);
  expect((await run(['command', 'package', 'sync', pluginId, '--yes'])).exitCode).toBe(0);
  const args = ['update', 'default', '--from', 'empty', '--yes'];
  expect(await profile([...args, '--no-apply'])).toMatchObject({ exitCode: 0, data: { configWrite: 'succeeded' } });
  expect(await fs.pathExists(file)).toBe(false);
  expect(await profile([...args, '--apply-only'])).toMatchObject({ exitCode: 0, data: {
    configWrite: 'notStarted', apply: { state: 'succeeded', commandResults: [{ selector: pluginId, action: 'updated' }] },
  } });
  const command = (await run(['command', 'show', pluginId])).data.commands[0];
  expect(await fs.readJson(path.join(command.resourceRoot, '.aw/runtime-config/common.json')))
    .toMatchObject({ effectiveValues: { mode: 'standard' } });
});
