import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

import { ApiClientError, contextRefToQuery, type ApiClient } from '../../api/apiClient.ts';
import { CustomSelect } from '../../components/CustomSelect.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { TechnicalDetails } from '../../components/TechnicalDetails.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  ConfigProfileDocumentDto,
  CliReceipt,
  ConfigProfileApplyData,
  ConfigProfilePruneData,
  ConfigProfileUpdateData,
  ConfigProfileSummaryDto,
  Diagnostic,
  OperationProgressFrame,
  UiLocale,
} from '../../types.ts';
import type { ConfigMutationData } from '../config/configTypes.ts';
import { failedRequests, failureCount } from '../lifecycle/lifecyclePlan.ts';
import { CheckingBar, OperationProgressView, recordProgress } from '../lifecycle/OperationProgressView.tsx';
import {
  effectiveProfileDiffs,
  formatProfileCodeMessage,
  formatProfileDiagnosticMessage,
  splitPluginId,
} from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import { ProfileSwitchFooter } from './ProfileSwitchFooter.tsx';
import {
  classifyApplyReceipt,
  collectSwitchTechLines,
  deriveAgentRowsFromPreview,
  isSwitchPhaseBusy,
  isSwitchSourceEditable,
  mergeFinalNodeResults,
  updateSource,
  type AgentLiveState,
  type ProfileApplyMode,
  type ProfileSwitchCompletionNotice,
  type SwitchModalPhase,
  type UpgradePreviewPlan,
} from './profileSwitchModel.ts';
import { executeProfileUpgrade, previewProfileUpgrade } from './profileSwitchUpgrade.ts';
import { ProfileSwitchResultPanel } from './ProfileSwitchResultPanel.tsx';
import { ProfileSwitchUpgradePanel } from './ProfileSwitchUpgradePanel.tsx';
import styles from './ProfilesView.module.css';

export type { ProfileApplyMode, ProfileSwitchCompletionNotice } from './profileSwitchModel.ts';

export type ProfileMutationData = ConfigProfileUpdateData & ConfigProfilePruneData;

export interface ProfileSwitchModalProps {
  profile: ConfigProfileSummaryDto;
  operation?: { kind: 'update'; profiles: readonly ConfigProfileSummaryDto[] }
    | { kind: 'prune'; onEdit: () => void }
    | { kind: 'rebuild' }
    | { kind: 'edit'; document: ConfigProfileDocumentDto };
  initialMode?: 'preview' | 'apply-only' | 'save-only';
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  pluginDisplayNames: ReadonlyMap<string, string>;
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  onDisconnected?: (profile: ConfigProfileSummaryDto, mode: ProfileApplyMode) => void;
  onCompleted: (notice: ProfileSwitchCompletionNotice | null, completedProfileId?: string, committed?: boolean) => Promise<void>;
}

export function ProfileSwitchModal({
  profile,
  operation,
  initialMode = 'preview',
  activeContext,
  locale,
  apiClient,
  pluginDisplayNames,
  onClose,
  onBusyChange,
  onDisconnected,
  onCompleted,
}: ProfileSwitchModalProps): ReactElement | null {
  const pm = getProfileMessages(locale);
  const gm = getMessages(locale);
  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);

  const [sourceId, setSourceId] = useState('');
  const [phase, setPhase] = useState<SwitchModalPhase>('previewing');
  const [lastApplyMode, setLastApplyMode] = useState<ProfileApplyMode>(initialMode === 'preview' ? 'apply' : initialMode);
  const [progress, setProgress] = useState<OperationProgressFrame[]>([]);
  const [upgradedNote, setUpgradedNote] = useState(false);
  const [previewData, setPreviewData] = useState<ProfileMutationData | null>(null);
  const [finalData, setFinalData] = useState<ProfileMutationData | null>(null);
  const [upgradePlan, setUpgradePlan] = useState<UpgradePreviewPlan | null>(null);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [rawErrorDetails, setRawErrorDetails] = useState<string[]>([]);
  const [agentRows, setAgentRows] = useState<AgentLiveState[]>([]);

  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const autoStartedRef = useRef(false);

  const prune = operation?.kind === 'prune';
  const rebuild = operation?.kind === 'rebuild';
  const fileOnly = rebuild || operation?.kind === 'update' && (!sourceId || !(previewData?.isActiveTarget ?? profile.active));
  const isBusy = isSwitchPhaseBusy(phase);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onBusyChange?.(false);
    };
  }, [onBusyChange]);

  useEffect(() => {
    onBusyChange?.(isBusy);
  }, [isBusy, onBusyChange]);

  const runPreview = useCallback(
    async (profileId: string, opts: { afterUpgrade?: boolean; source?: string } = {}) => {
      const mySeq = ++seqRef.current;
      setPhase('previewing');
      setPreviewData(null);
      setAgentRows([]);
      setErrorMsg(null);
      setRawErrorDetails([]);
      setDiagnostics([]);
      setFinalData(null);
      setUpgradePlan(null);
      try {
        const source = opts.source ?? sourceId;
        let receipt: CliReceipt<ProfileMutationData>;
        switch (operation?.kind) {
          case 'prune':
            receipt = await apiClient.previewPruneProfile(profileId, contextQuery);
            break;
          case 'rebuild':
          case 'update':
            receipt = await apiClient.previewUpdateProfile(profileId, { ...contextQuery, from: updateSource(source) });
            break;
          case 'edit':
            receipt = await apiClient.validateProfile(profileId, { ...contextQuery, document: operation.document });
            break;
          default:
            receipt = await apiClient.previewApplyProfile(profileId, contextQuery);
        }
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        let data: ProfileMutationData = receipt.result.data;
        if (operation?.kind === 'prune' && receipt.result.status === 'success' && !Array.isArray(data.removedIssues)) {
          setErrorMsg(pm.switchPreviewError);
          setPhase('preview-error');
          return;
        }
        if (!operation && receipt.result.status === 'success' && !data.upgradeBlockers?.length) {
          const detail = await apiClient.getProfile(profileId, contextQuery, locale);
          if (!mountedRef.current || mySeq !== seqRef.current) return;
          if (detail.result.status !== 'success' || detail.result.data.status === 'invalid') {
            setDiagnostics(detail.result.diagnostics);
            setErrorMsg(pm.switchPreviewError);
            setPhase('preview-error');
            return;
          }
          data = { ...data, diffs: effectiveProfileDiffs(detail.result.data) };
        }
        const diags = receipt.result.diagnostics ?? [];
        setPreviewData(data);
        setDiagnostics(diags);
        setAgentRows(deriveAgentRowsFromPreview(data.previewTargets ?? []));

        const blockers = data.upgradeBlockers ?? [];
        if (blockers.length > 0) {
          setPhase('blocked');
          setUpgradedNote(false);
        } else if (receipt.result.status !== 'success') {
          const blocked = receipt.result.status === 'blocked';
          setPhase(blocked ? 'preview-blocked' : 'preview-error');
          if (blocked) setUpgradedNote(false);
          setErrorMsg(diags[0]
            ? formatProfileDiagnosticMessage(diags[0], locale, pluginDisplayNames)
            : blocked ? pm.switchBlockedGenericDesc : pm.switchPreviewError);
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
    [
      apiClient,
      contextQuery,
      gm.errWriteInProgress,
      locale,
      pluginDisplayNames,
      operation,
      sourceId,
      pm.switchBlockedGenericDesc,
      pm.switchPreviewError,
    ],
  );

  const runStreamApply = useCallback(
    async (
      profileObj: ConfigProfileSummaryDto,
      mode: ProfileApplyMode,
    ) => {
      const mySeq = ++seqRef.current;
      setLastApplyMode(mode);
      setErrorMsg(null);
      setRawErrorDetails([]);
      setDiagnostics([]);
      setFinalData(null);
      setPhase(mode === 'apply-only' ? 'retrying' : 'applying');
      setProgress([]);
      if (mode === 'apply-only') {
        setAgentRows((prev) =>
          prev.map((row) =>
            row.state === 'failed' || row.state === 'blocked' || row.state === 'saved-only'
              ? { ...row, state: 'pending' }
              : row,
          ),
        );
      }

      let writeOrApplyStarted = false;

      const handleProgress = (ev: OperationProgressFrame): void => {
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        setProgress(rows => recordProgress(rows, ev));
        if (ev.stage !== 'preflight' || ev.status === 'done') writeOrApplyStarted = true;
      };

      try {
        const body = {
          ...contextQuery,
          ...(mode === 'save-only' && { noApply: true }),
          ...(mode === 'apply-only' && { applyOnly: true }),
          yes: true,
        };
        const handlers = { onProgress: handleProgress };
        const from = updateSource(sourceId);
        const id = profileObj.id;
        // A refresh retry must never repeat a profile overwrite or an edit.
        let outcome;
        if (operation?.kind === 'prune') {
          outcome = await apiClient.pruneProfileStream(id, body, handlers);
        } else if (mode === 'apply-only' || !operation) {
          outcome = await apiClient.applyProfileStream(id, body, handlers);
        } else if (operation.kind === 'edit') {
          outcome = await apiClient.editProfileStream(id, { ...body, document: operation.document }, handlers);
        } else if (fileOnly) {
          outcome = { kind: 'receipt' as const, receipt: await apiClient.updateProfile(id, { ...body, from }) };
        } else {
          outcome = await apiClient.updateProfileStream(id, { ...body, from }, handlers);
        }
        if (!mountedRef.current || mySeq !== seqRef.current) return;

        if (outcome.kind === 'streamDisconnected') {
          if (outcome.message) setRawErrorDetails([outcome.message]);
          setPhase('done-disconnected');
          onDisconnected?.(profileObj, mode);
          return;
        }
        if (outcome.kind === 'error') {
          if (outcome.message) setRawErrorDetails([`${outcome.code}: ${outcome.message}`]);
          if (writeOrApplyStarted) {
            setPhase('done-disconnected');
            onDisconnected?.(profileObj, mode);
            return;
          }
          setErrorMsg(
            outcome.code === 'writeInProgress'
              ? gm.errWriteInProgress
              : formatProfileCodeMessage(outcome.code, locale),
          );
          setPhase('done-error');
          return;
        }

        const { result } = outcome.receipt;
        const data = result.data;
        setFinalData(data);
        setDiagnostics(result.diagnostics ?? []);
        setAgentRows((prev) => mergeFinalNodeResults(prev, data));

        const receipt = classifyApplyReceipt(result, mode, profileObj, locale, pluginDisplayNames);
        const closeAfterUpdate = fileOnly && receipt.phase === 'done-success';
        if (!closeAfterUpdate) setPhase(receipt.phase);
        if (receipt.phase === 'done-error') setErrorMsg(receipt.errorMsg);
        if (!receipt.notifyCompleted) return;
        if (receipt.committed === undefined) {
          await onCompleted(receipt.notice, id);
        } else {
          const notice = operation?.kind === 'prune' && receipt.notice ? { ...receipt.notice, prune: true } : receipt.notice;
          await onCompleted(notice, id, receipt.committed);
        }
        if (closeAfterUpdate && mountedRef.current && mySeq === seqRef.current) onClose();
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
      locale,
      onCompleted,
      operation,
      fileOnly,
      sourceId,
      onClose,
      onDisconnected,
      pluginDisplayNames,
    ],
  );

  // Trigger preview (or immediate apply-only / save-only recovery) once per keyed modal session
  useEffect(() => {
    if (autoStartedRef.current) return;
    autoStartedRef.current = true;
    if (initialMode === 'apply-only' || initialMode === 'save-only') {
      void runStreamApply(profile, initialMode);
    } else {
      void runPreview(profile.id);
    }
  }, [initialMode, profile, runPreview, runStreamApply]);

  const retries = !prune && finalData?.apply ? failedRequests(finalData.apply, { action: 'sync' }) : [];

  // A profile-wide apply-only retry has no Agent selector. Use the saved plugin
  // settings directly when the receipt identifies failed deliveries.
  async function retryDeliveries() {
    if (!finalData?.apply) return;
    const seq = ++seqRef.current;
    const apply = finalData.apply;
    let nodes = apply.nodeResults;
    const diagnostics: Diagnostic[] = [];
    setLastApplyMode('apply-only');
    setErrorMsg(null);
    setPhase('retrying');
    setProgress([]);
    try {
      for (const { plugins, targets } of retries) {
        const { sourceId, pluginName } = splitPluginId(plugins[0]);
        const receipt = await apiClient.applyPluginConfig(sourceId, pluginName,
          { ...contextQuery, targets, yes: true }, undefined, frame => {
            if (mountedRef.current && seq === seqRef.current) setProgress(rows => recordProgress(rows, frame));
          });
        if (!mountedRef.current || seq !== seqRef.current) return;
        diagnostics.push(...receipt.result.diagnostics);
        const data: ConfigMutationData = receipt.result.data;
        nodes = nodes.map(node => {
          if (node.pluginId !== plugins[0] || !targets.includes(node.target)) return node;
          if (node.execution !== 'failed' && node.execution !== 'partial') return node;
          return data.apply?.nodeResults?.find(n => n.pluginId === node.pluginId && n.target === node.target && n.scope === node.scope)
            ?? (receipt.result.status === 'success' ? { ...node, execution: 'applied', blockerCodes: [] } : node);
        });
      }
      const partial = nodes.some(n => n.execution !== 'applied' && n.execution !== 'no-op' || n.blockerCodes?.length)
        || apply.commandResults?.some(c => ['failed', 'blocked', 'partial'].includes(c.state));
      const updated: ConfigProfileApplyData = { ...finalData, apply: { ...apply, nodeResults: nodes,
        state: partial ? 'partial' : 'succeeded' } };
      setFinalData(updated);
      setAgentRows(mergeFinalNodeResults([], updated));
      setDiagnostics(diagnostics);
      setPhase(partial ? 'done-partial-apply' : 'done-success');
      await onCompleted(partial ? { kind: 'partial', profileId: profile.id, profileName: profile.name } : null, profile.id, false);
    } catch (error) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (error instanceof ApiClientError && error.code === 'streamDisconnected') {
        setPhase('done-disconnected');
        onDisconnected?.(profile, 'apply-only');
      } else {
        setFinalData({ ...finalData, apply: { ...apply, nodeResults: nodes } });
        setErrorMsg(gm.errRequestFailed);
        setPhase('done-partial-apply');
      }
    }
  }

  async function handleRefreshCheck(): Promise<void> {
    if (isBusy) return;
    const mySeq = ++seqRef.current;
    setPhase('refreshing');
    try {
      await onCompleted(
        prune ? null : {
          kind: 'disconnected',
          profileId: profile.id,
          profileName: profile.name,
          mode: lastApplyMode,
        },
        profile.id,
      );
      if (!mountedRef.current || mySeq !== seqRef.current) return;
      onClose();
    } catch {
      if (!mountedRef.current || mySeq !== seqRef.current) return;
      setPhase('done-disconnected');
    }
  }

  const upgradeContext = { apiClient, contextQuery, locale, pluginDisplayNames, previousDiagnostics: diagnostics };

  async function handlePreviewUpgrade(): Promise<void> {
    if (!previewData) return;
    const mySeq = ++seqRef.current;
    setPhase('upgrade-previewing');
    setErrorMsg(null);
    setRawErrorDetails([]);

    const result = await previewProfileUpgrade({
      ...upgradeContext,
      blockers: previewData.upgradeBlockers ?? [],
      previewCommandPackages: previewData.previewCommandPackages ?? [],
      isCurrent: () => mountedRef.current && mySeq === seqRef.current,
    });
    if (!mountedRef.current || mySeq !== seqRef.current) return;
    if (result.ok) {
      setUpgradePlan(result.plan);
      setPhase('upgrade-confirm');
    } else {
      setDiagnostics(result.diagnostics);
      setErrorMsg(result.errorMsg);
      setPhase('blocked');
    }
  }

  async function handleConfirmUpgrade(): Promise<void> {
    if (!upgradePlan) return;
    const mySeq = ++seqRef.current;
    setPhase('upgrading');
    setProgress([]);
    setErrorMsg(null);
    setRawErrorDetails([]);

    const isCurrent = () => mountedRef.current && mySeq === seqRef.current;
    const result = await executeProfileUpgrade({
      ...upgradeContext,
      plan: upgradePlan,
      isCurrent,
      onProgress: frame => {
        if (isCurrent()) setProgress(rows => recordProgress(rows, frame));
      },
    });
    if (!mountedRef.current || mySeq !== seqRef.current) return;
    if (result.ok) {
      await runPreview(profile.id, { afterUpgrade: true });
    } else if (result.kind === 'disconnected') {
      setPhase('done-disconnected');
    } else {
      setDiagnostics(result.diagnostics);
      setErrorMsg(result.errorMsg);
      setPhase('blocked');
    }
  }

  const sourceInvalid = operation?.kind === 'update' && sourceId !== '' && (
    !operation.profiles.some(p => p.id === sourceId && p.id !== profile.id && p.status !== 'invalid')
    || (phase === 'preview-blocked' && diagnostics.some(d => d.code.startsWith('profile')))
  );
  const title = operation?.kind === 'update' ? pm.updateTitle : prune ? pm.prune
    : rebuild ? profile.isDefault ? pm.rebuildDefault : pm.rebuild : pm.actionEdit;
  const rawTechLines = collectSwitchTechLines(diagnostics, previewData, upgradePlan, finalData, rawErrorDetails);

  return (
    <ModalDialog
      open
      title={operation ? `${title} · ${profile.name}`
        : `${pm.switchTitlePrefix}${profile.name}${pm.switchTitleSuffix}`}
      closeLabel={pm.close}
      wide
      dismissible={!isBusy}
      onClose={onClose}
      footer={
        <ProfileSwitchFooter
          locale={locale}
          operation={operation}
          phase={phase}
          lastApplyMode={lastApplyMode}
          sourceInvalid={sourceInvalid}
          emptyPrune={prune && previewData?.removedIssues?.length === 0}
          onClose={onClose}
          onPreview={() => void runPreview(profile.id)}
          onApply={mode => void runStreamApply(profile, mode)}
          onPreviewUpgrade={handlePreviewUpgrade}
          onConfirmUpgrade={handleConfirmUpgrade}
          onBack={() => setPhase('blocked')}
          onRetryDeliveries={retries.length ? retryDeliveries : undefined}
          onRefreshCheck={handleRefreshCheck}
        />
      }
    >
      {(phase === 'previewing' || phase === 'upgrade-previewing' || phase === 'refreshing') && <CheckingBar locale={locale} />}
      {operation?.kind === 'update' && isSwitchSourceEditable(phase) && <div className={styles.source}>
        <span>{pm.updateSource}</span>
        <CustomSelect value={sourceId} ariaLabel={pm.updateSource}
          options={[
            { value: '', label: pm.liveSource },
            ...operation.profiles.filter(p => p.id !== profile.id).map(p => ({
              value: p.id, label: p.name, description: p.id, disabled: p.status === 'invalid',
              badge: p.status === 'invalid' ? pm.statusInvalid : undefined,
            })),
          ]}
          onChange={source => {
            setSourceId(source);
            void runPreview(profile.id, { source });
          }} />
        {sourceInvalid && <span>{pm.invalidSource}</span>}
      </div>}
      {phase === 'applying' || phase === 'retrying' || phase === 'upgrading' ? (
        <OperationProgressView rows={progress} locale={locale} pluginDisplayNames={pluginDisplayNames} />
      ) : phase === 'previewing' ? null : phase === 'blocked' || phase === 'upgrade-previewing' || phase === 'upgrade-confirm' ? (
        <ProfileSwitchUpgradePanel
          phase={phase}
          locale={locale}
          blockers={previewData?.upgradeBlockers ?? []}
          upgradePlan={upgradePlan}
          pluginDisplayNames={pluginDisplayNames}
          errorMsg={errorMsg}
        />
      ) : (
        <ProfileSwitchResultPanel
          phase={phase}
          locale={locale}
          apiClient={apiClient}
          activeContext={activeContext}
          pluginDisplayNames={pluginDisplayNames}
          operation={operation}
          lastApplyMode={lastApplyMode}
          upgradedNote={upgradedNote}
          fileOnly={fileOnly}
          skipObsolete={!operation && (profile.obsoleteCount > 0 || profile.inactiveLayerCount > 0)}
          previewData={previewData}
          finalData={finalData}
          agentRows={agentRows}
          diagnostics={diagnostics}
          errorMsg={errorMsg}
          retryCount={failureCount(retries)}
        />
      )}

      {!isBusy && rawTechLines.length > 0 ? (
        <TechnicalDetails locale={locale} summary={pm.techDetailsTitle} value={rawTechLines.join('\n')} />
      ) : null}
    </ModalDialog>
  );
}
