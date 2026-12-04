import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import {
  COMPONENT_KINDS,
  copyFilterExcludingOsMetadata,
  createAwPluginRequirementsReceipt,
  isAuthorOnlySkillCollection,
  isOsMetadataFileName,
  listCatalogBundleFiles,
  normalizeStaticPluginComponents,
  readDirectoryEntries,
  readDirectoryNames,
  validateCatalogSnapshotComplete,
  validateCatalogSnapshotTransport,
  validatePortableSkillDirectoriesRoot,
  validatePortableSkillDirectory,
  validateSourcePluginManifest,
  initializeCatalogWorkspace,
  buildCatalogWorkspace,
  type PlatformCapabilitiesV3,
} from '../../src/index.js';

const OS_METADATA_REGULAR_FILES = [
  '.DS_Store',
  '.ds_store',
  '._SKILL.md',
  'Thumbs.db',
  'thumbs.db',
  'ehthumbs.db',
  'ehthumbs_vista.db',
  'Desktop.ini',
  'desktop.ini',
  '.directory',
  ...(process.platform === 'win32' ? [] : ['Icon\r']),
];

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.remove(root)));
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-os-meta-core-'));
  roots.push(dir);
  return dir;
}

const manifestBase = {
  schemaVersion: 4,
  name: 'example',
  version: '1.0.0',
  description: 'Example plugin',
  platforms: ['codex', 'generic'],
  skills: './skills',
  marketplace: {
    category: 'test',
    strict: true,
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
  },
};

const codexCapabilities: PlatformCapabilitiesV3 = {
  schemaVersion: 3,
  platform: 'codex',
  scope: 'user',
  basis: 'profile',
  agentNamingMode: 'aw-prefix',
  kinds: Object.fromEntries(
    COMPONENT_KINDS.map((kind) => [kind, { status: 'supported', reasonCodes: [], delivery: ['native-package'] }]),
  ) as PlatformCapabilitiesV3['kinds'],
  features: {},
};

describe('cross-OS metadata files in plugin-core', () => {
  it('ignores cross-OS metadata regular files in portable skills root and single skill trees while preserving hidden runtime files', async () => {
    const dir = await makeTempDir();
    const skillsRoot = path.join(dir, 'skills');
    const skillDir = path.join(skillsRoot, 'alpha');
    await fs.outputFile(path.join(skillDir, 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n');
    await fs.outputFile(path.join(skillDir, 'README.md'), '# Alpha\n');
    await fs.outputFile(path.join(skillDir, '.runtime-hidden'), 'keep\n');

    for (const name of OS_METADATA_REGULAR_FILES) {
      await fs.outputFile(path.join(skillsRoot, name), 'os metadata\n');
      await fs.outputFile(path.join(skillDir, name), 'os metadata\n');
      await fs.outputFile(path.join(skillDir, 'references', name), 'os metadata\n');
    }
    await fs.outputFile(path.join(skillDir, 'references', 'guide.md'), '# Guide\n');

    const trees = await validatePortableSkillDirectoriesRoot(skillsRoot);
    expect(trees).toHaveLength(1);
    expect(trees[0]?.skillKey).toBe('alpha');
    expect(Object.keys(trees[0]!.files).sort()).toEqual([
      '.runtime-hidden',
      'README.md',
      'SKILL.md',
      'references/guide.md',
    ]);

    const single = await validatePortableSkillDirectory(skillDir);
    expect(Object.keys(single.files).sort()).toEqual([
      '.runtime-hidden',
      'README.md',
      'SKILL.md',
      'references/guide.md',
    ]);
  });

  it('rejects symlinks and preserves directories even when named like OS metadata files', async () => {
    const dir = await makeTempDir();
    const skillsRoot = path.join(dir, 'skills');
    const skillDir = path.join(skillsRoot, 'alpha');
    await fs.outputFile(path.join(skillDir, 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n');
    await fs.outputFile(path.join(skillDir, 'README.md'), '# Alpha\n');
    await fs.outputFile(path.join(skillDir, 'references', '.DS_Store', 'nested.txt'), 'real file inside dir\n');

    const withDir = await validatePortableSkillDirectory(skillDir);
    expect(Object.keys(withDir.files).sort()).toEqual([
      'README.md',
      'SKILL.md',
      'references/.DS_Store/nested.txt',
    ]);

    await fs.symlink(path.join(skillDir, 'README.md'), path.join(skillDir, '.DS_Store'));
    await expect(validatePortableSkillDirectory(skillDir)).rejects.toThrow(/符号链接/u);
  });

  it('ignores cross-OS metadata files in static plugin components, author-only detection, and bundle file listings', async () => {
    const dir = await makeTempDir();
    const skillDir = path.join(dir, 'skills', 'alpha');
    await fs.outputFile(path.join(skillDir, 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n');
    await fs.outputFile(path.join(skillDir, 'README.md'), '# Alpha\n');
    await fs.outputFile(path.join(dir, 'skills', 'eval-only', 'evals', 'manifest.json'), '{}');

    for (const name of ['.DS_Store', '._SKILL.md', 'Thumbs.db', 'desktop.ini', '.directory']) {
      await fs.outputFile(path.join(dir, 'skills', name), 'os metadata\n');
      await fs.outputFile(path.join(skillDir, name), 'os metadata\n');
      await fs.outputFile(path.join(dir, 'skills', 'eval-only', name), 'os metadata\n');
    }

    const manifest = await validateSourcePluginManifest(dir, manifestBase);
    const result = await normalizeStaticPluginComponents({
      pluginRoot: dir,
      manifest,
      platform: 'codex',
      capabilities: codexCapabilities,
    });
    expect(result.components).toHaveLength(1);
    const component = result.components[0]!;
    expect(component.kind).toBe('skill');
    if (component.kind !== 'skill') throw new Error('expected skill');
    expect(Object.keys(component.content.files).sort()).toEqual(['README.md', 'SKILL.md']);

    const bundleFiles = await listCatalogBundleFiles(dir);
    expect(bundleFiles).not.toContain('skills/.DS_Store');
    expect(bundleFiles).not.toContain('skills/alpha/Thumbs.db');
    expect(bundleFiles).not.toContain('skills/alpha/desktop.ini');
    expect(bundleFiles).not.toContain('skills/alpha/._SKILL.md');
    expect(bundleFiles).not.toContain('skills/alpha/.directory');

    const evalOnlyRoot = path.join(dir, 'eval-only-skills');
    await fs.outputFile(path.join(evalOnlyRoot, 'eval-only', 'evals', 'manifest.json'), '{}');
    await fs.outputFile(path.join(evalOnlyRoot, '.DS_Store'), 'os metadata\n');
    await fs.outputFile(path.join(evalOnlyRoot, 'eval-only', 'Thumbs.db'), 'os metadata\n');
    expect(await isAuthorOnlySkillCollection(evalOnlyRoot)).toBe(true);
  });

  it('filters only non-symlink regular OS metadata files in fs-entries helpers and copy filter', async () => {
    const dir = await makeTempDir();
    await fs.outputFile(path.join(dir, 'keep.txt'), 'keep\n');
    await fs.outputFile(path.join(dir, '.runtime-hidden'), 'keep\n');
    await fs.outputFile(path.join(dir, '._'), 'too short to be AppleDouble\n');
    for (const name of OS_METADATA_REGULAR_FILES) {
      await fs.outputFile(path.join(dir, name), 'os metadata\n');
    }
    await fs.outputFile(path.join(dir, 'sub', '.DS_Store', 'nested.txt'), 'real file in dir\n');
    await fs.symlink(path.join(dir, 'keep.txt'), path.join(dir, 'sub', 'Thumbs.db'));

    expect(isOsMetadataFileName('._')).toBe(false);
    expect(isOsMetadataFileName('._a')).toBe(true);
    expect(isOsMetadataFileName('THUMBS.DB')).toBe(true);
    expect(isOsMetadataFileName('DESKTOP.INI')).toBe(true);
    expect(isOsMetadataFileName('.runtime-hidden')).toBe(false);

    expect((await readDirectoryNames(dir)).sort()).toEqual(['._', '.runtime-hidden', 'keep.txt', 'sub']);
    expect((await readDirectoryEntries(dir)).map((entry) => entry.name).sort()).toEqual(['._', '.runtime-hidden', 'keep.txt', 'sub']);
    expect((await readDirectoryNames(dir, { osMetadata: 'include' })).length).toBeGreaterThan(4);

    // Inside sub/, a directory named .DS_Store and a symlink named Thumbs.db MUST be preserved.
    expect((await readDirectoryNames(path.join(dir, 'sub'))).sort()).toEqual(['.DS_Store', 'Thumbs.db']);

    const copied = await makeTempDir();
    await fs.copy(dir, copied, { dereference: false, filter: copyFilterExcludingOsMetadata });
    expect((await fs.readdir(copied)).sort()).toEqual(['._', '.runtime-hidden', 'keep.txt', 'sub']);
    expect((await fs.readdir(path.join(copied, 'sub'))).sort()).toEqual(['.DS_Store', 'Thumbs.db']);
    expect((await fs.lstat(path.join(copied, 'sub', 'Thumbs.db'))).isSymbolicLink()).toBe(true);
  });

  it('keeps catalog snapshot layout and digests identical when OS metadata files appear inside snapshot, while still rejecting symlinks and unexpected files', async () => {
    const ws = await makeTempDir();
    await initializeCatalogWorkspace({ workspaceRoot: ws, force: true });
    const pluginRoot = path.join(ws, 'plugins', 'demo');
    await fs.outputJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), {
      ...manifestBase,
      name: 'demo',
      platforms: ['codex', 'claude', 'generic'],
    }, { spaces: 2 });
    await fs.outputFile(path.join(pluginRoot, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha\n---\n# Alpha\n');
    await fs.outputFile(path.join(pluginRoot, 'skills', 'alpha', 'README.md'), '# Alpha\n');

    const built = await buildCatalogWorkspace({
      workspaceRoot: ws,
      adapter: {
        async build({ plugin, outputRoot }) {
          await fs.copy(plugin.rootDir, outputRoot, { dereference: false, filter: copyFilterExcludingOsMetadata });
          await fs.outputJson(path.join(outputRoot, '.codex-plugin', 'plugin.json'), {
            name: plugin.manifest.name,
            version: plugin.manifest.version,
            description: plugin.manifest.description,
            skills: './skills',
          }, { spaces: 2 });
          await fs.outputJson(path.join(outputRoot, '.claude-plugin', 'plugin.json'), {
            name: plugin.manifest.name,
            version: plugin.manifest.version,
            description: plugin.manifest.description,
            skills: './skills',
          }, { spaces: 2 });
          await fs.outputJson(
            path.join(outputRoot, 'skills', 'alpha', 'aw-plugin-requirements.json'),
            createAwPluginRequirementsReceipt(
              { name: plugin.manifest.name, version: plugin.manifest.version },
              [],
            ),
            { spaces: 2 },
          );
        },
      },
    });

    const clean = await validateCatalogSnapshotTransport(built.outputRoot);

    // Drop cross-OS metadata files at every sensitive level of the generated snapshot.
    await fs.outputFile(path.join(built.outputRoot, '.DS_Store'), 'finder\n');
    await fs.outputFile(path.join(built.outputRoot, '.agents', 'Thumbs.db'), 'thumbs\n');
    await fs.outputFile(path.join(built.outputRoot, '.claude-plugin', 'desktop.ini'), 'ini\n');
    await fs.outputFile(path.join(built.outputRoot, 'plugins', '._demo'), 'appledouble\n');
    await fs.outputFile(path.join(built.outputRoot, 'plugins', 'demo', '.DS_Store'), 'finder\n');
    await fs.outputFile(path.join(built.outputRoot, 'plugins', 'demo', 'skills', '.directory'), 'kde\n');
    await fs.outputFile(path.join(built.outputRoot, 'plugins', 'demo', 'skills', 'alpha', 'Thumbs.db'), 'thumbs\n');

    const polluted = await validateCatalogSnapshotTransport(built.outputRoot);
    expect(polluted.snapshotDigest).toBe(clean.snapshotDigest);
    expect(polluted.manifestDigest).toBe(clean.manifestDigest);
    const complete = await validateCatalogSnapshotComplete(built.outputRoot);
    expect(complete.snapshotDigest).toBe(clean.snapshotDigest);

    // Symlink named .DS_Store MUST still be rejected.
    await fs.rm(path.join(built.outputRoot, 'plugins', 'demo', '.DS_Store'));
    await fs.symlink(
      path.join(built.outputRoot, 'catalog-manifest.json'),
      path.join(built.outputRoot, 'plugins', 'demo', '.DS_Store'),
    );
    await expect(validateCatalogSnapshotTransport(built.outputRoot)).rejects.toThrow(/symbolic link/u);
    await fs.rm(path.join(built.outputRoot, 'plugins', 'demo', '.DS_Store'));

    // Non-metadata unexpected file MUST still be rejected.
    await fs.outputFile(path.join(built.outputRoot, 'tampered.txt'), 'bad\n');
    await expect(validateCatalogSnapshotTransport(built.outputRoot)).rejects.toThrow(/unexpected \[tampered\.txt\]/u);
  });

  it('rejects explicit skillRuntimeFiles targets with OS metadata basenames', async () => {
    const dir = await makeTempDir();
    await fs.outputFile(path.join(dir, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha\n---\n');
    await fs.outputFile(path.join(dir, 'skills', 'alpha', 'README.md'), '# Alpha\n');
    await fs.outputFile(path.join(dir, 'runtime', 'payload.txt'), 'payload\n');

    await expect(validateSourcePluginManifest(dir, {
      ...manifestBase,
      buildConfig: {
        skillRuntimeFiles: [
          {
            skill: 'alpha',
            source: './runtime/payload.txt',
            target: 'references/desktop.ini',
          },
        ],
      },
    })).rejects.toThrow(/reserved OS metadata filename/u);
  });
});
