import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { cleanString, code, fail, fields, identifier, object, RuntimeError } from '../runtime/contracts.mjs';
import { resolveAdapterEnvironment } from '../runtime/adapter-environment.mjs';
import { safePath } from '../runtime/safe-path.mjs';
import { managedCommandInvocation, managedLaunch, validateCommandHost, validateCommandHostCoordinates } from '../runtime/managed-host.mjs';
import { runBuiltinIntrospection } from './builtin.mjs';
import { INTROSPECTION_TIMEOUT_MS, resolveProbeExecutable, runProbeProcess } from './process.mjs';
import { boundedText, isIntrospectionResponse, validEfforts } from './protocol.mjs';
import { presentIntrospectionFrame, presentModel, executorPresentation } from './presentation.mjs';
import { buildEffectiveCatalog, CAPABILITY_TIERS, MODEL_ROUTING_SCOPES } from './model-policy.mjs';

const builtinAdapters = new Set(['codex', 'claude-code', 'antigravity']);
const nativeAdapters = new Map([['codex', 'codex'], ['claude', 'claude-code'], ['antigravity', 'antigravity']]);
const diagnostic = (code, message) => ({ code, message });
const fallback = 'You may omit --model and --reasoning-effort to use backend defaults.';
export const MAXIMUM_INTROSPECTION_TIMEOUT_MS = 30_000;

function validTiers(tiers) {
  return Array.isArray(tiers)
    && tiers.length >= 1
    && tiers.length <= CAPABILITY_TIERS.length
    && tiers.every((tier) => CAPABILITY_TIERS.includes(tier))
    && new Set(tiers).size === tiers.length;
}

export function validModelCatalogItem(m) {
  return fields(m, ['id', 'routingScope', 'tiers', 'description', 'efforts', 'default', 'defaultEffort'])
    && identifier(m.id)
    && (m.routingScope === undefined || MODEL_ROUTING_SCOPES.includes(m.routingScope))
    && (m.tiers === undefined || validTiers(m.tiers))
    && (m.description === undefined || boundedText(m.description, 512))
    && (m.efforts === undefined || validEfforts(m.efforts))
    && (m.default === undefined || typeof m.default === 'boolean')
    && (m.defaultEffort === undefined || (identifier(m.defaultEffort) && boundedText(m.defaultEffort, 64)));
}

export function validateModelCatalogItems(models) {
  if (!Array.isArray(models) || models.length > 64 || models.some((m) => !validModelCatalogItem(m))
    || new Set(models.map((m) => m.id)).size !== models.length) {
    fail('executorInvalid', 'Configure at most 64 structurally valid model entries with unique IDs and valid effort identifiers.');
  }
}

export function validateConfiguredModels(executor) {
  if (!object(executor) || (!builtinAdapters.has(executor.adapter) && !['custom', 'custom-managed'].includes(executor.adapter))) {
    fail('executorInvalid', 'Update the executor to the current adapter configuration and sync.', ['config', 'sync']);
  }
  const { models = [], modelsPolicy = 'merge', routingScope = 'auto' } = executor;
  if (!['auto', 'explicit-only'].includes(routingScope)) {
    fail('executorInvalid', 'routingScope must be auto or explicit-only.', ['config', 'sync']);
  }
  if (!['override', 'merge'].includes(modelsPolicy)) {
    fail('executorInvalid', 'Configure modelsPolicy as override or merge.');
  }
  validateModelCatalogItems(models);
}

// Config-time TUI suggestion helpers only; runtime inspect targets external executors.
export function nativeExecutor(platform, nativeConfig = {}) {
  if (nativeConfig !== undefined && (!object(nativeConfig) || !fields(nativeConfig, ['modelsPolicy', 'models']))) {
    return { key: 'native', adapter: nativeAdapters.get(platform) ?? platform, modelsPolicy: null, models: null };
  }
  const modelsPolicy = nativeConfig?.modelsPolicy ?? 'merge';
  const models = nativeConfig?.models ?? [];
  return { key: 'native', adapter: nativeAdapters.get(platform) ?? platform, modelsPolicy, models };
}

export async function introspectNativeExecutor(executor, options) {
  if (nativeAdapters.has(options.platform)) return introspectExecutor(executor, options);
  const { models = [], modelsPolicy = 'merge' } = executor ?? {};
  if (!['override', 'merge'].includes(modelsPolicy)) {
    fail('executorInvalid', 'Configure modelsPolicy as override or merge.');
  }
  validateModelCatalogItems(models);
  const result = presentDirectory(executor, options.env ?? process.env, undefined, undefined, 'skipped', options.budgetProfile);
  return {
    ...result,
    diagnostics: [
      diagnostic('nativeIntrospectionUnsupported', 'No read-only native model probe is implemented for this platform.'),
      ...result.diagnostics.filter(({ code }) => code !== 'introspectionNoModels'),
    ],
  };
}

async function probeExecutor(executor, workspace, environment, hostEnvironment, options) {
  const request = { protocolVersion: 6, type: 'introspect', executor: executor.key, workspace, args: executor.args ?? [] };
  if (executor.adapter === 'codex') {
    request.codex = {
      cliSource: executor.codexCliSource ?? 'auto',
      bypassHookTrust: executor.codexBypassHookTrust ?? false,
      ...(executor.codexProfile ? { profile: executor.codexProfile } : {}),
    };
  }
  if (builtinAdapters.has(executor.adapter)) return runBuiltinIntrospection(executor.adapter, request, environment, options);

  let invocation;
  if (executor.adapter === 'custom-managed') {
    const host = options.commandHost === undefined ? await validateCommandHost(hostEnvironment)
      : await validateCommandHostCoordinates(options.commandHost);
    const binding = await managedLaunch(host, executor.commandId, hostEnvironment, workspace, executor.subcommand, { signal: options.signal });
    invocation = managedCommandInvocation(host, binding);
    environment = { ...environment, AW_HOME: host.awHome };
  } else if (executor.adapter === 'custom' && cleanString(executor.command) && path.isAbsolute(executor.command)
    && (executor.entrypoint === undefined || (cleanString(executor.entrypoint) && path.isAbsolute(executor.entrypoint)))) {
    const entrypoint = executor.entrypoint === undefined ? undefined : path.normalize(executor.entrypoint);
    if (entrypoint !== undefined) {
      await safePath(entrypoint);
      await access(entrypoint, constants.R_OK).catch(() => fail('pathMissing', 'The configured adapter entrypoint is missing or unreadable.'));
    }
    invocation = await resolveProbeExecutable(executor.command, entrypoint === undefined ? [] : [entrypoint], { cwd: workspace, env: environment });
  } else fail('executorInvalid', 'Select a supported adapter and configure its executable.');
  const result = await runProbeProcess(invocation, {
    cwd: workspace, env: environment, ...options, input: JSON.stringify(request) + '\n',
  });
  if (result.code !== 0) return undefined;
  return JSON.parse(result.stdout);
}

export function hasModelOverride(executor) {
  return executor.modelsPolicy === 'override';
}

export async function introspectExecutor(executor, {
  workspace = process.cwd(), env = process.env, probe = probeExecutor, containment, signal, commandHost,
  timeoutMs = INTROSPECTION_TIMEOUT_MS, budgetProfile = 'balanced',
} = {}) {
  validateConfiguredModels(executor);
  let frame;
  let failure;
  let environment = 'skipped';
  if (!hasModelOverride(executor)) {
    try {
      const prepared = resolveAdapterEnvironment(env, executor);
      const childEnv = Object.fromEntries(Object.entries(prepared.environment).filter(([key]) => !/^AW_(NATIVE|COMMAND|PLUGIN|SUBAGENT)_/i.test(key)));
      if (timeoutMs <= 0) fail('introspectionTimeout', 'The read-only probe deadline has already been reached.');
      const deadline = AbortSignal.timeout(Math.min(timeoutMs, MAXIMUM_INTROSPECTION_TIMEOUT_MS));
      frame = await probe(executor, workspace, childEnv, env, {
        containment, signal: signal ? AbortSignal.any([signal, deadline]) : deadline, commandHost,
      });
      if (!isIntrospectionResponse(frame)) {
        frame = undefined;
        failure = diagnostic('introspectionUnsupported', 'The adapter did not return a supported model directory.');
      } else if (frame.environment.status === 'unavailable') {
        environment = 'unavailable';
        failure = diagnostic(frame.environment.code, 'The backend environment is unavailable.');
      } else if (frame.status === 'unsupported') {
        failure = diagnostic('introspectionUnsupported', 'The adapter does not support model inspection.');
      } else environment = 'available';
    } catch (error) {
      const unsupported = !builtinAdapters.has(executor.adapter) && (error instanceof SyntaxError || error?.code === 'protocolInvalid');
      if (unsupported) {
        failure = diagnostic('introspectionUnsupported', 'The adapter does not support model inspection.');
      } else {
        environment = 'unavailable';
        const timedOut = error?.name === 'TimeoutError' || error?.code === 'introspectionTimeout';
        const failureCode = timedOut ? 'introspectionTimeout'
          : error instanceof RuntimeError && code(error.code) ? error.code : 'introspectionFailed';
        failure = diagnostic(failureCode, 'The backend probe could not finish.');
      }
    }
  }
  return presentDirectory(executor, env, frame, failure, environment, budgetProfile);
}

function presentDirectory(executor, env, frame, failure, environment, budgetProfile = 'balanced') {
  const configured = executor.models ?? [];
  const presentation = executorPresentation(executor, env);
  const safeFrame = frame && presentIntrospectionFrame(frame, presentation);
  const dynamic = environment === 'available' ? safeFrame : undefined;
  const supportedEfforts = dynamic?.supportedEfforts;

  const sanitizedConfigured = configured
    .map((configuredModel) => presentModel(configuredModel, presentation))
    .filter(Boolean);

  const catalog = buildEffectiveCatalog({
    adapter: executor.adapter,
    modelsPolicy: executor.modelsPolicy ?? 'merge',
    configuredModels: sanitizedConfigured,
    dynamicModels: dynamic?.models ?? [],
    supportedEfforts,
    budgetProfile,
  });

  const hasAnyModel = catalog.autoModels.length > 0 || catalog.explicitOnlyModels.length > 0;
  const isOverrideWhitelistEmpty = catalog.diagnostics.some((entry) => entry.code === 'introspectionOverrideWhitelistEmpty');

  let diagnostics = safeFrame?.diagnostics ?? [];
  if (failure) {
    const failureCode = presentation.diagnosticCode(failure.code);
    const causeIndex = frame?.diagnostics?.findIndex(({ code }) => code === failure.code) ?? -1;
    const cause = diagnostics[causeIndex] ?? diagnostic(failureCode, failure.message);
    diagnostics = [cause, ...diagnostics.filter(({ code }) => code !== failureCode)];
  }
  if (!hasAnyModel && environment !== 'unavailable' && !isOverrideWhitelistEmpty) {
    diagnostics.splice(failure ? 1 : 0, 0, diagnostic('introspectionNoModels', fallback));
  }
  diagnostics.push(...catalog.diagnostics);

  const defaultModel = catalog.defaultModel;
  const defaultEntry = catalog.autoModels.find((model) => model.id === defaultModel);
  const defaultEffort = defaultEntry?.defaultEffort
    ?? (defaultModel === undefined ? dynamic?.defaultEffort : undefined);

  const source = !hasAnyModel
    ? 'unavailable'
    : !dynamic?.models?.length
      ? 'configured'
      : catalog.merged
        ? 'merged'
        : 'dynamic';

  return {
    executor: presentation.display(executor.key),
    adapter: executor.adapter,
    source,
    environment,
    ...(executor.description ? { description: presentation.display(executor.description) } : {}),
    ...(defaultModel && { defaultModel }),
    ...(defaultEffort && { defaultEffort }),
    ...(supportedEfforts && { supportedEfforts }),
    models: catalog.autoModels,
    ...(catalog.explicitOnlyModels.length > 0 ? { explicitOnlyModels: catalog.explicitOnlyModels } : {}),
    ...(catalog.explicitOnlyRules.length > 0 ? { explicitOnlyRules: catalog.explicitOnlyRules } : {}),
    ...(catalog.families.length > 0 ? { families: catalog.families } : {}),
    diagnostics,
  };
}
