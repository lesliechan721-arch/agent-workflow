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

test('bare-mkdtemp requires the shared helper even for namespaced package calls', (t) => {
  const calls = 'await fs.mkdtemp(prefix);\nmkdtempSync(path.toNamespacedPath(prefix));';
  const root = makeFixture(t, {
    'packages/cli/src/temp.ts': calls,
    'packages/agent-skill-eval/src/temp.ts': calls,
    'packages/plugin-core/src/other.ts': calls,
    'packages/plugin-core/src/fs-entries.ts': calls,
    'packages/process-runtime/src/temp.ts': 'await fs.mkdtemp(prefix);\nawait fs.mkdtemp(path.win32.toNamespacedPath(prefix));',
    'packages/cli/tests/temp.ts': calls,
    'packages/cli/src/temp.test.ts': calls,
    'packages/cli/src/waived.ts': 'mkdtemp(prefix); // cross-os-path-ok: platform fixture',
  });
  const { violations } = checkCrossOsPaths({ root });
  assert.equal(violations.length, 7);
  const expectedEntries = [
    ['cli', 'temp.ts', '@lesliechan721/aw-plugin-core/fs-entries'],
    ['agent-skill-eval', 'temp.ts', './common.js'],
    ['plugin-core', 'other.ts', './fs-entries.js'],
  ];
  for (const [pkg, file, entry] of expectedEntries) {
    const hits = violations.filter((hit) => hit.file === `packages/${pkg}/src/${file}`);
    assert.deepEqual(hits.map(({ line }) => line), [1, 2]);
    for (const hit of hits) {
      assert.equal(hit.rule, 'bare-mkdtemp');
      assert.ok(hit.message.includes('createOrdinaryTempDir(parentDir, prefix)'));
      assert.ok(hit.message.includes(entry));
    }
  }
  const runtimeHits = violations.filter((hit) => hit.file === 'packages/process-runtime/src/temp.ts');
  assert.deepEqual(runtimeHits.map(({ line }) => line), [1]);
  assert.match(runtimeHits[0].message, /path\.toNamespacedPath.*ordinary path/u);
});

test('bare-mkdtemp checks each plugin call prefix independently and skips non-production code', (t) => {
  const root = makeFixture(t, {
    'plugins/example/commands/main.mjs': [
      'await mkdtemp(prefix);',
      'fs.mkdtempSync(',
      '  path.win32.toNamespacedPath(prefix),',
      ');',
      'await mkdtemp(toNamespacedPath(prefix)); fs.mkdtempSync(prefix);',
      'await mkdtemp(prefix); // cross-os-path-ok: POSIX only',
    ].join('\n'),
    'plugins/example/commands/tests/main.mjs': 'mkdtemp(prefix);',
    'plugins/example/commands/main.test.mjs': 'mkdtemp(prefix);',
    'plugins/example/commands/fixtures/main.mjs': 'mkdtemp(prefix);',
    'plugins/example/commands/evals/main.mjs': 'mkdtemp(prefix);',
    'plugins/example/scripts/main.mjs': 'mkdtemp(prefix);',
  });
  const { violations } = checkCrossOsPaths({ root });
  assert.deepEqual(violations.map(({ line }) => line), [1, 5]);
  for (const hit of violations) {
    assert.equal(hit.rule, 'bare-mkdtemp');
    assert.match(hit.message, /path\.toNamespacedPath.*ordinary path/u);
  }
});
