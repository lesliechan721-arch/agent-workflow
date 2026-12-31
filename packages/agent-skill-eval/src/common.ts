import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createOrdinaryTempDir, isPathInside, readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { canonicalJson } from '@lesliechan721/aw-plugin-core/skill-digest';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';

export { createOrdinaryTempDir, isPathInside };
export class EvalError extends Error {
  constructor(
    readonly code: string,
    message = code,
    readonly exit = 1,
  ) {
    super(message);
  }
}

export function processCleanupError(error: unknown): Error | undefined {
  if (error instanceof ProviderProcessCleanupError ||
      (error instanceof EvalError && error.code === 'processCleanupUnconfirmed')) return error;
}

// A surviving process can itself prevent disposal. Keep its failure visible in that case.
export async function withCleanup<T>(
  dispose: () => Promise<void>,
  run: () => Promise<T>,
  cleanupUnconfirmed?: (result: T) => boolean,
): Promise<T> {
  let preserveCleanupFailure = false;
  try {
    const result = await run();
    preserveCleanupFailure = cleanupUnconfirmed?.(result) ?? false;
    return result;
  } catch (error) {
    preserveCleanupFailure = !!processCleanupError(error);
    throw error;
  } finally {
    try {
      await dispose();
    } catch (error) {
      if (!preserveCleanupFailure) throw error;
    }
  }
}

export function cliFailure(error: unknown, signal: AbortSignal, redact: (value: string) => string) {
  const cleanup = processCleanupError(error);
  if (cleanup) return { code: 'processCleanupUnconfirmed', exitCode: 1, message: redact(cleanup.message) };
  if (signal.aborted) return {
    code: 'interrupted', exitCode: signal.reason === 'SIGINT' ? 130 : 143,
    message: redact(`Interrupted by ${String(signal.reason ?? 'signal')}.`),
  };
  if (error instanceof EvalError) return { code: error.code, exitCode: error.exit, message: redact(error.message) };
  if (error instanceof TypeError && 'code' in error &&
      typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')) {
    return { code: 'invalidArguments', exitCode: 2, message: redact(error.message) };
  }
  return {
    code: 'evaluationFailed', exitCode: error instanceof SyntaxError || error instanceof TypeError ? 2 : 1,
    message: redact(String(error)),
  };
}

export function ensure(condition: unknown, context: string): asserts condition {
  if (!condition) throw new EvalError('invalidArguments', 'Invalid ' + context, 2);
}

// Apply only to scrubbed text. Unicode mode matches lone surrogates, never intact pairs.
export function clipDiagnostic(text: string, limit: number, tail = false): string {
  return (tail ? text.slice(-limit) : text.slice(0, limit)).replace(/[\ud800-\udfff]/gu, '');
}

// Windows child processes select the first sorted spelling before dropping undefined values.
export function* effectiveEnvKeys(env: NodeJS.ProcessEnv): Generator<[string, string]> {
  const seen = new Set<string>();
  for (const key of Object.keys(env).sort()) {
    const name = key.toUpperCase();
    if (seen.has(name)) continue;
    seen.add(name);
    yield [name, key];
  }
}

export function envValue(
  env: NodeJS.ProcessEnv, name: string, windows = process.platform === 'win32',
): string | undefined {
  if (!windows) return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  for (const [candidate, key] of effectiveEnvKeys(env)) if (candidate === upper) return env[key];
}

type PathApi = Pick<typeof path, 'isAbsolute' | 'sep'>;

export function isStrictAbsolutePath(value: string | undefined, pathApi: PathApi = path): value is string {
  const windows = pathApi.sep === '\\';
  return !!value && pathApi.isAbsolute(value) &&
    (!windows || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value));
}

export function envAliasesMatch(
  env: NodeJS.ProcessEnv, name: string, expected: string, required = true,
): boolean {
  const upper = name.toUpperCase();
  const aliases = Object.keys(env).filter(key => key.toUpperCase() === upper);
  return (!required || aliases.length > 0) && aliases.every(key => env[key] === expected);
}

export function validateIsolatedAgyHome(
  home: string | undefined, env: NodeJS.ProcessEnv, pathApi: PathApi = path,
): asserts home is string {
  const windows = pathApi.sep === '\\';
  ensure(isStrictAbsolutePath(home, pathApi) && envAliasesMatch(env, 'HOME', home) &&
    envAliasesMatch(env, 'USERPROFILE', home, windows), 'isolated AGY home');
}

export function validateNativeIsolation(
  root: string | undefined, home: string | undefined, env: NodeJS.ProcessEnv, pathApi: PathApi = path,
): { root: string; home: string } {
  const windows = pathApi.sep === '\\';
  ensure(isStrictAbsolutePath(root, pathApi) && isStrictAbsolutePath(home, pathApi), 'isolated home');
  // On Windows require every spelling, including the effective child key, to agree.
  ensure(windows
    ? envAliasesMatch(env, 'HOME', home) && envAliasesMatch(env, 'USERPROFILE', home)
    : envValue(env, 'HOME', windows) === home, 'isolated home');
  return { root, home };
}

export const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const digest = (value: unknown) => 'sha256:' + sha(canonicalJson(value));
export const json = async <T = unknown>(file: string): Promise<T> => JSON.parse(await fs.readFile(file, 'utf8'));
export const save = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');

export async function publishPrivateJson(file: string, value: unknown): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await noLinks(file);
  const temp = path.join(dir, '.eval-' + randomUUID());
  const handle = await fs.open(temp, 'wx', 0o600);
  let published = false;
  try {
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + '\n');
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
    published = true;
  } finally {
    if (!published) await fs.rm(temp, { force: true });
  }
}

export function segment(name: string): string {
  ensure(
    typeof name === 'string' &&
      /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,119}$/.test(name) &&
      !name.endsWith('.') &&
      !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name),
    'identifier',
  );
  return name;
}

export function relative(name: string, workspace = true): string {
  ensure(
    typeof name === 'string' &&
      (!workspace || !/(^|\/)\.github\/skills(\/|$)/i.test(name)) &&
      name
        .split('/')
        .every(
          (part) =>
            part &&
            !/[\\:\0<>"|?*]|[. ]$/.test(part) &&
            !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part) &&
            (!workspace || !/^\.(git|agents|codex|aw|claude|gemini|pi|copilot|grok|opencode)$/i.test(part)),
        ),
    'relative path',
  );
  return name;
}

export async function safePath(root: string, name: string): Promise<string> {
  const file = path.resolve(root, relative(name, false));
  ensure(isPathInside(root, file, { allowEqual: false }), 'path containment');
  return argumentPath(file, 'relative path', 'file');
}

// Resolve only the root (including Windows drive-relative and UNC roots).
// Empty and dot components after a filename still require it to be a directory.
function pathComponents(input: string, baseDir: string, pathApi: typeof path) {
  const inputRoot = pathApi.parse(input).root;
  const anchor = pathApi.resolve(baseDir, inputRoot);
  const root = pathApi.parse(anchor).root;
  const prefix = anchor.slice(root.length);
  const parts = input.slice(inputRoot.length).split(pathApi.sep === '\\' ? /[\\/]/ : '/');
  return { root, parts: prefix ? [...prefix.split(pathApi.sep), ...parts] : parts };
}

interface PathOptions {
  baseDir?: string;
  pathApi?: typeof path;
  directory?: boolean;
}

export async function noLinks(
  filename: string, label?: string, { baseDir = process.cwd(), pathApi = path, directory }: PathOptions = {},
): Promise<void> {
  const { root, parts } = pathComponents(filename, baseDir, pathApi);
  let dir = root;
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.') continue;
    dir = pathApi.join(dir, part);
    if (part === '..') continue;
    const stat = await fs.lstat(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (!stat) {
      // Windows can report ENOENT for a component over 255 UTF-16 code units.
      if (part.length > 255) throw Object.assign(new Error('Path component is too long'), { code: 'ENAMETOOLONG' });
      // Continue for total path length errors and ".." back to an existing parent.
      continue;
    }
    if (stat.isDirectory()) continue;
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new EvalError(
        'invalidArguments',
        label
          ? `${label} crosses a symlink or special file. Use a real path (e.g. /private/tmp or /private/var).`
          : 'Invalid link or special file',
        2,
      );
    }
    if (directory || index < parts.length - 1) {
      throw Object.assign(new Error('Non-directory parent'), { code: 'ENOTDIR' });
    }
  }
}

export async function walk(
  root: string,
  visit: (name: string, directory: boolean) => Promise<void>,
  options: { skipTopLevelGit?: boolean; skipTopLevelAw?: boolean } = {},
  prefix = '',
): Promise<void> {
  const onError = (error: unknown) => sanitizePathError(error, 'directory');
  if (!prefix) await noLinks(root, undefined, { directory: true }).catch(onError);
  const entries = await readDirectoryEntries(path.join(root, prefix), { osMetadata: 'include' }).catch(onError);
  for (const entry of entries) {
    const name = relative(prefix + entry.name, false);
    const stat = await fs.lstat(path.join(root, name)).catch(onError);
    ensure(stat.isDirectory() || (stat.isFile() && stat.nlink === 1), 'snapshot node');
    if (options.skipTopLevelAw && name.toLowerCase() === '.aw') continue;
    if (options.skipTopLevelGit && entry.name.toLowerCase() === '.git') {
      ensure(name === '.git' && stat.isDirectory(), 'Git directory');
      continue;
    }
    await visit(name, stat.isDirectory());
    if (stat.isDirectory()) await walk(root, visit, options, name + '/');
  }
}

export async function copyTree(source: string, out: string, mode?: 'workspace' | 'judge'): Promise<void> {
  ensure(!isPathInside(source, out) && !isPathInside(out, source), 'overlapping directories');
  await fs.mkdir(out, { recursive: true });
  await walk(source, async (name, dir) => {
    if (mode === 'workspace') relative(name);
    const dst = path.join(out, name);
    if (dir) await fs.mkdir(dst, { recursive: true });
    else {
      const src = path.join(source, name);
      await fs.copyFile(src, dst);
      await fs.chmod(dst, (await fs.stat(src)).mode & 0o111 ? 0o755 : 0o644);
    }
  }, mode === 'judge' ? { skipTopLevelGit: true, skipTopLevelAw: true } : {});
}

// Publish only complete trees. Leave directories removable for weak-state cleanup.
export async function publish(out: string, fill: (stage: string) => Promise<void>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await noLinks(out);
  ensure(!(await fs.lstat(out).catch(() => null)), 'existing output');
  const parent = path.dirname(out);
  await fs.mkdir(parent, { recursive: true });
  const stage = await createOrdinaryTempDir(parent, '.stage-');
  await withCleanup(() => fs.rm(stage, { recursive: true, force: true }), async () => {
    await fill(stage);
    await walk(stage, async (name, dir) => {
      const file = path.join(stage, name);
      if (!dir) await fs.chmod(file, (await fs.stat(file)).mode & 0o111 ? 0o555 : 0o444);
    });
    ensure(!(await fs.lstat(out).catch(() => null)), 'existing output');
    signal?.throwIfAborted();
    await fs.rename(stage, out);
  });
}

// A driver and its caller must reach the same directory even if one normalizes ".." first.
export async function assertNoParentSegmentDivergence(dir: string, label: string): Promise<void> {
  if (!dir.includes('..')) return;
  const parts = dir.split(path.sep === '\\' ? /[\\/]/ : '/');
  for (const [index, part] of parts.entries()) {
    if (part !== '..') continue;
    const raw = parts.slice(0, index + 1).join(path.sep);
    const prefix = path.dirname(raw);
    try {
      await noLinks(prefix);
      const stat = await fs.lstat(prefix);
      ensure(stat.isDirectory() && !stat.isSymbolicLink(), label);
      ensure(await fs.realpath(raw) === await fs.realpath(path.resolve(raw)), label);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (error instanceof EvalError || code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENAMETOOLONG') {
        throw new EvalError('invalidArguments', 'Invalid ' + label, 2);
      }
      throw error;
    }
  }
}

export async function checkedPath(
  input: string, label?: string, { baseDir = process.cwd(), pathApi = path, directory }: PathOptions = {},
): Promise<string> {
  ensure(typeof input === 'string' && input.trim() && !input.includes('\0'), 'directory');
  await noLinks(input, label, { baseDir, pathApi, directory });
  return pathApi.resolve(baseDir, input);
}

export function argumentPath(
  input: string, label: string, kind: 'file' | 'directory', baseDir?: string,
): Promise<string> {
  return checkedPath(input, label, { baseDir, directory: kind === 'directory' })
    .catch(error => sanitizePathError(error, label));
}

export function sanitizePathError(error: unknown, label: string): never {
  if (error instanceof EvalError) throw error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOTDIR') {
    throw new EvalError('invalidArguments', `${label} has a non-directory parent. Choose another path.`, 2);
  }
  if (code === 'ENAMETOOLONG') {
    throw new EvalError('invalidArguments', `${label} path is too long. Choose a shorter path.`, 2);
  }
  if (code === 'ELOOP') {
    throw new EvalError(
      'invalidArguments',
      `${label} crosses a symlink or special file. Use a real path (e.g. /private/tmp or /private/var).`,
      2,
    );
  }
  throw error;
}
