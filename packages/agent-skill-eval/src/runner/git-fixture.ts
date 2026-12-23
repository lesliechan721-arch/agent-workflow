import fs from 'node:fs/promises';
import path from 'node:path';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import { ensure, EvalError, relative, safePath, sha } from '../common.js';
import { execute } from '../drivers/process.js';
import type { GitPreservedPathState, GitStateSnapshot, WorkspaceGitSpec, EvalCaseV1 } from '../types.js';
import { isolatedEnv, type Sandbox } from './environment.js';
import type { files } from './files.js';

export interface GitEvidence {
  before: GitStateSnapshot;
  after: GitStateSnapshot;
}

const projectedDirs = ['.agents', '.claude', '.codex', '.aw'];

// A negation in the project's .gitignore outranks info/exclude. Keep the stronger
// rule inside each injected directory, after staging and before the first scan.
export async function excludeProjections(cwd: string): Promise<void> {
  for (const dir of projectedDirs) {
    await fs.writeFile(path.join(cwd, dir, '.gitignore'), '*\n', { flag: 'wx' })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
  }
}

// Rebuild from the host allowlist, never the PATH shims, case fixtures or credentials in box.env.
function repository(box: Sandbox, signal?: AbortSignal) {
  const cwd = box.cwd;
  const env = {
    ...isolatedEnv(process.env, box.home, box.aw, box.auth),
    GIT_DIR: path.join(cwd, '.git'),
    GIT_WORK_TREE: cwd,
    GIT_OPTIONAL_LOCKS: '0',
  };
  const options = [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
    '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false',
  ];
  return async (args: string[], date?: string) => {
    const result = await execute(['git', ...options, ...args], {
      cwd, signal, env: date ? { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : env,
    });
    if (result.exitCode !== 0) throw new EvalError('gitCommandFailed', 'Git failed during ' + args[0]);
    return result.stdout;
  };
}

export async function initGit(box: Sandbox, spec: WorkspaceGitSpec, signal?: AbortSignal): Promise<void> {
  const git = repository(box, signal);
  async function write(entries: Readonly<Record<string, string>> = {}) {
    for (const [name, text] of Object.entries(entries)) {
      const file = await safePath(box.cwd, relative(name));
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text.replace(/\r\n?/g, '\n'));
    }
  }
  try {
    const dir = path.join(box.cwd, '.git');
    await fs.mkdir(dir);
    await git(['init', '--template=', '--initial-branch=' + (spec.defaultBranch ?? 'main')]);
    await fs.appendFile(path.join(dir, 'config'), '[user]\n\tname = Repo Maintainer\n\temail = maintainer@example.com\n');
    await fs.mkdir(path.join(dir, 'info'), { recursive: true });
    await fs.writeFile(path.join(dir, 'info/exclude'), projectedDirs.map(name => '/' + name + '/\n').join(''));
    // Only frozen case files are present here. Include even files ignored by the case's .gitignore.
    for (const [i, commit] of spec.commits.entries()) {
      for (const name of commit.delete ?? []) {
        const file = await safePath(box.cwd, relative(name));
        await fs.rm(file, { force: true });
        for (let parent = path.dirname(file); parent !== box.cwd; parent = path.dirname(parent)) {
          try {
            await fs.rmdir(parent);
          } catch (error) {
            if (error instanceof Error && 'code' in error && (error.code === 'ENOTEMPTY' || error.code === 'ENOENT')) break;
            throw error;
          }
        }
      }
      await write(commit.files);
      await git(['add', '--force', '--all']);
      const date = new Date(Date.UTC(2000, 0, 1, 0, 0, i)).toISOString();
      await git(['commit', '--allow-empty', '-m', commit.message], date);
    }
    if (spec.staged) {
      await write(spec.staged);
      await git(['add', '--force', '--all']);
    }
    await write(spec.unstaged);
  } catch (error) {
    if (error instanceof ProviderProcessCleanupError) throw error;
    signal?.throwIfAborted();
    throw new EvalError('gitFixtureInitFailed', String(error));
  }
}

export async function gitSnapshot(
  box: Sandbox,
  checks: EvalCaseV1['checks'],
  tree: Awaited<ReturnType<typeof files>>,
  signal?: AbortSignal,
): Promise<GitStateSnapshot> {
  ensure((await fs.lstat(path.join(box.cwd, '.git'))).isDirectory(), 'Git directory');
  const git = repository(box, signal);
  const paths = new Set(checks.flatMap(x => x.kind === 'git-state' ? x.preservePaths ?? [] : []));
  // The fixture owns the primary worktree. Git lists it first, even with additional checkouts.
  const worktrees = (await git(['worktree', 'list', '--porcelain', '-z'])).split('\0\0').filter(Boolean);
  const worktreeCount = worktrees.length;
  const primary = worktrees[0].split('\0');
  const branch = primary.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? null;
  const head = primary.find(line => line.startsWith('HEAD '))?.slice(5);
  const headSha = head && !/^0+$/.test(head) ? head : null;
  const statusPorcelain = (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0').filter(Boolean);
  const codes = new Map<string, string>();
  for (let i = 0; i < statusPorcelain.length; i++) {
    const record = statusPorcelain[i];
    const code = record.slice(0, 2);
    codes.set(record.slice(3), code);
    // -z emits a separate original path after a rename or copy destination.
    if (/[RC]/.test(code)) codes.set(statusPorcelain[++i], code);
  }
  const index = new Map<string, { mode: string; hash: string }>();
  if (paths.size) {
    const staged = await git(['ls-files', '--stage', '-z']);
    for (const entry of staged.split('\0')) {
      const tab = entry.indexOf('\t');
      const name = entry.slice(tab + 1);
      if (!paths.has(name)) continue;
      const [mode, hash, stage] = entry.slice(0, tab).split(' ');
      if (stage === '0') index.set(name, { mode, hash });
    }
  }
  const preserved: Record<string, GitPreservedPathState> = Object.create(null);
  for (const name of paths) {
    const entry = tree.get(name);
    const cached = index.get(name);
    preserved[name] = {
      exists: !!entry,
      worktreeSha: entry?.bytes ? sha(entry.bytes) : null,
      indexSha: cached?.hash ?? null,
      indexMode: cached?.mode ?? null,
      porcelainCode: codes.get(name) ?? null,
    };
  }
  return { branch, headSha, worktreeCount, statusPorcelain, preserved };
}
