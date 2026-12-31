import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-secret-literals.mjs', import.meta.url));
const repoRoot = path.resolve(path.dirname(script), '..');
const token = 'hf_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH';
const bad = `use('${token}');`;
const tag = '// secret-literal-ok: synthetic fixture';
const temporary = tag + ' (until: 2026-06-01; approved-by: #123)';
const fixture = tag + ' (remove-when: fixture retired)';

function workspace(t, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'secret-literals-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(files)) {
    const dest = path.join(root, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, source);
  }
  return root;
}

function run(root, status, args = [], today = '2026-06-01') {
  const result = spawnSync(process.execPath, [script, '--root', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, AW_GUARD_TODAY: today },
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.ok(!result.stderr.includes(token));
  return result.stderr || result.stdout;
}

test('reports every credential family and actionable guidance without echoing credentials', (t) => {
  const samples = [
    ['hf-token', token],
    ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'].map((prefix) => ['github-token', prefix + 'A'.repeat(20)]),
    ['gitlab-token', 'glpat-' + 'ab_-'.repeat(4) + 'c'],
    ...['AKIA', 'ASIA'].map((prefix) => ['aws-access-key', prefix + '1'.repeat(16)]),
    ...['sk-proj-', 'sk-live-', 'sk_live_'].map((prefix) => ['openai-or-stripe-key', prefix + 'a'.repeat(16)]),
    ...['b', 'a', 'p', 'r', 's'].map((kind) => ['slack-token', 'xox' + kind + '-' + 'a'.repeat(16)]),
    ['webhook-secret', 'whsec_' + '0'.repeat(16)],
    ['private-key-header', '-----BEGIN RSA ' + 'PRIVATE KEY-----'],
  ];
  const root = workspace(t, {
    'scripts/check-secret-literals.test.mjs': samples.map(([, value]) => `use("prefix ${value}");`).join('\n'),
  });
  const output = run(root, 1);
  samples.forEach(([rule], index) => {
    assert.ok(output.includes(`scripts/check-secret-literals.test.mjs:${index + 1} [${rule}]`));
  });
  assert.match(output, /runtime.*'hf_' \+ '.*environment variables.*secret manager/u);
  assert.match(output, /until: YYYY-MM-DD; approved-by:/u);
  assert.match(output, /remove-when:/u);
});

test('ignores comments, regexes, runtime assembly, excluded trees and only the guard itself', (t) => {
  const files = {
    'scripts/check-secret-literals.mjs': bad,
    'other/file.ts': bad,
    'packages/readme.md': bad,
    'plugins/test.js': [
      `// ${bad}`, `/* ${bad} */`, `use(/${token}/u);`, `use('hf_' + '${token.slice(3)}');`,
      `use(\`hf_\${name}${token.slice(3)}\`);`, `use("x${token}");`, `use('hf_${'a'.repeat(19)}');`,
    ].join('\n'),
  };
  for (const dir of ['node_modules', 'dist', 'plugins-dist', '.git', 'coverage', '.release']) {
    files[`plugins/nested/${dir}/file.ts`] = bad;
  }
  assert.match(run(workspace(t, files), 0), /Checked 1 JS\/TS/u);
});

test('locates JSX attributes and every static template segment on physical lines', (t) => {
  const root = workspace(t, {
    'packages/a.tsx': `const x = <X title="${token}" />;\u2028use(\`${token}\`);`,
    'plugins/b.cjs': `use(\`\r\n${token}\${x}\n${token}\${y}\u2028${token}\`);`,
  });
  const output = run(root, 1);
  for (const location of ['packages/a.tsx:1', 'packages/a.tsx:2', 'plugins/b.cjs:2', 'plugins/b.cjs:3', 'plugins/b.cjs:4']) {
    assert.ok(output.includes(location + ' [hf-token]'), output);
  }
});

test('form A expires after its UTC deadline and CLI date wins over environment', (t) => {
  const root = workspace(t, { 'packages/a.ts': temporary + '\n' + bad });
  run(root, 0);
  assert.match(run(root, 1, [], '2026-06-02'), /a\.ts:1 .*Expired/u);
  run(root, 0, ['--today', '2026-05-31'], 'invalid');
  assert.match(run(root, 2, ['--today', '2026-02-30']), /Invalid --today/u);
  assert.match(run(root, 2, [], '2026-6-1'), /Invalid AW_GUARD_TODAY/u);
});

test('audits missing reasons, fields, conditions and impossible waiver dates even without a hit', (t) => {
  const invalid = [
    tag, tag + ' (until: 2026-07-01)', tag + ' (approved-by: owner)',
    temporary.replace('#123', ' '), temporary.replace('synthetic fixture', ''),
    temporary.replace('06-01', '02-30'), fixture.replace('fixture retired', ' '),
  ];
  const output = run(workspace(t, { 'scripts/a.test.js': invalid.join('\n') }), 1);
  assert.equal(output.match(/\[invalid-waiver\]/gu)?.length, invalid.length);
  assert.match(output, /Invalid until date/u);
});

test('form B only allows test and fixture paths', (t) => {
  const files = {};
  for (const file of ['tests/a.ts', '__tests__/a.js', 'fixtures/a.mjs', 'a.test.js', 'a.spec.ts', 'a_test.cjs']) {
    files['packages/' + file] = fixture + '\n' + bad;
  }
  run(workspace(t, files), 0);
  const output = run(workspace(t, { 'packages/contest/a.ts': bad + ' ' + fixture }), 1);
  assert.match(output, /a\.ts:1 .*Use form A/u);
});

test('only actual standalone comments waive the next line, and only the immediate one', (t) => {
  const root = workspace(t, {
    'scripts/a.js': [bad + ' ' + temporary, bad, temporary, '', bad, 'use(`', temporary, token + '`);'].join('\n'),
  });
  const output = run(root, 1);
  assert.deepEqual([...output.matchAll(/a\.js:(\d+) \[hf-token\]/gu)].map((m) => m[1]), ['2', '5', '8']);
});

test('rejects missing and non-directory roots and documents overrides', (t) => {
  const root = workspace(t, { 'file.js': '' });
  for (const name of ['missing', 'file.js']) {
    assert.match(run(path.join(root, name), 2), /Invalid --root.*directory/u);
  }
  assert.match(run(root, 0, ['--help']), /--today.*AW_GUARD_TODAY/u);
});

test('catches raw templates, multiline escaped prefixes, and JSX text without duplicate reports', (t) => {
  const ghp = 'ghp_' + 'A'.repeat(20);
  const akia = 'AKIA' + '1'.repeat(16);
  const pem = '-----BEGIN RSA ' + 'PRIVATE KEY-----';
  const root = workspace(t, {
    'packages/raw.ts': [
      `const a = String.raw\`C:\\tmp\\${token}\`;`,
      `const b = String.raw\`C:\\tmp\\${ghp}\${x}\\${akia}\`;`,
      `const c = \`line 1\nprefix\\n${token}\nBearer\\t${ghp}\nkey=\\r${akia}\`;`,
    ].join('\n'),
    'packages/view.tsx': [
      `export const A = () => <div>${token}</div>;`,
      `export const B = () => <pre>${pem}</pre>;`,
    ].join('\n'),
  });
  const output = run(root, 1);
  assert.deepEqual([...output.matchAll(/packages\/raw\.ts:(\d+) \[([^\]]+)\]/gu)].map((m) => `${m[1]}:${m[2]}`), [
    '1:hf-token',
    '2:github-token',
    '2:aws-access-key',
    '4:hf-token',
    '5:github-token',
    '6:aws-access-key',
  ]);
  assert.deepEqual([...output.matchAll(/packages\/view\.tsx:(\d+) \[([^\]]+)\]/gu)].map((m) => `${m[1]}:${m[2]}`), [
    '1:hf-token',
    '2:private-key-header',
  ]);
});

test('skips non-directory or symlinked scan roots without crashing or escaping --root', (t) => {
  const outside = workspace(t, { 'leak.ts': bad, 'skills/nested-leak.mjs': bad });
  const root = workspace(t, {
    packages: 'not a directory',
    'scripts/hit.ts': bad,
  });
  symlinkSync(outside, path.join(root, 'plugins'), process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(outside, path.join(root, '.agents'), process.platform === 'win32' ? 'junction' : 'dir');
  const output = run(root, 1);
  assert.match(output, /scripts\/hit\.ts:1 \[hf-token\]/u);
  assert.ok(!output.includes('leak.ts'), output);
  assert.ok(!output.includes('nested-leak.mjs'), output);
});

test('scans native-tools and .agents/skills for secret literals', (t) => {
  const root = workspace(t, {
    'native-tools/windows-job/helper.mjs': bad,
    '.agents/skills/demo/scripts/verify.mjs': bad,
  });
  const output = run(root, 1);
  assert.match(output, /native-tools\/windows-job\/helper\.mjs:1 \[hf-token\]/u);
  assert.match(output, /\.agents\/skills\/demo\/scripts\/verify\.mjs:1 \[hf-token\]/u);
});

test('passes on the real repository', () => {
  const result = spawnSync(process.execPath, [script, '--root', repoRoot], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^Checked [1-9]\d* JS\/TS files for secret literals\.$/m);
});
