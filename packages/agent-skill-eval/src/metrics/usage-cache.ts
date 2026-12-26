import fs from 'node:fs/promises';
import path from 'node:path';
import { ensure, noLinks, publishPrivateJson, safePath } from '../common.js';
import { resolveConfigPath, type ConfigOptions } from '../config/index.js';
import { sessionEndpoint } from '../drivers/auth.js';
import { estimateUsageCost, loadPricingCache, resolvePricingCachePath } from '../pricing/index.js';
import { environmentRedactor } from '../runner/environment.js';
import { sensitiveText } from '../secrets.js';
import { CONFIGURED_ACP_PRESETS } from '../types.js';
import type {
  DryRunEstimateRange, EvalAgentRef, EvalDryRunEstimate, EvalUsageCacheV1, EvalUserConfigV1,
  Usage, UsageBucket, UsageCacheRole, UsageSample,
} from '../types.js';
import { isRecord, list, nonNegativeNumber, one, shape, unique, validEffort, validModel } from '../validate.js';

const version = 'aw.eval-usage-cache.v1';
const maxBuckets = 256;
const windowSize = 32;
const minBucketSamples = 3;
type Options = ConfigOptions & { now?: () => number; userConfig?: EvalUserConfigV1 };
type Route = { role: UsageCacheRole; agent: EvalAgentRef; channel: UsageBucket['channel'] };
type Entry = Route & { durationMs: number; usage: Usage };
type Identity = Omit<UsageBucket, 'samples' | 'updatedAt'>;
export type UsageRecorder = (entry: Entry) => void;
export type EstimateStage = { units: number; calls: (Route & { count: number })[] };

function key(b: Identity) {
  return JSON.stringify([b.role, b.driver, b.acpPreset, b.model, b.effort, b.channel]);
}

function identity({ role, channel, agent }: Route, redact: (text: string) => string): Identity | undefined {
  const safeName = (value: string) => value.length <= 200 && !sensitiveText.test(value) && redact(value) === value;
  const { driver, acpPreset, model, effort = 'default' } = agent;
  if (acpPreset === 'custom' || agent.acpCommand || !validModel(model) || !validEffort(effort) ||
      !/^[\w][\w.-]*(?:\/[\w][\w.-]*)*(?::[\w.-]+)?$/.test(model) ||
      !safeName(model) || !safeName(effort)) return;
  return { role, driver, ...(driver === 'acp' && { acpPreset: acpPreset ?? 'agy' }), model, effort, channel };
}

const amount = (v: unknown) => ensure(nonNegativeNumber(v), 'usage');
const sampleShape = shape({
  durationMs: amount, uncachedInputTokens: amount, cacheReadTokens: amount,
  outputTokens: amount, thinkingTokens: amount, 'costUsd?': amount,
});
const cacheShape = shape({
  schemaVersion: one(version),
  buckets: list(shape({
    role: one('subject', 'grader', 'userSimulator', 'compareJudge'), driver: one('codex', 'pi', 'claude', 'acp'),
    'acpPreset?': one(...CONFIGURED_ACP_PRESETS), channel: one('api-key', 'oauth', 'local-proxy', 'unknown'),
    model: v => ensure(validModel(v), 'model'), effort: v => ensure(validEffort(v), 'effort'),
    updatedAt: v => ensure(typeof v === 'string' && Number.isFinite(Date.parse(v)), 'timestamp'),
    samples: list(sampleShape, 1),
  })),
});

function validate(value: unknown): asserts value is EvalUsageCacheV1 {
  cacheShape(value);
  ensure(isRecord(value) && Array.isArray(value.buckets) && value.buckets.length <= maxBuckets, 'usage buckets');
  const buckets: UsageBucket[] = value.buckets;
  unique(buckets.map(key));
  const redact = environmentRedactor();
  for (const b of buckets) {
    ensure((b.driver === 'acp') === !!b.acpPreset && identity({ ...b, agent: b }, redact), 'usage identity');
    ensure(b.samples.length <= windowSize && (b.channel === 'api-key' || b.samples.every(s => s.costUsd === undefined)),
      'usage samples');
  }
  const text = JSON.stringify(value);
  ensure(!sensitiveText.test(text) && redact(text) === text, 'usage privacy');
}

// An absent file or malformed v1 can be rebuilt. Unreadable paths and foreign versions have no write target.
async function read(options: Options): Promise<{ file?: string; cache: EvalUsageCacheV1 | null }> {
  const { configPath } = resolveConfigPath(options);
  if (!configPath || path.basename(configPath).toLowerCase() === 'usage-cache.json') return { cache: null };
  await noLinks(configPath);
  const file = await safePath(path.dirname(configPath), 'usage-cache.json');
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return { file, cache: null };
  if (!stat.isFile() || stat.nlink !== 1) return { cache: null };
  const bytes = await fs.readFile(file, 'utf8');
  try {
    const cache: unknown = JSON.parse(bytes);
    if (isRecord(cache) && 'schemaVersion' in cache && cache.schemaVersion !== version) return { cache: null };
    validate(cache);
    return { file, cache };
  } catch {
    return { file, cache: null };
  }
}

export async function loadUsageCache(options: Options = {}): Promise<EvalUsageCacheV1 | null> {
  return read(options).then(r => r.cache).catch(() => null);
}

function sampleOf({ durationMs, channel, usage }: Entry): UsageSample | undefined {
  const { uncachedInputTokens, outputTokens, cacheReadTokens, thinkingTokens, costUsd } = usage;
  const counts = [uncachedInputTokens, outputTokens, cacheReadTokens, thinkingTokens];
  if (!nonNegativeNumber(durationMs) || !counts.some(nonNegativeNumber) ||
      counts.some(n => n !== undefined && !nonNegativeNumber(n))) return;
  return {
    durationMs, uncachedInputTokens: uncachedInputTokens ?? 0, outputTokens: outputTokens ?? 0,
    cacheReadTokens: cacheReadTokens ?? 0, thinkingTokens: thinkingTokens ?? 0,
    ...(channel === 'api-key' && nonNegativeNumber(costUsd) && { costUsd }),
  };
}

export async function updateUsageCache(entries: readonly Entry[], options: Options = {}): Promise<void> {
  if (!entries.length || options.noConfig) return;
  try {
    const { file, cache } = await read(options);
    if (!file) return;
    const buckets = new Map((cache?.buckets ?? []).map(b => [key(b), b]));
    const redact = environmentRedactor();
    let changed = false;
    for (const entry of entries) {
      const route = identity(entry, redact);
      const sample = sampleOf(entry);
      if (!route || !sample) continue;
      const id = key(route);
      const samples = [...(buckets.get(id)?.samples ?? []), sample].slice(-windowSize);
      buckets.delete(id);
      buckets.set(id, { ...route, samples, updatedAt: new Date((options.now ?? Date.now)()).toISOString() });
      changed = true;
    }
    if (!changed) return;
    const data = { schemaVersion: version, buckets: [...buckets.values()]
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt)).slice(-maxBuckets) };
    validate(data);
    await publishPrivateJson(file, data);
  } catch {
    // Best effort only. Concurrent publishers can lose samples, never evaluation results.
  }
}

export function usageBatch(options: Options) {
  const entries: Entry[] = [];
  const record: UsageRecorder | undefined = options.noConfig ? undefined : entry => entries.push(entry);
  return { record, flush: () => updateUsageCache(entries, options) };
}

export async function sampleSession(record: UsageRecorder, role: UsageCacheRole, agent: EvalAgentRef,
  durationMs: number, usage: Usage) {
  const endpoint = await sessionEndpoint(agent).catch(() => undefined);
  if (endpoint) record({ role, agent, durationMs, usage, channel: endpoint.effectiveEndpoint.channel });
}

function add(range: DryRunEstimateRange | null, data: number[], factor: number): DryRunEstimateRange | null {
  if (data.length < minBucketSamples) return range;
  data.sort((a, b) => a - b);
  const percentile = (p: number) => {
    const index = (data.length - 1) * p;
    const lower = data[Math.floor(index)];
    return lower + (data[Math.ceil(index)] - lower) * (index % 1);
  };
  const min = (range?.min ?? 0) + percentile(0.25) * factor;
  const max = (range?.max ?? 0) + percentile(0.75) * factor;
  return Number.isFinite(max) ? { min, max } : null;
}

export async function estimateDryRun(stages: EstimateStage[], concurrency: number, options: Options = {}): Promise<EvalDryRunEstimate> {
  const history = await loadUsageCache(options);
  const buckets = new Map(history?.buckets.map(b => [key(b), b.samples]));
  const cache = history ? await resolvePricingCachePath(options).then(loadPricingCache).catch(() => null) : null;
  let total = 0, known = 0, priced = 0;
  let duration: DryRunEstimateRange | null = null;
  let api: DryRunEstimateRange | null = null;
  let billed: DryRunEstimateRange | null = null;
  const unpriced = new Set<string>();
  const redact = environmentRedactor();
  for (const { units, calls } of stages) {
    if (!units) continue;
    // Each worker owns a whole trial (or pair). Turns and checks within that unit are serial.
    const waves = Math.ceil(units / concurrency);
    for (const call of calls) {
      if (!call.count) continue;
      total += call.count;
      const route = identity(call, redact);
      const samples = route && buckets.get(key(route));
      if (!route || !samples || samples.length < minBucketSamples) {
        unpriced.add(route?.model ?? 'unknown');
        continue;
      }
      known += call.count;
      duration = add(duration, samples.map(s => s.durationMs), waves * call.count / units);
      const costs = samples.map(s => estimateUsageCost(s, {
        model: route.model, cache, channel: route.channel, overrides: options.userConfig?.pricingOverrides,
      }).estimatedCostUsd).filter(nonNegativeNumber);
      if (costs.length >= minBucketSamples) priced += call.count;
      else unpriced.add(route.model);
      api = add(api, costs, call.count);
      billed = add(billed, samples.map(s => s.costUsd).filter(nonNegativeNumber), call.count);
    }
  }
  return {
    basis: !known ? 'insufficient-history' : known === total ? 'history' : 'partial-history',
    minBucketSamples, durationMsRange: duration, estimatedApiCostUsdRange: api, billedCostUsdRange: billed,
    pricedInvocationRatio: total ? priced / total : 0, unpricedModels: [...unpriced],
  };
}
