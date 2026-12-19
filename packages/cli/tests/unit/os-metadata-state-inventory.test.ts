import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import {
  inventoryCatalogSourceReferences,
  inventoryLegacyConfigReferences,
} from '../../src/utils/catalog-source-references.js';
import {
  listNamespacedPluginConfigStoreIdentities,
  listNamespacedPluginConfigStores,
  listPluginConfigStorePluginNames,
} from '../../src/utils/plugin-config.js';
import { getManagedPlatformRoot } from '../../src/platforms/layout.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { catalogStorePrune, catalogStoreStatus } from '../../src/commands/catalog-store.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const OS_METADATA_FILES = [
  '.DS_Store',
  '._config.json',
  'Thumbs.db',
  'desktop.ini',
  '.directory',
  ...(process.platform === 'win32' ? [] : ['Icon\r']),
];

describe('cross-OS metadata files in CLI state inventory, plugin-config, marketplaces, and catalog-store', () => {
  it('ignores OS metadata regular files in plugin-config/ and plugin-config/<source>/ while rejecting symlinks and directories with those names', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const awHome = isolation.env.AW_HOME!;
    const cwd = isolation.layout.fixtureCwd;
    const configRoot = path.join(awHome, 'plugin-config');
    const sourceRoot = path.join(configRoot, 'official');

    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(configRoot, name), 'os metadata\n');
      await fs.outputFile(path.join(sourceRoot, name), 'os metadata\n');
    }

    const legacy = await inventoryLegacyConfigReferences({ cwd, env: isolation.env, scope: 'user' });
    expect(legacy.errors).toEqual([]);

    const full = await inventoryCatalogSourceReferences({ cwd, env: isolation.env, scope: 'user', platforms: 'all' });
    expect(full.errors).toEqual([]);

    await expect(listNamespacedPluginConfigStores({ cwd, env: isolation.env, scope: 'user' })).resolves.toEqual([]);
    await expect(listNamespacedPluginConfigStoreIdentities({ cwd, env: isolation.env, scope: 'user' })).resolves.toEqual([]);
    await expect(listPluginConfigStorePluginNames({ cwd, env: isolation.env, scope: 'user' })).resolves.toEqual([]);

    // A symlink named .DS_Store MUST still trigger validation errors.
    await fs.rm(path.join(configRoot, '.DS_Store'));
    await fs.symlink(sourceRoot, path.join(configRoot, '.DS_Store'), process.platform === 'win32' ? 'junction' : 'dir');
    const withSymlink = await inventoryCatalogSourceReferences({ cwd, env: isolation.env, scope: 'user', platforms: 'all' });
    expect(withSymlink.errors).toContainEqual(expect.objectContaining({ kind: 'configNamespaceValidation' }));
    await expect(listNamespacedPluginConfigStores({ cwd, env: isolation.env, scope: 'user' }))
      .rejects.toThrow(/symbolic link/u);
  });

  it('ignores OS metadata regular files in marketplaces/ and platforms/codex/<id>/marketplaces/ while still rejecting symlinks', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const awHome = isolation.env.AW_HOME!;
    const cwd = isolation.layout.fixtureCwd;
    const codexHome = isolation.env.AW_CODEX_HOME!;
    const managedCodexMarketplaces = path.join(
      getManagedPlatformRoot(awHome, 'codex', 'codex-marketplace', codexHome),
      'marketplaces',
    );
    const legacyMarketplaces = path.join(awHome, 'marketplaces');

    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(legacyMarketplaces, name), 'os metadata\n');
      await fs.outputFile(path.join(managedCodexMarketplaces, name), 'os metadata\n');
    }

    const inventory = await inventoryCatalogSourceReferences({ cwd, env: isolation.env, scope: 'user', platforms: 'all' });
    expect(inventory.errors).toEqual([]);

    // A symlink named Thumbs.db MUST still fail marketplaceRootValidation.
    const symlinkTarget = path.join(awHome, 'external-dir');
    await fs.ensureDir(symlinkTarget);
    await fs.rm(path.join(managedCodexMarketplaces, 'Thumbs.db'));
    await fs.symlink(
      symlinkTarget,
      path.join(managedCodexMarketplaces, 'Thumbs.db'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const withSymlink = await inventoryCatalogSourceReferences({ cwd, env: isolation.env, scope: 'user', platforms: 'all' });
    expect(withSymlink.errors).toContainEqual(expect.objectContaining({
      kind: 'marketplaceRootValidation',
      relevance: { global: false, platform: 'codex', sourceId: 'Thumbs.db' },
    }));
  });

  it('ignores outer OS metadata regular files in catalog-store without reporting foreign entries or deleting them during prune, while flagging symlinks as foreign', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const awHome = isolation.env.AW_HOME!;
    const storeRoot = path.join(awHome, 'catalog-store');
    const identityDir = path.join(storeRoot, 'a'.repeat(64));
    await fs.ensureDir(identityDir);
    for (const name of ['.DS_Store', 'Thumbs.db', 'desktop.ini', '._entry', '.directory']) {
      await fs.outputFile(path.join(storeRoot, name), 'os metadata\n');
      await fs.outputFile(path.join(identityDir, name), 'os metadata\n');
    }

    const status = await catalogStoreStatus({ env: isolation.env });
    expect(status.entries).toEqual([]);
    expect(status.errors).toEqual([]);

    // Add a real expired staging residue so prune executes a real deletion (dryRun: false)
    // while leaving outer OS metadata files untouched.
    const expiredStaging = path.join(identityDir, '.staging-00000000-0000-4000-8000-000000000000.tmp');
    await fs.outputFile(path.join(expiredStaging, 'partial.txt'), 'stale\n');
    const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(path.join(expiredStaging, 'partial.txt'), oldDate, oldDate);
    await fs.utimes(expiredStaging, oldDate, oldDate);

    const pruned = await catalogStorePrune({ env: isolation.env, yes: true, dryRun: false });
    expect(pruned.dryRun).toBe(false);
    expect(pruned.deleted).toHaveLength(1);
    expect(pruned.errors).toEqual([]);
    await expect(fs.pathExists(expiredStaging)).resolves.toBe(false);
    // Ignored OS metadata files outside owned entries are never deleted.
    await expect(fs.pathExists(path.join(storeRoot, '.DS_Store'))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(identityDir, 'Thumbs.db'))).resolves.toBe(true);

    // Symlink named .DS_Store at store root is still surfaced as foreign and retained.
    await fs.rm(path.join(storeRoot, '.DS_Store'));
    await fs.symlink(identityDir, path.join(storeRoot, '.DS_Store'), process.platform === 'win32' ? 'junction' : 'dir');
    const withSymlink = await catalogStoreStatus({ env: isolation.env });
    expect(withSymlink.entries).toContainEqual(expect.objectContaining({
      category: 'foreign',
      reason: 'unsafeSymlink',
      status: 'error',
    }));
  });

  it('scopes nativePackageRead errors on directory-platform roots while keeping shared-user-package errors visible across scopes', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const opencodePlugins = path.join(resolvePlatformConfigRoot('opencode', { cwd, env: isolation.env }), 'plugins');
    await fs.outputFile(opencodePlugins, 'not a directory\n');
    const codexSharedPlugins = path.join(
      getManagedPlatformRoot(isolation.env.AW_HOME!, 'codex', 'codex-marketplace', isolation.env.AW_CODEX_HOME!),
      'marketplaces',
      'team',
      'plugins',
    );
    await fs.outputFile(codexSharedPlugins, 'not a directory\n');

    const inventory = await inventoryCatalogSourceReferences({ cwd, env: isolation.env, scope: 'project', platforms: 'all' });
    expect(inventory.errors).toContainEqual(expect.objectContaining({
      kind: 'nativePackageRead',
      relevance: { global: false, platform: 'opencode', scope: 'user' },
    }));
    expect(inventory.errors).toContainEqual(expect.objectContaining({
      kind: 'nativePackageRead',
      relevance: { global: false, platform: 'codex', sourceId: 'team' },
    }));
  });
});
