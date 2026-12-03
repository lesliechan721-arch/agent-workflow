import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { resolvePreferencesPath, setExclusions, setTargets } from '../../src/intent/deployment-preferences.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { resolveCatalogGenerationStatePath } from '../../src/utils/catalog-generation-state.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import type { CommandResult } from '../../src/output/public-result.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { rewriteActiveCatalogCapabilities } from '../helpers/catalog-source-fixture.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function prepareStatusSource(
  plugins: Parameters<typeof createNativeDependencyCatalog>[1] = [{ name: 'demo' }, { name: 'support' }],
) {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  const source = path.join(cwd, 'status-source');
  await createNativeDependencyCatalog(source, plugins);
  const config = await readCatalogSourcesConfigSnapshot(isolation.env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [
    { id: 'team', type: 'path', primary: true, path: source },
  ] }, expectedDigest: config.digest, env: isolation.env });
  return { isolation, cwd, source };
}

async function installInitialPackage(plugins?: Parameters<typeof createNativeDependencyCatalog>[1]) {
  const { isolation, cwd, source } = await prepareStatusSource(plugins);
  const activate = () => syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env: isolation.env, impactConfirmed: true });
  await activate();
  const runtime = await createCodexNativeTestRuntime(isolation);
  const location = { cwd, env: isolation.env, scope: 'user' as const };
  await setTargets(location, ['codex']);
  const cli = { ...location, nativeCliRunner: runtime.nativeCliRunner };
  const installed = await runCliEntry(['plugin', 'install', 'team/demo', '--scope', 'user', '--yes', '--json'], cli);
  expect(installed.exitCode, installed.stdout).toBe(0);
  const query = (pluginId = 'team/demo') => runCliEntry(['plugin', 'status', pluginId, '--context', 'user', '--json'], cli);
  const queryAll = () => runCliEntry(['plugin', 'status', '--context', 'user', '--json'], cli);
  return { source, activate, location, query, queryAll };
}

const installedPackage = {
  package: 'present', ownership: 'aw', integrity: 'intact', installedVersion: '1.0.0',
  installedComponents: [expect.objectContaining({ id: 'skill:demo-skill', presence: 'present' })],
};

describe('plugin.status v3 public evidence', () => {
  // Test Value Gate: only a configured source can be activated, even when an installed plugin still needs that source.
  it.each([false, true])('routes missing Active and missing configuration differently (installed=%s)', async (installed) => {
    let env: NodeJS.ProcessEnv;
    let query: (pluginId?: string) => ReturnType<typeof runCliEntry>;
    if (installed) {
      const state = await installInitialPackage();
      env = state.location.env;
      query = state.query;
      await fs.remove(resolveCatalogGenerationStatePath(env));
    } else {
      const { isolation, cwd } = await prepareStatusSource();
      env = isolation.env;
      await setTargets({ cwd, env, scope: 'user' }, ['codex']);
      query = (pluginId = 'team/demo') => runCliEntry(['plugin', 'status', pluginId, '--context', 'user', '--json'], { cwd, env });
    }
    const blocked = await query();
    expect(blocked.exitCode, blocked.stdout).toBe(3);
    expect.soft(blocked.parseJsonStdout()).toMatchObject({
      schemaVersion: 2, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'sourceActiveUnavailable' })]),
      nextActions: [{ kind: 'command', argv: ['aw', 'source', 'sync', 'team'], requiresConfirmation: true }],
    });
    if (!installed) {
      const bare = await query('demo');
      expect(bare.exitCode, bare.stdout).toBe(3);
      expect.soft(bare.parseJsonStdout()).toMatchObject({
        diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'sourceActiveUnavailable', subject: { sourceId: 'team' } })]),
        nextActions: [{ kind: 'command', argv: ['aw', 'source', 'sync', 'team'], requiresConfirmation: true }],
      });
    }

    const missing = await query('unconfigured/demo');
    expect(missing.exitCode, missing.stdout).toBe(3);
    expect.soft(missing.parseJsonStdout()).toMatchObject({
      schemaVersion: 2, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'sourceMissing' })]),
      nextActions: [{ kind: 'manual', message: expect.stringContaining('unconfigured') }],
    });
    const activation = blocked.parseJsonStdout<CommandResult>().nextActions[0];
    if (activation?.kind === 'command' && activation.argv[1] === 'source') {
      const { layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation();
      const activated = await runCliEntry([...activation.argv.slice(1), '--yes', '--json'], { cwd, env });
      expect(activated.exitCode, activated.stdout).toBe(0);
      const restored = await query();
      expect(restored.exitCode, restored.stdout).toBe(0);
      if (installed) expect(restored.parseJsonStdout()).toMatchObject({
        data: { inventory: [{ targetResults: [{ summary: 'ready' }] }] },
      });
    }
  });

  // Test Value Gate: a newer Active source must not erase verified old native files or count the update as an observation failure.
  it('reports an intact old package and its installed components after only the source advances', async () => {
    const { source, activate, query } = await installInitialPackage();
    await fs.remove(path.join(source, 'plugins', 'demo', 'skills'));
    await createNativeDependencyCatalog(source, [
      { name: 'demo', configureManifest: (manifest) => { manifest.version = '2.0.0'; } },
      { name: 'support' },
    ]);
    await activate();

    const result = await query();
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.parseJsonStdout()).toMatchObject({
      schemaVersion: 2, data: {
        schemaVersion: 3, allSatisfied: false, inSync: false,
        targetCounts: { unit: 'target', updateAvailable: 1, blocked: 0, unconfirmed: 0 },
        rootCounts: { unit: 'root', updateAvailable: 1, blocked: 0, unconfirmed: 0 },
        inventory: [{ pluginId: 'team/demo', targetResults: [{
          summary: 'update-available', own: {
            expectedVersion: '2.0.0', alignment: { inputMatch: 'outdated', outputHealth: 'intact' },
            deployments: [installedPackage],
          },
        }] }],
      },
    });
  });

  // Test Value Gate: a new excluded dependency blocks the consumer without rewriting existing physical evidence as unknown.
  it('retains a blocked root package and exposes the unbound dependency edge', async () => {
    const { source, activate, location, query } = await installInitialPackage();
    await setExclusions(location, [{ plugin: 'team/support', target: 'codex' }], async () => {});
    await createNativeDependencyCatalog(source, [{ name: 'demo', dependencies: ['support'] }, { name: 'support' }]);
    await activate();

    const result = await query();
    expect(result.exitCode, result.stdout).toBe(3);
    expect(result.parseJsonStdout()).toMatchObject({
      schemaVersion: 2, data: {
        schemaVersion: 3, allSatisfied: false, inSync: false,
        targetCounts: { unit: 'target', blocked: 1, unconfirmed: 0 },
        rootCounts: { unit: 'root', blocked: 1, unconfirmed: 0 },
        inventory: [{ pluginId: 'team/demo', targetResults: [{
          summary: 'blocked',
          dependencies: [{ kind: 'unbound', pluginId: 'team/support', viaPath: ['team/demo', 'team/support'], reasonCode: 'dependencyExcluded' }],
          own: { deployments: [installedPackage] },
        }] }],
      },
    });
  });

  // Test Value Gate: capability refusal is a requirement block and must preserve installed evidence and the source repair route.
  it('keeps installed evidence while refusing an Active Catalog requiring the retired recovery capability', async () => {
    const { query, location } = await installInitialPackage();
    await rewriteActiveCatalogCapabilities({ sourceId: 'team', env: location.env,
      requiredCapabilities: ['aw.catalog-snapshot.v7', 'aw.plugin-recovery.v2'] });
    const result = await query();
    expect(result.exitCode, result.stdout).toBe(3);
    expect(result.parseJsonStdout()).toMatchObject({
      schemaVersion: 2, status: 'blocked',
      data: { schemaVersion: 3, inventory: [{ pluginId: 'team/demo', targetResults: [{
        summary: 'blocked', blockerCodes: ['awCapabilityUnsupported'], own: { deployments: [installedPackage] },
      }] }] },
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'awCapabilityUnsupported',
        subject: expect.objectContaining({ sourceId: 'team' }) })]),
      nextActions: expect.arrayContaining([expect.objectContaining({ kind: 'command', argv: ['aw', 'source', 'sync', 'team'],
        reason: expect.any(String), requiresConfirmation: true })]),
    });
  });

  // Test Value Gate: a selected provider reached through both branches has one row with both contributions.
  it('reports every path to an explicitly selected dependency without adding a declaration or duplicating the provider', async () => {
    const { query } = await installInitialPackage([
      { name: 'demo', dependencies: ['left', 'right'] },
      { name: 'left', dependencies: ['support'] },
      { name: 'right', dependencies: ['support'] },
      { name: 'support' },
    ]);
    const result = await query('team/support');
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.parseJsonStdout()).toMatchObject({ data: {
      schemaVersion: 3, requirements: { declarations: [{ scope: 'user', roots: ['team/demo'] }] },
      coverage: { requestComplete: true },
      inventory: [{ pluginId: 'team/support', targetResults: [{
        summary: 'ready', requirementScope: 'user', own: { pluginId: 'team/support', physicalScope: 'user',
          deployments: [{ package: 'present', installedVersion: '1.0.0' }] },
        contributions: [
          { root: 'team/demo', scope: 'user', path: ['team/demo', 'team/left', 'team/support'] },
          { root: 'team/demo', scope: 'user', path: ['team/demo', 'team/right', 'team/support'] },
        ],
      }] }],
    } });
  });

  // Test Value Gate: a damaged preference file cannot establish which targets should be observed.
  it('reports incomplete status and the policy failure when deployment preferences are invalid', async () => {
    const { location, queryAll } = await installInitialPackage();
    await setTargets(location, []);
    const noTargets = await queryAll();
    expect(noTargets.exitCode, noTargets.stdout).toBe(3);
    expect(noTargets.parseJsonStdout()).toMatchObject({ data: {
      targetPolicy: { state: 'valid', targets: [] },
      inventory: [{ pluginId: 'team/demo', blockerCodes: ['localTargetsRequired'] }],
    } });

    await fs.writeFile(await resolvePreferencesPath(location), '{');
    const corrupt = await queryAll();
    expect(corrupt.exitCode, corrupt.stdout).toBe(3);
    expect(corrupt.parseJsonStdout()).toMatchObject({ data: {
      targetPolicy: { state: 'invalid', targets: null }, allSatisfied: null,
      coverage: { requestComplete: false },
      inventory: [{ pluginId: 'team/demo', blockerCodes: ['deploymentPreferencesInvalid'] }],
    }, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'deploymentPreferencesInvalid' })]) });
  });

  // Test Value Gate: filtering to the only declaration still covers every applicable requirement.
  it('keeps satisfaction known when the exact selection includes an unsupported target', async () => {
    const { location, query, queryAll } = await installInitialPackage();
    await setTargets(location, ['codex', 'opencode']);
    const full = await queryAll();
    expect(full.exitCode, full.stdout).toBe(0);
    expect(full.parseJsonStdout()).toMatchObject({ data: { allSatisfied: true, inSync: true } });

    const exact = await query();
    expect(exact.exitCode, exact.stdout).toBe(0);
    expect(exact.parseJsonStdout()).toMatchObject({ data: {
      allSatisfied: true, inSync: null, coverage: { requestComplete: true },
      inventory: [{ pluginId: 'team/demo', targetResults: expect.arrayContaining([
        expect.objectContaining({ target: 'codex', summary: 'ready' }),
        expect.objectContaining({ target: 'opencode', requirementState: 'unsupported', summary: 'unsupported' }),
      ]) }],
    } });
  });

});
