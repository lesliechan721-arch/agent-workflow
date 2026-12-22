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
  targetBuilds?: 'zero' | 'positive';
  staticHealthyNoopSkips?: number;
  fs: ScopedFsWork;
  projectFs?: ScopedFsWork;
}

// Node 24 reported these counts on both Linux x64 and macOS.
// Each status read includes 1 lstat($AW_HOME/commands) to observe standalone command packages.
// Ceilings leave ~1.15–1.25x headroom on FS counts while ratcheting deterministic native call counts.
const budgets = {
  'status-project': {
    nativeRunnerCalls: 4, nativeListCallsPerScope: 1, fs: fsWork(2643, 440, 348, 1158),
  },
  'status-exact-root': {
    nativeRunnerCalls: 4, nativeListCallsPerScope: 1, fs: fsWork(2038, 332, 271, 936),
  },
  'status-exact-solo': {
    nativeRunnerCalls: 4, nativeListCallsPerScope: 1,
    fs: fsWork(1018, 168, 159, 540), projectFs: fsWork(124, 38, 19, 171),
  },
  'sync-single-noop': {
    // Healthy static sync skips target.build (P3a), shares locked discovery (P1), and reuses unchanged execution inventory in status (P2a).
    nativeRunnerCalls: 6, nativeListCallsPerScope: 2, targetBuilds: 'zero', staticHealthyNoopSkips: 2,
    fs: fsWork(6200, 1400, 1030, 2900), projectFs: fsWork(1550, 520, 227, 980),
  },
  'sync-single-upgrade': {
    nativeRunnerCalls: 16, nativeListCallsPerScope: 6, targetBuilds: 'positive', staticHealthyNoopSkips: 0,
    fs: fsWork(10099, 1910, 1454, 3630),
  },
  'config-set-apply': {
    nativeRunnerCalls: 17, nativeListCallsPerScope: 6, targetBuilds: 'positive', staticHealthyNoopSkips: 0,
    fs: fsWork(6200, 1480, 1250, 2450),
  },
} satisfies Record<string, WorkloadBudget>;
const nativeListScopes = ['project/aw-local', 'user/aw-local'] as const;

interface WorkloadObservation {
  nativeRunnerCalls: number;
  nativeSystemDiscoveryCalls: number;
  nativeListCalls: Record<string, number>;
  fanoutProviderInvocations: number;
  targetBuilds: number;
  staticHealthyNoopSkips: number;
  fs: ScopedFsWork;
  projectFs: ScopedFsWork;
}

async function runBudgetWorker<T>(names: string[]): Promise<T> {
  const baseEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(?:systemroot|windir|comspec|pathext|processor_architecture|AW_TEST_RUN_ID|AW_TEST_PROCESS_TREE_ID)$/iu.test(name)));
  baseEnv.PATH = process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin';
  const isolation = await createIsolatedTestEnv({ baseEnv });
  try {
    const sandboxRoot = isolation.layout.fixtureCwd;
    const reportPath = path.join(sandboxRoot, 'workload-counts.json');
    const { stderr } = await execFileAsync(process.execPath, [worker, repoRoot, sandboxRoot, reportPath, ...names], {
      cwd: sandboxRoot,
      env: isolation.env,
      timeout: names[0] === 'public-config' ? 60_000 : 115_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    expect(stderr).not.toContain('fs-extra-WARN0003');
    return JSON.parse(await readFile(reportPath, 'utf8'));
  } finally {
    await isolation.cleanup();
  }
}

it('bounds warm mixed lifecycle work across user and project scopes', async () => {
  const names = Object.keys(budgets);
  const cases = await runBudgetWorker<Record<string, WorkloadObservation>>(names);
  expect(Object.keys(cases)).toEqual(names);
  for (const [name, budget] of Object.entries<WorkloadBudget>(budgets)) {
    const { fs, projectFs, nativeRunnerCalls, nativeSystemDiscoveryCalls, nativeListCalls,
      fanoutProviderInvocations, targetBuilds, staticHealthyNoopSkips } = cases[name]!;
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
    if (budget.targetBuilds === 'zero') expect.soft(targetBuilds, `${name} target.build`).toBe(0);
    else if (budget.targetBuilds === 'positive') expect.soft(targetBuilds, `${name} target.build`).toBeGreaterThan(0);
    if (budget.staticHealthyNoopSkips !== undefined) {
      expect.soft(staticHealthyNoopSkips, `${name} recovery.sync.skipStaticHealthyBuild`).toBe(budget.staticHealthyNoopSkips);
    }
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
});

interface PublicObservation {
  jsMs: number;
  clientCalls: number;
  stages: Record<string, number>;
}

function expectSinglePlan(label: string, result: PublicObservation) {
  expect.soft(result.stages['recovery.plan'], label).toBe(1);
  expect.soft(result.stages['recovery.locked.recheck'] ?? 0, label).toBe(0);
}

it('bounds public CLI config set and reset --apply native calls without double planning', async () => {
  const cases = await runBudgetWorker<Record<'set' | 'reset', PublicObservation & {
    listCalls: Record<string, number>;
  }>>(['public-config']);
  for (const action of ['set', 'reset'] as const) {
    const res = cases[action];
    const label = `public config ${action} --apply`;
    expectSinglePlan(label, res);
    expect(res.clientCalls, `${label} client nativeRunnerCalls`).toBe(14);
    for (const scope of nativeListScopes) {
      expect(res.listCalls[scope], `${label} native list ${scope}`).toBe(5);
    }
  }
});

it('bounds public multi-target lifecycle and unchanged Path and Git sync work', async () => {
  const { install, config, sync, pathSync, gitSync } = await runBudgetWorker<{
    install: PublicObservation & { selectedNativeDeploymentCount: number };
    config: PublicObservation & { listCalls: Record<string, number> };
    sync: PublicObservation & { renders: string[] };
    pathSync: PublicObservation & { copies: number };
    gitSync: PublicObservation & { fetches: number; remoteProbes: number };
  }>(['public-multi']);

  // Two dynamic/fragment plugins on Codex and OpenCode, plus both Generic Skill trees.
  for (const [label, sample, maxCalls] of [
    ['install', install, 16], ['config', config, 15],
  ] as const) {
    expectSinglePlan(label, sample);
    expect.soft(sample.clientCalls, label).toBeGreaterThan(0);
    expect.soft(sample.clientCalls, label).toBeLessThanOrEqual(maxCalls);
    for (const stage of ['recovery.native.render', 'recovery.native.seal', 'recovery.locked.demand', 'recovery.status']) {
      expect.soft(sample.stages[stage], `${label} ${stage}`).toBe(1);
    }
    for (const stage of ['target.build', 'recovery.child.execute']) {
      expect.soft(sample.stages[stage], `${label} ${stage}`).toBe(install.selectedNativeDeploymentCount);
    }
  }
  // Unchanged healthy dynamic + fragment sync skips native rendering, seal, and target.build (P3b).
  expectSinglePlan('sync', sync);
  expect.soft(sync.clientCalls, 'sync').toBeGreaterThan(0);
  expect.soft(sync.clientCalls, 'sync').toBeLessThanOrEqual(5);
  expect.soft(sync.stages['recovery.native.render'] ?? 0, 'sync recovery.native.render').toBe(0);
  expect.soft(sync.stages['recovery.native.seal'] ?? 0, 'sync recovery.native.seal').toBe(0);
  expect.soft(sync.stages['target.build'] ?? 0, 'sync target.build').toBe(0);
  expect.soft(sync.stages['recovery.locked.demand'], 'sync recovery.locked.demand').toBe(1);
  expect.soft(sync.stages['recovery.status'], 'sync recovery.status').toBe(1);
  expect.soft(sync.stages['recovery.child.execute'], 'sync recovery.child.execute').toBe(install.selectedNativeDeploymentCount);
  expect.soft(install.selectedNativeDeploymentCount).toBeGreaterThan(0);
  expect.soft(Object.keys(config.listCalls)).toEqual(['user/aw-local']);
  expect.soft(config.listCalls['user/aw-local']).toBeGreaterThan(0);
  expect.soft(config.listCalls['user/aw-local']).toBeLessThanOrEqual(7);
  expect.soft(sync.stages['catalog.closure.scan'] ?? 0, 'sync catalog.closure.scan').toBeGreaterThan(0);
  expect.soft(sync.renders).toEqual([]);

  expect.soft(pathSync.copies).toBe(0);
  expect.soft(pathSync.stages['catalog.transport.sourceScan']).toBe(1);
  expect.soft(pathSync.stages['catalog.transport.storeScan']).toBe(1);
  expect.soft(gitSync.fetches).toBe(0);
  expect.soft(gitSync.remoteProbes).toBe(1);
  expect.soft(gitSync.stages['catalog.transport.storeScan']).toBe(1);

  for (const [name, observation] of Object.entries({
    'multi-target-install': install,
    'multi-target-config-apply': config,
    'multi-target-sync-noop': sync,
    'path-source-sync-noop': pathSync,
    'git-source-sync-noop': gitSync,
  })) {
    printPerfSummary({ name, ...observation });
  }
});
