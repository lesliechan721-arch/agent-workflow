import type { GradedTrial, Usage } from '../grader/results.js';
import { ensure } from '../common.js';
import type { Plan } from '../plan/index.js';
import { estimateUsageCost, type PricingCache, type UsageCost } from '../pricing/index.js';
import type { CaseSummaryMetrics, EffectiveEndpointSummary, EvalUserConfigV1 } from '../types.js';
import { normalizeLegacyUsage } from './usage.js';
export { normalizeLegacyUsage };

export interface SummaryOptions {
  plan?: Pick<Plan, 'metrics' | 'variants' | 'cells'>;
  pricing?: {
    cache?: PricingCache | null;
    overrides?: EvalUserConfigV1['pricingOverrides'];
    cellEndpoints?: Record<string, EffectiveEndpointSummary>;
  };
}

function sumCosts(costs: (Omit<UsageCost, 'costUsd'> & { costUsd?: number | null })[]) {
  let costUsd: number | null = null;
  let estimatedCostUsd: number | null = null;
  let pricingFetchedAt: string | null = null;
  let pricingChannel: UsageCost['pricingChannel'] = 'unpriced';
  for (const cost of costs) {
    if (cost.costUsd != null) costUsd = (costUsd ?? 0) + cost.costUsd;
    if (cost.estimatedCostUsd !== null) estimatedCostUsd = (estimatedCostUsd ?? 0) + cost.estimatedCostUsd;
    pricingFetchedAt ??= cost.pricingFetchedAt;
    if (pricingChannel !== 'billed' && cost.pricingChannel !== 'unpriced') pricingChannel = cost.pricingChannel;
  }
  return { costUsd, estimatedCostUsd, pricingChannel, pricingFetchedAt };
}

export function sumUsage(values: (Usage | undefined)[]): Usage {
  const result: Usage = {};
  for (const value of values) {
    const { usage } = normalizeLegacyUsage(value);
    for (const key of ['uncachedInputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens', 'costUsd'] as const) {
      const n = usage[key];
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

function stats(rows: GradedTrial[], costs: ReturnType<typeof sumCosts>) {
  const count = (status: GradedTrial['status']) => rows.filter((t) => t.status === status).length;
  const passed = count('passed');
  const failed = count('failed');
  const completedCount = passed + failed;
  const plannedCount = rows.length;
  const times = rows.flatMap((r) => (r.meta ? [r.meta.timing.durationMs] : [])).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  // Keep the raw driver report on the trial, but use the same cash ledger in both summary projections.
  const subject = sumUsage(rows.map(r => r.meta?.executionUsage));
  if (costs.costUsd === null) delete subject.costUsd;
  else subject.costUsd = costs.costUsd;
  return {
    ...costs,
    plannedCount,
    completedCount,
    completionRate: plannedCount ? completedCount / plannedCount : null,
    ittPassRate: plannedCount ? passed / plannedCount : null,
    passed,
    failed,
    unscoredCount: count('unscored'),
    errorCount: count('error'),
    shortCircuitedCount: rows.filter((r) => r.checks.some((c) => c.status === 'skipped-short-circuit')).length,
    medianDurationMs: times.length ? (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2 : null,
    hostShared: rows.some((r) => r.meta?.isolation === 'host-shared'),
    usage: {
      subject,
      userSimulator: sumUsage(rows.map((r) => r.meta?.usage?.userSimulator)),
      grader: sumUsage(rows.flatMap((r) => r.checks.map((c) => c.usage))),
    },
  };
}

function pairCases(cases: CaseSummary[], plan: NonNullable<SummaryOptions['plan']>) {
  const baseline = plan.metrics?.baselineVariant ?? plan.variants[0].id;
  const cells = new Map(plan.cells.map(cell => [cell.id, cell]));
  const baselines = new Map<string, CaseSummaryMetrics>();
  for (const row of cases) {
    const cell = cells.get(row.cellId);
    if (cell?.variant === baseline) baselines.set(JSON.stringify([cell.target, row.caseKey]), row);
  }
  for (const row of cases) {
    const base = baselines.get(JSON.stringify([cells.get(row.cellId)?.target, row.caseKey]));
    const delta = base?.ittPassRate == null || row.ittPassRate === null ? null : row.ittPassRate - base.ittPassRate;
    row.baselineIttDelta = delta;
    row.dropGeTwoThirds = row.plannedCount >= 3 && (base?.plannedCount ?? 0) >= 3 &&
      delta !== null && delta <= -(2 / 3) + 1e-12;
  }
}

type PrimaryMetric = NonNullable<NonNullable<Plan['metrics']>['primary']>;
type CaseSummary = CaseSummaryMetrics & ReturnType<typeof stats> & ReturnType<typeof passMetrics> &
  { caseKey: string; cellId: string; primaryMetric: PrimaryMetric };

export function summarize(rows: GradedTrial[], k: number, { plan, pricing }: SummaryOptions = {}) {
  const primaryMetric = plan?.metrics?.primary ?? 'itt';
  const groups = new Map<string, GradedTrial[]>();
  for (const r of rows) {
    const key = JSON.stringify([r.caseKey, r.cellId]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  const cases = [...groups.values()].map((group): CaseSummary => {
    const { caseKey, cellId } = group[0];
    const costs = group.map(({ meta }) => estimateUsageCost(meta?.executionUsage ?? {}, {
      model: meta?.observedModel ?? meta?.requestedModel ?? undefined,
      channel: pricing?.cellEndpoints?.[cellId]?.channel ?? meta?.endpointChannel,
      cache: pricing?.cache, overrides: pricing?.overrides,
    }));
    const numbers = stats(group, sumCosts(costs));
    return { caseKey, cellId, primaryMetric, ...numbers, ...passMetrics(numbers.completedCount, numbers.passed, k) };
  });
  if (plan && plan.variants.length >= 2) pairCases(cases, plan);
  return aggregate(rows, cases, k, primaryMetric);
}

function aggregate(rows: GradedTrial[], cases: CaseSummary[], k: number, primaryMetric: PrimaryMetric) {
  const counts = stats(rows, sumCosts(cases));
  const userSimulator = rows.find((r) => r.meta?.userSimulator)?.meta?.userSimulator;
  const eligible = cases.filter((row) => row.n >= k);
  const mean = (key: 'passAtK' | 'passPowerK') =>
    eligible.length ? eligible.reduce((sum, row) => sum + row[key]!, 0) / eligible.length : null;
  const n = counts.completedCount;
  return {
    ...counts,
    primaryMetric,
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

// Reuse comparisons computed across the full matrix, including for single-cell projections.
export function summarizeCells(rows: GradedTrial[], summary: Summary, cells: Plan['cells']): Record<string, Summary> {
  return Object.fromEntries(cells.map(({ id }) => [id, aggregate(
    rows.filter(r => r.cellId === id), summary.cases.filter(c => c.cellId === id), summary.k, summary.primaryMetric,
  )]));
}
