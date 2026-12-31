import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { allocateDefaultRunDir, markCache, outputLocation, pluginRoots } from './cache-paths.js';
import { getDriverCapabilities } from '../drivers/capabilities.js';
import { usageBatch } from '../metrics/usage-cache.js';
import { needsPricingFetch, syncPricingCache } from '../pricing/index.js';
import { errorCategory, optionalJson, trackProgress } from './progress.js';
import { matching, verifySnapshot } from './resume.js';
import {
  argumentPath, createOrdinaryTempDir, ensure, EvalError, isPathInside, processCleanupError, publish,
  safePath, save, segment, walk, withCleanup,
} from '../common.js';
import { getDriver, driverVersion, judgeCapabilities } from '../drivers/index.js';
import { sessionEndpoint } from '../drivers/auth.js';
import { alignRegrade, judgeBindings, readRegradeTrial, sameExecution, regrade, assertIndependentJudges, type Grade, type GradeOptions } from '../grader/index.js';
import { materialize, type Subject } from '../materialize/index.js';
import { preparePlan, type Plan, type PlanInput, type PlanOptions } from '../plan/index.js';
import { isCompact, type ResolvedCase, type ResolvedSuite } from '../suite/index.js';
import { environmentRedactor } from './environment.js';
import { freezeCases } from './files.js';
import { checkIsolation, runTrial, type TrialRef } from './trial.js';
import { judgeAdmission } from '../grader/structured-session.js';
import type { ConfigRoleOrigin, EvalDryRunReportV1, EvalWarning, SubjectVariantSpec } from '../types.js';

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
  const strictCases = new Map<ResolvedCase, string[]>();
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
    if (strictRequested) for (const c of selected) strictCases.set(c, [...(strictCases.get(c) ?? []), target.id]);
    const blocked =
      isolation.level === 'host-shared' && (strictRequested || isolation.conflictingSkills.length > 0);
    const { level, detectedUserSkills, conflictingSkills } = isolation;
    targets.push({
      id: target.id,
      agent: target.agent,
      ...await sessionEndpoint(target.agent),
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
  strictCases: ReadonlyMap<ResolvedCase, string[]>,
  warnings: EvalWarning[],
  configOrigin: ConfigRoleOrigin,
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
    return { configOrigin, judgeSafety: 'missing', blocked: true };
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
  return { configOrigin, agent, judgeSafety, isolation: level, blocked };
}

export type RunOptions = Omit<GradeOptions, 'suite' | 'concurrency' | 'caseKeys'> & PlanOptions & { noPricingFetch?: boolean; pricingSource?: string; onOutputDir?: (dir: string) => void };

export async function prepareRun(file: PlanInput, options: RunOptions) {
  const { plan, suites, cases, warnings, targetOrigins, targetJudgeOrigins, defaultJudgeOrigin, simulatorOrigin } = await preparePlan(file, {
    ...options, judgeOverride: options.judgeOverride ?? options.judge,
  });
  if (options.gradeId) segment(options.gradeId);
  if (options.strictIsolation) for (const target of plan.targets) target.isolation = 'strict';
  const cells = plan.cells.filter((cell) =>
    cases.some((c) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
  );
  const inspected = await inspectTargets(plan, suites, cases, cells);
  const { strictCases } = inspected;
  const targets = inspected.targets.map(target => ({ ...target, configOrigin: targetOrigins.get(target.id)! }));
  const selected = new Set(
    cases.filter((c) =>
      cells.some((cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant)),
    ),
  );
  const userSimulator = await inspectSimulator(plan, suites, selected, strictCases, warnings, simulatorOrigin);
  const compactions: NonNullable<EvalDryRunReportV1['capabilityChecks']>[number][] = [];
  for (const { caseKey, interaction, applicableVariants } of selected) {
    if (interaction?.mode !== 'scripted' || !interaction.replies.some(isCompact)) continue;
    for (const cell of cells) {
      if (applicableVariants && !applicableVariants.includes(cell.variant)) continue;
      const agent = plan.targets.find(t => t.id === cell.target)!.agent;
      const supported = getDriverCapabilities(agent).explicitCompaction === 'native';
      compactions.push({ cellId: cell.id, caseKey, kind: 'compaction', applicability: 'verified-applicable', supported });
      if (!supported) warnings.push({
        scope: 'target', ref: cell.id + '/' + caseKey, code: 'compactionUnsupported', severity: 'blocking',
        message: 'Use a driver supporting explicit compaction or remove the compact step.',
      });
    }
  }
  return { compactions, defaultJudgeOrigin, targetJudgeOrigins, plan, suites, cases, cells, targets, strictCases, selected, warnings, userSimulator };
}

type Prepared = Awaited<ReturnType<typeof prepareRun>>;

async function fingerprint(file: string, work: Prepared, options: RunOptions) {
  const { targets, plan, selected, userSimulator } = work;
  return {
    planFile: path.resolve(file), gradeId: options.gradeId ?? 'v1',
    targets: targets.map(({ id, isolation, effectiveEndpoint, endpointDigest }) =>
      ({ id, isolation: isolation.level, effectiveEndpoint, endpointDigest })),
    judges: await judgeBindings(selected, plan, plan.grader?.judgeOverride),
    simulator: userSimulator?.agent && { isolation: userSimulator.isolation, ...await sessionEndpoint(userSimulator.agent) },
    allowPartial: !!options.allowPartial, strictIsolation: !!options.strictIsolation,
    allowUnrestrictedJudge: !!(options.allowUnrestrictedJudge ?? plan.grader?.allowUnrestrictedJudge),
  };
}

export async function prepareTrials(file: string, root: string, work: Prepared, options: RunOptions, cached = false) {
  const { plan, suites, cases, cells, targets, selected } = work;
  const jobs: TrialRef[] = [];
  let injections!: Awaited<ReturnType<typeof checkInjections>>;
  const config = await fingerprint(file, work, options);
  if (options.resume) {
    await verifySnapshot(root, 'plan.snapshot.json', plan);
    await verifySnapshot(root, 'suites.snapshot.json', suites);
    await verifySnapshot(root, 'run.fingerprint.json', config);
  }
  async function stageTrials(stage: string) {
    const subjects = await materialize(stage, root, { ...plan, cells }, options.signal);
    injections = await checkInjections(work, { subjects, stage });
    for (const cell of cells) {
      const target = plan.targets.find((t) => t.id === cell.target)!;
      if (targets.find(t => t.id === target.id)?.isolation.level !== 'host-shared') continue;
      const names = subjects.get(cell.id)!.skills.map((name) => path.basename(name));
      const actual = await getDriver(target.agent.driver).inspectHostIsolation({
        env: process.env,
        targetSkills: names,
        ...target.agent,
      });
      checkIsolation(actual.level, target.isolation === 'strict', actual.conflictingSkills);
    }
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
    const refs = jobs.map(({ subject: { instructions, codexRules, ...subject }, ...ref }) => ({ ...ref, subject }));
    if (options.resume) return verifySnapshot(root, 'trials.json', refs);
    await freezeCases(stage, plan.suite, suites, selected, options.signal);
    await save(path.join(stage, 'plan.snapshot.json'), plan);
    await save(path.join(stage, 'suites.snapshot.json'), suites);
    await save(path.join(stage, 'run.fingerprint.json'), config);
    await save(path.join(stage, 'trials.json'), refs);
    if (cached) await markCache(stage, 'run');
  }
  try {
    if (options.resume) {
      const temp = await createOrdinaryTempDir(await fs.realpath(os.tmpdir()), 'eval-resume-');
      await withCleanup(() => fs.rm(temp, { recursive: true, force: true }), () => stageTrials(temp));
    } else await publish(root, stageTrials, options.signal);
  } catch (error) {
    const cleanup = processCleanupError(error);
    if (cleanup) throw new EvalError('processCleanupUnconfirmed', environmentRedactor()(cleanup.message));
    throw error;
  }
  return { jobs, ...injections };
}

const trialFiles = ['live-checks.json', 'trajectory.jsonl', 'final-output.md', 'workspace-diff.json', 'workspace-diff.patch'];

async function trialDirectory(root: string, name: string) {
  const dir = await safePath(root, name);
  matching(isPathInside(path.join(root, 'trials'), dir, { allowEqual: false }));
  const stat = await fs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  matching(stat.isDirectory());
  return dir;
}

export async function remainingTrials(
  root: string, work: Prepared, options: RunOptions, jobs: TrialRef[], dry: boolean,
) {
  const { plan, cases } = work;
  const gradeId = options.gradeId ?? 'v1';
  const gradeOptions: GradeOptions = {
    ...options, caseKeys: undefined, judge: plan.grader?.judgeOverride, gradeId,
    resume: options.resume && await optionalJson(root, 'grades/' + gradeId + '/grade.snapshot.json') ? gradeId : undefined,
  };
  const grade = gradeOptions.resume ? await alignRegrade(root, gradeOptions) : undefined;
  const scored = new Map(grade ? [...grade.saved.values()].map(row => [row.trialPath, row.meta]) : []);
  const redact = environmentRedactor();
  const ungraded = new Map<ResolvedCase, Map<string, number>>();
  const pending: { job: TrialRef; c: ResolvedCase; retry: boolean }[] = [];
  for (const job of jobs) {
    const c = cases.find(c => c.caseKey === job.caseKey)!;
    const trial = options.resume ? await trialDirectory(root, job.trialPath) : undefined;
    const backup = { ...job, trialPath: job.trialPath + '.previous' };
    const existing = trial ?? (options.resume ? await trialDirectory(root, backup.trialPath) : undefined);
    if (!existing) {
      pending.push({ job, c, retry: false });
      continue;
    }
    const frozen = await readRegradeTrial(root, c, trial ? job : backup);
    if (!trial) matching(!frozen || frozen.meta.status === 'error');
    if (frozen) {
      const { meta } = frozen;
      const cell = work.cells.find(cell => cell.id === job.cellId)!;
      const { agent, effectiveEndpoint } = work.targets.find(t => t.id === cell.target)!;
      matching((meta.status === 'completed' || meta.status === 'error') &&
        meta.driverId === agent.driver && meta.requestedModel === (agent.model ? redact(agent.model) : null) &&
        (meta.requestedEffort ?? null) === (agent.effort ?? null) && meta.endpointChannel === effectiveEndpoint.channel);
      for (const file of trialFiles)
        matching((await fs.lstat(await safePath(existing, file)).catch(() => undefined))?.isFile());
      if (meta.status === 'completed' && !sameExecution(scored.get(job.trialPath), meta)) {
        const byCell = ungraded.get(c) ?? new Map<string, number>();
        byCell.set(job.cellId, (byCell.get(job.cellId) ?? 0) + 1);
        ungraded.set(c, byCell);
      }
    }
    const retry = !frozen || (frozen.meta.status === 'error' && options.retryErrors);
    if (retry) {
      if (trial) matching(!await trialDirectory(root, backup.trialPath));
      // Only a runner-owned tree may be removed after publishing its replacement.
      await walk(existing, async (name, directory) => {
        if (name.startsWith('artifacts/')) return;
        matching(directory ? name === 'artifacts' :
          trialFiles.includes(name) || name === 'git-state.json' || name === 'trial-meta.json');
      });
    }
    // Recover a swap interrupted between moving the old directory and installing its replacement.
    if (!trial && !dry) await fs.rename(existing, await safePath(root, job.trialPath));
    if (retry) pending.push({ job, c, retry: true });
  }
  return { pending, gradeOptions, ungraded };
}

export async function runPlan(file: string, out?: string, options: RunOptions = {}): Promise<Grade & { outputDir: string }> {
  ensure(!options.retryErrors || options.resume, 'retryErrors requires resume');
  const work = await prepareRun(file, options);
  const { plan, cells, targets, strictCases, warnings } = work;
  const unsupported = warnings.find(w => w.code === 'compactionUnsupported');
  if (unsupported) throw new EvalError(unsupported.code, unsupported.ref + ': ' + unsupported.message, 2);
  const { destination, defaultOutputRoot, warning } = await runLocation(plan, out, options);
  if (warning) throw new EvalError('invalidArguments', warning.message, 2);
  const root = destination ?? allocateDefaultRunDir(defaultOutputRoot!, 'run');
  const resumed = options.resume ? await prepareTrials(file, root, work, options) : undefined;
  ensure(cells.length, 'empty matrix');
  const blocker = warnings.find((w) => w.scope === 'userSimulator' && w.severity === 'blocking');
  if (blocker) throw new EvalError(blocker.code, blocker.message, blocker.code === 'missingUserSimulator' ? 2 : 1);
  for (const target of targets) {
    const { level, strictRequested, conflictingSkills } = target.isolation;
    checkIsolation(level, strictRequested, conflictingSkills);
  }
  for (const [c, ids] of strictCases) await assertIndependentJudges(c, plan, plan.grader?.judgeOverride, ids);
  const { jobs } = resumed ?? await prepareTrials(file, root, work, options, !!defaultOutputRoot);
  if (defaultOutputRoot) options.onOutputDir?.(root);
  const { pending, gradeOptions } = await remainingTrials(root, work, options, jobs, false);
  return trackProgress(root, 'run', options.signal, async (progress, noteCleanupFailure) => {
    const versions = new Map<string, string | null>();
    for (const target of targets) {
      if (pending.some(({ job }) => cells.some(cell => cell.id === job.cellId && cell.target === target.id)))
        versions.set(target.id, await driverVersion(target.agent, root, process.env));
    }
    if (await needsPricingFetch(options)) {
      try {
        await syncPricingCache({ config: options.config, source: options.pricingSource });
      } catch {
        warnings.push({ code: 'pricingFetchFailed', scope: 'plan', severity: 'warn',
          message: 'Pricing unavailable. Evaluation continued. Check your connection and retry pricing sync.' });
      }
    }
    const samples = usageBatch(options);
    let next = 0;
    let consecutive = 0;
    let lastCode: string | undefined;
    let stopDispatching = false;
    const limit = plan.failFastConsecutiveErrors ?? 5;
    async function worker() {
      while (!stopDispatching && next < pending.length && !options.signal?.aborted) {
        const { job, c, retry } = pending[next++];
        const cell = cells.find(cell => cell.id === job.cellId)!;
        const target = plan.targets.find(t => t.id === cell.target)!;
        const info = targets.find(t => t.id === target.id)!;
        const meta = await runTrial(root, c, job, target, info.isolation.level, versions.get(target.id)!,
          plan.userSimulator, options.signal, info.effectiveEndpoint.channel, retry, samples.record);
        const code = meta.status === 'error' ? errorCategory(meta.diagnostics) : undefined;
        if (meta.status === 'error' && (!meta.cleanupConfirmed || code === 'processCleanupUnconfirmed'))
          noteCleanupFailure();
        consecutive = !code ? 0 : lastCode === code ? consecutive + 1 : 1;
        lastCode = code;
        if (limit && consecutive >= limit) stopDispatching = true;
        await progress.append({ phase: 'trial', key: job.trialPath, status: meta.status, code, durationMs: meta.timing.durationMs });
      }
    }
    await withCleanup(samples.flush, async () => {
      const results = await Promise.allSettled(Array.from({ length: Math.min(plan.concurrency!, pending.length) }, worker));
      const failures = results.filter(r => r.status === 'rejected');
      const cleanup = failures.find(r => processCleanupError(r.reason));
      if (cleanup) throw cleanup.reason;
      if (failures.length) throw failures[0].reason;
    });
    options.signal?.throwIfAborted();
    if (stopDispatching) throw new EvalError('failFastTriggered',
      'Repeated trial errors. Check the provider, then use --resume with --retry-errors.', 1);
    const grade = await regrade(root, gradeOptions);
    const merged = new Map([...warnings, ...(grade.warnings ?? [])].map(w =>
      [JSON.stringify([w.code, w.scope, w.ref, w.message]), w]));
    return { ...grade, outputDir: root, ...(merged.size && { warnings: [...merged.values()] }) };
  }, options.resume ? pending.map(({ job }) => job.trialPath) : undefined);
}

export async function runLocation(plan: Plan, out: string | undefined, { resume, config }: RunOptions) {
  const input = resume ?? out;
  const destination = input === undefined ? undefined : await argumentPath(input, resume ? '--resume' : '--out', 'directory');
  return { destination, ...await outputLocation(destination, pluginRoots(plan), config) };
}

export function excludesSkill(subject: SubjectVariantSpec, skill: string): boolean {
  return subject.kind === 'none' || (subject.kind === 'aw-plugins' && !!subject.ablateSkills?.includes(skill));
}

export async function checkInjections(work: Prepared, materialized?: { subjects: Map<string, Subject>; stage: string }) {
  const checks = [...work.compactions];
  const skillsByCell = new Map<string, Set<string>>();
  const { plan, cells, cases, warnings } = work;
  for (const cell of cells) {
    const { subject } = plan.variants.find(v => v.id === cell.variant)!;
    const actual = materialized?.subjects.get(cell.id);
    ensure(!materialized || actual, 'missing materialized subject');
    const caps = getDriverCapabilities(plan.targets.find(t => t.id === cell.target)!.agent);
    const local = new Set<string>();
    let instructions = actual?.instructions;
    if (subject.kind === 'skill-dirs') {
      const rules: string[] = [];
      const dirs = actual && materialized
        ? actual.skills.map(dir => path.join(materialized.stage, actual.path, 'workspace', dir)) : subject.dirs;
      for (const dir of dirs) {
        if ((await fs.stat(await safePath(dir, 'SKILL.md')).catch(() => undefined))?.isFile()) local.add(path.basename(dir));
        const file = await safePath(dir, '.aw-instructions.md');
        const text = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (text) rules.push(text);
      }
      if (rules.length) {
        instructions = rules.join('\n');
        if (actual) actual.instructions = instructions;
      }
    }
    if (subject.kind === 'skill-dirs') skillsByCell.set(cell.id, local);
    else if (actual) skillsByCell.set(cell.id, new Set(actual.skills.map(dir => path.basename(dir))));
    const pending = subject.kind === 'aw-plugins' && !actual;
    const applicability = instructions ? 'verified-applicable'
      : pending && subject.runtimeMode !== 'offline-export' ? 'pending-materialization' : 'excluded';
    const supported = caps.instructionsInjection !== 'unsupported';
    checks.push({ cellId: cell.id, kind: 'instructions', applicability, supported });
    if (!supported && applicability !== 'excluded') warnings.push({
      scope: 'target', ref: cell.id, code: 'instructionsUnsupported', severity: 'warn',
      message: 'This driver cannot inject instructions. Choose a compatible driver or review the impact.',
    });
    for (const { explicitSkill, caseKey, applicableVariants } of cases) {
      if (!explicitSkill || (applicableVariants && !applicableVariants.includes(cell.variant))) continue;
      const excluded = excludesSkill(subject, explicitSkill);
      const found = subject.kind === 'skill-dirs' ? local.has(explicitSkill)
        : actual?.skills.some(dir => path.basename(dir) === explicitSkill);
      const supported = caps.explicitSkillInjection !== 'unsupported';
      checks.push({ cellId: cell.id, caseKey, kind: 'explicitSkill', supported,
        applicability: excluded ? 'excluded' : pending ? 'pending-materialization' : 'verified-applicable' });
      if (!excluded && (!supported || (!pending && !found))) {
        const message = !supported ? 'Choose a driver supporting explicit skill invocation.'
          : 'Explicit skill missing. Include the requested skill or explicitly ablate it.';
        if (actual) throw new EvalError('explicitSkillUnsupported', cell.id + ' / ' + caseKey + ': ' + message, 2);
        warnings.push({ scope: 'target', ref: cell.id + '/' + caseKey, code: 'explicitSkillUnsupported', severity: 'blocking', message });
      }
    }
  }
  return { checks, skillsByCell };
}
