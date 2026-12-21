import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { buildWindowsCommandLine } from '@lesliechan721/aw-process-runtime';
import { prepareSetupCommand } from '../../src/runner/files.js';
import { regrade } from '../../src/index.js';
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
  expect(failedDoc).toEqual({ code: 'invalidArguments', message: 'Invalid setup command (exit 17)' });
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
