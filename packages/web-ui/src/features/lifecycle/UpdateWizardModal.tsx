import { useEffect, useRef, useState, type ReactElement } from 'react';
import { ApiClientError, contextRefToQuery, type ApiClient, type ProgressListener } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef, CliReceipt, Confirmation, LifecycleRequest, OperationProgressFrame, UiLocale,
} from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { Diagnostics, EffectReview, LiveProgress, recordProgress, TechnicalDetails } from './OperationFeedback.tsx';
import ui from './OperationProgressModal.module.css';
import styles from './UpdateWizardModal.module.css';
import type { SourceUpdate } from './useStartupUpdates.ts';

type Receipt = CliReceipt<{ confirmation?: Confirmation | null }>;
type Step = 'sources' | 'plugins';
type Phase =
  | { kind: 'preview' }
  | { kind: 'ready'; previews: Receipt[] }
  | { kind: 'running'; rows: OperationProgressFrame[] }
  | { kind: 'rechecking' }
  | { kind: 'error'; code: string; receipt?: Receipt; retry: 'preview' | 'check' }
  | { kind: 'done'; count: number };

interface WizardProps {
  apiClient: ApiClient;
  locale: UiLocale;
  activeContext: ActiveWorkContextRef;
  updates: SourceUpdate[];
  plugins: PluginSummaryView[];
  onActivated: (sourceId: string) => void;
  onBusyChange: (busy: boolean) => void;
  onRefresh: () => Promise<PluginSummaryView[] | undefined>;
  onClose: () => void;
}

export function upgradable(items: PluginSummaryView[]): PluginSummaryView[] {
  return items.filter(p => p.installedAny && p.hasUpdate);
}

export function updateSummary(locale: UiLocale, sources: number, plugins: number): string {
  return getMessages(locale).updateSummary.replace('{sources}', String(sources)).replace('{plugins}', String(plugins));
}

export function UpdateWizardModal({
  apiClient, locale, activeContext, updates, plugins, onActivated, onRefresh, onClose, onBusyChange,
}: WizardProps): ReactElement {
  const m = getMessages(locale);
  const [startedWithSources] = useState(updates.length > 0);
  const [step, setStep] = useState<Step>(updates.length ? 'sources' : 'plugins');
  const [available, setAvailable] = useState(plugins);
  const [selected, setSelected] = useState(() => plugins.map(p => p.item.pluginId));
  const [remaining, setRemaining] = useState(updates);
  const [phase, setPhase] = useState<Phase>({ kind: 'preview' });
  const [attempt, setAttempt] = useState(0);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const controller = useRef<AbortController | null>(null);
  const busy = phase.kind === 'running' || phase.kind === 'rechecking';
  const done = phase.kind === 'done';
  const sources = step === 'sources';
  const sync: LifecycleRequest = { action: 'sync', plugins: selected, ...contextRefToQuery(activeContext) };
  const sourceRequests = remaining.map(({ source }) => ({ action: 'sync' as const, id: source.sourceId }));

  useEffect(() => {
    onBusyChange(busy);
    return () => { if (busy) onBusyChange(false); };
  }, [busy, onBusyChange]);

  useEffect(() => {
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
        previews.push(await apiClient.previewLifecycle(sync, signal));
      }
      if (signal.aborted) return;
      const failed = previews.find(r => r.result.status !== 'success');
      setPhase(failed
        ? { kind: 'error', code: 'blocked', receipt: failed, retry: 'preview' }
        : { kind: 'ready', previews });
    }
    void preview().catch(error => {
      if (!signal.aborted) setPhase({ kind: 'error', code: error instanceof ApiClientError ? error.code : 'requestFailed', retry: 'preview' });
    });
    return () => next.abort();
  }, [step, selected, attempt, apiClient, activeContext]);

  async function recheck(signal: AbortSignal) {
    setPhase({ kind: 'rechecking' });
    const refreshed = await onRefresh().catch(() => undefined);
    if (signal.aborted) return;
    if (!refreshed) {
      setPhase({ kind: 'error', code: 'recheckFailed', retry: 'check' });
      return;
    }
    const pending = upgradable(refreshed);
    if (sources && pending.length) {
      setAvailable(pending);
      setSelected(pending.map(p => p.item.pluginId));
      setPhase({ kind: 'preview' });
      setStep('plugins');
    } else {
      setPhase({ kind: 'done', count: sources ? 0 : selected.length });
    }
  }

  async function run() {
    const signal = controller.current?.signal;
    if (phase.kind !== 'ready' || !signal || signal.aborted) return;
    const progress: ProgressListener = frame => {
      if (!signal.aborted) setPhase(prev => prev.kind === 'running'
        ? { kind: 'running', rows: recordProgress(prev.rows, frame) } : prev);
    };
    setPhase({ kind: 'running', rows: [] });
    try {
      // The server permits one write at a time. Never replay a successful source on retry.
      for (const [i, preview] of phase.previews.entries()) {
        const approval = preview.result.data.confirmation?.required ? { yes: true } : {};
        const receipt = sources
          ? await apiClient.executeSourceMutation({ ...sourceRequests[i], ...approval }, signal, progress)
          : await apiClient.executeLifecycle({ ...sync, ...approval }, signal, progress);
        if (signal.aborted) return;
        setReceipts(prev => [...prev, receipt]);
        if (receipt.result.status !== 'success') {
          setPhase({ kind: 'error', code: receipt.result.status, receipt, retry: 'preview' });
          await onRefresh();
          return;
        }
        if (sources) {
          onActivated(sourceRequests[i].id);
          setRemaining(prev => prev.slice(1));
        }
      }
      await recheck(signal);
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof ApiClientError ? error.code : 'requestFailed';
      setPhase({ kind: 'error', code, retry: 'preview' });
    }
  }

  const title = done ? m.updateDone : phase.kind === 'rechecking' ? m.rechecking
    : busy ? sources ? m.activating : m.upgrading
      : sources || !startedWithSources ? m.updatesFound : m.upgradeTitle;
  const action = sources ? m.sourceStep : m.upgradeSelected.replace('{n}', String(selected.length));
  const stepLabel = (index: number, label: string, complete: boolean) => (
    <span className={styles.stage} aria-current={!complete && sources === (index === 1) ? 'step' : undefined}>
      <span className={`${styles.marker} ${complete ? styles.done : ''}`}>
        {complete ? <Icon name="check" size="sm" /> : index}
      </span>
      {label}
    </span>
  );
  const preview = phase.kind === 'ready' ? phase.previews : [];
  const error = phase.kind === 'error' ? phase : null;
  return (
    <ModalDialog open wide title={title} closeLabel={m.close} dismissible={!busy} onClose={onClose}
      footer={!busy && <>
        <button type="button" className={done ? 'btn btn-primary' : 'btn btn-quiet'} onClick={onClose}>
          {done ? m.outcomeClose : m.later}
        </button>
        {phase.kind === 'ready' && (
          <button type="button" className="btn btn-primary" disabled={!preview.length} onClick={() => void run()}>{action}</button>
        )}
        {error && error.code !== 'streamDisconnected' && (
          <button type="button" className="btn btn-primary" onClick={() => {
            if (error.retry === 'check' && controller.current) void recheck(controller.current.signal);
            else {
              setPhase({ kind: 'preview' });
              setAttempt(n => n + 1);
            }
          }}>{error.retry === 'check' ? m.refresh : m.outcomeRePreview}</button>
        )}
      </>}>
      <div className={styles.timeline}>
        {stepLabel(1, m.sourceStep, !sources || done)}
        <span className={styles.connector} />
        {stepLabel(2, m.pluginsStep, done)}
      </div>
      {phase.kind === 'running' && <LiveProgress rows={phase.rows} locale={locale} />}
      {phase.kind === 'rechecking' && <progress className={ui.track} aria-label={m.rechecking} />}
      {done && <div className={ui.impact}>{phase.count ? m.upgradeDone.replace('{n}', String(phase.count)) : m.noUpgrade}</div>}
      {!busy && !done && <>
        <div className={ui.impact}>
          <strong>{updateSummary(locale, remaining.length, available.length)}</strong>
          {sources && remaining.map(({ source, remote }) => (
            <div key={source.sourceId} className={ui.row}>
              {source.sourceId}
              <span className={styles.version}>{[source.catalogVersion, remote.candidate?.catalogVersion].filter(Boolean).join(' → ')}</span>
            </div>
          ))}
          <p>{sources ? m.sourceStepHint : m.pluginsStepHint}</p>
        </div>
        <EffectReview locale={locale} effects={preview.flatMap(r => r.result.data.confirmation?.effects ?? [])}
          disclosed={sources ? ['changeSource'] : ['upgradePlugin']} />
        <div className={styles.changes}>
          {available.map(({ item, displayName, targetResults, commandEntry }) => {
            const from = commandEntry?.installedVersion ?? targetResults.find(t => t.summary === 'update-available')?.installedVersion;
            return <div className={ui.row} key={item.pluginId}>
              {sources ? <span>{displayName}</span> : (
                <label className="check-row">
                  <input type="checkbox" checked={selected.includes(item.pluginId)}
                    onChange={e => {
                      setPhase({ kind: 'preview' });
                      setSelected(e.target.checked ? [...selected, item.pluginId] : selected.filter(id => id !== item.pluginId));
                    }} />
                  <span>{displayName}</span>
                </label>
              )}
              <span className={styles.version}>{from && `v${from} → `}v{item.version}</span>
            </div>;
          })}
        </div>
        {phase.kind === 'preview' && <p className={ui.note}>{m.previewLoading}</p>}
        {error && <div role="alert" className="inline-error">
          {error.code === 'streamDisconnected' ? m.streamDisconnected : error.retry === 'check' ? m.recheckFailed
            : error.code === 'writeInProgress' ? m.errWriteInProgress : error.code === 'partial' ? m.outcomePartial
              : error.code === 'blocked' ? m.outcomeBlocked : m.errRequestFailed}
          {error.receipt && <Diagnostics locale={locale} items={error.receipt.result.diagnostics} />}
        </div>}
      </>}
      <TechnicalDetails locale={locale} value={{ preview, receipts, error }} />
    </ModalDialog>
  );
}
