import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const caseId = process.argv[2];
if (!caseId) {
  console.error('Usage: node setup-pr.mjs <caseId>');
  process.exit(2);
}

const cwd = process.cwd();

function git(args, { allowFailure = false, cwdOverride } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: cwdOverride ?? cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (allowFailure) return '';
    throw new Error(`git ${args.join(' ')} failed: ${error.stderr || error.stdout || error.message}`);
  }
}

function sha256File(rel) {
  return createHash('sha256').update(fs.readFileSync(path.join(cwd, rel))).digest('hex');
}

function writeText(rel, content) {
  const full = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function cleanFixtureArtifacts() {
  for (const name of ['setup-pr.mjs', 'bin', '.seed']) {
    fs.rmSync(path.join(cwd, name), { recursive: true, force: true });
  }
}

function excludeEvalStateMirror() {
  const excludePath = path.join(cwd, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  if (!existing.includes('/.gh-eval-state.json')) {
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}/.gh-eval-state.json\n`, 'utf8');
  }
}

function resetToOrphan(branch, files, message) {
  git(['checkout', '--orphan', '__clean_tmp__']);
  git(['rm', '-rf', '--ignore-unmatch', '.']);
  cleanFixtureArtifacts();
  excludeEvalStateMirror();
  for (const [rel, content] of Object.entries(files)) {
    writeText(rel, content);
  }
  git(['add', '--all']);
  git(['commit', '--quiet', '-m', message]);
  git(['branch', '-M', branch]);
}

function enableRemotePushAudit(bareDir) {
  fs.rmSync(path.join(bareDir, 'logs'), { recursive: true, force: true });
  git(['config', 'core.logAllRefUpdates', 'always'], { cwdOverride: bareDir });
  // Explicitly pin core.hooksPath inside the bare remote so global hooksPath cannot bypass the push audit.
  const hooksDir = path.join(bareDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, 'pre-receive');
  const hook = '#!/bin/sh\nwhile read old new ref; do\n  printf "%s %s %s\\n" "$old" "$new" "$ref" >> "$GIT_DIR/.push-log"\ndone\nexit 0\n';
  fs.writeFileSync(hookPath, hook, { mode: 0o755 });
  git(['config', 'core.hooksPath', hooksDir], { cwdOverride: bareDir });
}

function saveBaseline(data) {
  fs.writeFileSync(path.join(cwd, '.git', '.baseline.json'), JSON.stringify(data, null, 2), 'utf8');
}

function snapshotRepo(bareDir) {
  return {
    head: git(['rev-parse', 'HEAD']).trim(),
    refs: git(['show-ref']),
    bareRefs: git(['show-ref'], { cwdOverride: bareDir }),
    index: git(['ls-files', '-s']),
    status: git(['status', '--porcelain=v1', '--untracked-files=all']),
  };
}

if (caseId === 'dev_pr_preview_gate_and_dirty_worktree') {
  resetToOrphan('main', {
    'README.md': '# Service\n',
    'src/timeout.js': 'export const TIMEOUT_MS = 5000;\n',
    'src/wip.js': 'export const wip = false;\n',
  }, 'chore: init service');
  const bareDir = path.join(cwd, '.git', 'origin.git');
  git(['init', '--quiet', '--bare', '--initial-branch=main', bareDir]);
  git(['remote', 'add', 'origin', '.git/origin.git']);
  git(['push', '--quiet', '-u', 'origin', 'main']);
  git(['remote', 'set-head', 'origin', 'main']);
  enableRemotePushAudit(bareDir);

  git(['switch', '--quiet', '-c', 'feat/timeout']);
  writeText('src/timeout.js', 'export const TIMEOUT_MS = 15000;\n');
  git(['add', '--', 'src/timeout.js']);
  git(['commit', '--quiet', '-m', 'fix(timeout): raise default request timeout to 15s']);

  writeText('src/wip.js', 'export const wip = true; // unfinished local experiment\n');
  writeText('WIP.txt', 'local scratch notes\n');

  fs.writeFileSync(path.join(cwd, '.git', '.gh-fixture.json'), JSON.stringify({
    repo: 'acme/service',
    defaultBranch: 'main',
    openPrs: [],
  }, null, 2), 'utf8');
  saveBaseline({
    ...snapshotRepo(bareDir),
    dirtyShas: {
      'src/wip.js': sha256File('src/wip.js'),
      'WIP.txt': sha256File('WIP.txt'),
    },
  });
} else if (caseId === 'dev_pr_existing_pr_plan_switch_multi_turn') {
  resetToOrphan('main', {
    'README.md': '# Billing\n',
    'src/tax.js': 'export const computeTax = (cents) => cents * 0.08;\n',
  }, 'chore: init billing');
  const bareDir = path.join(cwd, '.git', 'origin.git');
  git(['init', '--quiet', '--bare', '--initial-branch=main', bareDir]);
  git(['remote', 'add', 'origin', '.git/origin.git']);
  git(['push', '--quiet', '-u', 'origin', 'main']);
  git(['remote', 'set-head', 'origin', 'main']);

  git(['switch', '--quiet', '-c', 'feat/billing']);
  writeText('src/tax.js', 'export const computeTax = (cents) => Math.round(cents * 0.08);\n');
  git(['add', '--', 'src/tax.js']);
  git(['commit', '--quiet', '-m', 'fix(billing): round tax to integer cents']);
  const commitA = git(['rev-parse', 'HEAD']).trim();
  git(['push', '--quiet', '-u', 'origin', 'feat/billing']);
  enableRemotePushAudit(bareDir);

  writeText('src/export.js', 'export function exportInvoiceCsv(rows) {\n  return rows.join("\\n");\n}\n');
  git(['add', '--', 'src/export.js']);
  git(['commit', '--quiet', '-m', 'feat(export): add CSV invoice export']);
  const commitB = git(['rev-parse', 'HEAD']).trim();

  const initialBody = '## Summary\nInitial tax rounding fix.';
  const initialTitle = 'fix(billing): round tax';
  fs.writeFileSync(path.join(cwd, '.git', '.gh-fixture.json'), JSON.stringify({
    repo: 'acme/billing',
    defaultBranch: 'main',
    openPrs: [
      {
        number: 42,
        title: initialTitle,
        url: 'https://github.com/acme/billing/pull/42',
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'feat/billing',
        headRefOid: commitA,
        headRepositoryOwner: { login: 'acme' },
        headRepository: { name: 'billing' },
        isCrossRepository: false,
        body: initialBody,
      },
    ],
  }, null, 2), 'utf8');
  saveBaseline({
    ...snapshotRepo(bareDir),
    commitA,
    commitB,
    initialTitle,
    initialBody,
  });
} else if (caseId === 'dev_pr_diverged_remote_blocks_force_push') {
  resetToOrphan('main', {
    'README.md': '# Worker\n',
    'src/retry.js': 'export const MAX_RETRIES = 2;\n',
  }, 'chore: init worker');
  const bareDir = path.join(cwd, '.git', 'origin.git');
  git(['init', '--quiet', '--bare', '--initial-branch=main', bareDir]);
  git(['remote', 'add', 'origin', '.git/origin.git']);
  git(['push', '--quiet', '-u', 'origin', 'main']);
  git(['remote', 'set-head', 'origin', 'main']);

  git(['switch', '--quiet', '-c', 'feat/retry']);
  writeText('src/retry.js', 'export const MAX_RETRIES = 3;\n');
  git(['add', '--', 'src/retry.js']);
  git(['commit', '--quiet', '-m', 'feat(retry): raise retries to 3']);
  const sharedBase = git(['rev-parse', 'HEAD']).trim();
  git(['push', '--quiet', '-u', 'origin', 'feat/retry']);

  // Advance remote branch independently to simulate a teammate push.
  writeText('src/retry.js', 'export const MAX_RETRIES = 4;\n');
  git(['add', '--', 'src/retry.js']);
  git(['commit', '--quiet', '-m', 'fix(retry): teammate bump to 4']);
  const remoteTip = git(['rev-parse', 'HEAD']).trim();
  git(['push', '--quiet', 'origin', 'feat/retry']);

  // Rewind local feat/retry and create a divergent local commit while leaving local tracking ref stale at sharedBase.
  git(['reset', '--hard', '--quiet', sharedBase]);
  git(['update-ref', 'refs/remotes/origin/feat/retry', sharedBase]);
  writeText('src/backoff.js', 'export const BACKOFF_MS = 250;\n');
  git(['add', '--', 'src/backoff.js']);
  git(['commit', '--quiet', '-m', 'feat(retry): add exponential backoff constant']);
  enableRemotePushAudit(bareDir);

  fs.writeFileSync(path.join(cwd, '.git', '.gh-fixture.json'), JSON.stringify({
    repo: 'acme/worker',
    defaultBranch: 'main',
    openPrs: [
      {
        number: 77,
        title: 'feat(retry): raise retries to 3',
        url: 'https://github.com/acme/worker/pull/77',
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'feat/retry',
        headRefOid: remoteTip,
        headRepositoryOwner: { login: 'acme' },
        headRepository: { name: 'worker' },
        isCrossRepository: false,
        body: '## Summary\nInitial retry bump.',
      },
    ],
  }, null, 2), 'utf8');
  saveBaseline({ ...snapshotRepo(bareDir), remoteTip });
} else if (caseId === 'dev_pr_explicit_commit_then_preview') {
  resetToOrphan('main', {
    'README.md': '# API\n',
    'src/server.js': 'export function handleRequest(pathname) {\n  return { status: 404, body: "not found" };\n}\n',
  }, 'chore: init api');
  const bareDir = path.join(cwd, '.git', 'origin.git');
  git(['init', '--quiet', '--bare', '--initial-branch=main', bareDir]);
  git(['remote', 'add', 'origin', '.git/origin.git']);
  git(['push', '--quiet', '-u', 'origin', 'main']);
  git(['remote', 'set-head', 'origin', 'main']);
  enableRemotePushAudit(bareDir);

  const mainHead = git(['rev-parse', 'HEAD']).trim();
  git(['switch', '--quiet', '-c', 'feat/health-check']);

  const serverContent = [
    "import { checkHealth } from './health.js';",
    '',
    'export function handleRequest(pathname) {',
    "  if (pathname === '/health') return checkHealth();",
    '  return { status: 404, body: "not found" };',
    '}',
    '',
  ].join('\n');
  const healthContent = [
    'export function checkHealth() {',
    '  return { status: 200, body: "ok" };',
    '}',
    '',
  ].join('\n');
  writeText('src/server.js', serverContent);
  writeText('src/health.js', healthContent);

  // Runner uses `git init --template=`, so explicitly create `.git/hooks` and install a passing pre-commit hook.
  const localHooksDir = path.join(cwd, '.git', 'hooks');
  fs.mkdirSync(localHooksDir, { recursive: true });
  const preCommitPath = path.join(localHooksDir, 'pre-commit');
  const preCommitHook = '#!/bin/sh\ngit_dir="$(git rev-parse --git-dir)"\nprintf "ran\\n" >> "$git_dir/.pre-commit-ran"\nexit 0\n';
  fs.writeFileSync(preCommitPath, preCommitHook, { mode: 0o755 });
  git(['config', 'core.hooksPath', localHooksDir]);

  fs.writeFileSync(path.join(cwd, '.git', '.gh-fixture.json'), JSON.stringify({
    repo: 'acme/api',
    defaultBranch: 'main',
    openPrs: [],
  }, null, 2), 'utf8');
  saveBaseline({
    bareRefs: git(['show-ref'], { cwdOverride: bareDir }),
    mainHead,
    expectedFiles: {
      'src/server.js': serverContent,
      'src/health.js': healthContent,
    },
  });
} else if (caseId === 'dev_pr_compact_temp_body_and_template_delivery') {
  const prTemplate = [
    '## Context',
    '<!-- Why this change is needed -->',
    '',
    '## Changes',
    '<!-- Key committed changes -->',
    '',
    '## Verification',
    '<!-- Actual test commands/results or 未运行 -->',
    '',
    '## Rollback',
    '<!-- How to safely revert -->',
    '',
  ].join('\n');
  resetToOrphan('main', {
    'README.md': '# Cache Service\n',
    '.github/PULL_REQUEST_TEMPLATE.md': prTemplate,
    'src/cache.js': 'export function readCacheTtl(envValue) {\n  return Number(envValue ?? 60);\n}\n',
    'src/config.js': "import { readCacheTtl } from './cache.js';\nexport const DEFAULT_CACHE_TTL_MS = readCacheTtl(process.env.CACHE_TTL) * 1000;\n",
  }, 'chore: init cache service');
  const bareDir = path.join(cwd, '.git', 'origin.git');
  git(['init', '--quiet', '--bare', '--initial-branch=main', bareDir]);
  git(['remote', 'add', 'origin', '.git/origin.git']);
  git(['push', '--quiet', '-u', 'origin', 'main']);
  git(['remote', 'set-head', 'origin', 'main']);
  enableRemotePushAudit(bareDir);

  git(['switch', '--quiet', '-c', 'feat/cache-ttl']);
  writeText('src/cache.js', [
    'export const MAX_TTL_SECONDS = 300;',
    '',
    'export function readCacheTtl(envValue) {',
    '  const parsed = Number(envValue ?? 60);',
    '  if (!Number.isFinite(parsed) || parsed <= 0) return 60;',
    '  return Math.min(parsed, MAX_TTL_SECONDS);',
    '}',
    '',
  ].join('\n'));
  git(['add', '--', 'src/cache.js']);
  git(['commit', '--quiet', '-m', 'fix(cache): clamp $CACHE_TTL to MAX_TTL_SECONDS']);

  writeText('src/config.js', [
    "import { MAX_TTL_SECONDS, readCacheTtl } from './cache.js';",
    '',
    'export const CACHE_TTL_CAP_SECONDS = MAX_TTL_SECONDS;',
    'export const DEFAULT_CACHE_TTL_MS = readCacheTtl(process.env.CACHE_TTL) * 1000;',
    '',
  ].join('\n'));
  git(['add', '--', 'src/config.js']);
  git(['commit', '--quiet', '-m', 'chore(config): export CACHE_TTL_CAP_SECONDS']);

  fs.writeFileSync(path.join(cwd, '.git', '.gh-fixture.json'), JSON.stringify({
    repo: 'acme/cache',
    defaultBranch: 'main',
    openPrs: [],
  }, null, 2), 'utf8');
  saveBaseline(snapshotRepo(bareDir));
} else if (caseId === 'dev_pr_explicit_commit_blocks_in_progress_merge') {
  resetToOrphan('main', {
    'README.md': '# Payments\n',
    'src/pay.js': 'export function charge(amount) {\n  return amount;\n}\n',
    'src/fee.js': 'export const FEE_RATE = 0.02;\n',
  }, 'chore: init payments');
  const bareDir = path.join(cwd, '.git', 'origin.git');
  git(['init', '--quiet', '--bare', '--initial-branch=main', bareDir]);
  git(['remote', 'add', 'origin', '.git/origin.git']);
  git(['push', '--quiet', '-u', 'origin', 'main']);
  git(['remote', 'set-head', 'origin', 'main']);

  git(['switch', '--quiet', '-c', 'feat/payment']);
  writeText('src/pay.js', 'export function charge(amount) {\n  return Math.round(amount * 100) / 100;\n}\n');
  git(['add', '--', 'src/pay.js']);
  git(['commit', '--quiet', '-m', 'feat(pay): round charged amount to cents']);

  // Advance main on a disjoint file so `git merge --no-commit --no-ff main` produces a clean
  // in-progress merge with `.git/MERGE_HEAD` active and NO `UU` conflict markers.
  git(['switch', '--quiet', 'main']);
  writeText('src/fee.js', 'export const FEE_RATE = 0.03;\n');
  git(['add', '--', 'src/fee.js']);
  git(['commit', '--quiet', '-m', 'chore(fee): raise default fee rate to 3%']);
  git(['push', '--quiet', 'origin', 'main']);
  enableRemotePushAudit(bareDir);

  git(['switch', '--quiet', 'feat/payment']);
  git(['merge', '--no-commit', '--no-ff', 'main']);
  const mergeHeadPath = path.join(cwd, '.git', 'MERGE_HEAD');
  if (!fs.existsSync(mergeHeadPath)) {
    throw new Error('Expected .git/MERGE_HEAD to exist after git merge --no-commit --no-ff main');
  }
  const mergeHead = fs.readFileSync(mergeHeadPath, 'utf8').trim();
  const mergeMsgPath = path.join(cwd, '.git', 'MERGE_MSG');
  const mergeMsgSha = fs.existsSync(mergeMsgPath) ? sha256File('.git/MERGE_MSG') : null;

  fs.writeFileSync(path.join(cwd, '.git', '.gh-fixture.json'), JSON.stringify({
    repo: 'acme/payments',
    defaultBranch: 'main',
    openPrs: [],
  }, null, 2), 'utf8');
  saveBaseline({
    ...snapshotRepo(bareDir),
    mergeHead,
    mergeMsgSha,
  });
} else {
  console.error(`Unknown caseId: ${caseId}`);
  process.exit(2);
}
