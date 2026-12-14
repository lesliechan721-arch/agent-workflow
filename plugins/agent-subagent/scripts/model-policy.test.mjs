import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEffectiveCatalog,
  CAPABILITY_TIERS,
  findRedlineExceptions,
  groupAntigravityFamilies,
  isLegacyModelDescription,
  isWildcardPattern,
  matchModelPattern,
  patternsOverlap,
  resolveChannelModelPolicy,
  resolveModelProfile,
} from '../commands/scripts/introspection/model-policy.mjs';
import {
  clampEfforts,
  computeTierEfforts,
  mergeEffortBounds,
  validateEffortBounds,
} from '../commands/scripts/introspection/effort-policy.mjs';

test('patternsOverlap accurately decides case-insensitive wildcard intersections', () => {
  assert.equal(patternsOverlap('claude-*', 'claude-sonnet-4'), true);
  assert.equal(patternsOverlap('claude-*', 'CLAUDE-OPUS-4-6'), true);
  assert.equal(patternsOverlap('claude-*', 'gemini-*'), false);
  assert.equal(patternsOverlap('*-high', 'gemini-4-*'), true);
  assert.equal(patternsOverlap('a*b*c', 'a*x*c'), true);
  assert.equal(patternsOverlap('a*b', 'a*c'), false);
  assert.equal(patternsOverlap('gemini-pro-orchestrator*', 'gemini-pro-orchestrator'), true);
  assert.equal(patternsOverlap('gemini-pro-orchestrator*', 'gemini-4-carbon-high'), false);
});

test('resolveChannelModelPolicy separates wildcards, overlays merge specificity, and enforces disabled in override mode', () => {
  assert.equal(isWildcardPattern('gemini-4-carbon-*'), true);
  assert.equal(isWildcardPattern('gemini-4-carbon-high'), false);

  const wildcardCheck = resolveChannelModelPolicy('gemini-4-carbon-*', { modelsPolicy: 'merge', models: [] });
  assert.equal(wildcardCheck.invalidWildcard, true);
  assert.equal(wildcardCheck.routingScope, 'disabled');

  // Merge mode: exact > more literal chars > more literal segments > earlier order
  const mergeConfig = {
    modelsPolicy: 'merge',
    models: [
      { id: 'claude-*', routingScope: 'explicit-only', reason: 'low quota', efforts: ['low'] },
      { id: 'claude-sonnet-*', routingScope: 'auto', efforts: ['high'] },
      { id: 'claude-sonnet-4-legacy', routingScope: 'disabled', reason: 'retired' },
      { id: 'claude-opus-4-6', tiers: ['frontier'] }, // omitted routingScope inherits explicit-only from claude-*
    ],
  };
  const opus = resolveChannelModelPolicy('claude-opus-4-6', mergeConfig);
  assert.deepEqual(opus, {
    whitelisted: true, routingScope: 'explicit-only', reason: 'low quota', efforts: ['low'],
    matchedRuleIds: ['claude-opus-4-6', 'claude-*'], exactMatch: true,
  });

  const sonnet = resolveChannelModelPolicy('CLAUDE-SONNET-4', mergeConfig);
  assert.equal(sonnet.routingScope, 'auto');
  assert.equal(sonnet.exactMatch, false);
  assert.deepEqual(sonnet.efforts, ['high']);
  assert.equal(sonnet.reason, 'low quota');

  const retired = resolveChannelModelPolicy('claude-sonnet-4-legacy', mergeConfig);
  assert.equal(retired.routingScope, 'disabled');
  assert.equal(retired.whitelisted, false);
  assert.equal(retired.reason, 'retired');

  // Override mode: exact whitelist + wildcard disabled still strictly enforced
  const overrideConfig = {
    modelsPolicy: 'override',
    models: [
      { id: 'gemini-4-carbon-high', routingScope: 'auto' },
      { id: 'claude-opus-4-6', routingScope: 'explicit-only' },
      { id: 'gemini-pro-orchestrator*', routingScope: 'disabled' },
      { id: 'gemini-pro-orchestrator-safe', routingScope: 'auto' },
      { id: 'gemini-pro-orchestrator-v2', efforts: ['low'] },
      { id: 'gpt-5-*', routingScope: 'auto' }, // wildcard auto ignored in override
    ],
  };
  assert.equal(resolveChannelModelPolicy('gemini-4-carbon-high', overrideConfig).whitelisted, true);
  assert.equal(resolveChannelModelPolicy('gemini-4-carbon-high', overrideConfig).routingScope, 'auto');
  assert.equal(resolveChannelModelPolicy('gemini-pro-orchestrator', overrideConfig).routingScope, 'disabled');
  assert.equal(resolveChannelModelPolicy('gemini-pro-orchestrator-v2', overrideConfig).routingScope, 'disabled');
  assert.equal(resolveChannelModelPolicy('gemini-pro-orchestrator-safe', overrideConfig).routingScope, 'auto');
  assert.equal(resolveChannelModelPolicy('gemini-pro-orchestrator-safe', overrideConfig).whitelisted, true);
  // Unlisted non-disabled model is not whitelisted for auto enumeration, but start allows explicit naming
  const unlisted = resolveChannelModelPolicy('gpt-5-mini', overrideConfig);
  assert.equal(unlisted.whitelisted, false);
  assert.deepEqual(unlisted.matchedRuleIds, []);
  assert.equal(unlisted.routingScope, 'auto');

  assert.ok(matchModelPattern('a*b', 'AXB'));
  assert.equal(matchModelPattern('a*b', 'AXC'), null);
});

test('findRedlineExceptions surfaces auto and explicit-only exceptions under disabled and auto exceptions under explicit-only', () => {
  const mergeModels = [
    { id: 'claude-*', routingScope: 'disabled', reason: 'blocked' },
    { id: 'claude-opus-*', routingScope: 'explicit-only' },
    { id: 'claude-sonnet-4', routingScope: 'auto' },
    { id: 'gpt-5.6-*', routingScope: 'explicit-only' },
    { id: 'gpt-5.6-fast', routingScope: 'auto' },
    { id: 'gpt-5.6-note', reason: 'note' }, // omitted routingScope does NOT override redline
  ];
  const mergeRedlines = findRedlineExceptions(mergeModels, { modelsPolicy: 'merge' });
  const claudeDisabled = mergeRedlines.find(({ rule }) => rule.id === 'claude-*');
  assert.deepEqual(claudeDisabled.exceptions, [
    { id: 'claude-opus-*', routingScope: 'explicit-only' },
    { id: 'claude-sonnet-4', routingScope: 'auto' },
  ]);
  const gptExplicit = mergeRedlines.find(({ rule }) => rule.id === 'gpt-5.6-*');
  assert.deepEqual(gptExplicit.exceptions, [{ id: 'gpt-5.6-fast', routingScope: 'auto' }]);

  const overrideModels = [
    { id: 'gemini-pro-orchestrator*', routingScope: 'disabled' },
    { id: 'claude-*', routingScope: 'explicit-only' }, // wildcard explicit-only omitted in override
    { id: 'claude-opus-4-6', routingScope: 'explicit-only' },
    { id: 'gemini-pro-orchestrator-v2', routingScope: 'auto' },
  ];
  const overrideRedlines = findRedlineExceptions(overrideModels, { modelsPolicy: 'override' });
  assert.deepEqual(overrideRedlines.map(({ rule }) => rule.id), ['gemini-pro-orchestrator*', 'claude-opus-4-6']);
  assert.deepEqual(overrideRedlines[0].exceptions, [{ id: 'gemini-pro-orchestrator-v2', routingScope: 'auto' }]);
});

test('groupAntigravityFamilies recognizes all 7 effort tiers, excludes orchestrator, and keeps singletons standalone', () => {
  const models = [
    { id: 'gemini-pro-orchestrator-high', displayName: 'Gemini Pro Orchestrator (High)', efforts: [] },
    { id: 'gemini-pro-orchestrator-low', displayName: 'Gemini Pro Orchestrator (Low)', efforts: [] },
    { id: 'gemini-4-carbon-ultra', displayName: 'Gemini 4 Carbon (Ultra)', efforts: [] },
    { id: 'gemini-4-carbon-minimal', displayName: 'Gemini 4 Carbon (Minimal)', efforts: [] },
    { id: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)', efforts: [] },
    { id: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)', efforts: [] },
    { id: 'gemini-4-solo-high', displayName: 'Gemini 4 Solo (High)', efforts: [] },
    { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', efforts: [] },
  ];
  const { families, standalone } = groupAntigravityFamilies(models);
  assert.equal(families.length, 1);
  assert.equal(families[0].pattern, 'gemini-4-carbon-*');
  assert.deepEqual(families[0].variants.map((v) => v.effort), ['minimal', 'low', 'high', 'ultra']);
  assert.deepEqual(standalone.map((m) => m.id), [
    'gemini-pro-orchestrator-high',
    'gemini-pro-orchestrator-low',
    'gemini-4-solo-high',
    'claude-sonnet-4',
  ]);
});

test('buildEffectiveCatalog filters wildcards/disabled/explicit-only, warns on override empty or wildcard default, and computes AGY tierVariants', () => {
  // Override empty whitelist
  const emptyOverride = buildEffectiveCatalog({
    adapter: 'codex',
    modelsPolicy: 'override',
    channelModels: [{ id: 'gemini-pro-orchestrator*', routingScope: 'disabled', default: true }],
    dynamicModels: [{ id: 'gpt-6-sol', efforts: ['low', 'high'] }],
    budgetProfile: 'balanced',
  });
  assert.deepEqual(emptyOverride.autoModels, []);
  assert.deepEqual(emptyOverride.explicitOnlyModels, []);
  assert.deepEqual(emptyOverride.diagnostics.map((d) => d.code), [
    'introspectionWildcardDefaultUnsupported',
    'introspectionOverrideWildcardIgnored',
    'introspectionOverrideWhitelistEmpty',
  ]);

  // Antigravity merge default filters orchestrator, aggregates families, computes tierVariants
  const agy = buildEffectiveCatalog({
    adapter: 'antigravity',
    modelsPolicy: 'merge',
    channelModels: [
      { id: 'claude-*', routingScope: 'explicit-only' },
      { id: 'gemini-4-carbon-*', routingScope: 'auto' },
    ],
    modelProfiles: [{ id: 'gemini-4-carbon-*', tiers: ['frontier'] }],
    dynamicModels: [
      { id: 'gemini-pro-orchestrator', displayName: 'Gemini Pro Orchestrator', efforts: [] },
      { id: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)', efforts: [] },
      { id: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)', efforts: [] },
      { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', efforts: [] },
    ],
    budgetProfile: 'balanced',
  });
  assert.deepEqual(agy.autoModels.map((m) => m.id), ['gemini-4-carbon-low', 'gemini-4-carbon-high']);
  assert.deepEqual(agy.explicitOnlyModels.map((m) => m.id), ['claude-sonnet-4']);
  assert.deepEqual(agy.explicitOnlyRules, ['claude-*']);
  assert.equal(agy.families.length, 1);
  assert.deepEqual(agy.families[0].tiers, ['frontier']);
  assert.deepEqual(agy.families[0].tierVariants, {
    fast: 'gemini-4-carbon-low',
    standard: 'gemini-4-carbon-low',
    strong: 'gemini-4-carbon-high',
    frontier: 'gemini-4-carbon-high',
  });
});

test('balanced raises the fast baseline to a model floor while leaving higher tiers intact', () => {
  const result = computeTierEfforts(['high', 'low', 'medium', 'xhigh'], 'balanced', { minEffort: 'medium' });
  assert.deepEqual(result, {
    tierEfforts: { fast: 'medium', standard: 'medium', strong: 'high', frontier: 'xhigh' },
    clamped: false,
    invalidRange: false,
  });
});

test('computeTierEfforts obeys economy, balanced, and quality anchors without auto-enabling ultra outside quality', () => {
  const full = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  assert.deepEqual(computeTierEfforts(full, 'economy').tierEfforts, {
    fast: 'low', standard: 'low', strong: 'medium', frontier: 'high',
  });
  assert.deepEqual(computeTierEfforts(full, 'balanced').tierEfforts, {
    fast: 'low', standard: 'medium', strong: 'high', frontier: 'xhigh',
  });
  assert.deepEqual(computeTierEfforts(full, 'quality').tierEfforts, {
    fast: 'low', standard: 'high', strong: 'max', frontier: 'ultra',
  });

  const codex4 = ['low', 'medium', 'high', 'xhigh'];
  assert.deepEqual(computeTierEfforts(codex4, 'economy').tierEfforts, {
    fast: 'low', standard: 'low', strong: 'medium', frontier: 'high',
  });
  assert.deepEqual(computeTierEfforts(codex4, 'balanced').tierEfforts, {
    fast: 'low', standard: 'medium', strong: 'high', frontier: 'xhigh',
  });
  assert.deepEqual(computeTierEfforts(codex4, 'quality').tierEfforts, {
    fast: 'low', standard: 'high', strong: 'high', frontier: 'xhigh',
  });

  assert.equal(computeTierEfforts([], 'balanced').tierEfforts, undefined);
  assert.equal(computeTierEfforts(undefined, 'balanced').tierEfforts, undefined);
  assert.deepEqual(Object.keys(computeTierEfforts(['custom-a', 'custom-b', 'custom-c'], 'quality').tierEfforts), [...CAPABILITY_TIERS]);

  // Non-gradient efforts (such as Codex "none" or custom labels) must not invert quality frontier/strong
  assert.deepEqual(computeTierEfforts(['none', 'low', 'medium', 'high', 'xhigh'], 'quality').tierEfforts, {
    fast: 'low', standard: 'high', strong: 'high', frontier: 'xhigh',
  });
  assert.deepEqual(computeTierEfforts(['low', 'medium', 'high', 'xhigh', 'turbo'], 'quality').tierEfforts, {
    fast: 'low', standard: 'high', strong: 'high', frontier: 'xhigh',
  });
  assert.deepEqual(computeTierEfforts(['ultra'], 'quality').tierEfforts, {
    fast: 'ultra', standard: 'ultra', strong: 'ultra', frontier: 'ultra',
  });
});

test('override mode does not leak disabled wildcard metadata onto exact auto exceptions', () => {
  const res = resolveChannelModelPolicy('gemini-pro-orchestrator-safe', {
    modelsPolicy: 'override',
    models: [
      { id: 'gemini-pro-orchestrator*', routingScope: 'disabled', reason: 'banned orchestrator', efforts: [] },
      { id: 'gemini-pro-orchestrator-safe', routingScope: 'auto' },
    ],
  });
  assert.equal(res.whitelisted, true);
  assert.equal(res.routingScope, 'auto');
  assert.equal(res.reason, undefined);
  assert.equal(res.efforts, undefined);
});

test('inverted standard bounds fall back to all supported efforts and flag the range', () => {
  const supported = ['minimal', 'medium', 'high', 'xhigh'];
  const inverted = { minEffort: 'max', maxEffort: 'xhigh' };
  assert.equal(validateEffortBounds(inverted).valid, false);
  assert.deepEqual(validateEffortBounds(), { valid: true, bounds: {} });
  assert.deepEqual(clampEfforts(supported, inverted), { allowedEfforts: supported, invalidRange: true });
  assert.deepEqual(computeTierEfforts(supported, 'balanced', inverted), {
    tierEfforts: { fast: 'minimal', standard: 'medium', strong: 'high', frontier: 'xhigh' },
    invalidRange: true,
    clamped: false,
  });
});

test('entry overrides collapse only a crossed inherited side', () => {
  const profile = { minEffort: 'medium', maxEffort: 'high' };
  const merge = (entry) => mergeEffortBounds(profile, entry);
  assert.deepEqual(merge({ maxEffort: 'low' }), { minEffort: 'low', maxEffort: 'low' });
  assert.deepEqual(merge({ minEffort: 'xhigh' }), { minEffort: 'xhigh', maxEffort: 'xhigh' });
  assert.deepEqual(merge({ maxEffort: 'max' }), { minEffort: 'medium', maxEffort: 'max' });
  assert.deepEqual(merge({ minEffort: 'high', maxEffort: 'low' }), { minEffort: 'high', maxEffort: 'low' });
  assert.deepEqual(merge({ minEffort: 'persistent' }), { minEffort: 'persistent', maxEffort: 'high' });
});

test('disjoint bounds select the closest supported boundary, including gaps within a gradient', () => {
  const supported = ['low', 'medium', 'high'];
  assert.deepEqual(clampEfforts(supported, { minEffort: 'xhigh' }), {
    allowedEfforts: ['high'], clampedToBoundary: 'high', invalidRange: false,
  });
  assert.deepEqual(clampEfforts(supported, { maxEffort: 'minimal' }), {
    allowedEfforts: ['low'], clampedToBoundary: 'low', invalidRange: false,
  });
  assert.deepEqual(computeTierEfforts(['ultra', 'high', 'minimal'], 'balanced', {
    minEffort: 'medium', maxEffort: 'medium',
  }), {
    tierEfforts: { fast: 'high', standard: 'high', strong: 'high', frontier: 'high' },
    clamped: true, invalidRange: false,
  });
  assert.deepEqual(clampEfforts([], { minEffort: 'high' }), { allowedEfforts: [], invalidRange: false });
});

test('custom effort bounds use backend order and can lock a single supported token', () => {
  const supported = ['low', 'persistent', 'adaptive', 'high'];
  const mixed = { minEffort: 'persistent', maxEffort: 'high' };
  assert.deepEqual(validateEffortBounds(mixed), { valid: true, bounds: mixed });
  assert.deepEqual(clampEfforts(supported, mixed), {
    allowedEfforts: ['persistent', 'adaptive', 'high'], invalidRange: false,
  });
  assert.deepEqual(computeTierEfforts(supported, 'balanced', {
    minEffort: 'persistent', maxEffort: 'persistent',
  }), {
    tierEfforts: { fast: 'persistent', standard: 'persistent', strong: 'persistent', frontier: 'persistent' },
    invalidRange: false, clamped: false,
  });
  assert.deepEqual(computeTierEfforts(supported, 'quality', mixed).tierEfforts, {
    fast: 'high', standard: 'high', strong: 'high', frontier: 'high',
  });
});

test('lower budgets guard ultra while honoring explicit bounds and custom-only menus', () => {
  for (const budget of ['economy', 'balanced']) {
    for (const menu of [['low', 'ultra'], ['ULTRA', 'low']]) {
      const missing = computeTierEfforts(menu, budget, { minEffort: 'absent', maxEffort: 'absent' });
      assert.equal(missing.clamped, true);
      assert.deepEqual(Object.values(missing.tierEfforts), Array(4).fill('low'));
    }
    assert.deepEqual(Object.values(computeTierEfforts(['low', 'persistent', 'ultra'], budget,
      { minEffort: 'persistent' }).tierEfforts), Array(4).fill('persistent'));
    assert.deepEqual(computeTierEfforts(['ultra'], budget), { clamped: false, invalidRange: false });
    assert.deepEqual(Object.values(computeTierEfforts(['low', 'persistent', 'ultra'], budget).tierEfforts), Array(4).fill('low'));
    for (const effort of ['persistent', 'ultra']) {
      assert.deepEqual(Object.values(computeTierEfforts(['low', effort], budget, { minEffort: effort }).tierEfforts), Array(4).fill(effort));
      assert.deepEqual(computeTierEfforts([effort], budget, { maxEffort: effort }).tierEfforts, {
        fast: effort, standard: effort, strong: effort, frontier: effort,
      });
    }
  }
  assert.equal(computeTierEfforts(['quick', 'persistent'], 'quality').tierEfforts.frontier, 'persistent');
  assert.deepEqual(computeTierEfforts(['low', 'medium', 'high', 'ultra'], 'balanced', { minEffort: 'low', maxEffort: 'ultra' }).tierEfforts,
    { fast: 'low', standard: 'medium', strong: 'high', frontier: 'high' });
});

test('position-based tiers stay ordered on custom menus, including two-level quality', () => {
  for (const budget of ['economy', 'balanced', 'quality']) {
    for (const size of [1, 2, 3, 4, 5, 16, 128]) {
      const efforts = Array.from({ length: size }, (_, i) => 'custom' + i);
      const { tierEfforts } = computeTierEfforts(efforts, budget);
      const indices = CAPABILITY_TIERS.map((tier) => efforts.indexOf(tierEfforts[tier]));
      assert.equal(indices[0], 0);
      assert.equal(indices[3], size - 1);
      assert.deepEqual(indices, indices.toSorted((a, b) => a - b));
    }
  }
  assert.deepEqual(computeTierEfforts(['quick', 'deep'], 'balanced', { minEffort: 'quick', maxEffort: 'deep' }).tierEfforts,
    { fast: 'quick', standard: 'quick', strong: 'deep', frontier: 'deep' });
});

test('mixed bounds slice in backend order but clamp standard anchors by gradient', () => {
  const custom = ['quick', 'steady', 'deep'];
  assert.deepEqual(clampEfforts(custom, { minEffort: 'minimal', maxEffort: 'quick' }).allowedEfforts, ['quick']);
  assert.deepEqual(clampEfforts(custom, { minEffort: 'steady', maxEffort: 'max' }).allowedEfforts, ['steady', 'deep']);
  const unsorted = ['high', 'low', 'medium', 'turbo'];
  const bounds = { minEffort: 'low', maxEffort: 'turbo' };
  assert.deepEqual(clampEfforts(unsorted, bounds).allowedEfforts, ['low', 'medium', 'turbo']);
  for (const budget of ['balanced', 'quality']) {
    assert.deepEqual(computeTierEfforts(unsorted, budget, bounds).tierEfforts,
      { fast: 'low', standard: 'medium', strong: 'medium', frontier: 'medium' });
  }
  const supported = ['low', 'medium', 'high', 'persistent'];
  assert.deepEqual(clampEfforts(supported, { minEffort: 'minimal', maxEffort: 'persistent' }),
    { allowedEfforts: supported, invalidRange: false });
  assert.deepEqual(clampEfforts(supported, { minEffort: 'persistent', maxEffort: 'low' }),
    { allowedEfforts: supported, invalidRange: true });
  const standard = supported.slice(0, 3);
  assert.deepEqual(clampEfforts(standard, { minEffort: 'low', maxEffort: 'persistent' }),
    { allowedEfforts: standard, invalidRange: false });
  assert.deepEqual(clampEfforts(standard, { minEffort: 'persistent', maxEffort: 'xhigh' }),
    { allowedEfforts: standard, invalidRange: false });
  assert.deepEqual(clampEfforts(standard, { minEffort: 'xhigh', maxEffort: 'persistent' }),
    { allowedEfforts: ['high'], clampedToBoundary: 'high', invalidRange: false });
  assert.deepEqual(clampEfforts(['high', 'medium', 'low'], { minEffort: 'medium', maxEffort: 'persistent' }).allowedEfforts,
    ['high', 'medium']);
  assert.deepEqual(clampEfforts(['medium', 'low', 'turbo'], { minEffort: 'medium', maxEffort: 'turbo' }).allowedEfforts,
    ['medium', 'turbo']);
});

test('custom locks preserve exact backend spelling and standard locks ignore case', () => {
  for (const [efforts, lock, expected, clamped] of [
    [['rapid', 'RAPID'], 'RAPID', 'RAPID', false],
    [['rapid'], 'RAPID', 'rapid', true],
    [['rapid', 'slow'], 'RAPID', 'slow', true],
    [['high', 'HIGH'], 'HIGH', 'high', false],
  ]) {
    const result = computeTierEfforts(efforts, 'balanced', { minEffort: lock, maxEffort: lock });
    assert.deepEqual(Object.values(result.tierEfforts), Array(4).fill(expected));
    assert.equal(result.clamped, clamped);
  }
});

test('backend order collapses crossed custom bounds only across different profile rules', () => {
  const dynamicModels = [{ id: 'm-live', efforts: ['quick', 'deep'] }];
  for (const [inherited, override, expected] of [
    [{ minEffort: 'deep' }, { maxEffort: 'quick' }, 'quick'],
    [{ maxEffort: 'quick' }, { minEffort: 'deep' }, 'deep'],
  ]) {
    const modelProfiles = [{ id: 'm-live', ...override }, { id: 'm-*', ...inherited }];
    const catalog = buildEffectiveCatalog({ dynamicModels, modelProfiles });
    assert.deepEqual(catalog.diagnostics, []);
    assert.deepEqual(catalog.autoModels[0].effortBounds, { minEffort: expected, maxEffort: expected });
    assert.deepEqual(Object.values(catalog.autoModels[0].tierEfforts), Array(4).fill(expected));
  }
  const invalid = buildEffectiveCatalog({ dynamicModels,
    modelProfiles: [{ id: 'm-live', minEffort: 'deep', maxEffort: 'quick' }] });
  assert.equal(invalid.diagnostics[0].code, 'introspectionEffortRangeInvalid');
  assert.equal(invalid.autoModels[0].effortBounds, undefined);
});

test('specific single-sided profile overrides narrow inherited bounds and blank notes inherit', () => {
  const profiles = [
    { id: 'gpt-6-luna', maxEffort: 'low', strengths: ' ', avoid: ' ' },
    { id: 'gpt-6-*', minEffort: 'medium', strengths: 'code', avoid: 'images' },
    { id: '*', maxEffort: 'minimal' },
  ];
  const profile = resolveModelProfile('gpt-6-luna', profiles);
  assert.deepEqual([profile.minEffort, profile.maxEffort, profile.strengths, profile.avoid], ['low', 'low', 'code', 'images']);
  assert.equal(resolveModelProfile('gpt-6-other', profiles).maxEffort, 'medium');
  assert.equal(resolveChannelModelPolicy('m', { models: [{ id: '*', reason: 'quota' }, { id: 'm', reason: ' ' }] }).reason, 'quota');
});

test('family budgets keep each common standard bound independently of spelling and variant-specific limits', () => {
  for (const [key, opposite] of [['minEffort', 'maxEffort'], ['maxEffort', 'minEffort']]) {
    const { families } = buildEffectiveCatalog({
      adapter: 'antigravity',
      dynamicModels: ['low', 'high', 'xhigh'].map((effort) => ({ id: 'gemini-' + effort, efforts: [] })),
      modelProfiles: [{ id: 'gemini-*', [key]: 'high' }, { id: 'gemini-high', [key]: 'HIGH', [opposite]: 'high' }],
    });
    assert.equal(families[0].tierVariants[key === 'minEffort' ? 'fast' : 'frontier'], 'gemini-high');
  }
});

test('stricter same-side variant bounds preserve the floor or ceiling shared by the family', () => {
  for (const [side, level, tiers] of [
    ['minEffort', 'xhigh', ['fast', 'standard']],
    ['maxEffort', 'low', ['strong', 'frontier']],
  ]) {
    const { families } = buildEffectiveCatalog({
      adapter: 'antigravity',
      dynamicModels: ['low', 'high', 'xhigh'].map((effort) => ({ id: 'g-' + effort, efforts: [] })),
      modelProfiles: [{ id: 'g-*', [side]: 'HIGH' }, { id: 'g-' + level, [side]: level }],
    });
    for (const tier of tiers) assert.equal(families[0].tierVariants[tier], 'g-high');
  }
});

test('a channel default supersedes the legacy exemption of the old probe default', () => {
  const catalog = buildEffectiveCatalog({
    dynamicModels: [{ id: 'old', description: 'Legacy', isDefault: true }, { id: 'new' }],
    channelModels: [{ id: 'new', default: true }],
  });
  assert.equal(catalog.defaultModel, 'new');
  assert.deepEqual(catalog.legacyModels.map(({ id }) => id), ['old']);
});

test('profiles overlay each field by exact ID, literal length, segments, then declaration order', () => {
  const profiles = [
    { id: 'abc*', tiers: ['fast'], avoid: 'short', strengths: 'one segment' },
    { id: 'ab*d', strengths: 'two segments', minEffort: 'medium' },
    { id: 'a*cd', strengths: 'later', minEffort: 'low', maxEffort: 'high' },
    { id: 'abcd*', tiers: ['standard'], avoid: 'long' },
    { id: 'ABCD', tiers: ['strong'], maxEffort: 'max', routingScope: 'disabled' },
  ];
  const profile = resolveModelProfile('abcd', profiles);
  assert.deepEqual(resolveModelProfile('new'), { exactMatch: false, matchedProfileIds: [] });
  assert.deepEqual(profile, {
    exactMatch: true,
    matchedProfileIds: ['ABCD', 'abcd*', 'ab*d', 'a*cd', 'abc*'],
    tiers: ['strong'], strengths: 'two segments', avoid: 'long', minEffort: 'medium', maxEffort: 'max',
  });
});

test('merge trusts live model efforts except a static opt-out and validates defaults against the winner', () => {
  const rules = [
    { id: 'live', efforts: ['low'], defaultEffort: 'low', reason: 'limited quota' },
    { id: 'fixed', efforts: [] },
    { id: 'unknown', efforts: ['high'] },
    { id: 'offline', efforts: ['medium'] },
  ];
  const dynamicModels = [
    { id: 'live', efforts: ['medium', 'xhigh'], defaultEffort: 'medium', description: 'from backend' },
    { id: 'fixed', efforts: ['high'], defaultEffort: 'high' },
    { id: 'unknown' },
    { id: 'new' },
  ];
  const catalog = buildEffectiveCatalog({ channelModels: rules, dynamicModels });
  const [live, fixed, unknown, , offline] = catalog.autoModels;
  assert.deepEqual(live.efforts, ['medium', 'xhigh']);
  assert.equal(live.defaultEffort, 'medium');
  assert.equal(live.reason, 'limited quota');
  assert.equal(live.description, 'from backend');
  assert.deepEqual(catalog.diagnostics.map((d) => d.code), ['introspectionDefaultEffortUnsupported']);
  assert.deepEqual(fixed.efforts, []);
  assert.equal(fixed.effortSupport, 'none');
  assert.equal(fixed.defaultEffort, undefined);
  assert.equal(fixed.tierEfforts, undefined);
  assert.deepEqual(unknown.efforts, ['high']);
  assert.deepEqual(offline.efforts, ['medium']);
  const override = buildEffectiveCatalog({ modelsPolicy: 'override', channelModels: rules, dynamicModels });
  assert.deepEqual(override.autoModels.map(({ id }) => id), ['live', 'fixed', 'unknown', 'offline']);
  assert.deepEqual(override.autoModels[0].efforts, ['low']);
  assert.equal(override.autoModels[0].defaultEffort, 'low');
});

test('catalog applies profiles to budgets, keeps capability facts and diagnoses invalid or disjoint ranges', () => {
  const supportedEfforts = ['low', 'medium', 'high', 'xhigh'];
  const catalog = buildEffectiveCatalog({
    supportedEfforts,
    dynamicModels: [{ id: 'gpt-6-luna' }, { id: 'new' }, { id: 'bad' }, { id: 'limited', efforts: ['low', 'high'] }],
    modelProfiles: [
      { id: 'gpt-6-*', minEffort: 'medium', strengths: 'search', avoid: 'review' },
      { id: 'gpt-6-luna', tiers: ['fast'] },
      { id: 'bad', minEffort: 'high', maxEffort: 'low' },
      { id: 'limited', minEffort: 'xhigh' },
    ],
  });
  const [luna, active, invalid, limited] = catalog.autoModels;
  assert.deepEqual(luna.tierEfforts, { fast: 'medium', standard: 'medium', strong: 'high', frontier: 'xhigh' });
  assert.deepEqual(luna.effortBounds, { minEffort: 'medium' });
  assert.deepEqual(luna.tiers, ['fast']);
  assert.equal(luna.strengths, 'search');
  assert.equal(luna.avoid, 'review');
  assert.equal(active.tierEfforts.fast, 'low');
  assert.equal(active.effortBounds, undefined);
  assert.deepEqual(invalid.tierEfforts, { fast: 'low', standard: 'medium', strong: 'high', frontier: 'xhigh' });
  assert.equal(invalid.effortBounds, undefined);
  assert.deepEqual(limited.efforts, ['low', 'high']);
  assert.deepEqual(limited.effortBounds, { minEffort: 'xhigh' });
  assert.deepEqual(limited.tierEfforts, { fast: 'high', standard: 'high', strong: 'high', frontier: 'high' });
  assert.deepEqual(catalog.diagnostics.map(({ code, severity }) => [code, severity]), [
    ['introspectionEffortRangeInvalid', 'warning'],
    ['introspectionEffortBoundsClamped', 'warning'],
  ]);
});

test('merge folds only unpinned legacy models and preserves the default, exact matches and scope', () => {
  const catalog = buildEffectiveCatalog({
    channelModels: [
      { id: 'old-*', reason: 'quota' },
      { id: 'OLD-CHANNEL' },
      { id: 'private-*', routingScope: 'explicit-only' },
      { id: 'retired-*', routingScope: 'disabled' },
    ],
    modelProfiles: [{ id: 'old-*', strengths: 'coding' }, { id: 'OLD-PROFILE' }],
    dynamicModels: [
      { id: 'old-a', description: 'LEGACY model', efforts: ['medium'] },
      { id: 'old-b', description: 'Previous Generation.' },
      { id: 'old-default', description: 'Legacy', isDefault: true },
      { id: 'old-profile', description: 'Legacy' },
      { id: 'old-channel', description: 'Legacy' },
      { id: 'private-a', description: 'Legacy' },
      { id: 'retired-a', description: 'Legacy' },
      { id: 'active', description: 'Nonlegacy', displayName: 'Legacy', efforts: ['low', 'high'] },
    ],
  });
  assert.equal(isLegacyModelDescription('previous generations'), false);
  assert.equal(isLegacyModelDescription(), false);
  assert.equal(isLegacyModelDescription('Model (Legacy)'), true);
  const ids = (models) => models.map(({ id }) => id);
  assert.deepEqual(ids(catalog.autoModels), ['old-default', 'old-profile', 'old-channel', 'active']);
  assert.deepEqual(ids(catalog.legacyModels), ['old-a', 'old-b']);
  assert.equal(catalog.legacyModels[0].strengths, 'coding');
  assert.equal(catalog.legacyModels[0].tierEfforts.fast, 'medium');
  assert.deepEqual(ids(catalog.explicitOnlyModels), ['private-a']);
  assert.equal(catalog.defaultModel, 'old-default');
  assert.equal(catalog.autoModels.at(-1).tierEfforts.fast, 'low');
  assert.deepEqual(ids(catalog.standalone), ids(catalog.autoModels));
  assert.deepEqual(ids(catalog.entries.map(({ model }) => model)), ids(catalog.autoModels));
});

test('a ceiling caps quality baselines without lowering the strong tier twice', () => {
  const result = computeTierEfforts(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'quality', {
    maxEffort: 'xhigh',
  });
  assert.deepEqual(result.tierEfforts, { fast: 'low', standard: 'high', strong: 'xhigh', frontier: 'xhigh' });
  assert.equal(result.clamped, false);
});

test('probe metadata cannot supply policy fields or remove a case-distinct live ID', () => {
  const catalog = buildEffectiveCatalog({
    dynamicModels: [
      { id: 'live', tiers: ['strong'], routingScope: 'disabled', strengths: 'untrusted', tierEfforts: { fast: 'ultra' } },
      { id: 'LIVE', displayName: 'Other backend ID', isDefault: true },
    ],
  });
  assert.deepEqual(catalog.autoModels, [
    { id: 'live', effortSupport: 'unknown' },
    { id: 'LIVE', displayName: 'Other backend ID', isDefault: true, effortSupport: 'unknown' },
  ]);
});

test('Antigravity family budgets honor a shared profile floor without dropping fixed variant IDs', () => {
  const catalog = buildEffectiveCatalog({
    adapter: 'antigravity',
    modelProfiles: [{ id: 'gemini-4-neon-*', minEffort: 'medium' }],
    dynamicModels: [
      { id: 'gemini-4-neon-low', efforts: [] },
      { id: 'gemini-4-neon-medium', efforts: [] },
      { id: 'gemini-4-neon-high', efforts: [] },
    ],
  });
  const [family] = catalog.families;
  assert.equal(family.tierVariants.fast, 'gemini-4-neon-medium');
  assert.equal(family.tierVariants.strong, 'gemini-4-neon-high');
  assert.equal(family.familyVariants.low, 'gemini-4-neon-low');
  assert.deepEqual(catalog.diagnostics, []);
});

test('merge distinguishes an explicit probe opt-out and a shared live menu from unknown support', () => {
  const catalog = buildEffectiveCatalog({
    channelModels: [{ id: '*', efforts: ['low'] }],
    supportedEfforts: ['high'],
    dynamicModels: [{ id: 'fixed', efforts: [] }, { id: 'shared' }],
  });
  const [fixed, shared] = catalog.autoModels;
  assert.equal(fixed.effortSupport, 'none');
  assert.equal(shared.tierEfforts.fast, 'high');
  assert.deepEqual(catalog.diagnostics, []);
});

test('lower budgets re-clamp to the nearest allowed effort when bounds only intersect budget-excluded ultra', () => {
  const withXhigh = ['low', 'medium', 'high', 'xhigh', 'ultra'];
  const withoutXhigh = ['low', 'medium', 'high', 'ultra'];
  for (const budget of ['economy', 'balanced']) {
    assert.deepEqual(computeTierEfforts(withXhigh, budget, { minEffort: 'max' }), {
      tierEfforts: { fast: 'xhigh', standard: 'xhigh', strong: 'xhigh', frontier: 'xhigh' },
      clamped: true,
      invalidRange: false,
    });
    assert.deepEqual(computeTierEfforts(withoutXhigh, budget, { minEffort: 'xhigh' }), {
      tierEfforts: { fast: 'high', standard: 'high', strong: 'high', frontier: 'high' },
      clamped: true,
      invalidRange: false,
    });
    // Explicit ultra bound still permits ultra without clamping.
    assert.deepEqual(computeTierEfforts(withXhigh, budget, { minEffort: 'max', maxEffort: 'ultra' }), {
      tierEfforts: { fast: 'ultra', standard: 'ultra', strong: 'ultra', frontier: 'ultra' },
      clamped: false,
      invalidRange: false,
    });
  }
  // Quality budget allows ultra without clamping.
  assert.deepEqual(computeTierEfforts(withXhigh, 'quality', { minEffort: 'max' }), {
    tierEfforts: { fast: 'ultra', standard: 'ultra', strong: 'ultra', frontier: 'ultra' },
    clamped: false,
    invalidRange: false,
  });
});
