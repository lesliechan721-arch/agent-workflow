import path from 'node:path';
import { isRecord, nonNegativeNumber } from '../validate.js';
import { isPathInside } from '../common.js';
import type { EvalDriverId, EvalDriverEvent, EvalSessionRequest } from '../types.js';
import type { Event, FileRead, Usage } from '../grader/results.js';

// Only verified host expansions and protocol tool events can supply skill evidence.
type Load = Extract<EvalDriverEvent, { type: 'skill_load' }>;

export function nativeSkill(
  driver: 'codex' | 'pi', text: unknown, input: string, request: EvalSessionRequest, turnIndex: number,
): Load | undefined {
  if (typeof text !== 'string' || !request.expectedSkillContent || /<skill(?:\s|>)/i.test(input)) return;
  const block = text.replaceAll('\r\n', '\n').trim();
  const match = driver === 'pi'
    ? /^<skill name="([^"]+)" location="([^"]+)">\s*([\s\S]+)<\/skill>(?:\s|$)/.exec(block)
    : /^<skill>\s*<name>([^<]+)<\/name>\s*<path>([^<]+)<\/path>\s*([\s\S]+)<\/skill>$/.exec(block);
  if (!match) return;
  const [, skillName, location, body] = match;
  const file = path.resolve(request.cwd, location);
  if (!isPathInside(request.cwd, file, { allowEqual: false }) || path.basename(file) !== 'SKILL.md' ||
      path.basename(path.dirname(file)) !== skillName) return;
  const original = request.expectedSkillContent(location)?.replaceAll('\r\n', '\n');
  if (!original) return;
  const expected = driver === 'pi' ? original.replace(/^---[ \t]*\n[\s\S]*?\n---[ \t]*\n/, '') : original;
  const base = 'References are relative to ' + path.dirname(location) + '.\n';
  const actual = driver === 'pi' && body.startsWith(base) ? body.slice(base.length) : body;
  if (!expected.trim() || actual.trim() !== expected.trim()) return;
  return { type: 'skill_load', skillName, path: location, source: 'native-event', turnIndex };
}

type ReadSegment = { text: string; match?: 'whole' | 'prefix' };
type Candidate = { load: Load; match?: ReadSegment['match'] };

type ShellPart = { text: string; gated: boolean; piped: boolean };

function splitShellSegments(body: string, cmd = false): ShellPart[] {
  const segments: ShellPart[] = [];
  const groups: { close: ')' | '}'; gated: boolean }[] = [];
  const caseDepths: number[] = [];
  let innerParens = 0;
  let gated = false;
  let piped = false;
  let continuation = false;
  let current = '';
  let quote: "'" | '"' | null = null;
  let escape = false;
  const flush = (next = '') => {
    if (current.trim()) {
      let text = current.trim();
      const prefix = /^(?:command|env|[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*))\s+/;
      while (prefix.test(text)) text = text.replace(prefix, '');
      segments.push({ text, gated, piped });
    } else if (continuation && (next === '\n' || next === '\r')) return;
    piped = next === '|';
    continuation = piped || next === '&&' || next === '||';
    if (!piped) gated = !!groups.at(-1)?.gated || continuation;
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
    if (!cmd && ch === '#' && (!current || /\s$/.test(current))) {
      while (i + 1 < body.length && body[i + 1] !== '\n') i++;
      continue;
    }
    // A case arm ends its pattern with an unpaired ')'. Only groups
    // opened inside this case can close before the corresponding esac.
    if (ch === 'c' && !cmd && !innerParens && !current.trim() && /^case\s/.test(body.slice(i))) {
      caseDepths.push(groups.length);
    }
    if (ch === 'e' && caseDepths.length && !current.trim() && /^esac(?=$|[\s;|&)])/.test(body.slice(i))) {
      caseDepths.pop();
    }
    // Parentheses within a command (including $(...)) belong to that
    // command. Their separators and closers cannot end an outer group.
    if (innerParens || (ch === '(' && current.trim())) {
      if (ch === '(') innerParens++;
      if (ch === ')') innerParens--;
      current += ch;
      continue;
    }
    if ((ch === '(' || (ch === '{' && /\s/.test(body[i + 1] ?? ''))) && !current.trim()) {
      groups.push({ close: ch === '(' ? ')' : '}', gated });
      continuation = false;
      continue;
    }
    const group = groups.at(-1);
    if (group?.close === ch && (ch === ')' ? caseDepths.at(-1) !== groups.length : !current.trim())) {
      flush();
      groups.pop();
      gated = group.gated;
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

// Split the outer command first so a quoted shell program cannot swallow
// following commands. An outer condition applies to every inner segment.
function shellParts(command: string, cmd = false): ShellPart[] {
  return splitShellSegments(command, cmd).flatMap((part) => {
    const wrapped =
      /^(?:(?:\S*\/)?(?:ba|z|da|a)?sh\s+-[a-zA-Z]*c|cmd(?:\.exe)?\s+(?:\/[a-zA-Z]+\s+)*\/c|powershell(?:\.exe)?\s+(?:-\S+\s+)*-Command)\s+([\s\S]+)$/i.exec(part.text);
    if (!wrapped) return [part];
    let inner = wrapped[1];
    if (inner.startsWith("'") && inner.endsWith("'")) inner = inner.slice(1, -1);
    else if (inner.startsWith('"') && inner.endsWith('"'))
      inner = inner.slice(1, -1).replace(/\\(["\\])/g, '$1');
    return shellParts(inner, /^cmd(?:\.exe)?\s/i.test(part.text)).map((child, i) => ({
      ...child, gated: part.gated || child.gated, piped: child.piped || (i === 0 && part.piped),
    }));
  });
}

function readCommandSegments(command: string): ReadSegment[] {
  const parts = shellParts(command);
  const segments: ReadSegment[] = [];
  let terminated = false;
  let pipelineStart = 0;
  for (const { text, gated, piped } of parts) {
    if (!piped) pipelineStart = segments.length;
    if (/^(?:exit|return|exec)\b/i.test(text)) terminated = true;
    const read = /^(?:[^\s"']*[\\/])?(cat|sed|head|tail|less|more|nl|awk|Get-Content|type)(?=\s|$)/i.exec(text);
    if (!read) continue;
    const partial = /^(?:head|sed|awk|tail)$/i.test(read[1]) || /^Get-Content\s.*-(?:Head|TotalCount)\b/i.test(text);
    if (partial && piped) {
      for (const upstream of segments.slice(pipelineStart)) if (upstream.match) upstream.match = 'prefix';
    }
    segments.push({ text, match: parts.length < 2 || gated || terminated ? undefined : partial ? 'prefix' : 'whole' });
  }
  return segments;
}

const readTool = /^(read_file|read|Read|readFile)$/;
const shellTool = /^(command_execution|bash|shell|execute)$/i;

// Accept a single read command. Mixed scripts can report success after a failed read.
export function isReadCall(name: string, input: unknown): boolean {
  if (readTool.test(name)) return true;
  if (!shellTool.test(name) || !isRecord(input) || typeof input.command !== 'string') return false;
  const parts = shellParts(input.command);
  return parts.length === 1 && !/[<>$&\x60]/.test(input.command) &&
    /^(?:[^\s"']*[\\/])?(?:cat|head|tail|nl|Get-Content|type)\s/i.test(parts[0].text);
}

function readSources(name: string, args: Record<string, unknown>): ReadSegment[] {
  if (readTool.test(name)) {
    const text = args.Path ?? args.file_path ?? args.filePath ?? args.path;
    return typeof text === 'string' ? [{ text }] : [];
  }
  return shellTool.test(name) && typeof args.command === 'string'
    ? readCommandSegments(args.command) : [];
}

// Best effort only. Never expand variables or access a tool-supplied path.
function* shellFiles(text: string) {
  const [command, ...words] = text.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
  if (!command) return;
  const tool = path.win32.basename(command).toLowerCase();
  let script = tool === 'sed' || tool === 'awk';
  let skip = false;
  for (const word of words) {
    if (skip) {
      skip = false;
      continue;
    }
    if (/^\d*>|^&>/.test(word)) break;
    if (word.startsWith('-')) {
      skip = ((tool === 'head' || tool === 'tail') && /^(-[nc]|--lines|--bytes)$/.test(word)) ||
        (tool === 'get-content' && /^-(TotalCount|Head|Tail)$/i.test(word));
      if ((tool === 'sed' || tool === 'awk') && /^-[ef]$/.test(word)) {
        script = false;
        skip = true;
      }
      continue;
    }
    if (script) {
      script = false;
      continue;
    }
    const file = word.replace(/^(['"])(.*)\1$/, '$2');
    if (file && !/[$`*?<>]/.test(file)) yield file;
  }
}

export function extractFileReads(events: readonly Event[]): FileRead[] {
  const reads = new Map<string, FileRead['confidence']>();
  for (const event of events) {
    if (event.type !== 'tool_call' || !isRecord(event.input)) continue;
    for (const { text } of readSources(event.name, event.input)) {
      if (!text.trim()) continue;
      if (readTool.test(event.name)) reads.set(text, 'exact');
      else for (const file of shellFiles(text)) if (!reads.has(file)) reads.set(file, 'shell-heuristic');
    }
  }
  return Array.from(reads, ([path, confidence]) => ({ path, confidence }));
}

function* skillEvents(name: string, input: unknown, turnIndex: number): Generator<Candidate> {
  if (typeof input !== 'object' || !input) return;
  const args = input as Record<string, unknown>;
  const skill = args.skill ?? args.id ?? args.name;
  if (name.toLowerCase() === 'skill' && typeof skill === 'string') {
    yield { load: { type: 'skill_load', skillName: skill.split(':').at(-1)!, source: 'native-event', turnIndex } };
  }
  const sources = readSources(name, args);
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

function matchesRead(output: string, path: string, disk: string | undefined, mode: ReadSegment['match']): boolean {
  if (!disk?.trim()) return false;
  const text = disk.replaceAll('\r\n', '\n');
  let required = text;
  if (mode === 'prefix') {
    const header = /^---[ \t]*\n[\s\S]*?\n---[ \t]*\n\s*\S/u.exec(text);
    if (!header) return false;
    const prefix = /^.{1,200}/su.exec(text)![0];
    required = text.slice(0, Math.max(header[0].length, prefix.length));
  }
  let start = output.indexOf(required);
  if (start < 0) return false;
  // Strip every actual read, including partial lines beyond the minimum
  // prefix. Error examples in the skill itself are not shell diagnostics.
  const residual: string[] = [];
  let cursor = 0;
  while (start >= 0) {
    residual.push(output.slice(cursor, start));
    let matched = required.length;
    while (matched < text.length && output[start + matched] === text[matched]) matched++;
    cursor = start + matched;
    start = output.indexOf(required, cursor);
  }
  residual.push(output.slice(cursor));
  const failure = /no such file|permission denied|access (?:is )?denied|cannot find (?:path|the file)|ENOENT|EACCES/i;
  const normalize = (s: string) => s.replaceAll('\\', '/').toLowerCase();
  const target = normalize(path).replace(/^\.\//, '');
  return !residual.join('\n').split('\n').some((line) => {
    if (!failure.test(line)) return false;
    if (/SKILL\.md/i.test(line)) {
      const paths = normalize(line).match(/[^\s'"‘’]+skill\.md\b/gu) ?? [];
      return !paths.length || paths.some((file) => file === target || file.endsWith('/' + target));
    }
    return !/^\s*\S+:\s+.+:\s+/.test(line);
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
        if (failed && !(match && load.path && matchesRead(text, load.path, expected?.(load.path), match))) continue;
        loads.set(load.skillName, load);
      }
      return [...loads.values()];
    },
    hasPending() {
      return pending.size > 0;
    },
  };
}

function count(n: unknown): number | undefined {
  return nonNegativeNumber(n) ? n : undefined;
}

export function usage(raw: Record<string, unknown> = {}, driver?: EvalDriverId): Usage {
  const cost = raw.cost && typeof raw.cost === 'object' ? raw.cost : undefined;
  const usd = cost && (!('currency' in cost) || cost.currency == null || cost.currency === 'USD')
    ? ('total' in cost ? cost.total : undefined) ?? ('amount' in cost ? cost.amount : undefined)
    : undefined;
  const total = driver === 'codex' ? count(raw.input_tokens) : undefined;
  const cacheReadTokens = count(raw.cached_input_tokens ?? raw.cachedReadTokens ?? raw.cache_read_input_tokens ??
    raw.cacheRead ?? raw.cacheReadTokens);
  const uncachedInputTokens = total === undefined
    ? count(raw.uncachedInputTokens ?? raw.inputTokens ?? raw.input_tokens ?? raw.input)
    : Math.max(0, total - (cacheReadTokens ?? 0));
  const fields = {
    uncachedInputTokens, cacheReadTokens,
    outputTokens: count(raw.outputTokens ?? raw.output_tokens ?? raw.output),
    thinkingTokens: count(raw.thoughtTokens ?? raw.thinking_tokens ?? raw.reasoning_output_tokens ?? raw.thinkingTokens),
    costUsd: count(raw.total_cost_usd ?? raw.costUsd ?? usd),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, n]) => n !== undefined));
}
