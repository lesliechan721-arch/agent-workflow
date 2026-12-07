import path from 'node:path';

import fs from 'fs-extra';
import { expect, it, vi } from 'vitest';

import { normalizePluginConfigDefinition } from '../../src/utils/manifest.js';
import { readCatalogGenerationState } from '../../src/utils/catalog-generation-state.js';
import { resolveCatalogStoreLocation } from '../../src/utils/catalog-generation-store.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import * as catalogSnapshot from '../../src/utils/catalog-snapshot.js';
import { resolvePluginConfigStorePath } from '../../src/utils/plugin-config.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const selector = 'team/consumer';

async function fixture() {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  const root = path.join(cwd, 'catalog');
  const marker = path.join(cwd, 'suggestion-ran');
  const script = 'scripts/suggest.mjs';
  await fs.outputFile(path.join(root, 'plugins/provider', script), [
    "import fs from 'node:fs';",
    `fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    "process.stdout.write(JSON.stringify({ schemaVersion: 2, status: 'ok', items: [{ value: 'remote', title: 'Remote' }] }));",
  ].join('\n'));
  await createDependencyCatalogSnapshotFixture(root, [
    {
      name: 'provider',
      configureManifest(manifest) {
        manifest.config = normalizePluginConfigDefinition({
          schemaVersion: 5,
          fields: {
            registry: {
              type: 'array',
              default: [{ key: 'remote', label: 'Remote' }],
              validation: { uniqueBy: 'key' },
              items: {
                type: 'object',
                properties: { key: { type: 'string', required: true }, label: { type: 'string', required: true } },
                additionalProperties: false,
              },
            },
          },
        });
        manifest.scripts = { config: { suggestions: { runner: 'node', path: `./${script}`, timeoutMs: 5000 } } };
      },
    },
    {
      name: 'consumer',
      dependencies: ['provider'],
      configureManifest(manifest) {
        manifest.config = normalizePluginConfigDefinition({
          schemaVersion: 5,
          fields: {
            selected: {
              type: 'string',
              default: 'native',
              valueRef: { plugin: 'provider', field: 'registry', key: 'key', label: 'label', include: ['native'] },
            },
            suggested: { type: 'string', suggestions: { plugin: 'provider', provider: 'registry-items' } },
          },
        });
      },
    },
    { name: 'unrelated' },
  ]);
  await replaceCatalogSourcesConfig({
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] },
    expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    env,
  });
  const location = { cwd, env, interactive: false };
  const sync = await runCliEntry(['source', 'sync', 'team', '--yes', '--json'], location);
  expect(sync.exitCode, sync.stdout).toBe(0);
  const active = (await readCatalogGenerationState(env)).sources.team!.active!;
  const { snapshotRoot } = resolveCatalogStoreLocation({ ...active, env });
  return {
    location,
    root,
    marker,
    snapshotRoot,
    store: resolvePluginConfigStorePath({ sourceId: 'team', pluginName: 'consumer', scope: 'user', cwd, env }),
    script: path.join(snapshotRoot, 'plugins/provider', script),
    config: (command: string[]) => runCliEntry(['plugin', 'config', ...command, '--json'], location),
  };
}

const set = ['set', selector, 'selected', '--value-json', '"remote"'];
const get = ['get', selector, 'selected'];
const suggestions = ['suggestions', selector, 'suggested'];

async function observeCatalogWork(run: () => Promise<Awaited<ReturnType<typeof runCliEntry>>>) {
  const readTransport = vi.spyOn(catalogSnapshot, 'readCatalogSnapshotTransport');
  const validateTransport = vi.spyOn(catalogSnapshot, 'validateCatalogSnapshotTransport');
  const readFile = vi.spyOn(fs, 'readFile');
  try {
    const result = await run();
    return {
      result,
      transportPasses: readTransport.mock.calls.length + validateTransport.mock.calls.length,
      reads: readFile.mock.calls.map(([file]) => String(file)),
    };
  } finally {
    readFile.mockRestore();
    validateTransport.mockRestore();
    readTransport.mockRestore();
  }
}

it('reads and saves through the CLI without validating unrelated plugin payloads', async () => {
  const f = await fixture();
  await fs.appendFile(path.join(f.snapshotRoot, 'plugins/unrelated/README.md'), '\ndamaged\n');
  const checks = [
    { args: set, data: { configWrite: 'succeeded' } },
    { args: ['get', 'consumer', 'selected'], data: { fields: [expect.objectContaining({ key: 'selected', value: 'remote' })] } },
    { args: ['schema', selector], data: { fields: { selected: expect.objectContaining({ type: 'string' }) } } },
    { args: ['unset', selector, 'selected'], data: { configWrite: 'succeeded' } },
    { args: get, data: { fields: [expect.objectContaining({ key: 'selected', value: 'native' })] } },
    { args: set, data: { configWrite: 'succeeded' } },
    { args: ['reset', selector, '--yes'], data: { configWrite: 'succeeded', removedKeys: ['selected'] } },
  ];
  for (const { args, data } of checks) {
    const { result, transportPasses, reads } = await observeCatalogWork(() => f.config(args));
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.parseJsonStdout()).toMatchObject({ data });
    expect(transportPasses, args[0]).toBe(0);
    const consumerManifest = path.join(f.snapshotRoot, 'plugins/consumer/.agents-plugin/plugin.json');
    const providerManifest = path.join(f.snapshotRoot, 'plugins/provider/.agents-plugin/plugin.json');
    const unrelatedManifest = path.join(f.snapshotRoot, 'plugins/unrelated/.agents-plugin/plugin.json');
    expect(reads.filter((file) => file === consumerManifest).length, `${args[0]}: consumer`).toBe(1);
    expect(reads.filter((file) => file === providerManifest).length, `${args[0]}: provider`).toBe(1);
    expect(reads.filter((file) => file === unrelatedManifest).length, `${args[0]}: unrelated`).toBe(0);
  }
});

it('runs the selected suggestion provider despite unrelated payload damage', async () => {
  const f = await fixture();
  await fs.appendFile(path.join(f.snapshotRoot, 'plugins/unrelated/README.md'), '\ndamaged\n');
  const { result, transportPasses, reads } = await observeCatalogWork(() => f.config(suggestions));
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.parseJsonStdout()).toMatchObject({ data: { status: 'ok', items: [{ value: 'remote', title: 'Remote' }] } });
  expect(await fs.readFile(f.marker, 'utf8')).toBe('ran');
  expect(transportPasses).toBe(0);
  expect(reads.some((file) => file.startsWith(path.join(f.snapshotRoot, 'plugins/unrelated/')))).toBe(false);
  expect(reads.filter((file) => path.basename(file) === 'marketplace.json')).toHaveLength(0);
  expect(reads.filter((file) => file === path.join(f.snapshotRoot, 'plugins/consumer/.agents-plugin/plugin.json'))).toHaveLength(1);
});

it('reads a redacted stored field after its plugin leaves the Active catalog', async () => {
  const f = await fixture();
  const seeded = await f.config(set);
  expect(seeded.exitCode, seeded.stdout).toBe(0);
  await fs.remove(path.join(f.root, 'plugins/consumer'));
  await fs.remove(path.join(f.root, 'plugins/provider'));
  await createDependencyCatalogSnapshotFixture(f.root, [{ name: 'unrelated' }]);
  const catalogManifest = path.join(f.root, 'catalog-manifest.json');
  await fs.writeJson(catalogManifest, { ...await fs.readJson(catalogManifest), catalogVersion: '1.0.1' });
  const sync = await runCliEntry(['source', 'sync', 'team', '--yes', '--json'], f.location);
  expect(sync.exitCode, sync.stdout).toBe(0);
  const active = (await readCatalogGenerationState(f.location.env)).sources.team!.active!;
  const { snapshotRoot } = resolveCatalogStoreLocation({ ...active, env: f.location.env });
  await fs.appendFile(path.join(snapshotRoot, 'plugins/unrelated/README.md'), '\ndamaged\n');
  const { result, transportPasses } = await observeCatalogWork(() => f.config(get));
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.parseJsonStdout()).toMatchObject({
    data: { fields: [expect.objectContaining({ key: 'selected', value: '[redacted]', canSet: false, canUnset: true })] },
  });
  expect(transportPasses).toBe(0);
});

it('validates transport exactly once for each apply command', async () => {
  const f = await fixture();
  for (const args of [
    [...set, '--apply', '--yes'],
    ['apply', selector, '--yes'],
    ['unset', selector, 'selected', '--apply', '--yes'],
    set,
    ['reset', selector, '--apply', '--yes'],
  ]) {
    const { result, transportPasses } = await observeCatalogWork(() => f.config(args));
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.parseJsonStdout()).toMatchObject({ status: 'success' });
    expect(transportPasses, args[0]).toBe(args.includes('--apply') || args[0] === 'apply' ? 1 : 0);
  }
});

it('blocks apply and detects damage in status for unrelated corrupted payloads', async () => {
  const f = await fixture();
  await fs.appendFile(path.join(f.snapshotRoot, 'plugins/unrelated/README.md'), '\ndamaged\n');
  const flags = ['--apply', '--yes'];
  const attempted = await f.config([...set, ...flags]);
  expect(attempted.exitCode).not.toBe(0);
  expect(attempted.parseJsonStdout()).toMatchObject({
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'catalogGenerationMetadataInvalid' })]),
  });
  expect(await fs.pathExists(f.store)).toBe(false);
  const apply = await f.config(['apply', selector, '--yes']);
  expect(apply.exitCode).not.toBe(0);
  expect(apply.parseJsonStdout()).toMatchObject({
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'sourceActiveUnavailable' })]),
  });
  const status = await runCliEntry(['plugin', 'status', selector, '--json'], f.location);
  expect(status.exitCode).toBe(3);
  expect(status.parseJsonStdout()).toMatchObject({
    status: 'blocked',
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'sourceActiveUnavailable' })]),
    nextActions: expect.arrayContaining([expect.objectContaining({ argv: ['aw', 'source', 'sync', 'team'] })]),
  });
});

it('rejects a changed target manifest and a changed provider script without writing or running them', async () => {
  const f = await fixture();
  const seeded = await f.config(set);
  expect(seeded.exitCode, seeded.stdout).toBe(0);
  const previous = await fs.readFile(f.store);
  await fs.appendFile(f.script, '\n// unapproved bytes\n');
  const rejected = await f.config(suggestions);
  expect(rejected.exitCode).toBe(1);
  expect(rejected.parseJsonStdout()).toMatchObject({
    diagnostics: [expect.objectContaining({ code: 'configSuggestionsUnavailable', message: expect.stringContaining('aw source sync') })],
  });
  expect(await fs.pathExists(f.marker)).toBe(false);
  const dependency = path.join(f.snapshotRoot, 'plugins/provider/.agents-plugin/plugin.json');
  const previousDependency = await fs.readFile(dependency);
  await fs.writeFile(dependency, '{');
  const replaceValue = ['set', selector, 'selected', '--value-json', '"native"'];
  const unsetValue = ['unset', selector, 'selected'];
  for (const args of [get, ['schema', selector], replaceValue, unsetValue]) {
    const dependencyRejected = await f.config(args);
    expect(dependencyRejected.exitCode, dependencyRejected.stdout).toBe(1);
    expect(dependencyRejected.parseJsonStdout()).toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'catalogGenerationMetadataInvalid', message: expect.stringContaining('aw source sync') })],
    });
  }
  expect(await fs.readFile(f.store)).toEqual(previous);
  await fs.writeFile(dependency, previousDependency);
  const file = path.join(f.snapshotRoot, 'plugins/consumer/.agents-plugin/plugin.json');
  const manifest = await fs.readJson(file);
  await fs.writeJson(file, { ...manifest, description: 'changed after sync' });
  for (const args of [get, ['schema', selector], replaceValue, unsetValue]) {
    const result = await f.config(args);
    expect(result.exitCode).toBe(1);
    expect(result.parseJsonStdout()).toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'catalogGenerationMetadataInvalid', message: expect.stringContaining('aw source sync') })],
    });
  }
  expect(await fs.readFile(f.store)).toEqual(previous);
  // Weak-state bundle damage must NOT block schema-independent config reset recovery (§4 #9).
  const resetRecovered = await f.config(['reset', selector, '--yes']);
  expect(resetRecovered.exitCode, resetRecovered.stdout).toBe(0);
  const resetPayload = resetRecovered.parseJsonStdout() as { data: { configWrite?: string; schema?: unknown; removedKeys?: string[] } };
  expect(resetPayload.data.configWrite).toBe('succeeded');
  expect(resetPayload.data.schema).toBeUndefined();
  expect(resetPayload.data.removedKeys).toEqual(['selected']);
  expect(await fs.pathExists(f.store)).toBe(false);
});

it('maps invalid reference candidates to exit 2 without changing the saved bytes', async () => {
  const f = await fixture();
  const seeded = await f.config(set);
  expect(seeded.exitCode, seeded.stdout).toBe(0);
  const previous = await fs.readFile(f.store);
  const attempted = ['set', selector, 'selected', '--value-json', '"invalid-reference"'];
  for (const flags of [[], ['--apply']]) {
    const result = await f.config([...attempted, ...flags]);
    expect(result.exitCode, result.stdout).toBe(2);
    expect(result.parseJsonStdout()).toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'invalidArguments' })],
    });
    expect(result.stdout + result.stderr).not.toContain('invalid-reference');
    expect(await fs.readFile(f.store)).toEqual(previous);
  }
});

it('can still reset saved config when the Active catalog manifest is unreadable', async () => {
  const f = await fixture();
  const seeded = await f.config(set);
  expect(seeded.exitCode, seeded.stdout).toBe(0);
  await fs.writeFile(path.join(f.snapshotRoot, 'catalog-manifest.json'), '{');
  const { result, transportPasses } = await observeCatalogWork(() => f.config(['reset', selector, '--yes']));
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.parseJsonStdout()).toMatchObject({
    data: { configWrite: 'succeeded', resetDisposition: 'deletedFile', removedKeys: ['selected'] },
  });
  expect(transportPasses).toBe(0);
  expect(await fs.pathExists(f.store)).toBe(false);
});

it('verifies transitive plain dependency closures without valueRef on schema, get, set and unset', async () => {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  const root = path.join(cwd, 'plain-closure-catalog');
  await createDependencyCatalogSnapshotFixture(root, [
    { name: 'leaf' },
    { name: 'middle', dependencies: ['leaf'] },
    {
      name: 'plain',
      dependencies: ['middle'],
      configureManifest(manifest) {
        manifest.config = normalizePluginConfigDefinition({
          schemaVersion: 5,
          fields: { mode: { type: 'string', default: 'standard' } },
        });
      },
    },
    { name: 'unrelated' },
  ]);
  await replaceCatalogSourcesConfig({
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] },
    expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    env,
  });
  const location = { cwd, env, interactive: false };
  expect((await runCliEntry(['source', 'sync', 'team', '--yes', '--json'], location)).exitCode).toBe(0);
  const active = (await readCatalogGenerationState(env)).sources.team!.active!;
  const { snapshotRoot } = resolveCatalogStoreLocation({ ...active, env });
  const runConfig = (args: string[]) => runCliEntry(['plugin', 'config', ...args, '--json'], location);

  for (const args of [
    ['schema', 'team/plain'],
    ['get', 'team/plain', 'mode'],
    ['set', 'team/plain', 'mode', '--value-json', '"strict"'],
    ['unset', 'team/plain', 'mode'],
  ]) {
    const { result, transportPasses, reads } = await observeCatalogWork(() => runConfig(args));
    expect(result.exitCode, result.stdout).toBe(0);
    expect(transportPasses, args[0]).toBe(0);
    for (const dep of ['plain', 'middle', 'leaf']) {
      const manifest = path.join(snapshotRoot, 'plugins', dep, '.agents-plugin/plugin.json');
      expect(reads.filter((file) => file === manifest).length, `${args[0]}: ${dep}`).toBe(1);
    }
    const unrelatedManifest = path.join(snapshotRoot, 'plugins/unrelated/.agents-plugin/plugin.json');
    expect(reads.filter((file) => file === unrelatedManifest).length, `${args[0]}: unrelated`).toBe(0);
  }

  expect((await runConfig(['set', 'team/plain', 'mode', '--value-json', '"strict"'])).exitCode).toBe(0);
  const leafManifest = path.join(snapshotRoot, 'plugins/leaf/.agents-plugin/plugin.json');
  await fs.writeFile(leafManifest, '{');
  for (const args of [
    ['schema', 'team/plain'],
    ['get', 'team/plain', 'mode'],
    ['set', 'team/plain', 'mode', '--value-json', '"strict"'],
    ['unset', 'team/plain', 'mode'],
  ]) {
    const rejected = await runConfig(args);
    expect(rejected.exitCode, rejected.stdout).toBe(1);
    expect(rejected.parseJsonStdout()).toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'catalogGenerationMetadataInvalid', message: expect.stringContaining('aw source sync') })],
    });
  }
});

it('fails closed on provider writes when any same-source manifest is damaged and keeps aw source sync guidance on suggestions', async () => {
  const f = await fixture();
  const providerStore = resolvePluginConfigStorePath({
    sourceId: 'team', pluginName: 'provider', scope: 'user', cwd: f.location.cwd, env: f.location.env,
  });
  const seeded = await f.config(['set', 'team/provider', 'registry', '--value-json', JSON.stringify([{ key: 'remote', label: 'Remote' }])]);
  expect(seeded.exitCode, seeded.stdout).toBe(0);
  const previousProviderStore = await fs.readFile(providerStore);

  // Damaging a same-source plugin.json must fail closed with catalogGenerationMetadataInvalid
  // for BOTH adding keys and removing keys (never exit 0 or misreport configReferenceInUse).
  const unrelatedManifest = path.join(f.snapshotRoot, 'plugins/unrelated/.agents-plugin/plugin.json');
  const originalUnrelated = await fs.readFile(unrelatedManifest);
  try {
    await fs.writeFile(unrelatedManifest, '{');
    for (const nextValue of [
      [{ key: 'remote', label: 'Remote' }, { key: 'extra', label: 'Extra' }],
      [],
    ]) {
      const res = await f.config(['set', 'team/provider', 'registry', '--value-json', JSON.stringify(nextValue)]);
      expect(res.exitCode, res.stdout).toBe(1);
      expect(res.parseJsonStdout()).toMatchObject({
        diagnostics: [expect.objectContaining({ code: 'catalogGenerationMetadataInvalid', message: expect.stringContaining('aw source sync') })],
      });
    }
    expect(await fs.readFile(providerStore)).toEqual(previousProviderStore);
  } finally {
    await fs.writeFile(unrelatedManifest, originalUnrelated);
  }

  // Damaging catalog-manifest.json wraps CatalogGenerationError in AggregateError;
  // suggestions must unwrap it and preserve the aw source sync recovery hint.
  await fs.writeFile(path.join(f.snapshotRoot, 'catalog-manifest.json'), '{');
  const rejectedSuggestions = await f.config(suggestions);
  expect(rejectedSuggestions.exitCode, rejectedSuggestions.stdout).toBe(1);
  expect(rejectedSuggestions.parseJsonStdout()).toMatchObject({
    diagnostics: [expect.objectContaining({ code: 'configSuggestionsUnavailable', message: expect.stringContaining('aw source sync') })],
  });
});
