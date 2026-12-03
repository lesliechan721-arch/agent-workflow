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

  // Test Value Gate: a foreign replacement preserves prior Native output; an independent Native target can still finish.
  it('preserves prior Native outputs when a generic replacement conflicts and still permits safe work', async () => {
    const value = await fixture(false, ['generic', 'opencode', 'cursor'], ['d']);
    await setTargets({ ...value.options, scope: 'user' }, ['opencode']);
    const initial = await runRecovery('sync', [], value.options);
    expect(initial.ok, JSON.stringify(initial)).toBe(true);
    const oldUser = path.join(value.nativeSkill('opencode', 'user', 'a'), 'SKILL.md');
    const oldProject = path.join(value.nativeSkill('opencode', 'project', 'b'), 'SKILL.md');
    const oldDependencyPaths = (['user', 'project'] as const).map((scope) => path.join(value.nativeSkill('opencode', scope, 'd'), 'SKILL.md'));
    const oldDependencyBytes = await Promise.all(oldDependencyPaths.map((file) => fs.readFile(file)));
    const oldContents = await Promise.all([fs.readFile(oldUser, 'utf8'), fs.readFile(oldProject, 'utf8')]);
    const foreignUser = path.join(value.userRoot, 'a', 'SKILL.md');
    const foreignProject = path.join(value.projectRoot, 'b', 'SKILL.md');
    await fs.outputFile(foreignUser, 'Foreign User replacement.');
    await fs.outputFile(foreignProject, 'Foreign Project replacement.');
    await setTargets({ ...value.options, scope: 'user' }, ['generic']);
    const conflicted = await runRecovery('sync', [], { ...value.options, retireUnselectedTargets: true });
    expect(conflicted.ok).toBe(false);
    expect(conflicted.errors.some((error) => error.code === 'portableOutputConflict')).toBe(true);
    expect(conflicted.outputsMayHaveChanged, JSON.stringify(conflicted)).toBe(true);
    expect(conflicted.targetResults).toContainEqual(expect.objectContaining({
      pluginId: 'team/d', agent: 'generic', scope: 'user', execution: 'applied',
      observation: 'verified', content: 'satisfied', blockers: [],
    }));
    await expect(fs.readFile(path.join(value.userRoot, 'd', 'SKILL.md'), 'utf8')).resolves.toContain('Use d.');
    expect(conflicted.targetResults).not.toContainEqual(expect.objectContaining({ agent: 'opencode', execution: 'applied' }));
    expect(await Promise.all(oldDependencyPaths.map((file) => fs.readFile(file)))).toEqual(oldDependencyBytes);
    await expect(fs.readFile(foreignUser, 'utf8')).resolves.toBe('Foreign User replacement.');
    expect(await Promise.all([fs.readFile(oldUser, 'utf8'), fs.readFile(oldProject, 'utf8')])).toEqual(oldContents);
    expect(await fs.readFile(foreignProject, 'utf8')).toBe('Foreign Project replacement.');

    await setTargets({ ...value.options, scope: 'user' }, ['generic', 'cursor']);
    const partial = await runRecovery('sync', [], { ...value.options, context: 'user', retireUnselectedTargets: true });
    expect(partial.ok).toBe(false);
    const safeOutput = path.join(value.nativeSkill('cursor', 'user', 'a'), 'SKILL.md');
    expect(await fs.pathExists(safeOutput)).toBe(true);
    expect(await fs.readFile(oldUser, 'utf8')).toBe(oldContents[0]);

    await setTargets({ ...value.options, scope: 'user' }, []);
    await runRecovery('sync', [], { ...value.options, retireUnselectedTargets: true });
    expect(await fs.pathExists(oldUser)).toBe(false);
    expect(await fs.pathExists(oldProject)).toBe(false);
    expect(await fs.pathExists(safeOutput)).toBe(false);
    expect(await fs.readFile(foreignUser, 'utf8')).toBe('Foreign User replacement.');
    expect(await fs.readFile(foreignProject, 'utf8')).toBe('Foreign Project replacement.');
    expect(await observeIntent({ ...value.options, scope: 'user' })).toMatchObject({ value: { roots: [{ pluginId: 'team/a' }] } });
  }, 30000);
  // Test Value Gate: scope switch hooks must run before deleting a working
  // provider, and failure must not prevent another target from switching.
  it('retains project providers when user preApply fails and switches an independent target once', async (test) => {
    const timing = createCommandTestTiming(test);
    const runtime = (commandSequence: number): RebuildCommandRuntime => ({
      debugLogger: { log: (event) => timing.commandEvent(commandSequence, event) },
    });
    const value = await timing.measure('fixture', 'provider switch', async () => {
      const value = await fixture(false, ['generic', 'opencode'], true);
      await writeIntent({ ...value.options, scope: 'user' }, { schemaVersion: 3, kind: 'aw-plugin-intents', sources: {}, roots: [] });
      await setTargets({ ...value.options, scope: 'user' }, ['generic', 'opencode']);
      return value;
    });
    expect((await timing.measure('command', 'initial sync', (sequence) =>
      runRecovery('sync', [], value.options, runtime(sequence)))).ok).toBe(true);
    const oldProvider = path.join(value.projectRoot, 'd', 'SKILL.md');
    const oldConsumer = path.join(value.projectRoot, 'b', 'SKILL.md');
    const projectNative = path.join(value.nativeSkill('opencode', 'project', 'b'), 'SKILL.md');
    const projectNativeBefore = await fs.readFile(projectNative);
    const oldContents = await Promise.all([fs.readFile(oldProvider, 'utf8'), fs.readFile(oldConsumer, 'utf8')]);
    const intentPath = await resolveIntentPath({ ...value.options, scope: 'user' });
    const intentBefore = await fs.readFile(intentPath);
    await fs.writeFile(value.hookTrace, '');
    const denied = await timing.measure('command', 'unauthorized install', async (sequence) => {
      const unauthorized = await prepareRecovery('install', ['team/b'], { ...value.options, scope: 'user', yes: false }, runtime(sequence));
      return executeRecovery(unauthorized, { yes: false });
    });
    expect(denied.ok).toBe(false);
    expect(denied.declarationChanged).toBe(false);
    expect(await fs.readFile(intentPath)).toEqual(intentBefore);
    expect(denied.errors.some((error) => error.code === 'confirmationRequired')).toBe(true);
    expect(await fs.readFile(value.hookTrace, 'utf8')).toBe('');
    expect(await Promise.all([fs.readFile(oldProvider, 'utf8'), fs.readFile(oldConsumer, 'utf8')])).toEqual(oldContents);
    await fs.writeFile(value.hookFailure, 'd/generic/user');

    const result = await timing.measure('command', 'install with failing preApply', (sequence) =>
      runRecovery('install', ['team/b'], { ...value.options, scope: 'user' }, runtime(sequence)));
    expect(result.ok).toBe(false);
    expect(result.targetResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/d', agent: 'generic', scope: 'user', execution: 'failed',
        blockers: expect.arrayContaining([expect.objectContaining({ code: 'preApplyFailed' })]) }),
      expect.objectContaining({ pluginId: 'team/b', agent: 'generic', scope: 'user', execution: 'not-run',
        blockers: expect.arrayContaining([expect.objectContaining({ code: 'dependencyApplyFailed', pluginId: 'team/d' })]) }),
      expect.objectContaining({ pluginId: 'team/b', agent: 'opencode', scope: 'user', execution: 'applied', observation: 'verified' }),
    ]));
    expect(result.declarationChanged).toBe(true);
    await expectSavedIntent(result, { ...value.options, scope: 'user' });
    expect(await Promise.all([fs.readFile(oldProvider, 'utf8'), fs.readFile(oldConsumer, 'utf8')])).toEqual(oldContents);
    expect(await fs.pathExists(path.join(value.userRoot, 'd'))).toBe(false);
    expect(await fs.pathExists(path.join(value.userRoot, 'b'))).toBe(false);
    const userNative = (name: string) => value.nativeSkill('opencode', 'user', name);
    expect(await fs.pathExists(path.join(userNative('d'), 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(userNative('b'), 'SKILL.md'))).toBe(true);
    await expect(fs.readFile(projectNative)).resolves.toEqual(projectNativeBefore);
    const events = (await fs.readFile(value.hookTrace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(events, JSON.stringify(events)).toHaveLength(3);
    expect(events).toEqual(expect.arrayContaining([
      { plugin: 'd', platform: 'generic', scope: 'user' },
      { plugin: 'd', platform: 'opencode', scope: 'user' },
      { plugin: 'b', platform: 'opencode', scope: 'user' },
    ]));
  }, process.platform === 'win32' ? 60_000 : 30_000);
  // Test Value Gate: an interrupted replacement hook can have external effects even
  // though neither the new deployment nor the old provider cleanup has started.
  it('preserves the started replacement hook and unstarted cleanup on interruption', async () => {
    const value = await fixture(false, ['generic', 'opencode'], ['a'], { a: [], b: [] });
    const user = { ...value.options, context: 'user' as const };
    await setTargets({ ...user, scope: 'user' }, ['opencode']);

    const root = path.join(value.source, 'plugins', 'a');
    await fs.appendFile(path.join(root, 'pre-apply.mjs'),
      "\nif (c.target.platform === 'generic') await new Promise(resolve => setTimeout(resolve, 20000));\n");
    const manifestPath = path.join(value.source, 'catalog-manifest.json');
    const manifest = await fs.readJson(manifestPath);
    const entry = await createCatalogManifestV7Entry(await readPluginManifest(root, { mode: 'bundle' }), root);
    await fs.writeJson(manifestPath, { ...manifest, entries: manifest.entries.map((item: typeof entry) =>
      item.name === entry.name ? entry : item) });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: user.cliVersion, env: user.env });
    expect((await runRecovery('sync', ['team/a'], user)).ok).toBe(true);
    const old = path.join(value.nativeSkill('opencode', 'user', 'a'), 'SKILL.md');
    const oldBytes = await fs.readFile(old);
    await fs.writeFile(value.hookTrace, '');
    await setTargets({ ...user, scope: 'user' }, ['generic']);

    const controller = new AbortController();
    const interruption = { signal: controller.signal, exitCode: 130 as const, cleanupFailed: false };
    const running = runRecovery('sync', ['team/a'], { ...user, retireUnselectedTargets: true }, {
      signal: controller.signal, interruption,
    }).catch((error: unknown) => error);
    try {
      // The real hook writes the trace before waiting; abort only once it has run.
      await vi.waitFor(async () => expect(await fs.readFile(value.hookTrace, 'utf8')).toBe(
        '{"plugin":"a","platform":"generic","scope":"user"}\n'), { timeout: 20000 });
      controller.abort();
      const error = await running;
      expect(error).toMatchObject({ code: 'operationInterrupted', receipt: {
        ok: false, outputsMayHaveChanged: true,
        targetResults: expect.arrayContaining([
          expect.objectContaining({ pluginId: 'team/a', agent: 'generic', scope: 'user', execution: 'partial',
            observation: 'unknown', content: 'unknown', blockers: expect.arrayContaining([expect.objectContaining({ code: 'operationInterrupted' })]) }),
          expect.objectContaining({ pluginId: 'team/a', agent: 'opencode', scope: 'user', execution: 'not-run',
            blockers: expect.arrayContaining([expect.objectContaining({ code: 'operationInterrupted' })]) }),
        ]),
        remainingTargets: expect.arrayContaining([
          expect.objectContaining({ pluginId: 'team/a', agent: 'generic', scope: 'user' }),
          expect.objectContaining({ pluginId: 'team/a', agent: 'opencode', scope: 'user' }),
        ]),
      } });
      expect(interruption.cleanupFailed).toBe(false);
      await expect(fs.readFile(old)).resolves.toEqual(oldBytes);
      await expect(fs.pathExists(path.join(value.userRoot, 'a'))).resolves.toBe(false);
    } finally {
      controller.abort();
      await running;
    }
  }, 60000);
  it('keeps a failed user provider at user scope and blocks its project consumer', async () => {
    const value = await fixture();
    const foreign = path.join(value.userRoot, 'd', 'SKILL.md');
    await fs.outputFile(foreign, 'Foreign content.');
    const result = await runRecovery('sync', [], value.options);
    expect(result.ok).toBe(false);
    expect(result.errors.some((item) => item.code === 'userProviderNotSatisfied'), JSON.stringify(result, null, 2)).toBe(true);
    expect(await fs.readFile(foreign, 'utf8')).toBe('Foreign content.');
    expect(await fs.pathExists(path.join(value.projectRoot, 'd'))).toBe(false);
    expect(await fs.pathExists(path.join(value.projectRoot, 'b'))).toBe(false);
  }, 30000);
  it('does not install missing outputs during configuration apply', async () => {
    const value = await fixture();
    const result = await runRecovery('sync', ['team/a', 'team/d', 'team/b'], { ...value.options, existingOnly: true });
    expect(result.ok).toBe(false);
    expect(await fs.pathExists(value.userRoot)).toBe(false);
    expect(await fs.pathExists(value.projectRoot)).toBe(false);
  }, 30000);

  it('blocks cross-scope Skill names from different plugins before creating outputs', async () => {
    const value = await fixture(true);
    const result = await runRecovery('sync', [], value.options);
    expect(result.ok).toBe(false);
    expect(result.errors.some((item) => item.code === 'crossScopeSkillCollision')).toBe(true);
    expect(await fs.pathExists(path.join(value.userRoot, 'a'))).toBe(false);
    expect(await fs.pathExists(path.join(value.projectRoot, 'a'))).toBe(false);
  }, 30000);

  it('continues an independent source while a missing source and its project consumer remain blocked', async () => {
    const value = await fixture();
    for (const scope of ['user', 'project'] as const) {
      const observed = await observeIntent({ ...value.options, scope });
      if (observed.state !== 'valid') throw new Error('fixtureIntentMissing');
      await writeIntent({ ...value.options, scope }, { ...observed.value,
        sources: { ...observed.value.sources, missing: { logicalIdentity: 'catalog:missing' } },
        roots: [...observed.value.roots, { pluginId: scope === 'user' ? 'missing/provider' : 'missing/consumer' }],
      });
    }
    const result = await runRecovery('sync', [], value.options);
    expect(result.ok).toBe(false);
    expect(result.errors.some((item) => item.code === 'sourceMissing')).toBe(true);
    expect(result.remainingTargets.map(({ pluginId, scope, agent }) => [pluginId, scope, agent])).toEqual([
      ['missing/provider', 'user', 'generic'], ['missing/consumer', 'project', 'generic'],
    ]);
    for (const remaining of result.remainingTargets) expect(result.targetResults.find((item) => item.pluginId === remaining.pluginId))
      .toMatchObject({ execution: 'not-run', observation: 'unknown', content: 'unknown', satisfaction: 'unknown' });
    expect(await fs.pathExists(path.join(value.userRoot, 'a', 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(value.projectRoot, 'b', 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(value.projectRoot, 'd'))).toBe(false);
    expect(await fs.pathExists(path.join(value.projectRoot, 'provider'))).toBe(false);
    expect(await fs.pathExists(path.join(value.projectRoot, 'consumer'))).toBe(false);
    const status = await readRecoveryStatus(value.options);
    expect(status.allSatisfied).toBeNull();
    expect(status.inventory?.find((entry) => entry.pluginId === 'missing/consumer')?.targetResults[0]).toMatchObject({
      content: 'unknown', blockers: [expect.objectContaining({ code: 'sourceMissing' })],
    });
  }, 30000);

});

describe('independent native package publication', () => {
  // Test Value Gate: both owners must publish under the same OpenCode root without losing a sibling package.
  it('copies two reviewed OpenCode packages concurrently and reads back both owners and skills', async () => {
    installNativeTestDiscovery();
    const value = await fixture(false, ['opencode'], false, { a: [], b: [], d: [] });
    const options = { ...value.options, scope: 'user' as const };
    await setTargets(options, ['opencode']);
    const plan = await prepareRecovery('install', ['team/a', 'team/d'], { ...options, targets: ['opencode'] });
    const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
    const packageRoot = path.dirname(path.dirname(value.nativeSkill('opencode', 'user', 'a')));
    const root = path.dirname(packageRoot);
    const copy = fs.copy.bind(fs);
    const arrived = new Set<string>();
    const gate = Promise.withResolvers<void>();
    let timer: NodeJS.Timeout | undefined;
    const spy = vi.spyOn(fs, 'copy').mockImplementation(async (source: string, dest: string, opts?: fs.CopyOptions) => {
      if (path.dirname(path.dirname(dest)) === root && path.basename(path.dirname(dest)).startsWith('.aw-package-')) {
        arrived.add(dest);
        if (arrived.size === 2) gate.resolve();
        timer ??= setTimeout(() => gate.reject(new Error('Independent package publication did not start.')), 3000);
        await gate.promise;
      }
      return copy(source, dest, opts);
    });
    try {
      const result = await executeRecovery(plan, { yes: true });
      expect(result.ok, JSON.stringify(result.targetResults)).toBe(true);
      expect(arrived.size).toBe(2);
      for (const name of ['a', 'd']) {
        const skill = value.nativeSkill('opencode', 'user', name);
        expect(await fs.readFile(path.join(skill, 'SKILL.md'), 'utf8')).toContain(`Use ${name}.`);
        const marker = await fs.readJson(path.join(path.dirname(path.dirname(skill)), SKILL_OWNER_MARKER));
        expect(marker).toMatchObject({ pluginId: `team/${name}`, platform: 'opencode' });
      }
    } finally {
      clearTimeout(timer);
      spy.mockRestore();
      parallelism.mockRestore();
      await plan.context.dispose();
    }
  });
});

describe('native install with shared registration', () => {
  beforeEach(() => { installNativeTestDiscovery(); });

  it.each(['install', 'sync', 'rebuild'] as const)('blocks %s publication after a Project hook changes a transitive User provider', async (command) => {
    const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
    const graph = { a: ['d'], b: ['d'], d: [], q: ['a', 'b'], r: ['a', 'b'], s: [] };
    const value = await fixture(false, ['claude'], ['r', 'q'], graph, undefined, 'r');
    const user = { ...value.options, scope: 'user' as const, context: 'user' as const, targets: ['claude'] };
    const project = { ...value.options, context: 'project' as const, targets: ['claude'] };
    const runtime = { nativeCliRunner: claude.nativeCliRunner };
    await setTargets(user, ['claude']);
    for (const [location, names] of [[user, ['d']], [project, command === 'install' ? ['q'] : ['q', 'r', 's']]] as const) {
      const intent = await observeIntent(location);
      if (intent.state !== 'valid') throw new Error('Missing fixture Intent.');
      await writeIntent(location, { ...intent.value, roots: names.map((name) => ({ pluginId: `team/${name}` })) });
    }
    const registrations = async () => (await fs.readJson(claude.installedPath)).plugins as Record<string, Array<{ scope: string; installPath: string }>>;
    const installedPath = (source: Awaited<ReturnType<typeof registrations>>, name: string, scope: string) =>
      Object.entries(source).filter(([id]) => id.startsWith(`${name}@`)).flatMap(([, items]) => items)
        .find((item) => item.scope === scope)?.installPath;
    const skill = (root: string, name: string) => path.join(root, 'skills', name, 'SKILL.md');
    const hooks = async () => (await fs.readFile(value.hookTrace, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));

    const installed = await runPublicLifecycle('sync', ['team/d'], user, runtime);
    expect(installed.status, JSON.stringify(installed)).toBe('success');
    const d = skill(installedPath(await registrations(), 'd', 'user')!, 'd');
    const dBefore = await fs.readFile(d, 'utf8');
    await fs.writeFile(value.hookFailure, d);
    const control = await runPublicLifecycle('sync', ['team/q'], project, runtime);
    expect(control.status, JSON.stringify(control)).toBe('success');
    expect(await hooks()).toEqual([{ plugin: 'q', platform: 'claude', scope: 'project' }]);
    await expect(fs.readFile(d, 'utf8')).resolves.toBe(dBefore);
    const before = await registrations();
    const q = installedPath(before, 'q', 'local')!;
    await expect(fs.readFile(skill(q, 'q'), 'utf8')).resolves.toContain('Use q.');
    const r = path.join(path.dirname(q), 'r');
    const a = skill(installedPath(before, 'a', 'local')!, 'a');
    const b = skill(installedPath(before, 'b', 'local')!, 'b');
    const [aBefore, bBefore] = await Promise.all([fs.readFile(a, 'utf8'), fs.readFile(b, 'utf8')]);
    await fs.writeFile(value.hookTrace, '');

    const result = await runPublicLifecycle(command === 'rebuild' ? 'sync' : command, ['team/r', 'team/s'], {
      ...project, ...(command === 'install' ? { scope: 'project' } : {}), rebuild: command === 'rebuild',
    }, runtime);
    expect(await hooks()).toEqual([{ plugin: 'r', platform: 'claude', scope: 'project' }]);
    await expect(fs.readFile(d, 'utf8')).resolves.toBe(`${dBefore}\nExternal D-only bytes.\n`);
    await expect(fs.readFile(a, 'utf8')).resolves.toBe(aBefore);
    await expect(fs.readFile(b, 'utf8')).resolves.toBe(bBefore);
    await expect(fs.pathExists(skill(r, 'r'))).resolves.toBe(false);
    const after = await registrations();
    expect(installedPath(after, 'r', 'local')).toBeUndefined();
    expect(installedPath(after, 'd', 'user')).toBe(installedPath(before, 'd', 'user'));
    await expect(fs.readFile(skill(installedPath(after, 's', 'local')!, 's'), 'utf8')).resolves.toContain('Use s.');
    expect(result.status, JSON.stringify(result)).toBe('partial');
    expect(result.data.nodeResults.find((target) => target.pluginId === 'team/r' && target.scope === 'project'))
      .toMatchObject({ blockerCodes: expect.arrayContaining(['dependencyInstallFailed']) });
    expect(result.data.nodeResults.find((target) => target.pluginId === 'team/s' && target.scope === 'project'))
      .toMatchObject({ execution: 'applied', blockerCodes: [],
        postAssessment: { alignment: { outputHealth: 'intact' } },
      });
  }, 45000);

  it('previews a shared Native provider hook only when the User root also runs', async () => {
    const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
    const value = await fixture(false, ['claude'], ['d']);
    const user = { ...value.options, scope: 'user' as const, context: 'user' as const, targets: ['claude'] };
    const project = { ...value.options, context: 'project' as const, targets: ['claude'] };
    const runtime = { nativeCliRunner: claude.nativeCliRunner };
    await setTargets(user, ['claude']);
    const installed = await runPublicLifecycle('sync', ['team/a'], user, runtime);
    expect(installed.status, JSON.stringify(installed)).toBe('success');
    await fs.writeFile(value.hookTrace, '');

    const projectOnly = await runPublicLifecycle('sync', ['team/b'], { ...project, yes: false }, runtime);
    expect(projectOnly.status, JSON.stringify(projectOnly)).toBe('success');
    expect(projectOnly.data.confirmation?.effects.filter((effect) => effect.code === 'runPreApply') ?? []).toEqual([]);
    await expect(fs.readFile(value.hookTrace, 'utf8')).resolves.toBe('');

    const roots = ['team/a', 'team/b'];
    const mixedPreview = await runPublicLifecycle('sync', roots, { ...project, yes: false }, runtime);
    expect(mixedPreview.status).toBe('blocked');
    expect(mixedPreview.data.confirmation?.effects.filter((effect) => effect.code === 'runPreApply').map((effect) => effect.subject))
      .toEqual([{ pluginId: 'team/d', target: 'claude', scope: 'user' }]);
    await expect(fs.readFile(value.hookTrace, 'utf8')).resolves.toBe('');

    const applied = await runPublicLifecycle('sync', roots, project, runtime);
    expect(applied.status, JSON.stringify(applied)).toBe('success');
    expect((await fs.readFile(value.hookTrace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)))
      .toEqual([{ plugin: 'd', platform: 'claude', scope: 'user' }]);
  }, 30000);

  it('stages the second Claude package while installing the first and preserves both registrations', async () => {
    const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
    const value = await fixture(false, ['claude'], false, { a: [], b: [], d: [] });
    const options = { ...value.options, scope: 'user' as const, targets: ['claude'] };
    await setTargets(options, ['claude']);
    const beginInstall = Promise.withResolvers<void>();
    const finishCopy = Promise.withResolvers<void>();
    const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
    const nativeCliRunner: typeof claude.runtime.nativeCliRunner = vi.fn(async (invocation) => {
      if (invocation.args.includes('install') && invocation.args.some((arg) => arg.startsWith('a@'))) {
        beginInstall.resolve();
        await finishCopy.promise;
      }
      return claude.nativeCliRunner(invocation);
    });
    const plan = await prepareRecovery('install', ['team/a', 'team/d'], options, { env: value.options.env, nativeCliRunner });
    let overlap = false;
    let timedOut = false;
    const copy = fs.copy.bind(fs);
    const spy = vi.spyOn(fs, 'copy').mockImplementation(async (from: string, to: string, opts?: fs.CopyOptions) => {
      if (path.basename(to) === 'd' && path.basename(path.dirname(to)).startsWith('private-package-')) {
        await beginInstall.promise;
        await copy(from, to, opts);
        overlap = !timedOut;
        finishCopy.resolve();
      } else await copy(from, to, opts);
    });
    const deadline = setTimeout(() => { timedOut = true; beginInstall.resolve(); finishCopy.resolve(); }, 5000);
    try {
      const receipt = await executeRecovery(plan, { yes: true });
      expect(receipt.ok, JSON.stringify(receipt.targetResults)).toBe(true);
      expect(overlap).toBe(true);
      expect(Object.keys((await fs.readJson(claude.installedPath)).plugins).map((id) => id.split('@')[0]).sort()).toEqual(['a', 'd']);
    } finally {
      clearTimeout(deadline); beginInstall.resolve(); finishCopy.resolve();
      parallelism.mockRestore(); spy.mockRestore(); await plan.context.dispose();
    }
  });

  it('skips a dependent preApply when its native provider fails to install', async () => {
    const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
    const value = await fixture(false, ['claude'], true, { a: ['d'], b: [], d: [] });
    const options = { ...value.options, scope: 'user' as const, targets: ['claude'] };
    await setTargets(options, ['claude']);
    const plan = await prepareRecovery('install', ['team/a', 'team/b'], options, {
      env: value.options.env, nativeCliRunner: async (invocation) => invocation.args.includes('install')
        && invocation.args.some((arg) => arg.startsWith('d@'))
        ? { exitCode: 1, stdout: '', stderr: 'Provider install failed' } : claude.nativeCliRunner(invocation),
    });
    try {
      const receipt = await executeRecovery(plan, { yes: true });
      const scripts = (await fs.readFile(value.hookTrace, 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line).plugin);
      expect(scripts).toContain('d');
      expect(scripts).not.toContain('a');
      const userTarget = (pluginId: string) => receipt.targetResults.find((target) =>
        target.pluginId === pluginId && target.agent === 'claude' && target.scope === 'user')!;
      expect(userTarget('team/b')).toMatchObject({ execution: 'applied', observation: 'verified' });
      expect(Object.keys((await fs.readJson(claude.installedPath)).plugins).some((id) => id.startsWith('b@'))).toBe(true);
      expect(userTarget('team/a').execution).toBe('not-run');
      expect(userTarget('team/d').execution).toBe('partial');
      const retry = 'aw plugin sync team/a --context user --target claude';
      expect(receipt.recoveryActions).toContain(retry);
      expect(receipt.recoveryActions.join('\n')).not.toContain('aw plugin sync team/d ');
      expect(receipt.recoveryActions.join('\n')).not.toContain('aw plugin remove');
    } finally { await plan.context.dispose(); }
  });
});

it('reports each failed provider in a three-level chain and retries the only declared root', async () => {
  installNativeTestDiscovery();
  const value = await fixture(false, ['generic'], true, { b: ['d'], d: ['a'], a: [] });
  await fs.remove(await resolveIntentPath({ ...value.options, scope: 'user' }));
  const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
  await fs.writeFile(value.hookFailure, 'a/generic/project');
  const receipt = await runRecovery('sync', ['team/b'], project);
  expect(receipt).toMatchObject({ ok: false, intent: { roots: ['team/b'] }, declarationChanged: false });
  for (const [consumer, provider] of [['d', 'a'], ['b', 'd']] as const) {
    const target = receipt.targetResults.find((item) => item.pluginId === `team/${consumer}` && item.scope === 'project');
    const reason = target?.blockers.find((item) => item.code === 'dependencyApplyFailed');
    expect(target?.execution).toBe('not-run');
    expect(reason).toMatchObject({ pluginId: `team/${provider}`, message: expect.stringContaining(`team/${provider}`) });
    expect(reason?.message).not.toContain('aw plugin');
  }
  const retry = 'aw plugin sync team/b --context project --target generic';
  expect(receipt.recoveryActions, JSON.stringify(receipt.recoveryActions)).toContain(retry);
  expect(receipt.recoveryActions.join('\n')).not.toMatch(/aw plugin sync team\/[ad] /u);
  expect((await fs.readFile(value.hookTrace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)))
    .toEqual([{ plugin: 'a', platform: 'generic', scope: 'project' }]);
  await fs.remove(value.hookFailure);
  const capture = createCapturedCliIo();
  expect(await runCli([...retry.split(' ').slice(1), '--yes', '--json'], { ...project, interactive: false, io: capture.io })).toBe(0);
  for (const name of ['a', 'd', 'b']) {
    await expect(fs.readFile(path.join(value.projectRoot, name, 'SKILL.md'), 'utf8')).resolves.toContain(`Use ${name}.`);
  }
}, 30_000);


it('syncs a Claude project that still uses two shared User dependencies', async () => {
  installNativeTestDiscovery();
  const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
  const value = await fixture(false, ['claude'], false, { a: ['d'], b: ['a', 'd'], d: [] });
  const user = { ...value.options, scope: 'user' as const, context: 'user' as const, targets: ['claude'] };
  const project = { ...value.options, scope: 'project' as const, context: 'project' as const, targets: ['claude'] };
  await setTargets(user, ['claude']);
  expect((await runPublicLifecycle('install', ['team/a'], user, claude.runtime)).status).toBe('success');
  const first = await runPublicLifecycle('install', ['team/b'], project, claude.runtime);
  expect(first.status, JSON.stringify(first.diagnostics)).toBe('success');
  const before = await fs.readJson(claude.installedPath);
  claude.nativeCliRunner.mockClear();

  const synced = await runPublicLifecycle('sync', ['team/b'], project, claude.runtime);
  expect(synced.status, JSON.stringify(synced.diagnostics)).toBe('success');
  expect(synced.data.remainingTargets).toEqual([]);
  expect(synced.data.nodeResults.find((target) => target.pluginId === 'team/b')).toMatchObject({ execution: 'no-op' });
  expect(claude.nativeCliRunner.mock.calls.some(([invocation]) => invocation.args.includes('uninstall')
    || invocation.args.includes('disable'))).toBe(false);
  await expect(fs.readJson(claude.installedPath)).resolves.toEqual(before);
}, 30_000);

// An opaque Project preApply can damage a transitive User Skill after the locked Review.
it('rechecks the inherited native provider closure after a Project script changes its User dependency', async () => {
  installNativeTestDiscovery();
  const value = await fixture(false, ['opencode'], ['b'], { a: ['d'], b: ['a'], d: [] }, undefined, 'b');
  const user = { ...value.options, scope: 'user' as const, context: 'user' as const };
  const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
  await setTargets(user, ['opencode']);
  const installed = await runRecovery('sync', ['team/a'], user);
  expect(installed.ok, JSON.stringify(installed.errors)).toBe(true);
  const provider = path.join(value.nativeSkill('opencode', 'user', 'd'), 'SKILL.md');
  await fs.writeFile(value.hookFailure, provider);
  const result = await runRecovery('sync', ['team/b'], project);
  expect(await fs.readFile(provider, 'utf8'), JSON.stringify(result.errors)).toContain('External D-only bytes.');
  expect(result.ok).toBe(false);
  expect(await fs.pathExists(value.nativeSkill('opencode', 'project', 'b'))).toBe(false);
  expect(result.targetResults.find((target) => target.pluginId === 'team/b')?.blockers.map((item) => item.code))
    .toContain('userProviderNotSatisfied');
}, 30_000);
