import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { extractFileReads, usage } from '../../src/drivers/events.js';
import { loadGrade, loadSuites, normalizeLegacyUsage, sumUsage } from '../../src/index.js';
import { fixture, localRun } from './run-helpers.js';

it('counts cached input only once for Codex, Pi, Claude and ACP', () => {
  const expected = { uncachedInputTokens: 300, cacheReadTokens: 700, outputTokens: 9, thinkingTokens: 2 };
  expect.soft(usage({ input_tokens: 1000, cached_input_tokens: 700, output_tokens: 9, reasoning_output_tokens: 2 }, 'codex')).toEqual(expected);
  expect.soft(usage({ input_tokens: 2, cached_input_tokens: 7 }, 'codex')).toEqual({ uncachedInputTokens: 0, cacheReadTokens: 7 });
  expect.soft(usage({ input: 300, cacheRead: 700, output: 9, thinkingTokens: 2 }, 'pi')).toEqual(expected);
  expect.soft(usage({ input_tokens: 300, cache_read_input_tokens: 700, output_tokens: 9, thinking_tokens: 2 }, 'claude')).toEqual(expected);
  expect.soft(usage({ inputTokens: 300, cachedReadTokens: 700, outputTokens: 9, thoughtTokens: 2 }, 'acp')).toEqual(expected);
});

it('marks legacy usage and prefers normalized input even when zero', () => {
  const frozen = { inputTokens: 12 };
  expect.soft(sumUsage([frozen, { inputTokens: 2, uncachedInputTokens: 0 }, { uncachedInputTokens: 5 }]))
    .toEqual({ uncachedInputTokens: 17 });
  expect(normalizeLegacyUsage(frozen)).toEqual({ usageNormalized: false, usage: { uncachedInputTokens: 12 } });
  expect(normalizeLegacyUsage({ uncachedInputTokens: 0 }).usageNormalized).toBe(true);
  expect(frozen).toEqual({ inputTokens: 12 });
});

it('finds deduplicated reads across wrapped shell commands and native tool argument spellings', () => {
  const call = (name: string, input: unknown) => ({ type: 'tool_call', callId: name, name, input, turnIndex: 1 } as const);
  expect(extractFileReads([
    call('Bash', { command: 'bash -lc "head -n 3 first.md; cat second.md first.md" | tail -1' }),
    call('readFile', { filePath: 'first.md' }), call('read', { Path: 'first.md' }),
    call('shell', { command: 'echo "cat unrelated"; cat -n fourth.md second.md > output.txt' }),
    call('execute', { command: 'Get-Content -Path third.md' }),
  ])).toEqual([
    { path: 'first.md', confidence: 'exact' }, { path: 'second.md', confidence: 'shell-heuristic' },
    { path: 'fourth.md', confidence: 'shell-heuristic' }, { path: 'third.md', confidence: 'shell-heuristic' },
  ]);
});

it.skipIf(process.platform === 'win32')('freezes only real Codex calls and scrubbed file reads per turn', async () => {
  const cwd = await fixture();
  await fs.copyFile('tests/fixtures/native.mjs', path.join(cwd, 'codex'));
  await fs.chmod(path.join(cwd, 'codex'), 0o755);
  vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
  vi.stubEnv('CODEX_HOME', cwd);
  vi.stubEnv('OPENAI_API_KEY', 'private-canary');
  vi.stubEnv('OPENAI_BASE_URL', 'http://localhost:9999/unused');
  try {
    const grade = await localRun(cwd, [{
      id: 'tools', prompt: 'overlap', interaction: { mode: 'scripted', replies: ['standalone'] },
      checks: [{ id: 'calls', kind: 'tool-trace', maxCalls: 8 }],
    }], { targets: [{ id: 't', materializationPlatform: 'codex', agent: { driver: 'codex' } }] });
    const dir = path.join(cwd, 'run', grade.trials[0].trialPath!);
    const events = (await fs.readFile(path.join(dir, 'trajectory.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    for (const type of ['tool_call', 'tool_result']) {
      expect.soft(events.filter(e => e.type === type).map(e => e.callId))
        .toEqual(['cmd', 'shared', 'actual', 'read', 'other', 'img', 'skill', 'placeholder']);
    }
    expect.soft(events.filter(e => e.callId === 'shared').map(e => e.name))
      .toEqual(['command_execution', 'command_execution']);
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'trial-meta.json'), 'utf8'));
    expect(meta).toMatchObject({
      endpointChannel: 'api-key',
      usageNormalized: true, toolCallCount: 8, executionUsage: { uncachedInputTokens: 24, cacheReadTokens: 1400 },
      fileReads: [
        { path: 'a b.txt', confidence: 'shell-heuristic' }, { path: 'file.md', confidence: 'exact' },
        { path: '[REDACTED]/private', confidence: 'exact' },
      ],
    });
    expect(JSON.stringify([events, meta])).not.toMatch(/private-canary|"inputTokens"/);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  { mode: 'variants', expected: ['unnamed', 'by-id', 'by-name', 'by-path', 'by-kind'] },
  { mode: 'acp', expected: [] },
])('freezes distinct loaded skills in first-seen order for $mode', async ({ mode, expected }) => {
  const cwd = await fixture();
  const grade = await localRun(cwd, [{
    id: 'loads', prompt: '{}', interaction: { mode: 'scripted', replies: ['{}'] },
    checks: [{ id: 'clean', kind: 'file-diff-scope', unchanged: true }],
  }], {}, mode);
  const root = path.join(cwd, 'run');
  const dir = path.join(root, grade.trials[0].trialPath!);
  const events = (await fs.readFile(path.join(dir, 'trajectory.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(events.filter(e => e.type === 'skill_load').map(e => e.skillName)).toEqual([...expected, ...expected]);
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'trial-meta.json'), 'utf8'));
  expect.soft(meta.loadedSkills).toEqual(expected);
  expect.soft(grade.trials[0].meta?.loadedSkills).toEqual(expected);
  expect((await loadGrade(root, grade.gradeId)).trials[0].meta?.loadedSkills).toEqual(expected);
});

it('reads historical trial metadata without rewriting it or claiming normalized input', async () => {
  const { readTrialMeta, sameExecution } = await import('../../src/grader/index.js');
  const cwd = await fixture();
  const c = (await loadSuites([path.join(cwd, 'external/s.json')]))[0].cases[0];
  const subject = { path: 'subject', executable: false, skills: [], materializationDigest: 'm' };
  const ref = { caseKey: c.caseKey, cellId: 'cell', attempt: 1, trialPath: 'external', subject };
  const legacy = JSON.stringify({ ...ref, caseExecutionDigest: c.caseExecutionDigest, subjectMaterializationDigest: 'm', executionUsage: { inputTokens: 12 } });
  const file = path.join(cwd, 'external/trial-meta.json');
  await fs.writeFile(file, legacy);
  const { meta } = await readTrialMeta(cwd, c, ref);
  expect(meta).toMatchObject({ usageNormalized: false, executionUsage: { uncachedInputTokens: 12 } });
  expect(meta).not.toHaveProperty('loadedSkills');
  const checkpoint = { ...JSON.parse(legacy), usageNormalized: false, executionUsage: { uncachedInputTokens: 12 } };
  expect(sameExecution(checkpoint, meta)).toBe(true);
  expect(await fs.readFile(file, 'utf8')).toBe(legacy);
});
