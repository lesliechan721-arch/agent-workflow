import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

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
  ConfigProfileCaptureSpecDto,
  ConfigProfileLayer,
  PlatformTarget,
  TargetAvailabilityEntry,
  UiLocale,
} from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import type { ConfigFieldEntry, ConfigGetData, ConfigSchemaData } from '../config/configTypes.ts';
import {
  formatDiffValue,
  formatLayerLabel,
  formatProfileDiagnosticMessage,
  isValidProfileId,
  makeLayerKey,
  suggestProfileIdFromName,
} from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

interface CaptureFieldOption {
  key: string;
  title: string;
  storedHere: boolean;
  storedValue?: unknown;
}

interface CaptureSensitiveField {
  key: string;
  title: string;
  platformOnly: boolean;
}

interface CaptureLayerOption {
  layer: ConfigProfileLayer;
  layerKey: string;
  hasStored: boolean;
  fields: CaptureFieldOption[];
  sensitiveFields: CaptureSensitiveField[];
}

interface CapturePluginOption {
  pluginId: string;
  displayName: string;
  layers: CaptureLayerOption[];
}

interface ExcludedSensitiveNote {
  pluginDisplayName: string;
  layer: ConfigProfileLayer;
  fieldTitle: string;
}

const CAPTURE_INSPECT_CONCURRENCY = 4;

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!signal.aborted) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        await worker(items[index]!);
      }
    }),
  );
}

function extractCaptureLayerOption(
  summary: PluginSummaryView,
  layer: ConfigProfileLayer,
  sData: ConfigSchemaData,
  gData: ConfigGetData,
): CaptureLayerOption | null {
  if (!sData.fields || Object.keys(sData.fields).length === 0) return null;

  const entryByKey = new Map<string, ConfigFieldEntry>();
  for (const entry of gData.fields ?? []) {
    entryByKey.set(entry.key, entry);
  }

  const nonSensitiveFields: CaptureFieldOption[] = [];
  const sensitiveFields: CaptureSensitiveField[] = [];
  let hasStored = false;
  for (const [key, field] of Object.entries(sData.fields)) {
    if (layer === 'common' && field.platformOnly) continue;
    const entry = entryByKey.get(key);
    const storedHere =
      layer === 'common'
        ? entry?.storedSourceLayer === 'common'
        : entry?.storedSourceLayer === 'platform';
    if (storedHere) hasStored = true;
    if (field.sensitive) {
      sensitiveFields.push({
        key,
        title: field.title ?? key,
        platformOnly: Boolean(field.platformOnly),
      });
      continue;
    }
    nonSensitiveFields.push({
      key,
      title: field.title ?? key,
      storedHere,
      storedValue: storedHere ? (entry?.storedValue ?? entry?.effectiveValue) : undefined,
    });
  }

  if (nonSensitiveFields.length === 0) return null;
  return {
    layer,
    layerKey: makeLayerKey(summary.item.pluginId, layer),
    hasStored,
    fields: nonSensitiveFields,
    sensitiveFields,
  };
}

export interface ProfileCaptureModalProps {
  open: boolean;
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  targets: readonly TargetAvailabilityEntry[];
  pluginSummaries: readonly PluginSummaryView[];
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  onSaved: (profileId: string) => Promise<void>;
}

export function ProfileCaptureModal({
  open,
  activeContext,
  locale,
  apiClient,
  pluginSummaries,
  onClose,
  onBusyChange,
  onSaved,
}: ProfileCaptureModalProps): ReactElement | null {
  const pm = getProfileMessages(locale);
  const gm = getMessages(locale);
  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);

  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState('');
  const [profileId, setProfileId] = useState('');
  const [idManuallyEdited, setIdManuallyEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [error, setError] = useState<{ message: string; rawDetails?: string } | null>(null);

  const [pluginOptions, setPluginOptions] = useState<CapturePluginOption[]>([]);
  const [unverifiedPluginNames, setUnverifiedPluginNames] = useState<string[]>([]);
  const [selectedLayers, setSelectedLayers] = useState<Set<string>>(() => new Set());
  const [excludedFields, setExcludedFields] = useState<Set<string>>(() => new Set());

  const mountedRef = useRef(true);

  const pluginDisplayNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of pluginSummaries) {
      map.set(s.item.pluginId, s.displayName);
    }
    return map;
  }, [pluginSummaries]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onBusyChange?.(false);
    };
  }, [onBusyChange]);

  useEffect(() => {
    onBusyChange?.(submitting);
  }, [submitting, onBusyChange]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setName('');
    setProfileId('');
    setIdManuallyEdited(false);
    setDescription('');
    setExcludedFields(new Set());
    setUnverifiedPluginNames([]);

    // Inspect all plugins in authorized active sources (including transitive dependencies
    // and pre-configured uninstalled plugins) so default capture matches CLI `config profile save`.
    const listToInspect = [...pluginSummaries];

    void (async () => {
      const layerSlotsByPlugin: Array<Array<CaptureLayerOption | null>> = listToInspect.map(() => []);
      const platformTasks: Array<{
        pluginIndex: number;
        layerIndex: number;
        summary: PluginSummaryView;
        layer: PlatformTarget;
      }> = [];
      const defaultSelected = new Set<string>();
      const unverifiedPluginIds = new Set<string>();

      // Phase 1: inspect each plugin's common layer first to obtain authoritative configurableLayers.
      await runWithConcurrency(
        listToInspect.map((summary, pluginIndex) => ({ summary, pluginIndex })),
        CAPTURE_INSPECT_CONCURRENCY,
        controller.signal,
        async ({ summary, pluginIndex }) => {
          try {
            const res = await apiClient.getPluginConfig(
              summary.item.sourceId,
              summary.item.name,
              contextQuery,
              locale,
              undefined,
              controller.signal,
            );
            if (res.schema.result.status !== 'success' || res.get.result.status !== 'success') {
              unverifiedPluginIds.add(summary.item.pluginId);
              return;
            }
            const sData = (res.schema.result.data ?? {}) as ConfigSchemaData;
            const gData = (res.get.result.data ?? {}) as ConfigGetData;
            const authLayers = Array.isArray(gData.configurableLayers)
              ? gData.configurableLayers
              : Array.isArray(sData.configurableLayers)
                ? sData.configurableLayers
                : null;

            if (authLayers === null) {
              // Degraded/missing configurableLayers: never fall back to global platform targets.
              // Only inspect/include the confirmed 'common' layer and warn that platform layers could not be verified.
              if (summary.kind !== 'command') {
                unverifiedPluginIds.add(summary.item.pluginId);
              }
              const option = extractCaptureLayerOption(summary, 'common', sData, gData);
              if (option) {
                layerSlotsByPlugin[pluginIndex] = [option];
                if (option.hasStored) defaultSelected.add(option.layerKey);
              }
              return;
            }

            const allowedLayers: ConfigProfileLayer[] = [...authLayers];
            const slots = Array<CaptureLayerOption | null>(allowedLayers.length).fill(null);
            layerSlotsByPlugin[pluginIndex] = slots;

            allowedLayers.forEach((layer, layerIndex) => {
              if (layer === 'common') {
                const option = extractCaptureLayerOption(summary, 'common', sData, gData);
                if (option) {
                  slots[layerIndex] = option;
                  if (option.hasStored) defaultSelected.add(option.layerKey);
                }
              } else {
                platformTasks.push({ pluginIndex, layerIndex, summary, layer });
              }
            });
          } catch {
            unverifiedPluginIds.add(summary.item.pluginId);
          }
        },
      );

      // Phase 2: inspect only authoritative platform layers permitted for each plugin.
      await runWithConcurrency(
        platformTasks,
        CAPTURE_INSPECT_CONCURRENCY,
        controller.signal,
        async ({ pluginIndex, layerIndex, summary, layer }) => {
          try {
            const res = await apiClient.getPluginConfig(
              summary.item.sourceId,
              summary.item.name,
              contextQuery,
              locale,
              layer,
              controller.signal,
            );
            if (res.schema.result.status !== 'success' || res.get.result.status !== 'success') {
              unverifiedPluginIds.add(summary.item.pluginId);
              return;
            }
            const sData = (res.schema.result.data ?? {}) as ConfigSchemaData;
            const gData = (res.get.result.data ?? {}) as ConfigGetData;
            const option = extractCaptureLayerOption(summary, layer, sData, gData);
            if (option) {
              layerSlotsByPlugin[pluginIndex]![layerIndex] = option;
              if (option.hasStored) defaultSelected.add(option.layerKey);
            }
          } catch {
            unverifiedPluginIds.add(summary.item.pluginId);
          }
        },
      );

      if (!mountedRef.current || controller.signal.aborted) return;

      const nextPlugins: CapturePluginOption[] = [];
      listToInspect.forEach((summary, pluginIndex) => {
        const validLayers = layerSlotsByPlugin[pluginIndex]!.filter(
          (l): l is CaptureLayerOption => l !== null,
        );
        if (validLayers.length > 0) {
          nextPlugins.push({
            pluginId: summary.item.pluginId,
            displayName: summary.displayName,
            layers: validLayers,
          });
        }
      });

      nextPlugins.sort((a, b) => {
        const aStored = a.layers.some((l) => l.hasStored) ? 0 : 1;
        const bStored = b.layers.some((l) => l.hasStored) ? 0 : 1;
        if (aStored !== bStored) return aStored - bStored;
        return a.pluginId.localeCompare(b.pluginId);
      });
      const nextUnverified = listToInspect
        .filter((s) => unverifiedPluginIds.has(s.item.pluginId))
        .map((s) => s.displayName);
      setPluginOptions(nextPlugins);
      setUnverifiedPluginNames(nextUnverified);
      // If no layer had stored values yet, keep defaultSelected empty so user explicitly chooses
      setSelectedLayers(defaultSelected);
      setLoading(false);
    })();

    return () => controller.abort();
  }, [open, apiClient, contextQuery, locale, pluginSummaries]);

  const visibleSensitiveNotes = useMemo<ExcludedSensitiveNote[]>(() => {
    const notes: ExcludedSensitiveNote[] = [];
    for (const pl of pluginOptions) {
      const chosenLayers = pl.layers.filter((l) => selectedLayers.has(l.layerKey));
      if (chosenLayers.length === 0) continue;
      const seenSharedKeys = new Set<string>();
      const orderedLayers = [...chosenLayers].sort((a, b) =>
        a.layer === 'common' ? -1 : b.layer === 'common' ? 1 : 0,
      );
      for (const l of orderedLayers) {
        for (const sf of l.sensitiveFields) {
          if (!sf.platformOnly) {
            if (seenSharedKeys.has(sf.key)) continue;
            seenSharedKeys.add(sf.key);
          }
          notes.push({
            pluginDisplayName: pl.displayName,
            layer: l.layer,
            fieldTitle: sf.title,
          });
        }
      }
    }
    return notes;
  }, [pluginOptions, selectedLayers]);

  const selectedFieldCount = useMemo(() => {
    let count = 0;
    for (const pl of pluginOptions) {
      for (const layer of pl.layers) {
        if (!selectedLayers.has(layer.layerKey)) continue;
        for (const f of layer.fields) {
          if (!excludedFields.has(`${layer.layerKey}::${f.key}`)) {
            count += 1;
          }
        }
      }
    }
    return count;
  }, [pluginOptions, selectedLayers, excludedFields]);

  function toggleLayer(layerKey: string): void {
    setSelectedLayers((prev) => {
      const next = new Set(prev);
      if (next.has(layerKey)) next.delete(layerKey);
      else next.add(layerKey);
      return next;
    });
    setError(null);
  }

  function toggleField(fieldToken: string): void {
    setExcludedFields((prev) => {
      const next = new Set(prev);
      if (next.has(fieldToken)) next.delete(fieldToken);
      else next.add(fieldToken);
      return next;
    });
    setError(null);
  }

  async function handleSubmit(): Promise<void> {
    if (submitting) return;
    const trimmedName = name.trim();
    const trimmedId = profileId.trim();
    if (!trimmedName) {
      setError({ message: pm.captureErrNameRequired });
      return;
    }
    if (!isValidProfileId(trimmedId)) {
      setError({ message: pm.captureErrIdInvalid });
      return;
    }
    if (selectedFieldCount === 0) {
      setError({ message: pm.captureErrEmptySelection });
      return;
    }

    const selections: ConfigProfileCaptureSpecDto['selections'] = [];
    for (const pl of pluginOptions) {
      const chosenLayers: ConfigProfileCaptureSpecDto['selections'][number]['layers'] = [];
      for (const layer of pl.layers) {
        if (!selectedLayers.has(layer.layerKey)) continue;
        const included = layer.fields
          .map((f) => f.key)
          .filter((k) => !excludedFields.has(`${layer.layerKey}::${k}`));
        if (included.length === 0) continue;
        if (included.length === layer.fields.length) {
          chosenLayers.push({ layer: layer.layer });
        } else {
          chosenLayers.push({ layer: layer.layer, includeFields: included });
        }
      }
      if (chosenLayers.length > 0) {
        selections.push({ pluginId: pl.pluginId, layers: chosenLayers });
      }
    }

    const spec: ConfigProfileCaptureSpecDto = {
      id: trimmedId,
      name: trimmedName,
      ...(description.trim() ? { description: description.trim() } : {}),
      selections,
    };

    setSubmitting(true);
    setError(null);
    try {
      const res = await apiClient.saveProfile({
        ...contextQuery,
        spec,
      });
      if (!mountedRef.current) return;
      if (res.result.status !== 'success') {
        const firstDiag = res.result.diagnostics?.[0];
        setError({
          message: firstDiag
            ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
            : gm.errRequestFailed,
          rawDetails: firstDiag?.message,
        });
        return;
      }
      await onSaved(trimmedId);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setError({
        message: code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed,
      });
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }

  if (!open) return null;

  return (
    <ModalDialog
      open={open}
      title={pm.captureTitle}
      closeLabel={pm.close}
      wide
      dismissible={!submitting}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-quiet" disabled={submitting} onClick={onClose}>
            {pm.cancel}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading || submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting
              ? pm.captureSubmitting
              : `${pm.captureSubmitPrefix}${selectedFieldCount}${pm.captureSubmitSuffix}`}
          </button>
        </>
      }
    >
      <div className={styles.formStack}>
        <div className="field">
          <label className="field-label" htmlFor="capture-profile-name">
            {pm.captureNameLabel}
          </label>
          <input
            id="capture-profile-name"
            className="input"
            type="text"
            autoComplete="off"
            placeholder={pm.captureNamePlaceholder}
            value={name}
            onChange={(e) => {
              const nextName = e.target.value;
              setName(nextName);
              if (!idManuallyEdited) {
                setProfileId(nextName.trim() ? suggestProfileIdFromName(nextName) : '');
              }
              setError(null);
            }}
          />
        </div>

        <div className="field">
          <label className="field-label" htmlFor="capture-profile-id">
            {pm.captureIdLabel}
          </label>
          <input
            id="capture-profile-id"
            className="input"
            type="text"
            autoComplete="off"
            placeholder={pm.captureIdPlaceholder}
            value={profileId}
            onChange={(e) => {
              setIdManuallyEdited(true);
              setProfileId(e.target.value);
              setError(null);
            }}
          />
          <span className="field-hint">{pm.captureIdHint}</span>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="capture-profile-desc">
            {pm.captureDescLabel}
          </label>
          <input
            id="capture-profile-desc"
            className="input"
            type="text"
            autoComplete="off"
            placeholder={pm.captureDescPlaceholder}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div className="field">
          <span className="field-label">{pm.captureRangeLabel}</span>
          {loading ? (
            <p className="modal-copy">{pm.captureLoading}</p>
          ) : (
            <>
              {unverifiedPluginNames.length > 0 ? (
                <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="alert">
                  <div className={styles.receiptBody}>
                    <div className={styles.receiptTitle}>
                      <Icon name="warning" size="xs" />
                      <span>{pm.captureUnverifiedLayersTitle}</span>
                    </div>
                    <p className={styles.receiptCopy}>
                      {formatProfileMessage(pm.captureUnverifiedLayersDesc, {
                        plugins: unverifiedPluginNames.join(locale === 'zh-CN' ? '、' : ', '),
                      })}
                    </p>
                  </div>
                </div>
              ) : null}
              {pluginOptions.length === 0 ? (
                <p className="modal-copy">{pm.captureNoPlugins}</p>
              ) : (
                <div className={styles.scopeList}>
                  {pluginOptions.map((pl) => (
                    <div key={pl.pluginId} className={styles.scopePluginRow}>
                      <span className={styles.scopePluginTitle}>{pl.displayName}</span>
                      <div className={styles.scopeLayers}>
                        {pl.layers.map((layer) => (
                          <label key={layer.layerKey} className="check-row">
                            <input
                              type="checkbox"
                              checked={selectedLayers.has(layer.layerKey)}
                              onChange={() => toggleLayer(layer.layerKey)}
                            />
                            <span>
                              {formatLayerLabel(layer.layer, locale)} ({layer.fields.length})
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  ))}

                  {visibleSensitiveNotes.map((note, idx) => (
                    <div
                      key={`${note.pluginDisplayName}-${note.layer}-${note.fieldTitle}-${idx}`}
                      className={styles.sensitiveExcluded}
                    >
                      <Icon name="lock" size="xs" />
                      <span>
                        {note.pluginDisplayName} · {formatLayerLabel(note.layer, locale)} · {note.fieldTitle}
                        {locale === 'zh-CN'
                          ? `（${pm.captureSensitiveExcluded}）`
                          : ` (${pm.captureSensitiveExcluded})`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {!loading && pluginOptions.length > 0 ? (
          <details className="quiet-disclosure">
            <summary>
              <Icon name="chevronRight" size="xs" className="chev" />
              <span className="tabular">
                {pm.captureNarrowSummaryPrefix}
                {selectedFieldCount}
                {pm.captureNarrowSummarySuffix}
              </span>
            </summary>
            <div className="disclosure-body">
              {selectedLayers.size === 0 ? (
                <p className="modal-copy">{pm.captureSelectLayerFirst}</p>
              ) : (
                <div className={styles.narrowList}>
                  {pluginOptions.map((pl) =>
                    pl.layers
                      .filter((l) => selectedLayers.has(l.layerKey))
                      .map((layer) => (
                        <div key={layer.layerKey}>
                          <div className={styles.narrowGroupTitle}>
                            {pl.displayName} · {formatLayerLabel(layer.layer, locale)}
                          </div>
                          <div className={styles.narrowFields}>
                            {layer.fields.map((f) => {
                              const token = `${layer.layerKey}::${f.key}`;
                              const checked = !excludedFields.has(token);
                              const preview = f.storedHere
                                ? formatDiffValue(f.storedValue, locale)
                                : pm.badgeUnset;
                              return (
                                <label key={token} className="check-row">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => toggleField(token)}
                                  />
                                  <span>{f.title}</span>
                                  <span className={styles.narrowFieldVal} title={preview}>
                                    {preview}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      )),
                  )}
                </div>
              )}
            </div>
          </details>
        ) : null}

        {error ? (
          <div className="inline-error" role="alert">
            <div>{error.message}</div>
            {error.rawDetails ? (
              <details className="quiet-disclosure">
                <summary>
                  <Icon name="chevronRight" size="xs" className="chev" />
                  <span>{pm.techDetailsTitle}</span>
                </summary>
                <div className="disclosure-body">
                  <p className={styles.receiptCopy}>{error.rawDetails}</p>
                </div>
              </details>
            ) : null}
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}
