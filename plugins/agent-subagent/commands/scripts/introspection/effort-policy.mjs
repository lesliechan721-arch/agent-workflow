export const STANDARD_EFFORT_GRADIENT = Object.freeze([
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

export function effortKey(value) {
  return STANDARD_EFFORT_GRADIENT[gradientIndex(value)] ?? value;
}

function uniqueEfforts(availableEfforts) {
  const seen = new Map();
  for (const raw of Array.isArray(availableEfforts) ? availableEfforts : []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const key = effortKey(raw);
    if (!seen.has(key)) seen.set(key, raw);
  }
  return [...seen.values()];
}

function customBound(value) {
  return value !== undefined && gradientIndex(value) < 0;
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
    const middle = Math.ceil((n - 1) / 2);
    return {
      fast: at(0),
      standard: at(middle),
      strong: at(Math.max(middle, n - 2)),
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

function normalizeBounds({ minEffort, maxEffort } = {}) {
  const bounds = {};
  if (typeof minEffort === 'string' && minEffort.trim()) bounds.minEffort = minEffort.trim();
  if (typeof maxEffort === 'string' && maxEffort.trim()) bounds.maxEffort = maxEffort.trim();
  return bounds;
}

export function validateEffortBounds(options) {
  const bounds = normalizeBounds(options);
  const low = gradientIndex(bounds.minEffort);
  const high = gradientIndex(bounds.maxEffort);
  return { valid: low < 0 || high < 0 || low <= high, bounds };
}

export function mergeEffortBounds(profileBounds, entryBounds, availableEfforts) {
  const profile = normalizeBounds(profileBounds);
  const entry = normalizeBounds(entryBounds);
  if (entry.minEffort && entry.maxEffort) return entry;
  if (!entry.minEffort && !entry.maxEffort) return profile;
  // At this layer exactly one side is new. Check crossings while its
  // provenance is known, including custom levels ordered by the live menu.
  const bounds = { ...profile, ...entry };
  if (!bounds.minEffort || !bounds.maxEffort) return bounds;
  const menu = uniqueEfforts(availableEfforts);
  if (clampEfforts(menu, profile).invalidRange) return profile;
  if (!clampEfforts(menu, bounds).invalidRange) return bounds;
  const lock = entry.minEffort ?? entry.maxEffort;
  return { minEffort: lock, maxEffort: lock };
}

function boundPosition(supported, bound, lower) {
  if (!bound) return -1;
  const exact = supported.indexOf(bound);
  if (exact >= 0) return exact;
  const rank = gradientIndex(bound);
  if (rank < 0) return -1;
  const folded = supported.findIndex((effort) => gradientIndex(effort) === rank);
  if (folded >= 0) return folded;
  return lower
    ? supported.findIndex((effort) => gradientIndex(effort) >= rank)
    : supported.findLastIndex((effort) => gradientIndex(effort) >= 0 && gradientIndex(effort) <= rank);
}

export function clampEfforts(orderedSupported, options) {
  const { valid, bounds: { minEffort, maxEffort } } = validateEffortBounds(options);
  if (!valid) return { allowedEfforts: orderedSupported, invalidRange: true };
  if (!orderedSupported.length || (!minEffort && !maxEffort)) {
    return { allowedEfforts: orderedSupported, invalidRange: false };
  }
  const minRank = gradientIndex(minEffort);
  const maxRank = gradientIndex(maxEffort);
  const min = minRank < 0 ? -Infinity : minRank;
  const max = maxRank < 0 ? Infinity : maxRank;

  // Only the backend can position a custom token relative to other levels.
  if (customBound(minEffort) || customBound(maxEffort)) {
    const start = boundPosition(orderedSupported, minEffort, true);
    const end = boundPosition(orderedSupported, maxEffort, false);
    if (start >= 0 && end >= 0 && start > end) {
      return { allowedEfforts: orderedSupported, invalidRange: true };
    }
    const customOnly = minRank < 0 && maxRank < 0;
    if (customOnly && start < 0 && end < 0) {
      const clampedToBoundary = minEffort ? orderedSupported.at(-1) : orderedSupported[0];
      return { allowedEfforts: [clampedToBoundary], clampedToBoundary, invalidRange: false };
    }
    // A known custom endpoint still limits a menu without standard levels.
    // A missing custom token cannot order a different backend's menu.
    if (customOnly || (start >= 0 && end >= 0)
      || ((start >= 0 || end >= 0) && orderedSupported.every(customBound))) {
      const slice = orderedSupported.slice(Math.max(0, start), end < 0 ? undefined : end + 1);
      const allowedEfforts = slice.filter((effort) => customBound(effort)
        || (gradientIndex(effort) >= min && gradientIndex(effort) <= max));
      return { allowedEfforts, invalidRange: false };
    }
  }

  let nearest;
  let distance = Infinity;
  const allowedEfforts = [];
  for (const effort of orderedSupported) {
    const rank = gradientIndex(effort);
    if (rank < 0) continue;
    const gap = Math.max(min - rank, rank - max, 0);
    if (!gap) allowedEfforts.push(effort);
    if (gap < distance) {
      nearest = effort;
      distance = gap;
    }
  }
  if (allowedEfforts.length) return { allowedEfforts, invalidRange: false };
  const clampedToBoundary = nearest ?? orderedSupported.at(-1);
  return { allowedEfforts: [clampedToBoundary], clampedToBoundary, invalidRange: false };
}

export function computeTierEfforts(availableEfforts, budgetProfile = 'balanced', options = {}) {
  const supported = uniqueEfforts(availableEfforts);
  const bounds = normalizeBounds(options);
  const { allowedEfforts, invalidRange, clampedToBoundary } = clampEfforts(supported, bounds);
  const explicit = invalidRange ? [] : Object.values(bounds);
  const allowUltra = budgetProfile === 'quality' || explicit.some((bound) => effortKey(bound) === 'ultra');
  const allowCustom = budgetProfile === 'quality' || supported.every(customBound) || explicit.some(customBound);
  const withinBudget = (effort) => customBound(effort) ? allowCustom : allowUltra || effortKey(effort) !== 'ultra';
  const menu = supported.filter(withinBudget);
  let allowed = allowedEfforts.filter(withinBudget);
  let clamped = clampedToBoundary !== undefined;
  if (!invalidRange && !allowed.length && menu.length) {
    const reclamped = clampEfforts(menu, bounds);
    allowed = reclamped.allowedEfforts;
    clamped = clamped || reclamped.clampedToBoundary !== undefined;
  }
  const result = { clamped, invalidRange };
  if (!allowed.length) return result;

  // Anchor against the full menu first. Recomputing a relative tier (quality's
  // second highest, for example) on a shortened menu would lower it twice.
  const standard = (efforts) => efforts.filter((effort) => !customBound(effort))
    .sort((a, b) => gradientIndex(a) - gradientIndex(b));
  const levels = standard(allowed);
  const pool = levels.length ? levels : allowed;
  const rank = levels.length ? gradientIndex : (effort) => supported.indexOf(effort);
  const tierEfforts = levels.length
    ? pickTierEfforts(standard(menu), budgetProfile)
    : pickByPosition(supported.filter(customBound), budgetProfile);
  for (const [tier, effort] of Object.entries(tierEfforts)) {
    const anchor = rank(effort);
    tierEfforts[tier] = pool.find((level) => rank(level) >= anchor) ?? pool.at(-1);
  }
  return { tierEfforts, ...result };
}

/**
 * Compute budget-adjusted default effort per capability tier (fast/standard/strong/frontier).
 * Default anchors before explicit overrides:
 * - economy:  fast->low, standard->low, strong->medium, frontier->high (no ultra)
 * - balanced: fast->low, standard->medium, strong->high, frontier->high-to-top (no ultra)
 * - quality:  fast->low (stays quick), standard->medium-to-high, strong->high-to-second-top, frontier->top (allows ultra)
 */
function pickTierEfforts(standardPool, budgetProfile) {
  const profile = ['economy', 'balanced', 'quality'].includes(budgetProfile) ? budgetProfile : 'balanced';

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
