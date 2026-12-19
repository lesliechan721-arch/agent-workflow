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

it('keeps AW_HOME inventory errors global even when a user platform root points at HOME', async () => {
  const input = await project();
  const home = path.dirname(input.env.AW_HOME!);
  await fs.outputFile(path.join(input.env.AW_HOME!, 'marketplaces'), 'not-a-directory');
  for (const extra of [{ PI_CODING_AGENT_DIR: '~' }, { GROK_HOME: home }] as const) {
    const result = await discoverProjectOutputCleanupSelectors({
      ...input,
      env: { ...input.env, HOME: home, ...extra },
      targets: ['codex'],
    });
    expect(result.inventoryErrors).toContainEqual(expect.objectContaining({
      code: 'stateInventoryFailed',
      kind: 'marketplaceDirectoryRead',
      relevance: { global: true },
    }));
  }
});

it.each(['opencode', 'grok'] as const)('blocks selected %s project discovery when permission-ownership is corrupt or unreadable without leaking to generic', async (platform) => {
  const input = await project();
  const { createHash } = await import('node:crypto');
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const settingsPath = path.join(input.projectRoot, platform === 'grok' ? '.grok/config.toml' : 'opencode.json');
  await fs.outputFile(settingsPath, platform === 'grok' ? '[permissions]\nallow = ["Bash(echo hi *)"]\n' : JSON.stringify({ permissions: [] }));
  if (platform === 'grok') {
    const host = resolvePlatformConfigRoot('grok', { cwd: input.projectRoot, env: input.env });
    await fs.outputFile(path.join(host, 'trusted_folders.toml'), `[folders.${JSON.stringify(input.projectRoot)}]\ntrusted = true\ndecided_at = 1\n`);
  }
  const sidecarDir = path.join(input.env.AW_HOME!, 'platforms', platform, 'permission-ownership');
  const sidecarFile = path.join(sidecarDir, `${createHash('sha256').update(settingsPath).digest('hex')}.json`);
  await fs.outputFile(sidecarFile, '{broken');
  const corrupt = await discoverProjectOutputCleanupSelectors({ ...input, targets: [platform] });
  expect(corrupt.inventoryErrors).toContainEqual(expect.objectContaining({
    code: 'stateInventoryFailed',
    kind: 'permissionOwnershipRead',
    relevance: { global: false, platform, scope: 'project' },
  }));
  expect(await discoverProjectOutputCleanupSelectors({ ...input, targets: ['generic'] }))
    .toEqual({ hostPluginIds: [], inventoryErrors: [] });
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    await fs.chmod(sidecarDir, 0o000);
    try {
      const denied = await discoverProjectOutputCleanupSelectors({ ...input, targets: [platform] });
      expect(denied.inventoryErrors).toContainEqual(expect.objectContaining({
        code: 'stateInventoryFailed',
        kind: 'permissionOwnershipRead',
        relevance: { global: false, platform, scope: 'project' },
      }));
    } finally {
      await fs.chmod(sidecarDir, 0o755);
    }
  }
});

it.each(['claude', 'codex'] as const)('points ownerIdentityInvalid at the project %s host config instead of shared AW_HOME marketplace config.json', async (platform) => {
  const input = await project();
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const { canonicalNamespaceRoot } = await import('../../src/platforms/identity.js');
  const { getManagedPlatformRoot } = await import('../../src/platforms/layout.js');
  const awRoot = await canonicalNamespaceRoot(input.env.AW_HOME!);
  const hostRoot = await canonicalNamespaceRoot(resolvePlatformConfigRoot(platform, { cwd: input.projectRoot, env: input.env }));
  const marketRoot = path.join(getManagedPlatformRoot(awRoot, platform, `${platform}-marketplace`, hostRoot), 'marketplaces', 'lp');
  const configJson = path.join(marketRoot, 'config.json');
  await fs.outputJson(configJson, { schemaVersion: 2, sourceId: 'lp', sourceIdentity: `sha256:${'a'.repeat(64)}`, marketplaceName: 'aw-lp' });
  await fs.outputJson(path.join(marketRoot, platform === 'claude' ? '.claude-plugin/marketplace.json' : '.agents/plugins/marketplace.json'), {
    name: 'aw-lp', owner: { name: 'Probe' }, plugins: [],
  });
  const hostFile = path.join(input.projectRoot, platform === 'claude' ? '.claude/settings.local.json' : '.codex/config.toml');
  await fs.outputFile(hostFile, platform === 'claude'
    ? JSON.stringify({ enabledPlugins: { 'Bad_Plugin@aw-lp': true } })
    : '[plugins."Bad_Plugin@aw-lp"]\nenabled = true\n');
  const result = await discoverProjectOutputCleanupSelectors({ ...input, targets: [platform] });
  expect(result.hostPluginIds).toEqual([]);
  expect(result.inventoryErrors).toEqual([expect.objectContaining({
    code: 'stateInventoryFailed',
    kind: 'ownerIdentityInvalid',
    recoveryPath: hostFile,
    relevance: { global: false, platform, scope: 'project' },
  })]);
  expect(result.inventoryErrors[0]?.recoveryPath).not.toBe(configJson);
});

it('ignores invalid config root env vars for unselected platforms during explicit target discovery', async () => {
  const input = await project();
  const brokenEnv = {
    ...input.env,
    GROK_HOME: 'rel-grok',
    XDG_CONFIG_HOME: 'rel-xdg',
    COPILOT_HOME: 'rel-copilot',
  };
  expect(await discoverProjectOutputCleanupSelectors({ ...input, env: brokenEnv, targets: ['generic'] }))
    .toEqual({ hostPluginIds: [], inventoryErrors: [] });
  expect(await discoverProjectOutputCleanupSelectors({ ...input, env: brokenEnv, targets: ['codex'] }))
    .toEqual({ hostPluginIds: [], inventoryErrors: [] });
});

it('discovers the current Claude project despite unreadable, looping, or NUL other-project entries in installed_plugins.json', async () => {
  const input = await project();
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const { canonicalNamespaceRoot } = await import('../../src/platforms/identity.js');
  const { getManagedPlatformRoot } = await import('../../src/platforms/layout.js');
  const awRoot = await canonicalNamespaceRoot(input.env.AW_HOME!);
  const claudeHome = await canonicalNamespaceRoot(resolvePlatformConfigRoot('claude', { cwd: input.projectRoot, env: input.env }));
  const marketRoot = path.join(getManagedPlatformRoot(awRoot, 'claude', 'claude-marketplace', claudeHome), 'marketplaces', 'lp');
  await fs.outputJson(path.join(marketRoot, 'config.json'), {
    schemaVersion: 2, sourceId: 'lp', sourceIdentity: `sha256:${'a'.repeat(64)}`, marketplaceName: 'aw-lp',
  });
  await fs.outputJson(path.join(marketRoot, '.claude-plugin/marketplace.json'), {
    name: 'aw-lp', owner: { name: 'Probe' }, plugins: [],
  });
  const badEntries: Array<Record<string, unknown>> = [
    { scope: 'local', projectPath: '/abs/\0bad', installPath: path.join(marketRoot, 'plugins', 'demo'), version: '1.0.0' },
  ];
  const lockedParent = path.join(path.dirname(input.projectRoot), 'locked-other-project');
  const loopA = path.join(path.dirname(input.projectRoot), 'loop-a');
  const loopB = path.join(path.dirname(input.projectRoot), 'loop-b');
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    await fs.ensureDir(path.join(lockedParent, 'repo'));
    await fs.chmod(lockedParent, 0o000);
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);
    badEntries.push(
      { scope: 'local', projectPath: path.join(lockedParent, 'repo'), installPath: path.join(marketRoot, 'plugins', 'demo'), version: '1.0.0' },
      { scope: 'local', projectPath: path.join(loopA, 'repo'), installPath: path.join(marketRoot, 'plugins', 'demo'), version: '1.0.0' },
    );
  }
  try {
    await fs.outputJson(path.join(claudeHome, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'demo@aw-lp': [
          ...badEntries,
          { scope: 'local', projectPath: input.projectRoot, installPath: path.join(marketRoot, 'plugins', 'demo'), version: '1.0.0' },
        ],
      },
    });
    const result = await discoverProjectOutputCleanupSelectors({ ...input, targets: ['claude'] });
    expect(result).toEqual({ hostPluginIds: ['lp/demo'], inventoryErrors: [] });
  } finally {
    await fs.chmod(lockedParent, 0o755).catch(() => {});
    await fs.remove(lockedParent).catch(() => {});
    await fs.remove(loopA).catch(() => {});
    await fs.remove(loopB).catch(() => {});
  }
});
