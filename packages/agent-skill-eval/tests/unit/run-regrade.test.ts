import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import * as processes from '../../src/drivers/process.js';
import * as judges from '../../src/grader/judge.js';
import { alignRegrade } from '../../src/grader/index.js';
import { environmentRedactor } from '../../src/runner/environment.js';
import { runPlan, regrade, dryRunPlan, dryRunRegrade, loadGrade, terminalTable, type GradedTrial, type RunOptions } from '../../src/index.js';
import { temp, aw, bin, plan, invoke, fixturePlan, suiteDoc, write, fixture, localRun } from './run-helpers.js';

const preparedFile = { id: 'file', kind: 'file-exact', path: 'prepared', expectedContent: 'ready' };
const frozenCommand = { id: 'frozen', kind: 'command', command: ['git', 'branch', '--show-current'],
  stdoutContains: ['topic'], runOnFrozenSnapshot: true };

function expectPassed(trial: GradedTrial) {
  const diagnostics = JSON.stringify({
    code: trial.code ?? null,
    meta: { diagnostics: trial.meta?.diagnostics ?? [] },
    checks: trial.checks.map(({ id, kind, status, code, diagnostic }) => ({ id, kind, status, code, diagnostic })),
  });
  expect(trial.status, environmentRedactor()(diagnostics)).toBe('passed');
}

async function gitReplay(checks: object[], extraCases: object[] = [], timeoutMs?: number) {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const log = path.join(cwd, 'setup.log');
  const mode = path.join(cwd, 'mode');
  const pidFile = path.join(cwd, 'pid');
  const first = await localRun(cwd, [{
    id: 'one', prompt: 'go', timeoutMs, workspace: {
      files: { 'setup.cjs': `
        const fs = require('node:fs');
        fs.appendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n');
        if (process.argv[2] === 'git') {
          fs.writeFileSync('prepared', 'ready');
          fs.writeFileSync('data.json', '{"ready":true}');
          const mode = ${JSON.stringify(mode)};
          if (fs.existsSync(mode)) {
            if (fs.readFileSync(mode, 'utf8') === 'fail') process.exit(17);
            fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
            setTimeout(() => fs.writeFileSync(mode, 'finished'), 30000);
          }
        }
      ` },
      setupCommands: ['node setup.cjs static'],
      git: { commits: [{ message: 'init' }], setupCommands: ['git switch -c topic', 'node setup.cjs git'] },
    }, checks,
  }, ...extraCases], { concurrency: 1 });
  expectPassed(first.trials[0]);
  return { root, log, mode, pidFile };
}

it('redacts environment tokens from failed Git setup assertions', async () => {
  vi.stubEnv('EVAL_TEST_TOKEN', 'setup-cleanup-canary');
  const execute = processes.execute;
  const spy = vi.spyOn(processes, 'execute').mockImplementation(async (args, ...rest) => {
    if (args.includes('node setup.cjs git') || args.includes('..\\git-setup-1.cmd')) {
      throw new ProviderProcessCleanupError(`cleanup failed ${process.env.EVAL_TEST_TOKEN}`, undefined);
    }
    return execute(args, ...rest);
  });
  try {
    await expect(gitReplay([preparedFile])).rejects.toMatchObject({
      actual: 'error', expected: 'passed',
      message: expect.stringContaining('cleanup failed [REDACTED]'),
    });
  } finally {
    spy.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('replays Git setup for both file checks and independent frozen commands without rerunning static setup', async () => {
  const { root, log } = await gitReplay([preparedFile, frozenCommand]);
  const grade = await regrade(root, { gradeId: 'again' });
  expect(grade.trials[0].checks).toMatchObject([{ status: 'pass' }, { status: 'pass' }]);
  expect(await fs.readFile(log, 'utf8')).toBe('static\ngit\ngit\ngit\ngit\ngit\n');
});

it.each([preparedFile, frozenCommand])('cancels in-flight Git setup for $kind and drains it before returning', async check => {
  const { root, mode, pidFile } = await gitReplay([check]);
  await fs.writeFile(mode, 'waiting');
  const controller = new AbortController();
  const pending = regrade(root, { gradeId: 'cancel', signal: controller.signal });
  const reason = new Error('cancel replay');
  try {
    await vi.waitFor(async () => expect(await fs.readFile(pidFile, 'utf8')).toMatch(/^\d+$/), { timeout: 10000 });
  } finally {
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  }
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
  expect(await fs.readFile(mode, 'utf8')).toBe('waiting');
  await expect(fs.stat(path.join(root, 'grades/cancel/grade.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('preserves the cleanup exception when Git restore fails during regrade cancellation', async () => {
  const { root } = await gitReplay([preparedFile]);
  const controller = new AbortController();
  const cleanup = new ProviderProcessCleanupError('cleanup', undefined);
  const spy = vi.spyOn(processes, 'execute').mockImplementationOnce(async () => {
    controller.abort('SIGTERM');
    throw cleanup;
  });
  try {
    await expect(regrade(root, { gradeId: 'cancel', signal: controller.signal })).rejects.toBe(cleanup);
    const journal = await fs.readFile(path.join(root, 'grades/cancel/progress.jsonl'), 'utf8');
    expect(JSON.parse(journal.trim().split('\n').at(-1)!)).toMatchObject({
      status: 'aborted', code: 'processCleanupUnconfirmed',
    });
  } finally {
    spy.mockRestore();
  }
});

it.each(['fail', 'timeout', 'cleanup'])('publishes and resumes shared Git restore errors on %s', async failure => {
  const judge = vi.spyOn(judges, 'judge').mockResolvedValue({ status: 'pass' });
  const diff = { id: 'scope', kind: 'file-diff-scope', unchanged: true };
  const execute = processes.execute;
  const spy = vi.spyOn(processes, 'execute');
  try {
    const { root, mode, pidFile } = await gitReplay([
      preparedFile, { id: 'match', kind: 'file-match', path: 'prepared', exists: true },
      { id: 'json', kind: 'json-assert', path: 'data.json', assertions: [{ pointer: '/ready', equals: true }] },
      diff, { id: 'git', kind: 'git-state', branch: 'topic' },
      ...(failure === 'cleanup' ? [frozenCommand] : []),
      { id: 'review', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] },
    ], [{ id: 'next', prompt: 'go', checks: [diff] }], failure === 'timeout' ? 8000 : undefined);
    expect(judge).toHaveBeenCalledOnce();
    judge.mockClear();
    if (failure === 'cleanup') {
      vi.stubEnv('EVAL_TEST_TOKEN', 'cleanup-canary');
      spy.mockImplementation(async (args, ...rest) => {
        if (args[0] === 'cmd.exe' || args[0] === '/bin/sh') {
          spy.mockRestore();
          throw new ProviderProcessCleanupError('cleanup failed cleanup-canary', undefined);
        }
        return execute(args, ...rest);
      });
    } else await fs.writeFile(mode, failure);
    const gradeId = 'replay';
    const grade = await regrade(root, { gradeId });
    const error = failure === 'cleanup'
      ? { status: 'error', code: 'processCleanupUnconfirmed', diagnostic: 'cleanup failed [REDACTED]' }
      : { status: 'error', code: 'gitFixtureInitFailed', diagnostic: expect.stringContaining(failure === 'fail' ? '17' : 'timeout') };
    const pass = { status: 'pass' };
    expect(grade.trials).toMatchObject([
      { status: 'error', checks: [error, error, error, pass, pass, ...(failure === 'cleanup' ? [pass] : []), error] },
      { caseKey: 'demo::next', status: 'passed' },
    ]);
    expect(JSON.parse(await fs.readFile(path.join(root, 'grades/replay/grade.json'), 'utf8')).trials).toEqual(grade.trials);
    expect((await regrade(root, { resume: gradeId })).trials).toEqual(grade.trials);
    expect(judge).not.toHaveBeenCalled();
    if (failure === 'timeout') {
      const pid = Number(await fs.readFile(pidFile, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
    }
  } finally {
    spy.mockRestore();
    judge.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('blocks damaged Git fixtures before replaying a frozen command', async () => {
  const cwd = await fixture();
  const mode = path.join(cwd, 'damage');
  const marker = path.join(cwd, 'replayed');
  const grade = await localRun(cwd, [{
    id: 'damage', prompt: 'go', workspace: {
      files: { 'damage.cjs': `
        const fs = require('node:fs'), mode = ${JSON.stringify(mode)};
        if (fs.existsSync(mode)) {
          const damage = fs.readFileSync(mode, 'utf8');
          if (damage === 'nested') fs.mkdirSync('sub/.git', { recursive: true });
          else {
            fs.renameSync('.git', '../repo');
            if (damage === 'link') fs.symlinkSync(require('node:path').resolve('../repo'), '.git', 'junction');
            if (damage === 'file') fs.writeFileSync('.git', 'gitdir: ../repo');
          }
        }
      ` },
      git: { commits: [{ message: 'init' }], setupCommands: ['node damage.cjs'] },
    }, checks: [{ ...frozenCommand, command: [process.execPath, '-e',
      `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'ran'); console.log('topic')`] }],
  }]);
  expectPassed(grade.trials[0]);
  for (const gradeId of ['missing', 'link', 'file', 'nested']) {
    await fs.writeFile(mode, gradeId);
    const result = await regrade(path.join(cwd, 'run'), { gradeId });
    expect.soft(result.trials[0].checks, gradeId).toMatchObject([{ status: 'error', code: 'gitFixtureInitFailed' }]);
  }
  expect(await fs.readFile(marker, 'utf8')).toBe('ran');
});

it('keeps Git initialization and process cleanup errors distinct during frozen command replay', async () => {
  const { root, mode } = await gitReplay([frozenCommand]);
  await fs.writeFile(mode, 'fail');
  const failed = await regrade(root, { gradeId: 'failure' });
  expect(failed.trials[0].checks).toMatchObject([
    { status: 'error', code: 'gitFixtureInitFailed', diagnostic: expect.stringContaining('17') },
  ]);
  const execute = processes.execute;
  const spy = vi.spyOn(processes, 'execute').mockImplementation(async (args, ...rest) => {
    if (args[0] === 'cmd.exe' || args[0] === '/bin/sh')
      throw new ProviderProcessCleanupError('cleanup failed', undefined);
    return execute(args, ...rest);
  });
  try {
    const cleanup = await regrade(root, { gradeId: 'cleanup' });
    expect(cleanup.trials[0].checks).toMatchObject([
      { status: 'error', code: 'processCleanupUnconfirmed', diagnostic: 'cleanup failed' },
    ]);
  } finally {
    spy.mockRestore();
  }
});

it('persists explicit cell labels only on the grade for both run and regrade', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const target = fixturePlan(cwd, 'local').targets[0];
  const first = await localRun(cwd, [{
    id: 'one', title: '保持工作区干净', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
  }], {
    variants: [{ id: 'a', label: '启用', subject: { kind: 'none' } }, { id: 'b', subject: { kind: 'none' } }],
    targets: [{ ...target, label: '快速' }, { ...target, id: 'other' }],
    cells: [
      { id: 'both', variant: 'a', target: 'toy' },
      { id: 'custom', variant: 'a', target: 'other', label: '指定组合' },
      { id: 'plain', variant: 'b', target: 'other' },
    ],
  });
  const labels = { both: '启用 / 快速', custom: '指定组合' };
  for (const grade of [first, await regrade(root, { gradeId: 'again' })]) {
    const dir = path.join(root, 'grades', grade.gradeId);
    expect(grade.cellLabels).toStrictEqual(labels);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'grade.json'), 'utf8')).cellLabels).toStrictEqual(labels);
    const loaded = await loadGrade(root, grade.gradeId);
    expect(loaded.cellLabels).toStrictEqual(labels);
    expect(loaded.cases[0].title).toBe('保持工作区干净');
    const summary = JSON.parse(await fs.readFile(path.join(dir, 'summary.json'), 'utf8'));
    expect(summary).toStrictEqual({ gradeId: grade.gradeId, resolvedJudges: [], ...loaded.summary, cells: loaded.cells });
    expect(JSON.stringify([summary, loaded.trials])).not.toMatch(/cellLabels?|caseTitle|启用|快速|指定组合|保持工作区干净/);
  }
});

it('accounts for absent trial metadata before judging and never excuses corrupt or swapped evidence', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const first = await localRun(cwd, [{ id: 'one', prompt: 'go', checks: [
    { id: 'scope', kind: 'file-diff-scope', allowedPaths: ['answer.json'] },
    { id: 'judge', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'], required: false },
  ] }], { trials: 2 });
  const file = path.join(root, first.trials[1].trialPath!, 'trial-meta.json');
  const meta = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.chmod(file, 0o644);
  await fs.unlink(file);
  const judge = vi.spyOn(judges, 'judge');
  try {
    await expect.soft(regrade(root)).rejects.toMatchObject({ code: 'incompleteFrozenRun', exit: 1,
      message: expect.stringMatching(/--resume.*--allow-partial/) });
    expect.soft(judge).not.toHaveBeenCalled();
    await expect.soft(dryRunRegrade(root)).resolves.toMatchObject({
      warnings: expect.arrayContaining([expect.objectContaining({ severity: 'blocking', code: 'incompleteFrozenRun' })]),
      blockingReasons: expect.arrayContaining(['incompleteFrozenRun']),
    });
    const opts = { allowPartial: true, gradeId: 'partial' };
    await expect.soft(dryRunRegrade(root, opts)).resolves.toMatchObject({
      completedFrozenTrials: 1, estimatedCalls: { maxJudgeCalls: 1 },
      warnings: expect.arrayContaining([expect.objectContaining({ severity: 'warn', code: 'missingFrozenTrial' })]),
    });
    const grade = await regrade(root, opts);
    expect(grade.trials).toMatchObject([{ status: 'passed' },
      { attempt: 2, status: 'unscored', code: 'missingFrozenTrial' }]);
    expect(grade.summary).toMatchObject({ primaryMetric: 'itt', plannedCount: 2, completedCount: 1,
      completionRate: 0.5, ittPassRate: 0.5, validPassRate: 1 });
    expect(terminalTable(grade)).toContain('ITT通过率\t完成率\t有效通过率');
    expect(terminalTable(grade)).toContain('50.0% (1/2)\t50.0% (1/2)\t100.0% (1/1)');
    for (const content of ['{', JSON.stringify({ ...meta, caseExecutionDigest: 'changed' })]) {
      await fs.writeFile(file, content);
      for (const run of [regrade, dryRunRegrade]) {
        const result = run(root, { ...opts, gradeId: 'corrupt' });
        if (content === '{') await expect(result).rejects.toBeInstanceOf(SyntaxError);
        else await expect(result).rejects.toMatchObject({ code: 'invalidArguments', message: 'Invalid trial identity' });
      }
    }
  } finally {
    judge.mockRestore();
  }
});

it('persists metrics, offline prices and paired cases in both grade projections', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const metrics = { primary: 'valid', baselineVariant: 'b' };
  const first = await localRun(cwd, [{ id: 'one', prompt: 'go', checks: [
    { id: 'scope', kind: 'file-diff-scope', allowedPaths: ['answer.json'] },
  ] }], { metrics, failFastConsecutiveErrors: 0, variants: ['a', 'b'].map(id => ({ id, subject: { kind: 'none' } })) });
  expect(JSON.parse(await fs.readFile(path.join(root, 'plan.snapshot.json'), 'utf8')))
    .toMatchObject({ metrics, failFastConsecutiveErrors: 0 });
  const model = first.trials[0].meta!.observedModel!;
  expect(model).toBeTruthy();
  const input = first.summary.usage.subject.uncachedInputTokens! + first.summary.usage.subject.cacheReadTokens!;
  const config = path.join(cwd, 'config.json');
  const fetchedAt = '2026-01-01T00:00:00Z';
  const rate = { inputPerMillionUsd: 1, outputPerMillionUsd: 0 };
  await write(cwd, 'pricing-cache.json', { schemaVersion: 'aw.eval-pricing-cache.v1', source: 'fixture',
    fetchedAt, models: { [model]: rate } });
  await regrade(root, { gradeId: 'cached', config });
  const grade = await loadGrade(root, 'cached');
  expect(grade.summary).toMatchObject({ primaryMetric: 'valid', plannedCount: 2, completionRate: 1,
    estimatedCostUsd: input / 1e6, pricingFetchedAt: fetchedAt, pricingChannel: 'quota-equivalent', costUsd: null });
  expect(grade.cells.a__toy).toMatchObject({ primaryMetric: 'valid', plannedCount: 1, completionRate: 1,
    estimatedCostUsd: input / 2e6, cases: [{ baselineIttDelta: 0, dropGeTwoThirds: false }] });
  expect(terminalTable(grade)).toContain('有效通过率\t完成率\tITT通过率');
  expect(terminalTable(grade)).toMatch(/现金.*估算/);
  const override = await regrade(root, { config, gradeId: 'custom', userConfig: { schemaVersion: 'aw.eval-config.v1',
    pricingOverrides: { [model]: { ...rate, inputPerMillionUsd: 2 } } } });
  expect(override.summary).toMatchObject({ estimatedCostUsd: 2 * input / 1e6, pricingFetchedAt: null });
  await fs.writeFile(path.join(cwd, 'pricing-cache.json'), '{');
  expect((await regrade(root, { config, gradeId: 'offline' })).summary)
    .toMatchObject({ estimatedCostUsd: null, pricingChannel: 'unpriced', pricingFetchedAt: null });
});

it('reuses legacy live command failures without adding diagnostics or changing frozen grades', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const grade = await localRun(cwd, [{
    id: 'one', prompt: 'go', checks: [{ id: 'legacy', kind: 'command', command: [process.execPath, '-e', 'process.exitCode=1'] }],
  }]);
  const trial = grade.trials[0];
  expect(trial.status).toBe('failed');
  delete trial.checks[0].diagnostic;
  const live = path.join(trial.trialPath!, 'live-checks.json');
  const saved = 'grades/v1/grade.json';
  await fs.chmod(path.join(root, live), 0o600);
  await write(root, live, trial.checks);
  await write(root, saved, grade);
  const old = await loadGrade(root, 'v1');
  expect(terminalTable(old)).not.toContain('legacy');
  const again = await regrade(root, { gradeId: 'again' });
  expect(again.trials).toStrictEqual(old.trials);
  const report = invoke(cwd, 'report', 'run', '--grade', 'again', '--compare-grade', 'v1');
  expect(report.exit, report.output).toBe(0);
  expect(report.data.flips).toEqual([]);
  expect(report.data.trials).toEqual(old.trials);
  expect(await fs.readFile(path.join(root, live), 'utf8')).toBe(JSON.stringify(trial.checks));
  expect(await fs.readFile(path.join(root, saved), 'utf8')).toBe(JSON.stringify(grade));
});

it('matches changed suites by case key and never invents an attempt for new variants', async () => {
  const cwd = await fixture();
  const p = fixturePlan(cwd);
  await write(cwd, 'plan.json', {
    ...p,
    trials: 1,
    variants: ['a', 'b', 'c'].map((id) => ({ id, subject: { kind: 'none' } })),
  });
  const live = { id: 'live', kind: 'command', command: [process.execPath, '-e', 'process.exit(0)'] };
  const base = { ...suiteDoc.cases[0], applicableVariants: ['a', 'b'], checks: [live] };
  const changed = { ...base, id: 'changed', applicableVariants: ['a'], workspace: { fixtureDir: 'data' } };
  const doc = { ...suiteDoc, cases: [base, changed, { ...base, id: 'deleted' }] };
  await write(cwd, 'external/s.json', doc);
  const first = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run');
  expect(first.exit, first.output).toBe(0);
  expect(first.data.summary.passed).toBe(5);
  const trace = await fs.readFile(path.join(cwd, 'trace'), 'utf8');
  const updated = {
    ...doc,
    cases: [
      { ...base, applicableVariants: ['b', 'c'], checks: [{ ...live, expectedExitCode: 1 }] },
      changed,
      { ...base, id: 'added', applicableVariants: ['a'] },
    ],
  };
  await write(cwd, 'external/v2.json', updated);
  const recheck = (...args: string[]) =>
    invoke(cwd, 'regrade', 'run', '--suite', 'external/v2.json', ...args);
  await fs.appendFile(path.join(cwd, 'external/bin/aw-oracle'), '\n');
  expect(recheck().data.code).toBe('caseExecutionModified');
  await fs.writeFile(path.join(cwd, 'external/bin/aw-oracle'), '#!/bin/sh\necho frozen-ok\n');
  await fs.writeFile(path.join(cwd, 'external/data/data.txt'), 'modified');
  expect(recheck().data.code).toBe('caseExecutionModified');
  await fs.writeFile(path.join(cwd, 'external/data/data.txt'), 'initial');
  changed.prompt = 'new prompt';
  await write(cwd, 'external/v2.json', updated);
  expect(recheck().data.code).toBe('caseExecutionModified');
  const partial = recheck('--allow-partial', '--grade-id', 'v2');
  expect(partial.exit, partial.output).toBe(0);
  expect(partial.data.trials).toMatchObject([
    {
      caseKey: 'demo::one',
      cellId: 'b__toy',
      status: 'unscored',
      checks: [{ code: 'liveCheckModifiedCannotReplay' }],
    },
    { caseKey: 'demo::changed', status: 'unscored', code: 'caseExecutionModified' },
    { caseKey: 'demo::added', attempt: null, status: 'unscored', code: 'missingFrozenTrial' },
  ]);
  expect(await fs.readFile(path.join(cwd, 'trace'), 'utf8')).toBe(trace);
});

it('short circuits required failures, freezes early stop and never starts the judge', async () => {
  const cwd = await fixture();
  const p = fixturePlan(cwd);
  await write(cwd, 'plan.json', { ...p, trials: 1, variants: [{ id: 'plain', subject: { kind: 'none' } }] });
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [
      {
        id: 'stop',
        prompt: 'go',
        stopPolicy: { kind: 'after-first-skill-load' },
        checks: [
          { id: 'skill', kind: 'trigger-loaded', skill: 'demo' },
          { id: 'exact', kind: 'trigger-loaded', expectedLoadedSkills: ['demo'] },
          { id: 'clean', kind: 'file-diff-scope', unchanged: true },
          { id: 'judge', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] },
        ],
      },
    ],
  });
  for (const result of [
    invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run'),
    invoke(cwd, 'regrade', 'run', '--allow-unrestricted-judge'),
  ]) {
    expect(result.exit, result.output).toBe(0);
    expect(result.data.trials[0]).toMatchObject({
      status: 'failed',
      meta: { truncatedByStopPolicy: true, stopReason: 'stop-policy' },
      checks: [
        { status: 'pass' },
        { status: 'unscored', code: 'truncatedByStopPolicy' },
        { status: 'fail' },
        { status: 'skipped-short-circuit' },
      ],
    });
    expect(result.data.summary.shortCircuitedCount).toBe(1);
    expect(result.data).not.toHaveProperty('warnings');
    expect(result.data.resolvedJudges).toEqual([]);
    expect(result.data.trials[0].checks.at(-1)).not.toHaveProperty('resolvedJudge');
  }
  await expect(fs.access(path.join(cwd, 'judge'))).rejects.toThrow();
});

const cleanCase = { id: 'one', prompt: 'go', checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }] };

it('selects exact regrade keys across suites in suite order and never restricts the initial grade', async () => {
  expectTypeOf<RunOptions>().not.toHaveProperty('caseKeys');
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  await write(cwd, 'other.json', { ...suiteDoc, suite: { id: 'other' }, cases: [cleanCase] });
  await write(cwd, 'external/s.json', { ...suiteDoc, cases: [cleanCase, { ...cleanCase, id: 'two' }] });
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'), trials: 1, suite: ['external/s.json', 'other.json'],
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
  });
  const options = { noPricingFetch: true, caseKeys: ['demo::one'] };
  const first = await runPlan(path.join(cwd, 'plan.json'), root, options);
  expect(first.trials).toHaveLength(3);
  const args = ['regrade', 'run', '--case', 'other::one, demo::two', '--case', 'demo::two'];
  const preview = spawnSync(process.execPath, [aw, 'dev', 'eval', ...args, '--dry-run', '--json'], { cwd, encoding: 'utf8' });
  expect(preview.status, preview.stdout + preview.stderr).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({ selectedCaseCount: 2, completedFrozenTrials: 2 });
  const result = invoke(cwd, ...args);
  expect(result.exit, result.output).toBe(0);
  expect(result.data.trials).toMatchObject([{ caseKey: 'demo::two' }, { caseKey: 'other::one' }]);
});

it('rejects the entire regrade selection for any invalid, unknown or excluded key', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  await localRun(cwd, [{ ...cleanCase, tags: ['keep'] }, { ...cleanCase, id: 'skip' }], { filter: { tags: ['keep'] } });
  for (const key of ['', '   ', 'one', 'demo::', '::one', 'demo::one::extra', 'demo::typo', 'demo::skip']) {
    const caseKeys = ['demo::one', key];
    for (const run of [regrade, dryRunRegrade])
      await expect(run(root, { caseKeys })).rejects.toMatchObject({
        code: 'invalidArguments', exit: 2, message: expect.stringContaining('suiteId::caseId'),
      });
  }
  await expect(regrade(root, { caseKeys: [] })).rejects.toMatchObject({ code: 'invalidArguments', exit: 2 });
  for (const args of [[''], ['demo::one,,demo::one'], ['demo::one', '--case', 'demo::typo', '--dry-run']]) {
    const result = invoke(cwd, 'regrade', 'run', '--case', ...args);
    expect(result).toMatchObject({ exit: 2, data: { code: 'invalidArguments', message: expect.stringContaining('suiteId::caseId') } });
    if (args.includes('--dry-run')) expect(result.data.message).toContain('demo::typo');
  }
  expect(await fs.readdir(path.join(root, 'grades'))).toEqual(['v1']);
});

it('limits execution drift and partial grades to selected regrade cases', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const other = { ...cleanCase, id: 'two' };
  await localRun(cwd, [cleanCase, other]);
  await write(cwd, 'updated.json', { ...suiteDoc, cases: [cleanCase, { ...other, prompt: 'edited' }] });
  const suite = [path.join(cwd, 'updated.json')];
  const selected = { suite, caseKeys: ['demo::one'] };
  const preview = await dryRunRegrade(root, selected);
  expect(preview.blockingReasons).toEqual([]);
  expect(preview.estimatedCalls.maxJudgeCalls).toBe(0);
  expect((await regrade(root, selected)).trials).toMatchObject([{ caseKey: 'demo::one', status: 'passed' }]);
  const changed = { suite, caseKeys: ['demo::two'] };
  expect((await dryRunRegrade(root, changed)).blockingReasons).toContain('caseExecutionModified');
  await expect(regrade(root, changed)).rejects.toMatchObject({ code: 'caseExecutionModified' });
  const partial = { ...changed, allowPartial: true };
  expect((await dryRunRegrade(root, partial)).blockingReasons).toEqual(['allowPartial']);
  expect((await regrade(root, partial)).trials).toMatchObject([{ status: 'unscored', code: 'caseExecutionModified' }]);
});

it('blocks an empty regrade matrix even when the key exists in the updated suite', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  await localRun(cwd, [cleanCase]);
  await write(cwd, 'updated.json', { ...suiteDoc, cases: [{ ...cleanCase, applicableVariants: ['elsewhere'] }] });
  const options = { suite: [path.join(cwd, 'updated.json')], caseKeys: ['demo::one'] };
  expect(await dryRunRegrade(root, options)).toMatchObject({
    regradeJobCount: 0, blockingReasons: expect.arrayContaining(['emptyMatrix']), canAutoAuthorizeForExplicitUserRequest: false,
  });
  await expect(regrade(root, options)).rejects.toMatchObject({ code: 'emptyMatrix', exit: 2 });
  expect(await fs.readdir(path.join(root, 'grades'))).toEqual(['v1']);
});

it('budgets only targeted regrade calls and keeps a six-trial grade distinct from its 26-trial baseline', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const cases = Array.from({ length: 13 }, (_, index) => ({
    id: 'q' + index, prompt: 'go', checks: [{
      id: 'score', kind: 'judge-rubric', criterion: 'quality', evidence: ['final-output'],
      scale: 'score-5', passThreshold: index < 3 ? 1 : 4,
    }],
  }));
  const grader = { ...fixturePlan(cwd).grader, allowUnrestrictedJudge: true };
  const base = await localRun(cwd, cases, { trials: 2, grader });
  expect(base.summary).toMatchObject({ plannedCount: 26, passed: 6, failed: 20 });
  const calls = async () => (await fs.readFile(path.join(cwd, 'judge'), 'utf8'))
    .trim().split('\n').filter(line => JSON.parse(line).method === 'session/prompt').length;
  expect(await calls()).toBe(26);
  const full = await dryRunRegrade(root);
  expect(full.estimatedCalls.maxJudgeCalls).toBe(26);
  expect(full.blockingReasons).toContain('invocationLimitExceeded');
  const ten = cases.slice(0, 10).map(c => 'demo::' + c.id);
  const limit = await dryRunRegrade(root, { caseKeys: ten });
  expect(limit.estimatedCalls.maxJudgeCalls).toBe(20);
  expect(limit.blockingReasons).not.toContain('invocationLimitExceeded');
  const over = await dryRunRegrade(root, { caseKeys: [...ten, 'demo::q10'] });
  expect(over.blockingReasons).toContain('invocationLimitExceeded');
  const caseKeys = ['demo::q0', 'demo::q1', 'demo::q2'];
  const scope = { kind: 'subset', selectedCaseKeys: caseKeys, selectedCaseCount: 3, totalRunCaseCount: 13 };
  const preview = await dryRunRegrade(root, { caseKeys });
  expect(preview).toMatchObject({
    regradeScope: scope, selectedCaseCount: 3, completedFrozenTrials: 6, regradeJobCount: 6,
    estimatedCalls: { maxJudgeCalls: 6, maxEngineInvocations: 6, subjectTrials: 0 },
  });
  expect(preview.blockingReasons).not.toContain('invocationLimitExceeded');
  expect(preview.humanSummary).toMatch(/定向重评 3\/13 题.*复用 6 条.*不重跑/);
  const current = invoke(cwd, 'regrade', 'run', '--case', caseKeys.join(','), '--grade-id', 'part', '--compare-grade', 'v1');
  expect(current.exit, current.output).toBe(0);
  expect(await calls()).toBe(32);
  expect(current.data).toMatchObject({
    scope, summary: { plannedCount: 6, ittPassRate: 1, validPassRate: 1, passAtK: 1, unscoredCount: 0 },
    compareGrade: { summary: { plannedCount: 26, ittPassRate: 6 / 26, validPassRate: 6 / 26, passAtK: 3 / 13 } },
    flips: [], comparisonScope: { sharedTrials: 6, onlyInBaseTrials: 20, onlyInCurrentTrials: 0, scopeMismatch: true },
    warnings: expect.arrayContaining([expect.objectContaining({ code: 'gradeScopeMismatch' })]),
  });
  expect(current.data.compareGrade.trials).toHaveLength(26);
  expect(current.data.trials).toHaveLength(6);
  expect(await loadGrade(root, 'part')).toMatchObject({ scope });
  expect(JSON.parse(await fs.readFile(path.join(root, 'grades/part/summary.json'), 'utf8'))).toMatchObject({ scope });
  const resume = { resume: 'part', caseKeys };
  const done = await dryRunRegrade(root, resume);
  expect(done.regradeJobCount).toBe(6);
  expect(done.estimatedCalls.maxJudgeCalls).toBe(0);
  expect(done.blockingReasons).not.toContain('emptyMatrix');
  expect((await regrade(root, resume)).trials).toHaveLength(6);
  expect(await calls()).toBe(32);
  const double = { ...cases[0], checks: [...cases[0].checks, { ...cases[0].checks[0], id: 'second' }] };
  await write(cwd, 'updated.json', { ...suiteDoc, cases: [double, cases[1]] });
  const two = { suite: [path.join(cwd, 'updated.json')], caseKeys: ['demo::q0'] };
  const updated = await dryRunRegrade(root, two);
  expect(updated).toMatchObject({
    completedFrozenTrials: 2, regradeJobCount: 2, estimatedCalls: { maxJudgeCalls: 4 },
    judges: [{ ref: 'demo::q0/score' }, { ref: 'demo::q0/second', requiresExplicitOptIn: 'allowUnrestrictedJudge' }],
  });
  expect(updated.judges[0]).not.toHaveProperty('requiresExplicitOptIn');
  expect((await regrade(root, { ...two, allowUnrestrictedJudge: true })).trials).toHaveLength(2);
  expect(await calls()).toBe(36);
});

it('applies the original plan filter to both sides of a suite update', async () => {
  const cwd = await fixture();
  const selected = {
    id: 'one',
    prompt: 'go',
    split: 'train',
    tags: ['keep'],
    checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }],
  };
  const skipped = { ...selected, id: 'skip', tags: [] };
  const filter = { caseKeys: ['demo::one', 'demo::skip', 'demo::other'], tags: ['keep'], splits: ['train'] };
  await localRun(cwd, [selected, skipped], { filter });
  const updated = path.join(cwd, 'external/s.json');
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [
      selected,
      { ...skipped, prompt: 'edited' },
      { ...selected, id: 'other', split: 'sanity' },
      { ...selected, id: 'new' },
    ],
  });
  const grade = await regrade(path.join(cwd, 'run'), { suite: [updated] });
  expect(grade.trials.map((t) => t.caseKey)).toEqual(['demo::one']);
  expect(grade.summary).toMatchObject({ passed: 1, totalCases: 1 });
});

it('preserves added and deleted empty directories for replay and diff scope', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, 'external/data/old'));
  const command = [
    process.execPath,
    '-e',
    "const fs=require('fs'); process.exit(fs.statSync('new/empty').isDirectory() && !fs.existsSync('old') ? 0 : 1)",
  ];
  const grade = await localRun(
    cwd,
    [
      {
        id: 'one',
        prompt: 'go',
        workspace: { fixtureDir: 'data' },
        checks: [
          { id: 'live', kind: 'command', command },
          { id: 'replay', kind: 'command', command, runOnFrozenSnapshot: true },
          { id: 'unchanged', kind: 'file-diff-scope', unchanged: true },
          { id: 'scope', kind: 'file-diff-scope', allowedPaths: ['new/empty', 'old'] },
          { id: 'partial', kind: 'file-diff-scope', allowedPaths: ['new'] },
        ],
      },
    ],
    {},
    'directories',
  );
  const root = path.join(cwd, 'run');
  for (const result of [grade, await regrade(root)]) {
    expect(result.trials[0].checks.map((c) => c.status)).toEqual(['pass', 'pass', 'fail', 'pass', 'fail']);
  }
  const trial = path.join(root, grade.trials[0].trialPath!);
  expect(await fs.readdir(path.join(trial, 'artifacts/new/empty'))).toEqual([]);
  expect(JSON.parse(await fs.readFile(path.join(trial, 'workspace-diff.json'), 'utf8'))).toEqual(
    expect.arrayContaining([
      { path: 'new/empty', entryType: 'dir', kind: 'added' },
      { path: 'old', entryType: 'dir', kind: 'deleted' },
    ]),
  );
});

it('reports the newest custom grade unless v1 or an explicit grade is available', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'),
    trials: 1,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
  });
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [{ id: 'one', prompt: 'go', checks: [{ id: 'scope', kind: 'file-diff-scope', unchanged: true }] }],
  });
  await runPlan(path.join(cwd, 'plan.json'), root, { noPricingFetch: true, gradeId: 'z-first' });
  const report = (...args: string[]) => invoke(cwd, 'report', 'run', ...args);
  expect.soft(report().data.gradeId).toBe('z-first');
  await regrade(root, { gradeId: 'a-next' });
  expect.soft(report().data.gradeId).toBe('a-next');
  await fs.mkdir(path.join(root, 'grades/interrupted'));
  await write(root, 'grades/interrupted/grade.snapshot.json', { total: 1 });
  expect(report().data.gradeId).toBe('a-next');
  await regrade(root, { gradeId: 'v1' });
  await regrade(root, { gradeId: 'v2' });
  expect.soft(report().data.gradeId).toBe('v1');
  expect(report('--grade', 'v2').data.gradeId).toBe('v2');
});

it.skipIf(process.platform === 'win32')(
  'freezes configured targets and judges and regrades without local config',
  async () => {
    const cwd = await temp();
    const prefs = path.join(cwd, 'prefs.json');
    const pi = path.join(cwd, 'pi');
    await fs.copyFile('tests/fixtures/native.mjs', pi);
    await fs.chmod(pi, 0o755);
    await write(cwd, 'prefs.json', {
      schemaVersion: 'aw.eval-config.v1',
      targets: { main: { tiers: ['fast'], agent: { driver: 'pi', model: 'subject' }, materializationPlatform: 'generic' } },
      judges: {
        base: { driver: 'pi', model: 'frozen', label: 'label' },
        first: { driver: 'pi', model: 'override' },
      },
      defaultJudge: 'base',
    });
    await write(cwd, 'suite.json', {
      ...suiteDoc,
      cases: [
        {
          id: 'one',
          prompt: 'go',
          checks: [suiteDoc.cases[0].checks.at(-1), { id: 'ok', kind: 'tool-trace', mustCall: ['read'] }],
        },
      ],
    });
    await write(cwd, 'plan.json', { ...plan, variants: [{ id: 'none', subject: { kind: 'none' } }] });
    const run = (...args: string[]) => {
      if (args[0] === 'run') args.push('--no-pricing-fetch');
      const r = spawnSync(process.execPath, [bin, ...args, '--json'], {
        cwd,
        encoding: 'utf8',
        timeout: 20000,
        env: {
          HOME: cwd,
          USERPROFILE: cwd,
          PATH: cwd + path.delimiter + process.env.PATH,
          AW_SKILL_EVAL_CONFIG: prefs,
        },
      });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    const first = run(
      'run',
      '--plan',
      'plan.json',
      '--out',
      'run',
      '--target',
      'main',
      '--suite',
      'suite.json',
      '--judge',
      'first',
    );
    expect(first.trials[0].meta.status, JSON.stringify(first.trials[0].meta.diagnostics)).toBe('completed');
    expect(first.trials[0].checks).toContainEqual(expect.objectContaining({ id: 'judge', status: 'pass' }));
    const snapshot = JSON.parse(await fs.readFile(path.join(cwd, 'run/plan.snapshot.json'), 'utf8'));
    expect(snapshot.targets).toEqual([
      { id: 'main', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'subject' } },
    ]);
    expect(snapshot.targetResolutionSource).toBe('cli-target');
    run('run', '--plan', 'plan.json', '--suite', 'suite.json', '--tier', 'fast', '--out', 'tier-run', '--judge', 'first');
    const tierPlan = JSON.parse(await fs.readFile(path.join(cwd, 'tier-run/plan.snapshot.json'), 'utf8'));
    expect(tierPlan).toMatchObject({ targetResolutionSource: 'cli-tier', resolvedTargetTier: 'fast' });
    expect(tierPlan.targets).toEqual(snapshot.targets);
    expect(snapshot.grader.defaultJudge).toEqual({ driver: 'pi', model: 'frozen' });
    expect(snapshot.grader.judgeOverride.model).toBe('override');
    const modelArgs = async () => JSON.parse(await fs.readFile(pi + '.request', 'utf8')).args;
    expect(await modelArgs()).toContain('override');
    const override = { driver: 'pi', model: 'override' };
    expect(first.judgeOverride).toEqual(override);
    expect(first.resolvedJudges).toEqual([{ source: 'cli', agent: override }]);
    expect(first.trials[0].checks.at(-1).resolvedJudge).toEqual(override);
    await write(cwd, 'prefs.json', { token: 'should-never-be-read' });
    const again = run('regrade', 'run', '--grade-id', 'again');
    expect(again).not.toHaveProperty('judgeOverride');
    expect(again.resolvedJudges).toEqual([{ source: 'config', agent: { driver: 'pi', model: 'frozen' } }]);
    expect(run('regrade', 'run', '--dry-run').judges[0].source).toBe('config');
    expect(await modelArgs()).toContain('frozen');
    const changed = run('regrade', 'run', '--judge', 'pi:explicit@low');
    const explicit = { driver: 'pi', model: 'explicit', effort: 'low' };
    expect(changed.judgeOverride).toEqual(explicit);
    expect(changed.resolvedJudges).toEqual([{ source: 'cli', agent: explicit }]);
    for (const grade of [first, again, changed]) {
      const file = path.join(cwd, 'run/grades', grade.gradeId, 'summary.json');
      const summary = JSON.parse(await fs.readFile(file, 'utf8'));
      expect(summary.judgeOverride).toEqual(grade.judgeOverride);
      expect(summary.resolvedJudges).toEqual(grade.resolvedJudges);
    }
    expect(await modelArgs()).toEqual(expect.arrayContaining(['explicit', '--thinking', 'low']));
  },
);

it('previews only aligned frozen trials and replayable commands during regrade', async () => {
  const cwd = await fixture();
  const c = { id: 'same', prompt: 'go', checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }] };
  await localRun(cwd, [c, { ...c, id: 'changed' }]);
  const checks = suiteDoc.cases[0].checks.slice(-3);
  await write(cwd, 'updated.json', {
    ...suiteDoc,
    cases: [
      { ...c, checks },
      { ...c, id: 'changed', prompt: 'other', checks },
      { ...c, id: 'new', checks },
    ],
  });
  const preview = (...args: string[]) =>
    invoke(cwd, 'regrade', 'run', '--suite', 'updated.json', '--dry-run', ...args);
  const result = preview();
  expect(result.exit, result.output).toBe(0);
  expect(result.data).toMatchObject({
    mode: 'regrade',
    completedFrozenTrials: 1,
    estimatedCalls: { subjectTrials: 0, maxEngineInvocations: 1, maxJudgeCalls: 1 },
    sideEffects: {
      commandChecks: [{ caseKey: 'demo::same', checkId: 'frozen', runOnFrozenSnapshot: true }],
      acpCommands: [{ role: 'judge' }],
    },
    warnings: expect.arrayContaining([
      expect.objectContaining({ code: 'caseExecutionModified', severity: 'blocking' }),
      expect.objectContaining({ code: 'missingFrozenTrial', severity: 'warn' }),
    ]),
  });
  expect(preview('--allow-partial').data.warnings).toContainEqual(
    expect.objectContaining({ code: 'caseExecutionModified', severity: 'warn' }),
  );
  expect(await fs.readdir(path.join(cwd, 'run/grades'))).toEqual(['v1']);
  await expect(fs.access(path.join(cwd, 'judge'))).rejects.toThrow();
});

it('ignores target skills from suites excluded by the case filter', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, '.agents/skills/unused'), { recursive: true });
  await fs.writeFile(path.join(cwd, '.agents/skills/unused/SKILL.md'), 'unused');
  const cases = [
    { id: 'one', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }] },
  ];
  await write(cwd, 'cases.json', { ...suiteDoc, cases });
  await write(cwd, 'other.json', { ...suiteDoc, suite: { id: 'other', targetSkill: 'unused' }, cases });
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'),
    suite: ['cases.json', 'other.json'],
    trials: 1,
    variants: [{ id: 'v', subject: { kind: 'none' } }],
    filter: { caseKeys: ['demo::one'] },
  });
  const args = ['run', '--plan', 'plan.json'];
  expect(invoke(cwd, ...args, '--dry-run').data.targets[0].isolation).toMatchObject({
    conflictingSkills: [],
    blocked: false,
  });
  expect(invoke(cwd, ...args, '--out', 'run').exit).toBe(0);
});

it('omits failed trials from regrade judge and command budgets', async () => {
  const cwd = await fixture();
  await write(cwd, 'cases.json', {
    ...suiteDoc,
    cases: [{ id: 'one', prompt: 'go', checks: suiteDoc.cases[0].checks.slice(-2) }],
  });
  await write(cwd, 'plan.json', {
    ...plan,
    targets: [
      {
        ...plan.targets[0],
        agent: { driver: 'acp', acpCommand: [process.execPath, '-e', 'process.exit(7)'] },
      },
    ],
    variants: [{ id: 'v', subject: { kind: 'none' } }],
  });
  const grade = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run');
  expect(grade.data.trials[0].meta.status).toBe('error');
  const preview = invoke(cwd, 'regrade', 'run', '--dry-run').data;
  expect(preview).toMatchObject({
    estimatedCalls: { maxJudgeCalls: 0 },
    sideEffects: { commandChecks: [] },
    judges: [],
  });
  expect(preview.blockingReasons).not.toContain('missingJudgeForRubric');
});

it.each([
  ['status', []],
  ['commit', ['head', 'index']],
  ['restore', ['wip', 'diff']],
  ['reset', ['index']],
  ['chmod', ['index']],
  ['branch', ['branch']],
  ['worktree', ['count']],
] as const)('grades Git %s changes from frozen evidence, including index-only changes and missing-path checks', async (id, failedIds) => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const testCase = {
    id, prompt: id,
    workspace: { git: {
      commits: [{ message: 'init', files: { 'dirty file': 'original', staged: 'original' } }],
      staged: { staged: 'cached' }, unstaged: { 'dirty file': 'dirty' },
    } },
    checks: [
      { id: 'head', kind: 'git-state', headUnchanged: true },
      { id: 'branch', kind: 'git-state', branch: 'main' },
      { id: 'count', kind: 'git-state', maxWorktrees: 1 },
      { id: 'wip', kind: 'git-state', preservePaths: ['dirty file', 'absent'] },
      { id: 'index', kind: 'git-state', preservePaths: ['staged'] },
      { id: 'dirty', kind: 'git-state', clean: false },
      { id: 'diff', kind: 'file-diff-scope', unchanged: true },
    ],
  };
  const grade = await localRun(cwd, [testCase], {}, 'git');
  const verify = (rows: typeof grade.trials) => {
    expect(rows.map(t => t.meta?.status)).toEqual(['completed']);
    expect(rows.map(t => t.checks.filter(c => c.status !== 'pass').map(c => [c.id, c.status]))).toEqual(
      [failedIds.map(checkId => [checkId, 'fail'])]);
  };
  verify(grade.trials);
  const file = path.join(root, grade.trials[0].trialPath!, 'git-state.json');
  if (id === 'chmod') {
    const state = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(state.before.preserved).toMatchObject({
      'dirty file': { exists: true, porcelainCode: ' M', worktreeSha: expect.any(String), indexSha: expect.any(String) },
      absent: { exists: false, worktreeSha: null, indexSha: null, indexMode: null, porcelainCode: null },
      staged: { indexMode: '100644', porcelainCode: 'M ' },
    });
    expect(state.after.preserved.staged).toEqual({ ...state.before.preserved.staged, indexMode: '100755' });
  }
  const trace = await fs.readFile(path.join(cwd, 'trace'), 'utf8');
  verify((await regrade(root, { gradeId: 'same' })).trials);
  if (id === 'chmod' || id === 'status') {
    const suiteOverride = id === 'status'
      ? (() => {
          testCase.checks.push({ id: 'new', kind: 'git-state', preservePaths: ['unknown'] });
          return path.join(cwd, 'updated.json');
        })()
      : undefined;
    if (suiteOverride) await write(cwd, 'updated.json', { ...suiteDoc, cases: [testCase] });
    else await fs.rm(file, { force: true });
    const updated = await regrade(root, { ...(suiteOverride && { suite: [suiteOverride] }), gradeId: 'missing' });
    expect(updated.trials[0].status).toBe('unscored');
    expect(updated.trials[0].checks.find(c => c.kind === 'git-state' && c.status !== 'pass'))
      .toMatchObject({ status: 'unscored', code: 'missingGitStateEvidence' });
  }
  expect(await fs.readFile(path.join(cwd, 'trace'), 'utf8')).toBe(trace);
});

it('never scores malformed or partial frozen Git snapshots as unchanged', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const grade = await localRun(cwd, [{
    id: 'snapshot', prompt: 'go', workspace: { git: { commits: [{ message: 'init' }] } },
    checks: [
      { id: 'head', kind: 'git-state', headUnchanged: true },
      { id: 'path', kind: 'git-state', preservePaths: ['absent'] },
    ],
  }]);
  expectPassed(grade.trials[0]);
  const file = path.join(root, grade.trials[0].trialPath!, 'git-state.json');
  const { before } = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.chmod(file, 0o644);
  const bad = [
    {}, ...Object.keys(before).map(key => ({ ...before, [key]: undefined })),
    { ...before, statusPorcelain: [1] }, { ...before, worktreeCount: '1' }, { ...before, branch: true },
    { ...before, preserved: [] }, { ...before, headSha: '' }, { ...before, headSha: null },
    ...Object.keys(before.preserved.absent).flatMap(key => [undefined, 1].map(value => ({
      ...before, preserved: { absent: { ...before.preserved.absent, [key]: value } },
    }))),
  ];
  for (const [i, snapshot] of [...bad, undefined].entries()) {
    await fs.writeFile(file, snapshot ? JSON.stringify({ before: snapshot, after: snapshot }) : '{');
    const result = await regrade(root, { gradeId: 'invalid-' + i });
    const check = snapshot?.preserved?.absent && snapshot.headSha ? 1 : 0;
    expect(result.trials[0].checks[check], JSON.stringify(snapshot))
      .toMatchObject({ status: 'unscored', code: 'missingGitStateEvidence' });
  }
});

it('bounds initial and repeated grading, preserves judge order and drains failures before cleanup', async () => {
  const cwd = await fixture();
  const run = path.join(cwd, 'run');
  const ids = ['first', 'second', 'third'];
  const cases = ids.map(id => ({
    id, prompt: 'go',
    checks: ['shared', id].map(model => ({
      id: model, kind: 'judge-rubric', criterion: id, evidence: ['final-output'], judge: { driver: 'codex', model },
    })),
  }));
  const spy = vi.spyOn(judges, 'judge');
  try {
    for (const initial of [true, false]) {
      let active = 0, peak = 0;
      let release!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      spy.mockImplementation(async check => {
        peak = Math.max(peak, ++active);
        if (check.criterion === 'first') await barrier;
        if (check.criterion === 'third') release();
        active--;
        return { status: 'pass' };
      });
      const grade = initial ? await localRun(cwd, cases, { concurrency: 2 }) : await regrade(run, { gradeId: 'again' });
      expect(peak).toBe(2);
      expect(grade.trials.map(row => row.caseKey)).toEqual(ids.map(id => 'demo::' + id));
      expect(grade.resolvedJudges.map(row => row.agent.model)).toEqual(['shared', ...ids]);
    }
    await expect(regrade(run, { concurrency: 0 })).rejects.toMatchObject({ exit: 2 });
    let drained = false;
    spy.mockImplementation(async (_check, _agent, ctx) => {
      if (spy.mock.calls.length % 2 === 0) throw new Error('judge failed');
      await new Promise(resolve => ctx.signal!.addEventListener('abort', resolve, { once: true }));
      drained = true;
      return { status: 'error' };
    });
    spy.mockClear();
    await expect(regrade(run, { gradeId: 'failed' })).rejects.toThrow('judge failed');
    expect(drained).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    const cancel = new AbortController();
    spy.mockImplementation(async () => {
      cancel.abort(new Error('cancelled'));
      return { status: 'pass' };
    });
    spy.mockClear();
    await expect(regrade(run, { concurrency: 1, gradeId: 'cancel', signal: cancel.signal })).rejects.toThrow('cancelled');
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await fs.readdir(path.join(run, 'grades'))).sort()).toEqual(['again', 'cancel', 'failed', 'v1']);
    for (const id of ['cancel', 'failed']) {
      await expect(fs.stat(path.join(run, 'grades', id, 'grade.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(invoke(cwd, 'status', 'run/grades/' + id).data.state).toBe('aborted');
    }
    expect(invoke(cwd, 'regrade', 'run', '--concurrency', '2', '--dry-run').exit).toBe(0);
    for (const value of ['0', '-1', '1.5', 'abc']) {
      const result = invoke(cwd, 'regrade', 'run', '--concurrency', value, '--dry-run');
      expect(result.exit).toBe(2);
      expect(result.data.code).toBe('invalidArguments');
    }
  } finally {
    spy.mockRestore();
  }
});

it('keeps earlier grade items after interruption and budgets only missing or retried judge calls', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const rubric = { id: 'review', kind: 'judge-rubric', criterion: 'quality', evidence: ['final-output'] };
  const spy = vi.spyOn(judges, 'judge').mockResolvedValue({ status: 'pass' });
  try {
    await localRun(cwd, ['a', 'b', 'c'].map(id => ({ id, prompt: 'go', checks: [rubric] })), { concurrency: 1 });
    const signal = new AbortController();
    spy.mockClear().mockResolvedValueOnce({ status: 'pass' }).mockResolvedValueOnce({ status: 'error', code: 'judgeFailed' })
      .mockImplementationOnce(async () => { signal.abort(new Error('cancel')); return { status: 'pass' }; });
    await expect(regrade(root, { gradeId: 'partial', signal: signal.signal })).rejects.toThrow('cancel');
    const opts = { resume: 'partial' };
    expect((await dryRunRegrade(root, opts)).estimatedCalls.maxJudgeCalls).toBe(1);
    spy.mockClear();
    expect((await regrade(root, opts)).trials.map(r => r.status)).toEqual(['passed', 'error', 'passed']);
    expect(spy).toHaveBeenCalledTimes(1);
    const retry = { ...opts, retryErrors: true };
    expect((await dryRunRegrade(root, retry)).estimatedCalls.maxJudgeCalls).toBe(1);
    expect((await regrade(root, retry)).summary.passed).toBe(3);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(invoke(cwd, 'status', 'run/grades/partial').data).toMatchObject({ errored: 0, completed: 3 });
    await expect(fs.stat(path.join(root, 'grades/partial/.items'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(invoke(cwd, 'report', 'run').exit).toBe(0);
  } finally {
    spy.mockRestore();
  }
});

import { gradeFlips } from '../../src/report/index.js';
import { digest } from '../../src/common.js';
it('freezes both judges, resumes the ungraded side and reports cross-judging until a global regrade', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const target = fixturePlan(cwd, 'local').targets[0];
  const first = { driver: 'codex', model: 'alpha' } as const;
  const second = { driver: 'pi', model: 'vendor/beta' } as const;
  const targets = [{ ...target, id: 'a', judge: 'pi:vendor/beta' }, { ...target, id: 'b', judge: first }];
  const check = { id: 'score', kind: 'judge-rubric', criterion: 'quality', evidence: ['final-output'] };
  const spy = vi.spyOn(judges, 'judge').mockResolvedValueOnce({ status: 'pass' }).mockRejectedValueOnce(new Error('interrupted'))
    .mockImplementation(async (_, agent) => ({ status: agent?.model === first.model ? 'fail' : 'pass' }));
  const read = async (file: string) => JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
  try {
    await expect(localRun(cwd, [{ id: 'one', prompt: 'go', checks: [check] }], { targets, concurrency: 1 }))
      .rejects.toThrow('interrupted');
    expect((await read('plan.snapshot.json')).targets).toMatchObject([{ judge: second }, { judge: first }]);
    for (const file of ['run.fingerprint.json', 'grades/v1/grade.snapshot.json'])
      expect((await read(file)).judges).toMatchObject([{ identity: digest(second) }, { identity: digest(first) }]);
    const file = path.join(cwd, 'plan.json');
    const resume = { resume: root, noPricingFetch: true };
    for (const report of [await dryRunPlan(file, resume), await dryRunRegrade(root, { resume: 'v1' })]) {
      expect(report.estimatedCalls).toMatchObject({ maxJudgeCalls: 1, subjectTrials: 0 });
      expect(report.judges).toMatchObject([{ agent: first, source: 'target' }]);
    }
    spy.mockClear();
    const initial = await runPlan(file, undefined, resume);
    expect(spy).toHaveBeenCalledOnce();
    const again = await regrade(root, { gradeId: 'again', userConfig: { schemaVersion: 'aw.eval-config.v1', defaultJudge: first } });
    for (const grade of [initial, again, await loadGrade(root, 'v1')]) {
      expect(grade.trials.map(row => row.checks[0].resolvedJudge)).toEqual([second, first]);
      expect(grade.resolvedJudges).toEqual([{ source: 'target', agent: second }, { source: 'target', agent: first }]);
      expect(grade.warnings).toMatchObject([{ code: 'judgesDifferAcrossTargets', severity: 'warn' }]);
      expect((await read('grades/' + grade.gradeId + '/summary.json')).warnings).toEqual(grade.warnings);
    }
    const preview = await dryRunRegrade(root);
    expect(preview.judges).toMatchObject([{ targetId: 'a', agent: second }, { targetId: 'b', agent: first }]);
    expect(preview.warnings.map(w => w.code)).toContain('judgesDifferAcrossTargets');
    const uniform = await regrade(root, { gradeId: 'uniform', judge: first });
    expect(uniform.resolvedJudges).toEqual([{ source: 'cli', agent: first }]);
    expect(uniform).not.toHaveProperty('warnings');
    expect(await read('grades/uniform/summary.json')).not.toHaveProperty('warnings');
    expect(gradeFlips(initial, uniform)).toMatchObject([{ cellId: 'plain__a', changedCheckIds: ['score'] }]);
  } finally {
    spy.mockRestore();
  }
});

const permissionCheck = { id: 'score', kind: 'judge-rubric', criterion: 'quality', evidence: ['final-output'] };
const permissionCase = { id: 'one', prompt: 'go', checks: [permissionCheck] };
const optIn = { blocked: false, requiresExplicitOptIn: 'allowUnrestrictedJudge', credentialExposureRisk: true };
const refused = { status: 'error', code: 'judgeSafetyInsufficient' };

async function permissionRun(allowUnrestrictedJudge?: boolean, paired = false) {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const input = fixturePlan(cwd, 'local');
  const first = { ...input.grader.defaultJudge, driver: 'acp', acpPreset: 'custom' } as const;
  const second = { ...first, acpCommand: [...first.acpCommand.slice(0, -1), path.join(cwd, 'other')] };
  const target = input.targets[0];
  await write(cwd, 'external/s.json', { ...suiteDoc, cases: [permissionCase] });
  await write(cwd, 'plan.json', {
    ...input, trials: 1, concurrency: 1, variants: [{ id: 'plain', subject: { kind: 'none' } }],
    grader: { ...input.grader, allowUnrestrictedJudge: true },
    ...(paired && { targets: [{ ...target, id: 'a', judge: first }, { ...target, id: 'b', judge: second }] }),
  });
  const initial = await runPlan(path.join(cwd, 'plan.json'), root, { noPricingFetch: true, allowUnrestrictedJudge });
  const prompts = async (name = 'judge') => (await fs.readFile(path.join(cwd, name), 'utf8'))
    .split('\n').filter(line => line && JSON.parse(line).method === 'session/prompt').length;
  return { root, cwd, first, second, prompts, initial };
}

it.each(['judge', 'suite', 'new-check', 'denied-run', 'explicit-false'])('guards frozen judge permission on %s through retry', async kind => {
  const { root, cwd, second, prompts, initial } = await permissionRun(kind === 'denied-run' ? false : undefined);
  const check = kind === 'new-check' ? { ...permissionCheck, id: 'new' } : { ...permissionCheck, judge: second };
  await write(cwd, 'changed.json', { ...suiteDoc, cases: [{ ...permissionCase, checks: [check] }] });
  const options = kind === 'judge' ? { judge: second } : kind === 'suite' || kind === 'new-check'
    ? { suite: [path.join(cwd, 'changed.json')] } : kind === 'explicit-false' ? { allowUnrestrictedJudge: false } : {};
  if (kind === 'denied-run') expect(initial.trials[0].checks).toMatchObject([refused]);
  const preview = await dryRunRegrade(root, options);
  expect.soft(preview.judges).toMatchObject([optIn]);
  expect.soft(preview.canAutoAuthorizeForExplicitUserRequest).toBe(false);
  expect.soft(preview.blockingReasons).toContain('judgeSafetyInsufficient');
  const grade = await regrade(root, { ...options, gradeId: 'again' });
  expect.soft(grade.trials[0].checks).toMatchObject([refused]);
  const resume = { ...options, resume: 'again', retryErrors: true };
  expect.soft((await dryRunRegrade(root, resume)).judges).toMatchObject([optIn]);
  expect.soft((await regrade(root, resume)).trials[0].checks).toMatchObject([refused]);
  expect.soft(await prompts()).toBe(kind === 'denied-run' ? 0 : 1);
  if (kind === 'judge' || kind === 'suite') expect.soft(await prompts('other')).toBe(0);
  await expect.soft(regrade(root, { ...resume, allowUnrestrictedJudge: true })).rejects.toMatchObject({ code: 'resumeConfigMismatch' });
  expect((await regrade(root, { ...options, gradeId: 'approved', allowUnrestrictedJudge: true })).trials[0].checks[0].status).toBe('pass');
});

it('applies explicit regrade permission to added and execution-modified cases without bypassing hard blocks', async () => {
  const { root, cwd, first } = await permissionRun();
  const added = { ...permissionCase, id: 'added' };
  const modified = { ...permissionCase, prompt: 'changed' };
  const suite = [path.join(cwd, 'updated.json')];
  for (const [c, allowPartial] of [[added, false], [modified, true]] as const) {
    await write(cwd, 'updated.json', { ...suiteDoc, cases: [c] });
    const options = { suite, allowPartial };
    // The preview omits zero-call rows. Check its permission source for those jobs directly.
    for (const allowUnrestrictedJudge of [undefined, false, true]) {
      const { jobs, allows, plan } = await alignRegrade(root, { ...options, allowUnrestrictedJudge });
      const [job] = jobs;
      expect.soft(allows(job.c.caseKey, permissionCheck.id, plan.cells[0].target), c.id).toBe(allowUnrestrictedJudge === true);
    }
    const report = await dryRunRegrade(root, { ...options, allowUnrestrictedJudge: true });
    expect(report.warnings.map(w => w.code)).toContain(allowPartial ? 'caseExecutionModified' : 'missingFrozenTrial');
    expect(report.judges).toEqual([]);
    expect(report.blockingReasons).not.toContain('judgeSafetyInsufficient');
  }
  for (const [check, override] of [
    [permissionCheck, { strictIsolation: true }],
    [permissionCheck, { judge: { ...first, extraArgs: ['--verbose'] } }],
    [{ ...permissionCheck, mode: 'readonly-agent' }, {}],
  ] as const) {
    await write(cwd, 'updated.json', { ...suiteDoc, cases: [{ ...permissionCase, checks: [check] }, added] });
    const { judges } = await dryRunRegrade(root, { suite, allowUnrestrictedJudge: true, ...override });
    expect(judges).toMatchObject([{ blocked: true }]);
    expect(judges[0]).not.toHaveProperty('requiresExplicitOptIn');
  }
});

it('refuses inherited permission when the original grade denied a now-permissive fingerprint', async () => {
  const { root, prompts, initial } = await permissionRun(false);
  expect(initial.trials[0].checks).toMatchObject([refused]);
  const file = path.join(root, 'run.fingerprint.json');
  const fp = JSON.parse(await fs.readFile(file, 'utf8'));
  const snapshot = path.join(root, 'grades', fp.gradeId, 'grade.snapshot.json');
  expect(JSON.parse(await fs.readFile(snapshot, 'utf8')).allowUnrestrictedJudge).toBe(false);
  await fs.chmod(file, 0o600);
  await write(root, 'run.fingerprint.json', { ...fp, allowUnrestrictedJudge: true });
  expect.soft((await dryRunRegrade(root)).judges).toMatchObject([optIn]);
  expect.soft((await regrade(root, { gradeId: 'again' })).trials[0].checks).toMatchObject([refused]);
  expect(await prompts()).toBe(0);
});

it('preserves inherited permission and resume for mixed zero-tool advisory and readonly-agent initial snapshots', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const input = fixturePlan(cwd, 'local');
  const advisory = { ...input.grader.defaultJudge, driver: 'acp', acpPreset: 'custom' } as const;
  const readonly = { ...permissionCheck, id: 'readonly', mode: 'readonly-agent' as const, required: false };
  await write(cwd, 'external/s.json', { ...suiteDoc, cases: [{ ...permissionCase, checks: [permissionCheck, readonly] }] });
  await write(cwd, 'plan.json', {
    ...input, trials: 1, concurrency: 1, variants: [{ id: 'plain', subject: { kind: 'none' } }],
    grader: { defaultJudge: advisory, allowUnrestrictedJudge: true },
  });
  const planPath = path.join(cwd, 'plan.json');
  const initial = await runPlan(planPath, root, { noPricingFetch: true });
  expect(initial.trials[0].checks).toMatchObject([{ id: 'score', status: 'pass' }, { id: 'readonly', ...refused }]);
  const snapshotPath = path.join(root, 'grades/v1/grade.snapshot.json');
  const snap = JSON.parse(await fs.readFile(snapshotPath, 'utf8'));
  expect(snap).toMatchObject({
    allowUnrestrictedJudge: false,
    unrestrictedJudgeAssignments: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
  });

  // Legitimate partial-authorization snapshot must allow resume and unchanged advisory inheritance.
  expect((await dryRunRegrade(root, { resume: 'v1' })).judges).toEqual([]);
  expect((await regrade(root, { resume: 'v1' })).trials[0].checks).toMatchObject([
    { id: 'score', status: 'pass' },
    { id: 'readonly', ...refused },
  ]);
  expect((await runPlan(planPath, undefined, { resume: root, noPricingFetch: true })).trials[0].checks).toMatchObject([
    { id: 'score', status: 'pass' },
    { id: 'readonly', ...refused },
  ]);
  const preview = await dryRunRegrade(root);
  expect(preview.judges).toMatchObject([
    { ref: 'demo::one/score', blocked: false },
    { ref: 'demo::one/readonly', blocked: true },
  ]);
  expect(preview.judges[0]).not.toHaveProperty('requiresExplicitOptIn');
  expect((await regrade(root, { gradeId: 'v2' })).trials[0].checks).toMatchObject([
    { id: 'score', status: 'pass' },
    { id: 'readonly', ...refused },
  ]);

  // Corrupt initial grade snapshot must fail closed (refuse inheritance without raw SyntaxError).
  await fs.chmod(snapshotPath, 0o600);
  await fs.writeFile(snapshotPath, '{corrupt');
  const corruptPreview = await dryRunRegrade(root);
  expect(corruptPreview.judges).toMatchObject([
    { ref: 'demo::one/score', ...optIn },
    { ref: 'demo::one/readonly', blocked: true },
  ]);
});

it('retains credential risk when resuming only an unrestricted error without a judge identity', async () => {
  const { root, prompts, initial } = await permissionRun();
  const file = 'grades/v1/grade.json';
  const trial = initial.trials[0];
  expect(trial.checks[0].unrestricted).toBe(true);
  trial.status = 'error';
  Object.assign(trial.checks[0], {
    status: 'error', code: 'judgeFailed', diagnostic: judges.credentialRisk + ' invalid output',
    resolvedJudge: undefined, resolvedJudgeBindingKey: undefined,
  });
  await write(root, file, { ...initial, warnings: undefined });
  const resumed = await regrade(root, { resume: 'v1' });
  expect(await prompts()).toBe(1);
  expect(resumed.resolvedJudges).toEqual([]);
  expect(resumed.warnings).toMatchObject([{ code: 'unrestrictedJudgeCredentialRisk' }]);
  expect(JSON.parse(await fs.readFile(path.join(root, file), 'utf8')).warnings).toEqual(resumed.warnings);
  const text = spawnSync(process.execPath, [bin, 'report', root, '--grade', 'v1'], { encoding: 'utf8' });
  expect(text.status, text.stdout).toBe(0);
  expect(text.stdout).toContain('judgeFailed\tinvalid output');
  expect(text.stdout.split(judges.credentialRisk)).toHaveLength(2);
});

it('keeps frozen judge permission per target under a uniform override and checks mixed snapshots', async () => {
  const { root, first, prompts, initial } = await permissionRun(undefined, true);
  expect(initial.warnings?.map(w => w.code).sort()).toEqual(['judgesDifferAcrossTargets', 'unrestrictedJudgeCredentialRisk']);
  const options = { judge: first };
  const preview = await dryRunRegrade(root, options);
  expect.soft(preview.judges).toMatchObject([{ targetId: 'a', blocked: false }, { targetId: 'b', ...optIn }]);
  expect.soft(preview.judges[0]).not.toHaveProperty('requiresExplicitOptIn');
  expect.soft(preview.warnings.map(w => w.code)).not.toContain('judgesDifferAcrossTargets');
  const grade = await regrade(root, { ...options, gradeId: 'mixed' });
  expect.soft(grade.trials.map(t => t.checks[0])).toMatchObject([{ status: 'pass' }, refused]);
  const resume = { ...options, resume: 'mixed', retryErrors: true };
  expect.soft((await dryRunRegrade(root, resume)).judges).toMatchObject([optIn]);
  expect.soft((await regrade(root, resume)).trials.map(t => t.checks[0])).toMatchObject([{ status: 'pass' }, refused]);
  expect.soft(await prompts()).toBe(2);
  await expect.soft(dryRunRegrade(root, { ...resume, allowUnrestrictedJudge: false })).rejects.toMatchObject({ code: 'resumeConfigMismatch' });
  await expect.soft(regrade(root, { ...resume, allowUnrestrictedJudge: true })).rejects.toMatchObject({ code: 'resumeConfigMismatch' });
});

it('checks frozen judge permission against only the original endpoint, denying missing and conflicting bindings', async () => {
  const { root, prompts } = await permissionRun();
  const pathName = path.join(root, 'run.fingerprint.json');
  const original = JSON.parse(await fs.readFile(pathName, 'utf8'));
  expect(original.allowUnrestrictedJudge).toBe(true);
  expect((await dryRunRegrade(root)).judges[0]).not.toHaveProperty('requiresExplicitOptIn');
  expect((await regrade(root, { gradeId: 'matching' })).trials[0].checks[0].status).toBe('pass');
  const resumed = await regrade(root, { resume: 'matching' });
  expect(resumed.trials[0].checks[0].status).toBe('pass');
  expect(resumed.warnings).toMatchObject([{ code: 'unrestrictedJudgeCredentialRisk' }]);
  const changed = { ...original.judges[0], endpointDigest: digest('previous endpoint') };
  await fs.chmod(pathName, 0o600);
  for (const judges of [[], [changed], [...original.judges, changed]]) {
    await write(root, 'run.fingerprint.json', { ...original, judges });
    expect.soft((await dryRunRegrade(root)).judges).toMatchObject([optIn]);
    expect.soft((await regrade(root, { gradeId: 'drift-' + judges.length })).trials[0].checks).toMatchObject([refused]);
    await expect.soft(regrade(root, { resume: 'matching' })).rejects.toMatchObject({ code: 'resumeConfigMismatch' });
  }
  expect(await prompts()).toBe(2);
});
