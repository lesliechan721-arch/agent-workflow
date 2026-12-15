import { expect, it } from 'vitest';
import { checkIdentities, parseSuite, parseAgent, parsePlan } from '../../src/index.js';

const suite = (path: string) => ({
  schemaVersion: 'aw.eval-suite.v1',
  suite: { id: 'demo' },
  cases: [{ id: 'one', prompt: 'p', checks: [{ id: 'a', kind: 'file-match', path }] }],
});
it('rejects ambiguous identities and protected paths before opening a workspace', () => {
  expect(() =>
    checkIdentities([
      { caseDir: 'a', caseKey: 's::1' },
      { caseDir: 'A', caseKey: 's::2' },
    ]),
  ).toThrow();
  for (const name of [
    '../a',
    'c:/data',
    '.git/hooks/a',
    '.agents/b',
    '.codex/c',
    '.github/skills/d',
    'a/../b',
  ]) {
    expect(() => parseSuite(suite(name)), name).toThrow();
  }
  expect(() => parseSuite({ ...suite('x'), 'cases?': [] })).toThrow();
});
it('keeps target platform independent of agent and rejects inconsistent plans', () => {
  const plan = {
    schemaVersion: 'aw.eval-plan.v1',
    suite: 's',
    trials: 3,
    targets: [{ id: 't', agent: parseAgent('acp/agy:a/b'), materializationPlatform: 'generic' }],
    variants: [{ id: 'v', subject: { kind: 'none' } }],
  };
  expect(parsePlan(plan).cells).toMatchObject([{ variant: 'v', target: 't' }]);
  expect(parseAgent('pi:google/x')).toEqual({ driver: 'pi', model: 'google/x' });
  expect(() => parseAgent('codex/agy:x')).toThrow();
  expect(() => parsePlan({ ...plan, cells: [{ id: 'a', variant: 'z', target: 't' }] })).toThrow();
  expect(() =>
    parsePlan({
      ...plan,
      variants: [{ id: 'v', subject: { kind: 'aw-plugins', plugins: { a: { token: 'x' } } } }],
    }),
  ).toThrowError(expect.objectContaining({ code: 'sensitiveConfigRejected', exit: 3 }));
});

import { isolatedEnv } from '../../src/index.js';
it('replaces mixed-case host overrides and discards ambient Git and AW contexts', () => {
  const names = [
    'HOME',
    'Aw_Home',
    'uSerProFile',
    'ApPdata',
    'localAPPDATA',
    'GROK_HOME',
    'CODEX_HOME',
    'PI_CODING_AGENT_DIR',
    'COPILOT_HOME',
    'CLAUDE_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'GIT_ASKPASS',
    'AW_NATIVE_TOOL_CONTEXT',
  ];
  const env = isolatedEnv(Object.fromEntries(names.map((key) => [key, 'canary'])), 'home', 'aw', 'auth');
  expect(Object.values(env)).not.toContain('canary');
  expect(env).toMatchObject({
    USERPROFILE: 'home',
    HOME: 'home',
    AW_HOME: 'aw',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
  });
});

import { aggregate, trialStatus } from '../../src/index.js';
it('retains the worst observation per axis across all turns', () => {
  const initial = { toolTrace: 'complete', skillLoadObservability: 'complete' } as const;
  const result = aggregate(initial, [
    {
      observedToolTrace: 'partial',
      observedSkillLoadObservability: 'none',
      streamComplete: false,
      stopReason: 'completed',
    },
    {
      observedToolTrace: 'complete',
      observedSkillLoadObservability: 'complete',
      streamComplete: true,
      stopReason: 'stop-policy',
    },
  ]);
  expect(result).toEqual({
    effectiveObservability: { toolTrace: 'partial', skillLoadObservability: 'none' },
    streamComplete: false,
    truncatedByStopPolicy: true,
  });
});
it('uses required errors, failures and unscored in that order', () => {
  const checks = [
    { required: false, status: 'error' },
    { required: true, status: 'pass' },
  ] as Parameters<typeof trialStatus>[0];
  expect(trialStatus(checks)).toBe('passed');
  for (const [status, result] of [
    ['unscored', 'unscored'],
    ['fail', 'failed'],
    ['error', 'error'],
  ] as const) {
    checks.push({ required: true, status });
    expect(trialStatus(checks)).toBe(result);
  }
});

import { passMetrics, summarize, type GradedTrial } from '../../src/index.js';
it('excludes errors, retains coverage, and samples without replacement', () => {
  const rows = (['passed', 'passed', 'failed'] as const).map((status, i): GradedTrial => ({
    status,
    attempt: i + 1,
    caseKey: 's::a',
    cellId: 'v',
    checks: [],
    gradingDigest: 'x',
  }));
  expect(summarize(rows, 3)).toMatchObject({
    validPassRate: 2 / 3,
    passAtK: 1,
    passPowerK: 0,
    eligibleCases: 1,
  });
  rows[2].status = 'error';
  expect(summarize(rows, 3)).toMatchObject({
    validPassRate: 1,
    passAtK: null,
    passPowerK: null,
    eligibleCases: 0,
    errorCount: 1,
  });
  expect(passMetrics(5, 2, 2).passAtK).toBeCloseTo(0.7);
  expect(passMetrics(5, 2, 2).passPowerK).toBeCloseTo(0.1);
});

import { eventCheck, renderHtmlReport, type Event, type HtmlReportModel } from '../../src/index.js';
it('scores witnessed effects but requires the full tail for exact or negative assertions', () => {
  const events: Event[] = [
    { type: 'tool_call', name: 'read', input: {}, callId: '1', turnIndex: 1 },
    { type: 'skill_load', skillName: 'demo', source: 'file-read', turnIndex: 1 },
  ];
  const obs = aggregate({ toolTrace: 'complete', skillLoadObservability: 'complete' }, [
    {
      observedToolTrace: 'complete',
      observedSkillLoadObservability: 'complete',
      streamComplete: true,
      stopReason: 'completed',
    },
  ]);
  const tail = { ...obs, truncatedByStopPolicy: true };
  const skill = { kind: 'trigger-loaded', id: 'a', skill: 'demo' } as const;
  const call = { kind: 'tool-trace', id: 't' } as const;
  expect(eventCheck(skill, events, tail).status).toBe('pass');
  expect(eventCheck({ ...skill, expectedLoaded: false }, events, tail).status).toBe('fail');
  expect(eventCheck(skill, [], tail).code).toBe('truncatedByStopPolicy');
  expect(eventCheck({ ...skill, expectedLoaded: false }, [], obs).status).toBe('pass');
  expect(eventCheck({ ...skill, expectedLoadedSkills: ['demo'] }, events, tail).status).toBe('unscored');
  expect(eventCheck({ ...skill, expectedLoadedSkills: ['demo'] }, events, obs).status).toBe('pass');
  expect(eventCheck({ ...skill, expectedLoadedSkills: [] }, events, obs).status).toBe('fail');
  expect(eventCheck({ ...call, maxCalls: 0 }, events, tail).status).toBe('fail');
  expect(eventCheck({ ...call, mustCall: ['read'] }, events, tail).status).toBe('pass');
  expect(eventCheck({ ...call, forbidCall: ['read'] }, events, tail).status).toBe('fail');
  expect(eventCheck({ ...call, maxCalls: 1 }, events, { ...obs, streamComplete: false }).code).toBe(
    'observabilityGap',
  );
});
it('round trips hostile HTML as inert JSON in an offline document', () => {
  const runName = '</script><img src=x onerror=alert(1)>&\u2028\u2029';
  const doc = renderHtmlReport({
    runName,
    gradeId: 'v1',
    availableGrades: [],
    grades: [],
    columns: [],
    evidence: {},
  } satisfies HtmlReportModel);
  const data = doc.match(/<script[^>]*application\/json[^>]*>([\s\S]*?)<\/script>/)?.[1]!;
  expect(data).not.toMatch(/[<>&\u2028\u2029]/);
  expect(JSON.parse(data).runName).toBe(runName);
  expect(doc).not.toContain('<img');
});

import { parseMaterialization } from '../../src/index.js';
it('rejects counterfeit success, missing runtime templates and malformed AW envelopes', () => {
  const hash = 'sha256:' + '1'.repeat(64);
  const data = {
    dataSchemaVersion: 'aw.eval-materialize.v1',
    platform: 'generic',
    scope: 'project',
    runtimeMode: 'executable-aw-home',
    workspaceTemplateDir: 'workspace',
    materializationDigest: hash,
    resolvedPlugins: [{ pluginName: 'a', version: '1', sourceDigest: hash, configDigest: hash }],
    materializedSkills: [],
    ablatedSkills: [],
  };
  const env = {
    schemaVersion: 2,
    command: 'dev.eval.materialize',
    status: 'success',
    diagnostics: [],
    nextActions: [],
    data,
  };
  const spec = { kind: 'aw-plugins', plugins: { a: {} }, runtimeMode: 'executable-aw-home' } as const;
  expect(() => parseMaterialization(env, 0, 'generic', spec)).toThrow();
  const ready = {
    ...env,
    data: {
      ...data,
      executableAwHomeTemplate: {
        awHomeTemplateDir: 'home',
        commandSelectors: ['s'],
        sourceId: 'x',
        requiresAwOnPath: true,
      },
    },
  };
  expect(() => parseMaterialization(ready, 0, 'generic', { ...spec, ablateSkills: ['x'] })).toThrowError(
    expect.objectContaining({ code: 'ablationVerificationFailed' }),
  );
  expect(() => parseMaterialization({ ...ready, schemaVersion: 1 }, 0, 'generic', spec)).toThrow();
  expect(() => parseMaterialization(ready, 1, 'generic', spec)).toThrow();
});

it.each([
  ['s:', 'x'],
  ['s', ':x'],
])('rejects ambiguous case key components %s and %s', (s, x) => {
  const input = suite('x');
  input.suite.id = s;
  input.cases[0].id = x;
  expect(() => parseSuite(input)).toThrow();
});

it('requires a scoring check even when optional checks exist', () => {
  const input = suite('x');
  Object.assign(input.cases[0].checks[0], { required: false });
  expect(() => parseSuite(input)).toThrow();
});
it('does not count a frozen optional-only error as a pass', () => {
  expect(trialStatus([{ required: false, status: 'error' }])).toBe('unscored');
});
