import { execFile } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const COLD_START_WORKLOAD = 'cli-cold-start-version';
const cliSyncArgs = ['plugin', 'sync', 'local/solo', '--context', 'project', '--yes', '--json'];
const cliArgs = {
  'cli-status-project': ['plugin', 'status', '--context', 'project', '--json'],
  'cli-sync-single-noop': cliSyncArgs,
  'cli-sync-single-upgrade': cliSyncArgs,
  [COLD_START_WORKLOAD]: ['--version', '--json'],
};

export const WORKLOAD_NAMES = Object.freeze([
  'status-project',
  'status-exact-root',
  'status-exact-solo',
  'sync-single-noop',
  'sync-single-upgrade',
  'config-set-apply',
  'tui-load-status',
  'native-status-project',
  'native-sync-single-noop',
  'native-sync-single-upgrade',
  'native-config-set-apply',
  'native-tui-load-status',
  ...Object.keys(cliArgs),
]);

const cpuReporterUrl = new URL('./cli-cpu-reporter.mjs', import.meta.url);
const execFileAsync = promisify(execFile);

function cliFailure(code, stderr = '') {
  return new Error(`CLI exited with ${code ?? 'unknown status'}. ${stderr.trim()}`.trim());
}

async function measureCli(cliEntry, args, options) {
  const startedAt = performance.now();
  const { stdout, stderr } = await execFileAsync(process.execPath,
    ['--import', cpuReporterUrl.href, cliEntry, ...args], { ...options, windowsHide: true })
    .catch((error) => { throw cliFailure(error.signal ?? error.code, error.stderr); });
  const wallMs = performance.now() - startedAt;
  const prefix = 'AW_PERF_CHILD_CPU_MS ';
  const cpuReports = stderr.split(/\r?\n/u).filter((line) => line.startsWith(prefix));
  const cpuMs = Number(cpuReports[0]?.slice(prefix.length));
  if (cpuReports.length !== 1 || !Number.isFinite(cpuMs) || cpuMs <= 0) {
    throw new Error('CLI child did not report valid CPU time.');
  }
  return { stdout, metrics: { wallMs, cpuMs } };
}

async function probeCli(cliEntry, args, options, isColdStart) {
  const { probeCliFsWork, probeCliStartupModules } = await import('./workload-probe.mjs');
  const report = isColdStart ? await probeCliStartupModules(cliEntry, args, options)
    : await probeCliFsWork(cliEntry, args, options);
  if (report.exitCode !== 0) throw cliFailure(report.exitCode, report.stderr);
  return {
    stdout: report.stdout,
    metrics: isColdStart ? { loadedModules: report.totalModules } : { fs: report.fs },
  };
}

async function measureWorkload(fixture, name) {
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  await fixture.run(name);
  const wallMs = performance.now() - wallStart;
  const { user, system } = process.cpuUsage(cpuStart);
  return { wallMs, cpuMs: (user + system) / 1000 };
}

async function probeWorkload(fixture, name, fixtureRoot, repoRoot, mixed) {
  const { withSandboxFsProbe } = await import('./workload-probe.mjs');
  const { fs } = await withSandboxFsProbe(fixtureRoot, () => fixture.run(name), { workspaceRoot: repoRoot });
  return { fs, ...(mixed ? { nativeRunnerCalls: fixture.getNativeRunnerCalls() } : {}) };
}

function assertVersionReceipt(receipt) {
  const version = receipt?.data?.version;
  if (receipt?.command !== 'version' || receipt.status !== 'success' || typeof version !== 'string' || !version) {
    throw new Error('CLI did not return a successful version receipt.');
  }
}

async function runArm({ repoRoot, sandboxRoot, workloads, mode }) {
  if (mode !== 'timing' && mode !== 'telemetry') throw new Error(`Invalid worker mode ${mode}.`);
  if (!Array.isArray(workloads) || workloads.length === 0 || new Set(workloads).size !== workloads.length ||
      workloads.some((name) => !WORKLOAD_NAMES.includes(name))) {
    throw new Error('Worker must receive a unique list of known workloads.');
  }
  const cliEntry = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
  const timing = mode === 'timing';
  const fixtures = new Map();
  const results = {};

  for (const name of workloads) {
    try {
      const isColdStart = name === COLD_START_WORKLOAD;
      const args = cliArgs[name];
      const mixed = name.startsWith('native-');
      const group = args ? 'cli' : mixed ? 'mixed' : 'generic';
      const fixtureRoot = path.join(sandboxRoot, group);
      let fixture;
      let assertWorkloadReceipt;
      if (!isColdStart) {
        const fixtureModule = await import('./workload-fixture.mjs');
        assertWorkloadReceipt = fixtureModule.assertWorkloadReceipt;
        if (!fixtures.has(group)) {
          fixtures.set(group, await fixtureModule.createWorkloadFixture({
            repoRoot, sandboxRoot: fixtureRoot, mixed, observeFanout: false,
          }));
        }
        fixture = fixtures.get(group);
        await fixture.prepare(name);
      }

      if (args) {
        const options = { cwd: fixture?.projectRoot ?? sandboxRoot, env: fixture?.env ?? process.env };
        const { stdout, metrics } = timing ? await measureCli(cliEntry, args, options)
          : await probeCli(cliEntry, args, {
            ...options, workspaceRoot: repoRoot, ...(isColdStart ? {} : { sandboxRoot: fixtureRoot }),
          }, isColdStart);
        const receipt = JSON.parse(stdout);
        if (isColdStart) assertVersionReceipt(receipt);
        else assertWorkloadReceipt(name, receipt);
        results[name] = metrics;
      } else {
        results[name] = timing ? await measureWorkload(fixture, name)
          : await probeWorkload(fixture, name, fixtureRoot, repoRoot, mixed);
      }
      await fixture?.verify(name);
    } catch (error) {
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const results = await runArm(JSON.parse(process.argv[2]));
    console.log(JSON.stringify(results));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
