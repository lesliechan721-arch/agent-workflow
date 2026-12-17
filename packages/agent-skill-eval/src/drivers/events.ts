import type { EvalDriverEvent, EvalSessionRequest } from '../types.js';
import type { Usage } from '../grader/results.js';

// Only protocol tool events can supply skill evidence. Never infer a load
// from assistant prose or from an advertised list of available skills.
type Load = Extract<EvalDriverEvent, { type: 'skill_load' }>;

type ReadSegment = { text: string; match?: 'whole' | 'prefix' };
type Candidate = { load: Load; match?: ReadSegment['match'] };

function splitShellSegments(body: string, cmd: boolean) {
  const segments: { raw: string; preceding: string }[] = [];
  let preceding = '';
  let current = '';
  let quote: "'" | '"' | null = null;
  let escape = false;
  const flush = (next = '') => {
    if (current.trim()) {
      segments.push({ raw: current, preceding });
      preceding = next;
    }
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
    if ((ch === '&' || ch === '|') && body[i + 1] === ch) {
      i++;
      flush(ch + ch);
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|' || (cmd && ch === '&')) {
      flush(ch);
      continue;
    }
    current += ch;
  }
  flush();
  return segments;
}

function readCommandSegments(command: string): ReadSegment[] {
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
  const parts = splitShellSegments(body, /^cmd(?:\.exe)?\s/i.test(command.trim()));
  const totalSegmentCount = parts.length;
  const segments: ReadSegment[] = [];
  let terminated = false;
  let gated = false;
  for (const { raw, preceding } of parts) {
    if (preceding !== '|') gated = preceding === '&&' || preceding === '||';
    const cleaned = raw
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, '')
      .replace(/^(?:command|env)\s+/, '');
    if (/^(?:exit|return|exec)\b/i.test(cleaned)) terminated = true;
    const read = /^(?:[^\s"']*[\\/])?(cat|sed|head|tail|less|more|nl|awk|Get-Content|type)(?=\s|$)/i.exec(cleaned);
    if (!read) continue;
    const partial = /^(?:head|sed|awk)$/i.test(read[1]) || /^Get-Content\s.*-(?:Head|TotalCount)\b/i.test(cleaned);
    segments.push({
      text: cleaned,
      match: totalSegmentCount < 2 || gated || terminated ? undefined : partial ? 'prefix' : 'whole',
    });
  }
  return segments;
}

function* skillEvents(name: string, input: unknown, turnIndex: number): Generator<Candidate> {
  if (typeof input !== 'object' || !input) return;
  const args = input as Record<string, unknown>;
  if (name.toLowerCase() === 'skill' && typeof args.skill === 'string') {
    yield { load: { type: 'skill_load', skillName: args.skill.split(':').at(-1)!, source: 'native-event', turnIndex } };
  }
  const sources: ReadSegment[] = /^(read_file|read|Read|readFile)$/.test(name)
    ? [args.Path ?? args.file_path ?? args.path].flatMap((text) => typeof text === 'string' ? [{ text }] : [])
    : /^(command_execution|bash|shell|execute)$/i.test(name) && typeof args.command === 'string'
      ? readCommandSegments(args.command)
      : [];
  const pattern = /((?:[^\s"']*[\\/])?([^\\/\s"']+)[\\/]SKILL\.md)(?=$|[\s"';|&])/gi;
  for (const { text, match: mode } of sources)
    for (const match of text.matchAll(pattern))
      yield { load: { type: 'skill_load', skillName: match[2], path: match[1], source: 'file-read', turnIndex }, match: mode };
}

// Only inspect tool output fields, never echoed arguments or arbitrary protocol metadata.
function outputText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(outputText).join('');
  if (!value || typeof value !== 'object') return '';
  const o = value as Record<string, unknown>;
  const text = outputText(o.stdout ?? o.text ?? o.content ?? o.output);
  return o.stderr ? text + '\n' + outputText(o.stderr) : text;
}

function matchesRead(output: string, disk: string | undefined, mode: ReadSegment['match']): boolean {
  if (!disk?.trim()) return false;
  const text = disk.replaceAll('\r\n', '\n');
  let required = text;
  if (mode === 'prefix') {
    const header = /^---[ \t]*\n[\s\S]*?\n---[ \t]*\n\s*\S/u.exec(text);
    if (!header) return false;
    const prefix = /^.{1,200}/su.exec(text)![0];
    required = text.slice(0, Math.max(header[0].length, prefix.length));
  }
  if (!output.includes(required)) return false;
  // An unrelated trailing read can itself be the reason the whole command failed.
  const failure = /no such file|permission denied|access (?:is )?denied|cannot find (?:path|the file)|ENOENT|EACCES/i;
  return !output.replace(text, '').split('\n').some((line) => {
    if (!failure.test(line)) return false;
    return /SKILL\.md/i.test(line) || !/^\s*\S+:\s+.+:\s+/.test(line);
  });
}

export function pendingSkills(turnIndex: number) {
  const pending = new Map<string, Candidate[]>();
  const finished = new Set<string>();
  return {
    observe(callId: string, name: string, input: unknown) {
      if (finished.has(callId)) return;
      for (const candidate of skillEvents(name, input, turnIndex)) {
        const skills = pending.get(callId) ?? [];
        skills.push(candidate);
        pending.set(callId, skills);
      }
    },
    finish(callId: string, failed?: boolean, output?: unknown, expected?: EvalSessionRequest['expectedSkillContent']) {
      const skills = pending.get(callId);
      pending.delete(callId);
      finished.add(callId);
      if (!skills || (failed && !expected)) return [];
      const text = failed ? outputText(output).replaceAll('\r\n', '\n') : '';
      const loads = new Map<string, Load>();
      for (const { load, match } of skills) {
        if (failed && !(match && load.path && matchesRead(text, expected?.(load.path), match))) continue;
        loads.set(load.skillName, load);
      }
      return [...loads.values()];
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
