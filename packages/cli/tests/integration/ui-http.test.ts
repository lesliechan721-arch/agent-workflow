import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { startUiServer } from '../../src/ui/server.js';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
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
      const payload = Buffer.isBuffer(body) ? body : JSON.stringify(body);
      if (payload !== undefined) req.setHeader('Content-Length', Buffer.byteLength(payload));
      req.end(payload);
    });
}

const eventsPath = '/api/session/events';

async function openEvents(url: URL) {
  const stream = await new Promise<IncomingMessage>((resolve, reject) => {
    request(new URL(eventsPath, url), { headers: {
      Authorization: 'Bearer ' + url.hash.slice(7), Accept: 'text/event-stream',
    } }, resolve).on('error', reject).end();
  });
  expect(stream.statusCode).toBe(200);
  expect(stream.headers).toMatchObject({
    'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', connection: 'keep-alive',
  });
  const [connected] = await once(stream.setEncoding('utf8'), 'data');
  expect(connected).toMatch(/^:.*\n\n/u);
  return stream;
}

const childDiscoveryIsolationImport = `--import=${new URL('./fixtures/ui-child-discovery-isolation.mjs', import.meta.url).href}`;

function withChildDiscoveryIsolation(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const existing = env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS;
  const nodeOptions = existing?.includes(childDiscoveryIsolationImport)
    ? existing
    : [childDiscoveryIsolationImport, existing?.trim()].filter(Boolean).join(' ');
  return { ...env, NODE_OPTIONS: nodeOptions };
}

async function launch(args: string[], options: RunCliEntryOptions = {}) {
  let started!: (url: URL) => void;
  const ready = new Promise<URL>(resolve => { started = resolve; });
  const done = runCliEntry(['ui', ...args], {
    ...options,
    env: withChildDiscoveryIsolation(options.env),
    io: { stdout(text) {
      const match = text.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+/u);
      if (match) started(new URL(match[0]));
    } },
  });
  const url = await Promise.race([ready, done.then(({ exitCode }) => { throw new Error('Early exit ' + exitCode); })]);
  const api = client(url);
  return { url, api, done, async stop() {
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

it('starts the grace period only after the last authenticated tab leaves and cancels it on refresh', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const onIdleShutdown = vi.fn();
  const session = await startUiServer({ env, cwd: layout.fixtureCwd, port: 0, version: '1.0.0',
    autoExitOnDisconnect: true, disconnectGraceMs: 150, heartbeatIntervalMs: 20, onIdleShutdown });
  const url = new URL(session.url);
  const api = client(url);
  try {
    for (const headers of [{ Host: 'example.org' }, { Origin: 'null' }]) {
      expect((await api(eventsPath, 'GET', undefined, headers)).status).toBe(403);
    }
    expect((await api(eventsPath, 'GET', undefined, { Authorization: 'Bearer invalid' })).status).toBe(401);
    await wait(200);
    const first = await openEvents(url);
    const [heartbeat] = await once(first, 'data');
    expect(heartbeat).toMatch(/^:.*\n\n/u);
    const second = await openEvents(url);
    first.destroy();
    await wait(200);
    expect(second.destroyed).toBe(false);
    second.destroy();
    await wait(30);
    const refreshed = await openEvents(url);
    await wait(200);
    expect(onIdleShutdown).not.toHaveBeenCalled();
    refreshed.destroy();
    await wait(30);
    expect(onIdleShutdown).not.toHaveBeenCalled();
    expect(await session.closed).toBe(0);
    expect(onIdleShutdown).toHaveBeenCalledTimes(1);
  } finally {
    session.stop();
    await session.closed;
  }
});

it('keeps --no-open sessions alive after disconnect and ends live streams on shutdown', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const session = await startUiServer({ env, cwd: layout.fixtureCwd, port: 0, version: '1.0.0',
    autoExitOnDisconnect: false, disconnectGraceMs: 30 });
  const url = new URL(session.url);
  const api = client(url);
  try {
    (await openEvents(url)).destroy();
    await wait(100);
    const tab = await openEvents(url);
    const ended = once(tab, 'end');
    await api('/api/session/shutdown', 'POST');
    await ended;
    expect(await session.closed).toBe(0);
  } finally {
    session.stop();
    await session.closed;
  }
});

it('drains an AW writer after the last tab closes and rejects new streams while stopping', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const onIdleShutdown = vi.fn();
  const preload = path.resolve('writer.mjs');
  await fs.writeFile(preload, `
    import fs from 'node:fs';
    if (process.argv[2] === 'target') fs.writeFileSync('writer', String(process.pid));
  `);
  const session = await startUiServer({ cwd: layout.fixtureCwd,
    env: withChildDiscoveryIsolation({ ...env, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href }),
    port: 0, version: '1.0.0', autoExitOnDisconnect: true, disconnectGraceMs: 30, onIdleShutdown });
  const url = new URL(session.url);
  const api = client(url);
  try {
    const tab = await openEvents(url);
    let writing!: ReturnType<typeof api>;
    await withAwHomeMutationLock({ action: async () => {
      writing = api('/api/targets', 'POST', { targets: ['generic'] });
      void writing.catch(() => {});
      await vi.waitFor(() => expect(existsSync('writer')).toBe(true), { timeout: 4000 });
      expect(tab.destroyed).toBe(false);
      tab.destroy();
      await vi.waitFor(() => expect(onIdleShutdown).toHaveBeenCalledOnce());
      expect(await api(eventsPath)).toMatchObject({ status: 503, text: '{"code":"sessionShuttingDown"}' });
      expect(JSON.parse((await api('/api/session/shutdown', 'POST')).text)).toEqual({ accepted: true, waitingForWrite: true });
    } });
    expect(JSON.parse((await writing).text)).toMatchObject({ exitCode: 0, result: { status: 'success' } });
    expect(await session.closed).toBe(0);
    const preferences = path.join(layout.awHomeDir, 'deployment-preferences.json');
    expect(JSON.parse(await fs.readFile(preferences, 'utf8'))).toMatchObject({ targets: ['generic'] });
    expect(await fs.readdir(layout.localMarketplaceStagingRoot, { recursive: true }))
      .not.toContainEqual(expect.stringContaining('aw-home-mutation.lock'));
  } finally {
    session.stop();
    await session.closed;
  }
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
    expect((await bootstrap()).activeProjectRoot).toBe(root);
    expect(JSON.parse((await api('/api/ui-state', 'PATCH', { activeProjectRoot: null })).text))
      .toMatchObject({ activeProjectRoot: null, uiState: { activeProjectRoot: null } });
    expect(JSON.parse((await api('/api/ui-state', 'PATCH', { activeProjectRoot: root })).text).activeProjectRoot).toBe(root);
    const listing = await api('/api/fs/list?path=' + encodeURIComponent(root));
    expect(listing).toMatchObject({ status: 404, text: '{"code":"notFound"}' });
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
      activeProjectRoot: null,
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
  await fs.writeFile(path.join(web, 'assets/main.css'), 'body { color: green }');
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
      await fs.rename(pkg, pkg + '.retired');
      expect(await api('/')).toMatchObject({ status: 200, text: '<title>linked</title>' });
      expect(await api('/assets/main.css')).toMatchObject({ status: 200, text: 'body { color: green }' });
      await fs.mkdir(path.join(web, 'assets'), { recursive: true });
      await fs.writeFile(path.join(web, 'index.html'), '<title>replacement</title>');
      await fs.writeFile(path.join(web, 'assets/main.js'), 'void 1');
      expect(await api('/')).toMatchObject({ status: 200, text: '<title>linked</title>' });
      expect(await api('/assets/main.js')).toMatchObject({ status: 200, text: 'void 0' });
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
      detached: true,
      env: withChildDiscoveryIsolation({ ...process.env, PATH: process.cwd(), NODE_OPTIONS: '--import=' + pathToFileURL(preload).href }),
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
    expect(detail.commands).toContainEqual(expect.objectContaining({ command: 'aw source sync team', category: 'source' }));
    expect(detail.commands).toContainEqual(expect.objectContaining({ command: 'aw plugin status team/demo --context user --json' }));
    for (const command of detail.commands) {
      expect(command).toMatchObject({ id: expect.any(String), titleKey: expect.any(String), descriptionKey: expect.any(String) });
      expect(command.command).not.toContain('--force');
    }
    expect((await call('sources')).commands).toContainEqual(expect.objectContaining({ category: 'source', command: 'aw source sync team' }));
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

it('returns configuration availability in the plugin list', async () => {
  const catalog = path.resolve('catalog');
  await createCatalogSnapshotFixture(catalog, 'demo', [], 'demo', manifest => {
    manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' } } };
  });
  const { api, stop } = await launch(['--no-open']);
  try {
    for (const body of [{ action: 'add', path: catalog, primary: true, autoCheck: false }, { action: 'sync' }]) {
      const response = await api('/api/sources/execute', 'POST', { ...body, id: 'team', yes: true });
      expect(JSON.parse(response.text).exitCode).toBe(0);
    }
    const response = await api('/api/plugins');
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text).list.result.data.items).toMatchObject([{ pluginId: 'team/demo', configurable: true }]);
  } finally { await stop(); }
});

const profiles = '/api/profiles';
const profile = profiles + '/fast';
const packageSync = '/api/commands/team/demo/sync';
const ndjson = { Accept: 'application/json, application/x-ndjson' };

it.skipIf(process.platform === 'win32')('captures, edits, previews and applies a profile with a standalone command package', async () => {
  const catalog = path.resolve('catalog');
  const pluginId = 'team/demo';
  const tools = path.join(catalog, 'plugins/demo/tools');
  await fs.mkdir(tools, { recursive: true });
  await fs.writeFile(path.join(tools, 'run.mjs'), 'console.log(1);');
  await fs.writeFile(path.join(tools, 'suggestions.mjs'), `
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const { providerConfigValues } = JSON.parse(input);
    console.log(JSON.stringify({ schemaVersion: 2, status: 'ok', items: [{ title: 'Mode', value: providerConfigValues.mode }] }));
  `);
  await createCatalogSnapshotFixture(catalog, 'demo', [], 'demo', manifest => {
    manifest.platforms = ['codex'];
    manifest.scripts = { config: { suggestions: { runner: 'node', path: './tools/suggestions.mjs' } } };
    manifest.config = { schemaVersion: 5, fields: {
      mode: { type: 'string', default: 'standard' }, choice: { type: 'string', suggestions: { provider: 'mode' } },
    } };
    manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
      routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { scope: 'common', keys: ['mode'] } }, manifest);
  });
  const { api, stop } = await launch(['--no-open'], { env: { PATH: process.cwd() } });
  async function call(route: string, method = 'GET', body?: object) {
    const response = await api(route, method, body);
    expect(response.status, route).toBe(200);
    const receipt = JSON.parse(response.text);
    expect(receipt, route).toMatchObject({ exitCode: 0, result: { schemaVersion: 2, status: 'success' } });
    return receipt.result.data;
  }
  try {
    await call('/api/sources/execute', 'POST', { action: 'add', id: 'team', path: catalog, primary: true, autoCheck: false, yes: true });
    await call('/api/sources/execute', 'POST', { action: 'sync', id: 'team', yes: true });
    expect(await call(packageSync + '/preview', 'POST', {})).toMatchObject({
      dryRun: true, changes: [], confirmation: { required: true, provided: false },
    });
    await call(packageSync, 'POST', { yes: true });
    const common = { set: { mode: 'proposed' } };
    for (const patch of [common, { layers: { common } }]) {
      const review = await call('/api/plugins/team/demo/config/preview', 'POST', { ...patch, apply: true });
      expect(review).toMatchObject({ dryRun: true, configWrite: 'notStarted', confirmation: {
        required: true, provided: false, effects: expect.arrayContaining([expect.objectContaining({ impact: 'shared' })]),
      } });
    }
    expect(existsSync(path.join(getCurrentSourceTestIsolation().layout.awHomeDir, 'plugin-config/team/demo/config.json'))).toBe(false);
    await call('/api/plugins/team/demo/config', 'POST', { set: { mode: 'base' }, yes: true });
    await call(profiles, 'POST', { id: 'base', name: 'Base' });
    const { document } = await call(profiles + '/base?locale=en&context=user');
    document.id = 'fast';
    document.plugins[pluginId].common = { set: { mode: 'speed' } };
    const edit = { document, create: true };
    expect(await call(profile + '/validate', 'POST', edit)).toMatchObject({ dryRun: true, document });
    expect((await call(profiles + '?locale=zh-CN')).profiles.map(({ id }: { id: string }) => id)).toEqual(['base', 'default']);
    expect(await call(profile + '/suggestions', 'POST', { pluginId, fieldPath: 'choice', draft: document }))
      .toMatchObject({ layer: 'common', items: [{ value: 'speed' }] });
    expect(await call(profile, 'PUT', edit)).toMatchObject({ created: true, document });
    expect((await call(profile + '/config-view', 'POST', { pluginId })).fields)
      .toContainEqual(expect.objectContaining({ key: 'mode', effectiveValue: 'speed' }));
    const saved = path.join(getCurrentSourceTestIsolation().layout.awHomeDir, 'config-profiles/fast.json');
    const stale = structuredClone(document);
    stale.plugins[pluginId].common.set.legacy = 'private-old';
    await fs.writeFile(saved, JSON.stringify(stale));
    expect(await call(profile + '/prune/preview', 'POST', {})).toMatchObject({
      dryRun: true, removedIssues: [{ kind: 'unknownField' }], confirmation: { required: true },
    });
    const pruned = await api(profile + '/prune', 'POST', { yes: true }, ndjson);
    expect(pruned.text).not.toContain('private-old');
    const events = pruned.text.trim().split('\n').map(line => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({ event: 'result', receipt: { exitCode: 0, result: { command: 'config.profile.prune',
      data: { configWrite: 'notStarted', isActiveTarget: false, document } } } });
    expect(events[0]).toMatchObject({ event: 'progress', operationId: events.at(-1).receipt.result.data.operationId });
    const preview = await call(profile + '/apply/preview', 'POST', {});
    expect(preview.previewCommandPackages).toMatchObject([{ selector: pluginId, hasPluginIntent: false, action: 'update' }]);
    const stream = await api(profile + '/apply', 'POST', { yes: true }, ndjson);
    const frames = stream.text.trim().split('\n').map(line => JSON.parse(line));
    expect(frames.at(-1)).toMatchObject({ event: 'result', receipt: { exitCode: 0, result: { command: 'config.profile.apply',
      data: { configWrite: 'succeeded', apply: { commandResults: [{ state: 'completed' }] } } } } });
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames.slice(0, -1)) expect(frame).toMatchObject({
      event: 'progress', protocol: 'aw.progress.v1', operationKind: 'profile', status: expect.any(String), operationId: frames.at(-1).receipt.result.data.operationId,
    });
    expect(await call(profile + '/apply', 'POST', { yes: true, noApply: true })).toMatchObject({ mode: 'save-only' });
    await call(profiles + '/base/copy', 'POST', { newId: 'current', name: 'Saved' });
    const from = { profileId: 'current' };
    expect(await call(profile + '/copy', 'POST', { newId: 'copy', name: '--plugin', description: '-text' }))
      .toMatchObject({ document: { id: 'copy', name: '--plugin', description: '-text', plugins: document.plugins } });
    expect(await call(profile + '/update/preview', 'POST', { from })).toMatchObject({
      dryRun: true, from: 'profile:current', isActiveTarget: true, diffs: [{ currentValue: 'speed', targetValue: 'base' }],
    });
    for (const [method, route, body, verb] of [
      ['POST', profile + '/update', { from, yes: true }, 'update'],
      ['PUT', profile, { document, yes: true }, 'edit'],
    ] as const) {
      const response = await api(route, method, body, ndjson);
      const events = response.text.trim().split('\n').map(line => JSON.parse(line));
      expect(events.at(-1)).toMatchObject({ event: 'result', receipt: { exitCode: 0,
        result: { command: 'config.profile.' + verb, data: { configWrite: 'succeeded', ...(verb === 'update' && { from: 'profile:current' }) } } } });
      expect(events[0]).toMatchObject({ event: 'progress', operationId: events.at(-1).receipt.result.data.operationId });
    }
    expect(await call(profiles + '/base/update', 'POST', { from: 'current', yes: true }))
      .toMatchObject({ from: 'current', isActiveTarget: false, document: { plugins: document.plugins } });
    expect(await call(profiles + '/copy?context=user', 'DELETE')).toMatchObject({ id: 'copy', deleted: true });
  } finally { await stop(); }
}, 30000);

it('rejects duplicate JSON members at the HTTP boundary even with equivalent escapes', async () => {
  const { api, stop } = await launch(['--no-open']);
  try {
    const raw = Buffer.from('{"id":"unsafe","\\u0069d":"fast","overwrite":true,"reuseExistingScope":true}');
    expect(await api(profiles, 'POST', raw)).toMatchObject({ status: 400, text: '{"code":"invalidRequest"}' });
  } finally { await stop(); }
});

it('rejects ambiguous profile writes, unsafe arguments, unavailable project roots and unconfirmed execution', async () => {
  const { api, stop } = await launch(['--no-open']);
  try {
    const invalid: [string, string, object?][] = [
      ['PUT', '/api/proxy', { agent: 'generic', mode: 'direct' }], ['PUT', '/api/proxy', { mode: 'direct' }],
      ['PUT', '/api/proxy', { mode: 'custom', proxy: { url: 'http://localhost\n' } }],
      ['POST', '/api/targets/exclusion/preview', { action: 'exclude', pluginId: 'team/demo', target: 'codex', yes: true }],
      ['POST', '/api/plugins/team/demo/config/preview', { set: { mode: 'fast' }, yes: true }],
      ['POST', '/api/plugins/team/demo/config/purge/preview', { yes: true }], ['POST', '/api/plugins/team/demo/config/purge', {}],
      ['GET', profiles + '/--yes'], ['DELETE', profiles + '/con.txt'], ['GET', profiles + '/a%2Fb'],
      ['POST', profiles, { id: 'fast', overwrite: true }], ['POST', profiles, { spec: {}, id: 'fast' }],
      ['POST', profiles, { id: 'fast', overwrite: true, reuseExistingScope: true, name: '--plugin\0' }],
      ['PUT', profile, { document: { id: 'other' } }], ['DELETE', profile + '?context=project'],
      ['POST', profile + '/config-view', { pluginId: '--help' }],
      ['POST', profile + '/suggestions', { pluginId: 'team/demo', fieldPath: '--help' }],
      ['POST', profile + '/copy', { newId: '../bad', name: 'Copy' }],
      ['POST', profile + '/update/preview', { from: { profileId: '--yes' } }],
      ['POST', profile + '/update', { from: { profileId: 'base', extra: 1 } }],
      ['POST', profile + '/prune', {}], ['POST', profile + '/prune/preview', { yes: true }],
      ['POST', profile + '/apply', {}], ['POST', profile + '/apply/preview', { yes: true }],
      ['POST', packageSync, { yes: 'true' }], ['POST', packageSync + '/preview', { yes: true }],
      ['POST', '/api/commands/--yes/demo/sync', { yes: true }], ['POST', '/api/commands/team/a%2Fb/sync/preview'],
      ['POST', packageSync, { yes: true, scriptTimeoutMs: 1 }], ['POST', profile + '/apply', { yes: true, scriptTimeoutMs: 1 }],
    ];
    for (const [method, route, body] of invalid) {
      expect(await api(route, method, body, ndjson), route).toMatchObject({ status: 400, text: '{"code":"invalidRequest"}' });
    }
    expect(await api(profile, 'DELETE', { context: 'project', projectRoot: path.resolve('missing') }))
      .toMatchObject({ status: 400, text: '{"code":"projectRootUnavailable"}' });
  } finally { await stop(); }
});

async function launchProgressChild() {
  const preload = path.resolve('progress.mjs');
  await fs.writeFile(preload, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    const argv = process.argv.slice(2);
    const streaming = argv.includes('--progress-jsonl');
    if (streaming) {
      const frame = { protocol: 'aw.progress.v1', event: 'progress', operationId: 'op', operationKind: 'profile', stage: 'deliver', target: 'codex', status: 'running', current: 1, total: 2 };
      process.stderr.write('noise\\nnull\\n{"protocol":"aw.progress.v1","event":"result"}\\n{"protocol":"other","event":"progress"}\\n');
      const bytes = Buffer.from(JSON.stringify({ ...frame, detailKey: '进行中', message: 'discard' }) + '\\r\\n');
      const split = bytes.indexOf('进') + 1;
      process.stderr.write(bytes.subarray(0, split));
      await sleep(15);
      process.stderr.write(bytes.subarray(split));
      setTimeout(() => process.exit(99), 15000).unref();
      while (!existsSync('release')) await sleep(15);
      for (const item of [{ status: 'verifying' }, { status: 'failed', reasonCode: 'secret value!' },
        { status: 'skipped', reasonCode: 'piProjectTrustDenied' }]) process.stderr.write(JSON.stringify({ ...frame, ...item }) + '\\n');
      process.stderr.write('broken {\\n' + JSON.stringify({ ...frame, status: 'done' }) + '\\n');
      writeFileSync('completed', '');
    }
    const result = { schemaVersion: 2, command: 'config.profile.apply', status: 'partial', data: { argv, cwd: process.cwd() }, diagnostics: [], nextActions: [] };
    await new Promise(resolve => process.stdout.write(argv.includes('broken') ? 'invalid' : JSON.stringify(result), resolve));
    process.exit(4);
  `);
  return launch(['--no-open'], { env: { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href } });
}

it.skipIf(process.platform === 'win32').each(['result', 'disconnect'])(
  'streams live profile progress while guarding only exact writes through %s', async mode => {
    const { url, api, done } = await launchProgressChild();
    const req = request(new URL(profile + '/apply', url), { method: 'POST', headers: {
      ...ndjson, Authorization: 'Bearer ' + url.hash.slice(7), 'Content-Type': 'application/json',
    }, signal: AbortSignal.timeout(10000) });
    const response = once(req, 'response');
    req.end(JSON.stringify({ yes: true, sync: true, applyOnly: true }));
    let stopping = false;
    try {
      const [res] = await response;
      expect(res.statusCode).toBe(200);
      expect(res.headers).toMatchObject({ 'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      const lines = createInterface({ input: res })[Symbol.asyncIterator]();
      const first = JSON.parse((await lines.next()).value);
      expect(first).toMatchObject({ event: 'progress', protocol: 'aw.progress.v1', status: 'running', detailKey: '进行中', current: 1, total: 2 });
      expect(first).not.toHaveProperty('message');
      expect(existsSync('completed')).toBe(false);
      if (mode === 'disconnect') {
        res.destroy();
        await once(res, 'close');
      }
      for (const [method, route] of [['POST', profiles], ['PUT', profile], ['DELETE', profile],
        ['POST', profile + '/prune'], ['POST', profile + '/apply'], ['POST', packageSync], ['POST', '/api/targets'], ['PUT', '/api/proxy'], ['POST', '/api/targets/exclusion']]) {
        expect(await api(route, method, {}, ndjson), route).toMatchObject({ status: 409, text: '{"code":"writeInProgress"}' });
      }
      if (mode === 'disconnect') {
        const shutdown = await api('/api/session/shutdown', 'POST');
        stopping = true;
        expect(JSON.parse(shutdown.text)).toEqual({ accepted: true, waitingForWrite: true });
        expect((await api(profiles)).status).toBe(503);
      } else {
        for (const [method, route] of [['POST', profile], ['GET', profile + '/apply'], ['PUT', profile + '/validate'],
          ['DELETE', packageSync], ['POST', packageSync + '/preview/extra'], ['PUT', '/api/targets']]) {
          expect((await api(route, method)).status, route).toBe(404);
        }
        const projectRoot = path.resolve('project');
        await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true });
        const pluginId = 'team/demo';
        const document = { schemaVersion: 2, id: 'fast', name: 'Fast', plugins: {} };
        const reads: [string, string, object?, string[]?][] = [
          ['GET', profiles], ['GET', profile], ['POST', profile + '/validate', { document, create: true }],
          ['POST', profile + '/config-view', { pluginId, draft: document, platform: 'codex' },
            ['plugin', 'config', 'get', pluginId, '--platform', 'codex', '--context', 'user', '--profile-draft-stdin']],
          ['POST', profile + '/suggestions', { pluginId, fieldPath: 'choice', deps: { mode: 'a' }, timeoutMs: 500 },
            ['plugin', 'config', 'suggestions', pluginId, 'choice', '--context', 'user', '--dep', 'mode=a', '--timeout-ms', '500', '--profile', 'fast']],
          ['POST', profile + '/prune/preview', { noApply: true },
            ['config', 'profile', 'prune', 'fast', '--dry-run', '--context', 'user', '--no-apply']],
          ['POST', profile + '/apply/preview', { sync: true, applyOnly: true },
            ['config', 'profile', 'apply', 'fast', '--dry-run', '--context', 'user', '--sync', '--apply-only']],
          ['POST', packageSync + '/preview', { context: 'project', projectRoot }, ['command', 'package', 'sync', pluginId, '--dry-run']],
        ];
        for (const [method, route, body, argv] of reads) {
          const read = await api(route, method, body, ndjson);
          expect(read.status, route).toBe(200);
          const { data } = JSON.parse(read.text).result;
          if (argv) expect(data.argv).toEqual([...argv, '--json']);
          if (route === packageSync + '/preview') expect(data.cwd).toBe(projectRoot);
        }
      }
      await fs.writeFile('release', '');
      if (stopping) expect((await done).exitCode).toBe(0);
      else {
        expect(JSON.parse((await lines.next()).value)).toMatchObject({ event: 'progress', status: 'verifying' });
        expect(JSON.parse((await lines.next()).value)).toMatchObject({ event: 'progress', status: 'skipped', reasonCode: 'piProjectTrustDenied' });
        expect(JSON.parse((await lines.next()).value)).toMatchObject({ event: 'progress', status: 'done' });
        expect(JSON.parse((await lines.next()).value)).toMatchObject({ event: 'result', receipt: { exitCode: 4, result: {
          status: 'partial', data: { argv: ['config', 'profile', 'apply', 'fast', '--context', 'user', '--sync', '--apply-only', '--yes', '--progress-jsonl', '--json'] },
        } } });
        expect((await lines.next()).done).toBe(true);
        const failure = await api(profiles + '/broken/apply', 'POST', { yes: true }, ndjson);
        expect(failure.text.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
          { status: 'running' }, { status: 'verifying' }, { status: 'skipped', reasonCode: 'piProjectTrustDenied' },
          { status: 'done' }, { event: 'error', code: 'invalidCliOutput', status: 502 },
        ]);
      }
      expect(existsSync('completed')).toBe(true);
    } finally {
      await fs.writeFile('release', '');
      if (!stopping) await api('/api/session/shutdown', 'POST');
      await done;
    }
  }, 20000);

it('opens the native picker for missing or non-directory hints but rejects malformed paths', async () => {
  const cwd = process.cwd();
  const file = path.join(cwd, 'file.txt');
  await fs.writeFile(file, '');
  const spawnPicker = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: vi.fn() });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  const session = await startUiServer({ cwd, port: 0, env: { ...process.env, DISPLAY: ':0' }, version: '1', spawnPicker });
  const api = client(new URL(session.url));
  const pick = (initialDirectory: unknown) => api('/api/fs/pick-directory', 'POST', { initialDirectory });
  try {
    for (const bad of [false, 'bad\0path']) expect((await pick(bad)).status).toBe(400);
    expect(spawnPicker).not.toHaveBeenCalled();
    for (const hint of [file, path.join(cwd, 'missing', 'source')]) {
      expect(await pick(hint)).toMatchObject({ status: 200, text: '{"status":"cancelled"}' });
      expect(JSON.stringify(spawnPicker.mock.lastCall)).toContain(JSON.stringify(cwd).slice(1, -1));
    }
    expect(spawnPicker).toHaveBeenCalledTimes(2);
  } finally {
    await api('/api/session/shutdown', 'POST');
    await session.closed;
  }
});

it('reaps a single native picker on disconnect and shutdown without blocking state writes', async () => {
  const spawnPicker = vi.fn(() => {
    const events = new EventEmitter();
    return Object.assign(events, { stdout: new PassThrough(), kill: vi.fn(() => events.emit('close', null)) });
  });
  const session = await startUiServer({ cwd: process.cwd(), port: 0, env: { ...process.env, DISPLAY: ':0' }, version: '1', spawnPicker });
  const url = new URL(session.url);
  const api = client(url);
  const route = '/api/fs/pick-directory';
  try {
    const req = request(new URL(route, url), { method: 'POST', headers: { Authorization: 'Bearer ' + url.hash.slice(7) } });
    req.on('error', () => {});
    req.end();
    await vi.waitFor(() => expect(spawnPicker).toHaveBeenCalledOnce());
    expect(await api(route, 'POST')).toMatchObject({ status: 409, text: '{"code":"pickerInProgress"}' });
    expect((await api('/api/ui-state', 'PATCH', { locale: 'en' })).status).toBe(200);
    req.destroy();
    await vi.waitFor(() => expect(spawnPicker.mock.results[0]!.value.kill).toHaveBeenCalledWith('SIGKILL'));
    const pending = api(route, 'POST');
    await vi.waitFor(() => expect(spawnPicker).toHaveBeenCalledTimes(2));
    await api('/api/session/shutdown', 'POST');
    expect(JSON.parse((await pending).text)).toEqual({ status: 'cancelled' });
    expect(spawnPicker.mock.results[1]!.value.kill).toHaveBeenCalledWith('SIGKILL');
  } finally {
    await api('/api/session/shutdown', 'POST').catch(() => {});
    await session.closed;
  }
});

it('edits redacted proxy settings through stdin without replaying masked credentials', async () => {
  const preload = path.resolve('argv.mjs');
  await fs.writeFile(preload, "import { appendFileSync } from 'node:fs'; appendFileSync('argv', JSON.stringify(process.argv));");
  const { api, stop } = await launch(['--no-open'], { env: { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href } });
  const secret = 'private-proxy-password';
  const url = 'http://user:' + secret + '@localhost:7890';
  const proxy = async (input?: object) => {
    const res = await api('/api/proxy', input ? 'PUT' : 'GET', input);
    expect(res.text.includes(secret)).toBe(false);
    expect(res.status).toBe(200);
    return JSON.parse(res.text).result.data;
  };
  try {
    expect(await proxy()).toMatchObject({ global: { mode: 'inherit' } });
    const settings = await proxy({ mode: 'custom', proxy: { url, noProxy: 'localhost' } });
    const masked = 'http://***@localhost:7890';
    expect(settings.global.proxy).toEqual({ url: masked, noProxy: 'localhost', hasCredentials: true });
    const file = path.join(getCurrentSourceTestIsolation().layout.awHomeDir, 'network-proxy.json');
    const before = await fs.readFile(file);
    expect((await api('/api/proxy', 'PUT', { mode: 'custom', proxy: { url: masked } })).status).toBe(400);
    expect(await fs.readFile(file)).toEqual(before);
    expect((await proxy({ agent: 'codex', mode: 'custom', proxy: { httpsProxy: url } })).agents.codex.proxy.httpsProxy).toBe(masked);
    expect((await proxy({ agent: 'codex', mode: 'direct' })).agents.codex.mode).toBe('direct');
    expect((await proxy({ agent: 'codex', mode: 'inherit-global' })).agents.codex.mode).toBe('inherit-global');
    expect((await proxy({ agent: 'codex', mode: 'unset' })).agents).toEqual({});
    expect((await proxy()).global).toEqual(settings.global);
    expect((await proxy({ mode: 'inherit' })).global.mode).toBe('inherit');
    const argv = await fs.readFile('argv', 'utf8');
    expect(argv.includes(secret)).toBe(false);
    expect(argv).toContain('--url-stdin');
  } finally { await stop(); }
}, 30000);

it('isolates host App discovery in spawned UI CLI children', async () => {
  const { layout } = getCurrentSourceTestIsolation();
  const xdgDataHome = path.resolve('xdg-data');
  const localAppData = path.resolve('local-app-data');
  const programFiles = path.resolve('program-files');
  const callsLog = path.resolve('native-calls.jsonl');
  const observer = path.resolve('observe-native-cli.mjs');
  const nativeCliModule = new URL('../../dist/src/utils/native-cli.js', import.meta.url).href;
  const discoveryModule = new URL('../../dist/src/platforms/discovery.js', import.meta.url).href;
  for (const [file, content] of [
    [path.join(layout.homeDir, 'Applications', 'Codex.app', 'Contents', 'Info.plist'), 'not a plist'],
    [path.join(layout.homeDir, 'Applications', 'OpenCode.app', 'Contents', 'Info.plist'), 'not a plist'],
    [path.join(xdgDataHome, 'applications', 'ai.opencode.desktop.desktop'), 'x'.repeat(65 * 1024)],
    [path.join(localAppData, 'Programs', 'OpenCode', 'OpenCode.exe'), ''],
  ] as const) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  await fs.writeFile(observer, `
    import { appendFileSync } from 'node:fs';
    const { discoverPlatform } = await import(${JSON.stringify(discoveryModule)});
    let win32ExternalQueries = 0;
    const win32Codex = await discoverPlatform('codex', {
      platform: 'win32',
      cwd: process.cwd(),
      env: { ...process.env, PATH: '', SystemRoot: process.cwd() },
      runner: async () => {
        win32ExternalQueries += 1;
        return { exitCode: 0, stdout: '[]', stderr: '' };
      },
    });
    if (win32ExternalQueries !== 0 || win32Codex.availability !== 'missing' || win32Codex.diagnostics.length !== 0) {
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ win32ExternalQueries, win32Codex }) + '\\n');
    }
    const { setNativeCliRunnerOverrideForTests } = await import(${JSON.stringify(nativeCliModule)});
    setNativeCliRunnerOverrideForTests(async (invocation) => {
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ command: invocation.command, args: invocation.args }) + '\\n');
      throw new Error('Unexpected host native CLI invocation: ' + invocation.command);
    });
  `);
  const { api, stop } = await launch(['--no-open'], {
    env: {
      PATH: process.cwd(),
      XDG_DATA_HOME: xdgDataHome,
      LOCALAPPDATA: localAppData,
      PROGRAMFILES: programFiles,
      ProgramFiles: programFiles,
      NODE_OPTIONS: '--import=' + pathToFileURL(observer).href,
    },
  });
  try {
    const response = await api('/api/targets');
    expect(response.status).toBe(200);
    const receipt = JSON.parse(response.text);
    expect(receipt.exitCode).toBe(0);
    const availability = receipt.result.data.availability as Array<{
      id: string; availability: string; installations: unknown[]; diagnostics: unknown[];
    }>;
    for (const id of ['codex', 'opencode']) {
      expect(availability.find(item => item.id === id), id).toMatchObject({
        availability: 'missing', installations: [], diagnostics: [],
      });
    }
    expect(availability.find(item => item.id === 'antigravity')?.installations).toEqual([]);
    expect(existsSync(callsLog)).toBe(false);
  } finally { await stop(); }
});

it('previews exclusions and atomic layer changes, streams every operation and purges residual configuration', async () => {
  const catalog = path.resolve('catalog');
  const pluginId = 'team/demo';
  await createCatalogSnapshotFixture(catalog, 'demo', [], 'demo', manifest => {
    manifest.platforms = ['codex'];
    manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' }, token: { type: 'string', sensitive: true } } };
  });
  const { api, stop } = await launch(['--no-open'], { env: { PATH: process.cwd() } });
  const secret = 'sensitive-layer-input';
  const config = '/api/plugins/team/demo/config';
  const file = path.join(getCurrentSourceTestIsolation().layout.awHomeDir, 'plugin-config', 'team', 'demo', 'config.json');
  async function stream(route: string, body: object, operationKind: string) {
    const response = await api(route, 'POST', { ...body, yes: true }, ndjson);
    expect(response.text.includes(secret)).toBe(false);
    expect(response.headers['content-type'], route).toContain('application/x-ndjson');
    const frames = response.text.trim().split('\n').map(line => JSON.parse(line));
    const terminal = frames.pop();
    expect(terminal, route).toMatchObject({ event: 'result', receipt: { result: { data: { operationId: expect.any(String) } } } });
    expect(frames[0]).toMatchObject({ stage: 'preflight', status: 'running' });
    expect(frames.at(-1)).toMatchObject({ stage: 'verify' });
    for (const frame of frames) expect(frame).toMatchObject({ protocol: 'aw.progress.v1', event: 'progress',
      operationKind, operationId: terminal.receipt.result.data.operationId });
    return terminal.receipt;
  }
  async function preview(route: string, body: object) {
    const response = await api(route + '/preview', 'POST', body, ndjson);
    expect(response.text.includes(secret)).toBe(false);
    expect(JSON.parse(response.text), route).toMatchObject({ exitCode: 0, result: { data: { dryRun: true, confirmation: { provided: false } } } });
  }
  try {
    expect((await stream('/api/sources/execute', { action: 'add', id: 'team', path: catalog, primary: true }, 'source')).exitCode).toBe(0);
    expect((await stream('/api/sources/execute', { action: 'sync', id: 'team' }, 'source')).exitCode).toBe(0);
    await preview('/api/targets', { targets: ['codex'], force: true, apply: true });
    expect((await stream('/api/targets', { targets: ['codex'], force: true }, 'target')).exitCode).toBe(0);
    for (const action of ['exclude', 'include']) {
      const input = { action, pluginId, target: 'codex' };
      await preview('/api/targets/exclusion', input);
      const write = await stream('/api/targets/exclusion', input, 'target');
      expect(write.result.data.policy.exclusions).toEqual(action === 'exclude' ? [{ plugin: pluginId, target: 'codex' }] : []);
    }
    const layers = { common: { set: { mode: 'base', token: secret } }, platforms: { codex: { set: { mode: 'override' } } } };
    await preview(config, { layers, apply: true });
    await preview(config, { set: { token: secret } });
    expect(existsSync(file)).toBe(false);
    expect((await api(config, 'POST', { platform: 'codex', layers })).status).toBe(400);
    expect((await api(config, 'POST', { set: {}, layers })).status).toBe(400);
    expect((await stream(config, { layers }, 'config')).exitCode).toBe(0);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ common: layers.common.set, platforms: { codex: layers.platforms.codex.set } });
    expect((await stream(config + '/apply', {}, 'config')).result.command).toBe('plugin.config.apply');
    expect((await stream(config + '/reset', {}, 'config')).exitCode).toBe(0);
    await preview(config + '/purge', {});
    expect(existsSync(file)).toBe(true);
    expect((await stream(config + '/purge', {}, 'config')).result.data.deleted).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect((await stream('/api/lifecycle/execute', { action: 'install', scope: 'user', plugins: [pluginId], only: 'requirements' }, 'lifecycle')).exitCode).toBe(0);
    expect((await stream(packageSync, {}, 'command-package')).result.command).toBe('command.package.sync');
  } finally { await stop(); }
}, process.platform === 'win32' ? 60_000 : 45_000);

const recover = '/api/targets/host-config/recover';
const reveal = '/api/targets/host-config/reveal-folder';

it('authenticates exact host config routes and rejects ambiguous slots, contexts and assertions', async () => {
  const projectRoot = path.resolve('startup');
  await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true });
  const { api, stop } = await launch(['--no-open', '--cwd', projectRoot]);
  const user = { scope: 'user', target: 'codex' };
  const project = { scope: 'project', target: 'codex', projectRoot };
  const invalid = { status: 400, text: '{"code":"invalidRequest"}' };
  try {
    for (const route of [recover, recover + '/preview', reveal]) {
      expect((await api(route, 'POST', project, { Authorization: '' })).status).toBe(401);
      expect((await api(route, 'POST', project, { Origin: 'null' })).status).toBe(403);
      expect((await api(route)).status).toBe(404);
      expect((await api(route + '/extra', 'POST', project)).status).toBe(404);
      for (const body of [
        { target: 'codex' }, { ...user, target: 'generic' }, { ...user, target: 'unknown' },
        { ...project, target: 'antigravity' }, { ...user, scope: 'local' }, { ...user, context: null },
        { ...project, projectRoot: undefined }, { ...project, context: 'user' }, { ...user, context: 'project' },
        { ...user, projectRoot }, { ...user, projectRoot, context: 'user' }, { ...project, path: projectRoot },
        ...['', '--yes', 'C:relative', '\\root-relative', '/bad\0path', false].map(expectedPath => ({ ...user, expectedPath })),
      ]) expect(await api(route, 'POST', body), JSON.stringify({ route, body })).toMatchObject(invalid);
      for (const scope of ['project', 'user']) {
        const body = { ...project, scope, context: 'project', projectRoot: path.join(projectRoot, '.git') };
        expect(await api(route, 'POST', body)).toMatchObject({ status: 400, text: '{"code":"projectRootUnavailable"}' });
      }
    }
    expect(await api(recover + '/preview', 'POST', { ...user, yes: true })).toMatchObject(invalid);
    for (const extra of [{ yes: false }, { apply: true }, { scriptTimeoutMs: 5000 }]) {
      expect(await api(reveal, 'POST', { ...user, ...extra })).toMatchObject(invalid);
    }
    for (const extra of [{ yes: 'true' }, { apply: 1 }, { scriptTimeoutMs: -1 }]) {
      expect(await api(recover, 'POST', { ...user, ...extra })).toMatchObject(invalid);
    }
  } finally { await stop(); }
});

it('binds all host config actions to the same relative Pi user root and blocks stale paths', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const projectRoot = path.resolve('project');
  const relative = 'pi agent';
  const expectedPath = path.join(projectRoot, relative, 'settings.json');
  const neutralPath = path.join(layout.awHomeDir, 'runtime', 'user', relative, 'settings.json');
  const secret = 'private-config-fragment';
  await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true });
  for (const file of [expectedPath, neutralPath]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, secret);
  }
  const spawnLauncher = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  const session = await startUiServer({ cwd: layout.fixtureCwd, port: 0, version: '1', spawnLauncher,
    env: withChildDiscoveryIsolation({ ...env, DISPLAY: ':0', PI_CODING_AGENT_DIR: relative }) });
  const api = client(new URL(session.url));
  const user = { target: 'pi', scope: 'user' };
  const body = { ...user, context: 'project', projectRoot, expectedPath };
  const stale = { ...body, expectedPath: neutralPath };
  try {
    expect(await api(reveal, 'POST', stale)).toMatchObject({ status: 409, text: '{"code":"hostConfigPathMismatch"}' });
    expect(spawnLauncher).not.toHaveBeenCalled();
    for (const request of [body, { ...user, expectedPath: neutralPath }]) {
      const response = await api(reveal, 'POST', request);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.text)).toEqual({ opened: true,
        path: process.platform === 'linux' ? path.dirname(request.expectedPath) : request.expectedPath });
      const preview = await api(recover + '/preview', 'POST', { ...request, apply: true }, ndjson);
      expect(preview.text).not.toContain(secret);
      expect(JSON.parse(preview.text)).toMatchObject({ exitCode: 0, result: { status: 'success',
        data: { dryRun: true, applyRequested: true, slotStatus: 'corrupted', slotPath: request.expectedPath } } });
    }
    expect(spawnLauncher).toHaveBeenCalledTimes(2);
    for (const route of [recover + '/preview', recover]) {
      const response = await api(route, 'POST', { ...stale, yes: route === recover });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.text)).toMatchObject({ exitCode: 3, result: { status: 'blocked',
        diagnostics: [{ code: 'hostConfigPathMismatch' }], data: { slotPath: expectedPath } } });
    }
    const result = await api(recover, 'POST', { ...body, yes: true });
    expect(result.text).not.toContain(secret);
    expect(JSON.parse(result.text)).toMatchObject({ exitCode: 0, result: { data: {
      scope: 'user', slotPath: expectedPath, quarantineStatus: 'succeeded',
    } } });
    expect(existsSync(expectedPath)).toBe(false);
    expect(await fs.readFile(neutralPath, 'utf8')).toBe(secret);
  } finally {
    await api('/api/session/shutdown', 'POST');
    await session.closed;
  }
}, 20000);

it('streams host config recovery and drains the guarded project write during shutdown', async () => {
  const projectRoot = path.resolve('selected');
  const expectedPath = path.join(projectRoot, '.codex', 'config.toml');
  await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true });
  await fs.mkdir(path.dirname(expectedPath));
  const secret = 'broken[private-content';
  await fs.writeFile(expectedPath, secret);
  const { url, api, done } = await launch(['--no-open']);
  const body = { target: 'codex', scope: 'project', projectRoot, expectedPath };
  try {
    const lines: string[] = [];
    await withAwHomeMutationLock({ action: async () => {
      const req = request(new URL(recover, url), { method: 'POST', headers: {
        ...ndjson, Authorization: 'Bearer ' + url.hash.slice(7), 'Content-Type': 'application/json',
      }, signal: AbortSignal.timeout(15000) });
      const response = once(req, 'response');
      req.end(JSON.stringify({ ...body, yes: true, scriptTimeoutMs: 5000 }));
      const [res] = await response;
      expect(res.headers['content-type']).toContain('application/x-ndjson');
      const frames = createInterface({ input: res });
      frames.on('line', line => lines.push(line));
      await vi.waitFor(() => expect(lines.length).toBeGreaterThan(0), { timeout: 6000 });
      expect(JSON.parse(lines[0])).toMatchObject({ event: 'progress', operationKind: 'target', stage: 'preflight' });
      expect(await api(recover, 'POST', body)).toMatchObject({ status: 409, text: '{"code":"writeInProgress"}' });
      expect(await api('/api/targets', 'POST', {})).toMatchObject({ status: 409, text: '{"code":"writeInProgress"}' });
      const preview = await api(recover + '/preview', 'POST', body);
      expect(JSON.parse(preview.text)).toMatchObject({ result: { data: { dryRun: true, slotPath: expectedPath } } });
      expect(JSON.parse((await api('/api/session/shutdown', 'POST')).text)).toEqual({ accepted: true, waitingForWrite: true });
      expect((await api('/api/bootstrap')).status).toBe(503);
    } });
    expect((await done).exitCode).toBe(0);
    await vi.waitFor(() => expect(JSON.parse(lines.at(-1)!).event).toBe('result'));
    expect(lines.join('')).not.toContain(secret);
    const frames = lines.map(line => JSON.parse(line));
    const terminal = frames.pop();
    expect(terminal).toMatchObject({ receipt: { exitCode: 0, result: { command: 'target.recover-config',
      status: 'success', data: { slotPath: expectedPath, quarantineStatus: 'succeeded' } } } });
    const { operationId, backupPath } = terminal.receipt.result.data;
    expect(frames).toContainEqual(expect.objectContaining({ event: 'progress', operationId,
      stage: 'config-write', detailKey: 'host-config-quarantine', status: 'done' }));
    expect(await fs.readFile(backupPath, 'utf8')).toBe(secret);
    expect(existsSync(expectedPath)).toBe(false);
  } finally {
    await api('/api/session/shutdown', 'POST').catch(() => {});
    await done;
  }
}, 20000);

const updatePath = '/api/cli-update';
const executeUpdate = updatePath + '/execute';
const restartUpdate = updatePath + '/restart';
const updatePreferences = updatePath + '/preferences';

it('validates CLI update inputs and persists preferences even after an offline check and blocked upgrade', async () => {
  const { api, stop } = await launch(['--no-open'], { env: { npm_config_registry: 'invalid' } });
  try {
    const invalid = { status: 400, text: '{"code":"invalidRequest"}' };
    expect(await api(updatePath + '?channel=dev')).toMatchObject(invalid);
    expect(await api(updatePath + '?channel=auto&channel=beta')).toMatchObject(invalid);
    expect(await api(updatePreferences, 'PUT', { autoUpdate: 'on' })).toMatchObject(invalid);
    expect(await api(executeUpdate, 'POST', { trigger: 'other' }, ndjson)).toMatchObject(invalid);
    expect(await api(executeUpdate, 'POST', { channel: '--help' }, ndjson)).toMatchObject(invalid);
    expect(await api(executeUpdate, 'POST', { yes: false }, ndjson)).toMatchObject(invalid);
    const { cli } = JSON.parse((await api('/api/bootstrap')).text);
    expect(cli.upgradeState).toEqual({ kind: 'none' });
    const check = await api(updatePath + '?channel=beta');
    expect(JSON.parse(check.text)).toMatchObject({ exitCode: 1, result: { command: 'self.update.check', status: 'failed',
      diagnostics: [{ code: 'cliUpdateRegistryInvalid' }], data: { requestedChannel: 'beta', runningServerVersion: cli.version,
        restartRequired: false, upgradeState: { kind: 'none' }, preferences: { autoUpdate: false } } } });
    const apply = await api(executeUpdate, 'POST', { trigger: 'manual' }, ndjson);
    expect(JSON.parse(apply.text.trim().split('\n').at(-1)!)).toMatchObject({ event: 'result', receipt: { exitCode: 3,
      result: { command: 'self.update.apply', status: 'blocked', diagnostics: [{ code: 'devWorkspaceNotUpgradable' }] } } });
    for (const autoUpdate of [true, false]) {
      expect(JSON.parse((await api(updatePreferences, 'PUT', { autoUpdate })).text)).toMatchObject({
        exitCode: 0, result: { command: 'self.update.config', status: 'success', data: { schemaVersion: 1, autoUpdate } },
      });
    }
  } finally { await stop(); }
});

it('promotes an externally changed CLI version and serves restart state without another CLI check', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const session = await startUiServer({ env: withChildDiscoveryIsolation({ ...env, npm_config_registry: 'invalid' }),
    cwd: layout.fixtureCwd, version: '0.0.0', port: 0 });
  const api = client(new URL(session.url));
  try {
    const first = await api(updatePath);
    expect(first.status).toBe(200);
    const { currentVersion, upgradeState, restartRequired } = JSON.parse(first.text).result.data;
    expect(restartRequired).toBe(true);
    expect(upgradeState).toEqual({ kind: 'restart-required', runningVersion: '0.0.0', installedVersion: currentVersion,
      restartCapability: { supported: false, reason: 'unsupportedInstall' } });
    expect(await api(restartUpdate, 'POST')).toMatchObject({ status: 409, text: '{"code":"cliRestartUnsupported"}' });
    expect(JSON.parse((await api('/api/bootstrap')).text).cli.upgradeState).toEqual(upgradeState);
    expect(await api(updatePreferences, 'PUT', { autoUpdate: false })).toMatchObject({ status: 409, text: '{"code":"cliRestartRequired"}' });
    expect(JSON.parse((await api(updatePath)).text)).toMatchObject({ exitCode: 0, result: { status: 'success',
      data: { runningServerVersion: '0.0.0', currentVersion, upgradeState, preferences: { autoUpdate: false } } } });
  } finally {
    await api('/api/session/shutdown', 'POST');
    expect(await session.closed).toBe(0);
  }
});

it('protects an externally upgraded CLI even when its preferences are unreadable', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const config = path.join(layout.awHomeDir, 'cli-update-config.json');
  const original = '{"schemaVersion":2,"autoUpdate":true}';
  await fs.mkdir(layout.awHomeDir, { recursive: true });
  await fs.writeFile(config, original);
  const session = await startUiServer({ env: withChildDiscoveryIsolation({ ...env, npm_config_registry: 'invalid' }),
    cwd: layout.fixtureCwd, version: '0.0.0', port: 0 });
  const api = client(new URL(session.url));
  try {
    const check = JSON.parse((await api(updatePath + '?channel=beta')).text);
    expect(check).toMatchObject({ exitCode: 1, result: { status: 'failed', diagnostics: [{ code: 'cliUpdateConfigInvalid' }],
      data: { currentVersion: expect.any(String), requestedChannel: 'beta', installMethod: { kind: 'dev-workspace' },
        restartRequired: true, upgradeState: { kind: 'restart-required', runningVersion: '0.0.0' } } } });
    const { currentVersion, upgradeState } = check.result.data;
    expect(upgradeState.installedVersion).toBe(currentVersion);
    expect(JSON.parse((await api('/api/bootstrap')).text).cli.upgradeState).toEqual(upgradeState);
    expect(await api('/api/ui-state', 'PATCH', { locale: 'en' })).toMatchObject({ status: 409, text: '{"code":"cliRestartRequired"}' });
    expect(existsSync(path.join(layout.awHomeDir, 'ui-state.json'))).toBe(false);
    expect(await fs.readFile(config, 'utf8')).toBe(original);
  } finally {
    await api('/api/session/shutdown', 'POST');
    await session.closed;
  }
});

// Exercise actual detached children, including a failed sibling of a still-running plugin read.
const upgradePreload = `
  import fs from 'node:fs';
  import { setTimeout as wait } from 'node:timers/promises';
  const args = process.argv.slice(2);
  setTimeout(() => process.exit(99), 20000).unref();
  if (args[0] === 'plugin' && args[1] === 'list') process.exit(1);
  if (args[0] === 'source' || args[0] === 'plugin') {
    process.on('SIGTERM', async () => {
      fs.writeFileSync('stopping-' + args[0], '');
      while (!fs.existsSync('release-reads')) await wait(10);
      process.exit(143);
    });
    fs.writeFileSync('reader-' + args[0], String(process.pid));
    await wait(18000);
  }
  if (args[0] === 'self' && args[2] === 'apply') {
    fs.writeFileSync('writer', JSON.stringify({ pid: process.pid, args }));
    const operationId = 'upgrade';
    console.error(JSON.stringify({ protocol: 'aw.progress.v1', event: 'progress', operationId,
      operationKind: 'cli-update', stage: 'install', status: 'running' }));
    while (!fs.existsSync('release-write')) await wait(10);
    const outcome = process.env.OUTCOME;
    if (outcome === 'crash') process.exit(1);
    const upgraded = outcome === 'success';
    const partial = outcome === 'partial';
    const external = outcome === 'external' || outcome === 'external-blocked' || outcome === 'external-failed';
    const status = partial ? 'partial' : outcome === 'external-blocked' ? 'blocked' : outcome === 'external-failed' ? 'failed' : 'success';
    const exit = partial ? 4 : outcome === 'external-blocked' ? 3 : outcome === 'external-failed' ? 1 : 0;
    const targetVersion = outcome === 'noop' ? '1.0.0' : '2.0.0';
    const installMethod = { kind: 'npm-global', packageRoot: process.cwd(), globalRoot: process.cwd(),
      upgradable: true, displayCommand: 'npm install -g @lesliechan721/aw@2.0.0' };
    const data = { schemaVersion: 1, operationId, previousVersion: '1.0.0', targetVersion, effectiveChannel: 'latest',
      installedVersion: upgraded || external ? targetVersion : partial ? null : '1.0.0', upgraded, dryRun: false, installMethod,
      restartRequired: upgraded, confirmation: { required: outcome !== 'noop', provided: true, effects: [] } };
    const diagnostics = partial ? [{ severity: 'error', code: 'cliUpdateUnverified', message: 'Check aw --version.' }]
      : outcome === 'external-blocked' ? [{ severity: 'error', code: 'autoUpdateDisabled', message: 'Auto updates disabled.' }]
      : outcome === 'external-failed' ? [{ severity: 'error', code: 'cliUpdateRegistryUnavailable', message: 'Offline.' }] : [];
    console.log(JSON.stringify({ schemaVersion: 2, command: 'self.update.apply', status,
      data, diagnostics, nextActions: partial ? [{ kind: 'manual', message: installMethod.displayCommand }] : [] }));
    process.exit(exit);
  }
`;

it.skipIf(process.platform === 'win32').each(['success', 'partial', 'crash', 'noop', 'external', 'external-blocked', 'external-failed'])(
  'isolates a CLI upgrade, streams progress and restores the %s state on refresh', async outcome => {
    const preload = path.resolve('upgrade.mjs');
    await fs.writeFile(preload, upgradePreload);
    const { env, layout } = getCurrentSourceTestIsolation();
    const session = await startUiServer({ cwd: layout.fixtureCwd, port: 0, version: '1.0.0', heartbeatIntervalMs: 30,
      env: { ...env, OUTCOME: outcome, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href, npm_config_registry: 'invalid' } });
    const api = client(new URL(session.url));
    const write = () => api(executeUpdate, 'POST', { channel: 'latest', trigger: 'auto' }, ndjson);
    try {
      expect(JSON.parse((await api(updatePreferences, 'PUT', { autoUpdate: true })).text).result?.data.autoUpdate).toBe(true);
      if (outcome === 'success') {
        // A slow upload has entered a read route but has no child yet. It cannot hold up maintenance.
        const url = new URL(session.url);
        const tab = await openEvents(url);
        const upload = request(new URL('/api/sources/slow/check', url), { method: 'POST', headers: {
          Authorization: 'Bearer ' + url.hash.slice(7), Expect: '100-continue', 'Content-Length': '2',
        }, signal: AbortSignal.timeout(6000) });
        const ready = once(upload, 'continue');
        const response = once(upload, 'response');
        void response.catch(() => {});
        upload.write('{');
        await ready;
        const plugins = api('/api/plugins');
        const source = api('/api/sources/team/check', 'POST');
        await vi.waitFor(() => expect(existsSync('reader-plugin') && existsSync('reader-source')).toBe(true), { timeout: 4000 });
        const applying = write();
        await vi.waitFor(() => expect(existsSync('stopping-plugin') && existsSync('stopping-source')).toBe(true), { timeout: 4000 });
        expect(existsSync('writer')).toBe(false);
        expect(await api('/api/bootstrap')).toMatchObject({ status: 409, text: '{"code":"cliUpgradeInProgress"}' });
        (await openEvents(url)).destroy();
        await fs.writeFile('release-reads', '');
        await Promise.all([plugins, source]);
        await vi.waitFor(() => expect(existsSync('writer')).toBe(true), { timeout: 4000 });
        const [aborted] = await response;
        aborted.resume();
        expect(aborted.statusCode).toBe(503);
        upload.destroy();
        expect(JSON.parse(await fs.readFile('writer', 'utf8')).args).toEqual([
          'self', 'update', 'apply', '--channel', 'latest', '--auto', '--yes', '--progress-jsonl', '--json',
        ]);
        for (const result of [await api(updatePath), await api('/api/unknown'), await write(), await api('/api/ui-state', 'PATCH', {}),
          await api(restartUpdate, 'POST')]) {
          expect(result).toMatchObject({ status: 409, text: '{"code":"cliUpgradeInProgress"}' });
        }
        await fs.writeFile('release-write', '');
        const stream = await applying;
        expect(tab.destroyed).toBe(false);
        expect((await once(tab, 'data'))[0]).toMatch(/^:.*\n\n/u);
        (await openEvents(url)).destroy();
        expect(stream.headers['content-type']).toContain('application/x-ndjson');
        expect(stream.text.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
          { event: 'progress', operationKind: 'cli-update', stage: 'install', operationId: 'upgrade' },
          { event: 'result', receipt: { exitCode: 0, result: { data: { upgraded: true, operationId: 'upgrade',
            upgradeState: { kind: 'restart-required', restartCapability: { supported: true } } } } } },
        ]);
      } else {
        await fs.writeFile('release-write', '');
        const stream = await write();
        const terminal = JSON.parse(stream.text.trim().split('\n').at(-1)!);
        if (outcome === 'crash') expect(terminal).toMatchObject({ event: 'error', status: 502 });
        else {
          const expectedExit = outcome === 'partial' ? 4 : outcome === 'external-blocked' ? 3 : outcome === 'external-failed' ? 1 : 0;
          expect(terminal).toMatchObject({ event: 'result', receipt: { exitCode: expectedExit } });
        }
      }
      const bootstrap = async () => JSON.parse((await api('/api/bootstrap')).text).cli.upgradeState;
      if (outcome === 'noop') {
        expect(await bootstrap()).toEqual({ kind: 'none' });
        expect((await api('/api/ui-state', 'PATCH', { locale: 'en' })).status).toBe(200);
        return;
      }
      const isExternal = outcome === 'external' || outcome === 'external-blocked' || outcome === 'external-failed';
      if (isExternal) {
        expect(await api('/api/ui-state', 'PATCH', { locale: 'en' })).toMatchObject({ status: 409, text: '{"code":"cliRestartRequired"}' });
        expect(existsSync(path.join(layout.awHomeDir, 'ui-state.json'))).toBe(false);
      }
      const expected = outcome === 'success' || isExternal
        ? { kind: 'restart-required', runningVersion: '1.0.0', installedVersion: '2.0.0', restartCapability: { supported: true } }
        : { kind: 'uncertain', runningVersion: '1.0.0', targetVersion: outcome === 'partial' ? '2.0.0' : expect.any(String) };
      expect(await bootstrap()).toEqual(expected);
      if (expected.kind === 'uncertain') {
        expect(await api(restartUpdate, 'POST')).toMatchObject({ status: 409, text: '{"code":"cliRestartRequired"}' });
      }
      expect(await bootstrap()).toEqual(expected);
      const check = JSON.parse((await api(updatePath)).text);
      expect(check).toMatchObject({ exitCode: 0, result: { data: { runningServerVersion: '1.0.0', restartRequired: true,
        upgradeState: expected, preferences: { autoUpdate: true } } } });
      if (outcome === 'partial') expect(check.result.data.installMethod.displayCommand).toContain('@2.0.0');
      for (const result of [await write(), await api(updatePreferences, 'PUT', { autoUpdate: false }),
        await api('/api/ui-state', 'PATCH', {}), await api('/api/targets', 'POST', {})]) {
        expect(result).toMatchObject({ status: 409, text: '{"code":"cliRestartRequired"}' });
      }
    } finally {
      await fs.writeFile('release-reads', '');
      await fs.writeFile('release-write', '');
      await api('/api/session/shutdown', 'POST');
      await session.closed;
    }
  });

async function restartFixture(source?: string) {
  const preload = path.resolve('upgrade.mjs');
  await fs.writeFile(preload, upgradePreload);
  await fs.writeFile('release-write', '');
  if (source) {
    const pkg = path.resolve('@lesliechan721', 'aw');
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({
      name: '@lesliechan721/aw', version: '2.0.0', bin: { aw: './entry.mjs' },
    }));
    await fs.writeFile(path.join(pkg, 'entry.mjs'), `
      import fs from 'node:fs';
      fs.writeFileSync('restarted-pid', String(process.pid));
      ${source}
    `);
  }
  const { env } = getCurrentSourceTestIsolation();
  return { ...env, OUTCOME: 'success', NODE_OPTIONS: '--import=' + pathToFileURL(preload).href };
}

async function upgrade(api: ReturnType<typeof client>) {
  const stream = await api(executeUpdate, 'POST', {}, ndjson);
  const terminal = JSON.parse(stream.text.trim().split('\n').at(-1)!);
  expect(terminal).toMatchObject({ event: 'result', receipt: { exitCode: 0, result: { data: { upgraded: true } } } });
  return terminal.receipt.result.data.upgradeState;
}

it('rejects a restart before upgrade and for a fixed port after upgrade', async () => {
  const env = await restartFixture();
  const options = { env, cwd: process.cwd(), version: '1.0.0' };
  const probe = await startUiServer({ ...options, port: 0 });
  const port = Number(new URL(probe.url).port);
  probe.stop();
  await probe.closed;
  const session = await startUiServer({ ...options, port });
  const api = client(new URL(session.url));
  try {
    expect((await api(restartUpdate, 'POST', {}, { Authorization: 'Bearer invalid' })).status).toBe(401);
    expect(await api(restartUpdate, 'POST')).toMatchObject({ status: 409, text: '{"code":"cliRestartRequired"}' });
    expect(await upgrade(api)).toMatchObject({ kind: 'restart-required', restartCapability: { supported: false, reason: 'fixedPort' } });
    expect(await api(restartUpdate, 'POST')).toMatchObject({ status: 409, text: '{"code":"cliRestartUnsupported"}' });
  } finally {
    session.stop();
    await session.closed;
  }
});

const stalled = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";

it.each([
  ['entryUnavailable', undefined],
  ['startFailed', 'process.exit(17);'],
  ['startTimeout', stalled],
  ['versionMismatch', `process.send({ protocol: 'aw.ui.handoff.v1', event: 'ready', port: 1234,
    url: 'http://127.0.0.1:1234/#token=private', version: '3.0.0' }); setInterval(() => {}, 1000);`],
])('keeps the old console online after restart failure %s and reaps the child', async (reasonCode, source) => {
  const env = await restartFixture(source);
  const session = await startUiServer({ cwd: process.cwd(), env, version: '1.0.0', port: 0, restartTimeoutMs: 1000 });
  const api = client(new URL(session.url));
  try {
    await upgrade(api);
    const malformed = await api(restartUpdate, 'POST', { entry: 'untrusted' });
    const response = await api(restartUpdate, 'POST', {});
    expect(response.status).toBe(502);
    expect(malformed.status).toBe(400);
    expect(JSON.parse(response.text)).toEqual({ code: 'cliRestartFailed', reasonCode });
    if (source) {
      const pid = Number(await fs.readFile('restarted-pid', 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    }
    const expected = { kind: 'restart-failed', runningVersion: '1.0.0', installedVersion: '2.0.0', reasonCode };
    expect(JSON.parse((await api('/api/bootstrap')).text).cli.upgradeState).toEqual(expected);
    const recovery = await api(updatePath);
    expect(recovery.text).not.toContain('#token=');
    expect(JSON.parse(recovery.text).result.data).toMatchObject({
      currentVersion: '2.0.0', restartRequired: true, upgradeState: expected,
      installMethod: { displayCommand: 'npm install -g @lesliechan721/aw@2.0.0' },
    });
    for (const result of [await api(restartUpdate, 'POST'), await api('/api/ui-state', 'PATCH', { locale: 'en' }),
      await api(executeUpdate, 'POST', {}, ndjson)]) {
      expect(result).toMatchObject({ status: 409, text: '{"code":"cliRestartRequired"}' });
    }
  } finally {
    session.stop();
    await session.closed;
  }
});

it('cancels a disconnected restart, reaps a late ready child and restores idle shutdown', async () => {
  const env = await restartFixture();
  const onRestartFailed = vi.fn();
  const onIdleShutdown = vi.fn();
  let exit!: (code: number) => void;
  const child = {
    url: 'http://127.0.0.1:54321/#token=abc', version: '2.0.0', activate: vi.fn(), forwardSignal: vi.fn(),
    kill: vi.fn(() => exit(1)), exited: new Promise<number>(resolve => { exit = resolve; }),
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const spawnRestart = vi.fn(async (_options: { signal: AbortSignal }) => {
    await gate;
    return child;
  });
  const session = await startUiServer({ cwd: process.cwd(), env, version: '1.0.0', port: 0,
    autoExitOnDisconnect: true, disconnectGraceMs: 250, onIdleShutdown, onRestartFailed, spawnRestart });
  const url = new URL(session.url);
  const api = client(url);
  try {
    await upgrade(api);
    const tab = await openEvents(url);
    const req = request(new URL(restartUpdate, url), { method: 'POST', headers: { Authorization: 'Bearer ' + url.hash.slice(7) } });
    req.on('error', () => {});
    req.end('{}');
    await vi.waitFor(() => expect(spawnRestart).toHaveBeenCalledOnce());
    req.destroy();
    tab.destroy();
    await vi.waitFor(() => expect(spawnRestart.mock.calls[0][0].signal.aborted).toBe(true));
    release();
    await vi.waitFor(() => expect(onRestartFailed).toHaveBeenCalledOnce());
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.activate).not.toHaveBeenCalled();
    expect(JSON.parse((await api('/api/bootstrap')).text).cli.upgradeState).toMatchObject({
      kind: 'restart-failed', reasonCode: 'startFailed',
    });
    expect(await session.closed).toBe(0);
    expect(onIdleShutdown).toHaveBeenCalledOnce();
  } finally {
    release();
    exit(1);
    session.stop();
    await session.closed;
  }
});

it.each(['POST', 'SIGINT', 'SIGTERM'] as const)('cancels a pending restart on %s and ignores idle shutdown', async mode => {
  const env = await restartFixture('setInterval(() => {}, 1000);');
  const onIdleShutdown = vi.fn();
  const session = await startUiServer({ cwd: process.cwd(), env, version: '1.0.0', port: 0,
    autoExitOnDisconnect: true, disconnectGraceMs: 30, onIdleShutdown });
  const url = new URL(session.url);
  const api = client(url);
  try {
    await upgrade(api);
    const tab = await openEvents(url);
    const pending = api(restartUpdate, 'POST');
    void pending.catch(() => {});
    await vi.waitFor(() => expect(existsSync('restarted-pid')).toBe(true), { timeout: 2000 });
    const pid = Number(await fs.readFile('restarted-pid', 'utf8'));
    tab.destroy();
    await wait(90);
    expect(onIdleShutdown).not.toHaveBeenCalled();
    for (const result of [await api(restartUpdate, 'POST'), await api('/api/bootstrap'), await api('/api/ui-state', 'PATCH', {})]) {
      expect(result).toMatchObject({ status: 409, text: '{"code":"cliRestartInProgress"}' });
    }
    (await openEvents(url)).destroy();
    if (mode === 'POST') expect((await api('/api/session/shutdown', 'POST')).status).toBe(200);
    else session.stop(mode);
    expect(await session.closed).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await pending).toMatchObject({ status: 503, text: '{"code":"sessionShuttingDown"}' });
  } finally {
    session.stop();
    await session.closed;
  }
});

it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'])(
  'hands off a real CLI restart, closes the old port and exits cleanly on %s', async signal => {
    const env = await restartFixture(`
      import { runUi } from '${new URL('../../dist/src/commands/ui.js', import.meta.url).href}';
      import { createCliExecutionContext } from '${new URL('../../dist/src/commands/runtime.js', import.meta.url).href}';
      const [ui, cwdFlag, cwd, headless, ...extra] = process.argv.slice(2);
      if (ui !== 'ui' || cwdFlag !== '--cwd' || headless !== '--no-open' || extra.length ||
          process.env.AW_UI_HANDOFF !== '1' || Object.values(process.env).some(v => v.includes('#token='))) process.exit(21);
      process.once('message', m => {
        if (m.protocol === 'aw.ui.handoff.v1' && m.event === 'activate') fs.writeFileSync('activated', '');
      });
      process.once('disconnect', () => fs.writeFileSync('disconnected', ''));
      process.exitCode = await runUi({ open: false, cwd }, createCliExecutionContext(), '2.0.0');
    `);
    const entry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
    const parent = spawn(process.execPath, [entry, 'ui', '--no-open'], {
      detached: true, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(parent, 'close');
    let stdout = '';
    let stderr = '';
    parent.stdout.on('data', chunk => { stdout += chunk; });
    parent.stderr.on('data', chunk => { stderr += chunk; });
    try {
      await vi.waitFor(() => expect(stdout.includes('#token=')).toBe(true), { timeout: 5000 });
      const old = new URL(stdout.split('\n')[0]);
      const api = client(old);
      const tab = await openEvents(old);
      const ended = once(tab, 'end');
      void ended.catch(() => {});
      await upgrade(api);
      const response = await api(restartUpdate, 'POST', {});
      expect(response.status).toBe(200);
      expect(response.headers.connection).toBe('close');
      const { url, version } = JSON.parse(response.text);
      const next = new URL(url);
      expect(next.port).not.toBe(old.port);
      expect(next.hash === old.hash).toBe(false);
      expect(version).toBe('2.0.0');
      await ended;
      await expect(api('/api/bootstrap')).rejects.toThrow();
      await vi.waitFor(() => expect(existsSync('activated') && existsSync('disconnected')).toBe(true));
      expect(JSON.parse((await client(next)('/api/bootstrap')).text).cli.version).toBe(version);
      const pid = Number(await fs.readFile('restarted-pid', 'utf8'));
      // SIGINT reaches the foreground group once. SIGTERM targets only the old parent.
      process.kill(signal === 'SIGINT' ? -parent.pid! : parent.pid!, signal);
      expect(await closed).toEqual([0, null]);
      expect(() => process.kill(pid, 0)).toThrow();
      expect((stdout + stderr).split('#token=').length).toBe(2);
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) process.kill(-parent.pid!, 'SIGKILL');
      await closed;
    }
  });

it('keeps the old parent silent after handoff and returns the activated child exit code', async () => {
  const env = await restartFixture();
  let exit!: (code: number) => void;
  const child = {
    url: 'http://127.0.0.1:54321/#token=abc', version: '2.0.0', activate: vi.fn(), kill: vi.fn(), forwardSignal: vi.fn(),
    exited: new Promise<number>(resolve => { exit = resolve; }),
  };
  const onIdleShutdown = vi.fn();
  const session = await startUiServer({ cwd: process.cwd(), env, version: '1.0.0', port: 0,
    autoExitOnDisconnect: true, disconnectGraceMs: 30, onIdleShutdown, spawnRestart: async () => child });
  const url = new URL(session.url);
  const api = client(url);
  try {
    await upgrade(api);
    const tab = await openEvents(url);
    const result = await api(restartUpdate, 'POST');
    expect(result.status).toBe(200);
    expect(JSON.parse(result.text)).toEqual({ url: child.url, version: child.version });
    expect(child.activate).toHaveBeenCalledTimes(1);
    session.stop();
    session.stop('SIGINT');
    expect(await Promise.race([session.closed, wait(90, 'waiting')])).toBe('waiting');
    expect(tab.complete).toBe(true);
    expect(onIdleShutdown).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.forwardSignal).not.toHaveBeenCalled();
    exit(17);
    expect(await session.closed).toBe(17);
  } finally {
    exit(0);
    session.stop();
    await session.closed;
  }
});

it.skipIf(process.platform === 'win32').each(['SIGINT', 'second SIGINT', 'POST'])(
  'waits for a CLI upgrade on shutdown and respects %s', async mode => {
    const preload = path.resolve('upgrade.mjs');
    await fs.writeFile(preload, upgradePreload);
    const entry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
    const child = spawn(process.execPath, [entry, 'ui', '--no-open'], {
      detached: true, env: { ...process.env, OUTCOME: 'success', NODE_OPTIONS: '--import=' + pathToFileURL(preload).href },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    try {
      await vi.waitFor(() => expect(stdout).toContain('#token='), { timeout: 4000 });
      const api = client(new URL(stdout.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+/u)![0]));
      const applying = api(executeUpdate, 'POST', {}, ndjson);
      void applying.catch(() => {});
      await vi.waitFor(() => expect(existsSync('writer')).toBe(true), { timeout: 3000 });
      if (mode === 'POST') expect(JSON.parse((await api('/api/session/shutdown', 'POST')).text)).toEqual({ accepted: true, waitingForWrite: true });
      else process.kill(-child.pid!, 'SIGINT');
      await vi.waitFor(async () => expect(await api('/api/bootstrap')).toMatchObject({ status: 503, text: '{"code":"sessionShuttingDown"}' }));
      const { pid } = JSON.parse(await fs.readFile('writer', 'utf8'));
      expect(() => process.kill(pid, 0)).not.toThrow();
      if (mode === 'second SIGINT') {
        process.kill(-child.pid!, 'SIGINT');
        expect(await closed).toEqual([130, null]);
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      } else {
        await fs.writeFile('release-write', '');
        expect(JSON.parse((await applying).text.trim().split('\n').at(-1)!)).toMatchObject({ event: 'result', receipt: { exitCode: 0 } });
        expect(await closed).toEqual([0, null]);
      }
    } finally {
      await fs.writeFile('release-write', '');
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  });

it('caches validated suggestion reads per session, bypasses on refresh and invalidates after writes', async () => {
  const pluginId = 'team/demo';
  const runJson = vi.fn().mockResolvedValue({
    exitCode: 0, result: { schemaVersion: 2, command: 'plugin.config.suggestions', status: 'success',
      diagnostics: [], nextActions: [], data: { pluginId, fieldPath: ['choice'], layer: 'common',
        provider: 'modes', providerPluginId: pluginId, kind: 'scalar', status: 'ok', items: [{ title: 'A', value: 'a' }] } },
  });
  const session = await startUiServer({ cwd: process.cwd(), port: 0, env: process.env, version: '1',
    runner: { runJson, runJsonStream: vi.fn() } });
  const api = client(new URL(session.url));
  try {
    const plugin = '/api/plugins/team/demo/config/suggestions';
    const profile = '/api/profiles/fast/suggestions';
    const body = { fieldPath: 'choice', deps: { mode: 'a', size: 1 } };
    const draft = { schemaVersion: 2, id: 'fast', name: 'Fast', plugins: {} };
    const read = async (route: string, request: object) => {
      const response = await api(route, 'POST', request);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.text).result.data.items).toEqual([{ title: 'A', value: 'a' }]);
    };
    await read(plugin, body);
    await read(plugin, { ...body, deps: { size: 1, mode: 'a' }, refresh: false });
    expect(runJson).toHaveBeenCalledTimes(1);
    await read(plugin, { ...body, refresh: true });
    expect(runJson).toHaveBeenCalledTimes(2);
    await read(profile, { ...body, pluginId, draft });
    await read(profile, { ...body, pluginId, draft });
    expect(runJson).toHaveBeenCalledTimes(3);
    await read(profile, { ...body, pluginId, draft: { ...draft, name: 'New' } });
    await read(profile, { ...body, pluginId, draft, refresh: true });
    expect(runJson).toHaveBeenCalledTimes(5);
    expect((await api(plugin, 'POST', { ...body, refresh: 'yes' })).status).toBe(400);
    expect((await api(profile, 'POST', { ...body, pluginId, refresh: null })).status).toBe(400);
    expect(runJson).toHaveBeenCalledTimes(5);
    runJson.mockResolvedValueOnce({ exitCode: 0, result: { schemaVersion: 2, command: 'self.update.config',
      status: 'success', data: { autoUpdate: true }, diagnostics: [], nextActions: [] } });
    expect((await api('/api/cli-update/preferences', 'PUT', { autoUpdate: true })).status).toBe(200);
    await read(plugin, body);
    await read(profile, { ...body, pluginId, draft });
    expect(runJson).toHaveBeenCalledTimes(8);
  } finally {
    await api('/api/session/shutdown', 'POST');
    await session.closed;
  }
});
