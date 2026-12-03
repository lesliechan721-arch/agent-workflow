import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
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
  const receipt = await fixture.run(name);
  const wallMs = performance.now() - wallStart;
  const { user, system } = process.cpuUsage(cpuStart);
  return { receipt, metrics: { wallMs, cpuMs: (user + system) / 1000 } };
}

async function probeWorkload(fixture, name, fixtureRoot, repoRoot, mixed) {
  const { withSandboxFsProbe } = await import('./workload-probe.mjs');
  const { result: receipt, fs } = await withSandboxFsProbe(fixtureRoot, () => fixture.run(name), { workspaceRoot: repoRoot });
  return { receipt, metrics: { fs, ...(mixed ? { nativeRunnerCalls: fixture.getNativeRunnerCalls() } : {}) } };
}

function assertVersionReceipt(receipt) {
  const version = receipt?.data?.version;
  if (receipt?.command !== 'version' || receipt.status !== 'success' || typeof version !== 'string' || !version) {
    throw new Error('CLI did not return a successful version receipt.');
  }
}

function selectWarmupWorkloads(workloads) {
  const selected = [];
  const mixedApi = workloads.filter((name) => name.startsWith('native-'));
  const genericApi = workloads.filter((name) => !cliArgs[name] && !name.startsWith('native-'));
  const cliList = workloads.filter((name) => Boolean(cliArgs[name]));
  if (mixedApi.length > 0) {
    selected.push(mixedApi.includes('native-status-project') ? 'native-status-project' : mixedApi[0]);
  } else if (genericApi.length > 0) {
    selected.push(genericApi.includes('status-project') ? 'status-project' : genericApi[0]);
  }
  if (cliList.length > 0) {
    const cliTarget = cliList.includes('cli-status-project')
      ? 'cli-status-project'
      : cliList.includes(COLD_START_WORKLOAD)
        ? COLD_START_WORKLOAD
        : cliList[0];
    selected.push(cliTarget);
  }
  return selected;
}

async function runArm({ repoRoot, sandboxRoot, armRoot, workloads, mode }) {
  if (mode !== 'warmup' && mode !== 'timing' && mode !== 'telemetry') {
    throw new Error(`Invalid worker mode ${mode}.`);
  }
  if (!Array.isArray(workloads) || workloads.length === 0 || new Set(workloads).size !== workloads.length ||
      workloads.some((name) => !WORKLOAD_NAMES.includes(name))) {
    throw new Error('Worker must receive a unique list of known workloads.');
  }
  const cliEntry = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
  const timing = mode !== 'telemetry';
  const groupFor = (name) => name.startsWith('native-') ? 'mixed' : 'generic';
  const liveBase = armRoot ? path.join(armRoot, 'live') : sandboxRoot;
  const templatesBase = armRoot ? path.join(armRoot, 'templates') : undefined;
  const fixtureModule = workloads.some((name) => name !== COLD_START_WORKLOAD)
    ? await import('./workload-fixture.mjs')
    : undefined;

  if (mode === 'warmup' && templatesBase && fixtureModule) {
    const neededGroups = new Set(workloads.filter((name) => name !== COLD_START_WORKLOAD).map(groupFor));
    for (const group of ['generic', 'mixed']) {
      if (!neededGroups.has(group)) continue;
      const includeV2 = workloads.some((name) =>
        name !== COLD_START_WORKLOAD && groupFor(name) === group
        && fixtureModule.fixtureVariantForWorkload(name) === 'v2');
      await fixtureModule.prepareFixtureTemplates({
        repoRoot,
        liveRoot: path.join(liveBase, group),
        templatesRoot: path.join(templatesBase, group),
        mixed: group === 'mixed',
        includeV2,
      });
    }
  }

  const stateByGroup = new Map();
  async function acquireFixture(name) {
    const group = groupFor(name);
    const mixed = group === 'mixed';
    const neededVariant = fixtureModule.fixtureVariantForWorkload(name);
    const state = stateByGroup.get(group);
    if (state && !state.dirty && state.variant === neededVariant) {
      return state;
    }
    const liveGroupRoot = path.join(liveBase, group);
    const fixture = templatesBase
      ? await fixtureModule.openRestoredWorkloadFixture({
        repoRoot,
        liveRoot: liveGroupRoot,
        templatesRoot: path.join(templatesBase, group),
        variant: neededVariant,
        mixed,
        countNativeCalls: !timing,
      })
      : await fixtureModule.createWorkloadFixture({
        repoRoot,
        sandboxRoot: liveGroupRoot,
        mixed,
        countNativeCalls: !timing,
      });
    const nextState = { fixture, variant: neededVariant, dirty: false };
    stateByGroup.set(group, nextState);
    return nextState;
  }

  const activeWorkloads = mode === 'warmup' ? selectWarmupWorkloads(workloads) : workloads;
  const jitWarmedGroups = new Set();
  const results = {};
  try {
    for (const name of activeWorkloads) {
      try {
        const isColdStart = name === COLD_START_WORKLOAD;
        const args = cliArgs[name];
        const mixed = name.startsWith('native-');
        const state = isColdStart ? undefined : await acquireFixture(name);
        const fixture = state?.fixture;
        // Restoring from snapshot skips in-process fixture installs, so the
        // first API call in a fresh timing worker would otherwise absorb cold
        // V8 JIT compilation and lazy module loading. Warm each API group once
        // with a read-only status pass outside the measured window.
        if (mode === 'timing' && !args && state) {
          const group = groupFor(name);
          if (!jitWarmedGroups.has(group)) {
            jitWarmedGroups.add(group);
            await fixture.prepare('status-project');
            await fixture.run('status-project');
          }
        }
        await fixture?.prepare(name);

        if (args) {
          const options = { cwd: fixture?.projectRoot ?? sandboxRoot, env: fixture?.env ?? process.env };
          const { stdout, metrics } = timing ? await measureCli(cliEntry, args, options)
            : await probeCli(cliEntry, args, {
              ...options, workspaceRoot: repoRoot, ...(isColdStart ? {} : { sandboxRoot: fixture.sandboxRoot }),
            }, isColdStart);
          const receipt = JSON.parse(stdout);
          if (isColdStart) assertVersionReceipt(receipt);
          else await fixture.verify(name, receipt);
          results[name] = metrics;
        } else {
          const { receipt, metrics } = timing ? await measureWorkload(fixture, name)
            : await probeWorkload(fixture, name, fixture.sandboxRoot, repoRoot, mixed);
          await fixture.verify(name, receipt);
          results[name] = metrics;
        }
        if (state && fixtureModule.workloadMutatesFixture(name)) state.dirty = true;
      } catch (error) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  } finally {
    if (armRoot) {
      await rm(liveBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  return mode === 'warmup' ? { warmed: activeWorkloads } : results;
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
