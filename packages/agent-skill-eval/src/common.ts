import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createOrdinaryTempDir, isPathInside, readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { canonicalJson } from '@lesliechan721/aw-plugin-core/skill-digest';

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

export function ensure(condition: unknown, context: string): asserts condition {
  if (!condition) throw new EvalError('invalidArguments', 'Invalid ' + context, 2);
}

// Apply only to scrubbed text. Unicode mode matches lone surrogates, never intact pairs.
export function clipDiagnostic(text: string, limit: number, tail = false): string {
  return (tail ? text.slice(-limit) : text.slice(0, limit)).replace(/[\ud800-\udfff]/gu, '');
}

export function envValue(env: NodeJS.ProcessEnv, name: string, windows = process.platform === 'win32') {
  return windows ? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1] : env[name];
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
  await noLinks(file);
  return file;
}

export async function noLinks(filename: string, label?: string): Promise<void> {
  const file = path.resolve(filename);
  let dir = path.parse(file).root;
  const parts = file.slice(dir.length).split(path.sep);
  for (const [index, part] of parts.entries()) {
    dir = path.join(dir, part);
    const stat = await fs.lstat(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (!stat) {
      // Windows can report ENOENT for a component over 255 UTF-16 code units,
      // and an earlier missing parent stops lstat before later overlong segments.
      if (parts.slice(index).some((name) => name.length > 255)) {
        throw Object.assign(new Error('Path component is too long'), { code: 'ENAMETOOLONG' });
      }
      break;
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
    if (index < parts.length - 1) {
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
  if (!prefix) await noLinks(root);
  for (const entry of await readDirectoryEntries(path.join(root, prefix), { osMetadata: 'include' })) {
    const name = relative(prefix + entry.name, false);
    const stat = await fs.lstat(path.join(root, name));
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
  try {
    await fill(stage);
    await walk(stage, async (name, dir) => {
      const file = path.join(stage, name);
      if (!dir) await fs.chmod(file, (await fs.stat(file)).mode & 0o111 ? 0o555 : 0o444);
    });
    ensure(!(await fs.lstat(out).catch(() => null)), 'existing output');
    signal?.throwIfAborted();
    await fs.rename(stage, out);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

// Check each parent before a lexical ".." can erase a symlink from the path.
export async function checkedPath(input: string, label?: string): Promise<string> {
  ensure(typeof input === 'string' && input.trim() && !input.includes('\0'), 'directory');
  const parts = input.split(process.platform === 'win32' ? /[\\/]/ : '/');
  for (const [index, part] of parts.entries()) {
    if (part === '..' && index) await noLinks(parts.slice(0, index).join(path.sep), label);
  }
  const resolved = path.resolve(input);
  await noLinks(resolved, label);
  return resolved;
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
