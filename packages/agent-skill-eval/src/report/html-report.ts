import fs from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { ensure, EvalError, json, safePath, segment } from '../common.js';
import type { Grade } from '../grader/index.js';
import type { Plan } from '../plan/index.js';
import { assertAnonymous, cellLabel, checkedPath, type Comparison, type RevealMap } from '../compare/index.js';
import type {
  AnonymousComparisonPair, AnonymousComparisonSummary, BlindOnlyHtmlReportModel, HtmlBlindComparisonItem,
} from '../types.js';
import { bool, content, integer, list, one, shape, string, unique } from '../validate.js';
import { COMPARISON_CSS, comparisonScript, REPORT_CSS, REPORT_SCRIPT } from './html-template.js';

export const MAX_INLINE_EVIDENCE_BYTES = 65536;

export interface InlineFile {
  text: string;
  path: string;
  truncated: boolean;
  bytes: number;
}
export interface TrialEvidence {
  trajectory: InlineFile;
  diff: InlineFile;
  finalOutput: InlineFile;
}
export interface HtmlReportModel {
  runName: string;
  gradeId: string;
  compareGradeId?: string;
  availableGrades: string[];
  columns: Array<{
    id: string;
    label: string;
    variant: string;
    target: string;
    driver: string;
    model?: string;
    effort?: string;
    platform: string;
  }>;
  grades: Grade[];
  evidence: Record<string, TrialEvidence>;
  comparisons?: readonly HtmlBlindComparisonItem[];
}
export interface ReportOptions {
  grade?: string;
  compareGrade?: string;
  compare?: string;
  noReveal?: boolean;
  html?: string;
}

export function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (s) => '\\u' + s.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

export async function loadGrade(root: string, id: string): Promise<Grade> {
  const grade = await json<Grade>(await safePath(root, 'grades/' + segment(id) + '/grade.json'));
  ensure(grade.gradeId === id, 'grade identity');
  return { ...grade, resolvedJudges: grade.resolvedJudges ?? [] };
}

async function inline(root: string, file: string, base: string): Promise<InlineFile> {
  const location = await safePath(root, file);
  const rel = path.relative(base, location).split(path.sep).join('/');
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(location, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { text: '', path: rel, truncated: false, bytes: 0 };
    }
    throw error;
  }
  try {
    const bytes = (await handle.stat()).size;
    const buffer = Buffer.alloc(Math.min(MAX_INLINE_EVIDENCE_BYTES, bytes));
    const { bytesRead } = await handle.read(buffer);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (bytesRead < bytes) text = text.replace(/\ufffd+$/, '');
    return {
      text,
      path: rel,
      truncated: bytesRead < bytes,
      bytes,
    };
  } finally {
    await handle.close();
  }
}

type RevealableReport = Omit<BlindOnlyHtmlReportModel, 'blindOnly'> & { blindOnly: false };
type ComparisonReport = BlindOnlyHtmlReportModel | RevealableReport;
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

function comparisonItem(pair: AnonymousComparisonPair, map?: RevealMap): HtmlBlindComparisonItem {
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

async function discover(root: string, options: ReportOptions) {
  const dir = await safePath(root, 'comparisons');
  if (options.compare !== undefined)
    return buildComparisonReport(await safePath(dir, segment(options.compare)), options.noReveal);
  const entries = await readDirectoryEntries(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const ids = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  for (const id of ids.sort().reverse()) {
    try {
      return await buildComparisonReport(await safePath(dir, segment(id)), options.noReveal);
    } catch (error) {
      // Auto-discovery skips incomplete or unsupported comparisons. An explicit ID fails closed.
      if (error instanceof EvalError || error instanceof SyntaxError || error instanceof TypeError ||
          (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  const direct = await safePath(root, 'comparison.json');
  const stat = await fs.lstat(direct).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat?.isFile()) return buildComparisonReport(root, options.noReveal);
}

export function buildHtmlReportModel(runDir: string, options: ReportOptions & { noReveal: true }): Promise<BlindOnlyHtmlReportModel>;
export function buildHtmlReportModel(runDir: string, options?: ReportOptions & { noReveal?: false }): Promise<HtmlReportModel>;
export function buildHtmlReportModel(runDir: string, options: ReportOptions): Promise<HtmlReportModel | BlindOnlyHtmlReportModel>;
export async function buildHtmlReportModel(runDir: string, options: ReportOptions = {}): Promise<HtmlReportModel | BlindOnlyHtmlReportModel> {
  const root = await checkedPath(runDir);
  const comparison = await discover(root, options);
  if (options.noReveal) {
    ensure(comparison?.blindOnly, 'blind export. Create a comparison or select a valid --compare ID.');
    return comparison;
  }
  const base = options.html ? path.dirname(path.resolve(options.html)) : root;
  const plan = await json<Plan>(await safePath(root, 'plan.snapshot.json'));
  const availableGrades = (await readDirectoryEntries(await safePath(root, 'grades')))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
  const gradeId = options.grade ?? 'v1';
  const grades = await Promise.all(
    [...new Set([gradeId, ...(options.compareGrade ? [options.compareGrade] : []), ...availableGrades])].map(
      (id) => loadGrade(root, id),
    ),
  );
  const evidence: Record<string, TrialEvidence> = Object.create(null);
  for (const grade of grades)
    for (const { trialPath: dir } of grade.trials)
      if (dir && !evidence[dir]) {
        evidence[dir] = {
          trajectory: await inline(root, dir + '/trajectory.jsonl', base),
          diff: await inline(root, dir + '/workspace-diff.patch', base),
          finalOutput: await inline(root, dir + '/final-output.md', base),
        };
      }
  const columns = plan.cells.map((cell) => {
    const target = plan.targets.find((t) => t.id === cell.target)!;
    return {
      ...cell,
      label: cellLabel(plan, cell),
      driver: target.agent.driver,
      model: target.agent.model,
      effort: target.agent.effort,
      platform: target.materializationPlatform,
    };
  });
  return {
    runName: path.basename(root),
    gradeId,
    compareGradeId: options.compareGrade,
    availableGrades,
    columns,
    grades,
    evidence,
    comparisons: comparison?.comparisons ?? [],
  };
}

export function renderHtmlReport(model: HtmlReportModel | ComparisonReport): string {
  if ('blindOnly' in model && model.blindOnly) blindShape(model);
  const data = escapeInlineJson(model);
  if ('mode' in model) {
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>A/B 双盲对比</title>
  <style>${COMPARISON_CSS}</style>
</head>
<body>
  <main id="app"></main>
  <script type="application/json" id="report-data">${data}</script>
  <script>${comparisonScript(model.blindOnly)}</script>
</body>
</html>`;
    if (model.blindOnly) {
      // Verify the actual serialized payload and the surrounding HTML independently.
      const embedded = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/.exec(html);
      ensure(embedded?.[1] === data, 'blind export payload');
      blindShape(JSON.parse(embedded[1]));
      ensure(!/runName|gradeId|compareGradeId|availableGrades|columns|grades|evidence|revealMap|cellId|label|runLabel|揭晓来源/.test(
        html.replace(data, ''),
      ), 'blind export template');
    }
    return html;
  }
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Skill Eval 对比报告</title>
  <style>${REPORT_CSS}</style>
</head>
<body>
  <header class="topbar" aria-label="报告顶栏与评判版本切换">
    <div class="topbar-inner">
      <div class="brand">
        <span class="brand-name">Skill Eval</span>
        <span class="brand-meta" id="brand-meta"></span>
      </div>
      <div class="topbar-right">
        <div class="regrade-wrap">
          <label class="regrade-label" for="regrade-select">评判</label>
          <select id="regrade-select" class="regrade-select" aria-label="评判版本"></select>
        </div>
      </div>
    </div>
  </header>

  <main id="app" tabindex="-1"></main>

  <footer class="footer">
    <span id="footer-left"></span>
    <span id="footer-right"></span>
  </footer>

  <div id="host-popover" class="host-popover" role="dialog" aria-label="共享宿主机隔离说明" hidden>
    <div class="host-popover-head">
      <span id="host-popover-title">共享宿主机</span>
      <button type="button" class="icon-btn" id="host-popover-close" aria-label="关闭说明">
        <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
      </button>
    </div>
    <p id="host-popover-text" class="host-popover-body"></p>
  </div>

  <div id="drawer-backdrop" class="drawer-backdrop" hidden></div>
  <aside id="drawer" class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title" hidden>
    <div class="drawer-head">
      <div>
        <h2 id="drawer-title" class="drawer-title"></h2>
        <p id="drawer-sub" class="drawer-sub"></p>
      </div>
      <button type="button" class="icon-btn" id="drawer-close" aria-label="关闭抽屉">
        <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
      </button>
    </div>
    <div id="drawer-body" class="drawer-body"></div>
  </aside>

  <script type="application/json" id="report-data">${data}</script>
  <script>${REPORT_SCRIPT}</script>
</body>
</html>`;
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
