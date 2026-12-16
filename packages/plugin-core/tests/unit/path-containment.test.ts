import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';

import { createOrdinaryTempDir, isPathInside } from '../../src/fs-entries.js';

it('namespaces the creation prefix but returns the child under the original parent', async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-temp-'));
  const namespacedPrefix = path.toNamespacedPath(path.join(parent, 'stage-'));
  const namespace = vi.spyOn(path, 'toNamespacedPath').mockReturnValueOnce(namespacedPrefix);
  try {
    const child = await createOrdinaryTempDir('ordinary', 'stage-');
    expect(namespace).toHaveBeenCalledWith(path.join('ordinary', 'stage-'));
    expect(path.dirname(child)).toBe('ordinary');
    expect(path.basename(child)).toMatch(/^stage-.+$/u);
    expect((await fs.stat(path.join(parent, path.basename(child)))).isDirectory()).toBe(true);
  } finally {
    namespace.mockRestore();
    await fs.remove(parent);
  }
});

it('rejects empty or multi-segment prefixes in createOrdinaryTempDir', async () => {
  for (const invalid of ['', '.', '..', 'a/b', 'a\\b']) {
    await expect(createOrdinaryTempDir(os.tmpdir(), invalid)).rejects.toBeInstanceOf(RangeError);
  }
});

describe('isPathInside (cross-OS path containment)', () => {
  it('evaluates POSIX paths including equal, strict child, parent, and ..foo siblings', () => {
    const opts = { pathApi: path.posix };
    expect(isPathInside('/a/b', '/a/b', opts)).toBe(true);
    expect(isPathInside('/a/b', '/a/b', { ...opts, allowEqual: false })).toBe(false);
    expect(isPathInside('/a/b', '/a/b/c', opts)).toBe(true);
    expect(isPathInside('/a/b', '/a/b/..foo', opts)).toBe(true);
    expect(isPathInside('/a/b', '/a/b/..foo/bar', opts)).toBe(true);
    expect(isPathInside('/a/b', '/a', opts)).toBe(false);
    expect(isPathInside('/a/b', '/a/c', opts)).toBe(false);
    expect(isPathInside('/a/b', '/a/b-other', opts)).toBe(false);
    expect(isPathInside('/', '/a', opts)).toBe(true);
    expect(isPathInside('/', '/', { ...opts, allowEqual: false })).toBe(false);
  });

  it('evaluates Win32 paths including cross-drive, drive casing, UNC, parent, and ..foo siblings', () => {
    const opts = { pathApi: path.win32 };
    expect(isPathInside('C:\\a\\b', 'C:\\a\\b', opts)).toBe(true);
    expect(isPathInside('C:\\a\\b', 'C:\\a\\b', { ...opts, allowEqual: false })).toBe(false);
    expect(isPathInside('C:\\a\\b', 'C:\\a\\b\\c', opts)).toBe(true);
    expect(isPathInside('C:\\a\\b', 'c:\\a\\b\\c', opts)).toBe(true);
    expect(isPathInside('C:\\a\\b', 'C:\\a\\b\\..foo', opts)).toBe(true);
    expect(isPathInside('C:\\a\\b', 'C:\\a', opts)).toBe(false);
    expect(isPathInside('C:\\a\\b', 'C:\\a\\c', opts)).toBe(false);
    expect(isPathInside('C:\\a\\b', 'C:\\a\\b-other', opts)).toBe(false);
    // Cross-drive relative path on Windows returns an absolute path ('D:\\a\\b\\c'), not '..'.
    expect(isPathInside('C:\\a\\b', 'D:\\a\\b\\c', opts)).toBe(false);
    expect(isPathInside('\\\\server\\share\\a', '\\\\server\\share\\a\\b', opts)).toBe(true);
    expect(isPathInside('\\\\server\\share\\a', '\\\\server\\other\\a\\b', opts)).toBe(false);
  });
});
