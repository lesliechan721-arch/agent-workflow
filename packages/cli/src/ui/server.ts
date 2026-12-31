import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { finished } from 'node:stream/promises';

import { isPathInside, readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';

import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import { commandResult } from '../output/public-result.js';
import { detectCliInstall } from '../utils/cli-update-install.js';
import { selectTarget } from '../utils/cli-update-registry.js';
import { readUpdateConfig } from '../utils/cli-update-store.js';
import { resolveCliPackageRoot } from '../utils/paths.js';
import { resolveAbsoluteAwHome } from '../utils/state-paths.js';
import { spawnRestartedUi, type RestartedUi } from './cli-restart.js';
import { createAwCliRunner, type AwCliRunner, type CliInput } from './cli-runner.js';
import { cliRoute, cliUpdateArgs, hostConfigLocation, matchRoute } from './cli-routes.js';
import { pickDirectory, type SpawnPicker } from './os-folder-picker.js';
import { directory } from './fs-browse.js';
import { ApiError, check, only, readBody, type Fields } from './request.js';
import { revealHostConfigFolder, type SpawnLauncher } from './reveal-folder.js';
import { SuggestionsSessionCache } from './suggestions-cache.js';
import { openUiState } from './ui-state-store.js';
import type {
  BootstrapResponse, CliInstallMethod, CliReceipt, CliRestartFailureCode, CliRestartResponse, CliUpdateApplyData, CliUpdateCheckData,
  OperationProgressFrame, OperationStreamFrame, UiCliRestartCapability, UiCliUpgradeState,
} from './ui-contract.js';

type Installed = { runningVersion: string; installedVersion: string; installMethod: CliInstallMethod };

type CliUpgradeState =
  | { phase: 'idle'; lastCheck?: Pick<CliUpdateCheckData, 'requestedChannel' | 'latestVersion' | 'installMethod'> }
  | { phase: 'running' }
  | (Installed & { phase: 'completed'; restartCapability: UiCliRestartCapability })
  | { phase: 'restarting' }
  | { phase: 'handed-off'; child: RestartedUi }
  | (Installed & { phase: 'restart-failed'; reasonCode: CliRestartFailureCode })
  | { phase: 'uncertain'; runningVersion: string; targetVersion: string; installMethod?: CliInstallMethod };

function projectUiCliUpgradeState(state: CliUpgradeState): UiCliUpgradeState {
  switch (state.phase) {
    case 'idle':
    case 'running':
    case 'restarting':
    case 'handed-off':
      return { kind: 'none' };
    case 'completed':
      return { kind: 'restart-required', runningVersion: state.runningVersion, installedVersion: state.installedVersion,
        restartCapability: state.restartCapability };
    case 'restart-failed':
      return { kind: 'restart-failed', runningVersion: state.runningVersion, installedVersion: state.installedVersion,
        reasonCode: state.reasonCode };
    case 'uncertain':
      return { kind: 'uncertain', runningVersion: state.runningVersion, targetVersion: state.targetVersion };
  }
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function streamOperation<T extends object>(res: ServerResponse,
  run: (send: (frame: OperationProgressFrame) => void) => Promise<CliReceipt<T>>): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  res.flushHeaders();
  function send(frame: OperationStreamFrame<T>): void {
    if (!res.destroyed) res.write(JSON.stringify(frame) + '\n');
  }
  // Losing the response stops delivery only. The write guard outlives the connection.
  try {
    const receipt = await run(send);
    send({ event: 'result', receipt });
  } catch (error) {
    const { code, status } = error instanceof ApiError ? error : new ApiError('requestFailed', 500);
    send({ event: 'error', code, status });
  }
  if (!res.destroyed) res.end();
}

function authenticate(req: IncomingMessage, port: number, expected: Buffer): number {
  const hosts = ['127.0.0.1:' + port, 'localhost:' + port];
  const { host, origin, authorization } = req.headers;
  if (req.headersDistinct.host?.length !== 1 || !hosts.includes(host ?? '') || (origin !== undefined && !hosts.some(h => origin === 'http://' + h))) return 403;
  if (!authorization || req.headersDistinct.authorization?.length !== 1) return 401;
  const actual = Buffer.from(authorization);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? 200 : 401;
}

const mime = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.svg', 'image/svg+xml'], ['.png', 'image/png'],
  ['.ico', 'image/x-icon'], ['.woff2', 'font/woff2'],
]);

type WebAssets = Map<string, { type: string; bytes: Buffer }>;

// An upgrade can remove the running package or replace it in place. Keep the
// HTML and its entire bundle together for the lifetime of this listener.
async function snapshotWebAssets(packageRoot: string): Promise<WebAssets> {
  const root = path.join(await realpath(packageRoot), 'dist', 'web');
  const assets: WebAssets = new Map();
  const ancestors = new Set<string>();
  async function visit(directory: string, prefix: string): Promise<void> {
    ancestors.add(directory);
    for (const entry of await readDirectoryEntries(directory)) {
      if (!/^[\w.-]+$/u.test(entry.name)) continue;
      const name = prefix + entry.name;
      const file = await realpath(path.join(directory, entry.name)).catch(() => null);
      if (!file || !isPathInside(root, file, { allowEqual: false }) || ancestors.has(file)) continue;
      const stat = await lstat(file);
      if (stat.isDirectory()) {
        await visit(file, name + '/');
      } else {
        const type = mime.get(path.extname(name));
        if (type && stat.isFile()) assets.set(name, { type, bytes: await readFile(file) });
      }
    }
    ancestors.delete(directory);
  }
  const web = await realpath(root).catch(() => null);
  if (web && isPathInside(root, web)) await visit(web, '');
  if (!assets.has('index.html') && !await lstat(path.join(root, 'index.html')).catch(() => null)) {
    assets.set('index.html', { type: mime.get('.html')!,
      bytes: Buffer.from('<!doctype html><title>AW</title><p>The web console assets have not been built yet.</p>') });
  }
  return assets;
}

function serveStatic(res: ServerResponse, pathname: string, assets: WebAssets): void {
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  const asset = assets.get(name);
  if (!asset) return json(res, 404, { code: 'notFound' });
  res.writeHead(200, { 'Content-Type': asset.type });
  res.end(asset.bytes);
}

export async function startUiServer(options: {
  cwd: string; port: number; env: NodeJS.ProcessEnv; version: string; runner?: AwCliRunner; spawnPicker?: SpawnPicker;
  spawnLauncher?: SpawnLauncher;
  autoExitOnDisconnect?: boolean;
  disconnectGraceMs?: number;
  heartbeatIntervalMs?: number;
  onIdleShutdown?: () => void;
  restartTimeoutMs?: number;
  spawnRestart?: typeof spawnRestartedUi;
  onBeforeRestart?: () => void;
  onRestartFailed?: () => void;
}) {
  const packageRoot = resolveCliPackageRoot();
  const assets = await snapshotWebAssets(packageRoot);
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from('Bearer ' + token);
  let port: number;
  let state: Awaited<ReturnType<typeof openUiState>>;
  let writing = false;
  let cliUpgradeState: CliUpgradeState = { phase: 'idle' };
  let readers = new AbortController();
  const suggestionsCache = new SuggestionsSessionCache();
  const pendingReads = new Set<Promise<unknown>>();
  async function trackRead<T>(read: Promise<T>): Promise<T> {
    pendingReads.add(read);
    try { return await read; }
    finally { pendingReads.delete(read); }
  }
  const shutdown = new AbortController();
  const force = new AbortController();
  const runner = options.runner ?? createAwCliRunner(options.env, force.signal);
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.once('finish', () => {
      if (!server.listening) server.closeIdleConnections();
    });
    void handle(req, res).catch(error => {
      if (res.destroyed || res.headersSent) return;
      if (error instanceof ApiError) json(res, error.status, { code: error.code });
      else if (error instanceof URIError) json(res, 400, { code: 'invalidRequest' });
      else json(res, 500, { code: 'requestFailed' });
    });
  });

  // Presence is independent of CLI reads, which are cancelled during upgrades.
  const activeClients = new Set<ServerResponse>();
  let hasEverConnected = false;
  let idleShutdownTimer: NodeJS.Timeout | null = null;
  let heartbeat: NodeJS.Timeout | undefined;

  function canExitOnIdle(): boolean {
    return options.autoExitOnDisconnect === true && hasEverConnected && activeClients.size === 0 && !shutdown.signal.aborted
      && cliUpgradeState.phase !== 'restarting' && cliUpgradeState.phase !== 'handed-off';
  }

  function cancelIdleTimer(): void {
    if (idleShutdownTimer) clearTimeout(idleShutdownTimer);
    idleShutdownTimer = null;
  }

  function resetIdleTimer(): void {
    idleShutdownTimer?.refresh();
  }

  function scheduleIdleShutdown(): void {
    if (!canExitOnIdle()) return;
    idleShutdownTimer = setTimeout(() => {
      idleShutdownTimer = null;
      if (!canExitOnIdle()) return;
      options.onIdleShutdown?.();
      stop();
    }, options.disconnectGraceMs ?? 20_000).unref();
  }

  function openEvents(res: ServerResponse): void {
    if (shutdown.signal.aborted || cliUpgradeState.phase === 'handed-off') throw new ApiError('sessionShuttingDown', 503);
    if (res.destroyed) return;
    cancelIdleTimer();
    hasEverConnected = true;
    activeClients.add(res);
    function disconnect(): void {
      if (!activeClients.delete(res) || activeClients.size) return;
      clearInterval(heartbeat);
      heartbeat = undefined;
      scheduleIdleShutdown();
    }
    res.once('close', disconnect);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write(': connected\n\n');
    heartbeat ??= setInterval(() => {
      for (const client of activeClients) {
        if (!client.writableNeedDrain) client.write(': heartbeat\n\n');
      }
    }, options.heartbeatIntervalMs ?? 15_000).unref();
  }

  function closeEvents(): void {
    cancelIdleTimer();
    clearInterval(heartbeat);
    heartbeat = undefined;
    for (const client of activeClients) client.end();
    activeClients.clear();
  }

  let exitCode = 0;
  function closeHttp(): void {
    closeEvents();
    server.close();
    // An unfinished request body cannot hold the session open after the writer exits.
    const timer = setTimeout(() => server.closeAllConnections(), 2000);
    timer.unref();
    server.once('close', () => clearTimeout(timer));
  }

  function stop(signal?: 'SIGINT' | 'SIGTERM'): void {
    if (cliUpgradeState.phase === 'handed-off') {
      // The foreground process group delivers SIGINT directly to the new console.
      if (signal === 'SIGTERM') cliUpgradeState.child.forwardSignal(signal);
      return;
    }
    if (!shutdown.signal.aborted) {
      // Flipping aborted is synchronous, before any child signal or await.
      shutdown.abort();
      if (writing || cliUpgradeState.phase === 'restarting') closeEvents();
      else closeHttp();
    } else if (signal && !force.signal.aborted) {
      exitCode = signal === 'SIGINT' ? 130 : 143;
      force.abort();
      if (server.listening && cliUpgradeState.phase !== 'restarting') server.close();
      server.closeAllConnections();
    }
  }

  function guard(mutating = false): void {
    if (shutdown.signal.aborted || cliUpgradeState.phase === 'handed-off') throw new ApiError('sessionShuttingDown', 503);
    if (cliUpgradeState.phase === 'running') throw new ApiError('cliUpgradeInProgress', 409);
    if (cliUpgradeState.phase === 'restarting') throw new ApiError('cliRestartInProgress', 409);
    if (mutating && cliUpgradeState.phase !== 'idle') throw new ApiError('cliRestartRequired', 409);
    if (mutating && writing) throw new ApiError('writeInProgress', 409);
  }

  function completed(installedVersion: string, installMethod: CliInstallMethod): CliUpgradeState {
    const restartCapability: UiCliRestartCapability = options.port !== 0 ? { supported: false, reason: 'fixedPort' }
      : installMethod?.upgradable === true ? { supported: true } : { supported: false, reason: 'unsupportedInstall' };
    return { phase: 'completed', runningVersion: options.version, installedVersion, installMethod, restartCapability };
  }

  async function restart(res: ServerResponse): Promise<void> {
    guard();
    const previous = cliUpgradeState;
    if (writing) throw new ApiError('writeInProgress', 409);
    if (previous.phase !== 'completed') throw new ApiError('cliRestartRequired', 409);
    if (!previous.restartCapability.supported) throw new ApiError('cliRestartUnsupported', 409);
    cliUpgradeState = { phase: 'restarting' };
    cancelIdleTimer();
    const { runningVersion, installedVersion, installMethod } = previous;
    const disconnected = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) disconnected.abort();
    });
    if (res.destroyed) disconnected.abort();
    const signal = AbortSignal.any([shutdown.signal, disconnected.signal]);
    let result: Awaited<ReturnType<typeof spawnRestartedUi>>;
    try {
      options.onBeforeRestart?.();
      result = await (options.spawnRestart ?? spawnRestartedUi)({
        installMethod, expectedVersion: installedVersion, cwd: options.cwd, env: options.env,
        passNoOpen: options.autoExitOnDisconnect === false, signal, restartTimeoutMs: options.restartTimeoutMs,
      });
    } catch { result = { reasonCode: 'startFailed' }; }
    if (!('reasonCode' in result)) {
      const child = result;
      // Only a flushed receipt commits the handoff. A close before finish
      // leaves no browser to connect to the new console.
      if (!signal.aborted && !res.destroyed) {
        res.setHeader('Connection', 'close');
        json(res, 200, { url: child.url, version: child.version } satisfies CliRestartResponse);
        const flushed = await finished(res, { signal, cleanup: true }).then(() => true, () => false);
        if (flushed && !signal.aborted) {
          cliUpgradeState = { phase: 'handed-off', child };
          readers.abort();
          closeHttp();
          child.activate();
          return;
        }
      }
      child.kill();
      await child.exited;
      result = { reasonCode: 'startFailed' };
    }
    if (shutdown.signal.aborted) {
      closeHttp();
      throw new ApiError('sessionShuttingDown', 503);
    }
    const reasonCode = disconnected.signal.aborted ? 'startFailed' : result.reasonCode;
    cliUpgradeState = { phase: 'restart-failed', runningVersion, installedVersion, installMethod, reasonCode };
    scheduleIdleShutdown();
    options.onRestartFailed?.();
    if (!res.destroyed && !res.headersSent) json(res, 502, { code: 'cliRestartFailed', reasonCode });
  }

  async function checkCliUpdate(body: Fields, signal: AbortSignal) {
    const { argv, channel } = cliUpdateArgs('check', body);
    const runningServerVersion = options.version;
    const state = cliUpgradeState;
    if (state.phase === 'completed' || state.phase === 'uncertain' || state.phase === 'restart-failed') {
      // The replacement CLI may be incompatible or missing. Do not invoke it to recover the session.
      const currentVersion = state.phase === 'uncertain' ? state.runningVersion : state.installedVersion;
      const selection = selectTarget(currentVersion, channel, {});
      const config = await readUpdateConfig(options.env).catch(() => null);
      const target = state.phase === 'uncertain' && state.targetVersion || selection.effectiveChannel;
      const installMethod = state.installMethod ?? await detectCliInstall(packageRoot, target, options.env).catch(() => undefined);
      const data = {
        schemaVersion: 1, currentVersion, requestedChannel: channel, availableTags: {}, ...selection,
        installMethod, preferences: config ? { autoUpdate: config.autoUpdate } : undefined, checkedAt: null, fromCache: false,
        runningServerVersion, restartRequired: true, upgradeState: projectUiCliUpgradeState(state),
      } satisfies Partial<CliUpdateCheckData>;
      if (config && installMethod) return { exitCode: 0, result: commandResult('self.update.check', data) };
      const diagnostic = !config
        ? { code: 'cliUpdateConfigInvalid', message: 'Check cli-update-config.json and its permissions or use a compatible AW version.' }
        : { code: 'cliUpdateUnverified', message: 'Check aw --version and reinstall manually if needed.' };
      return { exitCode: 1, result: commandResult('self.update.check', data, {
        status: 'failed', diagnostics: [{ severity: 'error', ...diagnostic }],
      }) };
    }

    const receipt = await runner.runJson<CliUpdateCheckData>({ argv, cwd: options.cwd, signal, mutating: false });
    if (signal.aborted) throw new ApiError('commandAborted', 503);
    const data = receipt.result.data;
    if (cliUpgradeState.phase === 'idle' && data.currentVersion) {
      const { requestedChannel, latestVersion, installMethod } = data;
      cliUpgradeState = data.currentVersion === runningServerVersion
        ? { phase: 'idle', lastCheck: { requestedChannel, latestVersion, installMethod } }
        : completed(data.currentVersion, installMethod);
    }
    const upgradeState = projectUiCliUpgradeState(cliUpgradeState);
    return { ...receipt, result: { ...receipt.result, data: {
      ...data, runningServerVersion, restartRequired: upgradeState.kind !== 'none', upgradeState,
    } } };
  }

  async function executeCliUpdate({ argv, channel }: ReturnType<typeof cliUpdateArgs>, send: (frame: OperationProgressFrame) => void) {
    const runningVersion = options.version;
    const previous = cliUpgradeState;
    const lastCheck = previous.phase === 'idle' ? previous.lastCheck : undefined;
    cliUpgradeState = { phase: 'running' };
    readers.abort();
    await Promise.allSettled(pendingReads);
    readers = new AbortController();
    try {
      const receipt = await runner.runJsonStream<CliUpdateApplyData>({
        argv, cwd: options.cwd, mutating: true, bypassWindowsJobHelper: true,
      }, send);
      const { status, data } = receipt.result;
      if (status === 'partial' || status === 'success' && data.upgraded !== false && !data.installedVersion) {
        cliUpgradeState = { phase: 'uncertain', runningVersion, targetVersion: data.targetVersion ?? '', installMethod: data.installMethod };
      } else if (data.installedVersion && (status === 'success' && data.upgraded === true || data.installedVersion !== runningVersion)) {
        cliUpgradeState = completed(data.installedVersion, data.installMethod);
      } else {
        cliUpgradeState = previous;
      }
      return { ...receipt, result: { ...receipt.result, data: { ...data, upgradeState: projectUiCliUpgradeState(cliUpgradeState) } } };
    } catch (error) {
      const notStarted = error instanceof ApiError && (error.code === 'cliStartFailed' || error.code === 'sessionShuttingDown');
      const checked = lastCheck?.requestedChannel === channel ? lastCheck : undefined;
      cliUpgradeState = notStarted ? previous : { phase: 'uncertain', runningVersion,
        targetVersion: checked?.latestVersion ?? '', installMethod: checked?.installMethod };
      throw error;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(res, url.pathname, assets);
      return json(res, 404, { code: 'notFound' });
    }
    const status = authenticate(req, port, expected);
    if (status !== 200) return json(res, status, { code: status === 401 ? 'unauthorized' : 'forbidden' });
    if (req.method === 'GET' && url.pathname === '/api/session/events') return openEvents(res);
    if (cliUpgradeState.phase === 'handed-off') throw new ApiError('sessionShuttingDown', 503);
    if (req.method === 'POST' && url.pathname === '/api/session/shutdown') {
      res.setHeader('Connection', 'close');
      stop();
      json(res, 200, { accepted: true, waitingForWrite: writing });
      return;
    }
    const method = req.method!;
    guard();
    if (method === 'POST' && url.pathname === '/api/cli-update/restart') {
      only(await readBody(req), []);
      return restart(res);
    }
    const route = matchRoute(method, url.pathname);
    const { mutating } = route;
    guard(mutating);
    const disconnected = new AbortController();
    res.once('close', () => disconnected.abort());
    if (res.destroyed) disconnected.abort();
    const signal = AbortSignal.any([shutdown.signal, disconnected.signal, readers.signal]);
    if (!mutating) {
      const read = method === 'GET' ? dispatch(Object.fromEntries(url.searchParams)) : readPost();
      return trackRead(read);
    }
    let body = await readBody(req);
    if (route.action === 'profileDelete' && url.searchParams.size) {
      check(!Object.keys(body).length);
      body = Object.fromEntries(url.searchParams);
    }
    guard(mutating);
    if (signal.aborted) throw new ApiError('commandAborted', 503);
    writing = true;
    try { await dispatch(body); }
    finally {
      if (route.action !== 'state') suggestionsCache.invalidateAll();
      writing = false;
      if (shutdown.signal.aborted && server.listening) closeHttp();
    }

    async function readPost(): Promise<void> {
      // Abort a partial upload as well as a running child. Never wait for more client bytes to drain reads.
      const abort = () => {
        if (res.destroyed) return;
        res.setHeader('Connection', 'close');
        res.once('finish', () => req.destroy());
        json(res, 503, { code: 'commandAborted' });
      };
      signal.addEventListener('abort', abort, { once: true });
      let fields: Fields;
      try { fields = await readBody(req); }
      finally { signal.removeEventListener('abort', abort); }
      if (!signal.aborted) return dispatch(fields);
    }

    function suggest(key: string, refresh: boolean, input: CliInput) {
      if (signal.aborted) throw new ApiError('commandAborted', 503);
      return suggestionsCache.getOrRun({
        key, refresh, callerSignal: disconnected.signal, serverAbortSignals: [shutdown.signal, readers.signal],
        // The last client can disconnect before the child exits. Upgrades must still drain it.
        run: upstream => trackRead(runner.runJson({ ...input, signal: upstream })),
      });
    }

    async function dispatch(body: Fields): Promise<void> {
      if (route.action === 'bootstrap') {
        const snapshot = await state.snapshot();
        const cli = { version: options.version, capabilities: IMPLEMENTED_AW_CAPABILITIES,
          upgradeState: projectUiCliUpgradeState(cliUpgradeState) };
        return json(res, 200, { cwd: options.cwd, ...snapshot, cli } satisfies BootstrapResponse);
      }
      if (route.action === 'cliUpdateCheck') {
        check(url.searchParams.size <= 1);
        return json(res, 200, await checkCliUpdate(body, signal));
      }
      if (route.action === 'revealHostConfig') {
        const location = await hostConfigLocation(body, route.action);
        // Match recover-config's logical user base even if this folder has never been created.
        const cwd = location.projectRoot ?? path.join(resolveAbsoluteAwHome(options.env), 'runtime', 'user');
        const result = await revealHostConfigFolder({ ...location, cwd, env: options.env, signal, spawnLauncher: options.spawnLauncher });
        if (!res.destroyed) json(res, 200, result);
        return;
      }
      if (route.action === 'pickDirectory') {
        only(body, ['prompt', 'initialDirectory']);
        const { prompt, initialDirectory } = body;
        check(prompt === undefined || typeof prompt === 'string' && !prompt.includes('\0'));
        const initial = initialDirectory === undefined ? options.cwd : await directory(initialDirectory, options.cwd).catch(error => {
          if (error instanceof ApiError && (error.code === 'pathNotFound' || error.code === 'notADirectory')) return options.cwd;
          throw error;
        });
        const result = await pickDirectory({ prompt, signal, env: options.env, cwd: options.cwd,
          spawnPicker: options.spawnPicker, initialDirectory: initial });
        if (!res.destroyed) json(res, 200, result);
        return;
      }
      const streaming = req.headers.accept?.split(',').some(type => type.split(';')[0].trim().toLowerCase() === 'application/x-ndjson');
      if (route.action === 'cliUpdateExecute') {
        check(streaming);
        const request = cliUpdateArgs('apply', body);
        return streamOperation(res, send => executeCliUpdate(request, send));
      }
      const stream = streaming ? (input: CliInput) => streamOperation(res, send => runner.runJsonStream(input, send)) : undefined;
      const data = route.action === 'state'
        ? await state.update(method, url.pathname, body)
        : await cliRoute(runner, route, body, options.cwd, signal, stream, options.env, suggest);
      if (!res.destroyed && !res.headersSent) json(res, 200, data);
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback address.');
  port = address.port;
  try { state = await openUiState(options.cwd, options.env); }
  catch (error) { server.close(); throw error; }
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  const closed = new Promise<void>(resolve => server.once('close', resolve)).then(() =>
    cliUpgradeState.phase === 'handed-off' ? cliUpgradeState.child.exited : exitCode
  ).finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  });
  return { url: `http://127.0.0.1:${port}/#token=${token}`, port, closed, stop, resetIdleTimer };
}
