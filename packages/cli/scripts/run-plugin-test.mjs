import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePluginTestArgs, PLUGIN_TEST_USAGE } from './plugin-test-args.mjs';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(scriptDir, '..');

async function loadPlatformTargets(cwd) {
  try {
    const schemaPath = path.resolve(cwd, '..', 'plugin-core', 'schemas', 'plugin-manifest-v4.json');
    const schema = JSON.parse(await readFile(schemaPath, 'utf8'));
    const targets = schema?.properties?.platforms?.items?.enum;
    return Array.isArray(targets) && targets.every((target) => typeof target === 'string') ? targets : undefined;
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
  const resolvedPlatformTargets = platformTargets ?? await loadPlatformTargets(cwd);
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
    [path.resolve(cwd, '..', 'plugin-core', 'scripts', 'build.mjs')],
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
