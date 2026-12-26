import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { digest, ensure, envValue, EvalError, json, noLinks, relative, save, segment, walk } from '../common.js';
import { isRecord } from '../validate.js';
import type { EvalRunPlanV1, EvalWarning } from '../types.js';
import { insideProtectedRoot } from './files.js';

export interface EvalCacheOwnerV1 {
  readonly schemaVersion: 'aw.eval-cache-owner.v1';
  readonly kind: 'run' | 'compare';
  readonly createdAt: string;
}

export interface RunsCleanOptions {
  readonly root?: string;
  readonly olderThanMs: number;
  readonly dryRun?: boolean;
  readonly now?: () => number;
}

export interface RunsCleanResult {
  readonly schemaVersion: 'aw.eval-runs-clean.v1';
  readonly root: string;
  readonly olderThanMs: number;
  readonly dryRun: boolean;
  readonly plannedDelete?: readonly string[];
  readonly deleted: readonly string[];
  readonly keptRecentCount: number;
  readonly skippedReferencedCount: number;
  readonly skippedForeignCount: number;
  readonly failedCount: number;
  readonly failed: ReadonlyArray<{ readonly dir: string; readonly reason: string }>;
}

const ownerFile = '.aw-eval-cache-owner.json';
const frozenPaths = '.aw-eval-cache-files.json';
const unsafe = 'cache root. Choose an absolute, real directory outside Git repositories, AW_HOME and configuration directories, distinct from HOME and the filesystem root.';
type PathApi = typeof path.posix | typeof path.win32;

function configRoots(env: NodeJS.ProcessEnv, api: PathApi, home: string, config?: string) {
  const windows = api === path.win32;
  const get = (name: string) => envValue(env, name, windows);
  const pi = get('PI_CODING_AGENT_DIR') || api.join(home, '.pi', 'agent');
  const roots = [
    get('AW_HOME') || api.join(home, '.aw'), get('CODEX_HOME') || api.join(home, '.codex'),
    get('CLAUDE_CONFIG_DIR') || api.join(home, '.claude'), get('GROK_HOME') || api.join(home, '.grok'),
    get('COPILOT_HOME') || api.join(home, '.copilot'), api.join(home, '.agents', 'skills'),
    api.join(home, '.gemini'), api.join(get('XDG_CONFIG_HOME') || api.join(home, '.config'), 'opencode'),
    pi.startsWith('file://') ? fileURLToPath(pi, { windows }) : pi.replace(/^~(?=[\\/]|$)/, () => home),
  ];
  for (const file of [config, get('AW_SKILL_EVAL_CONFIG')])
    if (file && api.isAbsolute(file)) roots.push(api.dirname(file));
  for (const base of [get('XDG_CONFIG_HOME'), windows ? get('APPDATA') : api.join(home, '.config')]) {
    if (!base || !api.isAbsolute(base)) continue;
    // A portable home can itself be the config base. Its ordinary children remain usable.
    roots.push(api.relative(base, home) ? base : api.join(base, 'aw-skill-eval'));
  }
  return roots;
}

export function resolveDefaultEvalRunsRoot(
  env: NodeJS.ProcessEnv = process.env,
  { platform = process.platform, pathApi: api = platform === 'win32' ? path.win32 : path.posix }:
    { pathApi?: PathApi; platform?: NodeJS.Platform } = {},
): string {
  return cacheRoot(env, api, platform, envValue(env, 'AW_SKILL_EVAL_CACHE_DIR', api === path.win32));
}

function cacheRoot(env: NodeJS.ProcessEnv, api: PathApi, platform: NodeJS.Platform, override?: string) {
  const windows = api === path.win32;
  const get = (name: string) => envValue(env, name, windows);
  const home = get(windows ? 'USERPROFILE' : 'HOME') || os.homedir();
  const base = windows ? get('LOCALAPPDATA') : get('XDG_CACHE_HOME') || api.join(home, '.cache');
  const raw = override ?? base;
  ensure(raw && api.isAbsolute(raw) && (!windows || /^[a-z]:[\\/]/i.test(raw)), unsafe);
  const parts = raw.slice(api.parse(raw).root.length).split(windows ? /[\\/]/ : '/').filter(Boolean);
  if (parts.length) relative(parts.join('/'), false);
  const root = override === undefined ? api.join(raw, 'aw-skill-eval', 'runs') : api.resolve(raw);
  const key = (value: string) => platform === 'darwin' ? value.toLowerCase() : value;
  ensure(root !== api.parse(root).root && api.relative(key(home), key(root)) &&
    !insideProtectedRoot(key(root), configRoots(env, api, home).map(key), api), unsafe);
  // Skip filesystem access only for a foreign path dialect in pure path tests.
  if (api === path) {
    const chain: string[] = [];
    for (let dir = root; dir !== api.dirname(dir); dir = api.dirname(dir)) chain.push(dir);
    for (const dir of chain.reverse()) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) break;
      ensure(stat.isDirectory() && !lstatSync(api.join(dir, '.git'), { throwIfNoEntry: false }), unsafe);
    }
  }
  return root;
}

// Reserve the name at publication time. Creating the destination here would break atomic rename.
export function allocateDefaultRunDir(root: string, slug: string, now = Date.now): string {
  const stamp = new Date(now()).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  return path.join(root, stamp + '-' + segment(slug) + '-' + randomBytes(3).toString('hex'));
}

export async function canonicalizeExistingAncestor(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = await fs.realpath(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function protectedPath(out: string, extra: string[], config?: string) {
  const home = envValue(process.env, process.platform === 'win32' ? 'USERPROFILE' : 'HOME') || os.homedir();
  const roots = [...extra, ...configRoots(process.env, path, home, config)];
  const canonical = await Promise.all(roots.map(async root => {
    try {
      return await canonicalizeExistingAncestor(root);
    } catch (error) {
      if (!['ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      return path.resolve(root);
    }
  }));
  const value = await canonicalizeExistingAncestor(out);
  return insideProtectedRoot(value, canonical) || !path.relative(await canonicalizeExistingAncestor(home), value);
}

async function checkedRoot(root?: string, extra: string[] = [], config?: string) {
  try {
    const resolved = root === undefined ? resolveDefaultEvalRunsRoot() : cacheRoot(process.env, path, process.platform, root);
    await noLinks(resolved);
    ensure(!await protectedPath(resolved, extra, config), unsafe);
    return resolved;
  } catch {
    throw new EvalError('invalidArguments', 'Invalid ' + unsafe, 2);
  }
}

export function pluginRoots(plan: Pick<EvalRunPlanV1, 'variants'>) {
  return plan.variants.flatMap(({ subject }) => subject?.kind === 'aw-plugins' ? [subject.workspaceRoot!] : []);
}

export async function outputLocation(
  out: string | undefined, protectedRoots: string[], config?: string,
): Promise<{ defaultOutputRoot?: string; warning?: EvalWarning }> {
  try {
    if (out === undefined) return { defaultOutputRoot: await checkedRoot(undefined, protectedRoots, config) };
    if (!protectedRoots.length || !await protectedPath(out, protectedRoots, config)) return {};
  } catch {
    // The warning is public. Do not echo environment or configuration values.
  }
  return { warning: { code: 'unsafeOutputDirectory', severity: 'blocking', scope: 'plan',
    message: 'Choose --out outside plugin workspaces, AW_HOME and user or platform configuration directories. For automatic output, set AW_SKILL_EVAL_CACHE_DIR to a real absolute cache directory outside Git repositories.' } };
}

// These trees include arbitrary names from setup commands and materialized plugins.
// Record their path set independently of resume fingerprints, without copying file contents.
const variableTree = /^(subjects|case-workspaces|case-path-fixtures|expected-files)(\/|$)/;
export async function markCache(stage: string, kind: EvalCacheOwnerV1['kind']) {
  const owner: EvalCacheOwnerV1 = { schemaVersion: 'aw.eval-cache-owner.v1', kind, createdAt: new Date().toISOString() };
  if (kind === 'run') {
    const names: string[] = [];
    await walk(stage, async (name, dir) => {
      if (variableTree.test(name)) names.push(name + (dir ? '/' : ''));
    });
    await save(path.join(stage, frozenPaths), digest(names.sort()));
  }
  await save(path.join(stage, ownerFile), owner);
}

const physical = (dir: string) => readDirectoryEntries(dir, { osMetadata: 'include' });
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};

async function ownerAt(dir: string): Promise<EvalCacheOwnerV1 | undefined> {
  const file = path.join(dir, ownerFile);
  const stat = await fs.lstat(file).catch(missing);
  if (!stat?.isFile() || stat.nlink !== 1) return;
  const data = await json(file).catch(error => {
    if (!(error instanceof SyntaxError)) throw error;
  });
  if (!isRecord(data) || data.schemaVersion !== 'aw.eval-cache-owner.v1' ||
    (data.kind !== 'run' && data.kind !== 'compare') ||
    typeof data.createdAt !== 'string' || !Number.isFinite(Date.parse(data.createdAt)) ||
    new Date(data.createdAt).toISOString() !== data.createdAt) return;
  return { schemaVersion: data.schemaVersion, kind: data.kind, createdAt: data.createdAt };
}

type Phase = 'run' | 'regrade' | 'compare';
async function journalState(dir: string, phase: Phase, cutoff: number) {
  const file = path.join(dir, 'progress.jsonl');
  const stat = await fs.lstat(file).catch(missing);
  if (!stat?.isFile() || stat.nlink !== 1) return 'unknown';
  const data = await fs.readFile(file, 'utf8');
  let last: unknown;
  let old = true, matched = false;
  for (const line of data.split('\n')) {
    if (!line.trim()) continue;
    try {
      last = JSON.parse(line);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
    if (!isRecord(last) || typeof last.t !== 'number' || !Number.isFinite(last.t) || last.t >= cutoff) old = false;
    if (isRecord(last) && last.phase === phase) matched = true;
  }
  if (last === undefined && data.trim()) return 'corrupt';
  if (!matched) return 'unknown';
  return old && isRecord(last) && last.phase === phase && (last.status === 'settled' || last.status === 'aborted')
    ? 'expired' : 'active';
}

async function expired(dir: string, phase: Phase, cutoff: number) {
  const state = await journalState(dir, phase, cutoff);
  if (state === 'corrupt') throw new SyntaxError('Unreadable progress journal');
  return state === 'expired';
}

async function referenceKeys(dir: string) {
  const real = await canonicalizeExistingAncestor(dir);
  const keys = [process.platform === 'linux' ? real : real.toLowerCase()];
  const stat = await fs.lstat(real, { bigint: true }).catch(missing);
  if (stat?.isDirectory()) keys.push(`inode:${stat.dev}:${stat.ino}`);
  return keys;
}

// A comparison may be explicitly located under the cache, with no owner marker.
// Source identities are only used to exclude candidates, never as deletion targets.
async function references(root: string, cutoff: number) {
  const entries = await physical(root).catch(missing) ?? [];
  const refs = new Set<string>();
  let staging = false;
  const failed = new Set<string>();
  async function visit(dir: string, nestedComparison = false): Promise<void> {
    const children = await physical(dir);
    const owner = children.some(child => child.name === ownerFile) ? await ownerAt(dir) : undefined;
    // An explicit --out may be grouped under a foreign directory or added to an old run.
    // Frozen inputs and trial artifacts can contain arbitrary comparison-like files.
    if (!nestedComparison) for (const child of children) {
      if (!child.isDirectory()) continue;
      const subdir = path.join(dir, child.name);
      if (owner?.kind === 'run') {
        if (variableTree.test(child.name) || child.name === 'trials' || child.name === 'grades') continue;
        if (child.name === 'comparisons') {
          for (const cmp of await physical(subdir))
            if (cmp.isDirectory()) await visit(path.join(subdir, cmp.name), true);
          continue;
        }
      }
      await visit(subdir);
    }
    if (!children.some(child => child.name === 'compare.snapshot.json')) return;
    const state = await journalState(dir, 'compare', cutoff);
    if ((!owner || Date.parse(owner.createdAt) < cutoff) && state === 'expired') return;
    const file = path.join(dir, 'compare.snapshot.json');
    const stat = await fs.lstat(file);
    const snapshot = stat.isFile() && stat.nlink === 1 ? await json(file).catch(error => {
      if (!(error instanceof SyntaxError)) throw error;
    }) : undefined;
    if (!isRecord(snapshot) || typeof snapshot.root !== 'string' || typeof snapshot.other !== 'string' ||
        !path.isAbsolute(snapshot.root) || !path.isAbsolute(snapshot.other)) {
      ensure(!nestedComparison && owner?.kind !== 'compare' && state !== 'active', 'comparison sources');
      return;
    }
    for (const source of [snapshot.root, snapshot.other])
      for (const key of await referenceKeys(source)) refs.add(key);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.stage-')) { staging = true; continue; }
    const dir = path.join(root, entry.name);
    try {
      await visit(dir);
    } catch {
      // Without readable source identities we cannot prove a run is unreferenced.
      failed.add(dir);
    }
  }
  const referenced = async (dir: string) => refs.size > 0 && (await referenceKeys(dir)).some(key => refs.has(key));
  return { entries, referenced, staging, failed };
}

const runFiles = new Set([ownerFile, frozenPaths, 'progress.jsonl', 'plan.snapshot.json', 'suites.snapshot.json',
  'run.fingerprint.json', 'trials.json']);
const comparisonFiles = new Set(['compare.snapshot.json', 'comparison.json', 'summary.json', 'reveal-map.json', 'progress.jsonl']);
const gradeFiles = new Set(['grade.snapshot.json', 'grade.json', 'summary.json', 'progress.jsonl', 'suites.snapshot.json']);
const trialFiles = new Set(['trial-meta.json', 'trajectory.jsonl', 'final-output.md', 'workspace-diff.json',
  'workspace-diff.patch', 'git-state.json', 'live-checks.json']);

function comparisonEntry(name: string, dir: boolean) {
  return dir ? name === '.pairs' : comparisonFiles.has(name) || /^\.pairs\/p[1-9]\d*(\.reveal)?\.json$/.test(name);
}

function addParents(names: Set<string>, name: string) {
  for (let parent = path.posix.dirname(name); parent !== '.' && parent !== '/'; parent = path.posix.dirname(parent))
    names.add(parent + '/');
  names.add(name);
}

async function knownRunTree(dir: string, entries: Map<string, boolean>) {
  const frozen: string[] = [];
  const known = new Set<string>(runFiles);
  const journals = new Map<string, Phase>();
  const add = (name: string, folder: boolean) => addParents(known, folder ? name + '/' : name);
  if (entries.get('trials.json') === false) {
    const refs = await json(path.join(dir, 'trials.json'));
    if (!Array.isArray(refs)) return;
    for (const ref of refs) {
      if (!isRecord(ref) || typeof ref.trialPath !== 'string' || !/^trials\/[^/]+\/[^/]+\/attempt-\d+$/.test(ref.trialPath)) return;
      const trial = relative(ref.trialPath, false);
      add(trial, true);
      for (const file of trialFiles) add(trial + '/' + file, false);
      add(trial + '/artifacts', true);
      const diff = trial + '/workspace-diff.json';
      if (entries.get(diff) !== false) continue;
      const changes = await json(path.join(dir, diff));
      if (!Array.isArray(changes)) return;
      for (const item of changes) {
        if (!isRecord(item) || typeof item.path !== 'string') return;
        if (item.kind !== 'deleted') add(trial + '/artifacts/' + relative(item.path, false), item.entryType === 'dir');
      }
    }
  }
  for (const [name, folder] of entries) {
    if (variableTree.test(name)) {
      frozen.push(name + (folder ? '/' : ''));
      continue;
    }
    if (known.has(name + (folder ? '/' : ''))) continue;
    const [group, id, ...rest] = name.split('/');
    if (group !== 'grades' && group !== 'comparisons') return;
    if (!id) { if (!folder) return; continue; }
    const nested = group + '/' + id;
    if (!rest.length) {
      if (!folder) return;
      journals.set(nested, group === 'grades' ? 'regrade' : 'compare');
      if (group === 'grades' && entries.get(nested + '/suites.snapshot.json') === false) {
        const suites = await json(path.join(dir, nested, 'suites.snapshot.json'));
        if (!Array.isArray(suites)) return;
        for (const suite of suites) {
          if (!isRecord(suite) || !Array.isArray(suite.cases)) return;
          for (const c of suite.cases) {
            if (!isRecord(c) || typeof c.caseDir !== 'string' || !isRecord(c.expectedHashes)) return;
            for (const file of Object.keys(c.expectedHashes))
              add(nested + '/expected-files/' + relative(c.caseDir + '/' + file, false), false);
          }
        }
      }
      continue;
    }
    const child = rest.join('/');
    if (group === 'comparisons' ? comparisonEntry(child, folder)
      : folder ? child === '.items' : gradeFiles.has(child) || /^\.items\/\d+\.json$/.test(child)) continue;
    return;
  }
  if (frozen.length && (entries.get(frozenPaths) !== false ||
    await json(path.join(dir, frozenPaths)) !== digest(frozen.sort()))) return;
  return journals;
}

async function inspect(dir: string, cutoff: number) {
  await noLinks(dir);
  if (!(await fs.lstat(dir)).isDirectory()) return 'foreign';
  const owner = await ownerAt(dir);
  if (!owner) return 'foreign';
  const entries = new Map<string, boolean>();
  await walk(dir, async (name, folder) => {
    ensure(!path.posix.basename(name).startsWith('.stage-'), 'staging directory');
    entries.set(name, folder);
  });
  if (owner.kind === 'run') {
    const journals = await knownRunTree(dir, entries);
    if (!journals) return 'foreign';
    for (const [nested, phase] of journals)
      if (!await expired(path.join(dir, nested), phase, cutoff)) return 'recent';
  } else {
    for (const [name, folder] of entries)
      if (name !== ownerFile && !comparisonEntry(name, folder)) return 'foreign';
  }
  if (Date.parse(owner.createdAt) >= cutoff || !await expired(dir, owner.kind, cutoff)) return 'recent';
  return entries;
}

// Never recursively remove a directory. Entries arriving after inspection must survive.
async function removeKnown(dir: string, entries: Map<string, boolean>) {
  entries.delete(ownerFile);
  const removal = [...entries].reverse();
  removal.push([ownerFile, false]);
  for (const [name, directory] of removal) {
    const file = path.join(dir, name);
    if (directory) {
      await fs.rmdir(file);
      continue;
    }
    await noLinks(file);
    const stat = await fs.lstat(file);
    ensure(stat.isFile() && stat.nlink === 1, 'changed cache entry');
    if (!(stat.mode & 0o200)) {
      if (process.platform === 'win32') {
        // A read-only Windows handle lacks FILE_WRITE_ATTRIBUTES.
        await fs.chmod(file, 0o600);
      } else {
        const handle = await fs.open(file, 'r');
        try {
          const current = await handle.stat();
          ensure(current.isFile() && current.nlink === 1 && current.ino === stat.ino && current.dev === stat.dev, 'changed cache file');
          await handle.chmod(0o600);
        } finally {
          await handle.close();
        }
      }
    }
    await fs.unlink(file);
  }
  await fs.rmdir(dir);
}

export async function cleanEvalRuns(options: RunsCleanOptions): Promise<RunsCleanResult> {
  const { olderThanMs, dryRun = false, now = Date.now } = options;
  ensure(Number.isSafeInteger(olderThanMs) && olderThanMs >= 0, 'retention. Use a non-negative duration.');
  const cutoff = now() - olderThanMs;
  ensure(Number.isFinite(cutoff), 'retention cutoff');
  const root = await checkedRoot(options.root);
  const initial = await references(root, cutoff);
  const plannedDelete: string[] = [], deleted: string[] = [];
  const failed: { dir: string; reason: string }[] = [];
  let keptRecentCount = 0, skippedForeignCount = 0, skippedReferencedCount = 0;
  for (const entry of initial.entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const dir = path.join(root, entry.name);
    try {
      if (initial.failed.has(dir)) throw new Error();
      if (!entry.isDirectory() || entry.name.startsWith('.stage-')) { skippedForeignCount++; continue; }
      const first = await inspect(dir, cutoff);
      if (first === 'foreign') { skippedForeignCount++; continue; }
      if (first === 'recent') { keptRecentCount++; continue; }
      if (await initial.referenced(dir)) { skippedReferencedCount++; continue; }
      if (initial.staging || initial.failed.size) { keptRecentCount++; continue; }
      if (dryRun) { plannedDelete.push(dir); continue; }
      const current = await references(root, cutoff);
      if (await current.referenced(dir)) { skippedReferencedCount++; continue; }
      if (current.staging || current.failed.size) { keptRecentCount++; continue; }
      const checked = await inspect(dir, cutoff);
      if (checked === 'foreign') { skippedForeignCount++; continue; }
      if (checked === 'recent') { keptRecentCount++; continue; }
      await removeKnown(dir, checked);
      deleted.push(dir);
    } catch (error) {
      if (error instanceof EvalError) skippedForeignCount++;
      else failed.push({ dir, reason: 'Could not verify or remove this directory. Check journals, snapshots and permissions before retrying.' });
    }
  }
  return { schemaVersion: 'aw.eval-runs-clean.v1', root, olderThanMs, dryRun, ...(dryRun && { plannedDelete }),
    deleted, keptRecentCount, skippedReferencedCount, skippedForeignCount, failedCount: failed.length, failed };
}
