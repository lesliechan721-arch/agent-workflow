import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProviderProcessCleanupError } from '@lesliechan721/aw-process-runtime';
import { cliFailure, EvalError, json } from '../../src/common.js';
import { environmentRedactor } from '../../src/runner/environment.js';
import * as files from '../../src/runner/files.js';
import * as gitFixture from '../../src/runner/git-fixture.js';
import * as trial from '../../src/runner/trial.js';
import { assertAnonymous } from '../../src/compare/index.js';
import { admitClaude } from '../../src/drivers/claude.js';
import * as drivers from '../../src/drivers/index.js';
import * as transport from '../../src/drivers/process.js';
import * as judges from '../../src/grader/judge.js';
import { structuredSession } from '../../src/grader/structured-session.js';
import { judgeJobs } from '../../src/grader/workers.js';
import * as usage from '../../src/metrics/usage-cache.js';
import {
  compareRuns, readEvalStatus, regrade, runPlan, type Comparison, type EvalDriver, type EvalSession,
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

it.each([undefined, 'SIGINT', 'SIGTERM'])('prioritizes cleanup in CLI errors with signal %s', reason => {
  const secret = 'cleanup-sentinel-123';
  vi.stubEnv('EVAL_TEST_TOKEN', secret);
  const signal = reason ? AbortSignal.abort(reason) : new AbortController().signal;
  for (const error of [
    new ProviderProcessCleanupError('cleanup ' + secret, undefined),
    new EvalError('processCleanupUnconfirmed', 'cleanup ' + secret),
  ]) {
    expect(cliFailure(error, signal, environmentRedactor())).toEqual({
      code: 'processCleanupUnconfirmed', exitCode: 1, message: 'cleanup [REDACTED]',
    });
  }
});

it.each([['SIGINT', 130], ['SIGTERM', 143]] as const)('preserves CLI cancellation on %s', (reason, exitCode) => {
  for (const error of [undefined, new Error('processCleanupUnconfirmed')]) {
    expect(cliFailure(error, AbortSignal.abort(reason), environmentRedactor())).toMatchObject({
      code: 'interrupted', exitCode,
    });
  }
});

it.each([
  [Object.assign(new TypeError('unknown'), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' }), 'invalidArguments', 2],
  [new SyntaxError('bad JSON'), 'evaluationFailed', 2],
  [new TypeError('wrong type'), 'evaluationFailed', 2],
  [new EvalError('resumeConfigMismatch', 'changed', 2), 'resumeConfigMismatch', 2],
  [new EvalError('invalidConfig', 'invalid', 3), 'invalidConfig', 3],
] as const)('preserves CLI classification for %s', (error, code, exitCode) => {
  expect(cliFailure(error, new AbortController().signal, environmentRedactor())).toMatchObject({ code, exitCode });
});

it('does not classify a CLI error by its message or name', () => {
  const error = new Error('processCleanupUnconfirmed');
  error.name = 'ProviderProcessCleanupError';
  expect(cliFailure(error, new AbortController().signal, environmentRedactor())).toMatchObject({
    code: 'evaluationFailed', exitCode: 1,
  });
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

it.each(['outer', 'peer'])('drains judge jobs and preserves cleanup failure after %s cancellation', async cause => {
  const outer = new AbortController();
  const cleanup = new ProviderProcessCleanupError('cleanup', undefined);
  await expect(judgeJobs([0, 1], 2, outer.signal, async (job, signal) => {
    if (job === 0) {
      await waitForAbort(signal);
      throw cleanup;
    }
    if (cause === 'outer') outer.abort('SIGINT');
    else throw new Error('peer failed');
  })).rejects.toBe(cleanup);
});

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

async function runFixture(simulated: boolean, signal?: AbortSignal, concurrency = 1) {
  const interaction = simulated
    ? { mode: 'simulated-user', persona: 'owner', goal: 'choose', stopCondition: 'done', maxTurns: 2 }
    : undefined;
  await write(root, 'cases.json', { ...suiteDoc, cases: [{
    id: 'one', prompt: 'start', interaction, checks: [{ id: 'scope', kind: 'file-diff-scope', unchanged: true }],
  }] });
  await write(root, 'plan.json', {
    ...plan, timeoutMs: 500, trials: simulated ? 1 : 2, concurrency,
    targets: [{ id: 't', materializationPlatform: 'generic', agent: { driver: 'codex', model: 'subject' } }],
    variants: (simulated ? ['a'] : ['a', 'b']).map(id => ({ id, subject: { kind: 'none' } })),
    userSimulator: simulated ? agent : undefined,
  });
  const run = path.join(root, 'run');
  const { trials } = await runPlan(path.join(root, 'plan.json'), run, { noPricingFetch: true, signal });
  return { run, trials };
}

async function expectCleanupAbort(dir: string, pending: Promise<unknown>) {
  await expect.soft(pending).rejects.toMatchObject({ code: 'processCleanupUnconfirmed', exit: 1 });
  const journal = await fs.readFile(path.join(dir, 'progress.jsonl'), 'utf8');
  expect(JSON.parse(journal.trim().split('\n').at(-1)!)).toMatchObject({
    status: 'aborted', code: 'processCleanupUnconfirmed',
  });
}

// Remove the real fixture first so a simulated filesystem error cannot leak a sandbox.
function failRemovalOnce(prefix: 'aw-trial-' | '.retry-', onRemove?: () => void) {
  const remove = fs.rm;
  const busy = Object.assign(new Error('busy directory'), { code: 'EBUSY' });
  const failed = vi.fn(() => { onRemove?.(); throw busy; });
  vi.spyOn(fs, 'rm').mockImplementation(async (dir, options) => {
    await remove(dir, options);
    if (!failed.mock.calls.length && typeof dir === 'string' && path.basename(dir).startsWith(prefix)) failed();
  });
  return { failed, busy };
}

it('keeps SIGINT distinct from historical trial cleanup during independent regrade', async () => {
  let first = true;
  provider(async () => {
    const current = session(async function* () { yield end; }, !first);
    first = false;
    return current;
  });
  const { run, trials } = await runFixture(false);
  expect(trials[0].code).toBe('processCleanupUnconfirmed');
  const outer = new AbortController();
  vi.spyOn(files, 'restore').mockImplementationOnce(async () => {
    outer.abort('SIGINT');
    throw outer.signal.reason;
  });
  const pending = regrade(run, { gradeId: 'again', concurrency: 1, signal: outer.signal });
  await expect.soft(pending.catch(error => cliFailure(error, outer.signal, environmentRedactor())))
    .resolves.toMatchObject({ code: 'interrupted', exitCode: 130 });
  const journal = await fs.readFile(path.join(run, 'grades/again/progress.jsonl'), 'utf8');
  expect(JSON.parse(journal.trim().split('\n').at(-1)!)).toMatchObject({ status: 'aborted', code: 'interrupted' });
});

it('remembers restore cleanup across a short-circuited judge and later SIGINT', async () => {
  provider(async () => session(async function* () { yield end; }));
  const { run } = await runFixture(false);
  const outer = new AbortController();
  vi.spyOn(files, 'restore')
    .mockRejectedValueOnce(new ProviderProcessCleanupError('cleanup', undefined))
    .mockImplementationOnce(async () => {
      outer.abort('SIGINT');
      throw outer.signal.reason;
    });
  await write(root, 'review.json', { ...suiteDoc, cases: [{
    id: 'one', prompt: 'start', checks: [
      { id: 'missing', kind: 'tool-trace', mustCall: ['read_file'] },
      { id: 'review', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] },
    ],
  }] });
  const dir = path.join(run, 'grades/again');
  await expectCleanupAbort(dir, regrade(run, {
    suite: [path.join(root, 'review.json')], gradeId: 'again', judge: agent, concurrency: 1, signal: outer.signal,
  }));
  expect(await json(path.join(dir, '.items/0.json'))).toMatchObject({
    checks: [{ status: 'fail' }, { status: 'skipped-short-circuit' }],
  });
});

it.each([false, true])('publishes retry cleanup despite SIGINT and busy replacement=%s', async busy => {
  await write(root, 'cases.json', { ...suiteDoc, cases: [{
    id: 'one', prompt: 'start', workspace: { git: { commits: [{ message: 'init' }] } },
    checks: [{ id: 'scope', kind: 'file-diff-scope', unchanged: true }],
  }] });
  await write(root, 'plan.json', { ...plan, variants: [{ id: 'a', subject: { kind: 'none' } }] });
  const file = path.join(root, 'plan.json');
  const run = path.join(root, 'run');
  const outer = new AbortController();
  vi.spyOn(gitFixture, 'initGit')
    .mockRejectedValueOnce(new EvalError('gitFixtureInitFailed'))
    .mockImplementationOnce(async () => {
      outer.abort('SIGINT');
      throw new ProviderProcessCleanupError('cleanup', undefined);
    });
  const { trials } = await runPlan(file, run, { noPricingFetch: true });
  expect(trials[0].code).toBe('gitFixtureInitFailed');
  const removal = busy && failRemovalOnce('.retry-');
  await expectCleanupAbort(run, runPlan(file, run, {
    resume: run, retryErrors: true, noPricingFetch: true, signal: outer.signal,
  }));
  expect(await json(path.join(run, trials[0].trialPath!, 'trial-meta.json'))).toMatchObject({
    status: 'error', cleanupConfirmed: false, isolation: 'host-shared',
    diagnostics: ['processCleanupUnconfirmed', 'interrupted', 'host-shared: host state can affect this result'],
  });
  if (removal) expect(removal.failed).toHaveBeenCalledOnce();
});

for (const phase of ['workspace', 'replay', 'judge'] as const) {
  it.each(['normal', 'cleanup', 'SIGINT'])('preserves ' + phase + ' result on busy sandbox with %s', async mode => {
    provider(async () => session(async function* () { yield end; }));
    const { run } = await runFixture(false);
    const outer = new AbortController();
    const check = {
      workspace: { id: 'file', kind: 'file-match', path: 'missing', exists: false },
      replay: { id: 'cmd', kind: 'command', command: [process.execPath, '-e', 'process.exit(0)'], runOnFrozenSnapshot: true },
      judge: { id: 'review', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] },
    }[phase];
    await write(root, 'review.json', { ...suiteDoc, cases: [{ id: 'one', prompt: 'start', checks: [check] }] });
    if (phase === 'judge') {
      vi.spyOn(judges, 'judge').mockResolvedValueOnce(mode === 'normal' ? { status: 'pass' } : {
        status: 'error', code: 'processCleanupUnconfirmed', diagnostic: 'cleanup', usage: {},
      });
    } else if (mode !== 'normal') {
      const cleanup = new ProviderProcessCleanupError('cleanup', undefined);
      if (phase === 'workspace') vi.spyOn(files, 'restore').mockRejectedValueOnce(cleanup);
      else vi.spyOn(transport, 'execute').mockRejectedValueOnce(cleanup);
    }
    const { failed, busy } = failRemovalOnce('aw-trial-', () => {
      if (mode === 'SIGINT') outer.abort('SIGINT');
    });
    const pending = regrade(run, {
      suite: [path.join(root, 'review.json')], gradeId: 'again', judge: agent, concurrency: 1, signal: outer.signal,
    });
    if (mode === 'SIGINT') await expectCleanupAbort(path.join(run, 'grades/again'), pending);
    else if (mode === 'normal' && phase !== 'replay') await expect(pending).rejects.toBe(busy);
    else expect((await pending).trials[0].checks).toMatchObject([{
      status: 'error', code: mode === 'normal' ? 'mechanicalCheckFailed' : 'processCleanupUnconfirmed',
    }]);
    expect(failed).toHaveBeenCalledOnce();
  });
}

for (const phase of ['trial', 'compare'] as const) {
  it.each(['normal', 'cleanup', 'SIGINT', 'throw'])('preserves ' + phase + ' close result on busy sandbox with %s', async mode => {
    const outer = new AbortController();
    const cleanup = new ProviderProcessCleanupError('cleanup', undefined);
    provider(async () => {
      const current = session(async function* () {
        yield { ...end, structuredOutput: { winner: 'tie', rationale: 'equal', keyDifferences: [] } };
      }, mode === 'normal');
      if (mode === 'throw') current.close = async () => { throw cleanup; };
      return current;
    });
    const { failed, busy } = failRemovalOnce('aw-trial-', () => {
      if (mode === 'SIGINT') outer.abort('SIGINT');
    });
    const pending = phase === 'trial' ? runFixture(false, outer.signal) : structuredSession({
      schema: 'compare', agent, root, timeoutMs: 5000, signal: outer.signal, requiredSafety: 'enforced', prompt: () => 'compare',
    });
    if (mode === 'normal') await expect(pending).rejects.toBe(busy);
    else if (mode === 'throw') await expect(pending).rejects.toBe(cleanup);
    else if (phase === 'compare') await expect(pending).resolves.toMatchObject({ status: 'error', code: 'processCleanupUnconfirmed' });
    else if (mode === 'SIGINT') await expectCleanupAbort(path.join(root, 'run'), pending);
    else await expect(pending).resolves.toMatchObject({
      trials: Array.from({ length: 4 }, () => ({ code: 'processCleanupUnconfirmed', meta: { cleanupConfirmed: false } })),
    });
    expect(failed).toHaveBeenCalledOnce();
  });
}

it.each([true, false])('preserves unconfirmed trial cleanup with SIGINT=%s', async cancel => {
  const outer = new AbortController();
  provider(async () => session(async function* () {
    if (cancel) outer.abort('SIGINT');
    yield end;
  }, false));
  const pending = runFixture(false, outer.signal);
  if (cancel) return expectCleanupAbort(path.join(root, 'run'), pending);
  const { trials } = await pending;
  expect(trials).toHaveLength(4);
  for (const trial of trials) expect(trial).toMatchObject({
    status: 'error', code: 'processCleanupUnconfirmed', meta: { cleanupConfirmed: false },
  });
});

it('prefers cleanup over an earlier rejected trial worker', async () => {
  const cleanup = new ProviderProcessCleanupError('cleanup', undefined);
  vi.spyOn(trial, 'runTrial').mockRejectedValueOnce(new Error('ordinary')).mockRejectedValueOnce(cleanup);
  await expect(runFixture(false, undefined, 2)).rejects.toBe(cleanup);
});

it.each(['first', 'next', 'none'])('preserves regrade cleanup when cancelled at %s check', async cancelAt => {
  const outer = new AbortController();
  let order = 0;
  provider(async ({ model }) => {
    if (model === 'subject') return session(async function* () { yield end; });
    const turn = ++order;
    return session(async function* () {
      if (cancelAt === ['first', 'next'][turn - 1]) outer.abort('SIGINT');
      yield { ...end, structuredOutput: { verdict: 'pass', score: 5, evidence: 'ok' } };
    }, turn !== 1);
  });
  const { run } = await runFixture(false);
  const suite = path.join(root, 'review.json');
  await write(root, 'review.json', { ...suiteDoc, cases: [{
    id: 'one', prompt: 'start',
    checks: ['review', 'verify'].map(id => ({ id, kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] })),
  }] });
  const pending = regrade(run, { suite: [suite], gradeId: 'again', judge: agent, signal: outer.signal });
  if (cancelAt !== 'none') return expectCleanupAbort(path.join(run, 'grades/again'), pending);
  const { trials } = await pending;
  expect(trials).toHaveLength(4);
  expect(trials[0].checks[0]).toMatchObject({ status: 'error', code: 'processCleanupUnconfirmed' });
  expect(trials[1].status).toBe('passed');
});

it.each(['AB', 'BA', 'next', 'none'])('preserves comparison cleanup when cancelled at %s', async cancelAt => {
  const outer = new AbortController();
  let order = 0;
  provider(async ({ model }) => {
    if (model === 'subject') return session(async function* () { yield end; });
    const turn = ++order;
    const failed = turn === (cancelAt === 'BA' ? 2 : 1);
    return session(async function* () {
      if (cancelAt === ['AB', 'BA', 'next'][turn - 1]) outer.abort('SIGTERM');
      yield { ...end, structuredOutput: { winner: 'tie', rationale: 'equal', keyDifferences: [] } };
    }, !failed);
  });
  const { run } = await runFixture(false);
  const pending = compareRuns(run, { judge: agent, concurrency: 1, signal: outer.signal });
  if (cancelAt !== 'none') return expectCleanupAbort(path.join(run, 'comparisons/c1'), pending);
  const { summary, comparison } = await pending;
  expect(summary).toMatchObject({ totalPairs: 2, errorPairs: 1, validPairs: 1 });
  expect(comparison.pairs[0].diagnostics).toEqual(['AB: processCleanupUnconfirmed']);
});

it.each([true, false])('preserves thrown comparison cleanup with cancellation=%s', async cancel => {
  const outer = new AbortController();
  const cleanup = new ProviderProcessCleanupError('private-cleanup', undefined);
  provider(async ({ model }) => {
    const current = session(async function* () { yield end; });
    if (model !== 'subject') current.close = async () => {
      if (cancel) outer.abort('SIGINT');
      throw cleanup;
    };
    return current;
  });
  const { run } = await runFixture(false);
  const flush = vi.fn(async () => { throw new Error('cache unavailable'); });
  if (cancel) vi.spyOn(usage, 'usageBatch').mockReturnValue({ record: undefined, flush });
  const pending = compareRuns(run, { judge: agent, concurrency: 1, signal: outer.signal });
  if (cancel) {
    await expect(pending).rejects.toBe(cleanup);
    expect(flush).toHaveBeenCalledOnce();
    return;
  }
  const { comparison } = await pending;
  expect(comparison.pairs[0].diagnostics).toEqual(['AB: processCleanupUnconfirmed', 'BA: processCleanupUnconfirmed']);
});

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
