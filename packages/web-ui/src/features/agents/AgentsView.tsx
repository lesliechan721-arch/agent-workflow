import { useEffect, useState, type ReactElement } from 'react';
import type { ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { PathPopover } from '../../components/PathPopover.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { CliReceipt, NetworkProxyRequest, NetworkProxyView, PlatformTarget, TargetAvailabilityEntry, UiLocale } from '../../types.ts';
import { LatestAsyncTask } from '../../utils/latestAsyncTask.ts';
import { OperationProgressModal, type PendingOperationSpec } from '../lifecycle/OperationProgressModal.tsx';
import { availabilityLabel, installationStatus, needsConfirmation } from './agentAvailability.ts';
import { ProxyEditor } from './ProxyEditor.tsx';
import styles from './AgentsView.module.css';

interface AgentsViewProps {
  locale: UiLocale;
  targets: readonly TargetAvailabilityEntry[];
  pluginDisplayNames: ReadonlyMap<string, string> | undefined;
  loading: boolean;
  apiClient: ApiClient;
  onBusyChange?: (busy: boolean) => void;
  onTargetsUpdated: () => Promise<void>;
}

type Installation = NonNullable<TargetAvailabilityEntry['installations']>[number];

function isProxyView(data: CliReceipt<NetworkProxyView>['result']['data']): data is NetworkProxyView {
  return data.kind === 'aw-network-proxy' && data.schemaVersion === 1;
}

function proxyResult({ result }: CliReceipt<NetworkProxyView>): NetworkProxyView {
  if (result.status !== 'success' || !isProxyView(result.data)) throw new Error();
  return result.data;
}

function productName(product: Installation, locale: UiLocale) {
  if (product.product === 'app' || product.entry?.kind === 'directory') return getMessages(locale).agentDesktop;
  if (product.product === 'cli' || product.entry?.kind === 'cli') return 'CLI';
}

function Detection({ target, product, locale }: {
  target: TargetAvailabilityEntry;
  product?: Installation;
  locale: UiLocale;
}) {
  const m = getMessages(locale);
  const { label, hint, status, minimum } = installationStatus(target, locale, product);
  const form = product && productName(product, locale);
  return <div className={styles.info}>
    <div className={styles.between}>
      <span className={styles.flag} data-status={status}>{label}</span>
      <span>
        {form && (target.installations?.length ?? 0) > 1 && form + ' · '}
        {product?.version && <code>v{product.version}</code>}
        {minimum && <strong data-status={status}>
          {product?.version && ' · '}{m.agentMinimum} <code>v{minimum}</code>
        </strong>}
      </span>
    </div>
    {hint && <p data-status={status}>{hint}</p>}
    {target.id === 'generic' && <p>{m.agentGenericDesc}</p>}
    {minimum && target.recovery?.map((step, index) => <p key={index}>{step}</p>)}
  </div>;
}

export function AgentsView({
  locale, targets, pluginDisplayNames, loading, apiClient, onBusyChange, onTargetsUpdated,
}: AgentsViewProps): ReactElement {
  const m = getMessages(locale);
  const [draft, setDraft] = useState<PlatformTarget[]>();
  const [pending, setPending] = useState<TargetAvailabilityEntry>();
  const [operation, setOperation] = useState<PendingOperationSpec | null>(null);
  const [proxy, setProxy] = useState<NetworkProxyView | 'failed'>();
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const selection = draft ?? targets.filter(t => t.selected).map(t => t.id);
  const changed = targets.filter(t => t.selected !== selection.includes(t.id));

  useEffect(() => {
    const task = new LatestAsyncTask();
    void task.run(signal => apiClient.getProxy(signal).then(proxyResult), {
      onSuccess: setProxy,
      onError: () => setProxy('failed'),
    });
    return () => task.dispose();
  }, [apiClient, retry]);

  async function saveProxy(request: NetworkProxyRequest) {
    setSaving(true);
    onBusyChange?.(true);
    try {
      setProxy(proxyResult(await apiClient.putProxy(request)));
    } finally {
      setSaving(false);
      onBusyChange?.(false);
    }
  }

  function toggle(target: TargetAvailabilityEntry) {
    if (selection.includes(target.id)) setDraft(selection.filter(id => id !== target.id));
    else if (!target.selected && needsConfirmation(target.availability)) setPending(target);
    else setDraft([...selection, target.id]);
  }

  function review() {
    const force = changed.some(t => !t.selected && needsConfirmation(t.availability));
    const request = { context: 'user', targets: selection, apply: true, ...(force && { force: true }) } as const;
    setOperation({
      kind: 'custom', level: 'L1', title: m.agentsReview,
      summary: changed.map(t => (t.selected ? m.agentsDisable : m.agentsEnable) + ' ' + TARGET_DISPLAY_NAMES[t.id][locale]).join(' · '),
      preview: signal => apiClient.previewTargets(request, signal),
      execute: (confirmed, signal, progress) => apiClient.setTargets(
        confirmed ? { ...request, yes: true } : request, signal, progress),
    });
  }

  const editor = proxy && proxy !== 'failed' ? { locale, view: proxy, busy: saving, onSave: saveProxy } : null;
  return <section className={styles.inner}>
    <header className={styles.head}>
      <h1>{m.agentsTitle}</h1>
      <div className={styles.row}>
        {changed.length ? <>
          <button type="button" className="btn btn-quiet" onClick={() => setDraft(undefined)}>{m.cancel}</button>
          <button type="button" className="btn btn-primary" disabled={saving || loading} onClick={review}>{m.agentsSave}</button>
        </> : <button type="button" className="btn btn-quiet" disabled={loading || saving}
          onClick={() => void onTargetsUpdated()}><Icon name="refresh" size="sm" />{m.agentsDetect}</button>}
      </div>
    </header>

    {editor ? <ProxyEditor {...editor} /> : <div className={styles.proxy} role="status">
      {proxy === 'failed' ? <>
        {m.proxyLoadFailed}
        <button type="button" className="btn btn-quiet" onClick={() => {
          setProxy(undefined);
          setRetry(n => n + 1);
        }}>{m.proxyRetry}</button>
      </> : m.loadingConsole}
    </div>}

    {loading && targets.length === 0 ? <p className="field-hint">{m.onboardDetecting}</p> :
      <div className={styles.agentGrid}>
        {targets.map(target => {
          const name = TARGET_DISPLAY_NAMES[target.id][locale];
          const products = target.installations ?? [];
          const paths = products.flatMap(product => {
            const entry = product.entry;
            if (!entry) return [];
            const kind = productName(product, locale);
            const prefix = kind ? kind + ' · ' : '';
            return [
              ...(entry.kind === 'cli' ? [{ label: prefix + m.agentExecutable, path: entry.executable }] : []),
              { label: prefix + m.agentFolder, path: entry.kind === 'generic' ? entry.root : entry.configRoot },
            ];
          });
          const kinds = new Set(products.map(p => productName(p, locale)));
          const description = ['CLI', m.agentDesktop].filter(label => kinds.has(label)).join(' + ');
          return <article className={styles.agent} key={target.id} aria-label={name}>
            <header className={styles.row}>
              <span className={styles.tile}>
                <Icon name={target.id === 'generic' ? 'folder' : kinds.has(m.agentDesktop) ? 'screen' : 'pluginCommand'} />
              </span>
              <div className={styles.identity}>
                <h3>{name}</h3>
                {description && <small>{description}</small>}
              </div>
              <button type="button" role="switch" aria-label={name} className="switch-btn"
                disabled={loading || saving} aria-checked={selection.includes(target.id)} onClick={() => toggle(target)}>
                <span className="switch-track"><span className="switch-thumb" /></span>
              </button>
            </header>
            {products.length ? products.map((product, index) => (
              <Detection key={product.id ?? index} target={target} product={product} locale={locale} />
            )) : <Detection target={target} locale={locale} />}
            {!!paths.length && <div className={styles.paths}><PathPopover items={paths} locale={locale} /></div>}
            {target.id !== 'generic' && editor && <ProxyEditor {...editor} agent={target.id} />}
          </article>;
        })}
      </div>}

    <ModalDialog open={!!pending} title={m.agentForceConfirmTitle} closeLabel={m.close}
      onClose={() => setPending(undefined)} footer={<>
        <button type="button" className="btn btn-soft" autoFocus onClick={() => setPending(undefined)}>{m.cancel}</button>
        <button type="button" className="btn btn-primary" onClick={() => {
          if (pending) setDraft([...selection, pending.id]);
          setPending(undefined);
        }}>{m.agentForceConfirmAction}</button>
      </>}>
      <p className="modal-copy">{m.agentForceConfirmDesc}</p>
      {pending && <div className="inline-warn">{TARGET_DISPLAY_NAMES[pending.id][locale]}
        {' · '}{availabilityLabel(pending.availability, locale)}</div>}
    </ModalDialog>
    <OperationProgressModal operation={operation} locale={locale} apiClient={apiClient}
      pluginDisplayNames={pluginDisplayNames} enabledTargets={targets}
      onClose={() => setOperation(null)} onExecutingChange={onBusyChange}
      onCompleted={async ({ result }) => {
        if (result.status === 'success' || result.status === 'partial') setDraft(undefined);
        await onTargetsUpdated();
      }} />
  </section>;
}
