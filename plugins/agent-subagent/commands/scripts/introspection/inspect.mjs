import { cleanString, fail, object, RuntimeError } from '../runtime/contracts.mjs';
import { introspectExecutor, validateConfiguredModels } from './models.mjs';
import { CAPABILITY_TIERS, matchModelPattern } from './model-policy.mjs';
import { effectiveModelEfforts, executorPresentation } from './presentation.mjs';
import { INTROSPECTION_TIMEOUT_MS } from './process.mjs';

const byteLimit = 32 * 1024;
const escape = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const attribute = (text) => escape(text).replaceAll('"', '&quot;');
const truncation = { code: 'introspectionTruncated', message: 'The model directory exceeded the output limit. Remaining items were omitted.' };

function formatTierMap(tierMap) {
  if (!tierMap || typeof tierMap !== 'object') return '';
  return CAPABILITY_TIERS
    .filter((tier) => typeof tierMap[tier] === 'string' && tierMap[tier].length > 0)
    .map((tier) => `${tier}:${escape(tierMap[tier])}`)
    .join(',');
}

function modelDisplayEntries(result) {
  if (!result.families?.length) {
    return result.models.map((model) => ({ kind: 'model', model }));
  }
  const survivingById = new Map(result.models.map((model) => [model.id, model]));
  const familyByVariantId = new Map();
  for (const family of result.families) {
    for (const variant of family.variants) {
      familyByVariantId.set(variant.model.id, family);
    }
  }
  const emittedFamilies = new Set();
  const entries = [];
  for (const model of result.models) {
    const family = familyByVariantId.get(model.id);
    if (!family) {
      entries.push({ kind: 'model', model });
      continue;
    }
    if (emittedFamilies.has(family.id)) continue;
    emittedFamilies.add(family.id);
    const survivingVariants = family.variants.filter((variant) => survivingById.has(variant.model.id));
    if (survivingVariants.length >= 2) {
      entries.push({ kind: 'family', family: { ...family, variants: survivingVariants } });
    } else {
      for (const variant of survivingVariants) {
        entries.push({ kind: 'model', model: survivingById.get(variant.model.id) });
      }
    }
  }
  return entries;
}

function modelEffortMenu(model, result) {
  const efforts = effectiveModelEfforts(model, result.supportedEfforts);
  return {
    efforts: model.effortSupport === 'separate' && efforts?.length ? efforts.map(escape) : undefined,
    tierEfforts: formatTierMap(model.tierEfforts),
  };
}

function commonEffortMenu(models, result) {
  const counts = new Map();
  let unknownCount = 0;
  for (const model of models) {
    const menu = modelEffortMenu(model, result);
    if (!menu.efforts && !menu.tierEfforts) {
      if (model.effortSupport !== 'none') unknownCount++;
      continue;
    }
    const key = JSON.stringify(menu);
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { menu, count: 1 });
  }
  let common;
  for (const entry of counts.values()) {
    if (entry.count > (common?.count ?? 1)) common = entry;
  }
  return common && common.count > unknownCount ? common.menu : undefined;
}

function formatModelLine(model, result, { includeOrigin, scopeTag, maxDesc, common }) {
  const menu = modelEffortMenu(model, result);
  const efforts = menu.efforts?.join(',');
  const commonEfforts = common?.efforts?.join(',');
  const effortLabel = model.effortSupport === 'none' ? 'none'
    : efforts !== commonEfforts ? efforts ?? 'unknown' : undefined;
  const tierLabel = menu.tierEfforts !== (common?.tierEfforts ?? '')
    ? menu.tierEfforts || (efforts ? 'none' : undefined) : undefined;
  const rawDescription = [model.displayName, model.description].filter(Boolean).join(' — ');
  const description = maxDesc !== undefined && rawDescription
    ? [...rawDescription].slice(0, maxDesc).join('')
    : rawDescription;
  return escape(model.id)
    + (model.isDefault ? ' [default]' : '')
    + (scopeTag && model.routingScope === 'explicit-only' ? ' [scope=explicit-only]' : '')
    + (includeOrigin && model.origin ? ` [origin=${model.origin}]` : '')
    + (model.tiers?.length ? ` [tiers=${model.tiers.map(escape).join(',')}]` : '')
    + (effortLabel ? ` [efforts=${effortLabel}]` : '')
    + (tierLabel ? ` [tier_efforts=${tierLabel}]` : '')
    + (model.defaultEffort && model.defaultEffort !== result.defaultEffort ? ` [default_effort=${escape(model.defaultEffort)}]` : '')
    + (description ? ` — ${escape(description)}` : '');
}

function formatFamilyLine(family, { maxDesc } = {}) {
  const variantsText = family.variants
    .map((variant) => `${escape(variant.effort)}:${escape(variant.model.id)}`)
    .join(',');
  const tierVariantsText = formatTierMap(family.tierVariants);
  const rawTitle = family.title || '';
  const title = maxDesc !== undefined && rawTitle ? [...rawTitle].slice(0, maxDesc).join('') : rawTitle;
  return escape(family.pattern)
    + (family.isDefault ? ' [default]' : '')
    + ' [family]'
    + (family.tiers?.length ? ` [tiers=${family.tiers.map(escape).join(',')}]` : '')
    + ` [variants=${variantsText}]`
    + (tierVariantsText ? ` [tier_variants=${tierVariantsText}]` : '')
    + (title ? ` — ${escape(title)}` : '');
}

function explicitSummaryItems(result, includeExplicit) {
  const explicitModels = result.explicitOnlyModels ?? [];
  const explicitRules = result.explicitOnlyRules ?? [];
  const unmatchedRules = explicitRules.filter(
    (rule) => !explicitModels.some((model) => matchModelPattern(rule, model.id) !== null),
  );
  if (includeExplicit) return unmatchedRules;
  return [...explicitModels.map((model) => model.id), ...unmatchedRules];
}

function appendModels(lines, result, includeExplicit, { batch = false } = {}) {
  const entries = modelDisplayEntries(result);
  const explicit = includeExplicit ? result.explicitOnlyModels ?? [] : [];
  const common = commonEffortMenu([...entries.flatMap((entry) => entry.model ? [entry.model] : []), ...explicit], result);
  const headerEfforts = common?.efforts ?? (!batch ? result.supportedEfforts?.map(escape) : undefined);
  if (headerEfforts?.length) lines.push('efforts: ' + headerEfforts.join(', '));
  if (common?.tierEfforts) lines.push('tier_efforts: ' + common.tierEfforts);
  const format = { includeOrigin: !batch, maxDesc: batch ? 96 : undefined, common };
  if (!batch) lines.push('<models>');
  for (const entry of entries) {
    lines.push(entry.kind === 'family' ? formatFamilyLine(entry.family, format) : formatModelLine(entry.model, result, format));
  }
  for (const model of explicit) {
    lines.push(formatModelLine(model, result, { ...format, scopeTag: true }));
  }
  if (!batch) lines.push('</models>');
  const summaryItems = explicitSummaryItems(result, includeExplicit);
  if (summaryItems.length) lines.push('explicit_only_models: ' + summaryItems.map(escape).join(', '));
}

function directoryText(result, includeExplicit = false) {
  const lines = [
    `executor ${escape(result.executor)} adapter=${escape(result.adapter)} source=${result.source} environment=${result.environment}`
    + (result.platform ? ` platform=${escape(result.platform)}` : '')
    + (result.defaultModel ? ` default_model=${escape(result.defaultModel)}` : '')
    + (result.defaultEffort ? ` default_effort=${escape(result.defaultEffort)}` : ''),
  ];
  if (result.description) lines.push('description: ' + escape(result.description));
  appendModels(lines, result, includeExplicit);
  lines.push(...result.diagnostics.map(diagnosticText));
  return lines.join('\n');
}

function diagnosticText(d) {
  return `<diagnostic code="${escape(d.code)}"${d.severity ? ` severity="${escape(d.severity)}"` : ''}>${escape(d.message)}</diagnostic>`;
}

function pruneFamiliesToModels(result) {
  if (!Array.isArray(result.families) || !result.families.length) return;
  const survivingIds = new Set(result.models.map((model) => model.id));
  const kept = result.families.filter((family) =>
    Array.isArray(family.variants)
    && family.variants.length >= 2
    && family.variants.every((variant) => survivingIds.has(variant.model?.id ?? variant.modelId)),
  );
  if (kept.length) result.families = kept;
  else delete result.families;
}

function boundedDirectory(result, json, includeExplicit = false) {
  const render = () => (json ? JSON.stringify(result) : directoryText(result, includeExplicit)) + '\n';
  const output = render();
  if (Buffer.byteLength(output) <= byteLimit) return output;
  const exceedsLimit = () => Buffer.byteLength(render()) > byteLimit;
  result.diagnostics.push(truncation);
  // Keep the leading cause and fallback advice, together with the truncation notice.
  while (result.diagnostics.length > 3 && exceedsLimit()) result.diagnostics.splice(-2, 1);
  // Drop optional explicit-only extras before touching auto models.
  while (result.explicitOnlyModels?.length && exceedsLimit()) {
    result.explicitOnlyModels.pop();
    if (!result.explicitOnlyModels.length) delete result.explicitOnlyModels;
  }
  if (exceedsLimit() && result.explicitOnlyRules) delete result.explicitOnlyRules;
  // Drop non-default models first so the default model survives truncation.
  while (exceedsLimit()) {
    const removableIndex = result.models.findLastIndex((model) => !model.isDefault);
    if (removableIndex === -1) break;
    result.models.splice(removableIndex, 1);
    pruneFamiliesToModels(result);
  }
  if (exceedsLimit() && result.families) delete result.families;
  if (exceedsLimit()) delete result.supportedEfforts;
  if (exceedsLimit()) delete result.description;
  if (exceedsLimit() && result.models.some((model) => model.description || model.displayName)) {
    for (const model of result.models) {
      delete model.description;
      delete model.displayName;
    }
  }
  while (result.models.length && exceedsLimit()) {
    const removed = result.models.pop();
    if (removed.id === result.defaultModel) {
      delete result.defaultModel;
      delete result.defaultEffort;
    }
  }
  if (exceedsLimit()) result.executor = '[omitted]';
  return render();
}

function batchDirectoryText(result, includeExplicit = false) {
  const lines = [
    `<executor_directory key="${attribute(result.executor)}" adapter="${attribute(result.adapter)}" scope="${result.routingScope}" source="${result.source}" environment="${result.environment}"`
    + (result.defaultModel ? ` default_model="${attribute(result.defaultModel)}"` : '')
    + (result.defaultEffort ? ` default_effort="${attribute(result.defaultEffort)}"` : '') + '>',
  ];
  if (result.description) lines.push('description: ' + escape([...result.description].slice(0, 160).join('')));
  appendModels(lines, result, includeExplicit, { batch: true });
  return [...lines, ...result.diagnostics.map(diagnosticText), '</executor_directory>'].join('\n');
}

function boundedBatch(platform, results, json, includeExplicit = false) {
  const prefix = json ? JSON.stringify({ schemaVersion: 1, kind: 'subagent-inspect-batch', platform, results: [] }).slice(0, -2) : '';
  const suffix = json ? ']}\n' : '\n';
  const render = json ? (result) => JSON.stringify(result) : (result) => batchDirectoryText(result, includeExplicit);
  if (!results.length) return json ? prefix + suffix : 'No auto-scope external executors configured.\n';
  const parts = results.map(render);
  const sizes = parts.map((part) => Buffer.byteLength(part));
  let bytes = Buffer.byteLength(prefix + suffix) + sizes.reduce((sum, size) => sum + size, 0) + parts.length - 1;
  const exceeds = () => bytes > byteLimit;
  function update(i) {
    const result = results[i];
    if (!result.diagnostics.some((entry) => entry.code === truncation.code)) result.diagnostics.push(truncation);
    parts[i] = render(result);
    const size = Buffer.byteLength(parts[i]);
    bytes += size - sizes[i];
    sizes[i] = size;
  }
  // Drop optional explicit-only lists before non-default auto models.
  for (const [i, result] of results.entries()) {
    if (!exceeds()) break;
    if (result.explicitOnlyModels || result.explicitOnlyRules) {
      delete result.explicitOnlyModels;
      delete result.explicitOnlyRules;
      update(i);
    }
  }
  // Remove one non-default model from the longest directory at a time. Ties
  // follow the request order, so large directories cannot starve other targets.
  const removable = (model) => !model.isDefault;
  while (exceeds()) {
    let longest = -1;
    for (const [i, result] of results.entries()) {
      if (!result.models.some(removable)) continue;
      if (longest === -1 || result.models.length > results[longest].models.length) longest = i;
    }
    if (longest === -1) break;
    const models = results[longest].models;
    models.splice(models.findLastIndex(removable), 1);
    pruneFamiliesToModels(results[longest]);
    update(longest);
  }
  // Defaults and each leading diagnostic survive. Only after exhausting other
  // model rows may we discard secondary diagnostics or optional prose.
  for (const [i, result] of results.entries()) {
    if (!exceeds()) break;
    if (result.families) {
      delete result.families;
      update(i);
    }
    if (!exceeds()) break;
    const secondary = result.diagnostics.slice(1).filter((entry) => entry.code !== truncation.code);
    if (secondary.length) {
      result.diagnostics = result.diagnostics.filter((entry, j) => j === 0 || entry.code === truncation.code);
      update(i);
    }
    if (!exceeds()) break;
    if (result.description || result.models.some((model) => model.description || model.displayName)) {
      delete result.description;
      for (const model of result.models) {
        delete model.description;
        delete model.displayName;
      }
      update(i);
    }
    if (!exceeds()) break;
    if (result.supportedEfforts !== undefined) {
      delete result.supportedEfforts;
      for (const model of result.models) {
        if (!Array.isArray(model.efforts) && model.effortSupport === 'separate') {
          model.effortSupport = 'unknown';
          delete model.tierEfforts;
        }
      }
      update(i);
    }
  }
  // A maximal primary message can itself be many KiB after encoding. Keep its
  // code and a readable prefix before concluding the identity/menu is too big.
  for (const [i, result] of results.entries()) {
    if (!exceeds()) break;
    const primary = result.diagnostics[0];
    if (primary && [...primary.message].length > 96) {
      primary.message = [...primary.message].slice(0, 96).join('') + '…';
      delete primary.field;
      update(i);
    }
  }
  if (exceeds()) fail('introspectionOutputTooLarge', 'The required executor identities and default model directories exceed the output limit. Inspect fewer targets.');
  return prefix + parts.join(json ? ',' : '\n') + suffix;
}

export async function inspectRegistry(commands, request, options) {
  const { env, platform } = options;
  if (!Array.isArray(commands) || commands.some((entry) => !object(entry) || !cleanString(entry.key) || entry.key === 'native')
    || new Set(commands.map((entry) => entry.key)).size !== commands.length) fail('registryInvalid', 'Configure unique external executor keys.');
  const executors = request.executors ?? [];
  const includeExplicit = request.includeExplicit === true;
  if (includeExplicit && (request.all || !executors.length)) {
    fail('argumentsInvalid', '--include-explicit requires --executor KEY and cannot be combined with --all.');
  }
  if (!request.all && !executors.length) {
    const lines = ['key\tadapter\trouting_scope\tmodels_policy\tstatic_models\tcommunication\tresume\tdescription'];
    for (const executor of commands) {
      const { display } = executorPresentation(executor, env);
      const line = [executor.key, executor.adapter, executor.routingScope ?? 'auto', executor.modelsPolicy ?? 'merge', executor.models?.length ?? 0,
        executor.communication ?? true, executor.resume ?? true, executor.description ?? '']
        .map(display).join('\t');
      if (Buffer.byteLength(lines.join('\n') + '\n' + line) > byteLimit - 64) { lines.push('Further executors omitted (output limit).'); break; }
      lines.push(line);
    }
    return (commands.length ? lines.join('\n') : 'No external executors configured.') + '\n';
  }
  const targets = request.all
    ? commands.filter((entry) => entry.routingScope !== 'explicit-only')
    : executors.map((key) => {
      if (key === 'native') fail('nativeUnsupported', 'Use the native host tools directly for native model enumeration.');
      const target = commands.find((entry) => entry.key === key);
      if (!target) fail('executorUnknown', 'The selected executor is not configured.');
      return target;
    });
  for (const target of targets) {
    validateConfiguredModels(target);
  }
  const probeOptions = { ...options, timeoutMs: INTROSPECTION_TIMEOUT_MS, budgetProfile: options.budgetProfile ?? 'balanced' };
  if (!request.all && targets.length === 1) {
    return boundedDirectory(await introspectExecutor(targets[0], probeOptions), request.json, includeExplicit);
  }
  const settled = await Promise.allSettled(targets.map((target) => introspectExecutor(target, probeOptions)));
  const results = settled.map((outcome, i) => {
    const target = targets[i];
    const routingScope = target.routingScope ?? 'auto';
    if (outcome.status === 'fulfilled') return { ...outcome.value, routingScope };
    const { display } = executorPresentation(target, env);
    const diagnostic = outcome.reason instanceof RuntimeError
      ? { code: outcome.reason.code, message: display(outcome.reason.message) }
      : { code: 'introspectionFailed', message: 'The backend probe could not finish.' };
    return { executor: display(target.key), adapter: target.adapter, routingScope,
      source: 'unavailable', environment: 'unavailable', models: [], diagnostics: [diagnostic] };
  });
  return boundedBatch(platform, results, request.json, includeExplicit);
}
