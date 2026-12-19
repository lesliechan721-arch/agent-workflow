import { resolveAcpPreset } from '../validate.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { ensure, envValue, json, noLinks } from '../common.js';
import type { EvalAgentRef, IsolationLevel, EvalSessionRequest } from '../types.js';
import type { Sandbox } from '../runner/environment.js';

const authEnv =
  /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS)$/i;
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
    if (e.code !== 'ENOENT') throw e;
  });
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
    type Settings = { env?: Record<string, unknown>; apiKeyHelper?: string };
    const settings = await json<Settings>(file).catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return invalid;
    for (const [key, value] of Object.entries(settings.env ?? {})) {
      if (authEnv.test(key) && typeof value === 'string') env[key] = value;
      else if (/^(AWS_|ANTHROPIC_|CLAUDE_CODE_USE_)/.test(key) && typeof value === 'string') {
        level = 'host-shared';
        env[key] = value;
      } else if (/auth|token|key|proxy|credential/i.test(key)) level = 'host-shared';
    }
    if (settings.apiKeyHelper) {
      level = 'host-shared';
      helper = settings.apiKeyHelper;
    }
  }
  return { dir, env, helper, level: level as IsolationLevel };
}

export async function authIsolation(
  id: EvalAgentRef['driver'],
  host: NodeJS.ProcessEnv,
  ref: Pick<EvalSessionRequest, 'acpCommand' | 'acpPreset'>,
) {
  const claude = id === 'claude' ? await claudeSettings(host) : undefined;
  const custom = id === 'acp' && resolveAcpPreset(ref) === 'custom';
  const level: IsolationLevel = custom ? 'host-shared' : (claude?.level ?? 'strict');
  return { level, custom, dir: claude?.dir, diagnostic: claude?.diagnostic };
}

export async function inspectIsolation(
  id: EvalAgentRef['driver'],
  host: NodeJS.ProcessEnv,
  targets: readonly string[],
  ref: Pick<EvalSessionRequest, 'acpCommand' | 'acpPreset'> = {},
) {
  const { level, custom, dir, diagnostic } = await authIsolation(id, host, ref);
  const detected = new Set<string>();
  if (level === 'host-shared') {
    const roots = [dir, homeOf(host) && path.join(homeOf(host)!, '.agents')];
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
        : [],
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

export async function credentialState(agent: EvalAgentRef, host: NodeJS.ProcessEnv) {
  const { driver } = agent;
  if (driver === 'acp' && resolveAcpPreset(agent) === 'custom') return 'unknown';
  const keys = driver === 'claude' ? claudeCredential : allowedEnv[driver];
  if (Object.keys(host).some((key) => keys.test(key) && host[key])) return 'present';
  const [dir, name] = credentialFile(driver, host);
  try {
    if (dir && (await exists(path.join(dir, name)))?.isFile()) return 'present';
    if (driver === 'claude' && dir && (await exists(path.join(dir, 'settings.json')))?.isFile())
      return 'unknown';
    return 'missing';
  } catch {
    return 'unknown';
  }
}

export function isolateCustomEnv(env: NodeJS.ProcessEnv) {
  for (const key of Object.keys(env)) if (/^(?:HTTPS?|ALL)_PROXY$/i.test(key)) delete env[key];
}

export async function prepareAuth(
  agent: EvalAgentRef,
  box: Sandbox,
  secrets: string[],
  host = process.env,
  purpose: 'session' | 'models' = 'session',
) {
  if (agent.driver === 'acp' && resolveAcpPreset(agent) === 'custom') {
    isolateCustomEnv(box.env);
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
  await copy(dir, dest, name);
  if (agent.driver === 'claude') {
    const settings = await claudeSettings(host);
    if (settings.diagnostic) throw new Error(settings.diagnostic);
    const { level } = settings;
    const helper = purpose === 'models' ? undefined : settings.helper;
    const env =
      purpose === 'models'
        ? Object.fromEntries(Object.entries(settings.env).filter(([key]) => authEnv.test(key)))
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
