import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

test('current repository passes cross-OS path checks with exact LEGACY_BASELINE and zero violations', () => {
  assert.deepEqual(LEGACY_BASELINE, {
    '.agents/skills/verify-agent-workflows/scripts/verify-aw.mjs::git-os-devnull': 1,
  });
  const result = checkCrossOsPaths({ root: repoRoot, baseline: LEGACY_BASELINE });
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.staleBaseline, []);
  assert.ok(result.filesChecked > 100);

  const withoutBaseline = checkCrossOsPaths({ root: repoRoot, baseline: null });
  assert.deepEqual(
    withoutBaseline.violations.map(({ file, rule }) => `${file}::${rule}`),
    ['.agents/skills/verify-agent-workflows/scripts/verify-aw.mjs::git-os-devnull'],
  );
});

function assertWaiverExamples(message) {
  assert.match(message, /\/\/ cross-os-path-ok: .+ \(until: YYYY-MM-DD; approved-by: <owner-or-pr>\)/u);
  assert.match(message, /\/\/ cross-os-path-ok: .+ \(remove-when: .+\)/u);
}

test('malformed waivers report their own lines even without a path violation and cannot waive code', (t) => {
  const file = 'scripts/example.test.mjs';
  const root = makeFixture(t, {
    [file]: [
      '// cross-os-path-ok: legacy reason',
      'const env = { GIT_CONFIG_GLOBAL: os.devNull };',
      '// cross-os-path-ok: (until: 2026-12-30; approved-by: team)',
      '// cross-os-path-ok: reason until: 2026-12-30; approved-by: team',
      '// cross-os-path-ok: reason (until: 2026-12-30)',
      '// cross-os-path-ok: reason (until: 2026-12-30; approved-by:   )',
      '// cross-os-path-ok: reason (remove-when:   )',
      '// cross-os-path-ok:',
      '// cross-os-path-ok',
      '// cross-os-path-ok missing colon (until: 2026-12-30; approved-by: team)',
    ].join('\n'),
  });
  const { violations } = checkCrossOsPaths({ root, today: '2026-01-01' });
  assert.deepEqual(violations.filter(hit => hit.rule === 'invalid-waiver').map(hit => hit.line), [1, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(violations.some(hit => hit.rule === 'git-os-devnull' && hit.line === 2));
  for (const hit of violations) {
    assert.equal(hit.file, file);
    assertWaiverExamples(hit.message);
  }
});

test('waiver text in strings and block comments cannot suppress a finding or trigger a diagnostic', (t) => {
  const root = makeFixture(t, {
    'scripts/example.mjs': [
      'const sample = "// cross-os-path-ok: example (until: 2026-03-01; approved-by: team)";',
      'const env = { GIT_CONFIG_GLOBAL: os.devNull };',
      '/* // cross-os-path-ok: legacy reason */',
      'const hooks = { "core.hooksPath": os.devNull };',
    ].join('\n'),
  });
  const { violations } = checkCrossOsPaths({ root, today: '2026-01-01' });
  assert.deepEqual(violations.map(({ line, rule }) => [line, rule]), [[2, 'git-os-devnull'], [4, 'git-os-devnull']]);
});

test('until accepts only real calendar dates and expires strictly after the UTC deadline', (t) => {
  const invalid = ['2026-02-30', '2026-13-01', '2026-2-01', '1900-02-29', '2026-04-31', '0000-01-01'];
  const dates = [...invalid, '2000-02-29', '2020-01-01'];
  const root = makeFixture(t, {
    'scripts/debt.mjs': dates.map(date =>
      `// cross-os-path-ok: migration (until: ${date}; approved-by: #42)`).join('\n'),
  });
  const { violations } = checkCrossOsPaths({ root, today: '2000-02-29' });
  assert.deepEqual(violations.map(hit => hit.line), [1, 2, 3, 4, 5, 6]);
  for (const hit of violations) {
    assert.equal(hit.rule, 'invalid-waiver');
    assert.ok(hit.message.includes(invalid[hit.line - 1]));
  }
  for (const [today, expired] of [
    ['2000-03-01', [7]], ['2020-01-01', [7]], ['2020-01-02', [7, 8]],
  ]) {
    const result = checkCrossOsPaths({ root, today });
    assert.deepEqual(result.violations.filter(hit => hit.rule === 'expired-waiver').map(hit => hit.line), expired);
  }
});

test('remove-when applies only to test and fixture directories or test filenames', (t) => {
  const allowed = ['tests/unit/a.ts', '__tests__/a.ts', 'fixtures/a.js', 'a.test.mjs', 'a_test.ts', 'a.spec.cjs'];
  const denied = ['a.ts', 'contests/a.ts', 'fixtures-old/a.ts', 'a.test.dir/a.ts', 'evals/a.ts'];
  const sample = 'const env = { GIT_CONFIG_GLOBAL: os.devNull }; // cross-os-path-ok: git test (remove-when: Git accepts os.devNull)';
  const root = makeFixture(t, Object.fromEntries(
    [...allowed, ...denied].map(file => [`packages/cli/src/${file}`, sample]),
  ));
  const { violations } = checkCrossOsPaths({ root, today: '9999-12-31' });
  assert.equal(violations.length, denied.length * 2);
  for (const file of denied) {
    const hits = violations.filter(hit => hit.file === `packages/cli/src/${file}` && hit.line === 1);
    assert.deepEqual(hits.map(hit => hit.rule).sort(), ['git-os-devnull', 'waiver-scope']);
    const error = hits.find(hit => hit.rule === 'waiver-scope');
    assert.match(error.message, /use form A/iu);
    assertWaiverExamples(error.message);
  }
});

function runChecker(root, args = [], envToday) {
  const env = { ...process.env };
  if (envToday === undefined) delete env.AW_GUARD_TODAY;
  else env.AW_GUARD_TODAY = envToday;
  return spawnSync(process.execPath, [checkerScript, '--root', root, ...args], { env, encoding: 'utf8' });
}

test('CLI applies --today over AW_GUARD_TODAY over the system UTC date', (t) => {
  const root = makeFixture(t, {
    'packages/cli/src/debt.ts': 'mkdtemp(prefix); // cross-os-path-ok: migrating (until: 2020-01-01; approved-by: cli)',
  });
  const before = new Date().toISOString().slice(0, 10);
  const expired = runChecker(root);
  const after = new Date().toISOString().slice(0, 10);
  assert.equal(expired.status, 1);
  assert.match(expired.stderr, /packages\/cli\/src\/debt.ts:1 \[expired-waiver\].*2020-01-01/u);
  assert.ok(expired.stderr.includes(before) || expired.stderr.includes(after));
  assert.match(expired.stderr, /\[bare-mkdtemp\]/u);
  assertWaiverExamples(expired.stderr);

  for (const result of [
    runChecker(root, [], '2019-12-31'),
    runChecker(root, ['--today', '2019-12-31']),
    runChecker(root, ['--today', '2020-01-01'], '2020-01-02'),
  ]) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Checked 1 JS\/TS/u);
  }
  const overridden = runChecker(root, ['--today', '2020-01-02'], '2019-12-31');
  assert.equal(overridden.status, 1);
  assert.match(overridden.stderr, /\[expired-waiver\].*2020-01-02/u);
});

test('invalid date overrides fail before scanning and identify the offending input', (t) => {
  const root = makeFixture(t, { 'packages/cli/src/bad.ts': 'mkdtemp(prefix);' });
  for (const [args, envToday, source] of [
    [['--today', '2026-02-30'], '2019-12-31', '--today'],
    [['--today', '2026-1-01'], undefined, '--today'],
    [['--today'], undefined, '--today'],
    [[], '2026-13-01', 'AW_GUARD_TODAY'],
    [[], '', 'AW_GUARD_TODAY'],
  ]) {
    const result = runChecker(root, args, envToday);
    assert.ok(result.status > 0);
    assert.ok(result.stderr.includes(source), result.stderr);
    assert.match(result.stderr, /YYYY-MM-DD/u);
    assert.doesNotMatch(result.stderr, /bare-mkdtemp/u);
  }
  assert.throws(() => checkCrossOsPaths({ root, today: '2026-02-30' }), /YYYY-MM-DD/u);
});

test('CLI help explains the UTC overrides and both forms of waiver', (t) => {
  const result = runChecker(makeFixture(t, {}), ['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--today YYYY-MM-DD/u);
  assert.match(result.stdout, /AW_GUARD_TODAY/u);
  assert.match(result.stdout, /UTC/u);
  assertWaiverExamples(result.stdout);
});

test('scanner terminates on whitespace-only JSX and missing template tails', (t) => {
  const jsx = 'const view = <div>\n  <span>hello</span>\n</div>;\nconst pair = <div>{a} {b}</div>;\nconst empty = <div>\n</div>;';
  const root = makeFixture(t, {
    'scripts/view.tsx': jsx,
    'scripts/view.js': jsx,
    'scripts/recovery.ts': 'const x = `hello ${foo;\nconst y = 1;',
  });
  const run = spawnSync(process.execPath, [checkerScript, '--root', root], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Checked 3 JS\/TS/u);
});

test('multiline JSX attributes cannot create diagnostic comments or hide code', (t) => {
  const jsx = [
    'const a = <div title="line 1\n // cross-os-path-ok: fake\n end" />;',
    'const b = <div title="doc:\n// cross-os-path-ok: fake (until: 2099-01-01; approved-by: cli)\n" />; const env = { GIT_CONFIG_GLOBAL: os.devNull };',
    "const c = <div title='line1\n/* unclosed\nline3' />;",
    'const hooks = { "core.hooksPath": os.devNull };',
  ].join('\n');
  const root = makeFixture(t, { 'scripts/a.tsx': jsx, 'scripts/b.js': jsx });
  const { violations } = checkCrossOsPaths({ root, today: '2026-12-16' });
  assert.deepEqual(violations.map(({ file, line, rule }) => [file, line, rule]),
    ['scripts/a.tsx', 'scripts/b.js'].flatMap(file => [[file, 6, 'git-os-devnull'], [file, 10, 'git-os-devnull']]));
});

test('Unicode separators preserve string tokens and align comment and code lines', (t) => {
  for (const sep of ['\u2028', '\u2029']) {
    const root = makeFixture(t, {
      'scripts/unicode.ts': "const s = 'a" + sep + "//'; const r = path.relative(a, b).startsWith('..');\r\n"
        + '/* multi' + sep + 'line */ // cross-os-path-ok: reason (until: 2099-01-01; approved-by: cli)' + sep
        + 'const waived = { GIT_CONFIG_GLOBAL: os.devNull };\r// comment' + sep
        + 'const bad = { GIT_CONFIG_GLOBAL: os.devNull };',
    });
    const { violations } = checkCrossOsPaths({ root, today: '2026-12-16' });
    assert.deepEqual(violations.map(({ line, rule }) => [line, rule]), [
      [2, 'bare-dotdot-prefix'], [2, 'missing-is-absolute'], [7, 'git-os-devnull'],
    ]);
  }
});

test('regex literals and division preserve real waiver comments and their line numbers', (t) => {
  const root = makeFixture(t, {
    'scripts/patterns.ts': [
      'const invalid = /\\s|[;&|<>`]/;', // manifest-contract.ts
      '// cross-os-path-ok: expired debt (until: 2020-01-01; approved-by: cli)',
      '// cross-os-path-ok: malformed',
      '// const env = { GIT_CONFIG_GLOBAL: os.devNull };',
      'const tick = /`/u; // cross-os-path-ok: malformed',
      "const quote = /'/u; // cross-os-path-ok: malformed",
      'const double = /"/u; // cross-os-path-ok: malformed',
      'if (ok) /[/\'"`]/u.test(text); // cross-os-path-ok: malformed',
      'const ratio = total / count / 2; // cross-os-path-ok: malformed',
      'const n = size() / /`/u.exec(text).length; // cross-os-path-ok: malformed',
    ].join('\r\n'),
  });
  const { violations } = checkCrossOsPaths({ root, today: '2026-12-16' });
  assert.deepEqual(violations.map(({ line, rule }) => [line, rule]), [
    [2, 'expired-waiver'], ...[3, 5, 6, 7, 8, 9, 10].map(line => [line, 'invalid-waiver']),
  ]);
});

test('nested templates distinguish literal waiver examples from comments inside expressions', (t) => {
  const root = makeFixture(t, {
    'scripts/templates.mjs': [
      'const s = `a ${`// cross-os-path-ok: fake`} b`;',
      'const nested = `a ${({ key: `x ${',
      '  /* // cross-os-path-ok: fake */ /`/.test(value) // cross-os-path-ok: malformed',
      '} // cross-os-path-ok: fake` }).key} b`;',
      'const env = { GIT_CONFIG_GLOBAL: os.devNull };',
    ].join('\n'),
  });
  const { violations } = checkCrossOsPaths({ root, today: '2026-12-16' });
  assert.deepEqual(violations.map(({ line, rule }) => [line, rule]), [[3, 'invalid-waiver'], [5, 'git-os-devnull']]);
});

test('a quote in a regular expression does not hide a later standalone waiver', (t) => {
  const root = makeFixture(t, {
    'scripts/quotes.js': [
      "const quote = /'/u;",
      '// cross-os-path-ok: migration (until: 2020-01-01; approved-by: cli)',
    ].join('\r\n'),
  });
  const { violations } = checkCrossOsPaths({ root, today: '2020-01-02' });
  assert.deepEqual(violations.map(({ line, rule }) => [line, rule]), [[2, 'expired-waiver']]);
});

test('flags slash-only character classes in regex literals and static RegExp patterns', (t) => {
  const root = makeFixture(t, {
    'scripts/example.mjs': String.raw`const a = /[\/]/;
const b = /[\/]+/;
const c = /[/]/;
const d = new RegExp('[\\/]');
const e = RegExp('[/]');
const f = /^[\/]/;`,
  });
  const { violations } = checkCrossOsPaths({ root });
  assert.deepEqual(violations.map(hit => hit.line), [1, 2, 3, 4, 5, 6]);
  for (const hit of violations) {
    assert.equal(hit.rule, 'slash-only-char-class');
    assert.ok(hit.message.includes(String.raw`[\\/]`));
  }
});

test('allows portable classes, plain slashes, examples and waived slash-only classes', (t) => {
  const root = makeFixture(t, {
    'scripts/example.test.mjs': String.raw`
const portable = [/[\\/]/, /[\\\/]/, new RegExp('[\\\\/]')];
const other = [/[^\/]/, /\//g, /https?:\/\//, /\[\/]/, /[[\/]/];
const sample = '/[\/]/'; // new RegExp('[/]')
const a = /[/]/; // cross-os-path-ok: fixture (remove-when: migrated)
// cross-os-path-ok: fixture (remove-when: migrated)
const b = RegExp('[/]');`,
  });
  assert.deepEqual(checkCrossOsPaths({ root }).violations, []);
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
      '// cross-os-path-ok: asserts raw .. rejection before OS resolution (remove-when: raw .. is allowed)',
      'const raw = `${link}${path.sep}..${path.sep}sample`;',
    ].join('\n'),
  });

  const result = checkCrossOsPaths({ root, baseline: null });
  assert.deepEqual(
    result.violations.map((item) => `${item.file}:${item.line}:${item.rule}`),
    ['plugins/demo/scripts/unguarded.test.mjs:4:symlink-dotdot-platform-guard'],
  );
  assertWaiverExamples(result.violations[0].message);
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

test('Git paths reject Windows null literals and local aliases at each use', (t) => {
  const root = makeFixture(t, {
    'scripts/git.ts': [
      "const env = { GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_SYSTEM: `nul` };",
      'process.env.GIT_CONFIG_SYSTEM = "NuL";',
      String.raw`env['GIT_CONFIG_GLOBAL'] = '\\\\.\\nul';`,
      "const hooks = { 'core.hooksPath': '//./NUL' };",
      "git(['-c', 'core.hooksPath=nul']);",
      "const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';",
      'const isolated = { GIT_CONFIG_GLOBAL: nullDevice,',
      "  GIT_CONFIG_KEY_0: 'core.hooksPath',",
      '  GIT_CONFIG_VALUE_0: nullDevice };',
      'git(["-c", `core.hooksPath=${nullDevice}`]);',
      'const device = os.devNull;',
      'env.GIT_CONFIG_SYSTEM = device;',
      "git(['config', 'core.hooksPath', device]);",
    ].join('\n'),
  });
  const { violations } = checkCrossOsPaths({ root, baseline: null });
  assert.deepEqual(violations.map(hit => hit.line), [1, 1, 2, 3, 4, 5, 7, 9, 10, 12, 13]);
  for (const hit of violations) {
    assert.equal(hit.rule, 'git-os-devnull');
    assert.ok(hit.message.includes("Use '/dev/null' instead."));
  }
});

test('Git config pairs require adjacent matching hooks keys and respect value-line waivers', (t) => {
  const root = makeFixture(t, {
    'scripts/git.test.mjs': [
      'const env = {',
      "  GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: 'nul',",
      '  "GIT_CONFIG_KEY_12": "core.hooksPath",',
      '  "GIT_CONFIG_VALUE_12": os.devNull,',
      "  GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_3: 'NUL',",
      "  GIT_CONFIG_KEY_4: 'user.name', GIT_CONFIG_VALUE_4: 'NUL',",
      "  GIT_CONFIG_KEY_5: 'core.hooksPath',",
      '  // cross-os-path-ok: negative case (remove-when: fixture retired)',
      "  GIT_CONFIG_VALUE_5: 'NUL',",
      "  GIT_CONFIG_SYSTEM: 'NUL', // cross-os-path-ok: negative case (remove-when: fixture retired)",
      '};',
      "env.GIT_CONFIG_KEY_1 = 'core.hooksPath';",
      'env.GIT_CONFIG_VALUE_1 = devNull;',
    ].join('\n'),
  });
  const { violations } = checkCrossOsPaths({ root, baseline: null });
  assert.deepEqual(violations.map(hit => hit.line), [2, 4, 13]);
});

test('Git null-device ratchet counts uses independently and shrinks after portable fixes', (t) => {
  const file = 'scripts/git.mjs';
  const key = file + '::git-os-devnull';
  const baseline = { [key]: 1 };
  const scan = value => checkCrossOsPaths({ baseline, root: makeFixture(t, {
    [file]: [
      "function unrelated() { const nullDevice = 'NUL'; }",
      `const nullDevice = '${value}';`,
      "const env = { GIT_CONFIG_GLOBAL: nullDevice, other: 'NUL',",
      "  GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: nullDevice };",
      "env.GIT_CONFIG_SYSTEM = '/dev/null'; log(os.devNull);",
      "git(['-c', 'core.hooksPath=/dev/null']);",
    ].join('\n'),
  }) });
  assert.deepEqual(scan('NUL').violations.map(hit => hit.line), [4]);
  const fixed = scan('/dev/null');
  assert.deepEqual(fixed.violations, []);
  assert.deepEqual(fixed.staleBaseline.map(hit => [hit.key, hit.actual]), [[key, 0]]);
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
    'packages/cli/src/waived.ts': 'mkdtemp(prefix); // cross-os-path-ok: platform fixture (until: 2026-04-01; approved-by: cli)',
  });
  const { violations } = checkCrossOsPaths({ root, today: '2026-03-01' });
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
      'await mkdtemp(prefix); // cross-os-path-ok: POSIX only (until: 2026-04-01; approved-by: plugin)',
    ].join('\n'),
    'plugins/example/commands/tests/main.mjs': 'mkdtemp(prefix);',
    'plugins/example/commands/main.test.mjs': 'mkdtemp(prefix);',
    'plugins/example/commands/fixtures/main.mjs': 'mkdtemp(prefix);',
    'plugins/example/commands/evals/main.mjs': 'mkdtemp(prefix);',
    'plugins/example/scripts/main.mjs': 'mkdtemp(prefix);',
  });
  const { violations } = checkCrossOsPaths({ root, today: '2026-03-01' });
  assert.deepEqual(violations.map(({ line }) => line), [1, 5]);
  for (const hit of violations) {
    assert.equal(hit.rule, 'bare-mkdtemp');
    assert.match(hit.message, /path\.toNamespacedPath.*ordinary path/u);
  }
});

test('inline trailing waiver covers only its own line and does not spill onto the next code line', (t) => {
  const root = makeFixture(t, {
    'packages/demo/tests/inline-scope.test.ts': [
      'import os from "node:os";',
      'import path from "node:path";',
      'const waived = { GIT_CONFIG_GLOBAL: os.devNull }; // cross-os-path-ok: asserts devNull handling (remove-when: test retired)',
      'const leaked = path.relative(a, b).startsWith("..");',
      '// cross-os-path-ok: standalone waiver covers next line (remove-when: test retired)',
      'const standaloneOk = { GIT_CONFIG_GLOBAL: os.devNull };',
    ].join('\n'),
  });
  const { violations } = checkCrossOsPaths({ root, today: '2026-12-16' });
  assert.deepEqual(
    violations.map(({ line, rule }) => [line, rule]),
    [
      [4, 'bare-dotdot-prefix'],
      [4, 'missing-is-absolute'],
    ],
  );
});

test('missing or non-directory --root fails with a clear diagnostic while partial scan subdirs remain allowed', (t) => {
  const root = makeFixture(t, { 'scripts/only-scripts.mjs': 'export const ok = true;\n' });
  const partial = checkCrossOsPaths({ root, baseline: null });
  assert.equal(partial.filesChecked, 1);
  assert.deepEqual(partial.violations, []);

  const missingRoot = path.join(root, 'does-not-exist');
  const fileRoot = path.join(root, 'scripts', 'only-scripts.mjs');
  for (const badRoot of [missingRoot, fileRoot, '', '   ']) {
    assert.throws(() => checkCrossOsPaths({ root: badRoot, baseline: null }), /--root|existing directory/iu);
    const result = runChecker(badRoot);
    assert.equal(result.status, 2, `expected exit 2 for ${JSON.stringify(badRoot)}`);
    assert.match(result.stderr, /Invalid --root/u);
    assert.doesNotMatch(result.stdout, /Checked \d+ JS\/TS/u);
  }
});

test('scans native-tools and .agents/skills and skips symlinked scan roots safely', (t) => {
  const outside = makeFixture(t, { 'skills/escaped.mjs': 'const env = { GIT_CONFIG_GLOBAL: os.devNull };\n' });
  const root = makeFixture(t, {
    'native-tools/windows-job/bad.mjs': 'const env = { GIT_CONFIG_GLOBAL: os.devNull };\n',
    '.agents/skills/demo/scripts/bad.mjs': "const env = { GIT_CONFIG_SYSTEM: 'NUL' };\n",
  });
  const result = checkCrossOsPaths({ root, today: '2026-12-31' });
  assert.equal(result.filesChecked, 2);
  assert.deepEqual(result.staleBaseline, []);
  assert.deepEqual(
    result.violations.map(({ file, line, rule }) => `${file}:${line}:${rule}`),
    [
      'native-tools/windows-job/bad.mjs:1:git-os-devnull',
      '.agents/skills/demo/scripts/bad.mjs:1:git-os-devnull',
    ],
  );

  const symlinkRoot = makeFixture(t, { 'scripts/ok.mjs': 'export const ok = true;\n' });
  fs.symlinkSync(outside, path.join(symlinkRoot, '.agents'), process.platform === 'win32' ? 'junction' : 'dir');
  const symlinkResult = checkCrossOsPaths({ root: symlinkRoot, today: '2026-12-31' });
  assert.equal(symlinkResult.filesChecked, 1);
  assert.deepEqual(symlinkResult.violations, []);
});
