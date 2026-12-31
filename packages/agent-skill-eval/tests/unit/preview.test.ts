import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { dryRunCompare, dryRunPlan, dryRunRegrade, loadGrade, loadSuites, loadUserConfig, readEvalStatus, runPlan } from '../../src/index.js';
import { readRunComparison } from '../../src/report/index.js';
import { checkedPath, noLinks } from '../../src/common.js';
import { prepareCompare } from '../../src/compare/index.js';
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

it('discloses Git setup alongside static setup only when each phase can run', async () => {
  const cwd = await fixture();
  const root = path.join(cwd, 'run');
  const workspace = {
    setupCommands: ['echo base > seed'],
    git: { commits: [{ message: 'init' }], setupCommands: ['git branch topic'] },
  };
  const live = { id: 'live', kind: 'command', command: ['git', 'branch', '--list', 'topic'] };
  const c = { id: 'one', prompt: 'go', workspace, checks: [{ id: 'git', kind: 'git-state', clean: true }, live] };
  await localRun(cwd, [c]);
  const run = await dryRunPlan(path.join(cwd, 'plan.json'), { noConfig: true });
  expect(run.sideEffects.setupCommands).toEqual([
    { caseKey: 'demo::one', commands: ['echo base > seed', 'git branch topic'] },
  ]);
  expect(run.humanSummary).toContain('git branch topic');
  const reuse = await dryRunRegrade(root);
  expect(reuse.sideEffects).toMatchObject({ setupCommands: [], commandChecks: [], hasAnyExternalSideEffects: false });
  expect(reuse.humanSummary).not.toContain('git branch topic');
  expect(reuse.canAutoAuthorizeForExplicitUserRequest).toBe(true);

  for (const check of [
    { id: 'exact', kind: 'file-exact', path: 'seed', expectedContent: 'base' },
    { id: 'match', kind: 'file-match', path: 'seed', exists: true },
    { id: 'json', kind: 'json-assert', path: 'data.json', assertions: [{ pointer: '/x', equals: 1 }] },
    { id: 'rubric', kind: 'judge-rubric', criterion: 'ok', evidence: ['final-output'] },
    { ...live, runOnFrozenSnapshot: true },
  ]) {
    await write(cwd, 'updated.json', { ...suiteDoc, cases: [{ ...c, checks: [check] }] });
    const report = await dryRunRegrade(root, { suite: [path.join(cwd, 'updated.json')] });
    expect(report.sideEffects.setupCommands).toEqual([{ caseKey: 'demo::one', commands: ['git branch topic'] }]);
    expect(report.sideEffects.hasAnyExternalSideEffects).toBe(true);
    expect(report.blockingReasons).toContain('externalSideEffects');
    expect(report.canAutoAuthorizeForExplicitUserRequest).toBe(false);
    expect(report.humanSummary).toContain('git branch topic');
    expect(report.humanSummary).not.toContain('echo base');
  }
});

it('discloses only Git setup needed for pending grades on run resume', async () => {
  const cwd = await fixture();
  const resume = path.join(cwd, 'run');
  const workspace = {
    setupCommands: ['echo base > seed'],
    git: { commits: [{ message: 'init' }], setupCommands: ['git branch topic'] },
  };
  const grade = await localRun(cwd, [
    { id: 'reuse', prompt: 'go', workspace, checks: [{ id: 'git', kind: 'git-state', clean: true }] },
    { id: 'restore', prompt: 'go', workspace, checks: [{ id: 'file', kind: 'file-match', path: 'seed', exists: true }] },
  ]);
  expect(grade.trials.map(t => t.status)).toEqual(['passed', 'passed']);
  await fs.unlink(path.join(resume, 'grades/v1/grade.json'));
  const report = await dryRunPlan(path.join(cwd, 'plan.json'), { resume });
  expect(report.estimatedCalls.subjectTrials).toBe(0);
  expect(report.sideEffects.setupCommands).toEqual([{ caseKey: 'demo::restore', commands: ['git branch topic'] }]);
  expect(report.humanSummary).not.toContain('echo base');
});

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
  expect.soft(report.warnings.filter(w => w.code === 'ablatedRequiredTriggerPositive').map(w => [w.ref, w.caseKey]))
    .toEqual([['off', 'demo::one'], ['removed', 'demo::one'], ['off', 'demo::two'], ['removed', 'demo::two']]);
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

it('names the offending field or flag on symlinked paths without leaking raw path values', async () => {
  const { cwd, file } = await setup();
  const realDir = path.join(cwd, 'real-secret-dir');
  await fs.mkdir(path.join(realDir, 'repo'), { recursive: true });
  await fs.mkdir(path.join(realDir, 'demo'), { recursive: true });
  await fs.writeFile(path.join(realDir, 'demo/SKILL.md'), 'demo');
  await write(realDir, 'cases.json', { ...suiteDoc, cases: [item] });
  await write(realDir, 'plan.json', draft);
  const link = path.join(cwd, 'alias-link');
  await fs.symlink(realDir, link, 'junction');

  const expectLabeledSymlinkError = async (promise: Promise<unknown>, label: string) => {
    try {
      await promise;
      expect.unreachable(`expected ${label} symlink error`);
    } catch (error) {
      expect(error).toMatchObject({ code: 'invalidArguments', exit: 2 });
      const message = (error as Error).message;
      expect(message).toContain(label);
      expect(message).toMatch(/symlink/i);
      expect(message).toMatch(/\/private\/tmp/);
      expect(message).not.toContain('real-secret-dir');
      expect(message).not.toContain('alias-link');
    }
  };

  await expectLabeledSymlinkError(dryRunPlan(path.join(link, 'plan.json'), { noConfig: true }), '--plan');

  await write(cwd, 'plan-ws.json', {
    ...draft,
    variants: [{ id: 'v', subject: { kind: 'aw-plugins', workspaceRoot: path.join(link, 'repo'), plugins: { demo: {} } } }],
  });
  await expectLabeledSymlinkError(
    dryRunPlan(path.join(cwd, 'plan-ws.json'), { noConfig: true }),
    'variants[].subject.workspaceRoot',
  );

  await write(cwd, 'plan-dirs.json', {
    ...draft,
    variants: [{ id: 'v', subject: { kind: 'skill-dirs', dirs: [path.join(link, 'demo')] } }],
  });
  await expectLabeledSymlinkError(
    dryRunPlan(path.join(cwd, 'plan-dirs.json'), { noConfig: true }),
    'variants[].subject.dirs',
  );

  await write(cwd, 'plan-suite.json', { ...draft, suite: path.join(link, 'cases.json') });
  await expectLabeledSymlinkError(dryRunPlan(path.join(cwd, 'plan-suite.json'), { noConfig: true }), 'suite');

  await expectLabeledSymlinkError(
    dryRunPlan(file, { noConfig: true, suiteOverride: [path.join(link, 'cases.json')] }),
    '--suite',
  );

  await expectLabeledSymlinkError(dryRunPlan(file, { noConfig: true, resume: path.join(link, 'run') }), '--resume');
  await expectLabeledSymlinkError(runPlan(file, path.join(link, 'run'), { noConfig: true }), '--out');
  await expectLabeledSymlinkError(dryRunRegrade(path.join(link, 'run')), 'run directory');
  await expectLabeledSymlinkError(dryRunCompare(path.join(link, 'run')), 'run directory');
  await expectLabeledSymlinkError(readEvalStatus(path.join(link, 'run')), 'status directory');

  await write(realDir, 'eval-config.json', { schemaVersion: 'aw.eval-config.v1', targets: {}, judges: {} });
  await expect(loadUserConfig({ config: path.join(link, 'eval-config.json') })).rejects.toMatchObject({
    code: 'invalidConfig',
    exit: 3,
  });
});

it('labels --plan-base-dir symlinks and preserves --out ENOTDIR diagnostics in CLI runs', async () => {
  const { cwd, file } = await setup();
  const realDir = path.join(cwd, 'real-cli-dir');
  await fs.mkdir(realDir, { recursive: true });
  const link = path.join(cwd, 'cli-link');
  await fs.symlink(realDir, link, 'junction');
  const fileParent = path.join(cwd, 'not-a-dir');
  await fs.writeFile(fileParent, 'plain');

  const stdinRun = spawnSync(
    process.execPath,
    [bin, 'run', '--plan', '-', '--dry-run', '--plan-base-dir', link, '--json', '--no-config'],
    { input: JSON.stringify(draft), cwd, encoding: 'utf8', timeout: 10000 },
  );
  expect(stdinRun.status).toBe(2);
  const stdinErr = JSON.parse(stdinRun.stdout);
  expect(stdinErr).toMatchObject({ code: 'invalidArguments' });
  expect(stdinErr.message).toContain('--plan-base-dir');
  expect(stdinErr.message).toMatch(/symlink/i);
  expect(stdinErr.message).not.toContain('cli-link');
  expect(stdinErr.message).not.toContain('real-cli-dir');

  const enotdir = invoke(cwd, 'run', '--plan', file, '--out', path.join(fileParent, 'run'), '--dry-run');
  expect(enotdir.exit).toBe(2);
  expect(enotdir.data).toMatchObject({ code: 'invalidArguments' });
  expect(enotdir.data.message).toContain('--out has a non-directory parent');

  const canaryFile = path.join(cwd, 'CANARY-FILE');
  await fs.writeFile(canaryFile, 'plain');
  const absDraft = { ...draft, suite: path.join(cwd, 'cases.json') };
  const baseEnotdir = spawnSync(
    process.execPath,
    [bin, 'run', '--plan', '-', '--dry-run', '--plan-base-dir', path.join(canaryFile, 'x'), '--json', '--no-config'],
    { input: JSON.stringify(absDraft), cwd, encoding: 'utf8', timeout: 10000 },
  );
  expect(baseEnotdir.status).toBe(2);
  const baseEnotdirErr = JSON.parse(baseEnotdir.stdout);
  expect(baseEnotdirErr).toMatchObject({ code: 'invalidArguments' });
  expect(baseEnotdirErr.message).toContain('--plan-base-dir has a non-directory parent');
  expect(baseEnotdirErr.message).not.toContain('CANARY-FILE');

  const overlong = path.join(cwd, 'CANARY-LONG-' + 'a'.repeat(5000));
  const baseTooLong = spawnSync(
    process.execPath,
    [bin, 'run', '--plan', '-', '--dry-run', '--plan-base-dir', overlong, '--json', '--no-config'],
    { input: JSON.stringify(absDraft), cwd, encoding: 'utf8', timeout: 10000 },
  );
  expect(baseTooLong.status).toBe(2);
  const baseTooLongErr = JSON.parse(baseTooLong.stdout);
  expect(baseTooLongErr).toMatchObject({ code: 'invalidArguments' });
  expect(baseTooLongErr.message).toContain('--plan-base-dir path is too long');
  expect(baseTooLongErr.message).not.toContain('CANARY-LONG');

  await write(cwd, 'plan-dirs-enotdir.json', {
    ...draft,
    variants: [{ id: 'v', subject: { kind: 'skill-dirs', dirs: [path.join(canaryFile, 'x')] } }],
  });
  const dirsEnotdir = invoke(cwd, 'run', '--plan', path.join(cwd, 'plan-dirs-enotdir.json'), '--dry-run');
  expect(dirsEnotdir.exit).toBe(2);
  expect(dirsEnotdir.data).toMatchObject({ code: 'invalidArguments' });
  expect(dirsEnotdir.data.message).toContain('variants[].subject.dirs has a non-directory parent');
  expect(dirsEnotdir.data.message).not.toContain('CANARY-FILE');
});

function simulateWindowsLstat() {
  const lstat = fs.lstat;
  vi.spyOn(fs, 'lstat').mockImplementation((...args) =>
    lstat(...args).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOTDIR' || error.code === 'ENAMETOOLONG') error.code = 'ENOENT';
      throw error;
    }),
  );
}

it.each([
  { input: path.join('CANARY-FILE', 'sub'), code: 'ENOTDIR', diagnostic: 'has a non-directory parent' },
  { input: 'CANARY-LONG'.padEnd(256, 'a'), code: 'ENAMETOOLONG', diagnostic: 'path is too long' },
  { input: path.join('missing', 'CANARY-LONG'.padEnd(256, 'a')), code: 'ENAMETOOLONG', diagnostic: 'path is too long' },
])('recovers $code from Windows lstat ENOENT without leaking paths', async ({ input, code, diagnostic }) => {
  const { cwd, file } = await setup();
  await fs.writeFile(path.join(cwd, 'CANARY-FILE'), 'plain');
  await write(cwd, 'plan.json', {
    ...draft, variants: [{ id: 'v', subject: { kind: 'skill-dirs', dirs: [input] } }],
  });
  simulateWindowsLstat();
  await expect(checkedPath(path.join(cwd, input))).rejects.toMatchObject({
    code, message: expect.not.stringContaining('CANARY'),
  });
  const preview = dryRunPlan(file, { noConfig: true });
  await expect(preview).rejects.toMatchObject({
    code: 'invalidArguments', exit: 2,
    message: expect.stringContaining('variants[].subject.dirs ' + diagnostic),
  });
  await expect(preview).rejects.not.toThrow(/CANARY/);
});

it('allows file leaves and missing 255-character names but rejects symlink parents with Windows lstat', async () => {
  const { cwd, file } = await setup();
  const link = path.join(cwd, 'CANARY-LINK');
  await fs.symlink(path.join(cwd, 'demo'), link, 'junction');
  simulateWindowsLstat();
  const missing = path.join(cwd, 'a'.repeat(255));
  await expect(checkedPath(missing)).resolves.toBe(missing);
  await expect(dryRunPlan(file, { noConfig: true, suiteOverride: [path.join(cwd, 'cases.json')] }))
    .resolves.toMatchObject({ mode: 'run' });
  await expect(checkedPath(path.join(link, 'sub'), '--out')).rejects.toMatchObject({
    code: 'invalidArguments', message: expect.stringContaining('--out crosses a symlink'),
  });
});

it('keeps literal compare criteria when Windows lstat masks invalid paths', async () => {
  const cwd = await fixture();
  await localRun(cwd, [{ id: 'one', prompt: 'go', checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }] }], {
    variants: ['a', 'b'].map(id => ({ id, subject: { kind: 'none' } })),
  });
  simulateWindowsLstat();
  for (const criteria of [path.join(cwd, 'plan.json', 'sub'), 'a'.repeat(256), path.join(cwd, 'missing', 'a'.repeat(256))]) {
    await expect(prepareCompare(path.join(cwd, 'run'), { criteria }, true)).resolves.toMatchObject({ criteria });
  }
});

const rubric = { kind: 'judge-rubric', id: 'score', criterion: 'ok', evidence: ['final-output'] };
const alpha = { driver: 'codex', model: 'alpha', effort: 'high' } as const;
const beta = { driver: 'pi', model: 'vendor/beta', effort: 'high' } as const;
const cross = [
  { id: 'a', materializationPlatform: 'generic', agent: alpha, judge: beta },
  { id: 'b', materializationPlatform: 'generic', agent: beta, judge: alpha },
];
async function previewInput(checks: object[] = [rubric], targets: object[] = cross) {
  const baseDir = await temp();
  await write(baseDir, 'cases.json', { ...suiteDoc, cases: [{ id: 'one', prompt: 'go', checks }] });
  return { baseDir, draft: { ...plan, variants: [variants[0]], targets } };
}

it('budgets cross-judges and an adjacent @ check separately without a false self-match', async () => {
  const fixed = { ...alpha, model: 'fixed' };
  const input = await previewInput([rubric, { ...rubric, id: 'score@a', judge: fixed }],
    [{ ref: 'a', judge: 'reviewer' }, { ...cross[1], judge: 'codex:alpha@high' }]);
  const price = { inputPerMillionUsd: 1_000_000, outputPerMillionUsd: 0 };
  const options = { config: path.join(input.baseDir, 'config.json'), userConfig: {
    schemaVersion: 'aw.eval-config.v1' as const, targets: { a: { materializationPlatform: 'generic' as const, agent: alpha } },
    judges: { reviewer: beta }, pricingOverrides: { alpha: price, beta: price, fixed: price },
  } };
  const report = await dryRunPlan(input, options);
  expect(report.judges).toMatchObject([
    { ref: 'demo::one/score', targetId: 'a', source: 'target', agent: beta, configOrigin: 'preset' },
    { ref: 'demo::one/score', targetId: 'b', source: 'target', agent: alpha, configOrigin: 'inline-plan' },
    { ref: 'demo::one/score@a', source: 'check', agent: fixed },
  ]);
  expect(report.judges[2]).not.toHaveProperty('targetId');
  expect(report.estimatedCalls.maxJudgeCalls).toBe(4);
  expect(report.warnings.map(w => w.code)).toEqual(['judgesDifferAcrossTargets']);
  expect(report.blockingReasons).toEqual([]);
  expect(report.humanSummary).toMatch(/不同.*评判|评判.*不同/);
  for (const [i, row] of report.judges.entries()) {
    const sample = { role: 'grader' as const, agent: row.agent!, channel: row.effectiveEndpoint!.channel,
      durationMs: 10, usage: { uncachedInputTokens: 10 ** i } };
    await updateUsageCache([sample, sample, sample], options);
  }
  expect((await dryRunPlan(input, options)).estimate?.estimatedApiCostUsdRange).toEqual({ min: 211, max: 211 });
  const overridden = await dryRunPlan(input, { ...options, judgeOverride: alpha });
  expect(overridden.judges).toMatchObject([{ source: 'cli', agent: alpha }, { source: 'cli', agent: alpha }]);
  expect(overridden.judges.every(j => !('targetId' in j))).toBe(true);
  expect(overridden.warnings.map(w => w.code)).toEqual(['judgeMatchesSubsetOfTargets']);
});

it('coalesces equivalent judges from different sources and blocks one missing assignment', async () => {
  const input = await previewInput([rubric], [cross[0], { id: 'b', materializationPlatform: 'generic', agent: beta }]);
  const missing = await dryRunPlan(input, { noConfig: true });
  expect(missing.judges).toMatchObject([{ targetId: 'a', blocked: false }, { targetId: 'b', source: 'missing', blocked: true }]);
  expect(missing.blockingReasons).toContain('missingJudgeForRubric');
  const same = await dryRunPlan({ ...input, draft: { ...input.draft, grader: { defaultJudge: beta } } });
  expect(same.judges).toHaveLength(1);
  expect(same.judges[0]).not.toHaveProperty('targetId');
  expect(same.warnings.map(w => w.code)).not.toContain('judgesDifferAcrossTargets');
  expect(same.warnings.map(w => w.code)).toContain('judgeMatchesSubsetOfTargets');
});

it('admits mixed judges per assigned target and never waives readonly enforcement', async () => {
  const targets = [{ ...cross[0], judge: alpha, isolation: 'strict' }, { ...cross[1], judge: 'acp/agy:gemini' }];
  const input = await previewInput([rubric], targets);
  const denied = await dryRunPlan(input);
  expect(denied.blockingReasons).toContain('judgeSafetyInsufficient');
  expect(denied.judges).toMatchObject([{ blocked: false }, {
    blocked: false, credentialExposureRisk: true, requiresExplicitOptIn: 'allowUnrestrictedJudge',
  }]);
  expect(denied.canAutoAuthorizeForExplicitUserRequest).toBe(false);
  expect(denied.humanSummary).toContain('--allow-unrestricted-judge');
  expect(denied.humanSummary).not.toContain('已阻断');
  const allow = { allowUnrestrictedJudge: true };
  expect((await dryRunPlan(input, allow)).judges).toMatchObject([
    { blocked: false, credentialExposureRisk: false }, { blocked: false, credentialExposureRisk: true },
  ]);
  const readonly = await dryRunPlan(await previewInput([{ ...rubric, mode: 'readonly-agent' }], targets), allow);
  expect(readonly.blockingReasons).toContain('readonlyAgentEnforcementRequired');
  expect(readonly.judges).toMatchObject([{ blocked: false }, { blocked: true, credentialExposureRisk: false }]);
  const shared = { driver: 'acp', acpCommand: [process.execPath] };
  const mixed = await previewInput([rubric], [targets[0], { ...cross[1], judge: shared }]);
  expect((await dryRunPlan(mixed, allow)).judges[1].blocked).toBe(false);
  const file = path.join(mixed.baseDir, 'plan.json');
  await write(mixed.baseDir, 'plan.json', mixed.draft);
  const materialize = vi.spyOn(materialization, 'materialize').mockRejectedValue(new Error('reached materialization'));
  await expect(runPlan(file, path.join(mixed.baseDir, 'run'), allow)).rejects.toThrow('reached materialization');
  await expect(runPlan(file, path.join(mixed.baseDir, 'run'), { ...allow, strictIsolation: true }))
    .rejects.toMatchObject({ code: 'hostIsolationConflict' });
  expect(materialize).toHaveBeenCalledOnce();
});

it('scrubs sensitive judge and compare args in library previews without target extraArgs', async () => {
  const secretJudge = { ...alpha, extraArgs: ['--token', 'judge-canary', '--verbose'] };
  const acpJudge = { driver: 'acp' as const, acpCommand: ['tool', '--api-key', 'acp-canary'] };
  const cacheToken = 'cache-secret-canary';
  vi.stubEnv('DEMO_CACHE_TOKEN', cacheToken);
  vi.stubEnv('AW_SKILL_EVAL_CACHE_DIR', path.join(await temp(), cacheToken));
  const planPreview = await dryRunPlan(
    await previewInput([rubric], [{ ...cross[0], judge: secretJudge }, { ...cross[1], judge: acpJudge }]),
    { noConfig: true },
  );
  expect(planPreview.judges[0].agent?.extraArgs).toEqual(['--token', '[REDACTED]', '--verbose']);
  expect(planPreview.judges[1].agent?.acpCommand).toEqual(['tool', '--api-key', '[REDACTED]']);
  expect(planPreview.sideEffects.acpCommands[0]?.command).toEqual(['tool', '--api-key', '[REDACTED]']);
  expect(planPreview.defaultOutputRoot).toContain('[REDACTED]');
  expect(planPreview.blockingReasons).toContain('judgeSafetyInsufficient');
  expect(JSON.stringify(planPreview)).not.toContain('judge-canary');
  expect(JSON.stringify(planPreview)).not.toContain('acp-canary');
  expect(JSON.stringify(planPreview)).not.toContain(cacheToken);

  const cwd = await fixture();
  const c = { id: 'same', prompt: 'go', checks: [{ id: 'ok', kind: 'file-diff-scope', unchanged: true }] };
  await localRun(cwd, [c], {
    grader: { defaultJudge: alpha },
    variants: ['a', 'b'].map(id => ({ id, subject: { kind: 'none' } })),
  });
  await write(cwd, 'updated.json', { ...suiteDoc, cases: [{ ...c, checks: [rubric] }] });
  const offlineJudge = { ...alpha, extraArgs: ['--token', 'offline-canary'] };
  const regradePreview = await dryRunRegrade(path.join(cwd, 'run'), {
    noConfig: true,
    suite: [path.join(cwd, 'updated.json')],
    judge: offlineJudge,
  });
  expect(regradePreview.judges[0].agent?.extraArgs).toEqual(['--token', '[REDACTED]']);
  expect(JSON.stringify(regradePreview)).not.toContain('offline-canary');

  const comparePreview = await dryRunCompare(path.join(cwd, 'run'), { noConfig: true, judge: offlineJudge });
  expect(comparePreview.judges[0].agent?.extraArgs).toEqual(['--token', '[REDACTED]']);
  expect(JSON.stringify(comparePreview)).not.toContain('offline-canary');
});

it('checks every raw file parent, including separators and dot segments before resolving', async () => {
  const { cwd, file } = await setup();
  for (const suffix of ['/', '//', '/.', '/../cases.json', '/./../cases.json']) {
    await expect.soft(checkedPath(file + suffix)).rejects.toMatchObject({ code: 'ENOTDIR' });
    await expect.soft(noLinks(file + suffix)).rejects.toMatchObject({ code: 'ENOTDIR' });
  }
  await expect(checkedPath(cwd + '/missing/../plan.json/..')).rejects.toMatchObject({ code: 'ENOTDIR' });
});

it.each([path.posix, path.win32])('preserves file parents relative to a base using $sep', async api => {
  const { cwd, file } = await setup();
  const dirStat = await fs.lstat(cwd);
  const fileStat = await fs.lstat(file);
  const base = api === path.posix ? '/work' : 'C:\\work';
  const fileName = api.join(base, 'file');
  vi.spyOn(fs, 'lstat').mockImplementation(async name => name === fileName ? fileStat : dirStat);
  for (const suffix of ['', api.sep, '.', '..' + api.sep + 'target']) {
    await expect.soft(checkedPath('file' + api.sep + suffix, 'suite', { baseDir: base, pathApi: api }))
      .rejects.toMatchObject({ code: 'ENOTDIR' });
  }
  await expect(checkedPath('..foo', 'suite', { baseDir: base, pathApi: api })).resolves.toBe(api.join(base, '..foo'));
  if (api === path.win32) {
    for (const absolute of ['D:\\other\\file', '\\\\host\\share\\file']) {
      await expect(checkedPath(absolute, 'suite', { baseDir: base, pathApi: api })).resolves.toBe(absolute);
    }
  }
});

const pathFailure = { code: 'invalidArguments', exit: 2, message: expect.not.stringContaining('CANARY') };
it('rejects raw relative paths before resolving a draft or file plan', async () => {
  const { cwd, file } = await setup();
  await fs.writeFile(path.join(cwd, 'CANARY'), 'plain');
  for (const [label, fields] of [
    ['suite', { suite: 'CANARY/../cases.json' }],
    ['variants[].subject.workspaceRoot', { variants: [{ id: 'v', subject: { ...plugin, workspaceRoot: 'CANARY/../repo' } }] }],
    ['variants[].subject.dirs', { variants: [{ id: 'v', subject: { kind: 'skill-dirs', dirs: ['CANARY/../demo'] } }] }],
  ] as const) {
    const input = { ...draft, ...fields };
    await write(cwd, 'plan.json', input);
    for (const source of [file, { draft: input, baseDir: cwd }]) {
      const result = dryRunPlan(source, { noConfig: true });
      await expect.soft(result).rejects.toMatchObject(pathFailure);
      await expect.soft(result).rejects.toThrow(label);
    }
  }
});

it('rejects invalid JS output, base and report paths even when lexical resolution would succeed', async () => {
  const { cwd, file } = await setup();
  const marker = path.join(cwd, 'CANARY');
  await fs.writeFile(marker, 'plain');
  for (const outputDir of [marker + '/', marker + '/.', marker + '/../dest', marker + 'a'.repeat(5000)]) {
    await expect.soft(dryRunPlan(file, { noConfig: true, outputDir })).rejects.toMatchObject(pathFailure);
  }
  await expect.soft(dryRunPlan({ draft, baseDir: marker + '/..' }, { noConfig: true })).rejects.toMatchObject(pathFailure);
  await expect.soft(loadGrade(marker + '/..', 'v1')).rejects.toMatchObject(pathFailure);
  await expect.soft(loadSuites([marker + '/../cases.json'])).rejects.toMatchObject(pathFailure);
  await expect.soft(dryRunRegrade(cwd, { resume: 'CANARY/..' })).rejects.toMatchObject({
    ...pathFailure, message: 'Invalid identifier',
  });
});

it('sanitizes invalid path diagnostics on CLI inputs, including positional directories and resume', async () => {
  const { cwd, file } = await setup();
  const marker = path.join(cwd, 'CANARY');
  await fs.writeFile(marker, 'plain');
  const long = marker + 'x'.repeat(5000);
  const nested = marker + '/child';
  for (const args of [
    ['run', '--plan', long, '--dry-run'],
    ['run', '--plan', file, '--suite', marker + '/../cases.json', '--dry-run'],
    ['run', '--plan', file, '--out', marker + '/.', '--dry-run'],
    ['cases', 'validate', nested], ['status', long], ['report', nested],
    ['regrade', long, '--dry-run'], ['compare', nested, '--dry-run'],
    ['run', '--resume', nested, '--dry-run'], ['compare', '--resume', long, '--dry-run'],
  ]) {
    const result = invoke(cwd, ...args);
    expect.soft(result, args[0]).toMatchObject({ exit: 2, data: { code: 'invalidArguments' } });
    expect.soft(result.output).not.toContain('CANARY');
  }
});

it('sanitizes a failed --out ancestor lookup without changing explicit config errors', async () => {
  const { cwd, file } = await setup();
  const args = ['run', '--plan', file, '--dry-run'];
  const config = path.join(cwd, 'CANARY-config');
  expect(invoke(cwd, ...args, '--config', config)).toMatchObject({ exit: 2, data: { code: 'invalidArguments' } });
  await fs.writeFile(config, '{');
  expect(invoke(cwd, ...args, '--config', config)).toMatchObject({ exit: 3, data: { code: 'invalidConfig' } });
  await write(cwd, 'CANARY-config', { schemaVersion: 'aw.eval-config.v1', token: 'CANARY' });
  expect(invoke(cwd, ...args, '--config', config)).toMatchObject({ exit: 3, data: { code: 'sensitiveConfigRejected' } });
  const result = invoke(cwd, ...args, '--out', 'results', '--config', config + 'x'.repeat(5000));
  expect.soft(result).toMatchObject({ exit: 2, data: { code: 'invalidArguments' } });
  expect(result.output).not.toContain('CANARY');
});

it.skipIf(process.platform === 'win32')('rejects a symlink loop before a parent segment can erase it', async () => {
  const { cwd, file } = await setup();
  const link = path.join(cwd, 'CANARY-loop');
  await fs.symlink(link, link);
  await expect(dryRunPlan(file, { noConfig: true, suiteOverride: [link + '/../cases.json'] }))
    .rejects.toMatchObject(pathFailure);
});

it('rejects file roots before looking up report and resume files under them', async () => {
  const cwd = await temp();
  const file = path.join(cwd, 'CANARY');
  await fs.writeFile(file, 'plain');
  for (const read of [dryRunRegrade, dryRunCompare, readEvalStatus, (root: string) => loadGrade(root, 'v1')])
    await expect.soft(read(file)).rejects.toMatchObject(pathFailure);
  const report = invoke(cwd, 'report', file);
  expect.soft(report).toMatchObject({ exit: 2, data: { code: 'invalidArguments' } });
  expect(report.output).not.toContain('CANARY');
});

it.skipIf(process.platform === 'win32')('sanitizes total path length failures beyond a missing ancestor', async () => {
  const cwd = await temp();
  const long = path.join(cwd, 'CANARY', ...Array(26).fill('a'.repeat(200)));
  await expect(fs.lstat(long)).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
  await expect(readEvalStatus(long)).rejects.toMatchObject(pathFailure);
});

it('sanitizes non-directory descendants of suite and report inputs in JS and CLI', async () => {
  const { cwd } = await setup();
  const file = path.join(cwd, 'cases.json');
  const canary = 'CANARY';
  await fs.writeFile(path.join(cwd, canary), 'plain');
  const checkCli = (...args: string[]) => {
    const result = invoke(cwd, ...args);
    expect.soft(result).toMatchObject({ exit: 2, data: { code: 'invalidArguments' } });
    expect.soft(result.output).not.toContain(canary);
  };
  for (const workspace of [{ fixtureDir: canary }, { pathPrepend: [canary] }, { fixtureDir: canary + '/nested' }]) {
    await write(cwd, 'cases.json', { ...suiteDoc, cases: [{ ...item, workspace }] });
    await expect.soft(loadSuites([file])).rejects.toMatchObject(pathFailure);
    checkCli('cases', 'validate', file);
  }
  const root = path.join(cwd, 'CANARY-run');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'grades'), 'plain');
  await fs.writeFile(path.join(root, 'comparisons'), 'plain');
  await expect.soft(loadGrade(root, 'v1')).rejects.toMatchObject(pathFailure);
  await expect.soft(readRunComparison(root, undefined, true)).rejects.toMatchObject(pathFailure);
  checkCli('report', root, '--grade', 'v1');
  checkCli('report', root);
  checkCli('report', root, '--no-reveal');
  checkCli('report', root, '--breakdown', 'suite');
});

it.runIf(['darwin', 'linux'].includes(process.platform))('sanitizes snapshot and report names exceeding PATH_MAX', async () => {
  const cwd = await temp();
  const limit = process.platform === 'darwin' ? 1024 : 4096;
  let root = path.join(cwd, 'CANARY');
  while (root.length < limit - 9) root += '/' + 'a'.repeat(Math.min(200, limit - 10 - root.length));
  await expect(fs.lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect.soft(readEvalStatus(root)).rejects.toMatchObject(pathFailure);
  for (const command of ['status', 'report']) {
    const result = invoke(cwd, command, root);
    expect.soft(result).toMatchObject({ exit: 2, data: { code: 'invalidArguments' } });
    expect.soft(result.output).not.toContain('CANARY');
  }
});

it('edits whole profiles through the CLI, protects references and refuses damaged config', async () => {
  const cwd = await temp();
  const config = path.join(cwd, 'config.json');
  const edit = (...args: string[]) => invoke(cwd, 'config', ...args, '--config', config);
  await write(cwd, 'config.json', {
    schemaVersion: 'aw.eval-config.v1', judges: { j: alpha, d: beta, s: alpha },
    targets: { a: { materializationPlatform: 'generic', agent: alpha }, b: { materializationPlatform: 'generic', agent: beta } },
  });
  const set = (...args: string[]) => edit('set-profile', 'cross', ...args);
  expect(set('--target', 'a:j', '--target', 'b', '--default-judge', 'd', '--user-simulator', 's', '--label', 'Pair').exit).toBe(0);
  expect(edit('show').data.config.profiles.cross).toEqual({
    targets: [{ ref: 'a', judge: 'j' }, { ref: 'b' }], defaultJudge: 'd', userSimulator: 's', label: 'Pair',
  });
  for (const [group, name] of [['target', 'a'], ['judge', 'j'], ['judge', 'd'], ['judge', 's']])
    expect(edit('unset', group, name)).toMatchObject({ exit: 2, data: { code: 'invalidConfig' } });
  for (const args of [[], ['--target', 'a:j:j'], ['--target', 'a:'], ['--target', 'missing']])
    expect(set(...args).exit).toBe(2);
  await write(cwd, 'cases.json', { ...suiteDoc, cases: [{ id: 'one', prompt: 'go', checks: [rubric] }] });
  await write(cwd, 'plan.json', { ...plan, variants: [variants[0]] });
  const run = (...args: string[]) => invoke(cwd, 'run', '--plan', 'plan.json', '--dry-run', '--config', config, ...args);
  expect(run('--profile', 'cross')).toMatchObject({ exit: 0, data: {
    targetResolutionSource: 'cli-profile', judges: [{ agent: alpha }, { agent: beta }],
  } });
  expect(run('--target', 'a:j').exit).toBe(2);
  expect(run('--profile', 'cross', '--tier', 'fast').exit).toBe(2);
  expect(set('--target', 'b').exit).toBe(0);
  expect(edit('show').data.config.profiles.cross).toEqual({ targets: [{ ref: 'b' }] });
  expect(edit('unset', 'profile', 'cross').exit).toBe(0);
  expect(edit('unset', 'target', 'b').exit).toBe(0);
  for (const damaged of ['{', '{"schemaVersion":"aw.eval-config.v2"}']) {
    await fs.writeFile(config, damaged);
    expect(set('--target', 'a')).toMatchObject({ exit: 3, data: { code: 'invalidConfig' } });
    expect(await fs.readFile(config, 'utf8')).toBe(damaged);
  }
});

it('requires confirmation for discarded profile or plan pairings while preserving equivalent pairs', async () => {
  const { baseDir } = await previewInput();
  const pair = { targets: [{ ref: 'a', judge: 'j' }] };
  const userConfig = {
    schemaVersion: 'aw.eval-config.v1', defaultJudge: 'j', judges: { j: beta, k: alpha },
    targets: { a: { materializationPlatform: 'generic', agent: alpha, tiers: ['fast'] } },
    profiles: { old: pair, same: pair, changed: { targets: [{ ref: 'a', judge: 'k' }] } },
  } as const;
  for (const source of [pair, { profile: 'old' }]) {
    const draft = { schemaVersion: plan.schemaVersion, suite: plan.suite, trials: 1, variants: [variants[0]], ...source };
    const input = { baseDir, draft };
    for (const override of [{ profile: 'changed' }, { targetOverrides: ['a'] }, { tier: 'fast' }] as const) {
      const report = await dryRunPlan(input, { userConfig, ...override });
      expect(report.warnings.map(w => w.code)).toContain('targetJudgeOverridesCleared');
      expect(report.blockingReasons).toContain('targetJudgeOverridesCleared');
      expect(report.canAutoAuthorizeForExplicitUserRequest).toBe(false);
    }
    expect((await dryRunPlan(input, { userConfig, profile: 'same' })).warnings.map(w => w.code))
      .not.toContain('targetJudgeOverridesCleared');
  }
});

it('requires confirmation when a profile drops target aliases or strict isolation', async () => {
  const { baseDir } = await previewInput();
  const pair = { ref: 'a', judge: 'j' };
  const userConfig = {
    schemaVersion: 'aw.eval-config.v1', judges: { j: beta },
    targets: { a: { materializationPlatform: 'generic', agent: alpha } },
    profiles: { one: { targets: [pair] } },
  } as const;
  for (const targets of [
    [{ ...pair, id: 'left', isolation: 'strict' }, { ...pair, id: 'right' }],
    [{ ...pair, id: 'left' }],
    [{ ...pair, isolation: 'strict' }],
  ]) {
    const draft = { ...plan, variants: [variants[0]], targets };
    const report = await dryRunPlan({ baseDir, draft }, { userConfig, profile: 'one' });
    expect.soft(report.warnings.map(w => w.code)).toContain('targetJudgeOverridesCleared');
    expect.soft(report.blockingReasons).toContain('targetJudgeOverridesCleared');
    expect.soft(report.canAutoAuthorizeForExplicitUserRequest).toBe(false);
  }
});

it('limits positive trigger warnings to the actual missing skill, variant and case', async () => {
  const { cwd, file } = await setup();
  const cases = [
    { id: 'needs', prompt: 'go', checks: [{ id: 'load', kind: 'trigger-loaded', expectedLoadedSkills: ['other'] }] },
    { id: 'negative', prompt: 'go', checks: [{ ...item.checks[0], expectedLoaded: false }] },
    { id: 'optional', prompt: 'go', checks: [{ ...item.checks[0], required: false },
      { id: 'scope', kind: 'file-diff-scope', unchanged: true }] },
  ];
  await write(cwd, 'plan.json', { ...draft, variants: [variants[1], variants[4]] });
  await write(cwd, 'cases.json', { ...suiteDoc, cases });
  const preview = await dryRunPlan(file);
  expect(preview.warnings.filter(w => w.code === 'ablatedRequiredTriggerPositive')).toMatchObject([
    { ref: 'local', caseKey: 'demo::needs' },
  ]);
});

it('never offers an advisory waiver for extra arguments, readonly checks or simulated users', async () => {
  const input = await previewInput();
  const advisory = { driver: 'acp', acpPreset: 'agy', model: 'demo' } as const;
  const checks = [rubric, { ...rubric, id: 'readonly', mode: 'readonly-agent' }];
  const interaction = { mode: 'simulated-user', persona: 'operator', goal: 'choose', stopCondition: 'done' };
  await write(input.baseDir, 'cases.json', { ...suiteDoc, cases: [{ id: 'one', prompt: 'go', checks, interaction }] });
  for (const agent of [alpha, advisory, { ...advisory, extraArgs: ['--verbose'] }]) {
    const report = await dryRunPlan(input, { judgeOverride: agent, userSimulator: agent });
    expect(report.userSimulator?.blocked).toBe(agent !== alpha);
    expect(report.judges[1].blocked).toBe(agent !== alpha);
    expect(report.judges[1]).not.toHaveProperty('requiresExplicitOptIn');
    if ('extraArgs' in agent) {
      expect(report.judges[0].blocked).toBe(true);
      expect(report.judges[0]).not.toHaveProperty('requiresExplicitOptIn');
    }
  }
});

it('distinguishes strict target isolation before collapsing a shared advisory judge', async () => {
  const input = await previewInput([rubric], [{ ...cross[0], isolation: 'strict' }, cross[1]]);
  const report = await dryRunPlan(input, { judgeOverride: { driver: 'acp', acpCommand: [process.execPath] } });
  expect(report.judges).toMatchObject([
    { targetId: 'a', blocked: true, credentialExposureRisk: false },
    { targetId: 'b', blocked: false, requiresExplicitOptIn: 'allowUnrestrictedJudge' },
  ]);
  expect(report.judges[0]).not.toHaveProperty('requiresExplicitOptIn');
});

it('preserves an equivalent profile pairing after default ACP preset expansion', async () => {
  const { baseDir } = await previewInput();
  const targets = [{ ref: 'a', judge: 'j' }];
  const userConfig = {
    schemaVersion: 'aw.eval-config.v1', judges: { j: beta },
    targets: { a: { materializationPlatform: 'generic', agent: { driver: 'acp', model: 'demo' } } },
    profiles: { same: { targets } },
  } as const;
  const draft = { ...plan, variants: [variants[0]], targets };
  const preview = await dryRunPlan({ baseDir, draft }, { profile: 'same', userConfig });
  expect(preview.warnings.map(w => w.code)).not.toContain('targetJudgeOverridesCleared');
});
