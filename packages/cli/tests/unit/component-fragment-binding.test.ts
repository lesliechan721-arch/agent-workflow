import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';
import { readPluginManifest } from '@lesliechan721/aw-plugin-core/manifest';
import { getAuthoringPlatformCapabilities } from '../../src/review/platform-profile.js';
import type { CatalogManifestV7, PluginMeta } from '../../src/types.js';
import { preparePlatformComponents } from '../../src/utils/artifact-renderer.js';
import { validateBundleLayout } from '../../src/utils/bundle-layout.js';
import { inspectCatalogSourceImpact } from '../../src/utils/catalog-source-impact.js';
import {
  createPlatformInputEvidence,
  FragmentInputEvidenceUnavailableError,
} from '../../src/utils/platform-empty-state.js';
import { writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { analyzePluginConfigMutationImpact } from '../../src/utils/plugin-config-impact.js';
import { materializePortableSkills } from '../../src/portable/materializer.js';
import { resolvePortablePluginProfileConfig } from '../../src/review/source-binding.js';
import { resolveDeployments } from '../../src/platforms/layout.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const BASE_MARKETPLACE = {
  category: 'test',
  strict: true,
  policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
} as const;

async function createFragmentFixture(options: {
  skillMarkdown?: string;
  instructionContent?: string;
  providerScript?: string;
  providerConfigKeys?: string[];
  providerSensitiveKey?: boolean;
  consumerSecretValue?: string;
  providerSecretValue?: string;
  consumerConfigValue?: string;
  providerConfigValue?: string;
  extraConsumerFragments?: Record<string, { plugin: string; provider: string; configKeys?: string[]; params?: Record<string, string> }>;
  omitConsumerFragments?: boolean;
} = {}) {
  const { layout, env } = getCurrentSourceTestIsolation();
  const workspaceRoot = path.join(layout.fixtureCwd, 'workspace');
  const providerRoot = path.join(workspaceRoot, 'plugins', 'provider-plugin');
  const consumerRoot = path.join(workspaceRoot, 'plugins', 'consumer-plugin');

  const providerConfigFields: Record<string, unknown> = {
    tone: { type: 'string', default: 'neutral' },
    ...(options.providerSensitiveKey ? { apiToken: { type: 'string', sensitive: true } } : {}),
  };
  const providerManifest: PluginMeta['manifest'] = {
    schemaVersion: 4,
    name: 'provider-plugin',
    version: '1.0.0',
    description: 'Fragment provider',
    platforms: ['codex', 'generic'],
    marketplace: BASE_MARKETPLACE,
    config: {
      schemaVersion: 5,
      fields: providerConfigFields as NonNullable<PluginMeta['manifest']['config']>['fields'],
    },
    fragmentProviders: {
      'pool-section': {
        ...(options.providerConfigKeys ? { providerConfigKeys: options.providerConfigKeys } : {}),
      },
    },
    scripts: {
      fragments: {
        render: { runner: 'node', path: './scripts/render-fragments.mjs' },
      },
    },
    requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
  };
  await fs.outputJson(path.join(providerRoot, '.agents-plugin', 'plugin.json'), providerManifest);
  await fs.outputFile(
    path.join(providerRoot, 'scripts', 'render-fragments.mjs'),
    options.providerScript ?? `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const fragments = Object.fromEntries(req.requests.map((item) => [
  item.id,
  { text: \`[\${item.provider}:\${req.platform}:\${item.configValues.pool ?? 'none'}:\${req.providerConfig.values.tone ?? 'none'}:\${item.params?.label ?? ''}]\` },
]));
process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments }));
`,
  );

  const consumerManifest: PluginMeta['manifest'] = {
    schemaVersion: 4,
    name: 'consumer-plugin',
    version: '1.0.0',
    description: 'Static fragment consumer',
    platforms: ['codex', 'generic'],
    dependencies: ['provider-plugin'],
    marketplace: BASE_MARKETPLACE,
    skills: './skills',
    ...(options.instructionContent !== undefined
      ? {
          extensions: {
            instructions: [{
              name: 'guide-rule',
              title: 'Guide Rule',
              content: options.instructionContent,
              coverage: ['main'],
            }],
          },
        }
      : {}),
    config: {
      schemaVersion: 5,
      fields: {
        pool: { type: 'string', default: 'default-pool' },
        secretKey: { type: 'string', sensitive: true },
      },
    },
    ...(options.omitConsumerFragments
      ? {}
      : {
          fragments: {
            'first-slot': {
              plugin: 'provider-plugin',
              provider: 'pool-section',
              configKeys: ['pool'],
              params: { label: 'A' },
            },
            'second-slot': {
              plugin: 'provider-plugin',
              provider: 'pool-section',
              configKeys: ['pool'],
              params: { label: 'B' },
            },
            ...(options.extraConsumerFragments ?? {}),
          },
        }),
    requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
  };
  await fs.outputJson(path.join(consumerRoot, '.agents-plugin', 'plugin.json'), consumerManifest);
  await fs.outputFile(
    path.join(consumerRoot, 'skills', 'demo', 'SKILL.md'),
    options.skillMarkdown
      ?? '---\nname: demo\ndescription: Demo skill.\n---\n\nFirst: {{aw.fragment:first-slot}}\nSecond: {{aw.fragment:second-slot}}\n',
  );
  await fs.outputFile(
    path.join(consumerRoot, 'skills', 'demo', 'README.md'),
    '# Demo Skill\n\nDemo skill documentation.\n',
  );

  const provider: PluginMeta = {
    manifest: providerManifest,
    manifestPath: path.join(providerRoot, '.agents-plugin', 'plugin.json'),
    rootDir: providerRoot,
    sourceId: 'team',
    sourceIdentity: 'sha256:' + 'a'.repeat(64),
    pluginId: 'team/provider-plugin',
  };
  const consumer: PluginMeta = {
    manifest: consumerManifest,
    manifestPath: path.join(consumerRoot, '.agents-plugin', 'plugin.json'),
    rootDir: consumerRoot,
    sourceId: 'team',
    sourceIdentity: 'sha256:' + 'a'.repeat(64),
    pluginId: 'team/consumer-plugin',
  };

  if (options.providerSecretValue !== undefined || options.providerConfigValue !== undefined) {
    await writePluginConfigStore({
      sourceId: provider.sourceId,
      sourceIdentity: provider.sourceIdentity,
      pluginName: provider.manifest.name,
      scope: 'user',
      cwd: layout.fixtureCwd,
      env,
      values: {
        ...(options.providerConfigValue !== undefined ? { tone: options.providerConfigValue } : {}),
        ...(options.providerSecretValue !== undefined ? { apiToken: options.providerSecretValue } : {}),
      },
    });
  }

  return {
    layout,
    env,
    workspaceRoot,
    provider,
    consumer,
    consumerConfig: {
      mode: 'artifact-render' as const,
      targetScope: 'user' as const,
      values: {
        pool: options.consumerConfigValue ?? 'fast-pool',
        ...(options.consumerSecretValue !== undefined ? { secretKey: options.consumerSecretValue } : {}),
      },
      sources: { pool: 'common' as const },
      issues: [],
      stores: {},
    },
  };
}

describe('runtime cross-plugin artifact fragments', () => {
  it('batches multiple fragments per provider in 1 call and substitutes Skill markdown and Instruction content', async () => {
    const fixture = await createFragmentFixture({
      instructionContent: 'Rule uses {{aw.fragment:second-slot}}.',
      providerConfigKeys: ['tone'],
      providerConfigValue: 'concise',
    });
    const onScriptExecuted = vi.fn();
    const prepared = await preparePlatformComponents({
      plugin: fixture.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill', 'instruction'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: fixture.consumerConfig,
      referencePlugins: [fixture.provider, fixture.consumer],
      cwd: fixture.layout.fixtureCwd,
      commandEnv: fixture.env,
      onScriptExecuted,
    });
    expect(onScriptExecuted).toHaveBeenCalledTimes(1);
    const skillFile = prepared.resources.files.find((entry) => entry.path === 'SKILL.md');
    expect(skillFile?.source).toBeUndefined();
    const skillText = skillFile?.bytes.toString('utf8') ?? '';
    expect(skillText).toContain('First: [pool-section:codex:fast-pool:concise:A]');
    expect(skillText).toContain('Second: [pool-section:codex:fast-pool:concise:B]');
    expect(skillText).not.toContain('{{aw.fragment');
    const instruction = prepared.expected.components.find((entry) => entry.kind === 'instruction');
    expect(instruction?.kind === 'instruction' ? instruction.content.content : '').toBe(
      'Rule uses [pool-section:codex:fast-pool:concise:B].',
    );
  });

  it('rejects frontmatter placeholders, undeclared ids, malformed placeholders, nested placeholders, key mismatch, oversize, and provider/consumer sensitive leaks', async () => {
    const frontmatter = await createFragmentFixture({
      skillMarkdown: '---\nname: demo\ndescription: "Uses {{aw.fragment:first-slot}}"\n---\nBody.\n',
    });
    await expect(preparePlatformComponents({
      plugin: frontmatter.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: frontmatter.consumerConfig,
      referencePlugins: [frontmatter.provider, frontmatter.consumer],
      cwd: frontmatter.layout.fixtureCwd,
      commandEnv: frontmatter.env,
    })).rejects.toThrow(/frontmatter/u);

    const escapedFrontmatter = await createFragmentFixture({
      skillMarkdown: '---\nname: demo\ndescription: "Uses \\x7B\\x7Baw.fragment:first-slot}}"\n---\nBody.\n',
    });
    await expect(preparePlatformComponents({
      plugin: escapedFrontmatter.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: escapedFrontmatter.consumerConfig,
      referencePlugins: [escapedFrontmatter.provider, escapedFrontmatter.consumer],
      cwd: escapedFrontmatter.layout.fixtureCwd,
      commandEnv: escapedFrontmatter.env,
    })).rejects.toThrow(/frontmatter/u);

    const undeclared = await createFragmentFixture({
      omitConsumerFragments: true,
    });
    await expect(preparePlatformComponents({
      plugin: undeclared.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: undeclared.consumerConfig,
      referencePlugins: [undeclared.provider, undeclared.consumer],
      cwd: undeclared.layout.fixtureCwd,
      commandEnv: undeclared.env,
    })).rejects.toThrow(/artifactFragmentUndeclared/u);

    const nested = await createFragmentFixture({
      providerScript: 'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: { "first-slot": { text: "{{aw.fragment:second-slot}}" }, "second-slot": { text: "ok" } } }));',
    });
    await expect(preparePlatformComponents({
      plugin: nested.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: nested.consumerConfig,
      referencePlugins: [nested.provider, nested.consumer],
      cwd: nested.layout.fixtureCwd,
      commandEnv: nested.env,
    })).rejects.toThrow(/artifactFragmentNestedPlaceholder/u);

    const mismatch = await createFragmentFixture({
      providerScript: 'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: { "first-slot": { text: "only-one" } } }));',
    });
    await expect(preparePlatformComponents({
      plugin: mismatch.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: mismatch.consumerConfig,
      referencePlugins: [mismatch.provider, mismatch.consumer],
      cwd: mismatch.layout.fixtureCwd,
      commandEnv: mismatch.env,
    })).rejects.toThrow(/artifactFragmentResponseKeysMismatch/u);

    const oversize = await createFragmentFixture({
      providerScript: 'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: { "first-slot": { text: "x".repeat(260 * 1024) }, "second-slot": { text: "ok" } } }));',
    });
    await expect(preparePlatformComponents({
      plugin: oversize.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: oversize.consumerConfig,
      referencePlugins: [oversize.provider, oversize.consumer],
      cwd: oversize.layout.fixtureCwd,
      commandEnv: oversize.env,
    })).rejects.toThrow(/artifactFragmentTooLarge/u);

    const leakedProviderSecret = await createFragmentFixture({
      providerSensitiveKey: true,
      providerSecretValue: 'super-provider-secret-999',
      providerScript: 'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: { "first-slot": { text: "leak super-provider-secret-999" }, "second-slot": { text: "ok" } } }));',
    });
    await expect(preparePlatformComponents({
      plugin: leakedProviderSecret.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: leakedProviderSecret.consumerConfig,
      referencePlugins: [leakedProviderSecret.provider, leakedProviderSecret.consumer],
      cwd: leakedProviderSecret.layout.fixtureCwd,
      commandEnv: leakedProviderSecret.env,
    })).rejects.toThrow(/artifactFragmentSensitiveConfigExposed/u);

    const leakedConsumerSecret = await createFragmentFixture({
      consumerSecretValue: 'super-consumer-secret-888',
      providerScript: 'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: { "first-slot": { text: "leak super-consumer-secret-888" }, "second-slot": { text: "ok" } } }));',
    });
    await expect(preparePlatformComponents({
      plugin: leakedConsumerSecret.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: leakedConsumerSecret.consumerConfig,
      referencePlugins: [leakedConsumerSecret.provider, leakedConsumerSecret.consumer],
      cwd: leakedConsumerSecret.layout.fixtureCwd,
      commandEnv: leakedConsumerSecret.env,
    })).rejects.toThrow(/artifactFragmentSensitiveConfigExposed/u);
  });

  it('tracks consumer fragments.configKeys and provider providerConfigKeys in config mutation impact without cascading when providerConfigKeys is empty', async () => {
    const zeroCascadeFixture = await createFragmentFixture();
    await fs.outputJson(path.join(zeroCascadeFixture.env.AW_HOME!, 'deployment-preferences.json'), {
      schemaVersion: 2,
      kind: 'aw-deployment-preferences',
      targets: ['codex', 'generic'],
      exclusions: [],
    });
    const consumerImpact = await analyzePluginConfigMutationImpact({
      plugin: zeroCascadeFixture.consumer,
      scope: 'user',
      cwd: zeroCascadeFixture.layout.fixtureCwd,
      env: zeroCascadeFixture.env,
      visibleTargets: [{ pluginName: 'consumer-plugin', pluginId: 'team/consumer-plugin', platform: 'codex', scope: 'user' }],
      visibleGenericTargets: [{ pluginId: 'team/consumer-plugin', pluginName: 'consumer-plugin', scope: 'user' }],
      mutation: { kind: 'patch', updates: { pool: 'updated-pool' } },
      referencePlugins: [zeroCascadeFixture.provider, zeroCascadeFixture.consumer],
    });
    expect(consumerImpact.impactState).toBe('known');
    expect(consumerImpact.affectedTargets.map((t) => t.pluginName)).toEqual(['consumer-plugin']);
    expect(consumerImpact.affectedGenericTargets.map((t) => t.pluginName)).toEqual(['consumer-plugin']);

    const noCascade = await analyzePluginConfigMutationImpact({
      plugin: zeroCascadeFixture.provider,
      scope: 'user',
      cwd: zeroCascadeFixture.layout.fixtureCwd,
      env: zeroCascadeFixture.env,
      visibleTargets: [{ pluginName: 'consumer-plugin', pluginId: 'team/consumer-plugin', platform: 'codex', scope: 'user' }],
      visibleGenericTargets: [{ pluginId: 'team/consumer-plugin', pluginName: 'consumer-plugin', scope: 'user' }],
      mutation: { kind: 'patch', updates: { tone: 'strict' } },
      referencePlugins: [zeroCascadeFixture.provider, zeroCascadeFixture.consumer],
    });
    expect(noCascade.impactState).toBe('known');
    expect(noCascade.affectedTargets).toEqual([]);
    expect(noCascade.affectedGenericTargets).toEqual([]);

    const cascadeFixture = await createFragmentFixture({ providerConfigKeys: ['tone'] });
    await fs.outputJson(path.join(cascadeFixture.env.AW_HOME!, 'deployment-preferences.json'), {
      schemaVersion: 2,
      kind: 'aw-deployment-preferences',
      targets: ['codex', 'generic'],
      exclusions: [],
    });
    const cascaded = await analyzePluginConfigMutationImpact({
      plugin: cascadeFixture.provider,
      scope: 'user',
      cwd: cascadeFixture.layout.fixtureCwd,
      env: cascadeFixture.env,
      visibleTargets: [{ pluginName: 'consumer-plugin', pluginId: 'team/consumer-plugin', platform: 'codex', scope: 'user' }],
      visibleGenericTargets: [{ pluginId: 'team/consumer-plugin', pluginName: 'consumer-plugin', scope: 'user' }],
      mutation: { kind: 'patch', updates: { tone: 'strict' } },
      referencePlugins: [cascadeFixture.provider, cascadeFixture.consumer],
    });
    expect(cascaded.impactState).toBe('known');
    expect(cascaded.affectedTargets.map((t) => t.pluginName)).toEqual(['consumer-plugin']);
    expect(cascaded.affectedGenericTargets.map((t) => t.pluginName)).toEqual(['consumer-plugin']);
  });

  it('folds read-only provider bundle digest into inputDigest and signals FragmentInputEvidenceUnavailableError when provider is missing', async () => {
    const fixture = await createFragmentFixture();
    const productRoot = path.join(fixture.layout.fixtureCwd, 'codex-root');
    await fs.ensureDir(productRoot);
    const resolution = await resolveDeployments({ cwd: fixture.layout.fixtureCwd, env: fixture.env }, {
      plugin: {
        sourceId: fixture.consumer.sourceId!,
        sourceIdentity: fixture.consumer.sourceIdentity!,
        pluginId: fixture.consumer.pluginId!,
        version: fixture.consumer.manifest.version,
      },
      scope: { kind: 'user' },
      operation: 'ensure',
      recoveryCandidates: [],
      discovery: {
        platform: 'codex',
        availability: 'notApplicable',
        diagnostics: [],
        installations: [{
          id: 'codex:user',
          product: 'cli',
          version: null,
          availability: 'notApplicable',
          reasonCodes: [],
          entry: { kind: 'directory', configRoot: productRoot },
        }],
      },
    });
    const binding = resolution.bindings[0]!;
    const units = resolution.renderUnits
      .filter((unit) => binding.renderUnitIds.includes(unit.id))
      .map((renderUnit) => ({
        renderUnit,
        capabilities: getAuthoringPlatformCapabilities('codex', renderUnit.renderScope.kind),
        config: fixture.consumerConfig,
      }));
    const before = await createPlatformInputEvidence({
      plugin: fixture.consumer,
      binding,
      units,
      referencePlugins: [fixture.provider, fixture.consumer],
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
    });
    await fs.appendFile(path.join(fixture.provider.rootDir, 'scripts', 'render-fragments.mjs'), '\n// updated\n');
    const after = await createPlatformInputEvidence({
      plugin: fixture.consumer,
      binding,
      units,
      referencePlugins: [fixture.provider, fixture.consumer],
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
    });
    expect(after.units.find((u) => u.output === 'package')?.inputDigest)
      .not.toBe(before.units.find((u) => u.output === 'package')?.inputDigest);

    await expect(createPlatformInputEvidence({
      plugin: fixture.consumer,
      binding,
      units,
      referencePlugins: [fixture.consumer],
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
    })).rejects.toBeInstanceOf(FragmentInputEvidenceUnavailableError);
  });

  it('validates scripts.fragments.render import closure and bundle-mode schema rules, flags bound consumers in catalog source impact, and exports static fragment plugins to generic', async () => {
    const fixture = await createFragmentFixture();
    const bundleParent = path.join(fixture.layout.fixtureCwd, 'bundle-layout-check');
    await fs.copy(fixture.provider.rootDir, path.join(bundleParent, 'plugins', 'provider-plugin'));
    await fs.outputJson(path.join(bundleParent, 'plugins', 'provider-plugin', '.codex-plugin', 'plugin.json'), {
      name: 'provider-plugin',
      version: '1.0.0',
      description: 'Fragment provider',
    });
    await fs.outputJson(path.join(bundleParent, '.claude-plugin', 'marketplace.json'), {
      name: 'aw',
      owner: { name: 'team', url: 'https://example.com/team' },
      interface: { displayName: 'Team' },
      metadata: { description: 'Team' },
      plugins: [],
    });
    await fs.outputJson(path.join(bundleParent, '.agents', 'plugins', 'marketplace.json'), {
      name: 'aw',
      owner: { name: 'team', url: 'https://example.com/team' },
      interface: { displayName: 'Team' },
      plugins: [{
        name: 'provider-plugin',
        source: './plugins/provider-plugin',
        description: 'Fragment provider',
        version: '1.0.0',
        category: 'test',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      }],
    });
    await validateBundleLayout(bundleParent);
    // Reject broken local import in scripts.fragments.render closure
    await fs.outputFile(
      path.join(bundleParent, 'plugins', 'provider-plugin', 'scripts', 'render-fragments.mjs'),
      "import './missing-helper.mjs';\n",
    );
    await expect(validateBundleLayout(bundleParent)).rejects.toThrow(/missing-helper/u);

    // Bundle layout rejects residual $ref/definitions in bundle manifest
    const badBundleRoot = path.join(fixture.layout.fixtureCwd, 'bad-bundle');
    await fs.outputJson(path.join(badBundleRoot, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      name: 'bad-bundle',
      version: '1.0.0',
      description: 'Residual definitions',
      platforms: ['codex'],
      marketplace: BASE_MARKETPLACE,
      config: {
        schemaVersion: 5,
        definitions: { item: { type: 'string' } },
        fields: { value: { $ref: '#/config/definitions/item' } },
      },
    });
    await expect(readPluginManifest(badBundleRoot, { mode: 'bundle' })).rejects.toThrow();

    // Portable generic export resolves fragments with zero unresolved placeholders
    const portable = await materializePortableSkills({
      plugins: [fixture.provider, fixture.consumer],
      pluginId: 'team/consumer-plugin',
      platform: 'generic',
      scope: 'user',
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
      inputMode: 'bundle',
    });
    try {
      const skillPath = path.join(portable.rootDir, 'skills', 'demo', 'SKILL.md');
      const content = await fs.readFile(skillPath, 'utf8');
      expect(content).toContain('[pool-section:generic:default-pool:none:A]');
      expect(content).not.toContain('{{aw.fragment');
    } finally {
      await portable.cleanup();
    }

    // Catalog source generation impact flags bound fragment consumer when provider script changes
    const snap1 = path.join(fixture.layout.fixtureCwd, 'snap1');
    const snap2 = path.join(fixture.layout.fixtureCwd, 'snap2');
    await fs.copy(fixture.provider.rootDir, path.join(snap1, 'plugins', 'provider-plugin'));
    await fs.copy(fixture.consumer.rootDir, path.join(snap1, 'plugins', 'consumer-plugin'));
    await fs.copy(snap1, snap2);
    await fs.appendFile(path.join(snap2, 'plugins', 'provider-plugin', 'scripts', 'render-fragments.mjs'), '\n// v2\n');
    const makeManifest = (digest: string): CatalogManifestV7 => ({
      schemaVersion: 7,
      catalogVersion: '1.0.0',
      channel: 'stable',
      release: { state: 'development' },
      marketplace: {
        owner: { name: 'team' },
        interface: { displayName: 'Team' },
      },
      requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
      entries: [
        {
          name: 'provider-plugin',
          version: '1.0.0',
          description: 'Provider',
          contentDigest: digest,
          dependencies: [],
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL', products: ['CODEX'] },
          requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
        },
        {
          name: 'consumer-plugin',
          version: '1.0.0',
          description: 'Consumer',
          contentDigest: 'sha256:' + 'c'.repeat(64),
          dependencies: ['provider-plugin'],
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL', products: ['CODEX'] },
          requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
        },
      ],
    });
    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
      mode: 'generation',
      currentManifest: makeManifest('sha256:' + '1'.repeat(64)),
      candidateManifest: makeManifest('sha256:' + '2'.repeat(64)),
      currentSnapshotRoot: snap1,
      candidateSnapshotRoot: snap2,
      inventory: {
        references: [{ kind: 'namespacedOwner', sourceId: 'team', pluginName: 'consumer-plugin', platform: 'codex', scope: 'user' }],
        errors: [],
      },
    });
    expect(impact.inventoryComplete).toBe(true);
    expect(impact.affectedReferences.map((ref) => ref.pluginId)).toContain('team/consumer-plugin');

    const unreadableImpact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
      mode: 'generation',
      currentManifest: makeManifest('sha256:' + '1'.repeat(64)),
      candidateManifest: makeManifest('sha256:' + '2'.repeat(64)),
      currentSnapshotRoot: path.join(fixture.layout.fixtureCwd, 'missing-snap'),
      candidateSnapshotRoot: snap2,
      inventory: {
        references: [{ kind: 'namespacedOwner', sourceId: 'team', pluginName: 'consumer-plugin', platform: 'codex', scope: 'user' }],
        errors: [],
      },
    });
    expect(unreadableImpact.inventoryComplete).toBe(false);
  });

  it('tracks fragment provider bundle and declared providerConfigKeys in portable config digests without cascading undeclared keys', async () => {
    const fixture = await createFragmentFixture({ providerConfigKeys: [] });
    const initial = await resolvePortablePluginProfileConfig({
      platform: 'generic',
      plugin: fixture.consumer,
      plugins: [fixture.provider, fixture.consumer],
      scope: 'user',
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
    });

    // Changing an undeclared provider config key must not change consumer digest.
    await writePluginConfigStore({
      sourceId: fixture.provider.sourceId,
      sourceIdentity: fixture.provider.sourceIdentity,
      logicalIdentity: fixture.provider.catalogLogicalIdentity,
      pluginName: fixture.provider.manifest.name,
      platform: 'generic',
      scope: 'user',
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
      values: { tone: 'bold' },
    });
    const afterUndeclared = await resolvePortablePluginProfileConfig({
      platform: 'generic',
      plugin: fixture.consumer,
      plugins: [fixture.provider, fixture.consumer],
      scope: 'user',
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
    });
    expect(afterUndeclared.digest).toBe(initial.digest);

    // Changing provider's fragment renderer bundle must invalidate consumer portable config digest.
    await fs.appendFile(path.join(fixture.provider.rootDir, 'scripts', 'render-fragments.mjs'), '\n// upgraded\n');
    const afterBundleUpgrade = await resolvePortablePluginProfileConfig({
      platform: 'generic',
      plugin: fixture.consumer,
      plugins: [fixture.provider, fixture.consumer],
      scope: 'user',
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
    });
    expect(afterBundleUpgrade.digest).not.toBe(initial.digest);
  });

  it('scans file-backed Skill bytes with provider secrets, handles multi-source lookup, rejects malformed prefix and omits unredacted cause', async () => {
    // A1: file-backed Skill containing a provider-sensitive token must be rejected even when provider does not echo it.
    const secret = 'prov-secret-file-leak-999';
    const leakFixture = await createFragmentFixture({
      providerSensitiveKey: true,
      providerSecretValue: secret,
      skillMarkdown: `---\nname: demo\ndescription: Static file leak test\n---\n\n${secret}\n\n{{aw.fragment:first-slot}}\n`,
    });
    await expect(preparePlatformComponents({
      plugin: leakFixture.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: leakFixture.consumerConfig,
      cwd: leakFixture.layout.fixtureCwd,
      commandEnv: leakFixture.env,
      referencePlugins: [leakFixture.provider, leakFixture.consumer],
    })).rejects.toThrow(/componentSensitiveConfigExposed/u);

    // A2: multi-source referencePlugins with foreign same-name provider before same-source provider still binds cleanly.
    const multiFixture = await createFragmentFixture();
    const foreignProvider: PluginMeta = {
      ...multiFixture.provider,
      sourceId: 'other',
      sourceIdentity: 'sha256:' + '9'.repeat(64),
      pluginId: 'other/provider-plugin',
    };
    const bound = await preparePlatformComponents({
      plugin: multiFixture.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: multiFixture.consumerConfig,
      cwd: multiFixture.layout.fixtureCwd,
      commandEnv: multiFixture.env,
      referencePlugins: [foreignProvider, multiFixture.provider, multiFixture.consumer],
    });
    expect(bound.resources.files.find((f) => f.path === 'SKILL.md')?.bytes.toString('utf8')).toContain('[pool-section:codex:');

    // A7: malformed reserved prefix without colon ({{aw.fragmentSlot}}) must fail closed.
    const malformedFixture = await createFragmentFixture({
      skillMarkdown: '---\nname: demo\ndescription: Malformed\n---\n\n{{aw.fragmentSlot}}\n',
    });
    await expect(preparePlatformComponents({
      plugin: malformedFixture.consumer,
      platform: 'codex',
      renderScope: 'user',
      kinds: ['skill'],
      capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
      config: malformedFixture.consumerConfig,
      cwd: malformedFixture.layout.fixtureCwd,
      commandEnv: malformedFixture.env,
      referencePlugins: [malformedFixture.provider, malformedFixture.consumer],
    })).rejects.toThrow(/fragmentReferenceInvalid/u);

    // A8: redacted error from extra response key echoing a secret must not expose the secret on error.cause.
    const causeSecret = 'prov-secret-extra-key-777';
    const causeFixture = await createFragmentFixture({
      providerSensitiveKey: true,
      providerSecretValue: causeSecret,
      providerScript: `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: { 'first-slot': { text: 'ok' }, ${JSON.stringify(causeSecret)}: { text: 'extra' } } }));
`,
    });
    let caught: unknown;
    try {
      await preparePlatformComponents({
        plugin: causeFixture.consumer,
        platform: 'codex',
        renderScope: 'user',
        kinds: ['skill'],
        capabilities: getAuthoringPlatformCapabilities('codex', 'user'),
        config: causeFixture.consumerConfig,
        cwd: causeFixture.layout.fixtureCwd,
        commandEnv: causeFixture.env,
        referencePlugins: [causeFixture.provider, causeFixture.consumer],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(causeSecret);
    expect((caught as Error & { cause?: unknown }).cause).toBeUndefined();
  });

  it('tracks fragment binding.provider and ignores unused declared slots in native read-only evidence, and resolves packageRoot in catalog impact', async () => {
    // A4: switching binding.provider (alpha -> beta) changes native inputDigest; adding unused slot does not.
    const fixture = await createFragmentFixture();
    const providerWithTwo: PluginMeta = {
      ...fixture.provider,
      manifest: {
        ...fixture.provider.manifest,
        fragmentProviders: {
          'pool-section': {},
          'alt-section': {},
        },
      },
    };
    const productRoot = path.join(fixture.layout.fixtureCwd, 'codex-home-a4');
    const resolved = await resolveDeployments(
      { cwd: fixture.layout.fixtureCwd, env: fixture.env },
      {
        plugin: {
          sourceId: fixture.consumer.sourceId!,
          sourceIdentity: fixture.consumer.sourceIdentity!,
          pluginId: fixture.consumer.pluginId!,
          version: fixture.consumer.manifest.version,
        },
        scope: { kind: 'user' },
        operation: 'ensure',
        recoveryCandidates: [],
        discovery: {
          platform: 'codex',
          availability: 'notApplicable',
          diagnostics: [],
          installations: [{
            id: 'codex:user',
            product: 'cli',
            version: null,
            availability: 'notApplicable',
            reasonCodes: [],
            entry: { kind: 'directory', configRoot: productRoot },
          }],
        },
      },
    );
    const binding = resolved.bindings[0]!;
    const units = resolved.renderUnits
      .filter((unit) => binding.renderUnitIds.includes(unit.id))
      .map((renderUnit) => ({
        renderUnit,
        capabilities: getAuthoringPlatformCapabilities('codex', renderUnit.renderScope.kind),
        config: fixture.consumerConfig,
      }));
    const makeEvidence = (consumer: PluginMeta) => createPlatformInputEvidence({
      plugin: consumer,
      binding,
      units,
      referencePlugins: [providerWithTwo, consumer],
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
    });
    const baseEv = await makeEvidence(fixture.consumer);
    const consumerUnusedSlot: PluginMeta = {
      ...fixture.consumer,
      manifest: {
        ...fixture.consumer.manifest,
        fragments: {
          ...fixture.consumer.manifest.fragments!,
          'unused-slot': { plugin: 'provider-plugin', provider: 'alt-section' },
        },
      },
    };
    const unusedEv = await makeEvidence(consumerUnusedSlot);
    expect(unusedEv.units).toEqual(baseEv.units);

    const consumerSwitchedProvider: PluginMeta = {
      ...fixture.consumer,
      manifest: {
        ...fixture.consumer.manifest,
        fragments: {
          'first-slot': {
            ...fixture.consumer.manifest.fragments!['first-slot']!,
            provider: 'alt-section',
          },
        },
      },
    };
    const switchedEv = await makeEvidence(consumerSwitchedProvider);
    expect(switchedEv.units.find((u) => u.output === 'package')?.inputDigest)
      .not.toBe(baseEv.units.find((u) => u.output === 'package')?.inputDigest);

    // A5: provider using scripts.node.packageRoot with bare dependency passes inspectCatalogSourceImpact cleanly.
    const snap1 = path.join(fixture.layout.fixtureCwd, 'pkg-snap-1');
    const snap2 = path.join(fixture.layout.fixtureCwd, 'pkg-snap-2');
    for (const [snap, depVersion] of [[snap1, '1.0.0'], [snap2, '1.0.1']] as const) {
      await fs.copy(fixture.provider.rootDir, path.join(snap, 'plugins', 'provider-plugin'));
      await fs.copy(fixture.consumer.rootDir, path.join(snap, 'plugins', 'consumer-plugin'));
      const pManifest = await fs.readJson(path.join(snap, 'plugins', 'provider-plugin', '.agents-plugin', 'plugin.json'));
      pManifest.scripts.node = { packageRoot: './scripts' };
      await fs.outputJson(path.join(snap, 'plugins', 'provider-plugin', '.agents-plugin', 'plugin.json'), pManifest);
      await fs.outputJson(path.join(snap, 'plugins', 'provider-plugin', 'scripts', 'package.json'), {
        name: 'provider-scripts', version: '1.0.0', dependencies: { 'demo-lib': depVersion },
      });
      await fs.outputFile(
        path.join(snap, 'plugins', 'provider-plugin', 'scripts', 'pnpm-lock.yaml'),
        `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      demo-lib:\n        specifier: ${depVersion}\n        version: ${depVersion}\n`,
      );
      await fs.outputJson(path.join(snap, 'plugins', 'provider-plugin', 'scripts', 'node_modules', 'demo-lib', 'package.json'), {
        name: 'demo-lib', version: depVersion, main: 'index.js',
      });
      await fs.outputFile(
        path.join(snap, 'plugins', 'provider-plugin', 'scripts', 'render-fragments.mjs'),
        "import 'demo-lib';\nprocess.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: {} }));\n",
      );
    }
    const makeManifest = (digest: string): CatalogManifestV7 => ({
      schemaVersion: 7,
      catalogVersion: '1.0.0',
      channel: 'latest',
      requires: { aw: { capabilities: ['aw.catalog-snapshot.v7'] } },
      marketplace: { owner: { name: 'Test' } },
      release: { state: 'development' },
      entries: [
        {
          name: 'provider-plugin', version: '1.0.0', source: './plugins/provider-plugin', category: 'test',
          description: 'Provider', contentDigest: digest, dependencies: [],
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL', products: ['CODEX'] },
          requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
        },
        {
          name: 'consumer-plugin', version: '1.0.0', source: './plugins/consumer-plugin', category: 'test',
          description: 'Consumer', contentDigest: 'sha256:' + 'c'.repeat(64), dependencies: ['provider-plugin'],
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL', products: ['CODEX'] },
          requires: { aw: { capabilities: ['aw.artifact-fragments.v1'] } },
        },
      ],
    });
    const impact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: fixture.layout.fixtureCwd,
      env: fixture.env,
      mode: 'generation',
      currentManifest: makeManifest('sha256:' + '3'.repeat(64)),
      candidateManifest: makeManifest('sha256:' + '4'.repeat(64)),
      currentSnapshotRoot: snap1,
      candidateSnapshotRoot: snap2,
      inventory: {
        references: [{ kind: 'namespacedOwner', sourceId: 'team', pluginName: 'consumer-plugin', platform: 'codex', scope: 'user' }],
        errors: [],
      },
    });
    expect(impact.inventoryComplete).toBe(true);
    expect(impact.affectedReferences.map((ref) => ref.pluginId)).toContain('team/consumer-plugin');
  });
});
