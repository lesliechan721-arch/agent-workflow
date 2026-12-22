import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { FeedbackError, normalizeBatch, renderMarkdown } from './schema.mjs';

const pendingWrites = new Map();
const BATCH_FILE = /^batch-(\d{3,})\.json$/;
const BATCH_ARTIFACT = /^\.?batch-(\d{3,})\.(?:json|md|reserve|json\.pending|md\.pending)$/;
const INDEX_TEMP_SUFFIX = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

export async function removeFile(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

const WIN_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function retryWinTransient(action, { platform = process.platform, retries = 6, retryDelayMs = 15 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (platform !== 'win32' || !WIN_TRANSIENT_CODES.has(error?.code) || attempt >= retries) throw error;
      await delay(retryDelayMs * attempt);
    }
  }
}

export async function writeAtomic(path, contents, mode = 0o600, { platform = process.platform, renamer = rename, retryDelayMs = 15 } = {}) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const handle = await open(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await retryWinTransient(() => renamer(temporary, path), { platform, retryDelayMs });
  } finally {
    await removeFile(temporary);
  }
}

export async function batchCount(out) {
  return (await scanBatchFiles(out)).length;
}

function normalizeIntervals(rawIntervals) {
  if (rawIntervals.length === 0) return [];
  const sorted = rawIntervals
    .map(([start, end]) => [start, end])
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i];
    const last = merged[merged.length - 1];
    if (start <= last[1] + 1) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function formatBatchCursor(sequencesOrIntervals) {
  const raw = [];
  for (const item of sequencesOrIntervals) {
    raw.push(Array.isArray(item) ? item : [item, item]);
  }
  const merged = normalizeIntervals(raw);
  return 'v1:' + merged.map(([start, end]) => (start === end ? String(start) : `${start}-${end}`)).join(',');
}

export function parseBatchCursor(token) {
  if (typeof token !== 'string' || !token.startsWith('v1:')) {
    throw new FeedbackError('invalidArguments', '--cursor 格式无效，请使用以 v1: 开头的游标（如 v1: 或 v1:1-2）。');
  }
  const body = token.slice(3);
  if (body === '') return [];
  const parts = body.split(',');
  if (parts.length > 4096) {
    throw new FeedbackError('invalidArguments', '--cursor 分段数量超出上限。');
  }
  const raw = [];
  for (const part of parts) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) {
      throw new FeedbackError('invalidArguments', '--cursor 格式无效，请使用以 v1: 开头的游标（如 v1: 或 v1:1-2）。');
    }
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
      throw new FeedbackError('invalidArguments', '--cursor 包含非法区间。');
    }
    raw.push([start, end]);
  }
  return normalizeIntervals(raw);
}

export function cursorHas(intervals, sequence) {
  for (const [start, end] of intervals) {
    if (sequence < start) return false;
    if (sequence <= end) return true;
  }
  return false;
}

export function mergeCursorIntervals(intervals, sequences) {
  return normalizeIntervals([...intervals, ...sequences.map((seq) => [seq, seq])]);
}

export async function scanBatchFiles(output) {
  const out = resolve(output);
  let entries;
  try {
    entries = await readdir(join(out, 'batches'), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .map((entry) => {
      if (!entry.isFile()) return null;
      const match = BATCH_FILE.exec(entry.name);
      if (!match) return null;
      return {
        batchId: entry.name.slice(0, -'.json'.length),
        sequence: Number(match[1]),
      };
    })
    .filter(Boolean)
    .sort((left, right) => left.sequence - right.sequence);
}

export async function readBatchEntries(output, entries) {
  const out = resolve(output);
  const batches = [];
  const corruptedBatches = [];
  const observedSequences = [];
  for (const { batchId, sequence } of entries) {
    const { jsonPath, markdownPath } = batchPaths(out, batchId);
    let text;
    try {
      text = await readFile(jsonPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      observedSequences.push(sequence);
      corruptedBatches.push({
        batchId,
        jsonPath,
        reason: error.message || '无法读取批次文件。',
      });
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      observedSequences.push(sequence);
      corruptedBatches.push({
        batchId,
        jsonPath,
        reason: '批次 JSON 语法损坏：' + (error.message || 'parse error'),
      });
      continue;
    }
    const isUnknownVersion = parsed
      && typeof parsed === 'object'
      && !Array.isArray(parsed)
      && parsed.schemaVersion !== undefined
      && parsed.schemaVersion !== 1
      && parsed.schemaVersion !== 2;
    if (
      !parsed
      || typeof parsed !== 'object'
      || Array.isArray(parsed)
      || isUnknownVersion
      || parsed.batchId !== batchId
      || !Array.isArray(parsed.annotations)
    ) {
      observedSequences.push(sequence);
      corruptedBatches.push({
        batchId,
        jsonPath,
        reason: isUnknownVersion
          ? `不支持的批次协议版本 schemaVersion=${parsed.schemaVersion}。`
          : '批次 JSON 结构无效或 batchId 不匹配。',
      });
      continue;
    }
    observedSequences.push(sequence);
    const hasMarkdown = await stat(markdownPath).then((info) => info.isFile(), () => false);
    const attachmentCount = parsed.annotations.reduce(
      (sum, item) => sum + (Array.isArray(item?.attachments) ? item.attachments.length : 0),
      0,
    );
    const choiceAnswerCount = Array.isArray(parsed.choiceAnswers)
      ? parsed.choiceAnswers.filter((ans) => ans && ans.status && ans.status !== 'unanswered').length
      : 0;
    batches.push({
      batchId,
      jsonPath,
      markdownPath: hasMarkdown ? markdownPath : null,
      submittedAt: typeof parsed.submittedAt === 'string' ? parsed.submittedAt : null,
      source: typeof parsed.source === 'string' ? parsed.source : null,
      revision: parsed.revision ?? null,
      annotationCount: parsed.annotations.length,
      attachmentCount,
      choiceAnswerCount,
      preference: parsed.preference ?? null,
      summaryNote: typeof parsed.summaryNote === 'string' ? parsed.summaryNote : null,
    });
  }
  return { batches, corruptedBatches, observedSequences };
}

export async function listBatches(output) {
  const files = await scanBatchFiles(output);
  return (await readBatchEntries(output, files)).batches;
}

function batchPaths(out, batchId) {
  const prefix = join(out, 'batches', batchId);
  return { jsonPath: prefix + '.json', markdownPath: prefix + '.md' };
}

async function reserveBatchId(directory) {
  const entries = await readdir(directory);
  let sequence = entries.reduce((max, name) => {
    const number = BATCH_ARTIFACT.exec(name)?.[1];
    return number ? Math.max(max, Number(number)) : max;
  }, 0) + 1;
  while (Number.isSafeInteger(sequence)) {
    const batchId = 'batch-' + String(sequence).padStart(3, '0');
    const reservation = join(directory, '.' + batchId + '.reserve');
    try {
      // wx is O_CREAT | O_EXCL. Keep the reservation until publication is complete.
      await writeFile(reservation, '', { flag: 'wx', mode: 0o600 });
      // The previous owner may have committed since our directory scan.
      const names = await readdir(directory);
      if (!names.some((name) => name !== basename(reservation)
        && Number(BATCH_ARTIFACT.exec(name)?.[1]) === sequence)) {
        return { batchId, reservation };
      }
      await removeFile(reservation);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    sequence++;
  }
  throw new FeedbackError('batchIdExhausted', '无法分配批次号。', { exitCode: 1 });
}

function pendingPath(path) {
  return join(dirname(path), '.' + basename(path) + '.pending');
}

async function readIndex(path) {
  try {
    const index = JSON.parse(await readFile(path, 'utf8'));
    if (typeof index?.batchId === 'string' && /^batch-\d{3,}$/.test(index.batchId)
      && typeof index.payloadHash === 'string' && /^[0-9a-f]{64}$/.test(index.payloadHash)
      && [index.annotationCount, index.attachmentCount].every((count) => Number.isSafeInteger(count) && count >= 0)) {
      return index;
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new FeedbackError('storeCorrupted',
    '批次索引已损坏：.wf-batch-keys/' + basename(path) + '。请保留已保存的批次，核对并恢复索引后再重试。',
    { status: 500, exitCode: 1 });
}

async function readStoredBatchIdentity(path) {
  try {
    const stored = JSON.parse(await readFile(path, 'utf8'));
    if (stored && typeof stored === 'object'
      && typeof stored.idempotencyKey === 'string' && typeof stored.batchId === 'string') {
      return stored;
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { invalid: true };
}

async function cleanupIndexTemps(indexesDir, idempotencyKey, removeFn = removeFile) {
  const prefix = idempotencyKey + '.json';
  let entries;
  try {
    entries = await readdir(indexesDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    if (!INDEX_TEMP_SUFFIX.test(name.slice(prefix.length))) continue;
    await removeFn(join(indexesDir, name)).catch(() => {});
  }
}

async function finishBatch(out, index, idempotencyKey, payloadHash, deduplicated, removeFn = removeFile) {
  const { batchId, annotationCount, attachmentCount } = index;
  if (index.payloadHash !== payloadHash) {
    throw new FeedbackError('idempotencyConflict', '同一个 idempotencyKey 已用于不同的反馈。', {
      status: 409, exitCode: 1,
    });
  }
  const paths = batchPaths(out, batchId);
  if (deduplicated) {
    let stored = await readStoredBatchIdentity(paths.jsonPath);
    if (stored === null) stored = await readStoredBatchIdentity(pendingPath(paths.jsonPath));
    if (stored === null) stored = await readStoredBatchIdentity(paths.jsonPath);
    if (!stored || stored.invalid || stored.idempotencyKey !== idempotencyKey || stored.batchId !== batchId) {
      throw new FeedbackError('storeCorrupted',
        '批次索引与批次文件不匹配：.wf-batch-keys/' + idempotencyKey + '.json -> ' + batchId + '。请保留已保存的批次，核对并恢复索引后再重试。',
        { status: 500, exitCode: 1 });
    }
  }
  // The index winner or a retry can finish publication. JSON is the final commit marker.
  for (const path of [paths.markdownPath, paths.jsonPath]) {
    try {
      await rename(pendingPath(path), path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await stat(path);
    }
  }
  await removeFn(join(out, 'batches', '.' + batchId + '.reserve')).catch(() => {});
  return { batchId, deduplicated, ...paths, annotationCount, attachmentCount };
}

async function ensureStoreDirectory(path) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) {
    throw new FeedbackError('outputConflict', '存储路径已被占用：' + path, { exitCode: 1 });
  }
}

async function saveBatch(out, { batch, payloadHash, attachmentCount }, { removeFn = removeFile, linkFn = link } = {}) {
  const batches = join(out, 'batches');
  const indexes = join(out, '.wf-batch-keys');
  await ensureStoreDirectory(batches);
  await ensureStoreDirectory(indexes);
  const indexPath = join(indexes, batch.idempotencyKey + '.json');
  const existing = await readIndex(indexPath);
  if (existing) {
    const result = await finishBatch(out, existing, batch.idempotencyKey, payloadHash, true, removeFn);
    await cleanupIndexTemps(indexes, batch.idempotencyKey, removeFn);
    return result;
  }

  const { batchId, reservation } = await reserveBatchId(batches);
  const { jsonPath, markdownPath } = batchPaths(out, batchId);
  const pendingFiles = [reservation];
  const indexTemporary = indexPath + '.' + randomUUID() + '.tmp';
  let ownsIndex = false;
  try {
    if (attachmentCount > 0) await ensureStoreDirectory(join(out, 'attachments'));
    const annotations = [];
    for (const item of batch.annotations) {
      const attachments = [];
      for (const { filename, mime, bytes, sha256, ext, data } of item.attachments) {
        const id = randomUUID();
        const relPath = 'attachments/' + id + '.' + ext;
        const path = join(out, relPath);
        await writeAtomic(path, data, 0o444);
        pendingFiles.push(path);
        attachments.push({ id, filename, mime, bytes, sha256, relPath });
      }
      annotations.push({ ...item, attachments });
    }
    const stored = { ...batch, batchId, submittedAt: new Date().toISOString(), annotations };
    await writeAtomic(pendingPath(markdownPath), renderMarkdown(stored), 0o444);
    pendingFiles.push(pendingPath(markdownPath));
    await writeAtomic(pendingPath(jsonPath), JSON.stringify(stored, null, 2) + '\n', 0o444);
    pendingFiles.push(pendingPath(jsonPath));

    const index = { batchId, payloadHash, annotationCount: annotations.length, attachmentCount };
    await writeFile(indexTemporary, JSON.stringify(index), { flag: 'wx', mode: 0o600 });
    try {
      // Publish an already complete index with no replacement across receiver and CLI processes.
      await linkFn(indexTemporary, indexPath);
      ownsIndex = true;
    } catch (error) {
      const winner = error.code === 'EEXIST' || error.code === 'ENOENT' ? await readIndex(indexPath) : null;
      if (!winner) throw error;
      const result = await finishBatch(out, winner, batch.idempotencyKey, payloadHash, true, removeFn);
      await cleanupIndexTemps(indexes, batch.idempotencyKey, removeFn);
      return result;
    }
    return await finishBatch(out, index, batch.idempotencyKey, payloadHash, false, removeFn);
  } finally {
    await removeFn(indexTemporary).catch(() => {});
    if (!ownsIndex) {
      for (const path of pendingFiles.reverse()) await removeFn(path).catch(() => {});
    }
  }
}

/** Both stdin/file ingestion and the receiver commit through this entry point. */
export async function writeBatch(output, raw, options) {
  const normalized = normalizeBatch(raw);
  const out = resolve(output);
  await mkdir(out, { recursive: true });
  const key = await realpath(out);
  const previous = pendingWrites.get(key);
  const current = (previous ?? Promise.resolve()).catch(() => {}).then(() => saveBatch(key, normalized, options));
  pendingWrites.set(key, current);
  try {
    return await current;
  } finally {
    if (pendingWrites.get(key) === current) pendingWrites.delete(key);
  }
}
