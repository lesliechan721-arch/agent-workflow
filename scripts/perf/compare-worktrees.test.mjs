import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { runComparison } from './compare-worktrees.mjs';

let fixtureRoot;
let arm;
let candidateArm;
let gitHead;
const build = {
  buildFresh: true,
  buildGenerationId: 'test-build',
  buildOutputDigest: 'b'.repeat(64),
  cliEntrySha256: 'a'.repeat(64),
};
const defaultWorkload = 'status-project';

before(async () => {
  fixtureRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-perf-test-')));
  arm = path.join(fixtureRoot, 'worktree');
  await fs.mkdir(arm);
  const git = (...args) => execFileSync('git', ['-c', 'init.templateDir=', ...args], {
    cwd: arm,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'utf8',
  }).trim();
  git('init', '--quiet');
  git('-c', 'user.name=AW Test', '-c', 'user.email=aw@example.test', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--allow-empty', '-m', 'Fixture');
  gitHead = git('rev-parse', 'HEAD');
  candidateArm = path.join(fixtureRoot, 'candidate worktree');
  git('worktree', 'add', '--detach', '--quiet', candidateArm);
  await fs.writeFile(path.join(arm, 'untracked file'), 'count this file');
});

after(async () => {
  if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
});

function fsTelemetry(lstat = 1, readFile = 3) {
  return { fs: { lstat, readFile, readdir: 1, realpath: 2, total: lstat + readFile + 3 } };
}

function cliArgs(...options) {
  return ['--base', arm, '--candidate', candidateArm, '--workloads', defaultWorkload, ...options];
}

function fixture(runWorker) {
  const invocations = [];
  const sandboxes = new Set();
  const armRoots = new Map();
  const logs = [];
  const dependencies = {
    env: {
      ...process.env,
      HOME: 'ambient-home',
      NODE_OPTIONS: 'ambient-option',
      NODE_PATH: 'ambient-node-path',
      GIT_DIR: 'ambient-git-dir',
      PERF_TEST_TOKEN: 'ambient-token',
    },
    requireFreshBuild: async () => build,
    log: (line) => logs.push(line),
    runProcessTree: async (invocation) => {
      const input = JSON.parse(invocation.args[1]);
      const armKey = invocation.label.startsWith('A ') ? 'A' : 'B';
      assert.equal(input.repoRoot, armKey === 'A' ? arm : candidateArm);
      assert.equal(invocation.cwd, input.sandboxRoot);
      assert.ok(await fs.stat(input.sandboxRoot));
      assert.equal(sandboxes.has(input.sandboxRoot), false);
      sandboxes.add(input.sandboxRoot);
      assert.equal(typeof input.armRoot, 'string');
      if (armRoots.has(armKey)) {
        assert.equal(input.armRoot, armRoots.get(armKey));
      } else {
        armRoots.set(armKey, input.armRoot);
      }
      if (armRoots.size === 2) {
        assert.notEqual(armRoots.get('A'), armRoots.get('B'));
      }
      for (const key of ['HOME', 'AW_HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'TMPDIR']) {
        assert.ok(invocation.env[key].startsWith(`${input.sandboxRoot}${path.sep}`), key);
      }
      assert.equal(invocation.env.NODE_OPTIONS, undefined);
      assert.equal(invocation.env.NODE_PATH, undefined);
      assert.equal(invocation.env.GIT_DIR, undefined);
      assert.equal(invocation.env.PERF_TEST_TOKEN, undefined);
      invocations.push(invocation);
      const result = await runWorker(input, invocation, invocations.length);
      return typeof result === 'string'
        ? { exitCode: 0, stdout: result }
        : { exitCode: 0, stdout: JSON.stringify(result) };
    },
  };
  return { dependencies, invocations, sandboxes, armRoots, logs };
}

function measurements(input, wallMs = 100) {
  if (input.mode === 'warmup') return { warmed: [input.workloads[0]] };
  return { [defaultWorkload]: input.mode === 'timing' ? { wallMs, cpuMs: wallMs / 2 } : fsTelemetry() };
}

async function assertRemoved(sandboxes, armRoots) {
  for (const sandbox of sandboxes) await assert.rejects(fs.stat(sandbox), { code: 'ENOENT' });
  if (armRoots) {
    for (const root of armRoots.values()) await assert.rejects(fs.stat(root), { code: 'ENOENT' });
  }
}

test('rejects an invalid worker result and stops before starting another sample or writing a report', async () => {
  const jsonOut = path.join(fixtureRoot, 'failed-comparison.json');
  const run = fixture((input, _invocation, index) => index === 3 ? '{}' : measurements(input));
  await assert.rejects(
    runComparison(cliArgs('--rounds', '3', '--json-out', jsonOut), run.dependencies),
    /timing.*status-project/iu,
  );
  assert.equal(run.invocations.length, 3);
  assert.deepEqual(run.logs, []);
  await assert.rejects(fs.stat(jsonOut), { code: 'ENOENT' });
  await assertRemoved(run.sandboxes);
});

test('a process failure during warmup does not advance the schedule', async () => {
  const failure = new Error('fixture worker exited 1');
  const run = fixture(() => { throw failure; });
  await assert.rejects(runComparison(cliArgs(), run.dependencies), failure);
  assert.equal(run.invocations.length, 1);
  await assertRemoved(run.sandboxes);
});

test('drops warmups, alternates arm order, and preserves noisy samples in the report', async () => {
  const jsonOut = path.join(fixtureRoot, 'noisy-comparison.json');
  const times = [1, 10_000, 100, 105, 140, 120, 110, 150];
  const run = fixture((input, _invocation, index) => measurements(input, times[index - 1]));
  const exitCode = await runComparison(cliArgs('--rounds', '3', '--json-out', jsonOut, '--fail-on-regression'),
    run.dependencies);
  assert.equal(exitCode, 0);
  assert.deepEqual(run.invocations.map(({ label }) => label.split(' ')[0]),
    ['A', 'B', 'A', 'B', 'B', 'A', 'A', 'B', 'A', 'B']);
  assert.deepEqual(run.invocations.map(({ args }) => JSON.parse(args[1]).mode), [
    'warmup', 'warmup', 'timing', 'timing', 'timing', 'timing', 'timing', 'timing', 'telemetry', 'telemetry',
  ]);
  const raw = await fs.readFile(jsonOut, 'utf8');
  const report = JSON.parse(raw);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.kind, 'aw-perf-worktree-comparison');
  assert.equal(Array.isArray(report.environment.loadAvg), true);
  assert.equal(report.environment.loadAvg.length, 3);
  assert.equal(report.arms.base.gitHead, gitHead);
  assert.equal(report.arms.base.gitDirtyCount, 1);
  assert.equal(report.arms.candidate.gitHead, gitHead);
  assert.equal(report.arms.candidate.gitDirtyCount, 0);
  assert.equal(report.arms.base.buildGenerationId, build.buildGenerationId);
  assert.equal(report.arms.base.buildOutputDigest, build.buildOutputDigest);
  assert.deepEqual(report.config.schedule, ['A', 'B', 'B', 'A', 'A', 'B']);
  assert.equal(report.overallVerdict, 'inconclusive');
  assert.equal(report.hasRegression, false);
  const workload = report.workloads[0];
  assert.equal(workload.samplesPerArm, 3);
  assert.deepEqual(workload.wallMs, {
    base: { min: 100, max: 120, p95: 120, median: 110 },
    candidate: { min: 105, max: 150, p95: 150, median: 140 },
    deltaMs: 30, deltaPct: 30 / 110 * 100,
  });
  assert.deepEqual(workload.telemetry.fsScopedTotal, { base: 7, candidate: 7, delta: 0 });
  assert.deepEqual(workload.telemetry.fsScoped.lstat, { base: 1, candidate: 1, delta: 0 });
  assert.deepEqual(workload.samples.candidate.map(({ wallMs }) => wallMs), [105, 140, 150]);
  assert.equal(raw.includes('ambient-'), false);
  for (const sandbox of run.sandboxes) assert.equal(raw.includes(sandbox), false);
  for (const root of run.armRoots.values()) assert.equal(raw.includes(root), false);
  await assertRemoved(run.sandboxes, run.armRoots);
});

test('accepts a single pnpm separator before --help', async () => {
  const run = fixture(measurements);
  assert.equal(await runComparison(['--', '--help'], run.dependencies), 0);
  assert.match(run.logs[0], /Usage: pnpm perf:compare/u);
});

test('runs a comparison after a single pnpm separator', async () => {
  const run = fixture((input) => measurements(input));
  assert.equal(await runComparison(['--', ...cliArgs('--rounds', '1')], run.dependencies), 0);
  assert.match(run.logs[0], /status-project/u);
});

test('keeps a second separator as the end of options', async () => {
  await assert.rejects(runComparison(['--', '--', ...cliArgs('--rounds', '1')], fixture(measurements).dependencies),
    { code: 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL' });
});

test('requires both worktrees after a bare pnpm separator', async () => {
  await assert.rejects(runComparison(['--']), /--base.*--candidate/u);
});

test('rejects an invalid option before examining build metadata', async () => {
  const invalid = [
    ['--rounds', '0'],
    ['--rounds', '1.5'],
    ['--workloads', 'unknown-workload'],
    ['--workloads', `${defaultWorkload},${defaultWorkload}`],
    ['--max-wall-regression-pct', 'NaN'],
    ['--min-wall-delta-ms=-1'],
  ];
  const requireFreshBuild = () => assert.fail('Cannot inspect a build after argument validation fails.');
  for (const options of invalid) {
    await assert.rejects(runComparison(cliArgs(...options), { requireFreshBuild }),
      new RegExp(options[0].split('=')[0], 'u'));
  }
});

test('validates both builds before running the first warmup', async () => {
  const run = fixture(() => assert.fail('Cannot start a worker if the candidate build is stale.'));
  const stale = new Error('Candidate build is stale. Run pnpm build.');
  run.dependencies.requireFreshBuild = async (repoRoot) => {
    if (repoRoot === candidateArm) throw stale;
    return build;
  };
  await assert.rejects(runComparison(cliArgs(), run.dependencies), stale);
  assert.equal(run.invocations.length, 0);
});

test('applies the percentage and absolute thresholds to separated timing ranges', async () => {
  const timings = {
    'status-project': [100, 110],
    'status-exact-solo': [20, 24],
    'sync-single-noop': [20, 25],
    'sync-single-upgrade': [20, 15],
  };
  const run = fixture(({ workloads, mode }, { label }) => {
    if (mode === 'warmup') return { warmed: [workloads[0]] };
    return Object.fromEntries(workloads.map((name) => {
      const wallMs = timings[name][label.startsWith('A ') ? 0 : 1];
      return [name, mode === 'timing' ? { wallMs, cpuMs: wallMs / 3 } : fsTelemetry()];
    }));
  });
  const jsonOut = path.join(fixtureRoot, 'thresholds.json');
  assert.equal(await runComparison(cliArgs('--rounds', '1', '--workloads', Object.keys(timings).join(','),
    '--json-out', jsonOut, '--fail-on-regression'), run.dependencies), 1);
  const report = JSON.parse(await fs.readFile(jsonOut, 'utf8'));
  assert.equal(report.overallVerdict, 'slower');
  assert.equal(report.hasRegression, true);
  assert.deepEqual(report.workloads.map(({ verdict }) => verdict), ['same', 'same', 'slower', 'faster']);
  await assertRemoved(run.sandboxes);
});

test('treats individual FS growth and other deterministic count growth as regressions even with faster timing', async () => {
  const targets = ['native-status-project', 'cli-cold-start-version'];
  const run = fixture(({ mode, workloads }, { label }) => {
    if (mode === 'warmup') return { warmed: [workloads[0]] };
    const base = label.startsWith('A ');
    if (mode === 'timing') {
      return Object.fromEntries(targets.map((name) => [name, { wallMs: base ? 20 : 15, cpuMs: 10 }]));
    }
    return {
      [targets[0]]: { ...fsTelemetry(base ? 1 : 2, base ? 3 : 2), nativeRunnerCalls: base ? 1 : 2 },
      [targets[1]]: { loadedModules: base ? 5 : 6 },
    };
  });
  const jsonOut = path.join(fixtureRoot, 'telemetry.json');
  assert.equal(await runComparison(cliArgs('--rounds', '1', '--workloads', targets.join(','),
    '--json-out', jsonOut, '--allow-dirty', '--fail-on-regression'), run.dependencies), 1);
  const report = JSON.parse(await fs.readFile(jsonOut, 'utf8'));
  assert.equal(report.overallVerdict, 'faster');
  assert.equal(report.hasRegression, true);
  const [mixed, cold] = report.workloads;
  assert.deepEqual(mixed.telemetry.fsScopedTotal, { base: 7, candidate: 7, delta: 0 });
  assert.deepEqual(mixed.telemetry.fsScoped.lstat, { base: 1, candidate: 2, delta: 1 });
  assert.deepEqual(mixed.telemetry.nativeRunnerCalls, { base: 1, candidate: 2, delta: 1 });
  assert.deepEqual(cold.telemetry.loadedModules, { base: 5, candidate: 6, delta: 1 });
  const reasons = mixed.regressionReasons.join(' ');
  assert.match(reasons, /fs\.lstat/u);
  assert.match(reasons, /nativeRunnerCalls/u);
  assert.match(cold.regressionReasons.join(' '), /loadedModules/u);
  assert.match(run.logs[0], /1 dirty files/u);
  assert.match(run.logs[0], /Regression: yes/u);
  await assertRemoved(run.sandboxes);
});

test('stops at missing FS telemetry instead of comparing the partial workload data', async () => {
  const run = fixture((input) => input.mode === 'telemetry' ? { [defaultWorkload]: {} } : measurements(input));
  await assert.rejects(runComparison(cliArgs('--rounds', '1'), run.dependencies), /FS telemetry/u);
  assert.equal(run.invocations.length, 5);
  assert.deepEqual(run.logs, []);
  await assertRemoved(run.sandboxes, run.armRoots);
});

test('catches real pure-CPU regressions despite a single base tail spike while keeping noisy overlaps inconclusive', async () => {
  const workloads = ['config-set-apply', 'status-exact-solo', 'status-project'];
  const samplesByArm = {
    A: {
      // Single extreme upper-tail OS spike (1200 ms) vs +34.6% slower candidate -> slower
      'config-set-apply': [500, 510, 520, 530, 1200],
      // Realistic loaded A/A noise with multiple overlapping samples -> inconclusive
      'status-exact-solo': [34.2, 34.3, 34.6, 36.6, 39.4],
      // Single minor rank overlap (U = 1, two-sided p = 0.0159 <= 0.02) -> slower
      'status-project': [100, 101, 102, 103, 120],
    },
    B: {
      'config-set-apply': [680, 690, 700, 710, 720],
      'status-exact-solo': [35.3, 39.7, 40.8, 83.2, 266.9],
      'status-project': [118, 121, 122, 123, 125],
    },
  };
  const cursor = { A: 0, B: 0 };
  const run = fixture(({ mode }, { label }) => {
    if (mode === 'warmup') return { warmed: [workloads[0]] };
    if (mode === 'telemetry') {
      return Object.fromEntries(workloads.map((name) => [name, fsTelemetry()]));
    }
    const armKey = label.startsWith('A ') ? 'A' : 'B';
    const index = cursor[armKey];
    cursor[armKey] += 1;
    return Object.fromEntries(workloads.map((name) => {
      const wallMs = samplesByArm[armKey][name][index];
      return [name, { wallMs, cpuMs: wallMs * 0.9 }];
    }));
  });
  const jsonOut = path.join(fixtureRoot, 'outlier-verdicts.json');
  const exitCode = await runComparison(
    cliArgs('--rounds', '5', '--workloads', workloads.join(','), '--json-out', jsonOut, '--fail-on-regression'),
    run.dependencies,
  );
  assert.equal(exitCode, 1);
  const report = JSON.parse(await fs.readFile(jsonOut, 'utf8'));
  const verdicts = Object.fromEntries(report.workloads.map(({ name, verdict }) => [name, verdict]));
  assert.deepEqual(verdicts, {
    'config-set-apply': 'slower',
    'status-exact-solo': 'inconclusive',
    'status-project': 'slower',
  });
  assert.equal(report.workloads[2].stats.mannWhitneyU, 1);
  assert.ok(report.workloads[2].stats.pValue <= 0.02);
  await assertRemoved(run.sandboxes, run.armRoots);
});

test('passes abort and force signals into the process tree and removes its sandbox and arm templates after cleanup', async () => {
  const controller = new AbortController();
  const forceController = new AbortController();
  const interruption = new Error('fixture interruption');
  const run = fixture(async ({ sandboxRoot, armRoot }, { signal, forceSignal }) => {
    assert.equal(forceSignal, forceController.signal);
    await fs.mkdir(path.join(armRoot, 'templates'), { recursive: true });
    await fs.writeFile(path.join(armRoot, 'templates', 'marker'), 'clean me');
    const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    controller.abort(interruption);
    await aborted;
    await fs.writeFile(path.join(sandboxRoot, 'cleanup-finished'), 'child cleanup is still using the directory');
    throw signal.reason;
  });
  await assert.rejects(runComparison(cliArgs(), {
    ...run.dependencies, signal: controller.signal, forceSignal: forceController.signal,
  }), interruption);
  assert.equal(run.invocations.length, 1);
  await assertRemoved(run.sandboxes, run.armRoots);
});
