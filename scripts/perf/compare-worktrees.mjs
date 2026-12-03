import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { WORKLOAD_NAMES } from './compare-worker.mjs';
import { requireFreshBuild } from './fresh-build.mjs';
import { runProcessTree } from './process-tree.mjs';

const execFileAsync = promisify(execFile);
const workerPath = fileURLToPath(new URL('./compare-worker.mjs', import.meta.url));
const workerTimeoutMs = 120_000;
const fsMethods = ['lstat', 'readFile', 'readdir', 'realpath'];
const arms = ['A', 'B'];
const signalExitCodes = { SIGINT: 130, SIGTERM: 143 };
const usage = `Usage: pnpm perf:compare --base <worktree> --candidate <worktree>
  --rounds <n>                     Timing samples per arm (default 5)
  --workloads <csv>                Workloads to compare (default all)
  --max-wall-regression-pct <pct>  Relative wall median threshold (default 10)
  --min-wall-delta-ms <ms>          Absolute wall median threshold (default 5)
  --json-out <path>                Write the comparison report as JSON
  --fail-on-regression             Exit 1 for slower timing or increased telemetry
  --allow-dirty                    Allow dirty worktrees (also the default)
  --help                           Show this help

Workloads: ${WORKLOAD_NAMES.join(', ')}`;

function numericOption(value, name) {
  const number = Number(value);
  if (value.trim() === '' || !Number.isFinite(number) || number < 0) {
    throw new Error(`--${name} requires a non-negative finite number.`);
  }
  return number;
}

function parseOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      base: { type: 'string' },
      candidate: { type: 'string' },
      rounds: { type: 'string', default: '5' },
      workloads: { type: 'string' },
      'max-wall-regression-pct': { type: 'string', default: '10' },
      'min-wall-delta-ms': { type: 'string', default: '5' },
      'json-out': { type: 'string' },
      'fail-on-regression': { type: 'boolean' },
      'allow-dirty': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return null;
  if (!values.base?.trim() || !values.candidate?.trim()) {
    throw new Error('Both --base and --candidate must point to built worktrees. See --help.');
  }
  const rounds = Number(values.rounds);
  if (!/^\d+$/u.test(values.rounds) || !Number.isSafeInteger(rounds) || rounds < 1) {
    throw new Error('--rounds requires a positive integer.');
  }
  const workloads = values.workloads?.split(',').map((name) => name.trim()) ?? WORKLOAD_NAMES;
  const unknown = workloads.filter((name) => !WORKLOAD_NAMES.includes(name));
  if (unknown.length > 0) {
    throw new Error(`Unknown --workloads entries: ${unknown.map((name) => JSON.stringify(name)).join(', ')}.`);
  }
  if (new Set(workloads).size !== workloads.length) throw new Error('--workloads contains duplicates.');
  const jsonOut = values['json-out'];
  if (jsonOut !== undefined && jsonOut.trim() === '') throw new Error('--json-out requires a file path.');
  return {
    base: values.base,
    candidate: values.candidate,
    rounds,
    workloads,
    maxWallRegressionPct: numericOption(values['max-wall-regression-pct'], 'max-wall-regression-pct'),
    minWallDeltaMs: numericOption(values['min-wall-delta-ms'], 'min-wall-delta-ms'),
    jsonOut,
    failOnRegression: values['fail-on-regression'],
  };
}

function systemEnvironment(source) {
  const systemKeys = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC']);
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => systemKeys.has(name.toUpperCase())));
  const pathKey = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
  if (pathKey) env[pathKey] = env[pathKey].split(path.delimiter).filter((entry) => path.isAbsolute(entry)).join(path.delimiter);
  return { ...env, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0' };
}

async function sandboxEnvironment(root, systemEnv) {
  const directories = {
    HOME: 'home',
    USERPROFILE: 'home',
    AW_HOME: 'aw-home',
    CODEX_HOME: 'codex',
    CLAUDE_CONFIG_DIR: 'claude',
    OPENCODE_CONFIG_DIR: 'opencode',
    XDG_CONFIG_HOME: 'xdg-config',
    XDG_CACHE_HOME: 'xdg-cache',
    XDG_DATA_HOME: 'xdg-data',
    XDG_STATE_HOME: 'xdg-state',
    XDG_RUNTIME_DIR: 'xdg-runtime',
    APPDATA: 'appdata',
    LOCALAPPDATA: 'local-appdata',
    TEMP: 'tmp',
    TMP: 'tmp',
    TMPDIR: 'tmp',
  };
  await Promise.all([...new Set(Object.values(directories))].map((dir) => fs.mkdir(path.join(root, dir), { mode: 0o700 })));
  return {
    ...systemEnv,
    ...Object.fromEntries(Object.entries(directories).map(([key, dir]) => [key, path.join(root, dir)])),
    GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
  };
}

async function inspectArm(input, verifyBuild, env, signal) {
  const repoRoot = await fs.realpath(input);
  async function git(args) {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd: repoRoot, env, signal, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  }
  const topLevel = (await git(['rev-parse', '--show-toplevel'])).replace(/\r?\n$/u, '');
  if (await fs.realpath(topLevel) !== repoRoot) throw new Error(`${input} must point to a Git worktree root.`);
  const gitHead = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
  const dirtyEntries = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const { buildFresh, buildGenerationId, cliEntrySha256 } = await verifyBuild(repoRoot);
  signal?.throwIfAborted();
  return {
    repoRoot, gitHead, gitDirtyCount: dirtyEntries.split('\0').filter(Boolean).length,
    buildFresh, buildGenerationId, cliEntrySha256,
  };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function parseWorkerOutput(stdout, { label, workloads, mode }) {
  let output;
  try {
    const line = stdout.trim();
    if (/[\r\n]/u.test(line)) throw new Error('Expected one JSON line.');
    output = JSON.parse(line);
  } catch (error) {
    throw new Error(`${label} returned invalid JSON.`, { cause: error });
  }
  if (!isRecord(output) || Object.keys(output).length !== workloads.length ||
    workloads.some((name) => !Object.hasOwn(output, name))) {
    throw new Error(`${label} did not return exactly the requested workloads (${workloads.join(', ')}).`);
  }
  return Object.fromEntries(workloads.map((name) => {
    const result = output[name];
    const invalid = (metric) => new Error(`${label} returned invalid ${metric} for ${name}.`);
    if (!isRecord(result)) throw invalid('measurement');
    if (mode === 'timing') {
      const { wallMs, cpuMs } = result;
      if (!Number.isFinite(wallMs) || wallMs <= 0) throw invalid('wallMs');
      if (!Number.isFinite(cpuMs) || cpuMs < 0) throw invalid('cpuMs');
      return [name, { wallMs, cpuMs }];
    }
    if (name === 'cli-cold-start-version') {
      if (!isCount(result.loadedModules) || result.loadedModules === 0) throw invalid('loadedModules');
      return [name, { loadedModules: result.loadedModules }];
    }
    const fsCounts = result.fs;
    if (!isRecord(fsCounts) || !isCount(fsCounts.total) || !fsMethods.every((method) => isCount(fsCounts[method])) ||
      fsCounts.total !== fsMethods.reduce((total, method) => total + fsCounts[method], 0)) {
      throw invalid('FS telemetry');
    }
    const telemetry = { fs: fsCounts };
    if (name.startsWith('native-')) {
      if (!isCount(result.nativeRunnerCalls)) throw invalid('nativeRunnerCalls');
      telemetry.nativeRunnerCalls = result.nativeRunnerCalls;
    }
    return [name, telemetry];
  }));
}

function summarize(samples, field) {
  const sorted = samples.map((sample) => sample[field]).sort((a, b) => a - b);
  const lowMiddle = sorted[Math.floor((sorted.length - 1) / 2)];
  const highMiddle = sorted[Math.floor(sorted.length / 2)];
  return {
    median: lowMiddle + (highMiddle - lowMiddle) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    min: sorted[0],
    max: sorted.at(-1),
  };
}

function timingVerdict({ base, candidate, deltaMs, deltaPct }, { maxWallRegressionPct, minWallDeltaMs }) {
  if (Math.abs(deltaPct) <= maxWallRegressionPct || Math.abs(deltaMs) < minWallDeltaMs) return 'same';
  if (candidate.min > base.max) return 'slower';
  if (candidate.max < base.min) return 'faster';
  return 'inconclusive';
}

function compareWorkload(name, samples, probes, options) {
  const base = summarize(samples.base, 'wallMs');
  const candidate = summarize(samples.candidate, 'wallMs');
  const deltaMs = candidate.median - base.median;
  const deltaPct = deltaMs / base.median * 100;
  if (!Number.isFinite(deltaPct)) throw new Error(`Cannot calculate wall median change for ${name}.`);
  const wallMs = { base, candidate, deltaMs, deltaPct };
  const verdict = timingVerdict(wallMs, options);
  const regressionReasons = [];
  if (verdict === 'slower') regressionReasons.push(`Wall median increased by ${deltaMs.toFixed(2)} ms (${deltaPct.toFixed(2)}%).`);
  function compareCount(metric, base, candidate) {
    const delta = candidate - base;
    if (delta > 0) regressionReasons.push(`${metric} increased by ${delta} (${base} → ${candidate}).`);
    return { base, candidate, delta };
  }
  const telemetry = {};
  if (probes.base.fs) {
    telemetry.fsScopedTotal = compareCount('fsScopedTotal', probes.base.fs.total, probes.candidate.fs.total);
    telemetry.fsScoped = Object.fromEntries(fsMethods.map((method) =>
      [method, compareCount(`fs.${method}`, probes.base.fs[method], probes.candidate.fs[method])]));
  }
  for (const metric of ['nativeRunnerCalls', 'loadedModules']) {
    if (probes.base[metric] !== undefined) {
      telemetry[metric] = compareCount(metric, probes.base[metric], probes.candidate[metric]);
    }
  }
  const baseMedian = summarize(samples.base, 'cpuMs').median;
  const candidateMedian = summarize(samples.candidate, 'cpuMs').median;
  const cpuDeltaPct = baseMedian === candidateMedian ? 0 : (candidateMedian - baseMedian) / baseMedian * 100;
  const cpuMs = Number.isFinite(cpuDeltaPct) ? { baseMedian, candidateMedian, deltaPct: cpuDeltaPct } : undefined;
  return { name, samplesPerArm: samples.base.length, samples, wallMs, cpuMs, telemetry, verdict, regressionReasons };
}

function textReport(report) {
  const { nodeVersion, platform, arch, cpuModel, cpuCount } = report.environment;
  const lines = [
    `AW worktree comparison · ${nodeVersion} · ${platform}/${arch} · ${cpuModel} (${cpuCount} logical CPUs)`,
    `${report.config.rounds} samples per arm · ${report.config.schedule.join(' ')} · wall thresholds >${report.config.maxWallRegressionPct}% and ≥${report.config.minWallDeltaMs} ms`,
  ];
  for (const [name, arm] of Object.entries(report.arms)) {
    lines.push(`${name}: ${arm.repoRoot} · HEAD ${arm.gitHead} · ${arm.gitDirtyCount} dirty files · build ${arm.buildGenerationId} · CLI SHA-256 ${arm.cliEntrySha256}`);
  }
  const timing = ({ median, min, max }) => `${median.toFixed(2)} [${min.toFixed(2)}–${max.toFixed(2)}]`;
  lines.push('', '| Workload | Base wall ms [range] | Candidate wall ms [range] | Δ wall | CPU median ms | FS calls | Native runner | Loaded modules | Verdict |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  const count = (probe) => probe ? `${probe.base} → ${probe.candidate}` : '—';
  for (const { name, wallMs, cpuMs, telemetry, verdict } of report.workloads) {
    const cpu = cpuMs ? `${cpuMs.baseMedian.toFixed(2)} → ${cpuMs.candidateMedian.toFixed(2)}` : '—';
    const fs = telemetry.fsScoped ? [count(telemetry.fsScopedTotal),
      ...fsMethods.map((method) => `${method} ${count(telemetry.fsScoped[method])}`)].join(', ') : '—';
    lines.push(`| ${name} | ${timing(wallMs.base)} | ${timing(wallMs.candidate)} | ${wallMs.deltaMs.toFixed(2)} ms (${wallMs.deltaPct.toFixed(2)}%) | ${cpu} | ${fs} | ${count(telemetry.nativeRunnerCalls)} | ${count(telemetry.loadedModules)} | ${verdict} |`);
  }
  lines.push('', `Overall timing: ${report.overallVerdict}. Regression: ${report.hasRegression ? 'yes' : 'no'}.`);
  for (const { name, regressionReasons } of report.workloads) {
    for (const reason of regressionReasons) lines.push(`- ${name}: ${reason}`);
  }
  return lines.join('\n');
}

export async function runComparison(args = process.argv.slice(2), dependencies = {}) {
  const options = parseOptions(args);
  const log = dependencies.log ?? console.log;
  if (!options) {
    log(usage);
    return 0;
  }
  const signal = dependencies.signal;
  const env = systemEnvironment(dependencies.env ?? process.env);
  const verifyBuild = dependencies.requireFreshBuild ?? requireFreshBuild;
  const executeWorker = dependencies.runProcessTree ?? runProcessTree;
  const timestamp = new Date().toISOString();
  signal?.throwIfAborted();
  const base = await inspectArm(options.base, verifyBuild, env, signal);
  const candidate = await inspectArm(options.candidate, verifyBuild, env, signal);

  async function sample(arm, mode, phase) {
    signal?.throwIfAborted();
    const label = `${arm} ${phase} ${mode}`;
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-perf-compare-'));
    try {
      const sandboxRoot = await fs.realpath(temp);
      const repoRoot = arm === 'A' ? base.repoRoot : candidate.repoRoot;
      const input = { repoRoot, sandboxRoot, workloads: options.workloads, mode };
      const result = await executeWorker({
        label,
        command: process.execPath,
        args: [workerPath, JSON.stringify(input)],
        cwd: sandboxRoot,
        env: await sandboxEnvironment(sandboxRoot, env),
        signal,
        forceSignal: dependencies.forceSignal,
        timeoutMs: workerTimeoutMs,
      });
      signal?.throwIfAborted();
      if (result.exitCode !== 0) throw new Error(`${label} failed with exit code ${result.exitCode}.`);
      return parseWorkerOutput(result.stdout, { ...input, label });
    } finally {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  for (const arm of arms) await sample(arm, 'timing', 'warmup');
  const schedule = [];
  const timings = { A: [], B: [] };
  for (let round = 0; round < options.rounds; round += 1) {
    const order = round % 2 === 0 ? arms : ['B', 'A'];
    for (const arm of order) {
      timings[arm].push(await sample(arm, 'timing', `round ${round + 1}`));
      schedule.push(arm);
    }
  }
  const baseProbe = await sample('A', 'telemetry', 'probe');
  const candidateProbe = await sample('B', 'telemetry', 'probe');
  const workloads = options.workloads.map((name) => compareWorkload(name, {
    base: timings.A.map((sample) => sample[name]),
    candidate: timings.B.map((sample) => sample[name]),
  }, { base: baseProbe[name], candidate: candidateProbe[name] }, options));
  const hasRegression = workloads.some(({ regressionReasons }) => regressionReasons.length > 0);
  const overallVerdict = ['slower', 'inconclusive', 'faster', 'same']
    .find((verdict) => workloads.some((workload) => workload.verdict === verdict));
  const cpus = os.cpus();
  const report = {
    schemaVersion: 1,
    kind: 'aw-perf-worktree-comparison',
    timestamp,
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: cpus[0]?.model ?? 'unknown',
      cpuCount: cpus.length,
    },
    config: {
      rounds: options.rounds,
      maxWallRegressionPct: options.maxWallRegressionPct,
      minWallDeltaMs: options.minWallDeltaMs,
      schedule,
    },
    arms: { base, candidate },
    workloads,
    overallVerdict,
    hasRegression,
  };
  signal?.throwIfAborted();
  if (options.jsonOut) await fs.writeFile(options.jsonOut, `${JSON.stringify(report, null, 2)}\n`, { signal });
  signal?.throwIfAborted();
  log(textReport(report));
  return options.failOnRegression && hasRegression ? 1 : 0;
}

async function main() {
  const controller = new AbortController();
  const forceController = new AbortController();
  let receivedSignal;
  const handlers = Object.keys(signalExitCodes).map((signal) => {
    const handler = () => {
      if (receivedSignal) {
        forceController.abort();
      } else {
        receivedSignal = signal;
        controller.abort(new Error(`Comparison interrupted by ${signal}.`));
      }
    };
    process.on(signal, handler);
    return [signal, handler];
  });
  try {
    return await runComparison(process.argv.slice(2), {
      signal: controller.signal,
      forceSignal: forceController.signal,
    });
  } catch (error) {
    if (receivedSignal && (error === controller.signal.reason || error.cause === controller.signal.reason)) {
      return signalExitCodes[receivedSignal];
    }
    throw error;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}
