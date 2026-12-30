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

function dialogueTextLength(row: Row): number {
  const key = DIALOGUE_TEXT_KEY[String(row.type)];
  const value = key ? row[key] : undefined;
  return typeof value === 'string' ? value.length : 0;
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

function fitDialogueRow(
  row: Row, fieldLimit: number, maxBytes: number, minTextLimit = 0, maxTextLimit = dialogueTextLength(row),
): { row: Row; limit: number } {
  const textKey = DIALOGUE_TEXT_KEY[String(row.type)];
  const textLen = dialogueTextLength(row);
  const upper = Math.min(maxTextLimit, textLen);
  const make = (textLimit: number) => bounded(row, fieldLimit, textKey, textLimit);
  const full = make(upper);
  if (cost(full) <= maxBytes) return { row: full, limit: upper };
  let lo = Math.min(minTextLimit, upper);
  let hi = upper;
  let best = make(lo);
  if (cost(best) > maxBytes) {
    while (lo > 0 && cost(best) > maxBytes) {
      lo = Math.floor(lo / 2);
      best = make(lo);
    }
    return { row: best, limit: lo };
  }
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = make(mid);
    if (cost(candidate) <= maxBytes) {
      best = candidate;
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return { row: best, limit: lo };
}

export function summarizeTrajectory(
  events: readonly Event[], options: TrajectorySummaryBudget = {},
): readonly Row[] {
  const explicitMaxFieldChars = options.maxFieldChars !== undefined;
  const maxFieldChars = options.maxFieldChars ?? 2048;
  const maxEscapedBytes = options.maxEscapedBytes ?? 32768;
  const source = normalize(events);
  const rows = source.map(e => bounded(e, maxFieldChars));
  const sizes = rows.map(cost);
  const total = sizes.reduce((sum, n) => sum + n, 0);
  // Reserve two bytes for the containing evidence list too.
  const budget = Math.min(maxEscapedBytes, 32768) - 3;
  const dialogue = rows.flatMap((row, i) => Object.hasOwn(DIALOGUE_TEXT_KEY, String(row.type)) ? [i] : []);
  const first = rows[dialogue[0]]?.turnIndex;
  const last = rows[dialogue.at(-1)!]?.turnIndex;
  // Preserve non-final completed turns first because judges receive the final turn separately in final-output.
  const dialoguePriority = (i: number) => {
    const row = source[i];
    if (row.type === 'turn_end' && row.turnIndex !== last) return 0;
    if (row.type !== 'turn_end') return 1;
    return 2;
  };
  if (total <= budget) {
    if (!explicitMaxFieldChars && dialogue.length) {
      let spare = budget - total;
      const ordered = [...dialogue].sort((a, b) => dialoguePriority(a) - dialoguePriority(b) || a - b);
      for (const i of ordered) {
        if (dialogueTextLength(source[i]) <= maxFieldChars) continue;
        const allowed = sizes[i] + spare;
        const { row: expanded } = fitDialogueRow(source[i], maxFieldChars, allowed, maxFieldChars);
        const bytes = cost(expanded);
        if (bytes <= allowed) {
          spare -= bytes - sizes[i];
          rows[i] = expanded;
          sizes[i] = bytes;
        }
      }
    }
    return rows;
  }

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

  // An incomplete edge turn can contain arbitrarily many interrupted partial chunks.
  const edges = new Map<string, number>();
  for (const i of dialogue) {
    const { turnIndex, type } = rows[i];
    if (turnIndex === first || turnIndex === last) edges.set(turnIndex + '/' + type, i);
  }
  // Even four fully escaped prompts/answers can exceed the budget by themselves.
  const edgeLimit = Math.floor(remaining * 0.75 / Math.max(1, edges.size));
  const edgeCaps = new Map<number, number>();
  for (const i of edges.values()) {
    let n = maxFieldChars;
    let row = rows[i];
    for (; n > 0 && cost(row) > edgeLimit;) {
      n = Math.floor(n / 2);
      row = bounded(source[i], n);
    }
    edgeCaps.set(i, Math.min(n, dialogueTextLength(source[i])));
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

  // Protect tool_call execution evidence before expanding edge dialogue or filling verbose tool outputs.
  for (let offset = 0; offset < rows.length; offset++) {
    const i = offset % 2 ? rows.length - 1 - (offset >> 1) : offset >> 1;
    if (!keep.has(i) && rows[i].type === 'tool_call') retain(i);
  }

  // Expand kept edge dialogue text (never non-dialogue fields such as simulatorReason) into remaining space.
  if (!explicitMaxFieldChars && edges.size) {
    const keptEdges = [...edges.values()]
      .filter(i => keep.has(i) && dialogueTextLength(source[i]) > maxFieldChars)
      .sort((a, b) => dialoguePriority(a) - dialoguePriority(b) || a - b);
    for (const i of keptEdges) {
      const current = keep.get(i)!;
      const currentCost = cost(current);
      const currentCap = edgeCaps.get(i) ?? maxFieldChars;
      const allowed = Math.min(edgeLimit, currentCost + remaining);
      const { row: expanded, limit: expandedCap } = fitDialogueRow(source[i], currentCap, allowed, currentCap);
      const bytes = cost(expanded);
      if (bytes <= allowed && expandedCap >= currentCap && (expandedCap > currentCap || bytes < currentCost)) {
        remaining -= bytes - currentCost;
        keep.set(i, expanded);
        edgeCaps.set(i, expandedCap);
      }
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
