import { useState } from 'react';
import type { ApiClient } from '../../api/apiClient.js';
import { Icon } from '../../components/Icons.js';
import { CopyButton } from '../../components/TechnicalDetails.js';
import { humanizeDiagnostic } from '../../i18n/humanizeEffects.js';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.js';
import type { ActiveWorkContextRef, Diagnostic, UiLocale } from '../../types.js';
import { hostConfigLocation, type HostConfigFile } from '../../utils/hostConfig.js';
import type { PendingOperationSpec } from './OperationProgressModal.js';
import styles from './HostConfigRecoveryCard.module.css';

export function hostConfigRecovery(file: HostConfigFile, activeContext: ActiveWorkContextRef, locale: UiLocale) {
  const location = hostConfigLocation(file, activeContext);
  if (!location) return;
  const m = getMessages(locale);
  const summary = [TARGET_DISPLAY_NAMES[file.target][locale], file.scope === 'user' ? m.scopeUser : m.scopeProject].join(' · ');
  return { kind: 'host-config', title: m.backupReset, level: 'L2', summary, confirmLabel: m.backupReset,
    request: { ...location, apply: true } } satisfies PendingOperationSpec;
}

export function HostConfigRecoveryCard({ file, apiClient, locale, activeContext, onOperation, compact }: {
  file: HostConfigFile & { diagnostic: Diagnostic };
  apiClient: ApiClient;
  locale: UiLocale;
  activeContext: ActiveWorkContextRef;
  onOperation: (operation: PendingOperationSpec) => void;
  compact?: boolean;
}) {
  const m = getMessages(locale);
  const operation = hostConfigRecovery(file, activeContext, locale);
  const [folder, setFolder] = useState<'idle' | 'opening' | 'failed'>('idle');
  if (!operation) return null;
  const { title, description } = humanizeDiagnostic(file.diagnostic, locale);
  const { apply: _apply, ...location } = operation.request;
  async function reveal() {
    setFolder('opening');
    try {
      const { opened } = await apiClient.revealHostConfigFolder(location);
      setFolder(opened ? 'idle' : 'failed');
    } catch {
      setFolder('failed');
    }
  }
  return <section className={styles.card} aria-label={operation.summary}>
    <strong><Icon name="warning" size="sm" />{operation.summary} · {title}</strong>
    <div>{description}</div>
    <div className={styles.actions}>
      <CopyButton text={file.path} locale={locale} label={m.copyPath} />
      <button type="button" className="btn btn-quiet" disabled={folder === 'opening'} onClick={() => void reveal()}>
        <Icon name="folder" size="sm" />{m.openContainingFolder}
      </button>
      <button type="button" className="btn btn-amber-soft" aria-haspopup="dialog"
        aria-label={compact ? operation.summary + ' · ' + m.recoverSettings : undefined}
        onClick={() => onOperation(operation)}>{compact ? m.recoverSettings : m.backupReset}</button>
    </div>
    {folder === 'failed' && <div role="status">{m.folderFailed}</div>}
  </section>;
}
