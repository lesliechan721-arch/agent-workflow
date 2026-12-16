export interface ConcurrencyPool {
  enqueue: (
    key: string,
    task: (signal: AbortSignal) => Promise<void>,
  ) => boolean;
  abortAll: () => void;
  hasPendingOrActive: () => boolean;
  activeCount: () => number;
}

/**
 * Shared concurrency-limited pool with per-key deduplication and unified AbortController registry.
 */
export function createConcurrencyPool(
  maxConcurrency: number,
  onIdle?: () => void,
): ConcurrencyPool {
  const limit = Math.max(1, maxConcurrency);
  const active = new Map<string, AbortController>();
  const queue: Array<{ key: string; task: (signal: AbortSignal) => Promise<void> }> = [];
  const queuedKeys = new Set<string>();

  function pump(): void {
    while (active.size < limit && queue.length > 0) {
      const next = queue.shift()!;
      queuedKeys.delete(next.key);
      const controller = new AbortController();
      active.set(next.key, controller);
      void Promise.resolve()
        .then(() => next.task(controller.signal))
        .catch(() => {
          // Task handles its own errors; pool only manages slots & abort lifecycle
        })
        .finally(() => {
          if (active.get(next.key) === controller) {
            active.delete(next.key);
          }
          pump();
          if (active.size === 0 && queue.length === 0) {
            onIdle?.();
          }
        });
    }
  }

  return {
    enqueue(key, task) {
      if (active.has(key) || queuedKeys.has(key)) {
        return false;
      }
      queuedKeys.add(key);
      queue.push({ key, task });
      pump();
      return true;
    },
    abortAll() {
      queue.length = 0;
      queuedKeys.clear();
      for (const controller of active.values()) {
        controller.abort();
      }
      active.clear();
      onIdle?.();
    },
    hasPendingOrActive() {
      return active.size > 0 || queue.length > 0;
    },
    activeCount() {
      return active.size;
    },
  };
}

export async function runWithConcurrencyLimit<TItem, TResult>(
  items: readonly TItem[],
  maxConcurrency: number,
  worker: (item: TItem, signal: AbortSignal) => Promise<TResult>,
  signal: AbortSignal,
): Promise<Array<{ item: TItem; value?: TResult; error?: unknown }>> {
  const limit = Math.max(1, Math.min(maxConcurrency, items.length || 1));
  const results: Array<{ item: TItem; value?: TResult; error?: unknown }> = new Array(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (!signal.aborted) {
      const current = nextIndex;
      if (current >= items.length) return;
      nextIndex += 1;
      const item = items[current]!;
      try {
        const value = await worker(item, signal);
        results[current] = { item, value };
      } catch (error) {
        results[current] = { item, error };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results.filter(Boolean);
}
