import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isPathInside } from '../../src/fs-entries.js';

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
