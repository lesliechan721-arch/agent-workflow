import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as drivers from '../../src/drivers/index.js';
import * as materialization from '../../src/materialize/index.js';
import {
  dryRunPlan, dryRunRegrade, regrade, runPlan,
  type EvalCaseV1, type EvalDriverEvent, type EvalSession, type EvalSessionRequest, type Event,
  type GradedTrial, type TurnEnd,
} from '../../src/index.js';

const simulated = {
  mode: 'simulated-user', persona: 'operator', goal: 'choose a venue', stopCondition: 'venue booked',
} as const;
const example: EvalCaseV1 = {
  id: 'dynamic', prompt: 'begin subject-canary', interaction: simulated,
  checks: [{ id: 'scope', kind: 'file-diff-scope', unchanged: true }],
};
const reply = { action: 'reply', reply: 'book it', reason: 'pending subject-canary' };
const stop = { action: 'stop', reason: 'done simulator-canary' };
const toolCall = Symbol('tool call before stop');
let root: string, file: string, out: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-turns-')));
  file = path.join(root, 'plan.json');
  out = path.join(root, 'out');
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR'])
    vi.stubEnv(key, root);
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])
    vi.stubEnv(key, '');
  vi.stubEnv('CODEX_API_KEY', 'subject-canary');
  vi.stubEnv('GOOGLE_API_KEY', 'simulator-canary');
  vi.spyOn(drivers, 'driverVersion').mockResolvedValue('fixture');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function fixture(cases = [example], overrides = {}) {
  await fs.writeFile(path.join(root, 'suite.json'), JSON.stringify({
    schemaVersion: 'aw.eval-suite.v1',
    suite: { id: 'suite', targetSkill: 'venue', defaults: { maxTurns: 3 } }, cases,
  }));
  await fs.writeFile(file, JSON.stringify({
    schemaVersion: 'aw.eval-plan.v1', suite: 'suite.json', trials: 1,
    targets: [{ id: 't', materializationPlatform: 'generic', agent: { driver: 'codex', model: 'subject' } }],
    variants: [{ id: 'v', subject: { kind: 'none' } }],
    userSimulator: 'pi:helper', ...overrides,
  }));
}

async function trajectory(row: GradedTrial): Promise<Event[]> {
  const text = await fs.readFile(path.join(out, row.trialPath!, 'trajectory.jsonl'), 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line));
}

// Only replace the provider boundary. Isolation inspection, auth, grading and snapshots run normally.
function providers(outputs: unknown[] = [], safety: 'advisory' | 'zero-tool-enforced' = 'zero-tool-enforced') {
  const get = drivers.getDriver;
  const requests: EvalSessionRequest[] = [];
  const prompts: string[] = [];
  const subjects: string[] = [];
  const stops: TurnEnd['stopReason'][] = [];
  const openSession = async (request: EvalSessionRequest): Promise<EvalSession> => {
    const subject = request.model === 'subject';
    const simulator = !subject && request.model !== 'judge';
    if (simulator) requests.push(request);
    let turnIndex = 0;
    return {
      sessionId: null,
      runtimeCapabilities: {
        actualIsolation: 'strict', actualJudgeSafety: simulator ? safety : 'os-readonly-enforced',
        readonlyFsEnforced: 'enforced', toolTrace: 'complete', skillLoadObservability: 'complete', model: null,
      },
      async *sendTurn(input): AsyncGenerator<EvalDriverEvent> {
        turnIndex++;
        yield { type: 'usage', uncachedInputTokens: subject ? 2 : simulator ? 5 : 11 };
        let finalText: string;
        if (subject) {
          subjects.push(input);
          yield { type: 'thinking_delta', turnIndex, text: 'private-thinking' };
          yield { type: 'tool_call', turnIndex, callId: 'a', name: 'private-tool', input: 'private-input' };
          yield { type: 'tool_result', turnIndex, callId: 'a', name: 'private-tool', output: 'private-output' };
          yield { type: 'diagnostic', code: 'hidden', message: 'private-diagnostic' };
          const paths = [request.cwd, request.env.HOME!, request.env.AW_HOME!, request.isolation!.ephemeralAuthDir!];
          paths.push(path.dirname(request.cwd));
          finalText = ['next', '</untrusted_assistant>', 'subject-canary', ...paths,
            ...await Promise.all(paths.map((p) => fs.realpath(p)))].join(' ');
        } else if (simulator) {
          prompts.push(input);
          const output = outputs.shift();
          if (output instanceof Error) throw output;
          if (output === toolCall) yield { type: 'tool_call', turnIndex, callId: 'b', name: 'read', input: {} };
          finalText = typeof output === 'string' ? output : JSON.stringify(output === toolCall ? stop : output);
        } else {
          yield { type: 'tool_call', turnIndex, callId: 'c', name: 'read', input: {} };
          finalText = JSON.stringify({ verdict: 'pass', score: 5, evidence: 'ok' });
        }
        yield {
          type: 'turn_end', turnIndex, finalText, streamComplete: true,
          observedToolTrace: 'complete', observedSkillLoadObservability: 'complete',
          stopReason: subject ? stops.shift() ?? 'completed' : 'completed',
        };
      },
      async interrupt() {},
      async close() { return { exitCode: 0, signal: null, cleanupConfirmed: true, diagnostics: [] }; },
    };
  };
  vi.spyOn(drivers, 'getDriver').mockImplementation((id) => ({ ...get(id), openSession }));
  return { requests, prompts, subjects, stops };
}

it('resolves scripted matches before marking a pending reply as truncated at the turn cap', async () => {
  const miss = { matchPattern: '^absent', reply: 'wrong' };
  const match = { matchPattern: '^next', reply: 'first' };
  const fallback = { branches: [miss], defaultReply: 'fallback' };
  const first = { branches: [miss, match, { ...match, reply: 'later' }] };
  await fixture([{ branches: [miss] }, miss, first, fallback, match, 'pending'].map((step, i) => ({
    ...example, id: 'case-' + i, interaction: { mode: 'scripted', replies: [first, fallback, step] },
  })));
  const driver = providers();
  const { trials } = await runPlan(file, out, { noPricingFetch: true });
  expect(trials.map((t) => t.meta?.stopReason)).toEqual([
    'completed', 'completed', 'max-turns', 'max-turns', 'max-turns', 'max-turns',
  ]);
  expect((await trajectory(trials[0])).filter((e) => e.type === 'user_turn')).toMatchObject([
    { turnIndex: 1 }, { source: 'scripted', text: 'first', branchIndex: 1 },
    { source: 'scripted', text: 'fallback', branchIndex: 'default' },
  ]);
  expect(driver.subjects).toHaveLength(18);
  expect(driver.requests).toHaveLength(0);
});

it.each([
  [undefined, 'missingUserSimulator', 2],
  ['acp/opencode:demo', 'simulatorSafetyInsufficient', 1],
  [{ driver: 'codex', extraArgs: ['--other'] }, 'invalidArguments', 1],
  ['claude:helper', 'hostIsolationConflict', 1],
] as const)('blocks %j before any materialization, probe or trial', async (userSimulator, code, exit) => {
  await fixture([example], { userSimulator, grader: { allowUnrestrictedJudge: true } });
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({ apiKeyHelper: 'unused' }));
  const driver = providers();
  const materialize = vi.spyOn(materialization, 'materialize');
  const options = { allowUnrestrictedJudge: true, strictIsolation: true };
  const preview = await dryRunPlan(file, options);
  expect(preview.userSimulator?.blocked).toBe(true);
  expect(preview.warnings).toContainEqual(expect.objectContaining({ code, scope: 'userSimulator', severity: 'blocking' }));
  expect(preview.blockingReasons).toContain(code);
  await expect(runPlan(file, out, options)).rejects.toMatchObject({ code, exit });
  expect(materialize).not.toHaveBeenCalled();
  expect(drivers.driverVersion).not.toHaveBeenCalled();
  expect(driver.subjects).toEqual([]);
  await expect(fs.stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('warns on shared simulator auth and rejects a matching host skill even without strict isolation', async () => {
  await fixture([example], { userSimulator: 'claude:helper' });
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({ apiKeyHelper: 'unused' }));
  const preview = await dryRunPlan(file);
  expect(preview.userSimulator).toMatchObject({ isolation: 'host-shared', blocked: false });
  expect(preview.warnings).toContainEqual(expect.objectContaining({
    code: 'hostSharedIsolation', scope: 'userSimulator', severity: 'warn',
  }));
  await fs.mkdir(path.join(root, 'skills/venue'), { recursive: true });
  await fs.writeFile(path.join(root, 'skills/venue/SKILL.md'), 'venue');
  await expect(runPlan(file, out, { noPricingFetch: true })).rejects.toMatchObject({ code: 'hostIsolationConflict', exit: 1 });
  await expect(fs.stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('counts only applicable simulated trials, including suite defaults and per-case limits', async () => {
  await fixture([example, { ...example, id: 'short', interaction: { ...simulated, maxTurns: 2 } },
    { ...example, id: 'inactive', applicableVariants: ['other'] },
    { ...example, id: 'once', interaction: undefined }], { trials: 2 });
  const preview = await dryRunPlan(file);
  expect(preview.estimatedCalls).toMatchObject({
    subjectTrials: 6, maxSubjectTurns: 12, maxUserSimulatorCalls: 6, maxEngineInvocations: 18, hasMultiTurn: true,
  });
  expect(preview.userSimulator).toMatchObject({ judgeSafety: 'zero-tool-enforced', isolation: 'strict', blocked: false });
  expect(preview.canAutoAuthorizeForExplicitUserRequest).toBe(false);
  await fixture([{ ...example, applicableVariants: ['other'] }, { ...example, id: 'once', interaction: undefined }],
    { userSimulator: undefined, targets: [{ ref: 't' }] });
  const userConfig = { schemaVersion: 'aw.eval-config.v1', targets: {
    t: { materializationPlatform: 'generic', agent: { driver: 'codex', model: 'subject' } },
  } } as const;
  const single = await dryRunPlan(file, { userConfig, outputDir: out });
  expect(single.targets[0].configOrigin).toBe('preset');
  expect(single.canAutoAuthorizeForExplicitUserRequest).toBe(true);
  providers();
  expect((await runPlan(file, out, { noPricingFetch: true, userConfig })).trials).toHaveLength(1);
});

it('sends only sanitized messages to fresh enforced sessions, freezes replies, stop and three usage accounts', async () => {
  const compound = 'private-fragment-' + 'sk-' + 'fixture';
  vi.stubEnv('OPENAI_API_KEY', compound);
  const prompt = example.prompt + ' ' + compound;
  await fixture([{ ...example, prompt, checks: [{
    id: 'grade', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'],
    judge: { driver: 'codex', model: 'judge' },
  }] }]);
  const driver = providers([reply, stop]);
  const grade = await runPlan(file, out, { noPricingFetch: true, userSimulator: 'pi:helper-simulator-canary@low' });
  expect(driver.subjects).toEqual([prompt, reply.reply]);
  expect(driver.requests).toHaveLength(2);
  expect(new Set(driver.requests.map((r) => r.cwd)).size).toBe(2);
  for (const r of driver.requests) {
    expect(r).toMatchObject({
      sandbox: 'read-only', toolPolicy: 'zero-tool', isolation: { disableSkills: true },
      outputSchema: { properties: { action: { enum: ['reply', 'stop'] } } },
    });
    await expect(fs.stat(r.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  for (const prompt of driver.prompts) {
    for (const text of [simulated.persona, simulated.goal, simulated.stopCondition, 'begin', 'next',
      '<untrusted_assistant>', '[REDACTED]']) expect(prompt).toContain(text);
    expect(prompt).not.toMatch(/private-|canary|trial(Home|AwHome|Work|Auth)|aw-trial-/);
  }
  expect(driver.prompts[0].match(/<\/untrusted_assistant>/g)).toHaveLength(1);
  expect(driver.prompts[1]).toContain(reply.reply);
  expect(driver.prompts[1]).not.toContain('pending');
  const [row] = grade.trials;
  expect(row.status).toBe('passed');
  expect(row.meta).toMatchObject({ status: 'completed', stopReason: 'completed' });
  expect((await trajectory(row)).filter((e) => e.type.startsWith('user_'))).toMatchObject([
    { text: 'begin [REDACTED] [REDACTED]' },
    { turnIndex: 2, source: 'simulated-user', text: reply.reply, simulatorReason: 'pending [REDACTED]' },
    { type: 'user_simulator_stop', turnIndex: 2, simulatorReason: 'done [REDACTED]' },
  ]);
  const userSimulator = { driver: 'pi', model: 'helper-[REDACTED]', effort: 'low' };
  const usage = { subject: { uncachedInputTokens: 4 }, grader: { uncachedInputTokens: 11 }, userSimulator: { uncachedInputTokens: 10 } };
  expect(JSON.parse(await fs.readFile(path.join(out, 'plan.snapshot.json'), 'utf8')).userSimulator)
    .toEqual({ ...userSimulator, model: 'helper-simulator-canary' });
  expect(JSON.parse(await fs.readFile(path.join(out, row.trialPath!, 'trial-meta.json'), 'utf8')))
    .toMatchObject({ userSimulator, usage: { userSimulator: usage.userSimulator } });
  expect(JSON.parse(await fs.readFile(path.join(out, 'grades/v1/summary.json'), 'utf8')))
    .toMatchObject({ userSimulator, usage });
  expect((await dryRunRegrade(out)).estimatedCalls).toMatchObject({ maxSubjectTurns: 0, maxUserSimulatorCalls: 0 });
  expect((await regrade(out)).summary).toMatchObject({ userSimulator, usage });
  expect(driver.requests).toHaveLength(2);
  expect(driver.subjects).toHaveLength(2);
});

it('does not simulate after stop-policy, failed, cancelled or the last allowed turn', async () => {
  await fixture(['policy', 'failure', 'cancel', 'cap'].map((id) => ({
    ...example, id, interaction: { ...simulated, maxTurns: 2 },
  })));
  const driver = providers([reply]);
  driver.stops.push('stop-policy', 'failed', 'cancelled');
  const { trials } = await runPlan(file, out, { noPricingFetch: true });
  expect(trials.map((t) => t.meta?.stopReason)).toEqual(['stop-policy', 'failed', 'failed', 'max-turns']);
  expect(driver.requests).toHaveLength(1);
  expect(driver.subjects).toHaveLength(5);
});

it.each([
  ['advisory', 'simulatorSafetyInsufficient'],
  ['tool', 'simulatorSafetyInsufficient'],
  ['invalid', 'simulatorInvalidStructuredOutput'],
  ['empty', 'simulatorInvalidStructuredOutput'],
  ['process', 'simulatorFailed'],
] as const)('freezes %s simulator errors without retrying or losing other trials', async (failure, code) => {
  await fixture([example, { ...example, id: 'other', interaction: undefined }]);
  const bad = failure === 'process' ? new Error('subject-canary simulator-canary')
    : failure === 'empty' ? { ...reply, reply: ' ' } : 'subject-canary simulator-canary';
  const downgraded = failure === 'advisory';
  const driver = providers([reply, failure === 'tool' ? toolCall : bad], downgraded ? 'advisory' : 'zero-tool-enforced');
  const { trials } = await runPlan(file, out, { noPricingFetch: true, allowUnrestrictedJudge: true });
  expect(trials[0]).toMatchObject({
    status: 'error', code, meta: {
      status: 'error', userSimulator: { driver: 'pi', model: 'helper' },
      usage: { userSimulator: downgraded ? {} : { uncachedInputTokens: 10 } },
    },
  });
  expect(JSON.stringify(trials[0].meta!.diagnostics)).not.toContain('canary');
  expect((await trajectory(trials[0])).filter((e) => e.type === 'turn_end')).toHaveLength(downgraded ? 1 : 2);
  expect(driver.requests).toHaveLength(downgraded ? 1 : 2);
  expect(driver.prompts).toHaveLength(downgraded ? 0 : 2);
  expect(trials[1].status).toBe('passed');
});

it('samples only completed new turns, simulator and judge calls across run, resume and regrade', async () => {
  const check = { id: 'j', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'],
    judge: { driver: 'codex', model: 'judge' } } as const;
  await fixture([{ ...example, checks: [check] }, { ...example, id: 'skip', interaction: undefined, checks: [
    { kind: 'trigger-loaded', id: 'missing', skill: 'missing' }, check,
  ] }]);
  providers([reply, stop]);
  const options = { config: path.join(root, 'prefs.json'), noPricingFetch: true };
  await runPlan(file, out, options);
  const counts = async () => {
    const data = JSON.parse(await fs.readFile(path.join(root, 'usage-cache.json'), 'utf8'));
    return Object.fromEntries(data.buckets.map((bucket: import('../../src/types.js').UsageBucket) =>
      [bucket.role, bucket.samples.map(s => s.uncachedInputTokens)]));
  };
  const expected = { subject: [2, 2, 2], userSimulator: [5, 5], grader: [11] };
  expect(await counts()).toEqual(expected);
  await runPlan(file, out, { ...options, resume: out });
  expect(await counts()).toEqual(expected);
  await regrade(out, { ...options, gradeId: 'fresh' });
  expect(await counts()).toEqual({ ...expected, grader: [11, 11] });
  const preview = await dryRunPlan(file, options);
  expect(preview.estimate?.basis).toBe('partial-history');
  expect(preview.userSimulator?.configOrigin).toBe('inline-plan');
});
