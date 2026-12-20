import type { Dirent, Stats } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import fs from 'fs-extra';

const osMetadataRules: typeof import('../schemas/os-metadata-files.json') =
  createRequire(import.meta.url)('../schemas/os-metadata-files.json');

const OS_METADATA_EXACT_NAMES = new Set<string>(osMetadataRules.exactNames);
const OS_METADATA_CASE_INSENSITIVE_NAMES = new Set<string>(osMetadataRules.caseInsensitiveNames);
const OS_METADATA_PREFIXES: readonly string[] = osMetadataRules.prefixes;

function asciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/gu, (char) => char.toLowerCase());
}

export async function createOrdinaryTempDir(
  parentDir: string,
  prefix: string,
): Promise<string> {
  if (!prefix || prefix.includes('/') || prefix.includes('\\') || prefix === '.' || prefix === '..') {
    throw new RangeError('createOrdinaryTempDir prefix must be a non-empty single path segment.');
  }
  // Node's mkdtemp does not add the Windows extended-length prefix itself.
  const created = await fs.mkdtemp(path.toNamespacedPath(path.join(parentDir, prefix)));
  return path.join(parentDir, path.basename(created));
}

export interface PathInsideOptions {
  /** Whether `candidate === root` counts as inside (default: `true`). */
  allowEqual?: boolean;
  /** Path implementation to evaluate against (default: host `node:path`). */
  pathApi?: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;
}

/**
 * Cross-OS safe containment check for two comparable paths.
 * Rejects parent traversal (`..` / `..${sep}...`) and Windows cross-drive
 * relative results (`path.isAbsolute(relative)`), while accepting legitimate
 * sibling names that start with two dots (such as `..foo`).
 */
export function isPathInside(
  root: string,
  candidate: string,
  options: PathInsideOptions = {},
): boolean {
  const { allowEqual = true, pathApi = path } = options;
  const relative = pathApi.relative(root, candidate);
  if (relative === '') return allowEqual;
  return relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative);
}

/**
 * Pure basename check for OS-generated filesystem metadata files
 * (macOS Finder / AppleDouble, Windows Explorer, Linux KDE Dolphin).
 *
 * Security note: matching this predicate alone does NOT authorize ignoring a
 * path. Callers must also verify the node is a non-symlink regular file
 * (prefer `readDirectoryEntries`, `readDirectoryNames`, or
 * `copyFilterExcludingOsMetadata`).
 */
export function isOsMetadataFileName(name: string): boolean {
  if (OS_METADATA_EXACT_NAMES.has(name)) return true;
  for (const prefix of OS_METADATA_PREFIXES) {
    if (name.length > prefix.length && name.startsWith(prefix)) return true;
  }
  return OS_METADATA_CASE_INSENSITIVE_NAMES.has(asciiLowerCase(name));
}

/**
 * True only when a directory entry is a non-symlink regular file whose basename
 * matches the shared cross-OS metadata rule set.
 */
export function isIgnoredOsMetadataDirent(
  entry: Pick<Dirent, 'name' | 'isFile' | 'isSymbolicLink'>,
): boolean {
  return !entry.isSymbolicLink() && entry.isFile() && isOsMetadataFileName(entry.name);
}

/**
 * True only when an `lstat` result represents a non-symlink regular file whose
 * basename matches the shared cross-OS metadata rule set.
 */
export function isIgnoredOsMetadataStat(
  name: string,
  stat: Pick<Stats, 'isFile' | 'isSymbolicLink'>,
): boolean {
  return !stat.isSymbolicLink() && stat.isFile() && isOsMetadataFileName(name);
}

export interface ReadDirectoryOptions {
  /**
   * - `'ignore'` (default): omit non-symlink regular OS metadata files while
   *   preserving symlinks, directories, and special nodes with matching names.
   * - `'include'`: return all physical entries untouched (for explicit physical
   *   operations such as recursive deletion, lock directories, or tree accounting).
   */
  osMetadata?: 'ignore' | 'include';
}

export async function readDirectoryEntries(
  directory: string,
  options: ReadDirectoryOptions = {},
): Promise<Dirent[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  if (options.osMetadata === 'include') return entries;
  const filtered: Dirent[] = [];
  for (const entry of entries) {
    if (!isOsMetadataFileName(entry.name)) {
      filtered.push(entry);
      continue;
    }
    if (entry.isSymbolicLink()) {
      filtered.push(entry);
      continue;
    }
    if (entry.isFile()) continue;
    if (
      entry.isDirectory()
      || entry.isFIFO()
      || entry.isSocket()
      || entry.isBlockDevice()
      || entry.isCharacterDevice()
    ) {
      filtered.push(entry);
      continue;
    }
    // Fallback for filesystems returning DT_UNKNOWN (e.g. XFS/NFS/FUSE):
    // lstat only matched candidate names so normal entries pay zero extra I/O.
    const stat = await fs.lstat(path.join(directory, entry.name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && isIgnoredOsMetadataStat(entry.name, stat)) continue;
    if (stat) filtered.push(entry);
  }
  return filtered;
}

export async function readDirectoryNames(
  directory: string,
  options: ReadDirectoryOptions = {},
): Promise<string[]> {
  if (options.osMetadata === 'include') {
    return fs.readdir(directory);
  }
  const entries = await readDirectoryEntries(directory, options);
  return entries.map((entry) => entry.name);
}

export function readDirectoryEntriesSync(
  directory: string,
  options: ReadDirectoryOptions = {},
): Dirent[] {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (options.osMetadata === 'include') return entries;
  const filtered: Dirent[] = [];
  for (const entry of entries) {
    if (!isOsMetadataFileName(entry.name)) {
      filtered.push(entry);
      continue;
    }
    if (entry.isSymbolicLink()) {
      filtered.push(entry);
      continue;
    }
    if (entry.isFile()) continue;
    if (
      entry.isDirectory()
      || entry.isFIFO()
      || entry.isSocket()
      || entry.isBlockDevice()
      || entry.isCharacterDevice()
    ) {
      filtered.push(entry);
      continue;
    }
    try {
      const stat = fs.lstatSync(path.join(directory, entry.name));
      if (isIgnoredOsMetadataStat(entry.name, stat)) continue;
      filtered.push(entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  return filtered;
}

/**
 * Filter predicate for `fs-extra`'s `fs.copy(src, dest, { filter })`.
 * Omits non-symlink regular OS metadata files while keeping symlinks,
 * directories, and special nodes so downstream security checks still catch them.
 */
export async function copyFilterExcludingOsMetadata(sourcePath: string): Promise<boolean> {
  const name = path.basename(sourcePath);
  if (!isOsMetadataFileName(name)) return true;
  const stat = await fs.lstat(sourcePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return !(stat && isIgnoredOsMetadataStat(name, stat));
}
