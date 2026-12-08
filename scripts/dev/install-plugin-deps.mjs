import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const allowedFlags = new Set(['--offline', '--prefer-offline', '--dry-run', '--help']);
const excludedDirectories = new Set(['node_modules', '.git']);
const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function isWithin(directory, target) {
  const relative = path.relative(directory, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function discoverPackageRoots() {
  const pluginsDir = path.join(realpathSync(repoRoot), 'plugins');
  if (!lstatSync(pluginsDir).isDirectory()) throw new Error(`Expected a plugins directory at ${pluginsDir}`);

  const roots = [];
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || excludedDirectories.has(entry.name)) continue;
    const pluginDir = path.join(pluginsDir, entry.name);
    const manifestPath = path.join(pluginDir, '.agents-plugin/plugin.json');
    if (!lstatSync(manifestPath, { throwIfNoEntry: false })) continue;
    if (!isWithin(pluginDir, realpathSync(manifestPath))) {
      throw new Error(`Manifest escapes its plugin directory: ${manifestPath}`);
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const declared = manifest.scripts?.node?.packageRoot;
    if (declared === undefined) continue;
    if (typeof declared !== 'string' || declared.trim() === '' || path.isAbsolute(declared)) {
      throw new Error(`Expected a relative scripts.node.packageRoot in ${manifestPath}`);
    }
    const packageDir = path.resolve(pluginDir, declared);
    if (!isWithin(pluginDir, packageDir) || !isWithin(pluginDir, realpathSync(packageDir))) {
      throw new Error(`scripts.node.packageRoot escapes its plugin directory: ${packageDir}`);
    }

    for (const filename of ['package.json', 'pnpm-lock.yaml']) {
      if (!lstatSync(path.join(packageDir, filename), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Expected ${filename} in plugin package root ${packageDir}`);
      }
    }
    roots.push(packageDir);
  }
  return roots.sort();
}

function main(args) {
  if (args[0] === '--') args = args.slice(1);
  for (const arg of args) {
    if (!allowedFlags.has(arg)) throw new Error(`Unknown argument: ${arg}. See --help.`);
  }
  const flags = new Set(args);
  if (flags.has('--help')) {
    console.log('Usage: pnpm plugins:install [--offline | --prefer-offline] [--dry-run]');
    return;
  }
  if (flags.has('--offline') && flags.has('--prefer-offline')) {
    throw new Error('Choose either --offline or --prefer-offline.');
  }

  const installArgs = ['install', '--ignore-workspace', '--frozen-lockfile'];
  for (const flag of ['--offline', '--prefer-offline']) {
    if (flags.has(flag)) installArgs.push(flag);
  }
  const invocation = `pnpm ${installArgs.join(' ')}`;
  const inheritedPnpm = process.env.npm_config_user_agent?.startsWith('pnpm/')
    && process.env.npm_execpath?.trim();

  // Check every package and lockfile before invoking the first install.
  for (const cwd of discoverPackageRoots()) {
    if (flags.has('--dry-run')) {
      console.log(`${cwd}: ${invocation}`);
      continue;
    }
    const options = { cwd, stdio: 'inherit' };
    const result = inheritedPnpm
      ? spawnSync(process.execPath, [path.resolve(inheritedPnpm), ...installArgs], options)
      : process.platform === 'win32'
        // The shell only receives the fixed command and allowlisted flags.
        ? spawnSync(invocation, { ...options, shell: true })
        : spawnSync('pnpm', installArgs, options);
    if (result.error || result.status !== 0) {
      throw new Error(`pnpm install failed in ${cwd}: ${result.error?.message ?? result.signal ?? `exit ${result.status}`}`);
    }
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
