import type { Event, EvidenceTruncation } from './results.js';

export interface TrajectorySummaryBudget {
  readonly maxFieldChars?: number;
  readonly maxEscapedBytes?: number;
}

export function candidateJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
}

type Row = Record<string, unknown>;

function safeLimit(text: string, limit: number): number {
  return limit && /[\uD800-\uDBFF]/.test(text[limit - 1]) && /[\uDC00-\uDFFF]/.test(text[limit]) ? limit - 1 : limit;
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  limit = safeLimit(text, limit);
  return text.slice(0, limit) + '...[truncated ' + (text.length - limit) + ' chars]';
}

const EXEMPT_KEYS = new Set([
  'type', 'trigger', 'source', 'stopReason', 'observedToolTrace', 'observedSkillLoadObservability',
]);
const DIALOGUE_TEXT_KEY: Readonly<Record<string, string>> = {
  user_turn: 'text',
  turn_end: 'finalText',
  text_partial: 'text',
};

function bounded(row: Row, limit: number, textKey?: string, textLimit = limit): Row {
  const result = { ...row };
  for (const [key, value] of Object.entries(row)) {
    if (EXEMPT_KEYS.has(key)) continue;
    const cap = key === textKey ? textLimit : limit;
    if (typeof value === 'string') result[key] = truncate(value, cap);
    else if (value && typeof value === 'object') {
      const text = JSON.stringify(value);
      if (text.length > cap) result[key] = truncate(text, cap);
    }
  }
  return result;
}

function dialogueText(row: Row): string {
  const value = row[DIALOGUE_TEXT_KEY[String(row.type)]];
  return typeof value === 'string' ? value : '';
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

// Truncation markers disappear at full length, so check the upper bound before bisecting.
function fitLimit(lower: number, upper: number, fits: (limit: number) => boolean): number {
  if (fits(upper)) return upper;
  while (lower < upper) {
    const mid = Math.ceil((lower + upper) / 2);
    if (fits(mid)) lower = mid;
    else upper = mid - 1;
  }
  return lower;
}

export function summarizeTrajectory(
  events: readonly Event[], options: TrajectorySummaryBudget = {},
): readonly Row[] {
  return summarizeTrajectoryWithStats(events, options).rows;
}

export function summarizeTrajectoryWithStats(
  events: readonly Event[], options: TrajectorySummaryBudget = {},
): { rows: readonly Row[]; truncation?: EvidenceTruncation } {
  const fieldLimit = Math.min(options.maxFieldChars ?? 2048, 2048);
  const textLimit = Math.min(options.maxFieldChars ?? 8192, 8192);
  const source = normalize(events);
  const rows = source.map(e => bounded(e, fieldLimit));
  const sizes = rows.map(cost);
  const total = sizes.reduce((sum, n) => sum + n, 0);
  // One byte for the summary brackets after charging commas, two for the enclosing evidence list.
  const budget = Math.min(options.maxEscapedBytes ?? 32768, 32768) - 3;
  const dialogue = rows.flatMap((row, i) => Object.hasOwn(DIALOGUE_TEXT_KEY, String(row.type)) ? [i] : []);
  const first = rows[dialogue[0]]?.turnIndex;
  const last = rows[dialogue.at(-1)!]?.turnIndex;
  // Interrupted partial turns can have unbounded chunks. Protect one representative per edge and type.
  const representatives = new Map<string, number>();
  for (const i of dialogue) {
    const { turnIndex, type } = rows[i];
    if (turnIndex === first || turnIndex === last) representatives.set(turnIndex + '/' + type, i);
  }
  const edges = new Set(representatives.values());
  const other = dialogue.filter(i => !edges.has(i));
  const omitted = { type: 'summary_omitted', omittedEvents: rows.length, omittedBytes: total };
  const keep = new Map<number, Row>();
  const summaries: Row[] = [];
  let remaining = budget;
  function retain(index: number, row = rows[index]) {
    const bytes = row === rows[index] ? sizes[index] : cost(row);
    if (bytes > remaining) return;
    keep.set(index, row);
    remaining -= bytes;
    omitted.omittedEvents--;
    omitted.omittedBytes -= sizes[index];
  }
  const outsideIn = rows.map((_, offset) => offset % 2 ? rows.length - 1 - (offset >> 1) : offset >> 1);
  let base = fieldLimit;
  if (total <= budget) {
    rows.forEach((_, i) => retain(i));
  } else {
    remaining -= cost(omitted);
    if (remaining < 0) throw new RangeError('Trajectory budget must fit the omission record.');
    // Reserve the edges together, in characters. Escaped byte costs differ even for equally long turns.
    base = fitLimit(0, fieldLimit, limit => {
      let bytes = 0;
      for (const i of edges) bytes += cost(bounded(source[i], limit));
      return bytes <= remaining * 0.75;
    });
    for (const i of edges) retain(i, bounded(source[i], base));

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

    // Protect tool_call execution evidence before expanding edge dialogue or filling verbose tool outputs.
    for (const i of outsideIn) if (rows[i].type === 'tool_call') retain(i);

  }

  // First buy the same text allowance for every turn. If even the row headers do not fit,
  // retain the protected edge representatives and fill the other turns from both ends.
  const make = (i: number, limit: number) =>
    bounded(source[i], edges.has(i) ? base : fieldLimit, DIALOGUE_TEXT_KEY[String(rows[i].type)], limit);
  const edgeCap = (limit: number) => {
    let cap = textLimit;
    for (const i of edges) {
      if (!keep.has(i)) return 0;
      const text = dialogueText(source[i]);
      if (text.length > limit) cap = Math.min(cap, safeLimit(text, limit));
    }
    return cap;
  };
  let middle = fieldLimit;
  if (total > budget) {
    middle = fitLimit(0, Math.min(fieldLimit, edgeCap(base)), limit => {
      let bytes = 0;
      for (const i of other) {
        bytes += cost(make(i, limit));
        if (bytes > remaining) return false;
      }
      return true;
    });
    for (const i of other) retain(i, make(i, middle));
  }

  // Extra bytes go to edge answers first. A short, complete edge does not constrain a longer middle.
  let ceiling = textLimit;
  for (const i of [...edges, ...other]) {
    const current = keep.get(i);
    const text = dialogueText(source[i]);
    const lower = edges.has(i) ? base : middle;
    if (!current || text.length <= lower) continue;
    const available = remaining + cost(current);
    const upper = Math.min(text.length, edges.has(i) ? textLimit : ceiling);
    const limit = fitLimit(lower, upper, n => cost(make(i, n)) <= available);
    const expanded = make(i, limit);
    remaining = available - cost(expanded);
    keep.set(i, expanded);
    if (edges.has(i) && limit < text.length) ceiling = Math.min(ceiling, safeLimit(text, limit));
  }

  for (const i of outsideIn) {
    const type = String(rows[i].type);
    if (!keep.has(i) && !controls.has(type) && !Object.hasOwn(DIALOGUE_TEXT_KEY, type)) retain(i);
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
  const affected = new Set<number>();
  for (const i of dialogue) {
    const row = keep.get(i);
    const turn = source[i].turnIndex;
    if (typeof turn === 'number' && (!row || dialogueText(row) !== dialogueText(source[i]))) affected.add(turn);
  }
  if (!affected.size && !omitted.omittedEvents) return { rows: result };
  return { rows: result, truncation: { truncatedTurns: [...affected], omittedEvents: omitted.omittedEvents } };
}
