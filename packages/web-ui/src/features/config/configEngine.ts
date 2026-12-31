import type { CliReceipt, Diagnostic, PlatformTarget } from '../../types.ts';
import type { ConfigMessageKey } from './configMessages.ts';
import type {
  ConfigFieldEntry,
  ConfigJoinSummary,
  ConfigLayerSelection,
  ConfigMutationData,
  ConfigObject,
  ConfigPresentation,
  ConfigReceiptBanner,
  ConfigSchemaField,
  ConfigStringFormat,
  ConfigValidation,
  DerivedConfigSection,
  PerAgentApplyEntry,
  SensitiveDraftState,
  ValidationErrors,
} from './configTypes.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function cloneValue<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return structuredClone(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a).filter((k) => a[k] !== undefined).sort();
    const bKeys = Object.keys(b).filter((k) => b[k] !== undefined).sort();
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key, idx) => key === bKeys[idx] && deepEqual(a[key], b[key]));
  }
  return false;
}

export function isSimpleScalarOrSet(field: ConfigSchemaField): boolean {
  return field.type === 'string' || field.type === 'number' || field.type === 'boolean' || field.type === 'set';
}

export function isComplexCollectionField(field: ConfigSchemaField): boolean {
  if (field.type === 'array' && field.items?.type === 'object') return true;
  if (field.type === 'object' && field.properties) {
    const props = Object.values(field.properties);
    return props.some((p) => p.type === 'array' && p.items?.type === 'object') || props.length >= 2 || Boolean(field.platformOnly);
  }
  return false;
}

/**
 * Find the primary object-array property inside a fixed object (e.g. `candidates` in `defaultPool` or `models` in `native`).
 */
export function findPrimaryObjectArrayProperty(field: ConfigSchemaField): string | null {
  if (field.type !== 'object' || !field.properties) return null;
  for (const [propKey, propSchema] of Object.entries(field.properties)) {
    if (propSchema.type === 'array' && propSchema.items?.type === 'object') {
      return propKey;
    }
  }
  return null;
}

/**
 * Generically derive top-level underline navigation sections from Config Definition v5 fields & presentation.groups.
 * Zero plugin-name hardcoding:
 * - Lightweight plugins (<= 3 simple fields, or <= 1 derived section) omit the tab bar and render directly.
 * - Mixed plugins with both simple scalars and complex collections/objects group scalars into the opening
 *   settings section and promote each complex collection/object field into its own dedicated section tab.
 * - Pure scalar multi-group plugins preserve `presentation.groups` directly.
 */
export function deriveConfigSections(
  fields: Record<string, ConfigSchemaField>,
  presentation: ConfigPresentation | undefined,
  generalTitle: string,
): { sections: DerivedConfigSection[]; showTabs: boolean } {
  const allKeys = Object.keys(fields);
  if (allKeys.length === 0) return { sections: [], showTabs: false };

  // Lightweight shortcut: 1–3 simple scalar/set fields render straight single-column without a tab bar.
  if (allKeys.length <= 3 && allKeys.every((k) => isSimpleScalarOrSet(fields[k]!))) {
    return {
      sections: [
        {
          id: 'general',
          title: presentation?.groups?.[0]?.title ?? generalTitle,
          description: presentation?.groups?.[0]?.description,
          fieldKeys: allKeys,
          kind: 'scalars',
        },
      ],
      showTabs: false,
    };
  }

  const groups = presentation?.groups ?? [];
  const orderedKeys: string[] = [];
  const groupByField = new Map<string, { id: string; title: string; description?: string; advanced?: boolean }>();

  for (const group of groups) {
    for (const key of group.fields) {
      if (fields[key] && !groupByField.has(key)) {
        orderedKeys.push(key);
        groupByField.set(key, group);
      }
    }
  }
  for (const key of allKeys) {
    if (!groupByField.has(key)) orderedKeys.push(key);
  }

  const complexKeys = orderedKeys.filter((k) => isComplexCollectionField(fields[k]!));
  const simpleKeys = orderedKeys.filter((k) => !isComplexCollectionField(fields[k]!));

  // Pure scalar/KV multi-group plugin: preserve presentation.groups directly
  if (complexKeys.length === 0 && groups.length > 1) {
    const sections: DerivedConfigSection[] = [];
    const placed = new Set<string>();
    for (const group of groups) {
      const groupFields = group.fields.filter((k) => Boolean(fields[k]));
      if (groupFields.length === 0) continue;
      for (const k of groupFields) placed.add(k);
      sections.push({
        id: group.id,
        title: group.title,
        description: group.description,
        advanced: group.advanced,
        fieldKeys: groupFields,
        kind: 'group',
      });
    }
    const leftovers = allKeys.filter((k) => !placed.has(k));
    if (leftovers.length > 0) {
      sections.push({
        id: 'other',
        title: generalTitle,
        fieldKeys: leftovers,
        kind: 'group',
      });
    }
    return { sections, showTabs: sections.length > 1 };
  }

  // Dedicated workspace sections (Candidate B pattern):
  // 1) If there are simple top-level scalar fields, open with a calm Policy/General tab.
  // 2) Each complex top-level collection/object field gets its own tab (non-platformOnly before platformOnly).
  const sections: DerivedConfigSection[] = [];
  if (simpleKeys.length > 0) {
    const firstSimpleGroup = groupByField.get(simpleKeys[0]!);
    sections.push({
      id: firstSimpleGroup?.id ?? 'general',
      title: firstSimpleGroup?.title ?? generalTitle,
      description: firstSimpleGroup?.description,
      fieldKeys: simpleKeys,
      kind: 'scalars',
    });
  }

  // Sort complex keys: preserve order, but place platformOnly fields at the end for clean scan order
  const regularComplex = complexKeys.filter((k) => !fields[k]?.platformOnly);
  const platformComplex = complexKeys.filter((k) => Boolean(fields[k]?.platformOnly));
  for (const key of [...regularComplex, ...platformComplex]) {
    const field = fields[key]!;
    const ownerGroup = groupByField.get(key);
    sections.push({
      id: key,
      title: field.title ?? key,
      description: field.description,
      advanced: ownerGroup?.advanced,
      fieldKeys: [key],
      kind: 'collection',
      primaryFieldKey: key,
    });
  }

  return { sections, showTabs: sections.length > 1 };
}

/**
 * Count items displayed next to a collection section tab (e.g. "Model profiles 4").
 */
export function countSectionItems(
  section: DerivedConfigSection,
  fields: Record<string, ConfigSchemaField>,
  values: Record<string, unknown>,
  isCommonLayer: boolean,
): number | null {
  if (section.kind !== 'collection' || !section.primaryFieldKey) return null;
  const field = fields[section.primaryFieldKey];
  if (!field) return null;
  if (isCommonLayer && field.platformOnly) return null;
  const val = values[section.primaryFieldKey];
  if (field.type === 'array') {
    return Array.isArray(val) ? val.length : 0;
  }
  if (field.type === 'object' && field.properties) {
    const arrayProp = findPrimaryObjectArrayProperty(field);
    if (arrayProp && isRecord(val) && Array.isArray(val[arrayProp])) {
      return val[arrayProp].length;
    }
    return isRecord(val) && Object.keys(val).length > 0 ? 0 : null;
  }
  return null;
}

/**
 * Resolve effective properties for a fixed object including active conditional `variants`.
 */
export function resolveObjectProperties(
  field: ConfigSchemaField,
  value: unknown,
): {
  properties: Record<string, ConfigSchemaField>;
  basePropertyKeys: Set<string>;
  variantPropertyKeys: Set<string>;
  activeVariantKey: string | null;
} {
  const baseProps = field.properties ?? {};
  const basePropertyKeys = new Set(Object.keys(baseProps));
  const variantPropertyKeys = new Set<string>();
  const merged: Record<string, ConfigSchemaField> = { ...baseProps };
  let activeVariantKey: string | null = null;

  if (field.variants) {
    const rec = isRecord(value) ? value : {};
    const rawDisc = rec[field.variants.discriminator];
    const discStr =
      rawDisc !== undefined && rawDisc !== null && String(rawDisc) !== ''
        ? String(rawDisc)
        : field.variants.missing;

    let branch = discStr !== undefined ? field.variants.cases[discStr] : undefined;
    if (branch) {
      activeVariantKey = discStr ?? null;
    } else if (field.variants.otherwise) {
      branch = field.variants.otherwise;
      activeVariantKey = '__otherwise__';
    }

    if (branch?.properties) {
      for (const [k, propSchema] of Object.entries(branch.properties)) {
        merged[k] = propSchema;
        if (!basePropertyKeys.has(k)) {
          variantPropertyKeys.add(k);
        }
      }
    }
  }

  return { properties: merged, basePropertyKeys, variantPropertyKeys, activeVariantKey };
}

/**
 * Update a single property on an object, enforcing:
 * 1) `clearsOnChange` sibling cascade clear
 * 2) Variant discriminator switch cleanup (removes keys exclusive to the previous variant)
 * Returns the next object and the list of sibling keys that were cleared (had non-empty values).
 */
export function applyObjectPropertyChange(
  objectSchema: ConfigSchemaField,
  currentObj: ConfigObject,
  propKey: string,
  nextPropValue: unknown,
): { nextObject: ConfigObject; clearedKeys: string[] } {
  const beforeResolved = resolveObjectProperties(objectSchema, currentObj);
  const propSchema = beforeResolved.properties[propKey];
  const next: ConfigObject = { ...currentObj };

  if (nextPropValue === undefined) {
    delete next[propKey];
  } else {
    next[propKey] = nextPropValue;
  }

  const clearedKeys: string[] = [];
  const prevVal = currentObj[propKey];
  const changed = !deepEqual(prevVal, nextPropValue);

  if (changed && propSchema?.clearsOnChange) {
    for (const targetKey of propSchema.clearsOnChange) {
      const hadValue =
        next[targetKey] !== undefined
        && next[targetKey] !== ''
        && !(Array.isArray(next[targetKey]) && next[targetKey].length === 0);
      if (hadValue) clearedKeys.push(targetKey);
      delete next[targetKey];
    }
  }

  if (changed && objectSchema.variants && objectSchema.variants.discriminator === propKey) {
    const afterResolved = resolveObjectProperties(objectSchema, next);
    for (const oldKey of beforeResolved.variantPropertyKeys) {
      if (!Object.hasOwn(afterResolved.properties, oldKey)) {
        if (next[oldKey] !== undefined && !clearedKeys.includes(oldKey)) {
          clearedKeys.push(oldKey);
        }
        delete next[oldKey];
      }
    }
  }

  return { nextObject: next, clearedKeys };
}

/**
 * Partition object properties into primary visible properties vs low-frequency disclosure properties
 * (e.g., optional non-variant leaf KV objects or scalar arrays alongside rich object properties).
 * 100% generic: no hardcoded field names.
 */
export function partitionObjectProperties(
  objectSchema: ConfigSchemaField,
  value: unknown,
): {
  primaryKeys: string[];
  nestedObjectArrayKeys: string[];
  disclosureKeys: string[];
  platformOnlyKeys: string[];
} {
  const { properties, variantPropertyKeys } = resolveObjectProperties(objectSchema, value);
  const keys = Object.keys(properties);
  const primaryKeys: string[] = [];
  const nestedObjectArrayKeys: string[] = [];
  const disclosureKeys: string[] = [];
  const platformOnlyKeys: string[] = [];

  const hasRichStructure = keys.length >= 4;

  for (const key of keys) {
    const prop = properties[key]!;
    if (prop.type === 'array' && prop.items?.type === 'object') {
      nestedObjectArrayKeys.push(key);
      continue;
    }
    if (prop.platformOnly) {
      platformOnlyKeys.push(key);
      continue;
    }
    const isLeafKvOrScalarList =
      (prop.type === 'object' && Boolean(prop.additionalProperties) && !prop.properties)
      || (prop.type === 'array' && prop.items?.type !== 'object');
    if (hasRichStructure && isLeafKvOrScalarList && !prop.required && !variantPropertyKeys.has(key)) {
      disclosureKeys.push(key);
      continue;
    }
    primaryKeys.push(key);
  }

  return { primaryKeys, nestedObjectArrayKeys, disclosureKeys, platformOnlyKeys };
}

/**
 * Create a clean default value for a new item in an array or object.
 */
export function createEmptyObjectFromSchema(objectSchema: ConfigSchemaField): ConfigObject {
  const obj: ConfigObject = {};
  const { properties } = resolveObjectProperties(objectSchema, obj);
  for (const [key, prop] of Object.entries(properties)) {
    if (prop.const !== undefined) {
      obj[key] = prop.const;
    } else if (prop.default !== undefined) {
      obj[key] = cloneValue(prop.default);
    } else if (prop.required && prop.choices?.presets?.length) {
      const rec = prop.choices.presets.find((p) => p.recommended) ?? prop.choices.presets[0];
      if (rec) obj[key] = cloneValue(rec.value);
    } else if (prop.required && prop.type === 'array') {
      obj[key] = [];
    } else if (prop.required && prop.type === 'boolean') {
      obj[key] = false;
    }
  }
  // If variant was activated by default discriminator, populate required fields of that variant too
  if (objectSchema.variants) {
    const resolved = resolveObjectProperties(objectSchema, obj);
    for (const [key, prop] of Object.entries(resolved.properties)) {
      if (obj[key] !== undefined) continue;
      if (prop.required && prop.choices?.presets?.length) {
        const rec = prop.choices.presets.find((p) => p.recommended) ?? prop.choices.presets[0];
        if (rec) obj[key] = cloneValue(rec.value);
      }
    }
  }
  return obj;
}

/**
 * Evaluate a JSON-pointer-like path ("/key", "/candidates", "/scope") against an object.
 */
function readSummaryPointer(value: unknown, pointer: string): unknown {
  const trimmed = pointer.replace(/^\/+/u, '');
  if (!trimmed) return value;
  const segments = trimmed.split('/');
  let cur: unknown = value;
  for (const seg of segments) {
    if (!isRecord(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function findChoiceTitle(propSchema: ConfigSchemaField | undefined, val: unknown): string {
  if (propSchema?.choices?.presets) {
    const match = propSchema.choices.presets.find((p) => deepEqual(p.value, val));
    if (match) return match.title;
  }
  return String(val);
}

/**
 * Format an object or item using Config v5 `presentation.summaries` (kind: 'join').
 * Returns `{ primary, secondary }` for compact 1-line summary rows.
 */
export function formatObjectSummary(
  value: unknown,
  objectSchema: ConfigSchemaField,
  summaryDef: ConfigJoinSummary | undefined,
  fallbackTitle: string,
  countSuffix: string,
): { primary: string; secondary: string } {
  const { properties } = resolveObjectProperties(objectSchema, value);

  if (summaryDef && summaryDef.kind === 'join' && summaryDef.parts.length > 0) {
    const formattedParts: string[] = [];
    for (const part of summaryDef.parts) {
      const raw = readSummaryPointer(value, part.path);
      const propKey = part.path.replace(/^\/+/u, '').split('/')[0] ?? '';
      const propSchema = properties[propKey];

      let text: string | null = null;
      if (part.format === 'count') {
        if (Array.isArray(raw)) {
          text = `${raw.length} ${countSuffix}`;
        } else if (isRecord(raw)) {
          text = `${Object.keys(raw).length} ${countSuffix}`;
        }
      } else if (part.format === 'list') {
        if (Array.isArray(raw) && raw.length > 0) {
          text = raw.map((item) => String(item)).join(', ');
        }
      } else if (part.format === 'choiceTitle') {
        if (raw !== undefined && raw !== null && raw !== '') {
          text = findChoiceTitle(propSchema, raw);
        }
      } else {
        if (raw !== undefined && raw !== null && raw !== '') {
          text = Array.isArray(raw) ? raw.join(', ') : String(raw);
        }
      }

      if (text !== null) {
        formattedParts.push(text);
      } else if (!summaryDef.omitMissing) {
        formattedParts.push(summaryDef.missing);
      }
    }

    if (formattedParts.length === 0) {
      return { primary: summaryDef.missing || fallbackTitle, secondary: '' };
    }
    const [first, ...rest] = formattedParts;
    return {
      primary: first || fallbackTitle,
      secondary: rest.join(summaryDef.separator),
    };
  }

  // Generic fallback when no explicit summary is defined
  if (isRecord(value)) {
    const keys = Object.keys(properties);
    const idKey = keys.find((k) => k === 'id' || k === 'key' || k === 'name' || k === 'executor') ?? keys[0];
    const primaryRaw = idKey ? value[idKey] : undefined;
    const primary = primaryRaw !== undefined && primaryRaw !== '' ? String(primaryRaw) : fallbackTitle;
    const secondaryParts: string[] = [];
    for (const k of keys) {
      if (k === idKey) continue;
      const v = value[k];
      if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) continue;
      if (Array.isArray(v)) secondaryParts.push(`${v.length} ${countSuffix}`);
      else if (typeof v !== 'object') secondaryParts.push(String(v));
      if (secondaryParts.length >= 3) break;
    }
    return { primary, secondary: secondaryParts.join(' · ') };
  }

  return { primary: fallbackTitle, secondary: '' };
}

/**
 * Look up the summary definition for a top-level field or its array items / nested property items.
 */
export function resolveSummaryForField(
  presentation: ConfigPresentation | undefined,
  fieldKey: string,
  subPropertyKey?: string,
): ConfigJoinSummary | undefined {
  if (!presentation?.summaries || !presentation?.fieldViews) return undefined;
  const view = presentation.fieldViews[fieldKey];
  if (!view) return undefined;
  const summaryName = subPropertyKey
    ? view.propertyViews?.[subPropertyKey]?.itemSummary
    : (view.itemSummary ?? view.summary);
  if (!summaryName) return undefined;
  return presentation.summaries[summaryName];
}

/**
 * Resolve `valueRef` options from local draft values + external plugin cache + static `include`.
 */
export function resolveValueRefOptions(
  field: ConfigSchemaField,
  localValues: Record<string, unknown>,
  externalPluginValues: Record<string, Record<string, unknown>>,
): Array<{ value: string; label: string }> {
  if (!field.valueRef) return [];
  const { plugin, field: refField, key, label, include } = field.valueRef;
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];

  const pushOpt = (val: string, lbl?: string) => {
    if (!val || seen.has(val)) return;
    seen.add(val);
    options.push({ value: val, label: lbl || val });
  };

  if (Array.isArray(include)) {
    for (const item of include) {
      pushOpt(String(item), String(item));
    }
  }

  const sourceValues = plugin ? externalPluginValues[plugin] : localValues;
  const collection = sourceValues?.[refField];
  if (Array.isArray(collection)) {
    for (const entry of collection) {
      if (!isRecord(entry)) continue;
      const rawVal = entry[key];
      if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') continue;
      const rawLabel = label && entry[label] ? String(entry[label]) : String(rawVal);
      pushOpt(String(rawVal), rawLabel);
    }
  }

  return options;
}

/**
 * Collect all unique cross-plugin `valueRef.plugin` names referenced in a schema.
 */
export function collectExternalValueRefPlugins(
  fields: Record<string, ConfigSchemaField>,
  ownPluginName: string,
): string[] {
  const plugins = new Set<string>();
  const walk = (node: ConfigSchemaField) => {
    if (node.valueRef?.plugin && node.valueRef.plugin !== ownPluginName) {
      plugins.add(node.valueRef.plugin);
    }
    if (node.properties) {
      for (const child of Object.values(node.properties)) walk(child);
    }
    if (node.items) walk(node.items);
    if (node.variants) {
      for (const branch of Object.values(node.variants.cases)) {
        for (const child of Object.values(branch.properties)) walk(child);
      }
      if (node.variants.otherwise) {
        for (const child of Object.values(node.variants.otherwise.properties)) walk(child);
      }
    }
  };
  for (const field of Object.values(fields)) walk(field);
  return [...plugins];
}

function checkStringFormat(value: string, format: ConfigStringFormat): boolean {
  switch (format) {
    case 'identifier':
      return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value);
    case 'slug':
      return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value);
    case 'semver':
      return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value);
    case 'url':
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    case 'hostname':
      return /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/u.test(value);
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value);
    default:
      return true;
  }
}

function validateStringRules(
  value: string,
  validation: ConfigValidation | undefined,
  messages: Record<ConfigMessageKey, string>,
): string | null {
  if (!validation) return null;
  if (validation.minLength !== undefined && value.length < validation.minLength) {
    return `${messages.errMinLength} ${validation.minLength}`;
  }
  if (validation.maxLength !== undefined && value.length > validation.maxLength) {
    return `${messages.errMaxLength} ${validation.maxLength}`;
  }
  if (validation.format && !checkStringFormat(value, validation.format)) {
    return messages.errFormat;
  }
  if (validation.pattern) {
    try {
      const re = new RegExp(validation.pattern, 'u');
      if (!re.test(value)) return messages.errPattern;
    } catch {
      // Ignore unsupported regex dialect gracefully; CLI validates on submit.
    }
  }
  return null;
}

/**
 * Recursively validate a field or sub-property value against Config Definition v5 constraints.
 */
export function validateSchemaValue(
  field: ConfigSchemaField,
  value: unknown,
  path: string,
  isCommonLayer: boolean,
  messages: Record<ConfigMessageKey, string>,
  errors: Record<string, string>,
): void {
  if (isCommonLayer && field.platformOnly) return;

  const isEmpty =
    value === undefined
    || value === null
    || value === '';

  if (isEmpty) {
    if (field.required) {
      errors[path] = messages.errRequired;
    }
    return;
  }

  if (field.type === 'string') {
    if (typeof value !== 'string') {
      errors[path] = messages.errFormat;
      return;
    }
    const err = validateStringRules(value, field.validation, messages);
    if (err) errors[path] = err;
    return;
  }

  if (field.type === 'number') {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num)) {
      errors[path] = messages.errInvalidNumber;
      return;
    }
    if (field.validation?.integer && !Number.isInteger(num)) {
      errors[path] = messages.errMustBeInteger;
      return;
    }
    if (field.validation?.minimum !== undefined && num < field.validation.minimum) {
      errors[path] = `${messages.errMinValue} ${field.validation.minimum}`;
      return;
    }
    if (field.validation?.maximum !== undefined && num > field.validation.maximum) {
      errors[path] = `${messages.errMaxValue} ${field.validation.maximum}`;
      return;
    }
    return;
  }

  if (field.type === 'set') {
    if (!Array.isArray(value)) return;
    if (field.validation?.minItems !== undefined && value.length < field.validation.minItems) {
      errors[path] = `${messages.errMinItems} ${field.validation.minItems}`;
    } else if (field.validation?.maxItems !== undefined && value.length > field.validation.maxItems) {
      errors[path] = `${messages.errMaxItems} ${field.validation.maxItems}`;
    }
    if (field.items?.type === 'string' && field.items.validation) {
      for (const item of value) {
        if (typeof item === 'string') {
          const itemErr = validateStringRules(item, field.items.validation, messages);
          if (itemErr) {
            errors[path] = itemErr;
            break;
          }
        }
      }
    }
    return;
  }

  if (field.type === 'array') {
    if (!Array.isArray(value)) return;
    if (field.validation?.minItems !== undefined && value.length < field.validation.minItems) {
      errors[path] = `${messages.errMinItems} ${field.validation.minItems}`;
    } else if (field.validation?.maxItems !== undefined && value.length > field.validation.maxItems) {
      errors[path] = `${messages.errMaxItems} ${field.validation.maxItems}`;
    }

    if (field.validation?.uniqueItems) {
      const seen = new Set<string>();
      value.forEach((item, idx) => {
        const key = JSON.stringify(item);
        if (seen.has(key)) errors[`${path}.${idx}`] = messages.errDuplicateValue;
        else seen.add(key);
      });
    }

    if (field.validation?.uniqueBy && field.items?.type === 'object') {
      const uniqueField = field.validation.uniqueBy;
      const seenIndices = new Map<string, number[]>();
      value.forEach((item, idx) => {
        if (!isRecord(item)) return;
        const rawKey = item[uniqueField];
        if (rawKey === undefined || rawKey === null || String(rawKey).trim() === '') return;
        const normalized = String(rawKey);
        const list = seenIndices.get(normalized) ?? [];
        list.push(idx);
        seenIndices.set(normalized, list);
      });
      for (const indices of seenIndices.values()) {
        if (indices.length > 1) {
          for (const idx of indices) {
            errors[`${path}.${idx}.${uniqueField}`] = messages.errDuplicateKey;
          }
        }
      }
    }

    if (field.items) {
      value.forEach((item, idx) => {
        const itemPath = `${path}.${idx}`;
        if (field.items!.type === 'number' && (item === '' || item === null || item === undefined)) {
          errors[itemPath] = messages.errInvalidNumber;
          return;
        }
        if (field.items!.type === 'string' && item === '' && field.items!.validation) {
          const strErr = validateStringRules('', field.items!.validation, messages);
          if (strErr) {
            errors[itemPath] = strErr;
            return;
          }
        }
        validateSchemaValue(field.items!, item, itemPath, isCommonLayer, messages, errors);
      });
    }
    return;
  }

  if (field.type === 'object') {
    if (!isRecord(value)) return;
    if (field.properties) {
      const { properties } = resolveObjectProperties(field, value);
      for (const [propKey, propSchema] of Object.entries(properties)) {
        validateSchemaValue(
          propSchema,
          value[propKey],
          `${path}.${propKey}`,
          isCommonLayer,
          messages,
          errors,
        );
      }
    } else if (field.additionalProperties) {
      const entries = Object.entries(value);
      if (field.validation?.minProperties !== undefined && entries.length < field.validation.minProperties) {
        errors[path] = messages.errMinProperties;
      } else if (field.validation?.maxProperties !== undefined && entries.length > field.validation.maxProperties) {
        errors[path] = messages.errMaxProperties;
      }
      for (const [k, v] of entries) {
        if (!k.trim()) {
          errors[`${path}.${k}`] = messages.errInvalidKey;
          continue;
        }
        if (field.validation?.key) {
          const keyErr = validateStringRules(k, field.validation.key, messages);
          if (keyErr) errors[`${path}.${k}`] = messages.errInvalidKey;
        }
        if (
          field.additionalProperties.type === 'number'
          && (v === '' || v === null || v === undefined)
        ) {
          errors[`${path}.${k}`] = messages.errInvalidNumber;
          continue;
        }
        validateSchemaValue(field.additionalProperties, v, `${path}.${k}`, isCommonLayer, messages, errors);
      }
    }
  }
}

export function validateDraftFields(
  fields: Record<string, ConfigSchemaField>,
  draftValues: Record<string, unknown>,
  touchedOrStoredKeys: ReadonlySet<string>,
  sensitiveDrafts: Record<string, SensitiveDraftState>,
  isCommonLayer: boolean,
  messages: Record<ConfigMessageKey, string>,
): ValidationErrors {
  const byPath: Record<string, string> = {};
  for (const [key, field] of Object.entries(fields)) {
    if (isCommonLayer && field.platformOnly) continue;
    if (field.sensitive) {
      const sDraft = sensitiveDrafts[key];
      if (sDraft?.mode === 'set') {
        if (!sDraft.value) {
          byPath[key] = messages.errRequired;
        } else {
          const err = validateStringRules(sDraft.value, field.validation, messages);
          if (err) byPath[key] = err;
        }
      }
      continue;
    }
    const val = draftValues[key];
    // Skip validating optional top-level unset fields
    if (val === undefined && !touchedOrStoredKeys.has(key)) continue;
    validateSchemaValue(field, val, key, isCommonLayer, messages, byPath);
  }
  return { byPath };
}

/**
 * Clean optional empty strings/objects from values before sending to `aw plugin config patch`,
 * so schema constraints like optional `minLength: 1` are cleanly omitted instead of failing.
 */
export function sanitizeValueForPatch(
  field: ConfigSchemaField,
  value: unknown,
  isCommonLayer: boolean,
  preserveEmptyString = false,
): unknown {
  if (value === undefined || value === null) return undefined;

  if (field.type === 'string') {
    if (typeof value !== 'string') return value;
    if (value === '' && !field.required && !preserveEmptyString) return undefined;
    return value;
  }

  if (field.type === 'number') {
    if (value === '') {
      if (preserveEmptyString) return '';
      if (!field.required) return undefined;
    }
    return typeof value === 'number' ? value : Number(value);
  }

  if (field.type === 'boolean') {
    return typeof value === 'boolean' ? value : undefined;
  }

  if (field.type === 'set') {
    if (!Array.isArray(value)) return undefined;
    const minItems = field.validation?.minItems ?? 0;
    if (value.length === 0 && !field.required && minItems > 0) return undefined;
    return value;
  }

  if (field.type === 'array') {
    if (!Array.isArray(value)) return undefined;
    const itemSchema = field.items;
    if (!itemSchema) return value;
    const cleaned = value.map((item) =>
      sanitizeValueForPatch(itemSchema, item, isCommonLayer, true),
    );
    return cleaned.filter((item) => item !== undefined);
  }

  if (field.type === 'object') {
    if (!isRecord(value)) return undefined;
    if (field.properties) {
      const { properties } = resolveObjectProperties(field, value);
      const out: ConfigObject = {};
      for (const [propKey, propSchema] of Object.entries(properties)) {
        if (isCommonLayer && propSchema.platformOnly) continue;
        if (!Object.hasOwn(value, propKey)) continue;
        const cleaned = sanitizeValueForPatch(propSchema, value[propKey], isCommonLayer);
        if (cleaned !== undefined) {
          out[propKey] = cleaned;
        }
      }
      return out;
    }
    if (field.additionalProperties) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (!k.trim()) continue;
        const cleaned = sanitizeValueForPatch(field.additionalProperties, v, isCommonLayer, true);
        if (cleaned !== undefined) out[k] = cleaned;
      }
      if (Object.keys(out).length === 0 && !field.required) return undefined;
      return out;
    }
  }

  return value;
}

export function isRemovableStaleEntry(entry: ConfigFieldEntry | undefined): boolean {
  return entry?.canSet === false && entry.canUnset === true;
}

/**
 * Determine whether a field currently has a stored value in the active selected layer.
 */
export function isStoredInCurrentLayer(
  entry: ConfigFieldEntry | undefined,
  layer: ConfigLayerSelection,
): boolean {
  if (!entry) return false;
  if (layer === 'all') {
    return entry.storedSourceLayer === 'common' || (entry.canUnset === true && entry.sourceLayer === 'common');
  }
  return entry.storedSourceLayer === 'platform' || (entry.canUnset === true && entry.sourceLayer === 'platform');
}

/**
 * Compute exact `{ set, unset }` patch and dirty metadata for the active layer.
 * Guarantees:
 * - `set` and `unset` keys are strictly disjoint.
 * - `unset` only ever contains keys actually stored in the current layer.
 */
export function buildConfigPatch(input: {
  fields: Record<string, ConfigSchemaField>;
  entriesByKey: Record<string, ConfigFieldEntry>;
  baselineValues: Record<string, unknown>;
  draftValues: Record<string, unknown>;
  jsonKeys?: ReadonlySet<string>;
  unsetKeys: ReadonlySet<string>;
  sensitiveDrafts: Record<string, SensitiveDraftState>;
  layer: ConfigLayerSelection;
}): {
  set: Record<string, unknown>;
  unset: string[];
  dirtyKeys: string[];
  changeCount: number;
} {
  const { fields, entriesByKey, baselineValues, draftValues, unsetKeys, sensitiveDrafts, layer } = input;
  const isCommonLayer = layer === 'all';
  const set: Record<string, unknown> = {};
  const unset: string[] = [];
  const dirtyKeys: string[] = [];

  for (const [key, field] of Object.entries(fields)) {
    if (isCommonLayer && field.platformOnly) continue;
    const entry = entriesByKey[key];
    const storedHere = isStoredInCurrentLayer(entry, layer);

    if (field.sensitive) {
      const sDraft = sensitiveDrafts[key];
      if (!sDraft || sDraft.mode === 'keep') continue;
      if (sDraft.mode === 'set') {
        set[key] = sDraft.value;
        dirtyKeys.push(key);
      } else if (sDraft.mode === 'clear' && storedHere) {
        unset.push(key);
        dirtyKeys.push(key);
      }
      continue;
    }

    if (unsetKeys.has(key)) {
      if (storedHere) {
        unset.push(key);
        dirtyKeys.push(key);
      }
      continue;
    }

    const baseVal = baselineValues[key];
    const draftVal = draftValues[key];
    // JSON inputs already passed schema validation. An explicit "" or {} is a value.
    const exact = input.jsonKeys?.has(key);
    const cleanBase = exact ? baseVal : sanitizeValueForPatch(field, baseVal, isCommonLayer);
    const cleanDraft = exact ? draftVal : sanitizeValueForPatch(field, draftVal, isCommonLayer);

    if (!deepEqual(cleanBase, cleanDraft)) {
      if (cleanDraft === undefined) {
        if (storedHere) {
          unset.push(key);
          dirtyKeys.push(key);
        }
      } else {
        set[key] = cleanDraft;
        dirtyKeys.push(key);
      }
    }
  }

  // A removed setting can only be cleared, never recreated.
  for (const key of [...unsetKeys].sort()) {
    if (!Object.hasOwn(fields, key) && isRemovableStaleEntry(entriesByKey[key])) {
      unset.push(key);
      dirtyKeys.push(key);
    }
  }

  return {
    set,
    unset,
    dirtyKeys,
    changeCount: dirtyKeys.length,
  };
}

/**
 * Extract clean per-Agent apply status & retryable targets from a CLI mutation receipt.
 */
export function buildReceiptBanner(
  receipt: CliReceipt,
  mode: 'save-only' | 'save-and-apply' | 'apply-only' | 'reset',
): ConfigReceiptBanner {
  const result = receipt.result;
  const data = (result.data ?? {}) as ConfigMutationData;
  const diagnostics: Diagnostic[] = Array.isArray(result.diagnostics) ? result.diagnostics : [];

  if (mode === 'reset') {
    return {
      kind: result.status === 'failed' || result.status === 'blocked' ? 'error' : 'reset-done',
      savedOk: result.status === 'success' || result.status === 'partial',
      agents: [],
      retryableTargets: [],
      diagnostics,
      otherProjectsMayRequireSync: data.otherProjectsMayRequireSync,
    };
  }

  const savedOk = mode === 'apply-only' || (data.configWrite === undefined
    ? result.status === 'success' || result.status === 'partial'
    : data.configWrite === 'succeeded');

  if (mode === 'save-only') {
    return {
      kind: savedOk ? 'saved-only' : 'error',
      savedOk,
      agents: [],
      retryableTargets: [],
      diagnostics,
      otherProjectsMayRequireSync: data.otherProjectsMayRequireSync,
    };
  }

  // Extract per-Agent results from data.apply.rootResults or data.apply.nodeResults
  const apply = data.apply;
  const agentMap = new Map<PlatformTarget, PerAgentApplyEntry>();

  for (const root of apply?.rootResults ?? []) {
    if (!root.target) continue;
    let status: PerAgentApplyEntry['status'] = 'applied';
    let retryable = false;
    if (root.summary === 'ready') {
      status = 'applied';
    } else if (root.summary === 'unconfirmed') {
      status = 'unconfirmed';
      retryable = true;
    } else if (root.summary === 'blocked') {
      status = 'blocked';
      retryable = true;
    } else if (root.summary === 'damaged' || root.summary === 'action-required') {
      status = 'failed';
      retryable = true;
    } else if (root.summary === 'excluded' || root.summary === 'unsupported') {
      status = 'skipped';
    }
    agentMap.set(root.target, {
      target: root.target,
      status,
      retryable,
      blockerCodes: root.blockerCodes ?? [],
    });
  }

  for (const node of apply?.nodeResults ?? []) {
    if (!node.target || agentMap.has(node.target)) continue;
    let status: PerAgentApplyEntry['status'] = 'applied';
    let retryable = false;
    if (node.execution === 'applied' || node.execution === 'no-op') status = 'applied';
    else if (node.execution === 'partial') {
      status = 'partial';
      retryable = true;
    } else if (node.execution === 'failed') {
      status = 'failed';
      retryable = true;
    } else if (node.execution === 'not-run') {
      status = 'unconfirmed';
      retryable = true;
    }
    agentMap.set(node.target, {
      target: node.target,
      status,
      retryable,
      blockerCodes: node.blockerCodes ?? [],
    });
  }

  const agents = [...agentMap.values()];
  const retryableTargets = agents.filter((a) => a.retryable).map((a) => a.target);

  if (!savedOk) {
    return {
      kind: 'error',
      savedOk: false,
      applyState: apply?.state,
      agents,
      retryableTargets: [],
      diagnostics,
    };
  }

  if (apply?.state === 'skipped') {
    return {
      kind: 'saved-skipped',
      savedOk: true,
      applyState: 'skipped',
      applyReason: apply.reason,
      agents,
      retryableTargets: [],
      diagnostics,
      otherProjectsMayRequireSync: data.otherProjectsMayRequireSync,
    };
  }

  const allApplied =
    result.status === 'success'
    && (apply?.state === 'succeeded' || apply?.state === 'applied' || apply === undefined)
    && retryableTargets.length === 0;

  return {
    kind: allApplied ? 'saved-applied' : 'saved-partial',
    savedOk: true,
    applyState: apply?.state,
    applyReason: apply?.reason,
    agents,
    retryableTargets,
    diagnostics,
    otherProjectsMayRequireSync: data.otherProjectsMayRequireSync,
  };
}

/**
 * Detect whether a CLI receipt requires explicit user confirmation (`--yes`).
 */
export function needsConfirmation(receipt: CliReceipt): boolean {
  const data = (receipt.result.data ?? {}) as ConfigMutationData;
  if (data.confirmation?.required && !data.confirmation.provided) return true;
  if (receipt.result.status === 'blocked') {
    return receipt.result.diagnostics.some((d) =>
      d.code.toLowerCase().includes('confirmationrequired') || d.code === 'nativeToolAuthorizationRequired',
    );
  }
  return false;
}

/**
 * Reorder an array by swapping index with index + delta (-1 for up, +1 for down).
 */
export function reorderList<T>(list: readonly T[], index: number, delta: -1 | 1): T[] {
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= list.length) return [...list];
  const next = [...list];
  const [moved] = next.splice(index, 1);
  next.splice(nextIndex, 0, moved!);
  return next;
}

/**
 * Extract suggestion dependencies strictly from `dependsOn` keys (never locale!).
 */
export function extractSuggestionDeps(
  dependsOn: readonly string[] | undefined,
  siblingObj: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!dependsOn?.length || !siblingObj) return {};
  const deps: Record<string, unknown> = {};
  for (const key of dependsOn) {
    const val = siblingObj[key];
    if (val !== undefined && val !== '') {
      deps[key] = val;
    }
  }
  return deps;
}
