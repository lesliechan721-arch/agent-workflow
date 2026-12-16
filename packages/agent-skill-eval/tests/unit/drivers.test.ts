import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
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
import { prepareAuth } from '../../src/drivers/auth.js';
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
      expect(absCat.filter((e) => e.type === 'skill_load').map((e) => e.skillName)).toEqual(['demo', 'other']);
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
