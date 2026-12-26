import type { ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import { TechnicalDetails } from '../../components/TechnicalDetails.tsx';
import type { ConfigProfileDocumentDto, ConfigProfileLayer, Diagnostic, UiLocale } from '../../types.ts';
import { getConfigMessages } from '../config/configMessages.ts';
import type { OtherLayerLocalError } from './profileEditorModel.ts';
import {
  formatLayerLabel, formatProfileDiagnosticMessage, makeLayerKey, makeRedactedFieldKey, type RedactedFieldCoordinate,
} from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

interface SaveActions {
  locale: UiLocale;
  saving: boolean;
  canSave: boolean;
  onSave: () => Promise<void>;
}

export function ProfileEditorHeader({
  locale, saving, canSave, onSave, active, draftDoc, baselineName, editingMeta, onToggleMeta, onEditMeta, onBack,
}: SaveActions & {
  active: boolean;
  draftDoc: ConfigProfileDocumentDto;
  baselineName: string;
  editingMeta: boolean;
  onToggleMeta: () => void;
  onEditMeta: (patch: Partial<Pick<ConfigProfileDocumentDto, 'name' | 'description'>>) => void;
  onBack: () => void;
}): ReactElement {
  const pm = getProfileMessages(locale);
  const name = draftDoc.name.trim() || baselineName;
  return (
    <>
      <nav className={styles.breadcrumb} aria-label={pm.pageTitle}>
        <button
          type="button"
          className={styles.backBtn}
          disabled={saving}
          onClick={onBack}
        >
          <Icon name="arrowLeft" size="xs" />
          <span>{pm.editorBackBtn}</span>
        </button>
        <span className={styles.crumbSep} aria-hidden="true">/</span>
        <span>{pm.pageTitle}</span>
        <span className={styles.crumbSep} aria-hidden="true">/</span>
        <span className={styles.crumbCurrent}>
          {pm.editorBreadcrumbPrefix}
          {name}
          {pm.editorBreadcrumbSuffix}
        </span>
      </nav>

      <header className={styles.editorHeader}>
        <div className={styles.editorTitleBlock}>
          <div className={styles.editorTitleLine}>
            <h1 className={styles.title}>{name}</h1>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={saving}
              onClick={onToggleMeta}
            >
              <Icon name="edit" size="xs" />
              <span>{editingMeta ? pm.editorToggleMetaHide : pm.editorToggleMetaEdit}</span>
            </button>
          </div>
          <p className={styles.editorIsolationNote}>
            <Icon name="shield" size="xs" />
            <span>{active ? pm.activeEdit : pm.editorIsolationNote}</span>
          </p>
        </div>

        <div className={styles.headActions}>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canSave}
            onClick={() => void onSave()}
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
              disabled={saving}
              value={draftDoc.name}
              onChange={e => onEditMeta({ name: e.target.value })}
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
              disabled={saving}
              placeholder={pm.captureDescPlaceholder}
              value={draftDoc.description ?? ''}
              onChange={e => onEditMeta({ description: e.target.value })}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}

export function ProfileEditorBanners({
  locale, saving, active, activeLayerKey, pluginDisplayNames, unresolvedRedacted,
  otherLayerLocalErrors, validateDiagnostics, saveError, justSavedReceipt,
  onAddLayer, onSelectLayer, onDismissReceipt,
}: {
  locale: UiLocale;
  saving: boolean;
  active: boolean;
  activeLayerKey: string | null;
  pluginDisplayNames: ReadonlyMap<string, string>;
  unresolvedRedacted: readonly RedactedFieldCoordinate[];
  otherLayerLocalErrors: readonly OtherLayerLocalError[];
  validateDiagnostics: readonly Diagnostic[];
  saveError: string | null;
  justSavedReceipt: { profileName: string } | null;
  onAddLayer: (key: string) => void;
  onSelectLayer: (key: string) => void;
  onDismissReceipt: () => void;
}): ReactElement {
  const pm = getProfileMessages(locale);
  return (
    <>
      {unresolvedRedacted.length > 0 ? (
        <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>
                {formatProfileMessage(pm.editorRedactedBannerTitle, { n: unresolvedRedacted.length })}
              </span>
            </div>
            <p className={styles.receiptCopy}>{pm.editorRedactedBannerDesc}</p>
            <ul className={styles.diagList}>
              {unresolvedRedacted.map((item) => {
                const jumpKey = makeLayerKey(item.pluginId, item.layer);
                const pluginLabel = pluginDisplayNames.get(item.pluginId) ?? item.pluginId;
                return (
                  <li
                    key={makeRedactedFieldKey(item.pluginId, item.layer, item.fieldKey)}
                    className={styles.diagItem}
                  >
                    <span>
                      {pluginLabel} · {formatLayerLabel(item.layer, locale)} · {item.fieldKey}
                    </span>
                    {jumpKey !== activeLayerKey ? (
                      <button
                        type="button"
                        className="notice-action"
                        disabled={saving}
                        onClick={() => onAddLayer(jumpKey)}
                      >
                        {pm.editorValidateJump}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      ) : null}

      {otherLayerLocalErrors.length > 0 ? (
        <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>
                {formatProfileMessage(pm.editorLocalErrorBannerTitle, {
                  n: otherLayerLocalErrors.length,
                })}
              </span>
            </div>
            <p className={styles.receiptCopy}>{pm.editorLocalErrorOtherLayer}</p>
            <ul className={styles.diagList}>
              {otherLayerLocalErrors.map((err, idx) => (
                <li key={`${err.layerKey}-${idx}`} className={styles.diagItem}>
                  <span>
                    {pluginDisplayNames.get(err.pluginId) ?? err.pluginId} ·{' '}
                    {formatLayerLabel(err.layer, locale)}：{err.message}
                  </span>
                  <button
                    type="button"
                    className="notice-action"
                    disabled={saving}
                    onClick={() => onSelectLayer(err.layerKey)}
                  >
                    {pm.editorValidateJump}
                  </button>
                </li>
              ))}
            </ul>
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
              <>
                <ul className={styles.diagList}>
                  {validateDiagnostics.map((d, idx) => {
                    const targetPlugin = d.subject?.pluginId;
                    const targetLayer = (d.subject?.target as ConfigProfileLayer | undefined) ?? 'common';
                    const jumpKey = targetPlugin ? makeLayerKey(targetPlugin, targetLayer) : null;
                    return (
                      <li key={`${d.code}-${idx}`} className={styles.diagItem}>
                        <span>{formatProfileDiagnosticMessage(d, locale, pluginDisplayNames)}</span>
                        {jumpKey && jumpKey !== activeLayerKey ? (
                          <button
                            type="button"
                            className="notice-action"
                            onClick={() => onAddLayer(jumpKey)}
                          >
                            {pm.editorValidateJump}
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                <TechnicalDetails locale={locale} summary={pm.techDetailsTitle} value={validateDiagnostics.map(d => d.message).join('\n')} />
              </>
            ) : null}
          </div>
        </div>
      ) : justSavedReceipt ? (
        <div className={`${styles.receiptBar} ${styles.receiptOk}`} role="status">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="check" size="xs" />
              <span>
                {pm.editorSavedReceiptPrefix}
                {justSavedReceipt.profileName}
                {pm.editorSavedReceiptSuffix}
              </span>
            </div>
            <p className={styles.receiptCopy}>{active ? pm.activeSaved : pm.editorSavedReceiptDesc}</p>
          </div>
          <div className={styles.receiptActions}>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={onDismissReceipt}
            >
              {pm.close}
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}

export function ProfileEditorDirtyBar({
  locale, saving, canSave, onSave, totalErrorCount, changeCount, onDiscard,
}: SaveActions & {
  totalErrorCount: number;
  changeCount: number;
  onDiscard: () => void;
}): ReactElement {
  const pm = getProfileMessages(locale);
  const cm = getConfigMessages(locale);
  return (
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
          onClick={onDiscard}
        >
          {pm.editorBtnDiscard}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!canSave}
          onClick={() => void onSave()}
        >
          {saving ? pm.editorBtnSaving : pm.editorBtnSave}
        </button>
      </div>
    </div>
  );
}
