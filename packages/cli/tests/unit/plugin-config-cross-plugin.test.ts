import path from 'node:path';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';
import { getPluginConfigReferenceChoices, normalizePluginConfigDefinition } from '@lesliechan721/aw-plugin-core/manifest';

import type { PluginMeta, ReceiptTargetIdentity } from '../../src/types.js';
import { applyPluginConfigWrite, resetPluginConfigWithHelper } from '../../src/utils/plugin-config-write.js';
import { resolveConfigRead, resolveEffectivePluginConfig, resolvePluginConfigStorePath, writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { analyzePluginConfigMutationImpact } from '../../src/utils/plugin-config-impact.js';
import { pluginCanHaveConfigConsumers, resolvePluginConfigReferenceConsumers } from '../../src/utils/plugin-config-references.js';
import { preparePluginConfigSuggestions } from '../../src/utils/plugin-config-suggestions.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { CatalogPreparationReadScope } from '../../src/utils/catalog-operation-context.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { withResolvedConfigPlugin } from '../../src/utils/multi-source-catalog.js';
import { createArtifactRuntimeConfigSnapshots } from '../../src/utils/runtime-config.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';

async function fixture() {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  await setTargets({ scope: 'user', cwd, env: isolation.env }, ['codex']);
  execFileSync('git', ['init', '-q'], { cwd });
  const create = (name: string, fields: Record<string, unknown>, dependencies: string[] = []): PluginMeta => ({
    rootDir: path.join(cwd, name), manifestPath: path.join(cwd, name, '.agents-plugin/plugin.json'),
    sourceId: 'team', sourceIdentity: `sha256:${'a'.repeat(64)}`, catalogLogicalIdentity: 'team/catalog', pluginId: `team/${name}`,
    manifest: { schemaVersion: 4, name, version: '1.0.0', description: 'Config reference fixture', dependencies,
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      config: normalizePluginConfigDefinition({ schemaVersion: 5, fields }) },
  });
  const provider = create('provider', { registry: { type: 'array', default: [], validation: { uniqueBy: 'key' }, items: {
    type: 'object', properties: { key: { type: 'string', required: true }, label: { type: 'string', required: true } }, additionalProperties: false,
  } } });
  provider.manifest.artifacts = { configKeys: ['registry'] };
  const consumer = create('consumer', {
    selected: { type: 'string', default: 'native', valueRef: { plugin: 'provider', field: 'registry', key: 'key', label: 'label', include: ['native'] } },
    unrelated: { type: 'number', default: 1 },
  }, ['provider']);
  consumer.manifest.artifacts = { configKeys: ['selected'] };
  consumer.manifest.requires = { aw: { capabilities: ['aw.installed-runtime-config.v2'] } };
  const plugins = [provider, consumer];
  for (const plugin of plugins) await fs.outputJson(plugin.manifestPath, plugin.manifest);
  const store = (plugin: PluginMeta, scope: 'user' | 'project' = 'user') => ({
    sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity, logicalIdentity: plugin.catalogLogicalIdentity,
    pluginName: plugin.manifest.name, scope, cwd, env: isolation.env,
  });
  const resolve = (plugin: PluginMeta, scope: 'user' | 'project' = 'user', selectedPlugins = plugins) => resolveEffectivePluginConfig({
    ...store(plugin, scope), manifest: plugin.manifest, platform: 'codex', targetScope: scope, referencePlugins: selectedPlugins,
  });
  const save = (plugin: PluginMeta, updates: Record<string, unknown>, extra: Record<string, unknown> = {}) => applyPluginConfigWrite({
    plugin, scope: 'user', cwd, env: isolation.env, apply: false, request: { updates }, rebuildRuntime: { referencePlugins: plugins }, ...extra,
  });
  return { cwd, env: isolation.env, provider, consumer, plugins, store, resolve, save };
}

describe('same-source configuration references', () => {
  // Test Value Gate: a Project activation can consume the shared User render profile.
  it('identifies the shared native render unit affected by a config reference', async () => {
    const f = await fixture();
    await writePluginConfigStore({ ...f.store(f.consumer), values: { selected: 'remote' } });
    const targets: ReceiptTargetIdentity[] = [{ pluginName: 'consumer', platform: 'codex', scope: 'project', projectKey: f.cwd }];
    const impact = await analyzePluginConfigMutationImpact({ plugin: f.provider, scope: 'user', context: 'project', cwd: f.cwd, env: f.env,
      referencePlugins: f.plugins, visibleTargets: targets, mutation: { kind: 'patch', updates: { registry: [{ key: 'remote', label: 'Remote' }] } } });
    expect(impact.affectedTargets).toEqual(targets);
    expect(impact.sharedNativeRenderUnits).toEqual([expect.objectContaining({ pluginName: 'consumer', platform: 'codex', renderScope: 'user', configKeys: ['selected'], dynamicComponents: true })]);
  });

  // Test Value Gate: source and layer confusion can accept a key that the installed provider cannot execute.
  it('uses only the same source and provider user-only layer, and keeps the registry out of runtime values', async () => {
    const f = await fixture();
    await writePluginConfigStore({ ...f.store(f.provider), values: { registry: [{ key: 'remote', label: 'Remote' }] } });
    await fs.outputJson(path.join(f.cwd, '.agent-workflows/plugin-config/team/provider/config.json'), { registry: [{ key: 'project', label: 'Project' }] });
    await writePluginConfigStore({ ...f.store(f.consumer), platform: 'codex', values: { selected: 'remote' } });
    const foreign = { ...f.provider, sourceId: 'other', manifest: { ...f.provider.manifest,
      config: normalizePluginConfigDefinition({ schemaVersion: 5, fields: { registry: { type: 'string', default: 'wrong' } } }) } };
    const config = await f.resolve(f.consumer, 'project', [foreign, ...f.plugins]);
    expect(config.values.selected).toBe('remote');
    expect(config.referenceEvidence?.[0]?.sources.registry).toBe('common');
    const scalar = f.consumer.manifest.config!.fields.selected!;
    if (scalar.type !== 'string') throw new Error('Invalid fixture');
    expect(getPluginConfigReferenceChoices(f.consumer.manifest.config!, scalar, config.values, config.referenceContext)
      .choices.map((choice) => choice.value)).toEqual(['native', 'remote']);
    const snapshot = createArtifactRuntimeConfigSnapshots({ manifest: f.consumer.manifest, platform: 'codex', scope: 'project',
      config: { mode: 'artifact-render', targetScope: 'project', ...config }, components: [{ id: 'selected', kind: 'skill', name: 'consumer', content: { files: {} }, runtimeConfig: { keys: ['selected'] } }] }).selected!;
    expect(snapshot.effectiveValues).toEqual({ selected: 'remote' });
    await writePluginConfigStore({ ...f.store(f.provider), values: { registry: [{ key: 'broken' }] } });
    const invalid = await f.resolve(f.consumer, 'project');
    expect(invalid.values.selected).toBeUndefined();
    expect(invalid.issues).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'selected', code: 'valueRefSource' })]));
    expect(getPluginConfigReferenceChoices(f.consumer.manifest.config!, scalar, invalid.values, invalid.referenceContext)).toMatchObject({ choices: [], issues: expect.arrayContaining([expect.objectContaining({ code: 'valueRefSource' })]) });
    await writePluginConfigStore({ ...f.store(f.provider), values: { registry: [{ key: 'native', label: 'Reserved collision' }] } });
    await writePluginConfigStore({ ...f.store(f.consumer), platform: 'codex', values: { selected: 'native' } });
    const collision = await f.resolve(f.consumer, 'project');
    expect(collision.values.selected).toBeUndefined();
    expect(collision.issues).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'selected', code: 'valueRefSource',
      message: expect.stringContaining('provider/registry') })]));
    await expect(f.save(f.consumer, { selected: 'native' })).rejects.toMatchObject({ code: 'configReferenceInvalid' });
  });

  // Test Value Gate: configured consumers count even when they have no installation intent.
  it('rejects a new dangling common or platform reference without changing the provider store', async () => {
    const f = await fixture();
    await f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }, { key: 'other', label: 'Other' }] });
    await writePluginConfigStore({ ...f.store(f.consumer), values: { selected: 'remote', unrelated: 'invalid' } });
    await writePluginConfigStore({ ...f.store(f.consumer), platform: 'codex', values: { selected: 'other' } });
    const file = resolvePluginConfigStorePath(f.store(f.provider));
    const before = await fs.readFile(file);
    await expect(f.save(f.provider, { registry: [{ key: 'other', label: 'Other' }] })).rejects.toThrow(/provider.*key "remote".*consumer\/selected.*common.*provider\/registry/u);
    await expect(f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }] })).rejects.toThrow(/consumer.*codex/u);
    expect(await fs.readFile(file)).toEqual(before);
    await f.save(f.provider, { registry: [{ key: 'remote', label: 'Changed backend' }, { key: 'other', label: 'Other' }, { key: 'new', label: 'New' }] });
    await writePluginConfigStore({ ...f.store(f.consumer), values: { selected: 'native', unrelated: 'invalid' } });
    await writePluginConfigStore({ ...f.store(f.consumer), platform: 'codex', values: { selected: 'native' } });
    await expect(f.save(f.provider, { registry: [] })).resolves.toMatchObject({ configWrite: 'succeeded', apply: { reason: 'notRequested' } });
  });

  // Test Value Gate: reference closure must include the active variant inside a second-level object array.
  it('blocks deleting a registry entry selected by a nested variant and permits unrelated removals', async () => {
    const f = await fixture();
    f.consumer.manifest.config = normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
      advisorPool: { type: 'object', properties: {
        scope: { type: 'string', required: true },
        candidates: { type: 'array', required: true, validation: { minItems: 1 }, items: {
          type: 'object', additionalProperties: false, properties: { kind: { type: 'string', required: true } },
          variants: { discriminator: 'kind', cases: {
            native: { properties: {} },
            external: { properties: { executor: { type: 'string', required: true,
              valueRef: { plugin: 'provider', field: 'registry', key: 'key' },
            } } },
          } },
        } },
      } },
    } });
    f.consumer.manifest.artifacts!.configKeys = ['advisorPool'];
    await fs.outputJson(f.consumer.manifestPath, f.consumer.manifest);
    const remote = { key: 'remote', label: 'Remote' };
    await f.save(f.provider, { registry: [remote, { key: 'unrelated', label: 'Unrelated' }] });
    const pool = { scope: 'strict', candidates: [{ kind: 'external', executor: 'remote' }] };
    expect(await f.save(f.consumer, { advisorPool: pool })).toMatchObject({ configWrite: 'succeeded' });
    expect((await f.resolve(f.consumer)).values.advisorPool).toEqual(pool);
    expect(await f.save(f.provider, { registry: [remote] })).toMatchObject({ configWrite: 'succeeded' });
    const file = resolvePluginConfigStorePath(f.store(f.provider));
    const before = await fs.readFile(file);
    await expect(f.save(f.provider, { registry: [] })).rejects.toMatchObject({ code: 'configReferenceInUse',
      message: expect.stringContaining('advisorPool.candidates[0].executor'),
    });
    expect(await fs.readFile(file)).toEqual(before);
    expect((await f.resolve(f.consumer)).values.advisorPool).toEqual(pool);
    expect(await f.save(f.consumer, { advisorPool: { scope: 'strict', candidates: [{ kind: 'native' }] } }))
      .toMatchObject({ configWrite: 'succeeded' });
    expect(await f.save(f.provider, { registry: [] })).toMatchObject({ configWrite: 'succeeded' });
  });

  // Test Value Gate: adding a reserved source key must not invalidate an existing included selection.
  it('rejects a new source collision while allowing changes beside existing unrelated errors', async () => {
    const f = await fixture();
    await f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }] });
    await writePluginConfigStore({ ...f.store(f.consumer), values: { selected: 'native', unrelated: 'invalid' } });
    const file = resolvePluginConfigStorePath(f.store(f.provider));
    const before = await fs.readFile(file);
    await expect(f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }, { key: 'native', label: 'Collision' }] }))
      .rejects.toThrow(/provider\/registry.*key "native".*consumer\/selected.*user/u);
    expect(await fs.readFile(file)).toEqual(before);
    await expect(f.save(f.provider, { registry: [{ key: 'remote', label: 'Updated' }, { key: 'new', label: 'New' }] }))
      .resolves.toMatchObject({ configWrite: 'succeeded' });
    await writePluginConfigStore({ ...f.store(f.consumer), values: { selected: 'already-missing', unrelated: 'invalid' } });
    await expect(f.save(f.provider, { registry: [{ key: 'native', label: 'Already invalid consumer' }, { key: 'remote', label: 'Remote' }] }))
      .resolves.toMatchObject({ configWrite: 'succeeded' });
  });

  // Test Value Gate: old project values must never become source evidence for current user configuration.
  it('ignores unreadable historical project values while protecting current saved consumer references', async () => {
    const f = await fixture();
    await f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }] });
    await writePluginConfigStore({ ...f.store(f.consumer), values: { selected: 'remote' } });
    const projectPath = path.join(f.cwd, '.agent-workflows/plugin-config/team/provider/config.json');
    await fs.outputFile(projectPath, '{broken');
    const saved = await f.save(f.consumer, { unrelated: 2 });
    expect(saved).toMatchObject({ configWrite: 'succeeded', apply: { reason: 'notRequested' } });
    expect((await f.resolve(f.consumer)).values).toEqual({ selected: 'remote', unrelated: 2 });
    const evidence = () => analyzePluginConfigMutationImpact({ plugin: f.consumer, scope: 'user', cwd: f.cwd, env: f.env,
      referencePlugins: f.plugins, visibleTargets: [], mutation: { kind: 'patch', updates: { unrelated: 3 } } });
    const before = await evidence();
    await fs.writeFile(projectPath, '{changed invalid bytes');
    expect((await evidence()).storeDigest).toBe(before.storeDigest);
    await expect(f.save(f.provider, { registry: [] })).rejects.toMatchObject({ code: 'configReferenceInUse' });
    const reset = await resetPluginConfigWithHelper({ plugin: f.provider, pluginName: 'provider', scope: 'user', cwd: f.cwd,
      env: f.env, rebuildRuntime: { referencePlugins: f.plugins } });
    expect(reset.deleted).toBe(true);
    expect(reset.warnings.join(' ')).toContain('consumer');
    expect(await fs.readFile(projectPath, 'utf8')).toBe('{changed invalid bytes');
  });

  // Test Value Gate: unreadable consumers must not turn deletion into a false guarantee or prevent repair/reset.
  it('allows additions with an unreadable consumer, blocks deletion, and reports reset damage', async () => {
    const f = await fixture();
    await f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }] });
    const consumerPath = resolvePluginConfigStorePath(f.store(f.consumer));
    await fs.outputFile(consumerPath, '{broken');
    await expect(f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }, { key: 'new', label: 'New' }] }))
      .resolves.toMatchObject({ configWrite: 'succeeded' });
    await expect(f.save(f.provider, { registry: [] })).rejects.toThrow(/consumer/u);
    const reset = await resetPluginConfigWithHelper({ plugin: f.provider, pluginName: 'provider', scope: 'user', cwd: f.cwd,
      env: f.env, apply: false, rebuildRuntime: { referencePlugins: f.plugins } });
    expect(reset.deleted).toBe(true);
    expect(reset.warnings.join(' ')).toContain('consumer');
  });

  // Test Value Gate: each provider in a valid multi-hop chain needs its own dependency context
  // before deletion checks can distinguish missing candidates from an unreadable consumer.
  it('keeps deletion protection when the provider registry itself references another dependency', async () => {
    const f = await fixture();
    const base: PluginMeta = { ...f.provider, pluginId: 'team/base', rootDir: path.join(f.cwd, 'base'),
      manifestPath: path.join(f.cwd, 'base/.agents-plugin/plugin.json'),
      manifest: { ...f.provider.manifest, name: 'base', artifacts: undefined,
        config: normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
          registry: { type: 'array', default: [{ key: 'remote' }], validation: { uniqueBy: 'key' }, items: {
            type: 'object', properties: { key: { type: 'string', required: true } }, additionalProperties: false,
          } },
        } }) } };
    f.plugins.push(base);
    f.provider.manifest.dependencies = ['base'];
    f.provider.manifest.config = normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
      registry: { type: 'array', default: [], validation: { uniqueBy: 'key' }, items: {
        type: 'object', properties: { key: { type: 'string', required: true,
          valueRef: { plugin: 'base', field: 'registry', key: 'key' } }, label: { type: 'string', required: true } }, additionalProperties: false,
      } },
    } });
    await f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }] });
    await fs.outputFile(resolvePluginConfigStorePath(f.store(f.consumer)), '{broken');
    await expect(f.save(f.provider, { registry: [] })).rejects.toThrow(/consumer/u);
    expect((await f.resolve(f.provider)).values.registry).toEqual([{ key: 'remote', label: 'Remote' }]);
  });

  // Test Value Gate: Review approval must expire after a provider, consumer, or associated definition changes.
  it('binds impact evidence to reverse consumers and dependency stores', async () => {
    const f = await fixture();
    await f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }] });
    const analyze = () => analyzePluginConfigMutationImpact({ plugin: f.provider, scope: 'user', cwd: f.cwd, env: f.env,
      referencePlugins: f.plugins, visibleTargets: [], mutation: { kind: 'patch', updates: { registry: [{ key: 'new', label: 'New' }] } } });
    const before = await analyze();
    await writePluginConfigStore({ ...f.store(f.consumer), values: { selected: 'remote' } });
    const after = await analyze();
    expect(after.storeDigest).not.toBe(before.storeDigest);
    expect(after.referenceBlockers).not.toEqual([]);
  });

  // Test Value Gate: saving an offline definition must not invent an installation for apply to refresh.
  it('keeps committed config and skips apply when no existing output is visible', async () => {
    const f = await fixture();
    await writePluginConfigStore({ ...f.store(f.consumer), values: { selected: 'remote' } });
    const receipt = await f.save(f.provider, { registry: [{ key: 'remote', label: 'Remote' }] }, {
      apply: true, sharedNativeApplyConfirmed: true,
    });
    expect(receipt.configWrite).toBe('succeeded');
    expect(receipt.apply).toMatchObject({ state: 'skipped', reason: 'noVisibleTarget' });
    expect((await f.resolve(f.provider)).values.registry).toEqual([{ key: 'remote', label: 'Remote' }]);
  });

  // Test Value Gate: provider detection must cover common, platform-only object arrays, and fragmentProviders-only plugins.
  it('classifies config consumer eligibility across object-array profiles and fragmentProviders', () => {
    const baseManifest = (): PluginMeta['manifest'] => ({
      schemaVersion: 4,
      name: 'demo',
      version: '1.0.0',
      description: 'demo',
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
    });
    expect(pluginCanHaveConfigConsumers(baseManifest())).toBe(false);
    expect(pluginCanHaveConfigConsumers({
      ...baseManifest(),
      config: normalizePluginConfigDefinition({ schemaVersion: 5, fields: { mode: { type: 'string', default: 'a' } } }),
    })).toBe(false);
    expect(pluginCanHaveConfigConsumers({
      ...baseManifest(),
      config: normalizePluginConfigDefinition({
        schemaVersion: 5,
        fields: {},
        platforms: {
          codex: {
            fields: {
              codexOnly: {
                type: 'array',
                items: { type: 'object', properties: { id: { type: 'string', required: true } }, additionalProperties: false },
              },
            },
          },
        },
      }),
    })).toBe(true);
    expect(pluginCanHaveConfigConsumers({
      ...baseManifest(),
      fragmentProviders: {
        shared: { description: 'shared fragment', providerConfigKeys: ['mode'] },
      },
    })).toBe(true);
  });

  // Test Value Gate: non-provider writes and reads must stay inside the forward dependency closure with <=1 plugin.json read each,
  // provider writes must verify all same-source manifests without directory scans, and suggestion scripts must fail closed before spawn.
  it('bounds Active catalog reads during manifest-only config read/write and verifies suggestion provider bundles before spawn', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    await setTargets({ scope: 'user', cwd, env }, ['codex', 'claude']);
    execFileSync('git', ['init', '-q'], { cwd });

    const catalogRoot = path.join(cwd, 'active-catalog');
    const markerFile = path.join(cwd, 'suggestion-ran.marker');
    const providerScriptRel = 'scripts/suggest.mjs';
    await fs.outputFile(
      path.join(catalogRoot, 'plugins/provider', providerScriptRel),
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(markerFile)}, 'ran');\nprocess.stdout.write(JSON.stringify({ schemaVersion: 2, status: 'ok', items: [{ value: 'remote', label: 'Remote' }] }));\n`,
    );
    await createDependencyCatalogSnapshotFixture(catalogRoot, [
      {
        name: 'provider',
        configureManifest: (manifest) => {
          manifest.config = normalizePluginConfigDefinition({
            schemaVersion: 5,
            fields: {
              registry: {
                type: 'array',
                default: [],
                validation: { uniqueBy: 'key' },
                items: {
                  type: 'object',
                  properties: { key: { type: 'string', required: true }, label: { type: 'string', required: true } },
                  additionalProperties: false,
                },
              },
            },
          });
          manifest.scripts = { config: { suggestions: { runner: 'node', path: `./${providerScriptRel}`, timeoutMs: 5000 } } };
        },
      },
      {
        name: 'consumer',
        dependencies: ['provider'],
        configureManifest: (manifest) => {
          manifest.config = normalizePluginConfigDefinition({
            schemaVersion: 5,
            fields: {
              selected: {
                type: 'string',
                default: 'native',
                valueRef: { plugin: 'provider', field: 'registry', key: 'key', label: 'label', include: ['native'] },
              },
              suggested: {
                type: 'string',
                suggestions: { plugin: 'provider', provider: 'registry-items' },
              },
            },
          });
        },
      },
      { name: 'unrelated' },
    ]);
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: catalogRoot, primary: true }] },
      expectedDigest: digest,
      env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });

    // Seed provider registry using manifest-only scope and assert provider reads each manifest at most once with 0 readdir.
    let snapshotRoot = '';
    const providerReadSpy = vi.spyOn(fs, 'readFile');
    const providerReaddirSpy = vi.spyOn(fs, 'readdir');
    try {
      await withResolvedConfigPlugin({
        selector: 'team/provider',
        cliVersion: '1.0.0',
        env,
        consume: async ({ plugin, source, catalogReadScope }) => {
          snapshotRoot = source.rootDir;
          await applyPluginConfigWrite({
            plugin,
            scope: 'user',
            cwd,
            env,
            apply: false,
            request: { updates: { registry: [{ key: 'remote', label: 'Remote' }] } },
            rebuildRuntime: { catalogSource: source, catalogReadScope },
          });
        },
      });
      const paths = providerReadSpy.mock.calls.map(([target]) => String(target));
      expect(paths.filter((p) => p.endsWith('marketplace.json'))).toHaveLength(0);
      expect(paths.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}provider${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(paths.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}consumer${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(paths.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}unrelated${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(providerReaddirSpy.mock.calls.filter(([target]) => String(target).startsWith(path.join(snapshotRoot, 'plugins')))).toHaveLength(0);
    } finally {
      providerReadSpy.mockRestore();
      providerReaddirSpy.mockRestore();
    }

    // Non-provider 3-layer common write reads only consumer + provider plugin.json (once each), never unrelated.
    const consumerReadSpy = vi.spyOn(fs, 'readFile');
    const consumerReaddirSpy = vi.spyOn(fs, 'readdir');
    try {
      await withResolvedConfigPlugin({
        selector: 'team/consumer',
        cliVersion: '1.0.0',
        env,
        consume: async ({ plugin, source, catalogReadScope }) => {
          const receipt = await applyPluginConfigWrite({
            plugin,
            scope: 'user',
            cwd,
            env,
            apply: false,
            request: { updates: { selected: 'remote' } },
            rebuildRuntime: { catalogSource: source, catalogReadScope },
          });
          expect(receipt.configWrite).toBe('succeeded');
          const read = await resolveConfigRead({
            pluginName: 'consumer',
            plugin,
            scope: 'effective',
            cwd,
            env,
            catalogSource: source,
            catalogReadScope,
          });
          expect(read.fields.find((field) => field.key === 'selected')?.effectiveValue).toBe('remote');
        },
      });
      const paths = consumerReadSpy.mock.calls.map(([target]) => String(target));
      expect(paths.filter((p) => p.endsWith('marketplace.json'))).toHaveLength(0);
      expect(paths.filter((p) => p.includes(`${path.sep}plugins${path.sep}unrelated${path.sep}`))).toHaveLength(0);
      expect(paths.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}consumer${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(paths.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}provider${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(consumerReaddirSpy.mock.calls.filter(([target]) => String(target).startsWith(path.join(snapshotRoot, 'plugins')))).toHaveLength(0);
    } finally {
      consumerReadSpy.mockRestore();
      consumerReaddirSpy.mockRestore();
    }

    // Provider write removing an in-use key is still blocked with configReferenceInUse under includeEvidence: false.
    await expect(withResolvedConfigPlugin({
      selector: 'team/provider',
      cliVersion: '1.0.0',
      env,
      consume: ({ plugin, source, catalogReadScope }) => applyPluginConfigWrite({
        plugin,
        scope: 'user',
        cwd,
        env,
        apply: false,
        request: { updates: { registry: [] } },
        rebuildRuntime: { catalogSource: source, catalogReadScope },
      }),
    })).rejects.toMatchObject({ code: 'configReferenceInUse' });

    // Running suggestions succeeds on healthy bundle and invalidates the shared read scope after script execution.
    const suggestScope = new CatalogPreparationReadScope({ env });
    const epochBefore = suggestScope.invalidationEpoch;
    const response = await withResolvedConfigPlugin({
      selector: 'team/consumer',
      cliVersion: '1.0.0',
      env,
      catalogReadScope: suggestScope,
      consume: async ({ plugin, source, catalogReadScope }) => {
        const prepared = await preparePluginConfigSuggestions({
          plugin,
          fieldPath: ['suggested'],
          context: 'user',
          cwd,
          env,
          catalogSource: source,
          catalogReadScope,
        });
        return prepared.run();
      },
    });
    expect(response.status).toBe('ok');
    expect(await fs.pathExists(markerFile)).toBe(true);
    expect(suggestScope.invalidationEpoch).toBeGreaterThan(epochBefore);

    // Tampering provider suggestion script fails closed BEFORE spawning subprocess.
    await fs.remove(markerFile);
    const activeScript = path.join(snapshotRoot, 'plugins/provider', providerScriptRel);
    const originalScript = await fs.readFile(activeScript);
    try {
      await fs.appendFile(activeScript, '\n// tampered\n');
      await expect(withResolvedConfigPlugin({
        selector: 'team/consumer',
        cliVersion: '1.0.0',
        env,
        consume: async ({ plugin, source, catalogReadScope }) => {
          const prepared = await preparePluginConfigSuggestions({
            plugin,
            fieldPath: ['suggested'],
            context: 'user',
            cwd,
            env,
            catalogSource: source,
            catalogReadScope,
          });
          return prepared.run();
        },
      })).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
      expect(await fs.pathExists(markerFile)).toBe(false);
    } finally {
      await fs.writeFile(activeScript, originalScript);
    }

    // Tampering the provider script between preparePluginConfigSuggestions and prepared.run()
    // on the same bound manifest-only scope must fail closed before spawning the subprocess.
    await fs.remove(markerFile);
    try {
      await expect(withResolvedConfigPlugin({
        selector: 'team/consumer',
        cliVersion: '1.0.0',
        env,
        consume: async ({ plugin, source, catalogReadScope }) => {
          const prepared = await preparePluginConfigSuggestions({
            plugin,
            fieldPath: ['suggested'],
            context: 'user',
            cwd,
            env,
            catalogSource: source,
            catalogReadScope,
          });
          await fs.appendFile(activeScript, '\n// tampered after prepare\n');
          return prepared.run();
        },
      })).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
      expect(await fs.pathExists(markerFile)).toBe(false);
    } finally {
      await fs.writeFile(activeScript, originalScript);
    }

    // Non-provider fast path in resolvePluginConfigReferenceConsumers must still reject
    // a stale sourceIdentity when bound via operationContext or unbound Active source.
    const opScope = new CatalogPreparationReadScope({ env });
    const operationContext = await opScope.resolve({ sourceIds: ['team'] }, true);
    await withResolvedConfigPlugin({
      selector: 'team/consumer',
      cliVersion: '1.0.0',
      env,
      operationContext,
      catalogReadScope: opScope,
      consume: async ({ plugin }) => {
        const stalePlugin = { ...plugin, sourceIdentity: `sha256:${'0'.repeat(64)}` };
        await expect(resolvePluginConfigReferenceConsumers({
          plugin: stalePlugin,
          env,
          operationContext,
          catalogReadScope: opScope,
        })).rejects.toThrow(/operationPlanStale/u);
        await expect(resolvePluginConfigReferenceConsumers({
          plugin: stalePlugin,
          env,
        })).rejects.toThrow(/operationPlanStale/u);
      },
    });
  });

});
