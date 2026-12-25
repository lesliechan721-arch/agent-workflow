import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const wrapperPath = path.join(repositoryRoot, 'scripts/test/run-vitest.mjs');
const syntheticProcessPath = path.join(repositoryRoot, 'scripts/test/synthetic-process.mjs');
const roots = [];
const observedPids = [];
const observedProcessGroups = [];
const itOnPosix = process.platform === 'win32' ? it.skip : it;
const hostProcessInspectionAvailable = process.platform !== 'win32' &&
  spawnSync('ps', ['-Ao', 'pid=,ppid=,lstart='], { stdio: 'ignore' }).status === 0;
const itWithPosixInspection = hostProcessInspectionAvailable ? it : it.skip;

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readJsonEventually(filePath, timeoutMs = 2_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function waitForExit(pid, timeoutMs = 2_000) {
  const deadline = performance.now() + timeoutMs;
  while (isProcessAlive(pid) && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function createFixture(source) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-vitest-wrapper-'));
  roots.push(root);
  const packageRoot = path.join(root, 'node_modules/vitest');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), '{"private":true}\n');
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
    name: 'vitest',
    version: '0.0.0-test',
    exports: { './package.json': './package.json' },
  }));
  await fs.writeFile(path.join(packageRoot, 'vitest.mjs'), source);
  return root;
}

async function createRealVitestFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-real-vitest-wrapper-'));
  roots.push(root);
  const packageRoot = path.join(root, 'node_modules/vitest');
  const realPackageRoot = await fs.realpath(
    path.join(repositoryRoot, 'packages/cli/node_modules/vitest'),
  );
  await fs.mkdir(path.dirname(packageRoot), { recursive: true });
  await fs.symlink(realPackageRoot, packageRoot, 'dir');
  await fs.mkdir(path.join(root, 'tests'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
    private: true,
    scripts: {
      test: `node ${JSON.stringify(wrapperPath)} run tests/hang.test.mjs`,
    },
  }));
  await fs.writeFile(path.join(root, 'tests/hang.test.mjs'), [
    "import fs from 'node:fs';",
    `import { startSyntheticProcessWatchdog } from ${JSON.stringify(syntheticProcessPath)};`,
    "import { test } from 'vitest';",
    "test('hangs in a real worker', async () => {",
    "  startSyntheticProcessWatchdog();",
    "  fs.writeFileSync(process.env.WORKER_PID_FILE, JSON.stringify({ worker: process.pid }));",
    "  await new Promise(() => {});",
    "});",
  ].join('\n'));
  return root;
}

async function createPsShim(root, failFile, { failAfterPreflight = false } = {}) {
  const binDir = path.join(root, 'bin');
  const realPs = spawnSync('which', ['ps'], { encoding: 'utf8' }).stdout.trim();
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(path.join(binDir, 'ps'), [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    `if (fs.existsSync(${JSON.stringify(failFile)})) process.exit(1);`,
    failAfterPreflight ? `fs.writeFileSync(${JSON.stringify(failFile)}, '1'); process.exit(0);` : '',
    `const result = spawnSync(${JSON.stringify(realPs)}, process.argv.slice(2), { stdio: 'inherit' });`,
    'process.exit(result.status ?? 1);',
  ].join('\n'));
  await fs.chmod(path.join(binDir, 'ps'), 0o755);
  return binDir;
}

async function createEmptyPsShim(root) {
  const binDir = path.join(root, 'empty-ps-bin');
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(path.join(binDir, 'ps'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  await fs.chmod(path.join(binDir, 'ps'), 0o755);
  return binDir;
}

function spawnWrapper(cwd, args, env) {
  const child = spawn(process.execPath, [wrapperPath, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, closed };
}

function waitForChildClose(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

afterEach(async () => {
  for (const pid of observedProcessGroups.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // The process group already exited.
    }
  }
  for (const pid of observedPids.splice(0)) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The process exited between the check and the signal.
      }
    }
  }
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('Vitest process-tree wrapper', () => {
  itOnPosix.each([
    ['exit code 23', '#!/bin/sh\necho "Operation not permitted" >&2\nexit 23\n'],
    ['ENOENT', null],
  ])('stops before creating run files or starting Vitest on ps failure (%s)', async (detail, shim) => {
    const fixture = await createFixture([
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.env.STARTED_FILE, 'started');",
    ].join('\n'));
    const binDir = path.join(fixture, 'bin');
    const tempBase = path.join(fixture, 'temp');
    await fs.mkdir(binDir);
    await fs.mkdir(tempBase);
    if (shim) await fs.writeFile(path.join(binDir, 'ps'), shim, { mode: 0o755 });
    const result = await spawnWrapper(fixture, ['run'], {
      PATH: binDir,
      TMPDIR: tempBase,
      TEMP: tempBase,
      TMP: tempBase,
      STARTED_FILE: path.join(tempBase, 'vitest-started'),
      AW_TEST_METRICS_DIR: path.join(tempBase, 'metrics'),
    }).closed;

    expect(result).toMatchObject({ code: 1, signal: null });
    expect(await fs.readdir(tempBase)).toEqual([]);
    expect(result.stderr).toContain(detail);
    expect(result.stderr).toMatch(/Vitest.*permission.*POSIX process table.*ps/u);
    expect(result.stderr).toMatch(/rerun.*sandbox/iu);
    expect(result.stderr).not.toContain('AW_TEST_WORKERS');
  }, 5_000);

  it.each([0, 7])('removes this run\'s temporary files after exit %s and preserves siblings', async (exitCode) => {
    const fixture = await createFixture([
      "import fs from 'node:fs';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      "const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-test-isolation-'));",
      "fs.writeFileSync(path.join(root, 'client-cache'), 'cache');",
      "fs.writeFileSync(process.env.TEMP_INFO_FILE, JSON.stringify({ root, tmpDir: os.tmpdir(), env: [process.env.TMPDIR, process.env.TEMP, process.env.TMP] }));",
      `process.exit(${exitCode});`,
    ].join('\n'));
    const tempBase = path.join(fixture, 'temp');
    await fs.mkdir(tempBase);
    const sibling = path.join(tempBase, 'foreign-cache');
    await fs.writeFile(sibling, 'preserved');
    const tempInfoFile = path.join(fixture, 'temp-info.json');
    const binDir = await createEmptyPsShim(fixture);
    const result = await spawnWrapper(fixture, ['run'], {
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      TMPDIR: tempBase,
      TEMP: tempBase,
      TMP: tempBase,
      TEMP_INFO_FILE: tempInfoFile,
    }).closed;
    const info = JSON.parse(await fs.readFile(tempInfoFile, 'utf8'));

    expect(result.code).toBe(exitCode);
    await expect(fs.stat(info.root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(info.tmpDir).not.toBe(tempBase);
    expect(info.env).toEqual([info.tmpDir, info.tmpDir, info.tmpDir]);
    await expect(fs.stat(info.tmpDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(sibling, 'utf8')).resolves.toBe('preserved');
  });

  it('sets a unique run ID and writes opt-in machine-readable metrics', async () => {
    const fixture = await createFixture([
      "import fs from 'node:fs';",
      'await new Promise((resolve) => setTimeout(resolve, 600));',
      "fs.writeFileSync(process.env.RUN_ID_FILE, process.env.AW_TEST_RUN_ID);",
    ].join('\n'));
    const metricsDir = path.join(fixture, 'metrics');
    const binDir = await createEmptyPsShim(fixture);
    const runIdFile = path.join(fixture, 'run-id');
    const result = await spawnWrapper(fixture, ['run'], {
      AW_TEST_METRICS_DIR: metricsDir,
      AW_TEST_RUN_ID: '',
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      RUN_ID_FILE: runIdFile,
    }).closed;
    const runId = await fs.readFile(runIdFile, 'utf8');
    const metrics = JSON.parse(await fs.readFile(
      path.join(metricsDir, `${encodeURIComponent(runId)}.json`),
      'utf8',
    ));
    expect(result.code).toBe(0);
    expect(runId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(metrics).toMatchObject({
      runId,
      managedSpawnCount: 1,
      cleanupFailureCount: 0,
      leakedProcessCount: 0,
      maxRssScope: 'vitest-wrapper',
    });
    expect(metrics).not.toHaveProperty('correlationRunId');
    for (const name of [
      'wallMs',
      'maxRssMb',
      'processTableScanCount',
      'peakLiveDescendants',
    ]) {
      expect(metrics[name]).toBeTypeOf('number');
      expect(metrics[name]).toBeGreaterThanOrEqual(0);
    }
    expect(metrics.processTableScanCount).toBeLessThanOrEqual(1);
  });

  it('uses distinct invocation IDs while preserving an upstream correlation ID', async () => {
    const fixture = await createFixture([
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.env.RUN_ID_FILE, process.env.AW_TEST_RUN_ID);",
    ].join('\n'));
    const binDir = await createEmptyPsShim(fixture);
    const metricsDir = path.join(fixture, 'metrics');
    const runIdFiles = [
      path.join(fixture, 'run-id-1'),
      path.join(fixture, 'run-id-2'),
    ];
    const results = [];
    for (const runIdFile of runIdFiles) {
      results.push(await spawnWrapper(fixture, ['run'], {
        AW_TEST_METRICS_DIR: metricsDir,
        AW_TEST_RUN_ID: 'parent/run-id',
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        RUN_ID_FILE: runIdFile,
      }).closed);
    }
    const childRunIds = await Promise.all(
      runIdFiles.map((runIdFile) => fs.readFile(runIdFile, 'utf8')),
    );
    const metricFileNames = (await fs.readdir(metricsDir)).sort();
    const metrics = await Promise.all(metricFileNames.map(async (fileName) =>
      JSON.parse(await fs.readFile(path.join(metricsDir, fileName), 'utf8'))
    ));

    expect(results).toEqual([
      expect.objectContaining({ code: 0 }),
      expect.objectContaining({ code: 0 }),
    ]);
    expect(new Set(childRunIds).size).toBe(2);
    expect(childRunIds).toEqual([
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
    ]);
    expect(metricFileNames).toHaveLength(2);
    expect(metrics.map(({ runId }) => runId).sort()).toEqual([...childRunIds].sort());
    for (const [index, metric] of metrics.entries()) {
      expect(metric).toMatchObject({ correlationRunId: 'parent/run-id' });
      expect(metricFileNames[index]).toBe(`${encodeURIComponent(metric.runId)}.json`);
    }
  });

  it('does not write metrics when measurement mode is disabled', async () => {
    const fixture = await createFixture('process.exit(0);');
    const metricsDir = path.join(fixture, 'metrics');
    const binDir = await createEmptyPsShim(fixture);
    const result = await spawnWrapper(fixture, ['run'], {
      AW_TEST_METRICS_DIR: '',
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    }).closed;

    expect(result.code).toBe(0);
    await expect(fs.stat(metricsDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('allows normal synthetic process cleanup before its TTL', async () => {
    const child = spawn(process.execPath, [syntheticProcessPath, '--ttl-ms', '1_000'], {
      stdio: 'ignore',
    });
    observedPids.push(child.pid);
    const closed = waitForChildClose(child);
    child.kill('SIGTERM');

    await expect(closed).resolves.toMatchObject({ code: null, signal: 'SIGTERM' });
  });

  it('exits an uncollected synthetic process with 124 at a short TTL', async () => {
    const startedAt = performance.now();
    const child = spawn(process.execPath, [syntheticProcessPath, '--ttl-ms', '40'], {
      stdio: 'ignore',
    });
    observedPids.push(child.pid);

    await expect(waitForChildClose(child)).resolves.toEqual({ code: 124, signal: null });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ])('returns %s convention for an interrupted Vitest process', async (signal, expectedCode) => {
    const fixture = await createFixture([
      "import fs from 'node:fs';",
      "import os from 'node:os';",
      "import path from 'node:path';",
      "const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-test-isolation-'));",
      "fs.writeFileSync(path.join(tempRoot, 'client-cache'), 'cache');",
      "fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ root: process.pid, tempRoot }));",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGINT', () => {});",
      'setTimeout(() => process.exit(124), 30_000);',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const binDir = await createEmptyPsShim(fixture);
    const pidFile = path.join(fixture, 'pid.json');
    const run = spawnWrapper(fixture, ['run'], {
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      PID_FILE: pidFile,
    });
    const pids = await readJsonEventually(pidFile);
    observedPids.push(pids.root);
    roots.push(pids.tempRoot);
    await new Promise((resolve) => setTimeout(resolve, 300));
    run.child.kill(signal);

    await expect(run.closed).resolves.toMatchObject({ code: expectedCode, signal: null });
    await expect(fs.stat(pids.tempRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  itWithPosixInspection('forwards arguments, output, and exit code while cleaning inherited-output descendants', async () => {
    const foreign = spawn(process.execPath, [syntheticProcessPath], {
      detached: true,
      env: { ...process.env, AW_TEST_RUN_ID: 'parent/run-id' },
      stdio: 'ignore',
    });
    foreign.unref();
    observedPids.push(foreign.pid);
    const fixture = await createFixture([
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      `const descendant = spawn(process.execPath, [${JSON.stringify(syntheticProcessPath)}, '--ignore-sigterm'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });`,
      "fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ root: process.pid, descendant: descendant.pid, args: process.argv.slice(2) }));",
      "process.stdout.write('fixture stdout\\n');",
      "process.stderr.write('fixture stderr\\n');",
      'setTimeout(() => process.exit(7), 500);',
    ].join('\n'));
    const pidFile = path.join(fixture, 'pids.json');
    const run = spawnWrapper(fixture, ['run', '--config', 'fixture.config.ts'], {
      AW_TEST_RUN_ID: 'parent/run-id',
      PID_FILE: pidFile,
    });
    const pids = await readJsonEventually(pidFile);
    observedPids.push(pids.root, pids.descendant);
    const result = await run.closed;
    await waitForExit(pids.descendant);

    expect(result).toMatchObject({ code: 7, signal: null });
    expect(result.stdout).toContain('fixture stdout');
    expect(result.stderr).toContain('fixture stderr');
    expect(pids.args).toEqual(['run', '--config', 'fixture.config.ts']);
    expect(isProcessAlive(pids.descendant)).toBe(false);
    expect(isProcessAlive(foreign.pid)).toBe(true);
  });

  itWithPosixInspection.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ])('keeps handling repeated %s while it cleans its tree', async (signal, expectedCode) => {
    const fixture = await createFixture([
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      `const descendant = spawn(process.execPath, [${JSON.stringify(syntheticProcessPath)}, '--ignore-sigterm', '--ignore-sigint'], { detached: true, stdio: 'ignore' });`,
      "fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ root: process.pid, descendant: descendant.pid }));",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGINT', () => {});",
      'setTimeout(() => process.exit(124), 30_000);',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const pidFile = path.join(fixture, 'pids.json');
    const run = spawnWrapper(fixture, ['run'], { PID_FILE: pidFile });
    const pids = await readJsonEventually(pidFile);
    observedPids.push(pids.root, pids.descendant);
    const interruptedAt = performance.now();
    run.child.kill(signal);
    await new Promise((resolve) => setTimeout(resolve, 25));
    run.child.kill(signal);
    const result = await run.closed;
    await Promise.all([waitForExit(pids.root), waitForExit(pids.descendant)]);

    expect(result).toMatchObject({ code: expectedCode, signal: null });
    expect(performance.now() - interruptedAt).toBeLessThan(1_400);
    expect(isProcessAlive(pids.root)).toBe(false);
    expect(isProcessAlive(pids.descendant)).toBe(false);
  });

  itWithPosixInspection('cleans a real Vitest worker after repeated SIGINT through pnpm', async () => {
    const fixture = await createRealVitestFixture();
    const workerPidFile = path.join(fixture, 'worker.pid');
    const pnpmExecPath = process.env.npm_execpath;
    const command = pnpmExecPath ? process.execPath : 'pnpm';
    const args = pnpmExecPath ? [pnpmExecPath, 'test'] : ['test'];
    const run = spawn(command, args, {
      cwd: fixture,
      env: { ...process.env, WORKER_PID_FILE: workerPidFile },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    observedProcessGroups.push(run.pid);
    observedPids.push(run.pid);
    const closed = new Promise((resolve, reject) => {
      run.once('error', reject);
      run.once('close', (code, signal) => resolve({ code, signal }));
    });
    const { worker: workerPid } = await readJsonEventually(workerPidFile, 10_000);
    observedPids.push(workerPid);

    process.kill(-run.pid, 'SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 25));
    try {
      process.kill(-run.pid, 'SIGINT');
    } catch {
      // The pnpm foreground process group can already have exited.
    }
    await closed;
    await waitForExit(workerPid, 3_000);

    expect(isProcessAlive(workerPid)).toBe(false);
  });

  itWithPosixInspection('reports cleanup verification failure instead of hiding it as SIGINT', async () => {
    const fixture = await createFixture([
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "import os from 'node:os';",
      `const descendant = spawn(process.execPath, [${JSON.stringify(syntheticProcessPath)}], { detached: true, stdio: 'ignore' });`,
      "fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ root: process.pid, descendant: descendant.pid, tempRoot: os.tmpdir() }));",
      "process.on('SIGINT', () => {});",
      'setTimeout(() => process.exit(124), 30_000);',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const binDir = path.join(fixture, 'bin');
    const failFile = path.join(fixture, 'fail-ps');
    const pidFile = path.join(fixture, 'pids.json');
    const metricsDir = path.join(fixture, 'metrics');
    await createPsShim(fixture, failFile);
    const run = spawnWrapper(fixture, ['run'], {
      AW_TEST_METRICS_DIR: metricsDir,
      AW_TEST_RUN_ID: 'cleanup-failure',
      PID_FILE: pidFile,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    });
    const pids = await readJsonEventually(pidFile);
    observedPids.push(pids.root, pids.descendant);
    roots.push(pids.tempRoot);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await fs.writeFile(failFile, '1');
    run.child.kill('SIGINT');
    const result = await run.closed;

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('cleanup could not verify process-tree ownership');
    expect(result.stderr).toContain(pids.tempRoot);
    await expect(fs.stat(pids.tempRoot)).resolves.toBeDefined();
    const [metricsFileName] = await fs.readdir(metricsDir);
    const metrics = await readJsonEventually(path.join(metricsDir, metricsFileName));
    expect(metrics).toMatchObject({
      correlationRunId: 'cleanup-failure',
      cleanupFailureCount: 1,
      leakedProcessCount: null,
    });
    expect(metricsFileName).toBe(`${encodeURIComponent(metrics.runId)}.json`);
  });

  itOnPosix('fails cleanup without leaking a worker when snapshots never establish ownership', async () => {
    const fixture = await createFixture([
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      `const worker = spawn(process.execPath, [${JSON.stringify(syntheticProcessPath)}], { stdio: 'ignore' });`,
      "fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ root: process.pid, worker: worker.pid }));",
      "process.on('SIGINT', () => {});",
      'setTimeout(() => process.exit(124), 30_000);',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const failFile = path.join(fixture, 'fail-ps');
    const pidFile = path.join(fixture, 'pids.json');
    const binDir = await createPsShim(fixture, failFile, { failAfterPreflight: true });
    const run = spawnWrapper(fixture, ['run'], {
      PID_FILE: pidFile,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    });
    const pids = await readJsonEventually(pidFile);
    observedPids.push(pids.root, pids.worker);
    run.child.kill('SIGINT');
    const result = await run.closed;
    await waitForExit(pids.worker);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('cleanup could not verify process-tree ownership');
    expect(isProcessAlive(pids.worker)).toBe(false);
  });
});
