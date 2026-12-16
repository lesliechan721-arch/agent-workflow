import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  relativeToRepo,
  runCommand,
} from './common.mjs';
import { packCliBundle } from './pack-cli.mjs';
import { installAndProbe, assertRequiredChecks } from './candidate-smoke.mjs';
import { validateLocalTarballBundle } from './tarball-bundle.mjs';

export { validateLocalTarballBundle };

const usage = 'node scripts/release/install-local-tarball.mjs [<cli-tarball> <eval-tarball> <core-tarball> <windows-x64-tarball> <windows-arm64-tarball>]';
export function parseArgs(argv) {
  const args = [...argv];
  while (args[0] === '--') args.shift();
  if (args.length > 5) throw new Error(`Too many arguments. Usage: ${usage}`);
  return {
    cliTarballArg: args[0],
    evalTarballArg: args[1],
    coreTarballArg: args[2],
    windowsJobTarballArgs: args.slice(3),
  };
}

// Preflight isolated consumers before changing the user's global prefix.
async function verifyLocalInstallation(bundle, version) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-local-check-')));
  try {
    const files = [];
    for (const source of [bundle.cliTarballPath, bundle.evalTarballPath, bundle.coreTarballPath, ...bundle.windowsJobTarballPaths]) {
      const file = `${files.length}.tgz`;
      await fs.copyFile(source, path.join(root, file));
      files.push({ path: file });
    }
    const checks = await installAndProbe(root, { product: 'cli', version, files }, root);
    const failure = checks.find((check) => !check.passed);
    if (failure) throw new Error(`Local installation failed: ${failure.message}`);
    assertRequiredChecks(checks, ['installed-bins', 'esm-imports-and-config-paths', 'text-only-packages',
      process.platform === 'win32' ? 'installed-windows-helper' : 'platform-package-selection']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

export async function installLocalTarball(cliTarballArg, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const evalTarballArg = options.evalTarballArg;
  const coreTarballArg = options.coreTarballArg;
  const windowsJobTarballArgs = options.windowsJobTarballArgs ?? [];
  let bundle;

  if (cliTarballArg || evalTarballArg || coreTarballArg || windowsJobTarballArgs.length) {
    if (!cliTarballArg || !evalTarballArg || !coreTarballArg || windowsJobTarballArgs.length !== 2) {
      throw new Error(
        `Local CLI installation requires all five release tarballs. Usage: ${usage}`,
      );
    }
    bundle = {
      cliTarballPath: path.resolve(cwd, cliTarballArg),
      evalTarballPath: path.resolve(cwd, evalTarballArg),
      coreTarballPath: path.resolve(cwd, coreTarballArg),
      windowsJobTarballPaths: windowsJobTarballArgs.map((entry) => path.resolve(cwd, entry)),
    };
  } else {
    bundle = await (options.packCliBundle ?? packCliBundle)();
  }

  const version = await (options.validateBundle ?? validateLocalTarballBundle)(bundle, options);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform === 'win32' && !['x64', 'arm64'].includes(arch)) throw new Error(`Unsupported Windows architecture ${arch}.`);
  await (options.verifyInstallation ?? verifyLocalInstallation)(bundle, version);
  await (options.runCommand ?? runCommand)('npm', [
    'install',
    '-g',
    '--ignore-scripts',
    ...(platform === 'win32' ? [bundle.windowsJobTarballPaths[['x64', 'arm64'].indexOf(arch)]] : []),
    bundle.coreTarballPath,
    bundle.evalTarballPath,
    bundle.cliTarballPath,
  ]);
  return bundle;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const {
      cliTarballArg,
      evalTarballArg,
      coreTarballArg,
      windowsJobTarballArgs,
    } = parseArgs(argv);
    const bundle = await installLocalTarball(cliTarballArg, {
      evalTarballArg,
      coreTarballArg,
      windowsJobTarballArgs,
    });
    console.log(`Installed Eval tarball globally: ${relativeToRepo(bundle.evalTarballPath)}`);
    console.log(`Installed plugin core tarball globally: ${relativeToRepo(bundle.coreTarballPath)}`);
    console.log(`Installed CLI tarball globally: ${relativeToRepo(bundle.cliTarballPath)}`);
    return bundle;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

const currentEntryPath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;

if (invokedPath === currentEntryPath) {
  await main();
}
