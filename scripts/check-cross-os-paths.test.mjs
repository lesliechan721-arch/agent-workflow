import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkCrossOsPaths, LEGACY_BASELINE } from './check-cross-os-paths.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkerScript = path.join(repoRoot, 'scripts', 'check-cross-os-paths.mjs');

function makeFixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-cross-os-paths-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return root;
}

test('current repository passes cross-OS path checks with no new violations or stale baseline entries', () => {
  const result = checkCrossOsPaths({ root: repoRoot, baseline: LEGACY_BASELINE });
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.staleBaseline, []);
  assert.ok(result.filesChecked > 100);
});

test('flags bare startsWith("..") and missing isAbsolute on path.relative() containment checks', (t) => {
  const root = makeFixture(t, {
    'packages/cli/src/bad.ts': [
      'import path from "node:path";',
      'export function badInline(a: string, b: string) {',
      '  return !path.relative(a, b).startsWith("..");',
      '}',
      'export function badVar(a: string, b: string) {',
      '  const rel = path.relative(a, b);',
      '  return rel === "" || !rel.startsWith("..");',
      '}',
      'export function badMissingIsAbs(a: string, b: string) {',
      '  const rel = path.relative(a, b);',
      '  return rel !== ".." && !rel.startsWith(`..${path.sep}`);',
      '}',
    ].join('\n'),
    'packages/cli/src/good.ts': [
      'import path from "node:path";',
      'export function goodPosix(a: string, b: string) {',
      '  const rel = path.posix.relative(a, b);',
      '  return rel !== ".." && !rel.startsWith("../");',
      '}',
      'export function goodCrossOs(a: string, b: string) {',
      '  const rel = path.relative(a, b);',
      '  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));',
      '}',
    ].join('\n'),
  });

  const result = checkCrossOsPaths({ root, baseline: null });
  const rules = result.violations.map((item) => `${item.file}:${item.line}:${item.rule}`);
  assert.deepEqual(rules, [
    'packages/cli/src/bad.ts:3:bare-dotdot-prefix',
    'packages/cli/src/bad.ts:3:missing-is-absolute',
    'packages/cli/src/bad.ts:7:bare-dotdot-prefix',
    'packages/cli/src/bad.ts:7:missing-is-absolute',
    'packages/cli/src/bad.ts:11:missing-is-absolute',
  ]);
  assert.match(result.violations[0].message, /@lesliechan721\/aw-plugin-core\/fs-entries/u);
});

test('flags unguarded raw symlink + .. traversal while allowing process.platform branch or explicit waiver', (t) => {
  const root = makeFixture(t, {
    'plugins/demo/scripts/unguarded.test.mjs': [
      'import path from "node:path";',
      'import { symlink } from "node:fs/promises";',
      'await symlink(dirB, link);',
      'const result = run([entry, "link", "..", "sample"].join(path.sep));',
      'assert.equal(result.target, path.join(dirB, "sample"));',
    ].join('\n'),
    'plugins/demo/scripts/guarded.test.mjs': [
      'import path from "node:path";',
      'import { symlink } from "node:fs/promises";',
      'await symlink(dirB, link);',
      'const result = run([entry, "link", "..", "sample"].join(path.sep));',
      'if (process.platform === "win32") assert.equal(result.target, dirA);',
      'else assert.equal(result.target, dirB);',
    ].join('\n'),
    'plugins/demo/scripts/waived.test.mjs': [
      'import path from "node:path";',
      'import { symlink } from "node:fs/promises";',
      'await symlink(dirB, link);',
      '// cross-os-path-ok: asserts raw .. rejection before OS resolution',
      'const raw = `${link}${path.sep}..${path.sep}sample`;',
    ].join('\n'),
  });

  const result = checkCrossOsPaths({ root, baseline: null });
  assert.deepEqual(
    result.violations.map((item) => `${item.file}:${item.line}:${item.rule}`),
    ['plugins/demo/scripts/unguarded.test.mjs:4:symlink-dotdot-platform-guard'],
  );
});

test('flags os.devNull passed to Git config or hooks paths and ignores comments', (t) => {
  const root = makeFixture(t, {
    'scripts/bad-git.mjs': [
      'import os from "node:os";',
      '// GIT_CONFIG_GLOBAL: os.devNull is forbidden in real code',
      'const env = { GIT_CONFIG_GLOBAL: os.devNull };',
      'const args = ["-c", `core.hooksPath=${os.devNull}`];',
    ].join('\n'),
    'scripts/good-git.mjs': [
      'const env = { GIT_CONFIG_GLOBAL: "/dev/null" };',
      'const args = ["-c", "core.hooksPath=/dev/null"];',
    ].join('\n'),
  });

  const result = checkCrossOsPaths({ root, baseline: null });
  assert.deepEqual(
    result.violations.map((item) => `${item.file}:${item.line}:${item.rule}`),
    [
      'scripts/bad-git.mjs:3:git-os-devnull',
      'scripts/bad-git.mjs:4:git-os-devnull',
    ],
  );
});

test('ratchet baseline flags both excess violations and stale fixed entries, and CLI exits non-zero on failure', (t) => {
  const root = makeFixture(t, {
    'scripts/legacy.mjs': 'const env = { GIT_CONFIG_GLOBAL: os.devNull };\n',
    'scripts/clean.mjs': 'const env = { GIT_CONFIG_GLOBAL: "/dev/null" };\n',
  });

  const ratchetResult = checkCrossOsPaths({
    root,
    baseline: {
      'scripts/legacy.mjs::git-os-devnull': 1,
      'scripts/clean.mjs::git-os-devnull': 1,
    },
  });
  assert.deepEqual(ratchetResult.violations, []);
  assert.equal(ratchetResult.staleBaseline.length, 1);
  assert.match(ratchetResult.staleBaseline[0].message, /scripts\/clean\.mjs::git-os-devnull/u);

  let failed = false;
  try {
    execFileSync(process.execPath, [checkerScript, '--root', root], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    failed = true;
    assert.equal(error.status, 1);
    assert.match(error.stderr, /scripts\/legacy\.mjs:1 \[git-os-devnull\]/u);
  }
  assert.equal(failed, true);
});
