import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';

import type { ApiClient } from '../../api/apiClient.ts';
import { PathPopover } from '../../components/PathPopover.tsx';
import { FolderPickerField } from '../../components/FolderPickerField.tsx';
import { RecommendedCommands } from '../../components/RecommendedCommands.tsx';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type {
  RecommendedCliCommand,
  CatalogSourceType,
  SourceMutationRequest,
  SourceRemoteEntry,
  SourceStatusEntry,
  UiLocale,
} from '../../types.ts';
import { createConcurrencyPool, type ConcurrencyPool } from '../../utils/concurrency.ts';
import { getSourceActiveIdentity, hasSourceUpdate, sourceEditPolicy, sourceRefPatch } from '../../utils/sourcePolicy.ts';
import styles from './SourcesView.module.css';

interface SourcesViewProps {
  locale: UiLocale;
  initialDir?: string;
  commands: readonly RecommendedCliCommand[];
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
  checkedActiveIdentity?: string;
}

export function SourcesView({
  locale,
  initialDir = '/',
  commands,
  apiClient,
  sources,
  primarySourceId,
  loading,
  onRequestSourceMutation,
  onCopyText,
}: SourcesViewProps): ReactElement {
  const m = getMessages(locale);
  const [checks, setChecks] = useState<Record<string, RemoteCheckState>>({});
  const [checkingAny, setCheckingAny] = useState(false);
  const [form, setForm] = useState<'add' | SourceStatusEntry | null>(null);
  const editingSource = form === 'add' ? null : form;

  // Add / Edit source form state
  const [sourceId, setSourceId] = useState('');
  const [sourceType, setSourceType] = useState<CatalogSourceType>('git');
  const [gitUrl, setGitUrl] = useState('');
  const [gitRef, setGitRef] = useState('');
  const [localPath, setLocalPath] = useState('');
  const [subdir, setSubdir] = useState('');
  const [autoCheck, setAutoCheck] = useState(true);
  const [setPrimary, setSetPrimary] = useState(false);

  const mountedRef = useRef(true);
  const poolRef = useRef<ConcurrencyPool | null>(null);
  if (poolRef.current === null) {
    poolRef.current = createConcurrencyPool(2, () => {
      if (mountedRef.current) setCheckingAny(false);
    });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      poolRef.current?.abortAll();
    };
  }, []);

  // Invalidate stale cached check results whenever a source's active identity changes (e.g. after sync)
  useEffect(() => {
    setChecks((prev) => {
      let changed = false;
      const next: Record<string, RemoteCheckState> = {};
      const byId = new Map(sources.map((s) => [s.sourceId, s]));
      for (const [id, state] of Object.entries(prev)) {
        const src = byId.get(id);
        if (!src) {
          changed = true;
          continue;
        }
        if (
          !state.checking
          && state.checkedActiveIdentity !== undefined
          && state.checkedActiveIdentity !== getSourceActiveIdentity(src)
        ) {
          changed = true;
          continue;
        }
        next[id] = state;
      }
      return changed ? next : prev;
    });
  }, [sources]);

  function enqueueSourceCheck(srcAtStart: SourceStatusEntry) {
    const pool = poolRef.current;
    if (!pool) return;
    const id = srcAtStart.sourceId;
    const accepted = pool.enqueue(id, async (signal) => {
      try {
        const receipt = await apiClient.checkSource(id, signal);
        if (!mountedRef.current || signal.aborted) return;
        const remoteEntry = receipt.result.data.remote?.find((r) => r.sourceId === id)
          ?? receipt.result.data.remote?.[0];
        const checkedSource =
          receipt.result.data.sources?.find((s) => s.sourceId === id)
          ?? srcAtStart;
        const ok = receipt.result.status === 'success' || receipt.result.status === 'partial';
        setChecks((prev) => ({
          ...prev,
          [id]: {
            checking: false,
            entry: remoteEntry,
            failed: !ok || remoteEntry?.checked === false,
            checkedActiveIdentity: getSourceActiveIdentity(checkedSource),
          },
        }));
      } catch {
        if (!mountedRef.current || signal.aborted) return;
        setChecks((prev) => ({
          ...prev,
          [id]: {
            checking: false,
            failed: true,
            checkedActiveIdentity: getSourceActiveIdentity(srcAtStart),
          },
        }));
      }
    });
    if (accepted) {
      setCheckingAny(true);
      setChecks((prev) => ({ ...prev, [id]: { ...prev[id], checking: true, failed: false } }));
    }
  }

  function handleCheckAll(): void {
    if (sources.length === 0) return;
    poolRef.current?.abortAll();
    setChecks((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(next)) {
        next[k] = { ...next[k], checking: false };
      }
      return next;
    });
    for (const src of sources) {
      enqueueSourceCheck(src);
    }
  }

  function handleCancelCheck(): void {
    poolRef.current?.abortAll();
    setCheckingAny(false);
    setChecks((prev) => {
      const next: Record<string, RemoteCheckState> = {};
      for (const [k, v] of Object.entries(prev)) {
        next[k] = { ...v, checking: false };
      }
      return next;
    });
  }

  function openAddModal(): void {
    setForm('add');
    setSourceId('');
    setSourceType('git');
    setGitUrl('');
    setGitRef('');
    setLocalPath('');
    setSubdir('');
    setAutoCheck(true);
    setSetPrimary(false);
  }

  function openEditModal(src: SourceStatusEntry): void {
    const policy = sourceEditPolicy(src);
    const isPrimary = src.sourceId === primarySourceId || Boolean(src.configuration?.primary);

    setForm(src);
    setSourceId(src.sourceId);
    setSourceType(policy.type);
    setGitUrl(src.configuration?.url ?? '');
    setGitRef(policy.ref);
    setLocalPath(src.configuration?.path ?? '');
    setSubdir(src.configuration?.subdir ?? '');
    setAutoCheck(src.configuration?.autoCheck ?? true);
    setSetPrimary(isPrimary);
  }

  function handleFormSubmit(event: FormEvent): void {
    event.preventDefault();
    const cleanId = editingSource ? editingSource.sourceId : sourceId.trim();
    if (!cleanId) return;

    let req: SourceMutationRequest;
    if (editingSource) {
      const policy = sourceEditPolicy(editingSource);
      const prevSubdir = editingSource.configuration?.subdir;
      const cleanSubdir = subdir.trim();
      const wasPrimary =
        editingSource.sourceId === primarySourceId || Boolean(editingSource.configuration?.primary);

      req = {
        action: 'update',
        id: cleanId,
        ...(policy.type === 'git'
          ? {
              git: gitUrl.trim(),
              ...sourceRefPatch(policy.ref, gitRef),
              ...(cleanSubdir
                ? { subdir: cleanSubdir }
                : prevSubdir
                  ? { subdir: false }
                  : {}),
            }
          : { path: localPath.trim() }),
        autoCheck,
        ...(setPrimary && !wasPrimary ? { primary: true } : {}),
      };
    } else {
      const cleanSubdir = subdir.trim();
      req = {
        action: 'add',
        id: cleanId,
        ...(sourceType === 'git'
          ? {
              git: gitUrl.trim(),
              ...(gitRef.trim() ? { ref: gitRef.trim() } : { defaultRef: true }),
              ...(cleanSubdir ? { subdir: cleanSubdir } : {}),
            }
          : { path: localPath.trim() }),
        ...(autoCheck === false ? { autoCheck: false } : {}),
        ...(setPrimary ? { primary: true } : {}),
      };
    }

    setForm(null);
    onRequestSourceMutation(req);
  }

  return (
    <section className={styles.inner}>
      <header className={styles.head}>
        <h1 className={styles.title}>{m.sourcesTitle}</h1>
        <div className={styles.headActions}>
          {checkingAny ? (
            <button type="button" className="btn btn-soft" onClick={handleCancelCheck}>
              {m.sourcesCancelCheck}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-soft"
              disabled={sources.length === 0 || loading}
              onClick={handleCheckAll}
            >
              <Icon name="refresh" size="xs" />
              <span>{m.sourcesCheckAll}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading}
            onClick={openAddModal}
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
            const rawCheck = checks[src.sourceId];
            const checkStale = Boolean(
              rawCheck
              && !rawCheck.checking
              && rawCheck.checkedActiveIdentity !== undefined
              && rawCheck.checkedActiveIdentity !== getSourceActiveIdentity(src),
            );
            const check = checkStale ? undefined : rawCheck;
            const isPrimary = src.sourceId === primarySourceId || Boolean(src.configuration?.primary);
            const startupCheck = src.configuration?.autoCheck !== false;
            const { path, url } = src.configuration ?? {};
            const hasUpdate = hasSourceUpdate(src, check?.entry);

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
                  {url ? <div className={styles.rowMeta}>{url}</div> : path &&
                    <PathPopover locale={locale} items={[{ label: m.sourcePathLabel, path }]} />}
                  <div className={styles.rowState}>
                    {src.configuration && (
                      <button type="button" role="switch" aria-checked={startupCheck}
                        aria-label={src.sourceId + ' · ' + m.sourceStartupCheck}
                        className={'switch-btn ' + styles.startup} disabled={loading}
                        onClick={() => onRequestSourceMutation({ action: 'update', id: src.sourceId, autoCheck: !startupCheck })}>
                        <span className="switch-track"><span className="switch-thumb" /></span>
                        {m.sourceStartupCheck}
                      </button>
                    )}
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
                    onClick={() => enqueueSourceCheck(src)}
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
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => openEditModal(src)}
                  >
                    {m.sourceEdit}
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

      {commands.length > 0 && (
        <details className="quiet-disclosure">
          <summary>
            <Icon name="chevronRight" size="xs" className="chev" />
            <span>{m.sourceOpsFoldTitle}</span>
          </summary>
          <RecommendedCommands commands={commands} locale={locale} onCopyText={onCopyText} />
        </details>
      )}

      <ModalDialog
        open={!!form}
        title={editingSource ? m.sourceEditTitle : m.sourceAddTitle}
        closeLabel={m.close}
        onClose={() => setForm(null)}
        footer={
          <>
            <button type="button" className="btn btn-quiet" onClick={() => setForm(null)}>
              {m.cancel}
            </button>
            <button
              type="submit"
              form="aw-source-form"
              className="btn btn-primary"
              disabled={
                !sourceId.trim()
                || (sourceType === 'git' ? !gitUrl.trim() : !localPath.trim())
              }
            >
              {editingSource ? m.sourceEditSubmit : m.sourceAddSubmit}
            </button>
          </>
        }
      >
        <form id="aw-source-form" className={styles.formGrid} onSubmit={handleFormSubmit}>
          <div className="field">
            <label htmlFor="aw-src-id" className="field-label">{m.sourceIdLabel}</label>
            <input
              id="aw-src-id"
              type="text"
              className="input"
              value={sourceId}
              disabled={!!editingSource}
              readOnly={!!editingSource}
              onChange={(e) => setSourceId(e.target.value)}
              placeholder={m.sourceIdPlaceholder}
              required
            />
          </div>

          <div className="field">
            <span className="field-label">{m.sourceTypeLabel}</span>
            {editingSource ? (
              <p className={styles.readonlyType}>
                {sourceType === 'git' ? m.sourceTypeGit : m.sourceTypePath}
              </p>
            ) : (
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
            )}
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
            </>
          ) : (
            <FolderPickerField apiClient={apiClient} locale={locale} allowAnyDirectory
              initialDir={editingSource?.configuration?.path || initialDir}
              value={localPath} onChange={setLocalPath} />
          )}

          <label className="check-row">
            <input
              type="checkbox"
              checked={autoCheck}
              onChange={(e) => setAutoCheck(e.target.checked)}
            />
            <span>{m.sourceAutoCheckCheckbox}</span>
          </label>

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
