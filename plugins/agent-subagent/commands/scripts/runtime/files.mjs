import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { LIMITS, fail, text as validText } from './contracts.mjs';
import { assertNoReparsePath, protectPrivatePaths } from './platform.mjs';
import { safePath } from './safe-path.mjs';

export { safePath };

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function readLimited(target, maximumBytes, code = 'inputTooLarge') {
  await safePath(target);
  const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) fail('pathInvalid', 'The input is not a normal file.');
    if (stat.size > maximumBytes) fail(code, `The input exceeds the ${maximumBytes} byte limit.`);
    const chunks = [];
    let total = 0;
    while (total <= maximumBytes) {
      const buffer = Buffer.alloc(Math.min(65536, maximumBytes + 1 - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) return Buffer.concat(chunks, total);
      total += bytesRead;
      if (total > maximumBytes) fail(code, `The input exceeds the ${maximumBytes} byte limit.`);
      chunks.push(buffer.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
}

export function textFromBytes(bytes) {
  if (bytes.includes(0)) fail('binaryUnsupported', 'The input must be valid UTF-8 text without NUL.');
  try { return decoder.decode(bytes); } catch { fail('binaryUnsupported', 'The input must be valid UTF-8 text without NUL.'); }
}

export async function readInputFile(target, maximumBytes, tooLargeCode, callerCwd = process.cwd()) {
  if (typeof target !== 'string' || !target || target === '-' || target.includes('\0') || !target.isWellFormed()) fail('inputFileInvalid', 'Use a normal input file path.');
  const resolved = path.resolve(callerCwd, target);
  let handle;
  try {
    const entry = await fs.lstat(resolved);
    if (!entry.isFile() || entry.isSymbolicLink()) fail('inputFileInvalid', 'The selected input must be a normal file, without a final symbolic link.');
    handle = await fs.open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) fail('inputFileInvalid', 'The selected input must be a normal file.');
    if (stat.size > maximumBytes) fail(tooLargeCode, `The input exceeds the ${maximumBytes} byte limit.`);
    const chunks = []; let total = 0;
    for (;;) {
      const buffer = Buffer.alloc(Math.min(65536, maximumBytes + 1 - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maximumBytes) fail(tooLargeCode, `The input exceeds the ${maximumBytes} byte limit.`);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    const bytes = Buffer.concat(chunks, total);
    let text;
    try { text = decoder.decode(bytes); } catch { fail('inputFileInvalid', 'The input file must contain valid UTF-8 text.'); }
    if (text.includes('\0') || !text.trim()) fail('inputFileInvalid', 'The input file must contain nonblank text without NUL.');
    return text;
  } catch (error) {
    if (['inputFileInvalid', tooLargeCode].includes(error.code)) throw error;
    fail('inputFileReadFailed', 'The selected input file could not be read. Check its path and access permissions.');
  } finally {
    if (handle) await handle.close().catch(() => fail('inputFileReadFailed', 'The selected input file could not be closed.'));
  }
}

export async function executablePaths(command, entrypoint) {
  const resolvedCommand = await safePath(path.normalize(command), 'file', { allowExecutableSymlink: true });
  try { await fs.access(resolvedCommand, constants.X_OK); } catch { fail('executableNotRunnable', 'The registered command is not executable.'); }
  if (entrypoint !== undefined) await safePath(path.normalize(entrypoint));
  return { command: resolvedCommand, ...(entrypoint === undefined ? {} : { entrypoint: path.normalize(entrypoint) }) };
}

export async function atomicJson(target, value) {
  await atomicJsonFiles([{ target, value }]);
}

async function publishFile(temporary, target) {
  for (let attempt = 0; ; attempt++) {
    try { await fs.rename(temporary, target); return; }
    catch (error) {
      // Windows readers can briefly deny replacement. Retry the same protected
      // file, never unlink the old state or repeat a backend operation.
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
    }
  }
}

export async function unlinkFile(target) {
  for (let attempt = 0; ; attempt++) {
    try { await fs.unlink(target); return; }
    catch (error) {
      if (error.code === 'ENOENT') return;
      // Windows readers or scanners can briefly deny unlinking a delivered
      // queue/temp file. Bound retries symmetrically with publishFile.
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
    }
  }
}

export function fileFailureDiagnostic(error, directory) {
  if (!['open', 'read', 'write', 'close', 'rename', 'unlink', 'lstat', 'stat', 'scandir', 'mkdir', 'rmdir'].includes(error?.syscall)) return undefined;
  const resource = (target) => {
    if (typeof target !== 'string' || !path.isAbsolute(target)) return 'unavailable';
    const relative = path.relative(directory, target).split(path.sep).join('/');
    const temporary = /\.[a-f0-9]{16}\.tmp$/.test(relative);
    const published = temporary ? relative.slice(0, -21) : relative;
    const suffix = temporary ? '.tmp' : '';
    if (/^((owner|snapshot|binding|launch|stop|final|recovery)\.json|(draft|answer|recovered)\.md)$/.test(published)) return published + suffix;
    if (/^(outbox|events|gaps)\/[a-z0-9-]+\.json$/.test(published)) return published.split('/')[0] + '/record' + suffix;
    return 'other';
  };
  // Do not retain raw messages, stacks, filenames, or absolute paths. The fixed
  // categories are enough to identify the failed shared runtime resource.
  return JSON.stringify({ operation: 'workerFile', syscall: error.syscall,
    source: resource(error.path), destination: resource(error.dest) });
}

export async function atomicJsonFiles(entries) {
  await atomicFiles(entries.map(({ target, value }) => ({ target, content: `${JSON.stringify(value)}\n` })));
}

export async function atomicText(target, content) {
  await atomicFiles([{ target, content }]);
}

export async function atomicFiles(entries) {
  const created = [];
  try {
    for (const { target, content } of entries) {
      if (!validText(content)) fail('fileTextInvalid', 'Only valid UTF-8 text without NUL can be published.');
      const temporary = `${target}.${randomBytes(8).toString('hex')}.tmp`;
      const handle = await fs.open(temporary, 'wx', 0o600);
      created.push({ target, temporary, handle, content });
    }
    await protectPrivatePaths(created.map(({ temporary }) => ({ target: temporary, kind: 'file' })));
    for (const { handle, content } of created) {
      await handle.writeFile(content);
      await handle.close();
    }
    // Each destination becomes visible only after its complete file is ready.
    for (const { target, temporary } of created) await publishFile(temporary, target);
  } finally {
    await Promise.all(created.map(async ({ temporary, handle }) => {
      if (handle.fd !== -1) await handle.close();
      await unlinkFile(temporary);
    }));
  }
}

export async function validateOutputFilePreflight(target, callerCwd = process.cwd()) {
  if (!validText(target) || !target.trim() || target === '-' || /[\\/]+$/.test(target)) fail('outputFileInvalid', 'Use a normal output file path.');
  const resolved = path.resolve(callerCwd, target);
  let parent;
  try {
    parent = await fs.realpath(path.dirname(resolved));
    await assertNoReparsePath(parent, 'directory');
  } catch { fail('outputFileInvalid', 'The output file parent must resolve to an existing directory.'); }
  const output = path.join(parent, path.basename(resolved));
  if (output === parent || path.dirname(output) !== parent) fail('outputFileInvalid', 'Use a normal output file path.');
  const stat = await fs.lstat(output).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return output;
  if (stat.isSymbolicLink()) fail('outputFileInvalid', 'The output file cannot be a symbolic link.');
  fail('outputFileExists', 'The output path already exists. Choose a new destination.');
}

export async function writeExclusiveText(output, content) {
  if (!validText(content)) fail('fileTextInvalid', 'Only valid UTF-8 text without NUL can be published.');
  // Callers pass the canonical path returned by validateOutputFilePreflight.
  await assertNoReparsePath(path.dirname(output), 'directory');
  const handle = await fs.open(output, 'wx', 0o600).catch((error) => {
    if (error.code === 'EEXIST') fail('outputFileExists', 'The output path already exists. Choose a new destination.');
    throw error;
  });
  try {
    await protectPrivatePaths([{ target: output, kind: 'file' }]);
    await handle.writeFile(content);
    const { dev, ino } = await handle.stat({ bigint: true });
    await handle.close();
    return { path: output, dev, ino };
  } catch (error) {
    const own = await handle.stat().catch(() => null);
    await handle.close().catch(() => {});
    const current = await fs.lstat(output).catch(() => null);
    if (own && current?.isFile() && own.ino === current.ino && own.dev === current.dev) await fs.unlink(output).catch(() => {});
    throw error;
  }
}

export async function updateOwnedText(owner, content) {
  if (!validText(content)) fail('fileTextInvalid', 'Only valid UTF-8 text without NUL can be published.');
  await assertNoReparsePath(path.dirname(owner.path), 'directory');
  // Open without following links and verify the open descriptor's inode identity
  // before writing. Unlike rename(2), descriptor writes can never unlink or
  // clobber a foreign file atomically placed at owner.path by another writer.
  const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  let handle;
  try { handle = await fs.open(owner.path, flags); }
  catch { fail('outputFileChanged', 'The output file ownership changed.'); }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== owner.dev || opened.ino !== owner.ino) {
      fail('outputFileChanged', 'The output file ownership changed.');
    }
    const bytes = Buffer.from(content, 'utf8');
    await handle.truncate(0);
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, written);
      written += bytesWritten;
    }
    await handle.close();
    handle = null;
    const after = await fs.lstat(owner.path, { bigint: true }).catch(() => null);
    if (!after?.isFile() || after.dev !== owner.dev || after.ino !== owner.ino) {
      fail('outputFileChanged', 'The output file ownership changed.');
    }
    return owner;
  } finally {
    if (handle && handle.fd !== -1) await handle.close().catch(() => {});
  }
}

export async function readUtf8Slice(filePath, offset = 0, limit = LIMITS.outputBytes) {
  if (!Number.isSafeInteger(offset) || offset < 0) fail('offsetInvalid', 'The offset must be a nonnegative integer.');
  if (!Number.isSafeInteger(limit) || limit < 0) fail('limitInvalid', 'The byte limit is out of range.');
  await assertNoReparsePath(filePath);
  const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) fail('pathInvalid', 'The input is not a normal file.');
    const totalBytes = stat.size;
    if (offset > totalBytes) fail('offsetInvalid', 'The offset exceeds the file length.');
    const length = Math.min(limit, totalBytes - offset);
    const buffer = Buffer.alloc(Math.min(length + 1, totalBytes - offset));
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await handle.read(buffer, count, buffer.length - count, offset + count);
      if (!bytesRead) fail('fileChanged', 'The text file changed while it was read.');
      count += bytesRead;
    }
    const continuation = (byte) => (byte & 0xc0) === 0x80;
    if (count && continuation(buffer[0])) fail('offsetInvalid', 'The offset falls within a UTF-8 character.');
    let end = length;
    if (length < count && continuation(buffer[length])) {
      while (end > 0 && continuation(buffer[end])) end--;
      if (limit > 0 && end === 0) fail('limitInvalid', 'The byte limit is smaller than the next UTF-8 character.');
    }
    const endOffset = offset + end;
    return { text: textFromBytes(buffer.subarray(0, end)), offset, endOffset, nextOffset: endOffset, totalBytes, eof: endOffset === totalBytes };
  } finally { await handle.close(); }
}

export async function readJson(target, maximumBytes = LIMITS.resultBytes) {
  const bytes = await readLimited(target, maximumBytes);
  try { return JSON.parse(textFromBytes(bytes)); } catch (error) {
    if (error?.code) throw error;
    fail('jsonInvalid', 'A runtime JSON resource is invalid.', ['sync', 'reinstall']);
  }
}
