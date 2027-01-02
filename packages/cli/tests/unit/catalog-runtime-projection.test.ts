import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { resolveBundlePlatformRoot } from '@lesliechan721/aw-plugin-core/manifest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  bundleLocalPlugin,
  type PluginStagingRunner,
} from '../../src/generators/local-plugin.js';
import { createCatalogRuntimeImportResolver } from '../../src/utils/catalog-runtime-projection.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { computeAwCapabilitySetDigest, readPluginManifest, resolvePluginRequirements } from '../../src/utils/manifest.js';
import type { PluginMeta } from '../../src/types.js';
import { expectNoPathLeak } from '../helpers/no-path-leak.js';

const tempRoots: string[] = [];

async function createPlugin(options: {
  root: string;
  name: string;
  platforms?: string[];
  buildConfig?: Record<string, unknown>;
  scripts?: Record<string, unknown>;
  artifacts?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
  omitNativeSkills?: boolean;
  files?: Record<string, string>;
}): Promise<PluginMeta> {
  const pluginRoot = path.join(options.root, options.name);
  await fs.ensureDir(path.join(pluginRoot, '.agents-plugin'));
  await fs.writeJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), {
    schemaVersion: 4,
    name: options.name,
    version: '0.1.0',
    description: options.name,
    platforms: options.platforms ?? ['codex', 'claude'],
    ...(!options.omitNativeSkills ? { skills: './skills' } : {}),
    marketplace: {
      category: 'workflow',
      strict: true,
      policy: {
        installation: 'AVAILABLE',
        authentication: 'ON_INSTALL',
      },
    },
    ...(options.buildConfig ? { buildConfig: options.buildConfig } : {}),
    ...((options.scripts || options.artifacts) ? { scripts: { ...options.scripts, ...(options.artifacts ? { artifacts: { render: { runner: 'node', path: './render.mjs' } } } : {}) } } : {}),
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.extensions ? { extensions: options.extensions } : {}),
  }, { spaces: 2 });
  if (!options.omitNativeSkills) {
    await fs.outputFile(path.join(pluginRoot, 'skills', 'demo', 'README.md'), '# Demo\n');
    await fs.outputFile(path.join(pluginRoot, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\n');
    await fs.outputFile(path.join(pluginRoot, 'skills', 'demo', 'agents', 'openai.yaml'), 'interface:\n  display_name: Demo\n');
  }
  if (options.artifacts) await fs.outputFile(path.join(pluginRoot, 'render.mjs'), 'console.log(JSON.stringify({schemaVersion:3,components:[],omitted:[],unmet:[]}));\n');
  for (const [relativePath, content] of Object.entries(options.files ?? {})) {
    await fs.outputFile(path.join(pluginRoot, relativePath), content);
  }
  return readPluginManifest(pluginRoot);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => fs.remove(root)));
});
describe('catalog runtime projection', () => {
  it('validates Portable generated source and final closure without a Native target', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-portable-generated-runtime-'));
    tempRoots.push(root);
    const plugin = await createPlugin({
      root,
      name: 'portable-generated-runtime',
      platforms: ['generic'],
      buildConfig: {
        generatedSkillRuntimeFiles: [{
          skill: 'demo',
          target: 'references/generated.md',
          platforms: ['generic'],
        }],
      },
      scripts: { node: { build: { runner: 'node', path: './build.mjs' } } },
      files: {
        'build.mjs': 'export {};\n',
        'skills/demo/SKILL.md': '---\nname: demo\ndescription: demo\n---\n[generated](references/generated.md)\n',
        'skills/demo/README.md': '# Demo\n',
      },
    });
    const runner: PluginStagingRunner = {
      async installPackageRoot() {},
      async runNodeBuild({ pluginRoot }) {
        await fs.outputFile(
          path.join(pluginRoot, 'skills', 'demo', 'references', 'generated.md'),
          '[nested](nested.md)\n',
        );
      },
    };

    await expect(bundleLocalPlugin(plugin, path.join(root, 'portable-final'), {
      buildMode: 'staging',
      stagingRunner: runner,
    })).rejects.toThrow('markdown-link target "nested.md"');
  });

  it('requires every declared generated Skill file in the final bundle', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-generated-skill-runtime-'));
    tempRoots.push(root);
    const plugin = await createPlugin({
      root,
      name: 'generated-runtime',
      buildConfig: {
        generatedSkillRuntimeFiles: [{
          skill: 'demo',
          target: 'references/generated.md',
        }],
      },
      scripts: { node: { build: { runner: 'node', path: './build.mjs' } } },
      files: {
        'build.mjs': 'export {};\n',
        'skills/demo/SKILL.md': '---\nname: demo\ndescription: demo\n---\n[generated](references/generated.md)\n',
      },
    });
    const noOutputRunner: PluginStagingRunner = {
      async installPackageRoot() {},
      async runNodeBuild() {},
    };

    await expect(bundleLocalPlugin(plugin, path.join(root, 'missing-output'), {
      buildMode: 'staging',
      stagingRunner: noOutputRunner,
    })).rejects.toThrow('build did not create regular final target');

    const outputRunner: PluginStagingRunner = {
      async installPackageRoot() {},
      async runNodeBuild({ pluginRoot }) {
        await fs.outputFile(
          path.join(pluginRoot, 'skills', 'demo', 'references', 'generated.md'),
          '[nested](nested.md)\n',
        );
      },
    };
    await expect(bundleLocalPlugin(plugin, path.join(root, 'nested-missing'), {
      buildMode: 'staging',
      stagingRunner: outputRunner,
    })).rejects.toThrow('markdown-link target "nested.md"');
  });

  it.each(['template', 'runtime-file'] as const)('freezes Agent requirements introduced by a %s on one platform into every receipt', async (producer) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-materialized-agent-reference-'));
    tempRoots.push(root);
    const ref = '{{aw.agent:auditor}}';
    const capability = 'aw.skill-agent-placeholder.v1';
    const target = 'skills/demo/references/agent.md';
    const plugin = await createPlugin({
      root, name: 'agent-consumer', platforms: ['codex', 'generic'],
      extensions: { agents: [{ name: 'auditor', prompt: 'Check.', description: 'Audit.' }] },
      buildConfig: producer === 'template'
        ? { templates: { include: [target], vars: { target: { codex: '', generic: ref } } },
          fileRules: { codex: { include: [], exclude: [target] } } }
        : { skillRuntimeFiles: [{ skill: 'demo', target: 'references/agent.md', platforms: ['generic'], source: './input.md' }] },
      files: producer === 'template' ? { [target]: '{{target}}' } : { 'input.md': ref },
    });
    const sourceRequirements = await resolvePluginRequirements({ pluginRoot: plugin.rootDir, manifest: plugin.manifest, implementedCapabilities: [] });
    expect(sourceRequirements.effective).not.toContain(capability);
    const bundle = path.join(root, 'bundle');
    await bundleLocalPlugin(plugin, bundle);
    await expect(fs.readFile(path.join(bundle, 'generic', target), 'utf8')).resolves.toBe(ref);
    const effective = (await fs.readJson(path.join(bundle, '.agents-plugin/plugin.json'))).requires.aw.capabilities;
    expect(effective).toContain(capability);
    for (const platform of ['codex', 'generic'] as const) {
      const resolved = await resolveBundlePlatformRoot(bundle, platform, plugin.manifest);
      expect(await fs.readJson(path.join(resolved.skillsRoot!, 'demo/aw-plugin-requirements.json'))).toMatchObject({
        requiredCapabilities: effective, digest: computeAwCapabilitySetDigest(effective),
      });
    }
    if (producer === 'template') plugin.manifest.buildConfig!.templates!.vars!.target!.generic = '{{aw.agent:';
    else await fs.writeFile(path.join(plugin.rootDir, 'input.md'), '{{aw.agent:');
    await expect(bundleLocalPlugin(plugin, path.join(root, 'invalid'))).rejects.toThrow(/^agentReferenceInvalid/u);
  });

  it('propagates used Skill runtime export capabilities to the bundle, Catalog entry, and every Skill receipt', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-portable-runtime-projection-'));
    tempRoots.push(root);
    const provider = await createPlugin({
      root,
      name: 'portable-provider',
      platforms: ['codex', 'claude', 'generic'],
      buildConfig: { runtimeExports: [{
        name: 'registry', source: './registry.json',
        requires: { aw: { capabilities: ['aw.review-inspection.v3'] } },
      }] },
      files: { 'registry.json': '{"portable":true}\n' },
    });
    const consumer = await createPlugin({
      root,
      name: 'portable-consumer',
      platforms: ['codex', 'claude', 'generic'],
      artifacts: {
        configKeys: [],
        scopes: ['user'],
        runtimeImports: [{ name: 'registry', plugin: 'portable-provider', export: 'registry' }],
      },
      buildConfig: {
        skillRuntimeFiles: [{
          skill: 'demo',
          target: 'references/registry.json',
          platforms: ['generic'],
          import: { plugin: 'portable-provider', export: 'registry' },
        }],
      },
      files: {
        'skills/demo/SKILL.md': '---\nname: demo\ndescription: portable demo\n---\n',
        'skills/demo/README.md': '# Portable demo\n',
      },
    });
    const outputRoot = path.join(root, 'portable-bundle');
    const result = await bundleLocalPlugin(consumer, outputRoot, {
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    });

    await expect(fs.readFile(
      path.join(outputRoot, 'generic', 'skills', 'demo', 'references', 'registry.json'),
      'utf8',
    )).resolves.toBe('{"portable":true}\n');
    expect(result.runtimeProjection.skillRuntimeFiles).toMatchObject([{
      platform: 'generic',
      distribution: 'agent-skills',
      provider: 'portable-provider',
      requiredCapabilities: ['aw.review-inspection.v3'],
      capabilitySetDigest: expect.stringMatching(/^sha256:/u),
    }]);
    const bundleManifest = await fs.readJson(path.join(outputRoot, '.agents-plugin', 'plugin.json'));
    expect(consumer.manifest.requires?.aw.capabilities ?? []).not.toContain('aw.review-inspection.v3');
    expect(bundleManifest.requires.aw.capabilities).toContain('aw.review-inspection.v3');
    const resolvedImport = bundleManifest.artifacts.runtimeImports[0].resolved;
    expect(resolvedImport).toMatchObject({
      providerPluginId: 'portable-provider',
      source: './registry.json',
      requiredCapabilities: ['aw.review-inspection.v3'],
      capabilitySetDigest: expect.stringMatching(/^sha256:/u),
    });
    await expect(fs.readFile(path.join(outputRoot, resolvedImport.path), 'utf8'))
      .resolves.toBe('{"portable":true}\n');
    const bundledPlugin = await readPluginManifest(outputRoot, { mode: 'bundle' });
    await expect(createCatalogManifestV7Entry(bundledPlugin, outputRoot))
      .resolves.toMatchObject({
        requires: { aw: { capabilities: expect.arrayContaining(['aw.review-inspection.v3']) } },
      });
    await expect(fs.readJson(path.join(outputRoot, 'skills/demo/aw-plugin-requirements.json'))).resolves.toMatchObject({
      requiredCapabilities: expect.arrayContaining(['aw.review-inspection.v3']),
    });
  });

  it('propagates artifact runtime import capabilities without a Skill runtime import', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-artifact-runtime-capability-'));
    tempRoots.push(root);
    const provider = await createPlugin({
      root,
      name: 'artifact-provider',
      platforms: ['generic'],
      buildConfig: { runtimeExports: [{
        name: 'registry', source: './registry.json',
        requires: { aw: { capabilities: ['aw.review-inspection.v3'] } },
      }] },
      files: { 'registry.json': '{}\n' },
    });
    const consumer = await createPlugin({
      root,
      name: 'artifact-consumer',
      platforms: ['generic'],
      artifacts: {
        configKeys: [],
        scopes: ['user'],
        runtimeImports: [{ name: 'registry', plugin: 'artifact-provider', export: 'registry' }],
      },
    });
    const outputRoot = path.join(root, 'artifact-bundle');

    await bundleLocalPlugin(consumer, outputRoot, {
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    });

    const bundleManifest = await fs.readJson(path.join(outputRoot, '.agents-plugin', 'plugin.json'));
    expect(bundleManifest.requires.aw.capabilities).toContain('aw.review-inspection.v3');
    expect(bundleManifest.artifacts.runtimeImports[0].resolved)
      .toMatchObject({ requiredCapabilities: ['aw.review-inspection.v3'] });
  });

  it('rejects removed CLI virtual capability providers', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-cli-virtual-projection-'));
    tempRoots.push(root);
    await expect(createPlugin({
      root,
      name: 'consumer',
      buildConfig: {
        buildImports: [{
          plugin: '@aw/cli',
          export: 'skill-frontmatter-capabilities',
          env: 'AW_PLUGIN_IMPORT_FRONTMATTER',
        }],
      },
      scripts: { node: { build: { runner: 'node', path: './build.mjs' } } },
      files: { 'build.mjs': 'export {};\n' },
    })).rejects.toThrow('unknown reserved provider "@aw/cli"');
  });

  it('rejects the removed Eval virtual runtime provider', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-eval-virtual-projection-'));
    tempRoots.push(root);
    const consumer = await createPlugin({ root, name: 'consumer' });
    const resolver = createCatalogRuntimeImportResolver([consumer]);

    await expect(resolver.resolve({
      consumer,
      reference: { plugin: '@aw/agent-skill-eval', export: 'case-corpus-digest' },
      purpose: 'build',
    })).rejects.toThrow('unknown reserved provider "@aw/agent-skill-eval"');
  });

  it('injects read-only catalog build imports and projects own and provider bytes with provenance', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-projection-'));
    tempRoots.push(root);
    const provider = await createPlugin({
      root,
      name: 'provider',
      buildConfig: {
        runtimeExports: [
          {
            name: 'registry', source: './registry.json',
            requires: { aw: { capabilities: [] } },
          },
          {
            name: 'build-input', source: './registry.json',
            requires: { aw: { capabilities: ['aw.future-feature.v3'] } },
          },
        ],
      },
      files: { 'registry.json': '{"provider":1}\n' },
    });
    const consumer = await createPlugin({
      root,
      name: 'consumer',
      buildConfig: {
        cacheable: true,
        buildImports: [{
          plugin: 'provider',
          export: 'build-input',
          env: 'AW_PLUGIN_IMPORT_REGISTRY',
        }],
        skillRuntimeFiles: [
          { skill: 'demo', target: 'references/provider.json', import: { plugin: 'provider', export: 'registry' } },
          { skill: 'demo', target: 'assets/generated.txt', source: './generated.txt' },
        ],
      },
      scripts: {
        node: { build: { runner: 'node', path: './build.mjs' } },
      },
      files: { 'build.mjs': 'export {};\n' },
    });
    let receivedImportPath = '';
    const runner: PluginStagingRunner = {
      async installPackageRoot() {},
      async runNodeBuild({ pluginRoot, env }) {
        receivedImportPath = env.AW_PLUGIN_IMPORT_REGISTRY ?? '';
        expect(path.isAbsolute(receivedImportPath)).toBe(true);
        expect(await fs.readFile(receivedImportPath, 'utf8')).toMatch(/^\{"provider":\d\}\n$/u);
        expect((await fs.stat(receivedImportPath)).mode & 0o222).toBe(0);
        await fs.writeFile(path.join(pluginRoot, 'generated.txt'), 'generated\n');
      },
    };
    const outputRoot = path.join(root, 'bundle');
    const result = await bundleLocalPlugin(consumer, outputRoot, {
      buildMode: 'staging',
      stagingRunner: runner,
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    });

    expect(receivedImportPath).not.toBe('');
    await expect(fs.readFile(path.join(outputRoot, 'skills', 'demo', 'references', 'provider.json'), 'utf8'))
      .resolves.toBe('{"provider":1}\n');
    await expect(fs.readFile(path.join(outputRoot, 'skills', 'demo', 'assets', 'generated.txt'), 'utf8'))
      .resolves.toBe('generated\n');
    expect(result.runtimeProjection.buildImports).toMatchObject([{
      provider: 'provider',
      name: 'build-input',
      requiredCapabilities: ['aw.future-feature.v3'],
    }]);
    expect(result.runtimeProjection.skillRuntimeFiles).toHaveLength(4);
    for (const entry of result.runtimeProjection.skillRuntimeFiles) {
      expect(entry.targetDigest).toBe(entry.sourceDigest);
    }
    expectNoPathLeak(result.runtimeProjection, root);
    const runtimeManifest = await fs.readJson(path.join(outputRoot, '.agents-plugin', 'plugin.json'));
    expect(runtimeManifest.buildConfig?.buildImports).toBeUndefined();
    expect(runtimeManifest.buildConfig?.skillRuntimeFiles).toBeUndefined();
    expect(runtimeManifest.buildConfig?.cacheable).toBeUndefined();
    expect(runtimeManifest.requires.aw.capabilities).not.toContain('aw.future-feature.v3');

    await fs.writeFile(path.join(provider.rootDir, 'registry.json'), '{"provider":2}\n');
    const changedResult = await bundleLocalPlugin(consumer, path.join(root, 'changed-bundle'), {
      buildMode: 'staging',
      stagingRunner: runner,
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    });
    expect(changedResult.runtimeProjection.skillRuntimeFiles[0]?.sourceDigest)
      .not.toBe(result.runtimeProjection.skillRuntimeFiles[0]?.sourceDigest);
    await expect(fs.readFile(
      path.join(root, 'changed-bundle', 'skills', 'demo', 'references', 'provider.json'),
      'utf8',
    )).resolves.toBe('{"provider":2}\n');
  });

  it('changes final requirements and Catalog identity when export metadata changes without byte changes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-metadata-identity-'));
    tempRoots.push(root);
    const provider = await createPlugin({
      root,
      name: 'metadata-provider',
      buildConfig: { runtimeExports: [{
        name: 'registry', source: './registry.json',
        requires: { aw: { capabilities: [] } },
      }] },
      files: { 'registry.json': '{"stable":true}\n' },
    });
    const consumer = await createPlugin({
      root,
      name: 'metadata-consumer',
      buildConfig: { skillRuntimeFiles: [{
        skill: 'demo',
        target: 'references/registry.json',
        import: { plugin: 'metadata-provider', export: 'registry' },
      }] },
    });
    const firstRoot = path.join(root, 'first-bundle');
    const first = await bundleLocalPlugin(consumer, firstRoot, {
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    });
    const firstBundlePlugin = await readPluginManifest(firstRoot, { mode: 'bundle' });
    const firstEntry = await createCatalogManifestV7Entry(firstBundlePlugin, firstRoot);

    const providerManifestPath = path.join(provider.rootDir, '.agents-plugin', 'plugin.json');
    const providerManifest = await fs.readJson(providerManifestPath);
    providerManifest.buildConfig.runtimeExports[0].requires.aw.capabilities = [
      'aw.review-inspection.v3',
    ];
    await fs.writeJson(providerManifestPath, providerManifest, { spaces: 2 });
    const changedProvider = await readPluginManifest(provider.rootDir);
    const secondRoot = path.join(root, 'second-bundle');
    const second = await bundleLocalPlugin(consumer, secondRoot, {
      runtimeResolver: createCatalogRuntimeImportResolver([changedProvider, consumer]),
    });
    const secondBundlePlugin = await readPluginManifest(secondRoot, { mode: 'bundle' });
    const secondEntry = await createCatalogManifestV7Entry(secondBundlePlugin, secondRoot);

    expect(second.runtimeProjection.skillRuntimeFiles[0]?.sourceDigest)
      .toBe(first.runtimeProjection.skillRuntimeFiles[0]?.sourceDigest);
    expect(second.runtimeProjection.skillRuntimeFiles[0]?.capabilitySetDigest)
      .not.toBe(first.runtimeProjection.skillRuntimeFiles[0]?.capabilitySetDigest);
    expect(firstBundlePlugin.manifest.requires?.aw.capabilities ?? [])
      .not.toContain('aw.review-inspection.v3');
    expect(secondBundlePlugin.manifest.requires?.aw.capabilities ?? [])
      .toContain('aw.review-inspection.v3');
    expect(secondEntry.manifestDigest).not.toBe(firstEntry.manifestDigest);
    expect(secondEntry.contentDigest).not.toBe(firstEntry.contentDigest);
  });

  it('blocks an unsupported propagated capability before completing a bundle', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-unsupported-'));
    tempRoots.push(root);
    const provider = await createPlugin({
      root,
      name: 'future-provider',
      buildConfig: { runtimeExports: [{
        name: 'registry', source: './registry.json',
        requires: { aw: { capabilities: ['aw.future-feature.v3'] } },
      }] },
      files: { 'registry.json': '{}\n' },
    });
    const consumer = await createPlugin({
      root,
      name: 'future-consumer',
      buildConfig: { skillRuntimeFiles: [{
        skill: 'demo',
        target: 'references/registry.json',
        import: { plugin: 'future-provider', export: 'registry' },
      }] },
    });
    const outputRoot = path.join(root, 'unsupported-bundle');

    await expect(bundleLocalPlugin(consumer, outputRoot, {
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    })).rejects.toMatchObject({
      code: 'awCapabilityUnsupported',
      missingCapabilities: ['aw.future-feature.v3'],
    });
    await expect(fs.pathExists(outputRoot)).resolves.toBe(false);
  });

  it.each(['provider'] as const)(
    'rejects a %s build import that changes during a successful build and removes partial state',
    async (providerKind) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-build-import-toctou-'));
      tempRoots.push(root);
      const provider = await createPlugin({
        root,
        name: 'provider',
        buildConfig: {
          runtimeExports: [{
            name: 'registry', source: './registry.json',
            requires: { aw: { capabilities: [] } },
          }],
        },
        files: { 'registry.json': '{"version":"a"}\n' },
      });
      const canonicalSource = path.join(provider.rootDir, 'registry.json');
      const consumer = await createPlugin({
        root,
        name: 'consumer',
        buildConfig: {
          buildImports: [{
            plugin: providerKind,
            export: 'registry',
            env: 'AW_PLUGIN_IMPORT_REGISTRY',
          }],
        },
        scripts: { node: { build: { runner: 'node', path: './build.mjs' } } },
        files: { 'build.mjs': 'export {};\n' },
      });
      let stagingPluginRoot = '';
      const runner: PluginStagingRunner = {
        async installPackageRoot() {},
        async runNodeBuild({ pluginRoot, env }) {
          stagingPluginRoot = pluginRoot;
          await expect(fs.readFile(env.AW_PLUGIN_IMPORT_REGISTRY!, 'utf8'))
            .resolves.toBe('{"version":"a"}\n');
          await fs.writeFile(canonicalSource, '{"version":"b"}\n');
        },
      };
      const outputRoot = path.join(root, 'bundle');
      await fs.outputFile(path.join(outputRoot, 'stale.txt'), 'stale\n');

      await expect(bundleLocalPlugin(consumer, outputRoot, {
        buildMode: 'staging',
        stagingRunner: runner,
        runtimeResolver: createCatalogRuntimeImportResolver(
          [provider, consumer],
        ),
      })).rejects.toThrow('changed during build import projection');
      await expect(fs.pathExists(outputRoot)).resolves.toBe(false);
      await expect(fs.pathExists(stagingPluginRoot)).resolves.toBe(false);
    },
  );

  it.each(['provider import', 'own source'] as const)(
    'rejects a %s that changes between platform projections and removes the partial bundle',
    async (sourceKind) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-projection-toctou-'));
      tempRoots.push(root);
      const provider = sourceKind === 'provider import'
        ? await createPlugin({
            root,
            name: 'provider',
            buildConfig: {
              runtimeExports: [{
                name: 'registry', source: './registry.json',
                requires: { aw: { capabilities: [] } },
              }],
            },
            files: { 'registry.json': '{"version":"a"}\n' },
          })
        : undefined;
      const consumer = await createPlugin({
        root,
        name: 'consumer',
        buildConfig: {
          skillRuntimeFiles: [{
            skill: 'demo',
            target: 'references/registry.json',
            ...(provider
              ? { import: { plugin: 'provider', export: 'registry' } }
              : { source: './registry.json' }),
          }],
        },
        ...(!provider ? { files: { 'registry.json': '{"version":"a"}\n' } } : {}),
      });
      const canonicalSource = path.join(provider?.rootDir ?? consumer.rootDir, 'registry.json');
      const outputRoot = path.join(root, 'bundle');
      const firstProjectionTarget = path.join(
        outputRoot,
        'claude',
        'skills',
        'demo',
        'references',
        'registry.json',
      );
      const copyFile = fs.copyFile.bind(fs);
      vi.spyOn(fs, 'copyFile').mockImplementation(async (...args) => {
        await copyFile(...args);
        if (path.normalize(String(args[1])) === firstProjectionTarget) {
          await fs.writeFile(canonicalSource, '{"version":"b"}\n', 'utf8');
        }
      });

      await expect(bundleLocalPlugin(consumer, outputRoot, {
        ...(provider
          ? { runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]) }
          : {}),
      })).rejects.toThrow('changed during runtime Skill projection');
      await expect(fs.pathExists(outputRoot)).resolves.toBe(false);
    },
  );

  it('fails closed for missing resolver, target collisions, provider platform gaps, and symlink exports', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-projection-fail-'));
    tempRoots.push(root);
    const provider = await createPlugin({
      root,
      name: 'provider',
      platforms: ['codex'],
      buildConfig: { runtimeExports: [{
        name: 'registry', source: './registry.json',
        requires: { aw: { capabilities: [] } },
      }] },
      files: { 'registry.json': '{}\n' },
    });
    const consumer = await createPlugin({
      root,
      name: 'consumer',
      buildConfig: {
        skillRuntimeFiles: [{
          skill: 'demo',
          target: 'references/registry.json',
          import: { plugin: 'provider', export: 'registry' },
        }],
      },
    });

    await expect(bundleLocalPlugin(consumer, path.join(root, 'no-resolver')))
      .rejects.toThrow('catalog runtime import resolver is required');
    await expect(bundleLocalPlugin(consumer, path.join(root, 'platform-gap'), {
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    })).rejects.toThrow('unavailable for platform "claude"');

    await fs.outputFile(path.join(consumer.rootDir, 'skills', 'demo', 'references', 'registry.json'), 'existing\n');
    await expect(bundleLocalPlugin(consumer, path.join(root, 'collision'), {
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    })).rejects.toThrow('staged Skill already contains');

    await fs.remove(path.join(consumer.rootDir, 'skills', 'demo', 'references'));
    await fs.ensureDir(path.join(root, 'outside-references'));
    await fs.symlink(
      path.join(root, 'outside-references'),
      path.join(consumer.rootDir, 'skills', 'demo', 'references'),
    );
    await expect(bundleLocalPlugin(consumer, path.join(root, 'target-symlink'), {
      runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]),
    })).rejects.toThrow();

    const linkProviderRoot = path.join(root, 'link-provider');
    await fs.copy(provider.rootDir, linkProviderRoot);
    await fs.remove(path.join(linkProviderRoot, 'registry.json'));
    await fs.symlink(path.join(provider.rootDir, 'registry.json'), path.join(linkProviderRoot, 'registry.json'));
    await expect(readPluginManifest(linkProviderRoot)).rejects.toThrow('symbolic links are not supported');
  });

  it('expands shared-prefix sourceDir entries, applies skillIncludes with freshness provenance, and enforces post-expansion strict checks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-static-assembly-bundle-'));
    tempRoots.push(root);
    const plugin = await createPlugin({
      root,
      name: 'static-assembled',
      platforms: ['codex', 'generic'],
      buildConfig: {
        fileRules: {
          generic: { include: [], exclude: ['skills/*/agents/**'] },
        },
        skillIncludes: {
          'rules-a': { source: './shared/rules-a.md' },
          'rules-b': { source: './shared/rules-b.md' },
          playbook: { source: './shared/playbook.md', stripLeadingHeading: true },
        },
        skillRuntimeFiles: [
          { skill: 'demo', target: 'principles', sourceDir: './shared/principles/design' },
          { skill: 'demo', target: 'principles', sourceDir: './shared/principles/execution' },
          { skill: 'demo', target: 'playbooks/main.md', source: './shared/main-playbook.md' },
        ],
      },
      files: {
        'skills/demo/SKILL.md': [
          '---',
          'name: demo',
          'description: static assembled demo',
          '---',
          '',
          '| Rule | Ref |',
          '| --- | --- |',
          '{{aw.include:rules-a}}',
          '{{aw.include:rules-b}}',
          '',
          '{{aw.include:playbook}}',
          '',
          'See `playbooks/main.md`, `principles/design-a.md`, and `principles/exec-b.md`.',
          '',
        ].join('\n'),
        'shared/rules-a.md': '| A | `principles/design-a.md` |\n',
        'shared/rules-b.md': '| B | `principles/exec-b.md` |\n',
        'shared/playbook.md': '# Playbook Heading\n\n## Phase 1\nRun safely.\n',
        'shared/main-playbook.md': '# Main Playbook\n\n{{aw.include:playbook}}\n',
        'shared/principles/design/design-a.md': '# Design A\n',
        'shared/principles/execution/exec-b.md': '# Exec B\n',
      },
    });

    const outputRoot = path.join(root, 'assembled-bundle');
    const result = await bundleLocalPlugin(plugin, outputRoot, { strictRequirements: true });

    const bundleManifest = await fs.readJson(path.join(outputRoot, '.agents-plugin', 'plugin.json'));
    expect(bundleManifest.buildConfig?.skillIncludes).toBeUndefined();
    expect(bundleManifest.buildConfig?.skillRuntimeFiles).toBeUndefined();
    expect(bundleManifest.requires.aw.capabilities).toContain('aw.skill-static-assembly.v1');

    const genericResolved = await resolveBundlePlatformRoot(outputRoot, 'generic', plugin.manifest);
    const skillMd = await fs.readFile(path.join(genericResolved.skillsRoot!, 'demo', 'SKILL.md'), 'utf8');
    expect(skillMd).toContain('| A | `principles/design-a.md` |\n| B | `principles/exec-b.md` |');
    expect(skillMd).not.toContain('# Playbook Heading');
    expect(skillMd).toContain('## Phase 1\nRun safely.');
    expect(skillMd).not.toContain('{{aw.include');
    await expect(fs.pathExists(path.join(genericResolved.skillsRoot!, 'demo', 'principles', 'design-a.md'))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(genericResolved.skillsRoot!, 'demo', 'principles', 'exec-b.md'))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(genericResolved.skillsRoot!, 'demo', 'agents', 'openai.yaml'))).resolves.toBe(false);

    // Ordinary SKILL.md expanded by skillIncludes also records provenance in runtimeProjection.skillIncludes
    const skillMdProvenance = result.runtimeProjection.skillIncludes.find(
      (entry) => entry.platform === 'generic' && entry.skill === 'demo' && entry.target === 'SKILL.md',
    );
    expect(skillMdProvenance).toBeDefined();
    expect(skillMdProvenance!.includes).toEqual([
      expect.objectContaining({ id: 'playbook', source: './shared/playbook.md' }),
      expect.objectContaining({ id: 'rules-a', source: './shared/rules-a.md' }),
      expect.objectContaining({ id: 'rules-b', source: './shared/rules-b.md' }),
    ]);

    // Projected Markdown transformed by skillIncludes records separate sourceDigest vs targetDigest + transformedByIncludes
    const mainPlaybookProvenance = result.runtimeProjection.skillRuntimeFiles.find(
      (entry) => entry.platform === 'generic' && entry.target === 'playbooks/main.md',
    );
    expect(mainPlaybookProvenance).toBeDefined();
    expect(mainPlaybookProvenance!.sourceDigest).not.toBe(mainPlaybookProvenance!.targetDigest);
    expect(mainPlaybookProvenance!.transformedByIncludes).toEqual([
      expect.objectContaining({ id: 'playbook', source: './shared/playbook.md' }),
    ]);

    // Post-expansion strictRequirements rejects undeclared CLI command capability introduced by skillIncludes
    // in BOTH SKILL.md and non-SKILL.md (e.g. projected references/guide.md)
    const strictPlugin = await createPlugin({
      root,
      name: 'strict-include-cmd',
      platforms: ['codex'],
      buildConfig: {
        skillIncludes: { cmd: { source: './shared/cmd.md' } },
      },
      files: {
        'skills/demo/SKILL.md': '---\nname: demo\ndescription: strict\n---\n\n{{aw.include:cmd}}\n',
        'shared/cmd.md': '```bash\naw dev catalog publish --json\n```\n',
      },
    });
    await expect(bundleLocalPlugin(strictPlugin, path.join(root, 'strict-out'), { strictRequirements: true }))
      .rejects.toThrow(/Official strict requirements failed/u);

    const strictSubfilePlugin = await createPlugin({
      root,
      name: 'strict-include-subfile-cmd',
      platforms: ['codex'],
      buildConfig: {
        skillIncludes: { cmd: { source: './shared/cmd.md' } },
        skillRuntimeFiles: [{ skill: 'demo', target: 'references/guide.md', source: './shared/guide.md' }],
      },
      files: {
        'skills/demo/SKILL.md': '---\nname: demo\ndescription: strict subfile\n---\n\nSee `references/guide.md`.\n',
        'shared/guide.md': '# Guide\n\n{{aw.include:cmd}}\n',
        'shared/cmd.md': '```bash\naw dev catalog publish --json\n```\n',
      },
    });
    await expect(bundleLocalPlugin(strictSubfilePlugin, path.join(root, 'strict-subfile-out'), { strictRequirements: true }))
      .rejects.toThrow(/Official strict requirements failed/u);

    // Source validation and post-expansion bundle scan both reject undeclared fragment placeholders introduced by skillIncludes
    await expect(createPlugin({
      root,
      name: 'bad-include-frag-src',
      platforms: ['codex'],
      buildConfig: {
        skillIncludes: { frag: { source: './shared/frag.md' } },
      },
      files: {
        'skills/demo/SKILL.md': '---\nname: demo\ndescription: bad frag\n---\n\n{{aw.include:frag}}\n',
        'shared/frag.md': '{{aw.fragment:missing}}\n',
      },
    })).rejects.toThrow(/fragmentReferenceInvalid/u);

    const badFragPlugin = await createPlugin({
      root,
      name: 'bad-include-frag',
      platforms: ['codex'],
      buildConfig: {
        skillIncludes: { frag: { source: './shared/frag.md' } },
      },
      files: {
        'skills/demo/SKILL.md': '---\nname: demo\ndescription: bad frag\n---\n\n{{aw.include:frag}}\n',
        'shared/frag.md': 'Clean before edit.\n',
      },
    });
    await fs.writeFile(path.join(badFragPlugin.rootDir, 'shared', 'frag.md'), '{{aw.fragment:missing}}\n');
    await expect(bundleLocalPlugin(badFragPlugin, path.join(root, 'bad-frag-out')))
      .rejects.toThrow(/fragmentReferenceInvalid/u);
  });
});
