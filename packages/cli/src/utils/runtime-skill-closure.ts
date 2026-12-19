import { isOsMetadataFileName, isPathInside, readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { isSkillAuthorOnlyPath } from '@lesliechan721/aw-plugin-core/skill-authoring';
import { resolveBundlePlatformRoot, scanNodeImportContract, type PlatformTarget } from '@lesliechan721/aw-plugin-core/manifest';
import { isUtf8 } from 'node:buffer';
import path from 'node:path';

import fs from 'fs-extra';

import { calculateFileDigest } from './bundle-integrity.js';

const CORE_RESOURCE_ROOT_PATTERN = /^(?:\.\/)?(?:references|assets|scripts|agents|evals|providers)(?:[\\/]|$)/u;
const ABSOLUTE_CORE_RESOURCE_PATTERN = /^\/(?:references|assets|scripts|agents|evals|providers)(?:\/|$)/u;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:/u;
const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const ASCII_PUNCTUATION_PATTERN = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/u;
const LINE_MARKER_PATTERN = /:\d+(?::\d+)?$/u;

type RuntimeSkillReferenceSource = 'markdown-link' | 'inline-code' | 'inline-command' | 'plain-text';

interface RuntimeSkillReference {
  lexicalTarget: string;
  source: RuntimeSkillReferenceSource;
  commandPathTarget?: string;
  explicitLocalExecution?: boolean;
  directLocalExecution?: boolean;
}

export interface SkillRuntimeIncludeEvidence {
  id: string;
  source: string;
  sourceDigest: string;
}

export interface SkillRuntimeProjectionEvidence {
  platform: PlatformTarget;
  skill: string;
  target: string;
  sourceDigest: string;
  targetDigest: string;
  transformedByIncludes?: SkillRuntimeIncludeEvidence[];
}

export interface SkillIncludeProjectionEvidence {
  platform: PlatformTarget;
  skill: string;
  target: string;
  targetDigest: string;
  includes: SkillRuntimeIncludeEvidence[];
}

function formatReference(
  skillKey: string,
  source: RuntimeSkillReferenceSource | 'projection',
  lexicalTarget: string,
  origin = 'SKILL.md',
): string {
  const sourceLabel = source === 'projection' ? 'projection' : source;
  const originLabel = origin === 'SKILL.md' ? '' : ` from ${JSON.stringify(origin)}`;
  return `skill ${JSON.stringify(skillKey)} ${sourceLabel} target ${JSON.stringify(lexicalTarget)}${originLabel}`;
}

interface MarkdownDestination {
  lexicalTarget: string;
  end: number;
}

interface MarkdownScanResult {
  proseForLinks: string;
  inlineCodeSnippets: string[];
  commandSnippets: string[];
}

interface MarkdownLine {
  body: string;
  ending: string;
}

function isEscaped(content: string, index: number): boolean {
  let backslashes = 0;
  for (let position = index - 1; position >= 0 && content[position] === '\\'; position -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

const COMMAND_FENCE_LANGUAGES = new Set([
  '',
  'sh',
  'bash',
  'zsh',
  'shell',
  'powershell',
  'pwsh',
  'ps1',
  'cmd',
]);

function parseFence(line: string): {
  marker: '`' | '~';
  length: number;
  capturesCommands: boolean;
} | undefined {
  let position = 0;
  while (position < line.length && position < 4 && line[position] === ' ') position += 1;
  if (position > 3) return undefined;
  const marker = line[position];
  if (marker !== '`' && marker !== '~') return undefined;
  let end = position;
  while (line[end] === marker) end += 1;
  if (end - position < 3) return undefined;
  if (marker === '`' && line.slice(end).includes('`')) return undefined;
  const info = line.slice(end).trim();
  const language = info.split(/\s+/u, 1)[0]?.toLowerCase() ?? '';
  return {
    marker,
    length: end - position,
    capturesCommands: COMMAND_FENCE_LANGUAGES.has(language),
  };
}

function isClosingFence(
  line: string,
  fence: { marker: '`' | '~'; length: number },
): boolean {
  let position = 0;
  while (position < line.length && position < 4 && line[position] === ' ') position += 1;
  if (position > 3 || line[position] !== fence.marker) return false;
  let end = position;
  while (line[end] === fence.marker) end += 1;
  return end - position >= fence.length && line.slice(end).trim() === '';
}

function splitMarkdownLines(content: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let position = 0;
  while (position < content.length) {
    const lineEnd = content.indexOf('\n', position);
    const end = lineEnd < 0 ? content.length : lineEnd;
    lines.push({
      body: content.slice(position, end),
      ending: lineEnd < 0 ? '' : '\n',
    });
    position = lineEnd < 0 ? content.length : lineEnd + 1;
  }
  return lines;
}

function maskMarkdownCode(content: string): string {
  return content.replace(/[^\n]/gu, ' ');
}

function isBlankMarkdownLine(line: string): boolean {
  return line.trim() === '';
}

function isIndentedCodeLine(line: string): boolean {
  return line.startsWith('\t') || line.startsWith('    ');
}

function stripIndentedCodePrefix(line: string): string {
  return line.startsWith('\t') ? line.slice(1) : line.slice(4);
}

function hasIndentedCodeContinuation(lines: readonly MarkdownLine[], start: number): boolean {
  let position = start;
  while (position < lines.length && isBlankMarkdownLine(lines[position]!.body)) position += 1;
  return position < lines.length && isIndentedCodeLine(lines[position]!.body);
}

function findClosingCodeSpan(content: string, start: number, markerLength: number): number {
  let position = start;
  while (position < content.length) {
    const opening = content.indexOf('`', position);
    if (opening < 0) return -1;
    if (isEscaped(content, opening)) {
      position = opening + 1;
      continue;
    }
    let length = 1;
    while (content[opening + length] === '`') length += 1;
    if (length === markerLength) return opening;
    position = opening + length;
  }
  return -1;
}

function partitionInlineCode(
  content: string,
  inlineCodeSnippets: string[],
): string {
  let proseForLinks = '';
  let position = 0;
  while (position < content.length) {
    let opening = content.indexOf('`', position);
    while (opening >= 0 && isEscaped(content, opening)) {
      opening = content.indexOf('`', opening + 1);
    }
    if (opening < 0) {
      proseForLinks += content.slice(position);
      break;
    }
    let markerLength = 1;
    while (content[opening + markerLength] === '`') markerLength += 1;
    const closing = findClosingCodeSpan(
      content,
      opening + markerLength,
      markerLength,
    );
    if (closing < 0) {
      proseForLinks += content.slice(position);
      break;
    }
    proseForLinks += content.slice(position, opening);
    const end = closing + markerLength;
    inlineCodeSnippets.push(content.slice(opening + markerLength, closing));
    proseForLinks += maskMarkdownCode(content.slice(opening, end));
    position = end;
  }
  return proseForLinks;
}

function scanMarkdown(content: string): MarkdownScanResult {
  const lines = splitMarkdownLines(content);
  const inlineCodeSnippets: string[] = [];
  const commandSnippets: string[] = [];
  let proseWithoutInlineCode = '';
  let lineIndex = 0;

  while (lineIndex < lines.length) {
    const line = lines[lineIndex]!;
    const fence = parseFence(line.body);
    if (fence) {
      proseWithoutInlineCode += maskMarkdownCode(line.body) + line.ending;
      lineIndex += 1;
      let commandSnippet = '';
      while (lineIndex < lines.length) {
        const fencedLine = lines[lineIndex]!;
        proseWithoutInlineCode += maskMarkdownCode(fencedLine.body) + fencedLine.ending;
        lineIndex += 1;
        if (isClosingFence(fencedLine.body, fence)) break;
        if (fence.capturesCommands) {
          commandSnippet += fencedLine.body + fencedLine.ending;
        }
      }
      if (fence.capturesCommands && commandSnippet !== '') {
        commandSnippets.push(commandSnippet);
      }
      continue;
    }

    if (!isBlankMarkdownLine(line.body) && isIndentedCodeLine(line.body)) {
      let commandSnippet = '';
      while (lineIndex < lines.length) {
        const indentedLine = lines[lineIndex]!;
        if (isBlankMarkdownLine(indentedLine.body)) {
          if (!hasIndentedCodeContinuation(lines, lineIndex + 1)) break;
          proseWithoutInlineCode += maskMarkdownCode(indentedLine.body) + indentedLine.ending;
          commandSnippet += indentedLine.ending;
          lineIndex += 1;
          continue;
        }
        if (!isIndentedCodeLine(indentedLine.body)) break;
        proseWithoutInlineCode += maskMarkdownCode(indentedLine.body) + indentedLine.ending;
        commandSnippet += stripIndentedCodePrefix(indentedLine.body) + indentedLine.ending;
        lineIndex += 1;
      }
      if (commandSnippet !== '') commandSnippets.push(commandSnippet);
      continue;
    }

    proseWithoutInlineCode += line.body + line.ending;
    lineIndex += 1;
  }

  return {
    proseForLinks: partitionInlineCode(proseWithoutInlineCode, inlineCodeSnippets),
    inlineCodeSnippets,
    commandSnippets,
  };
}

function findClosingBracket(content: string, opening: number): number {
  let depth = 0;
  for (let position = opening + 1; position < content.length; position += 1) {
    const character = content[position];
    if (character === '\n') return -1;
    if (character === '\\') {
      position += 1;
      continue;
    }
    if (character === '[') depth += 1;
    if (character === ']' && depth === 0) return position;
    if (character === ']') depth -= 1;
  }
  return -1;
}

function skipMarkdownWhitespace(content: string, start: number): number {
  let position = start;
  while (content[position] === ' ' || content[position] === '\t') position += 1;
  return position;
}

function findDefinitionDestinationStart(content: string, start: number): number | undefined {
  let position = skipMarkdownWhitespace(content, start);
  if (content[position] === '\r' && content[position + 1] === '\n') position += 1;
  if (content[position] !== '\n') return position;
  position += 1;
  let indentation = 0;
  while (content[position] === ' ' && indentation < 4) {
    position += 1;
    indentation += 1;
  }
  if (indentation > 3 || content[position] === '\t') return undefined;
  return position;
}

function findInlineDestinationEnd(content: string, start: number): number {
  let position = skipMarkdownWhitespace(content, start);
  if (content[position] === ')') return position + 1;
  const opening = content[position];
  const closing = opening === '(' ? ')' : opening;
  if (opening !== '"' && opening !== "'" && opening !== '(') return -1;
  position += 1;
  let depth = 0;
  for (; position < content.length && content[position] !== '\n'; position += 1) {
    if (content[position] === '\\') {
      position += 1;
      continue;
    }
    if (opening === '(' && content[position] === '(') depth += 1;
    if (content[position] === closing) {
      if (opening === '(' && depth > 0) {
        depth -= 1;
        continue;
      }
      position = skipMarkdownWhitespace(content, position + 1);
      return content[position] === ')' ? position + 1 : -1;
    }
  }
  return -1;
}

function parseMarkdownDestination(
  content: string,
  start: number,
  mode: 'inline' | 'definition',
): MarkdownDestination | undefined {
  let position = skipMarkdownWhitespace(content, start);
  if (content[position] === '<') {
    const destinationStart = position + 1;
    position += 1;
    while (position < content.length && content[position] !== '\n') {
      if (content[position] === '\\') {
        position += 2;
        continue;
      }
      if (content[position] === '>') {
        const lexicalTarget = content.slice(destinationStart, position);
        if (mode === 'definition') return { lexicalTarget, end: position + 1 };
        const end = findInlineDestinationEnd(content, position + 1);
        return end < 0 ? undefined : { lexicalTarget, end };
      }
      position += 1;
    }
    return undefined;
  }

  const destinationStart = position;
  let depth = 0;
  while (position < content.length && content[position] !== '\n') {
    const character = content[position];
    if (character === '\\') {
      position += 2;
      continue;
    }
    if (character === '(') {
      depth += 1;
      position += 1;
      continue;
    }
    if (character === ')') {
      if (depth > 0) {
        depth -= 1;
        position += 1;
        continue;
      }
      if (mode === 'inline') {
        return {
          lexicalTarget: content.slice(destinationStart, position),
          end: position + 1,
        };
      }
      break;
    }
    if (character === ' ' || character === '\t') break;
    position += 1;
  }
  if (position === destinationStart || depth !== 0) return undefined;
  const lexicalTarget = content.slice(destinationStart, position);
  if (mode === 'definition') return { lexicalTarget, end: position };
  const end = findInlineDestinationEnd(content, position);
  return end < 0 ? undefined : { lexicalTarget, end };
}

function extractDefinitionReferences(content: string): RuntimeSkillReference[] {
  const references: RuntimeSkillReference[] = [];
  let lineStart = 0;
  while (lineStart < content.length) {
    const lineEnd = content.indexOf('\n', lineStart);
    const end = lineEnd < 0 ? content.length : lineEnd;
    let position = lineStart;
    while (position < end && position - lineStart < 4 && content[position] === ' ') position += 1;
    if (position - lineStart <= 3 && content[position] === '[' && !isEscaped(content, position)) {
      const closingBracket = findClosingBracket(content, position);
      if (closingBracket >= 0 && content[closingBracket + 1] === ':') {
        const destinationStart = findDefinitionDestinationStart(content, closingBracket + 2);
        const destination = destinationStart === undefined
          ? undefined
          : parseMarkdownDestination(content, destinationStart, 'definition');
        if (destination) {
          references.push({
            lexicalTarget: destination.lexicalTarget,
            source: 'markdown-link',
          });
        }
      }
    }
    if (lineEnd < 0) break;
    lineStart = lineEnd + 1;
  }
  return references;
}

function extractMarkdownReferences(content: string): RuntimeSkillReference[] {
  const references = extractDefinitionReferences(content);
  let position = 0;
  while (position < content.length) {
    if (content[position] !== '[' || isEscaped(content, position)) {
      position += 1;
      continue;
    }
    const closingBracket = findClosingBracket(content, position);
    if (closingBracket < 0 || content[closingBracket + 1] !== '(') {
      position += 1;
      continue;
    }
    const destination = parseMarkdownDestination(content, closingBracket + 2, 'inline');
    if (!destination) {
      position = closingBracket + 1;
      continue;
    }
    references.push({
      lexicalTarget: destination.lexicalTarget,
      source: 'markdown-link',
    });
    position = destination.end;
  }
  return references;
}

function stripCommandTokenPunctuation(token: string): string {
  return token
    .replace(/^[('"[{,;]+/u, '')
    .replace(/[)'"\]},;]+$/u, '');
}

function stripShellRedirectionPrefix(token: string): string {
  return token.replace(/^\d*(?:<<<|<<|<>|>>|>&|<&|>|<)/u, '');
}

interface CommandTokenCandidate {
  lexicalTarget: string;
  pathTarget: string;
}

function extractCommandTokenCandidates(content: string): CommandTokenCandidate[] {
  const candidates: CommandTokenCandidate[] = [];
  for (const rawToken of content.split(/\s+/u)) {
    if (!rawToken) continue;
    const token = stripCommandTokenPunctuation(rawToken);
    if (token) candidates.push({
      lexicalTarget: token,
      pathTarget: stripShellRedirectionPrefix(token),
    });
    const assignmentIndex = token.indexOf('=');
    if (assignmentIndex >= 0 && assignmentIndex < token.length - 1) {
      const assignmentTarget = stripCommandTokenPunctuation(token.slice(assignmentIndex + 1));
      candidates.push({
        lexicalTarget: assignmentTarget,
        pathTarget: stripShellRedirectionPrefix(assignmentTarget),
      });
    }
  }
  return candidates;
}

const LOCAL_EXECUTION_INTERPRETERS = new Set([
  'node',
  'python',
  'python3',
  'sh',
  'bash',
  'deno',
  'bun',
  'powershell',
  'pwsh',
  'cmd',
]);

const WINDOWS_DRIVE_RELATIVE_PATH_PATTERN = /^[A-Za-z]:[^\\/]/u;

function normalizedWindowsLocalExecutionTarget(target: string): string | undefined {
  if (!target.startsWith('.\\')) return undefined;
  return `./${target.slice(2).replaceAll('\\', '/')}`;
}

function explicitLocalExecutionTargets(commandSnippet: string): Map<
  string,
  { pathTarget: string; direct: boolean }
> {
  const targets = new Map<string, { pathTarget: string; direct: boolean }>();
  for (const segment of commandSnippet.split(/(?:\r?\n|&&|\|\||[;|])/u)) {
    const normalizedSegment = segment.replace(/^\s*\$\s+/u, '');
    const candidates = extractCommandTokenCandidates(normalizedSegment);
    const executionTokens = normalizedSegment
      .split(/\s+/u)
      .map(stripCommandTokenPunctuation)
      .filter(Boolean);
    let executableIndex = 0;
    while (
      executableIndex < executionTokens.length
      && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(executionTokens[executableIndex]!)
    ) {
      executableIndex += 1;
    }
    const executableToken = executionTokens[executableIndex];
    const executable = executableToken === undefined
      ? undefined
      : stripShellRedirectionPrefix(executableToken);
    if (!executable) continue;
    if (LOCAL_EXECUTION_INTERPRETERS.has(executable)) {
      for (const candidate of candidates) {
        if (candidate.pathTarget.startsWith('./')) {
          targets.set(candidate.lexicalTarget, { pathTarget: candidate.pathTarget, direct: false });
        }
      }
      for (const argument of executionTokens.slice(executableIndex + 1)) {
        if (WINDOWS_DRIVE_RELATIVE_PATH_PATTERN.test(argument)) {
          targets.set(argument, { pathTarget: argument, direct: false });
        }
      }
      if (executable === 'powershell' || executable === 'pwsh') {
        for (const argument of executionTokens.slice(executableIndex + 1)) {
          const normalized = normalizedWindowsLocalExecutionTarget(argument);
          if (normalized) targets.set(argument, { pathTarget: normalized, direct: false });
        }
      }
      if (executable === 'cmd') {
        const commandSwitchIndex = executionTokens.findIndex(
          (token, index) => index > executableIndex && token.toLowerCase() === '/c',
        );
        const commandTarget = commandSwitchIndex < 0
          ? undefined
          : executionTokens[commandSwitchIndex + 1];
        if (commandTarget) {
          const normalized = normalizedWindowsLocalExecutionTarget(commandTarget);
          if (normalized) {
            targets.set(commandTarget, { pathTarget: normalized, direct: false });
          }
        }
      }
      continue;
    }
    if (
      executable.startsWith('./')
      && executable !== './'
      && (
        executionTokens.length > executableIndex + 1
        || commandSnippet.includes('\n')
        || !executable.endsWith('.json')
      )
    ) {
      targets.set(executableToken, { pathTarget: executable, direct: true });
    }
  }
  return targets;
}

function commandSnippetHasExecutionSignal(commandSnippet: string): boolean {
  for (const segment of commandSnippet.split(/(?:\r?\n|&&|\|\||[;|])/u)) {
    const tokens = segment
      .replace(/^\s*\$\s+/u, '')
      .split(/\s+/u)
      .map(stripCommandTokenPunctuation)
      .filter(Boolean);
    let executableIndex = 0;
    while (
      executableIndex < tokens.length
      && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[executableIndex]!)
    ) {
      executableIndex += 1;
    }
    const executable = stripShellRedirectionPrefix(tokens[executableIndex] ?? '');
    if (
      LOCAL_EXECUTION_INTERPRETERS.has(executable)
      || executable.startsWith('./')
      || tokens.length > executableIndex + 1
    ) {
      return true;
    }
  }
  return false;
}

function extractCommandReferences(
  commandSnippets: readonly string[],
  requireExecutionSignal = false,
): RuntimeSkillReference[] {
  const references: RuntimeSkillReference[] = [];
  for (const commandSnippet of commandSnippets) {
    if (requireExecutionSignal && !commandSnippetHasExecutionSignal(commandSnippet)) continue;
    const executionTargets = explicitLocalExecutionTargets(commandSnippet);
    for (const candidate of extractCommandTokenCandidates(commandSnippet)) {
      const explicitExecutionTarget = executionTargets.get(candidate.lexicalTarget);
      references.push({
        lexicalTarget: candidate.lexicalTarget,
        source: 'inline-command',
        commandPathTarget: explicitExecutionTarget?.pathTarget ?? candidate.pathTarget,
        explicitLocalExecution: explicitExecutionTarget !== undefined,
        directLocalExecution: explicitExecutionTarget?.direct,
      });
    }
  }
  return references;
}

const PLAIN_CORE_RESOURCE_PATTERN =
  /(?:^|[\s'"`])((?:references|assets|scripts|agents|evals|providers)\/[A-Za-z0-9._()\-/]+)/gmu;

function plainTextScanContent(content: string): string {
  return content
    .replace(/\\`[^\n]*\\`/gu, (value) => maskMarkdownCode(value))
    .replace(/\\?\[[^\]\n]*\]\((?:\\.|[^)\n]|\([^\n)]*\))*\)/gu, (value) =>
      maskMarkdownCode(value))
    .replace(/^ {0,3}\[[^\]\n]+\]:[^\n]*(?:\n {1,3}\S[^\n]*)?/gmu, (value) =>
      maskMarkdownCode(value));
}

function extractPlainTextReferences(content: string): RuntimeSkillReference[] {
  return [...plainTextScanContent(content).matchAll(PLAIN_CORE_RESOURCE_PATTERN)]
    .map((match) => match[1]!.replace(/[),.;:'"\]}]+$/gu, ''))
    .filter((target) => !target.endsWith('/'))
    .map((lexicalTarget) => ({ lexicalTarget, source: 'plain-text' }));
}

function isExcludedReference(reference: RuntimeSkillReference): boolean {
  const target = reference.commandPathTarget ?? reference.lexicalTarget;
  return (
    target === ''
    || target === '.'
    || target === '..'
    || target === './'
    || target === '../'
    || target.startsWith('#')
    || target.includes('$')
    || (
      reference.source === 'inline-command'
      && /^%[^%\s]+%(?:[\\/][^\s]*)?$/u.test(target)
    )
    || target.includes('{')
    || target.includes('}')
    || target.includes('<')
    || target.includes('>')
    || target.includes('*')
    || target.includes('[')
    || target.includes(']')
  );
}

function stripReferenceSuffix(target: string): { pathTarget: string; hasQuestionGlob: boolean } {
  const fragmentIndex = target.indexOf('#');
  let pathTarget = fragmentIndex >= 0 ? target.slice(0, fragmentIndex) : target;
  const queryIndex = pathTarget.indexOf('?');
  if (queryIndex >= 0) {
    const query = pathTarget.slice(queryIndex + 1);
    const targetBeforeQuery = pathTarget.slice(0, queryIndex);
    const basenameBeforeQuery = path.posix.basename(targetBeforeQuery);
    if (
      !query.includes('=')
      && !query.includes('&')
      && !basenameBeforeQuery.includes('.')
    ) {
      return { pathTarget, hasQuestionGlob: true };
    }
    pathTarget = targetBeforeQuery;
  }
  return {
    pathTarget,
    hasQuestionGlob: false,
  };
}

function normalizeMarkdownDestination(
  skillKey: string,
  reference: RuntimeSkillReference,
): string {
  const referenceLabel = formatReference(skillKey, reference.source, reference.lexicalTarget);
  let normalized = '';
  for (let position = 0; position < reference.lexicalTarget.length; position += 1) {
    const character = reference.lexicalTarget[position];
    if (character !== '\\') {
      normalized += character;
      continue;
    }
    const escaped = reference.lexicalTarget[position + 1];
    if (!escaped || !ASCII_PUNCTUATION_PATTERN.test(escaped)) {
      throw new Error(`Invalid runtime Skill closure: ${referenceLabel} contains an invalid Markdown escape.`);
    }
    if (escaped === '?' || escaped === '#' || escaped === '%') {
      normalized += `%${escaped.charCodeAt(0).toString(16).toUpperCase()}`;
    } else {
      normalized += escaped;
    }
    position += 1;
  }
  return normalized;
}

function decodeMarkdownPath(
  skillKey: string,
  reference: RuntimeSkillReference,
  pathTarget: string,
): string {
  const referenceLabel = formatReference(skillKey, reference.source, reference.lexicalTarget);
  for (let position = 0; position < pathTarget.length; position += 1) {
    if (pathTarget[position] !== '%') continue;
    if (!/^[0-9A-Fa-f]{2}$/u.test(pathTarget.slice(position + 1, position + 3))) {
      throw new Error(`Invalid runtime Skill closure: ${referenceLabel} contains an invalid percent escape.`);
    }
    position += 2;
  }
  try {
    return decodeURIComponent(pathTarget);
  } catch {
    throw new Error(`Invalid runtime Skill closure: ${referenceLabel} contains an invalid percent escape.`);
  }
}

function hasParentTraversal(target: string): boolean {
  return target.replaceAll('\\', '/').split('/').includes('..');
}

function isExternalMarkdownTarget(target: string): boolean {
  return target.startsWith('//') || (
    !WINDOWS_DRIVE_PATH_PATTERN.test(target)
    && URI_SCHEME_PATTERN.test(target)
  );
}

function isLexicallyLocalReference(
  reference: RuntimeSkillReference,
  pathTarget: string,
): boolean {
  if (reference.source !== 'inline-command') {
    return true;
  }
  return (
    pathTarget.startsWith('../')
    || pathTarget.startsWith('..\\')
    || hasParentTraversal(pathTarget)
    || ABSOLUTE_CORE_RESOURCE_PATTERN.test(pathTarget)
    || (
      CORE_RESOURCE_ROOT_PATTERN.test(pathTarget)
      && /[\\/]/u.test(pathTarget)
      && !pathTarget.endsWith('/')
    )
  );
}

function normalizeLocalTarget(
  skillKey: string,
  source: RuntimeSkillReferenceSource | 'projection',
  lexicalTarget: string,
  pathTarget: string,
  origin = 'SKILL.md',
): string {
  const referenceLabel = formatReference(skillKey, source, lexicalTarget, origin);
  if (pathTarget.includes('\\')) {
    throw new Error(`Invalid runtime Skill closure: ${referenceLabel} must use POSIX separators.`);
  }
  if (path.posix.isAbsolute(pathTarget) || WINDOWS_DRIVE_PATH_PATTERN.test(pathTarget)) {
    throw new Error(`Invalid runtime Skill closure: ${referenceLabel} must be relative.`);
  }
  const relativeTarget = pathTarget.startsWith('./') ? pathTarget.slice(2) : pathTarget;
  if (
    relativeTarget === ''
    || relativeTarget === '..'
    || relativeTarget.startsWith('../')
    || relativeTarget.split('/').includes('..')
    || path.posix.normalize(relativeTarget) !== relativeTarget
  ) {
    throw new Error(`Invalid runtime Skill closure: ${referenceLabel} is not a normalized Skill-local path.`);
  }
  return relativeTarget;
}

type SkillNode = 'file' | 'directory' | 'link' | 'other';
interface SkillClosureFileAccess {
  readonly skillKey: string;
  readonly nodes: ReadonlyMap<string, SkillNode>;
  read(relative: string): Promise<Buffer>;
  checkRootFile?(relative: string, label: string): Promise<void>;
  checkFile?(relative: string, label: string): Promise<void>;
}

interface SkillClosureOptions {
  declaredGeneratedFiles?: ReadonlySet<string>;
}

async function checkDiskRootFile(root: string, relative: string, label: string): Promise<void> {
  const target = path.join(root, relative);
  const stats = await fs.lstat(target);
  if (stats.isSymbolicLink()) throw new Error(`Invalid runtime Skill closure: ${label} contains a symbolic link.`);
  if (!stats.isFile()) throw new Error(`Invalid runtime Skill closure: ${label} is not a regular file.`);
}

async function checkDiskFile(root: string, getRealRoot: () => Promise<string>, relative: string, label: string): Promise<void> {
  await checkDiskRootFile(root, relative, label);
  const target = path.join(root, relative);
  const [realRoot, resolved] = await Promise.all([getRealRoot(), fs.realpath(target)]);
  if (!isPathInside(realRoot, resolved, { allowEqual: false })) {
    throw new Error(`Invalid runtime Skill closure: ${label} resolves outside the Skill root.`);
  }
  if (resolved !== path.join(realRoot, relative)) {
    throw new Error(`Invalid runtime Skill closure: ${label} contains a symbolic link.`);
  }
}

// One observation per call. Directory entries preserve exact spelling even on
// case-insensitive hosts. Never descend through links or reuse leaf checks.
async function diskSkillFiles(root: string, projection?: string): Promise<SkillClosureFileAccess> {
  const skillKey = path.basename(root);
  const stats = await fs.lstat(root).catch(() => undefined);
  if (!stats?.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`Invalid runtime Skill closure: skill ${JSON.stringify(skillKey)} root must be a regular directory.`);
  }
  let realRootPromise: Promise<string> | undefined;
  const getRealRoot = () => (realRootPromise ??= fs.realpath(root));
  const nodes = new Map<string, SkillNode>();
  async function visit(directory: string): Promise<void> {
    for (const entry of await readDirectoryEntries(path.join(root, directory))) {
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      if (projection && projection !== relative && !projection.startsWith(`${relative}/`)) continue;
      if (isSkillAuthorOnlyPath(relative)) continue;
      if (entry.isDirectory()) {
        const info = await fs.lstat(path.join(root, relative));
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new Error(`Invalid runtime Skill closure: skill ${JSON.stringify(skillKey)} requires a regular directory without symbolic links.`);
        }
        nodes.set(relative, 'directory');
        await visit(relative);
      } else {
        nodes.set(relative, entry.isSymbolicLink() ? 'link' : entry.isFile() ? 'file' : 'other');
      }
    }
  }
  await visit('');
  return {
    skillKey, nodes,
    read: (relative) => fs.readFile(path.join(root, relative)),
    checkRootFile: (relative, label) => checkDiskRootFile(root, relative, label),
    checkFile: (relative, label) => checkDiskFile(root, getRealRoot, relative, label),
  };
}

function memorySkillFiles(skillKey: string, files: Readonly<Record<string, Buffer>>): SkillClosureFileAccess {
  const nodes = new Map<string, SkillNode>();
  for (const file of Object.keys(files)) {
    if (isSkillAuthorOnlyPath(file) || isOsMetadataFileName(path.posix.basename(file))) continue;
    const segments = file.split('/');
    if (file.includes('\\') || WINDOWS_DRIVE_PATH_PATTERN.test(file) || segments.some((part) => !part || part === '.' || part === '..')) {
      throw new Error(`Invalid runtime Skill closure: skill ${JSON.stringify(skillKey)} file ${JSON.stringify(file)} is not a normalized Skill-local path.`);
    }
    let parent = '';
    for (const part of segments.slice(0, -1)) {
      parent = parent ? `${parent}/${part}` : part;
      if (Object.hasOwn(files, parent)) {
        throw new Error(`Invalid runtime Skill closure: skill ${JSON.stringify(skillKey)} file ${JSON.stringify(file)} has a non-directory parent.`);
      }
      nodes.set(parent, 'directory');
    }
    nodes.set(file, 'file');
  }
  return { skillKey, nodes, read: async (relative) => files[relative]! };
}

function pathExistsWithoutFollowingSymlinks(access: SkillClosureFileAccess, relative: string): boolean {
  let current = '';
  for (const segment of relative.split('/')) {
    current = current ? `${current}/${segment}` : segment;
    const kind = access.nodes.get(current);
    if (!kind) return false;
    if (kind !== 'directory') return true;
  }
  return true;
}

function shouldValidateReference(
  access: SkillClosureFileAccess,
  reference: RuntimeSkillReference,
  pathTarget: string,
): boolean {
  if (isLexicallyLocalReference(reference, pathTarget)) return true;
  if (reference.source !== 'inline-command') return false;
  if (pathTarget === './eval-runtime-capabilities.json') return false;
  if (reference.explicitLocalExecution) return true;
  if (pathTarget === './') return false;
  if (!pathTarget.startsWith('./')) return false;
  if (pathTarget.includes('\\')) return true;
  const relativeTarget = pathTarget.slice(2);
  if (relativeTarget === '' || relativeTarget.split('/').includes('..')) return true;
  return pathExistsWithoutFollowingSymlinks(access, relativeTarget);
}

async function assertRegularSkillLocalFile(access: SkillClosureFileAccess, options: SkillClosureOptions & {
  source: RuntimeSkillReferenceSource | 'projection';
  lexicalTarget: string;
  relativeTarget: string;
  origin?: string;
}): Promise<void> {
  const referenceLabel = formatReference(access.skillKey, options.source, options.lexicalTarget, options.origin);
  const authorOnlyError = () => new Error(
    `Invalid runtime Skill closure: ${referenceLabel} points to an author-only path that is not shipped in runtime Skill bundles.`,
  );
  if (isSkillAuthorOnlyPath(options.relativeTarget)) throw authorOnlyError();
  let current = '';
  const segments = options.relativeTarget.split('/');
  for (const [index, segment] of segments.entries()) {
    current = path.posix.join(current, segment);
    const kind = access.nodes.get(current);
    if (!kind) {
      if (options.declaredGeneratedFiles?.has(options.relativeTarget)) return;
      // A document-relative link can name a shipped nested file. Only diagnose
      // a mistaken Skill-root author path when the document target is absent.
      if (options.source === 'markdown-link' && isSkillAuthorOnlyPath(options.lexicalTarget)) {
        throw authorOnlyError();
      }
      throw new Error(`Invalid runtime Skill closure: ${referenceLabel} is missing.`);
    }
    if (kind === 'link') {
      throw new Error(`Invalid runtime Skill closure: ${referenceLabel} contains a symbolic link.`);
    }
    if (index < segments.length - 1 && kind !== 'directory') {
      throw new Error(`Invalid runtime Skill closure: ${referenceLabel} has a non-directory parent.`);
    }
    if (index === segments.length - 1 && kind !== 'file') {
      throw new Error(`Invalid runtime Skill closure: ${referenceLabel} is not a regular file.`);
    }
  }
  await access.checkFile?.(current, referenceLabel);
}

function resolveMarkdownTargetFromOrigin(origin: string, pathTarget: string): string {
  if (
    origin === 'SKILL.md'
    || pathTarget.includes('\\')
    || path.posix.isAbsolute(pathTarget)
    || WINDOWS_DRIVE_PATH_PATTERN.test(pathTarget)
  ) {
    return pathTarget;
  }
  return path.posix.normalize(path.posix.join(path.posix.dirname(origin), pathTarget));
}

function isResourceCodePath(
  access: SkillClosureFileAccess,
  origin: string,
  value: string,
  rootEntries: ReadonlySet<string>,
): boolean {
  if (/\s/u.test(value)) return false;
  const { pathTarget: local } = stripReferenceSuffix(value);
  if (!local || local.endsWith('/') || local === '.' || local === '..') return false;
  const unprefixed = local.replace(/^(?:\.\.?\/)+/u, '');
  const first = unprefixed.split('/')[0]!;
  if (unprefixed === 'SKILL.md') return true;
  if (
    unprefixed.includes('/')
    && (/^(?:references|assets|scripts|docs)$/u.test(first)
      || rootEntries.has(first))
  ) return true;
  if (path.posix.extname(local) && rootEntries.has(local.replace(/^\.\//u, ''))) return true;
  if (origin === 'SKILL.md' || local.includes('\\')) return false;
  const fromDocument = path.posix.normalize(path.posix.join(path.posix.dirname(origin), local));
  if (fromDocument === '..' || fromDocument.startsWith('../') || path.posix.isAbsolute(fromDocument)) return false;
  // Recognize a legacy document-relative pointer, then validate its unchanged
  // path from the Skill root instead of silently accepting the old base.
  return pathExistsWithoutFollowingSymlinks(access, fromDocument);
}

function isAgentFacingTextResource(relativeTarget: string): boolean {
  return ['.md', '.markdown', '.txt'].includes(path.posix.extname(relativeTarget).toLowerCase());
}

export async function validateRuntimeSkillClosure(
  skillRoot: string,
  options: SkillClosureOptions = {},
): Promise<void> {
  return validateSkillClosure(await diskSkillFiles(skillRoot), options);
}

export async function validateRuntimeSkillClosureInMemory(
  skillKey: string,
  files: Readonly<Record<string, Buffer>>,
  options: SkillClosureOptions = {},
): Promise<void> {
  return validateSkillClosure(memorySkillFiles(skillKey, files), options);
}

async function validateSkillImports(access: SkillClosureFileAccess, generated: ReadonlySet<string> = new Set()): Promise<void> {
  const paths: string[] = [];
  const entries: string[] = [];
  for (const [file, kind] of access.nodes) {
    if (kind !== 'file') continue;
    paths.push(file);
    if (/\.[cm]?js$/iu.test(file)) entries.push(file);
  }
  if (!entries.length) return;
  const files: Record<string, string> = Object.create(null);
  for (const file of [...entries, ...paths.filter((file) => path.posix.basename(file) === 'package.json')]) {
    await access.checkFile?.(file, formatReference(access.skillKey, 'projection', file));
    files[file] = (await access.read(file)).toString('utf8');
  }
  for (const file of generated) {
    if (!access.nodes.has(file) && !isSkillAuthorOnlyPath(file)) files[file] = '';
  }
  const scan = scanNodeImportContract({ files, filePaths: paths, entryFiles: entries.sort() });
  if (scan.errors.length) throw new Error(`componentResourceClosureInvalid: ${scan.errors.join('\n')}`);
}

async function validateSkillClosure(access: SkillClosureFileAccess, options: SkillClosureOptions): Promise<void> {
  const { skillKey, nodes } = access;
  if (nodes.get('SKILL.md') !== 'file') {
    throw new Error(`Invalid runtime Skill closure: skill ${JSON.stringify(skillKey)} is missing a regular SKILL.md.`);
  }
  await access.checkRootFile?.('SKILL.md', `skill ${JSON.stringify(skillKey)} SKILL.md`);
  const pending = ['SKILL.md'];
  const visited = new Set<string>();
  const rootEntries = new Set([...nodes.keys()].filter((name) => !name.includes('/')));
  for (const target of options.declaredGeneratedFiles ?? []) {
    if (isSkillAuthorOnlyPath(target)) continue;
    rootEntries.add(target.split('/')[0]!);
  }
  while (pending.length > 0) {
    const origin = pending.shift()!;
    if (visited.has(origin)) continue;
    visited.add(origin);
    const bytes = await access.read(origin);
    if (origin === 'SKILL.md' && (!bytes.length || !isUtf8(bytes))) {
      throw new Error('componentResourceInvalid: SKILL.md must be valid UTF-8 text.');
    }
    const scan = scanMarkdown(bytes.toString('utf8'));
    const codeReferences: RuntimeSkillReference[] = [];
    const inlineCommands: string[] = [];
    for (const snippet of scan.inlineCodeSnippets) {
      if (isResourceCodePath(access, origin, snippet, rootEntries)) {
        codeReferences.push({ lexicalTarget: snippet, source: 'inline-code' });
      } else {
        inlineCommands.push(snippet);
      }
    }
    const references = [
      ...extractMarkdownReferences(scan.proseForLinks),
      ...codeReferences,
      ...extractCommandReferences([...scan.commandSnippets, ...inlineCommands], origin !== 'SKILL.md'),
      ...extractPlainTextReferences(scan.proseForLinks),
    ];
    const seen = new Set<string>();
    for (const reference of references) {
      const dedupeKey = `${reference.source}\0${reference.lexicalTarget}\0${reference.explicitLocalExecution === true}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (isExcludedReference(reference)) continue;
      if (origin !== 'SKILL.md' && reference.directLocalExecution === true) continue;
      const normalizedTarget = reference.source === 'markdown-link'
        ? normalizeMarkdownDestination(skillKey, reference)
        : reference.commandPathTarget ?? reference.lexicalTarget;
      let { pathTarget, hasQuestionGlob } = stripReferenceSuffix(normalizedTarget);
      if (hasQuestionGlob) continue;
      if (reference.source === 'markdown-link') {
        pathTarget = decodeMarkdownPath(skillKey, reference, pathTarget);
        if (isExternalMarkdownTarget(pathTarget)) continue;
        pathTarget = resolveMarkdownTargetFromOrigin(origin, pathTarget);
      }
      if (!WINDOWS_DRIVE_PATH_PATTERN.test(pathTarget)) {
        pathTarget = pathTarget.replace(LINE_MARKER_PATTERN, '');
      }
      if (!shouldValidateReference(access, reference, pathTarget)) continue;
      const relativeTarget = normalizeLocalTarget(
        skillKey,
        reference.source,
        reference.lexicalTarget,
        pathTarget,
        origin,
      );
      await assertRegularSkillLocalFile(access, {
        source: reference.source,
        lexicalTarget: reference.lexicalTarget,
        relativeTarget,
        origin,
        declaredGeneratedFiles: options.declaredGeneratedFiles,
      });
      if (
        !options.declaredGeneratedFiles?.has(relativeTarget)
        && isAgentFacingTextResource(relativeTarget)
        && !visited.has(relativeTarget)
      ) {
        pending.push(relativeTarget);
      }
    }
  }
  await validateSkillImports(access, options.declaredGeneratedFiles);
}

export async function validateRuntimeSkillClosuresRoot(skillsRoot: string): Promise<void> {
  const rootStats = await fs.lstat(skillsRoot).catch(() => undefined);
  if (!rootStats?.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error('Invalid runtime Skill closure: skills root must be a regular directory.');
  }
  const entries = await readDirectoryEntries(skillsRoot);
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Invalid runtime Skill closure: skill ${JSON.stringify(entry.name)} root contains a symbolic link.`);
    }
    if (!entry.isDirectory()) continue;
    await validateRuntimeSkillClosure(path.join(skillsRoot, entry.name));
  }
}

export async function validateSkillRuntimeProjectionFreshness(
  outputRoot: string,
  provenance: readonly SkillRuntimeProjectionEvidence[],
): Promise<void> {
  for (const entry of provenance) {
    const resolved = await resolveBundlePlatformRoot(outputRoot, entry.platform, { skills: './skills' });
    const skillRoot = path.join(resolved.skillsRoot!, entry.skill);
    const relativeTarget = normalizeLocalTarget(
      entry.skill,
      'projection',
      entry.target,
      entry.target,
    );
    await assertRegularSkillLocalFile(await diskSkillFiles(skillRoot, relativeTarget), {
      source: 'projection',
      lexicalTarget: entry.target,
      relativeTarget,
    });
    const isTransformed = (entry.transformedByIncludes?.length ?? 0) > 0;
    if (!isTransformed && entry.sourceDigest !== entry.targetDigest) {
      throw new Error(
        `Invalid runtime Skill closure: ${formatReference(entry.skill, 'projection', entry.target)} has inconsistent recorded digests.`,
      );
    }
    const finalDigest = await calculateFileDigest(path.join(skillRoot, ...relativeTarget.split('/')));
    if (finalDigest !== entry.targetDigest) {
      throw new Error(
        `Invalid runtime Skill closure: ${formatReference(entry.skill, 'projection', entry.target)} changed after projection.`,
      );
    }
  }
}

export async function validateSkillIncludeProjectionFreshness(
  outputRoot: string,
  provenance: readonly SkillIncludeProjectionEvidence[],
): Promise<void> {
  for (const entry of provenance) {
    const resolved = await resolveBundlePlatformRoot(outputRoot, entry.platform, { skills: './skills' });
    const skillRoot = path.join(resolved.skillsRoot!, entry.skill);
    const relativeTarget = normalizeLocalTarget(
      entry.skill,
      'projection',
      entry.target,
      entry.target,
    );
    await assertRegularSkillLocalFile(await diskSkillFiles(skillRoot, relativeTarget), {
      source: 'projection',
      lexicalTarget: entry.target,
      relativeTarget,
    });
    const finalDigest = await calculateFileDigest(path.join(skillRoot, ...relativeTarget.split('/')));
    if (finalDigest !== entry.targetDigest) {
      throw new Error(
        `Invalid runtime Skill closure: ${formatReference(entry.skill, 'projection', entry.target)} changed after include expansion.`,
      );
    }
  }
}
