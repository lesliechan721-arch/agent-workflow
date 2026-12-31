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
const SELF_FILES = new Set(['scripts/check-secret-literals.mjs']);
const RULES = [
  ['hf-token', /\bhf_[A-Za-z0-9]{20,}\b/u],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/u],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{16,}\b/u],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u],
  ['openai-or-stripe-key', /\b(?:sk-(?:proj-|live-)[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{16,})\b/u],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/u],
  ['webhook-secret', /\bwhsec_[A-Za-z0-9]{16,}\b/u],
  ['private-key-header', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/u],
];
const USAGE = 'Usage: node scripts/check-secret-literals.mjs [--root DIR] [--today YYYY-MM-DD] [--help]';
const GUIDE = [
  "Build synthetic fixtures at runtime, e.g. 'hf_' + '...'. Use environment variables or a secret manager for real credentials.",
  'Place a waiver on the affected line or directly above it.',
  'Form A: // secret-literal-ok: <reason> (until: YYYY-MM-DD; approved-by: <owner-or-pr>)',
  'Form B (tests/fixtures only): // secret-literal-ok: <reason> (remove-when: <condition>)',
].join('\n');

function isCalendarDate(value) {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

function waiverError(file, comment, today) {
  const temporary = /^secret-literal-ok:\s*(\S.*?)\s+\(until:\s*([^;\s]+);\s*approved-by:\s*([^;()]+)\)$/u.exec(comment);
  if (temporary && temporary[3].trim()) {
    const until = temporary[2];
    if (!isCalendarDate(until)) return ['invalid-waiver', 'Invalid until date. Use a real UTC calendar date.'];
    if (today > until) return ['expired-waiver', `Expired waiver (until ${until}, UTC today ${today}). Fix the literal or renew form A with approval.`];
    return;
  }
  const fixture = /^secret-literal-ok:\s*\S.*?\s+\(remove-when:\s*(.+)\)$/u.exec(comment);
  if (fixture && fixture[1].trim()) {
    if (/(?:^|\/)(?:tests|__tests__|fixtures)\/|(?:\.test|_test|\.spec)\.[^/.]+$/u.test(file)) return;
    return ['waiver-scope', 'Form B is restricted to tests/fixtures. Use form A here.'];
  }
  return ['invalid-waiver', 'Invalid waiver. Supply a reason and either until with approved-by or a removal condition.'];
}

function readWaivers(tree, file, today, report) {
  const waived = new Set();
  if (!tree.text.includes('secret-literal-ok')) return waived;

  // Only inspect trivia between parsed tokens. Comment-like strings and JSX text are data.
  function visit(node) {
    if (!ts.isToken(node)) {
      for (const child of node.getChildren(tree)) visit(child);
      return;
    }
    if (ts.isJsxText(node)) return;
    const start = node.getStart(tree);
    for (const range of [
      ...(node.pos === 0 ? [] : ts.getTrailingCommentRanges(tree.text, node.pos) ?? []),
      ...(ts.getLeadingCommentRanges(tree.text, node.pos) ?? []),
    ]) {
      if (range.end > start || range.kind !== ts.SyntaxKind.SingleLineCommentTrivia) continue;
      const comment = tree.text.slice(range.pos + 2, range.end).trim();
      if (!/^secret-literal-ok\b/u.test(comment)) continue;
      const { line, character } = tree.getLineAndCharacterOfPosition(range.pos);
      const error = waiverError(file, comment, today);
      if (error) report(line, ...error);
      else waived.add(tree.text.slice(range.pos - character, range.pos).trim() ? line : line + 1);
    }
  }
  visit(tree);
  return waived;
}

function decodeEscapedSeparators(text) {
  return text.replace(/\\(\\|[nrtvbf0])/gu, (_, escaped) => (escaped === '\\' ? '\\' : ' '));
}

function inspectFile(file, source, today) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  function report(line, rule, message) {
    process.stderr.write(`${file}:${line + 1} [${rule}] ${message}\n${GUIDE}\n`);
    process.exitCode = 1;
  }
  const waived = readWaivers(tree, file, today, report);
  function visit(node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      const start = node.getStart(tree);
      // Match source lines separately so a waiver never covers a whole multiline template.
      const firstLine = tree.getLineAndCharacterOfPosition(start).line;
      const lastLine = tree.getLineAndCharacterOfPosition(node.end).line;
      const rawSlice = source.slice(start, node.end);
      const lineViews = firstLine === lastLine
        ? [[node.text, rawSlice]]
        : rawSlice.split(/\r\n|[\r\n\u2028\u2029]/u).map((line) => [line, decodeEscapedSeparators(line)]);
      for (const [offset, candidates] of lineViews.entries()) {
        if (waived.has(firstLine + offset)) continue;
        for (const [rule, pattern] of RULES) {
          if (candidates.some((text) => pattern.test(text))) report(firstLine + offset, rule, 'Credential-like literal.');
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

function isRealDirectoryPath(root, relPosixDir) {
  let current = root;
  for (const segment of relPosixDir.split('/')) {
    current = path.join(current, segment);
    if (!lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) return false;
  }
  return true;
}

function* codeFiles(root, directory) {
  const entries = readdirSync(path.join(root, ...directory.split('/')), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const file = directory + '/' + entry.name;
    if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
      yield* codeFiles(root, file);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(file)) && !SELF_FILES.has(file)) {
      yield file;
    }
  }
}

function main() {
  const { values } = parseArgs({
    options: { root: { type: 'string' }, today: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(USAGE, '\n--today overrides AW_GUARD_TODAY or the current UTC date. Deadlines are inclusive.\n' + GUIDE);
    return;
  }
  const today = values.today ?? process.env.AW_GUARD_TODAY ?? new Date().toISOString().slice(0, 10);
  if (!isCalendarDate(today)) {
    throw new Error(`Invalid ${values.today === undefined ? 'AW_GUARD_TODAY' : '--today'}. Expected a real UTC date in YYYY-MM-DD format.`);
  }
  const root = values.root ?? DEFAULT_ROOT;
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Invalid --root "${root}". Expected an existing directory.`);
  }
  let count = 0;
  for (const directory of SCAN_ROOTS) {
    if (!isRealDirectoryPath(root, directory)) continue;
    for (const file of codeFiles(root, directory)) {
      inspectFile(file, readFileSync(path.join(root, ...file.split('/')), 'utf8'), today);
      count++;
    }
  }
  if (!process.exitCode) console.log(`Checked ${count} JS/TS files for secret literals.`);
}

try {
  main();
} catch (error) {
  console.error(error.message + '\n' + USAGE);
  process.exitCode = 2;
}
