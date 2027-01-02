import type { GradedTrial, Usage } from '../grader/results.js';
import { ensure } from '../common.js';
import type { Plan } from '../plan/index.js';
import { estimateUsageCost, type PricingCache, type UsageCost } from '../pricing/index.js';
import type { CaseDiscrimination, CaseSummaryMetrics, EffectiveEndpointSummary, EvalCaseV1, EvalUserConfigV1 } from '../types.js';
import { normalizeLegacyUsage } from './usage.js';
export { normalizeLegacyUsage };

export type CaseMetadata = Pick<EvalCaseV1, 'auditNotes' | 'explicitSkill'> & {
  targetSkill?: string;
  checks?: EvalCaseV1['checks'];
};

export interface SummaryOptions {
  caseMetadata?: ReadonlyMap<string, CaseMetadata>;
  skillsByCell?: ReadonlyMap<string, ReadonlySet<string>>;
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

function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2;
}

function medians(rows: GradedTrial[]) {
  return {
    medianDurationMs: median(rows.flatMap(r => r.meta ? [r.meta.timing.durationMs] : [])),
    medianToolCalls: median(rows.flatMap(r => r.meta?.toolCallCount ?? [])),
  };
}

function relativeMedians(current: ReturnType<typeof medians>, base?: ReturnType<typeof medians>) {
  const change = (value: number | null, previous?: number | null) =>
    value == null || !previous ? null : (value - previous) * 100 / previous;
  return {
    medianDurationDeltaPct: change(current.medianDurationMs, base?.medianDurationMs),
    medianToolCallsDeltaPct: change(current.medianToolCalls, base?.medianToolCalls),
  };
}

function stats(rows: GradedTrial[], costs: ReturnType<typeof sumCosts>) {
  const count = (status: GradedTrial['status']) => rows.filter((t) => t.status === status).length;
  const passed = count('passed');
  const failed = count('failed');
  const completedCount = passed + failed;
  const plannedCount = rows.length;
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
    shortCircuitedCount: rows.filter((r) => r.checks?.some((c) => c.status === 'skipped-short-circuit')).length,
    ...medians(rows),
    hostShared: rows.some((r) => r.meta?.isolation === 'host-shared'),
    usage: {
      subject,
      userSimulator: sumUsage(rows.map((r) => r.meta?.usage?.userSimulator)),
      grader: sumUsage(rows.flatMap((r) => r.checks?.map((c) => c.usage) ?? [])),
    },
  };
}

function discriminate(row: CaseSummary, base?: CaseSummary): CaseDiscrimination {
  if (!base) return 'no_baseline';
  const a = base.validPassRate;
  const b = row.validPassRate;
  if (a === null || b === null) return 'inconclusive_error_or_unscored';
  if (b > a) return 'net_gain';
  if (b < a) return 'regression';
  if (b === 1) return 'ceiling_both_passed';
  return b === 0 ? 'floor_both_failed' : 'tie_partial_failure';
}

function failureKind(row: CaseSummary): CaseSummaryMetrics['highImpactFailureKind'] {
  const missing = row.errorCount + row.unscoredCount > 0;
  if (row.failed) return missing ? 'mixed' : 'behavioral_fail';
  return missing ? 'error_or_unscored' : undefined;
}

type LoadMetrics = Pick<CaseSummaryMetrics, 'targetSkillLoadRate' | 'unloadedPassCount' | 'skillLoadNullReason'>;

function loadMetrics(group: GradedTrial[], metadata: CaseMetadata | undefined,
  subject: Plan['variants'][number]['subject'] | undefined, skills?: ReadonlySet<string>): LoadMetrics {
  const absent = (skillLoadNullReason: NonNullable<LoadMetrics['skillLoadNullReason']>) =>
    ({ targetSkillLoadRate: null, unloadedPassCount: null, skillLoadNullReason });
  if (!subject || subject.kind === 'none') return absent('not_applicable');
  // An archived audit note alone cannot establish whether the grading suite named a target.
  if (!metadata?.checks && !metadata?.explicitSkill && !metadata?.targetSkill) return absent('unknown');
  const target = metadata.explicitSkill ?? metadata.targetSkill ?? subject.targetSkill;
  if (!target || (skills !== undefined && !skills.has(target)) ||
      (subject.kind === 'aw-plugins' && subject.ablateSkills?.includes(target))) return absent('not_applicable');
  if (metadata.checks?.some(check => check.kind === 'trigger-loaded' && (check.expectedLoadedSkills
    ? !check.expectedLoadedSkills.includes(target) : check.skill === target && check.expectedLoaded === false)))
    return absent('not_applicable');
  if (!metadata.checks || !skills) return absent('unknown');
  let loaded = 0;
  let unloadedPassCount = 0;
  for (const { status, meta } of group) {
    if (meta?.effectiveObservability?.skillLoadObservability !== 'complete' || !meta.streamComplete ||
        meta.truncatedByStopPolicy || !Array.isArray(meta.loadedSkills)) return absent('observability_gap');
    if (meta.loadedSkills.includes(target)) loaded++;
    else if (status === 'passed') unloadedPassCount++;
  }
  return { targetSkillLoadRate: loaded / group.length, unloadedPassCount };
}

export function groupKey({ cellId, caseKey }: Pick<GradedTrial, 'cellId' | 'caseKey'>) {
  return JSON.stringify([cellId, caseKey]);
}

function pairCases(cases: CaseSummary[], { plan, caseMetadata }: SummaryOptions) {
  const baseline = plan?.metrics?.baselineVariant ?? plan?.variants[0]?.id;
  const cells = new Map(plan?.cells.map(cell => [cell.id, cell]));
  // Ambiguity belongs to the plan, even if a grade contains only one of the two baseline cells.
  const unique = new Map<string, string | null>();
  if (plan && plan.variants.length >= 2) for (const cell of plan.cells) {
    if (cell.variant === baseline) unique.set(cell.target, unique.has(cell.target) ? null : cell.id);
  }
  const byKey = new Map(cases.map(row => [groupKey(row), row]));
  const pairs = new Map<CaseSummary, CaseSummary>();
  for (const row of cases) {
    const cell = cells.get(row.cellId);
    const id = cell && unique.get(cell.target);
    const base = id ? byKey.get(JSON.stringify([id, row.caseKey])) : undefined;
    if (base) pairs.set(row, base);
    const delta = base?.ittPassRate == null || row.ittPassRate === null ? null : row.ittPassRate - base.ittPassRate;
    if (plan) {
      row.baselineIttDelta = delta;
      row.dropGeTwoThirds = row.plannedCount >= 3 && (base?.plannedCount ?? 0) >= 3 &&
        delta !== null && delta <= -(2 / 3) + 1e-12;
    }
    row.discrimination = discriminate(row, base);
    Object.assign(row, relativeMedians(row, base));
    const high = caseMetadata?.get(row.caseKey)?.auditNotes?.errorCost === 'high';
    const failure = failureKind(row);
    const candidate = cell?.variant !== baseline;
    row.highImpactRegression = high && (!base ? !!failure : candidate && delta !== null && delta < 0);
    row.persistentHighImpactFailure = high && candidate && delta !== null && delta >= 0 && !!failure;
    row.persistsInBaseline = !!base && !!failureKind(base);
    if (row.highImpactRegression || row.persistentHighImpactFailure) row.highImpactFailureKind = failure;
    else delete row.highImpactFailureKind;
  }
  return pairs;
}

type PrimaryMetric = NonNullable<NonNullable<Plan['metrics']>['primary']>;
type CaseSummary = CaseSummaryMetrics & ReturnType<typeof stats> & ReturnType<typeof passMetrics> &
  { caseKey: string; cellId: string; primaryMetric: PrimaryMetric };

export function groupTrials(rows: GradedTrial[], { plan, caseMetadata, skillsByCell }: SummaryOptions) {
  const subjects = new Map(plan?.variants.map(v => [v.id, v.subject]));
  const byCell = new Map(plan?.cells.map(c => [c.id, subjects.get(c.variant)]));
  const groups = new Map<string, GradedTrial[]>();
  for (const r of rows) {
    const key = groupKey(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  const loads = (group: GradedTrial[]) => {
    const { caseKey, cellId } = group[0];
    return loadMetrics(group, caseMetadata?.get(caseKey), byCell.get(cellId), skillsByCell?.get(cellId));
  };
  return { groups, loads };
}

function matrix(rows: GradedTrial[], k: number, options: SummaryOptions, frozen?: Summary) {
  const previous = new Map(frozen?.cases?.map(row => [groupKey(row), row]));
  const { plan, pricing } = options;
  const primaryMetric = plan?.metrics?.primary ?? 'itt';
  const { groups, loads } = groupTrials(rows, options);
  const cases = [...groups.values()].map((group): CaseSummary => {
    const { caseKey, cellId } = group[0];
    // Historical pricing and cash attribution belong to the frozen grade.
    const old = previous.get(groupKey(group[0]));
    const costs = old ? [old] : group.map(({ meta }) => estimateUsageCost(meta?.executionUsage ?? {}, {
      model: meta?.observedModel ?? meta?.requestedModel ?? undefined,
      channel: pricing?.cellEndpoints?.[cellId]?.channel ?? meta?.endpointChannel,
      cache: pricing?.cache, overrides: pricing?.overrides,
    }));
    const numbers = stats(group, sumCosts(costs));
    return {
      ...old, caseKey, cellId, primaryMetric, ...numbers, ...passMetrics(numbers.completedCount, numbers.passed, k),
      ...(old?.usage && { usage: old.usage }),
      ...(old?.targetSkillLoadRate !== undefined && old.unloadedPassCount !== undefined ? {} : loads(group)),
    };
  });
  const pairs = pairCases(cases, options);
  const summary: Summary = aggregate(rows, cases, k, primaryMetric);
  if (plan && plan.variants.length >= 2) summary.mixesMultipleVariants = true;

  // Compare the same case/target population. An unmatched group makes the pooled delta unknown.
  function project(ids: Set<string>): Summary {
    const selected = cases.filter(c => ids.has(c.cellId));
    const samples = (c: CaseSummary) => groups.get(groupKey(c))!;
    const base = selected.every(c => pairs.has(c))
      ? medians(selected.flatMap(c => samples(pairs.get(c)!))) : undefined;
    return aggregate(selected.flatMap(samples), selected, k, primaryMetric, base);
  }
  return { summary, project };
}

function aggregate(rows: GradedTrial[], cases: CaseSummary[], k: number, primaryMetric: PrimaryMetric,
  base?: ReturnType<typeof medians>) {
  const counts = stats(rows, sumCosts(cases));
  const userSimulator = rows.find((r) => r.meta?.userSimulator)?.meta?.userSimulator;
  const eligible = cases.filter((row) => row.n >= k);
  const mean = (key: 'passAtK' | 'passPowerK') =>
    eligible.length ? eligible.reduce((sum, row) => sum + row[key]!, 0) / eligible.length : null;
  const n = counts.completedCount;
  return {
    ...counts,
    ...relativeMedians(counts, base),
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
export type Summary = ReturnType<typeof aggregate> & { mixesMultipleVariants?: boolean };

export function summarize(rows: GradedTrial[], k: number, options: SummaryOptions = {}): Summary {
  return matrix(rows, k, options).summary;
}

export function summarizeMatrix(rows: GradedTrial[], k: number, options: SummaryOptions & { plan: Plan }, frozen?: Summary) {
  const { plan } = options;
  const { summary, project } = matrix(rows, k, options, frozen);
  const cells = Object.fromEntries(plan.cells.map(({ id }) => [id, project(new Set([id]))]));
  const variants = plan.variants.length >= 2 ? Object.fromEntries(plan.variants.map(({ id }) => [
    id, project(new Set(plan.cells.filter(cell => cell.variant === id).map(cell => cell.id))),
  ])) : undefined;
  return { summary, cells, ...(variants && { variants }) };
}
