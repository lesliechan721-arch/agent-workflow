import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';

import { ApiClientError, type ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  CliReceipt,
  CommandStatus,
  LifecycleData,
  LifecycleNodeResult,
  LifecycleRequest,
  PlatformTarget,
  RootTargetStatus,
  SourceMutationData,
  SourceMutationRequest,
  UiLocale,
} from '../../types.ts';
import { extractRetryableTargetsFromReceipt } from '../../utils/pluginStatus.ts';
import styles from './OperationModal.module.css';

export type PendingOperationSpec =
  | {
      kind: 'lifecycle';
      title: string;
      summary: string;
      request: LifecycleRequest;
    }
  | {
      kind: 'source';
      title: string;
      summary: string;
      request: SourceMutationRequest;
    };

interface OperationModalProps {
  operation: PendingOperationSpec | null;
  locale: UiLocale;
  apiClient: ApiClient;
  onClose: () => void;
  onCompleted: () => Promise<void>;
  onRetryTargets: (next: PendingOperationSpec) => void;
  onExecutingChange?: (executing: boolean) => void;
}

type ModalPhase = 'previewing' | 'confirm' | 'executing' | 'result' | 'error';

function outcomeHeading(status: CommandStatus, locale: UiLocale): string {
  const m = getMessages(locale);
  switch (status) {
    case 'success':
      return m.outcomeSuccess;
    case 'partial':
      return m.outcomePartial;
    case 'blocked':
      return m.outcomeBlocked;
    case 'failed':
    default:
      return m.outcomeFailed;
  }
}

function outcomeClass(status: CommandStatus): string {
  switch (status) {
    case 'success':
      return styles.statusSuccess;
    case 'partial':
      return styles.statusPartial;
    case 'blocked':
      return styles.statusBlocked;
    case 'failed':
    default:
      return styles.statusFailed;
  }
}

function executionLabel(
  node: LifecycleNodeResult,
  rootResult: RootTargetStatus | undefined,
  locale: UiLocale,
): string {
  const m = getMessages(locale);
  if (node.execution === 'no-op') {
    if (!rootResult || rootResult.summary === 'ready' || rootResult.satisfaction === 'satisfied') {
      return m.stateUpToDate;
    }
    switch (rootResult.summary) {
      case 'blocked':
        return m.stateBlocked;
      case 'damaged':
      case 'action-required':
        return m.stateDamaged;
      case 'excluded':
        return m.stateExcluded;
      case 'unsupported':
        return m.stateUnsupported;
      case 'unconfirmed':
        return m.stateUnconfirmed;
      default:
        return m.stateUpToDate;
    }
  }
  switch (node.execution) {
    case 'applied':
      return rootResult?.summary === 'unconfirmed' ? m.stateUnconfirmed : m.stateReady;
    case 'partial':
      return m.statePartial;
    case 'failed':
      return m.outcomeFailed;
    case 'skipped':
      return m.stateExcluded;
    default:
      return m.stateUnconfirmed;
  }
}

interface FrozenPreviewState {
  requestId: number;
  operation: PendingOperationSpec;
  receipt: CliReceipt<LifecycleData | SourceMutationData>;
}

export function OperationModal({
  operation,
  locale,
  apiClient,
  onClose,
  onCompleted,
  onRetryTargets,
  onExecutingChange,
}: OperationModalProps): ReactElement | null {
  const m = getMessages(locale);
  const [phase, setPhase] = useState<ModalPhase>('previewing');
  const [previewState, setPreviewState] = useState<FrozenPreviewState | null>(null);
  const [execReceipt, setExecReceipt] = useState<CliReceipt<LifecycleData | SourceMutationData> | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const requestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const abortActiveRequest = useCallback(() => {
    requestIdRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, []);

  const runPreview = useCallback(async (op: PendingOperationSpec) => {
    abortActiveRequest();
    const myRequestId = requestIdRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const frozenOp: PendingOperationSpec =
      op.kind === 'lifecycle'
        ? { ...op, request: structuredClone(op.request) }
        : { ...op, request: structuredClone(op.request) };

    setPhase('previewing');
    setPreviewState(null);
    setExecReceipt(null);
    setErrorMsg(null);
    try {
      const receipt = frozenOp.kind === 'lifecycle'
        ? await apiClient.previewLifecycle(frozenOp.request, controller.signal)
        : await apiClient.previewSourceMutation(frozenOp.request, controller.signal);
      if (controller.signal.aborted || myRequestId !== requestIdRef.current) return;
      setPreviewState({ requestId: myRequestId, operation: frozenOp, receipt });
      setPhase('confirm');
    } catch (err) {
      if (controller.signal.aborted || myRequestId !== requestIdRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setErrorMsg(
        code === 'writeInProgress'
          ? m.errWriteInProgress
          : code === 'sessionShuttingDown'
            ? m.errShuttingDown
            : m.errRequestFailed,
      );
      setPhase('error');
    }
  }, [abortActiveRequest, apiClient, m.errRequestFailed, m.errShuttingDown, m.errWriteInProgress]);

  useEffect(() => {
    if (!operation) {
      abortActiveRequest();
      setPreviewState(null);
      setExecReceipt(null);
      setErrorMsg(null);
      return;
    }
    void runPreview(operation);
    return () => {
      abortActiveRequest();
    };
  }, [operation, runPreview, abortActiveRequest]);

  useEffect(() => {
    onExecutingChange?.(Boolean(operation) && phase === 'executing');
  }, [operation, phase, onExecutingChange]);

  useEffect(() => {
    return () => {
      onExecutingChange?.(false);
    };
  }, [onExecutingChange]);

  if (!operation) return null;

  function handleClose(): void {
    if (phase === 'executing') return;
    abortActiveRequest();
    onClose();
  }

  async function handleConfirmExecute(): Promise<void> {
    if (!previewState || previewState.requestId !== requestIdRef.current) return;
    const frozenOp = previewState.operation;
    const needsYes = Boolean(previewState.receipt.result.data.confirmation?.required);

    abortActiveRequest();
    const myRequestId = requestIdRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setPhase('executing');
    setErrorMsg(null);
    try {
      const receipt = frozenOp.kind === 'lifecycle'
        ? await apiClient.executeLifecycle(
            {
              ...frozenOp.request,
              ...(needsYes ? { yes: true } : {}),
            },
            controller.signal,
          )
        : await apiClient.executeSourceMutation(
            {
              ...frozenOp.request,
              ...(needsYes ? { yes: true } : {}),
            },
            controller.signal,
          );
      if (controller.signal.aborted || myRequestId !== requestIdRef.current) return;
      setExecReceipt(receipt);
      setPhase('result');
      await onCompleted();
    } catch (err) {
      if (controller.signal.aborted || myRequestId !== requestIdRef.current) return;
      const code = err instanceof ApiClientError ? err.code : 'requestFailed';
      setErrorMsg(
        code === 'writeInProgress'
          ? m.errWriteInProgress
          : code === 'sessionShuttingDown'
            ? m.errShuttingDown
            : m.errRequestFailed,
      );
      setPhase('error');
    }
  }

  const previewReceipt = previewState?.receipt ?? null;
  const previewStatus = previewReceipt?.result.status;
  const previewBlocked = previewStatus === 'blocked' || previewStatus === 'failed';
  const previewEffects = previewReceipt?.result.data.confirmation?.effects ?? [];
  const previewDiagnostics = previewReceipt?.result.diagnostics ?? [];

  const execStatus = execReceipt?.result.status;
  const execLifecycle = operation.kind === 'lifecycle'
    ? (execReceipt?.result.data as LifecycleData | undefined)
    : undefined;
  const retryableTargets: PlatformTarget[] = execLifecycle
    ? extractRetryableTargetsFromReceipt(execLifecycle.nodeResults, execLifecycle.remainingTargets)
    : [];

  function handleRetry(): void {
    if (!operation || operation.kind !== 'lifecycle' || retryableTargets.length === 0) return;
    abortActiveRequest();
    onRetryTargets({
      ...operation,
      request: {
        ...operation.request,
        targets: retryableTargets,
        ...(operation.request.action === 'remove' ? { only: 'outputs' as const } : {}),
      },
    });
  }

  function renderFooter(): ReactElement {
    if (phase === 'previewing') {
      return (
        <button type="button" className="btn btn-quiet" onClick={handleClose}>
          {m.cancel}
        </button>
      );
    }
    if (phase === 'executing') {
      return (
        <button type="button" className="btn btn-quiet" disabled>
          {m.cancel}
        </button>
      );
    }
    if (phase === 'error') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={handleClose}>
            {m.close}
          </button>
          <button type="button" className="btn btn-soft" onClick={() => void runPreview(operation!)}>
            {m.outcomeRePreview}
          </button>
        </>
      );
    }
    if (phase === 'confirm') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={handleClose}>
            {m.cancel}
          </button>
          {previewBlocked ? (
            <button type="button" className="btn btn-soft" onClick={() => void runPreview(operation!)}>
              {m.outcomeRePreview}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!previewState || previewState.requestId !== requestIdRef.current}
              onClick={() => void handleConfirmExecute()}
            >
              {m.confirmProceed}
            </button>
          )}
        </>
      );
    }
    // Result phase
    return (
      <>
        {execStatus === 'blocked' ? (
          <button type="button" className="btn btn-soft" onClick={() => void runPreview(operation!)}>
            {m.outcomeRePreview}
          </button>
        ) : null}
        {(execStatus === 'partial' || execStatus === 'failed') && retryableTargets.length > 0 ? (
          <button type="button" className="btn btn-amber-soft" onClick={handleRetry}>
            {m.outcomeRetryFailed}
          </button>
        ) : null}
        <button type="button" className="btn btn-primary" onClick={handleClose}>
          {m.outcomeClose}
        </button>
      </>
    );
  }

  return (
    <ModalDialog
      open={Boolean(operation)}
      wide
      dismissible={phase !== 'executing'}
      title={operation.title}
      closeLabel={m.close}
      onClose={handleClose}
      footer={renderFooter()}
    >
      <p className="modal-copy">{operation.summary}</p>

      {phase === 'previewing' ? (
        <p className="field-hint">{m.previewLoading}</p>
      ) : null}

      {phase === 'executing' ? (
        <p className="field-hint">{m.confirmRunning}</p>
      ) : null}

      {phase === 'error' && errorMsg ? (
        <div className="inline-error" role="alert">{errorMsg}</div>
      ) : null}

      {phase === 'confirm' && previewReceipt ? (
        <>
          {previewBlocked ? (
            <div className={`${styles.statusBanner} ${styles.statusBlocked}`}>
              {m.confirmBlockedTitle}
            </div>
          ) : null}

          {previewEffects.length > 0 ? (
            <>
              <div className={styles.heading}>{m.confirmEffectsHeading}</div>
              <ul className={styles.effectList}>
                {previewEffects.map((eff, idx) => (
                  <li key={`${eff.code}-${idx}`} className={styles.effectRow}>
                    {eff.message}
                  </li>
                ))}
              </ul>
            </>
          ) : !previewBlocked ? (
            <p className="field-hint">{m.confirmNoDestructiveEffects}</p>
          ) : null}

          {previewDiagnostics.length > 0 ? (
            <>
              <div className={styles.heading}>{m.outcomeDiagnosticsHeading}</div>
              <ul className={styles.effectList}>
                {previewDiagnostics.map((diag, idx) => (
                  <li key={`${diag.code}-${idx}`} className={styles.effectRow}>
                    {diag.message}
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          <details className="quiet-disclosure">
            <summary>
              <Icon name="chevronRight" size="xs" className="chev" />
              <span>{m.confirmTechDetails}</span>
            </summary>
            <div className="disclosure-body">
              <pre className={styles.techPre}>
                {JSON.stringify(previewReceipt.result.data, null, 2)}
              </pre>
            </div>
          </details>
        </>
      ) : null}

      {phase === 'result' && execReceipt && execStatus ? (
        <>
          <div className={`${styles.statusBanner} ${outcomeClass(execStatus)}`}>
            {outcomeHeading(execStatus, locale)}
          </div>

          {execLifecycle?.nodeResults && execLifecycle.nodeResults.length > 0 ? (
            <>
              <div className={styles.heading}>{m.outcomeTargetHeading}</div>
              <div>
                {execLifecycle.nodeResults.map((node, idx) => {
                  const targetName = TARGET_DISPLAY_NAMES[node.target]?.[locale] ?? node.target;
                  const matchedRoot = execLifecycle.rootResults?.find(
                    (r) =>
                      r.pluginId === node.pluginId
                      && r.target === node.target
                      && r.requirementScope === node.scope,
                  ) ?? execLifecycle.rootResults?.find(
                    (r) => r.pluginId === node.pluginId && r.target === node.target,
                  );
                  return (
                    <div key={`${node.pluginId}-${node.target}-${idx}`} className={styles.targetRow}>
                      <span className={styles.targetName}>
                        {targetName} · {node.pluginId}
                      </span>
                      <span className={styles.targetState}>
                        {executionLabel(node, matchedRoot, locale)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          ) : null}

          {execReceipt.result.diagnostics.length > 0 ? (
            <>
              <div className={styles.heading}>{m.outcomeDiagnosticsHeading}</div>
              <ul className={styles.effectList}>
                {execReceipt.result.diagnostics.map((diag, idx) => (
                  <li key={`${diag.code}-${idx}`} className={styles.effectRow}>
                    {diag.message}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      ) : null}
    </ModalDialog>
  );
}
