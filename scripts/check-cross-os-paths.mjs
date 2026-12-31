import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ts = createRequire(path.join(DEFAULT_ROOT, 'packages/cli/package.json'))('typescript');
const SCAN_ROOTS = ['packages', 'scripts', 'plugins', 'native-tools', '.agents/skills'];
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'plugins-dist', '.git', 'coverage', '.release']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const SELF_FILES = new Set([
  'scripts/check-cross-os-paths.mjs',
  'scripts/check-cross-os-paths.test.mjs',
]);

// Self-shrinking ratchet for pre-existing out-of-scope legacy violations.
// New violations fail immediately; fixed legacy files also fail until removed here.
export const LEGACY_BASELINE = Object.freeze({
  // Frozen pre-existing violation in repo verify asset (maintained via dev-verify-author):
  // verify-aw.mjs:292 passes 'NUL' to GIT_CONFIG_SYSTEM on win32 instead of '/dev/null'.
  '.agents/skills/verify-agent-workflows/scripts/verify-aw.mjs::git-os-devnull': 1,
});

const USAGE = 'Usage: node scripts/check-cross-os-paths.mjs [--root DIR] [--no-baseline] [--today YYYY-MM-DD] [--help]';
const WAIVER_GUIDE = [
  'Use form A for temporary debt: // cross-os-path-ok: <reason> (until: YYYY-MM-DD; approved-by: <owner-or-pr>)',
  'Form B is for tests/fixtures only: // cross-os-path-ok: <reason> (remove-when: <condition>)',
].join('\n');
const PATH_RELATIVE_ASSIGN_RE = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?<!posix\.)path\.relative\(/u;
const INLINE_PATH_RELATIVE_RE = /(?<!posix\.)path\.relative\([^)]*\)\s*\.\s*startsWith\((['"`])\.\./u;
const BARE_DOTDOT_STARTS_WITH_RE = /\.startsWith\(\s*['"]\.\.['"]\s*\)/u;
const GIT_PATH_RE = /^(?:GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|core\.hooksPath)$/iu;
const WINDOWS_NULL_RE = /^(?:[\\/]{2}\.[\\/])?nul$/iu;
const SYMLINK_CALL_RE = /\bsymlink(?:Sync)?\s*\(/u;
const RAW_DOTDOT_PATH_EXPR_RE = /(?:\[[^\]]*['"]\.\.['"][^\]]*\]\.join\(|`[^`]*\$\{[^}]+\}[^`]*(?:[\\/]|\$\{path\.sep\})\.\.(?:[\\/]|\$\{path\.sep\}|`)[^`]*`|\+\s*['"](?:[\\/]|\\\\)\.\.(?:[\\/]|\\\\|['"]))/u;
const PLATFORM_GUARD_RE = /\bprocess\.platform\b|\bisWindows\b/u;

function isRealDirectoryPath(rootDir, relPosixDir) {
  let current = rootDir;
  for (const segment of relPosixDir.split('/')) {
    current = path.join(current, segment);
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (!stats?.isDirectory()) return false;
  }
  return true;
}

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

// Rule 3 counts each Git path use independently, including multiple uses on one line.
function gitNullLines(tree) {
  const lines = new Map();
  if (!/GIT_CONFIG_|core\.hooksPath/iu.test(tree.text)) return lines;
  let devices = new Set(['devNull']);

  function isDevice(value) {
    if (!value) return false;
    if (ts.isStringLiteralLike(value)) return WINDOWS_NULL_RE.test(value.text);
    if (ts.isIdentifier(value)) return devices.has(value.text);
    if (ts.isPropertyAccessExpression(value)) return value.name.text === 'devNull';
    if (ts.isConditionalExpression(value)) return isDevice(value.whenTrue) || isDevice(value.whenFalse);
    if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)) return isDevice(value.expression);
    return false;
  }

  function report(node) {
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line;
    lines.set(line, (lines.get(line) ?? 0) + 1);
  }

  function entry(node) {
    if (!node) return [];
    if (ts.isExpressionStatement(node)) node = node.expression;
    if (ts.isVariableDeclaration(node)) return [node.name.text, node.initializer];
    if (ts.isPropertyAssignment(node)) {
      const name = node.name;
      return [ts.isComputedPropertyName(name) ? name.expression.text : name.text, node.initializer];
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const { left, right } = node;
      if (ts.isPropertyAccessExpression(left)) return [left.name.text, right, left.expression.getText(tree)];
      if (ts.isElementAccessExpression(left)) return [left.argumentExpression.text, right, left.expression.getText(tree)];
      if (ts.isIdentifier(left)) return [left.text, right];
    }
    return [];
  }

  function isHooksValue(key, receiver, previous) {
    const index = /^GIT_CONFIG_VALUE_(\d+)$/iu.exec(key)?.[1];
    if (!index) return false;
    const [priorKey, priorValue, priorReceiver] = entry(previous);
    return priorReceiver === receiver && priorKey?.toUpperCase() === 'GIT_CONFIG_KEY_' + index
      && priorValue && ts.isStringLiteralLike(priorValue) && /^core\.hooksPath$/iu.test(priorValue.text);
  }

  function bind(name, value) {
    if (isDevice(value)) devices.add(name);
    else devices.delete(name);
  }

  function visit(node, previous) {
    const outer = devices;
    if (ts.isBlock(node) || ts.isFunctionLike(node)) devices = new Set(outer);
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
      bind(node.name.text, node.initializer);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      bind(node.left.text, node.right);
    }
    if (ts.isPropertyAssignment(node) || ts.isBinaryExpression(node) || ts.isVariableDeclaration(node)) {
      const [key, value, receiver] = entry(node);
      if ((GIT_PATH_RE.test(key) || isHooksValue(key, receiver, previous)) && isDevice(value)) report(node);
    }
    // Git arguments can be separate strings, a single -c key=value, or a template.
    if (ts.isArrayLiteralExpression(node) || ts.isCallExpression(node)) {
      const args = node.elements ?? node.arguments;
      args.forEach((arg, i) => {
        if (ts.isStringLiteralLike(arg) && GIT_PATH_RE.test(arg.text) && isDevice(args[i + 1])) report(arg);
      });
    }
    if (ts.isStringLiteralLike(node)) {
      const separator = node.text.indexOf('=');
      const key = node.text.slice(0, separator);
      const value = node.text.slice(separator + 1);
      if (separator > 0 && GIT_PATH_RE.test(key) && WINDOWS_NULL_RE.test(value)) report(node);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
      && ts.isStringLiteralLike(node.left) && node.left.text.endsWith('=')
      && GIT_PATH_RE.test(node.left.text.slice(0, -1)) && isDevice(node.right)) {
      report(node);
    } else if (ts.isTemplateExpression(node) && node.head.text.endsWith('=')
      && GIT_PATH_RE.test(node.head.text.slice(0, -1)) && isDevice(node.templateSpans[0].expression)) {
      report(node);
    }

    // Keep adjacent env assignments paired across their statement wrappers.
    let prior = ts.isExpressionStatement(node) ? previous : undefined;
    ts.forEachChild(node, child => {
      visit(child, prior);
      prior = child;
    });
    devices = outer;
  }
  visit(tree);
  return lines;
}

function hasSlashOnlyClass(pattern) {
  let start = -1;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') i++; // Skip escaped brackets and backslashes.
    else if (pattern[i] === '[' && start < 0) start = i + 1;
    else if (pattern[i] === ']' && start >= 0) {
      if (/^(?:\\?\/)+$/u.test(pattern.slice(start, i))) return true;
      start = -1;
    }
  }
  return false;
}

function scanSource(source, fileRelative) {
  const waivers = new Map();
  const slashOnlyLines = new Set();
  const tree = ts.createSourceFile(fileRelative, source, ts.ScriptTarget.Latest);
  // Let the parser resolve slash vs division and match each template substitution
  // to its closing brace. Only skip literal chunks, never the expressions inside.
  const literalEnds = new Map();
  function collectLiterals(node) {
    if (ts.isRegularExpressionLiteral(node) && hasSlashOnlyClass(node.text)) {
      slashOnlyLines.add(tree.getLineAndCharacterOfPosition(node.getStart(tree)).line);
    } else if ((ts.isCallExpression(node) || ts.isNewExpression(node))
      && ts.isIdentifier(node.expression) && node.expression.text === 'RegExp') {
      const pattern = node.arguments?.[0];
      if (pattern && ts.isStringLiteralLike(pattern) && hasSlashOnlyClass(pattern.text)) {
        slashOnlyLines.add(tree.getLineAndCharacterOfPosition(pattern.getStart(tree)).line);
      }
    }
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
      const waiver = /^\/\/\s*cross-os-path-ok(?=$|[\s:])(.*)$/u.exec(comment);
      if (waiver) waivers.set(tree.getLineAndCharacterOfPosition(start).line, waiver[1]);
    }
    output += source.slice(cursor, start) + comment.replace(/[^\r\n\u2028\u2029]/gu, ' ');
    cursor = scanner.getTextPos();
  }
  // Split only after scanning: U+2028 and U+2029 are legal inside quoted strings.
  return { gitLines: gitNullLines(tree), slashOnlyLines, codeLines: (output + source.slice(cursor)).split(/\r\n?|[\n\u2028\u2029]/u), waivers };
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

function waiverError(rawSuffix, fileRelative, today) {
  if (!rawSuffix.startsWith(':')) {
    return { rule: 'invalid-waiver', message: 'A waiver must start with "// cross-os-path-ok:" and include a reason and a parenthesized until or remove-when condition.' };
  }
  const text = rawSuffix.slice(1).trim();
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
  const { gitLines, slashOnlyLines, codeLines, waivers } = scanSource(source, fileRelative);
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

    if (slashOnlyLines.has(index)) {
      findings.push({
        file: fileRelative,
        line: lineNumber,
        rule: 'slash-only-char-class',
        message: String.raw`This character class matches only '/'. Use [\\/] for cross-OS paths or \/ for a POSIX-only slash.`,
      });
    }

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

    for (let count = gitLines.get(index) ?? 0; count > 0; count -= 1) {
      findings.push({
        file: fileRelative,
        line: lineNumber,
        rule: 'git-os-devnull',
        message: "Do not pass os.devNull or 'NUL' to Git config/hooks paths. Git for Windows maps '/dev/null' itself. Use '/dev/null' instead.",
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

export function checkCrossOsPaths({ root = DEFAULT_ROOT, baseline, today } = {}) {
  const todayUtc = today === undefined
    ? process.env.AW_GUARD_TODAY ?? new Date().toISOString().slice(0, 10)
    : today;
  if (!isCalendarDate(todayUtc)) {
    const source = today === undefined ? 'AW_GUARD_TODAY' : '--today';
    throw new RangeError(`Invalid ${source} "${todayUtc}". Expected a real UTC date in YYYY-MM-DD format.`);
  }
  if (typeof root !== 'string' || root.trim() === '') {
    throw new RangeError(`Invalid --root "${root ?? ''}". Expected an existing directory.`);
  }
  const resolvedRoot = path.resolve(root);
  if (!statSync(resolvedRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw new RangeError(`Invalid --root "${resolvedRoot}". Expected an existing directory.`);
  }
  const resolvedBaseline = baseline === undefined
    ? (resolvedRoot === path.resolve(DEFAULT_ROOT) ? LEGACY_BASELINE : null)
    : baseline;
  const files = [];
  for (const sub of SCAN_ROOTS) {
    if (!isRealDirectoryPath(resolvedRoot, sub)) continue;
    walkCodeFiles(resolvedRoot, path.join(resolvedRoot, ...sub.split('/')), files);
  }
  const allFindings = [];
  for (const file of files) {
    const source = readFileSync(file.absolute, 'utf8');
    allFindings.push(...inspectFile(file.relative, source, todayUtc));
  }

  if (!resolvedBaseline) {
    return { filesChecked: files.length, violations: allFindings, staleBaseline: [] };
  }

  const counts = new Map();
  const violations = [];
  for (const finding of allFindings) {
    const key = `${finding.file}::${finding.rule}`;
    const seen = (counts.get(key) ?? 0) + 1;
    counts.set(key, seen);
    const allowed = resolvedBaseline[key] ?? 0;
    if (seen > allowed) {
      violations.push(finding);
    }
  }

  const staleBaseline = [];
  for (const [key, allowed] of Object.entries(resolvedBaseline)) {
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
  if (values.root !== undefined && values.root.trim() === '') {
    throw new RangeError(`Invalid --root "${values.root}". Expected an existing directory.`);
  }
  const customRoot = values.root !== undefined ? path.resolve(values.root) : undefined;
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
