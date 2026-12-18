import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import {
  normalizePluginCommand, normalizePluginConfigDefinition, type ConfigProfileDocumentV1,
} from '@lesliechan721/aw-plugin-core/manifest';

import type { PluginMeta } from '../../src/types.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { withAwHomeMutationLock, type AwHomeMutationToken } from '../../src/utils/aw-home-mutation-lock.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { withResolvedConfigPlugin } from '../../src/utils/multi-source-catalog.js';
import {
  readPluginConfigStore, replacePluginConfigStoreLayer, resolveConfigRead, resolvePluginConfigStorePath,
  setAtomicConfigBeforeRenameHookForTests, withProposedPluginConfigStores, withoutProposedPluginConfigStores,
  writePluginConfigEnvelopeAtomic, writePluginConfigStore,
} from '../../src/utils/plugin-config.js';
import {
  captureConfigProfile, deleteConfigProfile, editConfigProfile, inspectConfigProfile, listConfigProfiles,
  validateConfigProfileDocument,
} from '../../src/utils/plugin-config-profiles.js';
import { analyzePluginConfigMutationImpact } from '../../src/utils/plugin-config-impact.js';
import { preparePluginConfigSuggestions } from '../../src/utils/plugin-config-suggestions.js';
import { resolveAwHome } from '../../src/utils/state-paths.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

function setup() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const home = resolveAwHome(env);
  const id = 'work';
  const file = path.join(home, 'config-profiles', 'work.json');
  const lock = <T>(action: (token: AwHomeMutationToken) => Promise<T>) => withAwHomeMutationLock({ env, action });
  return { env, cwd, home, id, file, lock };
}

const identity = { sourceId: 'team', sourceIdentity: 'sha256:' + 'a'.repeat(64), pluginName: 'provider', scope: 'user' as const };

describe('joint user stores', () => {
  it('commits all layers at once, rejects released leases and unlinks a fully empty document', async () => {
    const f = setup();
    const target = { ...f, ...identity };
    const file = resolvePluginConfigStorePath(target);
    const envelope = { common: { mode: 'work' }, platforms: { codex: { mode: 'dev' }, claude: { mode: 'home' } } };
    const expired = await f.lock(async (awHomeMutationToken) => {
      await writePluginConfigEnvelopeAtomic({ ...target, ...envelope, awHomeMutationToken });
      return awHomeMutationToken;
    });
    const empty = { ...target, common: {}, platforms: { codex: {} } };
    await expect(writePluginConfigEnvelopeAtomic({ ...empty, awHomeMutationToken: expired })).rejects.toThrow(/token/iu);
    expect(await fs.readJson(file)).toMatchObject({ ...envelope, schemaVersion: 6, binding: { sourceIdentity: identity.sourceIdentity } });
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await f.lock((awHomeMutationToken) => writePluginConfigEnvelopeAtomic({ ...empty, awHomeMutationToken }));
    expect(await fs.pathExists(file)).toBe(false);
  });

  it('isolates proposed documents by path and binding while allowing a disk-only baseline', async () => {
    const f = setup();
    const targets = ['provider', 'consumer'].map((pluginName) => ({ ...f, ...identity, pluginName }));
    const stores = new Map<string, { store: Awaited<ReturnType<typeof readPluginConfigStore>>; sourceIdentity: string }>();
    for (const target of targets) {
      await writePluginConfigStore({ ...target, values: { mode: 'old' } });
      const store = replacePluginConfigStoreLayer(await readPluginConfigStore(target), { mode: target.pluginName });
      stores.set(store.path, { store, sourceIdentity: target.sourceIdentity });
    }
    const read = () => Promise.all(targets.map(async (target) => (await readPluginConfigStore(target)).values.mode));
    await withProposedPluginConfigStores(stores, async () => {
      expect(await read()).toEqual(['provider', 'consumer']);
      expect(await withoutProposedPluginConfigStores(read)).toEqual(['old', 'old']);
      expect((await readPluginConfigStore({ ...targets[0]!, sourceIdentity: 'sha256:' + 'b'.repeat(64) })).state).toBe('invalid');
      expect(await read()).toEqual(['provider', 'consumer']);
    });
    expect(await read()).toEqual(['old', 'old']);
  });
});


async function fixture() {
  const f = setup();
  const { env, cwd } = f;
  const root = path.join(cwd, 'catalog');
  await setTargets({ env, cwd, scope: 'user' }, ['codex']);
  await fs.outputFile(path.join(root, 'plugins/provider/scripts/suggest.mjs'), `
    let wire = '';
    for await (const bytes of process.stdin) wire += bytes;
    const { providerConfigValues, profile } = JSON.parse(wire);
    if ('token' in providerConfigValues || profile !== 'common') throw Error('Invalid request');
    console.log(JSON.stringify({ schemaVersion: 2, status: 'ok',
      items: providerConfigValues.registry.map(({ key }) => ({ value: key, title: key })) }));
  `);
  await fs.outputFile(path.join(root, 'plugins/cmd/tools/run.mjs'), 'console.log("ok");');
  await createDependencyCatalogSnapshotFixture(root, [
    { name: 'cmd', configureManifest(manifest) {
      manifest.kind = 'command';
      manifest.extensions = undefined;
      manifest.config = normalizePluginConfigDefinition({ schemaVersion: 5, fields: { mode: { type: 'string' } } });
      manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs' }] } }, manifest);
    } },
    { name: 'provider', configureManifest(manifest) {
      manifest.config = normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
        registry: { type: 'array', default: [{ key: 'base' }], validation: { uniqueBy: 'key' },
          items: { type: 'object', additionalProperties: false, properties: { key: { type: 'string', required: true } } } },
        token: { type: 'string', sensitive: true }, tags: { type: 'set' }, mode: { type: 'string', default: 'basic' },
        count: { type: 'number' }, extra: { type: 'string' }, enabled: { type: 'boolean' },
      }, platforms: { codex: { fields: { localToken: { type: 'string', sensitive: true }, localMode: { type: 'string' } } } } });
      manifest.scripts = { config: { suggestions: { runner: 'node', path: './scripts/suggest.mjs' } } };
    } },
    { name: 'alternate', configureManifest(manifest) {
      manifest.config = normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
        registry: { type: 'array', default: [], validation: { uniqueBy: 'key' },
          items: { type: 'object', additionalProperties: false, properties: { key: { type: 'string', required: true } } } },
      } });
    } },
    ...['first', 'second'].map((name) => ({ name, dependencies: ['provider', 'alternate'],
      configureManifest(manifest: PluginMeta['manifest']) {
        manifest.config = normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
          selected: { type: 'string', default: 'base', valueRef: { plugin: 'provider', field: 'registry', key: 'key' } },
          alternative: { type: 'string', valueRef: { plugin: 'alternate', field: 'registry', key: 'key' } },
          suggested: { type: 'string', suggestions: { plugin: 'provider', provider: 'keys' } },
        } });
      } })),
  ]);
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const sourceIdentity = await withResolvedConfigPlugin({ selector: 'team/provider', cliVersion: '1.0.0', env,
    consume: ({ source }) => source.sourceIdentity });
  const binding = { kind: 'source' as const, sourceIdentity };
  const store = (pluginName: string) => ({ cwd, env, ...identity, pluginName, sourceIdentity });
  const doc = (plugins: ConfigProfileDocumentV1['plugins']): ConfigProfileDocumentV1 =>
    ({ schemaVersion: 1, name: 'Work', id: f.id, plugins });
  const save = (pluginName: string, values: Record<string, unknown>, platform?: 'codex' | 'claude') =>
    writePluginConfigStore({ ...store(pluginName), platform, values });
  const snapshot = async () => {
    const dir = path.join(f.home, 'plugin-config');
    const entries = await fs.readdir(dir, { recursive: true });
    return Promise.all(entries.sort().map(async (entry) => {
      const file = path.join(dir, entry);
      return [entry, (await fs.stat(file)).isFile() ? await fs.readFile(file, 'utf8') : null];
    }));
  };
  return { ...f, doc, save, binding, store, snapshot };
}

describe('external configuration profiles', () => {
  it('captures only saved active layers, skips secrets and preserves the exact selection on overwrite', async () => {
    const f = await fixture();
    await f.lock(async (awHomeMutationToken) => {
      const options = { ...f, awHomeMutationToken };
      await expect(captureConfigProfile(options)).rejects.toThrow(/plugin/iu);
      await f.save('provider', { tags: ['z', 'a'], token: 'hidden', enabled: false });
      await f.save('provider', { localMode: 'codex', localToken: 'hidden' }, 'codex');
      await f.save('provider', { mode: 'inactive' }, 'claude');
      await f.save('cmd', { mode: 'common' });
      await f.save('cmd', { mode: 'historical' }, 'codex');
      const before = await f.snapshot();
      const result = await captureConfigProfile(options);
      expect(result.excludedSensitiveFields).toEqual(expect.arrayContaining([
        { pluginId: 'team/provider', layer: 'common', fieldKey: 'token' },
        { pluginId: 'team/provider', layer: 'codex', fieldKey: 'localToken' },
      ]));
      const doc = await fs.readJson(f.file);
      expect(Object.keys(doc.plugins).sort()).toEqual(['team/cmd', 'team/provider']);
      expect(doc.plugins['team/cmd'].platforms).toBeUndefined();
      expect(Object.keys(doc.plugins['team/provider'].platforms)).toEqual(['codex']);
      expect(doc.plugins['team/provider'].common.set).toEqual({ enabled: false, tags: ['a', 'z'] });
      expect(doc.plugins['team/provider'].common.unset).toContain('mode');
      expect(JSON.stringify(doc)).not.toContain('hidden');
      if (process.platform !== 'win32') expect((await fs.stat(f.file)).mode & 0o777).toBe(0o600);
      expect(await listConfigProfiles(f)).toMatchObject([{ id: f.id, status: 'matched', diffCount: 0 }]);
      expect(await f.snapshot()).toEqual(before);
      const spec = { id: f.id, name: 'Narrow', overwrite: true, selections: [
        { pluginId: 'team/provider', layers: [{ layer: 'common', includeFields: ['mode'] }] },
        { pluginId: 'team/first', layers: [{ layer: 'codex', includeFields: ['selected'] }] },
      ] };
      const original = await fs.readFile(f.file);
      setAtomicConfigBeforeRenameHookForTests(async () => { throw new Error('simulated write failure'); });
      try {
        await expect(captureConfigProfile({ ...options, spec })).rejects.toThrow('simulated write failure');
      } finally {
        setAtomicConfigBeforeRenameHookForTests(undefined);
      }
      expect(await fs.readFile(f.file)).toEqual(original);
      expect(await fs.readdir(path.dirname(f.file))).toEqual(['work.json']);
      await captureConfigProfile({ ...options, spec });
      const narrow = await fs.readJson(f.file);
      expect(narrow.plugins['team/first'].platforms.codex.unset).toEqual(['selected']);
      narrow.plugins['team/provider'].binding.sourceIdentity = identity.sourceIdentity;
      await fs.writeJson(f.file, narrow);
      expect(await listConfigProfiles(f)).toMatchObject([{ status: 'invalid', code: 'profileSourceIdentityMismatch' }]);
      await f.save('provider', { mode: 'new', enabled: true });
      const updated = await f.snapshot();
      await captureConfigProfile({ ...options, overwrite: true });
      const refreshed = await fs.readJson(f.file);
      expect(refreshed.name).toBe('Narrow');
      expect(refreshed.plugins['team/provider']).toMatchObject({ binding: f.binding });
      expect(refreshed.plugins['team/provider'].common.set).toEqual({ mode: 'new' });
      await deleteConfigProfile(options);
      expect(await fs.pathExists(f.file)).toBe(false);
      expect(await f.snapshot()).toEqual(updated);
    });
  });

  it('rejects an unsafe, aliased, newer or mismatched file on read, overwrite and delete without damage', async () => {
    const f = setup();
    const valid = { schemaVersion: 1, id: f.id, name: 'Work', plugins: { 'team/provider': {
      binding: { kind: 'source', sourceIdentity: identity.sourceIdentity }, common: { unset: ['mode'] },
    } } };
    await f.lock(async (awHomeMutationToken) => {
      const options = { ...f, awHomeMutationToken, overwrite: true };
      const refuse = async () => {
        await expect(inspectConfigProfile(options)).rejects.toThrow();
        await expect(captureConfigProfile(options)).rejects.toThrow();
        await expect(deleteConfigProfile(options)).rejects.toThrow();
      };
      for (const change of [{ schemaVersion: 2 }, { id: 'other' }, { ['__proto__']: {} }]) {
        await fs.outputJson(f.file, { ...valid, ...change });
        const bytes = await fs.readFile(f.file);
        await refuse();
        expect(await fs.readFile(f.file)).toEqual(bytes);
      }
      await fs.writeJson(f.file, valid);
      const alias = path.join(path.dirname(f.file), 'WORK.json');
      await fs.rename(f.file, alias);
      await expect(captureConfigProfile(options)).rejects.toThrow(/collision/iu);
      expect(await fs.readJson(alias)).toEqual(valid);
      const other = path.join(f.cwd, 'other.json');
      await fs.rename(alias, other);
      if (process.platform !== 'win32') {
        await fs.symlink(other, f.file);
        await refuse();
        expect((await fs.lstat(f.file)).isSymbolicLink()).toBe(true);
        await fs.unlink(f.file);
      }
      await fs.mkdir(f.file);
      await refuse();
      expect(await fs.readJson(other)).toEqual(valid);
      if (process.platform !== 'win32') {
        const dir = path.dirname(f.file);
        const moved = path.join(f.home, 'elsewhere');
        await fs.rename(dir, moved);
        await fs.symlink(moved, dir, 'dir');
        await expect(deleteConfigProfile(options)).rejects.toThrow(/symbolic link/iu);
      }
    });
  });

  it('guards actual layer secrets, redacts unknown fields, and rejects common writes of platform fields', async () => {
    const f = await fixture();
    const pluginId = 'team/provider';
    const document = f.doc({ [pluginId]: { binding: f.binding, platforms: { codex: { unset: ['localToken'] } } } });
    await f.lock(async (awHomeMutationToken) => {
      const options = { ...f, awHomeMutationToken };
      const denied = { code: 'profileSensitiveFieldDenied' };
      await expect(captureConfigProfile({ ...options, pluginIds: [pluginId], layers: ['codex'], includeFields: ['localToken'] }))
        .rejects.toMatchObject(denied);
      await expect(editConfigProfile({ ...options, create: true, document })).rejects.toMatchObject(denied);
      await expect(resolveConfigRead({ ...f.store('provider'), profileDraft: document })).rejects.toMatchObject(denied);
      await fs.outputJson(f.file, document);
      await expect(inspectConfigProfile(f)).rejects.toMatchObject(denied);
      for (const [id, code] of [[pluginId, 'profileSchemaInvalid'], ['team/gone', 'profilePluginUnavailable'],
        ['lost/provider', 'profileSourceMissing']] as const) {
        await fs.writeJson(f.file, f.doc({ [id]: { binding: f.binding, common: { set: { obsolete: 'do-not-disclose' } } } }));
        const result = await inspectConfigProfile(f);
        expect(result).toMatchObject({ status: 'invalid', code, diffs: [{ targetValue: '[redacted]' }] });
        const [sourceId, pluginName] = id.split('/');
        const offline = await resolveConfigRead({ ...f.store(pluginName!), sourceId, profileId: f.id });
        expect(offline.fields).toMatchObject([{ key: 'obsolete', effectiveValue: '[redacted]', writable: false, valid: false }]);
        expect(JSON.stringify([result, await listConfigProfiles(f), offline])).not.toContain('do-not-disclose');
      }
      await expect(editConfigProfile({ ...options, document: f.doc({
        [pluginId]: { binding: f.binding, common: { set: { localMode: 'test' } } },
      }) })).rejects.toMatchObject({ code: 'profileSchemaInvalid' });
    });
  });

  it('compares normalized sets and resolves every unset using the joint target including broken defaults', async () => {
    const f = await fixture();
    await f.save('provider', { tags: ['z', 'a'], count: 'bad', enabled: false, extra: 'old' });
    await f.save('provider', { mode: 'custom', count: 1, enabled: true, localMode: 'override' }, 'codex');
    await f.save('first', { selected: 'base' });
    await fs.outputJson(f.file, f.doc({
      'team/provider': { binding: f.binding, common: { set: { tags: ['a', 'z'], registry: [{ key: 'new' }], extra: 'new' } },
        platforms: { codex: { unset: ['mode', 'count', 'enabled', 'localMode'] } } },
      'team/first': { binding: f.binding, common: { unset: ['selected'] } },
    }));
    const result = await inspectConfigProfile(f);
    expect(result.diffCount).toBe(7);
    const fields = Object.fromEntries(result.diffs.map((diff) => [diff.fieldKey, diff]));
    expect(fields).toMatchObject({
      tags: { kind: 'unchanged' }, registry: { kind: 'add' }, extra: { kind: 'change' },
      mode: { kind: 'unset', effectiveAfterUnset: { validity: 'valid', sourceLayer: 'default', value: 'basic' } },
      count: { effectiveAfterUnset: { validity: 'invalid', sourceLayer: 'common', issues: [expect.anything()] } },
      enabled: { effectiveAfterUnset: { validity: 'valid', sourceLayer: 'common', value: false } },
      localMode: { effectiveAfterUnset: { validity: 'missing', sourceLayer: 'missing' } },
      selected: { effectiveAfterUnset: { validity: 'invalid', sourceLayer: 'default', issues: [expect.anything()] } },
    });
  });

  it('validates joint changes against untouched consumers and serves unsaved provider suggestions without Store writes', async () => {
    const f = await fixture();
    await f.save('provider', { registry: [{ key: 'old' }], token: 'do-not-disclose' });
    await f.save('alternate', { registry: [{ key: 'other' }] });
    await f.save('first', { selected: 'old', alternative: 'other' });
    await f.save('second', { selected: 'old' });
    const before = await f.snapshot();
    const provider = { binding: f.binding, common: { set: { registry: [{ key: 'new' }] } } };
    const consumer = { binding: f.binding, common: { set: { selected: 'new' } } };
    const partial = f.doc({ 'team/provider': provider, 'team/first': consumer });
    const document = f.doc({ ...partial.plugins,
      'team/alternate': { binding: f.binding, common: { set: { registry: [{ key: 'another' }] } } },
      'team/first': { binding: f.binding, common: { set: { selected: 'new', alternative: 'another' } } },
      'team/second': consumer,
    });
    await expect(validateConfigProfileDocument({ ...f, document: partial })).rejects.toMatchObject({ code: 'configReferenceInUse' });
    await setTargets({ env: f.env, cwd: f.cwd, scope: 'user' }, ['codex', 'generic']);
    const joint = await validateConfigProfileDocument({ ...f, document });
    await withProposedPluginConfigStores(joint.afterStores, async () => {
      const baseline = await validateConfigProfileDocument({ ...f, document });
      expect(baseline.beforeStores.get(resolvePluginConfigStorePath(f.store('first')))?.store.values.selected).toBe('old');
      const referencePlugins = [...joint.plugins.values()].map((plugin) => plugin.manifest.name !== 'first' ? plugin : {
        ...plugin, manifest: { ...plugin.manifest, artifacts: { configKeys: ['selected'] } },
      });
      const visibleTargets = [{ pluginName: 'first', platform: 'codex' as const, scope: 'user' as const }];
      const visibleGenericTargets = [{ pluginName: 'first', pluginId: 'team/first', scope: 'user' as const }];
      const impact = await analyzePluginConfigMutationImpact({
        ...f, scope: 'user', plugin: joint.plugins.get('team/provider')!, referencePlugins,
        visibleTargets, visibleGenericTargets,
        beforeStores: joint.beforeStores, afterStores: joint.afterStores,
      });
      expect(impact.storeChanged).toBe(true);
      expect(impact.referenceBlockers).toEqual([]);
      expect(impact.affectedTargets).toEqual(visibleTargets);
      expect(impact.affectedGenericTargets).toEqual(visibleGenericTargets);
    });
    await withResolvedConfigPlugin({ selector: 'team/first', cliVersion: '1.0.0', env: f.env,
      consume: async ({ plugin, source, catalogReadScope }) => {
        const options = { ...f.store('first'), plugin, catalogSource: source, catalogReadScope, context: 'user' as const };
        const draft = f.doc({ 'team/provider': provider });
        const prepared = await preparePluginConfigSuggestions({ ...options, fieldPath: ['suggested'], profileDraft: draft });
        expect(await prepared.run()).toMatchObject({ items: [{ value: 'new' }] });
        expect(prepared.sharedCacheKey).not.toEqual((await preparePluginConfigSuggestions({ ...options, fieldPath: ['suggested'] })).sharedCacheKey);
        const read = await resolveConfigRead({ ...options, profileDraft: document });
        expect(read.fields.find((field) => field.key === 'selected')?.effectiveValue).toBe('new');
        expect(JSON.stringify(read)).not.toContain('do-not-disclose');
      } });
    expect(await fs.pathExists(f.file)).toBe(false);
    await f.lock(async (awHomeMutationToken) => {
      const options = { ...f, awHomeMutationToken, document, create: true };
      await editConfigProfile({ ...options, dryRun: true });
      expect(await fs.pathExists(f.file)).toBe(false);
      await editConfigProfile(options);
      expect(await inspectConfigProfile(f)).toMatchObject({ status: 'drifted', diffCount: 5 });
      await withResolvedConfigPlugin({ selector: 'team/first', cliVersion: '1.0.0', env: f.env,
        consume: async ({ plugin, source, catalogReadScope }) => {
          const options = { ...f.store('first'), plugin, catalogSource: source, catalogReadScope, context: 'user' as const, profileId: f.id };
          const read = await resolveConfigRead(options);
          expect(read.fields.find((field) => field.key === 'selected')?.effectiveValue).toBe('new');
          const prepared = await preparePluginConfigSuggestions({ ...options, fieldPath: ['suggested'] });
          expect(await prepared.run()).toMatchObject({ items: [{ value: 'new' }] });
        } });
    });
    expect(await f.snapshot()).toEqual(before);
  });
});
