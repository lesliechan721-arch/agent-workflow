import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import { syncCatalogSourceCommand } from '../../src/commands/catalog-generation.js';
import { catalogStoreStatus } from '../../src/commands/catalog-store.js';
import { validateBundleLayout } from '../../src/utils/bundle-layout.js';
import { readCatalogStoreEntry, resolveCatalogStoreLocation } from '../../src/utils/catalog-generation-store.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import {
  validatePortableSkillDirectoriesRoot,
  validatePortableSkillDirectory,
} from '../../src/utils/dynamic-skill-tree.js';
import { calculateManagedCommandResourceDigest } from '../../src/utils/managed-command-closure.js';
import {
  copyManagedCommandDirectory,
  listManagedCommands,
  validateManagedCommandResource,
} from '../../src/utils/managed-command-store.js';
import { readPackageContentDigest } from '../../src/utils/package-content.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import {
  observePortableSkill,
  portableOwnedTreeDigest,
  publishPortableSkill,
  removePortableSkill,
  scanPortableSkills,
  type PortableOwnerIdentity,
} from '../../src/portable/writer.js';
import { portableJsonDigest } from '../../src/portable/historical-materialization.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const OS_METADATA_FILES = [
  '.DS_Store',
  '._SKILL.md',
  'Thumbs.db',
  'desktop.ini',
  '.directory',
  ...(process.platform === 'win32' ? [] : ['Icon\r']),
];

describe('cross-OS metadata files in digests, snapshots, portable skills, and managed commands', () => {
  it('excludes cross-OS regular metadata files from readPackageContentDigest while preserving empty-dir checks and symlink rejection', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const root = await fs.mkdtemp(path.join(isolation.layout.fixtureCwd, 'pkg-digest-'));
    await fs.outputFile(path.join(root, 'SKILL.md'), '---\nname: alpha\ndescription: test\n---\n');
    await fs.outputFile(path.join(root, 'references', 'guide.md'), '# Guide\n');

    const cleanDigest = await readPackageContentDigest(root, SKILL_OWNER_MARKER, false);
    const cleanWithDirsDigest = await readPackageContentDigest(root, SKILL_OWNER_MARKER, true);
    expect(cleanDigest).toBeDefined();
    expect(cleanWithDirsDigest).toBe(cleanDigest);

    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(root, name), 'os metadata\n');
      await fs.outputFile(path.join(root, 'references', name), 'os metadata\n');
    }

    await expect(readPackageContentDigest(root, SKILL_OWNER_MARKER, false)).resolves.toBe(cleanDigest);
    await expect(readPackageContentDigest(root, SKILL_OWNER_MARKER, true)).resolves.toBe(cleanWithDirsDigest);

    // Under verifyDirectories=true, a directory containing only OS metadata files is still logically empty and rejected.
    await fs.outputFile(path.join(root, 'empty-dir', '.DS_Store'), 'os metadata\n');
    await expect(readPackageContentDigest(root, SKILL_OWNER_MARKER, true)).rejects.toThrow('platformContentInvalid');
    await fs.remove(path.join(root, 'empty-dir'));

    await fs.rm(path.join(root, '.DS_Store'));
    await fs.symlink(path.join(root, 'SKILL.md'), path.join(root, '.DS_Store'));
    await expect(readPackageContentDigest(root, SKILL_OWNER_MARKER, false)).rejects.toThrow('platformContentInvalid');
  });

  it('ignores OS metadata in portable skills root/trees, strips them on publish, and rejects symlinks', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const root = await fs.mkdtemp(path.join(isolation.layout.fixtureCwd, 'portable-os-meta-'));
    const sourceSkillsRoot = path.join(root, 'source-skills');
    const sourceSkill = path.join(sourceSkillsRoot, 'alpha');
    const destinationRoot = path.join(root, 'dest-skills');

    await fs.outputFile(path.join(sourceSkill, 'SKILL.md'), '---\nname: alpha\ndescription: Demo skill\n---\nHello.\n');
    await fs.outputFile(path.join(sourceSkill, 'README.md'), '# Alpha\n');
    await fs.outputFile(path.join(sourceSkill, 'references', 'guide.md'), '# Guide\n');

    const cleanTree = await validatePortableSkillDirectory(sourceSkill, 'alpha');
    const cleanDigest = await portableOwnedTreeDigest(sourceSkill);

    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(sourceSkillsRoot, name), 'os metadata\n');
      await fs.outputFile(path.join(sourceSkill, name), 'os metadata\n');
      await fs.outputFile(path.join(sourceSkill, 'references', name), 'os metadata\n');
    }

    const validatedCollection = await validatePortableSkillDirectoriesRoot(sourceSkillsRoot);
    expect(validatedCollection.map((entry) => entry.skillKey)).toEqual(['alpha']);
    const pollutedTree = await validatePortableSkillDirectory(sourceSkill, 'alpha');
    expect(Object.keys(pollutedTree.files).sort()).toEqual(Object.keys(cleanTree.files).sort());
    await expect(portableOwnedTreeDigest(sourceSkill)).resolves.toBe(cleanDigest);

    const identity: PortableOwnerIdentity = {
      pluginId: 'team/demo',
      logicalIdentity: 'test-catalog',
      platform: 'generic',
      scope: 'project',
      skill: 'alpha',
    };
    const configDigest = portableJsonDigest('generic-config');
    const observed = await observePortableSkill({
      destinationRoot,
      skill: 'alpha',
      identity,
      expectedDigest: cleanDigest,
      configDigest,
    });
    await publishPortableSkill({
      sourceDir: sourceSkill,
      destinationRoot,
      identity,
      configDigest,
      expectedDigest: cleanDigest,
      observed,
    });

    // Delivery parity: copied destination must not contain any OS metadata files.
    const installedSkill = path.join(destinationRoot, 'alpha');
    for (const name of OS_METADATA_FILES) {
      await expect(fs.pathExists(path.join(installedSkill, name))).resolves.toBe(false);
      await expect(fs.pathExists(path.join(installedSkill, 'references', name))).resolves.toBe(false);
    }

    // Dropping OS metadata files into destination afterward keeps observation satisfied.
    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(destinationRoot, name), 'os metadata\n');
      await fs.outputFile(path.join(installedSkill, name), 'os metadata\n');
    }
    const postPollutedObservation = await observePortableSkill({
      destinationRoot,
      skill: 'alpha',
      identity,
      expectedDigest: cleanDigest,
      configDigest,
    });
    expect(postPollutedObservation).toMatchObject({ ownership: 'aw', observation: 'satisfied' });
    const scan = await scanPortableSkills({ destinationRoot, platform: 'generic', scope: 'project' });
    expect(scan.complete).toBe(true);
    expect(scan.targets).toHaveLength(1);
    expect(scan.targets[0]).toMatchObject({ skill: 'alpha', ownership: 'aw', observation: 'satisfied' });

    // Pre-delete physical safety: adding a new OS metadata file AFTER observation must block removePortableSkill.
    const unreviewedPath = path.join(installedSkill, 'references', 'desktop.ini');
    await fs.outputFile(unreviewedPath, '[.ShellClassInfo]\n');
    await expect(removePortableSkill({
      destinationRoot,
      identity,
      observed: postPollutedObservation,
    })).rejects.toThrow('operationReviewStale');
    await expect(fs.pathExists(unreviewedPath)).resolves.toBe(true);

    // Re-observing the updated physical state authorizes removal cleanly.
    const refreshedObservation = await observePortableSkill({
      destinationRoot,
      skill: 'alpha',
      identity,
      expectedDigest: cleanDigest,
      configDigest,
    });
    expect(refreshedObservation).toMatchObject({ ownership: 'aw', observation: 'satisfied' });
    await expect(removePortableSkill({
      destinationRoot,
      identity,
      observed: refreshedObservation,
    })).resolves.toBeUndefined();
    await expect(fs.pathExists(installedSkill)).resolves.toBe(false);

    // Symlink named .DS_Store in skills root or inside skill dir must still fail.
    await fs.rm(path.join(sourceSkillsRoot, '.DS_Store'));
    await fs.symlink(sourceSkill, path.join(sourceSkillsRoot, '.DS_Store'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(validatePortableSkillDirectoriesRoot(sourceSkillsRoot)).rejects.toThrow();

    await fs.rm(path.join(sourceSkill, '.DS_Store'));
    await fs.symlink(path.join(sourceSkill, 'SKILL.md'), path.join(sourceSkill, '.DS_Store'));
    await expect(validatePortableSkillDirectory(sourceSkill, 'alpha')).rejects.toThrow();
  });

  it('validates and stages catalog snapshots cleanly with cross-OS metadata files while rejecting symlinks', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceSnapshot = path.join(isolation.layout.fixtureCwd, 'snapshot-os-meta-source');
    await createCatalogSnapshotFixture(sourceSnapshot, 'demo', [], 'initial\n');

    // Pollute the source snapshot before syncing into catalog-store.
    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(sourceSnapshot, name), 'os metadata\n');
      await fs.outputFile(path.join(sourceSnapshot, 'plugins', 'demo', name), 'os metadata\n');
    }

    await expect(validateBundleLayout(sourceSnapshot)).resolves.toBeUndefined();

    const current = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: sourceSnapshot }] },
      expectedDigest: current.digest,
      env: isolation.env,
    });
    const synced = await syncCatalogSourceCommand({
      sourceId: 'local',
      cliVersion: '0.1.0',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
    });
    expect(synced.active).toBeDefined();

    const location = resolveCatalogStoreLocation({
      logicalIdentity: synced.active!.logicalIdentity,
      snapshotDigest: synced.active!.snapshotDigest,
      env: isolation.env,
    });

    // Staged snapshot directory should have stripped OS metadata files during copy.
    for (const name of OS_METADATA_FILES) {
      await expect(fs.pathExists(path.join(location.snapshotRoot, name))).resolves.toBe(false);
      await expect(fs.pathExists(path.join(location.snapshotRoot, 'plugins', 'demo', name))).resolves.toBe(false);
    }

    // Dropping OS metadata files directly into the stored snapshot must keep validation and store status healthy.
    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(location.snapshotRoot, name), 'os metadata\n');
      await fs.outputFile(path.join(location.snapshotRoot, 'plugins', 'demo', name), 'os metadata\n');
    }
    const verified = await readCatalogStoreEntry({
      env: isolation.env,
      logicalIdentity: synced.active!.logicalIdentity,
      snapshotDigest: synced.active!.snapshotDigest,
    });
    expect(verified.metadata.snapshotDigest).toBe(synced.active!.snapshotDigest);
    const status = await catalogStoreStatus({ env: isolation.env });
    expect(status.ok).toBe(true);
    expect(status.errors).toEqual([]);

    // Dropping a symlink named .DS_Store into the stored snapshot MUST fail validation.
    await fs.rm(path.join(location.snapshotRoot, 'plugins', 'demo', '.DS_Store'));
    await fs.symlink(
      path.join(location.snapshotRoot, 'catalog-manifest.json'),
      path.join(location.snapshotRoot, 'plugins', 'demo', '.DS_Store'),
    );
    await expect(readCatalogStoreEntry({
      env: isolation.env,
      logicalIdentity: synced.active!.logicalIdentity,
      snapshotDigest: synced.active!.snapshotDigest,
    })).rejects.toThrow();
  });

  it('ignores OS metadata in managed command validation, copy, digest, and directory listing while rejecting symlinks', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const root = await fs.mkdtemp(path.join(isolation.layout.fixtureCwd, 'managed-cmd-os-meta-'));
    const sourceDir = path.join(root, 'cmd-source');
    const copyDir = path.join(root, 'cmd-copy');
    await fs.outputFile(path.join(sourceDir, 'index.mjs'), 'console.log("ok");\n');

    const cleanDigest = await calculateManagedCommandResourceDigest(sourceDir);

    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(sourceDir, name), 'os metadata\n');
    }

    await expect(validateManagedCommandResource(sourceDir)).resolves.toBeUndefined();
    await expect(calculateManagedCommandResourceDigest(sourceDir)).resolves.toBe(cleanDigest);

    await copyManagedCommandDirectory(sourceDir, copyDir, isolation.env);
    for (const name of OS_METADATA_FILES) {
      await expect(fs.pathExists(path.join(copyDir, name))).resolves.toBe(false);
    }
    await expect(calculateManagedCommandResourceDigest(copyDir)).resolves.toBe(cleanDigest);

    // Commands root directories (packages/ and users/) must ignore OS metadata files.
    const awHome = isolation.env.AW_HOME!;
    for (const name of OS_METADATA_FILES) {
      await fs.outputFile(path.join(awHome, 'commands', 'packages', name), 'os metadata\n');
      await fs.outputFile(path.join(awHome, 'commands', 'users', name), 'os metadata\n');
    }
    const listed = await listManagedCommands(isolation.env);
    expect(listed.errors).toEqual([]);

    // Symlink named .DS_Store in command source must still fail validation.
    await fs.rm(path.join(sourceDir, '.DS_Store'));
    await fs.symlink(path.join(sourceDir, 'index.mjs'), path.join(sourceDir, '.DS_Store'));
    await expect(validateManagedCommandResource(sourceDir)).rejects.toThrow();
  });
});
