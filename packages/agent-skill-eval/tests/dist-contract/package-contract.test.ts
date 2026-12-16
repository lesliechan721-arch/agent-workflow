import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFile, mkdtemp, rm, realpath } from 'node:fs/promises';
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
      'runPlan',
      'loadUserConfig',
      'resolveAcpPreset',
      'resolveTargetPreset',
      'resolveJudgeSpecOrPreset',
      'dryRunPlan',
      'dryRunRegrade',
      'regrade',
      'getDriver',
      'prepareWindowsJobHelper',
      'runProviderProcess',
      'buildHtmlReportModel',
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
    for (const argv of [['drivers', 'inspect', 'acp/agy:fake'], ['doctor']]) {
      const reply = spawnSync(process.execPath, ['dist/bin.js', ...argv, '--json'], {
        env: { HOME: dir, USERPROFILE: dir, PATH: dir, TMPDIR: dir },
        encoding: 'utf8',
      });
      expect(reply.status, reply.stdout + reply.stderr).toBe(0);
      const { drivers } = JSON.parse(reply.stdout);
      expect(drivers.map((d: { driver: string }) => d.driver)).toEqual(
        argv[0] === 'doctor' ? ['codex', 'pi', 'claude', 'acp'] : ['acp'],
      );
      expect(drivers.every((d: { available: boolean }) => !d.available)).toBe(true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
