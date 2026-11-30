import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { expect, it } from 'vitest';

import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createCodexNativeTestRuntime } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const guide = 'staged/agent-subagent';
const explorer = 'staged/agent-explore';
const advisor = 'staged/agent-advisor';
const workflow = 'staged/dev-workflow';

// Test Value Gate: exercise the actual shipped dependency graph, renderer,
// same-source suggestions provider and active-platform reference protection together.
it('installs the four routing plugins without initialization, uses their shared provider, and protects active references', async () => {
  installNativeTestDiscovery({ platforms: ['codex', 'claude'] });
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  await fs.ensureDir(path.join(cwd, '.git'));
  const runtime = await createCodexNativeTestRuntime(isolation);
  const catalog = path.join(cwd, 'shipped-catalog');
  const staged = fileURLToPath(new URL('../../plugins-dist/', import.meta.url));
  const manifest = await fs.readJson(path.join(staged, 'catalog-manifest.json'));
  const names = ['agent-subagent', 'agent-explore', 'agent-advisor', 'dev-workflow', 'decision-kit', 'human-content'];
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
  const config = ['plugin', 'config'];
  const set = (pluginId: string, field: string, value: unknown, platform?: string) => [
    ...config, 'set', pluginId, field, '--context', 'user',
    ...(platform ? ['--platform', platform] : []), '--value-json', JSON.stringify(value),
  ];
  await run(['source', 'add', 'staged', '--path', catalog, '--primary', '--no-auto-check', '--yes']);
  await run(['source', 'sync', 'staged', '--yes']);
  await run(['target', 'set', 'codex', 'claude', '--force', '--context', 'user']);
  // All four routing plugins install from empty stores, including the real
  // Workflow dependency closure. No required routing configuration is seeded.
  const installation = await run<LifecycleData>([
    'plugin', 'install', guide, explorer, advisor, workflow, '--scope', 'user', '--target', 'codex', '--yes',
  ]);
  expect(installation.remainingTargets).toEqual([]);
  expect(installation.targetResults).toEqual(expect.arrayContaining(names.map((name) =>
    expect.objectContaining({ pluginId: `staged/${name}`, target: 'codex', scope: 'user', execution: 'applied' }))));
  expect(installation.targetResults).toHaveLength(names.length);
  for (const [plugin, skills] of [
    ['agent-explore', ['explore-facts']],
    ['agent-advisor', ['consult-advisor']],
    ['agent-subagent', ['spawn-subagent']],
    ['dev-workflow', ['dev-arena', 'dev-review']],
  ] as const) {
    const packages = [...runtime.packageRoots].filter(([id]) => id.startsWith(`${plugin}@`));
    expect(packages).toHaveLength(1);
    const [, packageRoot] = packages[0]!;
    if (plugin !== 'dev-workflow') expect(await fs.readdir(path.join(packageRoot, 'skills'))).toEqual(skills);
    for (const skill of skills) expect(await fs.pathExists(path.join(packageRoot, 'skills', skill, 'SKILL.md'))).toBe(true);
  }
  const commandList = await run<{ packages: Array<{ selector: string; availability: string }> }>(['command', 'list']);
  expect(commandList.packages).toEqual([expect.objectContaining({ selector: guide, availability: 'ready' })]);

  // A static override makes this a deterministic test of the actual provider
  // and its protocol, while never invoking a model or probing a real backend.
  const pools = [
    [guide, 'defaultCandidates', 'balanced'],
    [guide, 'routingRules', 'balanced'],
    [explorer, 'exploreCandidates', 'fast'],
    [advisor, 'advisorCandidates', 'strong'],
    [workflow, 'arenaCandidates', 'strong'],
    [workflow, 'arenaJudgeCandidates', 'deep'],
    [workflow, 'reviewCandidates', 'strong'],
  ] as const;
  const registry = [...pools.map(([, field]) => field), 'historical-fixture'].map((field) => ({
    key: `external-${field.toLowerCase()}`, adapter: 'codex', routingScope: 'explicit-only',
    modelsPolicy: 'override', models: [{ id: 'fixture-model', efforts: ['high'], defaultEffort: 'high', default: true }],
  }));
  await run(set(guide, 'subagentCommands', registry));
  const external = (field: string) => ({
    executor: `external-${field.toLowerCase()}`, model: 'fixture-model', reasoningEffort: 'high',
  });
  const native = { executor: 'native' };
  const nativeOverride = { ...native, model: 'host-model', reasoningEffort: 'medium' };
  const get = (pluginId: string, field: string, platform?: string) => run([
    ...config, 'get', pluginId, field, '--context', 'user', ...(platform ? ['--platform', platform] : []),
  ]);
  for (const [pluginId, field, hint] of pools) {
    const selected = external(field);
    const candidates = field === 'routingRules'
      ? [{ applicability: 'review source', ...selected }, { applicability: 'scan files', ...native }]
      : [native, selected];
    await run(set(pluginId, field, candidates));
    expect(await get(pluginId, field, 'codex')).toMatchObject({
      fields: [expect.objectContaining({ key: field, effectiveValue: candidates, sourceLayer: 'common' })],
    });
    // The actual Guide suggestions provider serves the top-level array item
    // query and the selected stored row's scalar query across plugin boundaries.
    const object = await run([...config, 'suggestions', pluginId, field, '--platform', 'codex', '--dep', `executor=${selected.executor}`]);
    expect(object).toMatchObject({
      kind: 'object', provider: 'executor-model-profile', providerPluginId: guide, status: 'ok',
      items: expect.arrayContaining([expect.objectContaining({
        set: { model: 'fixture-model' }, children: expect.objectContaining({ items: expect.arrayContaining([expect.objectContaining({
          set: { reasoningEffort: 'high' }, recommendedHints: expect.arrayContaining([hint]), recommended: true,
        })]) }),
      })]),
    });
    const row = field === 'routingRules' ? 0 : 1;
    const scalar = await run([...config, 'suggestions', pluginId, `${field}.${row}.model`, '--platform', 'codex']);
    expect(scalar).toMatchObject({
      kind: 'scalar', provider: 'executor-models', providerPluginId: guide, status: 'ok',
      items: [expect.objectContaining({ value: 'fixture-model', source: 'configured' })],
    });
  }
  // A common native candidate cannot lock a host model, but replacing a pool
  // in a specific platform layer may lock it and keep the external member.
  const shared = [native, external('advisorCandidates')];
  const overridden = [nativeOverride, external('advisorCandidates')];
  const rejected = await invoke(set(advisor, 'advisorCandidates', overridden));
  expect(rejected.exitCode).not.toBe(0);
  expect(await get(advisor, 'advisorCandidates', 'codex')).toMatchObject({
    fields: [expect.objectContaining({ effectiveValue: shared, sourceLayer: 'common' })],
  });
  await run(set(advisor, 'advisorCandidates', overridden, 'codex'));
  expect(await get(advisor, 'advisorCandidates', 'codex')).toMatchObject({
    fields: [expect.objectContaining({ effectiveValue: overridden, sourceLayer: 'platform' })],
  });
  const historicalSelection = [{ executor: registry.at(-1)!.key }];
  await run(set(advisor, 'advisorCandidates', historicalSelection, 'claude'));

  await run(['target', 'set', 'codex', '--context', 'user']);
  // Each field gets its own registry key so another active reference cannot
  // hide a missed closure edge in the base, Advisor, Explorer or Workflow.
  let remainingRegistry = registry;
  for (const [pluginId, field] of pools) {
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
  const historical = await get(advisor, 'advisorCandidates', 'claude');
  expect(historical).toMatchObject({
    fields: [expect.objectContaining({ key: 'advisorCandidates', storedValue: historicalSelection })],
  });
}, 180_000);
