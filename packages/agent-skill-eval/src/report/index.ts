import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { ensure, EvalError, json, safePath, segment } from '../common.js';
import type { Grade } from '../grader/index.js';
import { assertAnonymous, checkedPath, type Comparison, type RevealMap } from '../compare/index.js';
import type {
  AnonymousComparisonPair, AnonymousComparisonSummary, BlindComparisonReport, ComparisonItem,
} from '../types.js';
import { bool, content, integer, list, one, shape, string, unique } from '../validate.js';

export async function loadGrade(root: string, id: string): Promise<Grade> {
  const grade = await json<Grade>(await safePath(root, 'grades/' + segment(id) + '/grade.json'));
  ensure(grade.gradeId === id, 'grade identity');
  return { ...grade, resolvedJudges: grade.resolvedJudges ?? [] };
}

type RevealableReport = Omit<BlindComparisonReport, 'blindOnly'> & { blindOnly: false };
type ComparisonReport = BlindComparisonReport | RevealableReport;
const title = 'A/B 双盲对比';
const count = integer(0);
const usage = shape(Object.fromEntries(['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens', 'costUsd']
  .map((key) => [key + '?', (v: unknown) => ensure(Number.isFinite(v), 'usage')])));
const summaryShape = shape({
  totalPairs: count, validPairs: count, decisivePairs: count, ties: count, positionBiasCount: count,
  errorPairs: count, skippedPairs: count,
  skippedCases: list(shape({ caseKey: string, reason: one('caseExecutionModified') })),
  unmatchedCases: list(shape({ caseKey: string, presentIn: one('A', 'B') })),
  warnings: list(shape({
    code: one('compareUnmatchedCases', 'compareSimulatorMismatch', 'compareTrajectoryLeakRisk',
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
    id: segment(pair.pairId), caseKey: pair.caseKey, caseTitle: pair.caseTitle ?? pair.caseKey,
    winner: pair.winner, winnerText: winners[pair.winner], positionBiasDetected: pair.positionBiasDetected,
    summary: ['第 ' + pair.attempt + ' 次 · ' + pair.summary, ...orders, ...pair.keyDifferences].join('\n'),
    revealable: !!origin, sideA: side('sideA'), sideB: side('sideB'),
  };
}

export async function buildComparisonReport(directory: string, noReveal = false): Promise<ComparisonReport> {
  const dir = await checkedPath(directory);
  const data = await json<Comparison>(await safePath(dir, 'comparison.json'));
  ensure(data.schemaVersion === 'aw.eval-compare.v1' && Array.isArray(data.pairs), 'comparison version');
  assertAnonymous(data);
  const summary = await json<AnonymousComparisonSummary>(await safePath(dir, 'summary.json'));
  summaryShape(summary);
  ensure(data.pairs.length === summary.totalPairs, 'comparison pair count');
  const map = noReveal ? undefined : await json<RevealMap>(await safePath(dir, 'reveal-map.json'));
  ensure(noReveal || map?.schemaVersion === 'aw.eval-compare-reveal.v1', 'reveal map version');
  const comparisons = data.pairs.map((pair) => comparisonItem(pair, map));
  unique(comparisons.map(({ id }) => id));
  const report: ComparisonReport = {
    mode: 'compare-only', blindOnly: noReveal, compareTitle: title, summary, comparisons,
  };
  if (noReveal) blindShape(report);
  return report;
}

export async function readRunComparison(runDir: string, id: string | undefined, noReveal: boolean): Promise<ComparisonReport> {
  const root = await checkedPath(runDir);
  const dir = await safePath(root, 'comparisons');
  if (id !== undefined)
    return buildComparisonReport(await safePath(dir, segment(id)), noReveal);
  const entries = await readDirectoryEntries(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const ids = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  for (const id of ids.sort().reverse()) {
    try {
      return await buildComparisonReport(await safePath(dir, segment(id)), noReveal);
    } catch (error) {
      // Auto-discovery skips incomplete or unsupported comparisons. An explicit ID fails closed.
      if (error instanceof EvalError || error instanceof SyntaxError || error instanceof TypeError ||
          (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  throw new EvalError('invalidArguments', 'Create a comparison or select a valid --compare ID.', 2);
}

export function terminalTable(grade: Grade): string {
  const lines = [
    'Cell\t请求模型\t通过率\tpass@' +
      grade.summary.k +
      '\tpass^' +
      grade.summary.k +
      '\t有效题\t短路\t未评分\t错误\t中位耗时\t隔离',
  ];
  const pct = (value: number | null) => (value === null ? '—' : (100 * value).toFixed(1) + '%');
  const targets = new Map<string, string>();
  for (const { cellId, meta } of grade.trials)
    if (meta && !targets.has(cellId))
      targets.set(cellId, (meta.requestedModel || '默认') + (meta.requestedEffort ? '@' + meta.requestedEffort : ''));
  for (const [id, s] of Object.entries(grade.cells)) {
    lines.push(
      [
        id,
        targets.get(id) ?? '—',
        pct(s.validPassRate) + ' (' + s.c + '/' + s.n + ')',
        pct(s.passAtK),
        pct(s.passPowerK),
        s.eligibleCases + '/' + s.totalCases,
        s.shortCircuitedCount,
        s.unscoredCount,
        s.errorCount,
        s.medianDurationMs === null ? '—' : s.medianDurationMs + 'ms',
        s.hostShared ? '⚠ host-shared' : '',
      ].join('\t'),
    );
  }
  for (const { source, agent } of grade.resolvedJudges ?? []) {
    const driver = agent.driver + (agent.acpPreset ? '/' + agent.acpPreset : '');
    const model = (agent.model || '默认') + (agent.effort ? '@' + agent.effort : '');
    lines.push('评判器\t' + source + '\t' + driver + ':' + model);
  }
  for (const trial of grade.trials) {
    for (const check of trial.checks) {
      if (check.kind === 'judge-rubric' && check.status === 'error')
        lines.push([trial.cellId, trial.caseKey, check.id, check.code, check.diagnostic].filter(Boolean).join('\t'));
    }
  }
  return lines.join('\n');
}
