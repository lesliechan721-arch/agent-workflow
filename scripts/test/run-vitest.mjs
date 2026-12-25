import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { prepareNativeTestEnvironment } from './native-test-environment.mjs';
import { runProcessTree } from '../perf/process-tree.mjs';
import { formatTestWorkers, vitestWorkerInvocation } from '../../packages/cli/scripts/test-workers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEST_RUNNER_PROCESS_TREE_ENV = 'AW_TEST_RUNNER_PROCESS_TREE';
const TEST_RUN_ID_ENV = 'AW_TEST_RUN_ID';
const TEST_METRICS_DIR_ENV = 'AW_TEST_METRICS_DIR';
const VITEST_LIST_COLLECTION_ERROR_MARKER = 'There were unhandled errors during test collection';
const SIGNAL_EXIT_CODES = new Map([
  ['SIGINT', 130],
  ['SIGTERM', 143],
]);

async function inspectVitestListInvocation(args, cwd) {
  const doubleDash = args.indexOf('--');
  const cliArgs = doubleDash === -1 ? args : args.slice(0, doubleDash);
  if (!cliArgs.includes('list')) return { isList: false, expectsStdoutJson: false };
  if (cliArgs.some((arg) => arg === '--help' || arg === '-h' || arg === '--version' || arg === '-v')) {
    return { isList: false, expectsStdoutJson: false };
  }
  try {
    const require = createRequire(path.join(cwd, 'package.json'));
    const { parseCLI } = await import(pathToFileURL(require.resolve('vitest/node')).href);
    const probe = parseCLI(['vitest', 'run', ...args]);
    const parsed = parseCLI(['vitest', ...args]);
    const isList = probe.filter[0] === 'list'
      || (parsed.options.filesOnly === true && !parsed.filter.includes('list'));
    if (!isList || parsed.options.help || parsed.options.version) {
      return { isList: false, expectsStdoutJson: false };
    }
    return { isList: true, expectsStdoutJson: typeof parsed.options.json === 'boolean' };
  } catch {
    return { isList: true, expectsStdoutJson: false };
  }
}

function resolveVitestEntry(cwd) {
  const require = createRequire(path.join(cwd, 'package.json'));
  return path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
}

export function isPathInsideRoot(root, candidate, pathApi = path) {
  const relative = pathApi.relative(root, candidate);
  return !pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`);
}

async function resolveTempPath(directory) {
  let ancestor = path.resolve(directory);
  const missing = [];
  while (true) {
    try {
      return path.join(await fs.realpath(ancestor), ...missing);
    } catch (error) {
      const parent = path.dirname(ancestor);
      if (error.code !== 'ENOENT' || parent === ancestor) throw error;
      missing.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function parseRunVitestInvocation(rawArgs) {
  let cwd = process.cwd();
  let args = [...rawArgs];
  if (args[0] === '--cwd' || args[0]?.startsWith('--cwd=')) {
    const value = args[0] === '--cwd' ? args[1] : args[0].slice('--cwd='.length);
    if (!value || (args[0] === '--cwd' && value.startsWith('-'))) {
      return { error: 'Missing directory value for --cwd.' };
    }
    cwd = path.resolve(process.cwd(), value);
    args = args.slice(args[0] === '--cwd' ? 2 : 1);
  }
  if (args[0] === 'run' && args[1] === '--') {
    args = ['run', ...args.slice(2)];
  }
  return { cwd, args };
}

function posixPsPreflightFailure() {
  try {
    // Match snapshotPosixRunProcesses, but discard the process table and its environment data.
    const { error, signal, status, stderr } = spawnSync('ps', [
      'eww', '-Ao', 'pid=,ppid=,pgid=,state=,lstart=,command=',
    ], {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      timeout: 5_000,
      killSignal: 'SIGKILL',
    });
    if (error) return error.code ?? error.message;
    if (!signal && status === 0) return null;
    const reason = signal ? `signal ${signal}` : `exit code ${status}`;
    const detail = stderr?.slice(0, 512).replace(/\s+/gu, ' ').trim();
    return detail ? `${reason} (${detail})` : reason;
  } catch (error) {
    return error?.code ? `${error.code}: ${error.message}` : String(error);
  }
}

export async function runVitest(rawArgs = process.argv.slice(2)) {
  const parsed = parseRunVitestInvocation(rawArgs);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const { cwd, args } = parsed;
  try {
    const stat = await fs.stat(cwd);
    if (!stat.isDirectory()) {
      process.stderr.write(`Vitest --cwd target is not a directory: ${cwd}\n`);
      return 2;
    }
  } catch (error) {
    process.stderr.write(`Vitest --cwd target is unavailable (${cwd}): ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const tempDir = os.tmpdir();
  const resolvedTempDir = await resolveTempPath(tempDir);
  if (isPathInsideRoot(await fs.realpath(repoRoot), resolvedTempDir)) {
    process.stderr.write(
      `Vitest temporary directory "${tempDir}" is inside repository "${repoRoot}". `
      + 'Nested pnpm fixtures can discover pnpm-workspace.yaml in a parent directory. '
      + 'Unset TMPDIR, TEMP and TMP or set them to a directory outside the repository.\n',
    );
    return 2;
  }
  const workers = vitestWorkerInvocation(args);
  if (process.platform !== 'win32') {
    const failure = posixPsPreflightFailure();
    if (failure !== null) {
      process.stderr.write(
        `POSIX ps preflight failed: ${failure}\n`
        + 'The Vitest wrapper requires permission to query the POSIX process table via ps. '
        + 'Rerun outside any sandbox that blocks ps.\n',
      );
      return 1;
    }
  }
  process.stderr.write(formatTestWorkers('vitest', workers));
  const nativeEnvironment = await prepareNativeTestEnvironment();
  const tempRoot = await fs.mkdtemp(path.join(resolvedTempDir, 'aw-test-run-'));
  let processTreeCleaned = false;
  const startedAt = performance.now();
  const correlationRunId = process.env[TEST_RUN_ID_ENV] || undefined;
  const runId = randomUUID();
  const processTreeMetrics = {};
  const listInvocation = await inspectVitestListInvocation(args, cwd);
  let listStdout = '';
  let listStderrTail = '';
  let listCollectionError = false;
  const controller = new AbortController();
  const forceController = new AbortController();
  let receivedSignal;
  const signalHandlers = new Map();
  for (const signal of SIGNAL_EXIT_CODES.keys()) {
    const handler = () => {
      if (!receivedSignal) {
        receivedSignal = signal;
        controller.abort(new Error(`Vitest wrapper received ${signal}.`));
        return;
      }
      forceController.abort(new Error(`Vitest wrapper received repeated ${signal}.`));
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  try {
    const result = await runProcessTree({
      label: 'Vitest',
      command: process.execPath,
      args: [resolveVitestEntry(cwd), ...args],
      cwd,
      env: {
        ...nativeEnvironment,
        TMPDIR: tempRoot,
        TEMP: tempRoot,
        TMP: tempRoot,
        [TEST_RUNNER_PROCESS_TREE_ENV]: '1',
        [TEST_RUN_ID_ENV]: runId,
      },
      metrics: process.env[TEST_METRICS_DIR_ENV] ? processTreeMetrics : undefined,
      signal: controller.signal,
      forceSignal: forceController.signal,
      timeoutMs: null,
      allowNonZeroExitCode: true,
      captureOutput: false,
      onStdout: (text) => {
        if (listInvocation.expectsStdoutJson) listStdout += text;
        process.stdout.write(text);
      },
      onStderr: (text) => {
        if (listInvocation.isList && !listCollectionError) {
          const combined = listStderrTail + text;
          if (combined.includes(VITEST_LIST_COLLECTION_ERROR_MARKER)) {
            listCollectionError = true;
          } else {
            listStderrTail = combined.slice(-VITEST_LIST_COLLECTION_ERROR_MARKER.length);
          }
        }
        process.stderr.write(text);
      },
    });
    processTreeCleaned = true;
    if (receivedSignal) {
      return SIGNAL_EXIT_CODES.get(receivedSignal);
    }
    const exitCode = result.exitCode ?? 1;
    if (exitCode === 0 && listInvocation.isList) {
      if (listCollectionError) {
        process.stderr.write('Vitest list exited 0 after unhandled test collection errors; failing closed.\n');
        return 1;
      }
      if (listInvocation.expectsStdoutJson) {
        let validJsonArray = false;
        try {
          validJsonArray = Array.isArray(JSON.parse(listStdout));
        } catch {
          validJsonArray = false;
        }
        if (!validJsonArray) {
          process.stderr.write('Vitest list --json exited 0 without a valid JSON array on stdout; failing closed.\n');
          return 1;
        }
      }
    }
    return exitCode;
  } catch (error) {
    if (receivedSignal && error === controller.signal.reason) {
      processTreeCleaned = true;
      return SIGNAL_EXIT_CODES.get(receivedSignal);
    }
    throw error;
  } finally {
    for (const [signal, handler] of signalHandlers) {
      process.removeListener(signal, handler);
    }
    if (processTreeCleaned) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } else {
      process.stderr.write(`Vitest temporary files retained because process-tree cleanup was not confirmed: ${tempRoot}\n`);
    }
    const metricsDir = process.env[TEST_METRICS_DIR_ENV];
    if (metricsDir) {
      await fs.mkdir(metricsDir, { recursive: true });
      const resourceUsage = process.resourceUsage();
      const metrics = {
        runId,
        correlationRunId,
        wallMs: performance.now() - startedAt,
        maxRssMb: resourceUsage.maxRSS / 1024,
        managedSpawnCount: processTreeMetrics.managedSpawnCount ?? 0,
        processTableScanCount: processTreeMetrics.processTableScanCount ?? 0,
        peakLiveDescendants: processTreeMetrics.peakLiveDescendants === undefined
          ? 0
          : processTreeMetrics.peakLiveDescendants,
        cleanupFailureCount: processTreeMetrics.cleanupFailureCount ?? 0,
        leakedProcessCount: processTreeMetrics.leakedProcessCount === undefined
          ? 0
          : processTreeMetrics.leakedProcessCount,
        maxRssScope: 'vitest-wrapper',
      };
      await fs.writeFile(
        path.join(metricsDir, `${encodeURIComponent(runId)}.json`),
        `${JSON.stringify(metrics)}${os.EOL}`,
        { flag: 'wx' },
      );
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    process.exitCode = await runVitest();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
