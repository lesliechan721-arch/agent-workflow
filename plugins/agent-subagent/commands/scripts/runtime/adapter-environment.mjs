import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fail, fields, NATIVE_PLATFORMS, object, redact, redactionNeedles, text } from './contracts.mjs';

const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const protectedName = (key) => /^(?:AW_PLUGIN_|AW_SUBAGENT_|AW_COMMAND_|AW_NATIVE_)/i.test(key)
  || /^(?:AW_AGENT_SKILL_EVAL_PROCESS_MARKER|AW_HOME|AW_CODEX_HOME|AW_CLAUDE_HOME)$/i.test(key);
const plainObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

export function validateEnvironmentConfig(executor) {
  for (const field of ['env', 'envFrom']) {
    const values = Object.hasOwn(executor, field) ? executor[field] : {};
    if (!plainObject(values) || Object.entries(values).some(([key, value]) => !variableName.test(key) || protectedName(key) || typeof value !== 'string' || value.includes('\0') || !value.isWellFormed() || (field === 'envFrom' && (!variableName.test(value) || protectedName(value))))) fail('environmentInvalid', 'Use valid ordinary environment names and host references; AW control variables cannot be customized.');
  }
  const targetKey = (key) => process.platform === 'win32' ? key.toUpperCase() : key;
  const keys = [...Object.keys(executor.env ?? {}), ...Object.keys(executor.envFrom ?? {})].map(targetKey);
  if (new Set(keys).size !== keys.length) fail('environmentConflict', 'A target variable cannot occur in both env and envFrom.');
}

const proxyVariable = /^(?:https?|all|no)_proxy$/i;
const endpoints = ['url', 'httpProxy', 'httpsProxy', 'allProxy'];

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function validPolicy(policy, global) {
  if (fields(policy, ['mode'])) return global ? policy.mode === 'inherit' : ['inherit-global', 'direct'].includes(policy.mode);
  if (!fields(policy, ['mode', 'proxy']) || policy.mode !== 'custom' || !fields(policy.proxy, [...endpoints, 'noProxy'])) return false;
  return endpoints.some((key) => policy.proxy[key]) && Object.entries(policy.proxy).every(([key, value]) => {
    if (!text(value) || !value.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return false;
    if (key === 'noProxy') return !/@|:\/\//u.test(value);
    if (value.includes('://***@')) return false;
    const url = parseUrl(value);
    return Boolean(url?.hostname) && url.port !== '0' && /^(?:https?|socks4a?|socks5h?):\/\/[^\s/?#\\]+\/?$/iu.test(value)
      && !/%(?:0[0-9a-f]|1[0-9a-f]|7f)|%(?![a-f\d]{2})|:\/?$/iu.test(value);
  });
}

// The standalone command bundle cannot import AW internals. Read only the v1
// projection from the host home, never from an executor option or the workspace.
function applyProxy(environment, home, executor) {
  if (!home || !path.isAbsolute(home)) return;
  let config;
  try {
    const file = path.join(home, 'network-proxy.json');
    if (!lstatSync(home).isDirectory() || !lstatSync(file).isFile()) return;
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch { return; }
  if (!fields(config, ['kind', 'schemaVersion', 'global', 'agents']) || config.kind !== 'aw-network-proxy'
    || config.schemaVersion !== 1 || !validPolicy(config.global, true) || !object(config.agents)
    || !Object.entries(config.agents).every(([key, policy]) => NATIVE_PLATFORMS.includes(key) && validPolicy(policy, false))) return;
  const adapter = executor.adapter === 'acp' ? executor.acpPreset : executor.adapter;
  const target = adapter === 'agy' ? 'antigravity' : adapter === 'claude-code' ? 'claude' : adapter;
  const agent = config.agents[target];
  const policy = agent && agent.mode !== 'inherit-global' ? agent : config.global;
  if (policy.mode === 'inherit') return;
  for (const key of Object.keys(environment)) if (proxyVariable.test(key)) delete environment[key];
  if (policy.mode === 'direct') return;
  const { url, httpProxy, httpsProxy, allProxy, noProxy } = policy.proxy;
  for (const [key, value] of Object.entries({ HTTP_PROXY: httpProxy ?? url, HTTPS_PROXY: httpsProxy ?? url,
    ALL_PROXY: allProxy ?? url, NO_PROXY: noProxy })) {
    if (value) environment[key] = environment[key.toLowerCase()] = value;
  }
}

export function proxyCredentials(environment) {
  const values = new Set();
  for (const [name, value] of Object.entries(environment)) {
    if (!proxyVariable.test(name) || !value?.includes('@')) continue;
    const url = parseUrl(value);
    if (!url) continue;
    for (const part of [url.username, url.password]) {
      if (!part) continue;
      values.add(part);
      try { values.add(decodeURIComponent(part)); } catch { /* Preserve the encoded value. */ }
    }
  }
  return redactionNeedles({}, [...values]).sort((a, b) => b.length - a.length);
}

export function maskProxyText(value, credentials) {
  if (!credentials.length) return value;
  // A short password must not rewrite unrelated words or the URL scheme.
  const tokens = credentials.map((secret) => {
    const literal = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return secret.length < 4 ? `(?<!\\w)${literal}(?!\\w)` : literal;
  });
  const url = /\b((?:https?|socks4a?|socks5h?):\/\/)[^\s/?#"]*@([^\s/?#"]+)/i;
  return value.replace(new RegExp([url.source, ...tokens].join('|'), 'gi'),
    (_, scheme, host) => scheme ? `${scheme}***@${host}` : '[redacted]');
}

export function resolveAdapterEnvironment(source = process.env, executor = {}) {
  validateEnvironmentConfig(executor);
  const host = { ...source };
  const environment = Object.fromEntries(Object.entries(host).filter(([key, value]) => typeof value === 'string' &&
    !/^AW_(?:PLUGIN|SUBAGENT|COMMAND)_/i.test(key)));
  const referenced = {};
  const secretValues = [];
  for (const [target, origin] of Object.entries(executor.envFrom ?? {})) {
    const sourceKey = process.platform === 'win32' ? Object.keys(host).find((key) => key.toUpperCase() === origin.toUpperCase()) : origin;
    if (sourceKey === undefined || !Object.hasOwn(host, sourceKey) || typeof host[sourceKey] !== 'string') fail('environmentSourceMissing', 'A configured envFrom host variable is missing. Set the source variable before running.');
    if (host[sourceKey].includes('\0')) fail('environmentInvalid', 'An envFrom host value contains NUL.');
    referenced[target] = host[sourceKey];
    secretValues.push(host[sourceKey]);
  }
  for (const [target, value] of Object.entries({ ...(executor.env ?? {}), ...referenced })) {
    if (process.platform === 'win32') for (const key of Object.keys(environment)) {
      if (key.toUpperCase() === target.toUpperCase()) delete environment[key];
    }
    environment[target] = value;
  }
  applyProxy(environment, host.AW_HOME ?? host.AW_COMMAND_PROXY_HOME, executor);
  secretValues.push(...proxyCredentials(environment));
  if (executor.options) {
    const recognizableSecrets = [...secretValues, ...Object.entries(environment)
      .filter(([name]) => /KEY|TOKEN|SECRET|PASSWORD|AUTH/i.test(name)).map(([, value]) => value)]
      .filter((value) => value.length >= 8);
    if (Object.values(executor.options).some((value) => redact(value, {}, recognizableSecrets) !== value)) {
      fail('executorInvalid', 'Adapter options must be non-sensitive. Use envFrom to supply credentials.');
    }
  }
  return { environment, secretValues };
}
export function adapterEnvironment(source = process.env, executor = {}) {
  return resolveAdapterEnvironment(source, executor).environment;
}
