import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';

import type { ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  SourceMutationRequest,
  SourceRemoteEntry,
  SourceStatusEntry,
  UiLocale,
} from '../../types.ts';
import { runWithConcurrencyLimit } from '../../utils/concurrency.ts';
import styles from './SourcesView.module.css';

interface SourcesViewProps {
  locale: UiLocale;
  activeContext: ActiveWorkContextRef;
  apiClient: ApiClient;
  sources: readonly SourceStatusEntry[];
  primarySourceId?: string;
  loading: boolean;
  onRequestSourceMutation: (req: SourceMutationRequest) => void;
  onCopyText: (text: string) => void;
}

interface RemoteCheckState {
  checking: boolean;
  entry?: SourceRemoteEntry;
  failed?: boolean;
}

export function SourcesView({
  locale,
  activeContext,
  apiClient,
  sources,
  primarySourceId,
  loading,
  onRequestSourceMutation,
  onCopyText,
}: SourcesViewProps): ReactElement {
  const m = getMessages(locale);
  const [checks, setChecks] = useState<Record<string, RemoteCheckState>>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const [addOpen, setAddOpen] = useState(false);

  // Add source form state
  const [sourceId, setSourceId] = useState('');
  const [sourceType, setSourceType] = useState<'git' | 'path'>('git');
  const [gitUrl, setGitUrl] = useState('');
  const [gitRef, setGitRef] = useState('');
  const [localPath, setLocalPath] = useState('');
  const [subdir, setSubdir] = useState('');
  const [setPrimary, setSetPrimary] = useState(false);

  const checkAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      checkAbortRef.current?.abort();
    };
  }, []);

  const checkSingleSource = useCallback(async (id: string, signal?: AbortSignal) => {
    setChecks((prev) => ({ ...prev, [id]: { ...prev[id], checking: true, failed: false } }));
    try {
      const receipt = await apiClient.checkSource(id, signal);
      if (signal?.aborted) return;
      const remoteEntry = receipt.result.data.remote?.find((r) => r.sourceId === id)
        ?? receipt.result.data.remote?.[0];
      const ok = receipt.result.status === 'success' || receipt.result.status === 'partial';
      setChecks((prev) => ({
        ...prev,
        [id]: {
          checking: false,
          entry: remoteEntry,
          failed: !ok || remoteEntry?.checked === false,
        },
      }));
    } catch {
      if (signal?.aborted) {
        setChecks((prev) => ({ ...prev, [id]: { ...prev[id], checking: false } }));
        return;
      }
      setChecks((prev) => ({ ...prev, [id]: { checking: false, failed: true } }));
    }
  }, [apiClient]);

  async function handleCheckAll(): Promise<void> {
    if (sources.length === 0) return;
    checkAbortRef.current?.abort();
    const controller = new AbortController();
    checkAbortRef.current = controller;
    setCheckingAll(true);
    try {
      await runWithConcurrencyLimit(
        sources,
        2,
        async (src, signal) => {
          await checkSingleSource(src.sourceId, signal);
        },
        controller.signal,
      );
    } finally {
      if (checkAbortRef.current === controller) {
        checkAbortRef.current = null;
      }
      setCheckingAll(false);
    }
  }

  function handleCancelCheck(): void {
    checkAbortRef.current?.abort();
    checkAbortRef.current = null;
    setCheckingAll(false);
  }

  function handleAddSubmit(event: FormEvent): void {
    event.preventDefault();
    const cleanId = sourceId.trim();
    if (!cleanId) return;
    const req: SourceMutationRequest = {
      action: 'add',
      id: cleanId,
      ...(sourceType === 'git'
        ? { git: gitUrl.trim(), ...(gitRef.trim() ? { ref: gitRef.trim() } : {}) }
        : { path: localPath.trim() }),
      ...(subdir.trim() ? { subdir: subdir.trim() } : {}),
      ...(setPrimary ? { primary: true } : {}),
    };
    setAddOpen(false);
    setSourceId('');
    setGitUrl('');
    setGitRef('');
    setLocalPath('');
    setSubdir('');
    setSetPrimary(false);
    onRequestSourceMutation(req);
  }

  const scopeArg = activeContext === 'user' ? 'user' : 'project';
  const primaryId = primarySourceId ?? sources[0]?.sourceId ?? 'official';
  const opsCommands = [
    'aw cache prune',
    `aw source sync ${primaryId}`,
    `aw plugin remove ${primaryId}/<plugin> --scope ${scopeArg} --only outputs --target <target> --force`,
    `aw plugin status --context ${scopeArg} --json`,
  ];

  return (
    <section className={styles.inner}>
      <header className={styles.head}>
        <h1 className={styles.title}>{m.sourcesTitle}</h1>
        <div className={styles.headActions}>
          {checkingAll ? (
            <button type="button" className="btn btn-soft" onClick={handleCancelCheck}>
              {m.sourcesCancelCheck}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-soft"
              disabled={sources.length === 0 || loading}
              onClick={() => void handleCheckAll()}
            >
              <Icon name="refresh" size="xs" />
              <span>{m.sourcesCheckAll}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setAddOpen(true)}
          >
            <Icon name="plus" size="xs" />
            <span>{m.sourcesAddBtn}</span>
          </button>
        </div>
      </header>

      <p className={styles.desc}>{m.sourcesDesc}</p>

      <div className="notice-line">
        <span className="notice-line-text">{m.sourcesUpdateRule}</span>
      </div>

      {loading && sources.length === 0 ? (
        <p className="field-hint">{m.loadingConsole}</p>
      ) : (
        <ul className={styles.list}>
          {sources.map((src) => {
            const check = checks[src.sourceId];
            const isPrimary = src.sourceId === primarySourceId || Boolean(src.configuration?.primary);
            const location = src.configuration?.url ?? src.configuration?.path ?? '';
            const hasUpdate = check?.entry?.outcome === 'update-available'
              || check?.entry?.outcome === 'changed'
              || Boolean(
                check?.entry?.candidate?.catalogVersion
                  && src.catalogVersion
                  && check.entry.candidate.catalogVersion !== src.catalogVersion,
              )
              || src.configMatchesActive === false;

            return (
              <li key={src.sourceId} className={styles.row}>
                <div className={styles.rowMain}>
                  <div className={styles.rowTitleLine}>
                    <span className={styles.rowTitle}>{src.sourceId}</span>
                    {isPrimary ? <span className={styles.primaryMark}>· {m.sourcePrimary}</span> : null}
                    {src.catalogVersion ? (
                      <span className="field-hint tabular">v{src.catalogVersion}</span>
                    ) : null}
                  </div>
                  {location ? <div className={styles.rowMeta}>{location}</div> : null}
                  <div className={styles.rowState}>
                    {check?.checking ? (
                      <span>{m.sourcesChecking}</span>
                    ) : check?.failed || src.errorCode ? (
                      <span className={styles.rowStateError}>
                        {check?.failed ? m.sourceCheckFailed : m.sourceUnavailable}
                      </span>
                    ) : hasUpdate ? (
                      <span className={styles.rowStateUpdate}>
                        {m.sourceUpdateAvailable}
                        {check?.entry?.candidate?.catalogVersion
                          ? ` (v${check.entry.candidate.catalogVersion})`
                          : ''}
                      </span>
                    ) : check?.entry ? (
                      <span>{m.sourceUpToDate}</span>
                    ) : (
                      <span>{m.sourceNotChecked}</span>
                    )}
                  </div>
                </div>

                <div className={styles.rowActions}>
                  <button
                    type="button"
                    className="btn btn-soft"
                    disabled={Boolean(check?.checking)}
                    onClick={() => void checkSingleSource(src.sourceId)}
                  >
                    {check?.checking ? m.sourcesChecking : m.sourceCheckOne}
                  </button>
                  <button
                    type="button"
                    className={hasUpdate ? 'btn btn-accent-soft' : 'btn btn-soft'}
                    onClick={() => onRequestSourceMutation({ action: 'sync', id: src.sourceId })}
                  >
                    {hasUpdate ? m.sourceActivate : m.sourceSync}
                  </button>
                  {!isPrimary ? (
                    <button
                      type="button"
                      className="btn btn-danger-quiet"
                      onClick={() => onRequestSourceMutation({ action: 'remove', id: src.sourceId })}
                    >
                      {m.sourceRemove}
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <details className="quiet-disclosure">
        <summary>
          <Icon name="chevronRight" size="xs" className="chev" />
          <span>{m.sourceOpsFoldTitle}</span>
        </summary>
        <div className="disclosure-body">
          {opsCommands.map((cmd) => (
            <div key={cmd} className="cmd-box">
              <code>{cmd}</code>
              <button
                type="button"
                className="btn btn-soft"
                onClick={() => onCopyText(cmd)}
              >
                <Icon name="copy" size="xs" />
                <span>{m.copyCommand}</span>
              </button>
            </div>
          ))}
        </div>
      </details>

      <ModalDialog
        open={addOpen}
        title={m.sourceAddTitle}
        closeLabel={m.close}
        onClose={() => setAddOpen(false)}
        footer={
          <>
            <button type="button" className="btn btn-quiet" onClick={() => setAddOpen(false)}>
              {m.cancel}
            </button>
            <button
              type="submit"
              form="aw-add-source-form"
              className="btn btn-primary"
              disabled={
                !sourceId.trim()
                || (sourceType === 'git' ? !gitUrl.trim() : !localPath.trim())
              }
            >
              {m.sourceAddSubmit}
            </button>
          </>
        }
      >
        <form id="aw-add-source-form" className={styles.formGrid} onSubmit={handleAddSubmit}>
          <div className="field">
            <label htmlFor="aw-src-id" className="field-label">{m.sourceIdLabel}</label>
            <input
              id="aw-src-id"
              type="text"
              className="input"
              value={sourceId}
              onChange={(e) => setSourceId(e.target.value)}
              placeholder={m.sourceIdPlaceholder}
              required
            />
          </div>

          <div className="field">
            <span className="field-label">{m.sourceTypeLabel}</span>
            <div className="segmented" role="group" aria-label={m.sourceTypeLabel}>
              <button
                type="button"
                className="seg-btn"
                aria-pressed={sourceType === 'git'}
                onClick={() => setSourceType('git')}
              >
                {m.sourceTypeGit}
              </button>
              <button
                type="button"
                className="seg-btn"
                aria-pressed={sourceType === 'path'}
                onClick={() => setSourceType('path')}
              >
                {m.sourceTypePath}
              </button>
            </div>
          </div>

          {sourceType === 'git' ? (
            <>
              <div className="field">
                <label htmlFor="aw-src-git" className="field-label">{m.sourceGitLabel}</label>
                <input
                  id="aw-src-git"
                  type="text"
                  className="input"
                  value={gitUrl}
                  onChange={(e) => setGitUrl(e.target.value)}
                  placeholder={m.sourceGitPlaceholder}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="aw-src-ref" className="field-label">{m.sourceRefLabel}</label>
                <input
                  id="aw-src-ref"
                  type="text"
                  className="input"
                  value={gitRef}
                  onChange={(e) => setGitRef(e.target.value)}
                  placeholder={m.sourceRefPlaceholder}
                />
              </div>
            </>
          ) : (
            <div className="field">
              <label htmlFor="aw-src-path" className="field-label">{m.sourcePathLabel}</label>
              <input
                id="aw-src-path"
                type="text"
                className="input"
                value={localPath}
                onChange={(e) => setLocalPath(e.target.value)}
                placeholder={m.sourcePathPlaceholder}
                required
              />
            </div>
          )}

          <div className="field">
            <label htmlFor="aw-src-subdir" className="field-label">{m.sourceSubdirLabel}</label>
            <input
              id="aw-src-subdir"
              type="text"
              className="input"
              value={subdir}
              onChange={(e) => setSubdir(e.target.value)}
              placeholder={m.sourceSubdirPlaceholder}
            />
          </div>

          <label className="check-row">
            <input
              type="checkbox"
              checked={setPrimary}
              onChange={(e) => setSetPrimary(e.target.checked)}
            />
            <span>{m.sourcePrimaryCheckbox}</span>
          </label>
        </form>
      </ModalDialog>
    </section>
  );
}
