import { cleanString, fail, object, RuntimeError } from '../runtime/contracts.mjs';
import { introspectExecutor, MAXIMUM_INTROSPECTION_TIMEOUT_MS, validateConfiguredModels, validateModelProfiles } from './models.mjs';
import { CAPABILITY_TIERS, matchModelPattern } from './model-policy.mjs';
import { effortKey } from './effort-policy.mjs';
import { effectiveModelEfforts, executorPresentation } from './presentation.mjs';
import { INTROSPECTION_TIMEOUT_MS } from './process.mjs';

const byteLimit = 32 * 1024;
const escape = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const labelValue = (text) => escape(text).replaceAll('[', '&#91;').replaceAll(']', '&#93;');
const attribute = (text) => escape(text).replaceAll('"', '&quot;');
const truncation = { code: 'introspectionTruncated', message: 'The model directory exceeded the output limit. Remaining items were omitted.' };

function formatTierMap(tierMap) {
  if (!tierMap || typeof tierMap !== 'object') return '';
  return CAPABILITY_TIERS
    .filter((tier) => typeof tierMap[tier] === 'string' && tierMap[tier].length > 0)
    .map((tier) => `${tier}:${labelValue(tierMap[tier])}`)
    .join(',');
}

function formatEffortTokens(efforts, formatter) {
  const formatted = efforts.map(formatter);
  if (formatted.length === 1 && (formatted[0] === 'none' || formatted[0] === 'unknown')) {
    return [`"${formatted[0]}"`];
  }
  return formatted;
}

function modelEffortMenu(model, result) {
  const efforts = effectiveModelEfforts(model, result.supportedEfforts);
  return {
    efforts: model.effortSupport === 'separate' && efforts?.length ? formatEffortTokens(efforts, labelValue) : undefined,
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

function formatBounds({ minEffort, maxEffort }) {
  if (!minEffort) return '<=' + labelValue(maxEffort);
  if (!maxEffort) return '>=' + labelValue(minEffort);
  return effortKey(minEffort) === effortKey(maxEffort) ? labelValue(minEffort) : labelValue(minEffort) + '..' + labelValue(maxEffort);
}

function formatModelLine(model, result, { includeOrigin, tag, maxDesc, common }) {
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
  return labelValue(model.id)
    + (model.isDefault ? ' [default]' : '')
    + (tag ? ` [${tag}]` : '')
    + (includeOrigin && model.origin ? ` [origin=${model.origin}]` : '')
    + (model.tiers?.length ? ` [tiers=${model.tiers.map(labelValue).join(',')}]` : '')
    + (model.effortBounds ? ` [effort_bounds=${formatBounds(model.effortBounds)}]` : '')
    + (effortLabel ? ` [efforts=${effortLabel}]` : '')
    + (tierLabel ? ` [tier_efforts=${tierLabel}]` : '')
    + (model.defaultEffort && model.defaultEffort !== result.defaultEffort ? ` [default_effort=${labelValue(model.defaultEffort)}]` : '')
    + (model.strengths ? ` [strengths=${labelValue(model.strengths)}]` : '')
    + (model.avoid ? ` [avoid=${labelValue(model.avoid)}]` : '')
    + (model.reason ? ` [reason=${labelValue(model.reason)}]` : '')
    + (description ? ` — ${labelValue(description)}` : '');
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

function appendModels(lines, result, { includeExplicit, includeLegacy }, { batch = false } = {}) {
  const models = result.models;
  const explicit = includeExplicit ? result.explicitOnlyModels ?? [] : [];
  const legacy = includeLegacy ? result.legacyModels : [];
  const common = commonEffortMenu([...models, ...explicit, ...legacy], result);
  const headerEfforts = common?.efforts
    ?? (!batch && result.supportedEfforts?.length ? formatEffortTokens(result.supportedEfforts, escape) : undefined);
  if (headerEfforts?.length) lines.push('efforts: ' + headerEfforts.join(', '));
  if (common?.tierEfforts) lines.push('tier_efforts: ' + common.tierEfforts);
  const format = { includeOrigin: !batch, maxDesc: batch ? 96 : undefined, common };
  if (!batch) lines.push('<models>');
  for (const model of models) {
    lines.push(formatModelLine(model, result, format));
  }
  for (const model of explicit) {
    lines.push(formatModelLine(model, result, { ...format, tag: 'scope=explicit-only' }));
  }
  for (const model of legacy) {
    lines.push(formatModelLine(model, result, { ...format, tag: 'legacy' }));
  }
  if (!batch) lines.push('</models>');
  const summaryItems = explicitSummaryItems(result, includeExplicit);
  if (summaryItems.length) lines.push('explicit_only_models: ' + summaryItems.map(escape).join(', '));
  if (!includeLegacy && result.legacyModels.length) lines.push('legacy_models: ' + result.legacyModels.map(({ id }) => escape(id)).join(', '));
}

function directoryText(result, request) {
  const lines = [
    `executor ${escape(result.executor)} adapter=${escape(result.adapter)} source=${result.source} environment=${result.environment}`
    + (result.platform ? ` platform=${escape(result.platform)}` : '')
    + (result.defaultModel ? ` default_model=${escape(result.defaultModel)}` : '')
    + (result.defaultEffort ? ` default_effort=${escape(result.defaultEffort)}` : ''),
  ];
  if (result.description) lines.push('description: ' + escape(result.description));
  appendModels(lines, result, request);
  lines.push(...result.diagnostics.map(diagnosticText));
  return lines.join('\n');
}

function diagnosticText(d) {
  return `<diagnostic code="${escape(d.code)}"${d.severity ? ` severity="${escape(d.severity)}"` : ''}>${escape(d.message)}</diagnostic>`;
}

function dropOptionalNotes(result) {
  const fields = ['displayName', 'description', 'strengths', 'avoid', 'reason'];
  let changed = Boolean(result.description);
  delete result.description;
  for (const model of result.models) {
    for (const field of fields) {
      if (model[field] === undefined) continue;
      delete model[field];
      changed = true;
    }
  }
  return changed;
}

function dropSecondaryDiagnostics(result) {
  const retained = result.diagnostics.filter((entry, i) => i === 0 || entry === truncation);
  if (retained.length === result.diagnostics.length) return false;
  result.diagnostics = retained;
  return true;
}

function shortenPrimaryDiagnostic(result) {
  const primary = result.diagnostics[0];
  if (!primary || [...primary.message].length <= 96) return false;
  primary.message = [...primary.message].slice(0, 96).join('') + '…';
  delete primary.field;
  return true;
}

function boundedDirectory(result, request) {
  const render = () => (request.json ? JSON.stringify(result) : directoryText(result, request)) + '\n';
  const output = render();
  if (Buffer.byteLength(output) <= byteLimit) return output;
  const exceedsLimit = () => Buffer.byteLength(render()) > byteLimit;
  if (!result.diagnostics.includes(truncation)) result.diagnostics.push(truncation);
  while (result.legacyModels.length && exceedsLimit()) result.legacyModels.pop();
  while (result.explicitOnlyModels?.length && exceedsLimit()) {
    result.explicitOnlyModels.pop();
    if (!result.explicitOnlyModels.length) delete result.explicitOnlyModels;
  }
  if (exceedsLimit() && result.explicitOnlyRules) delete result.explicitOnlyRules;
  // Keep the leading cause and fallback advice, together with the truncation notice.
  while (result.diagnostics.length > 3 && exceedsLimit()) result.diagnostics.splice(-2, 1);
  // Drop non-default models first so the default model survives truncation.
  while (exceedsLimit()) {
    const removableIndex = result.models.findLastIndex((model) => !model.isDefault);
    if (removableIndex === -1) break;
    result.models.splice(removableIndex, 1);
  }
  if (exceedsLimit()) delete result.supportedEfforts;
  if (exceedsLimit()) dropOptionalNotes(result);
  if (exceedsLimit()) dropSecondaryDiagnostics(result);
  if (exceedsLimit()) shortenPrimaryDiagnostic(result);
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

function batchDirectoryText(result, request) {
  const lines = [
    `<executor_directory key="${attribute(result.executor)}" adapter="${attribute(result.adapter)}" scope="${result.routingScope}" source="${result.source}" environment="${result.environment}"`
    + (result.defaultModel ? ` default_model="${attribute(result.defaultModel)}"` : '')
    + (result.defaultEffort ? ` default_effort="${attribute(result.defaultEffort)}"` : '') + '>',
  ];
  if (result.description) lines.push('description: ' + escape([...result.description].slice(0, 160).join('')));
  appendModels(lines, result, request, { batch: true });
  return [...lines, ...result.diagnostics.map(diagnosticText), '</executor_directory>'].join('\n');
}

function boundedBatch(platform, results, request) {
  const { json } = request;
  const prefix = json ? JSON.stringify({ schemaVersion: 1, kind: 'subagent-inspect-batch', platform, results: [] }).slice(0, -2) : '';
  const suffix = json ? ']}\n' : '\n';
  const render = json ? (result) => JSON.stringify(result) : (result) => batchDirectoryText(result, request);
  if (!results.length) return json ? prefix + suffix : 'No auto-scope external executors configured.\n';
  const parts = results.map(render);
  const sizes = parts.map((part) => Buffer.byteLength(part));
  let bytes = Buffer.byteLength(prefix + suffix) + sizes.reduce((sum, size) => sum + size, 0) + parts.length - 1;
  const exceeds = () => bytes > byteLimit;
  function update(i) {
    const result = results[i];
    if (!result.diagnostics.includes(truncation)) result.diagnostics.push(truncation);
    parts[i] = render(result);
    const size = Buffer.byteLength(parts[i]);
    bytes += size - sizes[i];
    sizes[i] = size;
  }
  // Exhaust legacy lists across all targets before dropping any explicit-only entries.
  for (const [i, result] of results.entries()) {
    if (!exceeds()) break;
    if (result.legacyModels.length) {
      result.legacyModels = [];
      update(i);
    }
  }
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
    update(longest);
  }
  // Defaults and each leading diagnostic survive. Only after exhausting other
  // model rows may we discard secondary diagnostics or optional prose.
  for (const [i, result] of results.entries()) {
    if (!exceeds()) break;
    if (dropSecondaryDiagnostics(result)) update(i);
    if (!exceeds()) break;
    if (dropOptionalNotes(result)) update(i);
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
    if (shortenPrimaryDiagnostic(result)) update(i);
  }
  if (exceeds()) fail('introspectionOutputTooLarge', 'The required executor identities and default model directories exceed the output limit. Inspect fewer targets.');
  return prefix + parts.join(json ? ',' : '\n') + suffix;
}

export async function inspectRegistry(commands, request, options) {
  const { env, platform } = options;
  if (!Array.isArray(commands) || commands.some((entry) => !object(entry) || !cleanString(entry.key) || entry.key === 'native')
    || new Set(commands.map((entry) => entry.key)).size !== commands.length) fail('registryInvalid', 'Configure unique external executor keys.');
  const executors = request.executors ?? [];
  if ((request.includeExplicit || request.includeLegacy) && (request.all || !executors.length)) {
    fail('argumentsInvalid', '--include-explicit and --include-legacy require --executor KEY and cannot be combined with --all.');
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
  validateModelProfiles(options.modelProfiles);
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
  const probeOptions = {
    ...options,
    timeoutMs: options.timeoutMs ?? MAXIMUM_INTROSPECTION_TIMEOUT_MS,
    attemptTimeoutMs: options.attemptTimeoutMs ?? INTROSPECTION_TIMEOUT_MS,
    budgetProfile: options.budgetProfile ?? 'balanced',
  };
  if (!request.all && targets.length === 1) {
    return boundedDirectory(await introspectExecutor(targets[0], probeOptions), request);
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
      source: 'unavailable', environment: 'unavailable', models: [], legacyModels: [], diagnostics: [diagnostic] };
  });
  return boundedBatch(platform, results, request);
}
