import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkGithubWorkflows, formatViolation } from './check-github-workflows.mjs';
import { parseStrictGithubYaml } from './lib/github-workflow-yaml.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkerScript = path.join(repoRoot, 'scripts', 'check-github-workflows.mjs');

function makeFixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-github-workflows-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return root;
}

function runChecker(args = []) {
  return spawnSync(process.execPath, [checkerScript, ...args], { encoding: 'utf8' });
}

test('current repository passes strict GitHub Actions YAML guard with zero violations', () => {
  const result = checkGithubWorkflows({ root: repoRoot });
  assert.deepEqual(
    result.violations,
    [],
    result.violations.map((v) => formatViolation(v)).join('\n'),
  );
  assert.ok(result.workflowsChecked >= 9, `expected >= 9 workflows, got ${result.workflowsChecked}`);
  assert.ok(result.actionsChecked >= 4, `expected >= 4 actions, got ${result.actionsChecked}`);
  assert.equal(result.filesChecked, result.workflowsChecked + result.actionsChecked);
});

test('CLI rejects unwrapped !cancelled() and space-separated ! tags with actionable diagnostics', (t) => {
  for (const [label, lineText, expectedTag] of [
    ['bare !cancelled()', "if: !cancelled() && (needs.a.result == 'success')", '"!cancelled()"'],
    ['space-separated !', "if: ! cancelled() && (needs.a.result == 'success')", '"!"'],
  ]) {
    const root = makeFixture(t, {
      '.github/workflows/release.yml': [
        'name: Release',
        'on: workflow_dispatch',
        'jobs:',
        '  prepare:',
        '    runs-on: ubuntu-latest',
        `    ${lineText}`,
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n'),
    });
    const res = runChecker(['--root', root]);
    assert.equal(res.status, 1, `expected exit 1 for ${label}, stderr=${res.stderr}`);
    assert.match(res.stderr, /\.github\/workflows\/release\.yml:6 \[yaml-explicit-tag\]/u, res.stderr);
    assert.ok(res.stderr.includes(expectedTag), `expected ${expectedTag} in stderr: ${res.stderr}`);
    assert.ok(res.stderr.includes('${{ ... }}'), `expected remediation hint in stderr: ${res.stderr}`);
  }
});

test('CLI rejects duplicate keys, syntax errors, multi-document streams, and empty/non-mapping roots', (t) => {
  const cases = [
    [
      'duplicate keys',
      '.github/workflows/dup.yml',
      'name: CI\njobs:\n  build:\n    runs-on: ubuntu-latest\n  build:\n    runs-on: macos-latest\n',
      /\.github\/workflows\/dup\.yml:5 \[yaml-syntax-error\].*DUPLICATE_KEY/u,
    ],
    [
      'syntax error',
      '.github/workflows/broken.yml',
      'name: CI\njobs:\n  build: [1, 2\n',
      /\.github\/workflows\/broken\.yml:\d+ \[yaml-syntax-error\]/u,
    ],
    [
      'multi-document stream',
      '.github/workflows/multi.yml',
      'name: A\n---\nname: B\n',
      /\.github\/workflows\/multi\.yml:2 \[yaml-syntax-error\].*MULTIPLE_DOCS/u,
    ],
    [
      'comment-only empty document',
      '.github/workflows/empty.yml',
      '# intentionally empty\n',
      /\.github\/workflows\/empty\.yml:1 \[yaml-non-mapping-root\]/u,
    ],
    [
      'top-level sequence',
      '.github/workflows/list.yml',
      '- step: one\n',
      /\.github\/workflows\/list\.yml:1 \[yaml-non-mapping-root\]/u,
    ],
  ];

  for (const [label, relFile, content, pattern] of cases) {
    const root = makeFixture(t, { [relFile]: content });
    const res = runChecker(['--root', root]);
    assert.equal(res.status, 1, `expected exit 1 for ${label}, stderr=${res.stderr}`);
    assert.match(res.stderr, pattern, `unexpected stderr for ${label}: ${res.stderr}`);
  }
});

test('CLI validates nested composite actions and allows comments, block scalars, and wrapped expressions', (t) => {
  const validRoot = makeFixture(t, {
    '.github/workflows/ci.yml': [
      '# Comment containing !cancelled() and ! foo must never false-positive',
      'name: CI',
      'on: push',
      'jobs:',
      '  verify:',
      '    runs-on: ubuntu-latest',
      "    if: ${{ !cancelled() && github.event_name == 'push' }}",
      '    steps:',
      '      - uses: ./.github/actions/nested/setup',
      '      - run: |',
      '          if ! test -f missing; then',
      "            node -e 'console.log({ ok: true })'",
      '          fi',
      '',
    ].join('\n'),
    '.github/actions/nested/setup/action.yml': [
      'name: Setup',
      'runs:',
      '  using: composite',
      '  steps:',
      "    - if: ${{ !cancelled() }}",
      '      shell: bash',
      '      run: echo ready',
      '',
    ].join('\n'),
  });
  const okRes = runChecker(['--root', validRoot]);
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.match(okRes.stdout, /Checked 2 GitHub Actions YAML files \(1 workflows, 1 actions\)\./u);

  const badActionRoot = makeFixture(t, {
    '.github/workflows/ci.yml': 'name: CI\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n',
    '.github/actions/nested/setup/action.yaml': 'name: Setup\nruns:\n  using: composite\n  steps:\n    - if: ! inputs.skip\n      shell: bash\n      run: echo bad\n',
  });
  const badRes = runChecker(['--root', badActionRoot]);
  assert.equal(badRes.status, 1, badRes.stderr);
  assert.match(badRes.stderr, /\.github\/actions\/nested\/setup\/action\.yaml:5 \[yaml-explicit-tag\]/u);
});

test('CLI fails closed on missing or empty workflow directories and invalid arguments', (t) => {
  const missingRoot = makeFixture(t, { 'README.md': '# empty\n' });
  const missingRes = runChecker(['--root', missingRoot]);
  assert.equal(missingRes.status, 1, missingRes.stderr);
  assert.match(missingRes.stderr, /\.github\/workflows \[missing-workflow-dir\]/u);

  const emptyWorkflowsRoot = makeFixture(t, { '.github/workflows/README.txt': 'not yaml\n' });
  const emptyRes = runChecker(['--root', emptyWorkflowsRoot]);
  assert.equal(emptyRes.status, 1, emptyRes.stderr);
  assert.match(emptyRes.stderr, /\.github\/workflows \[empty-workflow-dir\]/u);

  const helpRes = runChecker(['--help']);
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /Usage: node scripts\/check-github-workflows\.mjs/u);

  const badRootRes = runChecker(['--root', path.join(missingRoot, 'does-not-exist')]);
  assert.equal(badRootRes.status, 2, badRootRes.stderr);

  const badFlagRes = runChecker(['--unknown-flag']);
  assert.equal(badFlagRes.status, 2, badFlagRes.stderr);
});

test('parseStrictGithubYaml strips UTF-8 BOM and deduplicates TAG_RESOLVE_FAILED against explicit tag', () => {
  const ok = parseStrictGithubYaml('\uFEFFname: BOM\njobs: {}\n', { file: 'bom.yml' });
  assert.deepEqual(ok.violations, []);
  assert.deepEqual(ok.value, { name: 'BOM', jobs: {} });

  const bad = parseStrictGithubYaml('jobs:\n  a:\n    if: !cancelled() && true\n', { file: 'bad.yml' });
  assert.equal(bad.value, null);
  assert.equal(bad.violations.length, 1);
  assert.equal(bad.violations[0].rule, 'yaml-explicit-tag');
  assert.equal(bad.violations[0].line, 3);
});
