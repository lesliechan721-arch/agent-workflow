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
  SuggestionsModalTarget,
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
import { SuggestionsModal } from '../config/SuggestionsModal.tsx';
import {
  countDocumentManagedFields,
  countDraftChanges,
  countPatchFields,
  extractIncludedLayerKeys,
  formatLayerLabel,
  formatUnsetProjection,
  getFieldModeInPatch,
  getLayerPatch,
  makeLayerKey,
  normalizeProfileDocument,
  parseLayerKey,
  removeLayerFromDraft,
  resolvePluginSourceIdentity,
  splitPluginId,
  updateDraftField,
  type OfflineFieldMode,
} from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

const EMPTY_FIELDS: Record<string, ConfigSchemaField> = {};

interface LoadedLayerView {
  schema: ConfigSchemaData | null;
  entriesByKey: Record<string, ConfigFieldEntry>;
  externalPluginValues: Record<string, Record<string, unknown>>;
}

export interface ProfileEditorViewProps {
  profileId: string;
  initialDocument: ConfigProfileDocumentDto;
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
  activeContext,
  locale,
  apiClient,
  targets,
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
  const [includedLayers, setIncludedLayers] = useState<string[]>(() =>
    extractIncludedLayerKeys(initialDocument),
  );
  const [activeLayerKey, setActiveLayerKey] = useState<string | null>(
    () => extractIncludedLayerKeys(initialDocument)[0] ?? null,
  );
  const [activeSectionId, setActiveSectionId] = useState<string>('');
  const [editingMeta, setEditingMeta] = useState(false);
  const [addLayerOpen, setAddLayerOpen] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [justSavedReceipt, setJustSavedReceipt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [layerLoading, setLayerLoading] = useState(false);
  const [layerView, setLayerView] = useState<LoadedLayerView>({
    schema: null,
    entriesByKey: {},
    externalPluginValues: {},
  });
  const [validateDiagnostics, setValidateDiagnostics] = useState<Diagnostic[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [suggestionsTarget, setSuggestionsTarget] = useState<SuggestionsModalTarget | null>(null);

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
    setDraftDoc(cloneValue(baselineDoc));
    const keys = extractIncludedLayerKeys(baselineDoc);
    setIncludedLayers(keys);
    setActiveLayerKey(keys[0] ?? null);
    setValidateDiagnostics([]);
    setSaveError(null);
    setKvDraftRows({});
    setKvFieldErrors({});
  }, [resetSignal, baselineDoc]);

  const pluginDisplayNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of pluginSummaries) {
      map.set(s.item.pluginId, s.displayName);
    }
    return map;
  }, [pluginSummaries]);

  const availablePlatforms = useMemo<PlatformTarget[]>(() => {
    const selected = targets.filter((t) => t.selected).map((t) => t.id);
    if (selected.length > 0) return selected;
    return targets.filter((t) => t.availability === 'available').map((t) => t.id);
  }, [targets]);

  const activeParsed = useMemo(
    () => (activeLayerKey ? parseLayerKey(activeLayerKey) : null),
    [activeLayerKey],
  );
  const activePluginId = activeParsed?.pluginId ?? null;
  const activeLayer: ConfigProfileLayer = activeParsed?.layer ?? 'common';
  const isCommonLayer = activeLayer === 'common';
  const activePlatform: PlatformTarget | undefined = isCommonLayer ? undefined : activeLayer;
  const { sourceId: activeSourceId, pluginName: activePluginName } = useMemo(
    () => (activePluginId ? splitPluginId(activePluginId) : { sourceId: '', pluginName: '' }),
    [activePluginId],
  );

  // Load schema + offline synthesized config-view (injecting unsaved draft!) when active plugin/layer/locale changes
  useEffect(() => {
    if (!activePluginId || !activeSourceId || !activePluginName) {
      setLayerView({ schema: null, entriesByKey: {}, externalPluginValues: {} });
      setLayerLoading(false);
      return;
    }

    const controller = new AbortController();
    const mySeq = ++layerSeqRef.current;
    setLayerLoading(true);
    setKvDraftRows({});
    setKvFieldErrors({});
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

        const schema = (configRes.schema.result.data ?? null) as ConfigSchemaData | null;
        const viewFields = ((viewRes.result.data ?? {}) as ConfigGetData).fields ?? [];
        const entriesByKey: Record<string, ConfigFieldEntry> = {};
        for (const entry of viewFields) {
          entriesByKey[entry.key] = entry;
        }

        setLayerView({ schema, entriesByKey, externalPluginValues: {} });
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
                  const refFields = ((refRes.result.data ?? {}) as ConfigGetData).fields ?? [];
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
        setLayerView({ schema: null, entriesByKey: {}, externalPluginValues: {} });
        setLayerLoading(false);
      }
    })();

    return () => controller.abort();
  }, [activeLayerKey, activePluginId, activeSourceId, activePluginName, activePlatform, apiClient, contextQuery, locale, profileId]);

  const changeCount = useMemo(
    () => countDraftChanges(baselineDoc, draftDoc),
    [baselineDoc, draftDoc],
  );
  const isDirty = changeCount > 0 || Object.keys(kvFieldErrors).length > 0;

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  // Debounced cross-plugin joint validation via /api/profiles/:id/validate
  useEffect(() => {
    if (changeCount === 0) {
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
          if (res.result.status === 'failed' || res.result.status === 'blocked') {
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
  }, [draftDoc, changeCount, apiClient, contextQuery, profileId]);

  const fields = layerView.schema?.fields ?? EMPTY_FIELDS;
  const presentation = layerView.schema?.presentation;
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

  const setModeKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const key of Object.keys(activePatch?.set ?? {})) {
      keys.add(key);
    }
    return keys;
  }, [activePatch]);

  const handleKvDraftRowsChange = useCallback((kvScopePath: KvScopePath, rows: KvRowItem[] | null) => {
    setKvDraftRows((prev) => {
      if (rows === null) {
        if (!Object.hasOwn(prev, kvScopePath)) return prev;
        const next = { ...prev };
        delete next[kvScopePath];
        return next;
      }
      if (prev[kvScopePath] === rows) return prev;
      return { ...prev, [kvScopePath]: rows };
    });
  }, []);

  const handleKvErrorChange = useCallback((kvScopePath: KvScopePath, error: KvFieldErrorKind | null) => {
    setKvFieldErrors((prev) => {
      if (error === null) {
        if (!Object.hasOwn(prev, kvScopePath)) return prev;
        const next = { ...prev };
        delete next[kvScopePath];
        return next;
      }
      if (prev[kvScopePath] === error) return prev;
      return { ...prev, [kvScopePath]: error };
    });
  }, []);

  const clearKvDraftForPrefix = useCallback((prefix: KvScopePath) => {
    setKvDraftRows((prev) => clearRecordPrefix(prev, prefix));
    setKvFieldErrors((prev) => clearRecordPrefix(prev, prefix));
  }, []);

  const kvDraftStore = useMemo<KvDraftStore>(
    () => ({
      rowIdentity,
      getDraftRows: (kvScopePath: KvScopePath) => kvDraftRows[kvScopePath],
      setDraftRows: handleKvDraftRowsChange,
      setFieldError: handleKvErrorChange,
      clearPrefix: clearKvDraftForPrefix,
    }),
    [rowIdentity, kvDraftRows, handleKvDraftRowsChange, handleKvErrorChange, clearKvDraftForPrefix],
  );

  const activeKvPaths = useMemo(
    () => (layerView.schema ? collectActiveKvPaths(fields, localValues, isCommonLayer, rowIdentity) : null),
    [layerView.schema, fields, localValues, isCommonLayer, rowIdentity],
  );

  const activeKvFieldErrors = useMemo(
    () => (activeKvPaths ? pruneRecordToActivePaths(kvFieldErrors, activeKvPaths) : kvFieldErrors),
    [kvFieldErrors, activeKvPaths],
  );

  const validationErrors = useMemo(() => {
    const base = validateDraftFields(
      fields,
      localValues,
      setModeKeys,
      {},
      isCommonLayer,
      cm,
    );
    const merged: Record<string, string> = { ...base.byPath };
    for (const [scope, kind] of Object.entries(activeKvFieldErrors)) {
      const path = activeKvPaths?.get(scope);
      if (!path) continue;
      merged[path] = kind === 'duplicateKey' ? cm.errDuplicateKvKey : cm.errBlankKvKey;
    }
    for (const diag of validateDiagnostics) {
      if (diag.subject?.pluginId === activePluginId && diag.subject?.field) {
        merged[diag.subject.field] = diag.message;
      }
    }
    return merged;
  }, [
    fields,
    localValues,
    setModeKeys,
    isCommonLayer,
    cm,
    activeKvFieldErrors,
    activeKvPaths,
    validateDiagnostics,
    activePluginId,
  ]);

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

  // Candidate layers not yet added to the rail
  const addableLayers = useMemo(() => {
    const includedSet = new Set(includedLayers);
    const items: Array<{ pluginId: string; displayName: string; layer: ConfigProfileLayer; key: string }> = [];
    for (const summary of pluginSummaries) {
      const layers: ConfigProfileLayer[] =
        summary.kind === 'command' ? ['common'] : ['common', ...availablePlatforms];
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
  }, [includedLayers, pluginSummaries, availablePlatforms]);

  function handleSetFieldMode(fieldKey: string, mode: OfflineFieldMode): void {
    if (!activePluginId || saving) return;
    const field = fields[fieldKey];
    if (!field || field.sensitive) return;
    const sourceIdentity = resolvePluginSourceIdentity(activePluginId, sources, draftDoc);
    let valueToSet: unknown = undefined;
    if (mode === 'set') {
      const existing = activePatch?.set?.[fieldKey];
      if (existing !== undefined) {
        valueToSet = existing;
      } else {
        const entry = layerView.entriesByKey[fieldKey];
        if (entry && entry.effectiveValue !== undefined && entry.effectiveValue !== null) {
          valueToSet = cloneValue(entry.effectiveValue);
        } else if (field.default !== undefined) {
          valueToSet = cloneValue(field.default);
        } else if (field.type === 'object' && field.properties) {
          valueToSet = createEmptyObjectFromSchema(field);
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
    }
    setDraftDoc((prev) =>
      updateDraftField(prev, activePluginId, activeLayer, fieldKey, mode, valueToSet, sourceIdentity),
    );
    setJustSavedReceipt(null);
    setSaveError(null);
  }

  function handleChangeFieldValue(fieldKey: string, nextVal: unknown): void {
    if (!activePluginId || saving) return;
    const sourceIdentity = resolvePluginSourceIdentity(activePluginId, sources, draftDoc);
    setDraftDoc((prev) =>
      updateDraftField(prev, activePluginId, activeLayer, fieldKey, 'set', nextVal, sourceIdentity),
    );
    setJustSavedReceipt(null);
    setSaveError(null);
  }

  function handleRemoveLayer(layerKey: string): void {
    if (saving) return;
    const { pluginId, layer } = parseLayerKey(layerKey);
    setDraftDoc((prev) => removeLayerFromDraft(prev, pluginId, layer));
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
    setIncludedLayers((prev) => (prev.includes(layerKey) ? prev : [...prev, layerKey]));
    setActiveLayerKey(layerKey);
    setAddLayerOpen(false);
    setJustSavedReceipt(null);
  }

  function handleDiscard(): void {
    if (saving) return;
    setDraftDoc(cloneValue(baselineDoc));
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
    setSaveError(null);
    const normalized = normalizeProfileDocument(draftDoc);
    setSaving(true);
    try {
      const valRes = await apiClient.validateProfile(profileId, {
        ...contextQuery,
        document: normalized,
      });
      if (!mountedRef.current) return;
      if (valRes.result.status === 'failed' || valRes.result.status === 'blocked') {
        setValidateDiagnostics(valRes.result.diagnostics ?? []);
        return;
      }

      const editRes = await apiClient.editProfile(profileId, {
        ...contextQuery,
        document: normalized,
      });
      if (!mountedRef.current) return;
      if (editRes.result.status === 'failed' || editRes.result.status === 'blocked') {
        setValidateDiagnostics(editRes.result.diagnostics ?? []);
        setSaveError(editRes.result.diagnostics?.[0]?.message ?? gm.errRequestFailed);
        return;
      }

      const savedDoc = editRes.result.data.document ?? normalized;
      setBaselineDoc(cloneValue(savedDoc));
      setDraftDoc(cloneValue(savedDoc));
      setValidateDiagnostics([]);
      setJustSavedReceipt(
        `${pm.editorSavedReceiptPrefix}${savedDoc.name}${pm.editorSavedReceiptSuffix}`,
      );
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
          aria-pressed={mode === 'set'}
          onClick={() => handleSetFieldMode(key, 'set')}
        >
          {pm.editorModeSet}
        </button>
        <button
          type="button"
          className={`seg-btn ${styles.segAmber}`}
          aria-pressed={mode === 'unset'}
          onClick={() => handleSetFieldMode(key, 'unset')}
        >
          {pm.editorModeUnset}
        </button>
        <button
          type="button"
          className="seg-btn"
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
          value={localValues[key]}
          isDirty={false}
          canRestore={false}
          isCommonLayer={isCommonLayer}
          presentation={presentation}
          locale={locale}
          validationErrors={validationErrors}
          localValues={localValues}
          externalPluginValues={layerView.externalPluginValues}
          availablePlatforms={availablePlatforms}
          hideHeader
          onSwitchPlatform={(target) => {
            if (!activePluginId) return;
            const targetKey = makeLayerKey(activePluginId, target);
            handleAddLayer(targetKey);
          }}
          onChange={(nextVal) => handleChangeFieldValue(key, nextVal)}
          onRestore={() => handleSetFieldMode(key, 'unset')}
          onOpenSuggestions={(spec) => setSuggestionsTarget(spec)}
        />
      );
    } else {
      bodyNode = (
        <ConfigTopLevelFieldControl
          fieldKey={key}
          field={field}
          value={localValues[key]}
          isCommonLayer={isCommonLayer}
          locale={locale}
          validationErrors={validationErrors}
          localValues={localValues}
          externalPluginValues={layerView.externalPluginValues}
          availablePlatforms={availablePlatforms}
          hideTitleRow
          onSwitchPlatform={(target) => {
            if (!activePluginId) return;
            const targetKey = makeLayerKey(activePluginId, target);
            handleAddLayer(targetKey);
          }}
          onChange={(nextVal) => handleChangeFieldValue(key, nextVal)}
          onOpenSuggestions={(spec) => setSuggestionsTarget(spec)}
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
        {bodyNode}
      </div>
    );
  }

  const totalErrorCount = validateDiagnostics.length + Object.keys(validationErrors).length;
  const totalManagedCount = countDocumentManagedFields(draftDoc);
  const canSave = isDirty && validateDiagnostics.length === 0 && !saving && Boolean(draftDoc.name.trim());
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
              value={draftDoc.name}
              onChange={(e) => {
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
              placeholder={pm.captureDescPlaceholder}
              value={draftDoc.description ?? ''}
              onChange={(e) => {
                setDraftDoc((prev) => ({ ...prev, description: e.target.value }));
                setJustSavedReceipt(null);
              }}
            />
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
              <ul className={styles.diagList}>
                {validateDiagnostics.map((d, idx) => {
                  const targetPlugin = d.subject?.pluginId;
                  const targetLayer = (d.subject?.target as ConfigProfileLayer | undefined) ?? 'common';
                  const jumpKey = targetPlugin ? makeLayerKey(targetPlugin, targetLayer) : null;
                  return (
                    <li key={`${d.code}-${idx}`} className={styles.diagItem}>
                      <span>{d.message}</span>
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
            ) : null}
          </div>
        </div>
      ) : justSavedReceipt ? (
        <div className={`${styles.receiptBar} ${styles.receiptOk}`} role="status">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="check" size="xs" />
              <span>{justSavedReceipt}</span>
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
                  const hasDiag = validateDiagnostics.some(
                    (d) => d.subject?.pluginId === group.pluginId,
                  );
                  return (
                    <div
                      key={key}
                      className={`${styles.railLayerRow} ${isActive ? styles.railLayerRowActive : ''}`}
                    >
                      <button
                        type="button"
                        className={styles.railLayerBtn}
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
            disabled={addableLayers.length === 0}
            onClick={() => setAddLayerOpen(true)}
          >
            <Icon name="plus" size="xs" />
            <span>{addableLayers.length === 0 ? pm.editorRailAllAdded : pm.editorRailAddLayer}</span>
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
                disabled={addableLayers.length === 0}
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
                  onClick={() => handleRemoveLayer(activeLayerKey)}
                >
                  {pm.editorRailRemoveLayer}
                </button>
              </div>

              {layerLoading ? (
                <p className="modal-copy">{pm.editorLoadingLayer}</p>
              ) : (
                <>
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

                  {activeSection ? (
                    <KvDraftContext.Provider value={kvDraftStore}>
                      <fieldset disabled={saving} className={configStyles.formFieldset}>
                        <div role={showTabs ? 'tabpanel' : undefined}>
                          {activeSection.fieldKeys.map((key) => renderOfflineFieldRow(key))}
                        </div>
                      </fieldset>
                    </KvDraftContext.Provider>
                  ) : null}
                </>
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
        {addableLayers.length === 0 ? (
          <p className="modal-copy">{pm.editorAddLayerEmpty}</p>
        ) : (
          <div className={styles.pickList}>
            {addableLayers.map((item) => (
              <button
                key={item.key}
                type="button"
                className={styles.pickItem}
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

      {/* Shared Async Suggestions Modal (injecting unsaved cross-plugin draft!) */}
      {activePluginId ? (
        <SuggestionsModal
          target={suggestionsTarget}
          sourceId={activeSourceId}
          pluginName={activePluginName}
          activeContext={activeContext}
          platform={activePlatform}
          locale={locale}
          apiClient={apiClient}
          profileDraftContext={{
            profileId,
            pluginId: activePluginId,
            draft: draftDoc,
          }}
          onClose={() => setSuggestionsTarget(null)}
        />
      ) : null}
    </section>
  );
}
