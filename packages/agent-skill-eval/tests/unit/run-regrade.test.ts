import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { expect, it } from 'vitest';
import { runPlan, regrade } from '../../src/index.js';
import { temp, bin, plan, invoke, fixturePlan, suiteDoc, write, fixture, localRun } from './run-helpers.js';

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
    invoke(cwd, 'regrade', 'run'),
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
    expect(result.data.resolvedJudges).toEqual([]);
    expect(result.data.trials[0].checks.at(-1)).not.toHaveProperty('resolvedJudge');
  }
  await expect(fs.access(path.join(cwd, 'judge'))).rejects.toThrow();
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

it('selects the newest custom grade and refreshes an existing HTML report atomically', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const html = path.join(cwd, 'report.html');
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'),
    trials: 1,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
  });
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [{ id: 'one', prompt: 'go', checks: [{ id: 'scope', kind: 'file-diff-scope', unchanged: true }] }],
  });
  await runPlan(path.join(cwd, 'plan.json'), root, { gradeId: 'z-first' });
  const report = (...args: string[]) => invoke(cwd, 'report', 'run', '--html', html, ...args);
  expect.soft(report().data.gradeId).toBe('z-first');
  await fs.writeFile(html, 'replace');
  const inode = (await fs.stat(html)).ino;
  await regrade(root, { gradeId: 'a-next' });
  expect.soft(report().data.gradeId).toBe('a-next');
  expect.soft((await fs.stat(html)).ino).not.toBe(inode);
  expect.soft(await fs.readFile(html, 'utf8')).toContain('a-next');
  await regrade(root, { gradeId: 'v1' });
  await regrade(root, { gradeId: 'v2' });
  expect.soft(report().data.gradeId).toBe('v1');
  expect(report('--grade', 'v2').data.gradeId).toBe('v2');
  const link = path.join(cwd, 'alias');
  await fs.symlink(cwd, link, 'junction');
  for (const target of [root, path.join(link, 'report.html')]) {
    expect(invoke(cwd, 'report', 'run', '--html', target).exit).toBe(2);
  }
  const [ref] = JSON.parse(await fs.readFile(path.join(root, 'trials.json'), 'utf8'));
  const frozenMeta = path.join(root, ref.trialPath, 'trial-meta.json');
  const frozenCased = path.join(root, ref.trialPath.replace(/^trials/, 'Trials'), 'trial-meta.json');
  const beforeMeta = await fs.readFile(frozenMeta, 'utf8');
  for (const frozen of [
    frozenMeta,
    frozenCased,
    path.join(root, 'PLAN.SNAPSHOT.JSON'),
    path.join(root, 'plan.snapshot.json'),
    path.join(root, 'grades', 'v1', 'grade.json'),
    path.join(root, 'COMPARISONS', 'x.html'),
  ]) {
    expect.soft(invoke(cwd, 'report', 'run', '--html', frozen).exit).toBe(2);
  }
  expect(await fs.readFile(frozenMeta, 'utf8')).toBe(beforeMeta);
  expect(invoke(cwd, 'report', 'run', '--html', path.join(root, 'report.html')).exit).toBe(0);
  expect(await fs.readFile(html, 'utf8')).toContain('v2');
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
