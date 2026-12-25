import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  estimateUsageCost, loadPricingCache, lookupModelPricing, normalizeModelPricingKey, parseUserConfig,
  resolvePricingCachePath, syncPricingCache,
} from '../../src/index.js';
import { temp } from './run-helpers.js';

const rates = { inputPerMillionUsd: 2, outputPerMillionUsd: 10, cacheReadPerMillionUsd: 0.5, thinkingPerMillionUsd: 3 };
const model = 'google-ai-ultra/gemini-4-neon';
const short = 'gemini-4-neon';
const cache = {
  schemaVersion: 'aw.eval-pricing-cache.v1', source: 'models.dev', fetchedAt: '2026-01-01T00:00:00.000Z',
  models: { [short]: rates },
} as const;
const sourceData = {
  vendor: { models: {
    [model]: { id: model, cost: { input: 2, output: 10, cache_read: 0.5, reasoning: 3 } },
    broken: { cost: { input: -1, output: 3 } },
  } },
  other: { models: { [short]: { cost: { input: 4, output: 5 } } } },
};

it('validates pricing overrides with strict rates and refuses sensitive config', () => {
  const parse = (value: unknown, id = model) => parseUserConfig({
    schemaVersion: 'aw.eval-config.v1', pricingOverrides: { [id]: value },
  });
  expect(parse(rates).pricingOverrides).toEqual({ [model]: rates });
  expect(parse({ inputPerMillionUsd: 0, outputPerMillionUsd: 0 }).pricingOverrides).toBeDefined();
  for (const invalid of [null, {}, { ...rates, additional: 1 }, { ...rates, thinkingPerMillionUsd: -1 },
    { ...rates, inputPerMillionUsd: Infinity }, { ...rates, outputPerMillionUsd: '1' }, { ...rates, cacheReadPerMillionUsd: NaN }])
    expect(() => parse(invalid)).toThrowError(expect.objectContaining({ code: 'invalidConfig' }));
  expect(() => parse(rates, 'sk-private')).toThrowError(expect.objectContaining({ code: 'sensitiveConfigRejected' }));
});

it('resolves pricing beside config without cwd fallback, traversal or link writes', async () => {
  const root = await temp();
  const config = path.join(root, 'custom.json');
  const file = path.join(root, 'pricing-cache.json');
  expect(await resolvePricingCachePath({ env: {} })).toBeNull();
  expect(await resolvePricingCachePath({ noConfig: true, config })).toBeNull();
  expect(await resolvePricingCachePath({ env: { AW_SKILL_EVAL_CONFIG: config } })).toBe(file);
  await expect(resolvePricingCachePath({ config: file })).rejects.toThrow();
  await expect(resolvePricingCachePath({ config: root + '/unsafe/../custom.json' })).rejects.toThrow();
  expect(await loadPricingCache(file)).toBeNull();
  await fs.writeFile(config, 'private');
  await fs.link(config, file);
  await expect(resolvePricingCachePath({ config })).rejects.toThrow();
  expect(await loadPricingCache(file)).toBeNull();
  expect(await fs.readFile(config, 'utf8')).toBe('private');
});

let server: http.Server | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
});

async function serve(requests: string[]) {
  server = http.createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === '/slow') return res.write('{');
    res.end(JSON.stringify(req.url === '/invalid' ? {} : sourceData));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing server address');
  return 'http://127.0.0.1:' + addr.port;
}

it('publishes a private cache atomically, preserves the last good file on timeout and degrades on corruption', async () => {
  const requests: string[] = [];
  const url = await serve(requests);
  const root = await temp();
  const config = path.join(root, 'eval/config.json');
  const options = { config, env: { HTTP_PROXY: 'http://127.0.0.1:1', no_proxy: '', NO_PROXY: '127.0.0.1' } };
  const file = path.join(root, 'eval/pricing-cache.json');
  const synced = await syncPricingCache({ ...options, source: url + '/api.json' });
  expect(synced.schemaVersion).toBe(cache.schemaVersion);
  expect(Date.parse(synced.fetchedAt)).toBeGreaterThan(0);
  expect(synced.models[model]).toEqual(rates);
  expect(synced.models[short]).toEqual(rates);
  expect(synced.models['other/' + short].inputPerMillionUsd).toBe(4);
  expect(synced.models.broken).toBeUndefined();
  expect(await loadPricingCache(file)).toEqual(synced);
  if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  expect(requests).toEqual(['/api.json']);
  const original = await fs.readFile(file, 'utf8');
  for (const suffix of ['/invalid', '/slow']) {
    await expect(syncPricingCache({ ...options, source: url + suffix, timeoutMs: 100 }))
      .rejects.toMatchObject({ code: 'pricingFetchFailed' });
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  }
  expect(requests).toEqual(['/api.json', '/invalid', '/slow']);
  expect(await fs.readdir(path.dirname(file))).toEqual(['pricing-cache.json']);
  for (const malformed of ['{', '{}', JSON.stringify({ ...synced, models: { bad: { ...rates, outputPerMillionUsd: -1 } } })]) {
    await fs.writeFile(file, malformed);
    expect(await loadPricingCache(file)).toBeNull();
    expect(await fs.readFile(file, 'utf8')).toBe(malformed);
  }
});

it('routes an explicit pricing request through the supplied proxy', async () => {
  const requests: string[] = [];
  const proxy = await serve(requests);
  const config = path.join(await temp(), 'config.json');
  const source = 'http://pricing.invalid/catalog';
  await syncPricingCache({ config, env: { HTTP_PROXY: proxy }, source });
  expect(requests).toEqual([source]);
});

it('matches exact then short model IDs with overrides ahead of cached rates', () => {
  const free = { inputPerMillionUsd: 0, outputPerMillionUsd: 0 };
  expect(normalizeModelPricingKey(model)).toBe(short);
  expect(lookupModelPricing(model, cache)).toEqual(rates);
  expect(lookupModelPricing(model.toUpperCase(), cache)).toEqual(rates);
  expect(lookupModelPricing(model, cache, { [short]: rates, [model]: free })).toEqual(free);
  expect(lookupModelPricing(model, { ...cache, models: { [model]: rates } }, { [short]: free })).toEqual(free);
  expect(lookupModelPricing('constructor', cache)).toBeUndefined();
});

it('keeps reported cash separate from the four token rates, including legacy, quota and unknown usage', () => {
  const tokens = { uncachedInputTokens: 300, cacheReadTokens: 700, outputTokens: 100, thinkingTokens: 50 };
  const options = { model, cache };
  expect(estimateUsageCost({ ...tokens, costUsd: 0.1 }, { ...options, channel: 'api-key' })).toEqual({
    costUsd: 0.1, estimatedCostUsd: 0.0021, pricingChannel: 'billed', pricingFetchedAt: cache.fetchedAt,
  });
  for (const channel of ['oauth', 'local-proxy', 'api-key'] as const)
    expect(estimateUsageCost(tokens, { ...options, channel })).toEqual({
      estimatedCostUsd: 0.0021, pricingChannel: 'quota-equivalent', pricingFetchedAt: cache.fetchedAt,
    });
  const overrides = { [model]: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };
  expect(estimateUsageCost({ inputTokens: 2, cacheReadTokens: 1, thinkingTokens: 3, costUsd: 0 },
    { ...options, overrides })).toEqual({
    costUsd: 0, estimatedCostUsd: 0.000009, pricingChannel: 'quota-equivalent', pricingFetchedAt: null,
  });
  expect(estimateUsageCost(tokens, { model: 'unknown', cache })).toMatchObject({ estimatedCostUsd: null, pricingChannel: 'unpriced' });
  expect(estimateUsageCost({ costUsd: 1 }, options)).toMatchObject({ costUsd: 1, estimatedCostUsd: null, pricingChannel: 'unpriced' });
});

it('cancels a stalled HTTPS proxy tunnel before any pricing data arrives', async () => {
  const url = await serve([]);
  let connected = false;
  let forcedClose = false;
  server!.on('connect', (_, socket) => {
    connected = true;
    const guard = setTimeout(() => { forcedClose = true; socket.destroy(); }, 800);
    socket.once('close', () => clearTimeout(guard));
    socket.once('end', () => socket.destroy());
    socket.resume();
  });
  const config = path.join(await temp(), 'config.json');
  await expect(syncPricingCache({
    config, env: { HTTPS_PROXY: url }, source: url.replace('http:', 'https:'), timeoutMs: 100,
  })).rejects.toMatchObject({ code: 'pricingFetchFailed' });
  expect(connected).toBe(true);
  expect(forcedClose).toBe(false);
});

it('uses the models.dev HTTPS authority and TLS via the proxy when no source is specified', async () => {
  const proxy = await serve([]);
  let authority: string | undefined;
  let tls = false;
  server!.on('connect', (req, socket) => {
    authority = req.url;
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    socket.once('data', chunk => {
      tls = chunk[0] === 22;
      socket.destroy();
    });
    socket.once('end', () => socket.destroy());
  });
  const config = path.join(await temp(), 'config.json');
  await expect(syncPricingCache({ config, env: { HTTPS_PROXY: proxy }, timeoutMs: 1000 }))
    .rejects.toMatchObject({ code: 'pricingFetchFailed' });
  expect(authority).toBe('models.dev:443');
  expect(tls).toBe(true);
});

it('fetches prices only on a cache miss and keeps running offline after a corrupt cache', async () => {
  vi.stubEnv('no_proxy', '127.0.0.1');
  const { fixture, fixturePlan, suiteDoc, write, invoke } = await import('./run-helpers.js');
  const { runPlan, regrade } = await import('../../src/index.js');
  const root = await fixture();
  const requests: string[] = [];
  const url = await serve(requests);
  const config = path.join(root, 'prefs.json');
  await write(root, 'prefs.json', { schemaVersion: 'aw.eval-config.v1', pricingOverrides: { [short]: rates } });
  const options = { config, pricingSource: url + '/api' };
  const file = path.join(root, 'plan.json');
  await write(root, 'plan.json', { ...fixturePlan(root, 'local'), variants: [{ id: 'x', subject: { kind: 'none' } }], trials: 1 });
  await write(root, 'external/s.json', { ...suiteDoc, cases: [{ id: 'test', prompt: 'x',
    checks: [{ id: 'read', kind: 'tool-trace', mustCall: ['read_file'] }] }] });
  await runPlan(file, path.join(root, 'first'), options);
  expect(requests).toEqual(['/api']);
  await runPlan(file, path.join(root, 'next'), options);
  const show = () => invoke(root, 'pricing', 'show', '--config', config).data;
  expect(show()).toMatchObject({ exists: true, source: options.pricingSource, overrideCount: 1 });
  expect(invoke(root, 'run', '--plan', file, '--config', config, '--dry-run').data.willFetchPricingCache).toBe(false);
  await write(root, 'pricing-cache.json', {});
  await regrade(path.join(root, 'first'), { config });
  expect(requests).toEqual(['/api']);
  const offline = await runPlan(file, path.join(root, 'offline'), { config, pricingSource: url + '/invalid' });
  expect(offline.warnings).toContainEqual(expect.objectContaining({ code: 'pricingFetchFailed', severity: 'warn' }));
  expect(offline.summary.estimatedCostUsd).toBeNull();
  expect(requests).toEqual(['/api', '/invalid']);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { stdout } = await promisify(execFile)(process.execPath, ['dist/bin.js', 'pricing', 'sync', '--config', config,
    '--source', url + '/sync', '--json']);
  expect(JSON.parse(stdout).modelCount).toBeGreaterThan(0);
  expect(show().source).toBe(url + '/sync');
  expect(requests).toEqual(['/api', '/invalid', '/sync']);
});
