import { useEffect, useRef, useState, type ReactElement } from 'react';
import { ApiClientError, type ApiClient } from '../api/apiClient.ts';
import { getMessages } from '../i18n/messages.ts';
import type { FsListResponse, UiLocale } from '../types.ts';
import { joinChildPath } from '../utils/pathJoin.ts';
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
  onUseCurrent?: (path: string) => void;
}

export function folderError(code: string, locale: UiLocale): string {
  const m = getMessages(locale);
  switch (code) {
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
  apiClient, locale, initialDir, value, onChange, allowAnyDirectory, disabled, onUseCurrent,
}: FolderPickerProps): ReactElement {
  const m = getMessages(locale);
  const [currentDir, setCurrentDir] = useState(initialDir);
  const [listing, setListing] = useState<FsListResponse | null>(null);
  const [mode, setMode] = useState<'initial' | 'path' | 'browser'>('initial');
  const [busy, setBusy] = useState<'listing' | 'picking' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [repository, setRepository] = useState<boolean | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  function select(path: string, isRepository: boolean): void {
    setRepository(isRepository);
    onChange(path, 'browse');
  }

  async function choose(dir?: string): Promise<void> {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setError(null);
    try {
      if (dir === undefined) {
        setBusy('picking');
        const picked = await apiClient.pickDirectory({
          prompt: allowAnyDirectory ? m.sourcePathLabel : m.addProjectTitle,
          initialDirectory: value || currentDir,
        }, signal);
        if (signal.aborted || picked.status === 'cancelled') return;
        if (picked.status === 'selected') {
          select(picked.path, picked.isRepository);
          setMode('path');
          setListing(null);
          setCurrentDir(picked.path);
          return;
        }
        dir = currentDir;
      }
      setMode('browser');
      setBusy('listing');
      let result: FsListResponse;
      try {
        result = await apiClient.listFs(dir, signal);
      } catch (error) {
        if (signal.aborted || !(error instanceof ApiClientError)
          || (error.code !== 'pathNotFound' && error.code !== 'notADirectory')) throw error;
        // The default listing returns its parent, but only bootstrap identifies cwd itself.
        const [listing, { cwd }] = await Promise.all([apiClient.listFs(undefined, signal), apiClient.getBootstrap(signal)]);
        result = listing;
        dir = cwd;
      }
      if (!signal.aborted) {
        setListing(result);
        setCurrentDir(dir);
      }
    } catch (err) {
      if (!signal.aborted) setError(err instanceof ApiClientError ? err.code : 'requestFailed');
    } finally {
      if (!signal.aborted) setBusy(null);
    }
  }

  const loadingDir = busy === 'listing';
  const canGoUp = Boolean(listing?.parentPath && listing.parentPath !== currentDir);
  return (
    <div>
      <div className={styles.actions}>
        <button type="button" className="btn btn-primary" disabled={disabled || !!busy}
          onClick={() => void choose()}>
          <Icon name="folder" size="sm" />{m.chooseFolder}
        </button>
        {mode !== 'browser' && <button type="button" className="btn btn-quiet" disabled={disabled || !!busy}
          onClick={() => void choose(currentDir)}>{m.manualFolder}</button>}
      </div>
      {(mode !== 'initial' || value) && (
        <label className="field">
          <span className="field-label">{allowAnyDirectory ? m.sourcePathLabel : m.pathInputLabel}</span>
          <input type="text" className="input" value={value} disabled={disabled || busy === 'picking'}
            placeholder={allowAnyDirectory ? m.sourcePathPlaceholder : m.pathInputPlaceholder}
            spellCheck={false} onChange={(event) => {
              setRepository(null);
              setError(null);
              if (mode === 'initial') setMode('path');
              onChange(event.target.value, 'manual');
            }} />
        </label>
      )}
      {!allowAnyDirectory && repository !== null && (
        <p className="field-hint" role="status">{repository ? m.folderIsRepo : m.checkRepository}</p>
      )}
      {error && <p className="inline-error" role="status">{folderError(error, locale)}</p>}
      {mode === 'browser' && (
        <div className={styles.browser}>
          <div className={styles.crumb}>
            <span className={styles.crumbPath} title={currentDir}>
              {currentDir}
            </span>
            <span className={styles.crumbActions}>
              {!allowAnyDirectory && listing?.isRepository ? (
                <span className={styles.repoNote}>{m.folderIsRepo}</span>
              ) : null}
              <button
                type="button"
                className="btn btn-quiet"
                disabled={!canGoUp || !!busy || disabled}
                onClick={() => listing && void choose(listing.parentPath)}
                aria-label={m.folderUp}
              >
                <Icon name="folderUp" size="sm" />
                <span>{m.folderUp}</span>
              </button>
            </span>
          </div>

          {loadingDir ? (
            <div className={styles.emptyFolders}>{m.loadingConsole}</div>
          ) : listing && listing.directories.length > 0 ? (
            <ul className={styles.folderList} role="list">
              {listing.directories.map((dirName) => (
                <li key={dirName}>
                  <button
                    type="button"
                    className={styles.folderItem}
                    disabled={disabled || !!busy}
                    onClick={() => void choose(joinChildPath(currentDir, dirName))}
                  >
                    <span className={styles.folderItemLeft}>
                      <Icon name="folder" size="sm" />
                      <span className={styles.folderName}>{dirName}</span>
                    </span>
                    <Icon name="chevronRight" size="xs" />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className={styles.emptyFolders}>{m.folderEmpty}</div>
          )}

          <div className={styles.browserFoot}>
            <span className="field-hint">{m.folderCurrent}</span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={disabled || !!busy || !listing}
              onClick={() => {
                if (onUseCurrent) onUseCurrent(currentDir);
                else if (listing) select(currentDir, listing.isRepository);
              }}
            >
              {m.folderUseCurrent}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
