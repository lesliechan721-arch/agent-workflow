import type { Event } from './results.js';

export interface TrajectorySummaryBudget {
  readonly maxFieldChars?: number;
  readonly maxEscapedBytes?: number;
}

export function candidateJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
}

type Row = Record<string, unknown>;

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit && /[\uD800-\uDBFF]/.test(text[limit - 1]) && /[\uDC00-\uDFFF]/.test(text[limit])) limit--;
  return text.slice(0, limit) + '...[truncated ' + (text.length - limit) + ' chars]';
}

function bounded(row: Row, limit: number): Row {
  const result = { ...row };
  for (const [key, value] of Object.entries(row)) {
    if (['type', 'trigger', 'source', 'stopReason', 'observedToolTrace', 'observedSkillLoadObservability'].includes(key))
      continue;
    if (typeof value === 'string') result[key] = truncate(value, limit);
    else if (value && typeof value === 'object') {
      const text = JSON.stringify(value);
      if (text.length > limit) result[key] = truncate(text, limit);
    }
  }
  return result;
}

function normalize(events: readonly Event[]): Row[] {
  const complete = new Set(events.flatMap(e => e.type === 'turn_end' ? [e.turnIndex] : []));
  const rows: Row[] = [];
  for (const event of events) {
    if (event.type === 'thinking_delta') continue;
    if (event.type !== 'text_delta') {
      rows.push(event);
      continue;
    }
    if (complete.has(event.turnIndex)) continue;
    const last = rows.at(-1);
    if (last?.type === 'text_partial' && last.turnIndex === event.turnIndex) last.text += event.text;
    else rows.push({ type: 'text_partial', turnIndex: event.turnIndex, text: event.text });
  }
  return rows;
}

// Charge one comma per entry. The opening and closing brackets cost one extra byte in total.
const cost = (row: Row) => Buffer.byteLength(candidateJson(row)) + 1;
const controls = new Set(['skill_load', 'compaction', 'user_simulator_stop', 'diagnostic']);

export function summarizeTrajectory(
  events: readonly Event[], { maxFieldChars = 2048, maxEscapedBytes = 32768 }: TrajectorySummaryBudget = {},
): readonly Row[] {
  const source = normalize(events);
  const rows = source.map(e => bounded(e, maxFieldChars));
  const sizes = rows.map(cost);
  const total = sizes.reduce((sum, n) => sum + n, 0);
  // Reserve two bytes for the containing evidence list too.
  const budget = Math.min(maxEscapedBytes, 32768) - 3;
  if (total <= budget) return rows;

  const omitted = { type: 'summary_omitted', omittedEvents: rows.length, omittedBytes: total };
  let remaining = budget - cost(omitted);
  if (remaining < 0) throw new RangeError('Trajectory budget must fit the omission record.');
  const keep = new Map<number, Row>();
  function retain(index: number, row = rows[index]) {
    const bytes = row === rows[index] ? sizes[index] : cost(row);
    if (bytes > remaining) return;
    keep.set(index, row);
    remaining -= bytes;
    omitted.omittedEvents--;
    omitted.omittedBytes -= sizes[index];
  }

  const dialogue = rows.flatMap((row, i) =>
    row.type === 'user_turn' || row.type === 'turn_end' || row.type === 'text_partial' ? [i] : []);
  const first = rows[dialogue[0]]?.turnIndex;
  const last = rows[dialogue.at(-1)!]?.turnIndex;
  // An incomplete edge turn can contain arbitrarily many interrupted partial chunks.
  const edges = new Map<string, number>();
  for (const i of dialogue) {
    const { turnIndex, type } = rows[i];
    if (turnIndex === first || turnIndex === last) edges.set(turnIndex + '/' + type, i);
  }
  // Even four fully escaped prompts/answers can exceed the budget by themselves.
  const edgeLimit = Math.floor(remaining * 0.75 / Math.max(1, edges.size));
  for (const i of edges.values()) {
    let row = rows[i];
    for (let n = maxFieldChars; n > 0 && cost(row) > edgeLimit;) {
      n = Math.floor(n / 2);
      row = bounded(source[i], n);
    }
    retain(i, row);
  }

  const summaries: Row[] = [];
  for (const eventType of controls) {
    const group = rows.flatMap((row, i) => row.type === eventType ? [i] : []);
    if (!group.length) continue;
    const bytes = group.reduce((sum, i) => sum + sizes[i], 0);
    if (bytes <= remaining / controls.size) {
      for (const i of group) retain(i);
      continue;
    }
    const names = new Set(group.map(i => source[i].skillName ?? source[i].code ?? source[i].trigger ?? eventType));
    const summary = {
      type: 'summary_group', eventType, total: group.length, distinct: names.size,
      samples: group.slice(0, 2).map(i => bounded(source[i], 32)),
    };
    while (summary.samples.length && cost(summary) > remaining / controls.size) summary.samples.pop();
    if (cost(summary) <= remaining) {
      summaries.push(summary);
      remaining -= cost(summary);
    }
  }

  // Fill from both ends, then restore chronological order around the first gap.
  for (let offset = 0; offset < rows.length; offset++) {
    const i = offset % 2 ? rows.length - 1 - (offset >> 1) : offset >> 1;
    if (!keep.has(i) && !controls.has(String(rows[i].type))) retain(i);
  }
  const result: Row[] = [];
  let inserted = false;
  for (let i = 0; i < rows.length; i++) {
    const row = keep.get(i);
    if (row) result.push(row);
    else if (!inserted) {
      result.push(omitted, ...summaries);
      inserted = true;
    }
  }
  return result;
}
