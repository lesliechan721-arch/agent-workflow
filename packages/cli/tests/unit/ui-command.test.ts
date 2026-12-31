import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { expect, it, vi } from 'vitest';

import { runUi } from '../../src/commands/ui.js';
import { createCapturedCliIo, createTtyRuntimeStreams, runCliEntry } from '../helpers/cli-entry.js';
import { createSafeCliExecutionContext } from '../helpers/cli-runtime.js';

it('requires explicit headless startup and rejects invalid arguments before listening', async () => {
  const blocked = await runCliEntry(['ui']);
  expect(blocked.exitCode).toBe(3);
  expect(blocked.stderr).toContain('--no-open');
  expect((await runCliEntry(['ui'], { ...createTtyRuntimeStreams(), env: { CI: 'true' } })).exitCode).toBe(3);
  for (const args of [['--json'], ['--port', '0'], ['--port', '65536'], ['--port', '1abc'], ['--cwd', 'missing']]) {
    const result = await runCliEntry(['ui', ...args]);
    expect(result.exitCode).toBe(2);
    if (args[0] === '--port') expect(result.stderr).toContain('omit --port');
  }
});

it.skipIf(process.platform === 'win32')('opens a private session without printing the token on success', async () => {
  const launcher = process.platform === 'darwin' ? 'open' : 'xdg-open';
  await writeFile(launcher, `#!/usr/bin/env node
    const url = new URL(process.argv[2]);
    const auth = 'Bearer ' + url.hash.slice(7);
    fetch(url.origin + '/api/session/shutdown', { method: 'POST', headers: { Authorization: auth } })
      .then(async r => { if (!r.ok || !(await r.json()).accepted) process.exitCode = 1; });
  `, { mode: 0o755 });
  const output = await runCliEntry(['ui'], {
    ...createTtyRuntimeStreams(), env: { PATH: [process.cwd(), path.dirname(process.execPath)].join(path.delimiter) },
  });
  expect(output.exitCode).toBe(0);
  expect(output.stdout).toBe('AW web console started. Press o to open in browser, Ctrl-C to stop.\n');
  expect(output.stdout + output.stderr).not.toMatch(/#token=|[\w-]{43}/u);
});

function sessionApi(url: URL) {
  return (route: string, method = 'GET') => new Promise<IncomingMessage>((resolve, reject) => {
    request(new URL('/api/' + route, url), {
      method, headers: { Authorization: 'Bearer ' + url.hash.slice(7) },
    }, res => resolve(res.resume())).on('error', reject).end();
  });
}

async function interactiveSession(open = true, env: NodeJS.ProcessEnv = {}) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
  const capture = createCapturedCliIo();
  const context = createSafeCliExecutionContext({
    ...createTtyRuntimeStreams(), stdin, io: capture.io, env: { CI: 'false', PATH: process.cwd(), ...env },
  });
  const openBrowser = vi.fn(async (_url: string, _env: NodeJS.ProcessEnv) => true);
  const done = runUi(open ? {} : { open: false }, context, '1.0.0', { openBrowser, disconnectGraceMs: 100 });
  await vi.waitFor(() => expect(capture.readStdout()).not.toBe(''));
  const url = new URL(openBrowser.mock.calls[0]?.[0] ?? capture.readStdout().split('\n')[0]);
  const api = sessionApi(url);
  return { ...capture, stdin, openBrowser, done, api, url, async cleanup() {
    await api('session/shutdown', 'POST').catch(() => {});
    await done;
  } };
}

it.each(['activate', 'disconnect', 'ci', 'no-open'])('waits for handoff before taking the terminal (%s)', async mode => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const capture = createCapturedCliIo();
  const context = createSafeCliExecutionContext({
    ...createTtyRuntimeStreams(), stdin, io: capture.io, env: { CI: String(mode === 'ci'), AW_UI_HANDOFF: '1' },
  });
  const openBrowser = vi.fn(async (_url: string) => true);
  const handoff = Object.assign(new EventEmitter(), { connected: true, send: vi.fn(), disconnect: vi.fn(() => {
    handoff.connected = false;
    handoff.emit('disconnect');
  }) });
  const done = runUi({ open: mode !== 'no-open' }, context, '2.0.0', { handoff, openBrowser });
  try {
    await vi.waitFor(() => expect(handoff.send).toHaveBeenCalledTimes(1));
    const ready = handoff.send.mock.calls[0][0];
    const url = new URL(ready.url);
    expect(ready).toEqual({ protocol: 'aw.ui.handoff.v1', event: 'ready', url: url.href, port: Number(url.port), version: '2.0.0' });
    expect(url.hash).toMatch(/^#token=[\w-]{43}$/u);
    handoff.emit('message', { protocol: 'unknown', event: 'activate' });
    expect(handoff.connected).toBe(true);
    expect(capture.readStdout()).toBe('');
    expect(openBrowser).not.toHaveBeenCalled();
    expect(stdin.setRawMode).not.toHaveBeenCalled();
    if (mode === 'disconnect') handoff.disconnect();
    else {
      handoff.emit('message', { protocol: ready.protocol, event: 'activate' });
      expect(handoff.disconnect).toHaveBeenCalledTimes(1);
      if (mode === 'activate') {
        expect(capture.readStdout()).toBe('AW web console restarted (v2.0.0). Press o to open in browser, Ctrl-C to stop.\n');
        expect(stdin.setRawMode).toHaveBeenCalledWith(true);
        stdin.write('o');
        expect(openBrowser).toHaveBeenCalledWith(ready.url, context.env);
        stdin.write('\x03');
      } else {
        expect(capture.readStdout()).toBe('');
        expect(stdin.setRawMode).not.toHaveBeenCalled();
        await sessionApi(url)('session/shutdown', 'POST');
      }
    }
    expect(await done).toBe(0);
    expect(capture.readStdout() + capture.readStderr()).not.toContain('#token=');
    expect(stdin.listenerCount('data')).toBe(0);
    expect(handoff.listenerCount('message')).toBe(0);
  } finally {
    const address = handoff.send.mock.calls[0]?.[0].url ?? openBrowser.mock.calls[0]?.[0] ?? capture.readStdout().split('\n')[0];
    if (address.startsWith('http')) {
      await sessionApi(new URL(address))('session/shutdown', 'POST').catch(() => {});
    }
    await done;
  }
});

it('releases raw mode before attempting a restart and restores it on entry failure', async () => {
  const preload = path.resolve('external-update.mjs');
  await writeFile(preload, `
    const data = { schemaVersion: 1, currentVersion: '2.0.0', effectiveChannel: 'latest', requestedChannel: 'auto',
      latestVersion: null, availableTags: {}, updateAvailable: false, preferences: { autoUpdate: false },
      checkedAt: null, fromCache: false, installMethod: { kind: 'npm-global', upgradable: true,
        packageRoot: process.cwd(), globalRoot: process.cwd(), displayCommand: 'npm install -g @lesliechan721/aw' } };
    console.log(JSON.stringify({ schemaVersion: 2, command: 'self.update.check', status: 'success', data, diagnostics: [], nextActions: [] }));
    process.exit(0);
  `);
  const session = await interactiveSession(true, { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href });
  try {
    expect((await session.api('cli-update')).statusCode).toBe(200);
    expect((await session.api('cli-update/restart', 'POST')).statusCode).toBe(502);
    expect(session.stdin.setRawMode.mock.calls).toEqual([[true], [false], [true]]);
    session.stdin.write('o');
    expect(session.openBrowser).toHaveBeenCalledTimes(2);
    expect(session.readStdout() + session.readStderr()).not.toContain('#token=');
  } finally { await session.cleanup(); }
  expect(session.stdin.setRawMode.mock.calls).toEqual([[true], [false], [true], [false]]);
});

it('debounces o/O, prints the private URL only on failure and restores stdin after Ctrl-C', async () => {
  const session = await interactiveSession();
  const { stdin, openBrowser, url, done, readStdout, readStderr } = session;
  try {
    expect(stdin.setRawMode).toHaveBeenCalledWith(true);
    vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    stdin.write('oO');
    await Promise.resolve();
    expect(openBrowser).toHaveBeenCalledTimes(2);
    expect(openBrowser.mock.calls[1]).toEqual(openBrowser.mock.calls[0]);
    expect(readStdout() + readStderr()).not.toContain('#token=');
    vi.advanceTimersByTime(501);
    openBrowser.mockResolvedValueOnce(false);
    stdin.write('O');
    await Promise.resolve();
    expect(openBrowser).toHaveBeenCalledTimes(3);
    expect(readStdout()).toContain(url.href);
    stdin.write('\x03');
    expect(await done).toBe(0);
    expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.isPaused()).toBe(true);
  } finally {
    vi.useRealTimers();
    await session.cleanup();
  }
});

it('ignores SS3 and CSI sequences across chunks without swallowing plain keys or Ctrl-C', async () => {
  const session = await interactiveSession();
  try {
    session.stdin.write('\x1bOP\x1bOQ\x1bOR\x1bOS\x1b');
    session.stdin.write('OA\x1bOB\x1bOC\x1bOD\x1b[1;2O\x1b[2o');
    expect(session.openBrowser).toHaveBeenCalledTimes(1);
    session.stdin.write('\x1bOAo');
    expect(session.openBrowser).toHaveBeenCalledTimes(2);
    session.stdin.write('\x1b[\x03');
    expect(await session.done).toBe(0);
  } finally { await session.cleanup(); }
});

it('forces exit 130 on a second raw Ctrl-C', async () => {
  const session = await interactiveSession();
  try {
    expect(session.stdin.setRawMode).toHaveBeenCalledWith(true);
    session.stdin.write('\x03\x03');
    expect(await session.done).toBe(130);
    expect(session.stdin.isPaused()).toBe(true);
  } finally { await session.cleanup(); }
});

it.each([true, false])('resets an active grace period on o only in automatic browser mode (open=%s)', async open => {
  const session = await interactiveSession(open);
  const { stdin, openBrowser, api, readStdout, done } = session;
  try {
    const tab = await api('session/events');
    expect(tab.statusCode).toBe(200);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    tab.destroy();
    // Complete a round trip so the server observes the disconnect before advancing its clock.
    expect((await api('bootstrap')).statusCode).toBe(200);
    vi.advanceTimersByTime(75);
    stdin.write('o');
    vi.advanceTimersByTime(75);
    expect((await api('bootstrap')).statusCode).toBe(200);
    vi.advanceTimersByTime(25);
    if (open) {
      expect(openBrowser).toHaveBeenCalledTimes(2);
      expect(readStdout()).toContain('AW web console stopped (no active browser tabs).\n');
      expect(await done).toBe(0);
      expect(stdin.isPaused()).toBe(true);
    } else {
      expect(openBrowser).not.toHaveBeenCalled();
      expect(stdin.setRawMode).not.toHaveBeenCalled();
      expect(stdin.listenerCount('data')).toBe(0);
      expect((await api('bootstrap')).statusCode).toBe(200);
      expect(readStdout()).toContain('#token=');
    }
  } finally {
    vi.useRealTimers();
    await session.cleanup();
  }
});
