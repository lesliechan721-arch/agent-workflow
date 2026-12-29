import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const FS_OPERATIONS = ['lstat', 'readFile', 'readdir', 'realpath'];
const BUILTIN_REALPATH = fs.realpathSync.native;
const DEFAULT_WORKSPACE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PROBE_PRELOAD_URL = new URL('./workload-probe-preload.mjs', import.meta.url).href;
const execFileAsync = promisify(execFile);

export const FORBIDDEN_STARTUP_SUBSYSTEMS = [
  'agent-skill-eval',
  'lifecycle',
  'recovery',
  'platforms',
  'portable',
  'review',
  'authoring',
  'output/render/views',
  're2-wasm',
  'cli-update',
];

function emptyFsWork(includeCopy) {
  return { total: 0, lstat: 0, readFile: 0, readdir: 0, realpath: 0, ...(includeCopy ? { copy: 0 } : {}) };
}

function relativeInside(root, target) {
  const relative = path.relative(root, target);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? undefined
    : relative;
}

function normalizeFsPath(input) {
  if (input instanceof URL) {
    if (input.protocol !== 'file:') return undefined;
    try {
      return path.resolve(fileURLToPath(input));
    } catch {
      // Let the original filesystem method handle invalid file URLs.
      return undefined;
    }
  }
  if (Buffer.isBuffer(input)) return path.resolve(input.toString());
  if (typeof input === 'string' && input !== '') return path.resolve(input);
  return undefined;
}

function fsSurfaces(workspaceRoot) {
  const surfaces = new Set([fs, fs.promises]);
  for (const name of ['cli', 'plugin-core']) {
    const require = createRequire(path.join(workspaceRoot, 'packages', name, 'package.json'));
    const extraEntry = require.resolve('fs-extra');
    surfaces.add(require(extraEntry));
    // fs-extra's JSON helpers use the underlying graceful-fs object.
    surfaces.add(createRequire(extraEntry)('graceful-fs'));
  }
  return surfaces;
}

export function beginSandboxFsProbe(sandboxRoot, options = {}) {
  const root = path.resolve(sandboxRoot);
  // Match both the fixture spelling and the spelling returned by native tools,
  // including POSIX temporary root symlinks and Windows long paths.
  const canonicalRoot = BUILTIN_REALPATH(root);
  const operations = options.includeCopy ? [...FS_OPERATIONS, 'copy'] : FS_OPERATIONS;
  const totals = emptyFsWork(options.includeCopy);
  const byPath = options.includePaths ? new Map() : undefined;
  const restore = [];
  const activeOperations = new Set();

  function wrap(original, operation) {
    return function observeFsOperation(...args) {
      // An fs-extra convenience export can synchronously delegate to an
      // instrumented Node API. Count the operation once at the outer boundary.
      if (activeOperations.has(operation)) return Reflect.apply(original, this, args);
      const target = normalizeFsPath(args[0]);
      const relative = target === undefined ? undefined
        : relativeInside(root, target) ?? relativeInside(canonicalRoot, target);
      if (relative !== undefined) {
        totals[operation] += 1;
        totals.total += 1;
        if (byPath) {
          const scopedPath = path.join(root, relative);
          const work = byPath.get(scopedPath) ?? emptyFsWork(options.includeCopy);
          work[operation] += 1;
          work.total += 1;
          byPath.set(scopedPath, work);
        }
      }
      activeOperations.add(operation);
      try {
        return Reflect.apply(original, this, args);
      } finally {
        activeOperations.delete(operation);
      }
    };
  }

  function close() {
    for (const undo of restore.reverse()) undo();
    syncBuiltinESMExports();
  }

  try {
    for (const surface of fsSurfaces(options.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT)) {
      for (const operation of operations) {
        for (const name of [operation, `${operation}Sync`]) {
          const descriptor = Object.getOwnPropertyDescriptor(surface, name);
          const original = descriptor?.value;
          if (typeof original !== 'function') continue;
          const replacement = wrap(original, operation);
          const native = Object.getOwnPropertyDescriptor(original, 'native');
          if (typeof native?.value === 'function') {
            Object.defineProperty(replacement, 'native', { ...native, value: wrap(native.value, operation) });
          }
          Object.defineProperty(surface, name, { ...descriptor, value: replacement });
          restore.push(() => Object.defineProperty(surface, name, descriptor));
        }
      }
    }
    syncBuiltinESMExports();
  } catch (error) {
    close();
    throw error;
  }
  return { fs: totals, byPath, close };
}

export async function withSandboxFsProbe(sandboxRoot, fn, options) {
  const probe = beginSandboxFsProbe(sandboxRoot, options);
  try {
    const result = await fn();
    const { fs: work, byPath } = probe;
    return byPath ? { result, fs: work, byPath } : { result, fs: work };
  } finally {
    probe.close();
  }
}

async function runCliProbe(cliEntry, args, options, collectModules) {
  const entry = path.resolve(cliEntry);
  const workspaceRoot = BUILTIN_REALPATH(options.workspaceRoot ?? path.resolve(path.dirname(entry), '../../..'));
  const reportRoot = options.sandboxRoot ?? options.env?.TMPDIR ?? os.tmpdir();
  const reportDir = await mkdtemp(path.join(reportRoot, 'aw-perf-probe-'));
  const moduleReportPath = collectModules ? path.join(reportDir, 'modules.txt') : undefined;
  const fsReportPath = options.sandboxRoot ? path.join(reportDir, 'fs.json') : undefined;
  const label = `aw ${args.join(' ')}`;
  const env = { ...(options.env ?? process.env) };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'NODE_OPTIONS') delete env[key];
  }
  env.AW_PERF_PROBE = JSON.stringify({
    workspaceRoot,
    moduleReportPath,
    sandboxRoot: options.sandboxRoot && path.resolve(options.sandboxRoot),
    fsReportPath,
  });

  try {
    // Leave the child in the process group managed by the performance runner.
    const output = await execFileAsync(process.execPath, ['--import', PROBE_PRELOAD_URL, entry, ...args], {
      cwd: options.cwd,
      env,
      signal: options.signal,
      timeout: 30_000,
      windowsHide: true,
    }).catch((error) => {
      throw new Error(`${label} failed (${error.signal ?? error.code}).\n${error.stderr}\n${error.stdout}`, { cause: error });
    });
    const scopedFs = fsReportPath ? JSON.parse(await readFile(fsReportPath, 'utf8')) : null;
    const modules = moduleReportPath ? (await readFile(moduleReportPath, 'utf8')).trim().split('\n').filter(Boolean) : [];
    return { ...output, exitCode: 0, fs: scopedFs, modules, workspaceRoot, entry };
  } finally {
    await rm(reportDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function probeCliFsWork(cliEntry, args, options) {
  const { exitCode, stdout, stderr, fs: scopedFs } = await runCliProbe(cliEntry, args, options, false);
  return { exitCode, stdout, stderr, fs: scopedFs };
}

export async function probeCliStartupModules(cliEntry, args, options = {}) {
  const { exitCode, stdout, stderr, fs: scopedFs, modules, workspaceRoot, entry } =
    await runCliProbe(cliEntry, args, options, true);
  const loadedUrls = [...new Set(modules)].sort();
  const canonicalEntry = BUILTIN_REALPATH(entry);
  const loadedSubsystems = Object.fromEntries(FORBIDDEN_STARTUP_SUBSYSTEMS.map((name) => [name, 0]));
  const forbiddenHits = [];
  let workspaceModules = 0;
  let nodeModules = 0;
  let entryLoaded = false;

  for (const url of loadedUrls) {
    const file = fileURLToPath(url);
    entryLoaded ||= path.relative(canonicalEntry, file) === '';
    const relative = relativeInside(workspaceRoot, file)?.split(path.sep);
    const fromNodeModules = (relative ?? file.split(path.sep)).includes('node_modules');
    if (relative?.[0] === 'packages' && !relative.includes('node_modules')) workspaceModules += 1;
    if (fromNodeModules) nodeModules += 1;

    let subsystem;
    if (
      relative?.[0] === 'packages' && relative[1] === 'agent-skill-eval'
      || /[\\/]node_modules[\\/]@lesliechan721[\\/]agent-skill-eval[\\/]/u.test(file)
    ) {
      subsystem = 'agent-skill-eval';
    } else if (/[\\/]node_modules[\\/]re2-wasm[\\/]/u.test(file)) {
      subsystem = 're2-wasm';
    } else if (/^(?:cli-update.*|self-update)\.js$/u.test(path.basename(file))) {
      subsystem = 'cli-update';
    } else if (relative?.slice(0, 7).join('/') === 'packages/cli/dist/src/output/render/views') {
      subsystem = 'output/render/views';
    } else if (
      relative?.slice(0, 4).join('/') === 'packages/cli/dist/src'
      && FORBIDDEN_STARTUP_SUBSYSTEMS.includes(relative[4])
    ) {
      subsystem = relative[4];
    }
    if (subsystem) {
      loadedSubsystems[subsystem] += 1;
      forbiddenHits.push({ subsystem, url });
    }
  }

  if (!entryLoaded) {
    throw new Error(`ESM probe did not observe the CLI entry for aw ${args.join(' ')}: ${entry}`);
  }
  return {
    commandArgs: [...args],
    exitCode,
    stdout,
    stderr,
    fs: scopedFs,
    totalModules: loadedUrls.length,
    workspaceModules,
    nodeModules,
    loadedSubsystems,
    forbiddenHits,
  };
}
