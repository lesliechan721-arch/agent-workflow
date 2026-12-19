import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, watch } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { basename, join, resolve, toNamespacedPath } from 'node:path';
import { performance } from 'node:perf_hooks';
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
  retryWinTransient,
  scanBatchFiles,
} from './store.mjs';

const daemonEntry = fileURLToPath(import.meta.url);
const START_LOCK = '.wf-receiver-owner';
const OWNER_FILE = /^([1-9]\d*)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BATCH_FILE = /^batch-(\d{3,})\.json$/;

function snapshotBatchSequencesSync(outDir) {
  try {
    const sequences = readdirSync(join(outDir, 'batches'), { withFileTypes: true })
      .map((entry) => {
        if (!entry.isFile()) return null;
        const match = BATCH_FILE.exec(entry.name);
        return match ? Number(match[1]) : null;
      })
      .filter((seq) => seq !== null)
      .sort((a, b) => a - b);
    return { sequences, error: null };
  } catch (error) {
    if (error.code === 'ENOENT') return { sequences: [], error: null };
    return { sequences: null, error };
  }
}

function callReceiver(session, method, path, body, { timeoutMs = 600, deadlineMs, signal, onResponse } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
      }
      return;
    }
    const computeRemainingMs = () => (
      deadlineMs === undefined ? timeoutMs : Math.min(timeoutMs, Math.max(0, deadlineMs - Date.now()))
    );
    if (computeRemainingMs() <= 0) {
      reject(new Error('本地接收器未及时响应。'));
      return;
    }
    const headers = { Authorization: 'Bearer ' + session.token };
    const data = body === undefined ? undefined : JSON.stringify(body);
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    let settled = false;
    let timeout = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timeout !== null) clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      let abortError;
      try {
        throwIfAborted(signal);
      } catch (error) {
        abortError = error;
      }
      finish(reject, abortError);
      req.destroy();
    };
    const req = request(session.endpoint + path, { method, headers, agent: false }, (response) => {
      const responseStatus = response.statusCode ?? null;
      if (onResponse && onResponse(responseStatus) === false) {
        const err = Object.assign(new Error(`接收器返回非预期状态 ${responseStatus}。`), {
          code: 'receiverProtocolMismatch',
        });
        finish(reject, err);
        req.destroy();
        return;
      }
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        if (settled) return;
        text += chunk;
        if (text.length > 8192) {
          const err = Object.assign(new Error('接收器回执过大。'), {
            code: 'receiverProtocolMismatch',
          });
          finish(reject, err);
          req.destroy();
        }
      });
      response.on('error', (error) => {
        if (settled) return;
        finish(reject, error);
      });
      response.on('end', () => {
        if (settled) return;
        try {
          finish(resolve, { status: response.statusCode, data: JSON.parse(text) });
        } catch (error) {
          finish(reject, error);
        }
      });
    });
    req.on('error', (error) => {
      if (settled) return;
      finish(reject, error);
    });
    req.on('close', () => {
      if (timeout !== null) clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    const remainingMs = computeRemainingMs();
    if (remainingMs <= 0) {
      const error = new Error('本地接收器未及时响应。');
      finish(reject, error);
      req.destroy();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timeout = setTimeout(() => {
      const error = new Error('本地接收器未及时响应。');
      finish(reject, error);
      req.destroy();
    }, remainingMs);
    req.end(data);
  });
}

async function probeHealth(session, { timeoutMs = 600, deadlineMs, signal } = {}) {
  throwIfAborted(signal);
  const effectiveTimeoutMs = deadlineMs === undefined
    ? timeoutMs
    : Math.min(timeoutMs, Math.max(0, deadlineMs - Date.now()));
  if (session.state !== 'running' || effectiveTimeoutMs <= 0) return { kind: 'unreachable' };
  let observedStatus = null;
  try {
    const receipt = await callReceiver(session, 'GET', '/health', undefined, {
      timeoutMs: effectiveTimeoutMs,
      deadlineMs,
      signal,
      onResponse: (status) => {
        observedStatus = status;
        return status === 200 || status === 409 || status === 410;
      },
    });
    throwIfAborted(signal);
    if (receipt.status === 200 && receipt.data?.ok && receipt.data.sessionId === session.sessionId) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        return { kind: 'unreachable' };
      }
      return { kind: 'ok', health: receipt.data };
    }
    if (receipt.status === 409 && receipt.data?.code === 'sessionConflict') {
      return {
        kind: 'conflict',
        detail: receipt.data.message || 'session.json 存在归属冲突。',
      };
    }
    if (receipt.status === 410) {
      return { kind: 'unreachable' };
    }
    return { kind: 'mismatch' };
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof SyntaxError || error?.code === 'receiverProtocolMismatch') {
      return { kind: 'mismatch' };
    }
    if (typeof observedStatus === 'number' && observedStatus !== 410 && observedStatus !== 200) {
      return { kind: 'mismatch' };
    }
    // The only authority for reachability is the authenticated loopback request.
    return { kind: 'unreachable' };
  }
}

async function probe(session, options) {
  const probed = await probeHealth(session, options);
  return probed.kind === 'ok' ? probed.health : null;
}

function alreadyRunning(endpoint) {
  return new FeedbackError('receiverAlreadyRunning', '已有接收器。请使用 receiver status 或 receiver stop。', {
    exitCode: 1, details: endpoint ? { endpoint } : undefined,
  });
}

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

async function sleepWithSignal(ms, signal) {
  try {
    await delay(ms, undefined, signal ? { signal } : undefined);
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }
}

function assertNonNegativeFiniteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new FeedbackError('invalidArguments', `${name} 必须是非负有限数字。`);
  }
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error('操作已中止。');
  error.name = 'AbortError';
  throw error;
}

export async function removeOwnerFile(path, {
  platform = process.platform,
  unlinker = unlink,
  retryDelayMs = 15,
} = {}) {
  assertNonNegativeFiniteNumber(retryDelayMs, 'retryDelayMs');
  try {
    await retryWinTransient(() => unlinker(path), { platform, retryDelayMs });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function readOutputOwner(lock, {
  platform = process.platform,
  lstatFn = lstat,
  readdirFn = readdir,
  retryDelayMs = 15,
} = {}) {
  assertNonNegativeFiniteNumber(retryDelayMs, 'retryDelayMs');
  try {
    const entries = await retryWinTransient(async () => {
      if (!(await lstatFn(lock)).isDirectory()) throw new Error('接收器所有权路径已被占用。');
      let names;
      try {
        names = await readdirFn(lock);
      } catch (error) {
        if (error.code === 'ENOTDIR') throw new Error('接收器所有权路径已被占用。');
        if (error.code === 'ENOENT') {
          const after = await lstatFn(lock);
          if (!after.isDirectory()) throw new Error('接收器所有权路径已被占用。');
        }
        throw error;
      }
      if (!(await lstatFn(lock)).isDirectory()) {
        throw new Error('接收器所有权路径已被占用。');
      }
      return names;
    }, { platform, retryDelayMs });
    if (entries.length === 0) return null;
    const match = OWNER_FILE.exec(entries[0]);
    const pid = match ? Number(match[1]) : Number.NaN;
    if (entries.length !== 1 || !match || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
      throw new Error('接收器所有权目录包含未知文件。');
    }
    return { name: entries[0], pid };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function hasLiveOwner(out) {
  const owner = await readOutputOwner(join(out, START_LOCK));
  return !!owner && processExists(owner.pid);
}

async function removeEmptyOwnerDirectory(lock, {
  platform = process.platform,
  rmdirFn = rmdir,
  retryDelayMs = 15,
} = {}) {
  try {
    await retryWinTransient(() => rmdirFn(lock), { platform, retryDelayMs });
    return true;
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    return false;
  }
}

const LIVE_OWNER_POLL_MS = 25;
const MAX_TIMER_MS = 2_147_483_647;
const defaultNowMs = () => performance.now();

async function waitUntilDeadline(deadline, nowMsFn, sleep, signal) {
  for (;;) {
    throwIfAborted(signal);
    const remaining = deadline - nowMsFn();
    if (remaining <= 0) return;
    await sleep(Math.min(MAX_TIMER_MS, Math.ceil(remaining)));
  }
}

export async function acquireOutput(out, {
  platform = process.platform,
  lstatFn = lstat,
  readdirFn = readdir,
  renameFn = rename,
  rmdirFn = rmdir,
  rmFn = rm,
  unlinker = unlink,
  nowMsFn = defaultNowMs,
  sleepFn = sleepWithSignal,
  timeoutMs = 1600,
  retryDelayMs = 15,
  signal,
} = {}) {
  assertNonNegativeFiniteNumber(timeoutMs, 'timeoutMs');
  assertNonNegativeFiniteNumber(retryDelayMs, 'retryDelayMs');
  throwIfAborted(signal);
  const lock = join(out, START_LOCK);
  const created = await mkdtemp(toNamespacedPath(join(out, '.wf-receiver-start-')));
  const stage = join(out, basename(created));
  const name = process.pid + '-' + randomUUID();
  const fsOptions = { platform, retryDelayMs };
  const sleep = async (ms) => {
    try {
      await sleepFn(Math.min(MAX_TIMER_MS, ms), signal);
    } catch (error) {
      throwIfAborted(signal);
      throw error;
    }
  };
  let acquired = false;
  let recoveredStale = false;
  let missingRenameAttempts = 0;
  let retryTimeoutError = null;
  try {
    const deadline = nowMsFn() + timeoutMs;
    await writeFile(join(stage, name), '', { flag: 'wx', mode: 0o600 });
    for (;;) {
      throwIfAborted(signal);
      const existing = await retryWinTransient(() => lstatFn(lock), fsOptions).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (existing && !existing.isDirectory()) throw new Error('接收器所有权路径已被占用。');
      throwIfAborted(signal);
      if (retryTimeoutError !== null && nowMsFn() >= deadline) throw retryTimeoutError;
      let renameError = null;
      try {
        // A published owner directory is non-empty from the moment it becomes visible.
        await renameFn(stage, lock);
        acquired = true;
        return async () => {
          await removeOwnerFile(join(lock, name), { ...fsOptions, unlinker });
          await removeEmptyOwnerDirectory(lock, { ...fsOptions, rmdirFn });
        };
      } catch (error) {
        const isContention = ['EEXIST', 'ENOTEMPTY', 'EBUSY'].includes(error.code)
          || (platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code));
        if (!isContention) throw error;
        renameError = error;
      }
      throwIfAborted(signal);
      const owner = await readOutputOwner(lock, { ...fsOptions, lstatFn, readdirFn });
      throwIfAborted(signal);
      if (!owner || !processExists(owner.pid)) {
        // Remove only the observed generation. A new owner always publishes a non-empty directory.
        if (owner) {
          missingRenameAttempts = 0;
          await removeOwnerFile(join(lock, owner.name), { ...fsOptions, unlinker });
          await removeEmptyOwnerDirectory(lock, { ...fsOptions, rmdirFn });
          throwIfAborted(signal);
          if (recoveredStale && nowMsFn() >= deadline) throw renameError;
          retryTimeoutError = recoveredStale ? renameError : null;
          recoveredStale = true;
          continue;
        }
        const removedEmpty = await removeEmptyOwnerDirectory(lock, { ...fsOptions, rmdirFn });
        throwIfAborted(signal);
        if (removedEmpty) {
          missingRenameAttempts = 0;
          if (recoveredStale && nowMsFn() >= deadline) throw renameError;
          retryTimeoutError = recoveredStale ? renameError : null;
          recoveredStale = true;
          continue;
        }
        missingRenameAttempts += 1;
        if (missingRenameAttempts >= 6) throw renameError;
        const remaining = deadline - nowMsFn();
        if (remaining <= 0) throw renameError;
        const backoffMs = retryDelayMs * missingRenameAttempts;
        if (remaining <= backoffMs) {
          await waitUntilDeadline(deadline, nowMsFn, sleep, signal);
          throwIfAborted(signal);
          throw renameError;
        }
        await sleep(backoffMs);
        throwIfAborted(signal);
        if (nowMsFn() >= deadline) throw renameError;
        retryTimeoutError = renameError;
        continue;
      }
      missingRenameAttempts = 0;
      const session = await readSession(out);
      throwIfAborted(signal);
      if (await probe(session, { signal })) throw alreadyRunning(session.endpoint);
      throwIfAborted(signal);
      const remaining = deadline - nowMsFn();
      if (remaining <= 0) throw alreadyRunning(session.endpoint);
      if (remaining <= LIVE_OWNER_POLL_MS) {
        await waitUntilDeadline(deadline, nowMsFn, sleep, signal);
        throwIfAborted(signal);
        throw alreadyRunning(session.endpoint);
      }
      await sleep(LIVE_OWNER_POLL_MS);
      throwIfAborted(signal);
      if (nowMsFn() >= deadline) throw alreadyRunning(session.endpoint);
      retryTimeoutError = alreadyRunning(session.endpoint);
    }
  } finally {
    if (!acquired) {
      await retryWinTransient(() => rmFn(stage, { recursive: true, force: true }), fsOptions).catch(() => {});
    }
  }
}

const MAX_WAIT_MS = 1_800_000;
const defaultNowEpochMs = () => performance.timeOrigin + performance.now();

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

export async function receiverStatus(output, { probeTimeoutMs = 600, probeDeadlineMs, signal, onProbeResult } = {}) {
  const outDir = resolve(output);
  const session = await readSession(outDir);
  const files = await scanBatchFiles(outDir);
  const count = files.length;
  const cursor = formatBatchCursor(files.map((entry) => entry.sequence));
  if (session.state === 'running') {
    const effectiveProbeTimeoutMs = probeDeadlineMs === undefined
      ? probeTimeoutMs
      : Math.min(probeTimeoutMs, Math.max(0, probeDeadlineMs - Date.now()));
    const probed = await probeHealth(session, { timeoutMs: effectiveProbeTimeoutMs, deadlineMs: probeDeadlineMs, signal });
    onProbeResult?.(probed);
    if (probed.kind === 'conflict') {
      return { state: 'stale', code: 'sessionConflict', detail: probed.detail, batchCount: count, cursor };
    }
    if (probed.kind !== 'ok') {
      return { state: 'stale', detail: '无法确认本地接收器仍在运行。', batchCount: count, cursor };
    }
    const { sessionId, pid, endpoint, createdAt, servedFile } = session;
    return {
      state: 'running',
      sessionId,
      pid,
      endpoint,
      outDir,
      createdAt,
      expiresAt: probed.health.expiresAt,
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
  if (raw.state === 'running' && processExists(raw.pid)) {
    const owner = await readOutputOwner(join(outDir, START_LOCK));
    return !owner || owner.pid === raw.pid;
  }
  if (raw.state === 'stopped' && raw.sessionId) {
    const owner = await readOutputOwner(join(outDir, START_LOCK));
    return !!owner && owner.pid === raw.pid && processExists(owner.pid);
  }
  return false;
}

export async function waitForBatch(output, {
  cursor,
  timeoutMs = 600_000,
  staleGraceMs = 2500,
  receiverStatusFn = receiverStatus,
  nowEpochMsFn = defaultNowEpochMs,
  lstatFn = lstat,
  scanBatchFilesFn = scanBatchFiles,
} = {}) {
  const seenIntervals = cursor === undefined ? null : parseBatchCursor(cursor);
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_MS) {
    throw new FeedbackError('invalidArguments', `--timeout-ms 必须在 0 到 ${MAX_WAIT_MS} 之间。`);
  }
  assertNonNegativeFiniteNumber(staleGraceMs, 'staleGraceMs');
  const nowEpochMs = () => nowEpochMsFn();
  const waitStartEpochMs = nowEpochMs();
  const waitDeadlineEpochMs = waitStartEpochMs + timeoutMs;
  const waitDeadline = Math.ceil(waitDeadlineEpochMs);
  const outDir = resolve(output);
  const entrySnapshot = snapshotBatchSequencesSync(outDir);
  const initialSession = await readSession(outDir);
  assertSessionWritable(initialSession);
  if (entrySnapshot.error) throw entrySnapshot.error;
  const entrySequences = entrySnapshot.sequences;
  const entrySequenceSet = new Set(entrySequences);
  const baselineIntervals = seenIntervals ?? mergeCursorIntervals([], entrySequences);
  const baselineCursor = formatBatchCursor(baselineIntervals);
  const terminalReadOptions = timeoutMs === 0
    ? { onlySequences: entrySequenceSet }
    : { enforceDeadline: true };

  async function readUnseenBatches({ enforceDeadline = false, forceCutoff = false, onlySequences = null } = {}) {
    const files = await scanBatchFilesFn(outDir);
    let eligibleFiles = files;
    if (onlySequences !== null) {
      eligibleFiles = files.filter((entry) => (
        cursorHas(baselineIntervals, entry.sequence) || onlySequences.has(entry.sequence)
      ));
    } else if (enforceDeadline && (forceCutoff || nowEpochMs() >= waitDeadlineEpochMs)) {
      const kept = [];
      for (const entry of files) {
        if (cursorHas(baselineIntervals, entry.sequence) || entrySequenceSet.has(entry.sequence)) {
          kept.push(entry);
          continue;
        }
        try {
          // Real FS timestamps are coarse on Linux (CLOCK_REALTIME_COARSE) and Windows NTFS; sub-ms cutoff is verified via lstatFn/nowEpochMsFn seams.
          const info = await lstatFn(join(outDir, 'batches', `${entry.batchId}.json`));
          if (Math.max(info.mtimeMs, info.ctimeMs) <= waitDeadlineEpochMs) {
            kept.push(entry);
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      eligibleFiles = kept;
    }
    const unseen = eligibleFiles.filter(({ sequence }) => !cursorHas(baselineIntervals, sequence));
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
                batchCount: eligibleFiles.length,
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
            batchCount: eligibleFiles.length,
            cursor: nextCursor,
            batches,
          },
        };
      }
    }
    return { done: false, batchCount: eligibleFiles.length, cursor: baselineCursor };
  }

  const initial = await readUnseenBatches(
    timeoutMs === 0 ? { onlySequences: entrySequenceSet } : { enforceDeadline: true },
  );
  if (initial.done) return initial.result;

  const getProbeTimeoutMs = () => (
    timeoutMs === 0 ? 600 : Math.min(600, Math.max(0, Math.ceil(waitDeadlineEpochMs - nowEpochMs())))
  );

  async function evaluateStatus({
    probeTimeoutMs,
    probeSkippedByBudget,
    signal,
    enforceDeadline,
    graceTracker = null,
    graceAlreadyExhausted = false,
    allowTimeoutResult = true,
    getBatchCount,
  }) {
    let sawMismatch = false;
    const readStatus = async (timeout, probeDeadlineMs) => {
      let probeResult = null;
      const st = await receiverStatusFn(outDir, {
        probeTimeoutMs: timeout,
        ...(probeDeadlineMs === undefined ? {} : { probeDeadlineMs }),
        signal,
        onProbeResult: (result) => { probeResult = result; },
      });
      if (probeResult?.kind === 'mismatch') sawMismatch = true;
      return st;
    };

    const st = await readStatus(probeTimeoutMs, enforceDeadline ? waitDeadline : undefined);
    if (signal?.aborted) return null;
    if (st.code === 'sessionConflict') {
      throw new FeedbackError('sessionConflict', st.detail || 'session.json 存在归属冲突。', {
        status: 409, exitCode: 1,
      });
    }
    if (st.state === 'stopped') {
      const finalBatch = await readUnseenBatches(terminalReadOptions);
      if (signal?.aborted) return null;
      if (finalBatch.done) return finalBatch;
      return {
        done: true,
        result: {
          status: 'stopped',
          reason: st.reason,
          batchCount: finalBatch.batchCount,
          cursor: baselineCursor,
        },
      };
    }
    if (st.state === 'running') {
      if (graceTracker) graceTracker.state = null;
      return { done: false, batchCount: getBatchCount(), cursor: baselineCursor };
    }
    if (st.state === 'stale') {
      let resolved = st;
      const remainingBeforeGrace = enforceDeadline ? Math.max(0, Math.ceil(waitDeadlineEpochMs - nowEpochMs())) : 0;
      const effectiveGraceMs = Math.min(staleGraceMs, remainingBeforeGrace);
      const graceTruncated = effectiveGraceMs < staleGraceMs;
      let sawNonTransient = false;
      if (!sawMismatch && !graceAlreadyExhausted && effectiveGraceMs > 0) {
        const graceDeadline = Math.min(waitDeadline, Date.now() + effectiveGraceMs);
        if (graceTracker && !graceTracker.state) {
          graceTracker.state = { graceDeadline, truncated: graceTruncated };
        }
        const getGraceProbeTimeoutMs = () => Math.min(600, Math.max(0, graceDeadline - Date.now()));
        while (resolved.state === 'stale' && resolved.code !== 'sessionConflict' && !sawMismatch) {
          if (signal?.aborted) return null;
          if (!(await isTransientShutdown(outDir))) {
            if (signal?.aborted) return null;
            sawNonTransient = true;
            resolved = await readStatus(getGraceProbeTimeoutMs(), graceDeadline);
            if (signal?.aborted) return null;
            if (resolved.state === 'running' && Date.now() >= graceDeadline) {
              resolved = { state: 'stale', detail: '无法确认本地接收器仍在运行。', batchCount: getBatchCount(), cursor: baselineCursor };
            }
            break;
          }
          const remainingGrace = graceDeadline - Date.now();
          if (remainingGrace <= 0) break;
          await sleepWithSignal(Math.min(25, remainingGrace), signal);
          if (signal?.aborted || Date.now() >= graceDeadline) break;
          const lateBatch = await readUnseenBatches({ enforceDeadline: true });
          if (signal?.aborted) return null;
          if (lateBatch.done) return lateBatch;
          if (Date.now() >= graceDeadline) break;
          resolved = await readStatus(getGraceProbeTimeoutMs(), graceDeadline);
          if (signal?.aborted) return null;
          if (resolved.state === 'running' && Date.now() >= graceDeadline) {
            resolved = { state: 'stale', detail: '无法确认本地接收器仍在运行。', batchCount: getBatchCount(), cursor: baselineCursor };
          }
          if (resolved.state === 'stale' && Date.now() >= graceDeadline) break;
        }
      }
      if (signal?.aborted) return null;
      if (resolved.code === 'sessionConflict') {
        throw new FeedbackError('sessionConflict', resolved.detail || 'session.json 存在归属冲突。', {
          status: 409, exitCode: 1,
        });
      }
      if (resolved.state === 'stopped') {
        const finalBatch = await readUnseenBatches(terminalReadOptions);
        if (signal?.aborted) return null;
        if (finalBatch.done) return finalBatch;
        return {
          done: true,
          result: {
            status: 'stopped',
            reason: resolved.reason,
            batchCount: finalBatch.batchCount,
            cursor: baselineCursor,
          },
        };
      }
      if (resolved.state === 'running') {
        if (graceTracker) graceTracker.state = null;
        return { done: false, batchCount: getBatchCount(), cursor: baselineCursor };
      }
      const transient = !sawMismatch && !sawNonTransient && await isTransientShutdown(outDir);
      if (signal?.aborted) return null;
      if (!sawMismatch && !transient) {
        const raw = await readSession(outDir);
        assertSessionWritable(raw);
        if (raw.state === 'stopped' && !(await hasLiveOwner(outDir))) {
          const finalBatch = await readUnseenBatches(terminalReadOptions);
          if (signal?.aborted) return null;
          if (finalBatch.done) return finalBatch;
          return {
            done: true,
            result: {
              status: 'stopped',
              reason: raw.reason,
              batchCount: finalBatch.batchCount,
              cursor: baselineCursor,
            },
          };
        }
      }
      if (!sawMismatch && !graceAlreadyExhausted && transient && (graceTruncated || probeSkippedByBudget)) {
        if (!allowTimeoutResult) {
          return { done: false, batchCount: getBatchCount(), cursor: baselineCursor };
        }
        return {
          done: true,
          result: {
            status: 'timeout',
            state: 'running',
            batchCount: getBatchCount(),
            cursor: baselineCursor,
          },
        };
      }
      throw new FeedbackError('receiverStale', resolved.detail || '本地接收器状态异常。', {
        exitCode: 1,
        details: { status: 'stale', batchCount: getBatchCount(), cursor: baselineCursor },
      });
    }
    return { done: false, batchCount: getBatchCount(), cursor: baselineCursor };
  }

  if (timeoutMs === 0) {
    const immediate = await evaluateStatus({
      probeTimeoutMs: 600,
      probeSkippedByBudget: false,
      enforceDeadline: false,
      getBatchCount: () => initial.batchCount,
    });
    if (immediate?.done) return immediate.result;
    return { status: 'timeout', state: 'running', batchCount: initial.batchCount, cursor: baselineCursor };
  }

  if (nowEpochMs() >= waitDeadlineEpochMs) {
    const finalInBudget = await readUnseenBatches({ enforceDeadline: true, forceCutoff: true });
    if (finalInBudget.done) return finalInBudget.result;
    const immediate = await evaluateStatus({
      probeTimeoutMs: 0,
      probeSkippedByBudget: true,
      enforceDeadline: true,
      getBatchCount: () => finalInBudget.batchCount,
    });
    if (immediate?.done) return immediate.result;
    return { status: 'timeout', state: 'running', batchCount: finalInBudget.batchCount, cursor: baselineCursor };
  }

  return new Promise((resolveWait, rejectWait) => {
    let settled = false;
    let deadlineFired = false;
    let batchChecking = false;
    let batchPending = false;
    let activeBatchPromise = null;
    let statusChecking = false;
    let statusPending = false;
    let lastBatchCount = initial.batchCount;
    let tickCount = 0;
    let rootWatcher = null;
    let batchesWatcher = null;
    let deadlineTimer = null;
    const graceTracker = { state: null };
    const statusAbort = new AbortController();

    const cleanup = () => {
      clearInterval(pollTimer);
      clearTimeout(deadlineTimer);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      statusAbort.abort();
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
          void checkBatches();
        });
        batchesWatcher.on('error', () => {
          try { batchesWatcher?.close(); } catch { /* ignore */ }
          batchesWatcher = null;
        });
      } catch {
        // batches/ directory may not exist yet; retry lazily on changes/polls.
      }
    };

    const checkBatches = () => {
      if (settled || deadlineFired || nowEpochMs() >= waitDeadlineEpochMs) return Promise.resolve();
      if (batchChecking) {
        batchPending = true;
        return activeBatchPromise ?? Promise.resolve();
      }
      batchChecking = true;
      const run = (async () => {
        try {
          attachBatchesWatcher();
          const res = await readUnseenBatches({ enforceDeadline: true });
          if (settled) return;
          lastBatchCount = res.batchCount;
          if (res.done) {
            finishResolve(res.result);
            return;
          }
        } catch (error) {
          if (!settled) finishReject(error);
          return;
        } finally {
          batchChecking = false;
          activeBatchPromise = null;
        }
        if (batchPending && !settled && !deadlineFired && nowEpochMs() < waitDeadlineEpochMs) {
          batchPending = false;
          void checkBatches();
        }
      })();
      activeBatchPromise = run;
      return run;
    };

    const checkStatus = async () => {
      if (settled || deadlineFired || nowEpochMs() >= waitDeadlineEpochMs) return;
      if (statusChecking) {
        statusPending = true;
        return;
      }
      statusChecking = true;
      try {
        const probeTimeoutMs = getProbeTimeoutMs();
        const res = await evaluateStatus({
          probeTimeoutMs,
          probeSkippedByBudget: probeTimeoutMs === 0,
          signal: statusAbort.signal,
          enforceDeadline: true,
          graceTracker,
          allowTimeoutResult: false,
          getBatchCount: () => lastBatchCount,
        });
        if (settled || deadlineFired || !res) return;
        if (res.done) {
          finishResolve(res.result);
          return;
        }
      } catch (error) {
        if (settled || deadlineFired || statusAbort.signal.aborted) return;
        finishReject(error);
        return;
      } finally {
        statusChecking = false;
      }
      if (statusPending && !settled && !deadlineFired && nowEpochMs() < waitDeadlineEpochMs) {
        statusPending = false;
        void checkStatus();
      }
    };

    try {
      rootWatcher = watch(outDir, (_, filename) => {
        attachBatchesWatcher();
        void checkBatches();
        if (filename === null || filename === 'session.json') {
          void checkStatus();
        }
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
      void checkBatches();
      if (tickCount % 20 === 0) void checkStatus();
    }, 50);

    const armDeadline = () => {
      const remainingMs = waitDeadlineEpochMs - nowEpochMs();
      deadlineTimer = setTimeout(() => {
        if (settled || deadlineFired) return;
        const left = waitDeadlineEpochMs - nowEpochMs();
        if (left > 0) {
          armDeadline();
          return;
        }
        deadlineFired = true;
        statusAbort.abort();
        void (async () => {
          try {
            if (activeBatchPromise) await activeBatchPromise;
            if (settled) return;
            const finalInBudget = await readUnseenBatches({ enforceDeadline: true, forceCutoff: true });
            if (settled) return;
            lastBatchCount = finalInBudget.batchCount;
            if (finalInBudget.done) {
              finishResolve(finalInBudget.result);
              return;
            }
            const graceAlreadyExhausted = Boolean(
              graceTracker.state && !graceTracker.state.truncated && Date.now() >= graceTracker.state.graceDeadline,
            );
            const final = await evaluateStatus({
              probeTimeoutMs: 0,
              probeSkippedByBudget: true,
              enforceDeadline: true,
              graceAlreadyExhausted,
              getBatchCount: () => lastBatchCount,
            });
            if (settled) return;
            if (final?.done) finishResolve(final.result);
            else finishResolve({ status: 'timeout', state: 'running', batchCount: lastBatchCount, cursor: baselineCursor });
          } catch (error) {
            if (!settled) finishReject(error);
          }
        })();
      }, Math.max(0, Math.ceil(remainingMs)));
    };
    armDeadline();

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    void checkBatches();
    void checkStatus();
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
  stopGraceMs = 2500,
} = {}) {
  assertNonNegativeFiniteNumber(stopGraceMs, 'stopGraceMs');
  const out = resolve(output);
  const lockPath = join(out, START_LOCK);
  const readLiveOwner = async () => {
    const owner = await readOutputOwner(lockPath);
    return owner && processExistsFn(owner.pid) ? owner : null;
  };
  const session = await readSessionFn(out);
  assertSessionWritable(session);
  if (session.state === 'stopped') {
    const liveOwner = await readLiveOwner();
    if (!liveOwner) {
      return { state: 'stopped', reason: session.reason, batchCount: await batchCount(out) };
    }
    if (session.sessionId && liveOwner.pid === session.pid && stopGraceMs > 0) {
      const graceDeadline = Date.now() + stopGraceMs;
      while (Date.now() < graceDeadline) {
        const remaining = graceDeadline - Date.now();
        if (remaining <= 0) break;
        await delay(Math.min(25, remaining));
        const current = await readSessionFn(out);
        assertSessionWritable(current);
        if (current.state !== 'stopped' || current.sessionId !== session.sessionId) break;
        const currentOwner = await readLiveOwner();
        if (!currentOwner) {
          return { state: 'stopped', reason: current.reason, batchCount: await batchCount(out) };
        }
        if (currentOwner.pid !== session.pid) break;
      }
    }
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
      assertSessionWritable(current);
      if (current.state === 'stopped' && current.sessionId === session.sessionId) {
        if (!(await readLiveOwner())) {
          return { state: 'stopped', reason: current.reason, batchCount: await batchCount(out) };
        }
      } else if (current.sessionId !== session.sessionId) {
        break;
      } else if (!processExistsFn(session.pid)) {
        // Re-read once in case the daemon wrote terminal state and exited between readSession and processExists.
        const final = await readSessionFn(out);
        assertSessionWritable(final);
        if (final.state === 'stopped' && final.sessionId === session.sessionId && !(await readLiveOwner())) {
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
  const startupAbort = new AbortController();
  const onSignal = (signal) => {
    const code = signal === 'SIGINT' ? 130 : 143;
    startupAbort.abort(new FeedbackError('interrupted', `接收器被信号 ${signal} 中断。`, { exitCode: code }));
    receiver?.stop();
  };
  const onDisconnect = () => {
    disconnected = true;
    if (!ready) {
      startupAbort.abort(new FeedbackError('receiverStartFailed', '父进程连接已断开。', { exitCode: 1 }));
      receiver?.stop();
    }
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  process.once('disconnect', onDisconnect);
  const stopAndRelease = async () => {
    if (receiver) {
      receiver.stop();
      await receiver.closed.catch(() => {});
    }
    const releaseLock = release;
    release = null;
    await releaseLock?.();
  };
  try {
    release = await acquireOutput(outDir, { signal: startupAbort.signal });
    if (disconnected) return;
    throwIfAborted(startupAbort.signal);
    const previous = await readSession(outDir);
    if (disconnected) return;
    throwIfAborted(startupAbort.signal);
    assertSessionWritable(previous);
    if (await probe(previous, { signal: startupAbort.signal })) throw alreadyRunning(previous.endpoint);
    if (disconnected) return;
    throwIfAborted(startupAbort.signal);
    receiver = await openReceiver({
      outDir,
      idleMs: Math.min(idleMs, HARD_LIMIT_MS),
      serveFile: serveFile || null,
    });
    if (!process.connected || startupAbort.signal.aborted) {
      receiver.stop();
      await receiver.closed;
      if (disconnected) return;
      throwIfAborted(startupAbort.signal);
      return;
    }
    const { sessionId, endpoint, token, expiresAt, servedFile } = receiver.session;
    const files = await scanBatchFiles(outDir);
    const count = files.length;
    const cursor = formatBatchCursor(files.map((entry) => entry.sequence));
    if (!process.connected || startupAbort.signal.aborted) {
      receiver.stop();
      await receiver.closed;
      if (disconnected) return;
      throwIfAborted(startupAbort.signal);
      return;
    }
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
    await stopAndRelease().catch(() => {});
    if (process.connected) {
      process.send({
        ok: false, code: error instanceof FeedbackError ? error.code : 'receiverStartFailed',
        message: error.message, details: error.details,
      });
    }
    process.exitCode = error?.exitCode ?? 1;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    process.off('disconnect', onDisconnect);
    await stopAndRelease();
    if (process.connected) process.disconnect();
  }
}

if (process.send && process.argv[1] === daemonEntry) {
  await runDaemon(process.argv[2], Number(process.argv[3]), process.argv[4] || null);
}
