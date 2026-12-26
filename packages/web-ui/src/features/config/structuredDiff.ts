import type { UiLocale } from '../../types.ts';
import { deepEqual, isRecord, resolveObjectProperties } from './configEngine.ts';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigSchemaField } from './configTypes.ts';

export const MASK = '[redacted]';

type Operation = 'add' | 'change' | 'unset';
interface ArrayChange {
  op: 'add' | 'remove' | 'change';
  label: string;
  summary?: string;
  children?: StructuredDiffNode[];
}
export type StructuredDiffNode =
  | { kind: 'scalar'; key: string; title: string; op: Operation; oldDisplay: string; newDisplay: string;
      fallbackNote?: string; sensitive?: 'add' | 'replace' | 'clear' }
  | { kind: 'object'; key: string; title: string; op: Operation; children: StructuredDiffNode[]; unchangedCount: number }
  | { kind: 'array'; key: string; title: string; items: ArrayChange[]; unchangedCount: number };

interface DiffField extends ConfigSchemaField {
  enum?: readonly unknown[];
  oneOf?: readonly unknown[];
  properties?: Record<string, DiffField>;
  items?: DiffField;
}

export interface ConfigDiffChange {
  key: string;
  field?: DiffField;
  oldValue?: unknown;
  newValue?: unknown;
  // An explicit unset may restore the same effective value.
  op?: Operation;
  fallbackNote?: string;
}

function operation({ op, oldValue, newValue }: ConfigDiffChange): Operation {
  return op ?? (newValue == null ? 'unset' : oldValue == null ? 'add' : 'change');
}

function property(field: DiffField | undefined, value: unknown, key: string): DiffField | undefined {
  if (!field) return;
  const properties = field.variants ? resolveObjectProperties(field, value).properties : field.properties;
  return properties && Object.hasOwn(properties, key) ? properties[key] : field.additionalProperties || undefined;
}

export function redact(value: unknown, field?: DiffField): unknown {
  if (field?.sensitive) return MASK;
  if (Array.isArray(value)) return value.map(item => redact(item, field?.items));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redact(child, property(field, value, key))]));
}

export function redactedPatch(changes: readonly ConfigDiffChange[]) {
  const set = changes.filter(change => operation(change) !== 'unset');
  const unset = changes.filter(change => operation(change) === 'unset');
  return {
    set: set.length ? Object.fromEntries(set.map(c => [c.key, redact(c.newValue, c.field)])) : undefined,
    unset: unset.length ? unset.map(c => c.key) : undefined,
  };
}

export function displayScalar(value: unknown, field: DiffField | undefined, locale: UiLocale): string {
  const m = getConfigMessages(locale);
  if (value == null) return m.originUnset;
  for (const options of [field?.choices?.presets, field?.enum, field?.oneOf]) {
    for (const option of options ?? []) {
      if (!isRecord(option) || (option.const ?? option.value) !== value) continue;
      const label = option.title ?? option.label;
      if (typeof label === 'string') return label;
    }
  }
  if (typeof value === 'boolean') return value ? m.boolTrue : m.boolFalse;
  return value === '' ? '""' : String(value);
}

function identity(value: unknown, field: DiffField | undefined, index: number, uniqueBy?: string) {
  if (isRecord(value)) {
    for (const keys of uniqueBy ? [[uniqueBy]] : [['id'], ['name'], ['executor', 'model']]) {
      const parts = keys.map(key => value[key]);
      if (keys.some(key => property(field, value, key)?.sensitive)) continue;
      if (parts.every(part => typeof part === 'number' || (typeof part === 'string' && part.trim()))) {
        return { key: JSON.stringify([keys, parts]), label: parts.join(' · ') };
      }
    }
  }
  return { key: String(index), label: '#' + (index + 1) };
}

function arrayDiff(before: unknown[], after: unknown[], schema: DiffField | undefined, locale: UiLocale) {
  const field = schema?.items;
  const uniqueBy = schema?.validation?.uniqueBy;
  const remaining = new Map<string, number[]>();
  const removed = new Set(before.keys());
  before.forEach((item, index) => {
    const { key } = identity(item, field, index, uniqueBy);
    const indices = remaining.get(key) ?? [];
    indices.push(index);
    remaining.set(key, indices);
  });
  const items: ArrayChange[] = [];
  const moved: ArrayChange[] = [];
  let unchangedCount = 0;
  after.forEach((newValue, index) => {
    const { key, label } = identity(newValue, field, index, uniqueBy);
    const previous = remaining.get(key)?.shift();
    if (previous !== undefined) removed.delete(previous);
    const oldValue = previous === undefined ? undefined : before[previous];
    const node = diff({ key: label, field, oldValue, newValue }, locale);
    const summary = previous !== undefined && previous !== index ? '#' + (previous + 1) + ' → #' + (index + 1) : undefined;
    if (!node) {
      unchangedCount++;
      if (summary) moved.push({ op: 'change', label, summary });
    } else items.push({ op: previous === undefined ? 'add' : 'change', label, summary,
      children: node.kind === 'object' ? node.children : [node] });
  });
  for (const index of removed) {
    const oldValue = before[index];
    const { label } = identity(oldValue, field, index, uniqueBy);
    const node = diff({ key: label, field, oldValue }, locale);
    items.push({ op: 'remove', label, children: node?.kind === 'object' ? node.children : node ? [node] : [] });
  }
  // Insertions and deletions shift indices. Only report moves when the membership is unchanged.
  if (moved.length && items.every(item => item.op === 'change')) {
    items.push(...moved);
    unchangedCount -= moved.length;
  }
  return { items, unchangedCount };
}

function diff(change: ConfigDiffChange, locale: UiLocale): StructuredDiffNode | undefined {
  const { key, field, oldValue, newValue, fallbackNote } = change;
  if (!change.op && deepEqual(oldValue, newValue)) return;
  const title = field?.title ?? key;
  const op = operation(change);
  if (field?.sensitive) {
    const m = getConfigMessages(locale);
    const sensitive = op === 'unset' ? 'clear' : op === 'add' ? 'add' : 'replace';
    return { kind: 'scalar', key, title, op, sensitive, fallbackNote,
      oldDisplay: oldValue == null ? m.originUnset : m.originStored,
      newDisplay: { add: m.addSecret, replace: m.replaceSecret, clear: m.clearSecret }[sensitive] };
  }
  if (Array.isArray(oldValue) || Array.isArray(newValue)) {
    const result = arrayDiff(Array.isArray(oldValue) ? oldValue : [], Array.isArray(newValue) ? newValue : [],
      field, locale);
    return { kind: 'array', key, title, ...result };
  }
  if (isRecord(oldValue) || isRecord(newValue)) {
    const before = isRecord(oldValue) ? oldValue : {};
    const after = isRecord(newValue) ? newValue : {};
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    const children: StructuredDiffNode[] = [];
    for (const child of keys) {
      const previous = property(field, before, child);
      const current = property(field, after, child);
      const node = diff({ key: child, field: previous?.sensitive ? previous : current ?? previous,
        oldValue: Object.hasOwn(before, child) ? before[child] : undefined,
        newValue: Object.hasOwn(after, child) ? after[child] : undefined }, locale);
      if (node) children.push(node);
    }
    return { kind: 'object', key, title, op, children, unchangedCount: keys.size - children.length };
  }
  return { kind: 'scalar', key, title, op, fallbackNote,
    oldDisplay: displayScalar(oldValue, field, locale), newDisplay: displayScalar(newValue, field, locale) };
}

export function buildStructuredDiffNodes(changes: readonly ConfigDiffChange[], locale: UiLocale): StructuredDiffNode[] {
  return changes.map(change => diff(change, locale)).filter(node => node !== undefined);
}
