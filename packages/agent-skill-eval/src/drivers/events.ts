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

type Dialect = 'bash-zsh' | 'literal' | 'cmd' | 'powershell';
type ShellPart = { text: string; gated: boolean; piped: boolean; dialect: Dialect };
type ReadSegment = { text: string; tool: string; dialect: Dialect; match: 'whole' | 'prefix'; recoverable: boolean };
type Candidate = { load: Load; segment?: ReadSegment; expanded?: boolean };

function splitShellSegments(body: string, dialect: Dialect): ShellPart[] {
  const cmd = dialect === 'cmd';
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
      segments.push({ text, gated, piped, dialect });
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
    if (ch === '\\' && !cmd && dialect !== 'powershell') {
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
    if (!current && /[ \t]/.test(ch)) continue;
    if (ch === 'c' && !cmd && !innerParens && !current && /^case\s/.test(body.slice(i))) {
      caseDepths.push(groups.length);
    }
    if (ch === 'e' && caseDepths.length && !current && /^esac(?=$|[\s;|&)])/.test(body.slice(i))) {
      caseDepths.pop();
    }
    // Parentheses within a command (including $(...)) belong to that
    // command. Their separators and closers cannot end an outer group.
    if (innerParens || (ch === '(' && current)) {
      if (ch === '(') innerParens++;
      if (ch === ')') innerParens--;
      current += ch;
      continue;
    }
    if ((ch === '(' || (ch === '{' && /\s/.test(body[i + 1] ?? ''))) && !current) {
      groups.push({ close: ch === '(' ? ')' : '}', gated });
      continuation = false;
      continue;
    }
    const group = groups.at(-1);
    if (group?.close === ch && (ch === ')' ? caseDepths.at(-1) !== groups.length : !current)) {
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
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|' ||
        (ch === '&' && body[i - 1] !== '>' && body[i - 1] !== '<' && body[i + 1] !== '>')) {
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
function shellParts(command: string, dialect: Dialect = 'bash-zsh'): ShellPart[] {
  return splitShellSegments(command, dialect).flatMap((part) => {
    if (dialect === 'bash-zsh' && /^(?:set\s+(?:\+B|-o\s+ignore_?braces|\+o\s+braceexpand)|setopt\s+ignore_?braces)\b/i.test(part.text))
      dialect = 'literal';
    const sh = /^(?:\S*\/)?((?:ba|z|da|a)?sh)\s+((?:[-+]\w+\s+)*-\w*c\w*)\s+([\s\S]+)$/i.exec(part.text);
    const win = /^(?:(cmd)(?:\.exe)?\s+(?:\/[a-zA-Z]+\s+)*\/c|(?:powershell|pwsh)(?:\.exe)?\s+(?:-\S+\s+)*-Command)\s+([\s\S]+)$/i.exec(part.text);
    let inner: string;
    let childDialect: Dialect;
    if (sh) {
      childDialect = /^(bash|zsh)$/i.test(sh[1]) && !/\+\w*B/.test(sh[2]) ? 'bash-zsh' : 'literal';
      inner = shellWords(sh[3], dialect).next().value?.text ?? '';
    } else if (win) {
      childDialect = win[1] ? 'cmd' : 'powershell';
      inner = win[2].replace(/^(['"])([\s\S]*)\1$/, '$2');
    } else return [{ ...part, dialect }];
    return shellParts(inner, childDialect).map((child, i) => ({
      ...child, gated: part.gated || child.gated, piped: child.piped || (i === 0 && part.piped),
    }));
  });
}

function readCommandSegments(command: string): ReadSegment[] {
  const parts = shellParts(command);
  const segments: ReadSegment[] = [];
  let terminated = false;
  let pipelineStart = 0;
  for (const { text, gated, piped, dialect } of parts) {
    if (!piped) pipelineStart = segments.length;
    if (/^(?:exit|return|exec)\b/i.test(text)) terminated = true;
    const read = /^(?:[^\s"']*[\\/])?(cat|sed|head|tail|less|more|nl|awk|Get-Content|type)(?=\s|$)/i.exec(text);
    if (!read) continue;
    const partial = /^(?:head|sed|awk|tail)$/i.test(read[1]) || /^Get-Content\s.*-(?:Head|TotalCount)\b/i.test(text);
    if (partial && piped) {
      for (const upstream of segments.slice(pipelineStart)) upstream.match = 'prefix';
    }
    const tool = read[1].toLowerCase();
    segments.push({
      text: text.slice(read[0].length), tool, match: partial ? 'prefix' : 'whole',
      dialect: tool === 'get-content' ? 'powershell' : tool === 'type' ? 'cmd' : dialect,
      recoverable: parts.length >= 2 && !gated && !terminated,
    });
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

type Word = { text: string; marks: number[] };

// Keep offsets of active punctuation through quote removal and adjacent
// fragments. Redirections consume one word, even without surrounding spaces.
function* shellWords(source: string, dialect: Dialect): Generator<Word> {
  const posix = dialect === 'bash-zsh' || dialect === 'literal';
  let redirect = false;
  let i = 0;
  while (i < source.length) {
    if (/\s/.test(source[i])) {
      i++;
      continue;
    }
    let text = '';
    const marks: number[] = [];
    let quote = '';
    const start = i;
    while (i < source.length) {
      const ch = source[i];
      if (!quote && /[\s<>]/.test(ch)) break;
      i++;
      if (ch === quote) {
        quote = '';
        continue;
      }
      if (!quote && (ch === '"' || ch === "'")) {
        quote = ch;
        continue;
      }
      if (posix && ch === '\\' && quote !== "'" && i < source.length && (!quote || /["\\$\x60\n]/.test(source[i]))) {
        if (source[i] !== '\n') text += source[i];
        i++;
        continue;
      }
      if (!quote && /[{},]/.test(ch)) marks.push(text.length);
      text += ch;
    }
    const operator = source[i] === '>' || source[i] === '<';
    if (start < i && !redirect && !(operator && /^(?:\d*|&)$/.test(text))) yield { text, marks };
    redirect = operator;
    if (operator) {
      i++;
      while (i < source.length && /[<>&|]/.test(source[i])) i++;
    }
  }
}

function* fileArguments({ tool, text, dialect }: ReadSegment) {
  let script = tool === 'sed' || tool === 'awk';
  let options = true;
  let skip = false;
  for (const word of shellWords(text, dialect)) {
    const arg = word.text;
    if (skip) {
      skip = false;
      continue;
    }
    if (options && arg.startsWith('-')) {
      if (arg === '--') options = false;
      if ((tool === 'sed' || tool === 'awk') && /^(-[ef]|--(?:expression|file|source)(?:=|$))/.test(arg)) {
        script = false;
        skip = /^(-[ef]|--(?:expression|file|source))$/.test(arg);
      } else {
        skip = ((tool === 'head' || tool === 'tail') && /^(-[nc]|--lines|--bytes|--pid|-s|--sleep-interval)$/.test(arg)) ||
          (tool === 'get-content' && /^-(TotalCount|Head|Tail|Encoding|ReadCount|Delimiter|Filter|Include|Exclude)$/i.test(arg)) ||
          (tool === 'awk' && /^(-[Fv]|--assign|--field-separator)$/.test(arg)) ||
          (tool === 'nl' && /^(-[bdfhilnpsvw]|--(?:body-numbering|number-separator|number-width))$/.test(arg)) ||
          (tool === 'less' && /^(-[pPtx]|--pattern|--tabs)$/.test(arg));
      }
      continue;
    }
    if (script) {
      script = false;
      continue;
    }
    if (tool === 'awk' && /^[a-zA-Z_]\w*=/.test(arg)) continue;
    if (arg) yield word;
  }
}

type Expansion = { parts: (string | Expansion[])[]; count: number; chars: number };
type Budget = { count: number; chars: number };
const expansionBudget = (): Budget => ({ count: 256, chars: 256 * 1024 });

// Compute sums across alternatives and products across adjacent groups
// before allocating any expanded strings. Reject an entire oversized word.
function expandWord({ text, marks }: Word, budget: Budget): string[] | undefined {
  let cursor = 0;
  const limit = Math.min(64, budget.count);
  function sequence(start: number, depth: number): Expansion | undefined {
    if (depth > 16) return;
    const parts: Expansion['parts'] = [];
    let count = 1;
    let chars = 0;
    while (cursor < marks.length) {
      const pos = marks[cursor];
      if (text[pos] === ',' && !depth) {
        cursor++;
        continue;
      }
      if (text[pos] !== '{') break;
      parts.push(text.slice(start, pos));
      chars += count * (pos - start);
      const choices: Expansion[] = [];
      let size = 0;
      let length = 0;
      do {
        const branch = sequence(marks[cursor++] + 1, depth + 1);
        if (!branch) return;
        size += branch.count;
        length += branch.chars;
        if (size * count > limit || chars * size + count * length > budget.chars) return;
        choices.push(branch);
      } while (text[marks[cursor]] === ',');
      if (choices.length < 2 || text[marks[cursor]] !== '}') return;
      start = marks[cursor++] + 1;
      parts.push(choices);
      chars = chars * size + count * length;
      count *= size;
    }
    const end = marks[cursor] ?? text.length;
    chars += count * (end - start);
    if (chars > budget.chars) return;
    parts.push(text.slice(start, end));
    return { parts, count, chars };
  }
  function generate({ parts }: Expansion): string[] {
    let paths = [''];
    for (const part of parts) {
      const suffixes = typeof part === 'string' ? [part] : part.flatMap(generate);
      paths = paths.flatMap(prefix => suffixes.map(suffix => prefix + suffix));
    }
    return paths;
  }
  const plan = sequence(0, 0);
  if (!plan || cursor !== marks.length || plan.count < 2) return;
  budget.count -= plan.count;
  budget.chars -= plan.chars;
  return generate(plan);
}

type ShellRead = { file: string; segment: ReadSegment; expanded: boolean };

// Either the stem or extension may be one alternative of an unresolved list.
const unresolvedSkill = /(?:^|[\\/{,])(?:SKILL|\{(?:[^{}\\/,]*,)*SKILL(?:,[^{}\\/,]*)*\})\.(?:md|\{(?:[^{}\\/,]*,)*md(?:,[^{}\\/,]*)*\})(?:$|[,}])/i;

// An unresolved skill operand is evidence of a gap, never a literal skill.
// Other dynamic paths are irrelevant to skill observability.
function* shellFiles(command: string, budget: Budget): Generator<ShellRead | undefined> {
  for (const segment of readCommandSegments(command)) {
    for (const word of fileArguments(segment)) {
      const expanded = /[{}]/.test(word.text);
      const files = /[$\x60*?<>[\]]/.test(word.text) ? undefined
        : !expanded ? [word.text] : segment.dialect === 'bash-zsh' ? expandWord(word, budget) : undefined;
      if (!files) {
        if (unresolvedSkill.test(word.text)) yield undefined;
        continue;
      }
      for (const file of files) {
        if (file) yield { file, segment, expanded };
      }
    }
  }
}

function exactPath(name: string, args: Record<string, unknown>): string | undefined {
  if (!readTool.test(name)) return;
  const file = args.Path ?? args.file_path ?? args.filePath ?? args.path;
  return typeof file === 'string' && file.trim() ? file : undefined;
}

export function extractFileReads(events: readonly Event[]): FileRead[] {
  const reads = new Map<string, FileRead['confidence']>();
  for (const event of events) {
    if (event.type !== 'tool_call' || !isRecord(event.input)) continue;
    const exact = exactPath(event.name, event.input);
    if (exact) reads.set(exact, 'exact');
    if (shellTool.test(event.name) && typeof event.input.command === 'string') {
      for (const read of shellFiles(event.input.command, expansionBudget())) {
        if (read && !reads.has(read.file)) reads.set(read.file, 'shell-heuristic');
      }
    }
  }
  return Array.from(reads, ([path, confidence]) => ({ path, confidence }));
}

function* skillEvents(name: string, args: Record<string, unknown>, turnIndex: number, budget: Budget): Generator<Candidate | undefined> {
  const skill = args.skill ?? args.id ?? args.name;
  if (name.toLowerCase() === 'skill' && typeof skill === 'string') {
    yield { load: { type: 'skill_load', skillName: skill.split(':').at(-1)!, source: 'native-event', turnIndex } };
  }
  const load = (path: string, skillName: string): Load => ({ type: 'skill_load', skillName, path, source: 'file-read', turnIndex });
  const exact = exactPath(name, args);
  if (exact) {
    // Some hosts supply multiple space-separated paths in a single read.
    const pattern = /((?:[^\s"']*[\\/])?([^\\/\s"']+)[\\/]SKILL\.md)(?=$|[\s"';|&])/gi;
    for (const match of exact.matchAll(pattern)) {
      if (!/[{}]/.test(match[2])) yield { load: load(match[1], match[2]) };
    }
  }
  if (!shellTool.test(name) || typeof args.command !== 'string') return;
  for (const read of shellFiles(args.command, budget)) {
    if (!read) {
      yield undefined;
      continue;
    }
    const { file, segment, expanded } = read;
    if (!/(?:^|[\\/])SKILL\.md$/i.test(file)) continue;
    const parts = file.split(/[\\/]/);
    const dir = parts.at(-2);
    if (!dir || dir === '.' || parts.includes('..') || /[\s"'{}$*?<>|&;(),\x60]/.test(dir) || /[{}]/.test(file)) {
      yield undefined;
      continue;
    }
    yield { load: load(file, dir), segment, expanded };
  }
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

function readEvidence(output: string, text: string, mode: ReadSegment['match'], spans: Map<number, number>) {
  if (!text.trim()) return;
  let required = text;
  if (mode === 'prefix') {
    const header = /^---[ \t]*\n[\s\S]*?\n---[ \t]*\n\s*\S/u.exec(text);
    if (!header) return;
    const prefix = /^.{1,200}/su.exec(text)![0];
    required = text.slice(0, Math.max(header[0].length, prefix.length));
  }
  let start = output.indexOf(required);
  let copies = 0;
  while (start >= 0) {
    copies++;
    let matched = required.length;
    while (matched < text.length && output[start + matched] === text[matched]) matched++;
    spans.set(start, Math.max(spans.get(start) ?? 0, start + matched));
    start = output.indexOf(required, start + matched);
  }
  if (copies) return { required, copies };
}

// Merge overlapping reads before inspecting diagnostics. A sibling's body
// can itself contain an error example naming another file in the batch.
function readFailures(output: string, spans: Map<number, number>, failed: boolean): (path: string) => boolean {
  if (!spans.size) return () => false;
  const residual: string[] = [];
  let cursor = 0;
  for (const [start, end] of [...spans].sort(([a], [b]) => a - b)) {
    if (cursor < start) residual.push(output.slice(cursor, start));
    cursor = Math.max(cursor, end);
  }
  residual.push(output.slice(cursor));
  const failure = /no such file|permission denied|access (?:is )?denied|cannot find (?:path|the file)|ENOENT|EACCES/i;
  const normalize = (s: string) => s.replaceAll('\\', '/').toLowerCase();
  const errors = new Set<string>();
  for (const line of residual.join('\n').split('\n')) {
    if (!failure.test(line)) continue;
    if (/SKILL\.md/i.test(line)) {
      const paths = normalize(line).match(/[^\s'"‘’]+skill\.md\b/gu) ?? [];
      if (failed && !paths.length) return () => true;
      for (const file of paths) errors.add(file);
    } else if (failed && !/^\s*\S+:\s+.+:\s+/.test(line)) return () => true;
  }
  return (path: string) => {
    const target = normalize(path).replace(/^\.\//, '');
    for (const file of errors) if (file === target || file.endsWith('/' + target)) return true;
    return false;
  };
}

export function pendingSkills(turnIndex: number) {
  const pending = new Map<string, { skills: Candidate[]; commands: Set<string>; budget: Budget }>();
  const finished = new Set<string>();
  let gap = false;
  return {
    observe(callId: string, name: string, input: unknown) {
      if (finished.has(callId) || !isRecord(input)) return;
      const call = pending.get(callId) ?? { skills: [], commands: new Set<string>(), budget: expansionBudget() };
      if (shellTool.test(name) && typeof input.command === 'string') {
        if (call.commands.has(input.command)) return;
        call.commands.add(input.command);
        pending.set(callId, call);
      }
      for (const candidate of skillEvents(name, input, turnIndex, call.budget)) {
        if (candidate) call.skills.push(candidate);
        else gap = true;
        pending.set(callId, call);
      }
    },
    finish(callId: string, failed?: boolean, output?: unknown, expected?: EvalSessionRequest['expectedSkillContent']) {
      const call = pending.get(callId);
      pending.delete(callId);
      finished.add(callId);
      if (!call?.skills.length) return [];
      const hasExpansion = call.skills.some(c => c.expanded);
      const text = failed || hasExpansion ? outputText(output).replaceAll('\r\n', '\n') : '';
      const loads = new Map<string, Load>();
      const spans = new Map<number, number>();
      const disks = new Map<string, string>();
      const groups = new Map<string, Set<string>>();
      const reads = call.skills.map(({ load, segment, expanded }) => {
        if (!failed && !hasExpansion) return { load };
        const disk = load.path && expected?.(load.path)?.replaceAll('\r\n', '\n');
        if (load.path && disk && hasExpansion) disks.set(load.path, disk);
        const evidence = segment && disk && (!failed || segment.recoverable)
          ? readEvidence(text, disk, segment.match, spans) : undefined;
        if (!failed && !expanded) return { load };
        if (load.path && evidence) {
          const paths = groups.get(evidence.required) ?? new Set<string>();
          groups.set(evidence.required, paths.add(load.path));
          return { load, path: load.path, evidence, paths, expanded };
        }
        if (expanded) gap = true;
      });
      // A full cat can supply even a shorter head prefix or substring body.
      // Count each competing path once, including repeated alternatives and updates.
      for (const [required, paths] of groups) {
        for (const [path, disk] of disks) if (disk.includes(required)) paths.add(path);
      }
      const readFailed = readFailures(text, spans, !!failed);
      for (const entry of reads) {
        if (!entry) continue;
        if (entry.path && (readFailed(entry.path) || (entry.expanded && entry.paths.size > entry.evidence.copies))) {
          if (entry.expanded) gap = true;
          continue;
        }
        loads.set(entry.load.skillName, entry.load);
      }
      return [...loads.values()];
    },
    hasPending() {
      for (const call of pending.values()) if (call.skills.length) return true;
      return false;
    },
    hasObservabilityGap() {
      return gap;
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
