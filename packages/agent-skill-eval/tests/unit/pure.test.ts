import { expect, it } from 'vitest';
import { checkIdentities, parseSuite, parseAgent, parsePlan, resolveAcpPreset } from '../../src/index.js';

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

it('parses effort at the last separator and normalizes command-backed ACP', () => {
  expect(parseAgent('pi:vendor/name@v1@high')).toEqual({
    driver: 'pi',
    model: 'vendor/name@v1',
    effort: 'high',
  });
  for (const spec of ['pi:m@-x', 'pi:m@', 'pi:@x', 'pi:-x', 'pi:x@a+b', 'acp/unknown:x'])
    expect(() => parseAgent(spec)).toThrowError(expect.objectContaining({ exit: 2 }));
  expect(resolveAcpPreset({ acpCommand: ['node'] })).toBe('custom');
  expect(resolveAcpPreset({ acpPreset: 'custom' })).toBe('custom');
  expect(resolveAcpPreset({})).toBe('agy');
  const raw = { driver: 'acp', acpPreset: 'agy', acpCommand: ['node'] };
  const plan = {
    schemaVersion: 'aw.eval-plan.v1',
    trials: 1,
    suite: 's',
    targets: [{ id: 'a', agent: raw, materializationPlatform: 'generic' }],
    variants: [{ id: 'v', subject: { kind: 'none' } }],
  };
  expect(parsePlan(plan).targets[0].agent.acpPreset).toBe('custom');
  for (const option of [{ effort: '-x' }, { model: '-flag' }, { model: ' ' }])
    expect(() => parsePlan({ ...plan, grader: { defaultJudge: { driver: 'pi', ...option } } })).toThrow();
});

import path from 'node:path';
import { resolveConfigPath, parseUserConfig } from '../../src/index.js';

it('resolves only fully qualified config paths regardless of host OS', () => {
  const env = { HOME: '/h', XDG_CONFIG_HOME: '/xdg', AW_SKILL_EVAL_CONFIG: '/env' };
  expect(resolveConfigPath({ env }, path.posix)).toEqual({ source: 'env', configPath: '/env' });
  expect(resolveConfigPath({ env, config: '/flag' }, path.posix).source).toBe('flag');
  expect(resolveConfigPath({ env, noConfig: true }, path.posix).configPath).toBeNull();
  expect(resolveConfigPath({ env: { ...env, AW_SKILL_EVAL_CONFIG: '' } }, path.posix).configPath).toBe(
    '/xdg/aw-skill-eval/config.json',
  );
  expect(resolveConfigPath({ env: { HOME: '/h' } }, path.posix).configPath).toBe(
    '/h/.config/aw-skill-eval/config.json',
  );
  expect(resolveConfigPath({ env: { HOME: 'h' } }, path.posix).configPath).toBeNull();
  expect(resolveConfigPath({ env: { AppData: 'D:\\user' } }, path.win32).configPath).toBe(
    'D:\\user\\aw-skill-eval\\config.json',
  );
  for (const file of ['C:foo', '\\foo', '/foo', 'relative']) {
    expect(resolveConfigPath({ env: { APPDATA: file } }, path.win32).configPath).toBeNull();
    expect(() => resolveConfigPath({ env: { AW_SKILL_EVAL_CONFIG: file } }, path.win32)).toThrow();
  }
});

it('rejects unsafe presets without exposing rejected keys or values', () => {
  const base = { schemaVersion: 'aw.eval-config.v1' };
  for (const value of [
    'sk-canary',
    'ghp_canary',
    'ghr_canary',
    'github_pat_canary',
    'Bearer canary',
    'https://u:canary@host',
    'https://:canary@host',
    'https://canary@host',
    'Authorization: canary',
    '"refresh_token": "canary"',
    '--private-key canary',
  ]) {
    expect(redactor()(value)).not.toContain('canary');
    for (const input of [{ [value]: true }, { defaultJudge: { driver: 'pi', model: value } }])
      expect(() => parseUserConfig({ ...base, ...input })).toThrowError(
        expect.objectContaining({
          code: 'sensitiveConfigRejected',
          exit: 3,
          message: expect.not.stringContaining('canary'),
        }),
      );
  }
  for (const extra of [
    { acpCommand: ['x'] },
    { extraArgs: ['x'] },
    { acpPreset: 'custom' },
    { effort: '-x' },
  ])
    expect(() =>
      parseUserConfig({ ...base, defaultJudge: { driver: 'acp', model: 'm', ...extra } }),
    ).toThrowError(expect.objectContaining({ code: 'invalidConfig', exit: 3 }));
});

import { collectSuiteWarnings } from '../../src/index.js';

it('warns once per early-stopped case with an absence or tail assertion', () => {
  const cases = [
    { kind: 'trigger-loaded', expectedLoaded: false, skill: 'x' },
    { kind: 'trigger-loaded', expectedLoadedSkills: [] },
    { kind: 'tool-trace', forbidCall: ['x'] },
    { kind: 'tool-trace', maxCalls: 0 },
    { kind: 'tool-trace', mustCall: ['x'] },
  ].map((check, i) => ({
    id: String(i),
    prompt: 'p',
    checks: [{ id: 'c', ...check }],
    stopPolicy: { kind: 'after-first-skill-load' },
  }));
  const parsed = parseSuite({
    ...suite('x'),
    cases: [...cases, { ...cases[0], id: 'full', stopPolicy: { kind: 'turn-complete' } }],
  });
  expect(collectSuiteWarnings([parsed]).map((w) => w.ref)).toEqual([
    'demo::0',
    'demo::1',
    'demo::2',
    'demo::3',
  ]);
});

import { judgeAdmission } from '../../src/grader/judge.js';

it('requires effective judge protections even when unrestricted evaluation is enabled', () => {
  expect(judgeAdmission('none', 'none', false, true).blocked).toBe(true);
  expect(judgeAdmission('advisory', 'none', true, true).blocked).toBe(true);
  expect(judgeAdmission('zero-tool-enforced', 'none', false).blocked).toBe(false);
});

it('resolves named references and rejects ambiguous target overrides', () => {
  const userConfig = parseUserConfig({
    schemaVersion: 'aw.eval-config.v1',
    targets: { main: { materializationPlatform: 'generic', agent: { driver: 'acp', model: 'm' } } },
  });
  const input = {
    schemaVersion: 'aw.eval-plan.v1',
    suite: 's',
    trials: 1,
    targets: [{ ref: 'main', id: 'chosen', isolation: 'strict' }],
    variants: [{ id: 'base', subject: { kind: 'none' } }],
    grader: { defaultJudge: 'pi:vendor/m@low' },
  };
  expect(parsePlan(input, { userConfig })).toMatchObject({
    targets: [{ id: 'chosen', isolation: 'strict', agent: { acpPreset: 'agy' } }],
    cells: [{ id: 'base__chosen' }],
    grader: { defaultJudge: { effort: 'low' } },
  });
  for (const names of [['main', 'main'], ['pi:m'], ['toString']])
    expect(() => parsePlan(input, { userConfig, targetOverrides: names })).toThrowError(
      expect.objectContaining({ exit: 2 }),
    );
  expect(() => parsePlan({ ...input, cells: [] }, { userConfig, targetOverrides: ['main'] })).toThrowError(
    expect.objectContaining({ code: 'invalidArguments' }),
  );
});

import { preview } from '../../src/runner/dry-run.js';
it('counts custom commands per role and drops the subject entirely from regrade previews', async () => {
  const target = {
    id: 't',
    materializationPlatform: 'generic',
    agent: { driver: 'acp', acpCommand: ['subject'] },
  } as const;
  const plan = parsePlan({
    schemaVersion: 'aw.eval-plan.v1',
    suite: 's',
    trials: 1,
    targets: [target],
    variants: [{ id: 'v', subject: { kind: 'none' } }],
    grader: { defaultJudge: { driver: 'acp', acpCommand: ['judge'] } },
  });
  const c = {
    caseKey: 's::a',
    maxTurns: 1,
    checks: [
      { kind: 'judge-rubric' as const, id: 'check', criterion: 'ok', evidence: ['final-output'] as const },
    ],
  };
  const work = [{ c, count: 1, cells: plan.cells }];
  const isolation = {
    level: 'host-shared' as const,
    strictRequested: true,
    detectedUserSkills: [],
    conflictingSkills: [],
    blocked: true,
  };
  const run = await preview('run', plan, [], work, [{ ...plan.targets[0], isolation }], {}, []);
  expect(run.sideEffects.acpCommands.map((x) => x.role)).toEqual(['target', 'judge']);
  expect(run.warnings).toContainEqual(
    expect.objectContaining({ code: 'hostSharedIsolation', severity: 'blocking' }),
  );
  const repeat = await preview('regrade', plan, [], work, [], { judge: parseAgent('codex:x') }, []);
  expect(repeat.judges[0]).toMatchObject({ source: 'cli', blocked: false });
  expect(repeat.sideEffects.acpCommands).toEqual([]);
  expect(repeat.canAutoAuthorizeForExplicitUserRequest).toBe(true);
  expect(repeat.estimatedCalls).toMatchObject({ subjectTrials: 0, maxJudgeCalls: 1 });
});

it.each([
  [path.posix, '/root/link/../cfg'],
  [path.win32, 'C:\\root\\missing\\..\\cfg'],
  [path.win32, 'C:/root/link/../cfg'],
] as const)('rejects raw parent segments in both config sources (%#)', (api, file) => {
  for (const input of [{ config: file }, { env: { AW_SKILL_EVAL_CONFIG: file } }])
    expect(() => resolveConfigPath(input, api)).toThrowError(
      expect.objectContaining({ code: 'invalidArguments', exit: 2 }),
    );
});

it('accepts ordinary task and risk names in presets, labels and model paths', () => {
  const agent = { driver: 'pi', model: 'myorg/risk-v1' };
  const config = {
    schemaVersion: 'aw.eval-config.v1',
    judges: { 'risk-control': agent },
    targets: { 'task-runner': { label: 'Task-oriented target', materializationPlatform: 'generic', agent } },
    defaultJudge: { driver: 'codex', model: 'task-codex' },
  };
  expect(parseUserConfig(config)).toEqual(config);
  const report = { config, credentialState: 'present', tokenCount: '10', cellId: 'token::task-codex' };
  expect(scrub(report, redactor())).toEqual(report);
});

it.each([' -evil', 'gpt-6\n--extra', 'a b', 'a\t', 'm\x01', 'm\x7f', 'm\x85'])(
  'rejects whitespace and control characters in model IDs (%j)',
  (model) => {
    expect(() =>
      parseUserConfig({
        schemaVersion: 'aw.eval-config.v1',
        defaultJudge: { driver: 'pi', model },
      }),
    ).toThrowError(expect.objectContaining({ code: 'invalidConfig', exit: 3 }));
    expect(() => parseAgent('pi:' + model)).toThrow();
  },
);

import { redactor, scrub } from '../../src/runner/environment.js';

it('protects the same credential names in presets, fields, assignments and command arguments', () => {
  const names = ['passwd', 'private_key', 'credential', 'authorization', 'refresh-token', 'accessToken', 'apiKey'];
  for (const name of names) {
    const config = { schemaVersion: 'aw.eval-config.v1' };
    const rejected = expect.objectContaining({ code: 'sensitiveConfigRejected', exit: 3 });
    expect(() => parseUserConfig({ ...config, [name]: 'canary' })).toThrowError(rejected);
    const flag = '--' + name;
    const fields = { [name]: 'canary', argv: [flag, 'canary'] };
    expect(scrub(fields, redactor())).toEqual({ [name]: '[REDACTED]', argv: [flag, '[REDACTED]'] });
    for (const label of [name + '=canary', flag + ' canary']) {
      expect(redactor()(label)).toBe(label.replace('canary', '[REDACTED]'));
      const judge = { driver: 'pi', model: 'demo', label };
      expect(() => parseUserConfig({ ...config, judges: { demo: judge } })).toThrowError(rejected);
    }
  }
  expect(redactor()('cupbearer canary')).toBe('cupbearer canary');
  expect(redactor()('Authorization:Bearer canary')).toBe('Authorization:Bearer [REDACTED]');
  expect(redactor()('a'.repeat(20_000) + '://user@host')).toBe('a'.repeat(20_000) + '://[REDACTED]@host');
  // Quoted values containing spaces, escaped quotes, punctuation, or CLI flags must be redacted as a whole.
  expect(redactor()('{"password":"my secret value","note":"visible"}')).toBe(
    '{"password":"[REDACTED]","note":"visible"}',
  );
  expect(redactor()('{"password": "a \\"quoted\\", } secret", "ok": 1}')).toBe(
    '{"password": "[REDACTED]", "ok": 1}',
  );
  expect(redactor()("password='my secret value' other=visible")).toBe("password='[REDACTED]' other=visible");
  expect(redactor()('{"authorization": "Bearer my secret token"}')).toBe(
    '{"authorization": "Bearer [REDACTED]"}',
  );
  expect(redactor()('Authorization: Bearer "my secret token"')).toBe('Authorization: Bearer "[REDACTED]"');
  expect(redactor()('{"token": "sk-abc123 trailing words"}')).toBe('{"token": "[REDACTED]"}');
  expect(redactor()('{"password":"","other":"visible"}')).toBe('{"password":"","other":"visible"}');
  expect(redactor()('password="unclosed secret tail')).toBe('password="[REDACTED]');
  expect(redactor()('--password "my secret value" --flag ok')).toBe('--password [REDACTED] --flag ok');
  expect(redactor()("--token 'my secret value' --flag ok")).toBe('--token [REDACTED] --flag ok');
  expect(redactor()('password="' + 'a'.repeat(20_000))).toBe('password="[REDACTED]');
});

it('scrubs opaque keys and preserves distinct groups and their evidence references', () => {
  const secret = 'opaque-canary-98765';
  const value = {
    cells: { 'sk-en__t': 1, 'sk-fr__t': 2, '[REDACTED]': 3 },
    evidence: { ['trials/' + secret]: { [secret]: secret }, 'trials/sk-fr': { marker: 'other' } },
    trialPath: 'trials/' + secret,
    trials: [{ cellId: 'sk-en__t' }, { cellId: 'sk-fr__t', trialPath: 'trials/sk-fr' }],
  };
  const result = scrub(value, redactor([secret]));
  expect(JSON.stringify(result)).not.toMatch(/canary|sk-en|sk-fr/);
  expect(Object.values(result.cells)).toEqual([1, 2, 3]);
  expect(result.trials.map((t) => t.cellId)).toEqual(Object.keys(result.cells).slice(0, 2));
  expect(result.evidence[result.trialPath]).toEqual({ '[REDACTED]': '[REDACTED]' });
  expect(result.evidence[result.trials[1].trialPath!]).toEqual({ marker: 'other' });
  expect(scrub(value, redactor([secret]))).toEqual(result);
});

it('expands only defaults in a tier, preserves order and rejects ambiguous sources', () => {
  const target = { materializationPlatform: 'generic', agent: { driver: 'pi', model: 'm' } };
  const preferred = { ...target, tiers: ['fast', 'strong'], default: true };
  const userConfig = parseUserConfig({
    schemaVersion: 'aw.eval-config.v1',
    targets: {
      z: preferred,
      other: { ...target, tiers: ['fast', 'standard'] },
      a: preferred,
      last: { ...target, tiers: ['standard'] },
    },
  });
  const base = {
    schemaVersion: 'aw.eval-plan.v1',
    suite: 's',
    trials: 1,
    variants: [{ id: 'v', subject: { kind: 'none' } }],
  };
  const targets = [{ ref: 'other' }];
  const cells = [{ id: 'c', variant: 'v', target: 'other' }];
  const plan = parsePlan({ ...base, targetTier: 'fast' }, { userConfig });
  expect(plan).toMatchObject({ targetResolutionSource: 'plan-tier', resolvedTargetTier: 'fast' });
  expect(plan.targets.map((t) => t.id)).toEqual(['z', 'a']);
  expect(parsePlan({ ...base, targets }, { userConfig, tier: 'standard' }).targets.map((t) => t.id)).toEqual([
    'other',
    'last',
  ]);
  const invalid = expect.objectContaining({ code: 'invalidArguments', exit: 2 });
  for (const bad of [
    { targets, targetTier: 'fast' },
    { cells },
    { cells, targetTier: 'fast' },
    { targetTier: 'other' },
  ])
    expect(() => parsePlan({ ...base, ...bad }, { userConfig })).toThrowError(invalid);
  for (const options of [{ tier: 'fast' }, { targetOverrides: ['other'] }] as const)
    expect(() => parsePlan({ ...base, targets, cells }, { userConfig, ...options })).toThrowError(invalid);
  expect(() => parsePlan(base, { userConfig, targetOverrides: ['other'], tier: 'fast' })).toThrowError(
    invalid,
  );
  for (const [extra, code] of [
    [{}, 'missingTargets'],
    [{ targetTier: 'frontier' }, 'unknownTierTarget'],
  ] as const)
    expect(() => parsePlan({ ...base, ...extra }, { userConfig })).toThrowError(
      expect.objectContaining({ code, exit: 2 }),
    );
  for (const tiers of [[], ['fast', 'fast'], ['other']])
    expect(() => parseUserConfig({ ...userConfig, targets: { test: { ...target, tiers } } })).toThrowError(
      expect.objectContaining({ code: 'invalidConfig', exit: 3 }),
    );
  expect(() =>
    parseUserConfig({ ...userConfig, judges: { test: { ...target.agent, tiers: ['fast'] } } }),
  ).toThrowError(expect.objectContaining({ code: 'invalidConfig' }));
});

it('rejects parent segments in raw OS roots before joining the config path', () => {
  for (const [api, env] of [
    [path.posix, { XDG_CONFIG_HOME: '/x/../h' }],
    [path.posix, { HOME: '/x/../h' }],
    [path.win32, { AppData: 'C:\\x\\..\\h' }],
    [path.win32, { XDG_CONFIG_HOME: 'D:/a/../b' }],
  ] as const)
    expect(() => resolveConfigPath({ env }, api)).toThrowError(
      expect.objectContaining({ code: 'invalidArguments', exit: 2 }),
    );
});

it('expands simulator presets independently of the judge and accepts built-in ACP targets', () => {
  const base = {
    schemaVersion: 'aw.eval-plan.v1',
    suite: 's',
    variants: [{ id: 'v', subject: { kind: 'none' } }],
    trials: 1,
    targets: [{ ref: 'main' }],
    userSimulator: 'helper',
  };
  for (const preset of ['agy', 'opencode', 'copilot']) {
    const ref = { driver: 'acp', model: 'org/m', acpPreset: preset };
    expect(parseAgent('acp/' + preset + ':org/m')).toEqual(ref);
    const userConfig = parseUserConfig({
      schemaVersion: 'aw.eval-config.v1',
      targets: { main: { materializationPlatform: 'generic', agent: ref } },
      judges: { helper: { driver: 'pi', model: 'demo', label: 'human' } },
      defaultJudge: ref,
    });
    expect(parsePlan(base, { userConfig })).toMatchObject({
      targets: [{ agent: ref }], userSimulator: { driver: 'pi', model: 'demo' }, grader: { defaultJudge: ref },
    });
    expect(parsePlan(base, { userConfig, userSimulator: 'codex:m@low' }).userSimulator)
      .toEqual({ driver: 'codex', model: 'm', effort: 'low' });
    expect(parsePlan({ ...base, userSimulator: ref }, { userConfig }).userSimulator).toEqual(ref);
    expect(() => parsePlan({ ...base, userSimulator: 'unknown' }, { userConfig }))
      .toThrowError(expect.objectContaining({ code: 'unknownPreset', exit: 2 }));
    for (const userSimulator of ['', { driver: 'pi', model: '-bad' }, { driver: 'acp', acpPreset: 'unknown' }])
      expect(() => parsePlan({ ...base, userSimulator }, { userConfig })).toThrow();
  }
});

it('keeps frozen simulator usage separate from subject and grading even on trial errors', () => {
  const meta = {
    caseKey: 's::a', caseExecutionDigest: 'x', subjectMaterializationDigest: 'm', cellId: 'c',
    attempt: 1, driverId: 'pi', driverVersion: null, requestedModel: null, observedModel: null,
    isolation: 'strict', stopPolicy: undefined, stopReason: 'failed', status: 'error',
    timing: { startedAt: '', durationMs: 1 }, cleanupConfirmed: true, diagnostics: [],
    executionUsage: { inputTokens: 2 }, usage: { userSimulator: { inputTokens: 5 } },
    userSimulator: { driver: 'pi', model: 'sim' },
    ...aggregate({ toolTrace: 'complete', skillLoadObservability: 'complete' }, []),
  } as const;
  const summary = summarize([{
    ...meta, meta: { ...meta, diagnostics: [] }, gradingDigest: 'g',
    checks: [{ id: 'j', kind: 'judge-rubric', required: true, checkDigest: 'c', status: 'error', usage: { inputTokens: 7 } }],
  }], 1);
  const expected = { subject: { inputTokens: 2 }, grader: { inputTokens: 7 }, userSimulator: { inputTokens: 5 } };
  expect(summary.userSimulator).toEqual(meta.userSimulator);
  expect(summary.usage).toEqual(expected);
  expect(summary.cases[0].usage).toEqual(expected);
});
