import path from 'node:path';
import { ensure, publish, save, segment } from '../common.js';
import { getDriver } from '../drivers/index.js';
import { regrade, type Grade, type GradeOptions } from '../grader/index.js';
import { materialize } from '../materialize/index.js';
import { loadPlan, selectedCases } from '../plan/index.js';
import { loadSuites } from '../suite/index.js';
import { freezeCases } from './files.js';
import { sandbox } from './environment.js';
import { checkIsolation, runTrial, type TrialRef } from './trial.js';
import type { IsolationLevel } from '../types.js';

export async function runPlan(
  file: string,
  out: string,
  options: Omit<GradeOptions, 'suite'> & { strictIsolation?: boolean } = {},
): Promise<Grade> {
  const root = path.resolve(out);
  const plan = await loadPlan(file);
  if (options.gradeId) segment(options.gradeId);
  const suites = await loadSuites(plan.suite, plan.timeoutMs);
  const cases = selectedCases(suites, plan.filter);
  const cells = plan.cells.filter((cell) =>
    cases.some((c) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
  );
  ensure(cells.length, 'empty matrix');
  const selected = new Set(
    cases.filter((c) =>
      cells.some((cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
    ),
  );
  const jobs: TrialRef[] = [];
  const inspected = new Map<string, { level: IsolationLevel; version: string | null }>();
  for (const target of plan.targets) {
    if (!cells.some((cell) => cell.target === target.id)) continue;
    if (options.strictIsolation) target.isolation = 'strict';
    const driver = getDriver(target.agent.driver);
    const skills = suites.flatMap((s) => (s.suite.targetSkill ? [s.suite.targetSkill] : []));
    for (const c of cases)
      for (const check of c.checks)
        if (check.kind === 'trigger-loaded') {
          if (check.skill) skills.push(check.skill);
          skills.push(...(check.expectedLoadedSkills ?? []));
        }
    for (const { id, subject } of plan.variants) {
      if (!cells.some((cell) => cell.variant === id && cell.target === target.id)) continue;
      if (subject.kind !== 'none' && subject.targetSkill) skills.push(subject.targetSkill);
      if (subject.kind === 'aw-plugins') skills.push(...(subject.ablateSkills ?? []));
      if (subject.kind === 'skill-dirs') skills.push(...subject.dirs.map((d) => path.basename(d)));
    }
    const isolation = await driver.inspectHostIsolation({
      env: process.env,
      targetSkills: skills,
      acpPreset: target.agent.acpPreset,
    });
    checkIsolation(isolation.level, target.isolation === 'strict', isolation.conflictingSkills);
    const temp = await sandbox(root);
    try {
      const info = target.agent.acpCommand
        ? null
        : await driver.inspect({ cwd: temp.cwd, env: temp.env, acpPreset: target.agent.acpPreset });
      inspected.set(target.id, { level: isolation.level, version: info?.version ?? null });
    } finally {
      await temp.dispose();
    }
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
  return regrade(root, { ...options, gradeId: options.gradeId ?? 'v1' });
}
