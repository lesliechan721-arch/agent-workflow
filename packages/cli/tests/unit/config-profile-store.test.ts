import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';
import * as directory from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  normalizePluginCommand, normalizePluginConfigDefinition, type ConfigProfileDocumentV2,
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
  captureConfigProfile, deleteConfigProfile, prepareProfileMutation, inspectConfigProfile, listConfigProfiles,
  parseProfileSourceRef, validateConfigProfileDocument,
} from '../../src/utils/plugin-config-profiles.js';
import { cliRoute } from '../../src/ui/cli-routes.js';
import { applyPluginConfigBatch } from '../../src/utils/plugin-config-batch-write.js';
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
  return { env, cwd, home, id, name: 'Work', file, lock };
}

async function editConfigProfile(options: ReturnType<typeof setup> & {
  document: unknown; create?: boolean; awHomeMutationToken: AwHomeMutationToken; dryRun?: boolean;
}) {
  const plan = await prepareProfileMutation(options, options.id, { kind: 'edit', document: options.document, create: options.create });
  if (!options.dryRun) await plan.commit(options.awHomeMutationToken);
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


async function fixture(commandProvider = false) {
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
  if (commandProvider) await fs.outputFile(path.join(root, 'plugins/alternate/tools/run.mjs'), 'console.log("ok");');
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
      if (commandProvider) {
        manifest.kind = 'command';
        manifest.extensions = undefined;
        manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
          routes: { fallback: { runner: 'node', entry: 'run.mjs' } } }, manifest);
      }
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
  const doc = (plugins: ConfigProfileDocumentV2['plugins']): ConfigProfileDocumentV2 =>
    ({ schemaVersion: 2, name: 'Work', id: f.id, plugins });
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
  it('protects platform references to a common provider without that platform on edit and apply', async () => {
    const f = await fixture(true);
    await f.save('alternate', { registry: [{ key: 'old' }] });
    await f.save('first', { alternative: 'old' }, 'codex');
    const before = await f.snapshot();
    const document = f.doc({ 'team/first': { binding: f.binding, platforms: { codex: { set: { alternative: 'old' } } } }, 'team/alternate': { binding: f.binding, common: { set: { registry: [] } } } });
    await expect(f.lock((awHomeMutationToken) => editConfigProfile({ ...f, awHomeMutationToken, create: true, document })))
      .rejects.toMatchObject({ code: 'configReferenceInUse' });
    expect(await fs.pathExists(f.file)).toBe(false);
    await fs.outputJson(f.file, document);
    expect(await applyPluginConfigBatch({ cwd: f.cwd, env: f.env, context: 'user', mode: 'apply', profileId: f.id, yes: true }))
      .toMatchObject({ blockers: [{ code: 'configReferenceInUse' }], configWrite: { state: 'notStarted' } });
    const consumerFirst = f.doc({
      ...document.plugins,
      'team/first': { ...document.plugins['team/first']!, common: { set: { suggested: 'other' } } },
    });
    await expect(validateConfigProfileDocument({ ...f, document: consumerFirst })).rejects.toMatchObject({ code: 'configReferenceInUse' });
    expect(await f.snapshot()).toEqual(before);
  });

  it('preserves healthy values through a repair and identifies only untrusted set fields', async () => {
    const f = await fixture();
    await f.save('cmd', { mode: 'current' });
    await fs.outputJson(f.file, f.doc({
      'team/cmd': { binding: f.binding, common: { set: { mode: 'keep' } } },
      'team/provider': { binding: f.binding, common: { set: { mode: 'safe', obsolete: 'private' } },
        platforms: { claude: { set: { mode: 'private' } } } },
      'lost/plugin': { binding: f.binding, common: { set: { mode: 'private' } } },
    }));
    const result = await inspectConfigProfile(f);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(result.diffs).toContainEqual(expect.objectContaining({ pluginId: 'team/cmd', currentValue: 'current', targetValue: 'keep' }));
    expect(result.redactedFields).toEqual([
      { pluginId: 'team/provider', layer: 'common', fieldKey: 'obsolete' },
      { pluginId: 'team/provider', layer: 'claude', fieldKey: 'mode' },
      { pluginId: 'lost/plugin', layer: 'common', fieldKey: 'mode' },
    ]);
    const { document } = result;
    delete document.plugins['lost/plugin'];
    delete document.plugins['team/provider']!.common!.set!.obsolete;
    delete document.plugins['team/provider']!.platforms;
    await f.lock((awHomeMutationToken) => editConfigProfile({ ...f, document, awHomeMutationToken }));
    expect((await fs.readJson(f.file)).plugins).toMatchObject({
      'team/cmd': { common: { set: { mode: 'keep' } } }, 'team/provider': { common: { set: { mode: 'safe' } } },
    });
  });

  it('projects trusted unset fallbacks from the joint target even when another source is missing', async () => {
    const f = await fixture();
    await f.save('provider', { mode: 'turbo', enabled: true });
    await f.save('provider', { mode: 'slow', enabled: true }, 'codex');
    await f.save('first', { selected: 'base' });
    await fs.outputJson(f.file, f.doc({
      'gone/ghost': { binding: f.binding, common: { set: { mode: 'test' } } },
      'team/provider': { binding: f.binding, common: { set: { mode: 'turbo', enabled: false, registry: [{ key: 'new' }] } },
        platforms: { codex: { set: { obsolete: 'private' } } } },
      'team/first': { binding: f.binding, common: { set: { suggested: 'other' } } },
    }));
    const result = await inspectConfigProfile(f);
    expect(result.status).toBe('invalid');
    const unsets = result.diffs.filter((diff) => diff.kind === 'unset');
    expect(unsets.filter((diff) => diff.effectiveAfterUnset)).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldKey: 'mode', effectiveAfterUnset: { validity: 'valid', sourceLayer: 'common', value: 'turbo' } }),
      expect.objectContaining({ fieldKey: 'enabled', effectiveAfterUnset: { validity: 'valid', sourceLayer: 'common', value: false } }),
      expect.objectContaining({ fieldKey: 'selected', effectiveAfterUnset: expect.objectContaining({ validity: 'invalid', sourceLayer: 'default' }) }),
    ]));
    expect(result.redactedFields?.map(({ pluginId, fieldKey }) => [pluginId, fieldKey]))
      .toEqual([['gone/ghost', 'mode'], ['team/provider', 'obsolete']]);
  });

  it.each(['invalidJson', 'identityMismatch'])('preserves unset diffs and profile diagnostics for a provider with %s', async (invalidCode) => {
    const f = await fixture();
    await f.save('first', { selected: 'base' });
    const provider = f.store('provider');
    if (invalidCode === 'invalidJson') await fs.outputFile(resolvePluginConfigStorePath(provider), '{');
    else await writePluginConfigStore({ ...provider, sourceIdentity: identity.sourceIdentity, values: { mode: 'old' } });
    expect(await readPluginConfigStore(provider)).toMatchObject({ state: 'invalid', invalidCode });

    const consumer = f.doc({ 'team/first': { binding: f.binding, common: { set: { suggested: 'other' } } } });
    await fs.outputJson(f.file, consumer);
    await fs.writeJson(path.join(path.dirname(f.file), 'mixed.json'), {
      ...consumer, id: 'mixed', name: 'Mixed sources', plugins: {
        'gone/ghost': { binding: f.binding, common: { set: { mode: 'test' } } }, ...consumer.plugins,
      },
    });
    const profiles = [
      { id: 'mixed', name: 'Mixed sources', invalidCode: 'profileSourceMissing' },
      { id: f.id, name: 'Work', invalidCode: 'profileSchemaInvalid' },
    ];
    expect((await listConfigProfiles(f)).profiles).toEqual(expect.arrayContaining(profiles.map(profile =>
      expect.objectContaining({ ...profile, status: 'invalid' }))));
    for (const profile of profiles) {
      const result = await inspectConfigProfile({ ...f, id: profile.id });
      expect(result).toMatchObject({ ...profile, status: 'invalid' });
      const diff = result.diffs.find(({ fieldKey }) => fieldKey === 'selected');
      expect(diff).toMatchObject({ fieldKey: 'selected', kind: 'unset', currentValue: 'base' });
      expect(diff).not.toHaveProperty('effectiveAfterUnset');
    }
  });

  it('does not recreate missing update targets', async () => {
    const f = await fixture();
    const result = await applyPluginConfigBatch({ ...f, profileId: f.id, mode: 'apply', context: 'user', yes: true,
      mutation: { kind: 'update', from: 'current' } });
    expect(result.blockers).toMatchObject([{ code: 'profileNotFound' }]);
    expect(await fs.pathExists(f.file)).toBe(false);
  });

  it('reports a single invalid profile when extensions differ only by case', async () => {
    // Simulate a case-sensitive volume on hosts where both names address the same file.
    const names = vi.spyOn(directory, 'readDirectoryNames').mockResolvedValueOnce(['good.json', 'good.JSON']);
    try {
      expect((await listConfigProfiles(setup())).profiles).toMatchObject([
        { id: 'default' },
        { id: 'good', status: 'invalid', invalidCode: 'profileIdCollision' },
      ]);
    } finally { names.mockRestore(); }
  });

  it('isolates malformed files and sensitive profiles in the list', async () => {
    const f = await fixture();
    const pluginId = 'team/provider';
    const clean = f.doc({ [pluginId]: { binding: f.binding, common: { set: { mode: 'test' } } } });
    const unsafe = f.doc({ [pluginId]: { binding: f.binding, common: { set: { token: 'private', mode: 'saved' } } } });
    const file = (id: string) => path.join(path.dirname(f.file), id + '.json');
    await fs.outputJson(f.file, unsafe);
    await fs.writeJson(file('healthy'), { ...clean, id: 'healthy' });
    await fs.writeJson(file('Upper'), unsafe);
    await fs.writeJson(file('future'), { ...clean, id: 'future', schemaVersion: 3 });
    await fs.mkdir(file('directory'));
    if (process.platform !== 'win32') await fs.symlink(f.file, file('link'));
    const list = await listConfigProfiles(f);
    expect(JSON.stringify(list)).not.toContain('private');
    expect(Object.fromEntries(list.profiles.map((item) => [item.id, item.invalidCode ?? item.status]))).toEqual({
      default: 'matched', healthy: 'drifted', work: 'profileSensitiveFieldDenied', Upper: 'profileInvalid',
      future: 'profileVersionUnsupported', directory: 'profileInvalid', ...(process.platform !== 'win32' && { link: 'profileInvalid' }),
    });
  });

  it('refuses to overwrite or delete a file containing sensitive data', async () => {
    const f = await fixture();
    const unsafe = f.doc({ 'team/provider': { binding: f.binding, common: { set: { token: 'private' } } } });
    await fs.outputJson(f.file, unsafe);
    await expect(resolveConfigRead({ ...f.store('provider'), profileId: f.id })).rejects.toMatchObject({ code: 'profileSensitiveFieldDenied' });
    await f.lock(async awHomeMutationToken => {
      const options = { ...f, awHomeMutationToken };
      await expect(editConfigProfile({ ...options, document: f.doc({}) })).rejects.toMatchObject({ code: 'profileSensitiveFieldDenied' });
      await expect(deleteConfigProfile(options)).rejects.toMatchObject({ code: 'profileSensitiveFieldDenied' });
      expect(await fs.readJson(f.file)).toEqual(unsafe);
    });
  });

  it('refuses malformed UTF-8 and duplicate members before reading or mutating profiles', async () => {
    const f = await fixture();
    const json = JSON.stringify(f.doc({ 'team/cmd': { binding: f.binding, common: { set: { mode: 'private' } } } }));
    const malformed = Buffer.from(json);
    malformed[json.indexOf('private')] = 0xff;
    for (const bytes of [malformed, Buffer.from('{"schemaVersion":2,' + json.slice(1)),
      Buffer.from(json.replace('"mode":', '"m\\u006fde":"other","mode":'))]) {
      await fs.outputFile(f.file, bytes);
      await expect(inspectConfigProfile(f)).rejects.toMatchObject({ code: 'profileInvalid' });
      await f.lock(async (awHomeMutationToken) => {
        await expect(deleteConfigProfile({ ...f, awHomeMutationToken })).rejects.toMatchObject({ code: 'profileInvalid' });
        await expect(captureConfigProfile({ ...f, awHomeMutationToken })).rejects.toMatchObject({ code: 'profileInvalid' });
      });
      expect(await fs.readFile(f.file)).toEqual(bytes);
    }
  });

  it('captures only saved active layers, skips secrets and protects existing profiles', async () => {
    const f = await fixture();
    await f.lock(async (awHomeMutationToken) => {
      const options = { ...f, awHomeMutationToken };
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
      expect(doc.plugins['team/provider'].common).not.toHaveProperty('unset');
      expect(JSON.stringify(doc)).not.toContain('hidden');
      if (process.platform !== 'win32') expect((await fs.stat(f.file)).mode & 0o777).toBe(0o600);
      expect((await listConfigProfiles(f)).profiles).toMatchObject([{ id: 'default', active: true }, { id: f.id, status: 'matched', changedFieldCount: 0 }]);
      expect(await f.snapshot()).toEqual(before);
      const original = await fs.readFile(f.file);
      setAtomicConfigBeforeRenameHookForTests(async () => { throw new Error('simulated write failure'); });
      try {
        await expect(editConfigProfile({ ...options, document: { ...doc, name: 'Changed' } })).rejects.toThrow('simulated write failure');
      } finally {
        setAtomicConfigBeforeRenameHookForTests(undefined);
      }
      expect(await fs.readFile(f.file)).toEqual(original);
      expect((await fs.readdir(path.dirname(f.file))).sort()).toEqual(['_state.json', 'default.json', 'work.json']);
      await expect(captureConfigProfile(options)).rejects.toMatchObject({ code: 'profileAlreadyExists' });
      doc.plugins['team/provider'].binding.sourceIdentity = identity.sourceIdentity;
      await fs.writeJson(f.file, doc);
      expect((await listConfigProfiles(f)).profiles).toMatchObject([{ id: 'default' },
        { status: 'invalid', invalidCode: 'profileSourceIdentityMismatch' }]);
      expect(await f.snapshot()).toEqual(before);
    });
  });

  it('rejects an unsafe, aliased, newer or mismatched file on read, overwrite and delete without damage', async () => {
    const f = setup();
    const valid = { schemaVersion: 2, id: f.id, name: 'Work', plugins: { 'team/provider': {
      binding: { kind: 'source', sourceIdentity: identity.sourceIdentity }, common: { set: { mode: 'test' } },
    } } };
    await f.lock(async (awHomeMutationToken) => {
      const options = { ...f, awHomeMutationToken };
      const refuse = async () => {
        await expect(inspectConfigProfile(options)).rejects.toThrow();
        await expect(captureConfigProfile(options)).rejects.toThrow();
        await expect(deleteConfigProfile(options)).rejects.toThrow();
      };
      for (const change of [{ schemaVersion: 1 }, { schemaVersion: 3 }, { id: 'other' }, { ['__proto__']: {} }]) {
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
    const document = f.doc({ [pluginId]: { binding: f.binding, platforms: { codex: { set: { localToken: 'hidden' } } } } });
    await f.lock(async (awHomeMutationToken) => {
      const options = { ...f, awHomeMutationToken };
      const denied = { code: 'profileSensitiveFieldDenied' };
      await expect(editConfigProfile({ ...options, create: true, document })).rejects.toMatchObject(denied);
      await expect(resolveConfigRead({ ...f.store('provider'), profileDraft: document })).rejects.toMatchObject(denied);
      await fs.outputJson(f.file, document);
      await expect(inspectConfigProfile(f)).rejects.toMatchObject(denied);
      for (const [id, code] of [[pluginId, 'profileSchemaInvalid'], ['team/gone', 'profilePluginUnavailable'],
        ['lost/provider', 'profileSourceMissing']] as const) {
        await fs.writeJson(f.file, f.doc({ [id]: { binding: f.binding, common: { set: { obsolete: 'do-not-disclose' } } } }));
        const result = await inspectConfigProfile(f);
        expect(result).toMatchObject({ status: 'invalid', invalidCode: code, diffs: [{ targetValue: '[redacted]' }] });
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
      'team/provider': { binding: f.binding, common: { set: { enabled: false, tags: ['a', 'z'], registry: [{ key: 'new' }], extra: 'new' } } },
      'team/first': { binding: f.binding, common: { set: { suggested: 'other' } } },
    }));
    const result = await inspectConfigProfile(f);
    expect(result.diffs).toContainEqual(expect.objectContaining({
      fieldKey: 'count', layer: 'common', currentValue: '[redacted]', kind: 'unset',
    }));
    expect(result.changedFieldCount).toBe(9);
    const fields = Object.fromEntries(result.diffs.map((diff) => [diff.fieldKey, diff]));
    expect(fields).toMatchObject({
      tags: { kind: 'unchanged' }, registry: { kind: 'add' }, extra: { kind: 'change' },
      mode: { kind: 'unset', effectiveAfterUnset: { validity: 'valid', sourceLayer: 'default', value: 'basic' } },
      count: { effectiveAfterUnset: { validity: 'missing', sourceLayer: 'missing' } },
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
    const partial = f.doc({ 'team/provider': provider, 'team/first': consumer,
      'team/second': { binding: f.binding, common: { set: { selected: 'old' } } } });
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
      expect(await inspectConfigProfile(f)).toMatchObject({ status: 'drifted', changedFieldCount: 5 });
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

  it('distinguishes live current config from a profile literally named "current" across CLI and HTTP routes', async () => {
    const f = await fixture();
    await f.lock(async (awHomeMutationToken) => {
      await f.save('provider', { mode: 'from-profile' });
      await captureConfigProfile({ ...f, awHomeMutationToken, id: 'current', name: 'Literal Current' });
      await f.save('provider', { mode: 'from-live-store' });
    });

    const fromLive = await prepareProfileMutation(f, 'default', { kind: 'update', from: parseProfileSourceRef('current') });
    expect(fromLive.writesStores).toBe(false);
    expect(fromLive.details.document.plugins['team/provider']?.common?.set.mode).toBe('from-live-store');

    const fromNamedProfile = await prepareProfileMutation(f, 'default', { kind: 'update', from: parseProfileSourceRef('profile:current') });
    expect(fromNamedProfile.writesStores).toBe(true);
    expect(fromNamedProfile.details.document.plugins['team/provider']?.common?.set.mode).toBe('from-profile');

    const calls: readonly string[][] = [];
    const runner = {
      runJson: async ({ argv }: { argv: readonly string[] }) => {
        calls.push(argv);
        return { exitCode: 0, result: { schemaVersion: 2 as const, command: 'config.profile.update', status: 'success' as const, data: {}, diagnostics: [], nextActions: [] } };
      },
      runJsonStream: async ({ argv }: { argv: readonly string[] }) => {
        calls.push(argv);
        return { exitCode: 0, result: { schemaVersion: 2 as const, command: 'config.profile.update', status: 'success' as const, data: {}, diagnostics: [], nextActions: [] } };
      },
    };
    const signal = new AbortController().signal;
    await cliRoute(runner as never, { action: 'profileUpdate', match: ['POST /api/profiles/default/update/preview', 'default'] as unknown as RegExpExecArray, mutating: false }, { from: 'current' }, f.cwd, signal);
    await cliRoute(runner as never, { action: 'profileUpdate', match: ['POST /api/profiles/default/update/preview', 'default'] as unknown as RegExpExecArray, mutating: false }, { from: { profileId: 'current' } }, f.cwd, signal);
    expect(calls[0]).toContain('--from');
    expect(calls[0]?.[calls[0].indexOf('--from') + 1]).toBe('current');
    expect(calls[1]).toContain('--from');
    expect(calls[1]?.[calls[1].indexOf('--from') + 1]).toBe('profile:current');
  });
});
