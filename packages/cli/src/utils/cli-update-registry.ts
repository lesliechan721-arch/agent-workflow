import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { compareStrictSemVer, parseStrictSemVer, tryParseStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';
import type { CliUpdateChannel, CliUpdateCheckData } from '../ui/ui-contract.js';
import { registryArgs, runPackageManager } from './cli-update-install.js';
import { observeNetworkProxy, resolveProxyEnvironment } from './network-proxy.js';
import { readEnvironmentValue, resolveUserHome } from './state-paths.js';
import { parseUniqueJson } from './strict-json.js';

type Tags = CliUpdateCheckData['availableTags'];
const limit = 64 * 1024;

export function parseTags(value: unknown): Tags | null {
  if (!value || typeof value !== 'object') return null;
  const tags: Tags = {};
  for (const key of ['latest', 'beta'] as const) {
    if (!Object.hasOwn(value, key)) continue;
    const version = tryParseStrictSemVer(Reflect.get(value, key));
    if (!version) return null;
    tags[key] = version.raw;
  }
  return tags.latest || tags.beta ? tags : null;
}

export function selectTarget(current: string, channel: CliUpdateChannel, tags: Tags) {
  const followBeta = channel === 'auto' && parseStrictSemVer(current, 'CLI version').prerelease.length > 0;
  const effectiveChannel = channel === 'beta' || followBeta && (!tags.latest
    || tags.beta && compareStrictSemVer(tags.beta, tags.latest) > 0) ? 'beta' : 'latest';
  const latestVersion = tags[effectiveChannel] ?? null;
  return { effectiveChannel, latestVersion, updateAvailable: latestVersion !== null && compareStrictSemVer(latestVersion, current) > 0 } as const;
}

async function registryBase(env: NodeJS.ProcessEnv) {
  const config = readEnvironmentValue(env, 'npm_config_userconfig') || env.NPM_CONFIG_USERCONFIG
    || path.join(resolveUserHome(env), '.npmrc');
  let scoped: string | undefined;
  let fallback: string | undefined;
  try {
    if ((await stat(config)).size > 1024 * 1024) throw new Error();
    for (const line of (await readFile(config, 'utf8')).split(/\r?\n/u)) {
      const match = line.match(/^\s*(@lesliechan721:)?registry\s*=\s*(.*?)\s*$/iu);
      if (!match) continue;
      const url = match[2].replace(/^(['"])(.*)\1$/u, '$2').replace(/\$\{([^}]+)\}/gu, (_, key) => env[key] ?? '');
      if (match[1]) scoped = url;
      else fallback = url;
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const raw = scoped ?? readEnvironmentValue(env, 'npm_config_registry') ?? env.NPM_CONFIG_REGISTRY
    ?? fallback ?? 'https://registry.npmjs.org/';
  if (!/^https?:\/\/[^\s\\?#]+$/iu.test(raw)) throw new Error();
  const base = new URL(raw);
  if (base.username || base.password) throw new Error();
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}

function proxyFor(base: URL, env: NodeJS.ProcessEnv, platform = process.platform): URL | undefined {
  const variable = (key: string) => readEnvironmentValue(env, key, platform) || readEnvironmentValue(env, key.toUpperCase(), platform);
  const host = base.hostname.toLowerCase();
  const port = base.port || (base.protocol === 'https:' ? '443' : '80');
  for (const entry of (variable('no_proxy') || '').toLowerCase().split(/[\s,]+/u)) {
    if (!entry) continue;
    const [name, matchPort] = entry.split(/:(?=\d+$)/u);
    if (matchPort && matchPort !== port) continue;
    const domain = name.replace(/^\*?\./u, '');
    if (name === '*' || host === domain || host.endsWith('.' + domain)) return undefined;
  }
  const address = variable(base.protocol === 'https:' ? 'https_proxy' : 'http_proxy') || variable('all_proxy');
  return address ? new URL(address) : undefined;
}

interface RegistryRequest {
  registry: URL;
  proxy?: URL;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

class InvalidResponse extends Error {}

function decode(text: string) {
  try { return parseUniqueJson(text); } catch { throw new InvalidResponse(); }
}

function transport(url: URL) {
  return url.protocol === 'https:' ? https : http;
}

function proxyHeaders(proxy: URL) {
  const credentials = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password);
  return credentials === ':' ? {} : { 'Proxy-Authorization': 'Basic ' + Buffer.from(credentials).toString('base64') };
}

function tunnel(proxy: URL, endpoint: URL, signal: AbortSignal): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const authority = endpoint.hostname + ':' + (endpoint.port || '443');
    const req = transport(proxy).request(proxy.origin, { method: 'CONNECT', path: authority, agent: false, signal,
      headers: { Host: authority, ...proxyHeaders(proxy) } });
    req.once('error', reject);
    req.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length || signal.aborted) {
        socket.destroy();
        return reject(new Error());
      }
      const host = endpoint.hostname.replace(/^\[|\]$/gu, '');
      const secure = tls.connect({ socket, host, servername: isIP(host) ? undefined : host });
      secure.on('error', reject);
      resolve(secure);
    });
    req.end();
  });
}

async function fetchDistTags({ registry, proxy, signal, env }: RegistryRequest): Promise<unknown> {
  if (proxy && !['http:', 'https:'].includes(proxy.protocol)) {
    const result = await runPackageManager('npm', ['view', '@lesliechan721/aw', 'dist-tags', '--json',
      ...registryArgs('npm', registry.href)], env, signal, limit);
    if (!result.ok) throw new Error();
    return decode(result.output);
  }
  const endpoint = new URL('-/package/@lesliechan721%2Faw/dist-tags', registry);
  const socket = proxy && endpoint.protocol === 'https:' ? await tunnel(proxy, endpoint, signal) : undefined;
  const forward = proxy && !socket ? proxy : undefined;
  return new Promise((resolve, reject) => {
    const options: https.RequestOptions = socket ? { createConnection: () => socket }
      : forward ? { agent: false, path: endpoint.href, headers: { Host: endpoint.host, ...proxyHeaders(forward) } }
      : { agent: false };
    // A URL with userinfo would make Node add origin Authorization automatically.
    const req = transport(forward ?? endpoint).get(forward?.origin ?? endpoint, { ...options, signal }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        return reject(new Error());
      }
      let size = 0;
      const chunks: Buffer[] = [];
      response.on('error', reject);
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) response.destroy(new InvalidResponse());
        else chunks.push(chunk);
      });
      response.once('end', () => {
        try { resolve(decode(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
      });
    });
    req.once('error', reject);
  });
}

type QueryResult = { tags: Tags; registryUrl: string; env: NodeJS.ProcessEnv }
  | { error: 'cliUpdateRegistryInvalid' | 'cliUpdateRegistryUnavailable' | 'cliUpdateRegistryTimeout' };

export async function queryRegistry(base: NodeJS.ProcessEnv,
  options: { fetchDistTags?: typeof fetchDistTags; signal?: AbortSignal; platform?: NodeJS.Platform } = {}): Promise<QueryResult> {
  let request: RegistryRequest;
  const timeout = AbortSignal.timeout(5000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    const registry = await registryBase(base);
    const inherited = resolveProxyEnvironment(base, await observeNetworkProxy(base));
    const env = Object.fromEntries(Object.entries(inherited).filter(([key]) =>
      !/^(?:npm_config_|yarn_)(?:@lesliechan721:)?registry$/iu.test(key)));
    // Yarn Classic looks up npm scope settings before its own default registry.
    env.npm_config_registry = env.YARN_REGISTRY = env['npm_config_@lesliechan721:registry'] = registry.href;
    request = { registry, proxy: proxyFor(registry, env, options.platform), env, signal };
  } catch { return { error: 'cliUpdateRegistryInvalid' }; }
  try {
    const tags = parseTags(await (options.fetchDistTags ?? fetchDistTags)(request));
    return tags ? { tags, registryUrl: request.registry.href, env: request.env } : { error: 'cliUpdateRegistryInvalid' };
  } catch (error) {
    if (timeout.aborted) return { error: 'cliUpdateRegistryTimeout' };
    return { error: error instanceof InvalidResponse ? 'cliUpdateRegistryInvalid' : 'cliUpdateRegistryUnavailable' };
  }
}
