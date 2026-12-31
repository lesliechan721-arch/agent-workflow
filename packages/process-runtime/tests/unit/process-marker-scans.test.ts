import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import * as linux from '../../src/linux-process-marker.js';
import { queryLinuxMarkers } from '../../src/process-tree-posix-query.js';
import { runLinuxProcfsPreflight } from '../../src/process-tree-posix-sampler.js';
import {
  acquireProcessTreeInspectionLease,
  hasOnlyZombieLinuxProcessGroupMembers,
  observeProcessTree,
  terminateProcessTree,
  type ProcessTreeDependencies,
} from '../../src/process-tree.js';

function processScans() {
  const pending: Array<(error: Error | null, stdout: string) => void> = [];
  const kill = vi.fn<(pid: number, signal: NodeJS.Signals) => void>();
  const dependencies: ProcessTreeDependencies = {
    platform: 'linux',
    coalescePosixMarkerScans: true,
    kill,
    execFile: (_command, args, _options, callback) => {
      expect(args[0]).toBe('eww');
      pending.push(callback);
    },
  };
  const observe = (pid: number, marker: string) => observeProcessTree(pid, marker, dependencies);
  const terminate = (observation: ReturnType<typeof observe>) =>
    terminateProcessTree(observation.pid, () => {}, dependencies, { observation, requireConfirmedCleanup: true });
  return { pending, kill, observe, terminate };
}

describe.each(['darwin', 'linux'] as const)('%s ps group ownership', platform => {
  const root = '101 1 101 S Fri Nov 27 08:05:29 2026';
  const replacement = '101 1 101 S Fri Nov 27 08:05:31 2026';
  const foreign = '200 1 101 S Fri Nov 27 08:05:32 2026';
  const marked = 'node AW_NATIVE_CLI_PROCESS_MARKER=tree';

  function observeGroup({
    enforceProcessMarker = true,
    enforceCooperativeProcessGroup = false,
    initialRoot = root,
    initialRows = [[initialRoot, marked]] as [string, string][],
  } = {}) {
    const rows = new Map(initialRows);
    const queuedTables: Map<string, string>[] = [];
    const osascriptPids: number[] = [];
    const kill = vi.fn<NonNullable<ProcessTreeDependencies['kill']>>();
    const dependencies: ProcessTreeDependencies = {
      platform, kill, enforceProcessMarker, enforceCooperativeProcessGroup,
      execFile: (command, args, _options, callback) => {
        if (command === '/usr/bin/osascript') {
          const { pids }: { pids: number[] } = JSON.parse(args.at(-1)!);
          osascriptPids.push(...pids);
          callback(null, JSON.stringify(pids.map(pid => ({ pid, marker: false, errno: 0 }))));
          return;
        }
        const table = new Map(queuedTables.shift() ?? rows);
        table.set(`${process.pid} 1 ${process.pid} S Fri Nov 27 08:05:28 2026`, 'observer');
        callback(null, [...table].map(([identity, command]) =>
          args[0] === 'eww' ? `${identity} ${command}` : identity).join('\n'));
      },
    };
    const observation = observeProcessTree(101, 'tree', dependencies);
    const terminate = (requireConfirmedCleanup = true) => terminateProcessTree(101, () => {}, dependencies, {
      observation, requireConfirmedCleanup,
    });
    return { rows, queuedTables, osascriptPids, kill, observation, terminate };
  }

  it.each([true, false])('rejects cleanup without signaling after both leaders exit between samples (periodic=%s)', async periodic => {
    vi.useFakeTimers();
    const { rows, kill, observation, terminate } = observeGroup({ enforceProcessMarker: periodic });
    try {
      await vi.advanceTimersByTimeAsync(0);
      rows.delete(root);
      rows.set(foreign, 'unrelated');
      const cleanup = expect(terminate()).rejects.toThrow(periodic ? 'lost its process marker' : 'unconfirmed ownership');
      await Promise.all([cleanup, vi.runAllTimersAsync()]);
      expect(observation.diagnostics[0]).toMatchObject({
        stage: 'termination-start', affectedPids: [200],
        reason: periodic ? 'initial-group-marker-missing' : 'initial-group-ownership-unconfirmed',
      });
      expect(kill).not.toHaveBeenCalled();
    } finally { observation.dispose(); vi.useRealTimers(); }
  });

  it.each([true, false])('handles an unknown initial-group survivor when the root exited before the first sample (confirmed=%s)', async confirmed => {
    vi.useFakeTimers();
    const { kill, observation, terminate } = observeGroup({
      enforceProcessMarker: false, initialRows: [[foreign, 'unrelated']],
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const cleanup = terminate(confirmed).then(() => undefined, (error: Error) => error);
      await vi.runAllTimersAsync();
      if (confirmed) {
        expect(await cleanup).toMatchObject({ message: expect.stringContaining('unconfirmed ownership') });
        expect(observation.diagnostics[0]).toMatchObject({
          stage: 'termination-start', rootPgidMode: 'missing',
          reason: 'initial-group-ownership-unconfirmed', affectedPids: [200],
        });
      } else {
        expect(await cleanup).toBeUndefined();
        expect(observation.diagnostics).toEqual([]);
      }
      expect(kill).not.toHaveBeenCalled();
    } finally { observation.dispose(); vi.useRealTimers(); }
  });

  it('preserves the shared group diagnosis when the root PID is reused', async () => {
    vi.useFakeTimers();
    const { rows, kill, observation, terminate } = observeGroup({
      initialRoot: '101 1 99 S Fri Nov 27 08:05:29 2026', enforceCooperativeProcessGroup: true,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(observation.diagnostics[0]).toMatchObject({ reason: 'root-process-group-changed', rootPgidMode: 'shared' });
      rows.clear();
      rows.set(replacement, 'unrelated');
      await expect(terminate()).rejects.toThrow('root left its initial process group');
      expect(observation.diagnostics[1]).toMatchObject({ stage: 'termination-start', rootPgidMode: 'shared' });
      expect(kill).not.toHaveBeenCalled();
    } finally { observation.dispose(); vi.useRealTimers(); }
  });

  it('ignores foreign processes in the reused root PID group after a shared-group root', async () => {
    vi.useFakeTimers();
    const { rows, osascriptPids, kill, observation, terminate } = observeGroup({
      initialRoot: '101 1 99 S Fri Nov 27 08:05:29 2026', enforceProcessMarker: true,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(observation.diagnostics).toEqual([]);
      rows.clear();
      rows.set(replacement, 'unrelated');
      rows.set(foreign, platform === 'darwin' ? 'unrelated' : '[unrelated]');
      const cleanup = terminate().catch((error: Error) => error);
      await vi.runAllTimersAsync();
      expect(await cleanup).toBeUndefined();
      expect(observation.diagnostics).toEqual([]);
      expect(osascriptPids).not.toContain(200);
      expect(kill).not.toHaveBeenCalled();
    } finally { observation.dispose(); vi.useRealTimers(); }
  });

  it('rejects an unknown survivor first seen at termination-kill without signaling its group', async () => {
    vi.useFakeTimers();
    const { rows, kill, observation, terminate } = observeGroup({ enforceProcessMarker: false });
    try {
      await vi.advanceTimersByTimeAsync(0);
      kill.mockImplementation(() => {
        rows.delete(root);
        rows.set(foreign, 'unrelated');
      });
      const cleanup = expect(terminate()).rejects.toThrow('unconfirmed ownership');
      await Promise.all([cleanup, vi.runAllTimersAsync()]);
      expect(observation.diagnostics[0]).toMatchObject({
        stage: 'termination-kill', reason: 'initial-group-ownership-unconfirmed', affectedPids: [200],
      });
      expect(kill.mock.calls).toEqual([[-101, 'SIGTERM'], [101, 'SIGTERM']]);
    } finally { observation.dispose(); vi.useRealTimers(); }
  });

  it.each(['identity', 'marker', 'confirmation'])('remembers a replacement seen by %s ps and signals only the marked child', async scan => {
    vi.useFakeTimers();
    const { rows, queuedTables, kill, observation, terminate } = observeGroup();
    const child = '102 1 102 S Fri Nov 27 08:05:30 2026';
    try {
      await vi.advanceTimersByTimeAsync(0);
      rows.delete(root);
      rows.set(replacement, 'unrelated');
      if (scan === 'identity') {
        await vi.advanceTimersByTimeAsync(250);
        rows.delete(replacement);
        rows.set(foreign, '(unrelated)');
      }
      rows.set(child, marked);
      if (scan === 'confirmation') {
        // The replacement only appears on Darwin's post-osascript identity
        // check or Linux's marker recheck of an unreadable command.
        const suspect = '103 1 101 S Fri Nov 27 08:05:30 2026';
        queuedTables.push(new Map([[child, marked], [suspect, platform === 'darwin' ? 'suspect' : '[suspect]']]));
      }
      kill.mockImplementation((pid, signal) => {
        if (pid !== 102) return;
        rows.delete(replacement);
        rows.set(foreign, '(unrelated)');
        if (signal === 'SIGKILL') rows.delete(child);
      });
      const cleanup = terminate().catch((error: Error) => error);
      await vi.runAllTimersAsync();
      expect(kill.mock.calls).toEqual([[102, 'SIGTERM'], [102, 'SIGKILL']]);
      expect(await cleanup).toBeUndefined();
      expect(observation.diagnostics).toEqual([]);
    } finally { observation.dispose(); vi.useRealTimers(); }
  });

  it('keeps group cleanup for a marked child after the original leader exits', async () => {
    vi.useFakeTimers();
    const { rows, kill, observation, terminate } = observeGroup();
    try {
      await vi.advanceTimersByTimeAsync(0);
      rows.delete(root);
      rows.set('102 1 101 S Fri Nov 27 08:05:30 2026', marked);
      kill.mockImplementation(pid => { if (pid === -101) rows.clear(); });
      const cleanup = terminate();
      await vi.runAllTimersAsync();
      await expect(cleanup).resolves.toBeUndefined();
      expect(kill).toHaveBeenCalledWith(-101, 'SIGTERM');
    } finally { observation.dispose(); vi.useRealTimers(); }
  });
});

it('detects a marked departure after Linux ps reaps a placeholder root and its PID is reused', async () => {
  vi.useFakeTimers();
  const observer = `${process.pid} 1 ${process.pid} S Fri Nov 27 08:05:28 2026`;
  const marked = 'node AW_NATIVE_CLI_PROCESS_MARKER=tree';
  let rows = [`101 0 4294967295 X Fri Nov 27 08:05:29 2026 ${marked}`];
  const kill = vi.fn((pid: number) => { if (pid === 102) rows = []; });
  const dependencies: ProcessTreeDependencies = {
    platform: 'linux', enforceCooperativeProcessGroup: true, kill,
    execFile: (_command, args, _options, callback) => {
      callback(null, args[0] === 'eww' ? [`${observer} observer`, ...rows].join('\n') : observer);
    },
  };
  const observation = observeProcessTree(101, 'tree', dependencies);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(observation.diagnostics).toEqual([]);
    rows = [
      '101 1 101 S Fri Nov 27 08:05:31 2026 unrelated',
      `102 1 102 S Fri Nov 27 08:05:30 2026 ${marked}`,
      '200 1 101 S Fri Nov 27 08:05:32 2026 unrelated',
    ];
    const cleanup = terminateProcessTree(101, () => {}, dependencies, { observation, requireConfirmedCleanup: true })
      .catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await cleanup).toMatchObject({ message: expect.stringContaining('left its initial process group') });
    expect(observation.diagnostics[0]).toMatchObject({
      reason: 'marked-process-group-changed', rootPgidMode: 'reused', rootPgid: 101, affectedPids: [102],
    });
    expect(kill.mock.calls).toEqual([[102, 'SIGTERM']]);
  } finally { observation.dispose(); vi.useRealTimers(); }
});

it('rejects Darwin preflight when identity ps fails even though marker ps verified the sentinel', async () => {
  const stop = vi.fn(async () => {});
  let markerRow = '';
  let markerQueries = 0;
  await expect(acquireProcessTreeInspectionLease({
    platform: 'darwin',
    createSentinel: async (name, value) => {
      markerRow = `101 1 101 S Fri Nov 27 08:05:29 2026 node ${name}=${value}`;
      return { pid: 101, stop };
    },
    execFile: (_command, args, _options, callback) => {
      if (args[0] === 'eww') { markerQueries++; callback(null, markerRow); }
      else callback(new Error('identity ps denied'), '');
    },
  })).rejects.toThrow('identity lookup failed');
  expect(markerQueries).toBe(1);
  expect(stop).toHaveBeenCalledOnce();
});

it('isolates the Darwin and Linux deadline contracts on the same injected transport', async () => {
  vi.useFakeTimers();
  const budgets: number[] = [];
  const execFile: NonNullable<ProcessTreeDependencies['execFile']> = (_cmd, args, options, callback) => {
    if (args[0] === 'eww') budgets.push(options.timeout);
    callback(options.timeout === 5_000 ? new Error('Darwin query denied') : null, '');
  };
  const darwin = observeProcessTree(101, 'a', { platform: 'darwin', execFile, enforceProcessMarker: true });
  const linux = observeProcessTree(201, 'b', { platform: 'linux', execFile, enforceProcessMarker: true });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(budgets).toEqual([5_000, 2_000]);
    expect(darwin.diagnostics[0]?.reason).toMatch(/lookup-failed$/u);
    expect(linux.diagnostics).toEqual([]);
  } finally { darwin.dispose(); linux.dispose(); vi.useRealTimers(); }
});

it('waits a full polling interval after a slow physical query returns', async () => {
  vi.useFakeTimers();
  const started = Date.now();
  const queries: { kind: string; time: number }[] = [];
  const observation = observeProcessTree(101, 'a', {
    platform: 'darwin', enforceProcessMarker: true,
    execFile: (_cmd, args, _options, callback) => {
      queries.push({ kind: args[0], time: Date.now() - started });
      if (Date.now() === started) setTimeout(() => callback(null, ''), 1_100);
      else callback(null, '');
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(1_349);
    expect(queries).toEqual([{ kind: '-A', time: 0 }, { kind: 'eww', time: 0 }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(queries.at(-1)).toEqual({ kind: '-A', time: 1_350 });
    await vi.advanceTimersByTimeAsync(750);
    expect(queries.filter(q => q.kind === 'eww').map(q => q.time)).toEqual([0, 2_100]);
  } finally { observation.dispose(); vi.useRealTimers(); }
});

// A new lease can be created while another observer's ps is still pending.
// That previously launched table cannot prove the new sentinel's presence.
it.each(['late-lease', 'fresh-invalid', 'first-invalid', 'already-ready', 'old-pending', 'fresh-pending', 'darwin-fresh-pending'] as const)(
  'keeps a shared ps scan on the correct side of the lease preflight: %s', async scenario => {
    vi.useFakeTimers();
    const markerName = 'AW_AGENT_SKILL_EVAL_PROCESS_MARKER';
    const platform = scenario === 'darwin-fresh-pending' ? 'darwin' : 'linux';
    const freshPending = scenario === 'fresh-pending' || scenario === 'darwin-fresh-pending';
    const sentinels = new Map<number, string>();
    const start = 'Fri Nov 27 08:05:29 2026';
    const kill = vi.fn();
    let markerScans = 0;
    let holdNext = false;
    let holdFresh = false;
    let omitSecond = false;
    let deliverOld: (() => void) | undefined;
    let failFresh: (() => void) | undefined;
    const dependencies: ProcessTreeDependencies = {
      platform, markerEnvironmentVariable: markerName, enforceCooperativeProcessGroup: true, kill,
      createSentinel: async (_name, marker) => {
        const pid = 900_001 + sentinels.size;
        sentinels.set(pid, marker);
        return { pid, stop: async () => { sentinels.delete(pid); } };
      },
      execFile: (_command, args, _options, callback) => {
        const markerScan = args.some(arg => arg.includes('command='));
        if (markerScan) markerScans += 1;
        const rows = [...sentinels].filter(([pid]) => !(markerScan && (omitSecond && pid === 900_002
          || holdNext && scenario === 'first-invalid' && pid === 900_001))).map(([pid, marker]) =>
          `${pid} 1 ${pid} S ${start}${markerScan ? ` node ${markerName}=${marker}` : ''}`).join('\n');
        if (markerScan && holdNext) {
          holdNext = false;
          deliverOld = () => callback(null, rows);
        } else if (markerScan && holdFresh) {
          holdFresh = false;
          failFresh = () => callback(new Error('ps failed'), '');
        } else callback(null, rows);
      },
    };
    const firstLease = await acquireProcessTreeInspectionLease(dependencies);
    let secondLease = scenario === 'already-ready' ? await acquireProcessTreeInspectionLease(dependencies) : undefined;
    holdNext = true;
    const first = observeProcessTree(101, firstLease.marker, dependencies, firstLease);
    let second: ReturnType<typeof observeProcessTree> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(0);
      secondLease ??= await acquireProcessTreeInspectionLease(dependencies);
      omitSecond = scenario === 'fresh-invalid';
      holdFresh = freshPending;
      second = observeProcessTree(201, secondLease.marker, dependencies, secondLease);
      await vi.advanceTimersByTimeAsync(0);
      const close = (observation: ReturnType<typeof observeProcessTree>) => terminateProcessTree(observation.pid, () => {}, dependencies, {
        observation, requireConfirmedCleanup: true, requireDescendantsExitedBeforeCompletion: true,
      }).then(() => undefined, (error: Error) => error);
      if (scenario === 'old-pending' || freshPending) {
        // Closing the new observer drains its own initial read, not a
        // pre-lease query still needed by another active subscriber.
        expect(markerScans).toBe(4);
        const closed = vi.fn();
        const completion = close(second).then(closed);
        await vi.advanceTimersByTimeAsync(0);
        if (freshPending) {
          expect(closed).not.toHaveBeenCalled();
          failFresh!();
          await vi.advanceTimersByTimeAsync(0);
          expect(closed).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('marker lookup failed') }));
          const diagnostic = second.diagnostics[0]!;
          expect(diagnostic.snapshotDeadline! - diagnostic.snapshotStartedAt!).toBe(platform === 'darwin' ? 7_000 : 2_000);
          expect(diagnostic.queries![0]!.deadline - diagnostic.queries![0]!.startedAt).toBe(platform === 'darwin' ? 5_000 : 2_000);
        } else expect(closed).toHaveBeenCalledWith(undefined);
        deliverOld!();
        await completion;
        await expect(close(first)).resolves.toBeUndefined();
        expect(kill).not.toHaveBeenCalled();
        return;
      }
      deliverOld!();
      await vi.advanceTimersByTimeAsync(0);
      expect(first.diagnostics[0]?.reason).toBe(scenario === 'first-invalid' ? 'inspection-lease-invalid' : undefined);
      expect(second.diagnostics[0]?.reason).toBe(scenario === 'fresh-invalid' ? 'inspection-lease-invalid' : undefined);
      expect(markerScans).toBe(scenario === 'already-ready' ? 3 : 4);
      omitSecond = false;
      const results = await Promise.all([close(first), close(second)]);
      expect(Boolean(results[0])).toBe(scenario === 'first-invalid');
      expect(Boolean(results[1])).toBe(scenario === 'fresh-invalid');
      expect(kill).not.toHaveBeenCalled();
    } finally {
      first.dispose();
      second?.dispose();
      await firstLease.release();
      await secondLease?.release();
      vi.useRealTimers();
    }
  },
);

// A late lease's own first scan must establish known identities before a
// subsequent shared table is consumed by that observer.
it.each([
  ['marker', 'initial-first'], ['marker', 'later-first'],
  ['identity', 'initial-first'], ['identity', 'later-first'],
] as const)('preserves a later %s departure while the new lease first read is pending (%s)', async (kind, order) => {
  vi.useFakeTimers();
  const markerName = 'AW_AGENT_SKILL_EVAL_PROCESS_MARKER';
  const start = 'Fri Nov 27 08:05:29 2026';
  const sentinels = new Map<number, string>();
  const kill = vi.fn();
  let hold: 'old' | 'first' | undefined;
  let old: (() => void) | undefined;
  let firstRead: (() => void) | undefined;
  let later = false;
  let cleanup = false;
  let laterReads = 0;
  const dependencies: ProcessTreeDependencies = {
    platform: 'linux', markerEnvironmentVariable: markerName, enforceCooperativeProcessGroup: true, kill,
    createSentinel: async (_name, marker) => {
      const pid = 900_001 + sentinels.size;
      sentinels.set(pid, marker);
      return { pid, stop: async () => { sentinels.delete(pid); } };
    },
    execFile: (_command, args, _options, callback) => {
      const marker = args.some(arg => arg.includes('command='));
      const rows = [...sentinels].map(([pid, value]) => `${pid} 1 ${pid} S ${start}${marker ? ` node ${markerName}=${value}` : ''}`);
      const markerB = sentinels.get(900_002);
      if (!cleanup && markerB && (hold === 'first' || later)) {
        const sampled = later && (kind === 'marker' ? marker : !marker);
        // Only the first of the queued tables contains the departure.
        const departed = sampled && laterReads === 0;
        rows.push(`201 1 201 S ${start}${marker ? ` node ${markerName}=${markerB}` : ''}`);
        rows.push(`${departed ? '202 1 400 R' : '202 201 201 S'} ${start}${marker ? departed ? ' node PATH=/bin' : ` node ${markerName}=${markerB}` : ''}`);
        if (sampled) laterReads += 1;
      }
      const output = rows.join('\n');
      if (marker && hold) {
        const deliver = () => callback(null, output);
        if (hold === 'old') old = deliver; else firstRead = deliver;
        hold = undefined;
      } else callback(null, output);
    },
  };
  const leaseA = await acquireProcessTreeInspectionLease(dependencies);
  hold = 'old';
  const a = observeProcessTree(101, leaseA.marker, dependencies, leaseA);
  let leaseB: Awaited<ReturnType<typeof acquireProcessTreeInspectionLease>> | undefined;
  let b: ReturnType<typeof observeProcessTree> | undefined;
  let c: ReturnType<typeof observeProcessTree> | undefined;
  try {
    await vi.advanceTimersByTimeAsync(0);
    leaseB = await acquireProcessTreeInspectionLease(dependencies);
    hold = 'first';
    b = observeProcessTree(201, leaseB.marker, dependencies, leaseB);
    await vi.advanceTimersByTimeAsync(0);
    expect(firstRead).toBeTypeOf('function');
    old!();
    await vi.advanceTimersByTimeAsync(0);
    later = true;
    if (order === 'initial-first') {
      firstRead!();
      await vi.advanceTimersByTimeAsync(0);
    }
    // A third subscriber may need a new shared marker query while B's
    // independent first marker read is still returning. Identity polling
    // can produce the same race without a new subscriber.
    if (kind === 'marker') c = observeProcessTree(301, 'third-private-marker', dependencies);
    await vi.advanceTimersByTimeAsync(kind === 'marker' ? 0 : 250);
    expect(laterReads).toBeGreaterThan(0);
    if (order === 'later-first') {
      const firstLaterCount = laterReads;
      await vi.advanceTimersByTimeAsync(kind === 'marker' ? 1_000 : 250);
      expect(laterReads).toBeGreaterThan(firstLaterCount);
      firstRead!();
      await vi.advanceTimersByTimeAsync(0);
    }
    cleanup = true;
    await expect(terminateProcessTree(201, () => {}, dependencies, { observation: b, requireConfirmedCleanup: true }))
      .rejects.toThrow('left its initial process group');
    expect(b.diagnostics[0]).toMatchObject({ reason: 'marked-process-group-changed', affectedPids: [202] });
    expect(a.diagnostics).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  } finally {
    a.dispose(); b?.dispose(); c?.dispose();
    await leaseA.release(); await leaseB?.release(); vi.useRealTimers();
  }
});

// A subscriber joining after the result's recipients were selected must
// receive its own first result, even if the shared delivery is still pending.
it.each(['lease-marker', 'marker-error', 'identity-error'] as const)('does not skip a first observation on a shared delivery late join: %s', async scenario => {
  vi.useFakeTimers();
  const markerName = 'AW_AGENT_SKILL_EVAL_PROCESS_MARKER';
  const start = 'Fri Nov 27 08:05:29 2026';
  const sentinels = new Map<number, string>();
  const kill = vi.fn();
  let hold: 'old' | 'first' | undefined;
  let old: (() => void) | undefined;
  let firstRead: (() => void) | undefined;
  let failing = false;
  let markerScans = 0;
  const dependencies: ProcessTreeDependencies = {
    platform: 'linux', markerEnvironmentVariable: markerName, enforceCooperativeProcessGroup: true, kill,
    createSentinel: async (_name, marker) => {
      const pid = 900_001 + sentinels.size;
      sentinels.set(pid, marker);
      return { pid, stop: async () => { sentinels.delete(pid); } };
    },
    execFile: (_command, args, _options, callback) => {
      const marker = args.some(arg => arg.includes('command='));
      if (marker) markerScans += 1;
      const output = [...sentinels].filter(([pid]) => !(failing && marker && scenario === 'lease-marker' && pid === 900_003))
        .map(([pid, value]) => `${pid} 1 ${pid} S ${start}${marker ? ` node ${markerName}=${value}` : ''}`).join('\n');
      if (marker && hold) {
        const deliver = () => callback(null, output);
        if (hold === 'old') old = deliver; else firstRead = deliver;
        hold = undefined;
      } else if (failing && (scenario === 'marker-error' && marker || scenario === 'identity-error' && !marker)) {
        callback(new Error('ps failed'), '');
      } else callback(null, output);
    },
  };
  const leaseA = await acquireProcessTreeInspectionLease(dependencies);
  hold = 'old';
  const a = observeProcessTree(101, leaseA.marker, dependencies, leaseA);
  let leaseB: Awaited<ReturnType<typeof acquireProcessTreeInspectionLease>> | undefined;
  let leaseD: Awaited<ReturnType<typeof acquireProcessTreeInspectionLease>> | undefined;
  let b: ReturnType<typeof observeProcessTree> | undefined;
  let c: ReturnType<typeof observeProcessTree> | undefined;
  let d: ReturnType<typeof observeProcessTree> | undefined;
  try {
    await vi.advanceTimersByTimeAsync(0);
    leaseB = await acquireProcessTreeInspectionLease(dependencies);
    hold = 'first';
    b = observeProcessTree(201, leaseB.marker, dependencies, leaseB);
    await vi.advanceTimersByTimeAsync(0);
    if (scenario === 'lease-marker') leaseD = await acquireProcessTreeInspectionLease(dependencies);
    old!();
    await vi.advanceTimersByTimeAsync(0);
    failing = true;
    if (scenario === 'identity-error') await vi.advanceTimersByTimeAsync(250);
    else {
      c = observeProcessTree(301, 'third-private-marker', dependencies);
      await vi.advanceTimersByTimeAsync(0);
    }
    const before = markerScans;
    d = observeProcessTree(401, leaseD?.marker ?? 'fourth-private-marker', dependencies, leaseD);
    await vi.advanceTimersByTimeAsync(0);
    const reason = scenario === 'lease-marker' ? 'inspection-lease-invalid' : scenario === 'identity-error' ? 'identity-lookup-failed' : 'marker-lookup-failed';
    expect(d.diagnostics[0]?.reason).toBe(reason);
    if (scenario !== 'identity-error') expect(markerScans).toBe(before + 1);
    failing = false;
    firstRead!();
    await vi.advanceTimersByTimeAsync(0);
    await expect(terminateProcessTree(401, () => {}, dependencies, { observation: d, requireConfirmedCleanup: true })).rejects.toBeInstanceOf(Error);
    expect(kill).not.toHaveBeenCalled();
  } finally {
    a.dispose(); b?.dispose(); c?.dispose(); d?.dispose();
    await leaseA.release(); await leaseB?.release(); await leaseD?.release(); vi.useRealTimers();
  }
});

// A shared table must not cross cleanup requests or authorize signaling a reused PID.
it.each(['identity', 'marker'] as const)('does not make another lease wait for an unrelated first read through shared %s delivery', async kind => {
  vi.useFakeTimers();
  const markerName = 'AW_AGENT_SKILL_EVAL_PROCESS_MARKER';
  const start = 'Fri Nov 27 08:05:29 2026';
  const sentinels = new Map<number, string>();
  const kill = vi.fn();
  let hold: 'old' | 'first' | undefined;
  let old: (() => void) | undefined;
  let firstRead: (() => void) | undefined;
  const dependencies: ProcessTreeDependencies = {
    platform: 'darwin', markerEnvironmentVariable: markerName, enforceCooperativeProcessGroup: true, kill,
    createSentinel: async (_name, marker) => {
      const pid = 900_001 + sentinels.size;
      sentinels.set(pid, marker);
      return { pid, stop: async () => { sentinels.delete(pid); } };
    },
    execFile: (_command, args, _options, callback) => {
      const marker = args.some(arg => arg.includes('command='));
      const output = [...sentinels].map(([pid, value]) => `${pid} 1 ${pid} S ${start}${marker ? ` node ${markerName}=${value}` : ''}`).join('\n');
      if (marker && hold) {
        const deliver = () => callback(null, output);
        if (hold === 'old') old = deliver; else firstRead = deliver;
        hold = undefined;
      } else callback(null, output);
    },
  };
  const leaseA = await acquireProcessTreeInspectionLease(dependencies);
  hold = 'old';
  const a = observeProcessTree(101, leaseA.marker, dependencies, leaseA);
  let leaseB: Awaited<ReturnType<typeof acquireProcessTreeInspectionLease>> | undefined;
  let b: ReturnType<typeof observeProcessTree> | undefined;
  let c: ReturnType<typeof observeProcessTree> | undefined;
  try {
    await vi.advanceTimersByTimeAsync(0);
    leaseB = await acquireProcessTreeInspectionLease(dependencies);
    hold = 'first';
    b = observeProcessTree(201, leaseB.marker, dependencies, leaseB);
    await vi.advanceTimersByTimeAsync(0);
    old!();
    await vi.advanceTimersByTimeAsync(0);
    if (kind === 'marker') c = observeProcessTree(301, 'third-private-marker', dependencies);
    await vi.advanceTimersByTimeAsync(kind === 'marker' ? 0 : 250);
    const closed = vi.fn();
    const completion = terminateProcessTree(101, () => {}, dependencies, { observation: a, requireConfirmedCleanup: true })
      .then(() => closed(undefined), (error: Error) => closed(error));
    // A has received its own successful delivery and immediate cleanup
    // result. B may still legally wait within its independent 5s first read.
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toHaveBeenCalledWith(undefined);
    await completion;
    firstRead!();
    await vi.advanceTimersByTimeAsync(0);
    await expect(terminateProcessTree(201, () => {}, dependencies, { observation: b, requireConfirmedCleanup: true })).resolves.toBeUndefined();
    expect(a.diagnostics).toEqual([]); expect(b.diagnostics).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  } finally {
    a.dispose(); b?.dispose(); c?.dispose();
    await leaseA.release(); await leaseB?.release(); vi.useRealTimers();
  }
});

// A shared table must not cross cleanup requests or authorize signaling a reused PID.
it('takes a fresh scan for a request made after launch and keeps marker ownership independent', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  try {
    const { pending, observe, terminate, kill } = processScans();
    const first = observe(101, 'first-private-marker');
    const second = observe(201, 'second-private-marker');
    await vi.advanceTimersByTimeAsync(2);
    expect(pending).toHaveLength(1);
    pending.shift()!(null, [
      '101 1 101 S first-root node AW_NATIVE_CLI_PROCESS_MARKER=first-private-marker',
      '201 1 201 S second-root node AW_NATIVE_CLI_PROCESS_MARKER=second-private-marker',
    ].join('\n'));
    await vi.advanceTimersByTimeAsync(0);

    const firstCleanup = terminate(first);
    await vi.advanceTimersByTimeAsync(2);
    expect(pending).toHaveLength(1);
    const secondCleanup = terminate(second);
    await vi.advanceTimersByTimeAsync(2);
    expect(pending).toHaveLength(2);

    const firstScan = [
      '101 1 101 S reused-root unrelated',
      '103 1 103 S new-child node AW_NATIVE_CLI_PROCESS_MARKER=first-private-marker',
      '201 1 201 S second-root node AW_NATIVE_CLI_PROCESS_MARKER=second-private-marker',
      '301 1 301 S other-root unrelated',
    ].join('\n');
    pending.shift()!(null, firstScan);
    await vi.advanceTimersByTimeAsync(0);
    expect(kill.mock.calls).toEqual([[103, 'SIGTERM']]);

    pending.shift()!(null, '301 1 301 S other-root unrelated');
    await expect(secondCleanup).resolves.toBeUndefined();

    await vi.advanceTimersByTimeAsync(252);
    pending.shift()!(null, '301 1 301 S other-root unrelated');
    await vi.advanceTimersByTimeAsync(52);
    pending.shift()!(null, '301 1 301 S other-root unrelated');
    await expect(firstCleanup).resolves.toBeUndefined();
    expect(kill.mock.calls).toEqual([[103, 'SIGTERM']]);
  } finally {
    vi.useRealTimers();
  }
});

// Sharing the process must not move a short deadline or make a longer request fail with it.
it('lets a later member finish after the earlier member’s inspection deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  try {
    const { pending, kill, observe, terminate } = processScans();
    const first = observe(101, 'first-private-marker');
    const second = observe(201, 'second-private-marker');
    await vi.advanceTimersByTimeAsync(2);
    expect(pending).toHaveLength(1);
    pending.shift()!(null, '');
    await vi.advanceTimersByTimeAsync(0);

    const firstCleanup = terminate(first).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1);
    const secondCleanup = terminate(second);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(pending).toHaveLength(1);
    await expect(firstCleanup).resolves.toMatchObject({
      message: expect.stringContaining('reason=deadline-exceeded'),
    });
    pending.shift()!(null, '101 1 101 S first-root node AW_NATIVE_CLI_PROCESS_MARKER=first-private-marker');
    await expect(secondCleanup).resolves.toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
    expect(JSON.stringify(first.diagnostics)).not.toContain('first-private-marker');
  } finally {
    vi.useRealTimers();
  }
});

// Denied process-table access must never be mistaken for an empty, verified table.
it('fails closed for both cleanup requests when a shared scan is denied', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  try {
    const { pending, kill, observe, terminate } = processScans();
    const observations = [observe(101, 'first-private-marker'), observe(201, 'second-private-marker')];
    const cleanups = Promise.allSettled(observations.map(terminate));
    await vi.advanceTimersByTimeAsync(2);
    expect(pending).toHaveLength(1);
    pending.shift()!(Object.assign(new Error('private process table output'), { code: 'EACCES' }), '');
    for (const result of await cleanups) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { message: expect.stringContaining('code=EACCES') },
      });
    }
    expect(kill).not.toHaveBeenCalled();
    for (const observation of observations) {
      expect(JSON.stringify(observation.diagnostics)).not.toContain('private process table output');
    }
  } finally {
    vi.useRealTimers();
  }
});

function linuxStat(pid: number, start: number, end: number, state = 'S'): string {
  const fields = Array<string>(50).fill('0');
  fields[0] = state; fields[1] = '1'; fields[2] = String(pid);
  fields[17] = '2';
  fields[19] = String(pid + 100); fields[47] = String(start); fields[48] = String(end);
  return `${pid} (odd ) name\n) ${fields.join(' ')}\n`;
}

it.skipIf(process.platform !== 'linux')('agrees on procfs evidence and failures across sync and async reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aw-marker-io-'));
  const marker = 'fixture';
  const entry = 'AW_MARKER=fixture\0';
  const split = 'PADDING=' + 'x'.repeat(16_370) + '\0' + entry;
  const scan = (mode: 'sync' | 'async', max = 65_536, signal = AbortSignal.timeout(2_000)) =>
    linux.readLinuxMarkerScan('AW_MARKER', new Set([marker]), signal, max, root, undefined, mode);
  const row = async (offset: number, value: string, start = 100, size = value.length, state = 'S') => {
    const pid = process.pid + offset;
    const dir = join(root, String(pid));
    await mkdir(dir);
    await writeFile(join(dir, 'stat'), linuxStat(pid, start, start + size, state));
    await writeFile(join(dir, 'environ'), value);
    return pid;
  };
  try {
    const marked = await row(0, split);
    const partial = await row(1, entry, 100, entry.length + 1);
    const redacted = await row(2, '', 0);
    const zeroStart = await row(3, entry, 0);
    await row(4, 'X=' + entry);
    await row(5, '');
    const malformed = await row(6, entry.slice(0, -1));
    const sleeping = await row(7, entry, 100, entry.length, 'D');
    const result = await scan('sync');
    expect(result).toEqual(await scan('async'));
    expect(result.markerPidsByValue.get(marker)).toEqual(new Set([marked, sleeping]));
    expect(result.unreadablePids).toEqual(new Set([partial, redacted, zeroStart, malformed]));
    for (const mode of ['sync', 'async'] as const) {
      await expect(scan(mode, 16_384)).rejects.toMatchObject({ code: 'PROCFS_BYTE_LIMIT' });
      await expect(scan(mode, 1, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    }
    await writeFile(join(root, String(marked), 'stat'), 'incomplete');
    for (const mode of ['sync', 'async'] as const) {
      await expect(scan(mode)).rejects.toMatchObject({ code: 'PROCFS_INVALID_IDENTITY' });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== 'linux')('reads the real procfs observer without yielding for a scoped scan', async () => {
  const scan = (mode: 'auto' | 'sync' | 'async') => linux.readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
    AbortSignal.timeout(2_000), 16 * 1024 * 1024, '/proc', new Set([process.pid]), mode);
  let yielded = false;
  const turn = setImmediate(() => { yielded = true; });
  try {
    const automatic = await scan('auto');
    const sync = await scan('sync');
    expect(yielded).toBe(false);
    expect(sync).toEqual(automatic);
    const asynchronous = await scan('async');
    // The main thread can sleep while the worker reads stat.
    expect(asynchronous.table.get(process.pid)?.state).toMatch(/^[RS]$/u);
    expect(asynchronous.table.get(process.pid)).toEqual({
      ...sync.table.get(process.pid), state: asynchronous.table.get(process.pid)?.state,
    });
    expect(asynchronous.markerPidsByValue).toEqual(sync.markerPidsByValue);
    expect(asynchronous.unreadablePids).toEqual(sync.unreadablePids);
  } finally { clearImmediate(turn); }
});

// Linux procfs distinguishes real startup environment entries from argv and
// incomplete reads. A changed image must never inherit the old marker evidence.
it.skipIf(process.platform !== 'linux')('binds exact Linux marker evidence to the process and environment extent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aw-marker-proc-'));
  const name = 'AW_NATIVE_CLI_PROCESS_MARKER';
  const marker = 'fixture-value';
  const entry = Buffer.from(`${name}=${marker}\0`);
  const [partial, redacted, changed, wrong, empty, reparented, malformed] =
    [1, 2, 3, 4, 5, 6, 7].map(offset => process.pid + offset);
  async function row(pid: number, start: number, end: number, bytes?: Buffer) {
    await mkdir(join(root, String(pid)));
    await writeFile(join(root, String(pid), 'stat'), linuxStat(pid, start, end));
    if (bytes !== undefined) await writeFile(join(root, String(pid), 'environ'), bytes);
  }
  try {
    const unrelated = Buffer.from(`OTHER=${name}=${marker}\0`);
    await row(process.pid, 200, 200 + entry.length, entry);
    await row(partial, 200, 202 + entry.length, entry);
    await row(redacted, 0, 0, Buffer.alloc(0));
    await row(changed, 200, 200 + entry.length);
    await row(wrong, 200, 200 + unrelated.length, unrelated);
    await row(empty, 200, 200, Buffer.alloc(0));
    await row(reparented, 200, 200 + entry.length, entry);
    await row(malformed, 200, 199 + entry.length, entry.subarray(0, -1));
    const fifo = join(root, String(changed), 'environ');
    await promisify(execFile)('mkfifo', [fifo]);
    const pending = linux.readLinuxMarkerScan(name, new Set([marker]), AbortSignal.timeout(2_000), 16_384, root);
    // Opening the writer pairs with the reader after its first stat.
    const writer = await open(fifo, 'w');
    try {
      await writeFile(join(root, String(changed), 'stat'), linuxStat(changed, 300, 300 + entry.length));
      await writer.writeFile(entry);
    } finally { await writer.close(); }
    const scan = await pending;
    expect(scan.markerPidsByValue.get(marker)).toEqual(new Set([process.pid, reparented]));
    expect(scan.unreadablePids).toEqual(new Set([partial, redacted, changed, malformed]));
    expect(scan.table.get(wrong)).toMatchObject({ pgid: wrong, startTime: String(wrong + 100), threadCount: 2 });
    expect(scan.table.has(empty)).toBe(true);
    // The synthetic FIFO has completed its controlled lookup. Use regular
    // files for the byte-limit check so the kernel can close the scan promptly.
    await rm(fifo);
    await writeFile(fifo, entry);
    const focused = await linux.readLinuxMarkerScan(name, new Set([marker]), AbortSignal.timeout(2_000),
      entry.length + unrelated.length, root, new Set([process.pid, wrong, malformed + 1]));
    expect(new Set(focused.table.keys())).toEqual(new Set([process.pid, wrong]));
    expect(focused.markerPidsByValue.get(marker)).toEqual(new Set([process.pid]));
    await expect(linux.readLinuxMarkerScan(name, new Set([marker]), AbortSignal.timeout(2_000), 1, root))
      .rejects.toMatchObject({ code: 'PROCFS_BYTE_LIMIT' });
    await expect(linux.readLinuxMarkerScan(name, new Set([marker]), AbortSignal.abort(), 16_384, root))
      .rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function runIsolatedLinuxMarkerScan(script: string): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'aw-marker-scan-'));
  try {
    const ts = await import('typescript');
    const source = await readFile(new URL('../../src/linux-process-marker.ts', import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
    });
    await writeFile(join(root, 'marker.mjs'), outputText);
    const imports = `
      import assert from 'node:assert/strict';
      import { promises as fs } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { readLinuxMarkerScan } from './marker.mjs';
    `;
    await expect(promisify(execFile)(process.execPath, ['--input-type=module', '-e', imports + script], {
      cwd: root, env: {}, timeout: 3_000, killSignal: 'SIGKILL',
    })).resolves.toMatchObject({ stdout: '', stderr: '' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// A partly sampled task that is being reaped can show kernel placeholders.
// Recheck its pinned directory before accepting absence or using its identity.
it.skipIf(process.platform !== 'linux')('preserves Linux marker and PID evidence across a partially reaped stat', async () => {
  await runIsolatedLinuxMarkerScan(String.raw`
    const pid = process.pid + 1;
    const marker = 'fixture-value';
    const name = 'AW_MARKER';
    const environment = Buffer.from(name + '=' + marker + '\0');
    function row(id, exiting = false, startTime = id + 100) {
      const fields = Array(49).fill('0');
      fields[0] = exiting ? 'X' : 'S';
      fields[1] = exiting ? '0' : '1';
      fields[2] = fields[3] = exiting ? '-1' : String(id);
      fields[17] = exiting ? '0' : '1';
      fields[19] = String(startTime);
      fields[47] = '100';
      fields[48] = String(100 + environment.length);
      return id + ' (fixture) ' + fields.join(' ');
    }
    const exiting = row(pid, true);
    const live = row(pid);
    const readFile = fs.readFile;
    const cases = [
      { caseName: 'gone', first: exiting, next: [null], present: false },
      { caseName: 'same identity', first: exiting, next: [live], present: true, marked: true },
      { caseName: 'gone after environment', first: live, next: [exiting, null], present: true, unreadable: true },
      { caseName: 'unresolved', first: exiting, next: [], code: 'PROCFS_INVALID_IDENTITY' },
      { caseName: 'changed identity', first: exiting, next: [row(pid, false, pid + 101)], code: 'PROCFS_IDENTITY_CHANGED' },
      { caseName: 'already rechecked', first: exiting, next: [live, exiting, null], code: 'PROCFS_INVALID_IDENTITY' },
      { caseName: 'empty stat', first: '', next: [], code: 'PROCFS_INVALID_IDENTITY' },
      { caseName: 'partial placeholders', first: exiting.replace(' 0 -1 -1 ', ' 0 -1 0 '), next: [], code: 'PROCFS_INVALID_IDENTITY' },
    ];
    for (const [index, scenario] of cases.entries()) {
      const proc = 'proc-' + index;
      const stat = proc + '/' + pid + '/stat';
      for (const id of [process.pid, pid]) {
        const directory = proc + '/' + id;
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(directory + '/environ', environment);
        await fs.writeFile(directory + '/stat', id === pid ? scenario.first : row(id));
      }
      fs.readFile = async (path, ...args) => {
        const data = await readFile(path, ...args);
        if (typeof data === 'string' && data.startsWith(pid + ' (fixture) ')) {
          const next = scenario.next.shift();
          if (next === null) await fs.unlink(stat);
          else if (next !== undefined) await fs.writeFile(stat, next);
        }
        return data;
      };
      syncBuiltinESMExports();
      const scan = readLinuxMarkerScan(name, new Set([marker]), AbortSignal.timeout(1_000), 16_384, proc);
      if (scenario.code) {
        await assert.rejects(scan, { code: scenario.code }, scenario.caseName);
      } else {
        const evidence = await scan;
        assert.equal(evidence.table.has(pid), scenario.present, scenario.caseName);
        assert.equal(evidence.unreadablePids.has(pid), scenario.unreadable === true, scenario.caseName);
        assert.deepEqual(evidence.markerPidsByValue.get(marker), new Set(scenario.marked
          ? [process.pid, pid] : [process.pid]), scenario.caseName);
      }
    }
  `);
});

// Cancellation after the environment opens must reject the scan without crashing Node.
it.skipIf(process.platform !== 'linux')('survives cancellation while opening a Linux process environment', async () => {
  await runIsolatedLinuxMarkerScan(`
      const row = 'proc/' + process.pid;
      const fields = Array(49).fill('0');
      fields[0] = 'S'; fields[19] = '100';
      await fs.mkdir(row, { recursive: true });
      await fs.writeFile(row + '/stat', process.pid + ' (fixture) ' + fields.join(' '));
      await fs.writeFile(row + '/environ', '');

      const controller = new AbortController();
      const open = fs.open;
      let environment;
      fs.open = async (path, ...args) => {
        const file = await open(path, ...args);
        if (path.endsWith('/environ')) {
          environment = file;
          controller.abort();
        }
        return file;
      };
      syncBuiltinESMExports();

      await assert.rejects(readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
        controller.signal, 1_024, 'proc'), { name: 'AbortError' });
      assert.equal(environment?.fd, -1);
  `);
});

it.skipIf(process.platform !== 'linux')('retains a sleeping procfs identity that exits before its async read', async () => {
  await runIsolatedLinuxMarkerScan(`
    const self = 'proc/' + process.pid;
    await fs.mkdir(self, { recursive: true });
    await fs.writeFile(self + '/stat', await fs.readFile('/proc/self/stat'));
    await fs.writeFile(self + '/environ', await fs.readFile('/proc/self/environ'));
    const row = 'proc/900100';
    await fs.mkdir(row, { recursive: true });
    await fs.writeFile(row + '/stat', ${JSON.stringify(linuxStat(900_100, 100, 103, 'D'))});
    const open = fs.open;
    fs.open = async (path, ...args) => {
      if (path === row) throw Object.assign(new Error('reaped'), { code: 'ENOENT' });
      return open(path, ...args);
    };
    syncBuiltinESMExports();
    const result = await readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
      AbortSignal.timeout(1_000), 16_384, 'proc', undefined, 'sync');
    assert.equal(result.table.get(900100)?.state, 'D');
    assert.equal(result.unreadablePids.has(900100), true);
  `);
});

it.skipIf(process.platform !== 'linux')('rejects a reused sleeping procfs PID and skips async reads for zero-extent D-state tasks', async () => {
  await runIsolatedLinuxMarkerScan(`
    const self = 'proc/' + process.pid;
    await fs.mkdir(self, { recursive: true });
    await fs.writeFile(self + '/stat', await fs.readFile('/proc/self/stat'));
    await fs.writeFile(self + '/environ', await fs.readFile('/proc/self/environ'));
    const kernelD = 'proc/900101';
    await fs.mkdir(kernelD, { recursive: true });
    await fs.writeFile(kernelD + '/stat', ${JSON.stringify(linuxStat(900_101, 0, 0, 'D'))});
    await fs.writeFile(kernelD + '/environ', '');
    const open = fs.open;
    let kernelOpened = false;
    fs.open = async (path, ...args) => {
      if (path === kernelD) kernelOpened = true;
      return open(path, ...args);
    };
    syncBuiltinESMExports();
    const skipped = await readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
      AbortSignal.timeout(1_000), 16_384, 'proc', undefined, 'sync');
    assert.equal(kernelOpened, false);
    assert.equal(skipped.table.get(900101)?.state, 'D');
    assert.equal(skipped.unreadablePids.has(900101), true);

    const reused = 'proc/900102';
    await fs.mkdir(reused, { recursive: true });
    await fs.writeFile(reused + '/stat', ${JSON.stringify(linuxStat(900_102, 100, 103, 'D'))});
    await fs.writeFile(reused + '/environ', 'A=1\\0');
    const replacement = ${JSON.stringify(linuxStat(900_102, 100, 103, 'S').replace(String(900_102 + 100), String(900_102 + 200)))};
    fs.open = async (path, ...args) => {
      if (path === reused) await fs.writeFile(reused + '/stat', replacement);
      return open(path, ...args);
    };
    syncBuiltinESMExports();
    await assert.rejects(readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
      AbortSignal.timeout(1_000), 16_384, 'proc', undefined, 'sync'), { code: 'PROCFS_IDENTITY_CHANGED' });
  `);
});

it.skipIf(process.platform !== 'linux')('yields between 64-PID sync batches and honours mid-scan cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aw-marker-batch-'));
  try {
    for (let i = 0; i < 70; i++) {
      const pid = process.pid + i;
      const dir = join(root, String(pid));
      await mkdir(dir);
      await writeFile(join(dir, 'stat'), linuxStat(pid, 100, 100));
      await writeFile(join(dir, 'environ'), '');
    }
    let yielded = false;
    const probe = setImmediate(() => { yielded = true; });
    try {
      const completed = await linux.readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
        AbortSignal.timeout(2_000), 16_384, root, undefined, 'sync');
      expect(yielded).toBe(true);
      expect(completed.table.size).toBe(70);
    } finally { clearImmediate(probe); }

    const controller = new AbortController();
    setImmediate(() => controller.abort());
    await expect(linux.readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
      controller.signal, 16_384, root, undefined, 'sync')).rejects.toMatchObject({ name: 'AbortError' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== 'linux')('keeps denied procfs environments unreadable without repeating stat', async () => {
  await runIsolatedLinuxMarkerScan(`
    const { default: sync } = await import('node:fs');
    const openSync = sync.openSync;
    const open = fs.open;
    const readFile = fs.readFile;
    let stats = 0;
    fs.readFile = (path, ...args) => {
      if (path.endsWith('/stat')) stats++;
      return readFile(path, ...args);
    };
    for (const code of ['EACCES', 'EPERM']) {
      sync.openSync = (path, ...args) => {
        if (path.endsWith('/stat')) stats++;
        if (path.endsWith('/environ')) throw Object.assign(new Error('denied'), { code });
        return openSync(path, ...args);
      };
      fs.open = async (path, ...args) => {
        if (path.endsWith('/environ')) throw Object.assign(new Error('denied'), { code });
        return open(path, ...args);
      };
      syncBuiltinESMExports();
      for (const mode of ['sync', 'async']) {
        stats = 0;
        const result = await readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
          AbortSignal.timeout(1_000), 16_384, '/proc', new Set([process.pid]), mode);
        assert.equal(result.table.get(process.pid).ppid, process.ppid);
        assert.deepEqual(result.unreadablePids, new Set([process.pid]));
        assert.equal(result.markerPidsByValue.size, 0);
        assert.equal(stats, 1, code);
      }
    }
  `);
});

it.skipIf(process.platform !== 'linux')('closes a blocked procfs environment read on cancellation without a second stat', async () => {
  await runIsolatedLinuxMarkerScan(`
    const { execFileSync } = await import('node:child_process');
    const row = 'proc/' + process.pid;
    await fs.mkdir(row, { recursive: true });
    await fs.writeFile(row + '/stat', await fs.readFile('/proc/self/stat'));
    execFileSync('mkfifo', [row + '/environ']);
    const controller = new AbortController();
    const open = fs.open;
    const readFile = fs.readFile;
    let environment;
    let stats = 0;
    fs.readFile = (path, ...args) => {
      if (path.endsWith('/stat')) stats++;
      return readFile(path, ...args);
    };
    fs.open = async (path, ...args) => {
      const file = await open(path, ...args);
      if (path.endsWith('/environ')) {
        environment = file;
        setImmediate(() => controller.abort());
      }
      return file;
    };
    syncBuiltinESMExports();
    const rejected = assert.rejects(readLinuxMarkerScan('AW_MARKER', new Set(['fixture']),
      controller.signal, 16_384, 'proc'), { name: 'AbortError' });
    const aborted = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
    const writer = await open(row + '/environ', 'w');
    await aborted;
    // FileHandle.close waits for the pending kernel read to finish.
    await writer.close();
    await rejected;
    assert.equal(environment?.fd, -1);
    assert.equal(stats, 1);
  `);
});

// Cleanup may succeed with unreaped zombies only if every member has exited.
it.skipIf(process.platform !== 'linux')('requires complete member and thread evidence to confirm a Linux zombie group', async () => {
  const pgid = 101;
  const zombie = { ppid: 1, pgid, state: 'Z', startTime: '1000', threadCount: 1 };
  const table = new Map([[102, zombie], [201, { ...zombie, pgid: 201, state: 'S' }]]);
  const verifyVisibility = vi.spyOn(linux, 'assertLinuxProcfsProcessVisibility').mockResolvedValue();
  const read = vi.spyOn(linux, 'readLinuxMarkerScan').mockResolvedValue({
    table, markerPidsByValue: new Map(), unreadablePids: new Set(),
  });
  const verifyGroup = () => hasOnlyZombieLinuxProcessGroupMembers(pgid, 1_000);
  try {
    await expect(verifyGroup()).resolves.toBe(true);
    table.set(103, { ...zombie, state: 'S' });
    await expect(verifyGroup()).resolves.toBe(false);
    table.set(103, { ...zombie, threadCount: 2 });
    await expect(verifyGroup()).resolves.toBe(false);
    table.delete(103);
    verifyVisibility.mockRejectedValueOnce(new Error('Process visibility unavailable.'));
    await expect(verifyGroup()).resolves.toBe(false);
    table.delete(102);
    await expect(verifyGroup()).resolves.toBe(false);
  } finally {
    verifyVisibility.mockRestore();
    read.mockRestore();
  }
});

it.skipIf(process.platform !== 'linux')('retains the first unreadable observation and the latest failed cleanup', async () => {
  const observer = process.pid;
  const pid = observer + 1;
  const table = new Map([pid, observer].map(id => [id, { ppid: 1, pgid: id, state: 'S', startTime: String(id) }]));
  const marker = 'unreadable-fixture-marker';
  const read = vi.spyOn(linux, 'readLinuxMarkerScan').mockResolvedValue({
    table, markerPidsByValue: new Map(), unreadablePids: new Set([pid]),
  });
  const kill = vi.fn();
  const observation = observeProcessTree(pid, marker, { kill });
  try {
    await new Promise<Error>(resolve => observation.onFailure(resolve));
    await expect(terminateProcessTree(pid, () => {}, { kill }, { observation, requireConfirmedCleanup: true }))
      .rejects.toThrow('marker could not be read');
    const diagnostics = observation.diagnostics;
    expect(diagnostics.map(({ stage, reason, affectedPids }) => ({ stage, reason, affectedPids }))).toEqual(
      ['observation', 'termination-start'].map(stage => ({ stage, reason: 'process-marker-unreadable', affectedPids: [pid] })),
    );
    const cleanup = diagnostics[1];
    expect(cleanup.snapshotDeadline).toBeGreaterThan(cleanup.snapshotStartedAt!);
    expect(cleanup.queries?.map(query => query.completion)).toEqual(['callback', 'callback']);
    expect(kill).not.toHaveBeenCalled();
    expect(JSON.stringify(diagnostics)).not.toContain(marker);
  } finally {
    observation.dispose();
    read.mockRestore();
  }
});

it.skipIf(process.platform !== 'linux')('withholds an unreadable group and keeps verifying the independently marked survivor', async () => {
  const observer = process.pid;
  const root = observer + 1;
  const child = observer + 2;
  const marker = 'mixed-evidence-marker';
  const table = new Map([observer, root, child].map(pid => [pid, {
    ppid: pid === child ? root : 1, pgid: pid, state: 'S', startTime: String(pid),
  }]));
  const scan = vi.spyOn(linux, 'readLinuxMarkerScan');
  scan.mockResolvedValueOnce({ table, markerPidsByValue: new Map([[marker, new Set([root, child])]]), unreadablePids: new Set() });
  scan.mockResolvedValue({ table, markerPidsByValue: new Map([[marker, new Set([child])]]), unreadablePids: new Set([root]) });
  // Deliberately withhold delivery so the final verification also has to report the surviving child.
  const kill = vi.fn();
  const observation = observeProcessTree(root, marker, { kill });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    await expect(terminateProcessTree(root, () => {}, { kill }, { observation, requireConfirmedCleanup: true }))
      .rejects.toThrow('marker could not be read');
    expect(kill.mock.calls).toEqual([[child, 'SIGTERM'], [child, 'SIGKILL']]);
    expect(observation.diagnostics).toMatchObject([
      { stage: 'termination-start', reason: 'process-marker-unreadable', affectedPids: [root] },
      { stage: 'termination-verification', reason: 'verified-process-still-running', affectedPids: [child] },
    ]);
  } finally {
    observation.dispose();
    scan.mockRestore();
  }
});

it.each(['snapshot', 'confirmation'])('remembers a replacement from a non-strict procfs %s', async source => {
  vi.useFakeTimers();
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  const root = process.pid + 1;
  const child = root + 1;
  const foreign = child + 1;
  const scan = (entries: [number, number, string][], marked: number[], unreadable: number[] = []): linux.LinuxMarkerScan => ({
    table: new Map([[process.pid, process.pid, '10'] as const, ...entries].map(([pid, pgid, startTime]) =>
      [pid, { ppid: 1, pgid, state: 'S', startTime }])),
    markerPidsByValue: new Map([['tree', new Set(marked)]]),
    unreadablePids: new Set(unreadable),
  });
  const read = vi.spyOn(linux, 'readLinuxMarkerScan');
  read.mockResolvedValueOnce(scan([[root, root, '20']], [root]));
  if (source === 'confirmation') read.mockResolvedValueOnce(scan([[root, root, '20']], [], [root]));
  read.mockResolvedValueOnce(scan([[root, root, '40'], [child, child, '30']], [child]));
  read.mockResolvedValue(scan([[foreign, root, '50']], []));
  const kill = vi.fn();
  const observation = observeProcessTree(root, 'tree', { kill });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const cleanup = terminateProcessTree(root, () => {}, { kill }, { observation, requireConfirmedCleanup: true })
      .catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await cleanup).toBeUndefined();
    expect(kill.mock.calls).toEqual([[child, 'SIGTERM']]);
    expect(observation.diagnostics).toEqual([]);
  } finally {
    observation.dispose();
    read.mockRestore();
    platform.mockRestore();
    vi.useRealTimers();
  }
});

it('ignores foreign processes in the reused root PID group after a shared-group leased procfs root', async () => {
  vi.useFakeTimers();
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  const f = await leasedLinuxFixture(false, () => [[101, '10', 99, true]], { enforceProcessMarker: true });
  try {
    expect(f.observation.diagnostics).toEqual([]);
    f.sample(() => [[f.root, '40', f.root, false], [200, '41', f.root, false]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.observation.diagnostics).toEqual([]);
    await expect(f.terminate()).resolves.toBeUndefined();
    expect(f.observation.diagnostics).toEqual([]);
    expect(f.kill).not.toHaveBeenCalled();
  } finally {
    await f.close();
    platform.mockRestore();
    vi.useRealTimers();
  }
});

it.skipIf(process.platform !== 'linux').each(['replaced', 'exited', 'new-group-member', 'unavailable'] as const)(
  'uses the entire latest Linux confirmation for cleanup when a member is %s', async scenario => {
    const observer = process.pid;
    const [root, child, outsider] = [1, 2, 3].map(offset => observer + offset);
    const marker = 'confirmation-fixture-marker';
    const entry = (ppid: number, pgid: number, startTime: string) => ({ ppid, pgid, state: 'S', startTime });
    const initial = new Map([
      [observer, entry(1, 1, '10')], [root, entry(observer, root, '20')], [child, entry(root, root, '30')],
    ]);
    const read = vi.spyOn(linux, 'readLinuxMarkerScan');
    const snapshot = (table: typeof initial, marked: number[], unreadable: number[] = []) => ({
      table, markerPidsByValue: new Map([[marker, new Set(marked)]]), unreadablePids: new Set(unreadable),
    });
    read.mockResolvedValueOnce(snapshot(initial, [root, child]));
    read.mockResolvedValueOnce(snapshot(initial, [child], [root]));
    const changed = new Map(initial);
    if (scenario === 'exited') changed.delete(child);
    if (scenario === 'replaced') changed.set(child, entry(1, root, '40'));
    if (scenario === 'new-group-member') changed.set(outsider, entry(1, root, '50'));
    if (scenario === 'unavailable') read.mockRejectedValue(new Error('unavailable'));
    else read.mockImplementation(async () => scenario === 'new-group-member'
      ? snapshot(new Map(changed), [root, child].filter(pid => changed.has(pid)))
      : snapshot(changed, [], [root]));
    const kill = vi.fn((pid: number) => { changed.delete(pid); });
    const observation = observeProcessTree(root, marker, { kill });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      const cleanup = terminateProcessTree(root, () => {}, { kill }, { observation, requireConfirmedCleanup: true });
      if (scenario === 'new-group-member') {
        await expect(cleanup).rejects.toThrow('unconfirmed ownership');
        expect(kill.mock.calls.map(([pid]) => pid).sort()).toEqual([root, child].sort());
      } else {
        await expect(cleanup).rejects.toThrow();
        expect(kill).not.toHaveBeenCalled();
        expect(observation.diagnostics.at(-1)?.reason).toBe(
          scenario === 'unavailable' ? 'marker-lookup-failed' : 'process-marker-unreadable',
        );
      }
    } finally {
      observation.dispose();
      read.mockRestore();
    }
  },
);

it.skipIf(process.platform !== 'linux').each([
  'detached-unreadable', 'detached-unmarked', 'reused-group-member', 'reused-detached-unreadable',
] as const)(
  'keeps %s relevant after confirmation without granting it a signal', async scenario => {
    const observer = process.pid;
    const root = observer + 1;
    const child = observer + 2;
    const marker = 'changing-child-marker';
    let rootAlive = true;
    let sample = 0;
    const read = vi.spyOn(linux, 'readLinuxMarkerScan').mockImplementation(async () => {
      const phase = sample++;
      const table = new Map([[observer, { ppid: 1, pgid: 1, state: 'S', startTime: '10' }]]);
      const marked = new Set<number>();
      const unreadable = new Set<number>();
      if (rootAlive) {
        table.set(root, { ppid: observer, pgid: root, state: 'S', startTime: '20' });
        (phase === 1 ? unreadable : marked).add(root);
      }
      const sameGroup = scenario === 'reused-group-member';
      const olderMarkedChild = scenario === 'reused-detached-unreadable' && phase === 0;
      if (olderMarkedChild) {
        table.set(child, { ppid: root, pgid: root, state: 'S', startTime: '25' });
        marked.add(child);
      } else if (sameGroup || phase > 0) {
        const replaced = sameGroup && phase >= 2;
        table.set(child, { ppid: rootAlive && !replaced ? root : 1, pgid: sameGroup ? root : child,
          state: 'S', startTime: replaced ? '40' : '30' });
        if (phase < 2) marked.add(child);
        else if (scenario !== 'detached-unmarked' && !sameGroup) unreadable.add(child);
      }
      return { table, markerPidsByValue: new Map([[marker, marked]]), unreadablePids: unreadable };
    });
    const kill = vi.fn((pid: number) => { if (Math.abs(pid) === root) rootAlive = false; });
    const observation = observeProcessTree(root, marker, { kill });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      await expect(terminateProcessTree(root, () => {}, { kill }, { observation, requireConfirmedCleanup: true }))
        .rejects.toThrow();
      expect(kill.mock.calls.length).toBeGreaterThan(0);
      for (const [pid] of kill.mock.calls) {
        expect(scenario === 'reused-group-member' ? pid : Math.abs(pid)).toBe(root);
      }
      const reason = scenario === 'reused-group-member' ? 'initial-group-ownership-unconfirmed'
        : scenario === 'detached-unmarked' ? 'known-process-marker-missing' : 'process-marker-unreadable';
      expect(observation.diagnostics).toMatchObject([
        { stage: 'termination-start', reason, affectedPids: [child] },
        { stage: 'termination-verification', reason, affectedPids: [child] },
      ]);
    } finally {
      observation.dispose();
      read.mockRestore();
    }
  },
);

const invalidIdentity = Object.assign(new Error('Invalid Linux process identity.'), { code: 'PROCFS_INVALID_IDENTITY' });

it.each(['recovers', 'fails again', 'hangs'])('rechecks a full procfs scan once after 50ms when it %s', async outcome => {
  vi.useFakeTimers();
  const scan: linux.LinuxMarkerScan = {
    table: new Map([[process.pid, { ppid: 1, pgid: process.pid, state: 'S', startTime: '10' }]]),
    markerPidsByValue: new Map(), unreadablePids: new Set(),
  };
  const read = vi.spyOn(linux, 'readLinuxMarkerScan').mockRejectedValueOnce(invalidIdentity);
  try {
    if (outcome === 'recovers') read.mockResolvedValue(scan);
    else if (outcome === 'hangs') read.mockImplementation(() => new Promise(() => {}));
    else read.mockRejectedValue(invalidIdentity);
    const pending = queryLinuxMarkers(100, new Set(['marker']));
    await vi.advanceTimersByTimeAsync(49);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(50);
    if (outcome === 'recovers') expect((await pending).output).toEqual(scan);
    else expect(await pending).toMatchObject({
      output: null, failure: outcome === 'hangs' ? { reason: 'deadline-exceeded' }
        : { reason: 'callback-error', code: 'PROCFS_INVALID_IDENTITY' },
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally { read.mockRestore(); vi.useRealTimers(); }
});

it.each([
  ['EIO', 100, undefined], ['PROCFS_BYTE_LIMIT', 100, undefined], ['PROCFS_IDENTITY_CHANGED', 100, undefined],
  ['PROCFS_INVALID_IDENTITY', 100, new Set([process.pid])], ['PROCFS_INVALID_IDENTITY', 50, undefined],
] as const)('does not retry %s with budget %i and selection %j', async (code, budget, selected) => {
  vi.useFakeTimers();
  const read = vi.spyOn(linux, 'readLinuxMarkerScan').mockRejectedValue(Object.assign(new Error(), { code }));
  try {
    const pending = queryLinuxMarkers(budget, new Set(), undefined, false, selected);
    await vi.advanceTimersByTimeAsync(budget);
    expect(await pending).toMatchObject({ output: null, failure: { reason: 'callback-error', code } });
    expect(read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { read.mockRestore(); vi.useRealTimers(); }
});

it('cancels the procfs retry timer immediately when the query timeout fires during the wait', async () => {
  vi.useFakeTimers();
  // Drive the timeout independently of the monotonic clock used for retry admission.
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const read = vi.spyOn(linux, 'readLinuxMarkerScan').mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    throw invalidIdentity;
  });
  try {
    const pending = queryLinuxMarkers(60, new Set());
    await vi.advanceTimersByTimeAsync(30);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(30);
    expect(await pending).toMatchObject({ output: null, failure: { reason: 'deadline-exceeded' } });
    expect(read.mock.calls[0][2].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(read).toHaveBeenCalledOnce();
  } finally { now.mockRestore(); read.mockRestore(); vi.useRealTimers(); }
});

type LeasedRow = [pid: number, tick: string, group: number, marker: boolean | null, state?: string, ppid?: number];
type ReadLeasedRows = (query: 'identity' | 'marker' | 'settled-marker') => LeasedRow[] | Promise<LeasedRow[]>;

async function leasedLinuxFixture(knownChild = false, initialObservation?: ReadLeasedRows,
  enforcement: Pick<ProcessTreeDependencies, 'enforceProcessMarker' | 'enforceCooperativeProcessGroup'> = { enforceProcessMarker: true }) {
  const [root, child, sentinel] = [101, 102, 103];
  const markerName = 'AW_LEASE_FIXTURE';
  const kill = vi.fn<(pid: number, signal: NodeJS.Signals) => void>();
  const confirmation = vi.fn();
  const dependencies: ProcessTreeDependencies = {
    linuxProcessInspection: 'procfs', ...enforcement, markerEnvironmentVariable: markerName,
    kill, onLinuxMarkerIdentityConfirmation: confirmation,
    createSentinel: async () => ({ pid: sentinel, stop: async () => {} }),
  };
  let includeSentinel = true;
  let rows: ReadLeasedRows = () => knownChild
    ? [[root, '10', root, true], [child, '20', child, true]] : [[root, '10', root, true]];
  const visibility = vi.spyOn(linux, 'assertLinuxProcfsProcessVisibility').mockResolvedValue(undefined);
  const read = vi.spyOn(linux, 'readLinuxMarkerScan').mockImplementation(async (name, markers, _signal, _maxBytes, _proc, pids) => {
    if (markers.size) expect(name).toBe(markerName);
    let current = await rows(pids ? 'settled-marker' : markers.size ? 'marker' : 'identity');
    if (includeSentinel) current.push([sentinel, '5', sentinel, true]);
    if (pids) current = current.filter(([pid]) => pids.has(pid));
    return {
      table: new Map(current.map(([pid, startTime, pgid, , state = 'S', ppid = 1]) => [pid, { ppid, pgid, startTime, state }])),
      markerPidsByValue: new Map([...markers].map(marker =>
        [marker, new Set(current.filter(row => row[3] === true).map(row => row[0]))])),
      unreadablePids: new Set(current.filter(row => markers.size && row[3] === null).map(row => row[0])),
    };
  });
  const lease = await acquireProcessTreeInspectionLease(dependencies);
  if (initialObservation) rows = initialObservation;
  const observation = observeProcessTree(root, lease.marker, dependencies, lease);
  await vi.advanceTimersByTimeAsync(0);
  return { root, child, kill, confirmation, observation, dependencies, lease,
    sample: (readRows: typeof rows) => { rows = readRows; },
    loseSentinel: () => { includeSentinel = false; },
    terminate: (requireDescendantsExitedBeforeCompletion = false) => terminateProcessTree(root, () => {}, dependencies, {
      observation, requireConfirmedCleanup: true, requireDescendantsExitedBeforeCompletion,
    }),
    close: async () => { observation.dispose(); read.mockRestore(); visibility.mockRestore(); await lease.release(); },
  };
}

const cooperative = { enforceCooperativeProcessGroup: true };

it.skipIf(process.platform !== 'linux')('limits procfs preflight to the observer and sentinel and requires process visibility', async () => {
  const read = vi.spyOn(linux, 'readLinuxMarkerScan');
  const visibility = vi.spyOn(linux, 'assertLinuxProcfsProcessVisibility');
  const dependencies = { linuxProcessInspection: 'procfs', ...cooperative } as const;
  const stop = vi.fn(async () => {});
  try {
    const lease = await acquireProcessTreeInspectionLease(dependencies);
    try {
      expect(read.mock.calls.map(call => call[5])).toEqual([new Set([process.pid, lease.sentinel.pid])]);
      expect(visibility).toHaveBeenCalledOnce();
    } finally { await lease.release(); }
    visibility.mockRejectedValue(Object.assign(new Error('hidden'), { code: 'EACCES' }));
    await expect(acquireProcessTreeInspectionLease({
      ...dependencies, createSentinel: async () => ({ pid: process.pid + 1, stop }),
    })).rejects.toMatchObject({
      processTreePreflightFailure: { attempts: 2, reason: 'callback-error', code: 'EACCES' },
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
  } finally { read.mockRestore(); visibility.mockRestore(); }
});

function concurrentProcfs() {
  const sentinels = new Map<string, number>();
  const rows = new Map<number, { marker: string; pgid: number }>();
  const kill = vi.fn();
  const visibility = vi.spyOn(linux, 'assertLinuxProcfsProcessVisibility').mockResolvedValue();
  const scan = (markers: ReadonlySet<string>, pids?: ReadonlySet<number>): linux.LinuxMarkerScan => {
    const result: linux.LinuxMarkerScan = { table: new Map(), markerPidsByValue: new Map(), unreadablePids: new Set() };
    const add = (pid: number, pgid: number, marker?: string) => {
      if (pids && !pids.has(pid)) return;
      result.table.set(pid, { ppid: 1, pgid, startTime: String(pid), state: 'S' });
      if (marker && markers.has(marker)) {
        const matches = result.markerPidsByValue.get(marker) ?? new Set<number>();
        matches.add(pid);
        result.markerPidsByValue.set(marker, matches);
      }
    };
    add(process.pid, process.pid);
    for (const [marker, pid] of sentinels) add(pid, pid, marker);
    for (const [pid, row] of rows) add(pid, row.pgid, row.marker);
    return result;
  };
  const read = vi.spyOn(linux, 'readLinuxMarkerScan').mockImplementation(async (_, markers, _signal, _max, _proc, pids) =>
    scan(markers, pids));
  const observers: ReturnType<typeof observeProcessTree>[] = [];
  const acquire = async (pid: number, markerEnvironmentVariable = 'AW_LEASE_FIXTURE') => {
    const dependencies: ProcessTreeDependencies = {
      ...cooperative, linuxProcessInspection: 'procfs', markerEnvironmentVariable, kill,
      createSentinel: async (_, marker) => {
        sentinels.set(marker, pid + 2);
        return { pid: pid + 2, stop: async () => { sentinels.delete(marker); } };
      },
    };
    const lease = await acquireProcessTreeInspectionLease(dependencies);
    return { ...lease, observe() {
      const observation = observeProcessTree(pid, lease.marker, dependencies, lease);
      observers.push(observation);
      return { observation, terminate: () => terminateProcessTree(pid, () => {}, dependencies, {
        observation, requireConfirmedCleanup: true,
      }) };
    } };
  };
  return { acquire, rows, sentinels, scan, read, kill, close() {
    for (const observer of observers) observer.dispose();
    read.mockRestore();
    visibility.mockRestore();
  } };
}

it.skipIf(process.platform !== 'linux')('shares periodic procfs scans without applying an older scan to a late marker', async () => {
  vi.useFakeTimers();
  const f = concurrentProcfs();
  try {
    // Both leases exist before the scan, but only A is subscribed at launch.
    const a = await f.acquire(900_100);
    const b = await f.acquire(900_200);
    f.rows.set(900_100, { marker: a.marker, pgid: 900_100 });
    f.rows.set(900_200, { marker: b.marker, pgid: 900_200 });
    f.rows.set(900_201, { marker: b.marker, pgid: 900_200 });
    const old = Promise.withResolvers<void>();
    f.read.mockClear().mockImplementation(async (_, markers) => {
      const result = f.scan(markers);
      if (markers.has(a.marker)) await old.promise;
      return result;
    });
    const first = a.observe();
    const second = b.observe();
    await vi.advanceTimersByTimeAsync(0);
    const markerScans = () => f.read.mock.calls.map(call => call[1]).filter(markers => markers.size);
    expect(markerScans()).toEqual([new Set([a.marker]), new Set([b.marker])]);
    old.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.observation.diagnostics).toEqual([]);
    expect(second.observation.diagnostics).toEqual([]);
    // Only B's first marker table identifies this reparented child.
    f.rows.set(900_201, { marker: b.marker, pgid: 900_201 });
    await vi.advanceTimersByTimeAsync(250);
    expect(second.observation.diagnostics[0]).toMatchObject({
      stage: 'identity-observation', reason: 'marked-process-group-changed', affectedPids: [900_201],
    });
    expect(first.observation.diagnostics).toEqual([]);
    f.sentinels.delete(a.marker);
    await vi.advanceTimersByTimeAsync(750);
    expect(first.observation.diagnostics[0]?.reason).toBe('inspection-lease-invalid');
    expect(markerScans().slice(2)).toEqual([new Set([a.marker, b.marker])]);
    await a.release();
    await b.release();
  } finally { f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux')('batches procfs termination only by environment variable and before launch', async () => {
  vi.useFakeTimers();
  const f = concurrentProcfs();
  try {
    const leases = await Promise.all([f.acquire(900_100), f.acquire(900_200), f.acquire(900_300, 'AW_OTHER'), f.acquire(900_400)]);
    const [a, b, c, d] = leases.map(lease => lease.observe());
    await vi.advanceTimersByTimeAsync(0);
    const pending = Promise.withResolvers<void>();
    f.read.mockClear().mockImplementation(async (_, markers) => {
      await pending.promise;
      return f.scan(markers);
    });
    const cleanups = [a.terminate(), b.terminate(), c.terminate()];
    await vi.advanceTimersByTimeAsync(0);
    cleanups.push(d.terminate());
    await vi.advanceTimersByTimeAsync(0);
    pending.resolve();
    await Promise.all(cleanups);
    expect(f.kill).not.toHaveBeenCalled();
    expect(f.read.mock.calls.map(([name, markers]) => [name, markers])).toEqual([
      ['AW_LEASE_FIXTURE', new Set([leases[0].marker, leases[1].marker])],
      ['AW_OTHER', new Set([leases[2].marker])],
      ['AW_LEASE_FIXTURE', new Set([leases[3].marker])],
    ]);
    await Promise.all(leases.map(lease => lease.release()));
  } finally { f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux').each(['identity', 'marker'] as const)(
  'retains the initial procfs identity departure when %s returns first', async first => {
    vi.useFakeTimers();
    const f = await leasedLinuxFixture(false, async query => {
      await new Promise(resolve => setTimeout(resolve, first === query ? 5 : 30));
      return [[101, '10', 101, true], [102, '20', query === 'identity' ? 102 : 101, true]];
    }, cooperative);
    try {
      await vi.advanceTimersByTimeAsync(5);
      expect(f.observation.diagnostics).toEqual([]);
      f.sample(() => []);
      const cleanup = f.terminate().catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(25);
      expect(await cleanup).toBeInstanceOf(Error);
      expect(f.observation.diagnostics[0]).toMatchObject({
        stage: 'identity-observation', reason: 'marked-process-group-changed', affectedPids: [f.child],
        processes: expect.arrayContaining([expect.objectContaining({ pid: f.child, markerMatches: null })]),
      });
      expect(f.kill).not.toHaveBeenCalled();
    } finally { await f.close(); vi.useRealTimers(); }
  },
);

it.skipIf(process.platform !== 'linux')('retains a departure in the full procfs identity recheck before partial recovery', async () => {
  vi.useFakeTimers();
  let identities = 0;
  const f = await leasedLinuxFixture(false, query => {
    if (query === 'settled-marker') return [];
    const departed = query === 'identity' && ++identities === 2;
    return [[101, '10', 101, true], [102, '20', departed ? 102 : 101, true], [104, '21', 101, null]];
  }, cooperative);
  try {
    await vi.advanceTimersByTimeAsync(50);
    expect(f.confirmation).toHaveBeenCalledWith(expect.objectContaining({ pid: 104, result: 'present' }));
    f.sample(() => []);
    await expect(f.terminate()).rejects.toThrow('left its initial process group');
    expect(f.observation.diagnostics[0]).toMatchObject({
      stage: 'identity-observation', reason: 'marked-process-group-changed', affectedPids: [f.child],
      processes: expect.arrayContaining([expect.objectContaining({ pid: f.child, pgid: f.child, markerMatches: null })]),
    });
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux').each(['recheck', 'initial', 'periodic'] as const)(
  'checks procfs identity departures after an unreadable root exits (%s)', async mode => {
    vi.useFakeTimers();
    let identities = 0;
    const f = await leasedLinuxFixture(false, query => {
      if (query === 'settled-marker') return [];
      if (query === 'marker') return [[101, '10', 101, null], [102, '20', 101, true]];
      const count = ++identities;
      if (mode === 'initial') return [[101, '10', 101, null], [102, '20', count === 1 ? 102 : 101, true]];
      if (count === 1) return [[101, '10', 101, null], [102, '20', 101, true]];
      return [[102, '20', mode === 'recheck' ? 102 : 101, true]];
    }, cooperative);
    try {
      await vi.advanceTimersByTimeAsync(50);
      if (mode === 'periodic') {
        f.sample(() => [[f.child, '20', f.child, true]]);
        await vi.advanceTimersByTimeAsync(250);
      }
      f.sample(() => []);
      await expect(f.terminate()).rejects.toThrow('left its initial process group');
      expect(f.observation.diagnostics[0]).toMatchObject({
        stage: 'identity-observation', reason: 'marked-process-group-changed', affectedPids: [f.child],
      });
      expect(f.observation.diagnostics[0].rootPgidMode).toBeUndefined();
      expect(f.kill).not.toHaveBeenCalled();
    } finally { await f.close(); vi.useRealTimers(); }
  },
);

it.skipIf(process.platform !== 'linux').each(['identity', 'marker'] as const)(
  'keeps checking procfs departures after root reuse on the %s table', async kind => {
    vi.useFakeTimers();
    const f = await leasedLinuxFixture(false, () => [[101, '10', 101, true], [102, '20', 101, true]], cooperative);
    try {
      const foreign: LeasedRow[] = [[f.root, '40', f.root, false], [104, '41', f.root, false, 'S', f.root]];
      f.sample(query => query === kind ? [...foreign, [f.child, '20', f.child, true]] : []);
      await vi.advanceTimersByTimeAsync(kind === 'identity' ? 250 : 1_000);
      f.sample(() => [...foreign]);
      await expect(f.terminate()).rejects.toThrow('left its initial process group');
      expect(f.observation.diagnostics[0]).toMatchObject({
        stage: kind === 'identity' ? 'identity-observation' : 'observation',
        rootPgidMode: 'reused', rootPgid: f.root, reason: 'marked-process-group-changed', affectedPids: [f.child],
      });
      expect(f.kill).not.toHaveBeenCalled();
    } finally { await f.close(); vi.useRealTimers(); }
  },
);

it.skipIf(process.platform !== 'linux')('rejects completion when a previously marked procfs child exits during an unreadable recheck', async () => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture(false, () => [[101, '10', 101, true], [102, '20', 101, true, 'S', 101]], cooperative);
  try {
    let scans = 0;
    f.sample(() => ++scans === 1 ? [[f.child, '20', f.root, null]] : []);
    await expect(f.terminate(true)).rejects.toThrow('descendants must exit before completion');
    expect(f.observation.diagnostics[0]).toMatchObject({
      stage: 'termination-start', reason: 'live-descendants-before-completion', affectedPids: [f.child],
      processes: expect.arrayContaining([expect.objectContaining({ pid: f.child, startTime: '20', markerMatches: null })]),
    });
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it('rejects non-Linux procfs inspection before starting a sentinel', async () => {
  const createSentinel = vi.fn();
  await expect(acquireProcessTreeInspectionLease({
    platform: 'darwin', linuxProcessInspection: 'procfs', ...cooperative, createSentinel,
  })).rejects.toThrow('native leased marker observation');
  expect(createSentinel).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== 'linux')('binds cooperative procfs inspection to native execution and the exact lease', async () => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture(false, undefined, cooperative);
  try {
    expect(f.observation.diagnostics).toEqual([]);
    for (const override of [
      { enforceCooperativeProcessGroup: false, enforceProcessMarker: false },
      { execFile: vi.fn() }, { posixSamplerExecFile: vi.fn() }, { platform: 'darwin' },
    ] as const) {
      const invalid = { ...f.dependencies, ...override };
      await expect(acquireProcessTreeInspectionLease(invalid)).rejects.toThrow('native leased marker observation');
      expect(() => observeProcessTree(f.root, f.lease.marker, invalid, f.lease)).toThrow('lease is incompatible');
    }
    expect(() => observeProcessTree(f.root, f.lease.marker, f.dependencies)).toThrow('lease is incompatible');
    expect(() => observeProcessTree(f.root, 'wrong', f.dependencies, f.lease)).toThrow('lease is incompatible');
    expect(() => observeProcessTree(f.root, f.lease.marker, {
      ...f.dependencies, markerEnvironmentVariable: 'OTHER',
    }, f.lease)).toThrow('lease is incompatible');
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux').each([
  ['shared root', 'root-process-group-changed', 101, 'shared'],
  ['detached child', 'marked-process-group-changed', 102, 'owned'],
  ['root in exec', 'marked-process-group-changed', 102, undefined],
  ['exited root', 'marked-process-group-changed', 102, 'missing'],
] as const)('retains a cooperative procfs departure before replacing the first table (%s)', async (scenario, reason, pid, mode) => {
  vi.useFakeTimers();
  let scans = 0;
  const f = await leasedLinuxFixture(false, query => {
    if (query !== 'marker' || ++scans > 1) return [];
    const rows: LeasedRow[] = [[104, '30', 101, null]];
    if (scenario !== 'exited root') rows.push([101, '10', scenario === 'shared root' ? 99 : 101,
      scenario === 'root in exec' ? null : true]);
    if (scenario !== 'shared root') rows.push([102, '20', 102, true]);
    return rows;
  }, cooperative);
  try {
    expect(scans).toBe(2);
    expect(f.observation.diagnostics[0]).toMatchObject({
      stage: 'observation', reason, rootPgidMode: mode, affectedPids: [pid],
      processes: expect.arrayContaining([expect.objectContaining({ pid, markerMatches: true })]),
    });
    await expect(f.terminate()).rejects.toThrow('left its initial process group');
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux').each(['identity', 'invalid sentinel', 'marker loss'])(
  'checks a known cooperative procfs identity on departure (%s)', async scenario => {
    vi.useFakeTimers();
    const f = await leasedLinuxFixture(false, () => [[101, '10', 101, true], [102, '20', 101, true]], cooperative);
    try {
      if (scenario === 'invalid sentinel') f.loseSentinel();
      f.sample(query => [[f.root, '10', f.root, true], [f.child, '20',
        query === 'marker' || scenario === 'identity' ? f.child : f.root, scenario !== 'marker loss']]);
      await vi.advanceTimersByTimeAsync(scenario === 'identity' ? 250 : 1_000);
      expect(f.observation.diagnostics[0]).toMatchObject(scenario === 'invalid sentinel'
        ? { reason: 'inspection-lease-invalid' }
        : { stage: scenario === 'identity' ? 'identity-observation' : 'observation',
            reason: 'marked-process-group-changed', affectedPids: [f.child] });
    } finally { await f.close(); vi.useRealTimers(); }
  },
);

it.skipIf(process.platform !== 'linux').each(['recovers', 'leaves', 'is replaced'])(
  'verifies a cooperative procfs child that %s during exec', async outcome => {
    vi.useFakeTimers();
    let scans = 0;
    const f = await leasedLinuxFixture(false, query => {
      if (query === 'marker') scans++;
      const root: LeasedRow = [101, '10', 101, true];
      if (outcome === 'is replaced' && scans === 2) return [root, [102, '30', 102, true, 'S', 101]];
      if (query === 'settled-marker') return [[102, '20', outcome === 'leaves' ? 102 : 101, true]];
      return [root, [102, '20', 101, null]];
    }, cooperative);
    try {
      expect(scans).toBe(2);
      expect(f.observation.diagnostics).toEqual([]);
      await vi.advanceTimersByTimeAsync(50);
      if (outcome === 'leaves') {
        expect(f.observation.diagnostics[0]).toMatchObject({
          reason: 'marked-process-group-changed', affectedPids: [f.child], rootPgidMode: 'owned',
          processes: expect.arrayContaining([
            expect.objectContaining({ pid: f.root, present: null }),
            expect.objectContaining({ pid: f.child, pgid: f.child, markerMatches: true }),
          ]),
        });
      } else {
        expect(f.observation.diagnostics).toEqual([]);
        f.sample(() => []);
        await expect(f.terminate(true)).resolves.toBeUndefined();
      }
    } finally { await f.close(); vi.useRealTimers(); }
  },
);

it.skipIf(process.platform !== 'linux')('does not infer a missing root from a partial cooperative procfs scan', async () => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture(false, query => query === 'marker'
    ? [[101, '10', 101, null], [102, '20', 101, null]]
    : [[102, '20', 101, query === 'settled-marker']], cooperative);
  try {
    await vi.advanceTimersByTimeAsync(50);
    expect(f.observation.diagnostics).toEqual([]);
    f.loseSentinel();
    f.sample(() => []);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.observation.diagnostics[0]).toMatchObject({ reason: 'inspection-lease-invalid', rootPgidMode: undefined });
  } finally { await f.close(); vi.useRealTimers(); }
});

// Independent identity and marker queries can finish in either order. Cleanup
// must wait for both and retain the marker error even when its own scan succeeds.
it.skipIf(process.platform !== 'linux').each(['marker', 'identity'] as const)(
  'retains the first procfs marker query failure when %s returns first', async first => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const f = await leasedLinuxFixture(false, async query => {
      await new Promise(resolve => setTimeout(resolve, first === query ? 5 : 30));
      if (query === 'marker') throw Object.assign(new Error('private query failure'), { code: 'EIO' });
      return [[101, '10', 101, true]];
    });
    try {
      const listener = vi.fn();
      f.observation.onFailure(listener);
      await vi.advanceTimersByTimeAsync(5);
      expect(listener).toHaveBeenCalledTimes(first === 'marker' ? 1 : 0);
      f.sample(() => []);
      const result = f.terminate().then(() => undefined, (error: Error) => error);
      await vi.advanceTimersByTimeAsync(25);
      expect((await result)?.message).toContain('code=EIO');
      expect(listener).toHaveBeenCalledTimes(1);
      expect(f.observation.diagnostics).toMatchObject([
        {
          stage: 'observation', reason: 'marker-lookup-failed', markerLookupSucceeded: false,
          snapshotStartedAt: startedAt, snapshotDeadline: startedAt + 2_000, markerLookupAttempts: 1,
          lookupFailure: { reason: 'callback-error', code: 'EIO' },
          queries: expect.arrayContaining([expect.objectContaining({ kind: 'marker', completion: 'callback' })]),
          sentinel: { present: null, identityMatches: null, markerMatches: null },
          processes: [{ pid: f.root, present: null, markerMatches: null }],
        },
        { stage: 'termination-start', markerLookupSucceeded: true },
      ]);
      expect(f.kill).not.toHaveBeenCalled();
    } finally { await f.close(); vi.useRealTimers(); }
  },
);

it.skipIf(process.platform !== 'linux')('ignores foreign group members after the Linux group leader PID is reused', async () => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture();
  try {
    f.sample(() => [[f.root, '40', f.root, false], [104, '41', f.root, false], [105, '42', f.root, null]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.observation.diagnostics).toEqual([]);
    f.sample(() => [[104, '41', f.root, false], [105, '42', f.root, null]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.observation.diagnostics).toEqual([]);
    let markedAlive = true;
    f.sample(() => markedAlive ? [[f.child, '43', f.root, true]] : []);
    f.kill.mockImplementation(pid => { if (pid === f.child) markedAlive = false; });
    const cleanup = f.terminate();
    await vi.advanceTimersByTimeAsync(350);
    await expect(cleanup).resolves.toBeUndefined();
    expect(f.kill.mock.calls).toEqual([[f.child, 'SIGTERM']]);
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux')('retains a negative marker from a short-lived descendant in a separate group', async () => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture(false, query => query === 'identity' ? [] : [
    [101, '10', 101, true], [102, '20', 102, false, 'S', 101],
  ]);
  try {
    f.sample(() => []);
    await expect(f.terminate()).rejects.toThrow('lost its process marker');
    expect(f.observation.diagnostics[0]).toMatchObject({
      stage: 'observation', affectedPids: [f.child], processes: expect.arrayContaining([
        expect.objectContaining({ pid: f.child, ppid: f.root, pgid: f.child, markerMatches: false }),
      ]),
    });
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux').each([
  ['recovers', undefined], ['exits', undefined], ['becomes a zombie', undefined],
  ['loses its marker', 'known-process-marker-missing'], ['is replaced', 'process-marker-unreadable'],
  ['is replaced by a zombie', 'process-marker-unreadable'],
  ['loses its sentinel', 'inspection-lease-invalid'], ['exceeds the deadline', 'marker-lookup-failed'],
] as const)('checks a detached child that %s after two unreadable procfs scans', async (outcome, reason) => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture();
  try {
    const readableAt = Date.now() + 1_025;
    const deadline = Date.now() + 3_000;
    f.sample(query => {
      const rows: LeasedRow[] = [[f.root, '10', f.root, true], [104, '20', 104, true, 'R', f.root]];
      if (Date.now() < readableAt) return [...rows, [f.child, '20', f.child, null, 'R', f.root]];
      if (outcome === 'exceeds the deadline' && query === 'settled-marker') return new Promise(() => {});
      if (outcome === 'loses its sentinel') f.loseSentinel();
      if (outcome === 'exits') return rows;
      const replacement = outcome === 'is replaced' || outcome === 'is replaced by a zombie';
      const zombie = outcome === 'becomes a zombie' || outcome === 'is replaced by a zombie';
      return [...rows, [f.child, replacement ? '21' : '20', f.child, !zombie && outcome !== 'loses its marker',
        zombie ? 'Z' : 'R', f.root]];
    });
    await vi.advanceTimersByTimeAsync(outcome === 'exceeds the deadline' ? 3_000 : 1_100);
    expect(f.confirmation).toHaveBeenCalledWith(expect.objectContaining({ pid: f.child, result: 'present' }));
    if (reason) {
      expect(f.observation.diagnostics[0]).toMatchObject({ stage: 'observation', reason, snapshotDeadline: deadline });
      if (outcome === 'loses its marker') {
        expect(f.observation.diagnostics[0].processes).toEqual(expect.arrayContaining([
          expect.objectContaining({ pid: f.child, startTime: '20', markerMatches: false }),
          expect.objectContaining({ pid: 104, present: null, markerMatches: null }),
        ]));
      }
    } else expect(f.observation.diagnostics).toEqual([]);
    f.sample(() => []);
    if (reason) await expect(f.terminate(true)).rejects.toThrow();
    else await expect(f.terminate(true)).resolves.toBeUndefined();
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux')('keeps a recovered reparented group member relevant after it leaves the group and loses its marker', async () => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture();
  try {
    const readableAt = Date.now() + 1_025;
    const root: LeasedRow = [f.root, '10', f.root, true];
    f.sample(() => [root, [f.child, '20', f.root, Date.now() < readableAt ? null : true, 'R', 1]]);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(f.observation.diagnostics).toEqual([]);
    f.sample(() => [root, [f.child, '20', f.child, false, 'R', 1]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.observation.diagnostics[0]).toMatchObject({
      stage: 'observation', reason: 'known-process-marker-missing', affectedPids: [f.child],
      processes: expect.arrayContaining([
        expect.objectContaining({ pid: f.child, knownStartTime: '20', pgid: f.child, markerMatches: false }),
      ]),
    });
    f.sample(() => [[f.child, '20', f.child, false, 'Z', 1]]);
    await expect(f.terminate(true)).rejects.toThrow('lost its process marker');
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux')('withholds the group signal after the scoped recheck sees a replacement root', async () => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture();
  try {
    const replacementAt = Date.now() + 1_025;
    const member: LeasedRow = [f.child, '20', f.root, true];
    f.sample(() => [member, Date.now() < replacementAt ? [f.root, '10', f.root, null] : [f.root, '30', f.root, true]]);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(f.observation.diagnostics[0]).toMatchObject({ reason: 'process-marker-unreadable', affectedPids: [f.root] });

    // The replacement is gone before cleanup. The independently marked
    // survivor may receive an individual signal, but the group was reused.
    let memberAlive = true;
    f.sample(() => memberAlive ? [member] : []);
    f.kill.mockImplementation(pid => { if (pid === f.child) memberAlive = false; });
    const cleanup = f.terminate().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(350);
    expect(await cleanup).toBeInstanceOf(Error);
    expect(f.kill.mock.calls).toEqual([[f.child, 'SIGTERM']]);
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux').each([
  ['observation', false], ['observation', null], ['termination-start', false], ['termination-start', null],
] as const)('checks a detached child first seen on the second %s table with marker %s', async (stage, marker) => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture();
  try {
    let scans = 0;
    f.sample(query => {
      const detached: LeasedRow = [f.child, '20', f.child, marker, 'S', f.root];
      if (query !== 'marker') return scans === 2 ? [detached] : [];
      const root: LeasedRow = [f.root, '10', f.root, true];
      switch (++scans) {
        case 1: return [root, [104, '30', f.root, null]];
        case 2: return [root, detached];
        default: return [];
      }
    });
    if (stage === 'observation') await vi.advanceTimersByTimeAsync(1_100);
    const cleanup = f.terminate(true).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(350);
    expect(await cleanup).toBeInstanceOf(Error);
    expect(f.observation.diagnostics[0]).toMatchObject({
      stage, reason: marker === false ? 'known-process-marker-missing' : 'process-marker-unreadable',
      affectedPids: [f.child], processes: expect.arrayContaining([
        expect.objectContaining({ pid: f.child, ppid: f.root, pgid: f.child, markerMatches: marker }),
      ]),
    });
    expect(f.kill.mock.calls.every(([pid]) => Math.abs(pid) === f.root)).toBe(true);
    if (stage === 'observation' && marker === null) {
      expect(f.confirmation).toHaveBeenCalledWith(expect.objectContaining({ pid: f.child, result: 'present' }));
    } else expect(f.confirmation).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux').each([true, false])('checks completion before replacing an unreadable table (marked descendant: %s)', async marked => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture();
  try {
    let scans = 0;
    f.sample(() => {
      if (++scans !== 1) return [];
      const rows: LeasedRow[] = [[104, '30', f.root, null]];
      if (marked) rows.push([f.child, '20', f.child, true]);
      return rows;
    });
    if (marked) {
      await expect(f.terminate(true)).rejects.toThrow('descendants must exit before completion');
      expect(f.observation.diagnostics[0]).toMatchObject({
        stage: 'termination-start', reason: 'live-descendants-before-completion', affectedPids: [f.child],
        processes: expect.arrayContaining([expect.objectContaining({ pid: f.child, present: true, markerMatches: true })]),
      });
    } else {
      await expect(f.terminate(true)).resolves.toBeUndefined();
      expect(f.observation.diagnostics).toEqual([]);
    }
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux')('skips procfs signal revalidation when an overlapping observation leaves no targets', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<LeasedRow[]>();
  const f = await leasedLinuxFixture(false, query => query === 'marker' ? pending.promise : [], cooperative);
  try {
    const boundary = vi.fn(() => []);
    f.sample(boundary);
    const cleanup = f.terminate(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(boundary).toHaveBeenCalledOnce();
    pending.resolve([[f.root, '10', f.root, true]]);
    await expect(cleanup).resolves.toBeUndefined();
    expect(boundary).toHaveBeenCalledOnce();
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux')('shares the termination deadline with procfs signal revalidation', async () => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture(false, async query => {
    if (query === 'marker') await new Promise(resolve => setTimeout(resolve, 1_900));
    return [];
  });
  try {
    let scans = 0;
    f.sample(() => ++scans === 1 ? [[f.root, '10', f.root, true]] : new Promise(() => {}));
    const result = f.terminate().catch((error: Error) => error);
    const deadline = Date.now() + 2_000;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toBeInstanceOf(Error);
    expect(f.observation.diagnostics[0]).toMatchObject({
      stage: 'termination-start', snapshotDeadline: deadline,
      lookupFailure: { reason: 'deadline-exceeded' }, queries: [expect.objectContaining({ deadline })],
    });
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

it.skipIf(process.platform !== 'linux')('revalidates group and individual signals after an overlapping observation', async () => {
  vi.useFakeTimers();
  let resolveObservation!: (rows: LeasedRow[]) => void;
  const f = await leasedLinuxFixture(false, query => query === 'identity' ? [] :
    new Promise(resolve => { resolveObservation = resolve; }));
  try {
    const sibling: LeasedRow = [104, '30', f.root, true];
    let scans = 0;
    let siblingAlive = true;
    f.sample(() => {
      const rows: LeasedRow[] = [[f.child, '20', f.root, ++scans === 1]];
      if (siblingAlive) rows.push(sibling);
      return rows;
    });
    f.kill.mockImplementation(pid => { if (pid === sibling[0]) siblingAlive = false; });
    const result = f.terminate().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(scans).toBe(1);
    expect(f.kill).not.toHaveBeenCalled();
    resolveObservation([[f.root, '10', f.root, true], [f.child, '20', f.root, null]]);
    await vi.advanceTimersByTimeAsync(350);
    expect(await result).toBeInstanceOf(Error);
    expect(f.kill.mock.calls).toEqual([[sibling[0], 'SIGTERM']]);
  } finally { await f.close(); vi.useRealTimers(); }
});

// A live candidate can change while its marker is read. Its original identity
// and the sentinel decide which evidence may exempt this one observation.
it.skipIf(process.platform !== 'linux').each([
  'exit', 'zombie', 'initial-negative', 'marker-negative', 'still-unreadable', 'post-identity-absent', 'sentinel-lost',
  'new-unreadable', 'new-exited', 'replacement-unreadable',
] as const)('checks the leased Linux candidate when the confirmation reports %s', async outcome => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture();
  try {
    let markerQueries = 0;
    f.sample(query => {
      const root: LeasedRow = [f.root, '10', f.root, true];
      const child: LeasedRow = [f.child, '20', f.root, null];
      if (query === 'marker') markerQueries++;
      if (markerQueries < 2) {
        return outcome === 'initial-negative' ? [root, child, [104, '30', f.root, false]] : [root, child];
      }
      if (outcome === 'initial-negative') return [root];
      if (outcome === 'exit' || (outcome === 'post-identity-absent' && query === 'identity')) return [root];
      if (outcome === 'sentinel-lost') { f.loseSentinel(); return [root]; }
      if (outcome === 'new-exited' && query === 'identity') return [root];
      if (outcome === 'new-unreadable' || outcome === 'new-exited') return [root, [104, '30', f.root, null]];
      if (outcome === 'replacement-unreadable') return query === 'marker' ? [root, [f.child, '31', f.root, null]] : [root];
      if (outcome === 'marker-negative') child[3] = false;
      if (outcome === 'zombie') child[4] = 'Z';
      return [root, child];
    });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(markerQueries).toBe(2);
    const reasons = f.observation.diagnostics.map(d => d.reason);
    if (outcome === 'initial-negative' || outcome === 'marker-negative') expect(reasons).toEqual(['initial-group-marker-missing']);
    else if (outcome === 'sentinel-lost') expect(reasons).toContain('inspection-lease-invalid');
    else if (['still-unreadable', 'new-unreadable', 'replacement-unreadable'].includes(outcome)) {
      expect(reasons).toEqual(['process-marker-unreadable']);
    }
    else expect(reasons).toEqual([]);
    if (outcome === 'post-identity-absent' || outcome === 'still-unreadable') {
      expect(f.confirmation.mock.calls.map(([event]) => event.result)).toEqual([outcome === 'still-unreadable' ? 'present' : 'absent']);
    } else if (outcome === 'new-unreadable' || outcome === 'new-exited') {
      expect(f.confirmation.mock.calls.map(([event]) => [event.pid, event.startTime, event.result])).toEqual([
        [104, '30', outcome === 'new-unreadable' ? 'present' : 'absent'],
      ]);
    } else expect(f.confirmation).not.toHaveBeenCalled();
    expect(f.kill).not.toHaveBeenCalled();
  } finally { await f.close(); vi.useRealTimers(); }
});

// Rechecking tick 20 cannot authorize tick 30, even with a valid marker.
// The independent escalation stage can discover and clean that newer lifetime.
it.skipIf(process.platform !== 'linux').each([false, true])('claims a replacement only on a fresh Linux cleanup scan (previously known: %s)', async known => {
  vi.useFakeTimers();
  const f = await leasedLinuxFixture(known);
  try {
    let scans = 0;
    let alive = true;
    f.sample(query => {
      expect(query).toBe('marker');
      scans++;
      if (!alive) return [];
      if (scans === 1) return [[f.child, '20', f.root, null]];
      if (scans === 2) return [
        [f.root, '10', f.root, true], [f.child, '30', f.child, true, 'S', f.root],
        [105, '35', 105, false, 'S', f.child],
      ];
      return [[f.child, '30', f.child, true]];
    });
    f.kill.mockImplementation((pid, signal) => {
      if (Math.abs(pid) === f.root) return;
      expect(pid).toBe(f.child);
      expect(signal).toBe('SIGKILL');
      alive = false;
    });
    const cleanup = f.terminate();
    await vi.advanceTimersByTimeAsync(0);
    expect(scans).toBe(2);
    expect(f.kill.mock.calls.map(([pid]) => Math.abs(pid))).toEqual([f.root, f.root]);
    await vi.advanceTimersByTimeAsync(350);
    await cleanup;
    expect(scans).toBe(4);
    expect(f.kill.mock.calls.at(-1)).toEqual([f.child, 'SIGKILL']);
  } finally { await f.close(); vi.useRealTimers(); }
});

// Test Value Gate: Linux procfs lease preflight must recover from one transient
// scan failure (e.g. an unrelated concurrently-reaped process) while still
// failing closed with bounded failure metadata when both attempts fail.
it('retries a transient Linux procfs preflight failure once and reports persistent failure metadata', async () => {
  const sentinelPid = 4242;
  const marker = 'lease-marker';
  const validScan: linux.LinuxMarkerScan = {
    table: new Map([[sentinelPid, { ppid: 1, pgid: sentinelPid, state: 'S', startTime: '100' }]]),
    markerPidsByValue: new Map([[marker, new Set([sentinelPid])]]),
    unreadablePids: new Set(),
  };
  const unreadableScan: linux.LinuxMarkerScan = {
    table: new Map([[sentinelPid, { ppid: 1, pgid: sentinelPid, state: 'S', startTime: '100' }]]),
    markerPidsByValue: new Map(),
    unreadablePids: new Set([sentinelPid]),
  };

  let calls = 0;
  const recoveredFromError = await runLinuxProcfsPreflight(async () => {
    calls += 1;
    if (calls === 1) {
      return { output: null, failure: { reason: 'callback-error', code: 'PROCFS_INVALID_IDENTITY' } };
    }
    return { output: validScan };
  }, 2000, marker, 'AW_MARKER', sentinelPid, 0);
  expect(recoveredFromError).toEqual({ output: validScan, attempts: 2 });
  expect(calls).toBe(2);

  calls = 0;
  const recoveredFromUnreadable = await runLinuxProcfsPreflight(async () => {
    calls += 1;
    return { output: calls === 1 ? unreadableScan : validScan };
  }, 2000, marker, 'AW_MARKER', sentinelPid, 0);
  expect(recoveredFromUnreadable).toEqual({ output: validScan, attempts: 2 });
  expect(calls).toBe(2);

  calls = 0;
  let failure: (Error & { processTreePreflightFailure?: unknown }) | undefined;
  try {
    await runLinuxProcfsPreflight(async () => {
      calls += 1;
      return { output: null, failure: { reason: 'deadline-exceeded' } };
    }, 2000, marker, 'AW_MARKER', sentinelPid, 0);
  } catch (error) {
    failure = error as Error & { processTreePreflightFailure?: unknown };
  }
  expect(failure?.message).toContain('attempts=2, reason=deadline-exceeded');
  expect(failure?.processTreePreflightFailure).toEqual({ attempts: 2, reason: 'deadline-exceeded' });
  expect(calls).toBe(2);
});

it('uses the Darwin inspection and confirmation timeouts during termination while keeping Linux at 2s', async () => {
  vi.useFakeTimers();
  try {
    const start = 'Fri Nov 27 08:05:29 2026';
    const selfRow = `${process.pid} 1 ${process.pid} S ${start}`;
    let alive = true;
    const kill = vi.fn(() => { alive = false; });
    const psBudgets: number[] = [];
    const darwinDeps: ProcessTreeDependencies = {
      platform: 'darwin',
      kill,
      execFile: (command, args, options, callback) => {
        if (command === '/usr/bin/osascript') {
          setTimeout(() => callback(null, JSON.stringify([{ pid: 101, marker: true, errno: 0 }])), 1_200);
          return;
        }
        if (args[0] === 'eww') {
          psBudgets.push(options.timeout);
          const row = alive ? `101 1 101 S ${start} pi\n` : '';
          setTimeout(() => callback(null, `${selfRow} node\n${row}`), 2_200);
          return;
        }
        callback(null, alive ? `${selfRow}\n101 1 101 S ${start}\n` : `${selfRow}\n`);
      },
    };
    const darwinObs = observeProcessTree(101, 'darwin-term-marker', darwinDeps);
    try {
      await vi.advanceTimersByTimeAsync(3_500);
      const darwinDone = terminateProcessTree(101, () => { alive = false; }, darwinDeps, {
        observation: darwinObs, requireConfirmedCleanup: true,
      }).then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await darwinDone).toBeUndefined();
      expect(psBudgets.length).toBeGreaterThanOrEqual(2);
      expect(psBudgets.every(budget => budget === 5_000)).toBe(true);
      expect(darwinObs.diagnostics).toEqual([]);
      expect(kill).toHaveBeenCalled();
    } finally {
      darwinObs.dispose();
    }

    const linuxDeps: ProcessTreeDependencies = {
      platform: 'linux',
      execFile: (_command, args, _options, callback) => {
        if (args[0] === 'eww') setTimeout(() => callback(null, ''), 2_100);
        else callback(null, '');
      },
      kill: vi.fn(),
    };
    const linuxObs = observeProcessTree(201, 'linux-term-marker', linuxDeps);
    try {
      const linuxDone = terminateProcessTree(201, () => {}, linuxDeps, {
        observation: linuxObs, requireConfirmedCleanup: true,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await linuxDone).toBeInstanceOf(Error);
      expect(linuxObs.diagnostics[0]).toMatchObject({
        stage: 'termination-start',
        lookupFailure: { reason: 'deadline-exceeded' },
      });
    } finally {
      linuxObs.dispose();
    }
  } finally {
    vi.useRealTimers();
  }
});
