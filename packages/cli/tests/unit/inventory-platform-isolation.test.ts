import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import {
  inventoryCatalogSourceReferences,
  type InventoryPlatformScope,
} from '../../src/utils/catalog-source-references.js';
import { createInstallAdmission } from '../../src/recovery/install-concurrency.js';
import {
  inventoryReadResources,
  runWithInventoryReadAdmission,
} from '../../src/commands/rebuild-command.js';
import { assertNoHostOutputs } from '../../src/lifecycle/command-plugins.js';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { inventoryRecoveryDiagnostic } from '../../src/utils/inventory-recovery-diagnostic.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { commitPermissionOwnership, readPermissionSidecar } from '../../src/platforms/permission-sidecar.js';
import { createSharedOwnerToken } from '../../src/utils/ownership.js';
import { setTestPathFenceHookForTests } from '../../src/utils/test-path-fence.js';
import { writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

describe('inventory platform isolation and fail-safe config root handling', () => {
  it('skips project hosts in User and only identifies writable activation files in Project', async () => {
    const { layout, env } = getCurrentSourceTestIsolation();
    const cwd = await fs.realpath(layout.fixtureCwd);
    await fs.ensureDir(path.join(cwd, '.git'));
    const codex = path.join(cwd, '.codex/config.toml');
    const claude = path.join(cwd, '.claude/settings.local.json');
    const team = path.join(cwd, '.claude/settings.json');
    const copilot = path.join(cwd, '.github/copilot/settings.local.json');
    await fs.outputFile(codex, '\naw[plugins."private-value"]\n');
    await fs.outputJson(claude, { enabledPlugins: { other: 1 } });
    await fs.outputFile(team, '{private-value');
    await fs.outputFile(copilot, Buffer.from([123, 34, 255, 34, 58, 49, 125]));
    const scan = (scope: 'user' | 'project') => inventoryCatalogSourceReferences({ cwd, env, scope, platforms: 'all' });
    expect((await scan('user')).errors).toEqual([]);
    const diagnostics = (await scan('project')).errors.map(inventoryRecoveryDiagnostic);
    const corrupt = diagnostics.filter(({ code }) => code === 'hostConfigInvalid');
    expect(corrupt).toHaveLength(3);
    expect(corrupt).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: { target: 'codex', scope: 'project' },
        detail: { reasonCode: 'hostConfigSyntaxInvalid', path: codex, format: 'toml', line: 2, column: 3 } }),
      expect.objectContaining({ subject: { target: 'claude', scope: 'project' },
        detail: { reasonCode: 'hostConfigSchemaInvalid', path: claude, format: 'json' } }),
      expect.objectContaining({ subject: { target: 'copilot', scope: 'project' },
        detail: { reasonCode: 'hostConfigEncodingInvalid', path: copilot, format: 'json' } }),
    ]));
    expect(diagnostics.filter(({ code }) => code !== 'hostConfigInvalid').map(({ detail }) => detail?.path))
      .toEqual([team]);
    expect(JSON.stringify(diagnostics)).not.toContain('private-value');
  });

  // Test Value Gate: an invalid host config env var on one platform must never crash full
  // state inventory or hide healthy platforms; it must surface once as a platform-scoped error
  // with zero duplicate permissionOwnershipRead errors.
  it('converts invalid per-platform config root env vars into exact deduplicated platform-scoped errors while preserving healthy platforms', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const baseEnv = isolation.env;

    await writePluginConfigStore({
      cwd,
      env: baseEnv,
      scope: 'user',
      sourceId: 'team',
      sourceIdentity: `sha256:${'a'.repeat(64)}`,
      pluginName: 'demo',
      platform: 'generic',
      values: { enabled: true },
    });

    const brokenEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      GROK_HOME: 'rel-grok',
      COPILOT_HOME: 'rel-copilot',
      XDG_CONFIG_HOME: 'rel-xdg',
      CODEX_HOME: 'rel-codex',
      CLAUDE_CONFIG_DIR: 'rel-claude',
      PI_CODING_AGENT_DIR: 'file:///path/%ZZ',
    };
    delete brokenEnv.OPENCODE_CONFIG_DIR;

    const platforms: InventoryPlatformScope = 'all';
    const inventory = await inventoryCatalogSourceReferences({
      cwd,
      env: brokenEnv,
      scope: 'project',
      platforms,
    });

    // Healthy state outside the broken platforms is still collected.
    expect(inventory.references).toContainEqual(expect.objectContaining({
      kind: 'namespacedConfig',
      sourceId: 'team',
      pluginName: 'demo',
    }));

    // Assert the full error set (no duplicate permissionOwnershipRead errors for Grok/OpenCode).
    expect(inventory.errors.map((error) => ({
      kind: error.kind,
      relevance: error.relevance,
    })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'claude' } },
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'codex' } },
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'copilot' } },
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'grok' } },
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'opencode' } },
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'pi' } },
    ]);

    // Also verify NUL in absolute CODEX_HOME and malformed percent-encoding file:///%FF for Pi.
    const nulInventory = await inventoryCatalogSourceReferences({
      cwd,
      env: { ...baseEnv, CODEX_HOME: '/tmp/codex\0bad', PI_CODING_AGENT_DIR: 'file:///%FF' },
      scope: 'project',
      platforms: ['codex', 'pi'],
    });
    expect(nulInventory.errors.map((error) => ({
      kind: error.kind,
      relevance: error.relevance,
    })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'codex' } },
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'pi' } },
    ]);

    // Narrowing platforms to a healthy subset avoids touching broken unselected platforms completely.
    const narrowed = await inventoryCatalogSourceReferences({
      cwd,
      env: brokenEnv,
      scope: 'project',
      platforms: ['antigravity'],
    });
    expect(narrowed.errors).toEqual([]);
  });

  // Test Value Gate: global HOME/USERPROFILE misconfiguration must still fail fast rather than being swallowed.
  it('still throws when global home environment variables are relative', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const badHomeEnv: NodeJS.ProcessEnv = {
      ...isolation.env,
      HOME: 'rel-home',
      USERPROFILE: 'rel-home',
    };
    const platforms: InventoryPlatformScope = ['antigravity'];
    await expect(inventoryCatalogSourceReferences({
      cwd,
      env: badHomeEnv,
      scope: 'user',
      platforms,
    })).rejects.toThrow(/scopeEnvironmentAmbiguous/u);
  });

  // Test Value Gate: recording a platformConfigRootInvalid error for one selected platform must not
  // touch unselected platform roots or swallow test-path-fence errors.
  it('does not touch unselected platform homes or swallow test path fence errors when recording platformConfigRootInvalid', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const fenceError = new Error('testPathFenceTriggered: codex');
    let codexFenceHits = 0;

    setTestPathFenceHookForTests((check) => {
      if (check.source.includes('CODEX_HOME')) {
        codexFenceHits += 1;
        throw fenceError;
      }
    });
    try {
      const grokOnly = await inventoryCatalogSourceReferences({
        cwd,
        env: { ...isolation.env, GROK_HOME: 'rel-grok' },
        scope: 'project',
        platforms: ['grok'],
      });
      expect(codexFenceHits).toBe(0);
      expect(grokOnly.errors).toHaveLength(1);
      expect(grokOnly.errors[0]).toMatchObject({
        kind: 'platformConfigRootInvalid',
        relevance: { global: false, platform: 'grok' },
      });

      // Ordinary read failure on a selected platform (e.g. corrupt Copilot settings.json)
      // must attribute directly to that platform without touching unselected CODEX_HOME.
      const copilotSettings = path.join(resolvePlatformConfigRoot('copilot', { cwd, env: isolation.env }), 'settings.json');
      await fs.outputFile(copilotSettings, '{broken');
      const copilotOnly = await inventoryCatalogSourceReferences({
        cwd,
        env: isolation.env,
        scope: 'user',
        platforms: ['copilot'],
      });
      expect(codexFenceHits).toBe(0);
      expect(copilotOnly.errors).toEqual([expect.objectContaining({
        kind: 'nativeStateRead',
        relevance: { global: false, platform: 'copilot', scope: 'user' },
      })]);

      // When codex IS selected, the fence error must propagate instead of being swallowed.
      await expect(inventoryCatalogSourceReferences({
        cwd,
        env: isolation.env,
        scope: 'project',
        platforms: ['codex'],
      })).rejects.toThrow('testPathFenceTriggered: codex');
      expect(codexFenceHits).toBeGreaterThan(0);
    } finally {
      setTestPathFenceHookForTests(null);
    }
  });

  // Test Value Gate: admission preflight must validate platforms even without an admission instance,
  // respect narrowed platform scope, and skip broken host roots (including malformed Pi file:// URLs).
  it('validates platforms fail-closed and scopes inventoryReadResources/runWithInventoryReadAdmission without crashing on broken roots', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const brokenEnv: NodeJS.ProcessEnv = {
      ...isolation.env,
      GROK_HOME: 'rel-grok',
      COPILOT_HOME: 'rel-copilot',
      XDG_CONFIG_HOME: 'rel-xdg',
      CLAUDE_CONFIG_DIR: 'rel-claude',
      PI_CODING_AGENT_DIR: 'file:///path/%ZZ',
    };
    delete brokenEnv.OPENCODE_CONFIG_DIR;

    const codexOnly = inventoryReadResources(cwd, brokenEnv, {
      platforms: ['codex'],
      includeGenericUser: false,
    });
    const codexValues = codexOnly.flatMap((resource) => resource.kind === 'path' ? [resource.value] : []);
    expect(codexValues).toContain(path.resolve(isolation.env.AW_CODEX_HOME!));
    expect(codexValues.some((value) => value.includes('antigravity-cli'))).toBe(false);

    const allResources = inventoryReadResources(cwd, brokenEnv, {
      platforms: 'all',
      includeGenericUser: false,
    });
    const allValues = allResources.flatMap((resource) => resource.kind === 'path' ? [resource.value] : []);
    expect(allValues).toContain(path.resolve(isolation.env.AW_HOME!));
    expect(allValues).toContain(path.resolve(isolation.env.AW_CODEX_HOME!));

    const admission = createInstallAdmission({ limit: 2 });
    const result = await runWithInventoryReadAdmission(
      admission,
      { cwd, env: brokenEnv, platforms: ['codex'] },
      () => inventoryCatalogSourceReferences({ cwd, env: brokenEnv, scope: 'project', platforms: ['codex'] }),
    );
    expect(result.errors).toEqual([]);

    // Runtime fail-closed guard: omitting or passing invalid platforms throws even when admission is undefined.
    let readCalled = false;
    const markRead = async () => {
      readCalled = true;
      return 'ran';
    };
    for (const invalidPlatforms of [undefined, null, 'codex']) {
      expect(() => runWithInventoryReadAdmission(
        undefined,
        { cwd, env: brokenEnv, platforms: invalidPlatforms as never },
        markRead,
      )).toThrow(/inventoryPlatformsRequired/u);
    }
    expect(readCalled).toBe(false);
    await expect(
      inventoryCatalogSourceReferences({ cwd, env: brokenEnv, scope: 'project' } as never),
    ).rejects.toThrow(/inventoryPlatformsRequired/u);
    expect(() => inventoryReadResources(cwd, brokenEnv, {} as never)).toThrow(/inventoryPlatformsRequired/u);
  });

  // Test Value Gate: readRecoveryStatus with explicit targets must pass narrowed platform scope to inventory
  // so broken unselected platform env vars do not degrade coverage or fail status.
  it('keeps readRecoveryStatus clean when unselected platforms have invalid config root env vars', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const brokenEnv: NodeJS.ProcessEnv = {
      ...isolation.env,
      GROK_HOME: 'rel-grok',
      COPILOT_HOME: 'rel-copilot',
      XDG_CONFIG_HOME: 'rel-xdg',
      PI_CODING_AGENT_DIR: 'file:///path/%ZZ',
    };
    delete brokenEnv.OPENCODE_CONFIG_DIR;

    const projectStatus = await readRecoveryStatus({
      cwd,
      env: brokenEnv,
      scope: 'project',
      targets: ['generic'],
    });
    expect(projectStatus.ok).toBe(true);
    expect(projectStatus.errors).toEqual([]);
    expect(projectStatus.coverage.requestComplete).toBe(true);

    const jointStatus = await readRecoveryStatus({
      cwd,
      env: brokenEnv,
      scope: 'both',
      targets: ['generic'],
    });
    expect(jointStatus.ok).toBe(true);
    expect(jointStatus.errors).toEqual([]);
    expect(jointStatus.coverage.requestComplete).toBe(true);

    // Full unfiltered status also surfaces per-platform config root errors cleanly (1 per broken platform).
    const fullStatus = await readRecoveryStatus({
      cwd,
      env: brokenEnv,
      scope: 'project',
    });
    expect(fullStatus.errors).toHaveLength(4);
    expect(fullStatus.errors.every((error) => error.code === 'stateInventoryFailed')).toBe(true);
  });

  // Test Value Gate: assertNoHostOutputs must fail closed when a broken host config root prevents
  // verifying that no host outputs exist before a host-to-command plugin kind switch.
  it('fails closed in assertNoHostOutputs when a host platform config root is invalid', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const brokenEnv: NodeJS.ProcessEnv = {
      ...isolation.env,
      GROK_HOME: 'rel-grok',
    };

    await expect(assertNoHostOutputs(['team/demo'], { cwd, env: brokenEnv }))
      .rejects.toThrow(/stateInventoryFailed/u);
  });

  // Test Value Gate: when a valid Grok project permission sidecar already exists, an invalid GROK_HOME
  // must still emit only one platformConfigRootInvalid error (no duplicate permissionOwnershipRead).
  it('avoids duplicate permissionOwnershipRead errors when a valid Grok project permission sidecar exists under invalid GROK_HOME', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    await fs.ensureDir(path.join(cwd, '.git'));
    const projectSettingsPath = path.join(await fs.realpath(cwd), '.grok', 'config.toml');
    const ownerToken = createSharedOwnerToken({
      owner: 'agent-workflows',
      sourceId: 'team',
      sourceIdentity: `sha256:${'a'.repeat(64)}`,
      physicalKey: `sha256:${'b'.repeat(64)}`,
      pluginId: 'team/demo',
      plugin: 'demo',
      artifactKey: 'permissions',
      platform: 'grok',
      scope: 'project',
    });
    const snapshot = await readPermissionSidecar(isolation.env, 'grok', projectSettingsPath);
    await commitPermissionOwnership({
      snapshot,
      host: null,
      document: { permissions: [], writePermissions: () => 'permissions = []\n' },
      owners: { [ownerToken]: [{ name: 'allow-echo', effect: 'allow', tokens: ['echo'] }] },
      manual: [],
      before: [],
      after: [],
      effective: [],
      verifyChain: async () => undefined,
    });

    const brokenEnv: NodeJS.ProcessEnv = { ...isolation.env, GROK_HOME: 'rel-grok' };
    const inventory = await inventoryCatalogSourceReferences({
      cwd,
      env: brokenEnv,
      scope: 'project',
      platforms: ['grok'],
      strictPermissionOwnership: true,
    });
    expect(inventory.errors.map((error) => ({
      kind: error.kind,
      relevance: error.relevance,
    }))).toEqual([
      { kind: 'platformConfigRootInvalid', relevance: { global: false, platform: 'grok' } },
    ]);

    const status = await readRecoveryStatus({
      cwd,
      env: brokenEnv,
      scope: 'project',
      targets: ['grok'],
    });
    expect(status.errors).toHaveLength(1);
    expect(status.errors[0]?.code).toBe('stateInventoryFailed');
  });
});
