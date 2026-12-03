import path from 'node:path';
import fs from 'fs-extra';
import { beforeEach, expect, it } from 'vitest';
import { executeJointInstall } from '../../src/lifecycle/dag-executor.js';
import { sealExecutionGraph } from '../../src/lifecycle/locked-preparation.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { addRequirements } from '../../src/commands/intent-command.js';
import { prepareRecovery, executeRecovery, runRecovery } from '../../src/lifecycle/operation.js';
import { deriveJointDemand, deriveSharedReferenceView, readJointDemand } from '../../src/recovery/joint-demand.js';
import { readRecoveryPlanningStatus, readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import type { RebuildCommandRuntime } from '../../src/commands/rebuild-command.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { fixture } from '../helpers/joint-recovery-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';

beforeEach(() => { installNativeTestDiscovery(); });

it('narrows detail to the selected dependency closure without narrowing global ownership', async () => {
  const f = await fixture(false, ['claude'], false, { a: ['b'], b: [], c: [] });
  const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  await setTargets(options, ['claude']);
  expect((await addRequirements({ ...options, selectors: ['team/c'] })).errors).toEqual([]);
  expect(await runRecovery('sync', [], { ...options, all: true, yes: true }, claude.runtime)).toMatchObject({ ok: true });
  const snapshot = await readJointDemand(options);
  const observed = { ...options, nativeCliRunner: claude.nativeCliRunner };
  const full = await readRecoveryStatus(observed, snapshot);
  const selected = await readRecoveryPlanningStatus(observed, snapshot, 'team/a');
  const fullView = deriveSharedReferenceView(snapshot, deriveJointDemand(snapshot, full.projectSkillProviders), full);
  const selectedView = deriveSharedReferenceView(snapshot, deriveJointDemand(snapshot, selected.projectSkillProviders), selected);
  expect(fullView.observed.map(({ pluginId }) => pluginId).sort()).toEqual(['team/a', 'team/b', 'team/c']);
  expect(selectedView).toEqual(fullView);
  const inClosure = ({ pluginId }: { pluginId: string }) => pluginId === 'team/a' || pluginId === 'team/b';
  expect(selected.observedTargets?.filter(inClosure)).toEqual(full.observedTargets?.filter(inClosure));
});

it.skipIf(process.platform === 'win32')('checks the current safety of an unrelated owned package after staging a single sync', async () => {
  const f = await fixture(false, ['opencode'], false, { a: [], b: [], c: [] });
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  await setTargets(options, ['opencode']);
  expect((await addRequirements({ ...options, selectors: ['team/c'] })).errors).toEqual([]);
  expect(await runRecovery('sync', [], { ...options, all: true })).toMatchObject({ ok: true });
  const selected = path.join(f.nativeSkill('opencode', 'user', 'a'), 'SKILL.md');
  const original = await fs.readFile(selected, 'utf8');
  const outside = path.join(f.cwd, 'outside-owned-package');
  await fs.writeFile(outside, 'unowned, do not touch');
  const link = path.join(f.nativeSkill('opencode', 'user', 'c'), 'late-link');
  let staged = false;
  let injected = false;
  const result = await runCliEntry(['plugin', 'sync', 'team/a', '--context', 'user', '--yes', '--json'], {
    ...options, debugLogger: { log(event) {
      if (event.data?.name === 'target.build' && event.data.phase === 'success') staged = true;
      if (!injected && event.data?.name === 'recovery.locked.demand' && event.data.phase === 'start') {
        expect(staged).toBe(true);
        fs.symlinkSync(outside, link);
        injected = true;
      }
    } },
  });
  expect(injected).toBe(true);
  expect(result.exitCode, result.stdout).not.toBe(0);
  expect(result.parseJsonStdout()).toMatchObject({ status: 'partial', data: {
    nodeResults: [expect.objectContaining({ pluginId: 'team/a', execution: 'failed', blockerCodes: ['stateInventoryFailed'] })],
  } });
  await expect(fs.readFile(selected, 'utf8')).resolves.toBe(original);
  await expect(fs.readlink(link)).resolves.toBe(outside);
  await expect(fs.readFile(outside, 'utf8')).resolves.toBe('unowned, do not touch');
});

it.each([false, true])('reuses the staged native target only before an intervening same-lock write (%s)', async (rewrite) => {
  const f = await fixture(false, ['opencode'], false, { a: [], b: [] });
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  await setTargets(options, ['opencode']);
  await withAwHomeMutationLock({ env: options.env, action: async (token) => {
    let builds = 0;
    const runtime: RebuildCommandRuntime = {
      awHomeMutationToken: token, prepareLockedExecution: true,
      debugLogger: { log(event) {
        if (event.data?.name === 'target.build' && event.data.phase === 'success') builds++;
      } },
    };
    const plan = await prepareRecovery('sync', ['team/a'], options, runtime);
    const reviewedBuilds = builds;
    expect(reviewedBuilds).toBeGreaterThan(0);
    if (rewrite) {
      // Restore the same policy. The intervening write invalidates the staged authority.
      await setTargets({ ...options, token }, ['generic']);
      await setTargets({ ...options, token }, ['opencode']);
    }
    const receipt = await executeRecovery(plan, { yes: true, runtime });
    expect(receipt.ok, JSON.stringify(receipt.errors)).toBe(true);
    if (rewrite) expect(builds).toBeGreaterThan(reviewedBuilds);
    else expect(builds).toBe(reviewedBuilds);
    expect(await fs.readFile(path.join(f.nativeSkill('opencode', 'user', 'a'), 'SKILL.md'), 'utf8')).toContain('Use a.');
  } });
}, 30_000);

it('rechecks a plan returned from an expired lease before creating the reviewed output', async () => {
  const f = await fixture(false, ['opencode'], false, { a: [], b: [] });
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  await setTargets(options, ['opencode']);
  let builds = 0;
  const runtime: RebuildCommandRuntime = { debugLogger: { log(event) {
    if (event.data?.name === 'target.build' && event.data.phase === 'success') builds++;
  } } };
  const plan = await withAwHomeMutationLock({ env: options.env, action: (token) =>
    prepareRecovery('sync', ['team/a'], options, { ...runtime, awHomeMutationToken: token, prepareLockedExecution: true }) });
  const reviewedBuilds = builds;
  expect(reviewedBuilds).toBeGreaterThan(0);
  const receipt = await executeRecovery(plan, { runtime, yes: true });
  expect(receipt.ok, JSON.stringify(receipt.errors)).toBe(true);
  expect(builds).toBeGreaterThan(reviewedBuilds);
  expect(await fs.readFile(path.join(f.nativeSkill('opencode', 'user', 'a'), 'SKILL.md'), 'utf8')).toContain('Use a.');
}, 30_000);

it('reviews one complete Claude marketplace across scopes after building each target once', async () => {
  const f = await fixture(false, ['claude'], false, { a: [], b: [] });
  const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
  await setTargets({ ...f.options, scope: 'user' }, ['claude']);
  let builds = 0;
  const plan = await prepareRecovery('sync', [], { ...f.options, context: 'project', all: true }, {
    ...claude.runtime, debugLogger: { log(event) {
      if (event.data?.name === 'target.build' && event.data.phase === 'success') builds++;
    } },
  });
  try {
    const targets = plan.joint!.children.flatMap((child) => child.nativeGroups.flatMap((group) =>
      group.preview.operationPlan?.deploymentPlans ?? []));
    expect(targets.map(({ binding }) => [binding.plugin.pluginId, binding.scope.kind])).toEqual([
      ['team/a', 'user'], ['team/b', 'project'],
    ]);
    expect(builds).toBe(2);
    for (const target of targets) {
      const descriptor = target.evidence.marketplace?.files.find((file) => file.relativePath.endsWith('marketplace.json'));
      const plugins = JSON.parse(Buffer.from(descriptor!.contentBase64, 'base64').toString('utf8')).plugins;
      expect(plugins.map((plugin: { name: string }) => plugin.name).sort()).toEqual(['a', 'b']);
    }
  } finally { await plan.context.dispose(); }
}, 30_000);

it('keeps a missing Portable Skill absent when the locked graph omits its action or downgrades it to keep', async () => {
  const f = await fixture(false, ['generic'], false, { a: [], b: [] });
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  const skill = path.join(f.userRoot, 'a', 'SKILL.md');
  await withAwHomeMutationLock({ env: options.env, tracksWrites: true, action: async (token) => {
    const runtime = { awHomeMutationToken: token, prepareLockedExecution: true };
    const plan = await prepareRecovery('sync', ['team/a'], options, runtime);
    const graph = plan.actionGraph!;
    const member = graph.nodes.find((node) => node.kind === 'unit-mutation' && node.subject.pluginId === 'team/a');
    expect(member?.kind).toBe('unit-mutation');
    for (const actionGraph of [{ nodes: [] }, { nodes: graph.nodes.map((node) => node === member && node.kind === 'unit-mutation'
      ? { ...node, action: 'keep' as const } : node) }]) {
      // A newly prepared graph can also be inconsistent with its private staging.
      // Seal each variant so this verifies action membership and disposition.
      sealExecutionGraph(actionGraph, plan.joint!.children, token);
      const result = await executeJointInstall({ children: plan.joint!.children, actionGraph,
        providerChecks: [], surplusCleanups: [], observeProviders: async () => { throw new Error('Unexpected provider check'); },
        runtime: { ...plan.runtime, ...runtime }, token, yes: true });
      expect(result.blockers.map((blocker) => blocker.code)).toContain('operationPlanStale');
      expect(await fs.pathExists(skill)).toBe(false);
    }
    const applied = await executeRecovery(plan, { yes: true, runtime });
    expect(applied.ok, JSON.stringify(applied.errors)).toBe(true);
    expect(await fs.readFile(skill, 'utf8')).toContain('Use a.');
  } });
});

it('rebuilds a healthy selected Portable root and keeps its verified dependency', async () => {
  const f = await fixture(false, ['generic'], false, { a: ['d'], d: [], b: [] });
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  expect(await runRecovery('sync', ['team/a'], options)).toMatchObject({ ok: true });
  const output = (name: string) => path.join(f.userRoot, name, 'SKILL.md');
  const stamp = new Date('2001-01-01T00:00:00Z');
  for (const name of ['a', 'd']) await fs.utimes(output(name), stamp, stamp);
  const plan = await prepareRecovery('reinstall', ['team/a'], options);
  try {
    expect(plan.actionGraph?.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'provider:generic:user:team/a', action: 'reinstall' }),
      expect.objectContaining({ id: 'provider:generic:user:team/d', action: 'no-write-settle' }),
    ]));
    const rebuilt = await executeRecovery(plan, { yes: true });
    expect(rebuilt.ok, JSON.stringify(rebuilt.blockers)).toBe(true);
    expect((await fs.stat(output('a'))).mtimeMs).not.toBe(stamp.getTime());
    expect((await fs.stat(output('d'))).mtimeMs).toBe(stamp.getTime());
  } finally { await plan.context.dispose(); }
});
