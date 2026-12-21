import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';

import * as mutationLock from '../../src/utils/aw-home-mutation-lock.js';
import type { DebugLogger } from '../../src/output/model.js';
import type { CatalogGenerationProviderSet } from '../../src/utils/catalog-generation-service.js';
import { addCatalogSourceCommand } from '../../src/commands/catalog-source.js';
import {
  activateCatalogSourceGeneration,
  compareCatalogGenerationFreshness,
  probeCatalogSourceFreshness,
  probeCatalogSourceGeneration,
  readCatalogGenerationStatus,
  readRemoteCatalogGenerationStatus,
  recoverCatalogGenerationStateAndActivate,
  repairCatalogSourceGeneration,
  syncCatalogSourceGeneration,
  withCatalogSourceCandidate,
} from '../../src/utils/catalog-generation-service.js';
import type { CatalogGenerationCandidateEvidence, GitCatalogSource } from '../../src/types.js';
import {
  readCatalogGenerationState,
  withCatalogGenerationStateTransaction,
} from '../../src/utils/catalog-generation-state.js';
import {
  createCatalogStoreKey,
  publishCatalogStoreEntry,
  readCatalogStoreEntry,
  replaceDamagedCatalogStoreEntry,
  resolveCatalogStoreLocation,
} from '../../src/utils/catalog-generation-store.js';
import { resolveActiveCatalogGeneration } from '../../src/utils/catalog-generation-resolver.js';
import { CatalogPreparationReadScope, resolveCatalogOperationContext } from '../../src/utils/catalog-operation-context.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { CatalogProviderCompatibilityError } from '../../src/utils/catalog-public-error.js';
import { catalogGitProviderInternal } from '../../src/utils/git-catalog-provider.js';
import { catalogPathProviderInternal } from '../../src/utils/path-catalog-provider.js';
import {
  calculateCatalogSourceConfigFingerprint,
  calculateCatalogSourceIdentity,
} from '../../src/utils/catalog-source-identity.js';
import { validateCatalogSnapshotTransport } from '../../src/utils/catalog-snapshot.js';
import {
  calculateCatalogSourceImpactDigest,
  inspectCatalogSourceImpact,
} from '../../src/utils/catalog-source-impact.js';
import { setNativeCliRunnerOverrideForTests } from '../../src/utils/native-cli.js';
import {
  calculateCatalogSourcesConfigDigest,
  readCatalogSourcesConfigSnapshot,
  replaceCatalogSourcesConfig,
} from '../../src/utils/catalog-sources.js';
import {
  createCatalogSnapshotFixture,
  createDependencyCatalogSnapshotFixture,
  git,
} from '../helpers/catalog-source-fixture.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

function fixturePath(name: string): string {
  return path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, name);
}

async function configurePathSource(sourcePath: string): Promise<void> {
  const isolation = getCurrentSourceTestIsolation();
  const current = await readCatalogSourcesConfigSnapshot(isolation.env);
  const config = {
    schemaVersion: 2 as const,
    sources: [{ id: 'team', type: 'path' as const, path: sourcePath, primary: true }],
  };
  expect(calculateCatalogSourcesConfigDigest(config)).not.toBe('');
  await replaceCatalogSourcesConfig({ config, expectedDigest: current.digest, env: isolation.env });
}

async function arrangeGitCatalog() {
  const env = getCurrentSourceTestIsolation().env;
  const root = fixturePath('git-catalog');
  await createCatalogSnapshotFixture(root);
  await git(root, ['init', '-b', 'catalog/latest'], env);
  await git(root, ['add', '.'], env);
  await git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'snapshot'], env);
  await git(root, ['branch', 'catalog/beta'], env);
  const source: GitCatalogSource = { id: 'team', type: 'git', primary: true, url: root, refPolicy: { type: 'cliChannel' } };
  const current = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [source] }, expectedDigest: current.digest, env });
  return { env, source, options: { sourceId: source.id, cliVersion: '1.0.0', env } };
}

async function arrangeSharedStoreSources(sharedPath = false) {
  const env = getCurrentSourceTestIsolation().env;
  const firstRoot = fixturePath('preparation-first');
  const secondRoot = fixturePath('preparation-copy');
  await createCatalogSnapshotFixture(firstRoot);
  if (!sharedPath) await fs.copy(firstRoot, secondRoot);
  const first = { id: 'team', type: 'path' as const, path: firstRoot, primary: true };
  const second = { id: 'mirror', type: 'path' as const, path: sharedPath ? firstRoot : secondRoot, primary: false };
  const configure = async (sources: Array<typeof first | typeof second>) => {
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources }, expectedDigest: digest, env });
  };
  await configure([first, second]);
  const sync = async (sourceId: string) => (await syncCatalogSourceGeneration({ sourceId, cliVersion: '1.0.0', env, impactConfirmed: true })).active!;
  const initial = await sync(first.id);
  const mirror = await sync(second.id);
  expect(mirror).toMatchObject({ logicalIdentity: initial.logicalIdentity, snapshotDigest: initial.snapshotDigest });
  if (sharedPath) expect(mirror.sourceIdentity).toBe(initial.sourceIdentity);
  else expect(mirror.sourceIdentity).not.toBe(initial.sourceIdentity);
  const { snapshotRoot } = resolveCatalogStoreLocation({ ...initial, env });
  return { env, initial, marketplaceFile: path.join(snapshotRoot, '.claude-plugin', 'marketplace.json'), configure, sync, first, second };
}

async function arrangeDamagedInactiveCandidate(name: string) {
  const isolation = getCurrentSourceTestIsolation();
  const sourceRoot = fixturePath(name);
  await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'active content\n');
  await configurePathSource(sourceRoot);
  const first = await syncCatalogSourceGeneration({
    sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
  });
  await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'inactive candidate\n');
  const candidate = await syncCatalogSourceGeneration({
    sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
  });
  await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'active content\n');
  const active = await syncCatalogSourceGeneration({
    sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
  });
  expect(active.active!.snapshotDigest).toBe(first.active!.snapshotDigest);
  const candidateLocation = resolveCatalogStoreLocation({
    logicalIdentity: candidate.active!.logicalIdentity,
    snapshotDigest: candidate.active!.snapshotDigest,
    env: isolation.env,
  });
  await fs.writeFile(candidateLocation.metadataPath, 'damaged inactive entry\n');
  await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'inactive candidate\n');
  const resolution = await catalogPathProviderInternal.resolve({
    id: 'team', type: 'path', path: sourceRoot, primary: true,
  }, { cliVersion: '1.0.0', env: isolation.env });
  return {
    isolation,
    resolution,
    active: active.active!,
    candidate: candidate.active!,
    candidateLocation,
  };
}

describe('Catalog Active store and state', () => {
  it.each(['another alias', 'a rebound alias'] as const)('checks a shared store again when first resolving %s', async (scenario) => {
    const { env, first, second, initial, marketplaceFile, configure, sync } = await arrangeSharedStoreSources();
    const readScope = new CatalogPreparationReadScope({ env });
    const previous = await readScope.resolve({ sourceIds: [first.id] });
    expect(previous.catalog.sources[0]?.resolution?.snapshotDigest).toBe(initial.snapshotDigest);
    const nextSourceId = scenario === 'another alias' ? second.id : first.id;
    if (scenario === 'a rebound alias') {
      await configure([{ ...first, path: second.path }]);
      const rebound = await sync(first.id);
      expect(rebound).toMatchObject({ logicalIdentity: initial.logicalIdentity, snapshotDigest: initial.snapshotDigest });
      expect(rebound.sourceIdentity).not.toBe(initial.sourceIdentity);
    }
    await fs.writeFile(marketplaceFile, 'damaged marketplace\n');
    const result = await readScope.resolve({ sourceIds: [nextSourceId] });
    expect(result.catalog.sources[0]).toMatchObject({ sourceId: nextSourceId, error: { code: 'catalogGenerationMetadataInvalid' } });
    expect(result.generationSet.sources).toEqual([]);
  });

  it('shares an in-flight transport read only within the same source binding', async () => {
    const { env, first, second, marketplaceFile } = await arrangeSharedStoreSources(true);
    const readScope = new CatalogPreparationReadScope({ env });
    const readFile = vi.spyOn(fs, 'readFile');
    try {
      const sources = [first.id, first.id, second.id];
      const results = await Promise.all(sources.map((sourceId) => readScope.resolve({ sourceIds: [sourceId] })));
      expect(results.map((context) => context.catalog.sources[0]?.resolution?.sourceId)).toEqual(sources);
      // This raw marketplace read occurs once during each transport digest.
      expect(readFile.mock.calls.filter(([file]) => file === marketplaceFile)).toHaveLength(2);
    } finally {
      readFile.mockRestore();
    }
  });

  it('memoizes bundle bytes only in the bound preparation and forgets them at the next read window', async () => {
    const env = getCurrentSourceTestIsolation().env;
    const root = fixturePath('fingerprint-preparation');
    await createCatalogSnapshotFixture(root);
    await configurePathSource(root);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const readScope = new CatalogPreparationReadScope({ env });
    const { catalog } = await readScope.resolve({ sourceIds: ['team'] });
    const source = catalog.sources[0]!.resolution!;
    const plugin = { ...await readPluginManifest(path.join(source.rootDir, 'plugins', 'demo'), { mode: 'bundle' }),
      sourceId: source.sourceId, sourceIdentity: source.sourceIdentity, catalogLogicalIdentity: source.logicalIdentity };
    await CatalogPreparationReadScope.validateEntries(readScope, source, ['demo']);
    const oldFingerprint = await CatalogPreparationReadScope.bundleFingerprint(readScope, plugin);
    const file = path.join(plugin.rootDir, 'README.md');
    const oldBytes = await fs.readFile(file);
    try {
      await fs.appendFile(file, 'new bundle bytes');
      const nextFingerprint = await CatalogPreparationReadScope.bundleFingerprint(undefined, plugin);
      expect(nextFingerprint).not.toBe(oldFingerprint);
      expect(await CatalogPreparationReadScope.bundleFingerprint(readScope, plugin)).toBe(oldFingerprint);
      // An unbound identity or a fresh read window cannot reuse cached bytes.
      expect(await CatalogPreparationReadScope.bundleFingerprint(readScope, { ...plugin, sourceIdentity: undefined })).toBe(nextFingerprint);
      expect(await CatalogPreparationReadScope.bundleFingerprint(new CatalogPreparationReadScope({ env }), plugin)).toBe(nextFingerprint);
      readScope.invalidateBundleReads();
      expect(await CatalogPreparationReadScope.bundleFingerprint(readScope, plugin)).toBe(nextFingerprint);
    } finally {
      await fs.writeFile(file, oldBytes);
    }
  });

  it('checks each requested closure and accepts transport evidence only from the bound Active resolution', async () => {
    const env = getCurrentSourceTestIsolation().env;
    const sourceRoot = fixturePath('preparation-transport');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'consumer', dependencies: ['provider'] }, { name: 'provider' }, { name: 'other' },
    ]);
    await configurePathSource(sourceRoot);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const cancellation = new AbortController();
    const readScope = new CatalogPreparationReadScope({ env, signal: cancellation.signal });
    const read = vi.spyOn(fs, 'readFile');
    const directories = vi.spyOn(fs, 'readdir');
    try {
      const { catalog } = await readScope.resolve({ sourceIds: ['team'] });
      const source = catalog.sources[0]!.resolution!;
      await expect(CatalogPreparationReadScope.validateEntries(readScope, source, ['consumer']))
        .rejects.toThrow(/provider/u);
      await expect(CatalogPreparationReadScope.validateEntries(readScope, source, ['provider', 'consumer']))
        .resolves.toBeUndefined();
      const pluginRoot = path.join(source.rootDir, 'plugins', 'provider');
      const directoryReads = () => directories.mock.calls.filter(([file]) => file === pluginRoot).length;
      const checked = directoryReads();
      expect(checked).toBeGreaterThan(0);
      await expect(CatalogPreparationReadScope.validateEntries(readScope, source, ['provider', 'consumer']))
        .resolves.toBeUndefined();
      await expect(CatalogPreparationReadScope.validateEntries(readScope, source, ['consumer']))
        .rejects.toThrow(/provider/u);
      // A shared dependency's complete validation cannot cause another tree scan,
      // and a memoized entry still doesn't authorize an incomplete closure.
      expect(directoryReads()).toBe(checked);
      for (const name of ['provider', 'consumer', 'other']) {
        expect(read.mock.calls.filter(([file]) => file === path.join(source.rootDir, 'plugins', name, 'README.md'))).toHaveLength(1);
      }

      const unrelated = path.join(source.rootDir, 'plugins', 'other', 'README.md');
      const bytes = await fs.readFile(unrelated);
      await fs.appendFile(unrelated, 'unreviewed bytes');
      // A caller that brings only the original manifest and digests must read the tree.
      await expect(CatalogPreparationReadScope.validateEntries(readScope, { ...source }, ['provider', 'consumer']))
        .rejects.toThrow(/does not match/u);
      cancellation.abort();
      await expect(CatalogPreparationReadScope.validateEntries(readScope, source, ['provider', 'consumer']))
        .rejects.toMatchObject({ name: 'AbortError' });
      const retry = new CatalogPreparationReadScope({ env });
      const damaged = await retry.resolve({ sourceIds: ['team'] });
      expect(damaged.catalog.sources[0]?.error).toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
      await fs.writeFile(unrelated, bytes);
      const repaired = await retry.resolve({ sourceIds: ['team'] });
      expect(repaired.catalog.sources[0]?.resolution?.snapshotDigest).toBe(source.snapshotDigest);
    } finally {
      read.mockRestore();
      directories.mockRestore();
    }
  });
  it('automatically replaces a damaged inactive candidate during ordinary sync', async () => {
    const fixture = await arrangeDamagedInactiveCandidate('inactive-candidate-repair');

    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: fixture.isolation.env,
    });

    expect(synced).toMatchObject({
      outcome: 'activated',
      activeChanged: true,
      active: { snapshotDigest: fixture.candidate.snapshotDigest },
    });
    await expect(readCatalogStoreEntry({
      logicalIdentity: fixture.candidate.logicalIdentity,
      snapshotDigest: fixture.candidate.snapshotDigest,
      env: fixture.isolation.env,
    })).resolves.toMatchObject({ reused: true });
  });

  it('keeps a damaged candidate when it becomes Active before inactive repair takes the lock', async () => {
    const fixture = await arrangeDamagedInactiveCandidate('inactive-candidate-active-race');
    let raced = false;

    await expect(syncCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      env: fixture.isolation.env,
      runtime: {
        afterInactiveStoreRepairPrepared: async () => {
          raced = true;
          await withCatalogGenerationStateTransaction({
            env: fixture.isolation.env,
            action: async (current) => ({
              state: {
                ...current,
                sources: {
                  ...current.sources,
                  racer: { active: fixture.candidate },
                },
              },
              result: undefined,
            }),
          });
        },
      },
    })).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });

    expect(raced).toBe(true);
    await expect(fs.readFile(fixture.candidateLocation.metadataPath, 'utf8'))
      .resolves.toBe('damaged inactive entry\n');
    expect((await readCatalogGenerationState(fixture.isolation.env)).sources.racer!.active)
      .toEqual(fixture.candidate);
  });

  it('reuses a candidate repaired by another writer before inactive repair takes the lock', async () => {
    const fixture = await arrangeDamagedInactiveCandidate('inactive-candidate-concurrent-repair');
    let repaired = false;

    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      env: fixture.isolation.env,
      runtime: {
        afterInactiveStoreRepairPrepared: async () => {
          repaired = true;
          await replaceDamagedCatalogStoreEntry({
            resolution: fixture.resolution,
            logicalIdentity: fixture.candidate.logicalIdentity,
            snapshotDigest: fixture.candidate.snapshotDigest,
            env: fixture.isolation.env,
          });
        },
      },
    });

    expect(repaired).toBe(true);
    expect(synced.active!.snapshotDigest).toBe(fixture.candidate.snapshotDigest);
    await expect(readCatalogStoreEntry({
      logicalIdentity: fixture.candidate.logicalIdentity,
      snapshotDigest: fixture.candidate.snapshotDigest,
      env: fixture.isolation.env,
    })).resolves.toMatchObject({ reused: true });
  });

  it('keeps a damaged inactive candidate when generation state is invalid', async () => {
    const fixture = await arrangeDamagedInactiveCandidate('inactive-candidate-invalid-state');
    const statePath = path.join(fixture.isolation.env.AW_HOME!, 'catalog-state.json');
    const invalidState = '{ invalid state\n';
    await fs.writeFile(statePath, invalidState);

    await expect(publishCatalogStoreEntry({
      resolution: fixture.resolution,
      env: fixture.isolation.env,
    })).rejects.toMatchObject({ code: 'catalogGenerationStateInvalid' });

    await expect(fs.readFile(fixture.candidateLocation.metadataPath, 'utf8'))
      .resolves.toBe('damaged inactive entry\n');
    await expect(fs.readFile(statePath, 'utf8')).resolves.toBe(invalidState);
  });

  it('restores a damaged inactive candidate when automatic replacement fails', async () => {
    const fixture = await arrangeDamagedInactiveCandidate('inactive-candidate-restore');
    const rename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (path.basename(String(source)).startsWith('.replacement-')
        && String(target) === fixture.candidateLocation.entryDir) {
        throw Object.assign(new Error('injected inactive replacement failure'), { code: 'EIO' });
      }
      return rename(source, target);
    });
    try {
      await expect(syncCatalogSourceGeneration({
        sourceId: 'team', cliVersion: '1.0.0', env: fixture.isolation.env,
      })).rejects.toMatchObject({ code: 'catalogGenerationPublishFailed' });
    } finally {
      renameSpy.mockRestore();
    }

    await expect(fs.readFile(fixture.candidateLocation.metadataPath, 'utf8'))
      .resolves.toBe('damaged inactive entry\n');
    expect((await readCatalogGenerationState(fixture.isolation.env)).sources.team!.active)
      .toEqual(fixture.active);
  });

  it('enforces Git version policy in the generation service and permits a verified ref change', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const roots = {
      active: fixturePath('policy-active'),
      conflict: fixturePath('policy-conflict'),
      rollback: fixturePath('policy-rollback'),
      identity: fixturePath('policy-identity'),
    };
    await Promise.all([
      createCatalogSnapshotFixture(roots.active, 'demo', [], 'active\n'),
      createCatalogSnapshotFixture(roots.conflict, 'demo', [], 'conflict\n'),
      createCatalogSnapshotFixture(roots.rollback, 'demo', [], 'rollback\n'),
      createCatalogSnapshotFixture(roots.identity, 'demo', [], 'identity\n'),
    ]);
    for (const [name, root] of Object.entries(roots)) {
      const markerPath = path.join(root, '.aw-generated.json');
      const marker = await fs.readJson(markerPath) as Record<string, unknown>;
      await fs.writeJson(markerPath, {
        ...marker,
        workspaceIdentity: name === 'identity' ? 'other-policy-workspace' : 'policy-workspace',
      });
      const manifestPath = path.join(root, 'catalog-manifest.json');
      const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
      await fs.writeJson(manifestPath, {
        ...manifest,
        catalogVersion: name === 'rollback' ? '1.0.0' : '2.0.0',
      });
    }
    const source: GitCatalogSource = {
      id: 'team',
      type: 'git',
      primary: true,
      url: fixturePath('policy.git'),
      refPolicy: { type: 'explicit', ref: 'refs/heads/one' },
    };
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: config.digest,
      env: isolation.env,
    });
    let selectedRoot = roots.active;
    const git = async (configured: GitCatalogSource) => {
      const resolution = await catalogPathProviderInternal.resolve({
        id: configured.id,
        type: 'path',
        primary: configured.primary,
        path: selectedRoot,
      }, { cliVersion: '1.0.0', env: isolation.env });
      return {
        ...resolution,
        sourceIdentity: await calculateCatalogSourceIdentity(configured),
        requestedRef: configured.refPolicy.type === 'explicit'
          ? configured.refPolicy.ref : 'refs/heads/catalog/latest',
        resolvedCommit: (selectedRoot === roots.active ? 'a'
          : selectedRoot === roots.conflict ? 'b'
            : selectedRoot === roots.rollback ? 'c' : 'd').repeat(40),
        transport: 'git' as const,
      };
    };
    const inspectSourceImpact = vi.fn(inspectCatalogSourceImpact);
    const runtime = {
      providers: { git, path: catalogPathProviderInternal.resolve },
      inspectSourceImpact,
    };
    const initial = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    });

    expect(inspectSourceImpact).toHaveBeenCalledTimes(2);
    inspectSourceImpact.mockClear();
    selectedRoot = roots.conflict;
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    })).rejects.toMatchObject({ code: 'catalogVersionConflict' });
    expect(inspectSourceImpact).not.toHaveBeenCalled();
    selectedRoot = roots.rollback;
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    })).rejects.toMatchObject({ code: 'catalogRollbackDetected' });
    expect(inspectSourceImpact).not.toHaveBeenCalled();
    selectedRoot = roots.identity;
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    })).rejects.toMatchObject({ code: 'catalogLogicalIdentityChanged' });
    expect(inspectSourceImpact).not.toHaveBeenCalled();
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active)
      .toEqual(initial.active);

    const beforeRefChange = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ ...source, refPolicy: { type: 'explicit', ref: 'refs/heads/two' } }],
      },
      expectedDigest: beforeRefChange.digest,
      env: isolation.env,
    });
    selectedRoot = roots.conflict;
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    })).resolves.toMatchObject({ outcome: 'activated', activeChanged: true });
  });

  it('rechecks Git version policy under the lock before collecting impact', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const roots = {
      active: fixturePath('locked-policy-active'),
      candidate: fixturePath('locked-policy-candidate'),
      concurrent: fixturePath('locked-policy-concurrent'),
    };
    await Promise.all(Object.values(roots).map((root) => createCatalogSnapshotFixture(root)));
    for (const [name, root] of Object.entries(roots)) {
      const markerPath = path.join(root, '.aw-generated.json');
      const marker = await fs.readJson(markerPath) as Record<string, unknown>;
      await fs.writeJson(markerPath, { ...marker, workspaceIdentity: 'locked-policy-workspace' });
      const manifestPath = path.join(root, 'catalog-manifest.json');
      const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
      await fs.writeJson(manifestPath, {
        ...manifest,
        catalogVersion: name === 'active' ? '1.0.0' : name === 'candidate' ? '2.0.0' : '3.0.0',
      });
    }
    const source: GitCatalogSource = {
      id: 'team', type: 'git', primary: true, url: fixturePath('locked-policy.git'),
      refPolicy: { type: 'explicit', ref: 'refs/heads/main' },
    };
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: config.digest,
      env: isolation.env,
    });
    let selected: keyof typeof roots = 'active';
    const git = async (configured: GitCatalogSource) => {
      const resolution = await catalogPathProviderInternal.resolve({
        id: configured.id, type: 'path', primary: configured.primary, path: roots[selected],
      }, { cliVersion: '1.0.0', env: isolation.env });
      return {
        ...resolution,
        sourceIdentity: await calculateCatalogSourceIdentity(configured),
        requestedRef: 'refs/heads/main',
        resolvedCommit: ({ active: 'a', candidate: 'b', concurrent: 'c' } as const)[selected].repeat(40),
        transport: 'git' as const,
      };
    };
    const providers = { git, path: catalogPathProviderInternal.resolve };
    await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime: { providers },
    });
    selected = 'candidate';
    const inspectSourceImpact = vi.fn(inspectCatalogSourceImpact);

    await expect(activateCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      env: isolation.env,
      runtime: {
        providers,
        inspectSourceImpact,
        afterCandidateResolved: async () => {
          expect(inspectSourceImpact).toHaveBeenCalledTimes(1);
          selected = 'concurrent';
          await syncCatalogSourceGeneration({
            sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime: { providers },
          });
          inspectSourceImpact.mockClear();
        },
      },
    })).rejects.toMatchObject({ code: 'catalogRollbackDetected' });
    expect(inspectSourceImpact).not.toHaveBeenCalled();
  });

  it('repairs the exact Git commit before CLI sync continues and requires replacement when that commit is unavailable', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const roots = {
      first: fixturePath('git-repair-first'),
      second: fixturePath('git-repair-second'),
      third: fixturePath('git-repair-third'),
    };
    await Promise.all([
      createCatalogSnapshotFixture(roots.first, 'demo', [], 'first\n'),
      createCatalogSnapshotFixture(roots.second, 'demo', [], 'second\n'),
      createCatalogSnapshotFixture(roots.third, 'demo', [], 'second\n'),
    ]);
    for (const [name, root] of Object.entries(roots)) {
      const markerPath = path.join(root, '.aw-generated.json');
      const marker = await fs.readJson(markerPath) as Record<string, unknown>;
      await fs.writeJson(markerPath, {
        ...marker,
        workspaceIdentity: 'git-repair-workspace',
        sourceIdentity: `sha256:${'9'.repeat(64)}`,
      });
      const manifestPath = path.join(root, 'catalog-manifest.json');
      const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
      await fs.writeJson(manifestPath, {
        ...manifest,
        catalogVersion: name === 'first' ? '1.0.0' : '2.0.0',
      });
    }
    const commits = {
      first: '1'.repeat(40),
      second: '2'.repeat(40),
      third: '3'.repeat(40),
    };
    const source: GitCatalogSource = {
      id: 'team', type: 'git', primary: true,
      url: fixturePath('repair.git'),
      refPolicy: { type: 'explicit', ref: 'refs/heads/main' },
    };
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: config.digest,
      env: isolation.env,
    });
    let main: keyof typeof roots = 'first';
    const unavailable = new Set<string>();
    const requestedRefs: string[] = [];
    const git = async (configured: GitCatalogSource) => {
      const requestedRef = configured.refPolicy.type === 'explicit'
        ? configured.refPolicy.ref : 'refs/heads/catalog/latest';
      requestedRefs.push(requestedRef);
      if (unavailable.has(requestedRef)) throw new Error('commit unavailable');
      const exact = (Object.entries(commits) as Array<[keyof typeof roots, string]>)
        .find(([, commit]) => commit === requestedRef)?.[0];
      const selected = exact ?? main;
      const resolution = await catalogPathProviderInternal.resolve({
        id: configured.id, type: 'path', primary: configured.primary, path: roots[selected],
      }, { cliVersion: '1.0.0', env: isolation.env });
      return {
        ...resolution,
        sourceIdentity: await calculateCatalogSourceIdentity(configured),
        requestedRef,
        resolvedCommit: commits[selected],
        transport: 'git' as const,
      };
    };
    const runtime = { providers: { git, path: catalogPathProviderInternal.resolve } };
    const first = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    });
    const firstLocation = resolveCatalogStoreLocation({
      logicalIdentity: first.active!.logicalIdentity,
      snapshotDigest: first.active!.snapshotDigest,
      env: isolation.env,
    });
    const body = path.join(firstLocation.snapshotRoot, 'plugins', 'demo', 'README.md');
    const originalBody = await fs.readFile(body);
    await fs.appendFile(body, 'local damage outside the catalog manifest');
    unavailable.add('refs/heads/main');
    requestedRefs.length = 0;
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    })).rejects.toMatchObject({ code: 'catalogGenerationRefreshFailed' });
    expect(requestedRefs).toEqual([commits.first, 'refs/heads/main']);
    expect(await fs.readFile(body)).toEqual(originalBody);
    expect((await readCatalogGenerationState(isolation.env)).sources.team?.active).toEqual(first.active);
    unavailable.delete('refs/heads/main');

    await fs.writeFile(firstLocation.metadataPath, 'damaged\n');
    main = 'second';
    requestedRefs.length = 0;

    // Repair first, then damage the old key again after the new candidate is
    // resolved. Both Catalog manifests and the candidate tree remain valid.
    let armDrift = false;
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
      runtime: { ...runtime, afterCandidateResolved: async () => {
        if (armDrift) await fs.appendFile(body, 'late old-key damage');
        armDrift = true;
      } },
    })).rejects.toMatchObject({ code: 'catalogReplaceDamagedRequired' });
    expect((await readCatalogGenerationState(isolation.env)).sources.team?.active).toEqual(first.active);
    requestedRefs.length = 0;

    const continued = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    });
    expect(requestedRefs).toEqual([commits.first, 'refs/heads/main']);
    expect(continued.active).toMatchObject({
      resolvedCommit: commits.second,
      logicalIdentity: first.active!.logicalIdentity,
    });

    const secondLocation = resolveCatalogStoreLocation({
      logicalIdentity: continued.active!.logicalIdentity,
      snapshotDigest: continued.active!.snapshotDigest,
      env: isolation.env,
    });
    await fs.writeFile(secondLocation.metadataPath, 'damaged\n');
    unavailable.add(commits.second);
    main = 'third';
    const sameKeyCandidate = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    });
    expect(sameKeyCandidate.candidate.snapshotDigest).toBe(continued.active!.snapshotDigest);
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
    })).rejects.toMatchObject({ code: 'catalogReplaceDamagedRequired' });
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime,
      replaceDamaged: true,
      impactConfirmed: true,
    })).resolves.toMatchObject({
      outcome: 'activated',
      active: { resolvedCommit: commits.third },
    });
  });

  it('classifies candidate versions and digest conflicts with strict SemVer precedence', () => {
    const candidate = (catalogVersion: string, snapshotDigest: string): CatalogGenerationCandidateEvidence => ({
      sourceConfigFingerprint: `sha256:${'1'.repeat(64)}`,
      sourceIdentity: `sha256:${'2'.repeat(64)}`,
      logicalIdentity: 'workspace',
      requestedRef: 'refs/heads/catalog/latest',
      resolvedCommit: 'b'.repeat(40),
      catalogVersion,
      channel: 'latest',
      manifestDigest: `sha256:${'3'.repeat(64)}`,
      snapshotDigest,
    });
    const active = {
      logicalIdentity: 'workspace',
      catalogVersion: '2.0.0',
      snapshotDigest: `sha256:${'a'.repeat(64)}`,
      resolvedCommit: 'a'.repeat(40),
    };

    expect(compareCatalogGenerationFreshness({
      sourceType: 'git', active, candidate: candidate('2.1.0', `sha256:${'b'.repeat(64)}`),
    }).state).toBe('updateAvailable');
    expect(compareCatalogGenerationFreshness({
      sourceType: 'git', active, candidate: candidate('2.0.0', `sha256:${'b'.repeat(64)}`),
    }).state).toBe('versionConflict');
    expect(compareCatalogGenerationFreshness({
      sourceType: 'git', active, candidate: candidate('2.0.0-beta.1', `sha256:${'b'.repeat(64)}`),
    }).state).toBe('rollbackDetected');
    expect(compareCatalogGenerationFreshness({
      sourceType: 'git', active, candidate: candidate('9.0.0', active.snapshotDigest),
    }).state).toBe('current');
    expect(compareCatalogGenerationFreshness({
      sourceType: 'path', active, candidate: candidate('2.0.0', `sha256:${'b'.repeat(64)}`),
    }).state).toBe('localChangesAvailable');
  });

  it('checks an unchanged unsupported Git Active by remote ref without full fetch', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('git-freshness-active');
    await createCatalogSnapshotFixture(sourceRoot);
    const manifestPath = path.join(sourceRoot, 'catalog-manifest.json');
    const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
    await fs.writeJson(manifestPath, {
      ...manifest,
      requires: { aw: { capabilities: ['aw.catalog-snapshot.v7', 'aw.future-feature.v3'] } },
    });
    const current = await readCatalogSourcesConfigSnapshot(isolation.env);
    const source: GitCatalogSource = {
      id: 'team', type: 'git', primary: true, url: fixturePath('remote.git'),
      refPolicy: { type: 'explicit', ref: 'refs/heads/catalog/latest' },
    };
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: current.digest,
      env: isolation.env,
    });
    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const validation = await validateCatalogSnapshotTransport(sourceRoot);
    const resolvedCommit = 'a'.repeat(40);
    const gitResolution = {
      sourceId: source.id,
      sourceIdentity,
      requestedRef: 'refs/heads/catalog/latest',
      resolvedCommit,
      rootDir: sourceRoot,
      manifest: validation.manifest,
      manifestDigest: validation.manifestDigest,
      snapshotDigest: validation.snapshotDigest,
      transport: 'git' as const,
      async cleanup() {},
    };
    await syncCatalogSourceGeneration({
      sourceId: source.id,
      cliVersion: '1.0.0',
      env: isolation.env,
      runtime: {
        providers: {
          git: async () => gitResolution,
          path: catalogPathProviderInternal.resolve,
        },
      },
    });
    const stateBeforeCheck = await readCatalogGenerationState(isolation.env);
    const fullResolve = vi.fn(async () => { throw new Error('full fetch must not run'); });
    const probeGitRef = vi.fn(async () => ({
      sourceId: source.id,
      sourceIdentity,
      requestedRef: 'refs/heads/catalog/latest',
      resolvedCommit,
      fixed: false,
    }));

    const freshness = await probeCatalogSourceFreshness({
      sourceId: source.id,
      cliVersion: '1.0.0',
      env: isolation.env,
      runtime: {
        probeGitRef,
        providers: { git: fullResolve, path: catalogPathProviderInternal.resolve },
      },
    });

    expect(freshness).toMatchObject({ state: 'current', activeVersion: '1.0.0' });
    expect(probeGitRef).toHaveBeenCalledTimes(1);
    expect(fullResolve).not.toHaveBeenCalled();
    expect(await readCatalogGenerationState(isolation.env)).toEqual(stateBeforeCheck);
    const prepareGit = async () => ({ ...await probeGitRef(), materialize: fullResolve, async cleanup() {} });
    await expect(syncCatalogSourceGeneration({
      sourceId: source.id, cliVersion: '1.0.0', check: true, env: isolation.env, runtime: { prepareGit },
    })).rejects.toMatchObject({ cause: { code: 'awCapabilityUnsupported' } });
    expect(fullResolve).not.toHaveBeenCalled();
    expect(await readCatalogGenerationState(isolation.env)).toEqual(stateBeforeCheck);
  });

  it('does not run Git for an unsupported fixed-commit Active automatic check', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('git-fixed-active');
    await createCatalogSnapshotFixture(sourceRoot);
    const manifestPath = path.join(sourceRoot, 'catalog-manifest.json');
    const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
    await fs.writeJson(manifestPath, {
      ...manifest,
      requires: { aw: { capabilities: ['aw.catalog-snapshot.v7', 'aw.future-feature.v3'] } },
    });
    const fixedCommit = 'c'.repeat(40);
    const source: GitCatalogSource = {
      id: 'team', type: 'git', primary: true, url: fixturePath('fixed-remote.git'),
      refPolicy: { type: 'explicit', ref: fixedCommit },
    };
    const current = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: current.digest,
      env: isolation.env,
    });
    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const validation = await validateCatalogSnapshotTransport(sourceRoot);
    await syncCatalogSourceGeneration({
      sourceId: source.id,
      cliVersion: '1.0.0',
      env: isolation.env,
      runtime: { providers: {
        git: async () => ({
          sourceId: source.id,
          sourceIdentity,
          requestedRef: fixedCommit,
          resolvedCommit: fixedCommit,
          rootDir: sourceRoot,
          manifest: validation.manifest,
          manifestDigest: validation.manifestDigest,
          snapshotDigest: validation.snapshotDigest,
          transport: 'git' as const,
          async cleanup() {},
        }),
        path: catalogPathProviderInternal.resolve,
      } },
    });
    setNativeCliRunnerOverrideForTests(async () => {
      throw new Error('fixed commit automatic check must not run Git');
    });
    try {
      await expect(probeCatalogSourceFreshness({
        sourceId: source.id,
        cliVersion: '1.0.0',
        env: isolation.env,
      })).resolves.toMatchObject({ state: 'fixed', activeVersion: '1.0.0' });
    } finally {
      setNativeCliRunnerOverrideForTests(undefined);
    }
  });
  it('hashes logical identities into fixed, case-sensitive store segments', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const identity = '团队/https://例.example/a?b=c'.repeat(40);
    const segment = (value: string) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

    expect(createCatalogStoreKey(identity, digest)).toBe(`${segment(identity)}/${'a'.repeat(64)}`);
    expect(createCatalogStoreKey('Catalog', digest)).not.toBe(createCatalogStoreKey('catalog', digest));
  });

  it.each(['.', '..'])('syncs logical identity %j only into its two-level store entry', async (logicalIdentity) => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath(`dot-identity-${logicalIdentity.length}`);
    await createCatalogSnapshotFixture(sourceRoot);
    const markerPath = path.join(sourceRoot, '.aw-generated.json');
    const marker = await fs.readJson(markerPath) as Record<string, unknown>;
    await fs.writeJson(markerPath, { ...marker, workspaceIdentity: logicalIdentity }, { spaces: 2 });
    await configurePathSource(sourceRoot);

    const result = await syncCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      env: isolation.env,
    });
    const location = resolveCatalogStoreLocation({
      logicalIdentity,
      snapshotDigest: result.active!.snapshotDigest,
      env: isolation.env,
    });
    const relativeEntry = path.relative(location.storeRootDir, location.entryDir);
    const status = await readCatalogGenerationStatus({ sourceId: 'team', env: isolation.env });

    expect(relativeEntry.split(path.sep)).toEqual([
      crypto.createHash('sha256').update(logicalIdentity, 'utf8').digest('hex'),
      result.active!.snapshotDigest.slice('sha256:'.length),
    ]);
    expect(status.sources[0]).toMatchObject({
      active: result.active,
      storeKey: location.storeKey,
      activeReady: true,
      configMatchesActive: true,
      compatibility: { state: 'supported' },
    });
    expect(status.catalogGenerationStatusSchemaVersion).toBe(2);
    expect(location.storeKey.split('/')).not.toContain('.');
    expect(location.storeKey.split('/')).not.toContain('..');
    await expect(fs.pathExists(location.metadataPath)).resolves.toBe(true);
    await expect(fs.pathExists(path.join(
      isolation.env.AW_HOME!,
      result.active!.snapshotDigest.slice('sha256:'.length),
    ))).resolves.toBe(false);
  });

  it('checks a provider snapshot without writing store or Active', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('check-only');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);

    const check = () => syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', check: true, env: isolation.env,
    });
    const lock = vi.spyOn(mutationLock, 'withAwHomeMutationLock');
    try {
      await expect(check()).resolves.toMatchObject({ mode: 'check', outcome: 'checked', activeChanged: false });
      await fs.remove(sourceRoot);
      await expect(check()).rejects.toMatchObject({ code: 'catalogGenerationRefreshFailed' });
      expect(lock).not.toHaveBeenCalled();
    } finally {
      lock.mockRestore();
    }
    expect((await readCatalogGenerationState(isolation.env)).sources).toEqual({});
    for (const name of ['catalog-store', 'catalog-state.json']) {
      await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, name))).resolves.toBe(false);
    }
    await expect(readCatalogGenerationStatus({ sourceId: 'team', env: isolation.env }))
      .resolves.toMatchObject({
        catalogGenerationStatusSchemaVersion: 2,
        sources: [{
          activeReady: false,
          configMatchesActive: false,
          compatibility: null,
        }],
      });
  });

  it.each(['v1', 'refs/tags/v1'])('reuses the proven commit for an unchanged annotated bundle ref %s without payload', async (ref) => {
    const { env, source } = await arrangeGitCatalog();
    const repo = source.url;
    const commit = await git(repo, ['rev-parse', 'HEAD'], env);
    const bundle = fixturePath('annotated.bundle');
    const tagged = ref.startsWith('refs/') ? 'inner' : 'HEAD';
    if (tagged === 'inner') await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'tag', '-a', 'inner', '-m', 'nested tag'], env);
    const tag = (message: string) => git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'tag', '-a', '-f', 'v1', tagged, '-m', message], env);
    await tag('published annotation');
    const object = await git(repo, ['rev-parse', 'refs/tags/v1'], env);
    expect(object).not.toBe(commit);
    await git(repo, ['bundle', 'create', bundle, 'refs/tags/v1'], env);
    await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
      sources: [{ ...source, url: bundle, refPolicy: { type: 'explicit', ref } }] },
      expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest, env });
    const trace = fixturePath('annotated-bundle.trace');
    const options = { sourceId: source.id, cliVersion: '1.0.0', env: { ...env, GIT_TRACE: trace } };
    const initial = await syncCatalogSourceGeneration(options);
    expect(initial.active).toMatchObject({ resolvedCommit: commit, resolvedRefObject: object });
    const statePath = path.join(env.AW_HOME!, 'catalog-state.json');
    const stateBefore = await fs.readFile(statePath);
    await fs.writeFile(trace, '');
    expect(await probeCatalogSourceFreshness(options)).toMatchObject({ state: 'current', activeResolvedCommit: commit });
    expect(await fs.readFile(trace, 'utf8')).not.toMatch(/built-in: git (?:fetch|archive) /u);
    await fs.writeFile(trace, '');
    const checked = await readRemoteCatalogGenerationStatus(options);
    expect(checked.remote).toEqual([expect.objectContaining({ checked: true, candidate: expect.objectContaining({ resolvedCommit: commit }) })]);
    expect(await fs.readFile(trace, 'utf8')).not.toMatch(/built-in: git (?:fetch|archive) /u);
    expect(await fs.readFile(statePath)).toEqual(stateBefore);
    if (ref === 'v1') {
      // Older Active records cannot prove the tag object's relation to the
      // commit. Read-only verification must materialize once, not guess it.
      const previous = JSON.parse(stateBefore.toString('utf8'));
      delete previous.sources[source.id].active.resolvedRefObject;
      await fs.writeJson(statePath, previous);
      const legacyBytes = await fs.readFile(statePath);
      await fs.writeFile(trace, '');
      expect(await probeCatalogSourceFreshness(options)).toMatchObject({ state: 'current' });
      expect(await fs.readFile(trace, 'utf8')).toMatch(/built-in: git fetch /u);
      expect(await fs.readFile(statePath)).toEqual(legacyBytes);
      const rebound = await syncCatalogSourceGeneration(options);
      expect(rebound).toMatchObject({ activeChanged: false, active: { resolvedCommit: commit, resolvedRefObject: object } });
      // The exact tag object, not just its name, must still match. Re-tagging
      // the same commit requires fresh peel evidence, and checks stay read-only.
      await tag('different annotation');
      const changedObject = await git(repo, ['rev-parse', 'refs/tags/v1'], env);
      expect(changedObject).not.toBe(object);
      const nextBundle = fixturePath('retagged.bundle');
      await git(repo, ['bundle', 'create', nextBundle, 'refs/tags/v1'], env);
      await fs.rename(nextBundle, bundle);
      const beforeRetagCheck = await fs.readFile(statePath);
      await fs.writeFile(trace, '');
      expect((await readRemoteCatalogGenerationStatus(options)).remote).toEqual([
        expect.objectContaining({ checked: true, candidate: expect.objectContaining({ resolvedCommit: commit }) })]);
      expect(await fs.readFile(trace, 'utf8')).toMatch(/built-in: git fetch /u);
      expect(await fs.readFile(statePath)).toEqual(beforeRetagCheck);
      expect(await syncCatalogSourceGeneration(options)).toMatchObject({ activeChanged: false,
        active: { resolvedCommit: commit, resolvedRefObject: changedObject } });
      await fs.writeFile(trace, '');
      expect(await probeCatalogSourceFreshness(options)).toMatchObject({ state: 'current' });
      expect(await fs.readFile(trace, 'utf8')).not.toMatch(/built-in: git (?:fetch|archive) /u);
    }
  });

  it('observes a matching full Git ref once without init or fetch only when acquiring its own lock', async () => {
    const { source, env, options } = await arrangeGitCatalog();
    await git(source.url, ['branch', 'main'], env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ ...source, refPolicy: { type: 'explicit', ref: 'refs/heads/main' } }] },
      expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest, env,
    });
    const trace = fixturePath('sync.trace');
    const readCommands = async () => (await fs.readFile(trace, 'utf8')).split(/\r?\n/u)
      .filter((line) => !line.includes('--get-url'))
      .flatMap((line) => line.match(/built-in: git (init|fetch|ls-remote) /u)?.slice(1) ?? []);
    const stages: string[] = [];
    const debugLogger: DebugLogger = { log(event) {
      if (event.type === 'performance:stage' && event.data?.phase === 'success') stages.push(String(event.data.name));
    } };
    const sync = { ...options, env: { ...env, GIT_TRACE: trace }, runtime: { debugLogger } };
    const initial = await syncCatalogSourceGeneration(sync);
    expect(await readCommands()).toEqual(['init', 'fetch']);
    await fs.writeFile(trace, '');
    stages.length = 0;
    expect(await syncCatalogSourceGeneration(sync)).toMatchObject({ outcome: 'unchanged', active: initial.active });
    expect(await readCommands()).toEqual(['ls-remote']);
    expect(stages.filter((stage) => stage === 'catalog.transport.storeScan')).toHaveLength(1);
    expect(stages.filter((stage) => stage === 'catalog.transport.validate')).toHaveLength(1);
    await fs.writeFile(trace, '');
    await mutationLock.withAwHomeMutationLock({ env, action: async () => {
      await expect(activateCatalogSourceGeneration(sync)).rejects.toThrow(/AW_HOME mutation lock/u);
    } });
    expect(await readCommands()).toEqual([]);
  });

  it.each(['annotated tag', 'fixed commit', 'bundle', 'SHA-256'])('keeps direct fetch for %s on sync', async (kind) => {
    const { source, env, options } = await arrangeGitCatalog();
    let ref = 'refs/heads/catalog/latest';
    if (kind === 'annotated tag') {
      await git(source.url, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'tag', '-a', 'release', '-m', 'tag'], env);
      ref = 'refs/tags/release';
    } else if (kind === 'fixed commit') {
      ref = await git(source.url, ['rev-parse', 'HEAD'], env);
    } else if (kind === 'bundle') {
      const bundle = fixturePath('sync.bundle');
      await git(source.url, ['bundle', 'create', bundle, ref], env);
      source.url = bundle;
    } else {
      source.url = fixturePath('sha256');
      await createCatalogSnapshotFixture(source.url);
      await git(source.url, ['init', '--object-format=sha256', '-b', 'catalog/latest'], env);
      await git(source.url, ['add', '.'], env);
      await git(source.url, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'snapshot'], env);
    }
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ ...source, refPolicy: { type: 'explicit', ref } }] },
      expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest, env,
    });
    const initial = await syncCatalogSourceGeneration(options);
    const trace = fixturePath('direct.trace');
    expect(await syncCatalogSourceGeneration({ ...options, env: { ...env, GIT_TRACE: trace } }))
      .toMatchObject({ outcome: 'unchanged', active: initial.active });
    const commands = await fs.readFile(trace, 'utf8');
    expect(commands.match(/built-in: git fetch /gu)).toHaveLength(1);
    expect(commands).not.toContain('built-in: git ls-remote -- ');
  });

  it('checks Path source and locked Store once without staging, then validates a changed copy once', async () => {
    const { env } = getCurrentSourceTestIsolation();
    const root = fixturePath('sync-path');
    await createCatalogSnapshotFixture(root);
    await configurePathSource(root);
    const stages: string[] = [];
    const debugLogger: DebugLogger = { log(event) {
      if (event.type === 'performance:stage' && event.data?.phase === 'success') stages.push(String(event.data.name));
    } };
    const options = { sourceId: 'team', cliVersion: '1.0.0', env, runtime: { debugLogger } };
    const initial = await syncCatalogSourceGeneration(options);
    const tmp = path.join(env.AW_HOME!, 'tmp');
    await fs.remove(tmp);
    stages.length = 0;
    const copy = vi.spyOn(fs, 'copy');
    try {
      expect(await syncCatalogSourceGeneration(options)).toMatchObject({ outcome: 'unchanged', active: initial.active });
      expect(copy).not.toHaveBeenCalled();
      expect(await fs.pathExists(tmp)).toBe(false);
      expect(stages.filter((name) => name === 'catalog.transport.sourceScan')).toHaveLength(1);
      expect(stages.filter((name) => name === 'catalog.transport.storeScan')).toHaveLength(1);
      expect(stages.filter((name) => name === 'catalog.transport.validate')).toHaveLength(2);
    } finally {
      copy.mockRestore();
    }
    await createCatalogSnapshotFixture(root, 'demo', [], 'new content\n');
    stages.length = 0;
    expect(await syncCatalogSourceGeneration(options)).toMatchObject({ outcome: 'activated' });
    expect(stages.filter((name) => name === 'catalog.transport.sourceScan')).toHaveLength(2);
    expect(stages.filter((name) => name === 'catalog.transport.storeScan')).toHaveLength(3);
    expect(stages.filter((name) => name === 'catalog.transport.validate')).toHaveLength(6);
  });

  it('rejects Active drift while materializing a late Path repair outside the lock', async () => {
    const { env } = getCurrentSourceTestIsolation();
    const root = fixturePath('repair-path');
    await createCatalogSnapshotFixture(root);
    await configurePathSource(root);
    const options = { sourceId: 'team', cliVersion: '1.0.0', env };
    const { active } = await syncCatalogSourceGeneration(options);
    const { metadataPath } = resolveCatalogStoreLocation({ ...active!, env });
    const concurrent = { ...active!, activatedAt: '2024-01-01T00:00:00.000Z' };
    const preparePath: typeof catalogPathProviderInternal.prepare = async (...args) => {
      const prepared = await catalogPathProviderInternal.prepare(...args);
      return { ...prepared, materialize: async () => {
        const controller = new AbortController();
        await mutationLock.withAwHomeMutationLock({
          env, signal: controller.signal, onContention: () => controller.abort(),
          action: () => withCatalogGenerationStateTransaction({
            env, action: async (state) => ({
              state: { ...state, sources: { team: { active: concurrent } } }, result: undefined,
            }),
          }),
        });
        return prepared.materialize();
      } };
    };
    await expect(syncCatalogSourceGeneration({ ...options, runtime: {
      preparePath, afterCandidateResolved: () => fs.writeFile(metadataPath, 'late damage'),
    } })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });
    expect((await readCatalogGenerationState(env)).sources.team?.active).toEqual(concurrent);
    expect(await fs.readFile(metadataPath, 'utf8')).toBe('late damage');
  });

  it('reuses only a healthy same-commit Git Active, rechecks impact under lock and repairs late damage', async () => {
    const { options, env, source } = await arrangeGitCatalog();
    const stages: string[] = [];
    const debugLogger: DebugLogger = { log: (event) => {
      if (event.type === 'performance:stage' && event.data?.phase === 'success') stages.push(String(event.data.name));
    } };
    const initial = await syncCatalogSourceGeneration({ ...options, runtime: { debugLogger } });
    expect(stages.filter((stage) => stage === 'catalog.transport.validate')).toHaveLength(2);
    expect(stages).toContain('catalog.store.publish');
    stages.length = 0;
    const active = initial.active!;
    const statePath = path.join(env.AW_HOME!, 'catalog-state.json');
    const stateBefore = await fs.readFile(statePath);
    const materialize = vi.fn();
    const prepareGit: typeof catalogGitProviderInternal.prepare = async (...args) => {
      const prepared = await catalogGitProviderInternal.prepare(...args);
      return { ...prepared, materialize: async () => {
        const controller = new AbortController();
        await mutationLock.withAwHomeMutationLock({
          env, signal: controller.signal, onContention: () => controller.abort(),
          action: async () => { materialize(); },
        });
        return prepared.materialize();
      } };
    };
    const runtime = { prepareGit, debugLogger };
    const latest = await syncCatalogSourceGeneration({ ...options, runtime, check: true });
    expect(latest.resolution).toMatchObject({ resolvedCommit: active.resolvedCommit, requestedRef: active.requestedRef });
    expect(await fs.readFile(statePath)).toEqual(stateBefore);
    expect(stages.filter((stage) => stage === 'catalog.transport.validate')).toHaveLength(1);
    stages.length = 0;
    const switched = await syncCatalogSourceGeneration({ ...options, cliVersion: '1.0.0-beta.1', runtime });
    expect(stages.filter((stage) => stage === 'catalog.transport.validate')).toHaveLength(2);
    expect(stages).not.toContain('catalog.store.publish');
    expect(switched.active).toMatchObject({ ...active, requestedRef: 'refs/heads/catalog/beta' });
    expect(materialize).not.toHaveBeenCalled();

    const expectedCandidate = { ...latest.resolution, sourceConfigFingerprint: active.sourceConfigFingerprint };
    await expect(activateCatalogSourceGeneration({
      ...options, expectedCandidate: { ...expectedCandidate, channel: 'beta' }, runtime,
    })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });
    let inspected = 0;
    const inspectSourceImpact: typeof inspectCatalogSourceImpact = async (input) => {
      const impact = await inspectCatalogSourceImpact(input);
      return ++inspected === 2 ? { ...impact, inventoryComplete: false } : impact;
    };
    await expect(syncCatalogSourceGeneration({ ...options, runtime: { ...runtime, inspectSourceImpact } }))
      .rejects.toMatchObject({ code: 'catalogImpactConfirmationRequired' });
    inspected = 0;
    await expect(syncCatalogSourceGeneration({
      ...options, impactConfirmed: true, expectedImpactDigest: calculateCatalogSourceImpactDigest(latest.impact!),
      runtime: { ...runtime, inspectSourceImpact },
    })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });
    expect(materialize).not.toHaveBeenCalled();

    const { snapshotRoot } = resolveCatalogStoreLocation({ ...active, env });
    const marketplace = path.join(snapshotRoot, '.claude-plugin', 'marketplace.json');
    const original = await fs.readFile(marketplace);
    const damage = () => fs.writeFile(marketplace, 'corrupt');
    const repaired = await syncCatalogSourceGeneration({
      ...options, runtime: { ...runtime, afterCandidateResolved: damage }, expectedCandidate,
    });
    expect(repaired.active).toMatchObject(active);
    expect(await fs.readFile(marketplace)).toEqual(original);
    expect(materialize).toHaveBeenCalledTimes(1);

    await damage();
    const repairedState = await fs.readFile(statePath);
    const check = await syncCatalogSourceGeneration({ ...options, runtime, check: true });
    expect(check.resolution).toEqual(latest.resolution);
    expect(check.impact?.inventoryComplete).toBe(false);
    expect(materialize).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(marketplace, 'utf8')).toBe('corrupt');
    expect(await fs.readFile(statePath)).toEqual(repairedState);

    const manifestFile = path.join(source.url, 'catalog-manifest.json');
    await fs.writeJson(manifestFile, { ...await fs.readJson(manifestFile), catalogVersion: '2.0.0' });
    await git(source.url, ['add', 'catalog-manifest.json'], env);
    await git(source.url, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'upgrade'], env);
    const update = await syncCatalogSourceGeneration({ ...options, runtime, check: true });
    expect(update.resolution.catalogVersion).toBe('2.0.0');
    expect(update.resolution.resolvedCommit).not.toBe(active.resolvedCommit);
    expect(await fs.readFile(statePath)).toEqual(repairedState);
    expect(await fs.readFile(marketplace, 'utf8')).toBe('corrupt');
  });

  it('upgrades a healthy Git Active to a new key within the transport budget and preserves late damaged Active', async () => {
    const { options, env, source } = await arrangeGitCatalog();
    const stages: string[] = [];
    const debugLogger: DebugLogger = { log: (event) => {
      if (event.type === 'performance:stage' && event.data?.phase === 'success') stages.push(String(event.data.name));
    } };
    const advanceVersion = async (catalogVersion: string) => {
      const manifestFile = path.join(source.url, 'catalog-manifest.json');
      await fs.writeJson(manifestFile, { ...await fs.readJson(manifestFile), catalogVersion });
      await git(source.url, ['add', 'catalog-manifest.json'], env);
      await git(source.url, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', catalogVersion], env);
    };
    const initial = await syncCatalogSourceGeneration(options);
    await advanceVersion('2.0.0');
    const upgraded = await syncCatalogSourceGeneration({ ...options, runtime: { debugLogger } });
    // Two validations for the new candidate and two health checks of the old
    // Active across the independent pre-fetch and locked commit windows.
    expect(stages.filter((stage) => stage === 'catalog.transport.validate')).toHaveLength(4);
    expect(upgraded).toMatchObject({ outcome: 'activated', activeChanged: true, resolution: { catalogVersion: '2.0.0' } });
    expect(upgraded.active!.snapshotDigest).not.toBe(initial.active!.snapshotDigest);
    expect(upgraded.active!.resolvedCommit).not.toBe(initial.active!.resolvedCommit);
    expect(upgraded.active!.logicalIdentity).toBe(initial.active!.logicalIdentity);
    expect((await readCatalogGenerationState(env)).sources.team?.active).toEqual(upgraded.active);
    const store = await readCatalogStoreEntry({ ...upgraded.active!, env });
    expect(store.manifest.catalogVersion).toBe('2.0.0');

    await advanceVersion('3.0.0');
    const { snapshotRoot } = resolveCatalogStoreLocation({ ...upgraded.active!, env });
    const readme = path.join(snapshotRoot, 'plugins', 'demo', 'README.md');
    const original = await fs.readFile(readme);
    await expect(syncCatalogSourceGeneration({
      ...options, runtime: { afterCandidateResolved: () => fs.appendFile(readme, 'late local damage') },
    })).rejects.toMatchObject({ code: 'catalogReplaceDamagedRequired' });
    expect((await readCatalogGenerationState(env)).sources.team?.active).toEqual(upgraded.active);
    expect(await fs.readFile(readme)).toEqual(Buffer.concat([original, Buffer.from('late local damage')]));

    const recovered = await syncCatalogSourceGeneration(options);
    expect(recovered).toMatchObject({ outcome: 'activated', activeChanged: true, resolution: { catalogVersion: '3.0.0' } });
    expect(await fs.readFile(readme)).toEqual(original);
    expect((await readCatalogGenerationState(env)).sources.team?.active).toEqual(recovered.active);
  });

  it.each(['same-device', 'cross-device'])('publishes Git staging on %s and repairs a damaged concurrent winner', async (device) => {
    const { env, source, options } = await arrangeGitCatalog();
    const resolution = await catalogGitProviderInternal.resolve(source, options);
    const location = resolveCatalogStoreLocation({ ...resolution, env });
    const originalRename = fs.rename.bind(fs);
    let moveAttempted = false;
    let winnerCreated = false;
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === resolution.rootDir) {
        moveAttempted = true;
        if (device === 'cross-device') throw Object.assign(new Error('test cross-device move'), { code: 'EXDEV' });
      }
      if (to === location.entryDir && String(from).includes('.staging-') && !winnerCreated) {
        winnerCreated = true;
        expect(await fs.pathExists(resolution.rootDir)).toBe(device === 'cross-device');
        await fs.outputFile(location.metadataPath, 'corrupt competitor');
        throw Object.assign(new Error('test concurrent publication'), { code: 'ENOTEMPTY' });
      }
      return originalRename(from, to);
    });
    try {
      await expect(publishCatalogStoreEntry({ resolution, env })).resolves.toMatchObject({
        metadata: { snapshotDigest: resolution.snapshotDigest },
      });
      expect(moveAttempted).toBe(true);
      expect(winnerCreated).toBe(true);
      expect((await readCatalogStoreEntry({ ...resolution, env })).metadata.manifestDigest).toBe(resolution.manifestDigest);
    } finally {
      rename.mockRestore();
      await resolution.cleanup();
    }
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'] as const)('reuses a healthy concurrent winner when store rename fails with Windows-style %s', async (code) => {
    const env = getCurrentSourceTestIsolation().env;
    const sourceRoot = fixturePath(`windows-rename-contention-${code.toLowerCase()}`);
    await createCatalogSnapshotFixture(sourceRoot);
    const source = { id: 'team', type: 'path' as const, path: sourceRoot, primary: true };
    const [winner, loser] = await Promise.all([
      catalogPathProviderInternal.resolve(source, { cliVersion: '1.0.0', env }),
      catalogPathProviderInternal.resolve(source, { cliVersion: '1.0.0', env }),
    ]);
    const location = resolveCatalogStoreLocation({ ...loser, env });
    const originalRename = fs.rename.bind(fs);
    let intercepted = false;
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!intercepted && to === location.entryDir && String(from).includes('.staging-')) {
        intercepted = true;
        await publishCatalogStoreEntry({ resolution: winner, env });
        throw Object.assign(new Error(`simulated windows ${code} rename contention`), { code });
      }
      return originalRename(from, to);
    });
    try {
      await expect(publishCatalogStoreEntry({ resolution: loser, env })).resolves.toMatchObject({
        reused: true,
        metadata: {
          snapshotDigest: loser.snapshotDigest,
          manifestDigest: loser.manifestDigest,
        },
      });
      expect(intercepted).toBe(true);
      expect((await fs.readdir(location.logicalIdentityDirectory)).some((entry) =>
        entry.startsWith('.staging-') || entry.startsWith('.replacement-'))).toBe(false);
    } finally {
      rename.mockRestore();
      await Promise.all([winner.cleanup(), loser.cleanup()]);
    }
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'] as const)('fails fast without replacement when store rename gets %s with no existing entry', async (code) => {
    const env = getCurrentSourceTestIsolation().env;
    const sourceRoot = fixturePath(`windows-rename-denied-${code.toLowerCase()}`);
    await createCatalogSnapshotFixture(sourceRoot);
    const source = { id: 'team', type: 'path' as const, path: sourceRoot, primary: true };
    const resolution = await catalogPathProviderInternal.resolve(source, { cliVersion: '1.0.0', env });
    const location = resolveCatalogStoreLocation({ ...resolution, env });
    const originalRename = fs.rename.bind(fs);
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === location.entryDir && String(from).includes('.staging-')) {
        throw Object.assign(new Error(`simulated real ${code}`), { code });
      }
      return originalRename(from, to);
    });
    try {
      await expect(publishCatalogStoreEntry({ resolution, env })).rejects.toMatchObject({
        code: 'catalogGenerationPublishFailed',
        cause: expect.objectContaining({ code }),
      });
      await expect(fs.pathExists(location.entryDir)).resolves.toBe(false);
      expect((await fs.readdir(location.logicalIdentityDirectory)).some((entry) =>
        entry.startsWith('.staging-') || entry.startsWith('.replacement-'))).toBe(false);
    } finally {
      rename.mockRestore();
      await resolution.cleanup();
    }
  });

  it('reports an unsupported healthy Active without classifying it as damaged', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('unsupported-active-status');
    await createCatalogSnapshotFixture(sourceRoot);
    const manifestPath = path.join(sourceRoot, 'catalog-manifest.json');
    const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
    const requiredCapabilities = ['aw.catalog-snapshot.v7', 'aw.future-feature.v3'];
    await fs.writeJson(manifestPath, {
      ...manifest,
      requires: { aw: { capabilities: requiredCapabilities } },
    });
    await configurePathSource(sourceRoot);
    const providers: CatalogGenerationProviderSet = {
      git: async () => { throw new Error('unused'); },
      path: async (source) => {
        const validation = await validateCatalogSnapshotTransport(source.path);
        return {
          sourceId: source.id,
          sourceIdentity: await calculateCatalogSourceIdentity(source),
          requestedRef: 'path',
          resolvedCommit: `path:${validation.snapshotDigest}`,
          rootDir: source.path,
          manifest: validation.manifest,
          manifestDigest: validation.manifestDigest,
          snapshotDigest: validation.snapshotDigest,
          transport: 'path',
          async cleanup() {},
        };
      },
    };
    await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime: { providers },
    });

    const status = await readCatalogGenerationStatus({ sourceId: 'team', env: isolation.env });
    expect(status).toMatchObject({
      catalogGenerationStatusSchemaVersion: 2,
      sources: [{
        activeReady: false,
        configMatchesActive: true,
        compatibility: {
          state: 'unsupported',
          requiredCapabilities,
          missingCapabilities: ['aw.future-feature.v3'],
        },
      }],
    });
    expect(status.sources[0]!.errorCode).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain('availableCapabilities');

    const error = await resolveActiveCatalogGeneration({ sourceId: 'team', env: isolation.env })
      .then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(CatalogProviderCompatibilityError);
    expect(error).toMatchObject({
      code: 'awCapabilityUnsupported',
      requiredCapabilities,
      missingCapabilities: ['aw.future-feature.v3'],
    });
  });

  it('probes candidate evidence without writing state or store and cleans provider staging', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('pure-probe');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);

    const result = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });

    expect(result.candidate).toMatchObject({
      sourceConfigFingerprint: expect.stringMatching(/^sha256:/u),
      sourceIdentity: expect.stringMatching(/^sha256:/u),
      logicalIdentity: expect.any(String),
      requestedRef: 'path',
      resolvedCommit: expect.stringMatching(/^path:sha256:/u),
      catalogVersion: '1.0.0',
      channel: 'latest',
      manifestDigest: expect.stringMatching(/^sha256:/u),
      snapshotDigest: expect.stringMatching(/^sha256:/u),
    });
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-state.json'))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-store'))).resolves.toBe(false);
    await expect(fs.readdir(path.join(isolation.env.AW_HOME!, 'tmp'))).resolves.toEqual([]);
  });

  it('probes an explicit prospective source without saving source config, state, or store', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('prospective-probe');
    await createCatalogSnapshotFixture(sourceRoot);
    const before = await readCatalogSourcesConfigSnapshot(isolation.env);

    const result = await probeCatalogSourceGeneration({
      sourceId: 'prospective',
      source: { id: 'prospective', type: 'path', path: sourceRoot, primary: false },
      cliVersion: '1.0.0',
      env: isolation.env,
    });

    expect(result).toMatchObject({ sourceId: 'prospective', candidate: { requestedRef: 'path' } });
    expect((await readCatalogSourcesConfigSnapshot(isolation.env)).digest).toBe(before.digest);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-state.json'))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-store'))).resolves.toBe(false);
  });

  it('blocks a logical identity change while source config identity is continuous', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('logical-continuity');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const first = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const markerPath = path.join(sourceRoot, '.aw-generated.json');
    const marker = await fs.readJson(markerPath) as Record<string, unknown>;
    await fs.writeJson(markerPath, { ...marker, workspaceIdentity: 'replacement-workspace' }, { spaces: 2 });

    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    })).rejects.toMatchObject({ code: 'catalogLogicalIdentityChanged' });
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active)
      .toEqual(first.active);
  });

  it('rejects stale expected candidate evidence before store publication', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('stale-review');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const probe = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const markerPath = path.join(sourceRoot, '.aw-generated.json');
    const marker = await fs.readJson(markerPath) as Record<string, unknown>;
    await fs.writeJson(markerPath, { ...marker, workspaceIdentity: 'changed-after-review' }, { spaces: 2 });

    await expect(activateCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', expectedCandidate: probe.candidate,
      env: isolation.env,
    })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-store'))).resolves.toBe(false);
  });

  it('does not overwrite an Active that changes after the reviewed candidate resolves', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('active-review-race');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'initial\n');
    await configurePathSource(sourceRoot);
    const initial = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'reviewed\n');
    const reviewed = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    let concurrent: Awaited<ReturnType<typeof syncCatalogSourceGeneration>> | undefined;

    await expect(activateCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      expectedCandidate: reviewed.candidate,
      expectedActive: initial.active!,
      env: isolation.env,
      runtime: {
        afterCandidateResolved: async () => {
          await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'concurrent\n');
          concurrent = await syncCatalogSourceGeneration({
            sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
          });
          await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'reviewed\n');
        },
      },
    })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });

    expect(concurrent?.active).toBeDefined();
    expect(await readCatalogGenerationState(isolation.env)).toEqual({
      schemaVersion: 1,
      sources: { team: { active: concurrent!.active, lastSync: concurrent!.lastSync } },
    });
    expect(concurrent!.active!.snapshotDigest).not.toBe(reviewed.candidate.snapshotDigest);
    await expect(fs.pathExists(resolveCatalogStoreLocation({
      logicalIdentity: reviewed.candidate.logicalIdentity,
      snapshotDigest: reviewed.candidate.snapshotDigest,
      env: isolation.env,
    }).entryDir)).resolves.toBe(true);
  });

  it('does not replace a concurrently created Active from a no-Active Review', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('no-active-review-race');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const reviewed = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    let concurrent: Awaited<ReturnType<typeof syncCatalogSourceGeneration>> | undefined;

    await expect(activateCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      expectedCandidate: reviewed.candidate,
      expectedActive: null,
      env: isolation.env,
      runtime: {
        afterCandidateResolved: async () => {
          concurrent = await syncCatalogSourceGeneration({
            sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
          });
        },
      },
    })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });

    expect(await readCatalogGenerationState(isolation.env)).toEqual({
      schemaVersion: 1,
      sources: { team: { active: concurrent!.active, lastSync: concurrent!.lastSync } },
    });
  });

  it('uses lock-time lifecycle impact for CLI activation confirmation', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('activation-impact-race');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'dependency' },
      { name: 'consumer', dependencies: ['dependency'] },
    ]);
    await configurePathSource(sourceRoot);
    const initial = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', cwd: isolation.layout.fixtureCwd, env: isolation.env,
    });
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'dependency' },
      { name: 'consumer' },
    ]);

    await expect(syncCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      runtime: {
        afterCandidateResolved: async () => {
          await writeIntentFixture({
            scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env,
          }, { roots: [{ pluginId: 'team/consumer', platforms: ['codex'] }] });
        },
      },
    })).rejects.toMatchObject({ code: 'catalogImpactConfirmationRequired' });
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active)
      .toEqual(initial.active);
  });

  it('rejects reviewed activation when config impact drifts before the final lock', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('reviewed-activation-impact-race');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const initial = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', cwd: isolation.layout.fixtureCwd, env: isolation.env,
    });
    const reviewed = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const reviewedImpact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      sourcePrimary: true,
      mode: 'generation',
      candidateManifest: reviewed.manifest,
    });

    await expect(activateCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      expectedCandidate: reviewed.candidate,
      expectedActive: initial.active!,
      expectedImpactDigest: calculateCatalogSourceImpactDigest(reviewedImpact),
      impactConfirmed: true,
      runtime: {
        afterCandidateResolved: async () => {
          await fs.outputJson(
            path.join(isolation.env.AW_HOME!, 'plugin-config', 'team', 'demo', 'config.json'),
            { schemaVersion: 3, pluginId: 'team/demo', values: {} },
          );
        },
      },
    })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active)
      .toEqual(initial.active);
  });

  it('publishes an immutable store entry before atomically selecting Active', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('first-sync');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);

    const result = await syncCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      env: isolation.env,
    });
    const state = await readCatalogGenerationState(isolation.env);
    const status = await readCatalogGenerationStatus({ sourceId: 'team', env: isolation.env });

    expect(result).toMatchObject({ mode: 'sync', outcome: 'activated', activeChanged: true });
    expect(state.sources.team).toEqual({ active: result.active, lastSync: result.lastSync });
    expect(status.sources[0]).toMatchObject({ activeReady: true, configMatchesActive: true });
    const storeRoot = path.join(isolation.env.AW_HOME!, 'catalog-store');
    const metadataFiles = (await fs.readdir(storeRoot)).flatMap((identity) => [
      path.join(storeRoot, identity, result.active!.snapshotDigest.slice('sha256:'.length), 'metadata.json'),
    ]);
    expect(metadataFiles).toHaveLength(1);
    await expect(fs.readJson(metadataFiles[0]!)).resolves.toMatchObject({
      logicalIdentity: result.active!.logicalIdentity,
      snapshotDigest: result.active!.snapshotDigest,
    });
  });

  it('does not recover invalid state when the published store disappears before the lock', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('invalid-state-store-race');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const reviewed = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const statePath = path.join(isolation.env.AW_HOME!, 'catalog-state.json');
    const invalidState = '{ invalid state\n';
    await fs.outputFile(statePath, invalidState);
    const location = resolveCatalogStoreLocation({
      logicalIdentity: reviewed.candidate.logicalIdentity,
      snapshotDigest: reviewed.candidate.snapshotDigest,
      env: isolation.env,
    });
    let providerStagingDir: string | undefined;

    await expect(recoverCatalogGenerationStateAndActivate({
      sourceId: 'team',
      cliVersion: '1.0.0',
      expectedCandidate: reviewed.candidate,
      env: isolation.env,
      runtime: {
        providers: {
          git: async () => { throw new Error('unused'); },
          path: async (source, options) => {
            const resolution = await catalogPathProviderInternal.resolve(source, options);
            providerStagingDir = resolution.rootDir;
            return {
              ...resolution,
              async cleanup() {
                // Keep cleanup pending while the missing store causes activation to reject.
                await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
                await resolution.cleanup();
              },
            };
          },
        },
        afterRecoveryStorePublished: async () => {
          await fs.remove(location.entryDir);
        },
      },
    })).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });

    await expect(fs.readFile(statePath, 'utf8')).resolves.toBe(invalidState);
    await expect(fs.pathExists(location.entryDir)).resolves.toBe(false);
    expect(providerStagingDir).toBeDefined();
    await expect(fs.pathExists(providerStagingDir!)).resolves.toBe(false);
  });

  it('does not hold the AW_HOME mutation lock while a provider is waiting', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('slow-provider');
    const otherRoot = fixturePath('concurrent-source');
    await createCatalogSnapshotFixture(sourceRoot);
    await createCatalogSnapshotFixture(otherRoot);
    await configurePathSource(sourceRoot);
    let enterProvider!: () => void;
    let releaseProvider!: () => void;
    const providerEntered = new Promise<void>((resolve) => { enterProvider = resolve; });
    const providerRelease = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const providers: CatalogGenerationProviderSet = {
      git: async () => { throw new Error('unused'); },
      path: async (source, options) => {
        enterProvider();
        await providerRelease;
        return catalogPathProviderInternal.resolve(source, options);
      },
    };
    const syncing = syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime: { providers },
    });
    await providerEntered;

    await expect(addCatalogSourceCommand({
      source: { id: 'other', type: 'path', path: otherRoot, primary: false },
      cliVersion: '1.0.0', cwd: isolation.layout.fixtureCwd, env: isolation.env,
    })).resolves.toMatchObject({ ok: true, changed: true });
    releaseProvider();
    await expect(syncing).resolves.toMatchObject({ outcome: 'activated' });
  });

  it('keeps the previous Active and records only a safe error code when sync fails', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('failed-sync');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
    const before = (await readCatalogGenerationState(isolation.env)).sources.team!.active;
    const secret = 'do-not-persist-provider-detail';
    const providers: CatalogGenerationProviderSet = {
      git: async () => { throw new Error('unused'); },
      path: async () => { throw new Error(secret); },
    };

    await expect(syncCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      env: isolation.env,
      runtime: { providers },
    })).rejects.toMatchObject({ code: 'catalogGenerationRefreshFailed' });

    const state = await readCatalogGenerationState(isolation.env);
    expect(state.sources.team!.active).toEqual(before);
    expect(state.sources.team!.lastSync).toMatchObject({
      mode: 'sync',
      state: 'failed',
      errorCode: 'catalogGenerationRefreshFailed',
    });
    expect(JSON.stringify(state)).not.toContain(secret);
  });

  it('reuses identical content and does not create Candidate, cache, or publication records', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('store-reuse');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const first = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const second = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });

    expect(second).toMatchObject({ outcome: 'unchanged', activeChanged: false });
    expect(second.active!.activatedAt).toBe(first.active!.activatedAt);
    const sourceState = (await readCatalogGenerationState(isolation.env)).sources.team!;
    expect(Object.keys(sourceState).sort()).toEqual(['active', 'lastSync']);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-cache'))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-generations'))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-published-versions'))).resolves.toBe(false);
  });

  it('refreshes Git Active provenance for identical content and reuses it for the next ref probe', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('git-provenance-reuse');
    await createCatalogSnapshotFixture(sourceRoot);
    const firstSource: GitCatalogSource = {
      id: 'team', type: 'git', primary: true, url: fixturePath('first-provenance.git'),
      refPolicy: { type: 'explicit', ref: 'refs/heads/one' },
    };
    const initialConfig = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [firstSource] },
      expectedDigest: initialConfig.digest,
      env: isolation.env,
    });
    let resolvedCommit = 'a'.repeat(40);
    const git = async (source: GitCatalogSource) => {
      const resolution = await catalogPathProviderInternal.resolve({
        id: source.id, type: 'path', primary: source.primary, path: sourceRoot,
      }, { cliVersion: '1.0.0', env: isolation.env });
      return {
        ...resolution,
        sourceIdentity: await calculateCatalogSourceIdentity(source),
        requestedRef: source.refPolicy.type === 'explicit'
          ? source.refPolicy.ref : 'refs/heads/catalog/latest',
        resolvedCommit,
        transport: 'git' as const,
      };
    };
    const providers = { git, path: catalogPathProviderInternal.resolve };
    const first = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime: { providers },
    });
    const secondSource: GitCatalogSource = {
      ...firstSource,
      url: fixturePath('second-provenance.git'),
      refPolicy: { type: 'explicit', ref: 'refs/heads/two' },
    };
    const beforeSourceChange = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [secondSource] },
      expectedDigest: beforeSourceChange.digest,
      env: isolation.env,
    });
    resolvedCommit = 'b'.repeat(40);

    const second = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, runtime: { providers },
    });
    const expectedSourceIdentity = await calculateCatalogSourceIdentity(secondSource);
    const expectedFingerprint = calculateCatalogSourceConfigFingerprint(secondSource);
    expect(second).toMatchObject({
      outcome: 'unchanged',
      activeChanged: false,
      active: {
        sourceConfigFingerprint: expectedFingerprint,
        sourceIdentity: expectedSourceIdentity,
        requestedRef: 'refs/heads/two',
        resolvedCommit,
        activatedAt: first.active!.activatedAt,
      },
      lastSync: { resolvedCommit },
    });
    expect(second.active!.snapshotDigest).toBe(first.active!.snapshotDigest);
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active).toEqual(second.active);
    const store = resolveCatalogStoreLocation({
      logicalIdentity: second.active!.logicalIdentity,
      snapshotDigest: second.active!.snapshotDigest,
      env: isolation.env,
    });
    await expect(fs.readdir(store.logicalIdentityDirectory))
      .resolves.toEqual([second.active!.snapshotDigest.slice('sha256:'.length)]);

    const fullResolve = vi.fn(async () => { throw new Error('full fetch must not run'); });
    const probeGitRef = vi.fn(async () => ({
      sourceId: secondSource.id,
      sourceIdentity: expectedSourceIdentity,
      requestedRef: 'refs/heads/two',
      resolvedCommit,
      fixed: false,
    }));
    await expect(probeCatalogSourceFreshness({
      sourceId: 'team',
      cliVersion: '1.0.0',
      env: isolation.env,
      runtime: {
        probeGitRef,
        providers: { git: fullResolve, path: catalogPathProviderInternal.resolve },
      },
    })).resolves.toMatchObject({ state: 'current', activeResolvedCommit: resolvedCommit });
    expect(probeGitRef).toHaveBeenCalledTimes(1);
    expect(fullResolve).not.toHaveBeenCalled();
  });

  it('repairs only the damaged current Active store entry', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('exact-repair');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const location = resolveCatalogStoreLocation({
      logicalIdentity: synced.active!.logicalIdentity,
      snapshotDigest: synced.active!.snapshotDigest,
      env: isolation.env,
    });
    const sibling = path.join(location.logicalIdentityDirectory, 'unrelated-entry');
    await fs.outputFile(sibling, 'keep');
    await fs.writeFile(location.metadataPath, 'damaged');

    const inspectSourceImpact = vi.fn(inspectCatalogSourceImpact);
    const repaired = await repairCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
      runtime: { inspectSourceImpact },
    });

    expect(repaired.active?.snapshotDigest).toBe(synced.active?.snapshotDigest);
    expect(inspectSourceImpact).not.toHaveBeenCalled();
    await expect(fs.readFile(sibling, 'utf8')).resolves.toBe('keep');
    await expect(readCatalogGenerationStatus({ sourceId: 'team', env: isolation.env }))
      .resolves.toMatchObject({ sources: [{ activeReady: true }] });
  });

  it('rejects a changed repair candidate before replacing the damaged Active entry', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('stale-repair');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const location = resolveCatalogStoreLocation({
      logicalIdentity: synced.active!.logicalIdentity,
      snapshotDigest: synced.active!.snapshotDigest,
      env: isolation.env,
    });
    await fs.writeFile(location.metadataPath, 'damaged');
    const probe = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const markerPath = path.join(sourceRoot, '.aw-generated.json');
    const marker = await fs.readJson(markerPath) as Record<string, unknown>;
    await fs.writeJson(markerPath, { ...marker, workspaceIdentity: 'changed-after-repair-review' });

    await expect(repairCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', expectedCandidate: probe.candidate,
      env: isolation.env,
    })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });
    await expect(fs.readFile(location.metadataPath, 'utf8')).resolves.toBe('damaged');
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active).toEqual(synced.active);
  });

  it('checks the reviewed Active under the mutation lock before repairing its store entry', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('repair-active-race');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'reviewed repair\n');
    await configurePathSource(sourceRoot);
    const initial = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const location = resolveCatalogStoreLocation({
      logicalIdentity: initial.active!.logicalIdentity,
      snapshotDigest: initial.active!.snapshotDigest,
      env: isolation.env,
    });
    await fs.writeFile(location.metadataPath, 'damaged before race\n');
    const reviewed = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    let concurrent: Awaited<ReturnType<typeof syncCatalogSourceGeneration>> | undefined;

    await expect(repairCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      expectedCandidate: reviewed.candidate,
      expectedActive: initial.active!,
      env: isolation.env,
      runtime: {
        afterCandidateResolved: async () => {
          await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'concurrent repair\n');
          concurrent = await syncCatalogSourceGeneration({
            sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
            replaceDamaged: true,
            impactConfirmed: true,
          });
          await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'reviewed repair\n');
        },
      },
    })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });

    await expect(fs.readFile(location.metadataPath, 'utf8')).resolves.toBe('damaged before race\n');
    expect(await readCatalogGenerationState(isolation.env)).toEqual({
      schemaVersion: 1,
      sources: { team: { active: concurrent!.active, lastSync: concurrent!.lastSync } },
    });
  });

  it('rejects a repair candidate with a different logical identity before store or state writes', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const firstRoot = fixturePath('repair-workspace-a');
    const secondRoot = fixturePath('repair-workspace-b');
    await Promise.all([
      createCatalogSnapshotFixture(firstRoot),
      createCatalogSnapshotFixture(secondRoot),
    ]);
    for (const [root, workspaceIdentity] of [
      [firstRoot, 'workspace-a'],
      [secondRoot, 'workspace-b'],
    ] as const) {
      const markerPath = path.join(root, '.aw-generated.json');
      const marker = await fs.readJson(markerPath) as Record<string, unknown>;
      await fs.writeJson(markerPath, { ...marker, workspaceIdentity }, { spaces: 2 });
    }
    await configurePathSource(firstRoot);
    const first = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const firstLocation = resolveCatalogStoreLocation({
      logicalIdentity: first.active!.logicalIdentity,
      snapshotDigest: first.active!.snapshotDigest,
      env: isolation.env,
    });
    const sibling = path.join(firstLocation.logicalIdentityDirectory, 'unrelated-entry');
    await fs.outputFile(sibling, 'keep');
    await fs.writeFile(firstLocation.metadataPath, 'damaged');
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'path', path: secondRoot, primary: true }],
      },
      expectedDigest: config.digest,
      env: isolation.env,
    });

    await expect(repairCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    })).rejects.toMatchObject({ code: 'catalogReplaceDamagedRequired' });
    const candidateLocation = resolveCatalogStoreLocation({
      logicalIdentity: 'workspace-b',
      snapshotDigest: first.active!.snapshotDigest,
      env: isolation.env,
    });

    await expect(fs.readFile(firstLocation.metadataPath, 'utf8')).resolves.toBe('damaged');
    await expect(fs.readFile(sibling, 'utf8')).resolves.toBe('keep');
    await expect(fs.pathExists(candidateLocation.entryDir)).resolves.toBe(false);
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active).toEqual(first.active);
  });

  it('keeps the logical identity gate for damaged replacement unless the source config changed', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const firstRoot = fixturePath('replace-logical-first');
    const secondRoot = fixturePath('replace-logical-second');
    await Promise.all([
      createCatalogSnapshotFixture(firstRoot, 'demo', [], 'first\n'),
      createCatalogSnapshotFixture(secondRoot, 'demo', [], 'second\n'),
    ]);
    await configurePathSource(firstRoot);
    const first = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const location = resolveCatalogStoreLocation({
      logicalIdentity: first.active!.logicalIdentity,
      snapshotDigest: first.active!.snapshotDigest,
      env: isolation.env,
    });
    await fs.writeFile(location.metadataPath, 'damaged\n');
    const secondMarker = await fs.readJson(path.join(secondRoot, '.aw-generated.json')) as Record<string, unknown>;
    await fs.writeJson(path.join(firstRoot, '.aw-generated.json'), secondMarker);

    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
      replaceDamaged: true, impactConfirmed: true,
    })).rejects.toMatchObject({ code: 'catalogLogicalIdentityChanged' });

    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [{ id: 'team', type: 'path', path: secondRoot, primary: true }],
      },
      expectedDigest: config.digest,
      env: isolation.env,
    });
    await expect(syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
      replaceDamaged: true, impactConfirmed: true,
    })).resolves.toMatchObject({
      outcome: 'activated',
      active: { logicalIdentity: expect.not.stringMatching(first.active!.logicalIdentity) },
    });
  });

  it('rejects a repair candidate with a different digest before store or state writes', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('repair-different-digest');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'first content\n');
    await configurePathSource(sourceRoot);
    const first = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const firstLocation = resolveCatalogStoreLocation({
      logicalIdentity: first.active!.logicalIdentity,
      snapshotDigest: first.active!.snapshotDigest,
      env: isolation.env,
    });
    const sibling = path.join(firstLocation.logicalIdentityDirectory, 'unrelated-entry');
    await fs.outputFile(sibling, 'keep');
    await fs.writeFile(firstLocation.metadataPath, 'damaged');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'different content\n');
    const candidate = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const candidateLocation = resolveCatalogStoreLocation({
      logicalIdentity: candidate.candidate.logicalIdentity,
      snapshotDigest: candidate.candidate.snapshotDigest,
      env: isolation.env,
    });

    await expect(repairCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    })).rejects.toMatchObject({ code: 'catalogReplaceDamagedRequired' });

    await expect(fs.readFile(firstLocation.metadataPath, 'utf8')).resolves.toBe('damaged');
    await expect(fs.readFile(sibling, 'utf8')).resolves.toBe('keep');
    await expect(fs.pathExists(candidateLocation.entryDir)).resolves.toBe(false);
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active).toEqual(first.active);
  });

  it('publishes a missing exact Active entry without quarantine replacement', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('repair-missing-active');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const location = resolveCatalogStoreLocation({
      logicalIdentity: synced.active!.logicalIdentity,
      snapshotDigest: synced.active!.snapshotDigest,
      env: isolation.env,
    });
    await fs.remove(location.entryDir);

    const repaired = await repairCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });

    expect(repaired.active).toEqual(synced.active);
    await expect(fs.pathExists(location.metadataPath)).resolves.toBe(true);
    await expect(readCatalogGenerationStatus({ sourceId: 'team', env: isolation.env }))
      .resolves.toMatchObject({ sources: [{ activeReady: true }] });
  });

  it('restores the quarantined target when exact repair replacement fails', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('repair-rollback');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const location = resolveCatalogStoreLocation({
      logicalIdentity: synced.active!.logicalIdentity,
      snapshotDigest: synced.active!.snapshotDigest,
      env: isolation.env,
    });
    await fs.writeFile(location.metadataPath, 'damaged-before-repair');
    const rename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (path.basename(String(source)).startsWith('.replacement-')
        && String(target) === location.entryDir) {
        throw Object.assign(new Error('injected replacement failure'), { code: 'EIO' });
      }
      return rename(source, target);
    });

    await expect(repairCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    })).rejects.toMatchObject({ code: 'catalogGenerationPublishFailed' });
    renameSpy.mockRestore();
    await expect(fs.readFile(location.metadataPath, 'utf8')).resolves.toBe('damaged-before-repair');
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active).toEqual(synced.active);
  });

  it('restores the quarantined target when replacement validation fails', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('repair-validation-rollback');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const location = resolveCatalogStoreLocation({
      logicalIdentity: synced.active!.logicalIdentity,
      snapshotDigest: synced.active!.snapshotDigest,
      env: isolation.env,
    });
    await fs.writeFile(location.metadataPath, 'damaged-before-validation');
    const rename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      await rename(source, target);
      if (path.basename(String(source)).startsWith('.replacement-')
        && String(target) === location.entryDir) {
        await fs.writeFile(location.metadataPath, 'damaged-replacement');
      }
    });

    await expect(repairCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    })).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
    renameSpy.mockRestore();
    await expect(fs.readFile(location.metadataPath, 'utf8')).resolves.toBe('damaged-before-validation');
    expect((await readCatalogGenerationState(isolation.env)).sources.team!.active).toEqual(synced.active);
  });

  it('resolves ordinary operation context from Active while provider access is unavailable', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('offline-active');
    await createCatalogSnapshotFixture(sourceRoot);
    await configurePathSource(sourceRoot);
    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    await fs.remove(sourceRoot);

    const context = await resolveCatalogOperationContext({ env: isolation.env });
    expect(context.generationSet.sources[0]).toMatchObject({
      sourceId: 'team',
      snapshotDigest: synced.active!.snapshotDigest,
    });
  });

  async function writeFragmentCatalogSnapshot(
    rootDir: string,
    options: { providerVersion: string; providerScript: string; providerGuide?: string },
  ): Promise<void> {
    await fs.outputFile(
      path.join(rootDir, 'plugins', 'fragment-provider', 'scripts', 'render-fragments.mjs'),
      options.providerScript,
    );
    await fs.outputFile(
      path.join(rootDir, 'plugins', 'fragment-provider', 'docs', 'guide.md'),
      options.providerGuide ?? 'guide v1\n',
    );
    await createDependencyCatalogSnapshotFixture(rootDir, [
      {
        name: 'fragment-provider',
        requiredCapabilities: ['aw.artifact-fragments.v1'],
        configureManifest: (manifest) => {
          manifest.version = options.providerVersion;
          manifest.fragmentProviders = { 'pool-section': {} };
          manifest.scripts = {
            fragments: {
              render: { runner: 'node', path: './scripts/render-fragments.mjs' },
            },
          };
        },
      },
      {
        name: 'fragment-consumer',
        dependencies: ['fragment-provider'],
        requiredCapabilities: ['aw.artifact-fragments.v1'],
        configureManifest: (manifest) => {
          manifest.fragments = {
            slot: { plugin: 'fragment-provider', provider: 'pool-section' },
          };
        },
      },
    ]);
  }

  it('activates a reviewed update and syncs cleanly when a fragment provider changes without fragment impact', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('fragment-provider-unchanged-script');
    const scriptV1 = 'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: {} }));\n';
    await writeFragmentCatalogSnapshot(sourceRoot, {
      providerVersion: '1.0.0', providerScript: scriptV1, providerGuide: 'guide v1\n',
    });
    await configurePathSource(sourceRoot);
    const initial = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', cwd: isolation.layout.fixtureCwd, env: isolation.env,
    });

    await writeFragmentCatalogSnapshot(sourceRoot, {
      providerVersion: '1.1.0', providerScript: scriptV1, providerGuide: 'guide v2\n',
    });
    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    const probed = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const reviewedImpact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      sourcePrimary: true,
      mode: 'generation',
      candidateManifest: probed.manifest,
      ...(probed.fragmentSnapshot ? { candidateFragmentSnapshot: probed.fragmentSnapshot } : {}),
    });
    expect(reviewedImpact.changes.changed).toContain('team/fragment-provider');
    expect(reviewedImpact.inventoryComplete).toBe(true);
    expect(reviewedImpact.errors).toEqual([]);
    expect(reviewedImpact.affectedReferences).toEqual([]);

    const activated = await activateCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      cwd: isolation.layout.fixtureCwd,
      activationMode: 'normal',
      impactConfirmed: true,
      expectedImpactDigest: calculateCatalogSourceImpactDigest(reviewedImpact),
      expectedCandidate: probed.candidate,
      expectedActive: initial.active!,
      expectedConfigDigest: config.digest,
      env: isolation.env,
    });
    expect(activated.outcome).toBe('activated');
    expect(activated.activeChanged).toBe(true);
    expect(activated.impact).toMatchObject({
      inventoryComplete: true,
      errors: [],
      affectedReferences: [],
    });

    await writeFragmentCatalogSnapshot(sourceRoot, {
      providerVersion: '1.2.0', providerScript: scriptV1, providerGuide: 'guide v3\n',
    });
    const synced = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', cwd: isolation.layout.fixtureCwd, env: isolation.env,
    });
    expect(synced.outcome).toBe('activated');
    expect(synced.impact).toMatchObject({
      inventoryComplete: true,
      errors: [],
      affectedReferences: [],
    });
  });

  it('reports complete fragment consumer impact instead of fragmentProviderImpactRead when provider script changes', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('fragment-provider-changed-script');
    await writeFragmentCatalogSnapshot(sourceRoot, {
      providerVersion: '1.0.0',
      providerScript: 'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: {} }));\n',
    });
    await configurePathSource(sourceRoot);
    const initial = await syncCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', cwd: isolation.layout.fixtureCwd, env: isolation.env,
    });
    await writeIntentFixture({
      scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env,
    }, { roots: [{ pluginId: 'team/fragment-consumer', platforms: ['codex'] }] });

    await writeFragmentCatalogSnapshot(sourceRoot, {
      providerVersion: '1.1.0',
      providerScript: 'process.stdout.write(JSON.stringify({ schemaVersion: 1, fragments: { changed: true } }));\n',
    });

    let blockedError: unknown;
    try {
      await syncCatalogSourceGeneration({
        sourceId: 'team', cliVersion: '1.0.0', cwd: isolation.layout.fixtureCwd, env: isolation.env,
      });
    } catch (error) {
      blockedError = error;
    }
    expect(blockedError).toMatchObject({
      code: 'catalogImpactConfirmationRequired',
      impact: {
        inventoryComplete: true,
        errors: [],
        affectedReferences: expect.arrayContaining([
          expect.objectContaining({ pluginId: 'team/fragment-consumer' }),
        ]),
      },
    });

    const config = await readCatalogSourcesConfigSnapshot(isolation.env);
    const probed = await probeCatalogSourceGeneration({
      sourceId: 'team', cliVersion: '1.0.0', env: isolation.env,
    });
    const reviewedImpact = await inspectCatalogSourceImpact({
      sourceId: 'team',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      sourcePrimary: true,
      mode: 'generation',
      candidateManifest: probed.manifest,
      ...(probed.fragmentSnapshot ? { candidateFragmentSnapshot: probed.fragmentSnapshot } : {}),
    });
    const activated = await activateCatalogSourceGeneration({
      sourceId: 'team',
      cliVersion: '1.0.0',
      cwd: isolation.layout.fixtureCwd,
      activationMode: 'normal',
      impactConfirmed: true,
      expectedImpactDigest: calculateCatalogSourceImpactDigest(reviewedImpact),
      expectedCandidate: probed.candidate,
      expectedActive: initial.active!,
      expectedConfigDigest: config.digest,
      env: isolation.env,
    });
    expect(activated.outcome).toBe('activated');
    expect(activated.impact).toMatchObject({
      inventoryComplete: true,
      errors: [],
      affectedReferences: expect.arrayContaining([
        expect.objectContaining({ pluginId: 'team/fragment-consumer' }),
      ]),
    });
  });

  it('reuses a prepared candidate on activation with a single Git fetch and logs reuse event', async () => {
    const { source, env, options } = await arrangeGitCatalog();
    const trace = fixturePath('prepared-reuse.trace');
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const debugLogger: DebugLogger = {
      log(event) {
        events.push({ type: event.type, data: event.data as Record<string, unknown> | undefined });
      },
    };
    const tracedEnv = { ...env, GIT_TRACE: trace };
    const config = await readCatalogSourcesConfigSnapshot(tracedEnv);

    const activated = await withCatalogSourceCandidate({
      sourceId: source.id,
      cliVersion: options.cliVersion,
      env: tracedEnv,
      runtime: { debugLogger },
    }, async (prepared) => activateCatalogSourceGeneration({
      sourceId: source.id,
      cliVersion: options.cliVersion,
      cwd: options.cwd,
      expectedCandidate: prepared.candidate,
      expectedActive: null,
      expectedConfigDigest: config.digest,
      preparedCandidate: prepared,
      impactConfirmed: true,
      env: tracedEnv,
      runtime: { debugLogger },
    }));

    expect(activated.outcome).toBe('activated');
    expect(activated.activeChanged).toBe(true);
    const traceText = await fs.readFile(trace, 'utf8');
    expect(traceText.match(/built-in: git fetch /gu) ?? []).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'catalog.activate.reusePrepared',
      data: expect.objectContaining({ sourceId: source.id }),
    }));
  });

  it('re-verifies prepared candidate transport integrity outside the lock after an opaque script and rejects tampering', async () => {
    const { source, env, options } = await arrangeGitCatalog();
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const debugLogger: DebugLogger = {
      log(event) {
        events.push({ type: event.type, data: event.data as Record<string, unknown> | undefined });
      },
    };
    const config = await readCatalogSourcesConfigSnapshot(env);
    let scriptRan = false;

    await withCatalogSourceCandidate({
      sourceId: source.id,
      cliVersion: options.cliVersion,
      env,
      runtime: { debugLogger },
      opaqueScriptRan: () => scriptRan,
    }, async (prepared) => {
      scriptRan = true;
      await fs.writeFile(path.join(prepared.resolution.rootDir, 'tampered.txt'), 'injected by opaque script\n');
      await expect(activateCatalogSourceGeneration({
        sourceId: source.id,
        cliVersion: options.cliVersion,
        cwd: options.cwd,
        expectedCandidate: prepared.candidate,
        expectedActive: null,
        expectedConfigDigest: config.digest,
        preparedCandidate: prepared,
        impactConfirmed: true,
        env,
        runtime: { debugLogger },
      })).rejects.toMatchObject({ code: 'catalogGenerationIdentityMismatch' });
    });

    expect((await readCatalogGenerationState(env)).sources[source.id]?.active).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'catalog.activate.reverifyAfterScript',
      data: expect.objectContaining({ sourceId: source.id }),
    }));
  });

  it('rejects prepared candidate activation with catalogGenerationReviewStale when concurrent config drift occurs out-of-lock', async () => {
    const { source, env, options } = await arrangeGitCatalog();
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const debugLogger: DebugLogger = {
      log(event) {
        events.push({ type: event.type, data: event.data as Record<string, unknown> | undefined });
      },
    };
    const config = await readCatalogSourcesConfigSnapshot(env);

    await withCatalogSourceCandidate({
      sourceId: source.id,
      cliVersion: options.cliVersion,
      env,
      runtime: { debugLogger },
    }, async (prepared) => {
      await mutationLock.withAwHomeMutationLock({
        env,
        action: async () => {
          const current = await readCatalogSourcesConfigSnapshot(env);
          await replaceCatalogSourcesConfig({
            config: {
              ...current.config,
              sources: [
                ...current.config.sources,
                { id: 'concurrent', type: 'path', primary: false, path: fixturePath('other-source') },
              ],
            },
            expectedDigest: current.digest,
            env,
          });
        },
      });
      await expect(activateCatalogSourceGeneration({
        sourceId: source.id,
        cliVersion: options.cliVersion,
        cwd: options.cwd,
        expectedCandidate: prepared.candidate,
        expectedActive: null,
        expectedConfigDigest: config.digest,
        preparedCandidate: prepared,
        impactConfirmed: true,
        env,
        runtime: { debugLogger },
      })).rejects.toMatchObject({ code: 'catalogGenerationReviewStale' });
    });

    expect((await readCatalogGenerationState(env)).sources[source.id]?.active).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'catalog.activate.stale',
      data: expect.objectContaining({ sourceId: source.id }),
    }));
  });
});
