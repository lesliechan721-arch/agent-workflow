import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { expect } from 'vitest';

import { runCliEntry } from './cli-entry.js';
import { installNativeTestDiscovery } from './native-execution-fixture.js';
import { createCodexNativeTestRuntime } from './write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

export const guide = 'staged/agent-subagent';
export const explorer = 'staged/agent-explore';
export const advisor = 'staged/agent-advisor';
export const orchestrate = 'staged/agent-orchestrate';
export const workflow = 'staged/dev-workflow';

export async function stagedRoutingCatalog() {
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

// A static override makes this a deterministic test of the actual provider
// and its protocol, while never invoking a model or probing a real backend.
export const ROUTING_POOLS = [
  [guide, 'defaultPool', 'standard'],
  [explorer, 'explorePool', 'fast'],
  [advisor, 'advisorPool', 'frontier'],
  [orchestrate, 'swarmPool', 'standard'],
  [workflow, 'verifyPool', 'standard'],
  [workflow, 'reviewPool', 'strong'],
] as const;

export function createRoutingRegistry() {
  return [...ROUTING_POOLS.map(([, field]) => field), 'adversarialReviewPool', 'historical-fixture'].map((field) => ({
    key: `external-${field.toLowerCase()}`, adapter: 'codex', routingScope: 'explicit-only',
    modelsPolicy: 'override', models: [{ id: 'fixture-model', reason: 'Review only', efforts: ['high'], defaultEffort: 'high', default: true }],
  }));
}

export const externalCandidate = (field: string) => ({
  executor: `external-${field.toLowerCase()}`, model: 'fixture-model', minEffort: 'high', maxEffort: 'high',
});
export const NATIVE_CANDIDATE = { executor: 'native' };

export function createRoutingPool(field: string) {
  const useWhen = field === 'adversarialReviewPool' ? 'Boundary verification' : 'Review complex source';
  return {
    scope: field === 'explorePool' ? 'strict' : 'prefer',
    candidates: [{ ...externalCandidate(field), useWhen }, NATIVE_CANDIDATE],
  };
}

type RoutingCatalog = Awaited<ReturnType<typeof stagedRoutingCatalog>>;

export function createConfigHelpers(run: RoutingCatalog['run']) {
  const config = ['plugin', 'config'];
  const set = (pluginId: string, field: string, value: unknown, platform?: string) => [
    ...config, 'set', pluginId, field, '--context', 'user',
    ...(platform ? ['--platform', platform] : []), '--value-json', JSON.stringify(value),
  ];
  const get = (pluginId: string, field: string, platform?: string) => run([
    ...config, 'get', pluginId, field, '--context', 'user', ...(platform ? ['--platform', platform] : []),
  ]);
  return { config, set, get };
}

export function readInstalledSkill(runtime: RoutingCatalog['runtime'], pluginId: string, relative: string) {
  const name = pluginId.split('/')[1];
  const roots = [...runtime.packageRoots].filter(([id]) => id.startsWith(`${name}@`));
  expect(roots).toHaveLength(1);
  return fs.readFile(path.join(roots[0]![1], 'skills', relative), 'utf8');
}

export const ROUTING_FRAGMENTS = [
  [explorer, 'explore-facts/SKILL.md', 'explorePool', ['fast']],
  [advisor, 'consult-advisor/SKILL.md', 'advisorPool', ['frontier']],
  [orchestrate, 'orchestrate-swarm/SKILL.md', 'swarmPool', ['standard', 'strong']],
  [workflow, 'dev-verify/SKILL.md', 'verifyPool', ['standard']],
  [workflow, 'dev-review/SKILL.md', 'reviewPool', ['strong']],
  [workflow, 'dev-review/references/adversarial-interrogate.md', 'reviewPool', ['frontier']],
] as const;

export function readMaterializedFragments(runtime: RoutingCatalog['runtime']) {
  return Promise.all(ROUTING_FRAGMENTS.map(([pluginId, file]) => readInstalledSkill(runtime, pluginId, file)));
}
