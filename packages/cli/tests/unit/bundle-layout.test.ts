import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { validatePluginManifest, validatePluginConfigValue } from '@lesliechan721/aw-plugin-core';
import type { PluginManifest } from '@lesliechan721/aw-plugin-core';

import type { PluginStagingRunner } from '../../src/generators/local-plugin.js';
import { validateBundleLayout } from '../../src/utils/bundle-layout.js';
import {
  validateRuntimeSkillClosure,
  validateRuntimeSkillClosureInMemory,
  validateSkillRuntimeProjectionFreshness,
} from '../../src/utils/runtime-skill-closure.js';
import { bundlePlugins } from '../../scripts/bundle-plugins.js';
import { createSyntheticEmbeddedRoot } from '../helpers/embedded-root.js';

const tempDirs: string[] = [];
const execFileAsync = promisify(execFile);

function fixturePath(...segments: string[]): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'fixtures',
    ...segments,
  );
}

async function makeTempRepo(): Promise<string> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-bundle-layout-'));
  tempDirs.push(tempDir);
  await fs.copy(fixturePath('repo-template'), tempDir);
  return tempDir;
}

async function readFixturePluginManifest(repoRoot: string): Promise<Record<string, unknown>> {
  return fs.readJson(
    path.join(repoRoot, 'plugins', 'git-commit', '.agents-plugin', 'plugin.json'),
  );
}

async function writeFixturePluginManifest(
  repoRoot: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  await fs.writeJson(
    path.join(repoRoot, 'plugins', 'git-commit', '.agents-plugin', 'plugin.json'),
    manifest,
    { spaces: 2 },
  );
}

async function replaceFileWithSymlink(linkPath: string, targetPath: string): Promise<void> {
  await fs.remove(linkPath);
  await fs.symlink(path.relative(path.dirname(linkPath), targetPath), linkPath, 'file');
}

async function updateFixturePluginManifest(
  repoRoot: string,
  updater: (manifest: Record<string, any>) => void,
): Promise<void> {
  const manifest = await readFixturePluginManifest(repoRoot);
  updater(manifest);
  await writeFixturePluginManifest(repoRoot, manifest);
}

async function createEmbeddedRootFromFixture(
  updater?: (manifest: Record<string, any>) => void,
): Promise<{ repoRoot: string; embeddedRoot: string }> {
  const repoRoot = await makeTempRepo();
  if (updater) {
    await updateFixturePluginManifest(repoRoot, updater);
  }
  const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
  tempDirs.push(embeddedRoot);
  return { repoRoot, embeddedRoot };
}

async function createOverriddenEmbeddedRoot(
  updater?: (manifest: Record<string, any>) => void,
): Promise<{ repoRoot: string; embeddedRoot: string }> {
  return createEmbeddedRootFromFixture((manifest) => {
    manifest.buildConfig = {
      fileRules: {
        claude: { include: ['**/*'], exclude: [] },
        codex: { include: ['**/*'], exclude: [] },
      },
    };
    updater?.(manifest);
  });
}

async function createClaudeOnlyEmbeddedRoot(): Promise<{ repoRoot: string; embeddedRoot: string }> {
  const repoRoot = await makeTempRepo();
  await updateFixturePluginManifest(repoRoot, (manifest) => {
    manifest.platforms = ['claude'];
    delete manifest.apps;
  });
  await fs.remove(path.join(repoRoot, 'plugins', 'git-commit', '.app.json'));
  const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
  tempDirs.push(embeddedRoot);
  return { repoRoot, embeddedRoot };
}

async function writeRepoPackageVersions(
  repoRoot: string,
  versions: {
    targetVersion: string;
    evalVersion: string;
    cliVersion: string;
  },
): Promise<void> {
  await fs.writeJson(
    path.join(repoRoot, 'package.json'),
    {
      name: 'agent-workflows',
      private: true,
    },
    { spaces: 2 },
  );
  await fs.outputJson(
    path.join(repoRoot, 'release', 'version-targets.json'),
    {
      schemaVersion: 2,
      cli: versions.targetVersion,
    },
    { spaces: 2 },
  );
  await fs.outputJson(
    path.join(repoRoot, 'packages', 'aw-windows-job-win32-x64', 'package.json'),
    {
      name: '@lesliechan721/aw-windows-job-win32-x64',
      version: versions.evalVersion,
    },
    { spaces: 2 },
  );
  await fs.outputJson(
    path.join(repoRoot, 'packages', 'aw-windows-job-win32-arm64', 'package.json'),
    {
      name: '@lesliechan721/aw-windows-job-win32-arm64',
      version: versions.evalVersion,
    },
    { spaces: 2 },
  );
  await fs.outputJson(
    path.join(repoRoot, 'packages', 'agent-skill-eval', 'package.json'),
    {
      name: '@lesliechan721/agent-skill-eval',
      version: versions.evalVersion,
    },
    { spaces: 2 },
  );
  await fs.outputJson(
    path.join(repoRoot, 'packages', 'plugin-core', 'package.json'),
    {
      name: '@lesliechan721/aw-plugin-core',
      version: versions.evalVersion,
    },
    { spaces: 2 },
  );
  await fs.outputJson(
    path.join(repoRoot, 'packages', 'cli', 'package.json'),
    {
      name: '@lesliechan721/aw',
      version: versions.cliVersion,
    },
    { spaces: 2 },
  );
}

function createFakeStagingRunner(): PluginStagingRunner {
  return {
    async installPackageRoot(packageRoot) {
      const packageJson = await fs.readJson(path.join(packageRoot, 'package.json'));
      const dependencies = packageJson.dependencies ?? {};
      await fs.ensureDir(path.join(packageRoot, 'node_modules'));
      for (const dependencyName of Object.keys(dependencies)) {
        const dependencyRoot = path.join(packageRoot, 'node_modules', ...dependencyName.split('/'));
        await fs.ensureDir(dependencyRoot);
        await fs.writeJson(
          path.join(dependencyRoot, 'package.json'),
          {
            name: dependencyName,
            version: '1.0.0',
            main: 'index.js',
          },
          { spaces: 2 },
        );
        await fs.writeFile(path.join(dependencyRoot, 'index.js'), 'module.exports = {};\n', 'utf8');
      }
    },
    async runNodeBuild() {},
  };
}

async function writeRuntimeScriptFixture(repoRoot: string): Promise<void> {
  const pluginRoot = path.join(repoRoot, 'plugins', 'git-commit');
  const manifest = await readFixturePluginManifest(repoRoot);
  await fs.ensureDir(path.join(pluginRoot, 'scripts'));
  await fs.writeFile(path.join(pluginRoot, 'scripts', 'lifecycle.mjs'), 'import "./shared.mjs";\n', 'utf8');
  await fs.writeFile(path.join(pluginRoot, 'scripts', 'shared.mjs'), 'export const ok = true;\n', 'utf8');
  manifest.scripts = {
    helpers: {
      config: './scripts/lifecycle.mjs',
    },
  };
  await writeFixturePluginManifest(repoRoot, manifest);
}

async function writePackageRuntimeFixture(repoRoot: string): Promise<void> {
  const pluginRoot = path.join(repoRoot, 'plugins', 'git-commit');
  const manifest = await readFixturePluginManifest(repoRoot);
  await fs.ensureDir(path.join(pluginRoot, 'scripts'));
  await fs.writeFile(path.join(pluginRoot, 'scripts', 'lifecycle.mjs'), 'import chalk from "chalk";\n', 'utf8');
  await fs.writeJson(
    path.join(pluginRoot, 'scripts', 'package.json'),
    {
      name: 'git-commit-scripts',
      version: '0.1.0',
      type: 'module',
      dependencies: {
        chalk: '^5.0.0',
      },
    },
    { spaces: 2 },
  );
  await fs.writeFile(path.join(pluginRoot, 'scripts', 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
  manifest.scripts = {
    helpers: {
      config: './scripts/lifecycle.mjs',
    },
    node: {
      packageRoot: './scripts',
    },
  };
  await writeFixturePluginManifest(repoRoot, manifest);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe('bundle layout validation', () => {
  it('rejects unsupported declared AW capabilities before producing a bundle', async () => {
    const repoRoot = await makeTempRepo();
    await updateFixturePluginManifest(repoRoot, (manifest) => {
      manifest.requires = { aw: { capabilities: ['aw.future-feature.v3'] } };
    });

    await expect(createSyntheticEmbeddedRoot(repoRoot)).rejects.toMatchObject({
      code: 'awCapabilityUnsupported',
      missingCapabilities: ['aw.future-feature.v3'],
    });
  });

  it('validates source Skill Agent references and scans unchanged requirements once in build-free mode', async () => {
    // Test Value Gate: source validation checks Agent references and the build
    // scans current requirement inputs once. A build-free copy must not scan
    // unchanged source requirements again or reread the main document in the same scan.
    const repoRoot = await makeTempRepo();
    const skillPath = path.join(repoRoot, 'plugins', 'git-commit', 'skills', 'commit', 'SKILL.md');
    const read = vi.spyOn(fs, 'readFile');
    try {
      await bundlePlugins({ repoRoot, outputRoot: path.join(repoRoot, 'embedded') });
      expect(read.mock.calls.filter(([file]) => file === skillPath)).toHaveLength(2);
    } finally {
      read.mockRestore();
    }
  });

  it('checks requirements introduced by a staging build', async () => {
    // Test Value Gate: reusing the source scan must not bypass checks on generated Skill commands.
    const repoRoot = await makeTempRepo();
    await writePackageRuntimeFixture(repoRoot);
    await updateFixturePluginManifest(repoRoot, (manifest) => {
      manifest.scripts.node.build = { runner: 'node', path: './scripts/build.mjs' };
    });
    await fs.outputFile(path.join(repoRoot, 'plugins', 'git-commit', 'scripts', 'build.mjs'), '');
    await expect(bundlePlugins({
      repoRoot,
      outputRoot: path.join(repoRoot, 'embedded'),
      buildMode: 'staging',
      strictRequirements: true,
      stagingRunner: {
        ...createFakeStagingRunner(),
        async runNodeBuild({ pluginRoot }) {
          await fs.appendFile(path.join(pluginRoot, 'skills', 'commit', 'SKILL.md'),
            '\n```sh\naw unknown-group unknown-command\n```\n');
        },
      },
    })).rejects.toMatchObject({ code: 'awCapabilityStrictRequirements' });
  });

  it('omits cross-OS regular metadata files from the plugin bundle while preserving hidden files, directories, and symlink rejection', async () => {
    const repoRoot = await makeTempRepo();
    const pluginRoot = path.join(repoRoot, 'plugins', 'git-commit');
    await fs.outputFile(path.join(pluginRoot, '.DS_Store'), 'finder metadata\n');
    await fs.outputFile(path.join(pluginRoot, 'Thumbs.db'), 'windows thumbnail cache\n');
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'commit', 'references', '._guide.md'),
      'appledouble metadata\n',
    );
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'commit', 'references', 'desktop.ini'),
      '[.ShellClassInfo]\n',
    );
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'commit', 'references', '.directory'),
      '[Desktop Entry]\n',
    );
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'commit', 'references', 'guide.md'),
      '# Guide\n',
    );
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'commit', '.runtime-hidden'),
      'hidden production file\n',
    );

    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);
    const bundledPluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const bundledFiles = await fs.readdir(bundledPluginRoot);
    expect(bundledFiles).not.toContain('.DS_Store');
    expect(bundledFiles).not.toContain('Thumbs.db');
    for (const platform of ['claude', 'codex']) {
      await expect(fs.pathExists(path.join(bundledPluginRoot, platform))).resolves.toBe(false);
    }
    for (const metadataFile of ['._guide.md', 'desktop.ini', '.directory']) {
      await expect(fs.pathExists(path.join(
        bundledPluginRoot,
        'skills',
        'commit',
        'references',
        metadataFile,
      ))).resolves.toBe(false);
    }
    await expect(fs.readFile(path.join(
      bundledPluginRoot,
      'skills',
      'commit',
      '.runtime-hidden',
    ), 'utf8')).resolves.toBe('hidden production file\n');

    // A directory named .DS_Store is not an OS metadata file and must not be silently dropped.
    const dirRepoRoot = await makeTempRepo();
    const dirPluginRoot = path.join(dirRepoRoot, 'plugins', 'git-commit');
    await fs.outputFile(
      path.join(dirPluginRoot, 'skills', 'commit', 'references', '.DS_Store', 'metadata'),
      'directory content\n',
    );
    const dirEmbeddedRoot = await createSyntheticEmbeddedRoot(dirRepoRoot);
    tempDirs.push(dirEmbeddedRoot);
    await expect(fs.readFile(path.join(
      dirEmbeddedRoot,
      'plugins',
      'git-commit',
      'skills',
      'commit',
      'references',
      '.DS_Store',
      'metadata',
    ), 'utf8')).resolves.toBe('directory content\n');

    // A symlink named .DS_Store must still be rejected during bundling.
    const linkRepoRoot = await makeTempRepo();
    const linkPluginRoot = path.join(linkRepoRoot, 'plugins', 'git-commit');
    await fs.symlink(
      path.join(linkPluginRoot, 'skills', 'commit', 'SKILL.md'),
      path.join(linkPluginRoot, 'skills', 'commit', '.DS_Store'),
    );
    await expect(createSyntheticEmbeddedRoot(linkRepoRoot)).rejects.toThrow();
  });

  it('accepts platform-filtered marketplaces that match supported plugin sets', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture((manifest) => {
      manifest.platforms = ['codex'];
    });

    await expect(
      fs.pathExists(path.join(embeddedRoot, 'plugins', 'git-commit', '.claude-plugin')),
    ).resolves.toBe(false);
    await expect(
      fs.pathExists(path.join(embeddedRoot, 'plugins', 'git-commit', 'claude')),
    ).resolves.toBe(false);
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
  });

  // Test Value Gate: command packages must retain their complete directory in the
  // distributed bundle, and a damaged entry must fail bundle validation.
  it('bundles complete managed command directories at their declared relative paths', async () => {
    const repoRoot = await makeTempRepo();
    const pluginRoot = path.join(repoRoot, 'plugins', 'git-commit');
    await updateFixturePluginManifest(repoRoot, (manifest) => {
      manifest.requires = { aw: { capabilities: ['aw.managed-commands.v3'] } };
      manifest.command = {
        sourceDir: './tools/runtime', mode: 'static', platforms: ['claude'],
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'bin/run.mjs' }] },
      };
    });
    await fs.outputFile(path.join(pluginRoot, 'tools/runtime/bin/run.mjs'), 'import "../lib/helper.mjs";\n');
    await fs.outputFile(path.join(pluginRoot, 'tools/runtime/lib/helper.mjs'), 'export {};\n');
    const bytes = Buffer.from([0, 255, 10, 128]);
    await fs.outputFile(path.join(pluginRoot, 'tools/runtime/data/resource.bin'), bytes);
    await fs.ensureDir(path.join(pluginRoot, 'tools/runtime/empty'));

    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);
    const bundledManifest = await fs.readJson(path.join(embeddedRoot, 'plugins/git-commit/.agents-plugin/plugin.json'));
    expect(bundledManifest.command).toMatchObject({ sourceDir: './tools/runtime', platforms: ['claude'] });
    const bundlePackageRoot = path.join(embeddedRoot, 'plugins/git-commit/tools/runtime');
    await expect(fs.readFile(path.join(bundlePackageRoot, 'data/resource.bin'))).resolves.toEqual(bytes);
    await expect(fs.pathExists(path.join(bundlePackageRoot, 'empty'))).resolves.toBe(true);
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();

    await fs.remove(path.join(bundlePackageRoot, 'lib/helper.mjs'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow('runtime imports');
    await fs.outputFile(path.join(bundlePackageRoot, 'lib/helper.mjs'), 'export {};\n');
    await fs.remove(path.join(bundlePackageRoot, 'bin/run.mjs'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow('command entry');
  });

  it('validates static platform roots and declared dynamic source directories', async () => {
    const repoRoot = await makeTempRepo();
    const pluginRoot = path.join(repoRoot, 'plugins', 'git-commit');
    await updateFixturePluginManifest(repoRoot, (manifest) => {
      manifest.platforms = ['codex', 'claude', 'generic'];
      manifest.buildConfig = { fileRules: { generic: { include: ['skills/static-portable/**'], exclude: ['skills/commit/**'] } } };
      manifest.artifacts = { configKeys: [], sourceDirs: ['./dynamic-templates/portable-source'] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
    });
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'static-portable', 'SKILL.md'),
      '---\nname: static-portable\ndescription: Static portable fixture.\n---\nBody.\n',
    );
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'static-portable', 'README.md'),
      '# Static portable\n',
    );
    await fs.outputFile(path.join(pluginRoot, 'skills', 'static-portable', 'agents', 'openai.yaml'),
      'policy:\n  allow_implicit_invocation: true\n');
    await fs.outputFile(path.join(pluginRoot, 'dynamic-templates', 'portable-source', 'README.md'), '# Portable source\n');
    await fs.outputFile(path.join(pluginRoot, 'dynamic-templates', 'portable-source', 'SKILL.md'),
      '---\nname: portable-source\ndescription: Dynamic source fixture.\n---\n');
    await fs.outputFile(path.join(pluginRoot, 'dynamic-templates', 'portable-source', 'agents', 'openai.yaml'),
      'policy:\n  allow_implicit_invocation: true\n');

    await fs.outputFile(path.join(pluginRoot, 'scripts', 'render.mjs'),
      'console.log(JSON.stringify({version:3,components:[],omitted:[],unmet:[]}));\n');
    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);
    const bundledSource = path.join(
      embeddedRoot,
      'plugins',
      'git-commit',
      'dynamic-templates',
      'portable-source',
    );
    await expect(fs.pathExists(bundledSource)).resolves.toBe(true);
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();

    await fs.remove(bundledSource);
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'artifacts.sourceDirs[0]',
    );
    await fs.ensureDir(bundledSource);

    const bundledPortableRoot = path.join(
      embeddedRoot,
      'plugins',
      'git-commit',
      'generic',
      'skills',
    );
    const savedPortableRoot = path.join(
      embeddedRoot,
      'plugins',
      'git-commit',
      'saved-portable-skills',
    );
    await fs.rename(bundledPortableRoot, savedPortableRoot);
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'generic/skills',
    );

    if (process.platform !== 'win32') {
      await fs.symlink(path.relative(path.dirname(bundledPortableRoot), savedPortableRoot), bundledPortableRoot, 'dir');
      await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
        'generic/skills',
      );
    }
  });

  it('verifies named global runtime input bytes before component preparation', async () => {
    const repoRoot = await makeTempRepo();
    const pluginRoot = path.join(repoRoot, 'plugins', 'git-commit');
    const providerRoot = path.join(repoRoot, 'plugins', 'runtime-provider');
    const base = await readFixturePluginManifest(repoRoot);
    await fs.outputJson(path.join(providerRoot, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4, name: 'runtime-provider', version: '0.1.0', description: 'Runtime input provider.',
      marketplace: base.marketplace,
      buildConfig: { runtimeExports: [{ name: 'shared', source: './shared/runtime.txt', requires: { aw: { capabilities: [] } } }] },
    });
    await fs.outputFile(path.join(providerRoot, 'README.md'), '# Runtime provider\n');
    await fs.outputFile(path.join(providerRoot, 'shared/runtime.txt'), 'verified runtime input\n');
    await updateFixturePluginManifest(repoRoot, (manifest) => {
      manifest.artifacts = { configKeys: [], runtimeImports: [{ name: 'shared', plugin: 'runtime-provider', export: 'shared' }] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
    });
    await fs.outputFile(path.join(pluginRoot, 'scripts/render.mjs'),
      'console.log(JSON.stringify({version:3,components:[],omitted:[],unmet:[]}));\n');
    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);
    const input = path.join(embeddedRoot, 'plugins/git-commit/.agents-plugin/runtime-imports/shared');
    expect(await fs.readFile(input, 'utf8')).toBe('verified runtime input\n');
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
    await fs.writeFile(input, 'changed runtime input\n');
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow('bundled runtime input digest has changed');
  });

  it('rejects plugin directories that are missing .agents-plugin/plugin.json', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();

    await fs.remove(
      path.join(embeddedRoot, 'plugins', 'git-commit', '.agents-plugin', 'plugin.json'),
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'missing .agents-plugin/plugin.json',
    );
  });

  it('rejects missing supported Claude manifests', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();

    await fs.remove(
      path.join(embeddedRoot, 'plugins', 'git-commit', '.claude-plugin', 'plugin.json'),
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'missing supported Claude manifest',
    );
  });

  it('rejects missing supported Codex manifests', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();

    await fs.remove(
      path.join(embeddedRoot, 'plugins', 'git-commit', '.codex-plugin', 'plugin.json'),
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'missing supported Codex manifest',
    );
  });

  it('rejects non-strict SemVer plugin versions in bundled manifests before release output', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();
    const manifestPath = path.join(
      embeddedRoot,
      'plugins',
      'git-commit',
      '.claude-plugin',
      'plugin.json',
    );
    const manifest = await fs.readJson(manifestPath);
    manifest.version = 'v1.2.3';
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Invalid claude manifest.version: expected a strict SemVer 2.0.0 string.',
    );
  });

  it('rejects invalid CLI package versions before writing bundled release output', async () => {
    const repoRoot = await makeTempRepo();
    await writeRepoPackageVersions(repoRoot, {
      targetVersion: '1.0.0',
      evalVersion: '1.0.0',
      cliVersion: 'v1.0.0',
    });

    await expect(bundlePlugins({
      repoRoot,
      outputRoot: path.join(repoRoot, 'embedded'),
    })).rejects.toThrow(
      'Invalid packages/cli/package.json version: expected a strict SemVer 2.0.0 string.',
    );
  });

  it('publishes compiled v3 config in bundles and only requirements/digests in Catalog entries', async () => {
    const repoRoot = await makeTempRepo();
    const outputRoot = path.join(repoRoot, 'embedded');
    await updateFixturePluginManifest(repoRoot, (manifest) => {
      manifest.config = { schemaVersion: 3,
        definitions: { profile: { type: 'object', properties: { model: { type: 'string', required: true, validation: { minLength: 1 } } } } },
        fields: { profile: { $ref: '#/config/definitions/profile', default: { model: 'local' } } },
        presentation: { summaries: { compact: { kind: 'join', parts: [{ path: '/model' }], separator: '/', missing: 'unset' } }, fieldViews: { profile: { summary: 'compact' } } },
      };
    });
    await bundlePlugins({ repoRoot, outputRoot });
    await validateBundleLayout(outputRoot);
    const bundlePath = path.join(outputRoot, 'plugins', 'git-commit');
    const raw = await fs.readJson(path.join(bundlePath, '.agents-plugin', 'plugin.json'));
    expect(raw.config.schemaVersion).toBe(3);
    expect(raw.config.definitions).toBeUndefined();
    expect(raw.config.fields.profile.$ref).toBeUndefined();
    expect(raw.config.presentation.fieldViews.profile.summary).toBe('compact');
    const normalized = validatePluginManifest(bundlePath, raw);
    expect(validatePluginConfigValue(normalized.config!.fields.profile!, { model: '' })).toMatchObject([{ code: 'minLength' }]);
    const catalog = await fs.readJson(path.join(outputRoot, 'catalog-manifest.json'));
    const entry = catalog.entries.find((entry: { name: string }) => entry.name === 'git-commit');
    expect(entry.config).toBeUndefined();
    expect(entry.requires.aw.capabilities).toEqual(expect.arrayContaining(['aw.plugin-config.v3', 'aw.plugin-config-summary.v1']));
    const previousEntry = structuredClone(entry);
    await updateFixturePluginManifest(repoRoot, (manifest) => { manifest.config.presentation.summaries.compact.separator = ' | '; });
    await bundlePlugins({ repoRoot, outputRoot });
    const changed = (await fs.readJson(path.join(outputRoot, 'catalog-manifest.json'))).entries.find((entry: { name: string }) => entry.name === 'git-commit');
    expect(changed.manifestDigest).not.toBe(previousEntry.manifestDigest);
    expect(changed.contentDigest).not.toBe(previousEntry.contentDigest);
  });

  it('allows synthetic external roots with no release version truth files', async () => {
    const repoRoot = await makeTempRepo();

    await expect(bundlePlugins({
      repoRoot,
      outputRoot: path.join(repoRoot, 'embedded'),
    })).resolves.toMatchObject({
      pluginNames: ['git-commit'],
    });
  });

  it('stages the exact Catalog version only from Workspace metadata', async () => {
    const repoRoot = await makeTempRepo();
    const sourcePath = path.join(repoRoot, 'plugins', 'marketplace-source.json');
    const source = await fs.readJson(sourcePath);
    await fs.writeJson(sourcePath, {
      ...source,
      catalog: { version: '2.3.0-beta.4' },
    }, { spaces: 2 });
    const outputRoot = path.join(repoRoot, 'embedded');

    await bundlePlugins({ repoRoot, outputRoot });

    await expect(fs.readJson(path.join(outputRoot, 'catalog-manifest.json')))
      .resolves.toMatchObject({ catalogVersion: '2.3.0-beta.4', channel: 'beta' });
  });

  it('rejects a source-owned reserved receipt before catalog output', async () => {
    const repoRoot = await makeTempRepo();
    const outputRoot = path.join(repoRoot, 'embedded');
    await fs.outputJson(path.join(
      repoRoot,
      'plugins',
      'git-commit',
      'skills',
      'commit',
      'aw-plugin-requirements.json',
    ), {});

    await expect(bundlePlugins({ repoRoot, outputRoot })).rejects.toThrow(
      'aw-plugin-requirements.json',
    );
    await expect(fs.pathExists(path.join(outputRoot, 'catalog-manifest.json'))).resolves.toBe(false);
  });

  it.each([
    'package.json',
    'release/version-targets.json',
    'packages/agent-skill-eval/package.json',
    'packages/plugin-core/package.json',
    'packages/cli/package.json',
  ])('rejects an incomplete release version truth set missing %s', async (missing) => {
    const repoRoot = await makeTempRepo();
    await writeRepoPackageVersions(repoRoot, {
      targetVersion: '1.0.0',
      evalVersion: '1.0.0',
      cliVersion: '1.0.0',
    });
    await fs.remove(path.join(repoRoot, missing));

    await expect(bundlePlugins({
      repoRoot,
      outputRoot: path.join(repoRoot, 'embedded'),
    })).rejects.toThrow(`Incomplete release version truth set: missing ${missing}.`);
  });

  it('rejects a root version when the complete release version truth set exists', async () => {
    const repoRoot = await makeTempRepo();
    await writeRepoPackageVersions(repoRoot, {
      targetVersion: '1.0.0',
      evalVersion: '1.0.0',
      cliVersion: '1.0.0',
    });
    await fs.writeJson(path.join(repoRoot, 'package.json'), {
      name: 'agent-workflows',
      private: true,
      version: '1.0.0',
    }, { spaces: 2 });

    await expect(bundlePlugins({
      repoRoot,
      outputRoot: path.join(repoRoot, 'embedded'),
    })).rejects.toThrow(
      'package.json must not declare a version; release/version-targets.json is the release target source.',
    );
  });

  it('rejects public packages that diverge from the release target before writing bundled output', async () => {
    const repoRoot = await makeTempRepo();
    await writeRepoPackageVersions(repoRoot, {
      targetVersion: '1.0.0',
      evalVersion: '1.0.0',
      cliVersion: '1.0.1',
    });

    await expect(bundlePlugins({
      repoRoot,
      outputRoot: path.join(repoRoot, 'embedded'),
    })).rejects.toThrow(
      'Invalid release versions: release/version-targets.json cli 1.0.0 must match all three public package versions',
    );
  });

  it('rejects Codex skills that are missing agents/openai.yaml', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();

    await fs.remove(
      path.join(
        embeddedRoot,
        'plugins',
        'git-commit',
        'skills',
        'commit',
        'agents',
        'openai.yaml',
      ),
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'skill "commit" is missing agents/openai.yaml',
    );
  });

  it('rejects Codex skills with invalid native invocation metadata', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();

    await fs.writeFile(
      path.join(
        embeddedRoot,
        'plugins',
        'git-commit',
        'skills',
        'commit',
        'agents',
        'openai.yaml',
      ),
      'policy:\n  allow_implicit_invocation: "false"\n',
      'utf8',
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'policy.allow_implicit_invocation 必须是 boolean',
    );
  });

  it('accepts Claude version and minimum-profile quoted boolean metadata', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();
    const skillPath = path.join(
      embeddedRoot,
      'plugins',
      'git-commit',
      'skills',
      'commit',
      'SKILL.md',
    );
    const skillContent = await fs.readFile(skillPath, 'utf8');
    await fs.writeFile(
      skillPath,
      skillContent.replace(
        'user-invocable: true',
        'version: 0.1.0\nuser-invocable: "true"',
      ),
      'utf8',
    );

    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
  });

  it('rejects Claude skills with invalid native invocation metadata', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();
    const skillPath = path.join(
      embeddedRoot,
      'plugins',
      'git-commit',
      'skills',
      'commit',
      'SKILL.md',
    );
    const skillContent = await fs.readFile(skillPath, 'utf8');
    await fs.writeFile(
      skillPath,
      skillContent.replace('user-invocable: true', 'user-invocable: enabled'),
      'utf8',
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'known-field-invalid-type-value',
    );
  });

  it.runIf(process.platform !== 'win32')(
    'rejects symbolic links inside bundled Skills roots',
    async () => {
      const { repoRoot, embeddedRoot } = await createEmbeddedRootFromFixture();
      const outsideSkill = path.join(repoRoot, 'outside-skill');
      await fs.outputFile(path.join(outsideSkill, 'SKILL.md'), '# Linked\n', 'utf8');
      await fs.outputFile(
        path.join(outsideSkill, 'agents', 'openai.yaml'),
        'policy:\n  allow_implicit_invocation: "false"\n',
        'utf8',
      );
      await replaceFileWithSymlink(
        path.join(
          embeddedRoot,
          'plugins',
          'git-commit',
          'skills',
          'commit',
        ),
        outsideSkill,
      );

      await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
        'symbolic links are not supported',
      );
    },
  );

  it.each([
    ['Claude', '.claude-plugin', 'claude'],
    ['Codex', '.codex-plugin', 'codex'],
  ])('rejects a regular file used as the %s skills collection root', async (
    _platformLabel,
    manifestDir,
    runtimeDir,
  ) => {
    const { embeddedRoot } = await createOverriddenEmbeddedRoot();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, manifestDir, 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    const skillsRoot = path.join(pluginRoot, runtimeDir, 'skills');
    await fs.remove(skillsRoot);
    await fs.outputFile(skillsRoot, 'not a directory\n', 'utf8');
    manifest.skills = `./${runtimeDir}/skills`;
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      `Invalid ${runtimeDir}.skills: skills root must be a regular directory.`,
    );
  });

  it.each([
    ['Claude', '.claude-plugin', 'claude'],
    ['Codex', '.codex-plugin', 'codex'],
  ])('allows a missing %s skills collection only when the manifest does not declare it', async (
    _platformLabel,
    manifestDir,
    runtimeDir,
  ) => {
    const { embeddedRoot } = await createOverriddenEmbeddedRoot();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, manifestDir, 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    delete manifest.skills;
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });
    await fs.remove(path.join(pluginRoot, runtimeDir, 'skills'));

    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
  });

  it.runIf(process.platform !== 'win32').each([
    ['Claude', '.claude-plugin', 'claude'],
    ['Codex', '.codex-plugin', 'codex'],
  ])('rejects a symbolic link used as the %s skills collection root', async (
    _platformLabel,
    manifestDir,
    runtimeDir,
  ) => {
    const { embeddedRoot } = await createOverriddenEmbeddedRoot();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, manifestDir, 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    const skillsRoot = path.join(pluginRoot, runtimeDir, 'skills');
    const targetRoot = path.join(pluginRoot, runtimeDir, 'linked-skills');
    await fs.rename(skillsRoot, targetRoot);
    await fs.symlink('linked-skills', skillsRoot, 'dir');
    manifest.skills = `./${runtimeDir}/skills`;
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      `Invalid ${runtimeDir}.skills: skills root must be a regular directory.`,
    );
  });

  it.runIf(process.platform !== 'win32')(
    'propagates an operational error while reading a declared skills collection root',
    async () => {
      const { embeddedRoot } = await createEmbeddedRootFromFixture();
      const skillsRoot = path.join(
        embeddedRoot,
        'plugins',
        'git-commit',
        'skills',
      );
      await fs.chmod(skillsRoot, 0o000);
      try {
        await expect(validateBundleLayout(embeddedRoot)).rejects.toMatchObject({
          code: expect.stringMatching(/^(?:EACCES|EPERM)$/u),
        });
      } finally {
        await fs.chmod(skillsRoot, 0o700);
      }
    },
  );

  it('propagates ENOTDIR from a declared skills collection path', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    manifest.skills = './claude/not-a-directory/skills';
    await fs.outputFile(
      path.join(pluginRoot, 'claude', 'not-a-directory'),
      'regular file\n',
      'utf8',
    );
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
  });

  it('rejects unexpected Claude bundle manifests for unsupported plugins', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture((manifest) => {
      manifest.platforms = ['codex'];
    });
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');

    await fs.outputJson(
      path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
      {
        name: 'git-commit',
        version: '0.1.0',
        description: 'unexpected claude manifest',
      },
      { spaces: 2 },
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'unexpected Claude bundle files for unsupported platform',
    );
  });

  it('rejects unexpected Claude runtime directories for unsupported plugins', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture((manifest) => {
      manifest.platforms = ['codex'];
    });

    await fs.outputFile(
      path.join(embeddedRoot, 'plugins', 'git-commit', 'claude', 'ghost.txt'),
      'unexpected',
      'utf8',
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'unexpected Claude bundle files for unsupported platform',
    );
  });

  it('rejects unexpected Codex bundle manifests for unsupported plugins', async () => {
    const { embeddedRoot } = await createClaudeOnlyEmbeddedRoot();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');

    await fs.outputJson(
      path.join(pluginRoot, '.codex-plugin', 'plugin.json'),
      {
        name: 'git-commit',
        version: '0.1.0',
        description: 'unexpected codex manifest',
      },
      { spaces: 2 },
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'unexpected Codex bundle files for unsupported platform',
    );
  });

  it('rejects unexpected Codex runtime directories for unsupported plugins', async () => {
    const { embeddedRoot } = await createClaudeOnlyEmbeddedRoot();

    await fs.outputFile(
      path.join(embeddedRoot, 'plugins', 'git-commit', 'codex', 'ghost.txt'),
      'unexpected',
      'utf8',
    );

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'unexpected Codex bundle files for unsupported platform',
    );
  });

  it('rejects Claude manifest artifact paths that normalize into the Codex subtree', async () => {
    const { embeddedRoot } = await createOverriddenEmbeddedRoot();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);

    await expect(
      fs.pathExists(path.join(pluginRoot, 'codex', '.mcp.json')),
    ).resolves.toBe(true);

    manifest.mcpServers = './claude/../codex/.mcp.json';
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Invalid claude.mcpServers: path must stay inside "./claude/".',
    );
  });

  it('rejects Codex manifest artifact paths that normalize into the Claude subtree', async () => {
    const { embeddedRoot } = await createOverriddenEmbeddedRoot();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, '.codex-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);

    await expect(
      fs.pathExists(path.join(pluginRoot, 'claude', '.mcp.json')),
    ).resolves.toBe(true);

    manifest.mcpServers = './codex/../claude/.mcp.json';
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Invalid codex.mcpServers: path must stay inside "./codex/".',
    );
  });

  it('rejects Claude manifest artifact symlinks that point into the Codex subtree', async () => {
    const { embeddedRoot } = await createOverriddenEmbeddedRoot();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    const linkPath = path.join(pluginRoot, 'claude', 'linked-mcp.json');
    const targetPath = path.join(pluginRoot, 'codex', '.mcp.json');

    await replaceFileWithSymlink(linkPath, targetPath);

    manifest.mcpServers = './claude/linked-mcp.json';
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Invalid claude.mcpServers: resolved target must stay inside "./claude/".',
    );
  });

  it('rejects Codex manifest artifact symlinks that point into the Claude subtree', async () => {
    const { embeddedRoot } = await createOverriddenEmbeddedRoot();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, '.codex-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    const linkPath = path.join(pluginRoot, 'codex', 'linked-mcp.json');
    const targetPath = path.join(pluginRoot, 'claude', '.mcp.json');

    await replaceFileWithSymlink(linkPath, targetPath);

    manifest.mcpServers = './codex/linked-mcp.json';
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Invalid codex.mcpServers: resolved target must stay inside "./codex/".',
    );
  });

  it('rejects shared-platform manifest pointers that contradict platform override directories', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');
    const codexManifestPath = path.join(pluginRoot, '.codex-plugin', 'plugin.json');
    const codexManifest = await fs.readJson(codexManifestPath);

    await fs.writeJson(codexManifestPath, { ...codexManifest, skills: './codex/skills' }, { spaces: 2 });
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      /contradicts missing \.\/codex override directory/u,
    );

    await fs.writeJson(codexManifestPath, codexManifest, { spaces: 2 });
    await fs.copy(path.join(pluginRoot, 'skills'), path.join(pluginRoot, 'codex', 'skills'));
    await fs.copy(path.join(pluginRoot, '.mcp.json'), path.join(pluginRoot, 'codex', '.mcp.json'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      /expected path to start with "\.\/codex\/"/u,
    );
  });

  it('rejects portable fallback to root ./skills in legacy-expanded mode', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture((manifest) => {
      manifest.platforms = ['codex', 'claude', 'opencode'];
    });
    const catalogManifestPath = path.join(embeddedRoot, 'catalog-manifest.json');
    const catalogManifest = await fs.readJson(catalogManifestPath);
    catalogManifest.requires.aw.capabilities = ['aw.catalog-snapshot.v7'];
    await fs.writeJson(catalogManifestPath, catalogManifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Invalid opencode/skills: "./opencode/skills" does not exist in bundle.',
    );
  });

  it('rejects marketplace entries that do not match supported plugin sets', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture((manifest) => {
      manifest.platforms = ['codex'];
    });
    const claudeMarketplacePath = path.join(embeddedRoot, '.claude-plugin', 'marketplace.json');
    const codexMarketplace = await fs.readJson(
      path.join(embeddedRoot, '.agents', 'plugins', 'marketplace.json'),
    );
    const claudeMarketplace = await fs.readJson(claudeMarketplacePath);
    claudeMarketplace.plugins = codexMarketplace.plugins;
    await fs.writeJson(claudeMarketplacePath, claudeMarketplace, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Invalid Claude marketplace entries',
    );
  });

  it('rejects platform manifests that accidentally keep AW-managed dependencies fields', async () => {
    const repoRoot = await makeTempRepo();
    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);
    const codexManifestPath = path.join(
      embeddedRoot,
      'plugins',
      'git-commit',
      '.codex-plugin',
      'plugin.json',
    );
    const codexManifest = await fs.readJson(codexManifestPath);
    codexManifest.dependencies = {
      plugins: [{ name: 'shared-helper' }],
    };
    await fs.writeJson(codexManifestPath, codexManifest, { spaces: 2 });

    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Invalid codex manifest: unknown field "dependencies".',
    );
  });

  it('keeps runtime Hooks and Agents out of the static Catalog manifests', async () => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();
    for (const platform of ['codex', 'claude']) {
      const manifest = await fs.readJson(path.join(embeddedRoot, 'plugins', 'git-commit', `.${platform}-plugin`, 'plugin.json'));
      expect(manifest).not.toHaveProperty('hooks');
      expect(manifest).not.toHaveProperty('agents');
    }
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
  });

  it.each(['codex', 'claude'] as const)('rejects unprepared runtime or removed author fields in %s Catalog manifests', async (platform) => {
    const { embeddedRoot } = await createEmbeddedRootFromFixture();
    const manifestPath = path.join(embeddedRoot, 'plugins', 'git-commit', `.${platform}-plugin`, 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    for (const field of ['hooks', 'agents', 'commands', 'apps', 'outputStyles', 'lspServers', 'userConfig', 'channels']) {
      await fs.writeJson(manifestPath, { ...manifest, [field]: './runtime-output' });
      await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(`Invalid ${platform} manifest: unknown field "${field}".`);
    }
  });

  it('rejects bundles missing helper or runtime sibling files', async () => {
    const repoRoot = await makeTempRepo();
    await writeRuntimeScriptFixture(repoRoot);
    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');

    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();

    await fs.remove(path.join(pluginRoot, 'scripts', 'lifecycle.mjs'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow('scripts.helpers.config');

    await fs.writeFile(path.join(pluginRoot, 'scripts', 'lifecycle.mjs'), 'import "./shared.mjs";\n', 'utf8');
    await fs.remove(path.join(pluginRoot, 'scripts', 'shared.mjs'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow('Unable to resolve relative import "./shared.mjs"');
  });

  it('includes static template imports in the bundled runtime closure', async () => {
    const repoRoot = await makeTempRepo();
    await writeRuntimeScriptFixture(repoRoot);
    await fs.writeFile(
      path.join(repoRoot, 'plugins', 'git-commit', 'scripts', 'lifecycle.mjs'),
      'await import(`./shared.mjs`);\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoRoot, 'plugins', 'git-commit', 'scripts', 'aw-config.mjs'),
      'export default {};\n',
      'utf8',
    );

    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);

    await expect(
      fs.pathExists(path.join(embeddedRoot, 'plugins', 'git-commit', 'scripts', 'shared.mjs')),
    ).resolves.toBe(true);
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
  });

  it('rejects extensionless ESM imports that Node cannot resolve', async () => {
    const repoRoot = await makeTempRepo();
    await writeRuntimeScriptFixture(repoRoot);
    const scriptsRoot = path.join(repoRoot, 'plugins', 'git-commit', 'scripts');
    const lifecyclePath = path.join(scriptsRoot, 'lifecycle.mjs');
    await fs.writeFile(lifecyclePath, 'import "./helper";\n', 'utf8');
    await fs.writeFile(path.join(scriptsRoot, 'helper.mjs'), 'export default true;\n', 'utf8');
    await fs.writeFile(path.join(scriptsRoot, 'aw-config.mjs'), 'export default {};\n', 'utf8');

    await expect(execFileAsync(process.execPath, [lifecyclePath])).rejects.toMatchObject({
      stderr: expect.stringContaining('ERR_MODULE_NOT_FOUND'),
    });
    await expect(createSyntheticEmbeddedRoot(repoRoot)).rejects.toThrow(
      'Unable to resolve relative import "./helper" from "scripts/lifecycle.mjs".',
    );
  });

  it('includes a relative require after a postfix increment in the bundled runtime closure', async () => {
    const repoRoot = await makeTempRepo();
    await writeRuntimeScriptFixture(repoRoot);
    const scriptsRoot = path.join(repoRoot, 'plugins', 'git-commit', 'scripts');
    await fs.writeFile(
      path.join(scriptsRoot, 'lifecycle.mjs'),
      'let count = 0; count++ / require("./factor.cjs");\n',
      'utf8',
    );
    await fs.writeFile(path.join(scriptsRoot, 'factor.cjs'), 'module.exports = 2;\n', 'utf8');
    await fs.writeFile(path.join(scriptsRoot, 'aw-config.mjs'), 'export default {};\n', 'utf8');

    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);

    await expect(
      fs.readFile(
        path.join(embeddedRoot, 'plugins', 'git-commit', 'scripts', 'factor.cjs'),
        'utf8',
      ),
    ).resolves.toBe('module.exports = 2;\n');
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
  });

  it('includes and runs a CommonJS helper loaded with module.require', async () => {
    const repoRoot = await makeTempRepo();
    await writeRuntimeScriptFixture(repoRoot);
    const scriptsRoot = path.join(repoRoot, 'plugins', 'git-commit', 'scripts');
    await fs.writeFile(
      path.join(scriptsRoot, 'lifecycle.cjs'),
      'process.stdout.write(module.require("./helper.cjs"));\n',
      'utf8',
    );
    await fs.writeFile(path.join(scriptsRoot, 'helper.cjs'), 'module.exports = "helper-ok";\n', 'utf8');
    await fs.writeFile(path.join(scriptsRoot, 'aw-config.mjs'), 'export default {};\n', 'utf8');
    await updateFixturePluginManifest(repoRoot, (manifest) => {
      manifest.scripts.helpers = { config: './scripts/lifecycle.cjs' };
    });

    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);
    const bundledEntry = path.join(
      embeddedRoot,
      'plugins',
      'git-commit',
      'scripts',
      'lifecycle.cjs',
    );

    await expect(execFileAsync(process.execPath, [bundledEntry])).resolves.toMatchObject({
      stdout: 'helper-ok',
    });
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
  });

  it('includes and runs a JSON runtime leaf loaded by CommonJS require', async () => {
    const repoRoot = await makeTempRepo();
    await writeRuntimeScriptFixture(repoRoot);
    const scriptsRoot = path.join(repoRoot, 'plugins', 'git-commit', 'scripts');
    await fs.writeFile(
      path.join(scriptsRoot, 'lifecycle.cjs'),
      'process.stdout.write(require("./config").message);\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(scriptsRoot, 'config.mjs'),
      'export default { message: "mjs-wrong" };\n',
      'utf8',
    );
    await fs.writeJson(path.join(scriptsRoot, 'config.json'), {
      message: 'json-ok',
      sourceLikeText: 'require("./ghost.cjs")',
    });
    await fs.writeFile(path.join(scriptsRoot, 'aw-config.mjs'), 'export default {};\n', 'utf8');
    await updateFixturePluginManifest(repoRoot, (manifest) => {
      manifest.scripts.helpers = { config: './scripts/lifecycle.cjs' };
    });

    const embeddedRoot = await createSyntheticEmbeddedRoot(repoRoot);
    tempDirs.push(embeddedRoot);
    const bundledPluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');

    await expect(execFileAsync(
      process.execPath,
      [path.join(bundledPluginRoot, 'scripts', 'lifecycle.cjs')],
    )).resolves.toMatchObject({ stdout: 'json-ok' });
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();

    await fs.remove(path.join(bundledPluginRoot, 'scripts', 'config.json'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow(
      'Unable to resolve relative import "./config"',
    );
  });

  it('validates packageRoot metadata, production node_modules, and runtime bare imports', async () => {
    const repoRoot = await makeTempRepo();
    await writePackageRuntimeFixture(repoRoot);
    const embeddedRoot = path.join(repoRoot, 'embedded');
    await bundlePlugins({
      repoRoot,
      outputRoot: embeddedRoot,
      buildMode: 'staging',
      stagingRunner: createFakeStagingRunner(),
    });
    const pluginRoot = path.join(embeddedRoot, 'plugins', 'git-commit');

    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();

    await fs.remove(path.join(pluginRoot, 'scripts', 'node_modules'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow('missing production node_modules');

    await bundlePlugins({
      repoRoot,
      outputRoot: embeddedRoot,
      buildMode: 'staging',
      stagingRunner: createFakeStagingRunner(),
    });
    await fs.remove(path.join(pluginRoot, 'scripts', 'package.json'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow('scripts.node.packageRoot');

    await bundlePlugins({
      repoRoot,
      outputRoot: embeddedRoot,
      buildMode: 'staging',
      stagingRunner: createFakeStagingRunner(),
    });
    await fs.remove(path.join(pluginRoot, 'scripts', 'node_modules', 'chalk'));
    await expect(validateBundleLayout(embeddedRoot)).rejects.toThrow('package is missing from bundle node_modules');
  });

  it.each([
    ['missing dependencies field', false],
    ['empty dependencies object', true],
  ] as const)('bundles and validates a zero-dependency packageRoot with %s', async (_label, useEmptyObject) => {
    const repoRoot = await makeTempRepo();
    await writePackageRuntimeFixture(repoRoot);
    const packageJsonPath = path.join(repoRoot, 'plugins', 'git-commit', 'scripts', 'package.json');
    const packageJson = await fs.readJson(packageJsonPath);
    if (useEmptyObject) {
      packageJson.dependencies = {};
    } else {
      delete packageJson.dependencies;
    }
    await fs.writeJson(packageJsonPath, packageJson, { spaces: 2 });
    await fs.writeFile(
      path.join(repoRoot, 'plugins', 'git-commit', 'scripts', 'lifecycle.mjs'),
      'export const ok = true;\n',
      'utf8',
    );

    const embeddedRoot = path.join(repoRoot, 'embedded');
    await bundlePlugins({
      repoRoot,
      outputRoot: embeddedRoot,
      buildMode: 'staging',
      stagingRunner: createFakeStagingRunner(),
    });
    const nodeModulesPath = path.join(embeddedRoot, 'plugins', 'git-commit', 'scripts', 'node_modules');

    await expect(fs.pathExists(nodeModulesPath)).resolves.toBe(false);
    await expect(validateBundleLayout(embeddedRoot)).resolves.toBeUndefined();
  });
});

describe('runtime Skill resource closure', () => {
  async function createRuntimeSkill(
    content: string,
    files: Record<string, string> = {},
  ): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-skill-closure-'));
    tempDirs.push(root);
    const skillRoot = path.join(root, 'demo-skill');
    await fs.outputFile(path.join(skillRoot, 'SKILL.md'), content, 'utf8');
    for (const [relativePath, fileContent] of Object.entries(files)) {
      await fs.outputFile(path.join(skillRoot, relativePath), fileContent, 'utf8');
    }
    return skillRoot;
  }

  it('matches memory and disk closure verdicts and diagnostics on runtime trees', async () => {
    const samples: Array<{
      files: Record<string, string | Buffer>; generated?: string[]; error?: RegExp;
    }> = [
      { files: { 'README.md': 'only' }, error: /missing a regular SKILL.md/ },
      { files: { 'SKILL.md': Buffer.from([0xc3, 0x28]) }, error: /valid UTF-8/ },
      { files: { 'SKILL.md': '[guide](docs/guide.md)', docs: 'file' }, error: /non-directory parent/ },
      { files: { 'SKILL.md': '[guide](docs)', 'docs/guide.md': 'file' }, error: /not a regular file/ },
      { files: { 'SKILL.md': '[author](evals/test.md)', 'evals/test.md': 'test' }, error: /author-only/ },
      { files: { 'SKILL.md': '[outside](%2e%2e/file)' }, error: /normalized Skill-local/ },
      { files: { 'SKILL.md': '[guide](docs/a.md)', 'docs/a.md': '[next](b.md)' }, error: /from "docs\/a.md" is missing/ },
      { files: { 'SKILL.md': '[guide](docs/a.md)', 'docs/A.md': 'case' }, error: /is missing/ },
      { files: { 'SKILL.md': '[guide](docs/a.md)' }, generated: ['docs/A.md'], error: /is missing/ },
      { files: { 'SKILL.md': '[guide](docs/a.md)' }, generated: ['docs/a.md'] },
      { files: { 'SKILL.md': '[guide](docs/a.md)', 'docs/a.md': '[back](../SKILL.md)' } },
      { files: { 'SKILL.md': 'Run.', 'scripts/run.mjs': "import './missing.mjs';" }, error: /Unable to resolve relative import/ },
      { files: { 'SKILL.md': 'Run.', 'scripts/run.mjs': "import './reader.mjs';" }, generated: ['scripts/reader.mjs'] },
      { files: { 'SKILL.md': 'Run.', 'run.cjs': "require('./lib');", 'lib/index.js': "require('node:fs');" } },
    ];
    for (const { files, generated, error } of samples) {
      const root = await createRuntimeSkill('temporary');
      await fs.remove(path.join(root, 'SKILL.md'));
      const bytes = Object.fromEntries(Object.entries(files).map(([file, data]) => [file, Buffer.from(data)]));
      for (const [file, data] of Object.entries(bytes)) await fs.outputFile(path.join(root, file), data);
      const options = { declaredGeneratedFiles: new Set(generated) };
      const disk = await validateRuntimeSkillClosure(root, options).catch((cause: Error) => cause.message);
      if (error) expect(disk, JSON.stringify(files)).toMatch(error);
      else expect(disk, JSON.stringify(files)).toBeUndefined();
      const memory = await validateRuntimeSkillClosureInMemory(path.basename(root), bytes, options)
        .catch((cause: Error) => cause.message);
      expect(memory, JSON.stringify(files)).toEqual(disk);
    }
  });

  it('rejects a file occupying an implicit directory even without a reference', async () => {
    const root = await createRuntimeSkill('Body.', { docs: 'file' });
    await expect(fs.outputFile(path.join(root, 'docs', 'child.txt'), 'file')).rejects.toThrow();
    await expect(validateRuntimeSkillClosureInMemory('demo-skill', {
      'SKILL.md': Buffer.from('Body.'), 'docs/child.txt': Buffer.from('file'), docs: Buffer.from('file'),
    })).rejects.toThrow(/non-directory parent/);
  });

  it('checks the root and each shared directory once per call and rejects a later directory swap', async () => {
    const root = await createRuntimeSkill('[a](docs/sub/a.md) [b](docs/sub/b.md) `cat ./extra/c.txt`', {
      'docs/sub/a.md': 'a', 'docs/sub/b.md': 'b', 'extra/c.txt': 'c',
    });
    const realpath = vi.spyOn(fs, 'realpath');
    const lstat = vi.spyOn(fs, 'lstat');
    for (let call = 1; call <= 2; call++) {
      await validateRuntimeSkillClosure(root);
      expect(realpath.mock.calls.filter(([file]) => file === root)).toHaveLength(call);
      for (const dir of ['docs', 'docs/sub', 'extra']) {
        expect(lstat.mock.calls.filter(([file]) => file === path.join(root, dir)), dir).toHaveLength(call);
      }
    }
    const docs = path.join(root, 'docs');
    const outside = path.join(path.dirname(root), 'outside');
    await fs.rename(docs, outside);
    await fs.symlink(outside, docs, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(validateRuntimeSkillClosure(root)).rejects.toThrow(/symbolic link/);
  });

  it('allows current manifest-declared projected and generated runtime files in static source Skills', async () => {
    const pluginsRoot = path.resolve(import.meta.dirname, '../../../../plugins');
    const entries = await fs.readdir(pluginsRoot, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory()) continue;
      const pluginRoot = path.join(pluginsRoot, entry.name);
      const manifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
      if (!(await fs.pathExists(manifestPath))) continue;
      const manifest = await fs.readJson(manifestPath) as PluginManifest;
      // Dynamic Skill source directories are renderer inputs, not final Skill
      // trees. Their closure is checked on rendered components instead.
      if (!manifest.skills) continue;
      const skillsRoot = path.resolve(pluginRoot, manifest.skills);
      const stats = await fs.stat(skillsRoot).catch(() => undefined);
      if (!stats?.isDirectory()) continue;
      const declaredTargets = new Map<string, Set<string>>();
      for (const runtimeFile of [
        ...(manifest.buildConfig?.skillRuntimeFiles ?? []),
        ...(manifest.buildConfig?.generatedSkillRuntimeFiles ?? []),
      ]) {
        const targets = declaredTargets.get(runtimeFile.skill) ?? new Set<string>();
        targets.add(runtimeFile.target);
        declaredTargets.set(runtimeFile.skill, targets);
      }
      const skills = await fs.readdir(skillsRoot, { withFileTypes: true });
      for (const skill of skills.sort((left, right) => left.name.localeCompare(right.name))) {
        if (!skill.isDirectory()) continue;
        await expect(validateRuntimeSkillClosure(path.join(skillsRoot, skill.name), {
          declaredGeneratedFiles: declaredTargets.get(skill.name),
        }), `${entry.name}/${skill.name}`).resolves.toBeUndefined();
      }
    }
  });

  it('accepts valid links and inline commands while ignoring non-local targets', async () => {
    const skillRoot = await createRuntimeSkill([
      '[guide](references/guide.md#L12)',
      '![icon](assets/icon.svg?raw#preview)',
      '[provider][provider-doc]',
      '[provider-doc]: providers/model.json?view=compact',
      '[root file](./root.txt:8)',
      '`node scripts/run.mjs --provider providers/model.json`',
      '`./root.txt`',
      '`./eval-runtime-capabilities.json`',
      '[remote](https://example.com/references/missing.md)',
      '[mail](mailto:team@example.com)',
      '[section](#local-section)',
      '`references/{{name}}.md`',
      '`references/<name>.md`',
      '`assets/*.svg`',
      '`references/$FILE.md`',
      '`$SKILL_ROOT/references/missing.md`',
      '`%SKILL_ROOT%/references/missing.md`',
    ].join('\n'), {
      'references/guide.md': 'guide\n',
      'assets/icon.svg': '<svg/>\n',
      'root.txt': 'root\n',
      'scripts/run.mjs': 'export {};\n',
      'providers/model.json': '{}\n',
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  // Test Value Gate: real closure validation must follow code paths from nested
  // resources, while Markdown navigation keeps its document-relative meaning.
  it('follows Skill-root code paths and standard Markdown navigation in nested resources', async () => {
    const skillRoot = await createRuntimeSkill('Read `references/guide.md#usage`.\n', {
      'references/guide.md': [
        'Read `SKILL.md#usage`, `docs/guide.md`, and `annex/policy.md`.',
        '[details](./details.md#details)',
        '[icon](../assets/icon.svg)',
      ].join('\n'),
      'references/details.md': '# Details\n',
      'assets/icon.svg': '<svg/>\n',
      'docs/guide.md': 'Read `references/details.md`.\n',
      'annex/policy.md': '# Policy\n',
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
    await fs.writeFile(path.join(skillRoot, 'annex/policy.md'), 'Read `docs/missing.md`.\n');
    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'inline-code target "docs/missing.md" from "annex/policy.md"',
    );
  });

  it.each(['docs/missing.md', 'annex/missing.md', './details.md', '../assets/icon.svg'])(
    'rejects missing or document-relative resource code path %s',
    async (target) => {
      const skillRoot = await createRuntimeSkill('Read `references/guide.md`.\n', {
        'references/guide.md': `Read \`${target}\`.\n`,
        'references/details.md': '# Details\n',
        'assets/icon.svg': '<svg/>\n',
        'annex/policy.md': '# Policy\n',
      });

      await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
        `inline-code target ${JSON.stringify(target)} from "references/guide.md"`,
      );
    },
  );

  it('resolves nested Markdown resource prefixes relative to their document', async () => {
    const skillRoot = await createRuntimeSkill('[guide](references/guide.md)\n', {
      'references/guide.md': '[details](references/details.md)\n',
      'references/details.md': '# Details\n',
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'markdown-link target "references/details.md" from "references/guide.md"',
    );
  });

  it('allows only exact declared generated files during source closure validation', async () => {
    const skillRoot = await createRuntimeSkill([
      'Read `references/generated.md`.',
      '[nested missing](references/nested/missing.md)',
    ].join('\n'));

    await expect(validateRuntimeSkillClosure(skillRoot, {
      declaredGeneratedFiles: new Set(['references/generated.md']),
    })).rejects.toThrow('references/nested/missing.md');

    await fs.outputFile(
      path.join(skillRoot, 'references', 'nested', 'missing.md'),
      '[deep missing](deep.md)\n',
    );
    await expect(validateRuntimeSkillClosure(skillRoot, {
      declaredGeneratedFiles: new Set(['references/generated.md']),
    })).rejects.toThrow('markdown-link target "deep.md" from "references/nested/missing.md"');
  });

  it('scans balanced, angle, escaped, and reference-definition Markdown destinations', async () => {
    const skillRoot = await createRuntimeSkill([
      '[balanced](references/guide_(v2).md)',
      '[escaped](references/guide_\\(v3\\).md)',
      '[angle](<references/guide%20v4.md>)',
      '[defined][guide-v5]',
      '[guide-v5]: references/guide_(v5).md "Guide title"',
    ].join('\n'), {
      'references/guide_(v2).md': 'v2\n',
      'references/guide_(v3).md': 'v3\n',
      'references/guide v4.md': 'v4\n',
      'references/guide_(v5).md': 'v5\n',
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('does not treat escaped link text or fenced, indented, and inline code as Markdown links', async () => {
    const skillRoot = await createRuntimeSkill([
      '\\[escaped](references/missing-escaped.md)',
      '```md',
      '[fenced](references/missing-fenced.md)',
      '```',
      '    [four spaces](references/missing-four-spaces.md)',
      '',
      '\t[tab](references/missing-tab.md)',
      '`[inline](references/missing-inline.md)`',
    ].join('\n'));

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it.each([
    ['empty fenced block', '```\nnode scripts/missing-fenced.mjs\n```'],
    ['shell fenced block', '```sh\nnode providers/missing-fenced.json\n```'],
    ['escaping shell fenced block', '```bash\nnode scripts/../outside.mjs\n```'],
    ['pwsh fenced block', '```pwsh\npwsh -File .\\scripts\\missing.ps1\n```'],
    ['ps1 fenced block', '```ps1\npwsh -File .\\scripts\\missing.ps1\n```'],
    ['four-space indented block', '    node scripts/missing-indented.mjs'],
    ['tab-indented block', '\tnode providers/missing-indented.json'],
    ['escaping indented block', '    node ../outside.mjs'],
  ])('scans command paths in a %s', async (_name, content) => {
    const skillRoot = await createRuntimeSkill(`${content}\n`);

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'inline-command target',
    );
  });

  it('does not scan command paths in non-shell fenced examples', async () => {
    const skillRoot = await createRuntimeSkill([
      '```json',
      '{ "script": "scripts/missing-example.mjs" }',
      '```',
    ].join('\n'));

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('continues to scan path tokens inside inline command code', async () => {
    const skillRoot = await createRuntimeSkill('`node references/missing-inline.md`\n');

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'inline-command target "references/missing-inline.md"',
    );
  });

  it.each([
    ['node', '`node ./missing-runtime.mjs`'],
    ['python', '`python ./missing-runtime.py`'],
    ['shell', '`sh ./missing-runtime.sh`'],
    ['direct executable', '`./missing-runtime`'],
  ])('rejects a missing dot-relative target with explicit %s execution semantics', async (
    _name,
    content,
  ) => {
    const skillRoot = await createRuntimeSkill(`${content}\n`);

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'inline-command target',
    );
  });

  it.each([
    ['PowerShell', '`powershell .\\missing-runtime.ps1`', '.\\missing-runtime.ps1'],
    ['pwsh', '`pwsh -File .\\missing-runtime.ps1`', '.\\missing-runtime.ps1'],
    ['cmd', '`cmd /c .\\missing-runtime.cmd`', '.\\missing-runtime.cmd'],
    ['drive-relative executor argument', '`powershell C:missing-runtime.ps1`', 'C:missing-runtime.ps1'],
  ])('rejects an unsafe explicit Windows %s target', async (
    _name,
    content,
    lexicalTarget,
  ) => {
    const skillRoot = await createRuntimeSkill(`${content}\n`);

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      `inline-command target ${JSON.stringify(lexicalTarget)}`,
    );
  });

  it.each([
    ['PowerShell script', '`powershell .\\scripts\\run.ps1`', 'scripts/run.ps1'],
    ['pwsh fenced script', '```pwsh\npwsh -File .\\scripts\\run.ps1\n```', 'scripts/run.ps1'],
    ['ps1 fenced script', '```ps1\npwsh -File .\\scripts\\run.ps1\n```', 'scripts/run.ps1'],
    ['cmd script', '`cmd /c .\\scripts\\run.cmd`', 'scripts/run.cmd'],
  ])('accepts an existing regular Skill-local %s', async (
    _name,
    content,
    relativeTarget,
  ) => {
    const skillRoot = await createRuntimeSkill(`${content}\n`, {
      [relativeTarget]: 'exit 0\n',
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('ignores dot-relative EvalSpec working files without local execution semantics', async () => {
    const skillRoot = await createRuntimeSkill([
      'Use `./spec.json` as the working file.',
      'Run `aw-skill-eval run ./spec.json`.',
    ].join('\n'));

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  function createSkillWithAuthorFiles(design: string): Promise<string> {
    return createRuntimeSkill('Read `references/eval-design.md`.\n', {
      'references/eval-design.md': design,
      'evals/README.md': 'Run `scripts/count.mjs`.\n',
      'evals/run.mjs': 'export {};\n',
      'reports/summary.md': '# Summary\n',
    });
  }

  it('ignores author-only examples in supporting docs even when source files exist', async () => {
    const skillRoot = await createSkillWithAuthorFiles(
      'See `evals/README.md` and `reports/summary.md`.\n',
    );
    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
    await expect(validateRuntimeSkillClosure(skillRoot, {
      declaredGeneratedFiles: new Set(['evals/generated.json']),
    })).resolves.toBeUndefined();
  });

  it.each([
    ['[evals](evals/README.md)', 'markdown-link', 'evals/README.md'],
    ['[report](reports/summary.md)', 'markdown-link', 'reports/summary.md'],
    ['[evals](../evals/README.md)', 'markdown-link', '../evals/README.md'],
    ['`node evals/run.mjs`', 'inline-command', 'evals/run.mjs'],
  ])('rejects author-only runtime reference %s even when the source file exists', async (design, source, target) => {
    const skillRoot = await createSkillWithAuthorFiles(design);
    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      `${source} target "${target}" from "references/eval-design.md" points to an author-only path`,
    );
  });

  it('keeps document-relative Markdown links to nested runtime reports', async () => {
    const skillRoot = await createRuntimeSkill('Read `references/eval-design.md`.\n', {
      'references/eval-design.md': '[report](reports/summary.md)',
      'references/reports/summary.md': '# Runtime summary',
    });
    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('distinguishes target-Skill business paths in supporting docs from local execution targets', async () => {
    const skillRoot = await createRuntimeSkill('Read `references/profile.md`.\n', {
      'references/profile.md': [
        'The target Skill uses `evals/manifest.json` and `providers/model.json`.',
        'Its `agents/openai.yaml` file is optional.',
        'Save project decisions in `docs/adr/`.',
      ].join('\n'),
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
    await fs.appendFile(path.join(skillRoot, 'references/profile.md'), '\nRun `node evals/missing.mjs`.\n');
    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'inline-command target "evals/missing.mjs" from "references/profile.md"',
    );
  });

  it.each([
    ['input redirection', '`node <scripts/missing-input.mjs`', '<scripts/missing-input.mjs'],
    ['file-descriptor redirection', '`node 2>assets/missing-output.log`', '2>assets/missing-output.log'],
  ])('keeps a core resource after stripping %s syntax', async (
    _name,
    content,
    lexicalTarget,
  ) => {
    const skillRoot = await createRuntimeSkill(`${content}\n`);

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      `inline-command target ${JSON.stringify(lexicalTarget)}`,
    );
  });

  it('does not turn escaped backticks into inline command delimiters', async () => {
    const skillRoot = await createRuntimeSkill(
      '\\`node scripts/missing-escaped.mjs\\`\n',
    );

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('supports reference-definition destinations on the next line', async () => {
    const skillRoot = await createRuntimeSkill([
      '[balanced]:',
      '  references/guide_(v6).md',
      '[angle]:',
      '   <references/guide%20v7.md>',
      '[escaped]:',
      ' references/guide_\\(v8\\).md',
    ].join('\n'), {
      'references/guide_(v6).md': 'v6\n',
      'references/guide v7.md': 'v7\n',
      'references/guide_(v8).md': 'v8\n',
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('rejects a missing reference-definition destination on the next line', async () => {
    const skillRoot = await createRuntimeSkill('[missing]:\n   references/missing.md\n');

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'markdown-link target "references/missing.md"',
    );
  });

  it('does not parse a four-space indented reference definition as Markdown', async () => {
    const skillRoot = await createRuntimeSkill(
      '    [example]: <references\\missing-example.md>\n',
    );

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('ignores protocol-relative and URI-scheme Markdown destinations', async () => {
    const skillRoot = await createRuntimeSkill([
      '[protocol relative](//example.com/references/missing.md)',
      '[custom scheme](vscode://file/references/missing.md)',
      '[data](data:text/plain,references/missing.md)',
    ].join('\n'));

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('decodes only the Markdown path before applying local closure boundaries', async () => {
    const skillRoot = await createRuntimeSkill([
      '[query](references/guide.md?target=..%2Foutside.md)',
      '[source query](references/guide.md?source=..%2Foutside.md)',
      '[fragment](references/guide.md#target=..%2Foutside.md)',
    ].join('\n'), {
      'references/guide.md': 'guide\n',
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it.each([
    ['encoded traversal', '[unsafe](references%2F..%2Foutside.md)', 'references%2F..%2Foutside.md'],
    ['encoded parent traversal', '[unsafe](%2e%2e%2foutside.md)', '%2e%2e%2foutside.md'],
    ['malformed percent escape', '[unsafe](references/guide%2.md)', 'references/guide%2.md'],
    ['POSIX absolute path', '[unsafe](/tmp/outside.md)', '/tmp/outside.md'],
    ['Windows drive path', '[unsafe](C:/outside.md)', 'C:/outside.md'],
    ['Windows drive-relative path', '[unsafe](C:outside.md)', 'C:outside.md'],
    ['Windows drive-relative numeric path', '[unsafe](C:12)', 'C:12'],
    ['Windows root-relative path', '[unsafe](\\outside\\file.md)', '\\outside\\file.md'],
    ['Windows UNC path', '[unsafe](\\\\server\\share\\file.md)', '\\\\server\\share\\file.md'],
    ['Windows parent traversal', '[unsafe](..\\outside.md)', '..\\outside.md'],
    ['Markdown Windows environment token', '[unsafe](references/%NAME%.md)', 'references/%NAME%.md'],
  ])('rejects %s after Markdown destination normalization', async (
    _name,
    content,
    lexicalTarget,
  ) => {
    const skillRoot = await createRuntimeSkill(`${content}\n`);

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      `markdown-link target ${JSON.stringify(lexicalTarget)}`,
    );
  });

  it('ignores arbitrary absolute inline paths and complete Windows environment tokens', async () => {
    const skillRoot = await createRuntimeSkill([
      '`cat /tmp/references/missing.md`',
      '`type C:\\temp\\references\\missing.md`',
      '`type \\\\server\\share\\missing.md`',
      '`C:external.txt`',
      '`%SKILL_ROOT%\\references\\missing.md`',
    ].join('\n'));

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('does not exempt a Windows environment placeholder embedded in an inline local path', async () => {
    const skillRoot = await createRuntimeSkill('`type assets/%NAME%.svg`\n');

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'inline-command target "assets/%NAME%.svg"',
    );
  });

  it('keeps known core absolute and relative traversal inline paths in the local gate', async () => {
    const absoluteSkillRoot = await createRuntimeSkill('`cat /references/missing.md`\n');
    await expect(validateRuntimeSkillClosure(absoluteSkillRoot)).rejects.toThrow(
      'inline-command target "/references/missing.md"',
    );

    const traversalSkillRoot = await createRuntimeSkill('`cat ..\\outside.md`\n');
    await expect(validateRuntimeSkillClosure(traversalSkillRoot)).rejects.toThrow(
      'inline-command target "..\\\\outside.md"',
    );

    const nestedTraversalSkillRoot = await createRuntimeSkill('`cat notes/../outside.md`\n');
    await expect(validateRuntimeSkillClosure(nestedTraversalSkillRoot)).rejects.toThrow(
      'inline-command target "notes/../outside.md"',
    );
  });

  it('rejects missing Markdown resources with the skill key and lexical target', async () => {
    const skillRoot = await createRuntimeSkill('[missing](references/missing.md)\n');

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'skill "demo-skill" markdown-link target "references/missing.md"',
    );
  });

  it('rejects missing core resources named in plain Agent-facing text', async () => {
    const skillRoot = await createRuntimeSkill(
      'Read references/missing-policy.md before deciding.\n',
    );

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'skill "demo-skill" plain-text target "references/missing-policy.md"',
    );
  });

  it('rejects a missing runtime dependency reached through a reference', async () => {
    const skillRoot = await createRuntimeSkill(
      '[guide](references/guide.md)\n',
      {
        'references/guide.md': 'Run `node scripts/missing.mjs`.\n',
      },
    );

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'skill "demo-skill" inline-command target "scripts/missing.mjs" from "references/guide.md"',
    );
  });

  it('terminates safely when reachable Agent-facing references form a cycle', async () => {
    const skillRoot = await createRuntimeSkill(
      '[guide](references/guide.md)\n',
      {
        'references/guide.md': '[details](details.md)\n',
        'references/details.md': '[guide](guide.md)\n',
      },
    );

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it.each([
    ['root file', '[policy](POLICY.md)', 'POLICY.md'],
    ['nested file', '[guide](sub/guide.md)', 'sub/guide.md'],
  ])('rejects a missing ordinary relative Markdown %s', async (
    _name,
    content,
    lexicalTarget,
  ) => {
    const skillRoot = await createRuntimeSkill(`${content}\n`);

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      `skill "demo-skill" markdown-link target ${JSON.stringify(lexicalTarget)}`,
    );
  });

  it('accepts existing ordinary relative Markdown files', async () => {
    const skillRoot = await createRuntimeSkill(
      '[policy](POLICY.md)\n[guide](sub/guide.md)\n',
      {
        'POLICY.md': 'policy\n',
        'sub/guide.md': 'guide\n',
      },
    );

    await expect(validateRuntimeSkillClosure(skillRoot)).resolves.toBeUndefined();
  });

  it('rejects missing providers referenced by inline commands', async () => {
    const skillRoot = await createRuntimeSkill('`node providers/missing.mjs`\n');

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'skill "demo-skill" inline-command target "providers/missing.mjs"',
    );
  });

  it.each([
    ['parent traversal', '[unsafe](../outside.md)', '../outside.md'],
    ['absolute path', '[unsafe](/references/outside.md)', '/references/outside.md'],
    ['backslash path', '[unsafe](references\\outside.md)', 'references\\outside.md'],
  ])('rejects %s references', async (_name, content, lexicalTarget) => {
    const skillRoot = await createRuntimeSkill(`${content}\n`);

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      `skill "demo-skill" markdown-link target ${JSON.stringify(lexicalTarget)}`,
    );
  });

  it('rejects directory targets because runtime references must resolve to regular files', async () => {
    const skillRoot = await createRuntimeSkill('[directory](references/)\n', {
      'references/guide.md': 'guide\n',
    });

    await expect(validateRuntimeSkillClosure(skillRoot)).rejects.toThrow(
      'target "references/" is not a regular file',
    );
  });

  it.runIf(process.platform !== 'win32')(
    'rejects final and intermediate symbolic links without exposing their referents',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-skill-symlink-'));
      tempDirs.push(root);
      const outsideRoot = path.join(root, 'private-referent');
      await fs.outputFile(path.join(outsideRoot, 'secret.md'), 'secret\n', 'utf8');

      const finalLinkSkill = await createRuntimeSkill('[guide](references/guide.md)\n');
      await fs.ensureDir(path.join(finalLinkSkill, 'references'));
      await fs.symlink(
        path.join(outsideRoot, 'secret.md'),
        path.join(finalLinkSkill, 'references', 'guide.md'),
      );
      const finalLinkError = await validateRuntimeSkillClosure(finalLinkSkill).catch(
        (error: unknown) => error,
      );
      expect(finalLinkError).toBeInstanceOf(Error);
      expect((finalLinkError as Error).message).toContain('symbolic link');
      expect((finalLinkError as Error).message).not.toContain('private-referent');

      const intermediateLinkSkill = await createRuntimeSkill('[guide](references/guide.md)\n');
      await fs.symlink(outsideRoot, path.join(intermediateLinkSkill, 'references'));
      const intermediateLinkError = await validateRuntimeSkillClosure(intermediateLinkSkill).catch(
        (error: unknown) => error,
      );
      expect(intermediateLinkError).toBeInstanceOf(Error);
      expect((intermediateLinkError as Error).message).toContain('symbolic link');
      expect((intermediateLinkError as Error).message).not.toContain('private-referent');
    },
  );

  it('makes the real bundle path fail before returning a missing Skill resource', async () => {
    const repoRoot = await makeTempRepo();
    const skillPath = path.join(
      repoRoot,
      'plugins',
      'git-commit',
      'skills',
      'commit',
      'SKILL.md',
    );
    await fs.appendFile(skillPath, '\n[missing projection](references/projected.md)\n', 'utf8');

    await expect(createSyntheticEmbeddedRoot(repoRoot)).rejects.toThrow(
      'target "references/projected.md"',
    );
  });

  it('rechecks final projected target bytes against recorded provenance', async () => {
    const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-projection-freshness-'));
    tempDirs.push(outputRoot);
    const targetPath = path.join(
      outputRoot,
      'codex',
      'skills',
      'demo',
      'references',
      'projected.json',
    );
    await fs.outputFile(targetPath, 'projected\n', 'utf8');
    const digest = 'sha256:997d78afe9decd97dc223f43ac067dd28b1ed16ff2d5a9c83afc52ff517f7520';
    const provenance = [{
      platform: 'codex' as const,
      skill: 'demo',
      target: 'references/projected.json',
      sourceDigest: digest,
      targetDigest: digest,
    }];

    await expect(
      validateSkillRuntimeProjectionFreshness(outputRoot, provenance),
    ).resolves.toBeUndefined();

    await fs.writeFile(targetPath, 'changed\n', 'utf8');
    await expect(
      validateSkillRuntimeProjectionFreshness(outputRoot, provenance),
    ).rejects.toThrow('skill "demo" projection target "references/projected.json"');
  });
});
