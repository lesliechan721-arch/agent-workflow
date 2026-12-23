import { EventEmitter } from 'node:events';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { pickDirectory, type SpawnPicker } from '../../src/ui/os-folder-picker.js';

function dialog() {
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const kill = vi.fn(() => events.emit('close', null));
  const child = Object.assign(events, { stdout, kill });
  return { child, kill, finish(code: number, output = '') {
    stdout.end(output);
    events.emit('close', code);
  } };
}

const env = { DISPLAY: ':0' };
const prompt = 'Choose "a"; $(exit 1)';

it.each([['darwin', 'osascript'], ['win32', 'powershell.exe'], ['linux', 'zenity']] as const)(
  'selects and cancels via %s without interpolating the prompt into executable code', async (platform, tool) => {
    const cwd = process.cwd();
    const root = path.resolve('a project');
    await mkdir(path.join(root, '.git'), { recursive: true });
    for (const selected of [true, false]) {
      const { child, finish } = dialog();
      const spawnPicker = vi.fn<SpawnPicker>(() => {
        queueMicrotask(() => finish(!selected && platform === 'linux' ? 1 : 0, selected ? root + path.sep + '\n' : ''));
        return child;
      });
      const result = await pickDirectory({ platform, env, cwd, prompt, initialDirectory: cwd, spawnPicker });
      expect(spawnPicker).toHaveBeenCalledWith(tool, expect.any(Array), expect.objectContaining({ shell: false }));
      const [, args, options] = spawnPicker.mock.calls[0]!;
      expect([...args, ...Object.values(options.env)]).toContain(prompt);
      expect(result).toEqual(selected ? { status: 'selected', path: await realpath(root), isRepository: true } : { status: 'cancelled' });
    }
  });

it('falls back to kdialog, accepts non-repositories and degrades on missing tools or desktop', async () => {
  const missing = () => {
    const { child } = dialog();
    queueMicrotask(() => {
      child.emit('error', Object.assign(new Error(), { code: 'ENOENT' }));
      child.emit('close', -2);
    });
    return child;
  };
  const spawnPicker = vi.fn<SpawnPicker>(missing);
  const cwd = process.cwd();
  const unavailable = { status: 'unavailable', reason: 'noDesktopDialogTool' };
  const input = { cwd, platform: 'linux' as const, spawnPicker };
  expect(await pickDirectory({ ...input, env: {} })).toEqual(unavailable);
  expect(spawnPicker).not.toHaveBeenCalled();
  expect(await pickDirectory({ ...input, env })).toEqual(unavailable);
  expect(spawnPicker.mock.calls.map(([command]) => command)).toEqual(['zenity', 'kdialog']);
  const { child, finish } = dialog();
  spawnPicker.mockImplementationOnce(missing).mockImplementationOnce(() => {
    queueMicrotask(() => finish(0, cwd + '\n'));
    return child;
  });
  expect(await pickDirectory({ ...input, env: { WAYLAND_DISPLAY: 'wayland-0' } }))
    .toEqual({ status: 'selected', path: await realpath(cwd), isRepository: false });
});

it('releases the picker after a spawn error without a PID or close event', async () => {
  const { child, finish } = dialog();
  const input = { platform: 'darwin' as const, cwd: process.cwd(), env, spawnPicker: () => child };
  const pending = pickDirectory(input);
  child.emit('error', new Error('missing tool'));
  try {
    expect(await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]))
      .toEqual({ status: 'unavailable', reason: 'noDesktopDialogTool' });
    expect(await pickDirectory({ ...input, platform: 'linux', env: {} })).toMatchObject({ status: 'unavailable' });
  } finally {
    finish(-2);
    await pending;
  }
});

it.each(['abort', 'timeout'])('reaps the picker on %s and releases exclusivity only after close', async mode => {
  const controller = new AbortController();
  const { child, kill, finish } = dialog();
  kill.mockImplementation(() => true);
  vi.useFakeTimers();
  try {
    const input = { platform: 'linux' as const, cwd: process.cwd(), env, signal: controller.signal, spawnPicker: () => child };
    const pending = pickDirectory(input);
    await expect(pickDirectory(input)).rejects.toMatchObject({ code: 'pickerInProgress', status: 409 });
    if (mode === 'abort') controller.abort();
    else {
      await vi.advanceTimersByTimeAsync(119999);
      expect(kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    await expect(pickDirectory(input)).rejects.toMatchObject({ code: 'pickerInProgress' });
    finish(1);
    expect(await pending).toMatchObject(mode === 'abort' ? { status: 'cancelled' } : { status: 'unavailable', reason: 'timeout' });
  } finally { vi.useRealTimers(); }
});
