import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';

import { AwCapabilityUnsupportedError } from '../../src/commands/aw-capabilities.js';
import { CatalogGenerationError } from '../../src/utils/catalog-generation-error.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import {
  CatalogPreparationReadScope,
  recheckCatalogClosureForCommit,
  type CatalogManifestOnlySource,
  type CatalogOperationContext,
} from '../../src/utils/catalog-operation-context.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import {
  CatalogLeaseEscapeError,
  CatalogPluginNotFoundError,
  withResolvedCatalogPlugin,
  withResolvedConfigPlugin,
  type LeaseSafeResult,
} from '../../src/utils/multi-source-catalog.js';
import type { CatalogSourceResolution } from '../../src/types.js';
import {
  createCatalogSnapshotFixture,
  createDependencyCatalogSnapshotFixture,
} from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

describe('Catalog manifest read window', () => {
  it('shares successful manifest evidence without sharing caller mutations or retaining old bytes after invalidation', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const root = path.join(layout.fixtureCwd, 'manifest-scope');
    await createCatalogSnapshotFixture(root);
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] },
      expectedDigest: digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const catalogReadScope = new CatalogPreparationReadScope({ env });
    const operationContext = await catalogReadScope.resolve({ sourceIds: ['team'] }, true);
    const source = operationContext.catalog.sources[0]!.resolution!;
    const scans: unknown[] = [];
    const recheck = (closurePluginNames: string[]) => recheckCatalogClosureForCommit({
      env, sourceId: 'team', original: operationContext, closurePluginNames,
      debugLogger: { log(event) {
        if (event.type === 'performance:stage' && event.data?.name === 'catalog.closure.scan') scans.push(event.data.phase);
      } },
    });
    await recheck([]);
    expect(scans).toEqual([]);
    await recheck(['demo']);
    expect(scans).toEqual(['start', 'success']);
    // The complete check already consumed and validated the manifest.
    await CatalogPreparationReadScope.validateEntries(catalogReadScope, source);
    const options = { selector: 'team/demo', cliVersion: '1.0.0', env, operationContext, catalogReadScope };
    const consumer = async () => withResolvedCatalogPlugin({
      ...options,
      consume: async ({ plugin }) => {
        const description = plugin.manifest.description;
        plugin.manifest.description = 'caller-local change';
        return description;
      },
    });
    const file = path.join(source.rootDir, 'plugins/demo/.agents-plugin/plugin.json');
    const previous = await fs.readFile(file);
    try {
      await fs.writeFile(file, 'not JSON');
      await expect(recheck(['demo'])).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
      expect(scans).toEqual(['start', 'success', 'start', 'failure']);
      expect(await consumer()).toBe('demo plugin');
      expect(await consumer()).toBe('demo plugin');
      // A separately opened window (or a source resolution with no binding)
      // must never consume the first window's manifest evidence.
      await expect(withResolvedCatalogPlugin({
        ...options, catalogReadScope: new CatalogPreparationReadScope({ env }),
        consume: async ({ plugin }) => plugin.manifest.description,
      })).rejects.toThrow();
      catalogReadScope.invalidateBundleReads();
      await expect(consumer()).rejects.toThrow();
      await fs.writeFile(file, previous);
      expect(await consumer()).toBe('demo plugin');
      // A valid manifest is not sufficient after an opaque script changed
      // another bundle byte: complete selected-entry verification must rehash.
      const payload = path.join(source.rootDir, 'plugins/demo/README.md');
      const payloadBytes = await fs.readFile(payload);
      try {
        await CatalogPreparationReadScope.validateEntries(catalogReadScope, source);
        await fs.appendFile(payload, '\nchanged outside preparation\n');
        catalogReadScope.invalidateBundleReads();
        await expect(CatalogPreparationReadScope.validateEntries(catalogReadScope, source)).rejects.toThrow();
      } finally { await fs.writeFile(payload, payloadBytes); }
      await expect(CatalogPreparationReadScope.validateEntries(catalogReadScope, source)).resolves.toBeUndefined();
    } finally {
      await fs.writeFile(file, previous);
    }
  });

  it('resolves manifest-only config plugins, dependency closures, caching, invalidation and transport reuse without scanning unrelated bundles', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const root = path.join(layout.fixtureCwd, 'manifest-only-scope');
    await createDependencyCatalogSnapshotFixture(root, [
      { name: 'base' },
      { name: 'consumer', dependencies: ['base'] },
      { name: 'unrelated' },
    ]);
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] },
      expectedDigest: digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });

    const scope = new CatalogPreparationReadScope({ env });
    const readFileSpy = vi.spyOn(fs, 'readFile');
    const readdirSpy = vi.spyOn(fs, 'readdir');
    let snapshotRoot = '';
    let capturedSource!: CatalogManifestOnlySource;
    try {
      const result = await withResolvedConfigPlugin({
        selector: 'team/consumer',
        cliVersion: '1.0.0',
        env,
        catalogReadScope: scope,
        consume: async ({ plugin, source, catalogReadScope }) => {
          expect(source.kind).toBe('manifest-only');
          capturedSource = source as CatalogManifestOnlySource;
          // Compile-time type isolation: manifest-only source cannot enter Transport/lifecycle APIs or escape lease.
          const _typeCheck = (value: CatalogManifestOnlySource) => {
            // @ts-expect-error manifest-only source must never assign to CatalogSourceResolution
            const _res: CatalogSourceResolution = value;
            // @ts-expect-error manifest-only source must never assign to CatalogOperationContext
            const _ctx: CatalogOperationContext = value;
            const _neverLease: LeaseSafeResult<CatalogManifestOnlySource> extends never ? true : false = true;
            return [_res, _ctx, _neverLease];
          };
          void _typeCheck;
          snapshotRoot = source.rootDir;
          plugin.manifest.description = 'mutated-by-caller';
          const reread = await CatalogPreparationReadScope.readConfigPluginManifest(catalogReadScope, source, 'consumer');
          expect(reread.manifest.description).toBe('consumer plugin');
          const closure = await CatalogPreparationReadScope.readConfigDependencyClosure(catalogReadScope, source, reread);
          expect(closure.map((item) => item.manifest.name).sort()).toEqual(['base', 'consumer']);
          // Second closure read hits cache cleanly.
          const closureAgain = await CatalogPreparationReadScope.readConfigDependencyClosure(catalogReadScope, source, reread);
          expect(closureAgain.map((item) => item.manifest.name).sort()).toEqual(['base', 'consumer']);
          return { pluginId: plugin.pluginId, closureCount: closure.length };
        },
      });
      expect(result).toEqual({ pluginId: 'team/consumer', closureCount: 2 });

      const readPaths = readFileSpy.mock.calls.map(([target]) => String(target));
      expect(readPaths.filter((p) => p.endsWith('marketplace.json'))).toHaveLength(0);
      expect(readPaths.filter((p) => p.includes(`${path.sep}plugins${path.sep}unrelated${path.sep}`))).toHaveLength(0);
      expect(readPaths.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}consumer${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(readPaths.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}base${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      const pluginDirScans = readdirSpy.mock.calls.filter(([target]) => String(target).startsWith(path.join(snapshotRoot, 'plugins')));
      expect(pluginDirScans).toHaveLength(0);

      // readAllConfigPlugins reads only the remaining uncached plugin.json with zero directory traversal.
      const all = await CatalogPreparationReadScope.readAllConfigPlugins(scope, capturedSource);
      expect(all.map((item) => item.manifest.name).sort()).toEqual(['base', 'consumer', 'unrelated']);
      const readPathsAfterAll = readFileSpy.mock.calls.map(([target]) => String(target));
      expect(readPathsAfterAll.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}consumer${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(readPathsAfterAll.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}base${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(readPathsAfterAll.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}unrelated${path.sep}.agents-plugin${path.sep}plugin.json`))).toHaveLength(1);
      expect(readPathsAfterAll.filter((p) => p.endsWith(`${path.sep}plugins${path.sep}unrelated${path.sep}README.md`))).toHaveLength(0);
    } finally {
      readFileSpy.mockRestore();
      readdirSpy.mockRestore();
    }

    // Tampering an unrelated payload does not break manifest-only config reads.
    const unrelatedReadme = path.join(snapshotRoot, 'plugins/unrelated/README.md');
    const unrelatedOriginal = await fs.readFile(unrelatedReadme);
    try {
      await fs.appendFile(unrelatedReadme, 'corrupted payload\n');
      const ok = await withResolvedConfigPlugin({
        selector: 'team/consumer',
        cliVersion: '1.0.0',
        env,
        consume: ({ plugin }) => plugin.manifest.name,
      });
      expect(ok).toBe('consumer');
    } finally {
      await fs.writeFile(unrelatedReadme, unrelatedOriginal);
    }

    // Separate scope does not share cache, and invalidateBundleReads() forces re-verification from disk.
    const consumerManifestPath = path.join(snapshotRoot, 'plugins/consumer/.agents-plugin/plugin.json');
    const consumerOriginal = await fs.readFile(consumerManifestPath);
    const parsedConsumer = JSON.parse(consumerOriginal.toString('utf8')) as Record<string, unknown>;
    try {
      await fs.writeJson(consumerManifestPath, { ...parsedConsumer, description: 'tampered' });
      // Bound un-invalidated scope still serves its window cache.
      const cached = await CatalogPreparationReadScope.readConfigPluginManifest(scope, capturedSource, 'consumer');
      expect(cached.manifest.description).toBe('consumer plugin');
      // Unbound scope rejects tampered manifest immediately with catalogGenerationMetadataInvalid.
      await expect(
        CatalogPreparationReadScope.readConfigPluginManifest(new CatalogPreparationReadScope({ env }), capturedSource, 'consumer'),
      ).rejects.toMatchObject({
        name: 'CatalogGenerationError',
        code: 'catalogGenerationMetadataInvalid',
      });
      // After invalidation, original scope also rejects tampered manifest and recommends aw source sync.
      scope.invalidateBundleReads();
      let invalidatedError: unknown;
      try {
        await CatalogPreparationReadScope.readConfigPluginManifest(scope, capturedSource, 'consumer');
      } catch (error) {
        invalidatedError = error;
      }
      expect(invalidatedError).toBeInstanceOf(CatalogGenerationError);
      expect((invalidatedError as CatalogGenerationError).code).toBe('catalogGenerationMetadataInvalid');
      expect((invalidatedError as CatalogGenerationError).message).toContain('aw source sync');
    } finally {
      await fs.writeFile(consumerManifestPath, consumerOriginal);
    }

    // Transport scope reuses validated entry metadata for resolveManifestOnly without re-reading catalog-manifest.json,
    // skips redundant input tree scans before invalidation, and re-enables assertPluginInputTree after invalidation.
    const transportScope = new CatalogPreparationReadScope({ env });
    const transportCtx = await transportScope.resolve({ sourceIds: ['team'] }, true);
    const transportSource = transportCtx.catalog.sources[0]!.resolution!;
    const spyAfterTransport = vi.spyOn(fs, 'readFile');
    const readdirAfterTransport = vi.spyOn(fs, 'readdir');
    try {
      const reused = await transportScope.resolveManifestOnly({ sourceIds: ['team'] });
      expect(reused.sources[0]?.resolution?.manifest.entries.map((entry) => entry.name).sort()).toEqual(['base', 'consumer', 'unrelated']);
      const manifestReads = spyAfterTransport.mock.calls.filter(([target]) => String(target).endsWith('catalog-manifest.json'));
      expect(manifestReads).toHaveLength(0);
      await CatalogPreparationReadScope.readConfigPluginManifest(transportScope, transportSource, 'consumer');
      expect(readdirAfterTransport.mock.calls.filter(([target]) =>
        String(target).startsWith(path.join(transportSource.rootDir, 'plugins', 'consumer')))).toHaveLength(0);
    } finally {
      spyAfterTransport.mockRestore();
      readdirAfterTransport.mockRestore();
    }
    const rogueSymlink = path.join(transportSource.rootDir, 'plugins/consumer/rogue-link');
    const externalTarget = path.join(layout.fixtureCwd, 'rogue-target.txt');
    await fs.writeFile(externalTarget, 'outside');
    try {
      await fs.symlink(externalTarget, rogueSymlink);
      transportScope.invalidateBundleReads();
      // Re-resolving after invalidation must re-read catalog-manifest.json and re-check the bundle tree.
      await transportScope.resolve({ sourceIds: ['team'] }, true);
      const rereadSpy = vi.spyOn(fs, 'readFile');
      try {
        await transportScope.resolveManifestOnly({ sourceIds: ['team'] });
        expect(rereadSpy.mock.calls.filter(([target]) => String(target).endsWith('catalog-manifest.json')).length)
          .toBeGreaterThanOrEqual(1);
      } finally {
        rereadSpy.mockRestore();
      }
      await expect(
        CatalogPreparationReadScope.readManifest(transportScope, transportSource, 'consumer'),
      ).rejects.toThrow(/symbolic link|symlink/iu);
    } finally {
      await fs.remove(rogueSymlink);
    }
  });

  it('rejects symlinked manifests/directories and tampered suggestion provider bundles fail-closed', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const root = path.join(layout.fixtureCwd, 'manifest-only-security');
    await createDependencyCatalogSnapshotFixture(root, [
      { name: 'base' },
      { name: 'provider', dependencies: ['base'] },
      { name: 'unrelated' },
    ]);
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] },
      expectedDigest: digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });

    const scope = new CatalogPreparationReadScope({ env });
    const catalog = await scope.resolveManifestOnly({ sourceIds: ['team'] });
    const source = catalog.sources[0]!.resolution!;

    // Single-bundle script verification succeeds even when provider has dependencies, without touching unrelated bundle.
    const readSpy = vi.spyOn(fs, 'readFile');
    try {
      const verified = await CatalogPreparationReadScope.verifyPluginBundleForScript(scope, source, 'provider');
      expect(verified.manifest.name).toBe('provider');
      expect(readSpy.mock.calls.some(([target]) => String(target).includes(`${path.sep}plugins${path.sep}unrelated${path.sep}`))).toBe(false);
    } finally {
      readSpy.mockRestore();
    }

    // Tampering any file inside provider bundle is caught after invalidation / in fresh scope.
    const providerReadme = path.join(source.rootDir, 'plugins/provider/README.md');
    const providerReadmeOrig = await fs.readFile(providerReadme);
    try {
      await fs.appendFile(providerReadme, 'tampered script helper\n');
      scope.invalidateBundleReads();
      await expect(
        CatalogPreparationReadScope.verifyPluginBundleForScript(scope, source, 'provider'),
      ).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
    } finally {
      await fs.writeFile(providerReadme, providerReadmeOrig);
    }

    // Replacing plugin.json with a symlink pointing to an external copy with identical bytes is rejected.
    const baseManifestPath = path.join(source.rootDir, 'plugins/base/.agents-plugin/plugin.json');
    const baseManifestOrig = await fs.readFile(baseManifestPath);
    const outsideManifest = path.join(layout.fixtureCwd, 'outside-plugin.json');
    await fs.writeFile(outsideManifest, baseManifestOrig);
    try {
      await fs.remove(baseManifestPath);
      await fs.symlink(outsideManifest, baseManifestPath);
      await expect(
        CatalogPreparationReadScope.readConfigPluginManifest(new CatalogPreparationReadScope({ env }), source, 'base'),
      ).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
    } finally {
      await fs.remove(baseManifestPath);
      await fs.writeFile(baseManifestPath, baseManifestOrig);
    }

    // Replacing .agents-plugin parent directory with a symlink is rejected.
    const baseMetaDir = path.join(source.rootDir, 'plugins/base/.agents-plugin');
    const outsideDir = path.join(layout.fixtureCwd, 'outside-meta-dir');
    await fs.ensureDir(outsideDir);
    await fs.writeFile(path.join(outsideDir, 'plugin.json'), baseManifestOrig);
    try {
      await fs.remove(baseMetaDir);
      await fs.symlink(outsideDir, baseMetaDir);
      await expect(
        CatalogPreparationReadScope.readConfigPluginManifest(new CatalogPreparationReadScope({ env }), source, 'base'),
      ).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
    } finally {
      await fs.remove(baseMetaDir);
      await fs.ensureDir(baseMetaDir);
      await fs.writeFile(baseManifestPath, baseManifestOrig);
    }
  });

  it('preserves multi-source selector semantics, capability checks and lease escape guards in withResolvedConfigPlugin', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const alphaRoot = path.join(layout.fixtureCwd, 'alpha');
    const betaRoot = path.join(layout.fixtureCwd, 'beta');
    await createDependencyCatalogSnapshotFixture(alphaRoot, [
      { name: 'shared' },
      { name: 'only-alpha' },
      { name: 'future', requiredCapabilities: ['aw.future-unsupported.v999'] },
    ]);
    await createCatalogSnapshotFixture(betaRoot, 'shared');
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [
          { id: 'alpha', type: 'path', path: alphaRoot, primary: true },
          { id: 'beta', type: 'path', path: betaRoot, primary: false },
        ],
      },
      expectedDigest: digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'alpha', cliVersion: '1.0.0', env });
    await syncCatalogSourceGeneration({ sourceId: 'beta', cliVersion: '1.0.0', env });

    await expect(withResolvedConfigPlugin({
      selector: 'only-alpha', cliVersion: '1.0.0', env, consume: ({ pluginId }) => pluginId,
    })).resolves.toBe('alpha/only-alpha');

    await expect(withResolvedConfigPlugin({
      selector: 'missing', cliVersion: '1.0.0', env, consume: ({ pluginId }) => pluginId,
    })).rejects.toBeInstanceOf(CatalogPluginNotFoundError);

    await expect(withResolvedConfigPlugin({
      selector: 'shared', cliVersion: '1.0.0', env, consume: ({ pluginId }) => pluginId,
    })).rejects.toThrow(/ambiguous across sources: alpha, beta/u);

    await expect(withResolvedConfigPlugin({
      selector: 'alpha/future', cliVersion: '1.0.0', env, consume: ({ pluginId }) => pluginId,
    })).rejects.toBeInstanceOf(AwCapabilityUnsupportedError);

    await expect(withResolvedConfigPlugin({
      selector: 'alpha/only-alpha',
      cliVersion: '1.0.0',
      env,
      consume: ({ source }) => ({ leaked: source.rootDir }),
    })).rejects.toBeInstanceOf(CatalogLeaseEscapeError);
  });

  it('rejects UTF-8 BOM and duplicate JSON keys in plugin.json, isolates cloned manifests, and ignores in-flight reads after invalidation', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const root = path.join(layout.fixtureCwd, 'manifest-only-hardening');
    await createDependencyCatalogSnapshotFixture(root, [
      { name: 'alpha' },
      { name: 'beta' },
    ]);
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] },
      expectedDigest: digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });

    // Cloned manifest entries from resolveManifestOnly must not leak caller mutations within the same window.
    const scope = new CatalogPreparationReadScope({ env });
    const first = await scope.resolveManifestOnly({ sourceIds: ['team'] });
    const firstSource = first.sources[0]!.resolution!;
    const originalOrder = firstSource.manifest.entries.map((entry) => entry.name);
    firstSource.manifest.entries.reverse();
    const second = await scope.resolveManifestOnly({ sourceIds: ['team'] });
    expect(second.sources[0]!.resolution!.manifest.entries.map((entry) => entry.name)).toEqual(originalOrder);

    // UTF-8 BOM and duplicate JSON keys must be rejected fail-closed by readConfigPluginManifest.
    const alphaManifestPath = path.join(firstSource.rootDir, 'plugins/alpha/.agents-plugin/plugin.json');
    const alphaOriginal = await fs.readFile(alphaManifestPath, 'utf8');
    try {
      await fs.writeFile(alphaManifestPath, `\uFEFF${alphaOriginal}`, 'utf8');
      await expect(
        CatalogPreparationReadScope.readConfigPluginManifest(new CatalogPreparationReadScope({ env }), firstSource, 'alpha'),
      ).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });

      const duplicateKeyJson = alphaOriginal.replace(/\{\s*/, '{"description":"shadowed",');
      await fs.writeFile(alphaManifestPath, duplicateKeyJson, 'utf8');
      await expect(
        CatalogPreparationReadScope.readConfigPluginManifest(new CatalogPreparationReadScope({ env }), firstSource, 'alpha'),
      ).rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
    } finally {
      await fs.writeFile(alphaManifestPath, alphaOriginal, 'utf8');
    }

    // In-flight resolveManifestOnly across invalidateBundleReads() must not return stale validated entries.
    const raceScope = new CatalogPreparationReadScope({ env });
    await raceScope.resolve({ sourceIds: ['team'] }, true);
    const catalogManifestPath = path.join(firstSource.rootDir, 'catalog-manifest.json');
    const catalogManifestOriginal = await fs.readFile(catalogManifestPath);
    let releaseRead!: () => void;
    const readPaused = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let hitStateRead!: () => void;
    const stateReadStarted = new Promise<void>((resolve) => {
      hitStateRead = resolve;
    });
    const originalReadJson = fs.readJson;
    let intercepted = false;
    const readSpy = vi.spyOn(fs, 'readJson').mockImplementation(((...args: Parameters<typeof fs.readJson>) => {
      const target = String(args[0]);
      if (!intercepted && target.endsWith('catalog-state.json')) {
        intercepted = true;
        hitStateRead();
        return readPaused.then(() => (originalReadJson as (...inner: unknown[]) => unknown).apply(fs, args));
      }
      return (originalReadJson as (...inner: unknown[]) => unknown).apply(fs, args);
    }) as typeof fs.readJson);
    try {
      const inflight = raceScope.resolveManifestOnly({ sourceIds: ['team'] });
      await stateReadStarted;
      await fs.writeFile(catalogManifestPath, '{');
      raceScope.invalidateBundleReads();
      releaseRead();
      const raceResult = await inflight;
      expect(raceResult.sources[0]?.resolution).toBeUndefined();
      expect(raceResult.sources[0]?.error).toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
    } finally {
      readSpy.mockRestore();
      await fs.writeFile(catalogManifestPath, catalogManifestOriginal);
    }

    // Multi-source in-flight resolveManifestOnly: when source alpha was pre-warmed
    // and invalidateBundleReads() fires while source beta is still awaiting disk I/O,
    // the in-flight call must NOT return pre-invalidation cached alpha and must NOT
    // populate the new epoch cache.
    const betaRoot = path.join(layout.fixtureCwd, 'manifest-only-hardening-beta');
    await createDependencyCatalogSnapshotFixture(betaRoot, [{ name: 'gamma' }]);
    const multiConfig = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: {
        schemaVersion: 2,
        sources: [
          { id: 'team', type: 'path', path: root, primary: true },
          { id: 'beta', type: 'path', path: betaRoot, primary: false },
        ],
      },
      expectedDigest: multiConfig.digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'beta', cliVersion: '1.0.0', env });
    const multiScope = new CatalogPreparationReadScope({ env });
    const prewarmed = await multiScope.resolveManifestOnly({ sourceIds: ['team'] });
    const teamManifestPath = path.join(prewarmed.sources[0]!.resolution!.rootDir, 'catalog-manifest.json');
    const betaResolvedOnce = await new CatalogPreparationReadScope({ env }).resolveManifestOnly({ sourceIds: ['beta'] });
    const betaManifestPath = path.join(betaResolvedOnce.sources[0]!.resolution!.rootDir, 'catalog-manifest.json');
    let releaseBeta!: () => void;
    const betaPaused = new Promise<void>((resolve) => {
      releaseBeta = resolve;
    });
    let hitBetaManifest!: () => void;
    const betaManifestStarted = new Promise<void>((resolve) => {
      hitBetaManifest = resolve;
    });
    const observedManifestReads: string[] = [];
    const originalReadFile = fs.readFile;
    let pausedBeta = false;
    const fileSpy = vi.spyOn(fs, 'readFile').mockImplementation(((...args: Parameters<typeof fs.readFile>) => {
      const target = String(args[0]);
      if (target === teamManifestPath || target === betaManifestPath) {
        observedManifestReads.push(target);
      }
      if (!pausedBeta && target === betaManifestPath) {
        pausedBeta = true;
        hitBetaManifest();
        return betaPaused.then(() => (originalReadFile as (...inner: unknown[]) => unknown).apply(fs, args));
      }
      return (originalReadFile as (...inner: unknown[]) => unknown).apply(fs, args);
    }) as typeof fs.readFile);
    try {
      const inflightMulti = multiScope.resolveManifestOnly({ sourceIds: ['team', 'beta'] });
      await betaManifestStarted;
      multiScope.invalidateBundleReads();
      releaseBeta();
      const multiResult = await inflightMulti;
      expect(multiResult.sources.every((entry) => Boolean(entry.resolution))).toBe(true);
      // Pre-warmed team MUST have been re-read fresh from disk after invalidation.
      expect(observedManifestReads.filter((p) => p === teamManifestPath).length).toBeGreaterThanOrEqual(1);
      // Subsequent call in the new epoch must also read both sources fresh (not populated by in-flight call).
      observedManifestReads.length = 0;
      await multiScope.resolveManifestOnly({ sourceIds: ['team', 'beta'] });
      expect(observedManifestReads.filter((p) => p === teamManifestPath).length).toBeGreaterThanOrEqual(1);
      expect(observedManifestReads.filter((p) => p === betaManifestPath).length).toBeGreaterThanOrEqual(1);
    } finally {
      fileSpy.mockRestore();
    }
  });
});
