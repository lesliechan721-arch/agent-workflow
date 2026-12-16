import { vitestWorkerOptions } from './scripts/test-workers.mjs';

import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// vite-node lacks import.meta.resolve. Keep the runtime barrel transformable
// for vi.spyOn and let Node resolve the helper from its own ESM module.
export const runtimeServer = {
  deps: { external: [/[/\\](?:process-runtime[/\\]dist|dist[/\\]process-runtime)[/\\]windows-job\.js$/u] },
};

const pureTests = [
  'tests/unit/command-options.test.ts',
  'tests/unit/command-receipt.test.ts',
  'tests/unit/hooks-contract.test.ts',
  'tests/unit/platform-support.test.ts',
  'tests/unit/template-engine.test.ts',
];
const processTests = [
  'tests/unit/process-tree.test.ts',
  'tests/unit/vitest-process-runtime-dependency.test.ts',
  'tests/unit/test-command-diagnostics.test.ts',
  'tests/unit/native-cli.test.ts',
  'tests/unit/plugin-scripts.test.ts',
  'tests/unit/plugin-config-suggestion-runner.test.ts',
  'tests/unit/managed-command-materialization.test.ts',
  'tests/unit/artifact-renderer.test.ts',
  'tests/unit/process-lock.test.ts',
  'tests/integration/aw-home-mutation-command-lock.test.ts',
];
const distContractTests = [
  'tests/integration/authoring-tools.test.ts',
  'tests/integration/authoring-tools-validation.dist.test.ts',
  'tests/integration/authoring-tools-profiles.dist.test.ts',
  'tests/integration/authoring-tools-contracts.dist.test.ts',
];
const common = {
  environment: 'node' as const,
  testTimeout: 15_000,
  hookTimeout: 15_000,
  coverage: {
    reporter: ['text', 'html'] as const,
  },
};

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@lesliechan721\/aw-plugin-core\/semver$/u,
        replacement: fileURLToPath(new URL('../plugin-core/src/strict-semver.ts', import.meta.url)),
      },
      {
        find: /^@lesliechan721\/aw-plugin-core\/manifest$/u,
        replacement: fileURLToPath(new URL('../plugin-core/src/manifest.ts', import.meta.url)),
      },
      {
        find: /^@lesliechan721\/aw-plugin-core\/fs-entries$/u,
        replacement: fileURLToPath(new URL('../plugin-core/src/fs-entries.ts', import.meta.url)),
      },
      {
        find: /^@lesliechan721\/aw-plugin-core$/u,
        replacement: fileURLToPath(new URL('../plugin-core/src/index.ts', import.meta.url)),
      },
    ],
  },
  test: {
    server: runtimeServer,
    ...vitestWorkerOptions(),
    slowTestThreshold: 2_000,
    projects: [
      {
        extends: true,
        test: {
          ...common,
          name: 'pure',
          include: pureTests,
          setupFiles: ['tests/setup/test-isolation-pure.ts'],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          ...common,
          name: 'filesystem-isolated',
          include: ['tests/unit/**/*.test.ts'],
          exclude: [...pureTests, ...processTests],
          setupFiles: ['tests/setup/test-isolation.ts'],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          ...common,
          name: 'integration',
          // Windows CI runners experience periodic multi-second I/O and process-creation
          // stalls; give integration tests 2x default headroom without loosening unit/POSIX budgets.
          testTimeout: process.platform === 'win32' ? 30_000 : common.testTimeout,
          include: ['tests/integration/**/*.test.ts'],
          exclude: [...processTests, ...distContractTests],
          setupFiles: ['tests/setup/test-isolation.ts'],
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          ...common,
          name: 'process-lifecycle',
          include: processTests,
          pool: 'forks',
          poolOptions: { forks: { singleFork: true } },
          setupFiles: ['tests/setup/test-isolation.ts'],
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});
