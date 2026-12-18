import path from 'node:path';
import fs from 'fs-extra';
import { afterEach, expect, it, vi } from 'vitest';
import { observeIntent } from '../../src/intent/intent-store.js';
import { discoverProjectOutputCleanupSelectors } from '../../src/lifecycle/project-output-discovery.js';
import { resolvePartialCatalogOperationContext } from '../../src/utils/catalog-operation-context.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import * as inventory from '../../src/utils/catalog-source-references.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import * as native from '../../src/utils/native-cli.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

afterEach(() => vi.restoreAllMocks());

async function project() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const projectRoot = await fs.realpath(layout.fixtureCwd);
  await fs.ensureDir(path.join(projectRoot, '.git'));
  return { projectRoot, env, installedCommands: [], intent: { state: 'absent' } } as const;
}

it('discovers portable project owners offline without intent or native CLI probes', async () => {
  const input = await project();
  for (const skill of ['first', 'second']) {
    await fs.outputJson(path.join(input.projectRoot, '.agents', 'skills', skill, '.agent-workflows-owner.json'), {
      schemaVersion: 1, owner: 'agent-workflows', kind: 'portable-skill', pluginId: 'team/demo',
      logicalIdentity: 'fixture', platform: 'generic', scope: 'project', skill,
    });
  }
  const runner = vi.fn(async () => { throw new Error('Discovery must not run a host CLI'); });
  vi.spyOn(native, 'getDefaultNativeCliRunner').mockReturnValue(runner);
  expect(await discoverProjectOutputCleanupSelectors({ ...input, targets: ['generic'] }))
    .toEqual({ hostPluginIds: ['team/demo'], inventoryErrors: [] });
  expect((await discoverProjectOutputCleanupSelectors({ ...input, targets: ['claude'] })).hostPluginIds).toEqual([]);
  expect(runner).not.toHaveBeenCalled();
});

it('keeps selected project evidence and relevant failures, excluding disabled, managed and configuration records', async () => {
  const input = await project();
  const ref = { sourceId: 'team', platform: 'claude', scope: 'project', kind: 'namespacedMarketplace', location: 'host' } as const;
  const error = { code: 'stateInventoryFailed', kind: 'nativeStateRead', location: 'host', message: 'unreadable',
    relevance: { global: false, platform: 'claude', scope: 'project' } } as const;
  vi.spyOn(inventory, 'inventoryCatalogSourceReferences').mockResolvedValue({
    inventorySchemaVersion: 1, references: [
      { ...ref, pluginName: 'enabled' }, { ...ref, pluginName: 'disabled', disabledNativeActivation: true },
      { ...ref, pluginName: 'managed', managedNativeRegistration: true }, { ...ref, pluginName: 'other', scope: 'user' },
      { ...ref, pluginName: 'different', platform: 'codex' }, { ...ref, pluginName: 'config', kind: 'namespacedConfig' },
      { ...ref, pluginName: 'intent', kind: 'namespacedLifecycle' },
    ], errors: [error, error, { ...error, relevance: { global: false, platform: 'codex' } }],
  });
  expect(await discoverProjectOutputCleanupSelectors({ ...input, targets: ['claude'] }))
    .toEqual({ hostPluginIds: ['team/enabled'], inventoryErrors: [error] });
});

it('does not report a clean project when a portable owner has lost its plugin identity', async () => {
  const input = await project();
  const directory = path.join(input.projectRoot, '.agents', 'skills', 'broken');
  await fs.outputJson(path.join(directory, '.agent-workflows-owner.json'), {
    schemaVersion: 1, owner: 'agent-workflows', kind: 'portable-skill', platform: 'generic', scope: 'project', skill: 'broken',
  });
  const result = await discoverProjectOutputCleanupSelectors({ ...input, targets: ['generic'] });
  expect(result.hostPluginIds).toEqual([]);
  expect(result.inventoryErrors).toMatchObject([{ code: 'stateInventoryFailed', recoveryPath: directory }]);
});

it('expands only host dependencies of valid project roots and keeps roots when Active is unavailable', async () => {
  const input = await project();
  const { projectRoot: cwd, env } = input;
  const source = path.join(cwd, 'catalog');
  await fs.outputFile(path.join(source, 'plugins/helper/commands/run.mjs'), 'console.log("ready");\n');
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'root', dependencies: ['middle'] }, { name: 'middle', dependencies: ['leaf', 'helper'] }, { name: 'leaf' },
    { name: 'helper', configureManifest(manifest) {
      manifest.kind = 'command';
      delete manifest.extensions;
      manifest.command = { sourceDir: './commands', mode: 'static', routes: {
        subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }],
      } };
    } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: source }] },
    expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const location = { cwd, env, scope: 'project' as const };
  await writeIntentFixture(location, { roots: [{ pluginId: 'team/root' }] });
  const intent = await observeIntent(location);
  const catalog = await resolvePartialCatalogOperationContext({ env });
  expect((await discoverProjectOutputCleanupSelectors({ ...input, targets: ['claude'], intent, catalog })).hostPluginIds)
    .toEqual(['team/leaf', 'team/middle', 'team/root']);
  expect((await discoverProjectOutputCleanupSelectors({ ...input, targets: ['claude'], intent })).hostPluginIds)
    .toEqual(['team/root']);
});

it('isolates project discovery from damaged User state and unselected platforms', async () => {
  const input = await project();
  const grokHome = path.join(path.dirname(input.projectRoot), 'isolated-grok-home');
  const env = { ...input.env, GROK_HOME: grokHome };
  await fs.outputFile(path.join(env.AW_HOME!, 'plugin-intents.json'), '{broken-user-intent');
  await fs.outputFile(path.join(grokHome, 'rules', 'user-bad.md'), '# agent-workflows-owner: {not-json\nhello\n');
  const projectGrokRule = path.join(input.projectRoot, '.grok', 'rules', 'proj-bad.md');
  await fs.outputFile(projectGrokRule, '# agent-workflows-owner: {not-json\nhello\n');
  await fs.outputFile(path.join(env.AW_HOME!, 'platforms', 'opencode', 'permission-ownership'), 'not-a-directory');
  await fs.outputFile(path.join(env.AW_HOME!, 'platforms', 'pi'), 'not-a-directory');
  const genericOnly = await discoverProjectOutputCleanupSelectors({ ...input, env, targets: ['generic'] });
  expect(genericOnly).toEqual({ hostPluginIds: [], inventoryErrors: [] });

  const grokSelected = await discoverProjectOutputCleanupSelectors({ ...input, env, targets: ['grok'] });
  expect(grokSelected.inventoryErrors).toEqual([expect.objectContaining({
    code: 'stateInventoryFailed', kind: 'ownerHeaderParse', recoveryPath: projectGrokRule,
    relevance: { global: false, platform: 'grok', scope: 'project' },
  })]);

  const projectIntent = path.join(input.projectRoot, '.agent-workflows', 'plugin-intents.json');
  await fs.outputFile(projectIntent, '{broken-project-intent');
  const withBrokenProjectIntent = await discoverProjectOutputCleanupSelectors({ ...input, env, targets: ['generic'] });
  expect(withBrokenProjectIntent.inventoryErrors).toEqual([expect.objectContaining({
    code: 'stateInventoryFailed', kind: 'lifecycleIntentRead', recoveryPath: projectIntent,
    relevance: { global: false, scope: 'project' },
  })]);
});

it('isolates an invalid portable pluginId as a targeted inventory error without poisoning healthy selectors', async () => {
  const input = await project();
  await fs.outputJson(path.join(input.projectRoot, '.agents', 'skills', 'main-host', '.agent-workflows-owner.json'), {
    schemaVersion: 1, owner: 'agent-workflows', kind: 'portable-skill', pluginId: 'lp/main-host',
    logicalIdentity: 'fixture', platform: 'generic', scope: 'project', skill: 'main-host',
  });
  const badMarker = path.join(input.projectRoot, '.agents', 'skills', 'dep-host', '.agent-workflows-owner.json');
  await fs.outputJson(badMarker, {
    schemaVersion: 1, owner: 'agent-workflows', kind: 'portable-skill', pluginId: 'BAD/dep-host',
    logicalIdentity: 'fixture', platform: 'generic', scope: 'project', skill: 'dep-host',
  });
  const result = await discoverProjectOutputCleanupSelectors({ ...input, targets: ['generic'] });
  expect(result.hostPluginIds).toEqual(['lp/main-host']);
  expect(result.inventoryErrors).toEqual([expect.objectContaining({
    code: 'stateInventoryFailed', recoveryPath: badMarker, relevance: { global: false, scope: 'project' },
  })]);
});

it('ignores markerless foreign leaf symlinks under .agents/skills during project discovery', async () => {
  const input = await project();
  const external = path.join(path.dirname(input.projectRoot), 'shared-team-skill');
  await fs.outputFile(path.join(external, 'SKILL.md'), '---\nname: shared-team-skill\ndescription: Team\n---\n');
  await fs.ensureDir(path.join(input.projectRoot, '.agents', 'skills'));
  await fs.symlink(external, path.join(input.projectRoot, '.agents', 'skills', 'shared-team-skill'), 'junction');
  expect(await discoverProjectOutputCleanupSelectors({ ...input, targets: ['generic'] }))
    .toEqual({ hostPluginIds: [], inventoryErrors: [] });
});
