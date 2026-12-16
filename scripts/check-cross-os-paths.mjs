import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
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

const WAIVER_RE = /\/\/\s*cross-os-path-ok:\s*\S+/u;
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

function stripCommentsPreserveLines(source) {
  let output = '';
  let index = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        output += '\n';
      }
      index += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        index += 2;
      } else {
        if (ch === '\n') output += '\n';
        index += 1;
      }
      continue;
    }
    if (inSingle) {
      output += ch;
      if (ch === '\\' && index + 1 < source.length) {
        output += next;
        index += 2;
        continue;
      }
      if (ch === '\'') inSingle = false;
      index += 1;
      continue;
    }
    if (inDouble) {
      output += ch;
      if (ch === '\\' && index + 1 < source.length) {
        output += next;
        index += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      index += 1;
      continue;
    }
    if (inTemplate) {
      output += ch;
      if (ch === '\\' && index + 1 < source.length) {
        output += next;
        index += 2;
        continue;
      }
      if (ch === '`') inTemplate = false;
      index += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      index += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      index += 2;
      continue;
    }
    if (ch === '\'') inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTemplate = true;
    output += ch;
    index += 1;
  }
  return output;
}

function hasWaiver(rawLines, lineIndex) {
  return WAIVER_RE.test(rawLines[lineIndex] ?? '')
    || (lineIndex > 0 && WAIVER_RE.test(rawLines[lineIndex - 1] ?? ''));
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

function inspectFile(fileRelative, source) {
  const rawLines = source.split(/\r?\n/u);
  const codeLines = stripCommentsPreserveLines(source).split(/\r?\n/u);
  const findings = [];
  const tempScope = tempDirScope(fileRelative);

  for (let index = 0; index < codeLines.length; index += 1) {
    const line = codeLines[index];
    const lineNumber = index + 1;
    if (hasWaiver(rawLines, index)) continue;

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
        if (!hasWaiver(rawLines, hitIndex)) {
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
        if (!hasWaiver(rawLines, hitIndex)) {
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
            message: "Path with '..' near symlink() lacks a process.platform guard: Win32 collapses <symlink>\\.. lexically before reparse points, whereas POSIX expands <symlink> first. Branch by process.platform === 'win32' or add '// cross-os-path-ok: <reason>'.",
          });
        }
      }
    }
  }

  return findings;
}

export function checkCrossOsPaths({ root = DEFAULT_ROOT, baseline = LEGACY_BASELINE } = {}) {
  const files = [];
  for (const sub of SCAN_ROOTS) {
    walkCodeFiles(root, path.join(root, sub), files);
  }
  const allFindings = [];
  for (const file of files) {
    const source = readFileSync(file.absolute, 'utf8');
    allFindings.push(...inspectFile(file.relative, source));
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
      root: { type: 'string' },
      'no-baseline': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });
  const customRoot = values.root ? path.resolve(values.root) : undefined;
  const root = customRoot ?? DEFAULT_ROOT;
  const useBaseline = !values['no-baseline'] && !customRoot;
  const result = checkCrossOsPaths({ root, baseline: useBaseline ? LEGACY_BASELINE : null });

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
  main();
}
