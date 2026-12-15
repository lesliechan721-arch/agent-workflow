import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM', 'timeout'] as const)(
  'terminates an ACP process and its descendant on %s and freezes cleanup evidence',
  async (reason) => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-signals-')));
    const trace = path.join(cwd, 'trace');
    await fs.writeFile(
      path.join(cwd, 'suite.json'),
      JSON.stringify({
        schemaVersion: 'aw.eval-suite.v1',
        suite: { id: 'suite' },
        cases: [{ id: 'case', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }] }],
      }),
    );
    await fs.writeFile(
      path.join(cwd, 'plan.json'),
      JSON.stringify({
        schemaVersion: 'aw.eval-plan.v1',
        suite: 'suite.json',
        trials: 1,
        timeoutMs: reason === 'timeout' ? 2000 : 15000,
        variants: [{ id: 'base', subject: { kind: 'none' } }],
        targets: [
          {
            id: 'fake',
            materializationPlatform: 'generic',
            agent: {
              driver: 'acp',
              acpPreset: 'custom',
              acpCommand: [process.execPath, path.resolve('tests/fixtures/acp.mjs'), 'hang', trace],
            },
          },
        ],
      }),
    );
    const runner = spawn(
      process.execPath,
      [path.resolve('dist/bin.js'), 'run', '--plan', 'plan.json', '--out', 'run', '--json'],
      { cwd },
    );
    const exit = once(runner, 'close');
    let output = '';
    runner.stdout.on('data', (chunk) => {
      output += chunk;
    });
    runner.stderr.on('data', (chunk) => {
      output += chunk;
    });
    try {
      await expect
        .poll(async () => Number(await fs.readFile(trace + '.pid', 'utf8').catch(() => '')), { timeout: 8000 })
        .toBeGreaterThan(0);
      const pid = Number(await fs.readFile(trace + '.pid', 'utf8'));
      if (reason !== 'timeout') runner.kill(reason);
      expect((await exit)[0], output).toBe(reason === 'SIGINT' ? 130 : reason === 'SIGTERM' ? 143 : 0);
      const [ref] = JSON.parse(await fs.readFile(path.join(cwd, 'run/trials.json'), 'utf8'));
      const meta = JSON.parse(await fs.readFile(path.join(cwd, 'run', ref.trialPath, 'trial-meta.json'), 'utf8'));
      expect(meta).toMatchObject({ status: 'error', cleanupConfirmed: true });
      expect(meta.diagnostics).toContain(reason === 'timeout' ? 'timeout' : 'interrupted');
      expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      if (runner.exitCode === null && !runner.signalCode) runner.kill('SIGTERM');
      await exit;
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);
