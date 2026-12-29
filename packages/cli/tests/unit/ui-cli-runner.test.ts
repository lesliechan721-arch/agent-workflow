import { spawn, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { commandResult } from '../../src/output/public-result.js';
import { createAwCliRunner } from '../../src/ui/cli-runner.js';

const validReceipt = JSON.stringify(commandResult('plugin.list', { ok: true }));

function createFakeChild(withStdin: boolean) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = withStdin
    ? Object.assign(new EventEmitter(), {
        end: vi.fn<(data: Buffer, callback: (error?: Error) => void) => void>(),
      })
    : null;
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    stdin,
    stdout,
    stderr,
    kill: vi.fn(() => true),
  });
  return { child, stdin, stdout, stderr };
}

describe('createAwCliRunner', () => {
  it('uses ignored stdin when stdinText is omitted', async () => {
    const { child, stdout } = createFakeChild(false);
    const spawnSpy = vi.fn(() => child);
    const runner = createAwCliRunner({}, new AbortController().signal, {
      platform: 'linux',
      spawn: spawnSpy as unknown as typeof spawn,
    });

    const running = runner.runJson({ argv: ['plugin', 'list'], cwd: '/', mutating: false });
    await Promise.resolve();
    stdout.end(validReceipt);
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ exitCode: 0, result: { command: 'plugin.list', status: 'success' } });
    expect(spawnSpy).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(['plugin', 'list', '--json']),
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] }),
    );
  });

  it('bypasses the Windows job helper while keeping ignored stdin and cliStartFailed reporting', async () => {
    const { child, stdout } = createFakeChild(false);
    const spawnSpy = vi.fn(() => child);
    const runner = createAwCliRunner({}, new AbortController().signal, {
      platform: 'win32',
      spawn: spawnSpy as unknown as typeof spawn,
    });

    const running = runner.runJson({
      argv: ['self', 'update', 'apply', '--yes'],
      cwd: '/',
      mutating: true,
      bypassWindowsJobHelper: true,
    });
    await Promise.resolve();
    stdout.end(validReceipt);
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ exitCode: 0, result: { command: 'plugin.list', status: 'success' } });
    expect(spawnSpy).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(['self', 'update', 'apply', '--yes', '--json']),
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] }),
    );

    const syncFailRunner = createAwCliRunner({}, new AbortController().signal, {
      platform: 'win32',
      spawn: vi.fn(() => { throw new Error('ENOENT'); }) as unknown as typeof spawn,
    });
    await expect(syncFailRunner.runJson({
      argv: ['self', 'update', 'apply', '--yes'],
      cwd: '/',
      mutating: true,
      bypassWindowsJobHelper: true,
    })).rejects.toMatchObject({ code: 'cliStartFailed', status: 502 });

    const noPid = createFakeChild(false);
    (noPid.child as { pid: number | undefined }).pid = undefined;
    const asyncFailRunner = createAwCliRunner({}, new AbortController().signal, {
      platform: 'win32',
      spawn: vi.fn(() => noPid.child) as unknown as typeof spawn,
    });
    const asyncRunning = asyncFailRunner.runJson({
      argv: ['self', 'update', 'apply', '--yes'],
      cwd: '/',
      mutating: true,
      bypassWindowsJobHelper: true,
    });
    await Promise.resolve();
    noPid.child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    noPid.child.emit('close', null);
    await expect(asyncRunning).rejects.toMatchObject({ code: 'cliStartFailed', status: 502 });
  });

  it.each([
    'EPIPE', 'ECONNRESET', 'ECANCELED', 'EOF', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE',
  ] as const)('accepts stdin pipe teardown (%s) when the CLI returns a valid receipt', async (code) => {
    const { child, stdin, stdout } = createFakeChild(true);
    const spawnSpy = vi.fn(() => child);
    const runner = createAwCliRunner({}, new AbortController().signal, {
      platform: 'linux',
      spawn: spawnSpy as unknown as typeof spawn,
    });
    const input = { argv: ['plugin', 'config', 'patch', '--value-stdin'], cwd: '/', mutating: true, stdinText: '{"mode":"fast"}' };

    const running = runner.runJson(input);
    await Promise.resolve();
    expect(input.stdinText).toBeUndefined();
    const [writtenBytes, endCallback] = stdin!.end.mock.calls[0]!;
    const teardownError = Object.assign(new Error('peer closed pipe'), { code });
    stdin!.emit('error', teardownError);
    endCallback(teardownError);
    expect(writtenBytes.every((byte) => byte === 0)).toBe(true);
    stdout.end(validReceipt);
    child.emit('close', 2);

    await expect(running).resolves.toMatchObject({ exitCode: 2, result: { command: 'plugin.list', status: 'success' } });
    expect(spawnSpy).toHaveBeenCalledWith(
      process.execPath,
      expect.any(Array),
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
    );
  });

  it.each(['event', 'end-callback'] as const)('rejects non-teardown stdin errors (%s) as cliFailed', async (channel) => {
    const { child, stdin, stdout } = createFakeChild(true);
    const runner = createAwCliRunner({}, new AbortController().signal, {
      platform: 'linux',
      spawn: vi.fn(() => child) as unknown as typeof spawn,
    });

    const running = runner.runJson({
      argv: ['plugin', 'config', 'patch', '--value-stdin'], cwd: '/', mutating: true, stdinText: 'secret-token',
    });
    await Promise.resolve();
    const [writtenBytes, endCallback] = stdin!.end.mock.calls[0]!;
    const ioError = Object.assign(new Error('disk pipe failure'), { code: 'EIO' });
    if (channel === 'event') {
      stdin!.emit('error', ioError);
      endCallback();
    } else {
      endCallback(ioError);
    }
    expect(writtenBytes.every((byte) => byte === 0)).toBe(true);
    stdout.end(validReceipt);
    child.emit('close', 0);

    await expect(running).rejects.toMatchObject({ code: 'cliFailed', status: 502 });
  });

  it.skipIf(process.platform === 'win32')(
    'preserves a valid CLI receipt when a real child exits while a same-group descendant inherits stdin',
    async () => {
      let groupPid: number | undefined;
      const runner = createAwCliRunner({ PATH: process.env.PATH }, new AbortController().signal, {
        spawn: ((_command: string, _args: readonly string[], options: SpawnOptions) => {
          const child = spawn(
            process.execPath,
            ['-e', [
              'const { spawn } = require("node:child_process");',
              'spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: ["inherit", "ignore", "ignore"] }).unref();',
              `process.stdout.write(${JSON.stringify(validReceipt)});`,
            ].join('')],
            options,
          );
          groupPid = child.pid;
          return child;
        }) as typeof spawn,
      });

      try {
        const result = await runner.runJson({
          argv: ['plugin', 'config', 'patch', '--value-stdin'],
          cwd: process.cwd(),
          mutating: true,
          stdinText: 'x'.repeat(1024 * 1024),
        });

        expect(result).toMatchObject({ exitCode: 0, result: { command: 'plugin.list', status: 'success' } });
      } finally {
        if (groupPid !== undefined) {
          try { process.kill(-groupPid, 'SIGKILL'); } catch { /* already exited */ }
        }
      }
    },
  );
});
