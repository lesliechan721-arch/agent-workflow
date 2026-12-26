import path from 'node:path';
import fs from 'node:fs/promises';
import { expect, it } from 'vitest';
import { temp } from './run-helpers.js';
import { estimateDryRun, loadUsageCache, updateUsageCache } from '../../src/metrics/usage-cache.js';

const agent = { driver: 'codex', model: 'vendor/model' } as const;
const subject = { role: 'subject', agent, channel: 'api-key' } as const;
const sample = { ...subject, durationMs: 10, usage: { uncachedInputTokens: 10, costUsd: 1 } };
const version = 'aw.eval-usage-cache.v1';
async function setup() {
  const root = await temp();
  const file = path.join(root, 'usage-cache.json');
  const config = path.join(root, 'config.json');
  return { root, file, config };
}

it('rebuilds corrupt data on fresh samples only and never replaces future schemas, config or links', async () => {
  const { root, config, file } = await setup();
  expect(await loadUsageCache({ config })).toBeNull();
  await updateUsageCache([sample], { config, noConfig: true });
  await updateUsageCache([sample], { config: file });
  expect(await fs.readdir(root)).toEqual([]);
  for (const value of ['{', JSON.stringify({ schemaVersion: version, buckets: [{ private: true }] })]) {
    await fs.writeFile(file, value);
    expect(await loadUsageCache({ config })).toBeNull();
    expect(await fs.readFile(file, 'utf8')).toBe(value);
    await updateUsageCache([sample], { config });
    expect(await loadUsageCache({ config })).toMatchObject({ schemaVersion: version, buckets: [{ samples: [{ durationMs: 10 }] }] });
  }
  const future = JSON.stringify({ schemaVersion: 'aw.eval-usage-cache.v2' });
  await fs.writeFile(file, future);
  expect(await loadUsageCache({ config })).toBeNull();
  await updateUsageCache([sample], { config });
  expect(await fs.readFile(file, 'utf8')).toBe(future);
  await fs.rename(file, config);
  await fs.link(config, file);
  await updateUsageCache([sample], { config: path.join(root, 'prefs.json') });
  expect(await fs.readFile(file, 'utf8')).toBe(future);
  await fs.symlink(root, path.join(root, 'link'), 'junction');
  await updateUsageCache([sample], { config: path.join(root, 'link/prefs.json') });
  expect(await fs.readFile(file, 'utf8')).toBe(future);
});

it('rejects unknown usage, unsafe identities, negative numbers, custom ACP and isolates billed samples', async () => {
  const options = await setup();
  await updateUsageCache([
    ...['', 'sk-private', '../x', '/path', 'http://user:pass@host', 'C:\\users\\x'].map(model => ({ ...sample, agent: { ...agent, model } })),
    { ...sample, agent: { driver: 'acp', model: 'a', acpPreset: 'custom' } },
    { ...sample, durationMs: Infinity }, { ...sample, usage: { costUsd: 1 } },
    { ...sample, usage: { cacheReadTokens: -1 } },
  ], options);
  expect(await fs.readdir(options.root)).toEqual([]);
  await updateUsageCache([sample, { ...sample, channel: 'oauth' }, { ...sample, channel: 'local-proxy' }], options);
  const buckets = (await loadUsageCache(options))!.buckets;
  expect(buckets).toHaveLength(3);
  for (const b of buckets) expect(b.samples[0].costUsd).toBe(b.channel === 'api-key' ? 1 : undefined);
});

it('accepts provider/vendor/model IDs without admitting unsafe path components', async () => {
  const opts = await setup();
  const id = 'openrouter/anthropic/claude-sonnet-4';
  await updateUsageCache([id, 'provider/../model', 'provider//model'].map(model => ({
    ...sample, agent: { driver: 'pi', model },
  })), opts);
  expect((await loadUsageCache(opts))?.buckets.map(b => b.model)).toEqual([id]);
});

it('bounds history by completion order and evicts the least recently used bucket', async () => {
  const opts = await setup();
  const entry = (id: number) => ({ ...sample, agent: { ...agent, model: 'm' + id } });
  await updateUsageCache(Array.from({ length: 256 }, (_, i) => entry(i)), { ...opts, now: () => 10 });
  await updateUsageCache(Array.from({ length: 35 }, (_, durationMs) => ({ ...entry(0), durationMs })), { ...opts, now: () => 20 });
  await updateUsageCache([entry(256)], { ...opts, now: () => 30 });
  const buckets = (await loadUsageCache(opts))!.buckets;
  expect(buckets).toHaveLength(256);
  expect(buckets.some(b => b.model === 'm1')).toBe(false);
  const kept = buckets.find(b => b.model === 'm0')!;
  expect(kept.updatedAt).toBe(new Date(20).toISOString());
  expect(kept.samples.map(x => x.durationMs)).toEqual(Array.from({ length: 32 }, (_, i) => i + 3));
});

it('estimates sequential waves of concurrent trials and grade jobs without scaling down costs', async () => {
  const options = { ...await setup(), now: () => 123, userConfig: { schemaVersion: 'aw.eval-config.v1' as const,
    pricingOverrides: { model: { inputPerMillionUsd: 100000, outputPerMillionUsd: 0 } } } };
  const stages = [{ units: 3, calls: [{ ...subject, count: 6 }] },
    { units: 3, calls: [{ ...subject, role: 'grader' as const, count: 3 }] }];
  await updateUsageCache([sample, sample], options);
  expect(await estimateDryRun(stages, 2, options)).toMatchObject({ basis: 'insufficient-history', durationMsRange: null });
  await updateUsageCache([sample], options);
  expect(await estimateDryRun(stages, 2, options)).toMatchObject({ basis: 'partial-history', pricedInvocationRatio: 6 / 9 });
  await updateUsageCache([1, 2, 3].map(() => ({ ...sample, role: 'grader', durationMs: 25 })), options);
  expect(await estimateDryRun(stages, 2, options)).toMatchObject({
    basis: 'history', minBucketSamples: 3, pricedInvocationRatio: 1, unpricedModels: [],
    durationMsRange: { min: 90, max: 90 }, estimatedApiCostUsdRange: { min: 9, max: 9 }, billedCostUsdRange: { min: 9, max: 9 },
  });
});
