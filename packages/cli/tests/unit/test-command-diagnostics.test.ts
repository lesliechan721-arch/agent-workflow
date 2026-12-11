import childProcess from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import fs from 'fs-extra';
import { NATIVE_TOOL_CONTEXT_ENV, readNativeTool } from '@lesliechan721/aw-native-runtime/reader';
import { describe, expect, it, vi } from 'vitest';

import { sanitizeTestDiagnostic, TestCommandDiagnostics } from '../helpers/test-command-diagnostics.js';
import { createIsolatedTestEnv } from '../helpers/test-isolation.js';
import { waitForProcessExit } from '../support/process-tree.js';
import { writeFixtureConfig } from '../helpers/vitest-fixture.js';
import * as processOperations from '../../src/utils/process-tree.js';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('test command diagnostics', () => {
  it.skipIf(process.platform !== 'win32')('waits for a busy Windows directory to be released before completing cleanup', async () => {
    const isolated = await createIsolatedTestEnv();
    const previousCwd = process.cwd();
    let release: NodeJS.Timeout | undefined;
    try {
      process.chdir(isolated.layout.fixtureCwd);
      await expect(fs.rmdir(isolated.layout.fixtureCwd)).rejects.toMatchObject({ code: 'EBUSY' });

      release = setTimeout(() => process.chdir(previousCwd), 250);
      await isolated.cleanup();

      await expect(fs.pathExists(isolated.layout.rootDir)).resolves.toBe(false);
    } finally {
      clearTimeout(release);
      process.chdir(previousCwd);
      await isolated.cleanup();
    }
  });

  it('archives numeric npm timing and cache evidence without paths, URLs, or credentials', async ({ task, signal }) => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR!, 'aw-diagnostic-redaction-'));
    process.env.AW_TEST_DIAGNOSTICS_DIR = path.join(root, 'diagnostics');
    process.env.NPM_TOKEN = 'private-test-token';
    const diagnostics = new TestCommandDiagnostics('npm', task.name, signal);
    const logs = path.join(root, 'raw-logs');
    await fs.outputFile(path.join(logs, 'test-debug-0.log'), [
      'http fetch GET 200 https://user:private-test-token@private.example/pkg (cache hit)',
      'http fetch GET 200 https://private.example/pkg (cache miss)',
      'http fetch GET 200 https://private.example/pkg (cache revalidated)',
    ].join('\n'));
    await fs.outputJson(path.join(logs, 'test-timing.json'), {
      metadata: { command: [root, 'private-test-token'] },
      timers: {
        npm: 123, 'command:install': 100, idealTree: 90, 'reify:loadTrees': 80,
        'reify:unpack': 70, 'reify:build': 60,
        [`build:${root}`]: 42, 'token=private-test-token': 5,
      },
      unfinishedTimers: { install: [1, 2] },
    });
    const stderr = vi.spyOn(process.stderr, 'write');
    let logSummary: Record<string, unknown>;
    try {
      await diagnostics.npmLogs(logs, path.join(process.env.HOME!, '.npm'));
      const line = stderr.mock.calls.map(([text]) => String(text))
        .find((text) => text.startsWith('[pack-smoke npm] '))!;
      logSummary = JSON.parse(line.slice('[pack-smoke npm] '.length));
    } finally {
      stderr.mockRestore();
    }
    expect(logSummary.phases).toEqual([{
      'command:install': 100, idealTree: 90, 'reify:loadTrees': 80,
      'reify:unpack': 70, 'reify:build': 60,
    }]);
    await diagnostics.finish();
    const files = await fs.readdir(path.join(root, 'diagnostics', 'npm'));
    expect(files.every((name) => name.endsWith('.json'))).toBe(true);
    const summaryPath = path.join(root, 'diagnostics', 'npm', `${diagnostics.id}-npm.json`);
    const summary = await fs.readJson(summaryPath);
    expect(summary).toMatchObject({
      cache: path.join('[home]', '.npm'), cacheLocation: 'isolated-home',
      cacheHits: 1, cacheMisses: 1, cacheRevalidated: 1,
      timing: [{ timers: { npm: 123 }, unfinishedTimers: { install: [1, 2] } }],
    });
    const archived = await fs.readFile(summaryPath, 'utf8');
    for (const secret of [root, 'private-test-token', 'private.example', 'metadata']) {
      expect(archived).not.toContain(secret);
    }
    expect(sanitizeTestDiagnostic('C:\\Users\\private\\cache https://private.example token=private-test-token'))
      .toBe('[path] [url] token=[secret]');
  });

  it('preserves the caller cwd and serializes command failures without their invocation environment', async ({ task, signal }) => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR!, 'aw-command cwd-'));
    const secret = 'private-options-only-token';
    const environmentValue = 'private-invocation-environment';
    expect(process.env.AW_TEST_COMMAND_TOKEN).not.toBe(secret);
    process.env.AW_TEST_DIAGNOSTICS_DIR = path.join(root, 'diagnostics');
    const scope = new TestCommandDiagnostics('publisher', task.name, signal);
    const spawned = vi.spyOn(childProcess, 'execFile');
    const env = { ...process.env, AW_TEST_COMMAND_TOKEN: secret, AW_TEST_ENV_SENTINEL: environmentValue };
    let failure: unknown;
    try {
      await scope.command(process.execPath, ['-e', [
        "console.log('visible stdout ' + process.env.AW_TEST_COMMAND_TOKEN);",
        "console.error('visible stderr ' + process.env.AW_TEST_COMMAND_TOKEN);",
        'process.exit(7);',
      ].join('\n')], {
        cwd: root,
        env,
      });
    } catch (error) {
      failure = error;
    } finally {
      // Inspect only executable/cwd, so a failed assertion cannot print the captured environment.
      const directories = spawned.mock.calls.map(([, , options]) => options?.cwd);
      const executables = spawned.mock.calls.map(([executable]) => executable);
      spawned.mockRestore();
      await scope.finish();
      expect(directories).toEqual([root]);
      const expectedExecutable = process.platform !== 'win32'
        ? process.execPath
        : Object.keys(env).some((key) => key.toUpperCase() === NATIVE_TOOL_CONTEXT_ENV)
          ? (() => {
              const helper = readNativeTool('windows-job', 'aw.windows-job.v1', env);
              expect(helper.state).toBe('ready');
              return helper.state === 'ready' ? helper.executable : '';
            })()
          : await processOperations.prepareWindowsJobHelper();
      expect(executables).toEqual([expectedExecutable]);
    }
    expect(Object.getPrototypeOf(failure)).toBe(Error.prototype);
    expect(failure).toMatchObject({
      exitCode: 7, code: 7, stdout: 'visible stdout [secret]\n', stderr: 'visible stderr [secret]\n',
    });
    expect(String(failure)).toContain('visible stderr [secret]');
    const vitestRequire = createRequire(createRequire(import.meta.url).resolve('vitest/package.json'));
    const { serializeError } = await import(pathToFileURL(vitestRequire.resolve('@vitest/utils/error')).href) as {
      serializeError: (error: unknown) => Record<string, unknown>;
    };
    const serialized = serializeError(failure);
    for (const property of ['invocation', 'env', 'cause', 'errors']) {
      expect(serialized).not.toHaveProperty(property);
    }
    const archived = await fs.readFile(path.join(root, 'diagnostics', 'publisher', `${scope.id}.json`), 'utf8');
    for (const value of [secret, environmentValue]) {
      expect(JSON.stringify(serialized)).not.toContain(value);
      expect(archived).not.toContain(value);
    }
  });

  it('runs a Windows command via prepareWindowsJobHelper when no native tool context is present', async ({ task, signal }) => {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => key.toUpperCase() !== NATIVE_TOOL_CONTEXT_ENV));
    const scope = new TestCommandDiagnostics('publisher', task.name, signal);
    const hasRealWindowsCandidate = process.platform === 'win32' &&
      Object.keys(process.env).some((key) => key.toUpperCase() === NATIVE_TOOL_CONTEXT_ENV);
    const expectedHelper = hasRealWindowsCandidate
      ? await processOperations.prepareWindowsJobHelper()
      : 'C:\\fake\\aw-windows-job.exe';
    const platform = hasRealWindowsCandidate
      ? undefined
      : vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const prepareHelper = hasRealWindowsCandidate
      ? vi.spyOn(processOperations, 'prepareWindowsJobHelper')
      : vi.spyOn(processOperations, 'prepareWindowsJobHelper').mockResolvedValue(expectedHelper);
    const execFile = childProcess.execFile;
    const spawned = hasRealWindowsCandidate
      ? vi.spyOn(childProcess, 'execFile')
      : vi.spyOn(childProcess, 'execFile').mockImplementation(((
          executable: string,
          argv?: readonly string[] | null,
          spawnOptions?: childProcess.ExecFileOptions | null,
          callback?: unknown,
        ) => {
          // Keep process.platform === 'win32' across the full lifecycle so falling back to
          // observed-tree instead of windows-job fails here just as it does on real Windows.
          if (executable === expectedHelper && Array.isArray(argv) && argv[0] === '--config' && typeof argv[1] === 'string') {
            const config = JSON.parse(Buffer.from(argv[1], 'base64url').toString('utf8')) as {
              executable: string;
              args: string[];
            };
            return execFile(config.executable, config.args, spawnOptions ?? undefined, callback as never);
          }
          return execFile(executable, argv ?? undefined, spawnOptions ?? undefined, callback as never);
        }) as typeof childProcess.execFile);
    try {
      await expect(scope.command(process.execPath, ['-e', "console.log('ran')"], { env }))
        .resolves.toMatchObject({ stdout: 'ran\n' });
      expect(prepareHelper).toHaveBeenCalledOnce();
      expect(spawned.mock.calls.map(([executable]) => executable)).toEqual([expectedHelper]);
      const spawnedArgs = spawned.mock.calls[0]?.[1];
      expect(spawnedArgs).toEqual(['--config', expect.any(String)]);
      const config = JSON.parse(Buffer.from(spawnedArgs![1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
      expect(config).toEqual({
        schemaVersion: 1,
        executable: process.execPath,
        args: ['-e', "console.log('ran')"],
        parentPid: process.pid,
      });
      await expect(scope.finish()).resolves.toBeUndefined();
    } finally {
      spawned.mockRestore();
      prepareHelper.mockRestore();
      platform?.mockRestore();
    }
  });

  it('blocks Windows spawn without a native tool context when prepareWindowsJobHelper fails', async () => {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => key.toUpperCase() !== NATIVE_TOOL_CONTEXT_ENV));
    const scope = new TestCommandDiagnostics('publisher', 'missing Windows helper');
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const prepareHelper = vi.spyOn(processOperations, 'prepareWindowsJobHelper').mockRejectedValue(
      Object.assign(new Error('Windows Job helper dependency is unavailable.'), { code: 'nativePackageUnavailable' }),
    );
    const spawned = vi.spyOn(childProcess, 'execFile');
    try {
      await expect(scope.command(process.execPath, ['-e', 'process.exit(0)'], { env }))
        .rejects.toMatchObject({ code: 'nativePackageUnavailable' });
      expect(prepareHelper).toHaveBeenCalledOnce();
      expect(spawned).not.toHaveBeenCalled();
      await expect(scope.finish()).resolves.toBeUndefined();
    } finally {
      spawned.mockRestore();
      prepareHelper.mockRestore();
      platform.mockRestore();
    }
  });

  it.each([
    { description: 'invalid', context: '', error: 'nativeContextInvalid' },
    {
      description: 'unavailable',
      context: JSON.stringify({
        schemaVersion: 1,
        tools: { 'windows-job': { protocol: 'aw.windows-job.v1', state: 'unavailable', code: 'fixtureUnavailable' } },
      }),
      error: 'Windows test helper is unavailable (fixtureUnavailable).',
    },
  ])('blocks Windows spawn with an explicit $description native tool context', async ({ context, error }) => {
    const env = { aw_native_tool_context: context };
    const scope = new TestCommandDiagnostics('publisher', 'explicit Windows context');
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const prepareHelper = vi.spyOn(processOperations, 'prepareWindowsJobHelper');
    const spawned = vi.spyOn(childProcess, 'execFile');
    try {
      await expect(scope.command(process.execPath, ['-e', 'process.exit(0)'], { env })).rejects.toThrow(error);
      expect(prepareHelper).not.toHaveBeenCalled();
      expect(spawned).not.toHaveBeenCalled();
      await expect(scope.finish()).resolves.toBeUndefined();
    } finally {
      spawned.mockRestore();
      prepareHelper.mockRestore();
      platform.mockRestore();
    }
  });

  it('waits for real Vitest timeout cleanup before deleting fixtures and starting the next case', async ({ task, signal }) => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR!, 'aw-diagnostic-timeout-'));
    const fixture = path.join(root, 'timeout.test.mjs');
    const helperUrl = pathToFileURL(path.join(packageRoot, 'tests/helpers/test-command-diagnostics.ts')).href;
    const originalFailure = 'original intentional timeout';
    await fs.writeFile(fixture, [
      "import fs from 'node:fs/promises';",
      "import path from 'node:path';",
      "import { afterEach, expect, it } from 'vitest';",
      `import { TestCommandDiagnostics } from ${JSON.stringify(helperUrl)};`,
      'let scope; let currentRoot; let firstRoot;',
      'afterEach(async () => {',
      '  await scope.finish();',
      '  await fs.rm(currentRoot, { recursive: true, force: true });',
      '});',
      `it(${JSON.stringify(originalFailure)}, async ({ task, signal }) => {`,
      "  currentRoot = firstRoot = await fs.mkdtemp(path.join(process.env.TMPDIR, 'owned-'));",
      "  scope = new TestCommandDiagnostics('publisher', task.name, signal);",
      '  await scope.run(async () => {',
      '    const childSource = [',
      '      "const fs = require(\'node:fs\');",',
      '      "const { spawn } = require(\'node:child_process\');",',
      '      "const grandchild = spawn(process.execPath, [\'-e\', \'setTimeout(() => process.exit(124), 20000); setInterval(() => {}, 1000)\'], { cwd: process.cwd(), stdio: \'ignore\' });",',
      `      ${JSON.stringify(`fs.writeFileSync(${JSON.stringify(path.join(root, 'pids.json'))}, JSON.stringify({ root: process.pid, grandchild: grandchild.pid }));`)},`,
      `      ${JSON.stringify(`console.error(${JSON.stringify(originalFailure)});`)},`,
      '      "process.on(\'SIGTERM\', () => {});",',
      '      "setTimeout(() => process.exit(124), 20000);",',
      '      "setInterval(() => {}, 1000);",',
      '    ].join("\\n");',
      '    await scope.command(process.execPath, ["-e", childSource], { cwd: currentRoot });',
      '  });',
      '}, 1000);',
      'it("uses a fresh fixture after timeout", async ({ task, signal }) => {',
      "  scope = new TestCommandDiagnostics('publisher', task.name, signal);",
      "  currentRoot = await fs.mkdtemp(path.join(process.env.TMPDIR, 'owned-'));",
      '  expect(currentRoot).not.toBe(firstRoot);',
      '  await expect(fs.stat(firstRoot)).rejects.toMatchObject({ code: "ENOENT" });',
      '  await fs.writeFile(path.join(currentRoot, "fresh"), "next case");',
      `  await fs.writeFile(${JSON.stringify(path.join(root, 'next-case.json'))}, JSON.stringify({ firstRoot, currentRoot }));`,
      '});',
    ].join('\n'));
    const config = await writeFixtureConfig(root, 'timeout.test.mjs');
    const scope = new TestCommandDiagnostics('publisher', task.name, signal);
    const started = Date.now();
    let failure: unknown;
    try {
      await scope.command(process.execPath, [
        path.resolve(packageRoot, '../../scripts/test/run-vitest.mjs'),
        'run', '--config', config, '--maxWorkers=1', '--no-file-parallelism',
      ], {
        cwd: packageRoot,
        env: { ...process.env, AW_TEST_DIAGNOSTICS_DIR: path.join(root, 'diagnostics') },
      });
    } catch (error) {
      failure = error;
    } finally {
      await scope.finish();
    }
    expect(String(failure)).toContain('Test timed out in 1000ms');
    expect(String(failure)).toContain(originalFailure);
    expect(Date.now() - started).toBeLessThan(12_000);
    const pids = await fs.readJson(path.join(root, 'pids.json')) as { root: number; grandchild: number };
    await Promise.all(Object.values(pids).map((pid) => waitForProcessExit(pid)));
    const next = await fs.readJson(path.join(root, 'next-case.json')) as { firstRoot: string; currentRoot: string };
    expect(next.firstRoot).not.toBe(next.currentRoot);
    await expect(fs.pathExists(next.firstRoot)).resolves.toBe(false);
    await expect(fs.pathExists(next.currentRoot)).resolves.toBe(false);
    const reports = await fs.readdir(path.join(root, 'diagnostics', 'publisher'));
    const events = (await Promise.all(reports.map((name) => fs.readJson(path.join(root, 'diagnostics', 'publisher', name)))))
      .flatMap((report) => report.events);
    expect(events).toContainEqual(expect.objectContaining({ state: 'cancelled', error: expect.stringContaining('1000ms') }));
    expect(events).toContainEqual(expect.objectContaining({ metrics: expect.objectContaining({ leakedProcessCount: 0, cleanupFailureCount: 0 }) }));
  });

  it('retains only the failed pack isolation and blocks later cases from consuming it', async ({ task, signal }) => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR!, 'aw-pack-retention-'));
    const report = path.join(root, 'report.json');
    await fs.writeFile(path.join(root, 'retention.test.mjs'), [
      "import fs from 'node:fs/promises';",
      "import { afterAll, vi } from 'vitest';",
      'const state = vi.hoisted(() => ({',
      '  scopes: [], runCalls: 0, home: process.env.HOME, tmp: process.env.TMPDIR, cwd: process.cwd(),',
      '}));',
      // Inject only the reported cleanup failure. The actual pack hooks and source isolation still run.
      `vi.mock(${JSON.stringify(path.join(packageRoot, 'tests/helpers/test-command-diagnostics.ts'))}, async () => {`,
      '  const { mkdirSync } = await import("node:fs");',
      '  return {',
      '  TestCommandDiagnostics: class {',
      '    constructor() {',
      '      this.index = state.scopes.length;',
      '      mkdirSync(process.env.HOME, { recursive: true });',
      '      state.scopes.push({ home: process.env.HOME, tmp: process.env.TMPDIR });',
      '    }',
      '    async run() { state.runCalls++; throw new Error("original fixture failure"); }',
      '    async finish() { if (this.index === 0) throw new Error("injected cleanup unconfirmed"); }',
      '  },',
      '  };',
      '});',
      `import ${JSON.stringify(pathToFileURL(path.join(packageRoot, 'tests/smoke/pack-smoke.test.ts')).href)};`,
      'afterAll(async () => {',
      '  const exists = async (value) => fs.stat(value).then(() => true, () => false);',
      `  await fs.writeFile(${JSON.stringify(report)}, JSON.stringify({`,
      '    runCalls: state.runCalls, scopes: state.scopes,',
      '    homeRestored: process.env.HOME === state.home, tmpRestored: process.env.TMPDIR === state.tmp,',
      '    cwdRestored: process.cwd() === state.cwd,',
      '    retained: await exists(state.scopes[0].home) && await exists(state.scopes[0].tmp),',
      '    laterRemoved: (await Promise.all(state.scopes.slice(1).map(async ({ home, tmp }) => !await exists(home) && !await exists(tmp)))).every(Boolean),',
      '  }));',
      '});',
    ].join('\n'));
    const config = await writeFixtureConfig(root, 'retention.test.mjs', { sourceIsolation: true });
    const scope = new TestCommandDiagnostics('publisher', task.name, signal);
    let failure: unknown;
    try {
      await scope.command(process.execPath, [
        path.resolve(packageRoot, '../../scripts/test/run-vitest.mjs'),
        'run', '--config', config, '--maxWorkers=1', '--no-file-parallelism',
      ], { cwd: packageRoot });
    } catch (error) {
      failure = error;
    } finally {
      await scope.finish();
    }
    expect(String(failure)).toContain('original fixture failure');
    expect(String(failure)).toContain('injected cleanup unconfirmed');
    expect(String(failure)).toContain('Retained this case');
    expect(await fs.readJson(report)).toMatchObject({
      runCalls: 1,
      scopes: Array.from({ length: 5 }, () => expect.objectContaining({ home: expect.any(String), tmp: expect.any(String) })),
      homeRestored: true, tmpRestored: true, cwdRestored: true, retained: true, laterRemoved: true,
    });
  });

  it('cancels a detached nested native runner that replaces its own process marker', async ({ task }) => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR!, 'aw-nested-native-'));
    const pidFile = path.join(root, 'pids.json');
    const nativeUrl = pathToFileURL(path.join(packageRoot, 'src/utils/native-cli.ts')).href;
    const nestedSource = [
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      "const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(124), 20000); setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ native: process.pid, grandchild: grandchild.pid }));`,
      "process.on('SIGTERM', () => {});",
      'setTimeout(() => process.exit(124), 20000);',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    await fs.writeFile(path.join(root, 'nested.test.mjs'), [
      "import { it } from 'vitest';",
      `import { execFileNativeCliRunner } from ${JSON.stringify(nativeUrl)};`,
      'it("waits in a native runner without passing the test signal", async () => {',
      '  const watchdog = setTimeout(() => process.exit(124), 20000);',
      '  try {',
      `    await execFileNativeCliRunner({ command: process.execPath, args: ['-e', ${JSON.stringify(nestedSource)}], cwd: ${JSON.stringify(root)}, env: process.env });`,
      '  } finally { clearTimeout(watchdog); }',
      '}, 10000);',
    ].join('\n'));
    const config = await writeFixtureConfig(root, 'nested.test.mjs');
    const controller = new AbortController();
    const scope = new TestCommandDiagnostics('publisher', task.name, controller.signal);
    const running = scope.run(() => scope.command(process.execPath, [
      path.resolve(packageRoot, '../../scripts/test/run-vitest.mjs'),
      'run', '--config', config, '--maxWorkers=1', '--no-file-parallelism',
    ], { cwd: packageRoot }));
    let completed = false;
    const outcome = running.then(
      () => { completed = true; return undefined; },
      (error: unknown) => { completed = true; return error; },
    );
    let pids: Record<string, number> | undefined;
    try {
      // This includes a cold nested Vitest startup on Windows arm64. The
      // cancellation budget below starts only after the child reports ready.
      const deadline = Date.now() + 15_000;
      while (!pids && !completed && Date.now() < deadline) {
        try {
          pids = await fs.readJson(pidFile) as Record<string, number>;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      if (!pids && completed) throw new Error(`Nested runner exited before readiness: ${String(await outcome)}`);
      expect(pids).toBeDefined();
      const started = Date.now();
      controller.abort(new Error('intentional outer cancellation'));
      expect(String(await outcome)).toContain('intentional outer cancellation');
      await scope.finish();
      await Promise.all(Object.values(pids!).map((pid) => waitForProcessExit(pid)));
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      controller.abort(new Error('fixture cleanup'));
      await Promise.allSettled([running, scope.finish()]);
      // Safety only: each fixture also has a 20 second self-exit deadline.
      for (const pid of Object.values(pids ?? {})) {
        try { process.kill(pid, 'SIGKILL'); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }
  }, 30_000);
});
