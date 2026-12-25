import fs from 'node:fs/promises';
import { digest, EvalError, json, safePath } from '../common.js';
import { sessionEndpoint } from '../drivers/auth.js';
import type { EvalAgentRef } from '../types.js';

export function matching(condition: unknown): asserts condition {
  if (!condition) throw new EvalError('resumeConfigMismatch',
    'Restore the original configuration, sources and frozen snapshots, or start a new output directory.', 2);
}

export async function snapshot<T>(dir: string, name: string): Promise<T> {
  try {
    return await json<T>(await safePath(dir, name));
  } catch {
    matching(false);
  }
}

export async function verifySnapshot(dir: string, file: string, current: unknown) {
  matching(digest(await snapshot(dir, file)) === digest(JSON.parse(JSON.stringify(current))));
}

export async function agentBindings(agents: EvalAgentRef[]) {
  const unique = new Map(agents.map(agent => [digest(agent), agent]));
  return Promise.all([...unique].map(async ([identity, agent]) =>
    ({ identity, ...await sessionEndpoint(agent) })));
}

// A resumed directory can contain user files. Remove only this job's known checkpoints.
export async function clearCheckpoints(dir: string, names: string[]) {
  for (const name of names) await fs.rm(await safePath(dir, name), { force: true });
  await fs.rmdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
  });
}
