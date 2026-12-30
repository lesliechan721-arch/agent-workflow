import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { expect, it } from 'vitest';

import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import { isVerifiedHealthyNoopTarget } from '../../src/lifecycle/prepare-operation.js';
import { assessmentSummary, type RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { projectJointDemand } from '../../src/recovery/joint-demand.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createCodexNativeTestRuntime } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const guide = 'staged/agent-subagent';
const explorer = 'staged/agent-explore';
const advisor = 'staged/agent-advisor';
const orchestrate = 'staged/agent-orchestrate';
const workflow = 'staged/dev-workflow';

async function stagedRoutingCatalog() {
  installNativeTestDiscovery({ platforms: ['codex', 'claude'] });
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  await fs.ensureDir(path.join(cwd, '.git'));
  const runtime = await createCodexNativeTestRuntime(isolation);
  const catalog = path.join(cwd, 'shipped-catalog');
  const staged = fileURLToPath(new URL('../../plugins-dist/', import.meta.url));
  const manifest = await fs.readJson(path.join(staged, 'catalog-manifest.json'));
  const names = ['agent-subagent', 'agent-explore', 'agent-advisor', 'agent-orchestrate', 'dev-workflow', 'decision-kit', 'web-feedback', 'human-content', 'agent-content-toolkit', 'agent-skill-toolkit'];
  // Use the actual built bundles and their original integrity entries, without
  // revalidating unrelated plugins on every CLI read or mutation.
  const entries = manifest.entries.filter((entry: { name: string }) => names.includes(entry.name));
  expect(entries).toHaveLength(names.length);
  await Promise.all(names.map((name) => fs.copy(path.join(staged, 'plugins', name), path.join(catalog, 'plugins', name))));
  await fs.outputJson(path.join(catalog, 'catalog-manifest.json'), { ...manifest, entries });
  for (const relative of ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
    const marketplace = await fs.readJson(path.join(staged, relative));
    await fs.outputJson(path.join(catalog, relative), {
      ...marketplace, plugins: marketplace.plugins.filter((entry: { name: string }) => names.includes(entry.name)),
    });
  }
  const identity = `sha256:${'1'.repeat(64)}`;
  await fs.outputJson(path.join(catalog, '.aw-generated.json'), {
    schemaVersion: 1, kind: 'catalog', workspaceIdentity: identity, sourceIdentity: identity,
  });
  const invoke = (args: string[]) => runCliEntry([...args, '--json'], {
    cwd, env, interactive: false, nativeCliRunner: runtime.nativeCliRunner,
  });
  const run = async <T = unknown>(args: string[]): Promise<T> => {
    const result = await invoke(args);
    expect(result.exitCode, result.stdout || result.stderr).toBe(0);
    const receipt = result.parseJsonStdout<{ schemaVersion: number; status: string; data: T }>();
    expect(receipt).toMatchObject({ schemaVersion: 2, status: 'success' });
    return receipt.data;
  };
  return { env, cwd, runtime, catalog, manifest, entries, names, run, invoke };
}

// Test Value Gate: exercise the actual shipped dependency graph, renderer,
// same-source suggestions provider and active-platform reference protection together.
it('installs the five routing plugins without initialization, uses their shared provider, and protects active references', async () => {
  const { runtime, catalog, manifest, entries, names, run, invoke } = await stagedRoutingCatalog();
  const config = ['plugin', 'config'];
  const set = (pluginId: string, field: string, value: unknown, platform?: string) => [
    ...config, 'set', pluginId, field, '--context', 'user',
    ...(platform ? ['--platform', platform] : []), '--value-json', JSON.stringify(value),
  ];
  await run(['source', 'add', 'staged', '--path', catalog, '--primary', '--no-auto-check', '--yes']);
  await run(['source', 'sync', 'staged', '--yes']);
  await run(['target', 'set', 'codex', 'claude', '--force', '--context', 'user']);
  // Installing dev-workflow alone pulls its 6 direct dependencies without agent-orchestrate.
  const workflowClosure = [
    'dev-workflow', 'decision-kit', 'web-feedback', 'human-content',
    'agent-subagent', 'agent-content-toolkit', 'agent-skill-toolkit',
  ];
  const workflowInstall = await run<LifecycleData>([
    'plugin', 'install', workflow, '--scope', 'user', '--target', 'codex', '--yes',
  ]);
  expect(workflowInstall.remainingTargets).toEqual([]);
  expect(workflowInstall.schemaVersion).toBe(3);
  expect(workflowInstall.nodeResults).toHaveLength(workflowClosure.length);
  expect(workflowInstall.nodeResults).toEqual(expect.arrayContaining(workflowClosure.map((name) =>
    expect.objectContaining({ pluginId: `staged/${name}`, target: 'codex', scope: 'user', execution: 'applied' }))));
  expect(workflowInstall.nodeResults.map((node) => node.pluginId)).not.toContain(orchestrate);

  // Then install the optional routing peers (explorer, advisor, orchestrate) for full provider/fragment coverage.
  const peersInstall = await run<LifecycleData>([
    'plugin', 'install', explorer, advisor, orchestrate, '--scope', 'user', '--target', 'codex', '--yes',
  ]);
  expect(peersInstall.remainingTargets).toEqual([]);
  expect(peersInstall.schemaVersion).toBe(3);
  expect(peersInstall.nodeResults).toEqual(expect.arrayContaining([explorer, advisor, orchestrate].map((pluginId) =>
    expect.objectContaining({ pluginId, target: 'codex', scope: 'user', execution: 'applied' }))));
  for (const [plugin, skills] of [
    ['agent-explore', ['explore-facts']],
    ['agent-advisor', ['consult-advisor']],
    ['agent-subagent', ['spawn-subagent']],
    ['agent-orchestrate', ['orchestrate-swarm']],
    ['dev-workflow', ['dev-implement', 'dev-review', 'dev-verify']],
  ] as const) {
    const packages = [...runtime.packageRoots].filter(([id]) => id.startsWith(`${plugin}@`));
    expect(packages).toHaveLength(1);
    const [, packageRoot] = packages[0]!;
    if (plugin !== 'dev-workflow') expect((await fs.readdir(path.join(packageRoot, 'skills'))).sort()).toEqual([...skills].sort());
    for (const skill of skills) {
      const skillText = await fs.readFile(path.join(packageRoot, 'skills', skill, 'SKILL.md'), 'utf8');
      expect(skillText).not.toContain('{{aw.fragment:');
      expect(skillText).not.toContain('{{aw.include');
      if (skill === 'dev-verify') expect(skillText).toContain('前端/视觉专长');
    }
    if (plugin === 'dev-workflow') {
      const adversarial = await fs.readFile(path.join(packageRoot, 'skills', 'dev-review', 'references', 'adversarial-interrogate.md'), 'utf8');
      expect(adversarial).not.toContain('{{aw.fragment:');
      expect(adversarial).not.toContain('{{aw.include');
    }
  }
  const commandList = await run<{ packages: Array<{ selector: string; availability: string }> }>(['command', 'list']);
  expect(commandList.packages).toEqual(expect.arrayContaining([
    expect.objectContaining({ selector: guide, availability: 'ready' }),
    expect.objectContaining({ selector: 'staged/web-feedback', availability: 'ready' }),
  ]));
  expect(commandList.packages).toHaveLength(2);

  // A static override makes this a deterministic test of the actual provider
  // and its protocol, while never invoking a model or probing a real backend.
  const pools = [
    [guide, 'defaultPool', 'standard'],
    [explorer, 'explorePool', 'fast'],
    [advisor, 'advisorPool', 'frontier'],
    [orchestrate, 'swarmPool', 'standard'],
    [workflow, 'verifyPool', 'standard'],
    [workflow, 'reviewPool', 'strong'],
  ] as const;
  const registry = [...pools.map(([, field]) => field), 'adversarialReviewPool', 'historical-fixture'].map((field) => ({
    key: `external-${field.toLowerCase()}`, adapter: 'codex', routingScope: 'explicit-only',
    modelsPolicy: 'override', models: [{ id: 'fixture-model', reason: 'Review only', efforts: ['high'], defaultEffort: 'high', default: true }],
  }));
  await run(set(guide, 'subagentCommands', registry));
  const external = (field: string) => ({
    executor: `external-${field.toLowerCase()}`, model: 'fixture-model', minEffort: 'high', maxEffort: 'high',
  });
  const native = { executor: 'native' };
  const nativeOverride = { ...native, model: 'host-model', minEffort: 'low', maxEffort: 'medium' };
  const get = (pluginId: string, field: string, platform?: string) => run([
    ...config, 'get', pluginId, field, '--context', 'user', ...(platform ? ['--platform', platform] : []),
  ]);
  const channelEfforts = await run([...config, 'suggestions', guide, 'subagentCommands.0.models.0.efforts', '--platform', 'codex']);
  expect(channelEfforts).toMatchObject({
    kind: 'set', provider: 'executor-efforts', providerPluginId: guide, status: 'ok',
    items: [expect.objectContaining({ value: 'high', source: 'configured' })],
  });
  for (const [pluginId, field, hint] of pools) {
    const selected = external(field);
    const pool = {
      scope: field === 'explorePool' ? 'strict' : 'prefer',
      candidates: [{ ...selected, useWhen: 'Review complex source' }, native],
    };
    await run(set(pluginId, field, pool));
    expect(await get(pluginId, field, 'codex')).toMatchObject({
      fields: [expect.objectContaining({ key: field, effectiveValue: pool, sourceLayer: 'common' })],
    });
    // The provider can clear the whole selection, inherit both bounds, or lock both.
    const object = await run([...config, 'suggestions', pluginId, `${field}.candidates`, '--platform', 'codex', '--dep', `executor=${selected.executor}`]);
    expect(object).toMatchObject({
      kind: 'object', provider: 'executor-model-profile', providerPluginId: guide, status: 'ok',
      items: [
        { unset: ['model', 'minEffort', 'maxEffort'] },
        { set: { model: 'fixture-model' }, children: { items: [
          { unset: ['minEffort', 'maxEffort'] },
          { set: { minEffort: 'high', maxEffort: 'high' }, recommendedHints: expect.arrayContaining([hint]), recommended: true },
        ] } },
      ],
    });
    const scalar = await run([...config, 'suggestions', pluginId, `${field}.candidates.0.model`, '--platform', 'codex']);
    expect(scalar).toMatchObject({
      kind: 'scalar', provider: 'executor-models', providerPluginId: guide, status: 'ok',
      items: [expect.objectContaining({ value: 'fixture-model', source: 'configured' })],
    });
    for (const bound of ['minEffort', 'maxEffort']) {
      const effort = await run([...config, 'suggestions', pluginId, `${field}.candidates.0.${bound}`, '--platform', 'codex']);
      expect(effort).toMatchObject({
        kind: 'scalar', provider: 'executor-effort', providerPluginId: guide, status: 'ok',
        items: [{ value: 'high', source: 'configured' }],
      });
    }
  }
  // Apply each consumer once, then check the installed rows and all fragment slots.
  for (const pluginId of [guide, explorer, advisor, orchestrate, workflow]) {
    const applied = await run([...config, 'apply', pluginId, '--context', 'user', '--platform', 'codex', '--yes']);
    expect(applied).toMatchObject({ apply: { state: 'succeeded' } });
  }
  const installedFile = (pluginId: string, relative: string) => {
    const name = pluginId.split('/')[1];
    const roots = [...runtime.packageRoots].filter(([id]) => id.startsWith(`${name}@`));
    expect(roots).toHaveLength(1);
    return fs.readFile(path.join(roots[0]![1], 'skills', relative), 'utf8');
  };
  const selection = await installedFile(guide, 'spawn-subagent/references/executor-selection.md');
  expect(selection).toContain('`external-defaultpool` | `fixture-model` | `high`');
  expect(selection).toContain('Review only');
  const fragments = [
    [explorer, 'explore-facts/SKILL.md', 'explorePool', ['fast']],
    [advisor, 'consult-advisor/SKILL.md', 'advisorPool', ['frontier']],
    [orchestrate, 'orchestrate-swarm/SKILL.md', 'swarmPool', ['standard', 'strong']],
    [workflow, 'dev-verify/SKILL.md', 'verifyPool', ['standard']],
    [workflow, 'dev-review/SKILL.md', 'reviewPool', ['strong']],
    [workflow, 'dev-review/references/adversarial-interrogate.md', 'reviewPool', ['frontier']],
  ] as const;
  const readFragments = () => Promise.all(fragments.map(([pluginId, file]) => installedFile(pluginId, file)));
  const materialized = await readFragments();
  const candidatePoolBlockPattern = /通过 `spawn-subagent` [^\n]+\n\n[ \t]*\| # \| executor \| model[^\n]*\|\n[ \t]*\| ---(?: \| ---)+ \|\n(?:[ \t]*\|[^\n]+\|\n)+\n[ \t]*目标档位：`([a-z]+)`/gu;
  for (const [index, [, file, field, expectedTiers]] of fragments.entries()) {
    const text = materialized[index]!;
    expect(text, file).not.toContain('{{aw.fragment:');
    const row = `\`${external(field).executor}\` | \`fixture-model\` | \`high\``;
    const blocks = [...text.matchAll(candidatePoolBlockPattern)];
    expect(blocks.map((match) => match[1]), `${file} rendered tiers`).toEqual([...expectedTiers]);
    for (const [blockIndex, block] of blocks.entries()) {
      expect(block[0], `${file} block ${blockIndex + 1}`).toContain(row);
    }
  }
  // Setting adversarialReviewPool overrides review-adversarial while leaving review-independent on reviewPool.
  const adversarialSelected = external('adversarialReviewPool');
  const adversarialPool = {
    scope: 'prefer',
    candidates: [{ ...adversarialSelected, useWhen: 'Boundary verification' }, native],
  };
  await run(set(workflow, 'adversarialReviewPool', adversarialPool));
  expect(await run([
    ...config, 'suggestions', workflow, 'adversarialReviewPool.candidates', '--platform', 'codex', '--dep', `executor=${adversarialSelected.executor}`,
  ])).toMatchObject({
    kind: 'object', provider: 'executor-model-profile', providerPluginId: guide, status: 'ok',
    items: [
      { unset: ['model', 'minEffort', 'maxEffort'] },
      { set: { model: 'fixture-model' }, children: { items: [
        { unset: ['minEffort', 'maxEffort'] },
        { set: { minEffort: 'high', maxEffort: 'high' }, recommendedHints: expect.arrayContaining(['frontier']), recommended: true },
      ] } },
    ],
  });
  expect(await run([...config, 'apply', workflow, '--context', 'user', '--platform', 'codex', '--yes'])).toMatchObject({
    apply: { state: 'succeeded' },
  });
  const updatedReviewSkill = await installedFile(workflow, 'dev-review/SKILL.md');
  const updatedAdversarial = await installedFile(workflow, 'dev-review/references/adversarial-interrogate.md');
  expect(updatedReviewSkill).toContain(`\`${external('reviewPool').executor}\` | \`fixture-model\` | \`high\``);
  expect(updatedReviewSkill).not.toContain(adversarialSelected.executor);
  expect(updatedAdversarial).toContain(`\`${adversarialSelected.executor}\` | \`fixture-model\` | \`high\``);
  expect(updatedAdversarial).not.toContain(external('reviewPool').executor);
  expect(updatedAdversarial).toContain('目标档位：`frontier`');
  const materializedAfterAdversarial = await readFragments();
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
  const guideSkill = await installedFile(guide, 'spawn-subagent/SKILL.md');
  const guideSelection = await installedFile(guide, 'spawn-subagent/references/executor-selection.md');
  expect(guideSkill).not.toContain('### 全局模型画像');
  expect(guideSelection).toContain('| `fixture-model` | `strong` | `medium..high` | Fixture review |');
  expect(await readFragments()).toEqual(materializedAfterAdversarial);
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
  const overriddenSkill = await installedFile(guide, 'spawn-subagent/SKILL.md');
  const overriddenSelection = await installedFile(guide, 'spawn-subagent/references/executor-selection.md');
  expect(overriddenSkill).not.toContain('### 全局模型画像');
  expect(overriddenSelection).toContain('| `host-model` | `>=medium` |');
  expect(overriddenSelection).not.toContain('Fixture review');
  expect(await readFragments()).toEqual(materializedAfterAdversarial);
  const budgetApply = await run<{ apply?: { state?: string; nodeResults?: Array<{ pluginId: string }> } }>([
    ...set(guide, 'budgetProfile', 'economy', 'codex'), '--apply', '--yes',
  ]);
  expect(budgetApply.apply?.state).toBe('succeeded');
  expect(budgetApply.apply?.nodeResults?.map((node) => node.pluginId)).toEqual([guide]);
  expect(await readFragments()).toEqual(materializedAfterAdversarial);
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
  const shared = { scope: 'prefer', candidates: [{ ...external('advisorPool'), useWhen: 'Review complex source' }, native] };
  const overridden = { scope: 'strict', candidates: [nativeOverride, external('advisorPool')] };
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
  for (const [pluginId, field] of [...pools, [workflow, 'adversarialReviewPool', 'frontier'] as const]) {
    const key = external(field).executor;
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

it('keeps generic policy notices and requires preparation for omitted Skills across snapshots', async () => {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  const catalog = path.join(cwd, 'catalog');
  const invoke = (...args: string[]) => runCliEntry([...args, '--json'], { cwd, env, interactive: false });
  const run = async (...args: string[]) => {
    const result = await invoke(...args);
    expect(result.exitCode, result.stdout || result.stderr).toBe(0);
  };
  for (const [plugin, name] of [['plain', 'alpha'], ['plain', 'zulu'], ['policy', 'beta'],
    ['mixed', 'delta'], ['mixed', 'forked'], ['other', 'gamma']] as const) {
    const dir = path.join(catalog, 'plugins', plugin, 'skills', name);
    await fs.outputFile(path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Sample.\n${name === 'zulu' || name === 'forked' ? 'context: fork\n' : ''}---\nSample.\n`);
    await fs.outputFile(path.join(dir, 'README.md'), 'Sample.\n');
  }
  const publish = (version: string) => createDependencyCatalogSnapshotFixture(catalog,
    ['plain', 'policy', 'mixed', 'other'].map(name => ({ name, configureManifest(manifest) {
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
      if (name !== 'mixed') delete manifest.extensions;
      if (name === 'policy') manifest.extensions = { permissions: [{ name: 'echo', allow: ['echo hi'] }] };
      if (name === 'other') manifest.version = version;
    } })));
  const status = async (pending = false) => {
    const result = await invoke('plugin', 'status', '--context', 'user');
    const receipt = result.parseJsonStdout<{ data: { inventory: Array<{ pluginId: string; targetResults: RootTargetStatus[] }> } }>();
    const alignment = (name: string) => receipt.data.inventory.find(row => row.pluginId === 'team/' + name)!.targetResults[0]!.own!.alignment;
    expect.soft(alignment('policy').issues.map(issue => issue.code)).toContain('invocationPolicyNotApplied');
    expect.soft(alignment('policy').inputMatch).toBe('current');
    // Extensions cause static declarations to be checked even before the new generation exists.
    expect.soft(alignment('mixed').componentGaps.map(gap => gap.id)).toContain('skill:forked');
    const plain = alignment('plain');
    if (pending) {
      expect.soft(plain.issues.map(issue => issue.code)).toContain('needs-preparation');
      expect.soft(plain.inputMatch).toBe('unverifiable');
    } else {
      expect(plain.componentGaps.map(gap => gap.id)).toEqual(['skill:zulu']);
    }
    expect.soft(result.exitCode).toBe(pending ? 4 : 0);
  };
  await publish('1.0.0');
  await run('source', 'add', 'team', '--path', catalog, '--primary', '--no-auto-check', '--yes');
  await run('source', 'sync', 'team', '--yes');
  await run('target', 'set', 'generic', '--force', '--context', 'user');
  await run('plugin', 'install', 'team/plain', 'team/policy', 'team/mixed', '--scope', 'user', '--yes');
  const marker = await fs.readJson(path.join(env.HOME!, '.agents', 'skills', 'alpha', SKILL_OWNER_MARKER));
  expect.soft(marker.deployment).not.toHaveProperty('staticInputDigest');
  await status();
  await publish('1.0.1');
  await run('source', 'sync', 'team', '--yes');
  await status(true);
  await run('plugin', 'sync', '--context', 'user', '--yes');
  await status();
});

it('keeps fragment consumers current across policy upgrades and refreshes changed fragment inputs on Codex and generic', async () => {
  const { env, cwd, runtime, catalog, manifest, entries, run, invoke } = await stagedRoutingCatalog();
  const consumers = new Map([
    [explorer, 'explore-facts'], [advisor, 'consult-advisor'], [orchestrate, 'orchestrate-swarm'], [workflow, 'dev-verify'],
  ]);
  const targets = ['codex', 'generic'] as const;
  const providerRoot = path.join(catalog, 'plugins', 'agent-subagent');
  // Shipped instruction overrides omit generic. Keep one omission and exercise
  // an explicitly requested, unsupported instruction on the other consumer.
  const advisorRoot = path.join(catalog, 'plugins', 'agent-advisor');
  const advisorManifest = path.join(advisorRoot, '.agents-plugin/plugin.json');
  const requested = await fs.readJson(advisorManifest);
  delete requested.extensions.instructions[0].agentOverrides;
  await fs.writeJson(advisorManifest, requested);
  entries[entries.findIndex((entry: { name: string }) => entry.name === 'agent-advisor')] =
    await createCatalogManifestV7Entry(await readPluginManifest(advisorRoot, { mode: 'bundle' }), advisorRoot);
  await fs.writeJson(path.join(catalog, 'catalog-manifest.json'), { ...manifest, entries });
  const publish = async () => {
    const upgraded = await createCatalogManifestV7Entry(await readPluginManifest(providerRoot, { mode: 'bundle' }), providerRoot);
    await fs.outputJson(path.join(catalog, 'catalog-manifest.json'), {
      ...manifest, entries: entries.map((entry: { name: string }) => entry.name === 'agent-subagent' ? upgraded : entry),
    });
    await run(['source', 'sync', 'staged', '--yes']);
  };
  const status = async (pendingSnapshot = false) => {
    const result = await invoke(['plugin', 'status', '--context', 'user']);
    // The unrelated web-feedback command dependency needs preparation in a new generation.
    expect(result.exitCode).toBe(pendingSnapshot ? 4 : 0);
    const receipt = result.parseJsonStdout<{ status: string; data: {
      inventory: Array<{ pluginId: string; targetResults: RootTargetStatus[] }>;
    } }>();
    expect(receipt.status).toBe(pendingSnapshot ? 'partial' : 'success');
    const { inventory } = receipt.data;
    if (pendingSnapshot) {
      const generic = inventory.find((item) => item.pluginId === workflow)!.targetResults.find((row) => row.target === 'generic')!;
      expect(generic.dependencies).toContainEqual(expect.objectContaining({
        pluginId: 'staged/web-feedback', assessment: expect.objectContaining({
          alignment: expect.objectContaining({ inputMatch: 'unverifiable' }),
        }),
      }));
    }
    return [...consumers].flatMap(([pluginId, skill]) => targets.map((target) => {
      const own = inventory.find((entry) => entry.pluginId === pluginId)!.targetResults.find((row) => row.target === target)!.own!;
      const root = target === 'generic' ? path.join(env.HOME!, '.agents')
        : [...runtime.packageRoots].find(([name]) => name.startsWith(pluginId.split('/')[1] + '@'))![1];
      return { pluginId, target, own, file: path.join(root, 'skills', skill, 'SKILL.md') };
    }));
  };
  const sync = () => run<LifecycleData>(['plugin', 'sync', '--context', 'user', '--yes']);
  await run(['source', 'add', 'staged', '--path', catalog, '--primary', '--no-auto-check', '--yes']);
  await run(['source', 'sync', 'staged', '--yes']);
  await run(['target', 'set', ...targets, '--force', '--context', 'user']);
  await run(['plugin', 'install', ...consumers.keys(), '--scope', 'user', '--yes']);
  const before = await status();
  const snapshot = async (rows: typeof before) => Promise.all(rows.map(async ({ file }) => ({
    file, mtime: (await fs.stat(file)).mtimeMs, content: createHash('sha256').update(await fs.readFile(file)).digest('hex'),
  })));
  const original = await snapshot(before);
  const advisorGaps = before.find((row) => row.pluginId === advisor && row.target === 'generic')!.own.alignment.componentGaps;
  expect(advisorGaps).toContainEqual(expect.objectContaining({ kind: 'instruction' }));

  for (const dir of ['.agents-plugin', '.codex-plugin', '.claude-plugin']) {
    const manifestPath = path.join(providerRoot, dir, 'plugin.json');
    await fs.writeJson(manifestPath, { ...await fs.readJson(manifestPath), version: '1.2.3' });
  }
  await fs.appendFile(path.join(providerRoot, 'commands/scripts/introspection/model-policy.mjs'), '\n// policy revision\n');
  await publish();
  const after = await status(true);
  for (const [index, { pluginId, target, own }] of after.entries()) {
    const label = `${pluginId} @ ${target}`;
    expect.soft(own.alignment.inputMatch, label).toBe('current');
    expect.soft(assessmentSummary(own), label).toBe('ready');
    expect.soft(own.alignment.componentGaps, label).toEqual(before[index]!.own.alignment.componentGaps);
    expect.soft(own.alignment.issues.map(({ code }) => code), label).not.toContain('needs-preparation');
  }
  // Inspect the individual candidate before the shared-marketplace sibling guard runs.
  const options = { cwd, env, cliVersion: '1.0.0', context: 'user' as const, nativeCliRunner: runtime.nativeCliRunner };
  const observedStatus = await readRecoveryStatus(options);
  const demand = projectJointDemand(observedStatus.boundGraph!);
  const context = {
    command: 'sync' as const, options, observedStatus, demand, activationOnlyTargets: [], providerChecks: [],
  };
  const placement = (id: string) => demand.placements.find((item) => item.pluginId === id && item.target === 'codex')!;
  expect.soft(isVerifiedHealthyNoopTarget(placement('staged/decision-kit'), context)).toBe(true);
  expect(isVerifiedHealthyNoopTarget(placement(guide), context)).toBe(false);

  const missing = path.join(env.HOME!, '.agents', 'skills', 'dev-review');
  const held = path.join(cwd, 'held-review');
  await fs.move(missing, held);
  const damaged = (await readRecoveryStatus(options)).scopedObservations!.find((row) =>
    row.pluginId === workflow && row.agent === 'generic')!;
  expect(damaged.reasons?.map(({ code }) => code)).toContain('componentOutputMissing');
  expect(damaged.blockers.map(({ code }) => code)).toContain('needs-preparation');
  await fs.move(held, missing);

  runtime.nativeCliRunner.mockClear();
  const settled = await sync();
  for (const { pluginId, target } of after) {
    expect.soft(settled.nodeResults.find((node) => node.pluginId === pluginId && node.target === target)?.execution,
      `${pluginId} @ ${target}`).toBe('no-op');
  }
  const registered = runtime.nativeCliRunner.mock.calls.flatMap(([{ args }]) =>
    args.includes('add') ? args.slice(args.indexOf('add') + 1) : []);
  expect.soft(registered.filter((id) => consumers.has('staged/' + id.split('@')[0]))).toEqual([]);
  expect.soft(await snapshot(after)).toEqual(original);

  const marker = '<!-- fragment-closure-v2 -->';
  const renderer = path.join(providerRoot, 'scripts/render-fragments.mjs');
  const script = await fs.readFile(renderer, 'utf8');
  await fs.writeFile(renderer, script.replace('fragments[item.id] = { text };',
    `fragments[item.id] = { text: text + "\\n\\n${marker}" };`));
  await publish();
  for (const { pluginId, target, own } of await status(true)) {
    expect(own.alignment.inputMatch, `${pluginId} @ ${target}`).toBe('outdated');
  }
  await sync();
  for (const { file, own } of await status()) {
    expect(await fs.readFile(file, 'utf8')).toContain(marker);
    expect(own.alignment.inputMatch).toBe('current');
  }
}, 180_000);
