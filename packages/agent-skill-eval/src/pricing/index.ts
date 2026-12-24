import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchPrices } from './fetch.js';
import { ensure, EvalError, noLinks, publishPrivateJson, safePath } from '../common.js';
import { resolveConfigPath, type ConfigOptions } from '../config/index.js';
import { normalizeLegacyUsage } from '../metrics/usage.js';
import { sensitiveText } from '../secrets.js';
import type { EffectiveEndpointSummary, EvalModelPricingRate, EvalUserConfigV1, Usage } from '../types.js';
import { isRecord, nonNegativeNumber, one, pricingRates, shape, string } from '../validate.js';

const version = 'aw.eval-pricing-cache.v1';
type Rates = NonNullable<EvalUserConfigV1['pricingOverrides']>;

export interface PricingCache {
  readonly schemaVersion: typeof version;
  readonly source: string;
  readonly fetchedAt: string;
  readonly models: Rates;
}

export async function resolvePricingCachePath(options: ConfigOptions = {}): Promise<string | null> {
  const { configPath } = resolveConfigPath(options);
  if (!configPath) return null;
  ensure(path.basename(configPath).toLowerCase() !== 'pricing-cache.json', 'config and pricing cache collision');
  await noLinks(configPath);
  return safePath(path.dirname(configPath), 'pricing-cache.json');
}

const cacheShape = shape({ schemaVersion: one(version), source: string, fetchedAt: string, models: pricingRates });
function validateCache(value: unknown): asserts value is PricingCache {
  cacheShape(value);
  ensure(isRecord(value) && typeof value.fetchedAt === 'string' && Number.isFinite(Date.parse(value.fetchedAt)) &&
    isRecord(value.models) && Object.keys(value.models).length, 'pricing cache');
}

export async function loadPricingCache(file: string | null): Promise<PricingCache | null> {
  if (!file || !path.isAbsolute(file) || file.split(path.sep).includes('..')) return null;
  try {
    await noLinks(file);
    if (!(await fs.lstat(file)).isFile()) return null;
    const data: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    validateCache(data);
    return data;
  } catch {
    return null;
  }
}

export function normalizeModelPricingKey(model: string): string {
  return model.trim().replace(/^[^/]+\//, '').toLowerCase();
}

function modelsDev(data: unknown): Rates {
  ensure(isRecord(data), 'pricing data');
  const models = new Map<string, EvalModelPricingRate>();
  for (const [provider, group] of Object.entries(data)) {
    if (!isRecord(group) || !isRecord(group.models)) continue;
    for (const [key, item] of Object.entries(group.models)) {
      if (!isRecord(item) || !isRecord(item.cost)) continue;
      const id = typeof item.id === 'string' ? item.id : key;
      const { input, output, cache_read, reasoning } = item.cost;
      if (!id.trim() || sensitiveText.test(id) || sensitiveText.test(provider) ||
        !nonNegativeNumber(input) || !nonNegativeNumber(output) ||
        (cache_read !== undefined && !nonNegativeNumber(cache_read)) ||
        (reasoning !== undefined && !nonNegativeNumber(reasoning))) continue;
      const rate = {
        inputPerMillionUsd: input, outputPerMillionUsd: output,
        ...(cache_read !== undefined && { cacheReadPerMillionUsd: cache_read }),
        ...(reasoning !== undefined && { thinkingPerMillionUsd: reasoning }),
      };
      // Provider-qualified lookups remain authoritative even if short aliases collide.
      models.set(provider + '/' + id, rate);
      for (const alias of [id, normalizeModelPricingKey(id)])
        if (alias && !models.has(alias)) models.set(alias, rate);
    }
  }
  ensure(models.size, 'empty pricing table');
  return Object.fromEntries(models);
}

export interface PricingSyncOptions extends ConfigOptions {
  source?: string;
  timeoutMs?: number;
}

export async function syncPricingCache(options: PricingSyncOptions = {}): Promise<PricingCache> {
  const file = await resolvePricingCachePath(options);
  ensure(file, 'pricing path (specify an absolute --config file)');
  const { source = 'models.dev', timeoutMs = 10_000, env = process.env } = options;
  const address = source === 'models.dev' ? 'https://models.dev/api.json' : source;
  ensure(URL.canParse(address), 'pricing source (use models.dev or an HTTP(S) URL)');
  const url = new URL(address);
  ensure(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password, 'public pricing URL');
  try {
    const models = modelsDev(await fetchPrices(url, env, timeoutMs));
    const cache: PricingCache = {
      schemaVersion: version, source: source === 'models.dev' ? source : url.origin + url.pathname,
      fetchedAt: new Date().toISOString(), models,
    };
    await publishPrivateJson(file, cache);
    return cache;
  } catch {
    throw new EvalError('pricingFetchFailed', 'Check the pricing source, proxy and cache directory, then retry pricing sync.');
  }
}

function findRate(model: string, rates?: Rates): EvalModelPricingRate | undefined {
  if (!rates) return;
  const short = model.replace(/^[^/]+\//, '');
  for (const key of [model, short, model.toLowerCase(), normalizeModelPricingKey(model)])
    if (Object.hasOwn(rates, key)) return rates[key];
  for (const key of Object.keys(rates))
    if (key.toLowerCase() === model.toLowerCase() || key.toLowerCase() === short.toLowerCase()) return rates[key];
}

export function lookupModelPricing(
  model: string, cache?: PricingCache | null, overrides?: Rates,
): EvalModelPricingRate | undefined {
  return findRate(model, overrides) ?? findRate(model, cache?.models);
}

export interface UsageCostOptions {
  model?: string;
  cache?: PricingCache | null;
  overrides?: Rates;
  channel?: EffectiveEndpointSummary['channel'];
}

export interface UsageCost {
  costUsd?: number;
  estimatedCostUsd: number | null;
  pricingChannel: NonNullable<Usage['pricingChannel']>;
  pricingFetchedAt: string | null;
}

export function estimateUsageCost(
  usage: Usage, { model, cache, overrides, channel }: UsageCostOptions = {},
): UsageCost {
  const quota = channel === 'oauth' || channel === 'local-proxy';
  const result: UsageCost = { estimatedCostUsd: null, pricingChannel: 'unpriced', pricingFetchedAt: null };
  if (nonNegativeNumber(usage.costUsd) && (!quota || usage.costUsd === 0)) result.costUsd = usage.costUsd;
  if (!model) return result;
  const override = findRate(model, overrides);
  const rate = override ?? findRate(model, cache?.models);
  if (!rate) return result;
  const { uncachedInputTokens, cacheReadTokens, outputTokens, thinkingTokens } = normalizeLegacyUsage(usage).usage;
  const terms = [
    [uncachedInputTokens, rate.inputPerMillionUsd],
    [cacheReadTokens, rate.cacheReadPerMillionUsd ?? rate.inputPerMillionUsd],
    [outputTokens, rate.outputPerMillionUsd],
    [thinkingTokens, rate.thinkingPerMillionUsd ?? rate.outputPerMillionUsd],
  ] as const;
  let total: number | undefined;
  for (const [tokens, price] of terms)
    if (nonNegativeNumber(tokens)) total = (total ?? 0) + tokens * price;
  if (!nonNegativeNumber(total)) return result;
  result.estimatedCostUsd = total / 1_000_000;
  result.pricingChannel = result.costUsd ? 'billed' : 'quota-equivalent';
  result.pricingFetchedAt = override ? null : cache?.fetchedAt ?? null;
  return result;
}

export async function needsPricingFetch(options: ConfigOptions & { noPricingFetch?: boolean }): Promise<boolean> {
  if (options.noConfig || options.noPricingFetch) return false;
  const file = await resolvePricingCachePath(options).catch(() => null);
  return !!file && !(await loadPricingCache(file));
}
