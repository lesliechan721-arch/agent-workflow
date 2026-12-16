import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { it } from 'vitest';

const cli = fileURLToPath(new URL('../..', import.meta.url));
const wrapper = path.resolve(cli, '../../scripts/test/run-vitest.mjs');
const vitest = path.dirname(createRequire(import.meta.url).resolve('vitest/package.json'));
const integration = 'tests/integration/runtime.test.ts';

it.each([
  ['vitest.config.ts', integration, '--project', 'integration'],
  ['vitest.integration-shard.config.ts', integration, '--project', 'integration', '--shard=1/1'],
  ['vitest.intent-round-trip-child.config.ts', 'tests/integration/fixtures/intent-round-trip-child.ts'],
  ['vitest.process-lock-child.config.ts', 'tests/integration/fixtures/aw-home-mutation-child.ts'],
  ['vitest.perf.config.ts', 'tests/perf/performance-budget.test.ts', '--project', 'performance'],
  ['vitest.fast.config.ts', 'tests/unit/command-options.test.ts'],
  ['vitest.dist.config.ts', 'tests/dist-contract/runtime.test.ts'],
  ['vitest.smoke.config.ts', 'tests/smoke/runtime.test.ts'],
  ['../agent-skill-eval/vitest.config.ts', 'tests/unit/drivers.test.ts', '--project', 'process-lifecycle'],
])('resolves Windows helpers through the workspace dependency under %s', async (config, fixture, ...args) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-esm-')));
  const runtime = path.join(root, 'packages/process-runtime');
  const modules = path.join(root, 'node_modules');
  const link = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    // Mirror pnpm's workspace link so Vite sees the real dist path outside node_modules.
    await fs.outputJson(path.join(root, 'package.json'), { type: 'module' });
    await fs.copy(path.resolve(cli, '../process-runtime/package.json'), path.join(runtime, 'package.json'));
    await fs.copy(path.resolve(cli, '../process-runtime/dist'), path.join(runtime, 'dist'));
    await fs.ensureDir(path.join(modules, '@lesliechan721'));
    await fs.symlink(runtime, path.join(modules, '@lesliechan721/aw-process-runtime'), link);
    await fs.symlink(vitest, path.join(modules, 'vitest'), link);
    for (const setup of ['test-isolation', 'test-isolation-pure', 'test-isolation-smoke']) {
      await fs.outputFile(path.join(root, 'tests/setup', setup + '.ts'), '');
    }
    await fs.outputFile(path.join(root, fixture), `
      import { rm } from 'node:fs/promises';
      import { expect, it } from 'vitest';
      import { resolveWindowsJobHelperPath } from '@lesliechan721/aw-process-runtime';

      it('resolves the installed executable and rejects a missing file', async () => {
        for (const arch of ['x64', 'arm64']) {
          const options = { platform: 'win32', arch };
          const expected = process.env['EXPECTED_' + arch];
          await expect(resolveWindowsJobHelperPath(options)).resolves.toBe(expected);
          await rm(expected);
          await expect(resolveWindowsJobHelperPath(options)).rejects.toMatchObject({ code: 'nativePackageUnavailable' });
        }
      });
    `);
    const env = { ...process.env };
    for (const arch of ['x64', 'arm64']) {
      const name = '@lesliechan721/aw-windows-job-win32-' + arch;
      const dependency = path.join(runtime, 'node_modules', name);
      const executable = path.join(dependency, 'dist/aw-windows-job.exe');
      await fs.outputJson(path.join(dependency, 'package.json'), {
        name, exports: { './aw-windows-job.exe': './dist/aw-windows-job.exe' },
      });
      await fs.outputFile(executable, 'fixture only, never executed');
      env['EXPECTED_' + arch] = executable;
    }
    await promisify(execFile)(process.execPath, [
      wrapper, 'run', '--config', path.resolve(cli, config), '--no-file-parallelism', ...args,
    ], { cwd: root, env, timeout: 30_000 });
  } finally {
    await fs.remove(root);
  }
}, 45_000);
