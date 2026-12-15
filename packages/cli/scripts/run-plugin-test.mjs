import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePluginTestArgs, PLUGIN_TEST_USAGE } from './plugin-test-args.mjs';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(scriptDir, '..');

async function loadPlatformTargets() {
  try {
    const manifest = await import('@lesliechan721/aw-plugin-core/manifest');
    return Array.isArray(manifest.PLATFORM_TARGETS) ? manifest.PLATFORM_TARGETS : undefined;
  } catch {
    return undefined;
  }
}

function defaultRunStep(stepArgs, cwd) {
  const result = spawnSync(process.execPath, stepArgs, { cwd, stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

export async function runPluginTestCli(args, {
  cwd = cliRoot,
  platformTargets,
  runStep = defaultRunStep,
  stdout = (text) => process.stdout.write(`${text}\n`),
  stderr = (text) => process.stderr.write(`${text}\n`),
} = {}) {
  const resolvedPlatformTargets = platformTargets ?? await loadPlatformTargets();
  try {
    const parsed = parsePluginTestArgs(args, { platformTargets: resolvedPlatformTargets });
    if (parsed.help) {
      stdout(PLUGIN_TEST_USAGE);
      return 0;
    }
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const tscBin = require.resolve('typescript/bin/tsc');
  const steps = [
    [tscBin, '-p', path.resolve(cwd, '..', 'process-runtime', 'tsconfig.json')],
    [tscBin, '-p', 'tsconfig.json'],
    [path.join(cwd, 'scripts', 'copy-dev-guides.mjs')],
    [path.resolve(cwd, '..', 'native-runtime', 'scripts', 'embed.mjs'), '.'],
    [path.resolve(cwd, '..', 'process-runtime', 'scripts', 'embed.mjs'), '.'],
    [path.join(cwd, 'dist', 'scripts', 'test-plugin-scripts.js'), ...args],
  ];

  for (const stepArgs of steps) {
    const code = runStep(stepArgs, cwd);
    if (code !== 0) {
      return code;
    }
  }
  return 0;
}

const currentEntryPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentEntryPath) {
  runPluginTestCli(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
