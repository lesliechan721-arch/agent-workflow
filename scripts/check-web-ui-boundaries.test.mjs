import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkWebUiBoundaries } from './check-web-ui-boundaries.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CHECKER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-web-ui-boundaries.mjs');

function createFixtureRepo(t, files = {}, sharedSourcePaths = [
  'packages/cli/src/ui/ui-contract.ts',
  'packages/plugin-core/src/plugin-category.ts',
]) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-web-ui-boundaries-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const defaultFiles = {
    'packages/cli/package.json': JSON.stringify({ name: '@lesliechan721/aw' }),
    'packages/plugin-core/package.json': JSON.stringify({ name: '@lesliechan721/aw-plugin-core' }),
    'packages/web-ui/package.json': JSON.stringify({ name: '@lesliechan721/aw-web-ui' }),
    'packages/cli/src/ui/ui-contract.ts': 'export type UiLocale = "en" | "zh-CN";\n',
    'packages/plugin-core/src/plugin-category.ts': 'export const CATEGORIES = ["workflow"] as const;\n',
    'packages/plugin-core/src/extra.ts': 'export const EXTRA = 1;\n',
    'packages/cli/scripts/test-workers.mjs': 'export const vitestWorkerOptions = () => ({});\n',
    'docs/maintainers/architecture/web-ui.md': '# Web UI\n',
    'packages/web-ui/src/types.ts': 'export type { UiLocale } from "../../cli/src/ui/ui-contract.ts";\n',
    'packages/web-ui/src/utils/category.ts': 'export { CATEGORIES } from "../../../plugin-core/src/plugin-category.js";\n',
    'packages/web-ui/vitest.config.ts': 'import { vitestWorkerOptions } from "../cli/scripts/test-workers.mjs";\nexport default vitestWorkerOptions;\n',
    'packages/web-ui/tests/sample.test.ts': [
      'import fs from "node:fs";',
      'import webUiDoc from "../../../docs/maintainers/architecture/web-ui.md?raw";',
      'export const sample = { fs, webUiDoc };',
    ].join('\n'),
    'scripts/build/dev-build-cache.mjs': [
      `export const WEB_UI_SHARED_SOURCE_PATHS = Object.freeze(${JSON.stringify(sharedSourcePaths)});`,
      'export const devBuildCacheContract = {',
      '  schemaVersion: 3,',
      '  webUiSharedSourcePaths: [...WEB_UI_SHARED_SOURCE_PATHS],',
      '  targets: [{ id: "web-ui", inputPaths: ["packages/web-ui/src", ...WEB_UI_SHARED_SOURCE_PATHS] }],',
      '};',
    ].join('\n'),
  };

  for (const [relPath, contents] of Object.entries({ ...defaultFiles, ...files })) {
    const fullPath = path.join(dir, ...relPath.split('/'));
    if (contents === null) {
      fs.rmSync(fullPath, { recursive: true, force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, contents, 'utf8');
  }

  return dir;
}

test('current repository passes checkWebUiBoundaries with zero violations', async () => {
  const result = await checkWebUiBoundaries({ root: REPO_ROOT });
  assert.deepEqual(result.violations, []);
  assert.ok(result.srcFilesChecked > 0);
  assert.ok(result.testConfigFilesChecked > 0);
  assert.equal(result.sharedLeavesChecked, 3);
});

test('CLI prints help and runs cleanly against repository root', () => {
  const help = execFileSync(process.execPath, [CHECKER_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.match(help, /Usage: node scripts\/check-web-ui-boundaries\.mjs/u);

  const run = execFileSync(process.execPath, [CHECKER_SCRIPT], { encoding: 'utf8' });
  assert.match(run, /Checked Web UI boundaries/u);
});

test('allows registered .ts and .js->.ts cross-package leaves plus legal test/config imports', async (t) => {
  const dir = createFixtureRepo(t);
  const result = await checkWebUiBoundaries({ root: dir });
  assert.deepEqual(result.violations, []);
});

test('rejects historical type-only import, inline import(), re-export, dynamic calls, and triple-slash directives in shared leaves', async (t) => {
  const cases = [
    {
      name: 'type-only workspace import (historical regression)',
      code: 'import type { Foo } from "@lesliechan721/aw-plugin-core/manifest";\nexport type Bar = Foo;\n',
      expectedSnippet: '@lesliechan721/aw-plugin-core/manifest',
    },
    {
      name: 'inline import() type query',
      code: 'export type Bar = import("@lesliechan721/aw-plugin-core/manifest").Foo;\n',
      expectedSnippet: '@lesliechan721/aw-plugin-core/manifest',
    },
    {
      name: 're-export from sibling',
      code: 'export { something } from "./other.js";\n',
      expectedSnippet: './other.js',
    },
    {
      name: 'dynamic import call',
      code: 'export const load = (x: string) => import(x);\n',
      expectedSnippet: 'dynamic-import',
    },
    {
      name: 'require call',
      code: 'export const mod = require("node:fs");\n',
      expectedSnippet: 'node:fs',
    },
    {
      name: 'import.meta.resolve call',
      code: 'export const resolved = import.meta.resolve("./other.js");\n',
      expectedSnippet: './other.js',
    },
    {
      name: 'triple-slash reference path',
      code: '/// <reference path="./other.ts" />\nexport type X = number;\n',
      expectedSnippet: 'reference-path',
    },
    {
      name: 'triple-slash reference types',
      code: '/// <reference types="node" />\nexport type X = number;\n',
      expectedSnippet: 'reference-types',
    },
    {
      name: 'triple-slash reference lib',
      code: '/// <reference lib="es2022" />\nexport type X = number;\n',
      expectedSnippet: 'reference-lib',
    },
  ];

  for (const testCase of cases) {
    const dir = createFixtureRepo(t, {
      'packages/cli/src/ui/ui-contract.ts': testCase.code,
    });
    const result = await checkWebUiBoundaries({ root: dir });
    assert.equal(result.violations.length, 1, `Expected 1 violation for ${testCase.name}`);
    assert.equal(result.violations[0].rule, 'shared-leaf-import');
    assert.equal(result.violations[0].file, 'packages/cli/src/ui/ui-contract.ts');
    assert.match(result.violations[0].message, new RegExp(testCase.expectedSnippet.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')));
    assert.match(result.violations[0].remediation, /AssertExact/u);
  }
});

test('rejects unregistered cross-package imports, dist artifacts, workspace packages, Node builtins, dynamic imports, and triple-slash in web-ui/src', async (t) => {
  const dir = createFixtureRepo(t, {
    'packages/plugin-core/dist/index.js': 'export const built = 1;\n',
    'packages/web-ui/src/bad-unregistered.ts': 'export { EXTRA } from "../../plugin-core/src/extra.ts";\n',
    'packages/web-ui/src/bad-dist.ts': 'export { built } from "../../plugin-core/dist/index.js";\n',
    'packages/web-ui/src/bad-workspace.ts': 'import type { X } from "@lesliechan721/aw-plugin-core";\nexport type Y = X;\n',
    'packages/web-ui/src/bad-node-prefixed.ts': 'import fs from "node:fs";\nexport const f = fs;\n',
    'packages/web-ui/src/bad-node-bare.ts': 'import path from "path";\nexport const p = path;\n',
    'packages/web-ui/src/bad-dynamic.ts': 'export const load = (mod: string) => import(mod);\n',
    'packages/web-ui/src/bad-triple-slash.ts': '/// <reference types="node" />\nexport const ok = 1;\n',
  });

  const result = await checkWebUiBoundaries({ root: dir });
  const byFile = new Map(result.violations.map((v) => [v.file, v.rule]));
  assert.equal(byFile.get('packages/web-ui/src/bad-unregistered.ts'), 'web-ui-unregistered-cross-package-import');
  assert.equal(byFile.get('packages/web-ui/src/bad-dist.ts'), 'web-ui-cross-package-artifact');
  assert.equal(byFile.get('packages/web-ui/src/bad-workspace.ts'), 'web-ui-workspace-import');
  assert.equal(byFile.get('packages/web-ui/src/bad-node-prefixed.ts'), 'web-ui-node-builtin');
  assert.equal(byFile.get('packages/web-ui/src/bad-node-bare.ts'), 'web-ui-node-builtin');
  assert.equal(byFile.get('packages/web-ui/src/bad-dynamic.ts'), 'web-ui-dynamic-import');
  assert.equal(byFile.get('packages/web-ui/src/bad-triple-slash.ts'), 'web-ui-triple-slash');
});

test('rejects workspace package and cross-package dist imports in web-ui tests and configs', async (t) => {
  const dir = createFixtureRepo(t, {
    'packages/web-ui/tests/bad-workspace.test.ts': 'import type { Foo } from "@lesliechan721/aw-plugin-core/manifest";\nexport type Bar = Foo;\n',
    'packages/web-ui/tests/bad-dist.test.ts': 'import { built } from "../../plugin-core/dist/index.js";\nexport const b = built;\n',
  });

  const result = await checkWebUiBoundaries({ root: dir });
  const byFile = new Map(result.violations.map((v) => [v.file, v.rule]));
  assert.equal(byFile.get('packages/web-ui/tests/bad-workspace.test.ts'), 'web-ui-test-workspace-import');
  assert.equal(byFile.get('packages/web-ui/tests/bad-dist.test.ts'), 'web-ui-test-workspace-artifact');
});

test('rejects missing, directory, excluded, and unlinked shared leaf registrations in dev-build-cache.mjs', async (t) => {
  const dirMissing = createFixtureRepo(t, {
    'packages/plugin-core/src/plugin-category.ts': null,
    'packages/web-ui/src/utils/category.ts': 'export const ok = 1;\n',
  });
  const missingResult = await checkWebUiBoundaries({ root: dirMissing });
  assert.ok(missingResult.violations.some((v) => v.rule === 'invalid-shared-leaf-registration' && v.file === 'packages/plugin-core/src/plugin-category.ts'));

  const dirFolder = createFixtureRepo(t, {
    'packages/web-ui/src/utils/category.ts': 'export const ok = 1;\n',
  }, ['packages/cli/src/ui/ui-contract.ts', 'packages/plugin-core/src']);
  const folderResult = await checkWebUiBoundaries({ root: dirFolder });
  assert.ok(folderResult.violations.some((v) => v.rule === 'invalid-shared-leaf-registration' && v.file === 'packages/plugin-core/src'));

  const dirExcluded = createFixtureRepo(t, {
    'packages/plugin-core/tests/helper.ts': 'export const h = 1;\n',
    'packages/web-ui/src/utils/category.ts': 'export const ok = 1;\n',
  }, ['packages/cli/src/ui/ui-contract.ts', 'packages/plugin-core/tests/helper.ts']);
  const excludedResult = await checkWebUiBoundaries({ root: dirExcluded });
  assert.ok(excludedResult.violations.some((v) => v.rule === 'invalid-shared-leaf-registration'));

  const dirNoCache = createFixtureRepo(t, {
    'scripts/build/dev-build-cache.mjs': null,
  });
  const noCacheResult = await checkWebUiBoundaries({ root: dirNoCache });
  assert.equal(noCacheResult.violations[0]?.rule, 'missing-dev-build-cache');
});

test('CLI exits non-zero with self-explaining stderr on violation and rejects empty --root', (t) => {
  const dir = createFixtureRepo(t, {
    'packages/cli/src/ui/ui-contract.ts': 'import type { Foo } from "@lesliechan721/aw-plugin-core/manifest";\nexport type Bar = Foo;\n',
  });
  assert.throws(
    () => execFileSync(process.execPath, [CHECKER_SCRIPT, '--root', dir], { encoding: 'utf8', stdio: 'pipe' }),
    (error) => {
      assert.equal(error.status, 1);
      assert.match(error.stderr, /packages\/cli\/src\/ui\/ui-contract\.ts:1 \[shared-leaf-import\]/u);
      assert.match(error.stderr, /Remediation:/u);
      assert.match(error.stderr, /AssertExact/u);
      return true;
    },
  );
  assert.throws(
    () => execFileSync(process.execPath, [CHECKER_SCRIPT, '--root', '   '], { encoding: 'utf8', stdio: 'pipe' }),
    (error) => {
      assert.equal(error.status, 2);
      assert.match(error.stderr, /--root requires a non-empty directory path/u);
      return true;
    },
  );
});

test('rejects shared leaf entry omitted from web-ui inputPaths and symlinked shared leaves', async (t) => {
  const dirUnlinked = createFixtureRepo(t, {
    'scripts/build/dev-build-cache.mjs': [
      'export const WEB_UI_SHARED_SOURCE_PATHS = Object.freeze(["packages/cli/src/ui/ui-contract.ts", "packages/plugin-core/src/plugin-category.ts"]);',
      'export const devBuildCacheContract = {',
      '  schemaVersion: 3,',
      '  webUiSharedSourcePaths: [...WEB_UI_SHARED_SOURCE_PATHS],',
      '  targets: [{ id: "web-ui", inputPaths: ["packages/web-ui/src", "packages/cli/src/ui/ui-contract.ts"] }],',
      '};',
    ].join('\n'),
  });
  const unlinkedResult = await checkWebUiBoundaries({ root: dirUnlinked });
  assert.ok(unlinkedResult.violations.some((v) => v.rule === 'invalid-shared-leaf-registration' && /missing from web-ui target inputPaths/u.test(v.message)));

  if (process.platform !== 'win32') {
    const dirSymlink = createFixtureRepo(t);
    const targetPath = path.join(dirSymlink, 'packages/plugin-core/src/extra.ts');
    const linkPath = path.join(dirSymlink, 'packages/plugin-core/src/plugin-category.ts');
    fs.rmSync(linkPath);
    fs.symlinkSync(targetPath, linkPath);
    const symlinkResult = await checkWebUiBoundaries({ root: dirSymlink });
    assert.ok(symlinkResult.violations.some((v) => v.rule === 'invalid-shared-leaf-registration' && /symbolic link/u.test(v.message)));
  }
});
