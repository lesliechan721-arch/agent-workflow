import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import type { ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import type { ContextQuery, UiLocale } from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { computeAddableLayers, probeUnprobedPluginLayers, type ConfigurableLayers } from './profileEditorModel.ts';
import { formatLayerLabel } from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

interface Props {
  open: boolean;
  saving: boolean;
  locale: UiLocale;
  apiClient: ApiClient;
  contextQuery: ContextQuery;
  pluginSummaries: readonly PluginSummaryView[];
  includedLayers: readonly string[];
  configurableLayersByPlugin: ConfigurableLayers;
  onLayersDiscovered: (updates: ConfigurableLayers) => void;
  onAddLayer: (key: string) => void;
  onClose: () => void;
}

export function ProfileAddLayerModal({
  open, saving, locale, apiClient, contextQuery, pluginSummaries, includedLayers,
  configurableLayersByPlugin, onLayersDiscovered, onAddLayer, onClose,
}: Props): ReactElement {
  const pm = getProfileMessages(locale);
  const [loading, setLoading] = useState(false);
  const [probeNonce, setProbeNonce] = useState(0);
  const [unverifiedPlugins, setUnverifiedPlugins] = useState<string[]>([]);
  const [degradedCommonPluginIds, setDegradedCommonPluginIds] = useState<ReadonlySet<string>>(() => new Set());
  // Read latest cache and callback via refs so landing results never restarts the probe.
  const knownLayers = useRef(configurableLayersByPlugin);
  knownLayers.current = configurableLayersByPlugin;
  const onLayersDiscoveredRef = useRef(onLayersDiscovered);
  onLayersDiscoveredRef.current = onLayersDiscovered;

  useEffect(() => {
    if (!open) return;
    const unprobed = pluginSummaries.filter(s => !knownLayers.current.has(s.item.pluginId));
    setLoading(unprobed.length > 0);
    setUnverifiedPlugins([]);
    setDegradedCommonPluginIds(new Set());
    if (!unprobed.length) return;

    const controller = new AbortController();
    const { signal } = controller;
    void probeUnprobedPluginLayers(unprobed, { apiClient, contextQuery, locale, signal }).then(result => {
      if (signal.aborted) return;
      if (result.updates.size) onLayersDiscoveredRef.current(result.updates);
      setDegradedCommonPluginIds(result.degradedCommonIds);
      setUnverifiedPlugins(result.unverifiedPluginNames);
      setLoading(false);
    });
    return () => controller.abort();
  }, [open, probeNonce, pluginSummaries, apiClient, contextQuery, locale]);

  const addableLayers = useMemo(
    () => computeAddableLayers(includedLayers, pluginSummaries, configurableLayersByPlugin, degradedCommonPluginIds),
    [includedLayers, pluginSummaries, configurableLayersByPlugin, degradedCommonPluginIds],
  );

  return (
    <ModalDialog
      open={open}
      title={pm.editorAddLayerTitle}
      closeLabel={pm.close}
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {pm.close}
        </button>
      }
    >
      <p className="modal-copy">{pm.editorAddLayerDesc}</p>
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
          {addableLayers.length === 0 ? (
            unverifiedPlugins.length === 0 ? (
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
                  onClick={() => onAddLayer(item.key)}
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
  );
}
