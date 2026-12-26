import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as engine from '../../src/index.js';
import { fixture, fixturePlan, invoke, suiteDoc, temp, write } from './run-helpers.js';

const age = 14 * 86_400_000;
const cutoff = Date.UTC(2025, 0, 1);
const old = cutoff - 1;
const now = () => cutoff + age;
const marker = '.aw-eval-cache-owner.json';

it('validates cache roots using the target OS, including case, drives and reserved segments', () => {
  const posix = (override?: string) => engine.resolveDefaultEvalRunsRoot({
    HOME: '/home/me', XDG_CACHE_HOME: '/data', AW_HOME: '/app', AW_SKILL_EVAL_CACHE_DIR: override,
  }, { platform: 'linux', pathApi: path.posix });
  expect(posix()).toBe('/data/aw-skill-eval/runs');
  expect(posix('/application/cache')).toBe('/application/cache');
  for (const value of ['/', '/home/me', '/app/run', '/home/me/.codex/run', '/home/me/.config/cache', 'cache', '/data/../oops', '/data/nul'])
    expect(() => posix(value)).toThrow();
  const win = (override?: string) => engine.resolveDefaultEvalRunsRoot({
    userprofile: 'C:/Home', LocalAppData: 'C:/Local', APPDATA: 'C:/Roaming', aw_skill_eval_cache_dir: override,
  }, { platform: 'win32', pathApi: path.win32 });
  expect(win()).toBe('C:\\Local\\aw-skill-eval\\runs');
  expect(win('D:/store')).toBe('D:\\store');
  for (const value of ['C:/', 'c:/home', 'c:/HOME/.AW/data', 'C:/Roaming/aw-skill-eval', 'C:/Roaming/cache', 'D:runs', '/data', 'D:/CON.txt'])
    expect(() => win(value)).toThrow();
});

async function progress(dir: string, phase = 'run', status = 'settled', t = old) {
  await fs.mkdir(dir, { recursive: true });
  await write(dir, 'progress.jsonl', { phase, status, t, seq: 1 });
}

async function owned(root: string, name: string, t = old, kind = 'run') {
  const dir = path.join(root, name);
  await progress(dir, kind, 'settled', t);
  await write(dir, marker, { schemaVersion: 'aw.eval-cache-owner.v1', kind, createdAt: new Date(t).toISOString() });
  return dir;
}

it('allocates unique portable names and rejects unsafe physical roots before scanning', async () => {
  const dir = await temp();
  const a = engine.allocateDefaultRunDir(dir, 'demo', now);
  expect(path.basename(a)).toMatch(/^\d{8}-\d{6}-demo-[a-z0-9]{6}$/i);
  expect(engine.allocateDefaultRunDir(dir, 'demo', now)).not.toBe(a);
  const link = path.join(dir, 'alias');
  await fs.symlink(dir, link, 'junction');
  await fs.writeFile(path.join(dir, '.git'), 'gitdir: elsewhere');
  for (const root of ['relative', link, path.join(dir, 'cache'), path.parse(dir).root]) {
    await expect(engine.cleanEvalRuns({ root, olderThanMs: 0 })).rejects.toMatchObject({ code: 'invalidArguments' });
  }
});

it('rechecks terminal journals, strict age and live references, including unmarked comparisons', async () => {
  const root = await temp();
  const clean = (dryRun = false) => engine.cleanEvalRuns({ root, olderThanMs: age, now, dryRun });
  const expired = await owned(root, 'expired');
  await fs.writeFile(path.join(expired, 'plan.snapshot.json'), '{}', { mode: 0o444 });
  const a = await owned(root, 'a');
  const b = await owned(root, 'b');
  await owned(root, 'boundary', cutoff);
  await progress(path.join(await owned(root, 'active'), 'grades/v2'), 'regrade', 'started');
  await progress(path.join(await owned(root, 'blind'), 'comparisons/c2'), 'compare', 'aborted', cutoff);
  const cmp = await owned(root, 'compare', cutoff, 'compare');
  await write(cmp, 'compare.snapshot.json', { root: a, other: '/external' });
  const explicit = path.join(root, 'explicit');
  await progress(explicit, 'compare', 'started');
  await write(explicit, 'compare.snapshot.json', { root: b, other: '/external' });
  expect(await clean(true)).toEqual({
    schemaVersion: 'aw.eval-runs-clean.v1', root, olderThanMs: age, dryRun: true, plannedDelete: [expired],
    deleted: [], keptRecentCount: 4, skippedForeignCount: 1, skippedReferencedCount: 2, failedCount: 0, failed: [],
  });
  const result = await clean();
  expect(result).not.toHaveProperty('plannedDelete');
  expect(result.deleted).toEqual([expired]);
  expect((await clean()).deleted).toEqual([]);
  await progress(explicit, 'compare');
  expect((await clean()).deleted).toEqual([b]);
});

it('keeps sources referenced by explicit cross-run comparisons in a cache subfolder', async () => {
  const root = await temp();
  const source = await owned(root, 'source');
  const other = await owned(root, 'other');
  const grouped = await owned(root, 'grouped');
  const nested = path.join(grouped, 'extra');
  await progress(nested, 'compare', 'started');
  await write(nested, 'compare.snapshot.json', { root: other, other: path.join(root, 'external') });
  const cmp = path.join(root, 'manual', 'experiment');
  await progress(cmp, 'compare', 'started');
  await write(cmp, 'compare.snapshot.json', { root: source, other: path.join(root, 'external') });
  expect(await engine.cleanEvalRuns({ root, olderThanMs: age, now, dryRun: true })).toMatchObject({
    plannedDelete: [], skippedReferencedCount: 2, skippedForeignCount: 2,
  });
});

it('protects both sources through equivalent Unicode cache root spellings', async ({ skip }) => {
  const root = path.join(await temp(), 'café');
  const alias = root.normalize('NFD');
  const a = await owned(root, 'left');
  const b = await owned(root, 'right');
  const stat = await fs.stat(root, { bigint: true });
  const other = await fs.stat(alias, { bigint: true }).catch(() => undefined);
  if (other?.ino !== stat.ino || other.dev !== stat.dev) return skip();
  const cmp = path.join(root, 'manual/cmp');
  await progress(cmp, 'compare', 'started');
  await write(cmp, 'compare.snapshot.json', { root: a, other: b });
  for (const spelling of [root, alias]) {
    const options = { root: spelling, olderThanMs: age, now };
    expect.soft(await engine.cleanEvalRuns({ ...options, dryRun: true })).toMatchObject({
      plannedDelete: [], skippedReferencedCount: 2, failedCount: 0,
    });
    expect(await engine.cleanEvalRuns(options)).toMatchObject({ deleted: [], skippedReferencedCount: 2, failedCount: 0 });
  }
  await Promise.all([fs.access(a), fs.access(b)]);
});

it('ignores comparison filenames in frozen business inputs and ordinary foreign fixtures', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'cache');
  const source = await owned(root, 'old');
  const files = { 'compare.snapshot.json': '{}', 'progress.jsonl': JSON.stringify({ phase: 'compare', status: 'started', t: cutoff }) };
  await write(cwd, 'external/s.json', { ...suiteDoc, cases: [{
    id: 'one', prompt: 'go', workspace: { files }, checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }],
  }] });
  await write(cwd, 'plan.json', { ...fixturePlan(cwd, 'local'), trials: 1, variants: [{ id: 'plain', subject: { kind: 'none' } }] });
  vi.stubEnv('AW_SKILL_EVAL_CACHE_DIR', root);
  try {
    const { outputDir } = await engine.runPlan(path.join(cwd, 'plan.json'), undefined, { noConfig: true });
    const notes = path.join(root, 'notes/fixtures');
    await fs.mkdir(notes, { recursive: true });
    await write(notes, 'compare.snapshot.json', {});
    const result = await engine.cleanEvalRuns({ root, olderThanMs: 0, now: () => Date.now() + 1 });
    expect(result.failed).toEqual([]);
    expect(result.deleted.sort()).toEqual([source, outputDir].sort());
    await fs.access(path.join(notes, 'compare.snapshot.json'));
  } finally {
    vi.unstubAllEnvs();
  }
});

it('retains possible sources when an active unmarked comparison has a corrupt snapshot', async () => {
  const root = await temp();
  const source = await owned(root, 'old');
  const cmp = path.join(root, 'manual');
  await progress(cmp, 'compare', 'started');
  await fs.writeFile(path.join(cmp, 'compare.snapshot.json'), '{');
  expect(await engine.cleanEvalRuns({ root, olderThanMs: age, now })).toMatchObject({
    deleted: [], keptRecentCount: 1, failed: [{ dir: cmp }],
  });
  await fs.access(source);
});

it('counts a run with its own live nested comparison as recent', async () => {
  const root = await temp();
  const source = await owned(root, 'source');
  const cmp = path.join(source, 'comparisons/c1');
  await progress(cmp, 'compare', 'started');
  await write(cmp, 'compare.snapshot.json', { root: source, other: source });
  expect(await engine.cleanEvalRuns({ root, olderThanMs: age, now })).toMatchObject({
    deleted: [], keptRecentCount: 1, skippedReferencedCount: 0, failedCount: 0,
  });
});

it('requires an old final lifecycle event after replaying truncated journal lines', async () => {
  const root = await temp();
  const resumed = await owned(root, 'resumed');
  for (const [dir, t, status] of [[resumed, old, 'settled'], [await owned(root, 'live'), old, 'started'],
    [await owned(root, 'recent'), cutoff, 'settled']] as const) {
    const event = (seq: number, t: number, status: string) => JSON.stringify({ seq, t, phase: 'run', status });
    await fs.writeFile(path.join(dir, 'progress.jsonl'), [event(1, t, 'started'), '{"seq":', event(2, old, status)].join('\n'));
  }
  expect(await engine.cleanEvalRuns({ root, olderThanMs: age, now })).toMatchObject({
    deleted: [resumed], keptRecentCount: 2, failedCount: 0,
  });
});

it('preserves unknown files, OS metadata, active stages, links and foreign owners', async () => {
  const root = await temp();
  const outside = await temp();
  const file = path.join(outside, 'frozen');
  await fs.writeFile(file, 'protect', { mode: 0o444 });
  await fs.link(file, path.join(await owned(root, 'hard'), 'plan.snapshot.json'));
  await fs.symlink(outside, path.join(root, 'alias'), 'junction');
  await fs.symlink(outside, path.join(await owned(root, 'link'), 'subjects'), 'junction');
  await fs.mkdir(path.join(await owned(root, 'staged'), 'grades/.stage-abc'), { recursive: true });
  await write(await owned(root, 'mine'), 'notes.txt', {});
  await write(await owned(root, 'metadata'), '.DS_Store', {});
  await write(await owned(root, 'invalid'), marker, { schemaVersion: 'aw.eval-cache-owner.v2' });
  await progress(path.join(root, 'unowned'));
  await write(await owned(root, 'invalid-date'), marker, {
    schemaVersion: 'aw.eval-cache-owner.v1', kind: 'run', createdAt: '1',
  });
  const clean = () => engine.cleanEvalRuns({ root, olderThanMs: age, now });
  expect(await clean()).toMatchObject({ deleted: [], skippedForeignCount: 9 });
  expect((await fs.stat(file)).mode & 0o200).toBe(0);
  await owned(root, 'candidate');
  await fs.mkdir(path.join(root, '.stage-new'));
  expect((await clean()).deleted).toEqual([]);
});

it('detects a comparison started after the first root scan before deleting its source', async () => {
  const root = await temp();
  const source = await owned(root, 'source');
  const read = fs.readFile;
  const spy = vi.spyOn(fs, 'readFile').mockImplementationOnce(async (file, options) => {
    const bytes = await read(file, options);
    const cmp = await owned(root, 'new', cutoff, 'compare');
    await write(cmp, 'compare.snapshot.json', { root: source, other: '/external' });
    return bytes;
  });
  try {
    expect(await engine.cleanEvalRuns({ root, olderThanMs: age, now })).toMatchObject({
      skippedReferencedCount: 1, deleted: [],
    });
  } finally {
    spy.mockRestore();
  }
});

it('returns a partial failure receipt and still deletes other expired runs', async () => {
  const root = await temp();
  const bad = await owned(root, 'broken');
  await fs.writeFile(path.join(bad, 'progress.jsonl'), '{truncated');
  const good = await owned(root, 'good');
  const cwd = await temp();
  const clean = (...args: string[]) => invoke(cwd, 'runs', 'clean', '--root', root, ...args);
  for (const invalid of ['-2h', '2', '1.2s', '10x', '9999999999999999d'])
    expect(clean('--older-than=' + invalid)).toMatchObject({ exit: 2, data: { code: 'invalidArguments' } });
  expect(clean('--older-than', '24h', '--dry-run').data.olderThanMs).toBe(86_400_000);
  expect(clean('--older-than', '0s')).toMatchObject({
    exit: 1, data: { schemaVersion: 'aw.eval-runs-clean.v1', root, dryRun: false, olderThanMs: 0, deleted: [good],
      keptRecentCount: 0, skippedForeignCount: 0, skippedReferencedCount: 0, failedCount: 1,
      failed: [{ dir: bad, reason: expect.any(String) }] },
  });
  expect(await fs.readdir(root)).toEqual(['broken']);
});
