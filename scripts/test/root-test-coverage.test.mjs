import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function stripQuotes(token) {
  return token.replace(/^(['"])(.*)\1$/u, '$2');
}

function parsePnpmInvocations(scriptCommand) {
  const targeted = new Map();
  const recursive = new Set();

  for (const segment of scriptCommand.split(/&&|;/u)) {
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
    }
  }

  return { targeted, recursive };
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

  for (const segment of scriptCommand.split(/&&|;/u)) {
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

function collectPluginTestFiles(rootDir, currentDir = rootDir) {
  const files = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (EXCLUDED_SCAN_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectPluginTestFiles(rootDir, fullPath));
    } else if (entry.isFile() && PLUGIN_TEST_FILE_RE.test(entry.name)) {
      files.push(path.relative(rootDir, fullPath).split(path.sep).join('/'));
    }
  }
  return files;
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

    for (const pluginRel of collectPluginTestFiles(pluginDir)) {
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

test('every plugin test file is declared in plugin.json or wired into root test:workers', () => {
  const violations = findUncoveredPluginTests(repoRoot);
  assert.deepEqual(violations, [], violations.join('\n'));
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
