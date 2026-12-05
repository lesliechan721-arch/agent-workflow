import path from 'node:path';

import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from '../../src/index.js';
import { createEmptyPreferences, setTargets, writePreferences } from '../../src/intent/deployment-preferences.js';
import { executeRecovery, prepareRecovery } from '../../src/lifecycle/operation.js';
import { executeRecoveryPreApply } from '../../src/lifecycle/scoped-delivery.js';
import { createAwPluginRequirementsReceipt, readPluginManifest } from '../../src/utils/manifest.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { resolveCatalogOperationContext } from '../../src/utils/catalog-operation-context.js';
import { readPluginConfigStore, resolvePluginConfigStorePath, writePluginConfigStore } from '../../src/utils/plugin-config.js';
import { applyPluginConfig, preparePluginConfigApply, disposePluginConfigApply } from '../../src/utils/plugin-config-write.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { createCommandExecutionContext } from '../../src/commands/runtime.js';
import { PlatformRebuildSession } from '../../src/commands/rebuild-platform-integration.js';
import { getAgentPluginAdapter } from '../../src/platforms/registry.js';
import { getDeploymentLayout } from '../../src/platforms/layout.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { deriveConfirmation } from '../../src/lifecycle/confirmation.js';
import { createCliExecutionContext } from '../../src/commands/runtime.js';
import { createTuiControllerDependencies } from '../../src/tui/controller-runtime.js';

const targets = ['antigravity', 'cursor', 'opencode', 'pi', 'generic'] as const;
type FixtureTarget = (typeof targets)[number];
const sessions: PlatformRebuildSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose()));
});

async function fixture(platforms: FixtureTarget[], dependency = false, options: { trustedPi?: boolean; requiredValue?: boolean } = {}) {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  const env = isolation.env;
  await git(cwd, ['init', '--quiet']);
  const piAgentRoot = resolvePlatformConfigRoot('pi', { cwd, env });
  if (platforms.includes('pi') && options.trustedPi !== false) {
    await fs.outputJson(path.join(piAgentRoot, 'trust.json'), { [await fs.realpath(cwd)]: true });
  }
  const sourceRoot = path.join(cwd, 'catalog');
  const trace = path.join(cwd, 'pre-apply.jsonl');
  const fail = path.join(cwd, 'fail-cursor');
  const names = dependency ? ['provider', 'consumer', 'independent'] : ['demo'];
  const bin = path.join(cwd, 'native-bin');
  const versions = { agy: 'Antigravity 1.3.4', 'cursor-agent': 'Cursor Agent 2026.11.05-86047df',
    opencode: 'opencode 2.0.0', pi: 'Pi coding agent 1.5.0' };
  for (const name of Object.keys(versions)) await fs.outputFile(path.join(bin, `${name}${process.platform === 'win32' ? '.exe' : ''}`), '', { mode: 0o755 });
  env.PATH = [bin, path.dirname(process.execPath), ...(process.platform === 'win32'
    ? [path.join(env.SystemRoot ?? 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'])].join(path.delimiter);
  const nativeCliRunner = async (call: NativeCliInvocation) => {
    if (call.args.includes('--version')) return { exitCode: 0, stdout: versions[path.basename(call.command).replace(/\.exe$/u, '') as keyof typeof versions] ?? '', stderr: '' };
    if (path.basename(call.command).replace(/\.exe$/u, '') !== 'pi') throw new Error('Unexpected fixture native command.');
    const projectTrusted = (await fs.readJson(path.join(piAgentRoot, 'trust.json')).catch(() => ({})))[await fs.realpath(call.cwd)] === true;
    if (call.args[0] === 'list') {
      const groups: string[] = [];
      for (const [title, root] of [['User', piAgentRoot], ...(projectTrusted ? [['Project', path.join(call.cwd, '.pi')]] : [])]) {
        const settings = await fs.readJson(path.join(root!, 'settings.json')).catch(() => ({}));
        if (settings.packages?.length) groups.push(`${title} packages:\n${settings.packages.map((source: string) =>
          `  ${source}\n    ${path.resolve(root!, source)}`).join('\n')}`);
      }
      return { exitCode: 0, stdout: `${groups.join('\n\n') || 'No packages installed.'}\n`, stderr: '' };
    }
    if (!['install', 'remove'].includes(call.args[0]!)) throw new Error('Unexpected fixture native mutation.');
    if (call.args.includes('--local') && !projectTrusted) return { exitCode: 1, stdout: '', stderr: 'Project is not trusted.' };
    const source = call.args.filter((arg) => !arg.startsWith('--')).at(-1)!;
    const settingsPath = call.args.includes('--local') ? path.join(call.cwd, '.pi/settings.json') : path.join(piAgentRoot, 'settings.json');
    const settings = await fs.readJson(settingsPath).catch(() => ({}));
    const packages = (settings.packages ?? []).filter((entry: string) => entry !== source);
    if (call.args[0] === 'install') packages.push(source);
    await fs.outputJson(settingsPath, { ...settings, packages });
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const runtime = () => {
    const context = { ...createCommandExecutionContext({ env, nativeCliRunner }), platformRebuildSession: undefined as PlatformRebuildSession | undefined };
    context.platformRebuildSession = new PlatformRebuildSession(context);
    sessions.push(context.platformRebuildSession);
    return context;
  };
  for (const name of names) {
    const root = path.join(sourceRoot, 'plugins', name);
    await fs.outputFile(path.join(root, 'scripts/pre-apply.mjs'), [
      "import fs from 'node:fs';",
      'const context=JSON.parse(fs.readFileSync(0,"utf8"));',
      `fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(context)+"\\n");`,
      `if(fs.existsSync(${JSON.stringify(fail)})&&context.target.platform==='cursor'&&context.plugin.name!=="consumer"&&context.plugin.name!=="independent")process.exit(23);`,
    ].join('\n'));
    await fs.outputFile(path.join(root, 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: PreApply hook fixture.\n---\nUse ${name}.\n`);
    await fs.outputFile(path.join(root, 'skills', name, 'README.md'), `Use ${name}.\n`);
  }
  await createDependencyCatalogSnapshotFixture(sourceRoot, names.map((name) => ({ name,
    ...(name === 'consumer' ? { dependencies: ['provider'] } : {}),
    configureManifest: (manifest) => {
      manifest.platforms = platforms;
      manifest.skills = './skills';
      delete manifest.extensions;
      manifest.scripts = { preApply: { path: './scripts/pre-apply.mjs' } };
      manifest.config = { schemaVersion: 5, fields: { value: { type: 'number', default: 7 },
        ...(options.requiredValue ? { requiredValue: { type: 'string', required: true } } : {}) },
        platforms: Object.fromEntries(platforms.map((platform) => [platform, {
          fields: { value: { type: 'string', default: `default-${platform}` } },
        }])) };
    },
  })));
  const entries = [];
  for (const name of names) {
    const root = path.join(sourceRoot, 'plugins', name);
    const plugin = await readPluginManifest(root, { mode: 'bundle' });
    for (const platform of platforms) await fs.outputJson(path.join(root, platform, 'skills', name, 'aw-plugin-requirements.json'),
      createAwPluginRequirementsReceipt({ name, version: '1.0.0' }, plugin.manifest.requires?.aw.capabilities ?? []));
    entries.push(await createCatalogManifestV7Entry(plugin, root));
  }
  const catalogPath = path.join(sourceRoot, 'catalog-manifest.json');
  await fs.writeJson(catalogPath, { ...await fs.readJson(catalogPath), entries: entries.sort((left, right) => left.name.localeCompare(right.name)) });
  const snapshot = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ env, expectedDigest: snapshot.digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] } });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const operation = await resolveCatalogOperationContext({ sourceIds: ['team'], env });
  const source = operation.catalog.sources[0]!.resolution!;
  const plugin = { ...await readPluginManifest(path.join(source.rootDir, 'plugins', names[0]!), { mode: 'bundle' }),
    sourceId: 'team', sourceIdentity: source.sourceIdentity, catalogLogicalIdentity: source.logicalIdentity,
    pluginId: `team/${names[0]}` };
  const store = { sourceId: 'team', sourceIdentity: source.sourceIdentity, logicalIdentity: source.logicalIdentity,
    pluginName: names[0]!, scope: 'user' as const, cwd, env };
  await setTargets({ cwd, env, scope: 'user' }, platforms);
  const run = async (args: string[]) => {
    const io = createCapturedCliIo();
    const context = { ...runtime(), cwd, interactive: false, io: io.io };
    const exitCode = await runCli(['plugin', ...args, '--json'], context);
    return { exitCode, value: JSON.parse(io.readStdout()) };
  };
  const outputs = new Map<string, string>();
  for (const platform of platforms) for (const name of names) {
    const adapter = getAgentPluginAdapter(platform);
    const ctx = { cwd, env, runner: nativeCliRunner };
    const identity = { sourceId: 'team', sourceIdentity: source.sourceIdentity, pluginId: `team/${name}`, version: '1.0.0' };
    const resolved = await adapter.resolve(ctx, { plugin: identity, scope: { kind: 'project', projectRoot: cwd }, operation: 'ensure',
      discovery: await adapter.discover(ctx), recoveryCandidates: [] });
    expect(resolved.bindings, JSON.stringify(resolved)).toHaveLength(1);
    const layout = await getDeploymentLayout(ctx, resolved.bindings[0]!);
    outputs.set(`${platform}/${name}`, platform === 'generic' ? path.join(layout.packageRoot, name)
      : path.join(layout.packageRoot, 'skills', name));
  }
  const output = (platform: FixtureTarget, name = names[0]!) => outputs.get(`${platform}/${name}`)!;
  const events = async () => await fs.pathExists(trace)
    ? (await fs.readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { cwd, env, piAgentRoot, trace, fail, plugin, store, run, output, events, runtime };
}

describe('Native and generic preApply execution', () => {
  it('shows the installed Portable target and its hook when reviewing a configuration change in the TUI', async () => {
    const f = await fixture(['generic']);
    expect((await f.run(['install', 'team/demo', '--scope', 'project', '--yes'])).exitCode).toBe(0);
    await writePluginConfigStore({ ...f.store, platform: 'generic', values: { value: 'old' } });
    const tui = createTuiControllerDependencies(createCliExecutionContext({
      cwd: f.cwd, env: f.env, nativeCliRunner: f.runtime().nativeCliRunner, interactive: false,
    }));
    const review = await tui.captureEvidence({ kind: 'configSave', pluginId: 'team/demo', scope: 'user',
      context: 'project', platform: 'generic', apply: true, updates: { value: 'new' },
      changes: [{ key: 'value', title: 'value', before: 'old', after: 'new' }] });
    expect(review.config?.noEffectiveChange).not.toBe(true);
    expect(review.config?.affectedTargets).toEqual([{ pluginName: 'demo', platform: 'generic', scope: 'project' }]);
    expect(review.config?.preApplyAuthorization).toContainEqual(expect.objectContaining({
      pluginId: 'team/demo', platform: 'generic', scope: 'project',
    }));
  });
  // Test Value Gate: a structurally invalid layer must not hide any installed
  // Portable consumer or its preApply scope in either TUI preparation path.
  it.each(['fresh', 'session'] as const)('keeps Portable impact and hook authorization in %s Review for damaged JSON', async (mode) => {
    const f = await fixture(['generic']);
    expect((await f.run(['install', 'team/demo', '--scope', 'project', '--yes'])).exitCode).toBe(0);
    const storePath = resolvePluginConfigStorePath(f.store);
    await fs.outputFile(storePath, '{invalid json');
    const tui = createTuiControllerDependencies(createCliExecutionContext({
      cwd: f.cwd, env: f.env, nativeCliRunner: f.runtime().nativeCliRunner, interactive: false,
    }));
    const signal = new AbortController().signal;
    await tui.loadStatus(signal);
    const review = (intent: Parameters<typeof tui.captureEvidence>[0]) => mode === 'session'
      ? tui.prepareReviewEvidence!(intent, signal, () => undefined)
      : tui.captureEvidence(intent);
    const before = await f.events();
    const save = { kind: 'configSave', pluginId: 'team/demo', scope: 'user', context: 'project',
      platform: 'generic', apply: true, updates: { value: 'new' },
      changes: [{ key: 'value', title: 'value', before: 'old', after: 'new' }] } as const;
    const reset = await review({ kind: 'configReset', pluginId: 'team/demo', scope: 'user', context: 'project', platform: 'generic' });
    const saveEvidence = await review({ ...save, changes: [...save.changes] });
    const batchEvidence = await review({ kind: 'configSaveBatch', pluginId: 'team/demo', context: 'project', apply: true,
      groups: [{ scope: 'user', platform: 'generic', updates: { value: 'new' }, changes: [...save.changes] }] });
    expect.soft(reset.config).toMatchObject({ impactState: 'unknown',
      affectedTargets: [{ platform: 'generic', scope: 'project' }] });
    for (const config of [saveEvidence.config, batchEvidence.configBatch?.groups[0]?.config]) {
      expect.soft(config).toMatchObject({ impactState: 'unknown',
        affectedTargets: [{ pluginName: 'demo', platform: 'generic', scope: 'project' }],
        preApplyAuthorization: [expect.objectContaining({ pluginId: 'team/demo', platform: 'generic', scope: 'project' })] });
    }
    // Reset is save-only in the TUI. Showing impact cannot grant script authorization.
    expect(reset.config?.preApplyAuthorization).toBeUndefined();
    expect(await f.events()).toEqual(before);
    expect(await fs.readFile(storePath, 'utf8')).toBe('{invalid json');
  }, 30_000);

  // Test Value Gate: the first page read after a successful TUI apply must not
  // contradict new external requirements, exclusions, or the saved config.
  it.each(['intent', 'exclusion', 'config'] as const)('reads externally changed %s on the first TUI refresh after apply', async (change) => {
    const f = await fixture(['opencode'], change === 'intent', { requiredValue: change === 'config' });
    const pluginId = f.plugin.pluginId!;
    if (change === 'config') await writePluginConfigStore({ ...f.store, values: { requiredValue: 'initial' } });
    const installed = await f.run(['install', pluginId, '--scope', 'project', '--yes']);
    expect(installed.exitCode, JSON.stringify(installed.value)).toBe(0);
    const tui = createTuiControllerDependencies(createCliExecutionContext({
      cwd: f.cwd, env: f.env, nativeCliRunner: f.runtime().nativeCliRunner, interactive: false,
    }));
    const signal = new AbortController().signal;
    await tui.loadStatus(signal);
    const intent = { kind: 'configSave', pluginId, scope: 'user', context: 'project',
      platform: 'opencode', apply: true, updates: { value: 'applied' } } as const;
    const evidence = await tui.captureEvidence(intent);
    const applied = await tui.executeIntent(intent, evidence);
    expect(applied, JSON.stringify(applied)).toMatchObject({ configWrite: 'succeeded', apply: { state: 'succeeded' } });

    if (change === 'intent') {
      const other = await f.run(['install', 'team/independent', '--scope', 'project', '--yes']);
      expect(other.exitCode, JSON.stringify(other.value)).toBe(0);
    } else if (change === 'exclusion') {
      await writePreferences({ ...f.store }, {
        ...createEmptyPreferences(), targets: ['opencode'], exclusions: [{ plugin: pluginId, target: 'opencode' }],
      });
    } else {
      await writePluginConfigStore({ ...f.store, values: {} });
    }
    const status = (await tui.loadStatus(signal)).scopedRecovery!.project!;
    if (change === 'intent') {
      expect(status.existingTargets).toContainEqual(expect.objectContaining({ pluginId: 'team/independent',
        agent: 'opencode', scope: 'project' }));
    } else {
      const target = status.inventory!.find((entry) => entry.pluginId === pluginId)!.targetResults
        .find((entry) => entry.agent === 'opencode' && entry.scope === 'project');
      if (change === 'exclusion') expect(target).toMatchObject({ satisfaction: 'excluded' });
      else expect(target).toMatchObject({ blockers: expect.arrayContaining([expect.objectContaining({ code: 'requiredConfigMissing' })]) });
    }
  }, 30_000);

  // Test Value Gate: a broken saved value can hide Portable hooks from ordinary preparation.
  // An unconfirmed repair must preserve its bytes; a confirmed repair must deliver its new value.
  it('confirms the existing Generic project hook before repairing an invalid profile', async () => {
    const f = await fixture(['generic']);
    expect((await f.run(['install', 'team/demo', '--scope', 'project', '--yes'])).exitCode).toBe(0);
    await writePluginConfigStore({ ...f.store, platform: 'generic', values: { value: 999 } });
    const args = ['config', 'set', 'team/demo', 'value', '--context', 'project', '--platform', 'generic',
      '--value-json', '"repaired"', '--apply'];
    const before = await f.events();
    const denied = await f.run(args);
    expect(denied.value, JSON.stringify(denied.value)).toMatchObject({ status: 'blocked', data: { confirmation: {
      required: true, provided: false, effects: expect.arrayContaining([expect.objectContaining({ code: 'runPreApply',
        subject: { pluginId: 'team/demo', target: 'generic', scope: 'project' } })]),
    } } });
    expect((await readPluginConfigStore({ ...f.store, platform: 'generic' })).values).toEqual({ value: 999 });
    expect(await f.events()).toEqual(before);
    const repaired = await f.run([...args, '--yes']);
    expect(repaired.exitCode, JSON.stringify(repaired.value)).toBe(0);
    expect(repaired.value).toMatchObject({ status: 'success', data: { configWrite: 'succeeded', apply: { state: 'succeeded' } } });
    const events = await f.events();
    expect(events).toHaveLength(before.length + 1);
    expect(events.at(-1)).toMatchObject({ target: { platform: 'generic', scope: 'project' }, config: { values: { value: 'repaired' } } });
  }, 30_000);

  // Test Value Gate: repairing missing required configuration still requires hook confirmation,
  // but the old missing value must not prevent a valid repair of an existing deployment.
  it('confirms the Generic project hook before filling a missing required value', async () => {
    const f = await fixture(['generic'], false, { requiredValue: true });
    await writePluginConfigStore({ ...f.store, values: { requiredValue: 'initial' } });
    const installed = await f.run(['install', 'team/demo', '--scope', 'project', '--yes']);
    expect(installed.exitCode, JSON.stringify(installed.value)).toBe(0);
    expect((await f.run(['config', 'reset', 'team/demo', '--yes'])).exitCode).toBe(0);
    const args = ['config', 'set', 'team/demo', 'requiredValue', '--context', 'project',
      '--value-json', '"repaired"', '--apply'];
    const before = await f.events();
    const denied = await f.run(args);
    expect(denied.value, JSON.stringify(denied.value)).toMatchObject({ status: 'blocked', data: { confirmation: {
      required: true, provided: false, effects: expect.arrayContaining([expect.objectContaining({ code: 'runPreApply',
        subject: { pluginId: 'team/demo', target: 'generic', scope: 'project' } })]),
    } } });
    expect((await readPluginConfigStore(f.store)).values).toEqual({});
    expect(await f.events()).toEqual(before);
    const repaired = await f.run([...args, '--yes']);
    expect(repaired.exitCode, JSON.stringify(repaired.value)).toBe(0);
    expect(repaired.value).toMatchObject({ status: 'success', data: { configWrite: 'succeeded', apply: { state: 'succeeded' } } });
    const events = await f.events();
    expect(events).toHaveLength(before.length + 1);
    expect(events.at(-1)).toMatchObject({ target: { platform: 'generic', scope: 'project' },
      config: { values: { requiredValue: 'repaired' } } });
  }, 30_000);

  // Test Value Gate: an explicit reset can recover an unreadable store using schema defaults;
  // Unconfirmed reset leaves damaged bytes untouched; confirmed reset still authorizes the hook.
  it('confirms the Generic project hook before resetting unreadable JSON', async () => {
    const f = await fixture(['generic']);
    const installed = await f.run(['install', 'team/demo', '--scope', 'project', '--yes']);
    expect(installed.exitCode, JSON.stringify(installed.value)).toBe(0);
    const storePath = resolvePluginConfigStorePath(f.store);
    await fs.outputFile(storePath, '{invalid json');
    const args = ['config', 'reset', 'team/demo', '--context', 'project', '--apply'];
    const before = await f.events();
    const denied = await f.run(args);
    expect(denied.value, JSON.stringify(denied.value)).toMatchObject({ status: 'blocked', data: { confirmation: {
      required: true, provided: false, effects: expect.arrayContaining([expect.objectContaining({ code: 'deletePluginConfig' })]),
    } } });
    expect(await fs.readFile(storePath, 'utf8')).toBe('{invalid json');
    expect(await f.events()).toEqual(before);
    const repaired = await f.run([...args, '--yes']);
    expect(repaired.exitCode, JSON.stringify(repaired.value)).toBe(0);
    expect(repaired.value).toMatchObject({ status: 'success', data: { configWrite: 'succeeded', apply: { state: 'succeeded' } } });
    expect(repaired.value.data.confirmation).toMatchObject({ provided: true, effects: expect.arrayContaining([
      expect.objectContaining({ code: 'runPreApply', subject: { pluginId: 'team/demo', target: 'generic', scope: 'project' } }),
    ]) });
    expect(await fs.pathExists(storePath)).toBe(false);
    const events = await f.events();
    expect(events).toHaveLength(before.length + 1);
    expect(events.at(-1)).toMatchObject({ target: { platform: 'generic', scope: 'project' },
      config: { values: { value: 'default-generic' } } });
  }, 30_000);

  // Test Value Gate: each target must use its compiled profile, require explicit script authorization,
  // and run the real process once after Review without allowing status to repeat it.
  it.each(targets)('authorizes %s and runs its actual platform profile once', async (platform) => {
    const f = await fixture([platform]);
    await writePluginConfigStore({ ...f.store, values: { value: 7 } });
    await writePluginConfigStore({ ...f.store, platform, values: { value: `stored-${platform}` } });
    const rejected = await f.run(['install', 'team/demo', '--scope', 'project']);
    expect(rejected.exitCode).toBe(3);
    expect(rejected.value, JSON.stringify(rejected.value)).toMatchObject({ command: 'plugin.install', status: 'blocked', data: {
      confirmation: { required: true, provided: false, effects: [expect.objectContaining({ code: 'runPreApply' })] },
      changes: { requirements: 'none', outputs: 'none' },
    }, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]) });
    expect(await fs.pathExists(f.output(platform))).toBe(false);
    expect(await f.events()).toEqual([]);
    const preparedRuntime = f.runtime();
    const plan = await prepareRecovery('install', ['team/demo'], {
      scope: 'project', cwd: f.cwd, env: f.env, context: 'project', cliVersion: '1.0.0', targets: [platform],
    }, preparedRuntime);
    expect(deriveConfirmation({ kind: 'lifecycle', plans: [plan] }).effects).toContainEqual(expect.objectContaining({ code: 'runPreApply',
      subject: { pluginId: 'team/demo', target: platform, scope: 'project' } }));
    expect(await f.events()).toEqual([]);
    const applied = await withAwHomeMutationLock({ env: f.env, action: async (token) => {
      const runtime = { ...preparedRuntime, awHomeMutationToken: token, preApplyConfirmed: true,
        preApplyExecutionCache: new Map<string, Promise<void>>() };
      const child = plan.joint!.children.find((entry) => entry.options.scope === 'project')!;
      expect(await executeRecoveryPreApply(child, 'team/demo', platform, runtime)).toBeUndefined();
      expect(await fs.pathExists(f.output(platform))).toBe(false);
      expect(await f.events()).toHaveLength(1);
      return executeRecovery(plan, { yes: true, runtime });
    } });
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    expect(await fs.pathExists(f.output(platform))).toBe(true);
    expect(await f.events()).toEqual([expect.objectContaining({
      target: { kind: 'host', platform, scope: 'project', projectRoot: f.cwd }, config: { values: { value: `stored-${platform}` } },
    })]);
    const status = await f.run(['status', '--context', 'project']);
    if (platform === 'generic') {
      expect(status.exitCode, JSON.stringify(status.value)).toBe(0);
    } else {
      expect(status.exitCode, JSON.stringify(status.value)).toBe(0);
      expect(status.value).toMatchObject({ command: 'plugin.status', status: 'success', data: {
        context: 'project', targetCounts: { unit: 'target', ready: 1, blocked: 0, unconfirmed: 0 },
        allSatisfied: true, inSync: true,
      } });
      expect(status.value.data.inventory).toContainEqual(expect.objectContaining({ pluginId: 'team/demo',
        targetResults: expect.arrayContaining([expect.objectContaining({ target: platform, requirementScope: 'project', summary: 'ready',
          own: expect.objectContaining({ deployments: expect.arrayContaining([expect.objectContaining({
            platformObservation: expect.objectContaining({ after: expect.objectContaining({
            package: 'present', components: expect.arrayContaining([expect.objectContaining({ id: 'skill:demo', presence: 'present' })]),
            consumers: expect.arrayContaining([expect.objectContaining({ load: expect.stringMatching(/^(?:unknown|not-observed)$/u) })]),
          }) }) })]) }) })]) }));
      if (platform === 'antigravity') {
        expect(status.value.data.inventory).toContainEqual(expect.objectContaining({
          targetResults: expect.arrayContaining([expect.objectContaining({ target: 'antigravity', requirementScope: 'project', summary: 'ready',
            own: expect.objectContaining({ deployments: [expect.objectContaining({
              observationStatus: 'observed',
              installedComponents: [expect.objectContaining({ id: 'skill:demo', presence: 'present' })],
              platformObservation: expect.objectContaining({ after: expect.objectContaining({
                registration: 'not-applicable', nativeIdentity: expect.objectContaining({ route: 'antigravity-directory' }),
                consumers: expect.arrayContaining([expect.objectContaining({ activation: 'unknown', load: 'unknown' })]),
              }) }),
            })] }),
          })]),
        }));
      } else if (platform === 'pi') {
        expect(status.value.data.inventory).toContainEqual(expect.objectContaining({
          targetResults: expect.arrayContaining([expect.objectContaining({ target: 'pi',
            own: expect.objectContaining({ deployments: expect.arrayContaining([expect.objectContaining({
              platformObservation: expect.objectContaining({ after: expect.objectContaining({
                registration: 'present', configuration: expect.objectContaining({ activation: 'enabled' }),
                consumers: expect.arrayContaining([expect.objectContaining({ activation: 'unknown', load: 'not-observed' })]),
              }) }),
            })]) }),
          })]),
        }));
      } else if (platform === 'opencode') {
        expect(status.value.diagnostics).toContainEqual(expect.objectContaining({ code: 'opencodeNativeObservationRequired', severity: 'warning' }));
      } else {
        expect(status.value.diagnostics).toEqual([]);
      }
    }
    expect(await f.events()).toHaveLength(1);
  }, 30_000);

  // Pi 1.5 ignores all project settings before trust, including package Skills.
  // Native rejection must retain the published source without granting trust or inventing native state.
  it('keeps an untrusted Pi install partial and reports the same policy in read-only status', async () => {
    const f = await fixture(['pi'], false, { trustedPi: false });
    const installed = await f.run(['install', 'team/demo', '--scope', 'project', '--yes']);
    expect(installed.exitCode, JSON.stringify(installed.value)).toBe(4);
    expect(installed.value.data.nodeResults).toContainEqual(expect.objectContaining({ target: 'pi', execution: 'partial',
      deploymentReceipts: expect.arrayContaining([expect.objectContaining({
        effects: expect.arrayContaining([expect.objectContaining({ status: 'applied', mutation: 'confirmed' })]),
        after: expect.objectContaining({ package: 'present', registration: 'unknown',
          configuration: expect.objectContaining({ activation: 'absent' }),
          consumers: expect.arrayContaining([expect.objectContaining({ activation: 'unknown', load: 'not-observed' })]) }),
        unmet: expect.arrayContaining([expect.objectContaining({ componentId: 'skill:demo' })]),
      })]),
    }));
    const skill = await fs.readFile(path.join(f.output('pi'), 'SKILL.md'));
    expect(skill.toString()).toContain('Use demo.');
    expect(await fs.pathExists(path.join(f.cwd, '.pi/settings.json'))).toBe(false);
    expect(await fs.pathExists(path.join(f.piAgentRoot, 'trust.json'))).toBe(false);
    const status = await f.run(['status', '--context', 'project']);
    expect([3, 4], JSON.stringify(status.value)).toContain(status.exitCode);
    expect([false, null]).toContain(status.value.data.allSatisfied);
    expect(status.value.data.targetCounts.ready).toBe(0);
    expect(status.value.data.inventory).toContainEqual(expect.objectContaining({
      targetResults: expect.arrayContaining([expect.objectContaining({ target: 'pi',
        own: expect.objectContaining({ deployments: expect.arrayContaining([expect.objectContaining({
          platformObservation: expect.objectContaining({ after: expect.objectContaining({
            registration: 'unknown', configuration: expect.objectContaining({ activation: 'absent' }),
            consumers: expect.arrayContaining([expect.objectContaining({ activation: 'unknown' })]),
          }) }),
        })]) }),
      })]),
    }));
    expect(await fs.readFile(path.join(f.output('pi'), 'SKILL.md'))).toEqual(skill);
    expect(await f.events()).toHaveLength(1);
  }, 30_000);

  // Test Value Gate: a real exit 23 must prevent the provider and its consumer from publishing while
  // another platform and independent targets still complete; shared providers must not run twice.
  it('blocks failed Native providers and consumers while independent targets continue', async () => {
    const f = await fixture(['cursor', 'opencode'], true);
    await fs.outputFile(f.fail, 'fail cursor');
    const result = await f.run(['install', 'team/consumer', 'team/independent', '--scope', 'project', '--yes']);
    expect(result.exitCode).toBe(4);
    expect(result.value.data.allSatisfied).not.toBe(true);
    // The Native result wraps the script exit and blocks the dependent install.
    expect(result.value.data.nodeResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'team/provider', target: 'cursor', execution: 'failed',
        blockerCodes: expect.arrayContaining(['preApplyFailed']) }),
      expect.objectContaining({ pluginId: 'team/consumer', target: 'cursor', execution: 'not-run',
        blockerCodes: expect.arrayContaining(['dependencyInstallFailed']) }),
      expect.objectContaining({ pluginId: 'team/independent', target: 'cursor', execution: 'applied' }),
      expect.objectContaining({ pluginId: 'team/consumer', target: 'opencode', execution: 'applied' }),
    ]));
    expect(await fs.pathExists(f.output('cursor', 'provider'))).toBe(false);
    expect(await fs.pathExists(f.output('cursor', 'consumer'))).toBe(false);
    expect(await fs.pathExists(f.output('cursor', 'independent'))).toBe(true);
    expect(await fs.pathExists(f.output('opencode', 'consumer'))).toBe(true);
    const events = (await f.events()).map((event) => `${event.plugin.name}/${event.target.platform}`);
    expect(events.sort()).toEqual(['consumer/opencode', 'independent/cursor', 'independent/opencode', 'provider/cursor', 'provider/opencode']);
  }, 30_000);

  // Test Value Gate: independent config apply must Review the Native script and preserve an existing output
  // when the authorized script fails, without running a second save or losing its restore channel.
  it('reviews Native config apply authorization and preserves the installed output on script failure', async () => {
    const f = await fixture(['cursor']);
    const installed = await f.run(['install', 'team/demo', '--scope', 'project', '--yes']);
    expect(installed.exitCode, JSON.stringify(installed.value)).toBe(0);
    const file = path.join(f.output('cursor'), 'SKILL.md');
    const before = await fs.readFile(file);
    const options = { plugin: f.plugin, scope: 'user' as const, context: 'project' as const,
      platform: 'cursor' as const, cwd: f.cwd, env: f.env, cliVersion: '1.0.0' };
    const reviewed = await preparePluginConfigApply({ ...options, rebuildRuntime: f.runtime() });
    expect(reviewed.preApplyAuthorization, JSON.stringify({ authorization: reviewed.preApplyAuthorization,
      plan: reviewed.plan?.receipt })).toContainEqual(expect.objectContaining({
      pluginId: 'team/demo', platform: 'cursor', scope: 'project',
    }));
    await disposePluginConfigApply(reviewed.plan);
    expect((await applyPluginConfig({ ...options, rebuildRuntime: f.runtime() })).apply.error?.code).toBe('preApplyAuthorizationRequired');
    expect(await f.events()).toHaveLength(1);
    await fs.outputFile(f.fail, 'fail cursor');
    const result = await applyPluginConfig({ ...options, rebuildRuntime: f.runtime(), preApplyConfirmed: true, sharedNativeApplyConfirmed: true });
    expect(result).toMatchObject({ configWrite: 'notStarted', overallState: 'partial' });
    // Native config apply wraps the real exit 23 with its stable preApply failure code.
    expect(result.apply.targetResults).toContainEqual(expect.objectContaining({ state: 'failed', errorCode: 'preApplyFailed' }));
    expect(await fs.readFile(file)).toEqual(before);
    expect(await f.events()).toHaveLength(2);
  }, 30_000);
});
