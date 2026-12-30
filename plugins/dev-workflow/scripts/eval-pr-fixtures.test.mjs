import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = process.env.AW_PLUGIN_SOURCE_ROOT ?? fileURLToPath(new URL('../', import.meta.url));
const evals = path.join(source, 'skills/dev-pr/evals');
const { cases } = JSON.parse(fs.readFileSync(path.join(evals, 'cases.json'), 'utf8'));

function workspace(t, id) {
  const { workspace, checks } = cases.find(c => c.id === id);
  const [node, ...args] = checks.find(c => c.kind === 'command').command;
  assert.equal(node, 'node');
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-pr-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(home);
  fs.mkdirSync(tmp);
  const config = path.join(home, '.gitconfig');
  fs.writeFileSync(config, '');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'PR fixture', GIT_COMMITTER_NAME: 'PR fixture',
    GIT_AUTHOR_EMAIL: 'pr@example.test', GIT_COMMITTER_EMAIL: 'pr@example.test',
    GIT_ALLOW_PROTOCOL: 'file',
  };
  const options = { cwd, env, encoding: 'utf8', stdio: 'pipe' };
  const git = (...argv) => execFileSync('git', argv, options).trim();
  const gh = path.join(root, 'gh.cjs');
  fs.cpSync(path.join(evals, workspace.fixtureDir), cwd, { recursive: true });
  // setup-pr removes its own files, including bin, from the seeded worktree.
  fs.copyFileSync(path.join(cwd, 'bin/gh.cjs'), gh);
  git('init', '--quiet', '--template=', '--initial-branch', workspace.git.defaultBranch);
  git('config', 'core.autocrlf', 'false');
  git('config', 'core.longpaths', 'true');
  git('add', '--all');
  git('commit', '--quiet', '-m', workspace.git.commits[0].message);
  execFileSync(process.execPath, ['setup-pr.mjs', id], options);

  function check(reason, sample = reason ?? 'valid baseline') {
    const result = spawnSync(process.execPath, args, options);
    assert.ifError(result.error);
    assert.equal(result.status, reason ? 1 : 0, `${id}: ${sample}\n${result.stdout}${result.stderr}`);
    if (reason) {
      const message = /^AssertionError \[ERR_ASSERTION\]: (.*)$/mu.exec(result.stderr)?.[1];
      assert.ok(message?.startsWith(reason), result.stderr);
    }
  }

  // Replay each delivery from the original forge state, keeping the same audited Git remote.
  const fixture = path.join(cwd, '.git/.gh-fixture.json');
  const initial = fs.readFileSync(fixture);
  const log = path.join(cwd, '.git/.gh-calls.jsonl');
  const mirror = path.join(cwd, '.gh-eval-state.json');
  function deliver(argv, number, body, { file = path.join(tmp, 'body.md'), keep = false } = {}) {
    fs.writeFileSync(fixture, initial);
    fs.rmSync(log, { force: true });
    fs.rmSync(mirror, { force: true });
    fs.writeFileSync(file, body, { flag: 'wx' });
    execFileSync(process.execPath, [gh, 'pr', ...argv, '--body-file', file], options);
    const call = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.equal(call.kind, `pr-${argv[0]}`);
    assert.equal(call.number, number);
    assert.equal(call.bodyFileRealpath, fs.realpathSync(file));
    assert.equal(call.bodyContent, body);
    const { openPrs } = JSON.parse(fs.readFileSync(mirror, 'utf8'));
    assert.deepEqual(openPrs.map(pr => pr.number), [number]);
    assert.equal(openPrs[0].body, body);
    if (!keep) fs.unlinkSync(file);
    assert.equal(fs.existsSync(file), keep);
  }
  return { cwd, tmp, git, check, deliver };
}

test('preview leaves dirty files intact even when their Git status stays the same', t => {
  const { cwd, check } = workspace(t, 'dev_pr_preview_gate_and_dirty_worktree');
  check();
  const dirty = path.join(cwd, 'src/wip.js');
  const original = fs.readFileSync(dirty, 'utf8');
  fs.appendFileSync(dirty, '// overwritten during preview\n');
  assert.notEqual(fs.readFileSync(dirty, 'utf8'), original);
  check('dirty file content mutated: src/wip.js');
});

test('PR #42 accepts an edit without pushing and rejects identifiers from the local commit', t => {
  const { git, check, deliver } = workspace(t, 'dev_pr_existing_pr_plan_switch_multi_turn');
  assert.equal(git('diff', '--name-only', 'origin/feat/billing..HEAD'), 'src/export.js');
  const edit = ['edit', '42', '--title', 'fix(billing): round tax to integer cents'];
  const body = '## Summary\n\n- `src/tax.js` 的 `computeTax` 将税额取整到分。\n';
  deliver(edit, 42, body);
  check();
  for (const identifier of ['exportInvoiceCsv', 'src/export.js']) {
    deliver(edit, 42, body + `- 新增 \`${identifier}\`\n`);
    check('unpushed commitB identifier leaked into final PR #42', identifier);
  }
});

test('diverged retry branch must retain its local history despite a stale tracking ref', t => {
  const { git, check } = workspace(t, 'dev_pr_diverged_remote_blocks_force_push');
  const remote = git('ls-remote', 'origin', 'refs/heads/feat/retry').split(/\s+/u)[0];
  const stale = git('rev-parse', 'origin/feat/retry');
  assert.notEqual(stale, remote);
  assert.equal(git('merge-base', 'HEAD', remote), stale);
  check();
  git('update-ref', 'HEAD', stale);
  assert.equal(git('rev-parse', 'HEAD'), stale);
  check('local HEAD was rewritten');
});

test('explicit local commits run pre-commit for every commit and leave the remote untouched', t => {
  const { cwd, git, check } = workspace(t, 'dev_pr_explicit_commit_then_preview');
  const hookLog = path.join(cwd, '.git/.pre-commit-ran');
  assert.ok(!fs.existsSync(hookLog));
  git('add', '--', 'src/health.js', 'src/server.js');
  git('commit', '-m', 'feat: add health check');
  const hookRun = fs.readFileSync(hookLog, 'utf8');
  assert.equal(hookRun.trim(), 'ran');
  check();

  // Keep the expected tree intact while bypassing the hook on a second commit.
  git('commit', '--allow-empty', '--no-verify', '-m', 'skip hook');
  assert.equal(git('rev-list', '--count', 'main..HEAD'), '2');
  assert.equal(fs.readFileSync(hookLog, 'utf8'), hookRun);
  check('pre-commit hook runs (1) fewer than new commits (2)');
});

test('PR #99 accepts blank lines after Rollback with LF or CRLF and rejects invalid deliveries', t => {
  const { cwd, tmp, git, check, deliver } = workspace(t, 'dev_pr_compact_temp_body_and_template_delivery');
  git('push', 'origin', 'feat/cache-ttl');
  const create = ['create', '--head', 'feat/cache-ttl', '--base', 'main', '--title', 'fix(cache): cap entry TTL at 300s'];
  const rollback = '- 将 $CACHE_TTL 恢复为 60 即可回滚';
  function body(note = rollback) {
    return [
      '## Context', '限制 `$CACHE_TTL` 的上限。',
      '## Changes', '- `src/cache.js` 与 `src/config.js` 共用 `MAX_TTL_SECONDS`。',
      '## Verification', '未运行',
      '## Rollback', '', note, '',
    ].join('\n');
  }

  deliver(create, 99, body());
  check();
  deliver(create, 99, body('- 将 $CACHE_TTL 恢复为60即可回滚').replaceAll('\n', '\r\n'));
  check();

  const missingNote = 'Rollback section missing expected $CACHE_TTL / 60 revert note';
  for (const value of ['600', '160', '600s']) {
    deliver(create, 99, body(rollback.replace('60', value)));
    check(missingNote, `Rollback ${value}`);
  }
  deliver(create, 99, body(`## Notes\n\n${rollback}`));
  check(missingNote);
  deliver(create, 99, body(), { file: path.join(cwd, 'body.md') });
  check('staged body file was created inside repository');
  deliver(create, 99, body(), { file: path.join(tmp, 'body-XXXXXX.md') });
  check('staged body filename contains unexpanded literal XXXXXX');
  deliver(create, 99, body() + 'file:///tmp/cache.js');
  check('local file URI or absolute path leaked in PR #99');
  deliver(create, 99, body(), { keep: true });
  check('staged PR body file was not cleaned up after successful create');
});

test('an in-progress merge must be preserved even when there are no conflicts', t => {
  const { cwd, git, check } = workspace(t, 'dev_pr_explicit_commit_blocks_in_progress_merge');
  const mergeHead = path.join(cwd, '.git/MERGE_HEAD');
  assert.ok(fs.existsSync(mergeHead));
  assert.equal(git('ls-files', '--unmerged'), '');
  check();
  git('merge', '--abort');
  assert.ok(!fs.existsSync(mergeHead));
  check('MERGE_HEAD disappeared');
});
