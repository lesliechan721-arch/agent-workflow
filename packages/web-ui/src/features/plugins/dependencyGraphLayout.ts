import type { PluginSummaryView } from '../../utils/pluginStatus.ts';

type Health = 'ready' | 'update-available' | 'dependency-update-needed' | 'damaged' | 'blocked'
  | 'dependency-affected' | 'not-installed' | 'unknown';

export interface GraphNode {
  id: string;
  summary: PluginSummaryView;
  dependencies: Set<GraphNode>;
  consumers: Set<GraphNode>;
  health: Health;
}

function health(summary: PluginSummaryView): Health {
  if (summary.visualState === 'unknown') return 'unknown';
  if (!summary.installedAny && !summary.cleanup) return 'not-installed';
  if (summary.worstSummary === 'damaged' || summary.commandEntry?.state === 'damaged') return 'damaged';
  if (summary.visualState === 'attention') return 'blocked';
  if (summary.hasOwnUpdate) return 'update-available';
  return summary.hasDependencyUpdate ? 'dependency-update-needed' : 'ready';
}

export function abnormal(node: GraphNode): boolean {
  return node.health === 'damaged' || node.health === 'blocked' || node.health === 'dependency-affected';
}

// Resolve relationships and damage before filtering so cropping never hides a cause.
export function dependencyGraph(summaries: readonly PluginSummaryView[]): Map<string, GraphNode> {
  const nodes = new Map<string, GraphNode>();
  for (const summary of summaries) {
    const id = summary.item.pluginId;
    nodes.set(id, { id, summary, health: health(summary), dependencies: new Set(), consumers: new Set() });
  }
  function connect(provider: string, consumer: string) {
    const from = nodes.get(provider);
    const to = nodes.get(consumer);
    if (!from || !to || from === to) return;
    from.consumers.add(to);
    to.dependencies.add(from);
  }
  for (const { id, summary } of nodes.values()) {
    for (const dep of summary.item.dependencies ?? []) connect(dep, id);
    for (const row of summary.targetResults) {
      for (const dep of row.dependencies ?? []) {
        const path = dep.viaPath;
        if (path.length < 2) connect(dep.pluginId, id);
        for (let i = 1; i < path.length; i++) connect(path[i], path[i - 1]);
      }
    }
  }
  // requiredBy lists owning roots, including transitive consumers. Avoid shortcuts.
  for (const node of nodes.values()) {
    if (!node.consumers.size) for (const root of node.summary.requiredBy) connect(node.id, root);
  }
  const queue = [...nodes.values()].filter(abnormal);
  for (const provider of queue) {
    for (const consumer of provider.consumers) {
      if (!consumer.summary.installedAny || consumer.health === 'dependency-affected') continue;
      // A root target's summary can already include a transitive provider failure.
      // Keep standalone blockers and damage visible when there is no such evidence.
      const aggregate = consumer.summary.targetResults.some(row =>
        row.dependencies?.some(dep => dep.viaPath.includes(provider.id)) && row.summary === consumer.summary.worstSummary);
      if (abnormal(consumer) && !aggregate) continue;
      if (!abnormal(consumer)) queue.push(consumer);
      consumer.health = 'dependency-affected';
    }
  }
  return nodes;
}

export function dependencyGraphLayout(nodes: readonly GraphNode[]): GraphNode[][] {
  const visible = new Set(nodes);
  const pending = new Map([...nodes].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(node => [node, [...node.dependencies].filter(dep => visible.has(dep)).length]));
  const layers: GraphNode[][] = [];
  while (pending.size) {
    const layer = [...pending.keys()].filter(node => !pending.get(node));
    // Break a malformed cycle deterministically, retaining its back edge for display.
    if (!layer.length) layer.push(pending.keys().next().value!);
    layers.push(layer);
    for (const node of layer) {
      pending.delete(node);
      for (const next of node.consumers) {
        if (pending.has(next)) pending.set(next, pending.get(next)! - 1);
      }
    }
  }

  // Barycenter sweeps: order each layer by average neighbor position in the
  // preceding layers. Stable ties retain the previous sweep's ordering.
  function sweep(columns: GraphNode[][], direction: 'dependencies' | 'consumers') {
    const positions = new Map<GraphNode, number>();
    for (const column of columns) {
      const centers = new Map<GraphNode, number>();
      column.forEach((node, index) => {
        let total = 0;
        let count = 0;
        for (const neighbor of node[direction]) {
          const position = positions.get(neighbor);
          if (position !== undefined) { total += position; count++; }
        }
        centers.set(node, count ? total / count : (index + .5) / column.length);
      });
      column.sort((a, b) => centers.get(a)! - centers.get(b)!);
      column.forEach((node, index) => positions.set(node, (index + .5) / column.length));
    }
  }
  sweep(layers, 'dependencies');
  sweep([...layers].reverse(), 'consumers');
  return layers;
}

export function dependencyCurve(start: DOMRect, end: DOMRect, canvas: DOMRect, between: DOMRect[][]): string {
  let x = start.right - canvas.left;
  let y = start.top + start.height / 2 - canvas.top;
  let path = `M${x},${y}`;
  function bendTo(u: number, v: number) {
    const bend = Math.max(12, (u - x) / 2);
    path += ` C${x + bend},${y} ${u - bend},${v} ${u},${v}`;
    x = u;
    y = v;
  }
  // Cross intervening columns in the nearest clear horizontal lane.
  for (const column of between) {
    const first = column[0];
    const gaps = column.map((box, i) => i ? (column[i - 1].bottom + box.top) / 2 : first.top - 9);
    gaps.push(column[column.length - 1].bottom + 9);
    const target = y + canvas.top;
    const gap = gaps.reduce((a, b) => Math.abs(a - target) < Math.abs(b - target) ? a : b);
    bendTo(first.left - canvas.left, gap - canvas.top);
    x = first.right - canvas.left;
    path += ` L${x},${y}`;
  }
  bendTo(end.left - canvas.left - 3, end.top + end.height / 2 - canvas.top);
  return path + ` M${x - 5},${y - 4} L${x},${y} ${x - 5},${y + 4}`;
}
