import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
async function temp() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-')));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const bin = path.resolve('dist/bin.js');
const plan = {
  schemaVersion: 'aw.eval-plan.v1',
  trials: 1,
  suite: 'cases.json',
  targets: [
    {
      id: 'toy',
      materializationPlatform: 'generic',
      agent: { driver: 'acp', acpPreset: 'custom', acpCommand: [process.execPath] },
    },
  ],
};
it('rejects nested sensitive plugin config before opening even a missing suite or creating output', async () => {
  const cwd = await temp();
  await fs.writeFile(
    path.join(cwd, 'plan.json'),
    JSON.stringify({
      ...plan,
      variants: [
        {
          id: 'bad',
          subject: { kind: 'aw-plugins', plugins: { a: { nested: [{ apiKey: 'never-log-me' }] } } },
        },
      ],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [bin, 'run', '--plan', 'plan.json', '--out', 'run', '--no-config', '--json'],
    {
      cwd,
      encoding: 'utf8',
    },
  );
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout).code).toBe('sensitiveConfigRejected');
  expect(result.stdout + result.stderr).not.toContain('never-log-me');
  expect(await fs.readdir(cwd)).toEqual(['plan.json']);
});

const aw = path.resolve('../cli/dist/index.js');
const cwdRoot = path.resolve('../..');
const fake = path.resolve('tests/fixtures/acp.mjs');
function invoke(cwd: string, ...args: string[]) {
  const env = {
    ...process.env,
    AW_BIN: aw,
    AW_SKILL_EVAL_CONFIG: '',
    XDG_CONFIG_HOME: cwd,
    APPDATA: cwd,
    HOME: cwd,
    USERPROFILE: cwd,
    CLAUDE_CONFIG_DIR: path.join(cwd, '.claude'),
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: '',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    PI_CODING_AGENT_DIR: 'HOST_CANARY',
    GROK_HOME: 'HOST_CANARY',
    COPILOT_HOME: 'HOST_CANARY',
    AW_NATIVE_TOOL_CONTEXT: 'HOST_CANARY',
  };
  const result = spawnSync(process.execPath, [bin, ...args, '--json'], {
    cwd,
    encoding: 'utf8',
    env,
    timeout: 45000,
  });
  return {
    exit: result.status,
    output: result.stdout + result.stderr,
    data: result.stdout ? JSON.parse(result.stdout) : null,
  };
}
const fixturePlan = (cwd: string, mode = 'trial') => ({
  ...plan,
  suite: 'external/s.json',
  trials: 2,
  concurrency: 2,
  targets: [
    {
      ...plan.targets[0],
      agent: {
        driver: 'acp',
        acpPreset: 'custom',
        acpCommand: [process.execPath, fake, mode, path.join(cwd, 'trace')],
      },
    },
  ],
  variants: [
    {
      id: 'with',
      subject: {
        kind: 'aw-plugins',
        plugins: { 'agent-subagent': {} },
        workspaceRoot: cwdRoot,
        runtimeMode: 'executable-aw-home',
      },
    },
  ],
  grader: {
    defaultJudge: {
      driver: 'acp',
      acpPreset: 'custom',
      acpCommand: [process.execPath, fake, 'judge', path.join(cwd, 'judge')],
    },
  },
});
const suiteDoc = {
  schemaVersion: 'aw.eval-suite.v1',
  suite: { id: 'demo' },
  cases: [
    {
      id: 'one',
      prompt: 'go',
      workspace: { fixtureDir: 'data', pathPrepend: ['bin'] },
      interaction: { mode: 'scripted', replies: [{ matchPattern: 'next', reply: 'yes' }] },
      checks: [
        {
          id: 'json',
          kind: 'json-assert',
          path: 'answer.json',
          assertions: [
            { pointer: '/reply', equals: 'yes' },
            { pointer: '/hasSkill', equals: true },
          ],
        },
        { id: 'exact', kind: 'file-exact', path: 'answer.json', expectedFile: 'gold' },
        { id: 'match', kind: 'file-match', path: 'data.txt', contains: ['initial'] },
        { id: 'scope', kind: 'file-diff-scope', allowedPaths: ['answer.json'] },
        { id: 'load', kind: 'trigger-loaded', skill: 'demo' },
        { id: 'calls', kind: 'tool-trace', mustCall: ['read_file'] },
        { id: 'tail', kind: 'tool-trace', forbidCall: ['write'], required: false },
        { id: 'live', kind: 'command', command: [process.execPath, '-e', 'process.exit(0)'] },
        {
          id: 'frozen',
          kind: 'command',
          command: process.platform === 'win32' ? ['cmd.exe', '/c', 'aw-oracle'] : ['aw-oracle'],
          runOnFrozenSnapshot: true,
          stdoutContains: ['frozen-ok'],
        },
        { id: 'judge', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'], required: false },
      ],
    },
  ],
};
const write = (cwd: string, file: string, doc: unknown) =>
  fs.writeFile(path.join(cwd, file), JSON.stringify(doc));
async function fixture() {
  const cwd = await temp();
  await fs.mkdir(path.join(cwd, 'external/data'), { recursive: true });
  await fs.mkdir(path.join(cwd, 'external/bin'));
  await fs.writeFile(path.join(cwd, 'external/data/data.txt'), 'initial');
  await write(cwd, 'external/gold', { reply: 'yes', hasSkill: true });
  await fs.writeFile(path.join(cwd, 'external/bin/aw-oracle'), '#!/bin/sh\necho frozen-ok\n', {
    mode: 0o755,
  });
  await fs.writeFile(path.join(cwd, 'external/bin/aw-oracle.cmd'), '@echo frozen-ok\r\n');
  await write(cwd, 'external/s.json', suiteDoc);
  await write(cwd, 'plan.json', fixturePlan(cwd));
  return cwd;
}

it('freezes real executable AW projections and replays commands after removing the external suite', async () => {
  const cwd = await fixture();
  const first = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run');
  expect(first.exit, first.output).toBe(0);
  expect(first.data.summary, first.output).toMatchObject({
    passed: 2,
    validPassRate: 1,
    usage: { subject: { inputTokens: 48 } },
  });
  const roots = (await fs.readFile(path.join(cwd, 'trace.roots'), 'utf8'))
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  expect(roots).toHaveLength(2);
  expect(new Set(roots.flat()).size).toBe(8);
  for (const dir of roots.flat()) await expect(fs.access(dir)).rejects.toThrow();
  const trace = await fs.readFile(path.join(cwd, 'trace'), 'utf8');
  expect(trace.match(/session\/prompt/g) ?? []).toHaveLength(4);
  const denied = await fs.readFile(path.join(cwd, 'judge'), 'utf8');
  expect(denied).toContain('session/new');
  expect(denied).not.toContain('session/prompt');
  expect(denied).not.toContain('untrusted_candidate');
  const row = first.data.trials[0];
  expect(row.meta.isolation).toBe('host-shared');
  expect(row.checks).toContainEqual(expect.objectContaining({ id: 'tail', code: 'observabilityGap' }));
  expect(row.checks).toContainEqual(
    expect.objectContaining({ id: 'judge', status: 'error', code: 'judgeSafetyInsufficient' }),
  );
  const trial = path.join(cwd, 'run', row.trialPath);
  const events = await fs.readFile(path.join(trial, 'trajectory.jsonl'), 'utf8');
  expect(events).not.toContain('secret-long-abcdef');
  expect(events.match(/user_turn/g)).toHaveLength(2);
  expect(
    await fs.readFile(path.join(cwd, 'run/subjects/with/generic-project/materialization.json'), 'utf8'),
  ).toContain('eval-local/agent-subagent/generic');
  await fs.rename(path.join(cwd, 'external'), path.join(cwd, 'moved'));
  const again = invoke(cwd, 'regrade', 'run', '--grade-id', 'v2', '--allow-unrestricted-judge');
  expect(again.exit, again.output).toBe(0);
  expect(again.data.summary).toMatchObject({ passed: 2, usage: { grader: { inputTokens: 24 } } });
  expect(again.data.trials[0].checks).toContainEqual(
    expect.objectContaining({
      id: 'judge',
      status: 'pass',
      unrestricted: true,
      diagnostic: expect.stringMatching(/credentials/i),
    }),
  );
  expect(await fs.readFile(path.join(cwd, 'trace'), 'utf8')).toBe(trace);
  expect(await fs.readFile(path.join(trial, 'trajectory.jsonl'), 'utf8')).toBe(events);
  const report = invoke(
    cwd,
    'report',
    'run',
    '--grade',
    'v2',
    '--compare-grade',
    'v1',
    '--html',
    'report.html',
  );
  expect(report.exit, report.output).toBe(0);
  expect(await fs.readFile(path.join(cwd, 'report.html'), 'utf8')).toContain('demo::one');
});

it('matches changed suites by case key and never invents an attempt for new variants', async () => {
  const cwd = await fixture();
  const p = fixturePlan(cwd);
  await write(cwd, 'plan.json', {
    ...p,
    trials: 1,
    variants: ['a', 'b', 'c'].map((id) => ({ id, subject: { kind: 'none' } })),
  });
  const live = { id: 'live', kind: 'command', command: [process.execPath, '-e', 'process.exit(0)'] };
  const base = { ...suiteDoc.cases[0], applicableVariants: ['a', 'b'], checks: [live] };
  const changed = { ...base, id: 'changed', applicableVariants: ['a'], workspace: { fixtureDir: 'data' } };
  const doc = { ...suiteDoc, cases: [base, changed, { ...base, id: 'deleted' }] };
  await write(cwd, 'external/s.json', doc);
  const first = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run');
  expect(first.exit, first.output).toBe(0);
  expect(first.data.summary.passed).toBe(5);
  const trace = await fs.readFile(path.join(cwd, 'trace'), 'utf8');
  const updated = {
    ...doc,
    cases: [
      { ...base, applicableVariants: ['b', 'c'], checks: [{ ...live, expectedExitCode: 1 }] },
      changed,
      { ...base, id: 'added', applicableVariants: ['a'] },
    ],
  };
  await write(cwd, 'external/v2.json', updated);
  const recheck = (...args: string[]) =>
    invoke(cwd, 'regrade', 'run', '--suite', 'external/v2.json', ...args);
  await fs.appendFile(path.join(cwd, 'external/bin/aw-oracle'), '\n');
  expect(recheck().data.code).toBe('caseExecutionModified');
  await fs.writeFile(path.join(cwd, 'external/bin/aw-oracle'), '#!/bin/sh\necho frozen-ok\n');
  await fs.writeFile(path.join(cwd, 'external/data/data.txt'), 'modified');
  expect(recheck().data.code).toBe('caseExecutionModified');
  await fs.writeFile(path.join(cwd, 'external/data/data.txt'), 'initial');
  changed.prompt = 'new prompt';
  await write(cwd, 'external/v2.json', updated);
  expect(recheck().data.code).toBe('caseExecutionModified');
  const partial = recheck('--allow-partial', '--grade-id', 'v2');
  expect(partial.exit, partial.output).toBe(0);
  expect(partial.data.trials).toMatchObject([
    {
      caseKey: 'demo::one',
      cellId: 'b__toy',
      status: 'unscored',
      checks: [{ code: 'liveCheckModifiedCannotReplay' }],
    },
    { caseKey: 'demo::changed', status: 'unscored', code: 'caseExecutionModified' },
    { caseKey: 'demo::added', attempt: null, status: 'unscored', code: 'missingFrozenTrial' },
  ]);
  expect(await fs.readFile(path.join(cwd, 'trace'), 'utf8')).toBe(trace);
});

it('short circuits required failures, freezes early stop and never starts the judge', async () => {
  const cwd = await fixture();
  const p = fixturePlan(cwd);
  await write(cwd, 'plan.json', { ...p, trials: 1, variants: [{ id: 'plain', subject: { kind: 'none' } }] });
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [
      {
        id: 'stop',
        prompt: 'go',
        stopPolicy: { kind: 'after-first-skill-load' },
        checks: [
          { id: 'skill', kind: 'trigger-loaded', skill: 'demo' },
          { id: 'exact', kind: 'trigger-loaded', expectedLoadedSkills: ['demo'] },
          { id: 'clean', kind: 'file-diff-scope', unchanged: true },
          { id: 'judge', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] },
        ],
      },
    ],
  });
  for (const result of [
    invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run'),
    invoke(cwd, 'regrade', 'run'),
  ]) {
    expect(result.exit, result.output).toBe(0);
    expect(result.data.trials[0]).toMatchObject({
      status: 'failed',
      meta: { truncatedByStopPolicy: true, stopReason: 'stop-policy' },
      checks: [
        { status: 'pass' },
        { status: 'unscored', code: 'truncatedByStopPolicy' },
        { status: 'fail' },
        { status: 'skipped-short-circuit' },
      ],
    });
    expect(result.data.summary.shortCircuitedCount).toBe(1);
    expect(result.data.resolvedJudges).toEqual([]);
    expect(result.data.trials[0].checks.at(-1)).not.toHaveProperty('resolvedJudge');
  }
  await expect(fs.access(path.join(cwd, 'judge'))).rejects.toThrow();
});

it('rejects shared Claude credentials on strict or conflicting host before starting a trial', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, '.claude/skills/demo'), { recursive: true });
  await write(cwd, '.claude/settings.json', { apiKeyHelper: 'test-helper' });
  await fs.writeFile(path.join(cwd, '.claude/skills/demo/SKILL.md'), 'demo');
  const targets = [{ id: 't', agent: { driver: 'claude' }, materializationPlatform: 'generic' }];
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd),
    targets,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
  });
  expect(invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run', '--strict-isolation').data.code).toBe(
    'hostIsolationConflict',
  );
  await write(cwd, 'external/s.json', { ...suiteDoc, suite: { id: 'demo', targetSkill: 'demo' } });
  expect(invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run').data.code).toBe('hostIsolationConflict');
  await expect(fs.access(path.join(cwd, 'run'))).rejects.toThrow();
});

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

import { buildWindowsCommandLine } from '@lesliechan721/aw-process-runtime';
import { prepareSetupCommand } from '../../src/runner/files.js';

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

import { runPlan, regrade } from '../../src/index.js';
import { vi } from 'vitest';

it.skipIf(process.platform === 'win32')(
  'keeps OAuth paths and identity intact while scrubbing every evidence stream',
  async () => {
    const cwd = await temp();
    const out = path.join(cwd, 'run');
    await write(cwd, 'auth.json', {
      type: 'oauth',
      auth_mode: 'chatgpt',
      tokens: { access_token: 'private-string' },
    });
    await write(cwd, 'cases.json', {
      ...suiteDoc,
      suite: { id: 'chatgpt-prompts' },
      cases: [{ id: 'one', prompt: 'go', checks: [{ id: 'f', kind: 'file-match', path: 'src/oauth.ts' }] }],
    });
    await write(cwd, 'plan.json', {
      ...plan,
      variants: [{ id: 'v', subject: { kind: 'none' } }],
      targets: [{ ...plan.targets[0], agent: { driver: 'codex' } }],
    });
    await fs.writeFile(
      path.join(cwd, 'codex'),
      `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('fake'); process.exit(0); }
process.stdin.resume();
fs.mkdirSync('src');
const text = 'export const mode = "oauth"; // private-string';
fs.writeFileSync('src/oauth.ts', text);
console.log(JSON.stringify({type:'item.completed', model:'chatgpt-private-string', item:{type:'agent_message', text}}));
console.log('{"type":"turn.completed"}');
`,
      { mode: 0o755 },
    );
    vi.stubEnv('CODEX_HOME', cwd);
    vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
    try {
      await runPlan(path.join(cwd, 'plan.json'), out);
      const [ref] = JSON.parse(await fs.readFile(path.join(out, 'trials.json'), 'utf8'));
      for (const file of [
        'trajectory.jsonl',
        'final-output.md',
        'workspace-diff.patch',
        'artifacts/src/oauth.ts',
        'trial-meta.json',
      ]) {
        const content = await fs.readFile(path.join(out, ref.trialPath, file), 'utf8');
        expect(content).not.toContain('private-string');
        expect(content).toContain('[REDACTED]');
        expect(content).toContain(file === 'trial-meta.json' ? 'chatgpt-prompts::one' : 'oauth');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

import * as runtime from '@lesliechan721/aw-process-runtime';

async function localRun(cwd: string, cases: object[], overrides = {}, mode = 'local') {
  await write(cwd, 'external/s.json', { ...suiteDoc, cases });
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, mode),
    trials: 1,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
    ...overrides,
  });
  return runPlan(path.join(cwd, 'plan.json'), path.join(cwd, 'run'));
}

it('marks a trial as errored on unconfirmed live check cleanup even for optional checks', async () => {
  const cwd = await fixture();
  const run = runtime.runProviderProcess;
  const audit = vi.spyOn(runtime, 'runProviderProcess').mockImplementation(async (...args) => {
    if (args[0].executable === 'live-check')
      throw Object.assign(new Error(), { name: 'ProviderProcessCleanupError' });
    return run(...args);
  });
  try {
    const grade = await localRun(cwd, [
      {
        id: 'one',
        prompt: 'go',
        checks: [
          { id: 'ok', kind: 'file-diff-scope', unchanged: true },
          { id: 'probe', kind: 'command', command: ['live-check'], required: false },
        ],
      },
    ]);
    expect(grade.trials[0]).toMatchObject({
      status: 'error',
      code: 'processCleanupUnconfirmed',
      meta: {
        status: 'error',
        cleanupConfirmed: false,
        isolation: 'host-shared',
        diagnostics: ['processCleanupUnconfirmed', expect.stringContaining('host-shared')],
      },
    });
  } finally {
    audit.mockRestore();
  }
});

it('applies the original plan filter to both sides of a suite update', async () => {
  const cwd = await fixture();
  const selected = {
    id: 'one',
    prompt: 'go',
    split: 'train',
    tags: ['keep'],
    checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }],
  };
  const skipped = { ...selected, id: 'skip', tags: [] };
  const filter = { caseKeys: ['demo::one', 'demo::skip', 'demo::other'], tags: ['keep'], splits: ['train'] };
  await localRun(cwd, [selected, skipped], { filter });
  const updated = path.join(cwd, 'external/s.json');
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [
      selected,
      { ...skipped, prompt: 'edited' },
      { ...selected, id: 'other', split: 'sanity' },
      { ...selected, id: 'new' },
    ],
  });
  const grade = await regrade(path.join(cwd, 'run'), { suite: [updated] });
  expect(grade.trials.map((t) => t.caseKey)).toEqual(['demo::one']);
  expect(grade.summary).toMatchObject({ passed: 1, totalCases: 1 });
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

it('preserves added and deleted empty directories for replay and diff scope', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, 'external/data/old'));
  const command = [
    process.execPath,
    '-e',
    "const fs=require('fs'); process.exit(fs.statSync('new/empty').isDirectory() && !fs.existsSync('old') ? 0 : 1)",
  ];
  const grade = await localRun(
    cwd,
    [
      {
        id: 'one',
        prompt: 'go',
        workspace: { fixtureDir: 'data' },
        checks: [
          { id: 'live', kind: 'command', command },
          { id: 'replay', kind: 'command', command, runOnFrozenSnapshot: true },
          { id: 'unchanged', kind: 'file-diff-scope', unchanged: true },
          { id: 'scope', kind: 'file-diff-scope', allowedPaths: ['new/empty', 'old'] },
          { id: 'partial', kind: 'file-diff-scope', allowedPaths: ['new'] },
        ],
      },
    ],
    {},
    'directories',
  );
  const root = path.join(cwd, 'run');
  for (const result of [grade, await regrade(root)]) {
    expect(result.trials[0].checks.map((c) => c.status)).toEqual(['pass', 'pass', 'fail', 'pass', 'fail']);
  }
  const trial = path.join(root, grade.trials[0].trialPath!);
  expect(await fs.readdir(path.join(trial, 'artifacts/new/empty'))).toEqual([]);
  expect(JSON.parse(await fs.readFile(path.join(trial, 'workspace-diff.json'), 'utf8'))).toEqual(
    expect.arrayContaining([
      { path: 'new/empty', entryType: 'dir', kind: 'added' },
      { path: 'old', entryType: 'dir', kind: 'deleted' },
    ]),
  );
});

it('blocks unselected variants with sensitive local and dependency refs before snapshot publication', async () => {
  const cwd = await fixture();
  for (const name of ['owner', 'dep'])
    await fs.mkdir(path.join(cwd, 'plugins', name, '.agents-plugin'), { recursive: true });
  await write(cwd, 'plugins/dep/.agents-plugin/plugin.json', {
    config: {
      definitions: {
        privateValue: { type: 'string', sensitive: true },
      },
    },
  });
  await write(cwd, 'plugins/owner/.agents-plugin/plugin.json', {
    dependencies: ['dep'],
    config: {
      schemaVersion: 5,
      definitions: {
        cycle: { $ref: '#/definitions/cycle' },
        row: {
          variants: {
            cases: { selected: { properties: { a: { sensitive: true } } } },
            otherwise: { properties: { b: { $ref: 'dep#/config/definitions/privateValue' } } },
          },
        },
      },
      fields: { ignored: { $ref: '#/definitions/cycle' }, list: { items: { $ref: '#/definitions/row' } } },
    },
  });
  for (const key of ['a', 'b']) {
    const owner = { ignored: 'ok', list: [{ [key]: 'private-value' }] };
    await write(cwd, 'plan.json', {
      ...fixturePlan(cwd),
      variants: [
        { id: 'used', subject: { kind: 'none' } },
        { id: 'unused', subject: { kind: 'aw-plugins', workspaceRoot: cwd, plugins: { owner } } },
      ],
      cells: [{ id: 'only', variant: 'used', target: 'toy' }],
    });
    const out = path.join(cwd, key);
    await expect(runPlan(path.join(cwd, 'plan.json'), out)).rejects.toMatchObject({
      code: 'sensitiveConfigRejected',
      exit: 3,
    });
    await expect(fs.stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('selects the newest custom grade and refreshes an existing HTML report atomically', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const html = path.join(cwd, 'report.html');
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'),
    trials: 1,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
  });
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [{ id: 'one', prompt: 'go', checks: [{ id: 'scope', kind: 'file-diff-scope', unchanged: true }] }],
  });
  await runPlan(path.join(cwd, 'plan.json'), root, { gradeId: 'z-first' });
  const report = (...args: string[]) => invoke(cwd, 'report', 'run', '--html', html, ...args);
  expect.soft(report().data.gradeId).toBe('z-first');
  await fs.writeFile(html, 'replace');
  const inode = (await fs.stat(html)).ino;
  await regrade(root, { gradeId: 'a-next' });
  expect.soft(report().data.gradeId).toBe('a-next');
  expect.soft((await fs.stat(html)).ino).not.toBe(inode);
  expect.soft(await fs.readFile(html, 'utf8')).toContain('a-next');
  await regrade(root, { gradeId: 'v1' });
  await regrade(root, { gradeId: 'v2' });
  expect.soft(report().data.gradeId).toBe('v1');
  expect(report('--grade', 'v2').data.gradeId).toBe('v2');
  const link = path.join(cwd, 'alias');
  await fs.symlink(cwd, link, 'junction');
  for (const target of [root, path.join(link, 'report.html')]) {
    expect(invoke(cwd, 'report', 'run', '--html', target).exit).toBe(2);
  }
  const [ref] = JSON.parse(await fs.readFile(path.join(root, 'trials.json'), 'utf8'));
  const frozenMeta = path.join(root, ref.trialPath, 'trial-meta.json');
  const frozenCased = path.join(root, ref.trialPath.replace(/^trials/, 'Trials'), 'trial-meta.json');
  const beforeMeta = await fs.readFile(frozenMeta, 'utf8');
  for (const frozen of [
    frozenMeta,
    frozenCased,
    path.join(root, 'PLAN.SNAPSHOT.JSON'),
    path.join(root, 'plan.snapshot.json'),
    path.join(root, 'grades', 'v1', 'grade.json'),
    path.join(root, 'COMPARISONS', 'x.html'),
  ]) {
    expect.soft(invoke(cwd, 'report', 'run', '--html', frozen).exit).toBe(2);
  }
  expect(await fs.readFile(frozenMeta, 'utf8')).toBe(beforeMeta);
  expect(invoke(cwd, 'report', 'run', '--html', path.join(root, 'report.html')).exit).toBe(0);
  expect(await fs.readFile(html, 'utf8')).toContain('v2');
});

it('preserves validated caseKey identities matching credential words and marks unfinished reads unscored', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'unfinished-read'),
    trials: 1,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
  });
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    suite: { id: 'token' },
    cases: [
      {
        id: 'alpha',
        prompt: 'go',
        checks: [{ id: 'absent', kind: 'trigger-loaded', skill: 'demo', expectedLoaded: false }],
      },
    ],
  });
  const grade = await runPlan(path.join(cwd, 'plan.json'), root);
  expect(grade.trials).toHaveLength(1);
  expect(grade.trials[0]!.caseKey).toBe('token::alpha');
  expect(grade.trials[0]!.status).toBe('unscored');
  expect(grade.trials[0]!.checks[0]).toMatchObject({ status: 'unscored', code: 'observabilityGap' });
  const again = await regrade(root, { gradeId: 'v2' });
  expect(again.trials[0]!.status).toBe('unscored');
});

it('reads config only from absolute paths and rejects sensitive content without echo', async () => {
  const cwd = await temp();
  const file = path.join(cwd, 'prefs.json');
  const config = { schemaVersion: 'aw.eval-config.v1', judges: { ok: { driver: 'pi', model: 'demo' } } };
  await write(cwd, 'prefs.json', config);
  const show = (...args: string[]) => invoke(cwd, 'config', 'show', ...args);
  expect(show('--config', file).data).toEqual({ source: 'flag', configPath: file, exists: true, config });
  expect(show('--config', 'prefs.json').exit).toBe(2);
  expect(show('--config', file + '.absent').exit).toBe(2);
  expect(show('--no-config', '--config', file).data).toMatchObject({ source: 'disabled', exists: false });
  for (const unsafe of [{ apiKey: 'canary' }, { label: 'https://u:canary@host' }]) {
    await write(cwd, 'prefs.json', { ...config, ...unsafe });
    const rejected = show('--config', file);
    expect(rejected).toMatchObject({ exit: 3, data: { code: 'sensitiveConfigRejected' } });
    expect(rejected.output).not.toContain('canary');
  }
  await write(cwd, 'prefs.json', { ...config, trials: 5 });
  expect(show('--config', file)).toMatchObject({ exit: 3, data: { code: 'invalidConfig' } });
});

it.each([undefined, 'custom'])(
  'blocks ACP commands before launch under strict isolation (%s)',
  async (acpPreset) => {
    const cwd = await fixture();
    const input = fixturePlan(cwd);
    await write(cwd, 'plan.json', {
      ...input,
      variants: [{ id: 'clean', subject: { kind: 'none' } }],
      targets: [{ ...plan.targets[0], agent: { ...input.targets[0].agent, acpPreset } }],
    });
    const result = invoke(cwd, 'run', '--plan', 'plan.json', '--strict-isolation', '--out', 'run');
    expect(result.data.code).toBe('hostIsolationConflict');
    expect(await fs.readdir(cwd)).toEqual(['external', 'plan.json']);
  },
);

it.skipIf(process.platform === 'win32')(
  'freezes configured targets and judges and regrades without local config',
  async () => {
    const cwd = await temp();
    const prefs = path.join(cwd, 'prefs.json');
    const pi = path.join(cwd, 'pi');
    await fs.copyFile('tests/fixtures/native.mjs', pi);
    await fs.chmod(pi, 0o755);
    await write(cwd, 'prefs.json', {
      schemaVersion: 'aw.eval-config.v1',
      targets: { main: { tiers: ['fast'], agent: { driver: 'pi', model: 'subject' }, materializationPlatform: 'generic' } },
      judges: {
        base: { driver: 'pi', model: 'frozen', label: 'label' },
        first: { driver: 'pi', model: 'override' },
      },
      defaultJudge: 'base',
    });
    await write(cwd, 'suite.json', {
      ...suiteDoc,
      cases: [
        {
          id: 'one',
          prompt: 'go',
          checks: [suiteDoc.cases[0].checks.at(-1), { id: 'ok', kind: 'tool-trace', mustCall: ['read'] }],
        },
      ],
    });
    await write(cwd, 'plan.json', { ...plan, variants: [{ id: 'none', subject: { kind: 'none' } }] });
    const run = (...args: string[]) => {
      const r = spawnSync(process.execPath, [bin, ...args, '--json'], {
        cwd,
        encoding: 'utf8',
        timeout: 20000,
        env: {
          HOME: cwd,
          USERPROFILE: cwd,
          PATH: cwd + path.delimiter + process.env.PATH,
          AW_SKILL_EVAL_CONFIG: prefs,
        },
      });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    const first = run(
      'run',
      '--plan',
      'plan.json',
      '--out',
      'run',
      '--target',
      'main',
      '--suite',
      'suite.json',
      '--judge',
      'first',
    );
    expect(first.trials[0].meta.status, JSON.stringify(first.trials[0].meta.diagnostics)).toBe('completed');
    expect(first.trials[0].checks).toContainEqual(expect.objectContaining({ id: 'judge', status: 'pass' }));
    const snapshot = JSON.parse(await fs.readFile(path.join(cwd, 'run/plan.snapshot.json'), 'utf8'));
    expect(snapshot.targets).toEqual([
      { id: 'main', materializationPlatform: 'generic', agent: { driver: 'pi', model: 'subject' } },
    ]);
    expect(snapshot.targetResolutionSource).toBe('cli-target');
    run('run', '--plan', 'plan.json', '--suite', 'suite.json', '--tier', 'fast', '--out', 'tier-run', '--judge', 'first');
    const tierPlan = JSON.parse(await fs.readFile(path.join(cwd, 'tier-run/plan.snapshot.json'), 'utf8'));
    expect(tierPlan).toMatchObject({ targetResolutionSource: 'cli-tier', resolvedTargetTier: 'fast' });
    expect(tierPlan.targets).toEqual(snapshot.targets);
    expect(snapshot.grader.defaultJudge).toEqual({ driver: 'pi', model: 'frozen' });
    expect(snapshot.grader.judgeOverride.model).toBe('override');
    const modelArgs = async () => JSON.parse(await fs.readFile(pi + '.request', 'utf8')).args;
    expect(await modelArgs()).toContain('override');
    const override = { driver: 'pi', model: 'override' };
    expect(first.judgeOverride).toEqual(override);
    expect(first.resolvedJudges).toEqual([{ source: 'cli', agent: override }]);
    expect(first.trials[0].checks.at(-1).resolvedJudge).toEqual(override);
    await write(cwd, 'prefs.json', { token: 'should-never-be-read' });
    const again = run('regrade', 'run', '--grade-id', 'again');
    expect(again).not.toHaveProperty('judgeOverride');
    expect(again.resolvedJudges).toEqual([{ source: 'config', agent: { driver: 'pi', model: 'frozen' } }]);
    expect(run('regrade', 'run', '--dry-run').judges[0].source).toBe('config');
    expect(await modelArgs()).toContain('frozen');
    const changed = run('regrade', 'run', '--judge', 'pi:explicit@low');
    const explicit = { driver: 'pi', model: 'explicit', effort: 'low' };
    expect(changed.judgeOverride).toEqual(explicit);
    expect(changed.resolvedJudges).toEqual([{ source: 'cli', agent: explicit }]);
    for (const grade of [first, again, changed]) {
      const file = path.join(cwd, 'run/grades', grade.gradeId, 'summary.json');
      const summary = JSON.parse(await fs.readFile(file, 'utf8'));
      expect(summary.judgeOverride).toEqual(grade.judgeOverride);
      expect(summary.resolvedJudges).toEqual(grade.resolvedJudges);
    }
    expect(await modelArgs()).toEqual(expect.arrayContaining(['explicit', '--thinking', 'low']));
  },
);

it('previews effective calls and side effects without creating output or executing commands', async () => {
  const cwd = await fixture();
  const c = suiteDoc.cases[0];
  await write(cwd, 'external/s.json', {
    ...suiteDoc,
    cases: [
      {
        ...c,
        workspace: { ...c.workspace, setupCommands: [`echo sk-canary12345 > "${path.join(cwd, 'marker')}"`] },
      },
    ],
  });
  const before = await fs.readdir(cwd);
  const result = invoke(cwd, 'run', '--plan', 'plan.json', '--dry-run', '--allow-unrestricted-judge');
  expect(result.exit, result.output).toBe(0);
  expect(result.data).toMatchObject({
    mode: 'run',
    selectedCaseCount: 1,
    applicableCellCount: 1,
    estimatedCalls: {
      subjectTrials: 2,
      maxSubjectTurns: 4,
      maxJudgeCalls: 2,
      maxEngineInvocations: 6,
      hasShortCircuitableRubrics: true,
    },
    sideEffects: {
      hasAnyExternalSideEffects: true,
      awMaterializeVariants: ['with'],
      acpCommands: [{ role: 'target' }, { role: 'judge' }],
      pathPrepend: [{ dirs: ['bin'] }],
    },
    canAutoAuthorizeForExplicitUserRequest: false,
  });
  expect(result.data.warnings.map((w: { code: string }) => w.code)).toEqual(
    expect.arrayContaining([
      'multiTurnCostUnboundedByTurnCount',
      'unrestrictedJudgeCredentialRisk',
      'hostSharedIsolation',
    ]),
  );
  expect(result.output).not.toContain('canary12345');
  expect(result.data.humanSummary).toContain('echo [REDACTED]');
  expect(result.data.humanSummary).toContain('凭据');
  expect(result.data.humanSummary).toContain('插件');
  expect(result.data.sideEffects.setupCommands[0].commands[0]).toContain('[REDACTED]');
  expect(await fs.readdir(cwd)).toEqual(before);
  const bad = invoke(cwd, 'run', '--plan', 'sk-canary12345', '--dry-run');
  expect(bad.exit).not.toBe(0);
  expect(bad.output).not.toContain('canary12345');
});

it('previews only aligned frozen trials and replayable commands during regrade', async () => {
  const cwd = await fixture();
  const c = { id: 'same', prompt: 'go', checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }] };
  await localRun(cwd, [c, { ...c, id: 'changed' }]);
  const checks = suiteDoc.cases[0].checks.slice(-3);
  await write(cwd, 'updated.json', {
    ...suiteDoc,
    cases: [
      { ...c, checks },
      { ...c, id: 'changed', prompt: 'other', checks },
      { ...c, id: 'new', checks },
    ],
  });
  const preview = (...args: string[]) =>
    invoke(cwd, 'regrade', 'run', '--suite', 'updated.json', '--dry-run', ...args);
  const result = preview();
  expect(result.exit, result.output).toBe(0);
  expect(result.data).toMatchObject({
    mode: 'regrade',
    completedFrozenTrials: 1,
    estimatedCalls: { subjectTrials: 0, maxEngineInvocations: 1, maxJudgeCalls: 1 },
    sideEffects: {
      commandChecks: [{ caseKey: 'demo::same', checkId: 'frozen', runOnFrozenSnapshot: true }],
      acpCommands: [{ role: 'judge' }],
    },
    warnings: expect.arrayContaining([
      expect.objectContaining({ code: 'caseExecutionModified', severity: 'blocking' }),
      expect.objectContaining({ code: 'missingFrozenTrial', severity: 'warn' }),
    ]),
  });
  expect(preview('--allow-partial').data.warnings).toContainEqual(
    expect.objectContaining({ code: 'caseExecutionModified', severity: 'warn' }),
  );
  expect(await fs.readdir(path.join(cwd, 'run/grades'))).toEqual(['v1']);
  await expect(fs.access(path.join(cwd, 'judge'))).rejects.toThrow();
});

it('scrubs command arguments, URL credentials and short tokens in successful CLI reports', async () => {
  const cwd = await temp();
  const command = ['tool', '--token', 'plain-canary', 'ssh://user:other-canary@host', 'sk-short'];
  await write(cwd, 'suite.json', {
    ...suiteDoc,
    cases: [
      {
        id: 'one',
        prompt: 'go',
        workspace: { files: { ghp_keyCanary: 'fixture' } },
        checks: [{ id: 'check', kind: 'command', command }],
      },
    ],
  });
  const result = invoke(cwd, 'cases', 'validate', 'suite.json');
  expect(result.exit).toBe(0);
  expect(result.output).not.toMatch(/plain-canary|other-canary|sk-short|keyCanary/);
  expect(result.data.cases[0].checks[0].command).toEqual([
    'tool',
    '--token',
    '[REDACTED]',
    'ssh://[REDACTED]@host',
    '[REDACTED]',
  ]);
});

it.skipIf(process.platform === 'win32').each([undefined, 'custom'])(
  'rejects a shared judge before probing the subject (%s)',
  async (acpPreset) => {
    const cwd = await fixture();
    const input = fixturePlan(cwd);
    const judge = { ...input.grader.defaultJudge, acpPreset };
    const target = { id: 't', materializationPlatform: 'generic', agent: { driver: 'pi' } };
    await write(cwd, 'plan.json', {
      ...plan,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [{ ...target, isolation: acpPreset ? 'strict' : 'default' }],
      grader: { defaultJudge: judge },
    });
    await write(cwd, 'cases.json', {
      ...suiteDoc,
      cases: [{ id: 'c', prompt: 'go', checks: [{ ...suiteDoc.cases[0].checks.at(-1), required: true }] }],
    });
    await fs.writeFile(path.join(cwd, 'pi'), '#!/bin/sh\n: > "' + path.join(cwd, 'started') + '"\nexit 7\n', {
      mode: 0o755,
    });
    const args = ['run', '--plan', 'plan.json', '--allow-unrestricted-judge'];
    if (!acpPreset) args.push('--strict-isolation');
    vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
    try {
      const preview = invoke(cwd, ...args, '--dry-run');
      expect(preview.exit, preview.output).toBe(0);
      expect.soft(preview.data.judges).toMatchObject([{ blocked: true, ref: 'demo::c/judge' }]);
      expect.soft(preview.data.warnings).toContainEqual(
        expect.objectContaining({
          scope: 'judge',
          code: 'hostSharedIsolation',
          severity: 'blocking',
        }),
      );
      const result = invoke(cwd, ...args, '--out', 'run');
      expect.soft(result).toMatchObject({ exit: 1, data: { code: 'hostIsolationConflict' } });
      expect(await fs.readdir(cwd)).toEqual(['cases.json', 'external', 'pi', 'plan.json']);
      expect(invoke(cwd, ...args, '--judge', 'pi:m', '--dry-run').data.judges).toMatchObject([
        { blocked: false },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it('ignores target skills from suites excluded by the case filter', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, '.agents/skills/unused'), { recursive: true });
  await fs.writeFile(path.join(cwd, '.agents/skills/unused/SKILL.md'), 'unused');
  const cases = [
    { id: 'one', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }] },
  ];
  await write(cwd, 'cases.json', { ...suiteDoc, cases });
  await write(cwd, 'other.json', { ...suiteDoc, suite: { id: 'other', targetSkill: 'unused' }, cases });
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'),
    suite: ['cases.json', 'other.json'],
    trials: 1,
    variants: [{ id: 'v', subject: { kind: 'none' } }],
    filter: { caseKeys: ['demo::one'] },
  });
  const args = ['run', '--plan', 'plan.json'];
  expect(invoke(cwd, ...args, '--dry-run').data.targets[0].isolation).toMatchObject({
    conflictingSkills: [],
    blocked: false,
  });
  expect(invoke(cwd, ...args, '--out', 'run').exit).toBe(0);
});

it('omits failed trials from regrade judge and command budgets', async () => {
  const cwd = await fixture();
  await write(cwd, 'cases.json', {
    ...suiteDoc,
    cases: [{ id: 'one', prompt: 'go', checks: suiteDoc.cases[0].checks.slice(-2) }],
  });
  await write(cwd, 'plan.json', {
    ...plan,
    targets: [
      {
        ...plan.targets[0],
        agent: { driver: 'acp', acpCommand: [process.execPath, '-e', 'process.exit(7)'] },
      },
    ],
    variants: [{ id: 'v', subject: { kind: 'none' } }],
  });
  const grade = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run');
  expect(grade.data.trials[0].meta.status).toBe('error');
  const preview = invoke(cwd, 'regrade', 'run', '--dry-run').data;
  expect(preview).toMatchObject({
    estimatedCalls: { maxJudgeCalls: 0 },
    sideEffects: { commandChecks: [] },
    judges: [],
  });
  expect(preview.blockingReasons).not.toContain('missingJudgeForRubric');
});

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

it('recovers only unconditional compound reads backed by the materialized SKILL.md', async () => {
  const cwd = await fixture();
  const header = '---\nname: demo\ndescription: demo\n---\n';
  const disk = header + 'real body\n'.repeat(30);
  const file = '.agents/skills/demo/SKILL.md';
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), disk);
  const read = 'cat ' + file;
  const calls = {
    full: { command: 'zsh -lc "' + read + '; false"', output: 'before\n' + disk.replaceAll('\n', '\r\n') },
    head: { command: 'bash -c "head -n 25 ' + file + '; false"', output: disk.slice(0, 200) },
    sed: { command: "sed -n '1,25p' " + file + '\nfalse', output: disk.slice(0, 220) },
    cmd: { command: 'cmd /c "type ' + file + ' & exit 1"', output: disk },
    ps: { command: 'powershell -Command "Get-Content ' + file + '; exit 1"', output: disk },
    single: { command: read, output: disk },
    and: { command: 'false && ' + read, output: disk },
    or: { command: 'true || ' + read, output: disk },
    exit: { command: "printf '" + header + "'; exit 1; " + read, output: disk },
    ret: { command: 'return; ' + read, output: disk },
    exec: { command: 'exec false; ' + read, output: disk },
    forged: { command: read + '; false', output: header + 'fake body'.repeat(40) },
    partial: { command: read + '; false', output: disk.slice(0, 220) },
    short: { command: 'head ' + file + '; false', output: disk.slice(0, 199) },
    missing: { command: read + '; false', output: disk + 'cat: ' + file + ': No such file or directory' },
    denied: { command: read + '; false', output: disk + 'cat: ' + file + ': Permission denied' },
    outside: { command: 'cat ../demo/SKILL.md; exit 1', output: disk },
  };
  const grade = await localRun(cwd, [{
    id: 'compound', prompt: JSON.stringify(calls),
    checks: [{ id: 'load', kind: 'trigger-loaded', skill: 'demo' }],
  }], { variants: [{ id: 'local', subject: { kind: 'skill-dirs', dirs: ['demo'] } }] }, 'compound');
  const log = await fs.readFile(path.join(cwd, 'run', grade.trials[0].trialPath!, 'trajectory.jsonl'), 'utf8');
  const events = log.trim().split('\n').map((line) => JSON.parse(line));
  expect(events.filter((e) => e.type === 'tool_result')).toHaveLength(Object.keys(calls).length);
  expect(events.flatMap((e, i) => e.type === 'skill_load' ? [events[i - 1].callId] : []))
    .toEqual(['full', 'head', 'sed', 'cmd', 'ps']);
  expect(grade.trials[0].status).toBe('passed');
});

import { buildHtmlReportModel, renderHtmlReport, terminalTable } from '../../src/index.js';

const rubric = { id: 'rubric', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] };

async function checkFailureReports(cwd: string, causes: string[]) {
  const root = path.join(cwd, 'run');
  const model = await buildHtmlReportModel(root);
  const grade = model.grades[0];
  for (const text of [JSON.stringify(grade), terminalTable(grade), renderHtmlReport(model)]) {
    expect(text).not.toMatch(/stderr-canary|rpc-canary|native-canary|literal-sensitive/);
    for (const cause of causes) expect(text.includes(cause), cause).toBe(true);
  }
}

it.skipIf(process.platform === 'win32')('reports scrubbed native judge failures through grade, terminal and HTML', async () => {
  const cwd = await fixture();
  const messages = {
    codex: [{ type: 'error', message: 'network down' }, { type: 'turn.failed', error: { message: 'no quota' } }],
    pi: [
      { type: 'error', error: 'bad request' },
      ...['error', 'aborted'].map((stopReason) => ({
        type: 'message_end', message: { role: 'assistant', content: [], stopReason, errorMessage: 'pi ' + stopReason },
      })),
    ],
    claude: [{ type: 'result', is_error: true, result: 'unavailable token=native-canary' }],
  };
  for (const [driver, events] of Object.entries(messages)) {
    const lines = events.map((e) => JSON.stringify(e)).join('\n');
    await fs.writeFile(path.join(cwd, driver), `#!/usr/bin/env node
process.stdin.resume();
console.log(${JSON.stringify(lines)});
console.error('backend failed token=stderr-canary');
process.exitCode = 9;
`, { mode: 0o755 });
  }
  vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(key, cwd);
  try {
    const checks = Object.keys(messages).map((driver) => ({ ...rubric, id: driver, judge: { driver } }));
    const grade = await localRun(cwd, [{ id: 'bad', prompt: 'go', checks }]);
    for (const check of grade.trials[0].checks) {
      expect(check).toMatchObject({ status: 'error', code: 'judgeFailed' });
      expect(check.diagnostic).toContain('backend failed');
      expect(check.diagnostic).toContain('9');
    }
    await checkFailureReports(cwd, ['network down', 'no quota', 'pi error', 'pi aborted', 'bad request', 'unavailable', '[REDACTED]']);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('reports scrubbed ACP failures from handshake through prompt and early exit', async () => {
  const cwd = await fixture();
  const methods = ['initialize', 'session/new', 'session/set_model', 'session/set_config_option', 'session/prompt'];
  const checks = [...methods, 'early-exit'].map((method, i) => ({
    ...rubric, id: 'judge' + i,
    judge: { driver: 'acp', model: 'new', acpCommand: [process.execPath, fake, method === 'early-exit' ? method : 'fail-' + method] },
  }));
  const grade = await localRun(cwd, [{ id: 'bad', prompt: 'go', checks }], { grader: { allowUnrestrictedJudge: true } });
  for (const [index, check] of grade.trials[0].checks.entries()) {
    expect(check).toMatchObject({ status: 'error', code: 'judgeFailed' });
    expect(check.diagnostic).toContain('provider refused');
    if (index < methods.length) {
      expect(check.diagnostic).toContain('RPC denied');
      expect(check.diagnostic).toContain(methods[index]);
    }
  }
  await checkFailureReports(cwd, ['RPC denied', 'provider refused', '[REDACTED]', ...methods]);
});

it('freezes only confirmed ACP models alongside requested model and effort', async () => {
  const cwd = await fixture();
  const modes = ['local', 'config_option', 'confirm-model', 'confirm-config_option'];
  const targets = modes.map((mode) => {
    const target = fixturePlan(cwd, mode).targets[0];
    return { ...target, id: mode, agent: { ...target.agent, model: 'wanted', effort: 'high' } };
  });
  const grade = await localRun(cwd, [{
    id: 'model', prompt: 'go', checks: [{ kind: 'file-diff-scope', id: 'clean', unchanged: true }],
  }], { targets });
  expect(grade.summary.passed).toBe(4);
  const metas = await Promise.all(grade.trials.map(async (trial) =>
    JSON.parse(await fs.readFile(path.join(cwd, 'run', trial.trialPath!, 'trial-meta.json'), 'utf8'))));
  expect(metas.map((m) => m.observedModel)).toEqual([null, null, 'reported', 'reported']);
  for (const meta of metas) expect(meta).toMatchObject({ requestedModel: 'wanted', requestedEffort: 'high' });
});

it('deduplicates projected judges by source and omits raw command arguments', async () => {
  const cwd = await fixture();
  const agent = { driver: 'acp', model: 'reviewer', acpCommand: [process.execPath, fake, 'judge'] };
  const checks = [
    rubric,
    { ...rubric, id: 'explicit', judge: agent },
    { ...rubric, id: 'unsafe', judge: { ...agent, extraArgs: ['private-canary'] } },
    { ...rubric, id: 'sensitive', judge: { ...agent, model: 'sk-sensitive', extraArgs: ['private-canary'] } },
  ];
  const grade = await localRun(cwd, [{ id: 'graded', prompt: 'go', checks }], {
    grader: { defaultJudge: agent, allowUnrestrictedJudge: true },
  });
  const projected = { driver: 'acp', acpPreset: 'custom', model: 'reviewer', customCommand: true };
  const hidden = { ...projected, model: '[REDACTED]' };
  expect(grade.resolvedJudges).toEqual([
    { source: 'plan', agent: projected }, { source: 'check', agent: projected }, { source: 'check', agent: hidden },
  ]);
  expect(grade.trials[0].checks.map((c) => c.resolvedJudge)).toEqual([projected, projected, projected, hidden]);
  const root = path.join(cwd, 'run');
  const again = await regrade(root, { judge: { ...agent, driver: 'acp' }, gradeId: 'again' });
  expect(again.judgeOverride).toEqual(projected);
  expect(again.resolvedJudges).toEqual([{ source: 'cli', agent: projected }]);
  for (const id of ['v1', 'again']) {
    for (const name of ['grade.json', 'summary.json']) {
      const raw = await fs.readFile(path.join(root, 'grades', id, name), 'utf8');
      expect(raw).not.toMatch(/private-canary|sk-sensitive|acp\.mjs|extraArgs|acpCommand/);
      expect(JSON.parse(raw).resolvedJudges).toEqual(id === 'v1' ? grade.resolvedJudges : again.resolvedJudges);
    }
  }
});

it.skipIf(process.platform === 'win32')('attributes native tail failures to the affected file only', async () => {
  const cwd = await fixture();
  await fs.copyFile('tests/fixtures/native.mjs', path.join(cwd, 'codex'));
  await fs.chmod(path.join(cwd, 'codex'), 0o755);
  await fs.mkdir(path.join(cwd, 'demo'));
  const disk = '---\nname: demo\ndescription: test\n---\nRead this.\n';
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), disk);
  vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('CODEX_HOME', cwd);
  try {
    const grade = await localRun(cwd, [{
      id: 'native', prompt: 'compound-tail',
      workspace: { files: { 'sample/SKILL.md': disk.replace('demo', 'sample') } },
      checks: [{ kind: 'trigger-loaded', id: 'read', expectedLoadedSkills: ['demo'] }],
    }], {
      targets: [{ ...plan.targets[0], agent: { driver: 'codex' } }],
      variants: [{ id: 'local', subject: { kind: 'skill-dirs', dirs: ['demo'] } }],
    });
    expect(grade.trials[0].meta?.status).toBe('completed');
    expect(grade.trials[0].checks[0].status).toBe('pass');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('uses the model confirmed when only the reasoning effort is changed', async () => {
  const cwd = await fixture();
  const targets = ['confirm-config_option', 'config_option'].map((mode) => {
    const target = fixturePlan(cwd, mode).targets[0];
    return { ...target, id: mode, agent: { ...target.agent, model: 'fake', effort: 'high' } };
  });
  const grade = await localRun(cwd, [{
    id: 'model', prompt: 'go', checks: [{ kind: 'file-diff-scope', id: 'clean', unchanged: true }],
  }], { targets });
  const metas = await Promise.all(grade.trials.map(async (trial) =>
    JSON.parse(await fs.readFile(path.join(cwd, 'run', trial.trialPath!, 'trial-meta.json'), 'utf8'))));
  expect(metas.map((m) => m.observedModel)).toEqual(['reported', 'fake']);
});

it('keeps command boundaries and only active variants on the authorization card', async () => {
  const cwd = await fixture();
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, 'local'), trials: 1,
    variants: ['active', 'idle'].map((id) => ({ id, subject: { kind: 'none' } })),
  });
  const preview = async (command: string) => {
    await write(cwd, 'external/s.json', { ...suiteDoc, cases: [{
      id: 'setup', prompt: 'go', applicableVariants: ['active'], workspace: { setupCommands: [command] },
      checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
    }] });
    return invoke(cwd, 'run', '--plan', 'plan.json', '--dry-run').data;
  };
  const first = await preview('echo init touch marker');
  const second = await preview('echo init\ntouch marker');
  expect(second.humanSummary).not.toBe(first.humanSummary);
  expect(second.humanSummary).toContain('echo init\\ntouch marker');
  expect(second.variants).toEqual([{ id: 'active' }]);
  expect(second.humanSummary).not.toContain('idle');
});

it('rejects HTML overwriting the explicit or default preset before starting a run', async () => {
  const cwd = await fixture();
  const config = path.join(cwd, 'aw-skill-eval', 'config.json');
  await fs.mkdir(path.dirname(config));
  const saved = '{"schemaVersion":"aw.eval-config.v1"}';
  await fs.writeFile(config, saved);
  await write(cwd, 'plan.json', { ...fixturePlan(cwd, 'local'), trials: 1,
    variants: [{ id: 'plain', subject: { kind: 'none' } }] });
  await write(cwd, 'external/s.json', { ...suiteDoc, cases: [{
    id: 'one', prompt: 'go', checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
  }] });
  const env = spawnSync(process.execPath, [bin, 'run', '--plan', 'plan.json', '--out', 'run',
    '--html', config, '--json'], {
    cwd, encoding: 'utf8', env: { ...process.env, HOME: cwd, XDG_CONFIG_HOME: cwd, AW_SKILL_EVAL_CONFIG: config },
  });
  expect(env.status).toBe(2);
  expect(JSON.parse(env.stdout).code).toBe('invalidArguments');
  expect(await fs.readFile(config, 'utf8')).toBe(saved);
  for (const flags of [['--config', config], []]) {
    const result = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run', '--html', './aw-skill-eval/config.json', ...flags);
    expect(result).toMatchObject({ exit: 2, data: { code: 'invalidArguments' } });
    expect(await fs.readFile(config, 'utf8')).toBe(saved);
    await expect(fs.stat(path.join(cwd, 'run'))).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it.skipIf(process.platform === 'win32')('bounds native judge diagnostics for early exits and split emoji', async () => {
  const cwd = await fixture();
  await fs.writeFile(path.join(cwd, 'codex'), `#!/bin/sh
echo "Auth expired token=stderr-canary ${'Z'.repeat(650)}" >&2
exit 1
`, { mode: 0o755 });
  await fs.writeFile(path.join(cwd, 'pi'), `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'error', error: 'x'.repeat(511) + '😀' })));
`, { mode: 0o755 });
  vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']) vi.stubEnv(key, cwd);
  try {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['f' + i, 'data']));
    const grade = await localRun(cwd, [{
      id: 'bad', prompt: 'go', workspace: { files },
      checks: [
        { ...rubric, id: 'auth', mode: 'readonly-agent', judge: { driver: 'codex' } },
        { ...rubric, id: 'emoji', judge: { driver: 'pi' } },
      ],
    }]);
    const [auth, emoji] = grade.trials[0].checks;
    expect(auth).toMatchObject({ status: 'error', code: 'judgeFailed' });
    expect(auth.diagnostic).toContain('Auth expired token=[REDACTED]');
    expect(auth.diagnostic).not.toMatch(/Invalid closed session|stderr-canary/);
    expect(auth.diagnostic!.length).toBeLessThanOrEqual(512);
    expect(emoji).toMatchObject({ code: 'judgeFailed', diagnostic: 'x'.repeat(511) });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('accepts --user-simulator only on run and requires confirmation below the automatic call limit', async () => {
  const cwd = await temp();
  await write(cwd, 'cases.json', {
    ...suiteDoc, cases: [{
      id: 'chat', prompt: 'go', checks: [{ id: 'x', kind: 'file-diff-scope', unchanged: true }],
      interaction: { mode: 'simulated-user', persona: 'owner', goal: 'choose', stopCondition: 'done', maxTurns: 3 },
    }],
  });
  await write(cwd, 'plan.json', {
    ...plan, targets: [{ ...plan.targets[0], agent: { driver: 'codex' } }],
    variants: [{ id: 'v', subject: { kind: 'none' } }], userSimulator: 'acp/opencode:unsafe',
  });
  const run = (...args: string[]) => invoke(cwd, 'run', '--plan', 'plan.json', '--no-config', ...args);
  const preview = run('--user-simulator', 'pi:operator', '--dry-run');
  expect(preview.exit, preview.output).toBe(0);
  expect(preview.data).toMatchObject({
    estimatedCalls: { maxSubjectTurns: 3, maxUserSimulatorCalls: 2, maxEngineInvocations: 5 },
    canAutoAuthorizeForExplicitUserRequest: false,
  });
  expect(preview.data.humanSummary).toMatch(/模拟用户.*operator.*2.*次/);
  expect(preview.data.humanSummary).toContain('含动态多轮须人工确认');
  expect(run('--user-simulator', 'unknown', '--out', 'out')).toMatchObject({ exit: 2, data: { code: 'unknownPreset' } });
  expect(run('--allow-unrestricted-judge', '--out', 'out')).toMatchObject({
    exit: 1, data: { code: 'simulatorSafetyInsufficient' },
  });
  expect(invoke(cwd, 'regrade', 'out', '--user-simulator', 'pi:operator').exit).toBe(2);
  await expect(fs.stat(path.join(cwd, 'out'))).rejects.toMatchObject({ code: 'ENOENT' });
});
