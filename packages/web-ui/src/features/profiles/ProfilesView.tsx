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
  formatUnsetProjection,
  groupDiffsByPluginLayer,
} from './profileHelpers.ts';
import { formatProfileCount, formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import {
  ProfileSwitchModal,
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
  const [listError, setListError] = useState<string | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detailsById, setDetailsById] = useState<Record<string, ConfigProfileShowData>>({});
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);

  const [switchTarget, setSwitchTarget] = useState<{
    profile: ConfigProfileSummaryDto;
    mode: 'preview' | 'apply-only';
  } | null>(null);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ConfigProfileSummaryDto | null>(null);
  const [updateTarget, setUpdateTarget] = useState<ConfigProfileSummaryDto | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const [editingState, setEditingState] = useState<{
    profileId: string;
    document: ConfigProfileDocumentDto;
  } | null>(null);
  const [pendingSyncNotice, setPendingSyncNotice] = useState<ProfileSwitchCompletionNotice | null>(null);

  const mountedRef = useRef(true);
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const expandedIdRef = useRef(expandedId);
  expandedIdRef.current = expandedId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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

  const loadDetail = useCallback(
    async (id: string, signal?: AbortSignal): Promise<ConfigProfileShowData | null> => {
      const mySeq = ++detailSeqRef.current;
      setDetailLoadingId(id);
      try {
        const res = await apiClient.getProfile(id, contextQuery, locale, signal);
        if (!mountedRef.current || signal?.aborted || mySeq !== detailSeqRef.current) {
          return null;
        }
        const data = res.result.data as ConfigProfileShowData;
        setDetailsById((prev) => ({ ...prev, [id]: data }));
        return data;
      } catch {
        return null;
      } finally {
        if (mountedRef.current && mySeq === detailSeqRef.current) {
          setDetailLoadingId(null);
        }
      }
    },
    [apiClient, contextQuery, locale],
  );

  const loadProfiles = useCallback(
    async (signal?: AbortSignal) => {
      const mySeq = ++listSeqRef.current;
      setListLoading(true);
      setListError(null);
      try {
        const res = await apiClient.listProfiles(contextQuery, locale, signal);
        if (!mountedRef.current || signal?.aborted || mySeq !== listSeqRef.current) return;
        const list = res.result.data.profiles ?? [];
        setProfiles(list);
        if (expandedIdRef.current && list.some((p) => p.id === expandedIdRef.current)) {
          void loadDetail(expandedIdRef.current, signal);
        }
      } catch (err) {
        if (!mountedRef.current || signal?.aborted || mySeq !== listSeqRef.current) return;
        setListError(err instanceof ApiClientError ? err.code : 'requestFailed');
      } finally {
        if (mountedRef.current && mySeq === listSeqRef.current) {
          setListLoading(false);
        }
      }
    },
    [apiClient, contextQuery, locale, loadDetail],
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
    const existing = detailsById[profile.id];
    const detail = existing?.document ? existing : await loadDetail(profile.id);
    if (!mountedRef.current) return;
    const doc: ConfigProfileDocumentDto = detail?.document ?? {
      schemaVersion: 1,
      id: profile.id,
      name: profile.name,
      ...(profile.description ? { description: profile.description } : {}),
      plugins: {},
    };
    setEditingState({ profileId: profile.id, document: doc });
  }

  async function handleConfirmDelete(): Promise<void> {
    if (!deleteTarget || actionBusy) return;
    const target = deleteTarget;
    setActionBusy(true);
    onBusyChange?.(true);
    try {
      await apiClient.deleteProfile(target.id, contextQuery);
      if (!mountedRef.current) return;
      setDeleteTarget(null);
      if (expandedId === target.id) setExpandedId(null);
      if (pendingSyncNotice?.profileId === target.id) setPendingSyncNotice(null);
      showToast(pm.deleteDoneToast);
      await loadProfiles();
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      showToast(code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed);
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
    onBusyChange?.(true);
    try {
      await apiClient.saveProfile({
        ...contextQuery,
        id: target.id,
        overwrite: true,
        reuseExistingScope: true,
      });
      if (!mountedRef.current) return;
      setUpdateTarget(null);
      showToast(pm.updateDoneToast);
      await loadProfiles();
      if (expandedIdRef.current === target.id) {
        await loadDetail(target.id);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      showToast(code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed);
    } finally {
      if (mountedRef.current) {
        setActionBusy(false);
        onBusyChange?.(false);
      }
    }
  }

  // Full-width offline editor view
  if (editingState) {
    return (
      <ProfileEditorView
        profileId={editingState.profileId}
        initialDocument={editingState.document}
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
        onSaved={async () => {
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
    const detail = detailsById[profile.id];
    const isLoadingDetail = detailLoadingId === profile.id && !detail;
    const allDiffs = detail?.diffs ?? [];
    const changedDiffs = allDiffs.filter((d) => d.kind !== 'unchanged');
    const unchangedDiffs = allDiffs.filter((d) => d.kind === 'unchanged');
    const changedGroups = groupDiffsByPluginLayer(changedDiffs);
    const unchangedGroups = groupDiffsByPluginLayer(unchangedDiffs);
    const managedPlugins = Object.keys(detail?.document?.plugins ?? {});

    const showDetailDesc =
      profile.status === 'invalid' && Boolean(profile.message) && Boolean(profile.description);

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
              {profile.message ? <p className={styles.receiptCopy}>{profile.message}</p> : null}
            </div>
          </div>
        ) : null}

        {isLoadingDetail ? (
          <p className="modal-copy">{pm.loadingDetail}</p>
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
                  onClick={() => setUpdateTarget(profile)}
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
          onClick={() => setCaptureOpen(true)}
        >
          <Icon name="plus" size="xs" />
          <span>{pm.btnSaveCurrent}</span>
        </button>
      </header>
      <p className={styles.desc}>{pm.pageDesc}</p>

      {pendingSyncNotice ? (
        <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="status">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <span className="status-dot status-dot-warn" aria-hidden="true" />
              <span>
                {pendingSyncNotice.kind === 'saved-only'
                  ? pm.pendingSavedOnlyTitle
                  : pm.pendingPartialTitle}
              </span>
            </div>
            <p className={styles.receiptCopy}>
              {pendingSyncNotice.kind === 'saved-only'
                ? `${pm.pendingSavedOnlyDescPrefix}${pendingSyncNotice.profileName}${pm.pendingSavedOnlyDescSuffix}`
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
                  setSwitchTarget({ profile: found, mode: 'apply-only' });
                }
              }}
            >
              {pendingSyncNotice.kind === 'saved-only' ? pm.btnApplyNow : pm.btnRetryApply}
            </button>
          </div>
        </div>
      ) : null}

      {listLoading ? (
        <p className="modal-copy">{pm.loadingList}</p>
      ) : listError ? (
        <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>{gm.errRequestFailed}</div>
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
                        title={
                          isInvalid && profile.message
                            ? profile.message
                            : (profile.description ?? profile.id)
                        }
                      >
                        {isInvalid && profile.message
                          ? profile.message
                          : (profile.description ?? profile.id)}
                      </div>
                    </div>
                  </button>

                  {/* Strictly 3 actions in collapsed state: Switch (disabled/labeled when matched), Edit, Delete */}
                  <div className={styles.rowActions}>
                    <div className={styles.rowSwitchSlot}>
                      <button
                        type="button"
                        className={`btn ${styles.btnRow} ${
                          isMatched || isInvalid ? 'btn-quiet' : 'btn-accent-soft'
                        }`}
                        disabled={isMatched || isInvalid}
                        onClick={() => setSwitchTarget({ profile, mode: 'preview' })}
                      >
                        {isMatched
                          ? pm.actionCurrentMatch
                          : isInvalid
                            ? pm.actionUnavailable
                            : pm.actionSwitch}
                      </button>
                    </div>
                    <button
                      type="button"
                      className={`btn btn-quiet ${styles.btnRow}`}
                      onClick={() => void handleOpenEditor(profile)}
                    >
                      {pm.actionEdit}
                    </button>
                    <span className={styles.rowActionSep} aria-hidden="true" />
                    <button
                      type="button"
                      className={`btn btn-danger-quiet ${styles.btnRow}`}
                      onClick={() => setDeleteTarget(profile)}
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

      {/* Focused Switch Confirm & Live NDJSON Progress Modal */}
      <ProfileSwitchModal
        profile={switchTarget?.profile ?? null}
        initialMode={switchTarget?.mode ?? 'preview'}
        activeContext={activeContext}
        locale={locale}
        apiClient={apiClient}
        pluginDisplayNames={pluginDisplayNames}
        onClose={() => setSwitchTarget(null)}
        onBusyChange={onBusyChange}
        onCompleted={async (notice) => {
          setPendingSyncNotice(notice);
          await Promise.all([loadProfiles(), onRefreshAll()]);
        }}
      />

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
        onClose={() => setDeleteTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={actionBusy}
              onClick={() => setDeleteTarget(null)}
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
      </ModalDialog>

      {/* Update From Current Confirmation Modal */}
      <ModalDialog
        open={Boolean(updateTarget)}
        title={pm.updateTitle}
        closeLabel={pm.close}
        dismissible={!actionBusy}
        onClose={() => setUpdateTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={actionBusy}
              onClick={() => setUpdateTarget(null)}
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
      </ModalDialog>
    </section>
  );
}
