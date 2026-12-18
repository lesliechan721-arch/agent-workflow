import { ADAPTER_PROTOCOL_VERSION, BUILTIN_EXECUTION_ADAPTERS, code, configuredAcp, fail, fields, identifier,
  isCommandSubcommand, isPluginCommandSelector, object, RuntimeError, validAdapterOptions } from '../runtime/contracts.mjs';
import { resolveAdapterEnvironment } from '../runtime/adapter-environment.mjs';
import { managedCommandInvocation, managedLaunch, validateCommandHost, validateCommandHostCoordinates } from '../runtime/managed-host.mjs';
import { runBuiltinIntrospection, runNativeIntrospection } from './builtin.mjs';
import { INTROSPECTION_TIMEOUT_HINT, INTROSPECTION_TIMEOUT_MESSAGE, INTROSPECTION_TIMEOUT_MS, runProbeProcess } from './process.mjs';
import { boundedText, isIntrospectionResponse, validEfforts, validateIntrospectionRequest } from './protocol.mjs';
import { presentChannelModel, presentIntrospectionFrame, presentModelProfile, executorPresentation } from './presentation.mjs';
import { buildEffectiveCatalog, CAPABILITY_TIERS, MODEL_ROUTING_SCOPES } from './model-policy.mjs';

const NATIVE_INTROSPECTION_ADAPTERS = new Map([
  ['codex', 'codex'], ['claude', 'claude-code'], ['antigravity', 'antigravity'],
  ['opencode', 'opencode'], ['pi', 'pi'], ['grok', 'grok'], ['copilot', 'copilot'],
]);
const diagnostic = (code, message) => ({ code, message });
const isTimeoutCode = (value) => value === 'introspectionTimeout' || value === 'backendTimeout';
const fallback = 'You may omit --model and --reasoning-effort to use backend defaults.';
export const MAXIMUM_INTROSPECTION_TIMEOUT_MS = 30_000;

function validTiers(tiers) {
  return Array.isArray(tiers)
    && tiers.length >= 1
    && tiers.length <= CAPABILITY_TIERS.length
    && tiers.every((tier) => CAPABILITY_TIERS.includes(tier))
    && new Set(tiers).size === tiers.length;
}

const validEffort = (value) => identifier(value) && boundedText(value, 64);
const validNote = (value) => boundedText(value, 256) && value.length > 0;

export function validModelProfile(profile) {
  return fields(profile, ['id', 'tiers', 'minEffort', 'maxEffort', 'strengths', 'avoid'])
    && identifier(profile.id)
    && (profile.tiers === undefined || validTiers(profile.tiers))
    && ['minEffort', 'maxEffort'].every((key) => profile[key] === undefined || validEffort(profile[key]))
    && ['strengths', 'avoid'].every((key) => profile[key] === undefined || validNote(profile[key]));
}

export function validateModelProfiles(profiles = []) {
  if (!Array.isArray(profiles) || profiles.length > 64 || profiles.some((profile) => !validModelProfile(profile))
    || new Set(profiles.map(({ id }) => id)).size !== profiles.length) {
    fail('commandRuntimeConfigInvalid', 'Configure at most 64 valid modelProfiles with unique IDs.', ['config', 'sync']);
  }
}

export function validModelCatalogItem(m) {
  return fields(m, ['id', 'routingScope', 'reason', 'efforts', 'default', 'defaultEffort'])
    && identifier(m.id)
    && (m.routingScope === undefined || MODEL_ROUTING_SCOPES.includes(m.routingScope))
    && (m.reason === undefined || validNote(m.reason))
    && (m.efforts === undefined || (validEfforts(m.efforts) && m.efforts.length <= 16 && m.efforts.every(validEffort)))
    && (m.default === undefined || typeof m.default === 'boolean')
    && (m.defaultEffort === undefined || validEffort(m.defaultEffort));
}

export function validateModelCatalogItems(models) {
  if (!Array.isArray(models) || models.length > 64 || models.some((m) => !validModelCatalogItem(m))
    || new Set(models.map((m) => m.id)).size !== models.length) {
    fail('executorInvalid', 'Configure at most 64 structurally valid model entries with unique IDs and valid effort identifiers.');
  }
}

export function validateConfiguredModels(executor) {
  if (!object(executor) || (!BUILTIN_EXECUTION_ADAPTERS.has(executor.adapter) && executor.adapter !== 'plugin')) {
    fail('executorInvalid', 'Update the executor to the current adapter configuration and sync.', ['config', 'sync']);
  }
  if (executor.adapter === 'plugin') {
    if (!isPluginCommandSelector(executor.plugin) || !isCommandSubcommand(executor.subcommand)) {
      fail('executorInvalid', 'Select an installed source/plugin and a named subcommand.', ['config', 'sync']);
    }
    if (Object.hasOwn(executor, 'options') && !validAdapterOptions(executor.options)) {
      fail('executorInvalid', 'Configure at most 32 valid non-sensitive adapter options. Use envFrom for credentials.');
    }
  } else if (['plugin', 'subcommand', 'options'].some((key) => Object.hasOwn(executor, key))) {
    fail('executorInvalid', 'Plugin bindings and options require the plugin adapter.', ['config', 'sync']);
  }
  validateModelSettings(executor);
}

function validateModelSettings(executor) {
  const { models = [], modelsPolicy = 'merge', routingScope = 'auto' } = executor;
  if (!['auto', 'explicit-only'].includes(routingScope)) {
    fail('executorInvalid', 'routingScope must be auto or explicit-only.', ['config', 'sync']);
  }
  if (!['override', 'merge'].includes(modelsPolicy)) {
    fail('executorInvalid', 'Configure modelsPolicy as override or merge.');
  }
  validateModelCatalogItems(models);
}

// Config-time suggestion helpers only; runtime inspect targets external executors.
export function nativeExecutor(platform, nativeConfig = {}) {
  if (nativeConfig !== undefined && (!object(nativeConfig) || !fields(nativeConfig, ['modelsPolicy', 'models']))) {
    return { key: 'native', adapter: NATIVE_INTROSPECTION_ADAPTERS.get(platform) ?? platform, modelsPolicy: null, models: null };
  }
  const modelsPolicy = nativeConfig?.modelsPolicy ?? 'merge';
  const models = nativeConfig?.models ?? [];
  return { key: 'native', adapter: NATIVE_INTROSPECTION_ADAPTERS.get(platform) ?? platform, modelsPolicy, models };
}

export async function introspectNativeExecutor(executor, options) {
  validateModelSettings(executor);
  const adapter = NATIVE_INTROSPECTION_ADAPTERS.get(options.platform);
  if (adapter && executor.adapter === adapter) {
    const probe = BUILTIN_EXECUTION_ADAPTERS.has(adapter) ? probeExecutor
      : (_executor, workspace, environment, _hostEnvironment, options) =>
        runNativeIntrospection(adapter, workspace, environment, options);
    return inspectDirectory(executor, { probe, ...options });
  }
  const result = presentDirectory(executor, options.env ?? process.env, undefined, undefined, 'skipped', options);
  return {
    ...result,
    diagnostics: [
      diagnostic('nativeIntrospectionUnsupported', 'No read-only native model probe is implemented for this platform.'),
      ...result.diagnostics.filter(({ code }) => code !== 'introspectionNoModels'),
    ],
  };
}

async function probeExecutor(executor, workspace, environment, hostEnvironment, options) {
  const request = { protocolVersion: ADAPTER_PROTOCOL_VERSION, type: 'introspect', executor: executor.key, workspace, args: executor.args ?? [] };
  if (executor.adapter === 'codex') {
    request.codex = {
      cliSource: executor.codexCliSource ?? 'auto',
      bypassHookTrust: executor.codexBypassHookTrust ?? false,
      ...(executor.codexServiceTier === undefined ? {} : { serviceTier: executor.codexServiceTier }),
      ...(executor.codexProfile ? { profile: executor.codexProfile } : {}),
    };
  }
  if (executor.adapter === 'acp') request.acp = options.acp;
  if (BUILTIN_EXECUTION_ADAPTERS.has(executor.adapter)) return runBuiltinIntrospection(executor.adapter, request, environment, options);
  if (executor.options !== undefined) request.options = executor.options;
  validateIntrospectionRequest(request);
  const host = options.commandHost === undefined ? await validateCommandHost(hostEnvironment)
    : await validateCommandHostCoordinates(options.commandHost);
  const binding = await managedLaunch(host, executor.plugin, environment, workspace, executor.subcommand, {
    signal: options.signal,
    ...(options.managedHostFallbackTimeoutMs === undefined ? {} : { fallbackTimeoutMs: options.managedHostFallbackTimeoutMs }),
  });
  const invocation = managedCommandInvocation(host, binding);
  environment = { ...environment, AW_HOME: host.awHome };
  const result = await runProbeProcess(invocation, {
    cwd: workspace, env: environment, ...options, input: JSON.stringify(request) + '\n',
  });
  if (result.code !== 0) return undefined;
  return JSON.parse(result.stdout);
}

export function hasModelOverride(executor) {
  return executor.modelsPolicy === 'override';
}

export async function introspectExecutor(executor, options) {
  validateConfiguredModels(executor);
  const acp = configuredAcp(executor);
  return inspectDirectory(executor, { ...options, acp });
}

async function inspectDirectory(executor, {
  workspace = process.cwd(), env = process.env, probe = probeExecutor, containment, signal, commandHost,
  timeoutMs = MAXIMUM_INTROSPECTION_TIMEOUT_MS, attemptTimeoutMs = INTROSPECTION_TIMEOUT_MS,
  maxTimeoutRetries = 1, budgetProfile = 'balanced', modelProfiles, acp, managedHostFallbackTimeoutMs,
} = {}) {
  let frame;
  let failure;
  let environment = 'skipped';
  if (!hasModelOverride(executor)) {
    let childEnv;
    try {
      const prepared = resolveAdapterEnvironment(env, executor);
      childEnv = Object.fromEntries(Object.entries(prepared.environment).filter(([key]) => !/^AW_(NATIVE|COMMAND|PLUGIN|SUBAGENT)_/i.test(key)));
      if (!(timeoutMs > 0)) fail('introspectionTimeout', INTROSPECTION_TIMEOUT_MESSAGE);
    } catch (error) {
      environment = 'unavailable';
      const timedOut = error?.name === 'TimeoutError' || isTimeoutCode(error?.code);
      const failureCode = timedOut ? 'introspectionTimeout'
        : error instanceof RuntimeError && code(error.code) ? error.code : 'introspectionFailed';
      failure = diagnostic(failureCode, timedOut ? INTROSPECTION_TIMEOUT_MESSAGE : 'The backend probe could not finish.');
    }
    if (!failure) {
      const totalBudget = Math.min(timeoutMs, MAXIMUM_INTROSPECTION_TIMEOUT_MS);
      const totalDeadlineAt = Date.now() + totalBudget;
      const retries = Number.isInteger(maxTimeoutRetries) && maxTimeoutRetries > 0 ? maxTimeoutRetries : 0;
      const perAttemptLimit = Number.isFinite(attemptTimeoutMs) && attemptTimeoutMs > 0 ? attemptTimeoutMs : totalBudget;
      for (let attempt = 0; attempt <= retries; attempt++) {
        frame = undefined;
        failure = undefined;
        environment = 'skipped';
        const remaining = totalDeadlineAt - Date.now();
        if (remaining <= 0 || signal?.aborted) {
          environment = 'unavailable';
          failure = diagnostic('introspectionTimeout', INTROSPECTION_TIMEOUT_MESSAGE);
          break;
        }
        const attemptBudget = Math.min(perAttemptLimit, remaining);
        const attemptDeadline = AbortSignal.timeout(attemptBudget);
        let timedOut = false;
        try {
          frame = await probe(executor, workspace, childEnv, env, {
            containment, signal: signal ? AbortSignal.any([signal, attemptDeadline]) : attemptDeadline, commandHost, acp,
            ...(managedHostFallbackTimeoutMs === undefined ? {} : { managedHostFallbackTimeoutMs }),
          });
          if (!isIntrospectionResponse(frame)) {
            frame = undefined;
            failure = diagnostic('introspectionUnsupported', 'The adapter did not return a supported model directory.');
          } else if (frame.environment.status === 'unavailable') {
            environment = 'unavailable';
            timedOut = isTimeoutCode(frame.environment.code);
            failure = diagnostic(frame.environment.code, timedOut ? INTROSPECTION_TIMEOUT_MESSAGE : 'The backend environment is unavailable.');
          } else if (frame.status === 'unsupported' && acp?.inspectMode !== 'static') {
            failure = diagnostic('introspectionUnsupported', 'The adapter does not support model inspection.');
          } else {
            environment = 'available';
          }
        } catch (error) {
          const unsupported = executor.adapter === 'plugin' && (error instanceof SyntaxError || error?.code === 'protocolInvalid');
          if (unsupported) {
            failure = diagnostic('introspectionUnsupported', 'The adapter does not support model inspection.');
          } else {
            environment = 'unavailable';
            timedOut = error?.name === 'TimeoutError' || isTimeoutCode(error?.code);
            const failureCode = timedOut ? 'introspectionTimeout'
              : error instanceof RuntimeError && code(error.code) ? error.code : 'introspectionFailed';
            failure = diagnostic(failureCode, timedOut ? INTROSPECTION_TIMEOUT_MESSAGE : 'The backend probe could not finish.');
          }
        }
        const retryRemaining = totalDeadlineAt - Date.now();
        const exhaustedTotalBudget = attemptBudget === remaining && attemptDeadline.aborted;
        if (!timedOut || signal?.aborted || attempt >= retries || exhaustedTotalBudget || retryRemaining <= 0) break;
      }
    }
  }
  return presentDirectory(executor, env, frame, failure, environment, { budgetProfile, modelProfiles });
}

function presentDirectory(executor, env, frame, failure, environment, { budgetProfile, modelProfiles }) {
  const configured = executor.models ?? [];
  const presentation = executorPresentation(executor, env);
  const safeFrame = frame && presentIntrospectionFrame(frame, presentation);
  const dynamic = environment === 'available' ? safeFrame : undefined;
  const supportedEfforts = dynamic?.supportedEfforts;

  const catalog = buildEffectiveCatalog({
    adapter: executor.adapter,
    modelsPolicy: executor.modelsPolicy ?? 'merge',
    channelModels: configured.map((rule) => presentChannelModel(rule, presentation)).filter(Boolean),
    modelProfiles: Array.isArray(modelProfiles)
      ? modelProfiles.map((profile) => presentModelProfile(profile, presentation)).filter(Boolean) : [],
    dynamicModels: dynamic?.models ?? [],
    supportedEfforts,
    budgetProfile,
  });

  const hasAnyModel = catalog.autoModels.length > 0 || catalog.explicitOnlyModels.length > 0 || catalog.legacyModels.length > 0;
  const isOverrideWhitelistEmpty = catalog.diagnostics.some((entry) => entry.code === 'introspectionOverrideWhitelistEmpty');

  let diagnostics = safeFrame?.diagnostics ?? [];
  if (failure) {
    const failureCode = presentation.diagnosticCode(failure.code);
    const causeIndex = frame?.diagnostics?.findIndex(({ code }) => code === failure.code) ?? -1;
    let cause = diagnostics[causeIndex] ?? diagnostic(failureCode, failure.message);
    if (isTimeoutCode(failure.code) && diagnostics[causeIndex] && !cause.message.includes(INTROSPECTION_TIMEOUT_HINT)) {
      const prefix = cause.message.trimEnd();
      const suffix = /[.!?。！？]$/u.test(prefix) ? '' : '.';
      cause = { ...cause, message: prefix ? `${prefix}${suffix} ${INTROSPECTION_TIMEOUT_HINT}` : failure.message };
    }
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
    legacyModels: catalog.legacyModels,
    ...(catalog.explicitOnlyModels.length > 0 ? { explicitOnlyModels: catalog.explicitOnlyModels } : {}),
    ...(catalog.explicitOnlyRules.length > 0 ? { explicitOnlyRules: catalog.explicitOnlyRules } : {}),
    ...(catalog.families.length > 0 ? { families: catalog.families } : {}),
    diagnostics,
  };
}
