import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { probeRecordedClaudeProjectPath } from '../../src/platforms/claude-shared-references.js';

function disk(entries: Record<string, 'directory' | 'file' | 'EACCES' | 'EPERM' | 'EIO' | 'ENOTDIR'>, names: string[] = []) {
  return {
    async stat(target: string) {
      const entry = entries[target];
      if (entry === 'directory' || entry === 'file') return { isDirectory: () => entry === 'directory' };
      throw Object.assign(new Error('stat failed'), { code: entry ?? 'ENOENT' });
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

  it.each(['/Volumes/External', '/mnt/External', '/media/alice/External'])('checks the volume at %s', async root => {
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

  it.each(['\\repo', 'D:repo', '\\\\host'])('rejects an incomplete Windows root in %s', async target => {
    expect(await probeRecordedClaudeProjectPath(target, path.win32, disk({ [target]: 'directory' }))).toBe('unknown');
  });
});
