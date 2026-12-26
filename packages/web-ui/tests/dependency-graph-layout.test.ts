import { expect, it } from 'vitest';
import { dependencyGraph, dependencyGraphLayout, dependencyCurve } from '../src/features/plugins/dependencyGraphLayout.ts';
import { buildPluginSummaries } from '../src/utils/pluginStatus.ts';

it('keeps an aggregated root failure distinct from a damaged dependency, even after cropping', () => {
  const ids = ['team/app', 'team/middle', 'team/library'];
  const [app, middle, library] = ids;
  const summaries = buildPluginSummaries(ids.map(pluginId => ({ pluginId, sourceId: 'team', name: pluginId.slice(5), version: '2' })), {
    requirements: { state: 'valid', declarations: [{ scope: 'user', state: 'valid', roots: [app] }] },
    inventory: [{ pluginId: app, sourceId: 'team', sourceState: 'ready', blockerCodes: [], targetResults: [{
      pluginId: app, target: 'codex', requirementScope: 'user', summary: 'damaged', blockerCodes: [],
      dependencies: [{ kind: 'bound', providerScope: 'user', pluginId: library, viaPath: ids, assessment: {} }],
    }] }],
    dependencyInstallations: [middle, library].map(pluginId => ({
      pluginId, requiredBy: [app], targetResults: [{ target: 'codex', physicalScope: 'user',
        summary: pluginId === middle ? 'ready' : 'damaged', expectedVersion: '2', installedVersion: '2', blockerCodes: [], deliveryPath: null }],
    })),
  }, 'user');
  const graph = dependencyGraph(summaries);
  const layers = dependencyGraphLayout([...graph.values()].reverse());
  expect(layers.map(layer => layer.map(n => n.id))).toEqual([[library], [middle], [app]]);
  expect([...graph.get(app)!.dependencies].map(n => n.id)).toEqual([middle]);
  expect(dependencyGraphLayout([graph.get(app)!])[0][0].health).toBe('dependency-affected');
});

it('routes a long edge through the gap between intervening nodes', () => {
  const start = new DOMRect(0, 10, 100, 100);
  const end = new DOMRect(300, 10, 100, 100);
  const column = [new DOMRect(150, 0, 100, 100), new DOMRect(150, 120, 100, 100)];
  const path = dependencyCurve(start, end, new DOMRect(0, 0, 400, 220), [column]);
  expect(path).toContain('150,110');
  expect(path).toContain('250,110');
});
