import { CONFIGURED_ACP_PRESETS, EVAL_TIERS, type EvalTier } from './types.js';
import type { AcpPresetId, EvalAgentRef, EvalSessionRequest } from './types.js';
import { ensure } from './common.js';

type Rule = (input: unknown) => unknown;
export const string: Rule = (x) => ensure(typeof x === 'string' && x.trim() && !x.includes('\0'), 'string');
export const content: Rule = (x) => ensure(typeof x === 'string', 'content');
export const bool: Rule = (x) => ensure(typeof x === 'boolean', 'boolean');
export const integer =
  (min = 1): Rule =>
  (x) =>
    ensure(typeof x === 'number' && Number.isSafeInteger(x) && x >= min, 'integer');
export const one =
  (...values: readonly string[]): Rule =>
  (x) =>
    ensure(typeof x === 'string' && values.includes(x), values.join('/'));
export function parseTier(input: unknown): EvalTier {
  one(...EVAL_TIERS)(input);
  return input as EvalTier;
}

export const list =
  (rule: Rule, min = 0): Rule =>
  (x) => {
    ensure(Array.isArray(x) && x.length >= min, 'list');
    x.forEach((value) => rule(value));
  };
export const dict =
  (rule: Rule): Rule =>
  (x) => {
    ensure(x && typeof x === 'object' && !Array.isArray(x), 'object');
    Object.values(x).forEach((value) => rule(value));
  };
export const shape =
  (rules: Record<string, Rule>): Rule =>
  (x) => {
    ensure(x && typeof x === 'object' && !Array.isArray(x), 'object');
    const obj = x as Record<string, unknown>;
    const allowed = Object.keys(rules).map((key) => key.replace(/\?$/, ''));
    for (const name of Object.keys(obj))
      ensure(
        !name.endsWith('?') && (Object.hasOwn(rules, name) || Object.hasOwn(rules, name + '?')),
        `field ${name} (allowed: ${allowed.join(', ')})`,
      );
    for (const [key, rule] of Object.entries(rules)) {
      const name = key.replace(/\?$/, '');
      if (key === name || Object.hasOwn(obj, name)) rule(obj[name]);
    }
  };
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function nonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

const price: Rule = value => ensure(nonNegativeNumber(value), 'price');
const pricingRate = shape({
  inputPerMillionUsd: price, outputPerMillionUsd: price,
  'cacheReadPerMillionUsd?': price, 'thinkingPerMillionUsd?': price,
});

export function pricingRates(value: unknown): void {
  dict(pricingRate)(value);
  for (const key of Object.keys(value ?? {})) string(key);
}

export function unique(values: string[]): void {
  ensure(new Set(values).size === values.length, 'duplicate identifiers');
}

function acpPreset(value: unknown): asserts value is AcpPresetId {
  one(...CONFIGURED_ACP_PRESETS, 'custom')(value);
}

export function resolveAcpPreset(ref: Pick<EvalSessionRequest, 'acpCommand' | 'acpPreset'>): AcpPresetId {
  if (ref.acpPreset !== undefined) acpPreset(ref.acpPreset);
  return ref.acpCommand?.length ? 'custom' : (ref.acpPreset ?? 'agy');
}

export const validEffort = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(v);

export const validModel = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && !v.startsWith('-') && !/[\s\p{Cc}]/u.test(v);

export function validateModelOptions({ model, effort }: Pick<EvalAgentRef, 'model' | 'effort'>): void {
  if (model !== undefined) ensure(validModel(model), 'model');
  if (effort !== undefined) ensure(validEffort(effort), 'effort');
}

export function parseModelSpec(value: string) {
  const at = value.lastIndexOf('@');
  const model = at < 0 ? value : value.slice(0, at);
  if (!validModel(model)) return;
  if (at < 0) return { model };
  const effort = value.slice(at + 1);
  if (validEffort(effort)) return { model, effort };
}

export function parseAgent(value: string): EvalAgentRef {
  const parts = /^([a-z]+)(?:\/([a-z]+))?:([^\s]+)$/.exec(value);
  ensure(parts && (!parts[2] || parts[1] === 'acp'), 'driver[/preset]:model[@effort]');
  const spec = parseModelSpec(parts[3]);
  ensure(spec, 'model or effort');
  const driver = parts[1];
  if (driver === 'acp') {
    const preset = parts[2] ?? 'agy';
    acpPreset(preset);
    return { driver, ...spec, acpPreset: preset };
  }
  ensure(driver === 'pi' || driver === 'claude' || driver === 'codex', 'driver');
  return { driver, ...spec };
}

export const agent: Rule = (x) => {
  shape({
    driver: one('codex', 'pi', 'claude', 'acp'),
    'acpPreset?': string,
    'acpCommand?': list(string, 1),
    'model?': string,
    'effort?': string,
    'extraArgs?': list(string),
  })(x);
  const ref = x as EvalAgentRef;
  validateModelOptions(ref);
  if (ref.driver === 'acp') {
    ref.acpPreset = resolveAcpPreset(ref);
    ensure(ref.acpPreset !== 'custom' || ref.acpCommand?.length, 'custom ACP command');
  } else ensure(!ref.acpPreset && !ref.acpCommand, 'ACP preset');
};
