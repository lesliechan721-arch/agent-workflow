import fs from 'node:fs/promises';
import path from 'node:path';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core';
import { ensure, envValue, EvalError, isStrictAbsolutePath, noLinks, publishPrivateJson, segment } from '../common.js';
import { redactCredentials, sensitiveConfigKey, sensitiveText } from '../secrets.js';
import {
  agent,
  bool,
  dict,
  isRecord,
  list,
  one,
  parseAgent,
  parseTier,
  pricingRates,
  unique,
  shape,
  string,
  validateModelOptions,
} from '../validate.js';
import { CONFIGURED_ACP_PRESETS } from '../types.js';
import type { EvalAgentRef, EvalConfiguredAgentRef, EvalConfigProfileV1, EvalUserConfigV1 } from '../types.js';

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
  const checkPath = (value: string) =>
    ensure(!value.split(windows ? /[\\/]/ : '/').includes('..'), 'config path');
  const file = config ?? get('AW_SKILL_EVAL_CONFIG');
  if (config !== undefined || file) {
    ensure(isStrictAbsolutePath(file, pathApi), 'absolute config path');
    checkPath(file);
    return { source: config === undefined ? 'env' : 'flag', configPath: pathApi.normalize(file) };
  }
  const xdg = get('XDG_CONFIG_HOME');
  const home = get(windows ? 'APPDATA' : 'HOME');
  if (xdg) checkPath(xdg);
  const useXdg = isStrictAbsolutePath(xdg, pathApi);
  if (!useXdg && home) checkPath(home);
  const base = useXdg ? xdg : isStrictAbsolutePath(home, pathApi) ? (windows ? home : pathApi.join(home, '.config')) : null;
  return { source: 'default', configPath: base && pathApi.join(base, 'aw-skill-eval', 'config.json') };
}

function checkSensitive(value: unknown): void {
  const reject = () => {
    throw new EvalError('sensitiveConfigRejected', 'Remove credentials from Eval config.', 3);
  };
  if (typeof value === 'string' && sensitiveText.test(value)) reject();
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (sensitiveConfigKey(key)) reject();
      checkSensitive(child);
    }
  }
}

const configured = (label: boolean) => (input: unknown) => {
  shape({
    driver: one('codex', 'pi', 'claude', 'acp'),
    model: string,
    'effort?': string,
    'acpPreset?': one(...CONFIGURED_ACP_PRESETS),
    ...(label ? { 'label?': string } : {}),
  })(input);
  const ref = input as EvalConfiguredAgentRef;
  validateModelOptions(ref);
  ensure(!ref.acpPreset || ref.driver === 'acp', 'preset');
};

const configExpectation = 'Expected a valid aw.eval-config.v1 file';
function invalidConfig(): never {
  throw new EvalError('invalidConfig', configExpectation + '.', 3);
}

function hasConfigVersion(input: unknown): boolean {
  return isRecord(input) && Object.hasOwn(input, 'schemaVersion') && input.schemaVersion === 'aw.eval-config.v1';
}

export function parseUserConfig(input: unknown): EvalUserConfigV1 {
  try {
    return validateConfig(input);
  } catch (e) {
    // Even a credential rejection would disclose something about an unrelated file.
    if (!(e instanceof EvalError) || !hasConfigVersion(input)) return invalidConfig();
    if (e.code === 'sensitiveConfigRejected') throw e;
    if (e.code === 'invalidArguments')
      throw new EvalError('invalidConfig', configExpectation + ': ' + redactCredentials(e.message), 3);
    return invalidConfig();
  }
}

// Only errors from persisted input indicate a broken file. Validate edits
// with the same schema while preserving their argument diagnostics.
function validateConfig(input: unknown): EvalUserConfigV1 {
  checkSensitive(input);
  // Never enumerate unknown fields in diagnostics for an unrelated JSON file.
  if (!hasConfigVersion(input)) return invalidConfig();
  shape({
    schemaVersion: one('aw.eval-config.v1'),
    'defaultJudge?': (v) => (typeof v === 'string' ? string(v) : configured(false)(v)),
    'judges?': dict(configured(true)),
    'profiles?': dict(shape({
      'label?': string,
      targets: list(shape({ ref: string, 'judge?': string }), 1),
      'defaultJudge?': string,
      'userSimulator?': string,
    })),
    'pricingOverrides?': pricingRates,
    'targets?': dict(
      shape({
        'label?': string,
        'default?': bool,
        'tiers?': (v) => {
          list(parseTier, 1)(v);
          ensure(new Set(v as string[]).size === (v as string[]).length, 'duplicate --tier');
        },
        materializationPlatform: (v) =>
          ensure(
            PLATFORM_TARGETS.some((target) => target === v),
            '--platform (expected one of: ' + PLATFORM_TARGETS.join(', ') + ')',
          ),
        agent: configured(false),
      }),
    ),
  })(input);
  const config = input as EvalUserConfigV1;
  const names = Object.keys(config.targets ?? {}).map(segment);
  unique(names.map((name) => name.toLowerCase()));
  for (const key of Object.keys(config.judges ?? {}))
    ensure(key.trim() && !key.includes(':'), 'judge name');
  for (const [name, profile] of Object.entries(config.profiles ?? {})) {
    string(name);
    unique(profile.targets.map(t => t.ref));
    for (const { ref } of profile.targets)
      ensure(Object.hasOwn(config.targets ?? {}, ref), 'profile target reference. Choose an existing target preset.');
    for (const judge of profileJudges(profile))
      ensure(Object.hasOwn(config.judges ?? {}, judge), 'profile judge reference. Choose an existing judge preset.');
  }
  if (typeof config.defaultJudge === 'string')
    ensure(Object.hasOwn(config.judges ?? {}, config.defaultJudge), 'defaultJudge');
  return config;
}

function profileJudges(profile: EvalConfigProfileV1) {
  return [profile.defaultJudge, profile.userSimulator, ...profile.targets.map(t => t.judge)]
    .filter(name => name !== undefined);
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

function lookup<T>(map: Readonly<Record<string, T>> | undefined, name: string, kind: 'target' | 'judge' | 'profile'): T {
  if (!map || !Object.hasOwn(map, name)) {
    const label = /^[A-Za-z0-9._-]{1,64}$/u.test(name) && !sensitiveText.test(name) ? ` "${name}"` : '';
    const hint = map && Object.keys(map).length > 0
      ? 'Check configured presets via "config show --json".'
      : 'No presets loaded; pass "--config <abs-file>" if using a local config file, or inspect via "config show --json".';
    throw new EvalError('unknownPreset', `Unknown ${kind} preset${label}. ${hint}`, 2);
  }
  return map[name];
}

export function resolveProfile(name: string, config?: EvalUserConfigV1) {
  return lookup(config?.profiles, name, 'profile');
}

export function resolveTargetPreset(name: string, config?: EvalUserConfigV1) {
  const { materializationPlatform, agent, label } = lookup(config?.targets, name, 'target');
  return { id: name, materializationPlatform, agent: { ...agent }, ...(label ? { label } : {}) };
}

export function resolveJudgeSpecOrPreset(spec: string, config?: EvalUserConfigV1): EvalAgentRef {
  const ref = spec.includes(':') ? parseAgent(spec) : { ...lookup(config?.judges, spec, 'judge') };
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
  | ({ kind: 'set-profile'; name: string } & EvalConfigProfileV1)
  | { kind: 'set-judge'; name: string; agent: string; label?: string; default?: boolean }
  | { kind: 'set-default-judge'; spec: string }
  | { kind: 'unset'; group: 'target' | 'judge' | 'profile'; name: string }
  | { kind: 'unset'; group: 'default-judge' };

function editedConfig(config: EvalUserConfigV1, edit: ConfigEdit): EvalUserConfigV1 {
  if (edit.kind === 'set-default-judge') checkSensitive(edit.spec);
  if (edit.kind === 'set-target' || edit.kind === 'set-judge') {
    checkSensitive({ [edit.name]: edit });
    if (edit.label !== undefined) ensure(edit.label.trim() && !edit.label.includes('\0'), '--label');
  }
  switch (edit.kind) {
    case 'set-profile': {
      const { kind, name, ...profile } = edit;
      return validateConfig({ ...config, profiles: { ...config.profiles, [name]: profile } });
    }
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
      if (typeof defaultJudge === 'string') lookup(config.judges, defaultJudge, 'judge');
      return validateConfig({ ...config, defaultJudge });
    }
    case 'unset': {
      if (edit.group === 'default-judge') {
        const { defaultJudge, ...rest } = config;
        if (defaultJudge === undefined) throw new EvalError('unknownPreset', 'No default judge.', 2);
        return validateConfig(rest);
      }
      const group = `${edit.group}s` as const;
      const presets: Record<string, unknown> = { ...config[group] };
      lookup(presets, edit.name, edit.group);
      const referenced = Object.values(config.profiles ?? {}).some(profile =>
        group === 'targets' ? profile.targets.some(t => t.ref === edit.name)
          : group === 'judges' && profileJudges(profile).includes(edit.name));
      if (referenced)
        throw new EvalError('invalidConfig', 'Preset is referenced by a profile. Update or remove the profile first.', 2);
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
  await publishPrivateJson(configPath, next).catch(invalidConfig);
  return { configPath, warnings };
}
