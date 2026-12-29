import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { dryRunPlan, getDriver, getDriverCapabilities, readEvalStatus, runPlan } from '../../src/index.js';
import * as drivers from '../../src/drivers/index.js';
import * as transport from '../../src/drivers/process.js';
import { preparePlan } from '../../src/plan/index.js';
import { sandbox } from '../../src/runner/environment.js';
import { errorCategory } from '../../src/runner/progress.js';
import { parseSuite } from '../../src/suite/index.js';
import { temp } from './run-helpers.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const item = { id: 'c', prompt: 'go', checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }] };
const suite = { schemaVersion: 'aw.eval-suite.v1', suite: { id: 's' }, cases: [item] };
const compact = { action: 'compact' };
const conditional = { matchPattern: '^never', reply: 'conditional' };
const branches = { branches: [conditional] };
const scripted = (replies: unknown[], maxTurns = 3) => ({ mode: 'scripted', replies, maxTurns });
const double = scripted([compact, { reply: 'continue' }, compact, { ...branches, defaultReply: 'finish' }], 6);
const target = { id: 't', materializationPlatform: 'generic', agent: { driver: 'claude' } };
const plan = {
  schemaVersion: 'aw.eval-plan.v1', trials: 1, suite: 'cases.json', targets: [target],
  variants: [{ id: 'v', subject: { kind: 'none' } }],
};
async function setup(c = {}, options = {}) {
  const baseDir = await temp();
  for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) vi.stubEnv(key, baseDir);
  vi.stubEnv('ANTHROPIC_API_KEY', 'fixture');
  const file = path.join(baseDir, 'plan.json');
  const out = path.join(baseDir, 'out');
  await fs.writeFile(path.join(baseDir, 'cases.json'), JSON.stringify({ ...suite, cases: [{ ...item, ...c }] }));
  await fs.writeFile(file, JSON.stringify({ ...plan, ...options }));
  return { baseDir, file, out };
}

it('binds the effective timeout only and preserves the existing execution digest', async () => {
  const { baseDir } = await setup();
  async function resolve(c = {}, defaults = {}, options = {}) {
    await fs.writeFile(path.join(baseDir, 'cases.json'), JSON.stringify({
      ...suite, suite: { id: 's', defaults }, cases: [{ ...item, ...c }],
    }));
    return (await preparePlan({ baseDir, draft: { ...plan, ...options } }, {})).cases[0];
  }
  const original = await resolve();
  expect(original.caseExecutionDigest).toBe('sha256:498181ac7e45c93c1ad43ecd5b419811a25c0bdd5f0142b23b75163f17e52e9b');
  expect(original.timeoutMs).toBe(300000);
  const timeout = { timeoutMs: 2_147_483_647 };
  const fallback = { timeoutMs: 123 };
  const changed = await resolve({}, {}, timeout);
  expect(changed.caseExecutionDigest).not.toBe(original.caseExecutionDigest);
  expect((await resolve({}, timeout, fallback)).timeoutMs).toBe(timeout.timeoutMs);
  expect((await resolve(timeout, fallback, fallback)).caseExecutionDigest).toBe(changed.caseExecutionDigest);
});
it('rejects unsafe timer delays at every level', async () => {
  for (const timeoutMs of [0, -1, 1.5, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
    for (const [c, defaults, options] of [[{ timeoutMs }, {}, {}], [{}, { timeoutMs }, {}], [{}, {}, { timeoutMs }]]) {
      const { baseDir } = await setup(c, options);
      if ('timeoutMs' in defaults) await fs.writeFile(path.join(baseDir, 'cases.json'),
        JSON.stringify({ ...suite, suite: { id: 's', defaults } }));
      await expect(preparePlan(path.join(baseDir, 'plan.json'), {})).rejects.toMatchObject({ exit: 2 });
    }
  }
});
it('requires a closed compact step and a reachable unconditional follow-up in scripted mode', () => {
  for (const invalid of [
    ...['reply', 'matchPattern', 'branches', 'defaultReply', 'other'].map(key =>
      scripted([{ ...compact, [key]: 'x' }, 'yes'])),
    scripted([{ action: 'unknown' }, 'yes']), scripted([compact]), scripted([compact, compact, 'yes']),
    scripted([compact, conditional]), scripted([compact, branches]), { ...double, maxTurns: 2 },
    { mode: 'single-turn', replies: [compact, 'yes'] },
    { mode: 'simulated-user', persona: 'x', goal: 'y', stopCondition: 'z', replies: [compact, 'yes'] },
  ]) expect(() => parseSuite({ ...suite, cases: [{ ...item, interaction: invalid }] })).toThrowError(expect.objectContaining({ exit: 2 }));
  expect(() => parseSuite({ ...suite, cases: [{ ...item, interaction: double,
    stopPolicy: { kind: 'after-first-skill-load' } }] })).toThrowError(expect.objectContaining({ exit: 2 }));
  expect(parseSuite({ ...suite, cases: [{ ...item, interaction: double }] }).cases[0].interaction).toEqual(double);
});

it('blocks only applicable cells on ACP before any trial or version probe', async () => {
  const version = vi.spyOn(drivers, 'driverVersion').mockResolvedValue(null);
  for (const acpPreset of ['agy', 'opencode', 'copilot', 'custom'] as const)
    expect(getDriverCapabilities({ driver: 'acp', acpPreset }).explicitCompaction).toBe('unsupported');
  const { file, out } = await setup({ interaction: double, applicableVariants: ['v'] }, {
    targets: [target, { ...target, id: 'a', agent: { driver: 'acp', acpPreset: 'agy' } }],
    variants: [...plan.variants, { id: 'other', subject: { kind: 'none' } }],
  });
  const report = await dryRunPlan(file, { noConfig: true });
  expect(report.capabilityChecks?.filter(c => c.kind === 'compaction')).toEqual(expect.arrayContaining([
    { caseKey: 's::c', cellId: 'v__a', applicability: 'verified-applicable', supported: false, kind: 'compaction' },
    { caseKey: 's::c', cellId: 'v__t', applicability: 'verified-applicable', supported: true, kind: 'compaction' },
  ]));
  expect(report.capabilityChecks?.filter(c => c.kind === 'compaction')).toHaveLength(2);
  expect(report.warnings).toContainEqual(expect.objectContaining({ scope: 'target', severity: 'blocking', code: 'compactionUnsupported' }));
  expect(report.humanSummary).toContain('压缩');
  await expect(runPlan(file, out, { noPricingFetch: true })).rejects.toMatchObject({ code: 'compactionUnsupported', exit: 2 });
  expect(version).not.toHaveBeenCalled();
});

// Replay JSONL at the actual process boundary, including request IDs chosen by the driver.
function replay(fault = '', abort?: AbortController) {
  const writes: string[] = [];
  const commands: (readonly string[])[] = [];
  vi.spyOn(drivers, 'driverVersion').mockResolvedValue('fixture');
  vi.spyOn(transport, 'connect').mockImplementation(async (cmd, context) => {
    commands.push(cmd);
    const frames: unknown[] = [];
    let compacting = false;
    const blanks = fault === 'blank' ? ['', '  '] : [];
    const session_id = 'session';
    const threadId = session_id;
    const turnId = 'compact-turn';
    return {
      write(text) {
        writes.push(text);
        const reported = fault === 'changed' && text === 'continue' ? 'other' : session_id;
        if (cmd.includes('app-server')) {
          const { method, params, id } = JSON.parse(text);
          if (method === 'initialize') frames.push({ id, result: { userAgent: 'test' } });
          if (method === 'thread/resume' && params.threadId === threadId)
            frames.push({ id, result: { thread: { id: threadId } } });
          if (method === 'thread/compact/start' && params.threadId === threadId) {
            compacting = true;
            frames.push({ id, result: {} },
              { method: 'item/completed', params: { threadId, turnId, item: { type: 'contextCompaction' } } },
              { method: 'turn/completed', params: { threadId: fault === 'thread' ? 'other' : threadId,
                turn: { id: fault === 'turn' ? 'other' : turnId, status: fault === 'failed' ? 'failed' : 'completed' } } });
          }
        } else if (cmd.includes('rpc')) {
          compacting = true;
          const { id, type } = JSON.parse(text);
          if (type === 'compact' && id) frames.push(
            { type: 'compaction_end', reason: fault === 'auto' ? 'auto' : 'manual', aborted: fault === 'aborted' },
            { type: 'response', command: 'compact', id: fault === 'request' ? 'other' : id,
              success: fault !== 'empty', error: fault === 'empty' ? 'Nothing to compact (session too small)' : undefined });
        } else if (cmd[0] === 'codex') {
          frames.push({ type: 'thread.started', thread_id: reported });
          if (cmd.includes('--output-schema')) frames.push({ type: 'item.completed', item: {
            type: 'agent_message', text: JSON.stringify({ verdict: 'pass', score: 5, evidence: 'ok' }),
          } });
          frames.push({ type: 'turn.completed' });
        } else if (cmd[0] === 'pi') frames.push({ type: 'session', id: reported }, { type: 'agent_end', messages: [] });
        else {
          if (fault === 'no-follow-up' && text === 'continue') throw new Error('Driver closed');
          compacting = text.trim() === '/compact';
          if (compacting) {
            if (fault !== 'missing' && fault !== 'cleanup') frames.push({ type: 'system', subtype: 'compact_boundary',
              session_id: fault === 'session' ? 'other' : session_id, compact_metadata: { pre_tokens: 45, post_tokens: 7 } });
            if (fault === 'abort') abort?.abort();
          } else frames.push({ type: 'system', subtype: 'init', session_id: reported });
          if (text === 'continue' && fault === 'boundary') frames.push({ type: 'system', subtype: 'compact_boundary', session_id });
          frames.push({ type: 'result', subtype: 'success', is_error: false,
            session_id: text === 'continue' && fault === 'result-id' ? 'other' : reported,
            num_turns: text === 'continue' && fault === 'zero' ? 0 : undefined,
            result: compacting ? 'summary-canary' : 'answer', usage: { input_tokens: compacting ? 5 : 1 } });
        }
      },
      async read() {
        context.signal?.throwIfAborted();
        return blanks.shift() ?? (frames.length ? JSON.stringify(frames.shift()) : null);
      },
      async close() {
        return { cleanupConfirmed: !(compacting && fault === 'cleanup'), diagnostics: [], exitCode: 0, signal: null };
      },
    };
  });
  return { writes, commands };
}

it.each([
  ['codex', ''], ['codex', 'thread'], ['codex', 'turn'], ['claude', ''], ['claude', 'session'],
  ['claude', 'missing'], ['claude', 'abort'], ['pi', ''], ['pi', 'request'], ['pi', 'empty'],
  ['pi', 'aborted'], ['pi', 'auto'], ['codex', 'failed'], ['claude', 'blank'],
] as const)('verifies %s compact correlation (%s) before resuming', async (driver, fault) => {
  const controller = new AbortController();
  const { commands, writes } = replay(fault, controller);
  const box = await sandbox(await temp());
  try {
    const session = await getDriver(driver).openSession({
      cwd: box.cwd, env: box.env, isolation: box.isolation, permissionMode: 'auto',
    });
    try {
      const invoke = () => Array.fromAsync(session.compact!({ signal: controller.signal }));
      await expect(invoke()).rejects.toMatchObject({ code: 'compactionFailed' });
      await Array.fromAsync(session.sendTurn('begin'));
      if (fault && fault !== 'blank') await expect(invoke()).rejects.toMatchObject({ code: 'compactionFailed' });
      else {
        const events = await invoke();
        expect(events).toContainEqual(expect.objectContaining({ type: 'compaction', turnIndex: 1, trigger: 'explicit' }));
        expect(JSON.stringify(events)).not.toContain('summary-canary');
        expect((await Array.fromAsync(session.sendTurn('after'))).at(-1)).toMatchObject({ type: 'turn_end', turnIndex: 2 });
        if (driver === 'codex') {
          expect(commands[1]).toEqual(['codex', 'app-server', '--listen', 'stdio://']);
          expect(writes.slice(1, -1).map(x => JSON.parse(x).method)).toEqual([
            'initialize', 'initialized', 'thread/resume', 'thread/compact/start',
          ]);
          expect(commands[2]).toEqual(expect.arrayContaining(['resume', 'session']));
        } else if (driver === 'pi') {
          expect(commands[1]).toEqual(expect.arrayContaining(['rpc', '--no-extensions', '--no-mcp', '--no-skills',
            '--no-prompt-templates', '--no-context-files', box.env.PI_CODING_AGENT_DIR!, path.join(box.auth, 'session.jsonl')]));
        } else expect(commands[1]).toEqual(expect.arrayContaining(['--resume', 'session']));
      }
    } finally { await session.close(); }
  } finally { await box.dispose(); }
});

it.each(['codex', 'claude', 'pi'] as const)('rejects a different %s session after compaction without rebinding', async driver => {
  replay('changed');
  const box = await sandbox(await temp());
  try {
    const session = await getDriver(driver).openSession({
      cwd: box.cwd, env: box.env, isolation: box.isolation, permissionMode: 'auto',
    });
    try {
      await Array.fromAsync(session.sendTurn('begin'));
      await Array.fromAsync(session.compact!());
      const events = await Array.fromAsync(session.sendTurn('continue'));
      expect.soft(session.sessionId).toBe('session');
      expect.soft(events.at(-1)).toMatchObject({ type: 'turn_end', stopReason: 'failed' });
      expect(events).toContainEqual(expect.objectContaining({ type: 'diagnostic', code: driver + '.sessionMismatch' }));
    } finally { await session.close(); }
  } finally { await box.dispose(); }
});

it('counts pending compactions separately and freezes real follow-up turns and usage', async () => {
  const { writes } = replay();
  const { file, out } = await setup({ interaction: double }, { trials: 3 });
  const preview = await dryRunPlan(file, { noConfig: true });
  expect(preview.estimatedCalls).toMatchObject({ maxSubjectTurns: 9, maxCompactionCalls: 6, maxEngineInvocations: 15 });
  expect(preview.blockingReasons).toContain('invocationLimitExceeded');
  const { trials } = await runPlan(file, out, { noPricingFetch: true });
  expect(trials[0]).toMatchObject({ status: 'passed', meta: { executionUsage: { uncachedInputTokens: 13 } } });
  expect(writes.slice(0, 5)).toEqual(['go', '/compact', 'continue', '/compact', 'finish']);
  const raw = await fs.readFile(path.join(out, trials[0].trialPath!, 'trajectory.jsonl'), 'utf8');
  expect(raw).not.toContain('summary-canary');
  const rows = raw.trim().split('\n').map(x => JSON.parse(x)).filter(x => x.type !== 'usage');
  expect(rows.map(x => x.type)).toEqual(['user_turn', 'turn_end', 'compaction', 'user_turn', 'turn_end',
    'compaction', 'user_turn', 'turn_end']);
  expect(rows[5]).toMatchObject({ turnIndex: 2, trigger: 'explicit', preTokens: 45, postTokens: 7 });
  await fs.rm(path.join(out, trials[1].trialPath!), { recursive: true });
  const remaining = await dryRunPlan(file, { resume: out, outputDir: out, noConfig: true });
  expect(remaining.estimatedCalls).toMatchObject({ maxSubjectTurns: 3, maxCompactionCalls: 2, maxEngineInvocations: 5 });
});

it.each([
  ['zero', 'compactionNotExecuted'], ['boundary', 'compactionNotExecuted'], ['result-id', 'compactionNotExecuted'],
  ['miss', 'compactionNotExecuted'], ['no-follow-up', 'compactionNotExecuted'], ['session', 'compactionFailed'], ['cleanup', 'processCleanupUnconfirmed'],
])('preserves the primary %s error through frozen evidence, grade and progress', async (fault, code) => {
  replay(fault);
  const interaction = fault === 'miss' ? scripted([conditional, compact, 'after']) : scripted([compact, 'continue']);
  const { file, out } = await setup({ interaction });
  const { trials } = await runPlan(file, out, { noPricingFetch: true });
  expect(trials[0]).toMatchObject({ status: 'error', code });
  const meta = JSON.parse(await fs.readFile(path.join(out, trials[0].trialPath!, 'trial-meta.json'), 'utf8'));
  expect(meta.diagnostics[0]).toBe(code);
  const grade = JSON.parse(await fs.readFile(path.join(out, 'grades/v1/grade.json'), 'utf8'));
  expect(grade.trials[0].code).toBe(code);
  const progress = await fs.readFile(path.join(out, 'progress.jsonl'), 'utf8');
  expect(progress.trim().split('\n').map(x => JSON.parse(x))).toContainEqual(expect.objectContaining({ phase: 'trial', code }));
});

it('publishes unconfirmed cleanup over a previously frozen failure on retry', async () => {
  const { file, out } = await setup({ interaction: scripted([compact, 'continue']) });
  replay('session');
  const first = await runPlan(file, out, { noPricingFetch: true });
  expect(first.trials[0].code).toBe('compactionFailed');
  replay('cleanup');
  const result = await runPlan(file, undefined, { resume: out, retryErrors: true, noPricingFetch: true });
  const code = 'processCleanupUnconfirmed';
  const meta = JSON.parse(await fs.readFile(path.join(out, first.trials[0].trialPath!, 'trial-meta.json'), 'utf8'));
  const grade = JSON.parse(await fs.readFile(path.join(out, 'grades/v1/grade.json'), 'utf8'));
  expect.soft(meta.cleanupConfirmed).toBe(false);
  expect.soft(meta.diagnostics[0]).toBe(code);
  for (const trial of [result.trials[0], grade.trials[0]])
    expect.soft(trial).toMatchObject({ status: 'error', code, meta: { cleanupConfirmed: false } });
  expect((await readEvalStatus(out)).errorHistogram).toEqual({ [code]: 1 });
});

it('keeps the session exclusive until the consumer releases the current event stream', async () => {
  replay();
  const box = await sandbox(await temp());
  try {
    const session = await getDriver('claude').openSession({
      cwd: box.cwd, env: box.env, isolation: box.isolation, permissionMode: 'auto',
    });
    try {
      for await (const event of session.sendTurn('begin')) {
        if (event.type === 'usage')
          await expect(Array.fromAsync(session.compact!())).rejects.toMatchObject({ code: 'invalidArguments' });
      }
      for await (const event of session.compact!()) {
        if (event.type === 'usage')
          await expect(Array.fromAsync(session.sendTurn('overlap'))).rejects.toMatchObject({ code: 'invalidArguments' });
      }
    } finally { await session.close(); }
  } finally { await box.dispose(); }
});

it('uses the case deadline for compaction and keeps its error code ahead of timeout', async () => {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout;
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 7919 ? controller.signal : timeout(ms));
  replay('abort', controller);
  const { file, out } = await setup({ interaction: double, timeoutMs: 7919 }, { timeoutMs: 60000 });
  const { trials } = await runPlan(file, out, { noPricingFetch: true });
  expect(trials[0]).toMatchObject({ code: 'compactionFailed', meta: { diagnostics: ['compactionFailed', 'timeout'] } });
});

it('applies the case timeout to grading and embeds bounded escaped evidence without changing frozen input', async () => {
  const { writes } = replay();
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const prompt = '<>'.repeat(5000);
  const { file, out } = await setup({
    prompt, interaction: scripted([compact, prompt]), timeoutMs: 60007,
    checks: [{ id: 'rubric', kind: 'judge-rubric', evidence: ['trajectory-summary'],
      criterion: 'reply', judge: { driver: 'codex', model: 'judge' } }],
  });
  const { trials } = await runPlan(file, out, { noPricingFetch: true });
  expect(trials[0].status).toBe('passed');
  expect(timeout.mock.calls.filter(([ms]) => ms === 60007)).toHaveLength(2);
  const payload = writes.at(-1)!.split('<untrusted_candidate>\n')[1].split('\n</untrusted_candidate>')[0];
  expect(payload).not.toMatch(/[<>]/);
  expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(32768);
  expect(JSON.parse(payload)[0]).toContainEqual(expect.objectContaining({ type: 'compaction' }));
  expect(await fs.readFile(path.join(out, trials[0].trialPath!, 'trajectory.jsonl'), 'utf8')).toContain(prompt);
});

it('preserves Claude provider error diagnostics and HTTP category when result has is_error and num_turns 0', async () => {
  vi.spyOn(drivers, 'driverVersion').mockResolvedValue('fixture');
  vi.spyOn(transport, 'connect').mockImplementation(async () => {
    const queue = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
      JSON.stringify({
        type: 'result', subtype: 'error_during_execution', is_error: true,
        session_id: 's1', num_turns: 0, result: 'API Error: 429 rate_limit_error',
        usage: { input_tokens: 12, output_tokens: 0 },
      }),
    ];
    return {
      write() {},
      async read() { return queue.shift() ?? null; },
      async close() { return { exitCode: 1, signal: null, diagnostics: [], cleanupConfirmed: true }; },
    };
  });
  const { file, out } = await setup();
  const { trials } = await runPlan(file, out, { noConfig: true, noPricingFetch: true });
  expect(trials[0].status).toBe('error');
  const meta = JSON.parse(await fs.readFile(path.join(out, trials[0].trialPath!, 'trial-meta.json'), 'utf8'));
  expect(meta.diagnostics).toContain('claude.result');
  expect(meta.diagnostics).not.toContain('claude.missingTurn');
  expect(errorCategory(meta.diagnostics)).toBe('http429');
  expect(meta.executionUsage.uncachedInputTokens).toBe(12);
});
