import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiClientError, contextRefToQuery, type ApiClient, type ProgressListener } from '../../api/apiClient.ts';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef, LifecycleRequest, OperationProgressFrame, TargetAvailabilityEntry, UiLocale } from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { needsRepair, updateSummary, type Attention } from './attention.ts';
import { canProceed, failedRequests, failureCount, lifecycleBatch, type Receipt } from './lifecyclePlan.ts';
import { BlockedTargets, CleanupLinks, type ResolveIssue } from './OperationFeedback.tsx';
import { CheckingBar, OperationProgressView, recordProgress } from './OperationProgressView.tsx';
import ui from './OperationProgressModal.module.css';
import styles from './StartupAttentionModal.module.css';
import type { SourceUpdate } from './useStartupUpdates.ts';

type Phase =
  | { kind: 'preview' }
  | { kind: 'ready'; previews: Receipt[] }
  | { kind: 'running'; rows: OperationProgressFrame[] }
  | { kind: 'rechecking' }
  | { kind: 'error'; code: string; previews?: Receipt[] }
  | { kind: 'result'; receipt: Receipt; retries: LifecycleRequest[] }
  | { kind: 'done'; count: number };

interface Props {
  apiClient: ApiClient;
  locale: UiLocale;
  activeContext: ActiveWorkContextRef;
  enabledTargets?: readonly TargetAvailabilityEntry[];
  updates: SourceUpdate[];
  pluginDisplayNames: ReadonlyMap<string, string> | undefined;
  attention: Attention;
  automatic: boolean;
  onPresent: () => void;
  onActivated: (sourceId: string) => void;
  onBusyChange: (busy: boolean) => void;
  onRefresh: () => Promise<{ attention: Attention; updates: SourceUpdate[] } | undefined>;
  onResolve: (issue: ResolveIssue) => void;
  onClose: () => void;
}

// The execution loop still needs one approval per source. Only the view combines previews.
function previewFeedback(previews: readonly Receipt[]): Receipt['result'] | undefined {
  if (previews.length < 2) return previews[0]?.result;
  const results = previews.map(r => r.result);
  return {
    ...results[0],
    diagnostics: results.flatMap(r => r.diagnostics),
    nextActions: results.flatMap(r => r.nextActions),
    data: {
      rootResults: results.flatMap(r => r.data.rootResults ?? []),
      skippedBlockedTargets: results.flatMap(r => r.data.skippedBlockedTargets ?? []),
      nodeResults: results.flatMap(r => r.data.nodeResults ?? []),
      confirmation: {
        required: results.some(r => r.data.confirmation?.required), provided: false,
        effects: results.flatMap(r => r.data.confirmation?.effects ?? []),
      },
    },
  };
}

function version({ item, targetResults, commandEntry }: PluginSummaryView) {
  const from = commandEntry?.installedVersion ?? targetResults.find(t => t.summary === 'update-available')?.installedVersion;
  return <span className={styles.version}>{from && from !== item.version && `v${from} → `}v{item.version}</span>;
}

export function StartupAttentionModal({
  apiClient, locale, activeContext, enabledTargets, updates, attention, pluginDisplayNames, automatic, onPresent, onActivated, onRefresh, onResolve, onClose, onBusyChange,
}: Props) {
  const m = getMessages(locale);
  function repairLabel({ worstSummary, commandEntry }: PluginSummaryView) {
    switch (worstSummary) {
      case 'damaged': return m.syncDamaged;
      case 'blocked': return m.stateBlocked;
      case 'not-installed': return m.syncMissing;
      case 'unconfirmed': return m.stateUnconfirmed;
      case 'action-required': return m.stateNeedsAttention;
      default: return commandEntry?.state === 'damaged' ? m.syncDamaged
        : commandEntry?.state === 'uninstalled' ? m.syncMissing : m.syncConfig;
    }
  }
  const context = contextRefToQuery(activeContext);
  const [available, setAvailable] = useState(attention);
  const displayNames = useMemo(() => {
    const names = new Map(pluginDisplayNames);
    function add({ item, displayName }: PluginSummaryView) {
      if (!names.has(item.pluginId)) names.set(item.pluginId, displayName);
    }
    available.plugins.forEach(add);
    available.cleanup.forEach(add);
    for (const [main, dependencies] of available.groups) {
      add(main);
      dependencies.forEach(add);
    }
    return names;
  }, [available, pluginDisplayNames]);
  const [remaining, setRemaining] = useState(updates);
  const [selected, setSelected] = useState(() => attention.plugins.map(p => p.item.pluginId));
  const [targeted, setTargeted] = useState<LifecycleRequest[]>();
  const [phase, setPhase] = useState<Phase>({ kind: 'preview' });
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const controller = useRef<AbortController | null>(null);
  const busy = phase.kind === 'running' || phase.kind === 'rechecking';
  const checking = phase.kind === 'preview' || phase.kind === 'rechecking';
  const done = phase.kind === 'done';
  const sources = remaining.length > 0;
  const sync: LifecycleRequest = { action: 'sync', plugins: selected, ...context };
  const sourceRequests = remaining.map(({ source }) => ({ action: 'sync' as const, id: source.sourceId }));

  useEffect(() => {
    onBusyChange(busy);
    return () => { if (busy) onBusyChange(false); };
  }, [busy, onBusyChange]);

  useEffect(() => {
    if (!checking && automatic) onPresent();
  }, [checking, automatic, onPresent]);

  useEffect(() => {
    if (phase.kind !== 'preview') return;
    const next = new AbortController();
    controller.current = next;
    const { signal } = next;
    async function preview() {
      const previews: Receipt[] = [];
      if (sources) {
        for (const request of sourceRequests) {
          previews.push(await apiClient.previewSourceMutation(request, signal));
          if (signal.aborted) return;
        }
      } else if (selected.length) {
        previews.push(await lifecycleBatch(apiClient, targeted ?? [sync], signal));
      }
      if (signal.aborted) return;
      const failed = previews.some(r => !canProceed(r));
      setPhase(failed ? { kind: 'error', code: 'blocked', previews } : { kind: 'ready', previews });
    }
    void preview().catch(error => {
      if (!signal.aborted) setPhase({ kind: 'error', code: error instanceof ApiClientError ? error.code : 'requestFailed' });
    });
    return () => next.abort();
  }, [phase.kind === 'preview', selected, targeted, apiClient, activeContext]);

  useEffect(() => () => controller.current?.abort(), []);

  async function refresh(signal: AbortSignal, failed?: Receipt, activated: string[] = []) {
    setPhase({ kind: 'rechecking' });
    const fresh = await onRefresh().catch(() => undefined);
    if (signal.aborted) return;
    if (!fresh) {
      setPhase({ kind: 'error', code: 'recheckFailed' });
      return;
    }
    const next = fresh.attention;
    const ids = next.plugins.map(p => p.item.pluginId);
    const pending = fresh.updates.filter(u => !activated.includes(u.source.sourceId));
    setAvailable(next);
    setSelected(ids);
    setTargeted(undefined);
    setRemaining(pending);
    if (failed) {
      const retries = failedRequests(failed.result.data, sync).filter(r => ids.includes(r.plugins[0]));
      setPhase({ kind: 'result', receipt: failed, retries });
    } else if (((sources || phase.kind === 'error' || available.unreadable) && (ids.length || next.issues)) || pending.length) {
      setPhase({ kind: 'preview' });
    } else {
      setPhase({ kind: 'done', count: sources ? 0 : selected.length });
    }
  }

  async function run() {
    if (phase.kind !== 'ready') return;
    controller.current = new AbortController();
    const { signal } = controller.current;
    const progress: ProgressListener = frame => {
      if (!signal.aborted) setPhase(prev => prev.kind === 'running'
        ? { kind: 'running', rows: recordProgress(prev.rows, frame) } : prev);
    };
    setPhase({ kind: 'running', rows: [] });
    const activated: string[] = [];
    try {
      for (const [i, preview] of phase.previews.entries()) {
        const approval = preview.result.data.confirmation?.required ? { yes: true } : {};
        const receipt = sources
          ? await apiClient.executeSourceMutation({ ...sourceRequests[i], ...approval }, signal, progress)
          : await lifecycleBatch(apiClient, (targeted ?? [sync]).map(r => ({ ...r, ...approval })), signal, progress);
        if (signal.aborted) return;
        setReceipts(prev => [...prev, receipt]);
        if (receipt.result.status !== 'success') {
          await refresh(signal, receipt, activated);
          return;
        }
        if (sources) {
          const id = sourceRequests[i].id;
          onActivated(id);
          activated.push(id);
          setRemaining(prev => prev.filter(u => u.source.sourceId !== id));
        }
      }
      await refresh(signal, undefined, activated);
    } catch (error) {
      if (!signal.aborted) setPhase({ kind: 'error', code: error instanceof ApiClientError ? error.code : 'requestFailed' });
    }
  }

  if (automatic && checking) return null;
  const previews = phase.kind === 'ready' || phase.kind === 'error' ? phase.previews ?? [] : [];
  const outcome = phase.kind === 'result' ? phase.receipt : done ? receipts.at(-1) : undefined;
  const skipped = previews.some(r => r.result.data.skippedBlockedTargets?.length);
  const repairs = available.plugins.some(p => needsRepair(p) && selected.includes(p.item.pluginId));
  const title = done ? m.updateDone : phase.kind === 'rechecking' ? m.rechecking
    : busy ? sources ? m.activating : m.upgrading : m.updatesFound;
  const action = sources ? m.sourceStep : skipped ? m.skipUpdate
    : (repairs ? m.repairSelected : m.upgradeSelected).replace('{n}', String(selected.length));
  const disconnected = phase.kind === 'error' && (phase.code === 'streamDisconnected' || phase.code === 'recheckFailed');
  const needsRefresh = disconnected || (!sources && !available.plugins.length && available.unreadable);
  const hasAction = sources || available.plugins.length > 0;
  function checkAgain(requests?: LifecycleRequest[]) {
    if (requests) setSelected(requests.flatMap(r => r.plugins ?? []));
    setTargeted(requests);
    setPhase({ kind: 'preview' });
  }
  return <ModalDialog open wide title={title} closeLabel={m.close} dismissible={!busy} onClose={onClose}
    footer={phase.kind !== 'running' && <>
      <button type="button" disabled={busy} className={done ? 'btn btn-primary' : 'btn btn-quiet'} onClick={onClose}>
        {done ? m.outcomeClose : m.later}
      </button>
      {checking ? <button type="button" className="btn btn-primary" disabled>{m.previewLoading}</button>
        : !done && needsRefresh ? <button type="button" className="btn btn-primary" onClick={() => {
          controller.current = new AbortController();
          void refresh(controller.current.signal);
        }}>{m.refreshCheck}</button>
        : phase.kind === 'ready' && hasAction ? <button type="button" className="btn btn-primary" disabled={!previews.length}
          onClick={() => void run()}>{action}</button>
        : phase.kind === 'result' && phase.retries.length ? <button type="button" className="btn btn-primary"
          onClick={() => checkAgain(phase.retries)}>{m.outcomeRetryFailed}</button>
        : !done && hasAction && <button type="button" className="btn btn-primary" onClick={() => checkAgain()}>{m.outcomeRePreview}</button>}
    </>}>
    {checking && <CheckingBar locale={locale} />}
    {phase.kind === 'running' && <OperationProgressView rows={phase.rows} locale={locale} pluginDisplayNames={displayNames} />}
    {done && <div className={ui.impact}>{phase.count ? m.upgradeDone.replace('{n}', String(phase.count)) : m.noUpgrade}</div>}
    {!busy && !done && <>
      <div className={ui.impact}>
        <strong>{updateSummary(locale, remaining.length, available)}</strong>
        {remaining.map(({ source, remote }) => <div key={source.sourceId} className={ui.row}>
          <span>{source.sourceId}</span>
          <span className={styles.version}>{source.catalogVersion === remote.candidate?.catalogVersion
            ? source.catalogVersion : [source.catalogVersion, remote.candidate?.catalogVersion].filter(Boolean).join(' → ')}</span>
        </div>)}
        {hasAction && <p>{sources ? m.sourceStepHint : m.pluginsStepHint}</p>}
      </div>
      {available.unreadable && <p role="alert">{m.noticeStatusUnknown}</p>}
      {phase.kind === 'error' && <p role="alert" className="inline-error">
        {phase.code === 'streamDisconnected' ? m.streamDisconnected : phase.code === 'recheckFailed' ? m.recheckFailed
          : phase.code === 'writeInProgress' ? m.errWriteInProgress : phase.code === 'blocked' ? m.outcomeBlocked : m.errRequestFailed}
      </p>}
      {phase.kind === 'result' && <strong role="alert">
        {phase.retries.length ? m.progressFailed.replace('{n}', String(failureCount(phase.retries)))
          : phase.receipt.result.status === 'partial' ? m.outcomePartial : phase.receipt.result.status === 'blocked' ? m.outcomeBlocked : m.outcomeFailed}
      </strong>}
    </>}
    {!busy && <BlockedTargets result={outcome?.result ?? previewFeedback(previews)} locale={locale}
      pluginDisplayNames={displayNames} executed={!!outcome} onResolve={onResolve} apiClient={apiClient}
      activeContext={activeContext} enabledTargets={enabledTargets}
      disclosed={sources ? ['changeSource'] : ['upgradePlugin', 'refreshTarget']}
      technicalValue={{ previews, receipts, error: phase.kind === 'error' ? phase : undefined }}>
      {!done && <>
        <div className={styles.changes}>
          {Array.from(available.groups).map(([main, children]) => {
            const ids = [main, ...children].filter(p => available.plugins.includes(p)).map(p => p.item.pluginId);
            const checked = ids.some(id => selected.includes(id));
            return <section key={main.item.pluginId}>
              <div className={ui.row}>
                {sources ? <span>{main.displayName}</span> : <label className="check-row">
                  <input type="checkbox" checked={checked} disabled={disconnected} onChange={e => {
                    setSelected(e.target.checked ? [...selected.filter(id => !ids.includes(id)), ...ids] : selected.filter(id => !ids.includes(id)));
                    checkAgain();
                  }} /><span>{main.displayName}</span>
                </label>}
                {main.hasOwnUpdate && version(main)}
                {main.hasDependencyUpdate && <small>{m.dependencyUpdate}</small>}
                {needsRepair(main) && <span>{repairLabel(main)}</span>}
                {children.map(child => <span key={child.item.pluginId} className={styles.dependency}>
                  <span>{child.displayName}</span>{child.hasOwnUpdate && version(child)}
                  <small>{child.hasOwnUpdate ? m.withMain : repairLabel(child)}</small>
                </span>)}
              </div>
            </section>;
          })}
        </div>
        <CleanupLinks items={available.cleanup} locale={locale} onResolve={onResolve} />
      </>}
    </BlockedTargets>}
  </ModalDialog>;
}
