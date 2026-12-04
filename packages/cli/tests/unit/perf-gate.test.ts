import { describe, expect, it } from 'vitest';

import {
  assertExpectedPerfSummaries,
  EXPECTED_PERF_SUMMARY_NAMES,
  runPerfGate,
} from '../../../../scripts/perf/run-perf-gate.mjs';

function summary(name: string): string {
  return `AW_PERF_SUMMARY ${JSON.stringify({ name, samples: 1 })}`;
}

describe('performance gate summaries', () => {
  it('requires the exact performance budget name set', () => {
    const output = EXPECTED_PERF_SUMMARY_NAMES.map(summary).join('\n');
    expect(() => assertExpectedPerfSummaries(output)).not.toThrow();
    expect(() => assertExpectedPerfSummaries('')).toThrow(/missing=/u);
    expect(() => assertExpectedPerfSummaries(
      EXPECTED_PERF_SUMMARY_NAMES.slice(1).map(summary).join('\n'),
    )).toThrow(/path-source-resolution-warm/u);
    expect(() => assertExpectedPerfSummaries(
      EXPECTED_PERF_SUMMARY_NAMES.filter((name) => name !== 'generic-cross-scope-observation-warm').map(summary).join('\n'),
    )).toThrow(/missing=generic-cross-scope-observation-warm/u);
    expect(() => assertExpectedPerfSummaries(`${output}\n${summary('unknown-budget')}`))
      .toThrow(/unexpected=unknown-budget/u);
    expect(() => assertExpectedPerfSummaries(`${output}\n${summary(EXPECTED_PERF_SUMMARY_NAMES[0]!)}`))
      .toThrow(/duplicates=path-source-resolution-warm/u);
  });

  it.each(['cross-scope-mixed-workload-warm', 'cli-startup-module-boundary'])(
    'detects a missing %s budget',
    (name) => {
      const output = EXPECTED_PERF_SUMMARY_NAMES.filter((entry) => entry !== name).map(summary).join('\n');
      expect(() => assertExpectedPerfSummaries(output)).toThrow(`missing=${name}`);
    },
  );

  it('rejects a stale build before starting either suite', async () => {
    const calls: string[] = [];
    await expect(runPerfGate({
      checkBuild: async () => { throw new Error('stale build: run pnpm build'); },
      runChild: async (label: string) => {
        calls.push(label);
        return { stdout: EXPECTED_PERF_SUMMARY_NAMES.map(summary).join('\n') };
      },
      log: () => {},
    })).rejects.toThrow(/pnpm build/u);
    expect(calls).toEqual([]);
  });

  it('reads summaries after Vitest color resets and rejects decorated duplicate or malformed records', () => {
    const decoratedSummary = (name: string): string =>
      `\u001B[90mstdout\u001B[2m | performance budget\n\u001B[22m\u001B[39m${summary(name)}`;
    const output = EXPECTED_PERF_SUMMARY_NAMES.map(decoratedSummary).join('\n');
    expect(() => assertExpectedPerfSummaries(output)).not.toThrow();
    expect(() => assertExpectedPerfSummaries(
      `${output}\n${decoratedSummary(EXPECTED_PERF_SUMMARY_NAMES[0]!)}`,
    )).toThrow(/duplicates=path-source-resolution-warm/u);
    expect(() => assertExpectedPerfSummaries(
      `${output}\n\u001B[22m\u001B[39mAW_PERF_SUMMARY {invalid}`,
    )).toThrow(/invalid AW_PERF_SUMMARY line/u);
  });

  it('runs the fast unit lane directly under the performance gate process owner', async () => {
    const calls: Array<{ label: string; args: string[]; timeoutMs: number; env: NodeJS.ProcessEnv }> = [];
    const times = [100, 125];
    const logs: string[] = [];
    await runPerfGate({
      checkBuild: async () => {},
      env: { AW_TEST_WORKERS: 'invalid' },
      runChild: async (label: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv) => {
        calls.push({ label, args, timeoutMs, env });
        return {
          stdout: label === 'performance Vitest'
            ? EXPECTED_PERF_SUMMARY_NAMES.map(summary).join('\n')
            : '',
        };
      },
      now: () => times.shift()!,
      log: (text: string) => logs.push(text),
    });

    expect(calls[1]).toMatchObject({
      label: 'fast unit lane',
      args: [
        '--filter',
        '@lesliechan721/aw',
        'exec',
        'vitest',
        'run',
        '--config',
        'vitest.fast.config.ts',
        '--maxWorkers=2',
        '--minWorkers=1',
      ],
      env: { AW_TEST_WORKERS: '' },
    });
    expect(calls[0]?.env.AW_TEST_WORKERS).toBe('');
    expect(logs).toEqual([
      'AW_TEST_WORKERS {"runner":"performance-gate","maxWorkers":1,"source":"serial constraint"}',
      'AW_TEST_WORKERS {"runner":"fast-unit-baseline","maxWorkers":2,"source":"performance baseline"}',
      'AW_PERF_SUMMARY {"name":"unit-fast-wall","samples":1,"p50Ms":25,"p95Ms":25,"maxMs":25,"budgetMs":30000}',
    ]);
  });
});
