import type { Usage } from '../types.js';

export function normalizeLegacyUsage(value: Usage = {}): { usage: Usage; usageNormalized: boolean } {
  const { inputTokens, ...usage } = value;
  const legacy = inputTokens !== undefined && usage.uncachedInputTokens === undefined;
  if (legacy) usage.uncachedInputTokens = inputTokens;
  return { usage, usageNormalized: !legacy };
}
