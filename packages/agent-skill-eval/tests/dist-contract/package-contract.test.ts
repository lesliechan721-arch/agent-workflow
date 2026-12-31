import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as evaluator from '@lesliechan721/agent-skill-eval';

it('accepts a minimal suite through the published bin and exposes the same identity through ESM', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dist-')));
  try {
    const file = path.join(root, 'cases.json');
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 'aw.eval-suite.v1',
        suite: { id: 'a' },
        cases: [
          {
            id: 'b',
            prompt: 'test',
            stopPolicy: { kind: 'after-first-skill-load' },
            checks: [{ id: 'clean', kind: 'tool-trace', maxCalls: 0 }],
          },
        ],
      }),
    );
    const result = spawnSync(process.execPath, ['dist/bin.js', 'cases', 'validate', file, '--json'], {
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).cases[0].caseKey).toBe('a::b');
    expect(JSON.parse(result.stdout).warnings).toEqual([
      expect.objectContaining({ code: 'stopPolicyMayCauseUnscored', ref: 'a::b' }),
    ]);
    const suites = await evaluator.loadSuites([file]);
    expect(suites[0].cases[0].caseKey).toBe('a::b');
    expect(evaluator.collectSuiteWarnings(suites)).toEqual(JSON.parse(result.stdout).warnings);
    for (const name of [
      'runPlan', 'probeAgent', 'readEvalStatus', 'ProgressWriter',
      'loadUserConfig',
      'resolveAcpPreset',
      'resolveTargetPreset',
      'resolveJudgeSpecOrPreset',
      'dryRunPlan',
      'dryRunRegrade',
      'dryRunCompare',
      'compareRuns', 'cleanEvalRuns', 'allocateDefaultRunDir', 'resolveDefaultEvalRunsRoot',
      'regrade', 'reconcileRuns',
      'getDriver',
      'prepareWindowsJobHelper',
      'runProviderProcess',
      'buildComparisonReport',
      'loadGrade',
      'terminalTable',
    ]) {
      expect(evaluator[name as keyof typeof evaluator]).toBeTypeOf('function');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('dispatches the published doctor and inspection commands as machine-readable JSON', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'inspect-')));
  try {
    for (const argv of [['drivers', 'inspect', 'acp/agy:fake'], ['drivers', 'inspect'], ['doctor']]) {
      const reply = spawnSync(process.execPath, ['dist/bin.js', ...argv, '--json'], {
        env: { HOME: dir, USERPROFILE: dir, PATH: dir, TMPDIR: dir },
        encoding: 'utf8',
      });
      expect(reply.status, reply.stdout + reply.stderr).toBe(0);
      const { drivers } = JSON.parse(reply.stdout);
      expect(drivers.map((d: { driver: string; acpPreset?: string }) => d.acpPreset ? 'acp/' + d.acpPreset : d.driver)).toEqual(
        argv.length === 3 ? ['acp/agy'] : ['codex', 'pi', 'claude', 'acp/agy', 'acp/opencode', 'acp/copilot'],
      );
      expect(drivers.every((d: { available: boolean }) => !d.available)).toBe(true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps doctor positionals and implicit config loading separate from drivers inspect', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'doctor-')));
  try {
    const config = path.join(dir, 'aw-skill-eval', 'config.json');
    await mkdir(path.dirname(config));
    await writeFile(config, '{broken');
    const call = (...args: string[]) => {
      const r = spawnSync(process.execPath, ['dist/bin.js', ...args, '--json'], {
        env: { HOME: dir, XDG_CONFIG_HOME: dir, PATH: dir, TEST_TOKEN: '1', TEST_SECRET: 'pi' },
        encoding: 'utf8',
      });
      return { exit: r.status, ...JSON.parse(r.stdout) };
    };
    for (const args of [
      ['codex'],
      ['ignored', 'pi'],
      [''],
      ['acp/custom', '--acp-command', process.execPath],
    ])
      expect
        .soft(call('doctor', ...args, '--no-config'))
        .toMatchObject({ exit: 2, exitCode: 2, code: 'invalidArguments' });
    for (const args of [['pi'], ['--agent', 'pi:m']]) {
      const result = call('drivers', 'inspect', ...args);
      expect.soft(result).toMatchObject({ exit: 0, drivers: [{ driver: 'pi', version: null }] });
      expect(result).not.toHaveProperty('config');
    }
    for (const args of [['doctor'], ['drivers', 'inspect', '--config', config]])
      expect(call(...args)).toMatchObject({ exit: 3, exitCode: 3, code: 'invalidConfig' });
    expect(call('doctor', '--no-config', '--agent', 'acp', '--acp-command', process.execPath)).toMatchObject({
      exit: 0,
      drivers: [{ driver: 'acp', acpPreset: 'custom', available: true, version: null }],
      config: { config: { schemaVersion: 'aw.eval-config.v1' } },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('exposes the standalone CLI version and capabilities via the public bin entry', async () => {
  const { name, version } = JSON.parse(await readFile('package.json', 'utf8'));
  const resolved = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "console.log(import.meta.resolve('@lesliechan721/agent-skill-eval/bin'))"],
    { encoding: 'utf8' },
  );
  expect(resolved.status, resolved.stderr).toBe(0);
  const entry = fileURLToPath(resolved.stdout.trim());
  expect(entry).toBe(path.resolve('dist/bin.js'));
  for (const command of ['version', '--version']) {
    const text = spawnSync(process.execPath, ['dist/bin.js', command], { encoding: 'utf8' });
    expect(text.status, text.stdout + text.stderr).toBe(0);
    expect(text.stdout).toBe(version + '\n');
    const json = spawnSync(process.execPath, [entry, command, '--json'], { encoding: 'utf8' });
    expect(json.status, json.stdout + json.stderr).toBe(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual({ name, version, capabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8'] });
  }
  const helpText = spawnSync(process.execPath, ['dist/bin.js', '--help'], { encoding: 'utf8' });
  expect(helpText.status).toBe(0);
  expect(helpText.stdout).toContain('Usage: aw-skill-eval <command>');
  const helpJson = spawnSync(process.execPath, ['dist/bin.js', '--help', '--json'], { encoding: 'utf8' });
  expect(helpJson.status).toBe(0);
  const overview = JSON.parse(helpJson.stdout);
  expect(overview.commands.map((item: { command: string }) => item.command)).toEqual([
    'version', 'cases validate', 'drivers inspect', 'status', 'runs clean', 'pricing sync', 'pricing show', 'doctor',
    'config show', 'config set-target', 'config set-profile', 'config set-judge', 'config set-default-judge', 'config unset',
    'run', 'regrade', 'reconcile', 'compare', 'report',
  ]);
  const reconcile = spawnSync(process.execPath, [entry, 'reconcile', '--help', '--json'], { encoding: 'utf8' });
  expect(reconcile.status).toBe(0);
  expect(JSON.parse(reconcile.stdout).options).toEqual(expect.arrayContaining([
    expect.objectContaining({ flag: '--run', required: true, repeatable: true }),
    expect.objectContaining({ flag: '--plan', required: true }),
    expect.objectContaining({ flag: '--grade', required: false }),
  ]));
  const compare = spawnSync(process.execPath, [entry, 'compare', '--help', '--json'], { encoding: 'utf8' });
  expect(compare.status).toBe(0);
  const compareDoc = JSON.parse(compare.stdout);
  expect(compareDoc.command).toBe('compare');
  const compareFlags = compareDoc.options.map((opt: { flag: string }) => opt.flag);
  expect(compareFlags).toEqual(expect.arrayContaining(['--cells', '--out', '--resume', '--no-reveal', '--dry-run', '--json']));
  const runDoc = JSON.parse(spawnSync(process.execPath, [entry, 'run', '--help', '--json'], { encoding: 'utf8' }).stdout);
  expect(runDoc.options.map((opt: { flag: string }) => opt.flag)).toEqual(
    expect.arrayContaining(['--no-pricing-fetch', '--resume', '--plan', '--dry-run']),
  );
  const regradeDoc = JSON.parse(spawnSync(process.execPath, [entry, 'regrade', '--help', '--json'], { encoding: 'utf8' }).stdout);
  expect(regradeDoc.options.map((opt: { flag: string }) => opt.flag)).toContain('--resume');
  const doctorDoc = JSON.parse(spawnSync(process.execPath, [entry, 'doctor', '--help', '--json'], { encoding: 'utf8' }).stdout);
  expect(doctorDoc.options.map((opt: { flag: string }) => opt.flag)).toContain('--probe');
  const reportDoc = JSON.parse(spawnSync(process.execPath, [entry, 'report', '--help', '--json'], { encoding: 'utf8' }).stdout);
  expect(reportDoc.options.map((opt: { flag: string }) => opt.flag)).toContain('--breakdown');
});

it('ships strict output schemas with matching SHA-256 digests', async () => {
  const digests = JSON.parse(await readFile('dist/schemas/digests.json', 'utf8'));
  const fields = {
    'judge-output': ['verdict', 'score', 'evidence'],
    'compare-output': ['winner', 'rationale', 'keyDifferences'],
    'simulated-user-output': ['action', 'reply', 'reason'],
  };
  expect(Object.keys(digests).sort()).toEqual(Object.keys(fields).sort());
  for (const [name, keys] of Object.entries(fields)) {
    const file = name + '.schema.json';
    const bytes = await readFile(path.join('dist/schemas', file));
    expect(bytes).toEqual(await readFile(path.join('schemas', file)));
    expect(digests[name]).toBe('sha256:' + createHash('sha256').update(bytes).digest('hex'));
    const schema = JSON.parse(bytes.toString('utf8'));
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(schema.properties).sort()).toEqual(keys.sort());
    expect(schema.required.sort()).toEqual(keys);
    if (name === 'compare-output') expect(schema.properties).toEqual({
      winner: { type: 'string', enum: ['first', 'second', 'tie'] },
      rationale: { type: 'string' }, keyDifferences: { type: 'array', items: { type: 'string' } },
    });
    if (name === 'simulated-user-output') expect(schema.properties).toEqual({
      action: { type: 'string', enum: ['reply', 'stop'] },
      reply: { type: ['string', 'null'] }, reason: { type: 'string' },
    });
  }
});
