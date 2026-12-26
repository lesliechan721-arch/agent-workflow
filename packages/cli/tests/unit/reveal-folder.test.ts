import { EventEmitter } from 'node:events';
import { promises as nativeFs } from 'node:fs';
import path from 'node:path';
import fs from 'fs-extra';
import { expect, it, vi } from 'vitest';

import { revealHostConfigFolder, type SpawnLauncher } from '../../src/ui/reveal-folder.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function fixture() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await fs.ensureDir(path.join(cwd, '.git'));
  const folder = path.join(cwd, '.codex');
  const file = path.join(folder, 'config.toml');
  const spawnLauncher = vi.fn<SpawnLauncher>(() => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  const options = { cwd, env: { ...env, DISPLAY: ':0' }, target: 'codex', scope: 'project', spawnLauncher } as const;
  return { folder, file, options, spawnLauncher };
}

it.each(['darwin', 'win32', 'linux'] as const)('reveals only safe metadata without a shell on %s', async platform => {
  const { folder, file, options, spawnLauncher } = await fixture();
  const reveal = () => revealHostConfigFolder({ ...options, platform, expectedPath: file });
  expect(await reveal()).toEqual({ opened: false, path: file, reasonCode: 'folderNotFound' });
  expect(spawnLauncher).not.toHaveBeenCalled();
  await fs.mkdir(folder);
  const tool = { darwin: 'open', win32: 'explorer.exe', linux: 'xdg-open' }[platform];
  const safe = expect.objectContaining({ shell: false, windowsHide: true, stdio: 'ignore' });
  expect(await reveal()).toEqual({ opened: true, path: folder });
  expect(spawnLauncher).toHaveBeenLastCalledWith(tool, [folder], safe);
  await fs.writeFile(file, 'private host content', { mode: 0o000 });
  const reads = [vi.spyOn(fs, 'readFile'), vi.spyOn(nativeFs, 'readFile')];
  try {
    expect(await reveal()).toEqual({ opened: true, path: platform === 'linux' ? folder : file });
    const args = { darwin: ['-R', file], win32: ['/select,' + file], linux: [folder] }[platform];
    expect(spawnLauncher).toHaveBeenLastCalledWith(tool, args, safe);
    for (const read of reads) expect(read.mock.calls.some(([name]) => name === file)).toBe(false);
  } finally {
    for (const read of reads) read.mockRestore();
  }
});

it('rejects a stale assertion, user aliases and non-regular entries before launching', async () => {
  const { folder, file, options, spawnLauncher } = await fixture();
  await fs.outputFile(file, '');
  await expect(revealHostConfigFolder({ ...options, expectedPath: path.join(folder, 'other') }))
    .rejects.toMatchObject({ status: 409, code: 'hostConfigPathMismatch' });
  const unsafe = { opened: false, path: file, reasonCode: 'unsafePath' };
  expect(await revealHostConfigFolder({ ...options, env: { ...options.env, CODEX_HOME: folder } })).toEqual(unsafe);
  await fs.link(file, path.join(folder, 'other'));
  expect(await revealHostConfigFolder(options)).toEqual(unsafe);
  await fs.unlink(file);
  await fs.mkdir(file);
  expect(await revealHostConfigFolder(options)).toEqual(unsafe);
  expect(spawnLauncher).not.toHaveBeenCalled();
});

it('rejects redirected parents, including a link above the allowed user root', async () => {
  const { folder, file, options, spawnLauncher } = await fixture();
  const real = path.join(options.cwd, 'real');
  await fs.ensureDir(path.join(real, 'nested'));
  await fs.symlink(real, folder, 'junction');
  expect(await revealHostConfigFolder(options)).toEqual({ opened: false, path: file, reasonCode: 'unsafePath' });
  const home = path.join(folder, 'nested');
  expect(await revealHostConfigFolder({ ...options, scope: 'user', env: { ...options.env, CODEX_HOME: home } }))
    .toEqual({ opened: false, path: path.join(home, 'config.toml'), reasonCode: 'unsafePath' });
  expect(spawnLauncher).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('never selects a symlink even when its destination is missing', async () => {
  const { folder, file, options, spawnLauncher } = await fixture();
  await fs.mkdir(folder);
  await fs.symlink(path.join(folder, 'missing'), file);
  expect(await revealHostConfigFolder(options)).toEqual({ opened: false, path: file, reasonCode: 'unsafePath' });
  expect(spawnLauncher).not.toHaveBeenCalled();
});

it('reports headless, spawn and non-zero Explorer failures without exposing launcher errors', async () => {
  const { folder, file, options, spawnLauncher } = await fixture();
  await fs.outputFile(file, '');
  const unavailable = { opened: false, path: folder, reasonCode: 'launcherUnavailable' };
  const linux = { ...options, platform: 'linux', env: { ...options.env, DISPLAY: '', WAYLAND_DISPLAY: '' } } as const;
  expect(await revealHostConfigFolder(linux)).toEqual(unavailable);
  expect(spawnLauncher).not.toHaveBeenCalled();
  spawnLauncher.mockImplementationOnce(() => { throw new Error('private'); });
  expect(await revealHostConfigFolder({ ...linux, env: { ...linux.env, WAYLAND_DISPLAY: 'wayland-0' } })).toEqual(unavailable);
  expect(spawnLauncher).toHaveBeenCalledOnce();
  for (const event of ['error', 'close']) {
    spawnLauncher.mockImplementationOnce(() => {
      const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
      queueMicrotask(() => child.emit(event, event === 'error' ? new Error('private') : 1));
      return child;
    });
    expect(await revealHostConfigFolder({ ...options, platform: 'win32' })).toEqual({ ...unavailable, path: file });
  }
});

it.each(['abort', 'timeout'])('stops an unresponsive launcher on %s', async mode => {
  const { folder, options, spawnLauncher } = await fixture();
  await fs.mkdir(folder);
  const controller = new AbortController();
  const events = new EventEmitter();
  const child = Object.assign(events, { kill: vi.fn(() => events.emit('close', null)) });
  const started = new Promise<void>(resolve => {
    spawnLauncher.mockImplementation(() => { resolve(); return child; });
  });
  vi.useFakeTimers();
  try {
    const pending = revealHostConfigFolder({ ...options, signal: controller.signal });
    await started;
    if (mode === 'abort') controller.abort();
    else vi.runAllTimers();
    expect(await pending).toEqual({ opened: false, path: folder, reasonCode: 'launcherUnavailable' });
    expect(child.kill).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
