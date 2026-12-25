import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { dryRunPlan, runPlan } from '../../src/index.js';
import * as drivers from '../../src/drivers/index.js';
import * as materialization from '../../src/materialize/index.js';
import * as files from '../../src/runner/files.js';
import { updateUsageCache } from '../../src/metrics/usage-cache.js';
import { bin, fixture, invoke, localRun, plan, suiteDoc, temp, write } from './run-helpers.js';

const target = { id: 't', materializationPlatform: 'generic', agent: { driver: 'acp', acpPreset: 'opencode', model: 'a' } };
const plugin = { kind: 'aw-plugins', workspaceRoot: 'repo', plugins: { demo: {} } };
const item = { id: 'one', prompt: 'go', explicitSkill: 'demo', checks: [{ id: 'load', kind: 'trigger-loaded', skill: 'demo' }] };
const variants = [
  { id: 'off', subject: { kind: 'none' } },
  { id: 'removed', subject: { ...plugin, ablateSkills: ['demo'] } },
  { id: 'offline', subject: { ...plugin, runtimeMode: 'offline-export' } },
  { id: 'dynamic', subject: plugin },
  { id: 'local', subject: { kind: 'skill-dirs', dirs: ['demo'] } },
];
const draft = { ...plan, targets: [target], variants };
async function setup() {
  const cwd = await temp();
  await fs.mkdir(path.join(cwd, 'repo'));
  await fs.mkdir(path.join(cwd, 'demo'));
  await fs.writeFile(path.join(cwd, 'demo/SKILL.md'), 'demo');
  await write(cwd, 'cases.json', { ...suiteDoc, cases: [item, { ...item, id: 'two' }] });
  await write(cwd, 'plan.json', draft);
  return { cwd, file: path.join(cwd, 'plan.json') };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('separates exclusions, pending and verified injections without materialization', async () => {
  const { file } = await setup();
  const spy = vi.spyOn(materialization, 'materialize');
  const report = await dryRunPlan(file, { noConfig: true });
  expect(spy).not.toHaveBeenCalled();
  for (const [id, skill, instructions] of [
    ['off', 'excluded', 'excluded'], ['removed', 'excluded', 'pending-materialization'],
    ['offline', 'pending-materialization', 'excluded'], ['dynamic', 'pending-materialization', 'pending-materialization'],
    ['local', 'verified-applicable', 'excluded'],
  ]) {
    for (const [kind, applicability] of [['explicitSkill', skill], ['instructions', instructions]])
      expect.soft(report.capabilityChecks).toContainEqual(expect.objectContaining({ cellId: id + '__t', kind, applicability, supported: false }));
  }
  expect.soft(report.warnings.filter(w => w.code === 'ablatedRequiredTriggerPositive').map(w => w.ref)).toEqual(['off', 'removed']);
  expect.soft(report.warnings).toContainEqual(expect.objectContaining({ code: 'explicitSkillUnsupported', severity: 'blocking' }));
  expect.soft(report.warnings).toContainEqual(expect.objectContaining({ code: 'instructionsUnsupported', severity: 'warn' }));
  expect.soft(report.blockingReasons).toContain('instructionsUnsupported');
  expect.soft(report.humanSummary).toContain('待物化确认');
});

it('blocks a missing local skill without suggesting that materialization is pending', async () => {
  const { cwd, file } = await setup();
  await write(cwd, 'plan.json', { ...draft, variants: [variants[4]], targets: [{ ...target, agent: { driver: 'codex' } }] });
  await write(cwd, 'cases.json', { ...suiteDoc, cases: [{ ...item, explicitSkill: 'missing' }] });
  const report = await dryRunPlan(file, { noConfig: true });
  expect(report.blockingReasons).toContain('explicitSkillUnsupported');
  expect(report.capabilityChecks).toContainEqual(expect.objectContaining({ kind: 'explicitSkill', applicability: 'verified-applicable' }));
  expect(report.humanSummary).not.toContain('待物化确认');
});

it('uses default prices in offline previews without inheriting the local default judge', async () => {
  const cwd = await fixture();
  const agent = { driver: 'claude', model: 'reviewer', effort: 'high' } as const;
  const c = { id: 'same', prompt: 'go', checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }] };
  await localRun(cwd, [c], { grader: { defaultJudge: agent },
    variants: ['a', 'b'].map(id => ({ id, subject: { kind: 'none' } })) });
  const check = { id: 'j', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'], judge: agent };
  await write(cwd, 'updated.json', { ...suiteDoc, cases: [{ ...c, checks: [check] }] });
  const config = path.join(cwd, 'aw-skill-eval/config.json');
  await fs.mkdir(path.dirname(config), { recursive: true });
  await write(cwd, 'aw-skill-eval/config.json', { schemaVersion: 'aw.eval-config.v1', defaultJudge: { ...agent, model: 'other' },
    pricingOverrides: { reviewer: { inputPerMillionUsd: 1_000_000, outputPerMillionUsd: 0 } } });
  vi.stubEnv('ANTHROPIC_BASE_URL', undefined);
  for (const role of ['grader', 'compareJudge'] as const) {
    const sample = { role, agent, channel: 'unknown' as const, durationMs: 10, usage: { uncachedInputTokens: 7 } };
    await updateUsageCache([sample, sample, sample], { config });
  }
  const preview = (mode: string, ...extra: string[]) => invoke(cwd, mode, 'run', '--dry-run',
    ...mode === 'regrade' ? ['--suite', 'updated.json'] : [], ...extra);
  for (const mode of ['regrade', 'compare']) {
    const result = preview(mode);
    expect(result.exit, result.output).toBe(0);
    expect.soft(result.data).toMatchObject({
      configLoaded: { source: 'default', exists: true },
      judges: [{ configOrigin: mode === 'regrade' ? 'suite-check' : 'frozen-snapshot', agent }],
      estimate: { estimatedApiCostUsdRange: { min: 14, max: 14 }, pricedInvocationRatio: 1 },
    });
    expect.soft(result.data.blockingReasons).not.toContain('unconfiguredRoleSelection');
    expect(preview(mode, '--no-config').data.configLoaded).toEqual({ source: 'disabled', exists: false });
  }
  await fs.writeFile(config, '{');
  for (const mode of ['regrade', 'compare']) {
    expect(preview(mode)).toMatchObject({ exit: 0, data: { configLoaded: { source: 'default', exists: false } } });
    expect(preview(mode, '--config', config)).toMatchObject({ exit: 3, data: { code: 'invalidConfig' } });
  }
});

it.each([true, false])('checks actual dynamic subject before any model call (present=%s)', async present => {
  const { cwd, file } = await setup();
  await write(cwd, 'plan.json', { ...draft, variants: [variants[3]],
    targets: [present ? target : { ...target, agent: { driver: 'codex' } }] });
  const spy = vi.spyOn(materialization, 'materialize').mockResolvedValue(new Map([['dynamic__t', {
    path: 'subject', skills: present ? ['.agents/skills/demo'] : [], instructions: 'rules', executable: false, materializationDigest: 'demo',
  }]]));
  const first = vi.spyOn(drivers, 'driverVersion').mockRejectedValue(new Error('unexpected call'));
  await expect(runPlan(file, path.join(cwd, 'run'), { noConfig: true })).rejects.toMatchObject({ code: 'explicitSkillUnsupported' });
  expect(spy).toHaveBeenCalledOnce();
  expect(first).not.toHaveBeenCalled();
});

it('shows origins, blocks unconfigured inline roles and sanitizes extra args even in library results', async () => {
  const { cwd, file } = await setup();
  const check = { kind: 'judge-rubric', id: 'j', criterion: 'ok', evidence: ['final-output'],
    judge: { driver: 'codex', model: 'provider/a', effort: 'high' } };
  await write(cwd, 'cases.json', { ...suiteDoc, cases: [{ ...item, checks: [check] }] });
  for (const models of [['a'], ['a', 'p/a'], ['a', 'aa']]) {
    const targets = models.map((model, i) => ({ ...target, id: 't' + i, agent: { driver: 'codex', model, effort: 'low',
      ...(i ? {} : { extraArgs: ['--token', 'private-canary', '--verbose'] }) } }));
    await write(cwd, 'plan.json', { ...draft, targets, variants: [variants[0]] });
    const report = await dryRunPlan(file, { noConfig: true });
    expect.soft(report.configLoaded).toEqual({ source: 'disabled', exists: false });
    expect.soft(report.targets[0].configOrigin).toBe('inline-plan');
    expect.soft(report.judges[0]).toMatchObject({ source: 'check', configOrigin: 'suite-check' });
    expect.soft(report.sideEffects.targetExtraArgs).toEqual([{ targetId: 't0', args: ['--token', '[REDACTED]', '--verbose'] }]);
    expect.soft(JSON.stringify(report)).not.toContain('private-canary');
    expect.soft(report.canAutoAuthorizeForExplicitUserRequest).toBe(false);
    expect.soft(report.warnings.map(w => w.code)).toEqual(expect.arrayContaining(['extraArgsDisclosed', 'unconfiguredRoleSelection']));
    expect.soft(report.warnings.some(w => w.code === 'judgeMatchesSubsetOfTargets')).toBe(models.includes('aa'));
  }
});

it('checks protected roots in dry and real runs without reserving cwd', async () => {
  const { cwd, file } = await setup();
  vi.stubEnv('AW_HOME', path.join(cwd, 'aw'));
  vi.stubEnv('CODEX_HOME', path.join(cwd, 'codex'));
  const first = vi.spyOn(materialization, 'materialize').mockRejectedValue(new Error('unexpected materialization'));
  for (const dir of ['repo', 'aw', 'codex', 'settings']) {
    const options = { outputDir: path.join(cwd, dir, 'run'), config: path.join(cwd, 'settings/config.json') };
    const report = await dryRunPlan(file, options);
    expect.soft(report.warnings).toContainEqual(expect.objectContaining({ code: 'unsafeOutputDirectory', severity: 'blocking' }));
    await expect.soft(runPlan(file, options.outputDir, options)).rejects.toMatchObject({ code: 'invalidArguments', exit: 2 });
  }
  expect.soft(first).not.toHaveBeenCalled();
  const result = invoke(cwd, 'run', '--plan', file, '--out', 'run', '--dry-run');
  expect(result.exit, result.output).toBe(0);
  expect(result.data.blockingReasons).not.toContain('unsafeOutputDirectory');
  await fs.symlink(path.join(cwd, 'repo'), path.join(cwd, 'link'), 'junction');
  expect(invoke(cwd, 'run', '--plan', file, '--out', 'link/run').data.message).toMatch(/symlink/i);
});

it('checks path segments and drive boundaries on both platforms', () => {
  for (const api of [path.posix, path.win32]) {
    const root = api === path.posix ? '/home/me' : 'C:\\home\\me';
    expect(files.insideProtectedRoot(api.join(root, 'run'), [root], api)).toBe(true);
    expect(files.insideProtectedRoot(root + '-other', [root], api)).toBe(false);
  }
  expect(files.insideProtectedRoot('D:/repo/run', ['C:/repo'], path.win32)).toBe(false);
});

it('reads bounded UTF-8 stdin from the requested base directory without creating files', async () => {
  const { cwd } = await setup();
  const before = await fs.readdir(cwd);
  const run = (input: string | Buffer, dry = true) => spawnSync(process.execPath, [bin, 'run', '--plan', '-',
    ...(dry ? ['--dry-run', '--plan-base-dir', cwd] : []), '--json', '--no-config', '--out', path.join(cwd, 'repo/run')],
    { input, cwd: path.dirname(cwd), encoding: 'utf8', timeout: 10000 });
  const input = JSON.stringify(draft);
  const result = run(input.padEnd(1024 * 1024));
  expect.soft(result.status, result.stdout).toBe(0);
  const report = JSON.parse(result.stdout);
  expect.soft(report.blockingReasons).toEqual(expect.arrayContaining(['unsafeOutputDirectory', 'explicitSkillUnsupported', 'unconfiguredRoleSelection']));
  expect.soft(report.capabilityChecks).toContainEqual(expect.objectContaining({ applicability: 'verified-applicable' }));
  for (const bad of ['', '{', Buffer.from([255]), input.padEnd(1024 * 1024 + 1)]) {
    const failure = run(bad);
    expect(failure.status).toBe(2);
    expect(JSON.parse(failure.stdout)).toMatchObject({ code: 'invalidArguments' });
  }
  expect.soft(JSON.parse(run(input, false).stdout).message).toContain('--dry-run');
  expect(await fs.readdir(cwd)).toEqual(before);
  expect(await fs.readdir(path.join(cwd, 'repo'))).toEqual([]);
});

it('keeps a compact summary with a cold-start estimate and full case detail only in JSON', async () => {
  const { file } = await setup();
  const report = await dryRunPlan(file, { noConfig: true });
  expect(report.humanSummary.split('\n').length).toBeGreaterThanOrEqual(3);
  expect(report.humanSummary.split('\n').length).toBeLessThanOrEqual(5);
  expect(report.humanSummary).not.toContain('demo::');
  expect(report.humanSummary).toMatch(/历史.*不足/);
});

it('reports the resolved injection state during resume instead of duplicating pending warnings', async () => {
  const { cwd, file } = await setup();
  await write(cwd, 'plan.json', { ...draft, variants: [variants[3]] });
  await write(cwd, 'cases.json', { ...suiteDoc, cases: [{ ...item, explicitSkill: undefined }] });
  const subjects = new Map([['dynamic__t', { path: 'subject', skills: [], instructions: 'rules', executable: false, materializationDigest: 'demo' }]]);
  vi.spyOn(materialization, 'materialize').mockResolvedValue(subjects);
  vi.spyOn(drivers, 'driverVersion').mockRejectedValue(new Error('halt after freeze'));
  const resume = path.join(cwd, 'out');
  await expect(runPlan(file, resume, { noConfig: true })).rejects.toThrow('halt after freeze');
  const report = await dryRunPlan(file, { noConfig: true, resume });
  expect.soft(report.capabilityChecks).toMatchObject([{ kind: 'instructions', applicability: 'verified-applicable', supported: false }]);
  expect.soft(report.warnings.filter(w => w.code === 'instructionsUnsupported')).toHaveLength(1);
});

it('gives protected directory diagnostics even if --out contains the config file itself', async () => {
  const { cwd, file } = await setup();
  const report = invoke(cwd, 'run', '--plan', file, '--out', 'aw-skill-eval', '--dry-run');
  expect(report.data.blockingReasons).toContain('unsafeOutputDirectory');
});

it('blocks unsafe implicit cache roots without materializing the plan', async () => {
  const { cwd, file } = await setup();
  for (const value of [path.parse(cwd).root, path.join(cwd, 'repo', 'cache'), process.cwd(), 'relative']) {
    vi.stubEnv('AW_SKILL_EVAL_CACHE_DIR', value);
    const preview = await dryRunPlan(file, { noConfig: true });
    expect(preview.warnings).toContainEqual(expect.objectContaining({ code: 'unsafeOutputDirectory', severity: 'blocking' }));
    await expect(runPlan(file, undefined, { noConfig: true })).rejects.toMatchObject({ code: 'invalidArguments' });
  }
});
