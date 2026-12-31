import { TechnicalDetails } from '../../components/TechnicalDetails.tsx';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import {
  ApiClientError,
  contextRefToQuery,
  type ApiClient,
} from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  ConfigProfileDocumentDto,
  ConfigProfileShowData,
  ConfigProfileSummaryDto,
  SourceStatusEntry,
  TargetAvailabilityEntry,
  UiLocale,
} from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { ProfileCreateModal } from './ProfileCreateModal.tsx';
import { ProfileIssues } from './ProfileIssues.tsx';
import { ProfileDiff } from './ProfileDiff.tsx';
import { ProfileEditorView } from './ProfileEditorView.tsx';
import {
  effectiveProfileDiffs,
  formatProfileCodeMessage,
  formatProfileDiagnosticMessage,
  type RedactedFieldCoordinate,
} from './profileHelpers.ts';
import { formatProfileCount, formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import {
  ProfileSwitchModal,
  type ProfileApplyMode,
  type ProfileSwitchCompletionNotice,
} from './ProfileSwitchModal.tsx';
import styles from './ProfilesView.module.css';

export interface ProfilesViewProps {
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  targets: readonly TargetAvailabilityEntry[];
  pluginSummaries: readonly PluginSummaryView[];
  sources: readonly SourceStatusEntry[];
  resetSignal?: number;
  onRefreshAll: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  showToast: (msg: string) => void;
}

function hasProfile(data: ConfigProfileShowData | Record<string, never>): data is ConfigProfileShowData {
  return Boolean(data.document) || (data.status === 'invalid' && data.canEdit === false);
}

interface ActionErrorState {
  message: string;
  rawDetails?: string;
}

export function ProfilesView({
  activeContext,
  locale,
  apiClient,
  targets,
  pluginSummaries,
  sources,
  resetSignal = 0,
  onRefreshAll,
  onDirtyChange,
  onBusyChange,
  showToast,
}: ProfilesViewProps): ReactElement {
  const pm = getProfileMessages(locale);
  const gm = getMessages(locale);
  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);

  const [profiles, setProfiles] = useState<ConfigProfileSummaryDto[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<ActionErrorState | null>(null);
  const [actionError, setActionError] = useState<ActionErrorState | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailsById, setDetailsById] = useState<ReadonlyMap<string, ConfigProfileShowData>>(
    () => new Map(),
  );
  const [detailErrorsById, setDetailErrorsById] = useState<ReadonlyMap<string, ActionErrorState>>(
    () => new Map(),
  );
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);

  const [modal, setModal] = useState<
    | { kind: 'create'; source?: ConfigProfileSummaryDto }
    | { kind: 'delete'; profile: ConfigProfileSummaryDto }
    | { kind: 'update' | 'rebuild'; profile: ConfigProfileSummaryDto }
    | { kind: 'prune'; profile: ConfigProfileSummaryDto; initialMode?: 'apply-only' }
    | { kind: 'switch'; profile: ConfigProfileSummaryDto; initialMode: 'preview' | 'apply-only' | 'save-only' }
    | null
  >(null);
  const deleteTarget = modal?.kind === 'delete' ? modal.profile : null;
  const [modalError, setModalError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const [editingState, setEditingState] = useState<{
    profile: ConfigProfileShowData;
    loadGeneration: number;
    document: ConfigProfileDocumentDto;
    redactedFields: RedactedFieldCoordinate[];
  } | null>(null);
  const [pendingSyncNotice, setPendingSyncNotice] = useState<ProfileSwitchCompletionNotice | null>(null);
  const [disconnectedModesById, setDisconnectedModesById] = useState<
    ReadonlyMap<string, ProfileApplyMode>
  >(() => new Map());

  const mountedRef = useRef(true);
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const navSeqRef = useRef(0);
  const editLoadGenerationRef = useRef(0);
  const editAbortRef = useRef<AbortController | null>(null);
  const expandedIdRef = useRef(expandedId);
  expandedIdRef.current = expandedId;

  const hasActiveModal = modal !== null;

  const abortPendingEdit = useCallback(() => {
    editAbortRef.current?.abort();
    editAbortRef.current = null;
  }, []);

  function openModal(next: NonNullable<typeof modal>) {
    navSeqRef.current += 1;
    abortPendingEdit();
    setModalError(null);
    setModal(next);
  }

  function openSwitchSurface(profile: ConfigProfileSummaryDto, initialMode: 'preview' | 'apply-only' | 'save-only') {
    if (profile.status !== 'invalid') openModal({ kind: 'switch', profile, initialMode });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      editAbortRef.current?.abort();
      onDirtyChange?.(false);
      onBusyChange?.(false);
    };
  }, [onDirtyChange, onBusyChange]);

  const pluginDisplayNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of pluginSummaries) {
      map.set(s.item.pluginId, s.displayName);
    }
    return map;
  }, [pluginSummaries]);
  const pluginDisplayNamesRef = useRef(pluginDisplayNames);
  pluginDisplayNamesRef.current = pluginDisplayNames;

  const invalidateDetailCache = useCallback((id: string) => {
    setDetailsById((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
    setDetailErrorsById((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const clearProfileRecoveryState = useCallback((id: string) => {
    setDisconnectedModesById((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
    setPendingSyncNotice((prev) => (prev?.profileId === id ? null : prev));
  }, []);

  const loadDetail = useCallback(
    async (id: string, signal?: AbortSignal): Promise<ConfigProfileShowData | null> => {
      const mySeq = ++detailSeqRef.current;
      setDetailLoadingId(id);
      setDetailErrorsById((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      try {
        const res = await apiClient.getProfile(id, contextQuery, locale, signal);
        if (!mountedRef.current || signal?.aborted || mySeq !== detailSeqRef.current) {
          return null;
        }
        const data = res.result.data;
        if (res.result.status !== 'success' || !hasProfile(data)) {
          const firstDiag = res.result.diagnostics?.[0];
          const errState: ActionErrorState = {
            message: firstDiag
              ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNamesRef.current)
              : gm.errRequestFailed,
            rawDetails: firstDiag?.message,
          };
          setDetailsById((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Map(prev);
            next.delete(id);
            return next;
          });
          setDetailErrorsById((prev) => {
            const next = new Map(prev);
            next.set(id, errState);
            return next;
          });
          return null;
        }
        setDetailsById((prev) => {
          const next = new Map(prev);
          next.set(id, data);
          return next;
        });
        return data;
      } catch (err) {
        if (!mountedRef.current || signal?.aborted || mySeq !== detailSeqRef.current) {
          return null;
        }
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        setDetailErrorsById((prev) => {
          const next = new Map(prev);
          next.set(id, {
            message: code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed,
          });
          return next;
        });
        return null;
      } finally {
        if (mountedRef.current && mySeq === detailSeqRef.current) {
          setDetailLoadingId(null);
        }
      }
    },
    [apiClient, contextQuery, gm.errRequestFailed, gm.errWriteInProgress, locale],
  );

  const loadProfiles = useCallback(
    async (signal?: AbortSignal) => {
      const mySeq = ++listSeqRef.current;
      setListLoading(true);
      setListError(null);
      try {
        const res = await apiClient.listProfiles(contextQuery, locale, signal);
        if (!mountedRef.current || signal?.aborted || mySeq !== listSeqRef.current) return;
        if (res.result.status !== 'success') {
          const firstDiag = res.result.diagnostics?.[0];
          setListError({
            message: firstDiag
              ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNamesRef.current)
              : gm.errRequestFailed,
            rawDetails: firstDiag?.message,
          });
          return;
        }
        const list = res.result.data?.profiles ?? [];
        setProfiles(list);
        if (expandedIdRef.current && list.some((p) => p.id === expandedIdRef.current)) {
          void loadDetail(expandedIdRef.current, signal);
        }
      } catch (err) {
        if (!mountedRef.current || signal?.aborted || mySeq !== listSeqRef.current) return;
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        setListError({
          message: code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed,
        });
      } finally {
        if (mountedRef.current && mySeq === listSeqRef.current) {
          setListLoading(false);
        }
      }
    },
    [apiClient, contextQuery, gm.errRequestFailed, gm.errWriteInProgress, locale, loadDetail],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadProfiles(controller.signal);
    return () => controller.abort();
  }, [loadProfiles]);

  async function handleToggleExpand(profile: ConfigProfileSummaryDto): Promise<void> {
    if (expandedId === profile.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(profile.id);
    await loadDetail(profile.id);
  }

  async function handleOpenEditor(profile: ConfigProfileSummaryDto): Promise<void> {
    if (actionBusy || (modal && modal.kind !== 'prune')) return;
    setModal(null);
    const myNavSeq = ++navSeqRef.current;
    abortPendingEdit();
    const controller = new AbortController();
    editAbortRef.current = controller;
    setActionError(null);

    try {
      // Always fetch fresh `show` detail so consecutive edits never reuse stale cache
      const res = await apiClient.getProfile(profile.id, contextQuery, locale, controller.signal);
      if (!mountedRef.current || controller.signal.aborted || myNavSeq !== navSeqRef.current) {
        return;
      }
      const detail = res.result.data;
      if (res.result.status !== 'success' || !hasProfile(detail)) {
        const firstDiag = res.result.diagnostics?.[0];
        setActionError({
          message: firstDiag
            ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
            : detail?.invalidCode ? formatProfileCodeMessage(detail.invalidCode, locale) : gm.errRequestFailed,
          rawDetails: firstDiag?.message,
        });
        return;
      }

      setDetailsById((prev) => {
        const next = new Map(prev);
        next.set(profile.id, detail);
        return next;
      });
      setDetailErrorsById((prev) => {
        if (!prev.has(profile.id)) return prev;
        const next = new Map(prev);
        next.delete(profile.id);
        return next;
      });
      if (!detail.canEdit || !detail.document) {
        // The file may have changed since list. Keep its recovery actions available when collapsed.
        setProfiles(prev => prev.map(item => item.id === profile.id ? detail : item));
        setExpandedId(profile.id);
        return;
      }
      const loadGeneration = ++editLoadGenerationRef.current;
      setEditingState({
        profile: detail,
        loadGeneration,
        document: detail.document,
        redactedFields: detail.redactedFields ? [...detail.redactedFields] : [],
      });
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted || myNavSeq !== navSeqRef.current) {
        return;
      }
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setActionError({
        message: code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed,
      });
    }
  }

  async function handleConfirmDelete(): Promise<void> {
    if (!deleteTarget || actionBusy) return;
    const target = deleteTarget;
    setActionBusy(true);
    setModalError(null);
    onBusyChange?.(true);
    try {
      const res = await apiClient.deleteProfile(target.id, contextQuery);
      if (!mountedRef.current) return;
      if (res.result.status !== 'success') {
        const firstDiag = res.result.diagnostics?.[0];
        const msg = firstDiag
          ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
          : gm.errRequestFailed;
        setModalError(msg);
        showToast(msg);
        return;
      }
      setModal(null);
      setModalError(null);
      invalidateDetailCache(target.id);
      clearProfileRecoveryState(target.id);
      if (expandedId === target.id) setExpandedId(null);
      showToast(pm.deleteDoneToast);
      await loadProfiles();
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      const msg = code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed;
      setModalError(msg);
      showToast(msg);
    } finally {
      if (mountedRef.current) {
        setActionBusy(false);
        onBusyChange?.(false);
      }
    }
  }

  async function handleResult(notice: ProfileSwitchCompletionNotice | null, id?: string) {
    if (id) {
      invalidateDetailCache(id);
      clearProfileRecoveryState(id);
    }
    if (notice?.kind === 'disconnected' && !notice.prune) {
      setDisconnectedModesById(prev => new Map(prev).set(notice.profileId, notice.mode ?? 'apply'));
    }
    setPendingSyncNotice(notice);
    await Promise.all([loadProfiles(), onRefreshAll()]);
  }

  // Full-width offline editor view (keyed by profileId:loadGeneration so switching never bleeds state)
  if (editingState) {
    return (
      <ProfileEditorView
        key={`${editingState.profile.id}:${editingState.loadGeneration}`}
        profile={editingState.profile}
        onResult={handleResult}
        initialDocument={editingState.document}
        initialIssues={editingState.profile.issues ?? []}
        initialRedactedFields={editingState.redactedFields}
        activeContext={activeContext}
        locale={locale}
        apiClient={apiClient}
        targets={targets}
        pluginSummaries={pluginSummaries}
        sources={sources}
        resetSignal={resetSignal}
        onBack={() => {
          setEditingState(null);
          onDirtyChange?.(false);
          void loadProfiles();
        }}
        onSaved={async (updatedDoc) => {
          invalidateDetailCache(updatedDoc.id);
          clearProfileRecoveryState(updatedDoc.id);
          await loadProfiles();
        }}
        onDirtyChange={onDirtyChange}
        onBusyChange={onBusyChange}
        showToast={showToast}
      />
    );
  }

  function renderInlineDetail(profile: ConfigProfileSummaryDto): ReactElement {
    const detail = detailsById.get(profile.id);
    const detailError = detailErrorsById.get(profile.id);
    const isLoadingDetail = detailLoadingId === profile.id && !detail && !detailError;
    const diffs = detail ? effectiveProfileDiffs(detail) : [];
    const changed = diffs.filter(d => d.kind !== 'unchanged').length;
    const valid = profile.status !== 'invalid';
    return (
      <div className={styles.profileDetail}>
        {profile.description && <p>{profile.description}</p>}
        {isLoadingDetail ? (
          <p className="modal-copy">{pm.loadingDetail}</p>
        ) : detailError ? (
          <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
            <div className={styles.receiptBody}>
              <div className={styles.receiptTitle}>
                <Icon name="warning" size="xs" />
                <span>{pm.detailLoadErrorTitle}</span>
              </div>
              <p className={styles.receiptCopy}>{detailError.message}</p>
              {detailError.rawDetails ? (
                <TechnicalDetails locale={locale} summary={pm.techDetailsTitle} value={detailError.rawDetails} />
              ) : null}
            </div>
            <div className={styles.receiptActions}>
              <button
                type="button"
                className="btn btn-soft"
                onClick={() => void loadDetail(profile.id)}
              >
                {pm.retryLoad}
              </button>
            </div>
          </div>
        ) : (
          <>
            {!profile.canEdit && profile.canRebuildFromCurrent && <p role="alert">{pm.backup}</p>}
            {profile.canEdit && <>
              <ProfileIssues issues={detail?.issues ?? []} locale={locale} pluginDisplayNames={pluginDisplayNames} />
              {!!profile.inactiveLayerCount && <p className="field-hint">{pm.inactiveKept}</p>}
              {!!profile.obsoleteCount && valid && <p className="field-hint">{pm.copySkip}</p>}
              {profile.active && profile.status === 'drifted' &&
                <div className={styles.drift}>
                  {pm.drift}
                  <button type="button" className="btn btn-amber-soft" onClick={() => openModal({ kind: 'update', profile })}>
                    {pm.reconcile}
                  </button>
                </div>}
              <div className={styles.diffSectionLabel}>
                <span className="tabular">
                  {changed > 0
                    ? `${pm.diffTitlePrefix}${changed}${pm.diffTitleSuffix}`
                    : valid ? pm.noChanges : pm.statusInvalid}
                </span>
                <div className={styles.headActions}>
                  <button type="button" className="btn btn-quiet" disabled={!valid || profile.blockingIssueCount > 0} onClick={() => openModal({ kind: 'create', source: profile })}>
                    <Icon name="copy" size="xs" />{pm.copyTitle}
                  </button>
                  <button type="button" className="btn btn-soft" onClick={() => openModal({ kind: 'update', profile })}>
                    {pm.updateTitle}
                  </button>
                </div>
              </div>
              {diffs.length > 0 && <ProfileDiff showEmpty={false} diffs={diffs} activeContext={activeContext}
                pluginDisplayNames={pluginDisplayNames} apiClient={apiClient} locale={locale} />}
            </>}
            <TechnicalDetails locale={locale} summary={pm.techDetailsTitle} value={{
              [pm.techProfileId]: profile.id,
              [pm.techManagedPlugins]: Object.keys(detail?.document?.plugins ?? {}),
            }} />
          </>
        )}
      </div>
    );
  }

  const active = profiles.find(profile => profile.active);
  return (
    <section className={styles.inner} aria-label={pm.pageTitle}>
      <header className={styles.head}>
        <h1 className={styles.title}>{pm.pageTitle}</h1>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => openModal({ kind: 'create' })}
        >
          <Icon name="plus" size="xs" />
          <span>{pm.btnSaveCurrent}</span>
        </button>
      </header>
      <p className={styles.desc}>
        {active &&
          <strong>{formatProfileMessage(pm.currentName, { name: active.name })} </strong>}
        {pm.pageDesc}
      </p>

      {actionError ? (
        <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>{pm.actionErrorTitle}</span>
            </div>
            <p className={styles.receiptCopy}>{actionError.message}</p>
            {actionError.rawDetails ? (
              <TechnicalDetails locale={locale} summary={pm.techDetailsTitle} value={actionError.rawDetails} />
            ) : null}
          </div>
          <div className={styles.receiptActions}>
            <button type="button" className="btn btn-quiet" onClick={() => setActionError(null)}>
              {pm.close}
            </button>
          </div>
        </div>
      ) : null}

      {pendingSyncNotice ? (
        <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="status">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <span className="status-dot status-dot-warn" aria-hidden="true" />
              <span>
                {pendingSyncNotice.kind === 'saved-only'
                  ? pm.pendingSavedOnlyTitle
                  : pendingSyncNotice.kind === 'disconnected'
                    ? pm.pendingDisconnectedTitle
                    : pm.pendingPartialTitle}
              </span>
            </div>
            <p className={styles.receiptCopy}>
              {pendingSyncNotice.kind === 'saved-only'
                ? `${pm.pendingSavedOnlyDescPrefix}${pendingSyncNotice.profileName}${pm.pendingSavedOnlyDescSuffix}`
                : pendingSyncNotice.kind === 'disconnected'
                  ? pendingSyncNotice.mode === 'save-only'
                    ? `${pm.pendingDisconnectedSaveOnlyDescPrefix}${pendingSyncNotice.profileName}${pm.pendingDisconnectedSaveOnlyDescSuffix}`
                    : `${pm.pendingDisconnectedDescPrefix}${pendingSyncNotice.profileName}${pm.pendingDisconnectedDescSuffix}`
                  : `${pm.pendingPartialDescPrefix}${pendingSyncNotice.profileName}${pm.pendingPartialDescSuffix}`}
            </p>
          </div>
          <div className={styles.receiptActions}>
            <button
              type="button"
              className="btn btn-amber-soft"
              onClick={() => {
                const found = profiles.find((p) => p.id === pendingSyncNotice.profileId);
                if (found) {
                  if (pendingSyncNotice.prune) {
                    if (pendingSyncNotice.kind === 'disconnected') void handleResult(null, found.id);
                    else openModal({ kind: 'prune', profile: found, initialMode: 'apply-only' });
                    return;
                  }
                  if (pendingSyncNotice.kind === 'disconnected' && pendingSyncNotice.mode === 'save-only') {
                    openSwitchSurface(found, 'save-only');
                  } else {
                    const useApplyOnly =
                      pendingSyncNotice.kind !== 'disconnected' || found.status === 'matched';
                    openSwitchSurface(found, useApplyOnly ? 'apply-only' : 'preview');
                  }
                }
              }}
            >
              {pendingSyncNotice.prune && pendingSyncNotice.kind === 'disconnected' ? gm.refreshCheck
                : pendingSyncNotice.kind === 'saved-only' ? pm.btnApplyNow
                : pendingSyncNotice.kind === 'disconnected' && pendingSyncNotice.mode === 'save-only'
                  ? pm.btnRetrySaveOnly
                  : pm.btnRetryApply}
            </button>
          </div>
        </div>
      ) : null}

      {listLoading && profiles.length === 0 ? (
        <p className="modal-copy">{pm.loadingList}</p>
      ) : listError ? (
        <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>{pm.listLoadErrorTitle}</span>
            </div>
            <p className={styles.receiptCopy}>{listError.message}</p>
            {listError.rawDetails ? (
              <TechnicalDetails locale={locale} summary={pm.techDetailsTitle} value={listError.rawDetails} />
            ) : null}
          </div>
          <div className={styles.receiptActions}>
            <button type="button" className="btn btn-soft" onClick={() => void loadProfiles()}>
              {pm.retryLoad}
            </button>
          </div>
        </div>
      ) : profiles.length === 0 ? (
        <div className="empty-state">
          <h2 className="empty-title">{pm.emptyTitle}</h2>
          <p className="empty-desc">{pm.emptyDesc}</p>
        </div>
      ) : (
        <ul className={styles.profileList} aria-label={pm.listAria}>
          {profiles.map((summary) => {
            const expanded = expandedId === summary.id;
            const detail = expanded ? detailsById.get(summary.id) : undefined;
            const profile = detail?.id === summary.id ? detail : summary;
            const isMatched = profile.status === 'matched';
            const isInvalid = profile.status === 'invalid';
            const damaged = isInvalid && !profile.canEdit;
            const sourceOnly = isInvalid && !damaged && profile.prunableIssueCount === 0
              && profile.blockingIssueCount > 0 && (!profile.invalidCode || profile.invalidCode === 'profileSourceMissing'
                || profile.invalidCode === 'profileSourceIdentityMismatch');
            const unsafe = damaged && profile.safeRegularFile !== true;
            const protectedReason = profile.isDefault || profile.id === 'default'
              ? pm.protectedDefault : profile.active ? pm.protectedActive : undefined;
            const disconnectedMode = !isInvalid ? disconnectedModesById.get(profile.id) : undefined;
            const status = damaged
              ? profile.invalidCode === 'profileVersionUnsupported' ? pm.unsupported : pm.damaged
              : sourceOnly ? pm.sourceUnavailable
              : isInvalid ? formatProfileMessage(pm.repair, { n: profile.blockingIssueCount + profile.obsoleteCount })
              : profile.obsoleteCount ? formatProfileMessage(pm.obsolete, { n: profile.obsoleteCount })
              : isMatched ? pm.statusMatched : formatProfileCount(profile.changedFieldCount, pm.statusDiffOne, pm.statusDiff);
            const toggle = () => void handleToggleExpand(profile);

            return (
              <li
                key={profile.id}
                className={styles.profileItem}
                data-expanded={expanded ? 'true' : 'false'}
              >
                <div className={styles.profileRow} onClick={event => {
                  if (event.target === event.currentTarget) toggle();
                }}>
                  <button
                    type="button"
                    className={styles.profileRowTrigger}
                    aria-expanded={expanded}
                    onClick={toggle}
                  >
                    <Icon
                      name="chevronRight"
                      size="xs"
                      className={`${styles.rowChev} ${expanded ? styles.rowChevOpen : ''}`}
                    />
                    <span className={styles.rowHead}>
                      <span className={styles.rowName}>{profile.name}</span>
                      {profile.active && <span className={styles.activeBadge}>{pm.current}</span>}
                      {profile.isDefault && <span className={styles.defaultBadge}>{pm.defaultLabel}</span>}
                      <span className={styles.rowStatus} data-state={isInvalid ? 'error' : profile.obsoleteCount ? 'warn' : 'ok'}>
                        {(isInvalid || profile.obsoleteCount > 0) &&
                          <span className={isInvalid ? 'status-dot status-dot-danger' : 'status-dot status-dot-warn'} aria-hidden="true" />}
                        <span>{status}</span>
                      </span>
                    </span>
                  </button>

                  <div className={styles.rowActions}>
                    {sourceOnly && <button type="button" className="btn btn-soft" aria-expanded={expanded}
                      onClick={toggle}>{pm.howToRestore}</button>}
                    {damaged && profile.canRebuildFromCurrent &&
                      <button type="button" className="btn btn-soft" onClick={() => openModal({ kind: 'rebuild', profile })}>
                        {pm.rebuildDefault}
                      </button>}
                    {profile.canEdit && profile.prunableIssueCount > 0 &&
                      <button type="button" className="btn btn-amber-soft" onClick={() => openModal({ kind: 'prune', profile })}>
                        {pm.prune}
                      </button>}
                    {disconnectedMode ? (
                      <button type="button" className="btn btn-amber-soft"
                        onClick={() => openSwitchSurface(profile, disconnectedMode === 'save-only'
                          ? 'save-only' : isMatched ? 'apply-only' : 'preview')}>
                        {disconnectedMode === 'save-only' ? pm.btnRetrySaveOnly : pm.btnRetryApply}
                      </button>
                    ) : !isInvalid && (!profile.active || !isMatched) && (
                      <button type="button" className="btn btn-accent-soft" onClick={() => openSwitchSurface(profile, 'preview')}>
                        {profile.active ? pm.btnReapply : pm.actionSwitch}
                      </button>
                    )}
                    {profile.canEdit && <button type="button" className="btn btn-quiet" disabled={hasActiveModal || actionBusy}
                      onClick={() => void handleOpenEditor(profile)}>{pm.actionEdit}</button>}
                    {!unsafe && <>
                      <span className={styles.rowActionSep} aria-hidden="true" />
                      <button type="button" className="btn btn-danger-quiet" disabled={Boolean(protectedReason)}
                        title={protectedReason} onClick={() => openModal({ kind: 'delete', profile })}>{pm.actionDelete}</button>
                    </>}
                  </div>
                </div>
                {unsafe && <p className={styles.invalid} role="alert">{pm.unsafe}</p>}
                {damaged && !unsafe && profile.active && !profile.isDefault &&
                  <p className={styles.invalid}>{pm.protectedActive}</p>}
                {expanded ? renderInlineDetail(profile) : null}
              </li>
            );
          })}
        </ul>
      )}

      {modal && modal.kind !== 'create' && modal.kind !== 'delete' && <ProfileSwitchModal
        key={navSeqRef.current}
        profile={modal.profile}
        operation={modal.kind === 'update' ? { kind: 'update', profiles }
          : modal.kind === 'rebuild' ? { kind: 'rebuild' }
          : modal.kind === 'prune' ? { kind: 'prune', onEdit: () => void handleOpenEditor(modal.profile) } : undefined}
        initialMode={modal.kind === 'switch' || modal.kind === 'prune' ? modal.initialMode : 'preview'}
        activeContext={activeContext}
        locale={locale}
        apiClient={apiClient}
        pluginDisplayNames={pluginDisplayNames}
        onClose={() => setModal(null)}
        onBusyChange={onBusyChange}
        onDisconnected={(profile, mode) => {
          if (modal.kind === 'prune') {
            setPendingSyncNotice({ kind: 'disconnected', profileId: profile.id, profileName: profile.name, mode, prune: true });
            return;
          }
          setDisconnectedModesById(prev => new Map(prev).set(profile.id, mode));
          setPendingSyncNotice({ kind: 'disconnected', profileId: profile.id, profileName: profile.name, mode });
        }}
        onCompleted={async (notice, id, committed) => {
          if (modal.kind === 'update' && committed && !notice) showToast(pm.updateDoneToast);
          if (modal.kind === 'rebuild' && committed && !notice) showToast(pm.rebuilt);
          await handleResult(notice, id);
        }}
      />}

      {modal?.kind === 'create' && <ProfileCreateModal
        source={modal.source}
        activeContext={activeContext}
        locale={locale}
        apiClient={apiClient}
        onClose={() => setModal(null)}
        onBusyChange={onBusyChange}
        onSaved={() => {
          setModal(null);
          showToast(pm.captureDoneToast);
          void loadProfiles();
        }}
      />}

      {/* Delete Confirmation Modal */}
      <ModalDialog
        open={Boolean(deleteTarget)}
        title={pm.deleteTitle}
        closeLabel={pm.close}
        dismissible={!actionBusy}
        onClose={() => {
          setModal(null);
          setModalError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={actionBusy}
              onClick={() => {
                setModal(null);
                setModalError(null);
              }}
            >
              {pm.cancel}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={actionBusy}
              onClick={() => void handleConfirmDelete()}
            >
              {pm.deleteConfirmBtn}
            </button>
          </>
        }
      >
        <p className="modal-copy">
          {pm.deleteDescPrefix}
          {deleteTarget?.name}
          {pm.deleteDescSuffix}
        </p>
        {modalError ? (
          <div className="inline-error" role="alert">
            {modalError}
          </div>
        ) : null}
      </ModalDialog>

    </section>
  );
}
