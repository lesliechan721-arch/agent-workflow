import type { DebugLogger } from '../output/model.js';

/** Fixed stage names and elapsed times only; diagnostics cannot change the result. */
export async function measureCatalogPerformanceStage<T>(
  debugLogger: DebugLogger | undefined,
  name: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (!debugLogger) return operation();
  const startedAt = performance.now();
  const record = async (phase: 'start' | 'success' | 'failure') => {
    await Promise.resolve().then(() => debugLogger.log({
      type: 'performance:stage', level: 'debug', target: 'debugLog',
      message: 'Catalog performance stage.',
      data: { name, phase, durationMs: Math.round(performance.now() - startedAt) },
    })).catch(() => undefined);
  };
  await record('start');
  let phase: 'success' | 'failure' = 'success';
  try {
    return await operation();
  } catch (error) {
    phase = 'failure';
    throw error;
  } finally {
    await record(phase);
  }
}
