import { useCallback, useEffect, useState, type ReactElement } from 'react';

import { ApiClientError, type ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  CliReceipt,
  CommandStatus,
  LifecycleData,
  LifecycleRequest,
  PlatformTarget,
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

function executionLabel(execution: string | undefined, locale: UiLocale): string {
  const m = getMessages(locale);
  switch (execution) {
    case 'applied':
      return m.stateReady;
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

export function OperationModal({
  operation,
  locale,
  apiClient,
  onClose,
  onCompleted,
  onRetryTargets,
}: OperationModalProps): ReactElement | null {
  const m = getMessages(locale);
  const [phase, setPhase] = useState<ModalPhase>('previewing');
  const [previewReceipt, setPreviewReceipt] = useState<CliReceipt<LifecycleData | SourceMutationData> | null>(null);
  const [execReceipt, setExecReceipt] = useState<CliReceipt<LifecycleData | SourceMutationData> | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const runPreview = useCallback(async (op: PendingOperationSpec, signal?: AbortSignal) => {
    setPhase('previewing');
    setPreviewReceipt(null);
    setExecReceipt(null);
    setErrorMsg(null);
    try {
      const receipt = op.kind === 'lifecycle'
        ? await apiClient.previewLifecycle(op.request, signal)
        : await apiClient.previewSourceMutation(op.request, signal);
      if (signal?.aborted) return;
      setPreviewReceipt(receipt);
      setPhase('confirm');
    } catch (err) {
      if (signal?.aborted) return;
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
  }, [apiClient, m.errRequestFailed, m.errShuttingDown, m.errWriteInProgress]);

  useEffect(() => {
    if (!operation) return;
    const controller = new AbortController();
    void runPreview(operation, controller.signal);
    return () => controller.abort();
  }, [operation, runPreview]);

  if (!operation) return null;

  async function handleConfirmExecute(): Promise<void> {
    if (!operation) return;
    setPhase('executing');
    setErrorMsg(null);
    const needsYes = Boolean(previewReceipt?.result.data.confirmation?.required);
    try {
      const receipt = operation.kind === 'lifecycle'
        ? await apiClient.executeLifecycle({
            ...operation.request,
            ...(needsYes ? { yes: true } : {}),
          })
        : await apiClient.executeSourceMutation({
            ...operation.request,
            ...(needsYes ? { yes: true } : {}),
          });
      setExecReceipt(receipt);
      setPhase('result');
      await onCompleted();
    } catch (err) {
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
    onRetryTargets({
      ...operation,
      request: {
        ...operation.request,
        targets: retryableTargets,
      },
    });
  }

  function renderFooter(): ReactElement {
    if (phase === 'previewing' || phase === 'executing') {
      return (
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          {m.cancel}
        </button>
      );
    }
    if (phase === 'error') {
      return (
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose}>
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
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {m.cancel}
          </button>
          {previewBlocked ? (
            <button type="button" className="btn btn-soft" onClick={() => void runPreview(operation!)}>
              {m.outcomeRePreview}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={() => void handleConfirmExecute()}>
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
        <button type="button" className="btn btn-primary" onClick={onClose}>
          {m.outcomeClose}
        </button>
      </>
    );
  }

  return (
    <ModalDialog
      open={Boolean(operation)}
      wide
      title={operation.title}
      closeLabel={m.close}
      onClose={onClose}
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
                  return (
                    <div key={`${node.pluginId}-${node.target}-${idx}`} className={styles.targetRow}>
                      <span className={styles.targetName}>
                        {targetName} · {node.pluginId}
                      </span>
                      <span className={styles.targetState}>
                        {executionLabel(node.execution, locale)}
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
