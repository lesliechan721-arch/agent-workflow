import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EvalError, json } from '../../src/common.js';
import { assertAnonymous } from '../../src/compare/index.js';
import { admitClaude } from '../../src/drivers/claude.js';
import * as drivers from '../../src/drivers/index.js';
import * as transport from '../../src/drivers/process.js';
import { structuredSession } from '../../src/grader/structured-session.js';
import {
  compareRuns, readEvalStatus, runPlan, type Comparison, type EvalDriver, type EvalSession,
  type EvalStatus, type TrialMeta, type TurnEnd,
} from '../../src/index.js';
import { comparePairErrorCode, errorCategory } from '../../src/runner/progress.js';
import { plan, suiteDoc, temp, write } from './run-helpers.js';

let root: string;
const agent = { driver: 'codex', model: 'reviewer' } as const;
const end: TurnEnd = {
  type: 'turn_end', turnIndex: 1, finalText: 'answer', stopReason: 'completed', streamComplete: true,
  observedToolTrace: 'complete', observedSkillLoadObservability: 'complete',
};

beforeEach(async () => {
  root = await temp();
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'APPDATA'])
    vi.stubEnv(key, root);
  vi.spyOn(drivers, 'driverVersion').mockResolvedValue('fixture');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function provider(openSession: EvalDriver['openSession']) {
  const get = drivers.getDriver;
  vi.spyOn(drivers, 'getDriver').mockImplementation(id => ({ ...get(id), openSession }));
}

function session(sendTurn: EvalSession['sendTurn'], cleanupConfirmed = true): EvalSession {
  return {
    sessionId: null, sendTurn,
    runtimeCapabilities: {
      actualIsolation: 'strict', actualJudgeSafety: 'zero-tool-enforced', readonlyFsEnforced: 'none',
      toolTrace: 'complete', skillLoadObservability: 'complete', model: null,
    },
    async interrupt() {},
    async close() { return { exitCode: 0, signal: null, cleanupConfirmed, diagnostics: [] }; },
  };
}

async function waitForAbort(signal: AbortSignal) {
  if (!signal.aborted) await once(signal, 'abort');
}

function judge(timeoutMs: number, signal?: AbortSignal) {
  return structuredSession({
    schema: 'judge', root, agent, requiredSafety: 'enforced', timeoutMs, signal, prompt: () => 'grade',
  });
}

it('reports a 500ms judge timeout without counting it as an HTTP 500', async () => {
  provider(async ({ signal }) => session(async function* () {
    await waitForAbort(signal!);
    yield { ...end, streamComplete: false, stopReason: 'cancelled' };
  }));
  const result = await judge(500);
  if (result.status !== 'error') throw new Error('Expected judge timeout');
  expect.soft(result.code).toBe('judgeTimedOut');
  expect.soft(result.diagnostic).toContain('500ms');
  expect(errorCategory([result.code, result.diagnostic])).toBe('judgeTimedOut');
});

it('prioritizes unconfirmed cleanup over a timed out turn', async () => {
  provider(async ({ signal }) => session(async function* () {
    await waitForAbort(signal!);
    signal!.throwIfAborted();
  }, false));
  expect(await judge(100)).toMatchObject({ status: 'error', code: 'processCleanupUnconfirmed' });
});

function initialization(response: Record<string, unknown>) {
  return JSON.stringify({
    type: 'control_response', response: { request_id: 'initialize', subtype: 'success', response },
  });
}

function testPipe(read: transport.Channel['read'], onClose?: () => Promise<void>): transport.Channel {
  return {
    write() {}, read,
    async close() {
      await onClose?.();
      return { exitCode: 1, signal: null, cleanupConfirmed: true, diagnostics: [] };
    },
  };
}

it.each([
  ['timeout', 'driverClosed', 'judgeTimedOut'],
  ['cancel', 'driverClosed', 'judgeFailed'],
  ['early exit', 'judgeSafetyInsufficient', 'judgeSafetyInsufficient'],
] as const)('classifies Claude handshake EOF on %s', async (cause, admissionCode, code) => {
  const pipe = (signal: AbortSignal, outer: AbortController) => testPipe(async () => {
    if (cause === 'timeout') await waitForAbort(signal);
    if (cause === 'cancel') outer.abort();
    return null;
  });
  const direct = new AbortController();
  const signal = cause === 'timeout' ? AbortSignal.timeout(1) : direct.signal;
  await expect.soft(admitClaude(pipe(signal, direct), signal)).rejects.toMatchObject({ code: admissionCode });

  const outer = new AbortController();
  vi.spyOn(transport, 'connect').mockImplementation(async (_, ctx) => pipe(ctx.signal!, outer));
  const result = await structuredSession({
    schema: 'judge', root, agent: { driver: 'claude' }, requiredSafety: 'enforced',
    timeoutMs: cause === 'timeout' ? 50 : 5000, signal: outer.signal, prompt: () => 'grade',
  });
  expect(result).toMatchObject({ status: 'error', code });
});

it.each([
  ['partial frame', '{"type":', 'driverClosed'],
  ['illegal tools', initialization({ commands: [], tools: ['Bash'] }), 'judgeSafetyInsufficient'],
  ['commands', initialization({ commands: ['run'] }), 'judgeSafetyInsufficient'],
  ['slash commands', initialization({ commands: [], slash_commands: ['run'] }), 'judgeSafetyInsufficient'],
] as const)('distinguishes %s in a buffered Claude frame during abort', async (_, line, code) => {
  const outer = new AbortController();
  const pipe = testPipe(async () => {
    if (outer.signal.aborted) return null;
    outer.abort();
    return line;
  });
  await expect(admitClaude(pipe, outer.signal)).rejects.toMatchObject({
    code, message: code === 'driverClosed' ? 'Claude initialization aborted.'
      : 'Unexpected Claude tools or commands. Choose an enforced judge.',
  });
});

it.each([
  ['judge', 'judgeSafetyInsufficient'],
  ['compare', 'compareSafetyInsufficient'],
  ['simulated-user', 'simulatorSafetyInsufficient'],
] as const)('preserves %s admission violations when cleanup crosses the deadline', async (schema, code) => {
  const prompt = vi.fn(() => 'private evidence');
  const frames = [
    initialization({ commands: [] }),
    JSON.stringify({ type: 'system', subtype: 'init', tools: ['Bash'] }),
  ];
  const outer = new AbortController();
  let abortedBeforeCleanup: boolean | undefined;
  let abortedAfterCleanup: boolean | undefined;
  const cleanup = vi.fn(async (signal: AbortSignal) => {
    abortedBeforeCleanup = signal.aborted;
    outer.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    abortedAfterCleanup = signal.aborted;
  });
  vi.spyOn(transport, 'connect').mockImplementation(async (_, { signal }) =>
    testPipe(async () => frames.shift() ?? null, () => cleanup(signal!)));
  const result = await structuredSession({
    schema, root, agent: { driver: 'claude' }, requiredSafety: 'enforced',
    timeoutMs: 5000, signal: outer.signal, prompt,
  });
  expect(cleanup).toHaveBeenCalledOnce();
  expect(abortedBeforeCleanup).toBe(false);
  expect(abortedAfterCleanup).toBe(true);
  expect(prompt).not.toHaveBeenCalled();
  expect(result).toMatchObject({ status: 'error', code });
});

it.each(['tool', 'partial'])('preserves observed zero-tool violations at the deadline (%s)', async violation => {
  const outer = new AbortController();
  provider(async () => session(async function* () {
    outer.abort({ name: 'TimeoutError' });
    if (violation === 'tool') yield { type: 'tool_call', callId: 'a', turnIndex: 1, name: 'read', input: {} };
    else yield { ...end, observedToolTrace: 'partial' };
  }));
  expect(await judge(500, outer.signal)).toMatchObject({ status: 'error', code: 'judgeSafetyInsufficient' });
});

it('does not treat external cancellation as a timeout', async () => {
  const outer = new AbortController();
  provider(async ({ signal }) => session(async function* () {
    outer.abort();
    signal!.throwIfAborted();
  }));
  expect(await judge(500, outer.signal)).toMatchObject({ status: 'error', code: 'judgeFailed' });
});

it('rejects a late result after a cross-realm timeout without repeating its diagnostic', async () => {
  const outer = new AbortController();
  provider(async () => session(async function* () {
    outer.abort({ name: 'TimeoutError' });
    yield { type: 'diagnostic', code: 'timeout', message: 'judge timed out after 500ms.' };
    yield { ...end, structuredOutput: { verdict: 'pass', score: 5, evidence: 'late' } };
  }));
  const result = await judge(500, outer.signal);
  expect(result).toMatchObject({ status: 'error', code: 'judgeTimedOut' });
  expect(result.diagnostic?.match(/500ms/g)).toHaveLength(1);
});

async function runFixture(simulated: boolean) {
  const interaction = simulated
    ? { mode: 'simulated-user', persona: 'owner', goal: 'choose', stopCondition: 'done', maxTurns: 2 }
    : undefined;
  await write(root, 'cases.json', { ...suiteDoc, cases: [{
    id: 'one', prompt: 'start', interaction, checks: [{ id: 'scope', kind: 'file-diff-scope', unchanged: true }],
  }] });
  await write(root, 'plan.json', {
    ...plan, timeoutMs: 500, trials: simulated ? 1 : 2,
    targets: [{ id: 't', materializationPlatform: 'generic', agent: { driver: 'codex', model: 'subject' } }],
    variants: (simulated ? ['a'] : ['a', 'b']).map(id => ({ id, subject: { kind: 'none' } })),
    userSimulator: simulated ? agent : undefined,
  });
  const run = path.join(root, 'run');
  const { trials } = await runPlan(path.join(root, 'plan.json'), run, { noPricingFetch: true });
  return { run, trials };
}

it('attributes the shared trial deadline to the simulator waiting after turn one', async () => {
  let trialSignal: AbortSignal | undefined;
  let expiredAtSimulator = false;
  provider(async ({ model, signal }) => session(async function* () {
    if (model === 'subject') {
      trialSignal = signal;
      await delay(50);
      yield end;
      return;
    }
    await waitForAbort(signal!);
    expiredAtSimulator = trialSignal?.reason?.name === 'TimeoutError';
    throw new EvalError('driverClosed');
  }));
  const { run, trials } = await runFixture(true);
  expect(expiredAtSimulator).toBe(true);
  const meta = await json<TrialMeta>(path.join(run, trials[0].trialPath!, 'trial-meta.json'));
  expect.soft(meta.diagnostics[0]).toBe('simulatorTimedOut');
  expect((await readEvalStatus(run)).errorHistogram).toEqual({ simulatorTimedOut: 1 });
});

it('keeps a single-order timeout anonymous and counts it once in live and published comparison status', async () => {
  let order = 0;
  let running: EvalStatus | undefined;
  const dir = path.join(root, 'run', 'comparisons', 'c1');
  provider(async ({ model, signal }) => session(async function* () {
    if (model === 'subject') {
      yield end;
      return;
    }
    order++;
    if (order === 1) {
      await waitForAbort(signal!);
      throw new EvalError('driverClosed', 'private provider detail');
    }
    // Serial execution publishes the first pair to the journal before starting the second.
    if (order === 3) running = await readEvalStatus(dir);
    yield { ...end, structuredOutput: { winner: 'tie', rationale: 'equal', keyDifferences: [] } };
  }));
  const { run } = await runFixture(false);
  await compareRuns(run, { judge: agent, concurrency: 1 });
  const comparison = await json<Comparison>(path.join(dir, 'comparison.json'));
  assertAnonymous(comparison);
  expect.soft(comparison.pairs[0]).toMatchObject({
    status: 'error', diagnostics: ['AB: compareTimedOut'], baOrder: { rawWinner: 'tie' },
  });
  const errorHistogram = { compareTimedOut: 1 };
  expect.soft(running).toMatchObject({ state: 'running', errorHistogram });
  expect(await readEvalStatus(dir)).toMatchObject({ state: 'completed', errorHistogram });
});

it('selects one comparison error by priority in either order and only accepts code tokens', () => {
  const priority = [
    'processCleanupUnconfirmed', 'compareSafetyInsufficient', 'compareTimedOut',
    'compareInvalidStructuredOutput', 'compareSessionFailed', 'compareFailed',
  ];
  for (const [i, code] of priority.slice(0, -1).entries()) {
    const other = priority[i + 1];
    expect(comparePairErrorCode(['AB: ' + code, 'BA: ' + other])).toBe(code);
    expect(comparePairErrorCode(['AB: ' + other, 'BA: ' + code])).toBe(code);
  }
  expect(comparePairErrorCode(['AB: driver.v1-closed', 'BA: second'])).toBe('driver.v1-closed');
  expect(comparePairErrorCode(['AC: bad', 'AB: invalid detail', 'BA: a/b', 'BA: ' + 'x'.repeat(81)]))
    .toBe('compareFailed');
  expect(comparePairErrorCode()).toBe('compareFailed');
});

it('groups structured failures by code despite HTTP-like durations and provider details', () => {
  for (const code of ['simulatorTimedOut', 'judgeTimedOut', 'compactionFailed', 'compactionNotExecuted', 'processCleanupUnconfirmed']) {
    for (const detail of ['waiting 500 ms', 'deadline 400 ms', 'fetch failed', 'thought_signature'])
      expect.soft(errorCategory([code, detail])).toBe(code);
  }
});

it.each([
  ['429', 'http429'], ['500', 'http500'], ['HTTP: 503 unavailable', 'http503'],
  ['ECONNREFUSED', 'providerUnreachable'], ['ENOTFOUND', 'providerUnreachable'],
  ['EHOSTUNREACH', 'providerUnreachable'], ['thought_signature', 'thoughtSignature'],
  ['unknown failure', 'executionFailed'],
])('retains heuristic classification of %s', (detail, code) => {
  expect(errorCategory([detail])).toBe(code);
});

const ready = initialization({ commands: [] });
const initialized = JSON.stringify({ type: 'system', subtype: 'init', tools: [] });
it.each([
  ['invalid envelope', ['[]']],
  ['failed control response', [JSON.stringify({ type: 'control_response', response: { subtype: 'error' } })]],
  ['missing initialize body', [JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'initialize' } })]],
  ['malformed commands', [initialization({ commands: [], slash_commands: null })]],
  ['assistant', [ready, JSON.stringify({ type: 'assistant' })]],
  ['tool use', [ready, JSON.stringify({ type: 'tool_use' })]],
  ['unverified result', [ready, JSON.stringify({ type: 'result', subtype: 'success', num_turns: 0 })]],
  ['nonzero turn count', [ready, initialized, JSON.stringify({ type: 'result', subtype: 'success', num_turns: 1 })]],
] as const)('preserves a complete Claude protocol violation racing with abort (%s)', async (_, frames) => {
  const controller = new AbortController();
  let index = 0;
  const pipe = testPipe(async () => {
    const line = frames[index++];
    if (index === frames.length) controller.abort();
    return line ?? null;
  });
  await expect(admitClaude(pipe, controller.signal)).rejects.toMatchObject({ code: 'judgeSafetyInsufficient' });
});

it('does not wait for a Claude frame when already aborted', async () => {
  const read = vi.fn(async () => null);
  await expect(admitClaude(testPipe(read), AbortSignal.abort())).rejects.toMatchObject({ code: 'driverClosed' });
  expect(read).not.toHaveBeenCalled();
});

function acpPipe(update: object, expire?: () => void): transport.Channel {
  const replies = [
    { id: 1, result: { protocolVersion: 1 } },
    { id: 2, result: { sessionId: 's' } },
    { method: 'session/update', params: { sessionId: 's', update } },
  ];
  return testPipe(async () => {
    const reply = replies.shift();
    if (reply) return JSON.stringify({ jsonrpc: '2.0', ...reply });
    if (expire) {
      expire();
      return null;
    }
    return JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
  });
}

it.each([
  ['judge', { sessionUpdate: 'tool_call_update', toolCallId: 'x' }, 'judgeSafetyInsufficient'],
  ['compare', { sessionUpdate: 'tool_call', name: 'read' }, 'compareSafetyInsufficient'],
  ['compare', { sessionUpdate: 'tool_call_update' }, 'compareSafetyInsufficient'],
] as const)('rejects %s tool updates before waiting for another ACP message', async (schema, update, code) => {
  const outer = new AbortController();
  const expire = vi.fn(() => outer.abort({ name: 'TimeoutError' }));
  vi.spyOn(transport, 'connect').mockResolvedValue(acpPipe(update, expire));
  const result = await structuredSession({
    schema, root, agent: { driver: 'acp', acpCommand: [process.execPath] }, requiredSafety: 'allow-advisory',
    timeoutMs: 5000, signal: outer.signal, prompt: () => 'grade',
  });
  expect.soft(result).toMatchObject({ status: 'error', code });
  expect(expire).not.toHaveBeenCalled();
});

it('marks incomplete ACP tool updates as partial in ordinary trials', async () => {
  vi.spyOn(transport, 'connect').mockResolvedValue(acpPipe({ sessionUpdate: 'tool_call_update' }));
  const trial = await drivers.getDriver('acp').openSession({
    cwd: root, env: {}, acpCommand: [process.execPath], sandbox: 'read-only', permissionMode: 'default',
  });
  try {
    expect((await Array.fromAsync(trial.sendTurn('go'))).at(-1)).toMatchObject({
      type: 'turn_end', observedToolTrace: 'partial', streamComplete: false,
    });
  } finally {
    await trial.close();
  }
});
