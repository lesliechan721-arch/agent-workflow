import { statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCanonicalDirectoryDigest } from '@lesliechan721/aw-plugin-core/skill-digest';
import { copyTree, isPathInside, ensure, EvalError, json, processCleanupError, safePath, save, sha, walk, withCleanup } from '../common.js';
import { execute } from '../drivers/process.js';
import type { ResolvedCase, ResolvedSuite } from '../suite/index.js';
import type { Subject } from '../materialize/index.js';
import { excludeProjections, initGit } from './git-fixture.js';
import { environmentRedactor, sandbox, type Sandbox } from './environment.js';

export async function freezeExpected(root: string, source: string, c: ResolvedCase) {
  for (const [name, hash] of Object.entries(c.expectedHashes)) {
    const bytes = await fs.readFile(await safePath(source, name));
    ensure(sha(bytes) === hash, 'changed expected file');
    const dest = path.join(root, 'expected-files', c.caseDir, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, bytes);
  }
}

async function prepend(box: Sandbox, root: string, c: ResolvedCase) {
  const dirs: string[] = [];
  for (const i of c.pathHashes.keys()) {
    const dir = path.join(box.root, 'path-fixtures', String(i));
    await copyTree(await safePath(root, `case-path-fixtures/${c.caseDir}/${i}`), dir);
    dirs.push(dir);
  }
  box.env.PATH = [...dirs, ...(box.env.PATH ? [box.env.PATH] : [])].join(path.delimiter);
}

async function writeBinShim(dir: string, name: string, target: string) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.resolve(target);
  const isJs = /\.[mc]?js$/i.test(file);
  if (process.platform === 'win32') {
    const body = isJs
      ? '@echo off\r\n"' + process.execPath + '" "' + file + '" %*\r\n'
      : '@echo off\r\n"' + file + '" %*\r\n';
    await fs.writeFile(path.join(dir, name + '.cmd'), body);
  } else {
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    const prefix = isJs ? quote(process.execPath) + ' ' : '';
    await fs.writeFile(path.join(dir, name), '#!/bin/sh\nexec ' + prefix + quote(file) + ' "$@"\n', {
      mode: 0o755,
    });
  }
}

export function createEvalBinResolver(sibling: string): () => string | undefined {
  // A concurrent rebuild can temporarily remove dist/bin.js between trials.
  let defaultBin: string | undefined;
  try {
    if (statSync(sibling, { throwIfNoEntry: false })?.isFile()) defaultBin = sibling;
  } catch {
    defaultBin = undefined;
  }
  return () => {
    const override = process.env.AW_SKILL_EVAL_BIN;
    return override ? path.resolve(override) : defaultBin;
  };
}

const resolveEvalBin = createEvalBinResolver(fileURLToPath(new URL('../bin.js', import.meta.url)));

export async function prepareSetupCommand(
  tempRoot: string,
  index: number,
  command: string,
  platform: NodeJS.Platform = process.platform,
  prefix: 'setup' | 'git-setup' = 'setup',
): Promise<string[]> {
  if (platform !== 'win32') return ['/bin/sh', '-c', command];
  const name = `${prefix}-${index}.cmd`;
  await fs.writeFile(
    path.join(tempRoot, name),
    `@echo off\r\n${command.replace(/\r\n|\r|\n/g, '\r\n')}\r\n`,
    { encoding: 'utf8', flag: 'wx' },
  );
  // temp.cwd is always <temp.root>/trialWork, so ..\setup-<index>.cmd avoids host TEMP
  // spaces/metacharacters and cmd.exe backslash-quote mismatches while staying outside cwd.
  return ['cmd.exe', '/d', '/v:off', '/c', `..\\${name}`];
}

export async function freezeCases(
  stage: string,
  sources: string[],
  suites: ResolvedSuite[],
  selected: ReadonlySet<ResolvedCase>,
  signal?: AbortSignal,
) {
  for (const name of ['expected-files', 'case-workspaces', 'case-path-fixtures'])
    await fs.mkdir(path.join(stage, name));
  for (const [index, suite] of suites.entries())
    for (const c of suite.cases) {
      const source = path.dirname(sources[index]);
      const work = path.join(stage, 'case-workspaces', c.caseDir);
      const workspace = c.workspace!;
      const capture = async (dir: string, out: string, hash: string) => {
        await copyTree(await safePath(source, dir), out, 'workspace');
        ensure((await computeCanonicalDirectoryDigest(out)) === hash, 'changed fixture');
      };
      await freezeExpected(stage, source, c);
      for (const [i, dir] of workspace.pathPrepend!.entries()) {
        await capture(dir, path.join(stage, 'case-path-fixtures', c.caseDir, String(i)), c.pathHashes[i]);
      }
      await fs.mkdir(work);
      if (workspace.fixtureDir) await capture(workspace.fixtureDir, work, c.fixtureHash!);
      for (const [name, content] of Object.entries(workspace.files!)) {
        const file = await safePath(work, name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
      }
      if (selected.has(c) && workspace.setupCommands!.length) {
        const temp = await sandbox(stage);
        await withCleanup(temp.dispose, async () => {
          ensure(path.dirname(temp.cwd) === temp.root, 'sandbox layout');
          await copyTree(work, temp.cwd);
          await prepend(temp, stage, c);
          for (const [cmdIndex, cmd] of workspace.setupCommands!.entries()) {
            const args = await prepareSetupCommand(temp.root, cmdIndex, cmd);
            const result = await execute(args, { cwd: temp.cwd, env: temp.env, signal }, c.timeoutMs).catch((error: unknown) => {
              const cleanup = processCleanupError(error);
              if (cleanup) throw new EvalError('processCleanupUnconfirmed', environmentRedactor()(cleanup.message));
              throw error;
            });
            if (result.exitCode !== 0) {
              throw new EvalError('invalidArguments', `Invalid setup command (exit ${result.exitCode})`, 2);
            }
          }
          await fs.rm(work, { recursive: true });
          await copyTree(temp.cwd, work, 'workspace');
        });
      }
    }
}

export async function instantiate(root: string, box: Sandbox, c: ResolvedCase, subject: Subject, signal?: AbortSignal) {
  const source = await safePath(root, subject.path);
  await copyTree(await safePath(root, 'case-workspaces/' + c.caseDir), box.cwd, 'workspace');
  if (c.workspace?.git) await initGit(box, c.workspace.git, c.timeoutMs, signal);
  await copyTree(path.join(source, 'workspace'), box.cwd);
  if (subject.claude && subject.skills.length) {
    await copyTree(path.join(box.cwd, '.agents/skills'), path.join(box.cwd, '.claude/skills'));
  }
  if (c.workspace?.git) await excludeProjections(box.cwd);
  const binDir = path.join(box.root, 'bin');
  let hasShim = false;
  const evalBin = resolveEvalBin();
  if (evalBin) {
    await writeBinShim(binDir, 'aw-skill-eval', evalBin);
    hasShim = true;
  }
  if (subject.executable) await copyTree(path.join(source, 'aw-home'), box.aw);
  if (process.env.AW_BIN) {
    await writeBinShim(binDir, 'aw', process.env.AW_BIN);
    hasShim = true;
  }
  if (hasShim) {
    box.env.PATH = box.env.PATH ? binDir + path.delimiter + box.env.PATH : binDir;
  }
  await prepend(box, root, c);
}

interface Entry {
  bytes?: Buffer;
  executable?: boolean;
}
export async function files(work: string, options?: { skipTopLevelGit?: boolean }) {
  const result = new Map<string, Entry>();
  await walk(work, async (name, dir) => {
    if (dir) {
      result.set(name, {});
      return;
    }
    const file = path.join(work, name);
    result.set(name, { bytes: await fs.readFile(file), executable: !!((await fs.stat(file)).mode & 0o111) });
  }, options);
  return result;
}
export interface Change {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  entryType?: 'file' | 'dir';
  before?: string;
  after?: string;
}

function hunk(data: Buffer | undefined, sign: string): string {
  if (!data?.length) return '';
  const text = data.toString('utf8');
  return (
    text
      .replace(/\n$/, '')
      .split('\n')
      .map((line) => sign + line + '\n')
      .join('') + (text.endsWith('\n') ? '' : '\\ No newline at end of file\n')
  );
}
export async function freezeDiff(
  stage: string,
  before: Map<string, Entry>,
  after: Map<string, Entry>,
  redact: (s: string) => string,
) {
  const changes: Change[] = [];
  const artifacts = path.join(stage, 'artifacts');
  await fs.mkdir(artifacts);
  let patch = '';
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(name);
    const b = after.get(name);
    if (a && b && !a.bytes && !b.bytes) continue;
    if (a?.bytes && b?.bytes && a.bytes.equals(b.bytes) && a.executable === b.executable) continue;
    ensure(
      redact(name) === name && !/(^|\/)(auth\.json|\.credentials\.json|antigravity-oauth-token)$/i.test(name),
      'credential artifact',
    );
    const directory = !(b ?? a)!.bytes;
    if (b && directory) await fs.mkdir(path.join(artifacts, name), { recursive: true });
    let bytes = b?.bytes;
    if (b && bytes) {
      // Preserve binary bytes while applying the same literal-secret filter.
      const text = bytes.toString('utf8');
      const clean = redact(text);
      if (clean !== text) bytes = Buffer.from(clean);
      const file = path.join(artifacts, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes, { mode: b.executable ? 0o755 : 0o644 });
    }
    changes.push({
      path: name,
      kind: !a ? 'added' : !b ? 'deleted' : 'modified',
      entryType: directory ? 'dir' : 'file',
      before: a?.bytes && sha(a.bytes),
      after: bytes && sha(bytes),
    });
    if (directory && !a?.bytes) {
      patch += (b ? '+ directory ' : '- directory ') + name + '/\n';
      continue;
    }
    patch += '--- ' + (a ? 'a/' + name : '/dev/null') + '\n+++ ' + (b ? 'b/' + name : '/dev/null') + '\n';
    const count = (data?: Buffer) => (data?.length ? data.toString().replace(/\n$/, '').split('\n').length : 0);
    patch +=
      a?.bytes?.includes(0) || bytes?.includes(0)
        ? 'Binary files differ\n'
        : '@@ -1,' + count(a?.bytes) + ' +1,' + count(bytes) + ' @@\n' + hunk(a?.bytes, '-') + hunk(bytes, '+');
  }
  await save(path.join(stage, 'workspace-diff.json'), changes);
  await fs.writeFile(path.join(stage, 'workspace-diff.patch'), redact(patch));
}

export async function restore(
  root: string, trial: string, box: Sandbox, c: ResolvedCase, subject: Subject, signal?: AbortSignal,
) {
  // Replay starts from the fixture repository. Final Git history and index live only in git-state.json.
  await instantiate(root, box, c, subject, signal);
  const changes = await json<Change[]>(await safePath(trial, 'workspace-diff.json'));
  // Clear old nodes deepest first, including file/directory replacements.
  for (const item of changes.filter(c => c.kind !== 'added').sort((a, b) => b.path.length - a.path.length)) {
    const dest = await safePath(box.cwd, item.path);
    if ((await fs.stat(dest)).isDirectory()) await fs.rmdir(dest);
    else await fs.unlink(dest);
  }
  await copyTree(await safePath(trial, 'artifacts'), box.cwd);
  return changes;
}

export function insideProtectedRoot(output: string, roots: readonly string[], pathApi = path): boolean {
  const key = (value: string) => pathApi === path && process.platform === 'darwin' ? value.toLowerCase() : value;
  return roots.some(root => isPathInside(key(root), key(output), { allowEqual: true, pathApi }));
}
