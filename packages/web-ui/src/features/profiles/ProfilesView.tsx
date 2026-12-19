import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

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
  ConfigProfileFieldDiffDto,
  ConfigProfileShowData,
  ConfigProfileSummaryDto,
  SourceStatusEntry,
  TargetAvailabilityEntry,
  UiLocale,
} from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { ProfileCaptureModal } from './ProfileCaptureModal.tsx';
import { ProfileEditorView } from './ProfileEditorView.tsx';
import {
  formatDiffValue,
  formatLayerLabel,
  formatProfileCodeMessage,
  formatProfileDiagnosticMessage,
  formatUnsetProjection,
  groupDiffsByPluginLayer,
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

  const [switchTarget, setSwitchTarget] = useState<{
    sessionId: number;
    profile: ConfigProfileSummaryDto;
    initialMode: 'preview' | 'apply-only' | 'save-only';
  } | null>(null);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ConfigProfileSummaryDto | null>(null);
  const [updateTarget, setUpdateTarget] = useState<ConfigProfileSummaryDto | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const [editingState, setEditingState] = useState<{
    profileId: string;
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

  const hasActiveModal = Boolean(switchTarget || captureOpen || deleteTarget || updateTarget);

  const abortPendingEdit = useCallback(() => {
    editAbortRef.current?.abort();
    editAbortRef.current = null;
  }, []);

  const openSwitchSurface = useCallback(
    (profile: ConfigProfileSummaryDto, initialMode: 'preview' | 'apply-only' | 'save-only') => {
      const sessionId = ++navSeqRef.current;
      abortPendingEdit();
      setEditingState(null);
      setCaptureOpen(false);
      setDeleteTarget(null);
      setUpdateTarget(null);
      setModalError(null);
      setSwitchTarget({ sessionId, profile, initialMode });
    },
    [abortPendingEdit],
  );

  const openCaptureSurface = useCallback(() => {
    navSeqRef.current += 1;
    abortPendingEdit();
    setSwitchTarget(null);
    setDeleteTarget(null);
    setUpdateTarget(null);
    setModalError(null);
    setCaptureOpen(true);
  }, [abortPendingEdit]);

  const openDeleteSurface = useCallback(
    (profile: ConfigProfileSummaryDto) => {
      navSeqRef.current += 1;
      abortPendingEdit();
      setSwitchTarget(null);
      setCaptureOpen(false);
      setUpdateTarget(null);
      setModalError(null);
      setDeleteTarget(profile);
    },
    [abortPendingEdit],
  );

  const openUpdateSurface = useCallback(
    (profile: ConfigProfileSummaryDto) => {
      navSeqRef.current += 1;
      abortPendingEdit();
      setSwitchTarget(null);
      setCaptureOpen(false);
      setDeleteTarget(null);
      setModalError(null);
      setUpdateTarget(profile);
    },
    [abortPendingEdit],
  );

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
        const data = res.result.data as ConfigProfileShowData | undefined;
        if (res.result.status !== 'success' || !data?.document) {
          const firstDiag = res.result.diagnostics?.[0];
          const errState: ActionErrorState = {
            message: firstDiag
              ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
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
    [apiClient, contextQuery, gm.errRequestFailed, gm.errWriteInProgress, locale, pluginDisplayNames],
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
              ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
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
    [apiClient, contextQuery, gm.errRequestFailed, gm.errWriteInProgress, locale, loadDetail, pluginDisplayNames],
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
    if (hasActiveModal || actionBusy) return;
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
      const detail = res.result.data as ConfigProfileShowData | undefined;
      if (res.result.status !== 'success' || !detail?.document) {
        const firstDiag = res.result.diagnostics?.[0];
        setActionError({
          message: firstDiag
            ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
            : gm.errRequestFailed,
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
      setSwitchTarget(null);
      setCaptureOpen(false);
      setDeleteTarget(null);
      setUpdateTarget(null);
      setModalError(null);
      const loadGeneration = ++editLoadGenerationRef.current;
      setEditingState({
        profileId: profile.id,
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
      setDeleteTarget(null);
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

  async function handleConfirmUpdateFromCurrent(): Promise<void> {
    if (!updateTarget || actionBusy) return;
    const target = updateTarget;
    setActionBusy(true);
    setModalError(null);
    onBusyChange?.(true);
    try {
      const res = await apiClient.saveProfile({
        ...contextQuery,
        id: target.id,
        overwrite: true,
        reuseExistingScope: true,
      });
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
      setUpdateTarget(null);
      setModalError(null);
      invalidateDetailCache(target.id);
      clearProfileRecoveryState(target.id);
      showToast(pm.updateDoneToast);
      await loadProfiles();
      if (expandedIdRef.current === target.id) {
        await loadDetail(target.id);
      }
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

  // Full-width offline editor view (keyed by profileId:loadGeneration so switching never bleeds state)
  if (editingState) {
    return (
      <ProfileEditorView
        key={`${editingState.profileId}:${editingState.loadGeneration}`}
        profileId={editingState.profileId}
        initialDocument={editingState.document}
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

  function renderDiffItem(d: ConfigProfileFieldDiffDto): ReactElement {
    if (d.kind === 'unset') {
      const projection = formatUnsetProjection(d.effectiveAfterUnset, locale);
      return (
        <div key={`${d.pluginId}:${d.layer}:${d.fieldKey}`} className={styles.diffItem}>
          <div className={styles.diffItemTop}>
            <span className={styles.diffFieldLabel}>{d.fieldKey}</span>
            <span className={projection.isInvalid ? styles.deltaInvalid : styles.deltaUnset}>
              {pm.badgeUnset}
            </span>
          </div>
          <div className={styles.diffValues}>
            <div className={styles.diffOld}>{formatDiffValue(d.currentValue, locale)}</div>
            <div className={projection.isInvalid ? styles.diffNewInvalid : styles.diffNewUnset}>
              {projection.text}
            </div>
            {projection.issueMessages.map((msg, idx) => (
              <div key={idx} className={styles.diffIssueNote}>
                {msg}
              </div>
            ))}
          </div>
        </div>
      );
    }

    if (d.kind === 'add') {
      return (
        <div key={`${d.pluginId}:${d.layer}:${d.fieldKey}`} className={styles.diffItem}>
          <div className={styles.diffItemTop}>
            <span className={styles.diffFieldLabel}>{d.fieldKey}</span>
            <span className={styles.deltaAdd}>{pm.badgeAdd}</span>
          </div>
          <div className={styles.diffValues}>
            <div className={styles.diffOld}>{pm.valueNotSet}</div>
            <div className={styles.diffNew}>{formatDiffValue(d.targetValue, locale)}</div>
          </div>
        </div>
      );
    }

    return (
      <div key={`${d.pluginId}:${d.layer}:${d.fieldKey}`} className={styles.diffItem}>
        <div className={styles.diffItemTop}>
          <span className={styles.diffFieldLabel}>{d.fieldKey}</span>
          <span className={styles.deltaChange}>{pm.badgeChange}</span>
        </div>
        <div className={styles.diffValues}>
          <div className={styles.diffOld}>{formatDiffValue(d.currentValue, locale)}</div>
          <div className={styles.diffNew}>{formatDiffValue(d.targetValue, locale)}</div>
        </div>
      </div>
    );
  }

  function renderInlineDetail(profile: ConfigProfileSummaryDto): ReactElement {
    const detail = detailsById.get(profile.id);
    const detailError = detailErrorsById.get(profile.id);
    const isLoadingDetail = detailLoadingId === profile.id && !detail && !detailError;
    const allDiffs = detail?.diffs ?? [];
    const changedDiffs = allDiffs.filter((d) => d.kind !== 'unchanged');
    const unchangedDiffs = allDiffs.filter((d) => d.kind === 'unchanged');
    const changedGroups = groupDiffsByPluginLayer(changedDiffs);
    const unchangedGroups = groupDiffsByPluginLayer(unchangedDiffs);
    const managedPlugins = Object.keys(detail?.document?.plugins ?? {});
    const invalidCode = profile.invalidCode ?? profile.code;
    const localizedInvalidCopy = formatProfileCodeMessage(invalidCode, locale);
    const rawUnsetIssues: Array<{ fieldKey: string; message: string }> = [];
    for (const d of changedDiffs) {
      if (d.kind !== 'unset') continue;
      const projection = formatUnsetProjection(d.effectiveAfterUnset, locale);
      for (const message of projection.rawIssueMessages) {
        rawUnsetIssues.push({ fieldKey: d.fieldKey, message });
      }
    }

    const showDetailDesc =
      profile.status === 'invalid' && Boolean(profile.description);

    return (
      <div className={styles.profileDetail}>
        {showDetailDesc ? <p className={styles.detailDesc}>{profile.description}</p> : null}

        {profile.status === 'invalid' ? (
          <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
            <div className={styles.receiptBody}>
              <div className={styles.receiptTitle}>
                <Icon name="warning" size="xs" />
                <span>{pm.statusInvalid}</span>
              </div>
              <p className={styles.receiptCopy}>{localizedInvalidCopy}</p>
            </div>
          </div>
        ) : null}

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
                <details className="quiet-disclosure">
                  <summary>
                    <Icon name="chevronRight" size="xs" className="chev" />
                    <span>{pm.techDetailsTitle}</span>
                  </summary>
                  <div className="disclosure-body">
                    <p className={styles.receiptCopy}>{detailError.rawDetails}</p>
                  </div>
                </details>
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
            <div className={styles.diffSectionLabel}>
              <span className="tabular">
                {changedDiffs.length > 0
                  ? `${pm.diffTitlePrefix}${changedDiffs.length}${pm.diffTitleSuffix}`
                  : `${pm.diffMatchedSummaryPrefix}${allDiffs.length}${pm.diffMatchedSummarySuffix}`}
              </span>
              {profile.status !== 'invalid' ? (
                <button
                  type="button"
                  className={`btn btn-soft ${styles.btnRow}`}
                  onClick={() => openUpdateSurface(profile)}
                >
                  {pm.btnUpdateFromCurrent}
                </button>
              ) : null}
            </div>

            {changedGroups.length > 0 ? (
              <div className={styles.diffGroups}>
                {changedGroups.map((group) => (
                  <div key={group.key} className={styles.diffGroup}>
                    <div className={styles.diffGroupHead}>
                      <span className={styles.diffPluginName}>
                        {pluginDisplayNames.get(group.pluginId) ?? group.pluginId} ·{' '}
                        {formatLayerLabel(group.layer, locale)}
                      </span>
                      <span className={`${styles.diffLayerMeta} tabular`}>
                        {formatProfileCount(group.items.length, pm.diffGroupCountOne, pm.diffGroupCount)}
                      </span>
                    </div>
                    {group.items.map((d) => renderDiffItem(d))}
                  </div>
                ))}
              </div>
            ) : null}

            {unchangedGroups.length > 0 ? (
              <details className="quiet-disclosure">
                <summary>
                  <Icon name="chevronRight" size="xs" className="chev" />
                  <span className="tabular">
                    {formatProfileMessage(pm.unchangedFold, { n: unchangedDiffs.length })}
                  </span>
                </summary>
                <div className="disclosure-body">
                  <div className={styles.diffGroups}>
                    {unchangedGroups.map((group) => (
                      <div key={group.key} className={styles.diffGroup}>
                        <div className={styles.diffGroupHead}>
                          <span className={styles.diffPluginName}>
                            {pluginDisplayNames.get(group.pluginId) ?? group.pluginId} ·{' '}
                            {formatLayerLabel(group.layer, locale)}
                          </span>
                          <span className={`${styles.diffLayerMeta} tabular`}>
                            {formatProfileCount(group.items.length, pm.diffGroupItemsOne, pm.diffGroupItems)}
                          </span>
                        </div>
                        <ul className={styles.summaryFields}>
                          {group.items.map((item) => (
                            <li
                              key={`${item.pluginId}:${item.layer}:${item.fieldKey}`}
                              className={styles.summaryFieldRow}
                            >
                              <span className={styles.summaryFieldKey}>{item.fieldKey}</span>
                              <span className={styles.summaryFieldVal}>
                                {formatDiffValue(item.targetValue ?? item.currentValue, locale)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>
              </details>
            ) : null}

            <details className="quiet-disclosure">
              <summary>
                <Icon name="chevronRight" size="xs" className="chev" />
                <span>{pm.techDetailsTitle}</span>
              </summary>
              <div className="disclosure-body">
                <dl className={styles.techGrid}>
                  <dt>{pm.techProfileId}</dt>
                  <dd>{profile.id}</dd>
                  {managedPlugins.length > 0 ? (
                    <>
                      <dt>{pm.techManagedPlugins}</dt>
                      <dd>{managedPlugins.join(', ')}</dd>
                    </>
                  ) : null}
                  {profile.status === 'invalid' && profile.message ? (
                    <>
                      <dt>{invalidCode ?? 'diagnostic'}</dt>
                      <dd>{profile.message}</dd>
                    </>
                  ) : null}
                  {rawUnsetIssues.map((iss, idx) => (
                    <Fragment key={`${iss.fieldKey}-${idx}`}>
                      <dt>{iss.fieldKey}</dt>
                      <dd>{iss.message}</dd>
                    </Fragment>
                  ))}
                </dl>
              </div>
            </details>
          </>
        )}
      </div>
    );
  }

  return (
    <section className={styles.inner} aria-label={pm.pageTitle}>
      <header className={styles.head}>
        <h1 className={styles.title}>{pm.pageTitle}</h1>
        <button
          type="button"
          className="btn btn-primary"
          onClick={openCaptureSurface}
        >
          <Icon name="plus" size="xs" />
          <span>{pm.btnSaveCurrent}</span>
        </button>
      </header>
      <p className={styles.desc}>{pm.pageDesc}</p>

      {actionError ? (
        <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>{pm.actionErrorTitle}</span>
            </div>
            <p className={styles.receiptCopy}>{actionError.message}</p>
            {actionError.rawDetails ? (
              <details className="quiet-disclosure">
                <summary>
                  <Icon name="chevronRight" size="xs" className="chev" />
                  <span>{pm.techDetailsTitle}</span>
                </summary>
                <div className="disclosure-body">
                  <p className={styles.receiptCopy}>{actionError.rawDetails}</p>
                </div>
              </details>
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
              {pendingSyncNotice.kind === 'saved-only'
                ? pm.btnApplyNow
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
              <details className="quiet-disclosure">
                <summary>
                  <Icon name="chevronRight" size="xs" className="chev" />
                  <span>{pm.techDetailsTitle}</span>
                </summary>
                <div className="disclosure-body">
                  <p className={styles.receiptCopy}>{listError.rawDetails}</p>
                </div>
              </details>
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
          {profiles.map((profile) => {
            const expanded = expandedId === profile.id;
            const isMatched = profile.status === 'matched';
            const isInvalid = profile.status === 'invalid';
            const disconnectedMode = !isInvalid ? disconnectedModesById.get(profile.id) : undefined;
            const invalidSummaryText = isInvalid
              ? formatProfileCodeMessage(profile.invalidCode ?? profile.code, locale)
              : null;

            return (
              <li
                key={profile.id}
                className={styles.profileItem}
                data-expanded={expanded ? 'true' : 'false'}
              >
                <div className={styles.profileRow}>
                  <button
                    type="button"
                    className={styles.profileRowTrigger}
                    aria-expanded={expanded}
                    onClick={() => void handleToggleExpand(profile)}
                  >
                    <Icon
                      name="chevronRight"
                      size="xs"
                      className={`${styles.rowChev} ${expanded ? styles.rowChevOpen : ''}`}
                    />
                    <div className={styles.rowMain}>
                      <div className={styles.rowHead}>
                        <span className={styles.rowName}>{profile.name}</span>
                        {isInvalid ? (
                          <span className={`${styles.rowStatus} ${styles.rowStatusInvalid}`}>
                            <span className="status-dot status-dot-danger" aria-hidden="true" />
                            <span>{pm.statusInvalid}</span>
                          </span>
                        ) : isMatched ? (
                          <span className={`${styles.rowStatus} ${styles.rowStatusMatched}`}>
                            <Icon name="check" size="xs" />
                            <span>{pm.statusMatched}</span>
                          </span>
                        ) : (
                          <span className={`${styles.rowStatus} ${styles.rowStatusDiff} tabular`}>
                            {formatProfileCount(profile.diffCount, pm.statusDiffOne, pm.statusDiff)}
                          </span>
                        )}
                      </div>
                      <div
                        className={styles.rowSummary}
                        title={invalidSummaryText ?? profile.description ?? profile.id}
                      >
                        {invalidSummaryText ?? profile.description ?? profile.id}
                      </div>
                    </div>
                  </button>

                  {/* Strictly 3 actions in collapsed state: Switch (or Retry apply / Retry save only after disconnect), Edit, Delete */}
                  <div className={styles.rowActions}>
                    <div className={styles.rowSwitchSlot}>
                      {disconnectedMode !== undefined ? (
                        <button
                          type="button"
                          className={`btn btn-amber-soft ${styles.btnRow}`}
                          onClick={() =>
                            openSwitchSurface(
                              profile,
                              disconnectedMode === 'save-only'
                                ? 'save-only'
                                : isMatched
                                  ? 'apply-only'
                                  : 'preview',
                            )
                          }
                        >
                          {disconnectedMode === 'save-only'
                            ? pm.btnRetrySaveOnly
                            : pm.btnRetryApply}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={`btn ${styles.btnRow} ${
                            isMatched || isInvalid ? 'btn-quiet' : 'btn-accent-soft'
                          }`}
                          disabled={isMatched || isInvalid}
                          onClick={() => openSwitchSurface(profile, 'preview')}
                        >
                          {isMatched
                            ? pm.actionCurrentMatch
                            : isInvalid
                              ? pm.actionUnavailable
                              : pm.actionSwitch}
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      className={`btn btn-quiet ${styles.btnRow}`}
                      disabled={hasActiveModal || actionBusy}
                      onClick={() => void handleOpenEditor(profile)}
                    >
                      {pm.actionEdit}
                    </button>
                    <span className={styles.rowActionSep} aria-hidden="true" />
                    <button
                      type="button"
                      className={`btn btn-danger-quiet ${styles.btnRow}`}
                      onClick={() => openDeleteSurface(profile)}
                    >
                      {pm.actionDelete}
                    </button>
                  </div>
                </div>

                {expanded ? renderInlineDetail(profile) : null}
              </li>
            );
          })}
        </ul>
      )}

      {/* Focused Switch Confirm & Live NDJSON Progress Modal (fresh instance per open session) */}
      {switchTarget ? (
        <ProfileSwitchModal
          key={switchTarget.sessionId}
          profile={switchTarget.profile}
          initialMode={switchTarget.initialMode}
          activeContext={activeContext}
          locale={locale}
          apiClient={apiClient}
          pluginDisplayNames={pluginDisplayNames}
          onClose={() => setSwitchTarget(null)}
          onBusyChange={onBusyChange}
          onDisconnected={(prof, mode) => {
            setDisconnectedModesById((prev) => {
              const next = new Map(prev);
              next.set(prof.id, mode);
              return next;
            });
            setPendingSyncNotice({
              kind: 'disconnected',
              profileId: prof.id,
              profileName: prof.name,
              mode,
            });
          }}
          onCompleted={async (notice, completedProfileId) => {
            if (notice?.kind === 'disconnected') {
              setDisconnectedModesById((prev) => {
                const next = new Map(prev);
                next.set(notice.profileId, notice.mode ?? prev.get(notice.profileId) ?? 'apply');
                return next;
              });
            } else if (completedProfileId) {
              setDisconnectedModesById((prev) => {
                if (!prev.has(completedProfileId)) return prev;
                const next = new Map(prev);
                next.delete(completedProfileId);
                return next;
              });
            }
            setPendingSyncNotice(notice);
            await Promise.all([loadProfiles(), onRefreshAll()]);
          }}
        />
      ) : null}

      {/* Capture Current as Profile Modal */}
      <ProfileCaptureModal
        open={captureOpen}
        activeContext={activeContext}
        locale={locale}
        apiClient={apiClient}
        targets={targets}
        pluginSummaries={pluginSummaries}
        onClose={() => setCaptureOpen(false)}
        onBusyChange={onBusyChange}
        onSaved={async (newId) => {
          showToast(pm.captureDoneToast);
          await loadProfiles();
          setExpandedId(newId);
          void loadDetail(newId);
        }}
      />

      {/* Delete Confirmation Modal */}
      <ModalDialog
        open={Boolean(deleteTarget)}
        title={pm.deleteTitle}
        closeLabel={pm.close}
        dismissible={!actionBusy}
        onClose={() => {
          setDeleteTarget(null);
          setModalError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={actionBusy}
              onClick={() => {
                setDeleteTarget(null);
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

      {/* Update From Current Confirmation Modal */}
      <ModalDialog
        open={Boolean(updateTarget)}
        title={pm.updateTitle}
        closeLabel={pm.close}
        dismissible={!actionBusy}
        onClose={() => {
          setUpdateTarget(null);
          setModalError(null);
        }}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={actionBusy}
              onClick={() => {
                setUpdateTarget(null);
                setModalError(null);
              }}
            >
              {pm.cancel}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={actionBusy}
              onClick={() => void handleConfirmUpdateFromCurrent()}
            >
              {pm.updateConfirmBtn}
            </button>
          </>
        }
      >
        <p className="modal-copy">
          {pm.updateDescPrefix}
          {updateTarget?.name}
          {pm.updateDescSuffix}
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
