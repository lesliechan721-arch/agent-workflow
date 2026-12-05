import { isDeepStrictEqual } from 'node:util';
import { computeTierEfforts } from './effort-policy.mjs';
import { effectiveModelEfforts, effortSupport, supportedDefaultEffort } from './presentation.mjs';

export const CAPABILITY_TIERS = Object.freeze(['fast', 'standard', 'strong', 'frontier']);
export const MODEL_ROUTING_SCOPES = Object.freeze(['auto', 'explicit-only', 'disabled']);
export const BUDGET_PROFILES = Object.freeze(['economy', 'balanced', 'quality']);
export const STANDARD_EFFORT_GRADIENT = Object.freeze([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

const AGY_ID_VARIANT_PATTERN = /^(?<base>.+)-(?<effort>minimal|low|medium|high|xhigh|max|ultra)$/iu;
const AGY_LABEL_VARIANT_PATTERN = /^(?<family>.+?)\s*\((Minimal|Low|Medium|High|XHigh|Max|Ultra)\)$/iu;
const AGY_ORCHESTRATOR_RULE = Object.freeze({
  id: 'gemini-pro-orchestrator*',
  routingScope: 'disabled',
  _builtin: true,
});

export function isWildcardPattern(id) {
  return typeof id === 'string' && id.includes('*');
}

export function patternSpecificity(pattern, orderIndex = 0) {
  const text = String(pattern);
  const exact = !isWildcardPattern(text);
  const segments = text.split('*').filter(Boolean);
  const literalChars = segments.reduce((sum, segment) => sum + segment.length, 0);
  return { exact, literalChars, literalSegments: segments.length, orderIndex };
}

export function compareSpecificity(a, b) {
  if (a.exact !== b.exact) return a.exact ? 1 : -1;
  if (a.literalChars !== b.literalChars) return a.literalChars - b.literalChars;
  if (a.literalSegments !== b.literalSegments) return a.literalSegments - b.literalSegments;
  return b.orderIndex - a.orderIndex;
}

export function matchModelPattern(pattern, modelId, orderIndex = 0) {
  if (typeof pattern !== 'string' || typeof modelId !== 'string' || !pattern.length) return null;
  if (!isWildcardPattern(pattern)) {
    return pattern.toLowerCase() === modelId.toLowerCase()
      ? patternSpecificity(pattern, orderIndex)
      : null;
  }
  const collapsed = pattern.replace(/\*+/gu, '*');
  const regexSource = `^${collapsed
    .replace(/[.+?^${}()|[\]\\]/gu, '\\$&')
    .replaceAll('*', '.*')}$`;
  return new RegExp(regexSource, 'iu').test(modelId)
    ? patternSpecificity(pattern, orderIndex)
    : null;
}

/**
 * Exact case-insensitive '*' glob intersection check via dynamic programming.
 */
export function patternsOverlap(patternA, patternB) {
  const a = String(patternA).toLowerCase();
  const b = String(patternB).toLowerCase();
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint8Array(n + 1));
  dp[m][n] = 1;
  for (let i = m; i >= 0; i -= 1) {
    for (let j = n; j >= 0; j -= 1) {
      if (i === m && j === n) continue;
      let ok = 0;
      if (i < m && a[i] === '*') {
        if (dp[i + 1][j] || (j < n && dp[i][j + 1])) ok = 1;
      }
      if (!ok && j < n && b[j] === '*') {
        if (dp[i][j + 1] || (i < m && dp[i + 1][j])) ok = 1;
      }
      if (!ok && i < m && j < n && a[i] !== '*' && b[j] !== '*') {
        if (a[i] === b[j] && dp[i + 1][j + 1]) ok = 1;
      }
      dp[i][j] = ok;
    }
  }
  return dp[0][0] === 1;
}

/**
 * Identify redline rules (disabled / explicit-only) and more-specific overlapping exceptions:
 * - In merge mode: disabled rules check more-specific auto AND explicit-only exceptions;
 *   explicit-only rules check more-specific auto exceptions.
 * - In override mode: retains all disabled rules (including wildcards!) and exact explicit-only rules;
 *   only exact non-disabled rules can serve as exceptions.
 * - Only rules with explicit routingScope (or exact entries in override/merge where appropriate) override a redline.
 */
export function findRedlineExceptions(models = [], { modelsPolicy = 'merge' } = {}) {
  const isOverride = modelsPolicy === 'override';
  const indexed = (Array.isArray(models) ? models : []).map((rule, index) => ({
    rule,
    id: rule.id,
    scope: rule.routingScope ?? 'auto',
    explicitScope: rule.routingScope,
    spec: patternSpecificity(rule.id, index),
  }));

  const redlines = indexed.filter((entry) =>
    entry.scope === 'disabled'
    || (entry.scope === 'explicit-only' && (!isOverride || !isWildcardPattern(entry.id))),
  );
  const candidates = indexed.filter((entry) =>
    entry.scope !== 'disabled'
    && (!isOverride || !isWildcardPattern(entry.id))
    && (entry.explicitScope === 'auto' || entry.explicitScope === 'explicit-only'),
  );

  return redlines.map((entry) => {
    const exceptions = candidates
      .filter((candidate) => {
        if (entry.scope === 'explicit-only' && candidate.explicitScope !== 'auto') return false;
        return patternsOverlap(entry.id, candidate.id) && compareSpecificity(candidate.spec, entry.spec) > 0;
      })
      .map((candidate) => ({ id: candidate.id, routingScope: candidate.explicitScope }));
    return { rule: entry.rule, exceptions };
  });
}

function effortSortIndex(effort) {
  const idx = STANDARD_EFFORT_GRADIENT.indexOf(String(effort).toLowerCase());
  return idx >= 0 ? idx : STANDARD_EFFORT_GRADIENT.length;
}

/**
 * Group Antigravity effort-suffixed models into families (preserving directory order).
 * Recognizes all 7 standard effort suffixes (minimal|low|medium|high|xhigh|max|ultra),
 * excludes orchestrator models, and only promotes groups with >= 2 variants to families.
 */
export function groupAntigravityFamilies(models = []) {
  const rawOrder = [];
  const familyBuckets = new Map();

  for (const model of Array.isArray(models) ? models : []) {
    if (!model || typeof model.id !== 'string') continue;
    const idMatch = AGY_ID_VARIANT_PATTERN.exec(model.id)?.groups;
    const hasDisplay = typeof model.displayName === 'string' && model.displayName.trim().length > 0;
    const labelMatch = hasDisplay ? AGY_LABEL_VARIANT_PATTERN.exec(model.displayName)?.groups : undefined;
    const matchesFamily = Boolean(
      idMatch
      && (!hasDisplay || labelMatch)
      && !/orchestrator/iu.test(`${idMatch.base} ${labelMatch?.family ?? ''}`),
    );
    if (!matchesFamily) {
      rawOrder.push({ kind: 'standalone', model });
      continue;
    }
    const baseKey = idMatch.base.toLowerCase();
    const effort = idMatch.effort.toLowerCase();
    const variant = { model, effort };
    if (familyBuckets.has(baseKey)) {
      const bucket = familyBuckets.get(baseKey);
      if (!bucket.variants.some((item) => item.effort === effort)) {
        bucket.variants.push(variant);
      }
    } else {
      const bucket = {
        kind: 'family',
        id: idMatch.base,
        base: idMatch.base,
        pattern: `${idMatch.base}-*`,
        title: labelMatch?.family?.trim() || idMatch.base,
        variants: [variant],
      };
      familyBuckets.set(baseKey, bucket);
      rawOrder.push(bucket);
    }
  }

  const families = [];
  const standalone = [];
  const entries = [];

  for (const item of rawOrder) {
    if (item.kind === 'standalone') {
      standalone.push(item.model);
      entries.push({ kind: 'standalone', model: item.model });
      continue;
    }
    item.variants.sort((a, b) => effortSortIndex(a.effort) - effortSortIndex(b.effort));
    if (item.variants.length < 2) {
      const only = item.variants[0].model;
      standalone.push(only);
      entries.push({ kind: 'standalone', model: only });
      continue;
    }
    const familyVariants = Object.fromEntries(item.variants.map((v) => [v.effort, v.model.id]));
    const family = {
      id: item.id,
      base: item.base,
      pattern: item.pattern,
      title: item.title,
      variants: item.variants,
      familyVariants,
    };
    families.push(family);
    entries.push({ kind: 'family', family });
  }

  return { families, standalone, entries };
}

/**
 * Pure single-model policy resolver (no dynamic catalog needed):
 * 1. Wildcard modelId ('*') -> invalidWildcard: true
 * 2. merge mode: case-insensitive match all exact & wildcard rules, overlay fields by specificity
 *    (exact > more literalChars > more literalSegments > earlier array index); omitted routingScope
 *    inherits lower-specificity rule or defaults to 'auto'.
 * 3. override mode: exact entry determines whitelisted; ALL exact & wildcard disabled rules still
 *    evaluated by specificity so disabled bans are never bypassed when switching to override.
 */
export function resolveModelPolicy(modelId, config = {}) {
  if (typeof modelId !== 'string' || !modelId.trim() || isWildcardPattern(modelId)) {
    return {
      invalidWildcard: true,
      whitelisted: false,
      routingScope: 'disabled',
      matchedRuleIds: [],
    };
  }

  const modelsPolicy = config?.modelsPolicy === 'override' ? 'override' : 'merge';
  const rules = Array.isArray(config?.models) ? config.models : [];

  if (modelsPolicy === 'override') {
    let exactMatch = null;
    const participating = [];

    for (let index = 0; index < rules.length; index += 1) {
      const rule = rules[index];
      if (!rule || typeof rule.id !== 'string') continue;
      const spec = matchModelPattern(rule.id, modelId, index);
      if (!spec) continue;
      if (spec.exact) {
        if (!exactMatch || compareSpecificity(spec, exactMatch.spec) > 0) {
          exactMatch = { rule, spec };
        }
        participating.push({ rule, spec });
      } else if (rule.routingScope === 'disabled') {
        participating.push({ rule, spec });
      }
    }

    participating.sort((a, b) => compareSpecificity(a.spec, b.spec));

    let routingScope;
    let tiers;
    let efforts;
    let defaultEffort;
    let description;

    for (const { rule } of participating) {
      const exact = !isWildcardPattern(rule.id);
      if (rule.routingScope !== undefined) routingScope = rule.routingScope;
      else if (exact && routingScope === undefined) routingScope = 'auto';
      if (exact) {
        if (Array.isArray(rule.tiers) && rule.tiers.length > 0) tiers = [...rule.tiers];
        if (Array.isArray(rule.efforts)) efforts = [...rule.efforts];
        if (rule.defaultEffort !== undefined) defaultEffort = rule.defaultEffort;
        if (rule.description !== undefined) description = rule.description;
      }
    }

    const effectiveScope = routingScope ?? 'auto';
    const whitelisted = Boolean(exactMatch) && effectiveScope !== 'disabled';

    return {
      whitelisted,
      routingScope: effectiveScope,
      ...(tiers !== undefined ? { tiers } : {}),
      ...(efforts !== undefined ? { efforts } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      ...(description !== undefined ? { description } : {}),
      matchedRuleIds: [...participating].reverse().map(({ rule }) => rule.id),
    };
  }

  // merge mode
  const matched = [];
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (!rule || typeof rule.id !== 'string') continue;
    const spec = matchModelPattern(rule.id, modelId, index);
    if (spec) matched.push({ rule, spec });
  }
  matched.sort((a, b) => compareSpecificity(a.spec, b.spec));

  let routingScope;
  let tiers;
  let efforts;
  let defaultEffort;
  let description;

  for (const { rule } of matched) {
    if (rule.routingScope !== undefined) routingScope = rule.routingScope;
    if (Array.isArray(rule.tiers) && rule.tiers.length > 0) tiers = [...rule.tiers];
    if (Array.isArray(rule.efforts)) efforts = [...rule.efforts];
    if (rule.defaultEffort !== undefined) defaultEffort = rule.defaultEffort;
    if (rule.description !== undefined) description = rule.description;
  }

  const effectiveScope = routingScope ?? 'auto';
  return {
    whitelisted: effectiveScope !== 'disabled',
    routingScope: effectiveScope,
    ...(tiers !== undefined ? { tiers } : {}),
    ...(efforts !== undefined ? { efforts } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(description !== undefined ? { description } : {}),
    matchedRuleIds: [...matched].reverse().map(({ rule }) => rule.id),
  };
}

function mergeFamilyTiers(variants) {
  const collected = [];
  const seen = new Set();
  for (const { model } of variants) {
    if (!Array.isArray(model.tiers)) continue;
    for (const tier of model.tiers) {
      if (!seen.has(tier)) {
        seen.add(tier);
        collected.push(tier);
      }
    }
  }
  return collected.length > 0 ? CAPABILITY_TIERS.filter((tier) => seen.has(tier)) : undefined;
}

/**
 * Enumerate the effective model directory for an executor:
 * - merge: dynamic base + resolveModelPolicy overlay + exact configured additions (wildcards never emitted as models)
 * - override: exact configured entries only (wildcards ignored with warning; empty whitelist returns empty + warning)
 * - Antigravity probe defaults filter gemini-pro-orchestrator* unless overridden by a more-specific auto rule
 * - Attaches effortSupport, tierEfforts, and Antigravity families + tierVariants based on budgetProfile.
 */
export function buildEffectiveCatalog({
  adapter = 'plugin',
  modelsPolicy = 'merge',
  configuredModels = [],
  dynamicModels = [],
  supportedEfforts,
  budgetProfile = 'balanced',
} = {}) {
  const isOverride = modelsPolicy === 'override';
  const rules = Array.isArray(configuredModels) ? configuredModels : [];
  const dynamic = isOverride || !Array.isArray(dynamicModels) ? [] : dynamicModels;
  const diagnostics = [];
  const ruleDiagnostics = [];

  let wildcardDefaultWarned = false;
  let overrideWildcardWarned = false;
  let multipleDefaultsWarned = false;
  let configuredDefaultId;

  for (const rule of rules) {
    if (!rule || typeof rule.id !== 'string') continue;
    if (isWildcardPattern(rule.id)) {
      if (rule.default === true && !wildcardDefaultWarned) {
        wildcardDefaultWarned = true;
        ruleDiagnostics.push({
          code: 'introspectionWildcardDefaultUnsupported',
          severity: 'warning',
          message: 'A wildcard model pattern cannot be marked default and was ignored.',
        });
      }
      if (isOverride && !overrideWildcardWarned) {
        overrideWildcardWarned = true;
        ruleDiagnostics.push({
          code: 'introspectionOverrideWildcardIgnored',
          severity: 'warning',
          message: 'Wildcard model rules are excluded from override whitelist enumeration (disabled rules remain enforced at start).',
        });
      }
      continue;
    }
    if (rule.default === true) {
      if (configuredDefaultId === undefined) {
        configuredDefaultId = rule.id;
      } else if (!multipleDefaultsWarned) {
        multipleDefaultsWarned = true;
        ruleDiagnostics.push({
          code: 'introspectionMultipleDefaultModels',
          severity: 'warning',
          message: 'Multiple configured models are marked default; keeping the first configured default model.',
        });
      }
    }
  }

  const effectiveRules = !isOverride && adapter === 'antigravity'
    ? [...rules, AGY_ORCHESTRATOR_RULE]
    : rules;
  const policyConfig = { modelsPolicy, models: effectiveRules };

  const allModels = new Map();
  const seenLower = new Map();
  let merged = false;

  // 1. Dynamic base (merge mode only)
  for (const rawModel of dynamic) {
    if (!rawModel || typeof rawModel.id !== 'string') continue;
    const policy = resolveModelPolicy(rawModel.id, policyConfig);
    if (policy.routingScope === 'disabled') {
      if (!policy.matchedRuleIds.every((id) => id === AGY_ORCHESTRATOR_RULE.id)) {
        merged = true;
      }
      continue;
    }
    const baseModel = { ...rawModel };
    const candidateEfforts = Array.isArray(policy.efforts) ? policy.efforts : baseModel.efforts;
    const allowedEfforts = effectiveModelEfforts(
      candidateEfforts !== undefined ? { efforts: candidateEfforts } : baseModel,
      supportedEfforts,
    );
    let nextDefaultEffort = supportedDefaultEffort(baseModel.defaultEffort, allowedEfforts);
    if (policy.defaultEffort !== undefined) {
      if (supportedDefaultEffort(policy.defaultEffort, allowedEfforts)) {
        nextDefaultEffort = policy.defaultEffort;
      } else {
        diagnostics.push({
          code: 'introspectionDefaultEffortUnsupported',
          severity: 'warning',
          message: 'A configured defaultEffort is not in the effective model efforts and was ignored.',
        });
      }
    }
    const overlaid = {
      ...baseModel,
      ...(policy.description !== undefined ? { description: policy.description } : {}),
      ...(policy.tiers !== undefined ? { tiers: policy.tiers } : {}),
      ...(Array.isArray(policy.efforts) ? { efforts: policy.efforts } : {}),
      ...(policy.routingScope === 'explicit-only' ? { routingScope: 'explicit-only' } : {}),
    };
    if (nextDefaultEffort !== undefined) overlaid.defaultEffort = nextDefaultEffort;
    else delete overlaid.defaultEffort;
    if (!isDeepStrictEqual(baseModel, overlaid)) {
      merged = true;
    }
    allModels.set(overlaid.id, overlaid);
    seenLower.set(overlaid.id.toLowerCase(), overlaid.id);
  }

  // 2. Exact configured entries (additions in merge mode; entire catalog in override mode)
  for (const rule of rules) {
    if (!rule || typeof rule.id !== 'string' || isWildcardPattern(rule.id)) continue;
    if (seenLower.has(rule.id.toLowerCase())) continue;
    const policy = resolveModelPolicy(rule.id, policyConfig);
    if (policy.routingScope === 'disabled') continue;
    const allowedEfforts = effectiveModelEfforts(
      Array.isArray(policy.efforts) ? { efforts: policy.efforts } : undefined,
      supportedEfforts,
    );
    let nextDefaultEffort;
    if (policy.defaultEffort !== undefined) {
      if (supportedDefaultEffort(policy.defaultEffort, allowedEfforts)) {
        nextDefaultEffort = policy.defaultEffort;
      } else {
        diagnostics.push({
          code: 'introspectionDefaultEffortUnsupported',
          severity: 'warning',
          message: 'A configured defaultEffort is not in the effective model efforts and was ignored.',
        });
      }
    }
    const entry = {
      id: rule.id,
      origin: 'configured',
      ...(policy.routingScope === 'explicit-only' ? { routingScope: 'explicit-only' } : {}),
      ...(policy.description !== undefined ? { description: policy.description } : {}),
      ...(policy.tiers !== undefined ? { tiers: policy.tiers } : {}),
      ...(Array.isArray(policy.efforts) ? { efforts: policy.efforts } : {}),
      ...(nextDefaultEffort !== undefined ? { defaultEffort: nextDefaultEffort } : {}),
    };
    allModels.set(entry.id, entry);
    seenLower.set(entry.id.toLowerCase(), entry.id);
    if (!isOverride) merged = true;
  }

  // 3. Compute effortSupport & tierEfforts, determine defaultModel
  let defaultModelId = configuredDefaultId
    ? seenLower.get(configuredDefaultId.toLowerCase())
    : [...allModels.values()].find((m) => m.isDefault)?.id;

  if (configuredDefaultId !== undefined) {
    const dynamicDefault = dynamic.find((m) => m.isDefault)?.id;
    if (dynamicDefault !== defaultModelId) merged = true;
  }

  const autoModels = [];
  const explicitOnlyModels = [];

  for (const model of allModels.values()) {
    const effectiveEfforts = effectiveModelEfforts(model, supportedEfforts);
    model.effortSupport = effortSupport(effectiveEfforts);
    if (!supportedDefaultEffort(model.defaultEffort, effectiveEfforts)) {
      delete model.defaultEffort;
    }
    if (model.effortSupport === 'separate') {
      const tierEfforts = computeTierEfforts(effectiveEfforts, budgetProfile, {
        adapter,
        defaultEffort: model.defaultEffort,
      });
      if (tierEfforts) model.tierEfforts = tierEfforts;
    } else {
      delete model.tierEfforts;
    }
    if (model.routingScope === 'explicit-only') {
      delete model.isDefault;
      explicitOnlyModels.push(model);
    } else {
      if (model.id === defaultModelId) model.isDefault = true;
      else delete model.isDefault;
      autoModels.push(model);
    }
  }

  // Only keep defaultModel if it survived in autoModels
  if (defaultModelId !== undefined && !autoModels.some((m) => m.id === defaultModelId)) {
    defaultModelId = undefined;
  }

  if (isOverride && autoModels.length === 0 && explicitOnlyModels.length === 0) {
    ruleDiagnostics.push({
      code: 'introspectionOverrideWhitelistEmpty',
      severity: 'warning',
      message: 'The override whitelist has no enabled exact models; dynamic probing was skipped.',
    });
  }
  diagnostics.push(...ruleDiagnostics);

  // Collect wildcard explicit-only rules (merge mode only)
  const explicitOnlyRules = isOverride
    ? []
    : rules
      .filter((rule) => rule && isWildcardPattern(rule.id) && rule.routingScope === 'explicit-only')
      .map((rule) => rule.id);

  // Antigravity family aggregation on autoModels (and separately if needed)
  let families = [];
  let standalone = autoModels;
  let entries = autoModels.map((model) => ({ kind: 'standalone', model }));
  if (adapter === 'antigravity') {
    const grouped = groupAntigravityFamilies(autoModels);
    families = grouped.families.map((family) => {
      const variantLevels = family.variants.map((variant) => variant.effort);
      const tierEfforts = computeTierEfforts(variantLevels, budgetProfile, { adapter });
      const tierVariants = tierEfforts
        ? Object.fromEntries(CAPABILITY_TIERS.map((tier) => [tier, family.familyVariants[tierEfforts[tier]]]))
        : undefined;
      const tiers = mergeFamilyTiers(family.variants);
      const isDefault = family.variants.some((variant) => variant.model.isDefault);
      return {
        ...family,
        ...(tiers ? { tiers } : {}),
        ...(tierVariants ? { tierVariants } : {}),
        ...(isDefault ? { isDefault: true } : {}),
      };
    });
    standalone = grouped.standalone;
    const familyById = new Map(families.map((family) => [family.id, family]));
    entries = grouped.entries.map((entry) =>
      entry.kind === 'family' ? { kind: 'family', family: familyById.get(entry.family.id) } : entry,
    );
  }

  return {
    autoModels,
    explicitOnlyModels,
    explicitOnlyRules,
    families,
    standalone,
    entries,
    defaultModel: defaultModelId,
    merged,
    diagnostics,
  };
}
