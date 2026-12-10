import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';
import { FeedbackError, MAX_BODY_BYTES, readJson, sha256 } from './schema.mjs';
import { batchCount, writeAtomic, writeBatch } from './store.mjs';

export const IDLE_MS = 60 * 60 * 1000;
export const HARD_LIMIT_MS = 4 * IDLE_MS;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const CORS_METHODS = 'GET, POST, OPTIONS';
const CORS_HEADERS = 'Authorization, Content-Type';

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
export async function openReceiver({ outDir, idleMs = IDLE_MS, hardLimitMs = HARD_LIMIT_MS }) {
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
    save = save.catch(() => {}).then(() => writeAtomic(sessionPath, JSON.stringify(value) + '\n'));
    return save;
  }

  function stop(reason = 'user-stop') {
    if (stopping) return closed;
    stopping = true;
    clearTimeout(timer);
    // Stop accepting connections immediately, then finish already accepted work.
    const forceClose = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, 2000);
    server.close(() => {
      clearTimeout(forceClose);
      void (async () => {
        await Promise.allSettled([...requests, save]);
        const { token: credential, ...terminal } = snapshot();
        await writeAtomic(sessionPath, JSON.stringify({ ...terminal, state: 'stopped', reason }) + '\n');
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
    if (origin !== undefined && origin !== 'null' && !EXTENSION_ORIGIN.test(origin ?? '')) {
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
    if (!timingSafeEqual(expectedBearer, Buffer.from(sha256(bearer), 'hex'))) {
      return reject(response, 401, 'unauthorized', '配对码无效，请重新配对。');
    }
    if (stopping || Date.now() >= expiresAt) {
      return reject(response, 410, 'expired', '接收器已停止或过期，请重新配对。');
    }
    if (request.method === 'GET' && request.url === '/health') {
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
      await renew(Date.now() + idleMs);
      return send(response, receipt.deduplicated ? 200 : 201, { ok: true, ...receipt });
    }
    if (request.method === 'POST' && request.url === '/extend') {
      const minutes = (await readJson(request))?.minutes;
      if (!Number.isFinite(minutes) || minutes <= 0) {
        return reject(response, 400, 'invalidArguments', 'minutes 必须是正数。');
      }
      await renew(expiresAt + minutes * 60_000);
      return send(response, 200, { ok: true, expiresAt: snapshot().expiresAt });
    }
    if (request.method === 'POST' && request.url === '/stop') {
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
    state: 'running',
    sessionId,
    pid: process.pid,
    port,
    endpoint: 'http://127.0.0.1:' + port,
    outDir,
    createdAt: new Date(createdAt).toISOString(),
    token,
  };
  try {
    await writeAtomic(sessionPath, JSON.stringify(snapshot()) + '\n');
  } catch (error) {
    server.close();
    for (const socket of sockets) socket.destroy();
    throw error;
  }
  armTimer();
  return { session: snapshot(), stop, closed };
}
