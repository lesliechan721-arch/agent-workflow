import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { ApiClientError, type ApiClient, type ProgressListener } from '../../api/apiClient.ts';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { CopyButton } from '../../components/TechnicalDetails.js';
import { humanizeDiagnostic } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef, ConfirmationEffect, HostConfigRecoverRequest, LifecycleRequest, OperationProgressFrame,
  SourceMutationRequest, TargetAvailabilityEntry, UiLocale,
} from '../../types.ts';
import { AiHandoffCard } from './AiHandoffCard.tsx';
import { canProceed, failedRequests, failureCount, lifecycleBatch, recoverySyncRequest, type Receipt } from './lifecyclePlan.ts';
import { CheckingBar, OperationProgressView, recordProgress } from './OperationProgressView.tsx';
import { BlockedTargets, type ResolveIssue, EffectReview } from './OperationFeedback.tsx';
import styles from './OperationProgressModal.module.css';

export type PendingOperationSpec = {
  title: string;
  summary: string;
  level?: 'L0' | 'L1' | 'L2';
  content?: ReactNode;
  disclosedEffects?: readonly string[];
  confirmLabel?: string;
  disabled?: boolean;
} & (
  | { kind: 'lifecycle'; request: LifecycleRequest; additionalRequests?: LifecycleRequest[]; backupPath?: string }
  | { kind: 'host-config'; request: HostConfigRecoverRequest }
  | { kind: 'source'; request: SourceMutationRequest }
  | {
      kind: 'custom';
      preview?: (signal: AbortSignal) => Promise<Receipt>;
      execute: (confirmed: boolean, signal: AbortSignal, onProgress: ProgressListener) => Promise<Receipt>;
    }
);

interface OperationProps {
  pluginDisplayNames: ReadonlyMap<string, string> | undefined;
  operation: PendingOperationSpec | null;
  locale: UiLocale;
  apiClient: ApiClient;
  activeContext?: ActiveWorkContextRef;
  enabledTargets?: readonly TargetAvailabilityEntry[];
  onClose: () => void;
  onStart?: () => void;
  onCompleted: (receipt: Receipt) => Promise<void>;
  onRefresh?: () => Promise<void>;
  onResolve?: (issue: ResolveIssue) => void;
  onRetryTargets?: (next: PendingOperationSpec) => void;
  onExecutingChange?: (executing: boolean) => void;
}

type Phase =
  | { kind: 'previewing' }
  | { kind: 'confirm'; receipt?: Receipt }
  | { kind: 'executing'; rows: OperationProgressFrame[] }
  | { kind: 'result'; receipt: Receipt }
  | { kind: 'error'; code: string };

function levelOf(op: PendingOperationSpec) {
  if (op.kind === 'host-config') return 'L2';
  if (op.kind === 'source' && op.request.action === 'remove') return 'L2';
  if (op.kind === 'lifecycle' && op.request.action === 'remove') return op.level === 'L1' ? 'L1' : 'L2';
  if (op.level) return op.level;
  if (op.kind === 'custom') return 'L2';
  return op.request.action === 'install' ? 'L1' : 'L0';
}

// Shared dialog for the generic operation flow and the configuration review.
// A dedicated L1 review owns its retry policy (e.g. apply again without rewriting).
export function OperationProgressDialog({
  title, locale, onClose, footer, checking, progress, progressTitle, effects, disclosed, pluginDisplayNames, children, details,
}: {
  title: string;
  locale: UiLocale;
  onClose: () => void;
  footer: ReactNode;
  checking?: boolean;
  progress?: OperationProgressFrame[];
  progressTitle?: string;
  effects?: readonly ConfirmationEffect[];
  disclosed?: readonly string[];
  pluginDisplayNames: ReadonlyMap<string, string> | undefined;
  children: ReactNode;
  details?: ReactNode;
}) {
  return <ModalDialog open wide dismissible={!progress} title={title} closeLabel={getMessages(locale).close}
    onClose={onClose} footer={!progress && <>
      {footer}
      {checking && <button type="button" disabled className="btn btn-primary">{getMessages(locale).previewLoading}</button>}
    </>}>
    {checking && <CheckingBar locale={locale} />}
    {!progress && (effects
      ? <EffectReview effects={effects} locale={locale} disclosed={disclosed} pluginDisplayNames={pluginDisplayNames}>
          {children}
        </EffectReview>
      : children)}
    {!progress && details}
    {progress && <section>
      {progressTitle && <h2>{progressTitle}</h2>}
      <OperationProgressView rows={progress} locale={locale} pluginDisplayNames={pluginDisplayNames} />
    </section>}
  </ModalDialog>;
}

export function OperationProgressModal({
  operation: initial, apiClient, activeContext, enabledTargets, locale, onClose, onStart, onCompleted, onRetryTargets, onExecutingChange, onRefresh, onResolve, pluginDisplayNames,
}: OperationProps): ReactElement | null {
  const m = getMessages(locale);
  const [targeted, setTargeted] = useState<{ initial: PendingOperationSpec; next: PendingOperationSpec }>();
  const operation = targeted && targeted.initial === initial ? targeted.next : initial;
  const [phase, setPhase] = useState<Phase>({ kind: 'previewing' });
  const [attempt, setAttempt] = useState(0);
  const [showRepairHandoff, setShowRepairHandoff] = useState(false);
  const current = useRef<{ op: PendingOperationSpec; confirm?: () => void } | null>(null);
  const completed = useRef(onCompleted);
  completed.current = onCompleted;

  useEffect(() => {
    setShowRepairHandoff(false);
  }, [operation]);

  useEffect(() => {
    if (!operation) return;
    const controller = new AbortController();
    const { signal } = controller;
    const session: NonNullable<typeof current.current> = { op: operation };
    current.current = session;
    // Freeze request data across preview and execution without cloning React elements.
    const op = { ...operation };
    if (op.kind !== 'custom') op.request = structuredClone(op.request);
    if (op.kind === 'lifecycle') op.additionalRequests = structuredClone(op.additionalRequests);
    const level = levelOf(op);
    const requests = op.kind === 'lifecycle' ? [op.request, ...op.additionalRequests ?? []] : [];

    function fail(error: unknown) {
      if (!signal.aborted) setPhase({ kind: 'error', code: error instanceof ApiClientError ? error.code : 'requestFailed' });
    }

    async function execute(confirmed: boolean) {
      if (signal.aborted) return;
      session.confirm = undefined;
      onStart?.();
      setPhase({ kind: 'executing', rows: [] });
      const progress: ProgressListener = frame => {
        if (!signal.aborted) setPhase(prev => prev.kind === 'executing'
          ? { kind: 'executing', rows: recordProgress(prev.rows, frame) } : prev);
      };
      const approval = confirmed ? { yes: true } : { yes: undefined };
      let receipt: Receipt;
      try {
        receipt = op.kind === 'custom' ? await op.execute(confirmed, signal, progress)
          : op.kind === 'host-config' ? await apiClient.executeHostConfigRecovery({ ...op.request, yes: true }, signal, progress)
          : op.kind === 'source' ? await apiClient.executeSourceMutation({ ...op.request, ...approval }, signal, progress)
            : await lifecycleBatch(apiClient, requests.map(r => ({ ...r, ...approval })), signal, progress);
      } catch (error) {
        fail(error);
        return;
      }
      if (signal.aborted) return;
      setPhase({ kind: 'result', receipt });
      await completed.current(receipt);
    }

    async function preview() {
      setPhase({ kind: 'previewing' });
      const receipt: Receipt | undefined = op.kind === 'custom' ? await op.preview?.(signal)
        : op.kind === 'host-config' ? await apiClient.previewHostConfigRecovery(op.request, signal)
        : op.kind === 'source' ? await apiClient.previewSourceMutation(op.request, signal)
          : await lifecycleBatch(apiClient, requests, signal);
      if (signal.aborted) return;
      const confirmation = receipt?.result.data.confirmation;
      if (!op.disabled && level === 'L0' && receipt?.result.status === 'success' && canProceed(receipt)
        && confirmation?.required === false && confirmation.effects.length === 0) {
        void execute(false);
        return;
      }
      if ((!receipt || canProceed(receipt)) && !(op.kind === 'host-config' && receipt?.result.data.quarantineStatus === 'absent')) {
        session.confirm = () => void execute(confirmation?.required === true);
      }
      setPhase({ kind: 'confirm', receipt });
    }
    void preview().catch(fail);
    return () => {
      controller.abort();
      current.current = null;
    };
  }, [operation, attempt, apiClient]);

  const executing = phase.kind === 'executing';
  useEffect(() => {
    onExecutingChange?.(executing);
    return () => { if (executing) onExecutingChange?.(false); };
  }, [executing, onExecutingChange]);

  if (!operation) return null;
  const state: Phase = current.current?.op === operation ? phase : { kind: 'previewing' };
  const receipt = state.kind === 'result' || state.kind === 'confirm' ? state.receipt : undefined;
  const status = receipt?.result.status;
  const data = receipt?.result.data;
  const recovery = operation.kind === 'host-config' ? data : undefined;
  const absent = state.kind === 'confirm' && recovery?.quarantineStatus === 'absent';
  const blocked = state.kind === 'confirm' && receipt && !canProceed(receipt);
  const backupPath = operation.kind === 'lifecycle' ? operation.backupPath : recovery?.backupPath;
  const retained = recovery?.retainedStagingPath;
  const syncOnly = state.kind === 'result' && (recovery?.quarantineStatus === 'succeeded' || recovery?.quarantineStatus === 'absent');
  const continuation = syncOnly && status !== 'success' && operation.kind === 'host-config' && recovery?.apply
    ? recoverySyncRequest(operation.request, recovery.apply) : undefined;
  const savedPath = retained || backupPath;
  const parseError = recovery?.parseError;
  const skipped = !!data?.skippedBlockedTargets?.length && data.proceedable === true;
  const retryRequest = operation.kind === 'lifecycle' ? operation.request
    : operation.kind === 'custom' && receipt?.result.command === 'target.set' ? { action: 'sync' as const, context: 'user' as const } : undefined;
  const retries = data && retryRequest ? failedRequests(data, retryRequest) : [];
  const summary = { success: m.outcomeSuccess, partial: m.outcomePartial, failed: m.outcomeFailed, blocked: m.outcomeBlocked };
  const retry = () => setAttempt(n => n + 1);
  const disconnected = state.kind === 'error' && state.code === 'streamDisconnected';
  const level = levelOf(operation);
  const effectiveContext: ActiveWorkContextRef | undefined =
    (operation.kind === 'host-config' || operation.kind === 'lifecycle') && operation.request.context
      ? (operation.request.context === 'project'
        ? (operation.request.projectRoot
          ? { kind: 'project', projectRoot: operation.request.projectRoot }
          : activeContext)
        : 'user')
      : activeContext;
  function continueSync() {
    if (!initial || !operation || !continuation) return;
    setTargeted({ initial, next: {
      kind: 'lifecycle', title: m.continueSync, level: 'L1', summary: operation.summary,
      request: continuation, backupPath: backupPath ?? undefined,
    } });
  }
  function retryFailed() {
    if (!initial || !operation) return;
    const [request, ...additionalRequests] = retries;
    const next: PendingOperationSpec = {
      kind: 'lifecycle', title: m.outcomeRetryFailed, level: level === 'L2' ? 'L2' : 'L1',
      summary: retries.map(r => (r.plugins?.map(id => pluginDisplayNames?.get(id) ?? id).join(', ') ?? '')
        + ' · ' + r.targets?.map(t => TARGET_DISPLAY_NAMES[t][locale]).join(', ')).join(' / '),
      request, additionalRequests, backupPath: backupPath ?? undefined,
    };
    if (onRetryTargets) onRetryTargets(next);
    else setTargeted({ initial, next });
  }
  const closeLabel = state.kind === 'result' ? m.outcomeClose : state.kind === 'error' ? m.close : m.cancel;

  return (
    <OperationProgressDialog title={operation.title} locale={locale} onClose={onClose}
      pluginDisplayNames={pluginDisplayNames}
      checking={state.kind === 'previewing'}
      progress={state.kind === 'executing' ? state.rows : undefined}
      footer={<>
        <button type="button" className={state.kind === 'result' ? 'btn btn-primary' : 'btn btn-quiet'}
          onClick={onClose}>{closeLabel}</button>
        {state.kind === 'confirm' && !blocked && !absent && (
          <button type="button" className={level === 'L2' ? 'btn btn-danger' : 'btn btn-primary'}
            disabled={operation.disabled && !skipped} onClick={() => current.current?.confirm?.()}>
            {skipped ? m.skipSync : operation.confirmLabel ?? m.confirmProceed}
          </button>
        )}
        {continuation && <button type="button" className="btn btn-soft" onClick={continueSync}>
          {m.continueSync}
        </button>}
        {!syncOnly && (blocked || (state.kind === 'error' && !disconnected) || (state.kind === 'result' && status === 'blocked')) && (
          <button type="button" className="btn btn-soft" onClick={retry}>{m.outcomeRePreview}</button>
        )}
        {disconnected && <button type="button" className="btn btn-primary" onClick={() => {
          if (onRefresh) void onRefresh().then(onClose);
          else window.location.reload();
        }}>{m.refreshCheck}</button>}
        {!syncOnly && !retained && state.kind === 'result' && (status === 'partial' || status === 'failed') && (
          <button type="button" className={retries.length ? 'btn btn-amber-soft' : 'btn btn-soft'} onClick={retries.length ? retryFailed : retry}>
            {retries.length ? m.outcomeRetryFailed : m.outcomeRePreview}
          </button>
        )}
      </>}>
      <div className={`${styles.impact} ${status && status !== 'success' && !skipped ? styles.error : ''}`}>
        {state.kind === 'result' && status && <strong>{summary[status]}</strong>}
        <div>{operation.summary}</div>
      </div>
      {absent && <p role="status">{m.configAbsent}</p>}
      {state.kind === 'confirm' && parseError && <p className={styles.note}>
        {humanizeDiagnostic({ code: 'hostConfigInvalid', detail: { ...parseError, path: recovery?.slotPath } }, locale).description}
      </p>}
      {savedPath && <section className={retained ? styles.risk : styles.note}>
        <strong>{retained ? m.secureCopy : m.backupPath}</strong>
        <div className={styles.row}><code>{savedPath}</code><CopyButton locale={locale} text={savedPath} label={m.copyPath} /></div>
      </section>}
      {state.kind === 'result' && status !== 'success' && retries.length > 0 &&
        <strong>{m.progressFailed.replace('{n}', String(failureCount(retries)))}</strong>}
      {state.kind === 'error' && <p className="inline-error" role="alert">
        {disconnected ? m.streamDisconnected : state.code === 'writeInProgress' ? m.errWriteInProgress
          : state.code === 'sessionShuttingDown' ? m.errShuttingDown : m.errRequestFailed}
      </p>}
      {blocked && <p role="alert">{m.confirmBlockedTitle}</p>}
      <BlockedTargets key={state.kind} result={receipt?.result} pluginDisplayNames={pluginDisplayNames} locale={locale}
        onResolve={onResolve} apiClient={apiClient} activeContext={effectiveContext} enabledTargets={enabledTargets}
        continuation={continuation}
        executed={state.kind === 'result'}
        disclosed={level === 'L1' ? operation.disclosedEffects ?? [] : undefined}
        technicalValue={receipt ?? (state.kind === 'error' ? { code: state.code } : undefined)}>
        {(state.kind === 'confirm' || state.kind === 'previewing') && operation.content}
        {operation.kind === 'host-config' && state.kind === 'confirm' && !absent && (
          <div className={styles.repairAlternative}>
            <p className={styles.note}>{m.handoffRepairInsteadHint}</p>
            <button
              type="button"
              className={styles.altToggle}
              aria-expanded={showRepairHandoff}
              onClick={() => setShowRepairHandoff((prev) => !prev)}
            >
              {showRepairHandoff ? m.handoffHideAgent : m.handoffAskAgent}
            </button>
            {showRepairHandoff && (
              <AiHandoffCard
                locale={locale}
                mode="host-config-in-place-repair"
                context={effectiveContext && effectiveContext !== 'user' ? 'project' : 'user'}
                projectRoot={effectiveContext && effectiveContext !== 'user' ? effectiveContext.projectRoot : null}
                enabledTargets={enabledTargets}
                showBlockerSummary={false}
                compact
                blockers={[{
                  code: 'hostConfigInvalid',
                  reasonCode: parseError?.reasonCode,
                  target: operation.request.target,
                  scope: operation.request.scope,
                  pluginIds: [],
                  displayNames: [],
                  safePath: recovery?.slotPath ?? operation.request.expectedPath,
                }]}
              />
            )}
          </div>
        )}
      </BlockedTargets>
    </OperationProgressDialog>
  );
}
