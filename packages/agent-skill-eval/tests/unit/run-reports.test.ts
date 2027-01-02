import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { runPlan, regrade, dryRunRegrade, loadGrade, terminalTable } from '../../src/index.js';
import { gradeFlips } from '../../src/report/index.js';
import { credentialRisk } from '../../src/grader/judge.js';
import * as runtime from '@lesliechan721/aw-process-runtime';
import { bin, temp, plan, fake, invoke, fixturePlan, suiteDoc, write, fixture, localRun } from './run-helpers.js';

it('discloses a suite-only regrade subset in previews, persisted grades and terminal comparisons', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const one = { id: 'one', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }] };
  await localRun(cwd, [one, { ...one, id: 'two' }]);
  await write(cwd, 'updated.json', { ...suiteDoc, cases: [one] });
  const suite = [path.join(cwd, 'updated.json')];
  const scope = { kind: 'subset', selectedCaseKeys: ['demo::one'], selectedCaseCount: 1, totalRunCaseCount: 2 };
  expect(await dryRunRegrade(root, { suite })).toMatchObject({ regradeScope: scope, humanSummary: expect.stringContaining('1/2 题') });
  for (const args of [['regrade', 'run', '--suite', 'updated.json', '--grade-id', 'part'], ['report', 'run', '--grade', 'part']]) {
    const text = spawnSync(process.execPath, [bin, ...args, '--compare-grade', 'v1'], { cwd, encoding: 'utf8' });
    expect(text.status, text.stdout).toBe(0);
    expect(text.stdout).toMatch(/仅覆盖 1\/2 题.*全量 ITT/);
    expect(text.stdout).toMatch(/试验范围不一致.*共有 1.*仅基线 1.*仅当前 0.*通过率/);
  }
  expect(await loadGrade(root, 'part')).toMatchObject({ scope });
  await write(cwd, 'updated.json', { ...suiteDoc, cases: [one, { ...one, id: 'two', applicableVariants: ['elsewhere'] }] });
  const narrowed = await regrade(root, { suite, gradeId: 'narrowed' });
  expect(narrowed.scope).toMatchObject({ kind: 'subset', coveredRunCaseCount: 1, totalRunCaseCount: 2 });
  expect(terminalTable(narrowed)).toMatch(/仅覆盖 1\/2 题/);
});

it('reconciles equal-sized grades by trial identity, including added cases without attempts', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const one = { id: 'one', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }] };
  await localRun(cwd, [one, { ...one, id: 'two' }]);
  await write(cwd, 'updated.json', { ...suiteDoc, cases: [one, { ...one, id: 'new' }] });
  const current = await regrade(root, { suite: [path.join(cwd, 'updated.json')], gradeId: 'changed' });
  expect(current.scope).toMatchObject({ kind: 'updated', coveredRunCaseCount: 1, totalRunCaseCount: 2, addedCaseCount: 1 });
  expect(current.trials[1]).toMatchObject({ attempt: null, status: 'unscored' });
  const report = (base: string) => invoke(cwd, 'report', 'run', '--grade', 'changed', '--compare-grade', base).data;
  expect(report('v1')).toMatchObject({
    comparisonScope: { sharedTrials: 1, onlyInBaseTrials: 1, onlyInCurrentTrials: 1, scopeMismatch: true },
    warnings: expect.arrayContaining([expect.objectContaining({ code: 'gradeScopeMismatch', severity: 'warn' })]),
    flips: [], summary: { plannedCount: 2, ittPassRate: 0.5, validPassRate: 1 },
    compareGrade: { summary: { plannedCount: 2, ittPassRate: 1 } },
  });
  const same = report('changed');
  expect(same).toMatchObject({
    comparisonScope: { sharedTrials: 2, onlyInBaseTrials: 0, onlyInCurrentTrials: 0, scopeMismatch: false }, flips: [],
  });
  expect(same.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'gradeScopeMismatch' }));
});

it('loads grades-only archives and backfills old grades only from usable snapshots', async () => {
  const root = await temp();
  await fs.mkdir(path.join(root, 'grades/v1'), { recursive: true });
  const grade = { gradeId: 'v1', cells: { c: {} }, trials: [], cases: [] };
  const file = 'grades/v1/grade.json';
  await write(root, file, grade);
  const load = () => loadGrade(root, 'v1');
  expect(await load()).not.toHaveProperty('cellLabels');
  const snapshot = 'plan.snapshot.json';
  await fs.writeFile(path.join(root, snapshot), '{');
  expect(await load()).not.toHaveProperty('cellLabels');
  const cells = [{ id: 'c', variant: 'a', target: 't' }];
  const variants = [{ id: 'a', label: '启用' }];
  for (const targets of [undefined, [], [null]]) {
    await write(root, snapshot, { cells, variants, targets });
    expect(await load()).not.toHaveProperty('cellLabels');
  }
  await write(root, snapshot, { cells, variants, targets: [{ id: 't' }] });
  expect((await load()).cellLabels).toStrictEqual({ c: '启用' });
  await write(root, snapshot, { cells, variants, targets: [{ id: 't' }, { id: 'other' }] });
  expect((await load()).cellLabels).toStrictEqual({ c: '启用 / t' });
  const targets = [{ id: 't', label: '快速' }];
  await write(root, snapshot, { cells, variants: [{ id: 'a' }], targets });
  expect((await load()).cellLabels).toStrictEqual({ c: '快速' });
  await write(root, snapshot, { cells, variants: [{ id: 'a' }, { id: 'b' }], targets });
  expect((await load()).cellLabels).toStrictEqual({ c: 'a / 快速' });
  expect(JSON.parse(await fs.readFile(path.join(root, file), 'utf8'))).toStrictEqual(grade);
  await write(root, file, { ...grade, cellLabels: { c: '冻结名称', bad: 42 } });
  expect((await load()).cellLabels).toStrictEqual({ c: '冻结名称' });
});

it('restores unrestricted warnings from checks alone, even in grades-only archives', async () => {
  const root = await temp();
  await fs.mkdir(path.join(root, 'grades/v1'), { recursive: true });
  const file = path.join(root, 'grades/v1/grade.json');
  const check = { kind: 'judge-rubric', status: 'error', unrestricted: true };
  const warning = { code: 'unrestrictedJudgeCredentialRisk', severity: 'warn', scope: 'judge', message: credentialRisk };
  for (const warnings of [undefined, [warning]]) {
    const old = JSON.stringify({ gradeId: 'v1', trials: [{}, { checks: [check, check] }], warnings });
    await fs.writeFile(file, old);
    expect((await loadGrade(root, 'v1')).warnings).toEqual([warning]);
    expect(await fs.readFile(file, 'utf8')).toBe(old);
  }
});

it('keeps bare IDs without names and prefers real current names over baseline names in flips', async () => {
  const cwd = await fixture();
  const first = await localRun(cwd, [{
    id: 'one', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
  }]);
  const grade = await loadGrade(path.join(cwd, 'run'), 'v1');
  expect(first).not.toHaveProperty('cellLabels');
  expect(grade).not.toHaveProperty('cellLabels');
  expect(terminalTable(grade).split('\n')[1].split('\t')[0]).toBe('plain__toy');
  const current = { ...grade, trials: [{ ...grade.trials[0], status: 'failed' as const, checks: [] }] };
  const flip = {
    caseKey: 'demo::one', cellId: 'plain__toy', attempt: 1, trialPath: grade.trials[0].trialPath,
    fromStatus: 'passed', toStatus: 'failed', changedCheckIds: ['clean'],
  };
  const base = { ...grade, cases: [{ ...grade.cases[0], title: 'demo::one' }] };
  expect(gradeFlips(base, current)).toStrictEqual([flip]);
  const named = { ...base, cellLabels: { plain__toy: '原组合' }, cases: [{ ...grade.cases[0], title: '原题' }] };
  expect(gradeFlips(named, current)).toStrictEqual([{ ...flip, cellLabel: '原组合', caseTitle: '原题' }]);
  expect(gradeFlips(named, {
    ...current, cellLabels: { plain__toy: '新组合' }, cases: [{ ...grade.cases[0], title: '新题' }],
  })).toStrictEqual([{ ...flip, cellLabel: '新组合', caseTitle: '新题' }]);
});

it.skipIf(process.platform === 'win32')(
  'keeps OAuth paths and identity intact while scrubbing auth and provider credentials from evidence and report JSON',
  async () => {
    const cwd = await temp();
    const out = path.join(cwd, 'run');
    await write(cwd, 'auth.json', {
      type: 'oauth',
      auth_mode: 'chatgpt',
      tokens: { access_token: 'private-string' },
    });
    await fs.writeFile(path.join(cwd, 'config.toml'), [
      'model_provider = "local"',
      '[model_providers.local]',
      'env_key = "CUSTOM_GATEWAY"',
      'http_headers = { X = "private-string-header", Y = "escaped\\\"value" }',
    ].join('\n'));
    await write(cwd, 'cases.json', {
      ...suiteDoc,
      suite: { id: 'chatgpt-prompts' },
      cases: [{ id: 'one', prompt: 'go', checks: [{ id: 'f', kind: 'file-match', path: 'src/oauth.ts' }] }],
    });
    await write(cwd, 'plan.json', {
      ...plan,
      variants: [{ id: 'v', subject: { kind: 'none' } }],
      targets: [{ ...plan.targets[0], agent: { driver: 'codex' } }],
    });
    await fs.writeFile(
      path.join(cwd, 'codex'),
      `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('fake'); process.exit(0); }
process.stdin.resume();
fs.mkdirSync('src');
const config = fs.readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8');
const text = 'export const mode = "oauth"; // private-string ' + process.env.CUSTOM_GATEWAY + ' ' + config;
fs.writeFileSync('src/oauth.ts', text);
console.log(JSON.stringify({type:'item.completed', model:'chatgpt-private-string', item:{type:'agent_message', text}}));
console.log('{"type":"turn.completed"}');
`,
      { mode: 0o755 },
    );
    vi.stubEnv('CODEX_HOME', cwd);
    vi.stubEnv('CUSTOM_GATEWAY', 'custom-env-value');
    vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
    try {
      await runPlan(path.join(cwd, 'plan.json'), out, { noPricingFetch: true });
      const [ref] = JSON.parse(await fs.readFile(path.join(out, 'trials.json'), 'utf8'));
      for (const file of [
        'trajectory.jsonl',
        'final-output.md',
        'workspace-diff.patch',
        'artifacts/src/oauth.ts',
        'trial-meta.json',
      ]) {
        const content = await fs.readFile(path.join(out, ref.trialPath, file), 'utf8');
        expect(content).not.toMatch(/private-string|custom-env-value|escaped|REDACTED\]-header/);
        expect(content).toContain('[REDACTED]');
        expect(content).toContain(file === 'trial-meta.json' ? 'chatgpt-prompts::one' : 'oauth');
      }
      const report = invoke(cwd, 'report', 'run');
      expect(report.exit, report.output).toBe(0);
      expect(report.output).not.toMatch(/private-string|custom-env-value|escaped\\+"value|REDACTED\]-header/);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

const privateCommandText = /stdout-canary|stderr-canary|missing-canary|cause-canary/;

async function checkCommandReports(cwd: string, gradeId: string) {
  const root = path.join(cwd, 'run');
  const grade = await loadGrade(root, gradeId);
  const live = await fs.readFile(path.join(root, grade.trials[0].trialPath!, 'live-checks.json'), 'utf8');
  const saved = await fs.readFile(path.join(root, 'grades', gradeId, 'grade.json'), 'utf8');
  const report = invoke(cwd, 'report', 'run', '--grade', gradeId);
  expect(report.exit, report.output).toBe(0);
  const table = terminalTable(grade);
  for (const text of [live, saved, report.output, table]) expect(text).not.toMatch(privateCommandText);
  expect(report.data.trials).toEqual(grade.trials);
  expect(JSON.parse(live)).toEqual(grade.trials[0].checks.filter(c => c.id.startsWith('live-')));
  return table;
}

it('reports only exit codes and missing indices for live and replayed command failures', async () => {
  const cwd = await fixture();
  const cases = [
    { expectedExitCode: 7, stdoutContains: ['ok'], diagnostic: undefined },
    { expectedExitCode: 2, diagnostic: 'expected exitCode 2, got 7' },
    { expectedExitCode: 7, stdoutContains: ['ok', 'missing-canary'], diagnostic: 'missing stdoutContains[1]' },
    { stdoutContains: ['missing-canary', 'ok', 'missing-canary-2'],
      diagnostic: 'expected exitCode 0, got 7; missing stdoutContains indices: 0, 2' },
    { expectedExitCode: 7, stdoutContains: Array.from({ length: 18 }, (_, i) => 'missing-canary-' + i),
      diagnostic: 'missing stdoutContains indices: 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15… (18 total)' },
  ];
  const checks = ['live', 'replay'].flatMap(mode => cases.map(({ expectedExitCode, stdoutContains }, i) => ({
    id: mode + '-' + i, kind: 'command', runOnFrozenSnapshot: mode === 'replay', expectedExitCode, stdoutContains,
    command: [process.execPath, '-e', "console.log('stdout-canary ok'); console.error('stderr-canary'); process.exitCode=7"],
  })));
  const first = await localRun(cwd, [{ id: 'one', title: '核对结果', prompt: 'go', checks }], {
    variants: [{ id: 'plain', label: '普通版', subject: { kind: 'none' } }],
  });
  for (const grade of [first, await regrade(path.join(cwd, 'run'), { gradeId: 'again' })]) {
    const table = await checkCommandReports(cwd, grade.gradeId);
    expect(grade.trials[0].status).toBe('failed');
    for (const [i, check] of grade.trials[0].checks.entries()) {
      const { diagnostic } = cases[i % cases.length];
      if (diagnostic) {
        expect(check).toMatchObject({ status: 'fail', diagnostic });
        expect(table).toContain('普通版 (plain__toy)\t核对结果 (demo::one)\t' + check.id + '\tfail\trequired\t' + diagnostic);
      } else {
        expect(check.status).toBe('pass');
        expect(check).not.toHaveProperty('diagnostic');
        expect(table).not.toContain(check.id);
      }
    }
  }
});

it('limits live and replayed command errors to verified process categories', async () => {
  const cwd = await fixture();
  const failures = [
    ['timeout', 'SIGKILL', 'command timed out'],
    ['abort', 'SIGTERM', 'command aborted'],
    ['max-buffer', 'SIGTERM', 'command output exceeded max buffer'],
    ['complete', 'SIGTERM', 'command terminated by signal SIGTERM'],
    ['complete', null, 'command exited without exit code'],
    ['complete', 'SIGTERM\nstderr-canary', 'command exited without exit code'],
    [null, null, 'command failed to start'],
    ['throw', null, 'command execution failed'],
  ] as const;
  const checks = ['live', 'replay'].flatMap(mode => failures.map((_, i) => ({
    id: mode + '-' + i, kind: 'command', runOnFrozenSnapshot: mode === 'replay', command: ['probe-command', String(i)],
  })));
  const run = runtime.runProviderProcess;
  const spy = vi.spyOn(runtime, 'runProviderProcess').mockImplementation(async (request, ...rest) => {
    if (request.executable !== 'probe-command') return run(request, ...rest);
    const [terminationReason, signal] = failures[Number(request.args[0])];
    const output = { stdout: 'stdout-canary', stderr: 'stderr-canary' };
    if (terminationReason === 'throw')
      throw Object.assign(new Error(output.stderr, { cause: 'cause-canary' }), { result: output });
    return {
      ...output, terminationReason, signal: signal as NodeJS.Signals | null, exitCode: null,
      timedOut: terminationReason === 'timeout', cancelled: terminationReason === 'abort',
      maxBufferExceeded: terminationReason === 'max-buffer', stdoutTruncated: false, stderrTruncated: false,
      descendantCleanupGuaranteed: false, gradingEvidenceAccepted: true, containmentMode: 'verified-observed',
    };
  });
  try {
    const first = await localRun(cwd, [{ id: 'one', prompt: 'go', checks }]);
    const again = await regrade(path.join(cwd, 'run'), { gradeId: 'again' });
    for (const grade of [first, again]) {
      const table = await checkCommandReports(cwd, grade.gradeId);
      expect(grade.trials[0].status).toBe('error');
      for (const [i, check] of grade.trials[0].checks.entries()) {
        const diagnostic = failures[i % failures.length][2];
        expect(check).toMatchObject({ status: 'error', code: 'commandFailed', diagnostic });
        expect(table).toContain(check.id + '\terror\trequired\tcommandFailed\t' + diagnostic);
      }
    }
    const requests = spy.mock.calls.filter(([request]) => request.executable === 'probe-command');
    expect(requests).toHaveLength(failures.length * 3);
    for (const [request] of requests) expect(request.maxBufferBytes).toBe(16 * 1024 * 1024);
  } finally {
    spy.mockRestore();
  }
});

it('keeps command diagnostics out of judge prompts without changing optional failures or hiding results', async () => {
  const cwd = await fixture();
  const checks = [
    { id: 'optional', kind: 'command', required: false, command: [process.execPath, '-e', 'process.exitCode=1'] },
    { id: 'judge', kind: 'judge-rubric', criterion: 'ok', evidence: ['mechanical-results'] },
  ];
  const grade = await localRun(cwd, [
    { id: 'one', prompt: 'go', checks },
    { id: 'two', prompt: 'go', gradingPolicy: { shortCircuitOnRequiredMechanicalFailure: false }, checks: [
      { ...checks[0], id: 'required', required: true },
      { ...checks[0], id: 'error', required: true },
      checks[1],
    ] },
  ], { concurrency: 1, grader: { ...fixturePlan(cwd).grader, allowUnrestrictedJudge: true } });
  expect(grade.trials.map(t => t.status)).toEqual(['passed', 'failed']);
  // Even a diagnostic already present in a frozen result must stay out of the prompt.
  const root = path.join(cwd, 'run');
  const second = grade.trials[1];
  const live = path.join(second.trialPath!, 'live-checks.json');
  await fs.chmod(path.join(root, live), 0o600);
  await write(root, live, [second.checks[0], {
    ...second.checks[1], status: 'error', code: 'commandFailed', diagnostic: 'command timed out',
  }]);
  const again = await regrade(root, { gradeId: 'again' });
  expect(again.trials.map(t => t.status)).toEqual(['passed', 'error']);
  const prompts = (await fs.readFile(path.join(cwd, 'judge'), 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line)).filter(m => m.method === 'session/prompt');
  expect(prompts).toHaveLength(4);
  for (const [i, trial] of [...grade.trials, ...again.trials].entries()) {
    const text = prompts[i].params.prompt[0].text;
    const candidate = JSON.parse(text.split('<untrusted_candidate>\n')[1].split('\n</untrusted_candidate>')[0]);
    expect(trial.checks.at(-1)?.status).toBe('pass');
    const commands = trial.checks.slice(0, -1);
    expect(candidate).toStrictEqual([commands.map(({ diagnostic, ...rest }) => rest)]);
  }
  expect(again.trials[1].checks[1].diagnostic).toBe('command timed out');
  expect(terminalTable(grade)).toContain('demo::one\toptional\tfail\toptional\texpected exitCode 0, got 1');
});

it('counts missing observations by case even with no regressions or unloaded passes in a single variant', async () => {
  const grade = await localRun(await fixture(), [{
    id: 'one', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
  }]);
  const cell = grade.cells.plain__toy;
  expect(terminalTable(grade)).not.toContain('异常汇总');
  const [base] = cell.cases;
  const observed = { ...base, targetSkillLoadRate: 1, unloadedPassCount: 0, skillLoadNullReason: undefined };
  const gap = { ...base, caseKey: 'demo::gap', plannedCount: 3, skillLoadNullReason: 'observability_gap' as const };
  const unknown = { ...base, caseKey: 'demo::unknown', skillLoadNullReason: 'unknown' as const };
  const column = (...cases: typeof cell.cases) => {
    cell.cases = cases;
    const text = terminalTable(grade);
    expect(text).toContain('异常汇总');
    return text.split('\n').at(-1)!.split('\t')[3];
  };
  expect(column(observed, gap)).toBe('0（已观测1题，缺观测1题）');
  expect(column(gap)).toBe('—（缺观测1题）');
  expect(column(unknown)).toBe('—（原因未知1题）');
  expect(column(observed, gap, unknown)).toBe('0（已观测1题，缺观测1题，原因未知1题）');
  expect(column(observed, { ...unknown, skillLoadNullReason: undefined })).toBe('0（已观测1题，原因未知1题）');
});

it('renders command and judge diagnostics as single terminal rows without control sequences', async () => {
  const grade = await localRun(await fixture(), [{
    id: 'one', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
  }]);
  const diagnostic = '\x1b[31m错误\x1b[0m\r\nnext\tpart\x00\x7f\x85\u2028\x9d0;title\x9cend';
  const error = { status: 'error', required: true, checkDigest: 'old' } as const;
  grade.trials[0].checks = [
    { ...error, kind: 'command', id: 'old', code: 'commandFailed' },
    { ...error, kind: 'command', id: 'probe', code: 'commandFailed', diagnostic },
    { ...error, kind: 'judge-rubric', id: 'judge', code: 'judgeFailed', diagnostic },
  ];
  const lines = terminalTable(grade).split('\n').slice(2);
  expect(lines).toHaveLength(3);
  expect(lines[0]).toBe('plain__toy\tdemo::one\told\terror\trequired\tcommandFailed');
  for (const line of lines.slice(1)) {
    expect(line).not.toMatch(/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]|\[31m|\[0m/);
    expect(line.split('\t').at(-1)).toMatch(/^错误 +next +part +end$/);
  }
});

it('marks a trial as errored on unconfirmed live check cleanup even for optional checks', async () => {
  const cwd = await fixture();
  const run = runtime.runProviderProcess;
  const audit = vi.spyOn(runtime, 'runProviderProcess').mockImplementation(async (...args) => {
    if (args[0].executable === 'live-check')
      throw Object.assign(new Error('stderr-canary'), { name: 'ProviderProcessCleanupError' });
    return run(...args);
  });
  try {
    const grade = await localRun(cwd, [
      {
        id: 'one',
        prompt: 'go',
        checks: [
          { id: 'ok', kind: 'file-diff-scope', unchanged: true },
          { id: 'probe', kind: 'command', command: ['live-check'], required: false },
        ],
      },
    ]);
    const live = await fs.readFile(path.join(cwd, 'run', grade.trials[0].trialPath!, 'live-checks.json'), 'utf8');
    expect(live).not.toMatch(privateCommandText);
    expect(JSON.parse(live)).toMatchObject([{
      id: 'probe', status: 'error', code: 'processCleanupUnconfirmed', diagnostic: 'process cleanup unconfirmed',
    }]);
    expect(grade.trials[0]).toMatchObject({
      status: 'error',
      code: 'processCleanupUnconfirmed',
      meta: {
        status: 'error',
        cleanupConfirmed: false,
        isolation: 'host-shared',
        diagnostics: ['processCleanupUnconfirmed', expect.stringContaining('host-shared')],
      },
    });
  } finally {
    audit.mockRestore();
  }
});

it('preserves validated caseKey identities matching credential words and marks unfinished reads unscored', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'unfinished-read'),
    trials: 1,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
  });
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    suite: { id: 'token' },
    cases: [
      {
        id: 'alpha',
        prompt: 'go',
        checks: [{ id: 'absent', kind: 'trigger-loaded', skill: 'demo', expectedLoaded: false }],
      },
    ],
  });
  const grade = await runPlan(path.join(cwd, 'plan.json'), root, { noPricingFetch: true });
  expect(grade.trials).toHaveLength(1);
  expect(grade.trials[0]!.caseKey).toBe('token::alpha');
  expect(grade.trials[0]!.status).toBe('unscored');
  expect(grade.trials[0]!.checks[0]).toMatchObject({ status: 'unscored', code: 'observabilityGap' });
  const again = await regrade(root, { gradeId: 'v2' });
  expect(again.trials[0]!.status).toBe('unscored');
});

it('previews effective calls and side effects without creating output or executing commands', async () => {
  const cwd = await fixture();
  const c = suiteDoc.cases[0];
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [
      {
        ...c,
        workspace: { ...c.workspace, setupCommands: [`echo sk-canary12345 > "${path.join(cwd, 'marker')}"`] },
      },
    ],
  });
  const before = await fs.readdir(cwd);
  const result = invoke(cwd, 'run', '--plan', 'plan.json', '--dry-run', '--allow-unrestricted-judge');
  expect(result.exit, result.output).toBe(0);
  expect(result.data).toMatchObject({
    mode: 'run',
    selectedCaseCount: 1,
    applicableCellCount: 1,
    estimatedCalls: {
      subjectTrials: 2,
      maxSubjectTurns: 4,
      maxJudgeCalls: 2,
      maxEngineInvocations: 6,
      hasShortCircuitableRubrics: true,
    },
    sideEffects: {
      hasAnyExternalSideEffects: true,
      awMaterializeVariants: ['with'],
      acpCommands: [{ role: 'target' }, { role: 'judge' }],
      pathPrepend: [{ dirs: ['bin'] }],
    },
    canAutoAuthorizeForExplicitUserRequest: false,
  });
  expect(result.data.warnings.map((w: { code: string }) => w.code)).toEqual(
    expect.arrayContaining([
      'multiTurnCostUnboundedByTurnCount',
      'unrestrictedJudgeCredentialRisk',
      'hostSharedIsolation',
    ]),
  );
  expect(result.output).not.toContain('canary12345');
  expect(result.data.humanSummary).toContain('echo [REDACTED]');
  expect(result.data.humanSummary).toContain('凭据');
  expect(result.data.humanSummary).toContain('插件');
  expect(result.data.sideEffects.setupCommands[0].commands[0]).toContain('[REDACTED]');
  expect(await fs.readdir(cwd)).toEqual(before);
  const bad = invoke(cwd, 'run', '--plan', 'sk-canary12345', '--dry-run');
  expect(bad.exit).not.toBe(0);
  expect(bad.output).not.toContain('canary12345');
});

it('scrubs command arguments, URL credentials and short tokens in successful CLI reports', async () => {
  const cwd = await temp();
  const command = ['tool', '--token', 'plain-canary', 'ssh://user:other-canary@host', 'sk-short'];
  await write(cwd, 'suite.json', {
    ...suiteDoc,
    cases: [
      {
        id: 'one',
        prompt: 'go',
        workspace: { files: { ghp_keyCanary: 'fixture' } },
        checks: [{ id: 'check', kind: 'command', command }],
      },
    ],
  });
  const result = invoke(cwd, 'cases', 'validate', 'suite.json');
  expect(result.exit).toBe(0);
  expect(result.output).not.toMatch(/plain-canary|other-canary|sk-short|keyCanary/);
  expect(result.data.cases[0].checks[0].command).toEqual([
    'tool',
    '--token',
    '[REDACTED]',
    'ssh://[REDACTED]@host',
    '[REDACTED]',
  ]);
});

it('recovers only unconditional compound reads backed by the materialized SKILL.md', async () => {
  const cwd = await fixture();
  const header = '---\nname: demo\ndescription: demo\n---\n';
  const disk = header + 'real body\n'.repeat(30);
  const file = '.agents/skills/demo/SKILL.md';
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), disk);
  const read = 'cat ' + file;
  const calls = {
    full: { command: 'zsh -lc "' + read + '; false"', output: 'before\n' + disk.replaceAll('\n', '\r\n') },
    head: { command: 'bash -c "head -n 25 ' + file + '; false"', output: disk.slice(0, 200) },
    sed: { command: "sed -n '1,25p' " + file + '\nfalse', output: disk.slice(0, 220) },
    cmd: { command: 'cmd /c "type ' + file + ' & exit 1"', output: disk },
    ps: { command: 'powershell -Command "Get-Content ' + file + '; exit 1"', output: disk },
    single: { command: read, output: disk },
    and: { command: 'false && ' + read, output: disk },
    or: { command: 'true || ' + read, output: disk },
    exit: { command: "printf '" + header + "'; exit 1; " + read, output: disk },
    ret: { command: 'return; ' + read, output: disk },
    exec: { command: 'exec false; ' + read, output: disk },
    forged: { command: read + '; false', output: header + 'fake body'.repeat(40) },
    partial: { command: read + '; false', output: disk.slice(0, 220) },
    short: { command: 'head ' + file + '; false', output: disk.slice(0, 199) },
    missing: { command: read + '; false', output: disk + 'cat: ' + file + ': No such file or directory' },
    denied: { command: read + '; false', output: disk + 'cat: ' + file + ': Permission denied' },
    outside: { command: 'cat ../demo/SKILL.md; exit 1', output: disk },
  };
  const grade = await localRun(cwd, [{
    id: 'compound', prompt: JSON.stringify(calls),
    checks: [{ id: 'load', kind: 'trigger-loaded', skill: 'demo' }],
  }], { variants: [{ id: 'local', subject: { kind: 'skill-dirs', dirs: ['demo'] } }] }, 'compound');
  const log = await fs.readFile(path.join(cwd, 'run', grade.trials[0].trialPath!, 'trajectory.jsonl'), 'utf8');
  const events = log.trim().split('\n').map((line) => JSON.parse(line));
  expect(events.filter((e) => e.type === 'tool_result')).toHaveLength(Object.keys(calls).length);
  expect(events.flatMap((e, i) => e.type === 'skill_load' ? [events[i - 1].callId] : []))
    .toEqual(['full', 'head', 'sed', 'cmd', 'ps']);
  expect(grade.trials[0].status).toBe('passed');
});

const rubric = { id: 'rubric', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] };

async function checkFailureReports(cwd: string, causes: string[]) {
  const root = path.join(cwd, 'run');
  const grade = await loadGrade(root, 'v1');
  for (const text of [JSON.stringify(grade), terminalTable(grade)]) {
    expect(text).not.toMatch(/stderr-canary|rpc-canary|native-canary|literal-sensitive/);
    for (const cause of causes) expect(text.includes(cause), cause).toBe(true);
  }
}

it.skipIf(process.platform === 'win32')('reports scrubbed native judge failures through grade JSON and terminal output', async () => {
  const cwd = await fixture();
  const messages = {
    codex: [{ type: 'error', message: 'network down' }, { type: 'turn.failed', error: { message: 'no quota' } }],
    pi: [
      { type: 'error', error: 'bad request' },
      ...['error', 'aborted'].map((stopReason) => ({
        type: 'message_end', message: { role: 'assistant', content: [], stopReason, errorMessage: 'pi ' + stopReason },
      })),
    ],
    claude: [{ type: 'result', is_error: true, result: 'unavailable token=native-canary' }],
  };
  for (const [driver, events] of Object.entries(messages)) {
    const lines = events.map((e) => JSON.stringify(e)).join('\n');
    await fs.writeFile(path.join(cwd, driver), `#!/usr/bin/env node
process.stdin.resume();
console.log(${JSON.stringify(lines)});
console.error('backend failed token=stderr-canary');
process.exitCode = 9;
`, { mode: 0o755 });
  }
  vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(key, cwd);
  try {
    const checks = Object.keys(messages).map((driver) => ({ ...rubric, id: driver, judge: { driver } }));
    const grade = await localRun(cwd, [{ id: 'bad', prompt: 'go', checks }]);
    for (const check of grade.trials[0].checks) {
      expect(check).toMatchObject({ status: 'error', code: 'judgeFailed' });
      expect(check.diagnostic).toContain('backend failed');
      expect(check.diagnostic).toContain('9');
    }
    await checkFailureReports(cwd, ['network down', 'no quota', 'pi error', 'pi aborted', 'bad request', 'unavailable', '[REDACTED]']);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('reports scrubbed ACP failures from handshake through prompt and early exit', async () => {
  const cwd = await fixture();
  const methods = ['initialize', 'session/new', 'session/set_model', 'session/set_config_option', 'session/prompt'];
  const checks = [...methods, 'early-exit'].map((method, i) => ({
    ...rubric, id: 'judge' + i,
    judge: { driver: 'acp', model: 'new', acpCommand: [process.execPath, fake, method === 'early-exit' ? method : 'fail-' + method] },
  }));
  const grade = await localRun(cwd, [{ id: 'bad', title: '评判异常', prompt: 'go', checks }], {
    variants: [{ id: 'plain', label: '普通版', subject: { kind: 'none' } }], grader: { allowUnrestrictedJudge: true },
  });
  const table = terminalTable(grade);
  expect(table.split('\n')[1].split('\t')[0]).toBe('普通版 (plain__toy)');
  expect(table).toContain('\n普通版 (plain__toy)\t评判异常 (demo::bad)\tjudge0\tjudgeFailed');
  for (const [index, check] of grade.trials[0].checks.entries()) {
    expect(check).toMatchObject({ status: 'error', code: 'judgeFailed' });
    expect(check.diagnostic).toContain('provider refused');
    if (index < methods.length) {
      expect(check.diagnostic).toContain('RPC denied');
      expect(check.diagnostic).toContain(methods[index]);
    }
  }
  await checkFailureReports(cwd, ['RPC denied', 'provider refused', '[REDACTED]', ...methods]);
});

it('reports truncated trajectory evidence on passing checks in frozen JSON and terminal diagnostics', async () => {
  const cwd = await fixture();
  await localRun(cwd, [{
    id: 'long', prompt: '文'.repeat(9000),
    checks: [{ ...rubric, evidence: ['trajectory-summary'] }, { ...rubric, id: 'final' }],
  }], { grader: { ...fixturePlan(cwd).grader, allowUnrestrictedJudge: true } });
  const report = invoke(cwd, 'report', 'run');
  expect(report.exit, report.output).toBe(0);
  const [summary, final] = report.data.trials[0].checks;
  expect(summary).toMatchObject({
    status: 'pass', evidenceTruncated: true, evidenceTruncation: { truncatedTurns: [1], omittedEvents: 0 },
  });
  expect(final).not.toHaveProperty('evidenceTruncated');
  const terminal = spawnSync(process.execPath, [bin, 'report', 'run'], { cwd, encoding: 'utf8' });
  expect(terminal.status, terminal.stderr).toBe(0);
  expect(terminal.stdout).toMatch(/demo::long.*rubric.*evidenceTruncated.*truncatedTurns=1.*omittedEvents=0/);
});

it('freezes only confirmed ACP models alongside requested model and effort', async () => {
  const cwd = await fixture();
  const modes = ['local', 'config_option', 'confirm-model', 'confirm-config_option'];
  const targets = modes.map((mode) => {
    const target = fixturePlan(cwd, mode).targets[0];
    return { ...target, id: mode, agent: { ...target.agent, model: 'wanted', effort: 'high' } };
  });
  const grade = await localRun(cwd, [{
    id: 'model', prompt: 'go', checks: [{ kind: 'file-diff-scope', id: 'clean', unchanged: true }],
  }], { targets });
  expect(grade.summary.passed).toBe(4);
  const metas = await Promise.all(grade.trials.map(async (trial) =>
    JSON.parse(await fs.readFile(path.join(cwd, 'run', trial.trialPath!, 'trial-meta.json'), 'utf8'))));
  expect(metas.map((m) => m.observedModel)).toEqual([null, null, 'reported', 'reported']);
  expect(metas.map((m) => m.observedEffort)).toEqual([null, null, null, 'high']);
  for (const meta of metas) expect(meta).toMatchObject({ requestedModel: 'wanted', requestedEffort: 'high' });
});

it('deduplicates projected judges by source and omits raw command arguments', async () => {
  const cwd = await fixture();
  const agent = { driver: 'acp', model: 'reviewer', acpCommand: [process.execPath, fake, 'judge'] };
  const checks = [
    rubric,
    { ...rubric, id: 'explicit', judge: agent },
    { ...rubric, id: 'unsafe', judge: { ...agent, extraArgs: ['private-canary'] } },
    { ...rubric, id: 'sensitive', judge: { ...agent, model: 'sk-sensitive', extraArgs: ['private-canary'] } },
  ];
  const grade = await localRun(cwd, [{ id: 'graded', prompt: 'go', checks }], {
    grader: { defaultJudge: agent, allowUnrestrictedJudge: true },
  });
  const projected = { driver: 'acp', acpPreset: 'custom', model: 'reviewer', customCommand: true };
  const hidden = { ...projected, model: '[REDACTED]' };
  expect(grade.resolvedJudges).toEqual([
    { source: 'plan', agent: projected }, { source: 'check', agent: projected }, { source: 'check', agent: hidden },
  ]);
  expect(grade.trials[0].checks.map((c) => c.resolvedJudge)).toEqual([projected, projected, projected, hidden]);
  const root = path.join(cwd, 'run');
  const again = await regrade(root, { judge: { ...agent, driver: 'acp' }, gradeId: 'again' });
  expect(again.judgeOverride).toEqual(projected);
  expect(again.resolvedJudges).toEqual([{ source: 'cli', agent: projected }]);
  for (const id of ['v1', 'again']) {
    for (const name of ['grade.json', 'summary.json']) {
      const raw = await fs.readFile(path.join(root, 'grades', id, name), 'utf8');
      expect(raw).not.toMatch(/private-canary|sk-sensitive|acp\.mjs|extraArgs|acpCommand/);
      expect(JSON.parse(raw).resolvedJudges).toEqual(id === 'v1' ? grade.resolvedJudges : again.resolvedJudges);
    }
  }
});

it.skipIf(process.platform === 'win32')('attributes native tail failures to the affected file only', async () => {
  const cwd = await fixture();
  await fs.copyFile('tests/fixtures/native.mjs', path.join(cwd, 'codex'));
  await fs.chmod(path.join(cwd, 'codex'), 0o755);
  await fs.mkdir(path.join(cwd, 'demo'));
  const disk = '---\nname: demo\ndescription: test\n---\nRead this.\n';
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), disk);
  vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('CODEX_HOME', cwd);
  try {
    const grade = await localRun(cwd, [{
      id: 'native', prompt: 'compound-tail',
      workspace: { files: { 'sample/SKILL.md': disk.replace('demo', 'sample') } },
      checks: [{ kind: 'trigger-loaded', id: 'read', expectedLoadedSkills: ['demo'] }],
    }], {
      targets: [{ ...plan.targets[0], agent: { driver: 'codex' } }],
      variants: [{ id: 'local', subject: { kind: 'skill-dirs', dirs: ['demo'] } }],
    });
    expect(grade.trials[0].meta?.status).toBe('completed');
    expect(grade.trials[0].checks[0].status).toBe('pass');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('uses the model confirmed when only the reasoning effort is changed', async () => {
  const cwd = await fixture();
  const targets = ['confirm-config_option', 'config_option'].map((mode) => {
    const target = fixturePlan(cwd, mode).targets[0];
    return { ...target, id: mode, agent: { ...target.agent, model: 'fake', effort: 'high' } };
  });
  const grade = await localRun(cwd, [{
    id: 'model', prompt: 'go', checks: [{ kind: 'file-diff-scope', id: 'clean', unchanged: true }],
  }], { targets });
  const metas = await Promise.all(grade.trials.map(async (trial) =>
    JSON.parse(await fs.readFile(path.join(cwd, 'run', trial.trialPath!, 'trial-meta.json'), 'utf8'))));
  expect(metas.map((m) => m.observedModel)).toEqual(['reported', 'fake']);
});

it('keeps command boundaries and only active variants on the authorization card', async () => {
  const cwd = await fixture();
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'), trials: 1,
    variants: ['active', 'idle'].map((id) => ({ id, subject: { kind: 'none' } })),
  });
  const preview = async (command: string) => {
    await write(cwd, 'external/s.json', { ...suiteDoc, cases: [{
      id: 'setup', prompt: 'go', applicableVariants: ['active'], workspace: { setupCommands: [command] },
      checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
    }] });
    return invoke(cwd, 'run', '--plan', 'plan.json', '--dry-run').data;
  };
  const first = await preview('echo init touch marker');
  const second = await preview('echo init\ntouch marker');
  expect(second.humanSummary).not.toBe(first.humanSummary);
  expect(second.humanSummary).toContain('echo init\\ntouch marker');
  expect(second.variants).toEqual([{ id: 'active' }]);
  expect(second.humanSummary).not.toContain('idle');
});

it.skipIf(process.platform === 'win32')('bounds native judge diagnostics for early exits and split emoji', async () => {
  const cwd = await fixture();
  await fs.writeFile(path.join(cwd, 'codex'), `#!/bin/sh
echo "Auth expired token=stderr-canary ${'Z'.repeat(650)}" >&2
exit 1
`, { mode: 0o755 });
  await fs.writeFile(path.join(cwd, 'pi'), `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'error', error: 'x'.repeat(511) + '😀' })));
`, { mode: 0o755 });
  vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']) vi.stubEnv(key, cwd);
  try {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['f' + i, 'data']));
    const grade = await localRun(cwd, [{
      id: 'bad', prompt: 'go', workspace: { files },
      checks: [
        { ...rubric, id: 'auth', mode: 'readonly-agent', judge: { driver: 'codex' } },
        { ...rubric, id: 'emoji', judge: { driver: 'pi' } },
      ],
    }]);
    const [auth, emoji] = grade.trials[0].checks;
    expect(auth).toMatchObject({ status: 'error', code: 'judgeFailed' });
    expect(auth.diagnostic).toContain('Auth expired token=[REDACTED]');
    expect(auth.diagnostic).not.toMatch(/Invalid closed session|stderr-canary/);
    expect(auth.diagnostic!.length).toBeLessThanOrEqual(512);
    expect(emoji).toMatchObject({ code: 'judgeFailed', diagnostic: 'x'.repeat(511) });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('accepts --user-simulator only on run and requires confirmation below the automatic call limit', async () => {
  const cwd = await temp();
  await write(cwd, 'cases.json', {
    ...suiteDoc, cases: [{
      id: 'chat', prompt: 'go', checks: [{ id: 'x', kind: 'file-diff-scope', unchanged: true }],
      interaction: { mode: 'simulated-user', persona: 'owner', goal: 'choose', stopCondition: 'done', maxTurns: 3 },
    }],
  });
  await write(cwd, 'plan.json', {
    ...plan, targets: [{ ...plan.targets[0], agent: { driver: 'codex' } }],
    variants: [{ id: 'v', subject: { kind: 'none' } }], userSimulator: 'acp/opencode:unsafe',
  });
  const run = (...args: string[]) => invoke(cwd, 'run', '--plan', 'plan.json', '--no-config', ...args);
  const preview = run('--user-simulator', 'pi:operator', '--dry-run');
  expect(preview.exit, preview.output).toBe(0);
  expect(preview.data).toMatchObject({
    estimatedCalls: { maxSubjectTurns: 3, maxUserSimulatorCalls: 2, maxEngineInvocations: 5 },
    canAutoAuthorizeForExplicitUserRequest: false,
  });
  expect(preview.data.humanSummary).toMatch(/模拟用户.*operator.*2.*次/);
  expect(preview.data.humanSummary).toContain('含动态多轮须人工确认');
  expect(run('--user-simulator', 'unknown', '--out', 'out')).toMatchObject({ exit: 2, data: { code: 'unknownPreset' } });
  expect(run('--allow-unrestricted-judge', '--out', 'out')).toMatchObject({
    exit: 1, data: { code: 'simulatorSafetyInsufficient' },
  });
  expect(invoke(cwd, 'regrade', 'out', '--user-simulator', 'pi:operator').exit).toBe(2);
  await expect(fs.stat(path.join(cwd, 'out'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('projects the paired matrix by variant and reports only expected skill loads from actual skill directories', async () => {
  const cwd = await fixture();
  for (const name of ['a', 'demo']) {
    await fs.mkdir(path.join(cwd, name));
    await fs.writeFile(path.join(cwd, name, 'SKILL.md'), name);
  }
  const auditNotes = { errorCost: 'high', rationale: 'load a', minimalCounterexample: 'load demo' };
  const checks = [{ id: 'b', kind: 'trigger-loaded', skill: 'demo' }];
  await write(cwd, 'external/s.json', {
    ...suiteDoc, suite: { id: 'demo', targetSkill: 'a' }, cases: [
      { id: 'one', prompt: 'go', checks, auditNotes },
      { id: 'two', prompt: 'go', checks: [{ id: 'a', kind: 'trigger-loaded', skill: 'a' }], auditNotes },
    ],
  });
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'), trials: 1,
    variants: [{ id: 'only-b', subject: { kind: 'skill-dirs', dirs: ['demo'] } },
      { id: 'both', subject: { kind: 'skill-dirs', dirs: ['a', 'demo'] } }],
  });
  const root = path.join(cwd, 'run');
  const grade = await runPlan(path.join(cwd, 'plan.json'), root, { noPricingFetch: true });
  expect.soft(grade.cases[0].auditNotes).toEqual(auditNotes);
  expect.soft(grade.summary.mixesMultipleVariants).toBe(true);
  expect.soft(grade.variants?.['only-b']).toMatchObject({
    plannedCount: 2, cases: [
      { passed: 1, targetSkillLoadRate: null, unloadedPassCount: null }, { persistentHighImpactFailure: false },
    ],
  });
  expect.soft(grade.variants?.both).toMatchObject({
    plannedCount: 2, medianToolCalls: 1, medianToolCallsDeltaPct: 0, medianDurationDeltaPct: expect.any(Number),
    cases: [
      { passed: 1, targetSkillLoadRate: 0, unloadedPassCount: 1, discrimination: 'ceiling_both_passed' },
      { discrimination: 'floor_both_failed', persistentHighImpactFailure: true, persistsInBaseline: true },
    ],
  });
  const text = terminalTable(grade);
  expect.soft(text).toMatch(/Cell\t请求模型[\s\S]+only-b__toy[\s\S]+both__toy[\s\S]+异常汇总/);
  expect.soft(text).toContain('highImpactRegression\tpersistentHighImpactFailure\tunloadedPassCount\tmedianDurationDeltaPct\tmedianToolCalls\tmedianToolCallsDeltaPct');
  expect.soft(text).toMatch(/both__toy\t—\tdemo::two.*基线同存.*\t1\t[+-]?[\d.]+%\t1\t0.0%/);
  expect.soft((await loadGrade(root, 'v1')).variants).toEqual(grade.variants);

  // Replay a pre-extension grade with deterministic timings, including a zero tool baseline.
  const file = 'grades/v1/grade.json';
  const old = JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
  delete old.variants;
  delete old.summary.mixesMultipleVariants;
  for (const row of old.trials) {
    const base = row.cellId === 'only-b__toy';
    row.meta.timing.durationMs = base ? 200 : 150;
    row.meta.toolCallCount = base ? (row.caseKey === 'demo::one' ? 0 : 4) : 3;
  }
  await write(root, file, old);
  const replay = await loadGrade(root, 'v1');
  expect.soft(replay.summary.mixesMultipleVariants).toBe(true);
  expect.soft(replay.variants?.both).toMatchObject({
    medianDurationDeltaPct: -25, medianToolCalls: 3, medianToolCallsDeltaPct: 50,
    cases: [
      { medianDurationDeltaPct: -25, medianToolCallsDeltaPct: null, unloadedPassCount: 1 },
      { medianToolCallsDeltaPct: -25, persistentHighImpactFailure: true },
    ],
  });
});

it('fills only absent load reasons across frozen projections without repricing or clearing numeric rows', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), 'demo');
  const cases = ['one', 'two'].map(id => ({
    id, prompt: 'go', auditNotes: { errorCost: 'low' }, checks: [{ id: 'load', kind: 'trigger-loaded', skill: 'demo' }],
  }));
  const subject = { kind: 'skill-dirs', dirs: ['demo'] };
  await write(cwd, 'external/s.json', { ...suiteDoc, suite: { id: 'demo', targetSkill: 'demo' }, cases });
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'), trials: 1,
    variants: [{ id: 'base', subject: { kind: 'none' } }, { id: 'with', subject }],
  });
  await runPlan(path.join(cwd, 'plan.json'), root, { noPricingFetch: true });
  const file = path.join(root, 'grades/v1/grade.json');
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  const projections = (grade: typeof saved) => [grade.summary, grade.cells.with__toy, grade.variants.with];
  for (const part of projections(saved)) {
    const [observed, gap] = part.cases.filter((c: { cellId: string }) => c.cellId === 'with__toy');
    expect(observed).toMatchObject({ targetSkillLoadRate: 1, unloadedPassCount: 0 });
    Object.assign(observed, { estimatedCostUsd: 12, usage: { subject: { inputTokens: 45 } }, extra: 'frozen' });
    Object.assign(gap, { targetSkillLoadRate: null, unloadedPassCount: null, skillLoadNullReason: undefined });
  }
  saved.trials.find((t: { cellId: string; caseKey: string }) =>
    t.cellId === 'with__toy' && t.caseKey === 'demo::two').meta.streamComplete = false;
  const old = JSON.stringify(saved);
  await fs.writeFile(file, old);
  const check = async (reason: string) => {
    const expected = JSON.parse(old);
    for (const part of projections(expected))
      part.cases.find((c: { cellId: string; caseKey: string }) =>
        c.cellId === 'with__toy' && c.caseKey === 'demo::two').skillLoadNullReason = reason;
    expect(await loadGrade(root, 'v1')).toEqual(expected);
    expect(await fs.readFile(file, 'utf8')).toBe(old);
  };
  await check('observability_gap');
  const refs = path.join(root, 'trials.json');
  await fs.rename(refs, refs + '.missing');
  await check('unknown');
  await fs.rename(refs + '.missing', refs);
  const snapshot = path.join(root, 'grades/v1/grade.snapshot.json');
  await fs.chmod(snapshot, 0o600);
  await fs.writeFile(snapshot, JSON.stringify({ override: true }));
  await check('unknown');
  await fs.rename(path.join(root, 'plan.snapshot.json'), path.join(cwd, 'missing-plan.json'));
  await check('unknown');
});

it('rebuilds old reports read-only from the exact grading suite and preserves frozen ledgers', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const one = { id: 'one', prompt: 'go', checks: [{ id: 'a', kind: 'trigger-loaded', skill: 'a' }] };
  const low = { errorCost: 'low' };
  const high = { errorCost: 'high', rationale: 'expected load', minimalCounterexample: 'no load' };
  const initial = await localRun(cwd, [{ ...one, auditNotes: low }]);
  expect(initial).not.toHaveProperty('variants');
  await write(cwd, 'new.json', { ...suiteDoc, cases: [{ ...one, auditNotes: high }] });
  const changed = await regrade(root, { suite: [path.join(cwd, 'new.json')], gradeId: 'changed' });
  for (const grade of [initial, changed]) {
    const file = 'grades/' + grade.gradeId + '/grade.json';
    const legacyUsage = { ...grade.summary.usage, subject: { inputTokens: 12 } };
    const old = JSON.stringify(grade, (key, value) => [
      'auditNotes', 'highImpactRegression', 'persistentHighImpactFailure', 'persistsInBaseline', 'highImpactFailureKind',
      'medianToolCalls', 'medianDurationDeltaPct', 'medianToolCallsDeltaPct', 'discrimination', 'targetSkillLoadRate',
      'unloadedPassCount',
    ].includes(key) ? undefined : key === 'estimatedCostUsd' ? 2.75 : key === 'usage' && value.subject ? legacyUsage : value);
    await fs.writeFile(path.join(root, file), old);
    const loaded = await loadGrade(root, grade.gradeId);
    expect.soft(loaded.cases[0].auditNotes).toEqual(grade === initial ? low : high);
    expect.soft(loaded.summary.cases[0]).toMatchObject({
      estimatedCostUsd: 2.75, highImpactRegression: grade !== initial, persistentHighImpactFailure: false,
      discrimination: 'no_baseline', medianToolCalls: 1, medianDurationDeltaPct: null, medianToolCallsDeltaPct: null,
    });
    expect.soft(loaded.cells.plain__toy.cases).toEqual(loaded.summary.cases);
    expect.soft(loaded.summary.estimatedCostUsd).toBe(2.75);
    expect.soft(loaded.summary.usage).toEqual(legacyUsage);
    expect.soft(loaded.cells.plain__toy.usage).toEqual(legacyUsage);
    expect.soft(loaded.summary.mixesMultipleVariants).not.toBe(true);
    expect.soft(loaded).not.toHaveProperty('variants');
    expect(await fs.readFile(path.join(root, file), 'utf8')).toBe(old);
  }
  await fs.rename(path.join(root, 'grades/changed/suites.snapshot.json'), path.join(cwd, 'moved.json'));
  expect((await loadGrade(root, 'changed')).cases[0].auditNotes).toBeUndefined();
});

it('keeps materialized skills for added-only regrade cases and tolerates null warnings or incomplete missing-refs archives', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), 'demo');
  const existing = { id: 'one', prompt: 'go', checks: [{ id: 'load', kind: 'trigger-loaded', skill: 'demo' }] };
  const added = { id: 'added', prompt: 'go', checks: [{ id: 'load', kind: 'trigger-loaded', skill: 'missing-skill' }] };
  await write(cwd, 'external/s.json', { ...suiteDoc, suite: { id: 'demo', targetSkill: 'demo' }, cases: [existing] });
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'), trials: 1,
    variants: [
      { id: 'base', subject: { kind: 'none' } },
      { id: 'with', subject: { kind: 'skill-dirs', dirs: ['demo'] } },
    ],
  });
  await runPlan(path.join(cwd, 'plan.json'), root, { noPricingFetch: true });

  // Regrading only a newly added unrun case must still consult trials.json materialized skills.
  await write(cwd, 'updated.json', {
    ...suiteDoc, suite: { id: 'demo', targetSkill: 'missing-skill' }, cases: [existing, added],
  });
  const addedOnly = await regrade(root, {
    suite: [path.join(cwd, 'updated.json')], caseKeys: ['demo::added'], gradeId: 'added-only',
  });
  expect(addedOnly.cells.with__toy.cases[0]).toMatchObject({
    caseKey: 'demo::added', targetSkillLoadRate: null, unloadedPassCount: null, skillLoadNullReason: 'not_applicable',
  });

  // Legacy archive with corrupted warnings: null + missing variants + missing skillLoadNullReason + missing trials.json.
  const file = path.join(root, 'grades/v1/grade.json');
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  saved.warnings = null;
  delete saved.variants;
  delete saved.summary.mixesMultipleVariants;
  saved.summary.cases.find((c: { cellId: string }) => c.cellId === 'base__toy').skillLoadNullReason = undefined;
  const withRow = saved.summary.cases.find((c: { cellId: string }) => c.cellId === 'with__toy');
  expect(withRow).toMatchObject({ targetSkillLoadRate: 1, unloadedPassCount: 0 });
  await fs.writeFile(file, JSON.stringify(saved));
  await fs.rename(path.join(root, 'trials.json'), path.join(root, 'trials.json.missing'));
  const loaded = await loadGrade(root, 'v1');
  expect(loaded.summary.cases.find((c: { cellId: string }) => c.cellId === 'with__toy')).toMatchObject({
    targetSkillLoadRate: 1, unloadedPassCount: 0,
  });
  expect(loaded.variants?.base?.cases[0]).toMatchObject({
    targetSkillLoadRate: null, unloadedPassCount: null, skillLoadNullReason: 'not_applicable',
  });
});
