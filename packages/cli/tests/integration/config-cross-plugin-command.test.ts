import path from 'node:path';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { resolveCatalogOperationContext } from '../../src/utils/catalog-operation-context.js';
import { withResolvedConfigPlugin } from '../../src/utils/multi-source-catalog.js';
import { applyPluginConfigWrite } from '../../src/utils/plugin-config-write.js';
import { resolvePluginConfigStorePath, writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { createCommandTestTiming } from '../helpers/command-timing.js';
import { runSafeCli } from '../helpers/cli-runtime.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCodexNativeTestRuntime } from '../helpers/codex-native-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

function isClaudeInvocation(invocation: NativeCliInvocation): boolean {
  return path.basename(invocation.command).replace(/\.(?:cmd|exe)$/iu, '') === 'claude'
    || invocation.args.some((arg) => arg.includes('@anthropic-ai') && arg.includes('claude-code'));
}

async function createNativeReferenceFixture(renderTrace?: string) {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  execFileSync('git', ['init', '-q'], { cwd });
  const env = isolation.env;
  const sourceRoot = path.join(cwd, 'cross-config-source');
  const providerRefreshKeys = ['registry', 'label'];
  for (const name of ['provider', 'consumer']) {
    const pluginRoot = path.join(sourceRoot, 'plugins', name);
    await fs.outputFile(path.join(pluginRoot, 'render.mjs'), [
      "import fs from 'node:fs'; const c=JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT,'utf8'));",
      `const name=${JSON.stringify(name)};`,
      ...(renderTrace ? [`fs.appendFileSync(${JSON.stringify(renderTrace)}, name+'\\n');`] : []),
      "const files={'SKILL.md':`---\\nname: ${name}\\ndescription: Config reference integration fixture.\\n---\\n# Reference fixture\\n`,'README.md':'# Reference fixture\\n','agents/openai.yaml':'policy:\\n  allow_implicit_invocation: true\\n'};",
      `console.log(JSON.stringify({version:3,components:c.allowedOutputKinds.includes('skill')?[{id:name,kind:'skill',name,content:{files:Object.fromEntries(Object.entries(files).map(([p,text])=>[p,{text}]))},runtimeConfig:{keys:${JSON.stringify(name === 'provider' ? ['registry', 'label'] : ['selected'])}}}]:[],omitted:[],unmet:[]}));`,
    ].join('\n'));
  }
  await createDependencyCatalogSnapshotFixture(sourceRoot, [
    { name: 'provider', requiredCapabilities: ['aw.installed-runtime-config.v2'], configureManifest(manifest) {
      manifest.platforms = ['codex', 'claude'];
      manifest.config = { schemaVersion: 5, fields: { registry: { type: 'array', default: [], validation: { uniqueBy: 'key' }, items: {
        type: 'object', properties: { key: { type: 'string', required: true } }, additionalProperties: false,
      } }, label: { type: 'string', default: 'original' } } };
      manifest.extensions = undefined;
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      manifest.artifacts = { configKeys: providerRefreshKeys, scopes: ['user', 'project'] };
    } },
    { name: 'consumer', dependencies: ['provider'], requiredCapabilities: ['aw.installed-runtime-config.v2'], configureManifest(manifest) {
      manifest.platforms = ['codex'];
      manifest.config = { schemaVersion: 5, fields: { selected: { type: 'string', default: 'native', valueRef: {
        plugin: 'provider', field: 'registry', key: 'key', include: ['native'],
      } } } };
      manifest.extensions = undefined;
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      manifest.artifacts = { configKeys: ['selected'], scopes: ['user', 'project'] };
    } },
  ]);
  const snapshot = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] }, expectedDigest: snapshot.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const native = await createClaudeNativeTestRuntime(isolation);
  const codex = await createCodexNativeTestRuntime(isolation);
  const runner = vi.fn(async (invocation: NativeCliInvocation) => isClaudeInvocation(invocation)
    ? native.nativeCliRunner(invocation) : codex.nativeCliRunner(invocation));
  const run = async (args: string[]) => {
    const output = createCapturedCliIo();
    const exitCode = await runSafeCli([...args, '--json'], { cwd, env, io: output.io, interactive: false, nativeCliRunner: runner });
    return { exitCode, payload: JSON.parse(output.readStdout()), stderr: output.readStderr() };
  };

  expect(await run(['target', 'set', 'codex'])).toMatchObject({ exitCode: 0 });
  const installedResult = await run(['plugin', 'install', 'team/consumer', '--scope', 'project', '--yes']);
  expect(installedResult, JSON.stringify(installedResult)).toMatchObject({exitCode:0});
  const source = (await resolveCatalogOperationContext({ sourceIds: ['team'], env })).catalog.sources[0]!.resolution!;
  const store = (pluginName: string, platform?: 'codex') => ({ sourceId: 'team', sourceIdentity: source.sourceIdentity,
    logicalIdentity: source.logicalIdentity, pluginName, scope: 'user' as const, ...(platform ? { platform } : {}), cwd, env });
  const binding = path.join([...codex.marketplaces.values()][0]!, 'plugins/consumer/skills/consumer/.aw-runtime-config.json');
  const providerBinding = path.join([...codex.marketplaces.values()][0]!, 'plugins/provider/skills/provider/.aw-runtime-config.json');
  return { cwd, env, runner, run, store, binding, providerBinding };
}

describe('cross-plugin public config apply', () => {
  beforeEach(() => { installNativeTestDiscovery({ platforms: ['codex', 'claude'] }); });

  // Test Value Gate: applying a provider's common config discovers a dependent package without Intent
  // and leaves the identically named package from another source untouched.
  it('updates only the installed same-source route using the newly valid configuration reference', async () => {
    const { layout, env } = getCurrentSourceTestIsolation();
    const cwd = layout.fixtureCwd;
    const catalog = path.join(cwd, 'catalog');
    const root = path.join(catalog, 'plugins/consumer');
    await fs.outputFile(path.join(root, 'commands/native.mjs'), 'process.exitCode = 0;\n');
    await fs.outputFile(path.join(root, 'commands/remote.mjs'), 'process.exitCode = 0;\n');
    await fs.outputFile(path.join(root, 'render.mjs'), [
      "import fs from 'node:fs';",
      "const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));",
      "const fallback = { runner: 'node', entry: c.config.values.selected + '.mjs' };",
      "console.log(JSON.stringify({version: 2, artifacts: [{id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['selected'], routes: {fallback}}]}));",
    ].join('\n'));
    await createDependencyCatalogSnapshotFixture(catalog, [
      { name: 'provider', configureManifest(manifest) {
        manifest.platforms = ['claude'];
        manifest.config = { schemaVersion: 5, fields: { registry: { type: 'array', default: [],
          validation: { uniqueBy: 'key' }, items: { type: 'object', properties: { key: { type: 'string', required: true } }, additionalProperties: false } } } };
      } },
      { name: 'consumer', dependencies: ['provider'], configureManifest(manifest) {
        manifest.platforms = ['claude'];
        manifest.config = { schemaVersion: 5, fields: { selected: { type: 'string', default: 'native', valueRef: {
          plugin: 'provider', field: 'registry', key: 'key', include: ['native'],
        } } } };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        manifest.command = normalizePluginCommand({ sourceDir: './commands', mode: 'dynamic', refreshKeys: ['selected'] }, manifest);
      } },
    ]);
    const run = async (args: string[]) => {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], { cwd, env, io: output.io, interactive: false });
      return { exitCode, payload: JSON.parse(output.readStdout()), stderr: output.readStderr() };
    };
    for (const id of ['team', 'other']) {
      expect(await run(['source', 'add', id, '--path', catalog, '--no-auto-check'])).toMatchObject({ exitCode: 0 });
      expect(await run(['source', 'sync', id])).toMatchObject({ exitCode: 0 });
      const sync = await run(['command', 'package', 'sync', id + '/consumer', '--yes']);
      expect(sync, JSON.stringify(sync)).toMatchObject({ exitCode: 0 });
    }
    const show = async (source: string) => (await run(['command', 'show', source + '/consumer'])).payload.data.commands[0];
    const foreign = await show('other');
    const pluginSource = (await resolveCatalogOperationContext({ sourceIds: ['team'], env })).catalog.sources[0]!.resolution!;
    // A previously made pending value becomes valid when the provider supplies its option.
    await writePluginConfigStore({ sourceId: 'team', sourceIdentity: pluginSource.sourceIdentity, logicalIdentity: pluginSource.logicalIdentity,
      pluginName: 'consumer', scope: 'user', cwd, env, values: { selected: 'remote' } });
    const mutation = ['plugin', 'config', 'set', 'team/provider', 'registry', '--context', 'user', '--value-json', '[{"key":"remote"}]', '--apply'];
    const review = await run(mutation);
    expect(review, JSON.stringify(review)).toMatchObject({
      exitCode: 3, payload: { data: { confirmation: { effects: expect.arrayContaining([
        expect.objectContaining({ code: 'reviewCommandPackage', subject: { pluginId: 'team/consumer', scope: 'user' } }),
      ]) } } },
    });
    const applied = await run([...mutation, '--yes']);
    expect(applied, JSON.stringify(applied)).toMatchObject({
      exitCode: 0, payload: { data: { apply: { nodeResults: [], rootResults: [], commandResults: [
        { selector: 'team/consumer', action: 'updated', hasFallback: true, state: 'completed', blockerCodes: [] },
      ] } } },
    });
    expect((await show('team')).routes.fallback.entry).toBe('remote.mjs');
    expect(await show('other')).toEqual(foreign);
    expect(await fs.pathExists(path.join(env.AW_HOME!, 'intent.json'))).toBe(false);
  }, 30_000);

  // Test Value Gate: real intent discovery, source binding and dependency plans must preserve
  // committed config after one platform fails, overlap a native write with another group's
  // inventory read safely, and allow a later consumer sync to recover.
  // Windows gets a finite completion window for this sequential multi-command flow.
  it('discovers visible consumers, keeps independent targets running, and recovers through consumer sync', async (test) => {
    const timing = createCommandTestTiming(test);
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    const sourceRoot = path.join(cwd, 'cross-config-source');
    let failProvider = false;
    // Release the Codex child while Claude is in the middle of publishing its registration.
    const claudeWriting = Promise.withResolvers<void>();
    const codexRequestedInventory = Promise.withResolvers<void>();
    const { inventoryCatalogSourceReferences: scan } = await import('../../src/utils/catalog-source-references.js');
    const scoped = await import('../../src/lifecycle/scoped-delivery.js');
    const execute = scoped.executeCheckedScopedInstall;
    const scopedSpy = vi.spyOn(scoped, 'executeCheckedScopedInstall').mockImplementation(async (plan, execution) => {
      if (!failProvider || execution.runtime.batchInstallPlatform !== 'codex') return execute(plan, execution);
      await claudeWriting.promise;
      const admission = execution.runtime.installAdmission!;
      return execute(plan, { ...execution, runtime: { ...execution.runtime,
        installAdmission: {
          get exclusiveGeneration() { return admission.exclusiveGeneration; },
          run(resources, action, signal) {
            const result = admission.run(resources, action, signal);
            if (resources.some((resource) => resource.kind === 'path' && resource.access === 'read')) codexRequestedInventory.resolve();
            return result;
          },
        },
        inventoryCatalogSourceReferences(request) {
          const result = scan(request);
          // An unprotected scan sees the unfinished file before the native call can complete.
          codexRequestedInventory.resolve(result.then(() => undefined));
          return result;
        },
      } });
    });
    test.onTestFinished(() => scopedSpy.mockRestore());
    const { native, codex } = await timing.measure('fixture', 'catalog-and-clients', async () => {
      for (const name of ['provider', 'consumer']) {
        const pluginRoot = path.join(sourceRoot, 'plugins', name);
        await fs.outputFile(path.join(pluginRoot, 'render.mjs'), [
          "import fs from 'node:fs'; const c=JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT,'utf8'));",
          `const name=${JSON.stringify(name)};`,
          "const files={'SKILL.md':`---\\nname: ${name}\\ndescription: Config reference integration fixture.\\n---\\n# Reference fixture\\n`,'README.md':'# Reference fixture\\n','agents/openai.yaml':'policy:\\n  allow_implicit_invocation: true\\n'};",
          `const binding = c.platform === 'codex' ? { runtimeConfig: { keys: ${JSON.stringify(name === 'provider' ? ['registry'] : ['selected'])} } } : {};`,
          "if (c.platform === 'claude') files['README.md'] += JSON.stringify(c.config.values.registry);",
          "console.log(JSON.stringify({version:3,components:c.allowedOutputKinds.includes('skill')?[{id:name,kind:'skill',name,...binding,content:{files:Object.fromEntries(Object.entries(files).map(([p,text])=>[p,{text}]))}}]:[],omitted:[],unmet:[]}));",
        ].join('\n'));
      }
      await createDependencyCatalogSnapshotFixture(sourceRoot, [
        { name: 'provider', requiredCapabilities: ['aw.installed-runtime-config.v2'], configureManifest(manifest) {
          manifest.platforms = ['codex', 'claude'];
          manifest.config = { schemaVersion: 5, fields: { registry: { type: 'array', default: [], validation: { uniqueBy: 'key' }, items: {
            type: 'object', properties: { key: { type: 'string', required: true } }, additionalProperties: false,
          } } } };
          manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
          manifest.artifacts = { configKeys: ['registry'], scopes: ['user', 'project'] };
          } },
        { name: 'consumer', dependencies: ['provider'], requiredCapabilities: ['aw.installed-runtime-config.v2'], configureManifest(manifest) {
          manifest.platforms = ['codex'];
          manifest.config = { schemaVersion: 5, fields: { selected: { type: 'string', default: 'native', valueRef: {
            plugin: 'provider', field: 'registry', key: 'key', include: ['native'],
          } } } };
          manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
          manifest.artifacts = { configKeys: ['selected'], scopes: ['user', 'project'] };
          } },
      ]);
      const snapshot = await readCatalogSourcesConfigSnapshot(env);
      await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] }, expectedDigest: snapshot.digest, env });
      await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
      const native = await createClaudeNativeTestRuntime(isolation);
      const codex = await createCodexNativeTestRuntime(isolation, { rejectAdd: (id) => failProvider && id.startsWith('provider@') });
      return { native, codex };
    });
    const runner = vi.fn(async (invocation: NativeCliInvocation) => {
      if (failProvider && isClaudeInvocation(invocation) && invocation.args.includes('update')) {
        const before = await fs.readFile(native.installedPath);
        await fs.writeFile(native.installedPath, '{');
        claudeWriting.resolve();
        try {
          await codexRequestedInventory.promise;
        } finally { await fs.writeFile(native.installedPath, before); }
      }
      return isClaudeInvocation(invocation) ? native.nativeCliRunner(invocation) : codex.nativeCliRunner(invocation);
    });
    const run = (args: string[]) => timing.measure('command',
      args.slice(0, args[0] === 'plugin' && args[1] === 'config' ? 3 : 2).join(' '), async (sequence) => {
        const output = createCapturedCliIo();
        const exitCode = await runSafeCli([...args, '--json'], { cwd, env, io: output.io, interactive: false,
          nativeCliRunner: runner, onEvent: (event) => timing.commandEvent(sequence, event) });
        return { exitCode, payload: JSON.parse(output.readStdout()), stderr: output.readStderr() };
      });
    expect(await run(['target', 'set', 'codex'])).toMatchObject({ exitCode: 0 });
    const initial = await run(['plugin', 'install', 'team/consumer', '--scope', 'user', '--yes']);
    expect(initial, JSON.stringify(initial)).toMatchObject({
      exitCode: 0, payload: {
        schemaVersion: 2,
        status: 'success'
      }
    });
    expect(await run(['target', 'set', 'codex', 'claude', '--yes'])).toMatchObject({ exitCode: 0 });
    const claude = await run(['plugin', 'install', 'team/provider', '--scope', 'user', '--yes']);
    expect(claude, JSON.stringify(claude)).toMatchObject({ exitCode: 0 });
    const [claudeProvider] = native.packageRoots.values();
    expect(claudeProvider).toBeDefined();
    const renderedRegistry = path.join(claudeProvider!, 'skills/provider/README.md');
    expect(await fs.readFile(renderedRegistry, 'utf8')).toContain('[]');
    const source = (await resolveCatalogOperationContext({ sourceIds: ['team'], env })).catalog.sources[0]!.resolution!;
    // A manual edit can leave a previously installed consumer invalid until the missing key is added.
    await writePluginConfigStore({ sourceId: 'team', sourceIdentity: source.sourceIdentity, logicalIdentity: source.logicalIdentity,
      pluginName: 'consumer', scope: 'user', cwd, env, values: { selected: 'remote' } });
    const consumerBinding = path.join([...codex.marketplaces.values()][0]!, 'plugins/consumer/skills/consumer/.aw-runtime-config.json');
    const before = await fs.readFile(consumerBinding);
    const savedOnly = await run(['plugin', 'config', 'set', 'team/provider', 'registry', '--context', 'user', '--value-json', '[{"key":"unrelated"}]']);
    expect(savedOnly, JSON.stringify(savedOnly)).toMatchObject({
      exitCode: 0, payload: {
        schemaVersion: 2,
        data: {
          configWrite: 'succeeded',
          apply: { reason: 'notRequested' }
        }
      }
    });
    expect(await fs.readFile(consumerBinding)).toEqual(before);
    const providerBinding = path.join([...codex.marketplaces.values()][0]!, 'plugins/provider/skills/provider/.aw-runtime-config.json');
    expect((await fs.readJson(providerBinding)).effectiveValues.registry).toEqual([]);
    failProvider = true;
    const applyCalls = runner.mock.calls.length;
    const saved = await run(['plugin', 'config', 'set', 'team/provider', 'registry', '--context', 'user', '--value-json', '[{"key":"remote"}]', '--apply', '--yes']);
    expect(saved, JSON.stringify(saved)).toMatchObject({
      exitCode: 4, payload: {
        schemaVersion: 2,
        status: 'partial',
        data: {
          configWrite: 'succeeded',
          apply: { state: 'partial' }
        }
      }
    });
    expect(saved.payload.data.apply.nodeResults.map((entry: { pluginId: string; target: string }) =>
      `${entry.pluginId}/${entry.target}`).sort()).toEqual(['team/consumer/codex', 'team/provider/claude', 'team/provider/codex']);
    expect(saved.payload.data.apply.nodeResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/provider', target: 'codex', execution: expect.stringMatching(/^(?:failed|partial)$/u) }),
      expect.objectContaining({ pluginId: 'team/provider', target: 'claude', execution: expect.stringMatching(/^(?:applied|no-op)$/u) }),
      expect.objectContaining({ pluginId: 'team/consumer', target: 'codex', execution: 'not-run', blockerCodes: expect.arrayContaining(['dependencyApplyFailed']) }),
    ]));
    expect(await fs.readFile(renderedRegistry, 'utf8')).toContain('"remote"');
    const codexAdds = runner.mock.calls.slice(applyCalls).map(([invocation]) => invocation)
      .filter((invocation) => !isClaudeInvocation(invocation) && invocation.args.includes('add'))
      .flatMap((invocation) => invocation.args.filter((arg) => arg.includes('@')));
    expect(codexAdds.map((id) => id.split('@')[0])).toEqual(['provider']);
    expect(saved.payload.diagnostics).toContainEqual(expect.objectContaining({
      code: 'dependencyApplyFailed',
      subject: { pluginId: 'team/consumer', target: 'codex', scope: 'user' }
    }));
    expect(saved.payload.nextActions).toContainEqual(expect.objectContaining({
      kind: 'command',
      argv: ['aw', 'plugin', 'sync', 'team/consumer', '--context', 'user', '--target', 'codex'], requiresConfirmation: true
    }));
    expect((await fs.readJson(resolvePluginConfigStorePath({ sourceId: 'team', pluginName: 'provider', scope: 'user', cwd, env }))).common.registry).toEqual([{ key: 'remote' }]);
    expect(await fs.readFile(consumerBinding)).toEqual(before);
    failProvider = false;
    const recovered = await run(['plugin', 'sync', 'team/consumer', '--target', 'codex', '--context', 'user', '--yes']);
    expect(recovered, JSON.stringify(recovered)).toMatchObject({
      exitCode: 0, payload: {
        schemaVersion: 2,
        status: 'success'
      }
    });
    expect((await fs.readJson(consumerBinding)).effectiveValues).toEqual({ selected: 'remote' });
    expect((await fs.readJson(providerBinding)).effectiveValues.registry).toEqual([{ key: 'remote' }]);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  // Test Value Gate: a fresh process has no mutation to replay. A verified consumer must
  // keep both its published bytes and its renderer untouched when only the provider drifted.
  it('compares saved config with published outputs before rendering standalone apply', async () => {
    const renderTrace = path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, 'standalone-config-renders.log');
    const { run, binding, providerBinding } = await createNativeReferenceFixture(renderTrace);
    const before = await fs.readFile(binding);
    const saved = await run(['plugin', 'config', 'set', 'team/provider', 'label', '--context', 'project',
      '--platform', 'codex', '--value-json', '"saved-provider"']);
    expect(saved.exitCode, JSON.stringify(saved.payload)).toBe(0);
    await fs.writeFile(renderTrace, '');
    const applied = await run(['plugin', 'config', 'apply', 'team/provider', '--context', 'project', '--yes']);
    expect(applied.exitCode, JSON.stringify(applied.payload)).toBe(0);
    expect(applied.payload.data.apply.nodeResults).toEqual([expect.objectContaining({
      pluginId: 'team/provider', target: 'codex', scope: 'project', execution: expect.stringMatching(/^(?:applied|no-op)$/u),
    })]);
    expect([...new Set((await fs.readFile(renderTrace, 'utf8')).trim().split('\n'))]).toEqual(['provider']);
    expect((await fs.readJson(providerBinding)).effectiveValues.label).toBe('saved-provider');
    expect(await fs.readFile(binding)).toEqual(before);
  }, 30_000);

  // A dynamic renderer can withdraw output. Review under the lock and reuse the single locked preparation after saving.
  it('reviews the proposed Codex output before saving and reuses the single locked preparation after saving', async () => {
    const { run, store, providerBinding, binding } = await createNativeReferenceFixture();
    const plan = vi.spyOn(await import('../../src/lifecycle/operation.js'), 'prepareRecovery');
    try {
      const args = ['plugin', 'config', 'set', 'team/provider', 'label', '--context', 'project', '--platform', 'codex',
        '--value-json', '"codex-only"', '--apply'];
      const before = await fs.readFile(binding);
      const configStore = store('provider', 'codex');
      await writePluginConfigStore({ ...configStore, values: { label: 'previous' } });
      const oldConfig = await fs.readFile(resolvePluginConfigStorePath(configStore));
      const denied = await run(args);
      expect(denied.exitCode, JSON.stringify(denied.payload)).toBe(3);
      expect(denied.payload.data.confirmation.effects).toContainEqual(expect.objectContaining({ code: 'replaceSharedOutput',
        subject: { pluginId: 'team/provider', target: 'codex', scope: 'project' } }));
      expect(plan.mock.calls.map(([, , , runtime]) => runtime?.prepareLockedExecution)).toEqual([true]);
      expect(await fs.readFile(resolvePluginConfigStorePath(configStore))).toEqual(oldConfig);
      expect(await fs.readFile(binding)).toEqual(before);
      plan.mockClear();
      const accepted = await run([...args, '--yes']);
      expect(accepted.exitCode, JSON.stringify(accepted.payload)).toBe(0);
      expect(accepted.payload.data.confirmation.effects).toEqual(denied.payload.data.confirmation.effects);
      expect(plan.mock.calls.map(([, , , runtime]) => runtime?.prepareLockedExecution)).toEqual([true]);
      expect((await fs.readJson(providerBinding)).effectiveValues.label).toBe('codex-only');
      expect(await fs.readFile(binding)).toEqual(before);
    } finally { plan.mockRestore(); }
  }, 30_000);

  // Test Value Gate: missing CLI confirmation preserves config and shared output; standalone CLI apply updates both provider and consumer.
  it('requires CLI confirmation before saving shared native changes and applies saved values to provider and consumer', async () => {
    const { run, store, binding } = await createNativeReferenceFixture();
    await writePluginConfigStore({ ...store('provider'), values: { registry: [] } });
    await writePluginConfigStore({ ...store('consumer'), values: { selected: 'remote' } });
    const configFile = resolvePluginConfigStorePath(store('provider'));
    const configBefore = await fs.readFile(configFile);
    const artifactBefore = await fs.readFile(binding);
    const rejected = await run(['plugin', 'config', 'set', 'team/provider', 'registry', '--context', 'project', '--value-json', '[{"key":"remote"}]', '--apply']);
    expect(rejected, JSON.stringify(rejected)).toMatchObject({
      exitCode: 3, payload: {
        command: 'plugin.config.set', status: 'blocked',
        data: {
          confirmation: {
            required: true, provided: false, effects: expect.arrayContaining([
              expect.objectContaining({
                code: 'replaceSharedOutput', impact: 'shared',
                subject: expect.objectContaining({ pluginId: 'team/provider', target: 'codex', scope: 'project' })
              }),
            ])
          }
        },
        diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      }
    });
    expect(await fs.readFile(configFile)).toEqual(configBefore);
    expect(await fs.readFile(binding)).toEqual(artifactBefore);
    expect(await run(['plugin', 'config', 'set', 'team/provider', 'registry', '--context', 'project', '--value-json', '[{"key":"remote"}]']))
      .toMatchObject({ exitCode: 0, payload: { data: { configWrite: 'succeeded', apply: { reason: 'notRequested' } } } });
    const applyBlocked = await run(['plugin', 'config', 'apply', 'team/provider', '--context', 'project']);
    expect(applyBlocked, JSON.stringify(applyBlocked)).toMatchObject({
      exitCode: 3, payload: {
        command: 'plugin.config.apply', status: 'blocked',
        data: {
          confirmation: {
            required: true, provided: false, effects: expect.arrayContaining([
              expect.objectContaining({
                code: 'replaceSharedOutput', impact: 'shared',
                subject: expect.objectContaining({ pluginId: 'team/provider', target: 'codex', scope: 'project' }),
              }),
              expect.objectContaining({
                code: 'replaceSharedOutput', impact: 'shared',
                subject: expect.objectContaining({ pluginId: 'team/consumer', target: 'codex', scope: 'project' }),
              }),
            ]),
          },
        },
        diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      },
    });
    expect(await fs.readFile(binding)).toEqual(artifactBefore);
    const changed = await run(['plugin', 'config', 'apply', 'team/provider', '--context', 'project', '--yes']);
    expect(changed, JSON.stringify(changed)).toMatchObject({
      exitCode: 0, payload: {
        command: 'plugin.config.apply', status: 'success',
        data: {
          configWrite: 'notStarted',
          apply: {
            state: 'succeeded',
            nodeResults: expect.arrayContaining([
              expect.objectContaining({ pluginId: 'team/provider', target: 'codex', scope: 'project' }),
              expect.objectContaining({ pluginId: 'team/consumer', target: 'codex', scope: 'project', execution: 'applied' }),
            ]),
          },
        },
      },
    });
    expect((await fs.readJson(binding)).effectiveValues).toEqual({ selected: 'remote' });
  }, 30_000);

  // Test Value Gate: platform-scoped generic config set --apply with an unapplied common-layer
  // drift and a user-scope standalone command plugin must not fail with invalidExactTargets.
  it('applies platform-scoped generic config with unapplied common drift alongside a user-scope standalone command plugin', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    execFileSync('git', ['init', '-q'], { cwd });
    const env = isolation.env;
    const teamSource = path.join(cwd, 'team-generic-source');
    const probeSource = path.join(cwd, 'probe-command-source');
    for (const name of ['provider', 'consumer']) {
      const pluginRoot = path.join(teamSource, 'plugins', name);
      await fs.outputFile(path.join(pluginRoot, 'render.mjs'), [
        "import fs from 'node:fs'; const c=JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT,'utf8'));",
        `const name=${JSON.stringify(name)};`,
        "const vals=JSON.stringify(c.config?.values??{});",
        "const files={'SKILL.md':`---\\nname: ${name}\\ndescription: Generic config drift fixture.\\n---\\n# Fixture ${vals}\\n`,'README.md':'# Fixture\\n'};",
        "console.log(JSON.stringify({version:3,components:c.allowedOutputKinds.includes('skill')?[{id:name,kind:'skill',name,content:{files:Object.fromEntries(Object.entries(files).map(([p,text])=>[p,{text}]))}}]:[],omitted:[],unmet:[]}));",
      ].join('\n'));
    }
    await fs.outputFile(path.join(teamSource, 'plugins/provider/tools/run.mjs'), 'console.log("ok");\n');
    await createDependencyCatalogSnapshotFixture(teamSource, [
      { name: 'provider', configureManifest(manifest) {
        manifest.platforms = ['generic'];
        manifest.config = { schemaVersion: 5, fields: {
          profiles: { type: 'array', default: [], items: { type: 'object', properties: { id: { type: 'string', required: true } }, additionalProperties: false } },
          commands: { type: 'array', default: [], validation: { uniqueBy: 'key' }, items: { type: 'object', properties: { key: { type: 'string', required: true } }, additionalProperties: false } },
        } };
        manifest.extensions = undefined;
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        manifest.artifacts = { configKeys: ['profiles', 'commands'], scopes: ['user', 'project'] };
        manifest.command = normalizePluginCommand({
          sourceDir: './tools', mode: 'static',
          runtimeConfig: { scope: 'platform', keys: ['profiles', 'commands'] },
          routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs' }] },
        }, manifest);
      } },
      { name: 'consumer', dependencies: ['provider'], configureManifest(manifest) {
        manifest.platforms = ['generic'];
        manifest.config = { schemaVersion: 5, fields: {
          selected: { type: 'string', default: 'native', valueRef: { plugin: 'provider', field: 'commands', key: 'key', include: ['native'] } },
        } };
        manifest.extensions = undefined;
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        manifest.artifacts = { configKeys: ['selected'], scopes: ['user', 'project'] };
      } },
    ]);
    await fs.outputFile(path.join(probeSource, 'plugins/probe-cmd/tools/serve.mjs'), 'console.log("ok");\n');
    await createDependencyCatalogSnapshotFixture(probeSource, [
      { name: 'probe-cmd', configureManifest(manifest) {
        manifest.kind = 'command';
        delete (manifest as { platforms?: unknown }).platforms;
        manifest.skills = undefined;
        manifest.extensions = undefined;
        manifest.requires = { aw: { capabilities: ['aw.command-plugin.v1', 'aw.managed-commands.v3', 'aw.plugin-manifest.v4'] } };
        manifest.command = normalizePluginCommand({
          sourceDir: './tools', mode: 'static',
          routes: { subcommands: [{ name: 'serve', runner: 'node', entry: 'serve.mjs' }] },
        }, manifest);
      } },
    ]);

    const run = async (args: string[]) => {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], { cwd, env, io: output.io, interactive: false });
      return { exitCode, payload: JSON.parse(output.readStdout()), stderr: output.readStderr() };
    };
    expect(await run(['source', 'add', 'team', '--path', teamSource, '--primary', '--no-auto-check', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'team', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'add', 'probe', '--path', probeSource, '--no-auto-check', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'probe', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['target', 'set', 'generic', '--context', 'project'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', 'team/provider', '--scope', 'project', '--target', 'generic', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', 'probe/probe-cmd', '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'config', 'set', 'team/provider', 'commands', '--context', 'project', '--platform', 'generic', '--value-json', '[{"key":"p1"}]', '--apply', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'config', 'set', 'team/consumer', 'selected', '--context', 'project', '--platform', 'generic', '--value-json', '"p1"'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', 'team/consumer', '--scope', 'project', '--target', 'generic', '--yes'])).toMatchObject({ exitCode: 0 });

    // Unapplied common-layer drift followed by platform-scoped --apply --yes
    expect(await run(['plugin', 'config', 'set', 'team/provider', 'profiles', '--context', 'project', '--value-json', '[{"id":"m1"}]'])).toMatchObject({ exitCode: 0 });
    const applied = await run(['plugin', 'config', 'set', 'team/provider', 'commands', '--context', 'project', '--platform', 'generic', '--value-json', '[{"key":"p1"},{"key":"p2"}]', '--apply', '--yes']);
    expect(applied, JSON.stringify(applied)).toMatchObject({
      exitCode: 0,
      payload: {
        status: 'success',
        data: {
          configWrite: 'succeeded',
          apply: {
            state: 'succeeded',
            nodeResults: expect.arrayContaining([
              expect.objectContaining({ pluginId: 'team/provider', target: 'generic', scope: 'project', execution: 'applied' }),
            ]),
            commandResults: [expect.objectContaining({ selector: 'team/provider', state: 'completed' })],
          },
        },
      },
    });
    const skillBody = await fs.readFile(path.join(cwd, '.agents/skills/provider/SKILL.md'), 'utf8');
    expect(skillBody).toContain('"m1"');
    expect(skillBody).toContain('"p2"');

    // Even when an unrelated user-scope source is genuinely unavailable (making boundGraph.complete=false),
    // platform-scoped --apply with unapplied common drift must still succeed without invalidExactTargets.
    expect(await run(['source', 'remove', 'probe', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'config', 'set', 'team/provider', 'profiles', '--context', 'project', '--value-json', '[{"id":"m2"}]'])).toMatchObject({ exitCode: 0 });
    const degradedApplied = await run(['plugin', 'config', 'set', 'team/provider', 'commands', '--context', 'project', '--platform', 'generic', '--value-json', '[{"key":"p1"},{"key":"p2"},{"key":"p3"}]', '--apply', '--yes']);
    expect(degradedApplied, JSON.stringify(degradedApplied)).toMatchObject({
      exitCode: 0,
      payload: {
        status: 'success',
        data: {
          configWrite: 'succeeded',
          apply: {
            state: 'succeeded',
            nodeResults: expect.arrayContaining([
              expect.objectContaining({ pluginId: 'team/provider', target: 'generic', scope: 'project', execution: 'applied' }),
            ]),
            commandResults: [expect.objectContaining({ selector: 'team/provider', state: 'completed' })],
          },
        },
      },
    });
    const skillBody2 = await fs.readFile(path.join(cwd, '.agents/skills/provider/SKILL.md'), 'utf8');
    expect(skillBody2).toContain('"m2"');
    expect(skillBody2).toContain('"p3"');
    const degradedNodes = (degradedApplied.payload.data.apply.nodeResults as Array<{ pluginId: string; target: string; scope: string; execution: string }>)
      .map((node) => `${node.pluginId}@${node.target}/${node.scope}:${node.execution}`);
    expect(degradedNodes.every((entry) => entry.includes('/project:'))).toBe(true);
  }, 45_000);

  it('preserves exact scope and explicit target filters under degraded visibility without widening to unaffected user outputs', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    execFileSync('git', ['init', '-q'], { cwd });
    const env = isolation.env;
    const claude = await createClaudeNativeTestRuntime(isolation);

    const dualSource = path.join(cwd, 'degraded-scope-source');
    const probeSource = path.join(cwd, 'degraded-probe-source');
    await fs.outputFile(path.join(dualSource, 'plugins/app/render.mjs'), [
      "import fs from 'node:fs';",
      "const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));",
      "const files = { 'SKILL.md': { text: `---\\nname: app-skill\\ndescription: fixture\\n---\\nApp ${JSON.stringify(c.config.values)}\\n` }, 'README.md': { text: '# app\\n' } };",
      "console.log(JSON.stringify({ version: 3, components: c.allowedOutputKinds.includes('skill') ? [{ id: 'app-skill', kind: 'skill', name: 'app-skill', content: { files } }] : [], omitted: [], unmet: [] }));",
    ].join('\n'));
    await fs.outputFile(path.join(dualSource, 'plugins/app/skills/static-user/README.md'), '# static-user\n');
    await fs.outputFile(path.join(dualSource, 'plugins/app/skills/static-user/SKILL.md'), '---\nname: static-user\ndescription: fixture\n---\nStatic user skill\n');
    await createDependencyCatalogSnapshotFixture(dualSource, [
      { name: 'app', configureManifest(manifest) {
        manifest.platforms = ['claude', 'generic'];
        manifest.skills = './skills';
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'v1' } } };
        manifest.extensions = undefined;
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        manifest.artifacts = { configKeys: ['mode'], scopes: ['project'] };
      } },
    ]);
    await fs.outputFile(path.join(probeSource, 'plugins/probe-cmd/tools/serve.mjs'), 'console.log("ok");\n');
    await createDependencyCatalogSnapshotFixture(probeSource, [
      { name: 'probe-cmd', configureManifest(manifest) {
        manifest.kind = 'command';
        delete (manifest as { platforms?: unknown }).platforms;
        manifest.skills = undefined;
        manifest.extensions = undefined;
        manifest.requires = { aw: { capabilities: ['aw.command-plugin.v1', 'aw.managed-commands.v3', 'aw.plugin-manifest.v4'] } };
        manifest.command = normalizePluginCommand({
          sourceDir: './tools', mode: 'static',
          routes: { subcommands: [{ name: 'serve', runner: 'node', entry: 'serve.mjs' }] },
        }, manifest);
      } },
    ]);

    let failClaudeObserve = false;
    const nativeCliRunner = async (invocation: NativeCliInvocation) => {
      if (failClaudeObserve && isClaudeInvocation(invocation)) {
        return { exitCode: 1, stdout: '', stderr: 'simulated claude state unreadable' };
      }
      return claude.nativeCliRunner(invocation);
    };
    const run = async (args: string[]) => {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], { cwd, env, io: output.io, interactive: false, nativeCliRunner });
      return { exitCode, payload: JSON.parse(output.readStdout()), stderr: output.readStderr() };
    };

    expect(await run(['source', 'add', 'dual', '--path', dualSource, '--primary', '--no-auto-check', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'dual', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'add', 'probe', '--path', probeSource, '--no-auto-check', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'probe', '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await run(['target', 'set', 'claude', 'generic', '--context', 'user'])).toMatchObject({ exitCode: 0 });
    expect(await run(['target', 'set', 'claude', 'generic', '--context', 'project'])).toMatchObject({ exitCode: 0 });
    const installUser = await run(['plugin', 'install', 'dual/app', '--scope', 'user', '--target', 'generic', '--target', 'claude', '--yes']);
    expect(installUser, JSON.stringify(installUser)).toMatchObject({ exitCode: 0 });
    const installProject = await run(['plugin', 'install', 'dual/app', '--scope', 'project', '--target', 'generic', '--target', 'claude', '--yes']);
    expect(installProject, JSON.stringify(installProject)).toMatchObject({ exitCode: 0 });
    expect(await run(['plugin', 'install', 'probe/probe-cmd', '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });

    // Force incomplete visibility: unrelated source removed + claude native state unreadable.
    expect(await run(['source', 'remove', 'probe', '--yes'])).toMatchObject({ exitCode: 0 });
    const userStaticSkill = path.join(isolation.layout.homeDir, '.agents/skills/static-user/SKILL.md');
    const sentinel = '---\nname: static-user\ndescription: fixture\n---\nStatic user skill\nLOCAL USER EDIT\n';
    await fs.writeFile(userStaticSkill, sentinel, 'utf8');
    failClaudeObserve = true;

    const projectSet = await run(['plugin', 'config', 'set', 'dual/app', 'mode', '--context', 'project', '--value-json', '"v2"', '--apply', '--yes']);
    expect(projectSet, JSON.stringify(projectSet)).toMatchObject({ exitCode: 0, payload: { status: 'success' } });
    const appliedNodes = (projectSet.payload.data.apply.nodeResults as Array<{ pluginId: string; target: string; scope: string; execution: string }>)
      .map((node) => `${node.pluginId}@${node.target}/${node.scope}:${node.execution}`);
    expect(appliedNodes).toEqual(['dual/app@generic/project:applied']);
    expect(await fs.readFile(userStaticSkill, 'utf8')).toBe(sentinel);
    expect(await fs.readFile(path.join(cwd, '.agents/skills/app-skill/SKILL.md'), 'utf8')).toContain('"v2"');

    // Explicit empty applyTargets (excluding native) under degraded visibility must still refresh generic.
    const explicitEmptyNative = await withResolvedConfigPlugin({
      selector: 'dual/app', cliVersion: '1.0.0', env,
      consume: ({ plugin, catalogReadScope }) => applyPluginConfigWrite({
        plugin, scope: 'project', context: 'project', cwd, env, nativeCliRunner,
        rebuildRuntime: { catalogReadScope },
        apply: true, applyTargets: [], request: { updates: { mode: 'v3' } },
      }),
    });
    expect(explicitEmptyNative.overallState).toBe('succeeded');
    expect(explicitEmptyNative.apply.state).toBe('succeeded');
    expect(await fs.readFile(path.join(cwd, '.agents/skills/app-skill/SKILL.md'), 'utf8')).toContain('"v3"');
    expect(await fs.readFile(userStaticSkill, 'utf8')).toBe(sentinel);
  }, 45_000);
});
