import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import type { ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import type { ContextQuery, UiLocale } from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { probeUnprobedPluginLayers, type AddLayerTarget, type ConfigurableLayers } from './profileEditorModel.ts';
import { formatLayerLabel, makeLayerKey } from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

interface Props {
  target: AddLayerTarget;
  saving: boolean;
  locale: UiLocale;
  apiClient: ApiClient;
  contextQuery: ContextQuery;
  pluginSummaries: readonly PluginSummaryView[];
  includedLayers: readonly string[];
  remaining: ConfigurableLayers;
  onLayersDiscovered: (updates: ConfigurableLayers) => void;
  onAddLayer: (key: string) => void;
  onClose: () => void;
}

export function ProfileAddLayerModal({
  target, saving, locale, apiClient, contextQuery, pluginSummaries, includedLayers,
  remaining, onLayersDiscovered, onAddLayer, onClose,
}: Props): ReactElement {
  const pm = getProfileMessages(locale);
  const candidates = useMemo(() => target.kind === 'add-plugin' ? pluginSummaries
    : pluginSummaries.filter(s => s.item.pluginId === target.pluginId), [target, pluginSummaries]);
  const [selectedId, setSelectedId] = useState(target.kind === 'add-agent' ? target.pluginId : null);
  const [loading, setLoading] = useState(true);
  const [probeNonce, setProbeNonce] = useState(0);
  const [unverifiedPlugins, setUnverifiedPlugins] = useState<string[]>([]);
  const [degradedCommonPluginIds, setDegradedCommonPluginIds] = useState<ReadonlySet<string>>(() => new Set());
  // Cache updates must not restart the probe or clear a partial failure.
  const knownLayers = useRef(remaining);
  knownLayers.current = remaining;

  useEffect(() => {
    const unprobed = candidates.filter(s => !knownLayers.current.has(s.item.pluginId));
    setLoading(unprobed.length > 0);
    setUnverifiedPlugins([]);
    setDegradedCommonPluginIds(new Set());
    if (!unprobed.length) return;

    const controller = new AbortController();
    const { signal } = controller;
    // Let a cancelled mount (including StrictMode replay) abort before issuing CLI requests.
    void (async () => {
      await Promise.resolve();
      const result = await probeUnprobedPluginLayers(unprobed, { apiClient, contextQuery, locale, signal });
      if (signal.aborted) return;
      if (result.updates.size) onLayersDiscovered(result.updates);
      setDegradedCommonPluginIds(result.degradedCommonIds);
      setUnverifiedPlugins(result.unverifiedPluginNames);
      setLoading(false);
    })();
    return () => controller.abort();
  }, [probeNonce, candidates, apiClient, contextQuery, locale, onLayersDiscovered]);

  const options = candidates.map(({ item: { pluginId }, displayName }) => {
    const verified = remaining.get(pluginId);
    const offerCommon = degradedCommonPluginIds.has(pluginId) && !includedLayers.includes(makeLayerKey(pluginId, 'common'));
    const directLayer = verified?.length === 1 ? verified[0] : undefined;
    return { pluginId, displayName, directLayer, layers: verified ?? (offerCommon ? ['common' as const] : []) };
  });
  const selected = options.find(option => option.pluginId === selectedId);
  const available = options.filter(option => option.layers.length);
  const title = target.kind === 'add-agent' && selected
    ? formatProfileMessage(pm.editorAddAgent, { plugin: selected.displayName })
    : pm.editorRailAddLayer;

  return (
    <ModalDialog
      open
      title={title}
      closeLabel={pm.close}
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {pm.close}
        </button>
      }
    >
      {selected && target.kind === 'add-plugin' && (
        <button type="button" className="btn btn-quiet" onClick={() => setSelectedId(null)}>
          {pm.editorChoosePlugin}
        </button>
      )}
      <p className="modal-copy" aria-live="polite">
        {target.kind === 'add-agent' ? pm.editorChooseLayer
          : selected ? `${selected.displayName} › ${pm.editorChooseLayer}` : pm.editorChoosePlugin}
      </p>
      {loading ? (
        <p className="modal-copy">{pm.editorAddLayerLoading}</p>
      ) : (
        <>
          {unverifiedPlugins.length > 0 ? (
            <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="alert">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="warning" size="xs" />
                  <span>{pm.editorAddLayerUnverifiedTitle}</span>
                </div>
                <p className={styles.receiptCopy}>
                  {formatProfileMessage(pm.editorAddLayerUnverifiedDesc, {
                    plugins: unverifiedPlugins.join(locale === 'zh-CN' ? '、' : ', '),
                  })}
                </p>
              </div>
              <div className={styles.receiptActions}>
                <button
                  type="button"
                  className="btn btn-soft"
                  onClick={() => setProbeNonce((n) => n + 1)}
                >
                  {pm.retryLoad}
                </button>
              </div>
            </div>
          ) : null}
          {(selected ? selected.layers.length : available.length) === 0 ? (
            unverifiedPlugins.length === 0 && <p className="modal-copy">{pm.editorAddLayerEmpty}</p>
          ) : (
            <div className={styles.addChoices}>
              {selected ? selected.layers.map(layer => (
                <button key={layer} type="button" className={styles.addChoice} disabled={saving}
                  aria-label={formatLayerLabel(layer, locale)}
                  onClick={() => onAddLayer(makeLayerKey(selected.pluginId, layer))}>
                  <span>{formatLayerLabel(layer, locale)}</span>
                  <span className={styles.choiceAction}>{pm.editorAddLayerBtn}</span>
                </button>
              )) : available.map(({ pluginId, displayName, directLayer }) => (
                <button key={pluginId} type="button" className={styles.addChoice} disabled={saving}
                  aria-label={displayName}
                  onClick={() => {
                    if (directLayer) onAddLayer(makeLayerKey(pluginId, directLayer));
                    else setSelectedId(pluginId);
                  }}>
                  <span>{displayName}</span>
                  {directLayer
                    ? <span className={styles.choiceAction}>{formatLayerLabel(directLayer, locale)}</span>
                    : <Icon name="chevronRight" size="sm" />}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </ModalDialog>
  );
}
