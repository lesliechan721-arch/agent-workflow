import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon, type IconName } from '../../components/Icons.tsx';
import { humanizeDiagnostic } from '../../i18n/humanizeEffects.ts';
import { getMessages } from '../../i18n/messages.ts';
import type { UiLocale } from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { DisclosureSection } from '../lifecycle/OperationDisclosure.js';
import { abnormal, dependencyCurve, dependencyGraph, dependencyGraphLayout, type GraphNode } from './dependencyGraphLayout.ts';
import type { PluginDestination } from './PluginsGridView.tsx';
import styles from './GlobalDependencyGraph.module.css';

interface Props {
  locale: UiLocale;
  summaries: readonly PluginSummaryView[];
  matches: readonly PluginSummaryView[];
  filtered: boolean;
  showAll: boolean;
  onShowAll: (value: boolean) => void;
  onOpenDetail: (summary: PluginSummaryView, destination: PluginDestination) => void;
}

function locationOf(s: PluginSummaryView) {
  if (!s.installedAny) return 'none';
  const global = s.installedInUser || s.targetResults.some(row => row.physicalScope === 'user');
  const project = s.installedInProject || s.targetResults.some(row => row.physicalScope === 'project');
  return global && project ? 'both' : global ? 'global' : project ? 'project' : 'none';
}

function indirect(s: PluginSummaryView) {
  return s.installedAny && !s.installedInUser && !s.installedInProject;
}

function reasonFor(node: GraphNode, locale: UiLocale) {
  const m = getMessages(locale);
  const { summary: s } = node;
  if (node.health === 'unknown') return m.noticeStatusUnknown;
  if (s.cleanup) return s.cleanup === 'retired-from-source' ? m.retired : m.orphaned;
  if (s.residual) return m.retainedConfig;
  if (node.health === 'damaged') return m.damagedReason;
  if (node.health !== 'blocked' && node.health !== 'dependency-affected') return;
  const code = s.blockerCodes[0] ?? s.targetResults.find(t => t.blockerCodes.length)?.blockerCodes[0];
  if (code) return humanizeDiagnostic({ code }, locale).description;
  if (node.health === 'dependency-affected') return;
  if (s.worstSummary === 'not-installed' || s.commandEntry?.state === 'uninstalled') return m.missingReason;
  if (s.worstSummary === 'unconfirmed') return m.stateUnconfirmed;
  return m.targetStatusBlockedGeneric;
}

export function GlobalDependencyGraph({
  locale, summaries, matches, filtered, showAll, onShowAll, onOpenDetail,
}: Props) {
  const m = getMessages(locale);
  const [onlyMatching, setOnlyMatching] = useState(false);
  const [selected, setSelected] = useState<string>();
  const canvas = useRef<HTMLDivElement>(null);
  const nodes = useMemo(() => dependencyGraph(summaries), [summaries]);
  const hits = new Set(matches);
  const visible = new Set([...nodes.values()].filter(({ summary }) =>
    (showAll || summary.installedAny) && (!onlyMatching || hits.has(summary))));
  const layers = dependencyGraphLayout([...visible]);
  const edges = layers.flatMap(layer => layer.flatMap(from =>
    [...from.consumers].filter(to => visible.has(to)).map(to => ({ from, to }))));
  const active = selected && nodes.get(selected);
  const current = active && visible.has(active) ? active : undefined;

  // Measure actual wrapped labels and translated text, including after the panel opens.
  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root) return;
    const elements = [...root.querySelectorAll<HTMLElement>('[data-node]')];
    const paths = root.querySelectorAll('svg > path[data-edge]');
    function draw() {
      if (!root) return;
      const bounds = root.getBoundingClientRect();
      const boxes = new Map(elements.map(el => [el.dataset.node, el.getBoundingClientRect()]));
      const indices = new Map<GraphNode, number>();
      const columns = layers.map((layer, index) => layer.map(node => {
        indices.set(node, index);
        return boxes.get(node.id)!;
      }));
      edges.forEach(({ from, to }, i) => {
        const between = columns.slice(indices.get(from)! + 1, indices.get(to));
        paths[i].setAttribute('d', dependencyCurve(boxes.get(from.id)!, boxes.get(to.id)!, bounds, between));
      });
    }
    draw();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(draw);
    for (const el of [root, ...elements]) observer.observe(el);
    return () => observer.disconnect();
  }, [edges]);
  useLayoutEffect(() => {
    if (current) canvas.current?.querySelector<HTMLElement>('[aria-current]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [current]);

  const states: Record<GraphNode['health'], [IconName, string]> = {
    ready: ['check', m.graphHealthy], 'update-available': ['refresh', m.pendingUpdate],
    'dependency-update-needed': ['branch', m.dependencyUpdate],
    damaged: ['warning', m.graphDamaged], blocked: ['lock', m.stateBlocked],
    'dependency-affected': ['branch', m.graphAffected], 'not-installed': ['plus', m.stateNotInstalled],
    unknown: ['warning', m.stateStatusUnknown],
  };
  function metadata(node: GraphNode) {
    const { summary: s } = node;
    const place = locationOf(s);
    const [icon, label] = states[node.health];
    const installed = s.commandEntry?.installedVersion ?? s.targetResults.find(t => t.installedVersion)?.installedVersion;
    const version = s.hasDependencyUpdate && installed ? installed : s.item.version || installed;
    return <>
      <span className={styles.badges}>
        {place !== 'none' && <span className={styles.place}>
          {place !== 'project' && <Icon name="globe" size="xs" />}
          {place !== 'global' && <Icon name="folder" size="xs" />}
          {place === 'both' ? m.graphBoth : place === 'global' ? m.scopeUser : m.scopeProject}
        </span>}
        <span className={styles.health}><Icon name={icon} size="sm" />{label}</span>
        {s.hasOwnUpdate && node.health !== 'update-available' && <span>{m.pendingUpdate}</span>}
        {s.hasDependencyUpdate && node.health !== 'dependency-update-needed' && <span>{m.dependencyUpdate}</span>}
      </span>
      <span className={styles.version}>{s.item.sourceId === 'official' ? m.officialSource : s.item.sourceId} · {' '}
        {s.hasOwnUpdate && installed && installed !== version && 'v' + installed + ' → '}
        {version ? 'v' + version : m.unknownVersion}
      </span>
    </>;
  }
  function preview(node: GraphNode) {
    const { summary: s } = node;
    const reason = reasonFor(node, locale);
    const causes = [...node.dependencies].filter(abnormal).map(dep => dep.summary.displayName);
    const actionable = !s.cleanup && s.visualState !== 'unknown';
    const dependencies = [...node.dependencies];
    const pending = new Set(dependencies.filter(dep => s.hasDependencyUpdate && dep.summary.hasOwnUpdate));
    function link(next: GraphNode) {
      return <button key={next.id} type="button" className={styles.link} onClick={() => {
        if (!next.summary.installedAny) onShowAll(true);
        if (!hits.has(next.summary)) setOnlyMatching(false);
        setSelected(next.id);
      }}>{next.summary.displayName}<Icon name="chevronRight" size="xs" /></button>;
    }
    function links(title: string, neighbors: GraphNode[]) {
      return neighbors.length ? <div><h3>{title}</h3>{neighbors.map(link)}</div> : null;
    }
    return <aside aria-label={s.displayName} className={styles.preview} data-state={node.health} data-location={locationOf(s)}>
      <header>
        <h2>{s.displayName}</h2>
        <button type="button" aria-label={m.close} className="icon-btn" onClick={() => {
          canvas.current?.querySelector<HTMLElement>('[aria-current]')?.focus();
          setSelected(undefined);
        }}><Icon name="close" size="sm" /></button>
      </header>
      <p>{s.shortDescription}</p>
      {metadata(node)}
      {indirect(s) && <p>{m.graphAutomatic}</p>}
      {reason && <p className={styles.issue}>{reason}</p>}
      {s.installedAny && !!causes.length && <p className={styles.issue}>{m.graphCause.replace('{plugins}', causes.join(locale === 'en' ? ', ' : '、'))}</p>}
      <DisclosureSection key={node.id} title={m.pendingDependencies} count={pending.size}>
        {[...pending].map(link)}
      </DisclosureSection>
      {links(m.dependsOn, dependencies.filter(dep => !pending.has(dep)))}
      {links(m.graphConsumers, [...node.consumers])}
      {!node.dependencies.size && !node.consumers.size && <p>{m.noRelations}</p>}
      <div className={styles.actions}>
        <button type="button" className="btn btn-soft" onClick={() => onOpenDetail(s, 'overview')}>{m.graphDetails}</button>
        {actionable && s.installedAny && s.inCatalog && s.item.configurable === true &&
          <button type="button" className="btn btn-accent-soft" onClick={() => onOpenDetail(s, 'configure')}>{m.actionConfigure}</button>}
        {actionable && s.installedAny && <button type="button" className="btn btn-primary"
          onClick={() => onOpenDetail(s, 'sync')}>{abnormal(node) ? m.graphRepair : m.actionSync}</button>}
        {actionable && !s.installedAny && s.inCatalog && <button type="button" className="btn btn-primary"
          onClick={() => onOpenDetail(s, 'install')}>{m.actionInstall}</button>}
      </div>
    </aside>;
  }
  function toggle(label: string, value: boolean, change: (value: boolean) => void) {
    return <label>
      <button type="button" role="switch" className="switch-btn" aria-checked={value} onClick={() => change(!value)}>
        <span className="switch-track"><span className="switch-thumb" /></span>
      </button>{label}
    </label>;
  }

  return <>
    <div className={styles.tools}>
      {toggle(m.graphShowAll, showAll, onShowAll)}
      {toggle(m.graphOnlyMatching, onlyMatching, setOnlyMatching)}
      <div className={styles.legend}>
        <span>{m.graphIndependent}</span><span>{m.graphAutomatic}</span><span>{m.graphPropagation}</span>
      </div>
    </div>
    {!matches.some(s => showAll || s.installedAny) && <p role="status" className="notice-line notice-line-warn">
      {showAll ? m.emptySearchTitle : m.graphEmpty}
    </p>}
    {!!layers.length && <div className={styles.body}>
      <section className={styles.viewport} aria-label={m.graphView}>
        <div ref={canvas} className={styles.canvas}>
          <svg aria-hidden="true">
            {edges.map(({ from, to }) => {
              const hit = filtered && (hits.has(from.summary) || hits.has(to.summary));
              const danger = abnormal(from) && to.summary.installedAny;
              return <path data-edge="" key={from.id + ':' + to.id} data-match={filtered ? hit : undefined}
                stroke={danger ? 'var(--danger)' : hit ? 'var(--accent)' : 'var(--muted)'}
                strokeWidth={hit ? 3 : danger ? 2.5 : 1.5} opacity={filtered && !hit ? .38 : 1} />;
            })}
          </svg>
          {layers.map((layer, index) => <div className={styles.layer} key={index}>
            {layer.map(node => {
              const { summary: s } = node;
              return <button key={node.id} type="button" className={styles.node} data-node={node.id}
                data-state={node.health} data-location={locationOf(s)}
                data-indirect={indirect(s)}
                aria-current={current === node || undefined} onClick={() => setSelected(node.id)}
                data-match={filtered ? hits.has(s) : undefined}>
                <strong>{s.displayName}</strong>
                {metadata(node)}
              </button>;
            })}
          </div>)}
        </div>
      </section>
      {current && preview(current)}
    </div>}
  </>;
}
