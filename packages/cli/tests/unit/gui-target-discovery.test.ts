import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { discoverPlatform, setPlatformDiscoveryOverridesForTests, type ReadContext } from '../../src/platforms/discovery.js';
import { resolveDeployments } from '../../src/platforms/layout.js';
import { targetsList } from '../../src/commands/targets-command.js';
import { setTestPathFenceHookForTests, type TestPathFenceCheck } from '../../src/utils/test-path-fence.js';
import { TestPathFenceError } from '../helpers/path-fence.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function fixture(platform: NodeJS.Platform = 'darwin'): Promise<ReadContext> {
  const isolation = getCurrentSourceTestIsolation();
  const bin = path.join(isolation.layout.fixtureCwd, 'gui-bin');
  const apps = path.join(isolation.layout.fixtureCwd, 'Applications');
  await Promise.all([fs.ensureDir(bin), fs.ensureDir(apps)]);
  return { cwd: isolation.layout.fixtureCwd, env: { ...isolation.env, USERPROFILE: isolation.env.HOME, PATH: bin }, platform,
    macApplicationsDirectories: [apps], windowsApplicationsDirectories: [apps], linuxDesktopDirectories: [apps],
    runner: async () => { throw new Error('unexpected process'); } };
}
async function app(ctx: ReadContext, name: string) {
  const root = path.join(ctx.macApplicationsDirectories![0]!, `${name}.app`);
  await fs.outputFile(path.join(root, 'Contents', 'Info.plist'), '<plist/>');
  return root;
}
async function resolve(ctx: ReadContext, platform: 'antigravity' | 'opencode') {
  return resolveDeployments(ctx, { plugin: { sourceId: 'team', sourceIdentity: `sha256:${'1'.repeat(64)}`, pluginId: 'team/demo', version: '1.0.0' },
    scope: { kind: 'user' }, operation: 'ensure', recoveryCandidates: [], discovery: await discoverPlatform(platform, ctx) });
}

function posixFixturePath(nativePath: string): string {
  // The fixture cwd is on the same volume, so native Windows joins can still read this rooted path.
  const relative = path.relative(path.parse(nativePath).root, nativePath);
  return `/${relative.split(path.sep).join('/')}`;
}

describe('bounded GUI discovery through public list and deployment resolution', () => {
  // Test Value Gate: an installed GUI can supply the documented directory route without a PATH CLI, while a name alone cannot prove identity.
  it('uses a sealed Google Antigravity App, never its display name alone', async () => {
    const ctx = await fixture(); await app(ctx, 'Antigravity');
    const calls: string[][] = [];
    const verified: ReadContext = { ...ctx, runner: async ({ command, args }) => {
      calls.push([command, ...args]);
      return { exitCode: 0, stderr: '', stdout: command.endsWith('plutil')
        ? args.includes('CFBundleIdentifier') ? 'com.google.verified-antigravity' : args.includes('CFBundleName') ? 'Antigravity' : '1.0.0'
        : args.includes('--verify') ? '' : 'Identifier=com.google.verified-antigravity\nAuthority=Developer ID Application: Google LLC (TEST)' };
    } };
    const listed = await targetsList({ ...verified, discovery: verified });
    expect(listed.availability?.find((item) => item.id === 'antigravity')).toMatchObject({ availability: 'available',
      installations: [{ product: 'app', availability: 'available', entry: { kind: 'directory' } }] });
    expect((await resolve(verified, 'antigravity')).bindings).toMatchObject([{ route: 'antigravity-directory', consumers: [{ product: 'app' }] }]);
    expect(calls).toContainEqual(['/usr/bin/codesign', '--verify', '--strict',
      '-R=anchor apple generic and certificate leaf[subject.O] = "Google LLC"', path.join(ctx.macApplicationsDirectories![0]!, 'Antigravity.app')]);
    expect(calls.every(([command, ...args]) => command === '/usr/bin/plutil'
      || command === '/usr/bin/codesign' && (args.includes('--verify') || args.includes('--display')))).toBe(true);
    const unsealed = { ...verified, runner: async ({ command, args }: Parameters<NonNullable<ReadContext['runner']>>[0]) => ({ exitCode: 0, stderr: '',
      stdout: command.endsWith('plutil') ? args.includes('CFBundleIdentifier') ? 'com.google.verified-antigravity' : 'Antigravity' : 'Authority=Ad Hoc' }) };
    expect((await discoverPlatform('antigravity', unsealed)).installations).toMatchObject([{ product: 'app', availability: 'unknown', reasonCodes: ['appIdentityUnconfirmed'] }]);
    expect((await resolve(unsealed, 'antigravity')).bindings).toEqual([]);
  });

  // Test Value Gate: Desktop package metadata does not establish the V2 runtime required by OpenCode; missing, unreadable and old runtime facts stay distinct.
  it.each([
    ['2.2.6', 'available', undefined], ['1.9.9', 'unsupported', 'clientRuntimeVersionUnsupported'],
    ['not-a-version', 'unknown', 'clientRuntimeVersionUnknown'], [null, 'unsupported', 'clientLocalRuntimeMissing'],
  ] as const)('keeps OpenCode Desktop runtime %s as %s', async (version, availability, reason) => {
    const ctx = await fixture(); const root = await app(ctx, 'OpenCode');
    if (version !== null) {
      const runtime = path.join(root, 'Contents', 'Resources', 'opencode-cli');
      await fs.outputFile(runtime, 'controlled runtime'); await fs.chmod(runtime, 0o755);
      await fs.outputFile(path.join(root, 'Contents', 'Resources', 'opencode-cli.version'), version);
    }
    ctx.runner = async () => ({ exitCode: 0, stdout: 'ai.opencode.desktop', stderr: '' });
    const listed = await targetsList({ ...ctx, discovery: ctx });
    const found = listed.availability!.find((item) => item.id === 'opencode')!;
    expect(found.availability).toBe(availability);
    expect(found.installations).toMatchObject([{ product: 'app', availability,
      reasonCodes: reason ? [reason] : [], entry: { kind: 'directory' } }]);
    const resolution = await resolve(ctx, 'opencode');
    if (availability === 'available') expect(resolution.bindings).toMatchObject([{ route: 'opencode-directory', consumers: [{ product: 'app' }] }]);
    else { expect(resolution.bindings).toEqual([]); expect(resolution.exclusions).toEqual([{ productId: found.installations[0]!.id, reasonCode: reason }]); }
  });

  // Test Value Gate: a remote server URL cannot promote a bundled executable into evidence that this Desktop uses local plugins.
  it('keeps remote OpenCode Desktop runtime unconfirmed', async () => {
    const ctx = await fixture(); const root = await app(ctx, 'OpenCode');
    const runtime = path.join(root, 'Contents', 'Resources', 'opencode-cli');
    await fs.outputFile(runtime, 'fixture'); await fs.chmod(runtime, 0o755);
    await fs.outputFile(path.join(root, 'Contents', 'Resources', 'opencode-cli.version'), '2.2.6');
    ctx.env!.OPENCODE_SERVER_URL = 'https://remote.invalid';
    ctx.runner = async () => ({ exitCode: 0, stdout: 'ai.opencode.desktop', stderr: '' });
    expect((await discoverPlatform('opencode', ctx)).installations[0]).toMatchObject({ availability: 'unknown', reasonCodes: ['clientLocalRuntimeUnconfirmed'] });
    expect((await resolve(ctx, 'opencode')).bindings).toEqual([]);
  });

  // Test Value Gate: a known wrong bundle cannot supply a route, and absence is only claimed after the implemented discovery scope is checked.
  it('rejects another bundle identity and reports checked macOS absence separately from unverified OS coverage', async () => {
    const ctx = await fixture(); await app(ctx, 'OpenCode');
    ctx.runner = async () => ({ exitCode: 0, stdout: 'unrelated.desktop', stderr: '' });
    expect((await discoverPlatform('opencode', ctx)).installations).toEqual([]);
    expect((await resolve(ctx, 'opencode')).bindings).toEqual([]);
    await fs.remove(path.join(ctx.macApplicationsDirectories![0]!, 'OpenCode.app'));
    for (const platform of ['opencode', 'antigravity'] as const) expect((await discoverPlatform(platform, ctx)).availability).toBe('missing');
    const unverified = await discoverPlatform('antigravity', { ...ctx, platform: 'linux' });
    expect(unverified).toMatchObject({ availability: 'unknown', installations: [], diagnostics: [{ code: 'appDiscoveryUnverified' }] });
  });

  // Test Value Gate: isolated test runs must not read host App directories when ReadContext omits explicit App directory overrides.
  it('isolates App discovery from host directories under default test guards', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const bin = path.join(isolation.layout.fixtureCwd, 'empty-gui-bin');
    await fs.ensureDir(bin);
    const home = posixFixturePath(isolation.layout.homeDir);
    const checkedPaths: TestPathFenceCheck[] = [];
    setTestPathFenceHookForTests((check) => {
      checkedPaths.push(check);
      throw new Error('Default test guards should skip App discovery paths');
    });
    const searchPath = path.relative(isolation.layout.fixtureCwd, bin);
    const baseCtx: ReadContext = {
      cwd: isolation.layout.fixtureCwd,
      env: { HOME: home, XDG_CONFIG_HOME: path.posix.join(home, '.config'), XDG_DATA_HOME: path.posix.join(home, '.local/share'), PATH: searchPath },
      runner: async () => { throw new Error('unexpected process'); },
    };
    const darwinAntigravity = await discoverPlatform('antigravity', { ...baseCtx, platform: 'darwin' });
    const darwinOpenCode = await discoverPlatform('opencode', { ...baseCtx, platform: 'darwin' });
    const linuxOpenCode = await discoverPlatform('opencode', { ...baseCtx, platform: 'linux' });
    const windowsOpenCode = await discoverPlatform('opencode', {
      ...baseCtx,
      platform: 'win32',
      env: { USERPROFILE: 'C:\\aw-test\\home', PATH: searchPath, LOCALAPPDATA: 'C:\\aw-test\\local', ProgramFiles: 'C:\\aw-test\\programs' },
    });
    expect(checkedPaths).toEqual([]);
    expect(darwinAntigravity).toMatchObject({ availability: 'missing', installations: [], diagnostics: [] });
    expect(darwinOpenCode).toMatchObject({ availability: 'missing', installations: [], diagnostics: [] });
    expect(linuxOpenCode).toMatchObject({ availability: 'missing', installations: [], diagnostics: [] });
    expect(windowsOpenCode).toMatchObject({ availability: 'missing', installations: [], diagnostics: [] });
  });

  // Test Value Gate: test App directory overrides must obey explicit ReadContext precedence, stay coherent with discoveryCache, and let unisolated fence violations surface instead of being swallowed.
  it('applies App discovery override precedence, cache separation, and fence propagation across platforms', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const bin = path.join(isolation.layout.fixtureCwd, 'override-gui-bin');
    const apps = path.join(isolation.layout.fixtureCwd, 'OverrideApplications');
    await Promise.all([fs.ensureDir(bin), fs.ensureDir(apps)]);
    const root = path.join(apps, 'OpenCode.app');
    const runtime = path.join(root, 'Contents', 'Resources', 'opencode-cli');
    await fs.outputFile(path.join(root, 'Contents', 'Info.plist'), '<plist/>');
    await fs.outputFile(runtime, 'controlled runtime');
    await fs.chmod(runtime, 0o755);
    await fs.outputFile(path.join(root, 'Contents', 'Resources', 'opencode-cli.version'), '2.2.6');
    const outsideRoot = await fs.mkdtemp(path.join(path.dirname(isolation.layout.rootDir), 'aw-test-app-discovery-'));
    try {
      // The fence rejects each first, fixture-owned default before discovery reaches system directories.
      const home = posixFixturePath(outsideRoot);
      const configHome = path.posix.join(home, '.config');
      const dataHome = path.posix.join(home, '.local/share');
      const searchPath = path.relative(isolation.layout.fixtureCwd, bin);
      const baseCtx: ReadContext = {
        cwd: isolation.layout.fixtureCwd,
        env: { HOME: home, XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: dataHome, PATH: searchPath },
        platform: 'darwin',
        discoveryCache: new Map(),
        runner: async () => ({ exitCode: 0, stdout: 'ai.opencode.desktop', stderr: '' }),
      };

      expect((await discoverPlatform('opencode', baseCtx)).availability).toBe('missing');

      setPlatformDiscoveryOverridesForTests({ macApplicationsDirectories: [apps] });
      expect((await discoverPlatform('opencode', baseCtx)).availability).toBe('available');
      expect((await discoverPlatform('opencode', { ...baseCtx, macApplicationsDirectories: [] })).availability).toBe('missing');

      setPlatformDiscoveryOverridesForTests(undefined);
      const windowsCtx: ReadContext = {
        ...baseCtx,
        platform: 'win32',
        env: { USERPROFILE: 'C:\\aw-test\\home', PATH: searchPath },
      };
      // On POSIX the leading double slash is Windows UNC syntax and native joins keep the real fixture path.
      const windowsRoot = process.platform === 'win32' ? outsideRoot : `/${outsideRoot}`;
      const defaults = [
        { target: 'opencode', ctx: baseCtx, candidate: path.join(home, 'Applications', 'OpenCode.app') },
        { target: 'antigravity', ctx: baseCtx, candidate: path.join(home, 'Applications', 'Antigravity.app') },
        {
          target: 'opencode',
          ctx: { ...baseCtx, platform: 'linux' },
          candidate: path.join(dataHome, 'applications', 'ai.opencode.desktop.desktop'),
        },
        {
          target: 'opencode',
          ctx: { ...windowsCtx, env: { ...windowsCtx.env, LOCALAPPDATA: windowsRoot, ProgramFiles: windowsRoot } },
          candidate: path.join(outsideRoot, 'Programs', 'OpenCode'),
        },
      ] as const;
      for (const { target, ctx, candidate } of defaults) {
        const discovery = discoverPlatform(target, ctx);
        await expect(discovery).rejects.toBeInstanceOf(TestPathFenceError);
        await expect(discovery).rejects.toMatchObject({ details: { unsafePath: candidate, reason: 'outsideRegisteredRoots' } });
      }

      expect(await discoverPlatform('opencode', windowsCtx))
        .toMatchObject({ availability: 'unknown', installations: [], diagnostics: [{ code: 'appDiscoveryUnverified' }] });
    } finally {
      await fs.remove(outsideRoot);
    }
  });
});
