import { useLayoutEffect, useRef } from 'react';
import { getMessages } from '../../i18n/messages.ts';
import type { UiLocale } from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { pluginLabel } from './PluginsGridView.tsx';
import styles from './PluginWorkspacePage.module.css';

interface GraphProps {
  summary: PluginSummaryView;
  summaries: readonly PluginSummaryView[];
  locale: UiLocale;
  onOpen: (entry: PluginSummaryView) => void;
}

export function DependencyGraph({ summary, summaries, locale, onOpen }: GraphProps) {
  const m = getMessages(locale);
  const box = useRef<HTMLDivElement>(null);
  const byId = new Map(summaries.map(s => [s.item.pluginId, s]));
  const up = [...new Set([...summaries.filter(s => s.item.dependencies?.includes(summary.item.pluginId))
    .map(s => s.item.pluginId), ...summary.requiredBy])];
  const down = summary.item.dependencies ?? [];

  useLayoutEffect(() => {
    const root = box.current;
    if (!root) return;
    const center = root.querySelector<HTMLElement>('[aria-current]')!;
    const neighbors = root.querySelectorAll<HTMLElement>('[data-side]');
    function draw() {
      if (!root) return;
      const vertical = getComputedStyle(root).flexDirection === 'column';
      const bounds = root.getBoundingClientRect();
      function edge(node: HTMLElement, end: boolean) {
        const r = node.getBoundingClientRect();
        return vertical ? [(end ? r.bottom : r.top) - bounds.top, r.left - bounds.left + r.width / 2]
          : [(end ? r.right : r.left) - bounds.left, r.top - bounds.top + r.height / 2];
      }
      const point = (x: number, y: number) => vertical ? [y, x] : [x, y];
      const paths = root.querySelectorAll('svg path');
      const labels = root.querySelectorAll('svg text');
      neighbors.forEach((node, i) => {
        const before = node.dataset.side === 'up';
        const [x, y] = edge(before ? node : center, true);
        const [right, z] = edge(before ? center : node, false);
        const mid = (x + right) / 2;
        if (i === 0 || i === up.length) {
          const multiple = (before ? up : down).length > 1;
          const [left, top] = point(mid, (before ? z : y) + (multiple ? 0 : vertical ? 26 : -11));
          const label = labels[i === 0 ? 0 : 1];
          label.setAttribute('x', String(left));
          label.setAttribute('y', String(top));
        }
        const end = right - 3;
        paths[i].setAttribute('d', 'M' + point(x, y) + ' C' + point(mid, y) + ' ' + point(mid, z) + ' ' + point(end, z)
          + ' M' + point(end - 5, z - 4) + ' L' + point(end, z) + ' ' + point(end - 5, z + 4));
      });
    }
    draw();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(draw);
    for (const el of [root, center, ...neighbors]) observer.observe(el);
    return () => observer.disconnect();
  }, [summary, summaries, locale]);

  function node(id: string, side?: 'up' | 'down') {
    const entry = side ? byId.get(id) : summary;
    const label = entry ? pluginLabel(entry, locale) : m.unlisted;
    const contents = <>
      <strong>{entry?.displayName ?? id}</strong>
      <span className={styles.nodeMeta}>
        <span className={styles.flag} data-tone={entry?.visualState}>{label}</span>
        {entry?.item.version ? 'v' + entry.item.version : m.unknownVersion}
      </span>
    </>;
    return side ? <button type="button" className={styles.node} key={id} data-side={side}
      disabled={!entry?.inCatalog} onClick={() => entry && onOpen(entry)}>{contents}</button>
      : <div className={styles.node} aria-current="page">{contents}</div>;
  }

  return <section className={styles.relations} aria-label={m.relations}>
    <h2>{m.relations}</h2>
    {!up.length && !down.length ? <span className={styles.meta}>{m.noRelations}</span> :
      <div className={styles.network} ref={box}>
        <svg aria-hidden="true">
          {[...up, ...down].map((_, i) => <path key={i} />)}
          {[up, down].map((side, i) => side.length > 0 &&
            <text key={i} textAnchor="middle" dominantBaseline="middle">{m.dependsOn}</text>)}
        </svg>
        {!!up.length && <div className={styles.branch}>{up.map(id => node(id, 'up'))}</div>}
        {node(summary.item.pluginId)}
        {!!down.length && <div className={styles.branch}>{down.map(id => node(id, 'down'))}</div>}
      </div>}
  </section>;
}
