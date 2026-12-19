import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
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
  onContention?: (lockPath: string) => Promise<void> | void;
  afterStaleObserve?: (ownerPath: string) => Promise<void>;
  afterReleaseOwnerUnlinked?: () => Promise<void>;
}

let processLockTestHooks: ProcessLockTestHooks | undefined;

export function setProcessLockTestHooksForTests(
  hooks: ProcessLockTestHooks | undefined,
): void {
  processLockTestHooks = hooks;
}

const defaultFileSystem: ProcessLockFileSystem = {
  mkdir: (targetPath) => fs.mkdir(targetPath),
  writeFile: (targetPath, contents, options) => fs.writeFile(targetPath, contents, options),
  readFile: (targetPath, encoding) => fs.readFile(targetPath, encoding),
  readdir: (targetPath) => fs.readdir(targetPath),
  lstat: (targetPath) => fs.lstat(targetPath),
  // Bypass fs-extra/graceful-fs rename so Windows lock publication never enters
  // graceful-fs's 60-second implicit retry loop or symlink-following fs.stat fallback.
  rename: (sourcePath, targetPath) => fsPromises.rename(sourcePath, targetPath),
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

const MAX_TRANSIENT_RECOVERY_RETRIES = 8;
const STAGE_CLEANUP_RETRY_DELAYS_MS = [5, 15, 30] as const;

function isPermissionRenameContention(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EPERM' || code === 'EACCES';
}

function isTransientRecoveryContention(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EBUSY' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'));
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

type LockRecoveryOutcome =
  | { kind: 'recovered' }
  | { kind: 'busy' }
  | { kind: 'missing' }
  | { kind: 'transient'; error: unknown };

async function tryRecoverLock(options: {
  lockPath: string;
  graceMs: number;
  fileSystem: ProcessLockFileSystem;
  identityReader: (pid: number) => Promise<string | null>;
  persistentFaultPath?: string;
  hooks?: ProcessLockTestHooks;
}): Promise<LockRecoveryOutcome> {
  if (options.persistentFaultPath) {
    try {
      await options.fileSystem.lstat(options.persistentFaultPath);
      throw new Error(`Process lock has a persistent fault marker: ${options.persistentFaultPath}`);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  try {
    const lockStat = await options.fileSystem.lstat(options.lockPath);
    assertRegularLockDirectoryStat(lockStat, options.lockPath);
    const entries = await options.fileSystem.readdir(options.lockPath);
    if (entries.length === 0) {
      // Live acquirers only publish non-empty directories via atomic rename, so an empty
      // lock directory can only come from completed release/recovery unlink or external debris.
      try {
        await options.fileSystem.rmdir(options.lockPath);
        return { kind: 'recovered' };
      } catch (error) {
        if (isMissing(error)) return { kind: 'recovered' };
        if (isNotEmpty(error)) return { kind: 'busy' };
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
      return { kind: 'busy' };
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
      if (entryStat.isSymbolicLink() || !entryStat.isFile()) return { kind: 'busy' };
      let observed: OwnerFileRead;
      try {
        observed = await readOwnerFile(options.fileSystem, ownerPath);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      if (filenameToken !== null) {
        if (observed.owner && observed.owner.token === filenameToken) {
          if (!await ownerIsRecoverable(observed.owner, options.identityReader)) return { kind: 'busy' };
        } else if (Date.now() - Math.max(lockStat.mtimeMs, entryStat.mtimeMs) < options.graceMs) {
          return { kind: 'busy' };
        }
      } else {
        // Legacy owner.json left by a pre-upgrade CLI: fail closed if its owner is alive,
        // and gate stale/malformed recovery by graceMs so active legacy writes are not raced.
        if (observed.owner && !await ownerIsRecoverable(observed.owner, options.identityReader)) {
          return { kind: 'busy' };
        }
        if (Date.now() - Math.max(lockStat.mtimeMs, entryStat.mtimeMs) < options.graceMs) {
          return { kind: 'busy' };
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
      return { kind: 'recovered' };
    } catch (error) {
      if (isMissing(error)) return { kind: 'recovered' };
      if (isNotEmpty(error)) return { kind: 'busy' };
      throw error;
    }
  } catch (error) {
    if (isMissing(error)) return { kind: 'missing' };
    if (isTransientRecoveryContention(error)) return { kind: 'transient', error };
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
  const testHooks: ProcessLockTestHooks | undefined =
    options.testHooks || processLockTestHooks
      ? { ...processLockTestHooks, ...options.testHooks }
      : undefined;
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
      await testHooks?.onContention?.(lockPath);
      throwIfAborted();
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
  const pendingStageDirs: string[] = [];

  const cleanupStageDir = async (dir: string): Promise<boolean> => {
    const ownerFile = path.join(dir, ownerEntry);
    let unlinked = false;
    for (let attempt = 0; attempt <= STAGE_CLEANUP_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        await fileSystem.unlink(ownerFile);
        unlinked = true;
        break;
      } catch (error) {
        if (isMissing(error)) {
          unlinked = true;
          break;
        }
        const delayMs = STAGE_CLEANUP_RETRY_DELAYS_MS[attempt];
        if (!isTransientRecoveryContention(error) || delayMs === undefined) return false;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (!unlinked) return false;
    for (let attempt = 0; attempt <= STAGE_CLEANUP_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        await fileSystem.rmdir(dir);
        return true;
      } catch (error) {
        if (isMissing(error)) return true;
        const delayMs = STAGE_CLEANUP_RETRY_DELAYS_MS[attempt];
        if (
          (!isTransientRecoveryContention(error) && !(process.platform === 'win32' && isNotEmpty(error)))
          || delayMs === undefined
        ) {
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return false;
  };

  const flushPendingStageDirs = async (): Promise<void> => {
    for (let i = pendingStageDirs.length - 1; i >= 0; i -= 1) {
      if (await cleanupStageDir(pendingStageDirs[i]!)) {
        pendingStageDirs.splice(i, 1);
      }
    }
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
        await testHooks?.afterReleaseOwnerUnlinked?.();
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

  let stageAttempt = 0;
  let tryPublishFirst = true;
  let transientRecoveryErrors = 0;
  try {
    while (true) {
      throwIfAborted();
      await throwIfPersistentlyFaulted();

      let renameError: unknown = null;
      if (tryPublishFirst) {
        // Windows MoveFileExW(..., MOVEFILE_REPLACE_EXISTING) lets a directory rename
        // overwrite an existing regular file; fail closed before staging and before rename.
        let canStage = true;
        try {
          await assertLockPathNotNonDirectory();
        } catch (error) {
          throwIfAborted();
          if (!isTransientRecoveryContention(error)) throw error;
          canStage = false;
          renameError = error;
        }
        if (canStage) {
          const attemptIndex = stageAttempt;
          stageAttempt += 1;
          const stageDir = attemptIndex === 0
            ? `${lockPath}.stage-${owner.token}`
            : `${lockPath}.stage-${owner.token}-${attemptIndex}`;
          const stageOwnerPath = path.join(stageDir, ownerEntry);
          let stageDirCreated = false;
          let published = false;
          try {
            await fileSystem.mkdir(stageDir);
            stageDirCreated = true;
            await fileSystem.writeFile(stageOwnerPath, ownerContents, { flag: 'wx' });
            await testHooks?.afterStagePrepared?.(stageDir);
            throwIfAborted();
            let canRename = true;
            try {
              await assertLockPathNotNonDirectory();
            } catch (error) {
              throwIfAborted();
              if (!isTransientRecoveryContention(error)) throw error;
              canRename = false;
              renameError = error;
            }
            if (canRename) {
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
            }
          } finally {
            if (!published && stageDirCreated && !await cleanupStageDir(stageDir)) {
              pendingStageDirs.push(stageDir);
            }
          }

          if (published) {
            return createLease();
          }
        }
      }

      throwIfAborted();
      await throwIfPersistentlyFaulted();
      const recovery = await tryRecoverLock({
        lockPath,
        graceMs,
        fileSystem,
        identityReader,
        persistentFaultPath,
        hooks: testHooks,
      });
      throwIfAborted();
      if (recovery.kind === 'recovered') {
        transientRecoveryErrors = 0;
        if (Date.now() - startedAt >= timeoutMs) {
          throw new Error(`Timed out waiting for process lock: ${lockPath}`);
        }
        tryPublishFirst = true;
        continue;
      }
      if (recovery.kind === 'missing') {
        // The observed owner can complete release between contended rename and recovery.
        // A missing lock path is normal contention progress, so retry acquisition.
        if (renameError !== null && isPermissionRenameContention(renameError)) {
          if (
            process.platform !== 'win32'
            || ++transientRecoveryErrors > MAX_TRANSIENT_RECOVERY_RETRIES
          ) {
            throw renameError;
          }
        } else {
          transientRecoveryErrors = 0;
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
      if (recovery.kind === 'transient') {
        transientRecoveryErrors += 1;
        if (transientRecoveryErrors > MAX_TRANSIENT_RECOVERY_RETRIES) {
          throw recovery.error;
        }
        // Re-observe after transient Windows delete-pending / handle contention settles.
        tryPublishFirst = false;
      } else {
        transientRecoveryErrors = 0;
        // Lock is actively held; avoid creating/holding stageDir while polling.
        tryPublishFirst = false;
      }

      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Timed out waiting for process lock: ${lockPath}`);
      }
      await waitForPoll();
    }
  } finally {
    await flushPendingStageDirs();
  }
}
