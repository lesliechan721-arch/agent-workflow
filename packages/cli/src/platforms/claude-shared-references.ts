import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';

type ProjectPathProbe = 'present' | 'stale-missing' | 'unknown';

interface ProjectPathIO {
  stat(target: string): Promise<{ isDirectory(): boolean }>;
  lstat(target: string): Promise<{ isSymbolicLink(): boolean }>;
  realpath?(target: string): Promise<string>;
  readDirectoryNames(target: string): Promise<string[]>;
}

function posixMountRoot(target: string, pathApi: typeof path): string | undefined {
  const { root } = pathApi.parse(target);
  const parts = target.split(pathApi.sep).filter(Boolean);
  // /Volumes/<volume> (case-insensitive on macOS), /mnt/<volume>, /media/<user>/<volume>,
  // and /run/media/<user>/<volume> can remain as empty directories when disconnected.
  const depth = parts[0] === 'run' && parts[1] === 'media' ? 4
    : parts[0] === 'media' ? 3
      : parts[0]?.toLowerCase() === 'volumes' || parts[0] === 'mnt' ? 2 : 0;
  return depth ? pathApi.join(root, ...parts.slice(0, depth)) : undefined;
}

/** A missing checkout is not evidence of deletion if its volume may be offline. */
export async function probeRecordedClaudeProjectPath(
  projectPath: string,
  pathApi = path,
  io: ProjectPathIO = { stat, lstat, realpath, readDirectoryNames },
): Promise<ProjectPathProbe> {
  const windows = pathApi.sep === '\\';
  const { root } = pathApi.parse(projectPath);
  if (!pathApi.isAbsolute(projectPath) || projectPath.includes('\0') || projectPath.split(/[\\/]/u).includes('..')
    || windows && (root.length === 1 || /^[\\/]{2}[?.][\\/]/u.test(root))) return 'unknown';

  const target = pathApi.resolve(projectPath);
  const mount = windows ? undefined : posixMountRoot(target, pathApi);
  let current = target;
  while (true) {
    try {
      if (!(await io.stat(current)).isDirectory()) return 'unknown';
      if (current === target) return 'present';
      if (!windows) {
        if (current === mount && !(await io.readDirectoryNames(current)).length) return 'unknown';
        if (!io.realpath) return 'unknown';
        const resolved = await io.realpath(current);
        if (resolved === pathApi.parse(resolved).root) return 'unknown';
        const canonicalTarget = pathApi.join(resolved, pathApi.relative(current, target));
        const resolvedMount = posixMountRoot(canonicalTarget, pathApi);
        if (resolvedMount) {
          const relative = pathApi.relative(resolvedMount, resolved);
          if (relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) return 'unknown';
          if (resolved === resolvedMount && (resolved !== current || current !== mount)
            && !(await io.readDirectoryNames(resolved)).length) return 'unknown';
        }
      }
      return 'stale-missing';
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return 'unknown';
      try {
        await io.lstat(current);
        // Existing non-resolvable entries (e.g. dangling symlinks) may point to an offline volume.
        return 'unknown';
      } catch (lstatError) {
        if (!['ENOENT', 'ENOTDIR'].includes((lstatError as NodeJS.ErrnoException).code ?? '')) return 'unknown';
      }
    }
    if (current === root || current === mount) return 'unknown';
    const parent = pathApi.dirname(current);
    if (parent === current || (!windows && parent === root)) return 'unknown';
    current = parent;
  }
}
