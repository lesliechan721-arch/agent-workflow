import { TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  ConfigProfileDocumentDto,
  ConfigProfileFieldDiffDto,
  ConfigProfileLayer,
  ConfigProfileLayerPatchDto,
  ConfigProfilePluginEntryDto,
  ConfigProfileUnsetEffectiveProjectionDto,
  PlatformTarget,
  SourceStatusEntry,
  UiLocale,
} from '../../types.ts';
import { cloneValue, deepEqual } from '../config/configEngine.ts';
import { getProfileMessages } from './profileMessages.ts';

export type OfflineFieldMode = 'set' | 'unset' | 'excluded';

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function isValidProfileId(id: string): boolean {
  if (!PROFILE_ID_RE.test(id)) return false;
  if (id === '.' || id === '..') return false;
  if (WIN_RESERVED_RE.test(id)) return false;
  return true;
}

export function suggestProfileIdFromName(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 48);
  if (ascii && isValidProfileId(ascii)) return ascii;
  return `profile-${Date.now().toString(36).slice(-5)}`;
}

export function formatLayerLabel(layer: ConfigProfileLayer, locale: UiLocale): string {
  if (layer === 'common') return getProfileMessages(locale).layerCommon;
  return TARGET_DISPLAY_NAMES[layer]?.[locale] ?? layer;
}

export function formatDiffValue(value: unknown, locale: UiLocale): string {
  const pm = getProfileMessages(locale);
  if (value === undefined || value === null) return pm.valueNotSet;
  if (value === '[redacted]') return pm.valueRedacted;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const allScalar = value.every(
      (item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
    );
    if (allScalar) return value.map(String).join(', ');
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function formatUnsetProjection(
  projection: ConfigProfileUnsetEffectiveProjectionDto | undefined,
  locale: UiLocale,
): { text: string; isInvalid: boolean; issueMessages: string[] } {
  const pm = getProfileMessages(locale);
  if (!projection || projection.validity === 'missing' || projection.sourceLayer === 'missing') {
    return { text: pm.unsetToMissing, isInvalid: false, issueMessages: [] };
  }
  if (projection.validity === 'invalid') {
    const text =
      projection.sourceLayer === 'common'
        ? pm.unsetInvalidCommon
        : projection.sourceLayer === 'default'
          ? pm.unsetInvalidDefault
          : pm.unsetInvalidGeneric;
    const issueMessages = (projection.issues ?? [])
      .map((i) => i.message)
      .filter((msg): msg is string => Boolean(msg && msg.trim().length > 0));
    return { text, isInvalid: true, issueMessages };
  }
  const valStr = formatDiffValue(projection.value, locale);
  if (projection.sourceLayer === 'common') {
    return {
      text: `${pm.unsetToCommonPrefix}${valStr}${pm.unsetToCommonSuffix}`,
      isInvalid: false,
      issueMessages: [],
    };
  }
  return {
    text: `${pm.unsetToDefaultPrefix}${valStr}${pm.unsetToDefaultSuffix}`,
    isInvalid: false,
    issueMessages: [],
  };
}

export interface DiffGroup {
  key: string;
  pluginId: string;
  layer: ConfigProfileLayer;
  items: ConfigProfileFieldDiffDto[];
}

export function groupDiffsByPluginLayer(diffs: readonly ConfigProfileFieldDiffDto[]): DiffGroup[] {
  const map = new Map<string, DiffGroup>();
  for (const d of diffs) {
    const key = `${d.pluginId}::${d.layer}`;
    let group = map.get(key);
    if (!group) {
      group = { key, pluginId: d.pluginId, layer: d.layer, items: [] };
      map.set(key, group);
    }
    group.items.push(d);
  }
  return Array.from(map.values());
}

export function makeLayerKey(pluginId: string, layer: ConfigProfileLayer): string {
  return `${pluginId}::${layer}`;
}

export function parseLayerKey(key: string): { pluginId: string; layer: ConfigProfileLayer } {
  const idx = key.lastIndexOf('::');
  if (idx === -1) return { pluginId: key, layer: 'common' };
  return {
    pluginId: key.slice(0, idx),
    layer: key.slice(idx + 2) as ConfigProfileLayer,
  };
}

export function splitPluginId(pluginId: string): { sourceId: string; pluginName: string } {
  const idx = pluginId.indexOf('/');
  if (idx === -1) return { sourceId: '', pluginName: pluginId };
  return {
    sourceId: pluginId.slice(0, idx),
    pluginName: pluginId.slice(idx + 1),
  };
}

export function getLayerPatch(
  doc: ConfigProfileDocumentDto,
  pluginId: string,
  layer: ConfigProfileLayer,
): ConfigProfileLayerPatchDto | undefined {
  const entry = doc.plugins[pluginId];
  if (!entry) return undefined;
  if (layer === 'common') return entry.common;
  return entry.platforms?.[layer];
}

export function getFieldModeInPatch(
  patch: ConfigProfileLayerPatchDto | undefined,
  fieldKey: string,
): OfflineFieldMode {
  if (!patch) return 'excluded';
  if (patch.set && Object.hasOwn(patch.set, fieldKey)) return 'set';
  if (patch.unset?.includes(fieldKey)) return 'unset';
  return 'excluded';
}

export function extractIncludedLayerKeys(doc: ConfigProfileDocumentDto): string[] {
  const keys: string[] = [];
  for (const [pluginId, entry] of Object.entries(doc.plugins)) {
    if (entry.common) {
      keys.push(makeLayerKey(pluginId, 'common'));
    }
    if (entry.platforms) {
      for (const platform of Object.keys(entry.platforms) as PlatformTarget[]) {
        if (entry.platforms[platform]) {
          keys.push(makeLayerKey(pluginId, platform));
        }
      }
    }
  }
  return keys;
}

export function countPatchFields(patch: ConfigProfileLayerPatchDto | undefined): number {
  if (!patch) return 0;
  const setCount = patch.set ? Object.keys(patch.set).length : 0;
  const unsetCount = patch.unset ? patch.unset.length : 0;
  return setCount + unsetCount;
}

export function countDocumentManagedFields(doc: ConfigProfileDocumentDto): number {
  let total = 0;
  for (const entry of Object.values(doc.plugins)) {
    total += countPatchFields(entry.common);
    if (entry.platforms) {
      for (const patch of Object.values(entry.platforms)) {
        total += countPatchFields(patch);
      }
    }
  }
  return total;
}

export function resolvePluginSourceIdentity(
  pluginId: string,
  sources: readonly SourceStatusEntry[],
  existingDoc?: ConfigProfileDocumentDto,
): string {
  const existing = existingDoc?.plugins[pluginId]?.binding?.sourceIdentity;
  if (existing) return existing;
  const { sourceId } = splitPluginId(pluginId);
  const matched = sources.find((s) => s.sourceId === sourceId);
  return matched?.configuredSourceIdentity ?? `source:${sourceId || 'unknown'}`;
}

export function updateDraftField(
  doc: ConfigProfileDocumentDto,
  pluginId: string,
  layer: ConfigProfileLayer,
  fieldKey: string,
  mode: OfflineFieldMode,
  value: unknown,
  sourceIdentity: string,
): ConfigProfileDocumentDto {
  const next = cloneValue(doc);
  let entry: ConfigProfilePluginEntryDto | undefined = next.plugins[pluginId];
  if (!entry) {
    if (mode === 'excluded') return next;
    entry = { binding: { kind: 'source', sourceIdentity } };
    next.plugins[pluginId] = entry;
  }

  let patch: ConfigProfileLayerPatchDto | undefined;
  if (layer === 'common') {
    patch = entry.common ?? {};
    entry.common = patch;
  } else {
    entry.platforms = entry.platforms ?? {};
    patch = entry.platforms[layer] ?? {};
    entry.platforms[layer] = patch;
  }

  const nextSet: Record<string, unknown> = { ...(patch.set ?? {}) };
  let nextUnset: string[] = [...(patch.unset ?? [])];

  if (mode === 'set') {
    nextSet[fieldKey] = cloneValue(value);
    nextUnset = nextUnset.filter((k) => k !== fieldKey);
  } else if (mode === 'unset') {
    delete nextSet[fieldKey];
    if (!nextUnset.includes(fieldKey)) nextUnset.push(fieldKey);
  } else {
    delete nextSet[fieldKey];
    nextUnset = nextUnset.filter((k) => k !== fieldKey);
  }

  const cleanedPatch: ConfigProfileLayerPatchDto = {};
  if (Object.keys(nextSet).length > 0) cleanedPatch.set = nextSet;
  if (nextUnset.length > 0) cleanedPatch.unset = nextUnset;

  if (!cleanedPatch.set && !cleanedPatch.unset) {
    if (layer === 'common') {
      delete entry.common;
    } else if (entry.platforms) {
      delete entry.platforms[layer];
      if (Object.keys(entry.platforms).length === 0) delete entry.platforms;
    }
    if (!entry.common && (!entry.platforms || Object.keys(entry.platforms).length === 0)) {
      delete next.plugins[pluginId];
    }
  } else if (layer === 'common') {
    entry.common = cleanedPatch;
  } else {
    entry.platforms![layer] = cleanedPatch;
  }

  return next;
}

export function removeLayerFromDraft(
  doc: ConfigProfileDocumentDto,
  pluginId: string,
  layer: ConfigProfileLayer,
): ConfigProfileDocumentDto {
  const next = cloneValue(doc);
  const entry = next.plugins[pluginId];
  if (!entry) return next;
  if (layer === 'common') {
    delete entry.common;
  } else if (entry.platforms) {
    delete entry.platforms[layer];
    if (Object.keys(entry.platforms).length === 0) delete entry.platforms;
  }
  if (!entry.common && (!entry.platforms || Object.keys(entry.platforms).length === 0)) {
    delete next.plugins[pluginId];
  }
  return next;
}

export function normalizeProfileDocument(doc: ConfigProfileDocumentDto): ConfigProfileDocumentDto {
  const plugins: Record<string, ConfigProfilePluginEntryDto> = {};
  for (const [pluginId, entry] of Object.entries(doc.plugins)) {
    const cleanPatch = (p?: ConfigProfileLayerPatchDto): ConfigProfileLayerPatchDto | undefined => {
      if (!p) return undefined;
      const out: ConfigProfileLayerPatchDto = {};
      if (p.set && Object.keys(p.set).length > 0) out.set = cloneValue(p.set);
      if (p.unset && p.unset.length > 0) out.unset = [...new Set(p.unset)].sort();
      return out.set || out.unset ? out : undefined;
    };
    const common = cleanPatch(entry.common);
    let platforms: Partial<Record<PlatformTarget, ConfigProfileLayerPatchDto>> | undefined;
    if (entry.platforms) {
      for (const [plat, p] of Object.entries(entry.platforms)) {
        const cleaned = cleanPatch(p);
        if (cleaned) {
          platforms = platforms ?? {};
          platforms[plat as PlatformTarget] = cleaned;
        }
      }
    }
    if (common || platforms) {
      plugins[pluginId] = {
        binding: { kind: 'source', sourceIdentity: entry.binding.sourceIdentity },
        ...(common ? { common } : {}),
        ...(platforms ? { platforms } : {}),
      };
    }
  }
  return {
    schemaVersion: 1,
    id: doc.id,
    name: doc.name.trim(),
    ...(doc.description?.trim() ? { description: doc.description.trim() } : {}),
    plugins,
  };
}

export function countDraftChanges(
  baseline: ConfigProfileDocumentDto,
  draft: ConfigProfileDocumentDto,
): number {
  const normA = normalizeProfileDocument(baseline);
  const normB = normalizeProfileDocument(draft);
  let changes = 0;
  if (normA.name !== normB.name) changes += 1;
  if ((normA.description ?? '') !== (normB.description ?? '')) changes += 1;

  const allPlugins = new Set([...Object.keys(normA.plugins), ...Object.keys(normB.plugins)]);
  for (const pid of allPlugins) {
    const aEntry = normA.plugins[pid];
    const bEntry = normB.plugins[pid];
    const layers = new Set<ConfigProfileLayer>();
    if (aEntry?.common || bEntry?.common) layers.add('common');
    for (const p of Object.keys(aEntry?.platforms ?? {})) layers.add(p as PlatformTarget);
    for (const p of Object.keys(bEntry?.platforms ?? {})) layers.add(p as PlatformTarget);

    for (const layer of layers) {
      const aPatch = layer === 'common' ? aEntry?.common : aEntry?.platforms?.[layer];
      const bPatch = layer === 'common' ? bEntry?.common : bEntry?.platforms?.[layer];
      const keys = new Set<string>([
        ...Object.keys(aPatch?.set ?? {}),
        ...(aPatch?.unset ?? []),
        ...Object.keys(bPatch?.set ?? {}),
        ...(bPatch?.unset ?? []),
      ]);
      for (const k of keys) {
        const aMode = getFieldModeInPatch(aPatch, k);
        const bMode = getFieldModeInPatch(bPatch, k);
        if (aMode !== bMode) {
          changes += 1;
        } else if (aMode === 'set' && !deepEqual(aPatch?.set?.[k], bPatch?.set?.[k])) {
          changes += 1;
        }
      }
    }
  }
  return changes;
}
