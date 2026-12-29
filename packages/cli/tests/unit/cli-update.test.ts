import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { applyUpdate } from '../../src/commands/self-update.js';
import { detectCliInstall, resolveWindowsPackageManager } from '../../src/utils/cli-update-install.js';
import { queryRegistry, selectTarget } from '../../src/utils/cli-update-registry.js';
import { readUpdateCache, readUpdateConfig, writeUpdateCache, writeUpdateConfig } from '../../src/utils/cli-update-store.js';

const tags = { latest: '1.0.0', beta: '1.1.0-beta.10' };

it('follows stable releases, promotes prereleases and respects explicit channels', () => {
  expect(selectTarget('1.0.0', 'auto', tags)).toEqual({ effectiveChannel: 'latest', latestVersion: '1.0.0', updateAvailable: false });
  expect(selectTarget('1.1.0-beta.2', 'auto', tags)).toEqual({ effectiveChannel: 'beta', latestVersion: tags.beta, updateAvailable: true });
  expect(selectTarget('1.1.0-rc.1', 'auto', { ...tags, latest: '1.1.0' })).toMatchObject({ latestVersion: '1.1.0', updateAvailable: true });
  expect(selectTarget('1.1.0-beta.1', 'latest', tags)).toMatchObject({ latestVersion: '1.0.0', updateAvailable: false });
  expect(selectTarget('1.0.0', 'beta', tags)).toMatchObject({ latestVersion: tags.beta, updateAvailable: true });
});

for (const pathApi of [path.posix, path.win32]) describe('installer on ' + pathApi.sep, () => {
  const root = pathApi.resolve(pathApi === path.win32 ? 'C:\\Users\\me' : '/users/me');
  const join = (...parts: string[]) => pathApi.join(root, ...parts);
  const pkg = (dir: string) => pathApi.join(dir, '@lesliechan721', 'aw');
  const probes = {
    pathApi, realpath: async (p: string) => p, writable: async () => true,
    workspace: async () => false,
  };
  it.each([
    ['npm', 'lib/node_modules'], ['pnpm', 'pnpm/global/5/node_modules'],
    ['yarn', 'yarn/global/node_modules'], ['bun', '.bun/install/global/node_modules'],
    ['yarn', 'AppData/Local/Yarn/Data/global/node_modules'],
  ])('binds only the exact writable %s package at %s', async (manager, dir) => {
    const globalRoot = join(dir);
    const detect = (actual?: string, writable = true) => detectCliInstall(pkg(globalRoot), tags.latest, {}, {
      ...probes, writable: async () => writable, globalRoot: async name => name === manager ? actual : undefined,
    });
    expect(await detect(globalRoot)).toMatchObject({ kind: manager + '-global', upgradable: true, globalRoot,
      displayCommand: expect.stringContaining('@lesliechan721/aw@1.0.0') });
    expect(await detect(join('other', 'node_modules'))).toMatchObject({ upgradable: false, reason: 'prefixMismatch' });
    expect(await detect(globalRoot, false)).toMatchObject({ upgradable: false, reason: 'notWritable' });
    expect(await detect()).toMatchObject({ upgradable: false, reason: 'packageManagerMissing' });
  });
  it('resolves pnpm store links and rejects foreign packages, source and transient installs', async () => {
    const globalRoot = join('pnpm/global/5/node_modules');
    const physical = pkg(pathApi.join(globalRoot, '.pnpm', '@lesliechan721+aw@1.0.0', 'node_modules'));
    const detect = (location: string, dev = false) => detectCliInstall(location, tags.latest, {}, {
      ...probes, globalRoot: async () => globalRoot, workspace: async () => dev,
      realpath: async p => p === pkg(globalRoot) ? physical : p,
    });
    expect(await detect(physical)).toMatchObject({ kind: 'pnpm-global', upgradable: true });
    expect(await detect(join('packages/cli'), true)).toMatchObject({ kind: 'dev-workspace', displayCommand: null });
    expect(await detect(join('foreign'))).toMatchObject({ reason: 'unknownInstaller' });
    for (const cache of ['_npx/hash', 'pnpm/dlx/hash', 'bunx-501-aw@1.0.0']) {
      expect(await detect(pkg(join(cache, 'node_modules')))).toMatchObject({ kind: 'ephemeral', upgradable: false });
    }
  });
});

it.each(['http', 'https'])('sends proxy credentials only in Proxy-Authorization for %s registries', async protocol => {
  const { env } = getCurrentSourceTestIsolation();
  let headers: IncomingHttpHeaders | undefined;
  const proxy = createServer((req, res) => {
    headers = req.headers;
    res.end(JSON.stringify(tags));
  });
  proxy.on('connect', (req, socket) => {
    headers = req.headers;
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  try {
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const url = 'http://u:p%40ss@127.0.0.1:' + address.port;
    const result = await queryRegistry({ ...env, npm_config_registry: protocol + '://mirror.invalid/',
      http_proxy: url, HTTP_PROXY: url, https_proxy: url, HTTPS_PROXY: url, no_proxy: '', NO_PROXY: '' });
    expect(result).toMatchObject(protocol === 'http' ? { tags } : { error: 'cliUpdateRegistryUnavailable' });
    expect(headers?.['proxy-authorization']).toBe('Basic ' + Buffer.from('u:p@ss').toString('base64'));
    expect(headers?.authorization).toBeUndefined();
  } finally { proxy.close(); }
});

it.each([
  ['linux', { no_proxy: '', NO_PROXY: 'mirror.invalid', HTTPS_PROXY: 'http://proxy.invalid/' }, undefined],
  ['win32', { Https_Proxy: 'http://proxy.invalid/' }, 'http://proxy.invalid/'],
  ['win32', { No_Proxy: 'mirror.invalid', HTTPS_PROXY: 'http://proxy.invalid/' }, undefined],
] as const)('respects inherited proxy variables on %s with %j', async (platform, variables, expected) => {
  const base = getCurrentSourceTestIsolation().env;
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !/proxy$|^npm_config_registry$/iu.test(key)));
  let selected: string | undefined = 'unobserved';
  await queryRegistry({ ...env, ...variables, npm_config_registry: 'https://mirror.invalid/' }, {
    platform, fetchDistTags: async ({ proxy }) => { selected = proxy?.href; return tags; },
  });
  expect(selected).toBe(expected);
});

it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)('pins %s to the scoped mirror despite late npmrc and environment changes', async manager => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const globalRoot = path.join(layout.fixtureCwd, 'node_modules');
  const packageRoot = path.join(globalRoot, '@lesliechan721', 'aw');
  const manifest = path.join(packageRoot, 'package.json');
  const registry = 'https://mirror.invalid/old/';
  const other = 'https://mirror.invalid/new/';
  const scope = (url: string) => fs.outputFile(layout.npmUserConfigPath, '@lesliechan721:registry=' + url);
  await scope(registry);
  await fs.outputJson(manifest, { name: '@lesliechan721/aw', version: '0.1.0' });
  let checks = 0;
  let invocation;
  const result = await applyUpdate({
    env: { ...env, Yarn_Registry: other, YARN_REGISTRY: other, NpM_Config_Registry: other,
      'NPM_CONFIG_@lesliechan721:REGISTRY': other }, packageRoot, currentVersion: '0.1.0',
    fetchDistTags: async () => { if (++checks === 2) await scope(other); return tags; },
    installDetector: async () => ({ kind: `${manager}-global`, packageRoot, globalRoot, upgradable: true, displayCommand: manager }),
    runPackageManager: async (name, args, childEnv) => {
      const config = args.find(arg => arg.startsWith('--config='))?.slice('--config='.length);
      invocation = { name, args, registry: childEnv.npm_config_registry, yarn: childEnv.YARN_REGISTRY,
        scope: childEnv['npm_config_@lesliechan721:registry'], conflicting: Object.values(childEnv).includes(other),
        bunConfig: config && await fs.readFile(config, 'utf8') };
      await fs.outputJson(manifest, { name: '@lesliechan721/aw', version: tags.latest });
      return { ok: true, started: true, output: '' };
    },
  }, { yes: true });
  expect(result.status).toBe('success');
  expect(checks).toBe(2);
  expect(invocation).toMatchObject({ name: manager, registry, yarn: registry, scope: registry, conflicting: false,
    args: expect.arrayContaining(['@lesliechan721/aw@1.0.0', '--registry=' + registry,
      ...(['npm', 'pnpm'].includes(manager) ? ['--@lesliechan721:registry=' + registry] : [])]),
    ...(manager === 'bun' ? { bunConfig: expect.stringContaining('"@lesliechan721" = "' + registry + '"') } : {}),
  });
});

it('uses scope mirrors and global proxy policy including NO_PROXY and redacts failures', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const options = { ...env, npm_config_registry: 'https://other.invalid/' };
  await fs.outputFile(layout.npmUserConfigPath, 'registry=https://default.invalid\n@lesliechan721:registry=https://mirror.invalid/prefix\n//mirror.invalid/:_authToken=secret\n');
  const proxy = 'http://user:secret@proxy.invalid:8080';
  const policy = (noProxy: string) => fs.outputJson(path.join(layout.awHomeDir, 'network-proxy.json'), {
    schemaVersion: 1, kind: 'aw-network-proxy', global: { mode: 'custom', proxy: { url: proxy, noProxy } }, agents: {},
  });
  await policy('localhost');
  let seen: string | undefined;
  const fetchDistTags = async (request: { proxy?: URL }) => {
    seen = request.proxy?.href;
    return { ...tags, secret: 'private' };
  };
  expect(await queryRegistry(options, { fetchDistTags })).toMatchObject({ registryUrl: 'https://mirror.invalid/prefix/', tags });
  expect(seen).toBe(new URL(proxy).href);
  await policy('.invalid');
  await queryRegistry(options, { fetchDistTags });
  expect(seen).toBeUndefined();
  expect(await queryRegistry(options, { fetchDistTags: async () => { throw new Error(proxy); } })).toEqual({ error: 'cliUpdateRegistryUnavailable' });
  expect(await queryRegistry(options, { fetchDistTags: async () => ({ latest: 'secret' }) })).toEqual({ error: 'cliUpdateRegistryInvalid' });
  await fs.writeFile(layout.npmUserConfigPath, '@lesliechan721:registry=file:///secret');
  expect(await queryRegistry(options, { fetchDistTags })).toEqual({ error: 'cliUpdateRegistryInvalid' });
});

it('expires at twelve hours, binds version/channel and discards corrupt cache records', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const file = path.join(layout.awHomeDir, 'cli-update-cache.json');
  const start = Date.UTC(2026, 0, 1);
  const ttl = 12 * 3600 * 1000;
  const observation = { ...tags, raw: 'secret' };
  await writeUpdateCache(env, '0.1.0', 'auto', observation, () => start);
  const content = await fs.readFile(file, 'utf8');
  expect(content).not.toContain('secret');
  expect(await readUpdateCache(env, '0.1.0', 'auto', () => start + ttl - 1)).toMatchObject({ tags });
  expect(await readUpdateCache(env, '0.1.0', 'auto', () => start + ttl)).toBeNull();
  expect(await readUpdateCache(env, '0.2.0', 'auto', () => start)).toBeNull();
  expect(await readUpdateCache(env, '0.1.0', 'beta', () => start)).toBeNull();
  for (const invalid of ['{', JSON.stringify({ ...JSON.parse(content), schemaVersion: 2 }), content.replace('1.0.0', 'oops')]) {
    await fs.writeFile(file, invalid);
    expect(await readUpdateCache(env, '0.1.0', 'auto', () => start)).toBeNull();
  }
});

it.each(['EACCES', 'EBUSY', 'AbortError', 'TimeoutError'])('retains a recovery receipt on installer failure (%s)', async code => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const globalRoot = path.join(layout.fixtureCwd, 'node_modules');
  const packageRoot = path.join(globalRoot, '@lesliechan721', 'aw');
  await fs.outputJson(path.join(packageRoot, 'package.json'), { name: '@lesliechan721/aw', version: '0.1.0' });
  const result = await applyUpdate({
    env, packageRoot, currentVersion: '0.1.0', explicitJson: true,
    fetchDistTags: async () => tags,
    installDetector: async () => ({ kind: 'npm-global', packageRoot, globalRoot, upgradable: true,
      displayCommand: 'npm install -g @lesliechan721/aw@1.0.0' }),
    runPackageManager: async () => { throw Object.assign(new Error('secret'), { code }); },
  }, { yes: true });
  expect(result).toMatchObject({ status: 'partial', data: { installedVersion: '0.1.0', upgraded: false },
    nextActions: [{ kind: 'manual', message: 'npm install -g @lesliechan721/aw@1.0.0' }] });
  expect(JSON.stringify(result)).not.toContain('secret');
});

it('only updates valid preferences with a live AW_HOME lease', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const file = path.join(layout.awHomeDir, 'cli-update-config.json');
  expect(await readUpdateConfig(env)).toEqual({ schemaVersion: 1, autoUpdate: false });
  const expired = await withAwHomeMutationLock({ env, action: async token => {
    await writeUpdateConfig(env, token, true);
    return token;
  } });
  expect(await readUpdateConfig(env)).toEqual({ schemaVersion: 1, autoUpdate: true });
  if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  await expect(writeUpdateConfig(env, expired, false)).rejects.toThrow();
  for (const invalid of ['{', '{"schemaVersion":2,"autoUpdate":true}', '{"schemaVersion":1,"autoUpdate":"yes"}']) {
    await fs.writeFile(file, invalid);
    await expect(withAwHomeMutationLock({ env, action: token => writeUpdateConfig(env, token, false) })).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe(invalid);
  }
});

// Corepack shims/nodewin/pnpm.cmd and Yarn Classic 1.22.22 bin/yarn.cmd.
const corepackCmd = String.raw`@SETLOCAL
@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\node_modules\corepack\dist\pnpm.js" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\node_modules\corepack\dist\pnpm.js" %*
)
`;
const yarnCmd = String.raw`@echo off
node "%~dp0\yarn.js" %*
`;

it.each(['pnpm', 'yarn'] as const)('resolves Corepack %s.cmd without executing wrapper instructions', async name => {
  const bin = await fs.realpath(getCurrentSourceTestIsolation().layout.fixtureCwd);
  const root = path.join(bin, 'node_modules', 'corepack');
  const entry = path.join(root, 'dist', name + '.js');
  const shim = path.join(bin, name + '.cmd');
  const cmd = corepackCmd.replaceAll('pnpm', name);
  await fs.outputFile(entry, 'console.log(process.argv)');
  await fs.writeJson(path.join(root, 'package.json'), { name: 'corepack', bin: { [name]: './dist/' + name + '.js' } });
  await fs.writeFile(shim, cmd);
  const resolve = () => resolveWindowsPackageManager(name, bin, { Path: bin, PathExt: '.cmd' });
  expect(await resolve()).toEqual({ command: process.execPath, argsPrefix: [entry] });
  await fs.writeFile(shim, cmd.replaceAll('node_modules', '..'));
  await expect(resolve()).rejects.toThrow();
  await fs.writeFile(shim, cmd);
  const outside = path.join(bin, 'outside');
  await fs.rename(path.dirname(entry), outside);
  await fs.symlink(outside, path.dirname(entry), 'junction');
  await expect(resolve()).rejects.toThrow();
});

it('binds Yarn Classic yarn.cmd to its parent package and refuses unknown wrappers', async () => {
  const root = await fs.realpath(getCurrentSourceTestIsolation().layout.fixtureCwd);
  const bin = path.join(root, 'bin');
  const entry = path.join(bin, 'yarn.js');
  await fs.outputFile(entry, "require('../lib/cli.js')");
  await fs.outputFile(path.join(root, 'lib', 'cli.js'), 'console.log(process.argv)');
  await fs.writeJson(path.join(root, 'package.json'), { name: 'yarn', version: '1.22.22', bin: { yarn: './bin/yarn.js' } });
  await fs.writeFile(path.join(bin, 'yarn.cmd'), yarnCmd);
  const resolve = () => resolveWindowsPackageManager('yarn', bin, { Path: bin, PathExt: '.bat;.cmd' });
  expect(await resolve()).toEqual({ command: process.execPath, argsPrefix: [entry] });
  await fs.appendFile(path.join(bin, 'yarn.cmd'), 'echo untrusted');
  await expect(resolve()).rejects.toThrow();
  await fs.writeFile(path.join(bin, 'yarn.bat'), yarnCmd);
  await expect(resolve()).rejects.toThrow();
});

it.each(['exe', 'com'])('requires a regular native Windows .%s package manager', async ext => {
  const bin = await fs.realpath(getCurrentSourceTestIsolation().layout.fixtureCwd);
  const command = path.join(bin, 'bun.' + ext);
  await fs.writeFile(command, '');
  const resolve = (dir: string) => resolveWindowsPackageManager('bun', bin, { Path: dir, PathExt: '.' + ext });
  expect(await resolve(bin)).toEqual({ command, argsPrefix: [] });
  const link = path.join(bin, 'redirect');
  await fs.symlink(bin, link, 'junction');
  await expect(resolve(link)).rejects.toThrow();
});

// Output of npm 11's cmd-shim for Corepack's pnpm bin.
const npmCorepackCmd = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\corepack\dist\pnpm.js" %*
`;

it.each(['corepack', 'pnpm'])('binds an npm-generated %s shim without following an in-package junction', async name => {
  const bin = await fs.realpath(getCurrentSourceTestIsolation().layout.fixtureCwd);
  const root = path.join(bin, 'node_modules', name);
  const entry = path.join(root, 'dist', 'pnpm.js');
  await fs.outputFile(entry, '#!/usr/bin/env node\n');
  await fs.writeJson(path.join(root, 'package.json'), { name, bin: { pnpm: './dist/pnpm.js' } });
  await fs.writeFile(path.join(bin, 'pnpm.cmd'), npmCorepackCmd.replace('corepack', name));
  const resolve = () => resolveWindowsPackageManager('pnpm', bin, { Path: bin, PathExt: '.cmd' });
  expect(await resolve()).toEqual({ command: process.execPath, argsPrefix: [entry] });
  const redirected = path.join(root, 'redirected');
  await fs.rename(path.dirname(entry), redirected);
  await fs.symlink(redirected, path.dirname(entry), 'junction');
  await expect(resolve()).rejects.toThrow();
});
