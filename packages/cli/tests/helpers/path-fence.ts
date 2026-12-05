import fs from 'node:fs';
import path from 'node:path';

export type TestRootAccess = 'read' | 'write';
export type TestRootKind = 'readonlyFixture' | 'writableState';

export interface RegisteredTestRoot {
  path: string;
  sources: string[];
}

export interface RegisteredTestRootsSnapshot {
  readonlyFixtureRoots: RegisteredTestRoot[];
  writableStateRoots: RegisteredTestRoot[];
}

export interface TestRootRegistry {
  readonlyFixtureRoots: Map<string, Set<string>>;
  writableStateRoots: Map<string, Set<string>>;
}

export interface TestPathFenceCheck {
  path: string;
  source: string;
  access: TestRootAccess;
  recommendedFix?: string;
}

export interface TestPathFenceErrorDetails {
  access: TestRootAccess;
  source: string;
  unsafePath: string;
  normalizedUnsafePath: string;
  reason: 'outsideRegisteredRoots' | 'writeToReadOnlyRoot';
  conflictingRoot?: RegisteredTestRoot;
  registeredRoots: RegisteredTestRootsSnapshot;
  recommendedFix: string;
}

function sanitizeSource(source: string): string {
  const trimmed = source.trim();
  return trimmed === '' ? 'unknown' : trimmed;
}

function formatSources(sources: readonly string[]): string {
  if (sources.length === 0) {
    return '';
  }

  return ` (sources: ${sources.join(', ')})`;
}

function formatRootList(roots: readonly RegisteredTestRoot[]): string {
  if (roots.length === 0) {
    return '- <none>';
  }

  return roots
    .map((root) => `- ${root.path}${formatSources(root.sources)}`)
    .join('\n');
}

function defaultRecommendedFix(access: TestRootAccess): string {
  if (access === 'read') {
    return '用 registerReadonlyFixtureRoot() 或 runWithRepositoryCwdAsReadOnly() 登记只读输入根。';
  }

  return '用 createIsolatedTestEnv()、registerWritableStateRoot() 或 withSafeTestCwd() 把写入目标放进测试安全根。';
}

const MAX_LIKELY_EXISTING_ENTRIES = 1024;
// Pure existence hint to avoid a redundant existsSync before realpathSync.native;
// every call still executes realpathSync.native on the live filesystem.
const likelyExistingPaths = new Set<string>();

function rememberExistingPath(candidatePath: string): void {
  if (likelyExistingPaths.size >= MAX_LIKELY_EXISTING_ENTRIES) {
    likelyExistingPaths.clear();
  }
  likelyExistingPaths.add(candidatePath);
}

export function normalizeAbsolutePath(inputPath: string): string {
  const resolvedPath = path.resolve(inputPath);
  let currentPath = resolvedPath;
  const trailingSegments: string[] = [];

  while (true) {
    const hinted = likelyExistingPaths.has(currentPath);
    if (hinted || fs.existsSync(currentPath)) {
      try {
        const normalizedAncestor = fs.realpathSync.native(currentPath);
        rememberExistingPath(currentPath);
        return trailingSegments.length === 0
          ? path.normalize(normalizedAncestor)
          : path.normalize(path.join(normalizedAncestor, ...trailingSegments));
      } catch {
        likelyExistingPaths.delete(currentPath);
        if (!hinted || fs.existsSync(currentPath)) {
          return trailingSegments.length === 0
            ? path.normalize(currentPath)
            : path.normalize(path.join(currentPath, ...trailingSegments));
        }
      }
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return trailingSegments.length === 0
        ? path.normalize(resolvedPath)
        : path.normalize(path.join(currentPath, ...trailingSegments));
    }

    trailingSegments.unshift(path.basename(currentPath));
    currentPath = parentPath;
  }
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  if (candidatePath === rootPath) {
    return true;
  }

  const prefix = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
  if (candidatePath.startsWith(prefix)) {
    return true;
  }

  if (process.platform !== 'win32') {
    return false;
  }

  const relativePath = path.relative(rootPath, candidatePath);
  return relativePath === '' || (
    relativePath !== '..' &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
  );
}

function hasMatchingRoot(
  rootMap: Map<string, Set<string>>,
  candidatePath: string,
): boolean {
  if (rootMap.has(candidatePath)) {
    return true;
  }

  for (const registeredPath of rootMap.keys()) {
    if (isPathInsideRoot(registeredPath, candidatePath)) {
      return true;
    }
  }

  return false;
}

function addRoot(
  rootMap: Map<string, Set<string>>,
  rootPath: string,
  source?: string,
): string {
  const normalizedPath = normalizeAbsolutePath(rootPath);
  const currentSources = rootMap.get(normalizedPath) ?? new Set<string>();
  if (source) {
    currentSources.add(sanitizeSource(source));
  }
  rootMap.set(normalizedPath, currentSources);
  return normalizedPath;
}

function snapshotRootMap(rootMap: Map<string, Set<string>>): RegisteredTestRoot[] {
  return [...rootMap.entries()]
    .map(([registeredPath, sources]) => ({
      path: registeredPath,
      sources: [...sources].sort(),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function findBestMatchingRoot(
  rootMap: Map<string, Set<string>>,
  candidatePath: string,
): RegisteredTestRoot | undefined {
  let bestMatch: RegisteredTestRoot | undefined;

  for (const [registeredPath, sources] of rootMap.entries()) {
    if (!isPathInsideRoot(registeredPath, candidatePath)) {
      continue;
    }

    if (!bestMatch || registeredPath.length > bestMatch.path.length) {
      bestMatch = {
        path: registeredPath,
        sources: [...sources].sort(),
      };
    }
  }

  return bestMatch;
}

function formatReason(details: TestPathFenceErrorDetails): string {
  if (details.reason === 'writeToReadOnlyRoot' && details.conflictingRoot) {
    return `path is only registered as a read-only fixture root: ${details.conflictingRoot.path}${formatSources(details.conflictingRoot.sources)}`;
  }

  return 'path is outside every registered test root';
}

function buildErrorMessage(details: TestPathFenceErrorDetails): string {
  return [
    `Unsafe test ${details.access} path: ${details.normalizedUnsafePath}`,
    `source: ${details.source}`,
    `reason: ${formatReason(details)}`,
    'registered writable state roots:',
    formatRootList(details.registeredRoots.writableStateRoots),
    'registered read-only fixture roots:',
    formatRootList(details.registeredRoots.readonlyFixtureRoots),
    `recommended fix: ${details.recommendedFix}`,
  ].join('\n');
}

export class TestPathFenceError extends Error {
  readonly details: TestPathFenceErrorDetails;

  constructor(details: TestPathFenceErrorDetails) {
    super(buildErrorMessage(details));
    this.name = 'TestPathFenceError';
    this.details = details;
  }
}

export function createPathFenceRegistry(): TestRootRegistry {
  return {
    readonlyFixtureRoots: new Map<string, Set<string>>(),
    writableStateRoots: new Map<string, Set<string>>(),
  };
}

export function registerReadonlyFixtureRoot(
  registry: TestRootRegistry,
  rootPath: string,
  source = 'registerReadonlyFixtureRoot()',
): string {
  return addRoot(registry.readonlyFixtureRoots, rootPath, source);
}

export function registerWritableStateRoot(
  registry: TestRootRegistry,
  rootPath: string,
  source = 'registerWritableStateRoot()',
): string {
  return addRoot(registry.writableStateRoots, rootPath, source);
}

export function listRegisteredRoots(
  registry: TestRootRegistry,
): RegisteredTestRootsSnapshot {
  return {
    readonlyFixtureRoots: snapshotRootMap(registry.readonlyFixtureRoots),
    writableStateRoots: snapshotRootMap(registry.writableStateRoots),
  };
}

function assertPathWithinRoots(
  registry: TestRootRegistry,
  check: TestPathFenceCheck,
): string {
  const normalizedPath = normalizeAbsolutePath(check.path);
  if (hasMatchingRoot(registry.writableStateRoots, normalizedPath)) {
    return normalizedPath;
  }

  if (check.access === 'read') {
    if (hasMatchingRoot(registry.readonlyFixtureRoots, normalizedPath)) {
      return normalizedPath;
    }
  } else {
    const readonlyMatch = findBestMatchingRoot(registry.readonlyFixtureRoots, normalizedPath);
    if (readonlyMatch) {
      throw new TestPathFenceError({
        access: check.access,
        source: sanitizeSource(check.source),
        unsafePath: check.path,
        normalizedUnsafePath: normalizedPath,
        reason: 'writeToReadOnlyRoot',
        conflictingRoot: readonlyMatch,
        registeredRoots: listRegisteredRoots(registry),
        recommendedFix: check.recommendedFix ?? defaultRecommendedFix(check.access),
      });
    }
  }

  throw new TestPathFenceError({
    access: check.access,
    source: sanitizeSource(check.source),
    unsafePath: check.path,
    normalizedUnsafePath: normalizedPath,
    reason: 'outsideRegisteredRoots',
    registeredRoots: listRegisteredRoots(registry),
    recommendedFix: check.recommendedFix ?? defaultRecommendedFix(check.access),
  });
}

export function assertPathWithinReadableRoots(
  registry: TestRootRegistry,
  check: Omit<TestPathFenceCheck, 'access'>,
): string {
  return assertPathWithinRoots(registry, {
    ...check,
    access: 'read',
  });
}

export function assertPathWithinWritableRoots(
  registry: TestRootRegistry,
  check: Omit<TestPathFenceCheck, 'access'>,
): string {
  return assertPathWithinRoots(registry, {
    ...check,
    access: 'write',
  });
}
