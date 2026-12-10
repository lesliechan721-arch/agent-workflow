import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FeedbackError } from './schema.mjs';
import { HARD_LIMIT_MS, IDLE_MS, isReceiverEndpoint, openReceiver } from './receiver-core.mjs';
import { batchCount, removeFile } from './store.mjs';

const daemonEntry = fileURLToPath(import.meta.url);
const START_LOCK = '.wf-receiver-owner';
const OWNER_FILE = /^(\d+)-[0-9a-f-]{36}$/;
const STOP_REASONS = ['user-stop', 'idle-timeout', 'hard-cap', 'not-running'];

async function readSession(out) {
  const path = join(out, 'session.json');
  let session;
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size > 8192) return { state: 'stale', detail: 'session.json 无效。' };
    session = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'stopped', reason: 'not-running' };
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (session?.state === 'stopped' && STOP_REASONS.includes(session.reason)) return session;
  if (session?.state === 'running' && isReceiverEndpoint(session.endpoint)
    && typeof session.token === 'string' && /^[0-9a-f]{64}$/.test(session.token)
    && typeof session.sessionId === 'string' && Number.isSafeInteger(session.pid) && session.pid > 0
    && Number.isFinite(Date.parse(session.createdAt))) return session;
  return { state: 'stale', detail: 'session.json 无效。' };
}

function callReceiver(session, method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: 'Bearer ' + session.token };
    const data = body === undefined ? undefined : JSON.stringify(body);
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const req = request(session.endpoint + path, { method, headers, agent: false }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        text += chunk;
        if (text.length > 8192) req.destroy(new Error('接收器回执过大。'));
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, data: JSON.parse(text) });
        } catch (error) {
          reject(error);
        }
      });
    });
    const timeout = setTimeout(() => req.destroy(new Error('本地接收器未及时响应。')), 600);
    req.on('error', reject);
    req.on('close', () => clearTimeout(timeout));
    req.end(data);
  });
}

async function probe(session) {
  if (session.state !== 'running') return null;
  try {
    const receipt = await callReceiver(session, 'GET', '/health');
    if (receipt.status === 200 && receipt.data.ok && receipt.data.sessionId === session.sessionId) {
      return receipt.data;
    }
  } catch {
    // The only authority for reachability is the authenticated loopback request.
  }
  return null;
}

function alreadyRunning(endpoint) {
  return new FeedbackError('receiverAlreadyRunning', '已有接收器。请使用 receiver status 或 receiver stop。', {
    exitCode: 1, details: endpoint ? { endpoint } : undefined,
  });
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

async function removeEmptyOwnerDirectory(lock) {
  try {
    await rmdir(lock);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

async function acquireOutput(out) {
  const lock = join(out, START_LOCK);
  const stage = await mkdtemp(join(out, '.wf-receiver-start-'));
  const name = process.pid + '-' + randomUUID();
  const deadline = Date.now() + 1600;
  try {
    await writeFile(join(stage, name), '', { flag: 'wx', mode: 0o600 });
    for (;;) {
      try {
        // A published owner directory is non-empty from the moment it becomes visible.
        await rename(stage, lock);
        return async () => {
          await removeFile(join(lock, name));
          await removeEmptyOwnerDirectory(lock);
        };
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
      }
      const stat = await lstat(lock).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!stat) continue;
      if (!stat.isDirectory()) throw new Error('接收器所有权路径已被占用。');
      const entries = await readdir(lock).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      if (entries.length > 1 || (entries.length === 1 && !OWNER_FILE.test(entries[0]))) {
        throw new Error('接收器所有权目录包含未知文件。');
      }
      if (entries.length === 0 || !processExists(Number(OWNER_FILE.exec(entries[0])[1]))) {
        // Remove only the observed generation. A new owner always publishes a non-empty directory.
        if (entries.length) await removeFile(join(lock, entries[0]));
        await removeEmptyOwnerDirectory(lock);
        continue;
      }
      const session = await readSession(out);
      if (await probe(session)) throw alreadyRunning(session.endpoint);
      if (Date.now() >= deadline) throw alreadyRunning(session.endpoint);
      await delay(25);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function startReceiver(output, idleMs = IDLE_MS) {
  const out = resolve(output);
  const existing = await readSession(out);
  if (await probe(existing)) throw alreadyRunning(existing.endpoint);
  await mkdir(out, { recursive: true });
  const outDir = await realpath(out);
  return new Promise((resolveStart, rejectStart) => {
    const child = fork(daemonEntry, [outDir, String(idleMs)], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
    });
    const timeout = setTimeout(() => {
      if (child.connected) child.disconnect();
      rejectStart(new FeedbackError('receiverStartTimeout', '接收器未在规定时间内启动。', { exitCode: 1 }));
    }, 5000);
    child.once('error', (error) => {
      clearTimeout(timeout);
      rejectStart(error);
    });
    child.once('exit', () => {
      clearTimeout(timeout);
      rejectStart(new FeedbackError('receiverStartFailed', '接收器在就绪前退出。', { exitCode: 1 }));
    });
    child.once('message', (message) => {
      clearTimeout(timeout);
      if (child.connected) child.disconnect();
      child.unref();
      if (message.ok) resolveStart(message.result);
      else rejectStart(new FeedbackError(message.code, message.message, { exitCode: 1, details: message.details }));
    });
  });
}

export async function receiverStatus(output) {
  const outDir = resolve(output);
  const session = await readSession(outDir);
  const count = await batchCount(outDir);
  if (session.state === 'running') {
    const health = await probe(session);
    if (!health) return { state: 'stale', detail: '无法确认本地接收器仍在运行。', batchCount: count };
    const { sessionId, pid, endpoint, createdAt } = session;
    return { state: 'running', sessionId, pid, endpoint, outDir, createdAt, expiresAt: health.expiresAt, batchCount: count };
  }
  if (session.state === 'stale') return { ...session, batchCount: count };
  return { state: 'stopped', reason: session.reason, batchCount: count };
}

export async function extendReceiver(out, minutes) {
  const session = await readSession(resolve(out));
  const response = session.state === 'running'
    ? await callReceiver(session, 'POST', '/extend', { minutes }).catch(() => null)
    : null;
  if (response?.status === 200 && response.data.ok) return { expiresAt: response.data.expiresAt };
  throw new FeedbackError('receiverUnavailable', '无法延长接收器会话，请先查看 receiver status。', { exitCode: 1 });
}

export async function stopReceiver(output) {
  const out = resolve(output);
  const session = await readSession(out);
  if (session.state === 'stopped') {
    return { state: 'stopped', reason: session.reason, batchCount: await batchCount(out) };
  }
  if (session.state === 'running') {
    try {
      await callReceiver(session, 'POST', '/stop');
    } catch {
      // The response can be lost during shutdown. Only the terminal record confirms it.
    }
    const deadline = Date.now() + 3000;
    do {
      const current = await readSession(out);
      if (current.state === 'stopped' && current.sessionId === session.sessionId) {
        return { state: 'stopped', reason: current.reason, batchCount: await batchCount(out) };
      }
      if (current.sessionId !== session.sessionId || !processExists(session.pid)) break;
      await delay(25);
    } while (Date.now() < deadline);
  }
  throw new FeedbackError('stopUnconfirmed', '无法确认接收器已停止。请使用 receiver status 检查会话。', {
    exitCode: 1, details: { state: 'stop-unconfirmed' },
  });
}

async function runDaemon(outDir, idleMs) {
  let ready = false;
  let disconnected = false;
  let receiver;
  let release;
  process.once('disconnect', () => {
    disconnected = true;
    if (!ready) receiver?.stop();
  });
  try {
    release = await acquireOutput(outDir);
    const previous = await readSession(outDir);
    if (await probe(previous)) throw alreadyRunning(previous.endpoint);
    if (disconnected) return;
    receiver = await openReceiver({ outDir, idleMs: Math.min(idleMs, HARD_LIMIT_MS) });
    const { sessionId, endpoint, token, expiresAt } = receiver.session;
    if (!process.connected) {
      receiver.stop();
      await receiver.closed;
      return;
    }
    process.once('SIGTERM', () => receiver.stop());
    process.once('SIGINT', () => receiver.stop());
    ready = true;
    process.send({
      ok: true,
      result: { sessionId, endpoint, pairCode: endpoint + '#' + token, outDir, expiresAt },
    }, (error) => { if (error) receiver.stop(); });
    await receiver.closed;
  } catch (error) {
    if (process.connected) {
      process.send({
        ok: false, code: error instanceof FeedbackError ? error.code : 'receiverStartFailed',
        message: error.message, details: error.details,
      });
    }
    process.exitCode = 1;
  } finally {
    await release?.();
    if (!ready && process.connected) process.disconnect();
  }
}

if (process.send && process.argv[1] === daemonEntry) {
  await runDaemon(process.argv[2], Number(process.argv[3]));
}
