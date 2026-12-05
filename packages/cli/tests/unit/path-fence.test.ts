import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import {
  assertPathWithinReadableRoots,
  assertPathWithinWritableRoots,
  createPathFenceRegistry,
  listRegisteredRoots,
  normalizeAbsolutePath,
  registerReadonlyFixtureRoot,
  registerWritableStateRoot,
  TestPathFenceError,
} from '../helpers/path-fence.js';
import { expectPathFenceViolation } from '../helpers/test-isolation.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe('path fence registry', () => {
  it('allows writes inside writable roots and rejects sibling paths with a similar prefix', async () => {
    const baseRoot = await makeTempDir('aw-path-fence-');
    const writableRoot = path.join(baseRoot, 'root');
    const siblingRoot = path.join(baseRoot, 'root-evil');
    await Promise.all([
      fs.ensureDir(writableRoot),
      fs.ensureDir(siblingRoot),
    ]);

    const registry = createPathFenceRegistry();
    registerWritableStateRoot(registry, writableRoot, 'fixture repo');

    expect(
      assertPathWithinWritableRoots(registry, {
        path: path.join(writableRoot, '.agent-workflows', 'plugin-config.json'),
        source: 'project config',
      }),
    ).toBe(normalizeAbsolutePath(path.join(writableRoot, '.agent-workflows', 'plugin-config.json')));

    expectPathFenceViolation(
      () => assertPathWithinWritableRoots(registry, {
        path: path.join(siblingRoot, '.agent-workflows', 'plugin-config.json'),
        source: 'project config',
      }),
      {
        access: 'write',
        path: path.join(siblingRoot, '.agent-workflows', 'plugin-config.json'),
        source: 'project config',
        reason: 'outsideRegisteredRoots',
        recommendedFixIncludes: 'registerWritableStateRoot()',
      },
    );
  });

  it('treats read-only fixture roots as readable but not writable until explicitly re-registered', async () => {
    const fixtureRoot = await makeTempDir('aw-path-fence-readonly-');
    const registry = createPathFenceRegistry();

    registerReadonlyFixtureRoot(registry, fixtureRoot, 'dist fixture');

    expect(
      assertPathWithinReadableRoots(registry, {
        path: path.join(fixtureRoot, 'plugins', 'marketplace.json'),
        source: 'embedded catalog',
      }),
    ).toBe(normalizeAbsolutePath(path.join(fixtureRoot, 'plugins', 'marketplace.json')));

    expectPathFenceViolation(
      () => assertPathWithinWritableRoots(registry, {
        path: path.join(fixtureRoot, 'plugins', 'marketplace.json'),
        source: 'catalog staging',
      }),
      {
        access: 'write',
        path: path.join(fixtureRoot, 'plugins', 'marketplace.json'),
        source: 'catalog staging',
        reason: 'writeToReadOnlyRoot',
        conflictingRootPath: fixtureRoot,
        recommendedFixIncludes: 'registerWritableStateRoot()',
      },
    );

    registerWritableStateRoot(registry, fixtureRoot, 'catalog staging');
    expect(() => assertPathWithinWritableRoots(registry, {
      path: path.join(fixtureRoot, 'plugins', 'marketplace.json'),
      source: 'catalog staging',
    })).not.toThrow();
  });

  it('normalizes symlink aliases to the same registered root', async () => {
    const baseRoot = await makeTempDir('aw-path-fence-symlink-');
    const realRoot = path.join(baseRoot, 'real-root');
    const aliasRoot = path.join(baseRoot, 'alias-root');
    await fs.ensureDir(path.join(realRoot, 'nested'));
    await fs.symlink(realRoot, aliasRoot);

    const registry = createPathFenceRegistry();
    registerWritableStateRoot(registry, aliasRoot, 'symlink fixture');

    expect(
      assertPathWithinWritableRoots(registry, {
        path: path.join(realRoot, 'nested', '..', 'artifact.json'),
        source: 'artifact output',
      }),
    ).toBe(normalizeAbsolutePath(path.join(realRoot, 'artifact.json')));
  });

  it('reports unsafe path, source, registered roots, and the recommended fix', async () => {
    const writableRoot = await makeTempDir('aw-path-fence-message-write-');
    const readonlyRoot = await makeTempDir('aw-path-fence-message-read-');
    const outsideRoot = await makeTempDir('aw-path-fence-message-outside-');

    const registry = createPathFenceRegistry();
    registerWritableStateRoot(registry, writableRoot, 'safe writable root');
    registerReadonlyFixtureRoot(registry, readonlyRoot, 'safe readonly root');

    let caught: unknown;
    try {
      assertPathWithinWritableRoots(registry, {
        path: path.join(outsideRoot, 'logs', 'aw.log'),
        source: 'AW_HOME',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TestPathFenceError);
    const fenceError = caught as TestPathFenceError;
    expect(fenceError.message).toContain(`Unsafe test write path: ${normalizeAbsolutePath(path.join(outsideRoot, 'logs', 'aw.log'))}`);
    expect(fenceError.message).toContain('source: AW_HOME');
    expect(fenceError.message).toContain('registered writable state roots:');
    expect(fenceError.message).toContain(normalizeAbsolutePath(writableRoot));
    expect(fenceError.message).toContain('registered read-only fixture roots:');
    expect(fenceError.message).toContain(normalizeAbsolutePath(readonlyRoot));
    expect(fenceError.message).toContain('recommended fix:');

    expect(listRegisteredRoots(registry)).toEqual({
      readonlyFixtureRoots: [
        {
          path: normalizeAbsolutePath(readonlyRoot),
          sources: ['safe readonly root'],
        },
      ],
      writableStateRoots: [
        {
          path: normalizeAbsolutePath(writableRoot),
          sources: ['safe writable root'],
        },
      ],
    });
  });

  // Test Value Gate: post-registration symlink swaps and deletions must never bypass the path fence.
  it('rejects symlinks created or swapped after root registration', async () => {
    const baseRoot = await makeTempDir('aw-path-fence-post-reg-symlink-');
    const writableRoot = path.join(baseRoot, 'writable');
    const lazyRoot = path.join(baseRoot, 'lazy-root');
    const outsideRoot = path.join(baseRoot, 'outside');
    await Promise.all([
      fs.ensureDir(writableRoot),
      fs.ensureDir(outsideRoot),
    ]);

    const registry = createPathFenceRegistry();
    registerWritableStateRoot(registry, writableRoot, 'writable root');
    registerWritableStateRoot(registry, lazyRoot, 'lazy root');

    // Warm checks while paths are safe (both existing and non-existent).
    expect(assertPathWithinWritableRoots(registry, {
      path: writableRoot,
      source: 'AW_HOME',
    })).toBe(normalizeAbsolutePath(writableRoot));
    expect(assertPathWithinWritableRoots(registry, {
      path: lazyRoot,
      source: 'CODEX_HOME',
    })).toBe(normalizeAbsolutePath(lazyRoot));

    // Swap a previously existing directory inside writableRoot with a symlink pointing outside.
    const nestedDir = path.join(writableRoot, 'nested');
    await fs.ensureDir(nestedDir);
    expect(assertPathWithinWritableRoots(registry, {
      path: nestedDir,
      source: 'nested dir',
    })).toBe(normalizeAbsolutePath(nestedDir));
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.remove(nestedDir);
    await fs.symlink(outsideRoot, nestedDir, dirLinkType);

    expectPathFenceViolation(
      () => assertPathWithinWritableRoots(registry, {
        path: path.join(nestedDir, 'secret.json'),
        source: 'nested escape',
      }),
      {
        access: 'write',
        path: path.join(outsideRoot, 'secret.json'),
        source: 'nested escape',
        reason: 'outsideRegisteredRoots',
      },
    );

    // Replace the lazy (previously non-existent) root itself with a symlink pointing outside.
    await fs.symlink(outsideRoot, lazyRoot, dirLinkType);
    expectPathFenceViolation(
      () => assertPathWithinWritableRoots(registry, {
        path: lazyRoot,
        source: 'CODEX_HOME',
      }),
      {
        access: 'write',
        path: outsideRoot,
        source: 'CODEX_HOME',
        reason: 'outsideRegisteredRoots',
      },
    );

    // Delete a previously existing safe path and verify normalization still resolves via its ancestor.
    const transientDir = path.join(writableRoot, 'transient');
    await fs.ensureDir(transientDir);
    expect(assertPathWithinWritableRoots(registry, {
      path: transientDir,
      source: 'transient dir',
    })).toBe(normalizeAbsolutePath(transientDir));
    await fs.remove(transientDir);
    expect(assertPathWithinWritableRoots(registry, {
      path: path.join(transientDir, 'future.json'),
      source: 'removed transient dir',
    })).toBe(normalizeAbsolutePath(path.join(writableRoot, 'transient', 'future.json')));

    // Warm a child path, then swap its parent to an unreadable (EACCES) symlink pointing outside.
    // The fence must reject on the very first call rather than returning the unresolved literal path.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const lockedParent = path.join(writableRoot, 'locked-parent');
      const warmChild = path.join(lockedParent, 'child.json');
      await fs.outputFile(warmChild, '{}');
      expect(assertPathWithinWritableRoots(registry, {
        path: warmChild,
        source: 'warm child',
      })).toBe(normalizeAbsolutePath(warmChild));

      const outsideLockedDir = path.join(outsideRoot, 'locked-target');
      await fs.outputFile(path.join(outsideLockedDir, 'child.json'), '{}');
      await fs.remove(lockedParent);
      await fs.symlink(outsideLockedDir, lockedParent, 'dir');
      await fs.chmod(outsideLockedDir, 0o000);
      try {
        expectPathFenceViolation(
          () => assertPathWithinWritableRoots(registry, {
            path: warmChild,
            source: 'eacces escape',
          }),
          {
            access: 'write',
            path: path.join(outsideLockedDir, 'child.json'),
            source: 'eacces escape',
            reason: 'outsideRegisteredRoots',
          },
        );
      } finally {
        await fs.chmod(outsideLockedDir, 0o700);
      }
    }
  });
});
