import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';

import { ApiClientError, type ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type { FsListResponse, UiLocale, UiStateSnapshot } from '../../types.ts';
import { joinChildPath } from '../../utils/pathJoin.ts';
import styles from './AddProjectModal.module.css';

interface AddProjectModalProps {
  open: boolean;
  initialDir: string;
  locale: UiLocale;
  apiClient: ApiClient;
  onClose: () => void;
  onProjectAdded: (snapshot: UiStateSnapshot) => void;
}

function mapProjectError(code: string, locale: UiLocale): string {
  const m = getMessages(locale);
  switch (code) {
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

export function AddProjectModal({
  open,
  initialDir,
  locale,
  apiClient,
  onClose,
  onProjectAdded,
}: AddProjectModalProps): ReactElement | null {
  const m = getMessages(locale);
  const [currentDir, setCurrentDir] = useState(initialDir);
  const [listing, setListing] = useState<FsListResponse | null>(null);
  const [loadingDir, setLoadingDir] = useState(false);
  const [manualPath, setManualPath] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDirectory = useCallback(async (dir: string, signal?: AbortSignal) => {
    setLoadingDir(true);
    setError(null);
    try {
      const res = await apiClient.listFs(dir, signal);
      setListing(res);
      setCurrentDir(dir);
    } catch (err) {
      if (signal?.aborted) return;
      const code = err instanceof ApiClientError ? err.code : 'directoryUnavailable';
      setError(mapProjectError(code, locale));
    } finally {
      if (!signal?.aborted) setLoadingDir(false);
    }
  }, [apiClient, locale]);

  useEffect(() => {
    if (!open) return;
    setManualPath('');
    setError(null);
    const controller = new AbortController();
    void loadDirectory(initialDir, controller.signal);
    return () => controller.abort();
  }, [open, initialDir, loadDirectory]);

  async function submitPath(targetPath: string, via: 'browse' | 'manual'): Promise<void> {
    const trimmed = targetPath.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setError(null);
    try {
      const snapshot = await apiClient.resolveProject(trimmed, via);
      onProjectAdded(snapshot);
      onClose();
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setError(mapProjectError(code, locale));
    } finally {
      setSubmitting(false);
    }
  }

  function handleManualSubmit(event: FormEvent): void {
    event.preventDefault();
    void submitPath(manualPath, 'manual');
  }

  const canGoUp = Boolean(listing && listing.parentPath && listing.parentPath !== currentDir);

  return (
    <ModalDialog
      open={open}
      wide
      title={m.addProjectTitle}
      closeLabel={m.close}
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {m.cancel}
        </button>
      }
    >
      <p className="modal-copy">{m.addProjectDesc}</p>

      <div className={styles.browser}>
        <div className={styles.crumb}>
          <span className={styles.crumbPath} title={currentDir}>
            {currentDir}
          </span>
          <span className={styles.crumbActions}>
            {listing?.isRepository ? (
              <span className={styles.repoNote}>{m.folderIsRepo}</span>
            ) : null}
            <button
              type="button"
              className="btn btn-quiet"
              disabled={!canGoUp || loadingDir}
              onClick={() => listing && void loadDirectory(listing.parentPath)}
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
                  onClick={() => void loadDirectory(joinChildPath(currentDir, dirName))}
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
            disabled={submitting || loadingDir}
            onClick={() => void submitPath(currentDir, 'browse')}
          >
            {m.folderUseCurrent}
          </button>
        </div>
      </div>

      <form className="field" onSubmit={handleManualSubmit}>
        <label htmlFor="aw-project-path-input" className="field-label">
          {m.pathInputLabel}
        </label>
        <div className={styles.manualRow}>
          <input
            id="aw-project-path-input"
            type="text"
            className="input"
            value={manualPath}
            onChange={(e) => {
              setManualPath(e.target.value);
              if (error) setError(null);
            }}
            placeholder={m.pathInputPlaceholder}
            spellCheck={false}
          />
          <button
            type="submit"
            className="btn btn-soft"
            disabled={submitting || !manualPath.trim()}
          >
            {m.addProjectConfirm}
          </button>
        </div>
      </form>

      {error ? (
        <div className="inline-error" role="alert">
          {error}
        </div>
      ) : null}
    </ModalDialog>
  );
}
