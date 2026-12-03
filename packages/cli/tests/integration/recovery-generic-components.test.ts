import path from 'node:path';
import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import { executeRecovery, prepareRecovery, runRecovery } from '../../src/lifecycle/operation.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { materializePortableSkillsToDirectory, setPortableCommandTestHooksForTests } from '../../src/portable/commands.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogGenerationState } from '../../src/utils/catalog-generation-state.js';
import { resolveCatalogStoreLocation } from '../../src/utils/catalog-generation-store.js';
import { CatalogPreparationReadScope } from '../../src/utils/catalog-operation-context.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import { writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import type { CommandResult, Confirmation, Diagnostic } from '../../src/output/public-result.js';
import type { RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';

// Test Value Gate: Project status and Review must distinguish changed inputs from damaged bytes and attribute blockers to their provider.
it.each([
  ['missing Skill directory', 'repair-damaged'],
  ['edited installed Skill', 'repair-damaged'],
  ['changed Catalog Skill at the same version', 'upgrade-outdated'],
  ['renamed development Skill at the same version', 'upgrade-outdated'],
  ['changed renderer config', 'upgrade-outdated'],
  ['new Catalog version with an additional Skill', 'upgrade-outdated'],
  ['new Catalog version with missing required config', 'upgrade-outdated'],
] as const)('reports %s for a Generic User dependency', async (change, actionLevel) => {
  const { layout: { fixtureCwd: cwd }, env } = getCurrentSourceTestIsolation();
  const source = path.join(cwd, 'generic-confirmation-catalog');
  await git(cwd, ['init', '--quiet']);
  const skillRoot = path.join(source, 'plugins', 'provider', 'skills');
  const renamed = change === 'renamed development Skill at the same version';
  for (const [plugin, skill] of [['provider', 'one'], ['provider', 'two'], ['root', 'root']] as const) {
    if (renamed && skill === 'one') continue;
    const dir = path.join(source, 'plugins', plugin, 'skills', skill);
    await fs.outputFile(path.join(dir, 'SKILL.md'), `---\nname: ${skill}\ndescription: Fixture ${skill}.\n---\nOriginal ${skill}.\n`);
    await fs.outputFile(path.join(dir, 'README.md'), `Fixture ${skill}.\n`);
  }
  const configured = change === 'changed renderer config';
  if (configured) {
    await fs.outputFile(path.join(source, 'plugins', 'provider', 'render.mjs'), `import fs from 'node:fs';
const { allowedOutputKinds, config } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const components = allowedOutputKinds.includes('skill') ? [{ id: 'configured', name: 'configured', kind: 'skill',
  content: { files: { 'SKILL.md': { text: '---\\nname: configured\\ndescription: Configured fixture.\\n---\\n' + config.values.mode + '\\n' },
    'README.md': { text: 'Fixture configured.' } } } }] : [];
console.log(JSON.stringify({ version: 3, components, omitted: [], unmet: [] }));
`);
  }
  const sources = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ env, expectedDigest: sources.digest, config: { schemaVersion: 2,
    sources: [{ id: 'local', type: 'path', primary: true, path: source }] } });
  async function publish(version = '1.0.0', requiredConfig?: 'provider' | 'both') {
    await createDependencyCatalogSnapshotFixture(source, [
      { name: 'provider', configureManifest(manifest) {
        manifest.version = version;
        manifest.platforms = ['generic'];
        delete manifest.extensions;
        if (configured) {
          manifest.artifacts = { configKeys: ['mode'] };
          manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'original' } } };
          manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        } else manifest.skills = './skills';
        if (requiredConfig) manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', required: true } } };
      } },
      { name: 'root', dependencies: ['provider'], configureManifest(manifest) {
        manifest.platforms = ['generic'];
        delete manifest.extensions;
        manifest.skills = './skills';
        if (requiredConfig === 'both') manifest.config = { schemaVersion: 5, fields: { projectMode: { type: 'string', required: true } } };
      } },
    ]);
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', cwd, env, impactConfirmed: true });
  }
  await publish();
  await setTargets({ scope: 'user', cwd, env }, ['generic']);
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env });
  const projectStatus = async (selector?: string) => {
    const result = await cli('status', ...(selector ? [selector] : []), '--context', 'project');
    const { data, diagnostics } = result.parseJsonStdout<CommandResult<{ allSatisfied: boolean | null; inSync: boolean | null;
      inventory: { pluginId: string; targetResults: RootTargetStatus[] }[] }>>();
    const target = data.inventory.find(({ pluginId }) => pluginId === 'local/root')!.targetResults[0]!;
    const provider = target.dependencies.find((dependency) => dependency.pluginId === 'local/provider');
    if (provider?.kind !== 'bound') throw new Error('Expected a bound Generic provider.');
    return { result, data, target, provider, diagnostics };
  };
  for (const [plugin, scope] of [['provider', 'user'], ['root', 'project']] as const) {
    const installed = await cli('install', `local/${plugin}`, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }

  const installed = path.join(env.HOME!, '.agents', 'skills', configured ? 'configured' : 'two', 'SKILL.md');
  const original = await fs.readFile(installed, 'utf8');
  if (change === 'missing Skill directory') await fs.remove(path.dirname(installed));
  if (change === 'edited installed Skill') await fs.appendFile(installed, '\nEdited locally.\n');
  if (change === 'changed Catalog Skill at the same version') {
    await fs.appendFile(path.join(skillRoot, 'two', 'SKILL.md'), '\nUpdated source.\n');
    await publish();
  }
  const renamedSkill = path.join(env.HOME!, '.agents', 'skills', 'renamed', 'SKILL.md');
  if (renamed) {
    await fs.move(path.join(skillRoot, 'two'), path.join(skillRoot, 'renamed'));
    await fs.writeFile(path.join(skillRoot, 'renamed', 'SKILL.md'), original.replace('name: two', 'name: renamed'));
    await publish();
    const { result, data, target, provider } = await projectStatus();
    expect(data).toMatchObject({ allSatisfied: false, inSync: false });
    expect(result.exitCode).toBe(0);
    expect(target.summary).toBe('dependency-update-needed');
    expect(provider).toMatchObject({ providerScope: 'user', assessment: {
      expectedVersion: '1.0.0', alignment: { inputMatch: 'outdated', outputHealth: 'intact' },
      deployments: [{ integrity: 'intact', installedVersion: '1.0.0',
        installedComponents: [{ id: 'skill:two' }] }],
    } });
  }
  if (configured) {
    const saved = await cli('config', 'set', 'local/provider', 'mode', '--context', 'user', '--value-json', '"updated"');
    expect(saved.exitCode, saved.stdout).toBe(0);
  }

  if (change === 'new Catalog version with missing required config') {
    await publish('2.0.0', 'provider');
    const status = async () => (await projectStatus()).provider.assessment;
    const missingFields = (diagnostics: readonly Diagnostic[]) => diagnostics.filter(({ code }) => code === 'requiredConfigMissing')
      .map(({ subject, detail }) => ({ subject, fieldKeys: detail?.fieldKeys }));
    const userIssue = { subject: { pluginId: 'local/provider', target: 'generic', scope: 'user' }, fieldKeys: ['mode'] };
    const projectIssue = { subject: { pluginId: 'local/root', target: 'generic', scope: 'project' }, fieldKeys: ['projectMode'] };
    const inheritedOnly = await projectStatus('local/root');
    expect.soft(missingFields(inheritedOnly.diagnostics)).toEqual([userIssue]);
    expect.soft(missingFields(inheritedOnly.target.own?.alignment.issues ?? [])).toEqual([]);
    expect(missingFields(inheritedOnly.provider.assessment.alignment.issues)).toEqual([userIssue]);
    const intact = { expectedVersion: '2.0.0', alignment: { inputMatch: 'outdated', outputHealth: 'intact' },
      deployments: [{ package: 'present', ownership: 'aw', installedVersion: '1.0.0', integrity: 'intact',
        installedComponents: [{ id: 'skill:one' }, { id: 'skill:two' }] }] };
    expect(await status()).toMatchObject({ ...intact, alignment: { ...intact.alignment,
      issues: expect.arrayContaining([expect.objectContaining({ code: 'requiredConfigMissing' })]),
    } });

    const marker = path.join(path.dirname(installed), SKILL_OWNER_MARKER);
    const markerBytes = await fs.readFile(marker);
    await fs.writeFile(marker, 'invalid JSON');
    expect(await status()).toMatchObject({ alignment: { inputMatch: 'outdated', outputHealth: 'unverifiable' },
      deployments: [{ integrity: 'unverifiable', installedComponents: [{ id: 'skill:one' }],
        platformObservation: { after: { components: expect.arrayContaining([
          expect.objectContaining({ id: 'skill:two', presence: 'unknown', reasonCodes: ['portableOwnerInvalid'] }),
        ]) } },
      }],
    });
    await fs.writeFile(marker, markerBytes);
    const heldSkill = path.join(cwd, 'held-skill');
    await fs.move(path.dirname(installed), heldSkill);
    expect(await status()).toMatchObject({ alignment: { inputMatch: 'outdated', outputHealth: 'damaged' },
      deployments: [{ integrity: 'corrupted', installedComponents: [{ id: 'skill:one' }],
        platformObservation: { after: { components: expect.arrayContaining([
          expect.objectContaining({ id: 'skill:two', presence: 'absent', reasonCodes: ['componentOutputMissing'] }),
        ]) } },
      }],
    });
    // An unrelated directory occupying the old slot cannot prove that the Skill is installed.
    const personalFile = path.join(path.dirname(installed), 'README.md');
    await fs.outputFile(personalFile, 'Personal files\n');
    expect(await status()).toMatchObject({
      deployments: [{ ownership: 'shared', installedComponents: [{ id: 'skill:one' }],
        platformObservation: { after: { components: expect.arrayContaining([
          expect.objectContaining({ id: 'skill:two', presence: 'unknown', reasonCodes: ['portableOutputConflict'] }),
        ]) } },
      }],
    });
    await expect(fs.readFile(personalFile, 'utf8')).resolves.toBe('Personal files\n');
    await fs.unlink(personalFile);
    await fs.rmdir(path.dirname(installed));
    await fs.move(heldSkill, path.dirname(installed));

    await publish('2.0.0', 'both');
    const both = await projectStatus('local/root');
    const diagnostics = missingFields(both.diagnostics);
    expect.soft(diagnostics).toHaveLength(2);
    expect.soft(diagnostics).toEqual(expect.arrayContaining([projectIssue, userIssue]));
    expect.soft(missingFields(both.target.own?.alignment.issues ?? [])).toEqual([projectIssue]);
    expect(missingFields(both.provider.assessment.alignment.issues)).toEqual([userIssue]);
    const saved = await cli('config', 'set', 'local/provider', 'mode', '--context', 'user', '--value-json', '"updated"');
    expect(saved.exitCode, saved.stdout).toBe(0);
    expect(await status()).toMatchObject(intact);
    await expect(fs.readFile(installed, 'utf8')).resolves.toBe(original);
    await expect(fs.readFile(marker)).resolves.toEqual(markerBytes);
    return;
  }

  if (change === 'new Catalog version with an additional Skill') {
    await fs.outputFile(path.join(skillRoot, 'three', 'SKILL.md'), '---\nname: three\ndescription: Third skill.\n---\nNew.\n');
    await fs.outputFile(path.join(skillRoot, 'three', 'README.md'), 'Third skill.\n');
    await publish('2.0.0');
    async function checkStatus(damaged: boolean) {
      const result = await cli('status', 'local/root', '--context', 'project');
      const status = result.parseJsonStdout<{ data: { inventory: { targetResults: RootTargetStatus[] }[] } }>();
      expect(status).toMatchObject({ data: { allSatisfied: false, inSync: false, inventory: [{
        targetResults: [{ summary: damaged ? 'damaged' : 'dependency-update-needed',
          own: { alignment: { inputMatch: 'current', outputHealth: 'intact' } },
          dependencies: [{ pluginId: 'local/provider', assessment: {
            expectedVersion: '2.0.0', alignment: { inputMatch: 'outdated', outputHealth: damaged ? 'damaged' : 'intact' },
            deployments: [{ package: 'present', integrity: damaged ? 'corrupted' : 'intact', installedVersion: '1.0.0',
              installedComponents: (damaged ? ['one'] : ['one', 'two']).map((name) => ({ id: `skill:${name}` })),
              ...(damaged ? { platformObservation: { after: { components: expect.arrayContaining([
                expect.objectContaining({ id: 'skill:two', presence: 'absent', reasonCodes: ['componentOutputMissing'] }),
              ]) } } } : {}),
            }],
          } }],
        }],
      }] } });
      const dependency = status.data.inventory[0]!.targetResults[0]!.dependencies[0]!;
      if (dependency.kind !== 'bound') throw new Error('Expected a bound Generic provider.');
      const components = dependency.assessment!.deployments[0]!.platformObservation.after.components;
      expect(components.find(({ id }) => id === 'skill:three')?.reasonCodes ?? []).not.toContain('componentOutputMissing');
    }
    await checkStatus(false);
    await fs.remove(path.dirname(installed));
    await checkStatus(true);
    const preview = await cli('sync', 'local/root', '--context', 'project');
    expect(preview.exitCode, preview.stdout).toBe(3);
    await checkStatus(true);

    // A legacy marker can still establish the physical version and surviving bytes.
    const ownerFile = path.join(env.HOME!, '.agents/skills/one/.agent-workflows-owner.json');
    const owner = await fs.readJson(ownerFile);
    delete owner.deployment;
    await fs.writeJson(ownerFile, owner);
    const legacy = await cli('status', 'local/root', '--context', 'project');
    expect(legacy.parseJsonStdout()).toMatchObject({ data: { inventory: [{ targetResults: [{ dependencies: [{
      assessment: { alignment: { inputMatch: 'outdated', outputHealth: 'unverifiable' },
        deployments: [{ installedVersion: '1.0.0', integrity: 'unverifiable', installedComponents: [{ id: 'skill:one' }] }] },
    }] }] }] } });
    return;
  }

  if (change === 'missing Skill directory') {
    const status = await cli('status', 'local/root', '--context', 'project');
    expect(status.parseJsonStdout()).toMatchObject({ data: { allSatisfied: false, inSync: false, inventory: [{
      targetResults: [{ summary: 'damaged', dependencies: [{
        pluginId: 'local/provider', providerScope: 'user', assessment: {
          alignment: { outputHealth: 'damaged', issues: expect.arrayContaining([expect.objectContaining({ code: 'componentOutputMissing' })]) },
          deployments: [{ package: 'present', ownership: 'aw', integrity: 'corrupted', installedComponents: [{ id: 'skill:one' }],
            platformObservation: { after: { components: expect.arrayContaining([
              expect.objectContaining({ id: 'skill:two', presence: 'absent', reasonCodes: ['componentOutputMissing'] }),
            ]) } },
          }],
        },
      }] }],
    }] } });
  }
  const sync = (...args: string[]) => cli('sync', 'local/root', '--context', 'project', ...args);
  const preview = await sync();
  expect(preview.exitCode, preview.stdout).toBe(3);
  const effect = { actionLevel, subject: { pluginId: 'local/provider', target: 'generic', scope: 'user' } };
  expect(preview.parseJsonStdout()).toMatchObject({ data: { confirmation: { required: true, provided: false,
    effects: expect.arrayContaining([expect.objectContaining(effect)]) }, changes: { outputs: 'none' } } });
  if (change === 'missing Skill directory') await expect(fs.pathExists(installed)).resolves.toBe(false);
  if (actionLevel === 'upgrade-outdated') await expect(fs.readFile(installed, 'utf8')).resolves.toBe(original);
  if (renamed) await expect(fs.pathExists(renamedSkill)).resolves.toBe(false);
  const applied = await sync('--yes');
  expect(applied.exitCode, applied.stdout).toBe(0);
  const effects = applied.parseJsonStdout<{ data: { confirmation: Confirmation } }>().data.confirmation.effects;
  expect(effects).toContainEqual(expect.objectContaining(effect));
  if (renamed) {
    await expect(fs.pathExists(installed)).resolves.toBe(false);
    await expect(fs.readFile(renamedSkill, 'utf8')).resolves.toBe(original.replace('name: two', 'name: renamed'));
    return;
  }
  const repaired = await fs.readFile(installed, 'utf8');
  if (actionLevel === 'repair-damaged') expect(repaired).toBe(original);
  else expect(repaired).toContain(configured ? 'updated\n' : 'Updated source.');
}, 45_000);

describe('generic complete component expectations', () => {
  const plans: Awaited<ReturnType<typeof prepareRecovery>>[] = [];
  afterEach(async () => { await Promise.all(plans.splice(0).map((plan) => plan.context.dispose())); });
  // Shared dependency rendering must not launch one subprocess per requested root.
  it('prepares one render per dependency batch across generic install roots', async () => {
    const { layout, env } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    const source = path.join(cwd, 'shared-renderer-catalog');
    const calls = path.join(cwd, 'shared-renderer-calls.jsonl');
    await fs.outputFile(path.join(source, 'plugins/provider/render.mjs'), `import fs from 'node:fs';
const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const skill = c.allowedOutputKinds.includes('skill');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({skill, hasToken: Object.hasOwn(c.config.values, 'token')}) + '\\n');
console.log(JSON.stringify({version:3, components: skill ? [{
  id:'provider', name:'provider', kind:'skill', content:{files:{
    'SKILL.md':{text:'---\\nname: provider\\ndescription: Provider fixture.\\n---\\nProvider body.\\n'},
    'README.md':{text:'Provider fixture.'}
  }}
}] : [], omitted:[], unmet:[]}));
`);
    for (const name of ['left', 'right']) {
      await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Fixture ${name}.\n---\nConsumer body.\n`);
      await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'README.md'), `Fixture ${name}.`);
    }
    await createDependencyCatalogSnapshotFixture(source, ['provider', 'left', 'right'].map((name) => ({
      name, ...(name === 'provider' ? {} : { dependencies: ['provider'] }),
      configureManifest: (manifest) => {
        manifest.platforms = ['generic'];
        delete manifest.extensions;
        if (name === 'provider') {
          manifest.artifacts = { configKeys: ['token'] };
          manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
          manifest.config = { schemaVersion: 5, fields: { token: { type: 'string', sensitive: true } } };
        } else manifest.skills = './skills';
      },
    })));
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ id: 'local', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
    const active = (await readCatalogGenerationState(env)).sources.local!.active!;
    await writePluginConfigStore({ sourceId: 'local', sourceIdentity: active.sourceIdentity,
      pluginName: 'provider', scope: 'user', cwd, env, values: { token: 'fixture-private-token' } });
    await setTargets({ cwd, env, scope: 'user' }, ['generic']);
    const plan = await prepareRecovery('install', ['local/left', 'local/right'], {
      context: 'user', cwd, env, cliVersion: '1.0.0', targets: ['generic'], yes: true,
    });
    plans.push(plan);
    expect(await fs.pathExists(calls), JSON.stringify(plan.receipt)).toBe(true);
    const records = (await fs.readFile(calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(records).toEqual([{ skill: true, hasToken: false }, { skill: false, hasToken: true }]);
    const receipt = await executeRecovery(plan, { yes: true });
    expect(receipt.ok, JSON.stringify(receipt)).toBe(true);
    for (const name of ['left', 'right', 'provider']) {
      await expect(fs.readFile(path.join(env.HOME!, '.agents/skills', name, 'SKILL.md'), 'utf8')).resolves.toContain(`name: ${name}`);
    }
    expect((await fs.readFile(calls, 'utf8')).trim().split('\n')).toHaveLength(2);

    // A reused render result does not authorize a second generation commit.
    // Give both export requests one preparation read window, then mutate the
    // dependency on disk after the cached render has produced the staged bytes.
    const readScope = new CatalogPreparationReadScope({ env });
    const catalogOperationContext = await readScope.resolve({ sourceIds: ['local'] }, true);
    const exportOptions = { platform: 'generic' as const, scope: 'user' as const, cwd, env,
      cliVersion: '1.0.0', allowUnmet: true, preparedResults: new Map(), catalogOperationContext };
    const firstOutput = path.join(cwd, 'left-export');
    const secondOutput = path.join(cwd, 'right-export');
    await materializePortableSkillsToDirectory({ ...exportOptions, selector: 'local/left', out: firstOutput }, readScope);
    const location = resolveCatalogStoreLocation({ ...active, env });
    setPortableCommandTestHooksForTests({
      beforeMaterializeOutputCommit: async () => fs.appendFile(
        path.join(location.snapshotRoot, 'plugins/provider/render.mjs'), '\n// changed while staged\n'),
    });
    try {
      await expect(materializePortableSkillsToDirectory({ ...exportOptions, selector: 'local/right', out: secondOutput }, readScope))
        .rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
    } finally { setPortableCommandTestHooksForTests(undefined); }
    expect((await fs.readFile(calls, 'utf8')).trim().split('\n')).toHaveLength(4);
    await expect(fs.pathExists(secondOutput)).resolves.toBe(false);
    await expect(fs.readFile(path.join(firstOutput, 'skills/provider/SKILL.md'), 'utf8')).resolves.toContain('Provider body.');

  });

  // Test Value Gate: valid capability gaps must preserve old owned bytes, allow independent supported work,
  // and remain visible through Review, execution and read-only status; only intentional empty permits removal.
  it('keeps unmet Skills distinct from supported work and intentional empty output', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = path.join(isolation.layout.fixtureCwd, 'caller');
    const source = path.join(isolation.layout.fixtureCwd, 'catalog');
    const pluginRoot = path.join(source, 'plugins/demo');
    const calls = path.join(isolation.layout.fixtureCwd, 'renderer-calls');
    await fs.ensureDir(cwd);
    await fs.outputFile(path.join(pluginRoot, 'render.mjs'), `import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
fs.appendFileSync(${JSON.stringify(calls)}, 'render\\n');
if (!context.allowedOutputKinds.includes('skill')) {
  const role = {id:'reviewer', name:'reviewer', kind:'agent', content:{description:'Review',prompt:'Review the change.'}};
  console.log(JSON.stringify({version:3,components:context.config.values.mode === 'role' ? [role] : [],omitted:[],unmet:[]})); process.exit(0);
}
const skill = (id, text, policy = '') => ({id, kind:'skill', name:id, content:{files:{
  'SKILL.md':{text:'---\\nname: '+id+'\\ndescription: Fixture skill.\\n'+policy+'---\\n'+text+'\\n'},
  'README.md':{text:'Fixture skill.\\n'}
}}});
const gap = id => ({id, kind:'skill', name:id, requiredFeatures:[{feature:'skill.execution',values:['isolated-context']}], reasonCode:'interface-unsupported'});
const mode = context.config.values.mode;
console.log(JSON.stringify({version:3,
  components: mode === 'initial' ? [skill('tool','Original tool.'),skill('keeper','Original keeper.')] : mode === 'mixed' ? [skill('fresh','New independent skill.')]
    : mode === 'manual' ? [skill('fresh','New independent skill.'), skill('tool','Now delivered by explicit request.',
      'user-invocable: true\\ndisable-model-invocation: true\\n')] : [],
  omitted:[], unmet: mode === 'unmet' ? [gap('tool'),gap('keeper')] : mode === 'mixed' ? [gap('tool')] : []}));
`);
    await createCatalogSnapshotFixture(source, 'demo', [], 'Generic components fixture.', (manifest) => {
      manifest.schemaVersion = 4;
      manifest.platforms = ['generic'];
      manifest.artifacts = { configKeys: ['mode'] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'initial' } } };
    });
    const env = isolation.env;
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ id: 'local', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
    const active = (await readCatalogGenerationState(env)).sources.local!.active!;
    await writeIntentFixture({ scope: 'user', cwd, env }, { roots: [{ pluginId: 'local/demo' }], targets: ['generic'] });
    const options = { scope: 'user' as const, context: 'user' as const, cwd, env, cliVersion: '1.0.0', yes: true };
    const prepare = async () => {
      const plan = await prepareRecovery('sync', [], options);
      plans.push(plan);
      return plan;
    };
    const initial = await runRecovery('sync', [], options);
    expect(initial.ok, JSON.stringify(initial)).toBe(true);
    const output = path.join(env.HOME!, '.agents/skills');
    const oldTool = await fs.readFile(path.join(output, 'tool/SKILL.md'));
    const oldKeeper = await fs.readFile(path.join(output, 'keeper/SKILL.md'));
    const configure = async (mode: string) => writePluginConfigStore({ sourceId: 'local', sourceIdentity: active.sourceIdentity,
      pluginName: 'demo', platform: 'generic', scope: 'user', cwd, env, values: { mode } });
    const groupTargets = (plan: Awaited<ReturnType<typeof prepareRecovery>>) =>
      (plan.joint?.children ?? [plan]).flatMap((child) => child.portableGroups).flatMap((group) => group.targets);
    const read = async () => {
      const before = await fs.readFile(calls, 'utf8');
      const status = await readRecoveryStatus({ context: 'user', cwd, env });
      expect(await fs.readFile(calls, 'utf8')).toBe(before);
      return status;
    };

    await configure('unmet');
    const blocked = await prepare();
    expect(groupTargets(blocked).some((target) => target.disposition === 'remove')).toBe(false);
    expect(blocked.changes.join('\n')).toContain('skill.execution: isolated-context');
    const unmetExport = path.join(cwd, 'unmet-export');
    await expect(materializePortableSkillsToDirectory({ selector: 'local/demo', platform: 'generic', scope: 'user', cwd, env,
      cliVersion: '1.0.0', out: unmetExport })).rejects.toMatchObject({ code: 'portableComponentsUnmet' });
    expect(await fs.pathExists(unmetExport)).toBe(false);
    const unmet = await executeRecovery(blocked, { yes: true });
    expect(unmet.ok).toBe(false);
    expect(unmet.targetResults).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'generic', execution: 'not-run',
      componentGaps: expect.arrayContaining([expect.objectContaining({ id: 'tool', providerPluginId: 'local/demo',
        requiredFeatures: [{ feature: 'skill.execution', values: ['isolated-context'] }] })]) })]));
    expect(await fs.readFile(path.join(output, 'tool/SKILL.md'))).toEqual(oldTool);
    expect(await fs.readFile(path.join(output, 'keeper/SKILL.md'))).toEqual(oldKeeper);
    const unmetStatus = await read();
    expect(unmetStatus.allSatisfied).not.toBe(true);
    expect(unmetStatus.inventory![0]!.targetResults[0]!.componentGaps).toHaveLength(2);

    await configure('mixed');
    const partial = await prepare();
    expect(groupTargets(partial).filter((target) => target.skill === 'tool').every((target) => target.disposition === 'retain')).toBe(true);
    const mixedExport = path.join(cwd, 'mixed-export');
    await expect(materializePortableSkillsToDirectory({ selector: 'local/demo', platform: 'generic', scope: 'user', cwd, env,
      cliVersion: '1.0.0', out: mixedExport })).rejects.toMatchObject({ code: 'portableComponentsUnmet' });
    expect(await fs.pathExists(mixedExport)).toBe(false);
    const mixed = await executeRecovery(partial, { yes: true });
    expect(mixed.ok).toBe(false);
    expect(mixed.targetResults).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'generic', execution: 'partial',
      componentGaps: [expect.objectContaining({ id: 'tool' })] })]));
    expect(await fs.readFile(path.join(output, 'tool/SKILL.md'))).toEqual(oldTool);
    expect(await fs.readFile(path.join(output, 'fresh/SKILL.md'), 'utf8')).toContain('New independent skill.');
    const partialStatus = await read();
    expect(partialStatus.allSatisfied).not.toBe(true);
    expect(partialStatus.inventory![0]!.targetResults[0]!.componentGaps).toEqual([expect.objectContaining({ id: 'tool' })]);

    // Recover an existing installation with retained old bytes when its new
    // revision can be delivered and only the host invocation policy is unknown.
    await configure('manual');
    const upgraded = await runRecovery('sync', [], options);
    expect(upgraded.ok, JSON.stringify(upgraded)).toBe(true);
    expect(upgraded.targetResults).toContainEqual(expect.objectContaining({ agent: 'generic', execution: 'applied', content: 'satisfied' }));
    const updated = await fs.readFile(path.join(output, 'tool/SKILL.md'), 'utf8');
    expect(updated).toContain('Now delivered by explicit request.');
    expect(updated).toContain('skill.invocation.model');
    expect(await fs.readFile(path.join(output, 'fresh/SKILL.md'), 'utf8')).toContain('New independent skill.');
    expect((await read()).allSatisfied).toBe(true);

    // The old owner marker still identifies the directory after a user adds a file.
    // A new complete declaration may retire only the other, unmodified Skill.
    const personalNote = path.join(output, 'tool', 'notes.txt');
    await fs.writeFile(personalNote, 'Personal notes.');
    await configure('role');
    const withUserFile = await prepare();
    expect(groupTargets(withUserFile)).toEqual(expect.arrayContaining([
      expect.objectContaining({ skill: 'tool', disposition: 'retain', blocker: 'previousDeploymentRetained' }),
      expect.objectContaining({ skill: 'fresh', disposition: 'remove' }),
    ]));
    expect((await executeRecovery(withUserFile, { yes: true })).ok).toBe(false);
    expect(await fs.readFile(personalNote, 'utf8')).toBe('Personal notes.');
    expect(await fs.pathExists(path.join(output, 'fresh'))).toBe(false);
    await fs.unlink(personalNote);

    await configure('empty');
    const empty = await prepare();
    expect(groupTargets(empty).length).toBeGreaterThan(0);
    expect(groupTargets(empty).every((target) => target.disposition === 'remove')).toBe(true);
    const cleared = await executeRecovery(empty, { yes: true });
    expect(cleared.ok, JSON.stringify(cleared)).toBe(true);
    expect(cleared.targetResults).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'generic', execution: 'applied', content: 'satisfied' })]));
    expect(await fs.pathExists(path.join(output, 'tool'))).toBe(false);
    expect(await fs.pathExists(path.join(output, 'fresh'))).toBe(false);
    expect((await read()).allSatisfied).toBe(true);
  });
});
