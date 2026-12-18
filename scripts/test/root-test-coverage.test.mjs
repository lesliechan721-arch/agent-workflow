import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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
  const rawSegments = stripShellComments(scriptCommand).trim().match(
    /&&|\|\||[;\n]|(?:\\.|"(?:\\.|[^"\\])*"|'[^']*'|[^"'\\&;|\n]|&(?!&)|\|(?!\|))+/gu,
  ) ?? [];
  const active = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const segment = rawSegments[i];
    if (segment === '&&' || segment === '||' || segment === ';' || segment === '\n') continue;
    const next = rawSegments[i + 1];
    if (next === '||' || next === ';' || next === '\n') continue;
    active.push(segment);
  }
  return active;
}

function parsePnpmInvocations(scriptCommand) {
  const targeted = new Map();
  const recursive = new Set();
  const root = new Set();

  // Keep shell separators inside quoted arguments from becoming command boundaries.
  for (const segment of splitActiveShellSegments(scriptCommand)) {
    const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/gu)?.map(stripQuotes) ?? [];
    if (tokens[0] !== 'pnpm') continue;

    let filter = null;
    let isRecursive = false;
    let index = 1;
    while (index < tokens.length) {
      const token = tokens[index];
      if (token === '--filter' || token === '-F') {
        filter = tokens[index + 1] ?? null;
        index += 2;
      } else if (token.startsWith('--filter=')) {
        filter = stripQuotes(token.slice('--filter='.length));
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

    if (filter) {
      if (!targeted.has(filter)) targeted.set(filter, new Set());
      targeted.get(filter).add(invokedScript);
    } else if (isRecursive) {
      recursive.add(invokedScript);
    } else if (tokens.length === index + 1) {
      root.add(invokedScript);
    }
  }

  return { targeted, recursive, root };
}

function findMissingRootTestPackages(rootDir) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const rootTest = parsePnpmInvocations(rootPkg.scripts?.test ?? '');
  const rootUnit = parsePnpmInvocations(rootPkg.scripts?.['test:unit'] ?? '');
  const packagesDir = path.join(rootDir, 'packages');
  const violations = [];

  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const pkgJsonPath = path.join(packagesDir, entry.name, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;

    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    const hasTest = typeof pkg.scripts?.test === 'string' && pkg.scripts.test.trim().length > 0;
    const hasUnit = typeof pkg.scripts?.['test:unit'] === 'string' && pkg.scripts['test:unit'].trim().length > 0;
    if (!hasTest && !hasUnit) continue;

    const pkgName = pkg.name;
    const relDir = `packages/${entry.name}`;
    const testScripts = rootTest.targeted.get(pkgName);
    const unitScripts = rootUnit.targeted.get(pkgName);

    if (hasTest && !rootTest.recursive.has('test') && !testScripts?.has('test')) {
      violations.push(
        `Root package.json scripts.test omits ${pkgName} (${relDir}). Add "pnpm --filter ${pkgName} test" to scripts.test (or switch to "pnpm -r --if-present test").`,
      );
    }

    if (hasUnit) {
      const covered = rootUnit.recursive.has('test:unit')
        || rootUnit.recursive.has('test')
        || unitScripts?.has('test:unit')
        || unitScripts?.has('test');
      if (!covered) {
        violations.push(
          `Root package.json scripts["test:unit"] omits ${pkgName} (${relDir}). Add "pnpm --filter ${pkgName} test:unit" to scripts["test:unit"].`,
        );
      }
    } else if (hasTest) {
      const covered = rootUnit.recursive.has('test') || unitScripts?.has('test');
      if (!covered) {
        violations.push(
          `Root package.json scripts["test:unit"] omits ${pkgName} (${relDir}, defines scripts.test without scripts["test:unit"]). Add "pnpm --filter ${pkgName} test" to scripts["test:unit"].`,
        );
      }
    }
  }

  return violations;
}

function findMissingStaticChecks(rootDir) {
  const { scripts = {} } = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const aggregate = scripts['check:static'];
  const requiredChecks = Object.keys(scripts).filter((name) => name.startsWith('check:') && name !== 'check:static');
  if (typeof aggregate !== 'string' || !aggregate.trim()) {
    return ['Root package.json is missing scripts["check:static"]. Add it and explicitly invoke every check:* script with pnpm.'];
  }

  const violations = [];
  const invoked = new Set();
  if (/[\r\n]/u.test(aggregate)) {
    violations.push('Root package.json scripts["check:static"] must chain direct "pnpm check:*" commands with "&&" only (newlines are not allowed).');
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
      if (!match) {
        violations.push(`Root package.json scripts["check:static"] must chain direct "pnpm check:*" commands with "&&" only (invalid segment: ${segment || '<empty>'}).`);
        continue;
      }
      invoked.add(match[1]);
    }
  }

  for (const name of requiredChecks) {
    if (!invoked.has(name)) {
      violations.push(`Root package.json scripts["check:static"] omits ${name}. Add "pnpm ${name}" to scripts["check:static"].`);
    }
  }
  return violations;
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

function findMissingCiStaticCheck(rootDir) {
  const workflow = parse(fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8'));
  const linuxTests = workflow?.jobs?.['linux-tests'];
  const matrix = linuxTests?.strategy?.matrix;
  const activeUnitCombos = expandActiveMatrixCombinations(matrix).filter((combo) => String(combo.suite) === 'unit');
  const declaredNodes = Array.isArray(matrix?.node) ? matrix.node : [];
  const allNodesHaveActiveUnit = activeUnitCombos.length > 0
    && declaredNodes.every((node) => activeUnitCombos.some((combo) => String(combo.node) === String(node)));
  const jobFailsOnError = isFailingStepAllowed(linuxTests?.['continue-on-error']);
  const hasFailingUnitStaticStep = Array.isArray(linuxTests?.steps) && linuxTests.steps.some((step) =>
    /^pnpm[ \t]+(?:run[ \t]+)?check:static$/u.test(String(step.run ?? '').trim())
      && /^matrix\.suite\s*==\s*'unit'$/u.test(String(step.if ?? '').trim().replace(/^\$\{\{\s*|\s*\}\}$/gu, ''))
      && isFailingStepAllowed(step['continue-on-error']));
  return allNodesHaveActiveUnit && jobFailsOnError && hasFailingUnitStaticStep
    ? []
    : [".github/workflows/ci.yml jobs.linux-tests does not run check:static in its unit lane. Add `run: pnpm check:static` with `if: matrix.suite == 'unit'` (without excluding unit jobs or setting `continue-on-error: true`)."];
}

const PLUGIN_TEST_FILE_RE = /\.test\.(?:mjs|cjs|js|ts)$/u;
const EXCLUDED_SCAN_DIRS = new Set(['node_modules', '.git']);

// Explicit exceptions for plugin test files that cannot run inside plugin:test or test:workers.
// Every exception must document its reason, removal condition, and approval right beside the path.
const PLUGIN_TEST_COVERAGE_EXCEPTIONS = new Map([
  [
    'plugins/agent-skill-toolkit/tooling/isolation.test.mjs',
    {
      reason: 'Requires macOS /usr/bin/sandbox-exec outside nested sandboxes; runs via plugins/agent-skill-toolkit/tooling/package.json#test:isolated.',
      removalCondition: 'Remove once macOS CI runs an unnested sandbox-exec qualification lane.',
      approvedBy: 'dev-retro B-20261209-5 (2026-12-09)',
    },
  ],
]);

function normalizeRelPath(value) {
  return value.replaceAll('\\', '/').replace(/^\.\//u, '');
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
    '--import',
    '--loader',
    '--require',
    '-r',
    '--test-concurrency',
    '--test-name-pattern',
    '--test-reporter',
    '--test-reporter-destination',
    '--test-shard',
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
  const files = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (EXCLUDED_SCAN_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTestFiles(rootDir, fullPath));
    } else if (entry.isFile() && PLUGIN_TEST_FILE_RE.test(entry.name)) {
      files.push(path.relative(rootDir, fullPath).split(path.sep).join('/'));
    }
  }
  return files;
}

function findUncoveredNativeToolTests(rootDir) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const scripts = rootPkg.scripts ?? {};
  const nativeToolsDir = path.join(rootDir, 'native-tools');
  if (!fs.existsSync(nativeToolsDir)) return [];

  const testMatchers = collectActiveNodeTestTargets(scripts, 'test').map(globToRegExp);
  const unitMatchers = collectActiveNodeTestTargets(scripts, 'test:unit').map(globToRegExp);
  const violations = [];

  for (const rel of collectTestFiles(nativeToolsDir)) {
    const repoRel = `native-tools/${rel}`;
    const inTest = testMatchers.some((re) => re.test(repoRel));
    const inUnit = unitMatchers.some((re) => re.test(repoRel));
    if (inTest && inUnit) continue;
    const missing = [!inTest && 'scripts.test', !inUnit && 'scripts["test:unit"]'].filter(Boolean).join(' and ');
    violations.push(
      `Uncovered native tool test ${repoRel} (missing from ${missing}). Add "${repoRel}" to root package.json scripts["test:workers"] (or invoke a node --test script covering it from both scripts.test and scripts["test:unit"]).`,
    );
  }

  return violations;
}

function findUncoveredPluginTests(rootDir, exceptions = PLUGIN_TEST_COVERAGE_EXCEPTIONS) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const workerTestMatchers = parseNodeTestTargets(rootPkg.scripts?.['test:workers'] ?? '').map(globToRegExp);
  const violations = [];

  for (const exceptionRel of exceptions.keys()) {
    const fullPath = path.join(rootDir, ...normalizeRelPath(exceptionRel).split('/'));
    if (!fs.existsSync(fullPath)) {
      violations.push(
        `Stale plugin test coverage exception "${exceptionRel}": file does not exist. Remove it from PLUGIN_TEST_COVERAGE_EXCEPTIONS in scripts/test/root-test-coverage.test.mjs.`,
      );
    }
  }

  const pluginsDir = path.join(rootDir, 'plugins');
  if (!fs.existsSync(pluginsDir)) return violations;

  for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const pluginName = entry.name;
    const pluginDir = path.join(pluginsDir, pluginName);
    const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    const declaredGlobs = fs.existsSync(manifestPath)
      ? (JSON.parse(fs.readFileSync(manifestPath, 'utf8')).scripts?.tests?.node ?? [])
      : [];
    const declaredMatchers = Array.isArray(declaredGlobs)
      ? declaredGlobs.filter((item) => typeof item === 'string').map(globToRegExp)
      : [];

    for (const pluginRel of collectTestFiles(pluginDir)) {
      const repoRel = `plugins/${pluginName}/${pluginRel}`;
      if (exceptions.has(repoRel)) continue;
      if (declaredMatchers.some((re) => re.test(pluginRel))) continue;
      if (workerTestMatchers.some((re) => re.test(repoRel))) continue;
      violations.push(
        `Uncovered plugin test ${repoRel}. Register "./${pluginRel}" in plugins/${pluginName}/.agents-plugin/plugin.json scripts.tests.node (preferred; read AW_PLUGIN_CONTEXT.sourceRoot if accessing evals/), or add "${repoRel}" to root package.json scripts["test:workers"] if it is a source-only host test.`,
      );
    }
  }

  return violations;
}

test('root package.json test and test:unit include every testable workspace package', () => {
  const violations = findMissingRootTestPackages(repoRoot);
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('root check:static explicitly invokes every check script', () => {
  const violations = findMissingStaticChecks(repoRoot);
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('the linux-tests unit lane runs the root check:static script', () => {
  const violations = findMissingCiStaticCheck(repoRoot);
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('static check guards report how to wire an omitted check, reject non-&& chaining, and enforce active failing unit CI steps', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-static-check-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    scripts: {
      'check:static': 'pnpm run check:dummy-extra && echo "hint && pnpm check:dummy && hint"',
      'check:dummy-extra': 'echo ok',
      'check:dummy': 'echo ok',
    },
  }));
  const workflowsDir = path.join(root, '.github', 'workflows');
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.writeFileSync(path.join(workflowsDir, 'ci.yml'), `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
    steps:
      - if: matrix.suite == 'unit'
        run: echo "pnpm check:static"
      - if: matrix.suite == 'integration'
        run: pnpm check:static
`);

  const missingChecks = findMissingStaticChecks(root);
  assert.ok(missingChecks.some((msg) => /Add "pnpm check:dummy" to scripts\["check:static"\]/u.test(msg)), missingChecks.join('\n'));
  assert.ok(missingChecks.some((msg) => /must chain direct "pnpm check:\*" commands with "&&" only/u.test(msg)), missingChecks.join('\n'));

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    scripts: {
      'check:static': 'pnpm check:a ; pnpm check:b',
      'check:a': 'exit 9',
      'check:b': 'echo ok',
    },
  }));
  const semicolonViolations = findMissingStaticChecks(root);
  assert.ok(semicolonViolations.some((msg) => /must chain direct "pnpm check:\*" commands with "&&" only/u.test(msg)), semicolonViolations.join('\n'));

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    scripts: {
      'check:static': 'pnpm check:a # && pnpm check:b',
      'check:a': 'echo ok',
      'check:b': 'echo ok',
    },
  }));
  const commentViolations = findMissingStaticChecks(root);
  assert.ok(commentViolations.some((msg) => /must chain direct "pnpm check:\*" commands with "&&" only/u.test(msg)), commentViolations.join('\n'));

  const missingCiCheck = findMissingCiStaticCheck(root);
  assert.equal(missingCiCheck.length, 1, missingCiCheck.join('\n'));
  assert.match(missingCiCheck[0], /Add `run: pnpm check:static` with `if: matrix\.suite == 'unit'`/u);

  fs.writeFileSync(path.join(workflowsDir, 'ci.yml'), `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
        exclude:
          - suite: unit
    steps:
      - if: matrix.suite == 'unit'
        run: pnpm check:static
`);
  const excludedUnitViolations = findMissingCiStaticCheck(root);
  assert.equal(excludedUnitViolations.length, 1, excludedUnitViolations.join('\n'));

  fs.writeFileSync(path.join(workflowsDir, 'ci.yml'), `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
    steps:
      - if: matrix.suite == 'unit'
        run: pnpm check:static
        continue-on-error: true
`);
  const continueOnErrorViolations = findMissingCiStaticCheck(root);
  assert.equal(continueOnErrorViolations.length, 1, continueOnErrorViolations.join('\n'));
});

test('every plugin test file is declared in plugin.json or wired into root test:workers', () => {
  const violations = findUncoveredPluginTests(repoRoot);
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('every native-tools JS/TS test file is covered by root test and test:unit', () => {
  const violations = findUncoveredNativeToolTests(repoRoot);
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('native tool test coverage guard flags unwired, unit-omitted, and swallowed tests while ignoring Go tests', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-native-test-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const writeFile = (relPath, content) => {
    const target = path.join(root, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };

  writeFile('native-tools/windows-job/helper.test.mjs', '');
  writeFile('native-tools/windows-job/unwired.test.mjs', '');
  writeFile('native-tools/windows-job/job-helper/main_test.go', 'package main\n');

  writeFile('package.json', JSON.stringify({
    name: 'fixture',
    scripts: {
      test: 'pnpm test:workers',
      'test:unit': 'pnpm test:workers || true # && pnpm native:windows-job:test',
      'test:workers': 'node --test --test-concurrency=1 native-tools/windows-job/helper.test.mjs',
      'native:windows-job:test': 'node --test native-tools/windows-job/*.test.mjs',
    },
  }));

  const violations = findUncoveredNativeToolTests(root);
  assert.equal(violations.length, 2, violations.join('\n'));
  assert.match(violations[0], /Uncovered native tool test native-tools\/windows-job\/helper\.test\.mjs \(missing from scripts\["test:unit"\]\)/u);
  assert.match(violations[1], /Uncovered native tool test native-tools\/windows-job\/unwired\.test\.mjs \(missing from scripts\.test and scripts\["test:unit"\]\)/u);

  writeFile('package.json', JSON.stringify({
    name: 'fixture',
    scripts: {
      test: 'pnpm test:workers ; echo swallowed',
      'test:unit': 'pnpm test:workers',
      'test:workers': 'node --test --test-concurrency=1 native-tools/windows-job/helper.test.mjs native-tools/windows-job/unwired.test.mjs',
    },
  }));
  const semicolonViolations = findUncoveredNativeToolTests(root);
  assert.equal(semicolonViolations.length, 2, semicolonViolations.join('\n'));
  assert.match(semicolonViolations[0], /missing from scripts\.test\)/u);

  writeFile('package.json', JSON.stringify({
    name: 'fixture',
    scripts: {
      test: 'pnpm test:workers',
      'test:unit': 'pnpm test:workers',
      'test:workers': 'node --test --test-concurrency=1 native-tools/windows-job/helper.test.mjs native-tools/windows-job/unwired.test.mjs',
    },
  }));
  assert.deepEqual(findUncoveredNativeToolTests(root), []);
});

test('plugin test coverage guard flags unregistered plugin tests and stale exceptions', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-plugin-test-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture',
    scripts: {
      'test:workers': 'node --test --test-concurrency=1 plugins/host-only/scripts/fixture.test.mjs',
    },
  }));

  const writeFile = (relPath, content) => {
    const target = path.join(root, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };

  writeFile('plugins/declared/.agents-plugin/plugin.json', JSON.stringify({
    name: 'declared',
    scripts: { tests: { node: ['./scripts/*.test.mjs'] } },
  }));
  writeFile('plugins/declared/scripts/ok.test.mjs', '');
  writeFile('plugins/declared/skills/demo/evals/orphan.test.mjs', '');
  writeFile('plugins/host-only/.agents-plugin/plugin.json', JSON.stringify({ name: 'host-only' }));
  writeFile('plugins/host-only/scripts/fixture.test.mjs', '');
  writeFile('plugins/excepted/tooling/manual.test.mjs', '');

  const exceptions = new Map([
    ['plugins/excepted/tooling/manual.test.mjs', { reason: 'manual', removalCondition: 'ci', approvedBy: 'test' }],
    ['plugins/excepted/tooling/deleted.test.mjs', { reason: 'stale', removalCondition: 'ci', approvedBy: 'test' }],
  ]);

  const violations = findUncoveredPluginTests(root, exceptions);
  assert.equal(violations.length, 2, violations.join('\n'));
  assert.match(violations[0], /Stale plugin test coverage exception "plugins\/excepted\/tooling\/deleted\.test\.mjs"/);
  assert.match(violations[1], /Uncovered plugin test plugins\/declared\/skills\/demo\/evals\/orphan\.test\.mjs/);
  assert.match(violations[1], /scripts\.tests\.node/);
  assert.match(violations[1], /scripts\["test:workers"\]/);
});

test('guard flags omitted packages without prefix false positives and skips binary-only packages', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-root-test-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture',
    scripts: {
      test: 'pnpm --filter @scope/aw test && pnpm --filter=@scope/native run test',
      'test:unit': 'pnpm --filter @scope/aw test:unit && pnpm --filter @scope/native test',
    },
  }));

  const writePkg = (dir, data) => {
    const pkgDir = path.join(root, 'packages', dir);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(data));
  };

  writePkg('aw', { name: '@scope/aw', scripts: { test: 'echo ok', 'test:unit': 'echo ok' } });
  writePkg('aw-web', { name: '@scope/aw-web', scripts: { test: 'echo ok', 'test:unit': 'echo ok' } });
  writePkg('native', { name: '@scope/native', scripts: { test: 'echo ok' } });
  writePkg('win32-bin', { name: '@scope/win32-bin' });

  const violations = findMissingRootTestPackages(root);
  assert.equal(violations.length, 2, violations.join('\n'));
  assert.match(violations[0], /pnpm --filter @scope\/aw-web test/);
  assert.match(violations[1], /pnpm --filter @scope\/aw-web test:unit/);
});

test('guard accepts recursive pnpm test scripts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-root-test-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture',
    scripts: {
      test: 'pnpm -r --if-present test',
      'test:unit': 'pnpm --recursive --if-present test:unit',
    },
  }));
  const pkgDir = path.join(root, 'packages', 'web');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@scope/web',
    scripts: { test: 'echo ok', 'test:unit': 'echo ok' },
  }));

  assert.deepEqual(findMissingRootTestPackages(root), []);
});
