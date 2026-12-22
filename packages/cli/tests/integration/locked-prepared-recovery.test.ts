import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { executeJointInstall } from '../../src/lifecycle/dag-executor.js';
import { sealExecutionGraph } from '../../src/lifecycle/locked-preparation.js';
import { observeIntent } from '../../src/intent/intent-store.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { addRequirements } from '../../src/commands/intent-command.js';
import { prepareRecovery, executeRecovery, runRecovery } from '../../src/lifecycle/operation.js';
import { deriveJointDemand, deriveSharedReferenceView, readJointDemand } from '../../src/recovery/joint-demand.js';
import { readRecoveryPlanningStatus, readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import type { RebuildCommandRuntime } from '../../src/commands/rebuild-command.js';
import { executeRebuildOperation } from '../../src/commands/rebuild-operations.js';
import { inventoryCatalogSourceReferences } from '../../src/utils/catalog-source-references.js';
import { getClaudeHome } from '../../src/utils/state-paths.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { fixture } from '../helpers/joint-recovery-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';

beforeEach(() => { installNativeTestDiscovery({ appPlatforms: ['antigravity'] }); });

it.each(['user', 'implicit Git', 'project', 'signal', 'runner', 'preferences', 'without yes'] as const)(
  'only reuses a direct same-session User declaration (%s)', async (scenario) => {
    const f = await fixture(false, ['opencode', 'generic'], { a: [], b: [], c: [] });
    const user = { ...f.options, scope: 'user' as const };
    const preferences = await setTargets(user, ['opencode', 'generic']);
    const stages: string[] = [];
    const debugLogger: RebuildCommandRuntime['debugLogger'] = { log(event) {
      if (event.data?.phase === 'start' || event.data?.name === 'target.build') stages.push(String(event.data.name));
    } };
    if (scenario === 'user' || scenario === 'implicit Git' || scenario === 'project' || scenario === 'without yes') {
      const result = await runCliEntry(['plugin', 'install', 'team/c', '--scope', scenario === 'project' ? 'project' : 'user',
        ...(['user', 'without yes'].includes(scenario) ? ['--context', 'user'] : []),
        ...(scenario === 'without yes' ? [] : ['--yes']), '--json'], { ...user, debugLogger });
      expect(result.exitCode, result.stdout).toBe(0);
    } else {
      await withAwHomeMutationLock({ env: user.env, tracksWrites: true, action: async (token) => {
        const runtime = { awHomeMutationToken: token, prepareLockedExecution: true, debugLogger };
        const plan = await prepareRecovery('install', ['team/c'], { ...user, context: 'user',
          ...(scenario === 'preferences' ? { preferences: preferences.value } : {}) }, runtime);
        const result = await executeRecovery(plan, { yes: true, runtime: { ...runtime,
          ...(scenario === 'signal' ? { signal: new AbortController().signal } : {}),
          ...(scenario === 'runner' ? { nativeCliRunner: async () => { throw new Error('unexpected native command'); } } : {}) } });
        expect(result.ok, JSON.stringify(result.errors)).toBe(true);
      } });
    }
    expect(stages.filter((name) => name === 'recovery.plan')).toHaveLength(1);
    expect(stages.filter((name) => name === 'recovery.locked.recheck')).toHaveLength(scenario === 'user' ? 0 : 1);
    if (scenario === 'user') {
      expect(stages.filter((name) => name === 'target.build')).toHaveLength(1);
      expect(await fs.readFile(path.join(f.nativeSkill('opencode', 'user', 'c'), 'SKILL.md'), 'utf8')).toContain('Use c.');
      expect(await fs.readFile(path.join(f.userRoot, 'c', 'SKILL.md'), 'utf8')).toContain('Use c.');
    }
  });

it('rechecks the User replacement before retiring an owned Project provider', async () => {
  const f = await fixture(false, ['opencode'], { a: [], b: ['d'], d: [] });
  const user = { ...f.options, scope: 'user' as const, context: 'project' as const };
  await setTargets(user, ['opencode']);
  expect(await runRecovery('sync', ['team/b'], { ...user, scope: 'project' })).toMatchObject({ ok: true });
  const previous = f.nativeSkill('opencode', 'project', 'd');
  expect(await fs.pathExists(previous)).toBe(true);
  let rechecks = 0;
  const debugLogger: RebuildCommandRuntime['debugLogger'] = { log(event) {
    if (event.data?.name === 'recovery.locked.recheck' && event.data.phase === 'start') rechecks++;
  } };
  await withAwHomeMutationLock({ env: user.env, tracksWrites: true, action: async (token) => {
    const runtime = { awHomeMutationToken: token, prepareLockedExecution: true, debugLogger };
    const plan = await prepareRecovery('install', ['team/d'], user, runtime);
    expect(plan.joint?.providerChecks).toContainEqual(expect.objectContaining({ pluginId: 'team/d', projectCopy: 'owned' }));
    expect(plan.joint?.providerRetirements.size).toBe(1);
    expect(await executeRecovery(plan, { yes: true, runtime })).toMatchObject({ ok: true });
  } });
  expect(rechecks).toBe(1);
  expect(await fs.pathExists(f.nativeSkill('opencode', 'user', 'd'))).toBe(true);
  expect(await fs.pathExists(previous)).toBe(false);
});

it.each(['opencode', 'generic'] as const)('rejects late %s drift before committing a User install', async (platform) => {
  const f = await fixture(false, ['opencode', 'generic'], { a: [], b: [] });
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  await setTargets(options, ['opencode', 'generic']);
  const before = await observeIntent(options);
  await withAwHomeMutationLock({ env: options.env, tracksWrites: true, action: async (token) => {
    const runtime = { awHomeMutationToken: token, prepareLockedExecution: true };
    const plan = await prepareRecovery('install', ['team/b'], options, runtime);
    expect(plan.joint?.declaration).toBeDefined();
    const native = path.join(f.nativeSkill('opencode', 'user', 'b'), 'SKILL.md');
    const portable = path.join(f.userRoot, 'b', 'SKILL.md');
    const external = platform === 'opencode' ? native : portable;
    await fs.outputFile(external, 'foreign');
    expect(await executeRecovery(plan, { yes: true, runtime })).toMatchObject({
      declarationChanged: false, outputsMayHaveChanged: false, blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'operationReviewStale' }),
      ]),
    });
    expect(await observeIntent(options)).toEqual(before);
    expect(await fs.readFile(external, 'utf8')).toBe('foreign');
    expect(await fs.pathExists(platform === 'opencode' ? portable : native)).toBe(false);
  } });
});

it('narrows detail to the selected dependency closure without narrowing global ownership', async () => {
  const f = await fixture(false, ['claude'], { a: ['b'], b: [], c: [] });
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
  const f = await fixture(false, ['opencode'], { a: [], b: [], c: [] });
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
      if ((event.data?.name === 'target.build' && event.data.phase === 'success')
        || event.type === 'recovery.sync.skipStaticHealthyBuild') staged = true;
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
  const f = await fixture(false, ['opencode'], { a: [], b: [] });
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
  const f = await fixture(false, ['opencode'], { a: [], b: [] });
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
  const f = await fixture(false, ['claude'], { a: [], b: [] });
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
  const f = await fixture(false, ['generic'], { a: [], b: [] });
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
  const f = await fixture(false, ['generic'], { a: ['d'], d: [], b: [] });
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

// Test Value Gate: multi-target offline cleanup must share read-only inventory per (scope, platform)
// without redundant preview refreshes, while still rejecting pre-execution and inter-cleanup drift.
it('shares read-only cleanup inventory per (scope, platform) and still detects drift before and between cleanups', async () => {
  const f = await fixture(false, ['opencode', 'antigravity'], { a: ['d'], b: ['d'], d: [] }, (name, manifest) => {
    if (name === 'd') manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' } } };
  });
  await setTargets({ ...f.options, scope: 'user' }, ['opencode', 'antigravity']);
  expect((await runRecovery('sync', [], f.options)).ok).toBe(true);

  await setTargets({ ...f.options, scope: 'user' }, []);
  const opencodeUserA = path.join(f.nativeSkill('opencode', 'user', 'a'), 'SKILL.md');
  const opencodeUserD = path.join(f.nativeSkill('opencode', 'user', 'd'), 'SKILL.md');
  const opencodeProjectB = path.join(f.nativeSkill('opencode', 'project', 'b'), 'SKILL.md');
  const antigravityUserA = path.join(f.nativeSkill('antigravity', 'user', 'a'), 'SKILL.md');
  const originalProjectB = await fs.readFile(opencodeProjectB, 'utf8');

  let reviewInventories = 0;
  const plan = await prepareRecovery('sync', [], { ...f.options, retireUnselectedTargets: true }, {
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'inventory' && event.data.phase === 'success') {
        reviewInventories += 1;
      }
    } },
  });
  try {
    // 8 offline cleanup targets across 2 scopes (user + project) x 2 platforms (opencode + antigravity):
    // 1 scoped single-platform inventory read per (scope, platform), shared across sibling plugins.
    expect(reviewInventories).toBe(4);

    // Drift between unlocked Review and locked execution must block before any deletion.
    await fs.writeFile(opencodeProjectB, `${originalProjectB}\n# modified after review\n`);
    const stale = await executeRecovery(plan, { yes: true });
    expect(stale.ok).toBe(false);
    expect(stale.blockers.map((blocker) => blocker.code)).toContain('operationReviewStale');
    expect(await fs.pathExists(opencodeUserA)).toBe(true);
    expect(await fs.pathExists(antigravityUserA)).toBe(true);
  } finally { await plan.context.dispose(); }

  await fs.writeFile(opencodeProjectB, originalProjectB);

  // Drift injected after the first cleanup mutates disk must still fail closed on a later target.
  let completedChildren = 0;
  let injectedDrift = false;
  const originalUserD = await fs.readFile(opencodeUserD, 'utf8');
  const driftedUserDContent = `${originalUserD}\n# modified between cleanups\n`;
  const midDrift = await runRecovery('sync', [], { ...f.options, retireUnselectedTargets: true }, {
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'recovery.child.execute' && event.data.phase === 'success') {
        completedChildren += 1;
        if (completedChildren === 1 && !injectedDrift && fs.existsSync(opencodeUserD)) {
          fs.writeFileSync(opencodeUserD, driftedUserDContent);
          injectedDrift = true;
        }
      }
    } },
  });
  expect(injectedDrift).toBe(true);
  expect(midDrift.ok).toBe(false);
  expect(midDrift.errors.map((error) => error.code)).toContain('operationReviewStale');
  expect(await fs.readFile(opencodeUserD, 'utf8')).toBe(driftedUserDContent);
  expect(midDrift.targetResults).toContainEqual(expect.objectContaining({
    pluginId: 'team/d', agent: 'opencode', scope: 'user', execution: 'not-run',
  }));

  // Restore clean outputs and verify a full 8-target retirement bounds inventory scans end to end.
  await fs.writeFile(opencodeUserD, originalUserD);
  await setTargets({ ...f.options, scope: 'user' }, ['opencode', 'antigravity']);
  expect((await runRecovery('sync', [], f.options)).ok).toBe(true);
  await setTargets({ ...f.options, scope: 'user' }, []);
  let retireInventories = 0;
  let planInventories = 0;
  let lockedRecheckInventories = 0;
  let inPlan = false;
  let inLockedRecheck = false;
  const retired = await runRecovery('sync', [], { ...f.options, retireUnselectedTargets: true }, {
    debugLogger: { log(event) {
      if (event.type !== 'performance:stage') return;
      if (event.data?.name === 'recovery.plan') inPlan = event.data.phase === 'start';
      if (event.data?.name === 'recovery.locked.recheck') inLockedRecheck = event.data.phase === 'start';
      if (event.data?.name === 'inventory' && event.data.phase === 'success') {
        retireInventories += 1;
        if (inPlan) planInventories += 1;
        else if (inLockedRecheck) lockedRecheckInventories += 1;
      }
    } },
  });
  const retiredKeys = retired.targetResults
    .filter((target) => target.execution === 'applied' && target.blockers.length === 0)
    .map((target) => `${target.pluginId}:${target.agent}:${target.scope}`)
    .sort();
  expect(retiredKeys).toEqual([
    'team/a:antigravity:user',
    'team/a:opencode:user',
    'team/b:antigravity:project',
    'team/b:opencode:project',
    'team/d:antigravity:project',
    'team/d:antigravity:user',
    'team/d:opencode:project',
    'team/d:opencode:user',
  ]);
  // 4 in Review (1 per scope/platform) + 4 in locked recheck (1 per scope/platform); execution reads
  // fresh pre-write evidence per target (separate from locked recheck and post-cleanup readback).
  expect(planInventories).toBe(4);
  expect(lockedRecheckInventories).toBe(4);
  expect(retireInventories).toBeLessThanOrEqual(24);
  expect(await fs.pathExists(opencodeUserA)).toBe(false);
  expect(await fs.pathExists(opencodeUserD)).toBe(false);
  expect(await fs.pathExists(opencodeProjectB)).toBe(false);
  expect(await fs.pathExists(antigravityUserA)).toBe(false);

  // Locked recheck and pre-write cleanup execution must remain distinct evidence windows:
  // drift injected after locked recheck completes must fail closed before deleting outputs.
  await setTargets({ ...f.options, scope: 'user' }, ['opencode']);
  expect((await runRecovery('sync', ['team/a'], { ...f.options, context: 'user' })).ok).toBe(true);
  const originalUserA = await fs.readFile(opencodeUserA, 'utf8');
  const postRecheckDriftedA = `${originalUserA}\n# modified between locked recheck and cleanup write\n`;
  let standaloneCleanupPreWriteInventories = 0;
  let injectedPostRecheckDrift = false;
  const standalonePlan = await prepareRecovery('cleanup', ['team/a'], {
    ...f.options, scope: 'user', context: 'user', targets: ['opencode'],
  });
  try {
    const cleaned = await executeRecovery(standalonePlan, {
      yes: true,
      runtime: {
        onPreviewStage: (stage) => {
          if (stage === 'dependencyPlan' && !injectedPostRecheckDrift) {
            fs.writeFileSync(opencodeUserA, postRecheckDriftedA);
            injectedPostRecheckDrift = true;
          }
        },
        debugLogger: { log(event) {
          if (event.type === 'performance:stage' && event.data?.name === 'inventory' && event.data.phase === 'success') {
            standaloneCleanupPreWriteInventories += 1;
          }
        } },
      },
    });
    expect(injectedPostRecheckDrift).toBe(true);
    expect(standaloneCleanupPreWriteInventories).toBe(2);
    expect(cleaned.ok).toBe(false);
    expect(cleaned.targetResults).toContainEqual(expect.objectContaining({
      pluginId: 'team/a', agent: 'opencode', scope: 'user', execution: 'failed',
      blockers: expect.arrayContaining([expect.objectContaining({ code: 'operationPlanStale' })]),
    }));
    expect(await fs.readFile(opencodeUserA, 'utf8')).toBe(postRecheckDriftedA);
  } finally { await standalonePlan.context.dispose(); }
}, 30_000);

// Test Value Gate: same-lock uninstall reuse must skip duplicate locked recheck only
// while the unbroken lease has no intervening writes, and still recheck on intervening
// writes, expired leases, or unlocked reviews before mutating plugin-intents.json.
it.each(['reuse', 'intervening-write', 'expired-lease', 'unlocked-review-drift'] as const)(
  'enforces locked preparation boundaries for uninstall (%s)',
  async (mode) => {
    const f = await fixture(false, ['claude'], { a: [], b: [] });
    const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
    const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
    await setTargets(options, ['claude']);
    expect(await runRecovery('sync', ['team/a'], { ...options, yes: true }, claude.runtime)).toMatchObject({ ok: true });

    let lockedRechecks = 0;
    const baseRuntime: RebuildCommandRuntime = {
      ...claude.runtime,
      debugLogger: {
        log(event) {
          if (event.type === 'performance:stage' && event.data?.name === 'recovery.locked.recheck' && event.data.phase === 'start') {
            lockedRechecks += 1;
          }
        },
      },
    };

    if (mode === 'unlocked-review-drift') {
      const plan = await prepareRecovery('uninstall', ['team/a'], options, baseRuntime);
      try {
        // Mutate intent roots outside the lock after unlocked Review; declaration commit must block.
        expect((await addRequirements({ ...options, selectors: ['team/b'] })).errors).toEqual([]);
        const receipt = await executeRecovery(plan, { yes: true, runtime: baseRuntime });
        expect(receipt.ok).toBe(false);
        expect(receipt.declarationChanged).toBe(false);
        expect(receipt.blockers.map((blocker) => blocker.code)).toContain('operationReviewStale');
      } finally { await plan.context.dispose(); }
      return;
    }

    if (mode === 'expired-lease') {
      const plan = await withAwHomeMutationLock({ env: options.env, tracksWrites: true, action: (token) =>
        prepareRecovery('uninstall', ['team/a'], options, { ...baseRuntime, awHomeMutationToken: token, prepareLockedExecution: true }) });
      const receipt = await executeRecovery(plan, { yes: true, runtime: baseRuntime });
      expect(receipt.ok, JSON.stringify(receipt.errors)).toBe(true);
      expect(lockedRechecks).toBe(1);
      return;
    }

    await withAwHomeMutationLock({ env: options.env, tracksWrites: true, action: async (token) => {
      const runtime: RebuildCommandRuntime = { ...baseRuntime, awHomeMutationToken: token, prepareLockedExecution: true };
      const plan = await prepareRecovery('uninstall', ['team/a'], options, runtime);
      if (mode === 'intervening-write') {
        await setTargets({ ...options, token }, ['generic']);
        await setTargets({ ...options, token }, ['claude']);
      }
      const receipt = await executeRecovery(plan, { yes: true, runtime });
      expect(receipt.ok, JSON.stringify(receipt.errors)).toBe(true);
      expect(receipt.declarationChanged).toBe(true);
      expect(lockedRechecks).toBe(mode === 'reuse' ? 0 : 1);
    } });
  },
  30_000,
);

// Test Value Gate: consumed native cleanup groups must refresh their underlying
// PlatformRebuildSession context with dag-executor's stop.signal so a sibling
// abort halts before dispatching destructive native uninstalls.
it('propagates sibling stop signal to consumed native cleanup groups', async () => {
  const f = await fixture(false, ['claude', 'opencode'], { a: [], b: [] });
  const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  await setTargets(options, ['claude', 'opencode']);
  expect(await runRecovery('sync', ['team/a'], { ...options, yes: true }, claude.runtime)).toMatchObject({ ok: true });

  const parallelismSpy = vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
  onTestFinished(() => parallelismSpy.mockRestore());

  let inRemoveExec = false;
  let claudeExecLists = 0;
  let execInventoryCalls = 0;
  let claudeUninstallCalled = false;
  let releaseBothInventoriesEntered!: () => void;
  const bothInventoriesEntered = new Promise<void>((resolve) => { releaseBothInventoriesEntered = resolve; });
  let releaseClaudeEnteredVerify!: () => void;
  const claudeEnteredVerify = new Promise<void>((resolve) => { releaseClaudeEnteredVerify = resolve; });
  let releaseAfterSiblingAbort!: () => void;
  const siblingAborted = new Promise<void>((resolve) => { releaseAfterSiblingAbort = resolve; });

  const nativeCliRunner: typeof claude.nativeCliRunner = async (invocation) => {
    const idx = invocation.args.indexOf('plugin');
    const args = idx < 0 ? invocation.args : invocation.args.slice(idx);
    if (inRemoveExec && args[1] === 'list') {
      claudeExecLists += 1;
      if (claudeExecLists === 1) {
        releaseClaudeEnteredVerify();
        await siblingAborted;
      }
    }
    if (inRemoveExec && args[1] === 'uninstall') claudeUninstallCalled = true;
    return claude.nativeCliRunner(invocation);
  };

  // Both siblings share non-conflicting read admission; release both read leases
  // before either acquires its disjoint per-host cleanup write lease.
  const wrappedInventory: typeof inventoryCatalogSourceReferences = async (req) => {
    if (inRemoveExec) {
      execInventoryCalls += 1;
      if (execInventoryCalls >= 2) releaseBothInventoriesEntered();
      await bothInventoriesEntered;
    }
    return inventoryCatalogSourceReferences(req);
  };

  const executeCleanupOperation: typeof executeRebuildOperation = async (input) => {
    if (inRemoveExec && input.target.identity.platform === 'opencode') {
      await claudeEnteredVerify;
      setTimeout(() => releaseAfterSiblingAbort(), 50);
      throw Object.assign(new Error('Sibling target aborted'), { name: 'AbortError' });
    }
    return executeRebuildOperation(input);
  };

  const result = await runCliEntry(['plugin', 'remove', 'team/a', '--scope', 'user', '--yes', '--json'], {
    ...options,
    nativeCliRunner,
    inventoryCatalogSourceReferences: wrappedInventory,
    executeCleanupOperation,
    debugLogger: {
      log(event) {
        if (event.type === 'performance:stage' && event.data?.name === 'recovery.child.execute' && event.data.phase === 'start') {
          inRemoveExec = true;
        }
      },
    },
  });

  expect(result.exitCode).not.toBe(0);
  expect(claudeExecLists).toBeGreaterThanOrEqual(1);
  expect(claudeUninstallCalled).toBe(false);
  const installed = await fs.readJson(path.join(getClaudeHome(options.env), 'plugins', 'installed_plugins.json'));
  expect(Object.keys(installed.plugins ?? {})).toContain('a@aw-team');
}, 30_000);
