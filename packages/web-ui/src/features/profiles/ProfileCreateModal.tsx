import { useState } from 'react';
import { ApiClientError, contextRefToQuery, type ApiClient } from '../../api/apiClient.ts';
import { getMessages } from '../../i18n/messages.ts';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { TechnicalDetails } from '../../components/TechnicalDetails.tsx';
import type { ActiveWorkContextRef, ConfigProfileSummaryDto, UiLocale } from '../../types.ts';
import { formatProfileCodeMessage, isValidProfileId, suggestProfileIdFromName } from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

export function ProfileCreateModal({ source, activeContext, apiClient, locale, onClose, onSaved, onBusyChange }: {
  source?: ConfigProfileSummaryDto;
  activeContext: ActiveWorkContextRef;
  apiClient: ApiClient;
  locale: UiLocale;
  onClose: () => void;
  onSaved: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const pm = getProfileMessages(locale);
  const [name, setName] = useState('');
  const [profileId, setProfileId] = useState('');
  const [idManuallyEdited, setIdManuallyEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [error, setError] = useState<{ message: string; details?: string } | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit() {
    if (saving) return;
    if ([...name.trim()].length > 64 || [...description.trim()].length > 256) return setError({ message: pm.metadataLimit });
    if (!name.trim()) return setError({ message: pm.captureErrNameRequired });
    const id = profileId.trim();
    if (!isValidProfileId(id)) return setError({ message: pm.captureErrIdInvalid });
    const metadata = { ...contextRefToQuery(activeContext), name: name.trim(),
      ...(description.trim() && { description: description.trim() }) };
    setSaving(true);
    onBusyChange?.(true);
    try {
      const { result } = source
        ? await apiClient.copyProfile(source.id, { ...metadata, newId: id })
        : await apiClient.saveProfile({ ...metadata, id });
      if (result.status !== 'success') {
        const diagnostic = result.diagnostics[0];
        setError({ message: formatProfileCodeMessage(diagnostic?.code, locale), details: diagnostic?.message });
        return;
      }
      onSaved();
    } catch (err) {
      setError({ message: formatProfileCodeMessage(err instanceof ApiClientError ? err.code : 'profileOperationFailed', locale) });
    } finally {
      setSaving(false);
      onBusyChange?.(false);
    }
  }

  return <ModalDialog open title={source ? pm.copyTitle : pm.captureTitle} closeLabel={pm.close}
    dismissible={!saving} onClose={onClose} footer={<>
      <button type="button" className="btn btn-quiet" disabled={saving} onClick={onClose}>{pm.cancel}</button>
      <button type="submit" form="new-profile" className="btn btn-primary" disabled={saving}>
        {saving ? pm.captureSubmitting : source ? pm.copySubmit : pm.captureSubmit}
      </button>
    </>}>
    <form id="new-profile" className={styles.formStack} onSubmit={e => { e.preventDefault(); void submit(); }}>
      {source && <p className="modal-copy">{pm.copySource} <strong>{source.name}</strong> · {source.id}</p>}
      <p className="modal-copy">{pm.createHint} {getMessages(locale).profileKeys}</p>
        <div className="field">
          <label className="field-label" htmlFor="capture-profile-name">
            {pm.captureNameLabel}
          </label>
          <input
            id="capture-profile-name"
            className="input"
            type="text" disabled={saving}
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
            type="text" disabled={saving}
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
            type="text" disabled={saving}
            autoComplete="off"
            placeholder={pm.captureDescPlaceholder}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
      {error && <div className="inline-error" role="alert">
        <span>{error.message}</span>
        {error.details && <TechnicalDetails locale={locale} value={error.details} />}
      </div>}
    </form>
  </ModalDialog>;
}
