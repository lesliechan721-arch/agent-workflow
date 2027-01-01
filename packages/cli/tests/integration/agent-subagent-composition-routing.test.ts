import path from 'node:path';

import fs from 'fs-extra';
import { expect, it } from 'vitest';

import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import type { RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import {
  advisor, createConfigHelpers, createRoutingPool, createRoutingRegistry, explorer, externalCandidate, guide,
  orchestrate, readInstalledSkill, readMaterializedFragments, ROUTING_FRAGMENTS, ROUTING_POOLS, stagedRoutingCatalog, workflow,
} from '../helpers/agent-subagent-composition-fixture.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

it('installs the five routing plugins without initialization and renders pools from their shared provider', async () => {
  const { runtime, catalog, run } = await stagedRoutingCatalog();
  const { config, set, get } = createConfigHelpers(run);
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

  await run(set(guide, 'subagentCommands', createRoutingRegistry()));
  const channelEfforts = await run([...config, 'suggestions', guide, 'subagentCommands.0.models.0.efforts', '--platform', 'codex']);
  expect(channelEfforts).toMatchObject({
    kind: 'set', provider: 'executor-efforts', providerPluginId: guide, status: 'ok',
    items: [expect.objectContaining({ value: 'high', source: 'configured' })],
  });
  for (const [pluginId, field, hint] of ROUTING_POOLS) {
    const selected = externalCandidate(field);
    const pool = createRoutingPool(field);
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
  const selection = await readInstalledSkill(runtime, guide, 'spawn-subagent/references/executor-selection.md');
  expect(selection).toContain('`external-defaultpool` | `fixture-model` | `high`');
  expect(selection).toContain('Review only');
  const materialized = await readMaterializedFragments(runtime);
  const candidatePoolBlockPattern = /通过 `spawn-subagent` [^\n]+\n\n[ \t]*\| # \| executor \| model[^\n]*\|\n[ \t]*\| ---(?: \| ---)+ \|\n(?:[ \t]*\|[^\n]+\|\n)+\n[ \t]*目标档位：`([a-z]+)`/gu;
  for (const [index, [, file, field, expectedTiers]] of ROUTING_FRAGMENTS.entries()) {
    const text = materialized[index]!;
    expect(text, file).not.toContain('{{aw.fragment:');
    const row = `\`${externalCandidate(field).executor}\` | \`fixture-model\` | \`high\``;
    const blocks = [...text.matchAll(candidatePoolBlockPattern)];
    expect(blocks.map((match) => match[1]), `${file} rendered tiers`).toEqual([...expectedTiers]);
    for (const [blockIndex, block] of blocks.entries()) {
      expect(block[0], `${file} block ${blockIndex + 1}`).toContain(row);
    }
  }
  // Setting adversarialReviewPool overrides review-adversarial while leaving review-independent on reviewPool.
  const adversarialSelected = externalCandidate('adversarialReviewPool');
  await run(set(workflow, 'adversarialReviewPool', createRoutingPool('adversarialReviewPool')));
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
  const updatedReviewSkill = await readInstalledSkill(runtime, workflow, 'dev-review/SKILL.md');
  const updatedAdversarial = await readInstalledSkill(runtime, workflow, 'dev-review/references/adversarial-interrogate.md');
  expect(updatedReviewSkill).toContain(`\`${externalCandidate('reviewPool').executor}\` | \`fixture-model\` | \`high\``);
  expect(updatedReviewSkill).not.toContain(adversarialSelected.executor);
  expect(updatedAdversarial).toContain(`\`${adversarialSelected.executor}\` | \`fixture-model\` | \`high\``);
  expect(updatedAdversarial).not.toContain(externalCandidate('reviewPool').executor);
  expect(updatedAdversarial).toContain('目标档位：`frontier`');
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
