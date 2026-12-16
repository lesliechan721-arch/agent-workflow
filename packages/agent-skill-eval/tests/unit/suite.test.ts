import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { expect, it } from 'vitest';
import { loadSuites, dryRunPlan, dryRunRegrade, parsePlan } from '../../src/index.js';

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
