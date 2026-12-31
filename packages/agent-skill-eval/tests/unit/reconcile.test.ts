import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { reconcileRuns, regrade, runPlan, type EvalAgentRef, type Grade } from '../../src/index.js';
import * as judges from '../../src/grader/judge.js';
import * as auth from '../../src/drivers/auth.js';
import { EvalError } from '../../src/common.js';
import { aw, bin, fixture, fixturePlan, invoke, localRun, suiteDoc, write } from './run-helpers.js';

const exact = { id: 'exact', kind: 'file-exact', path: 'a', expectedContent: 'x' };
const rubric = { id: 'review', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] };
const one = { id: 'one', prompt: 'go', workspace: { files: { a: 'x' } }, checks: [exact] };
const plain = [{ id: 'plain', subject: { kind: 'none' } }];
const suite = (cwd: string) => path.join(cwd, 'external/s.json');
const saveCases = (cwd: string, ...cases: object[]) => write(cwd, 'external/s.json', { ...suiteDoc, cases });
const gradeFile = (id: string) => 'grades/' + id + '/grade.json';
const failing = { id: 'live', kind: 'command', command: [process.execPath, '-e', 'process.exit(1)'], runOnFrozenSnapshot: false };

async function frozen(cases: object[] = [one], overrides = {}) {
  const cwd = await fixture();
  const initial = await localRun(cwd, cases, overrides);
  const root = initial.outputDir;
  const file = path.join(cwd, 'plan.json');
  const trial = path.join(root, initial.trials[0].trialPath!);
  return { cwd, root, file, trial, initial };
}

it('reads a draft without executing workspace setup or the target, reports gaps and rejects missing subjects', async () => {
  const { cwd, root, file } = await frozen();
  const draft = JSON.parse(await fs.readFile(file, 'utf8'));
  const trace = await fs.readFile(path.join(cwd, 'trace'), 'utf8');
  await saveCases(cwd, { ...one, workspace: { setupCommands: ['exit 1'] } },
    { ...one, id: 'new' }, { ...one, id: 'excluded', applicableVariants: ['other'] });
  const cli = (input: unknown, ...args: string[]) => spawnSync(process.execPath, [
    bin, 'reconcile', '--plan', '-', '--plan-base-dir', cwd, '--run', root, '--no-config', ...args,
  ], { input: JSON.stringify(input), encoding: 'utf8' });
  const res = cli(draft, '--json');
  expect(res.status, res.stdout).toBe(0);
  expect(JSON.parse(res.stdout).rows).toMatchObject([
    { status: 'STALE_NEED_RERUN', drifted: expect.arrayContaining(['caseExecution']) },
    { status: 'UNRUN_GAP', caseKey: 'demo::new' },
  ]);
  expect(cli(draft).stdout).toContain('UNRUN_GAP');
  expect(await fs.readFile(path.join(cwd, 'trace'), 'utf8')).toBe(trace);
  const bad = cli({ ...draft, variants: [{ id: 'plain' }] }, '--json');
  expect(bad.status).toBe(2);
  expect(JSON.parse(bad.stdout)).toMatchObject({ code: 'invalidArguments', exitCode: 2 });
  expect(invoke(cwd, 'reconcile', '--plan', file).exit).toBe(2);
});

it('materializes AW only in temporary storage and removes it, including on failure', async () => {
  const { cwd, root, file } = await frozen();
  const tmp = path.join(cwd, 'tmp');
  await fs.mkdir(tmp);
  const draft = fixturePlan(cwd, 'local');
  await write(cwd, 'plan.json', { ...draft, variants: [{ ...draft.variants[0], id: 'plain' }] });
  const cli = (entry: string) => spawnSync(process.execPath, [bin, 'reconcile', '--plan', file, '--run', root, '--no-config', '--json'],
    { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, AW_BIN: entry } });
  const result = cli(aw);
  expect(result.status, result.stdout).toBe(0);
  expect(JSON.parse(result.stdout).rows[0].drifted).toContain('subject');
  expect(await fs.readdir(tmp)).toEqual([]);
  expect(cli(path.join(cwd, 'missing')).status).not.toBe(0);
  expect(await fs.readdir(tmp)).toEqual([]);
});

it('deduplicates canonical runs, counts independent attempts and keeps old drift diagnostic after replenishment', async () => {
  const { cwd, root, file } = await frozen();
  const other = path.join(cwd, 'other');
  const current = path.join(cwd, 'current');
  await saveCases(cwd, { ...one, prompt: 'new' });
  await runPlan(file, other, { noPricingFetch: true });
  await fs.cp(other, current, { recursive: true });
  await write(cwd, 'plan.json', { ...fixturePlan(cwd, 'local'), trials: 2, variants: plain });
  const first = await reconcileRuns(file, [root, other, other + '/.']);
  expect(first.rows[0]).toMatchObject({ status: 'STALE_NEED_RERUN', matchedAttempts: 1, requiredTrials: 2,
    drifted: expect.arrayContaining(['caseExecution', 'insufficientTrials']) });
  const full = await reconcileRuns(file, [root, other, current]);
  expect(full.rows[0]).toMatchObject({ status: 'VERIFIED_CURRENT', matchedAttempts: 2,
    drifted: expect.arrayContaining(['caseExecution']), latestResult: { passed: 2 } });
  await saveCases(cwd, { ...one, prompt: 'new', checks: [{ ...exact, expectedContent: 'changed' }] });
  expect((await reconcileRuns(file, [root, other, current])).rows[0]).toMatchObject({
    status: 'NEEDS_REGRADE_ONLY', matchedAttempts: 0, regradableAttempts: 2, drifted: expect.arrayContaining(['grading']),
  });
  await regrade(other, { suite: [suite(cwd)], gradeId: 'only' });
  const selected = invoke(cwd, 'reconcile', '--plan', file, '--run', other, '--run', current, '--grade', 'only');
  expect(selected.exit, selected.output).toBe(0);
  expect(selected.data.rows[0]).toMatchObject({ status: 'STALE_NEED_RERUN', matchedAttempts: 1,
    regradableAttempts: 0, latestResult: { failed: 1 } });
});

it('matches skill contents and actual target binding, including custom commands and endpoint changes', async () => {
  const cwd = await fixture();
  await fs.writeFile(path.join(cwd, 'external/data/SKILL.md'), 'a');
  const variants = [{ id: 'plain', subject: { kind: 'skill-dirs', dirs: ['external/data'] } }];
  const { outputDir } = await localRun(cwd, [one], { variants });
  const file = path.join(cwd, 'plan.json');
  const row = async () => (await reconcileRuns(file, [outputDir])).rows[0];
  expect((await row()).status).toBe('VERIFIED_CURRENT');
  const fp = JSON.parse(await fs.readFile(path.join(outputDir, 'run.fingerprint.json'), 'utf8'));
  const original = fp.targets[0].endpointDigest;
  await fs.chmod(path.join(outputDir, 'run.fingerprint.json'), 0o600);
  fp.targets[0].endpointDigest = 'sha256:' + 'a'.repeat(64);
  await write(outputDir, 'run.fingerprint.json', fp);
  expect((await row()).drifted).toContain('targetConfig');
  fp.targets[0].endpointDigest = original;
  await write(outputDir, 'run.fingerprint.json', fp);
  await fs.writeFile(path.join(cwd, 'external/data/SKILL.md'), 'b');
  expect((await row()).drifted).toContain('subject');
  await write(cwd, 'plan.json', { ...fixturePlan(cwd, 'other'), variants });
  expect((await row()).drifted).toContain('targetConfig');
});

it('merges a scopeless subset with full results, excludes null additions and positive placeholders before sorting', async () => {
  const two = { ...one, id: 'two' };
  const { cwd, root, file } = await frozen([one, two]);
  const sub = await regrade(root, { gradeId: 'sub', caseKeys: ['demo::one'] });
  delete sub.scope;
  await write(root, gradeFile('sub'), sub);
  await saveCases(cwd, { ...one, prompt: 'changed' }, { ...one, id: 'new' });
  const changed = await regrade(root, { gradeId: 'changed', suite: [suite(cwd)], allowPartial: true });
  expect(changed.scope?.kind).toBe('updated');
  expect(changed.trials).toMatchObject([{ attempt: 1, code: 'caseExecutionModified' }, { attempt: null }]);
  await saveCases(cwd, one, two, { ...one, id: 'new' });
  expect((await reconcileRuns(file, [root])).rows).toMatchObject([
    { matchedAttempts: 1, gradeSources: [{ gradeId: 'sub', attempts: 1 }] },
    { matchedAttempts: 1, gradeSources: [{ gradeId: 'v1' }] },
    { status: 'UNRUN_GAP', matchedAttempts: 0 },
  ]);
});

it('ignores stale grades after resume and marks a missing frozen execution incomplete', async () => {
  const { root, file, initial, trial } = await frozen();
  const meta = initial.trials[0].meta!;
  await fs.chmod(path.join(trial, 'trial-meta.json'), 0o600);
  await write(trial, 'trial-meta.json', { ...meta, timing: { ...meta.timing, durationMs: meta.timing.durationMs + 1 } });
  expect((await reconcileRuns(file, [root])).rows[0]).toMatchObject({
    status: 'NEEDS_REGRADE_ONLY', matchedAttempts: 0, regradableAttempts: 1,
  });
  await regrade(root, { gradeId: 'resumed' });
  expect((await reconcileRuns(file, [root])).rows[0].gradeSources).toMatchObject([{ gradeId: 'resumed' }]);
  await fs.unlink(path.join(trial, 'trial-meta.json'));
  expect((await reconcileRuns(file, [root])).rows[0]).toMatchObject({
    status: 'STALE_NEED_RERUN', drifted: expect.arrayContaining(['incompleteRun']),
  });
});

it.each(['error', 'unscored'] as const)('preserves a later %s for the same execution over an earlier pass', async status => {
  const spy = vi.spyOn(judges, 'judge').mockResolvedValue({ status: 'pass' });
  try {
    const { root, file, initial } = await frozen([{ ...one, checks: [rubric] }]);
    expect(initial.trials[0].status).toBe('passed');
    spy.mockResolvedValue({ status });
    await regrade(root, { gradeId: 'again' });
    const row = (await reconcileRuns(file, [root])).rows[0];
    expect(row).toMatchObject({ matchedAttempts: 1, gradeSources: [{ gradeId: 'again' }],
      latestResult: { passed: 0, [status + 'Count']: 1 } });
  } finally {
    spy.mockRestore();
  }
});

it.each([true, false])('checks original live evidence directly for required=%s', async required => {
  const live = { id: 'live', kind: 'command', required, command: [process.execPath, '-v'], runOnFrozenSnapshot: false };
  const { root, file, cwd, trial } = await frozen([{ ...one, checks: [exact, live] }]);
  expect((await reconcileRuns(file, [root])).rows[0].status).toBe('VERIFIED_CURRENT');
  await saveCases(cwd, { ...one, checks: [exact, { ...live, command: [process.execPath, '--version'] }] });
  const updated = await regrade(root, { suite: [suite(cwd)], gradeId: 'updated' });
  if (!required) expect(updated.trials[0].status).toBe('passed');
  expect((await reconcileRuns(file, [root])).rows[0]).toMatchObject({
    status: 'STALE_NEED_RERUN', matchedAttempts: 0, regradableAttempts: 0, drifted: expect.arrayContaining(['liveCheck']),
  });
  await saveCases(cwd, { ...one, checks: [exact, live] });
  await fs.unlink(path.join(trial, 'live-checks.json'));
  expect((await reconcileRuns(file, [root])).rows[0].drifted).toContain('liveCheck');
});

it('counts a short circuit alongside a graded attempt without inventing a second judge', async () => {
  const cwd = await fixture();
  const live = { ...failing, command: [process.execPath, '-e',
    "require('node:fs').writeFileSync(process.argv[1], '', { flag: 'wx' })", path.join(cwd, 'once')] };
  const grader = { ...fixturePlan(cwd).grader, allowUnrestrictedJudge: true };
  const run = await localRun(cwd, [{ ...one, checks: [live, rubric] }], { trials: 2, concurrency: 1, grader });
  expect(run.trials.map(t => t.checks[1].status)).toEqual(['pass', 'skipped-short-circuit']);
  const [row] = (await reconcileRuns(path.join(cwd, 'plan.json'), [run.outputDir])).rows;
  expect(row.heterogeneousJudges).toBeUndefined();
  expect(row.latestResult).toMatchObject({ passed: 1, failed: 1 });
  expect(row.gradeSources).toMatchObject([{ judges: [{ kind: 'bound' }], attempts: 2 }]);
});

it('compares fixed rubric judges per check across attempts and runs', async () => {
  const cwd = await fixture();
  const judge = fixturePlan(cwd).grader.defaultJudge;
  const other = { ...judge, acpCommand: [...judge.acpCommand.slice(0, -1), path.join(cwd, 'second')] };
  const checks = [{ ...rubric, judge }, { ...rubric, id: 'second', judge: other }];
  const run = await localRun(cwd, [{ ...one, checks }], { grader: { allowUnrestrictedJudge: true } });
  const file = path.join(cwd, 'plan.json');
  const retry = path.join(cwd, 'retry');
  await runPlan(file, retry, { noPricingFetch: true });
  for (const roots of [[run.outputDir], [run.outputDir, retry]]) {
    const [row] = (await reconcileRuns(file, roots)).rows;
    expect(row.heterogeneousJudges).toBeUndefined();
    expect(row.latestResult?.passed).toBe(roots.length);
    for (const source of row.gradeSources!)
      expect(source.judges).toMatchObject(run.trials[0].checks.map(c => ({ kind: 'bound', bindingKey: c.resolvedJudgeBindingKey })));
  }
});

it('rejects passed grades that contradict a failed required command', async () => {
  const { root, file, initial } = await frozen([{ ...one, checks: [failing] }]);
  expect(initial.trials[0].checks[0].status).toBe('fail');
  initial.trials[0].status = 'passed';
  await write(root, gradeFile('v1'), initial);
  await expect(reconcileRuns(file, [root])).rejects.toBeInstanceOf(EvalError);
});

it.each(['reconcile', 'regrade'])('rejects corrupt live command evidence during %s', async mode => {
  const { root, file, trial, initial } = await frozen([{ ...one, checks: [failing] }]);
  expect(initial.trials[0].status).toBe('failed');
  const live = path.join(trial, 'live-checks.json');
  const [record] = JSON.parse(await fs.readFile(live, 'utf8'));
  await fs.chmod(live, 0o600);
  const corrupt = [[{ ...record, status: undefined }], {}, [null], [{ ...record, required: 1 }],
    [{ ...record, kind: 'file-exact' }], [{ ...record, id: '' }], [{ ...record, checkDigest: 'bad' }],
    [{ ...record, status: 'skipped-short-circuit' }], '{'];
  for (const [index, value] of corrupt.entries()) {
    await fs.writeFile(live, typeof value === 'string' ? value : JSON.stringify(value));
    const read = mode === 'reconcile' ? reconcileRuns(file, [root]) : regrade(root, { gradeId: 'retry-' + index });
    expect.soft(await read.then(() => 'accepted', error => error), JSON.stringify(value)).toBeInstanceOf(EvalError);
  }
});

it('excludes attempts missing mandatory files or evidence used by new rubrics', async () => {
  const { root, file, trial, cwd } = await frozen();
  await saveCases(cwd, { ...one, checks: [{ ...exact, expectedContent: 'changed' }] });
  const read = async () => (await reconcileRuns(file, [root])).rows[0];
  expect((await read()).status).toBe('NEEDS_REGRADE_ONLY');
  for (const name of ['trajectory.jsonl', 'workspace-diff.json', 'live-checks.json', 'final-output.md', 'workspace-diff.patch']) {
    const entry = path.join(trial, name);
    await fs.rename(entry, entry + '.moved');
    if (name === 'final-output.md' || name === 'workspace-diff.patch') {
      expect((await read()).regradableAttempts).toBe(1);
      await saveCases(cwd, { ...one, checks: [{ ...rubric, evidence: ['final-output', 'workspace-diff'] }] });
    }
    expect.soft(await read(), name).toMatchObject({ status: 'STALE_NEED_RERUN', regradableAttempts: 0,
      drifted: expect.arrayContaining(['incompleteRun']) });
    await fs.rename(entry + '.moved', entry);
    await saveCases(cwd, { ...one, checks: [{ ...exact, expectedContent: 'changed' }] });
  }
});

it('reports a runtime isolation downgrade as target drift and rejects invalid isolation', async () => {
  const inspection = vi.spyOn(auth, 'inspectIsolation').mockResolvedValue({
    level: 'strict', detectedUserSkills: [], conflictingSkills: [], notes: [],
  });
  try {
    const { root, file, trial, initial } = await frozen();
    expect(initial.trials[0].meta?.isolation).toBe('host-shared');
    expect((await reconcileRuns(file, [root])).rows[0]).toMatchObject({
      status: 'STALE_NEED_RERUN', matchedAttempts: 0, drifted: expect.arrayContaining(['targetConfig']),
    });
    await fs.chmod(path.join(trial, 'trial-meta.json'), 0o600);
    await write(trial, 'trial-meta.json', { ...initial.trials[0].meta, isolation: 'invalid' });
    await expect(reconcileRuns(file, [root])).rejects.toBeInstanceOf(EvalError);
  } finally {
    inspection.mockRestore();
  }
});

it('separates equal public custom identities across runs, including legacy overrides without check keys', async () => {
  const { cwd, root, file, initial } = await frozen([{ ...one, checks: [rubric] }]);
  const other = path.join(cwd, 'other');
  await fs.cp(root, other, { recursive: true });
  const override: EvalAgentRef = { driver: 'acp', acpPreset: 'custom', acpCommand: [process.execPath, 'canary-command'] };
  const otherGrade = await regrade(other, { gradeId: 'custom', judge: override });
  const original = initial.trials[0].checks[0];
  const changed = otherGrade.trials[0].checks[0];
  expect(original.resolvedJudge).toEqual(changed.resolvedJudge);
  expect(original.resolvedJudgeBindingKey).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(changed.resolvedJudgeBindingKey).not.toBe(original.resolvedJudgeBindingKey);
  const read = async () => (await reconcileRuns(file, [root, other])).rows[0];
  const row = await read();
  expect(row.heterogeneousJudges).toBe(true);
  expect(row).not.toHaveProperty('latestResult');
  expect(row.gradeSources).toMatchObject([original, changed].map(c => ({
    judges: [{ kind: 'bound', bindingKey: c.resolvedJudgeBindingKey }], attempts: 1, result: { errorCount: 1 },
  })));
  expect(JSON.stringify(row)).not.toContain('canary-command');
  for (const [dir, id] of [[other, 'custom'], [root, 'v1']]) {
    const grade: Grade = JSON.parse(await fs.readFile(path.join(dir, gradeFile(id)), 'utf8'));
    delete grade.trials[0].checks[0].resolvedJudgeBindingKey;
    await write(dir, gradeFile(id), grade);
  }
  expect(await read()).toEqual(row);
  await fs.unlink(path.join(other, 'grades/custom/grade.snapshot.json'));
  expect((await read()).gradeSources![1].judges).toMatchObject([{ kind: 'unknown' }]);
});

it('distinguishes absent optional judges from short circuits and mechanical-only results', async () => {
  const { root, file } = await frozen([
    { ...one, checks: [exact, { ...rubric, required: false }] },
    { ...one, id: 'skip', checks: [{ ...exact, expectedContent: 'wrong' }, rubric] },
    { ...one, id: 'mechanical' },
  ], { grader: {} });
  const { rows } = await reconcileRuns(file, [root]);
  expect(rows[0]).toMatchObject({ heterogeneousJudges: true,
    gradeSources: [{ judges: [{ kind: 'unknown' }], result: { passed: 1 } }] });
  expect(rows[0]).not.toHaveProperty('latestResult');
  for (const row of rows.slice(1)) expect(row.gradeSources![0].judges).toEqual([{ kind: 'shortCircuitedOnly' }]);
  expect(rows[1].latestResult?.failed).toBe(1);
  expect(rows[2].latestResult?.passed).toBe(1);
});

it('fails closed on malformed evidence, duplicate or nonpositive attempts and escaping grade directories', async () => {
  const { root, file, trial, cwd } = await frozen();
  const read = () => reconcileRuns(file, [root]);
  for (const name of ['plan.snapshot.json', 'trials.json', 'run.fingerprint.json', gradeFile('v1'), path.join(trial, 'trial-meta.json')]) {
    const entry = path.resolve(root, name);
    const saved = await fs.readFile(entry);
    await fs.chmod(entry, 0o600);
    await fs.writeFile(entry, '{');
    await expect(read()).rejects.toThrow();
    await fs.writeFile(entry, saved);
  }
  const [ref] = JSON.parse(await fs.readFile(path.join(root, 'trials.json'), 'utf8'));
  for (const bad of [[ref, ref], [{ ...ref, attempt: 0 }], [{ ...ref, trialPath: '../outside' }]]) {
    await write(root, 'trials.json', bad);
    await expect(read()).rejects.toThrow();
  }
  await write(root, 'trials.json', [ref]);
  await fs.symlink(cwd, path.join(root, 'grades/bad'), 'junction');
  await expect(read()).rejects.toThrow();
  expect((await reconcileRuns(file, [root], { gradeId: 'v1' })).rows[0].matchedAttempts).toBe(1);
  await expect(reconcileRuns(file, [root], { gradeId: '../bad' })).rejects.toThrow();
});

it('checks every published grade for structural corruption even when superseded and breaks ties by grade ID', async () => {
  const { root, file, initial } = await frozen();
  const grade = await regrade(root, { gradeId: 'another' });
  await write(root, gradeFile('another'), { ...grade, createdAt: initial.createdAt });
  const read = () => reconcileRuns(file, [root]);
  expect((await read()).rows[0].gradeSources).toMatchObject([{ gradeId: 'another' }]);
  const [row] = initial.trials;
  for (const checks of [[{}], [], [{ ...row.checks[0], status: 'broken' }]]) {
    await write(root, gradeFile('v1'), { ...initial, trials: [{ ...row, checks }] });
    await expect(read()).rejects.toThrow();
  }
  const explicit = await reconcileRuns(file, [root], { gradeId: 'another' });
  expect(explicit.rows[0].matchedAttempts).toBe(1);
});

it('does not trust a resolved judge that contradicts the bound agent, or legacy duplicate endpoint evidence', async () => {
  const { root, file } = await frozen([{ ...one, checks: [rubric] }]);
  const read = async () => (await reconcileRuns(file, [root])).rows[0];
  const doc: Grade = JSON.parse(await fs.readFile(path.join(root, gradeFile('v1')), 'utf8'));
  const check = doc.trials[0].checks[0];
  const identity = check.resolvedJudge;
  check.resolvedJudge = { driver: 'pi', model: 'other' };
  await write(root, gradeFile('v1'), doc);
  expect(await read()).toMatchObject({ heterogeneousJudges: true, gradeSources: [{ judges: [{ kind: 'unknown' }] }] });
  check.resolvedJudge = identity;
  delete check.resolvedJudgeBindingKey;
  await write(root, gradeFile('v1'), doc);
  await fs.unlink(path.join(root, 'grades/v1/grade.snapshot.json'));
  expect((await read()).gradeSources![0].judges[0].kind).toBe('bound');
  const fp = JSON.parse(await fs.readFile(path.join(root, 'run.fingerprint.json'), 'utf8'));
  await fs.chmod(path.join(root, 'run.fingerprint.json'), 0o600);
  await write(root, 'run.fingerprint.json', { ...fp, judges: [...fp.judges, ...fp.judges] });
  expect((await read()).gradeSources![0].judges[0].kind).toBe('unknown');
});

it('refuses temporary storage inside the frozen run', async () => {
  const { root, file } = await frozen();
  try {
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, root);
    await expect(reconcileRuns(file, [root])).rejects.toMatchObject({ code: 'invalidArguments' });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps a real --retry-errors replacement separate from an older regrade and supports completed ungraded runs', async () => {
  const cwd = await fixture();
  const file = path.join(cwd, 'plan.json');
  const { outputDir: root } = await localRun(cwd, [{ ...one, prompt: 'fail' }], {}, 'recover');
  const stale = await regrade(root, { gradeId: 'before' });
  expect(stale.trials[0].meta?.status).toBe('error');
  expect((await reconcileRuns(file, [root])).rows[0].drifted).toContain('incompleteRun');
  await write(cwd, 'trace.fixed', true);
  await runPlan(file, undefined, { resume: root, retryErrors: true, noPricingFetch: true });
  // A late publication still belongs to the original execution.
  await write(root, gradeFile('before'), { ...stale, createdAt: '2099-01-01T00:00:00Z' });
  expect((await reconcileRuns(file, [root])).rows[0]).toMatchObject({
    matchedAttempts: 1, gradeSources: [{ gradeId: 'v1' }], latestResult: { passed: 1 },
  });
  await fs.rename(path.join(root, 'grades'), path.join(cwd, 'unpublished'));
  expect((await reconcileRuns(file, [root])).rows[0]).toMatchObject({
    status: 'NEEDS_REGRADE_ONLY', matchedAttempts: 0, regradableAttempts: 1,
  });
});

it('rejects a matching grade with an omitted optional semantic check instead of claiming mechanical-only', async () => {
  const { root, file } = await frozen([{ ...one, checks: [exact, { ...rubric, required: false }] }]);
  const doc: Grade = JSON.parse(await fs.readFile(path.join(root, gradeFile('v1')), 'utf8'));
  doc.trials[0].checks.pop();
  await write(root, gradeFile('v1'), doc);
  await expect(reconcileRuns(file, [root])).rejects.toThrow();
});
