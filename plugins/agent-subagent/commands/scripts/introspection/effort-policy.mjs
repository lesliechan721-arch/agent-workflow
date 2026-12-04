const CAPABILITY_TIERS = Object.freeze(['fast', 'standard', 'strong', 'frontier']);
const STANDARD_EFFORT_GRADIENT = Object.freeze([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

function gradientIndex(value) {
  return STANDARD_EFFORT_GRADIENT.indexOf(String(value).toLowerCase());
}

function orderEfforts(availableEfforts) {
  const seen = new Set();
  const standard = [];
  const custom = [];
  for (const raw of availableEfforts) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const idx = gradientIndex(raw);
    if (idx >= 0) standard.push({ value: raw, idx });
    else custom.push(raw);
  }
  standard.sort((a, b) => a.idx - b.idx);
  return [...standard.map((entry) => entry.value), ...custom];
}

function pickFirst(preferences, pool) {
  const byLower = new Map(pool.map((effort) => [effort.toLowerCase(), effort]));
  for (const pref of preferences) {
    if (!pref) continue;
    const found = byLower.get(String(pref).toLowerCase());
    if (found !== undefined) return found;
  }
  return undefined;
}

function pickByPosition(pool, budgetProfile) {
  const n = pool.length;
  const at = (index) => pool[Math.max(0, Math.min(n - 1, index))];
  if (budgetProfile === 'economy') {
    return {
      fast: at(0),
      standard: at(0),
      strong: at(Math.floor((n - 1) / 2)),
      frontier: at(n - 1),
    };
  }
  if (budgetProfile === 'quality') {
    return {
      fast: at(0),
      standard: at(Math.ceil((n - 1) / 2)),
      strong: at(Math.max(0, n - 2)),
      frontier: at(n - 1),
    };
  }
  return {
    fast: at(0),
    standard: at(Math.floor((n - 1) / 2)),
    strong: at(Math.ceil(((n - 1) * 3) / 4)),
    frontier: at(n - 1),
  };
}

/**
 * Compute budget-adjusted default effort per capability tier (fast/standard/strong/frontier).
 * Pure function with no I/O:
 * - economy:  fast->low, standard->low, strong->medium, frontier->high (no ultra)
 * - balanced: fast->low, standard->medium, strong->high, frontier->high-to-top (no ultra)
 * - quality:  fast->low (stays quick), standard->medium-to-high, strong->high-to-second-top, frontier->top (allows ultra)
 */
export function computeTierEfforts(availableEfforts, budgetProfile = 'balanced', _options = {}) {
  if (!Array.isArray(availableEfforts) || availableEfforts.length === 0) return undefined;
  const ordered = orderEfforts(availableEfforts);
  if (ordered.length === 0) return undefined;

  const profile = ['economy', 'balanced', 'quality'].includes(budgetProfile) ? budgetProfile : 'balanced';
  const nonUltra = ordered.filter((effort) => effort.toLowerCase() !== 'ultra');
  if (profile !== 'quality' && nonUltra.length === 0) return undefined;
  const pool = profile !== 'quality' ? nonUltra : ordered;

  const standardPool = pool.filter((effort) => gradientIndex(effort) >= 0);
  if (standardPool.length === 0) {
    return pickByPosition(pool, profile);
  }

  const fast = pickFirst(['low', 'minimal', 'medium', 'high', 'xhigh', 'max', 'ultra'], standardPool) ?? standardPool[0];

  if (profile === 'economy') {
    const standard = pickFirst(['low', 'medium', 'minimal', 'high', 'xhigh', 'max'], standardPool) ?? standardPool[0];
    const strong = pickFirst(['medium', 'high', 'low', 'xhigh', 'minimal', 'max'], standardPool) ?? standardPool[Math.floor((standardPool.length - 1) / 2)];
    const frontier = pickFirst(['high', 'xhigh', 'medium', 'max', 'low', 'minimal'], standardPool) ?? standardPool.at(-1);
    return { fast, standard, strong, frontier };
  }

  if (profile === 'quality') {
    const frontier = standardPool.at(-1);
    const secondTop = standardPool.length >= 2 ? standardPool.at(-2) : frontier;
    const strong = gradientIndex(secondTop) >= gradientIndex('high')
      ? secondTop
      : pickFirst(['high', 'xhigh', 'max', 'medium', 'low', 'minimal', 'ultra'], standardPool) ?? frontier;
    const standard = pickFirst(['high', 'medium', 'xhigh', 'low', 'minimal', 'max', 'ultra'], standardPool)
      ?? standardPool[Math.ceil((standardPool.length - 1) / 2)];
    return { fast, standard, strong, frontier };
  }

  // balanced (default)
  const standard = pickFirst(['medium', 'low', 'high', 'minimal', 'xhigh', 'max'], standardPool) ?? standardPool[Math.floor((standardPool.length - 1) / 2)];
  const strong = pickFirst(['high', 'xhigh', 'medium', 'max', 'low', 'minimal'], standardPool) ?? standardPool.at(-1);
  const frontier = pickFirst(['xhigh', 'max', 'high', 'medium', 'low', 'minimal'], standardPool) ?? standardPool.at(-1);
  return { fast, standard, strong, frontier };
}

/**
 * Resolve an Antigravity-style effort-suffixed model family variant.
 * Never fabricates or silently clamps an explicit targetEffort that does not exist in allowed variants.
 */
export function resolveFamilyVariant({
  familyVariants,
  targetEffort,
  allowedEfforts,
  budgetProfile = 'balanced',
} = {}) {
  if (!familyVariants || typeof familyVariants !== 'object' || Array.isArray(familyVariants)) {
    return { missing: true };
  }
  const byLower = new Map();
  for (const [level, modelId] of Object.entries(familyVariants)) {
    if (typeof level === 'string' && level.trim() && typeof modelId === 'string' && modelId.trim()) {
      byLower.set(level.toLowerCase(), { variantLevel: level, resolvedModelId: modelId });
    }
  }
  if (byLower.size === 0) return { missing: true };

  let candidateLevels = [...byLower.keys()];
  if (Array.isArray(allowedEfforts)) {
    const allowedSet = new Set(
      allowedEfforts
        .filter((effort) => typeof effort === 'string' && effort.trim())
        .map((effort) => effort.toLowerCase()),
    );
    candidateLevels = candidateLevels.filter((level) => allowedSet.has(level));
    if (candidateLevels.length === 0) return { missing: true };
  }

  if (typeof targetEffort === 'string' && targetEffort.trim()) {
    const key = targetEffort.toLowerCase();
    if (!candidateLevels.includes(key)) return { missing: true };
    const matched = byLower.get(key);
    return matched ? { ...matched } : { missing: true };
  }

  const ordered = orderEfforts(candidateLevels.map((level) => byLower.get(level).variantLevel));
  const tierEfforts = computeTierEfforts(ordered, budgetProfile);
  const chosenLevel = tierEfforts?.standard ?? ordered[0];
  if (!chosenLevel) return { missing: true };
  const matched = byLower.get(chosenLevel.toLowerCase());
  return matched ? { ...matched } : { missing: true };
}
