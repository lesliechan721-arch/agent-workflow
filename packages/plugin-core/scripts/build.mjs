import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultPackageRoot = path.resolve(scriptDir, '..');

function defaultRunStep(stepArgs, cwd) {
  const result = spawnSync(process.execPath, stepArgs, { cwd, stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

export function buildPluginCore({
  packageRoot = defaultPackageRoot,
  runStep = defaultRunStep,
} = {}) {
  const tscBin = require.resolve('typescript/bin/tsc');
  const steps = [
    [path.join(packageRoot, 'scripts', 'clean-dist.mjs')],
    [path.join(packageRoot, 'scripts', 'generate-manifest-types.mjs'), '--check'],
    [tscBin, '-p', 'tsconfig.json'],
    [path.join(packageRoot, 'scripts', 'generate-schema-validators.mjs')],
    [path.resolve(packageRoot, '..', 'native-runtime', 'scripts', 'embed.mjs'), '.'],
  ];

  for (const stepArgs of steps) {
    const code = runStep(stepArgs, packageRoot);
    if (code !== 0) {
      return code;
    }
  }
  return 0;
}

const currentEntryPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentEntryPath) {
  try {
    process.exitCode = buildPluginCore();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
