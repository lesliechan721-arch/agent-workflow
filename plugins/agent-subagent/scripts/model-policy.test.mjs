import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEffectiveCatalog,
  CAPABILITY_TIERS,
  findRedlineExceptions,
  groupAntigravityFamilies,
  isWildcardPattern,
  matchModelPattern,
  patternsOverlap,
  resolveModelPolicy,
} from '../commands/scripts/introspection/model-policy.mjs';
import {
  computeTierEfforts,
  resolveFamilyVariant,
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

test('resolveModelPolicy separates wildcards, overlays merge specificity, and enforces disabled in override mode', () => {
  assert.equal(isWildcardPattern('gemini-4-carbon-*'), true);
  assert.equal(isWildcardPattern('gemini-4-carbon-high'), false);

  const wildcardCheck = resolveModelPolicy('gemini-4-carbon-*', { modelsPolicy: 'merge', models: [] });
  assert.equal(wildcardCheck.invalidWildcard, true);
  assert.equal(wildcardCheck.routingScope, 'disabled');

  // Merge mode: exact > more literal chars > more literal segments > earlier order
  const mergeConfig = {
    modelsPolicy: 'merge',
    models: [
      { id: 'claude-*', routingScope: 'explicit-only', description: 'low quota' },
      { id: 'claude-sonnet-*', routingScope: 'auto', tiers: ['strong'] },
      { id: 'claude-sonnet-4-legacy', routingScope: 'disabled', description: 'retired' },
      { id: 'claude-opus-4-6', tiers: ['frontier'] }, // omitted routingScope inherits explicit-only from claude-*
    ],
  };
  const opus = resolveModelPolicy('claude-opus-4-6', mergeConfig);
  assert.equal(opus.routingScope, 'explicit-only');
  assert.deepEqual(opus.tiers, ['frontier']);
  assert.equal(opus.description, 'low quota');

  const sonnet = resolveModelPolicy('CLAUDE-SONNET-4', mergeConfig);
  assert.equal(sonnet.routingScope, 'auto');
  assert.deepEqual(sonnet.tiers, ['strong']);
  assert.equal(sonnet.description, 'low quota');

  const retired = resolveModelPolicy('claude-sonnet-4-legacy', mergeConfig);
  assert.equal(retired.routingScope, 'disabled');
  assert.equal(retired.whitelisted, false);

  // Override mode: exact whitelist + wildcard disabled still strictly enforced
  const overrideConfig = {
    modelsPolicy: 'override',
    models: [
      { id: 'gemini-4-carbon-high', routingScope: 'auto', tiers: ['frontier'] },
      { id: 'claude-opus-4-6', routingScope: 'explicit-only' },
      { id: 'gemini-pro-orchestrator*', routingScope: 'disabled' },
      { id: 'gemini-pro-orchestrator-safe', routingScope: 'auto' },
      { id: 'gpt-5-*', routingScope: 'auto' }, // wildcard auto ignored in override
    ],
  };
  assert.equal(resolveModelPolicy('gemini-4-carbon-high', overrideConfig).whitelisted, true);
  assert.equal(resolveModelPolicy('gemini-4-carbon-high', overrideConfig).routingScope, 'auto');
  assert.equal(resolveModelPolicy('gemini-pro-orchestrator', overrideConfig).routingScope, 'disabled');
  assert.equal(resolveModelPolicy('gemini-pro-orchestrator-v2', overrideConfig).routingScope, 'disabled');
  assert.equal(resolveModelPolicy('gemini-pro-orchestrator-safe', overrideConfig).routingScope, 'auto');
  assert.equal(resolveModelPolicy('gemini-pro-orchestrator-safe', overrideConfig).whitelisted, true);
  // Unlisted non-disabled model is not whitelisted for auto enumeration, but start allows explicit naming
  const unlisted = resolveModelPolicy('gpt-5-mini', overrideConfig);
  assert.equal(unlisted.whitelisted, false);
  assert.equal(unlisted.routingScope, 'auto');

  assert.ok(matchModelPattern('a*b', 'AXB'));
  assert.equal(matchModelPattern('a*b', 'AXC'), null);
});

test('findRedlineExceptions surfaces auto and explicit-only exceptions under disabled and auto exceptions under explicit-only', () => {
  const mergeModels = [
    { id: 'claude-*', routingScope: 'disabled', description: 'blocked' },
    { id: 'claude-opus-*', routingScope: 'explicit-only' },
    { id: 'claude-sonnet-4', routingScope: 'auto' },
    { id: 'gpt-5.6-*', routingScope: 'explicit-only' },
    { id: 'gpt-5.6-fast', routingScope: 'auto' },
    { id: 'gpt-5.6-note', tiers: ['strong'] }, // omitted routingScope does NOT override redline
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
    configuredModels: [{ id: 'gemini-pro-orchestrator*', routingScope: 'disabled', default: true }],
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
    configuredModels: [
      { id: 'claude-*', routingScope: 'explicit-only' },
      { id: 'gemini-4-carbon-*', routingScope: 'auto', tiers: ['frontier'] },
    ],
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

test('computeTierEfforts obeys economy, balanced, and quality anchors without auto-enabling ultra outside quality', () => {
  const full = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  assert.deepEqual(computeTierEfforts(full, 'economy'), {
    fast: 'low', standard: 'low', strong: 'medium', frontier: 'high',
  });
  assert.deepEqual(computeTierEfforts(full, 'balanced'), {
    fast: 'low', standard: 'medium', strong: 'high', frontier: 'xhigh',
  });
  assert.deepEqual(computeTierEfforts(full, 'quality'), {
    fast: 'low', standard: 'high', strong: 'max', frontier: 'ultra',
  });

  const codex4 = ['low', 'medium', 'high', 'xhigh'];
  assert.deepEqual(computeTierEfforts(codex4, 'economy'), {
    fast: 'low', standard: 'low', strong: 'medium', frontier: 'high',
  });
  assert.deepEqual(computeTierEfforts(codex4, 'balanced'), {
    fast: 'low', standard: 'medium', strong: 'high', frontier: 'xhigh',
  });
  assert.deepEqual(computeTierEfforts(codex4, 'quality'), {
    fast: 'low', standard: 'high', strong: 'high', frontier: 'xhigh',
  });

  assert.equal(computeTierEfforts([], 'balanced'), undefined);
  assert.equal(computeTierEfforts(undefined, 'balanced'), undefined);
  assert.deepEqual(Object.keys(computeTierEfforts(['custom-a', 'custom-b', 'custom-c'], 'balanced')), [...CAPABILITY_TIERS]);

  // Non-gradient efforts (such as Codex "none" or custom labels) must not invert quality frontier/strong
  assert.deepEqual(computeTierEfforts(['none', 'low', 'medium', 'high', 'xhigh'], 'quality'), {
    fast: 'low', standard: 'high', strong: 'high', frontier: 'xhigh',
  });
  assert.deepEqual(computeTierEfforts(['low', 'medium', 'high', 'xhigh', 'turbo'], 'quality'), {
    fast: 'low', standard: 'high', strong: 'high', frontier: 'xhigh',
  });
  // Ultra-only models must not auto-select ultra in economy or balanced, only in quality
  assert.equal(computeTierEfforts(['ultra'], 'economy'), undefined);
  assert.equal(computeTierEfforts(['ultra'], 'balanced'), undefined);
  assert.deepEqual(computeTierEfforts(['ultra'], 'quality'), {
    fast: 'ultra', standard: 'ultra', strong: 'ultra', frontier: 'ultra',
  });
});

test('resolveFamilyVariant resolves exact/default variants and returns missing on unsatisfied explicit effort', () => {
  const familyVariants = { low: 'gemini-4-carbon-low', high: 'gemini-4-carbon-high' };
  assert.deepEqual(
    resolveFamilyVariant({ familyVariants, targetEffort: 'high', allowedEfforts: ['low', 'high'], budgetProfile: 'balanced' }),
    { variantLevel: 'high', resolvedModelId: 'gemini-4-carbon-high' },
  );
  assert.deepEqual(
    resolveFamilyVariant({ familyVariants, targetEffort: 'xhigh', budgetProfile: 'balanced' }),
    { missing: true },
  );
  assert.deepEqual(
    resolveFamilyVariant({ familyVariants, targetEffort: 'low', allowedEfforts: ['high'], budgetProfile: 'balanced' }),
    { missing: true },
  );
  assert.deepEqual(
    resolveFamilyVariant({ familyVariants, targetEffort: undefined, budgetProfile: 'economy' }),
    { variantLevel: 'low', resolvedModelId: 'gemini-4-carbon-low' },
  );
  assert.deepEqual(
    resolveFamilyVariant({ familyVariants, targetEffort: undefined, budgetProfile: 'quality' }),
    { variantLevel: 'high', resolvedModelId: 'gemini-4-carbon-high' },
  );
});

test('override mode does not leak disabled wildcard metadata onto exact auto exceptions', () => {
  const res = resolveModelPolicy('gemini-pro-orchestrator-safe', {
    modelsPolicy: 'override',
    models: [
      { id: 'gemini-pro-orchestrator*', routingScope: 'disabled', description: 'banned orchestrator', efforts: [] },
      { id: 'gemini-pro-orchestrator-safe', routingScope: 'auto' },
    ],
  });
  assert.equal(res.whitelisted, true);
  assert.equal(res.routingScope, 'auto');
  assert.equal(res.description, undefined);
  assert.equal(res.efforts, undefined);
});
