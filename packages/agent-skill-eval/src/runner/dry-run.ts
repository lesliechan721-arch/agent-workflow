import path from 'node:path';
import { loadUserConfig, resolveConfigPath, type ConfigOptions } from '../config/index.js';
import { scrub, environmentRedactor } from './environment.js';
import { replaysGitFixtureOnRegrade } from './git-fixture.js';
import { digest, ensure } from '../common.js';
import { sessionEndpoint } from '../drivers/auth.js';
import { estimateDryRun, type EstimateStage } from '../metrics/usage-cache.js';
import { needsPricingFetch } from '../pricing/index.js';
import type { ConfigRoleOrigin, EffectiveEndpointSummary, EvalAgentRef, JudgeRubricCheck } from '../types.js';
import { comparisonJobs, prepareCompare, type CompareOptions } from '../compare/index.js';
import { judgeCapabilities } from '../drivers/index.js';
import { credentialRisk, previewJudgeAdmission } from '../grader/structured-session.js';
import {
  alignRegrade,
  differentJudgesWarning,
  incompleteFrozenRunMessage,
  readRegradeTrial,
  sameExecution,
  selectJudge,
  sharedJudge,
  strictJudging,
  type GradeOptions,
  type JudgePermission,
} from '../grader/index.js';
import type { Plan, PlanInput } from '../plan/index.js';
import { collectSuiteWarnings, isCompact, type ResolvedCase } from '../suite/index.js';
import type { AnonymousComparisonSummary, EvalDryRunReportV1 as Report, EvalWarning, EvalSuiteV1 } from '../types.js';
import { dryRunText } from '../report/dry-run-text.js';
import { checkInjections, excludesSkill, runLocation, prepareRun, prepareTrials, remainingTrials, type RunOptions } from './index.js';

async function disclose<T extends { readonly agent?: EvalAgentRef; readonly effectiveEndpoint?: EffectiveEndpointSummary }>(
  row: T, scope: EvalWarning['scope'], ref: string, warnings: EvalWarning[],
) {
  if (!row.agent) return row;
  if (!row.agent.effort) warnings.push({
    scope, ref, code: 'effortUnset', severity: 'warn',
    message: 'Reasoning effort is not pinned. Set @effort for reproducible comparisons.',
  });
  return row.effectiveEndpoint ? row : { ...row, effectiveEndpoint: (await sessionEndpoint(row.agent)).effectiveEndpoint };
}

function configStatus(options: ConfigOptions & { userConfig?: unknown; configLoaded?: Report['configLoaded'] }): Report['configLoaded'] {
  if (options.configLoaded) return options.configLoaded;
  const { source } = resolveConfigPath(options);
  return { source, exists: source !== 'disabled' && !!options.userConfig };
}

// Probe only after frozen judge selection. Optional local preferences must never prevent offline replay.
async function offlinePreviewOptions(options: GradeOptions & { configLoaded?: Report['configLoaded'] }) {
  if (options.noConfig || options.configLoaded || options.userConfig) return options;
  const loaded = await loadUserConfig(options).catch(() => undefined);
  if (!loaded) return options;
  const { source, exists, config: { schemaVersion, pricingOverrides } } = loaded;
  return { ...options, configLoaded: { source, exists }, userConfig: { schemaVersion, pricingOverrides } };
}

type JudgePair = { target: EvalAgentRef; judge?: EvalAgentRef };

function warnOverlap(pairs: JudgePair[], warnings: EvalWarning[]) {
  const short = (agent?: EvalAgentRef) => agent?.model?.replace(/^[^/]+\//, '');
  const models = new Set(pairs.map(({ target }) => short(target)).filter(Boolean));
  if (models.size > 1 && pairs.some(({ target, judge }) => short(judge) && short(judge) === short(target)))
    warnings.push({
      code: 'judgeMatchesSubsetOfTargets', severity: 'warn', scope: 'judge',
      message: 'The judge matches only some target models. Review potential self-preference.',
    });
}

type JudgeOrigins = Pick<Awaited<ReturnType<typeof prepareRun>>, 'defaultJudgeOrigin' | 'targetJudgeOrigins'>;

async function rubricAssignments(
  check: JudgeRubricCheck, plan: Plan, cells: Plan['cells'], override: EvalAgentRef | undefined,
  origins: Partial<JudgeOrigins> | undefined, allows: JudgePermission, caseKey: string, options: GradeOptions,
) {
  const assignments = await Promise.all([...new Set(cells.map(cell => cell.target))].map(async id => {
    const selected = selectJudge(check, plan, override, id);
    const { source } = selected;
    const configOrigin: ConfigRoleOrigin = source === 'cli' ? 'cli-override'
      : source === 'check' ? 'suite-check' : !origins ? 'frozen-snapshot'
      : source === 'target' ? origins.targetJudgeOrigins?.get(id) ?? 'inline-plan'
      : origins.defaultJudgeOrigin ?? 'inline-plan';
    const allow = allows(caseKey, check.id, id);
    const shared = selected.agent ? await sharedJudge(selected.agent) : false;
    const strict = shared && strictJudging(plan, cells.filter(cell => cell.target === id), options);
    return { id, target: plan.targets.find(t => t.id === id)!.agent, selected, configOrigin, allow, shared, strict };
  }));
  // Missing assignments need their own blocking row, but are not a second judge.
  const identities = new Set(assignments.map(({ selected }) => selected.agent && digest(selected.agent)));
  const split = identities.size > 1 || assignments.some(a =>
    a.allow !== assignments[0].allow || a.strict !== assignments[0].strict);
  identities.delete(undefined);
  return { assignments, split, differ: identities.size > 1 };
}

interface Work {
  c: Pick<
    ResolvedCase,
    'checks' | 'caseKey' | 'workspace' | 'interaction' | 'maxTurns' | 'gradingPolicy' | 'applicableVariants' | 'explicitSkill'
  >;
  cells: Plan['cells'];
  ungradedByCell?: Map<string, number>;
  pendingByCell?: Map<string, number>;
}

export async function preview(
  mode: 'run' | 'regrade',
  plan: Plan,
  suites: EvalSuiteV1[],
  work: Work[],
  targets: Report['targets'],
  options: GradeOptions & Pick<Report, 'regradeJobCount' | 'regradeScope'> & {
    noPricingFetch?: boolean; configLoaded?: Report['configLoaded']; allows?: JudgePermission;
  },
  alignment: EvalWarning[],
  directory?: string,
  userSimulator?: Report['userSimulator'],
  origins?: JudgeOrigins,
  injections?: Awaited<ReturnType<typeof checkInjections>>,
): Promise<Report> {
  const run = mode === 'run';
  const allow = options.allowUnrestrictedJudge ?? (run && plan.grader?.allowUnrestrictedJudge === true);
  const allows = options.allows ?? (() => allow);
  const override = run ? plan.grader?.judgeOverride : options.judge;
  const judges: (Report['judges'][number] & { calls: number })[] = [];
  const localGitFixtures: string[] = [];
  const targetExtraArgs: NonNullable<Report['sideEffects']['targetExtraArgs']>[number][] = [];
  const configLoaded = configStatus(options);
  const explicitSkills = [];
  const setupCommands: Report['sideEffects']['setupCommands'][number][] = [];
  const pathPrepend: Report['sideEffects']['pathPrepend'][number][] = [];
  const commandChecks: Report['sideEffects']['commandChecks'][number][] = [];
  const acpCommands: Report['sideEffects']['acpCommands'][number][] = [];
  const reasons = new Set<string>();
  const cellIds = new Set<string>();
  const subjectCalls = new Map<string, number>();
  const gradeStage: EstimateStage = { units: 0, calls: [] };
  const pairs: JudgePair[] = [];
  let completedFrozenTrials = 0;
  let maxSubjectTurns = 0;
  let maxCompactionCalls = 0;
  let maxUserSimulatorCalls = 0;
  let maxJudgeCalls = 0;
  let subjectTrials = 0;
  let hasShortCircuitableRubrics = false;
  const selected = new Set(work.map(({ c }) => c.caseKey));
  const warnings = alignment.concat(collectSuiteWarnings(suites).filter((w) => selected.has(w.ref!)));
  if (userSimulator?.isolation === 'host-shared') reasons.add('hostSharedIsolation');
  for (const { id, agent, isolation } of targets) {
    if (agent.extraArgs?.length) {
      targetExtraArgs.push({ targetId: id, args: agent.extraArgs });
      warnings.push({ scope: 'target', ref: id, severity: 'warn', code: 'extraArgsDisclosed',
        message: 'Review additional driver arguments before execution.' });
      reasons.add('extraArgsDisclosed');
    }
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
  for (const { c, cells: matched, pendingByCell, ungradedByCell } of work) {
    const { caseKey, applicableVariants } = c;
    if (applicableVariants && !plan.cells.some((cell) => applicableVariants.includes(cell.variant)))
      warnings.push({
        code: 'applicableVariantsEmptyMatch',
        scope: 'suite',
        severity: 'warn',
        ref: caseKey,
        message: 'No cell matches the applicable variants.',
      });
    const pending = (id: string) => pendingByCell ? pendingByCell.get(id) ?? 0 : plan.trials;
    const grading = (id: string) => pending(id) + (ungradedByCell?.get(id) ?? 0);
    const cells = matched.filter(cell => grading(cell.id) > 0);
    if (!cells.length) continue;
    const count = cells.reduce((sum, cell) => sum + pending(cell.id), 0);
    const gradeCount = cells.reduce((sum, cell) => sum + grading(cell.id), 0);
    if (!run) completedFrozenTrials += count;
    for (const cell of cells) cellIds.add(cell.id);
    const replay = c.checks.some((x) => x.kind === 'command' && x.runOnFrozenSnapshot);
    if (run) {
      const ablated = new Set<string>();
      for (const { id, variant } of cells) {
        const { subject } = plan.variants.find(v => v.id === variant)!;
        const available = injections?.skillsByCell.get(id);
        if (c.checks.some(x => x.kind === 'trigger-loaded' && x.required !== false && x.expectedLoaded !== false &&
          (x.expectedLoadedSkills ?? (x.skill ? [x.skill] : [])).some(skill =>
            excludesSkill(subject, skill) || available?.has(skill) === false))) ablated.add(variant);
      }
      for (const ref of ablated) warnings.push({
        code: 'ablatedRequiredTriggerPositive', scope: 'plan', ref, caseKey, severity: 'warn',
        message: 'A required trigger check expects a skill excluded from this variant. Check the intended baseline.',
      });
      if (c.explicitSkill) explicitSkills.push({ caseKey, skill: c.explicitSkill });
      if (c.workspace?.git) localGitFixtures.push(caseKey);
      subjectTrials += count;
      let turns = 1;
      let compactions = 0;
      if (c.interaction?.mode === 'scripted') {
        compactions = c.interaction.replies.filter(isCompact).length;
        turns = Math.min(c.maxTurns, c.interaction.replies.length - compactions + 1);
        maxCompactionCalls += compactions * count;
      }
      if (c.interaction?.mode === 'simulated-user') {
        turns = c.maxTurns;
        maxUserSimulatorCalls += (turns - 1) * count;
      }
      maxSubjectTurns += turns * count;
      for (const cell of cells) {
        subjectCalls.set(cell.target, (subjectCalls.get(cell.target) ?? 0) + (turns + compactions) * pending(cell.id));
      }
    }
    const initializesGit = (run && count > 0) || (gradeCount > 0 && replaysGitFixtureOnRegrade(c.checks));
    const commands = [
      ...(run && !options.resume ? c.workspace?.setupCommands ?? [] : []),
      ...(initializesGit ? c.workspace?.git?.setupCommands ?? [] : []),
    ];
    if (commands.length) setupCommands.push({ caseKey, commands });
    if ((run || replay) && c.workspace?.pathPrepend?.length)
      pathPrepend.push({ caseKey, dirs: c.workspace.pathPrepend });
    if (c.checks.some(x => x.kind === 'judge-rubric')) gradeStage.units += gradeCount;
    for (const x of c.checks) {
      if (x.kind === 'command' && (run || x.runOnFrozenSnapshot))
        commandChecks.push({
          caseKey,
          checkId: x.id,
          command: x.command,
          runOnFrozenSnapshot: !!x.runOnFrozenSnapshot,
        });
      if (x.kind !== 'judge-rubric') continue;
      maxJudgeCalls += gradeCount;
      hasShortCircuitableRubrics ||=
        c.gradingPolicy?.shortCircuitOnRequiredMechanicalFailure !== false &&
        c.checks.some((check) => check.kind !== 'judge-rubric' && check.required !== false);
      const ref = caseKey + '/' + x.id;
      const requiresReadonlyAgent = x.mode === 'readonly-agent';
      const { assignments, split, differ } = await rubricAssignments(
        x, plan, cells, override, run ? origins ?? {} : undefined, allows, caseKey, options);
      if (differ && !warnings.some(w => w.code === differentJudgesWarning.code)) warnings.push(differentJudgesWarning);
      for (const { target, selected } of assignments) pairs.push({ target, judge: selected.agent });
      // Preserve inline authorization checks even when a preset resolves to the same agent.
      const common = assignments.find(a => a.configOrigin === 'inline-plan') ?? assignments[0];
      for (const assignment of split ? assignments : [common]) {
        const { id, selected: { agent, source }, configOrigin, allow, shared, strict } = assignment;
        const assigned = split ? cells.filter(cell => cell.target === id) : cells;
        const entry = { ref, configOrigin, requiresReadonlyAgent, ...(split && { targetId: id }) };
        if (!agent) {
          judges.push({
            ...entry,
            source: 'missing', calls: 0,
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
        const { unsafe, readonlyBlocked, info } = previewJudgeAdmission(caps, agent, requiresReadonlyAgent, strict, allow);
        if (allow) reasons.add('allowUnrestrictedJudge');
        const calls = assigned.reduce((sum, cell) => sum + grading(cell.id), 0);
        judges.push({ ...entry, source, agent, ...caps, ...info, calls });
        if (agent.acpCommand)
          acpCommands.push({ role: 'judge', ref, command: [...agent.acpCommand, ...(agent.extraArgs ?? [])] });
        if (readonlyBlocked)
          warnings.push({
            scope: 'judge',
            ref,
            code: 'readonlyAgentEnforcementRequired',
            severity: 'blocking',
            message: 'Readonly agents require enforced filesystem protection.',
          });
        if (unsafe) reasons.add('judgeSafetyInsufficient');
        if (info.credentialExposureRisk)
          warnings.push({
            scope: 'judge',
            ref,
            code: 'unrestrictedJudgeCredentialRisk',
            severity: 'warn',
            message: credentialRisk,
          });
      }
    }
  }
  warnOverlap(pairs, warnings);
  if (!configLoaded.exists && [...targets, ...judges, userSimulator].some(row =>
    row?.agent && (row.configOrigin === 'inline-plan' || row.configOrigin === 'suite-check'))) {
    warnings.push({ code: 'unconfiguredRoleSelection', scope: 'plan', severity: 'warn',
      message: 'No user config loaded. Confirm inline model choices and budget before execution.' });
    reasons.add('unconfiguredRoleSelection');
  }
  if (warnings.some(w => w.code === 'targetJudgeOverridesCleared')) reasons.add('targetJudgeOverridesCleared');
  if (warnings.some(w => w.code === 'instructionsUnsupported')) reasons.add('instructionsUnsupported');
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
  const maxEngineInvocations = maxSubjectTurns + maxCompactionCalls + maxJudgeCalls + maxUserSimulatorCalls;
  const hasMultiTurn = maxSubjectTurns > subjectTrials;
  // Pending cells exclude saved, failed and unscored trials, all of which still belong to the grade.
  if (run ? !cellIds.size && !options.resume : options.regradeJobCount === 0) reasons.add('emptyMatrix');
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
    configLoaded, capabilityChecks: injections?.checks,
    mode,
    autoAuthorizeLimit,
    ...(run
      ? directory
        ? { outputDir: directory }
        : {}
      : { runDir: directory, completedFrozenTrials, regradeJobCount: options.regradeJobCount, regradeScope: options.regradeScope }),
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
      ...(maxCompactionCalls ? { maxCompactionCalls } : {}),
      maxUserSimulatorCalls,
      maxJudgeCalls,
      maxEngineInvocations,
      hasMultiTurn,
      hasShortCircuitableRubrics,
    },
    sideEffects: {
      ...(targetExtraArgs.length && { targetExtraArgs }),
      ...(localGitFixtures.length ? { localGitFixtures } : {}),
      setupCommands,
      pathPrepend,
      commandChecks,
      acpCommands,
      awMaterializeVariants,
      hasAnyExternalSideEffects,
    },
    ...(run && { willFetchPricingCache: await needsPricingFetch(options) }),
    targets: await Promise.all(targets.map(t => disclose(t, 'target', t.id, warnings))),
    judges: await Promise.all(judges.map(({ calls, ...j }) => disclose(j, 'judge', j.ref!, warnings))),
    ...(userSimulator && { userSimulator: await disclose(userSimulator, 'userSimulator', 'userSimulator', warnings) }),
    warnings,
    canAutoAuthorizeForExplicitUserRequest: reasons.size === 0,
    blockingReasons: [...reasons],
  };
  const execution: EstimateStage = { units: subjectTrials, calls: [] };
  for (const { agent, effectiveEndpoint, id } of report.targets)
    execution.calls.push({ role: 'subject', agent, channel: effectiveEndpoint?.channel ?? 'unknown', count: subjectCalls.get(id) ?? 0 });
  if (report.userSimulator?.agent) execution.calls.push({
    role: 'userSimulator', agent: report.userSimulator.agent, channel: report.userSimulator.effectiveEndpoint?.channel ?? 'unknown',
    count: maxUserSimulatorCalls,
  });
  for (const [index, { agent, effectiveEndpoint }] of report.judges.entries())
    if (agent) gradeStage.calls.push({ role: 'grader', agent, channel: effectiveEndpoint?.channel ?? 'unknown',
      count: judges[index].calls });
  const estimate = await estimateDryRun([execution, gradeStage], options.concurrency ?? plan.concurrency ?? 1, options);
  const safe = scrub(report, environmentRedactor());
  return { ...safe, estimate, humanSummary: dryRunText({ ...safe, estimate }) };
}

export async function dryRunPlan(
  file: PlanInput,
  options: RunOptions & { outputDir?: string; configLoaded?: Report['configLoaded'] } = {},
): Promise<Report> {
  const prepared = await prepareRun(file, options);
  const { plan, suites, cases, cells, targets, warnings, userSimulator } = prepared;
  const { destination, defaultOutputRoot, warning } = await runLocation(plan, options.outputDir, options);
  if (warning) warnings.push(warning);
  let remaining: Awaited<ReturnType<typeof remainingTrials>> | undefined;
  let injections: Awaited<ReturnType<typeof checkInjections>>;
  if (options.resume) {
    ensure(typeof file === 'string', 'stdin resume');
    const root = destination!;
    const staged = await prepareTrials(file, root, prepared, options);
    remaining = await remainingTrials(root, prepared, options, staged.jobs, true);
    injections = staged;
  } else injections = await checkInjections(prepared);
  const work = cases.map((c) => {
    const matched = cells.filter(
      (cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant),
    );
    const pending = remaining?.pending.filter(job => job.c === c);
    const pendingByCell = pending && new Map<string, number>();
    if (pendingByCell && pending) for (const { job } of pending)
      pendingByCell.set(job.cellId, (pendingByCell.get(job.cellId) ?? 0) + 1);
    return { c, cells: matched, pendingByCell, ungradedByCell: remaining?.ungraded.get(c) };
  });
  const publicTargets = targets.map(({ endpointDigest, ...target }) => target);
  const report = await preview('run', plan, suites, work, publicTargets, options, warnings, destination, userSimulator, prepared, injections);
  return defaultOutputRoot ? { ...report, defaultOutputRoot: environmentRedactor()(defaultOutputRoot) } : report;
}

export async function dryRunRegrade(root: string, options: GradeOptions & { configLoaded?: Report['configLoaded'] } = {}): Promise<Report> {
  const { plan, suites, modified, aligned, saved, jobs, scope, allows } = await alignRegrade(root, options);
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
    const pendingByCell = new Map<string, number>();
    if (!changed) {
      for (const ref of refs) {
        const frozen = await readRegradeTrial(root, c, ref);
        if (!frozen) {
          warnings.push({
            scope: 'suite', ref: ref.trialPath,
            code: options.allowPartial ? 'missingFrozenTrial' : 'incompleteFrozenRun',
            severity: options.allowPartial ? 'warn' : 'blocking',
            message: options.allowPartial ? 'Missing frozen trial. It will be left unscored.' : incompleteFrozenRunMessage,
          });
          continue;
        }
        if (frozen.meta.status !== 'completed' || sameExecution(saved.get(ref)?.meta, frozen.meta)) continue;
        pendingByCell.set(ref.cellId, (pendingByCell.get(ref.cellId) ?? 0) + 1);
      }
    }
    work.push({ c, cells: applicable, pendingByCell });
  }
  return preview('regrade', plan, suites, work, [], {
    ...await offlinePreviewOptions(options), allows, regradeJobCount: jobs.length, regradeScope: scope,
  }, warnings, path.resolve(root));
}

export type ComparePreview = Report & Pick<AnonymousComparisonSummary,
  'skippedCases' | 'skippedPairs' | 'unmatchedCases'> & { readonly mode: 'compare'; readonly pairedCount: number };

export async function dryRunCompare(
  runDir: string,
  options: CompareOptions & Pick<GradeOptions, 'userConfig'> & { configLoaded?: Report['configLoaded'] } = {},
): Promise<ComparePreview> {
  const work = await prepareCompare(runDir, options, true);
  const previewOptions = await offlinePreviewOptions(options);
  const { pairs, selectedCaseCount, alignment, policy, outputDir } = work;
  const pairedCount = pairs.length;
  const maxJudgeCalls = (options.resume ? (await comparisonJobs(work, options)).pending.length : pairedCount) * 2;
  const autoAuthorizeLimit = 20;
  const reasons = new Set<string>();
  if (maxJudgeCalls > autoAuthorizeLimit) reasons.add('invocationLimitExceeded');
  if (policy.shared) reasons.add('hostSharedIsolation');
  if (policy.unsafe) reasons.add('judgeSafetyInsufficient');
  if (options.allowPartial) reasons.add('allowPartial');
  if (options.allowUnrestrictedJudge) reasons.add('allowUnrestrictedJudge');
  if (options.includeTrajectory) reasons.add('compareTrajectoryLeakRisk');
  for (const w of alignment.warnings) if (w.severity === 'blocking') reasons.add(w.code);
  warnOverlap(work.targetAgents.map(target => ({ target, judge: policy.judge })), alignment.warnings);
  const command = policy.judge.acpCommand;
  if (command) reasons.add('externalSideEffects');
  const report: Omit<ComparePreview, 'humanSummary'> = {
    schemaVersion: 'aw.eval-dry-run.v1', configLoaded: configStatus(previewOptions), mode: 'compare', autoAuthorizeLimit, outputDir,
    ...(work.defaultOutputRoot && { defaultOutputRoot: work.defaultOutputRoot }),
    estimate: await estimateDryRun([{ units: maxJudgeCalls / 2, calls: [{
      role: 'compareJudge', agent: policy.judge, count: maxJudgeCalls, channel: policy.info.effectiveEndpoint.channel,
    }] }], work.concurrency, previewOptions),
    suites: [], variants: [], targets: [], resolvedSuites: [], judges: [await disclose(policy.info, 'judge', 'compare', alignment.warnings)],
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
  const safe = scrub(report, environmentRedactor());
  return { ...safe, humanSummary: dryRunText(safe) };
}
