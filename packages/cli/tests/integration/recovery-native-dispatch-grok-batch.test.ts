import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { runRecovery } from '../../src/lifecycle/operation.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { useCatalogTemplate } from '../helpers/fixture-template.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { grokDirectoryRunner, installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { runPublicLifecycle } from '../../src/commands/public-lifecycle.js';
import { runPublicPluginStatus } from '../../src/commands/public-plugin-query.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';

const removalNames = ['alpha', 'rule-only', 'beta', 'keep'] as const;

async function writeRemovalCatalog(catalog: string, names: readonly string[], ruleName: string) {
  for (const name of names) {
    if (name === ruleName || name === 'perm-only') continue;
    const skill = path.join(catalog, 'plugins', name, 'skills', name);
    await fs.outputFile(path.join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: Use ${name}.\n---\nUse ${name}.\n`);
    await fs.outputFile(path.join(skill, 'README.md'), `Use ${name}.\n`);
  }
  await createDependencyCatalogSnapshotFixture(catalog, names.map((name) => ({
    name,
    dependencies: [],
    configureManifest(manifest) {
      manifest.platforms = ['grok'];
      delete manifest.extensions;
      if (name === ruleName) {
        manifest.extensions = {
          instructions: [{ name: 'only-rule', title: 'Only Rule', content: 'Rule only content.', coverage: ['main'] }],
        };
      } else if (name === 'perm-only') {
        manifest.extensions = {
          permissions: [{ name: 'p1', deny: ['report perm-only-a', 'report perm-only-b'] }],
        };
      } else if (name === 'pkg-perm') {
        manifest.skills = './skills';
        manifest.extensions = {
          permissions: [{ name: 'p2', deny: ['report pkg-perm-a', 'report pkg-perm-b'] }],
        };
      } else {
        manifest.skills = './skills';
        if (name === 'beta') {
          manifest.extensions = {
            hooks: [{ id: 'start', event: 'session_start', feedback: 'notify', command: 'true' }],
          };
        }
      }
    },
  })));
}

const copyRemovalCatalog = useCatalogTemplate((catalog) => writeRemovalCatalog(catalog, removalNames, 'rule-only'));

describe('Grok native recovery batch evidence', () => {
  // The next Project package must recognize its dependencies' confirmed writes
  // while still rejecting changes made by someone else between targets.
  it.each([
    ['agent', 'unchanged'], ['hook', 'unchanged'], ['rule', 'unchanged'], ['agent and rule', 'unchanged'],
    ['upgrade', 'unchanged'], ['upgrade', 'edited package'], ['upgrade', 'deleted rule'], ['upgrade', 'reordered agents'],
    ['add components', 'unchanged'], ['drop components', 'unchanged'], ['add components', 'moved new agent'],
    ['agent', 'project configuration'], ['agent', 'project trust'], ['agent', 'same-name source'], ['hook', 'extra package file'],
    ['hook', 'foreign hook'], ['rule', 'foreign rule'], ['rule', 'edited rule'], ['rule', 'same-name User rule'],
  ] as const)('revalidates Grok Project batch with %s and %s', async (kind, change) => {
      installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath });
      const { env, layout } = getCurrentSourceTestIsolation();
      const cwd = await fs.realpath(layout.fixtureCwd);
      await fs.ensureDir(path.join(cwd, '.git'));
      const source = path.join(cwd, 'grok-catalog');
      const upgrade = kind === 'upgrade' || kind === 'add components' || kind === 'drop components';
      const independentUpgrade = kind === 'upgrade' && change === 'unchanged';
      const names = independentUpgrade ? ['base', 'bundle', 'leaf', 'mcp', 'other', 'role', 'skill']
        : upgrade || kind === 'agent and rule' ? ['base', 'bundle', 'leaf'] : ['base', 'bundle'];
      const baseAgent = upgrade || kind === 'agent' || kind === 'agent and rule';
      const baseRule = upgrade || kind === 'rule' || kind === 'agent and rule';
      const writeCatalog = async (revision: number) => {
        if (upgrade) {
          const base = path.join(source, 'plugins', 'base');
          await fs.outputFile(path.join(base, 'skills/base/SKILL.md'), `---\nname: base\ndescription: Use base.\n---\nBase skill ${revision}.\n`);
          await fs.outputFile(path.join(base, 'skills/base/README.md'), 'Base skill.');
          await fs.outputJson(path.join(base, 'grok/servers.json'), { mcpServers: { base: { type: 'http', url: `http://127.0.0.1:1/${revision}` } } });
        }
        await createDependencyCatalogSnapshotFixture(source, names.map((name, index) => ({ name,
          dependencies: index > 0 && !independentUpgrade ? [names[index - 1]!] : [], configureManifest(manifest) {
            manifest.platforms = ['grok'];
            manifest.extensions = {};
            if (name === 'base' && upgrade) {
              manifest.version = `1.0.${revision}`;
              manifest.skills = './skills';
              manifest.mcpServers = './servers.json';
            }
            if (upgrade && change !== 'unchanged' && name === 'bundle') manifest.version = `1.0.${revision}`;
            if (name !== 'base' || baseAgent) manifest.extensions.agents = [
              { name: `${name}-reviewer`, description: `Review ${name}.`, prompt: name === 'base' && revision ? 'Check the new output.' : `Check the ${name} output.` },
            ];
            const withExtraComponents = kind === 'add components' && revision === 1 || kind === 'drop components' && revision === 0;
            if (name === 'base' && withExtraComponents) manifest.extensions.agents!.push(
              { name: 'extra-role', description: 'Review details.', prompt: 'Check the details.' });
            if (name === 'base' && baseRule) manifest.extensions.instructions = [
              { name: 'rule', title: 'Rule', content: revision ? 'Keep the final draft.' : 'Keep the draft.', coverage: ['main'] },
            ];
            if (name === 'base' && (kind === 'hook' || kind === 'upgrade' || withExtraComponents)) manifest.extensions.hooks = [
              { id: 'start', event: 'session_start', feedback: 'notify', command: revision ? 'echo updated' : 'true' },
            ];
          },
        })));
      };
      await writeCatalog(0);
      const config = await readCatalogSourcesConfigSnapshot(env);
      await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
        sources: [{ id: 'local', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
      await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
      await setTargets({ cwd, env, scope: 'user' }, ['grok']);

      const projectPlugins = path.join(cwd, '.grok', 'plugins');
      const provider = path.join(projectPlugins, 'aw-local-base');
      const consumer = path.join(projectPlugins, 'aw-local-bundle');
      const foreignManifest = path.join(projectPlugins, 'manual-bundle', '.grok-plugin', 'plugin.json');
      const extraFile = path.join(provider, 'outside-aw.txt');
      const configFile = path.join(cwd, '.grok', 'config.toml');
      const rules = path.join(cwd, '.grok', 'rules');
      const rule = path.join(rules, 'aw-local-base-rule.md');
      const manualRule = path.join(rules, 'manual.md');
      const manualHook = path.join(cwd, '.grok', 'manual-hook.json');
      const userRule = path.join(resolvePlatformConfigRoot('grok', { cwd, env }), 'rules',
        change === 'same-name User rule' ? path.basename(rule) : 'personal.md');
      const otherRule = path.join(layout.tmpDir, 'other-project', '.grok', 'rules', path.basename(rule));
      if (kind === 'rule' && (change === 'unchanged' || change === 'same-name User rule')) {
        await fs.outputFile(userRule, 'User rule.');
        await fs.outputFile(otherRule, 'Other project rule.');
      }
      let providerCompleted = false;
      let delayedUpgradeInspection = false;
      let externalChange = false;
      const nativeCliRunner = async ({ args, cwd: nativeCwd }: NativeCliInvocation) => {
        if (args[0] !== 'inspect') throw new Error(`Unexpected Grok operation ${args.join(' ')}`);
        const project = nativeCwd === cwd;
        if (project && independentUpgrade && !delayedUpgradeInspection
          && (await fs.readJson(path.join(provider, '.grok-plugin/plugin.json')).catch(() => null))?.version === '1.0.1') {
          delayedUpgradeInspection = true;
          await new Promise((resolve) => setTimeout(resolve, 75));
        }
        // The next package's published version marks the point at which the
        // previous package has finished. Modify its live output between targets.
        if (project && upgrade && !providerCompleted && change !== 'unchanged') {
          const next = await fs.readJson(path.join(consumer, '.grok-plugin/plugin.json')).catch(() => null);
          providerCompleted = next?.version === '1.0.1';
        }
        if (project && providerCompleted && !externalChange && change !== 'unchanged') {
          externalChange = true;
          if (change === 'project configuration') await fs.outputFile(configFile, '[plugins]\ndisabled = ["unrelated"]\n');
          if (change === 'same-name source') await fs.outputJson(foreignManifest, { name: 'bundle', version: '9.0.0' });
          if (change === 'foreign hook') await fs.outputFile(manualHook, '{}');
          if (change === 'foreign rule') await fs.outputFile(manualRule, 'Manual rule.');
          if (change === 'edited rule') await fs.writeFile(rule, (await fs.readFile(rule, 'utf8')).replace('Keep the draft.', 'Edit the draft.'));
          if (change === 'edited package') {
            const file = path.join(provider, 'agents/aw-local-base-base-reviewer.md');
            await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('Check the new output.', 'Check the old output.'));
          }
          if (change === 'deleted rule') await fs.unlink(rule);
          if (change === 'extra package file') await fs.outputFile(extraFile, 'Keep this file.\n');
        }
        const directories = project && await fs.pathExists(projectPlugins) ? await fs.readdir(projectPlugins) : [];
        const plugins = (await Promise.all(directories.map(async (directory) => {
          const root = path.join(projectPlugins, directory);
          const manifest = await fs.readJson(path.join(root, '.grok-plugin', 'plugin.json'), { throws: false }).catch(() => null);
          return manifest ? [{ name: manifest.name, scope: 'project', path: root, enabled: true }] : [];
        }))).flat();
        const agents = (await Promise.all(plugins.map(async (plugin) => {
          const directory = path.join(plugin.path, 'agents');
          const files = await fs.pathExists(directory) ? await fs.readdir(directory) : [];
          return files.map((file) => ({ name: path.basename(file, '.md'), source: { type: 'plugin', plugin_name: plugin.name, path: path.join(directory, file) } }));
        }))).flat();
        if (externalChange && change === 'reordered agents') {
          const providerIndex = agents.findIndex((agent) => agent.name === 'aw-local-base-base-reviewer');
          const consumerIndex = agents.findIndex((agent) => agent.name === 'aw-local-bundle-bundle-reviewer');
          [agents[providerIndex], agents[consumerIndex]] = [agents[consumerIndex]!, agents[providerIndex]!];
        }
        if (externalChange && change === 'moved new agent') {
          const added = agents.splice(agents.findIndex((agent) => agent.name === 'aw-local-base-extra-role'), 1)[0]!;
          agents.push(added);
        }
        const hooks = (await Promise.all(plugins.map(async (plugin) => {
          const file = path.join(plugin.path, 'hooks', 'hooks.json');
          return await fs.pathExists(file) ? [{ event: '(plugin)', hookType: 'file', target: file,
            source: { type: 'plugin', plugin_name: plugin.name, path: plugin.path }, matcher: null }] : [];
        }))).flat();
        if (project && await fs.pathExists(manualHook)) {
          hooks.push({ event: '(plugin)', hookType: 'file', target: manualHook,
            source: { type: 'plugin', plugin_name: 'base', path: provider }, matcher: null });
        }
        const files = project && await fs.pathExists(rules) ? await fs.readdir(rules) : [];
        const projectInstructions = await Promise.all(files.map(async (name) => {
          const file = path.join(rules, name);
          const sizeBytes = (await fs.stat(file)).size;
          return { path: file, scope: 'project', fileType: 'rules', sizeBytes, approxTokens: Math.floor(sizeBytes / 4) };
        }));
        if (await fs.pathExists(userRule)) projectInstructions.push({ path: userRule, scope: 'user',
          fileType: 'rules', sizeBytes: 10, approxTokens: 2 });
        return { exitCode: 0, stderr: '', stdout: JSON.stringify({ grokVersion: '1.0.77', projectRoot: project ? cwd : null, plugins, skills: [], agents, mcpServers: [], hooks, projectInstructions,
          projectTrusted: change !== 'project trust' || !externalChange || !project }) };
      };
      const options = { cwd, env, cliVersion: '1.0.0', scope: 'project' as const, context: 'project' as const, targets: ['grok'], yes: true };
      const requested = names.map((name) => 'local/' + name);
      if (change === 'same-name User rule') {
        const install = await runPublicLifecycle('install', requested, options, { nativeCliRunner });
        expect(install.diagnostics.map((item) => item.code), JSON.stringify(install)).toContain('artifactCollision');
        expect(await fs.pathExists(rule)).toBe(false);
        expect(await fs.pathExists(consumer)).toBe(false);
        expect(await fs.readFile(userRule, 'utf8')).toBe('User rule.');
        expect(await fs.readFile(otherRule, 'utf8')).toBe('Other project rule.');
        return;
      }
      if (!upgrade && change !== 'unchanged') {
        const install = await runRecovery('install', requested, options, { nativeCliRunner,
          onInstallProgress: ({ completed }) => { if (completed === 1) providerCompleted = true; } });
        expect(externalChange).toBe(true);
        expect(install.targetResults.find(({ pluginId }) => pluginId === 'local/bundle')?.blockers.map(({ code }) => code)).toContain('operationPlanStale');
        expect(await fs.pathExists(consumer)).toBe(false);
        if (change === 'foreign hook') expect(await fs.readFile(manualHook, 'utf8')).toBe('{}');
        if (change === 'foreign rule') expect(await fs.readFile(manualRule, 'utf8')).toBe('Manual rule.');
        if (change === 'edited rule') expect(await fs.readFile(rule, 'utf8')).toContain('Edit the draft.');
        if (change === 'same-name source') expect(await fs.readJson(foreignManifest)).toEqual({ name: 'bundle', version: '9.0.0' });
        if (change === 'extra package file') expect(await fs.readFile(extraFile, 'utf8')).toBe('Keep this file.\n');
        return;
      }
      const install = await runPublicLifecycle('install', requested, options, { nativeCliRunner });
      expect(install, JSON.stringify(install.diagnostics)).toMatchObject({ status: 'success', data: { remainingTargets: [],
        nodeResults: requested.map((pluginId) => ({ pluginId, execution: 'applied',
          postAssessment: { alignment: { outputHealth: 'intact' } },
        })) } });
      if (baseAgent) expect(await fs.readFile(path.join(provider, 'agents', 'aw-local-base-base-reviewer.md'), 'utf8')).toContain('Check the base output.');
      if (baseRule) expect(await fs.readFile(rule, 'utf8')).toContain('Keep the draft.');
      if (kind === 'hook') expect(await fs.readJson(path.join(provider, 'hooks', 'hooks.json'))).toHaveProperty('hooks');
      if (kind === 'rule') expect(await fs.pathExists(provider)).toBe(false);
      const unchangedNames = independentUpgrade ? names.filter((name) => name !== 'base') : ['bundle'];
      const readUnchangedRoles = () => Promise.all(unchangedNames.map(async (name) => {
        const file = path.join(projectPlugins, 'aw-local-' + name, 'agents', `aw-local-${name}-${name}-reviewer.md`);
        const [text, { mtimeMs }] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
        return { name, text, mtimeMs };
      }));
      const before = await readUnchangedRoles();
      for (const { name, text } of before) expect(text).toContain(`Check the ${name} output.`);
      const statusOptions = { cwd, env, cliVersion: options.cliVersion, context: options.context };
      const status = await runPublicPluginStatus([], statusOptions, { nativeCliRunner });
      expect(status.data).toMatchObject({ targetCounts: { unit: 'target', ready: names.length, notInstalled: 0, updateAvailable: 0, actionRequired: 0 }, inSync: true, allSatisfied: true });
      // The smaller batches cover standalone no-op syncs. The seven-package case checks the sync that actually upgrades base.
      if (!independentUpgrade) {
        const sync = await runPublicLifecycle('sync', requested, options, { nativeCliRunner });
        expect(sync, JSON.stringify(sync)).toMatchObject({ status: 'success', data: { remainingTargets: [], changes: { outputs: 'none' } } });
        expect(await readUnchangedRoles()).toEqual(before);
      }
      if (upgrade) {
        await writeCatalog(1);
        await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: options.cliVersion, env });
        const update = await runPublicLifecycle('sync', [], options, { nativeCliRunner });
        if (change === 'unchanged') {
          if (independentUpgrade) expect(delayedUpgradeInspection).toBe(true);
          expect(update.data.nodeResults.map(({ pluginId, execution, blockerCodes }) => ({ pluginId, execution, blockerCodes }))).toEqual(
            names.map((name) => ({ pluginId: 'local/' + name, execution: name === 'base' ? 'applied' : 'no-op', blockerCodes: [] })));
          expect(update.status).toBe('success');
          expect(await fs.readFile(path.join(provider, 'skills/base/SKILL.md'), 'utf8')).toContain('Base skill 1.');
          expect(await fs.readFile(path.join(provider, 'agents/aw-local-base-base-reviewer.md'), 'utf8')).toContain('Check the new output.');
          expect(await fs.readFile(path.join(provider, '.mcp.json'), 'utf8')).toContain('http://127.0.0.1:1/1');
          if (kind === 'drop components') expect(await fs.pathExists(path.join(provider, 'hooks/hooks.json'))).toBe(false);
          else expect(await fs.readFile(path.join(provider, 'hooks/hooks.json'), 'utf8')).toContain('echo updated');
          if (kind === 'add components' || kind === 'drop components') {
            expect(await fs.pathExists(path.join(provider, 'agents/aw-local-base-extra-role.md'))).toBe(kind === 'add components');
          }
          expect(await fs.readFile(rule, 'utf8')).toContain('Keep the final draft.');
          const updatedStatus = await runPublicPluginStatus([], statusOptions, { nativeCliRunner });
          expect(updatedStatus.data).toMatchObject({ targetCounts: { unit: 'target', ready: names.length, notInstalled: 0, updateAvailable: 0, actionRequired: 0 }, inSync: true });
          if (!independentUpgrade) {
            expect((await runPublicLifecycle('sync', [], options, { nativeCliRunner })).data.changes.outputs).toBe('none');
          }
          expect(await readUnchangedRoles()).toEqual(before);
        } else {
          expect(externalChange).toBe(true);
          expect(update.data.nodeResults.map(({ execution, blockerCodes }) => ({ execution, blockerCodes }))).toEqual([
            { execution: 'applied', blockerCodes: [] }, { execution: 'applied', blockerCodes: [] },
            { execution: 'failed', blockerCodes: ['operationPlanStale'] },
          ]);
          if (change === 'edited package') expect(await fs.readFile(path.join(provider, 'agents/aw-local-base-base-reviewer.md'), 'utf8')).toContain('Check the old output.');
          if (change === 'deleted rule') expect(await fs.pathExists(rule)).toBe(false);
        }
      }
      if (kind === 'rule') {
        expect(await fs.readFile(userRule, 'utf8')).toBe('User rule.');
        expect(await fs.readFile(otherRule, 'utf8')).toBe('Other project rule.');
      }
    }, 45_000);

  it.each(['unchanged', 'external edit'] as const)('revalidates Grok User rules after publishing a package with %s', async (scenario) => {
    installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath });
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    const catalog = path.join(cwd, 'catalog');
    const host = resolvePlatformConfigRoot('grok', { cwd, env });
    const rules = path.join(host, 'rules');
    const firstRule = path.join(rules, 'aw-local-advisor-guide.md');
    const secondRule = path.join(rules, 'aw-local-explore-guide.md');
    const names = ['advisor', 'explore'];
    for (const name of names) {
      const skill = path.join(catalog, 'plugins', name, 'skills', name);
      await fs.outputFile(path.join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: Use ${name}.\n---\nUse ${name}.\n`);
      await fs.outputFile(path.join(skill, 'README.md'), `Use ${name}.\n`);
    }
    await createDependencyCatalogSnapshotFixture(catalog, names.map((name) => ({ name, configureManifest(manifest) {
      manifest.platforms = ['grok'];
      manifest.skills = './skills';
      manifest.extensions = { instructions: [{ name: 'guide', title: 'Guide', content: `Use ${name}.`, coverage: ['main'] }] };
    } })));
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] }, expectedDigest: config.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
    await setTargets({ cwd, env, scope: 'user' }, ['grok']);
    let firstCompleted = false;
    let edited = false;
    const inspect = grokDirectoryRunner(host, cwd);
    const nativeCliRunner = async (invocation: NativeCliInvocation) => {
      if (scenario === 'external edit' && firstCompleted && !edited) {
        const content = await fs.readFile(firstRule, 'utf8');
        await fs.writeFile(firstRule, content.replace('Use advisor.', 'Use altered.'));
        edited = true;
      }
      return inspect(invocation);
    };
    const result = await runRecovery('install', names.map((name) => 'local/' + name),
      { cwd, env, cliVersion: '1.0.0', scope: 'user', context: 'user', targets: ['grok'], yes: true },
      { nativeCliRunner, onInstallProgress: ({ completed }) => { if (completed === 1) firstCompleted = true; } });
    const advisor = result.targetResults.find(({ pluginId }) => pluginId === 'local/advisor');
    const explore = result.targetResults.find(({ pluginId }) => pluginId === 'local/explore');
    expect(advisor?.execution).toBe('applied');
    if (scenario === 'external edit') {
      expect(edited).toBe(true);
      expect(explore?.blockers.map(({ code }) => code)).toContain('operationPlanStale');
      expect(await fs.readFile(firstRule, 'utf8')).toContain('Use altered.');
      expect(await fs.pathExists(secondRule)).toBe(false);
    } else {
      expect(await fs.readFile(firstRule, 'utf8')).toContain('Use advisor.');
      expect(explore?.execution).toBe('applied');
      expect(explore?.blockers).toEqual([]);
      expect(await fs.readFile(secondRule, 'utf8')).toContain('Use explore.');
    }
  });

  it.each(['unchanged', 'foreign source', 'edited package', 'foreign config'] as const)(
    'revalidates a Grok User batch refresh with %s', async (scenario) => {
      installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath });
      const { env, layout } = getCurrentSourceTestIsolation();
      const cwd = layout.fixtureCwd;
      const catalog = path.join(cwd, 'catalog');
      const host = resolvePlatformConfigRoot('grok', { cwd, env });
      const names = ['mixed', 'other'];
      const writeCatalog = async (revision: number) => {
        await createDependencyCatalogSnapshotFixture(catalog, names.map((name) => ({ name, configureManifest(manifest) {
          manifest.platforms = ['grok'];
          const version = name === 'mixed' ? revision : 1;
          manifest.version = '1.0.' + version;
          manifest.extensions = { agents: [{ name: 'reviewer', description: 'Review.', prompt: 'Check revision ' + version + '.' }],
            instructions: [{ name: 'guide', title: 'Guide', content: 'Keep revision ' + version + '.', coverage: ['main'] }] };
          if (name === 'mixed' && version === 2) {
            manifest.extensions.hooks = [{ id: 'start', event: 'session_start', feedback: 'notify', command: 'true' }];
          }
        } })));
      };
      await writeCatalog(1);
      const config = await readCatalogSourcesConfigSnapshot(env);
      await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
        sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] }, expectedDigest: config.digest, env });
      const updateSource = () => syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
      await updateSource();
      await setTargets({ cwd, env, scope: 'user' }, ['grok']);

      const inspect = grokDirectoryRunner(host, cwd);
      const mixed = path.join(host, 'plugins/aw-local-mixed/agents/aw-local-mixed-reviewer.md');
      const other = path.join(host, 'plugins/aw-local-other/agents/aw-local-other-reviewer.md');
      const options = { cwd, env, cliVersion: '1.0.0', scope: 'user' as const, context: 'user' as const, targets: ['grok'], yes: true };
      const initial = await runPublicLifecycle('install', names.map((name) => 'local/' + name), options, { nativeCliRunner: inspect });
      expect(initial.status, JSON.stringify(initial.diagnostics)).toBe('success');
      const otherMtime = (await fs.stat(other)).mtimeMs;
      await writeCatalog(2);
      await updateSource();
      let completedFirst = false;
      let injected = false;
      const update = await runRecovery('sync', [], options, {
        onInstallProgress: ({ completed }) => { if (completed === 1) completedFirst = true; },
        nativeCliRunner: async (invocation) => {
          if (completedFirst && !injected && scenario !== 'unchanged') {
            injected = true;
            if (scenario === 'edited package') await fs.writeFile(mixed, (await fs.readFile(mixed, 'utf8')).replace('revision 2.', 'revision X.'));
            if (scenario === 'foreign source') await fs.outputJson(path.join(host, 'plugins/manual/.grok-plugin/plugin.json'), { name: 'manual', version: '1.0.0' });
            if (scenario === 'foreign config') await fs.appendFile(path.join(host, 'config.toml'), '# external edit\n');
          }
          return inspect(invocation);
        },
      });
      expect(update.targetResults.find(({ pluginId }) => pluginId === 'local/mixed')?.execution).toBe('applied');
      if (scenario === 'unchanged') {
        expect(update.ok, JSON.stringify(update.errors)).toBe(true);
        expect(update.targetResults.find(({ pluginId }) => pluginId === 'local/other')?.execution).toBe('no-op');
      } else {
        expect(injected).toBe(true);
        expect(update.targetResults.find(({ pluginId }) => pluginId === 'local/other')?.blockers.map(({ code }) => code)).toContain('operationPlanStale');
      }
      expect(await fs.readFile(mixed, 'utf8')).toContain(scenario === 'edited package' ? 'revision X.' : 'revision 2.');
      expect((await fs.stat(other)).mtimeMs).toBe(otherMtime);
    }, 30_000);

  it.each(['user', 'project'] as const)('reports a complete Grok %s dynamic supplement projection ready', async (scope) => {
    installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath });
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const source = path.join(cwd, 'grok-dynamic-catalog');
    const host = resolvePlatformConfigRoot('grok', { cwd, env });
    const installed = path.join(host, 'plugins', 'aw-local-demo');
    const projectPackage = path.join(cwd, '.grok', 'plugins', 'aw-local-demo');
    const trace = path.join(cwd, 'grok-renderer-calls');
    const components = [
      { id: 'demo-skill', name: 'demo', kind: 'skill', content: { files: {
        'SKILL.md': { text: '---\nname: demo\ndescription: Grok qualification fixture.\n---\nDemo Skill.\n' },
      } } },
      { id: 'demo-agent', name: 'reviewer', kind: 'agent', content: { description: 'Review input.', prompt: 'Read the input.' } },
      { id: 'demo-role-context', name: 'role-context', kind: 'instruction',
        content: { title: 'Role Context', content: 'Keep this inside the reviewer role.', coverage: ['plugin-agents'] } },
      ...(scope === 'project' ? [{ id: 'demo-rule', name: 'rule', kind: 'instruction',
        content: { title: 'Rule', content: 'Preserve the project rule.\r\n', coverage: ['main'] } }] : []),
    ];
    await fs.outputFile(path.join(source, 'plugins/demo/render.mjs'), `
      import fs from 'node:fs';
      const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
      const components = ${JSON.stringify(components)};
      fs.appendFileSync(${JSON.stringify(trace)}, 'render\\n');
      console.log(JSON.stringify({ version: 3,
        components: components.filter(component => context.allowedOutputKinds.includes(component.kind)), omitted: [], unmet: [] }));
    `);
    await createCatalogSnapshotFixture(source, 'demo', [], 'Dynamic Grok fixture.', (manifest) => {
      manifest.platforms = ['grok'];
      manifest.artifacts = { configKeys: [] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
    });
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
      { id: 'local', type: 'path', primary: true, path: source },
    ] }, expectedDigest: config.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
    await setTargets({ cwd, env, scope: 'user' }, ['grok']);
    const options = { cwd, env, cliVersion: '1.0.0', scope, context: scope, targets: ['grok'], yes: true };
    const nativeCliRunner = grokDirectoryRunner(host, cwd);
    const result = await runPublicLifecycle('install', ['local/demo'], options, { nativeCliRunner });
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('success');
    const nativePackage = scope === 'user' ? installed : projectPackage;
    expect(await fs.readFile(path.join(nativePackage, 'agents/aw-local-demo-reviewer.md'), 'utf8')).toContain('Keep this inside the reviewer role.');
    const rules = scope === 'user' ? path.join(host, 'rules') : path.join(cwd, '.grok', 'rules');
    expect(await fs.pathExists(path.join(rules, 'aw-local-demo-role-context.md'))).toBe(false);
    const rendered = await fs.readFile(trace, 'utf8');
    const read = () => readRecoveryStatus({ context: scope, cwd, env, nativeCliRunner });
    const status = await read();
    expect(status, JSON.stringify(status)).toMatchObject({ allSatisfied: true, inSync: true,
      counts: { blocked: 0, unconfirmed: 0, pending: 0, ready: 1 },
      inventory: [{ targetResults: [{ installedComponentIds: expect.arrayContaining(['demo-agent', 'demo-role-context']),
        installedComponentCount: scope === 'user' ? 3 : 4 }] }],
    });
    if (scope === 'project') {
      const rule = path.join(cwd, '.grok', 'rules', 'aw-local-demo-rule.md');
      expect(await fs.readFile(rule, 'utf8')).toContain('Preserve the project rule.');
      await fs.appendFile(rule, 'Changed rule bytes.\n');
      const stale = await read();
      expect(stale).toMatchObject({ counts: { blocked: 0, pending: 1 }, allSatisfied: false,
        inventory: [{ targetResults: [{ content: 'drifted', reasons: expect.arrayContaining([
          expect.objectContaining({ code: 'platformContentDrift' }),
        ]) }] }],
      });
    }
    expect(await fs.readFile(trace, 'utf8')).toBe(rendered);
  });


  it.each([
    'mixed-batch',
    'rule-before-pkg',
    'disabled-and-overlap',
    'enabled-and-overlap',
    'perm-only-then-pkg-with-perm',
    'tamper-installed-copy',
    'tamper-foreign-plugin',
    'tamper-config',
    'tamper-foreign-rule',
    'tamper-reorder-inspect',
    'tamper-recreated-directory',
  ] as const)('revalidates Grok User batch removal under %s', async (scenario) => {
    installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath });
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = await fs.realpath(layout.fixtureCwd);
    await fs.ensureDir(path.join(cwd, '.git'));
    const catalog = path.join(cwd, 'grok-user-batch-remove-catalog');
    const host = resolvePlatformConfigRoot('grok', { cwd, env });
    const rulesDir = path.join(host, 'rules');
    const configPath = path.join(host, 'config.toml');
    const isPermScenario = scenario === 'perm-only-then-pkg-with-perm';
    const isRuleFirstScenario = scenario === 'rule-before-pkg';
    const ruleName = isRuleFirstScenario ? 'alpha-rule' : 'rule-only';
    const names = isPermScenario
      ? ['perm-only', 'pkg-perm'] as const
      : isRuleFirstScenario
        ? ['alpha-rule', 'beta', 'keep'] as const
        : removalNames;
    if (isPermScenario || isRuleFirstScenario) await writeRemovalCatalog(catalog, names, ruleName);
    else await copyRemovalCatalog(catalog);
    const config = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] },
      expectedDigest: config.digest,
      env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
    await setTargets({ cwd, env, scope: 'user' }, ['grok']);
    const root = (name: string) => path.join(host, 'plugins', 'aw-local-' + name);
    const compat = path.join(cwd, '.claude', 'plugins', 'alpha');
    if (scenario.endsWith('-and-overlap')) {
      await fs.outputJson(path.join(compat, '.claude-plugin/plugin.json'), { name: 'alpha', version: '1.0.0' });
      await fs.outputJson(path.join(compat, 'hooks/hooks.json'), { hooks: {} });
    }
    const inspect = grokDirectoryRunner(host, cwd, { compatibility: [compat] });
    const options = { cwd, env, cliVersion: '1.0.0', scope: 'user' as const, context: 'user' as const, targets: ['grok'], yes: true };
    await fs.outputFile(configPath, '# user note\n[permission]\nrules = [{ action = "ask", tool = "read", pattern = "notes/**" }]\n');
    const installed = await runPublicLifecycle('install', names.map((name) => 'local/' + name), options, { nativeCliRunner: inspect });
    expect(installed.status, JSON.stringify(installed.diagnostics)).toBe('success');
    const rule = path.join(rulesDir, 'aw-local-' + ruleName + '-only-rule.md');
    if (!isPermScenario) expect(await fs.pathExists(rule)).toBe(true);
    if (scenario === 'disabled-and-overlap') {
      const text = await fs.readFile(configPath, 'utf8');
      await fs.writeFile(configPath, text.replace(/enabled = .+/u, 'enabled = ["beta", "keep"]\ndisabled = ["alpha"]'));
    }
    let reexposed = false;
    const toRemove = names.filter((name) => name !== 'keep').map((name) => 'local/' + name);
    let tampered = false;
    const nativeCliRunner = async (invocation: NativeCliInvocation) => {
      if (scenario.startsWith('tamper-') && !tampered && !await fs.pathExists(root('alpha'))) {
        tampered = true;
        if (scenario === 'tamper-installed-copy') await fs.appendFile(path.join(root('beta'), 'skills/beta/SKILL.md'), 'tampered');
        if (scenario === 'tamper-foreign-plugin') await fs.outputJson(path.join(host, 'plugins/manual/.grok-plugin/plugin.json'), { name: 'manual', version: '1.0.0' });
        if (scenario === 'tamper-config') await fs.appendFile(configPath, '# external config edit\n');
        if (scenario === 'tamper-foreign-rule') await fs.outputFile(path.join(rulesDir, 'manual.md'), '# Foreign rule\n');
        if (scenario === 'tamper-recreated-directory') await fs.outputFile(path.join(root('alpha'), 'manual'), 'manual');
      }
      const response = await inspect(invocation);
      if (scenario.endsWith('-and-overlap') && invocation.args[0] === 'inspect') {
        const { plugins, hooks } = JSON.parse(response.stdout);
        if (plugins.some((row: { path: string }) => row.path === compat) && await fs.pathExists(root('beta'))) {
          reexposed = hooks.some((hook: { target: string }) => hook.target === path.join(compat, 'hooks/hooks.json'));
        }
      }
      if (tampered && scenario === 'tamper-reorder-inspect') {
        const payload = JSON.parse(response.stdout);
        payload.plugins.reverse();
        return { ...response, stdout: JSON.stringify(payload) };
      }
      return response;
    };
    const removed = await runRecovery('uninstall', toRemove, options, { nativeCliRunner });
    if (scenario.startsWith('tamper-')) {
      expect(tampered).toBe(true);
      expect(removed.ok).toBe(false);
      const beta = removed.targetResults.find((target) => target.pluginId === 'local/beta');
      expect(beta?.execution).toBe('failed');
      expect(beta?.blockers.map(({ code }) => code)).toContain('operationPlanStale');
      expect(await fs.pathExists(root('beta'))).toBe(true);
      if (scenario === 'tamper-installed-copy') expect(await fs.readFile(path.join(root('beta'), 'skills/beta/SKILL.md'), 'utf8')).toContain('tampered');
      if (scenario === 'tamper-foreign-plugin') expect(await fs.readJson(path.join(host, 'plugins/manual/.grok-plugin/plugin.json'))).toEqual({ name: 'manual', version: '1.0.0' });
      if (scenario === 'tamper-config') expect(await fs.readFile(configPath, 'utf8')).toContain('# external config edit');
      if (scenario === 'tamper-foreign-rule') expect(await fs.readFile(path.join(rulesDir, 'manual.md'), 'utf8')).toBe('# Foreign rule\n');
      if (scenario === 'tamper-recreated-directory') expect(await fs.readFile(path.join(root('alpha'), 'manual'), 'utf8')).toBe('manual');
      return;
    }
    expect(removed.ok, JSON.stringify(removed.errors)).toBe(true);
    const text = await fs.readFile(configPath, 'utf8');
    expect(text).toContain('# user note');
    expect(text).toContain('notes/**');
    expect(text).not.toContain('report perm-only-a');
    expect(text).not.toContain('report pkg-perm-a');
    expect(await fs.pathExists(rule)).toBe(false);
    expect(await fs.readdir(path.join(host, 'plugins'))).toEqual(isPermScenario ? [] : ['aw-local-keep']);
    const plugins = getStaticTOMLValue(parseTOML(text)).plugins;
    expect(plugins).toMatchObject({ enabled: isPermScenario ? [] : ['keep'] });
    if (scenario.endsWith('-and-overlap')) {
      expect(reexposed).toBe(true);
      expect(await fs.readJson(path.join(compat, 'hooks/hooks.json'))).toEqual({ hooks: {} });
    }
  }, 30_000);

  it.each(['compatibility', 'compatibility hook trust', 'legacy', 'activation', 'rebuild', 'joint', 'joint shadow',
    'joint shadow compatibility', 'joint reordered skills', 'joint trust drift', 'compatibility drift'] as const)(
    'accounts for directory publications across a Grok batch with %s', async (scenario) => {
      const grokVersion = scenario === 'compatibility hook trust' ? '2.0.31' : '1.0.77';
      installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath, grokVersion });
      const { env, layout } = getCurrentSourceTestIsolation();
      const cwd = await fs.realpath(layout.fixtureCwd);
      await fs.ensureDir(path.join(cwd, '.git'));
      const catalog = path.join(cwd, 'catalog');
      const host = resolvePlatformConfigRoot('grok', { cwd, env });
      await writeRemovalCatalog(catalog, removalNames, 'rule-only');
      await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] },
        expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest, env });
      await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
      await setTargets({ cwd, env, scope: 'user' }, ['grok']);
      const compat = path.join(cwd, '.claude/plugins/alpha');
      const legacy = path.join(host, 'installed-plugins', 'local-alpha');
      const previous = scenario === 'legacy' ? legacy : compat;
      const manifest = path.join(previous, scenario === 'legacy' ? '.grok-plugin' : '.claude-plugin', 'plugin.json');
      const prior = { name: 'alpha', version: '0.9.0' };
      const hasPrior = scenario === 'legacy' || scenario.startsWith('compatibility') || scenario === 'joint shadow compatibility';
      if (hasPrior) {
        await fs.outputJson(manifest, prior);
        await fs.outputJson(path.join(previous, 'hooks/hooks.json'), { hooks: {} });
        await fs.outputFile(path.join(previous, 'skills/alpha/SKILL.md'), 'Prior skill.');
      }
      const runner = grokDirectoryRunner(host, cwd, { compatibility: [compat], grokVersion });
      const observedTrust = new Set<boolean>();
      let trustDrift = false;
      let reordered = false;
      const inspect = async (invocation: NativeCliInvocation) => {
        const response = await runner(invocation);
        if (invocation.args[0] !== 'inspect') return response;
        const payload = JSON.parse(response.stdout);
        if (scenario === 'compatibility hook trust' && payload.projectRoot === null) {
          for (const hook of payload.hooks) hook.waitsForFolderTrust = hook.source.path === compat;
          payload.projectTrusted = !payload.hooks.some((hook: { waitsForFolderTrust: boolean }) => hook.waitsForFolderTrust);
          observedTrust.add(payload.projectTrusted);
        }
        if (scenario === 'joint trust drift' && invocation.cwd === cwd && await fs.pathExists(root)) {
          payload.projectTrusted = false;
          trustDrift = true;
        }
        if (scenario === 'joint reordered skills' && invocation.cwd === cwd && payload.skills.length === 2) {
          payload.skills.reverse();
          reordered = true;
        }
        return { ...response, stdout: JSON.stringify(payload) };
      };
      const root = path.join(host, 'plugins/aw-local-alpha');
      const config = path.join(host, 'config.toml');
      const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--yes', '--json'], { cwd, env, nativeCliRunner: inspect });
      if (scenario.startsWith('joint')) {
        const userNames = ['alpha', 'rule-only', 'keep'];
        await writeIntentFixture({ cwd, env, scope: 'user' }, { roots: userNames.map((name) => ({ pluginId: 'local/' + name })), targets: ['grok'] });
        const shadow = scenario.startsWith('joint shadow');
        await writeIntentFixture({ cwd, env, scope: 'project' }, { roots: (shadow ? ['alpha', 'beta'] : ['beta']).map((name) => ({ pluginId: 'local/' + name })), targets: ['grok'] });
        const result = await cli('sync', '--context', 'project', '--target', 'grok');
        if (scenario === 'joint reordered skills' || scenario === 'joint trust drift') {
          expect(scenario === 'joint trust drift' ? trustDrift : reordered).toBe(true);
          expect(result.stdout).toContain('operationPlanStale');
          expect(await fs.pathExists(path.join(cwd, '.grok/plugins/aw-local-beta'))).toBe(false);
          return;
        }
        expect(result.exitCode, result.stdout).toBe(0);
        expect(await fs.pathExists(root)).toBe(true);
        expect(await fs.pathExists(path.join(host, 'plugins/aw-local-keep'))).toBe(true);
        expect(await fs.pathExists(path.join(host, 'rules/aw-local-rule-only-only-rule.md'))).toBe(true);
        expect(await fs.pathExists(path.join(cwd, '.grok/plugins/aw-local-beta'))).toBe(true);
        if (shadow) expect(await fs.pathExists(path.join(cwd, '.grok/plugins/aw-local-alpha'))).toBe(true);
        if (hasPrior) expect(await fs.readJson(manifest)).toEqual(prior);
        return;
      }
      const ids = ['local/alpha', 'local/beta'];
      if (scenario === 'compatibility drift') {
        let changed = false;
        const result = await runRecovery('install', ['local/beta', 'local/keep'], {
          cwd, env, cliVersion: '1.0.0', scope: 'user', context: 'user', targets: ['grok'], yes: true,
        }, {
          nativeCliRunner: async (invocation) => {
            if (changed) await fs.outputJson(manifest, { ...prior, version: '2.0.0' });
            return inspect(invocation);
          },
          onInstallProgress: ({ completed }) => { if (completed === 1) changed = true; },
        });
        expect(result.targetResults.find(({ pluginId }) => pluginId === 'local/keep')?.blockers.map(({ code }) => code)).toContain('operationPlanStale');
        return;
      }
      if (scenario === 'activation') {
        expect((await cli('install', ids[0]!, '--scope', 'user')).exitCode).toBe(0);
        await fs.writeFile(config, '[plugins]\ndisabled = ["alpha"]\n');
      }
      const marker = path.join(root, '.agent-workflows-owner.json');
      const unchanged = scenario === 'activation' ? (await fs.stat(marker)).mtimeMs : undefined;
      const result = await cli('install', ...ids, '--scope', 'user');
      if (scenario === 'compatibility hook trust') expect([...observedTrust]).toEqual([false, true]);
      expect(result.exitCode, result.stdout).toBe(0);
      if (scenario === 'activation') expect((await fs.stat(marker)).mtimeMs).toBe(unchanged);
      if (scenario === 'rebuild') {
        await fs.writeFile(config, '[plugins]\ndisabled = ["alpha"]\nenabled = ["beta"]\n');
        const rebuilt = await cli('sync', '--context', 'user', '--target', 'grok', '--rebuild');
        expect(rebuilt.exitCode, rebuilt.stdout).toBe(0);
      }
      const status = await runPublicPluginStatus([], { cwd, env, context: 'user' }, { nativeCliRunner: inspect });
      expect(status.data).toMatchObject({ targetCounts: { ready: 2 }, allSatisfied: true, inSync: true });
      expect(getStaticTOMLValue(parseTOML(await fs.readFile(config, 'utf8')))).toMatchObject({ plugins: { enabled: expect.arrayContaining(['alpha', 'beta']) } });
      if (hasPrior) expect(await fs.readJson(manifest)).toEqual(prior);
    }, 30_000);
});
