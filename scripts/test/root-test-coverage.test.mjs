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

test('root package.json test and test:unit include every testable workspace package', () => {
  const violations = findMissingRootTestPackages(repoRoot);
  assert.deepEqual(violations, [], violations.join('\n'));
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
