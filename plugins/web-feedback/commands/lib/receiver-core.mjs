import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { FeedbackError, MAX_BODY_BYTES, readJson, sha256 } from './schema.mjs';
import { batchCount, retryWinTransient, writeAtomic, writeBatch } from './store.mjs';

export const IDLE_MS = 60 * 60 * 1000;
export const HARD_LIMIT_MS = 4 * IDLE_MS;
export const FORCE_CLOSE_MS = 2000;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const CORS_METHODS = 'GET, POST, OPTIONS';
const CORS_HEADERS = 'Authorization, Content-Type';
const SESSION_OWNER = 'web-feedback';
const SESSION_ID = /^wf-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const STOP_REASONS = ['user-stop', 'idle-timeout', 'hard-cap'];
const SERVE_ROUTE = /^\/s\/([0-9a-f]{64})\/?$/;
const BOOTSTRAP_MARKER = '<script>window.__WF_BOOTSTRAP__ = ';

function escapeInlineJson(value) {
  return JSON.stringify(value).replaceAll('</', '<\\/').replaceAll('<!--', '<\\!--');
}

export async function validateServeFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new FeedbackError('invalidArguments', '请用 --serve 指定 HTML 文件路径。');
  }
  const target = resolve(filePath);
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new FeedbackError('inputNotFound', '找不到托管页面文件：' + filePath, { status: 404, exitCode: 1 });
    }
    throw error;
  }
  if (!info.isFile()) {
    throw new FeedbackError('invalidServeInput', '--serve 目标必须是普通 HTML 文件。', { status: 400, exitCode: 2 });
  }
  if (info.size > MAX_BODY_BYTES) {
    throw new FeedbackError('too_large', '托管页面文件超过 32 MiB 上限。', { status: 413, exitCode: 1 });
  }
  const html = await readFile(target, 'utf8');
  if (!html.includes(BOOTSTRAP_MARKER)) {
    throw new FeedbackError('invalidServeInput', '--serve 仅支持 web-feedback pack 生成的 HTML 文件，请先运行 pack。', {
      status: 400, exitCode: 2,
    });
  }
  return { path: await realpath(target), html };
}

export function injectAutoPair(html, autoPair) {
  const index = html.lastIndexOf(BOOTSTRAP_MARKER);
  if (index === -1) {
    throw new FeedbackError('invalidServeInput', '--serve 仅支持 web-feedback pack 生成的 HTML 文件，请先运行 pack。', {
      status: 400, exitCode: 2,
    });
  }
  const snippet = '<script data-wf-auto-pair="1">window.__WF_AUTO_PAIR__ = ' + escapeInlineJson(autoPair) + ';</script>\n';
  return html.slice(0, index) + snippet + html.slice(index);
}

async function canonicalPath(dir) {
  const resolved = resolve(dir);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return resolved;
    throw error;
  }
}

export async function readSession(outDir) {
  const path = join(outDir, 'session.json');
  const conflict = {
    state: 'stale', code: 'sessionConflict',
    detail: 'session.json 不是普通文件或无法确认归属。请检查并移开冲突文件，或换用新的输出目录。',
  };
  const outDirMismatch = {
    state: 'stale', code: 'sessionConflict',
    detail: 'session.json 所属输出目录与当前目录不匹配。请检查并移开冲突文件，或换用新的输出目录。',
  };
  const damaged = { state: 'stale', detail: 'session.json 已损坏。' };
  let session;
  try {
    const rawText = await retryWinTransient(async () => {
      const file = await lstat(path);
      if (!file.isFile() || file.size > 8192) return null;
      return readFile(path, 'utf8');
    });
    if (rawText === null) return conflict;
    session = JSON.parse(rawText);
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'stopped', reason: 'not-running' };
    if (error instanceof SyntaxError) return damaged;
    throw error;
  }
  const hasRecordedOutDir = typeof session?.outDir === 'string' && session.outDir !== '' && isAbsolute(session.outDir);
  const validIdentity = typeof session?.sessionId === 'string' && SESSION_ID.test(session.sessionId)
    && Number.isSafeInteger(session.pid) && session.pid > 0 && session.pid <= 0x7fffffff
    && Number.isInteger(session.port) && isReceiverEndpoint(session.endpoint)
    && session.endpoint === 'http://127.0.0.1:' + session.port
    && hasRecordedOutDir
    && Number.isFinite(Date.parse(session.createdAt)) && Number.isFinite(Date.parse(session.expiresAt));
  const validServedFile = session?.servedFile === undefined
    || (typeof session.servedFile === 'string' && session.servedFile !== '' && isAbsolute(session.servedFile));
  const validLaunchToken = session?.launchToken === undefined
    || (typeof session.launchToken === 'string' && /^[0-9a-f]{64}$/.test(session.launchToken));
  const validState = (session?.state === 'running'
    && typeof session.token === 'string' && /^[0-9a-f]{64}$/.test(session.token)
    && validLaunchToken && validServedFile)
    || (session?.state === 'stopped' && STOP_REASONS.includes(session.reason)
      && !Object.hasOwn(session, 'token') && !Object.hasOwn(session, 'launchToken') && validServedFile);
  // Unmarked records from older receivers need both a full receiver identity and a valid state.
  if (session?.owner === SESSION_OWNER || (session?.owner === undefined && validIdentity && validState)) {
    if (hasRecordedOutDir) {
      const [expectedOutDir, recordedOutDir] = await Promise.all([
        canonicalPath(outDir),
        canonicalPath(session.outDir),
      ]);
      if (recordedOutDir !== expectedOutDir) return outDirMismatch;
    }
    return validIdentity && validState ? session : damaged;
  }
  return conflict;
}

export function assertSessionWritable(session) {
  if (session.code === 'sessionConflict') {
    throw new FeedbackError(session.code, session.detail, { status: 409, exitCode: 1 });
  }
}

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function reject(response, status, code, message) {
  // Clients with large or unfinished request bodies can receive the error immediately.
  response.setHeader('Connection', 'close');
  send(response, status, { ok: false, code, message });
}

function oneHeader(request, name) {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : values ? null : undefined;
}

export function isReceiverEndpoint(endpoint) {
  if (typeof endpoint !== 'string') return false;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(endpoint);
  return !!match && Number(match[1]) <= 65535;
}

/** Start a real loopback listener. The daemon owns the output-directory lease. */
export async function openReceiver({
  outDir,
  idleMs = IDLE_MS,
  hardLimitMs = HARD_LIMIT_MS,
  forceCloseMs = FORCE_CLOSE_MS,
  serveFile = null,
}) {
  if (!Number.isFinite(forceCloseMs) || forceCloseMs < 0 || forceCloseMs > 0x7fffffff) {
    throw new FeedbackError('invalidArguments', 'forceCloseMs 必须是非负有限毫秒数。');
  }
  const validatedServe = serveFile ? await validateServeFile(serveFile) : null;
  const servedPath = validatedServe?.path ?? null;
  const launchToken = servedPath ? randomBytes(32).toString('hex') : null;
  const expectedLaunch = launchToken ? Buffer.from(sha256(launchToken), 'hex') : null;
  const submitToken = servedPath ? randomBytes(32).toString('hex') : null;
  const expectedSubmitBearer = submitToken ? Buffer.from(sha256('Bearer ' + submitToken), 'hex') : null;
  const sessionId = 'wf-' + randomUUID();
  const token = randomBytes(32).toString('hex');
  const expectedBearer = Buffer.from(sha256('Bearer ' + token), 'hex');
  const sessionPath = join(outDir, 'session.json');
  const sockets = new Set();
  const requests = new Set();
  let session;
  let hardDeadline;
  let expiresAt;
  let timer;
  let stopping = false;
  let save = Promise.resolve();
  let resolveClosed;
  let rejectClosed;
  const closed = new Promise((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });

  const server = createServer((request, response) => {
    const handled = route(request, response).catch((error) => {
      if (response.destroyed || response.headersSent) return;
      if (error instanceof FeedbackError) {
        reject(response, error.status, error.code, error.message);
      } else {
        reject(response, 500, 'server_error', '接收反馈时发生本地错误。');
      }
    });
    requests.add(handled);
    void handled.finally(() => requests.delete(handled));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  function snapshot() {
    return { ...session, expiresAt: new Date(expiresAt).toISOString() };
  }

  async function saveSession(value) {
    assertSessionWritable(await readSession(outDir));
    await writeAtomic(sessionPath, JSON.stringify(value) + '\n');
  }

  function armTimer() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stop(expiresAt === hardDeadline ? 'hard-cap' : 'idle-timeout');
    }, expiresAt - Date.now());
  }

  function renew(deadline) {
    if (stopping) return save;
    expiresAt = Math.min(hardDeadline, Math.max(expiresAt, deadline));
    armTimer();
    const value = snapshot();
    save = save.catch(() => {}).then(() => saveSession(value));
    return save;
  }

  function stop(reason = 'user-stop') {
    if (stopping) return closed;
    stopping = true;
    clearTimeout(timer);
    // Stop accepting connections immediately, then finish already accepted work.
    const forceClose = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, forceCloseMs);
    server.close(() => {
      clearTimeout(forceClose);
      void (async () => {
        await Promise.allSettled([...requests, save]);
        const { token: credential, launchToken: launchSecret, ...terminal } = snapshot();
        await saveSession({ ...terminal, state: 'stopped', reason });
        resolveClosed();
      })().catch(rejectClosed);
    });
    return closed;
  }

  async function route(request, response) {
    const host = oneHeader(request, 'host');
    if (!session || (host !== '127.0.0.1:' + session.port && host !== 'localhost:' + session.port)) {
      return reject(response, 403, 'invalidHost', '接收器只接受本机回环 Host。');
    }
    const origin = oneHeader(request, 'origin');
    const urlPath = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (servedPath && request.method === 'GET' && urlPath.startsWith('/s/')) {
      const fetchSite = oneHeader(request, 'sec-fetch-site');
      if (fetchSite !== undefined && fetchSite !== 'none' && fetchSite !== 'same-origin') {
        return reject(response, 403, 'invalidOrigin', '禁止跨站访问本地托管预览页。');
      }
      if (origin !== undefined && origin !== session.endpoint) {
        return reject(response, 403, 'invalidOrigin', '此页面来源无法访问本地托管预览页。');
      }
      const match = SERVE_ROUTE.exec(urlPath);
      if (!match || !timingSafeEqual(expectedLaunch, Buffer.from(sha256(match[1]), 'hex'))) {
        return reject(response, 404, 'notFound', '接收器没有此接口。');
      }
      if (stopping || Date.now() >= expiresAt) {
        return reject(response, 410, 'expired', '接收器已停止或过期，请重新启动。');
      }
      const latest = await validateServeFile(servedPath);
      const html = injectAutoPair(latest.html, {
        endpoint: session.endpoint,
        token: submitToken,
        expiresAt: snapshot().expiresAt,
        outLabel: basename(outDir),
      });
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "frame-ancestors 'none'",
      });
      response.end(html);
      return;
    }
    const allowSameOrigin = Boolean(servedPath) && origin === session.endpoint;
    if (origin !== undefined && origin !== 'null' && !EXTENSION_ORIGIN.test(origin ?? '') && !allowSameOrigin) {
      return reject(response, 403, 'invalidOrigin', '此页面来源无法访问本地接收器。');
    }
    response.setHeader('Vary', 'Origin');
    if (origin !== undefined) response.setHeader('Access-Control-Allow-Origin', origin);
    if (request.method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', CORS_METHODS);
      response.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
      if (request.headers['access-control-request-private-network'] === 'true') {
        response.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      response.writeHead(204).end();
      return;
    }
    const bearer = oneHeader(request, 'authorization') ?? '';
    const bearerHash = Buffer.from(sha256(bearer), 'hex');
    const isSessionBearer = timingSafeEqual(expectedBearer, bearerHash);
    const isSubmitBearer = expectedSubmitBearer !== null && timingSafeEqual(expectedSubmitBearer, bearerHash);
    if (!isSessionBearer && !isSubmitBearer) {
      return reject(response, 401, 'unauthorized', '配对码无效，请重新配对。');
    }
    if (stopping || Date.now() >= expiresAt) {
      return reject(response, 410, 'expired', '接收器已停止或过期，请重新配对。');
    }
    if (request.method === 'GET' && request.url === '/health') {
      assertSessionWritable(await readSession(outDir));
      return send(response, 200, {
        ok: true,
        sessionId,
        expiresAt: snapshot().expiresAt,
        batchCount: await batchCount(outDir),
        outLabel: basename(outDir),
      });
    }
    if (request.method === 'POST' && request.url === '/batches') {
      const type = oneHeader(request, 'content-type');
      if (type?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return reject(response, 415, 'invalidContentType', '请以 application/json 提交反馈。');
      }
      if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
        return reject(response, 413, 'too_large', '请求体超过 32 MiB。');
      }
      const payload = await readJson(request);
      const { jsonPath, markdownPath, ...receipt } = await writeBatch(outDir, payload);
      let sessionWarning;
      try {
        await renew(Date.now() + idleMs);
      } catch (error) {
        if (error instanceof FeedbackError && error.code === 'sessionConflict') {
          sessionWarning = error.code;
        } else {
          throw error;
        }
      }
      return send(response, receipt.deduplicated ? 200 : 201, {
        ok: true,
        ...receipt,
        ...(sessionWarning ? { sessionWarning } : {}),
      });
    }
    if (request.method === 'POST' && request.url === '/extend') {
      if (!isSessionBearer) {
        return reject(response, 401, 'unauthorized', '此凭证仅可用于提交反馈，不能延长接收器会话。');
      }
      const minutes = (await readJson(request))?.minutes;
      if (!Number.isFinite(minutes) || minutes <= 0) {
        return reject(response, 400, 'invalidArguments', 'minutes 必须是正数。');
      }
      await renew(expiresAt + minutes * 60_000);
      return send(response, 200, { ok: true, expiresAt: snapshot().expiresAt });
    }
    if (request.method === 'POST' && request.url === '/stop') {
      if (!isSessionBearer) {
        return reject(response, 401, 'unauthorized', '此凭证仅可用于提交反馈，不能停止接收器。');
      }
      response.setHeader('Connection', 'close');
      send(response, 200, { ok: true, stopping: true });
      stop();
      return;
    }
    return reject(response, 404, 'notFound', '接收器没有此接口。');
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();
  const createdAt = Date.now();
  hardDeadline = createdAt + hardLimitMs;
  expiresAt = Math.min(hardDeadline, createdAt + idleMs);
  session = {
    owner: SESSION_OWNER,
    state: 'running',
    sessionId,
    pid: process.pid,
    port,
    endpoint: 'http://127.0.0.1:' + port,
    outDir,
    createdAt: new Date(createdAt).toISOString(),
    token,
    ...(servedPath ? { servedFile: servedPath, launchToken } : {}),
  };
  try {
    await saveSession(snapshot());
  } catch (error) {
    server.close();
    for (const socket of sockets) socket.destroy();
    throw error;
  }
  armTimer();
  const previewUrl = servedPath ? session.endpoint + '/s/' + launchToken + '/' : undefined;
  return { session: snapshot(), ...(previewUrl ? { previewUrl } : {}), stop, closed };
}
