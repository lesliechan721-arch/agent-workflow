import { collectProbes, ConfigSuggestionsController } from '../src/features/config/ConfigSuggestionsController.ts';
import type { ConfigSchemaField, ConfigSuggestionsResponseData } from '../src/features/config/configTypes.ts';
import type { ConfigProfileDocumentDto } from '../src/types.ts';
import { describe, expect, it, vi } from 'vitest';

import { ApiClientError } from '../src/api/apiClient.ts';
import type { UiLocale, UiStateSnapshot } from '../src/types.ts';
import { LatestAsyncTask } from '../src/utils/latestAsyncTask.ts';
import { LocalePersistController } from '../src/utils/localePersistController.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function snapshot(locale: UiLocale): UiStateSnapshot {
  return {
    activeProjectRoot: null,
    projects: [],
    uiState: {
      schemaVersion: 1, locale, activeProjectRoot: null, recentProjects: [], onboardingDismissed: true,
    },
  };
}

const conflict = new ApiClientError(409, 'writeInProgress');

describe('LocalePersistController', () => {
  it.each(['en', 'zh-CN'] as const)('serializes rapid changes ending in %s and skips an already saved selection', async (last) => {
    const controller = new LocalePersistController();
    const first = deferred<UiStateSnapshot>();
    const persist = vi.fn(async (locale: UiLocale) => snapshot(locale)).mockReturnValueOnce(first.promise);
    const onSnapshot = vi.fn();
    expect(controller.getMutationSeq()).toBe(0);
    const writes = (['en', 'zh-CN', 'en', last] as const).map((locale) => {
      controller.markLocalChange(locale);
      return controller.flush(persist, onSnapshot);
    });
    expect(controller.getMutationSeq()).toBe(4);
    expect(persist.mock.calls).toEqual([['en']]);
    first.resolve(snapshot('en'));
    await Promise.all(writes);
    expect(persist.mock.calls).toEqual(last === 'en' ? [['en']] : [['en'], ['zh-CN']]);
    expect(onSnapshot).toHaveBeenLastCalledWith(snapshot(last));
  });

  it('retains a conflict until the last writer releases and ignores duplicate releases', async () => {
    const controller = new LocalePersistController();
    const persist = vi.fn(async (locale: UiLocale) => snapshot(locale)).mockRejectedValueOnce(conflict);
    const onSnapshot = vi.fn();
    await controller.setWriteBusy('config', true);
    await controller.setWriteBusy('newFeature', true);
    controller.markLocalChange('zh-CN');
    await controller.flush(persist, onSnapshot);
    await controller.setWriteBusy('config', false);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(onSnapshot).not.toHaveBeenCalled();
    await controller.setWriteBusy('newFeature', false);
    await controller.setWriteBusy('newFeature', false);
    expect(persist.mock.calls).toEqual([['zh-CN'], ['zh-CN']]);
    expect(onSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot('zh-CN'));
  });

  it('compensates a late conflict once, keeps the newest locale and stops on another conflict', async () => {
    const controller = new LocalePersistController();
    const first = deferred<UiStateSnapshot>();
    const persist = vi.fn(async (locale: UiLocale) => snapshot(locale))
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(conflict);
    const onSnapshot = vi.fn();
    await controller.setWriteBusy('operation', true);
    controller.markLocalChange('en');
    const writing = controller.flush(persist, onSnapshot);
    controller.markLocalChange('zh-CN');
    const released = controller.setWriteBusy('operation', false);
    first.reject(conflict);
    await Promise.all([writing, released]);
    expect(persist.mock.calls).toEqual([['en'], ['zh-CN']]);
    expect(onSnapshot).not.toHaveBeenCalled();
    await controller.setWriteBusy('operation', false);
    expect(persist).toHaveBeenCalledTimes(2);
    await controller.flush(persist, onSnapshot);
    expect(onSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot('zh-CN'));
  });

  it('discards queued work and late snapshots after disposal', async () => {
    const controller = new LocalePersistController();
    const first = deferred<UiStateSnapshot>();
    const persist = vi.fn(() => first.promise);
    const onSnapshot = vi.fn();
    controller.markLocalChange('en');
    const writing = controller.flush(persist, onSnapshot);
    controller.markLocalChange('zh-CN');
    controller.dispose();
    first.resolve(snapshot('en'));
    await writing;
    await controller.flush(persist, onSnapshot);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(onSnapshot).not.toHaveBeenCalled();
  });
});

describe('LatestAsyncTask', () => {
  it('aborts previous requests and discards stale success, failure and completion even if abort is ignored', async () => {
    const task = new LatestAsyncTask();
    const handlers = { onSuccess: vi.fn(), onError: vi.fn(), onSettled: vi.fn() };
    const first = deferred<string>();
    const second = deferred<string>();
    const request = vi.fn((_signal: AbortSignal) => first.promise).mockReturnValueOnce(second.promise);
    const old = [task.run(request, handlers), task.run(request, handlers)];
    await task.run(async () => 'latest', handlers);
    expect(request.mock.calls.map(([signal]) => signal.aborted)).toEqual([true, true]);
    first.resolve('stale');
    second.reject(new Error('stale'));
    await Promise.all(old);
    expect(handlers.onSuccess).toHaveBeenCalledExactlyOnceWith('latest');
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(handlers.onSettled).toHaveBeenCalledTimes(1);
  });

  it('forwards external cancellation only while active and skips already aborted requests', async () => {
    const task = new LatestAsyncTask();
    const external = new AbortController();
    const handlers = { signal: external.signal, onSuccess: vi.fn(), onSettled: vi.fn() };
    const request = vi.fn(async (_signal: AbortSignal) => 1);
    await task.run(request, handlers);
    const pending = task.run(request, handlers);
    external.abort();
    await pending;
    await task.run(request, handlers);
    expect(request.mock.calls.map(([signal]) => signal.aborted)).toEqual([false, true]);
    expect(handlers.onSuccess).toHaveBeenCalledTimes(1);
    expect(handlers.onSettled).toHaveBeenCalledTimes(1);
  });

  it('reports current failures and suppresses all callbacks and new work after disposal', async () => {
    const task = new LatestAsyncTask();
    const handlers = { onSuccess: vi.fn(), onError: vi.fn(), onSettled: vi.fn() };
    const error = new Error('current');
    await task.run(() => Promise.reject(error), handlers);
    const request = vi.fn(async (_signal: AbortSignal) => 1);
    const pending = task.run(request, handlers);
    task.dispose();
    await pending;
    await task.run(request, handlers);
    expect(request.mock.calls.map(([signal]) => signal.aborted)).toEqual([true]);
    expect(handlers.onSuccess).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(handlers.onSettled).toHaveBeenCalledTimes(1);
  });
});

describe('ConfigSuggestionsController', () => {
  const model: ConfigSchemaField = { type: 'string', suggestions: { provider: 'models', dependsOn: ['executor'] } };
  const rows = (properties: Record<string, ConfigSchemaField>): ConfigSchemaField =>
    ({ type: 'array', items: { type: 'object', properties } });
  const pool: ConfigSchemaField = { type: 'object', properties: { candidates: rows({ model }) } };
  const models = rows({ id: model });
  const context = { pluginId: 'official/demo', platform: 'codex' as const };
  const result = { kind: 'scalar' as const, status: 'ok' as const, items: [{ title: 'Fast', value: 'fast' }] };

  it('separates projections by field, set item and active patch target constraints', async () => {
    const controller = new ConfigSuggestionsController(vi.fn());
    const suggestions = { provider: 'limits' };
    const small: ConfigSchemaField = { type: 'number', suggestions, validation: { maximum: 5 } };
    const large: ConfigSchemaField = { type: 'number', suggestions, validation: { minimum: 10 } };
    const group = (limit: ConfigSchemaField): ConfigSchemaField => ({
      type: 'object', properties: { limit }, suggestions: { ...suggestions, targets: ['limit'] },
    });
    const fields: Record<string, ConfigSchemaField> = {
      small, large, equivalent: { ...small, title: 'Translated' },
      smallSet: { type: 'set', suggestions, items: { type: 'number', validation: small.validation } },
      largeSet: { type: 'set', suggestions, items: { type: 'number', validation: large.validation } },
      smallGroup: group(small), largeGroup: group(large),
    };
    const load = vi.fn(async ({ fieldPath }: { fieldPath: string }): Promise<ConfigSuggestionsResponseData> => {
      const value = fieldPath.startsWith('large') ? 10 : 2;
      const title = String(value);
      return fieldPath.endsWith('Group')
        ? { kind: 'object', status: 'ok', items: [{ title, set: { limit: value } }] }
        : { kind: fieldPath.endsWith('Set') ? 'set' : 'scalar', status: 'ok', items: [{ title, value }] };
    });
    controller.register('layer', collectProbes(fields, {}, context), load);
    for (const key of Object.keys(fields)) {
      controller.request(key);
      await load.mock.results.at(-1)!.value;
      expect.soft(controller.getState(key), key).toMatchObject({ items: [{ title: key.startsWith('large') ? '10' : '2' }] });
    }
    expect(load).toHaveBeenCalledTimes(6);
  });

  it('shares ordinary rows and inner model rows but isolates catalog ids and executor presets by outer row', async () => {
    const commands = rows({ models, key: { type: 'string' } });
    commands.items!.suggestions = { provider: 'plugin-adapter-presets', targets: ['key'] };
    const fields = { verifyPool: pool, reviewPool: pool, native: { type: 'object' as const, properties: { models } },
      subagentCommands: commands };
    const values = { verifyPool: { candidates: [{ executor: 'a' }, { executor: 'b' }] },
      reviewPool: { candidates: [{ executor: 'a' }, { executor: 'a' }] }, native: { models: [{}] },
      subagentCommands: [{ models: [{}, {}] }, { models: [{}] }] };
    const controller = new ConfigSuggestionsController(vi.fn());
    const load = vi.fn(async ({ fieldPath }: { fieldPath: string }) => /^subagentCommands\.\d+$/u.test(fieldPath)
      ? { kind: 'object' as const, status: 'ok' as const, items: [{ title: 'Preset', set: { key: 'unique-' + fieldPath } }] } : result);
    controller.register('layer', collectProbes(fields, values, context), load);
    expect(load).not.toHaveBeenCalled();
    const request = async (path: string) => {
      controller.request(path);
      await load.mock.results.at(-1)!.value;
    };
    controller.request('verifyPool.candidates.0.model');
    await request('reviewPool.candidates.1.model');
    await request('reviewPool.candidates.0.model');
    expect(load).toHaveBeenCalledOnce();
    await request('verifyPool.candidates.1.model');
    expect(load).toHaveBeenCalledTimes(2);
    await request('subagentCommands.0.models.0.id');
    await request('subagentCommands.0.models.1.id');
    expect(load).toHaveBeenCalledTimes(3);
    await request('subagentCommands.1.models.0.id');
    await request('native.models.0.id');
    expect(load).toHaveBeenCalledTimes(5);
    for (const path of ['subagentCommands.0', 'subagentCommands.1']) {
      await request(path);
      expect(controller.getState(path)).toMatchObject({ items: [{ set: { key: 'unique-' + path } }] });
    }
    expect(load).toHaveBeenCalledTimes(7);
  });

  it('distinguishes wildcard catalog ids from ordinary model suggestions with identical deps', async () => {
    const controller = new ConfigSuggestionsController(vi.fn());
    const load = vi.fn(async () => result);
    controller.register('layer', collectProbes({ model, native: { type: 'object', properties: { models } } },
      { native: { models: [{}] } }, context), load);
    controller.request('model');
    controller.request('native.models.0.id');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps unrelated draft edits out of live and cached lookups, invalidating only provider common and active layers', async () => {
    const controller = new ConfigSuggestionsController(vi.fn());
    const pending = deferred<ConfigSuggestionsResponseData>();
    const load = vi.fn((_probe: unknown, _signal: AbortSignal) => pending.promise);
    const profile: ConfigProfileDocumentDto = { schemaVersion: 2, id: 'test', name: 'Test', plugins: {
      'official/demo': { binding: { kind: 'source', sourceIdentity: 'demo' }, common: { set: { note: 'text' } } },
      'official/agents': { binding: { kind: 'source', sourceIdentity: 'demo' }, common: { set: { a: 1, b: 2 } },
        platforms: { claude: { set: { a: 1 } }, codex: { set: { a: 1 } } } },
    } };
    const register = () => controller.register('layer', collectProbes({
      model: { type: 'string', suggestions: { provider: 'models', plugin: 'agents' } },
    }, {}, { ...context, profile, isSensitive: (_plugin, _layer, key) => key === 'accessKey' }), load);
    register();
    controller.request('model');
    const provider = profile.plugins['official/agents'];
    profile.plugins['official/demo'].common!.set.note = 'changed';
    provider.platforms!.claude!.set.a = 2;
    provider.common!.set = { b: 2, a: 1, accessKey: '[redacted]' };
    register();
    expect(load.mock.calls[0][1].aborted).toBe(false);
    pending.resolve(result);
    await pending.promise;
    register();
    controller.request('model');
    expect(load).toHaveBeenCalledOnce();
    expect(controller.getState('model')).toEqual(result);
    provider.platforms!.codex!.set.a = 2;
    register();
    expect(controller.getState('model')).toBe('idle');
    expect(load).toHaveBeenCalledOnce();
    controller.request('model');
    await pending.promise;
    provider.common!.set.a = 3;
    register();
    expect(controller.getState('model')).toBe('idle');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('allows retry after unavailable, malformed and rejected probes and cancels a pending debounce on close', async () => {
    vi.useFakeTimers();
    try {
      const load = vi.fn(async (): Promise<ConfigSuggestionsResponseData> => result)
        .mockResolvedValueOnce({ status: 'unavailable', items: [] }).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('timeout'));
      const controller = new ConfigSuggestionsController(vi.fn());
      const register = (executor: string) => controller.register('layer', collectProbes({ model }, { executor }, context), load);
      register('a');
      for (const state of ['error', 'error', 'error', result]) {
        controller.request('model');
        await vi.advanceTimersByTimeAsync(0);
        expect(controller.getState('model')).toEqual(state);
      }
      controller.setOpen('model', true);
      register('b');
      controller.setOpen('model', false);
      await vi.advanceTimersByTimeAsync(350);
      expect(load).toHaveBeenCalledTimes(4);
      expect(controller.getState('model')).toBe('idle');
    } finally { vi.useRealTimers(); }
  });
});
