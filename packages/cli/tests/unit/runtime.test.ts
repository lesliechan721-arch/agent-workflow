import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import fs from 'fs-extra';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { expectPathFenceViolation } from '../helpers/test-isolation.js';
import {
  getCurrentSourceTestIsolation,
  getSourceTestRepositoryCwd,
  registerCurrentTestReadonlyFixtureRoot,
  registerCurrentTestWritableStateRoot,
} from '../setup/test-isolation.js';

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('command runtime', () => {
  it('keeps a successful native result when diagnostic sinks fail', async () => {
    const { createCommandExecutionContext } = await import('../../src/commands/runtime.js');
    const sentinel = 'unlabeled-native-success-secret';
    const reportEvent = vi.fn((event: { type: string }) => {
      if (event.type === 'native:success') throw new Error('reporter sink failed');
    });
    const debugLog = vi.fn((event: { type: string }) => {
      if (event.type === 'native:success') throw new Error('debug sink failed');
    });
    const context = createCommandExecutionContext({
      nativeCliRunner: vi.fn(async () => ({ exitCode: 0, stdout: sentinel, stderr: sentinel })),
      reporter: { event: reportEvent, notice: vi.fn() },
      debugLogger: { log: debugLog },
      diagnostics: { commandName: 'install' },
    });

    await expect(context.nativeCliRunner({
      command: 'codex',
      args: ['--version', sentinel],
      cwd: path.join('/private', sentinel),
    })).resolves.toEqual({
      exitCode: 0,
      stdout: sentinel,
      stderr: sentinel,
    });
    expect(reportEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'native:success' }));
    expect(debugLog).toHaveBeenCalledWith(expect.objectContaining({ type: 'native:success' }));
    expect(debugLog).toHaveBeenCalledWith(expect.objectContaining({
      type: 'native:success',
      data: expect.objectContaining({ durationMs: expect.any(Number) }),
    }));
    expect(JSON.stringify([reportEvent.mock.calls, debugLog.mock.calls])).not.toContain(sentinel);
  });

  it('keeps native failure diagnostics on a safe whitelist', async () => {
    const [{ createCommandExecutionContext }, { NativeCliError }] = await Promise.all([
      import('../../src/commands/runtime.js'),
      import('../../src/utils/native-cli.js'),
    ]);
    const sentinel = 'unlabeled-native-failure-secret';
    const invocation = {
      command: path.join('/private', 'bin', 'claude'),
      args: ['plugin', 'install', sentinel],
      cwd: path.join('/private', sentinel),
    };
    const failure = new NativeCliError({
      invocation,
      exitCode: 17,
      stdout: sentinel,
      stderr: sentinel,
      reason: 'timeout',
      cause: new Error(sentinel),
    });
    const reportEvent = vi.fn();
    const debugLog = vi.fn();
    const context = createCommandExecutionContext({
      nativeCliRunner: vi.fn(async () => { throw failure; }),
      reporter: { event: reportEvent, notice: vi.fn() },
      debugLogger: { log: debugLog },
      diagnostics: { commandName: 'install' },
    });

    await expect(context.nativeCliRunner(invocation)).rejects.toBe(failure);
    expect(debugLog).toHaveBeenCalledWith(expect.objectContaining({
      type: 'native:error',
      data: expect.objectContaining({
        agent: 'claude',
        operation: 'plugin',
        exitCode: 17,
        reason: 'timeout',
        durationMs: expect.any(Number),
      }),
    }));
    expect(JSON.stringify([reportEvent.mock.calls, debugLog.mock.calls])).not.toContain(sentinel);
  });

  it('keeps Windows native admission after diagnostic runner wrapping', async () => {
    const { createCommandExecutionContext } = await import('../../src/commands/runtime.js');
    const { execFileNativeCliRunner, prepareNativeCliExecution } = await import('../../src/utils/native-cli.js');
    const processTree = await import('../../src/utils/process-tree.js');
    const failure = Object.assign(new Error('Reinstall the current CLI/Eval package and include optional dependencies.'), { code: 'nativePackageUnavailable' });
    const admission = vi.spyOn(processTree, 'prepareWindowsJobHelper').mockRejectedValue(failure);
    const context = createCommandExecutionContext({ nativeCliRunner: execFileNativeCliRunner });
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      await expect(prepareNativeCliExecution({ runner: context.nativeCliRunner })).rejects.toBe(failure);
      expect(admission).toHaveBeenCalledOnce();
    } finally {
      platform.mockRestore();
    }
  });

  it('provides an unavailable prompt by default even in an interactive TTY context', async () => {
    const { createCliExecutionContext } = await import('../../src/commands/runtime.js');
    const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
    const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
    stdin.isTTY = true;
    stdout.isTTY = true;

    const context = createCliExecutionContext({
      stdin,
      stdout,
      interactive: true,
      promptOutputSink: {
        isTTY: true,
        write: vi.fn(),
      },
      env: process.env,
    });

    await expect(context.prompt.confirm!({ message: 'Continue?' })).rejects.toThrow('Interactive prompt is not available');
    await expect(context.prompt.input!({ message: 'Value' })).rejects.toThrow('Interactive prompt is not available');
    await expect(context.prompt.password!({ message: 'Secret' })).rejects.toThrow('Interactive prompt is not available');
  });

  it('treats prompt interactivity as stdin, stdout, and prompt output TTY', async () => {
    const { createCliExecutionContext } = await import('../../src/commands/runtime.js');
    const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
    const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
    stdin.isTTY = true;
    stdout.isTTY = true;
    const output: string[] = [];

    const context = createCliExecutionContext({
      stdin,
      stdout,
      promptOutputSink: {
        isTTY: true,
        write: (text) => output.push(text),
      },
      env: process.env,
      diagnostics: {
        commandName: 'status',
      },
    });

    expect(context.interactive).toBe(true);
    expect(context.isTty).toBe(true);
    expect(context.diagnostics.metadata).toMatchObject({
      stdinIsTty: true,
      stdoutIsTty: true,
      promptOutputIsTty: true,
      interactiveEnabled: true,
    });
  });

  it('disables default interactivity when stdout is not a TTY', async () => {
    const { createCliExecutionContext } = await import('../../src/commands/runtime.js');
    const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
    const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
    stdin.isTTY = true;
    stdout.isTTY = false;

    const context = createCliExecutionContext({
      stdin,
      stdout,
      promptOutputSink: {
        isTTY: true,
        write: vi.fn(),
      },
      env: process.env,
      diagnostics: {
        commandName: 'console',
      },
    });

    expect(context.isTty).toBe(false);
    expect(context.interactive).toBe(false);
    expect(context.diagnostics.metadata).toMatchObject({
      stdinIsTty: true,
      stdoutIsTty: false,
      promptOutputIsTty: true,
      interactiveEnabled: false,
    });
  });

  it('keeps status debug logs in the system temp dir by default', async () => {
    const { createCommandDiagnostics } = await import('../../src/commands/runtime.js');
    const isolation = getCurrentSourceTestIsolation();

    const statusDiagnostics = createCommandDiagnostics({
      commandName: 'status',
      debug: true,
    }, process.env);
    const installDiagnostics = createCommandDiagnostics({
      commandName: 'install',
      debug: true,
    }, process.env);

    expect(statusDiagnostics).toMatchObject({
      debug: true,
      verbose: true,
    });
    expect(statusDiagnostics.logFile).toContain(path.join(isolation.layout.tmpDir, 'agent-workflows'));
    expect(installDiagnostics.logFile).toContain(path.join(isolation.layout.awHomeDir, 'logs'));
  });

  it('blocks explicit debug log files outside writable test roots', async () => {
    const { createCommandDiagnostics } = await import('../../src/commands/runtime.js');
    const repositoryCwd = getSourceTestRepositoryCwd();
    registerCurrentTestReadonlyFixtureRoot(repositoryCwd, 'repository cwd');

    expectPathFenceViolation(
      () => createCommandDiagnostics({
        commandName: 'install',
        debug: true,
        logFile: path.join(repositoryCwd, 'runtime-debug.log'),
      }, process.env),
      {
        access: 'write',
        path: path.join(repositoryCwd, 'runtime-debug.log'),
        source: '--log-file',
        reason: 'writeToReadOnlyRoot',
        conflictingRootPath: repositoryCwd,
        recommendedFixIncludes: 'registerWritableStateRoot()',
      },
    );
  });

  it('blocks status debug logs in unregistered temp roots and allows them after registration', async () => {
    const { createCommandDiagnostics } = await import('../../src/commands/runtime.js');
    const isolation = getCurrentSourceTestIsolation();
    const externalTmpRoot = path.join(isolation.layout.rootDir, 'runtime-external-tmp');
    await fs.ensureDir(externalTmpRoot);

    const tmpdirSpy = vi.spyOn(os, 'tmpdir').mockReturnValue(externalTmpRoot);
    try {
      let error: unknown;
      try {
        createCommandDiagnostics({
          commandName: 'status',
          debug: true,
        }, process.env);
      } catch (caught) {
        error = caught;
      }

      const violation = expectPathFenceViolation(
        () => {
          throw error;
        },
        {
          access: 'write',
          path: error instanceof Error
            ? /Unsafe test write path: ([^\n]+)/.exec(error.message)?.[1] ?? path.join(externalTmpRoot, 'agent-workflows', 'unknown.log')
            : path.join(externalTmpRoot, 'agent-workflows', 'unknown.log'),
          source: 'AW_DEBUG default status log file',
          reason: 'outsideRegisteredRoots',
          recommendedFixIncludes: 'registerWritableStateRoot()',
        },
      );
      expect(violation.details.normalizedUnsafePath).toContain(
        path.join(externalTmpRoot, 'agent-workflows'),
      );

      registerCurrentTestWritableStateRoot(
        externalTmpRoot,
        'runtime status debug temp root',
      );

      expect(createCommandDiagnostics({
        commandName: 'status',
        debug: true,
      }, process.env).logFile).toContain(externalTmpRoot);
    } finally {
      tmpdirSpy.mockRestore();
    }
  });
});
