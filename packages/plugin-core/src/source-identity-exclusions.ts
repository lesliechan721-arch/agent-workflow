import path from 'node:path';

export const SOURCE_IDENTITY_EXCLUDED_DIRECTORIES = new Set([
  '.git',
  '.aw',
  'node_modules',
  'evals',
  'reports',
]);

export const SOURCE_IDENTITY_EXCLUDED_FILES = new Set([
  'AGENTS.md',
  'CLAUDE.md',
]);

const SOURCE_IDENTITY_EXCLUDED_NAMES_LOWER = new Set([
  ...[...SOURCE_IDENTITY_EXCLUDED_DIRECTORIES].map((name) => name.toLowerCase()),
  ...[...SOURCE_IDENTITY_EXCLUDED_FILES].map((name) => name.toLowerCase()),
]);

export function isSourceIdentityExcludedName(name: string): boolean {
  return SOURCE_IDENTITY_EXCLUDED_DIRECTORIES.has(name)
    || SOURCE_IDENTITY_EXCLUDED_FILES.has(name);
}

export function isSourceIdentityExcludedNameCaseInsensitive(name: string): boolean {
  return SOURCE_IDENTITY_EXCLUDED_NAMES_LOWER.has(name.toLowerCase());
}

export function findSourceIdentityExcludedSegment(relativePath: string): string | undefined {
  const normalized = relativePath.startsWith('./') ? relativePath.slice(2) : relativePath;
  return normalized.split('/').find((segment) => isSourceIdentityExcludedNameCaseInsensitive(segment));
}

export function assertNotSourceIdentityExcludedPath(relativePath: string, fieldName: string): void {
  const excluded = findSourceIdentityExcludedSegment(relativePath);
  if (excluded) {
    throw new Error(
      `Invalid ${fieldName}: source path "${relativePath}" must not enter or target "${excluded}" (excluded from Catalog sourceIdentity).`,
    );
  }
}

export function assertNotSourceIdentityExcludedRealPath(
  rootRealPath: string,
  targetRealPath: string,
  displayPath: string,
  fieldName: string,
): void {
  const relative = path.relative(rootRealPath, targetRealPath).split(path.sep).join('/');
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    throw new Error(
      `Invalid ${fieldName}: resolved path for "${displayPath}" escapes the plugin root.`,
    );
  }
  const excluded = findSourceIdentityExcludedSegment(relative);
  if (excluded) {
    throw new Error(
      `Invalid ${fieldName}: resolved source path "${relative}" (for "${displayPath}") must not enter or target "${excluded}" (excluded from Catalog sourceIdentity).`,
    );
  }
}
