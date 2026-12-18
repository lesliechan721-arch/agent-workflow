import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkOrphanSrc, LEGACY_BASELINE } from './check-orphan-src.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkerScript = path.join(repoRoot, 'scripts', 'check-orphan-src.mjs');

function makeFixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-orphan-src-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return root;
}

function runChecker(root, args = [], envToday) {
  const env = { ...process.env };
  if (envToday === undefined) delete env.AW_GUARD_TODAY;
  else env.AW_GUARD_TODAY = envToday;
  const rootArgs = root === null ? [] : ['--root', root];
  return spawnSync(process.execPath, [checkerScript, ...rootArgs, ...args], { env, encoding: 'utf8' });
}

function assertWaiverExamples(message) {
  assert.match(message, /\/\/ orphan-src-ok: .+ \(until: YYYY-MM-DD; approved-by: <owner-or-pr>\)/u);
  assert.match(message, /\/\/ orphan-src-ok: .+ \(remove-when: .+\)/u);
}

test('current repository passes orphan src/ check with empty LEGACY_BASELINE and zero violations', () => {
  assert.deepEqual(LEGACY_BASELINE, []);
  const result = checkOrphanSrc(repoRoot, { baseline: LEGACY_BASELINE });
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.invalidWaivers, []);
  assert.deepEqual(result.staleBaseline, []);
  assert.ok(result.packagesChecked >= 3);
  assert.ok(result.filesChecked > 300);
});

test('traces static imports, export-from, dynamic import(), import() type nodes, import=, scripts/*.ts, exports (non-index), and pure *-type-contract.ts', (t) => {
  const root = makeFixture(t, {
    'packages/alpha/package.json': JSON.stringify({
      name: 'alpha',
      main: './dist/src/main-entry.js',
      bin: { alpha: './dist/src/cli-entry.js' },
      exports: {
        './public': { import: './dist/src/public-export.js' },
      },
    }),
    'packages/alpha/tsconfig.json': JSON.stringify({
      compilerOptions: { outDir: 'dist', rootDir: '.' },
    }),
    'packages/alpha/src/public-export.ts': [
      "import { fromStatic } from './static-dep.js';",
      "export { fromReexport } from './reexport-dep.js';",
      "export type DemoType = import('./type-node-dep.js').Demo;",
      "import equalsDep = require('./equals-dep.js');",
      'export async function loadDynamic() {',
      "  return import('./dynamic-dep.js');",
      '}',
      'export { fromStatic, equalsDep };',
    ].join('\n'),
    'packages/alpha/src/main-entry.ts': 'export const mainReady = true;\n',
    'packages/alpha/src/cli-entry.ts': 'export const cliReady = true;\n',
    'packages/alpha/src/static-dep.ts': "export * from './nested-index';\nexport const fromStatic = 1;\n",
    'packages/alpha/src/nested-index/index.ts': 'export const nested = 2;\n',
    'packages/alpha/src/reexport-dep.ts': 'export const fromReexport = 3;\n',
    'packages/alpha/src/type-node-dep.ts': 'export interface Demo { ok: boolean }\n',
    'packages/alpha/src/equals-dep.ts': 'export const eq = 4;\n',
    'packages/alpha/src/dynamic-dep.ts': 'export const dyn = 5;\n',
    'packages/alpha/src/script-only-dep.ts': 'export const scriptHelper = true;\n',
    'packages/alpha/src/contract-dep.ts': 'export type ContractShape = string;\n',
    'packages/alpha/src/demo-type-contract.ts': [
      "import type { ContractShape } from './contract-dep.js';",
      'interface ShapeBox { value: ContractShape }',
      'export type Check = ShapeBox;',
    ].join('\n'),
    'packages/alpha/src/ambient.d.ts': 'declare module "alpha-ambient" {}\n',
    'packages/alpha/scripts/build-helper.ts': "import { scriptHelper } from '../src/script-only-dep.js';\nconsole.log(scriptHelper);\n",
  });

  const result = checkOrphanSrc(root);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.invalidWaivers, []);
  assert.deepEqual(result.staleBaseline, []);
  assert.equal(result.packagesChecked, 1);
  assert.equal(result.filesChecked, 12);
});

test('flags newly added orphan src/ modules with actionable remediation and non-zero CLI exit', (t) => {
  const root = makeFixture(t, {
    'packages/beta/package.json': JSON.stringify({ name: 'beta' }),
    'packages/beta/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }),
    'packages/beta/src/index.ts': 'export const ok = true;\n',
    'packages/beta/src/dead-module.ts': 'export const unused = 42;\n',
  });

  const result = checkOrphanSrc(root);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].file, 'packages/beta/src/dead-module.ts');
  assert.equal(result.violations[0].rule, 'orphan-src');
  assertWaiverExamples(result.violations[0].message);

  let failed = false;
  try {
    execFileSync(process.execPath, [checkerScript, '--root', root], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    failed = true;
    assert.equal(error.status, 1);
    assert.match(error.stderr, /packages\/beta\/src\/dead-module\.ts/u);
  }
  assert.equal(failed, true);
});

test('scans src/coverage and src/dist, stops fallback index.ts when entry fields are declared, and rejects runtime *-type-contract.ts', (t) => {
  const root = makeFixture(t, {
    'packages/strict-pkg/package.json': JSON.stringify({
      name: 'strict-pkg',
      exports: {
        './entry': './dist/entry.js',
      },
    }),
    'packages/strict-pkg/tsconfig.json': JSON.stringify({
      compilerOptions: { outDir: 'dist', rootDir: 'src' },
    }),
    'packages/strict-pkg/src/entry.ts': "import { usedMetric } from './coverage/used.js';\nexport { usedMetric };\n",
    'packages/strict-pkg/src/index.ts': 'export const unreferencedIndex = true;\n',
    'packages/strict-pkg/src/coverage/used.ts': 'export const usedMetric = 1;\n',
    'packages/strict-pkg/src/coverage/metric.ts': 'export const orphanMetric = 2;\n',
    'packages/strict-pkg/src/dist/helper.ts': 'export const orphanDistHelper = 3;\n',
    'packages/strict-pkg/src/node_modules/ignored.ts': 'export const ignored = true;\n',
    'packages/strict-pkg/src/pure-dep.ts': 'export type Pure = string;\n',
    'packages/strict-pkg/src/pure-type-contract.ts': "import { type Pure } from './pure-dep.js';\nexport { type Pure };\n",
    'packages/strict-pkg/src/runtime-contract-dep.ts': 'export const leaked = 1;\n',
    'packages/strict-pkg/src/orphan-type-contract.ts': [
      "import { leaked } from './runtime-contract-dep.js';",
      'export const runtimeCode = leaked + 1;',
    ].join('\n'),
  });

  const result = checkOrphanSrc(root);
  assert.deepEqual(result.invalidWaivers, []);
  assert.deepEqual(
    result.violations.map((item) => item.file),
    [
      'packages/strict-pkg/src/coverage/metric.ts',
      'packages/strict-pkg/src/dist/helper.ts',
      'packages/strict-pkg/src/index.ts',
      'packages/strict-pkg/src/orphan-type-contract.ts',
      'packages/strict-pkg/src/runtime-contract-dep.ts',
    ],
  );
});

test('anchors header waivers, checks entire header block, and propagates reachability from valid form A waivers', (t) => {
  const root = makeFixture(t, {
    'packages/gamma/package.json': JSON.stringify({ name: 'gamma' }),
    'packages/gamma/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }),
    'packages/gamma/src/index.ts': 'export const ok = true;\n',
    'packages/gamma/src/waived.ts': [
      '// orphan-src-ok: loaded dynamically by external host (until: 2026-12-31; approved-by: #42)',
      "import { helper } from './waived-helper.js';",
      'export const waived = helper;',
    ].join('\n'),
    'packages/gamma/src/waived-helper.ts': "export { deep } from './waived-deep.js';\nexport const helper = 1;\n",
    'packages/gamma/src/waived-deep.ts': 'export const deep = 2;\n',
    'packages/gamma/src/not-anchored.ts': '// Example: // orphan-src-ok: not a standalone directive (until: 2026-12-31; approved-by: #42)\nexport const nope = 1;\n',
    'packages/gamma/src/valid-then-invalid.ts': [
      '// orphan-src-ok: first line has valid form A (until: 2026-12-31; approved-by: #42)',
      '// orphan-src-ok:',
      'export const mixed = 1;',
    ].join('\n'),
    'packages/gamma/src/bad-waiver-colon.ts': '// orphan-src-ok:\nexport const bad1 = true;\n',
    'packages/gamma/src/bad-waiver-bare.ts': '// orphan-src-ok   \nexport const bad2 = true;\n',
    'packages/gamma/src/bad-waiver-legacy.ts': '// orphan-src-ok: legacy reason without condition\nexport const bad3 = true;\n',
  });

  const result = checkOrphanSrc(root, { today: '2026-12-18' });
  assert.deepEqual(
    result.violations.map((item) => item.file),
    ['packages/gamma/src/not-anchored.ts'],
  );
  assert.deepEqual(
    result.invalidWaivers.map((item) => ({ file: item.file, line: item.line, rule: item.rule })),
    [
      { file: 'packages/gamma/src/bad-waiver-bare.ts', line: 1, rule: 'invalid-waiver' },
      { file: 'packages/gamma/src/bad-waiver-colon.ts', line: 1, rule: 'invalid-waiver' },
      { file: 'packages/gamma/src/bad-waiver-legacy.ts', line: 1, rule: 'invalid-waiver' },
      { file: 'packages/gamma/src/valid-then-invalid.ts', line: 2, rule: 'invalid-waiver' },
    ],
  );
  assert.match(result.invalidWaivers[0].message, /non-empty reason/u);
  for (const item of result.invalidWaivers) {
    assertWaiverExamples(item.message);
  }
});

test('form A waivers enforce real calendar dates, approved-by, and UTC expiration; expired waivers do not grant reachability', (t) => {
  const invalidDates = ['2026-02-30', '2026-13-01', '2026-2-01', '1900-02-29', '2026-04-31', '0000-01-01'];
  const files = {
    'packages/dates/package.json': JSON.stringify({ name: 'dates' }),
    'packages/dates/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }),
    'packages/dates/src/index.ts': 'export const ok = true;\n',
    'packages/dates/src/missing-approver.ts': '// orphan-src-ok: reason (until: 2026-12-31)\nexport const a = 1;\n',
    'packages/dates/src/empty-approver.ts': '// orphan-src-ok: reason (until: 2026-12-31; approved-by:   )\nexport const b = 1;\n',
    'packages/dates/src/missing-reason.ts': '// orphan-src-ok: (until: 2026-12-31; approved-by: team)\nexport const c = 1;\n',
    'packages/dates/src/leap-valid.ts': [
      '// orphan-src-ok: leap year valid (until: 2000-02-29; approved-by: #10)',
      "import { leapDep } from './leap-dep.js';",
      'export const leap = leapDep;',
    ].join('\n'),
    'packages/dates/src/leap-dep.ts': 'export const leapDep = 1;\n',
    'packages/dates/src/later-valid.ts': '// orphan-src-ok: later deadline (until: 2020-01-01; approved-by: #11)\nexport const later = 2;\n',
  };
  invalidDates.forEach((date, idx) => {
    files[`packages/dates/src/bad-date-${idx}.ts`] = `// orphan-src-ok: debt (until: ${date}; approved-by: #1)\nexport const x = ${idx};\n`;
  });

  const root = makeFixture(t, files);

  const onLeapDay = checkOrphanSrc(root, { today: '2000-02-29' });
  assert.deepEqual(onLeapDay.violations, []);
  const invalidFiles = onLeapDay.invalidWaivers.filter((hit) => hit.rule === 'invalid-waiver').map((hit) => hit.file);
  assert.equal(invalidFiles.length, invalidDates.length + 3);
  assert.deepEqual(onLeapDay.invalidWaivers.filter((hit) => hit.rule === 'expired-waiver'), []);

  const afterLeapDay = checkOrphanSrc(root, { today: '2000-03-01' });
  assert.deepEqual(
    afterLeapDay.invalidWaivers.filter((hit) => hit.rule === 'expired-waiver').map((hit) => hit.file),
    ['packages/dates/src/leap-valid.ts'],
  );
  // Expired waiver must not propagate reachability to leap-dep.ts
  assert.deepEqual(
    afterLeapDay.violations.map((hit) => hit.file),
    ['packages/dates/src/leap-dep.ts'],
  );

  const afterLater = checkOrphanSrc(root, { today: '2020-01-02' });
  assert.deepEqual(
    afterLater.invalidWaivers.filter((hit) => hit.rule === 'expired-waiver').map((hit) => hit.file),
    ['packages/dates/src/later-valid.ts', 'packages/dates/src/leap-valid.ts'],
  );
});

test('form B (remove-when) is allowed only in test/fixture scopes and rejected in production src/', (t) => {
  const allowed = ['tests/unit/a.ts', '__tests__/a.ts', 'fixtures/a.ts', 'a.test.ts', 'a_test.ts', 'a.spec.ts'];
  const denied = ['a.ts', 'contests/a.ts', 'fixtures-old/a.ts', 'a.test.dir/a.ts', 'evals/a.ts'];
  const files = {
    'packages/scope/package.json': JSON.stringify({ name: 'scope' }),
    'packages/scope/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }),
    'packages/scope/src/index.ts': 'export const ok = true;\n',
    'packages/scope/src/fixtures/empty-condition.ts': '// orphan-src-ok: fixture (remove-when:   )\nexport const empty = 1;\n',
  };
  for (const rel of [...allowed, ...denied]) {
    files[`packages/scope/src/${rel}`] = '// orphan-src-ok: test stub (remove-when: harness retired)\nexport const stub = 1;\n';
  }
  const root = makeFixture(t, files);

  const result = checkOrphanSrc(root, { today: '9999-12-31' });
  assert.deepEqual(result.violations, []);
  const scopeErrors = result.invalidWaivers.filter((hit) => hit.rule === 'waiver-scope');
  assert.deepEqual(
    scopeErrors.map((hit) => hit.file),
    denied.map((rel) => `packages/scope/src/${rel}`).sort(),
  );
  for (const hit of scopeErrors) {
    assert.match(hit.message, /use form A/iu);
    assertWaiverExamples(hit.message);
  }
  assert.deepEqual(
    result.invalidWaivers.filter((hit) => hit.rule === 'invalid-waiver').map((hit) => hit.file),
    ['packages/scope/src/fixtures/empty-condition.ts'],
  );
});

test('CLI supports --today, AW_GUARD_TODAY, --no-baseline, --help, and fails on invalid dates or missing --root', (t) => {
  const root = makeFixture(t, {
    'packages/cli-opts/package.json': JSON.stringify({ name: 'cli-opts' }),
    'packages/cli-opts/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }),
    'packages/cli-opts/src/index.ts': 'export const ok = true;\n',
    'packages/cli-opts/src/debt.ts': '// orphan-src-ok: migrating (until: 2020-01-01; approved-by: cli)\nexport const debt = 1;\n',
  });

  const before = new Date().toISOString().slice(0, 10);
  const expired = runChecker(root);
  const after = new Date().toISOString().slice(0, 10);
  assert.equal(expired.status, 1);
  assert.match(expired.stderr, /packages\/cli-opts\/src\/debt\.ts:1 \[expired-waiver\].*2020-01-01/u);
  assert.ok(expired.stderr.includes(before) || expired.stderr.includes(after));
  assertWaiverExamples(expired.stderr);

  for (const pass of [
    runChecker(root, [], '2019-12-31'),
    runChecker(root, ['--today', '2019-12-31']),
    runChecker(root, ['--today', '2020-01-01'], '2020-01-02'),
    runChecker(root, ['--no-baseline', '--today', '2020-01-01']),
  ]) {
    assert.equal(pass.status, 0, pass.stderr);
    assert.match(pass.stdout, /Checked 2 src\/ TypeScript files/u);
  }

  const overridden = runChecker(root, ['--today', '2020-01-02'], '2019-12-31');
  assert.equal(overridden.status, 1);
  assert.match(overridden.stderr, /\[expired-waiver\].*2020-01-02/u);

  for (const [args, envToday, source] of [
    [['--today', '2026-02-30'], '2019-12-31', '--today'],
    [['--today', '2026-1-01'], undefined, '--today'],
    [['--today'], undefined, '--today'],
    [[], '2026-13-01', 'AW_GUARD_TODAY'],
    [[], '', 'AW_GUARD_TODAY'],
  ]) {
    const bad = runChecker(root, args, envToday);
    assert.ok(bad.status > 0);
    assert.ok(bad.stderr.includes(source), bad.stderr);
    assert.match(bad.stderr, /YYYY-MM-DD/u);
    assert.doesNotMatch(bad.stderr, /expired-waiver/u);
  }
  assert.throws(() => checkOrphanSrc(root, { today: '2026-02-30' }), /YYYY-MM-DD/u);

  const help = runChecker(root, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--no-baseline/u);
  assert.match(help.stdout, /--today YYYY-MM-DD/u);
  assert.match(help.stdout, /AW_GUARD_TODAY/u);
  assert.match(help.stdout, /UTC/u);
  assertWaiverExamples(help.stdout);

  const missingDir = path.join(root, 'does-not-exist');
  const filePath = path.join(root, 'packages', 'cli-opts', 'package.json');
  for (const badRoot of [missingDir, filePath]) {
    assert.throws(() => checkOrphanSrc(badRoot), /--root|existing directory/iu);
    const cliResult = runChecker(badRoot);
    assert.ok(cliResult.status > 0, `expected non-zero exit for ${badRoot}`);
    assert.match(cliResult.stderr, /--root|existing directory/iu);
  }
});

test('resolves .mjs/.cjs/.js extensions strictly, reads JSONC/extends tsconfig, supports exports wildcards & #imports, and traces package .mjs entries', (t) => {
  const root = makeFixture(t, {
    'tsconfig.base.json': [
      '// shared base config with JSONC comments and trailing comma',
      '{',
      '  "compilerOptions": {',
      '    "outDir": "${configDir}/custom-dist",',
      '    "rootDir": "${configDir}/src",',
      '  },',
      '}',
    ].join('\n'),
    'packages/aligned/package.json': JSON.stringify({
      name: 'aligned',
      exports: {
        '.': './custom-dist/entry.js',
        './features/*': './custom-dist/features/*.js',
        './features/internal/*': null,
      },
      imports: {
        '#lib': './custom-dist/internal-lib.js',
        '#utils/*': './custom-dist/utils/*.js',
        '#env': {
          node: './custom-dist/env-node.js',
          default: './custom-dist/env-default.js',
        },
      },
    }),
    'packages/aligned/tsconfig.json': [
      '/* package config extending shared base */',
      '{',
      '  "extends": "../../tsconfig.base.json",',
      '}',
    ].join('\n'),
    'packages/aligned/src/entry.ts': [
      "import { esmVal } from './esm-mod.mjs';",
      "import { cjsVal } from './cjs-mod.cjs';",
      "import { wrongMjs } from './mismatch-esm.mjs';",
      "import { wrongCjs } from './mismatch-cjs.cjs';",
      "import { libVal } from '#lib';",
      "import { fmt } from '#utils/format';",
      "import { envName } from '#env';",
      'export { esmVal, cjsVal, wrongMjs, wrongCjs, libVal, fmt, envName };',
    ].join('\n'),
    'packages/aligned/src/esm-mod.mts': 'export const esmVal = 1;\n',
    'packages/aligned/src/esm-mod.ts': 'export const wrongExtensionTs = 1;\n',
    'packages/aligned/src/cjs-mod.cts': 'export const cjsVal = 2;\n',
    'packages/aligned/src/cjs-mod.ts': 'export const wrongCjsExtensionTs = 2;\n',
    'packages/aligned/src/mismatch-esm.ts': 'export const wrongMjs = 3;\n',
    'packages/aligned/src/mismatch-cjs.ts': 'export const wrongCjs = 4;\n',
    'packages/aligned/src/internal-lib.ts': 'export const libVal = 5;\n',
    'packages/aligned/src/utils/format.ts': 'export const fmt = (v: string) => v;\n',
    'packages/aligned/src/env-node.ts': 'export const envName = "node";\n',
    'packages/aligned/src/env-default.ts': 'export const envName = "default";\n',
    'packages/aligned/src/features/one.ts': "import { fDep } from '../feature-dep.js';\nexport { fDep };\n",
    'packages/aligned/src/features/nested/two.ts': 'export const two = true;\n',
    'packages/aligned/src/features/internal/secret.ts': 'export const blockedByNullExport = true;\n',
    'packages/aligned/src/feature-dep.ts': 'export const fDep = true;\n',
    'packages/aligned/src/from-authoring-static.ts': 'export const fromAuthoringStatic = true;\n',
    'packages/aligned/src/from-authoring-dynamic.ts': 'export const fromAuthoringDynamic = true;\n',
    'packages/aligned/src/from-script-mjs.ts': 'export const fromScriptMjs = true;\n',
    'packages/aligned/authoring/scripts/run.mjs': [
      "import { helper } from './lib/helper.mjs';",
      'export async function run() {',
      "  const dyn = await import('../../src/from-authoring-dynamic.js');",
      '  return { helper, dyn };',
      '}',
    ].join('\n'),
    'packages/aligned/authoring/scripts/lib/helper.mjs': [
      "import { fromAuthoringStatic } from '../../../src/from-authoring-static.js';",
      'export const helper = fromAuthoringStatic;',
    ].join('\n'),
    'packages/aligned/scripts/tool.mjs': [
      "import { fromScriptMjs } from '../src/from-script-mjs.js';",
      'console.log(fromScriptMjs);',
    ].join('\n'),
  });

  const result = checkOrphanSrc(root);
  assert.deepEqual(result.invalidWaivers, []);
  assert.deepEqual(
    result.violations.map((item) => item.file),
    [
      'packages/aligned/src/cjs-mod.ts',
      'packages/aligned/src/esm-mod.ts',
      'packages/aligned/src/features/internal/secret.ts',
      'packages/aligned/src/mismatch-cjs.ts',
      'packages/aligned/src/mismatch-esm.ts',
    ],
  );
});

test('self-shrinking LEGACY_BASELINE flags deleted or re-wired entries as stale', (t) => {
  const root = makeFixture(t, {
    'packages/delta/package.json': JSON.stringify({ name: 'delta' }),
    'packages/delta/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }),
    'packages/delta/src/index.ts': "import { wired } from './wired.js';\nexport { wired };\n",
    'packages/delta/src/wired.ts': 'export const wired = 1;\n',
    'packages/delta/src/still-orphan.ts': 'export const stillOrphan = 2;\n',
  });

  const result = checkOrphanSrc(root, {
    baseline: [
      'packages/delta/src/still-orphan.ts',
      'packages/delta/src/wired.ts',
      'packages/delta/src/deleted.ts',
    ],
  });

  assert.deepEqual(result.violations, []);
  assert.deepEqual(
    result.staleBaseline.map((item) => item.file),
    [
      'packages/delta/src/wired.ts',
      'packages/delta/src/deleted.ts',
    ],
  );
  assert.match(result.staleBaseline[0].message, /Remove it from LEGACY_BASELINE/u);
});

test('handles import type = require, verbatimModuleSyntax emit rules, exports subpath precedence, and JS require.resolve / dist artifact imports', (t) => {
  const root = makeFixture(t, {
    // 1. A4: import type = require(...) accepted as pure type contract; verbatimModuleSyntax rejects element-only type imports
    'packages/contracts/package.json': JSON.stringify({
      name: 'contracts',
      exports: { '.': './dist/entry.js' },
    }),
    'packages/contracts/tsconfig.json': JSON.stringify({
      compilerOptions: { outDir: 'dist', rootDir: 'src', verbatimModuleSyntax: true },
    }),
    'packages/contracts/src/entry.ts': 'export const ok = true;\n',
    'packages/contracts/src/dep.cts': 'export interface X { value: number }\n',
    'packages/contracts/src/dep-type-contract.ts': [
      "import type Foo = require('./dep.cjs');",
      'export type Y = Foo.X;',
    ].join('\n'),
    'packages/contracts/src/side-effect.ts': 'export type Z = string;\n',
    'packages/contracts/src/unused-type-contract.ts': [
      "import { type Z } from './side-effect.js';",
      'export type Leak = Z;',
    ].join('\n'),

    // 2. B3: exact export shadowing wildcard, specific wildcard beating ./*: null, and extensionless wildcard
    'packages/exports-prec/package.json': JSON.stringify({
      name: 'exports-prec',
      exports: {
        './*': null,
        './features/*': './dist/features/*.js',
        './features/a': './dist/chosen.js',
        './raw/*': './dist/raw/*',
      },
    }),
    'packages/exports-prec/tsconfig.json': JSON.stringify({
      compilerOptions: { outDir: 'dist', rootDir: 'src' },
    }),
    'packages/exports-prec/src/chosen.ts': 'export const x = 51;\n',
    'packages/exports-prec/src/features/a.ts': 'export const shadowed = 1;\n',
    'packages/exports-prec/src/features/b.ts': 'export const visible = 42;\n',
    'packages/exports-prec/src/raw/item.ts': 'export const rawItem = 7;\n',
    'packages/exports-prec/src/blocked.ts': 'export const blocked = 0;\n',

    // 3. B4: JS entry using require.resolve(...) and relative ../dist/ artifact imports
    'packages/js-entries/package.json': JSON.stringify({
      name: 'js-entries',
      bin: { tool: './dist/src/cli.js' },
    }),
    'packages/js-entries/tsconfig.json': JSON.stringify({
      compilerOptions: { outDir: 'dist', rootDir: '.', allowJs: true },
    }),
    'packages/js-entries/src/cli.ts': 'export const cli = true;\n',
    'packages/js-entries/src/only-resolved.ts': 'export const resolved = 42;\n',
    'packages/js-entries/src/only-dist-import.ts': 'export const fromDist = 99;\n',
    'packages/js-entries/authoring/scripts/run.mjs': [
      "import { createRequire } from 'node:module';",
      'const require = createRequire(import.meta.url);',
      "const entry = require.resolve('../../src/only-resolved.js');",
      'export { entry };',
    ].join('\n'),
    'packages/js-entries/scripts/tool.mjs': [
      "import { fromDist } from '../dist/src/only-dist-import.js';",
      'console.log(fromDist);',
    ].join('\n'),
  });

  const result = checkOrphanSrc(root);
  assert.deepEqual(result.invalidWaivers, []);
  assert.deepEqual(result.staleBaseline, []);
  assert.deepEqual(
    result.violations.map((item) => item.file),
    [
      'packages/contracts/src/side-effect.ts',
      'packages/contracts/src/unused-type-contract.ts',
      'packages/exports-prec/src/blocked.ts',
      'packages/exports-prec/src/features/a.ts',
    ],
  );
});

test('rejects empty or whitespace --root with exit 2 instead of falling back to DEFAULT_ROOT', () => {
  for (const emptyRoot of ['', '   ']) {
    assert.throws(() => checkOrphanSrc(emptyRoot), RangeError);
    const run = runChecker(emptyRoot);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /Invalid --root/u);
  }
});
