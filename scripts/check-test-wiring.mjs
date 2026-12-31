import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { parseStrictGithubYaml } from './lib/github-workflow-yaml.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_FILE_RE = /\.test\.(?:mjs|cjs|js|ts)$/u;
const STATIC_CHECK_SCRIPT_RE = /^check-([A-Za-z0-9_-]+)\.mjs$/u;
const EXCLUDED_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.release']);

const USAGE = 'Usage: node scripts/check-test-wiring.mjs [--root DIR] [--today YYYY-MM-DD] [--help]';
const EXCEPTION_GUIDE = [
  'Exception forms in TEST_WIRING_EXCEPTIONS (scripts/check-test-wiring.mjs):',
  '  Form A (temporary debt, UTC expiry): { path, reason, until: "YYYY-MM-DD", approvedBy: "<owner-or-pr>" }',
  '  Form B (test/fixture paths only):    { path, reason, removeWhen: "<human-verifiable condition>" }',
].join('\n');

// Explicit exceptions for test files that cannot run in the standard automated lanes.
// Form A entries expire strictly after `until` (UTC). Form B entries are limited to test/fixture paths.
export const TEST_WIRING_EXCEPTIONS = Object.freeze([
  Object.freeze({
    path: 'plugins/agent-skill-toolkit/tooling/isolation.test.mjs',
    reason: 'Requires macOS /usr/bin/sandbox-exec outside nested sandboxes; runs via plugins/agent-skill-toolkit/tooling/package.json#test:isolated.',
    removeWhen: 'Remove once macOS CI runs an unnested sandbox-exec qualification lane.',
  }),
]);

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  // Date normalizes impossible dates (e.g. 2026-02-30) into the next month.
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function resolveTodayUtc(today) {
  const todayUtc = today === undefined
    ? process.env.AW_GUARD_TODAY ?? new Date().toISOString().slice(0, 10)
    : today;
  if (!isCalendarDate(todayUtc)) {
    const source = today === undefined ? 'AW_GUARD_TODAY' : '--today';
    throw new RangeError(`Invalid ${source} "${todayUtc}". Expected a real UTC date in YYYY-MM-DD format.`);
  }
  return todayUtc;
}

function assertRootDirectory(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim() === '') {
    throw new RangeError(`Invalid --root "${rootDir ?? ''}". Expected an existing directory.`);
  }
  const resolvedRoot = path.resolve(rootDir);
  if (!statSync(resolvedRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw new RangeError(`Invalid --root "${resolvedRoot}". Expected an existing directory.`);
  }
  return resolvedRoot;
}

function resolveDefaultExceptions(resolvedRoot, exceptions) {
  if (exceptions !== undefined) return exceptions;
  return resolvedRoot === path.resolve(DEFAULT_ROOT) ? TEST_WIRING_EXCEPTIONS : [];
}

function isTestOrFixturePath(fileRelative) {
  return /(?:^|\/)(?:tests|__tests__|fixtures)\//u.test(fileRelative)
    || /(?:\.test|_test|\.spec)\.[^/]+$/u.test(fileRelative);
}

function isNormalizedRepoRelPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false;
  if (value.includes('\\') || value.startsWith('/') || value.startsWith('./') || value.endsWith('/')) return false;
  return !value.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function normalizeRelPath(value) {
  return value.replaceAll('\\', '/').replace(/^\.\//u, '');
}

function stripQuotes(token) {
  return token.replace(/^(['"])(.*)\1$/u, '$2');
}

function stripShellComments(scriptCommand) {
  let result = '';
  let quote = null;
  for (let i = 0; i < scriptCommand.length; i += 1) {
    const ch = scriptCommand[i];
    if (quote) {
      result += ch;
      if (ch === '\\' && quote === '"' && i + 1 < scriptCommand.length) {
        i += 1;
        result += scriptCommand[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;&|\n]/u.test(scriptCommand[i - 1]))) {
      while (i < scriptCommand.length && scriptCommand[i] !== '\n') i += 1;
      if (i < scriptCommand.length) result += '\n';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    result += ch;
  }
  return result;
}

function splitActiveShellSegments(scriptCommand) {
  const input = stripShellComments(scriptCommand).trim();
  const rawSegments = [];
  let current = '';
  let quote = null;

  const flushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) rawSegments.push(trimmed);
    current = '';
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        i += 1;
        current += input[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      current += ch + input[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (input.startsWith('&&', i)) {
      flushCurrent();
      rawSegments.push('&&');
      i += 1;
      continue;
    }
    if (input.startsWith('||', i)) {
      flushCurrent();
      rawSegments.push('||');
      i += 1;
      continue;
    }
    if (input.startsWith('|&', i)) {
      flushCurrent();
      rawSegments.push('|');
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      flushCurrent();
      rawSegments.push(ch);
      continue;
    }
    if (ch === '&') {
      const prevChar = i > 0 ? input[i - 1] : '';
      const nextChar = i + 1 < input.length ? input[i + 1] : '';
      if (prevChar === '>' || prevChar === '<' || nextChar === '>') {
        current += ch;
      } else {
        flushCurrent();
        rawSegments.push('&');
      }
      continue;
    }
    current += ch;
  }
  flushCurrent();

  const operators = new Set(['&&', '||', ';', '\n', '|', '&']);
  const active = [];
  let group = [];
  let groupPrevOp;
  const flushGroup = (nextOp) => {
    if (group.length > 0) {
      const blocked = groupPrevOp === '||'
        || nextOp === '||'
        || nextOp === ';'
        || nextOp === '\n'
        || nextOp === '|'
        || nextOp === '&';
      if (!blocked) active.push(...group);
      group = [];
    }
  };
  for (let i = 0; i < rawSegments.length; i += 1) {
    const token = rawSegments[i];
    if (operators.has(token)) {
      if (token === '&&') continue;
      flushGroup(token);
      groupPrevOp = token;
      continue;
    }
    group.push(token);
  }
  flushGroup(undefined);
  return active;
}

function parsePnpmInvocations(scriptCommand) {
  const targeted = new Map();
  const recursive = new Set();
  const root = new Set();

  for (const segment of splitActiveShellSegments(scriptCommand)) {
    const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/gu)?.map(stripQuotes) ?? [];
    if (tokens[0] !== 'pnpm') continue;

    const filters = [];
    let isRecursive = false;
    let index = 1;
    while (index < tokens.length) {
      const token = tokens[index];
      if (token === '--filter' || token === '-F') {
        const value = tokens[index + 1];
        if (value) filters.push(value);
        index += 2;
      } else if (token.startsWith('--filter=')) {
        const value = stripQuotes(token.slice('--filter='.length));
        if (value) filters.push(value);
        index += 1;
      } else if (token.startsWith('-F=')) {
        const value = stripQuotes(token.slice('-F='.length));
        if (value) filters.push(value);
        index += 1;
      } else if (token === '-r' || token === '--recursive') {
        isRecursive = true;
        index += 1;
      } else if (token.startsWith('-')) {
        index += 1;
      } else {
        break;
      }
    }

    if (tokens[index] === 'run') index += 1;
    const invokedScript = tokens[index];
    if (!invokedScript) continue;

    if (filters.length > 0) {
      for (const filter of filters) {
        if (!targeted.has(filter)) targeted.set(filter, new Set());
        targeted.get(filter).add(invokedScript);
      }
    } else if (isRecursive) {
      recursive.add(invokedScript);
    } else if (tokens.length === index + 1) {
      root.add(invokedScript);
    }
  }

  return { targeted, recursive, root };
}

function globToRegExp(glob) {
  const normalized = normalizeRelPath(glob);
  let pattern = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized.startsWith('**/', i)) {
      pattern += '(?:.*/)?';
      i += 2;
    } else if (normalized.startsWith('**', i)) {
      pattern += '.*';
      i += 1;
    } else if (normalized[i] === '*') {
      pattern += '[^/]*';
    } else if (normalized[i] === '?') {
      pattern += '[^/]';
    } else {
      pattern += normalized[i].replace(/[.+^${}()|[\]\\]/gu, '\\$&');
    }
  }
  return new RegExp(`${pattern}$`, 'u');
}

function parseNodeTestTargets(scriptCommand) {
  const targets = [];
  const valueFlags = new Set([
    '-C',
    '-e',
    '-p',
    '-r',
    '--conditions',
    '--env-file',
    '--eval',
    '--import',
    '--loader',
    '--print',
    '--require',
    '--test-concurrency',
    '--test-name-pattern',
    '--test-reporter',
    '--test-reporter-destination',
    '--test-shard',
    '--test-skip-pattern',
    '--test-timeout',
  ]);

  for (const segment of splitActiveShellSegments(scriptCommand)) {
    const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/gu)?.map(stripQuotes) ?? [];
    if (tokens[0] !== 'node' || !tokens.includes('--test')) continue;
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === '--') {
        targets.push(...tokens.slice(i + 1).map(normalizeRelPath));
        break;
      }
      if (valueFlags.has(token)) {
        i += 1;
        continue;
      }
      if (token.startsWith('-')) continue;
      targets.push(normalizeRelPath(token));
    }
  }

  return targets;
}

function collectActiveNodeTestTargets(scripts, entryName, visited = new Set()) {
  if (visited.has(entryName)) return [];
  visited.add(entryName);
  const command = scripts[entryName];
  if (typeof command !== 'string' || !command.trim()) return [];
  const targets = [...parseNodeTestTargets(command)];
  for (const invoked of parsePnpmInvocations(command).root) {
    targets.push(...collectActiveNodeTestTargets(scripts, invoked, visited));
  }
  return targets;
}

function collectTestFiles(rootDir, currentDir = rootDir) {
  if (!statSync(currentDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const files = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (EXCLUDED_SCAN_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTestFiles(rootDir, fullPath));
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      files.push(path.relative(rootDir, fullPath).split(path.sep).join('/'));
    }
  }
  return files;
}

function readJsonIfExists(filePath) {
  if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function readCiWorkflow(rootDir) {
  const ciPath = path.join(rootDir, '.github', 'workflows', 'ci.yml');
  if (!statSync(ciPath, { throwIfNoEntry: false })?.isFile()) return null;
  return parseStrictGithubYaml(readFileSync(ciPath, 'utf8'), { file: '.github/workflows/ci.yml' }).value;
}

function expandActiveMatrixCombinations(matrix) {
  if (!matrix || typeof matrix !== 'object') return [];
  const axisEntries = Object.entries(matrix).filter(([key, value]) =>
    key !== 'exclude' && key !== 'include' && Array.isArray(value));
  let combos = axisEntries.length > 0 ? [{}] : [];
  for (const [axis, values] of axisEntries) {
    combos = combos.flatMap((combo) => values.map((value) => ({ ...combo, [axis]: value })));
  }

  const excludes = Array.isArray(matrix.exclude) ? matrix.exclude : [];
  combos = combos.filter((combo) => !excludes.some((rule) =>
    rule && typeof rule === 'object' && Object.keys(rule).length > 0
      && Object.entries(rule).every(([key, value]) => key in combo && String(combo[key]) === String(value))));

  const includes = Array.isArray(matrix.include) ? matrix.include : [];
  for (const entry of includes) {
    if (!entry || typeof entry !== 'object') continue;
    const alreadyPresent = combos.some((combo) =>
      Object.entries(entry).every(([key, value]) => key in combo && String(combo[key]) === String(value)));
    if (!alreadyPresent) combos.push({ ...entry });
  }
  return combos;
}

function isFailingStepAllowed(value) {
  return value === undefined || value === false;
}

function normalizeActionExpr(raw) {
  return String(raw ?? '').trim().replace(/^\$\{\{\s*|\s*\}\}$/gu, '').trim();
}

function isJobActive(job) {
  if (!job || typeof job !== 'object') return false;
  if (!isFailingStepAllowed(job['continue-on-error'])) return false;
  const cond = normalizeActionExpr(job.if);
  return cond === '' || cond === 'success()' || cond === 'always()';
}

function evaluateStepCondition(rawIf, combo) {
  const cond = normalizeActionExpr(rawIf);
  if (cond === '') return 'always';
  if (cond === 'false' || /\b(?:failure|cancelled)\s*\(\s*\)/u.test(cond)) return 'never';

  let uncertain = false;
  for (const rawClause of cond.split('&&')) {
    const clause = rawClause.trim();
    if (clause === 'success()' || clause === 'always()') continue;
    if (clause === 'false' || /\b(?:failure|cancelled)\s*\(\s*\)/u.test(clause)) return 'never';

    let match = /^matrix\.([A-Za-z0-9_-]+)\s*(==|!=)\s*'([^']*)'$/u.exec(clause);
    if (match) {
      const [, key, op, expected] = match;
      const actual = combo && key in combo ? String(combo[key]) : undefined;
      if (op === '==' ? actual !== expected : actual === expected) return 'never';
      continue;
    }

    match = /^'([^']*)'\s*(==|!=)\s*matrix\.([A-Za-z0-9_-]+)$/u.exec(clause);
    if (match) {
      const [, expected, op, key] = match;
      const actual = combo && key in combo ? String(combo[key]) : undefined;
      if (op === '==' ? actual !== expected : actual === expected) return 'never';
      continue;
    }

    match = /^(!)?matrix\.([A-Za-z0-9_-]+)$/u.exec(clause);
    if (match) {
      const [, negated, key] = match;
      const truthy = Boolean(combo?.[key]);
      if (negated ? truthy : !truthy) return 'never';
      continue;
    }

    // Cannot prove whether an arbitrary runtime gating expression is true or false.
    uncertain = true;
  }

  return uncertain ? 'maybe' : 'always';
}

function stepIfMatchesCombo(rawIf, combo) {
  return evaluateStepCondition(rawIf, combo) === 'always';
}

function collectActiveCiInvocations(workflow) {
  const rootScripts = new Set();
  const directNodeTestTargets = [];
  if (!workflow || typeof workflow !== 'object' || !workflow.jobs || typeof workflow.jobs !== 'object') {
    return { rootScripts, directNodeTestTargets };
  }

  for (const job of Object.values(workflow.jobs)) {
    if (!job || !Array.isArray(job.steps) || !isJobActive(job)) continue;
    const combos = job.strategy?.matrix
      ? expandActiveMatrixCombinations(job.strategy.matrix)
      : [null];
    if (combos.length === 0) continue;

    for (const step of job.steps) {
      if (!step || typeof step.run !== 'string') continue;
      if (!isFailingStepAllowed(step['continue-on-error'])) continue;
      if (!combos.some((combo) => stepIfMatchesCombo(step.if, combo))) continue;

      for (const scriptName of parsePnpmInvocations(step.run).root) {
        rootScripts.add(scriptName);
      }
      directNodeTestTargets.push(...parseNodeTestTargets(step.run));
    }
  }

  return { rootScripts, directNodeTestTargets };
}

function validateExceptions(rootDir, exceptions, todayUtc) {
  const violations = [];
  const validByPath = new Map();
  const seenPaths = new Set();
  const list = Array.isArray(exceptions) ? exceptions : [];

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') {
      violations.push({
        rule: 'invalid-exception',
        file: 'scripts/check-test-wiring.mjs',
        message: 'TEST_WIRING_EXCEPTIONS contains a non-object entry.',
        remediation: `Replace the malformed entry with a valid Form A or Form B exception.\n${EXCEPTION_GUIDE}`,
      });
      continue;
    }

    const rawPath = entry.path;
    if (!isNormalizedRepoRelPath(rawPath)) {
      violations.push({
        rule: 'invalid-exception',
        file: typeof rawPath === 'string' && rawPath.trim() ? rawPath : 'scripts/check-test-wiring.mjs',
        message: `Exception path ${JSON.stringify(rawPath)} must be a normalized repo-relative POSIX path without leading "./", "/", backslashes, or "..".`,
        remediation: `Use a normalized repo-relative POSIX path in TEST_WIRING_EXCEPTIONS.\n${EXCEPTION_GUIDE}`,
      });
      continue;
    }

    if (seenPaths.has(rawPath)) {
      violations.push({
        rule: 'invalid-exception',
        file: rawPath,
        message: `Duplicate exception entry for "${rawPath}".`,
        remediation: 'Keep a single entry per path in TEST_WIRING_EXCEPTIONS in scripts/check-test-wiring.mjs.',
      });
      continue;
    }
    seenPaths.add(rawPath);

    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      violations.push({
        rule: 'invalid-exception',
        file: rawPath,
        message: `Exception for "${rawPath}" is missing a non-empty reason.`,
        remediation: `Provide a non-empty reason in TEST_WIRING_EXCEPTIONS.\n${EXCEPTION_GUIDE}`,
      });
      continue;
    }

    const hasUntil = entry.until !== undefined;
    const hasRemoveWhen = entry.removeWhen !== undefined;
    if (!hasUntil && !hasRemoveWhen) {
      violations.push({
        rule: 'invalid-exception',
        file: rawPath,
        message: `Exception for "${rawPath}" must specify either Form A (until + approvedBy) or Form B (removeWhen).`,
        remediation: `Add Form A or Form B fields to "${rawPath}" in TEST_WIRING_EXCEPTIONS.\n${EXCEPTION_GUIDE}`,
      });
      continue;
    }
    if (hasUntil && hasRemoveWhen) {
      violations.push({
        rule: 'invalid-exception',
        file: rawPath,
        message: `Exception for "${rawPath}" cannot combine Form A (until) with Form B (removeWhen).`,
        remediation: `Choose strictly Form A or Form B for "${rawPath}" in TEST_WIRING_EXCEPTIONS.\n${EXCEPTION_GUIDE}`,
      });
      continue;
    }

    if (hasUntil) {
      if (!isCalendarDate(entry.until)) {
        violations.push({
          rule: 'invalid-exception',
          file: rawPath,
          message: `Exception for "${rawPath}" has invalid until date "${entry.until}".`,
          remediation: `Use a real calendar date in YYYY-MM-DD format for until.\n${EXCEPTION_GUIDE}`,
        });
        continue;
      }
      if (typeof entry.approvedBy !== 'string' || !entry.approvedBy.trim()) {
        violations.push({
          rule: 'invalid-exception',
          file: rawPath,
          message: `Temporary exception (Form A) for "${rawPath}" requires a non-empty approvedBy owner or PR.`,
          remediation: `Add approvedBy to "${rawPath}" in TEST_WIRING_EXCEPTIONS.\n${EXCEPTION_GUIDE}`,
        });
        continue;
      }
      if (todayUtc > entry.until) {
        violations.push({
          rule: 'invalid-exception',
          file: rawPath,
          message: `Temporary exception (Form A) for "${rawPath}" expired after ${entry.until} (UTC today: ${todayUtc}).`,
          remediation: `Wire "${rawPath}" into tests and remove the exception, or renew until + approvedBy in scripts/check-test-wiring.mjs.`,
        });
        continue;
      }
    } else {
      if (typeof entry.removeWhen !== 'string' || !entry.removeWhen.trim()) {
        violations.push({
          rule: 'invalid-exception',
          file: rawPath,
          message: `Form B exception for "${rawPath}" requires a non-empty removeWhen condition.`,
          remediation: `Provide a human-verifiable removeWhen condition.\n${EXCEPTION_GUIDE}`,
        });
        continue;
      }
      if (!isTestOrFixturePath(rawPath)) {
        violations.push({
          rule: 'invalid-exception',
          file: rawPath,
          message: `Form B (removeWhen) exception for "${rawPath}" is limited to test/fixture paths.`,
          remediation: `Use Form A (until + approvedBy) for non-test paths or remove the exception.\n${EXCEPTION_GUIDE}`,
        });
        continue;
      }
      if (entry.approvedBy !== undefined && (typeof entry.approvedBy !== 'string' || !entry.approvedBy.trim())) {
        violations.push({
          rule: 'invalid-exception',
          file: rawPath,
          message: `Optional approvedBy on Form B exception for "${rawPath}" must be a non-empty string when provided.`,
          remediation: `Remove blank approvedBy or provide a non-empty owner/PR.\n${EXCEPTION_GUIDE}`,
        });
        continue;
      }
    }

    const fullPath = path.join(rootDir, ...rawPath.split('/'));
    if (!statSync(fullPath, { throwIfNoEntry: false })?.isFile()) {
      violations.push({
        rule: 'stale-exception',
        file: rawPath,
        message: `Stale test wiring exception "${rawPath}": file does not exist.`,
        remediation: `Remove "${rawPath}" from TEST_WIRING_EXCEPTIONS in scripts/check-test-wiring.mjs.`,
      });
      continue;
    }

    validByPath.set(rawPath, entry);
  }

  return { violations, validByPath };
}

export function findMissingRootTestPackages(rootDir) {
  const resolvedRoot = assertRootDirectory(rootDir);
  const rootPkg = readJsonIfExists(path.join(resolvedRoot, 'package.json'));
  const packagesDir = path.join(resolvedRoot, 'packages');
  if (!statSync(packagesDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  if (!rootPkg) {
    return [{
      rule: 'missing-root-package-test',
      file: 'package.json',
      message: 'Root package.json is missing; workspace package test wiring cannot be verified.',
      remediation: 'Add root package.json with scripts.test and scripts["test:unit"] covering every testable package under packages/*.',
    }];
  }

  const rootTest = parsePnpmInvocations(rootPkg.scripts?.test ?? '');
  const rootUnit = parsePnpmInvocations(rootPkg.scripts?.['test:unit'] ?? '');
  const violations = [];

  for (const entry of readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const pkgJsonPath = path.join(packagesDir, entry.name, 'package.json');
    const pkg = readJsonIfExists(pkgJsonPath);
    if (!pkg) continue;

    const hasTest = typeof pkg.scripts?.test === 'string' && pkg.scripts.test.trim().length > 0;
    const hasUnit = typeof pkg.scripts?.['test:unit'] === 'string' && pkg.scripts['test:unit'].trim().length > 0;
    if (!hasTest && !hasUnit) continue;

    const pkgName = pkg.name;
    const relDir = `packages/${entry.name}`;
    const testScripts = rootTest.targeted.get(pkgName);
    const unitScripts = rootUnit.targeted.get(pkgName);

    if (hasTest && !rootTest.recursive.has('test') && !testScripts?.has('test')) {
      violations.push({
        rule: 'missing-root-package-test',
        file: 'package.json',
        message: `Root package.json scripts.test omits ${pkgName} (${relDir}).`,
        remediation: `Add "pnpm --filter ${pkgName} test" to scripts.test in package.json (or switch to "pnpm -r --if-present test").`,
      });
    }

    if (hasUnit) {
      const covered = rootUnit.recursive.has('test:unit')
        || rootUnit.recursive.has('test')
        || unitScripts?.has('test:unit')
        || unitScripts?.has('test');
      if (!covered) {
        violations.push({
          rule: 'missing-root-package-test',
          file: 'package.json',
          message: `Root package.json scripts["test:unit"] omits ${pkgName} (${relDir}).`,
          remediation: `Add "pnpm --filter ${pkgName} test:unit" to scripts["test:unit"] in package.json.`,
        });
      }
    } else if (hasTest) {
      const covered = rootUnit.recursive.has('test') || unitScripts?.has('test');
      if (!covered) {
        violations.push({
          rule: 'missing-root-package-test',
          file: 'package.json',
          message: `Root package.json scripts["test:unit"] omits ${pkgName} (${relDir}, defines scripts.test without scripts["test:unit"]).`,
          remediation: `Add "pnpm --filter ${pkgName} test" to scripts["test:unit"] in package.json.`,
        });
      }
    }
  }

  return violations;
}

export function findMissingStaticChecks(rootDir) {
  const resolvedRoot = assertRootDirectory(rootDir);
  const rootPkg = readJsonIfExists(path.join(resolvedRoot, 'package.json'));
  const scripts = rootPkg?.scripts ?? {};
  const aggregate = scripts['check:static'];
  const scriptsDir = path.join(resolvedRoot, 'scripts');

  const requiredSet = new Set(
    Object.keys(scripts).filter((name) => name.startsWith('check:') && name !== 'check:static'),
  );
  const violations = [];

  if (statSync(scriptsDir, { throwIfNoEntry: false })?.isDirectory()) {
    const checkEntries = readdirSync(scriptsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && STATIC_CHECK_SCRIPT_RE.test(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of checkEntries) {
      const match = STATIC_CHECK_SCRIPT_RE.exec(entry.name);
      if (!match) continue;
      const scriptName = `check:${match[1]}`;
      const relPath = `scripts/${entry.name}`;
      requiredSet.add(scriptName);
      const declared = scripts[scriptName];
      const normalized = typeof declared === 'string' && !/[\r\n]/u.test(declared)
        ? stripShellComments(declared).trim()
        : '';
      const escapedRelPath = relPath.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      const invokesGuard = new RegExp(`^node[ \\t]+(?:\\.\\/)?${escapedRelPath}$`, 'u').test(normalized);
      if (!invokesGuard) {
        violations.push({
          rule: 'missing-static-check-wire',
          file: 'package.json',
          message: `Root package.json scripts["${scriptName}"] is missing or does not directly invoke ${relPath}.`,
          remediation: `Set \`"${scriptName}": "node ${relPath}"\` in package.json scripts and include \`pnpm ${scriptName}\` in scripts["check:static"].`,
        });
      }
    }
  }

  if (typeof aggregate !== 'string' || !aggregate.trim()) {
    violations.push({
      rule: 'missing-static-check-wire',
      file: 'package.json',
      message: 'Root package.json is missing scripts["check:static"].',
      remediation: 'Add scripts["check:static"] to package.json and explicitly invoke every check:* script with pnpm chained by "&&".',
    });
    return violations;
  }

  const invoked = new Set();
  if (/[\r\n]/u.test(aggregate)) {
    violations.push({
      rule: 'missing-static-check-wire',
      file: 'package.json',
      message: 'Root package.json scripts["check:static"] must chain direct "pnpm check:*" commands with "&&" only (newlines are not allowed).',
      remediation: 'Rewrite scripts["check:static"] on a single line chaining direct "pnpm check:*" commands with "&&".',
    });
  } else {
    const rawSegments = [];
    let current = '';
    let quote = null;
    for (let i = 0; i < aggregate.length; i += 1) {
      const ch = aggregate[i];
      if (quote) {
        current += ch;
        if (ch === '\\' && quote === '"' && i + 1 < aggregate.length) {
          i += 1;
          current += aggregate[i];
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '#') {
        // Shell comments hide the rest of the line from execution.
        current += aggregate.slice(i);
        break;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === '&' && aggregate[i + 1] === '&') {
        rawSegments.push(current);
        current = '';
        i += 1;
        continue;
      }
      current += ch;
    }
    rawSegments.push(current);

    for (const rawSegment of rawSegments) {
      const segment = rawSegment.trim();
      const match = /^pnpm[ \t]+(?:run[ \t]+)?(check:[A-Za-z0-9:_-]+)$/u.exec(segment);
      if (!match || match[1] === 'check:static') {
        violations.push({
          rule: 'missing-static-check-wire',
          file: 'package.json',
          message: `Root package.json scripts["check:static"] must chain direct "pnpm check:*" commands with "&&" only (invalid segment: ${segment || '<empty>'}).`,
          remediation: 'Replace the invalid segment in scripts["check:static"] with direct "pnpm check:<name>" invocations separated by "&&".',
        });
        continue;
      }
      invoked.add(match[1]);
    }
  }

  for (const name of [...requiredSet].sort()) {
    if (!invoked.has(name)) {
      violations.push({
        rule: 'missing-static-check-wire',
        file: 'package.json',
        message: `Root package.json scripts["check:static"] omits ${name}.`,
        remediation: `Add "pnpm ${name}" to scripts["check:static"] in package.json (chained with "&&").`,
      });
    }
  }

  return violations;
}

export function findMissingCiStaticCheck(rootDir) {
  const resolvedRoot = assertRootDirectory(rootDir);
  const workflow = readCiWorkflow(resolvedRoot);
  const linuxTests = workflow?.jobs?.['linux-tests'];
  const matrix = linuxTests?.strategy?.matrix;
  const activeUnitCombos = expandActiveMatrixCombinations(matrix).filter((combo) => String(combo.suite) === 'unit');
  const declaredNodes = Array.isArray(matrix?.node) ? matrix.node : [];
  const allNodesHaveActiveUnit = declaredNodes.length > 0
    && activeUnitCombos.length > 0
    && declaredNodes.every((node) => activeUnitCombos.some((combo) => String(combo.node) === String(node)));
  const jobActive = isJobActive(linuxTests);
  const hasFailingUnitStaticStep = Array.isArray(linuxTests?.steps) && linuxTests.steps.some((step) =>
    /^pnpm[ \t]+(?:run[ \t]+)?check:static$/u.test(String(step.run ?? '').trim())
      && /^matrix\.suite\s*==\s*'unit'$/u.test(normalizeActionExpr(step.if))
      && isFailingStepAllowed(step['continue-on-error']));

  const violations = [];
  if (!(allNodesHaveActiveUnit && jobActive && hasFailingUnitStaticStep)) {
    violations.push({
      rule: 'missing-ci-static-check',
      file: '.github/workflows/ci.yml',
      message: '.github/workflows/ci.yml jobs.linux-tests does not run check:static across every declared Node version in its unit lane.',
      remediation: "Add `run: pnpm check:static` with `if: matrix.suite == 'unit'` to `.github/workflows/ci.yml` `jobs.linux-tests` (without excluding unit jobs or setting `continue-on-error: true`).",
    });
  }

  const triggers = workflow?.on;
  if (triggers && typeof triggers === 'object' && !Array.isArray(triggers)) {
    for (const eventName of ['pull_request', 'pull_request_target', 'push']) {
      const config = triggers[eventName];
      if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
      if (config.paths !== undefined || config['paths-ignore'] !== undefined) {
        violations.push({
          rule: 'missing-ci-static-check',
          file: '.github/workflows/ci.yml',
          message: `.github/workflows/ci.yml on.${eventName} defines paths/paths-ignore filtering, which can silently skip check:static on guard script, config, or workflow changes.`,
          remediation: `Remove paths and paths-ignore from on.${eventName} in .github/workflows/ci.yml so check:static runs on every ${eventName}.`,
        });
      }
    }
  }

  return violations;
}

function isNode24Version(value) {
  return typeof value === 'string' && /^24(?:\.|$)/u.test(value.trim());
}

function readLocalCompositeAction(rootDir, uses) {
  const rel = uses.trim().replace(/^\.\//u, '');
  if (!rel || rel.includes('\\') || rel.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    return null;
  }
  const baseDir = path.join(rootDir, ...rel.split('/'));
  for (const name of ['action.yml', 'action.yaml']) {
    const filePath = path.join(baseDir, name);
    if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) continue;
    const parsed = parseStrictGithubYaml(readFileSync(filePath, 'utf8'), { file: `${rel}/${name}` }).value;
    if (parsed && typeof parsed === 'object' && parsed.runs?.using === 'composite' && Array.isArray(parsed.runs.steps)) {
      return parsed;
    }
    return null;
  }
  return null;
}

function resolveActionExpression(raw, context) {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!text.includes('${{')) return text;
  const exact = /^\$\{\{\s*(.+?)\s*\}\}$/u.exec(text);
  if (!exact) return null;
  const terms = exact[1].split('||').map((term) => term.trim());
  for (const term of terms) {
    const literal = /^(['"])(.*)\1$/u.exec(term);
    if (literal) {
      if (literal[2].length > 0) return literal[2];
      continue;
    }
    const matrixRef = /^matrix\.([A-Za-z0-9_-]+)$/u.exec(term);
    if (matrixRef) {
      const value = context.combo && matrixRef[1] in context.combo ? context.combo[matrixRef[1]] : undefined;
      if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim();
      continue;
    }
    const inputRef = /^inputs\.([A-Za-z0-9_-]+)$/u.exec(term);
    if (inputRef) {
      if (context.inputs && inputRef[1] in context.inputs) {
        const value = context.inputs[inputRef[1]];
        if (value === null) return null;
        if (value !== undefined && String(value).trim() !== '') return String(value).trim();
      }
      continue;
    }
    return null;
  }
  return '';
}

function isLinuxCombo(job, combo) {
  if (combo && 'os' in combo) {
    return String(combo.os) === 'linux';
  }
  if (combo && 'runner' in combo) {
    return String(combo.runner).startsWith('ubuntu');
  }
  if (typeof job['runs-on'] === 'string' && !job['runs-on'].includes('${{')) {
    return job['runs-on'].startsWith('ubuntu');
  }
  return true;
}

function jobHasExplicitNodeSetup(rootDir, steps, depth = 0) {
  if (depth > 4 || !Array.isArray(steps)) return true;
  for (const step of steps) {
    if (!step || typeof step !== 'object' || typeof step.uses !== 'string') continue;
    const uses = step.uses.trim();
    if (/^actions\/setup-node(?:@|$)/u.test(uses)) return true;
    if (uses.startsWith('./')) return true;
  }
  return false;
}

function applySetupNodeState(currentState, rootDir, steps, context, depth = 0) {
  if (depth > 4 || !Array.isArray(steps)) return 'uncertain';
  let state = currentState;
  for (const step of steps) {
    state = advanceNodeStateForStep(state, rootDir, step, context, depth);
  }
  return state;
}

function advanceNodeStateForStep(currentState, rootDir, step, context, depth = 0) {
  if (!step || typeof step !== 'object' || typeof step.uses !== 'string') return currentState;
  const cond = evaluateStepCondition(step.if, context.combo);
  if (cond === 'never') return currentState;
  const definitive = cond === 'always' && isFailingStepAllowed(step['continue-on-error']);
  const uses = step.uses.trim();
  if (/^actions\/setup-node(?:@|$)/u.test(uses)) {
    const version = resolveActionExpression(step.with?.['node-version'], context);
    const provenNode24 = typeof version === 'string' && isNode24Version(version);
    if (definitive) {
      return provenNode24 ? 'node24' : 'other';
    }
    return provenNode24 ? currentState : 'uncertain';
  }
  if (uses.startsWith('./')) {
    const action = readLocalCompositeAction(rootDir, uses);
    if (!action) return 'uncertain';
    const childInputs = {};
    if (action.inputs && typeof action.inputs === 'object') {
      for (const [key, spec] of Object.entries(action.inputs)) {
        if (spec && typeof spec === 'object' && spec.default !== undefined && spec.default !== null) {
          childInputs[key] = String(spec.default).trim();
        }
      }
    }
    if (step.with && typeof step.with === 'object') {
      for (const [key, rawValue] of Object.entries(step.with)) {
        const resolved = resolveActionExpression(rawValue, context);
        if (resolved !== undefined) childInputs[key] = resolved;
      }
    }
    const nextState = applySetupNodeState(currentState, rootDir, action.runs.steps, {
      combo: context.combo,
      inputs: childInputs,
    }, depth + 1);
    if (definitive) return nextState;
    return nextState === 'node24' ? currentState : 'uncertain';
  }
  return currentState;
}

function collectExpandedPnpmInvocations(scripts, command, visited = new Set(), result = {
  targeted: new Map(),
  recursive: new Set(),
  root: new Set(),
}) {
  const parsed = parsePnpmInvocations(command);
  for (const [filter, scriptNames] of parsed.targeted.entries()) {
    if (!result.targeted.has(filter)) result.targeted.set(filter, new Set());
    for (const name of scriptNames) result.targeted.get(filter).add(name);
  }
  for (const name of parsed.recursive) result.recursive.add(name);
  for (const name of parsed.root) {
    result.root.add(name);
    if (visited.has(name)) continue;
    visited.add(name);
    const body = scripts?.[name];
    if (typeof body === 'string' && body.trim()) {
      collectExpandedPnpmInvocations(scripts, body, visited, result);
    }
  }
  return result;
}

function collectActiveLinuxNode24CiSteps(rootDir, workflow) {
  const activeRuns = [];
  if (!workflow || typeof workflow !== 'object' || !workflow.jobs || typeof workflow.jobs !== 'object') {
    return activeRuns;
  }
  for (const job of Object.values(workflow.jobs)) {
    if (!job || !Array.isArray(job.steps) || !isJobActive(job)) continue;
    const combos = job.strategy?.matrix
      ? expandActiveMatrixCombinations(job.strategy.matrix)
      : [null];
    const linuxCombos = combos.filter((combo) => isLinuxCombo(job, combo));
    if (linuxCombos.length === 0) continue;

    const explicitSetup = jobHasExplicitNodeSetup(rootDir, job.steps);
    for (const combo of linuxCombos) {
      const matrixNodeDisagrees = Boolean(combo && 'node' in combo && !isNode24Version(String(combo.node)));
      let nodeState = explicitSetup
        ? 'unset'
        : (combo && 'node' in combo && isNode24Version(String(combo.node)) ? 'node24' : 'unset');

      for (const step of job.steps) {
        nodeState = advanceNodeStateForStep(nodeState, rootDir, step, { combo, inputs: {} });
        if (!step || typeof step.run !== 'string') continue;
        if (!isFailingStepAllowed(step['continue-on-error'])) continue;
        if (!stepIfMatchesCombo(step.if, combo)) continue;
        if (nodeState === 'node24' && !matrixNodeDisagrees) {
          activeRuns.push(step.run);
        }
      }
    }
  }
  return activeRuns;
}

export function findMissingCiQualificationHarness(rootDir) {
  const resolvedRoot = assertRootDirectory(rootDir);
  const workflow = readCiWorkflow(resolvedRoot);
  const activeRuns = collectActiveLinuxNode24CiSteps(resolvedRoot, workflow);
  const hasFailingQualificationStep = activeRuns.some((run) =>
    parsePnpmInvocations(run).root.has('test:qualification:harness'));

  return hasFailingQualificationStep
    ? []
    : [{
      rule: 'missing-ci-qualification-harness',
      file: '.github/workflows/ci.yml',
      message: '.github/workflows/ci.yml does not run pnpm test:qualification:harness in an active required Linux Node 24 job.',
      remediation: 'Add an unconditional active failing `run: pnpm test:qualification:harness` step to a required Linux Node 24 job in `.github/workflows/ci.yml` (without excluding the job or setting `continue-on-error: true`).',
    }];
}

export function findMissingCiNode24UnitCoverage(rootDir) {
  const resolvedRoot = assertRootDirectory(rootDir);
  const workflow = readCiWorkflow(resolvedRoot);
  if (!workflow) return [];
  const rootPkg = readJsonIfExists(path.join(resolvedRoot, 'package.json'));
  const scripts = rootPkg?.scripts ?? {};
  const packagesDir = path.join(resolvedRoot, 'packages');
  const activeRuns = collectActiveLinuxNode24CiSteps(resolvedRoot, workflow);
  const combined = {
    targeted: new Map(),
    recursive: new Set(),
    root: new Set(),
  };
  for (const run of activeRuns) {
    collectExpandedPnpmInvocations(scripts, run, new Set(), combined);
  }

  const violations = [];
  if (statSync(packagesDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const pkg = readJsonIfExists(path.join(packagesDir, entry.name, 'package.json'));
      if (!pkg) continue;
      const hasTest = typeof pkg.scripts?.test === 'string' && pkg.scripts.test.trim().length > 0;
      const hasUnit = typeof pkg.scripts?.['test:unit'] === 'string' && pkg.scripts['test:unit'].trim().length > 0;
      if (!hasTest && !hasUnit) continue;

      const pkgName = pkg.name;
      const relDir = `packages/${entry.name}`;
      const pkgScripts = combined.targeted.get(pkgName);
      const covered = hasUnit
        ? combined.recursive.has('test:unit') || combined.recursive.has('test') || pkgScripts?.has('test:unit') || pkgScripts?.has('test')
        : combined.recursive.has('test') || pkgScripts?.has('test');
      if (!covered) {
        violations.push({
          rule: 'missing-ci-package-unit-test',
          file: '.github/workflows/ci.yml',
          message: `.github/workflows/ci.yml required Linux Node 24 jobs omit unit tests for ${pkgName} (${relDir}).`,
          remediation: `Ensure an active required Linux Node 24 job in .github/workflows/ci.yml executes "${hasUnit ? `pnpm --filter ${pkgName} test:unit` : `pnpm --filter ${pkgName} test`}" (directly or via a root script) without continue-on-error or conditional exclusion.`,
        });
      }
    }
  }

  if (typeof scripts['test:workers'] === 'string' && scripts['test:workers'].trim() && !combined.root.has('test:workers')) {
    violations.push({
      rule: 'missing-ci-package-unit-test',
      file: '.github/workflows/ci.yml',
      message: '.github/workflows/ci.yml required Linux Node 24 jobs omit pnpm test:workers.',
      remediation: 'Ensure an active required Linux Node 24 job in .github/workflows/ci.yml executes pnpm test:workers (directly or via a unit test script) without continue-on-error.',
    });
  }

  return violations;
}

function inspectPluginTests(rootDir, validExceptionPaths) {
  const rootPkg = readJsonIfExists(path.join(rootDir, 'package.json'));
  const workerTestMatchers = parseNodeTestTargets(rootPkg?.scripts?.['test:workers'] ?? '').map(globToRegExp);
  const pluginsDir = path.join(rootDir, 'plugins');
  const violations = [];
  const scannedPaths = new Set();
  const coveredWithoutException = new Set();

  if (!statSync(pluginsDir, { throwIfNoEntry: false })?.isDirectory()) {
    return { violations, scannedPaths, coveredWithoutException };
  }

  for (const entry of readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const pluginName = entry.name;
    const pluginDir = path.join(pluginsDir, pluginName);
    const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    const manifest = readJsonIfExists(manifestPath);
    const declaredGlobs = manifest?.scripts?.tests?.node ?? [];
    const declaredMatchers = Array.isArray(declaredGlobs)
      ? declaredGlobs.filter((item) => typeof item === 'string').map(globToRegExp)
      : [];

    for (const pluginRel of collectTestFiles(pluginDir)) {
      const repoRel = `plugins/${pluginName}/${pluginRel}`;
      scannedPaths.add(repoRel);
      const covered = declaredMatchers.some((re) => re.test(pluginRel))
        || workerTestMatchers.some((re) => re.test(repoRel));
      if (covered) {
        coveredWithoutException.add(repoRel);
        continue;
      }
      if (validExceptionPaths.has(repoRel)) continue;
      violations.push({
        rule: 'unwired-plugin-test',
        file: repoRel,
        message: `Uncovered plugin test ${repoRel}.`,
        remediation: `Register "./${pluginRel}" in plugins/${pluginName}/.agents-plugin/plugin.json scripts.tests.node (preferred; read AW_PLUGIN_SOURCE_ROOT or AW_PLUGIN_CONTEXT.sourceRoot if accessing plugin source files), add "${repoRel}" to root package.json scripts["test:workers"] if it is a source-only host test, or add a justified entry to TEST_WIRING_EXCEPTIONS in scripts/check-test-wiring.mjs.`,
      });
    }
  }

  return { violations, scannedPaths, coveredWithoutException };
}

function inspectNativeToolTests(rootDir, validExceptionPaths) {
  const rootPkg = readJsonIfExists(path.join(rootDir, 'package.json'));
  const scripts = rootPkg?.scripts ?? {};
  const nativeToolsDir = path.join(rootDir, 'native-tools');
  const violations = [];
  const scannedPaths = new Set();
  const coveredWithoutException = new Set();

  if (!statSync(nativeToolsDir, { throwIfNoEntry: false })?.isDirectory()) {
    return { violations, scannedPaths, coveredWithoutException };
  }

  const testMatchers = collectActiveNodeTestTargets(scripts, 'test').map(globToRegExp);
  const unitMatchers = collectActiveNodeTestTargets(scripts, 'test:unit').map(globToRegExp);

  for (const rel of collectTestFiles(nativeToolsDir)) {
    const repoRel = `native-tools/${rel}`;
    scannedPaths.add(repoRel);
    const inTest = testMatchers.some((re) => re.test(repoRel));
    const inUnit = unitMatchers.some((re) => re.test(repoRel));
    if (inTest && inUnit) {
      coveredWithoutException.add(repoRel);
      continue;
    }
    if (validExceptionPaths.has(repoRel)) continue;
    const missing = [!inTest && 'scripts.test', !inUnit && 'scripts["test:unit"]'].filter(Boolean).join(' and ');
    violations.push({
      rule: 'unwired-native-tool-test',
      file: repoRel,
      message: `Uncovered native tool test ${repoRel} (missing from ${missing}).`,
      remediation: `Add "${repoRel}" to root package.json scripts["test:workers"] (or invoke a node --test script covering it from both scripts.test and scripts["test:unit"]).`,
    });
  }

  return { violations, scannedPaths, coveredWithoutException };
}

function scriptTestRemediation(repoRel) {
  if (repoRel.startsWith('scripts/qualification/')) {
    return `Register "${repoRel}" in root package.json scripts["test:qualification:harness"] (wired in .github/workflows/ci.yml jobs.platform) or scripts["test:workers"] (wired in both scripts.test and scripts["test:unit"]).`;
  }
  if (repoRel.startsWith('scripts/release/')) {
    return `Register "${repoRel}" in root package.json scripts["test:release:automation"] (wired via scripts["release:verify:publish"] in .github/workflows/ci.yml) or scripts["test:workers"].`;
  }
  return `Add "${repoRel}" to root package.json scripts["test:workers"] (ensure test:workers is invoked by both scripts.test and scripts["test:unit"]), or wire a dedicated node --test script into both scripts.test and scripts["test:unit"] (or an active failing step in .github/workflows/ci.yml).`;
}

function inspectScriptTests(rootDir, validExceptionPaths) {
  const rootPkg = readJsonIfExists(path.join(rootDir, 'package.json'));
  const scripts = rootPkg?.scripts ?? {};
  const scriptsDir = path.join(rootDir, 'scripts');
  const violations = [];
  const scannedPaths = new Set();
  const coveredWithoutException = new Set();

  if (!statSync(scriptsDir, { throwIfNoEntry: false })?.isDirectory()) {
    return { violations, scannedPaths, coveredWithoutException };
  }

  // Root test chain requires coverage in BOTH scripts.test and scripts["test:unit"].
  const testMatchers = collectActiveNodeTestTargets(scripts, 'test').map(globToRegExp);
  const unitMatchers = collectActiveNodeTestTargets(scripts, 'test:unit').map(globToRegExp);

  // Active CI lanes (excluding test:unit, which is gated above by test && test:unit parity)
  // cover dedicated lanes such as test:qualification:harness and release:verify:publish -> test:release:automation.
  const workflow = readCiWorkflow(rootDir);
  const ciInvocations = collectActiveCiInvocations(workflow);
  const ciTargets = [...ciInvocations.directNodeTestTargets];
  for (const scriptName of ciInvocations.rootScripts) {
    if (scriptName === 'test:unit' || scriptName.startsWith('test:unit:') || scriptName === 'test') continue;
    ciTargets.push(...collectActiveNodeTestTargets(scripts, scriptName));
  }
  const ciMatchers = ciTargets.map(globToRegExp);

  for (const rel of collectTestFiles(scriptsDir)) {
    const repoRel = `scripts/${rel}`;
    scannedPaths.add(repoRel);
    const inRootChain = testMatchers.some((re) => re.test(repoRel))
      && unitMatchers.some((re) => re.test(repoRel));
    const inCiLane = ciMatchers.some((re) => re.test(repoRel));
    if (inRootChain || inCiLane) {
      coveredWithoutException.add(repoRel);
      continue;
    }
    if (validExceptionPaths.has(repoRel)) continue;
    violations.push({
      rule: 'unwired-script-test',
      file: repoRel,
      message: `Uncovered script test ${repoRel} is not wired into both root scripts.test & scripts["test:unit"] or an active failing CI lane in .github/workflows/ci.yml.`,
      remediation: scriptTestRemediation(repoRel),
    });
  }

  return { violations, scannedPaths, coveredWithoutException };
}

export function findUncoveredPluginTests(rootDir, { exceptions, today } = {}) {
  const resolvedRoot = assertRootDirectory(rootDir);
  const todayUtc = resolveTodayUtc(today);
  const { validByPath } = validateExceptions(resolvedRoot, resolveDefaultExceptions(resolvedRoot, exceptions), todayUtc);
  return inspectPluginTests(resolvedRoot, validByPath).violations;
}

export function findUncoveredNativeToolTests(rootDir, { exceptions, today } = {}) {
  const resolvedRoot = assertRootDirectory(rootDir);
  const todayUtc = resolveTodayUtc(today);
  const { validByPath } = validateExceptions(resolvedRoot, resolveDefaultExceptions(resolvedRoot, exceptions), todayUtc);
  return inspectNativeToolTests(resolvedRoot, validByPath).violations;
}

export function findUncoveredScriptTests(rootDir, { exceptions, today } = {}) {
  const resolvedRoot = assertRootDirectory(rootDir);
  const todayUtc = resolveTodayUtc(today);
  const { validByPath } = validateExceptions(resolvedRoot, resolveDefaultExceptions(resolvedRoot, exceptions), todayUtc);
  return inspectScriptTests(resolvedRoot, validByPath).violations;
}

export function checkTestWiring({ root = DEFAULT_ROOT, today, exceptions } = {}) {
  const resolvedRoot = assertRootDirectory(root);
  const todayUtc = resolveTodayUtc(today);

  const { violations: exceptionViolations, validByPath } = validateExceptions(
    resolvedRoot,
    resolveDefaultExceptions(resolvedRoot, exceptions),
    todayUtc,
  );
  const rootPackageViolations = findMissingRootTestPackages(resolvedRoot);
  const staticCheckViolations = findMissingStaticChecks(resolvedRoot);
  const ciStaticViolations = findMissingCiStaticCheck(resolvedRoot);
  const ciQualificationViolations = findMissingCiQualificationHarness(resolvedRoot);
  const ciNode24UnitViolations = findMissingCiNode24UnitCoverage(resolvedRoot);

  const pluginReport = inspectPluginTests(resolvedRoot, validByPath);
  const nativeToolReport = inspectNativeToolTests(resolvedRoot, validByPath);
  const scriptReport = inspectScriptTests(resolvedRoot, validByPath);

  const coveredWithoutException = new Set([
    ...pluginReport.coveredWithoutException,
    ...nativeToolReport.coveredWithoutException,
    ...scriptReport.coveredWithoutException,
  ]);
  const scannedPaths = new Set([
    ...pluginReport.scannedPaths,
    ...nativeToolReport.scannedPaths,
    ...scriptReport.scannedPaths,
  ]);

  const staleExceptionViolations = [];
  for (const excPath of validByPath.keys()) {
    if (coveredWithoutException.has(excPath)) {
      staleExceptionViolations.push({
        rule: 'stale-exception',
        file: excPath,
        message: `Stale test wiring exception "${excPath}": file is already wired into test coverage.`,
        remediation: `Remove "${excPath}" from TEST_WIRING_EXCEPTIONS in scripts/check-test-wiring.mjs.`,
      });
    } else if (!scannedPaths.has(excPath)) {
      staleExceptionViolations.push({
        rule: 'stale-exception',
        file: excPath,
        message: `Stale test wiring exception "${excPath}": file is not matched by any unwired test rule.`,
        remediation: `Remove "${excPath}" from TEST_WIRING_EXCEPTIONS in scripts/check-test-wiring.mjs.`,
      });
    }
  }

  const packagesDir = path.join(resolvedRoot, 'packages');
  const packagesChecked = statSync(packagesDir, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(packagesDir, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory() && existsSync(path.join(packagesDir, entry.name, 'package.json'))).length
    : 0;

  return {
    violations: [
      ...exceptionViolations,
      ...staleExceptionViolations,
      ...rootPackageViolations,
      ...staticCheckViolations,
      ...ciStaticViolations,
      ...ciQualificationViolations,
      ...ciNode24UnitViolations,
      ...pluginReport.violations,
      ...nativeToolReport.violations,
      ...scriptReport.violations,
    ],
    stats: {
      packagesChecked,
      pluginTestsChecked: pluginReport.scannedPaths.size,
      scriptTestsChecked: scriptReport.scannedPaths.size,
      nativeToolTestsChecked: nativeToolReport.scannedPaths.size,
    },
  };
}

export function formatViolation(violation) {
  return `${violation.file} [${violation.rule}] ${violation.message}\n  Fix: ${violation.remediation}`;
}

function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: 'boolean' },
      root: { type: 'string' },
      today: { type: 'string' },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write([
      USAGE,
      'Checks root package tests, check:static wiring, ci.yml static/qualification lanes, and plugin/native-tools/scripts test coverage.',
      'The deadline is inclusive. --today overrides AW_GUARD_TODAY, which defaults to the current UTC date.',
      EXCEPTION_GUIDE,
    ].join('\n') + '\n');
    return;
  }

  if (values.root !== undefined && values.root.trim() === '') {
    throw new RangeError(`Invalid --root "${values.root}". Expected an existing directory.`);
  }
  const root = values.root !== undefined ? path.resolve(values.root) : DEFAULT_ROOT;
  const result = checkTestWiring({ root, today: values.today });

  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      process.stderr.write(`${formatViolation(violation)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  const { packagesChecked, pluginTestsChecked, scriptTestsChecked, nativeToolTestsChecked } = result.stats;
  process.stdout.write(
    `Checked test wiring (${packagesChecked} packages, ${pluginTestsChecked} plugin tests, ${scriptTestsChecked} script tests, ${nativeToolTestsChecked} native-tool tests, check:static, ci.yml).\n`,
  );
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
