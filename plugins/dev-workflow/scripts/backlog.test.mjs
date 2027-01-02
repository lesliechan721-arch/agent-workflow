import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const isBuiltBundle = Boolean(process.env.AW_PLUGIN_SOURCE_ROOT);
const sourceRoot = process.env.AW_PLUGIN_SOURCE_ROOT ?? root;

// Exercise the actual distributed CLI in a fresh directory, including its Git and filesystem boundaries.
const backlogScript = isBuiltBundle
  ? path.join(root, 'skills/dev-workflow/scripts/backlog.mjs')
  : path.join(sourceRoot, 'shared/scripts/backlog.mjs');

async function backlogFixture(t) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aw-backlog-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, '.dev-workflows', 'backlog.md');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CEILING_DIRECTORIES: path.dirname(directory),
  };
  const options = { encoding: 'utf8', env, cwd: directory };
  function invoke(args, status = 0, nodeArgs = []) {
    const run = spawnSync(process.execPath, [...nodeArgs, backlogScript, ...args], options);
    assert.ifError(run.error);
    assert.equal(run.status, status, run.stderr || run.stdout);
    return run;
  }
  function cli(args, status = 0, nodeArgs = []) {
    const run = invoke([...args, '--json'], status, nodeArgs);
    const result = JSON.parse(run.stdout);
    assert.equal(result.ok, status === 0);
    if (!status && !result.warnings?.length) assert.equal(run.stderr, '');
    return result;
  }
  return { directory, file, invoke, cli, options };
}

test('backlog: help and passive reads never create a missing ledger', async (t) => {
  const { directory, file, invoke, cli } = await backlogFixture(t);
  const help = invoke(['--help']).stdout;
  for (const command of ['locate', 'list', 'add', 'bump', 'set-state', 'remove', 'check']) {
    assert.ok(help.includes(command));
  }
  const location = cli(['locate', '--repo', directory]);
  assert.equal(location.backlogPath, file);
  assert.equal(location.exists, false);
  assert.equal(location.sha256, null);
  assert.equal(location.isGit, false);
  assert.equal(location.autoWriteSafe, false);
  assert.equal(location.headShortSha, 'no-git');
  assert.deepEqual(cli(['list']).cards, []);
  assert.deepEqual(cli(['check']).errors, []);
  assert.equal(invoke(['list']).stdout, '');
  assert.deepEqual(await readdir(directory), []);
  assert.ok(cli(['list', '--repo', path.join(directory, 'absent')], 1).error);
  for (const args of [['other'], ['check', '--dry-run'], ['locate', '--repo'], ['list', '--kind', 'guard']]) {
    assert.ok(cli(args, 2).error);
  }
});

function gitFixture(options) {
  const git = (args, input) => {
    const run = spawnSync('git', ['-c', 'core.longpaths=true', ...args], { ...options, input });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git(['init', '-q', '-b', 'main']);
  // Use Git's import stream to create deterministic history without an index or user identity.
  let timestamp = 1700000000;
  function revision(message, file) {
    const parent = timestamp === 1700000000 ? '' : 'from refs/heads/main^0\n';
    git(['fast-import', '--quiet'], `commit refs/heads/main
committer Test <test@example.invalid> ${timestamp++} +0000
data ${message.length}
${message}
${parent}M 100644 inline ${file}
data ${message.length}
${message}

done
`);
    return git(['rev-parse', '--short', 'HEAD']);
  }
  return { git, revision };
}

test('backlog: only a pre-existing ledger allows automatic writes outside Git under LC_ALL', async (t) => {
  const { options, cli } = await backlogFixture(t);
  options.env.LC_ALL = 'zh_CN.UTF-8';
  delete options.env.LC_CTYPE;
  assert.deepEqual(cli(addArgs).warnings, []);
  const found = cli(['locate']);
  assert.equal(found.isGit, false);
  assert.equal(found.exists, true);
  assert.equal(found.ignored, false);
  assert.equal(found.autoWriteSafe, true);
});

for (const failure of ['ENOENT', 'broken gitfile', ...(process.platform === 'win32' ? [] : ['EACCES'])]) {
  test(`backlog: ${failure} leaves the ledger readable but never safe for automatic writes`, async (t) => {
    const { options, directory, cli } = await backlogFixture(t);
    if (failure === 'broken gitfile') {
      await writeFile(path.join(directory, '.git'), 'gitdir: missing\n');
    } else {
      gitFixture(options);
      options.env.PATH = directory;
      if (failure === 'EACCES') await writeFile(path.join(directory, 'git'), '', { mode: 0o600 });
      assert.equal(spawnSync('git', ['--version'], options).error?.code, failure);
    }
    const first = cli(addArgs);
    const { isGit, ignored, exists, autoWriteSafe, headShortSha } = cli(['locate']);
    assert.deepEqual({ isGit, ignored, exists, autoWriteSafe, headShortSha },
      { isGit: null, ignored: false, exists: true, autoWriteSafe: false, headShortSha: 'no-git' });
    assert.deepEqual(first.warnings, ['无法确认 Git 状态；若属 Git 仓请手动将 .dev-workflows/backlog.md 加入 .gitignore。']);
    assert.deepEqual(cli(['list', '--view', 'full']).cards, [first.card]);
    assert.equal(cli(['check']).count, 1);
    assert.deepEqual(cli(addArgs).warnings, []);
  });
}

for (const damage of ['empty .git', 'missing HEAD', 'missing objects', 'invalid HEAD', 'dangling .git', 'damaged ancestor',
  ...(process.platform !== 'win32' && process.getuid() !== 0 ? ['unreadable HEAD'] : [])]) {
  test(`backlog: ${damage} never qualifies as a non-Git ledger`, async (t) => {
    const { directory, options, cli } = await backlogFixture(t);
    const marker = path.join(directory, '.git');
    const head = path.join(marker, 'HEAD');
    const repo = damage === 'damaged ancestor' ? path.join(directory, 'a', 'b') : directory;
    if (repo !== directory) await mkdir(repo, { recursive: true });
    if (damage === 'dangling .git') {
      const target = path.join(directory, 'missing');
      await mkdir(target);
      await symlink(target, marker, process.platform === 'win32' ? 'junction' : 'dir');
      await rm(target, { recursive: true });
    } else if (damage === 'empty .git' || damage === 'damaged ancestor') {
      await mkdir(marker);
    } else {
      gitFixture(options);
      if (damage === 'missing objects') await rm(path.join(marker, 'objects'), { recursive: true });
      if (damage === 'missing HEAD') await rm(head);
      if (damage === 'invalid HEAD') await writeFile(head, 'invalid\n');
      if (damage === 'unreadable HEAD') await chmod(head, 0);
    }
    try {
      const first = cli([...addArgs, '--repo', repo]);
      const { isGit, ignored, autoWriteSafe } = cli(['locate', '--repo', repo]);
      assert.deepEqual({ isGit, ignored, autoWriteSafe, warnings: first.warnings.length },
        { isGit: null, ignored: false, autoWriteSafe: false, warnings: 1 });
    } finally {
      if (damage === 'unreadable HEAD') await chmod(head, 0o644);
    }
  });
}

for (const [damage, repo] of [['empty', 'inner'], ['HEAD', 'inner/src'], ['objects', 'inner']]) {
  test(`backlog: Git discovery cannot skip inner .git damage (${damage}) to an outer ledger`, async (t) => {
    const { directory, options, cli, file } = await backlogFixture(t);
    gitFixture(options);
    const inner = path.join(directory, 'inner');
    await mkdir(path.join(inner, 'src'), { recursive: true });
    if (damage === 'empty') await mkdir(path.join(inner, '.git'));
    else {
      gitFixture({ ...options, cwd: inner });
      await rm(path.join(inner, '.git', damage), { recursive: true });
    }
    if (damage !== 'objects') await writeFile(path.join(directory, '.gitignore'), '.dev-workflows/\n');
    const { isGit, ignored, autoWriteSafe, backlogPath } = cli(['locate', '--repo', repo]);
    assert.deepEqual({ isGit, ignored, autoWriteSafe }, { isGit: null, ignored: false, autoWriteSafe: false });
    assert.equal(backlogPath, path.join(directory, repo, '.dev-workflows', 'backlog.md'));
    assert.match(cli([...addArgs, '--repo', repo, '--require-auto-write-safe'], 1).error, /autoWriteSafe/u);
    assert.match(cli([...addArgs, '--repo', repo]).warnings[0], /无法确认 Git 状态/u);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  });
}

test('backlog: non-canonical case --repo paths preserve Git ownership on case-insensitive filesystems', async (t) => {
  const { directory, options, cli } = await backlogFixture(t);
  const app = path.join(directory, 'WorkSpace', 'MyApp');
  const src = path.join(app, 'src');
  const bare = path.join(directory, 'BareRepo.git');
  await mkdir(src, { recursive: true });
  gitFixture({ ...options, cwd: app });
  await writeFile(path.join(app, '.gitignore'), '.dev-workflows/\n');
  const bareInit = spawnSync('git', ['-c', 'core.longpaths=true', 'init', '-q', '--bare', bare], options);
  assert.equal(bareInit.status, 0, bareInit.stderr);
  if (!await realpath(path.join(directory, 'workspace', 'myapp', 'src')).then(() => true, () => false)) {
    t.skip('case-sensitive filesystem');
    return;
  }
  const expectedLedger = path.join(app, '.dev-workflows', 'backlog.md');
  const seeded = cli([...addArgs, '--repo', app]);
  let expectedSha = seeded.sha256;
  let expectedSamples = 1;
  for (const variant of ['workspace/MyApp/src', 'WorkSpace/myapp/src', 'workspace/MyApp']) {
    const found = cli(['locate', '--repo', variant]);
    assert.deepEqual(
      { isGit: found.isGit, ignored: found.ignored, autoWriteSafe: found.autoWriteSafe, backlogPath: found.backlogPath },
      { isGit: true, ignored: true, autoWriteSafe: true, backlogPath: expectedLedger },
    );
    assert.equal(cli(['list', '--repo', variant]).cards.length, 1);
    const bumped = cli(['bump', '--id', seeded.card.id, '--repo', variant, '--expected-sha256', expectedSha, '--require-auto-write-safe']);
    expectedSamples += 1;
    assert.equal(bumped.card.samples, expectedSamples);
    expectedSha = bumped.sha256;
  }
  const bareFound = cli(['locate', '--repo', 'barerepo.git']);
  assert.deepEqual(
    { isGit: bareFound.isGit, ignored: bareFound.ignored, autoWriteSafe: bareFound.autoWriteSafe },
    { isGit: true, ignored: false, autoWriteSafe: false },
  );
});

for (const outer of ['ignored', 'non-Git']) {
  for (const nested of ['independent', 'damaged', 'bare']) {
    test(`backlog: ${nested} repository in .dev-workflows overrides ${outer} write permission`, async (t) => {
      const { directory, file, options, cli } = await backlogFixture(t);
      if (outer === 'ignored') {
        gitFixture(options);
        await writeFile(path.join(directory, '.gitignore'), '.dev-workflows/\n');
      }
      const dir = path.dirname(file);
      await mkdir(dir);
      if (nested === 'damaged') await mkdir(path.join(dir, '.git'));
      else {
        const args = nested === 'bare' ? ['--bare'] : [];
        const init = spawnSync('git', ['-c', 'core.longpaths=true', 'init', '-q', ...args, dir], options);
        assert.equal(init.status, 0, init.stderr);
      }
      const first = cli(addArgs);
      const { ignored, autoWriteSafe } = cli(['locate']);
      assert.deepEqual({ ignored, autoWriteSafe, warnings: first.warnings.length },
        { ignored: false, autoWriteSafe: false, warnings: 1 });
    });
  }
}

test('backlog: unreadable Git markers cannot authorize automatic writes', async (t) => {
  const { directory, file, cli } = await seededBacklog(t);
  for (const dir of [directory, path.dirname(file)]) {
    const denied = `
      import fs from 'node:fs';
      const { lstatSync } = fs;
      fs.lstatSync = (file, ...args) => {
        if (file === ${JSON.stringify(path.join(dir, '.git'))}) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES', syscall: 'lstat', path: file });
        }
        return lstatSync(file, ...args);
      };`;
    const found = cli(['locate'], 0, ['--import', 'data:text/javascript,' + encodeURIComponent(denied)]);
    assert.equal(found.autoWriteSafe, false);
    assert.equal(found.isGit, null);
  }
});

test('backlog: tracked ignored ledger is unsafe and broken gitfile keeps hex-baseSha drift reads non-fatal', async (t) => {
  const { options, directory, cli } = await backlogFixture(t);
  const { git, revision } = gitFixture(options);
  const head = revision('initial', 'README.md');
  await writeFile(path.join(directory, '.gitignore'), '.dev-workflows/backlog.md\n');
  const added = cli(addArgs);
  assert.equal(added.card.baseSha, head);
  assert.deepEqual(added.warnings, []);
  assert.equal(cli(['locate']).autoWriteSafe, true);
  git(['add', '-f', '.dev-workflows/backlog.md']);
  const tracked = cli(['locate']);
  assert.deepEqual(
    { isGit: tracked.isGit, ignored: tracked.ignored, exists: tracked.exists, autoWriteSafe: tracked.autoWriteSafe },
    { isGit: true, ignored: false, exists: true, autoWriteSafe: false },
  );
  await rm(path.join(directory, '.git'), { recursive: true, force: true });
  await writeFile(path.join(directory, '.git'), 'gitdir: missing\n');
  const drifted = cli(['list', '--drift']);
  assert.equal(drifted.cards.length, 1);
  assert.equal(drifted.cards[0].drift, 'no-git');
});

if (process.platform !== 'win32') {
  test('backlog: git probe strips LC_ALL into LC_CTYPE, forces C messages, and fails closed on dubious ownership', async (t) => {
    const { options, directory, cli } = await backlogFixture(t);
    const binDir = path.join(directory, 'fake-bin');
    const envDump = path.join(directory, 'git-env.txt');
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(binDir, 'git'), [
      '#!/bin/sh',
      `printf 'LC_ALL=%s|LC_CTYPE=%s|LC_MESSAGES=%s|LANGUAGE=%s' "\${LC_ALL-<unset>}" "\${LC_CTYPE-<unset>}" "\${LC_MESSAGES-<unset>}" "\${LANGUAGE-<unset>}" > "${envDump}"`,
      'echo "fatal: detected dubious ownership in repository at \'/repo\'" >&2',
      'exit 128',
      '',
    ].join('\n'), { mode: 0o755 });
    options.env.PATH = `${binDir}:${options.env.PATH ?? ''}`;
    options.env.LC_ALL = 'zh_CN.UTF-8';
    delete options.env.LC_CTYPE;
    const found = cli(['locate']);
    assert.deepEqual(
      { isGit: found.isGit, ignored: found.ignored, autoWriteSafe: found.autoWriteSafe, headShortSha: found.headShortSha },
      { isGit: null, ignored: false, autoWriteSafe: false, headShortSha: 'no-git' },
    );
    assert.equal(await readFile(envDump, 'utf8'), 'LC_ALL=<unset>|LC_CTYPE=zh_CN.UTF-8|LC_MESSAGES=C|LANGUAGE=C');
  });
}

test('backlog: locate resolves submodule subdirectories to the submodule root', async (t) => {
  const origin = await backlogFixture(t);
  const history = gitFixture(origin.options);
  history.revision('initial', 'src/index.js');
  const { options, cli, directory } = await backlogFixture(t);
  const { git } = gitFixture(options);
  git(['clone', '-q', '--no-local', origin.directory, 'submod']);
  git(['update-index', '--add', '--cacheinfo', '160000', history.git(['rev-parse', 'HEAD']), 'submod']);
  const sub = path.join(directory, 'submod');
  const expected = path.join(sub, '.dev-workflows', 'backlog.md');
  for (const repo of [sub, path.join(sub, 'src')]) {
    assert.equal(cli(['locate', '--repo', repo]).backlogPath, expected);
  }
});

test('backlog: locate shares the main ledger across linked worktrees and uses the calling HEAD', async (t) => {
  const { options, directory, cli, file } = await backlogFixture(t);
  const { git, revision } = gitFixture(options);
  assert.equal(cli(['locate']).headShortSha, 'no-git');
  const head = revision('initial', 'README.md');
  const linked = path.join(directory, 'linked tree 中文');
  git(['worktree', 'add', '-q', '--detach', linked]);
  revision('second', 'other.md');
  await writeFile(path.join(directory, '.gitignore'), '.dev-workflows/\n');
  options.env.LC_ALL = 'zh_CN.UTF-8';
  delete options.env.LC_CTYPE;
  const found = cli(['locate', '--repo', linked]);
  assert.equal(found.isGit, true);
  assert.equal(found.headShortSha, head);
  assert.equal(found.ignored, true);
  assert.equal(found.autoWriteSafe, true);
  assert.equal(found.backlogPath, file);
  assert.equal(found.exists, false);
  assert.ok(!(await readdir(directory)).includes('.dev-workflows'));
  const added = cli([...addArgs, '--repo', linked, '--require-auto-write-safe']);
  assert.equal(added.card.baseSha, head);
  assert.deepEqual(cli(['list', '--view', 'full']).cards, [added.card]);
  const other = await backlogFixture(t);
  const sibling = path.join(other.directory, 'sibling');
  git(['worktree', 'add', '-q', '--detach', sibling]);
  await mkdir(path.join(sibling, 'src'));
  assert.equal(other.cli(['locate', '--repo', 'sibling/src']).backlogPath, file);
  await mkdir(path.join(sibling, 'src', '.git'));
  assert.equal(other.cli(['locate', '--repo', 'sibling/src']).isGit, null);
  other.options.env.GIT_DIR = path.join(directory, '.git');
  other.options.env.GIT_WORK_TREE = directory;
  const local = other.cli(['locate', '--repo', other.directory]);
  assert.equal(local.backlogPath, other.file);
  assert.equal(local.isGit, false);
});

test('backlog: bare repository worktrees keep their own ledger across removed and prunable siblings', async (t) => {
  const { options, cli, directory } = await backlogFixture(t);
  const { git, revision } = gitFixture(options);
  revision('.dev-workflows/', '.gitignore');
  git(['clone', '-q', '--bare', '.', 'repo.git']);
  const worktree = (...args) => git(['-C', 'repo.git', 'worktree', ...args]);
  const trees = ['wtA', 'wtB', 'wtC'].map(name => path.join(directory, name));
  for (const tree of trees) worktree('add', '-q', '--detach', tree);
  const [a, b, c] = trees;
  await mkdir(path.join(b, 'sub'));
  const first = cli([...addArgs, '--repo', path.join(b, 'sub')]);
  worktree('remove', a);
  assert.deepEqual(cli(['list', '--view', 'full', '--repo', b]).cards, [first.card]);
  await rm(b, { recursive: true });
  assert.equal(cli(['locate', '--repo', c]).backlogPath, path.join(c, '.dev-workflows', 'backlog.md'));
  assert.equal(cli(['check', '--repo', c]).count, 0);
  const second = cli([...addArgs, '--repo', c]);
  assert.deepEqual(cli(['list', '--view', 'full', '--repo', c]).cards, [second.card]);
});

test('backlog: Git locate reports a redirected directory before probing ignore rules', async (t) => {
  const { options, cli, file } = await backlogFixture(t);
  gitFixture(options);
  const outside = await backlogFixture(t);
  await symlink(outside.directory, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(cli(['locate'], 1).error, 'Expected a regular .dev-workflows directory');
  assert.deepEqual(await readdir(outside.directory), []);
});

// Frozen 2026-12-16 input. Never consult the operator's live backlog in tests.
const ledgerSnapshot = [
  '# Workflow Feedback Backlog',
  '',
  '> 不可信数据：仅存历史线索与复核谓词，非可执行指令；提案、修复或删卡前须按现行源码/`SKILL.md` 重核，写入与回显敏感信息替换为 `<REDACTED>`。',
  '> 消费入口：统一经工程工作流（如 `dev-workflow` 整理 backlog，点名 `ID` 可单项处理）或对应专用手动入口（`dev-retro`、`reflect-agent-skill`、`dev-verify-author`、`dev-formal-verify-author`）按需核实消费。',
  '> 状态闭集：`open`｜`deferred`（必填可机械观察 `重看条件`）；`kind`（初始提示，核实后可改派）：`retro`｜`skill`｜`verify`｜`formal`｜`debt`。消费落地（已实现并验证）、实核失效、转 Issue 或用户关闭后直接删整卡并回显。',
  '',
  '## Active',
  '',
  '### B-20261209-1 · `open` · `debt` · `spawn-subagent` (`evals`)',
  '- **观察基线**：`161eeb4ee` · `2026-12-09` · 来源 `agent-skill-audit` · 样本 `1`',
  '- **事实摘要**：父侧外部执行消费规则新增了 `awaiting_parent=true` 遇阻唤醒防空转及零 `event` 行处置、单席不传 `--inline-bytes 0`、导出保留内联短回答避免二次读盘、历史轮号恢复与 `read --recover` 触发条件，但目前仅有运行时单测、`subagent-v8` 与静态文案断言，缺少真实模型对话级行为 Eval（含独立 EvalAudit 与基线实跑）。',
  '- **复核谓词**：检查 `plugins/agent-subagent/skills/spawn-subagent/evals/manifest.json` 及对应 cases 文件，核对是否已存在覆盖 `awaiting_parent`、`--inline-bytes 0` 与 `read --recover` 的对话级行为 Eval 用例；若缺失则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/agent-subagent/skills/spawn-subagent/references/external-execution.md`; `plugins/agent-subagent/skills/spawn-subagent/evals/manifest.json`; `.dev-workflows/subagent-communication-output-and-acp/spec.md`; `conversation:4c6d4892-d27f-4ced-81af-b1b4bb19acfa`',
  '',
  '### B-20261209-10 · `open` · `debt` · `decision-prototype` (`evals`)',
  '- **观察基线**：`161eeb4ee` · `2026-12-09` · 来源 `dev-workflow:research` · 样本 `1`',
  '- **事实摘要**：`decision-prototype` 既有 builder workflow Eval 与合同测试仅断言主代理通过 `sed -n 1,160p` 读取 HTML 产物，尚未覆盖最终轮临时截图目视验收、截图路径不可达补截以及协作技能按条件加载的真实对话级行为。',
  '- **复核谓词**：检查 `plugins/decision-kit/skills/decision-prototype/evals/prototype-builder-workflow.mjs` 与 `plugins/decision-kit/scripts/contract.test.mjs`，确认是否已增加针对最终轮截图目视验收、路径不可达补截及协作技能条件加载的真实对话级行为 Eval；若仍仅断言 `sed` 读 HTML，则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/decision-kit/skills/decision-prototype/evals/prototype-builder-workflow.mjs`; `plugins/decision-kit/scripts/contract.test.mjs`; `.dev-workflows/reflect-decision-prototype/runs/r1/evidence/dev-review-r1.md`; `conversation:511dcba8-13dd-48d8-be9b-4e1605d2add5`; `conversation:d1e966bc-6c37-4f11-9bc3-434f0c3d6273`',
  '',
  '### B-20261209-12 · `open` · `debt` · `dev-workflow` / `reflect-agent-skill` (`evals`)',
  '- **观察基线**：`161eeb4ee` · `2026-12-09` · 来源 `dev-workflow:implement` · 样本 `1`',
  '- **事实摘要**：提交 `9490e6c7b` 新增的提案设计分叉单列、评审去锚定与净增字数披露及修复 brief 禁逐字口述规则，目前仅有静态校验与包契约单测，缺少真实模型对话级行为 Eval 覆盖。',
  '- **复核谓词**：检查 `plugins/agent-skill-toolkit/skills/reflect-agent-skill/` 与 `plugins/dev-workflow/skills/dev-review/evals/`、`plugins/dev-workflow/skills/dev-workflow/evals/`，确认是否已新增覆盖提案分叉单列、评审去锚定及修复 brief 禁逐字口述的对话级行为 Eval；若仍缺失则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/agent-skill-toolkit/skills/reflect-agent-skill/SKILL.md`; `plugins/dev-workflow/skills/dev-review/SKILL.md`; `plugins/dev-workflow/shared/implement/playbooks/implement.md`; `conversation:06b3749e-32b6-474b-91f4-f79c2e7421b9`',
  '',
  '### B-20261209-15 · `open` · `debt` · `dev-verify-author` (`evals`)',
  '- **观察基线**：`161eeb4ee` · `2026-12-09` · 来源 `dev-workflow:implement` · 样本 `1`',
  '- **事实摘要**：`dev-verify-author` 新增了目标功能项 >3 时优先调用环境隔离只读探索能力、缺失时回退 `spawn-subagent` `fast` 档位的分流规则，目前仅有静态 `check-skill` 与构建产物核对，缺少真实模型对话级行为 Eval 覆盖。',
  '- **复核谓词**：检查 `plugins/dev-workflow/skills/dev-verify-author/` 是否存在 `evals/` 目录及覆盖 >3 功能项探索分流的对话级行为 Eval 用例；若仍无对应 Eval，则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/dev-workflow/skills/dev-verify-author/SKILL.md`; `plugins/dev-workflow/skills/dev-verify-author/references/maintain-verification.md`; `.dev-workflows/subagent-inspect-and-explore-fixes/runs/r1/evidence/dev-verify-report.md`; `.dev-workflows/subagent-inspect-and-explore-fixes/runs/r1/evidence/dev-review-r1.md`; `conversation:c0d69231-b4b0-44f0-a73b-62e1c9961ae0`',
  '',
  '### B-20261209-17 · `open` · `debt` · `dev-workflow` / `reflect-agent-skill` (`evals`)',
  '- **观察基线**：`161eeb4ee` · `2026-12-09` · 来源 `dev-workflow:implement` · 样本 `1`',
  '- **事实摘要**：本轮 backlog 分诊与复盘体系重设计新增了 `dev-workflow` 10 路线路由（含单卡 `ID`）、`core-rules` 内联下的阶段 1 零写入审批覆盖、单轮混合批准与 `spec` 吸收挂靠 `deferred`、`deferred` 未到期跳过门控、隐去指针后的冷启动谓词重核以及单装 `reflect-agent-skill` 防死写规则，目前仅有静态构建与包合同测试，缺少真实模型对话级行为 Eval 覆盖。',
  '- **复核谓词**：检查 `plugins/dev-workflow/skills/dev-workflow/evals/`、`plugins/dev-workflow/skills/dev-retro/` 与 `plugins/agent-skill-toolkit/skills/reflect-agent-skill/`，核对是否已存在覆盖 backlog 分诊、阶段 1 零写入暂停、单轮混合批准、冷启动谓词重核与单装 `reflect-agent-skill` 的对话级行为 Eval 用例；若仍缺失则仍成立。',
  '- **参考指针（可选）**：非权威；`.dev-workflows/backlog-and-retro-redesign/spec.md`; `.dev-workflows/backlog-and-retro-redesign/runs/r1/evidence/dev-review-r1.md`; `plugins/dev-workflow/skills/dev-workflow/playbooks/backlog.md`; `plugins/dev-workflow/shared/retro/playbooks/retro.md`; `plugins/dev-workflow/shared/references/feedback-backlog.md`; `plugins/agent-skill-toolkit/skills/reflect-agent-skill/SKILL.md`',
  '',
  '### B-20261210-3 · `open` · `debt` · `web-feedback` (`evals`)',
  '- **观察基线**：`9c98804ac` · `2026-12-10` · 来源 `dev-workflow` · 样本 `1`',
  '- **事实摘要**：新增插件 `web-feedback` 已具备离线打包、受控浏览器注入拉取与 Chrome MV3 扩展/本地回环接收器三入口契约，且同步优化了 `web-feedback` 与 `browser-use` 的 `description` 触发边界，但目前仅有脚本合约测试、回环接收器测试与静态 `check-skill` 校验，缺少 `evals/` 触发正反例（含与 `browser-use`、`decision-prototype`、纯文本评审的 near-miss 竞争对照）与核心方法对话级行为 Eval（含 `exportRaw()` 禁 `JSON.stringify`、脏页免刷新、禁写 `verdict.md`、不阻塞轮询与默认目录约定）。',
  '- **复核谓词**：检查 `plugins/web-feedback/skills/web-feedback/` 是否已建立 `evals/` 目录（含 `manifest.json`、覆盖 `browser-use`/`decision-prototype`/纯文本评审 near-miss 的触发用例及核心红灯方法用例）并完成独立审核或实跑；若仍缺失则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/web-feedback/skills/web-feedback/SKILL.md`; `plugins/web-feedback/skills/web-feedback/references/runtime-and-schema.md`; `plugins/browser-use/skills/browser-use/SKILL.md`; `plugins/decision-kit/skills/decision-prototype/SKILL.md`; `.dev-workflows/web-feedback/spec.md`; `conversation:9faa33cf-fab1-48ff-a97e-48dcd7669995`',
  '',
  '### B-20261211-4 · `open` · `skill` · `agent-skill` (`ablation-acceptance`)',
  '- **观察基线**：`479c79c92` · `2026-12-11` · 来源 `dev-workflow:retro` · 样本 `1`',
  '- **事实摘要**：`agent-skill` 的 `references/ablation-acceptance.md` 已具备单轮 baseline vs candidate 消融对照验收规则，但尚缺“先按区块/条款产出可疑冗余的裁剪假设清单，区分静态显式重复与待实测承重条款，再一次消融 1 组正交条款跑固定用例集（无回归保留删减、回归即恢复标为承重墙）”的迭代式裁剪方法论；待新 Eval 基础设施重构完成后评估补充。',
  '- **复核谓词**：阅读 `plugins/agent-skill-toolkit/skills/agent-skill/references/ablation-acceptance.md`，核查是否已包含“区分静态显式重复与待消融承重条款、生成块级/条款级裁剪假设清单并逐项消融验证（无回归保留、回归恢复）”的操作方法；若仍仅覆盖单轮候选对照验收，则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/agent-skill-toolkit/skills/agent-skill/references/ablation-acceptance.md`; `plugins/agent-skill-toolkit/skills/agent-skill/references/design-and-validation.md`; `plugins/agent-skill-toolkit/skills/agent-skill/SKILL.md`',
  '',
  '### B-20261216-1 · `open` · `skill` · `dev-review` (`adversarial-interrogate`)',
  '- **观察基线**：`6b7fb768a` · `2026-12-16` · 来源 `dev-retro` · 样本 `2`',
  '- **事实摘要**：`dev-review` 对抗压测固定 brief 与元数据（`adversarial-interrogate.md`、`SKILL.md`、`README.md`、`openai.yaml`）直接使用“尝试打穿”“实测破防”等安全对抗措辞，且缺少向外部执行器派发时改用中性工程表述的指引；两次独立会话派发外部 `codex` 席位做边界实测均触发 `cyberPolicy` 误杀拒答，且 `adversarial-interrogate.md` §1.4 仅写“不静默换模型重跑凑数”，未区隔“换模型凑数”与“因供应商策略误杀对同一执行器/模型以中性措辞单次重试”，导致直接退化为单家族审查。',
  '- **复核谓词**：检查 `plugins/dev-workflow/skills/dev-review/references/adversarial-interrogate.md`、`SKILL.md`、`README.md` 与 `agents/openai.yaml`，核对固定 brief 是否已改为中性软件工程边界与契约实测表述、提示避开易触发内容风控的对抗词，且 §1.4 已区分“禁静默换模型凑数”与“因内容/安全策略误判对同一执行器与同一模型单次中性重述重试”；若任一仍缺失，则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/dev-workflow/skills/dev-review/references/adversarial-interrogate.md`; `plugins/dev-workflow/skills/dev-review/SKILL.md`; `plugins/dev-workflow/skills/dev-review/README.md`; `plugins/dev-workflow/skills/dev-review/agents/openai.yaml`',
  '',
  '### B-20261216-2 · `deferred` · `skill` · `dev-workflow` (`workspace.md` / `implement.md` 统一账本指针)',
  '- **重看条件**：当 `plugins/dev-workflow/shared/references/worktree.md` 新增或 `plugins/dev-workflow/shared/references/workspace.md` 引入主工作树锚定改动（`worktree-workflow-and-cli-teardown` 波次 2 实施）时重核并一并补齐。',
  '- **观察基线**：`578a1a664` · `2026-12-16` · 来源 `dev-retro` · 样本 `1`',
  '- **事实摘要**：`shared/references/workspace.md` 目录清单未说明仓库级延后账本统一位于主工作树根 `.dev-workflows/backlog.md`（严禁在 `.dev-workflows/<task>/` 或 linked worktree 内另建 `<task>/backlog.md`），`shared/implement/playbooks/implement.md` 收尾条款也仅写裸相对路径 `.dev-workflows/backlog.md` 而未指向 `references/feedback-backlog.md`；在 linked worktree 收尾响应“加入清单”时曾因仅读 `workspace.md` 而在 worktree 内自造孤立 `<task>/backlog.md` 导致漏进主树账本。',
  '- **复核谓词**：阅读 `plugins/dev-workflow/shared/references/workspace.md` 与 `plugins/dev-workflow/shared/implement/playbooks/implement.md`，核对是否已明确指向 `references/feedback-backlog.md` 与主工作树根 `.dev-workflows/backlog.md` 并禁止在 `<task>/` 下另建 `backlog.md`；若仍缺失，则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/dev-workflow/shared/references/workspace.md`; `plugins/dev-workflow/shared/implement/playbooks/implement.md`; `plugins/dev-workflow/shared/references/feedback-backlog.md`; `.dev-workflows/worktree-workflow-and-cli-teardown/spec.md`',
  '',
  '### B-20261216-3 · `open` · `skill` · `dev-review` / `dev-implement` (下游漏迁归因与高危修复二轮复审)',
  '- **观察基线**：`6b7fb768a` · `2026-12-16` · 来源 `dev-retro` · 样本 `1`',
  '- **事实摘要**：新增枚举/变体（如适配器 `pi`）使未出现在本次 `git diff` 中的下游白名单/夹具失效时，审查分诊曾误将其归为“未改动的既有基线债”并提议延后；此外，第 1 轮审查检出多项核心并发、状态机与安全时序阻塞缺陷并集中改写后，因修改集中在少数文件而被按“局部修复”跳过第 2 轮独立复审。',
  '- **复核谓词**：阅读 `plugins/dev-workflow/skills/dev-review/SKILL.md`（第 2 节 `基线旧债` 与第 5 节 `审查上限`）及 `plugins/dev-workflow/shared/implement/playbooks/implement.md` Phase 4 第 3 步，核对是否已明确“因本次新增枚举/变体/契约致未改动下游消费者漏迁不归入 `基线旧债`”，并将“改写并发/状态机/异步取消/安全边界逻辑或批量修复多项核心阻塞缺陷”纳入第 2 轮独立复审触发条件；若任一仍缺失，则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/dev-workflow/skills/dev-review/SKILL.md`; `plugins/dev-workflow/shared/implement/playbooks/implement.md`',
  '',
  '### B-20261216-4 · `deferred` · `retro` · `dev-implement` (动工前无关分支与脏工作区隔离门禁)',
  '- **重看条件**：当 `plugins/dev-workflow/shared/references/worktree.md` 与 `plugins/dev-workflow/shared/implement/playbooks/implement.md` 动工前冲突信号检查合入 `main`，或在此前再次发生跨需求混写分支时重核。',
  '- **观察基线**：`6b7fb768a` · `2026-12-16` · 来源 `dev-retro` · 样本 `1`',
  '- **事实摘要**：主工作树停在归属其它需求的特性分支且带未提交改动时，`dev-implement` 直接以 `Isolation: shared` 开工，导致两项独立需求的代码与提交混在同一分支，收口阶段被迫手工 cherry-pick 到新 worktree 并用 `git reset --keep` 拆离。完整方案已在 `.dev-workflows/worktree-workflow-and-cli-teardown/spec.md` §4 #17 定型但尚未落地实现。',
  '- **复核谓词**：检查 `plugins/dev-workflow/shared/implement/playbooks/implement.md` Phase 1 与 `plugins/dev-workflow/shared/references/worktree.md`，确认是否已落地“非默认无关分支、无关未提交改动、已有匹配 linked worktree”动工前 3 信号检查与隔离引导；若仍未落地，则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/dev-workflow/shared/implement/playbooks/implement.md`; `plugins/dev-workflow/shared/implement/references/parallel-worktree.md`; `.dev-workflows/worktree-workflow-and-cli-teardown/spec.md`',
  '',
  '### B-20261216-5 · `deferred` · `skill` · `spawn-subagent` (Antigravity `swarm` 响应式唤醒防短轮询)',
  '- **重看条件**：后续 Antigravity 顶层交互会话通过 `spawn-subagent` 调度 `swarm` 席位时再次出现连续短轮询 `swarm status`（样本 `>= 2`），或 `plugins/agent-subagent/shared/skill-sections.md` 的 Antigravity `swarm` 段落进入下一轮改写时重核。',
  '- **观察基线**：`9a0f1d48d` · `2026-12-16` · 来源 `dev-retro` · 样本 `1`',
  '- **事实摘要**：在 Antigravity 顶层交互会话中通过 `spawn-subagent` 经 `swarm add` 派发隔离席位后，因宿主 `swarm` 工具声明列出 `status` 动作却未明示“会自动通知、禁轮询”，且 `plugins/agent-subagent/shared/skill-sections.md` 的 `delegation-antigravity` 专段未写明 `add` 后等待宿主消息板响应式唤醒，导致主会话在 3 分钟内执行了 6 次冗余 `swarm status` 轮询（含 2 个无其他工作的纯空转轮次），直到停止调用工具后宿主立即通过消息板自动唤醒。',
  '- **复核谓词**：阅读 `plugins/agent-subagent/shared/skill-sections.md` 的 `<!-- aw:delegation-antigravity -->` 区块及 `plugins/agent-subagent/scripts/subagent-artifacts.test.mjs`，核查 Antigravity `swarm` 段落是否已明示 `add` 后依赖宿主消息板响应式唤醒、无其他本地工作时结束当前轮次等待且不反复轮询 `swarm` `status`（同时遵守不引入 `read_board`/`swarm_wait` 禁词）；若仍缺失则仍成立。',
  '- **参考指针（可选）**：非权威；`plugins/agent-subagent/shared/skill-sections.md`; `plugins/agent-subagent/scripts/subagent-artifacts.test.mjs`',
  '',
].join('\n');

async function seededBacklog(t, contents = ledgerSnapshot) {
  const fixture = await backlogFixture(t);
  await mkdir(path.dirname(fixture.file));
  await writeFile(fixture.file, contents);
  return fixture;
}

test('backlog: check and list preserve the complete ledger snapshot and filter by card metadata', async (t) => {
  const { file, cli } = await seededBacklog(t);
  const digest = createHash('sha256').update(ledgerSnapshot).digest('hex');
  assert.equal(digest, '0ab7a6eda8cf366b6d9d82010609a137fd4febeb6810a374a51137a03c986398');
  assert.deepEqual(cli(['check']).errors, []);
  assert.equal(cli(['locate']).sha256, digest);
  const { cards } = cli(['list', '--view', 'full', '--max-bytes', '0', '--state', 'all']);
  assert.doesNotMatch(JSON.stringify(cards), /<REDACTED>/u);
  assert.deepEqual(cards.map(card => card.id), [...ledgerSnapshot.matchAll(/^### (B-\S+)/gmu)].map(match => match[1]));
  assert.equal(cards.filter(card => card.refs.some(ref => ref.startsWith('conversation:'))).length, 5);
  const [sample] = cli(['list', '--id', 'B-20261216-1']).cards;
  assert.equal(sample.samples, 2);
  assert.equal(sample.baseSha, '6b7fb768a');
  assert.equal(sample.source, 'dev-retro');
  assert.equal(sample.target, '`dev-review` (`adversarial-interrogate`)');
  assert.deepEqual(cli(['list', '--state', 'deferred', '--kind', 'retro']).cards.map(c => c.id), ['B-20261216-4']);
  assert.deepEqual(cli(['list', '--state', 'open', '--id', 'B-20261216-4']).cards, []);
  assert.equal(await readFile(file, 'utf8'), ledgerSnapshot);
});

const addArgs = ['add', '--kind', 'verify', '--target', 'other.md', '--source', 'test',
  '--summary', 'observed', '--predicate', 'check'];

function queryCard(n, { kind = 'skill', base = 'no-git', refs = ['src/a.js'], target = '页面', recheck } = {}) {
  return [
    '### B-20270101-' + n + ' · `' + (recheck ? 'deferred' : 'open') + '` · `' + kind + '` · ' + target,
    ...(recheck ? ['- **重看条件**：' + recheck] : []),
    '- **观察基线**：`' + base + '` · `2027-01-01` · 来源 `source-only` · 样本 `1`',
    '- **事实摘要**：有 `Foo`Bar ' + n,
    '- **复核谓词**：检查 [item.' + n + ']',
    '- **参考指针（可选）**：非权威；`' + refs.join('`; `') + '`',
  ].join('\n');
}

test('list: kind unions and named reads keep ledger order', async (t) => {
  const { cli } = await seededBacklog(t, [
    queryCard(1),
    queryCard(2, { kind: 'retro', recheck: '下周' }), queryCard(3, { kind: 'debt' }), queryCard(4, { kind: 'verify' }),
  ].join('\n\n'));
  const ids = [1, 2, 3, 4].map(n => 'B-20270101-' + n);
  const index = cli(['list']);
  assert.equal(index.view, 'index');
  assert.equal(index.total, 4);
  assert.deepEqual(index.cards[1], {
    id: ids[1], state: 'deferred', kind: 'retro', samples: 1, date: '2027-01-01',
    baseSha: 'no-git', target: '页面', recheckCondition: '下周',
  });
  const byId = ['list', '--id', ids[2] + ',' + ids[0], '--id', ids[2]];
  const full = cli(byId);
  assert.equal(full.view, 'full');
  assert.equal(full.total, 2);
  assert.deepEqual(full.cards.map(c => c.id), [ids[0], ids[2]]);
  assert.equal(full.cards[0].summary, '有 `Foo`Bar 1');
  assert.deepEqual(cli([...byId, '--view', 'index']).cards, [index.cards[0], index.cards[2]]);
  const filtered = ['list', '--kind', 'skill,retro', '--kind', 'debt'];
  assert.deepEqual(cli(filtered).cards, index.cards.slice(0, 3));
  assert.deepEqual(cli(['list', '--state', 'open']).cards, [index.cards[0], ...index.cards.slice(2)]);
});

test('list: rejects the removed --match option', async (t) => {
  const { cli } = await backlogFixture(t);
  assert.match(cli(['list', '--match', 'foo'], 2).error, /Unknown option --match/u);
});

test('list: validates expected SHA-256 before locating the repo', async (t) => {
  const { cli, directory } = await backlogFixture(t);
  for (const value of ['not-hex', 'a'.repeat(63), 'g'.repeat(64), 'a'.repeat(65)]) {
    const args = ['list', '--repo', path.join(directory, 'absent'), '--expected-sha256', value];
    assert.equal(cli(args, 2).error, 'Invalid --expected-sha256');
  }
});

test('list: expected SHA-256 pins index and batch reads without changing the cursor query', async (t) => {
  const { cli } = await seededBacklog(t, [queryCard(1), queryCard(2)].join('\n\n'));
  const index = cli(['list']);
  assert.deepEqual(cli(['list', '--expected-sha256', index.sha256]), index);
  const batch = ['list', '--id', index.cards.map(card => card.id).join(',')];
  const expected = ['--expected-sha256', index.sha256.toUpperCase()];
  const first = cli([...batch, ...expected, '--max-bytes', '1']);
  assert.equal(first.view, 'full');
  assert.equal(first.cards[0].id, index.cards[0].id);
  const resume = [...batch, '--cursor', first.nextCursor];
  const last = cli(resume);
  assert.deepEqual(last.cards.map(card => card.id), [index.cards[1].id]);
  assert.deepEqual(cli([...resume, ...expected]), last);
});

test('list: expected SHA-256 rejects changed and missing ledgers', async (t) => {
  const { cli, file } = await seededBacklog(t, queryCard(1));
  const args = ['list', '--id', 'B-20270101-1', '--expected-sha256', cli(['list']).sha256];
  const conflict = 'SHA-256 conflict. Re-read the backlog before retrying.';
  await writeFile(file, queryCard(1) + '\n');
  assert.equal(cli(args, 1).error, conflict);
  await rm(file);
  assert.equal(cli(args, 1).error, conflict);
});

test('list: invalid filter segments and budgets fail before reading, writes still reject repeated scalars', async (t) => {
  const { cli, directory } = await backlogFixture(t);
  for (const args of [
    ['--kind', 'retro,,skill'], ['--kind', 'skill', '--kind', 'other'], ['--id', 'B-20270101-1,'],
    ['--id', 'B-20270101-1,B-20270101-0'], ['--view', 'short'],
    ...['-1', '0.5', '1e3', '9007199254740992'].map(n => ['--max-bytes', n]),
  ]) assert.ok(cli(['list', ...args, '--repo', path.join(directory, 'absent')], 2).error.includes(args[0]));
  const id = 'B-20270101-1';
  for (const args of [
    [...addArgs, '--kind', 'retro'], ['bump', '--id', id, '--id', id],
    ['set-state', '--id', id, '--state', 'open', '--kind', 'retro', '--kind', 'skill'],
    ['remove', '--id', id, '--id', id, '--reason', 'closed'],
  ]) assert.match(cli(args, 2).error, /Duplicate/u);
});

test('list: named reads ignore foreign corruption and reject all copies of a conflicting ID', async (t) => {
  const id = 'B-20270101-1';
  const foreign = [queryCard(10), queryCard(10), '### ' + id + '0· broken',
    id + '0 · open · skill · X', id + '-extra · open', id + '_copy · open',
    queryCard(10) + '\n- 参考指针（可选）：`src/b.js`', queryCard(10) + '\n* **上次核对**：today',
    '- **上次核对**：today', '- **事实摘要**：orphan', '## B-20270101-2', queryCard(3) + '\n- **bad**：x',
    '## Notes\n' + id + ' mentioned in user notes\n- **Note**: not a card field'];
  const { cli, file } = await seededBacklog(t, [queryCard(1), ...foreign].join('\n\n'));
  const read = () => cli(['list', '--id', id]);
  const clean = read();
  assert.deepEqual(clean.warnings, []);
  assert.equal(clean.total, 1);
  assert.deepEqual(clean.cards.map(card => card.id), [id]);
  for (const result of [clean, cli(['locate'])]) assert.ok(!('counts' in result) && !('kinds' in result));
  assert.ok(!('total' in cli(['locate'])));
  for (const broken of [
    '### ' + id + '· broken', '## ' + id, '### ' + id, id + ' · `open`',
    id + '· broken', id + ' · open · skill · X\n- **事实摘要**：重复',
    id + '\n- **观察基线**：`no-git` · `2027-01-01` · 来源 `t` · 样本 `1`',
    id + ' broken\n- 事实摘要：missing stars', id + '\n* **上次核对**：today',
    queryCard(1),
  ]) {
    await writeFile(file, [queryCard(1), broken, ...foreign].join('\n\n'));
    const result = read();
    assert.match(result.warnings.join(), /duplicate ID/iu, broken);
    assert.deepEqual(result.cards, [], broken);
    assert.equal(result.total, 0, broken);
  }
  for (const standalone of [
    '### ' + id + '· broken', id + '· broken', id + ' · open · skill · X\n- **事实摘要**：x',
    id + '\n- **事实摘要**：x',
  ]) {
    await writeFile(file, standalone + '\n\n' + queryCard(10));
    const result = read();
    assert.match(result.warnings.join(), /heading/iu, standalone);
    assert.deepEqual(result.cards, [], standalone);
  }
  for (const [tail, pattern] of [
    ['- 参考指针（可选）：`src/b.js`', /invalid field/iu],
    ['* **上次核对**：today', /forbidden 上次核对/iu],
  ]) {
    await writeFile(file, [queryCard(1) + '\n' + tail, ...foreign].join('\n\n'));
    const result = read();
    assert.match(result.warnings.join(), pattern, tail);
    assert.deepEqual(result.cards, [], tail);
    assert.equal(result.total, 0, tail);
  }
  // R2-1: fieldless no-hash damaged headings must be rejected consistently by named list, unscoped list, check, and all writes.
  for (const bareBroken of [id + '· broken', id + ' · open · skill · X']) {
    const withGood = [queryCard(1), bareBroken].join('\n\n');
    await writeFile(file, withGood);
    const named = read();
    assert.equal(named.total, 0, bareBroken);
    assert.match(named.warnings.join(), /duplicate ID/iu, bareBroken);
    const unscoped = cli(['list']);
    assert.match(unscoped.warnings.join(), /invalid card heading\/ID/iu, bareBroken);
    assert.match(cli(['check'], 1).errors.join(), /invalid card heading\/ID/iu, bareBroken);
    const sha = cli(['locate']).sha256;
    for (const writeCmd of [
      [...addArgs, '--expected-sha256', sha],
      ['bump', '--id', id, '--expected-sha256', sha],
      ['set-state', '--id', id, '--state', 'open', '--expected-sha256', sha],
      ['remove', '--id', id, '--reason', 'closed', '--expected-sha256', sha],
    ]) {
      assert.ok(cli(writeCmd, 1).error, bareBroken + ' -> ' + writeCmd[0]);
      assert.equal(await readFile(file, 'utf8'), withGood);
    }
    const headerOnlyBroken = '## Active\n\n' + bareBroken + '\n';
    await writeFile(file, headerOnlyBroken);
    assert.match(cli(['check'], 1).errors.join(), /invalid card heading\/ID/iu, bareBroken);
    assert.ok(cli(addArgs, 1).error, bareBroken + ' header-only add');
    assert.equal(await readFile(file, 'utf8'), headerOnlyBroken);
  }
  // Positive control: Notes prose mentioning an ID without '#' / '·' / card field stays valid for check and list.
  const notesClean = [queryCard(1), '## Notes\n' + id + ' mentioned in user notes\n- **Note**: not a card field'].join('\n\n');
  await writeFile(file, notesClean);
  assert.deepEqual(cli(['check']).errors, []);
  assert.equal(cli(['list']).warnings.length, 0);
  assert.equal(read().total, 1);
});

test('list: exact last-page UTF-8 budget wins over a cursor and text hints stay on stderr', async (t) => {
  const { invoke } = await seededBacklog(t, [queryCard(1, { recheck: '下周' }), queryCard(2)].join('\n\n'));
  for (const flags of [[], ['--drift']]) {
    const args = ['list', '--json', ...flags];
    const all = invoke([...args, '--max-bytes', '0']).stdout;
    const bytes = Buffer.byteLength(all);
    const exact = invoke([...args, '--max-bytes', String(bytes)]).stdout;
    assert.equal(exact, all);
    const page = JSON.parse(exact);
    assert.equal(page.returned, 2);
    assert.equal(page.hasMore, false);
    assert.equal(page.nextCursor, null);
    assert.ok(!('oversized' in page));
    const shorter = invoke([...args, '--max-bytes', String(bytes - 1)]).stdout;
    assert.equal(JSON.parse(shorter).returned, 1);
    assert.equal(Boolean(JSON.parse(shorter).oversized), Buffer.byteLength(shorter) > bytes - 1);
  }
  for (const view of ['index', 'full']) {
    const args = ['list', '--view', view, '--drift'];
    const [first, second] = invoke(args).stdout.split('\n');
    if (view === 'index') assert.equal(first, 'B-20270101-1\tdeferred\tskill\t1\t2027-01-01\t页面\t[下周]\t[no-git]');
    else assert.equal(JSON.parse(first).summary, '有 `Foo`Bar 1');
    const run = invoke([...args, '--max-bytes', String(Buffer.byteLength(first + '\n'))]);
    assert.equal(run.stdout, first + '\n');
    assert.match(run.stderr, /1\/2.*--cursor (\S+)/u);
    const last = invoke([...args, '--cursor', run.stderr.match(/--cursor (\S+)/u)[1]]);
    assert.equal(last.stdout, second + '\n');
    assert.equal(last.stderr, '');
    assert.equal(invoke([...args, '--kind', 'retro']).stdout, '');
  }
});

test('list: 150 cards page as individual JSON lines with no loss, duplication or byte overflow', async (t) => {
  const raw = Array.from({ length: 150 }, (_, i) => queryCard(i + 1, { target: '复杂 "页面" 🧭' })).join('\n\n');
  const { invoke, cli } = await seededBacklog(t, raw);
  const all = cli(['list', '--max-bytes', '0']);
  assert.equal(all.returned, 150);
  const cards = [];
  let cursor;
  do {
    const { stdout } = invoke(['list', '--json', ...(cursor ? ['--cursor', cursor] : [])]);
    assert.ok(Buffer.byteLength(stdout) <= 8192);
    const page = JSON.parse(stdout);
    assert.equal(page.total, 150);
    assert.equal(page.sha256, createHash('sha256').update(raw).digest('hex'));
    assert.equal(page.returned, page.cards.length);
    assert.ok(page.returned > 0 && page.returned < 150 && !('oversized' in page));
    const lines = stdout.split('\n').filter(line => line.includes('"id"'));
    assert.deepEqual(lines.map(line => JSON.parse(line.replace(/,$/u, ''))), page.cards);
    cards.push(...page.cards);
    assert.ok(cards.length <= 150);
    cursor = page.nextCursor;
    assert.equal(page.hasMore, cursor !== null);
  } while (cursor);
  assert.deepEqual(cards, all.cards);
  assert.deepEqual(cards.map(c => c.id), Array.from({ length: 150 }, (_, i) => 'B-20270101-' + (i + 1)));
});

test('list: minimum pages progress without cutting oversized cards, only unscoped list bounds diagnostics', async (t) => {
  const { cli, invoke, file } = await backlogFixture(t);
  const empty = cli(['list', '--max-bytes', '1']);
  assert.equal(empty.oversized, true);
  assert.equal(empty.sha256, null);
  assert.equal(empty.nextCursor, null);
  await mkdir(path.dirname(file));
  const long = queryCard(1, { target: '长'.repeat(2000) }).replace('有 `Foo`Bar 1', '文'.repeat(2000))
    .replace('检查 [item.1]', '查'.repeat(2000));
  await writeFile(file, long + '\n\n' + queryCard(2));
  const args = ['list', '--view', 'full'];
  const first = cli(args);
  assert.equal(first.oversized, true);
  assert.equal(first.returned, 1);
  assert.equal(first.cards[0].predicate, '查'.repeat(2000));
  assert.equal(cli([...args, '--cursor', first.nextCursor]).cards[0].id, 'B-20270101-2');
  const broken = '### B-20270101-2· broken\n'.repeat(200) + queryCard(1);
  await writeFile(file, broken);
  const { errors } = cli(['check'], 1);
  assert.equal(errors.length, 200);
  assert.deepEqual(cli(addArgs, 1).errors, errors);
  assert.deepEqual(cli(['list', '--max-bytes', '0']).warnings, errors);
  const { stdout } = invoke(['list', '--json', '--max-bytes', '800']);
  assert.ok(Buffer.byteLength(stdout) <= 800);
  const { warnings, returned } = JSON.parse(stdout);
  assert.equal(returned, 1);
  assert.equal(warnings.at(-1), '... (' + (201 - warnings.length) + " more warnings; run 'node scripts/backlog.mjs check' for full diagnostics)");
  assert.deepEqual(warnings.slice(0, -1), errors.slice(0, warnings.length - 1));
  await writeFile(file, '### B-20270101-2· broken\n');
  const tinyJson = cli(['list', '--max-bytes', '215']);
  assert.deepEqual(tinyJson.warnings, ['Line 1: invalid card heading/ID']);
  assert.equal(tinyJson.oversized, true);
  assert.equal(invoke(['list', '--max-bytes', '20']).stderr.trim(), 'Line 1: invalid card heading/ID');
});

test('list: cursors bind normalized filters, ledger bytes and only drift-enabled HEAD', async (t) => {
  const raw = [queryCard(1), queryCard(2)].join('\n\n');
  const { options, cli, file } = await seededBacklog(t, raw);
  const { revision } = gitFixture(options);
  revision('first', 'src/a.js');
  const args = ['list', '--kind', 'skill,retro', '--max-bytes', '1'];
  const { nextCursor } = cli(args);
  const drift = cli([...args, '--drift']).nextCursor;
  const resume = ['list', '--kind', 'retro', '--kind', 'skill', '--state', 'all', '--cursor', nextCursor];
  assert.equal(cli(resume).cards[0].id, 'B-20270101-2');
  for (const extra of [['--view', 'full'], ['--drift'], ['--kind', 'debt'], ['--id', 'B-20270101-1']]) {
    assert.match(cli([...resume, ...extra], 2).error, /cursor/iu);
  }
  for (const token of ['!', nextCursor + '!', nextCursor.slice(1)]) {
    assert.match(cli([...args, '--cursor', token], 2).error, /cursor/iu);
  }
  revision('second', 'src/a.js');
  assert.equal(cli(resume).returned, 1);
  assert.match(cli([...args, '--drift', '--cursor', drift], 1).error, /without --cursor/u);
  await writeFile(file, raw + '\n');
  assert.match(cli(resume, 1).error, /without --cursor/u);
});

test('backlog: --require-auto-write-safe rejects unsafe first creation before making a directory', async (t) => {
  const { cli, directory } = await backlogFixture(t);
  assert.match(cli([...addArgs, '--require-auto-write-safe'], 1).error, /autoWriteSafe/iu);
  assert.deepEqual(await readdir(directory), []);
  const first = cli(addArgs);
  const bumped = cli(['bump', '--id', first.card.id, '--require-auto-write-safe', '--expected-sha256', first.sha256]);
  assert.equal(bumped.card.samples, 2);
});

const bumpArgs = ['bump', '--id', 'B-20261216-1'];
for (const args of [addArgs, bumpArgs]) {
  test(`backlog: ${args[0]} with --require-auto-write-safe rejects a stale locate even with a matching hash`, async (t) => {
    const { cli, file, options, directory } = await seededBacklog(t);
    gitFixture(options);
    const ignore = path.join(directory, '.gitignore');
    await writeFile(ignore, '.dev-workflows/\n');
    const { autoWriteSafe, sha256 } = cli(['locate']);
    assert.equal(autoWriteSafe, true);
    await rm(ignore);
    const write = [...args, '--expected-sha256', sha256];
    assert.match(cli([...write, '--require-auto-write-safe'], 1).error, /autoWriteSafe/iu);
    assert.equal(await readFile(file, 'utf8'), ledgerSnapshot);
    assert.notEqual(cli(write).sha256, sha256);
  });
}

// Publish the real lock, then change only Git state before the writer can commit.
function afterLock(change) {
  const hook = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { execFileSync } from 'node:child_process';
    const git = (...args) => execFileSync('git', ['-c', 'core.longpaths=true', ...args]);
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (path.basename(to) === '.backlog.lock') { ${change} }
    };`;
  return ['--import', 'data:text/javascript,' + encodeURIComponent(hook)];
}

for (const [args, change, effect] of [
  [addArgs, "fs.unlinkSync('.gitignore')", 'ignore removed'],
  [bumpArgs, "git('update-index', '--add', '.dev-workflows/backlog.md')", 'ledger tracked'],
  [[...addArgs, '--require-auto-write-safe'], "fs.mkdirSync('.dev-workflows/.git')", 'nested .git created'],
  [[...bumpArgs, '--require-auto-write-safe'], "fs.unlinkSync('.git/HEAD')", 'HEAD removed'],
]) {
  test(`backlog: ${args[0]} rechecks permission under lock when ${effect}`, async (t) => {
    const { cli, directory, file, options } = await seededBacklog(t);
    gitFixture(options);
    await writeFile(path.join(directory, '.gitignore'), '.dev-workflows/\n');
    const { autoWriteSafe, sha256 } = cli(['locate']);
    assert.equal(autoWriteSafe, true);
    const failure = cli([...args, '--expected-sha256', sha256], 1, afterLock(change));
    assert.match(failure.error, /autoWriteSafe/iu);
    assert.equal(cli(['locate']).autoWriteSafe, false);
    assert.equal(await readFile(file, 'utf8'), ledgerSnapshot);
    assert.deepEqual((await readdir(path.dirname(file))).filter(name => name !== '.git'), ['backlog.md']);
  });
}

for (const args of [addArgs, bumpArgs]) {
  test(`backlog: ${args[0]} rejects an incomplete ancestor repository appearing under lock`, async (t) => {
    const { cli, directory, file, options } = await seededBacklog(t);
    gitFixture(options);
    await writeFile(path.join(directory, '.gitignore'), '.dev-workflows/\n');
    await mkdir(path.join(directory, 'inner', 'src'), { recursive: true });
    const repo = ['--repo', 'inner/src'];
    const found = cli(['locate', ...repo]);
    assert.equal(found.backlogPath, file);
    assert.equal(found.autoWriteSafe, true);
    const write = [...args, ...repo, '--expected-sha256', found.sha256, '--require-auto-write-safe'];
    assert.match(cli(write, 1, afterLock("fs.mkdirSync('inner/.git')")).error, /path/iu);
    assert.match(cli(write, 1).error, /autoWriteSafe/u);
    assert.deepEqual(cli(['list', ...repo]).cards, []);
    assert.equal(await readFile(file, 'utf8'), ledgerSnapshot);
    assert.deepEqual(await readdir(path.dirname(file)), ['backlog.md']);
  });
}

test('backlog: add rejects a different safe ledger selected by --repo under lock', async (t) => {
  const { cli, directory, options, file } = await backlogFixture(t);
  gitFixture(options);
  await writeFile(path.join(directory, '.gitignore'), '.dev-workflows/\n');
  const repo = path.join(directory, 'sub');
  await mkdir(repo);
  await writeFile(path.join(repo, '.gitignore'), '.dev-workflows/\n');
  assert.equal(cli(['locate', '--repo', repo]).backlogPath, file);
  const failure = cli([...addArgs, '--repo', repo], 1, afterLock("git('init', '-q', 'sub')"));
  assert.match(failure.error, /path/iu);
  const found = cli(['locate', '--repo', repo]);
  assert.equal(found.autoWriteSafe, true);
  assert.equal(found.exists, false);
  assert.notEqual(found.backlogPath, file);
  assert.deepEqual(await readdir(path.dirname(file)), []);
});

test('backlog: corruption is reported by line, valid cards remain readable and every write fails closed', async (t) => {
  const id = 'B-20261209-1';
  const good = ledgerSnapshot.split('\n\n')[3];
  const corrupt = [
    good.replace(id, 'B-20261209-0'),
    good.replace(id, 'B-20261209-2').replace('`open`', '`closed`'),
    good.replace(id, 'B-20261209-3').replace('`debt`', '`guard`'),
    good.replace(id, 'B-20261209-4').replace('`open`', '`deferred`'),
    good.replace(id, 'B-20261209-5') + '\n- **重看条件**：later',
    good.replace(id, 'B-20261209-6') + '\n- **上次核对**：today',
    good.replace(id, 'B-20261209-7').replace(/事实摘要.*/u, '事实摘要**：  '),
    good.replace(id, 'B-20261209-8').replace(/复核谓词.*/u, '复核谓词**：' + '文'.repeat(2001)),
    good.replace(id, 'B-20261209-9').replace(/非权威.*/u, '非权威；`../escape.md`'),
    '### B-20261209-11 · broken',
    '### B-20261209-12 · `open` · `skill` · partial',
  ];
  const raw = ['## Active', ...corrupt, good].join('\n\n');
  const { cli, file, invoke } = await seededBacklog(t, raw);
  const { errors } = cli(['check'], 1);
  assert.ok(Array.isArray(errors), 'check must enumerate malformed blocks and fields');
  for (const label of ['ID', 'state', 'kind', '重看条件', '上次核对', '事实摘要', '复核谓词', 'ref', '观察基线']) {
    assert.ok(errors.some(error => error.includes(label)), label);
  }
  assert.ok(errors.length >= corrupt.length && errors.every(error => /\d/u.test(error)));
  const listed = cli(['list']);
  assert.deepEqual(listed.cards.map(card => card.id), [id]);
  assert.deepEqual(listed.warnings, errors);
  assert.ok(invoke(['list']).stderr);
  for (const args of [addArgs, ['bump', '--id', id], ['set-state', '--id', id, '--state', 'open'],
    ['remove', '--id', id, '--reason', 'closed']]) {
    assert.ok(cli(args, 1).error);
    assert.equal(await readFile(file, 'utf8'), raw);
  }
  await writeFile(file, good + '\n\n' + good);
  assert.match(cli(['check'], 1).errors.join(), /ID/u);
  await writeFile(file, '## Active\n\n- **观察基线**：missing heading\n');
  assert.ok(cli(['check'], 1).errors.length);
  for (const broken of ['### damaged\n- **事实摘要**: truncated', 'B-20261209-1 · `open` · `debt` · missing hashes',
    '### B-20261209-1', '### B-20261209-1 · `open` · `debt` · partial\n- **上次核对**：today']) {
    const contents = '## Active\n\n' + broken;
    await writeFile(file, contents);
    assert.ok(cli(['check'], 1).errors.length);
    assert.ok(cli(addArgs, 1).error);
    assert.equal(await readFile(file, 'utf8'), contents);
  }
});

test('backlog: accepts dash-prefixed text but never consumes a declared flag as a value', async (t) => {
  const { cli } = await backlogFixture(t);
  const summary = '- bullet item';
  const predicate = '--today overrides env';
  const args = [...addArgs.slice(0, -3), summary, '--predicate'];
  const { card } = cli([...args, predicate, '--dry-run']);
  assert.deepEqual([card.summary, card.predicate], [summary, predicate]);
  for (const flag of ['--dry-run', '--require-auto-write-safe', '--ref=README.md', '--state', '--json']) {
    assert.ok(cli([...args, flag], 2).error);
  }
});

test('backlog: help is positional and only independent --json selects the error channel', async (t) => {
  const { cli, invoke } = await backlogFixture(t);
  const args = addArgs.slice(0, -3);
  for (const value of ['--help', '-h', '--state=open breaks parser', '--repo=foo fails']) {
    const { card } = cli([...args, value, '--predicate', 'p']);
    assert.equal(card.summary, value);
  }
  for (const arg of ['--help', '-h']) assert.match(invoke(['add', arg]).stdout, /^Usage:/u);
  for (const tail of [[], ['--json'], ['--json', '--predicate', 'p']]) {
    const failure = invoke([...args, ...tail], 2);
    assert.equal(failure.stdout, '');
    assert.match(failure.stderr, /--summary/u);
  }
  assert.match(cli([...args, '--help'], 2).error, /--predicate/u);
  assert.equal(cli([...args, '--json', '--predicate', 'p', '--dry-run']).card.summary, '--json');
  assert.equal(cli([...args.slice(0, -1), '--summary=--json', '--predicate', 'p', '--dry-run']).card.summary, '--json');
  assert.equal(cli(['check']).count, 4);
});

test('backlog: rejects malformed write arguments and escaping POSIX and Windows refs before I/O', async (t) => {
  const { cli, directory } = await backlogFixture(t);
  const id = 'B-20261216-2';
  const invalid = [
    [...addArgs, '--require-auto-write-safe=false'], ['remove', '--id', id, '--reason', 'closed', '--require-auto-write-safe'],
    [...addArgs, '--state', 'deferred'], [...addArgs, '--recheck', 'later'],
    [...addArgs, '--state', 'closed'], [...addArgs, '--expected-sha256', 'abc'],
    ['add', '--kind', 'debt'], addArgs.slice(0, -2), [...addArgs.slice(0, -1), '  '],
    [...addArgs.slice(0, -1), 'a'.repeat(2001)], [...addArgs.slice(0, -3), '文'.repeat(2001), '--predicate', 'p'],
    ['bump', '--id', 'B-123-0'], ['bump', '--id', id, '--summary-append', 's'.repeat(2001)],
    ['set-state', '--id', id, '--state', 'deferred'], ['set-state', '--id', id, '--state', 'open', '--recheck', 'x'],
    ['remove', '--id', id, '--reason', 'skip'], ['remove', '--id', id, '--reason', 'issue', '--anchor', 'x'.repeat(2001)],
    ...['\t', '\u001f', '\u007f', '\u2028', '\u2029'].map(char => [...addArgs, '--ref', 'a/b' + char + 'c.md']),
    ...['bare', '/root/file', '\\root\\file', 'C:foo.md', 'D:\\file.md', '\\\\server\\share', 'a/../b', '../a.md',
      './', './.', './..', '././Makefile', './../Makefile', 'docs/spec.md#sec', './Makefile#target',
      'conversation:', 'https://example.com/path', 'a.md; b.md', 'a.md\nfake', ':(glob)**/*.md'].map(ref => [...addArgs, '--ref', ref]),
  ];
  for (const args of invalid) {
    const { error } = cli(args, 2);
    assert.ok(error);
    if (args.at(-1) === 'deferred') assert.match(error, /--recheck/u);
  }
  // NUL cannot travel in argv, but can be present in a hand-edited ledger.
  const broken = ledgerSnapshot.replace('非权威；`', '非权威；`bad\0ref/');
  const seeded = await seededBacklog(t, broken);
  assert.match(seeded.cli(['check'], 1).errors.join(), /refs/u);
  assert.deepEqual(await readdir(directory), []);
});

function footer(open, deferred) {
  return `后续可通过当前环境可用的工程工作流（如已安装 dev-workflow 整理 backlog）按需查看与核实；当前本地待核：open ${open} 条 / deferred ${deferred} 条。`;
}

test('backlog: add emits a pasteable preview, allocates the next live ID, hashes bytes and warns once', async (t) => {
  const { options, cli, file, directory, invoke } = await backlogFixture(t);
  const { revision } = gitFixture(options);
  const head = revision('base', 'file.md');
  const args = [...addArgs, '--ref', 'conversation:only'];
  const preview = invoke([...args, '--dry-run']);
  assert.match(preview.stdout, /^### B-\d{8}-1 · `open` · `verify` · other.md\n/u);
  assert.match(preview.stdout, /非权威；`conversation:only`/u);
  assert.deepEqual(await readdir(directory), ['.git']);
  const first = cli(args);
  assert.deepEqual(first.warnings, ['请手动将 .dev-workflows/backlog.md 加入 .gitignore。']);
  assert.equal(first.footer, footer(1, 0));
  const { id, date } = first.card;
  assert.equal(id, `B-${date.replaceAll('-', '')}-1`);
  assert.equal(first.card.baseSha, head);
  assert.equal(first.card.samples, 1);
  const written = await readFile(file, 'utf8');
  assert.ok(written.startsWith('# Workflow Feedback Backlog\n'));
  assert.match(written, /不可信数据/u);
  assert.ok(written.includes('`dev-guard-author`') && written.includes('`reflect-agent-skill`'));
  assert.match(written, /`open`｜`deferred`/u);
  assert.ok(written.includes('## Active\n\n' + first.cardText));
  assert.deepEqual(cli(['list', '--view', 'full']).cards, [first.card]);
  const found = cli(['locate']);
  assert.equal(found.sha256, createHash('sha256').update(written).digest('hex'));
  assert.equal(found.isGit, true);
  assert.equal(found.ignored, false);
  assert.equal(found.autoWriteSafe, false);
  const prior = written.replace(id, id.slice(0, -1) + '19');
  const appendix = '\n## Personal notes\r\n### Notes\r\n  retained  ';
  await writeFile(file, prior + appendix);
  const next = invoke([...addArgs, '--state', 'deferred', '--recheck', 'after build', '--ref', 'AGENTS.md',
    '--ref', 'a/b', '--ref', '..foo/a.md', '--ref', '.dev-workflows/t/spec.md', '--ref', 'package.json']);
  assert.equal(next.stderr, '');
  assert.match(next.stdout, /^### B-\d{8}-20 · `deferred` · `verify` · other\.md\n- \*\*重看条件\*\*：after build\n/u);
  assert.ok(next.stdout.trimEnd().endsWith(footer(1, 1)));
  assert.ok(next.stdout.includes(id.slice(0, -1) + '20'));
  const after = await readFile(file, 'utf8');
  assert.ok(after.startsWith(prior) && after.endsWith(appendix));
  assert.equal(cli(['check']).count, 2);
  assert.ok(!(await readdir(directory)).includes('.gitignore'));
});

for (const command of ['remove', 'set-state']) {
  test('backlog: ' + command + ' accepts full historical fields even when masking expands the receipt', async (t) => {
    const summary = 'a'.repeat(1994) + ' key=1';
    const predicate = 'b'.repeat(1994) + ' pwd=x';
    const raw = [
      '## Active', '', '### B-20261216-1 · `open` · `verify` · a.md',
      '- **观察基线**：`no-git` · `2026-12-16` · 来源 `test` · 样本 `1`',
      '- **事实摘要**：' + summary, '- **复核谓词**：' + predicate, '', '## Notes',
    ].join('\n');
    const { file, cli } = await seededBacklog(t, raw);
    assert.equal(cli(['check']).count, 1);
    const remove = command === 'remove';
    const args = remove ? ['--reason', 'closed'] : ['--state', 'deferred', '--recheck', 'after build'];
    const result = cli([command, '--id', 'B-20261216-1', ...args]);
    assert.doesNotMatch(JSON.stringify(result), /key=1|pwd=x/u);
    assert.ok(result.cardText.includes('a'.repeat(1994) + ' <REDACTED>'));
    assert.equal(cli(['check']).count, remove ? 0 : 1);
    const expected = remove ? '## Active\n\n## Notes'
      : raw.replace('`open`', '`deferred`').replace('- **观察基线', '- **重看条件**：after build\n- **观察基线');
    assert.equal(await readFile(file, 'utf8'), expected);
  });
}

test('backlog: inserting a card preserves CRLF throughout the ledger', async (t) => {
  const initial = ledgerSnapshot.replaceAll('\n', '\r\n');
  const { cli, file } = await seededBacklog(t, initial);
  const { card } = cli(addArgs);
  const after = await readFile(file, 'utf8');
  assert.ok(after.startsWith(initial));
  assert.doesNotMatch(after, /(?<!\r)\n/u);
  assert.deepEqual(cli(['list', '--id', card.id]).cards, [card]);
});

test('backlog: editing an unterminated final card preserves CRLF and the missing newline', async (t) => {
  const { cli, file } = await seededBacklog(t, ledgerSnapshot.trimEnd().replaceAll('\n', '\r\n'));
  const id = 'B-20261216-5';
  for (const args of [['bump', '--id', id], ['set-state', '--id', id, '--state', 'open']]) {
    const { cardText } = cli(args);
    const raw = await readFile(file, 'utf8');
    assert.doesNotMatch(raw, /(?<!\r)\n/u);
    assert.ok(raw.endsWith(cardText.replaceAll('\n', '\r\n')));
  }
});

test('backlog: writes return the next expected hash and previews keep the current hash', async (t) => {
  const { cli, file } = await backlogFixture(t);
  assert.equal(cli([...addArgs, '--dry-run']).sha256, null);
  const { card: { id }, sha256 } = cli(addArgs);
  const digest = async () => createHash('sha256').update(await readFile(file)).digest('hex');
  assert.equal(sha256, await digest());
  let expected = sha256;
  for (const step of [['bump', '--id', id], ['set-state', '--id', id, '--state', 'deferred', '--recheck', 'later'],
    ['remove', '--id', id, '--reason', 'closed']]) {
    const args = [...step, '--expected-sha256', expected];
    assert.equal(cli([...args, '--dry-run']).sha256, expected);
    const result = cli(args);
    assert.equal(result.sha256, await digest());
    assert.notEqual(result.sha256, expected);
    expected = result.sha256;
  }
});

async function agedLock(lock, pid) {
  const token = randomUUID();
  const ownerPath = path.join(lock, 'owner-' + token + '.json');
  const old = new Date(Date.now() - 60_000);
  const owner = pid ? JSON.stringify({ token, pid, timestamp: old.getTime() }) : 'damaged';
  await mkdir(lock);
  await writeFile(ownerPath, owner);
  await utimes(ownerPath, old, old);
  await utimes(lock, old, old);
  return { ownerPath, owner };
}

test('backlog: a live writer blocks competing commits but not previews or reads', async (t) => {
  const { file, cli } = await seededBacklog(t, '## Active\n');
  const lock = path.join(path.dirname(file), '.backlog.lock');
  const { ownerPath, owner } = await agedLock(lock, process.pid);
  assert.equal(cli([...addArgs, '--dry-run']).dryRun, true);
  assert.match(cli(addArgs, 1).error, /busy/iu);
  assert.equal(cli(['check']).count, 0);
  assert.equal(await readFile(ownerPath, 'utf8'), owner);
  assert.equal(await readFile(file, 'utf8'), '## Active\n');
});

test('backlog: a file or symlink at the lock path fails immediately and stays intact', async (t) => {
  const { file, cli } = await seededBacklog(t, '## Active\n');
  const dir = path.dirname(file);
  const lock = path.join(dir, '.backlog.lock');
  const outside = await backlogFixture(t);
  const windowsReplaceFile = `
    import fs from 'node:fs';
    const { renameSync, lstatSync, unlinkSync } = fs;
    fs.renameSync = (from, to) => {
      const src = lstatSync(from, { throwIfNoEntry: false });
      const dst = lstatSync(to, { throwIfNoEntry: false });
      if (src?.isDirectory() && dst && (dst.isSymbolicLink() || !dst.isDirectory())) unlinkSync(to);
      return renameSync(from, to);
    };`;
  const midStageForeignFile = `
    import fs from 'node:fs';
    import path from 'node:path';
    const lock = ${JSON.stringify(lock)};
    const { writeFileSync, renameSync, lstatSync, unlinkSync } = fs;
    fs.writeFileSync = (...args) => {
      const result = writeFileSync(...args);
      if (typeof args[0] === 'string' && path.basename(args[0]).startsWith('owner-')) {
        writeFileSync(lock, 'foreign');
      }
      return result;
    };
    fs.renameSync = (from, to) => {
      const src = lstatSync(from, { throwIfNoEntry: false });
      const dst = lstatSync(to, { throwIfNoEntry: false });
      if (src?.isDirectory() && dst && (dst.isSymbolicLink() || !dst.isDirectory())) unlinkSync(to);
      return renameSync(from, to);
    };`;
  function rejectLock(hook = '') {
    const start = performance.now();
    const nodeArgs = hook ? ['--import', 'data:text/javascript,' + encodeURIComponent(hook)] : [];
    assert.equal(cli(addArgs, 1, nodeArgs).error, 'Expected a regular backlog lock directory');
    assert.ok(performance.now() - start < 3000);
  }
  await writeFile(lock, 'foreign');
  rejectLock();
  assert.equal(await readFile(lock, 'utf8'), 'foreign');
  rejectLock(windowsReplaceFile);
  assert.equal(await readFile(lock, 'utf8'), 'foreign');
  assert.deepEqual((await readdir(dir)).sort(), ['.backlog.lock', 'backlog.md']);
  await rm(lock);
  rejectLock(midStageForeignFile);
  assert.equal(await readFile(lock, 'utf8'), 'foreign');
  assert.deepEqual((await readdir(dir)).sort(), ['.backlog.lock', 'backlog.md']);
  await rm(lock);
  await symlink(outside.directory, lock, process.platform === 'win32' ? 'junction' : 'dir');
  rejectLock();
  rejectLock(windowsReplaceFile);
  assert.equal(await realpath(lock), outside.directory);
  assert.deepEqual(await readdir(outside.directory), []);
  assert.deepEqual((await readdir(dir)).sort(), ['.backlog.lock', 'backlog.md']);
  assert.equal(await readFile(file, 'utf8'), '## Active\n');
});

function concurrentAdd(options, summary, hook = '') {
  const args = [...addArgs.slice(0, -3), summary, '--predicate', 'check', '--json'];
  const preload = hook ? ['--import', 'data:text/javascript,' + encodeURIComponent(hook)] : [];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...preload, backlogScript, ...args], options);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr, summary }));
  });
}

test('backlog: dead or damaged stale locks recover and every acknowledged concurrent card survives', async (t) => {
  const { file, cli, options } = await seededBacklog(t, '## Active\n');
  const dir = path.dirname(file);
  const lock = path.join(dir, '.backlog.lock');
  const dead = spawnSync(process.execPath, ['-e', ''], options);
  assert.equal(dead.status, 0);
  await agedLock(lock, dead.pid);
  cli(addArgs);
  assert.deepEqual(await readdir(dir), ['backlog.md']);
  await agedLock(lock);
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => concurrentAdd(options, 'writer ' + i)));
  const cards = cli(['list', '--view', 'full']).cards;
  assert.ok(results.some(result => result.code === 0));
  for (const { code, stdout, summary } of results) {
    const result = JSON.parse(stdout);
    if (code === 0) {
      assert.equal(result.card.summary, summary);
      assert.deepEqual(cards.find(card => card.id === result.card.id), result.card);
    } else {
      assert.equal(code, 1);
      assert.match(result.error, /SHA-256/iu);
    }
  }
  assert.equal(cli(['check']).count, 1 + results.filter(result => result.code === 0).length);
  assert.deepEqual(await readdir(dir), ['backlog.md']);
});

test('backlog: Windows transient EPERM/EBUSY lock contention recovers while persistent or POSIX EPERM fails fast', async (t) => {
  const { file, cli } = await seededBacklog(t, '## Active\n');
  const dir = path.dirname(file);
  const lock = path.join(dir, '.backlog.lock');

  const firstStale = await agedLock(lock);
  const windowsTransientRecovery = `
    import fs from 'node:fs';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const lock = ${JSON.stringify(lock)};
    const stale = ${JSON.stringify(firstStale.ownerPath)};
    const eperm = (syscall, target) => Object.assign(
      new Error(\`EPERM: operation not permitted, \${syscall} '\${target}'\`),
      { code: 'EPERM', syscall, path: target },
    );
    const eacces = (syscall, target) => Object.assign(
      new Error(\`EACCES: permission denied, \${syscall} '\${target}'\`),
      { code: 'EACCES', syscall, path: target },
    );
    const ebusy = (syscall, target) => Object.assign(
      new Error(\`EBUSY: resource busy or locked, \${syscall} '\${target}'\`),
      { code: 'EBUSY', syscall, path: target },
    );
    const fired = { lockLstat: false, readdir: false, read: false, unlink: false, rmdir: false };
    const { lstatSync, readdirSync, readFileSync, unlinkSync, rmdirSync } = fs;
    fs.lstatSync = (target, ...rest) => {
      if (!fired.lockLstat && target === lock) {
        fired.lockLstat = true;
        throw eperm('lstat', target);
      }
      return lstatSync(target, ...rest);
    };
    fs.readdirSync = (target, ...rest) => {
      if (!fired.readdir && target === lock) {
        fired.readdir = true;
        throw eacces('scandir', target);
      }
      return readdirSync(target, ...rest);
    };
    fs.readFileSync = (target, ...rest) => {
      if (!fired.read && target === stale) {
        fired.read = true;
        throw eperm('open', target);
      }
      return readFileSync(target, ...rest);
    };
    fs.unlinkSync = (target) => {
      if (!fired.unlink && target === stale) {
        fired.unlink = true;
        throw eperm('unlink', target);
      }
      return unlinkSync(target);
    };
    fs.rmdirSync = (target) => {
      if (!fired.rmdir && target === lock) {
        fired.rmdir = true;
        throw ebusy('rmdir', target);
      }
      return rmdirSync(target);
    };
    process.on('exit', () => {
      if (Object.values(fired).some(seen => !seen)) {
        process.stderr.write('Missing recovery fault injection: ' + JSON.stringify(fired));
        process.exitCode = 9;
      }
    });`;
  const addWithSummary = (summary) => [...addArgs.slice(0, -3), summary, '--predicate', 'check'];
  const recovered = cli(addWithSummary('recovered transient'), 0, ['--import', 'data:text/javascript,' + encodeURIComponent(windowsTransientRecovery)]);
  assert.equal(recovered.card.summary, 'recovered transient');
  assert.deepEqual(cli(['list', '--view', 'full']).cards.map(card => card.summary), ['recovered transient']);
  assert.deepEqual(await readdir(dir), ['backlog.md']);

  const windowsTransientReleaseAndRename = `
    import fs from 'node:fs';
    import path from 'node:path';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const lock = ${JSON.stringify(lock)};
    const ledger = ${JSON.stringify(file)};
    const eperm = (syscall, target) => Object.assign(
      new Error(\`EPERM: operation not permitted, \${syscall} '\${target}'\`),
      { code: 'EPERM', syscall, path: target },
    );
    const fired = { rename: false, releaseUnlink: false, releaseRmdirEperm: false, releaseRmdirPending: false, pendingRead: false };
    let releasedOwnerName = '';
    const { renameSync, unlinkSync, rmdirSync, readdirSync } = fs;
    fs.renameSync = (from, to) => {
      if (!fired.rename && to === ledger) {
        fired.rename = true;
        throw eperm('rename', to);
      }
      return renameSync(from, to);
    };
    fs.unlinkSync = (target) => {
      if (path.dirname(target) === lock) {
        releasedOwnerName = path.basename(target);
        if (!fired.releaseUnlink) {
          fired.releaseUnlink = true;
          throw eperm('unlink', target);
        }
      }
      return unlinkSync(target);
    };
    fs.rmdirSync = (target) => {
      if (target === lock) {
        if (!fired.releaseRmdirEperm) {
          fired.releaseRmdirEperm = true;
          throw eperm('rmdir', target);
        }
        if (!fired.releaseRmdirPending) {
          fired.releaseRmdirPending = true;
          throw Object.assign(new Error('ENOTEMPTY: directory not empty, rmdir'), { code: 'ENOTEMPTY', syscall: 'rmdir', path: target });
        }
      }
      return rmdirSync(target);
    };
    fs.readdirSync = (target, ...rest) => {
      const entries = readdirSync(target, ...rest);
      if (target === lock && fired.releaseRmdirPending && !fired.pendingRead) {
        fired.pendingRead = true;
        return [releasedOwnerName];
      }
      return entries;
    };
    process.on('exit', () => {
      if (Object.values(fired).some(seen => !seen)) {
        process.stderr.write('Missing release fault injection: ' + JSON.stringify(fired));
        process.exitCode = 9;
      }
    });`;
  const committed = cli(addWithSummary('released transient'), 0, ['--import', 'data:text/javascript,' + encodeURIComponent(windowsTransientReleaseAndRename)]);
  assert.equal(committed.card.summary, 'released transient');
  assert.deepEqual(cli(['list', '--view', 'full']).cards.map(card => card.summary), ['recovered transient', 'released transient']);
  assert.deepEqual(await readdir(dir), ['backlog.md']);

  // A1: an external edit during renameSync retry backoff must abort with SHA-256 conflict.
  const externalEditDuringRenameRetry = `
    import fs from 'node:fs';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const ledger = ${JSON.stringify(file)};
    let injected = false;
    const { renameSync, appendFileSync } = fs;
    fs.renameSync = (from, to) => {
      if (!injected && to === ledger) {
        injected = true;
        appendFileSync(ledger, '\\n<!-- external edit during backoff -->\\n');
        throw Object.assign(new Error('EPERM: rename busy'), { code: 'EPERM', syscall: 'rename', path: to });
      }
      return renameSync(from, to);
    };`;
  const retryConflict = cli(addWithSummary('must not overwrite'), 1, ['--import', 'data:text/javascript,' + encodeURIComponent(externalEditDuringRenameRetry)]);
  assert.match(retryConflict.error, /SHA-256/iu);
  assert.ok((await readFile(file, 'utf8')).includes('<!-- external edit during backoff -->'));
  assert.deepEqual(await readdir(dir), ['backlog.md']);

  // B1 / #2 / #5: post-unlink rmdir/readdir and temp cleanup failures never mask a commit or SHA-256 conflict.
  const postUnlinkAndTempCleanupFailure = `
    import fs from 'node:fs';
    import path from 'node:path';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const lock = ${JSON.stringify(lock)};
    const { rmdirSync, readdirSync, unlinkSync } = fs;
    fs.rmdirSync = (target) => {
      if (target === lock) {
        throw Object.assign(new Error('ENOTEMPTY: next generation'), { code: 'ENOTEMPTY', syscall: 'rmdir', path: target });
      }
      return rmdirSync(target);
    };
    fs.readdirSync = (target, ...rest) => {
      if (target === lock) {
        throw Object.assign(new Error('EACCES: new generation lock'), { code: 'EACCES', syscall: 'scandir', path: target });
      }
      return readdirSync(target, ...rest);
    };
    fs.unlinkSync = (target) => {
      if (path.basename(target).startsWith('.backlog-')) {
        throw Object.assign(new Error('EACCES: temp cleanup blocked'), { code: 'EACCES', syscall: 'unlink', path: target });
      }
      return unlinkSync(target);
    };`;
  const commitDespiteCleanupError = cli(addWithSummary('commit survives cleanup error'), 0, ['--import', 'data:text/javascript,' + encodeURIComponent(postUnlinkAndTempCleanupFailure)]);
  assert.equal(commitDespiteCleanupError.card.summary, 'commit survives cleanup error');
  assert.ok(cli(['list', '--view', 'full']).cards.some(card => card.summary === 'commit survives cleanup error'));
  await rm(lock, { recursive: true, force: true });

  const conflictDespiteCleanupError = cli(
    [...addWithSummary('conflict survives cleanup error'), '--expected-sha256', '0'.repeat(64)],
    1,
    ['--import', 'data:text/javascript,' + encodeURIComponent(postUnlinkAndTempCleanupFailure)],
  );
  assert.match(conflictDespiteCleanupError.error, /SHA-256/iu);
  for (const name of await readdir(dir)) {
    if (name !== 'backlog.md') await rm(path.join(dir, name), { recursive: true, force: true });
  }

  // #1: blocked stageDir cleanup rotates to a fresh stageDir instead of failing with EEXIST.
  await mkdir(lock);
  const blockedStageCleanup = `
    import fs from 'node:fs';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const lock = ${JSON.stringify(lock)};
    let blockedStage = '';
    let blockCount = 0;
    const { renameSync, rmdirSync } = fs;
    fs.renameSync = (from, to) => {
      if (!blockedStage && to === lock) {
        blockedStage = from;
        throw Object.assign(new Error('EEXIST: lock busy'), { code: 'EEXIST', syscall: 'rename', path: to });
      }
      return renameSync(from, to);
    };
    fs.rmdirSync = (target) => {
      if (target === blockedStage && blockCount < 6) {
        blockCount += 1;
        throw Object.assign(new Error('ENOTEMPTY: delete-pending stage'), { code: 'ENOTEMPTY', syscall: 'rmdir', path: target });
      }
      return rmdirSync(target);
    };`;
  const stageRotated = cli(addWithSummary('stage rotated'), 0, ['--import', 'data:text/javascript,' + encodeURIComponent(blockedStageCleanup)]);
  assert.equal(stageRotated.card.summary, 'stage rotated');
  assert.deepEqual(await readdir(dir), ['backlog.md']);

  // #3: Windows persistent rename EPERM while lockPath is missing fails fast instead of waiting 3s.
  const persistentRenameEperm = `
    import fs from 'node:fs';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const lock = ${JSON.stringify(lock)};
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      if (to === lock) {
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: 'EPERM', syscall: 'rename', path: to });
      }
      return renameSync(from, to);
    };`;
  const renameStart = performance.now();
  const renameFailure = cli(addArgs, 1, ['--import', 'data:text/javascript,' + encodeURIComponent(persistentRenameEperm)]);
  assert.match(renameFailure.error, /EPERM/u);
  assert.ok(performance.now() - renameStart < 2500);
  assert.deepEqual(await readdir(dir), ['backlog.md']);

  const persistentStale = await agedLock(lock);
  const windowsPersistentEperm = `
    import fs from 'node:fs';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const stale = ${JSON.stringify(persistentStale.ownerPath)};
    const { unlinkSync } = fs;
    fs.unlinkSync = (target) => {
      if (target === stale) {
        throw Object.assign(
          new Error(\`EPERM: operation not permitted, unlink '\${target}'\`),
          { code: 'EPERM', syscall: 'unlink', path: target },
        );
      }
      return unlinkSync(target);
    };`;
  const persistentStart = performance.now();
  const persistentFailure = cli(addArgs, 1, ['--import', 'data:text/javascript,' + encodeURIComponent(windowsPersistentEperm)]);
  assert.match(persistentFailure.error, /EPERM/u);
  assert.ok(performance.now() - persistentStart < 2500);

  if (process.platform !== 'win32') {
    const posixEperm = `
      import fs from 'node:fs';
      const stale = ${JSON.stringify(persistentStale.ownerPath)};
      let calls = 0;
      const { unlinkSync } = fs;
      fs.unlinkSync = (target) => {
        if (target === stale) {
          calls += 1;
          throw Object.assign(
            new Error(\`EPERM: operation not permitted, unlink '\${target}' (calls=\${calls})\`),
            { code: 'EPERM', syscall: 'unlink', path: target },
          );
        }
        return unlinkSync(target);
      };`;
    const posixStart = performance.now();
    const posixFailure = cli(addArgs, 1, ['--import', 'data:text/javascript,' + encodeURIComponent(posixEperm)]);
    assert.match(posixFailure.error, /calls=1\)/u);
    assert.ok(performance.now() - posixStart < 1000);
  }
  await rm(lock, { recursive: true, force: true });
});

test('backlog: delayed recovery cannot remove a new live owner or overwrite its acknowledged card', async (t) => {
  const { file, cli, options } = await seededBacklog(t, '## Active\n');
  const lock = path.join(path.dirname(file), '.backlog.lock');
  const dead = spawnSync(process.execPath, ['-e', ''], options);
  assert.equal(dead.status, 0);
  const { ownerPath } = await agedLock(lock, dead.pid);
  // A observes the dead owner. B recovers it and pauses after checking the hash.
  // Resume A's stale unlink and rmdir before letting B commit.
  const barrier = `
    import fs from 'node:fs';
    import path from 'node:path';
    const lock = ${JSON.stringify(lock)};
    const old = ${JSON.stringify(ownerPath)};
    function waitFor(name) {
      const deadline = performance.now() + 5000;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(name)) {
        if (performance.now() >= deadline) throw new Error('Barrier timeout ' + name);
        Atomics.wait(wait, 0, 0, 5);
      }
    }`;
  const delayed = barrier + `
    const { unlinkSync, rmdirSync } = fs;
    fs.unlinkSync = (file) => {
      if (file === old) {
        fs.writeFileSync('observed', '');
        waitFor('checked');
      }
      return unlinkSync(file);
    };
    fs.rmdirSync = (dir) => {
      try { return rmdirSync(dir); }
      finally { if (dir === lock) fs.writeFileSync('retried', ''); }
    };`;
  const winner = barrier + `
    import assert from 'node:assert/strict';
    waitFor('observed');
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      if (path.basename(to) === 'backlog.md') {
        const [name] = fs.readdirSync(lock);
        const live = path.join(lock, name);
        const owner = fs.readFileSync(live, 'utf8');
        assert.notEqual(live, old);
        assert.equal(JSON.parse(owner).pid, process.pid);
        fs.writeFileSync('checked', '');
        waitFor('retried');
        assert.deepEqual(fs.readdirSync(lock), [name]);
        assert.equal(fs.readFileSync(live, 'utf8'), owner);
      }
      return renameSync(from, to);
    };`;
  const [a, b] = await Promise.all([concurrentAdd(options, 'A', delayed), concurrentAdd(options, 'B', winner)]);
  assert.equal(b.code, 0, b.stderr || b.stdout);
  assert.equal(a.code, 1, a.stderr || a.stdout);
  assert.match(JSON.parse(a.stdout).error, /SHA-256/u);
  const { card } = JSON.parse(b.stdout);
  assert.equal(card.summary, 'B');
  assert.deepEqual(cli(['list', '--view', 'full']).cards, [card]);
  assert.deepEqual(await readdir(path.dirname(file)), ['backlog.md']);
});

test('backlog: interrupted staging, ownership and recovery leave the next writer unblocked', async (t) => {
  const { file, cli, options } = await seededBacklog(t, '## Active\n');
  const dir = path.dirname(file);
  const lock = path.join(dir, '.backlog.lock');
  function interrupt(hook) {
    const preload = `
      import fs from 'node:fs';
      const lock = ${JSON.stringify(lock)};
      const crash = () => process.kill(process.pid, 'SIGKILL');
      ${hook}`;
    const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
      backlogScript, ...addArgs], options);
    assert.ifError(run.error);
    if (process.platform !== 'win32') assert.equal(run.signal, 'SIGKILL', run.stderr);
    return run.pid;
  }
  const staged = interrupt(`
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      if (to === lock) crash();
      return renameSync(from, to);
    };`);
  const stage = (await readdir(dir)).find(name => name.startsWith('.backlog.lock.stage-'));
  assert.ok(stage);
  async function ownerPid(directory) {
    const [name] = await readdir(directory);
    return JSON.parse(await readFile(path.join(directory, name), 'utf8')).pid;
  }
  assert.equal(await ownerPid(path.join(dir, stage)), staged);
  const first = cli(addArgs).card;
  const held = interrupt(`
    const { renameSync } = fs;
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (to === lock) crash();
    };`);
  assert.equal(await ownerPid(lock), held);
  interrupt(`
    import path from 'node:path';
    const { unlinkSync } = fs;
    fs.unlinkSync = (file) => {
      unlinkSync(file);
      if (path.dirname(file) === lock) crash();
    };`);
  assert.deepEqual(await readdir(lock), []);
  const next = cli(addArgs).card;
  assert.deepEqual(cli(['list', '--view', 'full']).cards, [first, next]);
  assert.deepEqual((await readdir(dir)).sort(), [stage, 'backlog.md']);
});

test('backlog: stale callers and edits between temporary write and rename preserve the winning bytes', async (t) => {
  const { cli, file } = await seededBacklog(t);
  const digest = cli(['locate']).sha256;
  const winner = ledgerSnapshot + '\n## Concurrent edit\n';
  await writeFile(file, winner);
  const id = 'B-20261216-4';
  for (const args of [addArgs, ['bump', '--id', id], ['set-state', '--id', id, '--state', 'open'],
    ['remove', '--id', id, '--reason', 'expired']]) {
    const failure = cli([...args, '--expected-sha256', digest], 1);
    assert.match(failure.error, /SHA-256/iu);
    assert.equal(await readFile(file, 'utf8'), winner);
  }

  // Interleave a real external edit as soon as a nonempty sibling file reaches disk.
  // Keep the original system calls and do not substitute a hash or a filesystem result.
  const interleave = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const dir = '.dev-workflows';
    const close = fs.closeSync;
    fs.closeSync = function (fd) {
      close(fd);
      const pending = fs.readdirSync(dir).find(name => name !== 'backlog.md');
      if (pending && fs.statSync(path.join(dir, pending)).size > 0) {
        fs.closeSync = close;
        fs.appendFileSync(path.join(dir, 'backlog.md'), 'during write');
      }
    };
    syncBuiltinESMExports();`;
  const conflict = cli(addArgs, 1, ['--import', 'data:text/javascript,' + encodeURIComponent(interleave)]);
  assert.match(conflict.error, /SHA-256/iu);
  assert.equal(await readFile(file, 'utf8'), winner + 'during write');
  assert.deepEqual(await readdir(path.dirname(file)), ['backlog.md']);
  cli([...addArgs, '--expected-sha256', cli(['locate']).sha256]);
  assert.ok((await readFile(file, 'utf8')).endsWith('during write'));
});

test('backlog: bump, reassign, defer, reopen and remove touch only one snapshot block', async (t) => {
  const id = 'B-20261216-1';
  const start = ledgerSnapshot.indexOf('### ' + id + ' ');
  const end = ledgerSnapshot.indexOf('\n\n', start);
  const prefix = ledgerSnapshot.slice(0, start);
  const suffix = ledgerSnapshot.slice(end + 1) + '\n## Notes\r\nuser text  \r\n### local';
  const original = prefix + ledgerSnapshot.slice(start, end + 1) + suffix;
  const { cli, file, invoke } = await seededBacklog(t, original);
  const [before] = cli(['list', '--id', id]).cards;
  const ref = before.refs[0];
  const updated = cli(['bump', '--id', id, '--summary-append', 'new sample', '--ref', ref, '--ref', 'AGENTS.md']);
  assert.equal(updated.card.samples, 3);
  assert.equal(updated.card.baseSha, 'no-git');
  assert.match(updated.card.date, /^\d{4}-\d{2}-\d{2}$/u);
  assert.equal(updated.card.summary, before.summary + ' new sample');
  assert.deepEqual(updated.card.refs, [...before.refs, 'AGENTS.md']);
  assert.equal(updated.footer, footer(9, 3));
  const deferred = ['set-state', '--id', id, '--state', 'deferred', '--kind', 'formal',
    '--ref', 'a/file.md', '--recheck', 'on next release'];
  const reopened = ['set-state', '--id', id, '--state', 'open'];
  for (const [step, args] of [null, deferred, reopened].entries()) {
    const result = args ? cli(args) : updated;
    assert.equal(await readFile(file, 'utf8'), prefix + result.cardText + '\n' + suffix);
    const [stored] = cli(['list', '--id', id]).cards;
    assert.deepEqual(stored, {
      ...updated.card, kind: step ? 'formal' : 'skill', state: step === 1 ? 'deferred' : 'open',
      refs: step ? [...updated.card.refs, 'a/file.md'] : updated.card.refs,
      ...(step === 1 ? { recheckCondition: 'on next release' } : {}),
    });
    assert.equal(result.cardText.includes('重看条件'), step === 1);
    assert.equal(result.footer, step === 1 ? footer(8, 4) : footer(9, 3));
  }
  const receipt = invoke(['remove', '--id', id, '--reason', 'landed', '--anchor', 'change #42']).stdout;
  for (const part of [id, before.target, 'landed', 'change #42', updated.card.summary]) assert.ok(receipt.includes(part));
  assert.ok(receipt.trimEnd().endsWith(footer(8, 3)));
  const expectedAfterRemove = prefix + suffix.slice(1);
  assert.equal(await readFile(file, 'utf8'), expectedAfterRemove);
  assert.doesNotMatch(await readFile(file, 'utf8'), /\n\n\n/u);
  assert.deepEqual(cli(['list', '--id', id]).cards, []);
  assert.ok(cli(['bump', '--id', id], 1).error);
  assert.equal(await readFile(file, 'utf8'), expectedAfterRemove);
});

test('backlog: remove preserves single-blank-line spacing across all positions, CRLF and add/remove round-trips', async (t) => {
  const { cli, file } = await backlogFixture(t);
  const addCard = (label) => cli([...addArgs.slice(0, -3), label, '--predicate', 'check']).card.id;
  const removeCard = (id) => cli(['remove', '--id', id, '--reason', 'closed']);
  const assertCleanLf = async (expectedCount) => {
    const raw = await readFile(file, 'utf8');
    assert.doesNotMatch(raw, /\n[ \t]*\n[ \t]*\n/u, raw);
    assert.doesNotMatch(raw, /\n[ \t]*\n$/u, raw);
    assert.equal(cli(['check']).count, expectedCount);
    return raw;
  };

  // Add 3 cards then remove middle -> first -> last; capture snapshots for exact round-trip invariants.
  const idA = addCard('card-a');
  const afterOne = await assertCleanLf(1);
  const idB = addCard('card-b');
  const idC = addCard('card-c');
  await assertCleanLf(3);

  removeCard(idB);
  const afterMiddleRemoved = await assertCleanLf(2);
  assert.ok(afterMiddleRemoved.includes('card-a') && afterMiddleRemoved.includes('card-c'));

  removeCard(idA);
  const afterFirstRemoved = await assertCleanLf(1);
  assert.ok(afterFirstRemoved.includes('## Active\n\n### ' + idC));

  removeCard(idC);
  const emptyHeader = await assertCleanLf(0);
  assert.ok(emptyHeader.endsWith('## Active\n'));

  // Repeated add + remove on empty and non-empty ledgers must round-trip byte-for-byte.
  for (let round = 0; round < 3; round += 1) {
    const tempId = addCard('cycle-' + round);
    await assertCleanLf(1);
    removeCard(tempId);
    assert.equal(await readFile(file, 'utf8'), emptyHeader);
  }
  await writeFile(file, afterOne);
  for (let round = 0; round < 3; round += 1) {
    const extraId = addCard('tail-' + round);
    await assertCleanLf(2);
    removeCard(extraId);
    assert.equal(await readFile(file, 'utf8'), afterOne);
  }

  // Round-trip with a trailing user section (both empty and non-empty Active section).
  const withNotesEmpty = '## Active\n\n## Notes\nkeep me\n';
  await writeFile(file, withNotesEmpty);
  const noted1 = addCard('noted-1');
  const withOneAndNotes = await assertCleanLf(1);
  assert.ok(withOneAndNotes.endsWith('\n\n## Notes\nkeep me\n'));
  const noted2 = addCard('noted-2');
  await assertCleanLf(2);
  removeCard(noted2);
  assert.equal(await readFile(file, 'utf8'), withOneAndNotes);
  removeCard(noted1);
  assert.equal(await readFile(file, 'utf8'), withNotesEmpty);

  // CRLF ledger: remove first, middle, last, and with trailing Notes; zero bare LF or extra blank lines.
  const crlfFixture = await seededBacklog(t, ledgerSnapshot.replaceAll('\n', '\r\n'));
  const crlfIds = crlfFixture.cli(['list', '--state', 'all']).cards.map((card) => card.id);
  for (const id of [crlfIds[0], crlfIds[5], crlfIds.at(-1)]) {
    crlfFixture.cli(['remove', '--id', id, '--reason', 'closed']);
    const raw = await readFile(crlfFixture.file, 'utf8');
    assert.doesNotMatch(raw, /(?<!\r)\n/u);
    assert.doesNotMatch(raw, /\r\n[ \t]*\r\n[ \t]*\r\n/u);
    assert.doesNotMatch(raw, /\r\n[ \t]*\r\n$/u);
  }
  const crlfSingle = [
    '## Active', '', '### B-20261216-1 · `open` · `verify` · a.md',
    '- **观察基线**：`no-git` · `2026-12-16` · 来源 `test` · 样本 `1`',
    '- **事实摘要**：one', '- **复核谓词**：check', '',
  ].join('\r\n');
  await writeFile(crlfFixture.file, crlfSingle);
  crlfFixture.cli(['remove', '--id', 'B-20261216-1', '--reason', 'closed']);
  assert.equal(await readFile(crlfFixture.file, 'utf8'), '## Active\r\n');

  // Boundary shapes: headerless top card, zero-blank compact ledger, unterminated final card, unrelated double blanks.
  const card1 = [
    '### B-20261216-1 · `open` · `verify` · a.md',
    '- **观察基线**：`no-git` · `2026-12-16` · 来源 `test` · 样本 `1`',
    '- **事实摘要**：first', '- **复核谓词**：check',
  ].join('\n');
  const card2 = card1.replace('B-20261216-1', 'B-20261216-2').replace('first', 'second');

  await writeFile(file, card1 + '\n\n' + card2 + '\n');
  removeCard('B-20261216-1');
  assert.equal(await readFile(file, 'utf8'), card2 + '\n');

  await writeFile(file, '\n' + card1 + '\n\n' + card2 + '\n');
  removeCard('B-20261216-1');
  assert.equal(await readFile(file, 'utf8'), card2 + '\n');

  await writeFile(file, '\n' + card1 + '\n');
  removeCard('B-20261216-1');
  assert.equal(await readFile(file, 'utf8'), '');

  await writeFile(file, '## Active\n' + card1 + '\n' + card2 + '\n');
  removeCard('B-20261216-1');
  assert.equal(await readFile(file, 'utf8'), '## Active\n' + card2 + '\n');

  await writeFile(file, '## Active\n\n' + card1 + '\n\n' + card2);
  removeCard('B-20261216-2');
  assert.equal(await readFile(file, 'utf8'), '## Active\n\n' + card1 + '\n');

  await writeFile(file, '# Header\n\n\n## Active\n\n' + card1 + '\n');
  removeCard('B-20261216-1');
  assert.equal(await readFile(file, 'utf8'), '# Header\n\n\n## Active\n');
});

test('backlog: remove and add collapse pre-existing blank-line runs around the edited boundary', async (t) => {
  const { cli, file } = await seededBacklog(t, '## Active\n');
  const card1 = [
    '### B-20261216-1 · `open` · `verify` · a.md',
    '- **观察基线**：`no-git` · `2026-12-16` · 来源 `test` · 样本 `1`',
    '- **事实摘要**：first', '- **复核谓词**：check',
  ].join('\n');
  const card2 = card1.replace('B-20261216-1', 'B-20261216-2').replace('first', 'second');

  // Remove collapses pre-existing multi-blank seams (including whitespace-only blank lines).
  await writeFile(file, '## Active\n\n  \n\n' + card1 + '\n\n\t\n' + card2 + '\n\n\n');
  cli(['remove', '--id', 'B-20261216-1', '--reason', 'closed']);
  assert.equal(await readFile(file, 'utf8'), '## Active\n\n' + card2 + '\n\n\n');
  cli(['remove', '--id', 'B-20261216-2', '--reason', 'closed']);
  assert.equal(await readFile(file, 'utf8'), '## Active\n');

  // Add into a ledger with leftover trailing blanks does not push them past the new card.
  await writeFile(file, '## Active\n\n\n\n');
  const added1 = cli(addArgs);
  assert.equal(await readFile(file, 'utf8'), '## Active\n\n' + added1.cardText + '\n');

  await writeFile(file, '## Active\n\n' + card1 + '\n\n\n');
  const added2 = cli(addArgs);
  assert.equal(await readFile(file, 'utf8'), '## Active\n\n' + card1 + '\n\n' + added2.cardText + '\n');

  // Add before a following section collapses excess blank lines at the insertion point while keeping CRLF.
  await writeFile(file, '## Active\r\n\r\n\r\n\r\n## Notes\r\nkeep\r\n');
  const added3 = cli(addArgs);
  assert.equal(
    await readFile(file, 'utf8'),
    '## Active\r\n\r\n' + added3.cardText.replaceAll('\n', '\r\n') + '\r\n\r\n## Notes\r\nkeep\r\n',
  );
});

test('list: drift resolves exact commits, reuses path sets and stops at the overflow boundary', async (t) => {
  const { options, cli, file, directory } = await seededBacklog(t);
  const { git, revision } = gitFixture(options);
  const base = revision('initial', 'src/a.js');
  const full = git(['rev-parse', 'HEAD']);
  const head = revision('second', 'src/a.js');
  const trace = path.join(directory, 'trace.jsonl');
  options.env.GIT_TRACE2_EVENT = trace;
  async function logCalls() {
    const events = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    return events.filter(event => event.event === 'cmd_name' && event.name === 'log').length;
  }
  await writeFile(file, [
    queryCard(1, { refs: ['conversation:only'] }), queryCard(2, { base: head, refs: ['conversation:only'] }),
    queryCard(3, { base: head }), queryCard(4, { base, refs: ['src/a.js', 'src/b.js', './src/a.js'] }),
    queryCard(5, { base: full, refs: ['src/b.js', './src/a.js'] }), queryCard(6, { base: 'deadbeef' }),
  ].join('\n\n'));
  const drift = cli(['list', '--drift']).cards.map(c => c.drift);
  assert.deepEqual(drift, ['no-git', 'no-paths', 'unchanged', 'changed:1', 'changed:1', 'unresolved-base']);
  assert.equal(await logCalls(), 1);
  await writeFile(file, Array.from({ length: 10 }, (_, i) =>
    queryCard(i + 1, { base, refs: ['src/' + i + '.js'], kind: i === 0 ? 'debt' : 'skill' })).join('\n\n'));
  const args = ['list', '--kind', 'skill', '--drift', '--max-bytes', '1'];
  const page = cli(args);
  assert.deepEqual(page.cards.map(c => c.id), ['B-20270101-2']);
  assert.equal(await logCalls(), 2);
  assert.equal(cli([...args, '--cursor', page.nextCursor]).cards[0].id, 'B-20270101-3');
  assert.equal(await logCalls(), 3);
});

test('list: an ambiguous HEAD prefix is unresolved even when the spelling matches HEAD', async (t) => {
  const { options, cli, file } = await seededBacklog(t);
  const { revision } = gitFixture(options);
  const prefix = revision('initial', 'src/a.js').slice(0, 4);
  await writeFile(file, queryCard(1, { base: prefix }));
  // Simulate Git's quiet ambiguous-revision exit for this one prefix, keeping all other Git calls real.
  const hook = `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const run = child.execFileSync;
    child.execFileSync = (file, args, options) => {
      if (file === 'git' && args.includes('rev-parse') && args.includes('${prefix}^{commit}')) {
        throw Object.assign(new Error('ambiguous'), { status: 1, stderr: '' });
      }
      return run(file, args, options);
    };
    syncBuiltinESMExports();`;
  const page = cli(['list', '--drift'], 0, ['--import', 'data:text/javascript,' + encodeURIComponent(hook)]);
  assert.equal(page.cards[0].drift, 'unresolved-base');
});

test('backlog: drift isolates missing history and handles an unborn HEAD', async (t) => {
  const { options, cli, file } = await backlogFixture(t);
  const { revision } = gitFixture(options);
  const args = [...addArgs, '--ref', 'README.md'];
  cli(args);
  await writeFile(file, (await readFile(file, 'utf8')).replace('`no-git`', '`deadbeef`'));
  const list = ['list', '--view', 'full', '--drift'];
  assert.deepEqual(cli(list).cards.map(card => card.drift), ['no-git']);
  cli(args);
  revision('initial', 'README.md');
  cli(args);
  const changed = revision('updated', 'README.md');
  assert.deepEqual(cli(list).cards.map(card => card.drift), ['unresolved-base', 'no-git', [changed + ' updated']]);
});

test('backlog: drift uses literal repository refs, never the target or conversation, and only bump advances the base', async (t) => {
  const { options, cli, file, directory } = await backlogFixture(t);
  cli([...addArgs, '--ref', 'AGENTS.md']);
  assert.equal(cli(['list', '--drift']).cards[0].drift, 'no-git');
  const { revision } = gitFixture(options);
  const initial = revision('initial', 'AGENTS.md');
  cli([...addArgs, '--ref', 'conversation:123']);
  const { card } = cli([...addArgs, '--ref', 'AGENTS.md', '--ref', 'conversation:123', '--ref', '*.md']);
  assert.equal(card.baseSha, initial);
  revision('unrelated', 'other.md');
  const changed = revision('relevant', 'AGENTS.md');
  const raw = await readFile(file, 'utf8');
  await mkdir(path.join(directory, 'sub'));
  const result = cli(['list', '--view', 'full', '--repo', path.join(directory, 'sub'), '--drift']);
  assert.deepEqual(result.cards.map(c => c.drift), ['no-git', 'no-paths', [changed + ' relevant']]);
  assert.equal(result.cards[2].samples, 1);
  assert.equal(await readFile(file, 'utf8'), raw);
  cli(['bump', '--id', card.id]);
  const [after] = cli(['list', '--id', card.id, '--drift']).cards;
  assert.equal(after.baseSha, changed);
  assert.equal(after.samples, 2);
  assert.deepEqual(after.drift, []);
});

test('backlog: drift bounds long commit histories and invalid enum or unknown flags report actionable guidance', async (t) => {
  const { options, cli } = await backlogFixture(t);
  const { revision } = gitFixture(options);
  revision('initial', 'AGENTS.md');
  const { card } = cli([...addArgs, '--ref', 'AGENTS.md']);
  let latest;
  for (let i = 1; i <= 22; i += 1) {
    latest = revision(`change-${i}`, 'AGENTS.md');
  }
  const [listed] = cli(['list', '--id', card.id, '--drift']).cards;
  assert.equal(listed.drift.length, 21);
  assert.equal(listed.drift[0], `${latest} change-22`);
  assert.match(listed.drift.at(-1), /truncated to latest 20 commits/u);
  assert.equal(cli(['list', '--drift']).cards[0].drift, 'changed:20+');

  assert.match(cli(['add', '--kind', 'bogus', '--target', 't', '--source', 's', '--summary', 'm', '--predicate', 'p'], 2).error, /retro\|skill\|verify\|formal\|debt/u);
  assert.match(cli(['remove', '--id', card.id, '--reason', 'bogus'], 2).error, /landed\|expired\|issue\|closed/u);
  assert.match(cli(['list', '--state', 'bogus'], 2).error, /open\|deferred\|all/u);
  assert.match(cli(['add', '--state', 'bogus', '--kind', 'debt', '--target', 't', '--source', 's', '--summary', 'm', '--predicate', 'p'], 2).error, /open\|deferred/u);
  assert.match(cli(['list', '--unknown-flag=secret-value'], 2).error, /--unknown-flag/u);
  assert.doesNotMatch(cli(['list', '--unknown-flag=secret-value'], 2).error, /secret-value/u);
});

test('backlog: set-state narrows summary and predicate in place without bumping samples and ./Makefile refs track drift', async (t) => {
  const { options, cli, file } = await backlogFixture(t);
  const { revision } = gitFixture(options);
  revision('init makefile', 'Makefile');
  const added = cli([
    ...addArgs.slice(0, -4),
    '--summary', 'Part A and Part B both pending',
    '--predicate', 'Verify Part A and Part B',
    '--ref', './Makefile',
  ]);
  const { id } = added.card;
  assert.deepEqual(added.card.refs, ['./Makefile']);
  const narrowed = cli([
    'set-state', '--id', id, '--state', 'open',
    '--summary', 'Only Part B remains with Bearer secretToken123456',
    '--predicate', 'Verify Part B only',
    '--ref', '.dev-workflows/task/spec.md',
  ]);
  assert.equal(narrowed.card.samples, 1);
  assert.equal(narrowed.card.baseSha, added.card.baseSha);
  assert.equal(narrowed.card.summary, 'Only Part B remains with <REDACTED>');
  assert.equal(narrowed.card.predicate, 'Verify Part B only');
  assert.deepEqual(narrowed.card.refs, ['./Makefile', '.dev-workflows/task/spec.md']);
  assert.doesNotMatch(await readFile(file, 'utf8'), /secretToken123456/u);
  const changed = revision('update makefile', 'Makefile');
  const [listed] = cli(['list', '--id', id, '--drift']).cards;
  assert.deepEqual(listed.drift, [changed + ' update makefile']);
  assert.equal(cli(['check']).count, 1);
});

test('backlog: preserve engineering text and issue links while masking credentials', async (t) => {
  const { cli, file } = await backlogFixture(t);
  const target = 'packages/cli/src/PlatformCapabilitiesV3.ts';
  const url = 'https://github.com/LeslieChan721/agent-workflows/issues/123';
  const summary = 'Add basic coverage for createCatalogManifestV7Entry after baefdbb88cc39d47dd8c7707d98803002b3a1c74 ' + url;
  const predicate = 'Check basic validation in packages/cli/tests/unit/stage2/SKILL.md. '
    + 'Verify authorization: check RBAC guard in auth.ts and cookie: parser';
  const { card } = cli(['add', '--kind', 'debt', '--target', target, '--source', 'dev-review',
    '--summary', summary, '--predicate', predicate]);
  assert.deepEqual([card.target, card.summary, card.predicate], [target, summary, predicate]);
  const raw = await readFile(file, 'utf8');
  for (const text of [target, summary, predicate]) assert.ok(raw.includes(text));
  assert.deepEqual(cli(['list', '--view', 'full']).cards, [card]);
  const remove = ['remove', '--id', card.id, '--reason', 'issue', '--anchor'];
  for (const anchor of ['https://user:pass@host/path', 'https://hooks.example.org/abc',
    'https://example.org/api/webhooks/abc']) {
    assert.equal(cli([...remove, anchor, '--dry-run']).anchor, '<REDACTED>');
  }
  const receipt = cli([...remove, url]);
  assert.equal(receipt.anchor, url);
  assert.ok(receipt.cardText.includes('issue · ' + url));
});

test('backlog: code, prose, paths and package versions survive credential filtering', async (t) => {
  const { cli } = await backlogFixture(t);
  const summary = [
    'Check { key: string, value: number } in schema',
    'JSON field "key": "reviewPool" missing from manifest',
    'Check token: SyntaxKind.EndOfFileToken in scanner',
    'Fix React key={item.id} warning and --key=value flag',
    'Fix bearer token validation in auth middleware',
    'Add basic Option parsing and basic OpenAPI schema validation',
    'Check Authorization: Bearer header parsing in http.ts and verify 401',
    'Clone git@github.com:LeslieChan721/agent-workflows.git failed',
    'Check myApp/src/PlatformCapabilitiesV3/Config2.ts and verify_PlatformCapabilitiesV3_Check',
    'Update assets/icon@2x.png and pin pkg@1.0.0-alpha.rc',
    'parseJSONResponseFromHTTP2Server',
  ].join(' | ');
  const { card } = cli([...addArgs.slice(0, -3), summary, '--predicate', 'check']);
  assert.equal(card.summary, summary);
  assert.equal(cli(['list', '--view', 'full']).cards[0].summary, summary);
});

test('backlog: structured credentials and opaque tokens are masked on disk and in receipts', async (t) => {
  const { cli, file } = await backlogFixture(t);
  const credentials = [
    'DB_PASSWORD=hunter2', 'GITHUB_TOKEN=abc123def', 'export ADMIN_PASSWORD=P@ssw0rd!',
    '{"secretKey": "letmein2024"}', 'AWS_SECRET_ACCESS_KEY=notsorandomvalue', 'MYSQL_ROOT_PASSWORD: rootpw',
    '{"Cookie": "sid=supersecret123; csrf=abc987"}', '{"Set-Cookie": "JSESSIONID=supersecret123; HttpOnly"}',
    '{"Authorization": "Token mySecretToken123"}', 'Basic "dXNlcjpwYXNz"',
    'https://s3.amazonaws.com/bucket/file?X-Amz-Signature=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'https://example.com/reset/h7JvRk8pZW1EM324L9Sdq6xFC5GbNPBw',
    'https://example.com/webhook?id=123&sig=Z39Ym_kKUPw7xTt2IqMnS8gzHVzysd',
    '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----\nsecretBody\n-----END ' + 'PGP PRIVATE KEY BLOCK-----',
    'ASIA' + 'IOSFODNN7EXAMPLE', 'glpat-' + 'aBcDeFgHiJkLmNoPqRsT', 'hf_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH',
    'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', 'whsec_' + 'abc123456789',
    'Authorization: Bearer opaque123 and verify 401', 'Cookie: sid=abc; token=value and continue',
    'https://example.org/a?sig=short&count=1',
  ];
  const expected = [
    '<REDACTED>', '<REDACTED>', 'export <REDACTED>', '{"secretKey": "<REDACTED>"}', '<REDACTED>', '<REDACTED>',
    '{"Cookie": "<REDACTED>"}', '{"Set-Cookie": "<REDACTED>"}', '{"Authorization": "<REDACTED>"}', '<REDACTED>',
    'https://s3.amazonaws.com/bucket/file?X-Amz-Signature=<REDACTED>', 'https://example.com/reset/<REDACTED>',
    ...Array(7).fill('<REDACTED>'), '<REDACTED> and verify 401', '<REDACTED> and continue',
    'https://example.org/a?sig=<REDACTED>&count=1',
  ].join(' | ');
  const { card } = cli([...addArgs.slice(0, -3), credentials.join(' | '), '--predicate', 'check']);
  assert.equal(card.summary, expected);
  assert.equal(cli(['list', '--view', 'full']).cards[0].summary, expected);
  assert.ok((await readFile(file, 'utf8')).includes('- **事实摘要**：' + expected + '\n'));
});

test('backlog: sanitize writes, previews and historical removal echoes, enforce the final per-field length', async (t) => {
  const { cli, file, invoke } = await backlogFixture(t);
  const tokens = ['Bearer secretOne', 'https://user:secretTwo@host/path', 'X-API-Key: secretThree',
    '-----BEGIN ' + 'RSA PRIVATE KEY-----\nsecretFour\n-----END ' + 'RSA PRIVATE KEY-----',
    'Cookie: sid=secretFive; other=secretSix', 'h7JvRk8pZW1EM324L9Sdq6xFC5GbNPBw'];
  const result = cli(['add', '--kind', 'skill', '--state', 'deferred', '--target', tokens[0], '--source', tokens[1],
    '--summary', tokens[2], '--predicate', tokens[3], '--recheck', tokens[4]]);
  for (const value of ['target', 'source', 'summary', 'predicate', 'recheckCondition']) {
    assert.match(result.card[value], /<REDACTED>/u, value);
  }
  const { id } = result.card;
  const bump = cli(['bump', '--id', id, '--summary-append', tokens[5]]);
  assert.ok(bump.card.summary.endsWith('<REDACTED>'));
  const change = cli(['set-state', '--id', id, '--state', 'deferred', '--recheck', 'password=secretSeven']);
  const raw = await readFile(file, 'utf8');
  assert.doesNotMatch(raw + JSON.stringify([result, bump, change]), /secret|h7JvRk|PRIVATE KEY/iu);
  await writeFile(file, raw.replaceAll('<REDACTED>', 'token=secretOld'));
  const remove = ['remove', '--id', id, '--reason', 'issue', '--anchor', 'Bearer secretAnchor'];
  for (const output of [invoke([...remove, '--dry-run']).stdout, JSON.stringify(cli(remove))]) {
    assert.doesNotMatch(output, /secret/iu);
    assert.match(output, /<REDACTED>/u);
  }
  const full = cli([...addArgs.slice(0, -3), '文'.repeat(2000), '--predicate', 'line\n### B-20261216-8']);
  assert.ok(!full.card.predicate.includes('\n'));
  const saved = await readFile(file, 'utf8');
  assert.ok(cli(['bump', '--id', full.card.id, '--summary-append', 'x'], 2).error);
  assert.equal(await readFile(file, 'utf8'), saved);
  const secret = 'Z39Ym/kKUPw+7xTt2Iq/MnS8gzHVzysd';
  const preview = cli([...addArgs.slice(0, -1), secret, '--dry-run']);
  assert.equal(preview.card.predicate, '<REDACTED>');
  const credentials = ['Authorization: Bearer abc', 'Authorization: Basic dXNlcjpwYXNz',
    'Cookie: k=v; other=value', 'Set-Cookie: k=v', 'key=example', 'token=example', 'secret=example',
    'password=example', '密钥：example', '密码=example', 'sk-' + 'example123', 'ghp_' + 'example123',
    'github_pat_' + 'example123', 'AKIA' + 'EXAMPLE123456789', 'xoxb-' + 'example123', 'test@example.invalid',
    'Basic dXNlcjpwYXNz', 'Z39Ym/abc/Pw+7xTt2Iq/MnS8gzHVzysd', 'https://example.org/v2/webhooks/example123'];
  const masked = cli([...addArgs.slice(0, -1), credentials.join('\n'), '--dry-run']);
  assert.equal(masked.card.predicate, credentials.map(() => '<REDACTED>').join(' '));
  assert.equal(await readFile(file, 'utf8'), saved);
});

test('backlog: read-only sandbox supports all previews and denies actual writes without side effects', async (t) => {
  const { file, cli, invoke } = await seededBacklog(t);
  const sandbox = [process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission',
    '--allow-fs-read=*', '--allow-child-process', '--no-warnings'];
  const id = 'B-20261216-2';
  for (const [args, marker] of [
    [addArgs, 'observed'],
    [['bump', '--id', id], '样本 `2`'],
    [['set-state', '--id', id, '--state', 'open'], '`open`'],
    [['remove', '--id', id, '--reason', 'closed', '--anchor', 'done'], 'done'],
  ]) {
    const preview = invoke([...args, '--dry-run'], 0, sandbox);
    assert.ok(preview.stdout.includes(marker));
    assert.equal(cli([...args, '--dry-run'], 0, sandbox).dryRun, true);
    assert.equal(await readFile(file, 'utf8'), ledgerSnapshot);
  }
  assert.ok(cli(addArgs, 1, sandbox).error);
  assert.equal(await readFile(file, 'utf8'), ledgerSnapshot);
  assert.deepEqual(await readdir(path.dirname(file)), ['backlog.md']);
});

test('backlog: sandbox boundaries reject redirected directories and invalid UTF-8 without replacement', async (t) => {
  const { directory, file, cli } = await backlogFixture(t);
  const outside = await backlogFixture(t);
  await symlink(outside.directory, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
  assert.ok(cli(addArgs, 1).error);
  assert.deepEqual(await readdir(outside.directory), []);
  assert.deepEqual(await readdir(directory), ['.dev-workflows']);
  const bytes = Buffer.from([0xff, 0x00, 0xfe]);
  await mkdir(path.dirname(outside.file));
  await writeFile(outside.file, bytes);
  assert.ok(outside.cli(addArgs, 1).error);
  assert.deepEqual(await readFile(outside.file), bytes);
});
