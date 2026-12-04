import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { createIsolatedTestEnv } from '../helpers/test-isolation.js';
import { printPerfSummary } from './perf-metrics.js';
import { probeCliStartupModules } from './workload-probe.js';

const cliEntry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const commands = [
  { name: 'version', args: ['--version', '--json'] },
  { name: 'help', args: ['--help'] },
] as const;
// Both commands loaded 83 workspace modules and 95 file modules on Node
// 22.0.0 and Node 24. Allow five extra modules while keeping forbidden loads at zero.
const budget = { workspaceModules: 88, totalModules: 100 };

it('keeps light CLI commands within the production startup module boundary', async () => {
  expect(existsSync(cliEntry), `Missing built CLI at ${cliEntry}. Run pnpm build first.`).toBe(true);

  const isolation = await createIsolatedTestEnv();
  try {
    const cases = [];
    for (const { name, args } of commands) {
      const { stdout, stderr, fs: _fs, ...report } = await probeCliStartupModules(cliEntry, args, {
        cwd: isolation.layout.fixtureCwd,
        env: isolation.env,
      });
      const command = `aw ${args.join(' ')}`;
      expect(report.exitCode, `${command}\n${stderr}`).toBe(0);
      if (name === 'version') {
        expect(JSON.parse(stdout)).toMatchObject({ command: 'version', status: 'success' });
      } else {
        expect(stdout).toContain('Usage: aw');
      }
      expect.soft(
        report.forbiddenHits,
        `${command} loaded forbidden startup modules:\n${report.forbiddenHits.map(({ subsystem, url }) => `${subsystem} ${url}`).join('\n')}`,
      ).toEqual([]);
      expect.soft(report.workspaceModules, `${command} workspace modules`).toBeLessThanOrEqual(budget.workspaceModules);
      expect.soft(report.totalModules, `${command} total file modules`).toBeLessThanOrEqual(budget.totalModules);
      cases.push(report);
    }
    printPerfSummary({ name: 'cli-startup-module-boundary', cases, budget });
  } finally {
    await isolation.cleanup();
  }
});
