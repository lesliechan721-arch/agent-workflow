import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isPlatformTarget } from '@lesliechan721/aw-plugin-core/cli-metadata';
import type { PlatformName } from '../types.js';
import { isActiveAwHomeMutationToken, withAwHomeMutationLock, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import { assertSafeFileMutationPath, atomicReplaceSafeFile } from './safe-fs.js';
import { resolveAwHome } from './state-paths.js';
import { parseUniqueJson } from './strict-json.js';

const urlFields = ['url', 'httpProxy', 'httpsProxy', 'allProxy'] as const;
export const endpointFields = [...urlFields, 'noProxy'] as const;
export type ProxyEndpointConfig = Partial<Record<typeof endpointFields[number], string>>;
type Custom = { mode: 'custom'; proxy: ProxyEndpointConfig };
export type GlobalProxyConfig = { mode: 'inherit' } | Custom;
export type AgentProxyOverride = { mode: 'inherit-global' } | { mode: 'direct' } | Custom;
export interface NetworkProxyConfigV1 {
  schemaVersion: 1;
  kind: 'aw-network-proxy';
  global: GlobalProxyConfig;
  agents: Partial<Record<PlatformName, AgentProxyOverride>>;
}
export interface RedactedProxyEndpointView extends ProxyEndpointConfig {
  hasCredentials: boolean;
}

export function isProxyAgent(value: unknown): value is PlatformName {
  return isPlatformTarget(value) && value !== 'generic';
}

function invalid(): never {
  throw new Error('Invalid network proxy settings. Check the mode, agent and proxy addresses.');
}

function record(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || keys && Object.keys(value).some((key) => !keys.includes(key))) invalid();
  return Object.fromEntries(Object.entries(value));
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function checkUrl(value: string): void {
  // URL alone normalizes missing slashes, whitespace and backslashes.
  if (!/^(?:https?|socks4a?|socks5h?):\/\/[^\s/?#\\]+\/?$/iu.test(value)
    || /%(?:0[0-9a-f]|1[0-9a-f]|7f)|%(?![a-f\d]{2})/iu.test(value)) invalid();
  const url = parseUrl(value);
  if (!url?.hostname || url.port === '0' || /:\/?$/u.test(value) || value.includes('://***@')) invalid();
}

export function parseProxyEndpoint(input: unknown): ProxyEndpointConfig {
  const source = record(input, endpointFields);
  const endpoint: ProxyEndpointConfig = {};
  for (const field of endpointFields) {
    if (!Object.hasOwn(source, field)) continue;
    const value = source[field];
    if (typeof value !== 'string' || !value.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) invalid();
    if (field === 'noProxy') {
      if (/@|:\/\//u.test(value)) invalid();
    } else checkUrl(value);
    endpoint[field] = value;
  }
  if (!urlFields.some((field) => endpoint[field])) invalid();
  return endpoint;
}

function parsePolicy(value: unknown): GlobalProxyConfig | AgentProxyOverride {
  const policy = record(value, ['mode', 'proxy']);
  const { mode } = policy;
  if (mode === 'custom') return { mode, proxy: parseProxyEndpoint(policy.proxy) };
  if (Object.hasOwn(policy, 'proxy')) invalid();
  if (mode === 'inherit' || mode === 'inherit-global' || mode === 'direct') return { mode };
  return invalid();
}

export function parseNetworkProxy(input: unknown): NetworkProxyConfigV1 {
  const source = record(input, ['schemaVersion', 'kind', 'global', 'agents']);
  if (source.schemaVersion !== 1 || source.kind !== 'aw-network-proxy') invalid();
  const global = parsePolicy(source.global);
  if (global.mode !== 'inherit' && global.mode !== 'custom') invalid();
  const agents: NetworkProxyConfigV1['agents'] = {};
  for (const [agent, value] of Object.entries(record(source.agents))) {
    const policy = parsePolicy(value);
    if (!isProxyAgent(agent) || policy.mode === 'inherit') invalid();
    agents[agent] = policy;
  }
  return { schemaVersion: 1, kind: 'aw-network-proxy', global, agents };
}

function location(env: NodeJS.ProcessEnv) {
  const allowedRoot = resolveAwHome(env);
  return { allowedRoot, filePath: path.join(allowedRoot, 'network-proxy.json'), label: 'Network proxy configuration' };
}

export async function observeNetworkProxy(env: NodeJS.ProcessEnv = process.env): Promise<NetworkProxyConfigV1 | null> {
  const target = location(env);
  await assertSafeFileMutationPath(target);
  let bytes: Buffer;
  try {
    bytes = await readFile(target.filePath);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return parseNetworkProxy(parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    throw Object.assign(new Error('Cannot read network-proxy.json. Check its format or use a compatible AW version before retrying.'),
      { code: 'networkProxyInvalid' });
  } finally {
    bytes.fill(0);
  }
}

export async function writeNetworkProxy(options: {
  env: NodeJS.ProcessEnv;
  token: AwHomeMutationToken;
  update: (current: NetworkProxyConfigV1 | null) => NetworkProxyConfigV1;
}): Promise<NetworkProxyConfigV1> {
  const { env, token, update } = options;
  if (!isActiveAwHomeMutationToken(token)) throw new Error('Network proxy changes require an active AW_HOME write lock.');
  return withAwHomeMutationLock({ env, token, action: async () => {
    // Even a full reset must never replace a newer document.
    const config = parseNetworkProxy(update(await observeNetworkProxy(env)));
    const content = JSON.stringify(config, null, 2) + '\n';
    await atomicReplaceSafeFile({ ...location(env), content, mode: 0o600 });
    return config;
  } });
}

export function redactProxyUrl(value: string): string {
  return value.replace(/^(\w+:\/\/)[^/]*@([^/]+)\/?$/u, '$1***@$2');
}

export function proxyView(config: NetworkProxyConfigV1) {
  function project(policy: GlobalProxyConfig | AgentProxyOverride) {
    if (policy.mode !== 'custom') return policy;
    const proxy: RedactedProxyEndpointView = { ...policy.proxy, hasCredentials: false };
    for (const key of urlFields) {
      const url = policy.proxy[key];
      if (url) {
        proxy[key] = redactProxyUrl(url);
        proxy.hasCredentials ||= url.includes('@');
      }
    }
    return { mode: policy.mode, proxy };
  }
  const agents = Object.fromEntries(Object.entries(config.agents).map(([agent, policy]) => [agent, project(policy)]));
  return { ...config, global: project(config.global), agents };
}

const proxyKey = /^(?:https?|all|no)_proxy$/iu;

export function resolveProxyEnvironment(
  baseEnv: NodeJS.ProcessEnv, config: NetworkProxyConfigV1 | null, agentKind?: PlatformName,
): NodeJS.ProcessEnv {
  const agent = agentKind && config?.agents[agentKind];
  const policy = agent && agent.mode !== 'inherit-global' ? agent : config?.global;
  if (!policy || policy.mode === 'inherit') return baseEnv;
  const env = Object.fromEntries(Object.entries(baseEnv).filter(([name]) => !proxyKey.test(name)));
  if (policy.mode === 'custom') {
    const { url, httpProxy, httpsProxy, allProxy, noProxy } = policy.proxy;
    for (const [key, value] of Object.entries({ HTTP_PROXY: httpProxy ?? url, HTTPS_PROXY: httpsProxy ?? url,
      ALL_PROXY: allProxy ?? url, NO_PROXY: noProxy })) {
      if (value) env[key] = env[key.toLowerCase()] = value;
    }
  }
  return env;
}

export function proxySecrets(environment: NodeJS.ProcessEnv, config?: NetworkProxyConfigV1 | null): string[] {
  const secrets = new Set<string>();
  const endpoints = Object.entries(environment).filter(([key]) => proxyKey.test(key)).map(([, value]) => value);
  if (config) {
    for (const policy of [config.global, ...Object.values(config.agents)]) {
      if (policy.mode === 'custom') for (const key of urlFields) endpoints.push(policy.proxy[key]);
    }
  }
  for (const value of new Set(endpoints)) {
    if (!value?.includes('@')) continue;
    const url = parseUrl(value);
    if (!url) continue;
    for (const part of [url.username, url.password]) {
      if (!part) continue;
      secrets.add(part);
      try { secrets.add(decodeURIComponent(part)); } catch { /* Keep the encoded form. */ }
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}
