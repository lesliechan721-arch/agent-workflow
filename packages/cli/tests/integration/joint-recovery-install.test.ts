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
import { runCli } from '../../src/index.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { createCliExecutionContext } from '../../src/commands/runtime.js';
import { createTuiControllerDependencies } from '../../src/tui/controller-runtime.js';
import { TuiController } from '../../src/tui/controller.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { writeIntent, observeIntent, resolveIntentPath } from '../../src/intent/intent-store.js';
import { type RecoveryReceipt } from '../../src/recovery/receipt.js';
import { writePreferences, setTargets, type DeploymentPreferences } from '../../src/intent/deployment-preferences.js';
import { prepareRecovery, executeRecovery, runRecovery } from '../../src/lifecycle/operation.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import { fixture, failNextPackagePublication, expectSavedIntent } from '../helpers/joint-recovery-fixture.js';

describe('joint recovery through real Catalog and owned outputs', () => {
  beforeEach(() => { installNativeTestDiscovery(); });
  it('confirms a declared absent OpenCode User Skill, repairs its owned bytes, then settles without writes', async () => {
    const value = await fixture(false, ['opencode'], false, { a: [], b: ['a'] });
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
    const value = await fixture(false, ['opencode'], false, graph);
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
    const value = await fixture(false, ['opencode', 'generic'], false, { a: ['d'], b: [], d: [] });
    const project = { ...value.options, scope: 'project' as const };
    const intent = await observeIntent(project);
    if (intent.state !== 'valid') throw new Error('fixtureIntentMissing');
    await writeIntent(project, { ...intent.value, roots: [{ pluginId: 'team/a' }, { pluginId: 'team/b' }] });
    const exclusions = [{ plugin: 'team/a', target: 'generic' }, { plugin: 'team/b', target: 'opencode' }] as const;
    const policy: DeploymentPreferences = { schemaVersion: 2, kind: 'aw-deployment-preferences',
      targets: ['opencode', 'generic', 'cursor'], exclusions: [...exclusions] };
    await writePreferences(project, { ...policy,
      exclusions: [...exclusions, ...(blocked ? [{ plugin: 'team/d', target: 'opencode' as const }] : [])] });
    const tui = new TuiController(createTuiControllerDependencies(createCliExecutionContext({ ...value.options, interactive: false })));
    onTestFinished(() => tui.dispose());
    const pairs = [{ pluginId: 'team/a', agent: 'opencode' }, { pluginId: 'team/b', agent: 'generic' }] as const;
    const prepare = async (exact: Array<{ pluginId: string; agent: 'opencode' | 'generic' | 'cursor' }>) => {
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
      const skipped = await prepare([{ pluginId: 'team/b', agent: 'cursor' }, { pluginId: 'team/a', agent: 'generic' }]);
      expect(await tui.executeScopedTask(skipped)).toMatchObject({ receipt: { ok: true, remainingTargets: [],
        targetResults: [
          { pluginId: 'team/b', agent: 'cursor', satisfaction: 'unsupported', execution: 'no-op' },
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
  it.each([
    ['first Project install', 'bytes'],
    ['sync with a retiring Skill', 'bytes'],
    ['rebuild with a retiring Skill', 'bytes'],
    ['sync with a retired Skill reoccupied', 'retired'],
    ['sync with a clean retirement', 'none'],
    ['first Project install with a provider owner read failure', 'read failure'],
  ] as const)('validates User provider outputs at publication after %s', async (operation, mutation) => {
    const firstInstall = operation.startsWith('first Project install');
    const value = await fixture(false, ['generic'], ['b'], { a: [], b: ['d'], d: [], q: [] },
      mutation === 'bytes' || mutation === 'retired' ? { consumer: 'b', provider: 'd', replaceRetired: mutation === 'retired' } : undefined);
    const user = { ...value.options, context: 'user' as const, scope: 'user' as const, targets: ['generic'] };
    const project = { ...value.options, context: 'project' as const, scope: 'project' as const, targets: ['generic'] };
    for (const location of [user, project]) {
      const observed = await observeIntent(location);
      if (observed.state !== 'valid') throw new Error('Expected a saved Intent.');
      const names = location.scope === 'user' ? ['d'] : firstInstall ? [] : ['b', 'q'];
      await writeIntent(location, { ...observed.value, roots: names.map((name) => ({ pluginId: `team/${name}` })) });
    }
    const refreshProvider = async (addOld: boolean) => {
      const root = path.join(value.source, 'plugins', 'd');
      for (const subtree of ['skills', 'generic/skills']) {
        const old = path.join(root, subtree, 'retiring-skill');
        if (addOld) {
          await fs.copy(path.join(root, subtree, 'd'), old);
          await fs.writeFile(path.join(old, 'SKILL.md'), '---\nname: retiring-skill\ndescription: Old provider output\n---\nPreviously shipped.\n');
        } else {
          await fs.remove(old);
          await fs.appendFile(path.join(root, subtree, 'd', 'README.md'), 'Now updated.\n');
        }
      }
      const manifestPath = path.join(value.source, 'catalog-manifest.json');
      const manifest = await fs.readJson(manifestPath);
      const entry = await createCatalogManifestV7Entry(await readPluginManifest(root, { mode: 'bundle' }), root);
      await fs.writeJson(manifestPath, { ...manifest, entries: manifest.entries.map((item: typeof entry) =>
        item.name === entry.name ? entry : item) });
      await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: user.cliVersion, env: user.env });
    };
    if (!firstInstall) await refreshProvider(true);
    expect((await runPublicLifecycle('sync', ['team/d'], user)).status).toBe('success');
    const providerFile = path.join(value.userRoot, 'd', 'README.md');
    const retired = path.join(value.userRoot, 'retiring-skill');
    if (!firstInstall) {
      await expect(fs.pathExists(path.join(retired, 'SKILL.md'))).resolves.toBe(true);
      await refreshProvider(false);
    }

    const marker = path.join(value.userRoot, 'd', SKILL_OWNER_MARKER);
    const owner = await fs.readFile(marker);
    const readFile = fs.readFile.bind(fs);
    const failure = mutation === 'read failure' ? vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]) === marker && await fs.pathExists(value.hookTrace)) {
        throw Object.assign(new Error('Provider owner read failed'), { code: 'EIO' });
      }
      return readFile(...args);
    }) : undefined;
    const result = await runPublicLifecycle(firstInstall ? 'install' : 'sync', ['team/b', 'team/q'],
      { ...project, rebuild: operation === 'rebuild with a retiring Skill' }).finally(() => failure?.mockRestore());
    expect(result.status, JSON.stringify(result.diagnostics)).toBe(mutation === 'none' ? 'success' : 'partial');
    expect(result.data.nodeResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/b', scope: 'project', ...(mutation === 'none'
        ? { execution: 'applied',
          postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) }) }
        : { execution: 'not-run', blockerCodes: ['operationReviewStale'] }) }),
      expect.objectContaining({ pluginId: 'team/q', scope: 'project', execution: 'applied',
        postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) }),
      }),
    ]));
    if (firstInstall) expect(result.data.nodeResults.map((target) => target.pluginId)).toEqual(['team/b', 'team/q']);
    await expect(fs.readFile(providerFile, 'utf8')).resolves.toBe(mutation === 'bytes' ? 'External bytes.'
      : firstInstall ? 'Use d.\n' : 'Use d.\nNow updated.\n');
    if (firstInstall) await expect(fs.readFile(marker)).resolves.toEqual(owner);
    await expect(fs.pathExists(path.join(retired, 'SKILL.md'))).resolves.toBe(false);
    if (mutation === 'retired') await expect(fs.readFile(path.join(retired, 'README.md'), 'utf8')).resolves.toBe('External bytes.');
    else await expect(fs.pathExists(retired)).resolves.toBe(false);
    await expect(fs.pathExists(path.join(value.projectRoot, 'b', 'SKILL.md'))).resolves.toBe(mutation === 'none');
    await expect(fs.readFile(path.join(value.projectRoot, 'q', 'SKILL.md'), 'utf8')).resolves.toContain('Use q.');
    await expect(fs.readFile(value.hookTrace, 'utf8')).resolves.toBe('{"plugin":"b","platform":"generic","scope":"project"}\n');
  }, 45000);

  it('retains changes made by a User provider script and blocks its consumer while an independent Skill publishes', async () => {
    const value = await fixture(false, ['generic'], ['d'], { a: [], b: ['d'], d: [], q: [] },
      { consumer: 'd', provider: 'd', scope: 'user' });
    const user = { ...value.options, context: 'user' as const, scope: 'user' as const };
    const project = { ...value.options, context: 'project' as const, scope: 'project' as const };
    const observed = await observeIntent(user);
    if (observed.state !== 'valid') throw new Error('Expected a saved Intent.');
    await writeIntent(user, { ...observed.value, roots: [{ pluginId: 'team/d' }] });
    await writeIntent(project, { ...observed.value, roots: [{ pluginId: 'team/b' }, { pluginId: 'team/q' }] });
    expect((await runPublicLifecycle('sync', ['team/d'], user)).status).toBe('success');
    await fs.writeFile(value.hookTrace, '');
    const marker = path.join(value.userRoot, 'd', SKILL_OWNER_MARKER);
    const owner = await fs.readFile(marker);

    const result = await runPublicLifecycle('sync', ['team/d', 'team/b', 'team/q'], project);
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('partial');
    expect(result.data.nodeResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/d', scope: 'user', execution: 'not-run', blockerCodes: ['operationReviewStale'] }),
      expect.objectContaining({ pluginId: 'team/b', scope: 'project', execution: 'not-run', blockerCodes: ['userProviderNotSatisfied'] }),
      expect.objectContaining({ pluginId: 'team/q', scope: 'project', execution: 'applied',
        postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) }),
      }),
    ]));
    await expect(fs.readFile(path.join(value.userRoot, 'd', 'README.md'), 'utf8')).resolves.toBe('External bytes.');
    await expect(fs.readFile(marker)).resolves.toEqual(owner);
    await expect(fs.pathExists(path.join(value.projectRoot, 'b'))).resolves.toBe(false);
    await expect(fs.readFile(path.join(value.projectRoot, 'q', 'SKILL.md'), 'utf8')).resolves.toContain('Use q.');
  }, 30000);

  it('publishes two independent generic Skills concurrently and returns their reviewed order', async () => {
    const value = await fixture(false, ['generic'], false, { a: [], b: [] });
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
    const value = await fixture(false, ['generic'], false, { a: ['d'], b: [], c: [], d: [], e: [] });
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
    const value = await fixture(false, ['opencode'], false, { b: ['c'], a: ['c'], c: ['d'], d: [] });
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

  it('runs a healthy shared provider hook for a selected User root, but skips it for Project-only sync', async () => {
    const value = await fixture(false, ['generic'], ['d']);
    const user = { ...value.options, context: 'user' as const, scope: 'user' as const, targets: ['generic'] };
    const project = { ...value.options, context: 'project' as const, targets: ['generic'] };
    expect((await runPublicLifecycle('sync', ['team/a'], user)).status).toBe('success');
    const providerFile = path.join(value.userRoot, 'd', 'README.md');
    const providerBytes = await fs.readFile(providerFile);
    const userOutput = path.join(value.userRoot, 'a');
    const projectOutput = path.join(value.projectRoot, 'b');
    const resetHooks = () => fs.writeFile(value.hookTrace, '');
    const hooks = async () => (await fs.readFile(value.hookTrace, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    await resetHooks();
    await fs.writeFile(value.hookFailure, 'd/generic/user');
    await fs.remove(userOutput);

    const projectOnly = await runPublicLifecycle('sync', ['team/b'], { ...project, yes: false });
    expect(projectOnly.status).toBe('success');
    expect(projectOnly.data.confirmation?.effects.filter((effect) => effect.code === 'runPreApply') ?? []).toEqual([]);
    await expect(fs.readFile(path.join(projectOutput, 'SKILL.md'), 'utf8')).resolves.toContain('Use b.');
    await expect(fs.pathExists(userOutput)).resolves.toBe(false);
    await expect(hooks()).resolves.toEqual([]);

    // In a multi-root request the exact pairs, including their scopes, determine which roots run.
    await fs.remove(projectOutput);
    const exact = await runRecovery('sync', ['team/a', 'team/b'], { ...project, yes: false,
      exactTargets: [{ pluginId: 'team/b', agent: 'generic', scope: 'project' }] });
    expect(exact.ok).toBe(true);
    await expect(hooks()).resolves.toEqual([]);
    await expect(fs.pathExists(userOutput)).resolves.toBe(false);
    await expect(fs.readFile(path.join(projectOutput, 'SKILL.md'), 'utf8')).resolves.toContain('Use b.');

    await fs.remove(projectOutput);
    const providerHook = [{ plugin: 'd', platform: 'generic', scope: 'user' }];
    for (const roots of [['team/a', 'team/b'], ['team/b', 'team/a']]) {
      const summary = await runPublicLifecycle('sync', roots, { ...project, yes: false });
      expect(summary.data.confirmation?.effects.filter((effect) => effect.code === 'runPreApply').map((effect) => effect.subject))
        .toEqual([{ pluginId: 'team/d', target: 'generic', scope: 'user' }]);
      await expect(hooks()).resolves.toEqual([]);

      const failed = await runPublicLifecycle('sync', roots, project);
      expect(failed.data.nodeResults).toEqual(expect.arrayContaining([
        expect.objectContaining({ pluginId: 'team/d', scope: 'user', execution: 'failed', blockerCodes: ['preApplyFailed'] }),
        expect.objectContaining({ pluginId: 'team/a', scope: 'user', execution: 'not-run', blockerCodes: ['dependencyApplyFailed'] }),
        expect.objectContaining({ pluginId: 'team/b', scope: 'project', execution: 'not-run', blockerCodes: ['userProviderNotSatisfied'] }),
      ]));
      await expect(hooks()).resolves.toEqual(providerHook);
      await expect(fs.pathExists(userOutput)).resolves.toBe(false);
      await expect(fs.pathExists(projectOutput)).resolves.toBe(false);
      await expect(fs.readFile(providerFile)).resolves.toEqual(providerBytes);
      await resetHooks();
    }

    await fs.remove(value.hookFailure);
    expect((await runPublicLifecycle('sync', ['team/a', 'team/b'], project)).status).toBe('success');
    await expect(hooks()).resolves.toEqual(providerHook);
    await expect(fs.readFile(path.join(userOutput, 'SKILL.md'), 'utf8')).resolves.toContain('Use a.');
    await expect(fs.readFile(path.join(projectOutput, 'SKILL.md'), 'utf8')).resolves.toContain('Use b.');
    await expect(fs.pathExists(path.join(value.projectRoot, 'd'))).resolves.toBe(false);

    expect((await runPublicLifecycle('install', ['team/d'], { ...value.options,
      context: 'user', scope: 'user', only: 'requirements' })).status).toBe('success');
    await resetHooks();
    const explicit = await runRecovery('sync', ['team/b', 'team/d'], { ...project,
      exactTargets: [{ pluginId: 'team/b', agent: 'generic', scope: 'project' }, { pluginId: 'team/d', agent: 'generic', scope: 'user' }] });
    expect(explicit.ok).toBe(true);
    expect(explicit.targetResults.find((target) => target.pluginId === 'team/d')).toMatchObject({ relation: 'root', scope: 'user' });
    await expect(hooks()).resolves.toEqual(providerHook);
  }, 30000);

  it.each(['whole Project diamond', 'exact second branch', 'diamond with a missing provider'] as const)('rechecks a changed User provider before Project writes from the %s', async (selection) => {
    const exact = selection === 'exact second branch';
    const missing = selection === 'diamond with a missing provider';
    const value = await fixture(false, ['generic'], exact ? ['b'] : ['b', 'd'],
      { a: ['d'], b: ['d'], d: [], q: [], r: ['a', 'b'] }, { consumer: 'b', provider: 'd' });
    for (const scope of ['user', 'project'] as const) {
      const location = { ...value.options, scope };
      const observed = await observeIntent(location);
      if (observed.state !== 'valid') throw new Error('Expected a saved Intent.');
      await writeIntent(location, { ...observed.value, roots: (scope === 'user' ? ['d'] : ['r', 'q']).map((name) => ({ pluginId: `team/${name}` })) });
    }
    const user = { ...value.options, context: 'user' as const, scope: 'user' as const };
    const project = { ...value.options, context: 'project' as const };
    if (!missing) expect((await runRecovery('sync', ['team/d'], user)).ok).toBe(true);
    await fs.writeFile(value.hookTrace, '');
    const providerFile = path.join(value.userRoot, 'd', 'README.md');
    const providerMarker = path.join(value.userRoot, 'd', SKILL_OWNER_MARKER);
    const markerBytes = missing ? undefined : await fs.readFile(providerMarker);
    if (missing) await expect(fs.pathExists(providerFile)).resolves.toBe(false);

    const receipt = exact ? await runRecovery('sync', ['team/b', 'team/q'], { ...project, allowDependencySelectors: true,
      exactTargets: [{ pluginId: 'team/b', agent: 'generic', scope: 'project' }, { pluginId: 'team/q', agent: 'generic', scope: 'project' }] })
      : await runRecovery('sync', ['team/r', 'team/q'], project);
    expect(receipt.ok).toBe(false);
    expect(receipt.targetResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/b', scope: 'project', execution: 'not-run',
        blockers: expect.arrayContaining([expect.objectContaining({ code: 'operationReviewStale' })]) }),
      expect.objectContaining({ pluginId: 'team/q', scope: 'project', execution: 'applied' }),
      ...(!exact ? [expect.objectContaining({ pluginId: 'team/r', scope: 'project', execution: 'not-run',
        blockers: expect.arrayContaining([expect.objectContaining({ code: 'dependencyApplyFailed' })]) })] : []),
    ]));
    if (exact) expect(receipt.targetResults.map((target) => target.pluginId)).toEqual(['team/d', 'team/b', 'team/q']);
    expect((await fs.readFile(value.hookTrace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)))
      .toEqual([...(missing ? [{ plugin: 'd', platform: 'generic', scope: 'user' }] : []),
        { plugin: 'b', platform: 'generic', scope: 'project' }]);
    await expect(fs.readFile(providerFile, 'utf8')).resolves.toBe('External bytes.');
    if (markerBytes) await expect(fs.readFile(providerMarker)).resolves.toEqual(markerBytes);
    else await expect(fs.readJson(providerMarker)).resolves.toMatchObject({ pluginId: 'team/d', scope: 'user' });
    for (const name of exact ? ['a', 'b', 'd', 'r'] : ['b', 'd', 'r']) await expect(fs.pathExists(path.join(value.projectRoot, name))).resolves.toBe(false);
    await expect(fs.readFile(path.join(value.projectRoot, 'q', 'SKILL.md'), 'utf8')).resolves.toContain('Use q.');
  }, 30000);

});
