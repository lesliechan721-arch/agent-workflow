import { vitestWorkerOptions } from './scripts/test-workers.mjs';

import { defineConfig } from 'vitest/config';

import { runtimeServer } from './vitest.config.js';

export default defineConfig({
  test: {
    server: {
      // Let Node load compiled snapshots whose source maps reference files outside dist.
      deps: { external: [...runtimeServer.deps.external, /[/\\]\.release[/\\]build-snapshots[/\\]/u] },
    },
    environment: 'node',
    include: ['tests/smoke/**/*.ts'],
    setupFiles: ['tests/setup/test-isolation.ts', 'tests/setup/test-isolation-smoke.ts'],
    // Smoke cases exercise real build/pack commands that rewrite the repo-level dist outputs.
    fileParallelism: false,
    ...vitestWorkerOptions({ serial: true }),
    hookTimeout: 120000,
    testTimeout: 120000,
    coverage: {
      reporter: ['text', 'html'],
    },
  },
});
