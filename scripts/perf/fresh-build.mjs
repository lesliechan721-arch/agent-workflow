import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { inspectBuildCache } from '../build/build-cache.mjs';

export async function requireFreshBuild(repoRoot) {
  if (!process.env.npm_execpath?.trim()) {
    throw new Error(
      `Cannot verify the build in ${repoRoot}: npm_execpath is missing. Run this command through pnpm (e.g. pnpm perf:compare or pnpm test:perf:gate).`,
    );
  }
  try {
    const inspection = await inspectBuildCache(repoRoot);
    if (!inspection.reusable) throw new Error(inspection.reason);
    const entry = await readFile(path.join(repoRoot, 'packages/cli/dist/index.js'));
    return {
      buildFresh: true,
      buildGenerationId: inspection.stamp.generationId,
      buildOutputDigest: inspection.stamp.outputDigest,
      cliEntrySha256: createHash('sha256').update(entry).digest('hex'),
    };
  } catch (error) {
    throw new Error(`Cannot verify the build in ${repoRoot}: ${error.message}. Run pnpm build in that worktree.`, { cause: error });
  }
}
