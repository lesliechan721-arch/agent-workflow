import { EventEmitter } from 'node:events';
import type { ChildProcess, spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';

import { runPassthrough } from '../../src/utils/passthrough.js';

function createFakeChild(): { child: ChildProcess; signals: NodeJS.Signals[] } {
  const emitter = new EventEmitter();
  const signals: NodeJS.Signals[] = [];
  const child = Object.assign(emitter, {
    kill(signal?: NodeJS.Signals | number): boolean {
      if (typeof signal === 'string') signals.push(signal);
      return true;
    },
  }) as unknown as ChildProcess;
  return { child, signals };
}

describe('runPassthrough signal registration order', () => {
  const expectedSignals: NodeJS.Signals[] = process.platform === 'win32'
    ? ['SIGINT', 'SIGTERM']
    : ['SIGINT', 'SIGTERM', 'SIGHUP'];

  it('registers signal forwarding handlers before spawning the child and forwards signals arriving during spawn', async () => {
    const beforeCounts = new Map(expectedSignals.map((signal) => [signal, process.listenerCount(signal)]));
    const duringSpawnCounts = new Map<NodeJS.Signals, number>();
    const { child, signals } = createFakeChild();

    const fakeSpawn = (() => {
      for (const signal of expectedSignals) {
        duringSpawnCounts.set(signal, process.listenerCount(signal));
      }
      process.emit('SIGTERM');
      queueMicrotask(() => {
        process.emit('SIGINT');
        child.emit('exit', 0, null);
      });
      return child;
    }) as unknown as typeof spawn;

    const code = await runPassthrough(
      { executable: process.execPath, args: ['-e', '0'], cwd: process.cwd(), env: process.env },
      fakeSpawn,
    );

    expect(code).toBe(process.platform === 'win32' ? 130 : 0);
    for (const signal of expectedSignals) {
      expect(duringSpawnCounts.get(signal), `${signal} must be registered before spawn`).toBe(beforeCounts.get(signal)! + 1);
      expect(process.listenerCount(signal), `${signal} listener must be removed after exit`).toBe(beforeCounts.get(signal));
    }
    expect(signals).toEqual(['SIGTERM', 'SIGINT']);
  });

  it('cleans up registered signal handlers if spawn throws synchronously', async () => {
    const beforeCounts = new Map(expectedSignals.map((signal) => [signal, process.listenerCount(signal)]));

    const throwingSpawn = (() => {
      throw new Error('spawn failed synchronously');
    }) as unknown as typeof spawn;

    await expect(
      runPassthrough(
        { executable: process.execPath, args: ['-e', '0'], cwd: process.cwd(), env: process.env },
        throwingSpawn,
      ),
    ).rejects.toThrow('spawn failed synchronously');

    for (const signal of expectedSignals) {
      expect(process.listenerCount(signal), `${signal} listener must be removed on sync throw`).toBe(beforeCounts.get(signal));
    }
  });
});
