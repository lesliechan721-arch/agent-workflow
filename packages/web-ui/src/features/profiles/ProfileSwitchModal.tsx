import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import {
  ApiClientError,
  contextRefToQuery,
  type ApiClient,
} from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  ConfigProfileApplyData,
  ConfigProfileApplyProgressEventDto,
  ConfigProfilePreviewCommandPackageDto,
  ConfigProfilePreviewTargetDto,
  ConfigProfileSummaryDto,
  ConfigProfileUpgradeBlockerDto,
  Diagnostic,
  PlatformTarget,
  UiLocale,
} from '../../types.ts';
import { splitPluginId } from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

export interface ProfileSwitchCompletionNotice {
  kind: 'saved-only' | 'partial';
  profileId: string;
  profileName: string;
}

interface AgentLiveState {
  target: PlatformTarget;
  plugins: string[];
  state: 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'saved-only' | 'no-op';
  message?: string;
}

type SwitchModalPhase =
  | 'previewing'
  | 'preview-error'
  | 'blocked'
  | 'upgrading'
  | 'ready'
  | 'applying'
  | 'retrying'
  | 'done-success'
  | 'done-saved-only'
  | 'done-partial-apply'
  | 'done-half-write'
  | 'done-disconnected'
  | 'done-error';

export interface ProfileSwitchModalProps {
  profile: ConfigProfileSummaryDto | null;
  initialMode?: 'preview' | 'apply-only';
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  pluginDisplayNames: ReadonlyMap<string, string>;
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  onCompleted: (notice: ProfileSwitchCompletionNotice | null) => Promise<void>;
}

function deriveAgentRowsFromPreview(
  previewTargets: readonly ConfigProfilePreviewTargetDto[],
): AgentLiveState[] {
  const byTarget = new Map<PlatformTarget, AgentLiveState>();
  for (const pt of previewTargets) {
    let row = byTarget.get(pt.target);
    if (!row) {
      row = {
        target: pt.target,
        plugins: [],
        state: pt.action === 'blocked' ? 'blocked' : pt.action === 'no-op' ? 'no-op' : 'pending',
      };
      byTarget.set(pt.target, row);
    }
    if (!row.plugins.includes(pt.pluginId)) {
      row.plugins.push(pt.pluginId);
    }
    if (pt.action === 'refresh' || pt.action === 'upgrade') {
      row.state = 'pending';
    }
  }
  return Array.from(byTarget.values());
}

function mergeFinalNodeResults(
  prev: readonly AgentLiveState[],
  data: ConfigProfileApplyData,
): AgentLiveState[] {
  const nodes = data.apply?.nodeResults ?? [];
  if (nodes.length === 0) {
    if (data.mode === 'save-only' && data.configWrite === 'succeeded') {
      return prev.map((row) => ({ ...row, state: 'saved-only' }));
    }
    return [...prev];
  }

  const byTarget = new Map<PlatformTarget, AgentLiveState>();
  for (const row of prev) {
    byTarget.set(row.target, { ...row });
  }
  for (const node of nodes) {
    const existing = byTarget.get(node.target) ?? {
      target: node.target,
      plugins: [],
      state: 'pending' as const,
    };
    if (!existing.plugins.includes(node.pluginId)) {
      existing.plugins.push(node.pluginId);
    }
    if (node.execution === 'failed') {
      existing.state = 'failed';
    } else if (node.execution === 'partial' || (node.blockerCodes && node.blockerCodes.length > 0)) {
      if (existing.state !== 'failed') existing.state = 'blocked';
    } else if (node.execution === 'applied' || node.execution === 'no-op') {
      if (existing.state !== 'failed' && existing.state !== 'blocked') {
        existing.state = 'completed';
      }
    }
    byTarget.set(node.target, existing);
  }
  return Array.from(byTarget.values());
}

export function ProfileSwitchModal({
  profile,
  initialMode = 'preview',
  activeContext,
  locale,
  apiClient,
  pluginDisplayNames,
  onClose,
  onBusyChange,
  onCompleted,
}: ProfileSwitchModalProps): ReactElement | null {
  const pm = getProfileMessages(locale);
  const gm = getMessages(locale);
  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);

  const [phase, setPhase] = useState<SwitchModalPhase>('previewing');
  const [stageNote, setStageNote] = useState<string>('');
  const [upgradedNote, setUpgradedNote] = useState(false);
  const [previewData, setPreviewData] = useState<ConfigProfileApplyData | null>(null);
  const [finalData, setFinalData] = useState<ConfigProfileApplyData | null>(null);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [agentRows, setAgentRows] = useState<AgentLiveState[]>([]);

  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  const isBusy = phase === 'upgrading' || phase === 'applying' || phase === 'retrying';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      onBusyChange?.(false);
    };
  }, [onBusyChange]);

  useEffect(() => {
    onBusyChange?.(isBusy);
  }, [isBusy, onBusyChange]);

  const runPreview = useCallback(
    async (profileId: string, opts: { afterUpgrade?: boolean } = {}) => {
      const mySeq = ++seqRef.current;
      setPhase('previewing');
      setErrorMsg(null);
      setDiagnostics([]);
      setFinalData(null);
      try {
        const receipt = await apiClient.previewApplyProfile(profileId, {
          ...contextQuery,
        });
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        const data = (receipt.result.data ?? {}) as ConfigProfileApplyData;
        setPreviewData(data);
        setDiagnostics(receipt.result.diagnostics ?? []);
        setAgentRows(deriveAgentRowsFromPreview(data.previewTargets ?? []));

        const blockers = data.upgradeBlockers ?? [];
        if (blockers.length > 0 || receipt.result.status === 'blocked') {
          setPhase('blocked');
          setUpgradedNote(false);
        } else if (receipt.result.status === 'failed') {
          setPhase('preview-error');
          setErrorMsg(receipt.result.diagnostics?.[0]?.message ?? pm.switchPreviewError);
        } else {
          setUpgradedNote(Boolean(opts.afterUpgrade));
          setPhase('ready');
        }
      } catch (err) {
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        setErrorMsg(code === 'writeInProgress' ? gm.errWriteInProgress : pm.switchPreviewError);
        setPhase('preview-error');
      }
    },
    [apiClient, contextQuery, gm.errWriteInProgress, pm.switchPreviewError],
  );

  const runStreamApply = useCallback(
    async (
      profileObj: ConfigProfileSummaryDto,
      mode: 'apply' | 'save-only' | 'apply-only',
    ) => {
      const mySeq = ++seqRef.current;
      setErrorMsg(null);
      setDiagnostics([]);
      setFinalData(null);
      setPhase(mode === 'apply-only' ? 'retrying' : 'applying');
      setStageNote(
        mode === 'apply-only'
          ? pm.switchStageRetrying
          : mode === 'save-only'
            ? pm.switchStageWriting
            : pm.switchStagePreflight,
      );
      if (mode === 'apply-only') {
        setAgentRows((prev) =>
          prev.map((row) =>
            row.state === 'failed' || row.state === 'blocked' || row.state === 'saved-only'
              ? { ...row, state: 'pending', message: undefined }
              : row,
          ),
        );
      }

      const handleProgress = (ev: ConfigProfileApplyProgressEventDto): void => {
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        if (ev.stage === 'preflight') {
          setStageNote(pm.switchStagePreflight);
        } else if (ev.stage === 'writing') {
          setStageNote(pm.switchStageWriting);
        } else if (ev.stage === 'target') {
          setStageNote(mode === 'apply-only' ? pm.switchStageRetrying : pm.switchStageApplying);
          setAgentRows((prev) => {
            const exists = prev.some((r) => r.target === ev.target);
            if (!exists) {
              return [
                ...prev,
                {
                  target: ev.target,
                  plugins: [],
                  state: ev.state,
                  message: ev.message,
                },
              ];
            }
            return prev.map((row) =>
              row.target === ev.target
                ? { ...row, state: ev.state, message: ev.message ?? row.message }
                : row,
            );
          });
        }
      };

      try {
        const outcome = await apiClient.applyProfileStream(
          profileObj.id,
          {
            ...contextQuery,
            ...(mode === 'save-only' ? { noApply: true } : {}),
            ...(mode === 'apply-only' ? { applyOnly: true } : {}),
            yes: true,
          },
          { onProgress: handleProgress },
        );
        if (!mountedRef.current || mySeq !== seqRef.current) return;

        if (outcome.kind === 'streamDisconnected') {
          setPhase('done-disconnected');
          return;
        }
        if (outcome.kind === 'error') {
          setErrorMsg(
            outcome.code === 'writeInProgress'
              ? gm.errWriteInProgress
              : (outcome.message ?? gm.errRequestFailed),
          );
          setPhase('done-error');
          return;
        }

        const { result } = outcome.receipt;
        const data = (result.data ?? {}) as ConfigProfileApplyData;
        setFinalData(data);
        setDiagnostics(result.diagnostics ?? []);
        setAgentRows((prev) => mergeFinalNodeResults(prev, data));

        // Strictly distinguish half-write interrupted vs saved-partial vs saved-only vs success
        if (data.configWrite === 'partial' || data.configWrite === 'failed') {
          setPhase('done-half-write');
          await onCompleted(null);
          return;
        }

        if (mode === 'save-only' && data.configWrite === 'succeeded') {
          setPhase('done-saved-only');
          await onCompleted({
            kind: 'saved-only',
            profileId: profileObj.id,
            profileName: profileObj.name,
          });
          return;
        }

        const applyState = data.apply?.state;
        const hasNodeFail = (data.apply?.nodeResults ?? []).some(
          (n) => n.execution === 'failed' || n.execution === 'partial',
        );
        if (
          data.configWrite === 'succeeded'
          && (result.status === 'partial' || applyState === 'partial' || applyState === 'unavailable' || hasNodeFail)
        ) {
          setPhase('done-partial-apply');
          await onCompleted({
            kind: 'partial',
            profileId: profileObj.id,
            profileName: profileObj.name,
          });
          return;
        }

        if (result.status === 'failed' || result.status === 'blocked') {
          setErrorMsg(result.diagnostics?.[0]?.message ?? gm.errRequestFailed);
          setPhase('done-error');
          return;
        }

        setPhase('done-success');
        await onCompleted(null);
      } catch (err) {
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        setErrorMsg(code === 'writeInProgress' ? gm.errWriteInProgress : gm.errRequestFailed);
        setPhase('done-error');
      }
    },
    [
      apiClient,
      contextQuery,
      gm.errRequestFailed,
      gm.errWriteInProgress,
      onCompleted,
      pm.switchStageApplying,
      pm.switchStagePreflight,
      pm.switchStageRetrying,
      pm.switchStageWriting,
    ],
  );

  // Trigger preview (or immediate apply-only retry) whenever modal opens for a profile
  const profileId = profile?.id ?? null;
  useEffect(() => {
    if (!profile) return;
    if (initialMode === 'apply-only') {
      void runStreamApply(profile, 'apply-only');
    } else {
      void runPreview(profile.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId, initialMode]);

  async function handleUpgradeAndRePreview(): Promise<void> {
    if (!profile || !previewData) return;
    const mySeq = ++seqRef.current;
    setPhase('upgrading');
    setErrorMsg(null);

    const blockers = previewData.upgradeBlockers ?? [];
    const cmdPackages = previewData.previewCommandPackages ?? [];

    const pluginIdsToSync = new Set<string>();
    const standaloneCommands: Array<{ sourceId: string; packageName: string }> = [];

    for (const blocker of blockers) {
      if (blocker.kind === 'plugin') {
        pluginIdsToSync.add(blocker.id);
      } else {
        const matchedPkg = cmdPackages.find(
          (pkg) => pkg.packageId === blocker.id || pkg.selector === blocker.id,
        );
        if (matchedPkg && matchedPkg.hasPluginIntent && matchedPkg.pluginId) {
          pluginIdsToSync.add(matchedPkg.pluginId);
        } else {
          const selector = matchedPkg?.selector ?? blocker.id;
          const { sourceId, pluginName } = splitPluginId(selector);
          if (sourceId && pluginName) {
            standaloneCommands.push({ sourceId, packageName: pluginName });
          }
        }
      }
    }

    try {
      if (pluginIdsToSync.size > 0) {
        const syncRes = await apiClient.executeLifecycle({
          action: 'sync',
          plugins: Array.from(pluginIdsToSync),
          refresh: true,
          yes: true,
          ...contextQuery,
        });
        if (syncRes.result.status === 'failed' || syncRes.result.status === 'blocked') {
          throw new Error(syncRes.result.diagnostics?.[0]?.message ?? pm.switchUpgradeError);
        }
      }

      for (const cmd of standaloneCommands) {
        const cmdRes = await apiClient.syncCommandPackage(cmd.sourceId, cmd.packageName, {
          ...contextQuery,
          yes: true,
        });
        if (cmdRes.result.status === 'failed' || cmdRes.result.status === 'blocked') {
          throw new Error(cmdRes.result.diagnostics?.[0]?.message ?? pm.switchUpgradeError);
        }
      }

      if (!mountedRef.current || mySeq !== seqRef.current) return;
      await runPreview(profile.id, { afterUpgrade: true });
    } catch (err) {
      if (!mountedRef.current || mySeq !== seqRef.current) return;
      const msg =
        err instanceof ApiClientError && err.code === 'writeInProgress'
          ? gm.errWriteInProgress
          : err instanceof Error && err.message
            ? err.message
            : pm.switchUpgradeError;
      setErrorMsg(msg);
      setPhase('blocked');
    }
  }

  if (!profile) return null;

  const blockers: ConfigProfileUpgradeBlockerDto[] = previewData?.upgradeBlockers ?? [];
  const previewCommandPackages: ConfigProfilePreviewCommandPackageDto[] =
    previewData?.previewCommandPackages ?? [];
  const hasNativeBlocker = blockers.some((b) => b.code === 'nativeToolSyncRequired');

  const affectedPluginCount = new Set(
    (previewData?.previewTargets ?? []).map((t) => t.pluginId),
  ).size;

  function renderBlockerCodeLabel(code: ConfigProfileUpgradeBlockerDto['code']): string {
    switch (code) {
      case 'nativeToolSyncRequired':
        return pm.switchBlockerNativeCode;
      case 'configApplyVersionMismatch':
        return pm.switchBlockerVersionCode;
      case 'sourceContentMismatch':
      default:
        return pm.switchBlockerDigestCode;
    }
  }

  function renderAgentStateBadge(row: AgentLiveState): ReactElement {
    switch (row.state) {
      case 'running':
        return (
          <span className={`${styles.agentState} ${styles.agentStateRunning}`}>
            <Icon name="spinner" size="xs" className={styles.spin} />
            <span>{row.message ?? pm.agentStatusRunning}</span>
          </span>
        );
      case 'completed':
        return (
          <span className={`${styles.agentState} ${styles.agentStateOk}`}>
            <Icon name="check" size="xs" />
            <span>{row.message ?? pm.agentStatusCompleted}</span>
          </span>
        );
      case 'failed':
        return (
          <span className={`${styles.agentState} ${styles.agentStateFail}`}>
            <Icon name="warning" size="xs" />
            <span>{row.message ?? pm.agentStatusFailed}</span>
          </span>
        );
      case 'blocked':
        return (
          <span className={`${styles.agentState} ${styles.agentStateFail}`}>
            <Icon name="warning" size="xs" />
            <span>{row.message ?? pm.agentStatusBlocked}</span>
          </span>
        );
      case 'saved-only':
        return (
          <span className={`${styles.agentState} ${styles.agentStateSaved}`}>
            <span className="status-dot status-dot-warn" aria-hidden="true" />
            <span>{pm.agentStatusSavedOnly}</span>
          </span>
        );
      case 'no-op':
        return (
          <span className={`${styles.agentState} ${styles.agentStateIdle}`}>
            <span>{pm.agentStatusNoop}</span>
          </span>
        );
      case 'pending':
      default:
        return (
          <span className={`${styles.agentState} ${styles.agentStateIdle}`}>
            <span className="status-dot" aria-hidden="true" />
            <span>{row.message ?? pm.agentStatusPending}</span>
          </span>
        );
    }
  }

  const footer = (() => {
    if (phase === 'previewing') {
      return (
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {pm.cancel}
        </button>
      );
    }
    if (phase === 'preview-error') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pm.close}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runPreview(profile.id)}
          >
            {pm.retryLoad}
          </button>
        </>
      );
    }
    if (phase === 'blocked' || phase === 'upgrading') {
      return (
        <>
          <button type="button" className="btn btn-quiet" disabled={isBusy} onClick={onClose}>
            {pm.cancel}
          </button>
          {blockers.length > 0 ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={isBusy}
              onClick={() => void handleUpgradeAndRePreview()}
            >
              {phase === 'upgrading' ? (
                <>
                  <Icon name="spinner" size="xs" className={styles.spin} />
                  <span>{pm.switchUpgradingTitle}</span>
                </>
              ) : (
                pm.switchBtnUpgradeAndSync
              )}
            </button>
          ) : null}
        </>
      );
    }
    if (phase === 'ready') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pm.cancel}
          </button>
          <button
            type="button"
            className="btn btn-soft"
            onClick={() => void runStreamApply(profile, 'save-only')}
          >
            {pm.btnSaveOnly}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runStreamApply(profile, 'apply')}
          >
            {pm.btnConfirmSwitch}
          </button>
        </>
      );
    }
    if (phase === 'applying' || phase === 'retrying') {
      return (
        <button type="button" className="btn btn-primary" disabled>
          <Icon name="spinner" size="xs" className={styles.spin} />
          <span>{phase === 'retrying' ? pm.btnRetrying : pm.btnApplying}</span>
        </button>
      );
    }
    if (phase === 'done-saved-only') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pm.btnApplyLater}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runStreamApply(profile, 'apply-only')}
          >
            {pm.btnApplyNow}
          </button>
        </>
      );
    }
    if (phase === 'done-partial-apply') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pm.close}
          </button>
          <button
            type="button"
            className="btn btn-amber-soft"
            onClick={() => void runStreamApply(profile, 'apply-only')}
          >
            {pm.btnRetryApply}
          </button>
        </>
      );
    }
    if (phase === 'done-half-write') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pm.close}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runStreamApply(profile, 'apply')}
          >
            {pm.btnReapply}
          </button>
        </>
      );
    }
    if (phase === 'done-disconnected') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pm.close}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              void onCompleted(null).then(() => onClose());
            }}
          >
            {pm.btnRefreshCheck}
          </button>
        </>
      );
    }
    if (phase === 'done-error') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pm.close}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runPreview(profile.id)}
          >
            {pm.retryLoad}
          </button>
        </>
      );
    }
    return (
      <button type="button" className="btn btn-primary" onClick={onClose}>
        {pm.btnDone}
      </button>
    );
  })();

  const writeDetails = finalData?.configWriteDetails;

  return (
    <ModalDialog
      open={Boolean(profile)}
      title={`${pm.switchTitlePrefix}${profile.name}${pm.switchTitleSuffix}`}
      closeLabel={pm.close}
      wide
      dismissible={!isBusy}
      onClose={onClose}
      footer={footer}
    >
      {phase === 'previewing' ? (
        <p className="modal-copy">{pm.switchPreviewLoading}</p>
      ) : phase === 'preview-error' ? (
        <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              <Icon name="warning" size="xs" />
              <span>{pm.switchPreviewError}</span>
            </div>
            {errorMsg ? <p className={styles.receiptCopy}>{errorMsg}</p> : null}
          </div>
        </div>
      ) : phase === 'blocked' || phase === 'upgrading' ? (
        <>
          <div
            className={`${styles.receiptBar} ${phase === 'upgrading' ? '' : styles.receiptDanger}`}
            role="status"
          >
            <div className={styles.receiptBody}>
              <div className={styles.receiptTitle}>
                {phase === 'upgrading' ? (
                  <Icon name="spinner" size="xs" className={styles.spin} />
                ) : (
                  <Icon name="warning" size="xs" />
                )}
                <span>
                  {phase === 'upgrading'
                    ? pm.switchUpgradingTitle
                    : hasNativeBlocker
                      ? pm.switchBlockedNativeTitle
                      : pm.switchBlockedVersionTitle}
                </span>
              </div>
              <p className={styles.receiptCopy}>
                {phase === 'upgrading' ? pm.switchUpgradingDesc : pm.switchBlockedDesc}
              </p>
              {errorMsg ? <p className="inline-error">{errorMsg}</p> : null}
            </div>
          </div>

          {blockers.length > 0 ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>{pm.switchBlockedSectionTitle}</span>
                <span className={styles.modalSectionMeta}>{pm.switchBlockedSectionMeta}</span>
              </div>
              <div className={styles.modalStatusList}>
                {blockers.map((blocker) => (
                  <div key={`${blocker.kind}:${blocker.id}`} className={styles.modalStatusRow}>
                    <div className={styles.modalStatusLeft}>
                      <span className={styles.modalStatusName}>
                        {pluginDisplayNames.get(blocker.id) ?? blocker.id}
                      </span>
                      <span className={styles.modalStatusNote}>
                        {blocker.kind === 'commandPackage'
                          ? pm.switchBlockerCommandTag
                          : pm.switchBlockerPluginTag}
                      </span>
                    </div>
                    <div className={styles.modalStatusRight}>
                      <span
                        className={`${styles.agentState} ${
                          phase === 'upgrading' ? styles.agentStateRunning : styles.agentStateFail
                        } tabular`}
                      >
                        {blocker.installedVersion && blocker.activeVersion
                          ? `${blocker.installedVersion} → ${blocker.activeVersion}`
                          : renderBlockerCodeLabel(blocker.code)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {diagnostics.length > 0 ? (
            <ul className={styles.diagList}>
              {diagnostics.map((d, idx) => (
                <li key={`${d.code}-${idx}`} className={styles.diagItem}>
                  <span>{d.message}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <>
          {upgradedNote && phase === 'ready' ? (
            <div className={`${styles.receiptBar} ${styles.receiptOk}`} role="status">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="check" size="xs" />
                  <span>{pm.switchUpgradeDoneBanner}</span>
                </div>
              </div>
            </div>
          ) : null}

          {phase === 'applying' || phase === 'retrying' ? (
            <div className={styles.receiptBar} role="status">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="spinner" size="xs" className={styles.spin} />
                  <span>{stageNote || pm.switchStageApplying}</span>
                </div>
              </div>
            </div>
          ) : null}

          {phase === 'done-success' ? (
            <div className={`${styles.receiptBar} ${styles.receiptOk}`} role="status">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="check" size="xs" />
                  <span>{pm.switchSuccessTitle}</span>
                </div>
                <p className={styles.receiptCopy}>{pm.switchSuccessDesc}</p>
              </div>
            </div>
          ) : null}

          {phase === 'done-saved-only' ? (
            <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="status">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <span className="status-dot status-dot-warn" aria-hidden="true" />
                  <span>{pm.switchSavedOnlyTitle}</span>
                </div>
                <p className={styles.receiptCopy}>{pm.switchSavedOnlyDesc}</p>
              </div>
            </div>
          ) : null}

          {phase === 'done-partial-apply' ? (
            <div className={`${styles.receiptBar} ${styles.receiptWarn}`} role="status">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <span className="status-dot status-dot-warn" aria-hidden="true" />
                  <span>{pm.switchPartialTitle}</span>
                </div>
                <p className={styles.receiptCopy}>{pm.switchPartialDesc}</p>
              </div>
            </div>
          ) : null}

          {phase === 'done-half-write' ? (
            <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="warning" size="xs" />
                  <span>{pm.switchHalfWriteTitle}</span>
                </div>
                <p className={styles.receiptCopy}>{pm.switchHalfWriteDesc}</p>
                {writeDetails ? (
                  <ul className={styles.breakdownList}>
                    {writeDetails.writtenPlugins.length > 0 ? (
                      <li>
                        {pm.switchHalfWriteWritten}: {writeDetails.writtenPlugins.join(', ')}
                      </li>
                    ) : null}
                    {writeDetails.unattemptedPlugins.length > 0 ? (
                      <li>
                        {pm.switchHalfWriteUnattempted}: {writeDetails.unattemptedPlugins.join(', ')}
                      </li>
                    ) : null}
                    {writeDetails.failedPlugins.map((fp) => (
                      <li key={fp.pluginId}>
                        {pm.switchHalfWriteFailed}: {fp.pluginId} ({fp.code}: {fp.message})
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === 'done-disconnected' ? (
            <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="warning" size="xs" />
                  <span>{pm.switchDisconnectedTitle}</span>
                </div>
                <p className={styles.receiptCopy}>{pm.switchDisconnectedDesc}</p>
              </div>
            </div>
          ) : null}

          {phase === 'done-error' ? (
            <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="warning" size="xs" />
                  <span>{pm.switchErrorTitle}</span>
                </div>
                {errorMsg ? <p className={styles.receiptCopy}>{errorMsg}</p> : null}
              </div>
            </div>
          ) : null}

          {phase === 'ready' ? (
            <p className="modal-copy tabular">
              {affectedPluginCount > 0 || previewCommandPackages.length > 0
                ? `${pm.switchReadySummaryPrefix}${affectedPluginCount || 1}${pm.switchReadySummaryMid}`
                : pm.switchReadyNoopSummary}
            </p>
          ) : null}

          {agentRows.length > 0 ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>
                  {phase === 'ready' ? pm.switchAffectedAgentsTitle : pm.switchLiveStatusTitle}
                </span>
                <span className={`${styles.modalSectionMeta} tabular`}>{agentRows.length}</span>
              </div>
              <div className={styles.modalStatusList} aria-live="polite">
                {agentRows.map((row) => (
                  <div key={row.target} className={styles.modalStatusRow}>
                    <div className={styles.modalStatusLeft}>
                      <span className={styles.modalStatusName}>
                        {TARGET_DISPLAY_NAMES[row.target]?.[locale] ?? row.target}
                      </span>
                      {row.plugins.length > 0 ? (
                        <span className={styles.modalStatusNote}>
                          {row.plugins.map((pid) => pluginDisplayNames.get(pid) ?? pid).join(' · ')}
                        </span>
                      ) : null}
                    </div>
                    <div className={styles.modalStatusRight}>{renderAgentStateBadge(row)}</div>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {previewCommandPackages.length > 0 ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>{pm.switchCommandPackagesTitle}</span>
                <span className={`${styles.modalSectionMeta} tabular`}>
                  {previewCommandPackages.length}
                </span>
              </div>
              <div className={styles.modalStatusList}>
                {previewCommandPackages.map((pkg) => (
                  <div key={pkg.packageId} className={styles.modalStatusRow}>
                    <div className={styles.modalStatusLeft}>
                      <span className={styles.modalStatusName}>{pkg.selector}</span>
                      <span className={styles.modalStatusNote}>
                        {pkg.hasPluginIntent
                          ? pm.switchCommandPackageManaged
                          : pm.switchCommandPackageStandalone}
                      </span>
                    </div>
                    <div className={styles.modalStatusRight}>
                      <span className={`${styles.agentState} ${styles.agentStateIdle}`}>
                        {pkg.action === 'no-op' ? pm.agentStatusNoop : pm.agentStatusPending}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {previewData?.confirmation?.effects?.length && phase === 'ready' ? (
            <ul className={styles.breakdownList}>
              {previewData.confirmation.effects.map((eff, idx) => (
                <li key={`${eff.code}-${idx}`}>{eff.message}</li>
              ))}
            </ul>
          ) : null}

          {diagnostics.length > 0 && phase !== 'ready' ? (
            <ul className={styles.diagList}>
              {diagnostics.map((d, idx) => (
                <li key={`${d.code}-${idx}`} className={styles.diagItem}>
                  <span>{d.message}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </ModalDialog>
  );
}
