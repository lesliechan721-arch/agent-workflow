import { fileURLToPath } from 'node:url';

import {
  CLI_RELEASE_PACKAGES,
  WINDOWS_JOB_PACKAGE_NAMES,
} from '../../../../scripts/release/common.mjs';

import {
  buildCacheContract,
  computeBuildInputDigest,
  createRepo,
  describe,
  expect,
  fs,
  it,
  path,
  withBuildSnapshot,
  writeBuildOutputs,
} from './build-cache.test-helper.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DIRECTORY_PROBE_FILE = 'build-cache-publish-probe.txt';
const WINDOWS_JOB_SET = new Set<string>(WINDOWS_JOB_PACKAGE_NAMES);
const GENERIC_RELEASE_PACKAGES = CLI_RELEASE_PACKAGES.filter(
  (pkg) => !WINDOWS_JOB_SET.has(pkg.name),
);

interface PackageManifestLike {
  name?: unknown;
  private?: unknown;
  files?: unknown;
}

interface ParsedPublishEntry {
  packageName: string;
  packageDirRel: string;
  rawEntry: string;
  entryRel: string;
  entrySegments: string[];
  repoRel: string;
  repoSegments: string[];
  isDirectory: boolean;
}

interface SnapshotRoots {
  cliPackageRoot: string;
  evalPackageRoot: string;
  corePackageRoot: string;
}

const SNAPSHOT_ROOT_SELECTORS: Record<string, (snapshot: SnapshotRoots) => string> = {
  'packages/cli': (snapshot) => snapshot.cliPackageRoot,
  'packages/agent-skill-eval': (snapshot) => snapshot.evalPackageRoot,
  'packages/plugin-core': (snapshot) => snapshot.corePackageRoot,
};

function parsePublishedFileEntry(
  packageName: string,
  packageDirRel: string,
  rawEntry: unknown,
  resolveKind?: (repoSegments: string[], trailingSlash: boolean) => Promise<'file' | 'directory'>,
): Promise<ParsedPublishEntry | null> {
  return (async () => {
    if (typeof rawEntry !== 'string' || rawEntry.length === 0 || rawEntry.trim() !== rawEntry) {
      throw new Error(
        `${packageName} (${packageDirRel}/package.json#files) contains invalid entry ${JSON.stringify(rawEntry)}. ` +
        'Declare explicit relative file or directory paths without surrounding whitespace.',
      );
    }
    if (
      rawEntry.startsWith('!')
      || rawEntry.startsWith('/')
      || rawEntry.includes('\\')
      || /^[a-zA-Z]:/u.test(rawEntry)
      || /[*?[\]{}]/u.test(rawEntry)
    ) {
      throw new Error(
        `${packageName} (${packageDirRel}/package.json#files) declares unsupported entry "${rawEntry}". ` +
        'Negations, globs, backslashes, absolute paths, and drive prefixes cannot be skipped silently; ' +
        'use an explicit package-relative path or update build-cache publish-files verification.',
      );
    }

    const trailingSlash = rawEntry.endsWith('/');
    const stripped = rawEntry.replace(/\/+$/u, '');
    const entrySegments = stripped.split('/');
    if (
      stripped.length === 0
      || entrySegments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
    ) {
      throw new Error(
        `${packageName} (${packageDirRel}/package.json#files) declares invalid path segments in "${rawEntry}".`,
      );
    }

    if (entrySegments.length === 1 && entrySegments[0] === 'dist') {
      return null;
    }

    const packageSegments = packageDirRel.split('/');
    const repoSegments = [...packageSegments, ...entrySegments];
    const kind = resolveKind
      ? await resolveKind(repoSegments, trailingSlash)
      : (trailingSlash ? 'directory' : 'file');

    return {
      packageName,
      packageDirRel,
      rawEntry,
      entryRel: entrySegments.join('/'),
      entrySegments,
      repoRel: repoSegments.join('/'),
      repoSegments,
      isDirectory: kind === 'directory',
    };
  })();
}

function isRegisteredInInputPaths(repoRel: string, inputPaths: readonly string[]): boolean {
  const targetSegments = repoRel.split('/');
  return inputPaths.some((rawInputPath) => {
    const inputSegments = rawInputPath.replace(/\/+$/u, '').split('/');
    if (inputSegments.length > targetSegments.length) {
      return false;
    }
    return inputSegments.every((segment, index) => targetSegments[index] === segment);
  });
}

function assertInputRegistration(
  entries: readonly ParsedPublishEntry[],
  inputPaths: readonly string[],
): void {
  const missing = entries.filter((entry) => !isRegisteredInInputPaths(entry.repoRel, inputPaths));
  if (missing.length === 0) {
    return;
  }
  const details = missing
    .map((entry) => `${entry.packageName} files["${entry.rawEntry}"] -> ${entry.repoRel}`)
    .join('; ');
  throw new Error(
    `Published package files missing from buildCacheContract.inputPaths: ${details}. ` +
    'Add each path (or its enclosing directory) to INPUT_PATHS and materialize it in ' +
    'createSnapshotUnderLock in scripts/build/build-cache.mjs.',
  );
}

async function seedAndVerifyInputDigestSensitivity(
  fixtureRepoRoot: string,
  entries: readonly ParsedPublishEntry[],
): Promise<Map<string, string>> {
  const expectedContents = new Map<string, string>();
  for (const [index, entry] of entries.entries()) {
    const probeSegments = entry.isDirectory
      ? [...entry.repoSegments, DIRECTORY_PROBE_FILE]
      : entry.repoSegments;
    const probePath = path.join(fixtureRepoRoot, ...probeSegments);
    await fs.mkdir(path.dirname(probePath), { recursive: true });

    const beforeBytes = `publish-contract-v1:${index}:${entry.repoRel}\n`;
    const afterBytes = `publish-contract-v2:${index}:${entry.repoRel}\n`;
    await fs.writeFile(probePath, beforeBytes);
    const digestBefore = await computeBuildInputDigest(fixtureRepoRoot);
    await fs.writeFile(probePath, afterBytes);
    const digestAfter = await computeBuildInputDigest(fixtureRepoRoot);

    if (digestAfter === digestBefore) {
      throw new Error(
        `computeBuildInputDigest did not change when mutating "${probeSegments.join('/')}" ` +
        `for ${entry.packageName} files["${entry.rawEntry}"]. ` +
        'Check INPUT_PATHS and exclusion/metadata filters in scripts/build/build-cache.mjs.',
      );
    }
    expectedContents.set(entry.repoRel, afterBytes);
  }
  return expectedContents;
}

async function assertSnapshotMaterialization(
  snapshot: SnapshotRoots,
  entries: readonly ParsedPublishEntry[],
  expectedContents: ReadonlyMap<string, string>,
): Promise<void> {
  for (const entry of entries) {
    const selectSnapshotRoot = SNAPSHOT_ROOT_SELECTORS[entry.packageDirRel];
    if (!selectSnapshotRoot) {
      throw new Error(
        `No build snapshot root mapping registered for published package "${entry.packageDirRel}". ` +
        'Update createSnapshotUnderLock in scripts/build/build-cache.mjs and SNAPSHOT_ROOT_SELECTORS.',
      );
    }
    const snapshotPackageRoot = selectSnapshotRoot(snapshot);
    const snapshotEntryPath = path.join(snapshotPackageRoot, ...entry.entrySegments);

    let entryStats;
    try {
      entryStats = await fs.lstat(snapshotEntryPath);
    } catch {
      throw new Error(
        `Published path "${entry.repoRel}" (${entry.packageName} files["${entry.rawEntry}"]) ` +
        `was not materialized in build snapshot at "${snapshotEntryPath}". ` +
        'Copy it inside createSnapshotUnderLock in scripts/build/build-cache.mjs.',
      );
    }

    if (entry.isDirectory) {
      if (!entryStats.isDirectory() || entryStats.isSymbolicLink()) {
        throw new Error(
          `Expected materialized directory for "${entry.repoRel}" at "${snapshotEntryPath}".`,
        );
      }
      const probePath = path.join(snapshotEntryPath, DIRECTORY_PROBE_FILE);
      let probeStats;
      try {
        probeStats = await fs.lstat(probePath);
      } catch {
        throw new Error(
          `Published directory "${entry.repoRel}" exists in build snapshot but is missing expected file ` +
          `"${DIRECTORY_PROBE_FILE}" at "${probePath}". ` +
          'Ensure createSnapshotUnderLock in scripts/build/build-cache.mjs copies directory contents.',
        );
      }
      if (!probeStats.isFile() || probeStats.isSymbolicLink()) {
        throw new Error(`Expected regular file inside materialized directory at "${probePath}".`);
      }
      const actualBytes = await fs.readFile(probePath, 'utf8');
      expect(actualBytes).toBe(expectedContents.get(entry.repoRel));
    } else {
      if (!entryStats.isFile() || entryStats.isSymbolicLink()) {
        throw new Error(
          `Expected regular materialized file for "${entry.repoRel}" at "${snapshotEntryPath}".`,
        );
      }
      const actualBytes = await fs.readFile(snapshotEntryPath, 'utf8');
      expect(actualBytes).toBe(expectedContents.get(entry.repoRel));
    }
  }
}

async function verifyPublishedFilesContract(
  fixtureRepoRoot: string,
  entries: readonly ParsedPublishEntry[],
): Promise<void> {
  assertInputRegistration(entries, buildCacheContract.inputPaths);
  const expectedContents = await seedAndVerifyInputDigestSensitivity(fixtureRepoRoot, entries);
  await withBuildSnapshot(
    fixtureRepoRoot,
    async (snapshot) => {
      await assertSnapshotMaterialization(snapshot, entries, expectedContents);
    },
    { build: () => writeBuildOutputs(fixtureRepoRoot) },
  );
}

describe('published package files and build-cache snapshot contract', () => {
  it('registers every non-private workspace package in CLI_RELEASE_PACKAGES', async () => {
    const packagesRoot = path.join(REPO_ROOT, 'packages');
    const dirEntries = await fs.readdir(packagesRoot, { withFileTypes: true });
    const releaseManifests = new Set(CLI_RELEASE_PACKAGES.map((pkg) => pkg.relativePath));

    for (const dirEntry of dirEntries) {
      if (!dirEntry.isDirectory()) {
        continue;
      }
      const relativeManifest = `packages/${dirEntry.name}/package.json`;
      const manifestPath = path.join(packagesRoot, dirEntry.name, 'package.json');
      let raw: string;
      try {
        raw = await fs.readFile(manifestPath, 'utf8');
      } catch {
        continue;
      }
      const manifest = JSON.parse(raw) as PackageManifestLike;
      if (manifest.private === true) {
        continue;
      }
      expect(
        releaseManifests.has(relativeManifest),
        `${relativeManifest} is a public workspace package missing from CLI_RELEASE_PACKAGES ` +
        'in scripts/release/common.mjs (and build-cache snapshot verification).',
      ).toBe(true);
    }
  });

  it('tracks and materializes every non-dist files entry of all generic release packages', async () => {
    const checkedEntries: ParsedPublishEntry[] = [];

    for (const pkg of GENERIC_RELEASE_PACKAGES) {
      const packageDirRel = path.posix.dirname(pkg.relativePath);
      expect(
        SNAPSHOT_ROOT_SELECTORS[packageDirRel],
        `Missing SNAPSHOT_ROOT_SELECTORS entry for ${packageDirRel}.`,
      ).toBeDefined();

      const manifestPath = path.join(REPO_ROOT, ...pkg.relativePath.split('/'));
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as PackageManifestLike;
      expect(
        Array.isArray(manifest.files) && manifest.files.length > 0,
        `${pkg.relativePath} must declare a non-empty files array.`,
      ).toBe(true);

      for (const rawEntry of manifest.files as unknown[]) {
        const parsed = await parsePublishedFileEntry(
          pkg.name,
          packageDirRel,
          rawEntry,
          async (repoSegments) => {
            const diskPath = path.join(REPO_ROOT, ...repoSegments);
            const stats = await fs.lstat(diskPath);
            if (stats.isSymbolicLink()) {
              throw new Error(`Published entry "${repoSegments.join('/')}" must not be a symlink.`);
            }
            if (stats.isDirectory()) {
              return 'directory';
            }
            if (stats.isFile()) {
              return 'file';
            }
            throw new Error(`Published entry "${repoSegments.join('/')}" must be a regular file or directory.`);
          },
        );
        if (parsed) {
          checkedEntries.push(parsed);
        }
      }
    }

    expect(checkedEntries.length).toBeGreaterThan(0);
    const fixtureRepoRoot = await createRepo();
    await verifyPublishedFilesContract(fixtureRepoRoot, checkedEntries);
  });

  it('rejects unregistered published files, excluded paths, uncopied paths, and empty snapshot dirs', async () => {
    const fixtureRepoRoot = await createRepo();

    // 1. Unregistered non-dist file fails INPUT_PATHS registration.
    const unregistered = await parsePublishedFileEntry(
      '@lesliechan721/agent-skill-eval',
      'packages/agent-skill-eval',
      'UNREGISTERED-PUBLISH-PROBE.md',
    );
    await expect(
      verifyPublishedFilesContract(fixtureRepoRoot, [unregistered!]),
    ).rejects.toThrow(/missing from buildCacheContract\.inputPaths[\s\S]*scripts\/build\/build-cache\.mjs/u);

    // 2. Registered path matched by build-cache exclusion fails digest sensitivity.
    const excluded = await parsePublishedFileEntry(
      '@lesliechan721/aw-plugin-core',
      'packages/plugin-core',
      'schemas/node_modules/probe.txt',
    );
    await expect(
      verifyPublishedFilesContract(fixtureRepoRoot, [excluded!]),
    ).rejects.toThrow(/computeBuildInputDigest did not change/u);

    // 3. Registered and digest-sensitive dir not copied by createSnapshotUnderLock fails snapshot check.
    const uncopied = await parsePublishedFileEntry(
      '@lesliechan721/aw-plugin-core',
      'packages/plugin-core',
      'src/',
    );
    await expect(
      verifyPublishedFilesContract(fixtureRepoRoot, [uncopied!]),
    ).rejects.toThrow(/was not materialized in build snapshot[\s\S]*createSnapshotUnderLock/u);

    // 4. Snapshot directory created empty without inner contents fails directory content check.
    const emptyDirRoot = path.join(fixtureRepoRoot, '.empty-dir-snapshot-check');
    const emptySchemasDir = path.join(emptyDirRoot, 'core', 'schemas');
    await fs.mkdir(emptySchemasDir, { recursive: true });
    const schemasEntry = await parsePublishedFileEntry(
      '@lesliechan721/aw-plugin-core',
      'packages/plugin-core',
      'schemas/',
    );
    await expect(
      assertSnapshotMaterialization(
        {
          cliPackageRoot: path.join(emptyDirRoot, 'cli'),
          evalPackageRoot: path.join(emptyDirRoot, 'eval'),
          corePackageRoot: path.join(emptyDirRoot, 'core'),
        },
        [schemasEntry!],
        new Map([[schemasEntry!.repoRel, 'expected-probe-bytes\n']]),
      ),
    ).rejects.toThrow(/missing expected file/u);
  });

  it('fails closed on unsupported globs, negations, backslashes, and escaping entries', async () => {
    for (const invalidEntry of [
      'assets/*.json',
      '!dist/debug.js',
      '../LICENSE',
      '/abs/path.md',
      'C:README.md',
      'schemas\\file.json',
      ' README.md ',
      '',
    ]) {
      await expect(
        parsePublishedFileEntry('@lesliechan721/aw', 'packages/cli', invalidEntry),
      ).rejects.toThrow(/unsupported entry|invalid/u);
    }
  });
});
