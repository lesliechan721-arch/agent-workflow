import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkTestWiring,
  findMissingCiNode24UnitCoverage,
  findMissingCiQualificationHarness,
  findMissingCiStaticCheck,
  findMissingRootTestPackages,
  findMissingStaticChecks,
  findUncoveredNativeToolTests,
  findUncoveredPluginTests,
  findUncoveredScriptTests,
  TEST_WIRING_EXCEPTIONS,
} from './check-test-wiring.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkerScript = path.join(repoRoot, 'scripts', 'check-test-wiring.mjs');

function makeFixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-test-wiring-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return root;
}

function writeFixtureFiles(root, files) {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
}

function runChecker(args = [], envToday) {
  const env = { ...process.env };
  if (envToday === undefined) delete env.AW_GUARD_TODAY;
  else env.AW_GUARD_TODAY = envToday;
  return spawnSync(process.execPath, [checkerScript, ...args], { env, encoding: 'utf8' });
}

function minimalValidCiYaml() {
  return `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
    steps:
      - if: matrix.suite == 'unit'
        run: pnpm test:unit
      - if: matrix.suite == 'unit' && matrix.node == '24'
        run: pnpm test:qualification:harness
      - if: matrix.suite == 'unit'
        run: pnpm check:static
  release-delivery:
    steps:
      - run: pnpm release:verify:publish
`;
}

// ---------------------------------------------------------------------------
// Double-lock assertions against the REAL repository root.
// Keeping these direct assertions inside test:workers prevents silent guard
// bypass if check:test-wiring is removed from check:static or check:static is
// removed from ci.yml.
// ---------------------------------------------------------------------------

test('current repository passes full checkTestWiring guard with zero violations', () => {
  const result = checkTestWiring({ root: repoRoot });
  assert.deepEqual(
    result.violations,
    [],
    result.violations.map((v) => `${v.file} [${v.rule}] ${v.message}\n  Fix: ${v.remediation}`).join('\n'),
  );
  assert.ok(result.stats.packagesChecked >= 4);
  assert.ok(result.stats.pluginTestsChecked > 10);
  assert.ok(result.stats.scriptTestsChecked > 20);
  assert.ok(result.stats.nativeToolTestsChecked >= 1);
  assert.ok(Array.isArray(TEST_WIRING_EXCEPTIONS));
});

test('current repository root package.json test and test:unit include every testable workspace package', () => {
  const violations = findMissingRootTestPackages(repoRoot);
  assert.deepEqual(violations, []);
});

test('current repository check:static explicitly invokes every check:* script including check:test-wiring', () => {
  const violations = findMissingStaticChecks(repoRoot);
  assert.deepEqual(violations, []);
});

test('current repository ci.yml runs check:static on all unit lanes, test:qualification:harness and all package unit tests on Linux Node 24', () => {
  assert.deepEqual(findMissingCiStaticCheck(repoRoot), []);
  assert.deepEqual(findMissingCiQualificationHarness(repoRoot), []);
  assert.deepEqual(findMissingCiNode24UnitCoverage(repoRoot), []);
});

test('current repository plugin, native-tools, and scripts test files are all wired', () => {
  assert.deepEqual(findUncoveredPluginTests(repoRoot), []);
  assert.deepEqual(findUncoveredNativeToolTests(repoRoot), []);
  assert.deepEqual(findUncoveredScriptTests(repoRoot), []);
});

// ---------------------------------------------------------------------------
// Rule 1: missing-root-package-test
// ---------------------------------------------------------------------------

test('missing-root-package-test flags omitted packages without prefix false positives and skips binary-only packages', (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm --filter @scope/aw test && pnpm --filter=@scope/native run test',
        'test:unit': 'pnpm --filter @scope/aw test:unit && pnpm --filter @scope/native test',
      },
    }),
    'packages/aw/package.json': JSON.stringify({
      name: '@scope/aw',
      scripts: { test: 'echo ok', 'test:unit': 'echo ok' },
    }),
    'packages/aw-web/package.json': JSON.stringify({
      name: '@scope/aw-web',
      scripts: { test: 'echo ok', 'test:unit': 'echo ok' },
    }),
    'packages/native/package.json': JSON.stringify({
      name: '@scope/native',
      scripts: { test: 'echo ok' },
    }),
    'packages/win32-bin/package.json': JSON.stringify({
      name: '@scope/win32-bin',
    }),
  });

  const violations = findMissingRootTestPackages(root);
  assert.equal(violations.length, 2);
  assert.deepEqual(violations.map((v) => v.rule), ['missing-root-package-test', 'missing-root-package-test']);
  assert.match(violations[0].remediation, /pnpm --filter @scope\/aw-web test/u);
  assert.match(violations[1].remediation, /pnpm --filter @scope\/aw-web test:unit/u);
});

test('missing-root-package-test accepts recursive pnpm test scripts', (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm -r --if-present test',
        'test:unit': 'pnpm --recursive --if-present test:unit',
      },
    }),
    'packages/web/package.json': JSON.stringify({
      name: '@scope/web',
      scripts: { test: 'echo ok', 'test:unit': 'echo ok' },
    }),
  });

  assert.deepEqual(findMissingRootTestPackages(root), []);
});

// ---------------------------------------------------------------------------
// Rule 2: missing-static-check-wire
// ---------------------------------------------------------------------------

test('missing-static-check-wire reports omitted checks, rejects non-&& chaining, and enforces check:test-wiring self-wire', (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      scripts: {
        'check:static': 'pnpm run check:dummy-extra && echo "hint && pnpm check:dummy && hint"',
        'check:dummy-extra': 'echo ok',
        'check:dummy': 'echo ok',
      },
    }),
  });

  const missingChecks = findMissingStaticChecks(root);
  assert.ok(missingChecks.every((v) => v.rule === 'missing-static-check-wire'));
  assert.ok(missingChecks.some((v) => /Add "pnpm check:dummy" to scripts\["check:static"\]/u.test(v.remediation)));
  assert.ok(missingChecks.some((v) => /must chain direct "pnpm check:\*" commands with "&&" only/u.test(v.message)));

  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      scripts: {
        'check:static': 'pnpm check:a ; pnpm check:b',
        'check:a': 'exit 9',
        'check:b': 'echo ok',
      },
    }),
  });
  const semicolonViolations = findMissingStaticChecks(root);
  assert.ok(semicolonViolations.some((v) => v.rule === 'missing-static-check-wire' && /must chain direct "pnpm check:\*"/u.test(v.message)));

  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      scripts: {
        'check:static': 'pnpm check:a # && pnpm check:b',
        'check:a': 'echo ok',
        'check:b': 'echo ok',
      },
    }),
  });
  const commentViolations = findMissingStaticChecks(root);
  assert.ok(commentViolations.some((v) => v.rule === 'missing-static-check-wire' && /must chain direct "pnpm check:\*"/u.test(v.message)));

  // When scripts/check-test-wiring.mjs exists, removing check:test-wiring completely or hollowing it out fails.
  writeFixtureFiles(root, {
    'scripts/check-test-wiring.mjs': '// present\n',
    'package.json': JSON.stringify({
      scripts: {
        'check:a': 'echo ok',
        'check:static': 'pnpm check:a',
      },
    }),
  });
  const omittedSelf = findMissingStaticChecks(root);
  assert.ok(omittedSelf.some((v) => v.rule === 'missing-static-check-wire' && /check:test-wiring/u.test(v.message)));

  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      scripts: {
        'check:a': 'echo ok',
        'check:test-wiring': 'echo bypassed',
        'check:static': 'pnpm check:a && pnpm check:test-wiring',
      },
    }),
  });
  const hollowedSelf = findMissingStaticChecks(root);
  assert.ok(hollowedSelf.some((v) => v.rule === 'missing-static-check-wire' && /scripts\/check-test-wiring\.mjs/u.test(v.remediation)));

  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      scripts: {
        'check:a': 'echo ok',
        'check:test-wiring': 'node scripts/check-test-wiring.mjs',
        'check:static': 'pnpm check:a && pnpm check:test-wiring',
      },
    }),
  });
  assert.deepEqual(findMissingStaticChecks(root), []);

  // Any newly added scripts/check-*.mjs file on disk must also be declared and wired.
  writeFixtureFiles(root, {
    'scripts/check-new-guard.mjs': '// new guard\n',
    'scripts/check-new-guard.test.mjs': '// test file should not be treated as a guard entry\n',
  });
  const unwiredOnDisk = findMissingStaticChecks(root);
  assert.ok(unwiredOnDisk.some((v) => v.rule === 'missing-static-check-wire' && /scripts\/check-new-guard\.mjs/u.test(v.message)));
  assert.ok(unwiredOnDisk.some((v) => v.rule === 'missing-static-check-wire' && /omits check:new-guard/u.test(v.message)));

  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      scripts: {
        'check:a': 'echo ok',
        'check:new-guard': 'node scripts/check-new-guard.mjs --help',
        'check:test-wiring': 'node scripts/check-test-wiring.mjs',
        'check:static': 'pnpm check:a && pnpm check:new-guard && pnpm check:test-wiring',
      },
    }),
  });
  const bypassedOnDisk = findMissingStaticChecks(root);
  assert.equal(bypassedOnDisk.length, 1);
  assert.match(bypassedOnDisk[0].message, /scripts\/check-new-guard\.mjs/u);

  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      scripts: {
        'check:a': 'echo ok',
        'check:new-guard': 'node scripts/check-new-guard.mjs',
        'check:test-wiring': 'node scripts/check-test-wiring.mjs',
        'check:static': 'pnpm check:a && pnpm check:new-guard && pnpm check:test-wiring',
      },
    }),
  });
  assert.deepEqual(findMissingStaticChecks(root), []);
});

// ---------------------------------------------------------------------------
// Rules 3 & 4: missing-ci-static-check and missing-ci-qualification-harness
// ---------------------------------------------------------------------------

test('missing-ci-static-check rejects wrong suite, excluded unit matrix, and continue-on-error', (t) => {
  const root = makeFixture(t, {
    '.github/workflows/ci.yml': `jobs:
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
`,
  });

  const missingCiCheck = findMissingCiStaticCheck(root);
  assert.equal(missingCiCheck.length, 1);
  assert.equal(missingCiCheck[0].rule, 'missing-ci-static-check');
  assert.equal(missingCiCheck[0].file, '.github/workflows/ci.yml');
  assert.match(missingCiCheck[0].remediation, /run: pnpm check:static/u);

  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
        exclude:
          - node: '22'
            suite: unit
    steps:
      - if: matrix.suite == 'unit'
        run: pnpm check:static
`,
  });
  assert.equal(findMissingCiStaticCheck(root).length, 1);

  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
    steps:
      - if: matrix.suite == 'unit'
        run: pnpm check:static
        continue-on-error: true
`,
  });
  assert.equal(findMissingCiStaticCheck(root).length, 1);

  for (const [label, onBlock] of [
    ['pull_request paths-ignore', "on:\n  pull_request:\n    paths-ignore:\n      - 'scripts/**'\n  push:\n    branches: [main]"],
    ['pull_request paths', "on:\n  pull_request:\n    paths:\n      - 'packages/**'\n  push:\n    branches: [main]"],
    ['push paths-ignore', "on:\n  pull_request:\n  push:\n    branches: [main]\n    paths-ignore:\n      - 'docs/**'"],
  ]) {
    writeFixtureFiles(root, {
      '.github/workflows/ci.yml': `${onBlock}\n${minimalValidCiYaml()}`,
    });
    const pathFiltered = findMissingCiStaticCheck(root);
    assert.equal(pathFiltered.length, 1, `expected violation for ${label}`);
    assert.equal(pathFiltered[0].rule, 'missing-ci-static-check');
    assert.match(pathFiltered[0].message, /paths\/paths-ignore/u);
  }
});

test('missing-ci-qualification-harness enforces active Node 24 unit step without continue-on-error', (t) => {
  const root = makeFixture(t, {
    '.github/workflows/ci.yml': minimalValidCiYaml(),
  });
  assert.deepEqual(findMissingCiQualificationHarness(root), []);

  // Reversed condition order and suite-wide unit condition are also valid.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
    steps:
      - if: matrix.node == '24' && matrix.suite == 'unit'
        run: pnpm run test:qualification:harness
`,
  });
  assert.deepEqual(findMissingCiQualificationHarness(root), []);

  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
    steps:
      - if: matrix.suite == 'unit'
        run: pnpm test:qualification:harness
`,
  });
  assert.deepEqual(findMissingCiQualificationHarness(root), []);

  // Wrong node (22 only) fails.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
    steps:
      - if: matrix.suite == 'unit' && matrix.node == '22'
        run: pnpm test:qualification:harness
`,
  });
  const wrongNode = findMissingCiQualificationHarness(root);
  assert.equal(wrongNode.length, 1);
  assert.equal(wrongNode[0].rule, 'missing-ci-qualification-harness');

  // Excluded Node 24 unit fails.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
        exclude:
          - node: '24'
            suite: unit
    steps:
      - if: matrix.suite == 'unit' && matrix.node == '24'
        run: pnpm test:qualification:harness
`,
  });
  assert.equal(findMissingCiQualificationHarness(root).length, 1);

  // continue-on-error: true fails.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit, integration]
    steps:
      - if: matrix.suite == 'unit' && matrix.node == '24'
        run: pnpm test:qualification:harness
        continue-on-error: true
`,
  });
  assert.equal(findMissingCiQualificationHarness(root).length, 1);

  // Offloading test:qualification:harness to a required Linux Node 24 platform shard passes.
  writeFixtureFiles(root, {
    '.github/actions/platform-integration/action.yml': `name: Platform integration
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v6
      with:
        node-version: '24'
`,
    '.github/workflows/ci.yml': `jobs:
  platform:
    strategy:
      matrix:
        include:
          - runner: ubuntu-24.04
            os: linux
            qualification_harness: false
          - runner: ubuntu-24.04
            os: linux
            qualification_harness: true
    runs-on: \${{ matrix.runner }}
    steps:
      - uses: ./.github/actions/platform-integration
      - if: matrix.qualification_harness
        run: pnpm test:qualification:harness
`,
  });
  assert.deepEqual(findMissingCiQualificationHarness(root), []);

  // Changing the composite action node-version away from 24 fails closed.
  writeFixtureFiles(root, {
    '.github/actions/platform-integration/action.yml': `name: Platform integration
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v6
      with:
        node-version: '22'
`,
  });
  assert.equal(findMissingCiQualificationHarness(root).length, 1);

  // Omitting both matrix.node and actions/setup-node fails closed.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  platform:
    strategy:
      matrix:
        include:
          - runner: ubuntu-24.04
            os: linux
            qualification_harness: true
    runs-on: \${{ matrix.runner }}
    steps:
      - if: matrix.qualification_harness
        run: pnpm test:qualification:harness
`,
  });
  assert.equal(findMissingCiQualificationHarness(root).length, 1);

  // Node 24 composite action placed AFTER the test step fails closed.
  writeFixtureFiles(root, {
    '.github/actions/platform-integration/action.yml': `name: Platform integration
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v6
      with:
        node-version: '24'
`,
    '.github/workflows/ci.yml': `jobs:
  platform:
    strategy:
      matrix:
        include:
          - runner: ubuntu-24.04
            os: linux
            qualification_harness: true
    runs-on: \${{ matrix.runner }}
    steps:
      - if: matrix.qualification_harness
        run: pnpm test:qualification:harness
      - uses: ./.github/actions/platform-integration
`,
  });
  assert.equal(findMissingCiQualificationHarness(root).length, 1);

  // matrix.node == '24' with setup-node excluded by if: false fails closed.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    runs-on: ubuntu-24.04
    strategy:
      matrix:
        node: ['24']
        suite: [unit]
    steps:
      - if: false
        uses: actions/setup-node@v6
        with:
          node-version: \${{ matrix.node }}
      - if: matrix.suite == 'unit'
        run: pnpm test:qualification:harness
`,
  });
  assert.equal(findMissingCiQualificationHarness(root).length, 1);

  // Node 24 followed by an unresolvable PR-conditional Node 22 override before the test fails closed.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/setup-node@v6
        with:
          node-version: '24'
      - if: github.event_name == 'pull_request'
        uses: actions/setup-node@v6
        with:
          node-version: '22'
      - run: pnpm test:qualification:harness
`,
  });
  assert.equal(findMissingCiQualificationHarness(root).length, 1);

  // Placing qualification harness only on win32 or setting continue-on-error fails.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  platform:
    strategy:
      matrix:
        include:
          - runner: windows-2025
            os: win32
            qualification_harness: true
    runs-on: \${{ matrix.runner }}
    steps:
      - uses: actions/setup-node@v6
        with:
          node-version: '24'
      - if: matrix.qualification_harness
        run: pnpm test:qualification:harness
`,
  });
  assert.equal(findMissingCiQualificationHarness(root).length, 1);
});

test('missing-ci-package-unit-test verifies offloaded packages stay covered on required Linux Node 24 jobs', (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm --filter @scope/core test && pnpm --filter @scope/eval test && pnpm test:workers',
        'test:unit': 'pnpm --filter @scope/core test:unit && pnpm --filter @scope/eval test:unit && pnpm test:workers',
        'test:unit:without-eval': 'pnpm --filter @scope/core test:unit && pnpm test:workers',
        'test:workers': 'node --test scripts/ok.test.mjs',
      },
    }),
    'packages/core/package.json': JSON.stringify({
      name: '@scope/core',
      scripts: { test: 'echo ok', 'test:unit': 'echo ok' },
    }),
    'packages/eval/package.json': JSON.stringify({
      name: '@scope/eval',
      scripts: { test: 'echo ok', 'test:unit': 'echo ok' },
    }),
    '.github/actions/plugin-tests/action.yml': `name: Plugin tests
inputs:
  node-version:
    default: '24'
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v6
      with:
        node-version: \${{ inputs.node-version }}
`,
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    runs-on: ubuntu-24.04
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit]
    steps:
      - uses: actions/setup-node@v6
        with:
          node-version: \${{ matrix.node }}
      - if: matrix.suite == 'unit' && matrix.node != '24'
        run: pnpm test:unit
      - if: matrix.suite == 'unit' && matrix.node == '24'
        run: pnpm test:unit:without-eval
  plugin-tests:
    strategy:
      matrix:
        include:
          - runner: ubuntu-24.04
            os: linux
            eval_unit: true
          - runner: ubuntu-24.04
            os: linux
            node: '22.12.0'
            eval_unit: false
    runs-on: \${{ matrix.runner }}
    steps:
      - uses: ./.github/actions/plugin-tests
        with:
          node-version: \${{ matrix.node || '24' }}
      - if: matrix.eval_unit
        run: pnpm --filter @scope/eval test:unit
`,
  });
  assert.deepEqual(findMissingCiNode24UnitCoverage(root), []);

  // Switching the plugin-tests composite action input to Node 22 fails closed.
  writeFixtureFiles(root, {
    '.github/actions/plugin-tests/action.yml': `name: Plugin tests
inputs:
  node-version:
    default: '22'
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v6
      with:
        node-version: '22'
`,
  });
  assert.equal(findMissingCiNode24UnitCoverage(root).length, 1);

  // Restore valid composite action before testing eval_unit removal.
  writeFixtureFiles(root, {
    '.github/actions/plugin-tests/action.yml': `name: Plugin tests
inputs:
  node-version:
    default: '24'
runs:
  using: composite
  steps:
    - uses: actions/setup-node@v6
      with:
        node-version: \${{ inputs.node-version }}
`,
  });

  // Dropping eval_unit on Linux Node 24 fails.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    runs-on: ubuntu-24.04
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit]
    steps:
      - if: matrix.suite == 'unit' && matrix.node != '24'
        run: pnpm test:unit
      - if: matrix.suite == 'unit' && matrix.node == '24'
        run: pnpm test:unit:without-eval
  plugin-tests:
    strategy:
      matrix:
        include:
          - runner: ubuntu-24.04
            os: linux
            eval_unit: false
          - runner: windows-2025
            os: win32
            eval_unit: true
    runs-on: \${{ matrix.runner }}
    steps:
      - if: matrix.eval_unit
        run: pnpm --filter @scope/eval test:unit
`,
  });
  const missingEval = findMissingCiNode24UnitCoverage(root);
  assert.equal(missingEval.length, 1);
  assert.equal(missingEval[0].rule, 'missing-ci-package-unit-test');
  assert.match(missingEval[0].message, /@scope\/eval/u);

  // Marking the offloaded step continue-on-error fails.
  writeFixtureFiles(root, {
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    runs-on: ubuntu-24.04
    strategy:
      matrix:
        node: ['22', '24']
        suite: [unit]
    steps:
      - if: matrix.suite == 'unit' && matrix.node == '24'
        run: pnpm test:unit:without-eval
  plugin-tests:
    strategy:
      matrix:
        include:
          - runner: ubuntu-24.04
            os: linux
            eval_unit: true
    runs-on: \${{ matrix.runner }}
    steps:
      - if: matrix.eval_unit
        continue-on-error: true
        run: pnpm --filter @scope/eval test:unit
`,
  });
  assert.equal(findMissingCiNode24UnitCoverage(root).length, 1);
});

// ---------------------------------------------------------------------------
// Rule 5 & Rule 6: unwired-plugin-test & unwired-native-tool-test
// ---------------------------------------------------------------------------

test('unwired-plugin-test flags unregistered plugin tests and respects valid exceptions', (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        'test:workers': 'node --test --test-concurrency=1 plugins/host-only/scripts/fixture.test.mjs',
      },
    }),
    'plugins/declared/.agents-plugin/plugin.json': JSON.stringify({
      name: 'declared',
      scripts: { tests: { node: ['./scripts/*.test.mjs'] } },
    }),
    'plugins/declared/scripts/ok.test.mjs': '',
    'plugins/declared/skills/demo/evals/orphan.test.mjs': '',
    'plugins/host-only/.agents-plugin/plugin.json': JSON.stringify({ name: 'host-only' }),
    'plugins/host-only/scripts/fixture.test.mjs': '',
    'plugins/excepted/tooling/manual.test.mjs': '',
  });

  const exceptions = [
    {
      path: 'plugins/excepted/tooling/manual.test.mjs',
      reason: 'manual qualification only',
      removeWhen: 'once dedicated lane exists',
    },
  ];

  const violations = findUncoveredPluginTests(root, { exceptions, today: '2026-12-18' });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'unwired-plugin-test');
  assert.equal(violations[0].file, 'plugins/declared/skills/demo/evals/orphan.test.mjs');
  assert.match(violations[0].remediation, /scripts\.tests\.node/u);
  assert.match(violations[0].remediation, /scripts\["test:workers"\]/u);
});

test('unwired-native-tool-test flags unwired, unit-omitted, and swallowed tests while ignoring Go tests', (t) => {
  const root = makeFixture(t, {
    'native-tools/windows-job/helper.test.mjs': '',
    'native-tools/windows-job/unwired.test.mjs': '',
    'native-tools/windows-job/job-helper/main_test.go': 'package main\n',
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers || true # && pnpm native:windows-job:test',
        'test:workers': 'node --test --test-concurrency=1 native-tools/windows-job/helper.test.mjs',
        'native:windows-job:test': 'node --test native-tools/windows-job/*.test.mjs',
      },
    }),
  });

  const violations = findUncoveredNativeToolTests(root, { exceptions: [] });
  assert.equal(violations.length, 2);
  assert.deepEqual(violations.map((v) => v.rule), ['unwired-native-tool-test', 'unwired-native-tool-test']);
  assert.match(violations[0].message, /missing from scripts\["test:unit"\]/u);
  assert.match(violations[1].message, /missing from scripts\.test and scripts\["test:unit"\]/u);

  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm test:workers ; echo swallowed',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test --test-concurrency=1 native-tools/windows-job/helper.test.mjs native-tools/windows-job/unwired.test.mjs',
      },
    }),
  });
  const semicolonViolations = findUncoveredNativeToolTests(root, { exceptions: [] });
  assert.equal(semicolonViolations.length, 2);
  assert.match(semicolonViolations[0].message, /missing from scripts\.test/u);

  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test --test-concurrency=1 native-tools/windows-job/helper.test.mjs native-tools/windows-job/unwired.test.mjs',
      },
    }),
  });
  assert.deepEqual(findUncoveredNativeToolTests(root, { exceptions: [] }), []);
});

// ---------------------------------------------------------------------------
// Rule 7: unwired-script-test
// ---------------------------------------------------------------------------

test('unwired-script-test covers wired test:workers, qualification harness, and release automation while flagging unwired or detached entries', (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/check-a.test.mjs',
        'test:qualification:harness': 'node --test scripts/qualification/*.test.mjs',
        'test:release:automation': 'node --test scripts/release/*.test.mjs',
        'release:verify:publish': 'pnpm test:release:automation',
        'test:dead-lane': 'node --test scripts/dead-lane.test.mjs',
      },
    }),
    '.github/workflows/ci.yml': minimalValidCiYaml(),
    'scripts/check-a.test.mjs': '',
    'scripts/qualification/q1.test.mjs': '',
    'scripts/release/r1.test.mjs': '',
    'scripts/foo.test.mjs': '',
    'scripts/dead-lane.test.mjs': '',
  });

  const violations = findUncoveredScriptTests(root, { exceptions: [] });
  assert.deepEqual(
    violations.map((v) => [v.rule, v.file]),
    [
      ['unwired-script-test', 'scripts/dead-lane.test.mjs'],
      ['unwired-script-test', 'scripts/foo.test.mjs'],
    ],
  );
  assert.match(violations[1].remediation, /scripts\["test:workers"\]/u);

  // Detaching release:verify:publish from test:release:automation flags scripts/release/r1.test.mjs.
  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/check-a.test.mjs scripts/foo.test.mjs scripts/dead-lane.test.mjs',
        'test:qualification:harness': 'node --test scripts/qualification/*.test.mjs',
        'test:release:automation': 'node --test scripts/release/*.test.mjs',
        'release:verify:publish': 'echo skipped',
      },
    }),
  });
  const detachedRelease = findUncoveredScriptTests(root, { exceptions: [] });
  assert.deepEqual(detachedRelease.map((v) => [v.rule, v.file]), [['unwired-script-test', 'scripts/release/r1.test.mjs']]);
  assert.match(detachedRelease[0].remediation, /test:release:automation/u);

  // Dropping test:workers from scripts.test (even though ci.yml runs test:unit) flags worker scripts.
  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'echo only-packages',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/check-a.test.mjs scripts/foo.test.mjs scripts/dead-lane.test.mjs',
        'test:qualification:harness': 'node --test scripts/qualification/*.test.mjs',
        'test:release:automation': 'node --test scripts/release/*.test.mjs',
        'release:verify:publish': 'pnpm test:release:automation',
      },
    }),
  });
  const droppedFromTest = findUncoveredScriptTests(root, { exceptions: [] });
  assert.deepEqual(
    droppedFromTest.map((v) => v.file),
    ['scripts/check-a.test.mjs', 'scripts/dead-lane.test.mjs', 'scripts/foo.test.mjs'],
  );

  // Fully wired fixture passes with zero violations.
  writeFixtureFiles(root, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/check-a.test.mjs scripts/foo.test.mjs scripts/dead-lane.test.mjs',
        'test:qualification:harness': 'node --test scripts/qualification/*.test.mjs',
        'test:release:automation': 'node --test scripts/release/*.test.mjs',
        'release:verify:publish': 'pnpm test:release:automation',
      },
    }),
  });
  assert.deepEqual(findUncoveredScriptTests(root, { exceptions: [] }), []);
});

// ---------------------------------------------------------------------------
// Rules 8 & 9: invalid-exception & stale-exception
// ---------------------------------------------------------------------------

test('exception validation enforces Form A calendar/expiry/approvedBy, Form B test/fixture scope, and stale detection', (t) => {
  const root = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/already-wired.test.mjs',
        'check:static': 'pnpm check:a',
        'check:a': 'echo ok',
      },
    }),
    '.github/workflows/ci.yml': minimalValidCiYaml(),
    'scripts/already-wired.test.mjs': '',
    'scripts/temp-debt.test.mjs': '',
    'scripts/form-b-ok.test.mjs': '',
    'packages/cli/src/not-a-test.ts': '',
  });

  // Form A valid on inclusive deadline (today === until), Form B valid on test path.
  const validResult = checkTestWiring({
    root,
    today: '2026-12-31',
    exceptions: [
      {
        path: 'scripts/temp-debt.test.mjs',
        reason: 'temporary waiver during migration',
        until: '2026-12-31',
        approvedBy: '#123',
      },
      {
        path: 'scripts/form-b-ok.test.mjs',
        reason: 'host-specific isolation test',
        removeWhen: 'when macOS unnested runner is available',
      },
    ],
  });
  assert.deepEqual(validResult.violations, []);

  // Form A expired strictly after deadline -> invalid-exception AND underlying unwired-script-test is NOT waived.
  const expiredResult = checkTestWiring({
    root,
    today: '2027-01-01',
    exceptions: [
      {
        path: 'scripts/temp-debt.test.mjs',
        reason: 'temporary waiver during migration',
        until: '2026-12-31',
        approvedBy: '#123',
      },
      {
        path: 'scripts/form-b-ok.test.mjs',
        reason: 'host-specific isolation test',
        removeWhen: 'when macOS unnested runner is available',
      },
    ],
  });
  assert.ok(expiredResult.violations.some((v) => v.rule === 'invalid-exception' && v.file === 'scripts/temp-debt.test.mjs' && /expired/iu.test(v.message)));
  assert.ok(expiredResult.violations.some((v) => v.rule === 'unwired-script-test' && v.file === 'scripts/temp-debt.test.mjs'));

  // Malformed exceptions: bad calendar date, missing approvedBy, Form B outside test/fixture scope, mixed forms, stale missing, stale already-wired.
  const badResult = checkTestWiring({
    root,
    today: '2026-12-18',
    exceptions: [
      {
        path: 'scripts/temp-debt.test.mjs',
        reason: 'bad calendar date',
        until: '2026-02-30',
        approvedBy: '#123',
      },
      {
        path: 'scripts/form-b-ok.test.mjs',
        reason: 'missing approver',
        until: '2027-01-01',
      },
      {
        path: 'packages/cli/src/not-a-test.ts',
        reason: 'trying Form B on prod source',
        removeWhen: 'never',
      },
      {
        path: 'scripts/missing-file.test.mjs',
        reason: 'deleted test',
        removeWhen: 'when removed',
      },
      {
        path: 'scripts/already-wired.test.mjs',
        reason: 'wired now',
        removeWhen: 'once wired',
      },
    ],
  });

  const rulesByFile = badResult.violations.map((v) => `${v.file}::${v.rule}`);
  assert.ok(rulesByFile.includes('scripts/temp-debt.test.mjs::invalid-exception'), rulesByFile.join('\n'));
  assert.ok(rulesByFile.includes('scripts/form-b-ok.test.mjs::invalid-exception'), rulesByFile.join('\n'));
  assert.ok(rulesByFile.includes('packages/cli/src/not-a-test.ts::invalid-exception'), rulesByFile.join('\n'));
  assert.ok(rulesByFile.includes('scripts/missing-file.test.mjs::stale-exception'), rulesByFile.join('\n'));
  assert.ok(rulesByFile.includes('scripts/already-wired.test.mjs::stale-exception'), rulesByFile.join('\n'));
});

// ---------------------------------------------------------------------------
// CLI contract: --help, --root (exit 2), --today / AW_GUARD_TODAY, exit 0/1
// ---------------------------------------------------------------------------

test('CLI supports --help, exits 2 on missing/non-directory --root or invalid --today/AW_GUARD_TODAY, and exits 0/1 accurately', (t) => {
  const helpRun = runChecker(['--help']);
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /Usage: node scripts\/check-test-wiring\.mjs/u);
  assert.match(helpRun.stdout, /AW_GUARD_TODAY/u);

  const missingRoot = runChecker(['--root', path.join(os.tmpdir(), 'aw-nonexistent-guard-dir-999999')]);
  assert.equal(missingRoot.status, 2);
  assert.match(missingRoot.stderr, /Invalid --root/u);

  const emptyRoot = runChecker(['--root', '']);
  assert.equal(emptyRoot.status, 2);
  assert.match(emptyRoot.stderr, /Invalid --root/u);

  const blankRoot = runChecker(['--root', '   ']);
  assert.equal(blankRoot.status, 2);
  assert.match(blankRoot.stderr, /Invalid --root/u);

  assert.throws(() => checkTestWiring({ root: '' }), RangeError);
  assert.throws(() => checkTestWiring({ root: '   ' }), RangeError);

  const fileAsRoot = makeFixture(t, { 'not-a-dir.txt': 'x' });
  const fileRootRun = runChecker(['--root', path.join(fileAsRoot, 'not-a-dir.txt')]);
  assert.equal(fileRootRun.status, 2);
  assert.match(fileRootRun.stderr, /Invalid --root/u);

  const badTodayCli = runChecker(['--root', repoRoot, '--today', '2026-02-30']);
  assert.equal(badTodayCli.status, 2);
  assert.match(badTodayCli.stderr, /Invalid --today/u);

  const badTodayEnv = runChecker(['--root', repoRoot], '2026-13-01');
  assert.equal(badTodayEnv.status, 2);
  assert.match(badTodayEnv.stderr, /Invalid AW_GUARD_TODAY/u);

  // --today overrides an invalid AW_GUARD_TODAY.
  const overrideToday = runChecker(['--root', repoRoot, '--today', '2026-12-18'], 'invalid-env-date');
  assert.equal(overrideToday.status, 0, overrideToday.stderr);

  const unknownFlag = runChecker(['--bogus']);
  assert.equal(unknownFlag.status, 2);

  // Real repo default CLI exits 0.
  const repoRun = runChecker([]);
  assert.equal(repoRun.status, 0, repoRun.stderr);
  assert.match(repoRun.stdout, /Checked test wiring/u);

  // Valid isolated external --root exits 0 without requiring main-repo TEST_WIRING_EXCEPTIONS files.
  const validRepo = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture-valid',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/ok.test.mjs',
        'check:static': 'pnpm check:a',
        'check:a': 'echo ok',
      },
    }),
    '.github/workflows/ci.yml': minimalValidCiYaml(),
    'scripts/ok.test.mjs': '',
  });
  const validRun = runChecker(['--root', validRepo]);
  assert.equal(validRun.status, 0, validRun.stderr);
  assert.match(validRun.stdout, /Checked test wiring/u);

  // Fixture with unwired scripts/foo.test.mjs exits 1 with actionable stderr (no dummy exception file needed).
  const badRepo = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/ok.test.mjs',
        'check:static': 'pnpm check:a',
        'check:a': 'echo ok',
      },
    }),
    '.github/workflows/ci.yml': minimalValidCiYaml(),
    'scripts/ok.test.mjs': '',
    'scripts/foo.test.mjs': '',
  });
  const badRun = runChecker(['--root', badRepo]);
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /scripts\/foo\.test\.mjs \[unwired-script-test\]/u);
  assert.match(badRun.stderr, /scripts\["test:workers"\]/u);
  assert.doesNotMatch(badRun.stderr, /stale-exception/u);
});

test('rejects || RHS fallback bypasses, standalone background & bypasses, and trailing check:test-wiring args while preserving redirections and multi-filter pnpm invocations', (t) => {
  // 1. `true || ...` RHS conditional fallback must not count as active blocking coverage.
  const orRhsRepo = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture-or',
      scripts: {
        test: 'true || pnpm test:workers',
        'test:unit': 'true || pnpm test:workers',
        'test:workers': 'true || node --test scripts/never-runs.test.mjs',
        'check:test-wiring': 'true || node scripts/check-test-wiring.mjs',
        'check:static': 'pnpm check:test-wiring',
      },
    }),
    '.github/workflows/ci.yml': minimalValidCiYaml(),
    'scripts/check-test-wiring.mjs': '// stub\n',
    'scripts/never-runs.test.mjs': '',
  });
  const orRun = runChecker(['--root', orRhsRepo]);
  assert.equal(orRun.status, 1);
  assert.match(orRun.stderr, /\[missing-static-check-wire\]/u);
  assert.match(orRun.stderr, /scripts\/never-runs\.test\.mjs \[unwired-script-test\]/u);

  // 2. Standalone background `&` must not count as active blocking coverage.
  const bgRepo = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture-bg',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/never-runs.test.mjs &',
        'check:test-wiring': 'node scripts/check-test-wiring.mjs &',
        'check:static': 'pnpm check:test-wiring',
      },
    }),
    '.github/workflows/ci.yml': minimalValidCiYaml(),
    'scripts/check-test-wiring.mjs': '// stub\n',
    'scripts/never-runs.test.mjs': '',
  });
  const bgRun = runChecker(['--root', bgRepo]);
  assert.equal(bgRun.status, 1);
  assert.match(bgRun.stderr, /\[missing-static-check-wire\]/u);
  assert.match(bgRun.stderr, /scripts\/never-runs\.test\.mjs \[unwired-script-test\]/u);

  // Redirections containing `&` (2>&1, >&2, &>) remain active blocking commands.
  const redirectRepo = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture-redirect',
      scripts: {
        test: 'pnpm test:workers',
        'test:unit': 'pnpm test:workers',
        'test:workers': 'node --test scripts/a.test.mjs 2>&1 && node --test scripts/b.test.mjs >&2 && node --test scripts/c.test.mjs &>out.log',
        'check:test-wiring': 'node scripts/check-test-wiring.mjs',
        'check:static': 'pnpm check:test-wiring',
      },
    }),
    '.github/workflows/ci.yml': minimalValidCiYaml(),
    'scripts/check-test-wiring.mjs': '// stub\n',
    'scripts/a.test.mjs': '',
    'scripts/b.test.mjs': '',
    'scripts/c.test.mjs': '',
  });
  const redirectRun = runChecker(['--root', redirectRepo]);
  assert.equal(redirectRun.status, 0, redirectRun.stderr);

  // 3. check:test-wiring self-guard rejects trailing args (--help / --root).
  for (const badSelf of [
    'node scripts/check-test-wiring.mjs --help',
    'node scripts/check-test-wiring.mjs --root /tmp/other-dir',
  ]) {
    const selfArgsRepo = makeFixture(t, {
      'package.json': JSON.stringify({
        name: 'fixture-self-args',
        scripts: {
          test: 'pnpm test:workers',
          'test:unit': 'pnpm test:workers',
          'test:workers': 'node --test scripts/ok.test.mjs',
          'check:test-wiring': badSelf,
          'check:static': 'pnpm check:test-wiring',
        },
      }),
      '.github/workflows/ci.yml': minimalValidCiYaml(),
      'scripts/check-test-wiring.mjs': '// stub\n',
      'scripts/ok.test.mjs': '',
    });
    const res = runChecker(['--root', selfArgsRepo]);
    assert.equal(res.status, 1, `expected exit 1 for ${badSelf}`);
    assert.match(res.stderr, /\[missing-static-check-wire\]/u);
  }

  // 4. Multi-filter pnpm invocations register all filtered packages.
  const multiFilterRepo = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture-multi-filter',
      scripts: {
        test: 'pnpm --filter @scope/a --filter @scope/b test && pnpm test:workers',
        'test:unit': 'pnpm -F @scope/a --filter=@scope/b test:unit && pnpm test:workers',
        'test:workers': 'node --test scripts/ok.test.mjs',
        'check:test-wiring': 'node scripts/check-test-wiring.mjs',
        'check:static': 'pnpm check:test-wiring',
      },
    }),
    'packages/a/package.json': JSON.stringify({
      name: '@scope/a',
      scripts: { test: 'node --test', 'test:unit': 'node --test' },
    }),
    'packages/b/package.json': JSON.stringify({
      name: '@scope/b',
      scripts: { test: 'node --test', 'test:unit': 'node --test' },
    }),
    '.github/workflows/ci.yml': minimalValidCiYaml(),
    'scripts/check-test-wiring.mjs': '// stub\n',
    'scripts/ok.test.mjs': '',
  });
  const multiFilterRun = runChecker(['--root', multiFilterRepo]);
  assert.equal(multiFilterRun.status, 0, multiFilterRun.stderr);

  // 5. Whole &&-chain trailing ||, &, or ; and leading || drop the entire chain.
  for (const [label, suffix, prefix] of [
    ['trailing || true', ' && true || true', ''],
    ['trailing &', ' && true &', ''],
    ['trailing ; true', ' && true; true', ''],
    ['leading true ||', '', 'true || true && '],
  ]) {
    const chainBypassRepo = makeFixture(t, {
      'package.json': JSON.stringify({
        name: 'fixture-chain-bypass',
        scripts: {
          test: `${prefix}pnpm test:workers${suffix}`,
          'test:unit': `${prefix}pnpm test:workers${suffix}`,
          'test:workers': `${prefix}node --test scripts/x.test.mjs${suffix}`,
          'check:test-wiring': `${prefix}node scripts/check-test-wiring.mjs${suffix}`,
          'check:static': 'pnpm check:test-wiring',
        },
      }),
      '.github/workflows/ci.yml': minimalValidCiYaml(),
      'scripts/check-test-wiring.mjs': '// stub\n',
      'scripts/x.test.mjs': '',
    });
    const res = runChecker(['--root', chainBypassRepo]);
    assert.equal(res.status, 1, `expected exit 1 for ${label}`);
    assert.match(res.stderr, /\[missing-static-check-wire\]/u, `expected missing-static-check-wire for ${label}`);
    assert.match(res.stderr, /\[unwired-script-test\]/u, `expected unwired-script-test for ${label}`);
  }
});

test('strict YAML parsing fails closed when ci.yml or a local composite action contains explicit YAML tags', (t) => {
  for (const [label, stepIf] of [
    ['unwrapped !cancelled() tag', "!cancelled() && matrix.suite == 'unit'"],
    ['space-separated ! tag', "! matrix.suite == 'unit'"],
  ]) {
    const repo = makeFixture(t, {
      'package.json': JSON.stringify({
        name: 'fixture-yaml-tag',
        scripts: {
          test: 'pnpm test:workers',
          'test:unit': 'pnpm test:workers',
          'test:workers': 'node --test scripts/ok.test.mjs',
          'check:test-wiring': 'node scripts/check-test-wiring.mjs',
          'check:static': 'pnpm check:test-wiring',
        },
      }),
      '.github/workflows/ci.yml': minimalValidCiYaml().replace(
        "      - if: matrix.suite == 'unit'\n        run: pnpm check:static",
        `      - if: ${stepIf}\n        run: pnpm check:static`,
      ),
      'scripts/check-test-wiring.mjs': '// stub\n',
      'scripts/ok.test.mjs': '',
    });
    const violations = findMissingCiStaticCheck(repo);
    assert.equal(violations.length, 1, `expected strict YAML parse failure for ${label}`);
    assert.equal(violations[0].rule, 'missing-ci-static-check');
  }

  const badCompositeRepo = makeFixture(t, {
    'package.json': JSON.stringify({
      name: 'fixture-bad-composite-yaml',
      scripts: {
        test: 'pnpm --filter @scope/a test && pnpm test:workers',
        'test:unit': 'pnpm --filter @scope/a test:unit && pnpm test:workers',
        'test:workers': 'node --test scripts/ok.test.mjs',
        'check:test-wiring': 'node scripts/check-test-wiring.mjs',
        'check:static': 'pnpm check:test-wiring',
      },
    }),
    'packages/a/package.json': JSON.stringify({
      name: '@scope/a',
      scripts: { test: 'node --test', 'test:unit': 'node --test' },
    }),
    '.github/actions/setup-node24/action.yml': `name: Setup Node 24
runs:
  using: composite
  steps:
    - if: ! inputs.skip
      uses: actions/setup-node@v4
      with:
        node-version: '24'
`,
    '.github/workflows/ci.yml': `jobs:
  linux-tests:
    strategy:
      matrix:
        node: ['24']
        suite: [unit]
    steps:
      - uses: ./.github/actions/setup-node24
      - if: matrix.suite == 'unit'
        run: pnpm --filter @scope/a test:unit
      - if: matrix.suite == 'unit' && matrix.node == '24'
        run: pnpm test:qualification:harness
      - if: matrix.suite == 'unit'
        run: pnpm check:static
`,
    'scripts/check-test-wiring.mjs': '// stub\n',
    'scripts/ok.test.mjs': '',
  });
  const node24Violations = findMissingCiNode24UnitCoverage(badCompositeRepo);
  assert.ok(
    node24Violations.length > 0,
    'expected malformed local composite action YAML to fail closed instead of proving Node 24 coverage',
  );
});
