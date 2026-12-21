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
import { prepareRecovery, runRecovery } from '../../src/lifecycle/operation.js';
import type { DebugLogger } from '../../src/output/model.js';
import { NativeCliError, type NativeCliRunner } from '../../src/utils/native-cli.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog } from '../helpers/write-command-fixture.js';
import { isolateCodexAppDiscoveryQueries } from '../helpers/native-execution-fixture.js';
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
  // Inject only during lifecycle execution. The independent preflight probes still run normally.
  const execution = vi.spyOn(lifecycle, 'execute').mockImplementation(async (...args) => {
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

// Direct single sync can combine the adjacent post-render checks, but must
// still detect drift both at the combined seal and at the independent execution gate.
it.each(['steady', 'changed at seal', 'changed before execution'] as const)('seals a direct locked single sync without a duplicate post-render wave (%s)', async (scenario) => {
  const { claude, options } = await claudeCatalog(['first'], ['claude'], true);
  expect(await runRecovery('install', ['team/first'], options, claude.runtime)).toMatchObject({ ok: true });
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
    return rendered && ((scenario === 'changed at seal' && phase === 'prepare')
      || (scenario === 'changed before execution' && phase === 'execute'))
      ? { ...output, stdout: '2.1.300 (Claude Code)' } : output;
  };
  const result = await runCliEntry(['plugin', 'sync', 'team/first', '--context', 'user', '--yes', '--json'],
    { ...options, nativeCliRunner, debugLogger });
  expect(versions.filter((version) => version.phase === 'prepare').map((version) => version.rendered)).toEqual([false, true]);
  if (scenario === 'steady') expect(result.exitCode, result.stdout).toBe(0);
  else {
    expect(result.exitCode, result.stdout).not.toBe(0);
    expect(result.stdout).toContain('operationPlanStale');
    expect(await fs.readFile(claude.installedPath, 'utf8')).toBe(installedBefore);
  }
  if (scenario !== 'changed at seal') expect(versions).toContainEqual({ phase: 'execute', rendered: true });
}, 30_000);

// Independent same-scope host groups must not seal between a sibling's script
// launch and cleanup. The final pre-write observation is still independent.
it.each(['steady', 'changed activation', 'failed renderer'] as const)('takes the direct sync seal after the last renderer on a sibling host (%s)', async (scenario) => {
  const { claude, options } = await claudeCatalog(['first'], ['claude', 'codex'], true, 'codex');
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
// installation. The real adapter still verifies each new inventory and both
// registered packages, without relaunching the same executable version probe.
it('shares the execution discovery across confirmed Claude plugin writes', async () => {
  const names = ['first', 'second', 'third'];
  const { claude, options } = await claudeCatalog(names);
  let executing = false;
  const executionVersions: string[] = [];
  const nativeCliRunner: NativeCliRunner = async (request) => {
    if (executing && claude.isClaudeInvocation(request) && request.args.at(-1) === '--version') {
      executionVersions.push(request.command);
    }
    return claude.nativeCliRunner(request);
  };
  const receipt = await runRecovery('install', names.map((name) => `team/${name}`), options, {
    nativeCliRunner, debugLogger: { log(event) {
      if (event.data?.name === 'recovery.child.execute') executing = event.data.phase === 'start';
    } },
  });
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ ok: true, targetResults: names.map(() => ({
    execution: 'applied', content: 'satisfied',
  })) });
  const registrations = Object.keys((await fs.readJson(claude.installedPath)).plugins);
  expect(registrations).toHaveLength(names.length);
  expect(executionVersions).toHaveLength(1);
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
