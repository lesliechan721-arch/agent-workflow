import fs from 'node:fs/promises';
import path from 'node:path';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import { ensure, EvalError, relative, safePath, sha, walk } from '../common.js';
import { execute } from '../drivers/process.js';
import type { GitPreservedPathState, GitStateSnapshot, WorkspaceGitSpec, EvalCaseV1 } from '../types.js';
import { isolatedEnv, type Sandbox } from './environment.js';
import { prepareSetupCommand, type files } from './files.js';

export function needsWorkspaceForChecks(checks: EvalCaseV1['checks']): boolean {
  return checks.some(x => x.kind === 'file-exact' || x.kind === 'file-match' ||
    x.kind === 'json-assert' || x.kind === 'judge-rubric');
}

export function replaysGitFixtureOnRegrade(checks: EvalCaseV1['checks']): boolean {
  return needsWorkspaceForChecks(checks) || checks.some(x => x.kind === 'command' && x.runOnFrozenSnapshot);
}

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

// Setup may initialize a separate bare repository. Only engine commands pin the worktree.
function gitEnvironment(box: Sandbox): NodeJS.ProcessEnv {
  return { ...isolatedEnv(process.env, box.home, box.aw, box.auth), GIT_OPTIONAL_LOCKS: '0' };
}

function repository(box: Sandbox, signal?: AbortSignal, extraOptions: readonly string[] = []) {
  const cwd = box.cwd;
  const env = {
    ...gitEnvironment(box),
    GIT_DIR: path.join(cwd, '.git'),
    GIT_WORK_TREE: cwd,
    GIT_ATTR_NOSYSTEM: '1',
  };
  const options = [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
    '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
    '-c', 'core.excludesFile=/dev/null', '-c', 'core.pager=cat', '-c', 'diff.external=',
    ...extraOptions,
  ];
  return async (args: string[], date?: string) => {
    const result = await execute(['git', ...options, ...args], {
      cwd, signal, env: date ? { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : env,
    });
    if (result.exitCode !== 0) throw new EvalError('gitCommandFailed', 'Git failed during ' + args[0]);
    return result.stdout;
  };
}

function cleanGitConfigEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  delete cleaned.GIT_CONFIG_COUNT;
  delete cleaned.GIT_CONFIG_PARAMETERS;
  for (const key of Object.keys(cleaned)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(key)) delete cleaned[key];
  }
  return cleaned;
}

async function collectGitConfigNeutralizers(
  box: Sandbox, gitDir: string, signal?: AbortSignal, options: { disableHooks?: boolean } = {},
): Promise<Map<string, string>> {
  for (const name of ['config', 'config.worktree']) {
    const st = await fs.lstat(path.join(gitDir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (st) ensure(st.isFile() && !st.isSymbolicLink(), `Git ${name}`);
  }
  const env = {
    ...cleanGitConfigEnv(gitEnvironment(box)),
    GIT_DIR: gitDir,
    GIT_WORK_TREE: box.cwd,
    GIT_ATTR_NOSYSTEM: '1',
  };
  // Omit `--local` so Git enumerates both `.git/config` and `.git/config.worktree` (plus their includes)
  // while `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null` exclude host configs without executing filters.
  const listed = await execute(
    ['git', 'config', '--includes', '--null', '--name-only', '--list'],
    { cwd: box.cwd, env, signal },
  );
  if (listed.exitCode !== 0) throw new EvalError('gitCommandFailed', 'Git failed during config');
  const keys = new Set(listed.stdout.split('\0').filter(Boolean));
  const overrides = new Map<string, string>();
  for (const key of keys) {
    if (/^filter\..+\.required$/iu.test(key) || /^diff\..+\.cachetextconv$/iu.test(key)) {
      overrides.set(key, 'false');
    } else if (
      /^(?:filter\.|diff\..+\.(?:command|textconv)|merge\..+\.driver|credential\.|gpg\.|alias\.|core\.(?:sshcommand|editor|askpass|alternaterefscommand))/iu.test(key)
    ) {
      overrides.set(key, '');
    }
  }
  // Apply canonical fixed safety overrides last so local keys cannot weaken them.
  // Keep `core.hooksPath` disabled for host `gitSnapshot`; live `commandCheck` may intentionally exercise fixture hooks.
  if (options.disableHooks !== false) overrides.set('core.hooksPath', '/dev/null');
  overrides.set('core.fsmonitor', 'false');
  overrides.set('core.attributesFile', '/dev/null');
  overrides.set('core.excludesFile', '/dev/null');
  overrides.set('core.pager', 'cat');
  overrides.set('diff.external', '');
  return overrides;
}

export async function gitCheckEnvironment(
  box: Sandbox, baseEnv: NodeJS.ProcessEnv, signal?: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  const gitDir = path.join(box.cwd, '.git');
  ensure((await fs.lstat(gitDir)).isDirectory(), 'Git directory');
  const overrides = await collectGitConfigNeutralizers(box, gitDir, signal, { disableHooks: false });
  const env: NodeJS.ProcessEnv = { ...cleanGitConfigEnv(baseEnv), GIT_ATTR_NOSYSTEM: '1' };
  const entries = [...overrides.entries()];
  env.GIT_CONFIG_COUNT = String(entries.length);
  for (const [index, [key, value]] of entries.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return env;
}

export async function initGit(
  box: Sandbox, spec: WorkspaceGitSpec, timeoutMs: number, signal?: AbortSignal,
): Promise<void> {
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
    await fs.appendFile(path.join(dir, 'config'),
      '[user]\n\tname = Repo Maintainer\n\temail = maintainer@example.com\n' +
      '[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n\tlongpaths = true\n\tfsmonitor = false\n');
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
    ensure(path.dirname(box.cwd) === box.root, 'sandbox layout');
    const env = gitEnvironment(box);
    for (const [index, command] of (spec.setupCommands ?? []).entries()) {
      signal?.throwIfAborted();
      const args = await prepareSetupCommand(box.root, index, command, process.platform, 'git-setup');
      try {
        const result = await execute(args, { cwd: box.cwd, env, signal }, timeoutMs);
        if (result.exitCode !== 0)
          throw new Error(`Git setup command ${index + 1} failed (exit ${result.exitCode})`);
      } finally {
        if (process.platform === 'win32')
          await fs.unlink(path.resolve(box.cwd, args.at(-1)!)).catch(() => {});
      }
    }
    // Validate the destination before projection or replay can write through a link.
    ensure((await fs.lstat(dir)).isDirectory(), 'Git directory');
    await walk(box.cwd, async () => {}, { skipTopLevelGit: true });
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
  const gitDir = path.join(box.cwd, '.git');
  ensure((await fs.lstat(gitDir)).isDirectory(), 'Git directory');
  const overrides = await collectGitConfigNeutralizers(box, gitDir, signal);
  const neutralizers = [...overrides.entries()].flatMap(([key, value]) => ['-c', `${key}=${value}`]);
  const git = repository(box, signal, neutralizers);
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
  const conflicts = new Map<string, GitPreservedPathState['conflictStages']>();
  if (paths.size) {
    const staged = await git(['ls-files', '--stage', '-z']);
    for (const entry of staged.split('\0')) {
      const tab = entry.indexOf('\t');
      const name = entry.slice(tab + 1);
      if (!paths.has(name)) continue;
      const [mode, hash, stage] = entry.slice(0, tab).split(' ');
      if (stage === '0') index.set(name, { mode, hash });
      else if (stage === '1' || stage === '2' || stage === '3')
        conflicts.set(name, { ...conflicts.get(name), [stage]: { mode, hash } });
    }
  }
  const preserved: Record<string, GitPreservedPathState> = Object.create(null);
  for (const name of paths) {
    const entry = tree.get(name);
    const cached = index.get(name);
    const conflictStages = conflicts.get(name);
    preserved[name] = {
      exists: !!entry,
      worktreeSha: entry?.bytes ? sha(entry.bytes) : null,
      indexSha: cached?.hash ?? null,
      indexMode: cached?.mode ?? null,
      ...(conflictStages && { conflictStages }),
      porcelainCode: codes.get(name) ?? null,
    };
  }
  return { branch, headSha, worktreeCount, statusPorcelain, preserved };
}
