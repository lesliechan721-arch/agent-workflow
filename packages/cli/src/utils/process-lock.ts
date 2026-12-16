import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { readWindowsNativeProcessStart } from '@lesliechan721/aw-process-runtime';
import { resolveWindowsJobHelperPath } from './process-tree.js';

const execFileAsync = promisify(execFile);
const PROCESS_INSTANCE_TOKEN = crypto.randomUUID();
const TOKEN_OWNER_FILE_PATTERN = /^owner-([0-9a-f-]{24,36})\.json$/;
const LEGACY_OWNER_FILE_NAME = 'owner.json';
const DARWIN_PS_ENV = Object.freeze({
  PATH: '/bin:/usr/bin',
  TZ: 'UTC',
  LC_ALL: 'C',
  LC_TIME: 'C',
  LANG: 'C',
});
let currentProcessStartIdentity: Promise<string> | null = null;

export interface ProcessLockOwner {
  schemaVersion: 1;
  token: string;
  pid: number;
  processStartIdentity: string;
  acquiredAt: string;
}

export interface ProcessLockLease {
  lockPath: string;
  owner: ProcessLockOwner;
  release(): Promise<void>;
}

export interface ProcessLockFileSystem {
  mkdir(targetPath: string): Promise<unknown>;
  writeFile(targetPath: string, contents: string, options: { flag: 'wx' }): Promise<unknown>;
  readFile(targetPath: string, encoding: 'utf8'): Promise<string>;
  readdir(targetPath: string): Promise<string[]>;
  lstat(targetPath: string): Promise<fs.Stats>;
  rename(sourcePath: string, targetPath: string): Promise<unknown>;
  unlink(targetPath: string): Promise<unknown>;
  rmdir(targetPath: string): Promise<unknown>;
}

export interface ProcessLockTestHooks {
  afterStagePrepared?: (stageDir: string) => Promise<void>;
  afterStaleObserve?: (ownerPath: string) => Promise<void>;
  afterReleaseOwnerUnlinked?: () => Promise<void>;
}

const defaultFileSystem: ProcessLockFileSystem = {
  mkdir: (targetPath) => fs.mkdir(targetPath),
  writeFile: (targetPath, contents, options) => fs.writeFile(targetPath, contents, options),
  readFile: (targetPath, encoding) => fs.readFile(targetPath, encoding),
  readdir: (targetPath) => fs.readdir(targetPath),
  lstat: (targetPath) => fs.lstat(targetPath),
  rename: (sourcePath, targetPath) => fs.rename(sourcePath, targetPath),
  unlink: (targetPath) => fs.unlink(targetPath),
  rmdir: (targetPath) => fs.rmdir(targetPath),
};

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

function isNotEmpty(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOTEMPTY' || code === 'EEXIST';
}

function isAlwaysRetryRenameContention(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR' || code === 'EBUSY';
}

function isPermissionRenameContention(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EPERM' || code === 'EACCES';
}

function ownerFileName(token: string): string {
  return `owner-${token}.json`;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

export async function readProcessStartIdentity(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  if (process.platform === 'linux') {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null);
    if (!stat) return null;
    const closeParen = stat.lastIndexOf(')');
    const fields = closeParen === -1 ? [] : stat.slice(closeParen + 2).split(' ');
    return fields[19] ? `linux:${fields[19]}` : null;
  }
  if (process.platform === 'darwin') {
    // Pin TZ and locale so concurrent processes with different environments observe identical lstart text.
    // lstart has second-level precision. Equality is fail-closed; ambiguity only delays recovery.
    try {
      const result = await execFileAsync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        timeout: 1_000,
        env: DARWIN_PS_ENV,
      });
      const value = String(result.stdout).trim();
      return value ? `darwin:${value}` : null;
    } catch { return null; }
  }
  if (process.platform === 'win32') {
    try {
      const helperPath = await resolveWindowsJobHelperPath();
      const value = await readWindowsNativeProcessStart(pid, { helperPath });
      return value === null ? null : `win32:${value}`;
    } catch { return null; }
  }
  return null;
}

async function currentStartIdentity(
  reader: (pid: number) => Promise<string | null>,
): Promise<string> {
  if (reader !== readProcessStartIdentity) {
    return await reader(process.pid) ?? `instance:${PROCESS_INSTANCE_TOKEN}`;
  }
  currentProcessStartIdentity ??= reader(process.pid).then((value) =>
    value ?? `instance:${PROCESS_INSTANCE_TOKEN}`);
  return currentProcessStartIdentity;
}

function isOwner(value: unknown): value is ProcessLockOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const owner = value as Record<string, unknown>;
  return owner.schemaVersion === 1
    && typeof owner.token === 'string'
    && /^[0-9a-f-]{24,36}$/.test(owner.token)
    && typeof owner.pid === 'number'
    && Number.isSafeInteger(owner.pid) && owner.pid > 0
    && typeof owner.processStartIdentity === 'string' && owner.processStartIdentity.length > 0
    && typeof owner.acquiredAt === 'string' && !Number.isNaN(Date.parse(owner.acquiredAt));
}

interface OwnerFileRead {
  raw: string;
  owner: ProcessLockOwner | null;
}

async function readOwnerFile(
  fileSystem: ProcessLockFileSystem,
  ownerPath: string,
): Promise<OwnerFileRead> {
  const raw = await fileSystem.readFile(ownerPath, 'utf8');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  return { raw, owner: isOwner(parsed) ? parsed : null };
}

async function ownerIsRecoverable(
  owner: ProcessLockOwner,
  identityReader: (pid: number) => Promise<string | null>,
): Promise<boolean> {
  if (!processIsAlive(owner.pid)) return true;
  const current = await identityReader(owner.pid);
  if (current === null || current === owner.processStartIdentity) return false;
  // An instance fallback cannot be compared with a native creation-time identity.
  if (current.startsWith('instance:') || owner.processStartIdentity.startsWith('instance:')) return false;
  const identityKind = (value: string): string | undefined => /^(win32|linux):[0-9]+$/u.exec(value)?.[1]
    ?? (/^darwin:.+$/u.test(value) ? 'darwin' : undefined);
  const kind = identityKind(current);
  return kind !== undefined && kind === identityKind(owner.processStartIdentity);
}

interface RecognizedOwnerEntry {
  filenameToken: string | null;
  ownerPath: string;
}

function assertRegularLockDirectoryStat(lockStat: fs.Stats, lockPath: string): void {
  if (lockStat.isSymbolicLink() || !lockStat.isDirectory()) {
    throw new Error(`Process lock path is not a regular directory: ${lockPath}`);
  }
}

async function tryRecoverLock(options: {
  lockPath: string;
  graceMs: number;
  fileSystem: ProcessLockFileSystem;
  identityReader: (pid: number) => Promise<string | null>;
  persistentFaultPath?: string;
  hooks?: ProcessLockTestHooks;
}): Promise<boolean> {
  if (options.persistentFaultPath) {
    try {
      await options.fileSystem.lstat(options.persistentFaultPath);
      throw new Error(`Process lock has a persistent fault marker: ${options.persistentFaultPath}`);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  const lockStat = await options.fileSystem.lstat(options.lockPath);
  assertRegularLockDirectoryStat(lockStat, options.lockPath);
  const entries = await options.fileSystem.readdir(options.lockPath);
  if (entries.length === 0) {
    // Live acquirers only publish non-empty directories via atomic rename, so an empty
    // lock directory can only come from completed release/recovery unlink or external debris.
    try {
      await options.fileSystem.rmdir(options.lockPath);
      return true;
    } catch (error) {
      if (isMissing(error)) return true;
      if (isNotEmpty(error)) return false;
      throw error;
    }
  }

  const ownerFiles: RecognizedOwnerEntry[] = [];
  for (const entry of [...entries].sort()) {
    const match = TOKEN_OWNER_FILE_PATTERN.exec(entry);
    if (match) {
      ownerFiles.push({
        filenameToken: match[1]!,
        ownerPath: path.join(options.lockPath, entry),
      });
      continue;
    }
    if (entry === LEGACY_OWNER_FILE_NAME) {
      ownerFiles.push({
        filenameToken: null,
        ownerPath: path.join(options.lockPath, entry),
      });
      continue;
    }
    return false;
  }

  const removableOwnerPaths: string[] = [];
  for (const { filenameToken, ownerPath } of ownerFiles) {
    let entryStat: fs.Stats;
    try {
      entryStat = await options.fileSystem.lstat(ownerPath);
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) return false;
    let observed: OwnerFileRead;
    try {
      observed = await readOwnerFile(options.fileSystem, ownerPath);
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    if (filenameToken !== null) {
      if (observed.owner && observed.owner.token === filenameToken) {
        if (!await ownerIsRecoverable(observed.owner, options.identityReader)) return false;
      } else if (Date.now() - Math.max(lockStat.mtimeMs, entryStat.mtimeMs) < options.graceMs) {
        return false;
      }
    } else {
      // Legacy owner.json left by a pre-upgrade CLI: fail closed if its owner is alive,
      // and gate stale/malformed recovery by graceMs so active legacy writes are not raced.
      if (observed.owner && !await ownerIsRecoverable(observed.owner, options.identityReader)) {
        return false;
      }
      if (Date.now() - Math.max(lockStat.mtimeMs, entryStat.mtimeMs) < options.graceMs) {
        return false;
      }
    }
    await options.hooks?.afterStaleObserve?.(ownerPath);
    removableOwnerPaths.push(ownerPath);
  }

  for (const ownerPath of removableOwnerPaths) {
    try {
      await options.fileSystem.unlink(ownerPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  try {
    await options.fileSystem.rmdir(options.lockPath);
    return true;
  } catch (error) {
    if (isMissing(error)) return true;
    if (isNotEmpty(error)) return false;
    throw error;
  }
}

export async function acquireProcessLock(options: {
  lockPath: string;
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onContention?: () => void;
  persistentFaultPath?: string;
  malformedOwnerGraceMs?: number;
  fileSystem?: ProcessLockFileSystem;
  processStartIdentityReader?: (pid: number) => Promise<string | null>;
  testHooks?: ProcessLockTestHooks;
}): Promise<ProcessLockLease> {
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  const identityReader = options.processStartIdentityReader ?? readProcessStartIdentity;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollMs = options.pollMs ?? 10;
  const graceMs = options.malformedOwnerGraceMs ?? 250;
  const startedAt = Date.now();
  const lockPath = path.resolve(options.lockPath);
  const lockParentDir = path.dirname(lockPath);
  if (lockPath === lockParentDir) {
    throw new Error(`Process lock path cannot be a filesystem root: ${options.lockPath}`);
  }
  const persistentFaultPath = options.persistentFaultPath
    ? path.resolve(options.persistentFaultPath)
    : undefined;

  if (
    persistentFaultPath
    && (path.dirname(persistentFaultPath) !== lockParentDir || persistentFaultPath === lockPath)
  ) {
    throw new Error('Process lock persistent fault marker must be a sibling of the lock path.');
  }

  const throwIfAborted = (): void => {
    if (!options.signal?.aborted) return;
    if (options.signal.reason instanceof Error) throw options.signal.reason;
    const error = new Error(`Process lock acquisition aborted: ${lockPath}`);
    error.name = 'AbortError';
    throw error;
  };
  let contentionReported = false;
  const waitForPoll = async (): Promise<void> => {
    throwIfAborted();
    if (!contentionReported) {
      contentionReported = true;
      try { options.onContention?.(); } catch { /* progress cannot change lock acquisition */ }
    }
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(finish, pollMs);
      const abort = (): void => {
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', abort);
        try { throwIfAborted(); } catch (error) { reject(error); }
      };
      function finish(): void {
        options.signal?.removeEventListener('abort', abort);
        resolve();
      }
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
    });
  };
  const throwIfPersistentlyFaulted = async (): Promise<void> => {
    if (!persistentFaultPath) return;
    try {
      await fileSystem.lstat(persistentFaultPath);
      throw new Error(`Process lock has a persistent fault marker: ${persistentFaultPath}`);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  };
  const assertLockPathNotNonDirectory = async (): Promise<void> => {
    let lockStat: fs.Stats;
    try {
      lockStat = await fileSystem.lstat(lockPath);
    } catch (error) {
      if (isMissing(error)) {
        throwIfAborted();
        return;
      }
      throwIfAborted();
      throw error;
    }
    throwIfAborted();
    assertRegularLockDirectoryStat(lockStat, lockPath);
  };

  throwIfAborted();
  await throwIfPersistentlyFaulted();

  const owner: ProcessLockOwner = {
    schemaVersion: 1,
    token: crypto.randomUUID(),
    pid: process.pid,
    processStartIdentity: await currentStartIdentity(identityReader),
    acquiredAt: new Date().toISOString(),
  };
  const ownerContents = `${JSON.stringify(owner, null, 2)}\n`;
  const ownerEntry = ownerFileName(owner.token);
  const stageDir = `${lockPath}.stage-${owner.token}`;
  const stageOwnerPath = path.join(stageDir, ownerEntry);

  const cleanupStageDir = async (): Promise<void> => {
    await fileSystem.unlink(stageOwnerPath).catch(() => undefined);
    await fileSystem.rmdir(stageDir).catch(() => undefined);
  };

  const createLease = (): ProcessLockLease => {
    const ownerPath = path.join(lockPath, ownerEntry);
    let released = false;
    let ownerRemoved = false;
    let releaseInFlight: Promise<void> | null = null;
    const runRelease = async (): Promise<void> => {
      if (released) return;
      if (!ownerRemoved) {
        let ownerStat: fs.Stats;
        try {
          ownerStat = await fileSystem.lstat(ownerPath);
        } catch (error) {
          if (isMissing(error)) {
            throw new Error('Process lock owner file disappeared before verified release.', {
              cause: error,
            });
          }
          throw error;
        }
        if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) {
          throw new Error('Process lock owner path is not a regular file.');
        }
        let current: OwnerFileRead;
        try {
          current = await readOwnerFile(fileSystem, ownerPath);
        } catch (error) {
          if (isMissing(error)) {
            throw new Error('Process lock owner file disappeared before verified release.', {
              cause: error,
            });
          }
          throw error;
        }
        if (
          current.owner?.token !== owner.token
          || current.owner.processStartIdentity !== owner.processStartIdentity
        ) {
          throw new Error('Process lock owner file does not match its owner token and identity.');
        }
        await fileSystem.unlink(ownerPath);
        ownerRemoved = true;
        await options.testHooks?.afterReleaseOwnerUnlinked?.();
      }
      try {
        await fileSystem.rmdir(lockPath);
      } catch (error) {
        if (!isMissing(error) && !isNotEmpty(error)) throw error;
      }
      released = true;
    };
    return {
      lockPath,
      owner,
      release() {
        if (released) return Promise.resolve();
        if (releaseInFlight) return releaseInFlight;
        const pending = runRelease().finally(() => {
          if (releaseInFlight === pending) releaseInFlight = null;
        });
        releaseInFlight = pending;
        return pending;
      },
    };
  };

  let tryPublishFirst = true;
  while (true) {
    throwIfAborted();
    await throwIfPersistentlyFaulted();

    let renameError: unknown = null;
    if (tryPublishFirst) {
      // Windows MoveFileExW(..., MOVEFILE_REPLACE_EXISTING) lets a directory rename
      // overwrite an existing regular file; fail closed before staging and before rename.
      await assertLockPathNotNonDirectory();
      let stageDirCreated = false;
      let published = false;
      try {
        await fileSystem.mkdir(stageDir);
        stageDirCreated = true;
        await fileSystem.writeFile(stageOwnerPath, ownerContents, { flag: 'wx' });
        await options.testHooks?.afterStagePrepared?.(stageDir);
        throwIfAborted();
        await assertLockPathNotNonDirectory();
        await throwIfPersistentlyFaulted();
        throwIfAborted();
        try {
          await fileSystem.rename(stageDir, lockPath);
          published = true;
        } catch (error) {
          if (!isAlwaysRetryRenameContention(error) && !isPermissionRenameContention(error)) {
            throw error;
          }
          renameError = error;
        }
      } finally {
        if (!published && stageDirCreated) {
          await cleanupStageDir();
        }
      }

      if (published) {
        return createLease();
      }
    }

    try {
      await throwIfPersistentlyFaulted();
      if (await tryRecoverLock({
        lockPath,
        graceMs,
        fileSystem,
        identityReader,
        persistentFaultPath,
        hooks: options.testHooks,
      })) {
        if (Date.now() - startedAt >= timeoutMs) {
          throw new Error(`Timed out waiting for process lock: ${lockPath}`);
        }
        tryPublishFirst = true;
        continue;
      }
      // Lock is actively held; avoid creating/holding stageDir while polling.
      tryPublishFirst = false;
    } catch (error) {
      // The observed owner can complete release between contended rename and recovery.
      // A missing lock path is normal contention progress, so retry acquisition.
      if (isMissing(error)) {
        if (
          renameError !== null
          && isPermissionRenameContention(renameError)
          && process.platform !== 'win32'
        ) {
          throw renameError;
        }
        if (Date.now() - startedAt >= timeoutMs) {
          throw new Error(`Timed out waiting for process lock: ${lockPath}`);
        }
        if (tryPublishFirst) {
          await waitForPoll();
        }
        tryPublishFirst = true;
        continue;
      }
      throw error;
    }

    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`Timed out waiting for process lock: ${lockPath}`);
    }
    await waitForPoll();
  }
}
