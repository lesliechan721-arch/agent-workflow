import path from 'node:path';
import { Readable } from 'node:stream';
import { runCliEntry } from '../helpers/cli-entry.js';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { createNativeToolReaderSource, normalizePluginCommand, type ConfigProfileDocumentV2 } from '@lesliechan721/aw-plugin-core/manifest';
import { portableStaticInputDigest } from '../../src/portable/materializer.js';
import { publicExitCode } from '../../src/output/public-result.js';
import { projectConfigProfileApplyReceipt } from '../../src/output/receipt-projection.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { withResolvedCatalogPlugin } from '../../src/utils/multi-source-catalog.js';
import { prepareManagedCommandPackage, publishPreparedManagedCommandPackage } from '../../src/utils/managed-command-materialization.js';
import { readManagedCommandPackage } from '../../src/utils/managed-command-store.js';
import { applyPluginConfigBatch } from '../../src/utils/plugin-config-batch-write.js';
import { resolveConfigProfilesDir } from '../../src/utils/plugin-config-profiles.js';
import { resolvePluginConfigStorePath, writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { useCatalogTemplate } from '../helpers/fixture-template.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const platforms = ['codex', 'claude', 'pi'] as const;

async function writeProfileCatalog(root: string, common: boolean, version: string, native: boolean, source: string) {
  await fs.outputFile(path.join(root, 'plugins/alpha/tools/run.mjs'), '// ' + source);
  if (native) await fs.outputFile(path.join(root, 'plugins/alpha/.aw/native-tool-reader.mjs'), createNativeToolReaderSource());
  await createDependencyCatalogSnapshotFixture(root, [
    { name: 'alpha', configureManifest(manifest) {
      manifest.version = version;
      manifest.platforms = [...platforms];
      manifest.config = { schemaVersion: 5, fields: {
        mode: common && version === '2.0.0' ? { type: 'number', default: 1 } : { type: 'string', default: 'original' },
        registry: { type: 'array', default: [{ key: 'old' }], validation: { uniqueBy: 'key' },
          items: { type: 'object', properties: { key: { type: 'string', required: true } }, additionalProperties: false } },
      } };
      manifest.command = normalizePluginCommand({ sourceDir: './tools', platforms, mode: 'static',
        routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { ...(common && { scope: 'common' }), keys: ['mode'] } }, manifest);
      if (native) manifest.nativeTools = { reader: './.aw/native-tool-reader.mjs',
        definitions: [{ key: 'windows-job', protocol: 'aw.windows-job.v1' }],
        consumers: [{ kind: 'plugin-command', tools: [{ key: 'windows-job', platforms: ['win32'], policy: 'required' }] }] };
    } },
    ...['beta', 'other'].map((name) => ({ name, dependencies: ['alpha'], configureManifest(manifest: import('../../src/types.js').PluginMeta['manifest']) {
      manifest.platforms = [...platforms];
      manifest.config = { schemaVersion: 5, fields: { selected: { type: 'string',
        valueRef: { plugin: 'alpha', field: 'registry', key: 'key' } } } };
    } })),
  ]);
}

const copyProfileCatalog = useCatalogTemplate((root) => writeProfileCatalog(root, false, '1.0.0', false, 'original'));

async function fixture(common = false) {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const root = path.join(cwd, 'catalog');
  await setTargets({ env, cwd, scope: 'user' }, [...platforms]);
  const refresh = async (version = '1.0.0', native = false, source = 'original') => {
    if (!common && version === '1.0.0' && !native && source === 'original' && !await fs.pathExists(root)) {
      await copyProfileCatalog(root);
    } else {
      await writeProfileCatalog(root, common, version, native, source);
    }
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  };
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
  await refresh();
  const current = await withResolvedCatalogPlugin({ selector: 'team/alpha', cliVersion: '1.0.0', env, consume: async ({ plugin }) => {
    const candidate = await prepareManagedCommandPackage({ plugin, cwd, env, operation: { kind: 'explicit-sync' } });
    try {
      const { resourceRoot } = await publishPreparedManagedCommandPackage({ plugin, candidate, cwd, env });
      return { resourceRoot, producer: candidate.record.producer };
    } finally { await candidate.cleanup(); }
  } });
  const binding = { kind: 'source' as const, sourceIdentity: current.producer.sourceIdentity };
  const store = (pluginName: string) => ({ cwd, env, ...current.producer, pluginName, scope: 'user' as const });
  const file = (name: string) => resolvePluginConfigStorePath(store(name));
  const plugins: ConfigProfileDocumentV2['plugins'] = {
    'team/alpha': { binding, common: { set: { registry: [{ key: 'new' }] } },
      platforms: { codex: { set: { mode: 'fast' } }, claude: { set: { mode: 'slow' } } } },
    'team/beta': { binding, common: { set: { selected: 'new' } } },
  };
  const batch = { env, cwd, mode: 'apply' as const, context: 'user' as const, plugins, yes: true };
  return { batch, store, file, refresh, current, binding, live: () => readManagedCommandPackage(current.producer, env) };
}

it('rejects a multilayer patch that invalidates a saved reference in another plugin', async () => {
  const { batch: { cwd, env }, file, store } = await fixture();
  await writePluginConfigStore({ ...store('beta'), values: { selected: 'old' } });
  const patch = async (key: string) => runCliEntry(['plugin', 'config', 'patch', 'team/alpha', '--value-stdin', '--json'],
    { cwd, env, stdin: Readable.from([JSON.stringify({ layers: { common: { set: { mode: 'first' } },
      platforms: { codex: { set: { registry: [{ key }] } } } } })]) });
  const result = await patch('new');
  expect(result.parseJsonStdout()).toMatchObject({ diagnostics: [expect.objectContaining({ code: 'configReferenceInUse' })] });
  expect(await fs.pathExists(file('alpha'))).toBe(false);
  expect((await patch('old')).exitCode).toBe(0);
  expect(await fs.readJson(file('alpha'))).toMatchObject({ common: { mode: 'first' }, platforms: { codex: { registry: [{ key: 'old' }] } } });
});

describe('profile batch preparation and recovery', () => {
  it.each([0, 1])('stops before store %i on abort and releases staging and the write lock', async (stop) => {
    const { batch, file } = await fixture();
    const { layout } = getCurrentSourceTestIsolation();
    const controller = new AbortController();
    const result = await applyPluginConfigBatch({ ...batch, signal: controller.signal, onBeforeStoreWrite(_, index) {
      if (index === stop) controller.abort();
    } });
    const ids = ['team/alpha', 'team/beta'];
    expect(result).toMatchObject({ blockers: [{ code: 'operationInterrupted' }], configWrite: {
      state: stop ? 'partial' : 'notStarted', writtenPlugins: ids.slice(0, stop),
      unattemptedPlugins: ids.slice(stop), failedPlugins: [],
    } });
    const receipt = projectConfigProfileApplyReceipt(result);
    expect.soft(publicExitCode(receipt)).toBe(stop ? 4 : 1);
    expect.soft(receipt).toMatchObject(stop ? { status: 'partial' } : { status: 'failed', nextActions: [],
      data: { confirmation: null, apply: { state: 'skipped' } } });
    expect(await fs.pathExists(file('alpha'))).toBe(stop === 1);
    expect(await fs.pathExists(file('beta'))).toBe(false);
    expect((await fs.readdir(layout.tmpDir)).filter((name) => name.startsWith('aw-command-package-'))).toEqual([]);
    expect((await applyPluginConfigBatch(batch)).configWrite.state).toBe('succeeded');
  });

  it('reports unconfirmed cleanup before the first write as an execution failure', async () => {
    const { batch } = await fixture();
    const receipt = projectConfigProfileApplyReceipt(await applyPluginConfigBatch({ ...batch, onBeforeStoreWrite() {
      throw Object.assign(new Error(), { code: 'processCleanupUnconfirmed' });
    } }));
    expect(receipt).toMatchObject({ status: 'failed', diagnostics: [{ code: 'processCleanupUnconfirmed' }],
      nextActions: [], data: { configWrite: 'notStarted', confirmation: null, apply: { state: 'skipped' } } });
    expect(publicExitCode(receipt)).toBe(1);
  });

  it('refuses an incompatible inherited common snapshot during profile sync', async () => {
    const { batch: { env, cwd }, current, refresh, live } = await fixture(true);
    await refresh('2.0.0');
    await expect(withResolvedCatalogPlugin({ selector: 'team/alpha', cliVersion: '1.0.0', env, consume: async ({ plugin }) => {
      const candidate = await prepareManagedCommandPackage({ plugin, cwd, env, operation: { kind: 'profile-sync',
        selection: { includeCommon: false, platforms: ['codex'], refreshRoutes: false }, activePlatforms: ['codex'] } });
      await candidate.cleanup();
    } })).rejects.toMatchObject({ code: 'commandRuntimeConfigInvalid' });
    expect((await live()).resourceRoot).toBe(current.resourceRoot);
  });

  it('reports failed before any commit and partial only after writing a store', async () => {
    const { batch } = await fixture();
    for (const [mode, index, status, code, flags] of [
      ['apply', 0, 'failed', 1, []],
      ['save-only', 0, 'failed', 1, ['--no-apply']],
      ['save-only', 1, 'partial', 4, ['--no-apply']],
    ] as const) {
      const result = await applyPluginConfigBatch({ ...batch, mode, onBeforeStoreWrite(_, i) {
        if (index === i) throw new Error('I/O failure');
      } });
      const receipt = projectConfigProfileApplyReceipt(result);
      expect(receipt).toMatchObject({ status, data: { configWrite: status } });
      expect.soft(receipt.nextActions).toMatchObject([{ kind: 'command', requiresConfirmation: true,
        argv: ['aw', 'config', 'profile', 'apply', 'batch', '--context', 'user', ...flags] }]);
      expect(result.configWrite.writtenPlugins).toHaveLength(index);
      expect(publicExitCode(receipt)).toBe(code);
    }
  });

  it('protects a retained reference, then repairs half-written stores and publishes both snapshots once', async () => {
    const { store, file, current, batch, live } = await fixture();
    for (const name of ['beta', 'other']) await writePluginConfigStore({ ...store(name), values: { selected: 'old' } });
    await writePluginConfigStore({ ...store('alpha'), platform: 'pi', values: { mode: 'unapplied' } });
    await expect(applyPluginConfigBatch({ ...batch, plugins: { ...batch.plugins,
      'team/other': { binding: batch.plugins['team/beta']!.binding, common: { set: { selected: 'old' } } },
    } })).rejects.toMatchObject({ code: 'configReferenceInUse' });
    expect((await fs.readJson(file('alpha'))).common).toEqual({});

    const interrupted = await applyPluginConfigBatch({ ...batch, onBeforeStoreWrite(_, index) {
      if (index === 1) throw new Error('simulated I/O failure');
    } });
    expect(interrupted.configWrite).toMatchObject({ state: 'partial', writtenPlugins: ['team/alpha'], failedPlugins: [{ pluginId: 'team/beta' }] });
    expect((await live()).resourceRoot).toBe(current.resourceRoot);
    const writes: string[] = [];
    const repaired = await applyPluginConfigBatch({ ...batch, onBeforeStoreWrite(id) { writes.push(id); } });
    expect(writes).toEqual(['team/beta', 'team/other']);
    expect(await fs.pathExists(file('other'))).toBe(false);
    expect(repaired.apply.commandResults).toMatchObject([{ action: 'updated', state: 'completed' }]);
    const { resourceRoot } = await live();
    expect(resourceRoot).not.toBe(current.resourceRoot);
    expect(await fs.readdir(path.dirname(resourceRoot))).toContain(path.basename(current.resourceRoot));
    for (const [platform, mode] of Object.entries({ codex: 'fast', claude: 'slow', pi: 'original' })) {
      expect(await fs.readJson(path.join(resourceRoot, '.aw/runtime-config', platform + '.json'))).toMatchObject({ effectiveValues: { mode } });
    }
    await applyPluginConfigBatch({ ...batch, mode: 'apply-only' });
    expect((await live()).resourceRoot).toBe(resourceRoot);
  });

  it('distinguishes digest and version drift, prioritizes native changes, checks apply-only and unlinks empty stores', async () => {
    const { batch, refresh, store, file, live } = await fixture();
    const preview = () => applyPluginConfigBatch({ ...batch, dryRun: true });
    await refresh('1.0.0', false, 'changed');
    expect((await preview()).upgradeBlockers).toMatchObject([{ kind: 'commandPackage', code: 'sourceContentMismatch' }]);
    await refresh('1.1.0');
    expect((await preview()).upgradeBlockers).toMatchObject([{ code: 'configApplyVersionMismatch' }]);
    await refresh('1.2.0', true);
    expect((await preview()).upgradeBlockers).toMatchObject([{ code: 'nativeToolSyncRequired' }]);
    expect(await fs.pathExists(file('alpha'))).toBe(false);
    await writePluginConfigStore({ ...store('alpha'), platform: 'pi', values: { mode: 'unapplied' } });
    await expect(applyPluginConfigBatch({ ...batch, mode: 'apply-only' })).rejects.toMatchObject({ code: 'profileDrifted' });
    expect(await applyPluginConfigBatch({ ...batch, mode: 'save-only' })).toMatchObject({ configWrite: { state: 'succeeded' }, confirmation: null });
    expect((await live()).record.pluginVersion).toBe('1.0.0');
    const upgraded = await applyPluginConfigBatch({ ...batch, mode: 'apply-only', allowUpgradeSync: true });
    expect(upgraded.previewCommandPackages).toMatchObject([{ action: 'upgrade' }]);
    expect(upgraded.confirmation?.effects).toContainEqual(expect.objectContaining({ code: 'upgradeCommandPackage' }));
    expect((await live()).record.pluginVersion).toBe('1.2.0');
    expect(await fs.readJson(path.join((await live()).resourceRoot, '.aw/runtime-config/pi.json')))
      .toMatchObject({ effectiveValues: { mode: 'original' } });
    await writePluginConfigStore({ ...store('other'), values: { selected: 'new' } });
    await applyPluginConfigBatch({ ...batch, mode: 'save-only', plugins: {} });
    expect(await fs.pathExists(file('other'))).toBe(false);
  });
});

it('reconciles both native and generic deliveries after interruption, retains saved settings after a host error and retries', async () => {
  const { createCodexNativeTestRuntime } = await import('../helpers/codex-native-fixture.js');
  const { installNativeTestDiscovery } = await import('../helpers/native-execution-fixture.js');
  const { runRecovery } = await import('../../src/lifecycle/operation.js');
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout } = isolation;
  const cwd = layout.fixtureCwd;
  const root = path.join(cwd, 'catalog');
  const names = ['one', 'two'];
  installNativeTestDiscovery({ platforms: ['codex'] });
  let fail = false;
  const codex = await createCodexNativeTestRuntime(isolation, { rejectAdd: (id) => fail && id.startsWith('one@') });
  for (const name of names) {
    await fs.outputFile(path.join(root, 'plugins', name, 'render.mjs'), [
      "import fs from 'node:fs';",
      "const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));",
      'const name = ' + JSON.stringify(name) + ';',
      "const files = { 'SKILL.md': { text: `---\\nname: ${name}\\ndescription: Profile test fixture.\\n---\\n${c.config.values.mode}\\n` }, 'README.md': { text: '# Fixture\\n' } };",
      "console.log(JSON.stringify({version:3, components:c.allowedOutputKinds.includes('skill')?[{id:name,kind:'skill',name,content:{files}}]:[],omitted:[],unmet:[]}));",
    ].join('\n'));
  }
  const sync = async (version: string) => {
    await createDependencyCatalogSnapshotFixture(root, names.map((name) => ({
      name, configureManifest(manifest) {
        manifest.version = version;
        manifest.platforms = ['generic', 'codex'];
        manifest.extensions = undefined;
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'initial' } } };
        manifest.artifacts = { configKeys: ['mode'] };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      },
    })));
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  };
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
  await sync('1.0.0');
  await setTargets({ cwd, env, scope: 'user' }, ['generic', 'codex']);
  const options = { cwd, env, context: 'user' as const, yes: true, nativeCliRunner: codex.nativeCliRunner };
  const installed = await runRecovery('install', ['team/one', 'team/two'], { ...options, scope: 'user', cliVersion: '1.0.0' }, options);
  expect(installed.ok, JSON.stringify(installed.blockers)).toBe(true);
  const sourceIdentity = await withResolvedCatalogPlugin({ selector: 'team/one', cliVersion: '1.0.0', env,
    consume: ({ plugin }) => plugin.sourceIdentity! });
  const plugins = Object.fromEntries(names.map((name) => ['team/' + name,
    { binding: { kind: 'source' as const, sourceIdentity }, common: { set: { mode: 'updated' } } }]));
  const events: string[] = [];
  const batch = { ...options, plugins, mode: 'apply' as const,
    onProgress(event: import('../../src/output/progress-jsonl.js').OperationProgressFrame) {
      if (event.stage === 'deliver') events.push(event.target + '/' + event.status);
    } };
  const partial = await applyPluginConfigBatch({ ...batch, onBeforeStoreWrite(_, index) { if (index === 1) throw Error(); } });
  expect(partial.configWrite, JSON.stringify(partial)).toMatchObject({ state: 'partial', writtenPlugins: ['team/one'] });
  const recovered = await applyPluginConfigBatch(batch);
  expect(recovered.configWrite.writtenPlugins, JSON.stringify(recovered)).toEqual(['team/two']);
  expect(recovered.apply.state, JSON.stringify(recovered)).toBe('succeeded');
  for (const name of names) {
    const generic = path.join(layout.homeDir, '.agents/skills', name, 'SKILL.md');
    const native = path.join([...codex.marketplaces.values()][0]!, 'plugins', name, 'skills', name, 'SKILL.md');
    for (const file of [generic, native]) expect(await fs.readFile(file, 'utf8')).toContain('updated');
  }
  for (const target of ['codex', 'generic']) for (const state of ['pending', 'running', 'done']) expect(events).toContain(target + '/' + state);
  plugins['team/one']!.common.set.mode = 'pending';
  await applyPluginConfigBatch({ ...batch, mode: 'save-only' });
  expect((await applyPluginConfigBatch({ ...batch, mode: 'apply-only', dryRun: true })).upgradeBlockers).toEqual([]);
  for (const state of ['pending', 'running']) {
    const controller = new AbortController();
    const receipt = projectConfigProfileApplyReceipt(await applyPluginConfigBatch({ ...batch, mode: 'apply-only',
      signal: controller.signal, onProgress(event) {
        if (event.stage === 'deliver' && event.status === state) controller.abort();
      } }));
    expect.soft(receipt, state).toMatchObject({ status: state === 'pending' ? 'failed' : 'partial',
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'operationInterrupted' })]),
      data: { configWrite: 'notStarted', apply: { state: state === 'pending' ? 'skipped' : 'partial' } } });
    expect.soft(publicExitCode(receipt), state).toBe(state === 'pending' ? 1 : 4);
  }
  await fs.appendFile(path.join(root, 'plugins/one/render.mjs'), '\n// changed source, identical output\n');
  await sync('1.0.0');
  const drift = await applyPluginConfigBatch({ ...batch, dryRun: true });
  expect(drift.previewTargets.filter(({ pluginId }) => pluginId === 'team/one')).toEqual(expect.arrayContaining(
    ['generic', 'codex'].map((target) => expect.objectContaining({ target, action: 'blocked', blockerCodes: ['sourceContentMismatch'] }))));
  expect(projectConfigProfileApplyReceipt(drift).data.upgradeBlockers).toEqual([{
    kind: 'plugin', id: 'team/one', code: 'sourceContentMismatch', installedVersion: '1.0.0', activeVersion: '1.0.0',
    syncRootPluginIds: ['team/one'],
  }]);
  const confirmed = await applyPluginConfigBatch({ ...batch, allowUpgradeSync: true });
  expect(confirmed.confirmation?.effects).toContainEqual(expect.objectContaining({ code: 'upgradePlugin' }));
  expect(confirmed.apply.state, JSON.stringify(confirmed)).toBe('succeeded');
  expect((await applyPluginConfigBatch({ ...batch, dryRun: true })).upgradeBlockers).toEqual([]);
  fail = true;
  plugins['team/one']!.common.set.mode = 'retry';
  const profiles = resolveConfigProfilesDir(env);
  await fs.outputJson(path.join(profiles, 'other.json'), { schemaVersion: 2, id: 'other', name: 'Other', plugins });
  const update = { ...options, profileId: 'default', mode: 'apply' as const, mutation: { kind: 'update' as const, from: 'other' } };
  const failed = await applyPluginConfigBatch(update);
  expect(failed, JSON.stringify(failed)).toMatchObject({ configWrite: { state: 'succeeded' }, apply: { state: 'partial' } });
  expect(projectConfigProfileApplyReceipt(failed).status).toBe('partial');
  expect(await fs.readJson(path.join(profiles, '_state.json'))).toEqual({ schemaVersion: 1, activeProfileId: 'default' });
  expect(await fs.readJson(path.join(profiles, 'default.json'))).toMatchObject({ id: 'default', plugins });
  fail = false;
  const retried = await applyPluginConfigBatch({ ...update, mode: 'apply-only' });
  expect(retried.apply.state, JSON.stringify(retried)).toBe('succeeded');
  await sync('2.0.0');
  const blocked = await applyPluginConfigBatch({ ...batch, dryRun: true });
  expect(blocked.upgradeBlockers).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'plugin', id: 'team/one', code: 'configApplyVersionMismatch' })]));
  const review = await applyPluginConfigBatch({ ...batch, allowUpgradeSync: true, yes: false });
  expect(review.blockers).toContainEqual(expect.objectContaining({ code: 'confirmationRequired' }));
  expect(review.confirmation?.effects.filter(({ code }) => code === 'upgradePlugin')).toHaveLength(2);
  const upgraded = await applyPluginConfigBatch({ ...batch, allowUpgradeSync: true });
  expect(upgraded.apply.state, JSON.stringify(upgraded.blockers)).toBe('succeeded');
  expect((await applyPluginConfigBatch({ ...batch, dryRun: true })).upgradeBlockers).toEqual([]);

  const active = path.join(profiles, 'default.json');
  const document = await fs.readJson(active);
  document.plugins['team/one'].common.set.mode = false;
  document.plugins['lost/third'] = plugins['team/two'];
  await fs.writeJson(active, document);
  const prune = { ...options, profileId: 'default', mode: 'apply' as const, mutation: { kind: 'prune' as const } };
  const controller = new AbortController();
  const pruned = await applyPluginConfigBatch({ ...prune, signal: controller.signal, onProgress(event) {
    if (event.stage === 'deliver' && event.status === 'running') controller.abort();
  } });
  expect(pruned).toMatchObject({ configWrite: { state: 'succeeded' }, apply: { state: 'partial' },
    profile: { remainingBlockingIssues: [{ kind: 'sourceMissing' }] } });
  const cleaned = await fs.readFile(active, 'utf8');
  expect(JSON.parse(cleaned).plugins).toEqual({ 'team/two': plugins['team/two'], 'lost/third': plugins['team/two'] });
  const retry = await applyPluginConfigBatch({ ...prune, mode: 'apply-only' });
  expect(retry).toMatchObject({ blockers: [], configWrite: { state: 'notStarted' }, apply: { state: 'succeeded' },
    profile: { removedIssues: [], remainingBlockingIssues: [{ kind: 'sourceMissing' }] } });
  expect(await fs.readFile(active, 'utf8')).toBe(cleaned);
}, 60_000);

it('limits a shared Codex dependency upgrade with a project supplement to its consuming roots', async () => {
  const { createCodexNativeTestRuntime } = await import('../helpers/codex-native-fixture.js');
  const { installNativeTestDiscovery } = await import('../helpers/native-execution-fixture.js');
  const { runRecovery } = await import('../../src/lifecycle/operation.js');
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout } = isolation;
  const cwd = layout.fixtureCwd;
  const root = path.join(cwd, 'catalog');
  installNativeTestDiscovery({ platforms: ['codex'] });
  const { nativeCliRunner } = await createCodexNativeTestRuntime(isolation);
  await fs.ensureDir(path.join(cwd, '.git'));
  await fs.ensureDir(root);
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
  const sync = async (version: string) => {
    await createDependencyCatalogSnapshotFixture(root, [
      { name: 'dep', configureManifest(manifest) {
        manifest.version = version;
        manifest.extensions = { ...manifest.extensions, agents: [{ name: 'reviewer', description: 'Review.', prompt: 'Review changes.' }] };
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
      } },
      { name: 'userroot', dependencies: ['dep'] },
      { name: 'projroot', dependencies: ['dep'] },
      { name: 'unrelated-proj' },
    ]);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  };
  await sync('1.0.0');
  await setTargets({ cwd, env, scope: 'user' }, ['codex']);
  const options = { cwd, env, yes: true, nativeCliRunner };
  for (const scope of ['user', 'project'] as const) {
    const roots = scope === 'user' ? ['team/userroot'] : ['team/projroot', 'team/unrelated-proj'];
    const installed = await runRecovery('install', roots, { ...options, scope, context: scope, cliVersion: '1.0.0' }, options);
    expect(installed.ok, JSON.stringify(installed.blockers)).toBe(true);
  }
  await sync('2.0.0');
  const sourceIdentity = await withResolvedCatalogPlugin({ selector: 'team/dep', cliVersion: '1.0.0', env,
    consume: ({ plugin }) => plugin.sourceIdentity! });
  const preview = await applyPluginConfigBatch({ ...options, context: 'project', mode: 'apply', dryRun: true,
    plugins: { 'team/dep': { binding: { kind: 'source', sourceIdentity }, common: { set: { mode: 'new' } } } } });
  expect(preview.previewTargets).toEqual(expect.arrayContaining(['user', 'project'].map((scope) =>
    expect.objectContaining({ pluginId: 'team/dep', target: 'codex', scope, blockerCodes: ['configApplyVersionMismatch'] }))));
  expect(preview.upgradeBlockers).toMatchObject([{ id: 'team/dep', code: 'configApplyVersionMismatch',
    syncRootPluginIds: ['team/projroot', 'team/userroot'] }]);
}, 30000);

it('routes a dependency upgrade to just its desired roots and detects a legacy portable static source change', async () => {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const root = path.join(cwd, 'catalog');
  const sync = async (text: string, version: string) => {
    await fs.outputFile(path.join(root, 'plugins/dep/skills/dep/SKILL.md'), `---\nname: dep\ndescription: Demo.\n---\n${text}\n`);
    await fs.outputFile(path.join(root, 'plugins/dep/skills/dep/README.md'), '# Demo\n');
    await createDependencyCatalogSnapshotFixture(root, [
      { name: 'dep', configureManifest(manifest) {
        manifest.version = version;
        manifest.platforms = ['generic'];
        manifest.extensions = undefined;
        manifest.skills = './skills';
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
      } },
      ...['zeta', 'alpha', 'other'].map((name) => ({ name, dependencies: name === 'other' ? [] : ['dep'],
        configureManifest(manifest: import('../../src/types.js').PluginMeta['manifest']) {
          manifest.platforms = ['generic'];
        } })),
    ]);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  };
  await fs.ensureDir(root);
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
  await sync('first', '1.0.0');
  await setTargets({ cwd, env, scope: 'user' }, ['generic']);
  const { runRecovery } = await import('../../src/lifecycle/operation.js');
  const options = { cwd, env, context: 'user' as const, yes: true };
  const installed = await runRecovery('install', ['team/zeta', 'team/alpha', 'team/other'],
    { ...options, scope: 'user', cliVersion: '1.0.0' }, options);
  expect(installed.ok, JSON.stringify(installed.blockers)).toBe(true);
  const sourceIdentity = await withResolvedCatalogPlugin({ selector: 'team/dep', cliVersion: '1.0.0', env,
    consume: ({ plugin }) => plugin.sourceIdentity! });
  const batch = { ...options, mode: 'apply' as const, plugins: { 'team/dep': {
    binding: { kind: 'source' as const, sourceIdentity }, common: { set: { mode: 'new' } },
  } } };
  const marker = path.join(layout.homeDir, '.agents/skills/dep/.agent-workflows-owner.json');
  const owner = await fs.readJson(marker);
  const catalog = await fs.readJson(path.join(root, 'catalog-manifest.json'));
  const content = catalog.entries.find(({ name }: { name: string }) => name === 'dep').contentDigest;
  expect(owner.sourceContentDigest).toBe(content);
  delete owner.sourceContentDigest;
  owner.deployment.staticInputDigest = portableStaticInputDigest(content, 'generic', 'user', true);
  await fs.writeJson(marker, owner);
  expect((await applyPluginConfigBatch({ ...batch, dryRun: true })).upgradeBlockers).toEqual([]);
  await sync('second', '1.0.0');
  const roots = ['team/alpha', 'team/zeta'];
  const drift = await applyPluginConfigBatch(batch);
  expect.soft(drift.configWrite.state).toBe('notStarted');
  expect.soft(drift.upgradeBlockers).toMatchObject([{ id: 'team/dep', code: 'sourceContentMismatch', syncRootPluginIds: roots }]);
  await sync('third', '2.0.0');
  const version = await applyPluginConfigBatch({ ...batch, dryRun: true });
  expect(projectConfigProfileApplyReceipt(version).data.upgradeBlockers)
    .toMatchObject([{ id: 'team/dep', code: 'configApplyVersionMismatch', syncRootPluginIds: roots }]);

  await fs.ensureDir(path.join(cwd, '.git'));
  const project = { ...options, context: 'project' as const, scope: 'project' as const, cliVersion: '1.0.0' };
  const direct = await runRecovery('install', ['team/dep'], project, options);
  expect(direct.ok, JSON.stringify(direct.blockers)).toBe(true);
  const preview = () => applyPluginConfigBatch({ ...batch, context: 'project', dryRun: true });
  const userOnly = await preview();
  expect.soft(userOnly.upgradeBlockers).toMatchObject([{ id: 'team/dep', installedVersion: '1.0.0', syncRootPluginIds: roots }]);
  expect((await runRecovery('sync', roots, project, options)).ok).toBe(true);
  await sync('fourth', '3.0.0');
  const both = await preview();
  expect(both.upgradeBlockers).toMatchObject([{ id: 'team/dep', installedVersion: '2.0.0',
    syncRootPluginIds: ['team/alpha', 'team/dep', 'team/zeta'] }]);
  expect((await runRecovery('sync', both.upgradeBlockers[0]!.syncRootPluginIds!, project, options)).ok).toBe(true);
  expect((await preview()).upgradeBlockers).toEqual([]);
}, 30000);
