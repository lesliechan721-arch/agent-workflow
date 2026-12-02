import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { CatalogPreparationReadScope } from '../../src/utils/catalog-operation-context.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { withResolvedCatalogPlugin } from '../../src/utils/multi-source-catalog.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

describe('Catalog manifest read window', () => {
  it('shares successful manifest evidence without sharing caller mutations or retaining old bytes after invalidation', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const root = path.join(layout.fixtureCwd, 'manifest-scope');
    await createCatalogSnapshotFixture(root);
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] },
      expectedDigest: digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const catalogReadScope = new CatalogPreparationReadScope({ env });
    const operationContext = await catalogReadScope.resolve({ sourceIds: ['team'] }, true);
    const source = operationContext.catalog.sources[0]!.resolution!;
    // The complete check already consumed and validated the manifest.
    await CatalogPreparationReadScope.validateEntries(catalogReadScope, source);
    const options = { selector: 'team/demo', cliVersion: '1.0.0', env, operationContext, catalogReadScope };
    const consumer = async () => withResolvedCatalogPlugin({
      ...options,
      consume: async ({ plugin }) => {
        const description = plugin.manifest.description;
        plugin.manifest.description = 'caller-local change';
        return description;
      },
    });
    const file = path.join(source.rootDir, 'plugins/demo/.agents-plugin/plugin.json');
    const previous = await fs.readFile(file);
    try {
      await fs.writeFile(file, 'not JSON');
      expect(await consumer()).toBe('demo plugin');
      expect(await consumer()).toBe('demo plugin');
      // A separately opened window (or a source resolution with no binding)
      // must never consume the first window's manifest evidence.
      await expect(withResolvedCatalogPlugin({
        ...options, catalogReadScope: new CatalogPreparationReadScope({ env }),
        consume: async ({ plugin }) => plugin.manifest.description,
      })).rejects.toThrow();
      catalogReadScope.invalidateBundleReads();
      await expect(consumer()).rejects.toThrow();
      await fs.writeFile(file, previous);
      expect(await consumer()).toBe('demo plugin');
      // A valid manifest is not sufficient after an opaque script changed
      // another bundle byte: complete selected-entry verification must rehash.
      const payload = path.join(source.rootDir, 'plugins/demo/README.md');
      const payloadBytes = await fs.readFile(payload);
      try {
        await CatalogPreparationReadScope.validateEntries(catalogReadScope, source);
        await fs.appendFile(payload, '\nchanged outside preparation\n');
        catalogReadScope.invalidateBundleReads();
        await expect(CatalogPreparationReadScope.validateEntries(catalogReadScope, source)).rejects.toThrow();
      } finally { await fs.writeFile(payload, payloadBytes); }
      await expect(CatalogPreparationReadScope.validateEntries(catalogReadScope, source)).resolves.toBeUndefined();
    } finally {
      await fs.writeFile(file, previous);
    }
  });
});
