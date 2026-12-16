import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expect, it, vi } from 'vitest';

import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import * as paths from '../../src/utils/paths.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { createTtyRuntimeStreams, runCliEntry, type RunCliEntryOptions } from '../helpers/cli-entry.js';

function client(url: URL) {
  const bearer = 'Bearer ' + url.hash.slice('#token='.length);
  return (pathname: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: NodeJS.Dict<string | string[]>; text: string }>((resolve, reject) => {
      const req = request(new URL(pathname, url), {
        method, headers: { Authorization: bearer, 'Content-Type': 'application/json', ...headers },
      }, res => {
        let text = '';
        res.setEncoding('utf8').on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
}

async function launch(args: string[], options: RunCliEntryOptions = {}) {
  let started!: (url: URL) => void;
  const ready = new Promise<URL>(resolve => { started = resolve; });
  const done = runCliEntry(['ui', ...args], { ...options, io: { stdout(text) {
    const match = text.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+/u);
    if (match) started(new URL(match[0]));
  } } });
  const url = await Promise.race([ready, done.then(({ exitCode }) => { throw new Error('Early exit ' + exitCode); })]);
  const api = client(url);
  return { url, api, async stop() {
    await api('/api/session/shutdown', 'POST');
    expect((await done).exitCode).toBe(0);
  } };
}

it.skipIf(process.platform === 'win32')('falls back on opener failure and authenticates only the current loopback session', async () => {
  const { api, url, stop } = await launch([], { ...createTtyRuntimeStreams(), env: { PATH: process.cwd(), CI: 'false' } });
  try {
    expect(url.hash).toMatch(/^#token=[\w-]{43}$/u);
    const page = await api('/');
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.text).not.toContain(url.hash.slice(7));
    for (const headers of [{ Host: 'example.org' }, { Origin: 'null' }, { Origin: url.origin + '/' }]) {
      expect((await api('/api/bootstrap', 'GET', undefined, headers)).status).toBe(403);
    }
    const denied = await api('/api/bootstrap', 'GET', undefined, { Authorization: '' });
    expect(denied.status).toBe(401);
    expect(denied.headers['cache-control']).toBe('no-store');
    expect(denied.headers['x-content-type-options']).toBe('nosniff');
    expect((await api('/api/bootstrap', 'GET', undefined, { Origin: url.origin })).status).toBe(200);
    const local = 'localhost:' + url.port;
    expect((await api('/api/bootstrap', 'GET', undefined, { Host: local, Origin: 'http://' + local })).status).toBe(200);
    expect((await runCliEntry(['ui', '--no-open', '--port', url.port])).exitCode).toBe(1);
  } finally { await stop(); }
  const next = await launch(['--no-open', '--port', url.port]);
  try {
    expect((await api('/api/bootstrap')).status).toBe(401);
  } finally { await next.stop(); }
});

it('rechecks exact roots without merging a retired nested project into its parent', async () => {
  const parent = path.resolve('repo');
  const root = path.join(parent, 'child');
  const file = path.join(root, 'private.txt');
  await fs.mkdir(path.join(parent, '.git'), { recursive: true });
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(file, 'ui-hidden-file-value');
  expect((await runCliEntry(['ui', '--cwd', file])).exitCode).toBe(2);
  const { api, stop } = await launch(['--no-open', '--cwd', path.join(root, 'src')]);
  const bootstrap = async () => JSON.parse((await api('/api/bootstrap')).text);
  try {
    expect((await bootstrap()).activeContext).toEqual({ kind: 'project', projectRoot: root });
    const listing = await api('/api/fs/list?path=' + encodeURIComponent(root));
    expect(JSON.parse(listing.text)).toMatchObject({ parentPath: parent, isRepository: true, directories: ['.git', 'src'] });
    expect(listing.text).not.toContain('private.txt');
    expect(listing.text).not.toContain('ui-hidden-file-value');
    for (const [input, code] of [[file, 'notADirectory'], [file + 'x', 'pathNotFound'], [process.cwd(), 'projectRootUnavailable']]) {
      const rejected = await api('/api/projects/resolve', 'POST', { path: input });
      expect(JSON.parse(rejected.text)).toEqual({ code });
    }
    const project = '/api/projects/' + encodeURIComponent(root);
    expect((await api(project, 'PATCH', { pinned: true })).status).toBe(200);
    expect((await api('/api/projects/resolve', 'POST', { path: root })).status).toBe(200);
    expect((await api('/api/ui-state', 'PATCH', { locale: 'en', onboardingDismissed: true })).status).toBe(200);
    expect((await api('/api/ui-state', 'PATCH', { recentProjects: [] })).status).toBe(400);
    await fs.rmdir(path.join(root, '.git'));
    const stale = await api('/api/plugins?context=project&projectRoot=' + encodeURIComponent(root));
    expect(JSON.parse(stale.text)).toEqual({ code: 'projectRootUnavailable' });
    expect(await bootstrap()).toMatchObject({
      uiState: { locale: 'en', onboardingDismissed: true },
      projects: [{ projectRoot: root, pinned: true, availability: 'notRepository' }],
      activeContext: 'user',
    });
    expect((await api(project, 'DELETE')).status).toBe(200);
    expect((await bootstrap()).projects).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toBe('ui-hidden-file-value');
  } finally { await stop(); }
});

it.skipIf(process.platform === 'win32')('serves static assets through a linked package root and rejects links outside web', async () => {
  const pkg = path.resolve('real-package');
  const link = path.resolve('linked-package');
  const web = path.join(pkg, 'dist/web');
  await fs.mkdir(path.join(web, 'assets'), { recursive: true });
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@lesliechan721/aw', version: '1.0.0' }));
  await fs.writeFile(path.join(web, 'index.html'), '<title>linked</title>');
  await fs.writeFile(path.join(web, 'assets/main.js'), 'void 0');
  await fs.writeFile(path.join(pkg, 'outside.js'), 'outside');
  await fs.symlink(path.join(pkg, 'outside.js'), path.join(web, 'assets/outside.js'));
  await fs.symlink(pkg, link, 'dir');
  const root = vi.spyOn(paths, 'resolveCliPackageRoot').mockReturnValue(link);
  try {
    const { api, stop } = await launch(['--no-open']);
    try {
      expect(await api('/')).toMatchObject({ status: 200, text: '<title>linked</title>' });
      expect(await api('/assets/main.js')).toMatchObject({ status: 200, text: 'void 0' });
      expect(await api('/assets/outside.js')).toMatchObject({ status: 404 });
    } finally { await stop(); }
  } finally { root.mockRestore(); }
});

it.skipIf(process.platform === 'win32')('keeps early CLI diagnostics when a large patch is still in the stdin pipe', async () => {
  const { api, stop } = await launch(['--no-open']);
  try {
    for (const mode of ['tiny', 'x'.repeat(512 * 1024)]) {
      const response = await api('/api/plugins/team/demo/config', 'POST', { set: { mode }, scriptTimeoutMs: 1 });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.text)).toMatchObject({ exitCode: 2, result: {
        command: 'plugin.config.patch', status: 'failed', diagnostics: [{ code: 'invalidArguments' }],
      } });
    }
  } finally { await stop(); }
});

it.skipIf(process.platform === 'win32')('streams a multi-MiB CLI receipt and discards stderr and malformed output', async () => {
  const preload = path.resolve('large.mjs');
  await fs.writeFile(preload, `
    const data = { payload: 'v'.repeat(2200000), end: process.argv.at(-1) };
    process.stderr.write('hidden child diagnostic');
    const receipt = { schemaVersion: 2, command: 'source.status', status: 'partial', data, diagnostics: [], nextActions: [] };
    const source = process.argv[2] === 'source';
    await new Promise(resolve => process.stdout.write(source ? JSON.stringify(receipt) : 'hidden invalid output', resolve));
    process.exit(source ? 4 : 1);
  `);
  const { api, stop } = await launch(['--no-open'], { env: { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href } });
  try {
    const response = await api('/api/sources');
    expect(response.status).toBe(200);
    expect(response.text).not.toContain('hidden');
    const output = JSON.parse(response.text);
    expect(output).toMatchObject({ exitCode: 4, result: { status: 'partial', data: { end: '--json' } } });
    expect(output.result.data.payload).toHaveLength(2200000);
    const malformed = await api('/api/targets');
    expect(malformed.status).toBe(502);
    expect(malformed.text).not.toContain('hidden');
  } finally { await stop(); }
});

it.skipIf(process.platform === 'win32').each(['SIGINT', 'POST', 'second SIGINT', 'second SIGTERM'])(
  'drains a real AW writer and stops reads on %s', async mode => {
    const { layout } = getCurrentSourceTestIsolation();
    const preload = path.resolve('observe.mjs');
    // Record child readiness before the CLI waits on our real AW_HOME lock.
    await fs.writeFile(preload, `
      import fs from 'node:fs';
      setTimeout(() => process.exit(99), 25000).unref();
      if (process.argv[2] === 'target') {
        process.on('SIGINT', () => { fs.writeFileSync('interrupted', ''); process.exit(130); });
        fs.writeFileSync('writer', String(process.pid));
      }
      if (process.argv[2] === 'source') {
        process.on('SIGTERM', () => { fs.writeFileSync('terminated', ''); process.exit(143); });
        fs.writeFileSync('reader', String(process.pid));
        await new Promise(resolve => setTimeout(resolve, 20000));
      }
    `);
    const entry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
    const child = spawn(process.execPath, [entry, 'ui', '--no-open'], {
      detached: true, env: { ...process.env, PATH: process.cwd(), NODE_OPTIONS: '--import=' + pathToFileURL(preload).href },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    const force = mode.startsWith('second');
    const signal = () => process.kill(-child.pid!, mode === 'second SIGTERM' ? 'SIGTERM' : 'SIGINT');
    try {
      await vi.waitFor(() => expect(stdout.includes('#token=')).toBe(true), { timeout: 4000 });
      const api = client(new URL(stdout.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+/u)![0]));
      const write = () => api('/api/targets', 'POST', { targets: ['generic'] });
      let writing!: ReturnType<typeof write>;
      await withAwHomeMutationLock({ action: async () => {
        writing = write();
        void writing.catch(() => {});
        const reading = api('/api/sources/team/check', 'POST');
        void reading.catch(() => {});
        await vi.waitFor(() => expect(existsSync('writer') && existsSync('reader')).toBe(true), { timeout: 4000 });
        expect(await write()).toMatchObject({ status: 409, text: '{"code":"writeInProgress"}' });
        if (mode === 'POST') await api('/api/session/shutdown', 'POST');
        else signal();
        await vi.waitFor(() => expect(existsSync('terminated')).toBe(true), { timeout: 2000 });
        expect((await reading).status).toBe(503);
        expect(await write()).toMatchObject({ status: 503, text: '{"code":"sessionShuttingDown"}' });
        expect((await api('/api/bootstrap')).status).toBe(503);
        expect(JSON.parse((await api('/api/session/shutdown', 'POST')).text)).toEqual({ accepted: true, waitingForWrite: true });
        expect(existsSync('interrupted')).toBe(false);
        if (force) {
          signal();
          expect(await closed).toEqual([mode === 'second SIGTERM' ? 143 : 130, null]);
          const pid = Number(await fs.readFile('writer', 'utf8'));
          await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
        }
      } });
      const preferences = path.join(layout.awHomeDir, 'deployment-preferences.json');
      if (force) {
        expect(existsSync(preferences)).toBe(false);
      } else {
        expect(JSON.parse((await writing).text)).toMatchObject({ exitCode: 0, result: { status: 'success' } });
        expect(await closed).toEqual([0, null]);
        expect(JSON.parse(await fs.readFile(preferences, 'utf8'))).toMatchObject({ targets: ['generic'] });
        expect(await fs.readdir(layout.localMarketplaceStagingRoot, { recursive: true }))
          .not.toContainEqual(expect.stringContaining('aw-home-mutation.lock'));
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  });

it.skipIf(process.platform === 'win32')('previews and activates a local source, preserves CLI outcomes and protects config values', async () => {
  const catalog = path.resolve('catalog');
  await createCatalogSnapshotFixture(catalog, 'demo', [], '# demo\n', manifest => {
    manifest.config = { schemaVersion: 5, fields: {
      token: { type: 'string', sensitive: true }, mode: { type: 'string', default: 'default' },
    } };
  });
  const { api, stop } = await launch(['--no-open'], { env: { PATH: process.cwd() } });
  const secret = 'sensitive-ui-9264';
  async function call(route: string, body?: object) {
    const response = await api('/api/' + route, body ? 'POST' : 'GET', body);
    expect(response.text.includes(secret)).toBe(false);
    expect(response.status, route).toBe(200);
    return JSON.parse(response.text);
  }
  try {
    const add = { action: 'add', id: 'team', path: catalog, primary: true, autoCheck: false };
    expect(await call('sources/preview', add)).toMatchObject({ result: { data: { dryRun: true } } });
    expect((await call('sources/execute', { ...add, yes: true })).exitCode).toBe(0);
    expect((await call('sources/team/check', {})).result.command).toBe('source.status');
    expect((await call('sources/execute', { action: 'sync', id: 'team', yes: true })).exitCode).toBe(0);
    const plugins = await call('plugins?locale=en');
    expect(plugins.list.result.data.items).toContainEqual(expect.objectContaining({ pluginId: 'team/demo' }));
    expect(plugins.status.result.command).toBe('plugin.status');
    const detail = await call('plugins/team/demo?locale=en');
    expect(detail.show.result.data.pluginId).toBe('team/demo');
    expect(detail.commands).toContain('aw source sync team');
    const config = 'plugins/team/demo/config';
    expect((await call(config, { set: { token: secret, mode: 'local' } })).exitCode).toBe(0);
    const read = await call(config + '?locale=en');
    expect(read.schema.result.data.fields.token.sensitive).toBe(true);
    expect(read.get.result.data.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'token', valueState: 'configured', effectiveValue: '[redacted]', sourceLayer: 'common' }),
      expect.objectContaining({ key: 'mode', effectiveValue: 'local' }),
    ]));
    expect((await call(config, { set: { token: { invalid: secret } } })).exitCode).toBe(2);
    expect((await call(config + '/suggestions', { fieldPath: 'mode' })).result.command).toBe('plugin.config.suggestions');
    expect((await call(config + '/apply', { targets: ['generic'] })).result.command).toBe('plugin.config.apply');
    expect((await call(config + '/reset', { yes: true })).exitCode).toBe(0);
    const install = { action: 'install', plugins: ['team/demo'], scope: 'user', only: 'requirements' };
    expect((await call('lifecycle/preview', install)).result.data.dryRun).toBe(true);
    expect((await call('lifecycle/execute', { ...install, yes: true })).exitCode).toBe(0);
    expect((await api('/api/lifecycle/preview', 'POST', { ...install, plugins: ['--yes'] })).status).toBe(400);
  } finally { await stop(); }
}, 30000);
