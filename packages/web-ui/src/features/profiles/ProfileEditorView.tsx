import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import {
  ApiClientError,
  contextRefToQuery,
  type ApiClient,
} from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  ConfigProfileDocumentDto,
  ConfigProfileLayer,
  Diagnostic,
  PlatformTarget,
  SourceStatusEntry,
  TargetAvailabilityEntry,
  UiLocale,
} from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { CollectionSection } from '../config/CollectionSection.tsx';
import {
  cloneValue,
  collectExternalValueRefPlugins,
  countSectionItems,
  createEmptyObjectFromSchema,
  deriveConfigSections,
  validateDraftFields,
} from '../config/configEngine.ts';
import {
  clearRecordPrefix,
  collectActiveKvPaths,
  ConfigTopLevelFieldControl,
  pruneRecordToActivePaths,
} from '../config/ConfigFormBody.tsx';
import { getConfigMessages } from '../config/configMessages.ts';
import type {
  ConfigFieldEntry,
  ConfigGetData,
  ConfigSchemaData,
  ConfigSchemaField,
} from '../config/configTypes.ts';
import configStyles from '../config/ConfigWorkspace.module.css';
import {
  KvDraftContext,
  type KvDraftStore,
  type KvFieldErrorKind,
  type KvRowItem,
} from '../config/FieldRenderers.tsx';
import {
  createRowIdentityRegistry,
  kvRoot,
  type KvScopePath,
} from '../config/rowIdentity.ts';
import { entityKey } from '../../utils/latestAsyncTask.ts';
import { ConfigJsonEditor, type JsonChange } from '../config/ConfigJsonEditor.tsx';
import { SuggestionsContext, useConfigSuggestions } from '../config/InlineSuggestions.tsx';
import {
  countDocumentManagedFields,
  countDraftChanges,
  countPatchFields,
  extractIncludedLayerKeys,
  findUnserializableSetFields,
  formatLayerLabel,
  formatProfileDiagnosticMessage,
  formatUnsetProjection,
  getFieldModeInPatch,
  getLayerPatch,
  makeLayerKey,
  makeRedactedFieldKey,
  makeScopedKvKey,
  normalizeProfileDocument,
  parseLayerKey,
  parseScopedKvKey,
  removeLayerFromDraft,
  resolvePluginSourceIdentity,
  splitPluginId,
  updateDraftField,
  type OfflineFieldMode,
  type RedactedFieldCoordinate,
} from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

const EMPTY_FIELDS: Record<string, ConfigSchemaField> = {};

function pruneScopedLayerRecords<T>(
  prev: Record<string, T>,
  layerPrefix: string,
  activePaths: ReadonlyMap<string, string>,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [scopedKey, val] of Object.entries(prev)) {
    if (scopedKey.startsWith(layerPrefix)) {
      const localScope = scopedKey.slice(layerPrefix.length);
      if (activePaths.has(localScope)) {
        next[scopedKey] = val;
      } else {
        changed = true;
      }
    } else {
      next[scopedKey] = val;
    }
  }
  return changed ? next : prev;
}

interface LoadedLayerView {
  viewKey: string | null;
  schema: ConfigSchemaData | null;
  entriesByKey: Record<string, ConfigFieldEntry>;
  externalPluginValues: Record<string, Record<string, unknown>>;
}

export interface ProfileEditorViewProps {
  profileId: string;
  initialDocument: ConfigProfileDocumentDto;
  initialRedactedFields?: readonly RedactedFieldCoordinate[];
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  targets: readonly TargetAvailabilityEntry[];
  pluginSummaries: readonly PluginSummaryView[];
  sources: readonly SourceStatusEntry[];
  resetSignal?: number;
  onBack: () => void;
  onSaved: (updatedDoc: ConfigProfileDocumentDto) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  showToast: (msg: string) => void;
}

export function ProfileEditorView({
  profileId,
  initialDocument,
  initialRedactedFields = [],
  activeContext,
  locale,
  apiClient,
  pluginSummaries,
  sources,
  resetSignal = 0,
  onBack,
  onSaved,
  onDirtyChange,
  onBusyChange,
  showToast,
}: ProfileEditorViewProps): ReactElement {
  const pm = getProfileMessages(locale);
  const cm = getConfigMessages(locale);
  const gm = getMessages(locale);
  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);

  const [baselineDoc, setBaselineDoc] = useState<ConfigProfileDocumentDto>(() =>
    cloneValue(initialDocument),
  );
  const [draftDoc, setDraftDoc] = useState<ConfigProfileDocumentDto>(() =>
    cloneValue(initialDocument),
  );
  const [baselineRedacted, setBaselineRedacted] = useState<RedactedFieldCoordinate[]>(() => [
    ...initialRedactedFields,
  ]);
  const [unresolvedRedacted, setUnresolvedRedacted] = useState<RedactedFieldCoordinate[]>(() => [
    ...initialRedactedFields,
  ]);
  const [includedLayers, setIncludedLayers] = useState<string[]>(() =>
    extractIncludedLayerKeys(initialDocument),
  );
  const [activeLayerKey, setActiveLayerKey] = useState<string | null>(
    () => extractIncludedLayerKeys(initialDocument)[0] ?? null,
  );
  const [activeSectionId, setActiveSectionId] = useState<string>('');
  const [editingMeta, setEditingMeta] = useState(false);
  const [addLayerOpen, setAddLayerOpen] = useState(false);
  const [addLayerLoading, setAddLayerLoading] = useState(false);
  const [addLayerProbeNonce, setAddLayerProbeNonce] = useState(0);
  const [addLayerUnverifiedPlugins, setAddLayerUnverifiedPlugins] = useState<string[]>([]);
  const [degradedCommonPluginIds, setDegradedCommonPluginIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [justSavedReceipt, setJustSavedReceipt] = useState<{ profileName: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [layerLoading, setLayerLoading] = useState(false);
  const [layerView, setLayerView] = useState<LoadedLayerView>({
    viewKey: null,
    schema: null,
    entriesByKey: {},
    externalPluginValues: {},
  });
  const [schemasByLayerKey, setSchemasByLayerKey] = useState<ReadonlyMap<string, ConfigSchemaData>>(
    () => new Map(),
  );
  const [configurableLayersByPlugin, setConfigurableLayersByPlugin] = useState<
    ReadonlyMap<string, readonly ConfigProfileLayer[]>
  >(() => new Map());
  const [validateDiagnostics, setValidateDiagnostics] = useState<Diagnostic[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [invalidJson, setInvalidJson] = useState(false);
  const [jsonRevision, resetJson] = useState(0);

  const [rowIdentity] = useState(createRowIdentityRegistry);
  const [kvDraftRows, setKvDraftRows] = useState<Record<string, KvRowItem[]>>({});
  const [kvFieldErrors, setKvFieldErrors] = useState<Record<string, KvFieldErrorKind>>({});

  const mountedRef = useRef(true);
  const prevResetSignalRef = useRef(resetSignal);
  const layerSeqRef = useRef(0);
  const validateSeqRef = useRef(0);
  const draftDocRef = useRef(draftDoc);
  draftDocRef.current = draftDoc;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onDirtyChange?.(false);
      onBusyChange?.(false);
    };
  }, [onDirtyChange, onBusyChange]);

  useEffect(() => {
    onBusyChange?.(saving);
  }, [saving, onBusyChange]);

  // Reset draft if parent triggers resetSignal (e.g. Discard & continue from Sidebar dirty modal)
  useEffect(() => {
    if (resetSignal === prevResetSignalRef.current) return;
    prevResetSignalRef.current = resetSignal;
    resetJson(n => n + 1);
    setDraftDoc(cloneValue(baselineDoc));
    setUnresolvedRedacted([...baselineRedacted]);
    const keys = extractIncludedLayerKeys(baselineDoc);
    setIncludedLayers(keys);
    setActiveLayerKey(keys[0] ?? null);
    setValidateDiagnostics([]);
    setSaveError(null);
    setKvDraftRows({});
    setKvFieldErrors({});
  }, [resetSignal, baselineDoc, baselineRedacted]);

  const pluginDisplayNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of pluginSummaries) {
      map.set(s.item.pluginId, s.displayName);
    }
    return map;
  }, [pluginSummaries]);

  const activeParsed = useMemo(
    () => (activeLayerKey ? parseLayerKey(activeLayerKey) : null),
    [activeLayerKey],
  );
  const activePluginId = activeParsed?.pluginId ?? null;
  const viewKey = entityKey(profileId, contextQuery.projectRoot ?? null, locale, activeLayerKey);
  const activeLayer: ConfigProfileLayer = activeParsed?.layer ?? 'common';
  const isCommonLayer = activeLayer === 'common';
  const activePlatform: PlatformTarget | undefined = isCommonLayer ? undefined : activeLayer;
  const { sourceId: activeSourceId, pluginName: activePluginName } = useMemo(
    () => (activePluginId ? splitPluginId(activePluginId) : { sourceId: '', pluginName: '' }),
    [activePluginId],
  );

  // Load schema + offline synthesized config-view (injecting unsaved draft!) when active plugin/layer/locale changes
  useEffect(() => {
    if (!activeLayerKey || !activePluginId || !activeSourceId || !activePluginName) {
      setLayerView({ viewKey: null, schema: null, entriesByKey: {}, externalPluginValues: {} });
      setLayerLoading(false);
      return;
    }

    const controller = new AbortController();
    const mySeq = ++layerSeqRef.current;
    const requestedLayerKey = activeLayerKey;
    setLayerLoading(true);
    setActiveSectionId('');

    void (async () => {
      try {
        const currentDraft = draftDocRef.current;
        const [configRes, viewRes] = await Promise.all([
          apiClient.getPluginConfig(
            activeSourceId,
            activePluginName,
            contextQuery,
            locale,
            activePlatform,
            controller.signal,
          ),
          apiClient.getProfileConfigView(
            profileId,
            {
              ...contextQuery,
              pluginId: activePluginId,
              ...(activePlatform ? { platform: activePlatform } : {}),
              draft: currentDraft,
            },
            controller.signal,
          ),
        ]);

        if (!mountedRef.current || controller.signal.aborted || mySeq !== layerSeqRef.current) {
          return;
        }

        const schema =
          configRes.schema.result.status === 'success'
            ? ((configRes.schema.result.data ?? null) as ConfigSchemaData | null)
            : null;
        const configGetData =
          configRes.get.result.status === 'success'
            ? ((configRes.get.result.data ?? null) as ConfigGetData | null)
            : null;
        const authLayers = Array.isArray(configGetData?.configurableLayers)
          ? configGetData.configurableLayers
          : Array.isArray(schema?.configurableLayers)
            ? schema.configurableLayers
            : null;
        if (authLayers !== null) {
          setConfigurableLayersByPlugin((prev) => {
            const next = new Map(prev);
            next.set(activePluginId, [...authLayers]);
            return next;
          });
        } else {
          setConfigurableLayersByPlugin((prev) => {
            if (!prev.has(activePluginId)) return prev;
            const next = new Map(prev);
            next.delete(activePluginId);
            return next;
          });
        }
        const viewFields =
          viewRes.result.status === 'success'
            ? (((viewRes.result.data ?? {}) as ConfigGetData).fields ?? [])
            : [];
        const entriesByKey: Record<string, ConfigFieldEntry> = Object.create(null) as Record<
          string,
          ConfigFieldEntry
        >;
        for (const entry of viewFields) {
          entriesByKey[entry.key] = entry;
        }

        setLayerView({ viewKey, schema, entriesByKey, externalPluginValues: {} });
        if (schema) {
          setSchemasByLayerKey((prev) => {
            const next = new Map(prev);
            next.set(requestedLayerKey, schema);
            return next;
          });
        }
        setLayerLoading(false);

        // Also fetch external valueRef providers through offline draft view!
        if (schema?.fields) {
          const refPlugins = collectExternalValueRefPlugins(schema.fields, activePluginName);
          if (refPlugins.length > 0) {
            await Promise.all(
              refPlugins.map(async (refPluginName) => {
                try {
                  const refPluginId = `${activeSourceId}/${refPluginName}`;
                  const refRes = await apiClient.getProfileConfigView(
                    profileId,
                    {
                      ...contextQuery,
                      pluginId: refPluginId,
                      ...(activePlatform ? { platform: activePlatform } : {}),
                      draft: draftDocRef.current,
                    },
                    controller.signal,
                  );
                  if (!mountedRef.current || controller.signal.aborted || mySeq !== layerSeqRef.current) {
                    return;
                  }
                  const refFields =
                    refRes.result.status === 'success'
                      ? (((refRes.result.data ?? {}) as ConfigGetData).fields ?? [])
                      : [];
                  const refValues: Record<string, unknown> = {};
                  for (const rf of refFields) {
                    if (rf.effectiveValue !== null && rf.effectiveValue !== undefined) {
                      refValues[rf.key] = rf.effectiveValue;
                    }
                  }
                  setLayerView((prev) => ({
                    ...prev,
                    externalPluginValues: {
                      ...prev.externalPluginValues,
                      [refPluginName]: refValues,
                    },
                  }));
                } catch {
                  // Non-blocking
                }
              }),
            );
          }
        }
      } catch {
        if (!mountedRef.current || controller.signal.aborted || mySeq !== layerSeqRef.current) {
          return;
        }
        setConfigurableLayersByPlugin((prev) => {
          if (!prev.has(activePluginId)) return prev;
          const next = new Map(prev);
          next.delete(activePluginId);
          return next;
        });
        setLayerView({ viewKey, schema: null, entriesByKey: {}, externalPluginValues: {} });
        setLayerLoading(false);
      }
    })();

    return () => controller.abort();
  }, [activeLayerKey, activePluginId, activeSourceId, activePluginName, activePlatform, apiClient, contextQuery, locale, profileId]);

  // Probe authoritative configurableLayers for any unprobed plugins when Add Layer picker opens
  const configurableLayersByPluginRef = useRef(configurableLayersByPlugin);
  configurableLayersByPluginRef.current = configurableLayersByPlugin;

  useEffect(() => {
    if (!addLayerOpen) return;
    const unprobed = pluginSummaries.filter(
      (s) => !configurableLayersByPluginRef.current.has(s.item.pluginId),
    );
    if (unprobed.length === 0) {
      setAddLayerUnverifiedPlugins([]);
      setDegradedCommonPluginIds(new Set());
      setAddLayerLoading(false);
      return;
    }

    const controller = new AbortController();
    setAddLayerLoading(true);
    setAddLayerUnverifiedPlugins([]);
    setDegradedCommonPluginIds(new Set());
    void (async () => {
      const updates = new Map<string, readonly ConfigProfileLayer[]>();
      const unverifiedIds = new Set<string>();
      const degradedCommonIds = new Set<string>();
      let nextIndex = 0;
      const workerCount = Math.min(4, unprobed.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!controller.signal.aborted) {
            const idx = nextIndex++;
            if (idx >= unprobed.length) return;
            const summary = unprobed[idx]!;
            try {
              const res = await apiClient.getPluginConfig(
                summary.item.sourceId,
                summary.item.name,
                contextQuery,
                locale,
                undefined,
                controller.signal,
              );
              const gData =
                res.get.result.status === 'success'
                  ? ((res.get.result.data ?? null) as ConfigGetData | null)
                  : null;
              const sData =
                res.schema.result.status === 'success'
                  ? ((res.schema.result.data ?? null) as ConfigSchemaData | null)
                  : null;
              const authLayers = Array.isArray(gData?.configurableLayers)
                ? gData.configurableLayers
                : Array.isArray(sData?.configurableLayers)
                  ? sData.configurableLayers
                  : null;
              if (authLayers !== null) {
                updates.set(summary.item.pluginId, [...authLayers]);
              } else {
                // Do not cache degraded or failed probes so reopening / retrying probes cleanly.
                const commonConfirmed =
                  res.schema.result.status === 'success'
                  && res.get.result.status === 'success'
                  && Boolean(sData?.fields && Object.values(sData.fields).some((f) => !f.platformOnly));
                if (commonConfirmed) {
                  degradedCommonIds.add(summary.item.pluginId);
                }
                if (
                  res.schema.result.status !== 'success'
                  || res.get.result.status !== 'success'
                  || summary.kind !== 'command'
                ) {
                  unverifiedIds.add(summary.item.pluginId);
                }
              }
            } catch {
              unverifiedIds.add(summary.item.pluginId);
            }
          }
        }),
      );
      if (!mountedRef.current || controller.signal.aborted) return;
      if (updates.size > 0) {
        setConfigurableLayersByPlugin((prev) => {
          const next = new Map(prev);
          for (const [pid, layers] of updates.entries()) {
            next.set(pid, layers);
          }
          return next;
        });
      }
      setDegradedCommonPluginIds(degradedCommonIds);
      setAddLayerUnverifiedPlugins(
        unprobed.filter((s) => unverifiedIds.has(s.item.pluginId)).map((s) => s.displayName),
      );
      setAddLayerLoading(false);
    })();

    return () => controller.abort();
  }, [addLayerOpen, addLayerProbeNonce, pluginSummaries, apiClient, contextQuery, locale]);

  const unserializableSetFields = useMemo(
    () => findUnserializableSetFields(draftDoc),
    [draftDoc],
  );

  const unresolvedRedactedKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const item of unresolvedRedacted) {
      set.add(makeRedactedFieldKey(item.pluginId, item.layer, item.fieldKey));
    }
    return set;
  }, [unresolvedRedacted]);

  const changeCount = useMemo(
    () => countDraftChanges(baselineDoc, draftDoc),
    [baselineDoc, draftDoc],
  );
  const isDirty = invalidJson
    || changeCount > 0
    || unserializableSetFields.length > 0
    || Object.keys(kvDraftRows).length > 0
    || Object.keys(kvFieldErrors).length > 0;

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  // Debounced cross-plugin joint validation via /api/profiles/:id/validate
  useEffect(() => {
    if (changeCount === 0 || unresolvedRedacted.length > 0 || unserializableSetFields.length > 0) {
      setValidateDiagnostics([]);
      return;
    }
    const controller = new AbortController();
    const mySeq = ++validateSeqRef.current;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const normalized = normalizeProfileDocument(draftDocRef.current);
          const res = await apiClient.validateProfile(
            profileId,
            { ...contextQuery, document: normalized },
            controller.signal,
          );
          if (!mountedRef.current || controller.signal.aborted || mySeq !== validateSeqRef.current) {
            return;
          }
          if (res.result.status !== 'success') {
            setValidateDiagnostics(res.result.diagnostics ?? []);
          } else {
            setValidateDiagnostics([]);
          }
        } catch {
          // Validation failure will be re-checked explicitly on save
        }
      })();
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    draftDoc,
    changeCount,
    unresolvedRedacted.length,
    unserializableSetFields.length,
    apiClient,
    contextQuery,
    profileId,
  ]);

  const isLayerViewReady = !layerLoading && layerView.viewKey === viewKey;
  const fields = isLayerViewReady ? (layerView.schema?.fields ?? EMPTY_FIELDS) : EMPTY_FIELDS;
  const presentation = isLayerViewReady ? layerView.schema?.presentation : undefined;
  const activePatch = activePluginId ? getLayerPatch(draftDoc, activePluginId, activeLayer) : undefined;

  // Build effective local values map for the active layer (combining offline set values + offline effective fallback)
  const localValues = useMemo(() => {
    const map: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(fields)) {
      if (field.sensitive) continue;
      const mode = getFieldModeInPatch(activePatch, key);
      if (mode === 'set') {
        map[key] = activePatch?.set?.[key];
      } else if (mode === 'excluded') {
        const entry = layerView.entriesByKey[key];
        if (entry && entry.effectiveValue !== undefined && entry.effectiveValue !== null) {
          map[key] = entry.effectiveValue;
        }
      }
    }
    return map;
  }, [fields, activePatch, layerView.entriesByKey]);

  const suggestions = useConfigSuggestions(isLayerViewReady && activePluginId ? {
    apiClient, context: contextQuery, pluginId: activePluginId, platform: activePlatform,
    fields, values: localValues, profile: draftDoc,
  } : null);
  const jsonValues = {
    ...activePatch?.set,
    ...Object.fromEntries((activePatch?.unset ?? []).map(k => [k, null])),
  };

  function editJson(changes: JsonChange[]) {
    if (!activePluginId || saving) return;
    for (const { field, value } of changes) {
      clearKvDraftForPrefix(kvRoot(field));
      if (value == null) handleSetFieldMode(field, value === null ? 'unset' : 'excluded');
      else handleChangeFieldValue(field, value);
    }
  }

  const setModeKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const key of Object.keys(activePatch?.set ?? {})) {
      keys.add(key);
    }
    return keys;
  }, [activePatch]);

  const activeLayerPrefix = activePluginId ? `${activePluginId}\0${activeLayer}\0` : null;

  const handleKvDraftRowsChange = useCallback(
    (kvScopePath: KvScopePath, rows: KvRowItem[] | null) => {
      if (!activePluginId) return;
      const scopedKey = makeScopedKvKey(activePluginId, activeLayer, kvScopePath);
      setKvDraftRows((prev) => {
        if (rows === null) {
          if (!Object.hasOwn(prev, scopedKey)) return prev;
          const next = { ...prev };
          delete next[scopedKey];
          return next;
        }
        if (prev[scopedKey] === rows) return prev;
        return { ...prev, [scopedKey]: rows };
      });
    },
    [activePluginId, activeLayer],
  );

  const handleKvErrorChange = useCallback(
    (kvScopePath: KvScopePath, error: KvFieldErrorKind | null) => {
      if (!activePluginId) return;
      const scopedKey = makeScopedKvKey(activePluginId, activeLayer, kvScopePath);
      setKvFieldErrors((prev) => {
        if (error === null) {
          if (!Object.hasOwn(prev, scopedKey)) return prev;
          const next = { ...prev };
          delete next[scopedKey];
          return next;
        }
        if (prev[scopedKey] === error) return prev;
        return { ...prev, [scopedKey]: error };
      });
    },
    [activePluginId, activeLayer],
  );

  const clearKvDraftForPrefix = useCallback(
    (prefix: KvScopePath) => {
      if (!activePluginId) return;
      const scopedPrefix = makeScopedKvKey(activePluginId, activeLayer, prefix);
      setKvDraftRows((prev) => clearRecordPrefix(prev, scopedPrefix));
      setKvFieldErrors((prev) => clearRecordPrefix(prev, scopedPrefix));
    },
    [activePluginId, activeLayer],
  );

  const kvDraftStore = useMemo<KvDraftStore>(
    () => ({
      rowIdentity,
      getDraftRows: (kvScopePath: KvScopePath) =>
        activePluginId ? kvDraftRows[makeScopedKvKey(activePluginId, activeLayer, kvScopePath)] : undefined,
      setDraftRows: handleKvDraftRowsChange,
      setFieldError: handleKvErrorChange,
      clearPrefix: clearKvDraftForPrefix,
    }),
    [
      rowIdentity,
      activePluginId,
      activeLayer,
      kvDraftRows,
      handleKvDraftRowsChange,
      handleKvErrorChange,
      clearKvDraftForPrefix,
    ],
  );

  const activeKvPaths = useMemo(
    () =>
      isLayerViewReady && layerView.schema
        ? collectActiveKvPaths(fields, localValues, isCommonLayer, rowIdentity)
        : null,
    [isLayerViewReady, layerView.schema, fields, localValues, isCommonLayer, rowIdentity],
  );

  const activeLayerRawKvErrors = useMemo(() => {
    if (!activeLayerPrefix) return {};
    const out: Record<string, KvFieldErrorKind> = {};
    for (const [scopedKey, kind] of Object.entries(kvFieldErrors)) {
      if (scopedKey.startsWith(activeLayerPrefix)) {
        out[scopedKey.slice(activeLayerPrefix.length)] = kind;
      }
    }
    return out;
  }, [kvFieldErrors, activeLayerPrefix]);

  const activeKvFieldErrors = useMemo(
    () => (activeKvPaths ? pruneRecordToActivePaths(activeLayerRawKvErrors, activeKvPaths) : activeLayerRawKvErrors),
    [activeLayerRawKvErrors, activeKvPaths],
  );

  // Cascade prune stale nested KV drafts & errors for the active layer whenever its draft changes
  useEffect(() => {
    if (!activeLayerPrefix || !activeKvPaths) return;
    setKvDraftRows((prev) => pruneScopedLayerRecords(prev, activeLayerPrefix, activeKvPaths));
    setKvFieldErrors((prev) => pruneScopedLayerRecords(prev, activeLayerPrefix, activeKvPaths));
  }, [activeLayerPrefix, activeKvPaths]);

  const localValidationErrors = useMemo(() => {
    const base = isLayerViewReady
      ? validateDraftFields(fields, localValues, setModeKeys, {}, isCommonLayer, cm)
      : { byPath: {} as Record<string, string> };
    const merged: Record<string, string> = { ...base.byPath };
    for (const [scope, kind] of Object.entries(activeKvFieldErrors)) {
      const path = activeKvPaths?.get(scope) ?? scope;
      merged[path] = kind === 'duplicateKey' ? cm.errDuplicateKvKey : cm.errBlankKvKey;
    }
    for (const coord of unserializableSetFields) {
      if (coord.pluginId === activePluginId && coord.layer === activeLayer) {
        merged[coord.fieldKey] = pm.editorErrSetValueRequired;
      }
    }
    return merged;
  }, [
    isLayerViewReady,
    fields,
    localValues,
    setModeKeys,
    isCommonLayer,
    cm,
    activeKvFieldErrors,
    activeKvPaths,
    unserializableSetFields,
    activePluginId,
    activeLayer,
    pm.editorErrSetValueRequired,
  ]);

  // Collect local validation errors across ALL OTHER included layers (KV drafts + unserializable Set + cached schemas)
  const otherLayerLocalErrors = useMemo(() => {
    const items: Array<{ layerKey: string; pluginId: string; layer: ConfigProfileLayer; message: string }> = [];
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
        message: `${coord.fieldKey}: ${pm.editorErrSetValueRequired}`,
      });
    }

    for (const layerKey of includedLayers) {
      if (layerKey === activeLayerKey) continue;
      const cachedSchema = schemasByLayerKey.get(layerKey);
      if (!cachedSchema?.fields) continue;
      const { pluginId, layer } = parseLayerKey(layerKey);
      const patch = getLayerPatch(draftDoc, pluginId, layer);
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
  }, [
    includedLayers,
    activeLayerKey,
    kvFieldErrors,
    unserializableSetFields,
    schemasByLayerKey,
    draftDoc,
    cm,
    pm.editorErrSetValueRequired,
  ]);

  const validationErrors = useMemo(() => {
    const merged: Record<string, string> = { ...localValidationErrors };
    for (const diag of validateDiagnostics) {
      if (diag.subject?.pluginId === activePluginId && diag.subject?.field) {
        merged[diag.subject.field] = formatProfileDiagnosticMessage(diag, locale, pluginDisplayNames);
      }
    }
    return merged;
  }, [localValidationErrors, validateDiagnostics, activePluginId, locale, pluginDisplayNames]);

  const { sections, showTabs } = useMemo(
    () => deriveConfigSections(fields, presentation, cm.sectionGeneral),
    [fields, presentation, cm.sectionGeneral],
  );

  const activeSection = useMemo(
    () => sections.find((s) => s.id === activeSectionId) ?? sections[0] ?? null,
    [sections, activeSectionId],
  );

  // Rail grouping by plugin
  const railGroups = useMemo(() => {
    const map = new Map<string, Array<{ layer: ConfigProfileLayer; key: string }>>();
    for (const key of includedLayers) {
      const { pluginId, layer } = parseLayerKey(key);
      let list = map.get(pluginId);
      if (!list) {
        list = [];
        map.set(pluginId, list);
      }
      if (!list.some((item) => item.key === key)) {
        list.push({ layer, key });
      }
    }
    return Array.from(map.entries()).map(([pluginId, layers]) => ({
      pluginId,
      displayName: pluginDisplayNames.get(pluginId) ?? pluginId,
      layers,
    }));
  }, [includedLayers, pluginDisplayNames]);

  // Candidate layers not yet added to the rail (strictly confirmed layers; never fall back to global platforms)
  const addableLayers = useMemo(() => {
    const includedSet = new Set(includedLayers);
    const items: Array<{ pluginId: string; displayName: string; layer: ConfigProfileLayer; key: string }> = [];
    for (const summary of pluginSummaries) {
      const authLayers = configurableLayersByPlugin.get(summary.item.pluginId);
      const layers: readonly ConfigProfileLayer[] =
        authLayers !== undefined
          ? authLayers
          : degradedCommonPluginIds.has(summary.item.pluginId)
            ? ['common']
            : [];
      for (const layer of layers) {
        const key = makeLayerKey(summary.item.pluginId, layer);
        if (!includedSet.has(key)) {
          items.push({
            pluginId: summary.item.pluginId,
            displayName: summary.displayName,
            layer,
            key,
          });
        }
      }
    }
    return items;
  }, [includedLayers, pluginSummaries, configurableLayersByPlugin, degradedCommonPluginIds]);

  const hasUnprobedPlugins = useMemo(
    () => pluginSummaries.some((s) => !configurableLayersByPlugin.has(s.item.pluginId)),
    [pluginSummaries, configurableLayersByPlugin],
  );
  const canOpenAddLayer = addableLayers.length > 0 || hasUnprobedPlugins;

  const activeAvailablePlatforms = useMemo<PlatformTarget[]>(() => {
    if (!activePluginId) return [];
    const authLayers = configurableLayersByPlugin.get(activePluginId);
    if (!authLayers) return [];
    return authLayers.filter((l): l is PlatformTarget => l !== 'common');
  }, [activePluginId, configurableLayersByPlugin]);

  function resolveRedactedField(pluginId: string, layer: ConfigProfileLayer, fieldKey: string): void {
    const key = makeRedactedFieldKey(pluginId, layer, fieldKey);
    setUnresolvedRedacted((prev) =>
      prev.some((item) => makeRedactedFieldKey(item.pluginId, item.layer, item.fieldKey) === key)
        ? prev.filter((item) => makeRedactedFieldKey(item.pluginId, item.layer, item.fieldKey) !== key)
        : prev,
    );
  }

  function handleSetFieldMode(fieldKey: string, mode: OfflineFieldMode): void {
    if (!activePluginId || saving) return;
    const field = fields[fieldKey];
    if (field?.sensitive) return;
    if (!field && mode === 'set') return;
    const sourceIdentity = resolvePluginSourceIdentity(activePluginId, sources, draftDoc);
    let valueToSet: unknown = undefined;
    if (mode === 'set' && field) {
      const existing = activePatch?.set?.[fieldKey];
      const isStillRedacted = unresolvedRedactedKeySet.has(
        makeRedactedFieldKey(activePluginId, activeLayer, fieldKey),
      );
      if (existing !== undefined && !isStillRedacted) {
        valueToSet = existing;
      } else {
        const entry = layerView.entriesByKey[fieldKey];
        if (
          entry
          && entry.effectiveValue !== undefined
          && entry.effectiveValue !== null
          && entry.effectiveValue !== '[redacted]'
        ) {
          valueToSet = cloneValue(entry.effectiveValue);
        } else if (field.default !== undefined) {
          valueToSet = cloneValue(field.default);
        } else if (field.type === 'object' && field.properties) {
          valueToSet = createEmptyObjectFromSchema(field);
        } else if (field.type === 'object' && field.additionalProperties) {
          valueToSet = {};
        } else if (field.type === 'array' || field.type === 'set') {
          valueToSet = [];
        } else if (field.type === 'boolean') {
          valueToSet = false;
        } else {
          valueToSet = '';
        }
      }
    } else {
      clearKvDraftForPrefix(kvRoot(fieldKey));
      resolveRedactedField(activePluginId, activeLayer, fieldKey);
    }
    setDraftDoc((prev) =>
      updateDraftField(prev, activePluginId, activeLayer, fieldKey, mode, valueToSet, sourceIdentity),
    );
    setJustSavedReceipt(null);
    setSaveError(null);
  }

  function handleChangeFieldValue(fieldKey: string, nextVal: unknown): void {
    if (!activePluginId || saving) return;
    const field = fields[fieldKey];
    const normalizedVal =
      field?.type === 'object' && field.additionalProperties && nextVal === undefined
        ? {}
        : nextVal;
    const sourceIdentity = resolvePluginSourceIdentity(activePluginId, sources, draftDoc);
    resolveRedactedField(activePluginId, activeLayer, fieldKey);
    setDraftDoc((prev) =>
      updateDraftField(prev, activePluginId, activeLayer, fieldKey, 'set', normalizedVal, sourceIdentity),
    );
    setJustSavedReceipt(null);
    setSaveError(null);
  }

  function handleRemoveLayer(layerKey: string): void {
    if (saving) return;
    const { pluginId, layer } = parseLayerKey(layerKey);
    const layerPrefix = `${pluginId}\0${layer}\0`;
    setDraftDoc((prev) => removeLayerFromDraft(prev, pluginId, layer));
    setUnresolvedRedacted((prev) =>
      prev.filter((item) => !(item.pluginId === pluginId && item.layer === layer)),
    );
    setKvDraftRows((prev) => {
      let changed = false;
      const next: Record<string, KvRowItem[]> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(layerPrefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    setKvFieldErrors((prev) => {
      let changed = false;
      const next: Record<string, KvFieldErrorKind> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(layerPrefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    setIncludedLayers((prev) => {
      const next = prev.filter((k) => k !== layerKey);
      if (activeLayerKey === layerKey) {
        setActiveLayerKey(next[0] ?? null);
      }
      return next;
    });
    setJustSavedReceipt(null);
    setSaveError(null);
  }

  function handleAddLayer(layerKey: string): void {
    if (saving) return;
    setIncludedLayers((prev) => (prev.includes(layerKey) ? prev : [...prev, layerKey]));
    setActiveLayerKey(layerKey);
    setAddLayerOpen(false);
    setJustSavedReceipt(null);
  }

  function handleDiscard(): void {
    if (saving) return;
    resetJson(n => n + 1);
    setDraftDoc(cloneValue(baselineDoc));
    setUnresolvedRedacted([...baselineRedacted]);
    const keys = extractIncludedLayerKeys(baselineDoc);
    setIncludedLayers(keys);
    setActiveLayerKey(keys[0] ?? null);
    setValidateDiagnostics([]);
    setSaveError(null);
    setKvDraftRows({});
    setKvFieldErrors({});
  }

  function requestBack(): void {
    if (saving) return;
    if (isDirty) {
      setLeaveConfirmOpen(true);
      return;
    }
    onBack();
  }

  async function handleSave(): Promise<void> {
    if (saving) return;
    if (invalidJson || unresolvedRedacted.length > 0 || totalLocalErrorCount > 0 || unserializableSetFields.length > 0) {
      return;
    }
    setSaveError(null);
    if (findUnserializableSetFields(draftDoc).length > 0) {
      setSaveError(pm.editorErrSetValueRequired);
      return;
    }
    const normalized = normalizeProfileDocument(draftDoc);
    if (findUnserializableSetFields(normalized).length > 0) {
      setSaveError(pm.editorErrSetValueRequired);
      return;
    }
    setSaving(true);
    try {
      const valRes = await apiClient.validateProfile(profileId, {
        ...contextQuery,
        document: normalized,
      });
      if (!mountedRef.current) return;
      if (valRes.result.status !== 'success') {
        setValidateDiagnostics(valRes.result.diagnostics ?? []);
        return;
      }

      const editRes = await apiClient.editProfile(profileId, {
        ...contextQuery,
        document: normalized,
      });
      if (!mountedRef.current) return;
      if (editRes.result.status !== 'success') {
        setValidateDiagnostics(editRes.result.diagnostics ?? []);
        const firstDiag = editRes.result.diagnostics?.[0];
        setSaveError(
          firstDiag
            ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
            : gm.errRequestFailed,
        );
        return;
      }

      const savedDoc = editRes.result.data.document ?? normalized;
      setBaselineDoc(cloneValue(savedDoc));
      setDraftDoc(cloneValue(savedDoc));
      setBaselineRedacted([]);
      setUnresolvedRedacted([]);
      setKvDraftRows({});
      setKvFieldErrors({});
      setValidateDiagnostics([]);
      setJustSavedReceipt({ profileName: savedDoc.name });
      await onSaved(savedDoc);
      showToast(`${pm.editorSavedReceiptPrefix}${savedDoc.name}${pm.editorSavedReceiptSuffix}`);
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setSaveError(code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed);
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  function renderOfflineFieldRow(key: string): ReactElement | null {
    const field = fields[key];
    if (!field) return null;
    const label = field.title ?? key;

    if (field.sensitive) {
      return (
        <div key={key} className={styles.offlineFieldRow}>
          <div className={styles.offlineFieldTop}>
            <div className={styles.offlineFieldTitleLine}>
              <span className={styles.offlineFieldTitle}>{label}</span>
            </div>
          </div>
          <div className={`${styles.fieldStateCopy} ${styles.fieldStateCopyLocked}`}>
            <Icon name="lock" size="xs" />
            <span>{pm.editorSensitiveLockedCopy}</span>
          </div>
        </div>
      );
    }

    if (isCommonLayer && field.platformOnly) {
      return (
        <div key={key} className={styles.offlineFieldRow}>
          <div className={styles.offlineFieldTop}>
            <div className={styles.offlineFieldTitleLine}>
              <span className={styles.offlineFieldTitle}>{label}</span>
            </div>
          </div>
          <div className={styles.fieldStateCopy}>{pm.editorPlatformOnlyCopy}</div>
        </div>
      );
    }

    const mode = getFieldModeInPatch(activePatch, key);
    const entry = layerView.entriesByKey[key];
    const isRedacted = Boolean(
      activePluginId
      && unresolvedRedactedKeySet.has(makeRedactedFieldKey(activePluginId, activeLayer, key)),
    );
    const effectiveControlValue =
      isRedacted && localValues[key] === '[redacted]' ? undefined : localValues[key];
    const isCollectionField =
      (field.type === 'array' && field.items?.type === 'object')
      || (field.type === 'object' && Boolean(field.properties));

    const modeSelector = (
      <div
        className="segmented"
        role="group"
        aria-label={`${label}${pm.editorModeAriaSuffix}`}
      >
        <button
          type="button"
          className="seg-btn"
          disabled={saving}
          aria-pressed={mode === 'set'}
          onClick={() => handleSetFieldMode(key, 'set')}
        >
          {pm.editorModeSet}
        </button>
        <button
          type="button"
          className={`seg-btn ${styles.segAmber}`}
          disabled={saving}
          aria-pressed={mode === 'unset'}
          onClick={() => handleSetFieldMode(key, 'unset')}
        >
          {pm.editorModeUnset}
        </button>
        <button
          type="button"
          className="seg-btn"
          disabled={saving}
          aria-pressed={mode === 'excluded'}
          onClick={() => handleSetFieldMode(key, 'excluded')}
        >
          {pm.editorModeExcluded}
        </button>
      </div>
    );

    let bodyNode: ReactElement;
    if (mode === 'excluded') {
      bodyNode = <div className={styles.fieldStateCopy}>{pm.editorExcludedCopy}</div>;
    } else if (mode === 'unset') {
      const fallbackProj = entry?.fallback
        ? formatUnsetProjection(
            {
              validity: entry.fallback.state ?? 'missing',
              sourceLayer:
                entry.fallback.sourceLayer === 'common'
                  ? 'common'
                  : entry.fallback.sourceLayer === 'default'
                    ? 'default'
                    : 'missing',
              value: entry.fallback.effectiveValue,
              issues: (entry.fallback.issues ?? []).map((iss) => ({
                type: 'invalid-config' as const,
                code: iss.code,
                key,
                message: iss.message ?? '',
              })),
            },
            locale,
          )
        : null;
      bodyNode = (
        <div className={`${styles.fieldStateCopy} ${styles.fieldStateCopyWarn}`}>
          <div>{pm.editorUnsetCopy}</div>
          {fallbackProj ? <div>{fallbackProj.text}</div> : null}
        </div>
      );
    } else if (isCollectionField && activeSection?.kind === 'collection' && activeSection.primaryFieldKey === key) {
      bodyNode = (
        <CollectionSection
          fieldKey={key}
          field={field}
          entry={entry}
          value={effectiveControlValue}
          isDirty={false}
          canRestore={false}
          isCommonLayer={isCommonLayer}
          presentation={presentation}
          locale={locale}
          validationErrors={validationErrors}
          localValues={localValues}
          externalPluginValues={layerView.externalPluginValues}
          availablePlatforms={activeAvailablePlatforms}
          hideHeader
          onSwitchPlatform={(target) => {
            if (!activePluginId) return;
            const targetKey = makeLayerKey(activePluginId, target);
            handleAddLayer(targetKey);
          }}
          onChange={(nextVal) => handleChangeFieldValue(key, nextVal)}
          onRestore={() => handleSetFieldMode(key, 'unset')}
        />
      );
    } else {
      bodyNode = (
        <ConfigTopLevelFieldControl
          fieldKey={key}
          field={field}
          value={effectiveControlValue}
          isCommonLayer={isCommonLayer}
          locale={locale}
          validationErrors={validationErrors}
          localValues={localValues}
          externalPluginValues={layerView.externalPluginValues}
          availablePlatforms={activeAvailablePlatforms}
          hideTitleRow
          onSwitchPlatform={(target) => {
            if (!activePluginId) return;
            const targetKey = makeLayerKey(activePluginId, target);
            handleAddLayer(targetKey);
          }}
          onChange={(nextVal) => handleChangeFieldValue(key, nextVal)}
        />
      );
    }

    return (
      <div key={key} className={styles.offlineFieldRow}>
        <div className={styles.offlineFieldTop}>
          <div className={styles.offlineFieldTitleLine}>
            <span className={styles.offlineFieldTitle}>{label}</span>
          </div>
          {modeSelector}
        </div>
        {field.description ? <p className={styles.offlineFieldDesc}>{field.description}</p> : null}
        {isRedacted ? (
          <div className={`${styles.fieldStateCopy} ${styles.fieldStateCopyWarn}`} role="alert">
            {pm.editorRedactedFieldNotice}
          </div>
        ) : null}
        {bodyNode}
      </div>
    );
  }

  function renderUnknownPatchFieldRow(key: string): ReactElement {
    const mode = getFieldModeInPatch(activePatch, key);
    const isRedacted = Boolean(
      activePluginId
      && unresolvedRedactedKeySet.has(makeRedactedFieldKey(activePluginId, activeLayer, key)),
    );
    return (
      <div key={`unknown:${key}`} className={styles.offlineFieldRow}>
        <div className={styles.offlineFieldTop}>
          <div className={styles.offlineFieldTitleLine}>
            <span className={styles.offlineFieldTitle}>{key}</span>
          </div>
          <div className="segmented" role="group" aria-label={`${key}${pm.editorModeAriaSuffix}`}>
            <button
              type="button"
              className={`seg-btn ${styles.segAmber}`}
              disabled={saving}
              aria-pressed={mode === 'unset'}
              onClick={() => handleSetFieldMode(key, 'unset')}
            >
              {pm.editorModeUnset}
            </button>
            <button
              type="button"
              className="seg-btn"
              disabled={saving}
              aria-pressed={mode === 'excluded'}
              onClick={() => handleSetFieldMode(key, 'excluded')}
            >
              {pm.editorModeExcluded}
            </button>
          </div>
        </div>
        <div className={`${styles.fieldStateCopy} ${styles.fieldStateCopyWarn}`} role="alert">
          {isRedacted ? pm.editorRedactedFieldNotice : pm.editorUnknownFieldNotice}
        </div>
      </div>
    );
  }

  const unknownPatchKeys = useMemo(() => {
    if (!activePatch) return [];
    const known = new Set(Object.keys(fields));
    const keys = new Set<string>([
      ...Object.keys(activePatch.set ?? {}),
      ...(activePatch.unset ?? []),
    ]);
    return Array.from(keys).filter((k) => !known.has(k));
  }, [activePatch, fields]);

  const totalLocalErrorCount = Object.keys(localValidationErrors).length + otherLayerLocalErrors.length;
  const totalErrorCount =
    validateDiagnostics.length + totalLocalErrorCount + unresolvedRedacted.length;
  const totalManagedCount = countDocumentManagedFields(draftDoc);
  const canSave =
    isDirty && !invalidJson
    && validateDiagnostics.length === 0
    && totalLocalErrorCount === 0
    && unserializableSetFields.length === 0
    && unresolvedRedacted.length === 0
    && !saving
    && Boolean(draftDoc.name.trim());
  const nonSensitiveFieldCount = Object.values(fields).filter(
    (f) => !f.sensitive && !(isCommonLayer && f.platformOnly),
  ).length;
  const activeManagedCount = countPatchFields(activePatch);

  return (
    <section className={styles.innerWide} aria-label={draftDoc.name || baselineDoc.name}>
      <nav className={styles.breadcrumb} aria-label={pm.pageTitle}>
        <button
          type="button"
          className={styles.backBtn}
          disabled={saving}
          onClick={requestBack}
        >
          <Icon name="arrowLeft" size="xs" />
          <span>{pm.editorBackBtn}</span>
        </button>
        <span className={styles.crumbSep} aria-hidden="true">/</span>
        <span>{pm.pageTitle}</span>
        <span className={styles.crumbSep} aria-hidden="true">/</span>
        <span className={styles.crumbCurrent}>
          {pm.editorBreadcrumbPrefix}
          {draftDoc.name.trim() || baselineDoc.name}
          {pm.editorBreadcrumbSuffix}
        </span>
      </nav>

      <header className={styles.editorHeader}>
        <div className={styles.editorTitleBlock}>
          <div className={styles.editorTitleLine}>
            <h1 className={styles.title}>{draftDoc.name.trim() || baselineDoc.name}</h1>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={saving}
              onClick={() => setEditingMeta((prev) => !prev)}
            >
              <Icon name="edit" size="xs" />
              <span>{editingMeta ? pm.editorToggleMetaHide : pm.editorToggleMetaEdit}</span>
            </button>
          </div>
          <p className={styles.editorIsolationNote}>
            <Icon name="shield" size="xs" />
            <span>{pm.editorIsolationNote}</span>
          </p>
        </div>

        <div className={styles.headActions}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canSave}
            onClick={() => void handleSave()}
          >
            {saving ? pm.editorBtnSaving : pm.editorBtnSave}
          </button>
        </div>
      </header>

      {editingMeta ? (
        <div className={styles.editorMetaEdit}>
          <div className="field">
            <label className="field-label" htmlFor="offline-profile-name">
              {pm.captureNameLabel}
            </label>
            <input
              id="offline-profile-name"
              className="input"
              type="text"
              disabled={saving}
              value={draftDoc.name}
              onChange={(e) => {
                if (saving) return;
                setDraftDoc((prev) => ({ ...prev, name: e.target.value }));
                setJustSavedReceipt(null);
              }}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="offline-profile-desc">
              {pm.captureDescLabel}
            </label>
            <input
              id="offline-profile-desc"
              className="input"
              type="text"
              disabled={saving}
              placeholder={pm.captureDescPlaceholder}
              value={draftDoc.description ?? ''}
              onChange={(e) => {
                if (saving) return;
                setDraftDoc((prev) => ({ ...prev, description: e.target.value }));
                setJustSavedReceipt(null);
              }}
            />
          </div>
        </div>
      ) : null}

      {unresolvedRedacted.length > 0 ? (
        <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>
                {formatProfileMessage(pm.editorRedactedBannerTitle, { n: unresolvedRedacted.length })}
              </span>
            </div>
            <p className={styles.receiptCopy}>{pm.editorRedactedBannerDesc}</p>
            <ul className={styles.diagList}>
              {unresolvedRedacted.map((item) => {
                const jumpKey = makeLayerKey(item.pluginId, item.layer);
                const pluginLabel = pluginDisplayNames.get(item.pluginId) ?? item.pluginId;
                return (
                  <li
                    key={makeRedactedFieldKey(item.pluginId, item.layer, item.fieldKey)}
                    className={styles.diagItem}
                  >
                    <span>
                      {pluginLabel} · {formatLayerLabel(item.layer, locale)} · {item.fieldKey}
                    </span>
                    {jumpKey !== activeLayerKey ? (
                      <button
                        type="button"
                        className="notice-action"
                        disabled={saving}
                        onClick={() => handleAddLayer(jumpKey)}
                      >
                        {pm.editorValidateJump}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      ) : null}

      {otherLayerLocalErrors.length > 0 ? (
        <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>
                {formatProfileMessage(pm.editorLocalErrorBannerTitle, {
                  n: otherLayerLocalErrors.length,
                })}
              </span>
            </div>
            <p className={styles.receiptCopy}>{pm.editorLocalErrorOtherLayer}</p>
            <ul className={styles.diagList}>
              {otherLayerLocalErrors.map((err, idx) => (
                <li key={`${err.layerKey}-${idx}`} className={styles.diagItem}>
                  <span>
                    {pluginDisplayNames.get(err.pluginId) ?? err.pluginId} ·{' '}
                    {formatLayerLabel(err.layer, locale)}：{err.message}
                  </span>
                  <button
                    type="button"
                    className="notice-action"
                    disabled={saving}
                    onClick={() => setActiveLayerKey(err.layerKey)}
                  >
                    {pm.editorValidateJump}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {validateDiagnostics.length > 0 || saveError ? (
        <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>{pm.editorValidateErrorTitle}</span>
            </div>
            {saveError && validateDiagnostics.length === 0 ? (
              <p className={styles.receiptCopy}>{saveError}</p>
            ) : null}
            {validateDiagnostics.length > 0 ? (
              <>
                <ul className={styles.diagList}>
                  {validateDiagnostics.map((d, idx) => {
                    const targetPlugin = d.subject?.pluginId;
                    const targetLayer = (d.subject?.target as ConfigProfileLayer | undefined) ?? 'common';
                    const jumpKey = targetPlugin ? makeLayerKey(targetPlugin, targetLayer) : null;
                    return (
                      <li key={`${d.code}-${idx}`} className={styles.diagItem}>
                        <span>{formatProfileDiagnosticMessage(d, locale, pluginDisplayNames)}</span>
                        {jumpKey && jumpKey !== activeLayerKey ? (
                          <button
                            type="button"
                            className="notice-action"
                            onClick={() => handleAddLayer(jumpKey)}
                          >
                            {pm.editorValidateJump}
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                <details className="quiet-disclosure">
                  <summary>
                    <Icon name="chevronRight" size="xs" className="chev" />
                    <span>{pm.techDetailsTitle}</span>
                  </summary>
                  <div className="disclosure-body">
                    <ul className={styles.diagList}>
                      {validateDiagnostics.map((d, idx) => (
                        <li key={`raw-${d.code}-${idx}`} className={styles.diagItem}>
                          <span>{d.message}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </details>
              </>
            ) : null}
          </div>
        </div>
      ) : justSavedReceipt ? (
        <div className={`${styles.receiptBar} ${styles.receiptOk}`} role="status">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="check" size="xs" />
              <span>
                {pm.editorSavedReceiptPrefix}
                {justSavedReceipt.profileName}
                {pm.editorSavedReceiptSuffix}
              </span>
            </div>
            <p className={styles.receiptCopy}>{pm.editorSavedReceiptDesc}</p>
          </div>
          <div className={styles.receiptActions}>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setJustSavedReceipt(null)}
            >
              {pm.close}
            </button>
          </div>
        </div>
      ) : null}

      <div className={styles.editorLayout}>
        <aside className={styles.scopeRail} aria-label={pm.editorRailTitle}>
          <div className={styles.scopeRailHead}>
            <span className={styles.scopeRailTitle}>{pm.editorRailTitle}</span>
            <span className={`${styles.diffLayerMeta} tabular`}>
              {totalManagedCount}
              {pm.editorRailItemsSuffix}
            </span>
          </div>

          <div className={styles.scopeRailList}>
            {railGroups.map((group) => (
              <div key={group.pluginId}>
                <div className={styles.railPluginLabel}>{group.displayName}</div>
                {group.layers.map(({ layer, key }) => {
                  const isActive = activeLayerKey === key;
                  const layerLabel = formatLayerLabel(layer, locale);
                  const managedInLayer = countPatchFields(getLayerPatch(draftDoc, group.pluginId, layer));
                  const hasDiag =
                    validateDiagnostics.some((d) => d.subject?.pluginId === group.pluginId)
                    || unresolvedRedacted.some((r) => r.pluginId === group.pluginId && r.layer === layer)
                    || otherLayerLocalErrors.some((e) => e.layerKey === key)
                    || (isActive && Object.keys(localValidationErrors).length > 0);
                  return (
                    <div
                      key={key}
                      className={`${styles.railLayerRow} ${isActive ? styles.railLayerRowActive : ''}`}
                    >
                      <button
                        type="button"
                        className={styles.railLayerBtn}
                        disabled={saving}
                        aria-current={isActive ? 'true' : undefined}
                        aria-label={`${group.displayName} · ${layerLabel}`}
                        title={layerLabel}
                        onClick={() => setActiveLayerKey(key)}
                      >
                        <span className={styles.railLayerLeft}>
                          {hasDiag ? (
                            <span className="status-dot status-dot-danger" aria-hidden="true" />
                          ) : null}
                          <span className={styles.railLayerName}>{layerLabel}</span>
                        </span>
                        <span className={`${styles.railLayerCount} tabular`}>{managedInLayer}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.railRemoveBtn}
                        disabled={saving}
                        aria-label={`${pm.editorRailRemoveLayer}: ${group.displayName} · ${layerLabel}`}
                        title={pm.editorRailRemoveLayer}
                        onClick={() => handleRemoveLayer(key)}
                      >
                        <Icon name="close" size="xs" />
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          <button
            type="button"
            className={`btn btn-soft ${styles.railAddBtn}`}
            disabled={saving || !canOpenAddLayer}
            onClick={() => setAddLayerOpen(true)}
          >
            <Icon name="plus" size="xs" />
            <span>{!canOpenAddLayer ? pm.editorRailAllAdded : pm.editorRailAddLayer}</span>
          </button>

          <div className={styles.railSensitiveNote}>
            <Icon name="lock" size="xs" />
            <span>{pm.editorRailSensitiveNote}</span>
          </div>
        </aside>

        <div className={styles.editorPane}>
          {!activeLayerKey || !activePluginId ? (
            <div className="empty-state">
              <h2 className="empty-title">{pm.editorEmptyLayersTitle}</h2>
              <p className="empty-desc">{pm.editorEmptyLayersDesc}</p>
              <button
                type="button"
                className="btn btn-soft"
                disabled={saving || !canOpenAddLayer}
                onClick={() => setAddLayerOpen(true)}
              >
                <Icon name="plus" size="xs" />
                <span>{pm.editorRailAddLayer}</span>
              </button>
            </div>
          ) : (
            <>
              <div className={styles.paneHead}>
                <div>
                  <h2 className={styles.paneTitle}>
                    {pluginDisplayNames.get(activePluginId) ?? activePluginId} ·{' '}
                    {formatLayerLabel(activeLayer, locale)}
                  </h2>
                  <p className={`${styles.paneMeta} tabular`}>
                    {formatProfileMessage(pm.editorPaneCount, {
                      total: nonSensitiveFieldCount,
                      managed: activeManagedCount,
                    })}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={saving}
                  onClick={() => handleRemoveLayer(activeLayerKey)}
                >
                  {pm.editorRailRemoveLayer}
                </button>
              </div>

              {layerLoading || !isLayerViewReady ? (
                <p className="modal-copy">{pm.editorLoadingLayer}</p>
              ) : (
                <ConfigJsonEditor key={viewKey + jsonRevision} profile locale={locale} disabled={saving}
                  current={{ id: activePlatform ?? 'all', title: formatLayerLabel(activeLayer, locale), fields, values: jsonValues }}
                  onEdit={editJson} onInvalid={setInvalidJson}>
                  {showTabs ? (
                    <div
                      className={configStyles.sectionTabs}
                      role="tablist"
                      aria-label={cm.breadcrumbConfigure}
                    >
                      {sections.map((section) => {
                        const selected = section.id === activeSection?.id;
                        const count = countSectionItems(section, fields, localValues, isCommonLayer);
                        return (
                          <button
                            key={section.id}
                            type="button"
                            role="tab"
                            aria-selected={selected}
                            className={configStyles.secTab}
                            onClick={() => setActiveSectionId(section.id)}
                          >
                            <span>{section.title}</span>
                            {count !== null ? (
                              <span className={configStyles.tabCount}>{count}</span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  <SuggestionsContext.Provider value={suggestions}>
                  <KvDraftContext.Provider value={kvDraftStore}>
                    <fieldset key={activeLayerKey} disabled={saving} className={configStyles.formFieldset}>
                      {activeSection ? (
                        <div role={showTabs ? 'tabpanel' : undefined}>
                          {activeSection.fieldKeys.map((key) => renderOfflineFieldRow(key))}
                        </div>
                      ) : null}
                      {unknownPatchKeys.length > 0 ? (
                        <div>{unknownPatchKeys.map((key) => renderUnknownPatchFieldRow(key))}</div>
                      ) : null}
                    </fieldset>
                  </KvDraftContext.Provider>
                  </SuggestionsContext.Provider>
                </ConfigJsonEditor>
              )}
            </>
          )}
        </div>
      </div>

      {isDirty ? (
        <div
          className={`${styles.dirtyBar} ${totalErrorCount > 0 ? styles.dirtyBarError : ''}`}
          role="region"
          aria-label={cm.dirtyRegionAria}
        >
          <span className={styles.dirtyText}>
            <span
              className={`status-dot ${totalErrorCount > 0 ? 'status-dot-danger' : 'status-dot-update'}`}
              aria-hidden="true"
            />
            <span className="tabular">
              {totalErrorCount > 0
                ? formatProfileMessage(pm.editorDirtyBarErrors, { n: totalErrorCount })
                : `${pm.editorDirtyBarPrefix}${changeCount}${pm.editorDirtyBarSuffix}`}
            </span>
          </span>
          <div className={styles.dirtyActions}>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={saving}
              onClick={handleDiscard}
            >
              {pm.editorBtnDiscard}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canSave}
              onClick={() => void handleSave()}
            >
              {saving ? pm.editorBtnSaving : pm.editorBtnSave}
            </button>
          </div>
        </div>
      ) : null}

      {/* Add Plugin/Layer Modal */}
      <ModalDialog
        open={addLayerOpen}
        title={pm.editorAddLayerTitle}
        closeLabel={pm.close}
        onClose={() => setAddLayerOpen(false)}
        footer={
          <button type="button" className="btn btn-quiet" onClick={() => setAddLayerOpen(false)}>
            {pm.close}
          </button>
        }
      >
        <p className="modal-copy">{pm.editorAddLayerDesc}</p>
        {addLayerLoading ? (
          <p className="modal-copy">{pm.editorAddLayerLoading}</p>
        ) : (
          <>
            {addLayerUnverifiedPlugins.length > 0 ? (
              <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="alert">
                <div className={styles.receiptBody}>
                  <div className={styles.receiptTitle}>
                    <Icon name="warning" size="xs" />
                    <span>{pm.editorAddLayerUnverifiedTitle}</span>
                  </div>
                  <p className={styles.receiptCopy}>
                    {formatProfileMessage(pm.editorAddLayerUnverifiedDesc, {
                      plugins: addLayerUnverifiedPlugins.join(locale === 'zh-CN' ? '、' : ', '),
                    })}
                  </p>
                </div>
                <div className={styles.receiptActions}>
                  <button
                    type="button"
                    className="btn btn-soft"
                    onClick={() => setAddLayerProbeNonce((n) => n + 1)}
                  >
                    {pm.retryLoad}
                  </button>
                </div>
              </div>
            ) : null}
            {addableLayers.length === 0 ? (
              addLayerUnverifiedPlugins.length === 0 ? (
                <p className="modal-copy">{pm.editorAddLayerEmpty}</p>
              ) : null
            ) : (
              <div className={styles.pickList}>
                {addableLayers.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className={styles.pickItem}
                    disabled={saving}
                    onClick={() => handleAddLayer(item.key)}
                  >
                    <span className={styles.pickItemTitle}>
                      {item.displayName} · {formatLayerLabel(item.layer, locale)}
                    </span>
                    <span className={styles.pickItemAction}>{pm.editorAddLayerBtn}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </ModalDialog>

      {/* Leave Unsaved Confirmation Modal */}
      <ModalDialog
        open={leaveConfirmOpen}
        title={pm.editorLeaveTitle}
        closeLabel={pm.close}
        onClose={() => setLeaveConfirmOpen(false)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setLeaveConfirmOpen(false)}
            >
              {pm.editorLeaveStay}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                setLeaveConfirmOpen(false);
                onDirtyChange?.(false);
                onBack();
              }}
            >
              {pm.editorLeaveDiscard}
            </button>
          </>
        }
      >
        <p className="modal-copy">{pm.editorLeaveDesc}</p>
      </ModalDialog>
    </section>
  );
}
