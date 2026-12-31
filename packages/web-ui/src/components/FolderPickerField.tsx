import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { ApiClientError, type ApiClient } from '../api/apiClient.ts';
import { getMessages } from '../i18n/messages.ts';
import type { UiLocale } from '../types.ts';
import { Icon } from './Icons.tsx';
import styles from './FolderPickerField.module.css';

interface FolderPickerProps {
  apiClient: ApiClient;
  locale: UiLocale;
  initialDir: string;
  value: string;
  onChange: (path: string, via: 'browse' | 'manual') => void;
  allowAnyDirectory?: boolean;
  disabled?: boolean;
}

export function folderError(code: string, locale: UiLocale): string {
  const m = getMessages(locale);
  switch (code) {
    case 'cliRestartRequired':
    case 'cliRestartInProgress':
    case 'cliUpgradeInProgress':
      return m[code];
    case 'pickerInProgress':
      return m.pickerBusy;
    case 'pathNotFound':
      return m.errPathNotFound;
    case 'notADirectory':
      return m.errNotADirectory;
    case 'projectRootUnavailable':
      return m.errProjectRootUnavailable;
    case 'directoryUnavailable':
      return m.errDirectoryUnavailable;
    case 'allProjectsPinned':
      return m.errAllProjectsPinned;
    case 'writeInProgress':
      return m.errWriteInProgress;
    case 'sessionShuttingDown':
      return m.errShuttingDown;
    default:
      return m.errRequestFailed;
  }
}

export function FolderPickerField({
  apiClient, locale, initialDir, value, onChange, allowAnyDirectory, disabled,
}: FolderPickerProps): ReactElement {
  const m = getMessages(locale);
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<
    | { kind: 'error'; code: string }
    | { kind: 'hint'; key: 'pickerUnavailable' | 'folderIsRepo' | 'checkRepository' }
  >();
  useEffect(() => () => request.current?.abort(), []);

  async function choose(): Promise<void> {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    try {
      const picked = await apiClient.pickDirectory({
        prompt: allowAnyDirectory ? m.sourcePathLabel : m.addProjectTitle,
        initialDirectory: value || initialDir,
      }, signal);
      if (signal.aborted || picked.status === 'cancelled') return;
      if (picked.status === 'unavailable') {
        setFeedback({ kind: 'hint', key: 'pickerUnavailable' });
        input.current?.focus();
        return;
      }
      onChange(picked.path, 'browse');
      setFeedback(allowAnyDirectory ? undefined
        : { kind: 'hint', key: picked.isRepository ? 'folderIsRepo' : 'checkRepository' });
    } catch (err) {
      if (!signal.aborted) setFeedback({ kind: 'error', code: err instanceof ApiClientError ? err.code : 'requestFailed' });
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="field">
      <label htmlFor={id} className="field-label">{allowAnyDirectory ? m.sourcePathLabel : m.pathInputLabel}</label>
      <div className={styles.row}>
        <input ref={input} id={id} type="text" className="input" value={value} disabled={disabled} readOnly={busy}
          aria-describedby={feedback ? id + '-feedback' : undefined}
          placeholder={allowAnyDirectory ? m.sourcePathPlaceholder : m.pathInputPlaceholder}
          spellCheck={false} onChange={(event) => {
            setFeedback(undefined);
            onChange(event.target.value, 'manual');
          }} />
        <button type="button" className="btn btn-primary" disabled={disabled || busy} onClick={() => void choose()}>
          <Icon name="folder" size="sm" />{m.chooseFolder}
        </button>
      </div>
      {feedback && (
        <p id={id + '-feedback'} className={feedback.kind === 'error' ? 'inline-error' : 'field-hint'} role="status">
          {feedback.kind === 'error' ? folderError(feedback.code, locale) : m[feedback.key]}
        </p>
      )}
    </div>
  );
}
