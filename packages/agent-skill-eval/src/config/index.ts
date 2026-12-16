import fs from 'node:fs/promises';
import path from 'node:path';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core';
import { ensure, envValue, EvalError, noLinks, segment } from '../common.js';
import { agent, bool, dict, one, parseAgent, shape, string, validateModelOptions } from '../validate.js';
import type { EvalAgentRef, EvalConfiguredAgentRef, EvalUserConfigV1 } from '../types.js';

export interface ConfigOptions {
  config?: string;
  noConfig?: boolean;
  env?: NodeJS.ProcessEnv;
}
export interface UserConfigResult {
  configPath: string | null;
  source: 'flag' | 'env' | 'default' | 'disabled';
  exists: boolean;
  config: EvalUserConfigV1;
}

export function resolveConfigPath(
  { config, noConfig, env = process.env }: ConfigOptions = {},
  pathApi = path,
): Pick<UserConfigResult, 'source' | 'configPath'> {
  if (noConfig) return { source: 'disabled', configPath: null };
  const windows = pathApi.sep === '\\';
  const get = (name: string) => envValue(env, name, windows);
  const absolute = (s?: string): s is string =>
    !!s && pathApi.isAbsolute(s) && (!windows || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(s));
  const file = config ?? get('AW_SKILL_EVAL_CONFIG');
  if (config !== undefined || file) {
    ensure(absolute(file), 'absolute config path');
    ensure(!file.split(windows ? /[\\/]/ : '/').includes('..'), 'config path');
    return { source: config === undefined ? 'env' : 'flag', configPath: pathApi.normalize(file) };
  }
  const xdg = get('XDG_CONFIG_HOME');
  const home = get(windows ? 'APPDATA' : 'HOME');
  const base = absolute(xdg) ? xdg : absolute(home) ? (windows ? home : pathApi.join(home, '.config')) : null;
  return { source: 'default', configPath: base && pathApi.join(base, 'aw-skill-eval', 'config.json') };
}

function checkSensitive(value: unknown): void {
  const sensitive = (s: string) =>
    /:\/\/[^/\s@]+@|\b(?:sk-|gh[pousr]_|github_pat_|bearer\s+)|(?:token|password|secret|api[_-]?key)\s*[:=]/i.test(
      s,
    );
  const reject = () => {
    throw new EvalError('sensitiveConfigRejected', 'Remove credentials from Eval config.', 3);
  };
  if (typeof value === 'string' && sensitive(value)) reject();
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (
        sensitive(key) ||
        /(?:secret|password|passwd|token|apikey|privatekey|credential|authorization)/i.test(
          key.replace(/[-_]/g, ''),
        )
      )
        reject();
      checkSensitive(child);
    }
  }
}

const configured = (label: boolean) => (input: unknown) => {
  shape({
    driver: one('codex', 'pi', 'claude', 'acp'),
    model: string,
    'effort?': string,
    'acpPreset?': one('agy'),
    ...(label ? { 'label?': string } : {}),
  })(input);
  const ref = input as EvalConfiguredAgentRef;
  validateModelOptions(ref);
  ensure(!ref.acpPreset || ref.driver === 'acp', 'preset');
};

function invalidConfig(): never {
  throw new EvalError('invalidConfig', 'Expected a valid aw.eval-config.v1 file.', 3);
}

export function parseUserConfig(input: unknown): EvalUserConfigV1 {
  try {
    checkSensitive(input);
    shape({
      schemaVersion: one('aw.eval-config.v1'),
      'defaultJudge?': (v) => (typeof v === 'string' ? string(v) : configured(false)(v)),
      'judges?': dict(configured(true)),
      'targets?': dict(
        shape({
          'label?': string,
          'default?': bool,
          materializationPlatform: one(...PLATFORM_TARGETS),
          agent: configured(false),
        }),
      ),
    })(input);
    const config = input as EvalUserConfigV1;
    for (const key of Object.keys(config.targets ?? {})) segment(key);
    for (const key of Object.keys(config.judges ?? {}))
      ensure(key.trim() && !key.includes(':'), 'judge name');
    if (typeof config.defaultJudge === 'string')
      ensure(Object.hasOwn(config.judges ?? {}, config.defaultJudge), 'defaultJudge');
    return config;
  } catch (e) {
    if (e instanceof EvalError && e.code === 'sensitiveConfigRejected') throw e;
    return invalidConfig();
  }
}

export async function loadUserConfig(options: ConfigOptions = {}): Promise<UserConfigResult> {
  const location = resolveConfigPath(options);
  const empty: UserConfigResult = {
    ...location,
    exists: false,
    config: { schemaVersion: 'aw.eval-config.v1' },
  };
  if (!location.configPath) return empty;
  const stat = await fs.lstat(location.configPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return invalidConfig();
  });
  if (!stat) {
    if (location.source === 'default') return empty;
    throw new EvalError('invalidArguments', 'Config file not found.', 2);
  }
  if (!stat.isFile()) return invalidConfig();
  let input: unknown;
  try {
    await noLinks(location.configPath);
    input = JSON.parse(await fs.readFile(location.configPath, 'utf8'));
  } catch {
    return invalidConfig();
  }
  return { ...location, exists: true, config: parseUserConfig(input) };
}

function lookup<T>(map: Readonly<Record<string, T>> | undefined, name: string): T {
  if (!map || !Object.hasOwn(map, name)) throw new EvalError('unknownPreset', 'Unknown Eval preset.', 2);
  return map[name];
}

export function resolveTargetPreset(name: string, config?: EvalUserConfigV1) {
  const { materializationPlatform, agent, label } = lookup(config?.targets, name);
  return { id: name, materializationPlatform, agent: { ...agent }, ...(label ? { label } : {}) };
}

export function resolveJudgeSpecOrPreset(spec: string, config?: EvalUserConfigV1): EvalAgentRef {
  const ref = spec.includes(':') ? parseAgent(spec) : { ...lookup(config?.judges, spec) };
  if ('label' in ref) delete ref.label;
  agent(ref);
  return ref;
}
