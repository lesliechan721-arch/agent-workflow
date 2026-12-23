import path from 'node:path';
import fs from 'node:fs/promises';
import { digest, ensure, EvalError, json, noLinks, publish, safePath, save, segment } from '../common.js';
import { selectedCases, type Plan } from '../plan/index.js';
import { authIsolation } from '../drivers/auth.js';
import { integer, resolveAcpPreset } from '../validate.js';
import type { EvalAgentRef, EvalJudgeIdentity, EvalJudgingOptions, JudgeRubricCheck } from '../types.js';
import { loadSuites, type ResolvedCase, type ResolvedSuite } from '../suite/index.js';
import type { TrialRef } from '../runner/trial.js';
import { freezeExpected, restore, type Change } from '../runner/files.js';
import { sandbox, environmentRedactor } from '../runner/environment.js';
import { checkResult, commandCheck, eventCheck, fileCheck, gitStateCheck } from './mechanical.js';
import { judgeJobs } from './workers.js';
import { judge } from './judge.js';
import {
  trialStatus,
  type CheckResult,
  type Event,
  type GradedTrial,
  type Outcome,
  type TrialMeta,
} from './results.js';
import { summarize, type Summary } from '../metrics/index.js';

export interface GradeOptions extends EvalJudgingOptions {
  suite?: string[];
  gradeId?: string;
}
interface ResolvedJudge {
  readonly source: 'cli' | 'check' | 'plan' | 'config';
  readonly agent: EvalJudgeIdentity;
}

export interface Grade {
  judgeOverride?: EvalJudgeIdentity;
  resolvedJudges: readonly ResolvedJudge[];
  gradeId: string;
  createdAt: string;
  summary: Summary;
  cells: Record<string, Summary>;
  trials: GradedTrial[];
  cases: { caseKey: string; title: string; prompt: string; split?: string; tags?: string[] }[];
}

export function selectJudge(check: JudgeRubricCheck, plan: Plan, override?: EvalAgentRef) {
  if (override) return { source: 'cli', agent: override } as const;
  if (check.judge) return { source: 'check', agent: check.judge } as const;
  if (plan.grader?.defaultJudge)
    return { source: plan.grader.defaultJudgeSource ?? 'plan', agent: plan.grader.defaultJudge } as const;
  return { source: 'missing', agent: undefined } as const;
}

export function strictJudging(plan: Plan, cells: Plan['cells'], options: GradeOptions): boolean {
  return (
    !!options.strictIsolation ||
    cells.some((cell) => plan.targets.some((t) => t.id === cell.target && t.isolation === 'strict'))
  );
}

export async function sharedJudge(agent: EvalAgentRef): Promise<boolean> {
  return (await authIsolation(agent.driver, process.env, agent)).level === 'host-shared';
}

export async function assertIndependentJudges(c: ResolvedCase, plan: Plan, override?: EvalAgentRef) {
  for (const check of c.checks) {
    if (check.kind !== 'judge-rubric') continue;
    const { agent } = selectJudge(check, plan, override);
    if (agent && (await sharedJudge(agent)))
      throw new EvalError(
        'hostIsolationConflict',
        'Strict isolation requires a judge with independent authentication.',
      );
  }
}

export function judgeIdentity(agent: EvalAgentRef, redact: (text: string) => string): EvalJudgeIdentity {
  return {
    driver: agent.driver,
    ...(agent.driver === 'acp' ? { acpPreset: resolveAcpPreset(agent) } : {}),
    ...(agent.model ? { model: redact(agent.model) } : {}),
    ...(agent.effort ? { effort: redact(agent.effort) } : {}),
    ...(agent.acpCommand?.length ? { customCommand: true } : {}),
  };
}

export async function readTrialMeta(root: string, c: ResolvedCase, ref: TrialRef) {
  const { caseKey, cellId, attempt, trialPath } = ref;
  const trial = await safePath(root, trialPath);
  const meta = await json<TrialMeta>(await safePath(trial, 'trial-meta.json'));
  ensure(
    meta.caseKey === caseKey &&
      meta.cellId === cellId &&
      meta.attempt === attempt &&
      meta.caseExecutionDigest === c.caseExecutionDigest &&
      meta.subjectMaterializationDigest === ref.subject.materializationDigest,
    'trial identity',
  );
  return { trial, meta };
}

async function gradeTrial(
  root: string,
  expected: string,
  c: ResolvedCase,
  ref: TrialRef,
  plan: Plan,
  opts: GradeOptions,
  resolveJudge: (check: JudgeRubricCheck) => { agent?: EvalAgentRef; identity?: EvalJudgeIdentity },
): Promise<GradedTrial> {
  const { caseKey, cellId, attempt, trialPath } = ref;
  const { trial, meta } = await readTrialMeta(root, c, ref);
  const checks: CheckResult[] = [];
  const base = { caseKey, cellId, attempt, trialPath, meta, checks, gradingDigest: c.gradingDigest };
  if (meta.status !== 'completed')
    return { ...base, status: 'error', code: meta.diagnostics[0] ?? 'executionFailed' };
  if (strictJudging(plan, plan.cells.filter((cell) => cell.id === cellId), opts))
    await assertIndependentJudges(c, plan, opts.judge);
  const live = await json<CheckResult[]>(await safePath(trial, 'live-checks.json'));
  const events: Event[] = (await fs.readFile(await safePath(trial, 'trajectory.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const box = await sandbox(root);
  try {
    const gitState = c.checks.some(x => x.kind === 'git-state')
      ? await json(await safePath(trial, 'git-state.json')).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
          return undefined;
        })
      : undefined;
    // Pure Git and diff checks can be regraded without a Git executable or replaying any commits.
    const needsWorkspace = !c.workspace?.git || c.checks.some(x => x.kind === 'file-exact' ||
      x.kind === 'file-match' || x.kind === 'json-assert' || x.kind === 'judge-rubric');
    const changes = needsWorkspace ? await restore(root, trial, box, c, ref.subject)
      : await json<Change[]>(await safePath(trial, 'workspace-diff.json'));
    for (const x of c.checks) {
      opts.signal?.throwIfAborted();
      if (x.kind === 'judge-rubric') continue;
      let result: Outcome;
      try {
        if (x.kind === 'git-state') result = gitStateCheck(x, gitState);
        else if (x.kind === 'command') {
          if (x.runOnFrozenSnapshot) {
            const replay = await sandbox(root);
            try {
              await restore(root, trial, replay, c, ref.subject);
              result = await commandCheck(
                x,
                { cwd: replay.cwd, env: replay.env, signal: opts.signal },
                c.timeoutMs,
              );
            } finally {
              await replay.dispose();
            }
          } else {
            result = live.find((item) => item.id === x.id && item.checkDigest === digest(x)) ?? {
              status: 'unscored',
              code: 'liveCheckModifiedCannotReplay',
            };
          }
        } else if (x.kind === 'trigger-loaded' || x.kind === 'tool-trace')
          result = eventCheck(x, events, meta);
        else result = await fileCheck(x, box.cwd, path.join(expected, 'expected-files', c.caseDir), changes);
      } catch {
        result = { status: 'error', code: 'mechanicalCheckFailed' };
      }
      checks.push(checkResult(x, result));
    }
    const skip =
      c.gradingPolicy?.shortCircuitOnRequiredMechanicalFailure !== false &&
      checks.some((x) => x.required && x.status === 'fail');
    for (const x of c.checks)
      if (x.kind === 'judge-rubric') {
        opts.signal?.throwIfAborted();
        if (skip) {
          checks.push(checkResult(x, { status: 'skipped-short-circuit' }));
          continue;
        }
        const { agent, identity } = resolveJudge(x);
        const outcome = await judge(x, agent, {
          root,
          trial,
          work: box.cwd,
          checks,
          events,
          timeoutMs: c.timeoutMs,
          signal: opts.signal,
          allow: opts.allowUnrestrictedJudge ?? plan.grader?.allowUnrestrictedJudge,
        });
        checks.push({ ...checkResult(x, outcome), ...(identity ? { resolvedJudge: identity } : {}) });
      }
    return { ...base, status: trialStatus(checks) };
  } finally {
    await box.dispose();
  }
}

export async function alignRegrade(runDir: string, opts: GradeOptions) {
  const root = path.resolve(runDir);
  await noLinks(root);
  const gradeId = segment(opts.gradeId ?? 'grade-' + Date.now());
  const plan = await json<Plan>(await safePath(root, 'plan.snapshot.json'));
  if (opts.concurrency !== undefined) integer()(opts.concurrency);
  const original = await json<ResolvedSuite[]>(await safePath(root, 'suites.snapshot.json'));
  const index = await json<TrialRef[]>(await safePath(root, 'trials.json'));
  for (const ref of index) {
    segment(ref.cellId);
    ensure(Number.isSafeInteger(ref.attempt) && ref.attempt > 0, 'trial attempt');
  }
  const suites = opts.suite ? await loadSuites(opts.suite, plan.timeoutMs) : original;
  const old = new Map(selectedCases(original, plan.filter).map((c) => [c.caseKey, c] as const));
  const cases = selectedCases(suites, plan.filter);
  const modified = new Set(
    cases
      .filter((c) => old.has(c.caseKey) && old.get(c.caseKey)!.caseExecutionDigest !== c.caseExecutionDigest)
      .map((c) => c.caseKey),
  );
  const aligned = cases.map((c) => {
    const applicable = plan.cells.filter(
      (cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant),
    );
    const refs = index.filter(
      (ref) => ref.caseKey === c.caseKey && applicable.some((cell) => cell.id === ref.cellId),
    );
    const missing = !old.has(c.caseKey) && !refs.length;
    return { c, applicable, refs, missing };
  });
  return { root, gradeId, plan, suites, cases, modified, aligned };
}

export async function regrade(runDir: string, opts: GradeOptions = {}): Promise<Grade> {
  const { root, gradeId, plan, suites, cases, modified, aligned } = await alignRegrade(runDir, opts);
  const concurrency = opts.concurrency ?? plan.concurrency ?? 1;
  integer()(concurrency);
  if (modified.size && !opts.allowPartial)
    throw new EvalError('caseExecutionModified', [...modified].join(', '));
  const jobs = aligned.flatMap<{ c: ResolvedCase; cellId: string; ref?: TrialRef }>(({ c, refs, applicable, missing }) =>
    missing
      ? applicable.map(cell => ({ c, cellId: cell.id }))
      : refs.map(ref => ({ c, cellId: ref.cellId, ref })));
  const rows = new Array<GradedTrial>(jobs.length);
  const runnable: { index: number; c: ResolvedCase; ref: TrialRef; judges: ResolvedJudge[] }[] = [];
  for (const [index, { c, cellId, ref }] of jobs.entries()) {
    if (ref && !modified.has(c.caseKey)) {
      runnable.push({ index, c, ref, judges: [] });
    } else {
      rows[index] = {
        caseKey: c.caseKey, cellId, attempt: ref?.attempt ?? null,
        ...(ref && { trialPath: ref.trialPath }),
        gradingDigest: c.gradingDigest, status: 'unscored',
        code: ref ? 'caseExecutionModified' : 'missingFrozenTrial', checks: [],
      };
    }
  }
  const redact = environmentRedactor();
  let grade: Grade;
  await publish(path.join(root, 'grades', gradeId), async (stage) => {
    if (opts.suite) {
      await save(path.join(stage, 'suites.snapshot.json'), suites);
      for (const [i, s] of suites.entries())
        for (const c of s.cases) await freezeExpected(stage, path.dirname(opts.suite[i]), c);
    }
    await judgeJobs(runnable, concurrency, opts.signal, async (job, signal) => {
      rows[job.index] = await gradeTrial(root, opts.suite ? stage : root, job.c, job.ref, plan, { ...opts, signal }, check => {
        const { source, agent } = selectJudge(check, plan, opts.judge);
        if (!agent) return {};
        const identity = judgeIdentity(agent, redact);
        job.judges.push({ source, agent: identity });
        return { agent, identity };
      });
    });
    const judges = new Map<string, ResolvedJudge>();
    for (const job of runnable)
      for (const resolved of job.judges) judges.set(JSON.stringify(resolved), resolved);
    const identities = {
      ...(opts.judge ? { judgeOverride: judgeIdentity(opts.judge, redact) } : {}),
      resolvedJudges: [...judges.values()],
    };
    grade = {
      gradeId,
      ...identities,
      createdAt: new Date().toISOString(),
      summary: summarize(rows, plan.trials),
      cells: Object.fromEntries(
        plan.cells.map((cell) => [
          cell.id,
          summarize(
            rows.filter((r) => r.cellId === cell.id),
            plan.trials,
          ),
        ]),
      ),
      trials: rows,
      cases: cases
        .filter((c) => rows.some((r) => r.caseKey === c.caseKey))
        .map((c) => ({
          caseKey: c.caseKey,
          title: c.title ?? c.id,
          prompt: c.prompt,
          split: c.split,
          tags: c.tags,
        })),
    };
    await save(path.join(stage, 'summary.json'), { gradeId, ...identities, ...grade.summary, cells: grade.cells });
    await save(path.join(stage, 'grade.json'), grade);
  }, opts.signal);
  return grade!;
}
