import { expect, it, vi } from 'vitest';
import { runProviderProcess } from '../../src/process.js';

const request = {
  executable: process.execPath, args: ['-e', ''], cwd: process.cwd(), env: process.env,
  timeoutMs: 60_000, maxBufferBytes: 1024,
};

it.each(['SIGTERM', 'SIGKILL', 'hang'] as const)(
  'keeps the Darwin provider lease until termination finishes (%s)', async (exitOn) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const signals: string[] = [];
    const stop = vi.fn(async () => {});
    let token = '';
    let root: number | undefined;
    let scans = 0;
    try {
      const running = runProviderProcess({ ...request, signal: controller.signal }, {
        onSpawn: ({ pid }) => {
          root = pid;
          controller.abort();
        },
      }, {
        containment: 'verified-observed',
        processTree: {
          platform: 'darwin',
          createSentinel: async (name, value) => {
            token = `${name}=${value}`;
            return { pid: 900010, stop };
          },
          execFile: (_command, args, _options, callback) => {
            const sentinel = '900010 1 900010 S sentinel-start';
            if (!args.includes('eww')) { callback(null, sentinel); return; }
            const marked = `${sentinel} node ${token}`;
            if (!root) { callback(null, marked); return; }
            scans++;
            if (exitOn === 'hang') return;
            const rows = signals.includes(exitOn) ? marked : `${marked}\n${root} 1 ${root} S root-start node ${token}`;
            setTimeout(() => callback(null, rows), 4_600);
          },
          kill: (pid, signal) => { if (pid === root) signals.push(signal); },
        },
      }).catch((error: unknown) => error);
      // Three fresh scans plus TERM grace and KILL settle, or the first ps deadline.
      await vi.advanceTimersByTimeAsync(exitOn === 'hang' ? 4_999 : 14_099);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      if (exitOn === 'hang') {
        expect(await running).toMatchObject({
          name: 'ProviderProcessCleanupError',
          result: { gradingEvidenceAccepted: false },
          processTreeDiagnostics: expect.arrayContaining([expect.objectContaining({
            stage: 'termination-start', lookupFailure: { reason: 'deadline-exceeded' },
          })]),
        });
        expect(signals).toEqual([]);
        expect(scans).toBe(1);
      } else {
        expect(await running).toMatchObject({ cancelled: true, gradingEvidenceAccepted: true });
        expect(signals).toEqual(exitOn === 'SIGTERM' ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
        expect(scans).toBe(3);
      }
      expect(stop).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(['slow', 'hang'] as const)('bounds an observed Darwin cleanup hook (%s)', async (scenario) => {
  vi.useFakeTimers();
  const started = Promise.withResolvers<void>();
  try {
    const running = runProviderProcess(request, {
      terminateProcessTree: () => new Promise((resolve) => {
        started.resolve();
        if (scenario === 'slow') setTimeout(() => resolve({ confirmed: true }), 21_300);
      }),
    }, { containment: 'observed', processTree: { platform: 'darwin' } }).catch((error: unknown) => error);
    await started.promise;
    await vi.advanceTimersByTimeAsync(22_000);
    if (scenario === 'slow') {
      expect(await running).toMatchObject({ exitCode: 0, terminationReason: 'complete' });
    } else {
      expect(await running).toMatchObject({
        name: 'ProviderProcessCleanupError',
        message: expect.stringContaining('terminateProcessTree hook timed out'),
        result: { gradingEvidenceAccepted: false },
      });
    }
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
