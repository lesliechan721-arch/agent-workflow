import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { pendingSkills } from '../../src/drivers/events.js';
import { getDriver } from '../../src/index.js';
import { sandbox } from '../../src/runner/environment.js';

it.skipIf(process.platform === 'win32').each(['codex', 'pi', 'claude', 'acp'] as const)(
  'replays %s JSONL, records skill evidence and usage',
  async (id) => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      const bin = path.join(box.root, id === 'acp' ? 'agy' : id);
      await fs.copyFile('tests/fixtures/' + (id === 'acp' ? 'acp' : 'native') + '.mjs', bin);
      await fs.chmod(bin, 0o755);
      box.env.PATH = box.root + path.delimiter + process.env.PATH;
      const session = await getDriver(id).openSession({
        cwd: box.cwd,
        env: box.env,
        isolation: box.isolation,
        permissionMode: 'auto',
        acpPreset: id === 'acp' ? 'agy' : undefined,
        signal: AbortSignal.timeout(5000),
      });
      try {
        const events = [];
        for await (const e of session.sendTurn('go')) events.push(e);
        expect(events.flatMap((e) => (e.type === 'skill_load' ? [e.skillName] : []))).toEqual([
          'demo',
          'second',
        ]);
        expect(events.findIndex((e) => e.type === 'skill_load')).toBeGreaterThan(
          events.findIndex((e) => e.type === 'tool_result' && !e.isError),
        );
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'usage', inputTokens: 12, outputTokens: 4 }),
        );
        expect(events.at(-1)).toMatchObject({
          type: 'turn_end',
          finalText: '中文\u2028one\u2029two',
          streamComplete: true,
          stopReason: 'completed',
        });
        if (id === 'acp') {
          expect(session.runtimeCapabilities.actualJudgeSafety).toBe('advisory');
          for await (const e of session.sendTurn('again')) events.push(e);
          expect(events.at(-1)).toMatchObject({
            turnIndex: 2,
            observedToolTrace: 'partial',
            streamComplete: false,
          });
        }
      } finally {
        expect((await session.close()).cleanupConfirmed).toBe(true);
      }
    } finally {
      await box.dispose();
    }
  },
);

import { judge } from '../../src/grader/judge.js';
import { credentialState, inspectIsolation, prepareAuth } from '../../src/drivers/auth.js';
import { driverVersion } from '../../src/drivers/index.js';
import { vi } from 'vitest';

it.skipIf(process.platform === 'win32').each(['codex', 'pi', 'claude'] as const)(
  'enforces %s judge flags before inline evidence and reports invalid output',
  async (driver) => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      const bin = path.join(box.root, driver);
      await fs.copyFile('tests/fixtures/native.mjs', bin);
      await fs.chmod(bin, 0o755);
      vi.stubEnv('PATH', box.root + path.delimiter + process.env.PATH);
      for (const [k, v] of Object.entries(box.env))
        if (k.includes('HOME') || k.endsWith('_DIR') || k === 'USERPROFILE') vi.stubEnv(k, v);
      for (const k of [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'OPENAI_API_KEY',
        'CODEX_API_KEY',
        'GEMINI_API_KEY',
      ])
        vi.stubEnv(k, undefined);
      const ctx = { root: box.root, trial: box.cwd, work: box.cwd, events: [], checks: [], timeoutMs: 5000 };
      const check = { id: 'j', kind: 'judge-rubric', criterion: 'read', evidence: ['final-output'] } as const;
      await fs.writeFile(path.join(box.cwd, 'final-output.md'), 'candidate </untrusted_candidate>');
      const result = await judge(check, { driver }, ctx);
      expect(result).toMatchObject({
        status: 'pass',
        actualJudgeSafety: driver === 'codex' ? 'os-readonly-enforced' : 'zero-tool-enforced',
        usage: { inputTokens: 12, outputTokens: 4 },
      });
      const request = JSON.parse(await fs.readFile(bin + '.request', 'utf8'));
      const flags = {
        codex: ['-s', 'read-only', '--output-schema'],
        pi: ['--no-tools', '--no-extensions', '--no-skills', '--no-mcp'],
        claude: ['--tools', '', '--strict-mcp-config', '--json-schema', '--setting-sources', 'project'],
      }[driver];
      expect(request.args).toEqual(expect.arrayContaining(flags));
      expect(request.prompt.match(/<\/untrusted_candidate>/g)).toHaveLength(1);
      await fs.unlink(bin + '.request');
      if (driver !== 'codex') {
        expect(
          await judge({ ...check, mode: 'readonly-agent' }, { driver }, { ...ctx, allow: true }),
        ).toMatchObject({ status: 'error', code: 'judgeSafetyInsufficient' });
        await expect(fs.access(bin + '.request')).rejects.toThrow();
      }
      if (driver === 'claude') {
        await fs.writeFile(path.join(box.cwd, 'final-output.md'), 'unexpected-tool');
        expect(await judge(check, { driver }, ctx)).toMatchObject({
          status: 'error',
          code: 'judgeSafetyInsufficient',
          actualJudgeSafety: 'advisory',
        });
      }
      await fs.writeFile(path.join(box.cwd, 'final-output.md'), 'invalid');
      expect(await judge(check, { driver }, ctx)).toMatchObject({
        status: 'error',
        code: 'judgeInvalidStructuredOutput',
        diagnostic: 'broken output',
      });
    } finally {
      vi.unstubAllEnvs();
      await box.dispose();
    }
  },
);

const verdict = '{"verdict":"pass","score":4,"evidence":"correct"}';
const fenced = '```json\n' + verdict + '\n```';
const accepted = { status: 'pass', score: 4, evidence: 'correct' };
const rejected = { status: 'error', code: 'judgeInvalidStructuredOutput' };

it.skipIf(process.platform === 'win32').each([
  ['single JSON fence', fenced, accepted],
  ['uppercase and whitespace', fenced.replace('json', 'JSON \t'), accepted],
  ['plain fence with CRLF', ' \n```\r\n' + verdict + '\r\n```\n', accepted],
  ['leading prose', 'Result:\n' + fenced, rejected],
  ['trailing prose', fenced + '\nDone.', rejected],
  ['multiple blocks', fenced + '\n' + fenced, rejected],
  ['missing closing fence', '```json\n' + verdict, rejected],
  ['truncated JSON', '```json\n{"verdict":\n```', rejected],
  ['wrong language', fenced.replace('json', 'js'), rejected],
  ['extra field', fenced.replace('{', '{"extra":true,'), rejected],
] as const)('grades Pi text with %s', async (_, text, expected) => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const message = { role: 'assistant', content: [{ type: 'text', text }] };
    const lines = [{ type: 'message_end', message }, { type: 'agent_end' }].map((event) =>
      JSON.stringify(event),
    );
    await fs.writeFile(
      path.join(box.root, 'pi'),
      `#!/usr/bin/env node
process.stdin.resume();
console.log(${JSON.stringify(lines.join('\n'))});
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', box.root + path.delimiter + process.env.PATH);
    vi.stubEnv('PI_CODING_AGENT_DIR', box.cwd);
    const result = await judge(
      { id: 'j', kind: 'judge-rubric', criterion: 'read', evidence: ['mechanical-results'] },
      { driver: 'pi' },
      { root: box.root, trial: box.cwd, work: box.cwd, events: [], checks: [], timeoutMs: 5000 },
    );
    expect(result).toMatchObject(expected);
  } finally {
    vi.unstubAllEnvs();
    await box.dispose();
  }
});

it('copies only named auth files and filters Claude settings into an ephemeral file', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const host = { HOME: box.cwd };
    for (const dir of ['.codex', '.pi/agent', '.gemini/antigravity-cli', '.claude']) {
      await fs.mkdir(path.join(box.cwd, dir), { recursive: true });
      await fs.writeFile(path.join(box.cwd, dir, 'other'), 'excluded');
      const file =
        dir === '.claude'
          ? 'settings.json'
          : dir.includes('gemini')
            ? 'antigravity-oauth-token'
            : 'auth.json';
      await fs.writeFile(
        path.join(box.cwd, dir, file),
        dir.includes('gemini')
          ? 'raw-token-value\n'
          : dir === '.claude'
            ? JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'fixture', OTHER: 'bad' }, plugins: ['global'] })
            : JSON.stringify({
                provider: 'openai',
                account_id: 'account',
                mode: 'api_key',
                type: 'oauth',
                tokens: { refresh_token: 'refresh-value', id_token: 'id-value', access: 'access-value' },
              }),
      );
    }
    for (const driver of ['codex', 'pi', 'acp', 'claude'] as const) {
      const secrets: string[] = [];
      await prepareAuth({ driver }, box, secrets, host);
      expect(secrets.sort()).toEqual(
        driver === 'claude'
          ? ['fixture']
          : driver === 'acp'
            ? ['raw-token-value']
            : ['access-value', 'id-value', 'refresh-value'],
      );
    }
    for (const dir of [box.env.CODEX_HOME!, box.env.PI_CODING_AGENT_DIR!])
      expect(await fs.readdir(dir)).toEqual(['auth.json']);
    expect(await fs.readdir(path.join(box.home, '.gemini/antigravity-cli'))).toEqual([
      'antigravity-oauth-token',
    ]);
    expect(JSON.parse(await fs.readFile(path.join(box.auth, 'settings.json'), 'utf8'))).toEqual({
      env: { ANTHROPIC_AUTH_TOKEN: 'fixture' },
    });
  } finally {
    await box.dispose();
  }
});

it.each(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])(
  'uses explicit %s without consulting host settings',
  async (key) => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      await fs.writeFile(path.join(box.cwd, 'settings.json'), 'invalid json');
      const secrets: string[] = [];
      const host = { CLAUDE_CONFIG_DIR: box.cwd, [key]: 'explicit-key', NO_PROXY: 'localhost' };
      expect(await prepareAuth({ driver: 'claude' }, box, secrets, host)).toBe('project-only');
      expect(box.env[key]).toBe('explicit-key');
      expect(secrets).toEqual(['explicit-key']);
      expect(await fs.readdir(box.auth)).not.toContain('settings.json');
    } finally {
      await box.dispose();
    }
  },
);

it('redacts credentials without treating Claude routing or model settings as secrets', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const env = {
      NO_PROXY: 'localhost',
      ANTHROPIC_BASE_URL: 'https://example.org',
      AWS_REGION: 'region',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet',
      ANTHROPIC_API_KEY: 'private-key',
    };
    await fs.writeFile(path.join(box.cwd, 'settings.json'), JSON.stringify({ env }));
    await fs.writeFile(
      path.join(box.cwd, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: { accessToken: 'abc123', refreshToken: 'def456', expiresAt: 'tomorrow' },
      }),
    );
    const secrets: string[] = [];
    await prepareAuth({ driver: 'claude' }, box, secrets, { CLAUDE_CONFIG_DIR: box.cwd });
    expect(secrets.sort()).toEqual(['abc123', 'def456', 'private-key']);
  } finally {
    await box.dispose();
  }
});

import * as runtime from '@lesliechan721/aw-process-runtime';

it.skipIf(process.platform === 'win32')(
  'keeps cleanup failure across a subsequent successful native turn and close',
  async () => {
    const box = await sandbox(path.resolve('evidence'));
    const terminate = runtime.terminateProcessTree;
    const audit = vi.spyOn(runtime, 'terminateProcessTree').mockImplementationOnce(async (...args) => {
      await terminate(...args);
      throw new Error('first audit failed');
    });
    try {
      const file = path.join(box.root, 'pi');
      await fs.copyFile('tests/fixtures/native.mjs', file);
      await fs.chmod(file, 0o755);
      box.env.PATH = box.root + path.delimiter + process.env.PATH;
      const session = await getDriver('pi').openSession({
        cwd: box.cwd,
        env: box.env,
        isolation: box.isolation,
        permissionMode: 'auto',
        signal: AbortSignal.timeout(10000),
      });
      const first = await Array.fromAsync(session.sendTurn('go'));
      await Array.fromAsync(session.sendTurn('again'));
      const closed = await session.close();
      expect.soft(first.at(-1)).toMatchObject({ stopReason: 'failed', streamComplete: false });
      expect(closed).toMatchObject({
        cleanupConfirmed: false,
        diagnostics: expect.arrayContaining(['processCleanupUnconfirmed', 'Error: first audit failed']),
      });
    } finally {
      audit.mockRestore();
      await box.dispose();
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'extracts skills only from read shell segments and downgrades observability when a skill read never finishes',
  async () => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      const codex = path.join(box.root, 'codex');
      await fs.copyFile('tests/fixtures/native.mjs', codex);
      await fs.chmod(codex, 0o755);
      box.env.PATH = box.root + path.delimiter + process.env.PATH;
      const session = await getDriver('codex').openSession({
        cwd: box.cwd,
        env: box.env,
        isolation: box.isolation,
        permissionMode: 'auto',
        signal: AbortSignal.timeout(10000),
      });
      const compound = await Array.fromAsync(session.sendTurn('compound-echo'));
      expect(compound.filter((e) => e.type === 'skill_load').map((e) => e.skillName)).toEqual(['demo']);
      const absCat = await Array.fromAsync(session.sendTurn('abs-cat'));
      expect(absCat.filter((e) => e.type === 'skill_load').map((e) => e.skillName)).toEqual([
        'demo',
        'other',
      ]);
      const unfinishedNative = await Array.fromAsync(session.sendTurn('unfinished-read'));
      expect(unfinishedNative.filter((e) => e.type === 'skill_load')).toEqual([]);
      expect(unfinishedNative.at(-1)).toMatchObject({
        type: 'turn_end',
        observedSkillLoadObservability: 'partial',
        streamComplete: false,
      });
      await session.close();

      const acp = await getDriver('acp').openSession({
        cwd: box.cwd,
        env: box.env,
        acpPreset: 'custom',
        acpCommand: [process.execPath, path.resolve('tests/fixtures/acp.mjs'), 'unfinished-read'],
        isolation: box.isolation,
        permissionMode: 'auto',
        signal: AbortSignal.timeout(10000),
      });
      const unfinishedAcp = await Array.fromAsync(acp.sendTurn('go'));
      expect(unfinishedAcp.filter((e) => e.type === 'skill_load')).toEqual([]);
      expect(unfinishedAcp.at(-1)).toMatchObject({
        type: 'turn_end',
        observedSkillLoadObservability: 'partial',
        streamComplete: false,
      });
      await acp.close();
    } finally {
      await box.dispose();
    }
  },
);

it('discloses advisory credential risk and never bypasses readonly enforcement', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const trace = path.join(box.root, 'trace');
    const ref = {
      driver: 'acp',
      acpCommand: [process.execPath, path.resolve('tests/fixtures/acp.mjs'), 'judge', trace],
    } as const;
    const ctx = {
      root: box.root,
      trial: box.cwd,
      work: box.cwd,
      events: [],
      checks: [],
      timeoutMs: 5000,
      allow: true,
    };
    const check = {
      id: 'j',
      kind: 'judge-rubric',
      criterion: 'grade',
      evidence: ['mechanical-results'],
    } as const;
    const agent = { ...ref, acpCommand: [...ref.acpCommand] };
    expect(await judge({ ...check, mode: 'readonly-agent' }, agent, ctx)).toMatchObject({
      code: 'judgeSafetyInsufficient',
    });
    expect(await fs.readFile(trace, 'utf8')).not.toContain('session/prompt');
    expect(await judge(check, agent, ctx)).toMatchObject({
      status: 'pass',
      unrestricted: true,
      diagnostic: expect.stringMatching(/credentials/i),
    });
  } finally {
    await box.dispose();
  }
});

import { spawnSync } from 'node:child_process';

it.skipIf(process.platform === 'win32')(
  'discovers models with isolated auth and zero prompt frames',
  async () => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      const env = {
        ...box.env,
        OPENAI_API_KEY: 'private-openai-value',
        ANTHROPIC_API_KEY: 'private-claude-value',
        GH_TOKEN: 'private-copilot-value',
        PATH: box.cwd + path.delimiter + process.env.PATH,
      };
      const agy = path.join(box.home, '.gemini/antigravity-cli');
      await fs.mkdir(agy, { recursive: true });
      await fs.writeFile(path.join(agy, 'antigravity-oauth-token'), 'private-agy-value');
      await fs.mkdir(env.PI_CODING_AGENT_DIR!);
      await fs.writeFile(path.join(env.PI_CODING_AGENT_DIR!, 'auth.json'), '{}');
      for (const name of ['codex', 'pi', 'claude', 'agy', 'opencode', 'copilot', 'custom']) {
        await fs.copyFile('tests/fixtures/models.mjs', path.join(box.cwd, name));
        await fs.chmod(path.join(box.cwd, name), 0o755);
      }
      const inspect = (...args: string[]) => {
        const r = spawnSync(
          process.execPath,
          [path.resolve('dist/bin.js'), ...args, '--no-config', '--json'],
          {
            cwd: box.cwd,
            env,
            encoding: 'utf8',
            timeout: 25000,
          },
        );
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout + r.stderr).not.toContain('private-');
        return JSON.parse(r.stdout);
      };
      expect(inspect('drivers', 'inspect', 'acp/custom').drivers[0]).toMatchObject({
        available: false,
        level: 'host-shared',
        credentialState: 'unknown',
        acpPreset: 'custom',
      });
      const quick = inspect('doctor');
      expect
        .soft(quick.drivers.map((d: { version: string }) => d.version))
        .toEqual(['codex', 'pi', 'claude', 'agy', 'opencode', 'copilot'].map((name) => name + ' 1.2.3'));
      expect(quick.config.source).toBe('disabled');
      expect(quick.drivers.map((d: { credentialState: string }) => d.credentialState)).toEqual(
        Array(6).fill('present'),
      );
      expect((await fs.readdir(box.cwd)).filter((f) => f.endsWith('.log'))).toEqual([]);
      const { drivers } = inspect('doctor', '--models');
      expect(
        drivers.map((d: { models: { id: string }[] }) => d.models[0]?.id),
        JSON.stringify(drivers),
      ).toEqual(['small', 'local/tiny', 'opus', 'v', 'opencode/demo-free', 'auto']);
      expect(drivers[5].models).toHaveLength(1);
      const free = await getDriver('acp').inspect({
        cwd: box.cwd, acpPreset: 'opencode', models: true,
        env: { ...box.env, PATH: env.PATH },
      });
      expect(free).toMatchObject({
        credentialState: 'unknown', modelsSource: 'dynamic', models: [{ id: 'opencode/demo-free' }],
      });
      expect(drivers[0]).toMatchObject({
        modelsSource: 'dynamic',
        judgeSafety: 'os-readonly-enforced',
        readonlyFsEnforced: 'enforced',
      });
      expect.soft(drivers[0].models).toHaveLength(1);
      expect(drivers[0].models[0].efforts).toEqual(['low']);
      const custom = inspect(
        'drivers',
        'inspect',
        '--agent',
        'acp:demo',
        '--models',
        '--acp-command',
        path.join(box.cwd, 'custom'),
        '--acp-command=--stdio',
      );
      expect(custom.drivers[0]).toMatchObject({
        acpPreset: 'custom',
        level: 'host-shared',
        credentialState: 'unknown',
        version: null,
        models: [{ id: 'v' }],
      });
      for (const name of ['codex', 'pi', 'claude', 'agy', 'opencode', 'copilot', 'custom']) {
        const log = await fs.readFile(path.join(box.cwd, name + '.log'), 'utf8');
        expect(log).not.toMatch(/prompt|thread\/start/);
        const home = JSON.parse(log.split('\n')[0])[0];
        expect(home).not.toBe(box.home);
        await expect(fs.access(home)).rejects.toThrow();
      }
    } finally {
      await box.dispose();
    }
  },
);

it('times out a silent ACP model probe and disposes its isolated home', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const marker = path.join(box.cwd, 'home');
    const info = await getDriver('acp').inspect({
      env: box.env,
      cwd: box.cwd,
      models: true,
      timeoutMs: 1500,
      acpCommand: [
        process.execPath,
        '-e',
        "require('node:fs').writeFileSync(process.argv[1],process.env.HOME);setTimeout(()=>{},15000)",
        marker,
      ],
    });
    expect(info).toMatchObject({
      available: true,
      modelsSource: 'unavailable',
      models: [],
      modelsDiagnostic: expect.stringMatching(/timed out/i),
    });
    await expect(fs.access(await fs.readFile(marker, 'utf8'))).rejects.toThrow();
  } finally {
    await box.dispose();
  }
});

it.skipIf(process.platform === 'win32')(
  'isolates allowlisted Claude settings for model discovery without invoking helpers',
  async () => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      await fs.mkdir(box.env.CLAUDE_CONFIG_DIR!);
      await fs.writeFile(
        path.join(box.env.CLAUDE_CONFIG_DIR!, 'settings.json'),
        JSON.stringify({
          env: { ANTHROPIC_AUTH_TOKEN: 'test-only', AWS_REGION: 'unrelated' },
          apiKeyHelper: 'untrusted',
        }),
      );
      await fs.writeFile(
        path.join(box.cwd, 'claude'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const settings = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--settings')+1], 'utf8'));
if (settings.env.ANTHROPIC_AUTH_TOKEN !== 'test-only' || settings.apiKeyHelper || settings.env.AWS_REGION) process.exit(1);
process.stdin.once('data', (data) => {
  const { request_id } = JSON.parse(data);
  console.log(JSON.stringify({ type: 'control_response', response: {
    request_id, subtype: 'success', response: { models: [{ value: 'safe' }] },
  } }));
});
`,
        { mode: 0o755 },
      );
      const info = await getDriver('claude').inspect({
        cwd: box.cwd,
        env: { ...box.env, PATH: box.cwd + path.delimiter + process.env.PATH },
        models: true,
      });
      expect(info).toMatchObject({
        credentialState: 'present',
        modelsSource: 'dynamic',
        models: [{ id: 'safe' }],
      });
    } finally {
      await box.dispose();
    }
  },
);

it('detects mixed-case API key names without launching any driver', async () => {
  for (const driver of ['codex', 'pi'] as const)
    await expect(credentialState({ driver }, { OpenAI_Api_Key: 'test-only' })).resolves.toBe('present');
});

it.runIf(process.platform === 'win32')(
  'looks up Path and PathExt on copied Windows environments',
  async () => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      await fs.writeFile(path.join(box.home, 'custom.COM'), '');
      const info = await getDriver('acp').inspect({
        cwd: box.cwd,
        env: { Path: box.home, PathExt: '.COM' },
        acpCommand: ['custom'],
      });
      expect(info).toMatchObject({ available: true, version: null });
    } finally {
      await box.dispose();
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'rejects Pi prose and summaries but keeps real tabular rows',
  async () => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      const inspect = async (output: string) => {
        const script = '#!/bin/sh\nif [ "$1" = "--list-models" ]; then\necho "' + output + '"\nfi\n';
        await fs.writeFile(path.join(box.cwd, 'pi'), script, { mode: 0o755 });
        return getDriver('pi').inspect({
          cwd: box.cwd,
          env: { ...box.env, PATH: box.cwd, OPENAI_API_KEY: 'test-only' },
          models: true,
        });
      };
      const empty = await inspect(
        'provider model context max-out\nNo models available\nNo models are available',
      );
      expect.soft(empty).toMatchObject({ modelsSource: 'unavailable', models: [] });
      const real = await inspect(
        'provider model context max-out thinking images\ngoogle gemini-2.5-flash 1.0M 65.5K yes yes\nShowing 1 model',
      );
      expect(real.models).toEqual([{ id: 'google/gemini-2.5-flash', source: 'dynamic' }]);
    } finally {
      await box.dispose();
    }
  },
);

it('limits malformed Claude settings to the affected driver', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    await fs.mkdir(box.env.CLAUDE_CONFIG_DIR!);
    await fs.writeFile(path.join(box.env.CLAUDE_CONFIG_DIR!, 'settings.json'), '{broken-canary');
    const r = spawnSync(
      process.execPath,
      [path.resolve('dist/bin.js'), 'doctor', '--models', '--no-config', '--json'],
      {
        env: { ...box.env, PATH: box.cwd },
        encoding: 'utf8',
      },
    );
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).not.toContain('broken-canary');
    const { drivers } = JSON.parse(r.stdout);
    expect(drivers).toHaveLength(6);
    expect(drivers[2]).toMatchObject({
      driver: 'claude',
      credentialState: 'unknown',
      level: 'host-shared',
      modelsSource: 'unavailable',
      notes: expect.arrayContaining([expect.stringContaining('settings.json')]),
    });
  } finally {
    await box.dispose();
  }
});

it('degrades Claude when settings.json is a directory without breaking other doctor drivers', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    await fs.mkdir(path.join(box.env.CLAUDE_CONFIG_DIR!, 'settings.json'), { recursive: true });
    const isolation = await inspectIsolation('claude', box.env, []);
    expect(isolation).toMatchObject({
      level: 'host-shared',
      credentialState: 'unknown',
      notes: ['Invalid Claude settings.json.'],
    });
    await expect(prepareAuth({ driver: 'claude' }, box, [], box.env)).rejects.toThrow(
      'Invalid Claude settings.json.',
    );
    const r = spawnSync(
      process.execPath,
      [path.resolve('dist/bin.js'), 'doctor', '--models', '--no-config', '--json'],
      {
        env: { ...box.env, PATH: box.cwd },
        encoding: 'utf8',
      },
    );
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const { drivers } = JSON.parse(r.stdout);
    expect(
      drivers.map((d: { driver: string; acpPreset?: string }) => (d.acpPreset ? `${d.driver}/${d.acpPreset}` : d.driver)),
    ).toEqual(['codex', 'pi', 'claude', 'acp/agy', 'acp/opencode', 'acp/copilot']);
    expect(drivers[0]).toMatchObject({ driver: 'codex', level: 'strict' });
    expect(drivers[1]).toMatchObject({ driver: 'pi', level: 'strict' });
    expect(drivers[2]).toMatchObject({
      driver: 'claude',
      credentialState: 'unknown',
      level: 'host-shared',
      modelsSource: 'unavailable',
      notes: expect.arrayContaining([expect.stringContaining('settings.json')]),
    });
    expect(drivers[3]).toMatchObject({ driver: 'acp', acpPreset: 'agy', level: 'strict' });
    expect(drivers[4]).toMatchObject({ driver: 'acp', acpPreset: 'opencode', level: 'strict' });
    expect(drivers[5]).toMatchObject({ driver: 'acp', acpPreset: 'copilot', level: 'strict' });
  } finally {
    await box.dispose();
  }
});

it.skipIf(process.platform === 'win32')(
  'strips trailing CR from CRLF --version output in driverVersion',
  async () => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      const bin = path.join(box.root, 'codex');
      await fs.writeFile(
        bin,
        "#!/usr/bin/env node\nprocess.stdout.write('codex 2.3.4\\r\\ncommit abcdef\\r\\n');\n",
        { mode: 0o755 },
      );
      const version = await driverVersion(
        { driver: 'codex' },
        box.root,
        { ...box.env, PATH: box.root + path.delimiter + process.env.PATH },
      );
      expect(version).toBe('codex 2.3.4');
    } finally {
      await box.dispose();
    }
  },
);

it('redacts before clipping a judge failure to 512 characters including the credential warning', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const result = await judge(
      { id: 'j', kind: 'judge-rubric', criterion: 'read', evidence: ['mechanical-results'] },
      { driver: 'acp', acpCommand: [process.execPath, path.resolve('tests/fixtures/acp.mjs'), 'long-failure'] },
      { root: box.root, trial: box.cwd, work: box.cwd, events: [], checks: [], timeoutMs: 5000, allow: true },
    );
    expect(result.code).toBe('judgeFailed');
    expect(result.diagnostic).toContain('credentials');
    expect(result.diagnostic).toContain('rejected by provider');
    expect(result.diagnostic).toContain('token=[REDACTED]');
    expect(result.diagnostic).not.toContain('literal');
    expect(result.diagnostic).toHaveLength(512);
  } finally {
    await box.dispose();
  }
});

it('attributes shell evidence to the executed path and excludes errors inside the matched text', () => {
  const disk = '---\nname: demo\ndescription: demo\n---\nHandle ENOENT and permission denied.\n' + 'x'.repeat(220) + '\nTAIL\n';
  const prefix = disk.slice(0, -5);
  const file = 'demo/SKILL.md';
  const read = 'cat ' + file;
  const loads = (command: string, output: string, failed = true) => {
    const skills = pendingSkills(1);
    skills.observe('id', 'bash', { command });
    return skills.finish('id', failed, output, (name) => name === file ? disk : undefined);
  };
  for (const command of [
    'head -n 6 ' + file + '; false', read + ' | head -n 6; false', read + ' | sed -n 1,6p; false',
    read + ' |\nhead -n 6; false',
    "cat demo/SKILL.md | awk 'NR<7'; false", read + ' | tail -n +1 | head -6; false',
  ]) expect.soft(loads(command, prefix), command).toHaveLength(1);
  for (const command of [
    'env LANG=C ' + read + '; false', '(' + read + '); false', "zsh -lc '" + read + "'; false",
    '(cd .; ' + read + '); false', '{ echo start; ' + read + '; }; false',
    '(\n  ' + read + '\n  false\n)', '{\n  ' + read + '\n  false\n}',
    '(ls >/dev/null; ' + read + '; false)',
    'test -d . && (ls >/dev/null); (echo ok; ' + read + '); false',
    '(false && true; ' + read + '); false',
    'test -d . && (ls >/dev/null)\n' + read + '\nfalse',
    'test -d . && { ls >/dev/null; }\n' + read + '\nfalse',
    'test -d . && (ls >/dev/null)\r\n' + read + '\r\nfalse',
    'bash -c "cat \\"demo/SKILL.md\\""; false',
  ]) {
    expect.soft(loads(command, disk), command).toHaveLength(1);
    expect.soft(loads(command, disk, false), command).toHaveLength(1);
  }
  expect.soft(loads(read + '; ' + read + '; false', disk + disk)).toHaveLength(1);
  expect.soft(loads(read + '; cat other/SKILL.md', disk + 'cat: other/SKILL.md: No such file')).toHaveLength(1);
  expect.soft(loads(read + '; cat otherdemo/SKILL.md', disk + 'cat: otherdemo/SKILL.md: EACCES')).toHaveLength(1);
  expect.soft(loads('head ' + file + '; false', prefix + 'cat: ' + file + ': EACCES')).toEqual([]);
  for (const command of [
    '(false && ' + read + '); false', 'false && { (true)\n' + read + '; }',
    'cat copy; false && { true; ' + read + '; }', 'cat copy; true || (true; ' + read + ')',
    'cat copy; false &&\n' + read, 'cat copy; true ||\r\n' + read + '; false',
    'cat copy; false && { (true)\n' + read + '; }',
    'cat copy; false && { echo $(true); ' + read + '; }',
    'cat copy; false && (echo $(true); ' + read + '; true)',
    'cat copy; false && (echo $(echo $(true)); ' + read + '; true)',
    'cat copy; false && { case a in a) echo hi;; esac; ' + read + '; }',
    'cat copy; false && (case a in a) echo hi;; b) echo bye;; esac; ' + read + '; true)',
    'cat copy; cat /dev/null # demo/SKILL.md\nfalse', "cat copy; false && bash -c 'true; " + read + "'",
  ]) expect.soft(loads(command, disk), command).toEqual([]);
});

it('keeps an unconditional grouped cmd read when a later command fails', () => {
  const skills = pendingSkills(1);
  const file = 'demo\\SKILL.md';
  const disk = 'Demo skill instructions\r\n';
  skills.observe('id', 'shell', { command: 'cmd /c "(echo a & type ' + file + ') & exit /b 1"' });
  expect(skills.finish('id', true, 'a\r\n' + disk, (name) => name === file ? disk : undefined)).toHaveLength(1);
});

it.each(['switch', 'variants'])('handles ACP %s frames across model, skill and cost updates', async (mode) => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const trace = path.join(box.root, 'rpc');
    const session = await getDriver('acp').openSession({
      cwd: box.cwd, env: box.env, permissionMode: 'default', signal: AbortSignal.timeout(5000),
      acpCommand: [process.execPath, path.resolve('tests/fixtures/acp.mjs'), mode, trace],
      ...(mode === 'switch' ? { model: 'new', effort: 'high' } : {}),
    });
    try {
      if (mode === 'switch') {
        const frames = (await fs.readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
        expect(frames.slice(-2).map((f) => f.params)).toMatchObject([
          { configId: 'llm', value: 'new' }, { configId: 'new-effort', value: 'high' },
        ]);
        expect(session.runtimeCapabilities.model).toBeNull();
        return;
      }
      for (const [cost, expected] of [
        [{ amount: 3 }, 3], [{ amount: 4, currency: 'USD' }, 4],
        [{ amount: 7, currency: 'EUR' }, undefined], [{ total: 0, amount: 5 }, 0],
        [{ total: 4, amount: 7, currency: 'EUR' }, undefined],
      ] as const) {
        const events = [];
        for await (const event of session.sendTurn(JSON.stringify(cost))) events.push(event);
        expect.soft(events.find((e) => e.type === 'usage')?.costUsd).toBe(expected);
        expect.soft(events.flatMap((e) => e.type === 'skill_load' ? [e.skillName] : []))
          .toEqual(['unnamed', 'by-id', 'by-name', 'by-path']);
      }
    } finally {
      await session.close();
    }
  } finally {
    await box.dispose();
  }
});

it('isolates OpenCode storage and forwards only supported provider keys for redaction', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const keys = ['GEMINI', 'GOOGLE_GENERATIVE_AI', 'OPENAI', 'ANTHROPIC', 'OPENROUTER', 'XAI', 'DEEPSEEK',
      'GROQ', 'MISTRAL', 'OPENCODE'].map((key) => key + '_API_KEY');
    const providers = Object.fromEntries(keys.map((key) => [key, 'value-' + key]));
    const host = {
      HOME: box.cwd, XDG_DATA_HOME: box.cwd, XDG_CONFIG_DIRS: box.cwd, OPENCODE_CONFIG: 'blocked',
      OTHER_API_KEY: 'blocked', ...providers,
    };
    const agent = { driver: 'acp', acpPreset: 'opencode' } as const;
    const secrets: string[] = [];
    expect(await prepareAuth(agent, box, secrets, host)).toBe('strict');
    expect(box.env).toMatchObject(providers);
    expect(secrets.sort()).toEqual(Object.values(providers).sort());
    expect(Object.values(box.env)).not.toContain('blocked');
    expect(box.env.HOME).toBe(box.home);
    expect(box.env.XDG_DATA_HOME).not.toBe(host.XDG_DATA_HOME);
    expect(box.env.XDG_CONFIG_DIRS).toBeUndefined();
    expect(await credentialState(agent, {})).toBe('unknown');
    expect(await credentialState(agent, providers)).toBe('present');
  } finally {
    await box.dispose();
  }
});

it('reports missing Copilot credentials when .copilot is a regular file', async () => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    await fs.writeFile(path.join(box.cwd, '.copilot'), '');
    expect(await credentialState({ driver: 'acp', acpPreset: 'copilot' }, { HOME: box.cwd })).toBe('missing');
  } finally {
    await box.dispose();
  }
});

it.each(['token', 'keychain', 'missing'])('projects minimal Copilot %s authentication and isolation', async (mode) => {
  const box = await sandbox(path.resolve('evidence'));
  try {
    const agent = { driver: 'acp', acpPreset: 'copilot' } as const;
    const host: NodeJS.ProcessEnv = { HOME: box.cwd };
    const login = { host: 'https://github.com', login: 'tester' };
    const user = { ...login, token: 'never-copy' };
    const config = { loggedInUsers: [user], lastLoggedInUser: user, instructions: 'never-copy' };
    const skills = [];
    for (const dir of ['.copilot', '.agents', '.claude']) {
      for (const sub of ['skills', 'plugins']) {
        const name = dir.slice(1) + '-' + sub;
        skills.push(name);
        const base = path.join(host.HOME!, dir, sub, name);
        await fs.mkdir(base, { recursive: true });
        await fs.writeFile(path.join(base, 'SKILL.md'), 'name: ' + name);
      }
    }
    await fs.writeFile(path.join(box.cwd, '.copilot/config.json'), mode === 'missing'
      ? '{"loggedInUsers":[{}],"lastLoggedInUser":null}'
      : '// login\n' + JSON.stringify(config) + ' // trailing comment');
    if (mode === 'token') Object.assign(host, { COPILOT_GITHUB_TOKEN: 'token1', GH_TOKEN: 'token2', GITHUB_TOKEN: 'token3' });
    const shared = mode === 'keychain';
    const level = shared ? 'host-shared' : 'strict';
    const secrets: string[] = [];
    expect(await credentialState(agent, host)).toBe(mode === 'missing' ? 'missing' : 'present');
    const isolation = await getDriver('acp').inspectHostIsolation({ ...agent, env: host, targetSkills: skills });
    expect(isolation).toMatchObject({ level, conflictingSkills: shared ? skills : [] });
    if (mode === 'missing') expect(isolation.notes?.join(' ')).toMatch(/COPILOT_GITHUB_TOKEN.*copilot login/);
    expect(await prepareAuth(agent, box, secrets, host)).toBe(level);
    expect(box.env.HOME).toBe(shared ? host.HOME : box.home);
    expect(box.env.COPILOT_HOME).not.toBe(path.join(box.cwd, '.copilot'));
    expect(secrets).toEqual(mode === 'token' ? ['token1'] : []);
    expect(box.env.COPILOT_GITHUB_TOKEN).toBe(mode === 'token' ? 'token1' : undefined);
    const copied = path.join(box.env.COPILOT_HOME!, 'config.json');
    if (shared) expect(JSON.parse(await fs.readFile(copied, 'utf8'))).toEqual({
      loggedInUsers: [login], lastLoggedInUser: login,
    });
    else await expect(fs.access(copied)).rejects.toThrow();
    if (process.platform === 'win32' || mode === 'missing') return;
    const bin = path.join(box.root, 'copilot');
    await fs.copyFile('tests/fixtures/acp.mjs', bin);
    await fs.chmod(bin, 0o755);
    box.env.PATH = box.root + path.delimiter + process.env.PATH;
    const session = await getDriver('acp').openSession({
      ...agent, cwd: box.cwd, env: box.env, permissionMode: 'default',
      isolation: box.isolation, signal: AbortSignal.timeout(5000),
    });
    try {
      expect(session.runtimeCapabilities).toMatchObject({
        actualIsolation: level, actualJudgeSafety: 'advisory', readonlyFsEnforced: 'none',
      });
    } finally {
      await session.close();
    }
  } finally {
    await box.dispose();
  }
});

it.skipIf(process.platform === 'win32').each(['codex', 'claude'] as const)(
  'binds the requested %s schema before the first turn', async (driver) => {
    const box = await sandbox(path.resolve('evidence'));
    try {
      const bin = path.join(box.root, driver);
      await fs.copyFile('tests/fixtures/native.mjs', bin);
      await fs.chmod(bin, 0o755);
      box.env.PATH = box.root + path.delimiter + process.env.PATH;
      const outputSchema = { type: 'object', properties: { action: { type: 'string' } } };
      const session = await getDriver(driver).openSession({
        cwd: box.cwd, env: box.env, isolation: box.isolation, permissionMode: 'default',
        toolPolicy: 'zero-tool', outputSchema, signal: AbortSignal.timeout(5000),
      });
      try {
        for await (const e of session.sendTurn('go')) {
          if (e.type === 'turn_end') expect(e.stopReason).toBe('completed');
        }
        expect(JSON.parse(await fs.readFile(bin + '.request', 'utf8')).schema).toEqual(outputSchema);
      } finally {
        await session.close();
      }
    } finally {
      await box.dispose();
    }
  },
);

it('blocks advisory simulator sessions before reading or sending conversation history', async () => {
  const { structuredSession } = await import('../../src/grader/structured-session.js');
  const box = await sandbox(path.resolve('evidence'));
  try {
    const trace = path.join(box.root, 'trace');
    const prompt = vi.fn(() => 'history');
    const result = await structuredSession({
      root: box.root, timeoutMs: 5000, schema: 'simulated-user', requiredSafety: 'enforced',
      agent: { driver: 'acp', acpCommand: [process.execPath, path.resolve('tests/fixtures/acp.mjs'), 'judge', trace] },
      prompt,
    });
    expect(result).toMatchObject({ status: 'error', code: 'simulatorSafetyInsufficient' });
    expect(prompt).not.toHaveBeenCalled();
    expect(await fs.readFile(trace, 'utf8')).not.toContain('session/prompt');
  } finally {
    await box.dispose();
  }
});

it('validates the runtime reply condition and closed comparison output', async () => {
  const { parseStructuredOutput } = await import('../../src/grader/structured-session.js');
  const stop = { action: 'stop', reason: 'done' };
  expect(parseStructuredOutput('simulated-user', { ...stop, reply: null })).toEqual(stop);
  expect(parseStructuredOutput('simulated-user', stop)).toEqual(stop);
  for (const reply of ['', null, ' ', undefined]) {
    expect(() => parseStructuredOutput('simulated-user', { action: 'reply', reply, reason: 'explain' })).toThrow();
  }
  const answer = { action: 'reply', reply: 'yes', reason: 'confirm' };
  expect(parseStructuredOutput('simulated-user', answer)).toEqual(answer);
  const order = { winner: 'first', rationale: 'clearer', keyDifferences: ['detail'] };
  expect(parseStructuredOutput('compare', order)).toEqual(order);
  for (const bad of [{ winner: 'A' }, { keyDifferences: [1] }, { source: 'A' }])
    expect(() => parseStructuredOutput('compare', { ...order, ...bad })).toThrow();
});
