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
    // The final receipt observes the full context, including the User scope.
    nativeRunnerCalls: 16, nativeListCallsPerScope: 4,
    fs: fsWork(7143, 1460, 1030, 3270), projectFs: fsWork(1953, 528, 227, 1159),
  },
  'sync-single-upgrade': {
    nativeRunnerCalls: 24, nativeListCallsPerScope: 6, fs: fsWork(10099, 1910, 1454, 3630),
  },
  'config-set-apply': {
    nativeRunnerCalls: 22, nativeListCallsPerScope: 7, fs: fsWork(6637, 1572, 1284, 3018),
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

it('bounds public CLI config set and reset --apply native calls without double planning', async () => {
  const baseEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(?:systemroot|windir|comspec|pathext|processor_architecture|AW_TEST_RUN_ID|AW_TEST_PROCESS_TREE_ID)$/iu.test(name)));
  baseEnv.PATH = process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin';
  const isolation = await createIsolatedTestEnv({ baseEnv });
  const script = `
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [repoRoot, sandboxRoot, reportPath] = process.argv.slice(1);
const importPerf = (file) => import(pathToFileURL(path.join(repoRoot, 'scripts/perf', file)).href);
const importCli = (file) => import(pathToFileURL(path.join(repoRoot, 'packages/cli/dist/src', file)).href);
const { createWorkloadFixture } = await importPerf('workload-fixture.mjs');
const { createPerfNativeRunner } = await importPerf('workload-fixture-native.mjs');
const { runCli } = await importCli('index.js');

const fixture = await createWorkloadFixture({
  repoRoot, sandboxRoot, mixed: true, observeFanout: false, countNativeCalls: false,
});
const native = await createPerfNativeRunner({
  binRoot: path.join(fixture.sandboxRoot, 'bin'),
  sandboxRoot: fixture.sandboxRoot,
  projectRoot: fixture.projectRoot,
  env: fixture.env,
  importCli,
  countCalls: true,
  initialState: fixture.exportNativeState(),
});

async function runPublic(args) {
  let stdout = '';
  let stderr = '';
  const stages = [];
  native.reset();
  const exitCode = await native.withDiscovery(() => runCli([...args, '--json'], {
    cwd: fixture.projectRoot,
    env: fixture.env,
    interactive: false,
    nativeCliRunner: native.run,
    io: {
      stdout: (chunk) => { stdout += chunk; },
      stderr: (chunk) => { stderr += chunk; },
    },
    debugLogger: {
      log(event) {
        if (event.type === 'performance:stage' && event.data?.phase === 'start' && typeof event.data.name === 'string') {
          stages.push(event.data.name);
        }
      },
    },
  }));
  return {
    exitCode,
    stderr,
    payload: JSON.parse(stdout),
    clientCalls: native.getRunnerCalls() - native.getSystemDiscoveryCalls(),
    systemDiscoveryCalls: native.getSystemDiscoveryCalls(),
    listCalls: native.getListCalls(),
    planCount: stages.filter((name) => name === 'recovery.plan').length,
    recheckCount: stages.filter((name) => name === 'recovery.locked.recheck').length,
  };
}

const setResult = await runPublic(['plugin', 'config', 'set', 'local/cfg', 'mode', '--value-json', '"public-cli-fast"', '--platform', 'codex', '--context', 'project', '--apply', '--yes']);
const resetResult = await runPublic(['plugin', 'config', 'reset', 'local/cfg', '--platform', 'codex', '--context', 'project', '--apply', '--yes']);
await writeFile(reportPath, JSON.stringify({ setResult, resetResult }));
`;
  try {
    const sandboxRoot = isolation.layout.fixtureCwd;
    const reportPath = path.join(sandboxRoot, 'public-config-counts.json');
    await execFileAsync(process.execPath, ['--input-type=module', '-e', script, repoRoot, sandboxRoot, reportPath], {
      cwd: sandboxRoot,
      env: isolation.env,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const { setResult, resetResult } = JSON.parse(await readFile(reportPath, 'utf8')) as Record<string, {
      exitCode: number;
      stderr: string;
      payload: Record<string, unknown>;
      clientCalls: number;
      systemDiscoveryCalls: number;
      listCalls: Record<string, number>;
      planCount: number;
      recheckCount: number;
    }>;

    for (const [label, res] of [['public config set --apply', setResult!], ['public config reset --apply', resetResult!]] as const) {
      expect(res.exitCode, `${label} stderr: ${res.stderr}`).toBe(0);
      expect(res.payload, label).toMatchObject({ status: 'success', data: { configWrite: 'succeeded', apply: { state: 'succeeded' } } });
      expect(res.planCount, `${label} recovery.plan count`).toBe(1);
      expect(res.recheckCount, `${label} recovery.locked.recheck count`).toBe(0);
      expect(res.clientCalls, `${label} client nativeRunnerCalls`).toBe(22);
      for (const scope of nativeListScopes) {
        expect(res.listCalls[scope], `${label} native list ${scope}`).toBe(7);
      }
    }
  } finally {
    await isolation.cleanup();
  }
});
