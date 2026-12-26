import { useMemo, type ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import type { ConfigProfileDocumentDto, ConfigProfileLayer, Diagnostic, UiLocale } from '../../types.ts';
import { buildRailGroups, type OtherLayerLocalError } from './profileEditorModel.ts';
import {
  countDocumentManagedFields, countSnapshotFields, formatLayerLabel, getLayerSnapshot, type RedactedFieldCoordinate,
} from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

export function ProfileEditorRail({
  locale, saving, draftDoc, includedLayers, activeLayerKey, pluginDisplayNames,
  validateDiagnostics, unresolvedRedacted, otherLayerLocalErrors, activeHasErrors,
  canOpenAddLayer, onSelectLayer, onRemoveLayer, onOpenAddLayer,
}: {
  locale: UiLocale;
  saving: boolean;
  draftDoc: ConfigProfileDocumentDto;
  includedLayers: readonly string[];
  activeLayerKey: string | null;
  pluginDisplayNames: ReadonlyMap<string, string>;
  validateDiagnostics: readonly Diagnostic[];
  unresolvedRedacted: readonly RedactedFieldCoordinate[];
  otherLayerLocalErrors: readonly OtherLayerLocalError[];
  activeHasErrors: boolean;
  canOpenAddLayer: boolean;
  onSelectLayer: (key: string) => void;
  onRemoveLayer: (key: string) => void;
  onOpenAddLayer: () => void;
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
        {railGroups.map((group) => (
          <div key={group.pluginId}>
            <div className={styles.railPluginLabel}>{group.displayName}</div>
            {group.layers.map(({ layer, key }) => {
              const isActive = activeLayerKey === key;
              const layerLabel = formatLayerLabel(layer, locale);
              const managedInLayer = countSnapshotFields(getLayerSnapshot(draftDoc, group.pluginId, layer));
              const hasDiag =
                validateDiagnostics.some((d) => d.subject?.pluginId === group.pluginId)
                || unresolvedRedacted.some((r) => r.pluginId === group.pluginId && r.layer === layer)
                || otherLayerLocalErrors.some((e) => e.layerKey === key)
                || (isActive && activeHasErrors);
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
                    onClick={() => onSelectLayer(key)}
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
                    onClick={() => onRemoveLayer(key)}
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
        onClick={onOpenAddLayer}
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
        <h2 className={styles.paneTitle}>{pluginName} · {formatLayerLabel(activeLayer, locale)}</h2>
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
