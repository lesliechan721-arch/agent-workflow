import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import stringWidth from 'string-width';
import { createCliProgressController, resolveCliProgressMode, type CliProgressMode } from '../../src/output/cli-progress.js';
import { reportCliPhase, type CommandEvent, type CommandNotice } from '../../src/output/model.js';
import { resolveTerminalCapabilities, type TerminalCapabilities } from '../../src/output/render/style.js';

const tty: CliProgressMode = { kind: 'tty', width: 72, color: false, delayMs: 200, throttleMs: 100 };
const lines: CliProgressMode = { kind: 'lines', readStartDelayMs: 200 };
const capabilities: TerminalCapabilities = {
  stdoutIsTty: false, stderrIsTty: true, stdoutColumns: 100, stderrColumns: 72,
  colorStdout: false, colorStderr: true, isCi: false, isDumbTerm: false,
};

function fixture(mode: CliProgressMode) {
  const writes: string[] = [];
  const controller = createCliProgressController((text) => writes.push(text));
  controller.activate(mode);
  return { controller, writes, output: () => writes.join('') };
}

describe('CLI progress mode', () => {
  it('uses stderr capabilities, silences non-interactive progress by default, and honors verbose/suppression', () => {
    const base = { json: false, verbose: false, noProgress: false, bypass: false, capabilities };
    expect(resolveCliProgressMode(base)).toEqual({ ...tty, color: true });
    expect(resolveCliProgressMode({ ...base, verbose: true })).toEqual({ ...tty, color: true });
    expect(resolveCliProgressMode({ ...base, json: true })).toEqual({ kind: 'silent' });
    expect(resolveCliProgressMode({ ...base, json: true, verbose: true })).toEqual(lines);
    expect(resolveCliProgressMode({ ...base, json: true, verbose: true, noProgress: true })).toEqual({ kind: 'silent' });
    expect(resolveCliProgressMode({ ...base, bypass: true })).toEqual({ kind: 'silent' });
    for (const override of [{ stderrIsTty: false }, { isCi: true }, { isDumbTerm: true }]) {
      const nonInteractive = { ...capabilities, ...override };
      expect(resolveCliProgressMode({ ...base, capabilities: nonInteractive })).toEqual({ kind: 'silent' });
      expect(resolveCliProgressMode({ ...base, verbose: true, capabilities: nonInteractive })).toEqual(lines);
      expect(resolveCliProgressMode({ ...base, verbose: true, noProgress: true, capabilities: nonInteractive })).toEqual({ kind: 'silent' });
    }
  });
});

describe('CLI progress output', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('bounds each new TTY frame by the current stream width after resize', () => {
    const sink = { isTTY: true, columns: 72, write: () => {} };
    const current = resolveTerminalCapabilities({ options: { promptOutputSink: sink }, env: {} });
    const { controller, writes } = fixture(resolveCliProgressMode({
      json: false, verbose: false, noProgress: false, bypass: false, capabilities: current,
    }));
    reportCliPhase(controller.reporter, 'wait-lock', 'start');
    vi.advanceTimersByTime(200);
    expect(writes.at(-1)).toContain('Waiting for AW_HOME lock');
    sink.columns = 12;
    vi.advanceTimersByTime(100);
    const frame = writes.at(-1)!.split('\x1b[2K').at(-1)!;
    expect(Array.from(frame).length).toBeLessThanOrEqual(11);
    expect(frame).toContain('…');
    controller.finish();
  });

  it('resumes the same waiting phase after a one-column TTY recovers without new events', () => {
    const sink = { isTTY: true, columns: 72, write: () => {} };
    const current = resolveTerminalCapabilities({ options: { promptOutputSink: sink }, env: {} });
    const { controller, writes } = fixture(resolveCliProgressMode({
      json: false, verbose: false, noProgress: false, bypass: false, capabilities: current,
    }));
    reportCliPhase(controller.reporter, 'wait-lock', 'start');
    vi.advanceTimersByTime(200);
    expect(writes.at(-1)).toContain('Waiting for AW_HOME lock');

    sink.columns = 1;
    vi.advanceTimersByTime(100);
    expect(writes.at(-1)).toBe('\r\x1b[2K');
    const count = writes.length;
    vi.advanceTimersByTime(300);
    expect(writes).toHaveLength(count);

    sink.columns = 80;
    vi.advanceTimersByTime(100);
    expect(writes.at(-1)).toContain('Waiting for AW_HOME lock');
    controller.finish();
    expect(writes.at(-1)).toBe('\r\x1b[2K');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps fast and empty reads entirely quiet and cancels their timers', () => {
    for (const mode of [tty, lines]) {
      const { controller, output } = fixture(mode);
      reportCliPhase(controller.reporter, 'inspect-cache', 'start', { total: 0 });
      vi.advanceTimersByTime(1000);
      reportCliPhase(controller.reporter, 'inspect-cache', 'done', { total: 0 });
      reportCliPhase(controller.reporter, 'probe-targets', 'start');
      vi.advanceTimersByTime(199);
      reportCliPhase(controller.reporter, 'probe-targets', 'done');
      controller.finish();
      vi.advanceTimersByTime(1000);
      expect(output()).toBe('');
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('emits independent delayed read milestones and immediate write milestones without terminal controls', () => {
    const { controller, output } = fixture(lines);
    reportCliPhase(controller.reporter, 'check-remote-source', 'start', { subject: 'official' });
    vi.advanceTimersByTime(100);
    reportCliPhase(controller.reporter, 'check-remote-source', 'start', { subject: 'custom' });
    reportCliPhase(controller.reporter, 'sync-source', 'start', { subject: 'local' });
    expect(output()).toBe('[aw] Syncing source local...\n');
    vi.advanceTimersByTime(100);
    expect(output()).toContain('[aw] Checking remote source official...\n');
    expect(output()).not.toContain('custom');
    reportCliPhase(controller.reporter, 'sync-source', 'done', { subject: 'local', durationMs: 100 });
    vi.advanceTimersByTime(100);
    expect(output()).toContain('[aw] Checking remote source custom...\n');
    reportCliPhase(controller.reporter, 'check-remote-source', 'fail', { subject: 'official', durationMs: 300 });
    reportCliPhase(controller.reporter, 'check-remote-source', 'done', { subject: 'custom', durationMs: 200 });
    controller.finish();
    expect(output()).toContain('[aw] ✓ Synced source local  0.1s\n');
    expect(output()).toContain('[aw] × Checking remote source official  0.3s\n');
    expect(output()).toContain('[aw] ✓ Checked remote source custom  0.2s\n');
    expect(output()).not.toMatch(/[\r\x1b]/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delays the first tty frame, throttles changes, and keeps ongoing activity visible when a concurrent phase ends', () => {
    const { controller, writes, output } = fixture(tty);
    reportCliPhase(controller.reporter, 'inspect-cache', 'start', { completed: 0, total: 18 });
    vi.advanceTimersByTime(199);
    expect(output()).toBe('');
    vi.advanceTimersByTime(1);
    expect(output()).toContain('Inspecting cache entries (0/18)');
    const firstFrame = output();
    reportCliPhase(controller.reporter, 'inspect-cache', 'update', { completed: 7, total: 18 });
    reportCliPhase(controller.reporter, 'check-remote-source', 'start', { subject: 'official' });
    reportCliPhase(controller.reporter, 'check-remote-source', 'done', { subject: 'official' });
    vi.advanceTimersByTime(99);
    expect(output()).toBe(firstFrame);
    vi.advanceTimersByTime(1);
    expect(output()).toContain('Inspecting cache entries (7/18)');
    controller.finish();
    expect(output()).toMatch(/\r\x1b\[2K$/);
    const count = writes.length;
    controller.finish();
    reportCliPhase(controller.reporter, 'inspect-cache', 'update', { completed: 9, total: 18 });
    vi.advanceTimersByTime(500);
    expect(writes).toHaveLength(count);
    expect(vi.getTimerCount()).toBe(0);
    expect(output()).not.toMatch(/\x1b\[\?25[lh]/);
  });

  it('renders a bounded two-line tty frame for concurrent targets and clears both before the result', () => {
    const { controller, output, writes } = fixture({ ...tty, width: 55, color: true });
    controller.reportInstallProgress({ completed: 2, running: 2, waiting: 1, waitingForDependencies: 0 });
    const action = (plugin: string, phase: 'start' | 'success') => controller.reporter.event({
      type: 'rebuild:action', source: { plugin, platform: 'codex', scope: 'user', action: 'install' },
      data: { name: 'native.write', phase, ...(phase === 'success' ? { durationMs: 1 } : {}) },
    } as CommandEvent);
    action('alpha-with-a-very-long-plugin-name', 'start');
    action('beta', 'start');
    vi.advanceTimersByTime(200);
    const frame = output().replace(/\x1b\[[0-9;]*m/g, '');
    expect(frame).toContain('Installing plugins');
    expect(frame).toContain('2/5 done');
    expect(frame).toContain('alpha');
    const writtenLines = frame.split('\n').map((value) => value.replace(/\r|\x1b\[2K/g, ''));
    expect(writtenLines.filter(Boolean)).toHaveLength(2);
    for (const line of writtenLines) expect(stringWidth(line)).toBeLessThanOrEqual(54);
    action('alpha-with-a-very-long-plugin-name', 'success');
    vi.advanceTimersByTime(100);
    expect(output()).toContain('beta');
    controller.finish();
    expect(writes.at(-1)).toBe('\r\x1b[2K\x1b[1A\r\x1b[2K');
    expect(output()).not.toMatch(/\x1b\[\?25[lh]/);
    expect(vi.getTimerCount()).toBe(0);
  });


  it('clears completed tty activity immediately and leaves native signal ownership untouched', () => {
    const sigint = process.listenerCount('SIGINT');
    const sigterm = process.listenerCount('SIGTERM');
    const { controller, output, writes } = fixture(tty);
    controller.reporter.event({ type: 'native:start', data: { agent: 'codex', operation: 'plugin', argv: ['/private/path'] } });
    controller.reporter.event({ type: 'native:start', data: { agent: 'codex', operation: 'plugin' } });
    vi.advanceTimersByTime(200);
    expect(output()).toContain('Checking Codex plugin');
    controller.reporter.event({ type: 'native:success', data: { agent: 'codex', operation: 'plugin' } });
    vi.advanceTimersByTime(100);
    expect(writes.at(-1)).toContain('Checking Codex plugin');
    controller.reporter.event({ type: 'native:error', data: { agent: 'codex', operation: 'plugin' }, message: '/private/path' });
    expect(writes.at(-1)).toBe('\r\x1b[2K');
    expect(output()).not.toContain('/private/path');
    const count = writes.length;
    vi.advanceTimersByTime(1000);
    controller.finish();
    expect(writes).toHaveLength(count);
    expect(process.listenerCount('SIGINT')).toBe(sigint);
    expect(process.listenerCount('SIGTERM')).toBe(sigterm);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows safe completion/failure milestones, not repeated short internal actions', () => {
    const { controller, output } = fixture(lines);
    const source = { plugin: 'demo', platform: 'codex', scope: 'user', action: 'install' } as const;
    controller.reporter.event({ type: 'rebuild:action', source, data: { name: 'native.write', phase: 'start' } });
    controller.reporter.event({ type: 'rebuild:action', source, data: { name: 'native.write', phase: 'success', durationMs: 1 } });
    expect(output()).toBe('');
    controller.reporter.event({ type: 'rebuild:target', source, data: { pluginId: 'official/demo', phase: 'success', durationMs: 1200 } });
    controller.reporter.event({
      type: 'rebuild:target', source: { plugin: 'demo', scope: 'project', action: 'remove' },
      data: { pluginId: 'official/demo', target: 'generic', phase: 'success', durationMs: 72100 },
    });
    controller.reporter.event({ type: 'managed-command:producer', source: { plugin: 'provider', scope: 'user' }, data: { selector: 'official/provider', phase: 'start' } });
    controller.reporter.event({ type: 'managed-command:producer', source: { plugin: 'provider', scope: 'user' }, data: { selector: 'official/provider', phase: 'failure', message: 'token=private-secret' } });
    controller.reporter.event({ type: 'rebuild:target', source, data: { pluginId: 'official/demo', phase: 'success' } });
    controller.finish();
    expect(output()).toContain('[aw] ✓ Installed official/demo (codex/user)  1.2s\n');
    expect(output()).toContain('[aw] ✓ Removed official/demo (generic/project)  1m 12s\n');
    expect(output()).toContain('[aw] ✓ Installed official/demo (codex/user)\n');
    expect(output()).not.toContain('Installed official/demo (codex/user)  0.0s');
    expect(output()).toContain('[aw] × Updating command package official/provider');
    expect(output()).not.toContain('private-secret');
    expect(output()).not.toMatch(/[\r\x1b]/);
  });

  it('constructs labels only from known phase/action identities, validated identifiers and numeric counts', () => {
    const { controller, output } = fixture(lines);
    const unsafe = 'token=private-secret /private/AW_HOME\x1b[3m';
    controller.reporter.event({
      type: 'cli:phase', message: unsafe,
      data: { phase: 'prepare-source', status: 'start', label: unsafe, subject: 'official\n', total: -2 },
    });
    controller.reporter.event({ type: 'cli:phase', data: { phase: 'prepare-source', status: 'done', label: unsafe, subject: 'official\n', durationMs: 200 } });
    controller.reporter.event({
      type: 'cli:phase', message: unsafe,
      data: { phase: 'load-suggestions', status: 'start', label: unsafe, subject: 'defaultPool.candidates.0.model', profile: 'codex' },
    });
    controller.reporter.event({
      type: 'cli:phase', message: unsafe,
      data: { phase: 'load-suggestions', status: 'start', label: unsafe, subject: 'private/file', profile: unsafe },
    });
    controller.reporter.event({
      type: 'cli:phase', data: { phase: unsafe, status: 'start', label: unsafe },
    });
    controller.reporter.event({
      type: 'rebuild:action', source: { plugin: 'demo\n', platform: 'codex', scope: 'user', action: 'install' },
      data: { name: 'native.write', phase: 'failure', durationMs: 1, message: unsafe },
    });
    controller.reporter.event({
      type: 'managed-command:producer', source: { plugin: 'demo', scope: 'user' }, data: { selector: '/private/demo', phase: 'failure' },
    });
    vi.advanceTimersByTime(300);
    controller.finish();
    expect(output()).toContain('[aw] Preparing source...\n');
    expect(output()).toContain('[aw] Loading suggestions for defaultPool.candidates.0.model (codex)...\n');
    expect(output()).not.toMatch(/private|AW_HOME|official|demo|\x1b|\r|-2/);
  });

  it('keeps silent mode timer- and byte-free but forwards injected reporter events/notices', async () => {
    const events: CommandEvent[] = [];
    const notices: CommandNotice[] = [];
    const write = vi.fn();
    const controller = createCliProgressController(write, {
      event: (event) => { events.push(event); },
      notice: (notice) => { notices.push(notice); },
    });
    controller.activate({ kind: 'silent' });
    const event: CommandEvent = { type: 'cli:phase', data: { phase: 'build-plugin', status: 'start', label: 'ignored', subject: 'demo' } };
    const notice: CommandNotice = { level: 'warning', message: 'test downstream notice' };
    await controller.reporter.event(event);
    await controller.reporter.notice(notice);
    controller.reportInstallProgress({ completed: 0, running: 1, waiting: 1, waitingForDependencies: 0 });
    vi.advanceTimersByTime(1000);
    expect(events).toContainEqual(event);
    expect(notices).toEqual([notice]);
    expect(write).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    controller.finish();
  });

  it('does not let a failed progress writer or observer change the operation outcome', async () => {
    const controller = createCliProgressController(() => { throw new Error('writer failure'); }, {
      async event() { throw new Error('observer failure'); },
      notice() { throw new Error('observer failure'); },
    });
    controller.activate(lines);
    await expect(Promise.resolve(controller.reporter.event({
      type: 'cli:phase', data: { phase: 'build-catalog', label: 'ignored', status: 'start' },
    }))).resolves.toBeUndefined();
    expect(() => controller.reporter.notice({ level: 'warning', message: 'ignored' })).not.toThrow();
    expect(() => controller.finish()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});
