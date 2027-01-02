import { expect, it } from 'vitest';
import { gitStateCheck } from '../../src/grader/mechanical.js';
import { checkIdentities, parseSuite, parseAgent, parsePlan, resolveAcpPreset } from '../../src/index.js';

it('requires the conflict stages indicated by each unmerged porcelain code', () => {
  const check = { id: 'keep', kind: 'git-state', preservePaths: ['work'] } as const;
  for (const [porcelainCode, stages] of Object.entries({
    UU: '123', AA: '23', DD: '1', AU: '2', UA: '3', DU: '13', UD: '12',
  })) {
    const work = { exists: true, worktreeSha: 'bytes', indexSha: null, indexMode: null, porcelainCode };
    const old = { branch: 'main', headSha: 'abc', worktreeCount: 1,
      statusPorcelain: [porcelainCode + ' work'], preserved: { work } };
    const missing = { status: 'unscored', code: 'missingGitStateEvidence' };
    expect.soft(gitStateCheck(check, { before: old, after: old }), porcelainCode).toEqual(missing);
    const snapshot = (keys: string, mode = '100644') => ({ ...old, preserved: { work: {
      ...work, conflictStages: Object.fromEntries([...keys].map(key => [key, { mode, hash: 'abc' }])),
    } } });
    const before = snapshot(stages);
    expect(gitStateCheck(check, { before, after: before })).toEqual({ status: 'pass' });
    expect(gitStateCheck(check, { before, after: snapshot(stages, '100755') })).toEqual({ status: 'fail' });
    expect(gitStateCheck(check, { before, after: snapshot(stages.slice(1)) })).toEqual(missing);
    expect(gitStateCheck(check, { before: old, after: before })).toEqual(missing);
  }
});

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
it('selects ITT and a five-error limit by default and validates metric configuration', () => {
  const base = {
    schemaVersion: 'aw.eval-plan.v1', suite: 's', trials: 3,
    targets: [{ id: 't', agent: parseAgent('pi:x'), materializationPlatform: 'generic' }],
    variants: [{ id: 'v', subject: { kind: 'none' } }],
  };
  expect(parsePlan(base)).toMatchObject({ metrics: { primary: 'itt' }, failFastConsecutiveErrors: 5 });
  const options = { metrics: { primary: 'valid', baselineVariant: 'v' }, failFastConsecutiveErrors: 0 };
  expect(parsePlan({ ...base, ...options })).toMatchObject(options);
  for (const invalid of [
    { metrics: { baselineVariant: 'other' } }, { metrics: { primary: 'all' } }, { metrics: { extra: 1 } },
    ...[-1, 1.5, 2 ** 53, '1'].map(failFastConsecutiveErrors => ({ failFastConsecutiveErrors })),
  ]) expect(() => parsePlan({ ...base, ...invalid })).toThrow(expect.objectContaining({ code: 'invalidArguments', exit: 2 }));
});

it('pairs ITT by target and case with the selected baseline, even at the two-thirds boundary', () => {
  const plan = parsePlan({
    schemaVersion: 'aw.eval-plan.v1', suite: 's', trials: 3, metrics: { primary: 'valid', baselineVariant: 'base' },
    targets: ['x', 'y'].map(id => ({ id, agent: parseAgent('pi:x'), materializationPlatform: 'generic' })),
    variants: ['new', 'base'].map(id => ({ id, subject: { kind: 'none' } })),
  });
  const group = (cellId: string, caseKey: string, ...statuses: GradedTrial['status'][]) =>
    statuses.map((status, i): GradedTrial => ({ caseKey, cellId, status, attempt: i + 1, checks: [], gradingDigest: 'x' }));
  const rows = [
    ...group('new__x', 's::1', 'passed', 'error', 'unscored'),
    ...group('new__y', 's::1', 'failed', 'failed', 'failed'),
    ...group('new__x', 's::2', 'failed', 'failed'),
    ...group('new__y', 's::3', 'passed'),
    ...group('base__x', 's::1', 'passed', 'passed', 'passed'),
    ...group('base__y', 's::1', 'passed', 'failed', 'failed'),
    ...group('base__x', 's::2', 'passed', 'passed'),
  ];
  const result = summarize(rows, 3, { plan });
  expect(result).toMatchObject({ primaryMetric: 'valid', plannedCount: 17, completedCount: 15, n: 15, c: 8,
    completionRate: 15 / 17, ittPassRate: 8 / 17, validPassRate: 8 / 15 });
  expect(result.cases.slice(0, 4)).toMatchObject([
    { primaryMetric: 'valid', plannedCount: 3, completedCount: 1, completionRate: 1 / 3, ittPassRate: 1 / 3,
      validPassRate: 1, baselineIttDelta: expect.closeTo(-2 / 3), dropGeTwoThirds: true },
    { baselineIttDelta: -1 / 3, dropGeTwoThirds: false },
    { baselineIttDelta: -1, dropGeTwoThirds: false },
    { baselineIttDelta: null, dropGeTwoThirds: false },
  ]);
  expect(summarize(rows, 3).cases[0]).not.toHaveProperty('baselineIttDelta');
  const defaultBaseline = summarize(rows, 3, { plan: { ...plan, metrics: undefined } });
  expect(defaultBaseline.cases[4]).toMatchObject({
    primaryMetric: 'itt', baselineIttDelta: expect.closeTo(2 / 3), dropGeTwoThirds: false,
  });
  expect(summarize([], 1)).toMatchObject({ primaryMetric: 'itt', plannedCount: 0, completedCount: 0,
    completionRate: null, ittPassRate: null, validPassRate: null, estimatedCostUsd: null, pricingChannel: 'unpriced' });
});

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

import { eventCheck, type Event } from '../../src/index.js';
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
import { envAliasesMatch, envValue, isStrictAbsolutePath, validateIsolatedAgyHome, validateNativeIsolation } from '../../src/common.js';

it.each([
  [path.posix, ['/', '/..foo', '/dir/../home'], ['C:\\dir', 'home', '', undefined]],
  [path.win32, ['C:\\dir', 'D:/dir', '\\\\server\\share', '//server/share/dir', 'D:/..foo', 'C:\\dir\\..'],
    ['C:foo', '\\foo', '/foo', '\\\\server', '\\\\server\\', 'home', '', undefined]],
] as const)('requires a fully qualified root independently of parent segment policy (%#)', (api, valid, invalid) => {
  for (const value of valid) expect(isStrictAbsolutePath(value, api), value).toBe(true);
  for (const value of invalid) expect(isStrictAbsolutePath(value, api), value).toBe(false);
});

it('selects the first sorted Windows environment key even if its value is undefined', () => {
  const env = { userprofile: 'last', UserProfile: 'first' };
  expect(envValue(env, 'USERPROFILE', true)).toBe('first');
  expect(envValue(env, 'userProfile', true)).toBe('first');
  expect(envValue({ ...env, USERPROFILE: undefined }, 'USERPROFILE', true)).toBeUndefined();
  expect(envValue(Object.create({ HOME: 'inherited' }), 'HOME', true)).toBeUndefined();
  expect(envValue(Object.create({ HOME: 'inherited' }), 'HOME', false)).toBeUndefined();
  expect(envAliasesMatch({ USERPROFILE: '/other' }, 'UserProfile', '/home', false)).toBe(false);
  expect(envAliasesMatch({ UserProfile: '/home' }, 'userprofile', '/home', true)).toBe(true);
  expect(envValue(env, 'USERPROFILE', false)).toBeUndefined();
  expect(envValue(env, 'userprofile', false)).toBe('last');
});

it('projects only the effective host alias for each allowlisted variable', () => {
  const host = { PATH: 'b', Path: 'a', lang: 'last', Lang: 'first', LC_ALL: undefined, Lc_All: 'hidden' };
  const env = isolatedEnv(host, 'home', 'aw', 'auth');
  expect(env).toMatchObject({ PATH: 'b', LANG: 'first' });
  expect(env).not.toHaveProperty('LC_ALL');
  expect(isolatedEnv({ PATH: undefined, Path: 'a' }, 'home', 'aw', 'auth')).not.toHaveProperty('PATH');
});

it.each([
  [path.posix, '/home', ['relative', 'C:home', '\\home']],
  [path.win32, 'C:\\home', ['relative', 'C:home', '\\home', '\\\\server\\']],
] as const)('binds every AGY home alias and requires a profile only on Windows (%#)', (api, home, invalid) => {
  const rejected = expect.objectContaining({ code: 'invalidArguments', exit: 2 });
  const aliases = { Home: home, UserProfile: home };
  expect(() => validateIsolatedAgyHome(home, aliases, api)).not.toThrow();
  const noProfile = () => validateIsolatedAgyHome(home, { Home: home }, api);
  if (api === path.win32) expect(noProfile).toThrow(rejected);
  else expect(noProfile).not.toThrow();
  for (const env of [
    { UserProfile: home }, { ...aliases, HOME: 'other' }, { ...aliases, USERPROFILE: 'other' },
    { ...aliases, HOME: undefined }, { ...aliases, USERPROFILE: undefined },
  ]) expect(() => validateIsolatedAgyHome(home, env, api)).toThrow(rejected);
  for (const dir of invalid)
    expect(() => validateIsolatedAgyHome(dir, { HOME: dir, USERPROFILE: dir }, api)).toThrow(rejected);
});

it.each([
  [path.posix, '/auth', '/home'],
  [path.win32, 'D:\\auth', 'C:\\home'],
] as const)('requires absolute native roots and platform-specific home bindings (%#)', (api, root, home) => {
  const rejected = expect.objectContaining({ code: 'invalidArguments', exit: 2 });
  const valid = { HOME: home, USERPROFILE: home };
  expect(() => validateNativeIsolation(root, home, valid, api)).not.toThrow();
  expect(() => validateNativeIsolation('C:auth', home, valid, api)).toThrow(rejected);
  expect(() => validateNativeIsolation(root, '\\home', { HOME: '\\home', USERPROFILE: '\\home' }, api)).toThrow(rejected);
  const mixed = () => validateNativeIsolation(root, home, { Home: home, UserProfile: home }, api);
  if (api === path.win32) {
    expect(mixed).not.toThrow();
    for (const env of [{ HOME: home }, { HOME: home, UserProfile: root }, { ...valid, UserProfile: root }])
      expect(() => validateNativeIsolation(root, home, env, api)).toThrow(rejected);
  } else {
    expect(mixed).toThrow(rejected);
    expect(() => validateNativeIsolation(root, home, { HOME: home }, api)).not.toThrow();
  }
});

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

it('keeps foreign files opaque and identifies invalid fields only in Eval configs', () => {
  const invalid = (message: string) => expect.objectContaining({ code: 'invalidConfig', exit: 3, message });
  const prefix = 'Expected a valid aw.eval-config.v1 file';
  for (const foreign of [
    { __Host_foreign: 'secret' }, { schemaVersion: 'future', foreign: true }, { token: 'private' }, null,
  ])
    expect(() => parseUserConfig(foreign)).toThrow(invalid(prefix + '.'));

  const base = { schemaVersion: 'aw.eval-config.v1' };
  const bad = { materializationPlatform: 'unknown', tiers: [], agent: { driver: 'codex', model: 'm' } };
  expect(() => parseUserConfig({ ...base, targets: { bad } })).toThrow(
    invalid(prefix + ': Invalid field targets.bad.tiers (non-empty list)'),
  );
  expect(() => parseUserConfig({ ...base, defaultJudge: { driver: 'pi', model: 'private value' } })).toThrow(
    invalid(prefix + ': Invalid field defaultJudge.model (model ID without whitespace, controls or a leading dash)'),
  );
});

it('masks unsafe dynamic keys in both dictionary paths and unknown field diagnostics', () => {
  for (const key of [
    'AIza' + 'SyRawKey123456789', 'AKIA' + '0123456789ABCDEF', 'ASIA' + '0123456789ABCDEF', 'xoxb-canary',
    'eyJhbGciOiJIUzI1NiJ9', 'glpat-canary', 'npm_canary', 'pypi-canary', 'unsafe\nkey',
    'a1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q', 'a'.repeat(65),
  ]) {
    const config = { schemaVersion: 'aw.eval-config.v1', judges: { [key]: {} } };
    expect(() => parseUserConfig(config)).toThrow(expect.objectContaining({
      code: 'invalidConfig', exit: 3,
      message: 'Expected a valid aw.eval-config.v1 file: Invalid field judges.[<redacted-key>].driver (codex/pi/claude/acp)',
    }));
  }
  for (const key of ['private_key', 'sk-canary', 'glpat-canary', 'unsafe key']) {
    expect(() => parsePlan({ schemaVersion: 'aw.eval-plan.v1', suite: 's', filter: { [key]: 'private-value' } }))
      .toThrow(expect.objectContaining({
        code: 'invalidArguments', exit: 2,
        message: 'Invalid field filter.[<redacted-key>] (allowed: caseKeys, tags, splits)',
      }));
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
  const work = [{ c, cells: plan.cells }];
  const isolation = {
    level: 'host-shared' as const,
    strictRequested: true,
    detectedUserSkills: [],
    conflictingSkills: [],
    blocked: true,
  };
  const run = await preview('run', plan, [], work, [{ ...plan.targets[0], configOrigin: 'inline-plan', isolation }], {}, []);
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

it('preserves unquoted code expressions while keeping quoted, prefixed and key=value credentials redacted', () => {
  const codeLines = [
    'const authorization = Promise.withResolvers();',
    'let token = await fetchToken(ctx);',
    'var secret = req.headers.authorization;',
    'export const apiKey = loadConfig();',
    'authorization = Promise.withResolvers();',
    'authorization = createGate(a, b);',
    'if (token === null || password == undefined) return;',
    'const check = authorization => authorization();',
    'const state = { authorization: true, token: null, secret: false, password: undefined };',
    'const bag = { token: [1, 2], secret: { ok: true }, authorization: (a + b) };',
    'interface Lease { authorization: Promise<boolean>; token: string; }',
    'const token = argv[i];',
    'token = argv[i];',
    'let token = args[0];',
    'const token = argv[i++];',
    'const token = argv[++i];',
    'const token = argv[i].trim();',
    "const token = argv[i] ?? '';",
    'const token = opts.items[i + 1].name;',
    'const secret = req.params[key];',
    '+    const token = rawArgs[i];',
    '-    const token = rawArgs[i];',
    '\n+  token = argv[i];',
    '\n-  let token = args[0];',
  ];
  for (const line of codeLines) {
    expect(redactor()(line)).toBe(line);
  }
  // Real credential patterns inside or alongside code must still be redacted.
  expect(redactor()('const password = "my secret value";')).toBe('const password = "[REDACTED]";');
  expect(redactor()('+    const token = "my secret value";')).toBe('+    const token = "[REDACTED]";');
  expect(redactor()('-    const token = rawSecretValue;')).toBe('-    const token = [REDACTED];');
  expect(redactor()('+token=argv[i]')).toBe('+token=[REDACTED]');
  expect(redactor()('+export API_KEY=my-secret-value')).toBe('+export API_KEY=[REDACTED]');
  expect(redactor()("let authorization = 'Bearer my-secret';")).toBe("let authorization = 'Bearer [REDACTED]';");
  expect(redactor()('const token = sk-abc123;')).toBe('const token = [REDACTED];');
  expect(redactor()('export API_KEY=my-secret-value')).toBe('export API_KEY=[REDACTED]');
  expect(redactor()('password=abc(123)def')).toBe('password=[REDACTED]');
  expect(redactor()('password=abc(123')).toBe('password=[REDACTED]');
  expect(redactor()('password=abc(123; other(456)')).toBe('password=[REDACTED] other(456)');
  expect(redactor()('const authorization = { token: "my-secret", ok: true };')).toBe(
    'const authorization = { token: "[REDACTED]", ok: true };',
  );
  expect(redactor()('Authorization: canary')).toBe('Authorization: [REDACTED]');
  expect(redactor()('token: eyJhbGciOi.eyJzdWIiOi.sig_123')).toBe('token: [REDACTED]');
  expect(redactor(['actual-host-secret'])('const authorization = get("actual-host-secret");')).toBe(
    'const authorization = get("[REDACTED]");',
  );
  expect(redactor()('const token = [my-secret-value];')).toBe('const token = [REDACTED];');
  expect(redactor()('const token = arr[my-secret-value];')).toBe('const token = [REDACTED];');
  expect(redactor()('token=argv[i]')).toBe('token=[REDACTED]');
  expect(redactor()('const token = argv[i] ?? "my-secret-fallback";')).not.toBe('const token = argv[i] ?? "my-secret-fallback";');
  expect(redactor(['hostSecret123'])('const token = hostSecret123[0];')).toBe('const token = [REDACTED];');
  expect(redactor()('const token = sk-abc123[0];')).toBe('const token = [REDACTED];');
  expect(redactor()('const token = rawSecretValue;')).toBe('const token = [REDACTED];');
});

it('redacts whole values after prefix and host substitution, including leading delimiters', () => {
  const cases = [
    ['api_key=sk-abc123.secret_part_2', 'api_key=[REDACTED]'],
    ['password=hostSecret123_extra_tail', 'password=[REDACTED]'],
    ['const token = (sk-abc123.secret_part_2);', 'const token = [REDACTED];'],
    ['const password = (hostSecret123_extra_tail);', 'const password = [REDACTED];'],
    ['{ token: (sk-abc123.secret_part_2) }', '{ token: [REDACTED] }'],
    ['{ password: (hostSecret123_extra_tail) }', '{ password: [REDACTED] }'],
    ['const token = fn(sk-abc123.secret_part_2);', 'const token = [REDACTED];'],
    ['const password = fn(hostSecret123_extra_tail);', 'const password = [REDACTED];'],
    ['const token = (canary);', 'const token = [REDACTED];'],
    ['{ password: (canary) }', '{ password: [REDACTED] }'],
    ['export API_KEY=[canary]-32', 'export API_KEY=[REDACTED]'],
    ['password={mySecret123}', 'password=[REDACTED]'],
    ['Authorization: {raw-secret-token}', 'Authorization: [REDACTED]'],
    ['token: [eyJhbGciOi...]', 'token: [REDACTED]'],
    ['password=(canary)', 'password=[REDACTED]'],
    ['password=<canary>', 'password=[REDACTED]'],
    ['Bearer [canary]-32', 'Bearer [REDACTED]'],
  ];
  const redact = redactor(['hostSecret123']);
  for (const [input, expected] of cases) expect.soft(redact(input), input).toBe(expected);
});

it('redacts literal credentials even next to declaration keywords', () => {
  const cases = [
    ["don't let password=my-secret-value leak", "don't let password=[REDACTED] leak"],
    ['env var api_key=my_live_secret_999', 'env var api_key=[REDACTED]'],
    ['const token = `canary-42`;', 'const token = `[REDACTED]`;'],
    ['const secret = `my secret value`;', 'const secret = `[REDACTED]`;'],
    ['const password = 987654321;', 'const password = [REDACTED];'],
  ];
  const redact = redactor();
  for (const [input, expected] of cases) expect.soft(redact(input), input).toBe(expected);
});

it('keeps CLI, environment and bare credentials private even when they resemble code', () => {
  const cases = [
    ['--password=abc(123)', '--password=[REDACTED]'],
    ['password=abc(123)def (from env)', 'password=[REDACTED] (from env)'],
    ['password=abc(123 other(456)', 'password=[REDACTED] other(456)'],
    ['password=abc(123)!xyz', 'password=[REDACTED]'],
    ['password=unknown', 'password=[REDACTED]'],
    ['export API_KEY==canary', 'export API_KEY=[REDACTED]'],
    ['export API_KEY=>canary', 'export API_KEY=[REDACTED]'],
    ['--token=true', '--token=[REDACTED]'],
    ['export TOKEN=false', 'export TOKEN=[REDACTED]'],
    ['password=abc(123)', 'password=[REDACTED]'],
    ['token=fn<string>()', 'token=[REDACTED]'],
  ];
  const redact = redactor();
  for (const [input, expected] of cases) expect.soft(redact(input), input).toBe(expected);
});

it('redacts complete CLI and shell values, and rejects ambiguous containers even after punctuation', () => {
  const cases = [
    ['--password Bearer canary', '--password Bearer [REDACTED]'],
    ['--password=abc,def', '--password=[REDACTED]'],
    ['export API_KEY=abc}def', 'export API_KEY=[REDACTED]'],
    ['export token = true', 'export token = [REDACTED]'],
    ['note, password: [canary]-32', 'note, password: [REDACTED]'],
    ['note, password: (my-live-secret)', 'note, password: [REDACTED]'],
    ['user=alice, password: (canary)', 'user=alice, password: [REDACTED]'],
    ['note, password: abc(123)', 'note, password: [REDACTED]'],
    ['user=alice, password: abc(123)', 'user=alice, password: [REDACTED]'],
    ['const token = [canary]-32;', 'const token = [REDACTED];'],
    ['const token = {canary};', 'const token = [REDACTED];'],
    ['const token = sk-abc123.secret_part_2;', 'const token = [REDACTED];'],
    ['const authorization = {token:"canary", ok:true};', 'const authorization = {token:"[REDACTED]", ok:true};'],
  ];
  const redact = redactor();
  for (const [input, expected] of cases) expect.soft(redact(input), input).toBe(expected);
});

it('keeps checking quoted secrets after embedded assignments and inside compact objects', () => {
  const cases = [
    ['{"note":"token=abc","password":"raw value"}', '{"note":"token=[REDACTED]","password":"[REDACTED]"}'],
    ['token=abc,password = "a b"', 'token=[REDACTED],password = "[REDACTED]"'],
    ['password=abc;password="my real secret"', 'password=[REDACTED];password="[REDACTED]"'],
    ['authorization: {token:"private data",ok:1}', 'authorization: {token:"[REDACTED]",ok:1}'],
  ];
  const redact = redactor();
  for (const [input, expected] of cases) expect.soft(redact(input), input).toBe(expected);
});

it('does not pair an unfinished call with a distant closing parenthesis on a long line', () => {
  const tail = 'a'.repeat(1_000_000) + ')';
  const output = redactor()('token=fn(x '.repeat(500) + tail);
  expect(output.startsWith('token=[REDACTED] '.repeat(500))).toBe(true);
  expect(output.endsWith(tail)).toBe(true);
});

it('preserves source calls, generic types, operators and non-secret literals', () => {
  const lines = [
    'const authorization = Promise.withResolvers<boolean>();',
    'authorization = Promise.withResolvers<boolean>();',
    'interface Lease { authorization: Map<string, number>; }',
    'interface Lease { authorization: Record<string, unknown>; }',
    'interface Lease { authorization: Promise<string | null>; }',
    'const token = createToken(a, b);',
    'const token = createToken(getA(), b);',
    'const token = get("[REDACTED]")',
    'const token = (a + b);',
    '{ ok: true, token: createToken(a, b) }',
    'let secret = obj.get();',
    'authorization: () => true',
    'password === expected',
    'password == expected',
    'password == null',
    'password => password.length',
    'token: boolean',
    'token = true',
    'token = false',
    'token = null',
    'token = undefined',
    'const secret = { a: 1 };',
    'const secret = [1, 2];',
  ];
  expect(lines.map(redactor())).toEqual(lines);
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
      .toThrowError(expect.objectContaining({ code: 'unknownPreset', exit: 2, message: expect.stringContaining('"unknown"') }));
    expect(() => parsePlan({ ...base, targets: [{ ref: 'codex-std' }] }))
      .toThrowError(expect.objectContaining({ code: 'unknownPreset', exit: 2, message: expect.stringMatching(/"codex-std".*--config/u) }));
    expect(() => parsePlan({ ...base, targets: [{ ref: 'secret=token value' }] }))
      .toThrowError(expect.objectContaining({ code: 'unknownPreset', exit: 2, message: expect.not.stringContaining('secret=token') }));
    const syntheticToken = 'ghp_' + '123456789012345678901234567890123456';
    expect(() => parsePlan({ ...base, targets: [{ ref: syntheticToken }] }))
      .toThrowError(expect.objectContaining({ code: 'unknownPreset', exit: 2, message: expect.not.stringContaining('ghp_') }));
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
  const expected = { subject: { uncachedInputTokens: 2 }, grader: { uncachedInputTokens: 7 }, userSimulator: { uncachedInputTokens: 5 } };
  expect(summary.userSimulator).toEqual(meta.userSimulator);
  expect(summary.usage).toEqual(expected);
  expect(summary.cases[0].usage).toEqual(expected);
});

it('separates priced subject tokens and driver cash across endpoint channels', () => {
  const rows = ['api', 'quota', 'proxy'].map((cellId): GradedTrial => ({
    cellId, caseKey: 's::1', attempt: 1, checks: [], gradingDigest: 'x', status: 'passed',
    meta: {
      caseKey: 's::1', cellId, attempt: 1, caseExecutionDigest: 'x', subjectMaterializationDigest: 'm',
      driverId: 'pi', driverVersion: null, requestedModel: 'model', observedModel: null, isolation: 'strict',
      stopPolicy: undefined, stopReason: 'completed', status: 'completed', cleanupConfirmed: true, diagnostics: [],
      timing: { startedAt: '', durationMs: 1 }, executionUsage: { costUsd: 1, uncachedInputTokens: 500000 },
      ...aggregate({ toolTrace: 'complete', skillLoadObservability: 'complete' }, []),
    },
  }));
  const cache = { schemaVersion: 'aw.eval-pricing-cache.v1', fetchedAt: '2026-01-01T00:00:00Z', source: 'test',
    models: { model: { inputPerMillionUsd: 3, outputPerMillionUsd: 2 } } } as const;
  const endpoint = { provider: null, baseUrlHost: null };
  const pricing = { cache, cellEndpoints: {
    api: { ...endpoint, channel: 'api-key' }, quota: { ...endpoint, channel: 'oauth' },
    proxy: { ...endpoint, channel: 'local-proxy' },
  } } as const;
  const summary = summarize(rows, 1, { pricing });
  expect(summary).toMatchObject({ costUsd: 1, estimatedCostUsd: 4.5, pricingChannel: 'billed', pricingFetchedAt: cache.fetchedAt });
  expect(summary.usage.subject.costUsd).toBe(1);
  expect(rows[1].meta?.executionUsage.costUsd).toBe(1);
  for (const row of summary.cases.slice(1))
    expect(row).toMatchObject({ costUsd: null, estimatedCostUsd: 1.5, pricingChannel: 'quota-equivalent' });
  expect(summarize(rows, 1)).toMatchObject({ costUsd: 3, estimatedCostUsd: null, pricingFetchedAt: null, pricingChannel: 'unpriced' });
});

it('expands per-target judges only in plan entries and discards them on target reselection', () => {
  const target = { materializationPlatform: 'generic', agent: { driver: 'codex', model: 'one' } };
  const raw = { schemaVersion: 'aw.eval-config.v1', targets: { main: { ...target, tiers: ['fast'] } },
    judges: { reviewer: { driver: 'pi', model: 'vendor/two', label: 'Second' } } };
  const userConfig = parseUserConfig(raw);
  const input = {
    schemaVersion: 'aw.eval-plan.v1', suite: 's', trials: 1, variants: [{ id: 'base', subject: { kind: 'none' } }],
    targets: [{ ref: 'main', judge: 'reviewer' }, { ...target, id: 'b', judge: 'codex:one@high' },
      { ...target, id: 'c', judge: { driver: 'acp', model: 'three' } }],
  };
  expect(parsePlan(input, { userConfig }).targets.map(t => t.judge)).toEqual([
    parseAgent('pi:vendor/two'), parseAgent('codex:one@high'), parseAgent('acp/agy:three'),
  ]);
  for (const options of [{ targetOverrides: ['main'] }, { tier: 'fast' as const }])
    expect(parsePlan(input, { userConfig, ...options }).targets).toEqual([{ ...target, id: 'main' }]);
  for (const judge of ['unknown', '', null, { driver: 'bad' }, { driver: 'pi', unknown: true }])
    expect(() => parsePlan({ ...input, targets: [{ ref: 'main', judge }] }, { userConfig })).toThrowError(
      expect.objectContaining({ code: judge === 'unknown' ? 'unknownPreset' : 'invalidArguments' }));
  expect(() => parseUserConfig({ ...raw, targets: { main: { ...target, judge: 'reviewer' } } }))
    .toThrowError(expect.objectContaining({ code: 'invalidConfig' }));
});

it('selects profile roles only from the winning source and rejects ambiguous matrices', () => {
  const agent = { driver: 'codex', model: 'subject' };
  const target = { materializationPlatform: 'generic', agent, tiers: ['fast'] };
  const profile = { targets: [{ ref: 'a', judge: 'j' }], defaultJudge: 'j', userSimulator: 'sim' };
  const config = {
    schemaVersion: 'aw.eval-config.v1', targets: { a: target, b: target },
    judges: { j: { ...agent, model: 'review' }, sim: { ...agent, model: 'sim' } }, defaultJudge: agent,
    profiles: { cross: profile, plain: { targets: [{ ref: 'b' }] } },
  };
  const base = { schemaVersion: 'aw.eval-plan.v1', suite: 's', trials: 1, variants: [{ id: 'v', subject: { kind: 'none' } }] };
  const raw = { ...base, profile: 'cross' };
  const userConfig = parseUserConfig(config);
  expect(parsePlan(raw, { userConfig })).toMatchObject({
    targetResolutionSource: 'plan-profile', targets: [{ id: 'a', judge: config.judges.j }],
    grader: { defaultJudge: config.judges.j }, userSimulator: config.judges.sim,
  });
  for (const [override, source] of [
    [{ profile: 'plain' }, 'cli-profile'], [{ targetOverrides: ['b'] }, 'cli-target'], [{ tier: 'fast' }, 'cli-tier'],
  ] as const) {
    const plan = parsePlan(raw, { userConfig, ...override });
    expect(plan).toMatchObject({ targetResolutionSource: source, grader: { defaultJudge: agent } });
    expect(plan.userSimulator).toBeUndefined();
    expect(plan.targets.every(t => !t.judge)).toBe(true);
  }
  const roles = { ...raw, userSimulator: 'j', grader: { defaultJudge: 'sim' } };
  expect(parsePlan(roles, { userConfig })).toMatchObject({
    grader: { defaultJudge: config.judges.sim }, userSimulator: config.judges.j,
  });
  expect(parsePlan(roles, { userConfig, userSimulator: 'codex:cli' }).userSimulator?.model).toBe('cli');
  const targets = [{ ref: 'b' }];
  const cells = [{ id: 'c', variant: 'v', target: 'b' }];
  const invalid = expect.objectContaining({ code: 'invalidArguments', exit: 2 });
  for (const extra of [{ targets }, { targetTier: 'fast' }, { cells }])
    expect(() => parsePlan({ ...raw, ...extra }, { userConfig })).toThrowError(invalid);
  for (const extra of [{ tier: 'fast' }, { targetOverrides: ['a'] }] as const)
    expect(() => parsePlan(base, { userConfig, profile: 'plain', ...extra })).toThrowError(invalid);
  expect(() => parsePlan({ ...base, targets, cells }, { userConfig, profile: 'cross' })).toThrowError(
    expect.objectContaining({ code: 'invalidArguments', exit: 2, message: 'Invalid explicit cells require fixed targets' }));
  expect(() => parsePlan(base, { userConfig, profile: 'toString' })).toThrowError(expect.objectContaining({ code: 'unknownPreset' }));
  const bad = expect.objectContaining({ code: 'invalidConfig', exit: 3 });
  expect(() => parseUserConfig({ ...config, targets: { a: { ...target, judge: 'j' }, b: target } })).toThrowError(bad);
  for (const extra of [
    { targets: [] }, { targets: [{ ref: 'missing' }] }, { targets: [{ ref: 'a', judge: 'codex:m' }] },
    { targets: [{ ref: 'a', isolation: 'strict' }] }, { targets: [{ ref: 'a', label: 'extra' }] },
    { defaultJudge: agent }, { userSimulator: 'toString' }, { allowPartial: true }, { allowUnrestrictedJudge: true },
    { custom: true }, { acpCommand: ['x'] }, { extraArgs: ['x'] },
  ]) expect(() => parseUserConfig({ ...config, profiles: { x: { ...profile, ...extra } } })).toThrowError(bad);
  expect(() => parseUserConfig({ ...config, profiles: { x: { ...profile, label: 'password=canary' } } }))
    .toThrowError(expect.objectContaining({ code: 'sensitiveConfigRejected', exit: 3 }));
});

const matrixPlan = parsePlan({
  schemaVersion: 'aw.eval-plan.v1', suite: 's', trials: 3,
  targets: [{ id: 'x', agent: parseAgent('pi:x'), materializationPlatform: 'generic' }],
  variants: [{ id: 'base', subject: { kind: 'none' } },
    { id: 'new', subject: { kind: 'skill-dirs', dirs: ['a'], targetSkill: 'a' } }],
});
const highCost = new Map([['s::one', { auditNotes: { errorCost: 'high' } }]] as const);
function attempts(cellId: string, statuses: GradedTrial['status'][]): GradedTrial[] {
  return statuses.map((status, i) => ({
    caseKey: 's::one', cellId, status, attempt: i + 1, checks: [], gradingDigest: 'x',
  }));
}

it('separates valid-sample discrimination from high-impact ITT loss and remaining failures', () => {
  const compare = (base: GradedTrial['status'][], candidate: GradedTrial['status'][]) => {
    const rows = [...attempts('new__x', candidate), ...attempts('base__x', base)];
    const [current, original] = summarize(rows, 3, { plan: matrixPlan, caseMetadata: highCost }).cases;
    if (original) expect.soft(original).toMatchObject({ highImpactRegression: false, persistentHighImpactFailure: false });
    return current;
  };
  const persistent = { persistentHighImpactFailure: true, highImpactRegression: false, persistsInBaseline: true };
  expect.soft(compare([], ['failed'])).toMatchObject({
    discrimination: 'no_baseline', highImpactRegression: true, persistentHighImpactFailure: false,
    highImpactFailureKind: 'behavioral_fail', baselineIttDelta: null,
  });
  expect.soft(compare(['passed'], ['error'])).toMatchObject({
    discrimination: 'inconclusive_error_or_unscored', highImpactRegression: true, highImpactFailureKind: 'error_or_unscored',
    persistsInBaseline: false, dropGeTwoThirds: false,
  });
  expect.soft(compare(['unscored'], ['failed'])).toMatchObject({ ...persistent, discrimination: 'inconclusive_error_or_unscored' });
  expect.soft(compare(['passed', 'passed'], ['passed', 'unscored'])).toMatchObject({
    discrimination: 'ceiling_both_passed', highImpactRegression: true, highImpactFailureKind: 'error_or_unscored',
  });
  expect.soft(compare(['failed'], ['failed'])).toMatchObject({
    discrimination: 'floor_both_failed', ...persistent, highImpactFailureKind: 'behavioral_fail',
  });
  expect.soft(compare(['passed', 'passed', 'failed'], ['failed', 'passed', 'passed'])).toMatchObject({
    discrimination: 'tie_partial_failure', ...persistent, baselineIttDelta: 0,
  });
  expect.soft(compare(['passed', 'failed', 'failed'], ['passed', 'passed', 'failed'])).toMatchObject({
    discrimination: 'net_gain', ...persistent, baselineIttDelta: 1 / 3,
  });
  expect.soft(compare(['passed', 'failed'], ['failed', 'error'])).toMatchObject({
    discrimination: 'regression', highImpactRegression: true, persistentHighImpactFailure: false, highImpactFailureKind: 'mixed',
  });
  expect.soft(compare(['failed', 'error'], ['unscored', 'error'])).toMatchObject({
    ...persistent, highImpactFailureKind: 'error_or_unscored',
  });
  expect.soft(compare(['passed'], ['passed'])).not.toHaveProperty('highImpactFailureKind');
});

it('retains both repeated baseline cells without selecting a winner in either order', () => {
  const cells = ['b1', 'b2', 'candidate'].map(id => ({ id, target: 'x', variant: id === 'candidate' ? 'new' : 'base' }));
  const rows = [...attempts('b1', ['passed']), ...attempts('b2', ['failed']), ...attempts('candidate', ['passed'])];
  for (const reverse of [false, true]) {
    const plan = { ...matrixPlan, cells: reverse ? [...cells].reverse() : cells };
    const summary = summarize(reverse ? [...rows].reverse() : rows, 1, { plan });
    expect(summary.plannedCount).toBe(3);
    expect(summary.cases).toHaveLength(3);
    for (const row of summary.cases) expect(row).toMatchObject({
      baselineIttDelta: null, discrimination: 'no_baseline', medianDurationDeltaPct: null, medianToolCallsDeltaPct: null,
    });
  }
});

it('counts unloaded passes only for materialized, expected targets with complete observations', () => {
  const rows = attempts('new__x', ['passed', 'failed']);
  for (const row of rows) row.meta = {
    caseKey: row.caseKey, cellId: row.cellId, attempt: row.attempt!, caseExecutionDigest: 'x', subjectMaterializationDigest: 'm',
    driverId: 'pi', driverVersion: null, requestedModel: 'model', observedModel: null, isolation: 'strict',
    stopPolicy: undefined, stopReason: 'completed', status: 'completed', cleanupConfirmed: true, diagnostics: [],
    timing: { startedAt: '', durationMs: 10 }, executionUsage: {}, loadedSkills: row.status === 'passed' ? ['b'] : ['a'],
    effectiveObservability: { toolTrace: 'complete', skillLoadObservability: 'complete' },
    streamComplete: true, truncatedByStopPolicy: false,
  };
  const absent = { targetSkillLoadRate: null, unloadedPassCount: null, skillLoadNullReason: 'not_applicable' };
  const measure = (checks: import('../../src/types.js').EvalCheckV1[], skills = ['a'], plan = matrixPlan) =>
    summarize(rows, 2, { plan, skillsByCell: new Map([['new__x', new Set(skills)]]),
      caseMetadata: new Map([['s::one', { checks }]]) }).cases[0];
  const loadA = { id: 'yes', kind: 'trigger-loaded', skill: 'a', expectedLoaded: true } as const;
  const forbidB = { id: 'no', kind: 'trigger-loaded', skill: 'b', expectedLoaded: false } as const;
  expect(measure([loadA, forbidB])).toMatchObject({ targetSkillLoadRate: 0.5, unloadedPassCount: 1 });
  expect(measure([loadA])).not.toHaveProperty('skillLoadNullReason');
  expect(summarize(rows, 2).cases[0]).toMatchObject(absent);
  expect(summarize(attempts('base__x', ['passed']), 1, { plan: matrixPlan }).cases[0]).toMatchObject(absent);
  expect(measure([], ['a'], { ...matrixPlan, variants: [{
    id: 'new', subject: { kind: 'skill-dirs', dirs: ['a'] },
  }] })).toMatchObject(absent);
  expect(measure([{ ...loadA, expectedLoaded: false }])).toMatchObject(absent);
  expect(measure([{ id: 'set', kind: 'trigger-loaded', expectedLoadedSkills: ['b'] }])).toMatchObject(absent);
  expect(measure([{ ...loadA, skill: 'b' }], ['b'])).toMatchObject(absent);
  expect(measure([], ['a'], { ...matrixPlan, variants: [matrixPlan.variants[0], {
    id: 'new', subject: { kind: 'aw-plugins', plugins: { demo: {} }, targetSkill: 'a', ablateSkills: ['a'] },
  }] })).toMatchObject(absent);
  for (const options of [
    { caseMetadata: new Map([['s::one', { checks: [loadA] }]]) },
    { skillsByCell: new Map([['new__x', new Set(['a'])]]) },
  ]) expect(summarize(rows, 2, { plan: matrixPlan, ...options }).cases[0])
    .toMatchObject({ ...absent, skillLoadNullReason: 'unknown' });
  const complete = rows[1].meta!;
  for (const change of [
    { effectiveObservability: { ...complete.effectiveObservability, skillLoadObservability: 'partial' as const } },
    { streamComplete: false }, { truncatedByStopPolicy: true }, { loadedSkills: undefined },
  ]) {
    rows[1].meta = { ...complete, ...change };
    expect(measure([loadA])).toMatchObject({ ...absent, skillLoadNullReason: 'observability_gap' });
  }
});
