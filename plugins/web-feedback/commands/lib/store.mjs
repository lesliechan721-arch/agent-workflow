import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { FeedbackError, normalizeBatch, renderMarkdown } from './schema.mjs';

const pendingWrites = new Map();
const BATCH_FILE = /^batch-\d{3,}\.json$/;
const BATCH_ARTIFACT = /^\.?batch-(\d{3,})\.(?:json|md|reserve|json\.pending|md\.pending)$/;

export async function removeFile(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function writeAtomic(path, contents, mode = 0o600) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const handle = await open(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await removeFile(temporary);
  }
}

export async function batchCount(out) {
  try {
    return (await readdir(join(out, 'batches'), { withFileTypes: true }))
      .filter((entry) => entry.isFile() && BATCH_FILE.test(entry.name)).length;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return 0;
  }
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

async function finishBatch(out, index, idempotencyKey, payloadHash, deduplicated) {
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
  await removeFile(join(out, 'batches', '.' + batchId + '.reserve'));
  return { batchId, deduplicated, ...paths, annotationCount, attachmentCount };
}

async function ensureStoreDirectory(path) {
  await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory()) {
    throw new FeedbackError('outputConflict', '存储路径已被占用：' + path, { exitCode: 1 });
  }
}

async function saveBatch(out, { batch, payloadHash, attachmentCount }) {
  const batches = join(out, 'batches');
  const indexes = join(out, '.wf-batch-keys');
  await ensureStoreDirectory(batches);
  await ensureStoreDirectory(indexes);
  const indexPath = join(indexes, batch.idempotencyKey + '.json');
  const existing = await readIndex(indexPath);
  if (existing) return finishBatch(out, existing, batch.idempotencyKey, payloadHash, true);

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
      await link(indexTemporary, indexPath);
      ownsIndex = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return await finishBatch(out, await readIndex(indexPath), batch.idempotencyKey, payloadHash, true);
    }
    return await finishBatch(out, index, batch.idempotencyKey, payloadHash, false);
  } finally {
    await removeFile(indexTemporary);
    if (!ownsIndex) {
      for (const path of pendingFiles.reverse()) await removeFile(path);
    }
  }
}

/** Both stdin/file ingestion and the receiver commit through this entry point. */
export async function writeBatch(output, raw) {
  const normalized = normalizeBatch(raw);
  const out = resolve(output);
  await mkdir(out, { recursive: true });
  const key = await realpath(out);
  const previous = pendingWrites.get(key);
  const current = (previous ?? Promise.resolve()).catch(() => {}).then(() => saveBatch(key, normalized));
  pendingWrites.set(key, current);
  try {
    return await current;
  } finally {
    if (pendingWrites.get(key) === current) pendingWrites.delete(key);
  }
}
