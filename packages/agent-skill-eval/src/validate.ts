import { CONFIGURED_ACP_PRESETS, EVAL_TIERS, type EvalTier } from './types.js';
import type { AcpPresetId, EvalAgentRef, EvalSessionRequest } from './types.js';
import { ensure, EvalError } from './common.js';
import { sensitiveConfigKey } from './secrets.js';

type Rule = (input: unknown) => unknown;
export const string: Rule = (x) => ensure(typeof x === 'string' && x.trim() && !x.includes('\0'), 'string');
export const content: Rule = (x) => ensure(typeof x === 'string', 'content');
export const bool: Rule = (x) => ensure(typeof x === 'boolean', 'boolean');
export const integer =
  (min = 1): Rule =>
  (x) =>
    ensure(typeof x === 'number' && Number.isSafeInteger(x) && x >= min, 'integer');
export const timeoutMs: Rule = (x) =>
  ensure(typeof x === 'number' && Number.isSafeInteger(x) && x > 0 && x <= 2_147_483_647, 'timeoutMs (1..2147483647)');
export const one =
  (...values: readonly string[]): Rule =>
  (x) =>
    ensure(typeof x === 'string' && values.includes(x), values.join('/'));
export function parseTier(input: unknown): EvalTier {
  one(...EVAL_TIERS)(input);
  return input as EvalTier;
}

const credentialKey = /AIza[\w-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-|eyJ[\w-]{10,}|glpat-|npm_|pypi-/i;

function safeKey(key: string): string {
  // sensitiveConfigKey also checks sensitiveText. Opaque tokens may have neither a name nor a known prefix.
  return /^[a-zA-Z0-9._/@:-]{1,64}$/.test(key) && !sensitiveConfigKey(key) &&
    !credentialKey.test(key) && !/[\w-]{33,}/.test(key) ? key : '[<redacted-key>]';
}

// Keep the separator on each part so paths compose through custom rules that call other validators.
class FieldError extends EvalError {
  constructor(readonly path: string, readonly reason: string) {
    super('invalidArguments', `Invalid field ${path.replace(/^\./, '')} (${reason})`, 2);
  }
}

function validateChild(rule: Rule, value: unknown, path: string): void {
  try {
    rule(value);
  } catch (e) {
    if (e instanceof FieldError) throw new FieldError(path + e.path, e.reason);
    if (!(e instanceof EvalError && e.code === 'invalidArguments')) throw e;
    // Suite unions check their discriminator before entering a branch's shape.
    if (isRecord(value)) {
      if (path === '.interaction') path += '.mode';
      if (path === '.stopPolicy') path += '.kind';
    }
    throw new FieldError(path, e.message.replace(/^Invalid /, ''));
  }
}

export const list =
  (rule: Rule, min = 0): Rule =>
  (x) => {
    ensure(Array.isArray(x) && x.length >= min, min > 0 ? 'non-empty list' : 'list');
    x.forEach((value, index) => validateChild(rule, value, `[${index}]`));
  };
export const dict =
  (rule: Rule): Rule =>
  (x) => {
    ensure(isRecord(x), 'object');
    for (const [key, value] of Object.entries(x)) validateChild(rule, value, '.' + safeKey(key));
  };
export const shape =
  (rules: Record<string, Rule>): Rule =>
  (x) => {
    ensure(isRecord(x), 'object');
    for (const name of Object.keys(x)) {
      if (name.endsWith('?') || !(Object.hasOwn(rules, name) || Object.hasOwn(rules, name + '?'))) {
        const allowed = Object.keys(rules).map((key) => key.replace(/\?$/, ''));
        throw new FieldError('.' + safeKey(name), 'allowed: ' + allowed.join(', '));
      }
    }
    for (const [key, rule] of Object.entries(rules)) {
      const name = key.replace(/\?$/, '');
      if (key === name || Object.hasOwn(x, name)) validateChild(rule, x[name], '.' + name);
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
  if (model !== undefined && !validModel(model))
    throw new FieldError('.model', 'model ID without whitespace, controls or a leading dash');
  if (effort !== undefined && !validEffort(effort))
    throw new FieldError('.effort', 'alphanumeric ID with optional dots, underscores or dashes');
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
