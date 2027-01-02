import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { runPlan } from '../../src/index.js';
import { credentialRisk } from '../../src/grader/judge.js';
import { temp, bin, plan, invoke, fixturePlan, suiteDoc, write, fixture } from './run-helpers.js';

it('rejects nested sensitive plugin config before opening even a missing suite or creating output', async () => {
  const cwd = await temp();
  await fs.writeFile(
    path.join(cwd, 'plan.json'),
    JSON.stringify({
      ...plan,
      variants: [
        {
          id: 'bad',
          subject: { kind: 'aw-plugins', plugins: { a: { nested: [{ apiKey: 'never-log-me' }] } } },
        },
      ],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [bin, 'run', '--plan', 'plan.json', '--out', 'run', '--no-config', '--json'],
    {
      cwd,
      encoding: 'utf8',
    },
  );
  expect(result.status).toBe(3);
  expect(JSON.parse(result.stdout).code).toBe('sensitiveConfigRejected');
  expect(result.stdout + result.stderr).not.toContain('never-log-me');
  expect(await fs.readdir(cwd)).toEqual(['plan.json']);
});

it('freezes real executable AW projections and replays commands after removing the external suite', async () => {
  const cwd = await fixture();
  const first = invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run');
  expect(first.exit, first.output).toBe(0);
  expect(first.data.summary, first.output).toMatchObject({
    passed: 2,
    validPassRate: 1,
    usage: { subject: { uncachedInputTokens: 48 } },
  });
  const roots = (await fs.readFile(path.join(cwd, 'trace.roots'), 'utf8'))
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  expect(roots).toHaveLength(2);
  expect(new Set(roots.flat()).size).toBe(8);
  for (const dir of roots.flat()) await expect(fs.access(dir)).rejects.toThrow();
  const trace = await fs.readFile(path.join(cwd, 'trace'), 'utf8');
  expect(trace.match(/session\/prompt/g) ?? []).toHaveLength(4);
  const denied = await fs.readFile(path.join(cwd, 'judge'), 'utf8');
  expect(denied).toContain('session/new');
  expect(denied).not.toContain('session/prompt');
  expect(denied).not.toContain('untrusted_candidate');
  const row = first.data.trials[0];
  expect(row.meta.isolation).toBe('host-shared');
  expect(row.checks).toContainEqual(expect.objectContaining({ id: 'tail', code: 'observabilityGap' }));
  expect(row.checks).toContainEqual(
    expect.objectContaining({ id: 'judge', status: 'error', code: 'judgeSafetyInsufficient' }),
  );
  const trial = path.join(cwd, 'run', row.trialPath);
  const events = await fs.readFile(path.join(trial, 'trajectory.jsonl'), 'utf8');
  expect(events).not.toContain('secret-long-abcdef');
  expect(events.match(/user_turn/g)).toHaveLength(2);
  expect(
    await fs.readFile(path.join(cwd, 'run/subjects/with/generic-project/materialization.json'), 'utf8'),
  ).toContain('eval-local/agent-subagent/generic');
  await fs.rename(path.join(cwd, 'external'), path.join(cwd, 'moved'));
  const again = invoke(cwd, 'regrade', 'run', '--grade-id', 'v2', '--allow-unrestricted-judge');
  expect(again.exit, again.output).toBe(0);
  expect(again.data.summary).toMatchObject({ passed: 2, usage: { grader: { uncachedInputTokens: 24 } } });
  expect(again.data.trials[0].checks).toContainEqual(
    expect.objectContaining({
      id: 'judge',
      status: 'pass',
      unrestricted: true,
      diagnostic: expect.stringMatching(/credentials/i),
    }),
  );
  expect(await fs.readFile(path.join(cwd, 'trace'), 'utf8')).toBe(trace);
  expect(await fs.readFile(path.join(trial, 'trajectory.jsonl'), 'utf8')).toBe(events);
  const report = invoke(cwd, 'report', 'run', '--grade', 'v2', '--compare-grade', 'v1');
  expect(report.exit, report.output).toBe(0);
  expect(report.data).toMatchObject({ gradeId: 'v2', compareGrade: { gradeId: 'v1' } });
  expect(report.data.trials[0].caseKey).toBe('demo::one');
  const warnings = [{ code: 'unrestrictedJudgeCredentialRisk', scope: 'judge', severity: 'warn', message: credentialRisk }];
  for (const grade of [first.data, report.data.compareGrade])
    expect(grade.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: warnings[0].code }));
  const summary = JSON.parse(await fs.readFile(path.join(cwd, 'run/grades/v2/summary.json'), 'utf8'));
  for (const grade of [again.data, summary, report.data]) expect(grade.warnings).toEqual(warnings);
  for (const [current, base] of [['v2', 'v1'], ['v1', 'v2']]) {
    const text = spawnSync(process.execPath, [bin, 'report', 'run', '--grade', current, '--compare-grade', base],
      { cwd, encoding: 'utf8' });
    expect(text.status, text.stdout).toBe(0);
    expect(text.stdout.split(credentialRisk)).toHaveLength(2);
    expect(text.stdout.split('v2\n')[1].split('v1\n')[0]).toContain(credentialRisk);
  }
});

it('rejects shared Claude credentials on strict or conflicting host before starting a trial', async () => {
  const cwd = await fixture();
  await fs.mkdir(path.join(cwd, '.claude/skills/demo'), { recursive: true });
  await write(cwd, '.claude/settings.json', { apiKeyHelper: 'test-helper' });
  await fs.writeFile(path.join(cwd, '.claude/skills/demo/SKILL.md'), 'demo');
  const targets = [{ id: 't', agent: { driver: 'claude' }, materializationPlatform: 'generic' }];
  await write(cwd, 'plan.json', {
    ...fixturePlan(cwd),
    targets,
    variants: [{ id: 'plain', subject: { kind: 'none' } }],
  });
  expect(invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run', '--strict-isolation').data.code).toBe(
    'hostIsolationConflict',
  );
  await write(cwd, 'external/s.json', { ...suiteDoc, suite: { id: 'demo', targetSkill: 'demo' } });
  expect(invoke(cwd, 'run', '--plan', 'plan.json', '--out', 'run').data.code).toBe('hostIsolationConflict');
  await expect(fs.access(path.join(cwd, 'run'))).rejects.toThrow();
});

it('blocks unselected variants with sensitive local and dependency refs before snapshot publication', async () => {
  const cwd = await fixture();
  for (const name of ['owner', 'dep'])
    await fs.mkdir(path.join(cwd, 'plugins', name, '.agents-plugin'), { recursive: true });
  await write(cwd, 'plugins/dep/.agents-plugin/plugin.json', {
    config: {
      definitions: {
        privateValue: { type: 'string', sensitive: true },
      },
    },
  });
  await write(cwd, 'plugins/owner/.agents-plugin/plugin.json', {
    dependencies: ['dep'],
    config: {
      schemaVersion: 5,
      definitions: {
        cycle: { $ref: '#/definitions/cycle' },
        row: {
          variants: {
            cases: { selected: { properties: { a: { sensitive: true } } } },
            otherwise: { properties: { b: { $ref: 'dep#/config/definitions/privateValue' } } },
          },
        },
      },
      fields: { ignored: { $ref: '#/definitions/cycle' }, list: { items: { $ref: '#/definitions/row' } } },
    },
  });
  for (const key of ['a', 'b']) {
    const owner = { ignored: 'ok', list: [{ [key]: 'private-value' }] };
    await write(cwd, 'plan.json', {
      ...fixturePlan(cwd),
      variants: [
        { id: 'used', subject: { kind: 'none' } },
        { id: 'unused', subject: { kind: 'aw-plugins', workspaceRoot: cwd, plugins: { owner } } },
      ],
      cells: [{ id: 'only', variant: 'used', target: 'toy' }],
    });
    const out = path.join(cwd, key);
    await expect(runPlan(path.join(cwd, 'plan.json'), out, { noPricingFetch: true })).rejects.toMatchObject({
      code: 'sensitiveConfigRejected',
      exit: 3,
    });
    await expect(fs.stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('reads config only from absolute paths and rejects sensitive content without echo', async () => {
  const cwd = await temp();
  const file = path.join(cwd, 'prefs.json');
  const config = { schemaVersion: 'aw.eval-config.v1', judges: { ok: { driver: 'pi', model: 'demo' } } };
  await write(cwd, 'prefs.json', config);
  const show = (...args: string[]) => invoke(cwd, 'config', 'show', ...args);
  expect(show('--config', file).data).toEqual({ source: 'flag', configPath: file, exists: true, config });
  expect(show('--config', 'prefs.json').exit).toBe(2);
  expect(show('--config', file + '.absent').exit).toBe(2);
  expect(show('--no-config', '--config', file).data).toMatchObject({ source: 'disabled', exists: false });
  for (const unsafe of [{ apiKey: 'canary' }, { label: 'https://u:canary@host' }]) {
    await write(cwd, 'prefs.json', { ...config, ...unsafe });
    const rejected = show('--config', file);
    expect(rejected).toMatchObject({ exit: 3, data: { code: 'sensitiveConfigRejected' } });
    expect(rejected.output).not.toContain('canary');
  }
  await write(cwd, 'prefs.json', { ...config, trials: 5 });
  expect(show('--config', file)).toMatchObject({ exit: 3, data: { code: 'invalidConfig' } });
});

it.each([undefined, 'custom'])(
  'blocks ACP commands before launch under strict isolation (%s)',
  async (acpPreset) => {
    const cwd = await fixture();
    const input = fixturePlan(cwd);
    await write(cwd, 'plan.json', {
      ...input,
      variants: [{ id: 'clean', subject: { kind: 'none' } }],
      targets: [{ ...plan.targets[0], agent: { ...input.targets[0].agent, acpPreset } }],
    });
    const result = invoke(cwd, 'run', '--plan', 'plan.json', '--strict-isolation', '--out', 'run');
    expect(result.data.code).toBe('hostIsolationConflict');
    expect(await fs.readdir(cwd)).toEqual(['external', 'plan.json']);
  },
);

it.skipIf(process.platform === 'win32').each([undefined, 'custom'])(
  'rejects a shared judge before probing the subject (%s)',
  async (acpPreset) => {
    const cwd = await fixture();
    const input = fixturePlan(cwd);
    const judge = { ...input.grader.defaultJudge, acpPreset };
    const target = { id: 't', materializationPlatform: 'generic', agent: { driver: 'pi' } };
    await write(cwd, 'plan.json', {
      ...plan,
      variants: [{ id: 'plain', subject: { kind: 'none' } }],
      targets: [{ ...target, isolation: acpPreset ? 'strict' : 'default' }],
      grader: { defaultJudge: judge },
    });
    await write(cwd, 'cases.json', {
      ...suiteDoc,
      cases: [{ id: 'c', prompt: 'go', checks: [{ ...suiteDoc.cases[0].checks.at(-1), required: true }] }],
    });
    await fs.writeFile(path.join(cwd, 'pi'), '#!/bin/sh\n: > "' + path.join(cwd, 'started') + '"\nexit 7\n', {
      mode: 0o755,
    });
    const args = ['run', '--plan', 'plan.json', '--allow-unrestricted-judge'];
    if (!acpPreset) args.push('--strict-isolation');
    vi.stubEnv('PATH', cwd + path.delimiter + process.env.PATH);
    try {
      const preview = invoke(cwd, ...args, '--dry-run');
      expect(preview.exit, preview.output).toBe(0);
      expect.soft(preview.data.judges).toMatchObject([{ blocked: true, ref: 'demo::c/judge' }]);
      expect.soft(preview.data.warnings).toContainEqual(
        expect.objectContaining({
          scope: 'judge',
          code: 'hostSharedIsolation',
          severity: 'blocking',
        }),
      );
      const result = invoke(cwd, ...args, '--out', 'run');
      expect.soft(result).toMatchObject({ exit: 1, data: { code: 'hostIsolationConflict' } });
      expect(await fs.readdir(cwd)).toEqual(['cases.json', 'external', 'pi', 'plan.json']);
      expect(invoke(cwd, ...args, '--judge', 'pi:m', '--dry-run').data.judges).toMatchObject([
        { blocked: false },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
