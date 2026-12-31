import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryNames } from '@lesliechan721/aw-plugin-core/fs-entries';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import { ensure, EvalError, isPathInside, isStrictAbsolutePath, noLinks, relative, safePath, sha, walk } from '../common.js';
import { execute } from '../drivers/process.js';
import type { GitPreservedPathState, GitStateSnapshot, WorkspaceGitSpec, EvalCaseV1 } from '../types.js';
import { GIT_NO_AUTO_MAINTENANCE_CONFIG, isolatedEnv, type Sandbox } from './environment.js';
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
const longPaths = ['-c', 'core.longpaths=true'];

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
    ...longPaths, '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
    '-c', 'core.excludesFile=/dev/null', '-c', 'core.pager=cat', '-c', 'diff.external=',
    ...GIT_NO_AUTO_MAINTENANCE_CONFIG.flatMap(([key, value]) => ['-c', `${key}=${value}`]),
    ...extraOptions,
  ];
  return async (
    args: string[], { date, indexFile, stdin }: { date?: string; indexFile?: string; stdin?: string } = {},
  ) => {
    const commandEnv: NodeJS.ProcessEnv = { ...env };
    if (date) Object.assign(commandEnv, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    if (indexFile) commandEnv.GIT_INDEX_FILE = indexFile;
    const result = await execute(['git', ...options, ...args], { cwd, signal, env: commandEnv }, undefined, { stdin });
    if (result.exitCode !== 0) throw new EvalError('gitCommandFailed', 'Git failed during ' + args[0]);
    return result.stdout;
  };
}

function cleanGitConfigEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(cleaned)) {
    if (/^GIT_(?:INDEX_FILE|CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+))$/iu.test(key)) delete cleaned[key];
  }
  return cleaned;
}

function gitStat(file: string, label: string) {
  return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw new EvalError('invalidArguments', 'Cannot inspect ' + label, 2);
  });
}

async function hasGitFile(file: string, label: string): Promise<boolean> {
  const st = await gitStat(file, label);
  if (!st) return false;
  ensure(st.isFile() && !st.isSymbolicLink() && st.nlink === 1, label);
  return true;
}

async function hasGitInclude(baseDir: string, target: string, label: string): Promise<boolean> {
  if (process.platform === 'win32') {
    // Win32 folds ".." before lookup. Still reject links in the original spelling.
    await noLinks(target, label, { baseDir }).catch(() => {
      throw new EvalError('invalidArguments', 'Invalid ' + label + ' path', 2);
    });
    return hasGitFile(path.resolve(baseDir, target), label);
  }
  // POSIX stops at the first missing component, even before "..". Inspect each
  // raw parent before descending so neither links nor missing parents disappear.
  const file = path.isAbsolute(target) ? target : baseDir + '/' + target;
  for (let i = file.indexOf('/', 1); i !== -1; i = file.indexOf('/', i + 1)) {
    const parent = await gitStat(file.slice(0, i), label);
    if (!parent) return false;
    ensure(parent.isDirectory(), label + ' path');
  }
  return hasGitFile(file, label);
}

async function preflightGitIncludes(
  root: string, configs: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal,
): Promise<void> {
  // Even --no-includes can read repository config during Git startup. Disable discovery for this pass.
  const context = { cwd: root, env: { ...env, GIT_DIR: '/dev/null' }, signal };
  const queue = configs.map(file => ({ file, depth: 0 }));
  const visited = new Set(configs);
  const label = 'Git config include';
  let remaining = 256;
  for (const { file, depth } of queue) {
    const result = await execute(['git', ...longPaths, 'config', '--no-includes', '--file', file, '--null', '--list'], context);
    if (result.exitCode !== 0) throw new EvalError('gitCommandFailed', 'Git failed during config');
    const baseDir = path.dirname(file);
    for (const entry of result.stdout.split('\0')) {
      const delimiter = entry.indexOf('\n');
      const key = delimiter < 0 ? entry : entry.slice(0, delimiter);
      if (!/^include(?:if\..*)?\.path$/isu.test(key)) continue;
      ensure(remaining-- > 0, label + ' count');
      const target = delimiter < 0 ? '' : entry.slice(delimiter + 1);
      // Git expands ~ and %(prefix) independently of the including file's directory.
      ensure(target.length > 0 && !target.startsWith('~') && !target.startsWith('%(prefix)') && !target.includes('\uFFFD') &&
        (isStrictAbsolutePath(target) || !path.win32.parse(target).root), label + ' path');
      const resolved = path.resolve(baseDir, target);
      ensure(isPathInside(root, resolved, { allowEqual: false }), label + ' path');
      if (!await hasGitInclude(baseDir, target, label) || visited.has(resolved)) continue;
      ensure(depth < 10 && visited.size < 64, label + ' depth or file count');
      visited.add(resolved);
      queue.push({ file: resolved, depth: depth + 1 });
    }
  }
}

async function collectGitConfigNeutralizers(
  box: Sandbox, gitDir: string, signal?: AbortSignal, options: { disableHooks?: boolean } = {},
) {
  ensure((await fs.lstat(gitDir)).isDirectory(), 'Git directory');
  const root = await fs.realpath(box.cwd);
  const names = await readDirectoryNames(gitDir, { osMetadata: 'include' });
  // Only linked worktrees may redirect config via .git/worktrees/<id>/commondir.
  ensure(!names.some(name => /^commondir$/iu.test(name)) &&
    !await gitStat(path.join(root, '.git', 'commondir'), 'Git commondir'), 'Git commondir');
  const configs: string[] = [];
  let indexPath: string | undefined;
  for (const name of ['config', 'config.worktree', 'index', ...names.filter(name => /^sharedindex\./iu.test(name))]) {
    const file = path.join(root, '.git', name);
    if (!await hasGitFile(file, `Git ${name}`)) continue;
    if (name === 'index') indexPath = file;
    if (name === 'config' || name === 'config.worktree') configs.push(file);
  }
  const env = { ...cleanGitConfigEnv(gitEnvironment(box)), GIT_ATTR_NOSYSTEM: '1' };
  await preflightGitIncludes(root, configs, env, signal);
  // Omit `--local` so Git enumerates both `.git/config` and `.git/config.worktree` (plus their includes)
  // while `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null` exclude host configs without executing filters.
  const listed = await execute(
    ['git', ...longPaths, 'config', '--includes', '--null', '--name-only', '--list'],
    { cwd: box.cwd, env: { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: box.cwd }, signal },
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
  overrides.set('core.ignoreStat', 'false');
  overrides.set('core.untrackedCache', 'false');
  overrides.set('core.splitIndex', 'false');
  overrides.set('core.attributesFile', '/dev/null');
  overrides.set('core.excludesFile', '/dev/null');
  overrides.set('core.pager', 'cat');
  overrides.set('diff.external', '');
  for (const [key, value] of GIT_NO_AUTO_MAINTENANCE_CONFIG) overrides.set(key, value);
  const neutralizers = [...overrides].flatMap(([key, value]) => ['-c', `${key}=${value}`]);
  return { overrides, indexPath, git: repository(box, signal, neutralizers) };
}

type Git = ReturnType<typeof repository>;

// Only intent-to-add entries change between these two views of the cached diff.
// --no-renames keeps each raw record to one metadata field and one verbatim path.
async function intentToAddPaths(git: Git): Promise<Set<string>> {
  async function cachedDiff(visibility: string) {
    const raw = await git(['diff', '--cached', '--no-renames', visibility, '--raw', '-z']);
    const fields = raw.split('\0');
    const records = new Map<string, string>();
    for (let i = 0; i < fields.length - 1; i += 2) records.set(fields[i + 1], fields[i]);
    return records;
  }
  const invisible = await cachedDiff('--ita-invisible-in-index');
  const visible = await cachedDiff('--ita-visible-in-index');
  const paths = new Set([...invisible.keys(), ...visible.keys()]);
  for (const name of paths) if (invisible.get(name) === visible.get(name)) paths.delete(name);
  return paths;
}

const emptyBlobs = new Set([
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
]);

async function scrubbedIndex(
  git: Git, indexPath: string | undefined, indexFile: string, purpose: 'snapshot' | 'live',
): Promise<{ indexFile: string | undefined; stageOutput: string }> {
  if (!indexPath) return { indexFile: undefined, stageOutput: '' };
  const stageOutput = await git(['ls-files', '--stage', '-z']);
  const stageEntries = stageOutput.split('\0').filter(Boolean);
  const hasEmpty = stageEntries.some(entry => {
    const [, hash, stage] = entry.slice(0, entry.indexOf('\t')).split(' ');
    return stage === '0' && emptyBlobs.has(hash);
  });
  const itaPaths = hasEmpty ? await intentToAddPaths(git) : new Set<string>();
  try {
    // --index-info cannot reconstruct intent-to-add or resolve-undo (REUC).
    // Live checks need REUC even when resolving by deletion left no entries.
    if (purpose === 'live' || itaPaths.size) {
      await fs.copyFile(indexPath, indexFile, fs.constants.COPYFILE_EXCL);
      await fs.chmod(indexFile, 0o600);
      await git(['update-index', '--no-untracked-cache', '--no-fsmonitor', '--no-split-index'], { indexFile });
    } else if (!stageEntries.length) {
      await git(['read-tree', '--empty'], { indexFile });
    }
    const entries = itaPaths.size
      ? stageEntries.filter(entry => !itaPaths.has(entry.slice(entry.indexOf('\t') + 1)))
      : stageEntries;
    if (entries.length) {
      await git(['update-index', '-z', '--index-info'], { indexFile, stdin: entries.join('\0') + '\0' });
    }
    if (itaPaths.size) {
      const input = { indexFile, stdin: [...itaPaths].join('\0') + '\0' };
      // Git 2.50 gives assume-unchanged precedence when the flags are combined.
      await git(['update-index', '--no-assume-unchanged', '-z', '--stdin'], input);
      await git(['update-index', '--no-skip-worktree', '-z', '--stdin'], input);
    }
    return { indexFile, stageOutput };
  } catch (error) {
    await fs.rm(indexFile, { force: true });
    throw error;
  }
}

export async function gitCheckEnvironment(
  box: Sandbox, baseEnv: NodeJS.ProcessEnv, signal?: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  const gitDir = path.join(box.cwd, '.git');
  const { git, overrides, indexPath } = await collectGitConfigNeutralizers(box, gitDir, signal, { disableHooks: false });
  // Live commands may inspect other repositories, so replace only the fixture's index.
  let { indexFile } = await scrubbedIndex(git, indexPath, path.join(gitDir, '.aw-eval-index-' + randomUUID()), 'live');
  if (indexFile && indexPath) {
    try {
      if (process.platform === 'win32') await fs.chmod(indexPath, 0o600);
      await fs.rename(indexFile, indexPath);
      indexFile = undefined;
    } finally {
      if (indexFile) await fs.rm(indexFile, { force: true });
    }
  }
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
      '[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n\tlongpaths = true\n\tfsmonitor = false\n' +
      '[gc]\n\tauto = 0\n\tautoDetach = false\n[maintenance]\n\tauto = false\n\tautoDetach = false\n');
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
      await git(['commit', '--allow-empty', '-m', commit.message], { date });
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
  const { git, indexPath } = await collectGitConfigNeutralizers(box, gitDir, signal);
  const paths = new Set(checks.flatMap(x => x.kind === 'git-state' ? x.preservePaths ?? [] : []));
  // The fixture owns the primary worktree. Git lists it first, even with additional checkouts.
  const worktrees = (await git(['worktree', 'list', '--porcelain', '-z'])).split('\0\0').filter(Boolean);
  const worktreeCount = worktrees.length;
  const primary = worktrees[0].split('\0');
  const branch = primary.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? null;
  const head = primary.find(line => line.startsWith('HEAD '))?.slice(5);
  const headSha = head && !/^0+$/.test(head) ? head : null;
  const { indexFile, stageOutput } = await scrubbedIndex(
    git, indexPath, path.join(box.root, '.aw-git-index-' + randomUUID()), 'snapshot',
  );
  let statusPorcelain: string[];
  try {
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { indexFile });
    statusPorcelain = status.split('\0').filter(Boolean);
  } finally {
    if (indexFile) await fs.rm(indexFile, { force: true });
  }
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
    for (const entry of stageOutput.split('\0')) {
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
