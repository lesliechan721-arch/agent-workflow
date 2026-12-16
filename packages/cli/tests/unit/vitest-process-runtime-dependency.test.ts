import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';
import fs from 'fs-extra';
import { expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../..', import.meta.url));
const wrapper = path.resolve(cli, '../../scripts/test/run-vitest.mjs');
const vitest = path.dirname(createRequire(import.meta.url).resolve('vitest/package.json'));
const integration = 'tests/integration/runtime.test.ts';

const configurations: [string, string, ...string[]][] = [
  ['vitest.config.ts', integration, '--project', 'integration'],
  ['vitest.integration-shard.config.ts', integration, '--project', 'integration', '--shard=1/1'],
  ['vitest.intent-round-trip-child.config.ts', 'tests/integration/fixtures/intent-round-trip-child.ts'],
  ['vitest.process-lock-child.config.ts', 'tests/integration/fixtures/aw-home-mutation-child.ts'],
  ['vitest.perf.config.ts', 'tests/perf/performance-budget.test.ts', '--project', 'performance'],
  ['vitest.fast.config.ts', 'tests/unit/command-options.test.ts'],
  ['vitest.dist.config.ts', 'tests/dist-contract/runtime.test.ts'],
  ['vitest.smoke.config.ts', 'tests/smoke/runtime.test.ts'],
  ['../agent-skill-eval/vitest.config.ts', 'tests/unit/drivers.test.ts', '--project', 'process-lifecycle'],
  ['../agent-skill-eval/vitest.dist.config.ts', 'tests/dist-contract/runtime.test.ts'],
];

it('exercises every CLI and Eval Vitest configuration', async () => {
  const discovered = [];
  for (const directory of ['', '../agent-skill-eval/']) {
    for (const name of await readDirectoryNames(path.resolve(cli, directory))) {
      if (/^vitest.*\.config\..*$/u.test(name)) discovered.push(directory + name);
    }
  }
  expect(configurations.map(([config]) => config).sort()).toEqual(discovered.sort());
});

it.each(configurations)('resolves Windows helpers under %s', async (config, fixture, ...args) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-esm-')));
  const runtime = path.join(root, 'packages/process-runtime');
  const modules = path.join(root, 'node_modules');
  const link = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    // Mirror pnpm's workspace link so Vite sees the real dist path outside node_modules.
    await fs.outputJson(path.join(root, 'package.json'), { type: 'module' });
    await fs.copy(path.resolve(cli, '../process-runtime/package.json'), path.join(runtime, 'package.json'));
    await fs.copy(path.resolve(cli, '../process-runtime/dist'), path.join(runtime, 'dist'));
    const embedded = config.endsWith('vitest.dist.config.ts');
    if (embedded) {
      await fs.copy(path.resolve(cli, path.dirname(config), 'dist/process-runtime'), path.join(root, 'dist/process-runtime'));
    }
    // Use a separate dependency context because Node caches package exports.
    const invalid = path.join(root, 'invalid');
    await fs.copy(path.join(runtime, 'dist/windows-job.js'), path.join(invalid, 'dist/process-runtime/windows-job.js'));
    await fs.outputJson(path.join(invalid, 'node_modules/@lesliechan721/aw-windows-job-win32-x64/package.json'), {
      exports: { './aw-windows-job.exe': './bad%2Fpath' },
    });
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
      import { resolveWindowsJobHelperPath as resolveInvalid } from '/invalid/dist/process-runtime/windows-job.js';
      ${embedded ? "import { resolveWindowsJobHelperPath as resolveEmbedded } from '../../dist/process-runtime/index.js';" : ''}

      it('propagates an invalid ESM target without suggesting reinstall', async () => {
        await expect(resolveInvalid({ platform: 'win32', arch: 'x64' })).rejects.toMatchObject({
          name: 'TypeError', code: 'ERR_INVALID_MODULE_SPECIFIER',
        });
      });

      it.each([
        ['workspace', resolveWindowsJobHelperPath],
        ${embedded ? "['embedded', resolveEmbedded]," : ''}
      ])('resolves the installed executable and rejects a missing file (%s)', async (layout, resolve) => {
        for (const arch of ['x64', 'arm64']) {
          const options = { platform: 'win32', arch };
          const expected = process.env[layout + '_' + arch];
          await expect(resolve(options)).resolves.toBe(expected);
          await rm(expected);
          await expect(resolve(options)).rejects.toMatchObject({
            code: 'nativePackageUnavailable',
            cause: { code: 'ENOENT' },
            message: /Reinstall .*optional dependencies/u,
          });
        }
      });
    `);
    const env = { ...process.env };
    const layouts = { workspace: runtime, ...(embedded ? { embedded: root } : {}) };
    for (const [layout, owner] of Object.entries(layouts)) {
      for (const arch of ['x64', 'arm64']) {
        const name = '@lesliechan721/aw-windows-job-win32-' + arch;
        const dependency = path.join(owner, 'node_modules', name);
        const executable = path.join(dependency, 'dist/aw-windows-job.exe');
        await fs.outputJson(path.join(dependency, 'package.json'), {
          name, exports: { './aw-windows-job.exe': './dist/aw-windows-job.exe' },
        });
        await fs.outputFile(executable, 'fixture only, never executed');
        env[layout + '_' + arch] = executable;
      }
    }
    await promisify(execFile)(process.execPath, [
      wrapper, 'run', '--config', path.resolve(cli, config), '--no-file-parallelism', ...args,
    ], { cwd: root, env, timeout: 30_000 });
  } finally {
    await fs.remove(root);
  }
}, 45_000);
