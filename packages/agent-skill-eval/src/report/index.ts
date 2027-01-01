import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { argumentPath, ensure, EvalError, json, safePath, sanitizePathError, segment } from '../common.js';
import {
  gradeMetrics, gradingCases, judgeWarnings, materializedSkills, nonEmptyName, resolveCellLabels, type Grade,
} from '../grader/index.js';
import { credentialRisk } from '../grader/judge.js';
import { groupKey, groupTrials, type CaseMetadata, type Summary } from '../metrics/index.js';
import type { Plan } from '../plan/index.js';
import { optionalJson } from '../runner/progress.js';
import type { TrialRef } from '../runner/trial.js';
import type { ResolvedSuite } from '../suite/index.js';
import { assertAnonymous, type Comparison, type RevealMap } from '../compare/index.js';
import type {
  GradeComparisonFlip, GradeComparisonScope, EvalWarning, AnonymousComparisonPair, AnonymousComparisonSummary, BlindComparisonReport, ComparisonItem,
  CompareBreakdownDimension, CompareBreakdownRow, RevealedSide,
} from '../types.js';
import { bool, content, integer, isRecord, list, nonNegativeNumber, one, shape, string, unique } from '../validate.js';

async function gradingSuites(root: string, dir: string, id: string): Promise<ResolvedSuite[]> {
  const suites = await optionalJson<ResolvedSuite[]>(dir, 'suites.snapshot.json');
  if (suites !== undefined) return suites;
  const snapshot = await optionalJson<{ override: boolean }>(dir, 'grade.snapshot.json');
  // A missing override snapshot cannot be replaced by the run's suite.
  const original = snapshot ? snapshot.override === false :
    (await optionalJson<{ gradeId: string }>(root, 'run.fingerprint.json'))?.gradeId === id;
  if (!original) return [];
  return await optionalJson<ResolvedSuite[]>(root, 'suites.snapshot.json') ?? [];
}

function missingMetrics(summary: Summary) {
  return summary.medianToolCalls === undefined || summary.medianDurationDeltaPct === undefined ||
    summary.medianToolCallsDeltaPct === undefined || !Array.isArray(summary.cases) || summary.cases.some(row =>
      row.discrimination === undefined || row.targetSkillLoadRate === undefined || row.unloadedPassCount === undefined ||
      row.highImpactRegression === undefined || row.persistentHighImpactFailure === undefined ||
      row.persistsInBaseline === undefined || row.medianDurationDeltaPct === undefined ||
      row.medianToolCalls === undefined || row.medianToolCallsDeltaPct === undefined ||
      ((row.highImpactRegression || row.persistentHighImpactFailure) && !row.highImpactFailureKind));
}

function extendSummary(saved: Summary | undefined, computed: Summary): Summary {
  // Keep the archived ledgers (including legacy token names), pricing and any extra fields intact.
  if (!saved) return computed;
  const { cases, medianDurationMs, medianDurationDeltaPct, medianToolCalls, medianToolCallsDeltaPct } = computed;
  return {
    ...computed, ...saved, cases, medianDurationMs, medianDurationDeltaPct, medianToolCalls, medianToolCallsDeltaPct,
    ...(computed.mixesMultipleVariants && { mixesMultipleVariants: true }),
  };
}

export async function loadGrade(directory: string, id: string): Promise<Grade> {
  const root = await argumentPath(directory, 'run directory', 'directory');
  const file = await safePath(root, 'grades/' + segment(id) + '/grade.json');
  const { cellLabels: stored, warnings: storedWarnings, ...grade } = await json<Grade>(file).catch(error => sanitizePathError(error, 'grade file'));
  ensure(grade.gradeId === id, 'grade identity');
  const labels = isRecord(stored) ? Object.entries(stored).filter(([, label]) => nonEmptyName(label)) : [];
  // Old archives may contain only grades. An unusable plan must not prevent reading them.
  const plan = await optionalJson<Plan>(root, 'plan.snapshot.json').catch(() => undefined);
  const cellLabels = labels.length ? Object.fromEntries(labels) : resolveCellLabels(plan);
  const result = {
    ...grade, ...judgeWarnings(grade.trials ?? [], Array.isArray(storedWarnings) ? storedWarnings : []),
    resolvedJudges: grade.resolvedJudges ?? [], ...(cellLabels && { cellLabels }),
  };
  const missingReasons = [grade.summary, ...Object.values(grade.cells ?? {}), ...Object.values(grade.variants ?? {})]
    .flatMap(part => part?.cases ?? []).filter(row => row.targetSkillLoadRate === null &&
      row.unloadedPassCount === null && row.skillLoadNullReason === undefined);
  const cases = Array.isArray(grade.cases) && grade.trials?.length ? grade.cases : undefined;
  const incomplete = cases && (!grade.summary || missingMetrics(grade.summary) ||
    Object.values(grade.cells ?? {}).some(missingMetrics) ||
    (Array.isArray(plan?.variants) && plan.variants.length >= 2 && (!grade.summary.mixesMultipleVariants ||
      plan.variants.some(v => !v?.id || !grade.variants?.[v.id] || missingMetrics(grade.variants[v.id])))));
  if (!missingReasons.length && !incomplete && !cases?.some(c => !c.auditNotes)) return result;
  const metadata = await gradingSuites(root, path.dirname(file), id).then(gradingCases).catch(() => new Map<string, CaseMetadata>());
  let restored = false;
  for (const c of cases ?? []) {
    const source = metadata.get(c.caseKey);
    if (c.auditNotes) metadata.set(c.caseKey, { ...source, auditNotes: c.auditNotes });
    else if (source?.auditNotes) {
      c.auditNotes = source.auditNotes;
      restored = true;
    }
  }
  if (!missingReasons.length && !incomplete && !restored) return result;
  if (!Array.isArray(plan?.cells) || !Array.isArray(plan.variants) ||
      !plan.cells.every(c => c?.id && c.target && c.variant) || !plan.variants.every(v => v?.id && v.subject)) {
    for (const row of missingReasons) row.skillLoadNullReason = 'unknown';
    return result;
  }
  const storedRefs = await optionalJson<TrialRef[]>(root, 'trials.json').catch(() => undefined);
  const refs = Array.isArray(storedRefs) ? storedRefs : [];
  // Missing reasons alone never justify rebuilding a frozen matrix or its ledgers.
  if (missingReasons.length) {
    const { groups, loads } = groupTrials(grade.trials ?? [], {
      plan, caseMetadata: metadata, skillsByCell: materializedSkills(refs),
    });
    for (const row of missingReasons) {
      const group = groups.get(groupKey(row));
      row.skillLoadNullReason = (group && loads(group).skillLoadNullReason) ?? 'unknown';
    }
  }
  if ((!incomplete && !restored) || !grade.summary) return result;
  const metrics = gradeMetrics(plan, metadata, refs, grade.trials, { frozen: grade });
  result.summary = extendSummary(grade.summary, metrics.summary);
  for (const [id, cell] of Object.entries(metrics.cells)) metrics.cells[id] = extendSummary(grade.cells?.[id], cell);
  result.cells = { ...grade.cells, ...metrics.cells };
  if (metrics.variants) {
    for (const [id, variant] of Object.entries(metrics.variants))
      metrics.variants[id] = extendSummary(grade.variants?.[id], variant);
    result.variants = metrics.variants;
  }
  return result;
}

function caseTitles(...grades: Grade[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const grade of grades) {
    if (!Array.isArray(grade.cases)) continue;
    for (const item of grade.cases) {
      if (!nonEmptyName(item?.caseKey) || !nonEmptyName(item.title)) continue;
      const { caseKey, title } = item;
      const separator = caseKey.indexOf('::');
      if (separator >= 0 && title !== caseKey && title !== caseKey.slice(separator + 2)) titles.set(caseKey, title);
    }
  }
  return titles;
}

function ownLabel(labels: Grade['cellLabels'], id: string): string | undefined {
  return labels && Object.hasOwn(labels, id) ? nonEmptyName(labels[id]) : undefined;
}

export function gradeFlips(base: Grade, current: Grade): GradeComparisonFlip[] {
  return compareGrades(base, current).flips;
}

export function compareGrades(base: Grade, current: Grade): Grade & {
  compareGrade: Grade; flips: GradeComparisonFlip[]; comparisonScope: GradeComparisonScope;
} {
  const key = ({ caseKey, cellId, attempt }: Grade['trials'][number]) => JSON.stringify([caseKey, cellId, attempt]);
  const before = new Map(base.trials.map(row => [key(row), row]));
  const after = new Set(current.trials.map(key));
  let sharedTrials = 0;
  for (const id of after) if (before.has(id)) sharedTrials++;
  const onlyInBaseTrials = before.size - sharedTrials;
  const onlyInCurrentTrials = after.size - sharedTrials;
  const comparisonScope: GradeComparisonScope = {
    sharedTrials, onlyInBaseTrials, onlyInCurrentTrials, scopeMismatch: !!(onlyInBaseTrials || onlyInCurrentTrials),
  };
  const titles = caseTitles(base, current);
  const flips: GradeComparisonFlip[] = [];
  for (const row of current.trials) {
    const old = before.get(key(row));
    const { caseKey, cellId, attempt, trialPath } = row;
    if (!old || attempt === null || row.status === old.status) continue;
    const statuses = new Map(old.checks?.map(check => [check.id, check.status]));
    const changedCheckIds = [];
    for (const { id, status } of row.checks ?? []) {
      if (statuses.get(id) !== status) changedCheckIds.push(id);
      statuses.delete(id);
    }
    changedCheckIds.push(...statuses.keys());
    const cellLabel = ownLabel(current.cellLabels, cellId) ?? ownLabel(base.cellLabels, cellId);
    const caseTitle = titles.get(caseKey);
    flips.push({
      caseKey, cellId, attempt, trialPath, fromStatus: old.status, toStatus: row.status, changedCheckIds,
      ...(cellLabel && { cellLabel }), ...(caseTitle && { caseTitle }),
    });
  }
  const warning: EvalWarning = {
    code: 'gradeScopeMismatch', scope: 'compare', severity: 'warn',
    message: `两版试验范围不一致，共有 ${sharedTrials} 条，仅基线 ${onlyInBaseTrials} 条，仅当前 ${onlyInCurrentTrials} 条。` +
      '请勿直接比较两版总体通过率来判断升降。',
  };
  return {
    ...current, compareGrade: base, flips, comparisonScope,
    ...(comparisonScope.scopeMismatch && { warnings: [...(current.warnings ?? []), warning] }),
  };
}

type RevealableReport = Omit<BlindComparisonReport, 'blindOnly'> & { blindOnly: false };
type ComparisonReport = BlindComparisonReport | RevealableReport;
const title = 'A/B 双盲对比';
const count = integer(0);
const amount = (v: unknown) => ensure(nonNegativeNumber(v), 'usage');
const usage = shape({
  'inputTokens?': amount, 'uncachedInputTokens?': amount, 'outputTokens?': amount,
  'thinkingTokens?': amount, 'cacheReadTokens?': amount, 'costUsd?': amount,
  'estimatedCostUsd?': v => v === null || amount(v),
  'pricingChannel?': one('billed', 'quota-equivalent', 'unpriced'),
});
const summaryShape = shape({
  totalPairs: count, validPairs: count, decisivePairs: count, ties: count, positionBiasCount: count,
  errorPairs: count, skippedPairs: count,
  skippedCases: list(shape({ caseKey: string, reason: one('caseExecutionModified') })),
  unmatchedCases: list(shape({ caseKey: string, presentIn: one('A', 'B') })),
  warnings: list(shape({
    code: one('compareMultiTurnFinalOnly', 'compareUnmatchedCases', 'compareSimulatorMismatch', 'compareTrajectoryLeakRisk',
      'caseExecutionModified', 'hostSharedIsolation', 'unrestrictedJudgeCredentialRisk'),
    scope: one('compare', 'judge'), severity: one('warn'), message: string,
  })),
  resolvedJudge: shape({
    driver: string, 'model?': string, 'acpPreset?': string, 'effort?': string, 'customCommand?': bool,
  }),
  usage,
});
const blindSide = shape({ snippet: content });
const blindShape = shape({
  mode: one('compare-only'), blindOnly: (value) => ensure(value === true, 'blind mode'),
  compareTitle: one(title), summary: summaryShape,
  comparisons: list(shape({
    id: string, caseKey: string, 'caseTitle?': content, winner: one('A', 'B', 'tie', 'error'),
    winnerText: string, positionBiasDetected: bool, summary: content,
    revealable: (value) => ensure(value === false, 'blind pair'), sideA: blindSide, sideB: blindSide,
  })),
});

function comparisonItem(pair: AnonymousComparisonPair, map?: RevealMap): ComparisonItem {
  const origin = map?.pairs[pair.pairId];
  ensure(!map || (origin?.sideA && origin.sideB), 'reveal mapping');
  const side = (key: 'sideA' | 'sideB') => {
    const { snippet, diffSummary } = pair[key];
    const src = origin?.[key];
    content(snippet);
    if (diffSummary !== undefined) content(diffSummary);
    if (src) {
      string(src.cellId);
      string(src.label);
    }
    return {
      snippet: diffSummary ? snippet + '\n\n' + diffSummary : snippet,
      ...(src ? { cellId: src.cellId, label: src.label } : {}),
    };
  };
  const orders = [pair.abOrder, pair.baOrder].map((order, i) =>
    (i === 0 ? '正序（甲、乙）' : '反序（乙、甲）') + (order ? order.rationale : '评判失败'));
  const winners = { A: '候选甲胜出', B: '候选乙胜出', tie: '平局', error: '评判出错' };
  ensure(Object.hasOwn(winners, pair.winner), 'comparison winner');
  return {
    id: pair.pairId, caseKey: pair.caseKey, caseTitle: pair.caseTitle ?? pair.caseKey,
    winner: pair.winner, winnerText: winners[pair.winner], positionBiasDetected: pair.positionBiasDetected,
    summary: ['第 ' + pair.attempt + ' 次 · ' + pair.summary, ...orders, ...pair.keyDifferences].join('\n'),
    revealable: !!origin, sideA: side('sideA'), sideB: side('sideB'),
  };
}

async function loadComparison(directory: string, noReveal: boolean) {
  const dir = await argumentPath(directory, 'comparison directory', 'directory');
  const data = await json<Comparison>(await safePath(dir, 'comparison.json'));
  ensure(data.schemaVersion === 'aw.eval-compare.v1' && Array.isArray(data.pairs), 'comparison version');
  assertAnonymous(data);
  const summary = await json<AnonymousComparisonSummary>(await safePath(dir, 'summary.json'));
  summaryShape(summary);
  ensure(data.pairs.length === summary.totalPairs, 'comparison pair count');
  const map = noReveal ? undefined : await json<RevealMap>(await safePath(dir, 'reveal-map.json'));
  ensure(noReveal || map?.schemaVersion === 'aw.eval-compare-reveal.v1', 'reveal map version');
  unique(data.pairs.map(pair => segment(pair.pairId)));
  return { dir, data, map, summary };
}

export async function buildComparisonReport(directory: string, noReveal = false): Promise<ComparisonReport> {
  return comparisonReport(await loadComparison(directory, noReveal));
}

function comparisonReport({ data, map, summary }: Awaited<ReturnType<typeof loadComparison>>): ComparisonReport {
  const noReveal = !map;
  const comparisons = data.pairs.map((pair) => comparisonItem(pair, map));
  const report: ComparisonReport = {
    mode: 'compare-only', blindOnly: noReveal, compareTitle: title, summary, comparisons,
  };
  if (noReveal) blindShape(report);
  return report;
}

export function exactTwoSidedSignTestPValue(winsA: number, winsB: number): number | null {
  const n = winsA + winsB;
  ensure([winsA, winsB, n].every(x => Number.isSafeInteger(x) && x >= 0), 'sign test counts');
  if (!n) return null;
  const k = Math.min(winsA, winsB);
  if (k === Math.floor(n / 2)) return 1;
  let p = 2 ** (1 - n);
  let logC = 0;
  for (let i = 1; i <= k; i++) {
    logC += Math.log(n - i + 1) - Math.log(i);
    p += 2 * Math.exp(logC - n * Math.LN2);
  }
  return Math.min(1, p);
}

export function parseBreakdownDims(raw: string | readonly string[]): CompareBreakdownDimension[] {
  const dims = new Set<CompareBreakdownDimension>();
  for (const arg of typeof raw === 'string' ? [raw] : raw) {
    string(arg);
    for (const part of arg.split(',')) {
      const dim = part.trim();
      ensure(dim === 'suite' || dim === 'tag' || dim === 'explicitSkill', '--breakdown. Choose suite, tag or explicitSkill.');
      dims.add(dim);
    }
  }
  ensure(dims.size, '--breakdown. Specify at least one dimension.');
  return [...dims];
}

function sourceWinner(pair: AnonymousComparisonPair, reveal: RevealMap): 'winsA' | 'winsB' | 'ties' | 'errorPairs' {
  const sides = reveal.pairs[pair.pairId];
  ensure(sides?.sideA && sides.sideB, 'reveal mapping');
  const index = (side: RevealedSide) => reveal.sources.findIndex(source =>
    source.runLabel === side.runLabel && source.cellId === side.cellId &&
    source.variant === side.variant && source.target === side.target);
  const a = index(sides.sideA);
  const b = index(sides.sideB);
  ensure(a >= 0 && b >= 0 && a !== b, 'reveal sources. Restore the original reveal map.');
  if (pair.winner === 'error') return 'errorPairs';
  if (pair.winner === 'tie') return 'ties';
  ensure(pair.winner === 'A' || pair.winner === 'B', 'comparison winner');
  return (pair.winner === 'A' ? a : b) === 0 ? 'winsA' : 'winsB';
}

export async function buildComparisonBreakdown(
  directory: string, dims: readonly CompareBreakdownDimension[], options: { noReveal?: boolean; runDir?: string } = {},
): Promise<CompareBreakdownRow[]> {
  if (options.noReveal) throw new EvalError('invalidArguments', '--breakdown cannot be used with --no-reveal.', 2);
  const dimensions = parseBreakdownDims(dims);
  return (await buildBreakdownReport(directory, dimensions, options.runDir)).breakdown;
}

export async function buildBreakdownReport(
  directory: string, dimensions: readonly CompareBreakdownDimension[], runDir?: string,
) {
  const loaded = await loadComparison(directory, false);
  const { dir, data, map } = loaded;
  ensure(map && Array.isArray(map.sources) && map.sources.length === 2, 'reveal sources');
  const sources = map.sources.map(({ runLabel, cellId, label, variant, target }) => {
    for (const value of [runLabel, cellId, label, variant, target]) string(value);
    return { runLabel, cellId, label, variant, target };
  });
  let metadata = map.caseMetadata;
  if (!metadata && dimensions.some(dim => dim !== 'suite')) {
    const parent = path.dirname(dir);
    const run = runDir ?? (path.basename(parent) === 'comparisons' ? path.dirname(parent) : undefined);
    if (run) {
      const root = await argumentPath(run, 'run directory', 'directory');
      const suites = await json<ResolvedSuite[]>(await safePath(root, 'suites.snapshot.json'));
      metadata = Object.fromEntries(suites.flatMap(s => s.cases.map(c => [c.caseKey, c])));
    }
  }
  const groups = dimensions.map(dimension => ({ dimension, rows: new Map<string, CompareBreakdownRow>() }));
  for (const pair of data.pairs) {
    const winner = sourceWinner(pair, map);
    const [suite, id, extra] = pair.caseKey.split('::');
    ensure(suite && id && extra === undefined, 'case key');
    const c = metadata?.[pair.caseKey];
    if (c?.tags !== undefined) list(string)(c.tags);
    if (c?.explicitSkill !== undefined) string(c.explicitSkill);
    for (const { dimension, rows } of groups) {
      // Older standalone comparisons lack case metadata. Never infer an implicit skill from missing evidence.
      if (!c && dimension !== 'suite') continue;
      const keys = dimension === 'suite' ? [suite] :
        dimension === 'tag' ? new Set(c?.tags) : [c?.explicitSkill ?? '(implicit)'];
      for (const key of keys) {
        let row = rows.get(key);
        if (!row) {
          row = { dimension, key, totalPairs: 0, validPairs: 0, winsA: 0, winsB: 0, ties: 0, errorPairs: 0,
            netWinRate: null, signTestPValue: null };
          rows.set(key, row);
        }
        row[winner]++;
        row.totalPairs++;
      }
    }
  }
  const breakdown = groups.flatMap(({ rows }) => [...rows.values()].map(row => {
    row.validPairs = row.winsA + row.winsB + row.ties;
    row.netWinRate = row.validPairs ? (row.winsB - row.winsA) / row.validPairs : null;
    row.signTestPValue = exactTwoSidedSignTestPValue(row.winsA, row.winsB);
    return row;
  }));
  return { ...comparisonReport(loaded), sources, breakdown };
}

export async function readRunComparison(runDir: string, id: string | undefined, noReveal: boolean): Promise<ComparisonReport> {
  return buildComparisonReport(await runComparisonDirectory(runDir, id, noReveal), noReveal);
}

export async function runComparisonDirectory(runDir: string, id: string | undefined, noReveal: boolean) {
  const root = await argumentPath(runDir, 'run directory', 'directory');
  const dir = await argumentPath('comparisons', 'run directory', 'directory', root);
  if (id !== undefined)
    return safePath(dir, segment(id));
  const entries = await readDirectoryEntries(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    sanitizePathError(error, 'run directory');
  });
  const ids = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  for (const id of ids.sort().reverse()) {
    try {
      const candidate = await safePath(dir, segment(id));
      await buildComparisonReport(candidate, noReveal);
      return candidate;
    } catch (error) {
      // Auto-discovery skips incomplete or unsupported comparisons. An explicit ID fails closed.
      if (error instanceof EvalError || error instanceof SyntaxError || error instanceof TypeError ||
          (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  throw new EvalError('invalidArguments', 'Create a comparison or select a valid --compare ID.', 2);
}

// Strip OSC strings including the 8-bit form before removing individual control characters.
const osc = /(?:\u001b\]|\u009d)(?:(?!\u001b\\)[^\u0007\u009c])*(?:\u0007|\u009c|\u001b\\|$)/gu;
function terminalField(text: string): string {
  return stripVTControlCharacters(text.replace(osc, '')).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
}

export function terminalTable(grade: Grade): string {
  const titles = caseTitles(grade);
  const display = (id: string, name?: string) => name ? `${name} (${id})` : id;
  const cellName = (id: string) => display(id, ownLabel(grade.cellLabels, id));
  const itt = grade.summary.primaryMetric === 'itt';
  const costs = grade.summary.costUsd != null || grade.summary.estimatedCostUsd != null;
  const money = (value: number | null) => value == null ? '—' : String(value);
  const lines = [
    ['Cell', '请求模型', itt ? 'ITT通过率' : '有效通过率', '完成率', itt ? '有效通过率' : 'ITT通过率',
      'pass@' + grade.summary.k, 'pass^' + grade.summary.k, '有效题', '短路', '未评分', '错误', '中位耗时', '隔离',
      ...(costs ? ['现金(USD)', '等价估算(USD)'] : [])].join('\t'),
  ];
  if (grade.scope) {
    const { kind, coveredRunCaseCount, totalRunCaseCount, addedCaseCount } = grade.scope;
    const coverage = coveredRunCaseCount + '/' + totalRunCaseCount + ' 题';
    const added = addedCaseCount ? '，另含 ' + addedCaseCount + ' 道新增题' : '';
    lines.unshift(terminalField(kind === 'full' ? '定向重评覆盖 ' + coverage :
      '本评分仅覆盖 ' + coverage + added + '，不可视作整次运行的全量 ITT。'));
  }
  const pct = (value: number | null) => (value == null ? '—' : (100 * value).toFixed(1) + '%');
  const rate = (value: number | null, count: number, total: number) =>
    total == null ? '—' : pct(value) + ' (' + count + '/' + total + ')';
  const targets = new Map<string, string>();
  for (const { cellId, meta } of grade.trials)
    if (meta && !targets.has(cellId))
      targets.set(cellId, (meta.requestedModel || '默认') + (meta.requestedEffort ? '@' + meta.requestedEffort : ''));
  for (const [id, s] of Object.entries(grade.cells)) {
    const intention = rate(s.ittPassRate, s.c, s.plannedCount);
    const valid = rate(s.validPassRate, s.c, s.n);
    lines.push(
      [
        terminalField(cellName(id)),
        targets.get(id) ?? '—',
        itt ? intention : valid,
        rate(s.completionRate, s.completedCount, s.plannedCount),
        itt ? valid : intention,
        pct(s.passAtK),
        pct(s.passPowerK),
        s.eligibleCases + '/' + s.totalCases,
        s.shortCircuitedCount,
        s.unscoredCount,
        s.errorCount,
        s.medianDurationMs === null ? '—' : s.medianDurationMs + 'ms',
        s.hostShared ? '⚠ host-shared' : '',
        ...(costs ? [money(s.costUsd), money(s.estimatedCostUsd)] : []),
      ].join('\t'),
    );
  }
  for (const { source, agent } of grade.resolvedJudges ?? []) {
    const driver = agent.driver + (agent.acpPreset ? '/' + agent.acpPreset : '');
    const model = (agent.model || '默认') + (agent.effort ? '@' + agent.effort : '');
    lines.push('评判器\t' + source + '\t' + driver + ':' + model);
  }
  for (const trial of grade.trials) {
    for (const check of trial.checks ?? []) {
      const command = check.kind === 'command' && (check.status === 'fail' || check.status === 'error') &&
        (check.diagnostic || check.code);
      if (!command && !check.evidenceTruncated && !(check.kind === 'judge-rubric' && check.status === 'error')) continue;
      const fields = [cellName(trial.cellId), display(trial.caseKey, titles.get(trial.caseKey)), check.id];
      if (command) fields.push(check.status, check.required ? 'required' : 'optional');
      if (check.evidenceTruncated) {
        fields.push('证据已截断', 'evidenceTruncated=true', 'attempt=' + trial.attempt);
        const stats = check.evidenceTruncation;
        if (stats) fields.push('truncatedTurns=' + stats.truncatedTurns.join(','), 'omittedEvents=' + stats.omittedEvents);
      }
      if (check.code) fields.push(check.code);
      const diagnostic = check.unrestricted && check.diagnostic?.startsWith(credentialRisk) &&
        grade.warnings?.some(w => w.message === credentialRisk)
        ? check.diagnostic.slice(credentialRisk.length).trimStart() : check.diagnostic;
      if (diagnostic) fields.push(diagnostic);
      lines.push(fields.map(terminalField).join('\t'));
    }
  }
  const changes = (value?: number | null) => value == null ? '—' : (value > 0 ? '+' : '') + value.toFixed(1) + '%';
  const exceptions = [];
  for (const [id, cell] of Object.entries(grade.cells)) {
    const rows = cell.cases ?? [];
    const regressions = rows.filter(c => c.highImpactRegression);
    const persistent = rows.filter(c => c.persistentHighImpactFailure);
    const observed = rows.flatMap(c => c.unloadedPassCount ?? []);
    const unloaded = observed.reduce((sum, n) => sum + n, 0);
    const gapCount = rows.filter(c => c.skillLoadNullReason === 'observability_gap').length;
    const unknownCount = rows.filter(c => c.skillLoadNullReason === 'unknown' ||
      (c.unloadedPassCount === null && c.skillLoadNullReason === undefined)).length;
    if (!grade.summary.mixesMultipleVariants && !regressions.length && !persistent.length && !unloaded &&
        !gapCount && !unknownCount) continue;
    const coverage = [
      observed.length && '已观测' + observed.length + '题',
      gapCount && '缺观测' + gapCount + '题',
      unknownCount && '原因未知' + unknownCount + '题',
    ].filter(Boolean);
    const count = (observed.length ? String(unloaded) : '—') +
      (gapCount || unknownCount ? '（' + coverage.join('，') + '）' : '');
    const failure = (c: Summary['cases'][number]) => c.caseKey + ' (' + c.highImpactFailureKind + ')';
    exceptions.push([
      id, regressions.map(failure).join(', ') || '—',
      persistent.map(c => failure(c) + (c.persistsInBaseline ? ' 基线同存' : ' 基线未见')).join(', ') || '—',
      count, changes(cell.medianDurationDeltaPct),
      String(cell.medianToolCalls ?? '—'), changes(cell.medianToolCallsDeltaPct),
    ].map(terminalField).join('\t'));
  }
  if (exceptions.length) lines.push([
    '异常汇总 Cell', 'highImpactRegression', 'persistentHighImpactFailure', 'unloadedPassCount',
    'medianDurationDeltaPct', 'medianToolCalls', 'medianToolCallsDeltaPct',
  ].join('\t'), ...exceptions);
  return lines.join('\n');
}
