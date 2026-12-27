import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import { createOrdinaryTempDir } from '@lesliechan721/aw-plugin-core/fs-entries';
import { expect, it, vi } from 'vitest';

import { getAntigravityGlobalPermissionPath } from '../../src/platforms/antigravity-permissions.js';
import type { ProductInstallation, ScopeRef } from '../../src/platforms/contracts.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { getDeploymentLayout, getInstallRoute, getInvocationPolicyPath } from '../../src/platforms/layout.js';
import { extractSafeParseLocation, inspectHostConfigSlot, isRecoverableHostConfigSlot, matchRecoverableHostConfigSlotByPath,
  resolveHostConfigSlot, sameHostConfigPath, type ResolvedHostConfigSlot } from '../../src/platforms/host-config-slots.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { NativeCliError, type NativeCliRunner } from '../../src/utils/native-cli.js';

type Target = ResolvedHostConfigSlot['target'];
const targets = ['codex', 'claude', 'copilot', 'opencode', 'grok', 'pi', 'antigravity'] as const;

async function fixture() {
  const { env, layout } = getCurrentSourceTestIsolation();
  await fs.ensureDir(layout.homeDir);
  const cwd = await createOrdinaryTempDir(await fs.realpath(layout.fixtureCwd), 'repo-');
  await fs.mkdir(path.join(cwd, '.git'));
  return { cwd, env: { ...env, PI_CODING_AGENT_DIR: 'agent-root', GROK_HOME: path.join(layout.homeDir, 'grok'),
    COPILOT_HOME: path.join(layout.homeDir, 'copilot'), OPENCODE_CONFIG_DIR: path.join(layout.homeDir, 'service') } };
}

async function adapterPath(ctx: Awaited<ReturnType<typeof fixture>>, platform: Target, scope: ScopeRef) {
  const product: ProductInstallation = { id: 'cli', product: 'cli', version: null, availability: 'available', reasonCodes: [],
    entry: { kind: 'cli', executable: process.execPath, configRoot: resolvePlatformConfigRoot(platform, ctx) } };
  const binding = { platform, scope, route: getInstallRoute(platform, scope, product), consumers: [product],
    plugin: { sourceId: 'src', sourceIdentity: 'sha256:' + 'a'.repeat(64), pluginId: 'src/example', version: '1.0.0' },
    id: 'fixture', physicalKey: '', activationKey: '', renderUnitIds: [] };
  if (platform === 'antigravity') return getAntigravityGlobalPermissionPath(ctx);
  if (platform === 'opencode' || platform === 'grok' || platform === 'claude') return getInvocationPolicyPath(ctx, binding);
  const { activationPath } = await getDeploymentLayout(ctx, binding);
  if (platform === 'pi') return activationPath;
  return path.join(activationPath, platform === 'codex' ? 'config.toml' : scope.kind === 'project' ? 'settings.local.json' : 'settings.json');
}

it('resolves and reverse matches all 13 adapter destinations with exact project and peer roots', async () => {
  const ctx = await fixture();
  const paths = new Set<string>();
  for (const target of targets) {
    const user = await adapterPath(ctx, target, { kind: 'user' });
    for (const scope of ['user', 'project'] as const) {
      if (scope === 'project' && target === 'antigravity') continue;
      const filePath = scope === 'user' ? user! : (await adapterPath(ctx, target, { kind: 'project', projectRoot: ctx.cwd }))!;
      expect(isRecoverableHostConfigSlot(target, scope)).toBe(true);
      const slot = await resolveHostConfigSlot({ ...ctx, target, scope });
      expect(slot).toMatchObject({ target, scope, filePath, allowedRoot: scope === 'project' ? ctx.cwd
        : target === 'antigravity' ? await fs.realpath(getCurrentSourceTestIsolation().layout.homeDir) : path.dirname(filePath) });
      expect(slot.peerUserFilePath).toBe(scope === 'project' ? user : undefined);
      expect(await matchRecoverableHostConfigSlotByPath({ ...ctx, filePath })).toEqual(slot);
      paths.add(filePath);
    }
  }
  expect(paths.size).toBe(13);
});

it('excludes team, trust, registry and unrelated locations and fails closed on invalid roots', async () => {
  const ctx = await fixture();
  for (const [target, scope] of [['generic', 'user'], ['generic', 'project'], ['antigravity', 'project']] as const) {
    expect(isRecoverableHostConfigSlot(target, scope)).toBe(false);
    await expect(resolveHostConfigSlot({ ...ctx, target, scope })).rejects.toThrow();
  }
  for (const filePath of [path.join(ctx.cwd, '.claude/settings.json'), path.join(ctx.cwd, 'opencode.jsonc'),
    path.join(ctx.cwd, 'nested/opencode.json'), path.join(ctx.env.GROK_HOME, 'trusted_folders.toml'),
    path.join(ctx.env.GROK_HOME, 'managed_config.toml'), path.join(ctx.cwd, 'agent-root/trust.json'),
    path.join(ctx.cwd, '.pi/subagents.json'), ...['installed_plugins.json', 'known_marketplaces.json'].map((file) =>
      path.join(ctx.env.CLAUDE_CONFIG_DIR!, 'plugins', file))]) {
    expect(await matchRecoverableHostConfigSlotByPath({ ...ctx, filePath })).toBeNull();
  }
  const filePath = path.join(ctx.cwd, '.claude/settings.local.json');
  expect(await matchRecoverableHostConfigSlotByPath({ ...ctx, filePath, scope: 'user' })).toBeNull();
  expect(await matchRecoverableHostConfigSlotByPath({ ...ctx, filePath, target: 'pi' })).toBeNull();
  await expect(resolveHostConfigSlot({ ...ctx, target: 'pi', scope: 'project', cwd: path.dirname(ctx.cwd) }))
    .rejects.toMatchObject({ reasonCode: 'projectRootUnavailable' });
  await expect(resolveHostConfigSlot({ ...ctx, target: 'opencode', scope: 'user', env: { ...ctx.env, OPENCODE_CONFIG_DIR: 'relative' } }))
    .rejects.toMatchObject({ reasonCode: 'configRootInvalid' });
});

it('compares absolute paths with the host drive and case rules', () => {
  expect(sameHostConfigPath('/repo/..foo/config', '/repo/..foo/./config', path.posix)).toBe(true);
  expect(sameHostConfigPath('/repo/A', '/repo/a', path.posix)).toBe(false);
  expect(sameHostConfigPath('C:/Work/CONFIG.toml', 'c:\\work\\config.toml', path.win32)).toBe(true);
  expect(sameHostConfigPath('C:/a', 'D:/a', path.win32)).toBe(false);
  expect(sameHostConfigPath('C:a', 'C:/a', path.win32)).toBe(false);
  expect(sameHostConfigPath('/a', '/a', path.win32)).toBe(false);
  expect(sameHostConfigPath('//Host/Share/a', '//host/share/A', path.win32)).toBe(true);
});

it.runIf(process.platform === 'darwin')('matches the macOS temporary directory alias without following a file link', async () => {
  const ctx = await fixture();
  const cwd = ctx.cwd.replace(/^\/private\/var\//u, '/var/');
  const filePath = path.join(cwd, '.codex/config.toml');
  expect((await matchRecoverableHostConfigSlotByPath({ ...ctx, cwd, filePath }))?.filePath).toBe(path.join(ctx.cwd, '.codex/config.toml'));
});

it.each(targets)('keeps %s diagnostics safe and positions 1-based, even for CRLF and illegal bytes', async (target) => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target, scope: 'user' });
  const toml = target === 'codex' || target === 'grok';
  const format = toml ? 'toml' : target === 'opencode' ? 'jsonc' : 'json';
  const text = toml ? '\r\naw[plugins."private-value"]' : '{\r\n  private-value}';
  await fs.outputFile(slot.filePath, text);
  const result = await inspectHostConfigSlot(slot, ctx);
  const anchor = target === 'pi' ? { recoveryContext: 'project' } : {};
  expect(result).toEqual({ status: { state: 'corrupted', format, reasonCode: 'hostConfigSyntaxInvalid', line: 2, column: 3, ...anchor },
    digest: 'sha256:' + createHash('sha256').update(text).digest('hex') });
  await fs.writeFile(slot.filePath, Buffer.concat([Buffer.from(toml ? '# ' : '{"key":"'), Buffer.from([0xff]), Buffer.from(toml ? '' : '"}')]));
  expect((await inspectHostConfigSlot(slot, ctx)).status).toEqual({ state: 'corrupted', format, reasonCode: 'hostConfigEncodingInvalid', ...anchor });
});

it('omits impossible parser locations', () => {
  expect(extractSafeParseLocation({ lineNumber: 0, column: 1 })).toEqual({});
  expect(extractSafeParseLocation({ lineNumber: 2, column: Number.MAX_SAFE_INTEGER })).toEqual({ line: 2 });
  expect(extractSafeParseLocation({ offset: 5 }, 'x')).toEqual({});
});

it.each([
  ['codex', '[plugins.x]\nenabled = "unknown"'],
  ['claude', '{"enabledPlugins":{"p":true,"q":["a","b"]}}'],
  ['copilot', '{"enabledPlugins":{"x":false}}'],
  ['opencode', '{/* user */"permissions":[],}'],
  ['grok', '[plugins]\nenabled=["x"]\ndisabled=[]'],
  ['antigravity', '{"permissions":{"allow":["custom"]},"toolPermission":"strict"}'],
  ['pi', '{"packages":null,"extensions":null}'],
  ['pi', JSON.stringify({ packages: [{ source: 'x', extensions: Array(256).fill('a') }], extensions: Array(255).fill('b') })],
] as const)('accepts supported %s settings', async (target, text) => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target, scope: 'user' });
  await fs.outputFile(slot.filePath, text);
  expect((await inspectHostConfigSlot(slot, ctx)).status).toEqual({ state: 'valid' });
});

it.each([
  ['claude', ['[]', '{"enabledPlugins":[]}', '{"enabledPlugins":{"x":[false]}}']],
  ['copilot', ['null', '{"enabledPlugins":false}', '{"enabledPlugins":{"x":["a"]}}']],
  ['opencode', ['{"permissions":{}}', '{"permissions":[1]}']],
  ['antigravity', ['{"permissions":{"deny":[1]}}', '{"toolPermission":"other"}']],
  ['grok', ['[permission]\nrules=1', '[plugins]\nenabled=1', 'plugins.disabled=[1]', 'plugins=false']],
  ['pi', ['{"packages":[{}]}', '{"packages":true}', '{"extensions":[false]}', '{"packages":[{"source":"p","extensions":null}]}']],
] as const)('rejects malformed %s configuration with no inferred location', async (target, cases) => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target, scope: 'user' });
  for (const text of cases) {
    await fs.outputFile(slot.filePath, text);
    expect((await inspectHostConfigSlot(slot, ctx)).status).toEqual({ state: 'corrupted', reasonCode: 'hostConfigSchemaInvalid',
      format: slot.format, ...(target === 'pi' ? { recoveryContext: 'project' } : {}) });
  }
});

it.each([
  ['codex', 'key=1\nkey=2', 1], ['grok', 'key=1\nkey=2', 1],
  ['opencode', '{"x":{"a":1,\n "a":2}}', 2], ['antigravity', '{"x":1,\n "x":2}', 2],
  ['antigravity', '{"permissions":{"ask":[],\n "ask":[]}}', 2],
] as const)('locates a duplicate key rejected by %s', async (target, text, column) => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target, scope: 'user' });
  await fs.outputFile(slot.filePath, text);
  expect((await inspectHostConfigSlot(slot, ctx)).status).toEqual({ state: 'corrupted', format: slot.format,
    reasonCode: 'hostConfigDuplicateKey', line: 2, column });
});

it.each(['claude', 'copilot', 'pi', 'antigravity'] as const)('rejects comments and trailing commas in strict %s JSON', async (target) => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target, scope: 'user' });
  for (const text of ['{\n // private-value\n}', '{"p":true,}']) {
    await fs.outputFile(slot.filePath, text);
    expect((await inspectHostConfigSlot(slot, ctx)).status).toMatchObject({ state: 'corrupted', reasonCode: 'hostConfigSyntaxInvalid' });
  }
});

it('never offers recovery for exceeded Pi discovery and per-package limits', async () => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target: 'pi', scope: 'project' });
  for (const config of [{ packages: Array(257).fill('x') }, { packages: ['x'], extensions: Array(256).fill('y') },
    { packages: [{ source: 'x', extensions: Array(257).fill('x') }] }]) {
    await fs.outputJson(slot.filePath, config);
    expect(await inspectHostConfigSlot(slot, ctx)).toEqual({ status: { state: 'unreadable', reasonCode: 'entryLimitExceeded' } });
  }
});

it('gates all Grok project file access on both the persisted grant and live authorization', async () => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target: 'grok', scope: 'project' });
  await fs.outputFile(slot.filePath, 'bad[');
  const trust = path.join(ctx.env.GROK_HOME, 'trusted_folders.toml');
  const probe = vi.fn(async () => 'granted' as const);
  const reads = vi.spyOn(fs, 'readFile');
  try {
    expect((await inspectHostConfigSlot(slot, { ...ctx, probeGrokScopeAuthorization: probe })).status)
      .toEqual({ state: 'unreadable', reasonCode: 'grokProjectAuthorizationDenied' });
    expect(probe).not.toHaveBeenCalled();
    await fs.outputFile(trust, '[folders.' + JSON.stringify(ctx.cwd) + ']\ntrusted = true\ndecided_at = 1\n');
    for (const decision of ['denied', 'unknown'] as const) {
      expect((await inspectHostConfigSlot(slot, { ...ctx, probeGrokScopeAuthorization: async () => decision })).status)
        .toEqual({ state: 'unreadable', reasonCode: decision === 'denied' ? 'grokProjectAuthorizationDenied' : 'grokProjectAuthorizationUnconfirmed' });
    }
    expect(reads.mock.calls.some(([file]) => file === slot.filePath)).toBe(false);
    expect((await inspectHostConfigSlot(slot, { ...ctx, probeGrokScopeAuthorization: probe })).status.state).toBe('corrupted');
    expect(reads.mock.calls.some(([file]) => file === slot.filePath)).toBe(true);
  } finally { reads.mockRestore(); }
});

it('uses the verified Grok CLI in the canonical project and never exposes probe output on failure', async () => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target: 'grok', scope: 'project' });
  await fs.outputFile(slot.filePath, 'bad[');
  await fs.outputFile(path.join(ctx.env.GROK_HOME, 'trusted_folders.toml'),
    '[folders.' + JSON.stringify(ctx.cwd) + ']\ntrusted = true\ndecided_at = 1\n');
  const bin = path.join(ctx.cwd, 'bin');
  await fs.outputFile(path.join(bin, process.platform === 'win32' ? 'grok.exe' : 'grok'), '', { mode: 0o755 });
  const env = { ...ctx.env, PATH: bin };
  let projectRoot = bin;
  let failed = false;
  const runner: NativeCliRunner = async (invocation) => {
    const args = invocation.args.join(' ');
    if (args === 'inspect --json' && failed) throw new NativeCliError({ invocation, exitCode: 1, stdout: 'private-value',
      stderr: 'private-value', cleanupError: new Error('private-value') });
    return { exitCode: 0, stderr: '', stdout: args === '--version' ? 'Grok 1.0.77'
      : args.endsWith('--help') ? 'plugin install list enable disable uninstall --json'
      : args === 'inspect --json' && invocation.cwd === ctx.cwd
        ? JSON.stringify({ grokVersion: '1.0.77', projectRoot, projectTrusted: true }) : '' };
  };
  const inspect = () => inspectHostConfigSlot(slot, { cwd: ctx.cwd, env, runner });
  expect((await inspect()).status).toEqual({ state: 'unreadable', reasonCode: 'grokProjectAuthorizationUnconfirmed' });
  projectRoot = ctx.cwd;
  expect((await inspect()).status.state).toBe('corrupted');
  failed = true;
  await expect(inspect()).rejects.toMatchObject({ cleanupError: expect.any(Error), stdout: '', stderr: '',
    message: expect.not.stringContaining('private-value') });
});

it('separates missing paths, non-files, oversize files, permission errors and scope aliases from corruption', async () => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target: 'codex', scope: 'project' });
  const inspect = async () => (await inspectHostConfigSlot(slot, ctx)).status;
  expect(await inspect()).toEqual({ state: 'absent' });
  await fs.ensureDir(slot.filePath);
  expect(await inspect()).toEqual({ state: 'unreadable', reasonCode: 'unsafePath' });
  await fs.rmdir(slot.filePath);
  await fs.writeFile(slot.filePath, Buffer.alloc(1024 * 1024 + 1));
  expect(await inspect()).toEqual({ state: 'unreadable', reasonCode: 'fileTooLarge' });
  await fs.writeFile(slot.filePath, 'bad[');
  for (const code of ['EACCES', 'EPERM']) {
    const denied = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(Object.assign(new Error('private-value'), { code }));
    try { expect(await inspect()).toEqual({ state: 'unreadable', reasonCode: 'permissionDenied' }); }
    finally { denied.mockRestore(); }
  }
  const sameRoot = { ...ctx, env: { ...ctx.env, CODEX_HOME: path.dirname(slot.filePath) } };
  const alias = await resolveHostConfigSlot({ ...sameRoot, target: 'codex', scope: 'project' });
  expect((await inspectHostConfigSlot(alias, sameRoot)).status).toEqual({ state: 'unreadable', reasonCode: 'unsafePath' });
  if (process.platform === 'darwin') {
    const upperRoot = { ...ctx, env: { ...ctx.env, CODEX_HOME: path.join(ctx.cwd, '.CODEX') } };
    const caseAlias = await resolveHostConfigSlot({ ...upperRoot, target: 'codex', scope: 'project' });
    expect((await inspectHostConfigSlot(caseAlias, upperRoot)).status).toEqual({ state: 'unreadable', reasonCode: 'unsafePath' });
  }
});

it('refuses shared inodes before diagnosing a corrupt file', async () => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target: 'codex', scope: 'project' });
  await fs.outputFile(slot.filePath, 'bad[');
  await fs.link(slot.filePath, path.join(ctx.cwd, 'second'));
  expect(await inspectHostConfigSlot(slot, ctx)).toEqual({ status: { state: 'unreadable', reasonCode: 'unsafePath' } });
});

it('protects project slots outside the caller repository but allows a dotfiles repository at HOME', async () => {
  const { cwd, env } = await fixture();
  const home = await fs.realpath(getCurrentSourceTestIsolation().layout.homeDir);
  await fs.ensureDir(path.join(home, '.git'));
  for (const root of [home, cwd]) {
    const ctx = { cwd: home, env: { ...env, CLAUDE_CONFIG_DIR: path.join(root, '.claude') } };
    const slot = await resolveHostConfigSlot({ ...ctx, target: 'claude', scope: 'user' });
    await fs.outputFile(slot.filePath, '{');
    expect((await inspectHostConfigSlot(slot, ctx)).status).toMatchObject(root === home
      ? { state: 'corrupted' } : { state: 'unreadable', reasonCode: 'unsafePath' });
    if (root !== home) expect(await matchRecoverableHostConfigSlotByPath({ ...ctx, filePath: slot.filePath })).toBeNull();
  }
});

it('rejects substituted directories and files', async () => {
  const ctx = await fixture();
  const slot = await resolveHostConfigSlot({ ...ctx, target: 'codex', scope: 'project' });
  const other = path.join(ctx.cwd, 'other');
  await fs.outputFile(path.join(other, 'config.toml'), 'bad[');
  await fs.symlink(other, path.dirname(slot.filePath), 'junction');
  expect((await inspectHostConfigSlot(slot, ctx)).status).toEqual({ state: 'unreadable', reasonCode: 'unsafePath' });
  if (process.platform !== 'win32') {
    await fs.unlink(path.dirname(slot.filePath));
    await fs.mkdir(path.dirname(slot.filePath));
    await fs.symlink(path.join(other, 'config.toml'), slot.filePath);
    expect((await inspectHostConfigSlot(slot, ctx)).status).toEqual({ state: 'unreadable', reasonCode: 'unsafePath' });
  }
});
