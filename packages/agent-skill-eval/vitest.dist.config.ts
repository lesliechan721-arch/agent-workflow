import { vitestWorkerOptions } from '../cli/scripts/test-workers.mjs';

import { defineConfig } from 'vitest/config'

import { runtimeServer } from '../cli/vitest.config.js'

export default defineConfig({
  test: {
    server: runtimeServer,
    environment: 'node',
    include: ['tests/dist-contract/**/*.test.ts'],
    pool: 'forks',
    fileParallelism: true,
    ...vitestWorkerOptions({ defaultWorkers: 2 }),
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
})
