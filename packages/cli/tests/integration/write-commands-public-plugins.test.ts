import { describe, beforeEach, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { resolvePreferencesPath, writePreferences, createEmptyPreferences } from '../../src/intent/deployment-preferences.js';
import { observeIntent } from '../../src/intent/intent-store.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import path from 'node:path';
import fs from 'fs-extra';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describeManagedCommandRouteReview } from '../../src/output/managed-command-review-text.js';
import { listManagedCommandPackages } from '../../src/utils/managed-command-store.js';
import { commandRuntimeConfigSnapshotPath } from '../../src/utils/managed-command-snapshots.js';
import {
  AW_RUNTIME_CONFIG_BINDING_PATH,
  preparePluginNativeTools,
  normalizePluginCommand,
} from '@lesliechan721/aw-plugin-core';
import { useFixtureTemplate } from '../helpers/fixture-template.js';
import { createCommandTestTiming } from '../helpers/command-timing.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { readCodexConfigFile } from '../../src/utils/codex-config.js';
import { SKILL_OWNER_MARKER, type SkillOwnerMarker } from '../../src/utils/ownership.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { prepareSubagentForNativeFixture } from '../helpers/subagent-native-fixture.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';

import {
  createCodexNativeTestRuntime,
  installWriteCommand,
  readFixtureRequirements,
  replaceCatalogSourcesConfig,
  prepareSubagentCompositionPublicCommandFixture,
} from '../helpers/write-command-fixture.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { readCatalogSourcesConfigSnapshot } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const copyGuideRuntime = useFixtureTemplate(async (runtimeSourceRoot) => {
  await fs.copy(path.join(repositoryRoot, 'plugins/agent-subagent'), runtimeSourceRoot);
  await prepareSubagentForNativeFixture(runtimeSourceRoot);
  await preparePluginNativeTools(runtimeSourceRoot, (await readPluginManifest(runtimeSourceRoot)).manifest);
});

function nativePackage(runtime: { packageRoots: Map<string, string> }, name: string) {
  const matches = [...runtime.packageRoots].filter(([id]) => id.startsWith(`${name}@`));
  expect(matches).toHaveLength(1);
  const [registrationId, root] = matches[0]!;
  return { registrationId, root };
}

const guideSelector = 'team/agent-subagent';

async function installedGuidePackage(env: NodeJS.ProcessEnv) {
  const { packages } = await listManagedCommandPackages(env);
  const guidePackages = packages.filter(({ selector }) => selector === guideSelector);
  expect(guidePackages).toEqual([expect.objectContaining({ selector: guideSelector, availability: 'ready' })]);
  return guidePackages[0]!;
}

async function guidePackagePointer(env: NodeJS.ProcessEnv): Promise<string> {
  const { resourceRoot } = await installedGuidePackage(env);
  return path.resolve(resourceRoot!, '..', '..', 'current.json');
}

async function readOfficialPluginSkills(pluginName: string): Promise<string[]> {
  const skillsDir = path.join(fileURLToPath(new URL('../../../../plugins', import.meta.url)), pluginName, 'skills');
  const entries = await fs.readdir(skillsDir, { withFileTypes: true });
  const skills: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
    const stat = await fs.lstat(skillMd).catch(() => null);
    if (stat?.isFile()) {
      skills.push(entry.name);
    }
  }
  skills.sort();
  expect(skills.length, `Expected non-empty skills for ${pluginName} at ${skillsDir}`).toBeGreaterThan(0);
  return skills;
}

describe('five namespaced write commands', () => {
  beforeEach(async () => {
    installNativeTestDiscovery({ platforms: ['codex', 'claude', 'pi'] });
    await fs.ensureDir(path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, '.git'));
  });

  it('installs the three staged toolkits and Guide together without sharing command ownership', async () => {
    // Test Value Gate: this checks the actual staged dependency graph and public
    // installation and ownership boundaries in one workspace.
    const isolation = getCurrentSourceTestIsolation();
    const { env, layout: { fixtureCwd: cwd } } = isolation;
    const runtime = await createCodexNativeTestRuntime(isolation);
    const catalog = path.join(cwd, 'shipped-catalog');
    const staged = fileURLToPath(new URL('../../plugins-dist/', import.meta.url));
    await fs.copy(staged, catalog);
    const identity = `sha256:${'1'.repeat(64)}`;
    await fs.outputJson(path.join(catalog, '.aw-generated.json'), {
      schemaVersion: 1, kind: 'catalog', workspaceIdentity: identity, sourceIdentity: identity,
    });
    const run = async <T>(args: string[]) => {
      const result = await runCliEntry([...args, '--json'], { cwd, env, interactive: false, nativeCliRunner: runtime.nativeCliRunner });
      expect(result.exitCode, result.stdout || result.stderr).toBe(0);
      const receipt = result.parseJsonStdout<{ schemaVersion: number; status: string; data: T }>();
      expect(receipt).toMatchObject({ schemaVersion: 2, status: 'success' });
      return receipt.data;
    };
    await run(['source', 'add', 'staged', '--path', catalog, '--primary', '--no-auto-check', '--yes']);
    await run(['source', 'sync', 'staged', '--yes']);
    await run(['target', 'set', 'codex', '--context', 'project']);
    const [content, skills, toolkit] = ['staged/agent-content-toolkit', 'staged/agent-skill-toolkit', 'staged/aw-development-toolkit'] as const;
    const guide = 'staged/agent-subagent';
    const capabilityRequirements = { requires: { aw: {
      capabilities: expect.arrayContaining(['aw.managed-commands.v3', 'aw.native-tools.v3']),
    } } };
    const toolkitCapabilities = { requires: { aw: {
      capabilities: expect.arrayContaining([
        'aw.dev-guide.v1',
        'aw.catalog-dev-source.v3',
        'aw.catalog-publication.v3',
        'aw.review-inspection.v3',
        'aw.review-preparation.v2',
      ]),
    } } };
    for (const [pluginId, expected] of [
      [content, { dependencies: [] }],
      [skills, { dependencies: [content] }],
      [toolkit, { dependencies: expect.arrayContaining([content, skills]), ...toolkitCapabilities }],
      [guide, capabilityRequirements],
    ] as const) {
      expect(await run(['plugin', 'show', pluginId])).toMatchObject({ pluginId, ...expected });
    }

    const rules = path.join(cwd, '.codex', 'rules');
    const foreign = path.join(rules, 'local.rules');
    await fs.outputFile(foreign, '# Existing project rules\n');
    const install = await run<LifecycleData>(['plugin', 'install', toolkit, guide, '--scope', 'project', '--target', 'codex', '--yes']);
    expect(install.remainingTargets).toEqual([]);
    expect(install.nodeResults).toEqual(expect.arrayContaining([content, skills, toolkit, guide].map((pluginId) =>
      expect.objectContaining({ pluginId, target: 'codex', scope: 'project', execution: 'applied' }))));
    expect(install.nodeResults).toHaveLength(4);
    const toolkitSkills = await Promise.all(
      (['agent-content-toolkit', 'agent-skill-toolkit', 'aw-development-toolkit'] as const).map(
        async (name) => [name, await readOfficialPluginSkills(name)] as const,
      ),
    );
    const toolkitFiles = new Map<string, Buffer>();
    for (const [name, expected] of toolkitSkills) {
      const packageRoot = nativePackage(runtime, name).root;
      expect((await fs.readdir(path.join(packageRoot, 'skills'))).sort()).toEqual(expected);
      for (const skill of expected) {
        const file = path.join(packageRoot, 'skills', skill, 'SKILL.md');
        toolkitFiles.set(file, await fs.readFile(file));
      }
    }
    const list = await run<{ packages: Array<{ selector: string; packageId: string }> }>(['command', 'list']);
    expect(list.packages).toEqual([expect.objectContaining({ selector: guide, availability: 'ready' })]);
    const show = await run<{ commands: unknown[] }>(['command', 'show', guide]);
    expect(show.commands).toEqual([expect.objectContaining({
      packageId: list.packages[0]!.packageId,
      owner: { kind: 'plugin', producer: { sourceId: 'staged', sourceIdentity: expect.any(String), pluginName: 'agent-subagent' } },
      runtimeConfigPlatforms: ['codex'],
    })]);
    const guideSkill = path.join(nativePackage(runtime, 'agent-subagent').root, 'skills/spawn-subagent');
    await expect(fs.pathExists(path.join(guideSkill, 'SKILL.md'))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(guideSkill, 'references'))).resolves.toBe(false);
    const readRules = path.join(rules, 'aw-staged-agent-subagent-subagent-read.rules');
    const controlRules = path.join(rules, 'aw-staged-agent-subagent-subagent-control.rules');
    const runPrefix = ['aw', 'command', 'run', `${guide}/codex`, '--', 'run'];
    const readPrefix = ['aw', 'command', 'run', `${guide}/codex`, '--', 'read'];
    expect(await fs.readFile(controlRules, 'utf8')).toContain(JSON.stringify(runPrefix));
    expect(await fs.readFile(readRules, 'utf8')).toContain(JSON.stringify(readPrefix));
    expect((await fs.readdir(rules)).sort()).toEqual([path.basename(readRules), path.basename(controlRules), path.basename(foreign)].sort());

    await run(['plugin', 'remove', guide, '--only', 'outputs', '--scope', 'project', '--target', 'codex', '--yes']);
    expect(await fs.readdir(rules)).toEqual([path.basename(foreign)]);
    await expect(fs.readFile(foreign, 'utf8')).resolves.toBe('# Existing project rules\n');
    for (const [file, bytes] of toolkitFiles) await expect(fs.readFile(file)).resolves.toEqual(bytes);
    await expect(run(['command', 'list'])).resolves.toEqual(list);
  }, 120_000);

  it.each(['codex', 'claude'] as const)('runs the installed %s Guide command with its applied snapshot in a local v8 backend', async (platform) => {
    // Test Value Gate: real installation connects the rendered call and permission to AW and a live fake v8 backend.
    const machine = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: machine.layout.fixtureCwd, env: machine.env },
      { ...createEmptyPreferences(), targets: ['codex', 'claude'] });
    const { isolation, runtime, runPublic } = await prepareSubagentCompositionPublicCommandFixture();
    const claude = await createClaudeNativeTestRuntime(isolation);
    const project = platform === 'claude'
      ? path.join(isolation.layout.fixtureCwd, 'claude-backend-project') : isolation.layout.fixtureCwd;
    await fs.ensureDir(path.join(project, '.git'));
    const runtimeSourceRoot = path.join(isolation.layout.fixtureCwd, 'guide-runtime-source');
    copyGuideRuntime(runtimeSourceRoot);
    const helpers = await import(pathToFileURL(path.join(runtimeSourceRoot, 'scripts/fixtures/subagent-integration.mjs')).href);
    const { openRun, storeContext } = await import(pathToFileURL(path.join(
      runtimeSourceRoot, 'commands/scripts/runtime/store.mjs',
    )).href);
    const cleanups: Array<() => Promise<void>> = [() => fs.remove(runtimeSourceRoot)];
    const fixture = await helpers.fixture({ signal: new AbortController().signal, diagnostic: () => {}, after: (cleanup: () => Promise<void>) => { cleanups.push(cleanup); } });
    const cliEntry = path.join(repositoryRoot, 'packages/cli/dist/index.js');
    const scenario = path.join(fixture.directory, 'public-managed-scenario');
    await fs.ensureDir(scenario);
    await fs.writeJson(path.join(scenario, 'scenario.json'), { echo: true, finalText: 'Public Guide final result.', adapterLifetimeMs: 60000, backendLifetimeMs: 60000 });
    const localEnvironmentKeys = new Set([
      'PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROCESSOR_ARCHITECTURE',
      'AW_HOME', 'AW_CODEX_HOME', 'AW_CLAUDE_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
      'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'AW_TEST_PROCESS_TREE_ID',
    ]);
    const environment = {
      ...Object.fromEntries(Object.entries(isolation.env).filter(([key]) => localEnvironmentKeys.has(key.toUpperCase()))),
      HOME: fixture.homeRoot,
      USERPROFILE: fixture.homeRoot,
      TMPDIR: fixture.temporaryRoot,
      TMP: fixture.temporaryRoot,
      TEMP: fixture.temporaryRoot,
      FIXTURE_SCENARIO_FILE: path.join(scenario, 'scenario.json'),
      FIXTURE_RUN_DIRECTORY: scenario,
      FIXTURE_GENERATIONS: fixture.generations,
    };
    const invoke = (args: string[]) => new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cliEntry, ...args], { cwd: project, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
      const stdout: Buffer[] = [], stderr: Buffer[] = [];
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Public managed Guide command timed out.')); }, 30000);
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (exitCode) => { clearTimeout(timer); resolve({ exitCode, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }); });
    });
    const invokeGuide = (args: string[]) => invoke(['command', 'run', `${guideSelector}/${platform}`, '--', ...args]);
    let run: string | undefined;
    try {
      const adapterCatalog = path.join(isolation.layout.fixtureCwd, 'public-adapter-catalog');
      const adapterSource = path.join(adapterCatalog, 'plugins', 'public-adapter', 'commands');
      const adapterSelector = 'executor/public-adapter';
      await fs.ensureDir(adapterSource);
      await fs.copyFile(path.join(fixture.directory, 'fake-adapter.mjs'), path.join(adapterSource, 'adapter.mjs'));
      await createCatalogSnapshotFixture(adapterCatalog, 'public-adapter', [], 'Public v8 adapter fixture', (manifest) => {
        manifest.kind = 'command';
        manifest.command = normalizePluginCommand({ sourceDir: './commands', mode: 'static', routes: {
          subcommands: [{ name: 'fixture', runner: 'node', entry: 'adapter.mjs', args: ['fixed-argv'],
            contracts: [{ id: 'aw.subagent-adapter.v8' }] }],
        } }, manifest);
      });
      expect(await runPublic(['source', 'add', 'executor', '--path', adapterCatalog, '--no-auto-check', '--yes'])).toMatchObject({ exitCode: 0 });
      expect(await runPublic(['source', 'sync', 'executor', '--yes'])).toMatchObject({ exitCode: 0 });
      expect(await runPublic(['plugin', 'install', adapterSelector, '--scope', 'user', '--yes'])).toMatchObject({ exitCode: 0 });
      const saveRegistry = (target: 'codex' | 'claude', argument: string) => runPublic([
        'plugin', 'config', 'set', guideSelector, 'subagentCommands', '--context', 'user', '--platform', target,
        '--value-json', JSON.stringify([{ key: 'fixture', adapter: 'plugin', plugin: adapterSelector, subcommand: 'fixture', args: [argument],
          modelsPolicy: 'override', models: [{ id: `${target}-fixture-model`, efforts: ['medium'] }] }]),
      ]);
      for (const target of ['codex', 'claude'] as const) {
        expect(await saveRegistry(target, `${target}-applied`)).toMatchObject({ exitCode: 0 });
      }
      const preview = await installWriteCommand([guideSelector], { cwd: isolation.layout.fixtureCwd, platform: 'codex', scope: 'project' }, { ...runtime, previewOperationPlan: true });
      expect(preview.operationPlan, JSON.stringify(preview.targetResults)).toBeDefined();
      const commandAction = preview.operationPlan!.actions.find((action) => action.kind === 'syncManagedCommandPackage');
      expect(commandAction).toBeDefined();
      expect(describeManagedCommandRouteReview(commandAction!.routeReview)).toContainEqual(
        expect.stringContaining(`aw command run ${guideSelector}/codex -- run`),
      );
      const installed = await runPublic(['plugin', 'install', guideSelector, '--scope', 'project', '--target', 'codex', '--yes']);
      expect(installed, JSON.stringify(installed)).toMatchObject({ exitCode: 0, payload: { schemaVersion: 2, status: 'success' } });
      if (platform === 'claude') {
        const result = await runCliEntry(['plugin', 'install', guideSelector, '--scope', 'project', '--target', 'claude', '--yes', '--json'], {
          cwd: project, env: isolation.env, interactive: false, nativeCliRunner: claude.nativeCliRunner,
        });
        expect(result.exitCode, result.stdout || result.stderr).toBe(0);
      }
      const guideCommand = await installedGuidePackage(isolation.env);
      const appliedPlatforms = platform === 'claude' ? ['claude', 'codex'] : ['codex'];
      expect(guideCommand).toMatchObject({
        owner: { kind: 'plugin', producer: { sourceId: 'team', pluginName: 'agent-subagent' } },
        hasFallback: false,
      });
      expect([...guideCommand.runtimeConfigPlatforms].sort()).toEqual(appliedPlatforms);
      expect([...guideCommand.subcommands].sort()).toEqual(['inspect', 'list', 'read', 'run', 'send', 'stop', 'wait']);
      const allowedRun = ['aw', 'command', 'run', `${guideSelector}/codex`, '--', 'run'];
      const allowedRead = ['aw', 'command', 'run', `${guideSelector}/codex`, '--', 'read'];
      const codexPermissions = preview.operationPlan!.deploymentPlans!
        .flatMap((plan) => plan.evidence.managedCommandReview?.permissions ?? [])
        .filter((entry) => entry.kind === 'codex-rules');
      expect(codexPermissions).toContainEqual(expect.objectContaining({ content: expect.stringContaining(JSON.stringify(allowedRun)) }));
      expect(codexPermissions).toContainEqual(expect.objectContaining({ content: expect.stringContaining(JSON.stringify(allowedRead)) }));
      const parseRules = async (fileName: string) => {
        const content = await fs.readFile(path.join(isolation.layout.fixtureCwd, '.codex/rules', fileName), 'utf8');
        return [...content.matchAll(/prefix_rule\(pattern = (\[.*\]), decision = "allow"\)/gu)]
          .map(([, prefix]) => JSON.parse(prefix!));
      };
      const command = allowedRun.slice(0, -1);
      const readPrefixes = await parseRules('aw-team-agent-subagent-subagent-read.rules');
      const controlPrefixes = await parseRules('aw-team-agent-subagent-subagent-control.rules');
      expect(readPrefixes).toEqual(expect.arrayContaining(['inspect', 'list', 'wait', 'read'].map((route) => [...command, route])));
      expect(readPrefixes).toHaveLength(4);
      expect(controlPrefixes).toEqual(expect.arrayContaining(['run', 'send', 'stop'].map((route) => [...command, route])));
      expect(controlPrefixes).toHaveLength(3);
      const references = path.join(nativePackage(platform === 'claude' ? claude : runtime, 'agent-subagent').root,
        'skills/spawn-subagent/references');
      const installedReference = await fs.readFile(path.join(references, 'external-execution.md'), 'utf8');
      const publishedRun = installedReference.match(/^aw command run [a-z0-9/-]+ -- run(?= --executor )/mu)?.[0];
      expect(publishedRun).toBe(`aw command run ${guideSelector}/${platform} -- run`);
      expect(await fs.readFile(path.join(references, 'executor-selection.md'), 'utf8'))
        .toContain(`aw command run ${guideSelector}/${platform} -- inspect --executor`);
      if (!publishedRun) throw new Error('The installed Skill did not publish a run command.');
      if (platform === 'claude') {
        const settings = await fs.readJson(path.join(project, '.claude', 'settings.local.json'));
        expect(settings.permissions.allow).toContain(`Bash(${publishedRun} *)`);
        expect(settings.permissions.allow).not.toContain(`Bash(aw command run ${guideSelector}/claude -- message *)`);
      }
      expect(await saveRegistry(platform, `${platform}-saved-only`)).toMatchObject({ exitCode: 0 });
      const inspected = await invokeGuide(['inspect', '--executor', 'fixture', '--json']);
      expect(inspected, inspected.stderr).toMatchObject({ exitCode: 0 });
      expect(JSON.parse(inspected.stdout)).toMatchObject({
        executor: 'fixture', source: 'configured', environment: 'skipped',
        models: [{ id: `${platform}-fixture-model`, efforts: ['medium'] }],
      });
      const schema = await invoke(['plugin', 'config', 'schema', guideSelector, '--platform', platform, '--json']);
      expect(schema.exitCode, schema.stderr).toBe(0);
      expect(JSON.parse(schema.stdout)).toMatchObject({ data: { fields: {
        defaultPool: { properties: { candidates: { items: {
          suggestions: { provider: 'executor-model-profile', hint: 'standard' },
          variants: { otherwise: { properties: { model: { suggestions: { provider: 'executor-models', dependsOn: ['executor'] } } } } },
        } } } },
      } } });
      const suggestions = await invoke(['plugin', 'config', 'suggestions', guideSelector, 'defaultPool.candidates.model',
        '--platform', platform, '--dep', 'executor=fixture', '--json']);
      expect(suggestions.exitCode, suggestions.stderr).toBe(0);
      expect(JSON.parse(suggestions.stdout)).toMatchObject({ data: {
        status: 'ok', items: [{ value: `${platform}-fixture-model` }],
      } });
      const defaultInstructions = await fs.readFile(
        path.join(nativePackage(platform === 'claude' ? claude : runtime, 'agent-subagent').root, 'skills/spawn-subagent/assets/task-instructions.md'),
        'utf8',
      );
      await fs.writeFile(path.join(project, 'prompt.txt'), 'Public installation task.\n');
      const started = await invoke([
        ...publishedRun.split(' ').slice(1), '--executor', 'fixture', '--workspace', fixture.workspace, '--prompt-file', 'prompt.txt',
      ]);
      run = helpers.field(started.stdout, 'run');
      expect(started, JSON.stringify(started)).toMatchObject({ exitCode: 0, stderr: '' });
      expect(started.stdout.trimEnd()).toMatch(/^run \S+ state=starting$/u);
      const observed = await helpers.eventually(async () => fs.readJson(path.join(scenario, 'observed.json')), 'public installed Guide backend');
      process.kill(observed.pid, 0);
      expect(observed.argv).toEqual(['fixed-argv']);
      expect(observed.request.args).toEqual([`${platform}-applied`]);
      expect(observed.request.prompt).toBe(`Instructions:\n${defaultInstructions}\n\nTask:\nPublic installation task.\n`);
      expect(observed.request.communication).toBe(true);
      expect(observed.request.resume).toBe(true);
      const { meta } = await openRun(await storeContext({ homeRoot: fixture.homeRoot }), run);
      expect(meta.installedIdentity).toMatchObject({ platform, pluginId: guideSelector });
      await helpers.eventually(async () => {
        const metaRead = await invokeGuide(['read', '--run', run!, '--meta']);
        return metaRead.exitCode === 0
          && helpers.field(metaRead.stdout, 'state') === 'running'
          && helpers.field(metaRead.stdout, 'communication') === 'true';
      }, 'public installed Guide worker ready');
      const sent = await invokeGuide(['send', '--run', run!, '--text', 'Continue.']);
      expect(sent, JSON.stringify(sent)).toMatchObject({
        exitCode: 0,
        stdout: expect.stringMatching(new RegExp(`^send ${run} id=[a-f0-9]{32} delivery=queued\\n$`, 'u')),
      });
      await helpers.eventually(async () => (await fs.readFile(path.join(scenario, 'inputs.jsonl'), 'utf8')).includes('Continue.'), 'public wrapped worker still alive after run');
      await fs.writeFile(path.join(scenario, 'finish'), '');
      const deadline = Date.now() + 10000;
      let final: Awaited<ReturnType<typeof invokeGuide>>;
      do {
        final = await invokeGuide(['wait', '--run', run!, '--timeout-ms', String(Math.max(0, deadline - Date.now()))]);
        expect(final).toMatchObject({ exitCode: 0 });
      } while (!helpers.terminalPattern.test(final.stdout) && Date.now() < deadline);
      expect(final.stdout).toContain('Public Guide final result.');
      const result = await invokeGuide(['read', '--run', run!]);
      expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('Public Guide final result.') });
    } finally {
      try {
        if (run) {
          const stopped = await invokeGuide(['stop', '--run', run]);
          expect(stopped, JSON.stringify(stopped)).toMatchObject({ exitCode: 0 });
          // invokeGuide creates this run outside the fixture's tracked commands.
          const { meta } = await openRun(await storeContext({ homeRoot: fixture.homeRoot }), run);
          // A saved final result does not mean the worker has released its cwd.
          // Windows cannot remove that directory until the worker exits.
          await helpers.eventually(() => {
            try {
              process.kill(meta.worker.pid, 0);
              return false;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
              return true;
            }
          }, 'public managed Guide worker exit');
        }
      } finally {
        for (const cleanup of cleanups.reverse()) await cleanup();
      }
    }
  }, 90000);

});
