import { useMemo, type ReactElement } from 'react';

import { Icon, iconForPlugin } from '../../components/Icons.tsx';
import type { ConfigProfileDocumentDto, ConfigProfileIssueItem, ConfigProfileLayer, Diagnostic, UiLocale } from '../../types.ts';
import { buildRailGroups, type AddLayerTarget, type ConfigurableLayers, type OtherLayerLocalError } from './profileEditorModel.ts';
import {
  countDocumentManagedFields, countSnapshotFields, formatLayerLabel, getLayerSnapshot, splitPluginId, type RedactedFieldCoordinate,
} from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

export function ProfileEditorRail({
  locale, saving, draftDoc, issues, includedLayers, activeLayerKey, pluginDisplayNames,
  validateDiagnostics, unresolvedRedacted, otherLayerLocalErrors, activeHasErrors,
  collapsed, onCollapse, remaining, canOpenAddLayer, onSelectLayer, onRemoveLayer, onOpenAddLayer,
}: {
  locale: UiLocale;
  saving: boolean;
  draftDoc: ConfigProfileDocumentDto;
  issues: readonly ConfigProfileIssueItem[];
  includedLayers: readonly string[];
  activeLayerKey: string | null;
  pluginDisplayNames: ReadonlyMap<string, string>;
  validateDiagnostics: readonly Diagnostic[];
  unresolvedRedacted: readonly RedactedFieldCoordinate[];
  otherLayerLocalErrors: readonly OtherLayerLocalError[];
  activeHasErrors: boolean;
  collapsed: ReadonlySet<string>;
  onCollapse: (pluginId: string, fold: boolean) => void;
  remaining: ConfigurableLayers;
  canOpenAddLayer: boolean;
  onSelectLayer: (key: string) => void;
  onRemoveLayer: (key: string) => void;
  onOpenAddLayer: (target: AddLayerTarget) => void;
}): ReactElement {
  const pm = getProfileMessages(locale);
  const railGroups = useMemo(() => buildRailGroups(includedLayers, pluginDisplayNames), [includedLayers, pluginDisplayNames]);
  const totalManagedCount = countDocumentManagedFields(draftDoc);
  return (
    <aside className={styles.scopeRail} aria-label={pm.editorRailTitle}>
      <div className={styles.scopeRailHead}>
        <span className={styles.scopeRailTitle}>{pm.editorRailTitle}</span>
        <span className={`${styles.diffLayerMeta} tabular`}>
          {totalManagedCount}
          {pm.editorRailItemsSuffix}
        </span>
      </div>

      <div className={styles.scopeRailList}>
        {railGroups.map(({ pluginId, displayName, layers }) => {
          const folded = collapsed.has(pluginId);
          const full = remaining.get(pluginId)?.length === 0;
          const addLabel = full ? `${displayName} · ${pm.editorRailAllAdded}`
            : formatProfileMessage(pm.editorAddAgent, { plugin: displayName });
          const pluginError = validateDiagnostics.some(d => d.subject?.pluginId === pluginId);
          const problems = issues.filter(i => i.pluginId === pluginId);
          const rows = layers.map(({ layer, key }) => ({
            layer, key, isActive: activeLayerKey === key,
            disabled: problems.some(i => i.layer === layer && i.kind === 'layerDisabled'),
            hasError: problems.some(i => i.severity !== 'inactive' && (!i.layer || i.layer === layer))
              || pluginError || (activeLayerKey === key && activeHasErrors)
              || unresolvedRedacted.some(r => r.pluginId === pluginId && r.layer === layer)
              || otherLayerLocalErrors.some(e => e.layerKey === key),
          }));
          const errorDot = <span role="img" aria-label={pm.editorHasErrors} className="status-dot status-dot-danger" />;
          return (
            <section key={pluginId} className={styles.pluginCard}>
              <div className={styles.cardHead}>
                <button type="button" className={styles.foldButton} aria-expanded={!folded}
                  aria-label={displayName} onClick={() => onCollapse(pluginId, !folded)}>
                  <Icon name={folded ? 'chevronRight' : 'chevronDown'} size="xs" />
                  <Icon name={iconForPlugin(splitPluginId(pluginId).pluginName)} size="sm" />
                  <span className={styles.railLayerName} title={displayName}>{displayName}</span>
                  {folded && rows.some(row => row.hasError) && errorDot}
                </button>
                <button type="button" className={styles.addAgent} title={addLabel} aria-label={addLabel}
                  disabled={saving || full || !pluginDisplayNames.has(pluginId)}
                  onClick={() => onOpenAddLayer({ kind: 'add-agent', pluginId })}>
                  <Icon name="plus" size="sm" />
                </button>
              </div>
              {!folded && <div className={styles.layerTree}>
                {rows.map(({ layer, key, isActive, hasError, disabled }) => {
                  const layerLabel = formatLayerLabel(layer, locale);
                  const managedInLayer = countSnapshotFields(getLayerSnapshot(draftDoc, pluginId, layer));
                  return (
                    <div
                      key={key}
                      className={`${styles.railLayerRow} ${isActive ? styles.railLayerRowActive : ''}`}
                    >
                      <button
                        type="button"
                        className={styles.railLayerBtn} data-disabled={disabled}
                        disabled={saving}
                        aria-current={isActive ? 'true' : undefined}
                        aria-label={`${displayName} · ${layerLabel}${disabled ? ' · ' + pm.disabled : ''}`}
                        title={layerLabel}
                        onClick={() => onSelectLayer(key)}
                      >
                        <span className={styles.railLayerLeft}>
                          <Icon name={layer === 'common' ? 'plugins' : 'agents'} size="xs" />
                          <span className={styles.railLayerName}>{layer === 'common' ? <strong>{layerLabel}</strong> : layerLabel}</span>
                          {hasError && errorDot}
                        </span>
                        <span className={`${styles.railLayerCount} tabular`}>{disabled ? pm.disabled : managedInLayer}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.railRemoveBtn}
                        disabled={saving}
                        aria-label={`${pm.editorRailRemoveLayer}: ${displayName} · ${layerLabel}`}
                        title={pm.editorRailRemoveLayer}
                        onClick={() => onRemoveLayer(key)}
                      >
                        <Icon name="close" size="xs" />
                      </button>
                    </div>
                  );
                })}
              </div>}
            </section>
          );
        })}
      </div>

      <button
        type="button"
        className={`btn btn-soft ${styles.railAddBtn}`}
        disabled={saving || !canOpenAddLayer}
        onClick={() => onOpenAddLayer({ kind: 'add-plugin' })}
      >
        <Icon name="plus" size="xs" />
        <span>{!canOpenAddLayer ? pm.editorRailAllAdded : pm.editorRailAddLayer}</span>
      </button>

      <div className={styles.railSensitiveNote}>
        <Icon name="lock" size="xs" />
        <span>{pm.editorRailSensitiveNote}</span>
      </div>
    </aside>
  );
}

export function ProfileEditorLayerHeading({
  locale, saving, activeLayer, pluginName, fieldCount, managedCount, onRemove,
}: {
  locale: UiLocale;
  saving: boolean;
  activeLayer: ConfigProfileLayer;
  pluginName: string;
  fieldCount: number;
  managedCount: number;
  onRemove: () => void;
}): ReactElement {
  const pm = getProfileMessages(locale);
  return (
    <div className={styles.paneHead}>
      <div>
        <h2 className={styles.paneTitle}>
          <span title={pluginName}>{pluginName}</span>
          <span className={styles.separator}>›</span>
          <span>{formatLayerLabel(activeLayer, locale)}</span>
        </h2>
        <p className={`${styles.paneMeta} tabular`}>
          {formatProfileMessage(pm.editorPaneCount, { total: fieldCount, managed: managedCount })}
        </p>
      </div>
      <button type="button" className="btn btn-quiet" disabled={saving} onClick={onRemove}>
        {pm.editorRailRemoveLayer}
      </button>
    </div>
  );
}

export function ProfileEditorEmptyLayers({ locale, disabled, onOpenAddLayer }: {
  locale: UiLocale;
  disabled: boolean;
  onOpenAddLayer: () => void;
}): ReactElement {
  const pm = getProfileMessages(locale);
  return (
    <div className="empty-state">
      <h2 className="empty-title">{pm.editorEmptyLayersTitle}</h2>
      <p className="empty-desc">{pm.editorEmptyLayersDesc}</p>
      <button type="button" className="btn btn-soft" disabled={disabled} onClick={onOpenAddLayer}>
        <Icon name="plus" size="xs" />
        <span>{pm.editorRailAddLayer}</span>
      </button>
    </div>
  );
}
