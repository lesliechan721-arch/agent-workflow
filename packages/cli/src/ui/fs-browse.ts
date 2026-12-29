import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { resolveRequiredCanonicalRepoRoot } from '../utils/state-paths.js';
import { ApiError, check } from './request.js';
import type { ProjectAvailability } from './ui-contract.js';

export async function directory(input: unknown, cwd: string): Promise<string> {
  check(typeof input === 'string' && input && !input.includes('\0'));
  // Preserve the host's symlink/.. traversal order until stat and realpath.
  const requested = path.isAbsolute(input) ? input : cwd + path.sep + input;
  const info = await stat(requested).catch(() => null);
  if (!info) throw new ApiError('pathNotFound');
  if (!info.isDirectory()) throw new ApiError('notADirectory');
  return realpath(requested);
}

export async function resolveProject(input: unknown, cwd: string): Promise<string> {
  const dir = await directory(input, cwd);
  return resolveRequiredCanonicalRepoRoot(dir).catch(() => { throw new ApiError('projectRootUnavailable'); });
}

export async function availability(root: string): Promise<ProjectAvailability> {
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) return 'missing';
  const actual = await resolveRequiredCanonicalRepoRoot(root).catch(() => null);
  return actual === root ? 'ready' : 'notRepository';
}
