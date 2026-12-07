import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';

import { createCliExecutionContext } from '../../src/commands/runtime.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { createTuiControllerDependencies } from '../../src/tui/controller-runtime.js';
import {
  TuiController,
  TuiOperationBlockedError,
  type OperationEvidence,
} from '../../src/tui/controller.js';
import { resolveActiveCatalogGeneration } from '../../src/utils/catalog-generation-resolver.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function configCatalog() {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
  await setTargets({ scope: 'user', cwd, env }, ['codex']);
  const root = path.join(cwd, 'config-catalog');
  await fs.outputFile(path.join(root, 'plugins/provider/scripts/suggest.mjs'),
    `process.stdout.write(JSON.stringify({ schemaVersion: 2, status: 'ok', items: [{ value: 'remote', title: 'Remote' }] }));\n`);
  await createDependencyCatalogSnapshotFixture(root, [
    { name: 'provider', configureManifest(manifest) {
      manifest.scripts = { config: { suggestions: { runner: 'node', path: './scripts/suggest.mjs' } } };
      manifest.config = { schemaVersion: 5, fields: {
        registry: { type: 'array', validation: { uniqueBy: 'id' }, items: { type: 'object', properties: {
          id: { type: 'string', required: true },
        } } },
      } };
    } },
    { name: 'consumer', dependencies: ['provider'], configureManifest(manifest) {
      manifest.config = { schemaVersion: 5, fields: {
        mode: { type: 'string', default: 'local', valueRef: {
          plugin: 'provider', field: 'registry', key: 'id', include: ['local'],
        } },
        suggested: { type: 'string', suggestions: { plugin: 'provider', provider: 'suggest' } },
      } };
    } },
    { name: 'unrelated' },
  ]);
  const { digest } = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] },
    expectedDigest: digest, env,
  });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const { snapshotPath } = await resolveActiveCatalogGeneration({ sourceId: 'team', env });
  return { snapshotPath, dependencies: createTuiControllerDependencies(createCliExecutionContext({ cwd, env, interactive: false })) };
}

describe('TUI configuration reads without a loaded session', () => {
  it.each(['page', 'references', 'suggestions', 'reset Review'] as const)('bounds Active snapshot reads for %s', async (request) => {
    const { dependencies, snapshotPath } = await configCatalog();
    const signal = new AbortController().signal;
    const readFile = vi.spyOn(fs, 'readFile');
    try {
      switch (request) {
        case 'page':
          expect((await dependencies.getConfigPage!('team/consumer', {}, signal)).groups.length).toBeGreaterThan(0);
          break;
        case 'references':
          expect(Object.values((await dependencies.getConfigReferenceContext!('team/consumer', {},
            { updates: {}, removes: [] }, signal)).selections)).toEqual([
            expect.objectContaining({ choices: [expect.objectContaining({ value: 'local' })] }),
          ]);
          break;
        case 'suggestions':
          expect(await dependencies.getConfigSuggestions!({ pluginId: 'team/consumer', options: {}, fieldPath: ['suggested'] },
            (prepared) => prepared.run(), signal)).toMatchObject({ status: 'ok', items: [{ value: 'remote' }] });
          break;
        case 'reset Review':
          expect((await dependencies.prepareReviewEvidence!({ kind: 'configReset', pluginId: 'team/consumer', scope: 'user' },
            signal, () => undefined)).config?.impactState).toBe('known');
          break;
      }
      const readsOf = (...relative: string[]) => readFile.mock.calls.filter(([file]) => file === path.join(snapshotPath, ...relative)).length;
      expect(readsOf('.agents', 'plugins', 'marketplace.json')).toBe(0);
      expect(readsOf('plugins', 'consumer', '.agents-plugin', 'plugin.json')).toBe(1);
      expect(readsOf('plugins', 'unrelated', '.agents-plugin', 'plugin.json')).toBe(0);
      if (request !== 'suggestions') expect(readsOf('plugins', 'provider', '.agents-plugin', 'plugin.json')).toBe(1);
    } finally {
      readFile.mockRestore();
    }
  });
});

it('rechecks a session suggestion provider after the first script run', async () => {
  const { dependencies, snapshotPath } = await configCatalog();
  const signal = new AbortController().signal;
  await dependencies.loadStatus(signal);
  const lookup = { pluginId: 'team/consumer', options: {}, fieldPath: ['suggested'] };
  const readFile = vi.spyOn(fs, 'readFile');
  try {
    await expect(dependencies.getConfigSuggestions!(lookup, (prepared) => prepared.run(), signal))
      .resolves.toMatchObject({ status: 'ok', items: [{ value: 'remote' }] });
    await fs.appendFile(path.join(snapshotPath, 'plugins/provider/scripts/suggest.mjs'), '\n// changed after the first request\n');
    const run = vi.fn();
    await expect(dependencies.getConfigSuggestions!(lookup, run, signal))
      .rejects.toMatchObject({ code: 'catalogGenerationMetadataInvalid' });
    expect(run).not.toHaveBeenCalled();
    expect(readFile.mock.calls.filter(([file]) => file === path.join(snapshotPath, '.agents/plugins/marketplace.json'))).toHaveLength(0);
  } finally {
    readFile.mockRestore();
  }
});

const baseEvidence: OperationEvidence = {
  catalog: { configDigest: 'config', compositeDigest: 'catalog' },
  source: { sourceId: 'official', sourceIdentity: 'official-source' },
  targetFingerprint: 'target',
};

function controller(evidence: OperationEvidence | Error): TuiController {
  return new TuiController({
    loadStatus: vi.fn(),
    captureEvidence: evidence instanceof Error
      ? vi.fn().mockRejectedValue(evidence) : vi.fn().mockResolvedValue(evidence),
    executeIntent: vi.fn(),
  });
}

describe('config Review impact', () => {
  it('marks a known zero-target save separately from an unknown impact', async () => {
    const intent = {
      kind: 'configSave' as const,
      pluginId: 'official/demo',
      scope: 'user' as const,
      apply: true,
      updates: { mode: 'safe' },
      changes: [{ key: 'mode', title: '模式', before: 'old', after: 'safe' }],
    };
    const known = controller({
      ...baseEvidence,
      config: {
        scope: 'user', storeDigest: 'store', impactState: 'known',
        noEffectiveChange: true, affectedTargets: [],
      },
    });
    const unknown = controller({
      ...baseEvidence,
      config: {
        scope: 'user', storeDigest: 'store', impactState: 'unknown',
        affectedTargets: [],
      },
    });

    expect((await known.buildOperationReview(intent)).configImpact).toEqual({
      state: 'known', affectedTargetCount: 0,
    });
    expect((await unknown.buildOperationReview(intent)).configImpact).toEqual({
      state: 'unknown', affectedTargetCount: 0,
    });
  });

  it('aggregates profile impact and counts each consumer target once', async () => {
    const value = controller({
      ...baseEvidence,
      configBatch: { groups: [
        { scope: 'user', targetFingerprint: 'common-target', config: {
          scope: 'user', storeDigest: 'user-store', impactState: 'known',
          affectedTargets: [
            { platform: 'codex', scope: 'user' },
            { platform: 'claude', scope: 'project' },
            { pluginName: 'provider', platform: 'generic', scope: 'user' },
          ],
        } },
        { scope: 'user', platform: 'codex', targetFingerprint: 'codex-target', config: {
          scope: 'user', platform: 'codex', storeDigest: 'codex-store', impactState: 'unknown',
          affectedTargets: [
            { platform: 'claude', scope: 'project' },
            { pluginName: 'consumer', platform: 'generic', scope: 'user' },
          ],
        } },
      ] },
    });

    const review = await value.buildOperationReview({
      kind: 'configSaveBatch', pluginId: 'official/demo', apply: true,
      groups: [
        { scope: 'user', updates: { mode: 'safe' } },
        { platform: 'codex', updates: { mode: 'strict' } },
      ],
    });

    expect(review.configImpact).toEqual({ state: 'unknown', affectedTargetCount: 4 });
    expect(value.snapshot.activeReview?.configImpact).toEqual(review.configImpact);
  });

  it('keeps an impact-read failure out of Review', async () => {
    const value = controller(new TuiOperationBlockedError(
      'sourceIdentityChanged', '来源身份已变化。',
    ));

    await expect(value.buildOperationReview({
      kind: 'configSave', pluginId: 'official/demo', scope: 'user',
      apply: true, updates: { mode: 'safe' },
    })).rejects.toMatchObject({ code: 'sourceIdentityChanged' });
    expect(value.snapshot.activeReview).toBeUndefined();
  });

  it('shows an existing command package when no Agent output needs an update', async () => {
    const value = controller({
      ...baseEvidence,
      config: {
        scope: 'user', context: 'user', storeDigest: 'store', impactState: 'known', affectedTargets: [],
        commandPackages: [{
          producer: { sourceId: 'official', sourceIdentity: 'source', pluginName: 'demo' },
          packageId: 'tools-package', runtimeConfigKeys: [], runtimeConfigPlatforms: [], refreshKeys: ['mode'], declared: true, installed: true,
        }],
      },
    });
    const review = await value.buildOperationReview({
      kind: 'configSave', pluginId: 'official/demo', context: 'user', apply: true, retryApply: true,
    });
    expect(review.configImpact).toEqual({ state: 'known', affectedTargetCount: 1 });
    expect(review.changes).toContainEqual(expect.objectContaining({ title: '刷新命令包 official/demo' }));
  });
});
