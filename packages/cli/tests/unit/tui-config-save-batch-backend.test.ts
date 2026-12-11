import path from 'node:path';
import fs from 'fs-extra';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getCommandPackageId, normalizeCommandRoutes, normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { syncManagedCommandPackage } from '../../src/utils/managed-command-store.js';
import type { RecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { createCliExecutionContext } from '../../src/commands/runtime.js';
import type { PluginMeta } from '../../src/types.js';
import {
  createTuiControllerDependencies,
} from '../../src/tui/controller-runtime.js';
import { TuiController, type OperationIntent } from '../../src/tui/controller.js';
import { buildOperationReviewProjection } from '../../src/tui/operation-review-planner.js';
import {
  readCatalogSourcesConfigSnapshot,
  replaceCatalogSourcesConfig,
} from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import {
  readPluginConfigStore,
  writePluginConfigStore,
} from '../../src/utils/plugin-config.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const mocks = vi.hoisted(() => ({
  readRecoveryStatus: vi.fn(),
  applyPluginConfigWrite: vi.fn(),
  applyPluginConfig: vi.fn(),
}));

vi.mock('../../src/lifecycle/world-observer.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/lifecycle/world-observer.js')>(),
  readRecoveryStatus: mocks.readRecoveryStatus,
}));

vi.mock('../../src/utils/plugin-config-write.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/utils/plugin-config-write.js')>(),
  applyPluginConfigWrite: mocks.applyPluginConfigWrite,
  applyPluginConfig: mocks.applyPluginConfig,
}));

async function setupBackend() {
  const isolation = getCurrentSourceTestIsolation();
  await fs.ensureDir(path.join(isolation.layout.fixtureCwd, '.git'));
  await setTargets({ scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env }, ['codex', 'claude']);
  const sourceRoot = path.join(isolation.layout.fixtureCwd, 'config-batch-source');
  await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
    manifest.config = { schemaVersion: 5, fields: {
      mode: { type: 'string', title: 'Mode' },
      rules: {
        type: 'object',
        title: 'Rules',
        properties: {
          level: { type: 'string', title: 'Level' },
          token: { type: 'string', title: 'Token' },
        },
      },
    } };
  });
  const initial = await readCatalogSourcesConfigSnapshot(isolation.env);
  await replaceCatalogSourcesConfig({
    config: {
      schemaVersion: 2,
      sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }],
    },
    expectedDigest: initial.digest,
    env: isolation.env,
  });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env });
  const makeStatus = (scopes: Array<'project' | 'user'>): RecoveryStatus => {
    const targets = scopes.map((scope) => ({ pluginId: 'team/demo', agent: 'codex' as const, scope,
      delivery: { kind: 'native' as const, platform: 'codex' as const }, execution: 'not-run' as const,
      observation: 'verified' as const, content: 'satisfied' as const, blockers: [], requiredBy: ['team/demo'] }));
    return { schemaVersion: 1, kind: 'aw-recovery-status', scope: 'project', ok: true,
      intent: { state: 'valid' }, selection: { agents: ['codex'], origin: 'preference', preferences: 'valid' },
      inventory: [{ pluginId: 'team/demo', source: 'team', sourceState: 'ready', blockers: [], targetResults: targets }],
      observedTargets: targets, existingTargets: targets.map(({ pluginId, agent, scope }) => ({ pluginId, agent, scope })),
      extraObserved: [], coverage: { native: true, portable: true, scopes: ['user', 'project'], projectRoot: isolation.layout.fixtureCwd },
      counts: { blocked: 0, pending: 0, ready: targets.length, unconfirmed: 0 }, allSatisfied: true, inSync: true, errors: [] };
  };
  const { readRecoveryStatus } = await vi.importActual<typeof import('../../src/lifecycle/world-observer.js')>(
    '../../src/lifecycle/world-observer.js',
  );
  mocks.readRecoveryStatus.mockImplementation((options: Parameters<typeof readRecoveryStatus>[0],
    snapshot: Parameters<typeof readRecoveryStatus>[1]) =>
    snapshot && 'existingOnly' in options && options.existingOnly === true
      ? readRecoveryStatus(options, snapshot) : Promise.resolve(makeStatus(['project', 'user'])));
  const dependencies = createTuiControllerDependencies(createCliExecutionContext({
    cwd: isolation.layout.fixtureCwd,
    env: isolation.env,
    interactive: false,
  }));
  await dependencies.loadStatus(new AbortController().signal);
  return { dependencies, makeStatus, isolation };
}

function batchIntent(apply = true): Extract<OperationIntent, { kind: 'configSaveBatch' }> {
  return {
    kind: 'configSaveBatch',
    pluginId: 'team/demo',
    apply,
    context: 'project',
    groups: [{
      scope: 'user', platform: 'codex',
      updates: { rules: { level: 'strict', token: 'codex-secret' } },
      privateKeys: ['rules'],
      changes: [{
        key: 'rules', title: 'Rules', before: '旧对象', after: '新对象',
        children: [
          { property: 'level', before: 'balanced', after: 'strict' },
          { property: 'token', before: '已设置', after: '将更新', private: true },
        ],
      }],
    }, {
      scope: 'user', platform: 'claude',
      updates: { mode: 'safe' },
      changes: [{ key: 'mode', title: 'Mode', before: 'fast', after: 'safe' }],
    }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.applyPluginConfigWrite.mockResolvedValue({
    configWrite: 'succeeded',
    overallState: 'succeeded',
    apply: { state: 'succeeded', targetResults: [] },
    otherProjectsMayRequireSync: false,
  });
  mocks.applyPluginConfig.mockResolvedValue({
    configWrite: 'notStarted',
    overallState: 'succeeded',
    apply: { state: 'succeeded', targetResults: [] },
    otherProjectsMayRequireSync: false,
  });
});

describe('TUI multi-profile config save backend', () => {
  it('includes an installed fragment consumer when only fragmentProviders makes a plugin a config provider', async () => {
    const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
    await setTargets({ scope: 'user', cwd, env }, ['codex']);
    const root = path.join(cwd, 'fragment-catalog');
    await fs.outputFile(path.join(root, 'plugins/provider/scripts/render.mjs'), 'export {};\n');
    await createDependencyCatalogSnapshotFixture(root, [
      { name: 'provider', configureManifest(manifest) {
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'old' } } };
        manifest.fragmentProviders = { shared: { providerConfigKeys: ['mode'] } };
        manifest.scripts = { fragments: { render: { runner: 'node', path: './scripts/render.mjs' } } };
      } },
      { name: 'consumer', dependencies: ['provider'], configureManifest(manifest) {
        manifest.fragments = { slot: { plugin: 'provider', provider: 'shared' } };
      } },
    ]);
    const { digest } = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: root }] },
      expectedDigest: digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const consumer = { pluginId: 'team/consumer', agent: 'codex', scope: 'user',
      delivery: { kind: 'native', platform: 'codex' }, execution: 'not-run', observation: 'verified',
      content: 'satisfied', blockers: [], requiredBy: ['team/consumer'] } as const;
    mocks.readRecoveryStatus.mockResolvedValue({ schemaVersion: 1, kind: 'aw-recovery-status', scope: 'user', ok: true,
      intent: { state: 'valid' }, selection: { agents: ['codex'], origin: 'preference', preferences: 'valid' },
      inventory: [{ pluginId: consumer.pluginId, source: 'team', sourceState: 'ready', blockers: [], targetResults: [consumer] }],
      observedTargets: [consumer], existingTargets: [{ pluginId: consumer.pluginId, agent: consumer.agent, scope: consumer.scope }],
      extraObserved: [], coverage: { native: true, portable: true, scopes: ['user'] },
      counts: { blocked: 0, pending: 0, ready: 1, unconfirmed: 0 }, allSatisfied: true, inSync: true, errors: [] });
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({ cwd, env, interactive: false }));
    const controller = new TuiController(dependencies);
    try {
      const review = await controller.buildOperationReview({
        kind: 'configSave', pluginId: 'team/provider', scope: 'user', apply: false,
        updates: { mode: 'new' }, changes: [{ key: 'mode', title: 'Mode', before: 'old', after: 'new' }],
      });
      expect(review.configImpact).toEqual({ state: 'known', affectedTargetCount: 1 });
      expect(review.changes).toContainEqual(expect.objectContaining({
        kind: 'warning', group: 'configImpact', title: 'Codex 由平台共用的内容待同步',
      }));
    } finally {
      controller.dispose();
    }
  });

  it('prepares one redacted review and preserves a successful Codex profile when Claude fails', async () => {
    const { dependencies } = await setupBackend();
    const intent = batchIntent();
    const evidence = await dependencies.prepareReviewEvidence!(
      intent,
      new AbortController().signal,
      () => undefined,
    );
    expect(evidence.configBatch?.groups.map((group) => group.platform)).toEqual(['codex', 'claude']);
    const review = buildOperationReviewProjection({ intent, evidence });
    expect(review.changes).toContainEqual(expect.objectContaining({
      title: 'Codex 平台配置 · Rules',
      description: expect.stringContaining('level: balanced → strict'),
    }));
    expect(JSON.stringify(review)).not.toContain('codex-secret');

    mocks.applyPluginConfigWrite
      .mockResolvedValueOnce({
        configWrite: 'succeeded', overallState: 'succeeded',
        apply: { state: 'succeeded', targetResults: [] },
        otherProjectsMayRequireSync: false,
      })
      .mockRejectedValueOnce(Object.assign(new Error('write failed'), {
        code: 'configWriteFailed', configWrite: 'failed',
      }));
    await expect(dependencies.executeIntent(intent, evidence)).resolves.toEqual({
      status: 'partial',
      groups: [
        expect.objectContaining({
          scope: 'user', platform: 'codex', status: 'succeeded', configSaved: true, applyStatus: 'succeeded',
        }),
        expect.objectContaining({
          scope: 'user', platform: 'claude', status: 'failed', configSaved: false, errorCode: 'configWriteFailed',
        }),
      ],
    });
    expect(mocks.applyPluginConfigWrite.mock.calls.map(([options]) => [options.scope, options.platform, options.context]))
      .toEqual([['user', 'codex', 'project'], ['user', 'claude', 'project']]);
  });

  it('blocks stale target evidence before the first config write', async () => {
    const { dependencies, makeStatus } = await setupBackend();
    const intent = batchIntent(false);
    const evidence = await dependencies.prepareReviewEvidence!(
      intent,
      new AbortController().signal,
      () => undefined,
    );
    mocks.readRecoveryStatus.mockResolvedValue(makeStatus(['user']));

    await expect(dependencies.executeIntent(intent, evidence)).rejects.toMatchObject({
      code: 'operationReviewStale',
    });
    expect(mocks.applyPluginConfigWrite).not.toHaveBeenCalled();
  });

  it('marks apply failure as saved and retries only runtime writes for that profile', async () => {
    const { dependencies } = await setupBackend();
    const intent = batchIntent();
    const evidence = await dependencies.prepareReviewEvidence!(
      intent,
      new AbortController().signal,
      () => undefined,
    );
    mocks.applyPluginConfigWrite
      .mockResolvedValueOnce({
        configWrite: 'succeeded', overallState: 'partial',
        apply: {
          state: 'partial',
          targetResults: [{ errorCode: 'runtimeApplyFailed' }],
        },
        otherProjectsMayRequireSync: false,
      })
      .mockResolvedValueOnce({
        configWrite: 'succeeded', overallState: 'succeeded',
        apply: { state: 'succeeded', targetResults: [] },
        otherProjectsMayRequireSync: false,
      });
    const result = await dependencies.executeIntent(intent, evidence);
    expect(result).toMatchObject({
      status: 'partial',
      groups: [{
        scope: 'user', platform: 'codex', status: 'failed', configSaved: true,
        applyStatus: 'failed', errorCode: 'runtimeApplyFailed',
      }, {
        scope: 'user', platform: 'claude', status: 'succeeded', configSaved: true,
      }],
    });

    const retryIntent: Extract<OperationIntent, { kind: 'configSave' }> = {
      kind: 'configSave', pluginId: 'team/demo', scope: 'user', platform: 'codex', context: 'project',
      apply: true, retryApply: true, updates: {}, removeKeys: [],
    };
    const retryEvidence = await dependencies.prepareReviewEvidence!(
      retryIntent,
      new AbortController().signal,
      () => undefined,
    );
    await dependencies.executeIntent(retryIntent, retryEvidence);
    expect(mocks.applyPluginConfig).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      scope: 'user', platform: 'codex', context: 'project',
    }));
    expect(mocks.applyPluginConfigWrite).toHaveBeenCalledTimes(2);
  });

  it('keeps the saved Codex profile and refuses to overwrite a Claude profile changed after it', async () => {
    const { dependencies, isolation } = await setupBackend();
    const intent = batchIntent(false);
    const evidence = await dependencies.prepareReviewEvidence!(
      intent,
      new AbortController().signal,
      () => undefined,
    );
    mocks.applyPluginConfigWrite.mockImplementationOnce(async (options: {
      plugin: PluginMeta;
      pluginName: string;
      scope: 'user';
    }) => {
      const identity = {
        sourceId: options.plugin.sourceId,
        sourceIdentity: options.plugin.sourceIdentity,
        logicalIdentity: options.plugin.catalogLogicalIdentity,
        pluginName: options.pluginName,
        cwd: isolation.layout.fixtureCwd,
        env: isolation.env,
      };
      await writePluginConfigStore({
        ...identity,
        scope: 'user', platform: 'codex',
        values: { rules: { level: 'strict', token: 'codex-secret' } },
      });
      await writePluginConfigStore({
        ...identity,
        scope: 'user', platform: 'claude',
        values: { mode: 'external-change' },
      });
      return {
        configWrite: 'succeeded' as const,
        overallState: 'succeeded' as const,
        apply: { state: 'skipped' as const, reason: 'notRequested', targetResults: [] },
        otherProjectsMayRequireSync: false,
      };
    });

    await expect(dependencies.executeIntent(intent, evidence)).resolves.toMatchObject({
      status: 'partial',
      groups: [{
        scope: 'user', platform: 'codex', status: 'succeeded', configSaved: true,
      }, {
        scope: 'user', platform: 'claude', status: 'failed', configSaved: false,
        errorCode: 'operationReviewStale',
      }],
    });
    expect(mocks.applyPluginConfigWrite).toHaveBeenCalledOnce();
    const source = evidence.source!;
    const identity = {
      sourceId: source.sourceId,
      sourceIdentity: source.sourceIdentity,
      ...('logicalIdentity' in source ? { logicalIdentity: source.logicalIdentity } : {}),
      pluginName: 'demo',
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
    };
    const codex = await readPluginConfigStore({
      ...identity, scope: 'user', platform: 'codex',
    });
    const claude = await readPluginConfigStore({
      ...identity, scope: 'user', platform: 'claude',
    });
    expect(codex.values).toEqual({ rules: { level: 'strict', token: 'codex-secret' } });
    expect(claude.values).toEqual({ mode: 'external-change' });
  });

  // Test Value Gate: TUI configSave and configSaveBatch must forward generic targets and
  // platform-scoped command packages to applyPluginConfigWrite instead of dropping them.
  it('forwards generic targets and generic command packages during TUI configSave and configSaveBatch', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    await fs.ensureDir(path.join(cwd, '.git'));
    await setTargets({ scope: 'user', cwd, env }, ['codex', 'generic']);
    const sourceRoot = path.join(cwd, 'generic-tui-config-source');
    const pluginRoot = path.join(sourceRoot, 'plugins', 'demo');
    await fs.outputFile(path.join(pluginRoot, 'tools', 'main.mjs'), 'export {};\n');
    await fs.outputFile(path.join(pluginRoot, 'scripts', 'render.mjs'), `
console.log(JSON.stringify({ version: 3, components: [{
  id: 'demo', kind: 'skill', name: 'demo',
  content: { files: {
    'SKILL.md': { text: '---\\nname: demo\\ndescription: Demo.\\n---\\nBody.\\n' },
    'README.md': { text: '# Demo\\n' },
  } },
}], omitted: [], unmet: [] }));
`);
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'demo\n', (manifest) => {
      manifest.platforms = ['codex', 'generic'];
      manifest.skills = undefined;
      manifest.requires = { aw: { capabilities: ['aw.managed-commands.v3', 'aw.managed-commands-generic.v1'] } };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
      manifest.artifacts = { configKeys: ['mode'], scopes: ['user'] };
      manifest.config = {
        schemaVersion: 5,
        fields: {
          mode: { type: 'string', title: 'Mode', default: 'fast' },
          retention: { type: 'number', title: 'Retention', default: 12 },
        },
      };
      manifest.command = normalizePluginCommand({
        sourceDir: './tools',
        mode: 'static',
        runtimeConfig: { scope: 'platform', keys: ['mode', 'retention'] },
        routes: { fallback: { runner: 'node', entry: 'main.mjs' } },
      }, manifest);
    });
    const initial = await readCatalogSourcesConfigSnapshot(env);
    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: initial.digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const producer = { sourceId: 'team', sourceIdentity: await calculateCatalogSourceIdentity(source), pluginName: 'demo' };
    const packageId = getCommandPackageId(producer);
    const cmdSrc = path.join(cwd, 'cmd-src');
    await fs.outputFile(path.join(cmdSrc, 'main.mjs'), 'export {};\n');
    await fs.ensureDir(path.join(cmdSrc, '.aw'));
    await fs.copyFile(new URL('../../authoring/assets/command-runtime-config.mjs', import.meta.url), path.join(cmdSrc, '.aw', 'command-runtime-config.mjs'));
    const sourceContentDigest = `sha256:${'a'.repeat(64)}`;
    for (const platform of ['codex', 'generic'] as const) {
      await fs.outputJson(path.join(cmdSrc, '.aw', 'runtime-config', `${platform}.json`), {
        schemaVersion: 1, kind: 'aw-command-runtime-config', scope: 'platform', producer,
        pluginVersion: '1.0.0', sourceContentDigest, platform,
        allowedKeys: ['mode', 'retention'], effectiveValues: { mode: 'fast', retention: 12 },
      });
    }
    await syncManagedCommandPackage({
      producer,
      sourceDirectory: cmdSrc,
      env,
      record: {
        schemaVersion: 3, pluginKind: 'host', producer, pluginVersion: '1.0.0', sourceContentDigest,
        runtimeConfigScope: 'platform', runtimeConfigKeys: ['mode', 'retention'],
        runtimeConfigPlatforms: ['codex', 'generic'],
        routes: normalizeCommandRoutes({ fallback: { runner: 'node', entry: 'main.mjs' } }),
      },
    });
    const genericTarget = {
      pluginId: 'team/demo', agent: 'generic' as const, scope: 'user' as const,
      delivery: { kind: 'agent-skills' as const, platform: 'generic' as const },
      execution: 'not-run' as const, observation: 'verified' as const,
      content: 'satisfied' as const, blockers: [], requiredBy: ['team/demo'],
    };
    const codexTarget = {
      pluginId: 'team/demo', agent: 'codex' as const, scope: 'user' as const,
      delivery: { kind: 'native' as const, platform: 'codex' as const },
      execution: 'not-run' as const, observation: 'verified' as const,
      content: 'satisfied' as const, blockers: [], requiredBy: ['team/demo'],
    };
    const status: RecoveryStatus = {
      schemaVersion: 1, kind: 'aw-recovery-status', scope: 'user', ok: true,
      intent: { state: 'valid' }, selection: { agents: ['codex', 'generic'], origin: 'preference', preferences: 'valid' },
      inventory: [{ pluginId: 'team/demo', source: 'team', sourceState: 'ready', blockers: [], targetResults: [codexTarget, genericTarget] }],
      observedTargets: [codexTarget, genericTarget],
      existingTargets: [
        { pluginId: 'team/demo', agent: 'codex', scope: 'user' },
        { pluginId: 'team/demo', agent: 'generic', scope: 'user' },
      ],
      extraObserved: [], coverage: { native: true, portable: true, scopes: ['user'], projectRoot: cwd },
      counts: { blocked: 0, pending: 0, ready: 2, unconfirmed: 0 }, allSatisfied: true, inSync: true, errors: [],
    };
    const { readRecoveryStatus } = await vi.importActual<typeof import('../../src/lifecycle/world-observer.js')>(
      '../../src/lifecycle/world-observer.js',
    );
    mocks.readRecoveryStatus.mockImplementation((options: Parameters<typeof readRecoveryStatus>[0],
      snapshot: Parameters<typeof readRecoveryStatus>[1]) =>
      snapshot && 'existingOnly' in options && options.existingOnly === true
        ? readRecoveryStatus(options, snapshot) : Promise.resolve(status));
    const dependencies = createTuiControllerDependencies(createCliExecutionContext({ cwd, env, interactive: false }));
    await dependencies.loadStatus(new AbortController().signal);

    const singleIntent: Extract<OperationIntent, { kind: 'configSave' }> = {
      kind: 'configSave', pluginId: 'team/demo', scope: 'user', platform: 'generic', context: 'user',
      apply: true, updates: { mode: 'safe' },
      changes: [{ key: 'mode', title: 'Mode', before: 'fast', after: 'safe' }],
    };
    const singleEvidence = await dependencies.prepareReviewEvidence!(singleIntent, new AbortController().signal, () => undefined);
    expect(singleEvidence.config?.commandPackages?.map((pkg) => pkg.packageId)).toEqual([packageId]);
    await dependencies.executeIntent(singleIntent, singleEvidence);
    expect(mocks.applyPluginConfigWrite).toHaveBeenCalledWith(expect.objectContaining({
      platform: 'generic',
      applyGenericTargets: [{ pluginId: 'team/demo', pluginName: 'demo', scope: 'user' }],
      applyCommandPackages: [packageId],
    }));

    mocks.applyPluginConfigWrite.mockClear();
    const multiIntent: Extract<OperationIntent, { kind: 'configSaveBatch' }> = {
      kind: 'configSaveBatch', pluginId: 'team/demo', apply: true, context: 'user',
      groups: [
        {
          scope: 'user', platform: 'generic', updates: { retention: 24 },
          changes: [{ key: 'retention', title: 'Retention', before: '12', after: '24' }],
        },
        {
          scope: 'user', updates: { mode: 'balanced' },
          changes: [{ key: 'mode', title: 'Mode', before: 'fast', after: 'balanced' }],
        },
      ],
    };
    const multiEvidence = await dependencies.prepareReviewEvidence!(multiIntent, new AbortController().signal, () => undefined);
    await dependencies.executeIntent(multiIntent, multiEvidence);
    expect(mocks.applyPluginConfigWrite).toHaveBeenNthCalledWith(1, expect.objectContaining({
      platform: 'generic',
      applyCommandPackages: [packageId],
    }));
    expect(mocks.applyPluginConfigWrite).toHaveBeenNthCalledWith(2, expect.objectContaining({
      platform: undefined,
      applyTargets: [{ pluginName: 'demo', platform: 'codex', scope: 'user' }],
      applyGenericTargets: [{ pluginId: 'team/demo', pluginName: 'demo', scope: 'user' }],
      applyCommandPackages: [packageId],
    }));
  });
});
