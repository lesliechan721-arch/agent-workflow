import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import { EvalError } from '../../src/common.js';
import * as subjects from '../../src/materialize/index.js';
import { fake, fixture, fixturePlan, invoke, suiteDoc, write } from './run-helpers.js';
import { trackProgress } from '../../src/runner/progress.js';
import * as engine from '../../src/index.js';

async function setup(prompts: string[], failFastConsecutiveErrors = 2) {
  const cwd = await fixture();
  const plan = {
    ...fixturePlan(cwd, 'recover'), trials: 1, concurrency: 1, failFastConsecutiveErrors,
    variants: [{ id: 'empty', subject: { kind: 'none' } }],
  };
  await write(cwd, 'plan.json', plan);
  await write(cwd, 'external/s.json', { ...suiteDoc, cases: prompts.map((prompt, i) => ({
    id: 'c' + i, prompt, checks: [{ id: 'read', kind: 'tool-trace', mustCall: ['read_file'] }],
  })) });
  return { cwd, plan, file: path.join(cwd, 'plan.json'), root: path.join(cwd, 'run') };
}

const lines = async (dir: string, file = 'progress.jsonl') =>
  (await fs.readFile(path.join(dir, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line));

it('discloses endpoints, unlocked effort and first fetch with no implicit probe', async () => {
  const { cwd } = await setup(['go']);
  const dry = (...args: string[]) => invoke(cwd, 'run', '--plan', 'plan.json', '--dry-run', ...args).data;
  const report = dry();
  expect(report).toMatchObject({ willFetchPricingCache: true, targets: [{ effectiveEndpoint: { channel: 'unknown' } }] });
  expect(report.warnings).toContainEqual(expect.objectContaining({ code: 'effortUnset', severity: 'warn', scope: 'target' }));
  expect(report.blockingReasons).not.toContain('effortUnset');
  expect(report.humanSummary).toMatch(/unknown.*定价/s);
  expect(dry('--no-pricing-fetch').willFetchPricingCache).toBe(false);
  expect(dry('--no-config').willFetchPricingCache).toBe(false);
  await expect(fs.stat(path.join(cwd, 'trace'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('requires a real read and successful tool result for an explicit probe, then deletes its sandbox', async () => {
  const { cwd } = await setup(['go']);
  const trace = path.join(cwd, 'trace');
  const probe = (mode: string) => invoke(cwd, 'doctor', '--probe', 'acp/custom:fake@low',
    '--acp-command', process.execPath, '--acp-command', fake, '--acp-command', mode, '--acp-command', trace);
  expect(probe('probe')).toMatchObject({ exit: 0, data: { ok: true, toolRoundTripOk: true, model: 'fake', effort: 'low' } });
  expect(probe('probe-error')).toMatchObject({ exit: 1, data: { ok: false, toolRoundTripOk: false } });
  const denied = probe('fail-session/prompt');
  expect(denied).toMatchObject({ exit: 1, data: { ok: false, diagnostic: expect.any(String) } });
  expect(denied.output).not.toContain('canary');
  expect(invoke(cwd, 'doctor', '--probe', 'missing')).toMatchObject({ exit: 2, data: { code: 'unknownPreset' } });
  for (const req of await lines(cwd, 'trace')) if (req.method === 'session/new')
    await expect(fs.stat(req.params.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['probe-write', false], ['probe-extra', true], ['probe-create', true], ['probe-modify', true], ['probe-delete', true],
] as const)('separates successful reads from final reply and filesystem integrity (%s)', async (mode, toolRoundTripOk) => {
  const result = await engine.probeAgent('acp/custom:fake', { acpCommand: [process.execPath, fake, mode] });
  expect(result).toMatchObject({ ok: false, toolRoundTripOk });
});

it('diagnoses host-shared login before starting the probe', async () => {
  const { cwd } = await setup(['go']);
  await fs.mkdir(path.join(cwd, '.copilot'));
  await write(cwd, '.copilot/config.json', { loggedInUsers: [{ host: 'github.com', login: 'tester' }] });
  try {
    for (const key of ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) vi.stubEnv(key, '');
    expect(invoke(cwd, 'doctor', '--probe', 'acp/copilot:fake')).toMatchObject({
      exit: 1, data: { ok: false, toolRoundTripOk: false, diagnostic: expect.stringMatching(/isolated HOME/i) },
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('drains after consecutive errors and resumes missing trials, then only errors with a monotone journal', async () => {
  const { cwd, root, file, plan } = await setup(['go', 'fail', 'fail', 'go']);
  const options = { noConfig: true, resume: root };
  await expect(engine.runPlan(file, root, { noConfig: true })).rejects.toMatchObject({ code: 'failFastTriggered', exit: 1 });
  expect(await lines(root)).toHaveLength(5);
  expect((await lines(root))[0]).toMatchObject({ phase: 'run', status: 'started' });
  expect((await lines(root)).at(-1)).toMatchObject({ phase: 'run', status: 'aborted', code: 'failFastTriggered' });
  const status = () => invoke(cwd, 'status', 'run').data;
  expect(status()).toMatchObject({ state: 'aborted', total: 4, completed: 1, errored: 2, remaining: 1 });
  const calls = async () => (await lines(cwd, 'trace')).filter(x => x.method === 'session/prompt').length;
  const resume = (...args: string[]) => invoke(cwd, 'run', '--plan', 'plan.json', '--resume', 'run', '--no-config', ...args);
  expect(resume('--dry-run')).toMatchObject({ exit: 0, data: { estimatedCalls: { subjectTrials: 1 } } });
  expect(await calls()).toBe(3);
  expect(resume().exit).toBe(0);
  expect(await calls()).toBe(4);
  await write(cwd, 'trace.fixed', true);
  expect(resume('--retry-errors').data.summary).toMatchObject({ completedCount: 4 });
  expect(await calls()).toBe(6);
  expect(status()).toMatchObject({ state: 'completed', completed: 4, errored: 0, remaining: 0, errorHistogram: {} });
  const log = await lines(root);
  expect(log.map(e => e.seq)).toEqual(log.map((_, i) => i + 1));
  await engine.runPlan(file, root, options);
  expect(await calls()).toBe(6);
  Object.assign(plan.targets[0].agent, { effort: 'high' });
  await write(cwd, 'plan.json', plan);
  for (const args of [[], ['--dry-run']])
    expect(resume(...args)).toMatchObject({ exit: 2, data: { code: 'resumeConfigMismatch' } });
});

it.each([[2, ['fail', 'go', 'fail']], [0, ['fail', 'fail', 'fail']]] as const)(
  'resets the failure sequence on success or disables it at zero (%s)', async (limit, prompts) => {
    const { root, file } = await setup([...prompts], limit);
    await engine.runPlan(file, root, { noConfig: true });
    expect((await lines(root)).at(-1)).toMatchObject({ status: 'settled' });
  });

it.each([false, true])('keeps the journal intact on resume cleanup failure (locked temp %s)', async locked => {
  const { root, file } = await setup(['go']);
  await engine.runPlan(file, root, { noConfig: true });
  const before = await lines(root);
  const spy = vi.spyOn(subjects, 'materialize').mockRejectedValueOnce(
    new ProviderProcessCleanupError('cleanup failed', undefined),
  );
  const remove = fs.rm;
  let retained: string | undefined;
  const rm = vi.spyOn(fs, 'rm').mockImplementation(async (dir, options) => {
    if (locked && typeof dir === 'string' && path.basename(dir).startsWith('eval-resume-')) {
      retained = dir;
      throw Object.assign(new Error('locked'), { code: 'EPERM' });
    }
    await remove(dir, options);
  });
  try {
    const preview = engine.dryRunPlan(file, { noConfig: true, resume: root });
    await expect(preview).rejects.toBeInstanceOf(EvalError);
    await expect(preview).rejects.toMatchObject({ code: 'processCleanupUnconfirmed', exit: 1 });
    if (locked) expect(retained).toBeDefined();
    expect(await lines(root)).toEqual(before);
  } finally {
    spy.mockRestore();
    rm.mockRestore();
    if (retained) await remove(retained, { recursive: true, force: true });
  }
});

it.each([true, false])('keeps an aborted journal write failure secondary only for cleanup=%s', async cleanup => {
  const cwd = await fixture();
  const error = cleanup ? new ProviderProcessCleanupError('cleanup', undefined) : new Error('ordinary');
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  const append = vi.spyOn(fs, 'appendFile');
  try {
    await expect(trackProgress(cwd, 'run', undefined, async () => {
      append.mockRejectedValueOnce(denied);
      throw error;
    })).rejects.toBe(cleanup ? error : denied);
    expect(append).toHaveBeenLastCalledWith(path.join(cwd, 'progress.jsonl'),
      expect.stringContaining('"status":"aborted"'), expect.anything());
  } finally {
    append.mockRestore();
  }
});

it.each([
  [new ProviderProcessCleanupError('cleanup failed', undefined), false, 'processCleanupUnconfirmed'],
  [new ProviderProcessCleanupError('cleanup failed', undefined), true, 'processCleanupUnconfirmed'],
  [new EvalError('processCleanupUnconfirmed'), false, 'processCleanupUnconfirmed'],
  [new EvalError('processCleanupUnconfirmed'), true, 'processCleanupUnconfirmed'],
  [new Error('processCleanupUnconfirmed'), true, 'interrupted'],
  [new Error('processCleanupUnconfirmed'), false, 'evaluationFailed'],
] as const)('journals %s with aborted=%s as %s and rethrows the original error', async (error, aborted, code) => {
  const cwd = await fixture();
  const controller = new AbortController();
  await expect(trackProgress(cwd, 'run', controller.signal, async () => {
    if (aborted) controller.abort('SIGINT');
    throw error;
  })).rejects.toBe(error);
  expect(await lines(cwd)).toMatchObject([{ status: 'started' }, { status: 'aborted', code }]);
});

it.each(['aborted', 'settled'] as const)('shows in-flight retries after %s before the first result', async status => {
  const { cwd } = await setup(['go']);
  await write(cwd, 'grade.snapshot.json', { total: 2 });
  const writer = new engine.ProgressWriter(cwd);
  await writer.append({ phase: 'grade', key: '0', status: 'completed', outcome: 'failed', durationMs: 15 });
  await writer.append({ phase: 'grade', key: '1', status: 'error', code: 'http401', durationMs: 50 });
  await writer.append({ phase: 'regrade', status });
  await trackProgress(cwd, 'regrade', undefined, async progress => {
    expect(await engine.readEvalStatus(cwd)).toMatchObject({
      state: 'running', total: 2, completed: 1, failed: 1, errored: 0, remaining: 1, errorHistogram: {},
    });
    await progress.append({ phase: 'grade', key: '1', status: 'completed', outcome: 'passed', durationMs: 5 });
    expect(await engine.readEvalStatus(cwd)).toMatchObject({
      state: 'running', completed: 2, failed: 1, errored: 0, remaining: 0, medianItemMs: 10,
    });
  }, ['1']);
});

it('keeps retained grade counts during a retry even if an earlier journal entry was lost', async () => {
  const { cwd } = await setup(['go']);
  await write(cwd, 'grade.snapshot.json', { total: 2 });
  await write(cwd, 'grade.json', { trials: [{ status: 'failed', checks: [] }, { status: 'error', checks: [] }] });
  await trackProgress(cwd, 'regrade', undefined, async () => {
    expect(await engine.readEvalStatus(cwd)).toMatchObject({
      state: 'running', total: 2, completed: 1, failed: 1, errored: 0, remaining: 1,
    });
  }, ['1']);
});

it('measures legacy journals from the first event regardless of file birth time', async () => {
  const { cwd } = await setup(['go']);
  await write(cwd, 'grade.snapshot.json', { total: 1 });
  const file = path.join(cwd, 'progress.jsonl');
  const t = Date.now() - 500;
  await fs.writeFile(file, [
    { phase: 'grade', seq: 1, t, key: '0', status: 'completed', durationMs: 25 },
    { phase: 'regrade', seq: 2, t: t + 25, status: 'settled' },
  ].map(e => JSON.stringify(e)).join('\n'));
  expect((await engine.readEvalStatus(cwd)).elapsedMs).toBe(25);
});

it('reads incomplete and running status without writes and deduplicates retries when estimating ETA', async () => {
  const { cwd } = await setup(['go']);
  await write(cwd, 'grade.snapshot.json', { total: 4 });
  expect(await engine.readEvalStatus(cwd)).toMatchObject({ mode: 'regrade', state: 'incomplete' });
  const writer = new engine.ProgressWriter(cwd);
  await Promise.all(['error', 'completed', 'error'].map((status, i) => writer.append({
    phase: 'grade', key: i < 2 ? 'x' : 'y', status: status === 'error' ? 'error' : 'completed',
    ...(i === 1 ? { outcome: 'failed' as const } : { code: 'http401' }), durationMs: i * 10,
  })));
  const before = await fs.stat(path.join(cwd, 'progress.jsonl'));
  expect(invoke(cwd, 'status', '.').data).toMatchObject({
    state: 'running', total: 4, completed: 1, failed: 1, errored: 1, remaining: 2,
    errorHistogram: { http401: 1 }, medianItemMs: 15, estimatedRemainingMs: 30,
  });
  expect((await fs.stat(path.join(cwd, 'progress.jsonl'))).mtimeMs).toBe(before.mtimeMs);
  await fs.link(path.join(cwd, 'progress.jsonl'), path.join(cwd, 'link'));
  expect(invoke(cwd, 'status', '.').exit).toBe(2);
});

it('rejects grade checkpoints that contradict required checks or execution errors', async () => {
  const { cwd, root, file } = await setup(['go', 'fail']);
  const grade = await engine.runPlan(file, root, { noConfig: true });
  const dir = path.join(root, 'grades/v1');
  const resume = (...args: string[]) => invoke(cwd, 'regrade', 'run', '--no-config', '--resume', 'v1', ...args);
  const mismatch = { exit: 2, data: { code: 'resumeConfigMismatch' } };
  const [done, failed] = grade.trials;
  expect(done.status).toBe('passed');
  expect(failed.meta?.status).toBe('error');
  await write(dir, 'grade.json', { ...grade, trials: [done, { ...failed, status: 'passed' }] });
  expect.soft(resume('--dry-run')).toMatchObject(mismatch);
  await write(dir, 'grade.json', grade);
  await fs.mkdir(path.join(dir, '.items'));
  await write(dir, '.items/0.json', { ...done, checks: done.checks.map(c => ({ ...c, status: 'fail' })) });
  expect(resume()).toMatchObject(mismatch);
});

it('binds the configured judge route in run and grade snapshots without publishing it', async () => {
  const { cwd, root } = await setup(['go']);
  const args = ['--no-config', '--judge', 'codex:judge'];
  const set = (pool: number) => fs.writeFile(path.join(cwd, 'config.toml'),
    'openai_base_url = "https://gateway.invalid/pool' + pool + '/v1?token=private"');
  try {
    vi.stubEnv('CODEX_HOME', cwd);
    await set(1);
    expect(invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run', ...args).exit).toBe(0);
    for (const name of ['run.fingerprint.json', 'grades/v1/grade.snapshot.json'])
      expect(await fs.readFile(path.join(root, name), 'utf8')).not.toMatch(/pool1|token=private/);
    await set(2);
    for (const action of [['run', '--resume', 'run'], ['regrade', 'run', '--resume', 'v1']])
      for (const extra of [['--dry-run'], []])
        expect.soft(invoke(cwd, ...action, ...args, ...extra)).toMatchObject({ exit: 2, data: { code: 'resumeConfigMismatch' } });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('binds explicit regrade selections even when the selected jobs equal the full historical grade', async () => {
  const { root, file } = await setup(['go', 'go', 'go']);
  await engine.runPlan(file, root, { noConfig: true });
  const snapshot = async (id: string) =>
    JSON.parse(await fs.readFile(path.join(root, 'grades', id, 'grade.snapshot.json'), 'utf8'));
  expect(await snapshot('v1')).not.toHaveProperty('caseKeys');
  const all = ['demo::c0', 'demo::c1', 'demo::c2'];
  const subset = all.slice(0, 2);
  const mismatch = { code: 'resumeConfigMismatch', exit: 2 };
  await engine.regrade(root, { resume: 'v1' });
  for (const run of [engine.dryRunRegrade, engine.regrade]) {
    await expect(run(root, { resume: 'v1', caseKeys: all })).rejects.toMatchObject(mismatch);
  }
  await engine.regrade(root, { gradeId: 'full', caseKeys: all });
  await expect(engine.regrade(root, { resume: 'full' })).rejects.toMatchObject(mismatch);
  await engine.regrade(root, { gradeId: 'part', caseKeys: [all[1], all[0], all[1]] });
  expect((await snapshot('part')).caseKeys).toEqual(subset);
  for (const caseKeys of [undefined, all, [all[0]]]) {
    for (const run of [engine.dryRunRegrade, engine.regrade])
      await expect(run(root, { resume: 'part', caseKeys })).rejects.toMatchObject(mismatch);
  }
  const resume = { resume: 'part', caseKeys: subset };
  expect(await engine.dryRunRegrade(root, resume)).toMatchObject({
    completedFrozenTrials: 0, estimatedCalls: { maxJudgeCalls: 0 }, blockingReasons: [],
  });
  expect((await engine.regrade(root, resume)).trials).toHaveLength(2);
});

it('resumes grades without rewriting completed checks and rejects changed judge settings', async () => {
  const { cwd, root, file } = await setup(['go', 'go']);
  await engine.runPlan(file, root, { noConfig: true });
  const run = (...args: string[]) => invoke(cwd, 'regrade', 'run', '--no-config', ...args);
  expect(run('--grade-id', 'check').exit).toBe(0);
  const options = ['--resume', 'check'];
  expect(run(...options, '--dry-run').exit).toBe(0);
  expect(run(...options).exit).toBe(0);
  expect((await lines(path.join(root, 'grades/check'))).filter(e => e.key)).toHaveLength(2);
  expect(invoke(cwd, 'status', 'run/grades/check').data).toMatchObject({ mode: 'regrade', state: 'completed', completed: 2 });
  expect(run(...options, '--judge', 'pi:changed')).toMatchObject({ exit: 2, data: { code: 'resumeConfigMismatch' } });
});

it('recovers settled counts from frozen results across the publication to journal crash window', async () => {
  const { root, file } = await setup(['go', 'fail']);
  await engine.runPlan(file, root, { noConfig: true });
  const events = await lines(root);
  await fs.writeFile(path.join(root, 'progress.jsonl'), JSON.stringify(events[0]) + '\n');
  await engine.runPlan(file, root, { resume: root, noConfig: true });
  expect(await engine.readEvalStatus(root)).toMatchObject({ state: 'completed', completed: 1, errored: 1, remaining: 0 });
});

it('replaces a partial trial missing only metadata and regrades its new execution once', async () => {
  const { cwd, root, file } = await setup(['go']);
  const grade = await engine.runPlan(file, root, { noConfig: true });
  const dir = path.join(root, grade.trials[0].trialPath!);
  const meta = path.join(dir, 'trial-meta.json');
  await fs.rename(meta, path.join(cwd, 'meta'));
  const resume = (...args: string[]) => invoke(cwd, 'run', '--resume', 'run', '--no-config', ...args);
  expect(resume('--dry-run').data.estimatedCalls.subjectTrials).toBe(1);
  await expect(fs.stat(meta)).rejects.toMatchObject({ code: 'ENOENT' });
  const result = resume();
  expect(result.exit, result.output).toBe(0);
  const fresh = JSON.parse(await fs.readFile(meta, 'utf8'));
  expect(fresh.status).toBe('completed');
  expect(fresh.timing.startedAt).not.toBe(grade.trials[0].meta?.timing.startedAt);
  expect(result.data.trials[0].meta).toEqual(fresh);
  expect(await fs.readdir(path.dirname(dir))).toEqual([path.basename(dir)]);
  expect(resume().exit).toBe(0);
  expect((await lines(cwd, 'trace')).filter(e => e.method === 'session/prompt')).toHaveLength(2);
});

it('refuses non-directory, linked or foreign trial remnants before another call', async () => {
  const { cwd, root, file } = await setup(['go']);
  const grade = await engine.runPlan(file, root, { noConfig: true });
  const dir = path.join(root, grade.trials[0].trialPath!);
  const saved = path.join(cwd, 'saved');
  await fs.rename(dir, saved);
  const rejected = async () => {
    await expect(engine.dryRunPlan(file, { resume: root, noConfig: true })).rejects.toBeDefined();
    await expect(engine.runPlan(file, root, { resume: root, noConfig: true })).rejects.toBeDefined();
    expect((await lines(cwd, 'trace')).filter(e => e.method === 'session/prompt')).toHaveLength(1);
  };
  await fs.writeFile(dir, 'foreign');
  await rejected();
  await fs.unlink(dir);
  await fs.symlink(saved, dir, process.platform === 'win32' ? 'junction' : 'dir');
  await rejected();
  await fs.unlink(dir);
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'foreign'), 'keep');
  await rejected();
  expect(await fs.readFile(path.join(dir, 'foreign'), 'utf8')).toBe('keep');
});

it('refuses to reuse a completed trial after materialized skills or its frozen identity drift', async () => {
  const { cwd, file, root, plan } = await setup(['go']);
  await fs.mkdir(path.join(cwd, 'demo'));
  const skill = path.join(cwd, 'demo/SKILL.md');
  await fs.writeFile(skill, 'v1');
  await write(cwd, 'plan.json', { ...plan, variants: [{ id: 'v', subject: { kind: 'skill-dirs', dirs: ['demo'] } }] });
  const grade = await engine.runPlan(file, root, { noConfig: true });
  const opts = { resume: root, noConfig: true };
  await fs.writeFile(skill, 'v2');
  const mismatch = { code: 'resumeConfigMismatch', exit: 2 };
  await expect(engine.dryRunPlan(file, opts)).rejects.toMatchObject(mismatch);
  await fs.writeFile(skill, 'v1');
  const meta = path.join(root, grade.trials[0].trialPath!, 'trial-meta.json');
  await fs.chmod(meta, 0o600);
  await fs.writeFile(meta, JSON.stringify({ ...grade.trials[0].meta, requestedEffort: 'changed' }));
  await expect(engine.runPlan(file, root, opts)).rejects.toMatchObject(mismatch);
});

it('reports an allocated directory even on fail-fast, resumes and keeps explicit output unowned', async () => {
  const { cwd, root } = await setup(['fail'], 1);
  const cache = path.join(cwd, 'cache');
  vi.stubEnv('AW_SKILL_EVAL_CACHE_DIR', cache);
  try {
    const run = (...args: string[]) => invoke(cwd, 'run', '--plan', 'plan.json', '--no-config', ...args);
    expect(run('--dry-run').data.defaultOutputRoot).toBe(cache);
    await expect(fs.stat(cache)).rejects.toMatchObject({ code: 'ENOENT' });
    const failed = run();
    expect(failed).toMatchObject({ exit: 1, data: { code: 'failFastTriggered', outputDir: expect.any(String) } });
    const { outputDir } = failed.data;
    expect(path.dirname(outputDir)).toBe(cache);
    const owner = '.aw-eval-cache-owner.json';
    expect(JSON.parse(await fs.readFile(path.join(outputDir, owner), 'utf8'))).toEqual({
      schemaVersion: 'aw.eval-cache-owner.v1', kind: 'run', createdAt: expect.any(String),
    });
    expect(invoke(cwd, 'status', outputDir).data.state).toBe('aborted');
    await write(cwd, 'trace.fixed', true);
    expect(run('--resume', outputDir, '--retry-errors').exit).toBe(0);
    expect(run('--out', root).exit).toBe(0);
    expect(await fs.readdir(root)).not.toContain(owner);
    const fingerprint = (dir: string) => fs.readFile(path.join(dir, 'run.fingerprint.json'), 'utf8');
    expect(await fingerprint(root)).toBe(await fingerprint(outputDir));
    expect(run('--resume', root).exit).toBe(0);
    const clean = () => engine.cleanEvalRuns({ root: cache, olderThanMs: 0, now: () => Date.now() + 1000 });
    const extra = path.join(outputDir, 'case-workspaces', (await fs.readdir(path.join(outputDir, 'case-workspaces')))[0], 'mine');
    await fs.writeFile(extra, 'mine');
    expect(await clean()).toMatchObject({ skippedForeignCount: 1, deleted: [] });
    await fs.unlink(extra);
    expect((await clean()).deleted).toEqual([outputDir]);
  } finally {
    vi.unstubAllEnvs();
  }
});
