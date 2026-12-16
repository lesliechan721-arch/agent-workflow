import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { normalizePluginCommand, normalizePluginConfigDefinition, type PluginComponent } from '@lesliechan721/aw-plugin-core/manifest';

import type { PluginMeta } from '../../src/types.js';
import {
  createPluginConfigSchemaIdentity,
  readPluginConfigStore,
  resolveEffectivePluginConfig,
  resolvePluginConfigStorePath,
  writePluginConfigStore,
} from '../../src/utils/plugin-config.js';
import { applyPluginConfigWrite } from '../../src/utils/plugin-config-write.js';
import { prepareManagedCommandPackage } from '../../src/utils/managed-command-materialization.js';
import { readManagedCommandRuntimeConfigSnapshot } from '../../src/utils/managed-command-snapshots.js';
import { createArtifactRuntimeConfigSnapshots } from '../../src/utils/runtime-config.js';
import { createConfigV4Definition } from '../helpers/config-v4-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';

const sourceIdentity = `sha256:${'4'.repeat(64)}`;

function fixture() {
  const isolation = getCurrentSourceTestIsolation();
  const store = {
    sourceId: 'team', sourceIdentity, logicalIdentity: 'fixture:config-v4',
    pluginName: 'executor-config', scope: 'user' as const,
    cwd: isolation.layout.fixtureCwd, env: isolation.env,
  };
  const plugin: PluginMeta = {
    rootDir: isolation.layout.fixtureCwd,
    manifestPath: path.join(isolation.layout.fixtureCwd, '.agents-plugin/plugin.json'),
    sourceId: store.sourceId, sourceIdentity, catalogLogicalIdentity: store.logicalIdentity,
    manifest: {
      schemaVersion: 4, name: store.pluginName, version: '1.0.0', description: 'Executor config fixture',
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      config: createConfigV4Definition(),
    },
  };
  const save = (updates: Record<string, unknown>, platform?: 'codex' | 'claude') => applyPluginConfigWrite({
    plugin, scope: 'user', platform, cwd: store.cwd, env: store.env, request: { updates }, apply: false,
  });
  return { store, plugin, save };
}

async function guideConfigFixture() {
  const f = fixture();
  const { plugin, store } = f;
  const source = await fs.readJson(path.resolve(import.meta.dirname, '../../../../plugins/agent-subagent/.agents-plugin/plugin.json'));
  const command = normalizePluginCommand(source.command, source);
  if (command.mode !== 'static') throw new Error('Expected the shipped Guide to have static routes.');
  plugin.manifest.config = normalizePluginConfigDefinition(source.config);
  plugin.manifest.command = command;
  await setTargets(store, ['codex']);
  await fs.outputJson(plugin.manifestPath, { ...source, name: plugin.manifest.name });
  const entries = new Set(command.routes.subcommands.map(({ entry }) => entry));
  if (command.routes.fallback) entries.add(command.routes.fallback.entry);
  for (const entry of entries) await fs.outputFile(path.join(plugin.rootDir, command.sourceDir, entry), 'export {};\n');
  const runtimeValues = async () => {
    const candidate = await prepareManagedCommandPackage({ plugin, cwd: store.cwd, env: store.env,
      operation: { kind: 'platform-sync', platforms: ['codex'] } });
    try {
      const snapshot = await readManagedCommandRuntimeConfigSnapshot(candidate.resourceRoot, candidate.record, 'codex');
      return snapshot.effectiveValues;
    } finally { await candidate.cleanup(); }
  };
  return { ...f, runtimeValues };
}

describe('Config Definition v4 CLI boundaries', () => {
  // Test Value Gate: use the shipped plugin schema, writer and runtime snapshot so
  // convenience fields cannot be accepted in the wrong branch or lost on apply.
  it('publishes backend options and effective model profiles without exposing pools or native rules to commands', async () => {
    const { store, plugin, save, runtimeValues } = await guideConfigFixture();
    const defaults = await resolveEffectivePluginConfig({ ...store, manifest: plugin.manifest, targetScope: 'user' });
    for (const key of ['defaultPool', 'native']) {
      expect(defaults.values).not.toHaveProperty(key);
    }
    expect(defaults.values).toMatchObject({ routingMode: 'auto', budgetProfile: 'balanced', modelProfiles: [] });
    for (const platform of ['codex', 'generic'] as const) {
      const zeroConfig = await resolveEffectivePluginConfig({ ...store, manifest: plugin.manifest, targetScope: 'user', platform });
      expect(zeroConfig.values).toMatchObject({
        routingMode: 'auto', budgetProfile: 'balanced', modelProfiles: [], subagentCommands: [], subagentRetentionHours: 72,
      });
      expect(zeroConfig.issues).toEqual([]);
    }
    const commands = [
      { key: 'claude-catalog', adapter: 'claude-code', routingScope: 'explicit-only', description: 'Working review catalog',
        modelsPolicy: 'override', models: [
          { id: 'fixture-review', reason: 'Review model', efforts: ['high'], defaultEffort: 'high', default: true },
          { id: 'fixture-fast', efforts: ['low'] },
        ] },
      { key: 'claude-default', adapter: 'claude-code' },
      { key: 'codex-review', adapter: 'codex', codexProfile: 'review profile' },
      { key: 'codex-default', adapter: 'codex' },
      { key: 'codex-app', adapter: 'codex', codexCliSource: 'app', codexBypassHookTrust: true, communication: false, resume: true },
      { key: 'codex-cli', adapter: 'codex', codexCliSource: 'cli', codexBypassHookTrust: false, communication: true, resume: false },
      { key: 'codex-auto', adapter: 'codex', codexCliSource: 'auto', codexBypassHookTrust: true, codexProfile: 'advanced' },
      { key: 'agy', adapter: 'acp', acpPreset: 'agy', acpCommand: process.execPath, acpInspectMode: 'static',
        acpMode: 'review', communication: false, args: ['--fixture'],
        env: { ORDINARY: 'literal' }, envFrom: { TOKEN: 'HOST_TOKEN' } },
      { key: 'local-adapter', adapter: 'plugin', plugin: 'fixture/adapter', subcommand: 'inspect',
        options: { model: 'fixture-model' }, communication: true },
      { key: 'pi-local', adapter: 'pi', args: ['--no-mcp'], communication: true, resume: false },
      ...['fast', 'ultrafast', 'flex', 'default', '🚀'.repeat(128)].map((codexServiceTier, index) => ({
        key: `codex-tier-${index}`, adapter: 'codex', codexServiceTier,
      })),
      ...['codex', 'claude-code', 'acp'].flatMap((adapter) =>
        ['default', 'auto', 'full-access'].map((permissionMode) => ({
          key: `${adapter}-${permissionMode}-permission`, adapter, permissionMode, communication: false,
          ...(adapter === 'acp' && { acpPreset: 'agy' }),
        }))),
      ...['opencode', 'copilot', 'grok', 'gemini', 'kimi', 'qwen', 'kiro', 'custom'].map((acpPreset) => ({
        key: acpPreset, adapter: 'acp', acpPreset, ...(acpPreset === 'custom' && { acpCommand: process.execPath }),
      })),
    ];
    const modelProfiles = [
      { id: 'fixture-*', tiers: ['strong'], minEffort: 'medium', strengths: 'Code review', avoid: 'Formatting' },
      { id: 'fixture-fast', minEffort: 'low', maxEffort: 'low' },
    ];
    const codexProfiles = [{ id: 'host-model', tiers: ['standard'], minEffort: 'low', maxEffort: 'medium' }];
    const external = { executor: 'claude-catalog', model: 'fixture-review', minEffort: 'high', maxEffort: 'high' };
    const sharedPool = { scope: 'prefer', candidates: [{ executor: 'native' }, { ...external, useWhen: 'review changes' }] };
    const defaultPool = { scope: 'strict', candidates: [
      { executor: 'native', model: 'host-model', minEffort: 'medium', maxEffort: 'medium' }, external,
    ] };
    const native = { models: [{ id: 'host-model', reason: 'Complex changes', efforts: ['medium'], defaultEffort: 'medium' }] };
    const claudeNative = { models: [{ id: 'claude-host', reason: 'Fast review' }] };
    await save({ subagentCommands: commands, defaultPool: sharedPool, modelProfiles });
    const runtimeDefaults = { subagentCommands: commands, subagentRetentionHours: 72, budgetProfile: 'balanced' };
    expect(await runtimeValues()).toEqual({ ...runtimeDefaults, modelProfiles });
    await expect(save({ defaultPool })).rejects.toThrow();
    await expect(save({ native })).rejects.toThrow();
    await save({ defaultPool, native, modelProfiles: codexProfiles }, 'codex');
    await setTargets(store, ['codex', 'claude']);
    await save({ native: claudeNative }, 'claude');
    const config = await resolveEffectivePluginConfig({ ...store, manifest: plugin.manifest, targetScope: 'user', platform: 'codex' });
    expect(config.values).toMatchObject({ subagentCommands: commands, defaultPool, native, modelProfiles: codexProfiles });
    expect(config.sources.modelProfiles).toBe('platform');
    const inherited = await resolveEffectivePluginConfig({ ...store, manifest: plugin.manifest, targetScope: 'user', platform: 'claude' });
    expect(inherited.values).toMatchObject({ defaultPool: sharedPool, native: claudeNative, modelProfiles });
    expect(inherited.sources.modelProfiles).toBe('common');
    expect(await runtimeValues()).toEqual({ ...runtimeDefaults, modelProfiles: codexProfiles });
    const file = resolvePluginConfigStorePath(store);
    const before = await fs.readFile(file);
    await expect(save({ modelProfiles: [{ id: 'duplicate' }, { id: 'duplicate' }] })).rejects.toThrow();
    expect(await fs.readFile(file)).toEqual(before);
    for (const invalid of [
      { ...commands[0], modelsPolicy: 'unknown' },
      { ...commands[0], routingScope: 'unknown' },
      { ...commands[0], models: [{ id: 'duplicate' }, { id: 'duplicate' }] },
      { ...commands[2], adapter: 'oracle' }, { ...commands[2], adapter: 'claude-code' },
      ...['', 'a b', '\t', '\0', '\x1f', '\x7f', 'x'.repeat(129), false, 1, null]
        .map((codexServiceTier) => ({ ...commands[3], codexServiceTier })),
      ...[commands[1], commands[7], commands[8]].map((command) => ({ ...command, codexServiceTier: 'fast' })),
      ...['', '  ', '\0', 'x'.repeat(4097)].map((codexProfile) => ({ ...commands[2], codexProfile })),
      ...['codex', 'claude-code', 'acp', 'plugin'].flatMap((adapter) =>
        ['false', 0, null].map((communication) => ({ key: 'invalid', adapter, communication,
          ...(adapter === 'acp' && { acpPreset: 'agy' }),
          ...(adapter === 'plugin' ? { plugin: 'fixture/adapter', subcommand: 'inspect' } : {}) }))),
      ...['false', 0, null].map((resume) => ({ ...commands[4], resume })),
      ...['cli-path', false, null].map((codexCliSource) => ({ ...commands[4], codexCliSource })),
      ...['false', 0, null].map((codexBypassHookTrust) => ({ ...commands[4], codexBypassHookTrust })),
      ...['claude-code', 'acp', 'plugin'].flatMap((adapter) => [
        { key: 'foreign', adapter, codexCliSource: 'auto',
          ...(adapter === 'acp' && { acpPreset: 'agy' }),
          ...(adapter === 'plugin' ? { plugin: 'fixture/adapter', subcommand: 'inspect' } : {}) },
        { key: 'foreign', adapter, codexBypassHookTrust: false,
          ...(adapter === 'acp' && { acpPreset: 'agy' }),
          ...(adapter === 'plugin' ? { plugin: 'fixture/adapter', subcommand: 'inspect' } : {}) },
      ]),
      ...['codex', 'claude-code', 'acp'].flatMap((adapter) =>
        ['skip', '', false, null].map((permissionMode) => ({ key: 'invalid', adapter, permissionMode, ...(adapter === 'acp' && { acpPreset: 'agy' }) }))),
      ...['default', 'auto', 'full-access'].flatMap((permissionMode) => [
        { key: 'invalid', adapter: 'custom', command: process.execPath, permissionMode },
        { key: 'invalid', adapter: 'custom-managed', commandId: 'fixture/adapter', permissionMode },
      ]),
      ...['default', 'auto', 'full-access'].map((permissionMode) => ({ adapter: 'pi', permissionMode })),
      ...[{ codexServiceTier: 'fast' }, { codexProfile: 'work' }, { acpPreset: 'agy' },
        { plugin: 'fixture/adapter', subcommand: 'inspect' }, { options: { model: 'fixture' } }]
        .map((fields) => ({ adapter: 'pi', ...fields })),
      { key: 'invalid', adapter: 'antigravity' },
      { key: 'invalid', adapter: 'acp' },
      { ...commands[7], acpPreset: 'unknown' },
      { ...commands[7], acpInspectMode: 'unknown' },
      { ...commands[4], acpPreset: 'agy' },
      { ...commands[7], mode: 'bundle' },
      { ...commands[7], command: process.execPath },
      { ...commands[8], plugin: 'unqualified' },
      { ...commands[8], subcommand: '' },
      { ...commands[8], command: process.execPath },
    ]) {
      await expect(save({ subagentCommands: [commands[0], { ...invalid, key: 'invalid' }] })).rejects.toThrow();
      expect(await fs.readFile(file)).toEqual(before);
    }
  });

  // Test Value Gate: persisted retention and installed snapshots control deletion;
  // zero must survive saving, and invalid values must preserve the prior file.
  it('saves Guide retention hours including zero and rejects invalid ranges atomically', async () => {
    const { store, plugin, save, runtimeValues } = await guideConfigFixture();
    const maximum = Math.floor(Number.MAX_SAFE_INTEGER / 3_600_000);
    for (const subagentRetentionHours of [maximum, 1, 0]) {
      await save({ subagentRetentionHours });
      const config = await resolveEffectivePluginConfig({ ...store, manifest: plugin.manifest, targetScope: 'user' });
      expect(config.values.subagentRetentionHours).toBe(subagentRetentionHours);
      expect(await runtimeValues()).toEqual({ subagentCommands: [], subagentRetentionHours, budgetProfile: 'balanced', modelProfiles: [] });
    }
    const file = resolvePluginConfigStorePath(store);
    const before = await fs.readFile(file);
    for (const subagentRetentionHours of [-1, 0.5, maximum + 1, Number.NaN, Number.POSITIVE_INFINITY, 'invalid', null]) {
      await expect(save({ subagentRetentionHours })).rejects.toThrow();
      expect(await fs.readFile(file)).toEqual(before);
    }
  });

  // Test Value Gate: the store accepts only the finite v4 value shape, before a schema is available.
  it('round trips finite leaf containers and preserves bytes when deeper or mixed containers are rejected', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const options = { sourceId: 'team', sourceIdentity, pluginName: 'store-shape', scope: 'user' as const,
      cwd: isolation.layout.fixtureCwd, env: isolation.env };
    const values = { rows: [{ args: ['', ' a '], env: { EMPTY: '', COUNT: 3 }, flags: [false, true] }],
      object: { args: [], env: {} } };
    await writePluginConfigStore({ ...options, values });
    expect(await readPluginConfigStore(options)).toMatchObject({ state: 'ready', values });
    const file = resolvePluginConfigStorePath(options);
    const before = await fs.readFile(file);
    for (const rows of [
      [{ args: [['nested']] }], [{ env: { nested: {} } }],
      [{ child: { next: { value: 'recursive' } } }], [{ args: ['mixed', 1] }],
      [['nested']], ['mixed', {}], [{ args: [null] }],
    ]) {
      await expect(writePluginConfigStore({ ...options, values: { rows } })).rejects.toThrow('invalidValues');
      expect(await fs.readFile(file)).toEqual(before);
    }
  });

  // Test Value Gate: shared validation must reject headless writes before the atomic commit.
  it('saves raw builtins and custom values while rejecting branch, constant, legacy and profile errors before commit', async () => {
    const { store, plugin, save } = fixture();
    const commands = [
      { key: 'codex-local', title: 'Codex', adapter: 'codex', args: ['', ' a '], env: { EMPTY: '' }, envFrom: { TOKEN: 'HOST_TOKEN' } },
      { key: 'claude-local', title: 'Claude', adapter: 'claude-code' },
      { key: 'oracle-local', title: 'Oracle', adapter: 'oracle', mode: 'bundle' },
      { key: 'custom-local', title: 'Custom', adapter: 'custom', mode: 'workspace', command: process.execPath },
    ];
    const values = { subagentCommands: commands, advisorProfile: { executor: 'codex-local' } };
    const receipt = await save(values);
    expect(receipt).toMatchObject({ configWrite: 'succeeded', overallState: 'succeeded', apply: { state: 'skipped', reason: 'notRequested' } });
    const file = resolvePluginConfigStorePath(store);
    const before = await fs.readFile(file);
    expect(JSON.parse(before.toString())).toMatchObject({ schemaVersion: 6, common: values, platforms: {} });
    expect((await readPluginConfigStore(store)).values).toEqual(values);
    expect((await resolveEffectivePluginConfig({ ...store, manifest: plugin.manifest, targetScope: 'user' })).values).toEqual(values);
    expect(JSON.parse(before.toString()).common.subagentCommands[0]).not.toHaveProperty('mode');

    const builtin = commands[0]!;
    for (const command of [
      { ...builtin, adapter: 'unknown' }, { key: 'codex-local', title: 'Missing adapter' },
      { ...builtin, command: process.execPath }, { ...builtin, entrypoint: '/wrapper.mjs' },
      { ...builtin, mode: 'bundle' }, { ...builtin, supportsReadOnly: true },
      { ...builtin, args: ['mixed', 1] }, { ...builtin, env: { TOKEN: { nested: 'value' } } },
      { ...builtin, adapter: 'custom', command: process.execPath },
    ]) {
      await expect(save({ subagentCommands: [command] })).rejects.toThrow();
      expect(await fs.readFile(file)).toEqual(before);
    }
    for (const advisorProfile of [{}, { executor: 'native' }, { executor: 'unregistered' }]) {
      await expect(save({ advisorProfile })).rejects.toThrow();
      expect(await fs.readFile(file)).toEqual(before);
    }
    await save({ advisorProfile: { model: 'native-model', reasoningEffort: 'medium' } });
    expect((await readPluginConfigStore(store)).values.advisorProfile).toEqual({ model: 'native-model', reasoningEffort: 'medium' });
  });

  // Test Value Gate: whole-layer override and dependency validation protect materialized runtime values.
  it('uses whole-field platform overrides and validates runtime dependency closure without resolving envFrom', async () => {
    const { store, plugin, save } = fixture();
    await setTargets(store, ['codex']);
    await save({ subagentCommands: [{ key: 'remote', title: 'User', adapter: 'codex', args: ['--user'], envFrom: { TOKEN: 'HOST_TOKEN' } }],
      advisorProfile: { executor: 'remote' } });
    await save({ subagentCommands: [{ key: 'remote', title: 'Project', adapter: 'oracle', args: [], envFrom: { TOKEN: 'HOST_TOKEN' } }] }, 'codex');
    const config = await resolveEffectivePluginConfig({ ...store, manifest: plugin.manifest, platform: 'codex', targetScope: 'project' });
    expect(config.values.subagentCommands).toEqual([{ key: 'remote', title: 'Project', adapter: 'oracle', args: [], envFrom: { TOKEN: 'HOST_TOKEN' } }]);
    expect(config.sources).toMatchObject({ subagentCommands: 'platform', advisorProfile: 'common' });
    plugin.manifest.artifacts = { configKeys: ['advisorProfile', 'subagentCommands'] };
    plugin.manifest.requires = { aw: { capabilities: ['aw.installed-runtime-config.v2'] } };
    const components: PluginComponent[] = [{ id: 'runtime', kind: 'skill', name: 'runtime', content: { files: {} },
      runtimeConfig: { keys: ['advisorProfile', 'subagentCommands'] } }];
    const runtime = (resolved: typeof config) => createArtifactRuntimeConfigSnapshots({ sourceId: store.sourceId, sourceIdentity,
      logicalIdentity: store.logicalIdentity, manifest: plugin.manifest, platform: 'codex', scope: 'project', components,
      config: { ...resolved, mode: 'artifact-render', targetScope: 'project' },
    });
    expect(runtime(config).runtime!.effectiveValues).toEqual(config.values);
    await writePluginConfigStore({ ...store, platform: 'codex', values: {
      subagentCommands: [{ key: 'remote', title: 'Invalid project', adapter: 'codex', mode: 'bundle' }],
    } });
    const invalid = await resolveEffectivePluginConfig({ ...store, manifest: plugin.manifest, platform: 'codex', targetScope: 'project' });
    expect(invalid.values).not.toHaveProperty('subagentCommands');
    expect(invalid.values).not.toHaveProperty('advisorProfile');
    expect(invalid.issues).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'advisorProfile', code: 'valueRefSource' })]));
    expect(() => runtime(invalid)).toThrow('runtimeConfigInvalid');
  });

  // Test Value Gate: changed branch/const metadata must invalidate prior Review evidence.
  it('binds schema identity to branch properties, constants and presentation metadata', () => {
    const { plugin } = fixture();
    const original = createPluginConfigSchemaIdentity(plugin.manifest);
    for (const change of ['branch', 'const', 'presentation']) {
      const manifest = structuredClone(plugin.manifest);
      const commands = manifest.config!.fields.subagentCommands!;
      if (commands.type !== 'array' || commands.items.type !== 'object' || !commands.items.variants) throw new Error('fixture shape');
      if (change === 'branch') commands.items.variants.cases.custom!.properties.note = { type: 'string' };
      if (change === 'const') commands.items.variants.cases.codex!.properties.mode = { type: 'string', const: 'bundle' };
      if (change === 'presentation') manifest.config!.presentation = { groups: [{ id: 'executors', title: 'Executors', fields: ['subagentCommands'] }] };
      expect(createPluginConfigSchemaIdentity(manifest)).not.toEqual(original);
    }
  });
});
