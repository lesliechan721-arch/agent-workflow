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
  deriveConfigSections,
  isRecord,
  isStoredInCurrentLayer,
  needsConfirmation,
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
  SensitiveDraftState,
  SuggestionsModalTarget,
} from './configTypes.ts';
import {
  KvObjectControl,
  ProvenanceInline,
  ScalarArrayControl,
  ScalarFieldControl,
  SensitiveFieldRow,
  SetFieldControl,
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
}

type PendingNavigation =
  | { kind: 'layer'; targetLayer: ConfigLayerSelection }
  | { kind: 'back' };

type PendingConfirmationAction =
  | { kind: 'patch'; apply: boolean }
  | { kind: 'apply'; targets?: PlatformTarget[] };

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
}: ConfigWorkspaceProps): ReactElement {
  const globalM = getMessages(locale);
  const cm = getConfigMessages(locale);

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
    action: PendingConfirmationAction;
    confirmation: Confirmation;
  } | null>(null);
  const [suggestionsTarget, setSuggestionsTarget] = useState<SuggestionsModalTarget | null>(null);

  const loadSeqRef = useRef(0);
  const prevLayerIdentityRef = useRef<string>('');
  const isDirtyRef = useRef(false);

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

  const clearDraftState = useCallback((nextBaseline: Record<string, unknown>) => {
    setBaselineValues(nextBaseline);
    setDraftValues(cloneValue(nextBaseline));
    setUnsetKeys(new Set());
    setTouchedKeys(new Set());
    // Immediately wipe any sensitive input buffers from React memory
    setSensitiveDrafts({});
    setValidationVisible(false);
  }, []);

  const loadConfig = useCallback(
    async (options: { preserveDraft?: boolean; signal?: AbortSignal } = {}) => {
      if (typeof apiClient?.getPluginConfig !== 'function') {
        setLoading(false);
        setSchemaData(null);
        setLoadFailure({
          kind: 'schema-unavailable',
          diagnostics: [{ code: 'configSchemaUnavailable', severity: 'error', message: cm.errorSchemaDesc }],
          code: 'configSchemaUnavailable',
        });
        return;
      }

      const mySeq = ++loadSeqRef.current;
      if (!options.preserveDraft) {
        setLoading(true);
      }

      try {
        const res = await apiClient.getPluginConfig(
          sourceId,
          pluginName,
          contextQuery,
          locale,
          selectedPlatform,
          options.signal,
        );
        if (options.signal?.aborted || mySeq !== loadSeqRef.current) return;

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
          setBaselineValues(nextBaseline);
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
                  locale,
                  selectedPlatform,
                  options.signal,
                );
                if (options.signal?.aborted || mySeq !== loadSeqRef.current) return;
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
        if (options.signal?.aborted || mySeq !== loadSeqRef.current) return;
        const code = err instanceof ApiClientError ? err.code : 'configSchemaUnavailable';
        setLoadFailure({
          kind: CORRUPT_STORE_CODES.has(code) ? 'store-corrupted' : 'schema-unavailable',
          diagnostics: [{ code, severity: 'error', message: cm.errorSchemaDesc }],
          code,
        });
      } finally {
        if (!options.signal?.aborted && mySeq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [
      apiClient,
      clearDraftState,
      cm.errorSchemaDesc,
      contextQuery,
      isCommonLayer,
      locale,
      pluginName,
      selectedPlatform,
      sourceId,
    ],
  );

  // Reload on layer / plugin / context / locale change.
  // If only locale changed while user has unsaved edits, preserve their draft!
  useEffect(() => {
    const controller = new AbortController();
    const sameLayer = prevLayerIdentityRef.current === layerIdentity;
    prevLayerIdentityRef.current = layerIdentity;
    if (!sameLayer) {
      setReceiptBanner(null);
      setSuggestionsTarget(null);
    }
    void loadConfig({
      preserveDraft: sameLayer && isDirtyRef.current,
      signal: controller.signal,
    });
    return () => controller.abort();
  }, [layerIdentity, locale, loadConfig]);

  const fields = schemaData?.fields ?? {};
  const presentation = schemaData?.presentation;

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

  const isDirty = patchInfo.changeCount > 0;
  isDirtyRef.current = isDirty;
  const dirtyKeySet = useMemo(() => new Set(patchInfo.dirtyKeys), [patchInfo.dirtyKeys]);

  const touchedOrStoredKeys = useMemo(() => {
    const set = new Set<string>(touchedKeys);
    for (const [k, entry] of Object.entries(entriesByKey)) {
      if (isStoredInCurrentLayer(entry, selectedLayer)) set.add(k);
    }
    for (const k of patchInfo.dirtyKeys) set.add(k);
    return set;
  }, [touchedKeys, entriesByKey, selectedLayer, patchInfo.dirtyKeys]);

  const validation = useMemo(
    () =>
      validateDraftFields(
        fields,
        draftValues,
        touchedOrStoredKeys,
        sensitiveDrafts,
        isCommonLayer,
        cm,
      ),
    [fields, draftValues, touchedOrStoredKeys, sensitiveDrafts, isCommonLayer, cm],
  );

  const visibleValidationErrors = validationVisible ? validation.byPath : {};
  const hasStoredInLayer = useMemo(
    () => Object.values(entriesByKey).some((entry) => isStoredInCurrentLayer(entry, selectedLayer)),
    [entriesByKey, selectedLayer],
  );

  function updateFieldDraft(key: string, nextVal: unknown): void {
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
    clearDraftState(baselineValues);
    setReceiptBanner(null);
  }

  function requestLayerSwitch(nextLayer: ConfigLayerSelection): void {
    if (nextLayer === selectedLayer) return;
    if (isDirty) {
      setPendingNav({ kind: 'layer', targetLayer: nextLayer });
      return;
    }
    setSensitiveDrafts({});
    setSelectedLayer(nextLayer);
  }

  function requestBack(): void {
    if (isDirty) {
      setPendingNav({ kind: 'back' });
      return;
    }
    setSensitiveDrafts({});
    onBack();
  }

  function confirmPendingNavigation(): void {
    const nav = pendingNav;
    setPendingNav(null);
    setSensitiveDrafts({});
    if (!nav) return;
    if (nav.kind === 'back') {
      onBack();
    } else {
      clearDraftState(baselineValues);
      setSelectedLayer(nav.targetLayer);
    }
  }

  async function executePatch(apply: boolean, yes = false): Promise<void> {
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

    setBusyAction(apply ? 'apply' : 'save');
    try {
      const receipt = await apiClient.patchPluginConfig(sourceId, pluginName, {
        ...contextQuery,
        ...(Object.keys(patchInfo.set).length > 0 ? { set: patchInfo.set } : {}),
        ...(patchInfo.unset.length > 0 ? { unset: patchInfo.unset } : {}),
        ...(selectedPlatform ? { platform: selectedPlatform } : {}),
        apply,
        ...(yes ? { yes: true } : {}),
      });

      if (needsConfirmation(receipt)) {
        const data = (receipt.result.data ?? {}) as ConfigMutationData;
        setPendingConfirm({
          action: { kind: 'patch', apply },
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

      const banner = buildReceiptBanner(receipt, apply ? 'save-and-apply' : 'save-only');
      setReceiptBanner(banner);

      if (banner.savedOk) {
        // Immediately wipe sensitive inputs from React memory
        setSensitiveDrafts({});
        await loadConfig({ preserveDraft: false });
        if (apply) {
          await onRefreshPlugins();
        }
        onSaved();
      }
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setReceiptBanner({
        kind: 'error',
        savedOk: false,
        agents: [],
        retryableTargets: [],
        diagnostics: [{ code, severity: 'error', message: globalM.errRequestFailed }],
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function executeApplyOnly(retryTargets?: PlatformTarget[], yes = false): Promise<void> {
    setBusyAction('apply');
    try {
      const receipt = await apiClient.applyPluginConfig(sourceId, pluginName, {
        ...contextQuery,
        ...(retryTargets && retryTargets.length > 0 ? { targets: retryTargets } : {}),
        ...(selectedPlatform ? { platform: selectedPlatform } : {}),
        ...(yes ? { yes: true } : {}),
      });

      if (needsConfirmation(receipt)) {
        const data = (receipt.result.data ?? {}) as ConfigMutationData;
        setPendingConfirm({
          action: { kind: 'apply', targets: retryTargets },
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
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setReceiptBanner({
        kind: 'error',
        savedOk: false,
        agents: [],
        retryableTargets: retryTargets ?? [],
        diagnostics: [{ code, severity: 'error', message: globalM.errRequestFailed }],
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function executeResetLayer(): Promise<void> {
    setResetConfirmOpen(false);
    setBusyAction('reset');
    try {
      const receipt = await apiClient.resetPluginConfig(sourceId, pluginName, {
        ...contextQuery,
        yes: true,
        ...(selectedPlatform ? { platform: selectedPlatform } : {}),
      });
      setSensitiveDrafts({});
      const banner = buildReceiptBanner(receipt, 'reset');
      setReceiptBanner(banner);
      await loadConfig({ preserveDraft: false });
      await onRefreshPlugins();
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setReceiptBanner({
        kind: 'error',
        savedOk: false,
        agents: [],
        retryableTargets: [],
        diagnostics: [{ code, severity: 'error', message: globalM.errRequestFailed }],
      });
    } finally {
      setBusyAction(null);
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
            label={field.title ?? key}
            description={field.description}
            value={isRecord(draftValues[key]) ? (draftValues[key] as Record<string, unknown>) : undefined}
            error={visibleValidationErrors[key]}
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

  const fallbackLangNote = shouldShowOriginalLanguageNote(locale, schemaData?.i18n)
    ? formatOriginalLanguageNote(locale, schemaData?.i18n?.defaultLocale)
    : null;

  return (
    <section className={styles.wrap} aria-label={pluginDisplayName}>
      {/* Light Breadcrumb */}
      <nav className={styles.breadcrumb} aria-label={cm.breadcrumbConfigure}>
        <button
          type="button"
          className={styles.backBtn}
          aria-label={globalM.configBreadcrumbBack}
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
              {patchInfo.changeCount === 1
                ? cm.dirtyCountSingle
                : `${patchInfo.changeCount} ${cm.dirtyCountMany}`}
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
        onClose={() => setPendingConfirm(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setPendingConfirm(null)}
            >
              {cm.cancel}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                const action = pendingConfirm?.action;
                setPendingConfirm(null);
                if (!action) return;
                if (action.kind === 'patch') {
                  void executePatch(action.apply, true);
                } else {
                  void executeApplyOnly(action.targets, true);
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
