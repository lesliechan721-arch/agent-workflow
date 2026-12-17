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
    activeContext: 'user',
    projects: [],
    uiState: {
      schemaVersion: 1, locale, lastActiveContext: 'user', recentProjects: [], onboardingDismissed: true,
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
