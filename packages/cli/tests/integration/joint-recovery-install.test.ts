import path from 'node:path';
import os from 'node:os';
import fs from 'fs-extra';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCommandTestTiming } from '../helpers/command-timing.js';
import type { RebuildCommandRuntime } from '../../src/commands/rebuild-command.js';
import { runPublicPluginStatus } from '../../src/commands/public-plugin-query.js';
import { runPublicLifecycle } from '../../src/commands/public-lifecycle.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { createCliExecutionContext } from '../../src/commands/runtime.js';
import { createTuiControllerDependencies } from '../../src/tui/controller-runtime.js';
import { TuiController } from '../../src/tui/controller.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { writeIntent, observeIntent, resolveIntentPath } from '../../src/intent/intent-store.js';
import { type RecoveryReceipt } from '../../src/recovery/receipt.js';
import { resolvePreferencesPath, writePreferences, setTargets, type DeploymentPreferences } from '../../src/intent/deployment-preferences.js';
import type { CommandResult } from '../../src/output/public-result.js';
import { prepareRecovery, executeRecovery, runRecovery } from '../../src/lifecycle/operation.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import { fixture, failDemandManifestRead, failNextPackagePublication, expectSavedIntent } from '../helpers/joint-recovery-fixture.js';
import { resolveActiveCatalogGeneration } from '../../src/utils/catalog-generation-resolver.js';

const emptyTargetPolicy: DeploymentPreferences = {
  schemaVersion: 2, kind: 'aw-deployment-preferences', targets: [], exclusions: [],
};
const invalidTargetPolicy = Buffer.from(JSON.stringify({ ...emptyTargetPolicy, targets: ['cursor'] }));

describe('joint recovery through real Catalog and owned outputs', () => {
  beforeEach(() => { installNativeTestDiscovery(); });

  it('reviews the owned Skill before resetting invalid target preferences', async () => {
    const { options, userRoot } = await fixture(false, ['generic'], { a: [], b: [] });
    const location = { ...options, scope: 'user' as const };
    const skillDir = path.join(userRoot, 'a');
    const skill = path.join(skillDir, 'SKILL.md');
    expect((await runRecovery('sync', ['team/a'], { ...location, context: 'user' })).ok).toBe(true);
    const before = await fs.readFile(skill);
    const file = await resolvePreferencesPath(location);
    await fs.writeFile(file, invalidTargetPolicy);

    const argv = ['target', 'set', '--none', '--context', 'user', '--apply', '--json'];
    const review = await runCliEntry(argv, options);
    const preview = review.parseJsonStdout<CommandResult<Record<string, unknown>>>();
    const effect = { code: 'removeOwnedOutput', subject: { pluginId: 'team/a', target: 'generic', scope: 'user' } };
    expect({ exitCode: review.exitCode, result: preview }).toMatchObject({
      exitCode: 3, result: { status: 'blocked', data: {
        preferencesChanged: false, outputsMayHaveChanged: false, selection: { preferences: 'invalid' },
        confirmation: { required: true, provided: false, effects: [expect.objectContaining(effect)] },
      }, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      nextActions: [expect.objectContaining({ kind: 'command', argv: ['aw', ...argv], requiresConfirmation: true })] },
    });
    expect(await fs.readFile(file)).toEqual(invalidTargetPolicy);
    expect(await fs.readFile(skill)).toEqual(before);

    const applied = await runCliEntry([...argv, '--yes'], options);
    expect({ exitCode: applied.exitCode, result: applied.parseJsonStdout() }).toMatchObject({
      exitCode: 0, result: { status: 'success', data: {
        preferencesChanged: true, outputsMayHaveChanged: true, selection: { preferences: 'valid' },
        confirmation: { required: true, provided: true, effects: [expect.objectContaining(effect)] },
      } },
    });
    expect(await fs.readJson(file)).toEqual(emptyTargetPolicy);
    expect(await fs.pathExists(skillDir)).toBe(false);
  });

  it.each([false, true])('preserves invalid target preferences when a damaged Intent blocks apply (yes=%s)', async (yes) => {
    const { options } = await fixture(false, ['generic'], { a: [], b: [] });
    const location = { ...options, scope: 'user' as const };
    const file = await resolvePreferencesPath(location);
    await fs.writeFile(file, invalidTargetPolicy);
    await fs.writeFile(await resolveIntentPath(location), '{damaged');

    const applied = await runCliEntry(['target', 'set', '--none', '--apply', '--context', 'user', '--json',
      ...(yes ? ['--yes'] : [])], options);
    expect({ exitCode: applied.exitCode, result: applied.parseJsonStdout() })
      .toMatchObject({ exitCode: 3, result: { status: 'blocked', data: {
        preferencesChanged: false, outputsMayHaveChanged: false, selection: { preferences: 'invalid' },
      }, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'pluginIntentStateInvalid' })]) } });
    expect(await fs.readFile(file)).toEqual(invalidTargetPolicy);
  });

  it('rejects a prepared reset after the invalid preference bytes change', async () => {
    const { options, userRoot } = await fixture(false, ['generic'], { a: [], b: [] });
    const location = { ...options, scope: 'user' as const, context: 'user' as const };
    expect((await runRecovery('sync', ['team/a'], location)).ok).toBe(true);
    const skill = path.join(userRoot, 'a', 'SKILL.md');
    const before = await fs.readFile(skill);
    const file = await resolvePreferencesPath(location);
    await fs.writeFile(file, invalidTargetPolicy);

    const plan = await prepareRecovery('sync', [], { ...location, all: true, retireUnselectedTargets: true,
      preferences: emptyTargetPolicy, resetInvalidPreferences: true });
    onTestFinished(() => plan.context.dispose());
    expect(plan.receipt.blockers).toEqual([]);
    const edited = Buffer.concat([invalidTargetPolicy, Buffer.from('\n')]);
    await fs.writeFile(file, edited);

    expect(await executeRecovery(plan)).toMatchObject({ ok: false, preferencesChanged: false, outputsMayHaveChanged: false,
      blockers: [expect.objectContaining({ code: 'operationReviewStale' })] });
    expect(await fs.readFile(file)).toEqual(edited);
    expect(await fs.readFile(skill)).toEqual(before);
  });

  it.each([false, true])('applies empty targets without creating preferences in a fresh AW_HOME (yes=%s)', async (yes) => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const options = { cwd: layout.fixtureCwd, env };
    const file = await resolvePreferencesPath({ ...options, scope: 'user' });
    expect(await fs.pathExists(file)).toBe(false);

    const applied = await runCliEntry(['target', 'set', '--none', '--apply', '--json', ...(yes ? ['--yes'] : [])], options);
    const result = applied.parseJsonStdout<CommandResult<Record<string, unknown>>>();
    expect({ exitCode: applied.exitCode, result }).toMatchObject({
      exitCode: 0, result: { status: 'success', data: {
        preferencesChanged: false, outputsMayHaveChanged: false, selection: { preferences: 'absent' },
      } },
    });
    expect(result.diagnostics.map(({ code }) => code)).not.toContain('deploymentPreferencesUnavailable');
    expect(await fs.pathExists(file)).toBe(false);
  });

  it('confirms a declared absent OpenCode User Skill, repairs its owned bytes, then settles without writes', async () => {
    const value = await fixture(false, ['opencode'], { a: [], b: ['a'] });
    const request = { ...value.options, context: 'project' as const, targets: ['opencode'] };
    await setTargets({ ...request, scope: 'user' }, ['opencode']);
    const user = path.join(value.nativeSkill('opencode', 'user', 'a'), 'SKILL.md');
    const project = path.join(value.nativeSkill('opencode', 'project', 'b'), 'SKILL.md');
    const duplicate = value.nativeSkill('opencode', 'project', 'a');
    const intentPaths = await Promise.all((['user', 'project'] as const).map((scope) => resolveIntentPath({ ...request, scope })));
    const beforeIntents = await Promise.all(intentPaths.map((file) => fs.readFile(file)));
    const sync = (yes: boolean) => runPublicLifecycle('sync', ['team/b'], { ...request, yes });
    const blocked = await sync(false);
    expect(blocked.status, JSON.stringify(blocked.diagnostics)).toBe('blocked');
    expect(blocked.data).toMatchObject({ confirmation: { required: true, effects: expect.arrayContaining([
      expect.objectContaining({ actionLevel: 'install-declared-user', impact: 'user-wide',
        subject: { pluginId: 'team/a', target: 'opencode', scope: 'user' } }),
    ]) }, changes: { requirements: 'none', preferences: 'none', config: 'none', outputs: 'none' } });
    expect(await Promise.all([user, project, duplicate].map((file) => fs.pathExists(file)))).toEqual([false, false, false]);

    const applied = await sync(true);
    expect(applied.status, JSON.stringify(applied.diagnostics)).toBe('success');
    expect(await Promise.all([user, project, duplicate].map((file) => fs.pathExists(file)))).toEqual([true, true, false]);
    const healthy = await fs.readFile(user);
    await fs.appendFile(user, '\nlocally changed Skill\n');
    const repair = await sync(false);
    expect(repair.status, JSON.stringify(repair.diagnostics)).toBe('blocked');
    expect(repair.data).toMatchObject({ confirmation: { required: true, effects: expect.arrayContaining([
      expect.objectContaining({ actionLevel: 'repair-damaged' }),
    ]) } });
    expect(await fs.readFile(user)).not.toEqual(healthy);
    const repaired = await sync(true);
    expect(repaired.status, JSON.stringify(repaired.diagnostics)).toBe('success');
    expect(await fs.readFile(user)).toEqual(healthy);
    const settled = await sync(false);
    expect(settled.status, JSON.stringify(settled.diagnostics)).toBe('success');
    expect(settled.data).toMatchObject({ confirmation: { required: false }, changes: { outputs: 'none' },
      nodeResults: expect.arrayContaining([expect.objectContaining({ providerKey: 'opencode:project:team/b', execution: 'no-op' })]) });
    expect(await Promise.all(intentPaths.map((file) => fs.readFile(file)))).toEqual(beforeIntents);
  }, 30000);

  it.each([true, false])('places a four-level OpenCode dependency chain without writing personal sibling roots (direct declaration=%s)', async (direct) => {
    const graph = { a: ['b'], b: ['c'], c: ['d'], d: [], s: [], u: ['c', 's'], v: ['c'] };
    const value = await fixture(false, ['opencode'], graph);
    const user = { ...value.options, scope: 'user' as const };
    const project = { ...value.options, scope: 'project' as const };
    for (const [location, roots] of [[user, ['d', 'u', 'v', ...(direct ? ['c'] : [])]], [project, ['a', 'd']]] as const) {
      const intent = await observeIntent(location);
      if (intent.state !== 'valid') throw new Error('Expected a valid fixture Intent');
      await writeIntent(location, { ...intent.value, roots: roots.map(name => ({ pluginId: `team/${name}` })) });
    }
    await setTargets(user, ['opencode']);
    const initial = await runPublicLifecycle('sync', ['team/d'], { ...value.options, context: 'user' });
    expect(initial.status, JSON.stringify(initial.diagnostics)).toBe('success');
    const request = { ...value.options, context: 'project' as const };
    const providerScope = direct ? 'user' : 'project';
    const status = await runPublicPluginStatus(['team/a'], request);
    expect(status.data).toMatchObject({ inventory: [{ targetResults: [{ dependencies: [
      { pluginId: 'team/b', providerScope: 'project' }, { pluginId: 'team/c', providerScope: providerScope },
      { pluginId: 'team/d', providerScope: providerScope },
    ] }] }] });
    const positions = async () => {
      const placements: string[] = [];
      for (const scope of ['user', 'project'] as const) {
        for (const name of Object.keys(graph)) {
          if (await fs.pathExists(value.nativeSkill('opencode', scope, name))) placements.push(`${name}@${scope}`);
        }
      }
      return placements.sort();
    };
    const sync = (yes: boolean, rebuild = false) => runPublicLifecycle('sync', ['team/a'], { ...request, yes, rebuild });
    const review = await sync(false);
    if (direct) {
      expect(review.status).toBe('blocked');
      expect(review.data).toMatchObject({ confirmation: { required: true, effects: expect.arrayContaining([
        expect.objectContaining({ actionLevel: 'install-declared-user', affectedLocalConsumers: expect.arrayContaining(['team/u', 'team/v']) }),
      ]) } });
      expect(await positions()).toEqual(['d@user']);
    }
    const applied = direct ? await sync(true) : review;
    expect(applied.status, JSON.stringify(applied.diagnostics)).toBe('success');
    const expected = ['a@project', 'b@project', `c@${providerScope}`, 'd@user', ...(direct ? [] : ['d@project'])].sort();
    expect(await positions()).toEqual(expected);
    const stamp = async (name: string, scope: 'user' | 'project') => {
      const file = path.join(value.nativeSkill('opencode', scope, name), 'SKILL.md');
      const stat = await fs.stat(file, { bigint: true });
      return [stat.ino, stat.mtimeNs];
    };
    const dependencyStamps = () => Promise.all([stamp('b', 'project'), stamp('c', providerScope), stamp('d', providerScope)]);
    const healthy = await dependencyStamps();
    const repeated = await sync(false);
    expect(repeated.status).toBe('success');
    expect(repeated.data).toMatchObject({ changes: { outputs: 'none' } });
    expect(await dependencyStamps()).toEqual(healthy);
    const rebuilt = await sync(true, true);
    expect(rebuilt.status, JSON.stringify(rebuilt.diagnostics)).toBe('success');
    expect(rebuilt.data).toMatchObject({ nodeResults: expect.arrayContaining([
      expect.objectContaining({ providerKey: 'opencode:project:team/a', execution: 'applied' }),
    ]) });
    expect(await dependencyStamps()).toEqual(healthy);
    expect(await positions()).toEqual(expected);
  }, 60000);

  it.each([false, true])('keeps exact TUI pairs and their provider in Review and recovery (provider excluded=%s)', async (blocked) => {
    const value = await fixture(false, ['opencode', 'generic'], { a: ['d'], b: [], d: [] });
    const project = { ...value.options, scope: 'project' as const };
    const intent = await observeIntent(project);
    if (intent.state !== 'valid') throw new Error('fixtureIntentMissing');
    await writeIntent(project, { ...intent.value, roots: [{ pluginId: 'team/a' }, { pluginId: 'team/b' }] });
    const exclusions = [{ plugin: 'team/a', target: 'generic' }, { plugin: 'team/b', target: 'opencode' }] as const;
    const policy: DeploymentPreferences = { schemaVersion: 2, kind: 'aw-deployment-preferences',
      targets: ['opencode', 'generic', 'grok'], exclusions: [...exclusions] };
    await writePreferences(project, { ...policy,
      exclusions: [...exclusions, ...(blocked ? [{ plugin: 'team/d', target: 'opencode' as const }] : [])] });
    const tui = new TuiController(createTuiControllerDependencies(createCliExecutionContext({ ...value.options, interactive: false })));
    onTestFinished(() => tui.dispose());
    const pairs = [{ pluginId: 'team/a', agent: 'opencode' }, { pluginId: 'team/b', agent: 'generic' }] as const;
    const prepare = async (exact: Array<{ pluginId: string; agent: 'opencode' | 'generic' | 'grok' }>) => {
      const reviewed = await tui.prepareScopedTask({ kind: 'recovery', command: 'sync', scope: 'project',
        selectors: exact.map((pair) => pair.pluginId), targets: exact.map((pair) => pair.agent), exactTargets: exact,
      });
      if (reviewed.kind !== 'recovery') throw new Error('Expected recovery Review');
      return reviewed;
    };
    const review = await prepare([...pairs]);
    const executed = await tui.executeScopedTask(review);
    if (executed.kind !== 'recovery') throw new Error('Expected recovery receipt');
    const keys = (receipt: RecoveryReceipt) => receipt.targetResults.map((item) => [item.pluginId, item.agent, item.scope]);
    const expected = [
      ...(!blocked ? [['team/d', 'opencode', 'project']] : []),
      ['team/a', 'opencode', 'project'], ['team/b', 'generic', 'project'],
    ];
    expect(keys(review.plan.receipt)).toEqual(expected);
    expect(keys(executed.receipt)).toEqual(expected);
    const history = tui.listOperationHistory();
    expect(history).toHaveLength(1);
    expect(tui.getOperationDiagnostic(history[0]!.recordId)?.targets.map((item) => [item.pluginId, item.platform, item.scope])).toEqual(expected);
    expect(executed.receipt.targetResults.at(-1)).toMatchObject({ execution: 'applied', observation: 'verified' });
    await expect(fs.readFile(path.join(value.projectRoot, 'b', 'SKILL.md'), 'utf8')).resolves.toContain('Use b.');
    expect(executed.receipt.ok).toBe(!blocked);
    const remaining = executed.receipt.remainingTargets.map(({ pluginId, agent, scope }) => ({ pluginId, agent, scope }));
    expect(remaining).toEqual(blocked ? [{ ...pairs[0], scope: 'project' }] : []);
    if (blocked) {
      expect(executed.receipt.targetResults[0]).toMatchObject({ execution: 'not-run', observation: 'unknown', content: 'unknown',
        blockers: [expect.objectContaining({ code: 'dependencyExcluded', pluginId: 'team/d' })] });
      expect(executed.receipt.recoveryActions).toEqual([
        'aw target include team/d --target opencode', expect.stringContaining('only the Project location for team/a on opencode'),
      ]);
      const cli = await runPublicLifecycle('sync', ['team/a'], { ...value.options, context: 'user', targets: ['opencode'] });
      expect(cli).toMatchObject({ status: 'blocked', data: { changes: { preferences: 'none', outputs: 'none' },
        remainingTargets: [{ pluginId: 'team/a', target: 'opencode', scope: 'user' }] }, nextActions: [
        { argv: ['aw', 'target', 'include', 'team/d', '--target', 'opencode'] },
        { argv: ['aw', 'plugin', 'sync', 'team/a', '--context', 'user', '--target', 'opencode'] },
      ] });
      // The other exact pair remains independently complete while this exclusion still exists.
      expect(await tui.executeScopedTask(await prepare([pairs[1]]))).toMatchObject({ receipt: { ok: true } });
      await writePreferences(project, policy);
      const retry = await prepare([pairs[0]]);
      const recovered = await tui.executeScopedTask(retry);
      expect(recovered).toMatchObject({ kind: 'recovery', receipt: { ok: true, remainingTargets: [],
        targetResults: [
          { pluginId: 'team/d', agent: 'opencode', scope: 'project', requiredBy: ['team/a'], relation: 'dependency' },
          { pluginId: 'team/a', agent: 'opencode', scope: 'project' },
        ] } });
    } else {
      const skipped = await prepare([{ pluginId: 'team/b', agent: 'grok' }, { pluginId: 'team/a', agent: 'generic' }]);
      expect(await tui.executeScopedTask(skipped)).toMatchObject({ receipt: { ok: true, remainingTargets: [],
        targetResults: [
          { pluginId: 'team/b', agent: 'grok', satisfaction: 'unsupported', execution: 'no-op' },
          { pluginId: 'team/a', agent: 'generic', satisfaction: 'excluded', execution: 'no-op' },
        ] } });
    }
    expect(await fs.pathExists(value.nativeSkill('opencode', 'user', 'a'))).toBe(false);
  }, 30000);
  // Public receipts must identify the saved scope and digest, independently of output execution.
  it.each(['user', 'project'] as const)('reports the saved %s Intent after initial install, add, no-op and remove', async (scope) => {
    const value = await fixture();
    const location = { ...value.options, scope };
    const other = { ...value.options, scope: scope === 'user' ? 'project' as const : 'user' as const };
    const otherBefore = await observeIntent(other);
    await fs.remove(await resolveIntentPath(location));
    const root = scope === 'user' ? 'team/a' : 'team/b';
    const installed = await runRecovery('install', [root], location);
    expect(installed.ok).toBe(true);
    expect(installed.declarationChanged).toBe(true);
    await expectSavedIntent(installed, location);
    const added = await runRecovery('install', ['team/d'], location);
    expect(added.ok).toBe(true);
    expect(added.declarationChanged).toBe(true);
    await expectSavedIntent(added, location);
    expect(added.intent.roots).toEqual([root, 'team/d']);
    const unchanged = await runRecovery('install', ['team/d'], location);
    expect(unchanged.ok).toBe(true);
    expect(unchanged.declarationChanged).toBe(false);
    expect(unchanged.intent).toEqual(added.intent);
    const removed = await runRecovery('uninstall', ['team/d'], { ...location, force: true });
    expect(removed.ok).toBe(true);
    expect(removed.declarationChanged).toBe(true);
    await expectSavedIntent(removed, location);
    expect(removed.intent.roots).toEqual([root]);
    expect(removed.intent.digest).not.toBe(added.intent.digest);
    expect(await observeIntent(other)).toEqual(otherBefore);
  }, 30000);

  // Test Value Gate: a real script cannot publish a consumer after invalidating a reused provider;
  // an authorized, verified retirement alone must leave the provider usable.
  it('publishes two independent generic Skills concurrently and returns their reviewed order', async () => {
    const value = await fixture(false, ['generic'], { a: [], b: [] });
    const plan = await prepareRecovery('install', ['team/a', 'team/b'], { ...value.options, scope: 'user', context: 'user' });
    const order = plan.receipt.requestedTargets.map((item) => item.pluginId);
    const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
    const copy = fs.copy.bind(fs);
    const entered = new Set<string>();
    let deadlineExpired = false;
    let release!: () => void;
    const bothEntered = new Promise<void>((resolve) => { release = resolve; });
    let overlapped = false;
    const copied = vi.spyOn(fs, 'copy').mockImplementation(async (source: string, destination: string, options?: fs.CopyOptions) => {
      if (path.basename(path.dirname(destination)).startsWith('.aw-portable-stage-')) {
        entered.add(path.basename(destination));
        if (entered.size === 2) { overlapped = !deadlineExpired; release(); }
        await bothEntered;
      }
      await copy(source, destination, options);
    });
    const deadline = setTimeout(() => { deadlineExpired = true; release(); }, 5_000);
    try {
      const receipt = await executeRecovery(plan);
      expect(receipt.ok, JSON.stringify(receipt.errors)).toBe(true);
      expect(overlapped).toBe(true);
      expect(receipt.targetResults.map((item) => item.pluginId)).toEqual(order);
      for (const name of ['a', 'b']) {
        await expect(fs.readFile(path.join(value.userRoot, name, 'SKILL.md'), 'utf8')).resolves.toContain(`Use ${name}.`);
        await expect(fs.pathExists(path.join(value.userRoot, name, SKILL_OWNER_MARKER))).resolves.toBe(true);
      }
    } finally { clearTimeout(deadline); release(); copied.mockRestore(); parallelism.mockRestore(); }
  }, 30000);

  it('distinguishes a waiting consumer from ready generic targets queued behind a writer', async () => {
    const value = await fixture(false, ['generic'], { a: ['d'], b: [], c: [], d: [], e: [] });
    const plan = await prepareRecovery('install', ['team/a', 'team/c', 'team/e'], { ...value.options, scope: 'user', context: 'user' });
    const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(1);
    const copy = fs.copy.bind(fs);
    const firstWriter = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const started: string[] = [];
    const copied = vi.spyOn(fs, 'copy').mockImplementation(async (source: string, destination: string, options?: fs.CopyOptions) => {
      if (path.basename(path.dirname(destination)).startsWith('.aw-portable-stage-')) {
        started.push(path.basename(destination));
        if (started.length === 1) {
          firstWriter.resolve();
          await releaseFirst.promise;
        }
      }
      return copy(source, destination, options);
    });
    const progress = vi.fn<NonNullable<RebuildCommandRuntime['onInstallProgress']>>();
    const execution = executeRecovery(plan, { runtime: { onInstallProgress: progress } });
    try {
      await Promise.race([firstWriter.promise, execution]);
      expect(started).toHaveLength(1);
      expect(started[0]).not.toBe('a');
      expect(progress.mock.lastCall?.[0]).toEqual({ completed: 0, running: 1, waitingForDependencies: 1, waiting: 2 });
      releaseFirst.resolve();
      const receipt = await execution;
      expect(receipt.ok, JSON.stringify(receipt.errors)).toBe(true);
      expect(started).toHaveLength(4);
      expect(started.indexOf('d')).toBeLessThan(started.indexOf('a'));
      expect(progress.mock.lastCall?.[0]).toEqual({ completed: 4, running: 0, waitingForDependencies: 0, waiting: 0 });
    } finally {
      releaseFirst.resolve();
      await execution.catch(() => {});
      copied.mockRestore();
      parallelism.mockRestore();
    }
  }, 30000);

  it('installs a Project root once over an existing User Skill dependency', async () => {
    const value = await fixture(false, ['opencode']);
    const user = { ...value.options, scope: 'user' as const, context: 'user' as const };
    const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
    await fs.remove(await resolveIntentPath(project));
    await setTargets(user, ['opencode']);
    expect((await runRecovery('sync', ['team/a'], user)).ok).toBe(true);
    const receipt = await runRecovery('install', ['team/b'], project);
    expect(receipt.ok, JSON.stringify(receipt.targetResults.map((target) => [target.pluginId, target.scope, target.blockers]))).toBe(true);
    expect(receipt.targetResults.map((target) => [target.pluginId, target.scope])).toEqual([['team/b', 'project']]);
    expect(await fs.pathExists(value.nativeSkill('opencode', 'project', 'd'))).toBe(false);
    expect(await readRecoveryStatus(project)).toMatchObject({ allSatisfied: true, inSync: true });
    const personalSkill = path.join(value.nativeSkill('opencode', 'user', 'd'), 'SKILL.md');
    await fs.appendFile(personalSkill, '\nUser drift.\n');
    const status = await runPublicPluginStatus(['team/b'], { ...project, targets: ['opencode'] });
    expect(status.data.inventory).toMatchObject([{ pluginId: 'team/b', targetResults: [{
      own: { alignment: { outputHealth: 'intact' } }, dependencies: [{
        pluginId: 'team/d', providerScope: 'user', assessment: { alignment: { outputHealth: 'damaged' } },
      }],
    }] }]);
    const withheld = await runPublicLifecycle('sync', ['team/b'], { ...project, yes: false, targets: ['opencode'] });
    expect(withheld).toMatchObject({ status: 'blocked', data: { changes: { outputs: 'none' },
      confirmation: { required: true, effects: expect.arrayContaining([expect.objectContaining({
        actionLevel: 'repair-damaged', subject: { pluginId: 'team/d', scope: 'user', target: 'opencode' },
        affectedLocalConsumers: ['team/a'],
      })]) } } });
    expect(await runRecovery('sync', ['team/b'], { ...project, yes: false })).toMatchObject({
      ok: false, outputsMayHaveChanged: false, blockers: [expect.objectContaining({ code: 'confirmationRequired' })],
    });
    expect(await fs.readFile(personalSkill, 'utf8')).toContain('User drift.');
    const repaired = await runRecovery('sync', ['team/b'], project);
    expect(repaired).toMatchObject({ ok: true, allSatisfied: true, inSync: true });
    expect(repaired.targetResults.map(({ pluginId, scope }) => [pluginId, scope])).toEqual([
      ['team/d', 'user'], ['team/b', 'project'],
    ]);
    expect(await fs.readFile(personalSkill, 'utf8')).not.toContain('User drift.');
    expect(await fs.pathExists(value.nativeSkill('opencode', 'project', 'd'))).toBe(false);
    const foreign = path.join(value.nativeSkill('opencode', 'project', 'd'), 'foreign.txt');
    await fs.outputFile(foreign, 'Keep my project package.');
    const conflict = await runRecovery('sync', ['team/b'], project);
    expect(conflict.targetResults.find((target) => target.pluginId === 'team/b')?.blockers).toContainEqual(
      expect.objectContaining({ code: 'deploymentOwnershipConflict', subject: { pluginId: 'team/d', scope: 'project', target: 'opencode' } }));
    expect(await fs.readFile(foreign, 'utf8')).toBe('Keep my project package.');
  }, 30000);

  it('reuses installed User Skills on separate native layouts and retires an owned Project duplicate on sync', async () => {
    const value = await fixture(false, ['opencode'], { b: ['c'], a: ['c'], c: ['d'], d: [] });
    const user = { ...value.options, scope: 'user' as const, context: 'user' as const };
    const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
    await setTargets(user, ['opencode']);
    const userSkill = value.nativeSkill('opencode', 'user', 'd');
    const projectSkill = value.nativeSkill('opencode', 'project', 'd');
    // Neither c nor d is a declared User root. Their first delivery belongs to the selected Project.
    expect(await runRecovery('sync', ['team/b'], project)).toMatchObject({ ok: true, blockers: [], errors: [] });
    expect(await fs.pathExists(userSkill)).toBe(false);
    expect(await fs.pathExists(projectSkill)).toBe(true);
    expect((await runRecovery('sync', ['team/a'], user)).ok).toBe(true);
    const before = await readRecoveryStatus(project);
    expect(before.extraObserved).toContainEqual(expect.objectContaining({ pluginId: 'team/d', agent: 'opencode', scope: 'project' }));
    for (const selection of [[], ['team/b']]) {
      const query = await runPublicPluginStatus(selection, project);
      const root = query.data.inventory?.find((item) => item.pluginId === 'team/b')?.targetResults
        .find((item) => item.target === 'opencode');
      expect(root?.surplusCopies).toContainEqual(expect.objectContaining({ pluginId: 'team/d', physicalScope: 'project' }));
      expect(query.nextActions.filter((action) => action.kind === 'command')).toEqual([expect.objectContaining({
        argv: ['aw', 'plugin', 'sync', 'team/b', '--context', 'project', '--target', 'opencode'],
      })]);
    }
    await fs.appendFile(path.join(userSkill, 'SKILL.md'), '\nUser bytes need refreshing.\n');
    const failure = failNextPackagePublication(path.resolve(userSkill, '../..'));
    try {
      expect((await runRecovery('sync', [], project)).ok).toBe(false);
      expect(failure.failed()).toBe(true);
      expect(await fs.pathExists(projectSkill)).toBe(true);
      expect(await fs.pathExists(value.nativeSkill('opencode', 'project', 'c'))).toBe(true);
    } finally { failure.restore(); }
    const migrated = await runRecovery('sync', [], project);
    expect(migrated.ok, JSON.stringify(migrated.targetResults)).toBe(true);
    expect(await fs.pathExists(projectSkill)).toBe(false);
    expect(await fs.pathExists(value.nativeSkill('opencode', 'project', 'c'))).toBe(false);
    expect(await fs.pathExists(userSkill)).toBe(true);
    const after = await readRecoveryStatus(project);
    expect(after).toMatchObject({ allSatisfied: true, inSync: true });
    expect(after.observedTargets?.find((target) => target.pluginId === 'team/d')).toMatchObject({
      scope: 'user', requiredBy: ['team/a', 'team/b'],
    });
    const removed = await runRecovery('uninstall', ['team/a'], { ...project, scope: 'user' });
    expect(removed.ok, JSON.stringify(removed.errors)).toBe(true);
    expect(await fs.pathExists(projectSkill)).toBe(true);
    expect(await fs.pathExists(userSkill)).toBe(false);
    expect(await readRecoveryStatus(project)).toMatchObject({ allSatisfied: true, inSync: true });
  }, 30000);

  it('publishes a selected missing User provider first and retains it if its later Project replacement fails', async () => {
    const value = await fixture(false, ['opencode']);
    const project = { ...value.options, context: 'project' as const };
    await setTargets({ ...project, scope: 'user' }, ['opencode']);
    const userSkill = value.nativeSkill('opencode', 'user', 'd');
    const projectSkill = value.nativeSkill('opencode', 'project', 'd');
    // The first Review binds an absent, only transitively declared User dependency separately in each scope.
    expect(await runRecovery('sync', [], project)).toMatchObject({ ok: true, inSync: false });
    expect(await fs.pathExists(userSkill)).toBe(true);
    expect(await fs.pathExists(projectSkill)).toBe(true);
    // Once the personal package exists, the next Review can safely retire the owned duplicate.
    expect(await runRecovery('sync', [], project)).toMatchObject({ ok: true, inSync: true });
    expect(await fs.pathExists(userSkill)).toBe(true);
    expect(await fs.pathExists(projectSkill)).toBe(false);
    const failure = failNextPackagePublication(path.resolve(projectSkill, '../..'));
    try {
      const result = await runPublicLifecycle('remove', ['team/a'], { ...project, scope: 'user', yes: true });
      expect(result.status).not.toBe('success');
      expect(result.nextActions, JSON.stringify(result.diagnostics)).toContainEqual({ kind: 'manual', message: expect.stringContaining(
        'aw plugin remove team/d --only outputs --scope user --target opencode') });
      expect(failure.failed()).toBe(true);
      expect(await fs.pathExists(userSkill)).toBe(true);
      expect(await fs.pathExists(projectSkill)).toBe(false);
    } finally { failure.restore(); }
    expect((await runRecovery('sync', ['team/b'], project)).ok).toBe(true);
    expect(await fs.pathExists(projectSkill)).toBe(true);
    expect(await fs.pathExists(userSkill)).toBe(true);
    const cleanup = await runPublicLifecycle('remove', ['team/d'],
      { ...project, scope: 'user', only: 'outputs', targets: ['opencode'], yes: true });
    expect(cleanup.status, JSON.stringify(cleanup.diagnostics)).toBe('success');
    expect(await fs.pathExists(userSkill)).toBe(false);
    expect(await readRecoveryStatus(project)).toMatchObject({ inSync: true });
  }, 30000);

  // Test Value Gate: the public execution must create one shared dependency and preserve both declarations.
  it('repairs user providers before project consumers without a project dependency copy', async () => {
    const value = await fixture();
    const result = await runRecovery('sync', [], value.options);
    expect(result.errors).toEqual([]);
    expect(result.ok, JSON.stringify(result, null, 2)).toBe(true);
    expect(result.declarationChanged).toBe(false);
    await expectSavedIntent(result, { ...value.options, scope: 'project' });
    expect(await fs.pathExists(path.join(value.userRoot, 'a', 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(value.userRoot, 'd', 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(value.projectRoot, 'b', 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(value.projectRoot, 'd'))).toBe(false);
    expect(await observeIntent({ ...value.options, scope: 'project' })).toMatchObject({ value: { roots: [{ pluginId: 'team/b' }] } });
    const status = await readRecoveryStatus(value.options);
    expect(status.coverage.scopes).toEqual(['user', 'project']);
    expect(status.allSatisfied).toBe(true);
  }, 30000);

  // Test Value Gate: installing a Project dependency to User in project context must confirm
  // and retire its owned Project duplicate after verifying User, while preserving foreign copies.
  it('retires an owned Project dependency copy when installing it to User in project context and preserves foreign copies', async () => {
    const value = await fixture(false, ['opencode'], { b: ['d'], d: [] });
    const user = { ...value.options, scope: 'user' as const, context: 'project' as const };
    const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
    await fs.remove(await resolveIntentPath({ ...value.options, scope: 'user' }));
    await setTargets({ ...value.options, scope: 'user' }, ['opencode']);
    expect((await runRecovery('sync', ['team/b'], project)).ok).toBe(true);
    const userSkill = value.nativeSkill('opencode', 'user', 'd');
    const projectSkill = value.nativeSkill('opencode', 'project', 'd');
    expect(await fs.pathExists(userSkill)).toBe(false);
    expect(await fs.pathExists(projectSkill)).toBe(true);

    const withheld = await runPublicLifecycle('install', ['team/d'], { ...user, yes: false });
    expect(withheld.status, JSON.stringify(withheld.diagnostics)).toBe('blocked');
    expect(withheld.data).toMatchObject({
      changes: { requirements: 'none', outputs: 'none' },
      confirmation: { required: true, effects: expect.arrayContaining([expect.objectContaining({
        code: 'removeOwnedOutput', subject: { pluginId: 'team/d', target: 'opencode', scope: 'project' },
      })]) },
    });
    expect(await fs.pathExists(projectSkill)).toBe(true);

    const failure = failNextPackagePublication(path.resolve(userSkill, '../..'));
    try {
      const failed = await runPublicLifecycle('install', ['team/d'], { ...user, yes: true });
      expect(failed.status).not.toBe('success');
      expect(failure.failed()).toBe(true);
      expect(await fs.pathExists(projectSkill)).toBe(true);
    } finally { failure.restore(); }

    const installed = await runPublicLifecycle('install', ['team/d'], { ...user, yes: true });
    expect(installed.status, JSON.stringify(installed.diagnostics)).toBe('success');
    expect(await fs.pathExists(userSkill)).toBe(true);
    expect(await fs.pathExists(projectSkill)).toBe(false);
    expect(await readRecoveryStatus(project)).toMatchObject({ allSatisfied: true, inSync: true });

    // A foreign Project copy must never be deleted or block installing the User root.
    await fs.remove(path.resolve(userSkill, '../..'));
    await fs.remove(await resolveIntentPath({ ...value.options, scope: 'user' }));
    const foreign = path.join(path.resolve(projectSkill, '../..'), 'foreign.txt');
    await fs.outputFile(foreign, 'Keep foreign project copy.');
    const withForeign = await runPublicLifecycle('install', ['team/d'], { ...user, yes: true });
    expect(withForeign.status, JSON.stringify(withForeign.diagnostics)).toBe('success');
    expect(await fs.pathExists(userSkill)).toBe(true);
    expect(await fs.readFile(foreign, 'utf8')).toBe('Keep foreign project copy.');
  }, 30000);

  // Test Value Gate: syncing the User dependency directly, by exact project target, or via
  // user-scoped project sync must retire an owned Project duplicate and converge to inSync.
  it('retires an owned Project duplicate via direct dependency sync, exact project target sync, and user-scoped project sync', async () => {
    const value = await fixture(false, ['opencode'], { b: ['d'], d: [] });
    const userOnly = { ...value.options, scope: 'user' as const, context: 'user' as const };
    const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
    await fs.remove(await resolveIntentPath({ ...value.options, scope: 'user' }));
    await setTargets({ ...value.options, scope: 'user' }, ['opencode']);
    const userSkill = value.nativeSkill('opencode', 'user', 'd');
    const projectSkill = value.nativeSkill('opencode', 'project', 'd');
    const seedDuplicate = async () => {
      await fs.remove(await resolveIntentPath({ ...value.options, scope: 'user' }));
      await fs.remove(path.resolve(userSkill, '../..'));
      expect((await runRecovery('sync', ['team/b'], project)).ok).toBe(true);
      expect((await runPublicLifecycle('install', ['team/d'], { ...userOnly, yes: true })).status).toBe('success');
      expect(await fs.pathExists(userSkill)).toBe(true);
      expect(await fs.pathExists(projectSkill)).toBe(true);
      const before = await readRecoveryStatus(project);
      expect(before).toMatchObject({ inSync: false });
      expect(before.extraObserved).toContainEqual(expect.objectContaining({ pluginId: 'team/d', agent: 'opencode', scope: 'project' }));
    };

    // 1. Direct CLI sync of the moved User dependency in project context.
    await seedDuplicate();
    const directSync = await runPublicLifecycle('sync', ['team/d'], { ...project, scope: undefined, yes: true }, { directCli: true });
    expect(directSync.status, JSON.stringify(directSync.diagnostics)).toBe('success');
    expect(await fs.pathExists(projectSkill)).toBe(false);
    expect(await fs.pathExists(userSkill)).toBe(true);
    expect(await readRecoveryStatus(project)).toMatchObject({ allSatisfied: true, inSync: true });

    // 2. Exact project-scope target sync (TUI "同步当前项目的使用位置").
    await seedDuplicate();
    const exactSync = await runRecovery('sync', ['team/d'], {
      ...project, targets: ['opencode'],
      exactTargets: [{ pluginId: 'team/d', agent: 'opencode', scope: 'project' }],
    });
    expect(exactSync.ok, JSON.stringify(exactSync.errors)).toBe(true);
    expect(await fs.pathExists(projectSkill)).toBe(false);
    expect(await fs.pathExists(userSkill)).toBe(true);
    expect(await readRecoveryStatus(project)).toMatchObject({ allSatisfied: true, inSync: true });

    // 3. Full sync prepared with scope='user' in project context (TUI targets/agent sync).
    await seedDuplicate();
    const userScopedSync = await runRecovery('sync', [], { ...project, scope: 'user' });
    expect(userScopedSync.ok, JSON.stringify(userScopedSync.errors)).toBe(true);
    expect(await fs.pathExists(projectSkill)).toBe(false);
    expect(await fs.pathExists(userSkill)).toBe(true);
    expect(await readRecoveryStatus(project)).toMatchObject({ allSatisfied: true, inSync: true });
  }, 30000);

  // Test Value Gate: User install in project context must preserve a Project dependency still
  // required by a retained undeclared Project consumer.
  it('preserves a scoped Project dependency for a retained consumer on User install', async () => {
    const retainedFixture = await fixture(false, ['opencode'], { b: ['d'], c: ['x'], d: ['x'], x: [] }, (name, manifest) => {
      if (name === 'x') manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' } } };
    });
    const rUser = { ...retainedFixture.options, scope: 'user' as const, context: 'project' as const };
    const rProject = { ...retainedFixture.options, scope: 'project' as const, context: 'project' as const };
    await fs.remove(await resolveIntentPath({ ...retainedFixture.options, scope: 'user' }));
    await setTargets({ ...retainedFixture.options, scope: 'user' }, ['opencode']);
    expect((await runPublicLifecycle('install', ['team/b', 'team/c'], { ...rProject, yes: true })).status).toBe('success');
    expect((await runPublicLifecycle('remove', ['team/c'], { ...rProject, only: 'requirements', yes: true })).status).toBe('success');
    const projectX = path.resolve(retainedFixture.nativeSkill('opencode', 'project', 'x'), '../..');
    const projectD = path.resolve(retainedFixture.nativeSkill('opencode', 'project', 'd'), '../..');
    const userX = path.resolve(retainedFixture.nativeSkill('opencode', 'user', 'x'), '../..');
    expect((await runPublicLifecycle('install', ['team/d'], { ...rUser, yes: true })).status).toBe('success');
    expect(await fs.pathExists(userX)).toBe(true);
    expect(await fs.pathExists(projectD)).toBe(false);
    expect(await fs.pathExists(projectX)).toBe(true);
    expect((await runPublicLifecycle('install', ['team/c'], { ...rProject, only: 'requirements', yes: true })).status).toBe('success');
    const restoredC = await readRecoveryStatus(rProject);
    expect(restoredC.inventory?.find((root) => root.pluginId === 'team/c')?.targetResults[0]).toMatchObject({ content: 'satisfied', blockers: [] });
  }, 30000);

  // Test Value Gate: exact Project target sync must repair missing User dependencies across
  // alternate diamond paths before retiring Project copies.
  it('repairs missing diamond User dependencies during exact Project target sync', async () => {
    const diamond = await fixture(false, ['opencode'], { b: ['c', 'd'], c: ['e'], d: ['e'], e: [] });
    const dUserOnly = { ...diamond.options, scope: 'user' as const, context: 'user' as const };
    const dProject = { ...diamond.options, scope: 'project' as const, context: 'project' as const };
    await fs.remove(await resolveIntentPath({ ...diamond.options, scope: 'user' }));
    await setTargets({ ...diamond.options, scope: 'user' }, ['opencode']);
    expect((await runPublicLifecycle('install', ['team/b'], { ...dProject, yes: true })).status).toBe('success');
    expect((await runPublicLifecycle('install', ['team/c', 'team/d', 'team/e'], { ...dUserOnly, yes: true })).status).toBe('success');
    const userE = path.resolve(diamond.nativeSkill('opencode', 'user', 'e'), '../..');
    const projectD2 = path.resolve(diamond.nativeSkill('opencode', 'project', 'd'), '../..');
    await fs.remove(userE);
    const exactDiamond = await runRecovery('sync', ['team/d'], {
      ...dProject, targets: ['opencode'],
      exactTargets: [{ pluginId: 'team/d', agent: 'opencode', scope: 'project' }],
    });
    expect(exactDiamond.ok, JSON.stringify(exactDiamond.errors)).toBe(true);
    expect(await fs.pathExists(userE)).toBe(true);
    expect(await fs.pathExists(projectD2)).toBe(false);
  }, 30000);

  // Test Value Gate: an unreadable sibling dependency branch of a retained undeclared Project
  // consumer must fail closed and preserve its scoped Project dependency during User install.
  it('preserves a scoped Project dependency when a retained consumer has an unreadable sibling branch', async () => {
    const value = await fixture(false, ['opencode'], { b: ['d'], c: ['d', 'm'], d: ['x'], m: ['x'], x: [] }, (name, manifest) => {
      if (name === 'x' || name === 'm') manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' } } };
    });
    const user = { ...value.options, scope: 'user' as const, context: 'project' as const };
    const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
    await fs.remove(await resolveIntentPath({ ...value.options, scope: 'user' }));
    await setTargets({ ...value.options, scope: 'user' }, ['opencode']);
    const rootDir = (scope: 'user' | 'project', name: string) => path.resolve(value.nativeSkill('opencode', scope, name), '../..');
    expect((await runPublicLifecycle('install', ['team/b', 'team/c'], { ...project, yes: true })).status).toBe('success');
    expect((await runPublicLifecycle('remove', ['team/c'], { ...project, only: 'requirements', yes: true })).status).toBe('success');
    await fs.remove(rootDir('project', 'm'));

    const active = await resolveActiveCatalogGeneration({ sourceId: 'team', env: value.options.env });
    const failing = failDemandManifestRead(active.snapshotPath, 'm', 'recovery.plan');
    try {
      const installed = await runRecovery('install', ['team/d'], { ...user, yes: true }, failing.runtime);
      expect(installed.ok, JSON.stringify(installed.errors)).toBe(true);
      expect(failing.failed()).toBe(true);
      expect(await fs.pathExists(rootDir('project', 'x'))).toBe(true);
      expect(await fs.pathExists(rootDir('project', 'd'))).toBe(false);
    } finally { failing.restore(); }
  }, 30000);

  // Test Value Gate: exact Project target sync must expose a foreign Project copy conflict
  // during prepareRecovery Review even when the User provider itself is already healthy.
  it('surfaces a foreign Project copy conflict in prepareRecovery review for exact Project target sync', async () => {
    const value = await fixture(false, ['opencode'], { b: ['d'], d: [] });
    const userOnly = { ...value.options, scope: 'user' as const, context: 'user' as const };
    const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
    await fs.remove(await resolveIntentPath({ ...value.options, scope: 'user' }));
    await setTargets({ ...value.options, scope: 'user' }, ['opencode']);
    const projectDir = path.resolve(value.nativeSkill('opencode', 'project', 'd'), '../..');
    expect((await runPublicLifecycle('install', ['team/d'], { ...userOnly, yes: true })).status).toBe('success');
    expect((await runPublicLifecycle('install', ['team/b'], { ...project, yes: true })).status).toBe('success');
    await fs.outputFile(path.join(projectDir, 'foreign.txt'), 'Keep me');

    const plan = await prepareRecovery('sync', ['team/d'], {
      ...project, targets: ['opencode'],
      exactTargets: [{ pluginId: 'team/d', agent: 'opencode', scope: 'project' }],
    });
    try {
      expect(plan.blockExecution).toBe(true);
      expect(plan.receipt.blockers.length).toBeGreaterThan(0);
      const receipt = await executeRecovery(plan, { yes: true });
      expect(receipt.ok).toBe(false);
      expect(receipt.blockers.length).toBeGreaterThan(0);
    } finally { await plan.context.dispose(); }
  }, 30000);
});
