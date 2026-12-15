import { fileURLToPath } from 'node:url';
import {
  hasModelOverride,
  introspectExecutor,
  introspectNativeExecutor,
  nativeExecutor,
  validModelCatalogItem,
  validModelProfile,
  MAXIMUM_INTROSPECTION_TIMEOUT_MS,
} from '../commands/scripts/introspection/models.mjs';
import {
  CAPABILITY_TIERS,
  computeFamilyBudget,
  groupAntigravityFamilies,
  isLegacyModelDescription,
  isWildcardPattern,
  resolveChannelModelPolicy,
  resolveModelProfile,
} from '../commands/scripts/introspection/model-policy.mjs';
import { clampEfforts, computeTierEfforts, effortKey, STANDARD_EFFORT_GRADIENT, validateEffortBounds } from '../commands/scripts/introspection/effort-policy.mjs';
import { effectiveModelEfforts, executorPresentation, presentModelProfile, probePresentation } from '../commands/scripts/introspection/presentation.mjs';
import { INTROSPECTION_TIMEOUT_MS } from '../commands/scripts/introspection/process.mjs';
import { listContractCommands, pluginAdapterRoutes, validateCommandHost, validateCommandHostCoordinates } from '../commands/scripts/runtime/managed-host.mjs';
import { isPluginCommandSelector, label, NATIVE_PLATFORMS, RuntimeError, SUBAGENT_ADAPTER_CONTRACT } from '../commands/scripts/runtime/contracts.mjs';

const response = (status, items = [], message, diagnostics) => ({
  schemaVersion: 2,
  status,
  items,
  ...(message && { message }),
  ...(diagnostics && { diagnostics }),
});
const shorten = (text, limit) => [...text].slice(0, limit).join('');
const responseReserveMs = 300;
// Leave room for the eight bounded diagnostics, status, and JSON framing.
const modelProfileByteBudget = 1024 * 1024 - 16 * 1024;
const hints = [...CAPABILITY_TIERS];
const effortOrder = ['low', 'medium', 'high', 'xhigh', 'max'];
const builtinClaudeModels = ['haiku', 'sonnet', 'opus', 'fable'].map((id) => ({
  id,
  displayName: id[0].toUpperCase() + id.slice(1),
  source: 'builtin',
  ...(id === 'haiku' ? { effortSupport: 'unknown' } : { effortSupport: 'separate', efforts: effortOrder }),
}));

const modelTitle = (model) => shorten(model.displayName || model.id, 128);
function modelDescription(model) {
  const scopeNote = model.routingScope === 'explicit-only' ? '[explicit-only] ' : '';
  const effortNote = model.effortSupport === 'none'
    ? 'No separate reasoning effort.'
    : model.effortSupport === 'unknown'
      ? 'Reasoning effort support unknown.'
      : `Reasoning efforts: ${model.efforts.join(', ')}.`;
  const note = shorten(`${scopeNote}${effortNote}`, 256);
  const details = [model.reason, model.description].filter(Boolean).join(' ');
  return details && [...note].length < 253
    ? `${shorten(details, 255 - [...note].length)} ${note}`
    : note;
}

function modelDirectory(executor, result, { env = process.env, modelProfiles, budgetProfile }) {
  const normalizeModel = (model) => ({
    ...model,
    efforts: effectiveModelEfforts(model, result.supportedEfforts),
    source: model.origin ?? result.source,
  });
  const autoModels = result.models.map(normalizeModel);
  const explicitOnlyModels = (result.explicitOnlyModels ?? []).map(normalizeModel);
  const legacyModels = (result.legacyModels ?? []).map(normalizeModel);
  if (!autoModels.length && !explicitOnlyModels.length) autoModels.push(...legacyModels);
  const models = [...autoModels, ...explicitOnlyModels];
  const online = result.environment === 'available' && ['dynamic', 'merged'].includes(result.source);
  let message;
  if (!online && executor.adapter === 'claude-code' && !hasModelOverride(executor)) {
    const configuredIds = new Set(models.map((model) => model.id.toLowerCase()));
    const presentation = executorPresentation(executor, env);
    const profiles = modelProfiles.map((profile) => presentModelProfile(profile, presentation)).filter(Boolean);
    const fallbackAuto = [];
    const fallbackAll = [];
    for (const model of builtinClaudeModels) {
      if (configuredIds.has(model.id)) continue;
      const policy = resolveChannelModelPolicy(model.id, executor);
      if (policy.routingScope === 'disabled') continue;
      const efforts = policy.efforts !== undefined
        ? policy.efforts
        : model.efforts;
      const effortSupport = policy.efforts !== undefined
        ? (policy.efforts.length === 0 ? 'none' : 'separate')
        : model.effortSupport;
      const entry = {
        ...model,
        routingScope: policy.routingScope,
        ...(policy.reason && { reason: presentation.display(policy.reason) }),
        ...(policy.defaultEffort !== undefined ? { defaultEffort: policy.defaultEffort } : {}),
        effortSupport,
        ...(efforts !== undefined ? { efforts } : {}),
      };
      const { bounds, valid } = validateEffortBounds(resolveModelProfile(model.id, profiles, efforts));
      if (valid && (bounds.minEffort || bounds.maxEffort)) {
        entry.effortBounds = bounds;
        entry.tierEfforts = computeTierEfforts(efforts, budgetProfile, bounds).tierEfforts;
      }
      fallbackAll.push(entry);
      if (policy.routingScope !== 'explicit-only') {
        fallbackAuto.push(entry);
      }
    }
    if (fallbackAll.length) {
      autoModels.push(...fallbackAuto);
      models.push(...fallbackAll);
      message = 'The dynamic probe is unavailable; built-in Claude model aliases are shown.';
    }
  }
  return {
    models,
    autoModels,
    legacyModels,
    message,
    missingStatus: result.environment === 'unavailable' ? 'unavailable' : 'no-probe',
  };
}

const defaultModel = (models) => models.find((model) => model.isDefault) ?? models[0];
const firstSupported = (options, efforts) => options.find((item) => item !== undefined && efforts.includes(item));
const nonEmptyFilter = (items, test) => {
  const matching = items.filter(test);
  return matching.length ? matching : items;
};
const codexActivePool = (models) => nonEmptyFilter(models, (model) => !isLegacyModelDescription(model.description));
const codexSpecialist = (model) => /\b(?:visual understanding|computer use)\b/i.test(model.description ?? '');
const isUltra = (effort) => /^ultra$/i.test(effort);

function codexChoice(models, hint) {
  const pool = codexActivePool(models);
  const standard = defaultModel(pool);
  const fast = pool.find((model) => /(?:^|[-_.])(?:mini|nano|spark|flash|luna|lite|fast)(?:$|[-_.])/i.test(model.id)
    || /\b(?:affordable|easier tasks|simpler tasks|lightweight)\b/i.test(model.description ?? '')) ?? standard;
  const strong = pool.find((model) => !codexSpecialist(model)
    && (/\b(?:most capable|complex coding|flagship)\b/i.test(model.description ?? '')
      || /(?:^|[-_.])(?:astra|pro|opus|max)(?:$|[-_.])/i.test(model.id))) ?? standard;
  const model = hint === 'fast' ? fast : hint === 'standard' ? standard : strong;
  const options = {
    fast: ['low', 'medium'],
    standard: ['medium'],
    strong: ['high', 'xhigh', 'medium'],
    frontier: ['xhigh', 'max', 'high'],
  }[hint];
  // ultra remains a manual option, even when it is the model's default.
  const efforts = model.efforts?.filter((effort) => !isUltra(effort)) ?? [];
  const fallback = hint === 'frontier' ? efforts.at(-1) : efforts[0];
  return { model, effort: firstSupported([...options, model.defaultEffort, fallback], efforts) };
}

function claudeChoice(models, hint) {
  const aliases = {
    fast: ['haiku', 'sonnet'],
    standard: ['sonnet', 'opus'],
    strong: ['opus', 'sonnet'],
    frontier: ['fable', 'opus', 'sonnet'],
  }[hint];
  const model = aliases.map((alias) => models.find((entry) => entry.id.toLowerCase() === alias)).find(Boolean) ?? models[0];
  const options = {
    fast: [],
    standard: ['medium', model.defaultEffort],
    strong: ['high', 'xhigh', 'medium'],
    frontier: ['xhigh', 'max', 'high'],
  }[hint];
  return { model, effort: firstSupported(options, model.efforts ?? []) };
}

function antigravityChoice(entries, hint) {
  const groups = entries.map((entry) =>
    entry.kind === 'family'
      ? entry.family
      : { id: entry.model.id, title: entry.model.displayName || entry.model.id, variants: [{ model: entry.model }] },
  );
  const pool = nonEmptyFilter(groups, (group) => !/orchestrator/i.test(`${group.id} ${group.title}`));
  const isLight = (group) => /(?:^|[-_.\s])(?:flash|mini|nano|haiku|lite)(?:$|[-_.\s])/i.test(`${group.id} ${group.title}`);
  const main = pool.find((group) => !isLight(group) && group.variants.length >= 2) ?? pool[0];
  const fast = pool.find(isLight) ?? main;
  const group = hint === 'fast' ? fast : main;
  const options = {
    fast: ['low', 'medium', 'high'],
    standard: ['medium', 'low', 'high'],
    strong: ['high', 'xhigh', 'medium'],
    frontier: ['xhigh', 'max', 'high'],
  }[hint];
  const fallback = hint === 'fast' || hint === 'standard' ? group.variants[0] : group.variants.at(-1);
  return { model: (options.map((effort) => group.variants.find((variant) => variant.effort === effort)).find(Boolean) ?? fallback).model };
}

function defaultChoice(executor, autoModels, agyEntries, hint) {
  let pool = autoModels;
  if (executor.adapter === 'codex') {
    pool = codexActivePool(autoModels);
    if (['strong', 'frontier'].includes(hint)) pool = nonEmptyFilter(pool, (model) => !codexSpecialist(model));
  } else if (agyEntries) {
    pool = nonEmptyFilter(autoModels, (model) => !/orchestrator/i.test(`${model.id} ${model.displayName ?? ''}`));
  }
  const model = defaultModel(pool);
  const efforts = (model.efforts ?? []).filter((effort) => executor.adapter !== 'codex' || !isUltra(effort));
  const baseline = ['codex', 'claude-code'].includes(executor.adapter)
    ? model.defaultEffort : model.tierEfforts?.[hint] ?? model.defaultEffort;
  return { model, effort: agyEntries ? undefined : firstSupported([baseline], efforts) };
}

function boundedChoiceEffort(adapter, model, hint) {
  const tier = model.tierEfforts?.[hint];
  if (adapter !== 'codex' || !isUltra(tier) || Object.values(model.effortBounds).some(isUltra)) return tier;
  // Quality may budget ultra, but a recommendation writes a persistent lock.
  const { allowedEfforts } = clampEfforts(model.efforts, model.effortBounds);
  const available = allowedEfforts.filter((effort) => !isUltra(effort));
  const rank = (effort) => STANDARD_EFFORT_GRADIENT.indexOf(effortKey(effort));
  return available.toSorted((a, b) => rank(a) - rank(b)).at(-1);
}

function recommendedChoices(executor, autoModels, agyEntries) {
  if (!autoModels.length) return new Map();
  const staticOnly = autoModels.every((model) => model.source === 'configured');
  const choose = (hint) => {
    if (!staticOnly) {
      if (executor.adapter === 'codex') return codexChoice(autoModels, hint);
      if (executor.adapter === 'claude-code') return claudeChoice(autoModels, hint);
      if (agyEntries) return antigravityChoice(agyEntries, hint);
    }
    return defaultChoice(executor, autoModels, agyEntries, hint);
  };
  return new Map(hints.map((hint) => {
    const choice = choose(hint);
    const { model } = choice;
    // Use the catalog's bounded tier only for constrained choices. Keep the
    // adapter's usual preferences and the full manual menu otherwise.
    if (model.tierVariants?.[hint]) {
      choice.model = autoModels.find((entry) => entry.id === model.tierVariants[hint]);
    } else if (!agyEntries && model.effortBounds && choice.effort !== undefined) {
      choice.effort = boundedChoiceEffort(executor.adapter, model, hint);
    }
    return [hint, choice];
  }));
}

// A large directory must not crowd out a valid recommendation at the end.
function boundedItems(items, limit, needed, byteBudget = Infinity) {
  const required = items.filter(needed);
  const kept = new Set();
  for (const item of [...required, ...items]) {
    if (kept.size === limit) break;
    if (kept.has(item)) continue;
    const size = byteBudget === Infinity ? 0 : Buffer.byteLength(JSON.stringify(item)) + 1;
    if (size > byteBudget) continue;
    kept.add(item);
    byteBudget -= size;
  }
  return items.filter((item) => kept.has(item));
}

function isModelsCatalogIdField(fieldPath) {
  return Array.isArray(fieldPath)
    && fieldPath.length >= 3
    && fieldPath.at(-1) === 'id'
    && fieldPath.at(-3) === 'models';
}

function buildWildcardModelSuggestions(executor, models) {
  const patterns = new Map();
  const addPattern = (pattern, title, description, source) => {
    const key = pattern.toLowerCase();
    if (patterns.has(key)) return;
    patterns.set(key, { value: pattern, title: shorten(title, 128), description: shorten(description, 256), source });
  };

  if (executor.adapter === 'antigravity') {
    const { families } = groupAntigravityFamilies(models);
    for (const family of families) {
      const variants = family.variants.map((v) => v.effort).join(', ');
      const source = family.variants.every((v) => v.model.source === family.variants[0].model.source)
        ? family.variants[0].model.source
        : 'merged';
      addPattern(
        family.pattern,
        `${family.title}（家族通配）`,
        `Match Antigravity family variants (${variants}).`,
        source,
      );
    }
  }

  // Multi-generation / vendor prefix wildcards shared by >= 2 concrete models.
  const prefixCounts = new Map();
  for (const model of models) {
    if (isWildcardPattern(model.id)) continue;
    const parts = model.id.split('-').filter(Boolean);
    const prefixes = new Set();
    if (parts.length >= 2) prefixes.add(parts[0]);
    if (parts.length >= 3) prefixes.add(`${parts[0]}-${parts[1]}`);
    for (const prefix of prefixes) {
      const key = prefix.toLowerCase();
      const entry = prefixCounts.get(key) ?? { prefix, count: 0, source: model.source };
      entry.count += 1;
      if (entry.source !== model.source) entry.source = 'merged';
      prefixCounts.set(key, entry);
    }
  }
  for (const { prefix, count, source } of prefixCounts.values()) {
    if (count < 2) continue;
    const pattern = `${prefix}-*`;
    addPattern(pattern, `${pattern}（前缀通配）`, `Match ${count} models sharing the "${prefix}-" prefix.`, source);
  }
  return [...patterns.values()];
}

function modelProfiles(executor, models, autoModels, request, budgetProfile) {
  const targets = new Set(request.targets);
  const bounds = ['minEffort', 'maxEffort'].filter((key) => targets.has(key));
  const canLockEffort = bounds.length === 2;
  const unsetBounds = bounds.length ? { unset: bounds } : {};
  const agyAll = executor.adapter === 'antigravity' ? groupAntigravityFamilies(models) : undefined;
  const agyAuto = executor.adapter === 'antigravity' ? groupAntigravityFamilies(autoModels) : undefined;
  for (const family of agyAuto?.families ?? []) {
    if (family.variants.some(({ model }) => model.effortBounds)) {
      const { tierVariants } = computeFamilyBudget(family, budgetProfile);
      for (const { model } of family.variants) model.tierVariants = tierVariants;
    }
  }
  const recommendations = recommendedChoices(executor, autoModels, agyAuto?.entries);
  const hint = hints.includes(request.hint) ? request.hint : 'standard';

  const mark = (model, effort) => {
    if (model.routingScope === 'explicit-only') return {};
    const recommendedHints = hints.filter((name) => {
      const choice = recommendations.get(name);
      return choice && choice.model === model && (!canLockEffort || choice.effort === effort);
    });
    return recommendedHints.length
      ? { recommendedHints, ...(recommendedHints.includes(hint) && { recommended: true }) }
      : {};
  };

  const items = [{
    title: executor.key === 'native' ? '沿用宿主默认' : '自动自省/默认',
    unset: ['model', ...bounds],
  }];
  const modelPatch = (model) => ({ set: { model: model.id } });
  const base = (model) => ({ title: modelTitle(model), description: modelDescription(model), source: model.source });

  if (agyAll) {
    for (const entry of agyAll.entries) {
      if (entry.kind === 'standalone') {
        const { model } = entry;
        items.push({ ...base(model), ...modelPatch(model), ...unsetBounds, ...mark(model) });
        continue;
      }
      const group = entry.family;
      const variantItems = group.variants.map(({ model, effort }) => ({
        ...base(model),
        title: effort,
        ...modelPatch(model),
        ...unsetBounds,
        ...mark(model),
      }));
      const source = variantItems.every((item) => item.source === variantItems[0].source)
        ? variantItems[0].source
        : 'merged';
      const variantLevels = group.variants.map((variant) => variant.effort);
      const nonUltraLevels = variantLevels.filter((level) => !isUltra(level));
      const adaptiveEfforts = nonUltraLevels.length > 0 ? nonUltraLevels : variantLevels;
      const adaptiveItem = {
        title: '整个家族（按需自适应）',
        description: shorten(`按任务轻重在 ${adaptiveEfforts.join('/')} 变体间自动解析精确模型 ID。`, 256),
        source,
        set: { model: group.pattern },
        ...unsetBounds,
      };
      items.push({
        title: shorten(group.title, 128),
        source,
        children: {
          title: '选择家族自适应或固定变体',
          items: [adaptiveItem, ...variantItems],
        },
      });
    }
  } else {
    for (const model of models) {
      const item = { ...base(model), ...modelPatch(model) };
      if (canLockEffort && model.effortSupport === 'separate') {
        const efforts = boundedItems(model.efforts, 31, (effort) => [...recommendations.values()]
          .some((choice) => choice.model === model && choice.effort === effort));
        items.push({
          ...item,
          children: {
            title: '选择推理强度',
            items: [
              { title: '沿用档位预算基线', source: model.source, ...unsetBounds, ...mark(model, undefined) },
              ...efforts.map((effort) => ({
                title: shorten(effort, 128),
                source: model.source,
                set: { minEffort: effort, maxEffort: effort },
                ...mark(model, effort),
              })),
            ],
          },
        });
      } else {
        items.push({ ...item, ...(model.effortSupport === 'none' && unsetBounds), ...mark(model) });
      }
    }
  }

  return boundedItems(
    items,
    128,
    (item) => item === items[0] || item.recommendedHints || item.children?.items.some((child) => child.recommendedHints),
    modelProfileByteBudget,
  );
}

// The editor can request the first model ID while its object is still empty.
// Only structurally incomplete or duplicate-ID draft rows are skipped here;
// saveable relationship warnings (multiple defaults / unsupported defaultEffort)
// surface through introspection diagnostics.
function sanitizeModelDraft(value, valid = validModelCatalogItem) {
  const models = [];
  const seen = new Set();
  for (const model of Array.isArray(value) ? value : []) {
    if (!valid(model) || seen.has(model.id)) continue;
    models.push(model);
    seen.add(model.id);
    if (models.length === 64) break;
  }
  return models;
}

function sanitizeModelProfileDraft(value) {
  return sanitizeModelDraft(value, (profile) => validModelProfile(profile)
    && [profile.id, profile.minEffort, profile.maxEffort].every((value) => value === undefined || value === value.trim()));
}

function resolveTargetExecutor(request) {
  if (Array.isArray(request.fieldPath) && request.fieldPath[0] === 'subagentCommands' && typeof request.fieldPath[1] === 'number') {
    const entry = request.providerConfigValues?.subagentCommands?.[request.fieldPath[1]];
    if (entry && typeof entry === 'object') {
      return { key: entry.key ?? 'external', executor: entry };
    }
  }
  const key = request.dependencyValues?.executor ?? 'native';
  if (key === 'native') return { key: 'native', executor: null };
  const executor = request.providerConfigValues?.subagentCommands?.find((entry) => entry.key === key);
  return { key, executor };
}

const discoveryProviders = new Map([
  ['plugin-adapter-presets', 'object'],
  ['plugin-adapter-plugins', 'scalar'],
  ['plugin-adapter-subcommands', 'scalar'],
]);

async function suggestPluginAdapter(request, { env = process.env, signal } = {}) {
  const { provider, dependencyValues, providerConfigValues, commandHost, cwd } = request;
  if (provider === 'plugin-adapter-presets' && dependencyValues?.adapter !== 'plugin') return response('not-applicable');
  const plugin = dependencyValues?.plugin;
  if (provider === 'plugin-adapter-subcommands' && !isPluginCommandSelector(plugin)) return response('not-applicable');

  try {
    const budget = Number.isSafeInteger(request.deadlineAt) ? request.deadlineAt - Date.now() : INTROSPECTION_TIMEOUT_MS;
    const timeoutMs = Math.min(budget, MAXIMUM_INTROSPECTION_TIMEOUT_MS) - responseReserveMs;
    if (timeoutMs <= 0) return response('unavailable', [], 'The plugin discovery deadline expired.');
    const deadline = AbortSignal.timeout(timeoutMs);
    const host = commandHost === undefined ? await validateCommandHost(env) : await validateCommandHostCoordinates(commandHost);
    const packages = await listContractCommands(host, SUBAGENT_ADAPTER_CONTRACT, env, cwd, {
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    const { display } = probePresentation(env);
    const available = packages.map((pkg) => ({ pkg, routes: pluginAdapterRoutes(pkg) })).filter(({ routes }) => routes.length);
    if (provider === 'plugin-adapter-plugins') {
      const values = [...new Set(available.map(({ pkg }) => pkg.selector))];
      return response('ok', values.slice(0, 128).map((value) => ({ value, title: shorten(value, 128) })));
    }
    if (provider === 'plugin-adapter-subcommands') {
      const routes = available.find(({ pkg }) => pkg.selector === plugin)?.routes ?? [];
      return response('ok', routes.slice(0, 128).map(({ route, contract }) => ({
        value: route.name, title: shorten(display(contract.title ?? route.name) || route.name, 128),
        ...(contract.description && { description: shorten(display(contract.description), 256) }),
      })));
    }

    const draft = providerConfigValues?.subagentCommands ?? [];
    const current = request.fieldPath?.[0] === 'subagentCommands' ? request.fieldPath[1] : undefined;
    const taken = new Set(Array.isArray(draft) ? draft.filter((_row, index) => index !== current).map((row) => row?.key) : []);
    const items = available.flatMap(({ pkg, routes }) => routes.map(({ route, contract }) => {
      const pluginName = pkg.selector.split('/')[1];
      const subcommand = route.name;
      const qualified = pluginName + '-' + subcommand;
      const base = [contract.defaultKey, qualified, subcommand].find(label);
      const key = [contract.defaultKey, qualified, subcommand].find((candidate) => label(candidate) && !taken.has(candidate))
        ?? Array.from({ length: taken.size + 1 }, (_, index) => {
          const suffix = '-' + (index + 2);
          return base.slice(0, 64 - suffix.length) + suffix;
        }).find((candidate) => !taken.has(candidate));
      const description = shorten(display(contract.description ?? contract.title ?? '') || `${pkg.selector} / ${subcommand}`, 256);
      return { title: shorten(display(contract.title ?? qualified) || qualified, 128), description,
        set: { plugin: pkg.selector, subcommand, key, description } };
    }));
    return response('ok', items.slice(0, 128));
  } catch (error) {
    const diagnostics = error instanceof RuntimeError ? [{ code: error.code, message: error.message }] : undefined;
    return response('unavailable', [], 'Installed executor plugins could not be listed.', diagnostics);
  }
}

const executorProviders = new Map([
  ['executor-model-profile', 'object'],
  ['executor-models', 'scalar'],
  ['executor-effort', 'scalar'],
  ['executor-efforts', 'set'],
]);

export async function suggest(request, options = {}) {
  if (request.schemaVersion === 2 && discoveryProviders.get(request.provider) === request.kind && discoveryProviders.has(request.provider)) {
    return suggestPluginAdapter(request, options);
  }
  const kind = executorProviders.get(request.provider);
  const objectProvider = request.provider === 'executor-model-profile';
  const effortProvider = request.provider === 'executor-effort' || request.provider === 'executor-efforts';
  if (request.schemaVersion !== 2 || !kind || kind !== request.kind) {
    return response('no-probe', [], 'Unknown suggestion provider.');
  }
  if (objectProvider && !request.targets?.includes('model')) {
    return response('no-probe', [], 'The current profile has no model target.');
  }

  const { key, executor: externalExecutor } = resolveTargetExecutor(request);
  const modelId = request.provider === 'executor-efforts' ? request.dependencyValues?.id : request.dependencyValues?.model;
  let executor;
  if (key === 'native') {
    if (['common', 'generic'].includes(request.profile) || !NATIVE_PLATFORMS.includes(request.platform)) {
      return response('no-probe', [], 'This profile has no native model probe.');
    }
    const rawNative = request.providerConfigValues?.native;
    const nativeConfig = rawNative && typeof rawNative === 'object' && !Array.isArray(rawNative)
      ? {
        modelsPolicy: ['merge', 'override'].includes(rawNative.modelsPolicy) ? rawNative.modelsPolicy : 'merge',
        models: sanitizeModelDraft(rawNative.models),
      }
      : { modelsPolicy: 'merge', models: [] };
    executor = nativeExecutor(request.platform, nativeConfig);
    if (executor.adapter === 'antigravity' && effortProvider && modelId === undefined) {
      return response('not-applicable', [], 'Antigravity selects reasoning effort as part of the model ID. Leave this field empty or choose a family pattern.');
    }
  } else {
    const editingExternalModels = Array.isArray(request.fieldPath)
      && request.fieldPath[0] === 'subagentCommands'
      && typeof request.fieldPath[1] === 'number'
      && request.fieldPath[2] === 'models';
    executor = editingExternalModels && externalExecutor && externalExecutor.models !== undefined
      ? { ...externalExecutor, models: sanitizeModelDraft(externalExecutor.models) }
      : externalExecutor;
    if (!executor) return response('unavailable', [], 'The selected executor is not configured.');
  }

  const budget = Number.isSafeInteger(request.deadlineAt) ? request.deadlineAt - Date.now() : INTROSPECTION_TIMEOUT_MS;
  const timeoutMs = Math.min(budget, MAXIMUM_INTROSPECTION_TIMEOUT_MS) - responseReserveMs;
  const probeOptions = {
    workspace: request.cwd,
    commandHost: request.commandHost,
    timeoutMs,
    attemptTimeoutMs: timeoutMs,
    maxTimeoutRetries: 0,
    budgetProfile: request.providerConfigValues?.budgetProfile,
    ...options,
    modelProfiles: sanitizeModelProfileDraft(options.modelProfiles ?? request.providerConfigValues?.modelProfiles),
    platform: request.platform,
  };
  let result;
  try {
    const introspect = key === 'native' ? introspectNativeExecutor : introspectExecutor;
    result = await introspect(executor, probeOptions);
  } catch (error) {
    if (!(error instanceof RuntimeError) || !['executorInvalid', 'adapterArgumentConflict'].includes(error.code)) throw error;
    return response('unavailable', [], undefined, [{ code: error.code, message: error.message }]);
  }

  const diagnostics = result.diagnostics.slice(0, 8).map(({ code, message }) => ({ code, message: shorten(message, 256) }));
  const { models, autoModels, legacyModels, message, missingStatus } = modelDirectory(executor, result, probeOptions);

  if (!effortProvider) {
    if (!models.length) return response(missingStatus, [], 'The executor lists no models.', diagnostics);
    if (objectProvider) {
      return response('ok', modelProfiles(executor, models, autoModels, request, probeOptions.budgetProfile), message, diagnostics);
    }
    const exactItems = models.map((model) => ({
      value: model.id,
      title: modelTitle(model),
      source: model.source,
      description: modelDescription(model),
      ...(model.isDefault && model.routingScope !== 'explicit-only' && { recommended: true }),
    }));
    const wildcardItems = isModelsCatalogIdField(request.fieldPath)
      ? buildWildcardModelSuggestions(executor, models)
      : [];
    const combined = [...exactItems, ...wildcardItems].slice(0, 128);
    return response('ok', combined, message, diagnostics);
  }

  // Scalar bounds and set members share the same menu of individual effort tokens.
  if (executor.adapter === 'antigravity' && typeof modelId === 'string' && isWildcardPattern(modelId)) {
    const matches = (family) => family.pattern.toLowerCase() === modelId.toLowerCase();
    const matchedFamily = groupAntigravityFamilies(models).families.find(matches)
      ?? groupAntigravityFamilies(legacyModels).families.find(matches);
    if (matchedFamily) {
      const source = matchedFamily.variants.every((v) => v.model.source === matchedFamily.variants[0].model.source)
        ? matchedFamily.variants[0].model.source
        : 'merged';
      const items = matchedFamily.variants.map(({ effort }) => ({
        value: effort,
        title: shorten(effort, 128),
        source,
        ...(request.kind === 'set' && !isUltra(effort) ? { recommended: true } : {}),
      }));
      return response('ok', items, undefined, diagnostics);
    }
  }

  const model = models.find((entry) => entry.id === (modelId ?? result.defaultModel))
    ?? legacyModels.find((entry) => entry.id === modelId);
  if (model?.effortSupport === 'none') {
    return response('not-applicable', [], 'The selected model does not support a separate reasoning effort. Leave this field empty.', diagnostics);
  }
  const efforts = model ? model.efforts : effectiveModelEfforts(undefined, result.supportedEfforts);
  if (!efforts?.length) return response(missingStatus, [], 'The executor lists no reasoning efforts for this model.', diagnostics);
  const defaultEffort = model?.defaultEffort
    ?? (!model && (modelId === undefined || result.defaultModel === undefined) ? result.defaultEffort : undefined);
  const source = model?.source ?? 'dynamic';
  const items = efforts.map((effort) => ({
    value: effort,
    title: shorten(effort, 128),
    source,
    ...(effort === defaultEffort && !(executor.adapter === 'codex' && isUltra(effort)) ? { recommended: true } : {}),
  }));
  return response('ok', items, model?.source === 'builtin' ? message : undefined, diagnostics);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    console.log(JSON.stringify(await suggest(JSON.parse(Buffer.concat(chunks).toString('utf8')))));
  } catch {
    console.log(JSON.stringify(response('unavailable', [], 'Could not read the executor configuration or model directory.')));
  }
}
