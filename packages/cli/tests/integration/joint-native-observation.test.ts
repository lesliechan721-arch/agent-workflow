import os from 'node:os';
import path from 'node:path';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import fs from 'fs-extra';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { addRequirements } from '../../src/commands/intent-command.js';
import { getAgentPluginAdapter } from '../../src/platforms/registry.js';
import { executeRecovery, prepareRecovery, runRecovery } from '../../src/lifecycle/operation.js';
import type { DebugLogger } from '../../src/output/model.js';
import { NativeCliError, type NativeCliRunner } from '../../src/utils/native-cli.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog } from '../helpers/write-command-fixture.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { installNativeTestDiscovery, isolateCodexAppDiscoveryQueries } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { runCliEntry } from '../helpers/cli-entry.js';

// Test Value Gate: the retry may restore the same version evidence, but unknown or changed evidence must block writes.
it.each(['transient timeout', 'persistent timeout', 'version change'] as const)('rechecks a Codex Project plan after %s during version discovery', async (scenario) => {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  await fs.ensureDir(path.join(cwd, '.git'));
  const source = path.join(cwd, 'codex-version-catalog');
  await createNativeDependencyCatalog(source, [{ name: 'review', configureManifest(manifest) {
    delete manifest.skills;
    manifest.extensions = { agents: [{ name: 'reviewer', description: 'Reviews changes.', prompt: 'Review the work.' }] };
  } }]);
  const config = await readCatalogSourcesConfigSnapshot(isolation.env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env: isolation.env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env: isolation.env });
  const codex = await createCodexNativeTestRuntime(isolation, '0.167.0');
  const bin = path.join(cwd, 'codex-entry');
  await fs.outputFile(path.join(bin, process.platform === 'win32' ? 'codex.EXE' : 'codex'), 'controlled entry', { mode: 0o755 });
  isolateCodexAppDiscoveryQueries();
  const env = { ...isolation.env, PATH: bin, AW_NATIVE_CLI_TIMEOUT_MS: undefined };
  await setTargets({ cwd, env, scope: 'user' }, ['codex']);
  const platform = vi.spyOn(os, 'platform').mockReturnValue('win32');
  const architecture = vi.spyOn(os, 'arch').mockReturnValue('arm64');
  const lifecycle = getAgentPluginAdapter('codex').lifecycle;
  const execute = lifecycle.execute;
  let inLifecycle = false;
  // Inject only during lifecycle execution after simulating a discovery-invalidating
  // boundary (onMutation('all')) so execution must re-probe client version fresh.
  const execution = vi.spyOn(lifecycle, 'execute').mockImplementation(async (...args) => {
    args[0].onMutation?.('all');
    inLifecycle = true;
    try { return await execute(...args); }
    finally { inLifecycle = false; }
  });
  onTestFinished(() => { platform.mockRestore(); architecture.mockRestore(); execution.mockRestore(); });
  const versionProbes: Array<{ command: string; args: string[]; cwd?: string; timeout?: number }> = [];
  const nativeCliRunner: NativeCliRunner = async (request) => {
    if (inLifecycle && request.args.at(-1) === '--version') {
      const { command, args, cwd, timeoutMs } = request;
      versionProbes.push({ command, args, cwd, timeout: timeoutMs });
      if (versionProbes.length === 1 || scenario === 'persistent timeout') {
        throw new NativeCliError({ invocation: request, exitCode: 124, stdout: '', stderr: '', reason: 'timeout' });
      }
      if (scenario === 'version change') {
        return { exitCode: 0, stdout: 'codex-cli 0.168.0', stderr: '' };
      }
    }
    return codex.nativeCliRunner(request);
  };
  const result = await runCliEntry(['plugin', 'install', 'team/review', '--scope', 'project', '--context', 'project', '--target', 'codex', '--yes', '--json'], {
    cwd, env, nativeCliRunner,
  });
  type Diagnostic = { code: string; message: string; detail?: { reasonCode?: string } };
  const receipt = result.parseJsonStdout<{ diagnostics: Diagnostic[];
    data: { nodeResults: Array<{ execution: string; blockerCodes: string[];
      deploymentReceipts?: Array<{ diagnostics: Diagnostic[]; effects: Array<{ diagnostics: Diagnostic[] }> }> }> } }>();
  const targets = receipt.data.nodeResults.map(({ execution, blockerCodes }) => ({ execution, blockerCodes }));
  if (scenario === 'transient timeout') {
    expect(targets).toEqual([{ execution: 'applied', blockerCodes: [] }]);
    expect(result.exitCode).toBe(0);
  } else {
    expect(targets.map(({ execution }) => execution)).toEqual(['failed']);
    expect(targets[0]?.blockerCodes).toContain('operationPlanStale');
    const stale = (diagnostics: Diagnostic[]) => diagnostics.filter(({ code }) => code === 'operationPlanStale')
      .map(({ code, message, detail }) => ({ code, message, reason: detail?.reasonCode }));
    const deployments = receipt.data.nodeResults.flatMap(({ deploymentReceipts }) => deploymentReceipts ?? []);
    const reasons = { top: stale(receipt.diagnostics), deployment: stale(deployments.flatMap(({ diagnostics }) => diagnostics)),
      effects: stale(deployments.flatMap(({ effects }) => effects.flatMap(({ diagnostics }) => diagnostics))) };
    for (const [layer, diagnostics] of Object.entries(reasons)) {
      expect(diagnostics, layer).toContainEqual({ code: 'operationPlanStale', reason: 'clientDiscoveryChanged',
        message: 'The deployment evidence changed. Prepare and confirm a new operation.' });
    }
    expect(await fs.pathExists(path.join(cwd, '.codex', 'agents'))).toBe(false);
  }
  expect(versionProbes).toHaveLength(2);
  expect(versionProbes[0]?.timeout).toBe(5_000);
  expect(versionProbes[1]).toEqual(versionProbes[0]);
});

async function claudeCatalog(names = ['first'], platforms: Array<'claude' | 'codex'> = ['claude'],
  dynamic: boolean | readonly string[] = false, latePlatform?: 'codex', commandPlugins: readonly string[] = []) {
  const isolation = getCurrentSourceTestIsolation();
  const claude = await createClaudeNativeTestRuntime(isolation);
  const cwd = isolation.layout.fixtureCwd;
  const env = { ...isolation.env, PATH: claude.binRoot };
  const source = path.join(cwd, 'joint-native-source');
  const renders = (name: string) => typeof dynamic === 'boolean' ? dynamic : dynamic.includes(name);
  for (const name of commandPlugins) {
    await fs.outputFile(path.join(source, 'plugins', name, 'commands', 'run.mjs'), 'console.log("ok");\n');
  }
  for (const name of names.filter(renders)) {
    await fs.outputFile(path.join(source, 'plugins', name, 'scripts', 'render.mjs'), `
      import fs from 'node:fs/promises';
      const context = JSON.parse(await fs.readFile(process.env.AW_PLUGIN_CONTEXT));
      if (context.surface === 'agent-plugin') {
        const late = context.platform === ${JSON.stringify(latePlatform ?? null)};
        if (${name === 'slow'} || late) {
          const firstBuild = ${JSON.stringify(path.join(cwd, 'first-target-built'))};
          while (!await fs.access(firstBuild).then(() => true, () => false)) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        if (late) {
          await new Promise((resolve) => setTimeout(resolve, 180));
          const action = await fs.readFile(${JSON.stringify(path.join(cwd, 'late-renderer-action'))}, 'utf8').catch(() => '');
          if (action === 'changed activation') {
            const settingsPath = ${JSON.stringify(path.join(claude.claudeHome, 'settings.json'))};
            const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
            for (const id of Object.keys(settings.enabledPlugins)) settings.enabledPlugins[id] = false;
            await fs.writeFile(settingsPath, JSON.stringify(settings));
          }
          await fs.writeFile(${JSON.stringify(path.join(cwd, 'late-platform-rendered'))}, '');
          if (action === 'failed renderer') process.exit(23);
        }
        await fs.writeFile(${JSON.stringify(path.join(cwd, 'rendered-' + name))}, '');
        console.log(JSON.stringify({version: 3, components: [], unmet: [], omitted: []}));
      }
    `);
  }
  const buildCatalog = (dynamicVersion: string) => createNativeDependencyCatalog(source, names.map((name) => ({ name, configureManifest: (manifest) => {
    manifest.platforms = platforms;
    if (commandPlugins.includes(name)) {
      manifest.command = normalizePluginCommand({
        sourceDir: './commands',
        mode: 'static',
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
      }, manifest);
    }
    if (renders(name)) {
      manifest.version = dynamicVersion;
      manifest.artifacts = { configKeys: [] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
    }
  } })));
  await buildCatalog('1.0.0');
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const options = { cwd, env, context: 'user' as const, scope: 'user' as const, cliVersion: '1.0.0', yes: true };
  await setTargets(options, platforms);
  return { claude, options, buildCatalog };
}

it.each([
  { label: 'skill-only', disable: true, commandPlugins: [] as string[] },
  { label: 'skill-only steady', disable: false, commandPlugins: [] as string[] },
  { label: 'host+command', disable: true, commandPlugins: ['plug-keep'] },
])('checks a retained Claude target after a dynamic upgrade readback ($label)', async ({ disable, commandPlugins }) => {
  const { claude, options, buildCatalog } = await claudeCatalog(['plug-keep', 'plug-dyn'], ['claude'], ['plug-dyn'], undefined, commandPlugins);
  const plugins = ['team/plug-keep', 'team/plug-dyn'];
  expect(await runRecovery('install', plugins, options, claude.runtime)).toMatchObject({ ok: true });
  await buildCatalog('1.1.0');
  await syncCatalogSourceGeneration({ ...options, sourceId: 'team', impactConfirmed: true });

  let phase: 'upgrade' | 'readback' | 'observed' = 'upgrade';
  const nativeCliRunner: NativeCliRunner = async (request) => {
    const output = await claude.nativeCliRunner(request);
    if (!claude.isClaudeInvocation(request)) return output;
    const [, action, id] = request.args.slice(request.args.indexOf('plugin'));
    if (phase === 'upgrade' && (action === 'install' || action === 'update') && id === 'plug-dyn@aw-team') {
      phase = 'readback';
    } else if (phase === 'readback' && action === 'list') {
      // The readback has already captured the enabled sibling.
      if (disable) {
        const settingsPath = path.join(claude.claudeHome, 'settings.json');
        const settings = await fs.readJson(settingsPath);
        expect(settings.enabledPlugins['plug-keep@aw-team']).toBe(true);
        settings.enabledPlugins['plug-keep@aw-team'] = false;
        await fs.writeJson(settingsPath, settings);
      }
      phase = 'observed';
    }
    return output;
  };
  const receipt = await withAwHomeMutationLock({ env: options.env, tracksWrites: true,
    action: (token) => runRecovery('sync', plugins, options, {
      nativeCliRunner, awHomeMutationToken: token, prepareLockedExecution: true,
    }),
  });
  const keep = receipt.targetResults.find((target) => target.pluginId === 'team/plug-keep');
  expect(phase).toBe('observed');
  expect({ ok: receipt.ok, allSatisfied: receipt.allSatisfied, execution: keep?.execution,
    blockers: keep?.blockers.map(({ code }) => code) }).toMatchObject(disable ? {
    ok: false, allSatisfied: false, execution: 'failed', blockers: expect.arrayContaining(['operationPlanStale']),
  } : { ok: true, allSatisfied: true, execution: 'no-op', blockers: [] });
  expect(receipt.targetResults).toContainEqual(expect.objectContaining({ pluginId: 'team/plug-dyn', execution: 'applied' }));
}, 30_000);

it.each(['command failure', '4097 marketplace records'] as const)('preserves the verified Claude install after %s in its final marketplace query', async (scenario) => {
  const { claude, options } = await claudeCatalog();
  let finalRead = false;
  const result = await runCliEntry(['plugin', 'install', 'team/first', '--scope', 'user', '--context', 'user', '--target', 'claude', '--yes', '--json'], {
    ...options, debugLogger: { log(event) {
      if (event.data?.name === 'recovery.status' && event.data.phase === 'start') finalRead = true;
    } },
    nativeCliRunner: async (request) => {
      if (!finalRead || !claude.isClaudeInvocation(request) || request.args.slice(-4).join(' ') !== 'plugin marketplace list --json') {
        return claude.nativeCliRunner(request);
      }
      if (scenario === 'command failure') return { exitCode: 1, stdout: '', stderr: 'controlled failure' };
      const root = path.parse(options.cwd).root;
      const rows = Array.from({ length: 4097 }, (_, index) =>
        ({ name: `marketplace-${index}`, source: 'directory', path: path.join(root, String(index)) }));
      return { exitCode: 0, stdout: JSON.stringify(rows), stderr: '' };
    },
  });
  expect(result.exitCode).toBe(4);
  expect(result.parseJsonStdout()).toMatchObject({ status: 'partial', data: { remainingTargets: [],
    changes: { requirements: 'changed', outputs: 'changed' },
    nodeResults: [expect.objectContaining({ pluginId: 'team/first', target: 'claude', scope: 'user', execution: 'applied',
      postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) }),
    })] },
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'statusUnavailable',
      detail: { reasonCode: 'nativeMarketplaceUnconfirmed' } })]),
    nextActions: [expect.objectContaining({ argv: ['aw', 'plugin', 'status', '--context', 'user', '--json'] })] });
});

// Test Value Gate: real joint Review must reject drift from its ordinary
// observations through the baseline and final independent checks.
it.each([
  'activation before baseline', 'activation after baseline', 'client version before baseline',
] as const)('shares ordinary Claude observations and detects %s within one joint preparation', async (change) => {
  const { claude, options } = await claudeCatalog();
  const selectors = ['team/first'];
  const installed = await runRecovery('install', selectors, options, claude.runtime);
  expect(installed, JSON.stringify(installed)).toMatchObject({ ok: true, targetResults: [{ execution: 'applied', content: 'satisfied' }] });
  const registrations = Object.entries((await fs.readJson(claude.installedPath)).plugins) as Array<[string, [{ installPath: string }]]>;
  const [pluginId, [registration]] = registrations[0]!;
  const skill = path.join(registration.installPath, 'skills', 'first-skill', 'SKILL.md');
  const skillBytes = await fs.readFile(skill, 'utf8');
  const installedBytes = await fs.readFile(claude.installedPath, 'utf8');

  claude.nativeCliRunner.mockClear();
  const invocations = (command: string) => claude.nativeCliRunner.mock.calls.flatMap(([request]) => {
    const args = request.args.slice(-command.split(' ').length).join(' ');
    return claude.isClaudeInvocation(request) && args === command ? [request] : [];
  });
  let inFirstBuild = false;
  let firstBuildFinished = false;
  let freshClientProbe = false;
  let activeVersion = '2.1.292 (Claude Code)';
  let disabled = false;
  let ordinaryReads: number[] | undefined;
  const buildInventories: Array<{ cwd: string; enabled: boolean }> = [];
  const debugLogger: DebugLogger = { log(event) {
    if (event.type !== 'performance:stage' || !event.data || !('name' in event.data)) return;
    if (event.data.name === 'dependency.plan' && !firstBuildFinished) {
      ordinaryReads = ['--version', 'plugin marketplace list --json', 'plugin list --json'].map((command) => invocations(command).length);
      inFirstBuild = true;
    }
    if (event.data.name === 'target.build') { firstBuildFinished = true; inFirstBuild = false; }
  } };
  const nativeCliRunner: NativeCliRunner = async (request) => {
    const output = await claude.nativeCliRunner(request);
    if (!claude.isClaudeInvocation(request)) return output;
    if (request.args.at(-1) === '--version') {
      if (inFirstBuild) {
        freshClientProbe = true;
        if (change === 'client version before baseline') activeVersion = '2.1.300 (Claude Code)';
      }
      return { ...output, stdout: activeVersion };
    }
    if (request.args.slice(-3).join(' ') !== 'plugin list --json') return output;
    const check = inFirstBuild && freshClientProbe;
    if (check && (change === 'activation before baseline' || change === 'activation after baseline' && buildInventories.length)) disabled = true;
    const entries = JSON.parse(output.stdout) as Array<{ id: string; enabled: boolean }>;
    const entry = entries.find((row) => row.id === pluginId)!;
    if (disabled) entry.enabled = false;
    if (check) buildInventories.push({ cwd: request.cwd!, enabled: entry.enabled });
    return { ...output, stdout: JSON.stringify(entries) };
  };
  const signal = new AbortController().signal;
  const plan = await prepareRecovery('install', selectors, { ...options, signal }, { nativeCliRunner, debugLogger });
  try {
    expect(ordinaryReads).toEqual([1, 1, 1]);
    expect(plan.receipt.targetResults[0]?.blockers.map(({ code }) => code)).toContain('operationPlanStale');
    expect(buildInventories.map(({ enabled }) => enabled)).toEqual(change === 'activation after baseline' ? [true, false]
      : change === 'activation before baseline' ? [false] : []);
    const inventories = invocations('plugin list --json').map(({ cwd }) => cwd!);
    expect(inventories.slice(1, 1 + buildInventories.length)).toEqual(buildInventories.map(({ cwd }) => cwd));
    expect(new Set(inventories.slice(0, 1 + buildInventories.length)).size).toBe(1 + buildInventories.length);
    expect(await Promise.all(inventories.map((directory) => fs.pathExists(directory)))).toEqual(inventories.map(() => false));
    expect(plan.receipt.outputsMayHaveChanged).toBe(false);
    expect(await fs.readFile(skill, 'utf8')).toBe(skillBytes);
    expect(await fs.readFile(claude.installedPath, 'utf8')).toBe(installedBytes);
  } finally {
    await plan.context.dispose();
  }
}, 30_000);

// A peer renderer can invalidate every inventory. The two checks after rendering belong to the whole group.
it.each(['steady', 'changed at seal'] as const)('checks its Claude baseline and seal after both real renderers (%s)', async (version) => {
  const names = ['fast', 'slow'];
  const { claude, options } = await claudeCatalog(names, ['claude'], true);
  const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(2);
  onTestFinished(() => parallelism.mockRestore());
  const completedAtProbe: number[] = [];
  const nativeCliRunner: NativeCliRunner = async (request) => {
    const output = await claude.nativeCliRunner(request);
    if (!claude.isClaudeInvocation(request) || request.args.at(-1) !== '--version') return output;
    const markers = await Promise.all(names.map((name) => fs.pathExists(path.join(options.cwd, 'rendered-' + name))));
    completedAtProbe.push(markers.filter(Boolean).length);
    return version === 'changed at seal' && completedAtProbe.length >= 3
      ? { ...output, stdout: '2.1.300 (Claude Code)' } : output;
  };
  const debugLogger: DebugLogger = { async log(event) {
    if (event.type === 'performance:stage' && event.data?.name === 'target.build') {
      await fs.outputFile(path.join(options.cwd, 'first-target-built'), '');
    }
  } };
  const plan = await prepareRecovery('install', names.map((name) => `team/${name}`), options, { nativeCliRunner, debugLogger });
  try {
    const blockers = plan.receipt.targetResults.flatMap((row) => row.blockers.map(({ code }) => code));
    if (version === 'steady') {
      expect(blockers).toEqual([]);
      expect(completedAtProbe).toEqual([0, 2, 2]);
    } else {
      expect(blockers).toContain('operationPlanStale');
      expect(completedAtProbe.slice(0, 3)).toEqual([0, 2, 2]);
    }
  } finally { await plan.context.dispose(); }
}, 30_000);

// Direct single sync combines the adjacent post-render checks, detects client
// version drift after its renderer script invalidates discovery, and reuses that
// post-render verified discovery into locked execution without re-probing --version.
it.each(['steady', 'changed at seal'] as const)('seals a direct locked single sync without a duplicate post-render wave (%s)', async (scenario) => {
  const { claude, options, buildCatalog } = await claudeCatalog(['first'], ['claude'], true);
  expect(await runRecovery('install', ['team/first'], options, claude.runtime)).toMatchObject({ ok: true });
  await buildCatalog('1.1.0');
  await syncCatalogSourceGeneration({ ...options, sourceId: 'team', impactConfirmed: true });
  const marker = path.join(options.cwd, 'rendered-first');
  await fs.remove(marker);
  const installedBefore = await fs.readFile(claude.installedPath, 'utf8');
  let phase = 'prepare';
  const versions: Array<{ phase: string; rendered: boolean }> = [];
  const debugLogger: DebugLogger = { log(event) {
    if (event.type !== 'performance:stage' || event.data?.phase !== 'start') return;
    if (event.data.name === 'recovery.locked.demand') phase = 'execute';
    if (event.data.name === 'recovery.status') phase = 'final';
  } };
  const nativeCliRunner: NativeCliRunner = async (request) => {
    const output = await claude.nativeCliRunner(request);
    if (!claude.isClaudeInvocation(request) || request.args.at(-1) !== '--version') return output;
    const rendered = await fs.pathExists(marker);
    versions.push({ phase, rendered });
    return rendered && scenario === 'changed at seal' && phase === 'prepare'
      ? { ...output, stdout: '2.1.300 (Claude Code)' } : output;
  };
  const result = await runCliEntry(['plugin', 'sync', 'team/first', '--context', 'user', '--yes', '--json'],
    { ...options, nativeCliRunner, debugLogger });
  expect(versions.filter((version) => version.phase === 'prepare').map((version) => version.rendered)).toEqual([false, true]);
  if (scenario === 'steady') {
    expect(result.exitCode, result.stdout).toBe(0);
    // Same-lock execution reuses the post-render verified discovery without a redundant --version probe.
    expect(versions.filter((version) => version.phase === 'execute')).toEqual([]);
  } else {
    expect(result.exitCode, result.stdout).not.toBe(0);
    expect(result.stdout).toContain('operationPlanStale');
    expect(await fs.readFile(claude.installedPath, 'utf8')).toBe(installedBefore);
  }
}, 30_000);

// Independent same-scope host groups must not seal between a sibling's script
// launch and cleanup. The final pre-write observation is still independent.
it.each(['steady', 'changed activation', 'failed renderer'] as const)('takes the direct sync seal after the last renderer on a sibling host (%s)', async (scenario) => {
  const { claude, options, buildCatalog } = await claudeCatalog(['first'], ['claude', 'codex'], true, 'codex');
  const codex = await createCodexNativeTestRuntime({ env: options.env, layout: { fixtureCwd: options.cwd } }, '0.167.0');
  isolateCodexAppDiscoveryQueries();
  const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(2);
  onTestFinished(() => parallelism.mockRestore());
  const first = path.join(options.cwd, 'first-target-built');
  const late = path.join(options.cwd, 'late-platform-rendered');
  await fs.outputFile(first, '');
  const runner: NativeCliRunner = (request) => claude.isClaudeInvocation(request)
    ? claude.nativeCliRunner(request) : codex.nativeCliRunner(request);
  expect(await runRecovery('install', ['team/first'], options, { nativeCliRunner: runner })).toMatchObject({ ok: true });
  await buildCatalog('1.1.0');
  await syncCatalogSourceGeneration({ ...options, sourceId: 'team', impactConfirmed: true });
  await fs.remove(first);
  await fs.remove(late);
  if (scenario !== 'steady') await fs.outputFile(path.join(options.cwd, 'late-renderer-action'), scenario);
  const settingsPath = path.join(claude.claudeHome, 'settings.json');
  const installedBefore = await fs.readFile(claude.installedPath, 'utf8');
  let preparing = true;
  const lateAtClaudeProbe: boolean[] = [];
  const debugLogger: DebugLogger = { async log(event) {
    if (event.type !== 'performance:stage') return;
    if (event.data?.name === 'target.build' && event.data.phase === 'success') await fs.outputFile(first, '');
    if (event.data?.name === 'recovery.locked.demand' && event.data.phase === 'start') preparing = false;
  } };
  const nativeCliRunner: NativeCliRunner = async (request) => {
    if (preparing && claude.isClaudeInvocation(request) && request.args.at(-1) === '--version') {
      lateAtClaudeProbe.push(await fs.pathExists(late));
    }
    return runner(request);
  };
  const result = await runCliEntry(['plugin', 'sync', 'team/first', '--context', 'user', '--yes', '--json'],
    { ...options, nativeCliRunner, debugLogger });
  expect(lateAtClaudeProbe).toEqual([false, true]);
  if (scenario === 'steady') expect(result.exitCode, result.stdout).toBe(0);
  else expect(result.exitCode, result.stdout).not.toBe(0);
  if (scenario === 'changed activation') {
    expect(result.stdout).toContain('operationPlanStale');
    const settings = await fs.readJson(settingsPath) as { enabledPlugins: Record<string, boolean> };
    expect(Object.values(settings.enabledPlugins)).toEqual([false]);
    expect(await fs.readFile(claude.installedPath, 'utf8')).toBe(installedBefore);
  }
}, 30_000);

// A renderer in User must not cause a second ordinary discovery in Project;
// both scopes still compare independently against post-render live evidence.
it.each([false, true])('captures ordinary evidence across scopes before rendering (drift=%s)', async (drift) => {
  const { claude, options } = await claudeCatalog(['user-render', 'project-static'], ['claude'], ['user-render']);
  await fs.ensureDir(path.join(options.cwd, '.git'));
  const user = await addRequirements({ ...options, scope: 'user', selectors: ['team/user-render'] });
  const project = await addRequirements({ ...options, scope: 'project', selectors: ['team/project-static'] });
  expect(user.errors).toEqual([]);
  expect(project.errors).toEqual([]);
  const probes: boolean[] = [];
  const marker = path.join(options.cwd, 'rendered-user-render');
  const runner: NativeCliRunner = async (request) => {
    const output = await claude.nativeCliRunner(request);
    if (!claude.isClaudeInvocation(request) || request.args.at(-1) !== '--version') return output;
    const rendered = await fs.pathExists(marker);
    probes.push(rendered);
    return rendered && drift ? { ...output, stdout: '2.1.300 (Claude Code)' } : output;
  };
  const plan = await prepareRecovery('sync', [], { ...options, scope: 'project', context: 'project', all: true },
    { nativeCliRunner: runner });
  try {
    expect(plan.receipt.targetResults.map(({ pluginId, scope }) => [pluginId, scope]))
      .toEqual([['team/user-render', 'user'], ['team/project-static', 'project']]);
    const projectTarget = plan.receipt.targetResults.find((target) => target.pluginId === 'team/project-static')!;
    if (drift) {
      expect(projectTarget.blockers.map(({ code }) => code)).toContain('operationPlanStale');
    } else {
      expect(plan.receipt.targetResults.flatMap(({ blockers }) => blockers)).toEqual([]);
      expect(probes).toEqual([false, true, true]);
    }
    expect(plan.receipt.outputsMayHaveChanged).toBe(false);
  } finally { await plan.context.dispose(); }
}, 30_000);

// Each native inventory describes every selected package. Its cost is per independent read window.
it('takes ordinary host evidence for the entire renderer group before starting its scripts', async () => {
  const names = Array.from({ length: 6 }, (_, index) => `render-${index}`);
  const { claude, options } = await claudeCatalog(names, ['claude'], true);
  const parallelism = vi.spyOn(os, 'availableParallelism').mockReturnValue(2);
  onTestFinished(() => parallelism.mockRestore());
  const renderedAtDiscovery: number[] = [];
  const nativeCliRunner: NativeCliRunner = async (request) => {
    if (claude.isClaudeInvocation(request) && request.args.at(-1) === '--version') {
      const markers = await Promise.all(names.map((name) => fs.pathExists(path.join(options.cwd, 'rendered-' + name))));
      renderedAtDiscovery.push(markers.filter(Boolean).length);
    }
    return claude.nativeCliRunner(request);
  };
  const plan = await prepareRecovery('install', names.map((name) => `team/${name}`), options, { nativeCliRunner });
  try {
    expect(plan.receipt.targetResults).toHaveLength(names.length);
    expect(plan.receipt.targetResults.flatMap(({ blockers }) => blockers)).toEqual([]);
    expect(renderedAtDiscovery).toEqual([0, names.length, names.length]);
  } finally { await plan.context.dispose(); }
}, 30_000);

// Each native inventory describes every selected package. Its cost is per independent read window.
it('shares three read windows for eleven selected plugins on Claude and Codex', async () => {
  const names = Array.from({ length: 11 }, (_, index) => `plugin-${index}`);
  const { claude, options } = await claudeCatalog(names, ['claude', 'codex']);
  const codex = await createCodexNativeTestRuntime({ env: options.env, layout: { fixtureCwd: options.cwd } }, '0.167.0');
  isolateCodexAppDiscoveryQueries();
  const nativeCliRunner: NativeCliRunner = (request) => claude.isClaudeInvocation(request)
    ? claude.nativeCliRunner(request) : codex.nativeCliRunner(request);
  const plan = await prepareRecovery('install', names.map((name) => `team/${name}`), options, { nativeCliRunner });
  try {
    expect(plan.receipt.targetResults).toHaveLength(names.length * 2);
    expect(plan.receipt.targetResults.flatMap(({ blockers }) => blockers)).toEqual([]);
    for (const args of ['--version', 'plugin marketplace list --json', 'plugin list --json']) {
      const reads = claude.nativeCliRunner.mock.calls.filter(([request]) => claude.isClaudeInvocation(request)
        && request.args.slice(-args.split(' ').length).join(' ') === args);
      expect(reads.length, args).toBe(3);
    }
    expect(codex.nativeCliRunner.mock.calls.filter(([request]) => request.args.includes('--version'))).toHaveLength(3);
    expect(codex.nativeCliRunner.mock.calls.filter(([request]) => request.args.includes('--marketplace')
      && request.args.includes('list'))).toHaveLength(3);
  } finally { await plan.context.dispose(); }
}, 30_000);

// Test Value Gate: known native plugin writes change inventory, not the client
// installation. Within one locked batch with no author scripts, verified discovery
// is probed once across preparation, execution writes, and final status.
it('shares verified discovery across locked preparation and confirmed Claude plugin writes', async () => {
  const names = ['first', 'second', 'third'];
  const { claude, options } = await claudeCatalog(names);
  let locked = false;
  let executing = false;
  const lockedVersions: string[] = [];
  const executionVersions: string[] = [];
  const nativeCliRunner: NativeCliRunner = async (request) => {
    if (claude.isClaudeInvocation(request) && request.args.at(-1) === '--version') {
      if (locked) lockedVersions.push(request.command);
      if (executing) executionVersions.push(request.command);
    }
    return claude.nativeCliRunner(request);
  };
  const receipt = await runRecovery('install', names.map((name) => `team/${name}`), options, {
    nativeCliRunner, debugLogger: { log(event) {
      if (event.data?.name === 'recovery.lock.wait' && event.data.phase === 'success') locked = true;
      if (event.data?.name === 'recovery.child.execute') executing = event.data.phase === 'start';
    } },
  });
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ ok: true, targetResults: names.map(() => ({
    execution: 'applied', content: 'satisfied',
  })) });
  const registrations = Object.keys((await fs.readJson(claude.installedPath)).plugins);
  expect(registrations).toHaveLength(names.length);
  expect(lockedVersions).toHaveLength(1);
  expect(executionVersions).toHaveLength(0);
}, 30_000);

// The marketplace command may change arbitrary plugins. Only its own registration transition is authorized.
it('rejects a peer activation that changes while Codex registers the shared marketplace', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  const source = path.join(cwd, 'peer-catalog');
  const names = ['first', 'second'];
  await createNativeDependencyCatalog(source, names.map((name) => ({ name })));
  const config = await readCatalogSourcesConfigSnapshot(isolation.env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env: isolation.env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env: isolation.env });
  const codex = await createCodexNativeTestRuntime(isolation, '0.167.0');
  isolateCodexAppDiscoveryQueries();
  const options = { cwd, env: isolation.env, context: 'user' as const, scope: 'user' as const, targets: ['codex' as const],
    cliVersion: '1.0.0', yes: true };
  await setTargets(options, ['codex']);
  let registered = false;
  let listedAfterRegistration = false;
  const addedPlugins: string[] = [];
  const nativeCliRunner: NativeCliRunner = async (request) => {
    const args = request.args.slice(request.args.indexOf('plugin'));
    const result = await codex.nativeCliRunner(request);
    if (args[1] === 'marketplace' && args[2] === 'add') registered = true;
    if (args[1] === 'add') addedPlugins.push(args[2]!);
    if (registered && args[1] === 'list' && args.includes('--marketplace')) {
      listedAfterRegistration = true;
      const marketplace = args[args.indexOf('--marketplace') + 1];
      return { ...result, stdout: JSON.stringify({ installed: names.map((name) => ({
        pluginId: `${name}@${marketplace}`, enabled: true, installed: true, version: '1.0.0',
      })), available: [] }) };
    }
    return result;
  };
  const receipt = await runRecovery('install', names.map((name) => `team/${name}`), options, { nativeCliRunner });
  expect(registered).toBe(true);
  expect(listedAfterRegistration).toBe(true);
  expect(addedPlugins).toEqual([]);
  expect(receipt.ok).toBe(false);
});

// Test Value Gate: non-available or failed discovery must never be negatively cached
// across windows of a locked NativeObservationBatch, and fail-fast invariants hold.
it('never negatively caches unavailable discovery and enforces locked status reuse invariants', async () => {
  const { createNativeObservationBatch } = await import('../../src/platforms/inspection-query.js');
  const { discoverPlatform } = await import('../../src/platforms/discovery.js');
  const { claude, options } = await claudeCatalog(['first'], ['claude']);
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
  let versionCalls = 0;
  const flakyRunner: NativeCliRunner = async (request) => {
    if (claude.isClaudeInvocation(request) && request.args.at(-1) === '--version') {
      versionCalls += 1;
      if (versionCalls === 1) return { exitCode: 1, stdout: '', stderr: 'transient probe failure' };
    }
    return claude.nativeCliRunner(request);
  };
  const batch = createNativeObservationBatch({
    phase: 'locked-execution',
    runner: flakyRunner,
    debugLogger: { log(event) { events.push({ type: event.type, data: event.data as Record<string, unknown> }); } },
  });
  try {
    const ordinaryCtx = batch.readContextFor('claude', 'ordinary', { cwd: options.cwd, env: options.env });
    const first = await discoverPlatform('claude', ordinaryCtx);
    expect(first.availability).not.toBe('available');
    expect(versionCalls).toBe(1);

    // Second window must re-probe because the first non-available outcome was evicted.
    const sealCtx = batch.readContextFor('claude', 'seal', { cwd: options.cwd, env: options.env });
    const second = await discoverPlatform('claude', sealCtx);
    expect(second.availability).toBe('available');
    expect(versionCalls).toBe(2);

    // Third window reuses the verified available discovery without another --version probe.
    const execCtx = batch.readContextFor('claude', 'execution', { cwd: options.cwd, env: options.env });
    const third = await discoverPlatform('claude', execCtx);
    expect(third.availability).toBe('available');
    expect(versionCalls).toBe(2);

    // invalidateAll clears shared discovery so the next probe runs fresh.
    const epochBefore = batch.platformWriteEpoch('claude');
    batch.invalidatePlatform('claude', 'inspect');
    expect(() => batch.readContextForStatus('claude', true, { cwd: options.cwd, env: options.env }, epochBefore))
      .toThrow('nativeObservationStatusPlatformWriteEpochAdvanced');

    batch.invalidateAll();
    const afterInvalidateCtx = batch.readContextFor('claude', 'ordinary', { cwd: options.cwd, env: options.env });
    const fourth = await discoverPlatform('claude', afterInvalidateCtx);
    expect(fourth.availability).toBe('available');
    expect(versionCalls).toBe(3);

    expect(events.some((e) => e.type === 'native.discovery.evictNonAvailable' && e.data?.platform === 'claude')).toBe(true);
    expect(events.some((e) => e.type === 'native.discovery.reuseShared' && e.data?.platform === 'claude')).toBe(true);
  } finally {
    await batch.dispose();
  }
  expect(() => batch.readContextForStatus('claude', false, { cwd: options.cwd, env: options.env }))
    .toThrow('nativeObservationBatchDisposed');

  const previewBatch = createNativeObservationBatch({ phase: 'unlocked-preview', runner: flakyRunner });
  try {
    expect(() => previewBatch.readContextForStatus('claude', false, { cwd: options.cwd, env: options.env }))
      .toThrow('nativeObservationStatusReuseRequiresLockedExecution');
  } finally {
    await previewBatch.dispose();
  }
});

// Test Value Gate: P2a reuses execution inventory only for unchanged platforms in
// recovery.status while mutated platforms re-read live inventory and report status faults.
it('reuses unchanged platform inventory in recovery.status while re-reading mutated platforms', async () => {
  const { claude, options } = await claudeCatalog(['first'], ['claude', 'codex']);
  const codex = await createCodexNativeTestRuntime({ env: options.env, layout: { fixtureCwd: options.cwd } }, '0.167.0');
  isolateCodexAppDiscoveryQueries();
  const baseRunner: NativeCliRunner = (request) => claude.isClaudeInvocation(request)
    ? claude.nativeCliRunner(request) : codex.nativeCliRunner(request);
  // Install first on both Claude and Codex.
  expect(await runRecovery('install', ['team/first'], options, { nativeCliRunner: baseRunner })).toMatchObject({ ok: true });
  // Disable Codex only so sync mutates Codex while leaving Claude unchanged.
  const codexConfig = path.join(options.env.CODEX_HOME!, 'config.toml');
  await fs.writeFile(codexConfig, (await fs.readFile(codexConfig, 'utf8')).replace(/enabled\s*=\s*true/gu, 'enabled = false'));

  let inFinalStatus = false;
  const finalClaudeLists: string[][] = [];
  const finalCodexLists: string[][] = [];
  const reusedPlatforms: string[] = [];
  const runner: NativeCliRunner = async (request) => {
    if (inFinalStatus) {
      if (claude.isClaudeInvocation(request) && request.args.includes('list')) finalClaudeLists.push(request.args);
      if (!claude.isClaudeInvocation(request) && request.args.includes('list')) finalCodexLists.push(request.args);
    }
    return baseRunner(request);
  };
  const result = await runCliEntry(['plugin', 'sync', 'team/first', '--context', 'user', '--yes', '--json'], {
    ...options,
    nativeCliRunner: runner,
    debugLogger: {
      log(event) {
        if (event.type === 'performance:stage' && event.data?.name === 'recovery.status' && event.data.phase === 'start') {
          inFinalStatus = true;
        }
        if (event.type === 'native.status.reuseUnchangedPlatform' && typeof event.data?.platform === 'string') {
          reusedPlatforms.push(event.data.platform);
        }
      },
    },
  });
  expect(result.exitCode, result.stdout).toBe(0);
  expect(reusedPlatforms).toEqual(['claude']);
  expect(finalClaudeLists).toEqual([]);
  expect(finalCodexLists.length).toBeGreaterThan(0);
}, 30_000);

// Test Value Gate: P3a/P3b skips target.build and redundant rendering for verified healthy
// static and deterministic dynamic/fragment targets during locked sync, while failing closed
// on --rebuild, fragment provider updates, and tampered installed outputs.
it('skips target.build for verified healthy static and dynamic/fragment sync while failing closed on drift or rebuild', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const claude = await createClaudeNativeTestRuntime(isolation);
  const cwd = isolation.layout.fixtureCwd;
  const env = { ...isolation.env, PATH: claude.binRoot };
  const source = path.join(cwd, 'p3a-source');
  const fragmentCounter = path.join(cwd, 'fragment-renders.log');
  await fs.outputFile(path.join(source, 'plugins', 'pure-static', 'skills', 'pure-skill', 'SKILL.md'),
    '---\nname: pure-skill\ndescription: Pure static.\n---\nhello\n');
  await fs.outputFile(path.join(source, 'plugins', 'pure-static', 'skills', 'pure-skill', 'README.md'), 'Pure.\n');
  const writeFragmentScript = (text: string) => fs.outputFile(path.join(source, 'plugins', 'frag-provider', 'scripts', 'fragments.mjs'), `
    import fs from 'node:fs';
    const req = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.appendFileSync(${JSON.stringify(fragmentCounter)}, ${JSON.stringify(text)} + '\\n');
    console.log(JSON.stringify({ schemaVersion: 1, fragments: Object.fromEntries(req.requests.map(({ id }) => [id, { text: ${JSON.stringify(text)} }])) }));
  `);
  await writeFragmentScript('dynamic-fragment');
  await fs.outputFile(path.join(source, 'plugins', 'frag-provider', 'skills', 'prov-skill', 'SKILL.md'),
    '---\nname: prov-skill\ndescription: Provider.\n---\nprov\n');
  await fs.outputFile(path.join(source, 'plugins', 'frag-provider', 'skills', 'prov-skill', 'README.md'), 'Prov.\n');
  await fs.outputFile(path.join(source, 'plugins', 'frag-consumer', 'skills', 'cons-skill', 'SKILL.md'),
    '---\nname: cons-skill\ndescription: Consumer.\n---\n{{aw.fragment:body}}\n');
  await fs.outputFile(path.join(source, 'plugins', 'frag-consumer', 'skills', 'cons-skill', 'README.md'), 'Cons.\n');
  const buildCatalog = () => createNativeDependencyCatalog(source, [
    { name: 'pure-static', configureManifest(manifest) { manifest.platforms = ['claude']; } },
    { name: 'frag-provider', configureManifest(manifest) {
      manifest.platforms = ['claude'];
      manifest.fragmentProviders = { body: {} };
      manifest.scripts = { fragments: { render: { runner: 'node', path: './scripts/fragments.mjs' } } };
    } },
    { name: 'frag-consumer', dependencies: ['frag-provider'], configureManifest(manifest) {
      manifest.platforms = ['claude'];
      manifest.fragments = { body: { plugin: 'frag-provider', provider: 'body' } };
    } },
  ]);
  await buildCatalog();
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  await setTargets({ cwd, env, scope: 'user' }, ['claude']);

  const installRes = await runCliEntry(['plugin', 'install', 'team/pure-static', 'team/frag-consumer', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: claude.nativeCliRunner });
  expect(installRes.exitCode, installRes.stdout).toBe(0);

  // 1) Pure static sync-noop skips target.build completely and emits skipStaticHealthyBuild.
  const staticEvents: string[] = [];
  let staticTargetBuilds = 0;
  const staticSync = await runCliEntry(['plugin', 'sync', 'team/pure-static', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'target.build') staticTargetBuilds += 1;
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') staticEvents.push(String(event.data?.pluginId));
    } },
  });
  expect(staticSync.exitCode, staticSync.stdout).toBe(0);
  expect(staticTargetBuilds).toBe(0);
  expect(staticEvents).toEqual(['team/pure-static']);
  expect(staticSync.parseJsonStdout()).toMatchObject({
    status: 'success',
    data: {
      changes: { outputs: 'none' },
      nodeResults: [expect.objectContaining({ pluginId: 'team/pure-static', target: 'claude', execution: 'no-op' })],
    },
  });

  // 2) --rebuild MUST NOT skip target.build even for a healthy plugin.
  let rebuildTargetBuilds = 0;
  const rebuildRes = await runCliEntry(['plugin', 'sync', 'team/pure-static', '--rebuild', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'target.build') rebuildTargetBuilds += 1;
    } },
  });
  expect(rebuildRes.exitCode, rebuildRes.stdout).toBe(0);
  expect(rebuildTargetBuilds).toBeGreaterThan(0);

  // 3) Verified healthy dynamic/fragment consumer + provider skips target.build and fragment rendering (P3b).
  await fs.writeFile(fragmentCounter, '');
  let fragTargetBuilds = 0;
  const fragSkips: string[] = [];
  const fragSync = await runCliEntry(['plugin', 'sync', 'team/frag-consumer', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'target.build') fragTargetBuilds += 1;
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') fragSkips.push(String(event.data?.pluginId));
    } },
  });
  expect(fragSync.exitCode, fragSync.stdout).toBe(0);
  expect(fragTargetBuilds).toBe(0);
  expect(fragSkips.sort()).toEqual(['team/frag-consumer', 'team/frag-provider']);
  expect(await fs.readFile(fragmentCounter, 'utf8')).toBe('');

  // 3b) Updating the fragment provider script changes consumer inputDigest -> MUST fail closed and re-render.
  await writeFragmentScript('dynamic-fragment-v2');
  await buildCatalog();
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env, impactConfirmed: true });
  let fragUpdateBuilds = 0;
  const fragUpdateSkips: string[] = [];
  const fragUpdateSync = await runCliEntry(['plugin', 'sync', 'team/frag-consumer', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'target.build') fragUpdateBuilds += 1;
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') fragUpdateSkips.push(String(event.data?.pluginId));
    } },
  });
  expect(fragUpdateSync.exitCode, fragUpdateSync.stdout).toBe(0);
  expect(fragUpdateBuilds).toBeGreaterThan(0);
  expect(fragUpdateSkips).toEqual([]);
  expect(await fs.readFile(fragmentCounter, 'utf8')).toContain('dynamic-fragment-v2');
  const updatedInstalled = (await fs.readJson(claude.installedPath)).plugins as Record<string, Array<{ installPath: string }>>;
  const consInstallPath = Object.entries(updatedInstalled).find(([id]) => id.startsWith('frag-consumer@'))?.[1]?.[0]?.installPath;
  expect(await fs.readFile(path.join(consInstallPath!, 'skills', 'cons-skill', 'SKILL.md'), 'utf8')).toContain('dynamic-fragment-v2');

  // 4) Tampered installed static package MUST fail closed (not skip target.build) and repair output.
  const installedPlugins = (await fs.readJson(claude.installedPath)).plugins as Record<string, Array<{ installPath: string }>>;
  const pureInstallPath = Object.entries(installedPlugins).find(([id]) => id.startsWith('pure-static@'))?.[1]?.[0]?.installPath;
  expect(pureInstallPath).toBeTruthy();
  const tamperedSkill = path.join(pureInstallPath!, 'skills', 'pure-skill', 'SKILL.md');
  const beforeSkill = await fs.readFile(tamperedSkill, 'utf8');
  await fs.writeFile(tamperedSkill, `${beforeSkill}\ntampered\n`);
  let repairTargetBuilds = 0;
  const repairSkips: string[] = [];
  const repairSync = await runCliEntry(['plugin', 'sync', 'team/pure-static', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'target.build') repairTargetBuilds += 1;
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') repairSkips.push(String(event.data?.pluginId));
    } },
  });
  expect(repairSync.exitCode, repairSync.stdout).toBe(0);
  expect(repairTargetBuilds).toBeGreaterThan(0);
  expect(repairSkips).toEqual([]);
  expect(await fs.readFile(tamperedSkill, 'utf8')).toBe(beforeSkill);
}, 30_000);

// Test Value Gate (R1 F6): degraded discovery (available primary candidate plus
// secondary probe failure diagnostic) must be evicted from sharedDiscoveryCaches.
it('evicts available discovery carrying non-advisory diagnostics from sharedDiscoveryCaches', async () => {
  const { createNativeObservationBatch } = await import('../../src/platforms/inspection-query.js');
  const { discoverPlatform } = await import('../../src/platforms/discovery.js');
  const { claude, options } = await claudeCatalog(['first'], ['claude']);
  const extraBin = path.join(options.cwd, 'extra-claude-bin');
  const extraExec = path.join(extraBin, process.platform === 'win32' ? 'claude.exe' : 'claude');
  await fs.outputFile(extraExec, '#!/bin/sh\necho "2.1.292 (Claude Code)"\n', { mode: 0o755 });
  const env = { ...options.env, PATH: `${claude.binRoot}${path.delimiter}${extraBin}` };

  let extraProbeCount = 0;
  const runner: NativeCliRunner = async (request) => {
    if (request.command === await fs.realpath(extraExec) && request.args.at(-1) === '--version') {
      extraProbeCount += 1;
      if (extraProbeCount === 1) {
        return { exitCode: 1, stdout: '', stderr: 'transient secondary candidate failure' };
      }
      return { exitCode: 0, stdout: '2.1.292 (Claude Code)', stderr: '' };
    }
    return claude.nativeCliRunner(request);
  };

  const batch = createNativeObservationBatch({ phase: 'locked-execution', runner });
  try {
    const first = await discoverPlatform('claude', batch.readContextFor('claude', 'ordinary', { cwd: options.cwd, env }));
    expect(first.availability).toBe('available');
    expect(first.diagnostics.some((entry) => entry.code === 'clientProbeFailed')).toBe(true);
    expect(extraProbeCount).toBe(1);

    // Second window must re-probe because the degraded discovery was evicted.
    const second = await discoverPlatform('claude', batch.readContextFor('claude', 'seal', { cwd: options.cwd, env }));
    expect(second.availability).toBe('available');
    expect(second.diagnostics).toEqual([]);
    expect(extraProbeCount).toBe(2);

    // Third window reuses the clean available discovery without re-probing.
    const third = await discoverPlatform('claude', batch.readContextFor('claude', 'execution', { cwd: options.cwd, env }));
    expect(third.availability).toBe('available');
    expect(third.diagnostics).toEqual([]);
    expect(extraProbeCount).toBe(2);
  } finally {
    await batch.dispose();
  }
}, 30_000);

// Test Value Gate (R1 F3): unlocked Review -> Execute must reject client version
// drift on P3a static healthy no-op targets even when package bytes are unchanged.
it('rejects client version drift between unlocked Review and Execute for P3a static no-op targets', async () => {
  const { claude, options } = await claudeCatalog(['first'], ['claude']);
  expect(await runRecovery('install', ['team/first'], options, claude.runtime)).toMatchObject({ ok: true });

  let versionOutput = '2.1.292 (Claude Code)';
  const runner: NativeCliRunner = async (request) => {
    if (claude.isClaudeInvocation(request) && request.args.at(-1) === '--version') {
      return { exitCode: 0, stdout: versionOutput, stderr: '' };
    }
    return claude.nativeCliRunner(request);
  };

  const plan = await prepareRecovery('sync', ['team/first'], options, { nativeCliRunner: runner });
  try {
    const noopTarget = plan.joint?.children.flatMap((child) => child.staticHealthyNoopTargets ?? [])[0];
    expect(noopTarget).toBeDefined();
    expect(noopTarget?.clientProducts[0]?.version).toBe('2.1.292');
    versionOutput = '2.1.300 (Claude Code)';
    const receipt = await executeRecovery(plan, { yes: true, runtime: { nativeCliRunner: runner } });
    expect(receipt.ok).toBe(false);
    expect(receipt.blockers.map(({ code }) => code)).toContain('operationReviewStale');
  } finally {
    await plan.context.dispose();
  }
}, 30_000);

// Test Value Gate (R1 F1 & F2): when sync triggers specialTransitions (retiring a
// Project generic duplicate alongside a healthy static User pi target), the User
// noopChild must keep a neutral User executionCwd and settle via executeScopedRecovery.
it('settles healthy static User pi target with neutral cwd during Project specialTransitions sync', async () => {
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  await fs.ensureDir(path.join(cwd, '.git'));
  const source = path.join(cwd, 'p3a-transition-source');
  const skillDir = path.join(source, 'plugins', 'pure-static', 'skills', 'pure-static');
  await fs.outputFile(path.join(skillDir, 'SKILL.md'), '---\nname: pure-static\ndescription: Pure static.\n---\nUse pure static.\n');
  await fs.outputFile(path.join(skillDir, 'README.md'), 'Pure static.\n');
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'pure-static', configureManifest(manifest) { manifest.platforms = ['pi', 'generic']; manifest.skills = './skills'; delete manifest.extensions; } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(isolation.env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env: isolation.env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env: isolation.env });
  installNativeTestDiscovery({ platforms: ['pi'], executable: process.execPath });
  const piRoot = resolvePlatformConfigRoot('pi', { cwd, env: isolation.env });
  const piSettings = path.join(piRoot, 'settings.json');
  const piRunner: NativeCliRunner = async ({ args }) => {
    const reply = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' });
    const current = await fs.readJson(piSettings, { throws: false }).catch(() => null) ?? {};
    const packages: string[] = current.packages ?? [];
    if (args[0] === 'list') {
      return reply(packages.length ? ['User packages:',
        ...packages.flatMap((item) => [`  ${item}`, `    ${path.join(piRoot, item)}`]), ''].join('\n') : 'No packages installed.\n');
    }
    if (args[0] === 'install') {
      const installedPath = args.at(-1)!;
      const registration = path.relative(piRoot, installedPath).split(path.sep).join('/');
      await fs.outputJson(piSettings, { ...current, packages: [...new Set([...packages, registration])] });
      return reply(`Installed ${installedPath}`);
    }
    throw new Error(`Unexpected Pi args: ${JSON.stringify(args)}`);
  };
  await setTargets({ cwd, env: isolation.env, scope: 'user' }, ['pi', 'generic']);

  // Install in User scope first (pi + generic), then install a Project generic copy,
  // then drop the Project intent file so Project sync retires the extra Project generic
  // copy via specialTransitions while User pi stays a healthy static no-op.
  expect(await runRecovery('install', ['team/pure-static'],
    { cwd, env: isolation.env, context: 'user', scope: 'user', cliVersion: '1.0.0', yes: true },
    { nativeCliRunner: piRunner })).toMatchObject({ ok: true });
  expect(await runRecovery('install', ['team/pure-static'],
    { cwd, env: isolation.env, context: 'project', scope: 'project', targets: ['generic'], cliVersion: '1.0.0', yes: true },
    { nativeCliRunner: piRunner })).toMatchObject({ ok: true });
  await fs.remove(path.join(cwd, '.agent-workflows', 'plugin-intents.json'));

  const skipEvents: string[] = [];
  const syncRes = await runCliEntry(['plugin', 'sync', '--context', 'project', '--yes', '--json'], {
    cwd,
    env: isolation.env,
    nativeCliRunner: piRunner,
    debugLogger: { log(event) {
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') skipEvents.push(`${event.data?.target}:${event.data?.scope}`);
    } },
  });
  expect(syncRes.exitCode, syncRes.stdout).toBe(0);
  expect(skipEvents).toContain('pi:user');
  expect(syncRes.parseJsonStdout()).toMatchObject({
    status: 'success',
    data: {
      remainingTargets: [],
      nodeResults: expect.arrayContaining([
        expect.objectContaining({ pluginId: 'team/pure-static', target: 'pi', scope: 'user', execution: 'no-op' }),
      ]),
    },
  });
}, 30_000);

// Test Value Gate (R1 F4): checkFootprints must detect cross-platform subtree
// collisions involving a healthy static no-op target.
it('catches cross-platform subtree collisions between a P3a static no-op target and another native target', async () => {
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  const source = path.join(cwd, 'p3a-footprint-source');
  const skillDir = path.join(source, 'plugins', 'pure-static', 'skills', 'pure-static');
  await fs.outputFile(path.join(skillDir, 'SKILL.md'), '---\nname: pure-static\ndescription: Pure static.\n---\nUse pure static.\n');
  await fs.outputFile(path.join(skillDir, 'README.md'), 'Pure static.\n');
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'pure-static', configureManifest(manifest) { manifest.platforms = ['pi', 'opencode']; manifest.skills = './skills'; delete manifest.extensions; } },
  ]);
  const piDir = path.join(cwd, 'pi-agent');
  const nestedXdgConfigHome = path.join(piDir, 'aw-packages', 'aw-team-pure-static', 'nested-xdg');
  const env = { ...isolation.env, XDG_CONFIG_HOME: nestedXdgConfigHome, PI_CODING_AGENT_DIR: piDir };
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  installNativeTestDiscovery({ platforms: ['pi', 'opencode'], executable: process.execPath });
  const piRoot = resolvePlatformConfigRoot('pi', { cwd, env });
  const piSettings = path.join(piRoot, 'settings.json');
  const piRunner: NativeCliRunner = async ({ args }) => {
    const reply = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' });
    const current = await fs.readJson(piSettings, { throws: false }).catch(() => null) ?? {};
    const packages: string[] = current.packages ?? [];
    if (args[0] === 'list') {
      return reply(packages.length ? ['User packages:',
        ...packages.flatMap((item) => [`  ${item}`, `    ${path.join(piRoot, item)}`]), ''].join('\n') : 'No packages installed.\n');
    }
    if (args[0] === 'install') {
      const installedPath = args.at(-1)!;
      const registration = path.relative(piRoot, installedPath).split(path.sep).join('/');
      await fs.outputJson(piSettings, { ...current, packages: [...new Set([...packages, registration])] });
      return reply(`Installed ${installedPath}`);
    }
    throw new Error(`Unexpected Pi args: ${JSON.stringify(args)}`);
  };

  // Install healthy static Pi target first.
  await setTargets({ cwd, env, scope: 'user' }, ['pi']);
  expect(await runRecovery('install', ['team/pure-static'],
    { cwd, env, context: 'user', scope: 'user', cliVersion: '1.0.0', yes: true },
    { nativeCliRunner: piRunner })).toMatchObject({ ok: true });

  // Enable OpenCode alongside Pi: Pi takes P3a static no-op while OpenCode plans a build
  // whose packageRoot is nested INSIDE Pi's healthy static packageRoot. checkFootprints must block both.
  await setTargets({ cwd, env, scope: 'user' }, ['pi', 'opencode']);
  const plan = await prepareRecovery('sync', ['team/pure-static'],
    { cwd, env, context: 'user', scope: 'user', cliVersion: '1.0.0', yes: true },
    { nativeCliRunner: piRunner });
  try {
    expect(plan.joint?.children.some((child) => (child.staticHealthyNoopTargets?.length ?? 0) > 0)).toBe(true);
    const piTarget = plan.receipt.targetResults.find((entry) => entry.agent === 'pi');
    const opencodeTarget = plan.receipt.targetResults.find((entry) => entry.agent === 'opencode');
    expect(piTarget?.blockers.map(({ code }) => code)).toContain('artifactCollision');
    expect(opencodeTarget?.blockers.map(({ code }) => code)).toContain('artifactCollision');
  } finally {
    await plan.context.dispose();
  }
}, 30_000);

// Test Value Gate (R1 F5): P2a must not reuse Grok's pre-write inventory in
// recovery.status when Generic mutates in the same execution batch.
it('invalidates Grok status inventory reuse when Generic mutates in the same batch', async () => {
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  const source = path.join(cwd, 'p2a-grok-generic-source');
  const skillDir = path.join(source, 'plugins', 'first', 'skills', 'first');
  await fs.outputFile(path.join(skillDir, 'SKILL.md'), '---\nname: first\ndescription: First skill.\n---\nUse first.\n');
  await fs.outputFile(path.join(skillDir, 'README.md'), 'First skill.\n');
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'first', configureManifest(manifest) { manifest.platforms = ['grok', 'generic']; manifest.skills = './skills'; delete manifest.extensions; } },
  ]);
  const env = { ...isolation.env };
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath });
  const grokHost = resolvePlatformConfigRoot('grok', { cwd, env });

  const registered = new Map<string, { name: string; path: string; source: string }>();
  let inFinalStatus = false;
  let finalGrokInspectOrListCalls = 0;
  const reusedPlatforms: string[] = [];
  const grokRunner: NativeCliRunner = async ({ args }) => {
    const plugins = [...registered.values()];
    if (args.includes('--version')) return { exitCode: 0, stdout: 'grok 1.0.77', stderr: '' };
    if (args[0] === 'plugin' && args[1] === 'list') {
      if (inFinalStatus) finalGrokInspectOrListCalls += 1;
      return { exitCode: 0, stdout: JSON.stringify(plugins.map((plugin) =>
        ({ ...plugin, repo_key: `team-${plugin.name}`, version: '1.0.0', status: 'installed' }))), stderr: '' };
    }
    if (args[0] === 'inspect') {
      if (inFinalStatus) finalGrokInspectOrListCalls += 1;
      return { exitCode: 0, stdout: JSON.stringify({
        grokVersion: '1.0.77',
        projectTrusted: true,
        plugins: plugins.map(({ name, path: installed }) => ({ name, path: installed, scope: 'user', enabled: true })),
        skills: [], agents: [], mcpServers: [],
      }), stderr: '' };
    }
    throw new Error(`Unexpected Grok args: ${JSON.stringify(args)}`);
  };

  // Install Grok only first (completing the manual trust handoff) so Grok is healthy & unchanged.
  await setTargets({ cwd, env, scope: 'user' }, ['grok']);
  const firstAttempt = await runCliEntry(['plugin', 'install', 'team/first', '--scope', 'user', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: grokRunner,
  });
  const firstJson = firstAttempt.parseJsonStdout<{ diagnostics: Array<{ code: string; detail?: { path?: string } }> }>();
  const trustSource = firstJson.diagnostics.find((entry) => entry.code === 'grokNativeInstallRecovery')?.detail?.path;
  expect(trustSource, firstAttempt.stdout).toBeTruthy();
  const grokInstalled = path.join(grokHost, 'installed-plugins', 'team-first');
  await fs.copy(trustSource!, grokInstalled);
  registered.set('first', { name: 'first', path: grokInstalled, source: trustSource! });
  const settledGrok = await runCliEntry(['plugin', 'sync', 'team/first', '--context', 'user', '--target', 'grok', '--yes', '--json'], {
    cwd, env, nativeCliRunner: grokRunner,
  });
  expect(settledGrok.exitCode, settledGrok.stdout).toBe(0);

  // Add Generic and run sync: Generic mutates (applied), Grok stays unchanged,
  // yet Grok must NOT reuse pre-write inventory in recovery.status.
  await setTargets({ cwd, env, scope: 'user' }, ['grok', 'generic']);
  const syncRes = await runCliEntry(['plugin', 'sync', 'team/first', '--context', 'user', '--yes', '--json'], {
    cwd,
    env,
    nativeCliRunner: grokRunner,
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'recovery.status' && event.data.phase === 'start') {
        inFinalStatus = true;
      }
      if (event.type === 'native.status.reuseUnchangedPlatform' && typeof event.data?.platform === 'string') {
        reusedPlatforms.push(event.data.platform);
      }
    } },
  });
  expect(syncRes.exitCode, syncRes.stdout).toBe(0);
  expect(reusedPlatforms).not.toContain('grok');
  expect(finalGrokInspectOrListCalls).toBeGreaterThan(0);
}, 30_000);

// Test Value Gate (R2-1): when client discovery succeeds with a non-advisory
// diagnostic (e.g. clientEntryUnresolved on POSIX or clientProbeFailed on Windows),
// preparation must fall back from P3a static shortcut so normal sync succeeds.
it('falls back from P3a static shortcut when discovery reports degraded diagnostics alongside an available client', async () => {
  const { claude, options } = await claudeCatalog(['first'], ['claude']);
  const brokenDir = path.join(options.cwd, 'broken-claude-entry');
  const brokenExec = path.join(brokenDir, process.platform === 'win32' ? 'claude.exe' : 'claude');
  await fs.outputFile(brokenExec, '#!/bin/sh\necho broken\n', { mode: 0o644 });
  const brokenReal = await fs.realpath(brokenExec);
  const env = { ...options.env, PATH: `${options.env.PATH}${path.delimiter}${brokenDir}` };
  const runner: NativeCliRunner = async (request) => {
    if (request.command === brokenReal) return { exitCode: 1, stdout: '', stderr: 'broken secondary entry' };
    return claude.nativeCliRunner(request);
  };

  const installRes = await runCliEntry(
    ['plugin', 'install', 'team/first', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd: options.cwd, env, nativeCliRunner: runner },
  );
  expect(installRes.exitCode, installRes.stdout).toBe(0);

  const skipEvents: string[] = [];
  let targetBuilds = 0;
  const syncRes = await runCliEntry(
    ['plugin', 'sync', 'team/first', '--context', 'user', '--yes', '--json'],
    {
      cwd: options.cwd,
      env,
      nativeCliRunner: runner,
      debugLogger: { log(event) {
        if (event.type === 'recovery.sync.skipStaticHealthyBuild') skipEvents.push(String(event.data?.pluginId));
        if (event.type === 'performance:stage' && event.data?.name === 'target.build') targetBuilds += 1;
      } },
    },
  );
  expect(syncRes.exitCode, syncRes.stdout).toBe(0);
  expect(skipEvents).toEqual([]);
  expect(targetBuilds).toBeGreaterThan(0);
  expect(syncRes.parseJsonStdout()).toMatchObject({
    status: 'success',
    data: {
      nodeResults: [expect.objectContaining({ pluginId: 'team/first', target: 'claude', execution: 'no-op' })],
    },
  });
}, 30_000);

// Test Value Gate (Wave 2 P3b): native-only sync of a dynamic plugin with a static
// managed command package and Claude host permissions skips target.build while
// preserving commandResults, repairing pre-sync permission drift, and failing closed
// with operationPlanStale when permissions drift between Review and Execute.
it('skips build for healthy dynamic plugin with static command and Claude permissions while failing closed on permission drift', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const claude = await createClaudeNativeTestRuntime(isolation);
  const cwd = isolation.layout.fixtureCwd;
  const env = { ...isolation.env, PATH: claude.binRoot };
  const source = path.join(cwd, 'p3b-perm-cmd-source');
  const renderCounter = path.join(cwd, 'p3b-renders.log');
  await fs.outputFile(path.join(source, 'plugins', 'dyn-cmd', 'commands', 'run.mjs'), 'console.log("ok");\n');
  await fs.outputFile(path.join(source, 'plugins', 'dyn-cmd', 'scripts', 'render.mjs'), `
    import fs from 'node:fs/promises';
    const ctx = JSON.parse(await fs.readFile(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
    await fs.appendFile(${JSON.stringify(renderCounter)}, ctx.platform + '\\n');
    console.log(JSON.stringify({
      version: 3,
      components: ctx.allowedOutputKinds.includes('skill') ? [{
        id: 'dyn-skill',
        kind: 'skill',
        name: 'dyn-skill',
        content: { files: {
          'README.md': { text: 'Dyn.' },
          'SKILL.md': { text: '---\\nname: dyn-skill\\ndescription: Dyn.\\n---\\nok\\n' },
        } },
      }] : [],
      omitted: [],
      unmet: [],
    }));
  `);
  await createNativeDependencyCatalog(source, [
    { name: 'dyn-cmd', configureManifest(manifest) {
      manifest.platforms = ['claude'];
      manifest.artifacts = { configKeys: [] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
      manifest.command = normalizePluginCommand({
        sourceDir: './commands',
        mode: 'static',
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
      }, manifest);
      manifest.extensions = {
        permissions: [{ name: 'allow-run', allow: [{ argsPrefix: ['run'] }] }],
      };
    } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  await setTargets({ cwd, env, scope: 'user' }, ['claude']);

  const installRes = await runCliEntry(['plugin', 'install', 'team/dyn-cmd', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: claude.nativeCliRunner });
  expect(installRes.exitCode, installRes.stdout).toBe(0);
  const settingsPath = path.join(claude.claudeHome, 'settings.json');
  const installedSettings = await fs.readJson(settingsPath) as { permissions?: { allow?: string[] } };
  expect(installedSettings.permissions?.allow?.length ?? 0).toBeGreaterThan(0);

  // 1) Healthy native-only sync skips render & target.build and preserves commandResults unchanged.
  await fs.writeFile(renderCounter, '');
  let noopBuilds = 0;
  const noopSkips: Array<{ pluginId: string; dynamic: boolean }> = [];
  const noopRes = await runCliEntry(['plugin', 'sync', 'team/dyn-cmd', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'target.build') noopBuilds += 1;
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') {
        noopSkips.push({ pluginId: String(event.data?.pluginId), dynamic: Boolean(event.data?.dynamic) });
      }
    } },
  });
  expect(noopRes.exitCode, noopRes.stdout).toBe(0);
  expect(noopBuilds).toBe(0);
  expect(noopSkips).toEqual([{ pluginId: 'team/dyn-cmd', dynamic: true }]);
  expect(await fs.readFile(renderCounter, 'utf8')).toBe('');
  expect(noopRes.parseJsonStdout()).toMatchObject({
    status: 'success',
    data: {
      changes: { outputs: 'none' },
      nodeResults: [expect.objectContaining({ pluginId: 'team/dyn-cmd', target: 'claude', execution: 'no-op' })],
      commandResults: [expect.objectContaining({ selector: 'team/dyn-cmd', action: 'unchanged', state: 'completed' })],
    },
  });

  // 2) Permission rule deleted between Review and Execute MUST fail closed with operationReviewStale.
  const reviewPlan = await prepareRecovery('sync', ['team/dyn-cmd'],
    { cwd, env, context: 'user', scope: 'user', cliVersion: '1.0.0', yes: true },
    { nativeCliRunner: claude.nativeCliRunner });
  try {
    expect(reviewPlan.joint?.children.some((child) => (child.staticHealthyNoopTargets?.length ?? 0) > 0)).toBe(true);
    const tampered = await fs.readJson(settingsPath) as {
      permissions?: { allow?: string[] };
      awGenerated?: { permissions?: Record<string, unknown> };
    };
    tampered.permissions = { ...tampered.permissions, allow: [] };
    delete tampered.awGenerated?.permissions;
    await fs.writeJson(settingsPath, tampered);
    const staleReceipt = await executeRecovery(reviewPlan, { yes: true, runtime: { nativeCliRunner: claude.nativeCliRunner } });
    expect(staleReceipt.ok).toBe(false);
    expect(staleReceipt.blockers.some((item) => item.code === 'operationReviewStale')).toBe(true);
  } finally {
    await reviewPlan.context.dispose();
  }

  // 3) Re-running sync sees pre-sync permission drift -> fails closed to full build and restores the rule.
  let repairBuilds = 0;
  const repairSkips: string[] = [];
  const repairRes = await runCliEntry(['plugin', 'sync', 'team/dyn-cmd', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: { log(event) {
      if (event.type === 'performance:stage' && event.data?.name === 'target.build') repairBuilds += 1;
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') repairSkips.push(String(event.data?.pluginId));
    } },
  });
  expect(repairRes.exitCode, repairRes.stdout).toBe(0);
  expect(repairBuilds).toBeGreaterThan(0);
  expect(repairSkips).toEqual([]);
  const repairedSettings = await fs.readJson(settingsPath) as { permissions?: { allow?: string[] } };
  expect(repairedSettings.permissions?.allow).toEqual(installedSettings.permissions?.allow);
}, 30_000);

// Test Value Gate (Wave 2 R1 B1 + Seat B F1 + B2): static command verification and
// commandResults remain intact for P3b-skipped Claude targets when generic is blocked
// by portableOutputConflict (shrunkPluginIds), when a sibling native platform is outside
// command.platforms, and across multiple native-only static command plugins (deterministic order).
it('preserves P3b static command verification across blocked siblings, non-command platforms, and multi-plugin Review->Execute', async () => {
  const registry = await import('../../src/platforms/registry.js');
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const isolation = getCurrentSourceTestIsolation();
  const claude = await createClaudeNativeTestRuntime(isolation);
  const cwd = isolation.layout.fixtureCwd;
  const env = { ...isolation.env, PATH: claude.binRoot };
  const source = path.join(cwd, 'p3b-cmd-mixed-source');
  for (const name of ['cmd-a', 'cmd-b']) {
    await fs.outputFile(path.join(source, 'plugins', name, 'commands', 'run.mjs'), `console.log(${JSON.stringify(name)});\n`);
    await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name}.\n---\nUse ${name}.\n`);
    await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'README.md'), `${name}.\n`);
  }
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'cmd-a', configureManifest(manifest) {
      manifest.platforms = ['claude', 'generic', 'opencode'];
      manifest.skills = './skills';
      delete manifest.extensions;
      manifest.command = normalizePluginCommand({
        sourceDir: './commands',
        mode: 'static',
        platforms: ['claude', 'generic'],
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
      }, manifest);
    } },
    { name: 'cmd-b', configureManifest(manifest) {
      manifest.platforms = ['claude', 'generic'];
      manifest.skills = './skills';
      delete manifest.extensions;
      manifest.command = normalizePluginCommand({
        sourceDir: './commands',
        mode: 'static',
        platforms: ['claude'],
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
      }, manifest);
    } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  await setTargets({ cwd, env, scope: 'user' }, ['claude', 'generic']);

  const installRes = await runCliEntry(['plugin', 'install', 'team/cmd-a', 'team/cmd-b', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: claude.nativeCliRunner });
  expect(installRes.exitCode, installRes.stdout).toBe(0);

  // 1) Block generic with an unmanaged directory -> shrunkPluginIds must still schedule & verify Claude's command package.
  const genericSkillDir = path.join(isolation.layout.homeDir, '.agents', 'skills', 'cmd-a');
  await fs.remove(genericSkillDir);
  await fs.outputFile(path.join(genericSkillDir, 'SKILL.md'), 'unmanaged foreign skill\n');
  const shrunkRes = await runCliEntry(['plugin', 'sync', 'team/cmd-a', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: claude.nativeCliRunner });
  expect(shrunkRes.parseJsonStdout()).toMatchObject({
    status: 'partial',
    data: {
      nodeResults: expect.arrayContaining([
        expect.objectContaining({ pluginId: 'team/cmd-a', target: 'claude', execution: 'no-op' }),
        expect.objectContaining({ pluginId: 'team/cmd-a', target: 'generic', execution: 'not-run', blockerCodes: expect.arrayContaining(['portableOutputConflict']) }),
      ]),
      commandResults: [expect.objectContaining({ selector: 'team/cmd-a', action: 'unchanged', state: 'completed' })],
    },
  });

  // 2) Mixed native platforms where OpenCode builds (outside command.platforms) and Claude skips via P3b.
  const getAdapter = registry.getAgentPluginAdapter;
  const openCodeRoot = resolvePlatformConfigRoot('opencode', { cwd, env });
  const openCodeSpy = vi.spyOn(registry, 'getAgentPluginAdapter').mockImplementation((platform) => {
    const adapter = getAdapter(platform);
    if (platform !== 'opencode') return adapter;
    return {
      ...adapter,
      async discover() {
        return {
          platform: 'opencode', diagnostics: [], availability: 'available',
          installations: [{
            id: 'controlled:opencode', product: 'cli', version: '1.0.0', availability: 'available', reasonCodes: [],
            entry: { kind: 'directory', configRoot: openCodeRoot },
          }],
        };
      },
    };
  });
  onTestFinished(() => openCodeSpy.mockRestore());
  await setTargets({ cwd, env, scope: 'user' }, ['claude', 'opencode']);
  const mixedRes = await runCliEntry(['plugin', 'sync', 'team/cmd-a', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: claude.nativeCliRunner });
  expect(mixedRes.exitCode, mixedRes.stdout).toBe(0);
  expect(mixedRes.parseJsonStdout()).toMatchObject({
    status: 'success',
    data: {
      nodeResults: expect.arrayContaining([
        expect.objectContaining({ pluginId: 'team/cmd-a', target: 'claude', execution: 'no-op' }),
        expect.objectContaining({ pluginId: 'team/cmd-a', target: 'opencode', execution: 'applied' }),
      ]),
      commandResults: [expect.objectContaining({ selector: 'team/cmd-a', action: 'unchanged', state: 'completed' })],
    },
  });

  // 3) Multiple healthy native-only static command plugins produce deterministic Review->Execute plan fingerprints.
  await setTargets({ cwd, env, scope: 'user' }, ['claude']);
  const reviewPlan = await prepareRecovery('sync', ['team/cmd-a', 'team/cmd-b'],
    { cwd, env, context: 'user', scope: 'user', cliVersion: '1.0.0', yes: true },
    { nativeCliRunner: claude.nativeCliRunner });
  try {
    expect(reviewPlan.runtime.scheduledCommandPackages?.targets.map((entry) => entry.pluginId)).toEqual(['team/cmd-a', 'team/cmd-b']);
    const receipt = await executeRecovery(reviewPlan, { yes: true, runtime: { nativeCliRunner: claude.nativeCliRunner } });
    expect(receipt.ok, JSON.stringify(receipt.blockers)).toBe(true);
    expect(receipt.commandResults?.map((entry) => entry.selector)).toEqual(['team/cmd-a', 'team/cmd-b']);
  } finally {
    await reviewPlan.context.dispose();
  }
}, 40_000);

// Test Value Gate (Wave 2 R1 Seat B F2): when a P3b target's static command verification
// fails during executeStaticHealthyNoopTargets, both the provider and its dependent
// consumer in the same P3b group must fail/block and appear in remainingTargets.
it('propagates P3b static command verification failure to provider and dependent consumer', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const claude = await createClaudeNativeTestRuntime(isolation);
  const cwd = isolation.layout.fixtureCwd;
  const env = { ...isolation.env, PATH: claude.binRoot };
  const source = path.join(cwd, 'p3b-cmd-fail-source');
  await fs.outputFile(path.join(source, 'plugins', 'cmd-prov', 'commands', 'run.mjs'), 'console.log("ok");\n');
  await createNativeDependencyCatalog(source, [
    { name: 'cmd-prov', configureManifest(manifest) {
      manifest.platforms = ['claude'];
      manifest.command = normalizePluginCommand({
        sourceDir: './commands',
        mode: 'static',
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
      }, manifest);
    } },
    { name: 'cmd-cons', dependencies: ['cmd-prov'], configureManifest(manifest) {
      manifest.platforms = ['claude'];
    } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  await setTargets({ cwd, env, scope: 'user' }, ['claude']);

  expect((await runCliEntry(['plugin', 'install', 'team/cmd-cons', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: claude.nativeCliRunner })).exitCode).toBe(0);

  // Locate the installed command package run.mjs and tamper it right as child execution starts.
  const commandsRoot = path.join(isolation.layout.awHomeDir, 'commands', 'packages');
  const pkgEntries = await fs.readdir(commandsRoot);
  expect(pkgEntries.length).toBeGreaterThan(0);
  const pkgDir = path.join(commandsRoot, pkgEntries[0]!);
  const revRoot = path.join(pkgDir, 'revisions');
  const revEntries = await fs.readdir(revRoot);
  const installedRun = path.join(revRoot, revEntries[0]!, 'run.mjs');
  expect(await fs.pathExists(installedRun)).toBe(true);

  let tampered = false;
  const syncRes = await runCliEntry(['plugin', 'sync', 'team/cmd-cons', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: {
      async log(event) {
        if (!tampered && event.type === 'performance:stage' && event.data?.name === 'recovery.child.execute' && event.data?.phase === 'start') {
          tampered = true;
          await fs.writeFile(installedRun, 'console.log("tampered");\n');
        }
      },
    },
  });
  expect(tampered).toBe(true);
  expect(syncRes.exitCode).not.toBe(0);
  expect(syncRes.parseJsonStdout()).toMatchObject({
    status: 'partial',
    data: {
      nodeResults: expect.arrayContaining([
        expect.objectContaining({ pluginId: 'team/cmd-prov', target: 'claude', execution: 'failed' }),
        expect.objectContaining({ pluginId: 'team/cmd-cons', target: 'claude', execution: 'not-run', blockerCodes: expect.arrayContaining(['commandPackageProviderNotSatisfied']) }),
      ]),
      remainingTargets: expect.arrayContaining([
        expect.objectContaining({ pluginId: 'team/cmd-prov', target: 'claude' }),
        expect.objectContaining({ pluginId: 'team/cmd-cons', target: 'claude' }),
      ]),
    },
  });
}, 30_000);

// Test Value Gate (Wave 2 R1 Seat B F3 & F4): P3b must fail closed and trigger cleanup
// when stale AW-owned Claude permissions, Codex rules, or extra Codex supplement files
// exist on disk even if the plugin currently declares no permissions or only one role.
it('fails closed from P3b and cleans up stale Claude permissions, Codex rules, and extra Codex supplement files', async () => {
  const { createSharedOwnerToken, renderOwnedTextFile } = await import('../../src/utils/ownership.js');
  const { getDeploymentLayout, getDeploymentResourceKey, getInvocationPolicyPhysicalKey, getNativePackageName } = await import('../../src/platforms/layout.js');
  const isolation = getCurrentSourceTestIsolation();
  const claude = await createClaudeNativeTestRuntime(isolation);
  const codex = await createCodexNativeTestRuntime(isolation, '0.167.0');
  const cwd = isolation.layout.fixtureCwd;
  await fs.outputFile(path.join(claude.binRoot, process.platform === 'win32' ? 'codex.EXE' : 'codex'), 'controlled entry', { mode: 0o755 });
  isolateCodexAppDiscoveryQueries();
  const env = { ...isolation.env, PATH: claude.binRoot };
  const source = path.join(cwd, 'p3b-stale-owned-source');
  await createNativeDependencyCatalog(source, [
    { name: 'plain-dual', configureManifest(manifest) {
      manifest.platforms = ['claude', 'codex'];
      manifest.extensions = {
        agents: [{ name: 'helper', description: 'Helper role.', prompt: 'Help.' }],
      };
    } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  await setTargets({ cwd, env, scope: 'user' }, ['claude', 'codex']);
  const combinedRunner: NativeCliRunner = async (request) =>
    claude.isClaudeInvocation(request) ? claude.nativeCliRunner(request) : codex.nativeCliRunner(request);

  const installRes = await runCliEntry(['plugin', 'install', 'team/plain-dual', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: combinedRunner });
  expect(installRes.exitCode, installRes.stdout).toBe(0);

  // Extract exact bindings from a clean review plan to synthesize authentic historical AW ownership.
  const cleanPlan = await prepareRecovery('sync', ['team/plain-dual'],
    { cwd, env, context: 'user', scope: 'user', cliVersion: '1.0.0', yes: true },
    { nativeCliRunner: combinedRunner });
  const noops = cleanPlan.joint!.children.flatMap((child) => child.staticHealthyNoopTargets ?? []);
  const claudeBinding = noops.find((item) => item.platform === 'claude')!.bindings[0]!;
  const codexBinding = noops.find((item) => item.platform === 'codex')!.bindings[0]!;
  await cleanPlan.context.dispose();

  const ctx = { cwd, env };
  const claudeLayout = await getDeploymentLayout(ctx, claudeBinding);
  const claudePolicyKey = await getInvocationPolicyPhysicalKey(ctx, claudeBinding, claudeLayout);
  const claudeOwnerKey = createSharedOwnerToken({
    owner: 'agent-workflows',
    sourceId: claudeBinding.plugin.sourceId,
    pluginId: claudeBinding.plugin.pluginId,
    plugin: 'plain-dual',
    sourceIdentity: claudeBinding.plugin.sourceIdentity,
    physicalKey: claudePolicyKey,
    platform: 'claude',
    scope: 'user',
    artifactKey: `claude-permissions-${getDeploymentResourceKey(claudeBinding.plugin)}`,
  });
  const claudeSettingsPath = path.join(claude.claudeHome, 'settings.json');
  const existingClaude = await fs.readJson(claudeSettingsPath).catch(() => ({})) as Record<string, unknown>;
  await fs.outputJson(claudeSettingsPath, {
    ...existingClaude,
    permissions: { allow: ['Bash(echo stale *)'], ask: [], deny: [] },
    awGenerated: { permissions: { [claudeOwnerKey]: { allow: ['Bash(echo stale *)'], ask: [], deny: [] } } },
  });

  const codexLayout = await getDeploymentLayout(ctx, codexBinding);
  const codexPolicyKey = await getInvocationPolicyPhysicalKey(ctx, codexBinding, codexLayout);
  const staleRulePath = path.join(codexLayout.activationPath, 'rules', 'aw-team-plain-dual-stale.rules');
  await fs.outputFile(staleRulePath, renderOwnedTextFile('# stale\n', {
    owner: 'agent-workflows',
    sourceId: codexBinding.plugin.sourceId,
    sourceIdentity: codexBinding.plugin.sourceIdentity,
    pluginId: codexBinding.plugin.pluginId,
    plugin: getNativePackageName(codexBinding.plugin),
    platform: 'codex',
    scope: 'user',
    physicalKey: codexPolicyKey,
    artifactKey: path.basename(staleRulePath),
  }));

  const supplementUnit = codexLayout.renderUnits.find((unit) => unit.output === 'supplement')!;
  const staleAgentPath = path.join(codexLayout.supplementRoot!, 'aw-team-plain-dual-obsolete.toml');
  await fs.outputFile(staleAgentPath, renderOwnedTextFile('name = "obsolete"\n', {
    owner: 'agent-workflows',
    sourceId: codexBinding.plugin.sourceId,
    sourceIdentity: codexBinding.plugin.sourceIdentity,
    pluginId: codexBinding.plugin.pluginId,
    plugin: getNativePackageName(codexBinding.plugin),
    platform: 'codex',
    scope: 'user',
    physicalKey: supplementUnit.physicalKey,
    artifactKey: path.basename(staleAgentPath),
  }));

  const skipPlatforms: string[] = [];
  const repairRes = await runCliEntry(['plugin', 'sync', 'team/plain-dual', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: combinedRunner,
    debugLogger: { log(event) {
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') skipPlatforms.push(String(event.data?.target));
    } },
  });
  expect(repairRes.exitCode, repairRes.stdout).toBe(0);
  expect(skipPlatforms).toEqual([]);
  const cleanedClaude = await fs.readJson(claudeSettingsPath) as {
    permissions?: { allow?: string[] };
    awGenerated?: { permissions?: Record<string, unknown> };
  };
  expect(cleanedClaude.permissions?.allow ?? []).not.toContain('Bash(echo stale *)');
  expect(cleanedClaude.awGenerated?.permissions?.[claudeOwnerKey]).toBeUndefined();
  expect(await fs.pathExists(staleRulePath)).toBe(false);
  expect(await fs.pathExists(staleAgentPath)).toBe(false);
}, 30_000);

// Test Value Gate (Wave 2 R1 Seat B F5): manual host permission file edits (e.g. adding
// a conflicting deny rule in Antigravity settings.json) must fail closed from P3b via
// permissionOwnerContentDigest so full reconciliation removes the superseded allow rule.
it('fails closed from P3b when Antigravity host permission file gains a manual conflicting deny rule', async () => {
  const registry = await import('../../src/platforms/registry.js');
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const isolation = getCurrentSourceTestIsolation();
  const cwd = isolation.layout.fixtureCwd;
  const env = isolation.env;
  const host = resolvePlatformConfigRoot('antigravity', { cwd, env });
  const agySettingsPath = path.join(path.dirname(host), 'antigravity-cli', 'settings.json');
  const agyPluginsDir = path.join(host, 'plugins');
  const getAdapter = registry.getAgentPluginAdapter;
  const discovered = vi.spyOn(registry, 'getAgentPluginAdapter').mockImplementation((platform) => {
    const adapter = getAdapter(platform);
    if (platform !== 'antigravity') return adapter;
    return {
      ...adapter,
      async discover() {
        return {
          platform: 'antigravity', diagnostics: [], availability: 'available',
          installations: [{
            id: 'controlled:antigravity', product: 'cli', version: '1.5.14', availability: 'available', reasonCodes: [],
            entry: { kind: 'cli', executable: process.execPath, configRoot: host },
          }],
        };
      },
    };
  });
  onTestFinished(() => discovered.mockRestore());

  const copies = new Map<string, { name: string; version: string; path: string; enabled: boolean; source: string; skills: string[] }>();
  const agyRunner: NativeCliRunner = async ({ args }) => {
    const [command, action, resource] = args;
    expect(command).toBe('plugin');
    if (action === 'list') return { exitCode: 0, stdout: JSON.stringify([...copies.values()]), stderr: '' };
    if (action === 'install') {
      const { name, version } = await fs.readJson(path.join(resource!, '.antigravity-plugin/plugin.json')) as { name: string; version: string };
      const destination = path.join(agyPluginsDir, name);
      await fs.remove(destination);
      await fs.copy(resource!, destination);
      copies.set(name, {
        name, version, path: destination, enabled: true, source: 'antigravity',
        skills: await fs.readdir(path.join(destination, 'skills')).catch(() => []),
      });
      return { exitCode: 0, stdout: 'installed\n', stderr: '' };
    }
    throw new Error(`Unexpected agy args: ${JSON.stringify(args)}`);
  };

  const source = path.join(cwd, 'p3b-agy-perm-source');
  await fs.outputFile(path.join(source, 'plugins', 'agy-perm', 'skills', 'agy-perm', 'SKILL.md'),
    '---\nname: agy-perm\ndescription: Antigravity permission fixture.\n---\nUse agy-perm.\n');
  await fs.outputFile(path.join(source, 'plugins', 'agy-perm', 'skills', 'agy-perm', 'README.md'), 'Antigravity permission fixture.\n');
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'agy-perm', configureManifest(manifest) {
      manifest.platforms = ['antigravity'];
      manifest.skills = './skills';
      manifest.extensions = { permissions: [{ name: 'allow-echo', allow: ['echo hi'] }] };
    } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  await setTargets({ cwd, env, scope: 'user' }, ['antigravity']);

  const installRes = await runCliEntry(['plugin', 'install', 'team/agy-perm', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: agyRunner });
  expect(installRes.exitCode, installRes.stdout).toBe(0);
  const installed = await fs.readJson(agySettingsPath) as { permissions?: { allow?: string[]; deny?: string[] } };
  expect(installed.permissions?.allow).toContain('command(echo hi)');

  // Manually add a stricter deny rule on the same command.
  await fs.writeJson(agySettingsPath, {
    ...installed,
    permissions: { ...installed.permissions, deny: ['command(echo hi)'] },
  });

  const skipEvents: string[] = [];
  const syncRes = await runCliEntry(['plugin', 'sync', 'team/agy-perm', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: agyRunner,
    debugLogger: { log(event) {
      if (event.type === 'recovery.sync.skipStaticHealthyBuild') skipEvents.push(String(event.data?.pluginId));
    } },
  });
  expect(syncRes.exitCode, syncRes.stdout).toBe(0);
  expect(skipEvents).toEqual([]);
  const reconciled = await fs.readJson(agySettingsPath) as { permissions?: { allow?: string[]; deny?: string[] } };
  expect(reconciled.permissions?.deny).toContain('command(echo hi)');
  expect(reconciled.permissions?.allow ?? []).not.toContain('command(echo hi)');
}, 30_000);

// Test Value Gate (Wave 2 R2 A1): when a static command package is shared between a
// P3b-skipped native platform (Claude) and a full-build native platform (OpenCode),
// lock-time command verification failure must fail/block both platforms' provider and
// consumer nodes and list all 4 targets in remainingTargets.
it('propagates static command failure to P3b-skipped Claude nodes alongside a full-build OpenCode sibling', async () => {
  const registry = await import('../../src/platforms/registry.js');
  const { resolvePlatformConfigRoot } = await import('../../src/platforms/discovery.js');
  const isolation = getCurrentSourceTestIsolation();
  const claude = await createClaudeNativeTestRuntime(isolation);
  const cwd = isolation.layout.fixtureCwd;
  const env = { ...isolation.env, PATH: claude.binRoot };
  const source = path.join(cwd, 'p3b-r2-a1-source');
  for (const name of ['cmd-prov', 'cmd-cons']) {
    await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name}.\n---\nUse ${name}.\n`);
    await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'README.md'), `${name}.\n`);
  }
  await fs.outputFile(path.join(source, 'plugins', 'cmd-prov', 'commands', 'run.mjs'), 'console.log("ok");\n');
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'cmd-prov', configureManifest(manifest) {
      manifest.platforms = ['claude', 'opencode'];
      manifest.skills = './skills';
      delete manifest.extensions;
      manifest.command = normalizePluginCommand({
        sourceDir: './commands',
        mode: 'static',
        platforms: ['claude', 'opencode'],
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
      }, manifest);
    } },
    { name: 'cmd-cons', dependencies: ['cmd-prov'], configureManifest(manifest) {
      manifest.platforms = ['claude', 'opencode'];
      manifest.skills = './skills';
      delete manifest.extensions;
    } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  await setTargets({ cwd, env, scope: 'user' }, ['claude']);

  const installRes = await runCliEntry(['plugin', 'install', 'team/cmd-cons', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: claude.nativeCliRunner });
  expect(installRes.exitCode, installRes.stdout).toBe(0);

  const getAdapter = registry.getAgentPluginAdapter;
  const openCodeRoot = resolvePlatformConfigRoot('opencode', { cwd, env });
  const openCodeSpy = vi.spyOn(registry, 'getAgentPluginAdapter').mockImplementation((platform) => {
    const adapter = getAdapter(platform);
    if (platform !== 'opencode') return adapter;
    return {
      ...adapter,
      async discover() {
        return {
          platform: 'opencode', diagnostics: [], availability: 'available',
          installations: [{
            id: 'controlled:opencode', product: 'cli', version: '1.0.0', availability: 'available', reasonCodes: [],
            entry: { kind: 'directory', configRoot: openCodeRoot },
          }],
        };
      },
    };
  });
  onTestFinished(() => openCodeSpy.mockRestore());
  await setTargets({ cwd, env, scope: 'user' }, ['claude', 'opencode']);

  const commandsRoot = path.join(isolation.layout.awHomeDir, 'commands', 'packages');
  const pkgEntries = await fs.readdir(commandsRoot);
  expect(pkgEntries.length).toBeGreaterThan(0);
  const revRoot = path.join(commandsRoot, pkgEntries[0]!, 'revisions');
  const revEntries = await fs.readdir(revRoot);
  const installedRun = path.join(revRoot, revEntries[0]!, 'run.mjs');
  expect(await fs.pathExists(installedRun)).toBe(true);

  let tampered = false;
  const skippedClaude: string[] = [];
  const syncRes = await runCliEntry(['plugin', 'sync', 'team/cmd-cons', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: {
      async log(event) {
        if (event.type === 'recovery.sync.skipStaticHealthyBuild' && event.data?.target === 'claude') {
          skippedClaude.push(String(event.data.pluginId));
        }
        if (!tampered && event.type === 'performance:stage' && event.data?.name === 'recovery.locked.demand' && event.data?.phase === 'success') {
          tampered = true;
          await fs.writeFile(installedRun, 'console.log("tampered");\n');
        }
      },
    },
  });
  expect(tampered).toBe(true);
  expect(skippedClaude.sort()).toEqual(['team/cmd-cons', 'team/cmd-prov']);
  expect(syncRes.exitCode, syncRes.stdout).not.toBe(0);
  const payload = syncRes.parseJsonStdout<{
    status: string;
    data: {
      nodeResults: Array<{ pluginId: string; target: string; execution: string; blockerCodes: string[] }>;
      remainingTargets: Array<{ pluginId: string; target: string }>;
      commandResults?: Array<{ selector: string; state: string }>;
    };
  }>();
  expect(payload.status).toBe('partial');
  expect(payload.data.commandResults).toEqual([
    expect.objectContaining({ selector: 'team/cmd-prov', state: 'failed' }),
  ]);
  const nodeOf = (pluginId: string, target: string) =>
    payload.data.nodeResults.find((item) => item.pluginId === pluginId && item.target === target);
  expect(nodeOf('team/cmd-prov', 'claude')).toMatchObject({
    execution: 'failed',
    blockerCodes: expect.arrayContaining(['operationReviewStale']),
  });
  expect(nodeOf('team/cmd-cons', 'claude')).toMatchObject({
    execution: 'not-run',
    blockerCodes: expect.arrayContaining(['commandPackageProviderNotSatisfied']),
  });
  expect(nodeOf('team/cmd-prov', 'opencode')).toMatchObject({
    execution: 'failed',
    blockerCodes: expect.arrayContaining(['operationReviewStale']),
  });
  expect(nodeOf('team/cmd-cons', 'opencode')).toMatchObject({
    execution: 'not-run',
    blockerCodes: expect.arrayContaining(['dependencyInstallFailed']),
  });
  expect(payload.data.remainingTargets).toHaveLength(4);
  expect(payload.data.remainingTargets).toEqual(expect.arrayContaining([
    expect.objectContaining({ pluginId: 'team/cmd-prov', target: 'claude' }),
    expect.objectContaining({ pluginId: 'team/cmd-cons', target: 'claude' }),
    expect.objectContaining({ pluginId: 'team/cmd-prov', target: 'opencode' }),
    expect.objectContaining({ pluginId: 'team/cmd-cons', target: 'opencode' }),
  ]));
}, 30_000);

// Test Value Gate (Wave 2 R2 B1): when a shared static command package fails under
// generic and pre-blocks Claude's P3b provider, executeStaticHealthyNoopTargets must
// propagate that failure to Claude's P3b consumer so it never reports no-op.
it('blocks P3b Claude consumer when shared generic+Claude static command package fails', async () => {
  const isolation = getCurrentSourceTestIsolation();
  const claude = await createClaudeNativeTestRuntime(isolation);
  const cwd = isolation.layout.fixtureCwd;
  const env = { ...isolation.env, PATH: claude.binRoot };
  const source = path.join(cwd, 'p3b-r2-b1-source');
  for (const name of ['cmd-prov', 'cmd-cons']) {
    await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name}.\n---\nUse ${name}.\n`);
    await fs.outputFile(path.join(source, 'plugins', name, 'skills', name, 'README.md'), `${name}.\n`);
  }
  await fs.outputFile(path.join(source, 'plugins', 'cmd-prov', 'commands', 'run.mjs'), 'console.log("ok");\n');
  await createDependencyCatalogSnapshotFixture(source, [
    { name: 'cmd-prov', configureManifest(manifest) {
      manifest.platforms = ['claude', 'generic'];
      manifest.skills = './skills';
      delete manifest.extensions;
      manifest.command = normalizePluginCommand({
        sourceDir: './commands',
        mode: 'static',
        platforms: ['claude', 'generic'],
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }] },
      }, manifest);
    } },
    { name: 'cmd-cons', dependencies: ['cmd-prov'], configureManifest(manifest) {
      manifest.platforms = ['claude', 'generic'];
      manifest.skills = './skills';
      delete manifest.extensions;
    } },
  ]);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'team', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', cwd, env });
  await setTargets({ cwd, env, scope: 'user' }, ['claude', 'generic']);

  const installRes = await runCliEntry(['plugin', 'install', 'team/cmd-cons', '--scope', 'user', '--context', 'user', '--yes', '--json'],
    { cwd, env, nativeCliRunner: claude.nativeCliRunner });
  expect(installRes.exitCode, installRes.stdout).toBe(0);

  const commandsRoot = path.join(isolation.layout.awHomeDir, 'commands', 'packages');
  const pkgEntries = await fs.readdir(commandsRoot);
  expect(pkgEntries.length).toBeGreaterThan(0);
  const revRoot = path.join(commandsRoot, pkgEntries[0]!, 'revisions');
  const revEntries = await fs.readdir(revRoot);
  const installedRun = path.join(revRoot, revEntries[0]!, 'run.mjs');
  expect(await fs.pathExists(installedRun)).toBe(true);

  let tampered = false;
  const skippedClaude: string[] = [];
  const syncRes = await runCliEntry(['plugin', 'sync', 'team/cmd-cons', '--context', 'user', '--yes', '--json'], {
    cwd, env, nativeCliRunner: claude.nativeCliRunner,
    debugLogger: {
      async log(event) {
        if (event.type === 'recovery.sync.skipStaticHealthyBuild' && event.data?.target === 'claude') {
          skippedClaude.push(String(event.data.pluginId));
        }
        if (!tampered && event.type === 'performance:stage' && event.data?.name === 'recovery.locked.demand' && event.data?.phase === 'success') {
          tampered = true;
          await fs.writeFile(installedRun, 'console.log("tampered");\n');
        }
      },
    },
  });
  expect(tampered).toBe(true);
  expect(skippedClaude.sort()).toEqual(['team/cmd-cons', 'team/cmd-prov']);
  expect(syncRes.exitCode, syncRes.stdout).not.toBe(0);
  const payload = syncRes.parseJsonStdout<{
    status: string;
    data: {
      nodeResults: Array<{ pluginId: string; target: string; execution: string; blockerCodes: string[] }>;
      remainingTargets: Array<{ pluginId: string; target: string }>;
      commandResults?: Array<{ selector: string; state: string }>;
    };
  }>();
  expect(payload.status).toBe('blocked');
  expect(payload.data.commandResults).toEqual([
    expect.objectContaining({ selector: 'team/cmd-prov', state: 'failed' }),
  ]);
  const nodeOf = (pluginId: string, target: string) =>
    payload.data.nodeResults.find((item) => item.pluginId === pluginId && item.target === target);
  expect(nodeOf('team/cmd-prov', 'generic')).toMatchObject({
    execution: 'not-run',
    blockerCodes: expect.arrayContaining(['commandPackageProviderNotSatisfied']),
  });
  expect(nodeOf('team/cmd-cons', 'generic')).toMatchObject({
    execution: 'not-run',
    blockerCodes: expect.arrayContaining(['dependencyApplyFailed']),
  });
  expect(nodeOf('team/cmd-prov', 'claude')).toMatchObject({
    execution: 'not-run',
    blockerCodes: expect.arrayContaining(['commandPackageProviderNotSatisfied']),
  });
  expect(nodeOf('team/cmd-cons', 'claude')).toMatchObject({
    execution: 'not-run',
    blockerCodes: expect.arrayContaining(['commandPackageProviderNotSatisfied']),
  });
  expect(payload.data.remainingTargets).toHaveLength(4);
  expect(payload.data.remainingTargets).toEqual(expect.arrayContaining([
    expect.objectContaining({ pluginId: 'team/cmd-prov', target: 'generic' }),
    expect.objectContaining({ pluginId: 'team/cmd-cons', target: 'generic' }),
    expect.objectContaining({ pluginId: 'team/cmd-prov', target: 'claude' }),
    expect.objectContaining({ pluginId: 'team/cmd-cons', target: 'claude' }),
  ]));
}, 30_000);
