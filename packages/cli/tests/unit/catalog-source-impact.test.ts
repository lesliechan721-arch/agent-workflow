import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import type { CatalogManifestV7 } from '../../src/types.js';
import { computeFragmentScriptClosureDigest } from '../../src/utils/fragment-script-digest.js';
import {
  catalogSourceImpactRequiresConfirmation,
  inspectCatalogSourceImpact,
  readCatalogFragmentGraphSnapshot,
} from '../../src/utils/catalog-source-impact.js';
import {
  withCatalogGenerationStateTransaction,
} from '../../src/utils/catalog-generation-state.js';
import type {
  CatalogSourceReferenceInventory,
} from '../../src/utils/catalog-source-references.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

function manifest(entries: Array<{
  name: string;
  contentDigest: string;
  dependencies?: string[];
  capabilities?: string[];
  products?: string[];
}>): CatalogManifestV7 {
  return {
    schemaVersion: 7,
    catalogVersion: '1.0.0',
    channel: 'latest',
    requires: { aw: { capabilities: ['aw.catalog-snapshot.v7'] } },
    marketplace: {
      owner: { name: 'Fixture', url: 'https://example.invalid' },
      interface: { displayName: 'Fixture' },
    },
    release: { state: 'development' },
    entries: entries.map((entry) => ({
      name: entry.name,
      version: '1.0.0',
      description: entry.name,
      category: 'workflow',
      strict: true,
      policy: {
        installation: 'AVAILABLE',
        authentication: 'ON_INSTALL',
        ...(entry.products ? { products: entry.products } : {}),
      },
      dependencies: entry.dependencies ?? [],
      requires: { aw: { capabilities: entry.capabilities ?? [] } },
      source: `plugins/${entry.name}`,
      artifactDigest: `sha256:${'1'.repeat(64)}`,
      manifestDigest: `sha256:${'2'.repeat(64)}`,
      contentDigest: entry.contentDigest,
    })),
  };
}

describe('Catalog source impact inspection', () => {
  it('projects removed platform support and consumers only to matching platform references', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const inventory: CatalogSourceReferenceInventory = {
      inventorySchemaVersion: 1,
      references: [
        {
          kind: 'namespacedLifecycle',
          location: 'dependency-claude',
          sourceId: 'team',
          pluginName: 'dependency',
          platform: 'claude',
          scope: 'user',
        },
        {
          kind: 'namespacedLifecycle',
          location: 'dependency-codex',
          sourceId: 'team',
          pluginName: 'dependency',
          platform: 'codex',
          scope: 'user',
        },
        {
          kind: 'namespacedLifecycle',
          location: 'consumer-claude',
          sourceId: 'team',
          pluginName: 'consumer',
          platform: 'claude',
          scope: 'user',
        },
        {
          kind: 'namespacedLifecycle',
          location: 'consumer-codex',
          sourceId: 'team',
          pluginName: 'consumer',
          platform: 'codex',
          scope: 'user',
        },
        {
          kind: 'namespacedLifecycle',
          location: 'candidate-consumer-claude',
          sourceId: 'team',
          pluginName: 'candidate-consumer',
          platform: 'claude',
          scope: 'user',
        },
        {
          kind: 'namespacedLifecycle',
          location: 'candidate-consumer-codex',
          sourceId: 'team',
          pluginName: 'candidate-consumer',
          platform: 'codex',
          scope: 'user',
        },
        {
          kind: 'namespacedConfig',
          location: 'platform-unknown',
          sourceId: 'team',
          pluginName: 'dependency',
          scope: 'user',
        },
      ],
      errors: [],
    };

    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      mode: 'generation',
      currentManifest: manifest([
        {
          name: 'dependency',
          contentDigest: `sha256:${'a'.repeat(64)}`,
          products: ['CODEX', 'CLAUDE'],
        },
        {
          name: 'consumer',
          contentDigest: `sha256:${'b'.repeat(64)}`,
          dependencies: ['dependency'],
          products: ['CODEX', 'CLAUDE'],
        },
      ]),
      candidateManifest: manifest([
        {
          name: 'dependency',
          contentDigest: `sha256:${'c'.repeat(64)}`,
          products: ['CODEX'],
        },
        {
          name: 'consumer',
          contentDigest: `sha256:${'b'.repeat(64)}`,
          dependencies: ['dependency'],
          products: ['CODEX', 'CLAUDE'],
        },
        {
          name: 'candidate-consumer',
          contentDigest: `sha256:${'d'.repeat(64)}`,
          dependencies: ['dependency'],
          products: ['CODEX', 'CLAUDE'],
        },
      ]),
      inventory,
    });

    expect(impact.impactSchemaVersion).toBe(3);
    expect(impact.primaryChange).toBeNull();
    expect(impact.changes.platformSupportChanged).toEqual([{
      pluginId: 'team/dependency',
      removedPlatforms: ['claude'],
      addedPlatforms: [],
    }]);
    expect(impact.affectedReferences).toEqual([
      expect.objectContaining({ pluginId: 'team/candidate-consumer', platform: 'claude' }),
      expect.objectContaining({ pluginId: 'team/consumer', platform: 'claude' }),
      expect.objectContaining({ pluginId: 'team/dependency', platform: 'claude' }),
    ]);
  });

  it('reports added platform support without requiring confirmation and sorts changes', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      mode: 'generation',
      currentManifest: manifest([
        { name: 'zeta', contentDigest: 'z-current', products: ['CODEX'] },
        { name: 'alpha', contentDigest: 'a-current', products: ['CLAUDE'] },
      ]),
      candidateManifest: manifest([
        { name: 'zeta', contentDigest: 'z-candidate', products: ['CODEX', 'CLAUDE'] },
        { name: 'alpha', contentDigest: 'a-candidate', products: ['CODEX', 'CLAUDE'] },
      ]),
      inventory: { inventorySchemaVersion: 1, references: [], errors: [] },
    });

    expect(impact.changes.platformSupportChanged).toEqual([
      {
        pluginId: 'team/alpha',
        removedPlatforms: [],
        addedPlatforms: ['codex'],
      },
      {
        pluginId: 'team/zeta',
        removedPlatforms: [],
        addedPlatforms: ['claude'],
      },
    ]);
    expect(impact.affectedReferences).toEqual([]);
    expect(catalogSourceImpactRequiresConfirmation(impact)).toBe(false);
  });

  it('projects dependency effects without exposing internal paths', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const projectKey = await fs.realpath(isolation.layout.fixtureCwd);
    const inventory: CatalogSourceReferenceInventory = {
      inventorySchemaVersion: 1,
      references: [
        {
          kind: 'namespacedLifecycle',
          location: `${isolation.layout.fixtureCwd}/.agent-workflows/plugin-intents.json`,
          sourceId: 'team',
          pluginName: 'consumer',
          scope: 'project',
          projectKey,
        },
        {
          kind: 'namespacedConfig',
          location: `${isolation.layout.awHomeDir}/plugin-config/team/dependency/config.json`,
          sourceId: 'team',
          pluginName: 'dependency',
        },
      ],
      errors: [],
    };

    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      mode: 'generation',
      currentManifest: manifest([
        { name: 'dependency', contentDigest: `sha256:${'a'.repeat(64)}` },
        { name: 'consumer', contentDigest: `sha256:${'b'.repeat(64)}`, dependencies: ['dependency'] },
      ]),
      candidateManifest: manifest([
        { name: 'consumer', contentDigest: `sha256:${'c'.repeat(64)}`, dependencies: [] },
      ]),
      inventory,
    });

    expect(impact.changes).toMatchObject({
      removed: ['team/dependency'],
      dependencyChanged: ['team/consumer'],
      changed: ['team/consumer'],
    });
    expect(impact.affectedReferences).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'config', pluginId: 'team/dependency' }),
      expect.objectContaining({
        category: 'lifecycle',
        pluginId: 'team/consumer',
        projectRecord: 'current',
      }),
    ]));
    expect(JSON.stringify(impact)).not.toContain(isolation.layout.fixtureCwd);
    expect(JSON.stringify(impact)).not.toContain(isolation.layout.awHomeDir);
  });

  it('treats inventory errors as unknown impact for source removal', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      mode: 'remove',
      inventory: {
        inventorySchemaVersion: 1,
        references: [{
          kind: 'namespacedMarketplace',
          location: `${isolation.layout.awHomeDir}/marketplaces/team/config.json`,
          sourceId: 'team',
          marketplaceName: 'aw-team',
        }],
        errors: [{
          code: 'stateInventoryFailed',
          kind: 'nativeStateRead',
          location: `${isolation.layout.fixtureCwd}/secret/config.toml`,
          message: 'unreadable',
          relevance: {
            global: false,
            scope: 'project',
            projectLocationKey: `${isolation.layout.fixtureCwd}/secret`,
          },
        }],
      },
    });

    expect(impact).toMatchObject({
      inventoryComplete: false,
      affectedReferences: [{ category: 'marketplace', sourceId: 'team' }],
      errors: [{ code: 'stateInventoryFailed', kind: 'nativeStateRead' }],
    });
    expect(JSON.stringify(impact)).not.toContain('secret');
    expect(JSON.stringify(impact)).not.toContain(isolation.layout.fixtureCwd);
  });

  it('projects user config profiles as one source reference and ignores historical project config', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const envelope = {
      schemaVersion: 6,
      sourceId: 'team',
      pluginName: 'demo',
      binding: { kind: 'source', sourceIdentity: `sha256:${'1'.repeat(64)}` },
      common: { token: 'private-common-token' },
      platforms: { codex: { token: 'private-codex-token' } },
    };
    const historicalProjectPath = `${isolation.layout.fixtureCwd}/.agent-workflows/plugin-config/team/demo/config.json`;
    const historicalProjectBytes = JSON.stringify({
      schemaVersion: 5,
      sourceId: 'team',
      pluginName: 'demo',
      binding: { kind: 'catalog', logicalIdentity: 'catalog.example/team' },
      values: { token: 'historical-project-token' },
    });
    await Promise.all([
      fs.outputJson(
        `${isolation.layout.awHomeDir}/plugin-config/team/demo/config.json`,
        envelope,
      ),
      fs.outputFile(historicalProjectPath, historicalProjectBytes),
    ]);

    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      mode: 'remove',
    });

    expect(impact.affectedReferences.filter((reference) =>
      reference.category === 'config' && reference.pluginId === 'team/demo')).toEqual([
      expect.objectContaining({ scope: 'user' }),
    ]);
    expect(impact.inventoryComplete).toBe(true);
    expect(impact.errors).toEqual([]);
    expect(catalogSourceImpactRequiresConfirmation(impact)).toBe(true);
    expect(await fs.readFile(historicalProjectPath, 'utf8')).toBe(historicalProjectBytes);
    const projection = JSON.stringify(impact);
    expect(projection).not.toContain(isolation.layout.awHomeDir);
    expect(projection).not.toContain(isolation.layout.fixtureCwd);
    expect(projection).not.toContain('private-common-token');
    expect(projection).not.toContain('private-codex-token');
    expect(projection).not.toContain('historical-project-token');
  });

  it('treats an unavailable Active manifest as unknown without known references', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await withCatalogGenerationStateTransaction({
      env: isolation.env,
      action: async () => ({
        state: {
          schemaVersion: 1,
          sources: {
            team: {
              active: {
                sourceConfigFingerprint: `sha256:${'1'.repeat(64)}`,
                sourceIdentity: `sha256:${'2'.repeat(64)}`,
                requestedRef: 'refs/heads/main',
                resolvedCommit: '3'.repeat(40),
                logicalIdentity: 'missing-workspace',
                manifestDigest: `sha256:${'4'.repeat(64)}`,
                snapshotDigest: `sha256:${'5'.repeat(64)}`,
                activatedAt: '2026-01-01T00:00:00.000Z',
              },
              lastSync: {
                syncedAt: '2026-01-01T00:00:00.000Z',
                mode: 'sync',
                state: 'succeeded',
                resolvedCommit: '3'.repeat(40),
              },
            },
          },
        },
        result: undefined,
      }),
    });

    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      mode: 'generation',
      candidateManifest: manifest([]),
      inventory: { inventorySchemaVersion: 1, references: [], errors: [] },
    });

    expect(impact).toMatchObject({
      inventoryComplete: false,
      references: [],
      affectedReferences: [],
      errors: [{ code: 'catalogManifestUnavailable', kind: 'currentManifestRead' }],
    });
  });

  it('projects only legacy and canonical aw evidence for a primary source change', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      mode: 'none',
      primaryChange: { fromSourceId: 'official', toSourceId: 'team' },
      inventory: {
        inventorySchemaVersion: 1,
        references: [
          { kind: 'legacyOwner', location: 'legacy-owner', pluginName: 'owned', platform: 'codex', scope: 'user' },
          { kind: 'legacyConfig', location: 'legacy-config', pluginName: 'configured', scope: 'user' },
          { kind: 'legacyMarketplace', location: 'legacy-marketplace', marketplaceName: 'aw' },
          { kind: 'namespacedMarketplace', location: 'from-registration', sourceId: 'official', marketplaceName: 'aw' },
          { kind: 'namespacedMarketplace', location: 'from-consumer', sourceId: 'official', marketplaceName: 'aw', pluginName: 'demo', platform: 'codex', scope: 'user' },
          { kind: 'namespacedMarketplace', location: 'to-installed', sourceId: 'team', marketplaceName: 'aw', pluginName: 'demo', platform: 'claude', scope: 'project' },
          { kind: 'namespacedMarketplace', location: 'namespaced-other', sourceId: 'team', marketplaceName: 'aw-team', pluginName: 'demo', platform: 'codex', scope: 'user' },
          { kind: 'namespacedLifecycle', location: 'lifecycle', sourceId: 'team', pluginName: 'demo', platform: 'codex', scope: 'user' },
        ],
        errors: [
          { code: 'stateInventoryFailed', kind: 'fromUnknown', location: 'from', message: 'unreadable', relevance: { global: false, sourceId: 'official' } },
          { code: 'stateInventoryFailed', kind: 'unrelatedUnknown', location: 'other', message: 'unreadable', relevance: { global: false, sourceId: 'other' } },
        ],
      },
    });

    expect(impact).toMatchObject({
      impactSchemaVersion: 3,
      primaryChange: { fromSourceId: 'official', toSourceId: 'team' },
      inventoryComplete: false,
      errors: [{ kind: 'fromUnknown' }],
    });
    expect(impact.affectedReferences).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'installation', sourceId: 'official', pluginId: 'official/owned' }),
      expect.objectContaining({ category: 'config', sourceId: 'official', pluginId: 'official/configured' }),
      expect.objectContaining({ category: 'marketplace', sourceId: 'official', marketplaceName: 'aw' }),
      expect.objectContaining({ category: 'installation', sourceId: 'official', pluginId: 'official/demo', platform: 'codex' }),
      expect.objectContaining({ category: 'installation', sourceId: 'team', pluginId: 'team/demo', platform: 'claude' }),
    ]));
    expect(impact.affectedReferences).toHaveLength(5);
    expect(impact.affectedReferences).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'lifecycle' }),
      expect.objectContaining({ marketplaceName: 'aw-team' }),
    ]));
  });

  it('ignores fragment entry key order but binds the renderer timeout', async () => {
    const { layout: { fixtureCwd: pluginRoot } } = getCurrentSourceTestIsolation();
    await fs.outputFile(path.join(pluginRoot, 'render.mjs'), 'export {};');
    const entry = { runner: 'node', path: './render.mjs', timeoutMs: 1000 } as const;
    const initial = await computeFragmentScriptClosureDigest({ pluginRoot, entry });
    expect(await computeFragmentScriptClosureDigest({ pluginRoot,
      entry: { timeoutMs: 1000, path: entry.path, runner: 'node' } })).toBe(initial);
    expect(await computeFragmentScriptClosureDigest({ pluginRoot, entry: { ...entry, timeoutMs: 2000 } })).not.toBe(initial);
  });

  it('excludes model routing policy but includes imported rendering helpers in the shipped fragment graph', async () => {
    const { layout } = getCurrentSourceTestIsolation();
    const staged = fileURLToPath(new URL('../../plugins-dist/', import.meta.url));
    const name = 'agent-subagent';
    const root = path.join(layout.fixtureCwd, 'plugins', name);
    await fs.copy(path.join(staged, 'plugins', name), root);
    const catalog: CatalogManifestV7 = await fs.readJson(path.join(staged, 'catalog-manifest.json'));
    const graph = () => readCatalogFragmentGraphSnapshot(layout.fixtureCwd, {
      ...catalog, entries: catalog.entries.filter((entry) => entry.name === name),
    });
    const initial = (await graph())[name]!.fragmentScriptDigest;
    expect(initial).toBeDefined();
    await fs.appendFile(path.join(root, 'commands/scripts/introspection/model-policy.mjs'), '\n// routing edit\n');
    expect((await graph())[name]!.fragmentScriptDigest).toBe(initial);
    await fs.appendFile(path.join(root, 'scripts/lib/candidate-pool-render.mjs'), '\n// renderer edit\n');
    expect((await graph())[name]!.fragmentScriptDigest).not.toBe(initial);
  });

  it('ignores JSON key order changes in fragmentProviders when computing generation impact', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const digestA = `sha256:${'a'.repeat(64)}`;
    const digestB = `sha256:${'b'.repeat(64)}`;
    const digestC = `sha256:${'d'.repeat(64)}`;
    const scriptDigest = `sha256:${'c'.repeat(64)}`;
    const consumerEntry = {
      name: 'consumer',
      contentDigest: digestC,
      dependencies: ['provider'],
      capabilities: ['aw.artifact-fragments.v1'],
    };
    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      mode: 'generation',
      currentManifest: manifest([
        { name: 'provider', contentDigest: digestA, capabilities: ['aw.artifact-fragments.v1'] },
        consumerEntry,
      ]),
      candidateManifest: manifest([
        { name: 'provider', contentDigest: digestB, capabilities: ['aw.artifact-fragments.v1'] },
        consumerEntry,
      ]),
      currentFragmentSnapshot: {
        provider: {
          fragmentProviders: { body: { providerConfigKeys: [] }, caption: { providerConfigKeys: [] } },
          fragmentScriptDigest: scriptDigest,
          fragmentBindings: [],
        },
        consumer: {
          fragmentBindings: [{ id: 'slot', plugin: 'provider', provider: 'body' }],
        },
      },
      candidateFragmentSnapshot: {
        provider: {
          fragmentProviders: { caption: { providerConfigKeys: [] }, body: { providerConfigKeys: [] } },
          fragmentScriptDigest: scriptDigest,
          fragmentBindings: [],
        },
        consumer: {
          fragmentBindings: [{ id: 'slot', plugin: 'provider', provider: 'body' }],
        },
      },
      inventory: {
        inventorySchemaVersion: 1,
        references: [{
          kind: 'namespacedLifecycle',
          location: 'lifecycle',
          sourceId: 'team',
          pluginName: 'consumer',
          platform: 'codex',
          scope: 'user',
        }],
        errors: [],
      },
    });
    expect(impact.inventoryComplete).toBe(true);
    expect(impact.affectedReferences).toEqual([]);
  });
});
