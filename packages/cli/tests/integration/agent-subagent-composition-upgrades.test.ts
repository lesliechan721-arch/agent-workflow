import { createHash } from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';
import { expect, it } from 'vitest';

import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import { isVerifiedHealthyNoopTarget } from '../../src/lifecycle/prepare-operation.js';
import { assessmentSummary, type RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { projectJointDemand } from '../../src/recovery/joint-demand.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { advisor, explorer, guide, orchestrate, stagedRoutingCatalog, workflow } from '../helpers/agent-subagent-composition-fixture.js';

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
}, process.platform === 'win32' ? 240_000 : 180_000);
