import { vitestWorkerOptions } from '../cli/scripts/test-workers.mjs';

import { defineConfig } from 'vitest/config';

import { runtimeServer } from '../cli/vitest.config.js';

const pureTests = ['tests/unit/pure.test.ts'];
const processTests = [
  'tests/unit/runtime-contract.test.ts',
  'tests/unit/process.test.ts',
  'tests/unit/drivers.test.ts',
  'tests/unit/run.test.ts',
];
const common = {
  server: runtimeServer,
  environment: 'node' as const,
  testTimeout: 60_000,
  hookTimeout: 15_000,
};

export default defineConfig({
  test: {
    ...vitestWorkerOptions(),
    projects: [
      {
        test: {
          ...common,
          name: 'pure',
          include: pureTests,
          setupFiles: ['tests/setup/test-isolation-pure.ts'],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          ...common,
          name: 'filesystem-isolated',
          include: ['tests/unit/**/*.test.ts'],
          exclude: [...pureTests, ...processTests],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          ...common,
          name: 'process-lifecycle',
          include: processTests,
          pool: 'forks',
          poolOptions: { forks: { singleFork: true } },
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
