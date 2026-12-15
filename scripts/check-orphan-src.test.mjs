import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

test('current repository passes orphan src/ check with zero new violations or stale baseline entries', () => {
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
  assert.match(result.violations[0].message, /orphan-src-ok: <reason>/u);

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

test('anchors header waivers, checks entire header block, and propagates reachability from valid waivers', (t) => {
  const root = makeFixture(t, {
    'packages/gamma/package.json': JSON.stringify({ name: 'gamma' }),
    'packages/gamma/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src' } }),
    'packages/gamma/src/index.ts': 'export const ok = true;\n',
    'packages/gamma/src/waived.ts': [
      '// orphan-src-ok: loaded dynamically by external host',
      "import { helper } from './waived-helper.js';",
      'export const waived = helper;',
    ].join('\n'),
    'packages/gamma/src/waived-helper.ts': "export { deep } from './waived-deep.js';\nexport const helper = 1;\n",
    'packages/gamma/src/waived-deep.ts': 'export const deep = 2;\n',
    'packages/gamma/src/not-anchored.ts': '// Example: // orphan-src-ok: not a standalone directive\nexport const nope = 1;\n',
    'packages/gamma/src/valid-then-invalid.ts': [
      '// orphan-src-ok: first line has a reason',
      '// orphan-src-ok:',
      'export const mixed = 1;',
    ].join('\n'),
    'packages/gamma/src/bad-waiver-colon.ts': '// orphan-src-ok:\nexport const bad1 = true;\n',
    'packages/gamma/src/bad-waiver-bare.ts': '// orphan-src-ok   \nexport const bad2 = true;\n',
  });

  const result = checkOrphanSrc(root);
  assert.deepEqual(
    result.violations.map((item) => item.file),
    ['packages/gamma/src/not-anchored.ts'],
  );
  assert.deepEqual(
    result.invalidWaivers.map((item) => ({ file: item.file, line: item.line })),
    [
      { file: 'packages/gamma/src/bad-waiver-bare.ts', line: 1 },
      { file: 'packages/gamma/src/bad-waiver-colon.ts', line: 1 },
      { file: 'packages/gamma/src/valid-then-invalid.ts', line: 2 },
    ],
  );
  assert.match(result.invalidWaivers[0].message, /non-empty reason/u);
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
