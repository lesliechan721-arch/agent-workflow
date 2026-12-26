import { isRecord, resolveAcpPreset } from '../validate.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { digest, ensure, envValue, json, noLinks } from '../common.js';
import { sensitiveText } from '../secrets.js';
import type { EffectiveEndpointSummary, EvalAgentRef, IsolationLevel, EvalSessionRequest } from '../types.js';
import { redactor, type Sandbox } from '../runner/environment.js';
import { codexProvider } from './codex-provider.js';
import { piModels } from './pi-models.js';

const authEnv =
  /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS)$/i;
// Host process credentials take precedence. Only these settings.json keys
// can be carried into project-only sessions, and discovery omits aliases.
const claudeSettingsAuth = new Set(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']);
const claudeModelAliases = new Set([
  'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
]);
const secretEnv = /_(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN)$/i;
const claudeCredential = /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$/i;

function collectCredentials(value: unknown, secrets: string[], key = ''): void {
  if (Array.isArray(value)) {
    for (const item of value) collectCredentials(item, secrets, key);
  } else if (value && typeof value === 'object') {
    for (const [field, item] of Object.entries(value)) collectCredentials(item, secrets, field);
  } else if (
    typeof value === 'string' &&
    value &&
    (secretEnv.test(key) ||
      /^(?:key|token|access|refresh|(?:access|refresh|id|auth|oauth)[_-]?token|api[_-]?key|(?:client[_-]?)?secret|password|credential)$/i.test(
        key,
      ))
  ) {
    secrets.push(value);
  }
}

const homeOf = (env: NodeJS.ProcessEnv) => envValue(env, 'HOME') ?? envValue(env, 'USERPROFILE');
async function exists(file: string) {
  return fs.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
  });
}

const opencodeKeys = [
  'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY', 'XAI_API_KEY', 'DEEPSEEK_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'OPENCODE_API_KEY',
];

function providerKeys(host: NodeJS.ProcessEnv) {
  return opencodeKeys.flatMap((key) => {
    const value = envValue(host, key);
    return value?.trim() ? [{ key, value }] : [];
  });
}

function loginRecord(value: unknown) {
  if (!value || typeof value !== 'object' || !('host' in value) || !('login' in value)) return;
  const { host, login } = value;
  if (typeof host === 'string' && host.trim() && typeof login === 'string' && login.trim())
    return { host, login };
}

async function copilotAuth(host: NodeJS.ProcessEnv) {
  for (const key of ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) {
    const token = envValue(host, key);
    if (token?.trim()) return { kind: 'token', token } as const;
  }
  const home = homeOf(host);
  if (home) {
    const file = path.join(home, '.copilot', 'config.json');
    if ((await exists(file))?.isFile()) {
      await noLinks(file);
      const raw = await fs.readFile(file, 'utf8');
      // Keep quoted strings (including URLs and escaped quotes) intact in JSONC.
      const clean = raw.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*/g, (s) => s.startsWith('//') ? '' : s);
      try {
        const data: unknown = JSON.parse(clean);
        if (data && typeof data === 'object') {
          const loggedInUsers = 'loggedInUsers' in data && Array.isArray(data.loggedInUsers)
            ? data.loggedInUsers.map(loginRecord).filter((user) => user !== undefined) : [];
          const lastLoggedInUser = 'lastLoggedInUser' in data ? loginRecord(data.lastLoggedInUser) : undefined;
          if (lastLoggedInUser || loggedInUsers.length)
            return { kind: 'keychain', home, config: { loggedInUsers, lastLoggedInUser } } as const;
        }
      } catch {
        // Malformed metadata gives no evidence of a login. Never echo config contents.
      }
    }
  }
  return { kind: 'missing' } as const;
}

async function claudeSettings(host: NodeJS.ProcessEnv): Promise<{
  dir: string | undefined;
  env: Record<string, string>;
  helper: string | undefined;
  level: IsolationLevel;
  diagnostic?: string;
}> {
  const home = homeOf(host);
  const dir = envValue(host, 'CLAUDE_CONFIG_DIR') ?? (home ? path.join(home, '.claude') : undefined);
  if (Object.entries(host).some(([key, value]) => value && claudeCredential.test(key))) {
    return { dir, env: {}, helper: undefined, level: 'project-only' as const };
  }
  const file = dir && path.join(dir, 'settings.json');
  const env: Record<string, string> = {};
  let level: IsolationLevel = 'project-only';
  let helper: string | undefined;
  const stat = file ? await exists(file) : undefined;
  if (file && stat) {
    const invalid = { dir, env, helper, level: 'host-shared' as const, diagnostic: 'Invalid Claude settings.json.' };
    if (!stat.isFile()) return invalid;
    await noLinks(file);
    const settings: unknown = await json(file).catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (!isRecord(settings) || (settings.env !== undefined && !isRecord(settings.env)) ||
      (settings.apiKeyHelper !== undefined && typeof settings.apiKeyHelper !== 'string')) return invalid;
    for (const [key, value] of Object.entries(settings.env ?? {})) {
      if (claudeSettingsAuth.has(key) || claudeModelAliases.has(key)) {
        if (typeof value !== 'string') return invalid;
        env[key] = value;
      } else if (/^(AWS_|ANTHROPIC_|CLAUDE_CODE_USE_)/i.test(key) || /auth|token|key|proxy|credential/i.test(key)) {
        level = 'host-shared';
      }
    }
    if (settings.apiKeyHelper) {
      level = 'host-shared';
      helper = settings.apiKeyHelper;
    }
  }
  return { dir, env, helper, level };
}

export async function authIsolation(
  id: EvalAgentRef['driver'],
  host: NodeJS.ProcessEnv,
  ref: Pick<EvalSessionRequest, 'acpCommand' | 'acpPreset'>,
) {
  const claude = id === 'claude' ? await claudeSettings(host) : undefined;
  const preset = id === 'acp' ? resolveAcpPreset(ref) : undefined;
  const copilot = preset === 'copilot' ? (await copilotAuth(host)).kind : undefined;
  const custom = preset === 'custom';
  const level: IsolationLevel = custom || copilot === 'keychain' ? 'host-shared' : (claude?.level ?? 'strict');
  return { level, custom, copilot, dir: claude?.dir, diagnostic: claude?.diagnostic };
}

export async function inspectIsolation(
  id: EvalAgentRef['driver'],
  host: NodeJS.ProcessEnv,
  targets: readonly string[],
  ref: Pick<EvalSessionRequest, 'acpCommand' | 'acpPreset'> = {},
) {
  const { level, custom, copilot, dir, diagnostic } = await authIsolation(id, host, ref);
  const detected = new Set<string>();
  if (level === 'host-shared') {
    const home = homeOf(host);
    const roots = [dir, home && path.join(home, '.agents')];
    if (home && copilot === 'keychain') roots.push(path.join(home, '.copilot'), path.join(home, '.claude'));
    async function scan(root: string, depth: number): Promise<void> {
      if (!(await exists(root))?.isDirectory()) return;
      for (const entry of await readDirectoryEntries(root)) {
        const item = path.join(root, entry.name);
        if (entry.isDirectory() && depth) await scan(item, depth - 1);
        if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') {
          detected.add(path.basename(root));
          const declared = /^name:\s*['"]?([^'"\s]+)/m.exec(await fs.readFile(item, 'utf8'))?.[1];
          if (declared) detected.add(declared);
        }
      }
    }
    for (const root of roots)
      if (root) {
        await scan(path.join(root, 'skills'), 2);
        await scan(path.join(root, 'plugins'), 8);
      }
  }
  return {
    level,
    detectedUserSkills: [...detected],
    conflictingSkills: targets.filter((t) => detected.has(t)),
    ...(diagnostic ? { credentialState: 'unknown' as const } : {}),
    notes:
      level === 'host-shared'
        ? [
            custom
              ? 'Custom ACP isolation is unverified.'
              : (diagnostic ?? 'Shared host authentication may affect results.'),
          ]
        : copilot === 'missing' ? ['Set COPILOT_GITHUB_TOKEN or run copilot login.'] : [],
  };
}

const allowedEnv = {
  codex: /^(OPENAI_API_KEY|CODEX_API_KEY)$/i,
  pi: /^(ANTHROPIC|GOOGLE|GEMINI|OPENAI|OPENROUTER)_API_KEY$/i,
  claude: authEnv,
  acp: /^$/,
};

function credentialFile(id: EvalAgentRef['driver'], host: NodeJS.ProcessEnv) {
  const home = homeOf(host);
  switch (id) {
    case 'codex':
      return [envValue(host, 'CODEX_HOME') ?? (home && path.join(home, '.codex')), 'auth.json'] as const;
    case 'pi':
      return [
        envValue(host, 'PI_CODING_AGENT_DIR') ?? (home && path.join(home, '.pi/agent')),
        'auth.json',
      ] as const;
    case 'claude':
      return [
        envValue(host, 'CLAUDE_CONFIG_DIR') ?? (home && path.join(home, '.claude')),
        '.credentials.json',
      ] as const;
    case 'acp':
      return [home && path.join(home, '.gemini/antigravity-cli'), 'antigravity-oauth-token'] as const;
  }
}

async function readCodexProvider(dir: string | undefined, host: NodeJS.ProcessEnv) {
  if (!dir) return;
  const file = path.join(dir, 'config.toml');
  const stat = await exists(file);
  if (!stat) return;
  await noLinks(file);
  ensure(stat.isFile(), 'Codex config.toml');
  return codexProvider(await fs.readFile(file), host);
}

async function readPiModels(dir: string | undefined, host: NodeJS.ProcessEnv) {
  if (!dir) return;
  try {
    const file = path.join(dir, 'models.json');
    const stat = await exists(file);
    if (!stat) return;
    await noLinks(file);
    ensure(stat.isFile(), 'Pi models.json');
    return piModels(await fs.readFile(file), host);
  } catch {
    throw new Error('Invalid Pi models.json.');
  }
}

export async function credentialState(agent: EvalAgentRef, host: NodeJS.ProcessEnv) {
  const { driver } = agent;
  if (driver === 'acp') {
    switch (resolveAcpPreset(agent)) {
      case 'custom': return 'unknown';
      case 'opencode': return providerKeys(host).length ? 'present' : 'unknown';
      case 'copilot': return (await copilotAuth(host)).kind === 'missing' ? 'missing' : 'present';
    }
  }
  const keys = driver === 'claude' ? claudeCredential : allowedEnv[driver];
  if (Object.keys(host).some((key) => keys.test(key) && host[key])) return 'present';
  const [dir, name] = credentialFile(driver, host);
  try {
    if (dir && (await exists(path.join(dir, name)))?.isFile()) return 'present';
    if (driver === 'codex' && (await readCodexProvider(dir, host))?.credential) return 'present';
    if (driver === 'pi' && (await readPiModels(dir, host))?.credential) return 'present';
    if (driver === 'claude' && dir && (await exists(path.join(dir, 'settings.json')))?.isFile())
      return 'unknown';
    return 'missing';
  } catch {
    return 'unknown';
  }
}

export async function prepareAuth(
  agent: EvalAgentRef,
  box: Sandbox,
  secrets: string[],
  host = process.env,
  purpose: 'session' | 'models' = 'session',
) {
  const preset = agent.driver === 'acp' ? resolveAcpPreset(agent) : undefined;
  if (preset === 'opencode') {
    for (const { key, value } of providerKeys(host)) {
      box.env[key] = value;
      secrets.push(value);
    }
    return 'strict';
  }
  if (preset === 'copilot') {
    const auth = await copilotAuth(host);
    const dir = path.join(box.auth, 'copilot');
    await fs.mkdir(dir, { mode: 0o700 });
    box.env.COPILOT_HOME = dir;
    box.env.COPILOT_AUTO_UPDATE = 'false';
    box.env.COPILOT_TELEMETRY_DISABLED = 'true';
    if (auth.kind === 'keychain') {
      await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(auth.config), { mode: 0o600, flag: 'wx' });
      box.env.HOME = auth.home;
      return 'host-shared';
    }
    if (auth.kind === 'token') {
      box.env.COPILOT_GITHUB_TOKEN = auth.token;
      secrets.push(auth.token);
    }
    return 'strict';
  }
  if (preset === 'custom') {
    for (const key of Object.keys(box.env)) if (/^(?:HTTPS?|ALL)_PROXY$/i.test(key)) delete box.env[key];
    return 'host-shared';
  }
  const allow = allowedEnv[agent.driver];
  for (const [k, v] of Object.entries(host))
    if (allow.test(k) && v) {
      box.env[k] = v;
      if (secretEnv.test(k)) secrets.push(v);
    }
  async function copy(dir: string | undefined, dest: string, name: string) {
    await fs.mkdir(dest, { recursive: true, mode: 0o700 });
    if (!dir) return;
    const file = path.join(dir, name);
    if (!(await exists(file))) return;
    await noLinks(file);
    const data = await fs.readFile(file, 'utf8');
    try {
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed === 'string' && name === 'antigravity-oauth-token') secrets.push(parsed);
      else collectCredentials(parsed, secrets);
    } catch {
      if (data.trim()) secrets.push(data.trim());
    }
    await fs.writeFile(path.join(dest, name), data, { mode: 0o600, flag: 'wx' });
  }
  const [dir, name] = credentialFile(agent.driver, host);
  const dest = {
    codex: box.env.CODEX_HOME!,
    pi: box.env.PI_CODING_AGENT_DIR!,
    claude: box.env.CLAUDE_CONFIG_DIR!,
    acp: path.join(box.home, '.gemini/antigravity-cli'),
  }[agent.driver];
  const pi = agent.driver === 'pi' ? await readPiModels(dir, host) : undefined;
  await copy(dir, dest, name);
  const provider = agent.driver === 'codex' ? await readCodexProvider(dir, host) : pi;
  if (provider?.config) {
    secrets.push(...provider.secrets);
    // A shorter credential may be a prefix of a longer header or token.
    secrets.sort((a, b) => b.length - a.length);
    for (const [key, value] of provider.env) box.env[key] = value;
    const file = agent.driver === 'pi' ? 'models.json' : 'config.toml';
    await fs.writeFile(path.join(dest, file), provider.config, { mode: 0o600, flag: 'wx' });
  }
  if (agent.driver === 'claude') {
    const settings = await claudeSettings(host);
    if (settings.diagnostic) throw new Error(settings.diagnostic);
    const { level } = settings;
    const helper = purpose === 'models' ? undefined : settings.helper;
    const env =
      purpose === 'models'
        ? Object.fromEntries(Object.entries(settings.env).filter(([key]) => claudeSettingsAuth.has(key)))
        : settings.env;
    if (
      purpose === 'models' &&
      !(await exists(path.join(dest, name))) &&
      ![...Object.keys(box.env), ...Object.keys(env)].some(
        (key) => claudeCredential.test(key) && (box.env[key] || env[key]),
      )
    )
      throw new Error('No isolated Claude credential');
    if (level === 'host-shared') await fs.writeFile(path.join(box.auth, 'host-shared'), '');
    if (Object.keys(env).length || helper) {
      for (const [key, value] of Object.entries(env)) if (secretEnv.test(key)) secrets.push(value);
      ensure(!helper || typeof helper === 'string', 'credential helper');
      await fs.writeFile(
        path.join(box.auth, 'settings.json'),
        JSON.stringify({ env, apiKeyHelper: helper }),
        {
          mode: 0o600,
        },
      );
    }
    return level;
  }
  return 'strict';
}

type Channel = EffectiveEndpointSummary['channel'];

function endpoint(
  id: string | undefined, channel: Channel, baseUrl?: string, secrets: readonly string[] = [],
) {
  const sensitive = (value: string) => sensitiveText.test(value) ||
    secrets.some(secret => secret && value.toLowerCase().includes(secret.toLowerCase()));
  const provider = id && /^[\w.-]+$/.test(id) && !sensitive(id) ? id : null;
  const url = baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  const http = url?.host && ['http:', 'https:'].includes(url.protocol) ? url : null;
  const local = http && /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|.+\.local)\.?$/i.test(http.hostname);
  const effectiveEndpoint: EffectiveEndpointSummary = {
    provider, channel: local ? 'local-proxy' : channel,
    baseUrlHost: http && !sensitive(http.host) ? http.origin : null,
  };
  // Only the digest binds the service route. Never persist URL credentials, query or fragment.
  const redact = redactor([...secrets]);
  const route = http && http.pathname.split('/').map(redact).join('/');
  const endpointDigest = digest([provider, effectiveEndpoint.channel, http && redact(http.origin), route]);
  return { effectiveEndpoint, endpointDigest };
}

async function loginData(dir: string | undefined, name: string): Promise<Record<string, unknown>> {
  if (!dir) return {};
  const file = path.join(dir, name);
  if (!(await exists(file))?.isFile()) return {};
  await noLinks(file);
  const data = await json(file);
  return isRecord(data) ? data : {};
}

export async function resolveEffectiveEndpoint(
  agent: EvalAgentRef, host: NodeJS.ProcessEnv = process.env,
): Promise<EffectiveEndpointSummary> {
  return (await resolveEndpoint(agent, host)).effectiveEndpoint;
}

async function endpointAuth(driver: EvalAgentRef['driver'], host: NodeJS.ProcessEnv) {
  const [dir, name] = credentialFile(driver, host);
  const login = await loginData(dir, name).catch((): Record<string, unknown> => ({}));
  const secrets: string[] = [];
  collectCredentials(login, secrets);
  for (const [key, value] of Object.entries(host))
    if (value && allowedEnv[driver].test(key) && secretEnv.test(key)) secrets.push(value);
  const get = (key: string) => envValue(host, key)?.trim() || undefined;
  return { dir, login, secrets, get };
}

async function resolveEndpoint(agent: EvalAgentRef, host: NodeJS.ProcessEnv) {
  const { driver, model = '' } = agent;
  if (driver === 'acp') {
    const preset = resolveAcpPreset(agent);
    switch (preset) {
      case 'agy': return endpoint(preset, 'oauth');
      case 'custom': return endpoint(undefined, 'unknown');
      case 'opencode': return endpoint(preset, providerKeys(host).length ? 'api-key' : 'unknown');
      case 'copilot': {
        const auth = await copilotAuth(host).catch(() => undefined);
        return endpoint(preset, auth?.kind === 'token' ? 'api-key' : auth?.kind === 'keychain' ? 'oauth' : 'unknown');
      }
    }
  }
  if (driver === 'pi') return (await piEndpointResolver(host))(model);
  const { dir, login, secrets, get } = await endpointAuth(driver, host);
  if (driver === 'codex') {
    const config = await readCodexProvider(dir, host).catch(() => undefined);
    const key = config?.credential || get('OPENAI_API_KEY') || get('CODEX_API_KEY') || login.OPENAI_API_KEY;
    const oauth = login.tokens || login.auth_mode === 'chatgpt' || login.auth_mode === 'oauth';
    return endpoint(config?.id ?? 'openai', key ? 'api-key' : oauth ? 'oauth' : 'unknown',
      config?.baseUrl ?? get('OPENAI_BASE_URL'), secrets.concat(config?.secrets ?? []));
  }
  const settings = await claudeSettings(host).catch(() => undefined);
  const field = (name: string) => get(name) ?? envValue(settings?.env ?? {}, name);
  const key = field('ANTHROPIC_API_KEY') || field('ANTHROPIC_AUTH_TOKEN') || settings?.helper;
  const oauth = field('CLAUDE_CODE_OAUTH_TOKEN') || login.claudeAiOauth;
  collectCredentials(settings?.env, secrets);
  return endpoint('anthropic', key ? 'api-key' : oauth ? 'oauth' : 'unknown', field('ANTHROPIC_BASE_URL'), secrets);
}

// Load the provider directory once for the entire Pi model listing.
export async function piEndpointResolver(host: NodeJS.ProcessEnv) {
  const { dir, login, secrets, get } = await endpointAuth('pi', host);
  const pi = await readPiModels(dir, host).catch(() => undefined);
  const known = new Set(Object.keys(login).filter(key => isRecord(login[key])));
  for (const key of Object.keys(host)) {
    if (!allowedEnv.pi.test(key) || !host[key]?.trim()) continue;
    const vendor = key.split('_')[0].toLowerCase();
    known.add(vendor === 'gemini' ? 'google' : vendor);
  }
  return (model: string) => {
    const slash = model.indexOf('/');
    const prefix = slash > 0 ? model.slice(0, slash) : undefined;
    const matches = [...(pi?.endpoints ?? [])].filter(([, group]) => group.models.has(model));
    // A slash may be part of the model ID itself. Prefer a configured provider,
    // then a unique full ID match. Never borrow an arbitrary provider's credentials.
    const provider = prefix && pi?.endpoints.has(prefix) ? prefix
      : matches.length === 1 ? matches[0][0] : prefix ?? (known.size === 1 ? [...known][0] : undefined);
    const group = provider ? pi?.endpoints.get(provider) : undefined;
    const auth = provider && Object.hasOwn(login, provider) ? login[provider] : undefined;
    const oauth = isRecord(auth) && (auth.type === 'oauth' || auth.access);
    const envKey = provider && provider.toUpperCase() + '_API_KEY';
    const key = group?.credential || (isRecord(auth) && (auth.type === 'api_key' || auth.key)) ||
      (envKey && allowedEnv.pi.test(envKey) && get(envKey)) || (provider === 'google' && get('GEMINI_API_KEY'));
    const baseUrl = group?.models.get(provider === prefix ? model.slice(slash + 1) : model) ?? group?.baseUrl;
    return endpoint(provider, oauth ? 'oauth' : key ? 'api-key' : 'unknown', baseUrl, secrets.concat(pi?.secrets ?? []));
  };
}

// Codex receives the isolated provider configuration, never the host's OPENAI_BASE_URL.
export function sessionEndpoint(agent: EvalAgentRef, env: NodeJS.ProcessEnv = process.env) {
  const host = agent.driver === 'codex'
    ? Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'OPENAI_BASE_URL'))
    : env;
  return resolveEndpoint(agent, host);
}
