import { execFile } from 'node:child_process';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';

import {
  acquireProcessLock,
  readProcessStartIdentity,
  setProcessLockTestHooksForTests,
  type ProcessLockFileSystem,
} from '../../src/utils/process-lock.js';
import { resetSourceStateForTests } from '../setup/reset-source-state.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const execFileAsync = promisify(execFile);
const IS_WINDOWS = process.platform === 'win32';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
}

function lockPath(name: string): string {
  return path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, `${name}.lock`);
}

function ownerPathFor(target: string, token: string): string {
  return path.join(target, `owner-${token}.json`);
}

function realFileSystem(overrides: Partial<ProcessLockFileSystem> = {}): ProcessLockFileSystem {
  return {
    mkdir: (targetPath) => fs.mkdir(targetPath),
    writeFile: (targetPath, contents, options) => fs.writeFile(targetPath, contents, options),
    readFile: (targetPath, encoding) => fs.readFile(targetPath, encoding),
    readdir: (targetPath) => fs.readdir(targetPath),
    lstat: (targetPath) => fs.lstat(targetPath),
    rename: (sourcePath, targetPath) => fsPromises.rename(sourcePath, targetPath),
    unlink: (targetPath) => fs.unlink(targetPath),
    rmdir: (targetPath) => fs.rmdir(targetPath),
    ...overrides,
  };
}

describe('process lock lease', () => {
  it('reports contention once, and only when acquisition actually waits', async () => {
    const target = lockPath('contention-progress');
    let contentionCount = 0;
    const onContention = () => { contentionCount += 1; };
    const owner = await acquireProcessLock({ lockPath: target, onContention });
    expect(contentionCount).toBe(0);
    try {
      await expect(acquireProcessLock({
        lockPath: target,
        timeoutMs: IS_WINDOWS ? 1_500 : 40,
        pollMs: IS_WINDOWS ? 50 : 1,
        onContention,
      })).rejects.toThrow('Timed out waiting for process lock');
      expect(contentionCount).toBe(1);
    } finally {
      await owner.release();
    }
    const next = await acquireProcessLock({ lockPath: target, onContention });
    try {
      expect(contentionCount).toBe(1);
    } finally {
      await next.release();
    }
  });

  it('stops a lock contender when its AbortSignal fires and cleans up its stage dir', async () => {
    const target = lockPath('abort-contender');
    const owner = await acquireProcessLock({ lockPath: target });
    const controller = new AbortController();
    const reason = new Error('lock deadline reached');
    const startedAt = Date.now();
    const contender = acquireProcessLock({
      lockPath: target,
      timeoutMs: 10_000,
      pollMs: 10,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(reason), 20);

    await expect(contender).rejects.toBe(reason);
    expect(Date.now() - startedAt).toBeLessThan(IS_WINDOWS ? 4_000 : 1_000);
    expect((await fs.readdir(path.dirname(target))).some(
      (entry) => entry.startsWith(`${path.basename(target)}.stage-`),
    )).toBe(false);
    await owner.release();
  });

  it('retries when the observed owner releases before recovery lstat', async () => {
    const target = lockPath('release-before-lstat');
    const owner = await acquireProcessLock({ lockPath: target });
    let renameAttempted = false;
    let intercepted = false;
    const contender = await acquireProcessLock({
      lockPath: target,
      pollMs: 1,
      timeoutMs: IS_WINDOWS ? 2_000 : 100,
      fileSystem: realFileSystem({
        async rename(sourcePath, targetPath) {
          if (targetPath === target) renameAttempted = true;
          return fsPromises.rename(sourcePath, targetPath);
        },
        async lstat(targetPath) {
          if (renameAttempted && !intercepted && targetPath === target) {
            intercepted = true;
            await owner.release();
            const error = new Error('lock disappeared after contended rename') as NodeJS.ErrnoException;
            error.code = 'ENOENT';
            throw error;
          }
          return fs.lstat(targetPath);
        },
      }),
    });

    expect(renameAttempted).toBe(true);
    expect(intercepted).toBe(true);
    expect(contender.owner.token).not.toBe(owner.owner.token);
    await contender.release();
  });

  it('still times out when contended rename and recovery ENOENT repeat', async () => {
    const target = lockPath('repeated-missing-recovery');
    const fileSystem = realFileSystem({
      async rename() {
        const error = new Error('simulated existing lock') as NodeJS.ErrnoException;
        error.code = 'ENOTEMPTY';
        throw error;
      },
      async lstat() {
        const error = new Error('simulated missing lock') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      },
    });

    await expect(acquireProcessLock({
      lockPath: target,
      fileSystem,
      timeoutMs: IS_WINDOWS ? 150 : 20,
      pollMs: 1,
    })).rejects.toThrow('Timed out waiting for process lock');
    expect((await fs.readdir(path.dirname(target))).some(
      (entry) => entry.startsWith(`${path.basename(target)}.stage-`),
    )).toBe(false);
  });

  it('recovers an empty lock directory on both direct rename and Windows-like EEXIST contention', async () => {
    const directTarget = lockPath('empty-dir-direct');
    await execFileAsync(process.execPath, [
      '-e',
      'require("node:fs").mkdirSync(process.argv[1])',
      directTarget,
    ]);
    const directLease = await acquireProcessLock({
      lockPath: directTarget,
      pollMs: 1,
    });
    expect(directLease.owner.pid).toBe(process.pid);
    expect(directLease.owner.processStartIdentity.length).toBeGreaterThan(0);
    expect(Date.parse(directLease.owner.acquiredAt)).not.toBeNaN();
    await directLease.release();

    const contendedTarget = lockPath('empty-dir-windows-style');
    await fs.mkdir(contendedTarget);
    let rejectFirstRenameOnEmptyDir = true;
    const contendedLease = await acquireProcessLock({
      lockPath: contendedTarget,
      pollMs: 1,
      fileSystem: realFileSystem({
        async rename(sourcePath, targetPath) {
          if (rejectFirstRenameOnEmptyDir && targetPath === contendedTarget) {
            rejectFirstRenameOnEmptyDir = false;
            const error = new Error('simulated windows rename onto empty dir') as NodeJS.ErrnoException;
            error.code = 'EEXIST';
            throw error;
          }
          await fsPromises.rename(sourcePath, targetPath);
        },
      }),
    });
    expect(rejectFirstRenameOnEmptyDir).toBe(false);
    await contendedLease.release();
  });

  it('recovers malformed or token-mismatched owner files only after grace and rejects non-positive PIDs', async () => {
    const token = '00000000-0000-0000-0000-000000000000';
    for (const [name, contents] of [
      ['malformed', '{broken'],
      ['negative-pid', JSON.stringify({
        schemaVersion: 1,
        token,
        pid: -1,
        processStartIdentity: 'invalid',
        acquiredAt: new Date().toISOString(),
      })],
      ['token-mismatch', JSON.stringify({
        schemaVersion: 1,
        token: '11111111-1111-1111-1111-111111111111',
        pid: process.pid,
        processStartIdentity: 'win32:638000000000000001',
        acquiredAt: new Date().toISOString(),
      })],
    ] as const) {
      const target = lockPath(name);
      const ownerPath = ownerPathFor(target, token);
      await fs.outputFile(ownerPath, contents);

      await expect(acquireProcessLock({
        lockPath: target,
        malformedOwnerGraceMs: 5_000,
        timeoutMs: IS_WINDOWS ? 120 : 25,
        pollMs: 2,
      })).rejects.toThrow('Timed out waiting for process lock');
      await expect(fs.pathExists(ownerPath)).resolves.toBe(true);

      const old = new Date(Date.now() - 2_000);
      await fs.utimes(ownerPath, old, old);
      await fs.utimes(target, old, old);
      const lease = await acquireProcessLock({
        lockPath: target,
        malformedOwnerGraceMs: 1,
        pollMs: 1,
      });
      await lease.release();
    }
  });

  it('detects PID reuse through process start identity', async () => {
    const target = lockPath('pid-reuse');
    const token = '00000000-0000-0000-0000-000000000000';
    await fs.outputJson(ownerPathFor(target, token), {
      schemaVersion: 1,
      token,
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    const lease = await acquireProcessLock({
      lockPath: target,
      pollMs: 1,
      processStartIdentityReader: async () => 'win32:638000000000000002',
    });
    expect(lease.owner.processStartIdentity).toBe('win32:638000000000000002');
    await lease.release();
  });

  it.each([
    ['instance:00000000-0000-0000-0000-000000000000', 'win32:638000000000000001'],
    ['win32:638000000000000001', 'instance:00000000-0000-0000-0000-000000000000'],
    ['win32:638000000000000001', null],
    ['win32:638000000000000001', 'linux:123'],
  ])('keeps a live owner when its identity cannot be compared (%s)', async (saved, current) => {
    const target = lockPath(`incomparable-${saved.split(':')[0]}-${current?.split(':')[0] ?? 'unknown'}`);
    const token = '00000000-0000-0000-0000-000000000000';
    const owner = {
      schemaVersion: 1,
      token,
      pid: process.pid,
      processStartIdentity: saved,
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    };
    const ownerPath = ownerPathFor(target, token);
    await fs.outputJson(ownerPath, owner);
    const old = new Date(Date.now() - 2_000);
    await fs.utimes(ownerPath, old, old);
    await fs.utimes(target, old, old);

    await expect(acquireProcessLock({
      lockPath: target,
      processStartIdentityReader: async () => current,
      timeoutMs: IS_WINDOWS ? 100 : 15,
      pollMs: 1,
    })).rejects.toThrow('Timed out waiting for process lock');
    expect(await fs.readJson(ownerPath)).toEqual(owner);
  });

  it('recovers an instance owner after its process has exited', async () => {
    let exitedPid: number | undefined;
    await new Promise<void>((resolve, reject) => {
      const child = execFile(process.execPath, ['-e', ''], (error) => error ? reject(error) : resolve());
      exitedPid = child.pid;
    });
    expect(exitedPid).toBeDefined();
    const target = lockPath('exited-instance');
    const token = '00000000-0000-0000-0000-000000000000';
    await fs.outputJson(ownerPathFor(target, token), {
      schemaVersion: 1,
      token,
      pid: exitedPid,
      processStartIdentity: 'instance:00000000-0000-0000-0000-000000000000',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    const lease = await acquireProcessLock({
      lockPath: target,
      processStartIdentityReader: async () => null,
      timeoutMs: IS_WINDOWS ? 2_000 : 100,
      pollMs: 1,
    });
    expect(lease.owner.pid).toBe(process.pid);
    await lease.release();
  });

  it('keeps release unlink and rmdir failures retryable and verifies owner identity', async () => {
    const unlinkTarget = lockPath('release-unlink-retry');
    let failUnlink = true;
    const unlinkFs = realFileSystem({
      async unlink(targetPath) {
        if (failUnlink && path.dirname(targetPath) === unlinkTarget) {
          failUnlink = false;
          throw new Error('simulated release unlink failure');
        }
        await fs.unlink(targetPath);
      },
    });
    const unlinkLease = await acquireProcessLock({ lockPath: unlinkTarget, fileSystem: unlinkFs });
    await expect(unlinkLease.release()).rejects.toThrow('simulated release unlink failure');
    await expect(unlinkLease.release()).resolves.toBeUndefined();
    await expect(fs.pathExists(unlinkTarget)).resolves.toBe(false);

    const rmdirTarget = lockPath('release-rmdir-retry');
    let failRmdir = true;
    const rmdirFs = realFileSystem({
      async rmdir(targetPath) {
        if (failRmdir && targetPath === rmdirTarget) {
          failRmdir = false;
          const error = new Error('simulated release rmdir EBUSY') as NodeJS.ErrnoException;
          error.code = 'EBUSY';
          throw error;
        }
        await fs.rmdir(targetPath);
      },
    });
    const rmdirLease = await acquireProcessLock({ lockPath: rmdirTarget, fileSystem: rmdirFs });
    await expect(rmdirLease.release()).rejects.toThrow('simulated release rmdir EBUSY');
    await expect(rmdirLease.release()).resolves.toBeUndefined();
    await expect(fs.pathExists(rmdirTarget)).resolves.toBe(false);

    const tamperedTarget = lockPath('release-tampered-owner');
    const owned = await acquireProcessLock({ lockPath: tamperedTarget });
    const ownedPath = ownerPathFor(tamperedTarget, owned.owner.token);
    await fs.writeJson(ownedPath, {
      ...owned.owner,
      token: '00000000-0000-0000-0000-000000000000',
    });
    await expect(owned.release()).rejects.toThrow('does not match its owner token');
    await expect(fs.pathExists(ownedPath)).resolves.toBe(true);

    const disappearedTarget = lockPath('release-disappeared-owner');
    const disappeared = await acquireProcessLock({ lockPath: disappearedTarget });
    await fs.unlink(ownerPathFor(disappearedTarget, disappeared.owner.token));
    await expect(disappeared.release()).rejects.toThrow('disappeared before verified release');
  });

  it('cleans its private staging directory when stage owner write fails partway', async () => {
    const target = lockPath('partial-stage-write');
    let failWrite = true;
    const fileSystem = realFileSystem({
      async writeFile(targetPath, contents, options) {
        if (failWrite) {
          failWrite = false;
          await fs.writeFile(targetPath, contents.slice(0, 8), options);
          const error = new Error('simulated partial stage write') as NodeJS.ErrnoException;
          error.code = 'EIO';
          throw error;
        }
        await fs.writeFile(targetPath, contents, options);
      },
    });
    await expect(acquireProcessLock({ lockPath: target, fileSystem }))
      .rejects.toThrow('simulated partial stage write');
    expect((await fs.readdir(path.dirname(target))).some(
      (entry) => entry.startsWith(`${path.basename(target)}.stage-`),
    )).toBe(false);
    await expect(fs.pathExists(target)).resolves.toBe(false);
    const lease = await acquireProcessLock({ lockPath: target, fileSystem });
    await lease.release();
  });

  it('fails closed on non-directory lock paths, symlink owner entries, and foreign files', async () => {
    const fileTarget = lockPath('regular-file-lock');
    await fs.writeFile(fileTarget, 'not a lock directory\n');
    await expect(acquireProcessLock({ lockPath: fileTarget, pollMs: 1 }))
      .rejects.toThrow('Process lock path is not a regular directory');
    await expect(fs.readFile(fileTarget, 'utf8')).resolves.toBe('not a lock directory\n');
    expect((await fs.readdir(path.dirname(fileTarget))).some(
      (entry) => entry.startsWith(`${path.basename(fileTarget)}.stage-`),
    )).toBe(false);

    const windowsReplaceFileFs = realFileSystem({
      async rename(sourcePath, targetPath) {
        const src = await fs.lstat(sourcePath).catch(() => null);
        const dst = await fs.lstat(targetPath).catch(() => null);
        if (src?.isDirectory() && dst && (dst.isSymbolicLink() || !dst.isDirectory())) {
          await fs.unlink(targetPath);
        }
        return fsPromises.rename(sourcePath, targetPath);
      },
    });
    await expect(acquireProcessLock({
      lockPath: fileTarget,
      pollMs: 1,
      fileSystem: windowsReplaceFileFs,
    })).rejects.toThrow('Process lock path is not a regular directory');
    await expect(fs.readFile(fileTarget, 'utf8')).resolves.toBe('not a lock directory\n');
    expect((await fs.readdir(path.dirname(fileTarget))).some(
      (entry) => entry.startsWith(`${path.basename(fileTarget)}.stage-`),
    )).toBe(false);

    const midStageFileTarget = lockPath('mid-stage-regular-file-lock');
    await expect(acquireProcessLock({
      lockPath: midStageFileTarget,
      pollMs: 1,
      fileSystem: windowsReplaceFileFs,
      testHooks: {
        async afterStagePrepared() {
          await fs.writeFile(midStageFileTarget, 'appeared during staging\n');
        },
      },
    })).rejects.toThrow('Process lock path is not a regular directory');
    await expect(fs.readFile(midStageFileTarget, 'utf8')).resolves.toBe('appeared during staging\n');
    expect((await fs.readdir(path.dirname(midStageFileTarget))).some(
      (entry) => entry.startsWith(`${path.basename(midStageFileTarget)}.stage-`),
    )).toBe(false);

    const outsideDir = lockPath('symlink-lock-outside');
    const symlinkLockTarget = lockPath('symlink-lock-path');
    await fs.ensureDir(outsideDir);
    await fs.symlink(outsideDir, symlinkLockTarget, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(acquireProcessLock({
      lockPath: symlinkLockTarget,
      pollMs: 1,
      fileSystem: windowsReplaceFileFs,
    })).rejects.toThrow('Process lock path is not a regular directory');
    expect(await fs.realpath(symlinkLockTarget)).toBe(await fs.realpath(outsideDir));
    expect(await fs.readdir(outsideDir)).toEqual([]);
    expect((await fs.readdir(path.dirname(symlinkLockTarget))).some(
      (entry) => entry.startsWith(`${path.basename(symlinkLockTarget)}.stage-`),
    )).toBe(false);

    const abortedNonDirTarget = lockPath('aborted-non-dir-lock');
    await fs.writeFile(abortedNonDirTarget, 'foreign\n');
    const abortController = new AbortController();
    const abortReason = new Error('cancelled during pre-check');
    await expect(acquireProcessLock({
      lockPath: abortedNonDirTarget,
      signal: abortController.signal,
      fileSystem: realFileSystem({
        async lstat(targetPath) {
          const stat = await fs.lstat(targetPath);
          if (targetPath === abortedNonDirTarget) abortController.abort(abortReason);
          return stat;
        },
      }),
    })).rejects.toBe(abortReason);
    await expect(fs.readFile(abortedNonDirTarget, 'utf8')).resolves.toBe('foreign\n');

    const faultDuringPrecheckTarget = lockPath('fault-during-precheck');
    const faultDuringPrecheckMarker = `${faultDuringPrecheckTarget}.fault`;
    let stagedBeforeFault = false;
    let renameCalledAfterFault = false;
    await expect(acquireProcessLock({
      lockPath: faultDuringPrecheckTarget,
      persistentFaultPath: faultDuringPrecheckMarker,
      testHooks: {
        async afterStagePrepared() {
          stagedBeforeFault = true;
        },
      },
      fileSystem: realFileSystem({
        async lstat(targetPath) {
          if (stagedBeforeFault && targetPath === faultDuringPrecheckTarget) {
            await fs.writeFile(faultDuringPrecheckMarker, 'fault\n');
          }
          return fs.lstat(targetPath);
        },
        async rename(sourcePath, targetPath) {
          renameCalledAfterFault = true;
          return fsPromises.rename(sourcePath, targetPath);
        },
      }),
    })).rejects.toThrow('Process lock has a persistent fault marker');
    expect(renameCalledAfterFault).toBe(false);
    expect((await fs.readdir(path.dirname(faultDuringPrecheckTarget))).some(
      (entry) => entry.startsWith(`${path.basename(faultDuringPrecheckTarget)}.stage-`),
    )).toBe(false);

    const foreignTarget = lockPath('foreign-entry-lock');
    const deadToken = '00000000-0000-0000-0000-000000000000';
    const foreignPath = path.join(foreignTarget, 'unexpected-entry');
    await fs.outputJson(ownerPathFor(foreignTarget, deadToken), {
      schemaVersion: 1,
      token: deadToken,
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    await fs.writeFile(foreignPath, 'unexpected\n');
    await expect(acquireProcessLock({
      lockPath: foreignTarget,
      timeoutMs: IS_WINDOWS ? 120 : 25,
      pollMs: 2,
      processStartIdentityReader: async () => 'win32:638000000000000002',
    })).rejects.toThrow('Timed out waiting for process lock');
    await expect(fs.readFile(foreignPath, 'utf8')).resolves.toBe('unexpected\n');
    await expect(fs.pathExists(ownerPathFor(foreignTarget, deadToken))).resolves.toBe(true);

    await fs.remove(foreignPath);
    const recovered = await acquireProcessLock({
      lockPath: foreignTarget,
      timeoutMs: IS_WINDOWS ? 2_000 : 100,
      pollMs: 2,
      processStartIdentityReader: async () => 'win32:638000000000000002',
    });
    await recovered.release();

    if (process.platform !== 'win32') {
      const symlinkTarget = lockPath('symlink-owner-entry');
      const externalFile = path.join(path.dirname(symlinkTarget), 'external-secret.json');
      await fs.ensureDir(symlinkTarget);
      await fs.writeFile(externalFile, '{broken');
      await fs.symlink(externalFile, ownerPathFor(symlinkTarget, deadToken));
      await expect(acquireProcessLock({
        lockPath: symlinkTarget,
        malformedOwnerGraceMs: 1,
        timeoutMs: 25,
        pollMs: 2,
      })).rejects.toThrow('Timed out waiting for process lock');
      await expect(fs.readFile(externalFile, 'utf8')).resolves.toBe('{broken');
    }
  });

  it('recovers through Windows-style EPERM rename contention and fails fast on POSIX EACCES without lock dir', async () => {
    const contendedTarget = lockPath('windows-eperm-contention');
    const deadToken = '00000000-0000-0000-0000-000000000000';
    await fs.outputJson(ownerPathFor(contendedTarget, deadToken), {
      schemaVersion: 1,
      token: deadToken,
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    let injectedEperm = false;
    const lease = await acquireProcessLock({
      lockPath: contendedTarget,
      pollMs: 1,
      processStartIdentityReader: async () => 'win32:638000000000000002',
      fileSystem: realFileSystem({
        async rename(sourcePath, targetPath) {
          if (!injectedEperm && targetPath === contendedTarget) {
            injectedEperm = true;
            const error = new Error('simulated windows EPERM rename contention') as NodeJS.ErrnoException;
            error.code = 'EPERM';
            throw error;
          }
          await fsPromises.rename(sourcePath, targetPath);
        },
      }),
    });
    expect(injectedEperm).toBe(true);
    await lease.release();

    if (process.platform !== 'win32') {
      const missingTarget = lockPath('posix-eacces-no-target');
      const startedAt = Date.now();
      await expect(acquireProcessLock({
        lockPath: missingTarget,
        timeoutMs: 5_000,
        pollMs: 10,
        fileSystem: realFileSystem({
          async rename() {
            const error = new Error('simulated real EACCES') as NodeJS.ErrnoException;
            error.code = 'EACCES';
            throw error;
          },
        }),
      })).rejects.toThrow('simulated real EACCES');
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect((await fs.readdir(path.dirname(missingTarget))).some(
        (entry) => entry.startsWith(`${path.basename(missingTarget)}.stage-`),
      )).toBe(false);
    }
  });

  it('recovers through Windows transient EPERM/EBUSY lock contention while persistent, POSIX, or fault-marker errors fail fast', async () => {
    const withPlatform = async <T>(platform: NodeJS.Platform, action: () => Promise<T>): Promise<T> => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        return await action();
      } finally {
        if (original) Object.defineProperty(process, 'platform', original);
      }
    };
    const errnoError = (code: string, message: string): NodeJS.ErrnoException => {
      const error = new Error(message) as NodeJS.ErrnoException;
      error.code = code;
      return error;
    };

    const target = lockPath('windows-transient-recovery');
    const deadToken = '00000000-0000-0000-0000-000000000001';
    const staleOwnerPath = ownerPathFor(target, deadToken);
    await fs.outputJson(staleOwnerPath, {
      schemaVersion: 1,
      token: deadToken,
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });

    const fired = {
      prePublishLstat: false,
      preRenameLstat: false,
      readdir: false,
      ownerLstat: false,
      readFile: false,
      unlink: false,
      rmdir: false,
    };
    let stagePrepared = false;
    const lease = await withPlatform('win32', () => acquireProcessLock({
      lockPath: target,
      pollMs: 1,
      timeoutMs: IS_WINDOWS ? 5_000 : 2_000,
      processStartIdentityReader: async () => 'win32:638000000000000002',
      testHooks: {
        async afterStagePrepared() {
          stagePrepared = true;
        },
      },
      fileSystem: realFileSystem({
        async lstat(targetPath) {
          if (!fired.prePublishLstat && targetPath === target) {
            fired.prePublishLstat = true;
            throw errnoError('EPERM', 'simulated windows delete-pending lock lstat');
          }
          if (stagePrepared && !fired.preRenameLstat && targetPath === target) {
            fired.preRenameLstat = true;
            throw errnoError('EPERM', 'simulated windows delete-pending pre-rename lstat');
          }
          if (!fired.ownerLstat && targetPath === staleOwnerPath) {
            fired.ownerLstat = true;
            throw errnoError('EPERM', 'simulated windows delete-pending owner lstat');
          }
          return fs.lstat(targetPath);
        },
        async readdir(targetPath) {
          if (!fired.readdir && targetPath === target) {
            fired.readdir = true;
            throw errnoError('EACCES', 'simulated windows transient readdir');
          }
          return fs.readdir(targetPath);
        },
        async readFile(targetPath, encoding) {
          if (!fired.readFile && targetPath === staleOwnerPath) {
            fired.readFile = true;
            throw errnoError('EPERM', 'simulated windows delete-pending read');
          }
          return fs.readFile(targetPath, encoding);
        },
        async unlink(targetPath) {
          if (!fired.unlink && targetPath === staleOwnerPath) {
            fired.unlink = true;
            throw errnoError('EPERM', 'simulated windows delete-pending unlink');
          }
          return fs.unlink(targetPath);
        },
        async rmdir(targetPath) {
          if (!fired.rmdir && targetPath === target) {
            fired.rmdir = true;
            throw errnoError('EBUSY', 'simulated windows transient rmdir');
          }
          return fs.rmdir(targetPath);
        },
      }),
    }));
    expect(fired).toEqual({
      prePublishLstat: true,
      preRenameLstat: true,
      readdir: true,
      ownerLstat: true,
      readFile: true,
      unlink: true,
      rmdir: true,
    });
    expect((await fs.readdir(path.dirname(target))).some(
      (entry) => entry.startsWith(`${path.basename(target)}.stage-`),
    )).toBe(false);
    await lease.release();
    await expect(fs.pathExists(target)).resolves.toBe(false);

    const persistentTarget = lockPath('windows-persistent-eperm');
    const persistentOwnerPath = ownerPathFor(persistentTarget, deadToken);
    await fs.outputJson(persistentOwnerPath, {
      schemaVersion: 1,
      token: deadToken,
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    let persistentUnlinks = 0;
    const persistentStartedAt = Date.now();
    await expect(withPlatform('win32', () => acquireProcessLock({
      lockPath: persistentTarget,
      pollMs: 1,
      timeoutMs: 5_000,
      processStartIdentityReader: async () => 'win32:638000000000000002',
      fileSystem: realFileSystem({
        async unlink(targetPath) {
          if (targetPath === persistentOwnerPath) {
            persistentUnlinks += 1;
            throw errnoError('EPERM', 'simulated persistent windows ACL EPERM');
          }
          return fs.unlink(targetPath);
        },
      }),
    }))).rejects.toThrow('simulated persistent windows ACL EPERM');
    expect(persistentUnlinks).toBeGreaterThan(1);
    expect(Date.now() - persistentStartedAt).toBeLessThan(IS_WINDOWS ? 3_500 : 1_500);

    let faultMarkerErrors = 0;
    let faultMarkerChecksAfterRename = 0;
    let faultRenameAttempted = false;
    const faultMarkerPath = `${persistentTarget}.fault`;
    await expect(withPlatform('win32', () => acquireProcessLock({
      lockPath: persistentTarget,
      persistentFaultPath: faultMarkerPath,
      pollMs: 1,
      timeoutMs: 5_000,
      processStartIdentityReader: async () => 'win32:638000000000000002',
      fileSystem: realFileSystem({
        async rename(sourcePath, targetPath) {
          if (targetPath === persistentTarget) faultRenameAttempted = true;
          return fsPromises.rename(sourcePath, targetPath);
        },
        async lstat(targetPath) {
          if (targetPath === faultMarkerPath) {
            if (faultRenameAttempted) {
              faultMarkerChecksAfterRename += 1;
              if (faultMarkerChecksAfterRename === 2) {
                faultMarkerErrors += 1;
                throw errnoError('EPERM', 'simulated recovery fault marker EPERM');
              }
            }
            throw errnoError('ENOENT', 'missing fault marker');
          }
          return fs.lstat(targetPath);
        },
      }),
    }))).rejects.toThrow('simulated recovery fault marker EPERM');
    expect(faultRenameAttempted).toBe(true);
    expect(faultMarkerErrors).toBe(1);

    if (process.platform !== 'win32') {
      let posixUnlinks = 0;
      await expect(acquireProcessLock({
        lockPath: persistentTarget,
        pollMs: 1,
        timeoutMs: 5_000,
        processStartIdentityReader: async () => 'win32:638000000000000002',
        fileSystem: realFileSystem({
          async unlink(targetPath) {
            if (targetPath === persistentOwnerPath) {
              posixUnlinks += 1;
              throw errnoError('EPERM', 'simulated POSIX EPERM');
            }
            return fs.unlink(targetPath);
          },
        }),
      })).rejects.toThrow('simulated POSIX EPERM');
      expect(posixUnlinks).toBe(1);
    }

    // #1: blocked stageDir cleanup rotates to a fresh stageDir instead of failing with EEXIST.
    const stageTarget = lockPath('windows-stage-rotate');
    await fs.mkdir(stageTarget);
    let blockedStageDir = '';
    let blockedStageRmdirs = 0;
    const rotatedLease = await withPlatform('win32', () => acquireProcessLock({
      lockPath: stageTarget,
      pollMs: 1,
      timeoutMs: IS_WINDOWS ? 5_000 : 2_000,
      fileSystem: realFileSystem({
        async rename(sourcePath, targetPath) {
          if (!blockedStageDir && targetPath === stageTarget) {
            blockedStageDir = sourcePath;
            throw errnoError('EEXIST', 'simulated busy empty dir');
          }
          return fsPromises.rename(sourcePath, targetPath);
        },
        async rmdir(targetPath) {
          if (targetPath === blockedStageDir && blockedStageRmdirs < 4) {
            blockedStageRmdirs += 1;
            throw errnoError('ENOTEMPTY', 'simulated delete-pending stage owner');
          }
          return fs.rmdir(targetPath);
        },
      }),
    }));
    expect(blockedStageDir).not.toBe('');
    expect(blockedStageRmdirs).toBe(4);
    expect((await fs.readdir(path.dirname(stageTarget))).some(
      (entry) => entry.startsWith(`${path.basename(stageTarget)}.stage-`),
    )).toBe(false);
    await rotatedLease.release();

    // #3: Windows persistent rename EPERM while lockPath is missing fails fast instead of waiting timeoutMs.
    const missingRenameTarget = lockPath('windows-persistent-rename-eperm');
    let renameEpermCount = 0;
    const renameStartedAt = Date.now();
    await expect(withPlatform('win32', () => acquireProcessLock({
      lockPath: missingRenameTarget,
      pollMs: 1,
      timeoutMs: 5_000,
      fileSystem: realFileSystem({
        async rename(_sourcePath, targetPath) {
          if (targetPath === missingRenameTarget) {
            renameEpermCount += 1;
            throw errnoError('EPERM', 'simulated persistent windows rename EPERM');
          }
        },
      }),
    }))).rejects.toThrow('simulated persistent windows rename EPERM');
    expect(renameEpermCount).toBeGreaterThan(1);
    expect(Date.now() - renameStartedAt).toBeLessThan(IS_WINDOWS ? 3_500 : 1_500);
    expect((await fs.readdir(path.dirname(missingRenameTarget))).some(
      (entry) => entry.startsWith(`${path.basename(missingRenameTarget)}.stage-`),
    )).toBe(false);

    // B2 / #4: AbortSignal with EBUSY/EPERM reason or firing during rename/recovery aborts immediately without touching disk.
    const abortTarget = lockPath('abort-with-errno-reason');
    const abortOwnerPath = ownerPathFor(abortTarget, deadToken);
    await fs.outputJson(abortOwnerPath, {
      schemaVersion: 1,
      token: deadToken,
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    const errnoReason = errnoError('EBUSY', 'caller abort with EBUSY code');
    const errnoAbort = new AbortController();
    let unlinkedAfterErrnoAbort = false;
    await expect(withPlatform('win32', () => acquireProcessLock({
      lockPath: abortTarget,
      signal: errnoAbort.signal,
      pollMs: 1,
      timeoutMs: 2_000,
      processStartIdentityReader: async () => 'win32:638000000000000002',
      fileSystem: realFileSystem({
        async lstat(targetPath) {
          if (targetPath === abortTarget && !errnoAbort.signal.aborted) {
            errnoAbort.abort(errnoReason);
          }
          return fs.lstat(targetPath);
        },
        async unlink(targetPath) {
          unlinkedAfterErrnoAbort = true;
          return fs.unlink(targetPath);
        },
      }),
    }))).rejects.toBe(errnoReason);
    expect(unlinkedAfterErrnoAbort).toBe(false);
    await expect(fs.pathExists(abortOwnerPath)).resolves.toBe(true);

    const renameAbortReason = new Error('abort during rename');
    const renameAbort = new AbortController();
    let unlinkedAfterRenameAbort = false;
    await expect(withPlatform('win32', () => acquireProcessLock({
      lockPath: abortTarget,
      signal: renameAbort.signal,
      pollMs: 1,
      timeoutMs: 2_000,
      processStartIdentityReader: async () => 'win32:638000000000000002',
      fileSystem: realFileSystem({
        async rename(sourcePath, targetPath) {
          if (targetPath === abortTarget) {
            renameAbort.abort(renameAbortReason);
            throw errnoError('EEXIST', 'lock busy');
          }
          return fsPromises.rename(sourcePath, targetPath);
        },
        async unlink(targetPath) {
          if (targetPath === abortOwnerPath) unlinkedAfterRenameAbort = true;
          return fs.unlink(targetPath);
        },
      }),
    }))).rejects.toBe(renameAbortReason);
    expect(unlinkedAfterRenameAbort).toBe(false);
    await expect(fs.pathExists(abortOwnerPath)).resolves.toBe(true);
  });

  it('prevents two concurrent contenders from holding simultaneous leases during stale recovery', async () => {
    const target = lockPath('repro-mutex-breach');
    const deadToken = '00000000-0000-0000-0000-000000000000';
    await fs.outputJson(ownerPathFor(target, deadToken), {
      schemaVersion: 1,
      token: deadToken,
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    const old = new Date(Date.now() - 2_000);
    await fs.utimes(target, old, old);
    const identityReader = async () => 'win32:638000000000000002';

    const cSawOldStat = deferred();
    const cMayReaddir = deferred();
    let cRenameAttempted = false;
    let cPausedLstat = false;

    const bObservedOld = deferred();
    const bMayUnlink = deferred();
    let bPausedObserve = false;

    const acquireC = acquireProcessLock({
      lockPath: target,
      timeoutMs: IS_WINDOWS ? 300 : 80,
      pollMs: 2,
      malformedOwnerGraceMs: 1,
      processStartIdentityReader: identityReader,
      fileSystem: realFileSystem({
        async rename(sourcePath, targetPath) {
          if (targetPath === target) cRenameAttempted = true;
          return fsPromises.rename(sourcePath, targetPath);
        },
        async lstat(targetPath) {
          const stat = await fs.lstat(targetPath);
          if (cRenameAttempted && !cPausedLstat && targetPath === target) {
            cPausedLstat = true;
            cSawOldStat.resolve();
            await cMayReaddir.promise;
          }
          return stat;
        },
      }),
    });
    await cSawOldStat.promise;

    const acquireB = acquireProcessLock({
      lockPath: target,
      timeoutMs: IS_WINDOWS ? 300 : 80,
      pollMs: 2,
      malformedOwnerGraceMs: 1,
      processStartIdentityReader: identityReader,
      testHooks: {
        async afterStaleObserve() {
          if (!bPausedObserve) {
            bPausedObserve = true;
            bObservedOld.resolve();
            await bMayUnlink.promise;
          }
        },
      },
    });
    await bObservedOld.promise;

    const leaseA = await acquireProcessLock({
      lockPath: target,
      timeoutMs: IS_WINDOWS ? 2_000 : 120,
      pollMs: 2,
      malformedOwnerGraceMs: 1,
      processStartIdentityReader: identityReader,
    });

    cMayReaddir.resolve();
    bMayUnlink.resolve();
    const [bResult, cResult] = await Promise.allSettled([acquireB, acquireC]);

    try {
      expect(bResult.status).toBe('rejected');
      expect(cResult.status).toBe('rejected');
      if (bResult.status === 'rejected') {
        expect(String(bResult.reason)).toContain('Timed out waiting for process lock');
      }
      if (cResult.status === 'rejected') {
        expect(String(cResult.reason)).toContain('Timed out waiting for process lock');
      }
      await expect(fs.readJson(ownerPathFor(target, leaseA.owner.token)))
        .resolves.toMatchObject({ token: leaseA.owner.token });
    } finally {
      if (bResult.status === 'fulfilled') await bResult.value.release().catch(() => undefined);
      if (cResult.status === 'fulfilled') await cResult.value.release().catch(() => undefined);
      await leaseA.release();
    }
  });

  it('does not permanently deadlock or disturb a live owner when stale recovery races live acquisition', async () => {
    const target = lockPath('repro-abandoned-live-deadlock');
    const deadToken = '00000000-0000-0000-0000-000000000000';
    await fs.outputJson(ownerPathFor(target, deadToken), {
      schemaVersion: 1,
      token: deadToken,
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    });
    const identityReader = async () => 'win32:638000000000000002';

    const bObservedOld = deferred();
    const bMayUnlink = deferred();
    let bPausedObserve = false;

    const acquireB = acquireProcessLock({
      lockPath: target,
      timeoutMs: IS_WINDOWS ? 300 : 60,
      pollMs: 2,
      malformedOwnerGraceMs: 1,
      processStartIdentityReader: identityReader,
      testHooks: {
        async afterStaleObserve() {
          if (!bPausedObserve) {
            bPausedObserve = true;
            bObservedOld.resolve();
            await bMayUnlink.promise;
          }
        },
      },
    });
    await bObservedOld.promise;

    const leaseA = await acquireProcessLock({
      lockPath: target,
      timeoutMs: IS_WINDOWS ? 2_000 : 120,
      pollMs: 2,
      malformedOwnerGraceMs: 1,
      processStartIdentityReader: identityReader,
    });

    bMayUnlink.resolve();
    await expect(acquireB).rejects.toThrow('Timed out waiting for process lock');
    await expect(fs.readJson(ownerPathFor(target, leaseA.owner.token)))
      .resolves.toMatchObject({ token: leaseA.owner.token });

    await leaseA.release();

    const leaseD = await acquireProcessLock({
      lockPath: target,
      timeoutMs: IS_WINDOWS ? 2_000 : 80,
      pollMs: 2,
      malformedOwnerGraceMs: 1,
      processStartIdentityReader: identityReader,
    });
    await leaseD.release();
  });

  it('completes release cleanly without deleting a new holder when a contender takes over after owner unlink', async () => {
    const target = lockPath('release-empty-dir-takeover');
    const ownerUnlinked = deferred();
    const ownerMayRmdir = deferred();
    const owner = await acquireProcessLock({
      lockPath: target,
      testHooks: {
        async afterReleaseOwnerUnlinked() {
          ownerUnlinked.resolve();
          await ownerMayRmdir.promise;
        },
      },
    });

    const releasing = owner.release();
    await ownerUnlinked.promise;

    const contender = await acquireProcessLock({
      lockPath: target,
      timeoutMs: IS_WINDOWS ? 2_000 : 100,
      pollMs: 1,
    });

    ownerMayRmdir.resolve();
    await expect(releasing).resolves.toBeUndefined();
    await expect(fs.readJson(ownerPathFor(target, contender.owner.token)))
      .resolves.toMatchObject({ token: contender.owner.token });

    await contender.release();
  });

  it('produces identical darwin process start identity across differing TZ and locale settings', async () => {
    if (process.platform !== 'darwin') return;
    const saved = {
      TZ: process.env.TZ,
      LC_ALL: process.env.LC_ALL,
      LC_TIME: process.env.LC_TIME,
      LANG: process.env.LANG,
    };
    try {
      process.env.TZ = 'UTC';
      process.env.LC_ALL = 'C';
      process.env.LC_TIME = 'C';
      process.env.LANG = 'C';
      const utcIdentity = await readProcessStartIdentity(process.pid);

      process.env.TZ = 'Asia/Shanghai';
      process.env.LC_ALL = 'zh_CN.UTF-8';
      process.env.LC_TIME = 'zh_CN.UTF-8';
      process.env.LANG = 'zh_CN.UTF-8';
      const shanghaiIdentity = await readProcessStartIdentity(process.pid);

      expect(utcIdentity).not.toBeNull();
      expect(shanghaiIdentity).toBe(utcIdentity);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('normalizes trailing-slash lock paths and validates sibling persistent fault markers', async () => {
    const target = lockPath('trailing-slash');
    const lease = await acquireProcessLock({ lockPath: `${target}${path.sep}` });
    expect(lease.lockPath).toBe(target);
    await lease.release();

    const liveTarget = lockPath('trailing-slash-live');
    const holder = await acquireProcessLock({ lockPath: liveTarget });
    await expect(acquireProcessLock({
      lockPath: `${liveTarget}${path.sep}`,
      timeoutMs: IS_WINDOWS ? 500 : 25,
      pollMs: 2,
    })).rejects.toThrow('Timed out waiting for process lock');
    expect(await fs.readdir(liveTarget)).toEqual([`owner-${holder.owner.token}.json`]);
    await holder.release();

    if (process.platform !== 'win32') {
      const realTarget = lockPath('trailing-slash-symlink-real');
      const symTarget = lockPath('trailing-slash-symlink');
      await fs.ensureDir(realTarget);
      await fs.symlink(realTarget, symTarget);
      await expect(acquireProcessLock({
        lockPath: `${symTarget}/`,
        pollMs: 1,
      })).rejects.toThrow('Process lock path is not a regular directory');
      expect(await fs.readdir(realTarget)).toEqual([]);
    }

    const faultTarget = lockPath('normalized-fault-marker');
    const dotSibling = path.join(path.dirname(faultTarget), '.', `${path.basename(faultTarget)}.fault`);
    const faultLease = await acquireProcessLock({
      lockPath: faultTarget,
      persistentFaultPath: dotSibling,
    });
    await faultLease.release();

    await expect(acquireProcessLock({
      lockPath: faultTarget,
      persistentFaultPath: faultTarget,
    })).rejects.toThrow('must be a sibling of the lock path');
  });

  it('respects live legacy owner.json and recovers stale legacy owner.json after grace', async () => {
    const liveTarget = lockPath('legacy-live-owner');
    const legacyOwnerPath = path.join(liveTarget, 'owner.json');
    const liveOwner = {
      schemaVersion: 1,
      token: '00000000-0000-0000-0000-000000000000',
      pid: process.pid,
      processStartIdentity: 'win32:638000000000000001',
      acquiredAt: new Date(Date.now() - 2_000).toISOString(),
    };
    await fs.outputJson(legacyOwnerPath, liveOwner);
    const old = new Date(Date.now() - 2_000);
    await fs.utimes(legacyOwnerPath, old, old);
    await fs.utimes(liveTarget, old, old);

    await expect(acquireProcessLock({
      lockPath: liveTarget,
      malformedOwnerGraceMs: 1,
      timeoutMs: IS_WINDOWS ? 120 : 25,
      pollMs: 2,
      processStartIdentityReader: async () => 'win32:638000000000000001',
    })).rejects.toThrow('Timed out waiting for process lock');
    await expect(fs.readJson(legacyOwnerPath)).resolves.toEqual(liveOwner);

    const staleTarget = lockPath('legacy-stale-owner');
    const staleOwnerPath = path.join(staleTarget, 'owner.json');
    await fs.outputJson(staleOwnerPath, liveOwner);

    await expect(acquireProcessLock({
      lockPath: staleTarget,
      malformedOwnerGraceMs: 5_000,
      timeoutMs: IS_WINDOWS ? 120 : 25,
      pollMs: 2,
      processStartIdentityReader: async () => 'win32:638000000000000002',
    })).rejects.toThrow('Timed out waiting for process lock');
    await expect(fs.pathExists(staleOwnerPath)).resolves.toBe(true);

    await fs.utimes(staleOwnerPath, old, old);
    await fs.utimes(staleTarget, old, old);
    const recovered = await acquireProcessLock({
      lockPath: staleTarget,
      malformedOwnerGraceMs: 1,
      pollMs: 1,
      processStartIdentityReader: async () => 'win32:638000000000000002',
    });
    await expect(fs.pathExists(staleOwnerPath)).resolves.toBe(false);
    await recovered.release();
  });

  it('coalesces concurrent lease.release() calls idempotently', async () => {
    const target = lockPath('concurrent-release');
    const lease = await acquireProcessLock({ lockPath: target });
    await Promise.all(Array.from({ length: 8 }, () => lease.release()));
    await expect(fs.pathExists(target)).resolves.toBe(false);
    const next = await acquireProcessLock({ lockPath: target });
    await next.release();
  });

  it('aborts before rename if AbortSignal fires during persistent fault check', async () => {
    const target = lockPath('abort-during-fault-check');
    const faultPath = `${target}.fault`;
    const controller = new AbortController();
    let faultChecks = 0;
    let renameCalled = false;
    const fileSystem = realFileSystem({
      async lstat(targetPath) {
        if (targetPath === faultPath) {
          faultChecks += 1;
          if (faultChecks === 3) {
            controller.abort();
          }
          const error = new Error('missing fault marker') as NodeJS.ErrnoException;
          error.code = 'ENOENT';
          throw error;
        }
        return fs.lstat(targetPath);
      },
      async rename(sourcePath, targetPath) {
        renameCalled = true;
        return fsPromises.rename(sourcePath, targetPath);
      },
    });

    await expect(acquireProcessLock({
      lockPath: target,
      persistentFaultPath: faultPath,
      signal: controller.signal,
      fileSystem,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(renameCalled).toBe(false);
    await expect(fs.pathExists(target)).resolves.toBe(false);
    expect((await fs.readdir(path.dirname(target))).some(
      (entry) => entry.startsWith(`${path.basename(target)}.stage-`),
    )).toBe(false);
  });

  it('does not leave a staging directory on disk while waiting in contention', async () => {
    const target = lockPath('waiter-no-stage-dir');
    const owner = await acquireProcessLock({ lockPath: target });
    const controller = new AbortController();
    const enteredWait = deferred();
    const contender = acquireProcessLock({
      lockPath: target,
      timeoutMs: 5_000,
      pollMs: 25,
      signal: controller.signal,
      onContention: () => enteredWait.resolve(),
    });
    await enteredWait.promise;
    const stageEntriesWhileWaiting = (await fs.readdir(path.dirname(target))).filter(
      (entry) => entry.startsWith(`${path.basename(target)}.stage-`),
    );
    expect(stageEntriesWhileWaiting).toEqual([]);
    controller.abort();
    await expect(contender).rejects.toMatchObject({ name: 'AbortError' });
    await owner.release();
  });

  it('publishes lock directories via node:fs/promises.rename without delegating to fs-extra.rename', async () => {
    const target = lockPath('native-fs-promises-rename');
    const fsExtraRenameSpy = vi.spyOn(fs, 'rename');
    const nativeRenameSpy = vi.spyOn(fsPromises, 'rename');
    try {
      const lease = await acquireProcessLock({ lockPath: target });
      try {
        expect(fsExtraRenameSpy).not.toHaveBeenCalled();
        expect(nativeRenameSpy).toHaveBeenCalledTimes(1);
        expect(nativeRenameSpy).toHaveBeenCalledWith(
          expect.stringContaining(`${path.basename(target)}.stage-${lease.owner.token}`),
          target,
        );
      } finally {
        await lease.release();
      }
    } finally {
      fsExtraRenameSpy.mockRestore();
      nativeRenameSpy.mockRestore();
    }
  });

  it('notifies controlled process-lock test hooks when a contender enters lock contention', async () => {
    const target = lockPath('global-test-hook-contention');
    const owner = await acquireProcessLock({ lockPath: target });
    const observedLockPaths: string[] = [];
    const controller = new AbortController();
    setProcessLockTestHooksForTests({
      onContention(observedPath) {
        observedLockPaths.push(observedPath);
        controller.abort(new Error('observed contention'));
      },
    });
    try {
      await expect(acquireProcessLock({
        lockPath: target,
        timeoutMs: 5_000,
        pollMs: 10,
        signal: controller.signal,
      })).rejects.toThrow('observed contention');
      expect(observedLockPaths).toEqual([target]);
    } finally {
      setProcessLockTestHooksForTests(undefined);
      await owner.release();
    }
  });

  it('clears processLockTestHooks when resetSourceStateForTests() runs', async () => {
    const target = lockPath('reset-source-state-clears-process-lock-hooks');
    setProcessLockTestHooksForTests({
      afterStagePrepared: async () => {
        throw new Error('leaked-process-lock-hook');
      },
    });
    resetSourceStateForTests();
    const lease = await acquireProcessLock({ lockPath: target });
    await lease.release();
  });
});
