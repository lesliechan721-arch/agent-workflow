import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { setExclusions, setTargets } from '../../src/intent/deployment-preferences.js';
import { resolveActiveCatalogGeneration } from '../../src/utils/catalog-generation-resolver.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture, rewriteActiveCatalogCapabilities } from '../helpers/catalog-source-fixture.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCodexNativeTestRuntime } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function installFixture(target: 'generic' | 'codex', skills = true, secondSkill = false) {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  const source = path.join(cwd, 'status-source');
  const skillName = 'demo-skill';
  const pluginId = 'team/demo';
  const create = async (version: string, prompt = 'Review the work.') => {
    for (const name of !skills ? [] : secondSkill ? [skillName, 'second-skill'] : [skillName]) {
      const skill = path.join(source, 'plugins', 'demo', 'skills', name);
      await fs.outputFile(path.join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: Fixture skill.\n---\n`);
      await fs.outputFile(path.join(skill, 'README.md'), 'Fixture skill.\n');
    }
    await createCatalogSnapshotFixture(source, 'demo', [], undefined, (manifest) => {
      manifest.version = version;
      manifest.platforms = [target];
      manifest.skills = skills ? './skills' : undefined;
      manifest.extensions = target === 'codex' ? { agents: [{ name: 'reviewer', description: 'Reviewer.', prompt }] } : undefined;
    });
  };
  await create('1.0.0');
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
    { id: 'team', type: 'path', primary: true, path: source },
  ] }, expectedDigest: config.digest, env });
  const activate = () => syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env, impactConfirmed: true });
  await activate();
  await setTargets({ cwd, env, scope: 'user' }, [target]);
  const runtime = target === 'codex' ? await createCodexNativeTestRuntime(isolation) : undefined;
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner: runtime?.nativeCliRunner });
  const installed = await run('install', pluginId, '--scope', 'user', '--yes');
  expect(installed.exitCode, installed.stdout).toBe(0);
  const query = () => run('status', pluginId, '--context', 'user');
  const requireRetiredCapability = () => rewriteActiveCatalogCapabilities({ sourceId: 'team', env,
    requiredCapabilities: ['aw.catalog-snapshot.v7', 'aw.plugin-recovery.v2'] });
  return { source, create, activate, cwd, env, requireRetiredCapability, query, run, pluginId,
    installedSkill: path.join(env.HOME!, '.agents', 'skills', skillName, 'SKILL.md') };
}

const installedGeneric = {
  package: 'present', ownership: 'aw', integrity: 'intact', installedVersion: '1.0.0',
  installedComponents: [expect.objectContaining({ id: 'skill:demo-skill', presence: 'present' })],
};

async function dependencyStatusFixture(target: 'generic' | 'claude', dependencies: string[] = ['leaf']) {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  const source = path.join(cwd, 'status-source');
  await fs.ensureDir(path.join(cwd, '.git'));
  for (const name of ['app', 'leaf']) {
    const skill = path.join(source, 'plugins', name, 'skills', name + '-skill');
    await fs.outputFile(path.join(skill, 'SKILL.md'), `---\nname: ${name}-skill\ndescription: Fixture skill.\n---\n`);
    await fs.outputFile(path.join(skill, 'README.md'), 'Fixture skill.\n');
  }
  await createDependencyCatalogSnapshotFixture(source, ['app', 'leaf'].map((name) => ({
    name, dependencies: name === 'app' && dependencies.length ? dependencies : undefined,
    configureManifest(manifest) {
      manifest.platforms = [target];
      manifest.skills = './skills';
      manifest.extensions = undefined;
    },
  })));
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: source }] },
    expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env, impactConfirmed: true });
  const location = { cwd, env, scope: 'user' as const };
  await setTargets(location, [target]);
  const claude = target === 'claude' ? await createClaudeNativeTestRuntime(isolation) : undefined;
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner: claude?.nativeCliRunner });
  async function install(pluginId: string, scope: 'user' | 'project' = 'user') {
    const installed = await run('install', pluginId, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }
  return { cwd, claude, location, install, run };
}

describe('plugin status retained outputs', () => {
  // Test Value Gate: narrowing a healthy read may lose coverage but cannot manufacture local residue.
  it('keeps convergence unknown when a second healthy Generic root is outside the selection', async () => {
    const { install, run } = await dependencyStatusFixture('generic', []);
    await install('team/app');
    await install('team/leaf');

    const full = await run('status', '--context', 'user');
    expect(full.exitCode, full.stdout).toBe(0);
    expect(full.parseJsonStdout()).toMatchObject({ data: { allSatisfied: true, inSync: true, extraObserved: [] } });
    const exact = await run('status', 'team/app', '--context', 'user');
    expect(exact.exitCode, exact.stdout).toBe(0);
    expect(exact.parseJsonStdout()).toMatchObject({ data: { allSatisfied: null, inSync: null, extraObserved: [],
      coverage: { requestComplete: true }, inventory: [{ pluginId: 'team/app', targetResults: [{ summary: 'ready' }] }],
    } });
  });

  // Test Value Gate: excluding a dependency leaves real Skill files observable when they have not been removed.
  it('observes an installed Generic dependency after excluding its target', async () => {
    const { install, location, run } = await dependencyStatusFixture('generic');
    await install('team/app');
    const skill = path.join(location.env.HOME!, '.agents', 'skills', 'leaf-skill', 'SKILL.md');
    const bytes = await fs.readFile(skill, 'utf8');
    await setExclusions(location, [{ plugin: 'team/leaf', target: 'generic' }], async () => {});

    const blocked = await run('status', 'team/app', '--context', 'user');
    expect(blocked.parseJsonStdout()).toMatchObject({ data: { inventory: [{ targetResults: [{ summary: 'blocked',
      dependencies: [{ kind: 'unbound', pluginId: 'team/leaf', reasonCode: 'dependencyExcluded' }],
    }] }] } });
    const exact = await run('status', 'team/leaf', '--context', 'user');
    expect(exact.parseJsonStdout()).toMatchObject({ data: { inventory: [], extraObserved: [{
      pluginId: 'team/leaf', target: 'generic', scope: 'user',
      assessment: { deployments: [{ package: 'present', ownership: 'aw', integrity: 'intact',
        installedComponents: [{ id: 'skill:leaf-skill', presence: 'present' }] }] },
    }] } });
    expect(await fs.readFile(skill, 'utf8')).toBe(bytes);
  });

  // Test Value Gate: explicitly selecting an installed dependency exposes its contribution without changing the declared-root counts.
  it('displays selected dependencies without counting them as declared roots or root targets', async () => {
    const { install, run } = await dependencyStatusFixture('generic');
    await install('team/app');

    const exact = await run('status', 'team/app', 'team/leaf', '--context', 'user');
    expect(exact.exitCode, exact.stdout).toBe(0);
    expect(exact.parseJsonStdout()).toMatchObject({ data: {
      requirements: { declarations: [{ scope: 'user', roots: ['team/app'] }] },
      rootCounts: { unit: 'root', ready: 1 }, targetCounts: { unit: 'target', ready: 1 },
      inventory: [
        { pluginId: 'team/app' },
        { pluginId: 'team/leaf', targetResults: [{ summary: 'ready',
          contributions: [{ root: 'team/app', scope: 'user', path: ['team/app', 'team/leaf'] }] }] },
      ],
    } });
  });

  // Test Value Gate: the same effective host state can come from User or Project settings, and recovery uses the diagnostic scope.
  it('attributes inherited Claude activation to the scope that disables it', async () => {
    const { cwd, claude, install, run } = await dependencyStatusFixture('claude');
    await install('team/leaf');
    await install('team/app', 'project');
    const settingsPath = path.join(claude!.claudeHome, 'settings.json');
    const settings = await fs.readJson(settingsPath);
    const key = Object.keys(settings.enabledPlugins).find((id) => id.startsWith('leaf@'))!;
    expect(settings.enabledPlugins[key]).toBe(true);
    const query = () => run('status', 'team/app', '--context', 'project');
    const diagnosticScopes = (status: Awaited<ReturnType<typeof query>>) => status
      .parseJsonStdout<{ diagnostics: Array<{ code: string; subject?: { scope: string; pluginId: string } }> }>()
      .diagnostics.filter(({ code, subject }) => code === 'nativeActivationDisabled' && subject?.pluginId === 'team/leaf')
      .map(({ subject }) => subject!.scope);

    await fs.writeJson(settingsPath, { ...settings, enabledPlugins: { ...settings.enabledPlugins, [key]: false } });
    const userDisabled = await query();
    await fs.outputJson(path.join(cwd, '.claude', 'settings.local.json'), { enabledPlugins: { [key]: false } });
    const projectDisabled = await query();

    expect(diagnosticScopes(userDisabled)).toEqual(['user']);
    expect(diagnosticScopes(projectDisabled)).toEqual(['project']);
  });

  // Test Value Gate: removing one fact from the public observation would turn an upgradable package into an unknown or hide its damage.
  it('reports an old Generic version separately from damage to its Skill', async () => {
    const { create, activate, query, installedSkill } = await installFixture('generic');
    await create('2.0.0');
    await activate();

    const intact = await query();
    const damagedSkill = 'modified';
    await fs.writeFile(installedSkill, damagedSkill);
    const damaged = await query();
    expect(intact.exitCode, intact.stdout).toBe(0);
    expect(intact.parseJsonStdout()).toMatchObject({ data: { allSatisfied: false, inSync: false, inventory: [{
      targetResults: [{ summary: 'update-available', own: { expectedVersion: '2.0.0',
        alignment: { inputMatch: 'outdated', outputHealth: 'intact' }, deployments: [installedGeneric] } }],
    }] } });
    expect(damaged.parseJsonStdout()).toMatchObject({ data: { inventory: [{
      targetResults: [{ own: { alignment: { inputMatch: 'outdated', outputHealth: 'damaged' },
        deployments: [{ package: 'present', ownership: 'aw', integrity: 'corrupted', installedVersion: '1.0.0' }] } }],
    }] } });
    expect(await fs.readFile(installedSkill, 'utf8')).toBe(damagedSkill);
  });

  // Test Value Gate: each legacy owner proves its own receipt through the original tree hash.
  it('preserves an independently verified legacy Generic version when another Skill is damaged', async () => {
    const { create, activate, query, installedSkill } = await installFixture('generic', true, true);
    const secondSkill = path.join(path.dirname(path.dirname(installedSkill)), 'second-skill', 'SKILL.md');
    for (const skill of [installedSkill, secondSkill]) {
      const markerPath = path.join(path.dirname(skill), SKILL_OWNER_MARKER);
      const marker = await fs.readJson(markerPath);
      delete marker.pluginVersion;
      delete marker.componentId;
      delete marker.sourceIdentity;
      await fs.writeJson(markerPath, marker);
    }

    await create('2.0.0');
    await activate();
    const intact = await query();
    expect(intact.exitCode, intact.stdout).toBe(0);
    expect(intact.parseJsonStdout()).toMatchObject({ data: { inventory: [{
      targetResults: [{ summary: 'update-available', own: { deployments: [{
        ...installedGeneric, installedComponents: expect.arrayContaining(installedGeneric.installedComponents),
      }] } }],
    }] } });

    await fs.writeFile(secondSkill, 'modified');
    const partiallyDamaged = await query();
    expect(partiallyDamaged.parseJsonStdout()).toMatchObject({ data: { inventory: [{
      targetResults: [{ own: { alignment: { inputMatch: 'outdated', outputHealth: 'damaged' },
        deployments: [{ integrity: 'corrupted', installedComponents: expect.arrayContaining(installedGeneric.installedComponents) }] } }],
    }] } });

    await fs.writeFile(installedSkill, 'also modified');
    const damaged = await query();
    expect(damaged.parseJsonStdout()).toMatchObject({ data: { inventory: [{
      targetResults: [{ own: { alignment: { inputMatch: 'unverifiable', outputHealth: 'damaged' },
        deployments: [expect.not.objectContaining({ installedVersion: expect.anything() })] } }],
    }] } });
  });

  // Test Value Gate: the same physical facts must determine the action a Project consumer is asked to approve.
  it('reviews a version-only Generic dependency change as a User upgrade', async () => {
    const { source, activate, cwd, run, installedSkill } = await installFixture('generic');
    await fs.ensureDir(path.join(cwd, '.git'));
    const consumerSkill = path.join(source, 'plugins', 'consumer', 'skills', 'consumer-skill');
    await fs.outputFile(path.join(consumerSkill, 'SKILL.md'), '---\nname: consumer-skill\ndescription: Consumer skill.\n---\n');
    await fs.outputFile(path.join(consumerSkill, 'README.md'), 'Consumer skill.\n');
    const publish = async (providerVersion: string) => {
      await createDependencyCatalogSnapshotFixture(source, [
        { name: 'demo', configureManifest(manifest) {
          manifest.platforms = ['generic'];
          manifest.skills = './skills';
          manifest.version = providerVersion;
        } },
        { name: 'consumer', dependencies: ['demo'], configureManifest(manifest) {
          manifest.platforms = ['generic'];
          manifest.skills = './skills';
        } },
      ]);
      await activate();
    };
    await publish('1.0.0');
    const synchronized = await run('sync', 'team/demo', '--context', 'user', '--yes');
    expect(synchronized.exitCode, synchronized.stdout).toBe(0);
    const installed = await run('install', 'team/consumer', '--scope', 'project', '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
    const receiptPath = path.join(path.dirname(installedSkill), 'aw-plugin-requirements.json');
    const before = await fs.readFile(receiptPath, 'utf8');

    await publish('2.0.0');
    const preview = await run('sync', 'team/consumer', '--context', 'project');
    expect(preview.exitCode, preview.stdout).toBe(3);
    expect(preview.parseJsonStdout()).toMatchObject({ data: { confirmation: { required: true, provided: false, effects: expect.arrayContaining([
      expect.objectContaining({ subject: { pluginId: 'team/demo', target: 'generic', scope: 'user' }, actionLevel: 'upgrade-outdated' }),
    ]) } } });
    expect(await fs.readFile(receiptPath, 'utf8')).toBe(before);
  });

  // Test Value Gate: exercise each source failure via the CLI and keep the same verified Skill deployment and root blocker.
  it.each(['delisted', 'unsupported', 'damaged manifest'] as const)('observes Generic Skills when the source entry is %s', async (failure) => {
    const { source, activate, env, requireRetiredCapability, query } = await installFixture('generic');
    if (failure === 'delisted') {
      await fs.remove(path.join(source, 'plugins', 'demo'));
      await createCatalogSnapshotFixture(source, 'other', [], undefined, (manifest) => {
        manifest.platforms = ['generic'];
        manifest.skills = undefined;
      });
      await activate();
    } else if (failure === 'unsupported') {
      await requireRetiredCapability();
    } else {
      const active = await resolveActiveCatalogGeneration({ sourceId: 'team', env });
      await fs.writeFile(path.join(active.snapshotPath, 'plugins', 'demo', '.agents-plugin', 'plugin.json'), '{');
    }
    const result = await query();
    expect(result.exitCode, result.stdout).toBe(3);
    expect(result.parseJsonStdout()).toMatchObject({ data: { inventory: [{
      targetResults: [{ summary: 'blocked', own: { deployments: [installedGeneric] } }],
    }] } });
  });

  // Test Value Gate: dropping the Intent alone keeps the original identity, version, bytes and confirmed Skill.
  it('reports Generic Skills as extra observations after removing only requirements', async () => {
    const { query, run, pluginId, installedSkill } = await installFixture('generic');
    const bytes = await fs.readFile(installedSkill, 'utf8');
    const removed = await run('remove', pluginId, '--scope', 'user', '--only', 'requirements', '--yes');
    expect(removed.exitCode, removed.stdout).toBe(0);
    const result = await query();
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.parseJsonStdout()).toMatchObject({ data: { inventory: [], extraObserved: [{
      pluginId, target: 'generic', assessment: { deployments: [installedGeneric] },
    }] } });
    expect(await fs.readFile(installedSkill, 'utf8')).toBe(bytes);
  });

  it('separates a new Codex role prompt from damage to one installed scope', async () => {
    const { cwd, run, pluginId, create, activate, requireRetiredCapability } = await installFixture('codex', false);
    await fs.ensureDir(path.join(cwd, '.git'));
    const installed = await run('install', pluginId, '--scope', 'project', '--context', 'project', '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
    const query = () => run('status', pluginId, '--context', 'project');
    const target = (scope: 'user' | 'project', integrity: string) => expect.objectContaining({
      requirementScope: scope, own: expect.objectContaining({ deployments: expect.arrayContaining([
        expect.objectContaining({ supplements: [expect.objectContaining({ scope, integrity })] }),
      ]) }),
    });
    await create('2.0.0', 'Review the revised work.');
    await activate();
    const oldRoles = await query();
    expect(oldRoles.parseJsonStdout()).toMatchObject({ data: { inventory: [{ targetResults: expect.arrayContaining([
      target('user', 'intact'), target('project', 'intact'),
    ]) }] } });

    await fs.appendFile(path.join(cwd, '.codex', 'agents', 'aw-team-demo-reviewer.toml'), '\n# local edit\n');
    for (const sourceAvailable of [true, false]) {
      if (!sourceAvailable) await requireRetiredCapability();
      const changed = await query();
      expect(changed.parseJsonStdout()).toMatchObject({ data: { inventory: [{ targetResults: expect.arrayContaining([
        target('user', 'intact'), target('project', 'corrupted'),
      ]) }] } });
    }
  });

  // Test Value Gate: exact Codex role evidence must survive a source block independently of the presence of a native package.
  it.each([true, false])('observes Codex Agent supplements with an unsupported source (package %s)', async (skills) => {
    const { env, requireRetiredCapability, query } = await installFixture('codex', skills);
    const role = path.join(env.CODEX_HOME!, 'agents', 'aw-team-demo-reviewer.toml');
    expect(await fs.pathExists(role)).toBe(true);
    await requireRetiredCapability();
    const result = await query();
    expect(result.exitCode, result.stdout).toBe(3);
    expect(result.parseJsonStdout()).toMatchObject({ data: { inventory: [{
      targetResults: [{ summary: 'blocked', own: { deployments: [{
        package: skills ? 'present' : 'absent',
        supplements: [expect.objectContaining({ kind: 'agent', scope: 'user', presence: 'present', ownership: 'aw', integrity: 'intact' })],
        installedComponents: expect.arrayContaining([expect.objectContaining({ id: 'agent:reviewer', presence: 'present' })]),
      }] } }],
    }] } });
  });
});
