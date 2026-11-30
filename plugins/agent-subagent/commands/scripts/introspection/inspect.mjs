import { cleanString, fail, object } from '../runtime/contracts.mjs';
import { introspectExecutor, validateConfiguredModels } from './models.mjs';
import { effectiveModelEfforts, executorPresentation } from './presentation.mjs';
import { INTROSPECTION_TIMEOUT_MS } from './process.mjs';

const byteLimit = 32 * 1024;
const escape = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const attribute = (text) => escape(text).replaceAll('"', '&quot;');
const truncation = { code: 'introspectionTruncated', message: 'The model directory exceeded the output limit. Remaining items were omitted.' };
const nativeAdapters = new Map([['codex', 'codex'], ['claude', 'claude-code'], ['antigravity', 'antigravity']]);

function directoryText(result) {
  const lines = [
    `executor ${escape(result.executor)} adapter=${escape(result.adapter)} source=${result.source} environment=${result.environment}`
    + (result.platform ? ` platform=${escape(result.platform)}` : '')
    + (result.defaultModel ? ` default_model=${escape(result.defaultModel)}` : '') + (result.defaultEffort ? ` default_effort=${escape(result.defaultEffort)}` : ''),
  ];
  if (result.description) lines.push('description: ' + escape(result.description));
  if (result.supportedEfforts?.length) lines.push('efforts: ' + result.supportedEfforts.map(escape).join(', '));
  lines.push('<models>');
  for (const m of result.models) lines.push(escape(m.id) + (m.isDefault ? ' [default]' : '')
    + (m.origin ? ' [origin=' + m.origin + ']' : '')
    + (m.effortSupport === 'none' ? ' [efforts=none]' : m.effortSupport === 'separate'
      ? ' [efforts=' + effectiveModelEfforts(m, result.supportedEfforts).map(escape).join(',') + ']' : '')
    + (m.defaultEffort ? ' [default_effort=' + escape(m.defaultEffort) + ']' : '')
    + (m.displayName || m.description ? ' — ' + [m.displayName, m.description].filter(Boolean).map(escape).join(' — ') : ''));
  lines.push('</models>');
  lines.push(...result.diagnostics.map(diagnosticText));
  return lines.join('\n');
}

function diagnosticText(d) {
  return `<diagnostic code="${escape(d.code)}"${d.severity ? ` severity="${escape(d.severity)}"` : ''}>${escape(d.message)}</diagnostic>`;
}

function boundedDirectory(result, json) {
  const render = () => (json ? JSON.stringify(result) : directoryText(result)) + '\n';
  const output = render();
  if (Buffer.byteLength(output) <= byteLimit) return output;
  const exceedsLimit = () => Buffer.byteLength(render()) > byteLimit;
  result.diagnostics.push(truncation);
  // Keep the leading cause and fallback advice, together with the truncation notice.
  while (result.diagnostics.length > 3 && exceedsLimit()) result.diagnostics.splice(-2, 1);
  while (result.models.length && exceedsLimit()) {
    const removed = result.models.pop();
    if (removed.id === result.defaultModel) {
      delete result.defaultModel;
      delete result.defaultEffort;
    }
  }
  if (exceedsLimit()) delete result.supportedEfforts;
  if (exceedsLimit()) delete result.description;
  if (exceedsLimit()) result.executor = '[omitted]';
  return render();
}

function batchDirectoryText(result) {
  const lines = [
    `<executor_directory key="${attribute(result.executor)}" adapter="${attribute(result.adapter)}" scope="${result.routingScope}" source="${result.source}" environment="${result.environment}"`
    + (result.defaultModel ? ` default_model="${attribute(result.defaultModel)}"` : '')
    + (result.defaultEffort ? ` default_effort="${attribute(result.defaultEffort)}"` : '') + '>',
  ];
  for (const model of result.models) {
    const description = [...[model.displayName, model.description].filter(Boolean).join(' — ')].slice(0, 96).join('');
    const efforts = effectiveModelEfforts(model, result.supportedEfforts);
    lines.push(escape(model.id) + (model.isDefault ? ' [default]' : '')
      + (model.effortSupport === 'none' ? ' [efforts=none]' : model.effortSupport === 'separate' && efforts?.length
        ? ' [efforts=' + efforts.map(escape).join(',') + ']' : '')
      + (description ? ' — ' + escape(description) : ''));
  }
  return [...lines, ...result.diagnostics.map(diagnosticText), '</executor_directory>'].join('\n');
}

function boundedBatch(platform, results, json) {
  const prefix = json ? JSON.stringify({ schemaVersion: 1, kind: 'subagent-inspect-batch', platform, results: [] }).slice(0, -2) : '';
  const suffix = json ? ']}\n' : '\n';
  const render = json ? (result) => JSON.stringify(result) : batchDirectoryText;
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
        if (!Array.isArray(model.efforts) && model.effortSupport === 'separate') model.effortSupport = 'unknown';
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

function unavailableNative(platform) {
  return { executor: 'native', adapter: platform, platform, source: 'unavailable', environment: 'skipped', models: [],
    diagnostics: [{ code: 'nativeIntrospectionUnsupported', message: 'No read-only native model probe is implemented for this platform.' }] };
}

async function inspectTarget(target, options) {
  if (target.key !== 'native') return introspectExecutor(target, options);
  return nativeAdapters.has(options.platform)
    ? { ...await introspectExecutor(target, options), platform: options.platform }
    : unavailableNative(options.platform);
}

export async function inspectRegistry(commands, request, options) {
  const { env, platform } = options;
  if (!Array.isArray(commands) || commands.some((entry) => !object(entry) || !cleanString(entry.key) || entry.key === 'native')
    || new Set(commands.map((entry) => entry.key)).size !== commands.length) fail('registryInvalid', 'Configure unique external executor keys.');
  for (const executor of commands) validateConfiguredModels(executor);
  const executors = request.executors ?? [];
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
  const native = { key: 'native', adapter: nativeAdapters.get(platform) ?? platform, modelsPolicy: 'merge', models: [] };
  const targets = request.all
    ? [...(request.includeNative ? [native] : []), ...commands.filter((entry) => entry.routingScope !== 'explicit-only')]
    : executors.map((key) => {
      const target = key === 'native' ? native : commands.find((entry) => entry.key === key);
      if (!target) fail('executorUnknown', 'The selected executor is not configured.');
      return target;
    });
  const probeOptions = { ...options, timeoutMs: INTROSPECTION_TIMEOUT_MS };
  if (!request.all && targets.length === 1) {
    return boundedDirectory(await inspectTarget(targets[0], probeOptions), request.json);
  }
  const settled = await Promise.allSettled(targets.map((target) => inspectTarget(target, probeOptions)));
  const results = settled.map((outcome, i) => {
    const target = targets[i];
    const result = outcome.status === 'fulfilled' ? outcome.value
      : { executor: executorPresentation(target, env).display(target.key), adapter: target.adapter,
        source: 'unavailable', environment: 'unavailable', models: [],
        diagnostics: [{ code: 'introspectionFailed', message: 'The backend probe could not finish.' }],
        ...(target.key === 'native' && { platform }) };
    return { ...result, routingScope: target.routingScope ?? 'auto' };
  });
  return boundedBatch(platform, results, request.json);
}
