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
  isValidProfileId,
  makeLayerKey,
  suggestProfileIdFromName,
} from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

interface CaptureFieldOption {
  key: string;
  title: string;
  storedHere: boolean;
  storedValue?: unknown;
}

interface CaptureLayerOption {
  layer: ConfigProfileLayer;
  layerKey: string;
  hasStored: boolean;
  fields: CaptureFieldOption[];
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
  targets,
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
  const [error, setError] = useState<string | null>(null);

  const [pluginOptions, setPluginOptions] = useState<CapturePluginOption[]>([]);
  const [sensitiveNotes, setSensitiveNotes] = useState<ExcludedSensitiveNote[]>([]);
  const [selectedLayers, setSelectedLayers] = useState<Set<string>>(() => new Set());
  const [excludedFields, setExcludedFields] = useState<Set<string>>(() => new Set());

  const mountedRef = useRef(true);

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

  const activePlatforms = useMemo<PlatformTarget[]>(() => {
    const selected = targets.filter((t) => t.selected).map((t) => t.id);
    if (selected.length > 0) return selected;
    return targets.filter((t) => t.availability === 'available').map((t) => t.id);
  }, [targets]);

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

    const candidates = pluginSummaries.filter((s) => s.installedInActiveScope);
    const listToInspect = candidates.length > 0 ? candidates : [...pluginSummaries];

    void (async () => {
      const nextPlugins: CapturePluginOption[] = [];
      const nextSensitive: ExcludedSensitiveNote[] = [];
      const defaultSelected = new Set<string>();

      await Promise.all(
        listToInspect.map(async (summary) => {
          const layersToCheck: ConfigProfileLayer[] =
            summary.kind === 'command' ? ['common'] : ['common', ...activePlatforms];

          const layerResults = await Promise.all(
            layersToCheck.map(async (layer) => {
              try {
                const res = await apiClient.getPluginConfig(
                  summary.item.sourceId,
                  summary.item.name,
                  contextQuery,
                  locale,
                  layer === 'common' ? undefined : layer,
                  controller.signal,
                );
                const sData = (res.schema.result.data ?? {}) as ConfigSchemaData;
                const gData = (res.get.result.data ?? {}) as ConfigGetData;
                if (!sData.fields || Object.keys(sData.fields).length === 0) return null;

                const entryByKey = new Map<string, ConfigFieldEntry>();
                for (const entry of gData.fields ?? []) {
                  entryByKey.set(entry.key, entry);
                }

                const nonSensitiveFields: CaptureFieldOption[] = [];
                let hasStored = false;
                for (const [key, field] of Object.entries(sData.fields)) {
                  if (layer === 'common' && field.platformOnly) continue;
                  if (field.sensitive) {
                    if (layer === 'common' || field.platformOnly) {
                      nextSensitive.push({
                        pluginDisplayName: summary.displayName,
                        layer,
                        fieldTitle: field.title ?? key,
                      });
                    }
                    continue;
                  }
                  const entry = entryByKey.get(key);
                  const storedHere =
                    layer === 'common'
                      ? entry?.storedSourceLayer === 'common'
                      : entry?.storedSourceLayer === 'platform';
                  if (storedHere) hasStored = true;
                  nonSensitiveFields.push({
                    key,
                    title: field.title ?? key,
                    storedHere,
                    storedValue: storedHere ? (entry?.storedValue ?? entry?.effectiveValue) : undefined,
                  });
                }

                if (nonSensitiveFields.length === 0) return null;
                const layerKey = makeLayerKey(summary.item.pluginId, layer);
                if (hasStored) defaultSelected.add(layerKey);
                return {
                  layer,
                  layerKey,
                  hasStored,
                  fields: nonSensitiveFields,
                } satisfies CaptureLayerOption;
              } catch {
                return null;
              }
            }),
          );

          const validLayers = layerResults.filter((l): l is CaptureLayerOption => l !== null);
          if (validLayers.length > 0) {
            nextPlugins.push({
              pluginId: summary.item.pluginId,
              displayName: summary.displayName,
              layers: validLayers,
            });
          }
        }),
      );

      if (!mountedRef.current || controller.signal.aborted) return;
      nextPlugins.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
      setPluginOptions(nextPlugins);
      setSensitiveNotes(nextSensitive);
      // If no layer had stored values yet, keep defaultSelected empty so user explicitly chooses
      setSelectedLayers(defaultSelected);
      setLoading(false);
    })();

    return () => controller.abort();
  }, [open, activePlatforms, apiClient, contextQuery, locale, pluginSummaries]);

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
      setError(pm.captureErrNameRequired);
      return;
    }
    if (!isValidProfileId(trimmedId)) {
      setError(pm.captureErrIdInvalid);
      return;
    }
    if (selectedFieldCount === 0) {
      setError(pm.captureErrEmptySelection);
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
      if (res.result.status === 'failed' || res.result.status === 'blocked') {
        setError(res.result.diagnostics?.[0]?.message ?? gm.errRequestFailed);
        return;
      }
      await onSaved(trimmedId);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setError(code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed);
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
          ) : pluginOptions.length === 0 ? (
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

              {sensitiveNotes.map((note, idx) => (
                <div
                  key={`${note.pluginDisplayName}-${note.layer}-${note.fieldTitle}-${idx}`}
                  className={styles.sensitiveExcluded}
                >
                  <Icon name="lock" size="xs" />
                  <span>
                    {note.pluginDisplayName} · {formatLayerLabel(note.layer, locale)} · {note.fieldTitle}（
                    {pm.captureSensitiveExcluded}）
                  </span>
                </div>
              ))}
            </div>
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
            {error}
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}
