import { isPlatformTarget, type PlatformTarget as CorePlatformTarget } from '@lesliechan721/aw-plugin-core';

import { CATALOG_SOURCE_ID_PATTERN } from '../utils/catalog-source-id.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import type { AwCliRunner } from './cli-runner.js';
import { availability } from './fs-browse.js';
import { ApiError, check, only, record, type Fields } from './request.js';
import type {
  ContextQuery, LifecycleData, LifecycleRequest, PlatformTarget, PluginDetailResponse, PluginListData,
  PluginShowData, PluginsOverviewResponse, PluginStatusData, SourceMutationData, SourceMutationRequest,
  SourceStatusData, TargetListData,
} from './ui-contract.js';

type AssertExact<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;
export type PlatformTargetCheck = Assert<AssertExact<PlatformTarget, CorePlatformTarget>>;

const pluginPath = /^\/api\/plugins\/([^/]+)\/([^/]+)(?:\/config(?:\/(suggestions|apply|reset))?)?$/u;
const sourceCheck = /^\/api\/sources\/([^/]+)\/check$/u;
const contextKeys = ['context', 'projectRoot'] satisfies (keyof ContextQuery)[];

export function mutatingRoute(method: string, pathname: string): boolean {
  if (method === 'GET') return false;
  return !(method === 'POST' && (pathname === '/api/sources/preview' || pathname === '/api/lifecycle/preview'
    || sourceCheck.test(pathname) || pluginPath.exec(pathname)?.[3] === 'suggestions'));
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

export async function cliRoute(runner: AwCliRunner, method: string, url: URL, body: Fields,
  cwd: string, mutating: boolean, signal: AbortSignal) {
  const { pathname } = url;
  const read = method === 'GET';
  if (!read && method !== 'POST') throw new ApiError('notFound', 404);
  const input = read ? Object.fromEntries(url.searchParams) : body;
  const context = input.context === undefined ? 'user' : input.context;
  check(context === 'user' || context === 'project');
  if (context === 'project') {
    const root = input.projectRoot;
    check(typeof root === 'string');
    if (await availability(root) !== 'ready') throw new ApiError('projectRootUnavailable');
    cwd = root;
  }
  const ctx = ['--context', context];
  const run = <T extends object = Record<string, unknown>>(argv: string[], stdinText?: string) => {
    if (signal.aborted) throw new ApiError('sessionShuttingDown', 503);
    return runner.runJson<T>({ argv, cwd, mutating, signal, stdinText });
  };
  if (pathname === '/api/targets') {
    if (read) return run<TargetListData>(['target', 'list', ...ctx]);
    only(body, [...contextKeys, 'targets', 'force', 'apply', 'yes']);
    const selected = targets(body.targets);
    return run<TargetListData & LifecycleData>(['target', 'set', ...(selected.length ? selected : ['--none']), ...ctx, ...flags(body, 'force', 'apply', 'yes')]);
  }
  if (read && pathname === '/api/sources') return run<SourceStatusData>(['source', 'status']);
  if (!read) {
    const match = sourceCheck.exec(pathname);
    if (match) return run<SourceStatusData>(['source', 'status', sourceId(match[1]), '--remote']);
    if (pathname === '/api/sources/preview' || pathname === '/api/sources/execute') {
      return run<SourceMutationData>(sourceArgs(body, !mutating));
    }
    if (pathname === '/api/lifecycle/preview' || pathname === '/api/lifecycle/execute') {
      return run<LifecycleData>(lifecycleArgs(body, ctx, !mutating));
    }
  }

  const locale = input.locale === undefined ? [] : ['--locale', argument(input.locale)];
  if (read && pathname === '/api/plugins') {
    const [list, status] = await Promise.all([run<PluginListData>(['plugin', 'list', ...locale]), run<PluginStatusData>(['plugin', 'status', ...ctx])]);
    return { list, status } satisfies PluginsOverviewResponse;
  }
  const match = pluginPath.exec(pathname);
  if (!match) throw new ApiError('notFound', 404);
  const id = pluginId(match[1] + '/' + match[2]);
  if (pathname === '/api/plugins/' + id) {
    if (!read) throw new ApiError('notFound', 404);
    const [show, status] = await Promise.all([run<PluginShowData>(['plugin', 'show', id, ...locale]), run<PluginStatusData>(['plugin', 'status', id, ...ctx])]);
    const { targets: supported, kind } = show.result.data;
    const remove = 'aw plugin remove ' + id + ' --scope ' + (kind === 'command' ? 'user' : context) + ' --only outputs';
    const commands = ['aw cache prune', 'aw source sync ' + match[1], 'aw plugin status --context ' + context + ' --json'];
    if (kind === 'command') commands.push(remove + ' --force');
    else if (Array.isArray(supported)) {
      for (const target of supported.filter(isPlatformTarget)) commands.push(remove + ' --target ' + target + ' --force');
    }
    return { show, status, commands } satisfies PluginDetailResponse;
  }
  const { platform } = input;
  check(platform === undefined || isPlatformTarget(platform));
  const layer = platform ? [...ctx, '--platform', platform] : ctx;
  const config = (action: string) => ['plugin', 'config', action, id];
  const action = match[3];
  if (read) {
    if (action) throw new ApiError('notFound', 404);
    const [schema, get] = await Promise.all([run([...config('schema'), ...layer, ...locale]), run([...config('get'), ...layer])]);
    return { schema, get };
  }
  const keys = [...contextKeys, 'platform'];
  if (action === 'suggestions') {
    only(body, [...keys, 'fieldPath', 'deps', 'timeoutMs']);
    return run([...config(action), argument(body.fieldPath), ...layer, ...dependencies(body.deps), ...timeout(body.timeoutMs, '--timeout-ms')]);
  }
  const writeKeys = [...keys, 'scriptTimeoutMs', 'yes'];
  const options = [...layer, ...timeout(body.scriptTimeoutMs), ...flags(body, 'yes')];
  if (action === 'apply') {
    only(body, [...writeKeys, 'targets']);
    const selected = body.targets === undefined ? [] : targets(body.targets);
    return run([...config(action), ...options, ...selected.flatMap(target => ['--target', target])]);
  }
  if (action === 'reset') {
    only(body, [...writeKeys, 'apply']);
    check(body.yes === true);
    return run([...config(action), ...options, ...flags(body, 'apply')]);
  }
  only(body, [...writeKeys, 'set', 'unset', 'apply']);
  const argv = [...config('patch'), '--value-stdin', ...options, ...flags(body, 'apply')];
  try {
    return run(argv, JSON.stringify({ set: body.set, unset: body.unset }));
  } finally {
    delete body.set;
    delete body.unset;
  }
}
