import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { expect, it } from 'vitest';

import { createIsolatedTestEnv } from '../helpers/test-isolation.js';
import { printPerfSummary } from './perf-metrics.js';
import type { ScopedFsWork } from './workload-probe.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const worker = path.join(repoRoot, 'scripts/perf/workload-budget-worker.mjs');
const execFileAsync = promisify(execFile);
const fsOperations = ['total', 'lstat', 'readFile', 'readdir', 'realpath'] as const;

function fsWork(lstat: number, readFile: number, readdir: number, realpath: number) {
  return { total: lstat + readFile + readdir + realpath, lstat, readFile, readdir, realpath };
}

interface WorkloadBudget {
  nativeRunnerCalls: number;
  nativeListCallsPerScope: number;
  fs: ScopedFsWork;
  projectFs?: ScopedFsWork;
}

// Node 24 reported these counts on both Linux x64 and macOS.
// Each status read includes 1 lstat($AW_HOME/commands) to observe standalone command packages.
const budgets = {
  'status-project': {
    nativeRunnerCalls: 4, nativeListCallsPerScope: 1, fs: fsWork(6330, 443, 348, 1158),
  },
  'status-exact-root': {
    nativeRunnerCalls: 4, nativeListCallsPerScope: 1, fs: fsWork(4886, 334, 271, 936),
  },
  'status-exact-solo': {
    nativeRunnerCalls: 4, nativeListCallsPerScope: 1,
    fs: fsWork(2422, 168, 159, 540), projectFs: fsWork(423, 38, 19, 171),
  },
  'sync-single-noop': {
    // The final receipt observes the full context, including the User scope.
    nativeRunnerCalls: 16, nativeListCallsPerScope: 4,
    fs: fsWork(17611, 1497, 1074, 3417), projectFs: fsWork(3980, 528, 227, 1159),
  },
  'sync-single-upgrade': {
    nativeRunnerCalls: 24, nativeListCallsPerScope: 6, fs: fsWork(21108, 1910, 1454, 3703),
  },
  'config-set-apply': {
    nativeRunnerCalls: 31, nativeListCallsPerScope: 10, fs: fsWork(22227, 1919, 1572, 4295),
  },
  'tui-load-status': {
    nativeRunnerCalls: 4, nativeListCallsPerScope: 1, fs: fsWork(6460, 460, 408, 1175),
  },
} satisfies Record<string, WorkloadBudget>;
const nativeListScopes = ['project/aw-local', 'user/aw-local'] as const;

interface WorkloadObservation {
  nativeRunnerCalls: number;
  nativeSystemDiscoveryCalls: number;
  nativeListCalls: Record<string, number>;
  fanoutProviderInvocations: number;
  fs: ScopedFsWork;
  projectFs: ScopedFsWork;
}

it('bounds warm mixed lifecycle work across user and project scopes', async () => {
  const baseEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(?:systemroot|windir|comspec|pathext|processor_architecture|AW_TEST_RUN_ID|AW_TEST_PROCESS_TREE_ID)$/iu.test(name)));
  baseEnv.PATH = process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin';
  const isolation = await createIsolatedTestEnv({ baseEnv });
  try {
    const sandboxRoot = isolation.layout.fixtureCwd;
    const reportPath = path.join(sandboxRoot, 'workload-counts.json');
    const names = Object.keys(budgets);
    const { stderr } = await execFileAsync(process.execPath, [worker, repoRoot, sandboxRoot, reportPath, ...names], {
      cwd: sandboxRoot,
      env: isolation.env,
      timeout: 115_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    expect(stderr).not.toContain('fs-extra-WARN0003');
    const cases: Record<string, WorkloadObservation> = JSON.parse(await readFile(reportPath, 'utf8'));
    expect(Object.keys(cases)).toEqual(names);
    for (const [name, budget] of Object.entries<WorkloadBudget>(budgets)) {
      const { fs, projectFs, nativeRunnerCalls, nativeSystemDiscoveryCalls, nativeListCalls,
        fanoutProviderInvocations } = cases[name]!;
      const clientCalls = nativeRunnerCalls - nativeSystemDiscoveryCalls;
      // Windows registers a separate system App discovery query with the runner.
      const maxSystemDiscoveryCalls = process.platform === 'win32' ? budget.nativeListCallsPerScope : 0;
      expect.soft(nativeSystemDiscoveryCalls, `${name} native system discovery`).toBeLessThanOrEqual(maxSystemDiscoveryCalls);
      expect.soft(clientCalls, `${name} client nativeRunnerCalls`).toBe(budget.nativeRunnerCalls);
      expect.soft(Object.keys(nativeListCalls).sort(), `${name} native list scope and marketplace`).toEqual(nativeListScopes);
      for (const scope of nativeListScopes) {
        expect.soft(nativeListCalls[scope], `${name} native list ${scope}`).toBe(budget.nativeListCallsPerScope);
      }
      expect.soft(fanoutProviderInvocations, `${name} fanoutProviderInvocations`).toBe(0);
      for (const operation of fsOperations) {
        expect.soft(fs[operation], `${name} sandbox fs ${operation} was observed`).toBeGreaterThan(0);
        expect.soft(fs[operation], `${name} sandbox fs ${operation}`).toBeLessThanOrEqual(budget.fs[operation]);
        if (budget.projectFs) {
          expect.soft(projectFs[operation], `${name} project fs ${operation} was observed`).toBeGreaterThan(0);
          expect.soft(projectFs[operation], `${name} project fs ${operation}`).toBeLessThanOrEqual(budget.projectFs[operation]);
        }
      }
    }
    printPerfSummary({ name: 'cross-scope-mixed-workload-warm', cases, budgets });
  } finally {
    await isolation.cleanup();
  }
});
