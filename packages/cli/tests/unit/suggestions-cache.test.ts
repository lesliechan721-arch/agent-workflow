import { describe, expect, it, vi } from 'vitest';

import { SuggestionsSessionCache } from '../../src/ui/suggestions-cache.js';
import type { CliReceipt } from '../../src/ui/ui-contract.js';

function receipt(value: string): CliReceipt {
  return { exitCode: 0, result: {
    schemaVersion: 2, command: 'plugin.config.suggestions', status: 'success', diagnostics: [], nextActions: [],
    data: { pluginId: 'team/demo', layer: 'common', fieldPath: ['mode'], provider: 'modes',
      providerPluginId: 'team/demo', kind: 'scalar', status: 'ok', items: [{ title: value, value }] },
  } };
}

function session(maxEntries?: number) {
  let time = 0;
  const cache = new SuggestionsSessionCache({ now: () => time, maxEntries });
  const shutdown = new AbortController();
  const readers = new AbortController();
  const run = vi.fn(async (_signal: AbortSignal) => receipt('fresh'));
  const request = (key = 'a', caller = new AbortController(), refresh = false) => cache.getOrRun({
    key, refresh, callerSignal: caller.signal, serverAbortSignals: [shutdown.signal, readers.signal], run,
  });
  return { cache, request, run, readers, shutdown, advance(ms: number) { time += ms; } };
}

describe('SuggestionsSessionCache', () => {
  it('expires at 120s without extending on hits and evicts least recently used entries', async () => {
    const { request, run, advance, cache } = session(2);
    await request();
    advance(119_999);
    await request('b');
    await request();
    await request('c');
    await request();
    expect(cache.size).toBe(2);
    expect(run).toHaveBeenCalledTimes(3);
    advance(1);
    await request();
    expect(run).toHaveBeenCalledTimes(4);
    await request('b');
    expect(run).toHaveBeenCalledTimes(5);
  });

  it('shares the upstream until the final waiter leaves and never reuses abandoned work', async () => {
    const { request, run } = session();
    const first = new AbortController();
    const last = new AbortController();
    const pending = Promise.withResolvers<CliReceipt>();
    run.mockReturnValueOnce(pending.promise);
    const a = request('a', first);
    const b = request('a', last);
    expect(run).toHaveBeenCalledOnce();
    const upstream = run.mock.calls[0]![0];
    first.abort();
    await expect(a).rejects.toBeDefined();
    expect(upstream.aborted).toBe(false);
    last.abort();
    expect(upstream.aborted).toBe(true);
    await expect(b).rejects.toBeDefined();
    await expect(request()).resolves.toEqual(receipt('fresh'));
    pending.resolve(receipt('stale'));
    await expect(request()).resolves.toEqual(receipt('fresh'));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each(['readers', 'shutdown'] as const)('cancels a shared upstream on %s abort', async source => {
    const api = session();
    const pending = Promise.withResolvers<CliReceipt>();
    api.run.mockReturnValueOnce(pending.promise);
    const waiting = [api.request(), api.request()];
    api[source].abort();
    expect(api.run.mock.calls[0]![0].aborted).toBe(true);
    pending.resolve(receipt('late'));
    for (const waiter of waiting) await expect(waiter).rejects.toBeDefined();
    expect(api.cache.size).toBe(0);
  });

  it('lets surviving readers finish but isolates in-flight results across a write', async () => {
    const { cache, request, run } = session();
    await request('b');
    const pending = Promise.withResolvers<CliReceipt>();
    run.mockReturnValueOnce(pending.promise);
    const caller = new AbortController();
    const disconnected = request('a', caller);
    const surviving = request();
    caller.abort();
    await expect(disconnected).rejects.toBeDefined();
    const epoch = cache.writeEpoch;
    cache.invalidateAll();
    expect(cache.writeEpoch).toBe(epoch + 1);
    expect(cache.size).toBe(0);
    await expect(request()).resolves.toEqual(receipt('fresh'));
    pending.resolve(receipt('old'));
    await expect(surviving).resolves.toEqual(receipt('old'));
    await expect(request()).resolves.toEqual(receipt('fresh'));
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('forces a new probe for refresh and replaces the old success', async () => {
    const { request, run } = session();
    run.mockResolvedValueOnce(receipt('old'));
    await request();
    await expect(request('a', undefined, true)).resolves.toEqual(receipt('fresh'));
    await expect(request()).resolves.toEqual(receipt('fresh'));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('rejects mismatched suggestion kinds, invalid presentation and malformed patches before reuse', async () => {
    const { request, run } = session();
    const good = receipt('ok');
    const scalar = { title: 'Mode', value: 'x' };
    const patch = { title: 'Patch', set: { mode: 'x' } };
    for (const [kind, item] of [
      ['scalar', patch], ['scalar', { ...scalar, unset: [] }], ['scalar', { ...scalar, value: [1] }],
      ['scalar', { ...scalar, recommended: 'false' }], ['set', { ...scalar, source: 1 }],
      ['set', { ...scalar, value: [null] }], ['object', scalar], ['object', { ...patch, description: false }],
      ['object', { ...patch, unset: ['mode'] }], ['object', { title: 'Empty', set: {} }],
      ['object', { ...patch, children: { items: [{ ...patch, recommended: 1 }] } }],
    ] as const) {
      const data = { ...good.result.data, kind, items: [item] };
      run.mockResolvedValueOnce({ ...good, result: { ...good.result, data } });
      const key = JSON.stringify(data);
      await request(key);
      expect.soft(await request(key), key).toEqual(receipt('fresh'));
    }
  });

  it('reuses set values and effective object patches including inherited and unset-only choices', async () => {
    const { request, run } = session();
    const good = receipt('ok');
    for (const data of [
      { kind: 'set', items: [{ title: 'Modes', value: [false, 0] }, { title: 'One', value: 1 }] },
      { kind: 'object', items: [{ title: 'Clear', unset: ['mode'] },
        { title: 'Group', set: { modes: ['a'] }, children: { items: [{ title: 'Default' }] } }] },
    ]) {
      run.mockResolvedValueOnce({ ...good, result: { ...good.result, data: { ...good.result.data, ...data } } });
      const first = await request(data.kind);
      expect(await request(data.kind)).toEqual(first);
    }
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not cache a timeout, bad exit, failed command, unavailable or malformed data', async () => {
    const { request, run, cache } = session();
    const good = receipt('ok');
    run.mockRejectedValueOnce(new Error('timeout'));
    await expect(request()).rejects.toThrow('timeout');
    for (const bad of [
      { ...good, exitCode: 1 },
      { ...good, result: { ...good.result, status: 'failed' as const } },
      ...[{ status: 'unavailable', items: [] }, {}, { status: 'ok', items: [null] },
        { ...good.result.data, items: [{ title: 'Bad value', value: null }] },
        { ...good.result.data, kind: 'object', items: [{ title: 'Bad child', children: { items: [null] } }] }]
        .map(data => ({ ...good, result: { ...good.result, data } })),
    ]) {
      run.mockResolvedValueOnce(bad);
      await expect(request()).resolves.toEqual(bad);
      expect(cache.size).toBe(0);
    }
    await expect(request()).resolves.toEqual(receipt('fresh'));
  });
});
