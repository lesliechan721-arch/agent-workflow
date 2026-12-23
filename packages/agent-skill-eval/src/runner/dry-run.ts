import path from 'node:path';
import { prepareCompare, type CompareOptions } from '../compare/index.js';
import { judgeCapabilities } from '../drivers/index.js';
import { credentialRisk, judgeAdmission } from '../grader/judge.js';
import {
  alignRegrade,
  readTrialMeta,
  selectJudge,
  sharedJudge,
  strictJudging,
  type GradeOptions,
} from '../grader/index.js';
import type { Plan } from '../plan/index.js';
import { collectSuiteWarnings, type ResolvedCase } from '../suite/index.js';
import type { AnonymousComparisonSummary, EvalDryRunReportV1 as Report, EvalWarning, EvalSuiteV1 } from '../types.js';
import { dryRunText } from '../report/dry-run-text.js';
import { prepareRun, type RunOptions } from './index.js';

interface Work {
  c: Pick<
    ResolvedCase,
    'checks' | 'caseKey' | 'workspace' | 'interaction' | 'maxTurns' | 'gradingPolicy' | 'applicableVariants' | 'explicitSkill'
  >;
  cells: Plan['cells'];
  count: number;
}

export async function preview(
  mode: 'run' | 'regrade',
  plan: Plan,
  suites: EvalSuiteV1[],
  work: Work[],
  targets: Report['targets'],
  options: GradeOptions,
  alignment: EvalWarning[],
  directory?: string,
  userSimulator?: Report['userSimulator'],
): Promise<Report> {
  const run = mode === 'run';
  const allow = options.allowUnrestrictedJudge ?? plan.grader?.allowUnrestrictedJudge ?? false;
  const override = run ? plan.grader?.judgeOverride : options.judge;
  const judges: Report['judges'][number][] = [];
  const localGitFixtures: string[] = [];
  const explicitSkills = [];
  const setupCommands: Report['sideEffects']['setupCommands'][number][] = [];
  const pathPrepend: Report['sideEffects']['pathPrepend'][number][] = [];
  const commandChecks: Report['sideEffects']['commandChecks'][number][] = [];
  const acpCommands: Report['sideEffects']['acpCommands'][number][] = [];
  const reasons = new Set<string>();
  const cellIds = new Set<string>();
  let maxSubjectTurns = 0;
  let maxUserSimulatorCalls = 0;
  let maxJudgeCalls = 0;
  let subjectTrials = 0;
  let hasShortCircuitableRubrics = false;
  const selected = new Set(work.map(({ c }) => c.caseKey));
  const warnings = alignment.concat(collectSuiteWarnings(suites).filter((w) => selected.has(w.ref!)));
  if (userSimulator?.isolation === 'host-shared') reasons.add('hostSharedIsolation');
  for (const { id, agent, isolation } of targets) {
    if (agent.acpCommand)
      acpCommands.push({
        role: 'target',
        ref: id,
        command: [...agent.acpCommand, ...(agent.extraArgs ?? [])],
      });
    if (isolation.level === 'host-shared') {
      warnings.push({
        code: 'hostSharedIsolation',
        severity: isolation.blocked ? 'blocking' : 'warn',
        scope: 'target',
        ref: id,
        message: 'The driver may share state with the host.',
      });
      reasons.add('hostSharedIsolation');
    }
    if (isolation.conflictingSkills.length) reasons.add('hostIsolationConflict');
  }
  for (const { c, cells, count } of work) {
    const { caseKey, applicableVariants } = c;
    if (applicableVariants && !plan.cells.some((cell) => applicableVariants.includes(cell.variant)))
      warnings.push({
        code: 'applicableVariantsEmptyMatch',
        scope: 'suite',
        severity: 'warn',
        ref: caseKey,
        message: 'No cell matches the applicable variants.',
      });
    if (!count) continue;
    for (const cell of cells) cellIds.add(cell.id);
    const replay = c.checks.some((x) => x.kind === 'command' && x.runOnFrozenSnapshot);
    if (run) {
      if (c.explicitSkill) explicitSkills.push({ caseKey, skill: c.explicitSkill });
      if (c.workspace?.git) localGitFixtures.push(caseKey);
      subjectTrials += count;
      let turns = 1;
      if (c.interaction?.mode === 'scripted') turns = Math.min(c.maxTurns, c.interaction.replies.length + 1);
      if (c.interaction?.mode === 'simulated-user') {
        turns = c.maxTurns;
        maxUserSimulatorCalls += (turns - 1) * count;
      }
      maxSubjectTurns += turns * count;
      if (c.workspace?.setupCommands?.length)
        setupCommands.push({ caseKey, commands: c.workspace.setupCommands });
    }
    if ((run || replay) && c.workspace?.pathPrepend?.length)
      pathPrepend.push({ caseKey, dirs: c.workspace.pathPrepend });
    for (const x of c.checks) {
      if (x.kind === 'command' && (run || x.runOnFrozenSnapshot))
        commandChecks.push({
          caseKey,
          checkId: x.id,
          command: x.command,
          runOnFrozenSnapshot: !!x.runOnFrozenSnapshot,
        });
      if (x.kind !== 'judge-rubric') continue;
      maxJudgeCalls += count;
      hasShortCircuitableRubrics ||=
        c.gradingPolicy?.shortCircuitOnRequiredMechanicalFailure !== false &&
        c.checks.some((check) => check.kind !== 'judge-rubric' && check.required !== false);
      const ref = caseKey + '/' + x.id;
      const requiresReadonlyAgent = x.mode === 'readonly-agent';
      const { agent, source } = selectJudge(x, plan, override);
      if (!agent) {
        judges.push({
          source: 'missing',
          ref,
          requiresReadonlyAgent,
          judgeSafety: 'missing',
          readonlyFsEnforced: 'none',
          blocked: true,
          credentialExposureRisk: false,
        });
        warnings.push({
          scope: 'judge',
          ref,
          code: 'missingJudgeForRubric',
          severity: 'blocking',
          message: 'Choose a judge for this rubric.',
        });
        continue;
      }
      const caps = judgeCapabilities(agent.driver);
      const admission = judgeAdmission(
        caps.judgeSafety,
        caps.readonlyFsEnforced,
        requiresReadonlyAgent,
        allow,
      );
      const unsafe = admission.blocked || !!agent.extraArgs?.length;
      const shared = await sharedJudge(agent);
      const strict = shared && strictJudging(plan, cells, options);
      if (shared) {
        warnings.push({
          scope: 'judge',
          ref,
          code: 'hostSharedIsolation',
          severity: strict ? 'blocking' : 'warn',
          message: 'Judge authentication depends on host settings.',
        });
        reasons.add('hostSharedIsolation');
      }
      const blocked = unsafe || strict;
      const credentialExposureRisk = admission.unrestricted && !blocked;
      judges.push({ source, ref, agent, ...caps, requiresReadonlyAgent, blocked, credentialExposureRisk });
      if (agent.acpCommand)
        acpCommands.push({ role: 'judge', ref, command: [...agent.acpCommand, ...(agent.extraArgs ?? [])] });
      if (admission.readonlyBlocked)
        warnings.push({
          scope: 'judge',
          ref,
          code: 'readonlyAgentEnforcementRequired',
          severity: 'blocking',
          message: 'Readonly agents require enforced filesystem protection.',
        });
      if (unsafe) reasons.add('judgeSafetyInsufficient');
      if (credentialExposureRisk)
        warnings.push({
          scope: 'judge',
          ref,
          code: 'unrestrictedJudgeCredentialRisk',
          severity: 'warn',
          message: credentialRisk,
        });
    }
  }
  const activeVariants = plan.variants.filter((v) =>
    plan.cells.some((cell) => cellIds.has(cell.id) && cell.variant === v.id),
  );
  const awMaterializeVariants = run
    ? activeVariants.filter((v) => v.subject.kind === 'aw-plugins').map((v) => v.id)
    : [];
  const hasAnyExternalSideEffects = [
    setupCommands,
    pathPrepend,
    commandChecks,
    acpCommands,
    awMaterializeVariants,
  ].some((list) => list.length > 0);
  const maxEngineInvocations = maxSubjectTurns + maxJudgeCalls + maxUserSimulatorCalls;
  const hasMultiTurn = maxSubjectTurns > subjectTrials;
  if (!cellIds.size) reasons.add('emptyMatrix');
  const autoAuthorizeLimit = run ? 10 : 20;
  if ((run ? maxEngineInvocations : maxJudgeCalls) > autoAuthorizeLimit)
    reasons.add('invocationLimitExceeded');
  if (hasMultiTurn) {
    reasons.add('multiTurnCostUnboundedByTurnCount');
    warnings.push({
      scope: 'plan',
      severity: 'warn',
      code: 'multiTurnCostUnboundedByTurnCount',
      message: 'Agent tool loops can issue multiple provider requests per turn.',
    });
  }
  if (hasAnyExternalSideEffects) reasons.add('externalSideEffects');
  if (allow) reasons.add('allowUnrestrictedJudge');
  if (options.allowPartial) reasons.add('allowPartial');
  for (const warning of warnings) if (warning.severity === 'blocking') reasons.add(warning.code);
  const resolvedSuites = (options.suite ?? plan.suite).map((s) => path.resolve(s));
  const report: Omit<Report, 'humanSummary'> = {
    schemaVersion: 'aw.eval-dry-run.v1',
    mode,
    autoAuthorizeLimit,
    ...(run
      ? directory
        ? { outputDir: path.resolve(directory) }
        : {}
      : { runDir: directory, completedFrozenTrials: work.reduce((sum, item) => sum + item.count, 0) }),
    variants: (cellIds.size ? activeVariants : plan.variants).map(({ id, label }) => ({ id, label })),
    suites: suites.flatMap(({ suite: { id, title, targetSkill, targetTier }, cases }, i) =>
      cases.some((c) => selected.has(id + '::' + c.id))
        ? [{ id, title, targetSkill, targetTier, path: resolvedSuites[i] }]
        : [],
    ),
    targetResolutionSource: plan.targetResolutionSource,
    ...(plan.resolvedTargetTier ? { resolvedTargetTier: plan.resolvedTargetTier } : {}),
    resolvedSuites,
    selectedCaseCount: work.length,
    ...(explicitSkills.length ? { explicitSkills } : {}),
    applicableCellCount: cellIds.size,
    trials: plan.trials,
    estimatedCalls: {
      subjectTrials,
      maxSubjectTurns,
      maxUserSimulatorCalls,
      maxJudgeCalls,
      maxEngineInvocations,
      hasMultiTurn,
      hasShortCircuitableRubrics,
    },
    sideEffects: {
      ...(localGitFixtures.length ? { localGitFixtures } : {}),
      setupCommands,
      pathPrepend,
      commandChecks,
      acpCommands,
      awMaterializeVariants,
      hasAnyExternalSideEffects,
    },
    targets,
    judges,
    ...(userSimulator ? { userSimulator } : {}),
    warnings,
    canAutoAuthorizeForExplicitUserRequest: reasons.size === 0,
    blockingReasons: [...reasons],
  };
  return { ...report, humanSummary: dryRunText(report) };
}

export async function dryRunPlan(
  file: string,
  options: RunOptions & { outputDir?: string } = {},
): Promise<Report> {
  const { plan, suites, cases, cells, targets, warnings, userSimulator } = await prepareRun(file, options);
  const work = cases.map((c) => {
    const matched = cells.filter(
      (cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant),
    );
    return { c, cells: matched, count: matched.length * plan.trials };
  });
  return preview('run', plan, suites, work, targets, options, warnings, options.outputDir, userSimulator);
}

export async function dryRunRegrade(root: string, options: GradeOptions = {}): Promise<Report> {
  const { plan, suites, modified, aligned } = await alignRegrade(root, options);
  const warnings: EvalWarning[] = [];
  const work: Work[] = [];
  for (const { c, applicable, refs, missing } of aligned) {
    const changed = modified.has(c.caseKey);
    if (changed)
      warnings.push({
        scope: 'suite',
        ref: c.caseKey,
        code: 'caseExecutionModified',
        severity: options.allowPartial ? 'warn' : 'blocking',
        message: 'Execution inputs differ from the frozen trial.',
      });
    else if (missing || (!refs.length && applicable.length))
      warnings.push({
        scope: 'suite',
        ref: c.caseKey,
        code: 'missingFrozenTrial',
        severity: 'warn',
        message: 'No matching frozen trial.',
      });
    const completed = new Set<string>();
    let count = 0;
    if (!changed) {
      for (const ref of refs) {
        const { meta } = await readTrialMeta(root, c, ref);
        if (meta.status !== 'completed') continue;
        completed.add(ref.cellId);
        count++;
      }
    }
    const cells = refs.length && !changed ? applicable.filter((cell) => completed.has(cell.id)) : applicable;
    work.push({ c, cells, count });
  }
  return preview('regrade', plan, suites, work, [], options, warnings, path.resolve(root));
}

export type ComparePreview = Report & Pick<AnonymousComparisonSummary,
  'skippedCases' | 'skippedPairs' | 'unmatchedCases'> & { readonly mode: 'compare'; readonly pairedCount: number };

export async function dryRunCompare(runDir: string, options: CompareOptions = {}): Promise<ComparePreview> {
  const { pairs, selectedCaseCount, alignment, policy, outputDir } = await prepareCompare(runDir, options, true);
  const pairedCount = pairs.length;
  const maxJudgeCalls = pairedCount * 2;
  const autoAuthorizeLimit = 20;
  const reasons = new Set<string>();
  if (maxJudgeCalls > autoAuthorizeLimit) reasons.add('invocationLimitExceeded');
  if (policy.shared) reasons.add('hostSharedIsolation');
  if (policy.unsafe) reasons.add('judgeSafetyInsufficient');
  if (options.allowPartial) reasons.add('allowPartial');
  if (options.allowUnrestrictedJudge) reasons.add('allowUnrestrictedJudge');
  if (options.includeTrajectory) reasons.add('compareTrajectoryLeakRisk');
  for (const w of alignment.warnings) if (w.severity === 'blocking') reasons.add(w.code);
  const command = policy.judge.acpCommand;
  if (command) reasons.add('externalSideEffects');
  const report: Omit<ComparePreview, 'humanSummary'> = {
    schemaVersion: 'aw.eval-dry-run.v1', mode: 'compare', autoAuthorizeLimit, outputDir,
    suites: [], variants: [], targets: [], resolvedSuites: [], judges: [policy.info],
    pairedCount, selectedCaseCount, applicableCellCount: pairedCount ? 2 : 0, trials: pairedCount,
    completedFrozenTrials: pairedCount * 2, ...alignment,
    estimatedCalls: {
      subjectTrials: 0, maxSubjectTurns: 0, maxJudgeCalls, maxUserSimulatorCalls: 0,
      maxEngineInvocations: maxJudgeCalls, hasMultiTurn: false, hasShortCircuitableRubrics: false,
    },
    sideEffects: {
      setupCommands: [], pathPrepend: [], commandChecks: [], awMaterializeVariants: [],
      acpCommands: command ? [{ role: 'judge', ref: 'compare', command }] : [],
      hasAnyExternalSideEffects: !!command,
    },
    blockingReasons: [...reasons], canAutoAuthorizeForExplicitUserRequest: !reasons.size,
  };
  return { ...report, humanSummary: dryRunText(report) };
}
