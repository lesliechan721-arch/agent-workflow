import fs from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { ensure, json, safePath, segment } from '../common.js';
import type { Grade } from '../grader/index.js';
import type { Plan } from '../plan/index.js';
import { REPORT_CSS, REPORT_SCRIPT } from './html-template.js';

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
  comparisons?: readonly unknown[];
}
export interface ReportOptions {
  grade?: string;
  compareGrade?: string;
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

export async function buildHtmlReportModel(runDir: string, options: ReportOptions = {}): Promise<HtmlReportModel> {
  const root = path.resolve(runDir);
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
    const variant = plan.variants.find((v) => v.id === cell.variant)!;
    return {
      ...cell,
      label: cell.label ?? (variant.label ?? variant.id) + ' / ' + (target.label ?? target.id),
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
    comparisons: [],
  };
}

export function renderHtmlReport(model: HtmlReportModel): string {
  const data = escapeInlineJson(model);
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
