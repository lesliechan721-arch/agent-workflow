import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { buildWindowsCommandLine, ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import { EvalError } from '../../src/common.js';
import * as processes from '../../src/drivers/process.js';
import { files, freezeCases, prepareSetupCommand } from '../../src/runner/files.js';
import { sandbox } from '../../src/runner/environment.js';
import * as gitFixture from '../../src/runner/git-fixture.js';
const { gitSnapshot, initGit } = gitFixture;
import { commandCheck, gitStateCheck } from '../../src/grader/mechanical.js';
import { loadSuites, regrade } from '../../src/index.js';
import { temp, bin, aw, invoke, fixturePlan, suiteDoc, write, fixture, localRun } from './run-helpers.js';

it('bridges eight platform profiles, offline export and verified ablation through the real AW bin', async () => {
  const cwd = await fixture();
  const platforms = ['codex', 'claude', 'pi', 'antigravity', 'opencode', 'grok', 'copilot', 'generic'];
  const root = path.join(cwd, 'catalog');
  await fs.mkdir(root);
  const create = (args: string[]) => {
    const result = spawnSync(process.execPath, [aw, 'dev', ...args, '--workspace-root', root], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, HOME: cwd, AW_HOME: path.join(cwd, 'home') },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  };
  create(['catalog', 'create']);
  for (const name of ['one', 'two']) {
    create([
      'plugin',
      'create',
      'eval-' + name,
      '--description',
      'Deterministic test catalog for evaluation.',
      '--skill-name',
      name + '-skill',
      '--skill-description',
      'Use this Skill in a deterministic local evaluation.',
      '--skill-short-description',
      'Evaluate a Skill',
    ]);
    const file = 'plugins/eval-' + name + '/.agents-plugin/plugin.json';
    const doc = JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
    doc.platforms = platforms;
    if (name === 'one') {
      doc.requires = { aw: { capabilities: ['aw.managed-commands.v3', 'aw.managed-commands-generic.v1'] } };
      doc.command = {
        sourceDir: './commands',
        mode: 'static',
        routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'check.mjs' }] },
      };
      await fs.mkdir(path.join(root, 'plugins/eval-one/commands'), { recursive: true });
      await fs.writeFile(path.join(root, 'plugins/eval-one/commands/check.mjs'), 'console.log("verified")');
    }
    await write(root, file, doc);
  }
  const p = fixturePlan(cwd);
  const subject = {
    kind: 'aw-plugins',
    workspaceRoot: root,
    plugins: { 'eval-one': {}, 'eval-two': {} },
    ablateSkills: ['one-skill'],
  };
  const targets = platforms.map((id) => ({ ...p.targets[0], id, materializationPlatform: id }));
  const doc = {
    ...p,
    trials: 1,
    targets,
    variants: [
      { id: 'ablate', subject },
      { id: 'offline', subject: { ...subject, runtimeMode: 'offline-export' } },
    ],
    cells: [
      ...targets.map((t) => ({ id: t.id, target: t.id, variant: 'ablate' })),
      { id: 'offline', target: 'generic', variant: 'offline' },
    ],
  };
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [{ id: 'a', prompt: 'go', checks: [{ kind: 'file-match', path: 'answer.json', id: 'x' }] }],
  });
  await write(cwd, 'plan.json', doc);
  const run = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run');
  expect(run.exit, run.output).toBe(0);
  expect(run.data.summary.passed).toBe(9);
  for (const { target, variant } of doc.cells) {
    const dir = path.join(cwd, 'run/subjects', variant, target + '-project/workspace');
    const entries = await fs.readdir(dir, { recursive: true });
    expect(entries.some((name) => name.includes('one-skill'))).toBe(false);
    expect(entries.some((name) => name.includes('two-skill'))).toBe(true);
    if (variant === 'offline') expect(entries).not.toContain('.aw');
  }
  await fs.mkdir(path.join(root, 'plugins/eval-one/commands/alias'));
  await fs.writeFile(
    path.join(root, 'plugins/eval-one/commands/alias/SKILL.md'),
    '---\nname: one-skill\ndescription: Residual copy.\n---\nResidual.\n',
  );
  await write(cwd, 'plan.json', {
    ...p,
    trials: 1,
    variants: [{ id: 'bad', subject: { ...subject, runtimeMode: 'executable-aw-home' } }],
  });
  const bad = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'bad');
  expect(bad.data, bad.output).toMatchObject({ code: 'ablationVerificationFailed' });
  await expect(fs.access(path.join(cwd, 'bad'))).rejects.toThrow();
});

const setupCase = {
  id: 'setup', prompt: 'go', workspace: { setupCommands: ['exit 17'] },
  checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
};

it('maps cleanup failure and disposes the setup sandbox when freezeCases is called directly', async () => {
  const cwd = await temp();
  await write(cwd, 'suite.json', { ...suiteDoc, cases: [setupCase] });
  const sources = [path.join(cwd, 'suite.json')];
  const suites = await loadSuites(sources);
  const selected = new Set(suites[0].cases);
  const spy = vi.spyOn(processes, 'execute').mockRejectedValueOnce(
    new ProviderProcessCleanupError('cleanup failed', undefined),
  );
  try {
    const freeze = freezeCases(await temp(), sources, suites, selected);
    await expect(freeze).rejects.toMatchObject({ code: 'processCleanupUnconfirmed', exit: 1 });
    await expect(freeze).rejects.toBeInstanceOf(EvalError);
    await expect(fs.stat(path.dirname(spy.mock.calls[0][1].cwd))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(freezeCases(await temp(), sources, suites, selected)).rejects.toMatchObject({
      code: 'invalidArguments', exit: 2, message: 'Invalid setup command (exit 17)',
    });
  } finally {
    spy.mockRestore();
  }
});

it.each([
  ['setup', undefined], ['materialize', undefined],
  ['setup', '.stage-'], ['setup', 'aw-trial-'], ['materialize', 'aw-trial-'],
] as const)('reports unconfirmed %s cleanup before publishing a run (busy directory %s)', async (phase, busy) => {
  const cwd = await fixture();
  const secret = 'cleanup-sentinel-123';
  vi.stubEnv('EVAL_TEST_TOKEN', secret);
  const spy = vi.spyOn(processes, 'execute').mockRejectedValueOnce(
    new ProviderProcessCleanupError('cleanup ' + secret, undefined),
  );
  const remove = fs.rm;
  let retained: string | undefined;
  const rm = vi.spyOn(fs, 'rm').mockImplementation(async (dir, options) => {
    if (busy && typeof dir === 'string' && path.basename(dir).startsWith(busy)) {
      retained = dir;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    await remove(dir, options);
  });
  try {
    const run = phase === 'setup'
      ? localRun(cwd, [setupCase])
      : localRun(cwd, suiteDoc.cases, { variants: fixturePlan(cwd).variants });
    await expect(run).rejects.toBeInstanceOf(EvalError);
    await expect(run).rejects.toMatchObject({
      code: 'processCleanupUnconfirmed', exit: 1, message: 'cleanup [REDACTED]',
    });
    if (busy) expect(retained).toBeDefined();
    await expect(fs.stat(path.join(cwd, 'run'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(cwd, 'trace'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    spy.mockRestore();
    rm.mockRestore();
    vi.unstubAllEnvs();
    if (retained) await remove(retained, { recursive: true, force: true });
  }
});

it('keeps ordinary nonzero static setup exits as argument errors', async () => {
  const cwd = await fixture();
  await expect(localRun(cwd, [setupCase])).rejects.toMatchObject({
    code: 'invalidArguments', exit: 2, message: 'Invalid setup command (exit 17)',
  });
  await expect(fs.stat(path.join(cwd, 'run'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(path.join(cwd, 'trace'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('runs only selected setup scripts with a bare skill directory and no AW', async () => {
  const cwd = await fixture();
  const p = fixturePlan(cwd);
  await fs.mkdir(path.join(cwd, 'bare'));
  await fs.writeFile(
    path.join(cwd, 'bare/SKILL.md'),
    '---\nname: bare\ndescription: Demo Skill.\n---\nDemo.\n',
  );
  await write(cwd, 'plan.json', {
    ...p,
    trials: 1,
    filter: { tags: ['selected'] },
    variants: [{ id: 'local', subject: { kind: 'skill-dirs', dirs: ['bare'] } }],
  });
  const check = { kind: 'file-match', id: 'initial', path: 'base.txt', contains: ['ready'] };
  const quotedCheck = { kind: 'file-match', id: 'quoted', path: 'quoted file.txt', contains: ['quoted ready'] };
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [
      {
        id: 'one',
        prompt: 'go',
        tags: ['selected'],
        workspace: {
          setupCommands: [
            'echo ready > base.txt',
            'echo "quoted ready" > "quoted file.txt"',
          ],
        },
        checks: [check, quotedCheck],
      },
      { id: 'skip', prompt: 'skip', workspace: { setupCommands: ['exit 17'] }, checks: [check] },
    ],
  });
  const result = spawnSync(
    process.execPath,
    [bin, 'run', '--plan', 'plan.json', '--out', 'run', '--no-config', '--json'],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, HOME: cwd, AW_BIN: path.join(cwd, 'missing') },
    },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).summary).toMatchObject({ passed: 1, totalCases: 1 });
  expect(
    await fs.readFile(
      path.join(cwd, 'run/subjects/local/generic-project/workspace/.agents/skills/bare/SKILL.md'),
      'utf8',
    ),
  ).toContain('Demo.');
  // Verify failing setup commands surface exit status without echoing raw stdout/stderr credentials.
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [
      {
        id: 'broken',
        prompt: 'go',
        tags: ['selected'],
        workspace: {
          setupCommands: [
            `"${process.execPath}" -e "console.log(JSON.stringify({password:'my secret value'})); console.error('setup-boom sk-secret1234567890'); process.exit(17)"`,
          ],
        },
        checks: [check],
      },
    ],
  });
  const failed = spawnSync(
    process.execPath,
    [bin, 'run', '--plan', 'plan.json', '--out', 'run-failed', '--no-config', '--json'],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, HOME: cwd, AW_BIN: path.join(cwd, 'missing') },
    },
  );
  expect(failed.status, failed.stdout + failed.stderr).toBe(2);
  const failedDoc = JSON.parse(failed.stdout);
  expect(failedDoc).toEqual({ code: 'invalidArguments', exitCode: 2, message: 'Invalid setup command (exit 17)' });
  expect(failed.stdout + failed.stderr).not.toMatch(/setup-boom|my secret value|sk-secret1234567890/);
});

it('stages Windows setup commands into an external batch file with unquoted cmd.exe switches', async () => {
  const root = await temp();
  const command = 'echo "quoted ready" > "quoted file.txt"\necho done';
  const winArgs = await prepareSetupCommand(root, 0, command, 'win32');
  expect(winArgs).toEqual(['cmd.exe', '/d', '/v:off', '/c', '..\\setup-0.cmd']);
  expect(
    buildWindowsCommandLine('C:\\Windows\\System32\\cmd.exe', winArgs.slice(1)),
  ).toBe('C:\\Windows\\System32\\cmd.exe /d /v:off /c ..\\setup-0.cmd');
  const scriptBytes = await fs.readFile(path.join(root, 'setup-0.cmd'));
  expect(scriptBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
  expect(scriptBytes.toString('utf8')).toBe('@echo off\r\necho "quoted ready" > "quoted file.txt"\r\necho done\r\n');
  await expect(prepareSetupCommand(root, 0, command, 'win32')).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await prepareSetupCommand(root, 0, command, 'win32', 'git-setup'))
    .toEqual(['cmd.exe', '/d', '/v:off', '/c', '..\\git-setup-0.cmd']);
  expect(await fs.readFile(path.join(root, 'git-setup-0.cmd'))).toEqual(scriptBytes);

  const posixRoot = await temp();
  expect(await prepareSetupCommand(posixRoot, 0, command, 'linux')).toEqual(['/bin/sh', '-c', command]);
  expect(await fs.readdir(posixRoot)).toEqual([]);
});

it.skipIf(process.platform === 'win32')(
  'isolates stateful PATH shims across setup, attempts and regrade',
  async () => {
    const cwd = await fixture();
    await fs.writeFile(path.join(cwd, 'external/bin/aw-oracle'), '#!/bin/sh\nmkdir "$0.state"\n');
    const command = ['aw-oracle'];
    const grade = await localRun(
      cwd,
      [
        {
          id: 'one',
          prompt: 'go',
          workspace: { pathPrepend: ['bin'], setupCommands: ['aw-oracle'] },
          checks: [
            { id: 'live', kind: 'command', command },
            { id: 'replay', kind: 'command', command, runOnFrozenSnapshot: true },
          ],
        },
      ],
      { trials: 2 },
    );
    const root = path.join(cwd, 'run');
    const fixtures = path.join(root, 'case-path-fixtures');
    const [dir] = await fs.readdir(fixtures);
    expect(await fs.readdir(path.join(fixtures, dir, '0'))).not.toContain('aw-oracle.state');
    expect(grade.summary.passed).toBe(2);
    expect((await regrade(root)).summary.passed).toBe(2);
  },
);

it.skipIf(process.platform === 'win32')(
  'shims the running aw-skill-eval binary ahead of host PATH while preserving case pathPrepend precedence',
  async () => {
    const cwd = await fixture();
    const staleDir = path.join(cwd, 'stale-host-bin');
    await fs.mkdir(staleDir, { recursive: true });
    await fs.writeFile(
      path.join(staleDir, 'aw-skill-eval'),
      '#!/bin/sh\necho "STALE_HOST_CLI"\nexit 99\n',
      { mode: 0o755 },
    );
    const denyDir = path.join(cwd, 'external/deny-bin');
    await fs.mkdir(denyDir, { recursive: true });
    await fs.writeFile(
      path.join(denyDir, 'aw-skill-eval'),
      '#!/bin/sh\necho "CASE_OVERRIDE_DENY"\nexit 2\n',
      { mode: 0o755 },
    );
    await write(cwd, 'external/s.json', {
      ...suiteDoc,
      cases: [
        {
          id: 'default-eval-shim',
          prompt: 'go',
          checks: [
            {
              id: 'runs-current-eval-bin',
              kind: 'command',
              command: ['aw-skill-eval', '--help'],
              expectedExitCode: 0,
              stdoutContains: ['config show', 'cases validate'],
            },
          ],
        },
        {
          id: 'case-path-prepend-wins',
          prompt: 'go',
          workspace: { pathPrepend: ['deny-bin'] },
          checks: [
            {
              id: 'uses-case-override',
              kind: 'command',
              command: ['aw-skill-eval', '--help'],
              expectedExitCode: 2,
              stdoutContains: ['CASE_OVERRIDE_DENY'],
            },
          ],
        },
      ],
    });
    await write(cwd, 'plan.json', {
      ...fixturePlan(cwd, 'local'),
      trials: 1,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
    });
    vi.stubEnv('PATH', staleDir + path.delimiter + process.env.PATH);
    try {
      const result = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run');
      expect(result.exit, result.output).toBe(0);
      expect(result.data.summary).toMatchObject({ passed: 2, failed: 0, errorCount: 0 });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it('distinguishes an expired live trial deadline from external command cancellation', async () => {
  const cwd = await temp();
  const check = { id: 'live', kind: 'command' as const, command: [process.execPath, '-v'] };
  const run = (signal: AbortSignal) => commandCheck(check, { cwd, env: {}, signal }, 30000);
  const deadline = AbortSignal.timeout(1);
  await vi.waitFor(() => expect(deadline.aborted).toBe(true));
  expect(await run(deadline)).toEqual({ status: 'error', code: 'commandFailed', diagnostic: 'command timed out' });
  expect(await run(AbortSignal.abort(new Error('private reason')))).toEqual({
    status: 'error', code: 'commandFailed', diagnostic: 'command aborted',
  });
});

it('pins AW_BIN in a static skill trial after case fixtures and before host PATH', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, 'bare'));
  await fs.writeFile(path.join(cwd, 'bare/SKILL.md'), '---\nname: bare\ndescription: Demo\n---\nBody.');
  await fs.writeFile(path.join(cwd, 'current.mjs'), "console.log('current-aw')");
  for (const [dir, marker] of [['.', 'stale-aw'], ['external/bin', 'case-aw']]) {
    await fs.writeFile(path.join(cwd, dir, 'aw'), '#!/bin/sh\necho ' + marker + '\n', { mode: 0o755 });
    await fs.writeFile(path.join(cwd, dir, 'aw.cmd'), '@echo ' + marker + '\r\n');
  }
  vi.stubEnv('AW_BIN', path.join(cwd, 'current.mjs'));
  vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
  try {
    const command = process.platform === 'win32' ? ['cmd.exe', '/c', 'aw'] : ['aw'];
    const check = { id: 'aw', kind: 'command', command };
    const grade = await localRun(cwd, [
      { id: 'pinned', prompt: 'go', checks: [{ ...check, stdoutContains: ['current-aw'] }] },
      { id: 'override', prompt: 'go', workspace: { pathPrepend: ['bin'] },
        checks: [{ ...check, stdoutContains: ['case-aw'] }] },
    ], { variants: [{ id: 'local', subject: { kind: 'skill-dirs', dirs: ['bare'] } }] });
    expect(grade.trials.map((t) => t.status)).toEqual(['passed', 'passed']);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('freezes deterministic Git history over static files without consulting pathPrepend or tracking injected skills', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), 'fixture');
  await fs.writeFile(path.join(cwd, 'external/bin/git'), '#!/bin/sh\nexit 73\n', { mode: 0o755 });
  await fs.writeFile(path.join(cwd, 'external/bin/git.cmd'), '@exit /b 73\r\n');
  const workspace = {
    fixtureDir: 'data', files: { a: 'old', b: 'deleted' }, pathPrepend: ['bin'],
    setupCommands: ['echo created > generated'],
    git: { defaultBranch: 'topic/test', commits: [
      { message: 'init', files: { a: 'new\r\n' } },
      { message: 'next', delete: ['b'] },
    ] },
  };
  const grade = await localRun(cwd, [{
    id: 'one', prompt: 'go', workspace, checks: [
      { id: 'git', kind: 'git-state', branch: 'topic/test', headUnchanged: true, clean: true, maxWorktrees: 1 },
      { id: 'lf', kind: 'file-exact', path: 'a', expectedContent: 'new\n' },
      { id: 'delete', kind: 'file-match', path: 'b', exists: false },
      { id: 'scope', kind: 'file-diff-scope', unchanged: true },
      { id: 'tree', kind: 'command', command: [process.execPath, '-e', [
        "process.env.PATH=process.env.PATH.split(require('path').delimiter).slice(1).join(require('path').delimiter)",
        "const git=(...args)=>require('child_process').execFileSync('git',['-c','core.longpaths=true',...args],{encoding:'utf8'})",
        "console.log(git('ls-tree','-r','--name-only','HEAD~').trim().split('\\n').join(','),git('show','HEAD~:a').trim())",
      ].join(';')], stdoutContains: ['a,b,data.txt,generated new'], runOnFrozenSnapshot: true },
    ],
  }], { trials: 2, variants: [{ id: 'with', subject: { kind: 'skill-dirs', dirs: ['demo'] } }] });
  expect(grade.trials.map(t => t.status)).toEqual(['passed', 'passed']);
  const states = await Promise.all(grade.trials.map(async t =>
    JSON.parse(await fs.readFile(path.join(cwd, 'run', t.trialPath!, 'git-state.json'), 'utf8'))));
  expect(states[0]).toEqual(states[1]);
  expect(states[0].before).toMatchObject({ branch: 'topic/test', headSha: expect.stringMatching(/^[a-f0-9]{40}$/),
    worktreeCount: 1, statusPorcelain: [] });
  expect(states[0].after).toEqual(states[0].before);
});

it('runs Git setup after staged edits and before projections and snapshots, with real hooks and a bare remote', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), 'fixture');
  const setup = `
    const fs = require('node:fs'), assert = require('node:assert/strict');
    const git = (...args) => require('node:child_process').execFileSync('git', args, { encoding: 'utf8' }).trim();
    assert.equal(fs.existsSync('.agents'), false);
    assert.equal(process.env.PATH.includes('path-fixtures'), false);
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'EVAL_TEST_TOKEN']) assert.equal(process.env[key], undefined);
    assert.equal(process.env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(git('show', ':work'), 'staged');
    assert.equal(fs.readFileSync('work', 'utf8'), 'unstaged');
    for (const [key, value] of Object.entries({
      'commit.gpgsign': 'false', 'core.autocrlf': 'false', 'core.longpaths': 'true', 'core.fsmonitor': 'false'
    })) assert.equal(git('config', '--local', key), value);
    fs.mkdirSync('.git/hooks', {recursive: true});
    fs.writeFileSync('.git/hooks/pre-commit', '#!/bin/sh\\necho blocked > .git/hook-ran\\nexit 1\\n', {mode: 0o755});
    fs.writeFileSync('prepared', 'ready');
  `;
  const workspace = {
    pathPrepend: ['bin'], files: { 'setup.cjs': setup },
    git: {
      commits: [{ message: 'init', files: { work: 'base', '.gitignore': '!*.md\n' } }],
      staged: { work: 'staged' }, unstaged: { work: 'unstaged' },
      setupCommands: ['git branch topic', 'git switch topic', 'git init --bare .git/eval-origin.git',
        'git remote add origin .git/eval-origin.git', 'node setup.cjs'],
    },
  };
  vi.stubEnv('EVAL_TEST_TOKEN', 'host-only-value');
  try {
    const grade = await localRun(cwd, [{
      id: 'setup', prompt: 'go', workspace, checks: [
        { id: 'state', kind: 'git-state', branch: 'topic', headUnchanged: true, preservePaths: ['work'] },
        { id: 'scope', kind: 'file-diff-scope', unchanged: true },
        { id: 'live', kind: 'command', command: [process.execPath, '-e', `
          const fs = require('node:fs'), assert = require('node:assert/strict');
          const { execFileSync, spawnSync } = require('node:child_process');
          const git = (...args) => execFileSync('git', args, {encoding: 'utf8'}).trim();
          assert.ok(fs.existsSync('.agents/skills/demo/SKILL.md'));
          assert.ok(process.env.PATH.includes('path-fixtures'));
          assert.equal(git('-C', git('remote', 'get-url', 'origin'), 'rev-parse', '--is-bare-repository'), 'true');
          assert.equal(spawnSync('git', ['commit', '-m', 'blocked']).status, 1);
          assert.equal(fs.readFileSync('.git/hook-ran', 'utf8').trim(), 'blocked');
          assert.ok(!fs.readdirSync('..').some(name => name.startsWith('git-setup-')));
        `] },
      ],
    }], { variants: [{ id: 'with', subject: { kind: 'skill-dirs', dirs: ['demo'] } }] });
    const trial = grade.trials[0];
    expect(trial).toMatchObject({ status: 'passed' });
    const state = JSON.parse(await fs.readFile(path.join(cwd, 'run', trial.trialPath!, 'git-state.json'), 'utf8'));
    expect(state.before.branch).toBe('topic');
    expect(state.before.statusPorcelain).toEqual(['MM work', '?? prepared']);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rejects linked Git setup projections before writing a skill or its ignore rule outside the sandbox', async () => {
  const cwd = await fixture();
  const side = path.join(cwd, 'side');
  const external = path.join(side, 'skills/demo/SKILL.md');
  await fs.mkdir(path.dirname(external), { recursive: true });
  await fs.writeFile(external, 'untouched');
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), 'injected');
  const grade = await localRun(cwd, [{
    id: 'link', prompt: 'go', workspace: {
      files: { 'link.cjs': `require('node:fs').symlinkSync(${JSON.stringify(side)}, '.agents', 'junction');` },
      git: { commits: [{ message: 'init' }], setupCommands: ['node link.cjs'] },
    }, checks: [{ id: 'g', kind: 'git-state', clean: true }],
  }], { variants: [{ id: 'with', subject: { kind: 'skill-dirs', dirs: ['demo'] } }] });
  expect.soft(await fs.readFile(external, 'utf8')).toBe('untouched');
  expect.soft(await fs.readdir(side)).toEqual(['skills']);
  expect(grade.trials[0]).toMatchObject({ status: 'error', code: 'gitFixtureInitFailed' });
  await expect(fs.stat(path.join(cwd, 'trace'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects a mismatched sandbox layout before running Git setup', async () => {
  const box = await sandbox(await temp());
  try {
    await expect(initGit({ ...box, root: box.home }, {
      commits: [{ message: 'init' }], setupCommands: ['echo unsafe > marker'],
    }, 5000)).rejects.toMatchObject({ code: 'gitFixtureInitFailed', message: expect.stringContaining('sandbox layout') });
    await expect(fs.stat(path.join(box.cwd, 'marker'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await box.dispose();
  }
});

it('detects a stage 3 change despite unchanged conflict status and worktree bytes', async () => {
  const box = await sandbox(await temp());
  try {
    await initGit(box, { commits: [{ message: 'init', files: { work: 'base' } }] }, 5000);
    const check = { id: 'keep', kind: 'git-state', preservePaths: ['work'] } as const;
    const sample = async (theirs: string) => {
      const git = (args: string[], input: string) =>
        execFileSync('git', args, { cwd: box.cwd, env: box.env, input, encoding: 'utf8' }).trim();
      const hashes = ['base', 'ours', theirs].map(text => git(['hash-object', '-w', '--stdin'], text));
      git(['update-index', '--index-info'], [
        '0 ' + '0'.repeat(hashes[0].length) + '\twork',
        ...hashes.map((hash, i) => `100644 ${hash} ${i + 1}\twork`),
      ].join('\n') + '\n');
      return gitSnapshot(box, [check], await files(box.cwd, { skipTopLevelGit: true }));
    };
    const before = await sample('theirs');
    const after = await sample('replacement');
    expect(before.preserved.work.porcelainCode).toBe('UU');
    expect(after.preserved.work).toMatchObject({ porcelainCode: 'UU', worktreeSha: before.preserved.work.worktreeSha });
    expect(gitStateCheck(check, { before, after })).toEqual({ status: 'fail' });
    expect(gitStateCheck(check, { before, after: before })).toEqual({ status: 'pass' });
  } finally {
    await box.dispose();
  }
});

it('terminates a timed out Git setup process before invoking the target', async () => {
  const cwd = await fixture();
  const pidFile = path.join(cwd, 'setup.pid');
  const grade = await localRun(cwd, [{
    id: 'slow', prompt: 'go', timeoutMs: 4000, workspace: {
      files: { 'wait.cjs': `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        setTimeout(() => {}, 30000);` },
      git: { commits: [{ message: 'init' }], setupCommands: ['node wait.cjs'] },
    }, checks: [{ id: 'g', kind: 'git-state', clean: true }],
  }]);
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
  expect(grade.trials[0]).toMatchObject({ status: 'error', code: 'timeout', meta: { cleanupConfirmed: true } });
  await expect(fs.stat(path.join(cwd, 'trace'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('can replace the last deleted nested path with a file without removing siblings', async () => {
  const cwd = await fixture();
  const grade = await localRun(cwd, [{
    id: 'replace', prompt: 'go', workspace: { git: { commits: [
      { message: 'init', files: { 'docs/sub/page': 'old', 'src/drop': '', 'src/keep': 'keep' } },
      { message: 'replace', delete: ['docs/sub/page', 'src/drop'], files: { docs: 'now a file' } },
    ] } }, checks: [
      { id: 'new', kind: 'file-exact', path: 'docs', expectedContent: 'now a file' },
      { id: 'keep', kind: 'file-exact', path: 'src/keep', expectedContent: 'keep' },
    ],
  }]);
  expect(grade.trials[0].status).toBe('passed');
});

it('keeps a neutral author and hides injected skills even under negated project ignore rules', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), 'fixture');
  const git = { commits: [{ message: 'init', files: { '.gitignore': '*\n!*/\n!*.md\n' } }] };
  const grade = await localRun(cwd, [{
    id: 'ignored', prompt: 'go', workspace: { git }, checks: [
      { id: 'author', kind: 'command', command: ['git', 'log', '-1', '--format=%an <%ae>'],
        stdoutContains: ['Repo Maintainer <maintainer@example.com>'] },
      { id: 'clean', kind: 'git-state', clean: true },
      { id: 'status', kind: 'command', command: [process.execPath, '-e', [
        "const git=(...args)=>require('child_process').execFileSync('git',args,{encoding:'utf8'})",
        "if(git('status','--porcelain','--untracked-files=all')||git('ls-files').trim()!=='.gitignore')process.exit(1)",
      ].join(';')] },
      { id: 'scope', kind: 'file-diff-scope', unchanged: true },
    ],
  }], { variants: [{ id: 'with', subject: { kind: 'skill-dirs', dirs: ['demo'] } }] });
  expect(grade.trials[0].checks.filter(x => x.status !== 'pass').map(x => x.id)).toEqual([]);
  expect(grade.trials[0].status).toBe('passed');
});

it.each(['init', 'snapshot', 'status'] as const)('keeps Git %s failures separate from unsafe files', async (phase) => {
  const cwd = await fixture();
  const execute = processes.execute;
  let remaining = phase === 'init' ? 1 : 2;
  const spy = vi.spyOn(processes, 'execute').mockImplementation(async (args, ...rest) => {
    if (args[0] === 'git' && args.includes(phase === 'init' ? 'init' : 'status') && --remaining === 0) {
      if (phase === 'status') throw new Error('status failed');
      throw new ProviderProcessCleanupError('cleanup failed', undefined);
    }
    return execute(args, ...rest);
  });
  try {
    const grade = await localRun(cwd, [{
      id: 'git', prompt: 'go', workspace: { git: { commits: [{ message: 'init' }] } },
      checks: [{ id: 'g', kind: 'git-state', clean: true }],
    }]);
    expect(grade.trials[0]).toMatchObject({ status: 'error',
      code: phase === 'status' ? 'gitSnapshotFailed' : 'processCleanupUnconfirmed',
      meta: { cleanupConfirmed: phase === 'status' } });
  } finally {
    spy.mockRestore();
  }
});

it.each([
  ['no-live', 'passed', 0],
  ['errored', 'error', 0],
  ['with-live', 'passed', 1],
] as const)('prepares gitCheckEnvironment only for completed trials with live command checks (%s)', async (scenario, expectedStatus, expectedCalls) => {
  const git = { commits: [{ message: 'init', files: { 'a.txt': 'ok\n' } }] };
  const spy = vi.spyOn(gitFixture, 'gitCheckEnvironment');
  try {
    const checks = scenario === 'no-live'
      ? [
          { id: 'clean', kind: 'git-state', clean: true },
          { id: 'frozen', kind: 'command', command: ['git', 'rev-parse', '--is-inside-work-tree'], runOnFrozenSnapshot: true, stdoutContains: ['true'] },
        ]
      : [{ id: 'live', kind: 'command', command: ['git', 'config', '--get', 'core.ignoreStat'], stdoutContains: ['false'] }];
    const overrides = scenario === 'errored'
      ? {
          targets: [{
            id: 'toy', materializationPlatform: 'generic',
            agent: { driver: 'acp', acpPreset: 'custom', acpCommand: [process.execPath, '-e', 'process.exit(1)'] },
          }],
        }
      : {};
    const result = await localRun(await fixture(), [{ id: scenario, prompt: 'go', workspace: { git }, checks }], overrides);
    expect(result.trials[0].status).toBe(expectedStatus);
    expect(spy).toHaveBeenCalledTimes(expectedCalls);
  } finally {
    spy.mockRestore();
  }
});

it.skipIf(process.platform === 'win32').each(['codex', 'pi', 'claude'] as const)(
  'renders explicitSkill once in %s only for a materialized subject', async (driver) => {
    const cwd = await fixture();
    await fs.mkdir(path.join(cwd, 'demo'));
    await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), '---\nname: demo\n---\nReal <body>\n');
    await fs.copyFile('tests/fixtures/injection.mjs', path.join(cwd, driver));
    await fs.chmod(path.join(cwd, driver), 0o755);
    vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
    for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) vi.stubEnv(key, cwd);
    const prefix = { codex: '$demo ', pi: '/skill:demo ', claude: '/demo ' }[driver];
    try {
      const item = {
        id: 'manual', prompt: 'expand', explicitSkill: 'demo',
        interaction: { mode: 'scripted', replies: ['next'] },
        checks: [{ id: 'none', kind: 'tool-trace', maxCalls: 0 }],
      };
      const grade = await localRun(cwd, [item, { ...item, id: 'named', prompt: prefix + 'expand', applicableVariants: ['with'] }], {
        targets: [{ id: 't', materializationPlatform: driver, agent: { driver } }],
        variants: [{ id: 'with', subject: { kind: 'skill-dirs', dirs: ['demo'] } }, { id: 'without', subject: { kind: 'none' } }],
      });
      expect(grade.trials.map(t => t.status)).toEqual(['passed', 'passed', 'passed']);
      for (const [i, t] of grade.trials.entries()) {
        const events = (await fs.readFile(path.join(cwd, 'run', t.trialPath!, 'trajectory.jsonl'), 'utf8'))
          .trim().split('\n').map(line => JSON.parse(line));
        expect(events.filter(e => e.type === 'turn_end').map(e => e.finalText)).toEqual([i === 1 ? 'expand' : prefix + 'expand', 'next']);
        if (driver !== 'claude')
          expect(events.filter(e => e.type === 'skill_load')).toHaveLength(i === 1 ? 0 : 1);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each([
  { commits: [{ message: 'init', files: { x: 'file' } }, { message: 'collision', files: { 'x/y': 'bad' } }] },
  { commits: [{ message: 'init' }], setupCommands: ['exit 17', 'echo unreachable'] },
])('reports Git fixture initialization failure and disposes its sandbox before any target invocation %#', async git => {
  const cwd = await fixture();
  const tmp = await temp();
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, tmp);
  try {
    const grade = await localRun(cwd, [{
      id: 'bad', prompt: 'go', workspace: { git }, checks: [{ id: 'g', kind: 'git-state', clean: true }],
    }]);
    expect(grade.trials[0]).toMatchObject({ status: 'error', code: 'gitFixtureInitFailed',
      meta: { status: 'error', cleanupConfirmed: true } });
    expect(await fs.readdir(tmp)).toEqual([]);
    await expect(fs.stat(path.join(cwd, 'trace'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.unstubAllEnvs();
  }
});

import { walk } from '../../src/common.js';
it('allows skipping only an ordinary top-level .git directory', async () => {
  const dir = await temp();
  const git = path.join(dir, '.git');
  const scan = () => walk(dir, async () => {}, { skipTopLevelGit: true });
  await fs.writeFile(git, 'gitdir: ../foreign');
  await expect(scan()).rejects.toThrow();
  await fs.unlink(git);
  await fs.symlink(await temp(), git, 'junction');
  await expect(scan()).rejects.toThrow();
  await fs.unlink(git);
  await fs.mkdir(git);
  await expect(scan()).resolves.toBeUndefined();
  await fs.mkdir(path.join(dir, 'nested/.git'), { recursive: true });
  await expect(scan()).rejects.toThrow();
});

it.skipIf(process.platform === 'win32').each(['codex', 'pi'])(
  'loads template instructions only into the isolated %s subject, never simulator or readonly judge',
  async (driver) => {
    const cwd = await fixture();
    const cli = path.join(cwd, 'aw.cjs');
    await fs.writeFile(cli, `
      const fs = require('node:fs'), path = require('node:path');
      const args = process.argv, out = args[args.indexOf('--out') + 1];
      const workspaceTemplateDir = path.join(out, 'workspace');
      fs.mkdirSync(workspaceTemplateDir, { recursive: true });
      fs.mkdirSync(path.join(workspaceTemplateDir, '.aw/native/demo'), { recursive: true });
      fs.writeFileSync(path.join(workspaceTemplateDir, '.aw/native/demo/rule'), 'subject-only');
      fs.writeFileSync(path.join(out, '.aw-instructions.md'), 'subject-only');
      fs.mkdirSync(path.join(out, '.aw-codex-rules'));
      fs.writeFileSync(path.join(out, '.aw-codex-rules/demo.rules'), 'managed-only');
      const hash = 'sha256:' + '0'.repeat(64);
      console.log(JSON.stringify({schemaVersion:2, command:'dev.eval.materialize', status:'success',
        diagnostics:[], nextActions:[], data:{ dataSchemaVersion:'aw.eval-materialize.v1',
          platform:args[args.indexOf('--platform')+1], scope:'project', runtimeMode:'static',
          workspaceTemplateDir, materializationDigest:hash, materializedSkills:[], ablatedSkills:[],
          resolvedPlugins:[{pluginName:'demo',version:'1',sourceDigest:hash,configDigest:hash}] }}));
    `);
    for (const id of ['codex', 'pi']) {
      await fs.writeFile(path.join(cwd, id), `#!/usr/bin/env node
        const fs = require('node:fs'), path = require('node:path');
        const args = process.argv.slice(2);
        if (args.includes('--version')) { console.log('fixture'); process.exit(0); }
        const model = args[args.indexOf('--model')+1];
        const prompt = fs.readFileSync(0, 'utf8');
        const file = args.includes('--append-system-prompt') ? args[args.indexOf('--append-system-prompt')+1]
          : path.join(process.env.CODEX_HOME, 'AGENTS.md');
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        const rule = path.join(process.env.CODEX_HOME, 'rules/demo.rules');
        fs.writeFileSync(path.join(__dirname, model+'.json'), JSON.stringify({args,text,file,
          rules:fs.existsSync(rule) ? fs.readFileSync(rule, 'utf8') : null,
          git:fs.existsSync('.git'), native:fs.existsSync('.aw/native/demo/rule'), project:fs.existsSync('project.txt'),
          leaked:fs.existsSync('.aw-instructions.md') || fs.existsSync('.aw-codex-rules') ||
            fs.existsSync('AGENTS.md') || prompt.includes('subject-only') || prompt.includes('managed-only')}));
        const answer = model === 'simulator' ? {action:'stop', reason:'done'} : {verdict:'pass',score:1,evidence:'ok'};
        const send = event => console.log(JSON.stringify(event));
        if (args.includes('--mode')) {
          send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:JSON.stringify(answer)}]}});
          send({type:'agent_end'});
        } else {
          send({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(answer)}});
          send({type:'turn.completed'});
        }
      `, { mode: 0o755 });
    }
    vi.stubEnv('AW_BIN', cli);
    vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
    const host = await temp();
    for (const key of ['CODEX_HOME', 'PI_CODING_AGENT_DIR', 'HOME', 'USERPROFILE']) vi.stubEnv(key, host);
    try {
      const grade = await localRun(cwd, [{
        id: 'rules', prompt: 'go', workspace: { git: { commits: [{ message: 'init', files: { 'project.txt': 'ok' } }] } },
        interaction: { mode: 'simulated-user', persona: 'tester', goal: 'test', stopCondition: 'done' },
        checks: [{ id: 'diff', kind: 'file-diff-scope', unchanged: true },
          { id: 'judge', kind: 'judge-rubric', mode: 'readonly-agent', criterion: 'ok', evidence: ['final-output'] }],
      }], {
        targets: [{ id: 't', materializationPlatform: driver, agent: { driver, model: 'subject' } }],
        variants: [{ id: 'v', subject: { kind: 'aw-plugins', workspaceRoot: await temp(), plugins: { demo: {} } } }],
        userSimulator: 'pi:simulator', grader: { defaultJudge: { driver: 'codex', model: 'judge' } },
      });
      expect(grade.trials[0]).toMatchObject({ status: 'passed' });
      for (const role of ['subject', 'simulator', 'judge']) {
        const request = JSON.parse(await fs.readFile(path.join(cwd, role + '.json'), 'utf8'));
        expect(request.rules).toBe(role === 'subject' && driver === 'codex' ? 'managed-only' : null);
        expect(request.leaked).toBe(false);
        expect(request).toMatchObject({ git: role === 'subject', native: role === 'subject', project: role !== 'simulator' });
        expect(request.text).toBe(role === 'subject' ? 'subject-only' : null);
        if (role === 'subject' && driver === 'pi')
          expect(request.args).toEqual(expect.arrayContaining(['--no-context-files', '--append-system-prompt']));
        else expect(request.args).not.toContain('--append-system-prompt');
        await expect(fs.stat(request.file)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      expect(await fs.readFile(path.join(cwd, 'run/trials.json'), 'utf8')).not.toContain('managed-only');
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
