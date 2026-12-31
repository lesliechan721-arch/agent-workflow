import fs from 'node:fs/promises';
import os from 'node:os';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { argumentPath, createOrdinaryTempDir, digest, ensure, EvalError, isPathInside, safePath, segment, withCleanup } from '../common.js';
import { sessionEndpoint } from '../drivers/auth.js';
import {
  isDigest, judgeBindingKey, judgeIdentity, readLiveChecks, readRegradeTrial, sameExecution, selectJudge, type Grade,
} from '../grader/index.js';
import { trialStatus, type CheckResult, type GradedTrial, type TrialMeta } from '../grader/results.js';
import { materialize } from '../materialize/index.js';
import { parsePlan, selectedCases, type Plan, type PlanInput, type PlanOptions } from '../plan/index.js';
import { environmentRedactor } from '../runner/environment.js';
import { prepareRun } from '../runner/index.js';
import { optionalJson } from '../runner/progress.js';
import type { TrialRef } from '../runner/trial.js';
import { caseDirectory, checkIdentities, type ResolvedCase, type ResolvedSuite } from '../suite/index.js';
import type {
  IsolationLevel, ReconcileGradeSource, ReconcileReport, ReconcileResultCounts,
  ReconcileRow, ReconcileSourceJudgeBinding,
} from '../types.js';
import { bool, integer, one, shape, string, unique } from '../validate.js';

export interface ReconcileOptions extends PlanOptions {
  gradeId?: string;
  strictIsolation?: boolean;
  signal?: AbortSignal;
}

type Drift = NonNullable<ReconcileRow['drifted']>[number];
type Binding = { identity: string; endpointDigest: string };
type Endpoint = { isolation: IsolationLevel; endpointDigest: string };
interface Fingerprint {
  gradeId: string;
  targets: (Endpoint & { id: string })[];
  simulator?: Endpoint;
  judges?: Binding[];
}
interface GradeSnapshot {
  gradeId: string;
  override: boolean;
  judges?: Binding[];
}
interface Source {
  runDir: string;
  gradeId: string;
  scopeKind?: ReconcileGradeSource['scopeKind'];
  time: number;
}
interface Scored {
  source: Source;
  status: GradedTrial['status'];
  judges: { id: string; binding: ReconcileSourceJudgeBinding }[];
}
interface Cell {
  c: ResolvedCase;
  cellId: string;
  target: string;
  subject: string;
  indexed: number;
  drift: Set<Drift>;
  regradable: number;
  matches: Scored[];
}
interface Attempt {
  ref: TrialRef;
  meta?: TrialMeta;
  cell?: Cell;
  eligible: boolean;
  latest?: Scored;
}

const pair = (caseKey: string, cellId: string) => JSON.stringify([caseKey, cellId]);
const trialKey = ({ caseKey, cellId, attempt }: TrialRef | GradedTrial) => JSON.stringify([caseKey, cellId, attempt]);

async function required<T>(root: string, name: string) {
  const data = await optionalJson<T>(root, name);
  ensure(data != null, 'frozen ' + name + '. Restore the snapshot or select another run.');
  return data;
}

function executionTarget(plan: Plan, targetId: string, endpoint: Endpoint, actualIsolation = endpoint.isolation) {
  const target = plan.targets.find(t => t.id === targetId);
  ensure(target && isDigest(endpoint?.endpointDigest), 'frozen target binding');
  one('strict', 'project-only', 'host-shared')(endpoint.isolation);
  return digest([target.agent, target.materializationPlatform, target.isolation ?? 'default',
    endpoint.isolation, actualIsolation, endpoint.endpointDigest]);
}

async function currentMatrix(file: PlanInput, options: ReconcileOptions, roots: ReadonlySet<string>) {
  // prepareRun stops at preparePlan + static host inspection. Trial preparation would run setup commands.
  const { plan, cells, cases, targets, userSimulator } = await prepareRun(file, options);
  ensure(cells.length, 'empty matrix');
  const tmp = await fs.realpath(os.tmpdir());
  for (const root of roots) ensure(!isPathInside(root, tmp), 'temporary directory inside frozen run');
  const stage = await createOrdinaryTempDir(tmp, 'eval-reconcile-');
  const subjects = await withCleanup(() => fs.rm(stage, { recursive: true, force: true }),
    () => materialize(stage, stage, { ...plan, cells }, options.signal));
  const simulator = userSimulator?.agent && digest([userSimulator.agent, userSimulator.isolation,
    (await sessionEndpoint(userSimulator.agent)).endpointDigest]);
  const matrix = new Map<string, Cell>();
  for (const c of cases) for (const cell of cells) {
    if (c.applicableVariants && !c.applicableVariants.includes(cell.variant)) continue;
    const target = targets.find(t => t.id === cell.target)!;
    matrix.set(pair(c.caseKey, cell.id), {
      c, cellId: cell.id, subject: subjects.get(cell.id)!.materializationDigest,
      target: executionTarget(plan, cell.target, { isolation: target.isolation.level, endpointDigest: target.endpointDigest }),
      indexed: 0, drift: new Set(), regradable: 0, matches: [],
    });
  }
  return { matrix, simulator, requiredTrials: plan.trials };
}

type Current = Awaited<ReturnType<typeof currentMatrix>>;

async function evidenceFile(trial: string, name: string) {
  const file = await safePath(trial, name);
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return stat?.isFile() ? file : undefined;
}

async function checkEvidence(trial: string | undefined, c: ResolvedCase, drift: Set<Drift>) {
  const files = new Set(['trajectory.jsonl', 'workspace-diff.json']);
  for (const check of c.checks) {
    if (check.kind !== 'judge-rubric') continue;
    if (check.evidence.includes('final-output')) files.add('final-output.md');
    if (check.evidence.includes('workspace-diff')) files.add('workspace-diff.patch');
  }
  if (trial) {
    for (const name of files) if (!await evidenceFile(trial, name)) drift.add('incompleteRun');
  }
  const live = trial && await evidenceFile(trial, 'live-checks.json');
  if (!live) drift.add('incompleteRun');
  const saved = live ? await readLiveChecks(live) : [];
  for (const check of c.checks) {
    if (check.kind !== 'command' || check.runOnFrozenSnapshot) continue;
    if (!saved.some(item => item.id === check.id && item.checkDigest === digest(check))) drift.add('liveCheck');
  }
}

async function indexRun(root: string, current: Current) {
  const plan = await required<Plan>(root, 'plan.snapshot.json');
  const { targetResolutionSource, resolvedTargetTier, grader, ...base } = plan;
  const { judgeOverride, defaultJudgeSource, ...grading } = grader ?? {};
  ensure(Array.isArray(plan.cells) && Array.isArray(plan.targets), 'plan.snapshot.json');
  parsePlan({ ...base, grader: grading }, { judgeOverride });
  const fingerprint = await required<Fingerprint>(root, 'run.fingerprint.json');
  segment(fingerprint.gradeId);
  ensure(Array.isArray(fingerprint.targets), 'run.fingerprint.json targets');
  unique(fingerprint.targets.map(t => t.id));
  const suites = await required<ResolvedSuite[]>(root, 'suites.snapshot.json');
  const cases = selectedCases(suites, plan.filter);
  checkIdentities(cases);
  const original = new Map(cases.map(c => [c.caseKey, c]));
  const refs = await required<TrialRef[]>(root, 'trials.json');
  ensure(Array.isArray(refs) && refs.length, 'trials.json');
  const attempts = new Map<string, Attempt>();
  const redact = environmentRedactor();
  for (const ref of refs) {
    integer()(ref.attempt);
    const key = trialKey(ref);
    const c = original.get(ref.caseKey);
    const frozenCell = plan.cells.find(x => x.id === ref.cellId);
    ensure(c && frozenCell && (!c.applicableVariants || c.applicableVariants.includes(frozenCell.variant)) &&
      !attempts.has(key) && ref.attempt <= plan.trials && isDigest(ref.subject?.materializationDigest) &&
      isDigest(c.caseExecutionDigest) && isDigest(c.gradingDigest), 'frozen trial index');
    const [suiteId, id] = c.caseKey.split('::');
    ensure(c.caseDir === caseDirectory(suiteId, id) &&
      ref.trialPath === ['trials', c.caseDir, ref.cellId, 'attempt-' + ref.attempt].join('/'), 'trial path');
    const endpoint = fingerprint.targets.find(t => t.id === frozenCell.target);
    ensure(endpoint, 'run.fingerprint.json target');
    const frozen = await readRegradeTrial(root, c, ref);
    const meta = frozen?.meta;
    if (meta) {
      one('strict', 'project-only', 'host-shared')(meta.isolation);
      const { agent } = plan.targets.find(t => t.id === frozenCell.target)!;
      ensure((meta.status === 'completed' || meta.status === 'error') && meta.driverId === agent.driver &&
        meta.requestedModel === (agent.model ? redact(agent.model) : null) &&
        (meta.requestedEffort ?? null) === (agent.effort ?? null) &&
        Number.isFinite(Date.parse(meta.timing?.startedAt)) && Number.isFinite(meta.timing.durationMs) &&
        typeof meta.cleanupConfirmed === 'boolean' && Array.isArray(meta.diagnostics), 'trial-meta.json');
    }
    const target = executionTarget(plan, frozenCell.target, endpoint, meta?.isolation);
    const cell = current.matrix.get(pair(ref.caseKey, ref.cellId));
    const attempt: Attempt = { ref, meta, cell, eligible: false };
    attempts.set(key, attempt);
    if (!cell) continue;
    cell.indexed++;
    const drift = new Set<Drift>();
    if (cell.c.caseExecutionDigest !== c.caseExecutionDigest) drift.add('caseExecution');
    if (cell.subject !== ref.subject.materializationDigest) drift.add('subject');
    if (target !== cell.target) drift.add('targetConfig');
    if (cell.c.interaction?.mode === 'simulated-user') {
      const sim = fingerprint.simulator;
      if (!sim || !plan.userSimulator || current.simulator !== digest([plan.userSimulator, sim.isolation, sim.endpointDigest]))
        drift.add('targetConfig');
    }
    if (!frozen || meta?.status !== 'completed' || !meta.cleanupConfirmed) drift.add('incompleteRun');
    await checkEvidence(frozen?.trial, cell.c, drift);
    attempt.eligible = !drift.size;
    for (const reason of drift) cell.drift.add(reason);
  }
  return { plan, fingerprint, original, attempts };
}

type Run = Awaited<ReturnType<typeof indexRun>>;

const publicIdentity = shape({
  driver: one('codex', 'pi', 'claude', 'acp'), 'acpPreset?': string, 'model?': string, 'effort?': string, 'customCommand?': bool,
});

// Never resolve an archived agent against today's environment. An override has only a public identity
// in grade.json, but gradeSnapshot binds exactly one agent when --judge is supplied.
function judgeEvidence(run: Run, grade: Grade, snapshot: GradeSnapshot | undefined, suites?: ResolvedSuite[]) {
  const initial = run.fingerprint.gradeId === grade.gradeId;
  const original = !suites && (snapshot ? snapshot.override === false : initial);
  const cases = suites ? new Map(suites.flatMap(s => s.cases.map(c => [c.caseKey, c] as const))) :
    original ? run.original : undefined;
  const bindings = snapshot?.judges ?? (initial && original ? run.fingerprint.judges : undefined);
  const redact = environmentRedactor();
  function resolve(row: GradedTrial, result: CheckResult): ReconcileSourceJudgeBinding {
    const identity = result.resolvedJudge;
    if (!identity) return { kind: 'unknown' };
    const unknown = { kind: 'unknown', identity } as const;
    const stored = result.resolvedJudgeBindingKey;
    const c = cases?.get(row.caseKey);
    const check = c?.checks.find(x => x.id === result.id);
    if (!c || c.gradingDigest !== row.gradingDigest || check?.kind !== 'judge-rubric' ||
      digest(check) !== result.checkDigest) return unknown;
    let candidates = bindings;
    if (grade.judgeOverride) {
      if (digest(grade.judgeOverride) !== digest(identity)) return unknown;
      if (!snapshot?.judges && !run.plan.grader?.judgeOverride) candidates = undefined;
    } else {
      const cell = run.plan.cells.find(x => x.id === row.cellId)!;
      const { agent } = selectJudge(check, run.plan, undefined, cell.target);
      if (!agent || digest(judgeIdentity(agent, redact)) !== digest(identity)) return unknown;
      candidates = bindings?.filter(b => b.identity === digest(agent));
    }
    if (candidates === undefined) return stored ? { kind: 'bound', bindingKey: stored, identity } : unknown;
    const [binding] = candidates;
    if (candidates.length !== 1 || !isDigest(binding?.identity) || !isDigest(binding.endpointDigest)) return unknown;
    const bindingKey = judgeBindingKey(binding);
    if (stored && bindingKey !== stored) return unknown;
    return { kind: 'bound', bindingKey, identity };
  }
  return (row: GradedTrial) => row.checks
    .filter(x => x.kind === 'judge-rubric' && x.status !== 'skipped-short-circuit')
    .map(x => ({ id: x.id, binding: resolve(row, x) }));
}

function validateResult(row: GradedTrial) {
  ensure(isDigest(row.gradingDigest) && Array.isArray(row.checks) &&
    ['passed', 'failed', 'error', 'unscored'].includes(row.status), 'grade trial');
  if (!row.meta) {
    ensure(row.status === 'unscored' && !row.checks.length, 'grade placeholder');
    return;
  }
  ensure(row.meta.caseKey === row.caseKey && row.meta.cellId === row.cellId && row.meta.attempt === row.attempt &&
    (row.meta.status === 'completed' ? row.checks.length : row.meta.status === 'error' && row.status === 'error'),
    'grade trial metadata');
  const mechanicalFailure = row.checks.some(x => x.kind !== 'judge-rubric' && x.required && x.status === 'fail');
  unique(row.checks.map(x => x.id));
  for (const check of row.checks) {
    string(check.id);
    string(check.kind);
    bool(check.required);
    one('pass', 'fail', 'error', 'unscored', 'skipped-short-circuit')(check.status);
    ensure(isDigest(check.checkDigest), 'check digest');
    if (check.status === 'skipped-short-circuit')
      ensure(mechanicalFailure && check.kind === 'judge-rubric', 'mechanical short circuit');
    if (check.resolvedJudge !== undefined) publicIdentity(check.resolvedJudge);
    if (check.resolvedJudgeBindingKey !== undefined) ensure(isDigest(check.resolvedJudgeBindingKey), 'judge binding key');
  }
  if (row.meta.status === 'completed') ensure(row.status === trialStatus(row.checks), 'grade trial status');
}

async function* readGrades(root: string, gradeId?: string) {
  const dir = await safePath(root, 'grades');
  const ids = gradeId !== undefined ? [segment(gradeId)] :
    (await readDirectoryEntries(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })).flatMap(entry => {
      ensure(entry.isDirectory(), 'grade directory');
      return entry.name.startsWith('.stage-') ? [] : [segment(entry.name)];
    });
  for (const id of ids) {
    const grade = await optionalJson<Grade>(dir, id + '/grade.json');
    if (grade === undefined) continue; // Unpublished grades have no result yet.
    ensure(grade?.gradeId === id && typeof grade.createdAt === 'string' && Number.isFinite(Date.parse(grade.createdAt)) &&
      Array.isArray(grade.trials) && grade.trials.length, 'grade.json');
    if (grade.scope !== undefined) one('full', 'subset', 'updated')(grade.scope.kind);
    yield grade;
  }
}

async function mergeGrade(root: string, run: Run, grade: Grade) {
  const { gradeId } = grade;
  const dir = await safePath(root, 'grades/' + gradeId);
  const snapshot = await optionalJson<GradeSnapshot>(dir, 'grade.snapshot.json');
  ensure(snapshot === undefined || snapshot?.gradeId === gradeId, 'grade snapshot identity');
  const evidence = judgeEvidence(run, grade, snapshot, await optionalJson<ResolvedSuite[]>(dir, 'suites.snapshot.json'));
  const source: Source = { runDir: root, gradeId, time: Date.parse(grade.createdAt), scopeKind: grade.scope?.kind };
  const seen = new Set<string>();
  for (const row of grade.trials) {
    validateResult(row);
    if (row.attempt === null) {
      ensure((!grade.scope || grade.scope.kind === 'updated') && !row.meta && row.status === 'unscored', 'added case');
      continue;
    }
    const key = trialKey(row);
    const attempt = run.attempts.get(key);
    ensure(attempt && !seen.has(key) && row.trialPath === attempt.ref.trialPath, 'grade trial identity');
    seen.add(key);
    // Exclude placeholders and replaced executions before ranking, even with an identical grading digest.
    if (!row.meta || attempt.meta?.status !== 'completed' || !sameExecution(row.meta, attempt.meta) ||
      row.gradingDigest !== attempt.cell?.c.gradingDigest) continue;
    const { checks } = attempt.cell.c;
    ensure(row.checks.length === checks.length && checks.every(check =>
      row.checks.some(x => x.id === check.id && x.kind === check.kind &&
        x.required === (check.required ?? true) && x.checkDigest === digest(check))), 'grade check evidence');
    const previous = attempt.latest?.source;
    if (previous && (previous.time > source.time ||
      (previous.time === source.time && previous.gradeId < gradeId))) continue;
    attempt.latest = { source, status: row.status, judges: evidence(row) };
  }
}

function result(scores: Scored[]): ReconcileResultCounts {
  const counts = { passed: 0, failed: 0, unscoredCount: 0, errorCount: 0 };
  for (const { status } of scores)
    counts[status === 'error' ? 'errorCount' : status === 'unscored' ? 'unscoredCount' : status]++;
  return counts;
}

function reportCell(cell: Cell, requiredTrials: number): ReconcileRow {
  const { c, cellId, matches, regradable, drift, indexed } = cell;
  const valid = matches.length + regradable;
  const status = matches.length >= requiredTrials ? 'VERIFIED_CURRENT' :
    valid >= requiredTrials ? 'NEEDS_REGRADE_ONLY' : indexed ? 'STALE_NEED_RERUN' : 'UNRUN_GAP';
  if (indexed && valid < requiredTrials) drift.add('insufficientTrials');
  const grouped = new Map<Source, Scored[]>();
  for (const score of matches) {
    const rows = grouped.get(score.source) ?? [];
    rows.push(score);
    grouped.set(score.source, rows);
  }
  const bindings = new Map<string, string>();
  let heterogeneous = false;
  const gradeSources = [...grouped].map<ReconcileGradeSource>(([{ runDir, gradeId, scopeKind }, rows]) => {
    const judges = new Map<string, ReconcileSourceJudgeBinding>();
    for (const row of rows) for (const { id, binding } of row.judges) {
      const key = binding.bindingKey;
      if (!key || (bindings.has(id) && bindings.get(id) !== key)) heterogeneous = true;
      else bindings.set(id, key);
      judges.set(key ?? binding.kind, binding);
    }
    return {
      runDir, gradeId, ...(scopeKind && { scopeKind }), attempts: rows.length, result: result(rows),
      judges: judges.size ? [...judges.values()] : [{ kind: 'shortCircuitedOnly' }],
    };
  });
  const errorCost = c.auditNotes?.errorCost;
  return {
    caseKey: c.caseKey, cellId, ...(errorCost && { errorCost }), status,
    matchedAttempts: matches.length, regradableAttempts: regradable, requiredTrials,
    ...(drift.size && { drifted: [...drift] }),
    ...(matches.length && { gradeSources, ...(heterogeneous ? { heterogeneousJudges: true } : { latestResult: result(matches) }) }),
  };
}

export async function reconcileRuns(file: PlanInput, runDirs: readonly string[], options: ReconcileOptions = {}): Promise<ReconcileReport> {
  ensure(runDirs.length, 'reconcile requires at least one --run');
  const roots = new Set<string>();
  for (const dir of runDirs) {
    const checked = await argumentPath(dir, '--run', 'directory');
    roots.add(await fs.realpath(checked).catch(() => {
      throw new EvalError('invalidArguments', 'Cannot read --run. Choose an existing frozen run directory.', 2);
    }));
  }
  const current = await currentMatrix(file, options, roots);
  let indexedAttempts = 0;
  for (const root of roots) {
    options.signal?.throwIfAborted();
    let run: Run | undefined;
    for await (const grade of readGrades(root, options.gradeId)) {
      run ??= await indexRun(root, current);
      await mergeGrade(root, run, grade);
    }
    if (!run && options.gradeId !== undefined) continue;
    run ??= await indexRun(root, current);
    indexedAttempts += run.attempts.size;
    for (const { cell, eligible, meta, latest } of run.attempts.values()) {
      if (!cell) continue;
      if (!latest && meta?.status === 'completed') cell.drift.add('grading');
      if (!eligible) continue;
      if (latest) cell.matches.push(latest);
      else cell.regradable++;
    }
  }
  return { indexedAttempts, rows: [...current.matrix.values()].map(cell => reportCell(cell, current.requiredTrials)) };
}
