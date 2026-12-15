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
    for (const name of Object.keys(obj))
      ensure(
        !name.endsWith('?') && (Object.hasOwn(rules, name) || Object.hasOwn(rules, name + '?')),
        'field ' + name,
      );
    for (const [key, rule] of Object.entries(rules)) {
      const name = key.replace(/\?$/, '');
      if (key === name || Object.hasOwn(obj, name)) rule(obj[name]);
    }
  };
export function unique(values: string[]): void {
  ensure(new Set(values).size === values.length, 'duplicate identifiers');
}

export const agent: Rule = (x) => {
  shape({
    driver: one('codex', 'pi', 'claude', 'acp'),
    'acpPreset?': one('agy', 'custom'),
    'acpCommand?': list(string, 1),
    'model?': string,
    'effort?': string,
    'extraArgs?': list(string),
  })(x);
  const ref = x as import('./types.js').EvalAgentRef;
  ensure(
    ref.driver === 'acp'
      ? (ref.acpPreset === 'custom' || (!ref.acpPreset && !!ref.acpCommand)) === !!ref.acpCommand
      : !ref.acpPreset && !ref.acpCommand,
    'ACP preset',
  );
};
