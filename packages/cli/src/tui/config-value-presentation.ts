import { stripVTControlCharacters } from 'node:util';

import {
  canonicalizePluginConfigValueForSchema,
  getEffectivePluginConfigSetItems,
  validatePluginConfigValue,
  decodePluginConfigSummaryPath,
  matchPluginConfigPreset,
  resolvePluginConfigObjectProperties,
  PLUGIN_CONFIG_SUMMARY_MAX_CODE_POINTS,
  type PluginConfigJoinSummary,
  type PluginConfigArray,
  type PluginConfigObject,
  type PluginConfigScalarArray,
  type PluginConfigSchemaField,
  type PluginConfigScalar,
  type PluginConfigValue,
} from '@lesliechan721/aw-plugin-core';

import { isNestedConfigObjectArray } from './config-array-draft.js';

export interface ValuePresentation {
  text: string;
  state: 'value' | 'unset' | 'invalid' | 'sensitive';
  complete: boolean;
  hiddenProperties?: string[];
}

// Configuration values are not diagnostics: retain ordinary paths and token-like text.
export function safeConfigText(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '');
}

export function configObjectHasSensitiveChild(field: PluginConfigSchemaField): boolean {
  if (field.type !== 'object') return false;
  return Object.values(field.properties ?? {}).some((property) => property.sensitive === true)
    || (field.additionalProperties !== false && field.additionalProperties?.sensitive === true);
}

function scalarText(value: PluginConfigScalar): string {
  if (typeof value === 'boolean') return value ? '开启' : '关闭';
  if (value === '') return '（空字符串）';
  return safeConfigText(String(value));
}

function boundedValue(text: string, hiddenProperties: string[] = []): ValuePresentation {
  const points = [...text];
  const abbreviated = points.length > PLUGIN_CONFIG_SUMMARY_MAX_CODE_POINTS;
  return {
    text: abbreviated ? `${points.slice(0, PLUGIN_CONFIG_SUMMARY_MAX_CODE_POINTS - 1).join('')}…` : text,
    state: 'value',
    complete: !abbreviated && hiddenProperties.length === 0,
    ...(hiddenProperties.length > 0 ? { hiddenProperties } : {}),
  };
}

export function configPropertyItemSummary(
  views: Readonly<Record<string, PluginConfigJoinSummary>> | undefined,
  property: string,
): PluginConfigJoinSummary | undefined {
  return views && Object.hasOwn(views, property) ? views[property] : undefined;
}

/** Accept safe projected values; callers keep the complete value for editing and diffs. */
export function presentConfigValue(options: {
  definition: PluginConfigSchemaField;
  value?: unknown;
  configured?: boolean;
  privateValue?: boolean;
  invalid?: boolean;
  full?: boolean;
  summary?: PluginConfigJoinSummary;
  itemSummary?: PluginConfigJoinSummary;
  propertyViews?: Readonly<Record<string, PluginConfigJoinSummary>>;
  nestedArray?: boolean;
}): ValuePresentation {
  const { definition, value } = options;
  const configured = options.configured ?? value !== undefined;
  if (options.privateValue || definition.sensitive === true || configObjectHasSensitiveChild(definition)) {
    return { text: configured ? '已设置' : '未设置', state: 'sensitive', complete: true };
  }
  if (!configured && !options.invalid) {
    if ('const' in definition && definition.const !== undefined) return boundedValue(scalarText(definition.const));
    return { text: '未设置', state: 'unset', complete: true };
  }
  if (options.invalid || validatePluginConfigValue(definition, value).length > 0) {
    return { text: '需修正', state: 'invalid', complete: true };
  }
  if (options.full) return {
    text: definition.type === 'set'
      ? safeConfigText(JSON.stringify(canonicalizePluginConfigValueForSchema(definition, value as PluginConfigValue)))
      : definition.type === 'object' || definition.type === 'array'
        ? safeConfigText(JSON.stringify(value))
        : scalarText(value as PluginConfigScalar),
    state: 'value', complete: true,
  };
  if (definition.type === 'set') {
    const items = canonicalizePluginConfigValueForSchema(definition, value as PluginConfigScalarArray) as PluginConfigScalarArray;
    if (items.length === 0) return boundedValue('空');
    const itemSchema = getEffectivePluginConfigSetItems(definition);
    const labels = items.map((item) => {
      const title = matchPluginConfigPreset(itemSchema, item)?.title;
      return title !== undefined ? safeConfigText(title) : scalarText(item);
    });
    return boundedValue(labels.join(', '));
  }
  if (definition.type === 'array') {
    const items = value as PluginConfigArray;
    if (options.nestedArray) {
      const count = `${items.length} 项`;
      const key = definition.validation?.uniqueBy;
      if (items.length === 0 || (!options.itemSummary && key === undefined)) return boundedValue(count);
      const separator = ' · ';
      const previews = (items as PluginConfigObject[]).slice(0, 2).map((item) => options.itemSummary
        ? presentConfigValue({ definition: definition.items, value: item, summary: options.itemSummary })
        : { text: scalarText(item[key!] as PluginConfigScalar), complete: false });
      const byteLimit = Math.floor((PLUGIN_CONFIG_SUMMARY_MAX_CODE_POINTS
        - Buffer.byteLength(count + separator.repeat(previews.length))) / previews.length);
      const text = [count, ...previews.map(({ text: preview }) => {
        if (Buffer.byteLength(preview) <= byteLimit) return preview;
        let shortened = '';
        let bytes = Buffer.byteLength('…');
        for (const point of preview) {
          bytes += Buffer.byteLength(point);
          if (bytes > byteLimit) break;
          shortened += point;
        }
        return `${shortened}…`;
      })].join(separator);
      const complete = items.length <= 2
        && previews.every((preview) => preview.complete && Buffer.byteLength(preview.text) <= byteLimit);
      return { text, state: 'value', complete };
    }
    if (items.length === 0) return boundedValue('空列表');
    const previews = items.slice(0, 2).map((item) => presentConfigValue({
      definition: definition.items,
      value: item,
      summary: options.itemSummary,
      propertyViews: options.propertyViews,
    }));
    const text = previews.map((preview) => definition.items.type === 'object'
      ? preview.text : `[${preview.text}]`).join(' · ')
      + (items.length > 2 ? ` +${items.length - 2} 项` : '');
    const result = boundedValue(text);
    return { ...result, complete: result.complete && items.length <= 2 && previews.every((item) => item.complete) };
  }
  if (definition.type !== 'object') return boundedValue(scalarText(value as PluginConfigScalar));

  const object = value as PluginConfigObject;
  const properties = resolvePluginConfigObjectProperties(definition, object).properties;
  if (options.summary && definition.properties) {
    const selected = new Set<string>();
    const summary = options.summary;
    const missing = summary.omitMissing === true ? [] : [safeConfigText(summary.missing)];
    let complete = true;
    const parts = summary.parts.flatMap((part) => {
      const property = decodePluginConfigSummaryPath(part.path);
      selected.add(property);
      const child = properties[property];
      const value = Object.hasOwn(object, property) ? object[property]
        : child && 'const' in child ? child.const : undefined;
      if (!child || value === undefined) return missing;
      if (part.format === 'count') {
        if (!Array.isArray(value)) return missing;
        if (value.length > 0) complete = false;
        return [`${value.length} 项`];
      }
      if (part.format === 'list') {
        if (!Array.isArray(value)) return missing;
        if (value.length === 0) return ['空'];
        const itemSchema = child.type === 'set'
          ? getEffectivePluginConfigSetItems(child)
          : child.type === 'array' && child.items.type !== 'object'
            ? child.items
            : undefined;
        const items = child.type === 'set'
          ? canonicalizePluginConfigValueForSchema(child, value as PluginConfigScalarArray) as PluginConfigScalarArray
          : value as PluginConfigScalarArray;
        const labels = items.map((item) => {
          const presetTitle = itemSchema ? matchPluginConfigPreset(itemSchema, item)?.title : undefined;
          return presetTitle !== undefined ? safeConfigText(presetTitle) : scalarText(item);
        });
        return [labels.join(', ')];
      }
      const title = part.format === 'choiceTitle' ? matchPluginConfigPreset(child, value)?.title : undefined;
      return [title === undefined ? presentConfigValue({ definition: child, value }).text : safeConfigText(title)];
    });
    const text = parts.length === 0 && summary.omitMissing === true
      ? safeConfigText(summary.missing) : parts.join(safeConfigText(summary.separator));
    const result = boundedValue(text, Object.keys(object).filter((key) => !selected.has(key)));
    return { ...result, complete: result.complete && complete };
  }
  const keys = definition.properties
    ? Object.keys(properties).filter((key) => {
      const child = properties[key]!;
      return Object.hasOwn(object, key) || 'const' in child && child.const !== undefined;
    })
    : Object.keys(object).sort((left, right) => left.localeCompare(right, 'en'));
  if (keys.length === 0) return boundedValue('（空对象）');
  const previews = keys.slice(0, 2).map((key) => {
    const child = properties[key] ?? (definition.additionalProperties === false ? undefined : definition.additionalProperties);
    const title = child?.title ?? key;
    const preview = child ? presentConfigValue({ definition: child, value: object[key],
      nestedArray: isNestedConfigObjectArray(child), itemSummary: configPropertyItemSummary(options.propertyViews, key) })
      : { text: safeConfigText(JSON.stringify(object[key])), complete: true };
    return { text: `${safeConfigText(title)}=${preview.text}`, complete: preview.complete };
  });
  const result = boundedValue(previews.map((preview) => preview.text).join(' · '), keys.slice(2));
  return { ...result, complete: result.complete && previews.every((preview) => preview.complete) };
}
