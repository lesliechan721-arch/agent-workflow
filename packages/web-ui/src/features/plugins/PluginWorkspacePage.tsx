import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { contextRefToQuery } from '../../api/apiClient.ts';
import { Icon, iconForPlugin } from '../../components/Icons.tsx';
import { RecommendedCommands } from '../../components/RecommendedCommands.tsx';
import { humanizeDiagnostic } from '../../i18n/humanizeEffects.js';
import { formatOriginalLanguageNote, getMessages, shouldShowOriginalLanguageNote } from '../../i18n/messages.ts';
import type { PluginDetailResponse } from '../../types.ts';
import { entityKey, LatestAsyncTask } from '../../utils/latestAsyncTask.ts';
import { buildPluginSummaries, type PluginSummaryView } from '../../utils/pluginStatus.ts';
import { ConfigWorkspace, type ConfigWorkspaceProps } from '../config/ConfigWorkspace.tsx';
import { Diagnostics, TechnicalDetails } from '../lifecycle/OperationFeedback.tsx';
import type { PendingOperationSpec } from '../lifecycle/OperationProgressModal.tsx';
import { AgentDeliveries } from './AgentDeliveries.tsx';
import { DependencyGraph } from './DependencyGraph.tsx';
import { PluginActions } from './PluginActions.tsx';
import { PluginLoading, sourceName, type PluginDestination } from './PluginsGridView.tsx';
import styles from './PluginWorkspacePage.module.css';

export type PluginRoute = Pick<ConfigWorkspaceProps, 'pluginId' | 'sourceId' | 'pluginName' | 'pluginKind'> & {
  destination: PluginDestination;
};
type Props = Omit<ConfigWorkspaceProps, keyof PluginRoute | 'pluginDisplayName' | 'pluginDisplayNames'> & {
  route: PluginRoute;
  summaries: readonly PluginSummaryView[];
  loading?: boolean;
  loadError?: string | null;
  project?: string;
  onOpen: (entry: PluginSummaryView) => void;
  onCopyText: (text: string) => void;
  onOperation: (op: PendingOperationSpec) => void;
};

export function PluginWorkspacePage(props: Props) {
  const { route, summaries, apiClient, activeContext, locale, onBack, onRefreshPlugins, onOperation, project } = props;
  const { pluginId, pluginName, sourceId, pluginKind, destination } = route;
  const m = getMessages(locale);
  const key = entityKey(pluginId, activeContext === 'user' ? null : activeContext.projectRoot, locale);
  const [task] = useState(() => new LatestAsyncTask());
  const [loaded, setLoaded] = useState<{ key: string; summaries: Props['summaries']; detail?: PluginDetailResponse }>();
  const [attempt, retry] = useState(0);
  const [tab, setTab] = useState(destination === 'configure' ? 1 : 0);
  const [visited, setVisited] = useState(false);
  const [count, setCount] = useState(0);
  const [location, setLocation] = useState<'user' | 'project'>();
  const syncRequested = useRef(destination === 'sync');
  const tabs = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLElement>(null);
  const id = useId();
  useEffect(() => {
    page.current?.scrollIntoView?.({ block: 'start' });
    page.current?.focus({ preventScroll: true });
  }, [pluginId]);
  useEffect(() => {
    if (props.loading) return;
    const controller = new AbortController();
    void task.run(signal => apiClient.getPluginDetail(sourceId, pluginName, contextRefToQuery(activeContext), locale, signal), {
      signal: controller.signal, onSuccess: detail => setLoaded({ key, summaries, detail }), onError: () => setLoaded({ key, summaries }),
    });
    return () => controller.abort();
  }, [key, apiClient, sourceId, pluginName, locale, activeContext, task, attempt, props.loading, summaries]);

  const current = loaded?.key === key && loaded.summaries === summaries && !props.loading ? loaded : undefined;
  const detail = current?.detail;
  const entry = summaries.find(s => s.item.pluginId === pluginId);
  const show = detail?.show.result;
  const status = detail?.status.result;
  // The filtered status may omit other roots. Keep the full list for graph edges and display names.
  const summary = entry && status?.data.requirements && entry.inCatalog && entry.visualState !== 'unknown'
    ? buildPluginSummaries([entry.item], status.data, activeContext === 'user' ? 'user' : 'project', status)
      .find(s => s.item.pluginId === pluginId) : entry;
  const failed = !!props.loadError || (!!current && !detail);
  const ready = !!(detail && summary && !failed);
  useEffect(() => {
    if (!syncRequested.current || !ready || !summary) return;
    syncRequested.current = false;
    if (!summary.installedAny || summary.cleanup || summary.visualState === 'unknown') return;
    onOperation({ kind: 'lifecycle', level: 'L1', title: m.confirmSyncTitle, summary: summary.displayName,
      request: { ...contextRefToQuery(activeContext), action: 'sync', plugins: [pluginId] } });
  }, [ready, summary, onOperation, activeContext, pluginId, m]);
  const configurable = ready && !!show?.data.config?.available;
  const configOpen = configurable && tab === 1;
  useEffect(() => { if (configOpen) setVisited(true); }, [configOpen]);
  const displayName = summary?.displayName ?? pluginName;
  const pluginDisplayNames = useMemo(
    () => new Map(summaries.map(s => [s.item.pluginId, s.displayName])),
    [summaries],
  );
  const fallback = show?.data.i18n ?? summary?.item.i18n;
  const defaultLocation = summary?.installedInUser || summary?.targetResults.some(t => t.requirementScope === 'user')
    ? 'user' : summary?.installedInProject || summary?.targetResults.some(t => t.requirementScope === 'project') ? 'project' : 'user';
  const selected = location && summary && (summary.targetResults.some(t => t.requirementScope === location)
    || (location === 'user' ? summary.installedInUser : summary.installedInProject))
    ? location : defaultLocation;
  const refresh = async () => { await onRefreshPlugins(); retry(n => n + 1); };
  return <section className={configOpen ? styles.page + ' ' + styles.configPage : styles.page} ref={page} tabIndex={-1}>
    <div className={styles.crumb}>
      <button type="button" className={styles.link} onClick={onBack} aria-label={m.configBreadcrumbBack}>
        <Icon name="arrowLeft" size="xs" />{m.navPlugins}
      </button>
      {ready && <> / {displayName}</>}
    </div>
    {failed ? <div className="notice-line notice-line-warn" role="alert">
      {m.errRequestFailed}<button type="button" className="notice-action" onClick={() => void refresh()}>{m.refresh}</button>
    </div> : !current ? <PluginLoading locale={locale} /> : !summary ? <p>{m.unlisted}</p> : null}
    {ready && summary && detail && <>
      <header>
        <div className={styles.identity}>
          <span className={styles.tile}><Icon name={iconForPlugin(pluginName, pluginKind)} size="plugin" /></span>
          <div>
            <div className={styles.name}>
              <h1>{displayName}</h1>
              {summary.item.version && <span className={styles.version}>v{summary.item.version}</span>}
              <span className={styles.source}><Icon name="sources" size="xs" />{sourceName(sourceId, locale)}</span>
              {shouldShowOriginalLanguageNote(locale, fallback) && <small>{formatOriginalLanguageNote(locale, fallback?.defaultLocale)}</small>}
            </div>
            <p>{show?.data.description || summary.shortDescription}</p>
          </div>
        </div>
        <PluginActions summary={summary} summaries={summaries} activeContext={activeContext} project={project}
          apiClient={apiClient} locale={locale} location={selected} onLocation={setLocation} onOperation={onOperation}
          installNow={destination === 'install'} busy={count > 0} />
      </header>
      {show && (show.status === 'blocked' || show.status === 'failed') && <div role="alert" className="notice-line notice-line-warn">
        <div>{m.actionDetails} · {show.status === 'blocked' ? m.outcomeBlocked : m.outcomeFailed}
          {show.diagnostics[0] && <strong> · {humanizeDiagnostic(show.diagnostics[0], locale).title}</strong>}
          <Diagnostics collapsed items={show.diagnostics} locale={locale} />
          <TechnicalDetails value={show} locale={locale} />
        </div>
      </div>}
      {configurable && <div ref={tabs} role="tablist" aria-label={displayName} className={styles.tabs}>
        {[m.overview, m.actionConfigure].map((label, i) =>
          <button type="button" key={i} role="tab" id={id + '-tab' + i} aria-selected={tab === i}
            tabIndex={tab === i ? 0 : -1} aria-controls={id + '-panel' + i}
            onClick={() => setTab(i)} onKeyDown={event => {
              if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
              event.preventDefault();
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - i;
              setTab(next);
              tabs.current?.querySelectorAll('button')[next]?.focus();
            }}>{label}{i === 1 && count > 0 && <small>{m.unsavedCount.replace('{n}', String(count))}</small>}</button>)}
      </div>}
      {!configOpen && <div role={configurable ? 'tabpanel' : undefined} id={id + '-panel0'}
        aria-labelledby={configurable ? id + '-tab0' : undefined}>
        {(!summary.cleanup || (summary.installedAny && summary.cleanup === 'orphaned-output')) && summary.visualState !== 'unknown' &&
          <AgentDeliveries apiClient={apiClient} activeContext={activeContext} enabledTargets={props.targets} locale={locale} summary={summary}
            location={selected} diagnostics={status?.diagnostics ?? []} onOperation={onOperation} />}
        <DependencyGraph summary={summary} summaries={summaries} locale={locale} onOpen={props.onOpen} />
        <TechnicalDetails locale={locale} summary={m.techDetails} value={status}>
          <p>{pluginId}</p>
        </TechnicalDetails>
        {!!detail.commands?.length && <details className={styles.disclose}>
          <summary>{m.cliCommandsTitle}<Icon name="chevronDown" size="sm" /></summary>
          <RecommendedCommands commands={detail.commands} locale={locale} onCopyText={props.onCopyText} />
        </details>}
      </div>}
    </>}
    <div hidden={!configOpen} role="tabpanel" id={id + '-panel1'} aria-labelledby={id + '-tab1'}>
      {(visited || configOpen) && <ConfigWorkspace pluginId={pluginId} sourceId={sourceId} pluginName={pluginName}
        pluginKind={pluginKind} pluginDisplayName={displayName} pluginDisplayNames={pluginDisplayNames} apiClient={apiClient} locale={locale}
        activeContext={activeContext} targets={props.targets} resetSignal={props.resetSignal}
        onBack={onBack} activeProfileName={props.activeProfileName} onSaved={props.onSaved} onRefreshPlugins={onRefreshPlugins}
        onChangeCount={setCount} onBusyChange={props.onBusyChange} onDirtyChange={props.onDirtyChange} />}
    </div>
  </section>;
}
