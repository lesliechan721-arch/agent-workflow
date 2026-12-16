import { vitestWorkerOptions } from './scripts/test-workers.mjs';

import { defineConfig } from 'vitest/config';

import { runtimeServer } from './vitest.config.js';

export default defineConfig({
  test: {
    server: runtimeServer,
    environment: 'node',
    include: [
      'tests/integration/authoring-tools.test.ts',
      'tests/integration/authoring-tools-validation.dist.test.ts',
      'tests/integration/authoring-tools-profiles.dist.test.ts',
      'tests/integration/authoring-tools-contracts.dist.test.ts',
      'tests/dist-contract/**/*.test.ts',
    ],
    setupFiles: ['tests/setup/test-isolation.ts'],
    pool: 'forks',
    fileParallelism: true,
    ...vitestWorkerOptions({ defaultWorkers: 2 }),
    hookTimeout: 120_000,
    testTimeout: 120_000,
  },
});
