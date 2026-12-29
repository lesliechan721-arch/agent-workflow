import { spawn } from 'node:child_process';
import { access, constants, lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOrdinaryTempDir, isPathInside } from '@lesliechan721/aw-plugin-core/fs-entries';
import { tryParseStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';
import type { CliInstallMethod } from '../ui/ui-contract.js';
import { resolveUserHome } from './state-paths.js';
import { parseUniqueJson } from './strict-json.js';
import { renderNpmCmdShim, resolveWindowsNpmCommand, resolveWindowsPathCommand, type WindowsNpmCommand } from './windows-npm-shim.js';

const managers = {
  npm: { kind: 'npm-global', probe: ['root', '-g'], install: ['install', '-g'] },
  pnpm: { kind: 'pnpm-global', probe: ['root', '-g'], install: ['add', '-g'] },
  yarn: { kind: 'yarn-global', probe: ['global', 'dir'], install: ['global', 'add'] },
  bun: { kind: 'bun-global', probe: ['pm', 'ls', '-g'], install: ['add', '-g'] },
} as const;
type Manager = keyof typeof managers;
type RunResult = { ok: boolean; started: boolean; output: string };

// Official npm.cmd may redirect to another prefix. Recognize the entire wrapper but only
// run the bundled CLI whose prefix and package identity we can verify.
const npmLauncher = String.raw`:: Created by npm, please don't edit manually.
@ECHO OFF

SETLOCAL

SET "NODE_EXE=%~dp0\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)

SET "NPM_PREFIX_JS=%~dp0\node_modules\npm\bin\npm-prefix.js"
SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_NPM_CLI_JS=%%F\node_modules\npm\bin\npm-cli.js"
)
IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (
  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"
)

"%NODE_EXE%" "%NPM_CLI_JS%" %*`;

function corepackLauncher(target: string): string {
  return `@SETLOCAL
@IF EXIST "%~dp0\\node.exe" (
  "%~dp0\\node.exe"  "%~dp0\\${target}" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\\${target}" %*
)`;
}

async function regularManagerFile(file: string): Promise<string> {
  const stats = await lstat(file);
  const canonical = await realpath(file);
  if (!stats.isFile() || stats.isSymbolicLink() || path.relative(file, canonical)) {
    throw new Error('Unsupported Windows package manager path.');
  }
  return canonical;
}

async function managerEntry(root: string, name: string, entry: string): Promise<WindowsNpmCommand> {
  const manifest = await regularManagerFile(path.join(root, 'package.json'));
  const pkg = parseUniqueJson(await readFile(manifest, 'utf8'));
  if (!pkg || typeof pkg !== 'object' || !('name' in pkg) || pkg.name !== name) {
    throw new Error('Invalid Windows package manager identity.');
  }
  const launcher = await regularManagerFile(path.join(root, entry));
  return { command: process.execPath, argsPrefix: [launcher] };
}

export async function resolveWindowsPackageManager(name: Manager, cwd: string, env: NodeJS.ProcessEnv): Promise<WindowsNpmCommand> {
  const command = await resolveWindowsPathCommand(name, cwd, env);
  if (!command) throw new Error('Windows package manager not found.');
  await regularManagerFile(command);
  if (path.extname(command).toLowerCase() === '.cmd') {
    const bin = path.dirname(command);
    const parent = path.dirname(bin);
    const content = (await readFile(command, 'utf8')).replaceAll('\r\n', '\n');
    const shim = content.replace(/\n$/u, '');
    if (name === 'npm' && shim === npmLauncher) {
      return managerEntry(path.join(bin, 'node_modules', 'npm'), 'npm', 'bin/npm-cli.js');
    }
    if (name === 'pnpm' || name === 'yarn') {
      const entry = 'dist/' + name + '.js';
      if (shim === corepackLauncher('node_modules\\corepack\\dist\\' + name + '.js')) {
        return managerEntry(path.join(bin, 'node_modules', 'corepack'), 'corepack', entry);
      }
      if (path.basename(bin).toLowerCase() === 'shims' && shim === corepackLauncher('..\\dist\\' + name + '.js')) {
        return managerEntry(parent, 'corepack', entry);
      }
    }
    if (name === 'yarn' && path.basename(bin).toLowerCase() === 'bin' && shim === '@echo off\nnode "%~dp0\\yarn.js" %*') {
      await regularManagerFile(path.join(parent, 'lib', 'cli.js'));
      return managerEntry(parent, 'yarn', 'bin/yarn.js');
    }
    const viaCorepack = (name === 'pnpm' || name === 'yarn')
      && content === renderNpmCmdShim('node_modules\\corepack\\dist\\' + name + '.js');
    const launcher = await resolveWindowsNpmCommand({ command, packageName: viaCorepack ? 'corepack' : name, binName: name });
    // The generic resolver checks containment. Managers also forbid junctions within that tree.
    const canonicalTarget = path.relative(bin, launcher.argsPrefix[0]).replaceAll('/', '\\');
    if (content !== renderNpmCmdShim(canonicalTarget)) throw new Error('Redirected Windows package manager entry.');
    return launcher;
  }
  return resolveWindowsNpmCommand({ command, packageName: name, binName: name });
}

export async function runPackageManager(name: Manager, args: readonly string[], env: NodeJS.ProcessEnv,
  signal: AbortSignal, limit = 1024 * 1024): Promise<RunResult> {
  const cwd = resolveUserHome(env);
  const launcher = process.platform === 'win32'
    ? await resolveWindowsPackageManager(name, cwd, env)
    : { command: name, argsPrefix: [] };
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const child = spawn(launcher.command, [...launcher.argsPrefix, ...args], {
      cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let size = 0;
    const chunks: Buffer[] = [];
    const stop = () => { child.kill('SIGKILL'); };
    signal.addEventListener('abort', stop, { once: true });
    function count(chunk: Buffer) {
      size += chunk.length;
      if (size > limit) stop();
    }
    child.stderr.on('data', count);
    child.stdout.on('data', (chunk: Buffer) => {
      count(chunk);
      if (size <= limit) chunks.push(chunk);
    });
    child.once('error', () => { /* close follows spawn failure. */ });
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      const ok = code === 0 && size <= limit && !signal.aborted;
      resolve({ ok, started: child.pid !== undefined, output: ok ? Buffer.concat(chunks).toString('utf8') : '' });
    });
  });
}

async function globalModules(manager: Manager, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const result = await runPackageManager(manager, managers[manager].probe,
    { ...env, COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true', NO_COLOR: '1' }, AbortSignal.timeout(2500));
  if (!result.ok) return undefined;
  const location = result.output.trim();
  if (manager === 'yarn') return path.join(location, 'node_modules');
  if (manager === 'bun') {
    const dir = location.split(/\r?\n/u)[0].replace(/\s+node_modules\s+\(.*$/u, '');
    return path.basename(dir) === 'node_modules' ? dir : path.join(dir, 'node_modules');
  }
  return location;
}

export async function isCliWorkspace(root: string): Promise<boolean> {
  return path.basename(root) === 'cli' && path.basename(path.dirname(root)) === 'packages'
    && await access(path.resolve(root, '../../pnpm-workspace.yaml')).then(() => true, () => false);
}

interface InstallProbes {
  pathApi: typeof path;
  workspace: (root: string) => Promise<boolean>;
  globalRoot: typeof globalModules;
  realpath: (file: string) => Promise<string>;
  writable: (dir: string) => Promise<boolean>;
}

const defaults: InstallProbes = {
  pathApi: path, workspace: isCliWorkspace, globalRoot: globalModules, realpath,
  writable: dir => access(dir, constants.W_OK).then(() => true, () => false),
};

function installArgs(manager: Manager, target: string) {
  return [...managers[manager].install, '@lesliechan721/aw@' + target];
}

export async function detectCliInstall(root: string, target: string, env: NodeJS.ProcessEnv,
  probes = defaults): Promise<CliInstallMethod> {
  const { pathApi: paths } = probes;
  const packageRoot = await probes.realpath(root);
  if (await probes.workspace(packageRoot)) {
    return { kind: 'dev-workspace', packageRoot, reason: 'workspaceCheckout', upgradable: false, displayCommand: null };
  }
  const normalized = packageRoot.split(paths.sep).join('/').toLowerCase();
  const manager = /\/(?:\.pnpm|pnpm|dlx)\//u.test(normalized) ? 'pnpm'
    : /\/(?:\.yarn|yarn)(?:\/data)?\/global\//u.test(normalized) ? 'yarn'
    : /\/(?:\.bun|bun|bunx[^/]*)\//u.test(normalized) ? 'bun' : 'npm';
  const displayCommand = [manager, ...installArgs(manager, target)].join(' ');
  const base = { packageRoot, displayCommand, upgradable: false } as const;
  if (/\/(?:_npx|dlx|bunx(?:-[^/]*)?)\//u.test(normalized)) {
    return { ...base, kind: 'ephemeral', reason: 'npxOrDlxCache' };
  }
  const unsupported = { ...base, kind: 'unsupported' } as const;
  if (!normalized.endsWith('/node_modules/@lesliechan721/aw')) return { ...unsupported, reason: 'unknownInstaller' };
  const resolved = await probes.globalRoot(manager, env).catch(() => undefined);
  if (!resolved) return { ...unsupported, reason: 'packageManagerMissing' };
  if (!paths.isAbsolute(resolved) || /[\r\n\0]/u.test(resolved)
    || paths === path.win32 && /^[\\/](?![\\/])/u.test(resolved)) return { ...unsupported, reason: 'prefixMismatch' };
  try {
    const globalRoot = await probes.realpath(resolved);
    const expected = await probes.realpath(paths.join(globalRoot, '@lesliechan721', 'aw'));
    if (paths.relative(expected, packageRoot) || !isPathInside(globalRoot, expected, { pathApi: paths })) {
      return { ...unsupported, reason: 'prefixMismatch' };
    }
    for (const dir of [globalRoot, paths.join(globalRoot, '@lesliechan721'), packageRoot]) {
      if (!await probes.writable(dir)) return { ...unsupported, reason: 'notWritable' };
    }
    return { kind: managers[manager].kind, packageRoot, displayCommand, globalRoot, upgradable: true };
  } catch { return { ...unsupported, reason: 'prefixMismatch' }; }
}

export async function readInstalledVersion(root: string): Promise<string | null> {
  try {
    const pkg: unknown = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    if (pkg && typeof pkg === 'object' && 'name' in pkg && pkg.name === '@lesliechan721/aw' && 'version' in pkg) {
      return tryParseStrictSemVer(pkg.version)?.raw ?? null;
    }
  } catch { /* The installation may have been replaced or interrupted. */ }
  return null;
}

export function registryArgs(manager: Manager, registry: string): string[] {
  const args = ['--registry=' + registry];
  if (manager === 'npm' || manager === 'pnpm') args.push('--@lesliechan721:registry=' + registry);
  return args;
}

export async function installVersion(method: Extract<CliInstallMethod, { upgradable: true }>, target: string,
  { env, registryUrl }: { env: NodeJS.ProcessEnv; registryUrl: string }, runner = runPackageManager, signal?: AbortSignal): Promise<RunResult> {
  const manager = (Object.keys(managers) as Manager[]).find(key => managers[key].kind === method.kind)!;
  const timeout = AbortSignal.timeout(300_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const args = [...installArgs(manager, target), ...registryArgs(manager, registryUrl)];
  if (manager !== 'bun') return runner(manager, args, env, deadline);

  // Bun still prefers scoped .npmrc entries over --registry. Pin the verified global directory too.
  const dir = await createOrdinaryTempDir(os.tmpdir(), 'aw-bun-');
  try {
    const config = path.join(dir, 'bunfig.toml');
    await writeFile(config, '[install]\nglobalDir = ' + JSON.stringify(path.dirname(method.globalRoot))
      + '\n[install.scopes]\n"@lesliechan721" = ' + JSON.stringify(registryUrl) + '\n', { mode: 0o600 });
    return await runner(manager, [...args, '--config=' + config], env, deadline);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
