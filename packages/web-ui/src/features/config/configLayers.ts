import { TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { MultiLayerConfigPatchPayload, UiLocale } from '../../types.ts';
import { buildConfigPatch, isRemovableStaleEntry, isStoredInCurrentLayer, validateDraftFields } from './configEngine.ts';
import { clearRecordPrefix, collectActiveKvPaths, pruneRecordToActivePaths } from './ConfigFormBody.tsx';
import { MASK, redact } from './structuredDiff.ts';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigFieldEntry, ConfigLayerSelection, ConfigObject, ConfigSchemaData, ConfigSchemaField, SensitiveDraftState } from './configTypes.ts';
import type { KvFieldErrorKind, KvRowItem } from './FieldRenderers.tsx';
import type { RowIdentityRegistry } from './rowIdentity.ts';

export type LayerId = ConfigLayerSelection;
export interface LayerData {
  id: LayerId;
  schema: ConfigSchemaData;
  fields: Record<string, ConfigSchemaField>;
  entries: Record<string, ConfigFieldEntry>;
}
export interface LayerDraft {
  edits: ConfigObject;
  jsonKeys: Set<string>;
  unset: Set<string>;
  secrets: Record<string, SensitiveDraftState>;
  rows: Record<string, KvRowItem[]>;
  errors: Record<string, KvFieldErrorKind>;
}

export type Drafts = Partial<Record<LayerId, LayerDraft>>;
export function emptyDraft(): LayerDraft {
  return { edits: {}, jsonKeys: new Set(), unset: new Set(), secrets: {}, rows: {}, errors: {} };
}

export function clearRows(draft: LayerDraft, prefix: string): LayerDraft {
  return { ...draft, rows: clearRecordPrefix(draft.rows, prefix), errors: clearRecordPrefix(draft.errors, prefix) };
}

export function editField(data: LayerData, draft: LayerDraft, key: string, value: unknown, source: 'form' | 'json' = 'form'): LayerDraft {
  const unset = new Set(draft.unset);
  if (!Object.hasOwn(data.fields, key)) {
    if (value == null && isRemovableStaleEntry(data.entries[key])) unset.add(key);
    else unset.delete(key);
    return { ...draft, unset };
  }
  const jsonKeys = new Set(draft.jsonKeys);
  if (value != null && source === 'json') jsonKeys.add(key);
  else jsonKeys.delete(key);
  const edits = { ...draft.edits };
  if (value == null) {
    delete edits[key];
    if (isStoredInCurrentLayer(data.entries[key], data.id)) unset.add(key);
  } else {
    edits[key] = value;
    unset.delete(key);
  }
  return { ...draft, edits, unset, jsonKeys };
}

export function layerTitle(id: LayerId, locale: UiLocale) {
  return id === 'all' ? getConfigMessages(locale).shared : TARGET_DISPLAY_NAMES[id][locale];
}

type Patch = ReturnType<typeof buildConfigPatch>;
export function projectLayer(data: LayerData, draft: LayerDraft, locale: UiLocale, identity: RowIdentityRegistry, shared?: Patch) {
  const { fields, entries, id } = data;
  const m = getConfigMessages(locale);
  const staleKeys = Object.entries(entries).filter(([key, entry]) => !Object.hasOwn(fields, key) && isRemovableStaleEntry(entry))
    .map(([key]) => key).sort();
  const baseline: ConfigObject = {};
  const original: ConfigObject = {};
  const fallbacks: Record<string, ConfigFieldEntry['fallback']> = {};
  const stored = new Set<string>();
  for (const [key, field] of Object.entries(fields)) {
    if (field.platformOnly && id === 'all') continue;
    const entry = entries[key];
    const local = isStoredInCurrentLayer(entry, id);
    if (local) stored.add(key);
    const effective = field.sensitive
      ? entry?.valueState === 'configured' || entry?.effectiveValue === MASK ? MASK : undefined
      : entry?.effectiveValue ?? field.default;
    original[key] = effective;
    let fallback = entry?.fallback;
    // An Agent unset sees the proposed shared settings in this same transaction.
    const inheritsChange = shared && !field.platformOnly && shared.dirtyKeys.includes(key);
    if (inheritsChange) {
      const inherited = Object.hasOwn(shared.set, key);
      const value = inherited ? shared.set[key] : field.default;
      fallback = value === undefined ? { state: 'missing' } : {
        state: 'valid', sourceLayer: inherited ? 'common' : 'default', effectiveValue: field.sensitive ? MASK : value,
      };
    }
    fallbacks[key] = fallback;
    if (field.sensitive) continue;
    baseline[key] = !local && inheritsChange ? fallback?.effectiveValue : effective;
  }
  const values = { ...baseline, ...draft.edits };
  for (const key of draft.unset) {
    if (!Object.hasOwn(fields, key)) continue;
    const fallback = fallbacks[key];
    values[key] = fallback ? fallback.effectiveValue : fields[key]?.default;
  }
  const patch = buildConfigPatch({ fields, entriesByKey: entries, baselineValues: baseline,
    draftValues: values, jsonKeys: draft.jsonKeys, unsetKeys: draft.unset, sensitiveDrafts: draft.secrets, layer: id });
  const jsonValues = { ...values };
  for (const [key, field] of Object.entries(fields)) {
    if (!field.sensitive || (id === 'all' && field.platformOnly)) continue;
    const mode = draft.secrets[key]?.mode;
    const inherited = !field.platformOnly && !stored.has(key) && shared?.dirtyKeys.includes(key);
    const configured = mode === 'clear' || inherited ? fallbacks[key]?.effectiveValue != null : original[key] === MASK;
    if (mode === 'set' || configured) jsonValues[key] = MASK;
  }
  for (const key of staleKeys) {
    if (!draft.unset.has(key)) jsonValues[key] = MASK;
  }
  const paths = collectActiveKvPaths(fields, values, id === 'all', identity);
  const errors = pruneRecordToActivePaths(draft.errors, paths);
  const rows = pruneRecordToActivePaths(draft.rows, paths);
  const dirty = new Set(patch.dirtyKeys);
  const validation = validateDraftFields(fields, values, new Set([...stored, ...Object.keys(draft.edits), ...dirty]),
    draft.secrets, id === 'all', m).byPath;
  for (const [scope, kind] of Object.entries(errors)) {
    const path = paths.get(scope)!;
    dirty.add(path.split('.')[0]);
    validation[path] = kind === 'duplicateKey' ? m.errDuplicateKvKey : m.errBlankKvKey;
  }
  return { ...data, staleKeys, title: layerTitle(id, locale), original, baseline, fallbacks, stored, patch, dirty,
    validation, values, jsonValues, draft: { ...draft, rows, errors } };
}

export type Layer = ReturnType<typeof projectLayer>;

export function redactedLayers(changed: Layer[]): MultiLayerConfigPatchPayload['layers'] {
  const layers: MultiLayerConfigPatchPayload['layers'] = {};
  for (const { id, fields, patch } of changed) {
    const part: NonNullable<MultiLayerConfigPatchPayload['layers']['common']> = {};
    if (Object.keys(patch.set).length) {
      part.set = Object.fromEntries(Object.entries(patch.set).map(([key, v]) =>
        [key, redact(v, fields[key])]));
    }
    if (patch.unset.length) part.unset = patch.unset;
    if (id === 'all') layers.common = part;
    else (layers.platforms ??= {})[id] = part;
  }
  return layers;
}
