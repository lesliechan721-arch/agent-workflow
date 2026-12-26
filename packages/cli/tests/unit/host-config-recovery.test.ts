import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import { expect, it, vi } from 'vitest';
import { recoverHostConfig, permitsHostConfigSync } from '../../src/commands/host-config-recovery.js';
import { isCurrentProcessHoldingAwHomeMutationLock, withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { revealHostConfigFolder } from '../../src/ui/reveal-folder.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { useEmptyGitRepositoryFixture } from '../helpers/git-repository-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const createRepository = useEmptyGitRepositoryFixture();
const broken = '\naw[plugins."private-value"]\n';
const now = () => new Date('2026-01-02T03:04:05Z');
const sha8 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 8);

async function fixture() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await createRepository(cwd);
  const file = path.join(cwd, '.codex/config.toml');
  const backup = path.join(env.AW_HOME!, 'quarantine/host-config');
  return { file, backup, options: { cwd, env, target: 'codex' as const, scope: 'project' as const, cliVersion: '1.0.0' } };
}

it('reviews without reacquiring a held lease, writing a backup or exposing configuration', async () => {
  const { file, backup, options } = await fixture();
  await fs.outputFile(file, broken);
  await withAwHomeMutationLock({ env: options.env, action: async () => {
    const result = await recoverHostConfig({ ...options, dryRun: true, apply: true });
    expect(result).toMatchObject({ status: 'success', data: { schemaVersion: 1, operationId: expect.any(String),
      slotPath: file, slotStatus: 'corrupted', parseError: { format: 'toml', line: 2, column: 3, reasonCode: 'hostConfigSyntaxInvalid' },
      dryRun: true, action: 'none', applyRequested: true, apply: null, quarantineStatus: 'notStarted', backupPath: null,
      retainedStagingPath: null, confirmation: { required: true, provided: false,
        effects: [{ code: 'recoverHostConfig', impact: 'selected-scope' }] } } });
    expect(JSON.stringify(result)).not.toContain('private-value');
    expect(await recoverHostConfig(options)).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'confirmationRequired' }] });
  } });
  expect(await fs.readFile(file, 'utf8')).toBe(broken);
  expect(await fs.pathExists(backup)).toBe(false);
});

it.each([false, true])('commits exact bytes exclusively and tolerates a retry (EXDEV %s)', async (forceCrossDevice) => {
  const { file, backup, options } = await fixture();
  const previous = path.join(backup, 'codex-project-20260102T030405Z-' + sha8(broken) + '.toml');
  await fs.outputFile(previous, 'retained');
  await fs.outputFile(file, broken);
  let held = false;
  const result = await recoverHostConfig({ ...options, yes: true }, { now, hooks: {
    forceCrossDevice, beforeMoveToQuarantine: () => { held = isCurrentProcessHoldingAwHomeMutationLock(options.env); },
  } });
  expect(held).toBe(true);
  expect(result).toMatchObject({ status: 'success', data: { action: 'quarantined', quarantineStatus: 'succeeded',
    retainedStagingPath: null, apply: null }, nextActions: [{ argv: ['aw', 'plugin', 'status', '--context', 'project'] }] });
  const saved = result.data.backupPath!;
  expect(path.dirname(saved)).toBe(backup);
  expect(await fs.readFile(previous, 'utf8')).toBe('retained');
  expect(await fs.readFile(saved, 'utf8')).toBe(broken);
  expect(await fs.readdir(path.dirname(file))).toEqual([]);
  expect(await fs.readdir(backup)).toHaveLength(2);
  if (process.platform !== 'win32') {
    expect((await fs.stat(saved)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(backup)).mode & 0o777).toBe(0o700);
  }
  expect(await recoverHostConfig({ ...options, yes: true })).toMatchObject({ status: 'success',
    data: { action: 'absent', quarantineStatus: 'absent', backupPath: null } });
});

it.each([false, true])('keeps the only copy after a post-move failure (EXDEV %s)', async (forceCrossDevice) => {
  const { file, backup, options } = await fixture();
  await fs.outputFile(file, broken);
  const result = await recoverHostConfig({ ...options, yes: true, apply: true }, { hooks: {
    forceCrossDevice, afterMoveBeforeVerify: () => { throw new Error('private-value'); },
  } });
  expect(result).toMatchObject({ status: 'partial', data: { quarantineStatus: 'failed', action: 'moved-unverified',
    retainedStagingPath: expect.any(String), backupPath: null, apply: null } });
  expect(JSON.stringify(result)).not.toContain('private-value');
  expect(await fs.pathExists(file)).toBe(false);
  expect(path.dirname(result.data.retainedStagingPath!)).toBe(forceCrossDevice ? path.dirname(file) : backup);
  expect(await fs.readFile(result.data.retainedStagingPath!, 'utf8')).toBe(broken);
});

it.each([false, true])('backs up the moved version and preserves a subsequent save (EXDEV %s)', async (forceCrossDevice) => {
  const { file, options } = await fixture();
  await fs.outputFile(file, broken);
  const replacement = 'enabled = true';
  const result = await recoverHostConfig({ ...options, yes: true, apply: true }, { now, hooks: {
    forceCrossDevice, beforeMoveToQuarantine: () => fs.writeFile(file, replacement),
    afterMoveBeforeVerify: () => fs.writeFile(file, 'enabled = false'),
  } });
  expect(result).toMatchObject({ status: 'partial', data: { quarantineStatus: 'succeeded', action: 'quarantined',
    apply: null }, diagnostics: [{ code: 'operationReviewStale' }] });
  expect(path.basename(result.data.backupPath!)).toBe('codex-project-20260102T030405Z-' + sha8(replacement) + '.toml');
  expect(await fs.readFile(result.data.backupPath!, 'utf8')).toBe(replacement);
  expect(await fs.readFile(file, 'utf8')).toBe('enabled = false');
});

it.skipIf(process.platform === 'win32')('rejects a last-moment symlink or a redirected quarantine directory', async () => {
  const { file, options, backup } = await fixture();
  const other = path.join(options.cwd, 'other');
  await fs.outputFile(file, broken);
  await fs.ensureDir(other);
  await fs.ensureDir(path.dirname(backup));
  await fs.symlink(other, backup);
  for (const dryRun of [true, false]) {
    expect(await recoverHostConfig({ ...options, dryRun })).toMatchObject({ status: 'blocked',
      data: { quarantineStatus: 'notStarted', action: 'none' }, diagnostics: [{ detail: { reasonCode: 'unsafePath' } }] });
  }
  const run = { ...options, yes: true, apply: true };
  expect((await recoverHostConfig(run)).status).toBe('blocked');
  expect(await fs.readdir(other)).toEqual([]);
  await fs.unlink(backup);
  const moved = path.join(other, 'saved');
  const result = await recoverHostConfig(run, { hooks: { beforeMoveToQuarantine: async () => {
    await fs.rename(file, moved);
    await fs.symlink(moved, file);
  } } });
  expect(result).toMatchObject({ status: 'blocked', data: { quarantineStatus: 'failed', action: 'none',
    backupPath: null, retainedStagingPath: null, apply: null } });
  expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(moved, 'utf8')).toBe(broken);
});

it.each([
  ['absent', 'targetsNotConfigured'], ['empty', 'noTargetsEnabled'], ['other', null],
] as const)('respects %s deployment preferences after a project backup', async (policy, code) => {
  const { options, file } = await fixture();
  await writeIntentFixture(options, { roots: [{ pluginId: 'local/guide' }], targets: policy === 'absent' ? [] : ['pi'] });
  if (policy === 'empty') await setTargets(options, []);
  await fs.outputFile(file, broken);
  const result = await recoverHostConfig({ ...options, yes: true, apply: true });
  expect(result).toMatchObject({ status: code ? 'partial' : 'success', data: { quarantineStatus: 'succeeded',
    apply: { status: code ? 'blocked' : 'success', diagnostics: code ? [{ code, message: expect.stringContaining('aw target set') }] : [],
      data: { nodeResults: [], changes: { outputs: 'none' } } } } });
  expect(await fs.readFile(result.data.backupPath!, 'utf8')).toBe(broken);
  expect(await fs.pathExists(file)).toBe(false);
});

it('requires a separate permission review when the Antigravity file was already absent', async () => {
  const { options } = await fixture();
  const { cwd } = options;
  const source = path.join(cwd, 'catalog');
  const env = { ...options.env, PATH: path.join(cwd, 'bin') };
  await fs.outputFile(path.join(env.PATH, process.platform === 'win32' ? 'agy.exe' : 'agy'), 'fixture', { mode: 0o755 });
  await createDependencyCatalogSnapshotFixture(source, [{ name: 'guide', configureManifest(manifest) {
    manifest.platforms = ['antigravity'];
    manifest.extensions = { permissions: [{ name: 'report', allow: ['aw-other report'] }] };
  } }]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ env, expectedDigest: config.digest, config: { schemaVersion: 2,
    sources: [{ id: 'local', type: 'path', primary: true, path: source }] } });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  const location = { ...options, env, scope: 'user' as const };
  await writeIntentFixture(location, { roots: [{ pluginId: 'local/guide' }], targets: ['antigravity'] });
  const result = await recoverHostConfig({ ...location, target: 'antigravity', yes: true, apply: true },
    { syncRuntime: { nativeCliRunner: async ({ args }) => ({ exitCode: 0, stderr: '', stdout: args.includes('--version') ? 'agy 1.5.14' : '[]' }) } });
  expect(result, JSON.stringify(result.diagnostics)).toMatchObject({ status: 'blocked', data: { quarantineStatus: 'absent',
    confirmation: null, apply: { status: 'blocked', data: { dryRun: true, confirmation: { required: true, provided: false,
      effects: [{ code: 'changeHostPermissions' }] } } } } });
  expect(await fs.pathExists(result.data.slotPath)).toBe(false);
});

it.each([
  ['grok', 'GROK_HOME', '.grok/config.toml'], ['claude', 'CLAUDE_CONFIG_DIR', '.claude/settings.json'],
  ['codex', 'CODEX_HOME', '.codex/config.toml'], ['pi', 'PI_CODING_AGENT_DIR', '.pi/settings.json'],
  ['copilot', 'COPILOT_HOME', '.claude/settings.json'], ['copilot', 'COPILOT_HOME', '.github/copilot/settings.json'],
  ['opencode', 'OPENCODE_CONFIG_DIR', 'opencode.json'], ['opencode', 'OPENCODE_CONFIG_DIR', '.opencode/opencode.json'],
] as const)('rejects %s User roots overlapping repository settings in either context', async (target, key, relative) => {
  const { options } = await fixture();
  const file = path.join(options.cwd, relative);
  const env = { ...options.env, [key]: path.dirname(file) };
  const request = { ...options, env, target, scope: 'user' as const, expectedPath: file };
  await fs.outputFile(file, broken);
  for (const context of ['user', 'project'] as const) {
    expect(await recoverHostConfig({ ...request, context, yes: true })).toMatchObject({ status: 'blocked',
      data: { action: 'none', slotStatus: 'unreadable' }, diagnostics: [{ detail: { reasonCode: 'unsafePath' } }] });
  }
  const spawnLauncher = vi.fn();
  expect(await revealHostConfigFolder({ ...request, spawnLauncher })).toMatchObject({ opened: false, reasonCode: 'unsafePath' });
  expect(spawnLauncher).not.toHaveBeenCalled();
  expect(await fs.readFile(file, 'utf8')).toBe(broken);
});

it('distinguishes missing parents, valid files, limits, aliases and path assertions', async () => {
  const { file, options } = await fixture();
  const run = { ...options, yes: true };
  expect(await recoverHostConfig(run)).toMatchObject({ status: 'success', data: { action: 'absent' } });
  await fs.outputFile(file, 'enabled = true');
  expect(await recoverHostConfig(run)).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'hostConfigNotCorrupted' }] });
  await fs.writeFile(file, Buffer.alloc(1024 * 1024 + 1));
  expect(await recoverHostConfig(run)).toMatchObject({ status: 'blocked', data: { slotStatus: 'unreadable' } });
  await fs.writeFile(file, broken);
  expect(await recoverHostConfig({ ...run, env: { ...run.env, CODEX_HOME: path.dirname(file) } })).toMatchObject({ status: 'blocked' });
  expect(await recoverHostConfig({ ...run, expectedPath: path.join(options.cwd, 'different') }))
    .toMatchObject({ status: 'blocked', diagnostics: [{ code: 'hostConfigPathMismatch' }] });
  expect(await fs.readFile(file, 'utf8')).toBe(broken);
});

it('requires both Grok trust decisions before reading or moving a project file', async () => {
  const { options } = await fixture();
  const file = path.join(options.cwd, '.grok/config.toml');
  const env = { ...options.env, GROK_HOME: path.join(options.cwd, 'grok-home') };
  await fs.outputFile(file, broken);
  const run = { ...options, target: 'grok' as const, env, yes: true };
  const reads = vi.spyOn(fs, 'readFile');
  try {
    expect((await recoverHostConfig(run, { probeGrokScopeAuthorization: async () => 'granted' })).status).toBe('blocked');
    await fs.outputFile(path.join(env.GROK_HOME, 'trusted_folders.toml'),
      '[folders.' + JSON.stringify(options.cwd) + ']\ntrusted = true\ndecided_at = 1\n');
    for (const decision of ['denied', 'unknown'] as const) {
      expect((await recoverHostConfig(run, { probeGrokScopeAuthorization: async () => decision })).status).toBe('blocked');
    }
    expect(reads.mock.calls.some(([name]) => name === file)).toBe(false);
  } finally { reads.mockRestore(); }
  expect(await fs.readFile(file, 'utf8')).toBe(broken);
  expect((await recoverHostConfig(run, { probeGrokScopeAuthorization: async () => 'granted' })).status).toBe('success');
});

it('only accepts disclosed permission effects with a matching host and scope', () => {
  const subject = { target: 'opencode', scope: 'project' as const };
  const allowed = ['changeHostPermissions', 'retainInactiveCommandRestriction', 'invocationPolicyNotApplied'];
  const approve = (codes: string[], target = 'opencode', scope: 'project' | 'user' = 'project') =>
    permitsHostConfigSync('opencode', 'project', { required: true, provided: false,
      effects: codes.map(code => ({ code, message: code, impact: 'selected-scope', subject: { ...subject, target, scope } })) });
  expect(approve(allowed)).toBe(true);
  expect(approve(allowed, 'grok')).toBe(false);
  expect(approve(allowed, 'opencode', 'user')).toBe(false);
  for (const code of ['trustHostProject', 'replaceSharedOutput', 'removeOwnedOutput', 'changeCrossScopeProvider',
    'changeRelatedProjectPermissions', 'hostPermissionAdditionalImpact', 'changeCommandRoutes', 'changeCommandRuntimeConfig',
    'changeNativeTools', 'upgradePlugin', 'changeSource', 'unknown']) expect(approve([...allowed, code]), code).toBe(false);
});

it('keeps the project backup and stops before first Pi trust without scheduling unrelated User roots', async () => {
  const { options } = await fixture();
  const { cwd } = options;
  const source = path.join(cwd, 'catalog');
  const env = { ...options.env, PATH: path.join(cwd, 'bin') };
  await fs.outputFile(path.join(env.PATH, process.platform === 'win32' ? 'pi.exe' : 'pi'), 'fixture', { mode: 0o755 });
  await createDependencyCatalogSnapshotFixture(source, ['guide', 'other'].map(name => ({
    name, configureManifest(manifest) { manifest.platforms = ['pi']; },
  })));
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ env, expectedDigest: config.digest, config: { schemaVersion: 2,
    sources: [{ id: 'local', type: 'path', primary: true, path: source }] } });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  for (const scope of ['user', 'project'] as const) await writeIntentFixture({ cwd, env, scope }, {
    roots: [{ pluginId: scope === 'project' ? 'local/guide' : 'local/other' }], targets: ['pi'],
  });
  const file = path.join(cwd, '.pi/settings.json');
  await fs.outputFile(file, '{');
  const result = await recoverHostConfig({ ...options, env, target: 'pi', yes: true, apply: true }, { syncRuntime: {
    nativeCliRunner: async ({ args }) => ({ exitCode: 0, stderr: '', stdout: args.includes('--version') ? '1.5.0'
      : args.includes('--help') ? 'Pi coding agent' : 'No packages installed.\n' }),
  } });
  expect(result, JSON.stringify(result.diagnostics)).toMatchObject({ status: 'partial', data: { quarantineStatus: 'succeeded',
    apply: { status: 'blocked', data: { request: { plugins: ['local/guide'] }, confirmation: { provided: false,
      effects: expect.arrayContaining([expect.objectContaining({ code: 'trustHostProject' })]) } } } } });
  expect(await fs.readFile(result.data.backupPath!, 'utf8')).toBe('{');
  expect(await fs.pathExists(file)).toBe(false);
  expect(await fs.pathExists(path.join(resolvePlatformConfigRoot('pi', { cwd, env }), 'trust.json'))).toBe(false);

  // With trust separately granted, the same invocation may re-enter the lease and install the exact root.
  await fs.outputJson(path.join(resolvePlatformConfigRoot('pi', { cwd, env }), 'trust.json'), { [cwd]: true });
  await fs.outputFile(file, '{');
  let installedUnderLock = false;
  const root = path.dirname(file);
  const applied = await recoverHostConfig({ ...options, env, target: 'pi', yes: true, apply: true }, { syncRuntime: {
    nativeCliRunner: async ({ args, cwd: location }) => {
      const reply = (stdout: string) => ({ exitCode: 0, stderr: '', stdout });
      if (args.includes('--version')) return reply('1.5.0');
      if (args.includes('--help')) return reply('Pi coding agent');
      if (args[0] === 'list') {
        const registered = location === cwd && await fs.pathExists(file);
        const entries: string[] = registered ? (await fs.readJson(file)).packages : [];
        return reply(entries.length ? ['Project packages:', ...entries.flatMap(item =>
          ['  ' + item, '    ' + path.join(root, item)]), ''].join('\n') : 'No packages installed.\n');
      }
      if (args[0] !== 'install' || !args.includes('--local')) throw new Error('Unexpected native mutation');
      installedUnderLock = isCurrentProcessHoldingAwHomeMutationLock(env);
      await fs.outputJson(file, { packages: [path.relative(root, args.at(-1)!).split(path.sep).join('/')] });
      return reply('Installed ' + args.at(-1));
    },
  } });
  expect(applied, JSON.stringify(applied.diagnostics)).toMatchObject({ status: 'success', data: {
    apply: { status: 'success', data: { nodeResults: [{ pluginId: 'local/guide', execution: 'applied' }] } } } });
  expect(installedUnderLock).toBe(true);
  expect((await fs.readJson(file)).packages).toHaveLength(1);
});

it('retains the cross-device staging file when the backup destination becomes unusable after rename', async () => {
  const { options, file, backup } = await fixture();
  await fs.outputFile(file, broken);
  const result = await recoverHostConfig({ ...options, yes: true, apply: true }, { hooks: {
    forceCrossDevice: true,
    afterMoveBeforeVerify: async () => {
      await fs.rmdir(backup);
      await fs.writeFile(backup, 'foreign');
    },
  } });
  expect(result).toMatchObject({ status: 'partial', data: { quarantineStatus: 'failed', action: 'moved-unverified',
    backupPath: null, apply: null } });
  expect(await fs.readFile(result.data.retainedStagingPath!, 'utf8')).toBe(broken);
  expect(await fs.readFile(backup, 'utf8')).toBe('foreign');
});

it('discloses permission reapplication only when requested and never moves the file during review', async () => {
  const { options } = await fixture();
  const file = path.join(options.cwd, 'opencode.json');
  await fs.writeFile(file, '{');
  for (const apply of [true, false]) {
    const result = await recoverHostConfig({ ...options, target: 'opencode', dryRun: true, apply });
    expect(result.data.confirmation?.effects.map(effect => effect.code))
      .toEqual(apply ? ['recoverHostConfig', 'changeHostPermissions'] : ['recoverHostConfig']);
  }
  expect(await fs.readFile(file, 'utf8')).toBe('{');
});

it('rejects a path mismatch before creating any coordination state', async () => {
  const { options, file } = await fixture();
  await fs.outputFile(file, broken);
  const env = { ...options.env, AW_HOME: path.join(options.cwd, 'new-state', 'aw') };
  const result = await recoverHostConfig({ ...options, env, expectedPath: file + '.other', yes: true });
  expect(result).toMatchObject({ status: 'blocked', diagnostics: [{ code: 'hostConfigPathMismatch' }] });
  expect(await fs.pathExists(path.dirname(env.AW_HOME))).toBe(false);
  expect(await fs.readFile(file, 'utf8')).toBe(broken);
});

it('blocks an unsafe project alias even when the missing file would otherwise start a sync', async () => {
  const { options, file } = await fixture();
  const result = await recoverHostConfig({ ...options, yes: true, apply: true,
    env: { ...options.env, CODEX_HOME: path.dirname(file) } });
  expect(result).toMatchObject({ status: 'blocked', data: { apply: null, slotStatus: 'unreadable' } });
});

it.skipIf(process.platform === 'win32')('refuses sync through a symlinked parent even when settings are missing', async () => {
  const { options, file } = await fixture();
  const other = path.join(options.cwd, 'elsewhere');
  await fs.ensureDir(other);
  await fs.symlink(other, path.dirname(file));
  expect(await recoverHostConfig({ ...options, yes: true, apply: true }))
    .toMatchObject({ status: 'blocked', data: { slotStatus: 'unreadable', apply: null } });
  expect(await fs.readdir(other)).toEqual([]);
});

it.each([false, true])('retains moved bytes when flushing the backup fails (EXDEV %s)', async (forceCrossDevice) => {
  const { file, options } = await fixture();
  const invalidUtf8 = Buffer.from([0xff, 0x23, 0x0d, 0x0a, 0]);
  await fs.outputFile(file, invalidUtf8);
  // Fault the actual file descriptor flush after rename, without replacing filesystem reads or writes.
  const { open } = await import('node:fs/promises');
  let restore: (() => void) | undefined;
  try {
    const result = await recoverHostConfig({ ...options, yes: true, apply: true }, { hooks: {
      forceCrossDevice, afterMoveBeforeVerify: async (staging) => {
        const handle = await open(staging, 'r');
        const prototype = Object.getPrototypeOf(handle);
        await handle.close();
        const failure = vi.spyOn(prototype, 'sync').mockRejectedValueOnce(Object.assign(new Error(), { code: 'EIO' }));
        restore = () => failure.mockRestore();
      },
    } });
    expect(result).toMatchObject({ status: 'partial', data: { action: 'moved-unverified', apply: null,
      backupPath: null, quarantineStatus: 'failed', parseError: { reasonCode: 'hostConfigEncodingInvalid' } } });
    expect(await fs.readFile(result.data.retainedStagingPath!)).toEqual(invalidUtf8);
  } finally { restore?.(); }
});
