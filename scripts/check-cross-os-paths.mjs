import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ts = createRequire(path.join(DEFAULT_ROOT, 'packages/cli/package.json'))('typescript');
const SCAN_ROOTS = ['packages', 'scripts', 'plugins'];
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'plugins-dist', '.git', 'coverage', '.release']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const SELF_FILES = new Set([
  'scripts/check-cross-os-paths.mjs',
  'scripts/check-cross-os-paths.test.mjs',
]);

// Self-shrinking ratchet for pre-existing out-of-scope legacy violations.
// New violations fail immediately; fixed legacy files also fail until removed here.
export const LEGACY_BASELINE = Object.freeze({});

const USAGE = 'Usage: node scripts/check-cross-os-paths.mjs [--root DIR] [--no-baseline] [--today YYYY-MM-DD] [--help]';
const WAIVER_GUIDE = [
  'Use form A for temporary debt: // cross-os-path-ok: <reason> (until: YYYY-MM-DD; approved-by: <owner-or-pr>)',
  'Form B is for tests/fixtures only: // cross-os-path-ok: <reason> (remove-when: <condition>)',
].join('\n');
const PATH_RELATIVE_ASSIGN_RE = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?<!posix\.)path\.relative\(/u;
const INLINE_PATH_RELATIVE_RE = /(?<!posix\.)path\.relative\([^)]*\)\s*\.\s*startsWith\((['"`])\.\./u;
const BARE_DOTDOT_STARTS_WITH_RE = /\.startsWith\(\s*['"]\.\.['"]\s*\)/u;
const GIT_DEVNULL_RE = /(?:GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|core\.hooksPath)[^\n]*\b(?:os\.)?devNull\b/u;
const SYMLINK_CALL_RE = /\bsymlink(?:Sync)?\s*\(/u;
const RAW_DOTDOT_PATH_EXPR_RE = /(?:\[[^\]]*['"]\.\.['"][^\]]*\]\.join\(|`[^`]*\$\{[^}]+\}[^`]*(?:[\\/]|\$\{path\.sep\})\.\.(?:[\\/]|\$\{path\.sep\}|`)[^`]*`|\+\s*['"](?:[\\/]|\\\\)\.\.(?:[\\/]|\\\\|['"]))/u;
const PLATFORM_GUARD_RE = /\bprocess\.platform\b|\bisWindows\b/u;

function walkCodeFiles(rootDir, currentDir, results) {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkCodeFiles(rootDir, path.join(currentDir, entry.name), results);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!CODE_EXTENSIONS.has(path.extname(entry.name))) continue;
    const absolute = path.join(currentDir, entry.name);
    const relative = path.relative(rootDir, absolute).split(path.sep).join('/');
    if (SELF_FILES.has(relative)) continue;
    results.push({ absolute, relative });
  }
}

function scanSource(source, fileRelative) {
  const waivers = new Map();
  const tree = ts.createSourceFile(fileRelative, source, ts.ScriptTarget.Latest);
  // Let the parser resolve slash vs division and match each template substitution
  // to its closing brace. Only skip literal chunks, never the expressions inside.
  const literalEnds = new Map();
  function collectLiterals(node) {
    if (ts.isRegularExpressionLiteral(node) || ts.isTemplateLiteralToken(node)
      || ts.isJsxText(node) || ts.isStringLiteral(node)) {
      const start = node.getStart(tree);
      if (node.end > start) literalEnds.set(start, node.end);
    } else {
      ts.forEachChild(node, collectLiterals);
    }
  }
  collectLiterals(tree);

  const scanner = ts.createScanner(tree.languageVersion, false, tree.languageVariant, source);
  let output = '';
  let cursor = 0;
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    const start = scanner.getTokenStart();
    const end = literalEnds.get(start);
    if (end > start) {
      scanner.resetTokenState(end);
      continue;
    }
    if (kind !== ts.SyntaxKind.SingleLineCommentTrivia && kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const comment = scanner.getTokenText();
    if (kind === ts.SyntaxKind.SingleLineCommentTrivia) {
      const waiver = /^\/\/\s*cross-os-path-ok:(.*)$/u.exec(comment);
      if (waiver) waivers.set(tree.getLineAndCharacterOfPosition(start).line, waiver[1].trim());
    }
    output += source.slice(cursor, start) + comment.replace(/[^\r\n\u2028\u2029]/gu, ' ');
    cursor = scanner.getTextPos();
  }
  // Split only after scanning: U+2028 and U+2029 are legal inside quoted strings.
  return { codeLines: (output + source.slice(cursor)).split(/\r\n?|[\n\u2028\u2029]/u), waivers };
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  // Date can normalize an impossible day (e.g. February 30) into the next month.
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isTestOrFixturePath(fileRelative) {
  return /(?:^|\/)(?:tests|__tests__|fixtures)\//u.test(fileRelative)
    || /(?:\.test|_test|\.spec)\.[^/]+$/u.test(fileRelative);
}

function waiverError(text, fileRelative, today) {
  const match = /^(.+?)\s+\((until|remove-when):\s*(.*)\)$/u.exec(text);
  if (!match) {
    return { rule: 'invalid-waiver', message: 'A waiver needs a reason and a parenthesized until or remove-when condition.' };
  }
  const [, , kind, value] = match;
  if (kind === 'remove-when') {
    if (!value.trim()) return { rule: 'invalid-waiver', message: 'Specify a non-empty remove-when condition.' };
    if (!isTestOrFixturePath(fileRelative)) {
      return { rule: 'waiver-scope', message: 'remove-when is limited to tests and fixtures. Use form A here.' };
    }
    return null;
  }
  const debt = /^([^;]+);\s*approved-by:\s*([^();]+)$/u.exec(value);
  if (!debt || !debt[2].trim()) {
    return { rule: 'invalid-waiver', message: 'Temporary waivers require until and a non-empty approved-by owner or PR.' };
  }
  const until = debt[1];
  if (!isCalendarDate(until)) {
    return { rule: 'invalid-waiver', message: `Invalid until date "${until}". Use a real calendar date in YYYY-MM-DD format.` };
  }
  if (today > until) {
    return { rule: 'expired-waiver', message: `Waiver expired after ${until} (UTC today: ${today}). Remove it or obtain fresh approval.` };
  }
  return null;
}

function containmentSuggestion(fileRelative) {
  if (fileRelative.startsWith('packages/agent-skill-eval/')) {
    return "Use isPathInside(root, candidate) from './common.js'.";
  }
  if (fileRelative.startsWith('packages/plugin-core/')) {
    return "Use isPathInside(root, candidate) from './fs-entries.js'.";
  }
  if (fileRelative.startsWith('packages/')) {
    return "Use isPathInside(root, candidate) from '@lesliechan721/aw-plugin-core/fs-entries'.";
  }
  return "Check relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative).";
}

function tempDirScope(file) {
  if (file === 'packages/plugin-core/src/fs-entries.ts'
    || /\/(?:tests|fixtures|evals)\/|\.test\.[^/]+$/u.test(file)) return null;
  if (/^packages\/(?:plugin-core|cli|agent-skill-eval)\/src\//u.test(file)) return 'package';
  if (/^packages\/[^/]+\/src\//u.test(file) || /^plugins\/[^/]+\/commands\//u.test(file)) return 'namespaced';
  return null;
}

function tempDirSuggestion(fileRelative, tempScope) {
  if (tempScope === 'namespaced') {
    return 'Wrap the prefix in path.toNamespacedPath(...) and restore the ordinary path with path.join(parent, path.basename(created)).';
  }
  if (fileRelative.startsWith('packages/plugin-core/')) {
    return "Use createOrdinaryTempDir(parentDir, prefix) from './fs-entries.js'.";
  }
  if (fileRelative.startsWith('packages/agent-skill-eval/')) {
    return "Use createOrdinaryTempDir(parentDir, prefix) from './common.js'.";
  }
  return "Use createOrdinaryTempDir(parentDir, prefix) from '@lesliechan721/aw-plugin-core/fs-entries'.";
}

function inspectFile(fileRelative, source, today) {
  const { codeLines, waivers } = scanSource(source, fileRelative);
  const findings = [];
  const tempScope = tempDirScope(fileRelative);
  const waived = new Set();
  for (const [index, text] of waivers) {
    const error = waiverError(text, fileRelative, today);
    if (error) findings.push({ file: fileRelative, line: index + 1, ...error });
    else {
      waived.add(index);
      if (codeLines[index].trim() === '') waived.add(index + 1);
    }
  }

  for (let index = 0; index < codeLines.length; index += 1) {
    const line = codeLines[index];
    const lineNumber = index + 1;
    if (waived.has(index)) continue;

    if (tempScope) {
      for (const call of line.matchAll(/\bmkdtemp(?:Sync)?\s*\(/gu)) {
        if (tempScope === 'namespaced') {
          const argument = codeLines.slice(index, index + 3).join('\n').slice(call.index + call[0].length);
          if (/^\s*(?:\w+\s*\.\s*)*toNamespacedPath\s*\(/u.test(argument)) continue;
        }
        findings.push({
          file: fileRelative,
          line: lineNumber,
          rule: 'bare-mkdtemp',
          message: tempDirSuggestion(fileRelative, tempScope),
        });
      }
    }

    // Rule 3: Git for Windows maps '/dev/null' itself; Node's os.devNull (\\.\nul) fails as a Git path.
    if (GIT_DEVNULL_RE.test(line)) {
      findings.push({
        file: fileRelative,
        line: lineNumber,
        rule: 'git-os-devnull',
        message: "Do not pass os.devNull to Git config/hooks paths (breaks on Git for Windows). Use '/dev/null' instead.",
      });
    }

    // Rule 1 (inline): path.relative(...).startsWith('..')
    if (INLINE_PATH_RELATIVE_RE.test(line)) {
      const windowText = codeLines.slice(index, Math.min(codeLines.length, index + 3)).join('\n');
      if (BARE_DOTDOT_STARTS_WITH_RE.test(line)) {
        findings.push({
          file: fileRelative,
          line: lineNumber,
          rule: 'bare-dotdot-prefix',
          message: `Bare startsWith('..') on path.relative() rejects sibling names like '..foo'. ${containmentSuggestion(fileRelative)}`,
        });
      }
      if (!windowText.includes('isAbsolute')) {
        findings.push({
          file: fileRelative,
          line: lineNumber,
          rule: 'missing-is-absolute',
          message: `Containment check on path.relative() omits path.isAbsolute() (cross-drive paths on Windows return an absolute path). ${containmentSuggestion(fileRelative)}`,
        });
      }
      continue;
    }

    // Rule 1 (variable): const rel = path.relative(...) followed by bare startsWith('..') or missing isAbsolute.
    const assignMatch = PATH_RELATIVE_ASSIGN_RE.exec(line);
    if (assignMatch && !line.includes('.split(path.sep).join(')) {
      const ident = assignMatch[1];
      const windowEnd = Math.min(codeLines.length, index + 8);
      const windowSlice = codeLines.slice(index + 1, windowEnd);
      const windowText = windowSlice.join('\n');
      const bareRe = new RegExp(`\\b${ident}\\s*\\.\\s*startsWith\\(\\s*['"]\\.\\.['"]\\s*\\)`, 'u');
      const dotdotCheckRe = new RegExp(
        `(?:\\b${ident}\\s*\\.\\s*startsWith\\(\\s*['"\`]\\.\\.|\\b${ident}\\s*[!=]==\\s*['"]\\.\\.['"])`,
        'u',
      );
      if (bareRe.test(windowText)) {
        const hitOffset = windowSlice.findIndex((candidate) => bareRe.test(candidate));
        const hitIndex = index + 1 + Math.max(0, hitOffset);
        if (!waived.has(hitIndex)) {
          findings.push({
            file: fileRelative,
            line: hitIndex + 1,
            rule: 'bare-dotdot-prefix',
            message: `Bare startsWith('..') on path.relative() result "${ident}" rejects sibling names like '..foo'. ${containmentSuggestion(fileRelative)}`,
          });
        }
      }
      if (dotdotCheckRe.test(windowText) && !windowText.includes('isAbsolute')) {
        const hitOffset = windowSlice.findIndex((candidate) => dotdotCheckRe.test(candidate));
        const hitIndex = index + 1 + Math.max(0, hitOffset);
        if (!waived.has(hitIndex)) {
          findings.push({
            file: fileRelative,
            line: hitIndex + 1,
            rule: 'missing-is-absolute',
            message: `Containment check on path.relative() result "${ident}" omits path.isAbsolute() (Windows cross-drive paths return an absolute path). ${containmentSuggestion(fileRelative)}`,
          });
        }
      }
    }

    // Rule 2: raw unnormalized '..' path construction near symlink() without explicit platform guard.
    if (RAW_DOTDOT_PATH_EXPR_RE.test(line)) {
      const symlinkStart = Math.max(0, index - 20);
      const symlinkEnd = Math.min(codeLines.length, index + 6);
      const hasNearbySymlink = codeLines.slice(symlinkStart, symlinkEnd).some((candidate) => SYMLINK_CALL_RE.test(candidate));
      if (hasNearbySymlink) {
        const guardStart = Math.max(0, index - 10);
        const guardEnd = Math.min(codeLines.length, index + 12);
        const hasPlatformGuard = codeLines.slice(guardStart, guardEnd).some((candidate) => PLATFORM_GUARD_RE.test(candidate));
        if (!hasPlatformGuard) {
          findings.push({
            file: fileRelative,
            line: lineNumber,
            rule: 'symlink-dotdot-platform-guard',
            message: "Path with '..' near symlink() lacks a process.platform guard: Win32 collapses <symlink>\\.. lexically before reparse points, whereas POSIX expands <symlink> first. Branch by process.platform === 'win32'.",
          });
        }
      }
    }
  }

  return findings.map(hit => ({ ...hit, message: `${hit.message}\n${WAIVER_GUIDE}` }));
}

export function checkCrossOsPaths({ root = DEFAULT_ROOT, baseline = LEGACY_BASELINE, today } = {}) {
  const todayUtc = today === undefined
    ? process.env.AW_GUARD_TODAY ?? new Date().toISOString().slice(0, 10)
    : today;
  if (!isCalendarDate(todayUtc)) {
    const source = today === undefined ? 'AW_GUARD_TODAY' : '--today';
    throw new RangeError(`Invalid ${source} "${todayUtc}". Expected a real UTC date in YYYY-MM-DD format.`);
  }
  const files = [];
  for (const sub of SCAN_ROOTS) {
    walkCodeFiles(root, path.join(root, sub), files);
  }
  const allFindings = [];
  for (const file of files) {
    const source = readFileSync(file.absolute, 'utf8');
    allFindings.push(...inspectFile(file.relative, source, todayUtc));
  }

  if (!baseline) {
    return { filesChecked: files.length, violations: allFindings, staleBaseline: [] };
  }

  const counts = new Map();
  const violations = [];
  for (const finding of allFindings) {
    const key = `${finding.file}::${finding.rule}`;
    const seen = (counts.get(key) ?? 0) + 1;
    counts.set(key, seen);
    const allowed = baseline[key] ?? 0;
    if (seen > allowed) {
      violations.push(finding);
    }
  }

  const staleBaseline = [];
  for (const [key, allowed] of Object.entries(baseline)) {
    const actual = counts.get(key) ?? 0;
    if (actual < allowed) {
      staleBaseline.push({
        key,
        allowed,
        actual,
        message: `Stale LEGACY_BASELINE entry "${key}" (expected ${allowed}, found ${actual}). Shrink or remove it from scripts/check-cross-os-paths.mjs.`,
      });
    }
  }

  return { filesChecked: files.length, violations, staleBaseline };
}

function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: 'boolean' },
      root: { type: 'string' },
      today: { type: 'string' },
      'no-baseline': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write([
      USAGE,
      'The deadline is inclusive. --today overrides AW_GUARD_TODAY, which defaults to the current UTC date.',
      'Place a waiver on the affected line or directly above it.',
      WAIVER_GUIDE,
    ].join('\n') + '\n');
    return;
  }
  const customRoot = values.root ? path.resolve(values.root) : undefined;
  const root = customRoot ?? DEFAULT_ROOT;
  const useBaseline = !values['no-baseline'] && !customRoot;
  const result = checkCrossOsPaths({ root, baseline: useBaseline ? LEGACY_BASELINE : null, today: values.today });

  if (result.violations.length > 0 || result.staleBaseline.length > 0) {
    for (const item of result.violations) {
      process.stderr.write(`${item.file}:${item.line} [${item.rule}] ${item.message}\n`);
    }
    for (const item of result.staleBaseline) {
      process.stderr.write(`${item.message}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Checked ${result.filesChecked} JS/TS files for cross-OS path pitfalls.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof RangeError) && !error.code?.startsWith('ERR_PARSE_ARGS_')) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exitCode = 2;
  }
}
