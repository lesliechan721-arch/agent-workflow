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
  ConfirmationEffect,
  Diagnostic,
  PlatformTarget,
  UiLocale,
} from '../../types.ts';
import {
  formatConfirmationEffectMessage,
  formatProfileCodeMessage,
  formatProfileDiagnosticMessage,
  splitPluginId,
} from './profileHelpers.ts';
import { formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

export type ProfileApplyMode = 'apply' | 'save-only' | 'apply-only';

export interface ProfileSwitchCompletionNotice {
  kind: 'saved-only' | 'partial' | 'disconnected';
  profileId: string;
  profileName: string;
  mode?: ProfileApplyMode;
}

interface AgentLiveState {
  target: PlatformTarget;
  plugins: string[];
  state: 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'saved-only' | 'no-op';
  message?: string;
}

interface StandaloneCommandTarget {
  sourceId: string;
  packageName: string;
  selector: string;
}

interface UpgradePreviewPlan {
  pluginIds: string[];
  standaloneCommands: StandaloneCommandTarget[];
  effects: ConfirmationEffect[];
}

type SwitchModalPhase =
  | 'previewing'
  | 'preview-error'
  | 'preview-blocked'
  | 'blocked'
  | 'upgrade-previewing'
  | 'upgrade-confirm'
  | 'upgrading'
  | 'ready'
  | 'applying'
  | 'retrying'
  | 'refreshing'
  | 'done-success'
  | 'done-saved-only'
  | 'done-partial-apply'
  | 'done-write-failed'
  | 'done-half-write'
  | 'done-disconnected'
  | 'done-error';

export interface ProfileSwitchModalProps {
  profile: ConfigProfileSummaryDto | null;
  initialMode?: 'preview' | 'apply-only' | 'save-only';
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  pluginDisplayNames: ReadonlyMap<string, string>;
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  onDisconnected?: (profile: ConfigProfileSummaryDto, mode: ProfileApplyMode) => void;
  onCompleted: (notice: ProfileSwitchCompletionNotice | null, completedProfileId?: string) => Promise<void>;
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
    } else if (
      node.execution === 'partial'
      || (node.blockerCodes && node.blockerCodes.length > 0)
    ) {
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

function resolveUpgradeTargets(
  blockers: readonly ConfigProfileUpgradeBlockerDto[],
  cmdPackages: readonly ConfigProfilePreviewCommandPackageDto[],
): { pluginIds: string[]; standaloneCommands: StandaloneCommandTarget[] } {
  const pluginIdsToSync = new Set<string>();
  const standaloneMap = new Map<string, StandaloneCommandTarget>();

  for (const blocker of blockers) {
    if (blocker.kind === 'plugin') {
      const targets =
        blocker.syncRootPluginIds && blocker.syncRootPluginIds.length > 0
          ? blocker.syncRootPluginIds
          : [blocker.id];
      for (const pid of targets) {
        pluginIdsToSync.add(pid);
      }
    } else {
      const matchedPkg = cmdPackages.find(
        (pkg) => pkg.packageId === blocker.id || pkg.selector === blocker.id,
      );
      if (matchedPkg && matchedPkg.hasPluginIntent && matchedPkg.pluginId) {
        const targets =
          blocker.syncRootPluginIds && blocker.syncRootPluginIds.length > 0
            ? blocker.syncRootPluginIds
            : [matchedPkg.pluginId];
        for (const pid of targets) {
          pluginIdsToSync.add(pid);
        }
      } else {
        const selector = matchedPkg?.selector ?? blocker.id;
        const { sourceId, pluginName } = splitPluginId(selector);
        if (sourceId && pluginName) {
          const key = `${sourceId}/${pluginName}`;
          if (!standaloneMap.has(key)) {
            standaloneMap.set(key, { sourceId, packageName: pluginName, selector: key });
          }
        }
      }
    }
  }

  return {
    pluginIds: Array.from(pluginIdsToSync),
    standaloneCommands: Array.from(standaloneMap.values()),
  };
}

interface JoinedCommandPackageRow {
  packageId: string;
  selector: string;
  hasPluginIntent?: boolean;
  displayState:
    | 'pending'
    | 'running'
    | 'completed'
    | 'no-op'
    | 'partial'
    | 'failed'
    | 'blocked'
    | 'saved-only';
}

function joinCommandPackageRows(
  previewPackages: readonly ConfigProfilePreviewCommandPackageDto[],
  finalData: ConfigProfileApplyData | null,
  phase: SwitchModalPhase,
): JoinedCommandPackageRow[] {
  const resultByPackageId = new Map<
    string,
    NonNullable<NonNullable<ConfigProfileApplyData['apply']>['commandResults']>[number]
  >();
  for (const cr of finalData?.apply?.commandResults ?? []) {
    resultByPackageId.set(cr.packageId, cr);
  }

  const mapTerminalState = (state: string): JoinedCommandPackageRow['displayState'] => {
    switch (state) {
      case 'completed':
      case 'updated':
      case 'applied':
      case 'synced':
        return 'completed';
      case 'unchanged':
      case 'no-op':
      case 'skipped':
        return 'no-op';
      case 'partial':
        return 'partial';
      case 'blocked':
        return 'blocked';
      case 'failed':
        return 'failed';
      default:
        return 'pending';
    }
  };

  const rows: JoinedCommandPackageRow[] = [];
  const seen = new Set<string>();

  for (const pkg of previewPackages) {
    seen.add(pkg.packageId);
    const term = resultByPackageId.get(pkg.packageId);
    let displayState: JoinedCommandPackageRow['displayState'];
    if (term) {
      displayState = mapTerminalState(term.state);
    } else if (phase === 'done-saved-only') {
      displayState = 'saved-only';
    } else if (phase === 'applying' || phase === 'retrying') {
      displayState = pkg.action === 'no-op' ? 'no-op' : 'running';
    } else if (pkg.action === 'no-op') {
      displayState = 'no-op';
    } else if (pkg.action === 'blocked') {
      displayState = 'blocked';
    } else {
      displayState = 'pending';
    }
    rows.push({
      packageId: pkg.packageId,
      selector: pkg.selector,
      hasPluginIntent: pkg.hasPluginIntent,
      displayState,
    });
  }

  for (const cr of finalData?.apply?.commandResults ?? []) {
    if (seen.has(cr.packageId)) continue;
    rows.push({
      packageId: cr.packageId,
      selector: cr.selector,
      displayState: mapTerminalState(cr.state),
    });
  }

  return rows;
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
  onDisconnected,
  onCompleted,
}: ProfileSwitchModalProps): ReactElement | null {
  const pm = getProfileMessages(locale);
  const gm = getMessages(locale);
  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);

  const [phase, setPhase] = useState<SwitchModalPhase>('previewing');
  const [lastApplyMode, setLastApplyMode] = useState<ProfileApplyMode>(() =>
    initialMode === 'save-only'
      ? 'save-only'
      : initialMode === 'apply-only'
        ? 'apply-only'
        : 'apply',
  );
  const [stageNote, setStageNote] = useState<string>('');
  const [upgradedNote, setUpgradedNote] = useState(false);
  const [previewData, setPreviewData] = useState<ConfigProfileApplyData | null>(null);
  const [finalData, setFinalData] = useState<ConfigProfileApplyData | null>(null);
  const [upgradePlan, setUpgradePlan] = useState<UpgradePreviewPlan | null>(null);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [rawErrorDetails, setRawErrorDetails] = useState<string[]>([]);
  const [agentRows, setAgentRows] = useState<AgentLiveState[]>([]);

  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const autoStartedRef = useRef(false);

  const isBusy =
    phase === 'upgrade-previewing'
    || phase === 'upgrading'
    || phase === 'applying'
    || phase === 'retrying'
    || phase === 'refreshing';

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
    async (profileId: string, opts: { afterUpgrade?: boolean } = {}) => {
      const mySeq = ++seqRef.current;
      setPhase('previewing');
      setErrorMsg(null);
      setRawErrorDetails([]);
      setDiagnostics([]);
      setFinalData(null);
      setUpgradePlan(null);
      try {
        const receipt = await apiClient.previewApplyProfile(profileId, {
          ...contextQuery,
        });
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        const data = (receipt.result.data ?? {}) as ConfigProfileApplyData;
        const diags = receipt.result.diagnostics ?? [];
        setPreviewData(data);
        setDiagnostics(diags);
        setAgentRows(deriveAgentRowsFromPreview(data.previewTargets ?? []));

        const blockers = data.upgradeBlockers ?? [];
        if (blockers.length > 0) {
          setPhase('blocked');
          setUpgradedNote(false);
        } else if (receipt.result.status === 'blocked') {
          setPhase('preview-blocked');
          setUpgradedNote(false);
          const firstDiag = diags[0];
          setErrorMsg(
            firstDiag
              ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
              : pm.switchBlockedGenericDesc,
          );
        } else if (receipt.result.status !== 'success') {
          setPhase('preview-error');
          const firstDiag = diags[0];
          setErrorMsg(
            firstDiag
              ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
              : pm.switchPreviewError,
          );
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
      pm.switchBlockedGenericDesc,
      pm.switchPreviewError,
    ],
  );

  const runStreamApply = useCallback(
    async (
      profileObj: ConfigProfileSummaryDto,
      mode: 'apply' | 'save-only' | 'apply-only',
    ) => {
      const mySeq = ++seqRef.current;
      setLastApplyMode(mode);
      setErrorMsg(null);
      setRawErrorDetails([]);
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

      let writeOrApplyStarted = false;

      const handleProgress = (ev: ConfigProfileApplyProgressEventDto): void => {
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        if (ev.stage === 'preflight') {
          setStageNote(pm.switchStagePreflight);
          if (ev.state === 'completed') {
            writeOrApplyStarted = true;
          }
        } else if (ev.stage === 'writing') {
          writeOrApplyStarted = true;
          setStageNote(pm.switchStageWriting);
        } else if (ev.stage === 'target') {
          writeOrApplyStarted = true;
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
        const data = (result.data ?? {}) as ConfigProfileApplyData;
        const diags = result.diagnostics ?? [];
        setFinalData(data);
        setDiagnostics(diags);
        setAgentRows((prev) => mergeFinalNodeResults(prev, data));

        // 1. Write-failed (0 plugins written) vs half-write interrupted (some written, some failed)
        if (data.configWrite === 'failed') {
          setPhase('done-write-failed');
          return;
        }
        if (data.configWrite === 'partial') {
          setPhase('done-half-write');
          await onCompleted(null, profileObj.id);
          return;
        }

        // 2. Save-only completed
        if (mode === 'save-only' && data.configWrite === 'succeeded') {
          setPhase('done-saved-only');
          await onCompleted(
            {
              kind: 'saved-only',
              profileId: profileObj.id,
              profileName: profileObj.name,
            },
            profileObj.id,
          );
          return;
        }

        // 3. Partial apply (both initial apply with configWrite === 'succeeded' AND apply-only retry with configWrite === 'notStarted')
        const applyState = data.apply?.state;
        const hasNodeFail = (data.apply?.nodeResults ?? []).some(
          (n) =>
            n.execution === 'failed'
            || n.execution === 'partial'
            || Boolean(n.blockerCodes && n.blockerCodes.length > 0),
        );
        const hasCmdFail = (data.apply?.commandResults ?? []).some(
          (c) => c.state === 'failed' || c.state === 'blocked' || c.state === 'partial',
        );
        const isPartialApply =
          (data.configWrite === 'succeeded' || (mode === 'apply-only' && data.configWrite === 'notStarted'))
          && (
            result.status === 'partial'
            || applyState === 'partial'
            || applyState === 'unavailable'
            || hasNodeFail
            || hasCmdFail
          );
        if (isPartialApply) {
          setPhase('done-partial-apply');
          await onCompleted(
            {
              kind: 'partial',
              profileId: profileObj.id,
              profileName: profileObj.name,
            },
            profileObj.id,
          );
          return;
        }

        // 4. Any remaining non-success status
        if (result.status !== 'success') {
          const firstDiag = diags[0];
          setErrorMsg(
            firstDiag
              ? formatProfileDiagnosticMessage(firstDiag, locale, pluginDisplayNames)
              : gm.errRequestFailed,
          );
          setPhase('done-error');
          return;
        }

        // 5. Verified full success
        setPhase('done-success');
        await onCompleted(null, profileObj.id);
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
      onDisconnected,
      pluginDisplayNames,
      pm.switchStageApplying,
      pm.switchStagePreflight,
      pm.switchStageRetrying,
      pm.switchStageWriting,
    ],
  );

  // Trigger preview (or immediate apply-only / save-only recovery) once per keyed modal session
  useEffect(() => {
    if (!profile) return;
    if (autoStartedRef.current) return;
    autoStartedRef.current = true;
    if (initialMode === 'apply-only' || initialMode === 'save-only') {
      void runStreamApply(profile, initialMode);
    } else {
      void runPreview(profile.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleRefreshCheck(): Promise<void> {
    if (!profile || isBusy) return;
    const mySeq = ++seqRef.current;
    setPhase('refreshing');
    try {
      await onCompleted(
        {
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

  async function handlePreviewUpgrade(): Promise<void> {
    if (!profile || !previewData) return;
    const mySeq = ++seqRef.current;
    setPhase('upgrade-previewing');
    setErrorMsg(null);
    setRawErrorDetails([]);

    const blockers = previewData.upgradeBlockers ?? [];
    const cmdPackages = previewData.previewCommandPackages ?? [];
    const { pluginIds, standaloneCommands } = resolveUpgradeTargets(blockers, cmdPackages);

    try {
      const collectedEffects: ConfirmationEffect[] = [];

      if (pluginIds.length > 0) {
        const previewRes = await apiClient.previewLifecycle({
          action: 'sync',
          plugins: pluginIds,
          ...contextQuery,
        });
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        if (previewRes.result.status !== 'success') {
          const diags = previewRes.result.diagnostics ?? [];
          setDiagnostics(diags);
          setErrorMsg(
            diags[0]
              ? formatProfileDiagnosticMessage(diags[0], locale, pluginDisplayNames)
              : pm.switchUpgradeError,
          );
          setPhase('blocked');
          return;
        }
        collectedEffects.push(...(previewRes.result.data?.confirmation?.effects ?? []));
      }

      for (const cmd of standaloneCommands) {
        const cmdPreviewRes = await apiClient.previewCommandPackageSync(
          cmd.sourceId,
          cmd.packageName,
          contextQuery,
        );
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        if (cmdPreviewRes.result.status !== 'success') {
          const diags = cmdPreviewRes.result.diagnostics ?? [];
          setDiagnostics(diags);
          setErrorMsg(
            diags[0]
              ? formatProfileDiagnosticMessage(diags[0], locale, pluginDisplayNames)
              : pm.switchUpgradeError,
          );
          setPhase('blocked');
          return;
        }
        collectedEffects.push(...(cmdPreviewRes.result.data?.confirmation?.effects ?? []));
      }

      if (!mountedRef.current || mySeq !== seqRef.current) return;
      setUpgradePlan({
        pluginIds,
        standaloneCommands,
        effects: collectedEffects,
      });
      setPhase('upgrade-confirm');
    } catch (err) {
      if (!mountedRef.current || mySeq !== seqRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setErrorMsg(code === 'writeInProgress' ? gm.errWriteInProgress : pm.switchUpgradeError);
      setPhase('blocked');
    }
  }

  async function handleConfirmUpgrade(): Promise<void> {
    if (!profile || !upgradePlan) return;
    const mySeq = ++seqRef.current;
    setPhase('upgrading');
    setErrorMsg(null);
    setRawErrorDetails([]);

    try {
      if (upgradePlan.pluginIds.length > 0) {
        const syncRes = await apiClient.executeLifecycle({
          action: 'sync',
          plugins: upgradePlan.pluginIds,
          yes: true,
          ...contextQuery,
        });
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        if (syncRes.result.status !== 'success') {
          const diags = syncRes.result.diagnostics ?? [];
          setDiagnostics(diags);
          setErrorMsg(
            syncRes.result.status === 'partial'
              ? pm.switchUpgradePartialError
              : diags[0]
                ? formatProfileDiagnosticMessage(diags[0], locale, pluginDisplayNames)
                : pm.switchUpgradeError,
          );
          setPhase('blocked');
          return;
        }
      }

      for (const cmd of upgradePlan.standaloneCommands) {
        const cmdRes = await apiClient.syncCommandPackage(cmd.sourceId, cmd.packageName, {
          ...contextQuery,
          yes: true,
        });
        if (!mountedRef.current || mySeq !== seqRef.current) return;
        if (cmdRes.result.status !== 'success') {
          const diags = cmdRes.result.diagnostics ?? [];
          setDiagnostics(diags);
          setErrorMsg(
            cmdRes.result.status === 'partial'
              ? pm.switchUpgradePartialError
              : diags[0]
                ? formatProfileDiagnosticMessage(diags[0], locale, pluginDisplayNames)
                : pm.switchUpgradeError,
          );
          setPhase('blocked');
          return;
        }
      }

      if (!mountedRef.current || mySeq !== seqRef.current) return;
      await runPreview(profile.id, { afterUpgrade: true });
    } catch (err) {
      if (!mountedRef.current || mySeq !== seqRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setErrorMsg(code === 'writeInProgress' ? gm.errWriteInProgress : pm.switchUpgradeError);
      setPhase('blocked');
    }
  }

  if (!profile) return null;

  const blockers: ConfigProfileUpgradeBlockerDto[] = previewData?.upgradeBlockers ?? [];
  const previewCommandPackages: ConfigProfilePreviewCommandPackageDto[] =
    previewData?.previewCommandPackages ?? [];
  const joinedCommandRows = joinCommandPackageRows(previewCommandPackages, finalData, phase);
  const hasNativeBlocker = blockers.some((b) => b.code === 'nativeToolSyncRequired');

  const hasConfigWriteDetails = Boolean(previewData?.configWriteDetails);
  const pendingConfigPlugins = hasConfigWriteDetails
    ? (previewData!.configWriteDetails!.unattemptedPlugins ?? [])
    : Array.from(new Set((previewData?.previewTargets ?? []).map((t) => t.pluginId)));
  const pendingConfigCount = pendingConfigPlugins.length;
  const hasActiveTargets = (previewData?.previewTargets ?? []).some((t) => t.action !== 'no-op');
  const hasActiveCmds = previewCommandPackages.some((p) => p.action !== 'no-op');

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

  function renderStatusBadge(
    state: JoinedCommandPackageRow['displayState'],
  ): ReactElement {
    switch (state) {
      case 'running':
        return (
          <span className={`${styles.agentState} ${styles.agentStateRunning}`}>
            <Icon name="spinner" size="xs" className={styles.spin} />
            <span>{pm.agentStatusRunning}</span>
          </span>
        );
      case 'completed':
        return (
          <span className={`${styles.agentState} ${styles.agentStateOk}`}>
            <Icon name="check" size="xs" />
            <span>{pm.agentStatusCompleted}</span>
          </span>
        );
      case 'partial':
        return (
          <span className={`${styles.agentState} ${styles.agentStateSaved}`}>
            <span className="status-dot status-dot-warn" aria-hidden="true" />
            <span>{pm.agentStatusPartial}</span>
          </span>
        );
      case 'failed':
        return (
          <span className={`${styles.agentState} ${styles.agentStateFail}`}>
            <Icon name="warning" size="xs" />
            <span>{pm.agentStatusFailed}</span>
          </span>
        );
      case 'blocked':
        return (
          <span className={`${styles.agentState} ${styles.agentStateFail}`}>
            <Icon name="warning" size="xs" />
            <span>{pm.agentStatusBlocked}</span>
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
            <span>{pm.agentStatusPending}</span>
          </span>
        );
    }
  }

  const writeDetails = finalData?.configWriteDetails;
  const retryPreservesSaveOnly = lastApplyMode === 'save-only';

  const rawTechLines: string[] = [];
  for (const d of diagnostics) {
    if (d.message) rawTechLines.push(`${d.code}: ${d.message}`);
  }
  for (const eff of previewData?.confirmation?.effects ?? []) {
    if (eff.message) rawTechLines.push(`${eff.code}: ${eff.message}`);
  }
  for (const eff of upgradePlan?.effects ?? []) {
    if (eff.message) rawTechLines.push(`${eff.code}: ${eff.message}`);
  }
  for (const fp of writeDetails?.failedPlugins ?? []) {
    rawTechLines.push(`${fp.pluginId} (${fp.code}: ${fp.message})`);
  }
  for (const line of rawErrorDetails) {
    rawTechLines.push(line);
  }

  const footer = (() => {
    if (phase === 'previewing') {
      return (
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {pm.cancel}
        </button>
      );
    }
    if (phase === 'preview-error' || phase === 'preview-blocked') {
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
    if (phase === 'blocked' || phase === 'upgrade-previewing') {
      return (
        <>
          <button type="button" className="btn btn-quiet" disabled={isBusy} onClick={onClose}>
            {pm.cancel}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isBusy}
            onClick={() => void handlePreviewUpgrade()}
          >
            {phase === 'upgrade-previewing' ? (
              <>
                <Icon name="spinner" size="xs" className={styles.spin} />
                <span>{pm.switchUpgradePreviewLoading}</span>
              </>
            ) : (
              pm.switchBtnUpgradeAndSync
            )}
          </button>
        </>
      );
    }
    if (phase === 'upgrade-confirm' || phase === 'upgrading') {
      return (
        <>
          <button
            type="button"
            className="btn btn-quiet"
            disabled={isBusy}
            onClick={() => setPhase('blocked')}
          >
            {pm.switchBtnBackToBlocked}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isBusy}
            onClick={() => void handleConfirmUpgrade()}
          >
            {phase === 'upgrading' ? (
              <>
                <Icon name="spinner" size="xs" className={styles.spin} />
                <span>{pm.switchUpgradingTitle}</span>
              </>
            ) : (
              pm.switchBtnConfirmUpgrade
            )}
          </button>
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
    if (phase === 'done-write-failed' || phase === 'done-half-write') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {pm.close}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runStreamApply(profile, retryPreservesSaveOnly ? 'save-only' : 'apply')}
          >
            {retryPreservesSaveOnly ? pm.btnRetrySaveOnly : pm.btnReapply}
          </button>
        </>
      );
    }
    if (phase === 'done-disconnected' || phase === 'refreshing') {
      return (
        <>
          <button type="button" className="btn btn-quiet" disabled={isBusy} onClick={onClose}>
            {pm.close}
          </button>
          <button
            type="button"
            className="btn btn-amber-soft"
            disabled={isBusy}
            onClick={() =>
              void runStreamApply(profile, retryPreservesSaveOnly ? 'save-only' : 'apply-only')
            }
          >
            {retryPreservesSaveOnly ? pm.btnRetrySaveOnly : pm.btnRetryApply}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isBusy}
            onClick={() => void handleRefreshCheck()}
          >
            {phase === 'refreshing' ? (
              <>
                <Icon name="spinner" size="xs" className={styles.spin} />
                <span>{pm.btnRefreshingCheck}</span>
              </>
            ) : (
              pm.btnRefreshCheck
            )}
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

  const readySummaryText = (() => {
    if (pendingConfigCount > 0) {
      if (agentRows.length > 0 || joinedCommandRows.length > 0) {
        return `${pm.switchReadySummaryPrefix}${pendingConfigCount}${pm.switchReadySummaryMid}`;
      }
      return formatProfileMessage(pm.switchReadyConfigOnlySummary, { n: pendingConfigCount });
    }
    if (hasActiveTargets || hasActiveCmds) {
      return pm.switchReadyRefreshOnlySummary;
    }
    return pm.switchReadyNoopSummary;
  })();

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
      ) : phase === 'preview-error' || phase === 'preview-blocked' ? (
        <>
          <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
            <div className={styles.receiptBody}>
              <div className={styles.receiptTitle}>
                <Icon name="warning" size="xs" />
                <span>
                  {phase === 'preview-blocked'
                    ? pm.switchBlockedGenericTitle
                    : pm.switchPreviewError}
                </span>
              </div>
              {errorMsg ? <p className={styles.receiptCopy}>{errorMsg}</p> : null}
            </div>
          </div>
          {diagnostics.length > 1 ? (
            <ul className={styles.diagList}>
              {diagnostics.slice(1).map((d, idx) => (
                <li key={`${d.code}-${idx}`} className={styles.diagItem}>
                  <span>{formatProfileDiagnosticMessage(d, locale, pluginDisplayNames)}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : phase === 'blocked' || phase === 'upgrade-previewing' ? (
        <>
          <div
            className={`${styles.receiptBar} ${phase === 'upgrade-previewing' ? '' : styles.receiptDanger}`}
            role="status"
          >
            <div className={styles.receiptBody}>
              <div className={styles.receiptTitle}>
                {phase === 'upgrade-previewing' ? (
                  <Icon name="spinner" size="xs" className={styles.spin} />
                ) : (
                  <Icon name="warning" size="xs" />
                )}
                <span>
                  {phase === 'upgrade-previewing'
                    ? pm.switchUpgradePreviewLoading
                    : hasNativeBlocker
                      ? pm.switchBlockedNativeTitle
                      : pm.switchBlockedVersionTitle}
                </span>
              </div>
              <p className={styles.receiptCopy}>{pm.switchBlockedDesc}</p>
              {errorMsg ? <p className="inline-error">{errorMsg}</p> : null}
            </div>
          </div>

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
                  <span className={`${styles.agentState} ${styles.agentStateFail} tabular`}>
                    {blocker.installedVersion && blocker.activeVersion
                      ? `${blocker.installedVersion} → ${blocker.activeVersion}`
                      : renderBlockerCodeLabel(blocker.code)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </>
      ) : phase === 'upgrade-confirm' || phase === 'upgrading' ? (
        <>
          <div className={styles.receiptBar} role="status">
            <div className={styles.receiptBody}>
              <div className={styles.receiptTitle}>
                {phase === 'upgrading' ? (
                  <Icon name="spinner" size="xs" className={styles.spin} />
                ) : (
                  <Icon name="warning" size="xs" />
                )}
                <span>
                  {phase === 'upgrading' ? pm.switchUpgradingTitle : pm.switchUpgradeConfirmTitle}
                </span>
              </div>
              <p className={styles.receiptCopy}>
                {phase === 'upgrading' ? pm.switchUpgradingDesc : pm.switchUpgradeConfirmDesc}
              </p>
            </div>
          </div>

          {upgradePlan && upgradePlan.pluginIds.length > 0 ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>{pm.switchUpgradeConfirmPluginsTitle}</span>
                <span className={`${styles.modalSectionMeta} tabular`}>
                  {upgradePlan.pluginIds.length}
                </span>
              </div>
              <div className={styles.modalStatusList}>
                {upgradePlan.pluginIds.map((pid) => (
                  <div key={pid} className={styles.modalStatusRow}>
                    <div className={styles.modalStatusLeft}>
                      <span className={styles.modalStatusName}>
                        {pluginDisplayNames.get(pid) ?? pid}
                      </span>
                    </div>
                    <div className={styles.modalStatusRight}>
                      {renderStatusBadge(phase === 'upgrading' ? 'running' : 'pending')}
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {upgradePlan && upgradePlan.standaloneCommands.length > 0 ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>{pm.switchUpgradeConfirmCommandsTitle}</span>
                <span className={`${styles.modalSectionMeta} tabular`}>
                  {upgradePlan.standaloneCommands.length}
                </span>
              </div>
              <div className={styles.modalStatusList}>
                {upgradePlan.standaloneCommands.map((cmd) => (
                  <div key={cmd.selector} className={styles.modalStatusRow}>
                    <div className={styles.modalStatusLeft}>
                      <span className={styles.modalStatusName}>{cmd.selector}</span>
                    </div>
                    <div className={styles.modalStatusRight}>
                      {renderStatusBadge(phase === 'upgrading' ? 'running' : 'pending')}
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {upgradePlan && upgradePlan.effects.length > 0 ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>{pm.switchEffectsTitle}</span>
              </div>
              <ul className={styles.breakdownList}>
                {upgradePlan.effects.map((eff, idx) => (
                  <li key={`${eff.code}-${idx}`}>
                    {formatConfirmationEffectMessage(eff, locale, pluginDisplayNames)}
                  </li>
                ))}
              </ul>
            </>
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

          {phase === 'done-write-failed' ? (
            <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="warning" size="xs" />
                  <span>{pm.switchWriteFailedTitle}</span>
                </div>
                <p className={styles.receiptCopy}>{pm.switchWriteFailedDesc}</p>
                {writeDetails?.failedPlugins?.length ? (
                  <ul className={styles.breakdownList}>
                    {writeDetails.failedPlugins.map((fp) => (
                      <li key={fp.pluginId}>
                        {pm.switchHalfWriteFailed}:{' '}
                        {pluginDisplayNames.get(fp.pluginId) ?? fp.pluginId}
                      </li>
                    ))}
                  </ul>
                ) : null}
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
                        {pm.switchHalfWriteFailed}: {fp.pluginId}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          ) : null}

          {phase === 'done-disconnected' || phase === 'refreshing' ? (
            <div className={`${styles.receiptBar} ${styles.receiptDanger}`} role="alert">
              <div className={styles.receiptBody}>
                <div className={styles.receiptTitle}>
                  <Icon name="warning" size="xs" />
                  <span>{pm.switchDisconnectedTitle}</span>
                </div>
                <p className={styles.receiptCopy}>
                  {retryPreservesSaveOnly
                    ? pm.switchDisconnectedSaveOnlyDesc
                    : pm.switchDisconnectedDesc}
                </p>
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
            <p className="modal-copy tabular">{readySummaryText}</p>
          ) : null}

          {phase === 'ready' && pendingConfigCount > 0 && agentRows.length === 0 && joinedCommandRows.length === 0 ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>{pm.switchPendingConfigTitle}</span>
                <span className={`${styles.modalSectionMeta} tabular`}>{pendingConfigCount}</span>
              </div>
              <div className={styles.modalStatusList}>
                {pendingConfigPlugins.map((pid) => (
                  <div key={pid} className={styles.modalStatusRow}>
                    <div className={styles.modalStatusLeft}>
                      <span className={styles.modalStatusName}>
                        {pluginDisplayNames.get(pid) ?? pid}
                      </span>
                    </div>
                    <div className={styles.modalStatusRight}>{renderStatusBadge('pending')}</div>
                  </div>
                ))}
              </div>
            </>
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
                    <div className={styles.modalStatusRight}>{renderStatusBadge(row.state)}</div>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {joinedCommandRows.length > 0 ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>{pm.switchCommandPackagesTitle}</span>
                <span className={`${styles.modalSectionMeta} tabular`}>
                  {joinedCommandRows.length}
                </span>
              </div>
              <div className={styles.modalStatusList}>
                {joinedCommandRows.map((pkg) => (
                  <div key={pkg.packageId} className={styles.modalStatusRow}>
                    <div className={styles.modalStatusLeft}>
                      <span className={styles.modalStatusName}>{pkg.selector}</span>
                      {pkg.hasPluginIntent !== undefined ? (
                        <span className={styles.modalStatusNote}>
                          {pkg.hasPluginIntent
                            ? pm.switchCommandPackageManaged
                            : pm.switchCommandPackageStandalone}
                        </span>
                      ) : null}
                    </div>
                    <div className={styles.modalStatusRight}>
                      {renderStatusBadge(pkg.displayState)}
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {previewData?.confirmation?.effects?.length && phase === 'ready' ? (
            <>
              <div className={styles.modalSectionHead}>
                <span className={styles.modalSectionTitle}>{pm.switchEffectsTitle}</span>
              </div>
              <ul className={styles.breakdownList}>
                {previewData.confirmation.effects.map((eff, idx) => (
                  <li key={`${eff.code}-${idx}`}>
                    {formatConfirmationEffectMessage(eff, locale, pluginDisplayNames)}
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          {diagnostics.length > 0 && phase !== 'ready' ? (
            <ul className={styles.diagList}>
              {diagnostics.map((d, idx) => (
                <li key={`${d.code}-${idx}`} className={styles.diagItem}>
                  <span>{formatProfileDiagnosticMessage(d, locale, pluginDisplayNames)}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}

      {rawTechLines.length > 0 ? (
        <details className="quiet-disclosure">
          <summary>
            <Icon name="chevronRight" size="xs" className="chev" />
            <span>{pm.techDetailsTitle}</span>
          </summary>
          <div className="disclosure-body">
            <ul className={styles.diagList}>
              {rawTechLines.map((line, idx) => (
                <li key={idx} className={styles.diagItem}>
                  <span>{line}</span>
                </li>
              ))}
            </ul>
          </div>
        </details>
      ) : null}
    </ModalDialog>
  );
}
