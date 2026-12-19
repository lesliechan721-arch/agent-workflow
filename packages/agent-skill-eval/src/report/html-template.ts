const BASE_CSS = `:root {
  --bg-canvas: #fafafa;
  --bg-surface: #ffffff;
  --bg-subtle: #f4f5f7;
  --bg-hover: #f7f8fa;
  --line: #e9ebef;
  --line-strong: #d5d9e2;
  --ink-1: #111318;
  --ink-2: #525866;
  --ink-quiet: #666e7d;
  --accent: #1f5bd8;
  --accent-soft: #eff5ff;
  --accent-line: #c7dbfd;
  --pass-ink: #157347;
  --pass-bar: #16a34a;
  --fail-ink: #b91c1c;
  --fail-soft: #fef2f2;
  --fail-line: #f8d0d0;
  --warn-ink: #9a4d08;
  --warn-soft: #fff8ee;
  --warn-line: #f3d8b0;
  --excl-ink: #5b46b3;
  --excl-soft: #f5f3ff;
  --excl-line: #dcd4fa;
  --font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  --radius-sm: 5px;
  --radius-md: 8px;
  --radius-lg: 10px;
}

*, *::before, *::after {
  box-sizing: border-box;
}

html {
  font-size: 16px;
  color: var(--ink-1);
  background: var(--bg-canvas);
  -webkit-font-smoothing: antialiased;
}

body {
  margin: 0;
  font-family: var(--font-sans);
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--ink-1);
  background: var(--bg-canvas);
  min-height: 100vh;
}

button, input, select {
  font: inherit;
  color: inherit;
}

button:focus-visible,
select:focus-visible,
summary:focus-visible,
input:focus-visible,
[tabindex]:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

`;

const BLIND_CSS = `.blind-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.blind-card {
  background: var(--bg-surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  padding: 14px 16px;
}

.blind-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.blind-head-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 4px;
}

.blind-case { font-size: 13.5px; font-weight: 600; color: var(--ink-1); }

.blind-winner {
  font-size: 12px;
  font-weight: 600;
  color: var(--pass-ink);
  background: #edf8f1;
  padding: 2px 8px;
  border-radius: 4px;
}

.blind-winner.is-tie { color: var(--ink-2); background: var(--bg-subtle); }
.blind-gap { margin: 0; font-size: 12.5px; color: var(--ink-2); }

.blind-revealed {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--line-strong);
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  font-size: 12.5px;
}

.blind-snippets {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.snippet-box {
  flex: 1 1 220px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--bg-canvas);
  font-size: 12.5px;
}

.snippet-head { font-weight: 600; color: var(--ink-1); margin-bottom: 4px; }
.snippet-text { margin: 0; color: var(--ink-2); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }

.blind-gap { white-space: pre-wrap; overflow-wrap: anywhere; }
.blind-winner.is-bias { color: var(--warn-ink); background: var(--warn-soft); }
.blind-totals { font-weight: 600; color: var(--ink-2); margin: 12px 0; }
`;

export const REPORT_CSS = `${BASE_CSS}
.num { font-variant-numeric: tabular-nums; }
.mono { font-family: var(--font-mono); }

.icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  display: inline-block;
  vertical-align: -2px;
}

.icon-sm {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  display: inline-block;
  vertical-align: -1.5px;
}

/* Topbar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--line);
}

.topbar-inner {
  max-width: 1180px;
  margin: 0 auto;
  min-height: 52px;
  padding: 8px 28px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.brand {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.brand-name {
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--ink-1);
  white-space: nowrap;
}

.brand-meta {
  font-size: 12px;
  color: var(--ink-quiet);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 360px;
}

.topbar-right {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-shrink: 0;
}

.regrade-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.regrade-label {
  font-size: 12px;
  color: var(--ink-quiet);
  white-space: nowrap;
}

.regrade-select {
  appearance: none;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  background: var(--bg-surface);
  color: var(--ink-1);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 26px 5px 10px;
  min-height: 30px;
  cursor: pointer;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 16 16' fill='none' stroke='%23525866' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 8px center;
}

.regrade-select.is-compare {
  border-color: var(--accent-line);
  background-color: var(--accent-soft);
  color: var(--accent);
}

/* Main Page Canvas */
.page-a {
  max-width: 1120px;
  margin: 0 auto;
  padding: 36px 28px 68px;
}

/* Host-Shared Trigger & Popover */
.host-trigger {
  appearance: none;
  border: none;
  background: var(--warn-soft);
  color: var(--warn-ink);
  font-size: 12px;
  font-weight: 500;
  padding: 2px 7px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  white-space: nowrap;
  min-height: 24px;
  flex-shrink: 0;
}

.host-trigger:hover { background: #fcebd2; }

.host-popover {
  position: fixed;
  z-index: 60;
  width: min(320px, calc(100vw - 32px));
  background: var(--bg-surface);
  border: 1px solid var(--warn-line);
  border-radius: var(--radius-md);
  padding: 12px 14px;
  box-shadow: 0 10px 30px rgba(17, 19, 24, 0.1);
  color: var(--ink-1);
  font-size: 12.5px;
  line-height: 1.5;
}

.host-popover[hidden] { display: none; }

.host-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  color: var(--warn-ink);
  font-weight: 600;
}

.host-popover-body {
  margin: 0;
  color: var(--ink-2);
}

.icon-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--ink-2);
  width: 28px;
  height: 28px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}

.icon-btn:hover {
  background: var(--bg-subtle);
  color: var(--ink-1);
}

/* Top Score Strip */
.a-score-strip {
  display: grid;
  grid-template-columns: repeat(var(--strip-cols, 4), minmax(0, 1fr));
  gap: 1px;
  background: var(--line);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  overflow: hidden;
  margin-bottom: 32px;
}

.a-score-col {
  padding: 20px 24px;
  min-width: 0;
  background: var(--bg-surface);
}

.a-score-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  min-height: 24px;
}

.a-combo-name {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.a-score-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.a-score-val {
  font-size: 28px;
  font-weight: 600;
  letter-spacing: -0.025em;
  line-height: 1.1;
  color: var(--ink-1);
}

.a-score-val.is-low { color: var(--fail-ink); }
.a-score-val.is-warn { color: var(--warn-ink); }
.a-score-val.is-excl { color: var(--excl-ink); }

.a-score-delta {
  font-size: 12px;
  font-weight: 500;
  color: var(--accent);
}

.a-score-note {
  font-size: 12px;
  color: var(--ink-quiet);
}

.score-bar-track {
  height: 3px;
  border-radius: 2px;
  background: var(--bg-subtle);
  overflow: hidden;
}

.score-bar-fill {
  height: 100%;
  border-radius: 2px;
  background: var(--ink-1);
}

.score-bar-fill.is-top { background: var(--pass-bar); }
.score-bar-fill.is-warn { background: #d97706; }
.score-bar-fill.is-low { background: #dc2626; }
.score-bar-fill.is-excl { background: var(--excl-ink); }

/* Toolbar */
.a-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
  flex-wrap: wrap;
}

.a-toolbar-left {
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
}

.seg-control {
  display: inline-flex;
  align-items: center;
  background: var(--bg-subtle);
  border-radius: 7px;
  padding: 3px;
  gap: 2px;
}

.seg-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--ink-2);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 11px;
  min-height: 28px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
}

.seg-btn:hover { color: var(--ink-1); }

.seg-btn[aria-pressed="true"] {
  background: var(--bg-surface);
  color: var(--ink-1);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(17, 19, 24, 0.07);
}

.toggle-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--ink-2);
  cursor: pointer;
  user-select: none;
  min-height: 28px;
}

.toggle-switch {
  appearance: none;
  width: 32px;
  height: 18px;
  border-radius: 999px;
  background: var(--line-strong);
  position: relative;
  cursor: pointer;
  margin: 0;
  flex-shrink: 0;
  transition: background 120ms ease;
}

.toggle-switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
  transition: transform 120ms ease;
}

.toggle-switch:checked { background: var(--ink-1); }
.toggle-switch:checked::after { transform: translateX(14px); }

.quiet-action {
  appearance: none;
  border: 1px solid var(--line);
  background: var(--bg-surface);
  color: var(--ink-2);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 12px;
  min-height: 30px;
  border-radius: 6px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}

.quiet-action:hover {
  border-color: var(--line-strong);
  color: var(--ink-1);
}

/* Matrix */
.matrix-shell {
  background: var(--bg-surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.matrix-table {
  width: 100%;
  min-width: calc(200px + var(--col-count, 4) * 124px);
  border-collapse: collapse;
  table-layout: fixed;
}

.matrix-table th {
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-quiet);
  text-align: center;
  padding: 15px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--bg-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.matrix-table th:first-child {
  text-align: left;
  width: 24%;
  min-width: 168px;
  padding-left: 24px;
}

.matrix-table td {
  border-bottom: 1px solid var(--line);
  padding: 8px 10px;
  height: 70px;
  vertical-align: middle;
}

.matrix-table tbody tr:last-child td { border-bottom: none; }

.matrix-case-td {
  padding-left: 24px !important;
  padding-right: 16px !important;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--ink-1);
  word-break: break-word;
}

.matrix-empty-td {
  padding: 32px 24px !important;
  text-align: center;
  color: var(--ink-quiet);
  font-size: 13px;
}

.matrix-cell-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  width: 100%;
  min-height: 52px;
  padding: 8px 10px;
  border-radius: 7px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  text-align: center;
  transition: background 100ms ease, border-color 100ms ease;
}

.matrix-cell-btn:hover {
  background: var(--bg-hover);
  border-color: var(--line);
}

.matrix-cell-btn.is-selected {
  border-color: var(--accent) !important;
  box-shadow: 0 0 0 1px var(--accent);
}

.matrix-cell-btn:disabled {
  cursor: default;
  opacity: 0.65;
}

.cell-quiet .cell-main {
  font-size: 14px;
  font-weight: 400;
  color: var(--ink-quiet);
}

.cell-quiet .cell-tag {
  font-size: 11.5px;
  color: var(--ink-quiet);
}

.cell-fail {
  background: var(--fail-soft);
  border-color: var(--fail-line);
}
.cell-fail:hover { background: #fde8e8; border-color: #f3b5b5; }
.cell-fail .cell-main { font-size: 15px; font-weight: 600; color: var(--fail-ink); }
.cell-fail .cell-tag { font-size: 12px; color: var(--fail-ink); }

.cell-warn {
  background: var(--warn-soft);
  border-color: var(--warn-line);
}
.cell-warn:hover { background: #fef1dc; border-color: #eac692; }
.cell-warn .cell-main { font-size: 15px; font-weight: 600; color: var(--warn-ink); }
.cell-warn .cell-tag { font-size: 12px; color: var(--warn-ink); }

.cell-excl {
  background: var(--excl-soft);
  border-color: var(--excl-line);
  border-style: dashed;
}
.cell-excl:hover { background: #ede9fe; }
.cell-excl .cell-main { font-size: 14.5px; font-weight: 600; color: var(--excl-ink); }
.cell-excl .cell-tag { font-size: 12px; color: var(--excl-ink); }

.cell-cost .cell-main { font-size: 13.5px; font-weight: 500; color: var(--ink-1); }
.cell-cost .cell-tag { white-space: normal; font-size: 12px; color: var(--ink-quiet); }

.regrade-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  margin-right: 4px;
  vertical-align: 1px;
}

.cell-tag-regrade {
  color: var(--accent) !important;
  font-weight: 500;
}

.matrix-footnote {
  margin-top: 14px;
  font-size: 12px;
  color: var(--ink-quiet);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

/* Right Slide-Over Drawer */
.drawer-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(17, 19, 24, 0.22);
  z-index: 45;
}

.drawer-backdrop[hidden] { display: none; }

.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(520px, 100vw);
  background: var(--bg-surface);
  border-left: 1px solid var(--line);
  box-shadow: -12px 0 36px rgba(17, 19, 24, 0.08);
  z-index: 50;
  display: flex;
  flex-direction: column;
}

.drawer[hidden] { display: none; }

.drawer-head {
  padding: 18px 24px 16px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}

.drawer-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-1);
  word-break: break-word;
}

.drawer-sub {
  margin: 3px 0 0;
  font-size: 12.5px;
  color: var(--ink-2);
}

.drawer-body {
  padding: 22px 24px 36px;
  overflow-y: auto;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

/* Progressive-Disclosure Evidence Inspector */
.trial-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.trial-tabs {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.trial-btn {
  appearance: none;
  border: 1px solid var(--line);
  background: var(--bg-surface);
  color: var(--ink-2);
  font-size: 12.5px;
  font-weight: 500;
  padding: 4px 10px;
  min-height: 28px;
  border-radius: 5px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.trial-btn:hover { border-color: var(--line-strong); color: var(--ink-1); }

.trial-btn[aria-pressed="true"] {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  display: inline-block;
  flex-shrink: 0;
}

.dot-pass { background: var(--pass-bar); }
.dot-fail { background: var(--fail-ink); }
.dot-excl { background: var(--excl-ink); }
.dot-warn { background: #d97706; }

.trial-meta {
  font-size: 12px;
  color: var(--ink-quiet);
}

.verdict-box {
  padding: 14px 16px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--line);
}

.verdict-box.is-fail { background: var(--fail-soft); border-color: var(--fail-line); }
.verdict-box.is-warn { background: var(--warn-soft); border-color: var(--warn-line); }
.verdict-box.is-excl { background: var(--excl-soft); border-color: var(--excl-line); }
.verdict-box.is-pass { background: #f3faf6; border-color: #c8e6d4; }

.verdict-line {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--ink-1);
  line-height: 1.45;
  word-break: break-word;
}

.verdict-sub {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--ink-2);
  word-break: break-word;
}

.problem-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.problem-item {
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
}

.problem-item.is-fail { border-color: var(--fail-line); }
.problem-item.is-warn { border-color: var(--warn-line); background: var(--warn-soft); }
.problem-item.is-excl { border-color: var(--excl-line); background: var(--excl-soft); }
.problem-item.is-regrade { border-color: var(--accent-line); background: #f9fbff; }

.problem-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-1);
}

.problem-item.is-warn .problem-item-head { color: var(--warn-ink); }

.problem-badges {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.problem-badge {
  font-size: 12px;
  font-weight: 500;
  flex-shrink: 0;
}

.fold-summary-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.unrestricted-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--warn-line);
  background: var(--warn-soft);
  color: var(--warn-ink);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.45;
  white-space: nowrap;
  flex-shrink: 0;
}

.problem-badge.is-fail { color: var(--fail-ink); }
.problem-badge.is-excl { color: var(--excl-ink); }
.problem-badge.is-accent { color: var(--accent); }
.problem-badge.is-muted { color: var(--ink-2); }

.problem-item-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

/* Collapsible Folds */
.fold {
  border-top: 1px solid var(--line);
  padding-top: 12px;
}

.fold summary {
  list-style: none;
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 0;
  user-select: none;
}

.fold summary::-webkit-details-marker { display: none; }
.fold summary:hover { color: var(--ink-1); }

.fold-caret {
  transition: transform 120ms ease;
  color: var(--ink-quiet);
  display: inline-flex;
}

.fold[open] .fold-caret { transform: rotate(90deg); }

.fold-body {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.passed-check-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12.5px;
  color: var(--ink-2);
  word-break: break-word;
}

.passed-check-icon { color: var(--pass-ink); flex-shrink: 0; }
.passed-check-name { font-weight: 500; color: var(--ink-1); }

.turn-item {
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--bg-subtle);
  font-size: 12.5px;
  line-height: 1.5;
}

.turn-item.is-warn { background: var(--warn-soft); border: 1px solid var(--warn-line); }
.turn-item.is-skill { background: var(--accent-soft); border: 1px solid var(--accent-line); }

.turn-role {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
  margin-bottom: 3px;
}

.turn-text {
  margin: 0;
  color: var(--ink-1);
  white-space: pre-wrap;
  word-break: break-word;
}

.turn-tool {
  margin-top: 6px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--ink-2);
  white-space: pre-wrap;
  word-break: break-all;
}

.diff-box {
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-surface);
}

.diff-pre {
  margin: 0;
  padding: 8px 0;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
  overflow-x: auto;
}

.diff-line {
  padding: 1px 10px;
  white-space: pre-wrap;
  word-break: break-word;
}

.diff-add { background: #ecfdf3; color: #14532d; }
.diff-del { background: #fef2f2; color: #991b1b; }
.diff-hunk { background: #f4f5f7; color: var(--ink-quiet); }
.diff-ctx { color: var(--ink-2); }

.trunc-notice {
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--warn-soft);
  border: 1px solid var(--warn-line);
  color: var(--warn-ink);
  font-size: 12px;
  line-height: 1.5;
  word-break: break-all;
}

.tech-meta {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--ink-quiet);
  line-height: 1.65;
  word-break: break-all;
}

${BLIND_CSS}

/* Footer */
.footer {
  max-width: 1120px;
  margin: 0 auto;
  padding: 0 28px 36px;
  font-size: 12px;
  color: var(--ink-quiet);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

/* Responsive */
@media (max-width: 900px) {
  .a-score-strip {
    grid-template-columns: repeat(var(--strip-cols-md, 2), minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .topbar-inner {
    padding: 10px 16px;
    gap: 10px;
  }
  .brand-meta { max-width: 140px; }
  .regrade-label { display: none; }
  .page-a { padding: 22px 16px 52px; }
  .a-score-col { padding: 14px 14px; }
  .a-score-head { flex-wrap: wrap; gap: 4px 6px; margin-bottom: 8px; }
  .a-combo-name { overflow: visible; text-overflow: clip; }
  .a-score-val { font-size: 22px; }
  .a-score-strip { margin-bottom: 20px; }
  .a-toolbar { gap: 10px; }
  .a-toolbar-left { display: contents; }
  .seg-control { order: 1; width: 100%; overflow-x: auto; }
  .toggle-label { order: 2; }
  #open-blind-drawer { order: 3; }
  .seg-btn { flex: 1; padding: 5px 8px; font-size: 12px; }
  .drawer { width: 100vw; }
  .drawer-head, .drawer-body { padding-left: 18px; padding-right: 18px; }
  .footer { padding: 0 16px 28px; }
}`;

const DOM_HELPERS = `  function el(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      if (props.className) node.className = props.className;
      if (props.id) node.id = props.id;
      if (props.text != null) node.textContent = String(props.text);
      if (props.type) node.type = props.type;
      if (props.title) node.title = props.title;
      if (props.disabled) node.disabled = true;
      if (props.checked != null) node.checked = Boolean(props.checked);
      if (props.attrs) {
        Object.keys(props.attrs).forEach(function (k) {
          if (props.attrs[k] != null) node.setAttribute(k, String(props.attrs[k]));
        });
      }
      if (props.style) {
        Object.keys(props.style).forEach(function (k) {
          if (k.indexOf('--') === 0) node.style.setProperty(k, String(props.style[k]));
          else node.style[k] = String(props.style[k]);
        });
      }
    }
    if (Array.isArray(children)) {
      children.forEach(function (child) {
        if (child == null || child === false) return;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      });
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }
`;

// The blind export embeds only this card renderer, never the reveal handlers or matrix script.
const BLIND_CARDS = `
  function buildBlindCard(bp) {
    var view = bp.revealable ? revealView(bp) : {};
    function snippet(side, name) {
      return el('div', { className: 'snippet-box' }, [
        el('div', { className: 'snippet-head', text: name }),
        el('p', { className: 'snippet-text', text: side.snippet })
      ]);
    }
    return el('article', { className: 'blind-card' }, [
      el('div', { className: 'blind-card-top' }, [
        el('div', { className: 'blind-head-line' }, [
          el('span', { className: 'blind-case', text: bp.caseTitle || bp.caseKey }),
          el('span', {
            className: 'blind-winner' + (bp.winner === 'tie' || bp.winner === 'error' ? ' is-tie' : ''),
            text: bp.winnerText
          }),
          bp.positionBiasDetected && el('span', { className: 'blind-winner is-bias', text: '位置偏差' })
        ]),
        view.action
      ]),
      el('p', { className: 'blind-gap', text: bp.summary }),
      view.names,
      el('details', { className: 'fold' }, [
        el('summary', { text: '查看对比片段' }),
        el('div', { className: 'fold-body blind-snippets' }, [
          snippet(bp.sideA, '候选甲'), snippet(bp.sideB, '候选乙')
        ])
      ])
    ]);
  }
  function renderBlindList(host) {
    if (COMPARISONS.some(function (bp) { return bp.revealable; })) renderRevealOverview(host);
    host.appendChild(el('div', { className: 'blind-list' }, COMPARISONS.map(buildBlindCard)));
  }
`;

const REVEAL_ACTIONS = `
  function sourceName(side) {
    return side.label || (COL_MAP[side.cellId] || {}).label || side.cellId;
  }
  function revealView(bp) {
    var shown = Boolean(state.revealedPairs[bp.id]);
    return {
      action: el('button', {
        type: 'button', className: 'quiet-action', text: shown ? '恢复盲评' : '揭晓来源',
        attrs: { 'data-reveal-pair': bp.id, 'aria-pressed': String(shown) }
      }),
      names: shown && el('div', { className: 'blind-revealed' }, [
        el('strong', { text: '候选甲 · ' + sourceName(bp.sideA) }),
        el('strong', { text: '候选乙 · ' + sourceName(bp.sideB) })
      ])
    };
  }
  function allShown() {
    return COMPARISONS.every(function (bp) { return state.revealedPairs[bp.id]; });
  }
  function renderRevealOverview(host) {
    host.appendChild(el('button', {
      type: 'button', className: 'quiet-action', id: 'reveal-all-blind',
      text: allShown() ? '全部恢复双盲' : '全部揭晓来源'
    }));
    if (!allShown()) return;
    var totals = new Map();
    COMPARISONS.forEach(function (bp) {
      ['A', 'B'].forEach(function (side) {
        var name = sourceName(bp['side' + side]);
        var stats = totals.get(name) || { wins: 0, losses: 0, ties: 0 };
        totals.set(name, stats);
        if (bp.winner === 'error') return;
        if (bp.winner === 'tie') stats.ties++;
        else if (bp.winner === side) stats.wins++;
        else stats.losses++;
      });
    });
    totals.forEach(function (stats, name) {
      host.appendChild(el('div', {
        className: 'blind-totals',
        text: name + ' · ' + stats.wins + ' 胜 / ' + stats.losses + ' 负 / ' + stats.ties + ' 平'
      }));
    });
  }
  function toggleReveal(node) {
    var btn = node.closest('[data-reveal-pair]');
    if (btn) {
      var id = btn.getAttribute('data-reveal-pair');
      state.revealedPairs[id] = !state.revealedPairs[id];
    } else if (node.closest('#reveal-all-blind')) {
      var next = !allShown();
      COMPARISONS.forEach(function (bp) { state.revealedPairs[bp.id] = next; });
    } else return false;
    return true;
  }
`;

export const COMPARISON_CSS = `${BASE_CSS}
${BLIND_CSS}
#app { max-width: 960px; margin: auto; padding: clamp(16px, 4vw, 48px); }
h1 { margin: 0; font-size: 24px; }
.blind-list { margin-top: 18px; }
.blind-case { font-size: 16px; }
.blind-gap { line-height: 1.7; }
.fold { margin-top: 14px; }
summary { cursor: pointer; color: var(--accent); margin-bottom: 10px; }
.quiet-action { cursor: pointer; background: var(--bg-surface); color: var(--accent);
  border: 1px solid var(--accent-line); border-radius: 6px; padding: 6px 12px; }
.quiet-action:hover { background: var(--accent-soft); }
`;

export function comparisonScript(blindOnly: boolean) {
  return `(function () {
  'use strict';
  var MODEL = JSON.parse(document.getElementById('report-data').textContent);
  var COMPARISONS = MODEL.comparisons;
  var app = document.getElementById('app');
  ${DOM_HELPERS}
  ${BLIND_CARDS}
  ${blindOnly ? '' : REVEAL_ACTIONS + `
  var state = { revealedPairs: Object.create(null) };
  var COL_MAP = Object.create(null);
  document.addEventListener('click', function (e) {
    if (toggleReveal(e.target)) draw();
  });`}
  function draw() {
    clear(app);
    var s = MODEL.summary;
    app.appendChild(el('h1', { text: MODEL.compareTitle }));
    app.appendChild(el('p', { className: 'blind-totals', text: '${blindOnly ? '纯盲导出模式 · ' : ''}' +
      s.totalPairs + ' 对 · ' + s.decisivePairs + ' 对分出胜负 · ' + s.ties + ' 平局（含 ' +
      s.positionBiasCount + ' 对位置偏差） · ' + s.errorPairs + ' 出错 · ' + s.skippedPairs + ' 跳过' }));
    s.warnings.forEach(function (w) { app.appendChild(el('p', { text: w.message })); });
    renderBlindList(app);
  }
  draw();
})();`;
}

export const REPORT_SCRIPT = `(function () {
  'use strict';

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var raw = document.getElementById('report-data');
  var MODEL = JSON.parse(raw ? raw.textContent : '{}');
  var COLUMNS = Array.isArray(MODEL.columns) ? MODEL.columns : [];
  var COL_MAP = Object.create(null);
  COLUMNS.forEach(function (col) { COL_MAP[col.id] = col; });

  var GRADES = Array.isArray(MODEL.grades) ? MODEL.grades : [];
  var GRADE_MAP = Object.create(null);
  GRADES.forEach(function (g) { GRADE_MAP[g.gradeId] = g; });
  var COMPARISONS = Array.isArray(MODEL.comparisons) ? MODEL.comparisons : [];
  var EVIDENCE = MODEL.evidence || Object.create(null);

  var BASELINE_ID = (function () {
    if (MODEL.compareGradeId && GRADE_MAP[MODEL.compareGradeId]) return MODEL.compareGradeId;
    if (GRADES.length > 1) {
      if (GRADE_MAP.v1) return 'v1';
      return GRADES[GRADES.length - 1].gradeId === MODEL.gradeId ? GRADES[0].gradeId : GRADES[GRADES.length - 1].gradeId;
    }
    return null;
  })();

  var state = {
    gradeId: (MODEL.gradeId && GRADE_MAP[MODEL.gradeId]) ? MODEL.gradeId : (GRADES[0] ? GRADES[0].gradeId : ''),
    metric: 'rate',
    onlyIssues: false,
    drawerMode: null,
    drawerCaseKey: null,
    drawerColId: null,
    drawerTrialIdx: 0,
    revealedPairs: Object.create(null)
  };

  var appEl = document.getElementById('app');
  var brandMeta = document.getElementById('brand-meta');
  var regradeSelect = document.getElementById('regrade-select');
  var footerLeft = document.getElementById('footer-left');
  var footerRight = document.getElementById('footer-right');
  var hostPopover = document.getElementById('host-popover');
  var hostPopoverTitle = document.getElementById('host-popover-title');
  var hostPopoverText = document.getElementById('host-popover-text');
  var drawerEl = document.getElementById('drawer');
  var drawerBackdrop = document.getElementById('drawer-backdrop');
  var drawerTitle = document.getElementById('drawer-title');
  var drawerSub = document.getElementById('drawer-sub');
  var drawerBody = document.getElementById('drawer-body');
  var lastTriggerEl = null;
  var activeHostBtn = null;

${DOM_HELPERS}

  function svgIcon(kind, cls) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', cls || 'icon-sm');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    function addPath(d) {
      var p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    if (kind === 'warn') {
      addPath('M8 2.4L14 13H2L8 2.4z');
      addPath('M8 6.5v2.8M8 11.2h.01');
    } else if (kind === 'check') {
      addPath('M3.2 8.4l3 3 6.6-6.6');
    } else if (kind === 'chevR') {
      addPath('M6 4l4 4-4 4');
    } else if (kind === 'scale') {
      addPath('M8 2.4v11.2M4.8 13.6h6.4M3 5.2h10M3.5 5.2L2 9h3L3.5 5.2zM12.5 5.2L11 9h3l-1.5-3.8z');
    } else if (kind === 'eye') {
      addPath('M1.8 8s2.2-4 6.2-4 6.2 4 6.2 4-2.2 4-6.2 4-6.2-4-6.2-4z');
      var c = document.createElementNS(SVG_NS, 'circle');
      c.setAttribute('cx', '8');
      c.setAttribute('cy', '8');
      c.setAttribute('r', '1.7');
      svg.appendChild(c);
    } else if (kind === 'close') {
      addPath('M4 4l8 8M12 4l-8 8');
    }
    return svg;
  }

  function activeGrade() {
    return GRADE_MAP[state.gradeId] || GRADES[0] || { gradeId: 'v1', summary: { k: 1 }, cells: {}, trials: [], cases: [] };
  }

  function baselineGrade() {
    if (!BASELINE_ID || BASELINE_ID === state.gradeId) return null;
    return GRADE_MAP[BASELINE_ID] || null;
  }

  function statusLabel(status) {
    if (status === 'passed' || status === 'pass') return '通过';
    if (status === 'failed' || status === 'fail') return '未通过';
    if (status === 'unscored') return '未评分';
    if (status === 'error') return '出错';
    if (status === 'skipped-short-circuit') return '短路跳过';
    return String(status || '未知');
  }

  function isolationLabel(level) {
    if (level === 'strict') return '完全隔离';
    if (level === 'project-only') return '项目隔离';
    if (level === 'host-shared') return '共享宿主机';
    return level || '未知隔离';
  }

  function checkKindLabel(kind) {
    var map = {
      'file-exact': '文件精确比对',
      'file-diff-scope': '工作区变更范围',
      'file-match': '文件内容匹配',
      'json-assert': 'JSON 断言',
      'command': '命令检查',
      'trigger-loaded': 'Skill 触发加载',
      'tool-trace': '工具调用轨迹',
      'judge-rubric': '语义评判'
    };
    return map[kind] || kind;
  }

  function formatDuration(ms) {
    if (ms == null || !isFinite(ms)) return '—';
    if (ms >= 1000) return (ms / 1000).toFixed(1) + 's';
    return Math.round(ms) + 'ms';
  }

  function totalTokens(usage) {
    if (!usage) return 0;
    return (usage.inputTokens || 0) + (usage.outputTokens || 0) + (usage.thinkingTokens || 0);
  }

  function formatUsageCost(usage, divisor) {
    function cost(item) {
      if (item && typeof item.costUsd === 'number') return '$' + (item.costUsd / divisor).toFixed(3);
      var tok = totalTokens(item);
      if (!tok) return '—';
      var avg = Math.round(tok / divisor);
      return avg >= 1000 ? (avg / 1000).toFixed(1) + 'k tok' : avg + ' tok';
    }
    if (!usage) return '—';
    return '被测 ' + cost(usage.subject) + ' · 模拟用户 ' + cost(usage.userSimulator) + ' · 评判 ' + cost(usage.grader);
  }

  function formatBytes(bytes) {
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KiB';
    return bytes + ' B';
  }

  function trialsForCell(grade, caseKey, colId) {
    return (grade.trials || []).filter(function (t) {
      return t.caseKey === caseKey && t.cellId === colId;
    }).sort(function (a, b) {
      return (a.attempt || 0) - (b.attempt || 0);
    });
  }

  function findMatchingTrial(grade, trial) {
    if (!grade) return null;
    var list = grade.trials || [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (item.caseKey === trial.caseKey && item.cellId === trial.cellId && item.attempt === trial.attempt) {
        return item;
      }
    }
    return null;
  }

  function trialIsRegraded(trial) {
    var base = baselineGrade();
    if (!base) return false;
    var prev = findMatchingTrial(base, trial);
    return Boolean(prev && prev.status !== trial.status);
  }

  function hostReasonForColumn(grade, colId) {
    var trials = (grade.trials || []).filter(function (t) { return t.cellId === colId; });
    for (var i = 0; i < trials.length; i++) {
      var diags = (trials[i].meta && trials[i].meta.diagnostics) || [];
      for (var j = 0; j < diags.length; j++) {
        if (String(diags[j]).toLowerCase().indexOf('host-shared') !== -1) {
          return String(diags[j]);
        }
      }
    }
    return '该组合在共享宿主机模式下运行，复用了宿主机认证或用户目录，可能受残留用户 Skill 干扰。';
  }

  function columnIsolation(grade, colId) {
    var cellSummary = grade.cells && grade.cells[colId];
    if (cellSummary && cellSummary.hostShared) return 'host-shared';
    var trials = (grade.trials || []).filter(function (t) { return t.cellId === colId && t.meta; });
    if (trials.length > 0) return trials[0].meta.isolation || 'strict';
    return 'strict';
  }

  function formatRatePct(rawRate, failedCount) {
    if (rawRate == null) return null;
    var pct = Math.round(rawRate * 100);
    if (failedCount > 0 && pct === 100) return Math.min(99, Math.floor(rawRate * 100));
    return pct;
  }

  function computeCellView(grade, caseKey, colId) {
    var trials = trialsForCell(grade, caseKey, colId);
    var cellSummary = grade.cells && grade.cells[colId];
    var caseStat = cellSummary && Array.isArray(cellSummary.cases)
      ? cellSummary.cases.find(function (c) { return c.caseKey === caseKey; })
      : null;

    if (!trials.length && !caseStat) {
      return {
        applicable: false,
        trials: [],
        rate: null,
        passAtK: null,
        passPowerK: null,
        passed: 0,
        failed: 0,
        unscored: 0,
        error: 0,
        shortC: 0,
        hostFail: 0,
        regraded: 0,
        isClean100: true,
        hasIssue: false,
        tone: 'quiet',
        tag: '',
        isRegradeTag: false,
        medianDurationMs: null,
        costText: '—'
      };
    }

    var passed = caseStat ? caseStat.passed : trials.filter(function (t) { return t.status === 'passed'; }).length;
    var failed = caseStat ? caseStat.failed : trials.filter(function (t) { return t.status === 'failed'; }).length;
    var unscored = caseStat ? caseStat.unscoredCount : trials.filter(function (t) { return t.status === 'unscored'; }).length;
    var error = caseStat ? caseStat.errorCount : trials.filter(function (t) { return t.status === 'error'; }).length;
    var shortC = caseStat ? caseStat.shortCircuitedCount : trials.filter(function (t) {
      return (t.checks || []).some(function (ck) { return ck.status === 'skipped-short-circuit'; });
    }).length;
    var hostFail = trials.filter(function (t) {
      return t.status === 'failed' && t.meta && t.meta.isolation === 'host-shared';
    }).length;
    var regraded = trials.filter(trialIsRegraded).length;
    var valid = passed + failed;
    var rawRate = caseStat
      ? caseStat.validPassRate
      : (valid > 0 ? passed / valid : null);
    var rate = formatRatePct(rawRate, failed);
    var passAtK = caseStat ? caseStat.passAtK : null;
    var passPowerK = caseStat ? caseStat.passPowerK : null;
    var isClean100 = failed === 0 && passed > 0 && unscored === 0 && error === 0 && regraded === 0;
    var hasIssue = !isClean100;

    var tone = 'quiet';
    var tag = '';
    var isRegradeTag = false;
    if (regraded > 0) {
      tone = rate === 0 ? 'fail' : 'warn';
      tag = '改判';
      isRegradeTag = true;
    } else if (error > 0) {
      tone = 'fail';
      tag = error + '出错';
    } else if (unscored > 0 && failed === 0) {
      tone = 'excl';
      tag = unscored + '未评分';
    } else if (hostFail > 0) {
      tone = 'warn';
      tag = '干扰';
    } else if (shortC > 0) {
      tone = 'fail';
      tag = '短路';
    } else if (failed > 0) {
      tone = 'fail';
      tag = failed + '未过';
    }

    var medianDurationMs = caseStat ? caseStat.medianDurationMs : null;
    var costText = caseStat
      ? formatUsageCost(caseStat.usage, trials.length || 1)
      : '—';

    return {
      applicable: true,
      trials: trials,
      rate: rate,
      passAtK: passAtK,
      passPowerK: passPowerK,
      passed: passed,
      failed: failed,
      unscored: unscored,
      error: error,
      shortC: shortC,
      hostFail: hostFail,
      regraded: regraded,
      isClean100: isClean100,
      hasIssue: hasIssue,
      tone: tone,
      tag: tag,
      isRegradeTag: isRegradeTag,
      medianDurationMs: medianDurationMs,
      costText: costText
    };
  }

  function caseHasAnyIssue(grade, caseKey) {
    return COLUMNS.some(function (col) {
      return computeCellView(grade, caseKey, col.id).hasIssue;
    });
  }

  function firstFocusTrialIndex(trials) {
    for (var i = 0; i < trials.length; i++) {
      if (trialIsRegraded(trials[i])) return i;
    }
    for (var j = 0; j < trials.length; j++) {
      if (trials[j].status !== 'passed') return j;
    }
    return 0;
  }

  function parseTrajectory(text) {
    if (!text || !text.trim()) return [];
    var items = [];
    var lines = text.split(/\\r?\\n/);
    lines.forEach(function (line) {
      if (!line.trim()) return;
      try {
        var evt = JSON.parse(line);
        if (evt.type === 'user_turn') {
          var userLabel = '第 ' + (evt.turnIndex || 1) + ' 轮 · 用户';
          if (evt.source === 'simulated-user') {
            userLabel += '（模拟用户）';
          } else if (evt.source === 'scripted') {
            var branchTag = evt.branchIndex === 'default'
              ? ' · 默认分支'
              : (typeof evt.branchIndex === 'number' ? ' · 分支 #' + (evt.branchIndex + 1) : '');
            userLabel += '（脚本' + branchTag + '）';
          }
          items.push({
            role: userLabel,
            text: evt.text || '',
            tool: evt.simulatorReason ? '模拟原因：' + evt.simulatorReason : '',
            tone: ''
          });
        } else if (evt.type === 'user_simulator_stop') {
          items.push({
            role: '模拟用户停止 · 第 ' + (evt.turnIndex || 1) + ' 轮',
            text: evt.simulatorReason || '模拟用户判定结束对话',
            tone: ''
          });
        } else if (evt.type === 'turn_end') {
          items.push({
            role: '第 ' + (evt.turnIndex || 1) + ' 轮 · Agent (' + (evt.stopReason || 'completed') + ')',
            text: evt.finalText || '',
            tone: evt.stopReason === 'failed' || evt.stopReason === 'stop-policy' ? 'is-warn' : ''
          });
        } else if (evt.type === 'tool_call') {
          var inputStr = evt.input !== undefined ? JSON.stringify(evt.input) : '';
          items.push({
            role: '工具调用 · 第 ' + (evt.turnIndex || 1) + ' 轮',
            text: evt.name || 'tool',
            tool: inputStr.length > 400 ? inputStr.slice(0, 400) + '…' : inputStr,
            tone: ''
          });
        } else if (evt.type === 'skill_load') {
          items.push({
            role: 'Skill 加载 · 第 ' + (evt.turnIndex || 1) + ' 轮',
            text: (evt.skillName || '') + (evt.source ? ' (' + evt.source + ')' : ''),
            tool: evt.path || '',
            tone: 'is-skill'
          });
        } else if (evt.type === 'diagnostic') {
          items.push({
            role: '诊断 · ' + (evt.code || 'info'),
            text: evt.message || '',
            tone: 'is-warn'
          });
        }
      } catch (_err) {
        items.push({ role: '原始轨迹行', text: line, tone: '' });
      }
    });
    return items;
  }

  function buildTruncationNotice(fileInfo, label) {
    return el('div', { className: 'trunc-notice mono' }, [
      label + '超出内联上限（已截断至 64 KiB，原大小 ' + formatBytes(fileInfo.bytes) + '）。完整文件：' + fileInfo.path
    ]);
  }

  function buildDiffViewer(diffInfo) {
    var nodes = [];
    if (diffInfo.truncated) {
      nodes.push(buildTruncationNotice(diffInfo, '工作区 Diff '));
    }
    var pre = el('pre', { className: 'diff-pre' });
    var lines = (diffInfo.text || '').split(/\\r?\\n/);
    lines.forEach(function (line) {
      var cls = 'diff-ctx';
      if (line.indexOf('+++') === 0 || line.indexOf('---') === 0 || line.indexOf('@@') === 0) cls = 'diff-hunk';
      else if (line.indexOf('+') === 0) cls = 'diff-add';
      else if (line.indexOf('-') === 0) cls = 'diff-del';
      pre.appendChild(el('div', { className: 'diff-line ' + cls, text: line }));
    });
    nodes.push(el('div', { className: 'diff-box' }, [pre]));
    return nodes;
  }

  function buildVerdict(trial, regraded, prevTrial) {
    var checks = trial.checks || [];
    var failedChecks = checks.filter(function (c) { return c.status === 'fail'; });
    var errorChecks = checks.filter(function (c) { return c.status === 'error'; });
    var unscoredChecks = checks.filter(function (c) { return c.status === 'unscored'; });
    var shortCircuited = checks.some(function (c) { return c.status === 'skipped-short-circuit'; });
    var passedCount = checks.filter(function (c) { return c.status === 'pass'; }).length;
    var judgePassed = checks.find(function (c) { return c.kind === 'judge-rubric' && c.status === 'pass'; });

    var line = '';
    var sub = '';
    if (regraded && prevTrial) {
      line = '离线重评改判（' + statusLabel(prevTrial.status) + ' → ' + statusLabel(trial.status) + '）。';
    } else if (trial.status === 'error') {
      var errCode = trial.code || (errorChecks[0] && errorChecks[0].code) || 'executionFailed';
      line = '运行或评判出错（' + errCode + '），不计入通过率分母。';
    } else if (trial.status === 'unscored') {
      var uCode = trial.code || (unscoredChecks[0] && unscoredChecks[0].code) || 'unscored';
      line = '本次试验未评分（' + uCode + '），不计入通过率分母。';
    } else if (trial.status === 'failed') {
      var names = failedChecks.map(function (c) { return c.id; }).join('、') || '必选检查';
      if (shortCircuited) {
        line = '必选机械检查未通过（' + names + '），已短路省评。';
      } else if (trial.meta && trial.meta.isolation === 'host-shared') {
        line = '共享宿主机下未通过（' + names + '），可能受宿主残留影响。';
      } else {
        line = '未通过：' + names + '。';
      }
    } else {
      line = '全部必选检查通过（通过 ' + passedCount + ' 项）。';
    }

    if (shortCircuited) {
      sub = '必选机械检查失败后已跳过语义评判（0 次模型评判调用）。';
    } else if (trial.status === 'passed' && judgePassed) {
      var scoreTxt = judgePassed.score != null ? '评分 ' + judgePassed.score + '：' : '';
      sub = scoreTxt + (judgePassed.evidence || '语义评判通过');
    } else if (trial.meta && trial.meta.truncatedByStopPolicy) {
      sub = '试验按 stopPolicy 提前停止，尾部依赖检查将记未评分。';
    }
    return { line: line, sub: sub };
  }

${REVEAL_ACTIONS}
${BLIND_CARDS}

  function renderDrawerCell(grade, caseObj, col) {
    var trials = trialsForCell(grade, caseObj.caseKey, col.id);
    if (!trials.length) {
      clear(drawerBody);
      drawerBody.appendChild(el('p', { className: 'verdict-sub', text: '该组合未运行此用例。' }));
      return;
    }
    if (state.drawerTrialIdx < 0 || state.drawerTrialIdx >= trials.length) {
      state.drawerTrialIdx = 0;
    }
    var t = trials[state.drawerTrialIdx];
    var base = baselineGrade();
    var prevTrial = base ? findMatchingTrial(base, t) : null;
    var regraded = Boolean(prevTrial && prevTrial.status !== t.status);
    var checks = t.checks || [];
    var failedOrAbnormalChecks = checks.filter(function (ck) {
      return ck.status === 'fail' || ck.status === 'error' || ck.status === 'unscored';
    });
    var passedChecks = checks.filter(function (ck) { return ck.status === 'pass'; });
    var judgeCalls = checks.filter(function (ck) {
      return ck.kind === 'judge-rubric' && ck.status !== 'skipped-short-circuit';
    }).length;
    var ev = (t.trialPath && EVIDENCE[t.trialPath]) || null;

    clear(drawerBody);

    // 1. Trial tabs + timing/cost summary
    var trialTabs = el('div', { className: 'trial-tabs', attrs: { role: 'group', 'aria-label': '选择试验次数' } });
    trials.forEach(function (tr, idx) {
      var dotCls = tr.status === 'passed' ? 'dot-pass'
        : (tr.status === 'unscored' || tr.status === 'error') ? 'dot-excl'
        : (tr.meta && tr.meta.isolation === 'host-shared') ? 'dot-warn'
        : 'dot-fail';
      trialTabs.appendChild(el('button', {
        type: 'button',
        className: 'trial-btn num',
        attrs: {
          'data-pick-trial': String(idx),
          'aria-pressed': idx === state.drawerTrialIdx ? 'true' : 'false'
        }
      }, [
        el('span', { className: 'dot ' + dotCls, attrs: { 'aria-hidden': 'true' } }),
        '#' + (tr.attempt != null ? tr.attempt : '—')
      ]));
    });

    var graderUsage = {};
    checks.forEach(function (ck) {
      if (ck.usage) {
        ['inputTokens', 'outputTokens', 'thinkingTokens', 'costUsd'].forEach(function (k) {
          if (typeof ck.usage[k] === 'number') graderUsage[k] = (graderUsage[k] || 0) + ck.usage[k];
        });
      }
    });
    var metaText = [
      formatDuration(t.meta && t.meta.timing ? t.meta.timing.durationMs : null),
      formatUsageCost({
        subject: t.meta && t.meta.executionUsage,
        userSimulator: t.meta && t.meta.usage && t.meta.usage.userSimulator,
        grader: graderUsage
      }, 1),
      judgeCalls + ' 次评判'
    ].join(' · ');

    drawerBody.appendChild(el('div', { className: 'trial-bar' }, [
      trialTabs,
      el('span', { className: 'trial-meta num', text: metaText })
    ]));

    // 2. One-sentence core verdict
    var verdict = buildVerdict(t, regraded, prevTrial);
    var verdictTone = t.status === 'passed' ? 'is-pass'
      : (t.status === 'unscored' || t.status === 'error') ? 'is-excl'
      : (t.meta && t.meta.isolation === 'host-shared') ? 'is-warn'
      : 'is-fail';
    var verdictChildren = [el('p', { className: 'verdict-line', text: verdict.line })];
    if (verdict.sub) verdictChildren.push(el('p', { className: 'verdict-sub', text: verdict.sub }));
    drawerBody.appendChild(el('div', { className: 'verdict-box ' + verdictTone }, verdictChildren));

    // 3. Expanded anomaly cards ONLY (regrade / host risk / failed / error / unscored)
    var problemNodes = [];
    if (regraded && prevTrial) {
      problemNodes.push(el('div', { className: 'problem-item is-regrade' }, [
        el('div', { className: 'problem-item-head' }, [
          el('span', null, [
            el('span', { className: 'regrade-dot', attrs: { 'aria-hidden': 'true' } }),
            '离线重评改判'
          ]),
          el('span', { className: 'problem-badge is-accent num', text: base.gradeId + ' → ' + grade.gradeId })
        ]),
        el('p', {
          className: 'problem-item-desc',
          text: '终态由「' + statusLabel(prevTrial.status) + '」变为「' + statusLabel(t.status) + '」（零次重跑被测 Agent）。'
        })
      ]));
    }

    if (t.meta && t.meta.isolation === 'host-shared' && (t.status !== 'passed' || (t.meta.diagnostics && t.meta.diagnostics.length > 0))) {
      var hostDiag = (t.meta.diagnostics || []).filter(function (d) {
        return String(d).toLowerCase().indexOf('host-shared') !== -1;
      }).join('；') || '共享宿主机运行，用户目录残留 Skill 或凭据可能影响行为。';
      problemNodes.push(el('div', { className: 'problem-item is-warn' }, [
        el('div', { className: 'problem-item-head' }, [
          el('span', null, [svgIcon('warn'), ' 共享宿主机风险'])
        ]),
        el('p', { className: 'problem-item-desc', text: hostDiag })
      ]));
    }

    failedOrAbnormalChecks.forEach(function (ck) {
      var badge = ck.status === 'unscored' ? '未评分'
        : ck.status === 'error' ? (ck.kind === 'judge-rubric' ? '评判出错' : '检查出错')
        : (ck.kind === 'judge-rubric' ? '评判未通过' : '机械检查未通过');
      var itemCls = ck.status === 'unscored' ? 'is-excl' : 'is-fail';
      var badgeCls = ck.status === 'unscored' ? 'is-excl' : 'is-fail';
      var detailParts = [];
      if (ck.resolvedJudge) detailParts.push(judgeLabel(ck.resolvedJudge));
      if (ck.score != null) detailParts.push('评分：' + ck.score);
      if (ck.code) detailParts.push('代码：' + ck.code);
      if (ck.evidence) detailParts.push(ck.evidence);
      if (ck.diagnostic) detailParts.push(ck.diagnostic);
      if (!ck.required) detailParts.push('（可选检查，不影响通过率分母）');
      if (!detailParts.length) detailParts.push(checkKindLabel(ck.kind) + '未满足预期条件。');

      var badgeGroup = [];
      if (ck.kind === 'judge-rubric' && ck.unrestricted) {
        badgeGroup.push(el('span', {
          className: 'unrestricted-badge',
          title: '经显式放行的非受限评判通道（存在提示注入风险）',
          text: '非受限'
        }));
      }
      badgeGroup.push(el('span', { className: 'problem-badge ' + badgeCls, text: badge }));

      problemNodes.push(el('div', { className: 'problem-item ' + itemCls }, [
        el('div', { className: 'problem-item-head' }, [
          el('span', { text: ck.id + ' · ' + checkKindLabel(ck.kind) }),
          el('span', { className: 'problem-badges' }, badgeGroup)
        ]),
        el('p', { className: 'problem-item-desc', text: detailParts.join(' · ') })
      ]));
    });

    if (t.code && failedOrAbnormalChecks.length === 0 && (t.status === 'error' || t.status === 'unscored')) {
      var extraDiag = (t.meta && t.meta.diagnostics && t.meta.diagnostics.length)
        ? t.meta.diagnostics.join('\\n')
        : '状态码：' + t.code;
      problemNodes.push(el('div', { className: 'problem-item ' + (t.status === 'unscored' ? 'is-excl' : 'is-fail') }, [
        el('div', { className: 'problem-item-head' }, [
          el('span', { text: t.status === 'unscored' ? '未评分说明' : '执行异常' }),
          el('span', { className: 'problem-badge ' + (t.status === 'unscored' ? 'is-excl' : 'is-fail'), text: t.code })
        ]),
        el('p', { className: 'problem-item-desc', text: extraDiag })
      ]));
    }

    if (problemNodes.length > 0) {
      drawerBody.appendChild(el('div', { className: 'problem-list' }, problemNodes));
    }

    // 4. Fold 1: Passed checks (collapsed by default)
    if (passedChecks.length > 0) {
      var passedBody = el('div', { className: 'fold-body' });
      var hasUnrestrictedPassed = false;
      passedChecks.forEach(function (ck) {
        var note = [checkKindLabel(ck.kind)];
        if (ck.resolvedJudge) note.push(judgeLabel(ck.resolvedJudge));
        if (ck.score != null) note.push('评分 ' + ck.score);
        if (ck.evidence) note.push(ck.evidence);
        var rowContent = [el('span', { className: 'passed-check-name', text: ck.id })];
        if (ck.kind === 'judge-rubric' && ck.unrestricted) {
          hasUnrestrictedPassed = true;
          rowContent.push(' ');
          rowContent.push(el('span', {
            className: 'unrestricted-badge',
            title: '经显式放行的非受限评判通道（存在提示注入风险）',
            text: '非受限'
          }));
        }
        rowContent.push(' — ' + note.join(' · '));
        passedBody.appendChild(el('div', { className: 'passed-check-row' }, [
          el('span', { className: 'passed-check-icon' }, [svgIcon('check')]),
          el('span', null, rowContent)
        ]));
      });
      var passedSummaryChildren = [el('span', { text: '已通过 ' + passedChecks.length + ' 项检查' })];
      if (hasUnrestrictedPassed) {
        passedSummaryChildren.push(el('span', {
          className: 'unrestricted-badge',
          title: '含经显式放行的非受限评判通过项',
          text: '非受限'
        }));
      }
      drawerBody.appendChild(el('details', { className: 'fold' }, [
        el('summary', null, [
          el('span', { className: 'fold-summary-title' }, passedSummaryChildren),
          el('span', { className: 'fold-caret' }, [svgIcon('chevR')])
        ]),
        passedBody
      ]));
    }

    // 5. Fold 2: Trajectory & Final Output (collapsed by default)
    if (ev && ((ev.trajectory && (ev.trajectory.text || ev.trajectory.truncated)) || (ev.finalOutput && (ev.finalOutput.text || ev.finalOutput.truncated)))) {
      var steps = parseTrajectory(ev.trajectory ? ev.trajectory.text : '');
      var trajBody = el('div', { className: 'fold-body' });
      if (ev.trajectory && ev.trajectory.truncated) {
        trajBody.appendChild(buildTruncationNotice(ev.trajectory, '对话轨迹 '));
      }
      steps.forEach(function (step) {
        var children = [
          el('div', { className: 'turn-role', text: step.role }),
          el('p', { className: 'turn-text', text: step.text })
        ];
        if (step.tool) children.push(el('div', { className: 'turn-tool', text: step.tool }));
        trajBody.appendChild(el('div', { className: 'turn-item ' + (step.tone || '') }, children));
      });
      if (ev.finalOutput && (ev.finalOutput.text || ev.finalOutput.truncated)) {
        if (ev.finalOutput.truncated) {
          trajBody.appendChild(buildTruncationNotice(ev.finalOutput, '最终输出 '));
        }
        if (ev.finalOutput.text) {
          trajBody.appendChild(el('div', { className: 'turn-item' }, [
            el('div', { className: 'turn-role', text: '最终输出（final-output.md）' }),
            el('p', { className: 'turn-text', text: ev.finalOutput.text })
          ]));
        }
      }
      drawerBody.appendChild(el('details', { className: 'fold' }, [
        el('summary', null, [
          el('span', { text: '查看对话与工具轨迹（' + steps.length + ' 步）' }),
          el('span', { className: 'fold-caret' }, [svgIcon('chevR')])
        ]),
        trajBody
      ]));
    }

    // 6. Fold 3: Frozen Workspace Diff (collapsed by default)
    if (ev && ev.diff && (ev.diff.text || ev.diff.truncated)) {
      drawerBody.appendChild(el('details', { className: 'fold' }, [
        el('summary', null, [
          el('span', { text: '查看冻结工作区 Diff' }),
          el('span', { className: 'fold-caret' }, [svgIcon('chevR')])
        ]),
        el('div', { className: 'fold-body' }, buildDiffViewer(ev.diff))
      ]));
    }

    // 7. Fold 4: Case A/B Blind Comparisons (only if comparisons exist)
    var caseComparisons = COMPARISONS.filter(function (bp) { return bp.caseKey === caseObj.caseKey; });
    if (caseComparisons.length > 0) {
      drawerBody.appendChild(el('details', { className: 'fold' }, [
        el('summary', null, [
          el('span', { text: '本题 A/B 盲评（' + caseComparisons.length + ' 组）' }),
          el('span', { className: 'fold-caret' }, [svgIcon('chevR')])
        ]),
        el('div', { className: 'fold-body' }, caseComparisons.map(buildBlindCard))
      ]));
    }

    // 8. Fold 5: Isolation & Raw Technical Paths (collapsed by default)
    var techLines = [];
    if (t.meta) {
      techLines.push('隔离：' + isolationLabel(t.meta.isolation) + ' · 驱动：' + t.meta.driverId + (t.meta.driverVersion ? ' ' + t.meta.driverVersion : ''));
      techLines.push('模型：请求=' + modelLabel(t.meta.requestedModel, t.meta.requestedEffort) + ' / 观测=' + (t.meta.observedModel || '未回报'));
      if (t.meta.effectiveObservability) {
        techLines.push('观测：toolTrace=' + t.meta.effectiveObservability.toolTrace + ', skillLoad=' + t.meta.effectiveObservability.skillLoadObservability + ', streamComplete=' + String(t.meta.streamComplete));
      }
      if (t.meta.diagnostics && t.meta.diagnostics.length) {
        techLines.push('诊断：' + t.meta.diagnostics.join(' | '));
      }
    }
    techLines.push('用例键：' + t.caseKey);
    if (t.trialPath) techLines.push('试验目录：' + t.trialPath);
    if (ev && ev.diff) techLines.push('Diff 文件：' + ev.diff.path);
    if (ev && ev.trajectory) techLines.push('轨迹文件：' + ev.trajectory.path);
    techLines.push('评判摘要：' + t.gradingDigest);

    var techBody = el('div', { className: 'fold-body tech-meta' });
    techLines.forEach(function (line) {
      techBody.appendChild(el('div', { text: line }));
    });
    drawerBody.appendChild(el('details', { className: 'fold' }, [
      el('summary', null, [
        el('span', { text: '隔离模式与原始路径' }),
        el('span', { className: 'fold-caret' }, [svgIcon('chevR')])
      ]),
      techBody
    ]));
  }

  function syncDrawer() {
    if (!state.drawerMode) {
      drawerEl.hidden = true;
      drawerBackdrop.hidden = true;
      return;
    }
    drawerEl.hidden = false;
    drawerBackdrop.hidden = false;

    var grade = activeGrade();
    if (state.drawerMode === 'cell') {
      var caseObj = (grade.cases || []).find(function (c) { return c.caseKey === state.drawerCaseKey; });
      var col = COL_MAP[state.drawerColId];
      if (!caseObj || !col) {
        closeDrawer();
        return;
      }
      var st = computeCellView(grade, caseObj.caseKey, col.id);
      var iso = columnIsolation(grade, col.id);
      drawerTitle.textContent = caseObj.title || caseObj.caseKey;
      drawerSub.textContent = col.label + ' · ' + isolationLabel(iso) + ' · 通过率 ' + (st.rate != null ? st.rate + '%' : '—');
      renderDrawerCell(grade, caseObj, col);
    } else if (state.drawerMode === 'blind' && COMPARISONS.length > 0) {
      drawerTitle.textContent = 'A/B 双盲对比（' + COMPARISONS.length + '）';
      drawerSub.textContent = '匿名化与位置偏差校正对比 · 点击揭晓对应组合';
      clear(drawerBody);
      renderBlindList(drawerBody);
    }
  }

  function closeDrawer() {
    state.drawerMode = null;
    syncDrawer();
    render();
    if (lastTriggerEl && document.contains(lastTriggerEl)) lastTriggerEl.focus();
  }

  function closeHostPopover() {
    if (hostPopover.hidden) return;
    hostPopover.hidden = true;
    if (activeHostBtn) {
      activeHostBtn.setAttribute('aria-expanded', 'false');
      activeHostBtn = null;
    }
  }

  function openHostPopover(btn, colId) {
    var col = COL_MAP[colId];
    if (!col) return;
    if (activeHostBtn === btn && !hostPopover.hidden) {
      closeHostPopover();
      return;
    }
    closeHostPopover();
    activeHostBtn = btn;
    btn.setAttribute('aria-expanded', 'true');
    hostPopoverTitle.textContent = col.label + ' · 共享宿主机';
    hostPopoverText.textContent = hostReasonForColumn(activeGrade(), colId);
    hostPopover.hidden = false;

    var rect = btn.getBoundingClientRect();
    var popW = hostPopover.offsetWidth || 300;
    var left = rect.left;
    if (left + popW > window.innerWidth - 16) {
      left = Math.max(16, window.innerWidth - popW - 16);
    }
    var top = Math.min(window.innerHeight - 110, rect.bottom + 8);
    hostPopover.style.left = left + 'px';
    hostPopover.style.top = top + 'px';
  }

  function modelLabel(model, effort) {
    return (model || '默认') + (effort ? '@' + effort : '');
  }

  function judgeLabel(agent) {
    return agent.driver + (agent.acpPreset ? '/' + agent.acpPreset : '') + ':' + modelLabel(agent.model, agent.effort);
  }

  function syncTopbar() {
    var judges = (activeGrade().resolvedJudges || []).map(function (entry) {
      return judgeLabel(entry.agent) + ' (' + entry.source + ')';
    });
    if (brandMeta) {
      brandMeta.textContent = (MODEL.runName || '') + (judges.length ? ' · 评判器 ' + judges.join('、') : '');
      brandMeta.title = brandMeta.textContent;
    }
    clear(regradeSelect);
    GRADES.forEach(function (g) {
      var label = g.gradeId;
      if (BASELINE_ID && GRADES.length > 1) {
        label = g.gradeId === BASELINE_ID ? g.gradeId + '（基线）' : g.gradeId + '（重评对比）';
      }
      var opt = el('option', { text: label, attrs: { value: g.gradeId } });
      if (g.gradeId === state.gradeId) opt.selected = true;
      regradeSelect.appendChild(opt);
    });
    regradeSelect.value = state.gradeId;
    regradeSelect.classList.toggle('is-compare', Boolean(baselineGrade()));
  }

  function render() {
    closeHostPopover();
    syncTopbar();

    var grade = activeGrade();
    var base = baselineGrade();
    var k = (grade.summary && grade.summary.k) || 1;
    var cases = Array.isArray(grade.cases) ? grade.cases : [];

    var stripCols = Math.max(1, Math.min(4, COLUMNS.length));
    var stripColsMd = Math.max(1, Math.min(2, COLUMNS.length));

    // Layer 1: Top Score Strip
    var strip = el('section', {
      className: 'a-score-strip',
      attrs: { 'aria-label': '组合胜率对比' },
      style: { '--strip-cols': stripCols, '--strip-cols-md': stripColsMd }
    });

    COLUMNS.forEach(function (col) {
      var st = (grade.cells && grade.cells[col.id]) || { validPassRate: null, failed: 0, unscoredCount: 0, errorCount: 0, hostShared: false };
      var rate = formatRatePct(st.validPassRate, st.failed || 0);
      var baseSt = base && base.cells ? base.cells[col.id] : null;
      var baseRate = baseSt ? formatRatePct(baseSt.validPassRate, baseSt.failed || 0) : null;
      var delta = (rate != null && baseRate != null) ? rate - baseRate : 0;

      var valCls = rate == null ? 'is-excl'
        : rate < 70 ? 'is-low'
        : st.hostShared ? 'is-warn' : '';
      var barCls = rate == null ? 'is-excl'
        : rate === 100 ? 'is-top'
        : rate < 70 ? 'is-low' : 'is-warn';

      var title = col.label + ' · ' + modelLabel(col.model, col.effort);
      var headChildren = [el('span', { className: 'a-combo-name', text: title, title: title })];
      if (st.hostShared) {
        headChildren.push(el('button', {
          type: 'button',
          className: 'host-trigger',
          attrs: { 'data-host-info': col.id, 'aria-expanded': 'false' }
        }, [svgIcon('warn'), '共享宿主机']));
      }

      var rowChildren = [
        el('span', { className: 'a-score-val num ' + valCls, text: rate != null ? rate + '%' : '—' })
      ];
      if (delta !== 0) {
        rowChildren.push(el('span', {
          className: 'a-score-delta num',
          text: (delta > 0 ? '+' : '') + delta + '%'
        }));
      }
      if (st.unscoredCount > 0) {
        rowChildren.push(el('span', {
          className: 'a-score-note',
          title: '未评分试验不计入通过率分母',
          text: st.unscoredCount + ' 未评分'
        }));
      }
      if (st.errorCount > 0) {
        rowChildren.push(el('span', {
          className: 'a-score-note',
          title: '运行出错试验不计入通过率分母',
          text: st.errorCount + ' 出错'
        }));
      }

      strip.appendChild(el('div', { className: 'a-score-col' }, [
        el('div', { className: 'a-score-head' }, headChildren),
        el('div', { className: 'a-score-row' }, rowChildren),
        el('div', { className: 'a-score-note', text: formatUsageCost(st.usage, 1) }),
        el('div', { className: 'score-bar-track', attrs: { 'aria-hidden': 'true' } }, [
          el('div', { className: 'score-bar-fill ' + barCls, style: { width: (rate != null ? rate : 0) + '%' } })
        ])
      ]));
    });

    // Layer 2: Toolbar + Matrix
    var seg = el('div', { className: 'seg-control', attrs: { role: 'group', 'aria-label': '矩阵指标' } }, [
      el('button', { type: 'button', className: 'seg-btn', text: '通过率', attrs: { 'data-metric': 'rate', 'aria-pressed': String(state.metric === 'rate') } }),
      el('button', { type: 'button', className: 'seg-btn', text: 'pass@' + k, title: '无偏 pass@' + k + '（有效样本不足 k 次时显示 —）', attrs: { 'data-metric': 'passAtK', 'aria-pressed': String(state.metric === 'passAtK') } }),
      el('button', { type: 'button', className: 'seg-btn', text: 'pass^' + k, title: '无偏 pass^' + k + '（有效样本不足 k 次时显示 —）', attrs: { 'data-metric': 'passPowerK', 'aria-pressed': String(state.metric === 'passPowerK') } }),
      el('button', { type: 'button', className: 'seg-btn', text: '耗时成本', attrs: { 'data-metric': 'cost', 'aria-pressed': String(state.metric === 'cost') } })
    ]);

    var toggleLabel = el('label', { className: 'toggle-label' }, [
      el('input', { type: 'checkbox', className: 'toggle-switch', id: 'only-issues-toggle', checked: state.onlyIssues }),
      el('span', { text: '只看问题' })
    ]);

    var toolbarChildren = [el('div', { className: 'a-toolbar-left' }, [seg, toggleLabel])];
    if (COMPARISONS.length > 0) {
      toolbarChildren.push(el('button', { type: 'button', className: 'quiet-action', id: 'open-blind-drawer' }, [
        svgIcon('scale'),
        'A/B 盲评 (' + COMPARISONS.length + ')'
      ]));
    }

    var visibleCases = state.onlyIssues
      ? cases.filter(function (c) { return caseHasAnyIssue(grade, c.caseKey); })
      : cases;
    var hiddenCount = cases.length - visibleCases.length;

    var headRow = el('tr', null, [el('th', { text: '评测用例', attrs: { scope: 'col' } })]);
    COLUMNS.forEach(function (col) {
      headRow.appendChild(el('th', { text: col.label, title: col.label, attrs: { scope: 'col' } }));
    });

    var tbody = el('tbody');
    if (visibleCases.length === 0) {
      tbody.appendChild(el('tr', null, [
        el('td', {
          className: 'matrix-empty-td',
          text: state.onlyIssues ? '当前全部用例均已通过，无异常项。' : '当前评判暂无用例结果。',
          attrs: { colspan: String(COLUMNS.length + 1) }
        })
      ]));
    } else {
      visibleCases.forEach(function (c) {
        var tr = el('tr', null, [el('td', { className: 'matrix-case-td', text: c.title || c.caseKey })]);
        COLUMNS.forEach(function (col) {
          var st = computeCellView(grade, c.caseKey, col.id);
          var isSelected = state.drawerMode === 'cell' && state.drawerCaseKey === c.caseKey && state.drawerColId === col.id;
          var mainText = '—';
          var tagText = '';
          var cellCls = 'cell-quiet';
          var useRegradeStyle = false;

          if (!st.applicable) {
            mainText = '—';
            tagText = '不适用';
            cellCls = 'cell-quiet';
          } else if (state.metric === 'rate') {
            mainText = st.rate != null ? st.rate + '%' : '—';
            if (st.isClean100) {
              cellCls = 'cell-quiet';
            } else {
              cellCls = 'cell-' + st.tone;
              tagText = st.tag;
              useRegradeStyle = st.isRegradeTag;
            }
          } else if (state.metric === 'passAtK' || state.metric === 'passPowerK') {
            var val = state.metric === 'passAtK' ? st.passAtK : st.passPowerK;
            if (val == null) {
              mainText = '—';
              cellCls = 'cell-excl';
              tagText = st.error > 0 ? st.error + '出错' : '样本不足';
            } else {
              var pct = Math.round(val * 100);
              if (val < 1 && pct === 100) pct = Math.min(99, Math.floor(val * 100));
              mainText = pct + '%';
              if (pct === 100 && st.isClean100) {
                cellCls = 'cell-quiet';
              } else {
                cellCls = pct === 0 ? 'cell-fail' : 'cell-' + (st.tone === 'quiet' ? 'warn' : st.tone);
                tagText = st.tag;
                useRegradeStyle = st.isRegradeTag;
              }
            }
          } else {
            cellCls = 'cell-cost';
            mainText = formatDuration(st.medianDurationMs);
            tagText = st.costText;
          }

          var btnChildren = [el('span', { className: 'cell-main num', text: mainText })];
          if (tagText) {
            var tagChildren = [];
            if (useRegradeStyle) tagChildren.push(el('span', { className: 'regrade-dot', attrs: { 'aria-hidden': 'true' } }));
            tagChildren.push(tagText);
            btnChildren.push(el('span', {
              className: 'cell-tag' + (useRegradeStyle ? ' cell-tag-regrade' : '') + (state.metric === 'cost' ? ' num' : '')
            }, tagChildren));
          }

          var btn = el('button', {
            type: 'button',
            className: 'matrix-cell-btn ' + cellCls + (isSelected ? ' is-selected' : ''),
            disabled: !st.applicable,
            attrs: {
              'data-open-cell': st.applicable ? c.caseKey : null,
              'data-col': st.applicable ? col.id : null,
              'aria-label': (c.title || c.caseKey) + ' · ' + col.label + ' · ' + mainText
            }
          }, btnChildren);
          tr.appendChild(el('td', null, [btn]));
        });
        tbody.appendChild(tr);
      });
    }

    var matrixSection = el('section', { attrs: { 'aria-label': '对比矩阵' } }, [
      el('div', { className: 'a-toolbar' }, toolbarChildren),
      el('div', { className: 'matrix-shell' }, [
        el('table', { className: 'matrix-table', style: { '--col-count': Math.max(1, COLUMNS.length) } }, [
          el('thead', null, [headRow]),
          tbody
        ])
      ]),
      el('div', { className: 'matrix-footnote' }, [
        el('span', {
          text: '点击任意格查看精简证据' + (hiddenCount > 0 ? ' · 已隐藏 ' + hiddenCount + ' 项全通过用例' : '')
        }),
        el('span', {
          text: (state.metric === 'passAtK' || state.metric === 'passPowerK')
            ? '有效样本不足 ' + k + ' 次时显示 —（未评分与出错不入分母）'
            : '未评分与运行出错不计入通过率分母'
        })
      ])
    ]);

    clear(appEl);
    appEl.appendChild(el('div', { className: 'page-a' }, [strip, matrixSection]));

    if (footerLeft) {
      footerLeft.textContent = '单文件离线报告 · ' + cases.length + ' 题 × ' + COLUMNS.length + ' 组合 × ' + k + ' 次试验';
    }
    if (footerRight) {
      footerRight.textContent = '评判版本：' + grade.gradeId + (base ? '（对比 ' + base.gradeId + '）' : '');
    }

    syncDrawer();
  }

  // Event bindings
  regradeSelect.addEventListener('change', function () {
    if (GRADE_MAP[regradeSelect.value]) {
      state.gradeId = regradeSelect.value;
      if (state.drawerMode === 'cell' && state.drawerCaseKey && state.drawerColId) {
        var trials = trialsForCell(activeGrade(), state.drawerCaseKey, state.drawerColId);
        state.drawerTrialIdx = firstFocusTrialIndex(trials);
      }
      render();
    }
  });

  document.getElementById('drawer-close').addEventListener('click', closeDrawer);
  drawerBackdrop.addEventListener('click', closeDrawer);
  document.getElementById('host-popover-close').addEventListener('click', closeHostPopover);

  document.addEventListener('click', function (e) {
    var target = e.target;
    if (!hostPopover.hidden && !hostPopover.contains(target) && !target.closest('[data-host-info]')) {
      closeHostPopover();
    }
    var hostBtn = target.closest('[data-host-info]');
    if (hostBtn) {
      e.stopPropagation();
      openHostPopover(hostBtn, hostBtn.getAttribute('data-host-info'));
      return;
    }
    var metricBtn = target.closest('[data-metric]');
    if (metricBtn) {
      state.metric = metricBtn.getAttribute('data-metric');
      render();
      return;
    }
    if (target.closest('#open-blind-drawer') && COMPARISONS.length > 0) {
      lastTriggerEl = target.closest('#open-blind-drawer');
      state.drawerMode = 'blind';
      syncDrawer();
      document.getElementById('drawer-close').focus();
      return;
    }
    var cellBtn = target.closest('[data-open-cell]');
    if (cellBtn) {
      lastTriggerEl = cellBtn;
      var caseKey = cellBtn.getAttribute('data-open-cell');
      var colId = cellBtn.getAttribute('data-col');
      var trials = trialsForCell(activeGrade(), caseKey, colId);
      state.drawerMode = 'cell';
      state.drawerCaseKey = caseKey;
      state.drawerColId = colId;
      state.drawerTrialIdx = firstFocusTrialIndex(trials);
      render();
      document.getElementById('drawer-close').focus();
      return;
    }
    var trialBtn = target.closest('[data-pick-trial]');
    if (trialBtn) {
      state.drawerTrialIdx = Number(trialBtn.getAttribute('data-pick-trial'));
      syncDrawer();
      return;
    }
    if (toggleReveal(target)) syncDrawer();
  });

  document.addEventListener('change', function (e) {
    if (e.target && e.target.id === 'only-issues-toggle') {
      state.onlyIssues = Boolean(e.target.checked);
      render();
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (!hostPopover.hidden) {
        closeHostPopover();
        return;
      }
      if (state.drawerMode) {
        closeDrawer();
      }
    }
  });

  render();
})();`;
