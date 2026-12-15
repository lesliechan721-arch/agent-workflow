import path from 'node:path';
import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCommandPackageId, type PlatformName, type PlatformTarget } from '@lesliechan721/aw-plugin-core/manifest';

import {
  canRefreshPlatformScopedCommandConfig,
  inspectManagedCommandConfigApply,
  managedCommandProducerIdentity,
  prepareManagedCommandPackage,
  publishPreparedManagedCommandPackage,
  readManagedCommandSource,
  type ManagedCommandPackageOperation,
} from '../../src/utils/managed-command-materialization.js';
import { validateManagedCommandSourceClosure } from '../../src/utils/managed-command-closure.js';
import { readManagedCommandRuntimeConfigSnapshot } from '../../src/utils/managed-command-snapshots.js';
import { readManagedCommandPackage } from '../../src/utils/managed-command-store.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { writePluginConfigStore } from '../../src/utils/plugin-config.js';
import type { PluginMeta } from '../../src/types.js';
import { createIsolatedTestEnv, type IsolatedTestEnvironment } from '../helpers/test-isolation.js';

describe('platform command config refresh eligibility', () => {
  const command = { platforms: ['codex', 'generic'] satisfies PlatformTarget[], runtimeConfig: { scope: 'platform' as const, keys: ['mode'] } };
  const installed = { runtimeConfigPlatforms: ['codex'] satisfies PlatformTarget[] };
  const unavailable = { runtimeConfigPlatforms: [], availability: 'unavailable' as const };
  const discovery = { allowUnavailable: true };

  it('requires an installed snapshot on a supported, active platform and excludes common config', () => {
    const common = { ...command, runtimeConfig: { scope: 'common' as const, keys: ['mode'] } };
    expect(canRefreshPlatformScopedCommandConfig('codex', command, installed, { activePlatforms: ['codex'] })).toBe(true);
    expect(canRefreshPlatformScopedCommandConfig('codex', common, installed)).toBe(false);
    expect(canRefreshPlatformScopedCommandConfig('generic', command, installed, discovery)).toBe(false);
    expect(canRefreshPlatformScopedCommandConfig('codex', { ...command, platforms: ['generic'] }, installed)).toBe(false);
    expect(canRefreshPlatformScopedCommandConfig('codex', command, installed, { activePlatforms: ['generic'] })).toBe(false);
  });

  it('allows unavailable packages only during opted-in discovery and still checks platform support', () => {
    expect(canRefreshPlatformScopedCommandConfig('codex', command, unavailable)).toBe(false);
    expect(canRefreshPlatformScopedCommandConfig('codex', command, unavailable, discovery)).toBe(true);
    expect(canRefreshPlatformScopedCommandConfig('claude', command, unavailable, discovery)).toBe(false);
    expect(canRefreshPlatformScopedCommandConfig('codex', command, unavailable, { ...discovery, activePlatforms: [] })).toBe(false);
  });

  it('preserves the distinction between an unknown declaration and a known installed platform list', () => {
    expect(canRefreshPlatformScopedCommandConfig('codex', { platforms: ['codex'] }, installed, discovery)).toBe(true);
    expect(canRefreshPlatformScopedCommandConfig('codex', undefined, unavailable, discovery)).toBe(true);
    expect(canRefreshPlatformScopedCommandConfig('codex', { platforms: unavailable.runtimeConfigPlatforms }, unavailable, discovery)).toBe(false);
  });
});

describe('shared command package materialization', () => {
  let isolated: IsolatedTestEnvironment;
  let pluginRoot: string;
  let manifestPath: string;
  const nativeTools = {
    definitions: [{ key: 'windows-job', protocol: 'aw.windows-job.v1' }],
    consumers: [{ kind: 'plugin-command', tools: [{ key: 'windows-job', platforms: ['win32'], policy: 'required' }] }],
  };

  beforeEach(async () => {
    isolated = await createIsolatedTestEnv();
    pluginRoot = path.join(isolated.layout.fixtureCwd, 'plugin');
    manifestPath = path.join(pluginRoot, '.agents-plugin/plugin.json');
    await fs.outputFile(path.join(pluginRoot, 'tools', 'entry.mjs'), [
      'import { readCommandRuntimeConfig } from "./.aw/command-runtime-config.mjs";',
      'export const read = () => readCommandRuntimeConfig({ from: import.meta.url, keys: ["mode"] });',
    ].join('\n'));
  });
  afterEach(async () => { await isolated.cleanup(); });

  async function plugin(options: {
    version?: string;
    newSchema?: boolean;
    platforms?: PlatformTarget[];
    commandPlatforms?: PlatformTarget[];
    renderer?: boolean;
    withNativeTools?: boolean;
    withReference?: boolean;
    withoutRuntimeConfig?: boolean;
  } = {}): Promise<PluginMeta> {
    const supportedPlatforms = options.platforms ?? ['codex', 'claude'];
    const commandPlatforms = options.commandPlatforms ?? supportedPlatforms;
    await fs.outputJson(manifestPath, {
      schemaVersion: 4, name: 'routing', version: options.version ?? '1.0.0', description: 'Command package fixture.',
      platforms: supportedPlatforms, marketplace: { category: 'test', strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      requires: { aw: { capabilities: [
        'aw.managed-commands.v3',
        ...(commandPlatforms.includes('generic') ? ['aw.managed-commands-generic.v1'] : []),
      ] } },
      command: { sourceDir: './tools', platforms: commandPlatforms,
        mode: 'static', routes: { fallback: { runner: 'node', entry: 'entry.mjs' } },
        ...(options.withoutRuntimeConfig ? {} : { runtimeConfig: { keys: ['mode'] } }) },
      config: { schemaVersion: 5, fields: { mode: { type: 'string', default: 'normal',
        ...(options.newSchema ? { validation: { minLength: 4 } } : {}),
        ...(options.withReference ? { valueRef: { field: 'modes', key: 'id', include: ['normal'] } } : {}) },
      ...(options.withReference ? { modes: { type: 'array', default: [], validation: { uniqueBy: 'id' },
        items: { type: 'object', properties: { id: { type: 'string', required: true } } } } } : {}),
      unexposed: { type: 'string', default: 'private' } } },
      ...(options.renderer ? { scripts: { artifacts: { render: { runner: 'node', path: './render.mjs' } } } } : {}),
      ...(options.withNativeTools ? { nativeTools } : {}),
    });
    return { ...await readPluginManifest(pluginRoot), sourceId: 'fixture', sourceIdentity: `sha256:${'a'.repeat(64)}` };
  }

  function inputs(current: PluginMeta) {
    return { plugin: current, cwd: isolated.layout.fixtureCwd, env: isolated.env };
  }

  async function save(current: PluginMeta, platform: PlatformTarget | undefined, mode: string): Promise<void> {
    await writePluginConfigStore({ ...inputs(current), pluginName: current.manifest.name, sourceId: current.sourceId,
      sourceIdentity: current.sourceIdentity, scope: 'user', ...(platform ? { platform } : {}), values: { mode } });
  }

  async function publish(current: PluginMeta, operation: ManagedCommandPackageOperation) {
    const candidate = await prepareManagedCommandPackage({ ...inputs(current), operation });
    try {
      const result = await publishPreparedManagedCommandPackage({ ...inputs(current), candidate });
      expect(result.errors).toEqual([]);
      return { resourceRoot: result.resourceRoot, record: candidate.record, changes: candidate.runtimeConfigChanges };
    } finally {
      await candidate.cleanup();
    }
  }

  it('publishes and applies common config without a platform, binding it to a new revision', async () => {
    await plugin();
    const manifest = await fs.readJson(manifestPath);
    manifest.kind = 'command';
    delete manifest.platforms;
    delete manifest.command.platforms;
    manifest.command.routes.fallback.contracts = [{ id: 'fixture.adapter.v1' }];
    await fs.writeJson(manifestPath, manifest);
    const current = { ...await readPluginManifest(pluginRoot), sourceId: 'fixture', sourceIdentity: `sha256:${'a'.repeat(64)}` };
    const first = await publish(current, { kind: 'platform-sync', platforms: [] });
    expect(first.record).toMatchObject({ schemaVersion: 3, pluginKind: 'command', runtimeConfigScope: 'common',
      runtimeConfigPlatforms: [], routes: { fallback: { contracts: [{ id: 'fixture.adapter.v1' }] } } });
    const firstSnapshot = path.join(first.resourceRoot, '.aw/runtime-config/common.json');
    expect(await fs.readJson(firstSnapshot)).toMatchObject({
      schemaVersion: 1, scope: 'common', platform: null, allowedKeys: ['mode'], effectiveValues: { mode: 'normal' },
    });
    expect(await fs.readdir(path.dirname(firstSnapshot))).toEqual(['common.json']);
    const config = { ...inputs(current), activePlatforms: [] };
    expect(await inspectManagedCommandConfigApply(config)).toBeUndefined();
    await writePluginConfigStore({ ...inputs(current), pluginName: current.manifest.name, sourceId: current.sourceId,
      sourceIdentity: current.sourceIdentity, scope: 'user', values: { mode: 'applied' } });
    expect((await readManagedCommandRuntimeConfigSnapshot(first.resourceRoot, first.record, null)).effectiveValues)
      .toEqual({ mode: 'normal' });
    const operation = await inspectManagedCommandConfigApply(config);
    expect(operation).toEqual({ kind: 'config-apply', platforms: [], refreshRoutes: false, refreshCommon: true });
    const updated = await publish(current, operation!);
    expect(updated.resourceRoot).not.toBe(first.resourceRoot);
    expect(updated.changes).toEqual([{ platform: null, before: { mode: 'normal' }, after: { mode: 'applied' } }]);
    expect((await readManagedCommandRuntimeConfigSnapshot(updated.resourceRoot, updated.record, null)).effectiveValues)
      .toEqual({ mode: 'applied' });
    expect(await inspectManagedCommandConfigApply(config)).toBeUndefined();
  });

  // Platform sync crosses a version boundary without exposing another platform's unapplied override.
  it('reissues untouched snapshots with the new revision identity and keeps their last applied values', async () => {
    const old = await plugin();
    await save(old, 'codex', 'first-codex');
    await save(old, 'claude', 'first-claude');
    await publish(old, { kind: 'platform-sync', platforms: ['codex', 'claude'] });
    await save(old, 'codex', 'next-codex');
    await save(old, 'claude', 'next-claude');

    const updated = await plugin({ version: '2.0.0' });
    const rebuilt = await publish(updated, { kind: 'platform-sync', platforms: ['codex'] });
    expect(rebuilt.changes).toEqual([{ platform: 'codex', before: { mode: 'first-codex' }, after: { mode: 'next-codex' } }]);
    await expect(readManagedCommandRuntimeConfigSnapshot(rebuilt.resourceRoot, rebuilt.record, 'claude'))
      .resolves.toMatchObject({ effectiveValues: { mode: 'first-claude' }, pluginVersion: '2.0.0',
        sourceContentDigest: rebuilt.record.sourceContentDigest });
    await expect(readManagedCommandRuntimeConfigSnapshot(rebuilt.resourceRoot, rebuilt.record, 'codex'))
      .resolves.toMatchObject({ effectiveValues: { mode: 'next-codex' } });

    const refreshed = await publish(updated, { kind: 'explicit-sync' });
    expect(refreshed.record.sourceContentDigest).toBe(rebuilt.record.sourceContentDigest);
    expect(refreshed.changes).toEqual([{ platform: 'claude', before: { mode: 'first-claude' }, after: { mode: 'next-claude' } }]);
  });

  // A narrowed schema recomputes invalid old values, while explicit sync never establishes extra platforms for an existing package.
  it('rebuilds an incompatible previous snapshot and publishes only the reviewed snapshot set', async () => {
    const old = await plugin();
    await save(old, 'claude', 'old');
    await publish(old, { kind: 'platform-sync', platforms: ['claude'] });
    await save(old, 'claude', 'changed');
    const revised = await plugin({ version: '2.0.0', newSchema: true });
    const diff = await publish(revised, { kind: 'platform-sync', platforms: ['codex'] });
    expect(diff.changes).toContainEqual({ platform: 'claude', before: { mode: 'old' }, after: { mode: 'changed' } });

    const codexOnly = await plugin({ version: '3.0.0', platforms: ['codex', 'claude'], commandPlatforms: ['codex'] });
    const narrowed = await publish(codexOnly, { kind: 'explicit-sync' });
    expect(narrowed.record.runtimeConfigPlatforms).toEqual(['codex']);
    expect(narrowed.changes).toContainEqual({ platform: 'claude', before: { mode: 'changed' } });

    const both = await plugin({ version: '4.0.0' });
    const expanded = await publish(both, { kind: 'explicit-sync' });
    expect(expanded.record.runtimeConfigPlatforms).toEqual(['codex']);
  });

  // A non-exported reference source only has saved values, so it cannot invalidate a different platform's prior snapshot.
  it('keeps applied values across versions when unapplied reference dependencies have changed', async () => {
    const old = await plugin({ withReference: true });
    const store = { ...inputs(old), sourceId: old.sourceId, sourceIdentity: old.sourceIdentity,
      pluginName: old.manifest.name, scope: 'user' as const, platform: 'claude' as const };
    await writePluginConfigStore({ ...store, values: { mode: 'first', modes: [{ id: 'first' }] } });
    await publish(old, { kind: 'explicit-sync' });
    await writePluginConfigStore({ ...store, values: { mode: 'pending', modes: [{ id: 'pending' }] } });

    const revised = await plugin({ version: '2.0.0', withReference: true });
    const installed = await publish(revised, { kind: 'platform-sync', platforms: ['codex'] });
    expect(installed.changes).toEqual([]);
    const retained = await readManagedCommandRuntimeConfigSnapshot(installed.resourceRoot, installed.record, 'claude');
    expect(retained.effectiveValues).toEqual({ mode: 'first' });
  });

  // First direct synchronization installs every declared snapshot and the reviewed native closure.
  it('initializes all platforms on first explicit sync and injects only AW runtime resources', async () => {
    const current = await plugin({ withNativeTools: true });
    const result = await publish(current, { kind: 'explicit-sync' });
    expect(result.record.runtimeConfigPlatforms).toEqual(['codex', 'claude']);
    expect(result.record.nativeTools?.consumers).toEqual(nativeTools.consumers);
    expect(await fs.pathExists(path.join(result.resourceRoot, '.aw/native-tool-reader.mjs'))).toBe(true);
    const snapshot = await readManagedCommandRuntimeConfigSnapshot(result.resourceRoot, result.record, 'codex');
    expect(snapshot.effectiveValues).toEqual({ mode: 'normal' });
  });

  it('initializes declared snapshots when explicit sync first adds runtime config and removes them when it is withdrawn', async () => {
    await fs.outputFile(path.join(pluginRoot, 'tools', 'entry.mjs'), 'export {};');
    const operation = { kind: 'explicit-sync' } as const;
    const before = await publish(await plugin({ withoutRuntimeConfig: true }), operation);
    expect(before.record.runtimeConfigPlatforms).toEqual([]);
    expect(await fs.pathExists(path.join(before.resourceRoot, '.aw'))).toBe(false);

    const upgraded = await publish(await plugin({ version: '2.0.0' }), operation);
    expect(upgraded.record.runtimeConfigPlatforms).toEqual(['codex', 'claude']);
    expect(await fs.pathExists(path.join(upgraded.resourceRoot, '.aw/command-runtime-config.mjs'))).toBe(true);

    const downgraded = await publish(await plugin({ version: '3.0.0', withoutRuntimeConfig: true }), operation);
    expect(downgraded.record.runtimeConfigPlatforms).toEqual([]);
    expect(await fs.pathExists(path.join(downgraded.resourceRoot, '.aw'))).toBe(false);
  });

  // The real renderer is common-only, reads the installed table, and can replace or clear every route.
  it('renders and publishes complete dynamic routes while preserving the last revision on renderer failure', async () => {
    const report = path.join(isolated.layout.fixtureCwd, 'renderer-context.json');
    await fs.outputJson(manifestPath, {
      schemaVersion: 4, name: 'routing', version: '1.0.0', description: 'Dynamic command routes.',
      platforms: ['codex', 'claude'], marketplace: { category: 'test', strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      requires: { aw: { capabilities: ['aw.managed-commands.v3'] } },
      command: { sourceDir: './tools', mode: 'dynamic', refreshKeys: ['mode'] },
      scripts: { artifacts: { render: { runner: 'node', path: './render.mjs' } } },
      config: { schemaVersion: 5, fields: {
        mode: { type: 'string', default: 'first', valueRef: { field: 'options', key: 'id', include: [
          'first', 'next', 'empty', 'malformed', 'missing', 'throws', 'codex-choice', 'claude-choice',
        ] } },
        options: { type: 'array', validation: { uniqueBy: 'id' }, items: {
          type: 'object', properties: { id: { type: 'string', required: true } }, additionalProperties: false,
        } },
        unrelated: { type: 'string', default: 'other-default' },
        secret: { type: 'string', sensitive: true },
      } },
    });
    for (const file of ['first.mjs', 'next.mjs', 'fallback.mjs']) await fs.outputFile(path.join(pluginRoot, 'tools', file), 'export {};\n');
    await fs.outputFile(path.join(pluginRoot, 'render.mjs'), `
import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ context, cwd: process.cwd(), surface: process.env.AW_PLUGIN_SURFACE,
  platform: process.env.AW_PLUGIN_PLATFORM }));
const { mode } = context.config.values;
if (mode === 'throws') throw new Error('renderer failed');
const entry = (file) => ({ runner: 'node', entry: file });
const routes = mode === 'first' ? { subcommands: [{ name: 'export', ...entry('first.mjs') }, { name: 'message', ...entry('first.mjs') }], fallback: entry('fallback.mjs') }
  : mode === 'next' ? { subcommands: [{ name: 'export', ...entry('next.mjs') }] }
  : mode === 'missing' ? { fallback: entry('missing.mjs') } : {};
console.log(JSON.stringify({ version: 2, artifacts: mode === 'malformed' ? [] : [
  { id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['mode'], routes },
] }));`);
    const current = { ...await readPluginManifest(pluginRoot), sourceId: 'fixture', sourceIdentity: `sha256:${'a'.repeat(64)}` };
    const common = (mode?: string) => writePluginConfigStore({ ...inputs(current), pluginName: current.manifest.name,
      sourceId: current.sourceId, sourceIdentity: current.sourceIdentity, scope: 'user',
      values: { ...(mode === undefined ? {} : { mode }), options: [{ id: 'extra-choice' }], secret: 'private-token-value' } });
    await common();
    await save(current, 'codex', 'codex-choice');
    await save(current, 'claude', 'claude-choice');

    const explicitSync = { kind: 'explicit-sync' } as const;
    const first = await publish(current, explicitSync);
    const firstContext = await fs.readJson(report);
    const bundleRoot = await fs.realpath(pluginRoot);
    expect(firstContext).toMatchObject({ cwd: bundleRoot, surface: 'managed-commands', context: {
      surface: { kind: 'aw', name: 'managed-commands' }, scope: 'user', commandSources: [{ sourceDir: path.join(bundleRoot, 'tools') }],
      requestedArtifactIds: ['command-routes'], previousArtifacts: [], config: { targetScope: 'user', issues: [] },
    } });
    expect(firstContext.context.commandSources).toEqual([{ sourceDir: path.join(bundleRoot, 'tools') }]);
    expect(firstContext).not.toHaveProperty('platform');
    expect(firstContext.context).not.toHaveProperty('platform');
    expect(firstContext.context.config.values).toEqual({ mode: 'first', options: [{ id: 'extra-choice' }] });
    expect(firstContext.context.config.sources).toEqual({ mode: 'default', options: 'common' });
    expect(Object.keys(firstContext.context.config.schema).sort()).toEqual(['mode', 'options']);

    await common('next');
    const next = await publish(current, explicitSync);
    expect((await fs.readJson(report)).context.previousArtifacts).toEqual([{
      id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['mode'], routes: first.record.routes,
    }]);
    expect(next.record.routes).toEqual({ subcommands: [expect.objectContaining({ name: 'export', entry: 'next.mjs' })] });

    const producer = managedCommandProducerIdentity({ plugin: current });
    for (const mode of ['malformed', 'missing', 'throws']) {
      await common(mode);
      await expect(prepareManagedCommandPackage({ ...inputs(current), operation: explicitSync })).rejects.toThrow();
      const stillInstalled = await readManagedCommandPackage(producer, isolated.env);
      expect(stillInstalled?.resourceRoot).toBe(next.resourceRoot);
      expect(stillInstalled?.record.routes).toEqual(next.record.routes);
    }

    await common('empty');
    const empty = await publish(current, explicitSync);
    expect(empty.record.routes).toEqual({ subcommands: [] });
    expect((await fs.readJson(report)).context.previousArtifacts[0].routes).toEqual(next.record.routes);
  });

  // Only bytes from the reviewed candidate may be published, even if the changed snapshot remains structurally valid.
  it('rejects an edited staging snapshot without replacing the current revision', async () => {
    const current = await plugin();
    const installed = await publish(current, { kind: 'explicit-sync' });
    const candidate = await prepareManagedCommandPackage({ ...inputs(current), operation: { kind: 'explicit-sync' } });
    try {
      const snapshotPath = path.join(candidate.resourceRoot, '.aw/runtime-config/codex.json');
      const snapshot = await fs.readJson(snapshotPath);
      await fs.writeJson(snapshotPath, { ...snapshot, effectiveValues: { mode: 'tampered' } });
      await expect(publishPreparedManagedCommandPackage({ ...inputs(current), candidate })).rejects.toHaveProperty('code', 'operationReviewStale');
      const producer = managedCommandProducerIdentity({ plugin: current });
      expect((await readManagedCommandPackage(producer, isolated.env))?.resourceRoot).toBe(installed.resourceRoot);
      expect(path.basename(path.dirname(path.dirname(installed.resourceRoot)))).toBe(getCommandPackageId(producer));
    } finally {
      await candidate.cleanup();
    }
  });

  // A malformed pointer cannot be interpreted as an existing package with an empty snapshot set.
  it('retains a damaged package when its previously applied snapshot set is unknown', async () => {
    const current = await plugin();
    const installed = await publish(current, { kind: 'explicit-sync' });
    const packageRoot = path.dirname(path.dirname(installed.resourceRoot));
    const pointer = path.join(packageRoot, 'current.json');
    await fs.writeFile(pointer, '{}');
    await expect(prepareManagedCommandPackage({ ...inputs(current), operation: { kind: 'explicit-sync' } })).rejects.toMatchObject({
      code: 'commandRuntimeConfigInvalid', message: expect.stringContaining(`aw command package remove ${path.basename(packageRoot)} --force`),
    });
    expect(await fs.readFile(pointer, 'utf8')).toBe('{}');
    expect(await fs.pathExists(installed.resourceRoot)).toBe(true);
  });

  // A renderer helper changes the source revision, while unrelated files and saved configuration are outside the closure.
  it('includes renderer imports and excludes unrelated files and saved config from the source digest', async () => {
    const current = await plugin({ renderer: true });
    await fs.outputFile(path.join(pluginRoot, 'render.mjs'), 'import "./render-helper.mjs";');
    await fs.outputFile(path.join(pluginRoot, 'render-helper.mjs'), 'export const version = 1;');
    const first = await readManagedCommandSource(current);
    await fs.outputFile(path.join(pluginRoot, 'unrelated.mjs'), 'export const ignored = true;');
    await save(current, 'claude', 'changed');
    expect((await readManagedCommandSource(current)).sourceContentDigest).toBe(first.sourceContentDigest);
    await fs.writeFile(path.join(pluginRoot, 'render-helper.mjs'), 'export const version = 2;');
    expect((await readManagedCommandSource(current)).sourceContentDigest).not.toBe(first.sourceContentDigest);
  });

  // Source validation recognizes the declared generated reader but rejects author replacements and escaped imports.
  it('verifies the authored closure before injecting reserved runtime content', async () => {
    const current = await plugin();
    const sourceRoot = path.join(pluginRoot, 'tools');
    await expect(validateManagedCommandSourceClosure(pluginRoot, current.manifest)).resolves.toBeUndefined();
    await fs.outputFile(path.join(sourceRoot, '.aw/command-runtime-config.mjs'), 'export {};');
    await expect(prepareManagedCommandPackage({ ...inputs(current), operation: { kind: 'explicit-sync' } }))
      .rejects.toHaveProperty('code', 'commandResourceInvalid');
    await fs.remove(path.join(sourceRoot, '.aw'));
    await fs.outputFile(path.join(pluginRoot, 'outside.mjs'), 'export {};');
    await fs.writeFile(path.join(sourceRoot, 'entry.mjs'), 'import "../outside.mjs";');
    await expect(validateManagedCommandSourceClosure(pluginRoot, current.manifest)).rejects.toHaveProperty('code', 'commandResourceInvalid');
  });

  it('publishes, retains, and refreshes generic platform snapshots via platform-sync and config-apply', async () => {
    const current = await plugin({ platforms: ['codex', 'generic'] });
    await save(current, 'generic', 'generic-v1');
    await save(current, 'codex', 'codex-v1');

    const first = await publish(current, { kind: 'platform-sync', platforms: ['generic'] });
    expect(first.record.runtimeConfigPlatforms).toEqual(['generic']);
    expect(first.record.runtimeConfigCommonDigests?.generic).toMatch(/^sha256:[a-f0-9]{64}$/u);
    await expect(readManagedCommandRuntimeConfigSnapshot(first.resourceRoot, first.record, 'generic'))
      .resolves.toMatchObject({ scope: 'platform', platform: 'generic', effectiveValues: { mode: 'generic-v1' } });
    await expect(readManagedCommandRuntimeConfigSnapshot(first.resourceRoot, first.record, 'codex'))
      .rejects.toHaveProperty('code', 'commandRuntimeConfigMissing');

    const mixed = await publish(current, { kind: 'platform-sync', platforms: ['codex'] });
    expect([...mixed.record.runtimeConfigPlatforms].sort()).toEqual(['codex', 'generic']);
    await expect(readManagedCommandRuntimeConfigSnapshot(mixed.resourceRoot, mixed.record, 'generic'))
      .resolves.toMatchObject({ effectiveValues: { mode: 'generic-v1' } });
    await expect(readManagedCommandRuntimeConfigSnapshot(mixed.resourceRoot, mixed.record, 'codex'))
      .resolves.toMatchObject({ effectiveValues: { mode: 'codex-v1' } });

    await save(current, 'generic', 'generic-v2');
    const genericOp = await inspectManagedCommandConfigApply({
      ...inputs(current), platform: 'generic', activePlatforms: ['codex', 'generic'],
    });
    expect(genericOp).toEqual({ kind: 'config-apply', platforms: ['generic'], refreshRoutes: false });
    const genericApplied = await publish(current, genericOp!);
    await expect(readManagedCommandRuntimeConfigSnapshot(genericApplied.resourceRoot, genericApplied.record, 'generic'))
      .resolves.toMatchObject({ effectiveValues: { mode: 'generic-v2' } });
    await expect(readManagedCommandRuntimeConfigSnapshot(genericApplied.resourceRoot, genericApplied.record, 'codex'))
      .resolves.toMatchObject({ effectiveValues: { mode: 'codex-v1' } });

    await save(current, undefined, 'common-v2');
    const commonOp = await inspectManagedCommandConfigApply({
      ...inputs(current), activePlatforms: ['codex', 'generic'],
    });
    expect(commonOp?.kind).toBe('config-apply');
    expect([...(commonOp?.platforms ?? [])].sort()).toEqual(['codex', 'generic']);
  });

  // Test Value Gate: explicit platform config-apply must not initialize snapshots for platforms never synced into the package.
  it('skips explicit platform config-apply when the target platform is absent from runtimeConfigPlatforms', async () => {
    const current = await plugin({ platforms: ['codex', 'opencode', 'generic'] });
    await save(current, 'codex', 'codex-v1');
    await publish(current, { kind: 'platform-sync', platforms: ['codex'] });

    await save(current, 'generic', 'generic-only-saved');
    await save(current, 'opencode', 'opencode-only-saved');
    await expect(inspectManagedCommandConfigApply({
      ...inputs(current), platform: 'generic', activePlatforms: ['codex', 'opencode', 'generic'],
    })).resolves.toBeUndefined();
    await expect(inspectManagedCommandConfigApply({
      ...inputs(current), platform: 'opencode', activePlatforms: ['codex', 'opencode', 'generic'],
    })).resolves.toBeUndefined();
  });
});
