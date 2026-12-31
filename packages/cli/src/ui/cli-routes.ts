import path from 'node:path';

import { isPlatformTarget, type PlatformTarget as CorePlatformTarget } from '@lesliechan721/aw-plugin-core';
import {
  normalizeConfigProfileDocument,
  validateConfigProfileId,
  type ConfigProfileIssueItem as CoreConfigProfileIssueItem,
  type ConfigProfileIssueKind as CoreConfigProfileIssueKind,
  type ConfigProfileIssueSeverity as CoreConfigProfileIssueSeverity,
} from '@lesliechan721/aw-plugin-core/manifest';

import { createSafeNeutralCwd } from '../intent/scope-context.js';
import { isRecoverableHostConfigSlot } from '../platforms/host-config-slots.js';
import { CATALOG_SOURCE_ID_PATTERN } from '../utils/catalog-source-id.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { isProxyAgent, parseProxyEndpoint } from '../utils/network-proxy.js';
import type { AwCliRunner, CliInput } from './cli-runner.js';
import { suggestionsKey } from './suggestions-cache.js';
import { availability } from './fs-browse.js';
import { ApiError, check, only, record, type Fields } from './request.js';
import type {
  CliReceipt, ConfigSuggestionsRequest, CliUpdateChannel, CliUpdateExecuteRequest, CliUpdatePreferencesData, CliUpdatePreferencesRequest,
  CommandPackageSyncData, ConfigProfileApplyData, ConfigProfileApplyRequest, ConfigProfileDeleteData,
  ConfigProfilePruneData, ConfigProfileCopyData, ConfigProfileCopyRequest, ConfigProfileUpdateData, ConfigProfileUpdateRequest,
  ConfigProfileEditData, ConfigProfileEditRequest, ConfigProfileListData, ConfigProfileSaveData, ConfigProfileSaveRequest,
  ConfigProfileShowData, ConfigProfileSuggestionsRequest, ConfigProfileViewRequest,
  ContextQuery, HostConfigRecoverRequest, HostConfigRevealFolderRequest, TargetRecoverConfigData,
  LifecycleData, LifecycleRequest, PlatformTarget, PluginDetailResponse, PluginListData,
  PluginShowData, PluginsOverviewResponse, PluginStatusData, SourceMutationData, SourceMutationRequest,
  NetworkProxyView, OperationProgressFrame, PluginConfigPatchRequest, RecommendedCliCommand, SourcesResponse,
  SourceStatusData, TargetExclusionRequest, TargetListData,
} from './ui-contract.js';

type AssertExact<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;
export type PlatformTargetCheck = Assert<AssertExact<PlatformTarget, CorePlatformTarget>>;
export type ProfileIssueSeverityCheck = Assert<AssertExact<
  import('./ui-contract.js').ConfigProfileIssueSeverity,
  CoreConfigProfileIssueSeverity
>>;
export type ProfileIssueKindCheck = Assert<AssertExact<
  import('./ui-contract.js').ConfigProfileIssueKind,
  CoreConfigProfileIssueKind
>>;
export type ProfileIssueItemCheck = Assert<AssertExact<
  import('./ui-contract.js').ConfigProfileIssueItem,
  CoreConfigProfileIssueItem
>>;

export type ProgressFrameCheck = Assert<AssertExact<OperationProgressFrame, import('../output/progress-jsonl.js').OperationProgressFrame>>;
export type ProxyEndpointCheck = Assert<AssertExact<import('./ui-contract.js').RedactedProxyEndpointView,
  import('../utils/network-proxy.js').RedactedProxyEndpointView>>;

const contextKeys = ['context', 'projectRoot'] satisfies (keyof ContextQuery)[];

// Match once, before the write guard. Dispatch and child cancellation use the same decision.
const routes = [
  [/^GET \/api\/bootstrap$/u, 'bootstrap', 'read'],
  [/^GET \/api\/cli-update$/u, 'cliUpdateCheck', 'read'],
  [/^PUT \/api\/cli-update\/preferences$/u, 'cliUpdatePreferences', 'write'],
  [/^POST \/api\/cli-update\/execute$/u, 'cliUpdateExecute', 'write'],
  [/^POST \/api\/fs\/pick-directory$/u, 'pickDirectory', 'read'],
  [/^GET \/api\/proxy$/u, 'proxy', 'read'],
  [/^PUT \/api\/proxy$/u, 'proxy', 'write'],
  [/^PATCH \/api\/ui-state$/u, 'state', 'write'],
  [/^POST \/api\/projects\/resolve$/u, 'state', 'write'],
  [/^(?:PATCH|DELETE) \/api\/projects\/[^/]+$/u, 'state', 'write'],
  [/^GET \/api\/targets$/u, 'targetList', 'read'],
  [/^POST \/api\/targets$/u, 'targets', 'write'],
  [/^POST \/api\/targets\/preview$/u, 'targets', 'read'],
  [/^POST \/api\/targets\/exclusion$/u, 'exclusion', 'write'],
  [/^POST \/api\/targets\/exclusion\/preview$/u, 'exclusion', 'read'],
  [/^POST \/api\/targets\/host-config\/recover\/preview$/u, 'recoverHostConfig', 'read'],
  [/^POST \/api\/targets\/host-config\/recover$/u, 'recoverHostConfig', 'write'],
  [/^POST \/api\/targets\/host-config\/reveal-folder$/u, 'revealHostConfig', 'read'],
  [/^GET \/api\/sources$/u, 'sources', 'read'],
  [/^POST \/api\/sources\/([^/]+)\/check$/u, 'sourceCheck', 'read'],
  [/^POST \/api\/sources\/preview$/u, 'source', 'read'],
  [/^POST \/api\/sources\/execute$/u, 'source', 'write'],
  [/^POST \/api\/lifecycle\/preview$/u, 'lifecycle', 'read'],
  [/^POST \/api\/lifecycle\/execute$/u, 'lifecycle', 'write'],
  [/^GET \/api\/plugins$/u, 'plugins', 'read'],
  [/^GET \/api\/plugins\/([^/]+)\/([^/]+)$/u, 'plugin', 'read'],
  [/^GET \/api\/plugins\/([^/]+)\/([^/]+)\/config$/u, 'config', 'read'],
  [/^POST \/api\/plugins\/([^/]+)\/([^/]+)\/config\/suggestions$/u, 'suggestions', 'read'],
  [/^POST \/api\/plugins\/([^/]+)\/([^/]+)\/config$/u, 'patch', 'write'],
  [/^POST \/api\/plugins\/([^/]+)\/([^/]+)\/config\/preview$/u, 'patch', 'read'],
  [/^POST \/api\/plugins\/([^/]+)\/([^/]+)\/config\/purge$/u, 'purge', 'write'],
  [/^POST \/api\/plugins\/([^/]+)\/([^/]+)\/config\/purge\/preview$/u, 'purge', 'read'],
  [/^POST \/api\/plugins\/([^/]+)\/([^/]+)\/config\/apply$/u, 'apply', 'write'],
  [/^POST \/api\/plugins\/([^/]+)\/([^/]+)\/config\/reset$/u, 'reset', 'write'],
  [/^GET \/api\/profiles$/u, 'profileList', 'read'],
  [/^GET \/api\/profiles\/([^/]+)$/u, 'profileShow', 'read'],
  [/^POST \/api\/profiles$/u, 'profileSave', 'write'],
  [/^POST \/api\/profiles\/([^/]+)\/copy$/u, 'profileCopy', 'write'],
  [/^POST \/api\/profiles\/([^/]+)\/prune\/preview$/u, 'profilePrune', 'read'],
  [/^POST \/api\/profiles\/([^/]+)\/prune$/u, 'profilePrune', 'write'],
  [/^POST \/api\/profiles\/([^/]+)\/update\/preview$/u, 'profileUpdate', 'read'],
  [/^POST \/api\/profiles\/([^/]+)\/update$/u, 'profileUpdate', 'write'],
  [/^PUT \/api\/profiles\/([^/]+)$/u, 'profileEdit', 'write'],
  [/^DELETE \/api\/profiles\/([^/]+)$/u, 'profileDelete', 'write'],
  [/^POST \/api\/profiles\/([^/]+)\/validate$/u, 'profileEdit', 'read'],
  [/^POST \/api\/profiles\/([^/]+)\/config-view$/u, 'profileView', 'read'],
  [/^POST \/api\/profiles\/([^/]+)\/suggestions$/u, 'profileSuggestions', 'read'],
  [/^POST \/api\/profiles\/([^/]+)\/apply\/preview$/u, 'profileApply', 'read'],
  [/^POST \/api\/profiles\/([^/]+)\/apply$/u, 'profileApply', 'write'],
  [/^POST \/api\/commands\/([^/]+)\/([^/]+)\/sync\/preview$/u, 'packageSync', 'read'],
  [/^POST \/api\/commands\/([^/]+)\/([^/]+)\/sync$/u, 'packageSync', 'write'],
] as const;

export function matchRoute(method: string, pathname: string) {
  const key = method + ' ' + pathname;
  for (const [pattern, action, access] of routes) {
    const match = pattern.exec(key);
    if (match) return { action, match, mutating: access === 'write' };
  }
  throw new ApiError('notFound', 404);
}

function argument(value: unknown): string {
  check(typeof value === 'string' && value.length && !value.startsWith('-') && !value.includes('\0'));
  return value;
}

function sourceId(value: unknown): string {
  check(typeof value === 'string' && CATALOG_SOURCE_ID_PATTERN.test(value));
  return value;
}

function pluginId(value: unknown): string {
  const id = argument(value);
  try { check(parsePluginId(id).sourceId); }
  catch { throw new ApiError('invalidRequest'); }
  return id;
}

function targets(value: unknown): PlatformTarget[] {
  check(Array.isArray(value) && value.every(isPlatformTarget));
  return value;
}

function flags(body: Fields, ...keys: string[]): string[] {
  return keys.flatMap(key => {
    check(body[key] === undefined || typeof body[key] === 'boolean');
    return body[key] ? ['--' + key.replace(/[A-Z]/gu, letter => '-' + letter.toLowerCase())] : [];
  });
}

function timeout(value: unknown, option = '--script-timeout'): string[] {
  if (value === undefined) return [];
  check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
  return [option, String(value)];
}

function confirmation(body: Fields, preview: boolean): string[] {
  const yes = flags(body, 'yes');
  check(!preview || !yes.length);
  return [...(preview ? ['--dry-run'] : yes), ...timeout(body.scriptTimeoutMs)];
}

async function readyProjectRoot(root: unknown): Promise<string> {
  check(typeof root === 'string');
  if (await availability(root) !== 'ready') throw new ApiError('projectRootUnavailable');
  return root;
}

export async function hostConfigLocation(body: Fields, action: 'recoverHostConfig' | 'revealHostConfig'):
  Promise<HostConfigRevealFolderRequest> {
  const keys = [...contextKeys, 'target', 'scope', 'expectedPath'] satisfies (keyof HostConfigRevealFolderRequest)[];
  only(body, action === 'revealHostConfig' ? keys
    : [...keys, 'yes', 'apply', 'scriptTimeoutMs'] satisfies (keyof HostConfigRecoverRequest)[]);
  const { target, scope, expectedPath, context = scope } = body;
  check(scope === 'user' || scope === 'project');
  check(isPlatformTarget(target) && target !== 'generic' && isRecoverableHostConfigSlot(target, scope));
  check(expectedPath === undefined || typeof expectedPath === 'string' && !expectedPath.includes('\0')
    && (path.posix.isAbsolute(expectedPath) || path.win32.isAbsolute(expectedPath) && path.win32.parse(expectedPath).root.length > 1));
  if (context === 'user') {
    check(scope === 'user' && body.projectRoot === undefined);
    return { target, scope, context, expectedPath };
  }
  check(context === 'project');
  return { target, scope, context, expectedPath, projectRoot: await readyProjectRoot(body.projectRoot) };
}

function sourceArgs(body: Fields, preview: boolean): string[] {
  const { action, id, autoCheck, subdir } = body;
  check(action === 'add' || action === 'update' || action === 'remove' || action === 'sync');
  const keys = ['action', 'id', 'yes', 'scriptTimeoutMs', ...contextKeys] satisfies (keyof SourceMutationRequest)[];
  const argv = ['source', action, sourceId(id)];
  if (action === 'add' || action === 'update') {
    only(body, [...keys, 'path', 'git', 'ref', 'subdir', 'defaultRef', 'primary', 'autoCheck'] satisfies (keyof SourceMutationRequest)[]);
    for (const key of ['path', 'git', 'ref', 'subdir']) {
      if (key === 'subdir' && subdir === false && action === 'update') argv.push('--no-subdir');
      else if (body[key] !== undefined) argv.push('--' + key, argument(body[key]));
    }
    if (autoCheck !== undefined) {
      check(typeof autoCheck === 'boolean');
      if (!autoCheck) argv.push('--no-auto-check');
      else if (action === 'update') argv.push('--auto-check');
    }
    argv.push(...flags(body, 'primary', 'defaultRef'));
  } else only(body, keys);
  return [...argv, ...confirmation(body, preview)];
}

function lifecycleArgs(body: Fields, context: string[], preview: boolean): string[] {
  const { action, scope, plugins = [], only: mode } = body;
  check(action === 'install' || action === 'remove' || action === 'sync');
  check(Array.isArray(plugins) && (action === 'sync' || plugins.length));
  const keys = ['action', 'plugins', 'targets', 'yes', 'scriptTimeoutMs', ...contextKeys] satisfies (keyof LifecycleRequest)[];
  const argv = ['plugin', action, ...plugins.map(pluginId), ...context];
  if (action === 'sync') {
    only(body, [...keys, 'refresh', 'rebuild'] satisfies (keyof LifecycleRequest)[]);
    argv.push(...flags(body, 'refresh', 'rebuild'));
  } else {
    const extra: (keyof LifecycleRequest)[] = action === 'remove' ? ['deleteConfig', 'keepDependencies'] : [];
    only(body, [...keys, 'scope', 'only', ...extra] satisfies (keyof LifecycleRequest)[]);
    check(scope === 'user' || scope === 'project');
    argv.push('--scope', scope, ...flags(body, ...extra));
    if (mode !== undefined) {
      check(mode === 'requirements' || mode === 'outputs');
      argv.push('--only', mode);
    }
  }
  if (body.targets !== undefined) for (const target of targets(body.targets)) argv.push('--target', target);
  return [...argv, ...confirmation(body, preview)];
}

function dependencies(value: unknown): string[] {
  if (value === undefined) return [];
  check(record(value));
  return Object.entries(value).flatMap(([key, item]) => {
    check(!key.includes('=') && key.length);
    return ['--dep', argument(key + '=' + (typeof item === 'string' ? item : JSON.stringify(item)))];
  });
}

function profileId(value: unknown): string {
  try { return validateConfigProfileId(value); }
  catch { throw new ApiError('invalidRequest'); }
}

function profileMetadata(body: Fields): string[] {
  const { name, description } = body;
  check(typeof name === 'string' && name.trim().length > 0 && !name.includes('\0'));
  check(description === undefined || typeof description === 'string' && !description.includes('\0'));
  return ['--name=' + name, ...(description === undefined ? [] : ['--description=' + description])];
}

function documentInput(body: Fields, key: 'document' | 'draft', id: string): string {
  const document = body[key];
  delete body[key];
  check(record(document) && document.id === id);
  try { return JSON.stringify(normalizeConfigProfileDocument(document)); }
  catch { throw new ApiError('invalidRequest'); }
}

function recommendation(key: string, category: RecommendedCliCommand['category'], command: string,
  params: Record<string, string>): RecommendedCliCommand {
  return { id: key + '.' + Object.values(params).join('.'), category, command, params,
    titleKey: 'commands.' + key + '.title', descriptionKey: 'commands.' + key + '.description' };
}

function syncSource(sourceId: string) {
  return recommendation('sourceSync', 'source', 'aw source sync ' + sourceId, { sourceId });
}

function proxyInput(body: Fields): Pick<CliInput, 'argv' | 'stdinText'> {
  const { mode, agent, proxy } = body;
  delete body.proxy;
  check(agent === undefined || isProxyAgent(agent));
  const target = agent ? ['--agent', agent] : [];
  only(body, ['agent', 'mode']);
  if (mode === 'custom') {
    try {
      const endpoint = parseProxyEndpoint(proxy);
      return { argv: ['proxy', 'set', ...target, '--url-stdin'], stdinText: JSON.stringify(endpoint) };
    } catch { throw new ApiError('invalidRequest'); }
  }
  check(proxy === undefined);
  if (mode === 'unset') return { argv: ['proxy', 'unset', ...target] };
  check(mode === 'inherit' || agent && (mode === 'direct' || mode === 'inherit-global'));
  return { argv: ['proxy', 'set', ...target, '--mode', agent && mode === 'inherit' ? 'inherit-global' : mode] };
}

export function cliUpdateArgs(action: 'check' | 'apply', body: Fields): { argv: string[]; channel: CliUpdateChannel } {
  only(body, action === 'check' ? ['channel'] : ['channel', 'trigger'] satisfies (keyof CliUpdateExecuteRequest)[]);
  const { channel, trigger } = body;
  check(channel === undefined || channel === 'auto' || channel === 'latest' || channel === 'beta');
  check(trigger === undefined || trigger === 'manual' || trigger === 'auto');
  const argv = ['self', 'update', action];
  if (channel) argv.push('--channel', channel);
  if (action === 'apply') {
    if (trigger === 'auto') argv.push('--auto');
    argv.push('--yes', '--progress-jsonl');
  }
  return { argv, channel: channel ?? 'auto' };
}

// A failed sibling must not release the read guard while another CLI process still holds the Windows helper.
async function readPair<A, B>(requests: [Promise<A>, Promise<B>]): Promise<[A, B]> {
  const [first, second] = await Promise.allSettled(requests);
  if (first.status === 'rejected') throw first.reason;
  if (second.status === 'rejected') throw second.reason;
  return [first.value, second.value];
}

export async function cliRoute(runner: AwCliRunner, route: ReturnType<typeof matchRoute>, body: Fields,
  cwd: string, signal: AbortSignal, stream?: (input: CliInput) => Promise<void>, env = process.env,
  suggest?: (key: string, refresh: boolean, input: CliInput) => Promise<CliReceipt>) {
  const { action, match, mutating } = route;
  const run = <T extends object = Record<string, unknown>>(argv: readonly string[], stdinText?: string) => {
    if (signal.aborted) throw new ApiError('sessionShuttingDown', 503);
    return runner.runJson<T>({ argv, cwd, mutating, signal, stdinText });
  };
  const operation = <T extends object = Record<string, unknown>>(argv: readonly string[], stdinText?: string) => {
    if (!mutating || !stream) return run<T>(argv, stdinText);
    if (signal.aborted) throw new ApiError('sessionShuttingDown', 503);
    return stream({ argv: [...argv, '--progress-jsonl'], cwd, mutating, signal, stdinText });
  };
  if (action === 'cliUpdatePreferences') {
    only(body, ['autoUpdate'] satisfies (keyof CliUpdatePreferencesRequest)[]);
    check(typeof body.autoUpdate === 'boolean');
    return run<CliUpdatePreferencesData>(['self', 'update', 'config', '--auto-update', body.autoUpdate ? 'on' : 'off']);
  }
  if (action === 'recoverHostConfig') {
    const { target, scope, context = scope, projectRoot, expectedPath } = await hostConfigLocation(body, action);
    const argv = ['target', 'recover-config', target, '--scope', scope, '--context', context];
    if (expectedPath !== undefined) argv.push('--expected-path=' + expectedPath);
    argv.push(...flags(body, 'apply'), ...confirmation(body, !mutating));
    if (projectRoot !== undefined) {
      cwd = projectRoot;
      return operation<TargetRecoverConfigData>(argv);
    }
    // The CLI resolves user slots independently. Its spawn directory must exist even before the first write.
    const neutral = await createSafeNeutralCwd(env);
    cwd = neutral.executionCwd;
    try { return await operation<TargetRecoverConfigData>(argv); }
    finally { await neutral.dispose(); }
  }
  const context = body.context === undefined ? 'user' : body.context;
  check(context === 'user' || context === 'project');
  if (context === 'project') cwd = await readyProjectRoot(body.projectRoot);
  const ctx = ['--context', context];
  function suggestions(command: string[], profileId?: string) {
    const { refresh = false, deps, timeoutMs } = body;
    check(typeof refresh === 'boolean');
    const argv = [...command, ...dependencies(deps), ...timeout(timeoutMs, '--timeout-ms')];
    const stdinText = profileId && body.draft !== undefined ? documentInput(body, 'draft', profileId) : undefined;
    if (profileId) argv.push(...(stdinText ? ['--profile-draft-stdin'] : ['--profile', profileId]));
    if (!suggest) return run(argv, stdinText);
    const key = suggestionsKey({ action, cwd, command, profileId: profileId ?? null, deps: deps ?? {}, timeoutMs: timeoutMs ?? null,
      draft: stdinText ? JSON.parse(stdinText) : null });
    return suggest(key, refresh, { argv, cwd, stdinText, mutating: false });
  }
  if (action === 'proxy') {
    if (!mutating) {
      only(body, []);
      return run<NetworkProxyView>(['proxy', 'show']);
    }
    const { argv, stdinText } = proxyInput(body);
    return run<NetworkProxyView>(argv, stdinText);
  }
  if (action === 'profileList' || action === 'profileShow') {
    only(body, [...contextKeys, 'locale']);
    if (body.locale !== undefined) argument(body.locale);
    if (action === 'profileList') return run<ConfigProfileListData>(['config', 'profile', 'list']);
    return run<ConfigProfileShowData>(['config', 'profile', 'show', profileId(match[1])]);
  }
  if (action === 'profileSave') {
    only(body, [...contextKeys, 'id', 'name', 'description'] satisfies (keyof ConfigProfileSaveRequest)[]);
    return run<ConfigProfileSaveData>(['config', 'profile', 'save', profileId(body.id), ...profileMetadata(body)]);
  }
  if (action === 'profileCopy') {
    only(body, [...contextKeys, 'newId', 'name', 'description'] satisfies (keyof ConfigProfileCopyRequest)[]);
    return run<ConfigProfileCopyData>(['config', 'profile', 'copy', profileId(match[1]), profileId(body.newId), ...profileMetadata(body)]);
  }
  if (action === 'profileDelete') {
    only(body, contextKeys);
    return run<ConfigProfileDeleteData>(['config', 'profile', 'delete', profileId(match[1]), '--yes']);
  }
  if (action === 'profileEdit') {
    only(body, [...contextKeys, 'document', 'create', 'noApply', 'yes'] satisfies (keyof ConfigProfileEditRequest)[]);
    const id = profileId(match[1]);
    const argv = ['config', 'profile', 'edit', id, ...flags(body, 'create', 'noApply'), ...ctx, ...confirmation(body, !mutating)];
    return operation<ConfigProfileEditData>([...argv, '--value-stdin'], documentInput(body, 'document', id));
  }
  if (action === 'profileView' || action === 'profileSuggestions') {
    const id = profileId(match[1]);
    const keys = [...contextKeys, 'pluginId', 'platform', 'draft'] satisfies (keyof ConfigProfileViewRequest)[];
    const isProbe = action === 'profileSuggestions';
    only(body, isProbe ? [...keys, 'fieldPath', 'deps', 'timeoutMs', 'refresh'] satisfies (keyof ConfigProfileSuggestionsRequest)[] : keys);
    const argv = ['plugin', 'config', isProbe ? 'suggestions' : 'get', pluginId(body.pluginId)];
    if (isProbe) argv.push(argument(body.fieldPath));
    if (body.platform !== undefined) {
      check(isPlatformTarget(body.platform));
      argv.push('--platform', body.platform);
    }
    argv.push(...ctx);
    if (isProbe) return suggestions(argv, id);
    if (body.draft === undefined) return run([...argv, '--profile', id]);
    return run([...argv, '--profile-draft-stdin'], documentInput(body, 'draft', id));
  }
  if (action === 'profileApply' || action === 'profilePrune' || action === 'profileUpdate' || action === 'packageSync') {
    if (action !== 'profileUpdate' && mutating) check(body.yes === true);
    const keys = [...contextKeys, 'yes'] satisfies (keyof ConfigProfileApplyRequest)[];
    if (action === 'packageSync') {
      only(body, keys);
      confirmation(body, !mutating);
      const selector = pluginId(match[1] + '/' + match[2]);
      return operation<CommandPackageSyncData>(['command', 'package', 'sync', selector, mutating ? '--yes' : '--dry-run']);
    }
    const update = action === 'profileUpdate';
    const allowed: (keyof ConfigProfileUpdateRequest)[] = [...keys, 'sync', 'applyOnly', 'noApply'];
    if (update) allowed.push('from');
    only(body, allowed);
    check(!body.noApply || !(body.sync || body.applyOnly));
    const argv = ['config', 'profile', update ? 'update' : action === 'profilePrune' ? 'prune' : 'apply', profileId(match[1])];
    if (update) {
      const { from } = body;
      if (from === 'current') argv.push('--from', 'current');
      else {
        check(record(from));
        only(from, ['profileId']);
        argv.push('--from', `profile:${profileId(from.profileId)}`);
      }
    }
    const confirm = confirmation(body, !mutating);
    if (!mutating) argv.push(...confirm);
    argv.push(...ctx, ...flags(body, 'noApply', 'sync', 'applyOnly'));
    if (mutating) argv.push(...confirm);
    return operation<ConfigProfileApplyData | ConfigProfileUpdateData | ConfigProfilePruneData>(argv);
  }
  if (action === 'exclusion') {
    only(body, [...contextKeys, 'pluginId', 'target', 'action', 'yes'] satisfies (keyof TargetExclusionRequest)[]);
    check((body.action === 'exclude' || body.action === 'include') && isPlatformTarget(body.target));
    return operation<TargetListData & LifecycleData>(['target', body.action, pluginId(body.pluginId), '--target', body.target,
      ...ctx, '--apply', ...confirmation(body, !mutating)]);
  }
  if (action === 'targetList') return run<TargetListData>(['target', 'list', ...ctx]);
  if (action === 'targets') {
    only(body, [...contextKeys, 'targets', 'force', 'apply', 'yes']);
    const selected = targets(body.targets);
    if (!mutating) check(body.apply === true);
    return operation<TargetListData & LifecycleData>(['target', 'set', ...(selected.length ? selected : ['--none']),
      ...ctx, ...flags(body, 'force', 'apply'), ...confirmation(body, !mutating)]);
  }
  if (action === 'sources') {
    const receipt = await run<SourceStatusData>(['source', 'status']);
    const commands = (receipt.result.data.sources ?? []).flatMap(({ sourceId, configuration }) => [
      recommendation('sourceStatus', 'inspect', 'aw source status ' + sourceId + ' --json', { sourceId }),
      ...(configuration?.type === 'git'
        ? [recommendation('sourceCheck', 'source', 'aw source status ' + sourceId + ' --remote', { sourceId })] : []),
      syncSource(sourceId),
    ]);
    return { ...receipt, commands } satisfies SourcesResponse;
  }
  if (action === 'sourceCheck') return run<SourceStatusData>(['source', 'status', sourceId(match[1]), '--remote']);
  if (action === 'source') return operation<SourceMutationData>(sourceArgs(body, !mutating));
  if (action === 'lifecycle') return operation<LifecycleData>(lifecycleArgs(body, ctx, !mutating));

  const locale = body.locale === undefined ? [] : ['--locale', argument(body.locale)];
  if (action === 'plugins') {
    const [list, status] = await readPair([run<PluginListData>(['plugin', 'list', ...locale]), run<PluginStatusData>(['plugin', 'status', ...ctx])]);
    return { list, status } satisfies PluginsOverviewResponse;
  }
  const id = pluginId(match[1] + '/' + match[2]);
  if (action === 'plugin') {
    const [show, status] = await readPair([run<PluginShowData>(['plugin', 'show', id, ...locale]), run<PluginStatusData>(['plugin', 'status', id, ...ctx])]);
    const commands = [
      recommendation('pluginStatus', 'inspect', 'aw plugin status ' + id + ' --context ' + context + ' --json', { pluginId: id, context }),
    ];
    if (show.result.data.pluginId === id) commands.push(syncSource(match[1]));
    if (status.result.data.inventory?.some(entry => entry.pluginId === id)
      || status.result.data.dependencyInstallations?.some(entry => entry.pluginId === id)) {
      commands.push(recommendation('pluginSync', 'sync', 'aw plugin sync ' + id + ' --context ' + context, { pluginId: id, context }));
    }
    return { show, status, commands } satisfies PluginDetailResponse;
  }
  const { platform } = body;
  check(platform === undefined || isPlatformTarget(platform));
  const layer = platform ? [...ctx, '--platform', platform] : ctx;
  const config = (action: string) => ['plugin', 'config', action, id];
  if (action === 'purge') {
    only(body, [...contextKeys, 'yes']);
    if (mutating) check(body.yes === true);
    return operation([...config(action), ...confirmation(body, !mutating)]);
  }
  if (action === 'config') {
    const [schema, get] = await readPair([run([...config('schema'), ...layer, ...locale]), run([...config('get'), ...layer])]);
    return { schema, get };
  }
  const keys = [...contextKeys, 'platform'] as const;
  if (action === 'suggestions') {
    only(body, [...keys, 'fieldPath', 'deps', 'timeoutMs', 'refresh'] satisfies (keyof ConfigSuggestionsRequest)[]);
    return suggestions([...config(action), argument(body.fieldPath), ...layer]);
  }
  const writeKeys = [...keys, 'scriptTimeoutMs', 'yes'] as const;
  const options = [...layer, ...confirmation(body, !mutating)];
  if (action === 'apply') {
    only(body, [...writeKeys, 'targets']);
    const selected = body.targets === undefined ? [] : targets(body.targets);
    return operation([...config(action), ...options, ...selected.flatMap(target => ['--target', target])]);
  }
  if (action === 'reset') {
    only(body, [...writeKeys, 'apply']);
    check(body.yes === true);
    return operation([...config(action), ...options, ...flags(body, 'apply')]);
  }
  if (action !== 'patch') throw new ApiError('notFound', 404);
  only(body, [...writeKeys, 'set', 'unset', 'layers', 'apply'] satisfies (keyof PluginConfigPatchRequest)[]);
  if (body.layers !== undefined) check(record(body.layers) && platform === undefined && body.set === undefined && body.unset === undefined);
  const argv = [...config('patch'), '--value-stdin', ...options, ...flags(body, 'apply')];
  try {
    const patch = body.layers === undefined ? { set: body.set, unset: body.unset } : { layers: body.layers };
    return operation(argv, JSON.stringify(patch));
  } finally {
    delete body.layers;
    delete body.set;
    delete body.unset;
  }
}
