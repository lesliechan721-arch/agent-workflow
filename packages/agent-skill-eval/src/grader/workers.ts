import { processCleanupError } from '../common.js';

// Drain active jobs before the caller can remove its staging tree. Each job
// owns its output slot, so completion order never affects publication.
export async function judgeJobs<T>(
  jobs: readonly T[],
  concurrency: number,
  outer: AbortSignal | undefined,
  run: (job: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const stop = new AbortController();
  const signal = outer ? AbortSignal.any([outer, stop.signal]) : stop.signal;
  let cleanup: Error | undefined;
  let next = 0;
  async function worker() {
    try {
      while (!signal.aborted && next < jobs.length) await run(jobs[next++], signal);
    } catch (error) {
      // AbortSignal only retains the first reason, even if a peer fails during teardown.
      cleanup ??= processCleanupError(error);
      stop.abort(error);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  if (cleanup) throw cleanup;
  signal.throwIfAborted();
}
