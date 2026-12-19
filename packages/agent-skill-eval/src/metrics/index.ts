import type { GradedTrial, Usage } from '../grader/results.js';
import { ensure } from '../common.js';

export function sumUsage(values: (Usage | undefined)[]): Usage {
  const result: Usage = {};
  for (const value of values) {
    for (const key of ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens', 'costUsd'] as const) {
      const n = value?.[key];
      if (typeof n === 'number' && Number.isFinite(n)) result[key] = (result[key] ?? 0) + n;
    }
  }
  return result;
}

export function passMetrics(n: number, c: number, k: number) {
  ensure([n, c, k].every(Number.isSafeInteger) && n >= c && c >= 0 && k > 0, 'metrics');
  const ratio = (successes: number) => {
    if (successes < k) return 0;
    let p = 1;
    for (let i = 0; i < k; i++) p *= (successes - i) / (n - i);
    return p;
  };
  return {
    n,
    c,
    k,
    validPassRate: n ? c / n : null,
    passAtK: n < k ? null : 1 - ratio(n - c),
    passPowerK: n < k ? null : ratio(c),
  };
}

function stats(rows: GradedTrial[]) {
  const count = (status: GradedTrial['status']) => rows.filter((t) => t.status === status).length;
  const passed = count('passed');
  const failed = count('failed');
  const times = rows.flatMap((r) => (r.meta ? [r.meta.timing.durationMs] : [])).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return {
    passed,
    failed,
    unscoredCount: count('unscored'),
    errorCount: count('error'),
    shortCircuitedCount: rows.filter((r) => r.checks.some((c) => c.status === 'skipped-short-circuit')).length,
    medianDurationMs: times.length ? (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2 : null,
    hostShared: rows.some((r) => r.meta?.isolation === 'host-shared'),
    usage: {
      subject: sumUsage(rows.map((r) => r.meta?.executionUsage)),
      userSimulator: sumUsage(rows.map((r) => r.meta?.usage?.userSimulator)),
      grader: sumUsage(rows.flatMap((r) => r.checks.map((c) => c.usage))),
    },
  };
}

export function summarize(rows: GradedTrial[], k: number) {
  const counts = stats(rows);
  const userSimulator = rows.find((r) => r.meta?.userSimulator)?.meta?.userSimulator;
  const groups = new Map<string, GradedTrial[]>();
  for (const r of rows) {
    const key = JSON.stringify([r.caseKey, r.cellId]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  const cases = [...groups.values()].map((group) => {
    const { caseKey, cellId } = group[0];
    const numbers = stats(group);
    return { caseKey, cellId, ...numbers, ...passMetrics(numbers.passed + numbers.failed, numbers.passed, k) };
  });
  const eligible = cases.filter((row) => row.n >= k);
  const mean = (key: 'passAtK' | 'passPowerK') =>
    eligible.length ? eligible.reduce((sum, row) => sum + row[key]!, 0) / eligible.length : null;
  const n = counts.passed + counts.failed;
  return {
    ...counts,
    ...(userSimulator ? { userSimulator } : {}),
    n,
    c: counts.passed,
    k,
    validPassRate: n ? counts.passed / n : null,
    eligibleCases: eligible.length,
    totalCases: cases.length,
    passAtK: mean('passAtK'),
    passPowerK: mean('passPowerK'),
    cases,
  };
}
export type Summary = ReturnType<typeof summarize>;
