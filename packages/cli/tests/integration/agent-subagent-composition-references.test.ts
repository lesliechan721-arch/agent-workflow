import path from 'node:path';

import fs from 'fs-extra';
import { expect, it } from 'vitest';

import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import {
  advisor, createConfigHelpers, createRoutingPool, createRoutingRegistry, explorer, externalCandidate, guide,
  NATIVE_CANDIDATE, orchestrate, readInstalledSkill, readMaterializedFragments, ROUTING_POOLS, stagedRoutingCatalog, workflow,
} from '../helpers/agent-subagent-composition-fixture.js';

it('isolates profile updates, protects active references and refreshes an upgraded Codex renderer', async () => {
  const { runtime, catalog, manifest, entries, names, run, invoke } = await stagedRoutingCatalog();
  const { config, set, get } = createConfigHelpers(run);
  await run(['source', 'add', 'staged', '--path', catalog, '--primary', '--no-auto-check', '--yes']);
  await run(['source', 'sync', 'staged', '--yes']);
  await run(['target', 'set', 'codex', 'claude', '--force', '--context', 'user']);
  await run(['plugin', 'install', workflow, explorer, advisor, orchestrate, '--scope', 'user', '--target', 'codex', '--yes']);
  const registry = createRoutingRegistry();
  await run(set(guide, 'subagentCommands', registry));
  const pools = [...ROUTING_POOLS, [workflow, 'adversarialReviewPool', 'frontier'] as const];
  for (const [pluginId, field] of pools) {
    await run(set(pluginId, field, createRoutingPool(field)));
  }
  await run(['plugin', 'sync', '--context', 'user', '--target', 'codex', '--yes']);
  const materializedBeforeProfiles = await readMaterializedFragments(runtime);
  for (const text of materializedBeforeProfiles) {
    expect(text).not.toContain('{{aw.fragment:');
    expect(text).not.toContain('{{aw.include');
  }

  // A profile update must reach spawn-subagent without rebuilding any fragment consumer.
  const modelProfiles = [{ id: 'fixture-model', tiers: ['strong'], minEffort: 'medium', maxEffort: 'high', strengths: 'Fixture review' }];
  await run(set(guide, 'modelProfiles', modelProfiles));
  for (const platform of ['codex', 'claude']) {
    expect(await get(guide, 'modelProfiles', platform)).toMatchObject({
      fields: [{ key: 'modelProfiles', effectiveValue: modelProfiles, sourceLayer: 'common' }],
    });
  }
  // Both profiles are enabled for reading, but only Codex has installed outputs.
  const profileApply = await run<{ apply: Pick<LifecycleData, 'nodeResults'> }>([
    ...config, 'apply', guide, '--context', 'user', '--platform', 'codex', '--yes',
  ]);
  expect(profileApply).toMatchObject({ configWrite: 'notStarted', apply: { state: 'succeeded' } });
  // Standalone apply prepares the full graph when the command snapshot changes.
  expect(profileApply.apply.nodeResults).toHaveLength(names.length);
  expect(profileApply.apply.nodeResults).toEqual(expect.arrayContaining(names.map((name) =>
    expect.objectContaining({
      pluginId: `staged/${name}`, target: 'codex', execution: name === 'agent-subagent' ? 'applied' : 'no-op',
    }))));
  const guideSkill = await readInstalledSkill(runtime, guide, 'spawn-subagent/SKILL.md');
  const guideSelection = await readInstalledSkill(runtime, guide, 'spawn-subagent/references/executor-selection.md');
  expect(guideSkill).not.toContain('### 全局模型画像');
  expect(guideSelection).toContain('| `fixture-model` | `strong` | `medium..high` | Fixture review |');
  expect(await readMaterializedFragments(runtime)).toEqual(materializedBeforeProfiles);
  const codexProfiles = [{ id: 'host-model', minEffort: 'medium' }];
  expect(await run([...set(guide, 'modelProfiles', codexProfiles, 'codex'), '--apply', '--yes'])).toMatchObject({
    configWrite: 'succeeded', apply: { state: 'succeeded', nodeResults: [{ pluginId: guide, target: 'codex', execution: 'applied' }] },
  });
  expect(await get(guide, 'modelProfiles', 'codex')).toMatchObject({
    fields: [{ storedValue: codexProfiles, effectiveValue: codexProfiles, sourceLayer: 'platform' }],
  });
  expect(await get(guide, 'modelProfiles', 'claude')).toMatchObject({
    fields: [{ effectiveValue: modelProfiles, sourceLayer: 'common' }],
  });
  const overriddenSkill = await readInstalledSkill(runtime, guide, 'spawn-subagent/SKILL.md');
  const overriddenSelection = await readInstalledSkill(runtime, guide, 'spawn-subagent/references/executor-selection.md');
  expect(overriddenSkill).not.toContain('### 全局模型画像');
  expect(overriddenSelection).toContain('| `host-model` | `>=medium` |');
  expect(overriddenSelection).not.toContain('Fixture review');
  expect(await readMaterializedFragments(runtime)).toEqual(materializedBeforeProfiles);
  const budgetApply = await run<{ apply?: { state?: string; nodeResults?: Array<{ pluginId: string }> } }>([
    ...set(guide, 'budgetProfile', 'economy', 'codex'), '--apply', '--yes',
  ]);
  expect(budgetApply.apply?.state).toBe('succeeded');
  expect(budgetApply.apply?.nodeResults?.map((node) => node.pluginId)).toEqual([guide]);
  expect(await readMaterializedFragments(runtime)).toEqual(materializedBeforeProfiles);
  // The common layer exposes the same provider for external rows, while a
  // native row has no editable targets until the platform is specified.
  const commonExternal = await run([...config, 'suggestions', advisor, 'advisorPool.candidates.0']);
  expect(commonExternal).toMatchObject({
    kind: 'object', providerPluginId: guide, status: 'ok',
    items: expect.arrayContaining([expect.objectContaining({ set: { model: 'fixture-model' } })]),
  });
  const commonNative = await run([...config, 'suggestions', advisor, 'advisorPool.candidates.1']);
  expect(commonNative).toMatchObject({ kind: 'object', status: 'not-applicable', items: [] });

  // A common native candidate cannot lock a host model, but replacing a pool
  // in a specific platform layer may lock it and keep the external member.
  const nativeOverride = { ...NATIVE_CANDIDATE, model: 'host-model', minEffort: 'low', maxEffort: 'medium' };
  const shared = { scope: 'prefer', candidates: [{ ...externalCandidate('advisorPool'), useWhen: 'Review complex source' }, NATIVE_CANDIDATE] };
  const overridden = { scope: 'strict', candidates: [nativeOverride, externalCandidate('advisorPool')] };
  const rejected = await invoke(set(advisor, 'advisorPool', overridden));
  expect(rejected.exitCode).not.toBe(0);
  expect(await get(advisor, 'advisorPool', 'codex')).toMatchObject({
    fields: [expect.objectContaining({ effectiveValue: shared, sourceLayer: 'common' })],
  });
  await run(set(advisor, 'advisorPool', overridden, 'codex'));
  expect(await get(advisor, 'advisorPool', 'codex')).toMatchObject({
    fields: [expect.objectContaining({ effectiveValue: overridden, sourceLayer: 'platform' })],
  });
  const historicalSelection = { scope: 'prefer', candidates: [{ executor: registry.at(-1)!.key }] };
  await run(set(advisor, 'advisorPool', historicalSelection, 'claude'));

  await run(['target', 'set', 'codex', '--context', 'user']);
  // Each field gets its own registry key so another active reference cannot
  // hide a missed closure edge in the base, Advisor, Explorer or Workflow.
  let remainingRegistry = registry;
  for (const [pluginId, field] of pools) {
    const key = externalCandidate(field).executor;
    const withoutKey = remainingRegistry.filter((entry) => entry.key !== key);
    const blocked = await invoke(set(guide, 'subagentCommands', withoutKey));
    expect(blocked.exitCode).not.toBe(0);
    if (pluginId === guide) {
      expect(blocked.parseJsonStdout()).toMatchObject({ diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'invalidArguments' }),
      ]) });
    } else {
      expect(blocked.stdout).toContain(key);
    }
    expect(await get(guide, 'subagentCommands', 'codex')).toMatchObject({
      fields: [expect.objectContaining({ effectiveValue: remainingRegistry })],
    });
    await run([...config, 'unset', pluginId, field, '--context', 'user']);
    if (pluginId === advisor) await run([...config, 'unset', pluginId, field, '--context', 'user', '--platform', 'codex']);
    await run(set(guide, 'subagentCommands', withoutKey));
    remainingRegistry = withoutKey;
  }
  // A saved but inactive Claude selection remains readable and cannot veto
  // the common provider registry change.
  await run(set(guide, 'subagentCommands', []));
  const historical = await get(advisor, 'advisorPool', 'claude');
  expect(historical).toMatchObject({
    fields: [expect.objectContaining({ key: 'advisorPool', storedValue: historicalSelection })],
  });

  // Upgrading agent-subagent's fragment renderer must be surfaced as outdated on
  // Codex native shared payload by read-only `plugin status`, then refreshed by `sync`.
  const fragRendererPath = path.join(catalog, 'plugins', 'agent-subagent', 'scripts', 'render-fragments.mjs');
  const marker = '<!-- codex-fragment-upgrade-marker -->';
  const origRenderer = await fs.readFile(fragRendererPath, 'utf8');
  await fs.writeFile(
    fragRendererPath,
    origRenderer.replace('fragments[item.id] = { text };', `fragments[item.id] = { text: text + "\\n\\n${marker}" };`),
  );
  const upgradedEntry = await createCatalogManifestV7Entry(
    await readPluginManifest(path.join(catalog, 'plugins', 'agent-subagent'), { mode: 'bundle' }),
    path.join(catalog, 'plugins', 'agent-subagent'),
  );
  await fs.outputJson(path.join(catalog, 'catalog-manifest.json'), {
    ...manifest,
    catalogVersion: '0.1.0-beta.99',
    entries: entries.map((entry: { name: string }) => (entry.name === 'agent-subagent' ? upgradedEntry : entry)),
  });
  await run(['source', 'sync', 'staged', '--yes']);
  const statusAfterUpgrade = await run<{
    inventory: Array<{ pluginId: string; targetResults: Array<{ target: string; own?: { alignment?: { inputMatch?: string } } }> }>;
  }>(['plugin', 'status', '--context', 'user']);
  const exploreStatus = statusAfterUpgrade.inventory
    .find((item) => item.pluginId === explorer)
    ?.targetResults.find((item) => item.target === 'codex');
  expect(exploreStatus?.own?.alignment?.inputMatch).toBe('outdated');
  await run(['plugin', 'sync', explorer, '--context', 'user', '--target', 'codex', '--yes']);
  const updatedExplorePackages = [...runtime.packageRoots].filter(([id]) => id.startsWith('agent-explore@'));
  expect(updatedExplorePackages).toHaveLength(1);
  expect(await fs.readFile(path.join(updatedExplorePackages[0]![1], 'skills', 'explore-facts', 'SKILL.md'), 'utf8')).toContain(marker);
}, 180_000);
