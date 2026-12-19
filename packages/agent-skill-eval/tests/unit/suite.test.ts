import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { editUserConfig, parseUserConfig, loadSuites, dryRunPlan, dryRunRegrade, parsePlan } from '../../src/index.js';

it('binds external bytes to the correct domain and rejects linked fixture inputs', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'suite-')));
  const source = path.join(root, 'suite.json');
  const read = async () => (await loadSuites([source]))[0].cases[0];
  try {
    const doc = {
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'a b', defaults: { maxTurns: 4 } },
      cases: [
        {
          id: 'trial',
          prompt: 'go',
          workspace: { fixtureDir: 'data', pathPrepend: ['bin'] },
          checks: [{ id: 'f', kind: 'file-exact', path: 'file', expectedFile: 'gold' }],
        },
      ],
    };
    await fs.writeFile(source, JSON.stringify(doc));
    for (const dir of ['data', 'bin']) await fs.mkdir(path.join(root, dir));
    await fs.writeFile(path.join(root, 'gold'), 'good');
    let prev = await read();
    expect(prev.caseDir).toMatch(/^a_b__trial__[0-9a-f]{8}$/);
    for (const target of ['data/x', 'bin/x', 'data/x', 'bin/x', 'defaults', 'gold']) {
      if (target === 'defaults') {
        doc.suite.defaults.maxTurns++;
        await fs.writeFile(source, JSON.stringify(doc));
      } else await fs.appendFile(path.join(root, target), 'a');
      const next = await read();
      expect(next.caseExecutionDigest === prev.caseExecutionDigest).toBe(target === 'gold');
      expect(next.gradingDigest === prev.gradingDigest).toBe(target !== 'gold');
      prev = next;
    }
    await fs.symlink(path.join(root, 'data'), path.join(root, 'bin/link'), 'junction');
    await expect(read()).rejects.toThrow();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

import { buildHtmlReportModel } from '../../src/index.js';
it('retains relative paths and clips each large UTF-8 evidence stream to 64 KiB', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'report-')));
  try {
    await fs.mkdir(path.join(root, 'trials/t'), { recursive: true });
    await fs.mkdir(path.join(root, 'grades/v1'), { recursive: true });
    await fs.writeFile(path.join(root, 'plan.snapshot.json'), '{"cells":[]}');
    await fs.writeFile(
      path.join(root, 'grades/v1/grade.json'),
      '{"gradeId":"v1","trials":[{"trialPath":"trials/t"}]}',
    );
    for (const file of ['trajectory.jsonl', 'workspace-diff.patch', 'final-output.md'])
      await fs.writeFile(path.join(root, 'trials/t', file), '轨'.repeat(30000));
    const model = await buildHtmlReportModel(root);
    const evidence = model.evidence['trials/t'];
    for (const item of [evidence.trajectory, evidence.diff]) {
      expect(item.path).toMatch(/^trials\/t\//);
      expect(item.truncated).toBe(true);
      expect(Buffer.byteLength(item.text)).toBeLessThanOrEqual(65536);
      expect(item.text).not.toContain('\ufffd');
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('applies the ten-call ceiling and checks readonly, missing judges and inapplicable cells', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'preview-')));
  try {
    const file = path.join(root, 'plan.json');
    const c = {
      id: 'one',
      prompt: 'go',
      checks: [
        {
          id: 'j',
          kind: 'judge-rubric',
          mode: 'readonly-agent',
          criterion: 'ok',
          evidence: ['final-output'],
        },
      ],
    };
    const s = path.join(root, 's.json');
    await fs.writeFile(
      s,
      JSON.stringify({
        schemaVersion: 'aw.eval-suite.v1',
        suite: { id: 'demo' },
        cases: [c, { ...c, id: 'skip', applicableVariants: ['missing'] }],
      }),
    );
    const plan = {
      schemaVersion: 'aw.eval-plan.v1',
      suite: s,
      trials: 5,
      targets: [{ id: 't', materializationPlatform: 'generic', agent: { driver: 'pi' } }],
      variants: [{ id: 'v', subject: { kind: 'none' } }],
    };
    await fs.writeFile(file, JSON.stringify(plan));
    const preview = await dryRunPlan(file, { judgeOverride: 'codex:x' });
    expect(preview.canAutoAuthorizeForExplicitUserRequest).toBe(true);
    expect(preview.estimatedCalls.maxEngineInvocations).toBe(10);
    expect(preview.warnings.map((w) => w.code)).toEqual(['applicableVariantsEmptyMatch']);
    expect((await dryRunPlan(file)).blockingReasons).toContain('missingJudgeForRubric');
    expect(
      (await dryRunPlan(file, { judgeOverride: 'pi:x', allowUnrestrictedJudge: true })).blockingReasons,
    ).toContain('readonlyAgentEnforcementRequired');
    await fs.writeFile(file, JSON.stringify({ ...plan, trials: 6 }));
    expect(
      (await dryRunPlan(file, { judgeOverride: 'codex:x' })).canAutoAuthorizeForExplicitUserRequest,
    ).toBe(false);
    await fs.writeFile(path.join(root, 'plan.snapshot.json'), JSON.stringify(parsePlan(plan)));
    await fs.writeFile(path.join(root, 'suites.snapshot.json'), JSON.stringify(await loadSuites([s])));
    await fs.writeFile(path.join(root, 'trials.json'), '[]');
    expect((await dryRunRegrade(root)).estimatedCalls.maxEngineInvocations).toBe(0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

import { loadUserConfig } from '../../src/index.js';
it('rejects a linked preset file before reading or echoing its contents', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'config-')));
  try {
    const source = path.join(root, 'config.json');
    await fs.writeFile(source, JSON.stringify({ schemaVersion: 'aw.eval-config.v1' }));
    const link = path.join(root, 'linked.json');
    await fs.link(source, link);
    await expect(loadUserConfig({ config: link })).rejects.toMatchObject({ code: 'invalidConfig', exit: 3 });
    await expect(loadUserConfig({ env: {} })).resolves.toMatchObject({ exists: false, configPath: null });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('distinguishes missing configs from existing links and non-files', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'config-')));
  try {
    const link = path.join(root, 'alias');
    const dir = path.join(root, 'real', 'aw-skill-eval');
    await fs.mkdir(dir, { recursive: true });
    await fs.symlink(path.dirname(dir), link, 'junction');
    const config = path.join(link, 'aw-skill-eval', 'config.json');
    const env = { XDG_CONFIG_HOME: link };
    const missing = { code: 'invalidArguments', exit: 2, message: 'Config file not found.' };
    const invalid = { code: 'invalidConfig', exit: 3 };
    await expect(loadUserConfig({ env })).resolves.toMatchObject({
      source: 'default',
      exists: false,
      config: { schemaVersion: 'aw.eval-config.v1' },
    });
    await expect(loadUserConfig({ config })).rejects.toMatchObject(missing);
    await expect(loadUserConfig({ env: { AW_SKILL_EVAL_CONFIG: config } })).rejects.toMatchObject(missing);
    await fs.writeFile(config, JSON.stringify({ schemaVersion: 'aw.eval-config.v1' }));
    await expect(loadUserConfig({ env })).rejects.toMatchObject(invalid);
    await expect(loadUserConfig({ config: dir })).rejects.toMatchObject(invalid);
    await expect(loadUserConfig({ config: path.join(config, 'child') })).rejects.toMatchObject(missing);
    const dangling = path.join(root, 'dangling');
    await fs.symlink(path.join(root, 'absent'), dangling, 'junction');
    await expect(loadUserConfig({ config: dangling })).rejects.toMatchObject(invalid);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('resolves only filtered suite tiers and warns only about effective selections', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tiers-')));
  try {
    const file = path.join(root, 'plan.json');
    const suites = ['fast', 'strong'].map((id) => path.join(root, id + '.json'));
    const writeSuite = (i: number, targetTier?: string, applicableVariants?: string[]) =>
      fs.writeFile(
        suites[i],
        JSON.stringify({
          schemaVersion: 'aw.eval-suite.v1',
          suite: { id: 's' + i, targetTier },
          cases: [{ id: 'one', prompt: 'go', applicableVariants, checks: [{ id: 'clean', kind: 'tool-trace', maxCalls: 0 }] }],
        }),
      );
    const base = {
      schemaVersion: 'aw.eval-plan.v1',
      suite: 'missing',
      trials: 1,
      variants: [{ id: 'v', subject: { kind: 'none' } }],
    };
    const target = { materializationPlatform: 'generic', agent: { driver: 'pi', model: 'test' } };
    const userConfig = parseUserConfig({
      schemaVersion: 'aw.eval-config.v1',
      targets: {
        quick: { ...target, tiers: ['fast'] },
        slow: { ...target, tiers: ['strong'] },
        plain: target,
      },
    });
    const preview = (options = {}) => dryRunPlan(file, { userConfig, suiteOverride: suites, ...options });
    await writeSuite(0);
    const [old] = await loadSuites([suites[0]]);
    await writeSuite(0, 'fast');
    await writeSuite(1, 'strong');
    expect((await loadSuites(suites))[0].cases).toEqual(old.cases);
    await fs.writeFile(file, JSON.stringify(base));
    await expect(preview()).rejects.toMatchObject({ code: 'tierConflict', exit: 2 });
    await writeSuite(1, 'strong', ['absent']);
    await expect(preview()).resolves.toMatchObject({
      resolvedTargetTier: 'fast', applicableCellCount: 1,
      warnings: [{ code: 'applicableVariantsEmptyMatch', ref: 's1::one' }],
    });
    await writeSuite(1, 'strong');
    const filtered = { ...base, filter: { caseKeys: ['s0::one'] } };
    await fs.writeFile(file, JSON.stringify(filtered));
    await expect(preview()).resolves.toMatchObject({
      targetResolutionSource: 'suite-tier',
      resolvedTargetTier: 'fast',
      targets: [{ id: 'quick' }],
      warnings: [],
    });
    await fs.writeFile(file, JSON.stringify({ ...filtered, targetTier: 'strong' }));
    await expect(preview({ targetOverrides: ['quick'] })).resolves.toMatchObject({
      targetResolutionSource: 'cli-target',
      warnings: [],
    });
    await expect(preview({ tier: 'fast' })).resolves.toMatchObject({
      targetResolutionSource: 'cli-tier',
      warnings: [],
    });
    const mismatch = {
      warnings: [{ code: 'targetTierMismatch', severity: 'warn', ref: 's0' }],
      canAutoAuthorizeForExplicitUserRequest: true,
      blockingReasons: [],
    };
    await expect(preview()).resolves.toMatchObject(mismatch);
    await fs.writeFile(file, JSON.stringify({ ...filtered, targets: [{ ref: 'slow', id: 'quick' }] }));
    await expect(preview()).resolves.toMatchObject({ ...mismatch, targetResolutionSource: 'plan-targets' });
    await expect(preview({ targetOverrides: ['plain'] })).resolves.toMatchObject({ warnings: [] });
    await expect(preview({ tier: 'fast' })).resolves.toMatchObject({
      targets: [{ id: 'quick' }],
      warnings: [],
    });
    await fs.writeFile(
      file,
      JSON.stringify({
        ...filtered,
        targets: [{ ref: 'quick' }, { ref: 'slow' }],
        cells: [{ id: 'selected', variant: 'v', target: 'quick' }],
      }),
    );
    await expect(preview()).resolves.toMatchObject({ targets: [{ id: 'quick' }], warnings: [] });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('preserves the old config on failed publication and never deletes a colliding file', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-')));
  const config = path.join(root, 'prefs.json');
  const before = '{"schemaVersion":"aw.eval-config.v1"}';
  const edit = () => editUserConfig({ kind: 'set-default-judge', spec: 'pi:m' }, { config });
  try {
    await fs.writeFile(config, before);
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk failure'));
    await expect(edit()).rejects.toMatchObject({ code: 'invalidConfig', exit: 3 });
    expect(await fs.readdir(root)).toEqual(['prefs.json']);
    expect(await fs.readFile(config, 'utf8')).toBe(before);
    const open = fs.open;
    vi.spyOn(fs, 'open').mockImplementationOnce(async (file, flags, mode) => {
      await fs.writeFile(file, 'foreign', { flag: 'wx' });
      return open(file, flags, mode);
    });
    await expect(edit()).rejects.toMatchObject({ code: 'invalidConfig', exit: 3 });
    const others = (await fs.readdir(root)).filter((name) => name !== 'prefs.json');
    expect(others).toHaveLength(1);
    expect(await fs.readFile(path.join(root, others[0]), 'utf8')).toBe('foreign');
    expect(await fs.readFile(config, 'utf8')).toBe(before);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('binds ordered branches, fallback and simulator instructions to execution and validates resolved limits', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'interactions-')));
  try {
    const file = path.join(root, 'cases.json');
    const read = async (interaction: object, maxTurns?: number) => {
      await fs.writeFile(file, JSON.stringify({
        schemaVersion: 'aw.eval-suite.v1', suite: { id: 's', defaults: { maxTurns } },
        cases: [{ id: 'c', prompt: 'go', interaction, checks: [{ id: 'x', kind: 'tool-trace', maxCalls: 1 }] }],
      }));
      return (await loadSuites([file]))[0].cases[0];
    };
    const scripted = (step: object) => ({ mode: 'scripted', replies: ['ok', { reply: 'yes' }, step] });
    const branches = [{ matchPattern: '^A', reply: 'one' }, { matchPattern: '.', reply: 'two' }];
    const first = await read(scripted({ branches }));
    for (const step of [{ branches, defaultReply: 'fallback' }, { branches: [...branches].reverse() }]) {
      const next = await read(scripted(step));
      expect(next.caseExecutionDigest).not.toBe(first.caseExecutionDigest);
      expect(next.gradingDigest).toBe(first.gradingDigest);
    }
    for (const step of [
      { branches: [] }, { branches, matchPattern: '.' }, { branches, reply: 'mixed' },
      { branches, defaultReply: ' ' }, { branches: [{ matchPattern: '[', reply: 'ok' }] },
      { branches: [{ matchPattern: ' ', reply: 'ok' }] }, { branches: [{ matchPattern: '.', reply: '' }] },
    ]) await expect(read(scripted(step))).rejects.toMatchObject({ exit: 2 });
    const sim = { mode: 'simulated-user', persona: 'tester', goal: 'answer', stopCondition: 'done' };
    const initial = await read(sim);
    expect(initial.maxTurns).toBe(6);
    expect((await read(sim, 2)).interaction).toEqual({ ...sim, maxTurns: 2 });
    expect((await read({ ...sim, maxTurns: 20 }, 1)).maxTurns).toBe(20);
    for (const key of ['persona', 'goal', 'stopCondition']) {
      expect((await read({ ...sim, [key]: 'changed' })).caseExecutionDigest).not.toBe(initial.caseExecutionDigest);
      await expect(read({ ...sim, [key]: ' ' })).rejects.toMatchObject({ exit: 2 });
    }
    for (const maxTurns of [1, 21, 2.5]) {
      await expect(read({ ...sim, maxTurns })).rejects.toMatchObject({ exit: 2 });
      await expect(read(sim, maxTurns)).rejects.toMatchObject({ exit: 2 });
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
