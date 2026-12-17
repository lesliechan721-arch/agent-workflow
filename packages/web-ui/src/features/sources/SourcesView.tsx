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
import { createConcurrencyPool, type ConcurrencyPool } from '../../utils/concurrency.ts';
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
  checkedActiveIdentity?: string;
}

export function getSourceActiveIdentity(src: SourceStatusEntry | undefined): string {
  if (!src) return '';
  return JSON.stringify({
    snapshotDigest: src.active?.snapshotDigest ?? null,
    manifestDigest: src.active?.manifestDigest ?? null,
    resolvedCommit: src.active?.resolvedCommit ?? null,
    requestedRef: src.active?.requestedRef ?? null,
    activatedAt: src.active?.activatedAt ?? null,
    catalogVersion: src.catalogVersion ?? null,
    configMatchesActive: src.configMatchesActive ?? null,
  });
}

export function hasSourceUpdate(
  src: SourceStatusEntry,
  remoteEntry: SourceRemoteEntry | undefined,
): boolean {
  if (src.configMatchesActive === false) return true;
  if (!remoteEntry || remoteEntry.checked === false) return false;
  const candidate = remoteEntry.candidate;
  if (candidate && !src.active) {
    return true;
  }

  let comparedIdentity = false;
  if (candidate?.snapshotDigest && src.active?.snapshotDigest) {
    comparedIdentity = true;
    if (candidate.snapshotDigest !== src.active.snapshotDigest) return true;
  }
  if (candidate?.manifestDigest && src.active?.manifestDigest) {
    comparedIdentity = true;
    if (candidate.manifestDigest !== src.active.manifestDigest) return true;
  }
  if (candidate?.resolvedCommit && src.active?.resolvedCommit) {
    comparedIdentity = true;
    if (candidate.resolvedCommit !== src.active.resolvedCommit) return true;
  }
  if (comparedIdentity) {
    return false;
  }

  const changes = remoteEntry.impact?.changes;
  if (
    changes
    && ((changes.added?.length ?? 0) > 0
      || (changes.changed?.length ?? 0) > 0
      || (changes.removed?.length ?? 0) > 0)
  ) {
    return true;
  }
  if (
    candidate?.catalogVersion
    && src.catalogVersion
    && candidate.catalogVersion !== src.catalogVersion
  ) {
    return true;
  }
  return false;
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
  const [checkingAny, setCheckingAny] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState<'add' | 'edit'>('add');
  const [editingSource, setEditingSource] = useState<SourceStatusEntry | null>(null);

  // Add / Edit source form state
  const [sourceId, setSourceId] = useState('');
  const [sourceType, setSourceType] = useState<'git' | 'path'>('git');
  const [gitUrl, setGitUrl] = useState('');
  const [gitRef, setGitRef] = useState('');
  const [localPath, setLocalPath] = useState('');
  const [subdir, setSubdir] = useState('');
  const [autoCheck, setAutoCheck] = useState(true);
  const [setPrimary, setSetPrimary] = useState(false);

  const mountedRef = useRef(true);
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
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

  const enqueueSourceCheck = useCallback((id: string) => {
    const pool = poolRef.current;
    if (!pool) return;
    const srcAtStart = sourcesRef.current.find((s) => s.sourceId === id);
    const accepted = pool.enqueue(id, async (signal) => {
      try {
        const receipt = await apiClient.checkSource(id, signal);
        if (!mountedRef.current || signal.aborted) return;
        const remoteEntry = receipt.result.data.remote?.find((r) => r.sourceId === id)
          ?? receipt.result.data.remote?.[0];
        const checkedSource =
          receipt.result.data.sources?.find((s) => s.sourceId === id)
          ?? sourcesRef.current.find((s) => s.sourceId === id)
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
        if (!mountedRef.current) return;
        if (signal.aborted) {
          setChecks((prev) => ({ ...prev, [id]: { ...prev[id], checking: false } }));
          return;
        }
        setChecks((prev) => ({
          ...prev,
          [id]: {
            checking: false,
            failed: true,
            checkedActiveIdentity: getSourceActiveIdentity(sourcesRef.current.find((s) => s.sourceId === id) ?? srcAtStart),
          },
        }));
      }
    });
    if (accepted) {
      setCheckingAny(true);
      setChecks((prev) => ({ ...prev, [id]: { ...prev[id], checking: true, failed: false } }));
    }
  }, [apiClient]);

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
      enqueueSourceCheck(src.sourceId);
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
    setFormMode('add');
    setEditingSource(null);
    setSourceId('');
    setSourceType('git');
    setGitUrl('');
    setGitRef('');
    setLocalPath('');
    setSubdir('');
    setAutoCheck(true);
    setSetPrimary(false);
    setFormOpen(true);
  }

  function openEditModal(src: SourceStatusEntry): void {
    const isPath =
      src.configuration?.type === 'path'
      || src.configuration?.type === 'local'
      || Boolean(src.configuration?.path && !src.configuration?.url);
    const refPolicy = src.configuration?.refPolicy;
    const initialRef =
      refPolicy?.type === 'explicit'
        ? (refPolicy.ref ?? '')
        : '';
    const isPrimary = src.sourceId === primarySourceId || Boolean(src.configuration?.primary);

    setFormMode('edit');
    setEditingSource(src);
    setSourceId(src.sourceId);
    setSourceType(isPath ? 'path' : 'git');
    setGitUrl(src.configuration?.url ?? '');
    setGitRef(initialRef);
    setLocalPath(src.configuration?.path ?? '');
    setSubdir(src.configuration?.subdir ?? '');
    setAutoCheck(src.configuration?.autoCheck ?? true);
    setSetPrimary(isPrimary);
    setFormOpen(true);
  }

  function handleFormSubmit(event: FormEvent): void {
    event.preventDefault();
    const cleanId = formMode === 'edit' && editingSource ? editingSource.sourceId : sourceId.trim();
    if (!cleanId) return;

    let req: SourceMutationRequest;
    if (formMode === 'edit' && editingSource) {
      const isEditingPath =
        editingSource.configuration?.type === 'path'
        || editingSource.configuration?.type === 'local'
        || Boolean(editingSource.configuration?.path && !editingSource.configuration?.url);
      const prevSubdir = editingSource.configuration?.subdir;
      const cleanSubdir = subdir.trim();
      const prevRefPolicy = editingSource.configuration?.refPolicy;
      const prevExplicitRef = prevRefPolicy?.type === 'explicit' ? (prevRefPolicy.ref ?? '') : '';
      const nextRef = gitRef.trim();
      const refPatch: { ref?: string; defaultRef?: boolean } =
        nextRef !== prevExplicitRef
          ? (nextRef ? { ref: nextRef } : { defaultRef: true })
          : {};
      const wasPrimary =
        editingSource.sourceId === primarySourceId || Boolean(editingSource.configuration?.primary);

      req = {
        action: 'update',
        id: cleanId,
        ...(!isEditingPath
          ? {
              git: gitUrl.trim(),
              ...refPatch,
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

    setFormOpen(false);
    setEditingSource(null);
    setSourceId('');
    setGitUrl('');
    setGitRef('');
    setLocalPath('');
    setSubdir('');
    setAutoCheck(true);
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
            const location = src.configuration?.url ?? src.configuration?.path ?? '';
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
                    onClick={() => enqueueSourceCheck(src.sourceId)}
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
        open={formOpen}
        title={formMode === 'edit' ? m.sourceEditTitle : m.sourceAddTitle}
        closeLabel={m.close}
        onClose={() => setFormOpen(false)}
        footer={
          <>
            <button type="button" className="btn btn-quiet" onClick={() => setFormOpen(false)}>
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
              {formMode === 'edit' ? m.sourceEditSubmit : m.sourceAddSubmit}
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
              disabled={formMode === 'edit'}
              readOnly={formMode === 'edit'}
              onChange={(e) => setSourceId(e.target.value)}
              placeholder={m.sourceIdPlaceholder}
              required
            />
          </div>

          <div className="field">
            <span className="field-label">{m.sourceTypeLabel}</span>
            {formMode === 'edit' ? (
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
