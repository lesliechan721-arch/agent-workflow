import path from 'node:path';
import fs from 'node:fs/promises';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import {
  argumentPath, digest, ensure, EvalError, json, publish, publishPrivateJson, safePath, save, segment, withCleanup,
} from '../common.js';
import { selectedCases, type Plan, type PlanOptions } from '../plan/index.js';
import type { ConfigOptions } from '../config/index.js';
import { loadPricingCache, resolvePricingCachePath } from '../pricing/index.js';
import { authIsolation } from '../drivers/auth.js';
import { bool, integer, isRecord, one, resolveAcpPreset, string } from '../validate.js';
import type { EvalAgentRef, EvalJudgeIdentity, EvalJudgingOptions, EvalWarning, JudgeRubricCheck, RegradeScope } from '../types.js';
import { loadSuites, type ResolvedCase, type ResolvedSuite } from '../suite/index.js';
import type { TrialRef } from '../runner/trial.js';
import { freezeExpected, restore, type Change } from '../runner/files.js';
import { needsWorkspaceForChecks } from '../runner/git-fixture.js';
import { sandbox, environmentRedactor } from '../runner/environment.js';
import { checkResult, commandCheck, eventCheck, fileCheck, gitStateCheck } from './mechanical.js';
import { agentBindings, clearCheckpoints, matching, verifySnapshot } from '../runner/resume.js';
import { errorCategory, optionalJson, trackProgress } from '../runner/progress.js';
import { usageBatch, type UsageRecorder } from '../metrics/usage-cache.js';
import { judgeJobs } from './workers.js';
import { credentialRisk, judge } from './judge.js';
import {
  trialStatus,
  type CheckResult,
  type Event,
  type GradedTrial,
  type Outcome,
  type TrialMeta,
} from './results.js';
import { normalizeLegacyUsage, summarizeMatrix, type CaseMetadata, type Summary, type SummaryOptions } from '../metrics/index.js';

export interface GradeOptions extends EvalJudgingOptions, Pick<PlanOptions, 'userConfig'>, Pick<ConfigOptions, 'config' | 'noConfig'> {
  suite?: string[];
  caseKeys?: readonly string[];
  gradeId?: string;
}
interface ResolvedJudge {
  readonly source: Exclude<ReturnType<typeof selectJudge>['source'], 'missing'>;
  readonly agent: EvalJudgeIdentity;
}

export interface Grade {
  scope?: RegradeScope;
  warnings?: EvalWarning[];
  judgeOverride?: EvalJudgeIdentity;
  resolvedJudges: readonly ResolvedJudge[];
  gradeId: string;
  createdAt: string;
  summary: Summary;
  cells: Record<string, Summary>;
  variants?: Record<string, Summary>;
  cellLabels?: Record<string, string>;
  trials: GradedTrial[];
  cases: (Pick<ResolvedCase, 'caseKey' | 'prompt' | 'split' | 'tags' | 'auditNotes'> & { title: string })[];
}

export function gradingCases(suites: ResolvedSuite[]): Map<string, CaseMetadata> {
  return new Map(suites.flatMap(({ suite, cases }) => cases.map(c => [c.caseKey, {
    auditNotes: c.auditNotes, explicitSkill: c.explicitSkill, checks: c.checks, targetSkill: suite.targetSkill,
  }] as const)));
}

export function materializedSkills(refs: TrialRef[]) {
  const skillsByCell = new Map<string, Set<string>>();
  for (const { cellId, subject } of refs) {
    if (skillsByCell.has(cellId) || !Array.isArray(subject?.skills)) continue;
    skillsByCell.set(cellId, new Set(subject.skills.map(dir => path.win32.basename(dir))));
  }
  return skillsByCell;
}

export function gradeMetrics(plan: Plan, caseMetadata: Map<string, CaseMetadata>, refs: TrialRef[], rows: GradedTrial[],
  options: { pricing?: SummaryOptions['pricing']; frozen?: Grade } = {}) {
  const { frozen, pricing } = options;
  const skillsByCell = materializedSkills(refs);
  return summarizeMatrix(rows, frozen?.summary.k ?? plan.trials, { plan, pricing, caseMetadata, skillsByCell }, frozen?.summary);
}

export function nonEmptyName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function resolveCellLabels(plan?: Pick<Plan, 'cells' | 'variants' | 'targets'>): Grade['cellLabels'] {
  if (!Array.isArray(plan?.cells) || !Array.isArray(plan.variants) || !Array.isArray(plan.targets)) return;
  for (const entries of [plan.variants, plan.targets])
    if (!entries.length || entries.some(entry => !nonEmptyName(entry?.id))) return;
  const labels = new Map<string, string>();
  for (const cell of plan.cells) {
    if (!nonEmptyName(cell?.id) || !nonEmptyName(cell.variant) || !nonEmptyName(cell.target)) continue;
    let label = nonEmptyName(cell.label);
    if (!label) {
      const variant = nonEmptyName(plan.variants.find(v => v.id === cell.variant)?.label);
      const target = nonEmptyName(plan.targets.find(t => t.id === cell.target)?.label);
      if (variant && target) label = `${variant} / ${target}`;
      else if (variant) label = plan.targets.length > 1 ? `${variant} / ${cell.target}` : variant;
      else if (target) label = plan.variants.length > 1 ? `${cell.variant} / ${target}` : target;
    }
    if (label) labels.set(cell.id, label);
  }
  return labels.size ? Object.fromEntries(labels) : undefined;
}

export function defaultJudge(plan: Plan, targetId?: string) {
  const judge = plan.targets.find(t => t.id === targetId)?.judge;
  if (judge) return { source: 'target', agent: judge } as const;
  if (plan.grader?.defaultJudge)
    return { source: plan.grader.defaultJudgeSource ?? 'plan', agent: plan.grader.defaultJudge } as const;
  return { source: 'missing', agent: undefined } as const;
}

export function selectJudge(check: JudgeRubricCheck, plan: Plan, override?: EvalAgentRef, targetId?: string) {
  if (override) return { source: 'cli', agent: override } as const;
  if (check.judge) return { source: 'check', agent: check.judge } as const;
  return defaultJudge(plan, targetId);
}

export const differentJudgesWarning: EvalWarning = {
  scope: 'judge', severity: 'warn', code: 'judgesDifferAcrossTargets',
  message: 'Different judges assess the same rubric across targets. Compare scores with caution.',
};

export function judgeWarnings(rows: GradedTrial[], warnings: EvalWarning[] = []): Pick<Grade, 'warnings'> {
  if (!warnings.some(w => w.code === 'unrestrictedJudgeCredentialRisk') &&
      rows.some(row => row.checks?.some(check => check.unrestricted === true))) {
    return { warnings: [...warnings, {
      scope: 'judge', severity: 'warn', code: 'unrestrictedJudgeCredentialRisk', message: credentialRisk,
    }] };
  }
  return warnings.length ? { warnings } : {};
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

function* assignedJudges(c: ResolvedCase, plan: Plan, override: EvalAgentRef | undefined, targetIds: Iterable<string>) {
  for (const targetId of targetIds) for (const check of c.checks) {
    if (check.kind !== 'judge-rubric') continue;
    const { agent } = selectJudge(check, plan, override, targetId);
    if (agent) yield agent;
  }
}

export async function assertIndependentJudges(
  c: ResolvedCase, plan: Plan, override: EvalAgentRef | undefined, targetIds: Iterable<string>,
) {
  for (const agent of new Set(assignedJudges(c, plan, override, targetIds))) {
    if (await sharedJudge(agent))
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
  const execution = normalizeLegacyUsage(meta.executionUsage);
  meta.executionUsage = execution.usage;
  meta.usageNormalized = meta.usageNormalized === true && execution.usageNormalized;
  if (meta.usage) meta.usage.userSimulator = normalizeLegacyUsage(meta.usage.userSimulator).usage;
  return { trial, meta };
}

export const incompleteFrozenRunMessage =
  'Frozen run is incomplete (missing trial-meta.json). Use --resume to finish it or --allow-partial to grade completed trials only.';

export async function readRegradeTrial(root: string, c: ResolvedCase, ref: TrialRef) {
  try {
    return await readTrialMeta(root, c, ref);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

type FrozenTrial = Awaited<ReturnType<typeof readTrialMeta>>;

export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);

function validateLiveChecks(value: unknown): asserts value is CheckResult[] {
  ensure(Array.isArray(value), 'live-checks.json');
  for (const entry of value) {
    ensure(isRecord(entry) && entry.kind === 'command' && isDigest(entry.checkDigest), 'live command result');
    string(entry.id);
    bool(entry.required);
    one('pass', 'fail', 'error', 'unscored')(entry.status);
  }
}

export async function readLiveChecks(file: string): Promise<CheckResult[]> {
  try {
    const live = await json(file);
    validateLiveChecks(live);
    return live;
  } catch {
    throw new EvalError('invalidArguments', 'Cannot read valid live-checks.json. Restore the frozen results or rerun the trial.', 2);
  }
}

async function gradeTrial(
  root: string,
  expected: string,
  c: ResolvedCase,
  ref: TrialRef,
  { trial, meta }: FrozenTrial,
  plan: Plan,
  opts: GradeOptions & { bindingKeys: ReadonlyMap<string, string>; allows: JudgePermission; record?: UsageRecorder; noteCleanupFailure: () => void },
  redact: (text: string) => string,
): Promise<GradedTrial> {
  const { caseKey, cellId, attempt, trialPath } = ref;
  const checks: CheckResult[] = [];
  function addCheck(check: CheckResult) {
    if (check.code === 'processCleanupUnconfirmed') opts.noteCleanupFailure();
    checks.push(check);
  }
  const base = { caseKey, cellId, attempt, trialPath, meta, checks, gradingDigest: c.gradingDigest };
  if (meta.status !== 'completed')
    return { ...base, status: 'error', code: meta.diagnostics[0] ?? 'executionFailed' };
  const cell = plan.cells.find(cell => cell.id === cellId)!;
  if (strictJudging(plan, [cell], opts))
    await assertIndependentJudges(c, plan, opts.judge, [cell.target]);
  const live = await readLiveChecks(await safePath(trial, 'live-checks.json'));
  const events: Event[] = (await fs.readFile(await safePath(trial, 'trajectory.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const box = await sandbox(root);
  let workspaceError: Outcome | undefined;
  function fixtureFailure(error: unknown): Outcome | undefined {
    // A short-circuited judge may never consume this workspace error.
    const cleanup = error instanceof ProviderProcessCleanupError;
    if (cleanup) opts.noteCleanupFailure();
    if (opts.signal?.aborted) throw error;
    if (cleanup)
      return { status: 'error', code: 'processCleanupUnconfirmed', diagnostic: redact(error.message) };
    if (error instanceof EvalError && error.code === 'gitFixtureInitFailed')
      return { status: 'error', code: error.code, diagnostic: redact(error.message) };
  }
  return withCleanup(box.dispose, async () => {
    const gitState = c.checks.some(x => x.kind === 'git-state')
      ? await json(await safePath(trial, 'git-state.json')).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
          return undefined;
        })
      : undefined;
    // Pure Git and diff checks can be regraded without a Git executable or replaying any commits.
    const needsWorkspace = !c.workspace?.git || needsWorkspaceForChecks(c.checks);
    let changes: Change[] | undefined;
    if (needsWorkspace) {
      try {
        changes = await restore(root, trial, box, c, ref.subject, opts.signal);
      } catch (error) {
        workspaceError = fixtureFailure(error);
        if (!workspaceError) throw error;
      }
    }
    changes ??= await json<Change[]>(await safePath(trial, 'workspace-diff.json'));
    for (const x of c.checks) {
      opts.signal?.throwIfAborted();
      if (x.kind === 'judge-rubric') continue;
      let result: Outcome;
      try {
        if (x.kind === 'git-state') result = gitStateCheck(x, gitState);
        else if (x.kind === 'command') {
          if (x.runOnFrozenSnapshot) {
            const replay = await sandbox(root);
            result = await withCleanup(replay.dispose, async () => {
              await restore(root, trial, replay, c, ref.subject, opts.signal);
              return commandCheck(
                x,
                { cwd: replay.cwd, env: replay.env, signal: opts.signal },
                c.timeoutMs,
              );
            }, outcome => outcome.code === 'processCleanupUnconfirmed');
          } else {
            result = live.find((item) => item.id === x.id && item.checkDigest === digest(x)) ?? {
              status: 'unscored',
              code: 'liveCheckModifiedCannotReplay',
            };
          }
        } else if (x.kind === 'trigger-loaded' || x.kind === 'tool-trace')
          result = eventCheck(x, events, meta);
        else if (workspaceError && x.kind !== 'file-diff-scope') result = workspaceError;
        else result = await fileCheck(x, box.cwd, path.join(expected, 'expected-files', c.caseDir), changes);
      } catch (error) {
        result = fixtureFailure(error) ?? { status: 'error', code: 'mechanicalCheckFailed' };
      }
      addCheck(checkResult(x, result));
    }
    const skip =
      c.gradingPolicy?.shortCircuitOnRequiredMechanicalFailure !== false &&
      checks.some((x) => x.required && x.status === 'fail');
    for (const x of c.checks)
      if (x.kind === 'judge-rubric') {
        opts.signal?.throwIfAborted();
        if (skip) {
          addCheck(checkResult(x, { status: 'skipped-short-circuit' }));
          continue;
        }
        const { agent } = selectJudge(x, plan, opts.judge, cell.target);
        const outcome = workspaceError ?? await judge(x, agent, {
          root,
          trial,
          work: box.cwd,
          checks,
          events,
          timeoutMs: c.timeoutMs,
          signal: opts.signal, record: opts.record,
          allow: opts.allows(caseKey, x.id, cell.target),
        });
        addCheck({
          ...checkResult(x, outcome),
          ...(agent && {
            resolvedJudge: judgeIdentity(agent, redact),
            resolvedJudgeBindingKey: opts.bindingKeys.get(digest(agent)),
          }),
        });
      }
    return { ...base, status: trialStatus(checks) };
  }, row => workspaceError?.code === 'processCleanupUnconfirmed' ||
    row.checks.some(check => check.code === 'processCleanupUnconfirmed'));
}

function regradeCases(baseCases: ResolvedCase[], keys?: readonly string[]): ResolvedCase[] {
  if (keys === undefined) return baseCases;
  const available = new Set(baseCases.map(c => c.caseKey));
  const requested = new Set(keys);
  const invalid = [...requested].filter(key => !/^[^:]+::[^:]+$/u.test(key) || !available.has(key));
  if (!requested.size || invalid.length)
    throw new EvalError('invalidArguments',
      'Use full suiteId::caseId keys matching the frozen plan filter. Invalid or unmatched --case keys: ' +
      JSON.stringify(invalid), 2);
  return baseCases.filter(c => requested.has(c.caseKey));
}

export async function alignFrozenTrials(runDir: string, opts: GradeOptions) {
  const root = await argumentPath(runDir, 'run directory', 'directory');
  const gradeId = segment(opts.resume ?? opts.gradeId ?? 'grade-' + Date.now());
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
  const baseCases = selectedCases(suites, plan.filter);
  const cases = regradeCases(baseCases, opts.caseKeys);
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
  const jobs = aligned.flatMap<{ c: ResolvedCase; cellId: string; ref?: TrialRef }>(({ c, refs, applicable, missing }) =>
    missing
      ? applicable.map(cell => ({ c, cellId: cell.id }))
      : refs.map(ref => ({ c, cellId: ref.cellId, ref })));
  const dir = await safePath(root, 'grades/' + gradeId);
  let scope: RegradeScope | undefined;
  if (opts.caseKeys !== undefined || opts.suite) {
    // A selected case may have no applicable trial. Count coverage separately from selection and additions.
    const totalRunCaseCount = new Set(index.map(ref => ref.caseKey)).size;
    const coveredRunCaseCount = aligned.filter(row => row.refs.length).length;
    const addedCaseCount = aligned.filter(row => row.missing && row.applicable.length).length;
    const subset = coveredRunCaseCount < totalRunCaseCount;
    if (opts.caseKeys !== undefined || subset || addedCaseCount) scope = {
      kind: addedCaseCount ? 'updated' : subset ? 'subset' : 'full',
      selectedCaseKeys: cases.map(c => c.caseKey), selectedCaseCount: cases.length,
      coveredRunCaseCount, totalRunCaseCount, addedCaseCount,
    };
  }
  return { root, gradeId, dir, plan, suites, cases, modified, aligned, jobs, index, scope, old };
}

type Aligned = Awaited<ReturnType<typeof alignFrozenTrials>>;
export type JudgePermission = (caseKey: string, checkId: string, targetId: string) => boolean;

export async function alignRegrade(runDir: string, opts: GradeOptions) {
  const work = await alignFrozenTrials(runDir, opts);
  const { gradeId, dir, jobs } = work;
  const { allows, snapshot } = await gradeSnapshot(work, opts);
  const bindingKeys = new Map(snapshot.judges.map(j => [j.identity, judgeBindingKey(j)]));
  const saved = new Map<TrialRef | number, GradedTrial>();
  if (opts.resume) {
    await verifySnapshot(dir, 'grade.snapshot.json', snapshot);
    const previous = await optionalJson<Grade>(dir, 'grade.json');
    if (previous) matching(previous.gradeId === gradeId && previous.trials.length === jobs.length);
    for (const [index, { c, cellId, ref }] of jobs.entries()) {
      const old = await optionalJson<GradedTrial>(dir, '.items/' + index + '.json') ?? previous?.trials[index];
      if (!old) continue;
      matching(old.caseKey === c.caseKey && old.cellId === cellId && old.attempt === (ref?.attempt ?? null) &&
        old.gradingDigest === c.gradingDigest && old.trialPath === ref?.trialPath &&
        ['passed', 'failed', 'error', 'unscored'].includes(old.status) && Array.isArray(old.checks));
      if (old.meta?.status === 'error') matching(old.status === 'error');
      if (old.meta?.status === 'completed') matching(old.status === trialStatus(old.checks));
      if (!opts.retryErrors || old.status !== 'error') saved.set(ref ?? index, old);
    }
  }
  return { ...work, saved, allows, snapshot, bindingKeys };
}

export function judgeBindingKey({ identity, endpointDigest }: { identity: string; endpointDigest: string }) {
  return digest({ identity, endpointDigest });
}

export async function judgeBindings(
  cases: Iterable<ResolvedCase>, plan: Plan, override?: EvalAgentRef,
  activeTargetIds?: ReadonlyMap<ResolvedCase, Set<string>>,
) {
  const agents = new Set(override ? [override] : []);
  for (const c of cases) {
    const ids = activeTargetIds ? activeTargetIds.get(c) ?? [] : new Set(plan.cells
      .filter(cell => !c.applicableVariants || c.applicableVariants.includes(cell.variant))
      .map(cell => cell.target));
    for (const agent of assignedJudges(c, plan, override, ids)) agents.add(agent);
  }
  return agentBindings([...agents]);
}

// Only the run fingerprint can attest to the old endpoint. Never resolve it against today's host.
async function frozenJudgeEndpoints(root: string) {
  const fingerprint = await optionalJson<unknown>(root, 'run.fingerprint.json').catch(() => undefined);
  const endpoints = new Map<string, string | undefined>();
  if (isRecord(fingerprint) && fingerprint.allowUnrestrictedJudge === true && Array.isArray(fingerprint.judges)) {
    if (typeof fingerprint.gradeId === 'string') {
      try {
        const initial = await optionalJson<unknown>(root, 'grades/' + segment(fingerprint.gradeId) + '/grade.snapshot.json');
        if (isRecord(initial) && initial.allowUnrestrictedJudge === false &&
            (typeof initial.unrestrictedJudgeAssignments !== 'string' ||
              !/^sha256:[0-9a-f]{64}$/.test(initial.unrestrictedJudgeAssignments))) {
          return endpoints;
        }
      } catch {
        return endpoints;
      }
    }
    for (const row of fingerprint.judges) {
      if (!isRecord(row)) continue;
      const { identity, effectiveEndpoint, endpointDigest } = row;
      if (typeof identity !== 'string') continue;
      // agentBindings emits one entry per identity. Duplicates cannot prove a unique binding.
      endpoints.set(identity, !endpoints.has(identity) && isRecord(effectiveEndpoint) && typeof endpointDigest === 'string'
        ? endpointDigest : undefined);
    }
  }
  return endpoints;
}

function canInheritUnrestrictedJudge(
  plan: Plan, original: ResolvedCase | undefined, targetId: string, check: JudgeRubricCheck,
  current: EvalAgentRef, frozen: ReadonlyMap<string, string | undefined>, endpoints: ReadonlyMap<string, string>,
) {
  const previous = original?.checks.find(x => x.id === check.id);
  if (previous?.kind !== 'judge-rubric' || previous.mode === 'readonly-agent') return false;
  const { agent } = selectJudge(previous, plan, plan.grader?.judgeOverride, targetId);
  if (!agent) return false;
  const identity = digest(agent);
  const endpoint = frozen.get(identity);
  return !!endpoint && identity === digest(current) && endpoint === endpoints.get(identity);
}

async function gradeSnapshot(work: Aligned, opts: GradeOptions) {
  const { plan, cases, jobs } = work;
  // Bind the entire aligned set, including checkpoints that a resume will reuse.
  const active = new Map<ResolvedCase, Set<string>>();
  for (const { c, cellId, ref } of jobs) {
    if (!ref || work.modified.has(c.caseKey)) continue;
    const ids = active.get(c) ?? new Set<string>();
    ids.add(plan.cells.find(cell => cell.id === cellId)!.target);
    active.set(c, ids);
  }
  const judges = await judgeBindings(cases, plan, opts.judge, active);
  const endpoints = new Map(judges.map(j => [j.identity, j.endpointDigest]));
  const frozen = opts.allowUnrestrictedJudge === undefined && plan.grader?.allowUnrestrictedJudge === true
    ? await frozenJudgeEndpoints(work.root) : undefined;
  const grants = new Set<string>();
  const key = (caseKey: string, checkId: string, targetId: string) => JSON.stringify([caseKey, checkId, targetId]);
  let denied = false;
  for (const [c, targets] of active) for (const target of targets) for (const check of c.checks) {
    if (check.kind !== 'judge-rubric') continue;
    const { agent } = selectJudge(check, plan, opts.judge, target);
    if (!agent) continue;
    const allowed = opts.allowUnrestrictedJudge ?? (frozen && canInheritUnrestrictedJudge(
      plan, work.old.get(c.caseKey), target, check, agent, frozen, endpoints));
    if (allowed) grants.add(key(c.caseKey, check.id, target));
    else denied = true;
  }
  const allows: JudgePermission = (caseKey, checkId, target) =>
    opts.allowUnrestrictedJudge ?? grants.has(key(caseKey, checkId, target));
  const snapshot = {
    total: jobs.length, gradeId: work.gradeId, plan: digest(plan),
    suite: digest(work.suites), override: !!opts.suite,
    ...(opts.caseKeys !== undefined && { caseKeys: cases.map(c => c.caseKey) }),
    trials: digest(jobs.map(job => [job.c.caseKey, job.cellId, job.ref ?? null])),
    judges,
    allowPartial: !!opts.allowPartial, strictIsolation: !!opts.strictIsolation,
    allowUnrestrictedJudge: opts.allowUnrestrictedJudge ?? (!denied && grants.size > 0),
    ...(denied && grants.size > 0 && { unrestrictedJudgeAssignments: digest([...grants]) }),
    concurrency: opts.concurrency ?? plan.concurrency ?? 1,
  };
  return { snapshot, allows };
}

export function sameExecution(previous: TrialMeta | undefined, current: TrialMeta | undefined) {
  return previous && current ? digest(previous) === digest(current) : previous === current;
}

export async function regrade(runDir: string, opts: GradeOptions = {}): Promise<Grade> {
  const work = await alignRegrade(runDir, opts);
  const { root, gradeId, dir, plan, suites, cases, modified, jobs } = work;
  if (!jobs.length) throw new EvalError('emptyMatrix', 'No trials match the regrade selection.', 2);
  const concurrency = opts.concurrency ?? plan.concurrency ?? 1;
  integer()(concurrency);
  if (modified.size && !opts.allowPartial)
    throw new EvalError('caseExecutionModified', [...modified].join(', '));
  const rows = new Array<GradedTrial>(jobs.length);
  const pending: { index: number; frozen?: FrozenTrial }[] = [];
  for (const [index, { c, cellId, ref }] of jobs.entries()) {
    opts.signal?.throwIfAborted();
    const changed = modified.has(c.caseKey);
    const frozen = ref && !changed ? await readRegradeTrial(root, c, ref) : null;
    if (ref && !changed && !frozen && !opts.allowPartial)
      throw new EvalError('incompleteFrozenRun', incompleteFrozenRunMessage, 1);
    const old = work.saved.get(ref ?? index);
    // A resumed run may have filled a missing trial or replaced an execution error.
    if (old && sameExecution(old.meta, frozen?.meta)) {
      rows[index] = old;
      continue;
    }
    if (!frozen) rows[index] = {
      caseKey: c.caseKey, cellId, attempt: ref?.attempt ?? null,
      ...(ref && { trialPath: ref.trialPath }),
      gradingDigest: c.gradingDigest, status: 'unscored',
      code: changed ? 'caseExecutionModified' : 'missingFrozenTrial', checks: [],
    };
    pending.push({ index, frozen: frozen ?? undefined });
  }
  const cache = await resolvePricingCachePath(opts).then(loadPricingCache).catch(() => null);
  const redact = environmentRedactor();
  if (!opts.resume) await publish(dir, async stage => {
    await save(path.join(stage, 'grade.snapshot.json'), work.snapshot);
    if (opts.suite) {
      await save(path.join(stage, 'suites.snapshot.json'), suites);
      for (const [i, s] of suites.entries())
        for (const c of s.cases) await freezeExpected(stage, path.dirname(opts.suite[i]), c);
    }
  }, opts.signal);
  const items = await safePath(dir, '.items');
  const grade = await trackProgress(dir, 'regrade', opts.signal, async (progress, noteCleanupFailure) => {
    const samples = usageBatch(opts);
    await withCleanup(samples.flush, () => judgeJobs(pending, concurrency, opts.signal, async ({ index, frozen }, signal) => {
      const start = Date.now();
      const { c, ref } = jobs[index];
      if (frozen && ref) rows[index] = await gradeTrial(
        root, opts.suite ? dir : root, c, ref, frozen, plan, { ...opts, allows: work.allows, bindingKeys: work.bindingKeys, signal, record: samples.record, noteCleanupFailure }, redact);
      const row = rows[index];
      signal.throwIfAborted();
      await publishPrivateJson(await safePath(items, index + '.json'), row);
      const code = row.code ?? row.checks.find(x => x.status === 'error')?.code;
      await progress.append({
        phase: 'grade', key: String(index), durationMs: Date.now() - start,
        ...(row.status === 'error' ? { status: 'error', code: errorCategory([code ?? 'gradeFailed']) } :
          { status: row.status === 'unscored' ? 'skipped' : 'completed', outcome: row.status, code }),
      });
    }));
    const judges = new Map<string, ResolvedJudge>();
    const firstJudge = new Map<JudgeRubricCheck, string>();
    let differ = false;
    for (const [index, row] of rows.entries()) for (const result of row.checks) {
      if (!result.resolvedJudge) continue;
      const check = jobs[index].c.checks.find(x => x.id === result.id);
      if (check?.kind !== 'judge-rubric') continue;
      const target = plan.cells.find(cell => cell.id === row.cellId)!.target;
      const { source, agent } = selectJudge(check, plan, opts.judge, target);
      if (!agent) continue;
      const key = digest(agent);
      if (firstJudge.has(check)) differ ||= firstJudge.get(check) !== key;
      else firstJudge.set(check, key);
      const resolved = { source, agent: result.resolvedJudge };
      judges.set(JSON.stringify(resolved), resolved);
    }
    const grading = {
      ...(work.scope && { scope: work.scope }),
      ...judgeWarnings(rows, differ ? [differentJudgesWarning] : []),
      ...(opts.judge ? { judgeOverride: judgeIdentity(opts.judge, redact) } : {}),
      resolvedJudges: [...judges.values()],
    };
    const metrics = gradeMetrics(plan, gradingCases(suites), work.index, rows, {
      pricing: { cache, overrides: opts.userConfig?.pricingOverrides },
    });
    const cellLabels = resolveCellLabels(plan);
    const grade: Grade = {
      gradeId,
      ...grading,
      createdAt: new Date().toISOString(),
      ...metrics,
      ...(cellLabels && { cellLabels }),
      trials: rows,
      cases: cases
        .filter((c) => rows.some((r) => r.caseKey === c.caseKey))
        .map((c) => ({
          caseKey: c.caseKey,
          title: c.title ?? c.id,
          prompt: c.prompt,
          split: c.split,
          tags: c.tags,
          ...(c.auditNotes && { auditNotes: c.auditNotes }),
        })),
    };
    opts.signal?.throwIfAborted();
    await publishPrivateJson(path.join(dir, 'summary.json'), { gradeId, ...grading, ...grade.summary, cells: grade.cells });
    await publishPrivateJson(path.join(dir, 'grade.json'), grade);
    return grade;
  }, opts.resume ? pending.map(({ index }) => String(index)) : undefined);
  await clearCheckpoints(items, jobs.map((_, index) => index + '.json'));
  return grade;
}
