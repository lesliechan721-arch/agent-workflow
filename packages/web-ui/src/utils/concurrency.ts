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
