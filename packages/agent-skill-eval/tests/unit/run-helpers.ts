import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { afterEach } from 'vitest';
import { runPlan } from '../../src/index.js';

const roots: string[] = [];
export async function temp() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-')));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
export const bin = path.resolve('dist/bin.js');
export const plan = {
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
export const aw = path.resolve('../cli/dist/index.js');
const cwdRoot = path.resolve('../..');
export const fake = path.resolve('tests/fixtures/acp.mjs');
export function invoke(cwd: string, ...args: string[]) {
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
  if (args[0] === 'run' && !args.includes('--dry-run') && !args.includes('--no-pricing-fetch'))
    args.push('--no-pricing-fetch');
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
export const fixturePlan = (cwd: string, mode = 'trial') => ({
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
export const suiteDoc = {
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
export const write = (cwd: string, file: string, doc: unknown) =>
  fs.writeFile(path.join(cwd, file), JSON.stringify(doc));
export async function fixture() {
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
export async function localRun(cwd: string, cases: object[], overrides = {}, mode = 'local') {
  await write(cwd, 'external/s.json', { ...suiteDoc, cases });
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd, mode),
    trials: 1,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
    ...overrides,
  });
  return runPlan(path.join(cwd, 'plan.json'), path.join(cwd, 'run'), { noPricingFetch: true });
}
