import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { prepareRecovery, executeRecovery, runRecovery } from '../../src/lifecycle/operation.js';
import { targetsSet, targetsChangeExclusion } from '../../src/commands/targets-command.js';
import { createEmptyPreferences, resolvePreferencesPath, setTargets, type AgentId } from '../../src/intent/deployment-preferences.js';
import { resolveIntentPath } from '../../src/intent/intent-store.js';
import { createAwPluginRequirementsReceipt, readPluginManifest } from '../../src/utils/manifest.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { checkRecovery, readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { readDemand } from '../../src/recovery/demand.js';
import { writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';

import { createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCodexNativeTestRuntime } from '../helpers/codex-native-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createCommandTestTiming } from '../helpers/command-timing.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const FIXTURE_TARGETS = ['generic', 'opencode'] as const;
type Agent = AgentId;

async function fixture(plugins: Array<{
  name: string;
  dependencies?: string[];
  native?: boolean;
  portableSkill?: string;
  configurable?: boolean;
  preApply?: string;
}>, scope: 'user' | 'project' = 'project') {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = path.join(isolation.layout.fixtureCwd, 'recovery-project');
  const sourceRoot = path.join(isolation.layout.fixtureCwd, 'recovery-source');
  await fs.ensureDir(cwd);
  await git(cwd, ['init', '--quiet']);
  for (const plugin of plugins) {
    const name = plugin.portableSkill ?? plugin.name;
    const pluginRoot = path.join(sourceRoot, 'plugins', plugin.name);
    if (plugin.preApply) await fs.outputFile(path.join(pluginRoot, 'pre-apply.mjs'), plugin.preApply);
    const skill = path.join(pluginRoot, 'skills', name);
    await fs.outputFile(path.join(skill, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} fixture\n---\n${name}\n`);
    await fs.outputFile(path.join(skill, 'README.md'), `# ${plugin.name}\n`);
    for (const target of FIXTURE_TARGETS) {
      await fs.copy(path.join(pluginRoot, 'skills'), path.join(pluginRoot, target, 'skills'));
    }
  }
  await createDependencyCatalogSnapshotFixture(sourceRoot, plugins.map((plugin) => ({
    name: plugin.name,
    ...(plugin.dependencies ? { dependencies: plugin.dependencies } : {}),
    configureManifest: (manifest) => {
      manifest.platforms = [...FIXTURE_TARGETS, ...(plugin.native ? ['codex', 'claude'] as const : [])];
      manifest.skills = './skills';
      if (plugin.preApply) manifest.scripts = { preApply: { path: './pre-apply.mjs' } };
      if (plugin.native) manifest.extensions = {
        instructions: [{ name: 'native', title: 'Native', content: 'Native.', coverage: ['main'] }],
      };
      else delete manifest.extensions;
      if (plugin.configurable) manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } }, platforms: {} };
    },
  })));
  await rebuildCatalogEntries(sourceRoot, plugins.map((plugin) => plugin.name));
  const snapshot = await readCatalogSourcesConfigSnapshot(isolation.env);
  await replaceCatalogSourcesConfig({
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
    expectedDigest: snapshot.digest, env: isolation.env,
  });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
  const intentPath = await resolveIntentPath({ scope, cwd, env: isolation.env });
  await writeIntentFixture({ scope, cwd, env: isolation.env }, {
    roots: plugins.filter((plugin) => plugin.name !== 'shared').map((plugin) => ({ pluginId: `team/${plugin.name}` })),
    targets: ['generic'],
  });
  return { cwd, sourceRoot, intentPath, env: isolation.env, scope,
    options: (targets?: Agent[]) => ({ scope, context: scope, cwd, env: isolation.env,
      cliVersion: '1.0.0', ...(targets ? { targets } : {}), all: true, yes: true }),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function rebuildCatalogEntries(sourceRoot: string, names: string[]): Promise<void> {
  const entries = [];
  for (const name of names) {
    const pluginRoot = path.join(sourceRoot, 'plugins', name);
    const plugin = await readPluginManifest(pluginRoot, { mode: 'bundle' });
    const receipt = createAwPluginRequirementsReceipt({ name, version: '1.0.0' }, plugin.manifest.requires?.aw.capabilities ?? []);
    for (const target of FIXTURE_TARGETS) {
      const root = path.join(pluginRoot, target, 'skills');
      for (const skill of await fs.readdir(root)) await fs.outputJson(path.join(root, skill, 'aw-plugin-requirements.json'), receipt);
    }
    entries.push(await createCatalogManifestV7Entry(plugin, pluginRoot));
  }
  const catalogPath = path.join(sourceRoot, 'catalog-manifest.json');
  await fs.writeJson(catalogPath, { ...await fs.readJson(catalogPath), entries });
}

function portableRoot(setup: Pick<Fixture, 'cwd' | 'env'>, target: 'generic', scope: 'user' | 'project' = 'project'): string {
  return path.join(scope === 'user' ? setup.env.HOME! : setup.cwd, '.agents', 'skills');
}
function nativeSkillRoot(setup: Pick<Fixture, 'cwd' | 'env'>, plugin: string, scope: 'user' | 'project' = 'project'): string {
  const host = scope === 'user' ? path.join(setup.env.HOME!, '.config', 'opencode') : path.join(setup.cwd, '.opencode');
  return path.join(host, 'plugins', `aw-team-${plugin}`, 'skills', plugin);
}

// Compare discoverable output bytes, including the AW ownership marker, across recovery operations.
async function portableOutputSnapshot(setup: Pick<Fixture, 'cwd' | 'env'>): Promise<string[]> {
  const files: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    if (!await fs.pathExists(directory)) return;
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const location = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(location);
      else if (entry.isFile()) files.push(`${location}:${crypto.createHash('sha256').update(await fs.readFile(location)).digest('hex')}`);
    }
  };
  for (const scope of ['user', 'project'] as const) {
    await visit(portableRoot(setup, 'generic', scope));
    await visit(scope === 'user' ? path.join(setup.env.HOME!, '.config', 'opencode', 'plugins') : path.join(setup.cwd, '.opencode', 'plugins'));
  }
  return files.sort();
}

async function nativeRuntime(setup: Fixture) {
  const native = await createCodexNativeTestRuntime({ env: setup.env, layout: { fixtureCwd: setup.cwd } });
  return {
    nativeCliRunner: native.nativeCliRunner,
    codexManagerResolver: async () => ({
      kind: 'system' as const, version: '0.200.0', command: 'codex', argsPrefix: [] as string[],
    }),
  };
}

describe('scoped recovery integration', () => {
  beforeEach(() => { installNativeTestDiscovery(); });
  // Test Value Gate: preparation must retain a useful failure stage and known errno without exposing arbitrary error data.
  it.each(['ENAMETOOLONG', 'private-config-value'])('reports safe Portable preparation diagnostics (%s)', async (code) => {
    const setup = await fixture([{ name: 'alpha' }]);
    const privateMessage = 'renderer-secret-value C:\\private\\sensitive-config.json';
    const rename = fs.rename.bind(fs);
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (String(source).includes('.aw-stage-')
        && String(target).startsWith(path.join(setup.cwd, '.agent-workflows', '.local', 'portable'))) {
        throw Object.assign(new Error(privateMessage, { cause: new Error('private-cause') }), {
          code, path: 'private-path', syscall: 'private-syscall', stack: 'private-stack',
        });
      }
      return rename(source, target);
    });
    try {
      const plan = await prepareRecovery('sync', [], setup.options());
      const blocker = plan.receipt.targetResults[0]?.blockers.find((entry) => entry.code === 'portablePreparationFailed');
      expect(blocker?.message).toContain('materialize');
      if (code === 'ENAMETOOLONG') expect(blocker?.message).toContain(code);
      const serialized = JSON.stringify(plan.receipt);
      for (const secret of [privateMessage, 'private-config-value', 'private-cause', 'private-path', 'private-syscall', 'private-stack']) {
        expect(serialized).not.toContain(secret);
      }
      expect(plan.receipt.targetResults[0]).toMatchObject({ execution: 'not-run', observation: 'unknown' });
      expect(await portableOutputSnapshot(setup)).toEqual([]);
    } finally {
      failure.mockRestore();
    }
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
  });

  // Test Value Gate: read-only status must preserve the same safe failure context and must not prepare or publish output.
  it('reports the Portable generation path failure in status', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    const generationRoot = path.join(setup.cwd, '.agent-workflows', '.local', 'portable');
    await fs.ensureDir(generationRoot);
    const lstat = fs.lstat.bind(fs);
    const failure = vi.spyOn(fs, 'lstat').mockImplementation(async (candidate) => {
      if (String(candidate) === generationRoot) {
        throw Object.assign(new Error('private-config-value'), { code: 'EIO' });
      }
      return lstat(candidate);
    });
    try {
      const status = await readRecoveryStatus({ ...setup.options(), nativeObservations: [] });
      const blocker = status.inventory?.[0]?.targetResults[0]?.blockers
        .find((entry) => entry.code === 'portablePreparationFailed');
      expect(blocker, JSON.stringify(status)).toBeDefined();
      expect(blocker?.message).toContain('generation-path');
      expect(blocker?.message).toContain('EIO');
      expect(JSON.stringify(status)).not.toContain('private-config-value');
      expect(await portableOutputSnapshot(setup)).toEqual([]);
    } finally {
      failure.mockRestore();
    }
    expect(await fs.readdir(generationRoot)).toEqual([]);
  });

  it('reads complete Native inventory before filtering a User check and retains an unreadable inventory error', async () => {
    const setup = await fixture([{ name: 'alpha', native: true }, { name: 'beta', native: true }], 'user');
    await setTargets(setup.options(), ['claude']);
    const settings = path.join(setup.env.CLAUDE_CONFIG_DIR!, 'settings.json');
    const invalidBytes = '{unreadable native inventory';
    await fs.outputFile(settings, invalidBytes);
    const checked = await checkRecovery(['team/alpha'], { ...setup.options(), all: false });
    expect(checked.ok).toBe(false);
    expect(checked.requestedRoots).toEqual(['team/alpha']);
    expect(checked.errors).toContainEqual(expect.objectContaining({ code: 'nativeStateUnreadable' }));
    expect(checked.coverage).toMatchObject({ scopes: ['user'] });
    expect(checked.targetResults).toContainEqual(expect.objectContaining({ pluginId: 'team/alpha',
      agent: 'claude', scope: 'user', delivery: { kind: 'native', platform: 'claude' } }));
    expect(await fs.readFile(settings, 'utf8')).toBe(invalidBytes);
    expect(await portableOutputSnapshot(setup)).toEqual([]);
  });

  // Test Value Gate: a selected root must include its dependencies without turning another root into its requirement.
  it.each([false, true])('checks only the selected root closure while retaining complete User inventory (dependency=%s)', async (dependsOnBeta) => {
    const setup = await fixture([{ name: 'alpha', ...(dependsOnBeta ? { dependencies: ['beta'] } : {}) },
      { name: 'beta' }], 'user');
    const options = { ...setup.options(), all: false, nativeObservations: [] };
    expect((await runRecovery('sync', ['team/alpha'], options)).ok).toBe(true);
    await fs.remove(path.join(portableRoot(setup, 'generic', 'user'), 'beta'));
    const before = await portableOutputSnapshot(setup);
    const alpha = await checkRecovery(['team/alpha'], options);
    expect(alpha.requestedRoots).toEqual(['team/alpha']);
    expect(alpha.ok).toBe(!dependsOnBeta);
    expect(alpha.intent.roots).toEqual(['team/alpha', 'team/beta']);
    expect(alpha.coverage?.scopes).toEqual(['user']);
    expect((await checkRecovery(['team/beta'], options)).ok).toBe(false);
    expect((await checkRecovery([], { ...options, all: true })).ok).toBe(false);
    expect(await portableOutputSnapshot(setup)).toEqual(before);
  });

  // Test Value Gate: unreadable demand and a missing Agent selection must never appear as an empty success.
  it('keeps no-target, empty and invalid declarations distinct', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    await setTargets(setup.options(), []);
    const before = await fs.readFile(setup.intentPath);
    const missing = await runRecovery('sync', [], setup.options());
    expect(missing).toMatchObject({ kind: 'aw-recovery', scope: 'project', ok: false,
      intent: { roots: ['team/alpha'] }, requestedRoots: ['team/alpha'] });
    expect(missing.blockers.map((entry) => entry.code)).toContain('targetsNotConfigured');
    expect(await fs.readFile(setup.intentPath)).toEqual(before);

    await fs.writeJson(setup.intentPath, { schemaVersion: 3, kind: 'aw-plugin-intents', sources: {}, roots: [] });
    expect(await runRecovery('sync', [], setup.options())).toMatchObject({
      ok: true, requestedRoots: [], targetResults: [],
    });
    await fs.writeFile(setup.intentPath, '{broken');
    const invalid = await runRecovery('sync', [], setup.options());
    expect(invalid).toMatchObject({ ok: false, intent: { state: 'invalid' } });
    expect(invalid.blockers.map((entry) => entry.code)).toContain('pluginIntentStateInvalid');
    expect(await portableOutputSnapshot(setup)).toEqual([]);
  });

  // Test Value Gate: Native failure cannot silently install a Portable copy.
  it('retains Native delivery when the Native tool fails', async () => {
    const setup = await fixture([{ name: 'alpha', native: true }]);
    await setTargets(setup.options(), ['codex']);
    const nativeCliRunner = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'failed' }));
    const result = await runRecovery('sync', [], setup.options(), {
      nativeCliRunner, codexManagerResolver: async () => { throw new Error('native-fixture-failure'); },
    });
    expect(result.targetResults).toEqual([expect.objectContaining({
      pluginId: 'team/alpha', agent: 'codex', delivery: { kind: 'native', platform: 'codex' },
    })]);
    expect(result.ok).toBe(false);
    expect(await portableOutputSnapshot(setup)).toEqual([]);
  });

  // Test Value Gate: owned Portable cleanup must preserve foreign files and shared declaration bytes.
  it('cleans an owned Portable target without inventing a Native cleanup', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const owned = path.join(portableRoot(setup, 'generic'), 'alpha');
    const foreign = path.join(portableRoot(setup, 'generic'), 'foreign', 'SKILL.md');
    await fs.outputFile(foreign, 'Foreign.\n');
    const before = await fs.readFile(setup.intentPath);
    const nativeCliRunner = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'must not run' }));
    const result = await runRecovery('cleanup', ['team/alpha'], { ...setup.options(), all: false }, { nativeCliRunner });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.targetResults).toEqual([expect.objectContaining({
      pluginId: 'team/alpha', agent: 'generic', delivery: expect.objectContaining({ kind: 'agent-skills', provider: 'aw' }),
      execution: 'applied', blockers: [],
    })]);
    expect(nativeCliRunner).not.toHaveBeenCalled();
    expect(await fs.pathExists(owned)).toBe(false);
    expect(await fs.readFile(foreign, 'utf8')).toBe('Foreign.\n');
    expect(await fs.readFile(setup.intentPath)).toEqual(before);
  });

  // Test Value Gate: bounded ownership must permit offline cleanup even when strong configuration is damaged.
  it('cleans owned Portable output offline with damaged local state and preserves its bytes', async () => {
    const setup = await fixture([{ name: 'alpha', configurable: true }]);
    const plugin = (await readDemand(setup.options())).roots![0]!.plugin!;
    await writePluginConfigStore({ sourceId: 'team', sourceIdentity: plugin.sourceIdentity,
      pluginName: 'alpha', scope: 'user', cwd: setup.cwd, env: setup.env, values: { mode: 'saved' } });
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const preferencesPath = await resolvePreferencesPath(setup.options());
    const configPath = path.join(setup.env.AW_HOME!, 'plugin-config', 'team', 'alpha', 'config.json');
    const files = [setup.intentPath, preferencesPath, configPath];
    await Promise.all(files.map((file) => fs.writeFile(file, '{broken')));
    const before = await Promise.all(files.map((file) => fs.readFile(file)));
    await fs.remove(setup.sourceRoot);
    await fs.remove(path.join(setup.env.AW_HOME!, 'catalog-store'));
    const result = await runRecovery('cleanup', ['team/alpha'], { ...setup.options(['generic']), all: false });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(await fs.pathExists(path.join(portableRoot(setup, 'generic'), 'alpha'))).toBe(false);
    expect(await Promise.all(files.map((file) => fs.readFile(file)))).toEqual(before);
  });

  // Test Value Gate: narrowing a sync cannot remove a dependency still contributed by an unselected root and target.
  it('protects shared Portable dependencies outside the selected root and target', async (test) => {
    const timing = createCommandTestTiming(test);
    const setup = await timing.measure('fixture', 'shared Portable dependencies', () =>
      fixture([{ name: 'alpha' }, { name: 'beta', dependencies: ['alpha'], configurable: true }]));
    await setTargets(setup.options(), ['generic', 'opencode']);
    const options = { ...setup.options(), all: false };
    expect((await timing.measure('command', 'sync generic consumer', () =>
      runRecovery('sync', ['team/beta'], { ...options, targets: ['generic'] }))).ok).toBe(true);
    const shared = path.join(portableRoot(setup, 'generic'), 'alpha', 'SKILL.md');
    const consumer = path.join(portableRoot(setup, 'generic'), 'beta', 'SKILL.md');
    const before = await Promise.all([fs.readFile(shared), fs.readFile(consumer)]);
    const independent = await timing.measure('command', 'sync OpenCode provider', () =>
      runRecovery('sync', ['team/alpha'], { ...options, targets: ['opencode'] }));
    expect(independent.ok, JSON.stringify(independent)).toBe(true);
    expect(independent.targetResults.map((target) => target.agent)).toEqual(['opencode']);
    expect(await Promise.all([fs.readFile(shared), fs.readFile(consumer)])).toEqual(before);
    expect(await fs.pathExists(path.join(nativeSkillRoot(setup, 'beta')))).toBe(false);

    const reviewed = await timing.measure('review', 'prepare OpenCode provider', () =>
      prepareRecovery('sync', ['team/alpha'], { ...options, targets: ['opencode'] }));
    await setTargets(setup.options(), ['generic']);
    const stale = await timing.measure('review', 'reject changed targets', () => executeRecovery(reviewed));
    expect(stale.blockers.map((entry) => entry.code)).toContain('operationReviewStale');
    expect(stale.outputsMayHaveChanged).toBe(false);
    expect(await Promise.all([fs.readFile(shared), fs.readFile(consumer)])).toEqual(before);
    expect(await fs.pathExists(path.join(nativeSkillRoot(setup, 'alpha'), 'SKILL.md'))).toBe(true);
  }, 30_000);

  // Test Value Gate: Native refresh and Portable cleanup must preserve each other's valid output.
  it.for(['project', 'user'] as const)(
    'keeps mixed Native and Portable delivery idempotent in separate owned directories (%s)', async (scope, test) => {
      const timing = createCommandTestTiming(test);
      const setup = await timing.measure('fixture', 'mixed Native and Portable', () =>
        fixture([{ name: 'dual', native: true }], scope));
      const runtime = await nativeRuntime(setup);
      await fs.remove(setup.intentPath);
      await setTargets(setup.options(), ['codex', 'generic']);
      const options = { ...setup.options(), all: false };
      const installed = await timing.measure('command', 'install mixed output', () =>
        runRecovery('install', ['team/dual'], options, runtime));
      expect(installed.ok, JSON.stringify(installed)).toBe(true);
      expect(installed.targetResults.map(({ agent, delivery }) => [agent, delivery?.kind]))
        .toEqual([['codex', 'native'], ['generic', 'agent-skills']]);
      const portablePath = path.join(portableRoot(setup, 'generic', scope), 'dual', 'SKILL.md');
      const portableBytes = await fs.readFile(portablePath);
      const writes = await portableOutputSnapshot(setup);
      const owner = await fs.readJson(path.join(path.dirname(portablePath), SKILL_OWNER_MARKER));
      expect(owner).toMatchObject({ owner: 'agent-workflows', kind: 'portable-skill', platform: 'generic', scope });
      const repeated = await timing.measure('command', 'sync mixed output', () =>
        runRecovery('sync', ['team/dual'], options, runtime));
      expect(repeated.ok, JSON.stringify(repeated)).toBe(true);
      expect(repeated.remainingTargets).toEqual([]);
      expect(repeated.targetResults.find((target) => target.agent === 'generic')?.execution).toBe('no-op');
      expect(await portableOutputSnapshot(setup)).toEqual(writes);

      for (const narrowed of [
        { targets: ['codex'] },
        { exactTargets: [{ pluginId: 'team/dual', agent: 'codex' as const }] },
      ]) {
        const nativeOnly = await timing.measure('command', 'sync selected Native output', () =>
          runRecovery('sync', ['team/dual'], { ...options, ...narrowed }, runtime));
        expect(nativeOnly.ok, JSON.stringify(nativeOnly)).toBe(true);
        expect(nativeOnly.targetResults.map((target) => target.agent)).toEqual(['codex']);
        expect(await fs.readFile(portablePath)).toEqual(portableBytes);
        expect(await portableOutputSnapshot(setup)).toEqual(writes);
      }
      await fs.appendFile(portablePath, 'External edit.\n');
      const changedBytes = await fs.readFile(portablePath);
      const nativeOnly = await timing.measure('command', 'sync Native with edited Portable output', () =>
        runRecovery('sync', ['team/dual'], { ...options, targets: ['codex'] }, runtime));
      expect(nativeOnly.ok, JSON.stringify(nativeOnly)).toBe(true);
      expect(await fs.readFile(portablePath)).toEqual(changedBytes);
      expect((await timing.measure('command', 'check edited Portable output', () =>
        checkRecovery(['team/dual'], { ...options, targets: ['generic'], nativeObservations: [] }))).ok).toBe(false);
      const nativeConfig = scope === 'user'
        ? path.join(setup.env.AW_CODEX_HOME!, 'config.toml')
        : path.join(setup.cwd, '.codex', 'config.toml');
      const nativeConfigBytes = await fs.readFile(nativeConfig);
      const cleaned = await timing.measure('command', 'cleanup Portable output', () =>
        runRecovery('cleanup', ['team/dual'], { ...options, targets: ['generic'], force: true }, runtime));
      expect(cleaned.ok, JSON.stringify(cleaned)).toBe(true);
      expect(await fs.pathExists(portablePath)).toBe(false);
      expect(await fs.readFile(nativeConfig)).toEqual(nativeConfigBytes);
      expect((await timing.measure('command', 'sync Native after Portable cleanup', () =>
        runRecovery('sync', ['team/dual'], { ...options, targets: ['codex'] }, runtime))).ok).toBe(true);
  }, 30_000);

  // Test Value Gate: changing selected targets must preserve prior output while the replacement conflicts.
  it.each([false, true])('preserves a prior target while foreign output blocks its replacement (renamed Skill=%s)', async (renamedSkill) => {
    const setup = await fixture([{ name: 'alpha' }]);
    await setTargets(setup.options(), ['opencode']);
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const prior = path.join(nativeSkillRoot(setup, 'alpha'), 'SKILL.md');
    const priorBytes = await fs.readFile(prior);
    const skillName = renamedSkill ? 'current' : 'alpha';
    if (renamedSkill) {
      const pluginRoot = path.join(setup.sourceRoot, 'plugins', 'alpha');
      for (const root of ['skills', ...FIXTURE_TARGETS.map((target) => `${target}/skills`)]) {
        await fs.move(path.join(pluginRoot, root, 'alpha'), path.join(pluginRoot, root, skillName));
        await fs.writeFile(path.join(pluginRoot, root, skillName, 'SKILL.md'),
          `---\nname: ${skillName}\ndescription: Current fixture\n---\nCurrent.\n`);
      }
      await rebuildCatalogEntries(setup.sourceRoot, ['alpha']);
      await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: setup.env, impactConfirmed: true });
    }
    await setTargets(setup.options(), ['generic']);
    const replacement = path.join(portableRoot(setup, 'generic'), skillName);
    const foreign = path.join(replacement, 'SKILL.md');
    await fs.outputFile(foreign, 'Foreign replacement.\n');
    const before = await portableOutputSnapshot(setup);
    const blocked = await runRecovery('sync', [], setup.options());
    expect(blocked).toMatchObject({ ok: false, outputsMayHaveChanged: false });
    expect(blocked.targetResults[0]?.blockers.map((entry) => entry.code)).toContain('portableOutputConflict');
    expect(await portableOutputSnapshot(setup)).toEqual(before);
    expect(await fs.readFile(prior)).toEqual(priorBytes);

    const saved = path.join(setup.cwd, 'saved-foreign');
    await fs.move(replacement, saved);
    const reviewed = await prepareRecovery('sync', [], setup.options());
    expect(reviewed.receipt.targetResults[0]?.blockers).toEqual([]);
    await fs.move(saved, replacement);
    const stale = await executeRecovery(reviewed);
    expect(stale.blockers.map((entry) => entry.code)).toContain('operationReviewStale');
    expect(stale.outputsMayHaveChanged).toBe(false);
    expect(await fs.readFile(foreign, 'utf8')).toBe('Foreign replacement.\n');
    await fs.move(replacement, saved);
    const recovered = await runRecovery('sync', [], setup.options());
    expect(recovered.ok, JSON.stringify(recovered)).toBe(true);
    expect(await fs.readJson(path.join(replacement, SKILL_OWNER_MARKER)))
      .toMatchObject({ pluginId: 'team/alpha', platform: 'generic', skill: skillName });
    expect(await fs.readFile(prior)).toEqual(priorBytes);
    expect(await fs.readFile(path.join(saved, 'SKILL.md'), 'utf8')).toBe('Foreign replacement.\n');
  });

  // Test Value Gate: a late external claim invalidates only the unexecuted root's observations.
  it.each(['in preApply', 'before preApply', 'without a script'] as const)(
    'drops obsolete Portable observations after an external claim %s', async (timing) => {
      const preApply = timing === 'without a script' ? undefined : [
        "import fs from 'node:fs';",
        "process.chdir(JSON.parse(fs.readFileSync(0, 'utf8')).target.projectRoot);",
        "fs.writeFileSync('script-ran', 'yes');",
        "fs.mkdirSync('.agents/skills/beta', { recursive: true });",
        "fs.writeFileSync('.agents/skills/beta/SKILL.md', 'external bytes');",
      ].join('\n');
      const setup = await fixture([{ name: 'beta', dependencies: ['shared'], preApply }, { name: 'shared' }]);
      const review = await prepareRecovery('install', ['team/beta'], { ...setup.options(['generic']), all: false });
      expect(review.receipt.targetResults.find((target) => target.pluginId === 'team/beta'))
        .toMatchObject({ observation: 'missing', content: 'absent' });
      const root = portableRoot(setup, 'generic');
      const claimed = path.join(root, 'beta', 'SKILL.md');
      const receipt = await executeRecovery(review, { runtime: { debugLogger: { log: async (event) => {
        if (timing !== 'in preApply' && event.data?.name === 'recovery.child.execute' && event.data.phase === 'success'
          && await fs.pathExists(path.join(root, 'shared', SKILL_OWNER_MARKER)) && !await fs.pathExists(claimed)) {
          await fs.outputFile(claimed, 'external bytes');
        }
      } } } });
      expect(receipt.targetResults.find((target) => target.pluginId === 'team/shared')).toMatchObject({
        execution: 'applied', observation: 'verified', content: 'satisfied', scope: 'project', relation: 'dependency',
      });
      const beta = receipt.targetResults.find((target) => target.pluginId === 'team/beta');
      expect(beta).toMatchObject({ execution: 'not-run', observation: 'unknown', content: 'unknown', scope: 'project',
        relation: 'root', blockers: expect.arrayContaining([expect.objectContaining({ code: 'operationReviewStale' })]),
        backend: expect.arrayContaining([expect.objectContaining({ skill: 'beta', observation: 'unknown', ownership: 'unknown' })]) });
      expect(receipt.recoveryActions.some((action) => action.includes('aw plugin sync team/beta --context project --target generic'))).toBe(true);
      expect(await fs.readFile(claimed, 'utf8')).toBe('external bytes');
      expect(await fs.pathExists(path.join(root, 'beta', SKILL_OWNER_MARKER))).toBe(false);
      expect(await fs.pathExists(path.join(setup.cwd, 'script-ran'))).toBe(timing === 'in preApply');
    });

  // A retry of a Project root must verify its inherited provider without repeating a healthy User hook.
  it.each([
    ['generic', 'root'], ['generic', 'exact Project target'], ['generic', 'drift after hook'],
    ['codex', 'root'], ['codex', 'drift after hook'], ['codex', 'missing provider'],
    ['claude', 'root'], ['claude', 'drift after hook'],
  ] as const)('recovers a Project dependency on %s (%s)', async (agent, scenario) => {
    const isolated = getCurrentSourceTestIsolation();
    const trace = path.join(isolated.layout.fixtureCwd, 'pre-apply-trace');
    const control = path.join(isolated.layout.fixtureCwd, 'project-pre-apply');
    const changeFile = path.join(isolated.layout.fixtureCwd, 'provider-file');
    const userSkill = path.join(isolated.env.HOME!, '.agents', 'skills', 'shared');
    const hook = [
      "import fs from 'node:fs';",
      "const { plugin, target } = JSON.parse(fs.readFileSync(0, 'utf8'));",
      String.raw`fs.appendFileSync(${JSON.stringify(trace)}, plugin.name + '/' + target.scope + '\n');`,
      `const action = fs.readFileSync(${JSON.stringify(control)}, 'utf8');`,
      "if (plugin.name === 'beta' && action === 'fail') process.exit(17);",
      `if (plugin.name === 'beta' && action === 'change provider') fs.writeFileSync(fs.readFileSync(${JSON.stringify(changeFile)}, 'utf8'), 'External bytes.');`,
    ].join('\n');
    const native = agent !== 'generic';
    const drift = scenario === 'drift after hook';
    const setup = await fixture([{ name: 'beta', dependencies: ['shared'], preApply: hook, native },
      { name: 'shared', preApply: hook, native }]);
    const runtime = agent === 'claude' ? (await createClaudeNativeTestRuntime({ env: setup.env, layout: { fixtureCwd: setup.cwd } })).runtime
      : agent === 'codex' ? await nativeRuntime(setup) : undefined;
    if (native) await setTargets(setup.options(), [agent]);
    await fs.remove(setup.intentPath);
    const project = { ...setup.options([agent]), all: false };
    const user = { ...project, scope: 'user' as const, context: 'user' as const };
    const retry = scenario === 'exact Project target' ? { ...project,
      exactTargets: [{ pluginId: 'team/beta', agent: 'generic' as const, scope: 'project' as const }] } : project;
    const hooks = async () => (await fs.readFile(trace, 'utf8')).trim().split('\n');
    await fs.writeFile(control, 'fail');
    const installed = await runRecovery('install', ['team/shared'], user, runtime);
    expect(installed.ok).toBe(true);
    const packageRoot = installed.targetResults[0]?.deploymentPlans?.flatMap((plan) => plan.effects)
      .find((effect) => effect.kind === 'publish-package')?.destination;
    const providerFile = native ? path.join(packageRoot!, 'skills', 'shared', 'SKILL.md') : path.join(userSkill, 'README.md');
    await fs.writeFile(changeFile, providerFile);
    expect(await fs.pathExists(providerFile)).toBe(true);
    const providerBefore = await fs.readFile(providerFile);
    const failed = await runRecovery('install', ['team/beta'], project, runtime);
    expect(failed).toMatchObject({ ok: false, declarationChanged: true,
      remainingTargets: [expect.objectContaining({ pluginId: 'team/beta', agent, scope: 'project' })] });
    expect(await hooks()).toEqual(['shared/user', 'beta/project']);
    await fs.writeFile(trace, '');
    await fs.writeFile(control, drift ? 'change provider' : 'ready');
    if (scenario === 'missing provider') await fs.remove(packageRoot!);
    const reviewed = await prepareRecovery('sync', ['team/beta'], retry, runtime);
    const result = await executeRecovery(reviewed);
    expect(await hooks()).toEqual(scenario === 'missing provider' ? ['shared/user', 'beta/project'] : ['beta/project']);
    const location = path.join(portableRoot(setup, 'generic'), 'beta', 'SKILL.md');
    if (native && drift) {
      expect(await fs.readFile(providerFile, 'utf8')).toBe('External bytes.');
      expect(result.ok, JSON.stringify(result.targetResults.map((target) => [target.pluginId, target.execution, target.blockers]))).toBe(false);
      const consumer = result.targetResults.find((target) => target.pluginId === 'team/beta');
      expect(consumer?.blockers.length).toBeGreaterThan(0);
      expect(await fs.pathExists(path.join(path.dirname(packageRoot!), 'beta'))).toBe(false);
    } else if (drift) {
      expect(result).toMatchObject({ ok: false, targetResults: expect.arrayContaining([
        expect.objectContaining({ pluginId: 'team/beta', execution: 'not-run', blockers: expect.arrayContaining([
          expect.objectContaining({ code: 'operationReviewStale' })]) })]) });
      expect(await fs.pathExists(location)).toBe(false);
      expect(await fs.readFile(path.join(userSkill, 'README.md'), 'utf8')).toBe('External bytes.');
      await fs.remove(userSkill);
      await fs.writeFile(control, 'ready');
      await fs.writeFile(trace, '');
      const repaired = await runRecovery('sync', ['team/beta'], project, runtime);
      expect(repaired.ok, JSON.stringify(repaired.errors)).toBe(true);
      expect(await hooks()).toEqual(['shared/user', 'beta/project']);
    } else {
      expect(result.ok, JSON.stringify(result.errors)).toBe(true);
      const consumer = result.targetResults.find((target) => target.pluginId === 'team/beta');
      expect(consumer).toMatchObject({ scope: 'project', relation: 'root', observation: 'verified' });
      if (scenario === 'missing provider') {
        expect(await fs.readFile(providerFile, 'utf8')).toContain('shared');
      } else if (native) {
        const root = result.rootResults?.find((entry) => entry.pluginId === 'team/beta'
          && entry.target === agent && entry.requirementScope === 'project');
        expect(root?.dependencies).toEqual(expect.arrayContaining([expect.objectContaining({
          kind: 'bound', pluginId: 'team/shared', providerScope: 'user',
          assessment: expect.objectContaining({ deployments: expect.arrayContaining([expect.objectContaining({
            package: 'present', ownership: 'aw', integrity: 'intact',
          })]) }),
        })]));
        expect(await fs.readFile(providerFile)).toEqual(providerBefore);
      } else {
        expect(result.targetResults.find((target) => target.pluginId === 'team/shared')).toMatchObject({
          scope: 'user', relation: 'dependency', execution: 'no-op', observation: 'verified' });
      }
      await fs.writeFile(trace, '');
      expect((await runRecovery('sync', ['team/shared'], user, runtime)).ok).toBe(true);
      expect(await hooks()).toEqual(['shared/user']);
    }
    if (!native) {
      expect(await fs.readFile(location, 'utf8')).toContain('beta');
      expect(await fs.readJson(path.join(userSkill, SKILL_OWNER_MARKER))).toMatchObject({ pluginId: 'team/shared', scope: 'user' });
    }
  }, 30_000);

  // Test Value Gate: changed Review evidence prevents all backend writes.
  it.each(['intent', 'preferences', 'footprint'])('rejects changed %s after Review', async (change) => {
    const setup = await fixture([{ name: 'alpha' }]);
    const plan = await prepareRecovery('sync', [], setup.options());
    expect(plan.receipt.targetResults[0]?.blockers).toEqual([]);
    if (change === 'intent') await fs.appendFile(setup.intentPath, '\n');
    else if (change === 'preferences') {
      const filePath = await resolvePreferencesPath(setup.options());
      await fs.outputFile(filePath, JSON.stringify(createEmptyPreferences()));
    } else await fs.outputFile(path.join(portableRoot(setup, 'generic'), 'alpha', 'SKILL.md'), 'Foreign.\n');
    const before = await portableOutputSnapshot(setup);
    const result = await executeRecovery(plan);
    expect(result.blockers.map((entry) => entry.code)).toContain('operationReviewStale');
    expect(result.outputsMayHaveChanged).toBe(false);
    expect(await portableOutputSnapshot(setup)).toEqual(before);
  });

  it.each(['source-config', 'active', 'plugin-config'])(
    'rejects changed %s before the first backend write', async (change) => {
      const setup = await fixture([{ name: 'alpha', configurable: true }]);
      const plan = await prepareRecovery('sync', [], setup.options());
      expect(plan.receipt.targetResults[0]?.blockers).toEqual([]);
      if (change === 'source-config') {
        const snapshot = await readCatalogSourcesConfigSnapshot(setup.env);
        await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
          { id: 'team', type: 'path', primary: true, path: setup.sourceRoot, autoCheck: false },
        ] }, expectedDigest: snapshot.digest, env: setup.env });
      } else if (change === 'active') {
        await fs.writeFile(path.join(setup.sourceRoot, 'plugins', 'alpha', 'README.md'), 'Changed bundle.\n');
        await rebuildCatalogEntries(setup.sourceRoot, ['alpha']);
        await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: setup.env, impactConfirmed: true });
      } else {
        const plugin = (await readDemand(setup.options())).roots![0]!.plugin!;
        await writePluginConfigStore({ sourceId: 'team', sourceIdentity: plugin.sourceIdentity,
          pluginName: 'alpha', scope: 'user', cwd: setup.cwd, env: setup.env, values: { mode: 'second' } });
      }
      const result = await executeRecovery(plan);
      expect(result.blockers.map((entry) => entry.code)).toContain('operationReviewStale');
      expect(result.outputsMayHaveChanged).toBe(false);
      expect(await portableOutputSnapshot(setup)).toEqual([]);
    });

  // Test Value Gate: an unavailable source must not stop an independent source from recovering.
  it('keeps an independent success when refresh of another source fails', async () => {
    const setup = await fixture([{ name: 'alpha' }, { name: 'beta' }]);
    const offlineRoot = path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, 'offline-source');
    await fs.copy(setup.sourceRoot, offlineRoot);
    const markerPath = path.join(offlineRoot, '.aw-generated.json');
    const marker = await fs.readJson(markerPath) as { workspaceIdentity: string };
    await fs.writeJson(markerPath, { ...marker, workspaceIdentity: 'fixture:offline-refresh' });
    const sourceConfig = await readCatalogSourcesConfigSnapshot(setup.env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
      { id: 'team', type: 'path', primary: true, path: setup.sourceRoot },
      { id: 'offline', type: 'path', primary: false, path: offlineRoot },
    ] }, expectedDigest: sourceConfig.digest, env: setup.env });
    await syncCatalogSourceGeneration({ sourceId: 'offline', cliVersion: '1.0.0', env: setup.env });
    const intent = await fs.readJson(setup.intentPath) as {
      sources: Record<string, { logicalIdentity: string }>; roots: Array<{ pluginId: string }>;
    };
    intent.sources.offline = { logicalIdentity: 'fixture:offline-refresh' };
    intent.roots = [{ pluginId: 'team/alpha' }, { pluginId: 'offline/beta' }];
    await fs.writeJson(setup.intentPath, intent);
    const before = await fs.readFile(setup.intentPath);
    await fs.remove(offlineRoot);
    const result = await runRecovery('sync', [], { ...setup.options(), refresh: true });
    expect(result.ok).toBe(false);
    expect(result.targetResults.find((target) => target.pluginId === 'offline/beta')?.blockers.length).toBeGreaterThan(0);
    expect(result.targetResults.find((target) => target.pluginId === 'team/alpha')?.execution).toBe('applied');
    expect(result.remainingTargets.map((target) => target.pluginId)).toContain('offline/beta');
    expect(await fs.pathExists(path.join(portableRoot(setup, 'generic'), 'alpha', 'SKILL.md'))).toBe(true);
    expect(await fs.readFile(setup.intentPath)).toEqual(before);
  });

  // Test Value Gate: exact retry pairs cannot turn into a Cartesian product of roots and Agents.
  it('runs only exact non-rectangular retry pairs and preserves declaration bytes', async () => {
    const setup = await fixture([{ name: 'alpha' }, { name: 'beta' }]);
    await setTargets(setup.options(), ['generic', 'opencode']);
    const before = await fs.readFile(setup.intentPath);
    const result = await runRecovery('sync', [], {
      ...setup.options(), exactTargets: [
        { pluginId: 'team/alpha', agent: 'generic' }, { pluginId: 'team/beta', agent: 'opencode' },
      ],
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.targetResults.map(({ pluginId, agent }) => [pluginId, agent])).toEqual([
      ['team/alpha', 'generic'], ['team/beta', 'opencode'],
    ]);
    expect(await fs.pathExists(path.join(portableRoot(setup, 'generic'), 'alpha', 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(nativeSkillRoot(setup, 'beta'), 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(portableRoot(setup, 'generic'), 'beta'))).toBe(false);
    expect(await fs.pathExists(path.join(nativeSkillRoot(setup, 'alpha')))).toBe(false);
    expect(await fs.readFile(setup.intentPath)).toEqual(before);
  });

  it('rejects an exact retry pair outside the selected roots before output writes', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    const before = await fs.readFile(setup.intentPath);
    const result = await runRecovery('sync', [], {
      ...setup.options(), exactTargets: [{ pluginId: 'team/misspelled', agent: 'generic' }],
    });
    expect(result.ok).toBe(false);
    expect(result.blockers.map((entry) => entry.code)).toContain('invalidExactTargets');
    expect(result.outputsMayHaveChanged).toBe(false);
    expect(await fs.readFile(setup.intentPath)).toEqual(before);
    expect(await portableOutputSnapshot(setup)).toEqual([]);
  });

  // Test Value Gate: machine Agent policy cannot rewrite shared Intent or silently delete another target's output.
  it('keeps shared bytes and prior output when local Agent selection changes', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    const before = await fs.readFile(setup.intentPath);
    expect((await targetsSet({ cwd: setup.cwd, env: setup.env, targets: ['generic'] })).ok).toBe(true);
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const genericSkill = path.join(portableRoot(setup, 'generic'), 'alpha', 'SKILL.md');
    const genericBytes = await fs.readFile(genericSkill);
    expect((await targetsSet({ cwd: setup.cwd, env: setup.env, targets: ['opencode'], force: true })).ok).toBe(true);
    const second = await runRecovery('sync', [], setup.options());
    expect(second.selection.agents).toEqual(['opencode']);
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(await fs.pathExists(path.join(nativeSkillRoot(setup, 'alpha'), 'SKILL.md'))).toBe(true);
    expect(await fs.readFile(genericSkill)).toEqual(genericBytes);
    expect(await fs.readFile(setup.intentPath)).toEqual(before);
  });

  // Test Value Gate: CLI policy apply must obtain deletion authorization before any preference or output write.
  it.each(['set', 'exclude'] as const)('does not save a candidate policy for CLI %s --apply without confirmation', async (action) => {
    const setup = await fixture([{ name: 'alpha' }]);
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const preferencesPath = await resolvePreferencesPath(setup.options());
    const before = await fs.readFile(preferencesPath);
    const outputs = await portableOutputSnapshot(setup);
    const options = { cwd: setup.cwd, env: setup.env, context: setup.scope,
      cliVersion: '1.0.0', apply: true, runtime: { directCli: true } };
    const result = action === 'set'
      ? await targetsSet({ ...options, targets: ['opencode'], force: true })
      : await targetsChangeExclusion({ ...options, selector: 'team/alpha', target: 'generic', excluded: true });
    expect(result.ok).toBe(false);
    expect(result.preferencesChanged).toBe(false);
    expect(result.outputsMayHaveChanged).toBe(false);
    expect(result.confirmation).toMatchObject({ required: true, provided: false,
      effects: expect.arrayContaining([expect.objectContaining({ code: 'removeOwnedOutput' })]) });
    expect(result.blockers.map((entry) => entry.code)).toContain('confirmationRequired');
    expect(await fs.readFile(preferencesPath)).toEqual(before);
    expect(await portableOutputSnapshot(setup)).toEqual(outputs);
  });

  it('saves an authorized CLI candidate policy and applies its new target', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const intentBefore = await fs.readFile(setup.intentPath);
    const result = await targetsSet({ cwd: setup.cwd, env: setup.env, context: setup.scope,
      cliVersion: '1.0.0', apply: true, yes: true, targets: ['opencode'], force: true, runtime: { directCli: true } });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.preferencesChanged).toBe(true);
    expect(result.policy?.targets).toEqual(['opencode']);
    expect(await fs.pathExists(path.join(nativeSkillRoot(setup, 'alpha'), 'SKILL.md'))).toBe(true);
    expect(await fs.pathExists(path.join(portableRoot(setup, 'generic'), 'alpha'))).toBe(false);
    expect(await fs.readFile(setup.intentPath)).toEqual(intentBefore);
  });

  it('rejects a CLI candidate policy when preferences change after preparation', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const outputs = await portableOutputSnapshot(setup);
    let changed = false;
    const result = await targetsSet({ cwd: setup.cwd, env: setup.env, context: setup.scope,
      cliVersion: '1.0.0', apply: true, yes: true, targets: ['opencode'], force: true, runtime: { directCli: true,
        debugLogger: { log: async (event) => {
          if (!changed && event.type === 'performance:stage' && event.data?.name === 'recovery.plan'
            && event.data.phase === 'success') {
            changed = true;
            await setTargets(setup.options(), ['cursor']);
          }
        } },
      } });
    expect(changed).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.preferencesChanged).toBe(false);
    expect(result.blockers.map((entry) => entry.code)).toContain('operationReviewStale');
    expect((await fs.readJson(await resolvePreferencesPath(setup.options()))).targets).toEqual(['cursor']);
    expect(await portableOutputSnapshot(setup)).toEqual(outputs);
    expect(await fs.pathExists(path.join(nativeSkillRoot(setup, 'alpha')))).toBe(false);
  });

  // Test Value Gate: missing machine targets reject install before declaration; a later output failure retains its verified root.
  it('rejects install before declaration without targets and retains a verified root after an output conflict', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    const installOptions = { ...setup.options(), all: false };
    await fs.remove(setup.intentPath);
    const planned = await prepareRecovery('install', ['team/alpha'], installOptions);
    expect(planned.plannedImpact).toMatchObject({ declaration: true });
    expect(await fs.pathExists(setup.intentPath)).toBe(false);
    expect(await portableOutputSnapshot(setup)).toEqual([]);
    await planned.context.dispose();
    await setTargets(setup.options(), []);
    const noTarget = await runRecovery('install', ['team/alpha'], installOptions);
    expect(noTarget.blockers.map((entry) => entry.code)).toContain('targetsNotConfigured');
    expect(noTarget.declarationChanged).toBe(false);
    expect(await fs.pathExists(setup.intentPath)).toBe(false);
    expect(await portableOutputSnapshot(setup)).toEqual([]);
    await setTargets(setup.options(), ['generic']);
    const foreign = path.join(portableRoot(setup, 'generic'), 'alpha', 'SKILL.md');
    await fs.outputFile(foreign, 'Foreign.\n');
    const failed = await runRecovery('install', ['team/alpha'], installOptions);
    expect(failed.ok).toBe(false);
    expect(failed.declarationChanged).toBe(true);
    expect((await fs.readJson(setup.intentPath)).roots).toEqual([{ pluginId: 'team/alpha' }]);
    expect(await fs.readFile(foreign, 'utf8')).toBe('Foreign.\n');
  });

  // Test Value Gate: an unreadable owner must remain unknown; retained identity permits bounded damaged-output cleanup.
  it('distinguishes missing output from unreadable ownership and permits bounded damaged-owner cleanup', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    const options = { ...setup.options(), nativeObservations: [] };
    const missing = await readRecoveryStatus(options);
    expect(missing.inventory?.[0]?.targetResults[0]).toMatchObject({ content: 'absent', observation: 'missing' });
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const owned = path.join(portableRoot(setup, 'generic'), 'alpha');
    const ownerPath = path.join(owned, SKILL_OWNER_MARKER);
    const owner = await fs.readJson(ownerPath);
    const before = await fs.readFile(setup.intentPath);
    await fs.writeFile(ownerPath, '{broken');
    const unknown = await readRecoveryStatus(options);
    expect(unknown.inventory?.[0]?.targetResults[0]).toMatchObject({ observation: 'unknown', content: 'unknown' });
    expect(unknown.inventory?.[0]?.targetResults[0]?.blockers.map((entry) => entry.code)).toContain('portableOwnerInvalid');
    const unsafe = await runRecovery('cleanup', ['team/alpha'], { ...setup.options(), all: false, force: true });
    expect(unsafe.ok).toBe(false);
    expect(await fs.pathExists(owned)).toBe(true);
    await fs.writeJson(ownerPath, { ...owner, filesDigest: 'damaged' });
    const foreign = path.join(portableRoot(setup, 'generic'), 'foreign', 'SKILL.md');
    await fs.outputFile(foreign, 'Foreign.\n');
    const cleaned = await runRecovery('cleanup', ['team/alpha'], { ...setup.options(), all: false, force: true });
    expect(cleaned.ok, JSON.stringify(cleaned)).toBe(true);
    expect(await fs.pathExists(owned)).toBe(false);
    expect(await fs.readFile(foreign, 'utf8')).toBe('Foreign.\n');
    expect(await fs.readFile(setup.intentPath)).toEqual(before);
  });

  // Test Value Gate: equivalent paths to one repository must show the same status without modifying outputs or declarations.
  it('observes one satisfied target from root, subdirectory and alias', async () => {
    const setup = await fixture([{ name: 'alpha' }]);
    expect((await runRecovery('sync', [], setup.options())).ok).toBe(true);
    const subdirectory = path.join(setup.cwd, 'src');
    const alias = path.join(path.dirname(setup.cwd), 'recovery-project-alias');
    await fs.ensureDir(subdirectory);
    await fs.symlink(setup.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const intentBytes = await fs.readFile(setup.intentPath);
    const writes = await portableOutputSnapshot(setup);
    const statuses = [];
    for (const cwd of [setup.cwd, subdirectory, alias]) statuses.push(await readRecoveryStatus({
      cwd, env: setup.env, cliVersion: '1.0.0', nativeObservations: [],
    }));
    for (const status of statuses) expect(status).toMatchObject({
      schemaVersion: 1, kind: 'aw-recovery-status', scope: 'project', ok: true,
      allSatisfied: true, errors: [], inventory: [{ pluginId: 'team/alpha', targetResults: [{
        agent: 'generic', content: 'satisfied', observation: 'verified', blockers: [],
      }] }],
    });
    expect(statuses[1]).toEqual(statuses[0]);
    expect(statuses[2]).toEqual(statuses[0]);
    expect(await portableOutputSnapshot(setup)).toEqual(writes);
    expect(await fs.readFile(setup.intentPath)).toEqual(intentBytes);
  });
});
