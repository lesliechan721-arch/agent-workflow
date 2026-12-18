import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { probeRecordedClaudeProjectPath } from '../../src/platforms/claude-shared-references.js';

type DiskEntry = 'directory' | 'file' | 'dangling-symlink' | { symlinkTo: string } | 'EACCES' | 'EPERM' | 'EIO' | 'ENOTDIR';

function disk(entries: Record<string, DiskEntry>, names: string[] = []) {
  const resolveTarget = (target: string): { entry: DiskEntry | undefined; resolved: string } => {
    const entry = entries[target];
    if (entry && typeof entry === 'object') return { entry: entries[entry.symlinkTo], resolved: entry.symlinkTo };
    return { entry, resolved: target };
  };
  return {
    async stat(target: string) {
      const { entry } = resolveTarget(target);
      if (entry === 'directory' || entry === 'file') return { isDirectory: () => entry === 'directory' };
      throw Object.assign(new Error('stat failed'), { code: typeof entry === 'string' && entry !== 'dangling-symlink' ? entry : 'ENOENT' });
    },
    async lstat(target: string) {
      const entry = entries[target];
      if (entry === 'dangling-symlink' || (entry && typeof entry === 'object')) return { isSymbolicLink: () => true };
      if (entry === 'directory' || entry === 'file') return { isSymbolicLink: () => false };
      throw Object.assign(new Error('lstat failed'), { code: entry ?? 'ENOENT' });
    },
    async realpath(target: string) {
      const { entry, resolved } = resolveTarget(target);
      if (entry === 'directory' || entry === 'file') return resolved;
      throw Object.assign(new Error('realpath failed'), { code: typeof entry === 'string' && entry !== 'dangling-symlink' ? entry : 'ENOENT' });
    },
    async readDirectoryNames() { return names; },
  };
}

describe('recorded Claude project paths', () => {
  it('requires an accessible non-root POSIX ancestor to prove a project is gone', async () => {
    const io = disk({ '/': 'directory', '/repos': 'directory', '/repos/gone/worktree': 'ENOTDIR', '/repos/file': 'file' });
    expect(await probeRecordedClaudeProjectPath('/repos', path.posix, io)).toBe('present');
    expect(await probeRecordedClaudeProjectPath('/repos/file', path.posix, io)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/repos/gone/worktree', path.posix, io)).toBe('stale-missing');
    expect(await probeRecordedClaudeProjectPath('/missing/worktree', path.posix, io)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/missing/../repos/gone', path.posix, io)).toBe('unknown');
  });

  it.each(['EACCES', 'EPERM', 'EIO'] as const)('keeps the package on %s at the project or ancestor', async code => {
    const io = disk({ '/repos': 'directory', '/repos/private': code });
    expect(await probeRecordedClaudeProjectPath('/repos/private', path.posix, io)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/repos/private/missing', path.posix, io)).toBe('unknown');
  });

  it('keeps the package on dangling symlinks and symlinked empty mounts', async () => {
    const io = disk({
      '/repos': 'directory',
      '/repos/dangling': 'dangling-symlink',
      '/repos/to-empty-vol': { symlinkTo: '/Volumes/Offline' },
      '/repos/to-live-repos': { symlinkTo: '/repos' },
      '/Volumes': 'directory',
      '/Volumes/Offline': 'directory',
    });
    expect(await probeRecordedClaudeProjectPath('/repos/dangling', path.posix, io)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/repos/dangling/worktree', path.posix, io)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/repos/to-empty-vol/gone', path.posix, io)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/repos/to-live-repos/gone', path.posix, io)).toBe('stale-missing');

    const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-claude-probe-'));
    try {
      const dangling = path.join(temp, 'offline-link');
      await fs.symlink('/Volumes/DefinitelyUnmountedDrive999/repo', dangling, 'junction');
      expect(await probeRecordedClaudeProjectPath(dangling)).toBe('unknown');
      expect(await probeRecordedClaudeProjectPath(path.join(dangling, 'sub'))).toBe('unknown');
      if (process.platform !== 'win32') {
        const drives = path.join(temp, 'drives');
        const chain = path.join(temp, 'chain1');
        const rootLink = path.join(temp, 'rootlink');
        await fs.symlink('/Volumes', drives);
        await fs.symlink(drives, chain);
        await fs.symlink('/', rootLink);
        expect(await probeRecordedClaudeProjectPath(path.join(drives, 'DefinitelyUnmountedDrive999', 'repo'))).toBe('unknown');
        expect(await probeRecordedClaudeProjectPath(path.join(chain, 'DefinitelyUnmountedDrive999', 'repo'))).toBe('unknown');
        expect(await probeRecordedClaudeProjectPath(path.join(rootLink, 'Volumes', 'DefinitelyUnmountedDrive999', 'repo'))).toBe('unknown');
        if (await fs.pathExists('/Volumes/Macintosh HD')) {
          expect(await probeRecordedClaudeProjectPath('/Volumes/Macintosh HD/Volumes/DefinitelyUnmountedDrive999/repo')).toBe('unknown');
        }
      }
    } finally {
      await fs.remove(temp);
    }
  });

  it('canonicalizes POSIX ancestors through ancestor symlinks and mount-parent symlinks before mount checks', async () => {
    const symlinks: Record<string, string> = {
      '/home/alice/drives': '/Volumes',
      '/home/alice/chain1': '/home/alice/drives',
      '/home/alice/root-link': '/',
      '/Volumes/Macintosh HD': '/',
      '/var/run': '/run',
    };
    const dirs: Record<string, string[]> = {
      '/': ['Volumes', 'home', 'run', 'var'],
      '/home': ['alice'],
      '/home/alice': ['drives', 'chain1', 'root-link'],
      '/var': ['run'],
      '/Volumes': ['Macintosh HD', 'EmptyOff', 'LiveVol'],
      '/Volumes/EmptyOff': [],
      '/Volumes/LiveVol': ['other-repo'],
      '/run': ['media'],
      '/run/media': ['alice'],
      '/run/media/alice': ['EmptyOff', 'LiveVol'],
      '/run/media/alice/EmptyOff': [],
      '/run/media/alice/LiveVol': ['other-repo'],
    };
    const resolvePosix = (input: string, followFinal: boolean): { resolved: string; isSymlink: boolean } => {
      const parts = path.posix.resolve(input).split('/').filter(Boolean);
      let current = '/';
      let finalSymlink = false;
      for (let i = 0; i < parts.length; i++) {
        const next = path.posix.join(current, parts[i]!);
        const isLast = i === parts.length - 1;
        const target = symlinks[next];
        if (target) {
          if (isLast && !followFinal) {
            finalSymlink = true;
            current = next;
          } else {
            const expanded = resolvePosix(target, true).resolved;
            current = expanded;
          }
        } else {
          current = next;
        }
      }
      return { resolved: current, isSymlink: finalSymlink };
    };
    const posixIo = {
      async stat(target: string) {
        const { resolved } = resolvePosix(target, true);
        if (Object.hasOwn(dirs, resolved)) return { isDirectory: () => true };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      async lstat(target: string) {
        const { resolved, isSymlink } = resolvePosix(target, false);
        if (isSymlink) return { isSymbolicLink: () => true };
        if (Object.hasOwn(dirs, resolved)) return { isSymbolicLink: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      async realpath(target: string) {
        const { resolved } = resolvePosix(target, true);
        if (Object.hasOwn(dirs, resolved)) return resolved;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      async readDirectoryNames(target: string) {
        const { resolved } = resolvePosix(target, true);
        if (Object.hasOwn(dirs, resolved)) return dirs[resolved]!;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
    expect(await probeRecordedClaudeProjectPath('/home/alice/drives/AbsentVol/repo', path.posix, posixIo)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/home/alice/chain1/AbsentVol/repo', path.posix, posixIo)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/home/alice/root-link/Volumes/AbsentVol/repo', path.posix, posixIo)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/Volumes/Macintosh HD/Volumes/AbsentVol/repo', path.posix, posixIo)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/Volumes/Macintosh HD/missing/repo', path.posix, posixIo)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/home/alice/drives/EmptyOff/repo', path.posix, posixIo)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/var/run/media/alice/EmptyOff/repo', path.posix, posixIo)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/var/run/media/alice/AbsentVol/repo', path.posix, posixIo)).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath('/home/alice/drives/LiveVol/gone', path.posix, posixIo)).toBe('stale-missing');
    expect(await probeRecordedClaudeProjectPath('/var/run/media/alice/LiveVol/gone', path.posix, posixIo)).toBe('stale-missing');
  });

  it.each([
    '/Volumes/External',
    '/volumes/External',
    '/VOLUMES/External',
    '/mnt/External',
    '/media/alice/External',
    '/run/media/alice/External',
  ])('checks the volume at %s', async root => {
    const target = path.posix.join(root, 'gone');
    const parent = { [path.posix.dirname(root)]: 'directory' } as const;
    const mounted = { ...parent, [root]: 'directory' } as const;
    expect(await probeRecordedClaudeProjectPath(root + '/', path.posix, disk(parent, ['other']))).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath(target, path.posix, disk(parent, ['other']))).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath(target, path.posix, disk(mounted))).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath(target, path.posix, disk(mounted, ['repos']))).toBe('stale-missing');
  });

  it.each(['D:\\', '\\\\host\\share\\'])('requires a reachable Windows drive or share %s', async root => {
    const target = path.win32.join(root, 'repos', 'gone');
    expect(await probeRecordedClaudeProjectPath(target, path.win32, disk({}))).toBe('unknown');
    expect(await probeRecordedClaudeProjectPath(target, path.win32, disk({ [root]: 'directory' }))).toBe('stale-missing');
  });

  it('checks intermediate Windows ancestors instead of jumping straight to the drive root', async () => {
    const fileAncestor = disk({ 'D:\\': 'directory', 'D:\\repos': 'directory', 'D:\\repos\\file': 'file' });
    expect(await probeRecordedClaudeProjectPath('D:\\repos\\file\\worktree', path.win32, fileAncestor)).toBe('unknown');
    const deniedAncestor = disk({ 'D:\\': 'directory', 'D:\\repos': 'directory', 'D:\\repos\\private': 'EACCES' });
    expect(await probeRecordedClaudeProjectPath('D:\\repos\\private\\missing', path.win32, deniedAncestor)).toBe('unknown');
  });

  it.each(['\\repo', 'D:repo', '\\\\host'])('rejects an incomplete Windows root in %s', async target => {
    expect(await probeRecordedClaudeProjectPath(target, path.win32, disk({ [target]: 'directory' }))).toBe('unknown');
  });
});
