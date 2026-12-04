import crypto from 'node:crypto';
import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

import fs from 'fs-extra';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';

export async function calculateFileDigest(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  hash.update(await fs.readFile(filePath));
  return `sha256:${hash.digest('hex')}`;
}

const READ_BATCH = 8;
const FILE_CHUNK_BYTES = 64 * 1024;

interface BundleEntry {
  type: 'directory' | 'file' | 'symlink';
  relativePath: string;
  absolutePath: string;
}

async function* walkBundleEntries(rootDir: string, relativeDir = ''): AsyncGenerator<BundleEntry> {
  const absoluteDir = relativeDir ? path.join(rootDir, relativeDir) : rootDir;
  const entries = await readDirectoryEntries(absoluteDir);
  entries.sort((left, right) => left.name.localeCompare(right.name));

  // Prefetch sibling metadata without interleaving their DFS output.
  const useDirentType = process.platform !== 'win32';
  for (let start = 0; start < entries.length; start += READ_BATCH) {
    const batch = await Promise.all(entries.slice(start, start + READ_BATCH).map(async (entry) => {
      const relativePath = relativeDir
        ? path.join(relativeDir, entry.name).split(path.sep).join('/')
        : entry.name;
      const absolutePath = path.join(rootDir, ...relativePath.split('/'));
      let type: BundleEntry['type'] | undefined;
      if (useDirentType) {
        if (entry.isSymbolicLink()) type = 'symlink';
        else if (entry.isDirectory()) type = 'directory';
        else if (entry.isFile()) type = 'file';
      }
      if (type === undefined) {
        const stat = await fs.lstat(absolutePath);
        type = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : undefined;
      }
      return { relativePath, absolutePath, type };
    }));
    for (const { relativePath, absolutePath, type } of batch) {
      if (!type) throw new Error(`Plugin bundle contains an unsupported entry: ${absolutePath}`);
      yield { type, relativePath, absolutePath };
      if (type === 'directory') yield* walkBundleEntries(rootDir, relativePath);
    }
  }
}

interface PrefetchedEntry {
  entry: BundleEntry;
  size: number;
  bytes: Buffer;
  file?: FileHandle;
}

/** Fill at most one bounded chunk; a short result means EOF. */
async function readChunk(file: FileHandle, buffer: Buffer): Promise<number> {
  let total = 0;
  while (total < buffer.length) {
    const { bytesRead } = await file.read(buffer, total, buffer.length - total, null);
    if (!bytesRead) break;
    total += bytesRead;
  }
  return total;
}

function lengthChanged(entry: BundleEntry): Error {
  return new Error(`Plugin bundle file length changed while reading: ${entry.absolutePath}`);
}

async function prefetchEntry(entry: BundleEntry): Promise<PrefetchedEntry> {
  if (entry.type === 'symlink') {
    const bytes = Buffer.from(await fs.readlink(entry.absolutePath));
    return { entry, bytes, size: bytes.length };
  }
  if (entry.type === 'directory') return { entry, bytes: Buffer.alloc(0), size: 0 };
  const openFlags = process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number'
    ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    : 'r';
  const file = await open(entry.absolutePath, openFlags);
  let keepOpen = false;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`Plugin bundle contains an unsupported entry: ${entry.absolutePath}`);
    // Include room to detect growing small files; large files keep only one
    // chunk in memory and continue streaming in the original hash order.
    const buffer = Buffer.allocUnsafe(Math.min(stat.size + 1, FILE_CHUNK_BYTES));
    const bytesRead = await readChunk(file, buffer);
    if (bytesRead > stat.size || bytesRead < buffer.length && bytesRead !== stat.size) throw lengthChanged(entry);
    const bytes = buffer.subarray(0, bytesRead);
    keepOpen = bytesRead === buffer.length;
    return { entry, size: stat.size, bytes, ...(keepOpen ? { file } : {}) };
  } finally {
    if (!keepOpen) await file.close();
  }
}

async function hashBatch(hash: crypto.Hash, entries: readonly BundleEntry[]): Promise<void> {
  // At most READ_BATCH open files and chunks are retained. Wait for every
  // prefetch even on error so no outstanding file descriptor can escape.
  const prefetched = await Promise.allSettled(entries.map(prefetchEntry));
  try {
    for (const result of prefetched) {
      if (result.status === 'rejected') throw result.reason;
      const { entry, bytes, size, file } = result.value;
      const type = entry.type === 'directory' ? 0x44 : entry.type === 'file' ? 0x46 : 0x4c;
      const pathBytes = Buffer.from(entry.relativePath);
      hash.update(Buffer.from([type]));
      updateLength(hash, pathBytes.length);
      hash.update(pathBytes);
      updateLength(hash, size);
      hash.update(bytes);
      if (!file) continue;

      let total = bytes.length;
      // Reuse a full first chunk; Hash.update consumes its bytes synchronously.
      while (true) {
        const bytesRead = await readChunk(file, bytes);
        total += bytesRead;
        if (total > size) throw lengthChanged(entry);
        hash.update(bytes.subarray(0, bytesRead));
        if (bytesRead < bytes.length) break;
      }
      if (total !== size) throw lengthChanged(entry);
    }
  } finally {
    await Promise.all(prefetched.flatMap((result) => result.status === 'fulfilled' && result.value.file
      ? [result.value.file.close()] : []));
  }
}

function updateLength(hash: crypto.Hash, value: number): void {
  const encoded = Buffer.allocUnsafe(8);
  encoded.writeBigUInt64BE(BigInt(value));
  hash.update(encoded);
}

export async function calculatePluginBundleFingerprint(bundleRoot: string): Promise<string> {
  const rootStat = await fs.lstat(bundleRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`Plugin bundle root must be a regular directory: ${bundleRoot}`);
  }

  const hash = crypto.createHash('sha256');
  hash.update('agent-workflows-plugin-bundle\0v2\0');
  let batch: BundleEntry[] = [];
  for await (const entry of walkBundleEntries(bundleRoot)) {
    batch.push(entry);
    if (batch.length === READ_BATCH) {
      await hashBatch(hash, batch);
      batch = [];
    }
  }
  if (batch.length) await hashBatch(hash, batch);

  return `sha256:${hash.digest('hex')}`;
}
