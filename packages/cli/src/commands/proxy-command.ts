import { commandResult, type CommandResult } from '../output/public-result.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import {
  endpointFields, isProxyAgent, observeNetworkProxy, parseProxyEndpoint, proxyView, writeNetworkProxy,
  type NetworkProxyConfigV1, type ProxyEndpointConfig,
} from '../utils/network-proxy.js';
import { parseUniqueJson } from '../utils/strict-json.js';

interface ProxyOptions extends ProxyEndpointConfig {
  agent?: string;
  mode?: string;
  urlStdin?: boolean;
  all?: boolean;
}

const initial: NetworkProxyConfigV1 = {
  schemaVersion: 1, kind: 'aw-network-proxy', global: { mode: 'inherit' }, agents: {},
};

async function readEndpoint(stdin: NodeJS.ReadableStream): Promise<ProxyEndpointConfig> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let input = '';
  for await (const chunk of stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    try { input += decoder.decode(bytes, { stream: true }); }
    finally { bytes.fill(0); }
  }
  input += decoder.decode();
  return parseProxyEndpoint(input.trimStart().startsWith('{') ? parseUniqueJson(input) : { url: input.replace(/\r?\n$/u, '') });
}

class ProxyOptionError extends Error {}

type Change = (current: NetworkProxyConfigV1) => NetworkProxyConfigV1;

async function parseChange(verb: 'set' | 'unset', raw: ProxyOptions, stdin: NodeJS.ReadableStream): Promise<Change> {
  const { agent, all, mode = 'custom', urlStdin } = raw;
  if (agent !== undefined && !isProxyAgent(agent)) throw new ProxyOptionError('Choose a native --agent target.');
  if (verb === 'unset') {
    if (all && agent) throw new ProxyOptionError('Choose --all or --agent.');
    if (all) return () => initial;
    if (!agent) return (current) => ({ ...current, global: initial.global });
    return (current) => {
      const agents = { ...current.agents };
      delete agents[agent];
      return { ...current, agents };
    };
  }
  const fields: ProxyEndpointConfig = {};
  for (const key of endpointFields) {
    if (raw[key] !== undefined) fields[key] = raw[key];
  }
  if (mode === 'custom') {
    if (urlStdin && Object.keys(fields).length) throw new ProxyOptionError('Use --url-stdin alone for a URL or a JSON endpoint object.');
    const proxy = urlStdin ? await readEndpoint(stdin) : parseProxyEndpoint(fields);
    const policy = { mode, proxy } as const;
    return (current) => agent
      ? { ...current, agents: { ...current.agents, [agent]: policy } }
      : { ...current, global: policy };
  }
  if (urlStdin || Object.keys(fields).length) throw new ProxyOptionError('Only custom mode accepts proxy addresses.');
  if (!agent && mode === 'inherit') return (current) => ({ ...current, global: { mode } });
  if (agent && (mode === 'direct' || mode === 'inherit-global')) {
    return (current) => ({ ...current, agents: { ...current.agents, [agent]: { mode } } });
  }
  throw new ProxyOptionError('Choose inherit or custom globally, or inherit-global, direct or custom with --agent.');
}

export async function proxyCommand(verb: 'show' | 'set' | 'unset', raw: ProxyOptions,
  env: NodeJS.ProcessEnv, stdin: NodeJS.ReadableStream): Promise<CommandResult> {
  const id = `proxy.${verb}` as const;
  if (verb === 'show') return commandResult(id, proxyView(await observeNetworkProxy(env) ?? initial));
  let change: Change;
  try {
    change = await parseChange(verb, raw, stdin);
  } catch (error) {
    // JSON syntax and URL parser errors can contain fragments of the input.
    return commandResult(id, {}, { status: 'failed', diagnostics: [{
      code: 'invalidArguments', severity: 'error',
      message: error instanceof ProxyOptionError
        ? error.message : 'Invalid proxy settings. Supply a supported proxy URL or endpoint object. See aw proxy set --help.',
    }] });
  }
  return withAwHomeMutationLock({ env, action: async (token) => {
    const config = await writeNetworkProxy({ env, token, update: (current) => change(current ?? initial) });
    return commandResult(id, proxyView(config));
  } });
}
