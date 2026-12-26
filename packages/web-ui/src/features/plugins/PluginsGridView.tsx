import { useEffect, useState, type ReactNode } from 'react';
import { contextRefToQuery, type ApiClient } from '../../api/apiClient.ts';
import { Icon, iconForPlugin } from '../../components/Icons.tsx';
import { formatOriginalLanguageNote, getMessages, shouldShowOriginalLanguageNote } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef, Diagnostic, UiLocale } from '../../types.ts';
import { runWithConcurrencyLimit } from '../../utils/concurrency.ts';
import { categories, type PluginSummaryView } from '../../utils/pluginStatus.ts';
import { hostConfigFile, hostConfigFiles } from '../../utils/hostConfig.js';
import { HostConfigRecoveryCard } from '../lifecycle/HostConfigRecoveryCard.js';
import type { PendingOperationSpec } from '../lifecycle/OperationProgressModal.js';
import { Diagnostics, TechnicalDetails } from '../lifecycle/OperationFeedback.tsx';
import { GlobalDependencyGraph } from './GlobalDependencyGraph.tsx';
import styles from './PluginsGridView.module.css';

export type PluginDestination = 'overview' | 'configure' | 'install' | 'sync';
interface GridProps {
  locale: UiLocale;
  apiClient: ApiClient;
  activeContext: ActiveWorkContextRef;
  project?: string;
  summaries: readonly PluginSummaryView[];
  loading: boolean;
  loadError?: string | null;
  hasNoTargets: boolean;
  statusUnreadable?: boolean;
  statusDiagnostics?: readonly Diagnostic[];
  onRefreshStatus?: () => void;
  onOpenDetail: (summary: PluginSummaryView, destination: PluginDestination) => void;
  onOperation: (operation: PendingOperationSpec) => void;
  onSyncAll: () => void;
  onCheckUpdates: () => void;
  checking?: boolean;
  updates?: ReactNode;
  onGoAgents: () => void;
}

export function sourceName(id: string, locale: UiLocale) {
  return id === 'official' ? getMessages(locale).officialSource : id;
}

export function pluginLabel(entry: PluginSummaryView, locale: UiLocale) {
  const m = getMessages(locale);
  if (entry.visualState === 'unknown') return m.stateStatusUnknown;
  if (entry.cleanup) return entry.cleanup === 'retired-from-source' ? m.retired : m.orphaned;
  if (entry.residual) return m.retainedConfig;
  if (entry.visualState === 'attention') return m.stateNeedsAttention;
  if (entry.hasUpdate) return m.pendingUpdate;
  return entry.installedAny ? m.stateInstalled : m.stateNotInstalled;
}

export function PluginLoading({ locale }: { locale: UiLocale }) {
  return <div role="status" className={styles.loading}>{getMessages(locale).loadingPlugins}<div /><div /><div /></div>;
}

type Choice = { label: string; match: (entry: PluginSummaryView) => boolean; disabled?: boolean };
type Dimension = 'status' | 'category' | 'location' | 'source';

export function PluginsGridView({
  locale, apiClient, activeContext, project, summaries, loading, loadError, hasNoTargets,
  statusUnreadable, statusDiagnostics = [], onRefreshStatus, onOpenDetail, onSyncAll, onOperation,
  onCheckUpdates, checking, updates, onGoAgents,
}: GridProps) {
  const m = getMessages(locale);
  const [graph, setGraph] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [filters, setFilters] = useState<Partial<Record<Dimension, string>>>({});
  const [query, setQuery] = useState('');
  const [configurable, setConfigurable] = useState(new Set<string>());
  useEffect(() => {
    // Only plugin.show exposes config.available. Keep the first paint independent of these reads.
    const controller = new AbortController();
    setConfigurable(new Set());
    const installed = summaries.filter(s => s.installedAny && s.inCatalog && !s.cleanup);
    void runWithConcurrencyLimit(installed, 2, async ({ item }, signal) => {
      const { show } = await apiClient.getPluginDetail(item.sourceId, item.name, contextRefToQuery(activeContext), locale, signal);
      if (!signal.aborted && show.result.data.config?.available && show.result.data.pluginId === item.pluginId) {
        setConfigurable(prev => new Set(prev).add(item.pluginId));
      }
    }, controller.signal);
    return () => controller.abort();
  }, [summaries, apiClient, activeContext, locale]);

  const dimensions: Record<Dimension, Map<string, Choice>> = {
    status: new Map<string, Choice>([
      ['installed', { label: m.stateInstalled, match: s => s.installedAny }],
      ['update', { label: m.pendingUpdate, match: s => s.hasUpdate }],
      ['new', { label: m.stateNotInstalled, match: s => !s.installedAny && !s.cleanup && s.inCatalog && s.visualState !== 'unknown' }],
      ['attention', { label: m.attentionFilter, match: s => ['attention', 'unknown'].includes(s.visualState) }],
    ]),
    category: new Map(categories.map(c => [c, { label: m[c], match: s => s.category === c }])),
    location: new Map<string, Choice>([
      ['user', { label: m.scopeUser, match: s => s.installedInUser || s.targetResults.some(t => t.physicalScope === 'user') || s.extra.some(t => t.scope === 'user') }],
      ['project', { label: m.scopeProject, disabled: activeContext === 'user', match: s => s.installedInProject || s.targetResults.some(t => t.physicalScope === 'project') || s.extra.some(t => t.scope === 'project') }],
      ['dependency', { label: m.viaDependency, match: s => !!s.requiredBy.length }],
    ]),
    source: new Map(summaries.map(({ item }) => [item.sourceId, { label: sourceName(item.sourceId, locale), match: s => s.item.sourceId === item.sourceId }])),
  };
  const search = query.trim().toLowerCase();
  const hits = summaries.filter(s => !search || [s.displayName, s.shortDescription, s.item.pluginId, m[s.category],
    sourceName(s.item.sourceId, locale)].join(' ').toLowerCase().includes(search));
  const keys: Dimension[] = ['status', 'category', 'location', 'source'];
  const matching = (except?: Dimension) => hits.filter(s => keys.every(k =>
    k === except || (dimensions[k].get(filters[k] ?? '')?.match(s) ?? true)));
  const visible = matching();
  const names = new Map(summaries.map(s => [s.item.pluginId, s.displayName]));
  const clear = () => { setFilters({}); setQuery(''); };

  function choices(key: Dimension, label: string, all: string) {
    const rows = matching(key);
    const group = dimensions[key];
    const selected = group.has(filters[key] ?? '') ? filters[key] : '';
    function button(value: string, text: string, choice?: Choice) {
      const count = key === 'status' || key === 'category';
      return <button type="button" key={value} className={key === 'status' ? 'seg-btn' : styles.pick}
        disabled={choice?.disabled} title={choice?.disabled ? m.selectProject : undefined}
        aria-pressed={selected === value} onClick={() => {
          if (key === 'status' && value === 'new') setShowAll(true);
          setFilters({ ...filters, [key]: value });
        }}>
        {text}{count && <span className={styles.count}>{choice ? rows.filter(choice.match).length : rows.length}</span>}
      </button>;
    }
    return <div role="group" aria-label={label} className={key === 'status' ? 'segmented'
      : key === 'category' ? styles.categories : styles.picks}>
      {button('', all)}
      {Array.from(group, ([value, choice]) => button(value, choice.label, choice))}
    </div>;
  }

  function card(s: PluginSummaryView) {
    const { item, displayName, shortDescription, visualState, cleanup, installedAny, requiredBy } = s;
    const unknown = visualState === 'unknown';
    const install = !installedAny && !cleanup && !unknown && s.inCatalog;
    const configure = !cleanup && !unknown && configurable.has(item.pluginId);
    const label = unknown ? m.stateStatusUnknown : cleanup ? m.clean : install ? m.actionInstall : configure ? m.actionConfigure : m.actionView;
    const tone = unknown || cleanup ? 'amber-soft' : install ? 'accent-soft' : configure ? 'soft' : 'quiet';
    const owners = requiredBy.map(id => names.get(id) ?? id).join(locale === 'en' ? ', ' : '、');
    const global = s.installedInUser || (!!owners && s.targetResults.some(t => t.physicalScope === 'user'));
    const local = s.installedInProject || (!!owners && s.targetResults.some(t => t.physicalScope === 'project'));
    return <article key={item.pluginId} className={styles.card} onClick={event => {
      if (event.target instanceof Element && !event.target.closest('button') && !window.getSelection()?.toString()) onOpenDetail(s, 'overview');
    }}>
      <header>
        <span className={styles.tile}><Icon name={iconForPlugin(item.name, s.kind)} size="plugin" /></span>
        <button type="button" className={styles.name} onClick={() => onOpenDetail(s, 'overview')}>{displayName}</button>
        {shouldShowOriginalLanguageNote(locale, item.i18n) && <small>{formatOriginalLanguageNote(locale, item.i18n?.defaultLocale)}</small>}
        <button type="button" className={'btn btn-' + tone}
          onClick={() => onOpenDetail(s, install ? 'install' : configure ? 'configure' : 'overview')}>
          {configure && <Icon name="settings" size="xs" />}{label}
          {tone === 'quiet' && <Icon name="chevronRight" size="xs" />}
        </button>
      </header>
      <p>{shortDescription}</p>
      <footer>
        <div className={styles.state}>
          {installedAny && <span><Icon name={global ? 'globe' : 'folder'} size="sm" />
            {global && local ? m.scopeBoth : global ? m.scopeUser : m.scopeProject}</span>}
          {owners && <span className={styles.dep}>{m.dependencyLabel.replace('{owners}', owners)}</span>}
          {visualState !== 'healthy' && <span data-state={visualState}>{pluginLabel(s, locale)}</span>}
          {s.hasUpdate && visualState === 'attention' && <span data-state="update-available">{m.pendingUpdate}</span>}
        </div>
        <div className={styles.origin}><Icon name="sources" size="xs" />{sourceName(item.sourceId, locale)}
          <span>{item.version ? 'v' + item.version : m.unknownVersion}</span>
        </div>
      </footer>
    </article>;
  }

  return <section className={styles.inner}>
    <header className={styles.head}>
      <div>
        <h1>{m.navPlugins}</h1>{project && <small>{m.scopeProject} · {project}</small>}
        <div role="group" className="segmented" aria-label={m.navPlugins}>
          <button type="button" className="seg-btn" aria-pressed={!graph} onClick={() => setGraph(false)}>{m.cardsView}</button>
          <button type="button" className="seg-btn" aria-pressed={graph} onClick={() => setGraph(true)}>{m.graphView}</button>
        </div>
      </div>
      <div>
        <button type="button" className="btn btn-soft" disabled={loading || !!loadError || statusUnreadable} onClick={onSyncAll}>{m.syncAll}</button>
        <button type="button" className="btn btn-quiet" disabled={checking || loading} onClick={onCheckUpdates}>
          <Icon name="refresh" size="sm" />{checking ? m.checkingUpdates : m.sourceCheckOne}
        </button>
      </div>
    </header>
    {hostConfigFiles(statusDiagnostics, summaries.flatMap(s => s.targetResults)).map(file =>
      <HostConfigRecoveryCard key={file.key} file={file} locale={locale} activeContext={activeContext}
        apiClient={apiClient} onOperation={onOperation} />)}
    {updates}
    {(statusUnreadable || loadError) && <div className="notice-line notice-line-warn" role="alert">
      <div className="notice-line-text">{loadError ? loadError === 'writeInProgress' ? m.errWriteInProgress : m.errRequestFailed : m.noticeStatusUnknown}
        <Diagnostics items={statusDiagnostics.filter(d => !hostConfigFile(d))} locale={locale} />
        {!!statusDiagnostics.length && <TechnicalDetails value={statusDiagnostics} locale={locale} />}
      </div>
      <button type="button" className="notice-action" onClick={onRefreshStatus}>{m.refresh}</button>
    </div>}
    {hasNoTargets && <div className="notice-line notice-line-warn">
      <span>{m.noticeNoTargets}</span><button type="button" className="notice-action" onClick={onGoAgents}>{m.goAgents}</button>
    </div>}
    {loading && !summaries.length ? <PluginLoading locale={locale} /> : !summaries.length && (statusUnreadable || loadError)
      ? <div className="empty-state"><p className="empty-title">{m.emptyStatusUnknownTitle}</p><p className="empty-desc">{m.emptyStatusUnknownDesc}</p></div>
      : <>
        <div className={styles.filters}>
          <div className={styles.filterRow}>
            {choices('status', m.installState, m.all)}
            <label className={styles.search}><Icon name="search" size="sm" />
              <input type="search" className="input" aria-label={m.searchAria} placeholder={m.searchPlaceholder}
                value={query} onChange={e => setQuery(e.target.value)} />
            </label>
          </div>
          {choices('category', m.category, m.allCategories)}
          <div className={styles.filterRow}>
            <div className={styles.by}>{m.locationFilter}{choices('location', m.locationFilter, m.all)}</div>
            <div className={styles.by}>{m.sourceFilter}{choices('source', m.sourceFilter, m.allSources)}</div>
            {(query || Object.values(filters).some(Boolean)) && <button type="button" className={styles.clear} onClick={clear}>
              <Icon name="close" size="xs" />{m.clearFilter}
            </button>}
          </div>
        </div>
        {graph ? <GlobalDependencyGraph locale={locale} summaries={summaries} matches={visible}
          filtered={!!search || Object.values(filters).some(Boolean)} configurable={configurable}
          showAll={showAll} onShowAll={value => {
            if (!value && filters.status === 'new') setFilters({ ...filters, status: '' });
            setShowAll(value);
          }} onOpenDetail={onOpenDetail} /> : <>
          {categories.map(category => {
            const rows = visible.filter(s => s.category === category);
            return rows.length ? <section key={category} className={styles.group}>
              <h2>{m[category]}<small>{rows.length}</small></h2>
              <div className={styles.grid}>{rows.map(card)}</div>
            </section> : null;
          })}
          {!visible.length && <div className="empty-state"><p className="empty-title">{m.emptySearchTitle}</p>
            <p className="empty-desc">{m.emptySearchDesc}</p>
            <button type="button" className="btn btn-soft" onClick={clear}>{m.clearFilter}</button>
          </div>}
        </>}
      </>}
  </section>;
}
