import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { basename, join, resolve, toNamespacedPath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FeedbackError } from './schema.mjs';
import { HARD_LIMIT_MS, IDLE_MS, assertSessionWritable, openReceiver, readSession, validateServeFile } from './receiver-core.mjs';
import {
  batchCount,
  cursorHas,
  formatBatchCursor,
  mergeCursorIntervals,
  parseBatchCursor,
  readBatchEntries,
  removeFile,
  retryWinTransient,
  scanBatchFiles,
} from './store.mjs';

const daemonEntry = fileURLToPath(import.meta.url);
const START_LOCK = '.wf-receiver-owner';
const OWNER_FILE = /^([1-9]\d*)-[0-9a-f-]{36}$/;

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

async function readOutputOwner(lock) {
  try {
    if (!(await lstat(lock)).isDirectory()) throw new Error('接收器所有权路径已被占用。');
    const entries = await readdir(lock);
    if (entries.length === 0) return null;
    const match = OWNER_FILE.exec(entries[0]);
    if (entries.length !== 1 || !match) throw new Error('接收器所有权目录包含未知文件。');
    return { name: entries[0], pid: Number(match[1]) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function hasLiveOwner(out) {
  const owner = await readOutputOwner(join(out, START_LOCK));
  return !!owner && processExists(owner.pid);
}

async function removeEmptyOwnerDirectory(lock) {
  try {
    await retryWinTransient(() => rmdir(lock));
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

async function acquireOutput(out) {
  const lock = join(out, START_LOCK);
  const created = await mkdtemp(toNamespacedPath(join(out, '.wf-receiver-start-')));
  const stage = join(out, basename(created));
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
      const owner = await readOutputOwner(lock);
      if (!owner || !processExists(owner.pid)) {
        // Remove only the observed generation. A new owner always publishes a non-empty directory.
        if (owner) await removeFile(join(lock, owner.name));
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

const MAX_WAIT_MS = 1_800_000;

export function openUrlInBrowser(url, { platform = process.platform, spawner = spawn, graceMs = 1500 } = {}) {
  const [command, args] = platform === 'darwin'
    ? ['open', [url]]
    : platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  return new Promise((resolveOpen) => {
    let settled = false;
    let grace = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (grace !== null) clearTimeout(grace);
      resolveOpen(value);
    };
    let child;
    try {
      child = spawner(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch (error) {
      finish({ opened: false, openError: error?.message || '无法调用系统浏览器打开页面。' });
      return;
    }
    grace = setTimeout(() => {
      try { child.unref?.(); } catch { /* ignore */ }
      finish({
        opened: false,
        openError: `${command} 未在规定时间内返回退出状态，无法确认浏览器已打开，请直接打开 previewUrl。`,
      });
    }, graceMs);
    child.once('error', (error) => {
      finish({ opened: false, openError: error?.message || `调用 ${command} 失败。` });
    });
    child.once('exit', (code, signal) => {
      if (code === 0) finish({ opened: true });
      else finish({ opened: false, openError: `${command} 以状态 ${code ?? signal ?? 'unknown'} 退出。` });
    });
    try { child.unref?.(); } catch { /* ignore */ }
  });
}

export async function startReceiver(output, optionsOrIdleMs = IDLE_MS) {
  const {
    idleMs = IDLE_MS,
    serveFile = null,
    open = false,
    openBrowser = openUrlInBrowser,
  } = typeof optionsOrIdleMs === 'number' ? { idleMs: optionsOrIdleMs } : optionsOrIdleMs;
  if (open && !serveFile) {
    throw new FeedbackError('invalidArguments', '--open 必须与 --serve <html-file> 一起使用。');
  }
  const resolvedServe = serveFile ? (await validateServeFile(serveFile)).path : null;
  const out = resolve(output);
  const existing = await readSession(out);
  assertSessionWritable(existing);
  if (await probe(existing)) throw alreadyRunning(existing.endpoint);
  await mkdir(out, { recursive: true });
  const outDir = await realpath(out);
  const started = await new Promise((resolveStart, rejectStart) => {
    const child = fork(daemonEntry, [outDir, String(idleMs), ...(resolvedServe ? [resolvedServe] : [])], {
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
  if (open && started.previewUrl) {
    let openResult;
    try {
      openResult = await openBrowser(started.previewUrl);
    } catch (error) {
      openResult = { opened: false, openError: error?.message || '无法调用系统浏览器打开页面。' };
    }
    return {
      ...started,
      opened: Boolean(openResult?.opened),
      ...(openResult?.openError ? { openError: openResult.openError } : {}),
    };
  }
  return started.previewUrl ? { ...started, opened: false } : started;
}

export async function receiverStatus(output) {
  const outDir = resolve(output);
  const session = await readSession(outDir);
  const files = await scanBatchFiles(outDir);
  const count = files.length;
  const cursor = formatBatchCursor(files.map((entry) => entry.sequence));
  if (session.state === 'running') {
    const health = await probe(session);
    if (!health) return { state: 'stale', detail: '无法确认本地接收器仍在运行。', batchCount: count, cursor };
    const { sessionId, pid, endpoint, createdAt, servedFile } = session;
    return {
      state: 'running',
      sessionId,
      pid,
      endpoint,
      outDir,
      createdAt,
      expiresAt: health.expiresAt,
      batchCount: count,
      cursor,
      ...(servedFile ? { servedFile } : {}),
    };
  }
  if (session.state === 'stale') return { ...session, batchCount: count, cursor };
  if (await hasLiveOwner(outDir)) {
    return { state: 'stale', detail: 'session.json 缺失或已标为停止，但接收器仍有活跃持有者。', batchCount: count, cursor };
  }
  return { state: 'stopped', reason: session.reason, batchCount: count, cursor };
}

async function isTransientShutdown(outDir) {
  const raw = await readSession(outDir);
  if (raw.code === 'sessionConflict') return false;
  if (raw.state === 'running' && processExists(raw.pid)) return true;
  if (raw.state === 'stopped' && raw.sessionId && await hasLiveOwner(outDir)) return true;
  return false;
}

export async function waitForBatch(output, {
  cursor,
  timeoutMs = 600_000,
  staleGraceMs = 2500,
  receiverStatusFn = receiverStatus,
} = {}) {
  const seenIntervals = cursor === undefined ? null : parseBatchCursor(cursor);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_MS) {
    throw new FeedbackError('invalidArguments', `--timeout-ms 必须在 0 到 ${MAX_WAIT_MS} 之间。`);
  }
  const outDir = resolve(output);
  const initialSession = await readSession(outDir);
  assertSessionWritable(initialSession);
  const initialFiles = await scanBatchFiles(outDir);
  const baselineIntervals = seenIntervals ?? mergeCursorIntervals([], initialFiles.map((entry) => entry.sequence));
  const baselineCursor = formatBatchCursor(baselineIntervals);

  async function inspect(checkStatus) {
    const files = await scanBatchFiles(outDir);
    const unseen = files.filter(({ sequence }) => !cursorHas(baselineIntervals, sequence));
    if (unseen.length > 0) {
      const { batches, corruptedBatches, observedSequences } = await readBatchEntries(outDir, unseen);
      if (observedSequences.length > 0) {
        const nextCursor = formatBatchCursor(mergeCursorIntervals(baselineIntervals, observedSequences));
        if (corruptedBatches.length > 0) {
          const brokenList = corruptedBatches.map((item) => item.batchId).join(', ');
          const preservedHint = batches.length > 0
            ? '；已读取的其余批次已保留在 batches 中'
            : '';
          throw new FeedbackError(
            'batchCorrupted',
            `检测到损坏的批次文件：${brokenList}。请核对对应路径${preservedHint}。`,
            {
              exitCode: 1,
              details: {
                status: batches.length > 0 ? 'partial' : 'corrupted',
                batchCount: files.length,
                cursor: nextCursor,
                batches,
                corruptedBatches,
              },
            },
          );
        }
        return {
          done: true,
          result: {
            status: 'batch',
            batchCount: files.length,
            cursor: nextCursor,
            batches,
          },
        };
      }
    }
    if (checkStatus) {
      const st = await receiverStatusFn(outDir);
      if (st.code === 'sessionConflict') {
        throw new FeedbackError('sessionConflict', st.detail || 'session.json 存在归属冲突。', {
          status: 409, exitCode: 1,
        });
      }
      if (st.state === 'stopped') {
        return {
          done: true,
          result: {
            status: 'stopped',
            reason: st.reason,
            batchCount: st.batchCount,
            cursor: baselineCursor,
          },
        };
      }
      if (st.state === 'stale') {
        let resolved = st;
        if (staleGraceMs > 0) {
          const graceDeadline = Date.now() + staleGraceMs;
          while (resolved.state === 'stale') {
            if (!(await isTransientShutdown(outDir))) {
              const lateFiles = await scanBatchFiles(outDir);
              if (lateFiles.some(({ sequence }) => !cursorHas(baselineIntervals, sequence))) {
                return inspect(checkStatus);
              }
              resolved = await receiverStatusFn(outDir);
              break;
            }
            if (Date.now() >= graceDeadline) break;
            await delay(25);
            const lateFiles = await scanBatchFiles(outDir);
            if (lateFiles.some(({ sequence }) => !cursorHas(baselineIntervals, sequence))) {
              return inspect(checkStatus);
            }
            resolved = await receiverStatusFn(outDir);
          }
        }
        if (resolved.code === 'sessionConflict') {
          throw new FeedbackError('sessionConflict', resolved.detail || 'session.json 存在归属冲突。', {
            status: 409, exitCode: 1,
          });
        }
        if (resolved.state === 'stopped') {
          return {
            done: true,
            result: {
              status: 'stopped',
              reason: resolved.reason,
              batchCount: resolved.batchCount,
              cursor: baselineCursor,
            },
          };
        }
        if (resolved.state === 'running') {
          return { done: false, batchCount: resolved.batchCount, cursor: baselineCursor };
        }
        throw new FeedbackError('receiverStale', resolved.detail || '本地接收器状态异常。', {
          exitCode: 1,
          details: { status: 'stale', batchCount: resolved.batchCount, cursor: baselineCursor },
        });
      }
    }
    return { done: false, batchCount: files.length, cursor: baselineCursor };
  }

  const first = await inspect(true);
  if (first.done) return first.result;
  if (timeoutMs === 0) {
    return { status: 'timeout', state: 'running', batchCount: first.batchCount, cursor: first.cursor };
  }

  return new Promise((resolveWait, rejectWait) => {
    let settled = false;
    let checking = false;
    let pendingStatus = false;
    let pendingRecheck = false;
    let tickCount = 0;
    let rootWatcher = null;
    let batchesWatcher = null;

    const cleanup = () => {
      clearInterval(pollTimer);
      clearTimeout(deadlineTimer);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      try { rootWatcher?.close(); } catch { /* ignore */ }
      try { batchesWatcher?.close(); } catch { /* ignore */ }
      rootWatcher = null;
      batchesWatcher = null;
    };

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveWait(value);
    };

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectWait(error);
    };

    const onSignal = (signal) => {
      const code = signal === 'SIGINT' ? 130 : 143;
      finishReject(new FeedbackError('interrupted', `等待被信号 ${signal} 中断。`, { exitCode: code }));
    };

    const attachBatchesWatcher = () => {
      if (settled || batchesWatcher) return;
      try {
        batchesWatcher = watch(join(outDir, 'batches'), () => {
          void trigger(false);
        });
        batchesWatcher.on('error', () => {
          try { batchesWatcher?.close(); } catch { /* ignore */ }
          batchesWatcher = null;
        });
      } catch {
        // batches/ directory may not exist yet; retry lazily on changes/polls.
      }
    };

    const trigger = async (checkStatus) => {
      if (settled) return;
      if (checking) {
        pendingRecheck = true;
        if (checkStatus) pendingStatus = true;
        return;
      }
      checking = true;
      try {
        attachBatchesWatcher();
        const res = await inspect(checkStatus);
        if (res.done) {
          finishResolve(res.result);
          return;
        }
      } catch (error) {
        finishReject(error);
        return;
      } finally {
        checking = false;
      }
      if (pendingRecheck && !settled) {
        const nextStatus = pendingStatus;
        pendingRecheck = false;
        pendingStatus = false;
        void trigger(nextStatus);
      }
    };

    try {
      rootWatcher = watch(outDir, (_, filename) => {
        const isSession = filename === null || filename === 'session.json';
        attachBatchesWatcher();
        void trigger(isSession);
      });
      rootWatcher.on('error', () => {
        try { rootWatcher?.close(); } catch { /* ignore */ }
        rootWatcher = null;
      });
    } catch {
      // Fallback polling still handles delivery cleanly.
    }
    attachBatchesWatcher();

    const pollTimer = setInterval(() => {
      tickCount += 1;
      void trigger(tickCount % 4 === 0);
    }, 250);

    const deadlineTimer = setTimeout(() => {
      void (async () => {
        try {
          const final = await inspect(true);
          if (final.done) finishResolve(final.result);
          else finishResolve({ status: 'timeout', state: 'running', batchCount: final.batchCount, cursor: final.cursor });
        } catch (error) {
          finishReject(error);
        }
      })();
    }, timeoutMs);

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });
}

export async function extendReceiver(out, minutes) {
  const session = await readSession(resolve(out));
  assertSessionWritable(session);
  const response = session.state === 'running'
    ? await callReceiver(session, 'POST', '/extend', { minutes }).catch(() => null)
    : null;
  if (response?.status === 200 && response.data.ok) return { expiresAt: response.data.expiresAt };
  if (response?.status === 409 && response.data?.code === 'sessionConflict') {
    throw new FeedbackError('sessionConflict', response.data.message || 'session.json 存在归属冲突。', {
      status: 409, exitCode: 1,
    });
  }
  throw new FeedbackError('receiverUnavailable', '无法延长接收器会话，请先查看 receiver status。', { exitCode: 1 });
}

export async function stopReceiver(output, {
  readSessionFn = readSession,
  processExistsFn = processExists,
  callReceiverFn = callReceiver,
} = {}) {
  const out = resolve(output);
  const session = await readSessionFn(out);
  assertSessionWritable(session);
  if (session.state === 'stopped' && !(await hasLiveOwner(out))) {
    return { state: 'stopped', reason: session.reason, batchCount: await batchCount(out) };
  }
  if (session.state === 'running') {
    try {
      await callReceiverFn(session, 'POST', '/stop');
    } catch {
      // The response can be lost during shutdown. Only the terminal record confirms it.
    }
    const deadline = Date.now() + 3000;
    do {
      const current = await readSessionFn(out);
      if (current.state === 'stopped' && current.sessionId === session.sessionId) {
        if (!(await hasLiveOwner(out))) {
          return { state: 'stopped', reason: current.reason, batchCount: await batchCount(out) };
        }
      } else if (current.sessionId !== session.sessionId) {
        break;
      } else if (!processExistsFn(session.pid)) {
        // Re-read once in case the daemon wrote terminal state and exited between readSession and processExists.
        const final = await readSessionFn(out);
        if (final.state === 'stopped' && final.sessionId === session.sessionId && !(await hasLiveOwner(out))) {
          return { state: 'stopped', reason: final.reason, batchCount: await batchCount(out) };
        }
        break;
      }
      await delay(25);
    } while (Date.now() < deadline);
  }
  throw new FeedbackError('stopUnconfirmed', '无法确认接收器已停止。请使用 receiver status 检查会话。', {
    exitCode: 1, details: { state: 'stop-unconfirmed' },
  });
}

async function runDaemon(outDir, idleMs, serveFile = null) {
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
    assertSessionWritable(previous);
    if (await probe(previous)) throw alreadyRunning(previous.endpoint);
    if (disconnected) return;
    receiver = await openReceiver({
      outDir,
      idleMs: Math.min(idleMs, HARD_LIMIT_MS),
      serveFile: serveFile || null,
    });
    const { sessionId, endpoint, token, expiresAt, servedFile } = receiver.session;
    const files = await scanBatchFiles(outDir);
    const count = files.length;
    const cursor = formatBatchCursor(files.map((entry) => entry.sequence));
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
      result: {
        sessionId,
        endpoint,
        pairCode: endpoint + '#' + token,
        outDir,
        expiresAt,
        batchCount: count,
        cursor,
        ...(receiver.previewUrl ? { previewUrl: receiver.previewUrl, servedFile } : {}),
      },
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
  await runDaemon(process.argv[2], Number(process.argv[3]), process.argv[4] || null);
}
