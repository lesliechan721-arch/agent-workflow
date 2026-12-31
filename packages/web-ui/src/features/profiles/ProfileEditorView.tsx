import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import { ApiClientError, contextRefToQuery, type ApiClient } from '../../api/apiClient.ts';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef, ConfigProfileDocumentDto, ConfigProfileIssueItem, ConfigProfileSummaryDto, Diagnostic,
  SourceStatusEntry, TargetAvailabilityEntry, UiLocale,
} from '../../types.ts';
import { entityKey } from '../../utils/latestAsyncTask.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { cloneValue, deriveConfigSections } from '../config/configEngine.ts';
import { clearRecordPrefix, collectActiveKvPaths } from '../config/ConfigFormBody.tsx';
import { ConfigJsonEditor, type JsonChange, type JsonLayer } from '../config/ConfigJsonEditor.tsx';
import { getConfigMessages } from '../config/configMessages.ts';
import type { ConfigSchemaData, ConfigSchemaField } from '../config/configTypes.ts';
import type { KvDraftStore, KvFieldErrorKind, KvRowItem } from '../config/FieldRenderers.tsx';
import { SuggestionsContext, useConfigSuggestions } from '../config/InlineSuggestions.tsx';
import { createRowIdentityRegistry, kvRoot, type KvScopePath } from '../config/rowIdentity.ts';
import { ProfileAddLayerModal } from './ProfileAddLayerModal.tsx';
import { ProfileEditorBanners, ProfileEditorDirtyBar, ProfileEditorHeader } from './ProfileEditorBanners.tsx';
import { ProfileIssues, issueReason } from './ProfileIssues.tsx';
import { ProfileEditorFields, ProfileUnknownFieldRow } from './ProfileEditorFieldRow.tsx';
import {
  buildJsonLayers, clearLayerPrefixFromRecord, collectActiveLayerLocalErrors, collectOtherLayerLocalErrors,
  computeAddableLayers, computeInitialSetValue, loadEditorLayerBundle, loadExternalValueRefValues,
  coversField, loadCopySchemas, localFieldValues, omitDraftIssues, pendingProfileIssues, pruneScopedLayerRecords, updateScopedRecord,
  type AddLayerTarget, type ConfigurableLayers, type IssueLocation, type LoadedLayerBundle, type LoadedLayerView,
} from './profileEditorModel.ts';
import { ProfileEditorEmptyLayers, ProfileEditorLayerHeading, ProfileEditorRail } from './ProfileEditorRail.tsx';
import {
  countDraftChanges, countSnapshotFields, extractIncludedLayerKeys, findUnserializableSetFields,
  formatProfileDiagnosticMessage, getLayerSnapshot, makeLayerKey, makeRedactedFieldKey,
  makeScopedKvKey, normalizeProfileDocument, parseLayerKey, resolvePluginSourceIdentity,
  splitPluginId, updateDraftField, type FieldMode, type RedactedFieldCoordinate,
} from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import { ProfileSwitchModal, type ProfileSwitchCompletionNotice } from './ProfileSwitchModal.tsx';
import styles from './ProfilesView.module.css';

const EMPTY_FIELDS: Record<string, ConfigSchemaField> = {};
const EMPTY_VIEW: LoadedLayerView = { viewKey: null, schema: null, entriesByKey: {}, externalPluginValues: {} };

export interface ProfileEditorViewProps {
  profile: ConfigProfileSummaryDto;
  onResult: (notice: ProfileSwitchCompletionNotice | null, completedProfileId?: string) => Promise<void>;
  initialDocument: ConfigProfileDocumentDto;
  initialIssues: readonly ConfigProfileIssueItem[];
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
  profile, onResult, initialDocument, initialIssues, initialRedactedFields = [], activeContext, locale, apiClient,
  pluginSummaries, sources, resetSignal = 0, onBack, onSaved, onDirtyChange, onBusyChange, showToast,
}: ProfileEditorViewProps): ReactElement {
  const profileId = profile.id;
  const [confirmation, setConfirmation] = useState<ConfigProfileDocumentDto | null>(null);
  const pm = getProfileMessages(locale);
  const cm = getConfigMessages(locale);
  const gm = getMessages(locale);
  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);

  const [baselineDoc, setBaselineDoc] = useState(() => cloneValue(initialDocument));
  const [draftDoc, setDraftDoc] = useState(() => cloneValue(initialDocument));
  const [baselineIssues, setBaselineIssues] = useState(initialIssues);
  const [baselineRedacted, setBaselineRedacted] = useState(() => [...initialRedactedFields]);
  const [maskedFields, setMaskedFields] = useState(() => [...initialRedactedFields]);
  const [includedLayers, setIncludedLayers] = useState(() => extractIncludedLayerKeys(initialDocument));
  const [activeLayerKey, setActiveLayerKey] = useState<string | null>(() => includedLayers[0] ?? null);
  const [activeSectionId, setActiveSectionId] = useState<string>('');
  const [editingMeta, setEditingMeta] = useState(false);
  const [addTarget, setAddTarget] = useState<AddLayerTarget | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [justSavedReceipt, setJustSavedReceipt] = useState<{ profileName: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [layerLoading, setLayerLoading] = useState(false);
  const [layerView, setLayerView] = useState<LoadedLayerView>(EMPTY_VIEW);
  const [schemasByLayerKey, setSchemasByLayerKey] = useState<ReadonlyMap<string, ConfigSchemaData>>(() => new Map());
  const [configurableLayersByPlugin, setConfigurableLayersByPlugin] = useState<ConfigurableLayers>(() => new Map());
  const [validateDiagnostics, setValidateDiagnostics] = useState<Diagnostic[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [invalidJson, setInvalidJson] = useState(false);
  const [jsonRevision, resetJson] = useState(0);

  const paneRef = useRef<HTMLDivElement>(null);
  const [focusIssue, setFocusIssue] = useState<ConfigProfileIssueItem | null>(null);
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

  useEffect(() => { onBusyChange?.(saving); }, [saving, onBusyChange]);

  const resetDraft = useCallback(() => {
    resetJson(n => n + 1);
    setDraftDoc(cloneValue(baselineDoc));
    setMaskedFields([...baselineRedacted]);
    const keys = extractIncludedLayerKeys(baselineDoc);
    setIncludedLayers(keys);
    setCollapsed(new Set());
    setActiveLayerKey(keys[0] ?? null);
    setValidateDiagnostics([]);
    setSaveError(null);
    setKvDraftRows({});
    setKvFieldErrors({});
  }, [baselineDoc, baselineRedacted]);

  useEffect(() => {
    if (resetSignal === prevResetSignalRef.current) return;
    prevResetSignalRef.current = resetSignal;
    resetDraft();
  }, [resetSignal, resetDraft]);

  const pluginDisplayNames = useMemo(
    () => new Map(pluginSummaries.map(s => [s.item.pluginId, s.displayName])), [pluginSummaries],
  );
  const activeParsed = activeLayerKey ? parseLayerKey(activeLayerKey) : null;
  const activePluginId = activeParsed?.pluginId ?? null;
  const viewKey = entityKey(profileId, contextQuery.projectRoot ?? null, locale, activeLayerKey);
  const activeLayer = activeParsed?.layer ?? 'common';
  const isCommonLayer = activeLayer === 'common';
  const activePlatform = isCommonLayer ? undefined : activeLayer;
  const { sourceId: activeSourceId, pluginName: activePluginName } = splitPluginId(activePluginId ?? '');

  const issues = useMemo(() => pendingProfileIssues(baselineIssues, baselineDoc, draftDoc, maskedFields),
    [baselineIssues, baselineDoc, draftDoc, maskedFields]);
  const activeIssues = issues.filter(issue => issue.pluginId === activePluginId && (!issue.layer || issue.layer === activeLayer));
  const recovery = activeIssues.find(issue => issue.kind === 'unknownLayer' || issue.kind === 'layerDisabled'
    || issue.kind === 'pluginNotConfigurable' || issue.kind === 'pluginUnavailable'
    || issue.kind === 'sourceMissing' || issue.kind === 'sourceIdentityMismatch');
  const unresolvedRedacted = maskedFields.filter(field => !issues.some(i => coversField(i, field)));
  const issueCount = issues.filter(issue => issue.severity !== 'inactive').length;
  const obsolete = issues.filter(issue => issue.severity === 'obsolete');

  const onLayersDiscovered = useCallback((updates: ConfigurableLayers) => {
    if (!mountedRef.current) return;
    setConfigurableLayersByPlugin(prev => new Map([...prev, ...updates]));
  }, []);

  useEffect(() => {
    if (recovery || !activeLayerKey || !activePluginId || !activeSourceId || !activePluginName) {
      setLayerView(EMPTY_VIEW);
      setLayerLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const seq = ++layerSeqRef.current;
    const isCurrent = () => mountedRef.current && !signal.aborted && seq === layerSeqRef.current;
    const request = { apiClient, contextQuery, profileId, sourceId: activeSourceId, platform: activePlatform, signal };
    setLayerLoading(true);
    setActiveSectionId('');

    void (async () => {
      let bundle: LoadedLayerBundle;
      try {
        bundle = await loadEditorLayerBundle({
          ...request, pluginId: activePluginId, pluginName: activePluginName, locale, viewKey, draft: draftDocRef.current,
        });
      } catch {
        bundle = { view: { ...EMPTY_VIEW, viewKey }, layers: null, refPlugins: [] };
      }
      if (!isCurrent()) return;
      const { view, layers, refPlugins } = bundle;
      setConfigurableLayersByPlugin(prev => {
        if (layers !== null) return new Map(prev).set(activePluginId, layers);
        if (!prev.has(activePluginId)) return prev;
        const next = new Map(prev);
        next.delete(activePluginId);
        return next;
      });
      setLayerView(view);
      const { schema } = view;
      if (schema) setSchemasByLayerKey(prev => new Map(prev).set(activeLayerKey, schema));
      setLayerLoading(false);

      await loadExternalValueRefValues({
        ...request, refPlugins, getLatestDraft: () => draftDocRef.current,
        onPluginLoaded(name, values) {
          if (!isCurrent()) return;
          setLayerView(prev => ({
            ...prev, externalPluginValues: { ...prev.externalPluginValues, [name]: values },
          }));
        },
      });
    })();
    return () => controller.abort();
  }, [recovery, activeLayerKey, activePluginId, activeSourceId, activePluginName, activePlatform,
    apiClient, contextQuery, locale, profileId, viewKey]);

  const unserializableSetFields = useMemo(() => findUnserializableSetFields(draftDoc), [draftDoc]);
  const maskedKeys = useMemo(() => new Set(
    maskedFields.map(r => makeRedactedFieldKey(r.pluginId, r.layer, r.fieldKey)),
  ), [maskedFields]);
  function isRedacted(key: string) {
    return Boolean(activePluginId && maskedKeys.has(makeRedactedFieldKey(activePluginId, activeLayer, key)));
  }

  const changeCount = useMemo(() => countDraftChanges(baselineDoc, draftDoc), [baselineDoc, draftDoc]);
  const isDirty = invalidJson || changeCount > 0 || unserializableSetFields.length > 0
    || Object.keys(kvDraftRows).length > 0 || Object.keys(kvFieldErrors).length > 0;
  useEffect(() => { onDirtyChange?.(isDirty); }, [isDirty, onDirtyChange]);

  // Debounced cross-plugin joint validation via /api/profiles/:id/validate
  useEffect(() => {
    if (changeCount === 0 || issueCount > 0 || unresolvedRedacted.length > 0 || unserializableSetFields.length > 0) {
      setValidateDiagnostics([]);
      return;
    }
    const controller = new AbortController();
    const mySeq = ++validateSeqRef.current;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const document = normalizeProfileDocument(draftDocRef.current);
          const { result } = await apiClient.validateProfile(profileId, { ...contextQuery, document }, controller.signal);
          if (!mountedRef.current || controller.signal.aborted || mySeq !== validateSeqRef.current) return;
          setValidateDiagnostics(result.status !== 'success' && !result.data.upgradeBlockers?.length
            ? result.diagnostics ?? [] : []);
        } catch {
          // Validation failure will be re-checked explicitly on save
        }
      })();
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [draftDoc, changeCount, issueCount, unresolvedRedacted.length, unserializableSetFields.length, apiClient, contextQuery, profileId]);

  const isLayerViewReady = !layerLoading && layerView.viewKey === viewKey;
  const fields = isLayerViewReady ? (layerView.schema?.fields ?? EMPTY_FIELDS) : EMPTY_FIELDS;
  useEffect(() => {
    if (!focusIssue || (!recovery && !isLayerViewReady)) return;
    const { fieldKey } = focusIssue;
    const section = fieldKey && deriveConfigSections(fields, layerView.schema?.presentation, cm.sectionGeneral)
      .sections.find(s => s.fieldKeys.includes(fieldKey));
    if (section && activeSectionId !== section.id) {
      setActiveSectionId(section.id);
      return;
    }
    const pane = paneRef.current;
    const row = pane && Array.from(pane.querySelectorAll<HTMLElement>('[data-field]')).find(el => el.dataset.field === fieldKey);
    (row ?? pane)?.focus();
    setFocusIssue(null);
  }, [focusIssue, recovery, isLayerViewReady, fields, activeSectionId, layerView.schema, cm.sectionGeneral]);

  const activeSnapshot = activePluginId ? getLayerSnapshot(draftDoc, activePluginId, activeLayer) : undefined;
  const localValues = useMemo(() => localFieldValues(fields, activeSnapshot, layerView.entriesByKey),
    [fields, activeSnapshot, layerView.entriesByKey]);
  const suggestions = useConfigSuggestions(isLayerViewReady && activePluginId ? {
    apiClient, context: contextQuery, pluginId: activePluginId, platform: activePlatform,
    fields, values: localValues, profile: draftDoc,
    isSensitive: (plugin, layer, key) => Boolean(schemasByLayerKey.get(makeLayerKey(plugin, layer))?.fields?.[key]?.sensitive)
      || maskedKeys.has(makeRedactedFieldKey(plugin, layer, key)),
  } : null);
  // Only the current plugin's included locations belong in its JSON export.
  const [copyRequest, setCopyRequest] = useState<{ key: string }>();
  const [copySchemas, setCopySchemas] = useState(new Map<string, JsonLayer['fields']>());
  useEffect(() => {
    if (copyRequest?.key !== viewKey) return;
    const controller = new AbortController();
    void loadCopySchemas({
      apiClient, contextQuery, locale, signal: controller.signal, includedLayers, activePluginId, activeLayerKey,
      schemasByLayerKey, sourceId: activeSourceId, pluginName: activePluginName,
      onLoaded: (key, fields) => setCopySchemas(prev => new Map(prev).set(key, fields)),
    });
    return () => controller.abort();
  }, [copyRequest, viewKey, includedLayers, activePluginId, activeLayerKey, schemasByLayerKey,
    apiClient, activeSourceId, activePluginName, contextQuery, locale]);

  const { currentJson, copyLayers, copyComplete } = buildJsonLayers({
    activePluginId, activeLayerKey, activeLayer, activeSnapshot, fields,
    includedLayers, schemasByLayerKey, copySchemas, draftDoc, locale,
  });

  function editJson(changes: JsonChange[]) {
    if (!activePluginId || saving) return;
    for (const { field, value } of changes) {
      clearKvDraftForPrefix(kvRoot(field));
      if (value == null) editField(field, 'clear');
      else editField(field, { value });
    }
  }

  const activeLayerPrefix = activePluginId ? makeScopedKvKey(activePluginId, activeLayer, '') : null;
  const clearKvDraftForPrefix = useCallback((prefix: KvScopePath) => {
    if (!activeLayerPrefix) return;
    const key = activeLayerPrefix + prefix;
    setKvDraftRows(prev => clearRecordPrefix(prev, key));
    setKvFieldErrors(prev => clearRecordPrefix(prev, key));
  }, [activeLayerPrefix]);

  const kvDraftStore = useMemo<KvDraftStore>(() => ({
    rowIdentity,
    getDraftRows: path => activeLayerPrefix ? kvDraftRows[activeLayerPrefix + path] : undefined,
    setDraftRows(path, rows) {
      if (activeLayerPrefix) setKvDraftRows(prev => updateScopedRecord(prev, activeLayerPrefix + path, rows));
    },
    setFieldError(path, error) {
      if (activeLayerPrefix) setKvFieldErrors(prev => updateScopedRecord(prev, activeLayerPrefix + path, error));
    },
    clearPrefix: clearKvDraftForPrefix,
  }), [rowIdentity, activeLayerPrefix, kvDraftRows, clearKvDraftForPrefix]);

  const activeKvPaths = useMemo(() => isLayerViewReady && layerView.schema
    ? collectActiveKvPaths(fields, localValues, isCommonLayer, rowIdentity) : null,
    [isLayerViewReady, layerView.schema, fields, localValues, isCommonLayer, rowIdentity]);

  // Cascade prune stale nested KV drafts & errors for the active layer whenever its draft changes
  useEffect(() => {
    if (!activeLayerPrefix || !activeKvPaths) return;
    setKvDraftRows((prev) => pruneScopedLayerRecords(prev, activeLayerPrefix, activeKvPaths));
    setKvFieldErrors((prev) => pruneScopedLayerRecords(prev, activeLayerPrefix, activeKvPaths));
  }, [activeLayerPrefix, activeKvPaths]);

  const errSetValueRequired = pm.editorErrSetValueRequired;
  const localValidationErrors = useMemo(() => collectActiveLayerLocalErrors({
    activeLayerPrefix, activeKvPaths, activePluginId, activeLayer, fields, localValues, activeSnapshot,
    kvFieldErrors, unserializableSetFields, cm, errSetValueRequired,
  }), [activeLayerPrefix, activeKvPaths, activePluginId, activeLayer, fields, localValues, activeSnapshot,
    kvFieldErrors, unserializableSetFields, cm, errSetValueRequired]);
  const otherLayerLocalErrors = useMemo(() => collectOtherLayerLocalErrors({
    includedLayers, activeLayerKey, kvFieldErrors, unserializableSetFields, schemasByLayerKey, draftDoc, cm, errSetValueRequired,
  }), [includedLayers, activeLayerKey, kvFieldErrors, unserializableSetFields, schemasByLayerKey, draftDoc, cm, errSetValueRequired]);

  const validationErrors = useMemo(() => {
    const merged: Record<string, string> = { ...localValidationErrors };
    for (const diag of validateDiagnostics) {
      if (diag.subject?.pluginId === activePluginId && diag.subject?.field) {
        merged[diag.subject.field] = formatProfileDiagnosticMessage(diag, locale, pluginDisplayNames);
      }
    }
    return merged;
  }, [localValidationErrors, validateDiagnostics, activePluginId, locale, pluginDisplayNames]);

  const remaining = useMemo(() => computeAddableLayers(includedLayers, configurableLayersByPlugin),
    [includedLayers, configurableLayersByPlugin]);
  const canOpenAddLayer = pluginSummaries.some(s => remaining.get(s.item.pluginId)?.length !== 0);

  function setPluginCollapsed(pluginId: string, fold: boolean) {
    setCollapsed(prev => {
      if (prev.has(pluginId) === fold) return prev;
      const next = new Set(prev);
      if (fold) next.add(pluginId);
      else next.delete(pluginId);
      return next;
    });
  }

  function selectLayer(key: string) {
    setPluginCollapsed(parseLayerKey(key).pluginId, false);
    setActiveLayerKey(key);
  }

  const activeAvailablePlatforms = useMemo(() => activePluginId
    ? configurableLayersByPlugin.get(activePluginId)?.filter(layer => layer !== 'common') ?? [] : [],
    [activePluginId, configurableLayersByPlugin]);

  // Choosing Set initializes the control. Only direct edits or Clear resolve a redacted placeholder.
  function editField(key: string, edit: FieldMode | { value: unknown }): void {
    if (!activePluginId || saving) return;
    const field = fields[key];
    if (edit !== 'clear' && field?.sensitive) return;
    let value: unknown;
    if (edit === 'set') {
      if (!field) return;
      value = computeInitialSetValue(field, activeSnapshot?.set[key], isRedacted(key), layerView.entriesByKey[key]);
    } else {
      if (edit === 'clear') clearKvDraftForPrefix(kvRoot(key));
      else value = field?.type === 'object' && field.additionalProperties && edit.value === undefined ? {} : edit.value;
      if (isRedacted(key)) {
        setMaskedFields(prev => prev.filter(item =>
          item.pluginId !== activePluginId || item.layer !== activeLayer || item.fieldKey !== key));
      }
    }
    const source = resolvePluginSourceIdentity(activePluginId, sources, draftDoc);
    const mode = edit === 'clear' ? 'clear' : 'set';
    setDraftDoc(prev => updateDraftField(prev, activePluginId, activeLayer, key, mode, value, source));
    setJustSavedReceipt(null);
    setSaveError(null);
  }

  function locateIssue(issue: ConfigProfileIssueItem) {
    const { pluginId, layer } = issue;
    const key = layer ? makeLayerKey(pluginId, layer)
      : includedLayers.find(key => parseLayerKey(key).pluginId === pluginId) ?? makeLayerKey(pluginId, 'common');
    handleAddLayer(key);
    resetJson(n => n + 1);
    setFocusIssue(issue);
  }

  function removeIssues(items: readonly IssueLocation[]) {
    if (saving) return;
    const next = omitDraftIssues(draftDoc, items);
    setDraftDoc(next);
    setMaskedFields(prev => prev.filter(field => !items.some(i => coversField(i, field))));
    const keys: string[] = [];
    for (const key of includedLayers) {
      const { pluginId, layer } = parseLayerKey(key);
      const affected = items.some(i => i.pluginId === pluginId && (!i.layer || i.layer === layer));
      if (!affected || getLayerSnapshot(next, pluginId, layer)) {
        keys.push(key);
        continue;
      }
      const prefix = makeScopedKvKey(pluginId, layer, '');
      setKvDraftRows(prev => clearLayerPrefixFromRecord(prev, prefix));
      setKvFieldErrors(prev => clearLayerPrefixFromRecord(prev, prefix));
    }
    setIncludedLayers(keys);
    if (activeLayerKey && !keys.includes(activeLayerKey)) {
      if (keys[0]) selectLayer(keys[0]);
      else setActiveLayerKey(null);
    }
    resetJson(n => n + 1);
    setJustSavedReceipt(null);
    setSaveError(null);
  }

  function handleAddLayer(layerKey: string): void {
    if (saving) return;
    setIncludedLayers((prev) => (prev.includes(layerKey) ? prev : [...prev, layerKey]));
    selectLayer(layerKey);
    setAddTarget(null);
    setJustSavedReceipt(null);
  }

  function requestBack(): void {
    if (saving) return;
    if (isDirty) setLeaveConfirmOpen(true);
    else onBack();
  }

  function acceptSaved(savedDoc: ConfigProfileDocumentDto) {
    suggestions.invalidate();
    setBaselineDoc(cloneValue(savedDoc));
    setDraftDoc(cloneValue(savedDoc));
    const retained = issues.filter(issue => issue.kind === 'layerDisabled');
    const masked = maskedFields.filter(field => retained.some(i => coversField(i, field)));
    setBaselineIssues(retained);
    setBaselineRedacted(masked);
    setMaskedFields(masked);
    setKvDraftRows({});
    setKvFieldErrors({});
    setValidateDiagnostics([]);
    setJustSavedReceipt({ profileName: savedDoc.name });
  }

  async function handleSave(): Promise<void> {
    if (!canSave) return;
    setSaveError(null);
    const document = normalizeProfileDocument(draftDoc);
    if (profile.active) return setConfirmation(document);
    setSaving(true);
    try {
      const { result: check } = await apiClient.validateProfile(profileId, { ...contextQuery, document });
      if (!mountedRef.current) return;
      if (check.data.isActiveTarget) return setConfirmation(document);
      if (check.status !== 'success') return setValidateDiagnostics(check.diagnostics ?? []);

      const { result } = await apiClient.editProfile(profileId, { ...contextQuery, document });
      if (!mountedRef.current) return;
      if (result.status !== 'success') {
        const first = result.diagnostics?.[0];
        setValidateDiagnostics(result.diagnostics ?? []);
        setSaveError(first ? formatProfileDiagnosticMessage(first, locale, pluginDisplayNames) : gm.errRequestFailed);
        return;
      }
      const savedDoc = result.data.document ?? document;
      acceptSaved(savedDoc);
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

  const activeErrorCount = Object.keys(localValidationErrors).length;
  const totalErrorCount = validateDiagnostics.length + activeErrorCount + otherLayerLocalErrors.length
    + unresolvedRedacted.length + issueCount;
  const canSave = isDirty && !invalidJson && !saving && Boolean(draftDoc.name.trim())
    && totalErrorCount === 0 && unserializableSetFields.length === 0;
  const nonSensitiveFieldCount = Object.values(fields).filter(
    (f) => !f.sensitive && !(isCommonLayer && f.platformOnly),
  ).length;

  const saveActions = { locale, saving, canSave, onSave: handleSave };
  const layerStatus = {
    locale, saving, activeLayerKey, pluginDisplayNames, unresolvedRedacted, otherLayerLocalErrors,
    validateDiagnostics, onSelectLayer: selectLayer,
  };
  return (
    <section className={styles.innerWide} aria-label={draftDoc.name || baselineDoc.name}>
      <ProfileEditorHeader {...saveActions} active={profile.active} draftDoc={draftDoc} baselineName={baselineDoc.name}
        editingMeta={editingMeta} onToggleMeta={() => setEditingMeta(prev => !prev)} onBack={requestBack}
        onEditMeta={patch => {
          if (saving) return;
          setDraftDoc(prev => ({ ...prev, ...patch }));
          setJustSavedReceipt(null);
        }} />
      {issues.length > 0 && <div className={`${styles.receiptBar} ${issueCount ? styles.receiptWarn : ''}`}
        role={issueCount ? 'alert' : 'status'}>
        <div className={styles.receiptBody}>
          <div className={styles.diffSectionLabel}>
            <strong>{pm.issuesTitle}</strong>
            {obsolete.length > 0 && <button type="button" className="btn btn-soft" disabled={saving || invalidJson}
              onClick={() => removeIssues(obsolete)}>{pm.clearObsolete}</button>}
          </div>
          <ProfileIssues issues={issues} locale={locale} pluginDisplayNames={pluginDisplayNames}
            saving={saving || invalidJson} onLocate={locateIssue} />
        </div>
      </div>}
      <ProfileEditorBanners {...layerStatus} active={profile.active} saveError={saveError}
        justSavedReceipt={justSavedReceipt} onDismissReceipt={() => setJustSavedReceipt(null)} onAddLayer={handleAddLayer} />

      <div className={styles.editorLayout}>
        <ProfileEditorRail {...layerStatus} issues={issues} draftDoc={draftDoc} includedLayers={includedLayers}
          collapsed={collapsed} onCollapse={setPluginCollapsed} remaining={remaining}
          activeHasErrors={invalidJson || activeErrorCount > 0} canOpenAddLayer={canOpenAddLayer}
          onRemoveLayer={key => removeIssues([parseLayerKey(key)])} onOpenAddLayer={setAddTarget} />
        <div className={styles.editorPane} tabIndex={-1} ref={paneRef}>
          {!activeLayerKey || !activePluginId ? (
            <ProfileEditorEmptyLayers locale={locale} disabled={saving || !canOpenAddLayer}
              onOpenAddLayer={() => setAddTarget({ kind: 'add-plugin' })} />
          ) : (
            <>
              <ProfileEditorLayerHeading locale={locale} saving={saving} activeLayer={activeLayer}
                pluginName={pluginDisplayNames.get(activePluginId) ?? activePluginId} fieldCount={nonSensitiveFieldCount}
                managedCount={countSnapshotFields(activeSnapshot)} onRemove={() => removeIssues([parseLayerKey(activeLayerKey)])} />
              {recovery ? (
                <div className={styles.receiptBar}>
                  <div className={styles.receiptBody}>
                    <p>{issueReason(recovery, locale)}</p>
                    {!recovery.layer && <button type="button" className="btn btn-danger-quiet" disabled={saving}
                      onClick={() => removeIssues([recovery])}>{pm.removePlugin}</button>}
                    {activeIssues.map(issue => issue.kind === 'sensitiveField' && issue.fieldKey &&
                      <ProfileUnknownFieldRow key={issue.fieldKey} fieldKey={issue.fieldKey} issue={issue}
                        locale={locale} saving={saving} mode="set" isRedacted onSetMode={() => removeIssues([issue])} />)}
                  </div>
                </div>
              ) : !isLayerViewReady ? (
                <p className="modal-copy">{pm.editorLoadingLayer}</p>
              ) : (
                <ConfigJsonEditor key={viewKey + jsonRevision} profile locale={locale} disabled={saving}
                  current={currentJson} layers={copyLayers} complete={copyComplete}
                  onOpenJson={() => { if (!copyComplete) setCopyRequest({ key: viewKey }); }}
                  onEdit={editJson} onInvalid={setInvalidJson}>
                  <SuggestionsContext.Provider value={suggestions.get}>
                    <ProfileEditorFields issues={activeIssues} locale={locale} saving={saving} activeLayerKey={activeLayerKey}
                      activeSectionId={activeSectionId} onSectionChange={setActiveSectionId}
                      fields={fields} entriesByKey={layerView.entriesByKey} presentation={layerView.schema?.presentation}
                      activeSnapshot={activeSnapshot} localValues={localValues} validationErrors={validationErrors}
                      externalPluginValues={layerView.externalPluginValues} availablePlatforms={activeAvailablePlatforms}
                      isCommonLayer={isCommonLayer} isRedacted={isRedacted} kvDraftStore={kvDraftStore}
                      onSwitchPlatform={target => handleAddLayer(makeLayerKey(activePluginId, target))}
                      onChangeField={(key, value) => editField(key, { value })} onSetMode={editField} />
                  </SuggestionsContext.Provider>
                </ConfigJsonEditor>
              )}
            </>
          )}
        </div>
      </div>

      {isDirty && <ProfileEditorDirtyBar {...saveActions} totalErrorCount={totalErrorCount}
        changeCount={changeCount} onDiscard={() => { if (!saving) resetDraft(); }} />}

      {addTarget && <ProfileAddLayerModal target={addTarget} saving={saving} locale={locale}
        apiClient={apiClient} contextQuery={contextQuery} pluginSummaries={pluginSummaries}
        includedLayers={includedLayers} remaining={remaining}
        onLayersDiscovered={onLayersDiscovered} onAddLayer={handleAddLayer} onClose={() => setAddTarget(null)} />}

      {confirmation && <ProfileSwitchModal
        profile={profile} operation={{ kind: 'edit', document: confirmation }}
        apiClient={apiClient} activeContext={activeContext} locale={locale}
        pluginDisplayNames={pluginDisplayNames} onBusyChange={onBusyChange}
        onClose={() => setConfirmation(null)}
        onCompleted={async (notice, id, committed) => {
          if (committed) acceptSaved(confirmation);
          await onResult(notice, id);
        }}
      />}

      <ModalDialog open={leaveConfirmOpen} title={pm.editorLeaveTitle} closeLabel={pm.close}
        onClose={() => setLeaveConfirmOpen(false)}
        footer={
          <>
            <button type="button" className="btn btn-quiet" onClick={() => setLeaveConfirmOpen(false)}>
              {pm.editorLeaveStay}
            </button>
            <button type="button" className="btn btn-danger" onClick={() => {
              setLeaveConfirmOpen(false);
              onDirtyChange?.(false);
              onBack();
            }}>
              {pm.editorLeaveDiscard}
            </button>
          </>
        }>
        <p className="modal-copy">{pm.editorLeaveDesc}</p>
      </ModalDialog>
    </section>
  );
}
