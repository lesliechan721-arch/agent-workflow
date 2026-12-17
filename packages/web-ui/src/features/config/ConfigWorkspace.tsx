import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import {
  ApiClientError,
  contextRefToQuery,
  type ApiClient,
} from '../../api/apiClient.ts';
import { Icon, iconForPlugin } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import {
  formatOriginalLanguageNote,
  getMessages,
  shouldShowOriginalLanguageNote,
  TARGET_DISPLAY_NAMES,
} from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  Confirmation,
  ContextQuery,
  Diagnostic,
  PlatformTarget,
  TargetAvailabilityEntry,
  UiLocale,
} from '../../types.ts';
import { CollectionSection } from './CollectionSection.tsx';
import {
  buildConfigPatch,
  buildReceiptBanner,
  cloneValue,
  collectExternalValueRefPlugins,
  countSectionItems,
  createEmptyObjectFromSchema,
  deriveConfigSections,
  isRecord,
  isStoredInCurrentLayer,
  needsConfirmation,
  resolveObjectProperties,
  validateDraftFields,
} from './configEngine.ts';
import { ConfigIcon } from './ConfigIcons.tsx';
import { getConfigMessages } from './configMessages.ts';
import type {
  ConfigFieldEntry,
  ConfigGetData,
  ConfigLayerSelection,
  ConfigMutationData,
  ConfigReceiptBanner,
  ConfigSchemaData,
  ConfigSchemaField,
  SensitiveDraftState,
  SuggestionsModalTarget,
} from './configTypes.ts';
import {
  KvDraftContext,
  KvObjectControl,
  ObjectPropertiesEditor,
  ProvenanceInline,
  ScalarArrayControl,
  ScalarFieldControl,
  SensitiveFieldRow,
  SetFieldControl,
  type KvDraftStore,
  type KvFieldErrorKind,
  type KvRowItem,
} from './FieldRenderers.tsx';
import { SuggestionsModal } from './SuggestionsModal.tsx';
import styles from './ConfigWorkspace.module.css';

export interface ConfigWorkspaceProps {
  pluginId: string;
  sourceId: string;
  pluginName: string;
  pluginDisplayName: string;
  pluginKind: 'host' | 'command';
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  targets: readonly TargetAvailabilityEntry[];
  onBack: () => void;
  onSaved: () => void;
  onRefreshPlugins: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  resetSignal?: number;
}

type PendingNavigation =
  | { kind: 'layer'; targetLayer: ConfigLayerSelection }
  | { kind: 'back' };

type FrozenConfirmationAction =
  | {
      kind: 'patch';
      requestId: number;
      identity: string;
      sourceId: string;
      pluginName: string;
      contextQuery: ContextQuery;
      platform?: PlatformTarget;
      apply: boolean;
      set: Record<string, unknown>;
      unset: string[];
      sensitiveKeys: string[];
    }
  | {
      kind: 'apply';
      requestId: number;
      identity: string;
      sourceId: string;
      pluginName: string;
      contextQuery: ContextQuery;
      platform?: PlatformTarget;
      targets?: PlatformTarget[];
    };

interface LoadFailureState {
  kind: 'schema-unavailable' | 'store-corrupted';
  diagnostics: Diagnostic[];
  code?: string;
}

const CORRUPT_STORE_CODES = new Set([
  'configStoreInvalid',
  'configStoreCorrupted',
  'configInvalid',
  'invalidConfig',
  'configUnavailable',
  'configCommonLayerUnavailable',
]);

const EMPTY_FIELDS: Record<string, ConfigSchemaField> = {};

function parseArrayElementPath(
  path: string,
  arrayPath: string,
): { index: number; rest: string } | null {
  const prefix = `${arrayPath}.`;
  if (!path.startsWith(prefix)) return null;
  const remainder = path.slice(prefix.length);
  const dotIdx = remainder.indexOf('.');
  const indexStr = dotIdx === -1 ? remainder : remainder.slice(0, dotIdx);
  if (!/^(?:0|[1-9]\d*)$/u.test(indexStr)) return null;
  return {
    index: Number(indexStr),
    rest: dotIdx === -1 ? '' : remainder.slice(dotIdx),
  };
}

function swapRecordArrayPaths<T>(
  prev: Record<string, T>,
  arrayPath: string,
  indexA: number,
  indexB: number,
): Record<string, T> {
  if (indexA === indexB || indexA < 0 || indexB < 0) return prev;
  let changed = false;
  const next: Record<string, T> = {};
  for (const [path, val] of Object.entries(prev)) {
    const parsed = parseArrayElementPath(path, arrayPath);
    if (parsed && parsed.index === indexA) {
      next[`${arrayPath}.${indexB}${parsed.rest}`] = val;
      changed = true;
    } else if (parsed && parsed.index === indexB) {
      next[`${arrayPath}.${indexA}${parsed.rest}`] = val;
      changed = true;
    } else {
      next[path] = val;
    }
  }
  return changed ? next : prev;
}

function removeRecordArrayIndex<T>(
  prev: Record<string, T>,
  arrayPath: string,
  index: number,
): Record<string, T> {
  if (index < 0) return prev;
  let changed = false;
  const next: Record<string, T> = {};
  for (const [path, val] of Object.entries(prev)) {
    const parsed = parseArrayElementPath(path, arrayPath);
    if (!parsed) {
      next[path] = val;
    } else if (parsed.index === index) {
      changed = true;
    } else if (parsed.index > index) {
      next[`${arrayPath}.${parsed.index - 1}${parsed.rest}`] = val;
      changed = true;
    } else {
      next[path] = val;
    }
  }
  return changed ? next : prev;
}

function clearRecordPrefix<T>(
  prev: Record<string, T>,
  prefix: string,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [path, val] of Object.entries(prev)) {
    if (path === prefix || path.startsWith(`${prefix}.`)) {
      changed = true;
    } else {
      next[path] = val;
    }
  }
  return changed ? next : prev;
}

function pruneRecordToActivePaths<T>(
  prev: Record<string, T>,
  activePaths: ReadonlySet<string>,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [path, val] of Object.entries(prev)) {
    if (activePaths.has(path)) {
      next[path] = val;
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

function collectActiveKvPathsForField(
  field: ConfigSchemaField,
  value: unknown,
  path: string,
  isCommonLayer: boolean,
  isTopLevel: boolean,
  out: Set<string>,
): void {
  if (isCommonLayer && field.platformOnly) return;

  if (field.type === 'object') {
    if (field.properties) {
      if (isTopLevel && !isRecord(value) && !field.required) return;
      const rec = isRecord(value) ? value : {};
      const { properties } = resolveObjectProperties(field, rec);
      for (const [propKey, propSchema] of Object.entries(properties)) {
        collectActiveKvPathsForField(
          propSchema,
          rec[propKey],
          `${path}.${propKey}`,
          isCommonLayer,
          false,
          out,
        );
      }
      return;
    }
    if (field.additionalProperties) {
      out.add(path);
      return;
    }
  }

  if (field.type === 'array' && field.items && Array.isArray(value)) {
    value.forEach((item, idx) => {
      collectActiveKvPathsForField(
        field.items!,
        item,
        `${path}.${idx}`,
        isCommonLayer,
        false,
        out,
      );
    });
  }
}

function collectActiveKvPaths(
  fields: Record<string, ConfigSchemaField>,
  draftValues: Record<string, unknown>,
  isCommonLayer: boolean,
): Set<string> {
  const out = new Set<string>();
  for (const [key, field] of Object.entries(fields)) {
    collectActiveKvPathsForField(field, draftValues[key], key, isCommonLayer, true, out);
  }
  return out;
}

export function ConfigWorkspace({
  pluginId,
  sourceId,
  pluginName,
  pluginDisplayName,
  pluginKind,
  activeContext,
  locale,
  apiClient,
  targets,
  onBack,
  onSaved,
  onRefreshPlugins,
  onDirtyChange,
  onBusyChange,
  resetSignal = 0,
}: ConfigWorkspaceProps): ReactElement {
  const globalM = getMessages(locale);
  const cm = getConfigMessages(locale);
  const latestLocaleRef = useRef<UiLocale>(locale);
  latestLocaleRef.current = locale;

  const [selectedLayer, setSelectedLayer] = useState<ConfigLayerSelection>('all');
  const [activeSectionId, setActiveSectionId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [loadFailure, setLoadFailure] = useState<LoadFailureState | null>(null);

  const [schemaData, setSchemaData] = useState<ConfigSchemaData | null>(null);
  const [entriesByKey, setEntriesByKey] = useState<Record<string, ConfigFieldEntry>>({});
  const [baselineValues, setBaselineValues] = useState<Record<string, unknown>>({});
  const [draftValues, setDraftValues] = useState<Record<string, unknown>>({});
  const [unsetKeys, setUnsetKeys] = useState<Set<string>>(() => new Set());
  const [touchedKeys, setTouchedKeys] = useState<Set<string>>(() => new Set());
  const [sensitiveDrafts, setSensitiveDrafts] = useState<Record<string, SensitiveDraftState>>({});
  const [externalPluginValues, setExternalPluginValues] = useState<Record<string, Record<string, unknown>>>({});

  const [validationVisible, setValidationVisible] = useState(false);
  const [busyAction, setBusyAction] = useState<'save' | 'apply' | 'reset' | null>(null);
  const [receiptBanner, setReceiptBanner] = useState<ConfigReceiptBanner | null>(null);

  const [pendingNav, setPendingNav] = useState<PendingNavigation | null>(null);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{
    action: FrozenConfirmationAction;
    confirmation: Confirmation;
  } | null>(null);
  const [confirmSensitiveInputs, setConfirmSensitiveInputs] = useState<Record<string, string>>({});
  const [suggestionsTarget, setSuggestionsTarget] = useState<SuggestionsModalTarget | null>(null);
  const [draftResetGen, setDraftResetGen] = useState(0);
  const [kvDraftRows, setKvDraftRows] = useState<Record<string, KvRowItem[]>>({});
  const [kvFieldErrors, setKvFieldErrors] = useState<Record<string, KvFieldErrorKind>>({});

  const loadSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const mutationAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const prevLayerIdentityRef = useRef<string>('');
  const prevResetSignalRef = useRef(resetSignal);
  const baselineValuesRef = useRef(baselineValues);
  baselineValuesRef.current = baselineValues;
  const isDirtyRef = useRef(false);
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const unsetKeysRef = useRef<Set<string>>(new Set());
  unsetKeysRef.current = unsetKeys;

  const isCommonLayer = selectedLayer === 'all';
  const selectedPlatform: PlatformTarget | undefined =
    pluginKind === 'command' || selectedLayer === 'all' ? undefined : selectedLayer;

  const availablePlatforms = useMemo<PlatformTarget[]>(() => {
    if (pluginKind === 'command') return [];
    const selected = targets.filter((t) => t.selected).map((t) => t.id);
    if (selected.length > 0) return selected;
    return targets.filter((t) => t.availability === 'available').map((t) => t.id);
  }, [pluginKind, targets]);

  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);
  const layerIdentity = `${sourceId}/${pluginName}@${JSON.stringify(contextQuery)}#${selectedPlatform ?? 'all'}`;
  const activeIdentityRef = useRef(layerIdentity);
  activeIdentityRef.current = layerIdentity;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mutationSeqRef.current += 1;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      onDirtyChange?.(false);
      onBusyChange?.(false);
    };
  }, [onDirtyChange, onBusyChange]);

  const wipeSensitivePlaintext = useCallback(() => {
    setSensitiveDrafts((prev) => {
      let changed = false;
      const next: Record<string, SensitiveDraftState> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.mode === 'set') {
          changed = true;
          next[k] = { mode: 'keep' };
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
    setConfirmSensitiveInputs({});
  }, []);

  const handleKvDraftRowsChange = useCallback((fieldPath: string, rows: KvRowItem[] | null) => {
    setKvDraftRows((prev) => {
      if (rows === null) {
        if (!Object.hasOwn(prev, fieldPath)) return prev;
        const next = { ...prev };
        delete next[fieldPath];
        return next;
      }
      if (prev[fieldPath] === rows) return prev;
      return { ...prev, [fieldPath]: rows };
    });
  }, []);

  const handleKvErrorChange = useCallback((fieldPath: string, error: KvFieldErrorKind | null) => {
    setKvFieldErrors((prev) => {
      if (error === null) {
        if (!Object.hasOwn(prev, fieldPath)) return prev;
        const next = { ...prev };
        delete next[fieldPath];
        return next;
      }
      if (prev[fieldPath] === error) return prev;
      return { ...prev, [fieldPath]: error };
    });
  }, []);

  const clearKvDraftForPrefix = useCallback((prefix: string) => {
    setKvDraftRows((prev) => clearRecordPrefix(prev, prefix));
    setKvFieldErrors((prev) => clearRecordPrefix(prev, prefix));
  }, []);

  const swapKvArrayPaths = useCallback((arrayPath: string, indexA: number, indexB: number) => {
    setKvDraftRows((prev) => swapRecordArrayPaths(prev, arrayPath, indexA, indexB));
    setKvFieldErrors((prev) => swapRecordArrayPaths(prev, arrayPath, indexA, indexB));
  }, []);

  const removeKvArrayIndex = useCallback((arrayPath: string, index: number) => {
    setKvDraftRows((prev) => removeRecordArrayIndex(prev, arrayPath, index));
    setKvFieldErrors((prev) => removeRecordArrayIndex(prev, arrayPath, index));
  }, []);

  const kvDraftStore = useMemo<KvDraftStore>(
    () => ({
      getDraftRows: (fieldPath: string) => kvDraftRows[fieldPath],
      setDraftRows: handleKvDraftRowsChange,
      setFieldError: handleKvErrorChange,
      swapArrayPaths: swapKvArrayPaths,
      removeArrayIndex: removeKvArrayIndex,
      clearPrefix: clearKvDraftForPrefix,
    }),
    [
      kvDraftRows,
      handleKvDraftRowsChange,
      handleKvErrorChange,
      swapKvArrayPaths,
      removeKvArrayIndex,
      clearKvDraftForPrefix,
    ],
  );

  const clearDraftState = useCallback((nextBaseline: Record<string, unknown>) => {
    setBaselineValues(nextBaseline);
    setDraftValues(cloneValue(nextBaseline));
    setUnsetKeys(new Set());
    setTouchedKeys(new Set());
    // Immediately wipe any sensitive input buffers from React memory
    setSensitiveDrafts({});
    setKvDraftRows({});
    setKvFieldErrors({});
    setValidationVisible(false);
  }, []);

  useEffect(() => {
    if (resetSignal === prevResetSignalRef.current) return;
    prevResetSignalRef.current = resetSignal;
    clearDraftState(baselineValuesRef.current);
    setReceiptBanner(null);
    setPendingNav(null);
    setPendingConfirm(null);
    setConfirmSensitiveInputs({});
    setResetConfirmOpen(false);
    setSuggestionsTarget(null);
    setDraftResetGen((g) => g + 1);
  }, [resetSignal, clearDraftState]);

  const loadConfig = useCallback(
    async (options: { preserveDraft?: boolean; signal?: AbortSignal } = {}) => {
      const requestLocale = latestLocaleRef.current;
      if (typeof apiClient?.getPluginConfig !== 'function') {
        setLoading(false);
        setSchemaData(null);
        setLoadFailure({
          kind: 'schema-unavailable',
          diagnostics: [
            {
              code: 'configSchemaUnavailable',
              severity: 'error',
              message: getConfigMessages(requestLocale).errorSchemaDesc,
            },
          ],
          code: 'configSchemaUnavailable',
        });
        return;
      }

      const mySeq = ++loadSeqRef.current;
      const requestIdentity = layerIdentity;
      if (!options.preserveDraft) {
        setLoading(true);
      }

      try {
        const res = await apiClient.getPluginConfig(
          sourceId,
          pluginName,
          contextQuery,
          requestLocale,
          selectedPlatform,
          options.signal,
        );
        if (
          !mountedRef.current
          || options.signal?.aborted
          || mySeq !== loadSeqRef.current
          || activeIdentityRef.current !== requestIdentity
          || requestLocale !== latestLocaleRef.current
        ) {
          return;
        }

        const schemaResult = res.schema.result;
        const getResult = res.get.result;
        const sData = (schemaResult.data ?? {}) as ConfigSchemaData;
        const gData = (getResult.data ?? {}) as ConfigGetData;

        if (
          schemaResult.status === 'failed'
          || schemaResult.status === 'blocked'
          || !sData.fields
          || Object.keys(sData.fields).length === 0
        ) {
          setSchemaData(null);
          setLoadFailure({
            kind: 'schema-unavailable',
            diagnostics: schemaResult.diagnostics ?? [],
            code: schemaResult.diagnostics?.[0]?.code ?? 'configSchemaUnavailable',
          });
          setLoading(false);
          return;
        }

        const getHasCorruptDiag = (getResult.diagnostics ?? []).some((d) =>
          CORRUPT_STORE_CODES.has(d.code),
        );
        const getEntries = Array.isArray(gData.fields) ? gData.fields : [];
        const hasInvalidStoredField = getEntries.some(
          (entry) => entry.valueState === 'invalid' && entry.valid === false && !entry.effectiveValue,
        );

        if (
          (getResult.status === 'failed' || getResult.status === 'blocked')
          && (getHasCorruptDiag || getEntries.length === 0)
        ) {
          setSchemaData(sData);
          setLoadFailure({
            kind: 'store-corrupted',
            diagnostics: getResult.diagnostics ?? [],
            code: getResult.diagnostics?.[0]?.code ?? 'configStoreInvalid',
          });
          setLoading(false);
          return;
        }

        if (hasInvalidStoredField && getHasCorruptDiag) {
          setSchemaData(sData);
          setLoadFailure({
            kind: 'store-corrupted',
            diagnostics: getResult.diagnostics ?? [],
            code: getResult.diagnostics?.[0]?.code ?? 'configInvalid',
          });
          setLoading(false);
          return;
        }

        setLoadFailure(null);
        setSchemaData(sData);

        const entryMap: Record<string, ConfigFieldEntry> = {};
        const nextBaseline: Record<string, unknown> = {};
        for (const entry of getEntries) {
          entryMap[entry.key] = entry;
        }

        for (const [key, field] of Object.entries(sData.fields)) {
          if (field.sensitive) continue;
          const entry = entryMap[key];
          if (entry && entry.effectiveValue !== null && entry.effectiveValue !== undefined) {
            nextBaseline[key] = cloneValue(entry.effectiveValue);
          } else if (field.default !== undefined && (!field.platformOnly || !isCommonLayer)) {
            nextBaseline[key] = cloneValue(field.default);
          }
        }

        setEntriesByKey(entryMap);
        if (!options.preserveDraft) {
          clearDraftState(nextBaseline);
        } else {
          // R1-F8: refresh baseline to latest backend values and overlay ONLY user-edited dirtyKeys
          const preservedDirtyKeys = new Set(dirtyKeysRef.current);
          const preservedUnsetKeys = new Set(unsetKeysRef.current);
          setBaselineValues(nextBaseline);
          setDraftValues((prevDraft) => {
            const merged = cloneValue(nextBaseline);
            for (const key of preservedDirtyKeys) {
              if (sData.fields?.[key]?.sensitive) continue;
              if (preservedUnsetKeys.has(key)) {
                const entry = entryMap[key];
                const field = sData.fields?.[key];
                const fallbackVal =
                  entry?.fallback?.state === 'valid'
                    ? cloneValue(entry.fallback.effectiveValue)
                    : field?.default !== undefined
                      ? cloneValue(field.default)
                      : undefined;
                if (fallbackVal === undefined) delete merged[key];
                else merged[key] = fallbackVal;
              } else if (Object.hasOwn(prevDraft, key)) {
                merged[key] = prevDraft[key];
              } else {
                delete merged[key];
              }
            }
            return merged;
          });
        }

        // Lazily load cross-plugin valueRef provider configs (e.g. agent-subagent for agent-advisor/dev-workflow)
        const refPlugins = collectExternalValueRefPlugins(sData.fields, pluginName);
        if (refPlugins.length > 0 && typeof apiClient.getPluginConfig === 'function') {
          void Promise.all(
            refPlugins.map(async (refPlugin) => {
              try {
                const refRes = await apiClient.getPluginConfig(
                  sourceId,
                  refPlugin,
                  contextQuery,
                  requestLocale,
                  selectedPlatform,
                  options.signal,
                );
                if (
                  !mountedRef.current
                  || options.signal?.aborted
                  || mySeq !== loadSeqRef.current
                  || activeIdentityRef.current !== requestIdentity
                  || requestLocale !== latestLocaleRef.current
                ) {
                  return;
                }
                const refFields = ((refRes.get.result.data ?? {}) as ConfigGetData).fields ?? [];
                const refValues: Record<string, unknown> = {};
                for (const rf of refFields) {
                  if (rf.effectiveValue !== null && rf.effectiveValue !== undefined) {
                    refValues[rf.key] = rf.effectiveValue;
                  }
                }
                setExternalPluginValues((prev) => ({ ...prev, [refPlugin]: refValues }));
              } catch {
                // Non-blocking: static `include` options remain available
              }
            }),
          );
        }
      } catch (err) {
        if (
          !mountedRef.current
          || options.signal?.aborted
          || mySeq !== loadSeqRef.current
          || activeIdentityRef.current !== requestIdentity
          || requestLocale !== latestLocaleRef.current
        ) {
          return;
        }
        const code = err instanceof ApiClientError ? err.code : 'configSchemaUnavailable';
        setLoadFailure({
          kind: CORRUPT_STORE_CODES.has(code) ? 'store-corrupted' : 'schema-unavailable',
          diagnostics: [
            {
              code,
              severity: 'error',
              message: getConfigMessages(latestLocaleRef.current).errorSchemaDesc,
            },
          ],
          code,
        });
      } finally {
        if (
          mountedRef.current
          && !options.signal?.aborted
          && mySeq === loadSeqRef.current
          && activeIdentityRef.current === requestIdentity
          && requestLocale === latestLocaleRef.current
        ) {
          setLoading(false);
        }
      }
    },
    [
      apiClient,
      clearDraftState,
      contextQuery,
      isCommonLayer,
      layerIdentity,
      pluginName,
      selectedPlatform,
      sourceId,
    ],
  );

  // Reload on layer / plugin / context / locale change.
  // If only locale changed while user has unsaved edits, preserve ONLY user-edited dirtyKeys!
  useEffect(() => {
    const controller = new AbortController();
    const sameLayer = prevLayerIdentityRef.current === layerIdentity;
    prevLayerIdentityRef.current = layerIdentity;
    if (!sameLayer) {
      mutationSeqRef.current += 1;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      setBusyAction(null);
      setPendingConfirm(null);
      setConfirmSensitiveInputs({});
      setReceiptBanner(null);
      setSuggestionsTarget(null);
    }
    void loadConfig({
      preserveDraft: sameLayer && isDirtyRef.current,
      signal: controller.signal,
    });
    return () => controller.abort();
  }, [layerIdentity, locale, loadConfig]);

  const fields = schemaData?.fields ?? EMPTY_FIELDS;
  const presentation = schemaData?.presentation;

  const activeKvPaths = useMemo(
    () => (schemaData ? collectActiveKvPaths(fields, draftValues, isCommonLayer) : null),
    [schemaData, fields, draftValues, isCommonLayer],
  );

  const activeKvFieldErrors = useMemo(() => {
    if (!activeKvPaths) return kvFieldErrors;
    const filtered: Record<string, KvFieldErrorKind> = {};
    for (const [path, kind] of Object.entries(kvFieldErrors)) {
      if (activeKvPaths.has(path)) {
        filtered[path] = kind;
      }
    }
    return filtered;
  }, [kvFieldErrors, activeKvPaths]);

  useEffect(() => {
    if (!activeKvPaths) return;
    setKvDraftRows((prev) => pruneRecordToActivePaths(prev, activeKvPaths));
    setKvFieldErrors((prev) => pruneRecordToActivePaths(prev, activeKvPaths));
  }, [activeKvPaths]);

  const { sections, showTabs } = useMemo(
    () => deriveConfigSections(fields, presentation, cm.sectionGeneral),
    [fields, presentation, cm.sectionGeneral],
  );

  const activeSection = useMemo(
    () => sections.find((s) => s.id === activeSectionId) ?? sections[0] ?? null,
    [sections, activeSectionId],
  );

  const patchInfo = useMemo(
    () =>
      buildConfigPatch({
        fields,
        entriesByKey,
        baselineValues,
        draftValues,
        unsetKeys,
        sensitiveDrafts,
        layer: selectedLayer,
      }),
    [fields, entriesByKey, baselineValues, draftValues, unsetKeys, sensitiveDrafts, selectedLayer],
  );

  const kvErrorCount = Object.keys(activeKvFieldErrors).length;
  const effectiveChangeCount = Math.max(patchInfo.changeCount, kvErrorCount);
  const isDirty = effectiveChangeCount > 0;
  isDirtyRef.current = isDirty;
  const dirtyKeySet = useMemo(() => {
    const set = new Set(patchInfo.dirtyKeys);
    for (const path of Object.keys(activeKvFieldErrors)) {
      const rootKey = path.split('.')[0];
      if (rootKey) set.add(rootKey);
    }
    return set;
  }, [patchInfo.dirtyKeys, activeKvFieldErrors]);
  dirtyKeysRef.current = dirtyKeySet;

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    onBusyChange?.(busyAction !== null);
  }, [busyAction, onBusyChange]);

  const touchedOrStoredKeys = useMemo(() => {
    const set = new Set<string>(touchedKeys);
    for (const [k, entry] of Object.entries(entriesByKey)) {
      if (isStoredInCurrentLayer(entry, selectedLayer)) set.add(k);
    }
    for (const k of patchInfo.dirtyKeys) set.add(k);
    return set;
  }, [touchedKeys, entriesByKey, selectedLayer, patchInfo.dirtyKeys]);

  const validation = useMemo(() => {
    const base = validateDraftFields(
      fields,
      draftValues,
      touchedOrStoredKeys,
      sensitiveDrafts,
      isCommonLayer,
      cm,
    );
    if (Object.keys(activeKvFieldErrors).length === 0) return base;
    const merged: Record<string, string> = { ...base.byPath };
    for (const [path, kind] of Object.entries(activeKvFieldErrors)) {
      if (kind === 'duplicateKey') {
        merged[path] = cm.errDuplicateKvKey;
      } else if (kind === 'blankKey') {
        merged[path] = cm.errBlankKvKey;
      }
    }
    return { byPath: merged };
  }, [fields, draftValues, touchedOrStoredKeys, sensitiveDrafts, isCommonLayer, cm, activeKvFieldErrors]);

  const visibleValidationErrors = validationVisible ? validation.byPath : {};
  const hasStoredInLayer = useMemo(
    () => Object.values(entriesByKey).some((entry) => isStoredInCurrentLayer(entry, selectedLayer)),
    [entriesByKey, selectedLayer],
  );

  function updateFieldDraft(key: string, nextVal: unknown): void {
    if (busyAction !== null) return;
    setDraftValues((prev) => {
      const next = { ...prev };
      if (nextVal === undefined) delete next[key];
      else next[key] = nextVal;
      return next;
    });
    setUnsetKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setTouchedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }

  function restoreField(key: string): void {
    if (busyAction !== null) return;
    clearKvDraftForPrefix(key);
    const field = fields[key];
    const entry = entriesByKey[key];
    const storedHere = isStoredInCurrentLayer(entry, selectedLayer);

    if (storedHere) {
      setUnsetKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      const fallbackVal =
        entry?.fallback?.state === 'valid'
          ? cloneValue(entry.fallback.effectiveValue)
          : field?.default !== undefined
            ? cloneValue(field.default)
            : undefined;
      setDraftValues((prev) => {
        const next = { ...prev };
        if (fallbackVal === undefined) delete next[key];
        else next[key] = fallbackVal;
        return next;
      });
    } else {
      // Revert unsaved change back to baseline
      setDraftValues((prev) => {
        const next = { ...prev };
        if (baselineValues[key] === undefined) delete next[key];
        else next[key] = cloneValue(baselineValues[key]);
        return next;
      });
    }
  }

  function handleDiscard(): void {
    if (busyAction !== null) return;
    clearDraftState(baselineValues);
    setReceiptBanner(null);
    setDraftResetGen((g) => g + 1);
  }

  function requestLayerSwitch(nextLayer: ConfigLayerSelection): void {
    if (busyAction !== null) return;
    if (nextLayer === selectedLayer) return;
    if (isDirty) {
      setPendingNav({ kind: 'layer', targetLayer: nextLayer });
      return;
    }
    setSensitiveDrafts({});
    setSelectedLayer(nextLayer);
  }

  function requestBack(): void {
    if (busyAction !== null) return;
    if (isDirty) {
      setPendingNav({ kind: 'back' });
      return;
    }
    setSensitiveDrafts({});
    onBack();
  }

  function confirmPendingNavigation(): void {
    if (busyAction !== null) return;
    const nav = pendingNav;
    setPendingNav(null);
    setSensitiveDrafts({});
    if (!nav) return;
    if (nav.kind === 'back') {
      onBack();
    } else {
      clearDraftState(baselineValues);
      setDraftResetGen((g) => g + 1);
      setSelectedLayer(nav.targetLayer);
    }
  }

  async function submitPatchRequest(
    frozen: Extract<FrozenConfirmationAction, { kind: 'patch' }>,
    sensitivePayload: Record<string, string>,
    yes: boolean,
  ): Promise<void> {
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    const myMutationSeq = ++mutationSeqRef.current;

    setBusyAction(frozen.apply ? 'apply' : 'save');
    // Immediately wipe any sensitive plaintext from React memory on submit exit/start
    wipeSensitivePlaintext();

    const mergedSet: Record<string, unknown> = {
      ...cloneValue(frozen.set),
      ...sensitivePayload,
    };

    try {
      const receipt = await apiClient.patchPluginConfig(
        frozen.sourceId,
        frozen.pluginName,
        {
          ...frozen.contextQuery,
          ...(Object.keys(mergedSet).length > 0 ? { set: mergedSet } : {}),
          ...(frozen.unset.length > 0 ? { unset: [...frozen.unset] } : {}),
          ...(frozen.platform ? { platform: frozen.platform } : {}),
          apply: frozen.apply,
          ...(yes ? { yes: true } : {}),
        },
      );

      if (
        !mountedRef.current
        || controller.signal.aborted
        || myMutationSeq !== mutationSeqRef.current
        || activeIdentityRef.current !== frozen.identity
      ) {
        return;
      }

      if (needsConfirmation(receipt)) {
        const data = (receipt.result.data ?? {}) as ConfigMutationData;
        setConfirmSensitiveInputs({});
        setPendingConfirm({
          action: { ...frozen, requestId: myMutationSeq },
          confirmation: data.confirmation ?? {
            required: true,
            provided: false,
            effects: receipt.result.diagnostics.map((d) => ({
              code: d.code,
              message: d.message,
              impact: 'shared' as const,
            })),
          },
        });
        return;
      }

      const banner = buildReceiptBanner(receipt, frozen.apply ? 'save-and-apply' : 'save-only');
      setReceiptBanner(banner);

      if (banner.savedOk) {
        setSensitiveDrafts({});
        await loadConfig({ preserveDraft: false });
        if (
          !mountedRef.current
          || myMutationSeq !== mutationSeqRef.current
          || activeIdentityRef.current !== frozen.identity
        ) {
          return;
        }
        if (frozen.apply) {
          await onRefreshPlugins();
        }
        onSaved();
      }
    } catch (err) {
      if (
        !mountedRef.current
        || controller.signal.aborted
        || myMutationSeq !== mutationSeqRef.current
        || activeIdentityRef.current !== frozen.identity
      ) {
        return;
      }
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      const latestM = getMessages(latestLocaleRef.current);
      setReceiptBanner({
        kind: 'error',
        savedOk: false,
        agents: [],
        retryableTargets: [],
        diagnostics: [
          {
            code,
            severity: 'error',
            message: code === 'writeInProgress' ? latestM.errWriteInProgress : latestM.errRequestFailed,
          },
        ],
      });
    } finally {
      wipeSensitivePlaintext();
      if (mountedRef.current && myMutationSeq === mutationSeqRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function executePatch(apply: boolean): Promise<void> {
    if (busyAction !== null) return;
    setValidationVisible(true);
    const errorPaths = Object.keys(validation.byPath);
    if (errorPaths.length > 0) {
      // Jump to the section containing the first error so the user immediately sees it
      const firstRootKey = errorPaths[0]!.split('.')[0]!;
      const errSection = sections.find((s) => s.fieldKeys.includes(firstRootKey));
      if (errSection && errSection.id !== activeSectionId) {
        setActiveSectionId(errSection.id);
      }
      setReceiptBanner({
        kind: 'error',
        savedOk: false,
        agents: [],
        retryableTargets: [],
        diagnostics: [],
        message: cm.errFixBeforeSave,
      });
      return;
    }

    if (patchInfo.changeCount === 0) return;

    const nonSensitiveSet: Record<string, unknown> = {};
    const sensitivePayload: Record<string, string> = {};
    const sensitiveKeys: string[] = [];

    for (const [k, v] of Object.entries(patchInfo.set)) {
      if (fields[k]?.sensitive) {
        sensitivePayload[k] = String(v);
        sensitiveKeys.push(k);
      } else {
        nonSensitiveSet[k] = cloneValue(v);
      }
    }

    const frozen: Extract<FrozenConfirmationAction, { kind: 'patch' }> = {
      kind: 'patch',
      requestId: mutationSeqRef.current + 1,
      identity: layerIdentity,
      sourceId,
      pluginName,
      contextQuery: cloneValue(contextQuery),
      platform: selectedPlatform,
      apply,
      set: nonSensitiveSet,
      unset: [...patchInfo.unset],
      sensitiveKeys,
    };

    await submitPatchRequest(frozen, sensitivePayload, false);
  }

  async function submitApplyRequest(
    frozen: Extract<FrozenConfirmationAction, { kind: 'apply' }>,
    yes: boolean,
  ): Promise<void> {
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    const myMutationSeq = ++mutationSeqRef.current;

    setBusyAction('apply');
    try {
      const receipt = await apiClient.applyPluginConfig(
        frozen.sourceId,
        frozen.pluginName,
        {
          ...frozen.contextQuery,
          ...(frozen.targets && frozen.targets.length > 0 ? { targets: [...frozen.targets] } : {}),
          ...(frozen.platform ? { platform: frozen.platform } : {}),
          ...(yes ? { yes: true } : {}),
        },
      );

      if (
        !mountedRef.current
        || controller.signal.aborted
        || myMutationSeq !== mutationSeqRef.current
        || activeIdentityRef.current !== frozen.identity
      ) {
        return;
      }

      if (needsConfirmation(receipt)) {
        const data = (receipt.result.data ?? {}) as ConfigMutationData;
        setPendingConfirm({
          action: { ...frozen, requestId: myMutationSeq },
          confirmation: data.confirmation ?? {
            required: true,
            provided: false,
            effects: receipt.result.diagnostics.map((d) => ({
              code: d.code,
              message: d.message,
              impact: 'shared' as const,
            })),
          },
        });
        return;
      }

      const banner = buildReceiptBanner(receipt, 'apply-only');
      setReceiptBanner(banner);
      await onRefreshPlugins();
    } catch (err) {
      if (
        !mountedRef.current
        || controller.signal.aborted
        || myMutationSeq !== mutationSeqRef.current
        || activeIdentityRef.current !== frozen.identity
      ) {
        return;
      }
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      const latestM = getMessages(latestLocaleRef.current);
      setReceiptBanner({
        kind: 'error',
        savedOk: false,
        agents: [],
        retryableTargets: frozen.targets ?? [],
        diagnostics: [
          {
            code,
            severity: 'error',
            message: code === 'writeInProgress' ? latestM.errWriteInProgress : latestM.errRequestFailed,
          },
        ],
      });
    } finally {
      if (mountedRef.current && myMutationSeq === mutationSeqRef.current) {
        setBusyAction(null);
      }
    }
  }

  async function executeApplyOnly(retryTargets?: PlatformTarget[]): Promise<void> {
    if (busyAction !== null) return;
    const frozen: Extract<FrozenConfirmationAction, { kind: 'apply' }> = {
      kind: 'apply',
      requestId: mutationSeqRef.current + 1,
      identity: layerIdentity,
      sourceId,
      pluginName,
      contextQuery: cloneValue(contextQuery),
      platform: selectedPlatform,
      targets: retryTargets ? [...retryTargets] : undefined,
    };
    await submitApplyRequest(frozen, false);
  }

  async function executeResetLayer(): Promise<void> {
    if (busyAction !== null) return;
    setResetConfirmOpen(false);
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    const myMutationSeq = ++mutationSeqRef.current;
    const requestIdentity = layerIdentity;

    setBusyAction('reset');
    wipeSensitivePlaintext();
    try {
      const receipt = await apiClient.resetPluginConfig(
        sourceId,
        pluginName,
        {
          ...contextQuery,
          yes: true,
          ...(selectedPlatform ? { platform: selectedPlatform } : {}),
        },
      );
      if (
        !mountedRef.current
        || controller.signal.aborted
        || myMutationSeq !== mutationSeqRef.current
        || activeIdentityRef.current !== requestIdentity
      ) {
        return;
      }
      setSensitiveDrafts({});
      const banner = buildReceiptBanner(receipt, 'reset');
      setReceiptBanner(banner);
      await loadConfig({ preserveDraft: false });
      if (
        !mountedRef.current
        || myMutationSeq !== mutationSeqRef.current
        || activeIdentityRef.current !== requestIdentity
      ) {
        return;
      }
      await onRefreshPlugins();
    } catch (err) {
      if (
        !mountedRef.current
        || controller.signal.aborted
        || myMutationSeq !== mutationSeqRef.current
        || activeIdentityRef.current !== requestIdentity
      ) {
        return;
      }
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      const latestM = getMessages(latestLocaleRef.current);
      setReceiptBanner({
        kind: 'error',
        savedOk: false,
        agents: [],
        retryableTargets: [],
        diagnostics: [
          {
            code,
            severity: 'error',
            message: code === 'writeInProgress' ? latestM.errWriteInProgress : latestM.errRequestFailed,
          },
        ],
      });
    } finally {
      if (mountedRef.current && myMutationSeq === mutationSeqRef.current) {
        setBusyAction(null);
      }
    }
  }

  function renderTopLevelFieldRow(key: string): ReactElement | null {
    const field = fields[key];
    if (!field) return null;
    const entry = entriesByKey[key];
    const fieldDirty = dirtyKeySet.has(key);
    const storedHere = isStoredInCurrentLayer(entry, selectedLayer);
    const canRestore = storedHere || fieldDirty;

    if (field.sensitive) {
      return (
        <SensitiveFieldRow
          key={key}
          fieldKey={key}
          field={field}
          entry={entry}
          draft={sensitiveDrafts[key] ?? { mode: 'keep' }}
          isCommonLayer={isCommonLayer}
          canClear={storedHere}
          error={visibleValidationErrors[key]}
          locale={locale}
          onChange={(nextDraft) => {
            setSensitiveDrafts((prev) => ({ ...prev, [key]: nextDraft }));
          }}
        />
      );
    }

    if (isCommonLayer && field.platformOnly) {
      return (
        <div key={key} className={styles.settingRowStacked}>
          <div className={styles.settingTitleLine}>
            <span className={styles.settingTitle}>{field.title ?? key}</span>
          </div>
          <div className={styles.platformGate}>
            <p className={styles.platformGateText}>{cm.platformOnlyTitle}</p>
            <div className={styles.platformSwitchBtns}>
              {availablePlatforms.slice(0, 3).map((target) => (
                <button
                  key={target}
                  type="button"
                  className={styles.textAction}
                  onClick={() => requestLayerSwitch(target)}
                >
                  {cm.platformOnlySwitchTo} {TARGET_DISPLAY_NAMES[target][locale]}
                </button>
              ))}
            </div>
          </div>
        </div>
      );
    }

    if (field.type === 'set') {
      return (
        <div key={key} className={styles.settingRowStacked}>
          <div className={styles.settingTitleLine}>
            <span className={styles.settingTitle}>{field.title ?? key}</span>
            <ProvenanceInline
              entry={entry}
              isDirty={fieldDirty}
              isCommonLayer={isCommonLayer}
              canRestore={canRestore}
              locale={locale}
              onRestore={() => restoreField(key)}
            />
          </div>
          <SetFieldControl
            fieldPath={key}
            field={field}
            label={field.title ?? key}
            value={draftValues[key]}
            error={visibleValidationErrors[key]}
            locale={locale}
            onChange={(next) => updateFieldDraft(key, next)}
            onOpenSuggestions={(spec) => setSuggestionsTarget(spec)}
          />
        </div>
      );
    }

    if (field.type === 'object' && field.properties) {
      const objVal = isRecord(draftValues[key]) ? draftValues[key] : null;
      return (
        <div key={key} className={styles.settingRowStacked}>
          <div className={styles.settingTitleLine}>
            <span className={styles.settingTitle}>{field.title ?? key}</span>
            <ProvenanceInline
              entry={entry}
              isDirty={fieldDirty}
              isCommonLayer={isCommonLayer}
              canRestore={canRestore}
              locale={locale}
              onRestore={() => restoreField(key)}
            />
          </div>
          {field.description ? <p className={styles.settingDesc}>{field.description}</p> : null}
          {objVal || field.required ? (
            <ObjectPropertiesEditor
              objectPath={key}
              objectSchema={field}
              value={objVal ?? {}}
              isCommonLayer={isCommonLayer}
              locale={locale}
              validationErrors={visibleValidationErrors}
              localValues={draftValues}
              externalPluginValues={externalPluginValues}
              availablePlatforms={availablePlatforms}
              onSwitchPlatform={(target) => requestLayerSwitch(target)}
              onChange={(nextObj) => updateFieldDraft(key, nextObj)}
              onOpenSuggestions={(spec) => setSuggestionsTarget(spec)}
            />
          ) : (
            <div>
              <button
                type="button"
                className="btn btn-soft"
                onClick={() => updateFieldDraft(key, createEmptyObjectFromSchema(field))}
              >
                <Icon name="plus" size="xs" />
                <span>{cm.configureObjectBtn}</span>
              </button>
            </div>
          )}
        </div>
      );
    }

    if (field.type === 'object' && field.additionalProperties) {
      return (
        <div key={key} className={styles.settingRowStacked}>
          <div className={styles.settingTitleLine}>
            <span className={styles.settingTitle}>{field.title ?? key}</span>
            <ProvenanceInline
              entry={entry}
              isDirty={fieldDirty}
              isCommonLayer={isCommonLayer}
              canRestore={canRestore}
              locale={locale}
              onRestore={() => restoreField(key)}
            />
          </div>
          <KvObjectControl
            key={key}
            fieldPath={key}
            label={field.title ?? key}
            description={field.description}
            valueSchema={typeof field.additionalProperties === 'object' ? field.additionalProperties : undefined}
            value={isRecord(draftValues[key]) ? (draftValues[key] as Record<string, unknown>) : undefined}
            error={visibleValidationErrors[key]}
            validationErrors={visibleValidationErrors}
            locale={locale}
            onChange={(next) => updateFieldDraft(key, Object.keys(next).length > 0 ? next : undefined)}
          />
        </div>
      );
    }

    if (field.type === 'array' && field.items && field.items.type !== 'object') {
      const itemType =
        field.items.type === 'number' || field.items.type === 'boolean'
          ? field.items.type
          : 'string';
      return (
        <div key={key} className={styles.settingRowStacked}>
          <div className={styles.settingTitleLine}>
            <span className={styles.settingTitle}>{field.title ?? key}</span>
            <ProvenanceInline
              entry={entry}
              isDirty={fieldDirty}
              isCommonLayer={isCommonLayer}
              canRestore={canRestore}
              locale={locale}
              onRestore={() => restoreField(key)}
            />
          </div>
          <ScalarArrayControl
            label={field.title ?? key}
            description={field.description}
            itemType={itemType}
            value={draftValues[key]}
            error={visibleValidationErrors[key]}
            locale={locale}
            onChange={(next) => updateFieldDraft(key, next)}
          />
        </div>
      );
    }

    return (
      <div key={key} className={styles.settingRow}>
        <div className={styles.settingText}>
          <div className={styles.settingTitleLine}>
            <span className={styles.settingTitle}>{field.title ?? key}</span>
            <ProvenanceInline
              entry={entry}
              isDirty={fieldDirty}
              isCommonLayer={isCommonLayer}
              canRestore={canRestore}
              locale={locale}
              onRestore={() => restoreField(key)}
            />
          </div>
          {field.description ? <p className={styles.settingDesc}>{field.description}</p> : null}
        </div>
        <div className={styles.settingControl}>
          <ScalarFieldControl
            fieldPath={key}
            field={field}
            label={field.title ?? key}
            value={draftValues[key]}
            localValues={draftValues}
            externalPluginValues={externalPluginValues}
            error={visibleValidationErrors[key]}
            locale={locale}
            onChange={(next) => updateFieldDraft(key, next)}
            onOpenSuggestions={(spec) => setSuggestionsTarget(spec)}
          />
        </div>
      </div>
    );
  }

  function renderAgentStatusLabel(status: ConfigReceiptBanner['agents'][number]['status']): string {
    switch (status) {
      case 'applied':
        return cm.agentStateApplied;
      case 'unconfirmed':
        return cm.agentStateUnconfirmed;
      case 'partial':
        return cm.agentStatePartial;
      case 'blocked':
        return cm.agentStateBlocked;
      case 'skipped':
        return cm.agentStateSkipped;
      case 'failed':
      default:
        return cm.agentStateFailed;
    }
  }

  function formatSkipReason(reason: string | undefined): string {
    switch (reason) {
      case 'noVisibleTarget':
        return cm.receiptSkipNoVisibleTarget;
      case 'noEffectiveConfigChange':
      case 'noConfigChange':
        return cm.receiptSkipNoChange;
      case 'notRequested':
        return cm.receiptSkipNotRequested;
      default:
        return reason ? `${cm.receiptSkipGenericPrefix}${reason}` : cm.receiptSkipNoVisibleTarget;
    }
  }

  const fallbackLangNote = shouldShowOriginalLanguageNote(locale, schemaData?.i18n)
    ? formatOriginalLanguageNote(locale, schemaData?.i18n?.defaultLocale)
    : null;

  const confirmSensitiveKeys =
    pendingConfirm?.action.kind === 'patch' ? pendingConfirm.action.sensitiveKeys : [];
  const confirmSensitiveComplete = confirmSensitiveKeys.every(
    (k) => Boolean(confirmSensitiveInputs[k] && confirmSensitiveInputs[k]!.length > 0),
  );

  return (
    <section className={styles.wrap} aria-label={pluginDisplayName}>
      {/* Light Breadcrumb */}
      <nav className={styles.breadcrumb} aria-label={cm.breadcrumbConfigure}>
        <button
          type="button"
          className={styles.backBtn}
          aria-label={globalM.configBreadcrumbBack}
          disabled={busyAction !== null}
          onClick={requestBack}
        >
          <Icon name="arrowLeft" size="xs" />
          <span>{cm.breadcrumbInstalled}</span>
        </button>
        <span className={styles.sep} aria-hidden="true">/</span>
        <span className={styles.crumbName}>{pluginDisplayName}</span>
        <span className={styles.sep} aria-hidden="true">/</span>
        <span className={styles.current}>{cm.breadcrumbConfigure}</span>
      </nav>

      {/* Workspace Header + Top-Right Layer Selector */}
      <header className={styles.wsHeader}>
        <div className={styles.wsIdentity}>
          <span className={styles.wsIcon} aria-hidden="true">
            <Icon name={iconForPlugin(pluginName, pluginKind)} size="plugin" />
          </span>
          <div className={styles.wsTitleGroup}>
            <h1 className={styles.title}>{pluginDisplayName}</h1>
            <p className={styles.meta}>
              <span>{pluginId}</span>
              {fallbackLangNote ? <span className={styles.fallbackLang}> {fallbackLangNote}</span> : null}
            </p>
          </div>
        </div>

        <div className={styles.layerControl}>
          {pluginKind === 'command' ? (
            <span className={styles.layerNote}>{cm.commandPluginLayerNote}</span>
          ) : (
            <>
              <label htmlFor="config-layer-select" className={styles.layerLabel}>
                {cm.appliesToLabel}
              </label>
              <div className={`select-wrap ${styles.layerSelectWrap}`}>
                <select
                  id="config-layer-select"
                  className={`select ${styles.layerSelect}`}
                  value={selectedLayer}
                  disabled={busyAction !== null}
                  onChange={(e) => requestLayerSwitch(e.target.value as ConfigLayerSelection)}
                >
                  <option value="all">{cm.allAgentsOption}</option>
                  {availablePlatforms.map((target) => (
                    <option key={target} value={target}>
                      {TARGET_DISPLAY_NAMES[target][locale]}
                    </option>
                  ))}
                </select>
                <Icon name="chevronDown" size="xs" className="select-chevron" />
              </div>
            </>
          )}

          {hasStoredInLayer || loadFailure?.kind === 'store-corrupted' ? (
            <button
              type="button"
              className="btn btn-quiet"
              disabled={busyAction !== null}
              onClick={() => setResetConfirmOpen(true)}
            >
              <ConfigIcon name="rotateCcw" size={13} />
              <span>{cm.resetLayerBtn}</span>
            </button>
          ) : null}
        </div>
      </header>

      {/* Receipt / Feedback Banner (rendered ONLY after save / apply / reset / error) */}
      {receiptBanner ? (
        <div
          role="status"
          className={
            receiptBanner.kind === 'saved-applied' || receiptBanner.kind === 'reset-done'
              ? `${styles.receiptBar} ${styles.receiptOk}`
              : receiptBanner.kind === 'error'
                ? `${styles.receiptBar} ${styles.receiptDanger}`
                : `${styles.receiptBar} ${styles.receiptWarn}`
          }
        >
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              {receiptBanner.kind === 'saved-only'
                ? cm.receiptSavedOnlyTitle
                : receiptBanner.kind === 'saved-applied'
                  ? cm.receiptAppliedAllTitle
                  : receiptBanner.kind === 'saved-skipped'
                    ? cm.receiptAppliedSkippedTitle
                    : receiptBanner.kind === 'saved-partial'
                      ? (receiptBanner.applyState === 'failed'
                          ? cm.receiptAppliedFailedTitle
                          : cm.receiptAppliedPartialTitle)
                      : receiptBanner.kind === 'reset-done'
                        ? cm.resetLayerDone
                        : (receiptBanner.message ?? globalM.outcomeFailed)}
            </div>

            {receiptBanner.kind === 'saved-only' ? (
              <p className={styles.receiptCopy}>{cm.receiptSavedOnlyDesc}</p>
            ) : null}

            {receiptBanner.kind === 'saved-skipped' ? (
              <p className={styles.receiptCopy}>{formatSkipReason(receiptBanner.applyReason)}</p>
            ) : null}

            {receiptBanner.kind === 'saved-partial' ? (
              <p className={styles.receiptCopy}>{cm.receiptSavedRetainedNote}</p>
            ) : null}

            {receiptBanner.agents.length > 0 ? (
              <div className={styles.receiptAgents}>
                {receiptBanner.agents.map((agent) => (
                  <span
                    key={agent.target}
                    className={
                      agent.status === 'applied'
                        ? `${styles.agentState} ${styles.agentOk}`
                        : agent.status === 'skipped'
                          ? styles.agentState
                          : `${styles.agentState} ${styles.agentWarn}`
                    }
                  >
                    <span
                      className={
                        agent.status === 'applied'
                          ? `${styles.dot} ${styles.dotAccent}`
                          : agent.status === 'failed' || agent.status === 'blocked'
                            ? `${styles.dot} ${styles.dotDanger}`
                            : `${styles.dot} ${styles.dotAmber}`
                      }
                      aria-hidden="true"
                    />
                    <span>
                      {TARGET_DISPLAY_NAMES[agent.target][locale]} · {renderAgentStatusLabel(agent.status)}
                    </span>
                  </span>
                ))}
              </div>
            ) : null}

            {receiptBanner.diagnostics.length > 0 ? (
              <ul className={styles.diagList}>
                {receiptBanner.diagnostics.map((d, idx) => (
                  <li key={`${d.code}-${idx}`}>
                    <span className={styles.diagCode}>{d.code}</span>
                    {d.subject?.field ? ` (${d.subject.field})` : ''}: {d.message}
                  </li>
                ))}
              </ul>
            ) : null}

            {receiptBanner.otherProjectsMayRequireSync ? (
              <p className={styles.receiptCopy}>{cm.receiptOtherProjectsNote}</p>
            ) : null}
          </div>

          <div className={styles.receiptActions}>
            {receiptBanner.kind === 'saved-only' ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyAction !== null}
                onClick={() => void executeApplyOnly()}
              >
                {busyAction === 'apply' ? cm.btnApplying : cm.btnApplyNow}
              </button>
            ) : null}

            {receiptBanner.retryableTargets.length > 0 ? (
              <button
                type="button"
                className="btn btn-amber-soft"
                disabled={busyAction !== null}
                onClick={() => void executeApplyOnly(receiptBanner.retryableTargets)}
              >
                {busyAction === 'apply' ? cm.btnApplying : cm.btnRetryApply}
              </button>
            ) : null}

            <button
              type="button"
              className="icon-btn"
              aria-label={cm.btnDismiss}
              onClick={() => setReceiptBanner(null)}
            >
              <Icon name="close" size="xs" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Main Content Area: Loading / Corrupted / Unavailable / Active Section */}
      {loading ? (
        <p className={styles.loadingCopy}>{cm.loadingConfig}</p>
      ) : loadFailure ? (
        <div className={styles.recoveryBox} role="alert">
          <h2 className={styles.recoveryTitle}>
            {loadFailure.kind === 'store-corrupted' ? cm.errorCorruptTitle : cm.errorSchemaTitle}
          </h2>
          <p className={styles.recoveryDesc}>
            {loadFailure.kind === 'store-corrupted' ? cm.errorCorruptDesc : cm.errorSchemaDesc}
          </p>
          {loadFailure.code ? (
            <p className={styles.recoveryCode}>
              {cm.errorDiagnosticsLabel}: <code className={styles.monoCode}>{loadFailure.code}</code>
            </p>
          ) : null}
          <div className={styles.emptyActions}>
            {loadFailure.kind === 'store-corrupted' ? (
              <button
                type="button"
                className="btn btn-danger"
                disabled={busyAction !== null}
                onClick={() => setResetConfirmOpen(true)}
              >
                {cm.resetLayerBtn}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-soft"
                onClick={() => void loadConfig({ preserveDraft: false })}
              >
                {cm.btnRetryLoad}
              </button>
            )}
            <button type="button" className="btn btn-quiet" onClick={requestBack}>
              {cm.btnReturn}
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Underline Section Navigation (zero pill walls; omitted for lightweight / single-section plugins) */}
          {showTabs ? (
            <div className={styles.sectionTabs} role="tablist" aria-label={cm.breadcrumbConfigure}>
              {sections.map((section) => {
                const selected = section.id === activeSection?.id;
                const count = countSectionItems(section, fields, draftValues, isCommonLayer);
                const hasError = section.fieldKeys.some((k) =>
                  Object.keys(visibleValidationErrors).some((p) => p === k || p.startsWith(`${k}.`)),
                );
                return (
                  <button
                    key={section.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={styles.secTab}
                    onClick={() => setActiveSectionId(section.id)}
                  >
                    <span>{section.title}</span>
                    {count !== null ? <span className={styles.tabCount}>{count}</span> : null}
                    {hasError ? <span className="status-dot status-dot-danger" aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* Active Section Panel */}
          {activeSection ? (
            <KvDraftContext.Provider value={kvDraftStore}>
              <fieldset
                key={`${resetSignal}:${draftResetGen}`}
                disabled={busyAction !== null}
                className={styles.formFieldset}
              >
                <div role={showTabs ? 'tabpanel' : undefined} className={styles.sectionPanel}>
                  {activeSection.kind === 'collection' && activeSection.primaryFieldKey ? (
                    <CollectionSection
                      fieldKey={activeSection.primaryFieldKey}
                      field={fields[activeSection.primaryFieldKey]!}
                      entry={entriesByKey[activeSection.primaryFieldKey]}
                      value={draftValues[activeSection.primaryFieldKey]}
                      isDirty={dirtyKeySet.has(activeSection.primaryFieldKey)}
                      canRestore={
                        isStoredInCurrentLayer(entriesByKey[activeSection.primaryFieldKey], selectedLayer)
                        || dirtyKeySet.has(activeSection.primaryFieldKey)
                      }
                      isCommonLayer={isCommonLayer}
                      presentation={presentation}
                      locale={locale}
                      validationErrors={visibleValidationErrors}
                      localValues={draftValues}
                      externalPluginValues={externalPluginValues}
                      availablePlatforms={availablePlatforms}
                      onSwitchPlatform={(target) => requestLayerSwitch(target)}
                      onChange={(nextVal) => updateFieldDraft(activeSection.primaryFieldKey!, nextVal)}
                      onRestore={() => restoreField(activeSection.primaryFieldKey!)}
                      onOpenSuggestions={(spec) => setSuggestionsTarget(spec)}
                    />
                  ) : (
                    <div className={styles.settingList}>
                      {activeSection.fieldKeys.map((key) => renderTopLevelFieldRow(key))}
                    </div>
                  )}
                </div>
              </fieldset>
            </KvDraftContext.Provider>
          ) : null}
        </>
      )}

      {/* Dirty-Only Floating Bottom Action Bar */}
      {isDirty && !loadFailure ? (
        <div
          className={styles.dirtyBar}
          role="region"
          aria-label={cm.dirtyRegionAria}
        >
          <span className={styles.dirtyText}>
            <span className={`${styles.dot} ${styles.dotAccent}`} aria-hidden="true" />
            <span>
              {effectiveChangeCount === 1
                ? cm.dirtyCountSingle
                : `${effectiveChangeCount} ${cm.dirtyCountMany}`}
            </span>
          </span>
          <div className={styles.dirtyActions}>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={busyAction !== null}
              onClick={handleDiscard}
            >
              {cm.btnDiscard}
            </button>
            <button
              type="button"
              className="btn btn-soft"
              disabled={busyAction !== null}
              onClick={() => void executePatch(false)}
            >
              {busyAction === 'save' ? cm.btnSaving : cm.btnSaveOnly}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busyAction !== null}
              onClick={() => void executePatch(true)}
            >
              {busyAction === 'apply' ? cm.btnApplying : cm.btnSaveAndApply}
            </button>
          </div>
        </div>
      ) : null}

      {/* Single-Layer Dirty Lock Confirmation Dialog */}
      <ModalDialog
        open={Boolean(pendingNav)}
        title={cm.dirtySwitchTitle}
        closeLabel={cm.close}
        onClose={() => setPendingNav(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setPendingNav(null)}
            >
              {cm.dirtySwitchStay}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={confirmPendingNavigation}
            >
              {cm.dirtySwitchDiscard}
            </button>
          </>
        }
      >
        <p className="modal-copy">{cm.dirtySwitchDesc}</p>
      </ModalDialog>

      {/* Reset Layer Confirmation Dialog */}
      <ModalDialog
        open={resetConfirmOpen}
        title={cm.resetLayerConfirmTitle}
        closeLabel={cm.close}
        onClose={() => setResetConfirmOpen(false)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setResetConfirmOpen(false)}
            >
              {cm.cancel}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void executeResetLayer()}
            >
              {cm.resetLayerConfirmAction}
            </button>
          </>
        }
      >
        <p className="modal-copy">{cm.resetLayerConfirmDesc}</p>
      </ModalDialog>

      {/* Confirmation Required Dialog (deleting outputs / shared impact) */}
      <ModalDialog
        open={Boolean(pendingConfirm)}
        title={cm.confirmApplyTitle}
        closeLabel={cm.close}
        onClose={() => {
          setConfirmSensitiveInputs({});
          setPendingConfirm(null);
        }}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => {
                setConfirmSensitiveInputs({});
                setPendingConfirm(null);
              }}
            >
              {cm.cancel}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!confirmSensitiveComplete || busyAction !== null}
              onClick={() => {
                const action = pendingConfirm?.action;
                const reentered = { ...confirmSensitiveInputs };
                setConfirmSensitiveInputs({});
                setPendingConfirm(null);
                if (!action || activeIdentityRef.current !== action.identity) return;
                if (action.kind === 'patch') {
                  void submitPatchRequest(action, reentered, true);
                } else {
                  void submitApplyRequest(action, true);
                }
              }}
            >
              {cm.confirmApplyAction}
            </button>
          </>
        }
      >
        <p className="modal-copy">{cm.confirmApplyDesc}</p>
        {pendingConfirm?.confirmation.effects.length ? (
          <ul className={styles.effectList}>
            {pendingConfirm.confirmation.effects.map((effect, idx) => (
              <li key={`${effect.code}-${idx}`}>{effect.message}</li>
            ))}
          </ul>
        ) : null}
        {confirmSensitiveKeys.length > 0 ? (
          <div className={styles.confirmSensitiveBlock}>
            <p className="field-hint">{cm.confirmSensitiveReenterNotice}</p>
            {confirmSensitiveKeys.map((sKey) => {
              const sLabel = fields[sKey]?.title ?? sKey;
              const inputId = `confirm-sensitive-${sKey}`;
              return (
                <div key={sKey} className="field">
                  <label htmlFor={inputId} className="field-label">
                    {sLabel}
                  </label>
                  <input
                    id={inputId}
                    type="password"
                    className="input"
                    autoComplete="new-password"
                    placeholder={cm.confirmSensitiveReenterPlaceholder}
                    value={confirmSensitiveInputs[sKey] ?? ''}
                    onChange={(e) =>
                      setConfirmSensitiveInputs((prev) => ({ ...prev, [sKey]: e.target.value }))
                    }
                  />
                </div>
              );
            })}
          </div>
        ) : null}
      </ModalDialog>

      {/* Async Suggestions Modal */}
      <SuggestionsModal
        target={suggestionsTarget}
        sourceId={sourceId}
        pluginName={pluginName}
        activeContext={activeContext}
        platform={selectedPlatform}
        locale={locale}
        apiClient={apiClient}
        onClose={() => setSuggestionsTarget(null)}
      />
    </section>
  );
}
