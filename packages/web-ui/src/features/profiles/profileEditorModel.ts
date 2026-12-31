import type { ApiClient } from '../../api/apiClient.ts';
import type {
  CliReceipt, ConfigProfileDocumentDto, ConfigProfileIssueItem, ConfigProfileLayer, ConfigProfileLayerSnapshotDto,
  ContextQuery, PlatformTarget, UiLocale,
} from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import {
  cloneValue, collectExternalValueRefPlugins, createEmptyObjectFromSchema, validateDraftFields,
} from '../config/configEngine.ts';
import type { ConfigFieldEntry, ConfigGetData, ConfigSchemaData, ConfigSchemaField } from '../config/configTypes.ts';
import type { JsonLayer } from '../config/ConfigJsonEditor.tsx';
import type { KvFieldErrorKind } from '../config/FieldRenderers.tsx';
import {
  formatLayerLabel, getFieldMode, getLayerSnapshot, makeLayerKey, makeRedactedFieldKey,
  parseLayerKey, parseScopedKvKey, removeLayerFromDraft, updateDraftField, type RedactedFieldCoordinate,
} from './profileHelpers.ts';

export interface LoadedLayerView {
  viewKey: string | null;
  schema: ConfigSchemaData | null;
  entriesByKey: Record<string, ConfigFieldEntry>;
  externalPluginValues: Record<string, Record<string, unknown>>;
}

export type ConfigurableLayers = ReadonlyMap<string, readonly ConfigProfileLayer[]>;

export interface LoadedLayerBundle {
  view: LoadedLayerView;
  layers: readonly ConfigProfileLayer[] | null;
  refPlugins: readonly string[];
}

export interface LayerProbeResult {
  updates: ConfigurableLayers;
  unverifiedPluginNames: string[];
  degradedCommonIds: ReadonlySet<string>;
}

interface ConfigRequest {
  apiClient: ApiClient;
  contextQuery: ContextQuery;
  locale: UiLocale;
  signal: AbortSignal;
}

// A confirmed empty list is authoritative. Absence means we must probe again.
function readCapabilities({ get, schema }: Awaited<ReturnType<ApiClient['getPluginConfig']>>) {
  const getData: ConfigGetData | null = get.result.status === 'success' ? get.result.data ?? null : null;
  const schemaData: ConfigSchemaData | null = schema.result.status === 'success' ? schema.result.data ?? null : null;
  const layers = Array.isArray(getData?.configurableLayers)
    ? [...getData.configurableLayers]
    : Array.isArray(schemaData?.configurableLayers) ? [...schemaData.configurableLayers] : null;
  return { schema: schemaData, layers };
}

export async function probeUnprobedPluginLayers(
  unprobed: readonly PluginSummaryView[],
  { apiClient, contextQuery, locale, signal }: ConfigRequest,
): Promise<LayerProbeResult> {
  const updates = new Map<string, readonly ConfigProfileLayer[]>();
  const unverifiedIds = new Set<string>();
  const degradedCommonIds = new Set<string>();
  let nextIndex = 0;
  async function worker() {
    while (!signal.aborted && nextIndex < unprobed.length) {
      const { item, kind } = unprobed[nextIndex++];
      try {
        const result = await apiClient.getPluginConfig(item.sourceId, item.name, contextQuery, locale, undefined, signal);
        const { schema, layers } = readCapabilities(result);
        if (layers !== null) {
          updates.set(item.pluginId, layers);
          continue;
        }
        // A common field can justify a temporary choice, never a cached capability.
        const complete = result.schema.result.status === 'success' && result.get.result.status === 'success';
        if (complete && schema?.fields && Object.values(schema.fields).some(field => !field.platformOnly)) {
          degradedCommonIds.add(item.pluginId);
        }
        if (!complete || kind !== 'command') unverifiedIds.add(item.pluginId);
      } catch {
        unverifiedIds.add(item.pluginId);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, unprobed.length) }, worker));
  return {
    updates, degradedCommonIds,
    unverifiedPluginNames: unprobed.filter(s => unverifiedIds.has(s.item.pluginId)).map(s => s.displayName),
  };
}

interface LayerRequest extends Omit<ConfigRequest, 'locale'> {
  sourceId: string;
  profileId: string;
  platform?: PlatformTarget;
}

function viewFields({ result }: CliReceipt): ConfigFieldEntry[] {
  const data: ConfigGetData | undefined = result.status === 'success' ? result.data : undefined;
  return data?.fields ?? [];
}

export async function loadEditorLayerBundle({
  profileId, pluginId, sourceId, pluginName, platform, viewKey, draft, apiClient, contextQuery, locale, signal,
}: LayerRequest & ConfigRequest & {
  pluginId: string;
  pluginName: string;
  viewKey: string;
  draft: ConfigProfileDocumentDto;
}): Promise<LoadedLayerBundle> {
  const [config, offlineView] = await Promise.all([
    apiClient.getPluginConfig(sourceId, pluginName, contextQuery, locale, platform, signal),
    apiClient.getProfileConfigView(profileId, {
      ...contextQuery, pluginId, ...(platform ? { platform } : {}), draft,
    }, signal),
  ]);
  const { schema, layers } = readCapabilities(config);
  const entriesByKey: LoadedLayerView['entriesByKey'] = Object.create(null);
  for (const entry of viewFields(offlineView)) entriesByKey[entry.key] = entry;
  return {
    view: { viewKey, schema, entriesByKey, externalPluginValues: {} },
    layers,
    refPlugins: schema?.fields ? collectExternalValueRefPlugins(schema.fields, pluginName) : [],
  };
}

export async function loadExternalValueRefValues({
  refPlugins, sourceId, profileId, platform, getLatestDraft, apiClient, contextQuery, signal, onPluginLoaded,
}: LayerRequest & {
  refPlugins: readonly string[];
  getLatestDraft: () => ConfigProfileDocumentDto;
  onPluginLoaded: (name: string, values: Record<string, unknown>) => void;
}): Promise<void> {
  await Promise.all(refPlugins.map(async name => {
    try {
      const response = await apiClient.getProfileConfigView(profileId, {
        ...contextQuery, pluginId: `${sourceId}/${name}`, ...(platform ? { platform } : {}), draft: getLatestDraft(),
      }, signal);
      if (signal.aborted) return;
      const values: Record<string, unknown> = {};
      for (const { key, effectiveValue } of viewFields(response)) {
        if (effectiveValue != null) values[key] = effectiveValue;
      }
      onPluginLoaded(name, values);
    } catch {
      // A missing provider does not block editing the current layer.
    }
  }));
}

export type AddLayerTarget = { kind: 'add-plugin' } | { kind: 'add-agent'; pluginId: string };

// Keep confirmed empty entries. Only missing keys need probing.
export function computeAddableLayers(
  includedLayers: readonly string[],
  configurableLayersByPlugin: ConfigurableLayers,
): ConfigurableLayers {
  const included = new Set(includedLayers);
  const remaining = new Map<string, ConfigProfileLayer[]>();
  for (const [pluginId, layers] of configurableLayersByPlugin) {
    remaining.set(pluginId, layers.filter(layer => !included.has(makeLayerKey(pluginId, layer))));
  }
  return remaining;
}

export interface RailPluginGroup {
  pluginId: string;
  displayName: string;
  layers: Array<{ layer: ConfigProfileLayer; key: string }>;
}

export function buildRailGroups(
  includedLayers: readonly string[],
  pluginDisplayNames: ReadonlyMap<string, string>,
): RailPluginGroup[] {
  const groups = new Map<string, RailPluginGroup>();
  for (const key of new Set(includedLayers)) {
    const { pluginId, layer } = parseLayerKey(key);
    let group = groups.get(pluginId);
    if (!group) {
      group = { pluginId, displayName: pluginDisplayNames.get(pluginId) ?? pluginId, layers: [] };
      groups.set(pluginId, group);
    }
    if (layer === 'common') group.layers.unshift({ layer, key });
    else group.layers.push({ layer, key });
  }
  return [...groups.values()];
}

export function computeInitialSetValue(
  field: ConfigSchemaField,
  existing: unknown,
  isStillRedacted: boolean,
  entry: ConfigFieldEntry | undefined,
): unknown {
  if (existing !== undefined && !isStillRedacted) return existing;
  if (entry?.effectiveValue != null && entry.effectiveValue !== '[redacted]') return cloneValue(entry.effectiveValue);
  if (field.default !== undefined) return cloneValue(field.default);
  if (field.type === 'object' && field.properties) return createEmptyObjectFromSchema(field);
  if (field.type === 'object' && field.additionalProperties) return {};
  if (field.type === 'array' || field.type === 'set') return [];
  if (field.type === 'boolean') return false;
  return '';
}

export function localFieldValues(
  fields: Record<string, ConfigSchemaField>,
  snapshot: ConfigProfileLayerSnapshotDto | undefined,
  entries: LoadedLayerView['entriesByKey'],
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    if (field.sensitive) continue;
    if (getFieldMode(snapshot, key) === 'set') values[key] = snapshot?.set[key];
    else if (entries[key]?.effectiveValue != null) values[key] = entries[key].effectiveValue;
  }
  return values;
}

export function updateScopedRecord<T>(prev: Record<string, T>, key: string, value: T | null): Record<string, T> {
  if (value !== null) return prev[key] === value ? prev : { ...prev, [key]: value };
  if (!Object.hasOwn(prev, key)) return prev;
  const next = { ...prev };
  delete next[key];
  return next;
}

export function pruneScopedLayerRecords<T>(
  prev: Record<string, T>,
  layerPrefix: string,
  activePaths: ReadonlyMap<string, string>,
): Record<string, T> {
  let next: Record<string, T> | undefined;
  for (const key of Object.keys(prev)) {
    if (key.startsWith(layerPrefix) && !activePaths.has(key.slice(layerPrefix.length))) {
      next ??= { ...prev };
      delete next[key];
    }
  }
  return next ?? prev;
}

export function clearLayerPrefixFromRecord<T>(prev: Record<string, T>, layerPrefix: string): Record<string, T> {
  return pruneScopedLayerRecords(prev, layerPrefix, new Map());
}

export interface OtherLayerLocalError {
  layerKey: string;
  pluginId: string;
  layer: ConfigProfileLayer;
  message: string;
}

interface ValidationInput {
  kvFieldErrors: Record<string, KvFieldErrorKind>;
  unserializableSetFields: readonly RedactedFieldCoordinate[];
  cm: Parameters<typeof validateDraftFields>[5];
  errSetValueRequired: string;
}

export function collectActiveLayerLocalErrors({
  activeLayerPrefix, activeKvPaths, activePluginId, activeLayer, fields, localValues, activeSnapshot,
  kvFieldErrors, unserializableSetFields, cm, errSetValueRequired,
}: ValidationInput & {
  activeLayerPrefix: string | null;
  activeKvPaths: ReadonlyMap<string, string> | null;
  activePluginId: string | null;
  activeLayer: ConfigProfileLayer;
  fields: Record<string, ConfigSchemaField>;
  localValues: Record<string, unknown>;
  activeSnapshot: ConfigProfileLayerSnapshotDto | undefined;
}): Record<string, string> {
  const setKeys = new Set(Object.keys(activeSnapshot?.set ?? {}));
  const { byPath } = validateDraftFields(fields, localValues, setKeys, {}, activeLayer === 'common', cm);
  if (activeLayerPrefix) {
    for (const [key, kind] of Object.entries(kvFieldErrors)) {
      if (!key.startsWith(activeLayerPrefix)) continue;
      const scope = key.slice(activeLayerPrefix.length);
      if (activeKvPaths && !activeKvPaths.has(scope)) continue;
      byPath[activeKvPaths?.get(scope) ?? scope] = kind === 'duplicateKey' ? cm.errDuplicateKvKey : cm.errBlankKvKey;
    }
  }
  for (const { pluginId, layer, fieldKey } of unserializableSetFields) {
    if (pluginId === activePluginId && layer === activeLayer) byPath[fieldKey] = errSetValueRequired;
  }
  return byPath;
}

export function collectOtherLayerLocalErrors({
  includedLayers, activeLayerKey, kvFieldErrors, unserializableSetFields,
  schemasByLayerKey, draftDoc, cm, errSetValueRequired,
}: ValidationInput & {
  includedLayers: readonly string[];
  activeLayerKey: string | null;
  schemasByLayerKey: ReadonlyMap<string, ConfigSchemaData>;
  draftDoc: ConfigProfileDocumentDto;
}): OtherLayerLocalError[] {
  const items: OtherLayerLocalError[] = [];
  const includedSet = new Set(includedLayers);
  const seenUnserializable = new Set<string>();

  for (const [scopedKey, kind] of Object.entries(kvFieldErrors)) {
    const parsed = parseScopedKvKey(scopedKey);
    if (!parsed) continue;
    const layerKey = makeLayerKey(parsed.pluginId, parsed.layer);
    if (layerKey === activeLayerKey || !includedSet.has(layerKey)) continue;
    items.push({
      layerKey,
      pluginId: parsed.pluginId,
      layer: parsed.layer,
      message: kind === 'duplicateKey' ? cm.errDuplicateKvKey : cm.errBlankKvKey,
    });
  }

  for (const coord of unserializableSetFields) {
    const layerKey = makeLayerKey(coord.pluginId, coord.layer);
    if (layerKey === activeLayerKey || !includedSet.has(layerKey)) continue;
    seenUnserializable.add(makeRedactedFieldKey(coord.pluginId, coord.layer, coord.fieldKey));
    items.push({
      layerKey,
      pluginId: coord.pluginId,
      layer: coord.layer,
      message: `${coord.fieldKey}: ${errSetValueRequired}`,
    });
  }

  for (const layerKey of includedLayers) {
    if (layerKey === activeLayerKey) continue;
    const cachedSchema = schemasByLayerKey.get(layerKey);
    if (!cachedSchema?.fields) continue;
    const { pluginId, layer } = parseLayerKey(layerKey);
    const patch = getLayerSnapshot(draftDoc, pluginId, layer);
    if (!patch?.set) continue;
    const layerSetKeys = new Set(Object.keys(patch.set));
    const res = validateDraftFields(
      cachedSchema.fields,
      patch.set,
      layerSetKeys,
      {},
      layer === 'common',
      cm,
    );
    for (const [fieldPath, msg] of Object.entries(res.byPath)) {
      if (seenUnserializable.has(makeRedactedFieldKey(pluginId, layer, fieldPath))) continue;
      items.push({ layerKey, pluginId, layer, message: msg });
    }
  }

  return items;
}

export function buildJsonLayers({
  activePluginId, activeLayerKey, activeLayer, activeSnapshot, fields,
  includedLayers, schemasByLayerKey, copySchemas, draftDoc, locale,
}: {
  activePluginId: string | null;
  activeLayerKey: string | null;
  activeLayer: ConfigProfileLayer;
  activeSnapshot: ConfigProfileLayerSnapshotDto | undefined;
  fields: JsonLayer['fields'];
  includedLayers: readonly string[];
  schemasByLayerKey: ReadonlyMap<string, ConfigSchemaData>;
  copySchemas: ReadonlyMap<string, JsonLayer['fields']>;
  draftDoc: ConfigProfileDocumentDto;
  locale: UiLocale;
}) {
  const currentJson: JsonLayer = { id: activeLayer === 'common' ? 'all' : activeLayer, title: formatLayerLabel(activeLayer, locale),
    fields, values: activeSnapshot?.set ?? {} };
  const copyLayers: JsonLayer[] = [];
  let copyComplete = true;
  for (const key of includedLayers) {
    const { pluginId, layer } = parseLayerKey(key);
    if (pluginId !== activePluginId) continue;
    if (key === activeLayerKey) {
      copyLayers.push(currentJson);
      continue;
    }
    const schema = schemasByLayerKey.get(key)?.fields ?? copySchemas.get(key);
    if (!schema) copyComplete = false;
    else copyLayers.push({ id: layer === 'common' ? 'all' : layer, title: formatLayerLabel(layer, locale),
      fields: schema, values: getLayerSnapshot(draftDoc, pluginId, layer)?.set ?? {} });
  }
  return { currentJson, copyLayers, copyComplete };
}

// Export missing schemas in included-layer order. A failed read leaves combined copy disabled until retry.
export async function loadCopySchemas({
  apiClient, contextQuery, locale, signal, includedLayers, activePluginId, activeLayerKey,
  schemasByLayerKey, sourceId, pluginName, onLoaded,
}: ConfigRequest & {
  includedLayers: readonly string[];
  activePluginId: string | null;
  activeLayerKey: string | null;
  schemasByLayerKey: ReadonlyMap<string, ConfigSchemaData>;
  sourceId: string;
  pluginName: string;
  onLoaded: (key: string, fields: JsonLayer['fields']) => void;
}): Promise<void> {
  for (const key of includedLayers) {
    const { pluginId, layer } = parseLayerKey(key);
    if (pluginId !== activePluginId || key === activeLayerKey || schemasByLayerKey.get(key)?.fields) continue;
    try {
      const platform = layer === 'common' ? undefined : layer;
      const { schema } = await apiClient.getPluginConfig(sourceId, pluginName, contextQuery, locale, platform, signal);
      if (signal.aborted) return;
      const data: ConfigSchemaData = schema.result.data;
      if (schema.result.status === 'success' && data?.fields) onLoaded(key, data.fields);
    } catch {
      if (signal.aborted) return;
    }
  }
}

// Disabled locations are opaque. Only the server can restore their masked values.
export type IssueLocation = Pick<ConfigProfileIssueItem, 'pluginId' | 'layer' | 'fieldKey'>;

export function coversField(issue: IssueLocation, field: RedactedFieldCoordinate) {
  return issue.pluginId === field.pluginId && (!issue.layer || issue.layer === field.layer)
    && (!issue.fieldKey || issue.fieldKey === field.fieldKey);
}

export function pendingProfileIssues(initial: readonly ConfigProfileIssueItem[], baseline: ConfigProfileDocumentDto,
  draft: ConfigProfileDocumentDto, redacted: readonly RedactedFieldCoordinate[]) {
  return initial.filter(issue => {
    const { pluginId, layer, fieldKey } = issue;
    if (!layer) return Object.hasOwn(draft.plugins, pluginId);
    const snapshot = getLayerSnapshot(draft, pluginId, layer);
    if (!fieldKey) return Boolean(snapshot);
    if (redacted.some(field => coversField(issue, field))) return true;
    const before = getLayerSnapshot(baseline, pluginId, layer);
    // A missing required setting may not have a saved override or even a location yet.
    if (!before || !Object.hasOwn(before.set, fieldKey)) {
      return !Object.hasOwn(snapshot?.set ?? {}, fieldKey);
    }
    return Object.hasOwn(snapshot?.set ?? {}, fieldKey) && snapshot?.set[fieldKey] === before.set[fieldKey];
  });
}

export function omitDraftIssues(doc: ConfigProfileDocumentDto, issues: readonly IssueLocation[]) {
  let next = doc;
  for (const { pluginId, layer, fieldKey } of issues) {
    if (!layer) {
      const plugins = { ...next.plugins };
      delete plugins[pluginId];
      next = { ...next, plugins };
    } else if (!fieldKey) {
      next = removeLayerFromDraft(next, pluginId, layer);
    } else {
      const entry = next.plugins[pluginId];
      if (!entry) continue;
      next = updateDraftField(next, pluginId, layer, fieldKey, 'clear', undefined, entry.binding.sourceIdentity);
    }
  }
  return next;
}
