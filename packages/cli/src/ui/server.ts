import type { BootstrapResponse } from './ui-contract.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';

import { isPathInside } from '@lesliechan721/aw-plugin-core/fs-entries';

import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import { resolveCliPackageRoot } from '../utils/paths.js';
import { createAwCliRunner, type AwCliRunner } from './cli-runner.js';
import { cliRoute, mutatingRoute } from './cli-routes.js';
import { listDirectories } from './fs-browse.js';
import { ApiError, readBody } from './request.js';
import { openUiState } from './ui-state-store.js';

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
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

async function serveStatic(res: ServerResponse, pathname: string, realWebRoot: string | null): Promise<void> {
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  const type = mime.get(path.extname(name));
  if (type && /^[\w./-]+$/u.test(name)) {
    const file = realWebRoot && await realpath(path.join(realWebRoot, name)).catch(() => null);
    if (realWebRoot && file && isPathInside(realWebRoot, file)) {
      const bytes = await readFile(file);
      res.writeHead(200, { 'Content-Type': type });
      res.end(bytes);
      return;
    }
    if (!file && name === 'index.html') {
      res.writeHead(200, { 'Content-Type': type });
      res.end('<!doctype html><title>AW</title><p>The web console assets have not been built yet.</p>');
      return;
    }
  }
  json(res, 404, { code: 'notFound' });
}

export async function startUiServer(options: {
  cwd: string; port: number; env: NodeJS.ProcessEnv; version: string; runner?: AwCliRunner;
}) {
  const realWebRoot = await realpath(path.join(resolveCliPackageRoot(), 'dist', 'web')).catch(() => null);
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from('Bearer ' + token);
  let port: number;
  let state: Awaited<ReturnType<typeof openUiState>>;
  let writing = false;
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

  let exitCode = 0;
  function closeHttp(): void {
    server.close();
    // An unfinished request body cannot hold the session open after the writer exits.
    const timer = setTimeout(() => server.closeAllConnections(), 2000);
    timer.unref();
    server.once('close', () => clearTimeout(timer));
  }

  function stop(signal?: 'SIGINT' | 'SIGTERM'): void {
    if (!shutdown.signal.aborted) {
      // Flipping aborted is synchronous, before any child signal or await.
      shutdown.abort();
      if (!writing) closeHttp();
    } else if (signal && !force.signal.aborted) {
      exitCode = signal === 'SIGINT' ? 130 : 143;
      force.abort();
      if (server.listening) server.close();
      server.closeAllConnections();
    }
  }

  function guard(mutating: boolean): void {
    if (shutdown.signal.aborted) throw new ApiError('sessionShuttingDown', 503);
    if (mutating && writing) throw new ApiError('writeInProgress', 409);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(res, url.pathname, realWebRoot);
      return json(res, 404, { code: 'notFound' });
    }
    const status = authenticate(req, port, expected);
    if (status !== 200) return json(res, status, { code: status === 401 ? 'unauthorized' : 'forbidden' });
    if (req.method === 'POST' && url.pathname === '/api/session/shutdown') {
      res.setHeader('Connection', 'close');
      stop();
      json(res, 200, { accepted: true, waitingForWrite: writing });
      return;
    }
    const method = req.method!;
    const mutating = mutatingRoute(method, url.pathname);
    guard(mutating);
    if (method === 'GET' && url.pathname === '/api/bootstrap') {
      const cli = { version: options.version, capabilities: IMPLEMENTED_AW_CAPABILITIES };
      return json(res, 200, { cwd: options.cwd, ...await state.snapshot(), cli } satisfies BootstrapResponse);
    }
    if (req.method === 'GET' && url.pathname === '/api/fs/list') {
      return json(res, 200, await listDirectories(url.searchParams.get('path') ?? options.cwd, options.cwd));
    }
    const body = method === 'GET' ? {} : await readBody(req);
    guard(mutating);
    if (mutating) writing = true;
    const disconnected = new AbortController();
    res.once('close', () => disconnected.abort());
    const signal = AbortSignal.any([shutdown.signal, disconnected.signal]);
    try {
      const data = url.pathname === '/api/ui-state' || url.pathname.startsWith('/api/projects/')
        ? await state.update(method, url.pathname, body)
        : await cliRoute(runner, method, url, body, options.cwd, mutating, signal);
      if (!res.destroyed) json(res, 200, data);
    } finally {
      if (mutating) {
        writing = false;
        if (shutdown.signal.aborted && server.listening) closeHttp();
      }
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
  const closed = new Promise<number>(resolve => server.once('close', () => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    resolve(exitCode);
  }));
  return { url: `http://127.0.0.1:${port}/#token=${token}`, closed };
}
