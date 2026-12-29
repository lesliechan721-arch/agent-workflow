import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import { expect, it, onTestFinished } from 'vitest';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { resolveWindowsPackageManager } from '../../src/utils/cli-update-install.js';

const cli = fileURLToPath(new URL('../../', import.meta.url));
const fakeNpm = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
if (args[0] === 'root' && args.includes('-g')) {
  console.log(fs.readFileSync(env.ROOT_FILE, 'utf8'));
  if (env.NEXT_ROOT) fs.writeFileSync(env.ROOT_FILE, env.NEXT_ROOT);
} else {
  fs.appendFileSync(env.LOG, JSON.stringify({ args, registry: env.npm_config_registry, proxy: env.HTTP_PROXY }) + '\n');
  if (env.FAIL) {
    console.error('secret');
    if (env.FAIL === 'partial') fs.unlinkSync(env.MANIFEST);
    process.exit(1);
  }
  if (!env.NO_CHANGE) {
    const pkg = JSON.parse(fs.readFileSync(env.MANIFEST));
    pkg.version = args.find(a => a.startsWith('@lesliechan721/aw@')).split('@').at(-1);
    fs.writeFileSync(env.MANIFEST, JSON.stringify(pkg));
    if (env.MOVE_DIST) fs.renameSync(env.MOVE_DIST, env.MOVE_DIST + '.old');
  }
}
`;

// npm 11.11.0 bin/npm.cmd, as distributed with Node 24.
const npmCmd = String.raw`:: Created by npm, please don't edit manually.
@ECHO OFF

SETLOCAL

SET "NODE_EXE=%~dp0\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)

SET "NPM_PREFIX_JS=%~dp0\node_modules\npm\bin\npm-prefix.js"
SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_NPM_CLI_JS=%%F\node_modules\npm\bin\npm-cli.js"
)
IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (
  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"
)

"%NODE_EXE%" "%NPM_CLI_JS%" %*
`;

async function windowsNpm(bin: string) {
  const npm = path.join(bin, 'node_modules', 'npm');
  const entry = path.join(npm, 'bin', 'npm-cli.js');
  await fs.outputJson(path.join(npm, 'package.json'), { name: 'npm', bin: { npm: 'bin/npm-cli.js' } });
  await fs.outputFile(entry, fakeNpm);
  await fs.outputFile(path.join(bin, 'npm.cmd'), npmCmd.replaceAll('\n', '\r\n'));
  return entry;
}

it('resolves the official npm.cmd to the bundled Node entry and rejects tampering', async () => {
  const { layout } = getCurrentSourceTestIsolation();
  const bin = path.join(await fs.realpath(layout.fixtureCwd), 'Node & npm');
  const entry = await windowsNpm(bin);
  const resolve = () => resolveWindowsPackageManager('npm', bin, { Path: bin, PathExt: '.cmd' });
  expect(await resolve()).toEqual({ command: process.execPath, argsPrefix: [entry] });
  await fs.appendFile(path.join(bin, 'npm.cmd'), 'echo unexpected');
  await expect(resolve()).rejects.toThrow();
  await fs.writeFile(path.join(bin, 'npm.cmd'), npmCmd);
  await fs.writeJson(path.join(bin, 'node_modules', 'npm', 'package.json'), { name: 'foreign' });
  await expect(resolve()).rejects.toThrow();
});

async function fixture() {
  const { layout, env: base } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const root = path.join(cwd, 'lib', 'node_modules');
  const pkg = path.join(root, '@lesliechan721', 'aw');
  const bin = path.join(cwd, 'bin');
  const manifest = path.join(pkg, 'package.json');
  const version = (version: string) => fs.outputJson(manifest, { name: '@lesliechan721/aw', version, type: 'module' });
  await version('1.0.0');
  await fs.ensureDir(layout.homeDir);
  await fs.copy(path.join(cli, 'dist'), path.join(pkg, 'dist'), {
    filter: source => !source.endsWith('.map') && !['web', 'plugins-dist'].includes(path.basename(source)),
  });
  await fs.symlink(path.join(cli, 'node_modules'), path.join(pkg, 'node_modules'), 'junction');
  if (process.platform === 'win32') await windowsNpm(bin);
  else await fs.outputFile(path.join(bin, 'npm'), fakeNpm, { mode: 0o755 });
  const requests: string[] = [];
  const registry = { status: 200, body: JSON.stringify({ latest: '1.2.0', beta: '2.0.0-beta.1' }) };
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    res.writeHead(registry.status).end(registry.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Invalid registry address');
  const url = 'http://127.0.0.1:' + address.port + '/mirror/';
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(base).filter(([key]) => !/^(?:path|ci|aw_no_update_check|.*proxy|npm_config_registry)$/iu.test(key))),
    PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
    LOG: path.join(cwd, 'install.log'), MANIFEST: manifest, ROOT_FILE: path.join(cwd, 'root.txt'),
    npm_config_registry: url, NO_PROXY: '127.0.0.1', HTTP_PROXY: 'http://proxy.invalid:4444',
  };
  await fs.writeFile(env.ROOT_FILE!, root);
  const run = (args: string[], tty = '', dev = false, answer?: string) => {
    const setup = tty ? ['--import', 'data:text/javascript,' + encodeURIComponent(
      ['stdin', 'stdout', 'stderr'].map((name, index) =>
        'Object.defineProperty(process.' + name + ',"isTTY",{value:' + (tty[index] === '1') + '})').join(';'))] : [];
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile(process.execPath, [...setup, path.join(dev ? cli : pkg, 'dist', 'index.js'), ...args],
        { cwd, env, timeout: 10000 }, (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') return reject(error);
          resolve({ code: Number(error?.code ?? 0), stdout, stderr });
        });
      child.stdin?.end(answer);
    });
  };
  const update = async (code: number, ...args: string[]) => {
    const result = await run(['self', 'update', ...args, '--json']);
    expect(result.code, result.stderr + result.stdout).toBe(code);
    expect(result.stdout + result.stderr).not.toContain('secret');
    return { ...JSON.parse(result.stdout), stderr: result.stderr };
  };
  return { run, update, env, layout, requests, url, registry, version, server };
}

it('reads preferences when the AW_HOME lock directory cannot be created', async () => {
  const { update, layout } = await fixture();
  await fs.outputFile(path.join(path.dirname(layout.awHomeDir), '.aw-local-marketplace-staging'), 'occupied');
  await fs.outputJson(path.join(layout.awHomeDir, 'cli-update-config.json'), { schemaVersion: 1, autoUpdate: true });
  expect((await update(0, 'config')).data.autoUpdate).toBe(true);
  expect((await update(1, 'config', '--auto-update', 'off')).diagnostics[0].code).toBe('cliUpdateConfigInvalid');
  expect((await update(0, 'config')).data.autoUpdate).toBe(true);
});

it('keeps cached checks offline, returns safe errors and permits preference changes offline', async () => {
  const { update, requests, registry, env } = await fixture();
  expect((await update(0, 'check', '--cached')).data).toMatchObject({ latestVersion: null, cacheMiss: true, fromCache: false, updateAvailable: false });
  expect(requests).toEqual([]);
  expect((await update(0, 'check')).data).toMatchObject({ currentVersion: '1.0.0', latestVersion: '1.2.0', fromCache: false,
    preferences: { autoUpdate: false }, installMethod: { kind: 'npm-global', upgradable: true } });
  expect((await update(0, 'check', '--cached')).data.fromCache).toBe(true);
  expect((await update(0, 'check', '--cached', '--channel', 'beta')).data.cacheMiss).toBe(true);
  expect(requests).toEqual(['/mirror/-/package/@lesliechan721%2Faw/dist-tags']);
  registry.status = 503;
  registry.body = 'secret';
  const failed = await update(1, 'check');
  expect(failed.diagnostics[0].code).toBe('cliUpdateRegistryUnavailable');
  expect(failed.nextActions.length).toBeGreaterThan(0);
  registry.status = 200;
  registry.body = JSON.stringify({ latest: '1.2.0', other: 'secret'.repeat(12000) });
  expect((await update(1, 'check')).diagnostics[0].code).toBe('cliUpdateRegistryInvalid');
  await update(0, 'config', '--auto-update', 'on');
  expect((await update(0, 'config')).data.autoUpdate).toBe(true);
  expect(await fs.pathExists(env.LOG!)).toBe(false);
});

it('prompts only on a terminal and finishes rendering even after dist is replaced', async () => {
  const { run, env } = await fixture();
  const args = ['self', 'update', 'apply', '--no-progress'];
  const denied = await run(args, '111', false, 'no\n');
  expect(denied.code).toBe(3);
  expect(denied.stderr).toContain('[y/N]');
  expect(await fs.pathExists(env.LOG!)).toBe(false);
  env.MOVE_DIST = path.join(path.dirname(env.MANIFEST!), 'dist');
  const accepted = await run(args, '111', false, 'yes\n');
  expect(accepted.code, accepted.stderr + accepted.stdout).toBe(0);
  expect(accepted.stdout).toContain('1.2.0');
  expect(await fs.pathExists(env.MOVE_DIST + '.old')).toBe(true);
});

it('rechecks the registry in the lock and never installs a different release than reviewed', async () => {
  const { server, registry, update, env } = await fixture();
  server.once('request', () => { registry.body = JSON.stringify({ latest: '1.3.0' }); });
  expect((await update(3, 'apply', '--yes')).diagnostics[0].code).toBe('cliUpdateTargetChanged');
  expect(await fs.pathExists(env.LOG!)).toBe(false);
});

it('previews, requests confirmation, then installs exactly once with correlated progress', async () => {
  const { update, env, url, layout } = await fixture();
  await update(2, 'apply', '--dry-run', '--yes');
  const pending = { required: true, provided: false, effects: [expect.objectContaining({ impact: 'user-wide' })] };
  expect((await update(0, 'apply', '--dry-run')).data).toMatchObject({ dryRun: true, upgraded: false, confirmation: pending });
  expect(await fs.pathExists(path.join(layout.awHomeDir, 'cli-update-cache.json'))).toBe(false);
  const blocked = await update(3, 'apply');
  expect(blocked.diagnostics[0].code).toBe('confirmationRequired');
  expect(blocked.data.confirmation).toMatchObject(pending);
  expect(blocked.nextActions).toContainEqual(expect.objectContaining({ kind: 'command', requiresConfirmation: true }));
  expect(await fs.pathExists(env.LOG!)).toBe(false);
  const applied = await update(0, 'apply', '--yes', '--progress-jsonl');
  expect(applied.data).toMatchObject({ previousVersion: '1.0.0', targetVersion: '1.2.0', installedVersion: '1.2.0',
    upgraded: true, restartRequired: true, confirmation: { required: true, provided: true } });
  const frames = applied.stderr.trim().split('\n').map((line: string) => JSON.parse(line));
  expect([...new Set(frames.map((f: { stage: string }) => f.stage))]).toEqual(['preflight', 'install', 'verify']);
  for (const frame of frames) expect(frame).toMatchObject({ protocol: 'aw.progress.v1', operationKind: 'cli-update', operationId: applied.data.operationId });
  expect((await update(0, 'check', '--cached')).data).toMatchObject({ fromCache: true, updateAvailable: false });
  expect((await update(0, 'apply', '--yes')).data.upgraded).toBe(false);
  expect(await fs.readJson(env.LOG!)).toMatchObject({ args: expect.arrayContaining(['install', '-g', '@lesliechan721/aw@1.2.0']),
    registry: url, proxy: env.HTTP_PROXY });
});

it.each(['version', 'config', 'prefix', 'up-to-date'])('rechecks %s after waiting for AW_HOME', async change => {
  const { update, server, env, version, layout, registry } = await fixture();
  const noOp = change === 'version' || change === 'up-to-date';
  if (change === 'up-to-date') registry.body = JSON.stringify({ latest: '1.0.0' });
  if (change === 'prefix') env.NEXT_ROOT = layout.tmpDir;
  await update(0, 'config', '--auto-update', 'on');
  const command = await withAwHomeMutationLock({ env, action: async () => {
    const first = once(server, 'request');
    const pending = update(noOp ? 0 : 3, 'apply', '--yes', ...(change === 'up-to-date' ? [] : ['--auto']));
    await Promise.race([first, pending.then(() => { throw new Error('Did not wait for the lock'); })]);
    if (noOp) await version('2.0.0');
    if (change === 'config') await fs.outputJson(path.join(layout.awHomeDir, 'cli-update-config.json'), { schemaVersion: 1, autoUpdate: false });
    return { pending };
  } });
  const result = await command.pending;
  if (noOp) expect(result.data).toMatchObject({ installedVersion: '2.0.0', upgraded: false });
  else expect(result.diagnostics[0].code).toBe(change === 'config' ? 'autoUpdateDisabled' : 'cliUpdatePrefixMismatch');
  expect(await fs.pathExists(env.LOG!)).toBe(false);
});

it('finishes the terminal command before a detached cache refresh returns', async () => {
  const { server, run, requests, layout } = await fixture();
  server.removeAllListeners('request');
  const request = once(server, 'request', { signal: AbortSignal.timeout(8000) });
  const args = ['self', 'describe', '--no-progress'];
  const first = await run(args, '111');
  expect(first).toMatchObject({ code: 0, stderr: '' });
  const [req, response] = await request;
  server.on('request', (extra, res) => { requests.push(extra.url ?? ''); res.writeHead(503).end(); });
  expect(req.url).toBe('/mirror/-/package/@lesliechan721%2Faw/dist-tags');
  response.end(JSON.stringify({ latest: '1.5.0' }));
  await expect.poll(() => fs.pathExists(path.join(layout.awHomeDir, 'cli-update-cache.json')), { timeout: 5000 }).toBe(true);
  expect((await run(args, '111')).stderr).toContain('1.5.0');
  expect(requests).toEqual([]);
});

it('reports unverified replacements as partial and never copies installer stderr', async () => {
  const { update, env } = await fixture();
  env.NO_CHANGE = '1';
  expect((await update(4, 'apply', '--yes')).data.installedVersion).toBe('1.0.0');
  env.FAIL = 'partial';
  expect(await update(4, 'apply', '--yes')).toMatchObject({ status: 'partial', data: { installedVersion: null, upgraded: false } });
});

it('prints one stderr reminder only for an ordinary three-stream terminal command', async () => {
  const { update, run, env, layout } = await fixture();
  await update(0, 'check');
  const args = ['self', 'describe', '--no-progress'];
  const tty = await run(args, '111');
  expect(tty.code).toBe(0);
  expect(tty.stderr.trim().split('\n')).toEqual([expect.stringContaining('aw self update apply')]);
  expect(tty.stdout).not.toContain('aw self update apply');
  for (const streams of ['011', '101', '110', '']) expect((await run(args, streams)).stderr).toBe('');
  for (const flag of ['--json', '-j']) expect((await run([...args, flag], '111')).stderr).toBe('');
  expect((await run(['self', 'update', 'check', '--cached'], '111')).stderr).toBe('');
  expect((await run(['self', 'update', 'apply', '--yes', '--progress-jsonl'], '111', true)).stderr).not.toContain('aw self update apply');
  env.CI = 'true';
  expect((await run(args, '111')).stderr).toBe('');
  env.CI = 'build';
  expect((await run(args, '111')).stderr).toBe('');
  delete env.CI;
  env.AW_NO_UPDATE_CHECK = '1';
  expect((await run(args, '111')).stderr).toBe('');
  delete env.AW_NO_UPDATE_CHECK;
  const dev = await run(['self', 'update', 'check', '-j'], '', true);
  expect(JSON.parse(dev.stdout).data.installMethod.kind).toBe('dev-workspace');
  expect((await run(args, '111', true)).stderr).toBe('');
  expect(await fs.pathExists(path.join(layout.awHomeDir, 'cli-update-cache.json'))).toBe(true);
}, 30000);
