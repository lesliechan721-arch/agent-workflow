import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { inspectBuildCache } from '../build/build-cache.mjs';

export async function requireFreshBuild(repoRoot) {
  try {
    const inspection = await inspectBuildCache(repoRoot);
    if (!inspection.reusable) throw new Error(inspection.reason);
    const entry = await readFile(path.join(repoRoot, 'packages/cli/dist/index.js'));
    return {
      buildFresh: true,
      buildGenerationId: inspection.stamp.generationId,
      cliEntrySha256: createHash('sha256').update(entry).digest('hex'),
    };
  } catch (error) {
    throw new Error(`Cannot verify the build in ${repoRoot}: ${error.message}. Run pnpm build in that worktree.`, { cause: error });
  }
}
