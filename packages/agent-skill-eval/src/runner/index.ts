import path from 'node:path';
import { ensure, EvalError, publish, save, segment } from '../common.js';
import { getDriver, driverVersion, judgeCapabilities } from '../drivers/index.js';
import { regrade, assertIndependentJudges, type Grade, type GradeOptions } from '../grader/index.js';
import { materialize } from '../materialize/index.js';
import { preparePlan, type Plan, type PlanOptions } from '../plan/index.js';
import type { ResolvedCase, ResolvedSuite } from '../suite/index.js';
import { freezeCases } from './files.js';
import { checkIsolation, runTrial, type TrialRef } from './trial.js';
import { judgeAdmission } from '../grader/structured-session.js';
import type { EvalDryRunReportV1, EvalWarning, IsolationLevel } from '../types.js';

function targetSkills(plan: Plan, suites: ResolvedSuite[], selected: Set<ResolvedCase>, variants: Set<string>) {
  const skills = suites.flatMap((s) =>
    s.suite.targetSkill && s.cases.some((c) => selected.has(c)) ? [s.suite.targetSkill] : [],
  );
  for (const c of selected) {
    if (c.explicitSkill) skills.push(c.explicitSkill);
    for (const check of c.checks)
      if (check.kind === 'trigger-loaded') {
        if (check.skill) skills.push(check.skill);
        skills.push(...(check.expectedLoadedSkills ?? []));
      }
  }
  for (const { id, subject } of plan.variants) {
    if (!variants.has(id)) continue;
    if (subject.kind !== 'none' && subject.targetSkill) skills.push(subject.targetSkill);
    if (subject.kind === 'aw-plugins') skills.push(...(subject.ablateSkills ?? []));
    if (subject.kind === 'skill-dirs') skills.push(...subject.dirs.map((d) => path.basename(d)));
  }
  return skills;
}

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
    const isolation = await getDriver(target.agent.driver).inspectHostIsolation({
      env: process.env,
      targetSkills: targetSkills(plan, suites, selected, variants),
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

async function inspectSimulator(
  plan: Plan,
  suites: ResolvedSuite[],
  selected: Set<ResolvedCase>,
  strictCases: Set<ResolvedCase>,
  warnings: EvalWarning[],
): Promise<EvalDryRunReportV1['userSimulator']> {
  const simulated = [...selected].filter((c) => c.interaction?.mode === 'simulated-user');
  if (!simulated.length) return;
  const agent = plan.userSimulator;
  const scope = 'userSimulator';
  if (!agent) {
    warnings.push({
      scope, severity: 'blocking', code: 'missingUserSimulator',
      message: 'Specify --user-simulator or configure userSimulator in the plan.',
    });
    return { judgeSafety: 'missing', blocked: true };
  }
  const { judgeSafety, readonlyFsEnforced } = judgeCapabilities(agent.driver);
  if (agent.extraArgs !== undefined)
    warnings.push({
      scope, severity: 'blocking', code: 'invalidArguments',
      message: 'Remove extraArgs from the user simulator.',
    });
  if (judgeAdmission(judgeSafety, readonlyFsEnforced, false).blocked)
    warnings.push({
      scope, severity: 'blocking', code: 'simulatorSafetyInsufficient',
      message: 'Choose a user simulator with enforced safety, such as codex:MODEL.',
    });
  const variants = new Set(plan.cells.filter((cell) =>
    simulated.some((c) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
  ).map((cell) => cell.variant));
  const { level, conflictingSkills } = await getDriver(agent.driver).inspectHostIsolation({
    ...agent, env: process.env, targetSkills: targetSkills(plan, suites, new Set(simulated), variants),
  });
  if (level === 'host-shared') {
    const conflict = conflictingSkills.length > 0 || simulated.some((c) => strictCases.has(c));
    warnings.push({
      scope, severity: conflict ? 'blocking' : 'warn',
      code: conflict ? 'hostIsolationConflict' : 'hostSharedIsolation',
      message: 'User simulator shares host settings. Use independent authentication or isolate conflicting skills.',
    });
  }
  const blocked = warnings.some((w) => w.scope === scope && w.severity === 'blocking');
  return { agent, judgeSafety, isolation: level, blocked };
}

export type RunOptions = Omit<GradeOptions, 'suite' | 'concurrency'> & PlanOptions;

export async function prepareRun(file: string, options: RunOptions) {
  const { plan, suites, cases, warnings } = await preparePlan(file, {
    ...options, judgeOverride: options.judgeOverride ?? options.judge,
  });
  if (options.gradeId) segment(options.gradeId);
  if (options.strictIsolation) for (const target of plan.targets) target.isolation = 'strict';
  const cells = plan.cells.filter((cell) =>
    cases.some((c) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
  );
  const { targets, strictCases } = await inspectTargets(plan, suites, cases, cells);
  const selected = new Set(
    cases.filter((c) =>
      cells.some((cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
    ),
  );
  const userSimulator = await inspectSimulator(plan, suites, selected, strictCases, warnings);
  return { plan, suites, cases, cells, targets, strictCases, selected, warnings, userSimulator };
}

export async function runPlan(file: string, out: string, options: RunOptions = {}): Promise<Grade> {
  const root = path.resolve(out);
  const { plan, suites, cases, cells, targets, strictCases, selected, warnings } = await prepareRun(file, options);
  ensure(cells.length, 'empty matrix');
  const blocker = warnings.find((w) => w.scope === 'userSimulator' && w.severity === 'blocking');
  if (blocker) throw new EvalError(blocker.code, blocker.message, blocker.code === 'missingUserSimulator' ? 2 : 1);
  const jobs: TrialRef[] = [];
  const inspected = new Map<string, { level: IsolationLevel; version: string | null }>();
  for (const target of targets) {
    const { level, strictRequested, conflictingSkills } = target.isolation;
    checkIsolation(level, strictRequested, conflictingSkills);
  }
  for (const c of strictCases) await assertIndependentJudges(c, plan, plan.grader?.judgeOverride);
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
    // Keep host instructions and policy only in the template.
    await save(path.join(stage, 'trials.json'), jobs.map(({ subject: { instructions, codexRules, ...subject }, ...ref }) =>
      ({ ...ref, subject })));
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
        plan.userSimulator,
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
