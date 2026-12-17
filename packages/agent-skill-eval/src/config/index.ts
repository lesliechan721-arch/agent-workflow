import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core';
import { ensure, envValue, EvalError, noLinks, segment } from '../common.js';
import {
  agent,
  bool,
  dict,
  list,
  one,
  parseAgent,
  parseTier,
  unique,
  shape,
  string,
  validateModelOptions,
} from '../validate.js';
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
  const checkPath = (value: string) =>
    ensure(!value.split(windows ? /[\\/]/ : '/').includes('..'), 'config path');
  const file = config ?? get('AW_SKILL_EVAL_CONFIG');
  if (config !== undefined || file) {
    ensure(absolute(file), 'absolute config path');
    checkPath(file);
    return { source: config === undefined ? 'env' : 'flag', configPath: pathApi.normalize(file) };
  }
  const xdg = get('XDG_CONFIG_HOME');
  const home = get(windows ? 'APPDATA' : 'HOME');
  if (xdg) checkPath(xdg);
  if (!absolute(xdg) && home) checkPath(home);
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
    'acpPreset?': (v) => ensure(v === 'agy', 'ACP preset (only agy can be saved)'),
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
    return validateConfig(input);
  } catch (e) {
    if (e instanceof EvalError && e.code === 'sensitiveConfigRejected') throw e;
    return invalidConfig();
  }
}

// Only errors from persisted input indicate a broken file. Validate edits
// with the same schema while preserving their argument diagnostics.
function validateConfig(input: unknown): EvalUserConfigV1 {
  checkSensitive(input);
  shape({
    schemaVersion: one('aw.eval-config.v1'),
    'defaultJudge?': (v) => (typeof v === 'string' ? string(v) : configured(false)(v)),
    'judges?': dict(configured(true)),
    'targets?': dict(
      shape({
        'label?': string,
        'default?': bool,
        'tiers?': (v) => {
          list(parseTier, 1)(v);
          ensure(new Set(v as string[]).size === (v as string[]).length, 'duplicate --tier');
        },
        materializationPlatform: (v) => ensure(PLATFORM_TARGETS.some((target) => target === v), '--platform'),
        agent: configured(false),
      }),
    ),
  })(input);
  const config = input as EvalUserConfigV1;
  const names = Object.keys(config.targets ?? {}).map(segment);
  unique(names.map((name) => name.toLowerCase()));
  for (const key of Object.keys(config.judges ?? {}))
    ensure(key.trim() && !key.includes(':'), 'judge name');
  if (typeof config.defaultJudge === 'string')
    ensure(Object.hasOwn(config.judges ?? {}, config.defaultJudge), 'defaultJudge');
  return config;
}

export function loadUserConfig(options: ConfigOptions = {}): Promise<UserConfigResult> {
  return readConfig(options, 'read');
}

async function readConfig(options: ConfigOptions, mode: 'read' | 'edit'): Promise<UserConfigResult> {
  const location = resolveConfigPath(options);
  const empty: UserConfigResult = {
    ...location,
    exists: false,
    config: { schemaVersion: 'aw.eval-config.v1' },
  };
  if (!location.configPath) {
    ensure(mode === 'read', 'config path for editing');
    return empty;
  }
  if (mode === 'edit') await noLinks(location.configPath).catch(invalidConfig);
  const stat = await fs.lstat(location.configPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return invalidConfig();
  });
  if (!stat) {
    if (mode === 'edit' || location.source === 'default') return empty;
    throw new EvalError('invalidArguments', 'Config file not found.', 2);
  }
  if (!stat.isFile()) return invalidConfig();
  let input: unknown;
  try {
    await noLinks(location.configPath);
    const bytes = await fs.readFile(location.configPath);
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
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

export type ConfigEdit =
  | {
      kind: 'set-target';
      name: string;
      platform: string;
      agent: string;
      label?: string;
      tiers?: string[];
      default?: boolean;
    }
  | { kind: 'set-judge'; name: string; agent: string; label?: string; default?: boolean }
  | { kind: 'set-default-judge'; spec: string }
  | { kind: 'unset'; group: 'target' | 'judge'; name: string }
  | { kind: 'unset'; group: 'default-judge' };

function editedConfig(config: EvalUserConfigV1, edit: ConfigEdit): EvalUserConfigV1 {
  if (edit.kind === 'set-default-judge') checkSensitive(edit.spec);
  if (edit.kind === 'set-target' || edit.kind === 'set-judge') {
    checkSensitive({ [edit.name]: edit });
    if (edit.label !== undefined) ensure(edit.label.trim() && !edit.label.includes('\0'), '--label');
  }
  switch (edit.kind) {
    case 'set-target': {
      const target = {
        materializationPlatform: edit.platform,
        agent: parseAgent(edit.agent),
        ...(edit.label !== undefined ? { label: edit.label } : {}),
        ...(edit.tiers ? { tiers: edit.tiers } : {}),
        ...(edit.default !== undefined ? { default: edit.default } : {}),
      };
      return validateConfig({ ...config, targets: { ...config.targets, [edit.name]: target } });
    }
    case 'set-judge': {
      const judge = { ...parseAgent(edit.agent), ...(edit.label !== undefined ? { label: edit.label } : {}) };
      return validateConfig({
        ...config,
        judges: { ...config.judges, [edit.name]: judge },
        ...(edit.default ? { defaultJudge: edit.name } : {}),
      });
    }
    case 'set-default-judge': {
      const defaultJudge = edit.spec.includes(':') ? parseAgent(edit.spec) : edit.spec;
      if (typeof defaultJudge === 'string') lookup(config.judges, defaultJudge);
      return validateConfig({ ...config, defaultJudge });
    }
    case 'unset': {
      if (edit.group === 'default-judge') {
        const { defaultJudge, ...rest } = config;
        if (defaultJudge === undefined) throw new EvalError('unknownPreset', 'No default judge.', 2);
        return validateConfig(rest);
      }
      const group = edit.group === 'target' ? 'targets' : 'judges';
      const presets: Record<string, unknown> = { ...config[group] };
      lookup(presets, edit.name);
      if (group === 'judges' && config.defaultJudge === edit.name)
        throw new EvalError(
          'invalidConfig',
          'Judge is referenced by defaultJudge. Change or unset it first.',
          3,
        );
      delete presets[edit.name];
      return validateConfig({ ...config, [group]: presets });
    }
  }
}

async function publishConfig(file: string, config: EvalUserConfigV1): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await noLinks(file);
  const temp = path.join(dir, '.eval-' + randomUUID());
  const handle = await fs.open(temp, 'wx', 0o600);
  let published = false;
  try {
    try {
      await handle.writeFile(JSON.stringify(config, null, 2) + '\n');
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
    published = true;
  } finally {
    if (!published) await fs.rm(temp, { force: true });
  }
}

export async function editUserConfig(edit: ConfigEdit, options: ConfigOptions = {}) {
  const { configPath, config } = await readConfig(options, 'edit');
  ensure(configPath, 'config path for editing');
  const next = editedConfig(config, edit);
  const warnings: string[] = [];
  if (edit.kind === 'set-target' && edit.default) {
    for (const tier of next.targets![edit.name].tiers ?? []) {
      const names = Object.entries(next.targets!)
        .filter(([, t]) => t.default && t.tiers?.includes(tier))
        .map(([name]) => name);
      if (names.length > 1) warnings.push(tier + ' 档将同时使用以下默认目标：' + names.join('、'));
    }
  }
  await publishConfig(configPath, next).catch(invalidConfig);
  return { configPath, warnings };
}
