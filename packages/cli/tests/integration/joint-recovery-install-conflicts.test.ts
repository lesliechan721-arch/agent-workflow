import path from 'node:path';
import os from 'node:os';
import fs from 'fs-extra';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCommandTestTiming } from '../helpers/command-timing.js';
import type { RebuildCommandRuntime } from '../../src/commands/rebuild-command.js';
import { executeRebuildOperation } from '../../src/commands/rebuild-operations.js';
import { RecoveryInterruptedError } from '../../src/recovery/interruption.js';
import { runPublicPluginStatus } from '../../src/commands/public-plugin-query.js';
import { runPublicLifecycle } from '../../src/commands/public-lifecycle.js';
import { runCli } from '../../src/index.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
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
import * as installConcurrency from '../../src/recovery/install-concurrency.js';
import * as portableWriter from '../../src/portable/writer.js';
import { fixture, failNextPackagePublication, failPortableSkillWrite, expectSavedIntent } from '../helpers/joint-recovery-fixture.js';

describe('joint recovery through real Catalog and owned outputs', () => {
  beforeEach(() => { installNativeTestDiscovery({ appPlatforms: ['antigravity'] }); });

  // Test Value Gate: a foreign replacement preserves prior Native output; an independent Native target can still finish.
  it('preserves prior Native outputs when a generic replacement conflicts and still permits safe work', async () => {
    const value = await fixture(false, ['generic', 'opencode', 'antigravity'], undefined, (name, manifest) => {
      if (name === 'd') manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' } } };
    });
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

    await setTargets({ ...value.options, scope: 'user' }, ['generic', 'antigravity']);
    const partial = await runRecovery('sync', [], { ...value.options, context: 'user', retireUnselectedTargets: true });
    expect(partial.ok).toBe(false);
    const safeOutput = path.join(value.nativeSkill('antigravity', 'user', 'a'), 'SKILL.md');
    expect(await fs.pathExists(safeOutput)).toBe(true);
    expect(await fs.readFile(oldUser, 'utf8')).toBe(oldContents[0]);

    await setTargets({ ...value.options, scope: 'user' }, []);
    const retired = await runRecovery('sync', [], { ...value.options, retireUnselectedTargets: true });
    expect(retired.ok, JSON.stringify(retired)).toBe(true);
    expect(await fs.pathExists(oldUser)).toBe(false);
    expect(await fs.pathExists(oldProject)).toBe(false);
    expect(await fs.pathExists(safeOutput)).toBe(false);
    expect(await fs.readFile(foreignUser, 'utf8')).toBe('Foreign User replacement.');
    expect(await fs.readFile(foreignProject, 'utf8')).toBe('Foreign Project replacement.');
    expect(await observeIntent({ ...value.options, scope: 'user' })).toMatchObject({ value: { roots: [{ pluginId: 'team/a' }] } });
  }, 30000);

  // Test Value Gate: concurrent directory cleanups must not expose sibling quarantine dirs to inventory reads.
  it('excludes sibling inventory reads while directory cleanup holds a quarantine path', async () => {
    const value = await fixture(false, ['opencode'], { a: [], b: [], c: [] });
    const savedUser = await observeIntent({ ...value.options, scope: 'user' });
    expect(savedUser.state).toBe('valid');
    if (savedUser.state !== 'valid') throw new Error('Expected valid user intent.');
    await writeIntent({ ...value.options, scope: 'user' }, {
      ...savedUser.value,
      roots: [{ pluginId: 'team/a' }, { pluginId: 'team/b' }, { pluginId: 'team/c' }],
    });
    await writeIntent({ ...value.options, scope: 'project' }, {
      schemaVersion: 3, kind: 'aw-plugin-intents', sources: {}, roots: [],
    });
    await setTargets({ ...value.options, scope: 'user' }, ['opencode']);
    const initial = await runRecovery('sync', [], value.options);
    expect(initial.ok, JSON.stringify(initial)).toBe(true);

    await setTargets({ ...value.options, scope: 'user' }, []);
    const parallelismSpy = vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
    const originalRemove = fs.remove.bind(fs);
    let pausedQuarantine = false;
    const quarantineSegment = `${path.sep}opencode${path.sep}plugins${path.sep}`;
    const removeSpy = vi.spyOn(fs, 'remove').mockImplementation(async (target: string) => {
      const normalized = path.normalize(String(target));
      if (!pausedQuarantine && normalized.includes(quarantineSegment)
        && path.basename(normalized).startsWith('.agent-workflows-quarantine-')) {
        pausedQuarantine = true;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return originalRemove(target);
    });
    onTestFinished(() => {
      removeSpy.mockRestore();
      parallelismSpy.mockRestore();
    });

    const retired = await runRecovery('sync', [], { ...value.options, retireUnselectedTargets: true });
    expect(pausedQuarantine).toBe(true);
    expect(retired.ok, JSON.stringify(retired)).toBe(true);
    for (const name of ['a', 'b', 'c']) {
      expect(await fs.pathExists(path.join(value.nativeSkill('opencode', 'user', name), 'SKILL.md'))).toBe(false);
    }
  }, 30000);

  // Test Value Gate: inherited-provider rechecks must wait for sibling directory publication staging
  // under inventory read admission (and not deadlock under a single write slot).
  it('excludes inherited-provider inventory rechecks while sibling directory publication holds a staging dir', async () => {
    const value = await fixture(false, ['generic', 'opencode'], { leaf: [], mid: ['leaf'], solo: [] });
    const savedUser = await observeIntent({ ...value.options, scope: 'user' });
    expect(savedUser.state).toBe('valid');
    if (savedUser.state !== 'valid') throw new Error('Expected valid user intent.');
    await writeIntent({ ...value.options, scope: 'user' }, {
      ...savedUser.value,
      roots: [{ pluginId: 'team/leaf' }],
    });
    await writeIntent({ ...value.options, scope: 'project' }, {
      schemaVersion: 3, kind: 'aw-plugin-intents', sources: {}, roots: [],
    });
    await setTargets({ ...value.options, scope: 'user' }, ['generic', 'opencode']);
    expect((await runRecovery('sync', [], value.options)).ok).toBe(true);

    const parallelismSpy = vi.spyOn(os, 'availableParallelism').mockReturnValue(4);
    const originalRemove = fs.remove.bind(fs);
    let pausedStaging = false;
    const projectPluginsSegment = `${path.sep}.opencode${path.sep}plugins${path.sep}`;
    const removeSpy = vi.spyOn(fs, 'remove').mockImplementation(async (target: string) => {
      const normalized = path.normalize(String(target));
      if (!pausedStaging && normalized.includes(projectPluginsSegment)
        && path.basename(normalized).startsWith('.aw-package-')) {
        pausedStaging = true;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return originalRemove(target);
    });
    onTestFinished(() => {
      removeSpy.mockRestore();
      parallelismSpy.mockRestore();
    });

    const installed = await runRecovery('install', ['team/solo', 'team/mid'], { ...value.options, scope: 'project' });
    expect(pausedStaging).toBe(true);
    expect(installed.ok, JSON.stringify(installed)).toBe(true);
    for (const name of ['solo', 'mid']) {
      expect(await fs.pathExists(path.join(value.nativeSkill('opencode', 'project', name), 'SKILL.md'))).toBe(true);
    }

    // Re-verify single write slot completes cleanly without self-deadlocking on read admission.
    removeSpy.mockRestore();
    parallelismSpy.mockReturnValue(1);
    const rebuilt = await runRecovery('reinstall', ['team/solo', 'team/mid'], {
      ...value.options, scope: 'project', context: 'project',
    });
    expect(rebuilt.ok, JSON.stringify(rebuilt)).toBe(true);
  }, 30000);

  // Test Value Gate: policy retirement preserves consumer-before-dependency ordering and completes when concurrency limit is 1.
  it('orders policy-retired consumers before dependencies and executes cleanly with a single write slot', async () => {
    const value = await fixture(false, ['opencode']);
    await setTargets({ ...value.options, scope: 'user' }, ['opencode']);
    expect((await runRecovery('sync', [], value.options)).ok).toBe(true);

    await setTargets({ ...value.options, scope: 'user' }, []);
    const parallelismSpy = vi.spyOn(os, 'availableParallelism').mockReturnValue(1);
    onTestFinished(() => parallelismSpy.mockRestore());

    const plan = await prepareRecovery('sync', [], { ...value.options, retireUnselectedTargets: true });
    const dependsOn = (id: string) => plan.actionGraph?.nodes.find((node) => node.id === id)?.dependsOn;
    expect(dependsOn('provider:opencode:user:team/d')).toContain('provider:opencode:user:team/a');
    expect(dependsOn('provider:opencode:project:team/d')).toContain('provider:opencode:project:team/b');

    const retired = await executeRecovery(plan, { yes: true });
    expect(retired.ok, JSON.stringify(retired)).toBe(true);
    for (const [scope, name] of [['user', 'a'], ['user', 'd'], ['project', 'b'], ['project', 'd']] as const) {
      expect(await fs.pathExists(path.join(value.nativeSkill('opencode', scope, name), 'SKILL.md'))).toBe(false);
    }
  }, 30000);

  // Test Value Gate: interrupting a multi-target cleanup preserves completed removals and outputsMayHaveChanged.
  it('preserves completed cleanup results when a subsequent target in the same cleanup batch aborts', async () => {
    const value = await fixture(false, ['opencode'], { a: [], b: [] });
    const savedUser = await observeIntent({ ...value.options, scope: 'user' });
    expect(savedUser.state).toBe('valid');
    if (savedUser.state !== 'valid') throw new Error('Expected valid user intent.');
    await writeIntent({ ...value.options, scope: 'user' }, {
      ...savedUser.value,
      roots: [{ pluginId: 'team/a' }, { pluginId: 'team/b' }],
    });
    await setTargets({ ...value.options, scope: 'user' }, ['opencode']);
    expect((await runRecovery('sync', [], { ...value.options, context: 'user', scope: 'user' })).ok).toBe(true);

    let interrupted: unknown;
    try {
      await runRecovery('cleanup', ['team/a', 'team/b'], {
        ...value.options, context: 'user', scope: 'user', targets: ['opencode'],
      }, {
        executeCleanupOperation: async (input) => {
          if (input.target.identity.pluginId === 'team/b') {
            throw Object.assign(new Error('interrupted'), { name: 'AbortError' });
          }
          return executeRebuildOperation(input);
        },
      });
    } catch (error) {
      interrupted = error;
    }
    expect(interrupted).toBeInstanceOf(RecoveryInterruptedError);
    const receipt = (interrupted as RecoveryInterruptedError).receipt;
    expect(receipt.outputsMayHaveChanged).toBe(true);
    expect(receipt.targetResults.find((target) => target.pluginId === 'team/a')).toMatchObject({ execution: 'applied' });
    expect(await fs.pathExists(path.join(value.nativeSkill('opencode', 'user', 'a'), 'SKILL.md'))).toBe(false);
    expect(await fs.pathExists(path.join(value.nativeSkill('opencode', 'user', 'b'), 'SKILL.md'))).toBe(true);
  }, 30000);
  // Test Value Gate: scope switch must retain a working project provider when user
  // publication fails, without preventing an independent target from switching.
  it('retains project providers when user publication fails and switches an independent target once', async (test) => {
    const timing = createCommandTestTiming(test);
    const runtime = (commandSequence: number): RebuildCommandRuntime => ({
      debugLogger: { log: (event) => timing.commandEvent(commandSequence, event) },
    });
    const value = await timing.measure('fixture', 'provider switch', async () => {
      const value = await fixture(false, ['generic', 'opencode']);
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
    const failure = failPortableSkillWrite(path.join(value.userRoot, 'd'), { once: true });
    let result;
    try {
      result = await timing.measure('command', 'install with failing user write', (sequence) =>
        runRecovery('install', ['team/b'], { ...value.options, scope: 'user' }, runtime(sequence)));
    } finally { failure.restore(); }
    expect(failure.failed()).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.targetResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/d', agent: 'generic', scope: 'user', execution: 'failed' }),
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
  }, process.platform === 'win32' ? 60_000 : 30_000);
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
    const value = await fixture(false, ['opencode'], { a: [], b: [], d: [] });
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

  // Test Value Gate (Wave 2 P4 A1): directory-only native routes (opencode-directory)
  // must stay on the local file write lane (cap 2) even on >=4-core machines where
  // external-CLI native hosts allow up to 4 concurrent writes.
  it('caps concurrent directory-only OpenCode package writes at the local write limit on 8-core hosts', async () => {
    installNativeTestDiscovery();
    const value = await fixture(false, ['opencode'], { a: [], b: [], c: [], d: [] });
    const options = { ...value.options, scope: 'user' as const };
    await setTargets(options, ['opencode']);
    const plan = await prepareRecovery('install', ['team/a', 'team/b', 'team/c', 'team/d'], { ...options, targets: ['opencode'] });
    const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(8);
    const packageRoot = path.dirname(path.dirname(value.nativeSkill('opencode', 'user', 'a')));
    const root = path.dirname(packageRoot);
    const copy = fs.copy.bind(fs);
    let active = 0;
    let peak = 0;
    let started = 0;
    const spy = vi.spyOn(fs, 'copy').mockImplementation(async (source: string, dest: string, opts?: fs.CopyOptions) => {
      if (path.dirname(path.dirname(dest)) === root && path.basename(path.dirname(dest)).startsWith('.aw-package-')) {
        active += 1;
        started += 1;
        peak = Math.max(peak, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return await copy(source, dest, opts);
        } finally {
          active -= 1;
        }
      }
      return copy(source, dest, opts);
    });
    try {
      const result = await executeRecovery(plan, { yes: true });
      expect(result.ok, JSON.stringify(result.targetResults)).toBe(true);
      expect(started).toBe(4);
      expect(peak).toBe(2);
    } finally {
      spy.mockRestore();
      parallelism.mockRestore();
      await plan.context.dispose();
    }
  });

  // Test Value Gate: recheckInheritedProviders runs before acquiring the leaf write slot,
  // so if another task advances the inputs epoch while a consumer waits for that slot and the
  // inherited User provider disappears, the consumer must recheck under read admission and fail closed.
  it('rechecks inherited User providers when inputs epoch advances while a native leaf waits for the write slot', async () => {
    installNativeTestDiscovery();
    const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(1);
    onTestFinished(() => parallelism.mockRestore());
    const value = await fixture(false, ['generic', 'opencode'], { leaf: [], mid: ['leaf'], solo: [] });
    const project = { ...value.options, scope: 'project' as const };
    const user = { ...value.options, scope: 'user' as const };
    const userIntent = await observeIntent(user);
    if (userIntent.state !== 'valid') throw new Error('fixture requires valid user intent');
    await writeIntent(user, { ...userIntent.value, roots: [{ pluginId: 'team/leaf' }] });
    await writeIntent(project, { schemaVersion: 3, kind: 'aw-plugin-intents', roots: [], sources: {} });
    await setTargets(user, ['generic', 'opencode']);
    expect((await runRecovery('sync', [], value.options)).ok).toBe(true);

    const providerRoot = path.dirname(path.dirname(value.nativeSkill('opencode', 'user', 'leaf')));
    const consumerRoot = path.dirname(path.dirname(value.nativeSkill('opencode', 'project', 'mid')));
    const portableRoot = path.join(value.projectRoot, 'solo');

    const consumerWaiting = Promise.withResolvers<void>();
    const portableHoldingSlot = Promise.withResolvers<void>();
    const consumerQueued = Promise.withResolvers<void>();
    let intercepted = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      consumerWaiting.resolve();
      portableHoldingSlot.resolve();
      consumerQueued.resolve();
    }, 8_500);
    onTestFinished(() => clearTimeout(timer));

    const originalCreate = installConcurrency.createInstallAdmission;
    const admissionSpy = vi.spyOn(installConcurrency, 'createInstallAdmission').mockImplementation((opts) => {
      const admission = originalCreate(opts);
      if (!new Error().stack?.includes('executeJointInstall')) return admission;
      return {
        get exclusiveGeneration() { return admission.exclusiveGeneration; },
        async run(resources, action, signal) {
          const writes = resources.flatMap((r) => (r.kind === 'path' && r.access !== 'read' ? [r.value] : []));
          if (writes.includes(consumerRoot) && !intercepted && !writes.some((p) => p.endsWith('aw-team-solo'))) {
            intercepted = true;
            consumerWaiting.resolve();
            await portableHoldingSlot.promise;
            const queued = admission.run(resources, action, signal);
            consumerQueued.resolve();
            return queued;
          }
          if (writes.length === 1 && writes[0] === portableRoot) {
            await consumerWaiting.promise;
            return admission.run(resources, async () => {
              portableHoldingSlot.resolve();
              await consumerQueued.promise;
              return action();
            }, signal);
          }
          return admission.run(resources, action, signal);
        },
      };
    });
    const originalPublish = portableWriter.publishPortableSkill;
    const publishSpy = vi.spyOn(portableWriter, 'publishPortableSkill').mockImplementation(async (input) => {
      const published = await originalPublish(input);
      if (path.join(input.destinationRoot, input.identity.skill) === portableRoot && await fs.pathExists(providerRoot)) {
        await fs.rename(providerRoot, path.join(value.cwd, 'provider-moved-away'));
      }
      return published;
    });
    onTestFinished(() => { admissionSpy.mockRestore(); publishSpy.mockRestore(); });

    const receipt = await runRecovery('install', ['team/solo', 'team/mid'], project);
    expect(timedOut).toBe(false);
    expect(receipt.ok).toBe(false);
    expect(await fs.pathExists(providerRoot)).toBe(false);
    expect(await fs.pathExists(consumerRoot)).toBe(false);
    const midOpenCode = receipt.targetResults.find((t) => t.pluginId === 'team/mid' && t.agent === 'opencode');
    const soloGeneric = receipt.targetResults.find((t) => t.pluginId === 'team/solo' && t.agent === 'generic');
    expect(soloGeneric).toMatchObject({ execution: 'applied' });
    expect(midOpenCode?.blockers.map((b) => b.code)).toContain('userProviderNotSatisfied');
  }, 30_000);
});

describe('native install with shared registration', () => {
  beforeEach(() => { installNativeTestDiscovery(); });

  it('stages the second Claude package while installing the first and preserves both registrations', async () => {
    const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
    const value = await fixture(false, ['claude'], { a: [], b: [], d: [] });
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

  it('skips a dependent target when its native provider fails to install and retries the root', async () => {
    const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
    const value = await fixture(false, ['claude'], { a: ['d'], b: [], d: [] });
    const options = { ...value.options, scope: 'user' as const, targets: ['claude'] };
    await setTargets(options, ['claude']);
    const plan = await prepareRecovery('install', ['team/a', 'team/b'], options, {
      env: value.options.env, nativeCliRunner: async (invocation) => invocation.args.includes('install')
        && invocation.args.some((arg) => arg.startsWith('d@'))
        ? { exitCode: 1, stdout: '', stderr: 'Provider install failed' } : claude.nativeCliRunner(invocation),
    });
    try {
      const receipt = await executeRecovery(plan, { yes: true });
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
  const value = await fixture(false, ['generic'], { b: ['d'], d: ['a'], a: [] });
  await fs.remove(await resolveIntentPath({ ...value.options, scope: 'user' }));
  const project = { ...value.options, scope: 'project' as const, context: 'project' as const };
  const foreignA = path.join(value.projectRoot, 'a');
  await fs.outputFile(path.join(foreignA, 'SKILL.md'), 'Foreign skill.\n');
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
  await fs.remove(foreignA);
  const capture = createCapturedCliIo();
  expect(await runCli([...retry.split(' ').slice(1), '--yes', '--json'], { ...project, interactive: false, io: capture.io })).toBe(0);
  for (const name of ['a', 'd', 'b']) {
    await expect(fs.readFile(path.join(value.projectRoot, name, 'SKILL.md'), 'utf8')).resolves.toContain(`Use ${name}.`);
  }
}, 30_000);


it('syncs a Claude project that still uses two shared User dependencies', async () => {
  installNativeTestDiscovery();
  const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
  const value = await fixture(false, ['claude'], { a: ['d'], b: ['a', 'd'], d: [] });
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
