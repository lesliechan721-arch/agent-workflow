import path from 'node:path';
import { ensure, EvalError, publish, save, segment } from '../common.js';
import { authIsolation } from '../drivers/auth.js';
import { getDriver, driverVersion } from '../drivers/index.js';
import { regrade, selectJudge, type Grade, type GradeOptions } from '../grader/index.js';
import { materialize } from '../materialize/index.js';
import { loadPlan, selectedCases, type Plan, type PlanOptions } from '../plan/index.js';
import { loadSuites, type ResolvedCase, type ResolvedSuite } from '../suite/index.js';
import { freezeCases } from './files.js';
import { checkIsolation, runTrial, type TrialRef } from './trial.js';
import type { IsolationLevel, JudgeRubricCheck } from '../types.js';

async function inspectTargets(
  plan: Plan,
  suites: ResolvedSuite[],
  cases: ResolvedCase[],
  cells: Plan['cells'],
) {
  const targets = [];
  const strictCases = new Set<ResolvedCase>();
  for (const target of plan.targets) {
    const variants = new Set(cells.filter((cell) => cell.target === target.id).map((cell) => cell.variant));
    if (!variants.size) continue;
    const selected = new Set(
      cases.filter((c) => !c.applicableVariants || c.applicableVariants.some((v) => variants.has(v))),
    );
    const skills = suites.flatMap((s) =>
      s.suite.targetSkill && s.cases.some((c) => selected.has(c)) ? [s.suite.targetSkill] : [],
    );
    for (const c of selected)
      for (const check of c.checks)
        if (check.kind === 'trigger-loaded') {
          if (check.skill) skills.push(check.skill);
          skills.push(...(check.expectedLoadedSkills ?? []));
        }
    for (const { id, subject } of plan.variants) {
      if (!variants.has(id)) continue;
      if (subject.kind !== 'none' && subject.targetSkill) skills.push(subject.targetSkill);
      if (subject.kind === 'aw-plugins') skills.push(...(subject.ablateSkills ?? []));
      if (subject.kind === 'skill-dirs') skills.push(...subject.dirs.map((d) => path.basename(d)));
    }
    const isolation = await getDriver(target.agent.driver).inspectHostIsolation({
      env: process.env,
      targetSkills: skills,
      ...target.agent,
    });
    const strictRequested = target.isolation === 'strict';
    if (strictRequested) for (const c of selected) strictCases.add(c);
    const blocked =
      isolation.level === 'host-shared' && (strictRequested || isolation.conflictingSkills.length > 0);
    const { level, detectedUserSkills, conflictingSkills } = isolation;
    targets.push({
      id: target.id,
      agent: target.agent,
      materializationPlatform: target.materializationPlatform,
      isolation: { level, detectedUserSkills, conflictingSkills, strictRequested, blocked },
    });
  }
  return { targets, strictCases };
}

export type RunOptions = Omit<GradeOptions, 'suite'> & PlanOptions & { strictIsolation?: boolean };

export async function prepareRun(file: string, options: RunOptions) {
  const plan = await loadPlan(file, { ...options, judgeOverride: options.judgeOverride ?? options.judge });
  if (options.gradeId) segment(options.gradeId);
  if (options.strictIsolation) for (const target of plan.targets) target.isolation = 'strict';
  const suites = await loadSuites(plan.suite, plan.timeoutMs);
  const cases = selectedCases(suites, plan.filter);
  const cells = plan.cells.filter((cell) =>
    cases.some((c) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
  );
  const { targets, strictCases } = await inspectTargets(plan, suites, cases, cells);
  const blockedJudges = new Set<JudgeRubricCheck>();
  for (const c of strictCases) {
    for (const check of c.checks) {
      if (check.kind !== 'judge-rubric') continue;
      const { agent } = selectJudge(check, plan, plan.grader?.judgeOverride);
      if (!agent) continue;
      const isolation = await authIsolation(agent.driver, process.env, agent);
      if (isolation.level === 'host-shared') blockedJudges.add(check);
    }
  }
  return { plan, suites, cases, cells, targets, blockedJudges };
}

export async function runPlan(file: string, out: string, options: RunOptions = {}): Promise<Grade> {
  const root = path.resolve(out);
  const { plan, suites, cases, cells, targets, blockedJudges } = await prepareRun(file, options);
  ensure(cells.length, 'empty matrix');
  const selected = new Set(
    cases.filter((c) =>
      cells.some((cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
    ),
  );
  const jobs: TrialRef[] = [];
  const inspected = new Map<string, { level: IsolationLevel; version: string | null }>();
  for (const target of targets) {
    const { level, strictRequested, conflictingSkills } = target.isolation;
    checkIsolation(level, strictRequested, conflictingSkills);
  }
  if (blockedJudges.size)
    throw new EvalError(
      'hostIsolationConflict',
      'Strict isolation requires a judge with independent authentication.',
    );
  for (const target of targets) {
    const version = await driverVersion(target.agent, root, process.env);
    inspected.set(target.id, { level: target.isolation.level, version });
  }
  await publish(root, async (stage) => {
    const subjects = await materialize(stage, root, { ...plan, cells }, options.signal);
    for (const cell of cells) {
      const target = plan.targets.find((t) => t.id === cell.target)!;
      if (inspected.get(target.id)?.level !== 'host-shared') continue;
      const names = subjects.get(cell.id)!.skills.map((name) => path.basename(name));
      const actual = await getDriver(target.agent.driver).inspectHostIsolation({
        env: process.env,
        targetSkills: names,
        ...target.agent,
      });
      checkIsolation(actual.level, target.isolation === 'strict', actual.conflictingSkills);
    }
    await freezeCases(stage, plan.suite, suites, selected, options.signal);
    await save(path.join(stage, 'plan.snapshot.json'), plan);
    await save(path.join(stage, 'suites.snapshot.json'), suites);
    for (const c of cases)
      for (const cell of cells) {
        if (c.applicableVariants && !c.applicableVariants.includes(cell.variant)) continue;
        for (let attempt = 1; attempt <= plan.trials; attempt++)
          jobs.push({
            caseKey: c.caseKey,
            cellId: cell.id,
            attempt,
            trialPath: ['trials', c.caseDir, cell.id, 'attempt-' + attempt].join('/'),
            subject: subjects.get(cell.id)!,
          });
      }
    await save(path.join(stage, 'trials.json'), jobs);
  });
  let next = 0;
  async function worker() {
    while (next < jobs.length && !options.signal?.aborted) {
      const job = jobs[next++];
      const cell = plan.cells.find((c) => c.id === job.cellId)!;
      const target = plan.targets.find((t) => t.id === cell.target)!;
      const { level, version } = inspected.get(target.id)!;
      await runTrial(
        root,
        cases.find((c) => c.caseKey === job.caseKey)!,
        job,
        target,
        level,
        version,
        options.signal,
      );
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(plan.concurrency!, jobs.length) }, worker),
  );
  for (const r of results) if (r.status === 'rejected') throw r.reason;
  options.signal?.throwIfAborted();
  return regrade(root, { ...options, judge: plan.grader?.judgeOverride, gradeId: options.gradeId ?? 'v1' });
}
