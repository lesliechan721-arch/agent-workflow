import { stat } from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';

type ProjectPathProbe = 'present' | 'stale-missing' | 'unknown';

interface ProjectPathIO {
  stat(target: string): Promise<{ isDirectory(): boolean }>;
  readDirectoryNames(target: string): Promise<string[]>;
}

/** A missing checkout is not evidence of deletion if its volume may be offline. */
export async function probeRecordedClaudeProjectPath(
  projectPath: string,
  pathApi = path,
  io: ProjectPathIO = { stat, readDirectoryNames },
): Promise<ProjectPathProbe> {
  const windows = pathApi.sep === '\\';
  const { root } = pathApi.parse(projectPath);
  if (!pathApi.isAbsolute(projectPath) || projectPath.includes('\0') || projectPath.split(/[\\/]/u).includes('..')
    || windows && (root.length === 1 || /^[\\/]{2}[?.][\\/]/u.test(root))) return 'unknown';

  const target = pathApi.resolve(projectPath);
  const parts = target.split(pathApi.sep).filter(Boolean);
  // /Volumes/<volume>, /mnt/<volume> and /media/<user>/<volume> can
  // remain as empty directories when the drive is disconnected.
  const mountDepth = parts[0] === 'media' ? 3 : parts[0] === 'Volumes' || parts[0] === 'mnt' ? 2 : 0;
  const mount = !windows && mountDepth ? pathApi.join(root, ...parts.slice(0, mountDepth)) : undefined;
  let current = target;
  while (true) {
    try {
      if (!(await io.stat(current)).isDirectory()) return 'unknown';
      if (current === target) return 'present';
      if (current === mount && !(await io.readDirectoryNames(current)).length) return 'unknown';
      return 'stale-missing';
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return 'unknown';
    }
    if (current === root || current === mount) return 'unknown';
    current = windows ? root : pathApi.dirname(current);
    if (!windows && current === root) return 'unknown';
  }
}
