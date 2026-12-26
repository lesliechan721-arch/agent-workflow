import path from 'node:path';
import { loadUserConfig, resolveConfigPath, type ConfigOptions } from '../config/index.js';
import { scrub, environmentRedactor } from './environment.js';
import { checkedPath, ensure } from '../common.js';
import { sessionEndpoint } from '../drivers/auth.js';
import { estimateDryRun, type EstimateStage } from '../metrics/usage-cache.js';
import { needsPricingFetch } from '../pricing/index.js';
import type { EffectiveEndpointSummary, EvalAgentRef } from '../types.js';
import { comparisonJobs, prepareCompare, type CompareOptions } from '../compare/index.js';
import { judgeCapabilities } from '../drivers/index.js';
import { credentialRisk, judgeAdmission } from '../grader/judge.js';
import {
  alignRegrade,
  incompleteFrozenRunMessage,
  readRegradeTrial,
  sameExecution,
  selectJudge,
  sharedJudge,
  strictJudging,
  type GradeOptions,
} from '../grader/index.js';
import type { Plan, PlanInput } from '../plan/index.js';
import { collectSuiteWarnings, type ResolvedCase } from '../suite/index.js';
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

function warnOverlap(agents: readonly EvalAgentRef[], judges: Report['judges'], warnings: EvalWarning[]) {
  const short = (agent?: EvalAgentRef) => agent?.model?.replace(/^[^/]+\//, '');
  const targets = agents.map(short);
  if (judges.some(({ agent }) => {
    const model = short(agent);
    return model && targets.includes(model) && targets.some(t => t && t !== model);
  })) warnings.push({ code: 'judgeMatchesSubsetOfTargets', severity: 'warn', scope: 'judge',
    message: 'The judge matches only some target models. Review potential self-preference.' });
}

interface Work {
  c: Pick<
    ResolvedCase,
    'checks' | 'caseKey' | 'workspace' | 'interaction' | 'maxTurns' | 'gradingPolicy' | 'applicableVariants' | 'explicitSkill'
  >;
  cells: Plan['cells'];
  count: number;
  ungraded?: number;
  pendingByCell?: Map<string, number>;
}

export async function preview(
  mode: 'run' | 'regrade',
  plan: Plan,
  suites: EvalSuiteV1[],
  work: Work[],
  targets: Report['targets'],
  options: GradeOptions & { noPricingFetch?: boolean; configLoaded?: Report['configLoaded'] },
  alignment: EvalWarning[],
  directory?: string,
  userSimulator?: Report['userSimulator'],
  defaultJudgeOrigin: Report['judges'][number]['configOrigin'] = 'inline-plan',
  capabilityChecks?: Report['capabilityChecks'],
): Promise<Report> {
  const run = mode === 'run';
  const allow = options.allowUnrestrictedJudge ?? plan.grader?.allowUnrestrictedJudge ?? false;
  const override = run ? plan.grader?.judgeOverride : options.judge;
  const judges: Report['judges'][number][] = [];
  const localGitFixtures: string[] = [];
  const targetExtraArgs: NonNullable<Report['sideEffects']['targetExtraArgs']>[number][] = [];
  const configLoaded = configStatus(options);
  const ablated = new Set<string>();
  const explicitSkills = [];
  const setupCommands: Report['sideEffects']['setupCommands'][number][] = [];
  const pathPrepend: Report['sideEffects']['pathPrepend'][number][] = [];
  const commandChecks: Report['sideEffects']['commandChecks'][number][] = [];
  const acpCommands: Report['sideEffects']['acpCommands'][number][] = [];
  const reasons = new Set<string>();
  const cellIds = new Set<string>();
  const subjectCalls = new Map<string, number>();
  const gradeStage: EstimateStage = { units: 0, calls: [] };
  const judgeCalls = new Map<string, number>();
  let maxSubjectTurns = 0;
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
  for (const { c, cells, count, pendingByCell, ungraded = 0 } of work) {
    const { caseKey, applicableVariants } = c;
    if (applicableVariants && !plan.cells.some((cell) => applicableVariants.includes(cell.variant)))
      warnings.push({
        code: 'applicableVariantsEmptyMatch',
        scope: 'suite',
        severity: 'warn',
        ref: caseKey,
        message: 'No cell matches the applicable variants.',
      });
    if (!count && !ungraded) continue;
    for (const cell of cells) cellIds.add(cell.id);
    const replay = c.checks.some((x) => x.kind === 'command' && x.runOnFrozenSnapshot);
    if (run) {
      for (const { variant } of cells) {
        const { subject } = plan.variants.find(v => v.id === variant)!;
        if (c.checks.some(x => x.kind === 'trigger-loaded' && x.required !== false && x.expectedLoaded !== false &&
          (x.expectedLoadedSkills ?? (x.skill ? [x.skill] : [])).some(skill => excludesSkill(subject, skill))))
          ablated.add(variant);
      }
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
      for (const cell of cells) {
        const pending = pendingByCell ? pendingByCell.get(cell.id) ?? 0 : plan.trials;
        subjectCalls.set(cell.target, (subjectCalls.get(cell.target) ?? 0) + turns * pending);
      }
      if (c.workspace?.setupCommands?.length)
        setupCommands.push({ caseKey, commands: c.workspace.setupCommands });
    }
    if ((run || replay) && c.workspace?.pathPrepend?.length)
      pathPrepend.push({ caseKey, dirs: c.workspace.pathPrepend });
    if (c.checks.some(x => x.kind === 'judge-rubric')) gradeStage.units += count + ungraded;
    for (const x of c.checks) {
      if (x.kind === 'command' && (run || x.runOnFrozenSnapshot))
        commandChecks.push({
          caseKey,
          checkId: x.id,
          command: x.command,
          runOnFrozenSnapshot: !!x.runOnFrozenSnapshot,
        });
      if (x.kind !== 'judge-rubric') continue;
      maxJudgeCalls += count + ungraded;
      hasShortCircuitableRubrics ||=
        c.gradingPolicy?.shortCircuitOnRequiredMechanicalFailure !== false &&
        c.checks.some((check) => check.kind !== 'judge-rubric' && check.required !== false);
      const ref = caseKey + '/' + x.id;
      judgeCalls.set(ref, count + ungraded);
      const requiresReadonlyAgent = x.mode === 'readonly-agent';
      const { agent, source } = selectJudge(x, plan, override);
      const configOrigin = source === 'cli' ? 'cli-override'
        : source === 'check' ? 'suite-check' : !run ? 'frozen-snapshot' : defaultJudgeOrigin;
      if (!agent) {
        judges.push({
          configOrigin,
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
      judges.push({ configOrigin, source, ref, agent, ...caps, requiresReadonlyAgent, blocked, credentialExposureRisk });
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
  for (const ref of ablated) warnings.push({ code: 'ablatedRequiredTriggerPositive', scope: 'plan', ref, severity: 'warn',
    message: 'A required trigger check expects a skill excluded from this variant. Check the intended baseline.' });
  if (run) warnOverlap(targets.map(t => t.agent), judges, warnings);
  else warnOverlap(plan.targets.filter(t => plan.cells.some(cell => cell.target === t.id && cellIds.has(cell.id))).map(t => t.agent), judges, warnings);
  if (!configLoaded.exists && [...targets, ...judges, userSimulator].some(row =>
    row?.agent && (row.configOrigin === 'inline-plan' || row.configOrigin === 'suite-check'))) {
    warnings.push({ code: 'unconfiguredRoleSelection', scope: 'plan', severity: 'warn',
      message: 'No user config loaded. Confirm inline model choices and budget before execution.' });
    reasons.add('unconfiguredRoleSelection');
  }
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
  const maxEngineInvocations = maxSubjectTurns + maxJudgeCalls + maxUserSimulatorCalls;
  const hasMultiTurn = maxSubjectTurns > subjectTrials;
  if (!cellIds.size && !options.resume) reasons.add('emptyMatrix');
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
    configLoaded, capabilityChecks,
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
    judges: await Promise.all(judges.map(j => disclose(j, 'judge', j.ref!, warnings))),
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
  for (const { agent, effectiveEndpoint, ref } of report.judges)
    if (agent && ref) gradeStage.calls.push({ role: 'grader', agent, channel: effectiveEndpoint?.channel ?? 'unknown',
      count: judgeCalls.get(ref) ?? 0 });
  const estimate = await estimateDryRun([execution, gradeStage], options.concurrency ?? plan.concurrency ?? 1, options);
  const safe = targetExtraArgs.length ? scrub(report, environmentRedactor()) : report;
  return { ...safe, estimate, humanSummary: dryRunText({ ...safe, estimate }) };
}

export async function dryRunPlan(
  file: PlanInput,
  options: RunOptions & { outputDir?: string; configLoaded?: Report['configLoaded'] } = {},
): Promise<Report> {
  const prepared = await prepareRun(file, options);
  const { plan, suites, cases, cells, targets, warnings, userSimulator } = prepared;
  const destination = options.resume ?? options.outputDir;
  const { defaultOutputRoot, warning } = await runLocation(plan, destination, options.config);
  if (warning) warnings.push(warning);
  let remaining: Awaited<ReturnType<typeof remainingTrials>> | undefined;
  let checks: Report['capabilityChecks'];
  if (options.resume) {
    ensure(typeof file === 'string', 'stdin resume');
    const root = await checkedPath(options.resume, '--resume');
    const staged = await prepareTrials(file, root, prepared, options);
    remaining = await remainingTrials(root, prepared, options, staged.jobs, true);
    checks = staged.checks;
  } else checks = await checkInjections(prepared);
  const work = cases.map((c) => {
    const matched = cells.filter(
      (cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant),
    );
    const pending = remaining?.pending.filter(job => job.c === c);
    const pendingByCell = pending && new Map<string, number>();
    if (pendingByCell && pending) for (const { job } of pending)
      pendingByCell.set(job.cellId, (pendingByCell.get(job.cellId) ?? 0) + 1);
    return { c, cells: matched, count: pending?.length ?? matched.length * plan.trials, pendingByCell, ungraded: remaining?.ungraded.get(c) };
  });
  const publicTargets = targets.map(({ endpointDigest, ...target }) => target);
  const report = await preview('run', plan, suites, work, publicTargets, options, warnings, destination, userSimulator, prepared.defaultJudgeOrigin, checks);
  return defaultOutputRoot ? { ...report, defaultOutputRoot } : report;
}

export async function dryRunRegrade(root: string, options: GradeOptions & { configLoaded?: Report['configLoaded'] } = {}): Promise<Report> {
  const { plan, suites, modified, aligned, saved } = await alignRegrade(root, options);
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
        completed.add(ref.cellId);
        count++;
      }
    }
    const cells = refs.length && !changed ? applicable.filter((cell) => completed.has(cell.id)) : applicable;
    work.push({ c, cells, count });
  }
  return preview('regrade', plan, suites, work, [], await offlinePreviewOptions(options), warnings, path.resolve(root));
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
  warnOverlap(work.targetAgents, [policy.info], alignment.warnings);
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
  return { ...report, humanSummary: dryRunText(report) };
}
