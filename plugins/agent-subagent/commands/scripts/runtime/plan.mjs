import path from 'node:path';
import { validateConfiguredModels } from '../introspection/models.mjs';
import {
  compareSpecificity,
  patternSpecificity,
  patternsOverlap,
  resolveChannelModelPolicy,
} from '../introspection/model-policy.mjs';
import { executorPresentation } from '../introspection/presentation.mjs';
import { cleanString, configuredAcp, fail, isCodexServiceTier, isPermissionMode } from './contracts.mjs';
import { checkCodexArguments } from '../adapters/codex-arguments.mjs';

export const ADAPTERS = Object.freeze({
  codex: { entrypoint: 'codex-v8.mjs' },
  'claude-code': { entrypoint: 'claude-code-v8.mjs' },
  pi: { entrypoint: 'pi-v8.mjs' },
  acp: { entrypoint: 'acp-v8.mjs' },
});
import { validateEnvironmentConfig } from './adapter-environment.mjs';
export { validateEnvironmentConfig } from './adapter-environment.mjs';
const plainObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

function checkEffort(executor, acp, execution, policy, env) {
  const { reasoningEffort } = execution;
  if (reasoningEffort === undefined) return;
  // Live menus can outgrow a merge fallback. An explicit opt-out always wins.
  const staticMenu = executor.modelsPolicy === 'override' || acp?.inspectMode === 'static';
  const rejects = (efforts) => Array.isArray(efforts) && (!efforts.length || staticMenu) && !efforts.includes(reasoningEffort);
  // All-star patterns tie on specificity. The first declaration of each field wins.
  // Override mode ignores wildcard metadata (only disabled bans constrain scope),
  // so wildcards never form a universal effort rule when --model is omitted.
  const universal = (rule) => /^\*+$/u.test(rule.id);
  const catchAll = policy || executor.modelsPolicy === 'override' ? [] : (executor.models ?? []).filter(universal);
  const efforts = policy ? policy.efforts : catchAll.find((rule) => Array.isArray(rule.efforts))?.efforts;
  if (!rejects(efforts)) return;
  // Without a model ID only a universal rule with no possible exception is conclusive.
  // Multi-layer overlapping wildcards fail open conservatively rather than solving
  // general wildcard set differences during CLI precheck.
  if (!policy) {
    const catchAllScope = catchAll.find((entry) => entry.routingScope)?.routingScope;
    const models = executor.models ?? [];
    const hasException = models.some((rule, index) => {
      if (universal(rule)) return false;
      if (!rule.id.includes('*')) {
        const resolved = resolveChannelModelPolicy(rule.id, executor);
        return resolved.routingScope !== 'disabled' && !rejects(resolved.efforts);
      }
      if (!Array.isArray(rule.efforts) || rejects(rule.efforts)) return false;
      if ((rule.routingScope ?? catchAllScope) !== 'disabled') return true;
      const ruleSpec = patternSpecificity(rule.id, index);
      return models.some((other, otherIndex) => {
        if (otherIndex === index || universal(other) || !other.id.includes('*')) return false;
        if (other.routingScope === undefined || other.routingScope === 'disabled') return false;
        const moreSpecific = compareSpecificity(patternSpecificity(other.id, otherIndex), ruleSpec) > 0;
        if (rule.routingScope === 'disabled' && !moreSpecific) return false;
        if (moreSpecific && Array.isArray(other.efforts) && rejects(other.efforts)) return false;
        return patternsOverlap(other.id, rule.id);
      });
    });
    if (hasException) return;
  }
  if (!efforts.length) {
    fail('reasoningEffortUnsupported', 'This model does not support an independent --reasoning-effort. Omit the option.');
  }
  const visible = efforts.filter(executorPresentation(executor, env).action);
  fail('reasoningEffortUnsupported', 'Unsupported --reasoning-effort for this model.'
    + (visible.length ? ` Allowed values: ${visible.join(', ')}.` : ''));
}

/** Select the caller's exact key. No role classification or fallback occurs here. */
export function selectExecution(snapshot, request, env = process.env) {
  if (!snapshot?.installedIdentity || !path.isAbsolute(snapshot.resourceRoot ?? '')) fail('runtimeSnapshotInvalid', 'The installed runtime is incomplete. Sync or reinstall agent-subagent.', ['sync', 'reinstall']);
  const executorKey = request.executor;
  if (!cleanString(executorKey)) fail('executorInvalid', 'The executor key must be a nonempty string.');
  if (executorKey === 'native') fail('nativeUnsupported', 'Use the native host tools directly for native execution.');
  const execution = { executor: executorKey };
  for (const key of ['model', 'reasoningEffort']) {
    if (request[key] === undefined) continue;
    if (!cleanString(request[key])) fail('parameterInvalid', 'Explicit model and effort must be nonempty strings.');
    execution[key] = request[key];
  }
  const commands = snapshot.values?.subagentCommands;
  if (!Array.isArray(commands) || commands.some((entry) => !plainObject(entry) || !cleanString(entry.key) || entry.key === 'native') || new Set(commands.map((entry) => entry.key)).size !== commands.length) fail('registryInvalid', 'The installed command registry has invalid or duplicate keys. Correct the registry and sync.', ['config', 'sync']);
  const executor = commands.find((entry) => entry.key === executorKey);
  if (!executor) fail('executorUnknown', 'The selected executor is missing. Correct the registry and sync.', ['config', 'sync']);
  if (executor.adapter === 'pi' && Object.hasOwn(executor, 'permissionMode')) {
    fail('executorInvalid', 'Remove permissionMode from the Pi executor.', ['config', 'sync']);
  }
  validateConfiguredModels(executor);
  const acp = configuredAcp(executor);
  let policy;
  if (execution.model !== undefined) {
    policy = resolveChannelModelPolicy(execution.model, executor);
    if (policy.invalidWildcard) {
      fail('modelPatternNotResolved', 'Model wildcards ("*") must be resolved to a concrete model ID before calling run.');
    }
    if (policy.routingScope === 'disabled') {
      fail('modelDisabled', 'The requested model is disabled by the executor model policy.');
    }
  }
  const allowed = ['key', 'adapter', 'description', 'models', 'modelsPolicy', 'routingScope', 'plugin', 'subcommand', 'options', 'args', 'env', 'envFrom', 'communication', 'resume', 'codexProfile', 'codexServiceTier', 'codexCliSource', 'codexBypassHookTrust', 'acpPreset', 'acpCommand', 'acpInspectMode', 'acpMode', 'permissionMode'];
  if (Object.keys(executor).some((key) => !allowed.includes(key))) fail('executorInvalid', 'Update the executor to the current adapter configuration and sync.', ['config', 'sync']);
  for (const field of ['communication', 'resume']) {
    if (Object.hasOwn(executor, field) && typeof executor[field] !== 'boolean') fail('executorInvalid', `${field} must be a boolean.`, ['config', 'sync']);
  }
  if (Object.hasOwn(executor, 'codexCliSource') && (executor.adapter !== 'codex' || !['auto', 'cli', 'app'].includes(executor.codexCliSource))) fail('executorInvalid', 'codexCliSource is only available for Codex and must be auto, cli or app.', ['config', 'sync']);
  if (Object.hasOwn(executor, 'codexBypassHookTrust') && (executor.adapter !== 'codex' || typeof executor.codexBypassHookTrust !== 'boolean')) fail('executorInvalid', 'codexBypassHookTrust is only available for Codex and must be a boolean.', ['config', 'sync']);
  if (Object.hasOwn(executor, 'permissionMode') && !isPermissionMode(executor.permissionMode)) fail('executorInvalid', 'permissionMode must be default, auto or full-access.', ['config', 'sync']);
  const { codexServiceTier } = executor;
  if (Object.hasOwn(executor, 'codexServiceTier') && (executor.adapter !== 'codex' || !isCodexServiceTier(codexServiceTier))) {
    fail('executorInvalid', 'codexServiceTier requires Codex and 1 to 128 characters without whitespace or control characters.', ['config', 'sync']);
  }
  const codexProfile = executor.codexProfile;
  if (Object.hasOwn(executor, 'codexProfile') && (executor.adapter !== 'codex' || typeof codexProfile !== 'string' || !codexProfile.trim() || codexProfile.includes('\0') || !codexProfile.isWellFormed() || [...codexProfile].length > 4096)) fail('executorInvalid', 'codexProfile is only available for Codex and must be a nonempty profile name of at most 4096 characters.', ['config', 'sync']);
  const descriptor = ADAPTERS[executor.adapter];
  const command = descriptor ? process.execPath : undefined;
  const entrypoint = descriptor ? path.join(snapshot.resourceRoot, 'scripts', 'adapters', descriptor.entrypoint) : undefined;
  if (executor.args !== undefined && (!Array.isArray(executor.args) || executor.args.some((value) => typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()))) fail('argumentsInvalid', 'Executor args must be a string array without NUL.');
  validateEnvironmentConfig(executor);
  checkEffort(executor, acp, execution, policy, env);
  const args = [...(executor.args ?? [])];
  const codex = executor.adapter === 'codex' ? {
    cliSource: executor.codexCliSource ?? 'auto',
    bypassHookTrust: executor.codexBypassHookTrust ?? false,
    ...(codexServiceTier === undefined ? {} : { serviceTier: codexServiceTier }),
    ...(codexProfile === undefined ? {} : { profile: codexProfile }),
  } : undefined;
  if (codexProfile !== undefined || codexServiceTier !== undefined) {
    checkCodexArguments({ args, execution, codex }, codexProfile === undefined ? [] : ['--profile', '-p']);
  }
  return { execution, communication: executor.communication ?? true, resume: executor.resume ?? true,
    permissionMode: executor.permissionMode ?? 'default',
    ...(codex ? { codex } : {}), ...(acp ? { acp } : {}), resourceRoot: snapshot.resourceRoot, installedIdentity: snapshot.installedIdentity,
    executor: { ...executor, args }, command, entrypoint };
}
