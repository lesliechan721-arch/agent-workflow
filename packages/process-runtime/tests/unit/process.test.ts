import { expect, it, vi } from 'vitest';
import * as linux from '../../src/linux-process-marker.js';
import * as tree from '../../src/process-tree-types.js';
import { runProviderProcess } from '../../src/process.js';

const request = {
  executable: process.execPath, args: ['-e', ''], cwd: process.cwd(), env: process.env,
  timeoutMs: 60_000, maxBufferBytes: 1024,
};

it.each(['execFile', 'posixSamplerExecFile'] as const)('keeps verified Linux providers on ps when %s is injected', async executor => {
  let token = '';
  const read = vi.spyOn(linux, 'readLinuxMarkerScan');
  const ps: typeof tree.defaultExecFile = (_command, args, _options, callback) => {
    callback(null, '900010 1 900010 S sentinel-start' + (args.includes('eww') ? ` node ${token}` : ''));
  };
  // Sampler-only injection leaves preflight and termination on the private executor.
  const privateExec = vi.spyOn(tree, 'defaultExecFile').mockImplementation(ps);
  const injected = vi.fn(ps);
  try {
    const result = await runProviderProcess(request, {}, {
      containment: 'verified-observed',
      processTree: {
        platform: 'linux',
        createSentinel: async (name, value) => {
          token = `${name}=${value}`;
          return { pid: 900010, stop: async () => {} };
        },
        [executor]: injected,
      },
    });
    expect(result).toMatchObject({ exitCode: 0, gradingEvidenceAccepted: true });
    expect(injected.mock.calls.some(([command, args]) => command === 'ps' && args.includes('eww'))).toBe(true);
    expect(privateExec.mock.calls.length > 0).toBe(executor === 'posixSamplerExecFile');
    expect(read).not.toHaveBeenCalled();
  } finally { privateExec.mockRestore(); read.mockRestore(); }
});

it.skipIf(process.platform !== 'linux')('uses native procfs for verified providers and rejects a detached marked child', async () => {
  const read = vi.spyOn(linux, 'readLinuxMarkerScan');
  try {
    const options = { containment: 'verified-observed' } as const;
    await expect(runProviderProcess(request, {}, options)).resolves.toMatchObject({
      exitCode: 0, terminationReason: 'complete', gradingEvidenceAccepted: true,
    });
    expect(read.mock.calls.some(([name, markers]) =>
      name === 'AW_AGENT_SKILL_EVAL_PROCESS_MARKER' && markers.size > 0)).toBe(true);
    const script = `
      require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'],
        { detached: true, stdio: 'ignore' });
    `;
    await expect(runProviderProcess({ ...request, args: ['-e', script], timeoutMs: 8_000 }, {}, options))
      .rejects.toMatchObject({
        name: 'ProviderProcessCleanupError', result: { gradingEvidenceAccepted: false },
        processTreeDiagnostics: expect.arrayContaining([expect.objectContaining({ reason: 'marked-process-group-changed' })]),
      });
  } finally { read.mockRestore(); }
});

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
