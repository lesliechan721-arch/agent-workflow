import type { EvalDriverEvent } from '../types.js';
import type { Usage } from '../grader/results.js';

// Only protocol tool events can supply skill evidence. Never infer a load
// from assistant prose or from an advertised list of available skills.
type Load = Extract<EvalDriverEvent, { type: 'skill_load' }>;

function splitShellSegments(body: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escape = false;
  const flush = () => {
    if (current.trim()) segments.push(current);
    current = '';
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (ch === '\\') {
      escape = true;
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|') {
      if (ch === '|' && body[i + 1] === '|') i++;
      flush();
      continue;
    }
    if (ch === '&' && body[i + 1] === '&') {
      i++;
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return segments;
}

function readCommandSegments(command: string): string[] {
  let body = command.trim();
  const wrapped =
    /^(?:(?:\S*\/)?(?:ba|z|da|a)?sh\s+-[a-zA-Z]*c|cmd(?:\.exe)?\s+(?:\/[a-zA-Z]+\s+)*\/c|powershell(?:\.exe)?\s+(?:-\S+\s+)*-Command)\s+([\s\S]+)$/i.exec(
      body,
    );
  if (wrapped) {
    let inner = wrapped[1]!.trim();
    if (inner.length >= 2 && ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"')))) {
      inner = inner.slice(1, -1);
    }
    body = inner;
  }
  const segments: string[] = [];
  for (const raw of splitShellSegments(body)) {
    const cleaned = raw
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, '')
      .replace(/^(?:command|env)\s+/, '');
    if (/^(?:[^\s"']*[\\/])?(?:cat|sed|head|tail|less|more|nl|awk|Get-Content|type)\b/i.test(cleaned)) {
      segments.push(cleaned);
    }
  }
  return segments;
}

function* skillEvents(name: string, input: unknown, turnIndex: number): Generator<Load> {
  if (typeof input !== 'object' || !input) return;
  const args = input as Record<string, unknown>;
  if (name.toLowerCase() === 'skill' && typeof args.skill === 'string') {
    yield { type: 'skill_load', skillName: args.skill.split(':').at(-1)!, source: 'native-event', turnIndex };
  }
  const sources = /^(read_file|read|Read|readFile)$/.test(name)
    ? [args.Path ?? args.file_path ?? args.path].filter((value): value is string => typeof value === 'string')
    : /^(command_execution|bash|shell|execute)$/i.test(name) && typeof args.command === 'string'
      ? readCommandSegments(args.command)
      : [];
  const pattern = /((?:[^\s"']*[\\/])?([^\\/\s"']+)[\\/]SKILL\.md)(?=$|[\s"';|&])/gi;
  for (const text of sources)
    for (const match of text.matchAll(pattern))
      yield { type: 'skill_load', skillName: match[2], path: match[1], source: 'file-read', turnIndex };
}

export function pendingSkills(turnIndex: number) {
  const pending = new Map<string, Map<string, Load>>();
  const finished = new Set<string>();
  return {
    observe(callId: string, name: string, input: unknown) {
      if (finished.has(callId)) return;
      for (const load of skillEvents(name, input, turnIndex)) {
        const skills = pending.get(callId) ?? new Map<string, Load>();
        skills.set(load.skillName, load);
        pending.set(callId, skills);
      }
    },
    finish(callId: string, failed?: boolean) {
      const skills = pending.get(callId);
      pending.delete(callId);
      finished.add(callId);
      return !failed && skills ? [...skills.values()] : [];
    },
    hasPending() {
      return pending.size > 0;
    },
  };
}

export function usage(raw: Record<string, unknown> = {}): Usage {
  const result: Usage = {};
  const fields = {
    inputTokens: raw.inputTokens ?? raw.input_tokens ?? raw.input,
    outputTokens: raw.outputTokens ?? raw.output_tokens ?? raw.output,
    thinkingTokens: raw.thoughtTokens ?? raw.thinking_tokens ?? raw.reasoning_output_tokens ?? raw.thinkingTokens,
    cacheReadTokens:
      raw.cachedReadTokens ??
      raw.cache_read_input_tokens ??
      raw.cached_input_tokens ??
      raw.cacheRead ??
      raw.cacheReadTokens,
    costUsd: raw.total_cost_usd ?? raw.costUsd ?? (raw.cost as { total?: number })?.total,
  };
  for (const [key, n] of Object.entries(fields))
    if (typeof n === 'number' && n >= 0) result[key as keyof Usage] = n;
  return result;
}
