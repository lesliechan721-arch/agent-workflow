import path from 'node:path';
import fs from 'fs-extra';
import { expect, it, onTestFinished, vi } from 'vitest';

import { setTargets } from '../../src/intent/deployment-preferences.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import type { CommandResult } from '../../src/output/public-result.js';
import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import type { RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import * as registry from '../../src/platforms/registry.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { useEmptyGitRepositoryFixture } from '../helpers/git-repository-fixture.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createNativeDependencyCatalog, snapshotRegularTree } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';

const createEmptyGitRepository = useEmptyGitRepositoryFixture();

function discoverAntigravityApp() {
  const adapterFor = registry.getAgentPluginAdapter;
  const antigravity = adapterFor('antigravity');
  const discovery = vi.spyOn(registry, 'getAgentPluginAdapter').mockImplementation((target) =>
    target === 'antigravity' ? {
      ...antigravity,
      async discover(context) {
        return { platform: 'antigravity', availability: 'available', diagnostics: [], installations: [{
          id: 'antigravity-app', product: 'app', version: '1.3.4', availability: 'available', reasonCodes: [],
          entry: { kind: 'directory', configRoot: resolvePlatformConfigRoot('antigravity', context) },
        }] };
      },
    } : adapterFor(target));
  onTestFinished(() => discovery.mockRestore());
}

async function chain(target: 'grok' | 'antigravity' | 'opencode' | 'generic', leaf: 'static' | 'config' | 'hook' | 'role' | 'rule' | 'empty user') {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await createEmptyGitRepository(cwd);
  if (target === 'antigravity') discoverAntigravityApp();
  else if (target !== 'generic') installNativeTestDiscovery({ platforms: [target], executable: process.execPath });
  const catalog = path.join(cwd, 'catalog');
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  const plugins = ['leaf', 'provider', 'middle', 'root'];
  for (const name of plugins) {
    await fs.outputFile(path.join(catalog, 'plugins', name, 'skills', name + '-skill', 'README.md'), name + ' skill.\n');
  }
  if (target === 'generic') {
    const second = path.join(catalog, 'plugins/leaf/skills/second-skill');
    await fs.outputFile(path.join(second, 'SKILL.md'), '---\nname: second-skill\ndescription: Second skill.\n---\n');
    await fs.outputFile(path.join(second, 'README.md'), 'Second skill.\n');
  }
  if (leaf === 'empty user') {
    await fs.outputFile(path.join(catalog, 'plugins/leaf/render.mjs'), [
      "import fs from 'node:fs';",
      "const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));",
      "const components = c.scope === 'project' && c.allowedOutputKinds.includes('skill') ? [{",
      "  id: 'project-skill', kind: 'skill', name: 'project-skill', content: { files: {",
      "    'SKILL.md': { text: '---\\nname: project-skill\\ndescription: Project skill.\\n---\\n' },",
      "    'README.md': { text: 'Project skill.\\n' } } } }] : [];",
      'console.log(JSON.stringify({ version: 3, components, unmet: [], omitted: [] }));',
    ].join('\n'));
  }
  const publish = async (version: string) => {
    await createNativeDependencyCatalog(catalog, plugins.map((name, index) => ({
      name, dependencies: index ? [plugins[index - 1]!] : [],
      configureManifest(manifest) {
        manifest.version = version;
        manifest.platforms = [target];
        if (leaf === 'empty user' && name === 'leaf') {
          delete manifest.skills;
          manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
          manifest.artifacts = { configKeys: [], scopes: ['project', 'user'] };
        }
        if ((leaf === 'role' || leaf === 'empty user') && name === 'leaf') manifest.extensions = { agents: [
          { name: 'unsupported-role', description: 'Role', prompt: 'Do work.' },
        ] };
        if (leaf === 'rule' && name === 'leaf') manifest.extensions = { instructions: [
          { name: 'leaf-rule', title: 'Leaf rule', content: 'Follow leaf rule.', coverage: ['main'] },
          { name: 'second-rule', title: 'Second rule', content: 'Keep the second rule.', coverage: ['main'] },
        ] };
        if (leaf === 'hook' && name === 'leaf') manifest.extensions = { hooks: [
          { id: 'start', event: 'session_start', feedback: 'notify', command: 'true' },
        ] };
        if (leaf === 'config' && name === 'leaf') {
          manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'original' } } };
        }
      },
    })));
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env, impactConfirmed: true });
  };
  await publish('1.0.0');
  await setTargets({ cwd, env, scope: 'user' }, [target]);
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env });
  return { cwd, env, publish, run };
}

it.each(['non-static', 'explicit project root'] as const)('updates a personal dependency behind an inherited Skill (%s)', async (kind) => {
  const { cwd, publish, run } = await chain('antigravity', kind === 'non-static' ? 'config' : 'static');
  const roots: Array<[string, 'user' | 'project']> = [['provider', 'user'], ['root', 'project']];
  if (kind === 'explicit project root') roots.splice(1, 0, ['leaf', 'user'], ['leaf', 'project']);
  for (const [plugin, scope] of roots) {
    const installed = await run('install', `local/${plugin}`, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
    if (plugin === 'leaf' && scope === 'project') {
      expect(installed.parseJsonStdout()).toMatchObject({ data: { rootResults: [
        expect.objectContaining({ pluginId: 'local/leaf', requirementScope: 'project' }),
      ] } });
    }
  }
  const projectLeaf = path.join(cwd, '.agents', 'plugins', 'leaf');
  expect(await fs.pathExists(projectLeaf)).toBe(kind === 'explicit project root');
  const projectLeafBefore = kind === 'explicit project root' ? await snapshotRegularTree(projectLeaf) : undefined;

  await publish('2.0.0');
  const synced = await run('sync', 'local/root', '--context', 'project', '--yes');
  expect(synced.exitCode, synced.stdout).toBe(0);
  expect(synced.parseJsonStdout()).toMatchObject({ data: { nodeResults: [
    expect.objectContaining({ providerKey: 'antigravity:user:local/leaf', execution: 'applied' }),
    expect.objectContaining({ providerKey: 'antigravity:user:local/provider', execution: 'applied' }),
    expect.objectContaining({ providerKey: 'antigravity:project:local/middle', execution: 'applied' }),
    expect.objectContaining({ providerKey: 'antigravity:project:local/root', execution: 'applied' }),
  ] } });
  if (projectLeafBefore) expect(await snapshotRegularTree(projectLeaf)).toEqual(projectLeafBefore);
  else expect(await fs.pathExists(projectLeaf)).toBe(false);
  const repeated = await run('sync', 'local/root', '--context', 'project');
  expect(repeated.exitCode, repeated.stdout).toBe(0);
  expect(repeated.parseJsonStdout()).toMatchObject({ data: { changes: { outputs: 'none' } } });
  if (kind === 'explicit project root') {
    const syncedLeaf = await run('sync', 'local/leaf', '--context', 'project', '--yes');
    expect(syncedLeaf.exitCode, syncedLeaf.stdout).toBe(0);
    expect(syncedLeaf.parseJsonStdout()).toMatchObject({ data: { rootResults: expect.arrayContaining(
      ['user', 'project'].map((scope) => expect.objectContaining({ pluginId: 'local/leaf', requirementScope: scope })),
    ) } });
  }
}, 60_000);

// Test Value Gate: an explicit Project root and an inherited User copy can provide the same selected plugin through different paths.
it('shows both providers for a selected Project root without adding a lifecycle root', async () => {
  const { cwd, env, run } = await chain('opencode', 'config');
  for (const [name, scope] of [['provider', 'user'], ['root', 'project'], ['leaf', 'project']] as const) {
    const installed = await run('install', 'local/' + name, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(installed.parseJsonStdout()).toMatchObject({ data: { rootResults: [
      { pluginId: 'local/' + name, requirementScope: scope },
    ] } });
  }

  async function selectedLeaf(declarationCount: number, plugins = ['local/root', 'local/leaf']) {
    const queried = await run('status', ...plugins, '--context', 'project');
    expect(queried.exitCode, queried.stdout).toBe(0);
    const { data } = queried.parseJsonStdout<CommandResult<{ inventory: Array<{ pluginId: string; targetResults: RootTargetStatus[] }> }>>();
    expect(data).toMatchObject({ rootCounts: { unit: 'root', ready: declarationCount }, targetCounts: { unit: 'target', ready: declarationCount } });
    expect(data.inventory.map(({ pluginId }) => pluginId).sort()).toEqual([...plugins].sort());
    const leaf = data.inventory.find(({ pluginId }) => pluginId === 'local/leaf')?.targetResults
      .map(({ requirementScope, own, summary, contributions }) => ({ requirementScope, physicalScope: own?.physicalScope, summary, contributions }));
    expect(leaf).toHaveLength(3);
    return leaf;
  }
  const projectRoot = { requirementScope: 'project', physicalScope: 'project', summary: 'ready' };
  const personalProvider = { requirementScope: 'user', physicalScope: 'user', summary: 'ready',
    contributions: [{ root: 'local/provider', scope: 'user', path: ['local/provider', 'local/leaf'] }] };
  const inherited = { requirementScope: 'project', physicalScope: 'user', summary: 'ready',
    contributions: [{ root: 'local/root', scope: 'project', path: ['local/root', 'local/middle', 'local/provider', 'local/leaf'] }] };
  const providers = expect.arrayContaining([projectRoot, personalProvider, inherited]);
  expect(await selectedLeaf(2)).toEqual(providers);
  expect(await selectedLeaf(1, ['local/leaf'])).toEqual(providers);
  const rendered = await runCliEntry(['plugin', 'status', 'local/leaf', '--context', 'project', '--verbose'], { cwd, env });
  expect(rendered.exitCode, rendered.stdout).toBe(0);
  expect(rendered.stdout).toContain('project (provider user)');
  expect(rendered.stdout).toContain('Required in project via local/root → local/middle → local/provider → local/leaf');

  const synced = await run('sync', 'local/leaf', '--context', 'project', '--yes');
  expect(synced.exitCode, synced.stdout).toBe(0);
  expect(synced.parseJsonStdout()).toMatchObject({ data: { rootResults: [
    { pluginId: 'local/leaf', requirementScope: 'project', own: { physicalScope: 'project' } },
  ] } });

  const personal = await run('install', 'local/leaf', '--scope', 'user', '--context', 'user', '--yes');
  expect(personal.exitCode, personal.stdout).toBe(0);
  expect(await selectedLeaf(3)).toEqual(providers);
}, 60_000);

it.each([
  ['antigravity', 'owned'], ['opencode', 'owned'], ['antigravity', 'foreign'], ['antigravity', 'declared'],
] as const)('%s handles the %s historical Project copy of a non-static personal dependency', async (target, kind) => {
  const { cwd, run } = await chain(target, 'config');
  const roots: Array<[string, 'user' | 'project']> = [['root', 'project'], ['provider', 'user']];
  if (kind === 'declared') roots.push(['leaf', 'project']);
  for (const [name, scope] of roots) {
    const installed = await run('install', 'local/' + name, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }
  const projectLeaf = path.join(cwd, target === 'opencode' ? '.opencode/plugins/aw-local-leaf' : '.agents/plugins/leaf');
  expect(await fs.pathExists(projectLeaf)).toBe(true);
  if (kind === 'foreign') {
    await fs.remove(path.join(projectLeaf, '.agent-workflows-owner.json'));
    await fs.outputFile(path.join(projectLeaf, 'external.txt'), 'third-party content');
  }
  const before = await snapshotRegularTree(projectLeaf);
  const synced = await run('sync', 'local/root', '--context', 'project', '--yes');
  const result = synced.parseJsonStdout<CommandResult<LifecycleData>>();
  if (kind === 'foreign') {
    expect(synced.exitCode).not.toBe(0);
    expect(result.data.rootResults).toContainEqual(expect.objectContaining({ pluginId: 'local/root', summary: 'blocked' }));
    expect(result.data.nodeResults).toContainEqual(expect.objectContaining({ pluginId: 'local/root', execution: 'not-run' }));
  } else {
    expect(synced.exitCode, JSON.stringify(result.diagnostics)).toBe(0);
    const status = await run('status', '--context', 'project');
    expect(status.parseJsonStdout()).toMatchObject({
      data: { allSatisfied: true, inSync: true },
    });
    const again = await run('sync', 'local/root', '--context', 'project');
    expect(again.parseJsonStdout()).toMatchObject({ data: { changes: { outputs: 'none' } } });
  }
  if (kind === 'owned') expect(await fs.pathExists(projectLeaf)).toBe(false);
  else expect(await snapshotRegularTree(projectLeaf)).toEqual(before);
}, 60_000);

it.each(['generic', 'opencode'] as const)('retires a confirmed %s copy after verifying the personal dependency', async (target) => {
  const { cwd, run } = await chain(target, target === 'generic' ? 'static' : 'role');
  for (const [name, scope] of [['root', 'project'], ['provider', 'user']] as const) {
    const installed = await run('install', 'local/' + name, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }
  const projectLeaf = path.join(cwd, target === 'generic' ? '.agents/skills/leaf-skill' : '.opencode/plugins/aw-local-leaf');
  const before = await snapshotRegularTree(projectLeaf);
  if (target === 'generic') {
    const second = path.join(cwd, '.agents/skills/second-skill');
    const originals = new Map<string, Buffer>();
    for (const directory of [projectLeaf, second]) {
      const marker = path.join(directory, SKILL_OWNER_MARKER);
      originals.set(marker, await fs.readFile(marker));
      await fs.remove(marker);
      const protectedTrees = await Promise.all([projectLeaf, second].map(snapshotRegularTree));
      expect((await run('status', 'local/root', '--context', 'project')).parseJsonStdout()).toMatchObject({
        data: { inventory: [{ targetResults: [{ summary: 'blocked', surplusCopies: expect.arrayContaining([
          expect.objectContaining({ pluginId: 'local/leaf', deployments: [expect.objectContaining({
            ownership: directory === projectLeaf ? 'shared' : 'foreign',
          })] }),
        ]) }] }] },
      });
      expect((await run('sync', 'local/root', '--context', 'project', '--yes')).exitCode).not.toBe(0);
      expect(await Promise.all([projectLeaf, second].map(snapshotRegularTree))).toEqual(protectedTrees);
    }
    for (const [marker, content] of originals) await fs.writeFile(marker, content);
  }
  const preview = await run('sync', 'local/root', '--context', 'project');
  expect(preview.parseJsonStdout()).toMatchObject({ status: 'blocked', data: { confirmation: { required: true, effects: expect.arrayContaining([
    expect.objectContaining({ code: 'removeOwnedOutput', subject: expect.objectContaining({ pluginId: 'local/leaf', target, scope: 'project' }) }),
  ]) }, changes: { outputs: 'none' } } });
  expect(await snapshotRegularTree(projectLeaf)).toEqual(before);
  const synced = await run('sync', 'local/root', '--context', 'project', '--yes');
  expect(synced.exitCode, synced.stdout).toBe(0);
  expect(await fs.pathExists(projectLeaf)).toBe(false);
  expect((await run('status', '--context', 'project')).parseJsonStdout()).toMatchObject({ data: { allSatisfied: true, inSync: true } });
}, 60_000);

it('accepts a verified capability-only personal delivery behind a declared provider', async () => {
  const { cwd, run } = await chain('opencode', 'empty user');
  for (const [name, scope] of [['root', 'project'], ['leaf', 'user'], ['provider', 'user']] as const) {
    const installed = await run('install', 'local/' + name, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
    if (name === 'leaf') {
      // An empty non-static User plugin cannot establish cross-scope Skill inheritance.
      expect((await run('status', 'local/root', '--context', 'project')).parseJsonStdout()).toMatchObject({
        data: { inventory: [{ targetResults: [{ dependencies: expect.arrayContaining([
          expect.objectContaining({ pluginId: 'local/leaf', providerScope: 'project' }),
        ]) }] }] },
      });
    }
  }
  const projectLeaf = path.join(cwd, '.opencode/plugins/aw-local-leaf');
  expect(await fs.pathExists(projectLeaf)).toBe(true);
  expect((await run('status', 'local/provider', '--context', 'user')).parseJsonStdout()).toMatchObject({
    data: { inventory: [{ targetResults: [{ summary: 'ready', dependencies: [
      { pluginId: 'local/leaf', assessment: { alignment: { capabilityOnlyEmpty: true }, deployments: [{ package: 'absent' }] } },
    ] }] }] },
  });
  const switched = await run('sync', 'local/root', '--context', 'project', '--yes');
  expect(switched.exitCode, switched.stdout).toBe(0);
  expect(await fs.pathExists(projectLeaf)).toBe(false);
  expect((await run('status', '--context', 'project')).parseJsonStdout()).toMatchObject({ data: { inSync: true } });
}, 60_000);

it.each(['ready', 'missing User copy', 'hidden hook after retirement', 'rule only', 'foreign rule'] as const)(
  'checks the four-hop Grok replacement before releasing the Project consumer (%s)', async (scenario) => {
    const rules = scenario === 'rule only' || scenario === 'foreign rule';
    const { cwd, env } = await chain('grok', rules ? 'rule' : 'hook');
    const host = resolvePlatformConfigRoot('grok', { cwd, env });
    const projectPackage = (name: string) => path.join(cwd, '.grok/plugins/aw-local-' + name);
    const registrations = new Map<string, { name: string; path: string; source: string }>();
    const nativeCliRunner = async ({ args, cwd: workspace }: NativeCliInvocation) => {
      let stdout: string;
      if (args.includes('--version')) stdout = 'grok 1.0.77';
      else if (args[0] === 'plugin' && args[1] === 'list') stdout = JSON.stringify([...registrations.values()].map((entry) =>
        ({ ...entry, repo_key: 'local-' + entry.name, version: '1.0.0', status: 'installed' })));
      else if (args[0] === 'inspect') {
        const visible = new Map([...registrations.values()].map(({ name, path }) => [name, { name, path, scope: 'user', enabled: true }]));
        if (workspace === cwd) for (const name of ['leaf', 'provider', 'middle', 'root']) {
          if (await fs.pathExists(projectPackage(name))) visible.set(name, { name, path: projectPackage(name), scope: 'project', enabled: true });
        }
        const plugins = [...visible.values()];
        const leaf = visible.get('leaf');
        const hook = leaf && (scenario !== 'hidden hook after retirement' || workspace !== cwd || leaf.scope === 'project')
          && await fs.pathExists(path.join(leaf.path, 'hooks/hooks.json'));
        stdout = JSON.stringify({ grokVersion: '1.0.77', projectTrusted: true, plugins, agents: [], mcpServers: [],
          skills: plugins.map(({ name, path: root }) => ({ name: name + '-skill', source: { type: 'plugin', plugin_name: name,
            path: path.join(root, 'skills', name + '-skill', 'SKILL.md') } })),
          hooks: hook ? [{ event: '(plugin)', hookType: 'file', matcher: null, target: path.join(leaf.path, 'hooks/hooks.json'),
            source: { type: 'plugin', plugin_name: 'leaf', path: leaf.path } }] : [],
        });
      } else throw new Error('Unexpected Grok command ' + JSON.stringify(args));
      return { exitCode: 0, stderr: '', stdout };
    };
    const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
    const initial = await run('install', 'local/root', '--scope', 'project', '--context', 'project', '--yes');
    expect(initial.exitCode, initial.stdout).toBe(0);
    for (const name of ['leaf', 'provider']) {
      const awaiting = name === 'leaf' ? await run('install', 'local/provider', '--scope', 'user', '--context', 'user', '--yes')
        : await run('sync', 'local/provider', '--context', 'user', '--yes');
      const diagnostic = awaiting.parseJsonStdout<CommandResult<LifecycleData>>().diagnostics.find((issue) =>
        issue.code === 'grokNativeInstallRecovery' && issue.subject?.pluginId === 'local/' + name);
      const source = diagnostic?.detail?.path;
      if (typeof source !== 'string') throw new Error('Missing trust request for ' + name);
      const location = path.join(host, 'installed-plugins', 'local-' + name);
      await fs.copy(source, location);
      registrations.set(name, { name, source, path: location });
    }
    const personal = await run('sync', 'local/provider', '--context', 'user', '--yes');
    expect(personal.exitCode, personal.stdout).toBe(0);
    if (scenario === 'missing User copy') await fs.remove(registrations.get('leaf')!.path);
    const rule = path.join(cwd, '.grok/rules/aw-local-leaf-leaf-rule.md');
    const secondRule = path.join(cwd, '.grok/rules/aw-local-leaf-second-rule.md');
    const intactRule = rules ? await fs.readFile(secondRule) : undefined;
    function expectConflictLocation(result: CommandResult<unknown>) {
      expect(result.diagnostics).toContainEqual(expect.objectContaining({
        code: 'supplementOwnershipConflict', detail: expect.objectContaining({ path: rule }),
      }));
      const advice = result.nextActions.filter((action) => action.kind === 'manual' && action.message.includes('local/leaf'));
      expect(advice).toEqual([{ kind: 'manual', message: expect.stringContaining(JSON.stringify(rule)) }]);
      expect(advice[0]).not.toMatchObject({ message: expect.stringContaining(JSON.stringify(secondRule)) });
    }
    if (rules) {
      if (scenario === 'rule only') await fs.remove(projectPackage('leaf'));
      else await fs.writeFile(rule, 'Personal rule\n');
      const status = await run('status', 'local/root', '--context', 'project');
      const { data } = status.parseJsonStdout<CommandResult<{ inventory: Array<{ targetResults: RootTargetStatus[] }> }>>();
      const issues = data.inventory[0]!.targetResults[0]!.surplusCopies?.find(({ pluginId }) => pluginId === 'local/leaf')
        ?.alignment.issues.map(({ code }) => code);
      if (scenario === 'foreign rule') {
        expect(issues).toContain('projectSkillProviderConflict');
        expect(issues).not.toContain('projectSkillDuplicatePending');
        expectConflictLocation(status.parseJsonStdout<CommandResult<unknown>>());
      } else {
        expect(issues).toContain('projectSkillDuplicatePending');
        const before = await fs.readFile(rule);
        expect((await run('sync', 'local/root', '--context', 'project')).parseJsonStdout()).toMatchObject({
          status: 'blocked', data: { confirmation: { required: true, effects: expect.arrayContaining([
            expect.objectContaining({ code: 'removeOwnedOutput', subject: expect.objectContaining({
              pluginId: 'local/leaf', target: 'grok', scope: 'project',
            }) }),
          ]) }, changes: { outputs: 'none' } },
        });
        expect(await fs.readFile(rule)).toEqual(before);
      }
    }
    const switched = await run('sync', 'local/root', '--context', 'project', '--yes');
    const result = switched.parseJsonStdout<CommandResult<LifecycleData>>();
    if (scenario === 'ready' || scenario === 'rule only') {
      expect(switched.exitCode, JSON.stringify(result.diagnostics)).toBe(0);
      expect(await fs.pathExists(projectPackage('leaf'))).toBe(false);
      expect(await fs.pathExists(projectPackage('provider'))).toBe(false);
      if (rules) expect(await Promise.all([rule, secondRule].map((item) => fs.pathExists(item)))).toEqual([false, false]);
      expect((await run('status', '--context', 'project')).parseJsonStdout()).toMatchObject({ data: { inSync: true } });
    } else {
      expect(switched.exitCode).not.toBe(0);
      expect(await fs.pathExists(projectPackage('leaf'))).toBe(scenario === 'missing User copy' || scenario === 'foreign rule');
      if (rules) {
        expect(await fs.readFile(rule, 'utf8')).toBe('Personal rule\n');
        expect(await fs.readFile(secondRule)).toEqual(intactRule);
        expectConflictLocation(result);
      }
      expect(await fs.pathExists(projectPackage('provider'))).toBe(true);
      expect(result.data.nodeResults).toContainEqual(expect.objectContaining({ pluginId: 'local/root', execution: 'not-run' }));
    }
  }, 60_000);

it('retires the redundant generic provider while preserving an independently declared Project leaf', async () => {
  const { cwd, env, run } = await chain('generic', 'static');
  for (const [name, scope] of [['root', 'project'], ['provider', 'user'], ['leaf', 'project']] as const) {
    const installed = await run('install', 'local/' + name, '--scope', scope, '--context', scope, '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);
  }
  const projectProvider = path.join(cwd, '.agents/skills/provider-skill');
  const preserved = [cwd, env.HOME!].flatMap((root) => ['leaf-skill', 'second-skill']
    .map((skill) => path.join(root, '.agents/skills', skill)));
  preserved.push(path.join(env.HOME!, '.agents/skills/provider-skill'));
  const before = await Promise.all(preserved.map(snapshotRegularTree));

  const preview = await run('sync', 'local/root', '--context', 'project');
  expect(preview.parseJsonStdout()).toMatchObject({ status: 'blocked', data: {
    confirmation: { required: true, effects: [{ code: 'removeOwnedOutput', subject: {
      pluginId: 'local/provider', target: 'generic', scope: 'project',
    } }] }, changes: { outputs: 'none' },
  } });
  expect(await fs.pathExists(projectProvider)).toBe(true);
  const synced = await run('sync', 'local/root', '--context', 'project', '--yes');
  const result = synced.parseJsonStdout<CommandResult<LifecycleData>>();
  expect(synced.exitCode, JSON.stringify(result.diagnostics)).toBe(0);
  expect(await fs.pathExists(projectProvider)).toBe(false);
  expect(await Promise.all(preserved.map(snapshotRegularTree))).toEqual(before);
  const status = await run('status', '--context', 'project');
  expect(status.parseJsonStdout()).toMatchObject({ data: { allSatisfied: true, inSync: true } });
}, 60_000);

// Test Value Gate: retiring a Grok Project copy during remove --scope project must invalidate
// inspect and verify that the User provider is visible from the Project view after unshadowing.
it.each(['visible', 'hidden'] as const)('verifies Grok Project visibility after retiring a Project copy on remove (%s)', async (visibility) => {
  const { cwd, env } = await chain('grok', 'hook');
  const host = resolvePlatformConfigRoot('grok', { cwd, env });
  const projectPackage = (name: string) => path.join(cwd, '.grok/plugins/aw-local-' + name);
  const registrations = new Map<string, { name: string; path: string; source: string }>();
  const nativeCliRunner = async ({ args, cwd: workspace }: NativeCliInvocation) => {
    let stdout: string;
    if (args.includes('--version')) stdout = 'grok 1.0.77';
    else if (args[0] === 'plugin' && args[1] === 'list') stdout = JSON.stringify([...registrations.values()].map((entry) =>
      ({ ...entry, repo_key: 'local-' + entry.name, version: '1.0.0', status: 'installed' })));
    else if (args[0] === 'inspect') {
      const visible = new Map([...registrations.values()].map(({ name, path }) => [name, { name, path, scope: 'user', enabled: true }]));
      if (workspace === cwd) for (const name of ['leaf', 'provider', 'middle', 'root']) {
        if (await fs.pathExists(projectPackage(name))) visible.set(name, { name, path: projectPackage(name), scope: 'project', enabled: true });
      }
      const plugins = [...visible.values()];
      const leaf = visible.get('leaf');
      const hook = leaf && (visibility !== 'hidden' || workspace !== cwd || leaf.scope === 'project')
        && await fs.pathExists(path.join(leaf.path, 'hooks/hooks.json'));
      stdout = JSON.stringify({ grokVersion: '1.0.77', projectTrusted: true, plugins, agents: [], mcpServers: [],
        skills: plugins.map(({ name, path: root }) => ({ name: name + '-skill', source: { type: 'plugin', plugin_name: name,
          path: path.join(root, 'skills', name + '-skill', 'SKILL.md') } })),
        hooks: hook ? [{ event: '(plugin)', hookType: 'file', matcher: null, target: path.join(leaf.path, 'hooks/hooks.json'),
          source: { type: 'plugin', plugin_name: 'leaf', path: leaf.path } }] : [],
      });
    } else throw new Error('Unexpected Grok command ' + JSON.stringify(args));
    return { exitCode: 0, stderr: '', stdout };
  };
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
  expect((await run('install', 'local/root', 'local/provider', '--scope', 'project', '--context', 'project', '--yes')).exitCode).toBe(0);
  for (const name of ['leaf', 'provider']) {
    const awaiting = name === 'leaf'
      ? await run('install', 'local/provider', '--scope', 'user', '--context', 'user', '--yes')
      : await run('sync', 'local/provider', '--context', 'user', '--yes');
    const diagnostic = awaiting.parseJsonStdout<CommandResult<LifecycleData>>().diagnostics.find((issue) =>
      issue.code === 'grokNativeInstallRecovery' && issue.subject?.pluginId === 'local/' + name);
    const source = diagnostic?.detail?.path;
    if (typeof source !== 'string') throw new Error('Missing trust request for ' + name);
    const location = path.join(host, 'installed-plugins', 'local-' + name);
    await fs.copy(source, location);
    registrations.set(name, { name, source, path: location });
  }
  expect((await run('sync', 'local/provider', '--context', 'user', '--yes')).exitCode).toBe(0);

  const moved = await run('remove', 'local/provider', '--scope', 'project', '--context', 'project', '--yes');
  const result = moved.parseJsonStdout<CommandResult<LifecycleData>>();
  if (visibility === 'visible') {
    expect(moved.exitCode, JSON.stringify(result.diagnostics)).toBe(0);
    expect(await fs.pathExists(projectPackage('provider'))).toBe(false);
    expect(await fs.pathExists(projectPackage('leaf'))).toBe(false);
  } else {
    expect(moved.exitCode).not.toBe(0);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'userProviderNotSatisfied' }));
  }
}, 60_000);

// Test Value Gate: verifyProviderReplacement must accept verified-empty Project transitive
// dependencies (intentionalEmpty and capabilityOnlyEmpty) during User->Project removal.
it.each(['intentionalEmpty', 'capabilityOnlyEmpty'] as const)('switches User->Project when a transitive Project dependency is %s', async (kind) => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await createEmptyGitRepository(cwd);
  installNativeTestDiscovery({ platforms: ['opencode'], executable: process.execPath });
  const catalog = path.join(cwd, 'catalog');
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  for (const name of ['provider', 'root']) {
    await fs.outputFile(path.join(catalog, 'plugins', name, 'skills', name + '-skill', 'README.md'), name + ' skill.\n');
  }
  await fs.outputFile(path.join(catalog, 'plugins/leaf/render.mjs'),
    'console.log(JSON.stringify({ version: 3, components: [], unmet: [], omitted: [] }));\n');
  await createNativeDependencyCatalog(catalog, ['leaf', 'provider', 'root'].map((name) => ({
    name,
    dependencies: name === 'root' ? ['provider'] : name === 'provider' ? ['leaf'] : [],
    configureManifest(manifest) {
      manifest.version = '1.0.0';
      manifest.platforms = ['opencode'];
      if (name === 'leaf') {
        delete manifest.skills;
        if (kind === 'capabilityOnlyEmpty') manifest.extensions = { agents: [{ name: 'unsupported-role', description: 'Role', prompt: 'Do work.' }] };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        manifest.artifacts = { configKeys: [], scopes: ['project', 'user'] };
      }
    },
  })));
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env, impactConfirmed: true });
  await setTargets({ cwd, env, scope: 'user' }, ['opencode']);
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env });

  expect((await run('install', 'local/provider', '--scope', 'user', '--context', 'user', '--yes')).exitCode).toBe(0);
  expect((await run('install', 'local/root', '--scope', 'project', '--context', 'project', '--yes')).exitCode).toBe(0);
  const switched = await run('remove', 'local/provider', '--scope', 'user', '--context', 'project', '--yes');
  const result = switched.parseJsonStdout<CommandResult<LifecycleData>>();
  expect(switched.exitCode, JSON.stringify(result.diagnostics)).toBe(0);
}, 60_000);

// Test Value Gate: Grok Project->User removal must accept supplement-only (rules-only) User
// transitive dependencies and cleanly retire both the Project package and Project rule file.
it('switches Grok Project->User with a rules-only transitive dependency', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(layout.fixtureCwd);
  await createEmptyGitRepository(cwd);
  installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath });
  const catalog = path.join(cwd, 'catalog');
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  for (const name of ['provider', 'root']) {
    await fs.outputFile(path.join(catalog, 'plugins', name, 'skills', name + '-skill', 'README.md'), name + ' skill.\n');
  }
  await createNativeDependencyCatalog(catalog, ['leaf', 'provider', 'root'].map((name) => ({
    name,
    dependencies: name === 'root' ? ['provider'] : name === 'provider' ? ['leaf'] : [],
    configureManifest(manifest) {
      manifest.version = '1.0.0';
      manifest.platforms = ['grok'];
      if (name === 'leaf') {
        delete manifest.skills;
        manifest.extensions = { instructions: [{ name: 'leaf-rule', title: 'Leaf rule', content: 'Follow leaf rule.', coverage: ['main'] }] };
      }
    },
  })));
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env, impactConfirmed: true });
  await setTargets({ cwd, env, scope: 'user' }, ['grok']);
  const host = resolvePlatformConfigRoot('grok', { cwd, env });
  const projectPackage = (name: string) => path.join(cwd, '.grok/plugins/aw-local-' + name);
  const registrations = new Map<string, { name: string; path: string; source: string }>();
  const nativeCliRunner = async ({ args, cwd: workspace }: NativeCliInvocation) => {
    let stdout: string;
    if (args.includes('--version')) stdout = 'grok 1.0.77';
    else if (args[0] === 'plugin' && args[1] === 'list') stdout = JSON.stringify([...registrations.values()].map((entry) =>
      ({ ...entry, repo_key: 'local-' + entry.name, version: '1.0.0', status: 'installed' })));
    else if (args[0] === 'inspect') {
      const visible = new Map([...registrations.values()].map(({ name, path }) => [name, { name, path, scope: 'user', enabled: true }]));
      if (workspace === cwd) for (const name of ['provider', 'root']) {
        if (await fs.pathExists(projectPackage(name))) visible.set(name, { name, path: projectPackage(name), scope: 'project', enabled: true });
      }
      const plugins = [...visible.values()];
      stdout = JSON.stringify({ grokVersion: '1.0.77', projectTrusted: true, plugins, agents: [], mcpServers: [],
        skills: plugins.map(({ name, path: root }) => ({ name: name + '-skill', source: { type: 'plugin', plugin_name: name,
          path: path.join(root, 'skills', name + '-skill', 'SKILL.md') } })), hooks: [] });
    } else throw new Error('Unexpected Grok command ' + JSON.stringify(args));
    return { exitCode: 0, stderr: '', stdout };
  };
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
  expect((await run('install', 'local/root', 'local/provider', '--scope', 'project', '--context', 'project', '--yes')).exitCode).toBe(0);
  const awaiting = await run('install', 'local/provider', '--scope', 'user', '--context', 'user', '--yes');
  const source = awaiting.parseJsonStdout<CommandResult<LifecycleData>>().diagnostics.find((issue) =>
    issue.code === 'grokNativeInstallRecovery' && issue.subject?.pluginId === 'local/provider')?.detail?.path as string;
  const location = path.join(host, 'installed-plugins', 'local-provider');
  await fs.copy(source, location);
  registrations.set('provider', { name: 'provider', source, path: location });
  expect((await run('sync', 'local/provider', '--context', 'user', '--yes')).exitCode).toBe(0);

  const moved = await run('remove', 'local/provider', '--scope', 'project', '--context', 'project', '--yes');
  const result = moved.parseJsonStdout<CommandResult<LifecycleData>>();
  expect(moved.exitCode, JSON.stringify(result.diagnostics)).toBe(0);
  expect(await fs.pathExists(projectPackage('provider'))).toBe(false);
  expect(await fs.pathExists(path.join(cwd, '.grok/rules/aw-local-leaf-leaf-rule.md'))).toBe(false);
  expect(await fs.pathExists(path.join(host, 'rules/aw-local-leaf-leaf-rule.md'))).toBe(true);
}, 60_000);

// Test Value Gate: retained undeclared Project consumers must still enforce Grok project trust,
// Grok post-unshadowing visibility, and Pi User-package visibility on remove --scope project.
it.each(['grok-untrusted', 'grok-hidden-hook'] as const)('protects retained undeclared Grok consumers on remove --scope project (%s)', async (mode) => {
  const { cwd, env } = await chain('grok', 'hook');
  const host = resolvePlatformConfigRoot('grok', { cwd, env });
  const projectPackage = (name: string) => path.join(cwd, '.grok/plugins/aw-local-' + name);
  const registrations = new Map<string, { name: string; path: string; source: string }>();
  let projectTrusted = true;
  const nativeCliRunner = async ({ args, cwd: workspace }: NativeCliInvocation) => {
    let stdout: string;
    if (args.includes('--version')) stdout = 'grok 1.0.77';
    else if (args[0] === 'plugin' && args[1] === 'list') stdout = JSON.stringify([...registrations.values()].map((entry) =>
      ({ ...entry, repo_key: 'local-' + entry.name, version: '1.0.0', status: 'installed' })));
    else if (args[0] === 'inspect') {
      const visible = new Map([...registrations.values()].map(({ name, path }) => [name, { name, path, scope: 'user', enabled: true }]));
      if (workspace === cwd) for (const name of ['leaf', 'provider', 'middle', 'root']) {
        if (await fs.pathExists(projectPackage(name))) visible.set(name, { name, path: projectPackage(name), scope: 'project', enabled: true });
      }
      const plugins = [...visible.values()];
      const leaf = visible.get('leaf');
      const hook = leaf && (mode !== 'grok-hidden-hook' || workspace !== cwd || leaf.scope === 'project')
        && await fs.pathExists(path.join(leaf.path, 'hooks/hooks.json'));
      stdout = JSON.stringify({ grokVersion: '1.0.77', projectTrusted: workspace === cwd ? projectTrusted : true, plugins, agents: [], mcpServers: [],
        skills: plugins.map(({ name, path: root }) => ({ name: name + '-skill', source: { type: 'plugin', plugin_name: name,
          path: path.join(root, 'skills', name + '-skill', 'SKILL.md') } })),
        hooks: hook ? [{ event: '(plugin)', hookType: 'file', matcher: null, target: path.join(leaf.path, 'hooks/hooks.json'),
          source: { type: 'plugin', plugin_name: 'leaf', path: leaf.path } }] : [] });
    } else throw new Error('Unexpected Grok command ' + JSON.stringify(args));
    return { exitCode: 0, stderr: '', stdout };
  };
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
  expect((await run('install', 'local/middle', 'local/provider', '--scope', 'project', '--context', 'project', '--yes')).exitCode).toBe(0);
  for (const name of ['leaf', 'provider']) {
    const awaiting = name === 'leaf'
      ? await run('install', 'local/provider', '--scope', 'user', '--context', 'user', '--yes')
      : await run('sync', 'local/provider', '--context', 'user', '--yes');
    const source = awaiting.parseJsonStdout<CommandResult<LifecycleData>>().diagnostics.find((issue) =>
      issue.code === 'grokNativeInstallRecovery' && issue.subject?.pluginId === 'local/' + name)?.detail?.path as string;
    const location = path.join(host, 'installed-plugins', 'local-' + name);
    await fs.copy(source, location);
    registrations.set(name, { name, source, path: location });
  }
  expect((await run('sync', 'local/provider', '--context', 'user', '--yes')).exitCode).toBe(0);
  expect((await run('remove', 'local/middle', '--scope', 'project', '--only', 'requirements', '--yes')).exitCode).toBe(0);
  if (mode === 'grok-untrusted') projectTrusted = false;

  const moved = await run('remove', 'local/provider', '--scope', 'project', '--context', 'project', '--yes');
  const result = moved.parseJsonStdout<CommandResult<LifecycleData>>();
  if (mode === 'grok-untrusted') {
    expect(moved.exitCode).toBe(3);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'dependencyStillRequired' }));
    expect(await fs.pathExists(projectPackage('provider'))).toBe(true);
  } else {
    expect(moved.exitCode).toBe(4);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'userProviderNotSatisfied' }));
  }
}, 60_000);

it('protects retained undeclared Pi consumers when User packages are filtered in the project', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = await fs.realpath(isolation.layout.fixtureCwd);
  const source = path.join(cwd, 'pi-catalog');
  const bin = path.join(cwd, 'bin');
  const env = { ...isolation.env, PATH: bin };
  await createEmptyGitRepository(cwd);
  await fs.outputFile(path.join(bin, process.platform === 'win32' ? 'pi.exe' : 'pi'), 'fixture entry', { mode: 0o755 });
  for (const name of ['provider', 'root']) {
    await fs.outputFile(path.join(source, 'plugins', name, 'skills', name + '-skill', 'SKILL.md'), `---\nname: ${name}-skill\ndescription: ${name}\n---\n`);
    await fs.outputFile(path.join(source, 'plugins', name, 'skills', name + '-skill', 'README.md'), `${name}\n`);
  }
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'provider', configureManifest: (m) => { m.platforms = ['pi']; m.skills = './skills'; delete m.extensions; } },
    { name: 'root', dependencies: ['provider'], configureManifest: (m) => { m.platforms = ['pi']; m.skills = './skills'; delete m.extensions; } },
  ]);
  await replaceCatalogSourcesConfig({
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: source }] },
    expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest, env,
  });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  await setTargets({ cwd, env, scope: 'user' }, ['pi']);
  const userRoot = resolvePlatformConfigRoot('pi', { cwd, env });
  const projectRoot = path.join(cwd, '.pi');
  await fs.outputJson(path.join(userRoot, 'settings.json'), { defaultProjectTrust: 'always' });
  let filterUserInProject = false;
  const nativeCliRunner = async ({ args, cwd: nativeCwd }: NativeCliInvocation) => {
    const reply = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' });
    if (args.includes('--version')) return reply('1.5.0');
    if (args.includes('--help')) return reply('Pi coding agent');
    const userCfg = await fs.readJson(path.join(userRoot, 'settings.json'), { throws: false }).catch(() => null) ?? {};
    const projCfg = await fs.readJson(path.join(projectRoot, 'settings.json'), { throws: false }).catch(() => null) ?? {};
    const userPkgs: string[] = userCfg.packages ?? [];
    const projPkgs: string[] = projCfg.packages ?? [];
    if (args[0] === 'list') {
      const lines: string[] = [];
      if (userPkgs.length) {
        lines.push('User packages:');
        for (const item of userPkgs) lines.push(`  ${item}${nativeCwd === cwd && filterUserInProject ? ' (filtered)' : ''}`, `    ${path.join(userRoot, item)}`);
      }
      if (nativeCwd === cwd && projPkgs.length) {
        lines.push('Project packages:');
        for (const item of projPkgs) lines.push(`  ${item}`, `    ${path.join(projectRoot, item)}`);
      }
      return reply(lines.length ? lines.join('\n') + '\n' : 'No packages installed.\n');
    }
    const targetRoot = args.includes('--local') ? projectRoot : userRoot;
    const settingsFile = path.join(targetRoot, 'settings.json');
    const current = await fs.readJson(settingsFile, { throws: false }).catch(() => null) ?? {};
    const pkgs: string[] = current.packages ?? [];
    const targetPath = args.at(-1)!;
    const rel = path.relative(targetRoot, targetPath).split(path.sep).join('/');
    if (args[0] === 'install') {
      await fs.outputJson(settingsFile, { ...current, packages: [...new Set([...pkgs, rel])] });
      return reply(`Installed ${targetPath}`);
    }
    if (args[0] === 'remove') {
      await fs.outputJson(settingsFile, { ...current, packages: pkgs.filter((p) => p !== rel && path.resolve(targetRoot, p) !== path.resolve(targetPath)) });
      return reply(`Removed ${targetPath}`);
    }
    throw new Error('Unexpected Pi command: ' + JSON.stringify(args));
  };
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner });
  expect((await run('install', 'local/root', 'local/provider', '--scope', 'project', '--context', 'project', '--yes')).exitCode).toBe(0);
  expect((await run('install', 'local/provider', '--scope', 'user', '--context', 'user', '--yes')).exitCode).toBe(0);
  expect((await run('remove', 'local/root', '--scope', 'project', '--only', 'requirements', '--yes')).exitCode).toBe(0);
  filterUserInProject = true;

  const moved = await run('remove', 'local/provider', '--scope', 'project', '--context', 'project', '--yes');
  const result = moved.parseJsonStdout<CommandResult<LifecycleData>>();
  expect(moved.exitCode).toBe(3);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'dependencyStillRequired' }));
  expect(await fs.pathExists(path.join(projectRoot, 'aw-packages', 'aw-local-provider'))).toBe(true);
}, 60_000);
