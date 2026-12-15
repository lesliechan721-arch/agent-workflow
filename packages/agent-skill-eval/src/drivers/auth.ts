import fs from 'node:fs/promises';
import path from 'node:path';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { ensure, json, noLinks } from '../common.js';
import type { EvalAgentRef, IsolationLevel } from '../types.js';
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
  } else if (typeof value === 'string' && value &&
    (secretEnv.test(key) || /^(?:key|token|access|refresh|(?:access|refresh|id|auth|oauth)[_-]?token|api[_-]?key|(?:client[_-]?)?secret|password|credential)$/i.test(key))) {
    secrets.push(value);
  }
}

const homeOf = (env: NodeJS.ProcessEnv) => env.HOME ?? env.USERPROFILE;
async function exists(file: string) {
  return fs.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
}

async function claudeSettings(host: NodeJS.ProcessEnv) {
  const home = homeOf(host);
  const dir = host.CLAUDE_CONFIG_DIR ?? (home ? path.join(home, '.claude') : undefined);
  if (Object.entries(host).some(([key, value]) => value && claudeCredential.test(key))) {
    return { dir, env: {}, helper: undefined, level: 'project-only' as const };
  }
  const file = dir && path.join(dir, 'settings.json');
  const env: Record<string, string> = {};
  let level: IsolationLevel = 'project-only';
  let helper: string | undefined;
  if (file && (await exists(file))) {
    await noLinks(file);
    const settings = await json<{ env?: Record<string, unknown>; apiKeyHelper?: string }>(file);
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

export async function inspectIsolation(
  id: EvalAgentRef['driver'],
  host: NodeJS.ProcessEnv,
  targets: readonly string[],
) {
  const claude = id === 'claude' ? await claudeSettings(host) : undefined;
  const level = claude?.level ?? 'strict';
  const detected = new Set<string>();
  if (level === 'host-shared') {
    const roots = [claude?.dir, homeOf(host) && path.join(homeOf(host)!, '.agents')];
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
    notes: level === 'host-shared' ? ['Shared host authentication may affect results.'] : [],
  };
}

export async function prepareAuth(agent: EvalAgentRef, box: Sandbox, secrets: string[], host = process.env) {
  const home = homeOf(host);
  const allow = {
    codex: /^(OPENAI_API_KEY|CODEX_API_KEY)$/,
    pi: /^(ANTHROPIC|GOOGLE|GEMINI|OPENAI|OPENROUTER)_API_KEY$/,
    claude: authEnv,
    acp: /^$/,
  }[agent.driver];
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
  if (agent.driver === 'codex')
    await copy(host.CODEX_HOME ?? (home && path.join(home, '.codex')), box.env.CODEX_HOME!, 'auth.json');
  if (agent.driver === 'pi')
    await copy(
      host.PI_CODING_AGENT_DIR ?? (home && path.join(home, '.pi/agent')),
      box.env.PI_CODING_AGENT_DIR!,
      'auth.json',
    );
  if (agent.driver === 'acp' && agent.acpPreset !== 'custom' && !agent.acpCommand) {
    const dir = '.gemini/antigravity-cli';
    await copy(home && path.join(home, dir), path.join(box.home, dir), 'antigravity-oauth-token');
  }
  if (agent.driver === 'claude') {
    const { dir, env, helper, level } = await claudeSettings(host);
    await copy(dir, box.env.CLAUDE_CONFIG_DIR!, '.credentials.json');
    if (level === 'host-shared') await fs.writeFile(path.join(box.auth, 'host-shared'), '');
    if (Object.keys(env).length || helper) {
      for (const [key, value] of Object.entries(env)) if (secretEnv.test(key)) secrets.push(value);
      ensure(!helper || typeof helper === 'string', 'credential helper');
      await fs.writeFile(path.join(box.auth, 'settings.json'), JSON.stringify({ env, apiKeyHelper: helper }), {
        mode: 0o600,
      });
    }
    return level;
  }
  return 'strict';
}
