import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import { runPublicPluginList, runPublicPluginShow } from '../../src/commands/public-plugin-query.js';
import {
  calculateCatalogEntryArtifactDigest,
  calculateCatalogEntryContentDigest,
  calculateCatalogEntryManifestDigest,
} from '../../src/utils/catalog-digests.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { readCatalogGenerationState } from '../../src/utils/catalog-generation-state.js';
import { writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { expectNoPathLeak } from '../helpers/no-path-leak.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

// Test Value Gate: public inspection must distinguish declared static inputs from an unknown dynamic set without executing author code.
describe('public plugin component query', () => {
  it.each([undefined, 'zh-CN'])('lists configuration availability without rendering (locale %s)', async locale => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(layout.fixtureCwd, 'list-source');
    const marker = path.join(layout.fixtureCwd, 'renderer-ran');
    await fs.outputFile(path.join(sourceRoot, 'plugins/demo/render.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`);
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'demo', configureManifest(manifest) {
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' } } };
        manifest.artifacts = { configKeys: ['mode'], scopes: ['user'] };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      } },
      { name: 'plain' },
    ]);
    const snapshot = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] }, expectedDigest: snapshot.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const result = await runPublicPluginList({ cwd: layout.fixtureCwd, env, locale });
    expect(await fs.pathExists(marker)).toBe(false);
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({ items: [
      { pluginId: 'team/demo', configurable: true },
      { pluginId: 'team/plain', configurable: false },
    ] });
  });

  it.each([undefined, 'zh-CN'])('lists unsupported future entries without parsing their bundle and omits configurable and i18n (locale %s)', async locale => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(layout.fixtureCwd, 'list-future-source');
    const futureI18nRoot = path.join(sourceRoot, 'plugins', 'future-i18n');
    await fs.outputJson(path.join(futureI18nRoot, '.agents-plugin', 'i18n', 'zh-CN.json'), {
      schemaVersion: 1,
      plugin: { displayName: '未来译名', shortDescription: '未来描述' },
    }, { spaces: 2 });
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'demo', configureManifest(manifest) {
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' } } };
      } },
      { name: 'future', requiredCapabilities: ['aw.future-feature.v99'] },
      { name: 'future-i18n', requiredCapabilities: ['aw.future-feature.v99'], configureManifest(manifest) {
        manifest.interface = { displayName: 'Future Original', shortDescription: 'Original desc' };
        manifest.i18n = { defaultLocale: 'en', locales: ['zh-CN'] };
      } },
    ]);
    const futureRoot = path.join(sourceRoot, 'plugins', 'future');
    const futureManifestPath = path.join(futureRoot, '.agents-plugin', 'plugin.json');
    const futureManifest = await fs.readJson(futureManifestPath);
    futureManifest.schemaVersion = 99;
    await fs.writeJson(futureManifestPath, futureManifest, { spaces: 2 });
    const catalogManifestPath = path.join(sourceRoot, 'catalog-manifest.json');
    const catalogManifest = await fs.readJson(catalogManifestPath);
    const futureEntry = catalogManifest.entries.find((item: { name: string }) => item.name === 'future');
    futureEntry.artifactDigest = await calculateCatalogEntryArtifactDigest(futureRoot);
    futureEntry.manifestDigest = calculateCatalogEntryManifestDigest(futureManifest);
    futureEntry.contentDigest = await calculateCatalogEntryContentDigest(futureRoot);
    await fs.writeJson(catalogManifestPath, catalogManifest, { spaces: 2 });

    const snapshot = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] }, expectedDigest: snapshot.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });

    const result = await runPublicPluginList({ cwd: layout.fixtureCwd, env, locale });
    expect(result.status).toBe('success');
    const items = (result.data as { items: Array<Record<string, unknown>> }).items;
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/demo', configurable: true }),
      expect.objectContaining({ pluginId: 'team/future' }),
      expect.objectContaining({ pluginId: 'team/future-i18n', interface: { displayName: 'Future Original', shortDescription: 'Original desc' } }),
    ]));
    for (const id of ['team/future', 'team/future-i18n']) {
      const entry = items.find((item) => item.pluginId === id)!;
      expect('configurable' in entry).toBe(false);
      expect('i18n' in entry).toBe(false);
      expect('displayName' in entry).toBe(false);
    }
  });

  it('shows five static declaration kinds and leaves dynamic names and counts unprepared', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(layout.fixtureCwd, 'query-source');
    const pluginRoot = path.join(sourceRoot, 'plugins/demo');
    const marker = path.join(layout.fixtureCwd, 'renderer-ran');
    await fs.outputFile(path.join(pluginRoot, 'render.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); throw new Error('inspection cannot render');`);
    await fs.outputJson(path.join(pluginRoot, 'mcp.json'), { mcpServers: { service: { type: 'stdio', command: 'node', args: ['--version'] } } });
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'Public query fixture\n', (manifest) => {
      manifest.platforms = ['codex'];
      manifest.mcpServers = './mcp.json';
      manifest.artifacts = { configKeys: ['mode'], scopes: ['user'] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'safe' }, token: { type: 'string', sensitive: true } } };
      manifest.extensions = {
        agents: [{ name: 'review', description: 'Review', prompt: 'Review the change.' }],
        instructions: [{ name: 'rules', title: 'Rules', content: 'Keep the files.', coverage: ['main'] }],
        hooks: [{ id: 'notice', event: 'before_tool', feedback: 'notify', command: 'echo ready' }],
      };
    });
    const snapshot = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] }, expectedDigest: snapshot.digest, env });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const active = (await readCatalogGenerationState(env)).sources.team!.active!;
    await writePluginConfigStore({ sourceId: 'team', sourceIdentity: active.sourceIdentity, pluginName: 'demo',
      scope: 'user', cwd: layout.fixtureCwd, env, values: { token: 'private-token-value' } });
    const result = await runPublicPluginShow('team/demo', { cwd: layout.fixtureCwd, env });
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({
      components: { skill: { staticDeclared: false }, mcp: { staticDeclared: true }, agent: { staticDeclarations: 1 },
        hook: { staticDeclarations: 1, nativeDeclarations: {} }, instruction: { staticDeclarations: 1 } },
      dynamicComponents: { declared: true, state: 'unprepared', kinds: null, names: null, count: null, configKeys: ['mode'], scopes: ['user'] },
    });
    expect(await fs.pathExists(marker)).toBe(false);
    for (const removed of ['slashCommands', 'apps', 'artifacts']) expect(Object.keys((result.data as { components: object }).components)).not.toContain(removed);
    expectNoPathLeak(result, env.AW_HOME!);
    expect(JSON.stringify(result)).not.toContain('private-token-value');
  });
});
