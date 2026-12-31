import {
  PLATFORM_TARGETS, resolveSupportedPlatforms, selectPluginConfigLayer, validatePluginConfigValue,
  type ConfigProfileDocumentV2, type ConfigProfileFieldDiff, type ConfigProfileIssueItem,
  type ConfigProfileIssueKind, type ConfigProfileLayerSnapshotV2, type ConfigProfilePluginSnapshotV2, type PlatformTarget,
  type PluginConfigDefinition,
} from '@lesliechan721/aw-plugin-core/manifest';
import type { PreferencesObservation } from '../intent/deployment-preferences.js';
import type { PluginMeta } from '../types.js';
import { resolveActiveConfigPlatforms, type ConfigLayer } from './config-platforms.js';

export type FieldLocation = Pick<ConfigProfileFieldDiff, 'pluginId' | 'layer' | 'fieldKey'>;

export function platformOf(layer: ConfigLayer): PlatformTarget | undefined {
  return layer === 'common' ? undefined : layer;
}

export function snapshots(entry: ConfigProfilePluginSnapshotV2): Array<[ConfigLayer, ConfigProfileLayerSnapshotV2]> {
  const result: Array<[ConfigLayer, ConfigProfileLayerSnapshotV2]> = [];
  if (entry.common) result.push(['common', entry.common]);
  for (const target of PLATFORM_TARGETS) {
    const patch = entry.platforms?.[target];
    if (patch) result.push([target, patch]);
  }
  return result;
}

const obsolete = { severity: 'obsolete', prunable: true } as const;
const blocking = { severity: 'blocking', prunable: true } as const;
const restoreSource = { severity: 'blocking', prunable: false } as const;
const policy = {
  unknownField: obsolete, pluginNotConfigurable: obsolete, platformOnlyInCommon: obsolete, unknownLayer: obsolete,
  layerDisabled: { severity: 'inactive', prunable: false },
  invalidValue: blocking, invalidReference: blocking, pluginUnavailable: blocking, sensitiveField: blocking,
  sourceMissing: restoreSource, sourceIdentityMismatch: restoreSource,
} satisfies Record<ConfigProfileIssueKind, Pick<ConfigProfileIssueItem, 'severity' | 'prunable'>>;

export function profileIssue(kind: ConfigProfileIssueKind, pluginId: string, layer?: ConfigLayer, fieldKey?: string,
  reasonCode?: ConfigProfileIssueItem['reasonCode']): ConfigProfileIssueItem {
  return { kind, ...policy[kind], pluginId, sourceId: pluginId.split('/')[0], layer, fieldKey, reasonCode };
}

// Core messages and nested validation paths may contain private map keys.
export function safeReason(code?: string): NonNullable<ConfigProfileIssueItem['reasonCode']> {
  switch (code) {
    case 'type': case 'choice': case 'const': case 'format': case 'required': case 'platformOnlyProperty': return code;
    case 'minimum': case 'maximum': case 'minLength': case 'maxLength': return 'range';
    default: return code?.startsWith('valueRef') ? 'valueRef' : 'constraint';
  }
}

interface Catalog {
  sources: ReadonlyMap<string, string>;
  plugins: ReadonlyMap<string, PluginMeta>;
  preferences: PreferencesObservation;
}

// Shared and unsupported layers cannot disambiguate a key by platform.
export function profileLayerFields(config: PluginConfigDefinition, platform?: PlatformTarget): {
  fields: PluginConfigDefinition['fields'];
  sensitive(key: string): boolean;
  platformOnly(key: string): boolean;
} {
  const fields = selectPluginConfigLayer(config, platform).fields;
  const branches = !platform && config.schemaVersion === 5 ? Object.values(config.platforms ?? {}) : [];
  return {
    fields,
    sensitive: (key: string) => platform ? fields[key]?.sensitive === true
      : config.fields[key]?.sensitive === true || branches.some(branch => branch.fields[key]?.sensitive),
    platformOnly: (key: string) => !platform && (Object.hasOwn(config.fields, key)
      || branches.some(branch => Object.hasOwn(branch.fields, key))),
  };
}

export function inspectProfileFields(document: ConfigProfileDocumentV2, catalog: Catalog): ConfigProfileIssueItem[] {
  const issues: ConfigProfileIssueItem[] = [];
  for (const [id, entry] of Object.entries(document.plugins)) {
    const source = catalog.sources.get(id.split('/')[0]!);
    const plugin = catalog.plugins.get(id);
    if (!source || entry.binding.sourceIdentity !== source || !plugin) {
      issues.push(profileIssue(!source ? 'sourceMissing' : entry.binding.sourceIdentity !== source
        ? 'sourceIdentityMismatch' : 'pluginUnavailable', id));
      continue;
    }
    const { manifest } = plugin;
    const config = manifest.config;
    if (!config) {
      issues.push(profileIssue('pluginNotConfigurable', id));
      continue;
    }
    const supported = resolveSupportedPlatforms(manifest);
    const active = resolveActiveConfigPlatforms(id, manifest, catalog.preferences);
    for (const [layer, { set }] of snapshots(entry)) {
      const platform = platformOf(layer);
      const unknown = platform && !supported.has(platform);
      const disabled = platform && !active.includes(platform);
      if (unknown) issues.push(profileIssue('unknownLayer', id, layer));
      else if (disabled) issues.push(profileIssue('layerDisabled', id, layer));
      const { fields, sensitive, platformOnly } = profileLayerFields(config, unknown ? undefined : platform);
      for (const [key, value] of Object.entries(set)) {
        if (sensitive(key)) {
          issues.push(profileIssue('sensitiveField', id, layer, key));
        } else if (!disabled) {
          const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
          if (!field) {
            issues.push(profileIssue(platformOnly(key) ? 'platformOnlyInCommon' : 'unknownField', id, layer, key));
            continue;
          }
          const [issue] = validatePluginConfigValue(field, value, key);
          if (issue) issues.push(profileIssue('invalidValue', id, layer, key, safeReason(issue.code)));
        }
      }
    }
  }
  return issues;
}

/** A plugin or layer issue covers all its fields. Never infer removal from redaction. */
export function omitProfileIssues(document: ConfigProfileDocumentV2, issues: readonly ConfigProfileIssueItem[],
  skipMarkers = false): ConfigProfileDocumentV2 {
  const plugins: ConfigProfileDocumentV2['plugins'] = {};
  const omitted = new Set(issues.map(i => [i.pluginId, i.layer, i.fieldKey].filter(Boolean).join('/')));
  for (const [id, entry] of Object.entries(document.plugins)) {
    if (omitted.has(id)) continue;
    for (const [layer, snapshot] of snapshots(entry)) {
      const prefix = id + '/' + layer;
      if (omitted.has(prefix)) continue;
      const set = Object.fromEntries(Object.entries(snapshot.set).filter(([key, value]) =>
        (!skipMarkers || value !== '[redacted]') && !omitted.has(prefix + '/' + key)));
      if (!Object.keys(set).length) continue;
      const next: ConfigProfilePluginSnapshotV2 = plugins[id] ??= { binding: entry.binding };
      if (layer === 'common') next.common = { set };
      else (next.platforms ??= {})[layer] = { set };
    }
  }
  return { ...document, plugins };
}

export function buildPrunedProfileDocument(document: ConfigProfileDocumentV2, analysis: { issues: ConfigProfileIssueItem[] }) {
  return omitProfileIssues(document, analysis.issues.filter(issue => issue.prunable));
}

export function publicDocument(document: ConfigProfileDocumentV2, verified: ConfigProfileDocumentV2) {
  const copy = structuredClone(document);
  const redactedFields: FieldLocation[] = [];
  for (const [pluginId, entry] of Object.entries(copy.plugins)) {
    const safe = verified.plugins[pluginId];
    for (const [layer, { set }] of snapshots(entry)) {
      const values = (layer === 'common' ? safe?.common : safe?.platforms?.[layer])?.set;
      for (const fieldKey of Object.keys(set)) {
        if (values && Object.hasOwn(values, fieldKey)) set[fieldKey] = values[fieldKey]!;
        else {
          set[fieldKey] = '[redacted]';
          redactedFields.push({ pluginId, layer, fieldKey });
        }
      }
    }
  }
  return { document: copy, redactedFields };
}
