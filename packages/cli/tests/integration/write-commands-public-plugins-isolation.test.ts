import { describe, beforeEach, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { readRecoveryStatus } from '../../src/lifecycle/world-observer.js';
import { resolvePreferencesPath, writePreferences, createEmptyPreferences } from '../../src/intent/deployment-preferences.js';
import { observeIntent } from '../../src/intent/intent-store.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import path from 'node:path';
import fs from 'fs-extra';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildOperationReviewProjection } from '../../src/tui/operation-review-planner.js';
import { listManagedCommandPackages } from '../../src/utils/managed-command-store.js';
import { commandRuntimeConfigSnapshotPath } from '../../src/utils/managed-command-snapshots.js';
import {
  AW_RUNTIME_CONFIG_BINDING_PATH,
  preparePluginNativeTools,
} from '@lesliechan721/aw-plugin-core';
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

function nativePackage(runtime: { packageRoots: Map<string, string> }, name: string) {
  const matches = [...runtime.packageRoots].filter(([id]) => id.startsWith(`${name}@`));
  expect(matches).toHaveLength(1);
  const [registrationId, root] = matches[0]!;
  return { registrationId, root };
}

const guideSelector = 'team/agent-subagent';

async function installedGuidePackage(env: NodeJS.ProcessEnv) {
  const { packages } = await listManagedCommandPackages(env);
  expect(packages).toEqual([expect.objectContaining({ selector: guideSelector, availability: 'ready' })]);
  return packages[0]!;
}

async function guidePackagePointer(env: NodeJS.ProcessEnv): Promise<string> {
  const { resourceRoot } = await installedGuidePackage(env);
  return path.resolve(resourceRoot!, '..', '..', 'current.json');
}

describe('five namespaced write commands', () => {
  let discoveries = 0;
  beforeEach(async () => {
    discoveries = 0;
    installNativeTestDiscovery({ platforms: ['codex', 'claude', 'pi'], onDiscover: () => { discoveries++; } });
    await fs.ensureDir(path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, '.git'));
  });


  it('keeps one Guide package and applies only the chosen platform across independent projects', async () => {
    // Test Value Gate: the installed Guide agrees with its manifest, rendered calls, and exact host permissions.
    const { isolation, runtime: codex } = await prepareSubagentCompositionPublicCommandFixture();
    const { env, layout: { fixtureCwd: cwd } } = isolation;
    const claudeRoot = path.join(cwd, 'claude-project');
    await fs.ensureDir(path.join(claudeRoot, '.git'));
    const claude = await createClaudeNativeTestRuntime(isolation);
    const piBin = path.join(cwd, 'pi-controlled-bin');
    await fs.outputFile(path.join(piBin, process.platform === 'win32' ? 'pi.exe' : 'pi'), 'controlled client entry', { mode: 0o755 });
    env.PATH = [piBin, env.PATH].filter(Boolean).join(path.delimiter);
    const nativeCliRunner = async (invocation: NativeCliInvocation) => {
      if (['pi', 'pi.exe'].includes(path.basename(invocation.command).toLowerCase())) {
        const piRoot = path.join(invocation.cwd!, '.pi');
        const settings = path.join(piRoot, 'settings.json');
        if (invocation.args[0] === 'install') {
          expect(invocation.args).toContain('--local');
          await fs.outputJson(settings, { packages: [invocation.args.at(-1)] });
          return { exitCode: 0, stderr: '', stdout: '' };
        }
        expect(invocation.args).toEqual(['list']);
        const packages: string[] = await fs.pathExists(settings) ? (await fs.readJson(settings)).packages : [];
        const entries = packages.map((source) => `  ${source}\n    ${path.resolve(piRoot, source)}`);
        return { exitCode: 0, stderr: '',
          stdout: entries.length ? `Project packages:\n${entries.join('\n')}\n` : 'No packages installed.\n' };
      }
      return claude.isClaudeInvocation(invocation) ? claude.nativeCliRunner(invocation) : codex.nativeCliRunner(invocation);
    };
    const run = async (args: string[], targetCwd = cwd) => {
      const result = await runCliEntry([...args, '--json'], { cwd: targetCwd, env, interactive: false, nativeCliRunner });
      expect(result.exitCode, result.stdout || result.stderr).toBe(0);
      return result.parseJsonStdout<{ status: string }>();
    };
    await writePreferences({ scope: 'user', cwd, env }, { ...createEmptyPreferences(), targets: ['pi', 'codex', 'claude'] });
    for (const [platform, hours] of [['codex', 8], ['claude', 48]] as const) {
      await run(['plugin', 'config', 'set', guideSelector, 'subagentRetentionHours',
        '--context', 'user', '--platform', platform, '--value-json', String(hours)]);
    }
    const install = async (platform: 'pi' | 'codex' | 'claude', project = cwd) =>
      expect(await run(['plugin', 'install', guideSelector, '--scope', 'project', '--target', platform, '--yes'], project))
        .toMatchObject({ status: 'success' });
    await install('pi');
    const piSettings = await fs.readJson(path.join(cwd, '.pi', 'settings.json'));
    expect(piSettings.packages).toHaveLength(1);
    const piPackage = path.resolve(cwd, '.pi', piSettings.packages[0]);
    await expect(fs.pathExists(path.join(piPackage, 'agents'))).resolves.toBe(false);
    await expect(fs.pathExists(path.join(piPackage, 'skills', 'spawn-subagent', 'SKILL.md'))).resolves.toBe(true);
    const piCommand = await installedGuidePackage(env);
    expect(piCommand.runtimeConfigPlatforms).toEqual(['pi']);
    await install('codex');
    const codexPackage = await installedGuidePackage(env);
    expect([...codexPackage.runtimeConfigPlatforms].sort()).toEqual(['codex', 'pi']);
    await install('claude', claudeRoot);
    const sharedPackage = await installedGuidePackage(env);
    expect(sharedPackage.packageId).toBe(piCommand.packageId);
    expect([...sharedPackage.runtimeConfigPlatforms].sort()).toEqual(['claude', 'codex', 'pi']);
    for (const runtime of [codex, claude]) {
      const skill = path.join(nativePackage(runtime, 'agent-subagent').root, 'skills/spawn-subagent');
      await expect(fs.pathExists(path.join(skill, 'SKILL.md'))).resolves.toBe(true);
      await expect(fs.pathExists(path.join(skill, 'references'))).resolves.toBe(false);
    }
    const claudeSettings = await fs.readJson(path.join(claudeRoot, '.claude', 'settings.local.json'));
    const allowed: string[] = claudeSettings.permissions.allow;
    expect(new Set(allowed)).toEqual(new Set(['run', 'wait', 'read', 'stop', 'list', 'send', 'inspect']
      .map((route) => `Bash(aw command run ${guideSelector}/claude -- ${route} *)`)));

    const snapshots = (resourceRoot: string) => Promise.all((['codex', 'claude'] as const).map((platform) =>
      fs.readJson(path.join(resourceRoot, commandRuntimeConfigSnapshotPath(platform)))));
    const before = await snapshots(sharedPackage.resourceRoot!);
    expect(before.map((snapshot) => snapshot.effectiveValues.subagentRetentionHours)).toEqual([8, 48]);
    for (const [platform, hours] of [['codex', 12], ['claude', 72]] as const) {
      await run(['plugin', 'config', 'set', guideSelector, 'subagentRetentionHours',
        '--context', 'user', '--platform', platform, '--value-json', String(hours)]);
    }
    expect((await installedGuidePackage(env)).resourceRoot).toBe(sharedPackage.resourceRoot);
    await expect(snapshots(sharedPackage.resourceRoot!)).resolves.toEqual(before);
    expect(await run(['plugin', 'config', 'apply', guideSelector, '--context', 'project', '--platform', 'claude', '--yes'], claudeRoot))
      .toMatchObject({ status: 'success' });
    const updatedPackage = await installedGuidePackage(env);
    expect(updatedPackage.packageId).toBe(sharedPackage.packageId);
    expect(updatedPackage.resourceRoot).not.toBe(sharedPackage.resourceRoot);
    const after = await snapshots(updatedPackage.resourceRoot!);
    expect(after[0]).toEqual(before[0]);
    expect(after[1].effectiveValues.subagentRetentionHours).toBe(72);

    // A runtime-only value must reach the command package even when no host is queried.
    const beforeRuntimeChange = discoveries;
    expect(await run(['plugin', 'config', 'set', guideSelector, 'subagentRetentionHours',
      '--context', 'user', '--platform', 'claude', '--value-json', '96', '--apply', '--yes'], claudeRoot))
      .toMatchObject({ status: 'success' });
    const published = await installedGuidePackage(env);
    const refreshed = await snapshots(published.resourceRoot!);
    expect(refreshed[0]).toEqual(after[0]);
    expect(refreshed[1].effectiveValues.subagentRetentionHours).toBe(96);
    expect(discoveries - beforeRuntimeChange).toBe(0);
  }, 120_000);

  it('cleans exploration project outputs even when the Guide command package pointer is missing', async () => {
    // Missing weak command state must not block cleanup of exact scoped output.
    const machine = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: machine.layout.fixtureCwd, env: machine.env },
      { ...createEmptyPreferences(), targets: ['codex'] });
    const { isolation, runtime, runPublic } = await prepareSubagentCompositionPublicCommandFixture();
    const id = 'team/agent-explore';
    const config = path.join(isolation.layout.fixtureCwd, '.codex', 'config.toml');
    expect(await runPublic(['plugin', 'install', id, '--scope', 'project', '--yes']))
      .toMatchObject({ exitCode: 0, payload: { status: 'success' } });
    const explore = nativePackage(runtime, 'agent-explore');
    expect((await readCodexConfigFile(config)).snapshot.plugins[explore.registrationId]?.enabled).toBe(true);
    await expect(fs.pathExists(path.join(explore.root, 'scripts/aw-instructions.mjs'))).resolves.toBe(true);
    const intentPath = path.join(isolation.layout.fixtureCwd, '.agent-workflows', 'plugin-intents.json');
    const intentBefore = await fs.readFile(intentPath);
    await fs.remove(await guidePackagePointer(isolation.env));
    expect(await runPublic(['plugin', 'remove', '--only', 'outputs', id, '--target', 'codex', '--scope', 'project', '--yes']))
      .toMatchObject({ exitCode: 0, payload: { status: 'success' } });
    const after = (await readCodexConfigFile(config)).snapshot;
    expect(after.plugins[explore.registrationId]?.enabled).not.toBe(true);
    expect((await readCodexConfigFile(path.join(isolation.env.CODEX_HOME!, 'config.toml'))).snapshot.plugins[explore.registrationId]?.enabled).not.toBe(true);
    await expect(fs.readFile(intentPath)).resolves.toEqual(intentBefore);
    await expect(fs.pathExists(path.join(nativePackage(runtime, 'agent-subagent').root, 'skills', 'spawn-subagent', 'SKILL.md'))).resolves.toBe(true);
  }, 30_000);

  it('rematerializes exploration Skill without changing advisor or Guide output through public commands', async () => {
    // Real config apply updates one dynamic consumer and preserves independent packages and the command snapshot.
    const machine = getCurrentSourceTestIsolation();
    await writePreferences({ scope: 'user', cwd: machine.layout.fixtureCwd, env: machine.env },
      { ...createEmptyPreferences(), targets: ['codex'] });
    const { isolation, runtime, runPublic } = await prepareSubagentCompositionPublicCommandFixture();
    const id = 'team/agent-explore';
    const savePool = (model: string, effort: string, apply = false) => runPublic([
      'plugin', 'config', 'set', id, 'explorePool', '--context', 'project', '--platform', 'codex',
      '--value-json', JSON.stringify({ scope: 'strict', candidates: [{ executor: 'native', model, minEffort: effort, maxEffort: effort }] }),
      ...(apply ? ['--apply', '--yes'] : []),
    ]);
    expect(await savePool('initial-explore', 'high')).toMatchObject({ exitCode: 0 });
    expect(await runPublic(['plugin', 'install', id, 'team/agent-advisor', '--scope', 'project', '--yes']))
      .toMatchObject({ exitCode: 0, payload: { status: 'success' } });
    const explore = nativePackage(runtime, 'agent-explore');
    const advisor = nativePackage(runtime, 'agent-advisor');
    const guide = nativePackage(runtime, 'agent-subagent');
    const exploreFile = path.join(explore.root, 'skills/explore-facts/SKILL.md');
    const advisorFile = path.join(advisor.root, 'skills/consult-advisor/SKILL.md');
    const guideSkillFile = path.join(guide.root, 'skills/spawn-subagent/SKILL.md');
    const guideRole = path.join(isolation.layout.fixtureCwd, '.codex/agents/aw-team-agent-subagent-subagent.toml');
    await expect(fs.pathExists(guideRole)).resolves.toBe(false);
    const initialExplore = await fs.readFile(exploreFile, 'utf8');
    const initialAdvisor = await fs.readFile(advisorFile);
    const initialGuideSkill = await fs.readFile(guideSkillFile);
    const initialSnapshot = await installedGuidePackage(isolation.env).then(pack =>
      fs.readJson(path.join(pack.resourceRoot!, commandRuntimeConfigSnapshotPath('codex'))));
    expect(initialExplore).toContain('`initial-explore` | `high`');
    expect(initialExplore).not.toContain('{{aw.fragment:');
    expect(initialSnapshot).toMatchObject({
      allowedKeys: ['subagentCommands', 'subagentRetentionHours', 'budgetProfile', 'modelProfiles'],
      effectiveValues: { subagentCommands: [], subagentRetentionHours: 72, budgetProfile: 'balanced', modelProfiles: [] },
    });
    for (const [root, name] of [[explore.root, 'explore-facts'], [advisor.root, 'consult-advisor']]) {
      const receipt = await fs.readJson(path.join(root!, SKILL_OWNER_MARKER)) as SkillOwnerMarker;
      expect(receipt.nativeProjection?.components.filter(component => component.relativeOutputs.some(file => file.endsWith('/SKILL.md')))
        .map(component => component.nativeName)).toEqual([name]);
      await expect(fs.pathExists(path.join(root!, 'skills', name!, AW_RUNTIME_CONFIG_BINDING_PATH))).resolves.toBe(false);
    }
    expect(await savePool('saved-explore', 'medium')).toMatchObject({ exitCode: 0, payload: { data: { apply: { state: 'skipped' } } } });
    await expect(fs.readFile(exploreFile, 'utf8')).resolves.toBe(initialExplore);
    const applied = await savePool('updated-explore', 'high', true);
    expect(applied, JSON.stringify(applied)).toMatchObject({ exitCode: 0 });
    await expect(fs.readFile(exploreFile, 'utf8')).resolves.toContain('`updated-explore` | `high`');
    await expect(fs.readFile(advisorFile)).resolves.toEqual(initialAdvisor);
    await expect(fs.readFile(guideSkillFile)).resolves.toEqual(initialGuideSkill);
    await expect(fs.pathExists(guideRole)).resolves.toBe(false);
    const guidePackage = await installedGuidePackage(isolation.env);
    await expect(fs.readJson(path.join(guidePackage.resourceRoot!, commandRuntimeConfigSnapshotPath('codex')))).resolves.toEqual(initialSnapshot);
  }, 120_000);

  it('preserves synthetic Codex project roles while adding and removing the user root through public commands', async (test) => {
    // Test Value Gate: shared package activation cannot move or remove independent scoped Agent output.
    const isolation = getCurrentSourceTestIsolation();
    const { env, layout: { fixtureCwd: cwd } } = isolation;
    await writePreferences({ scope: 'user', cwd, env }, { ...createEmptyPreferences(), targets: ['codex'] });
    const timing = createCommandTestTiming(test);
    const pluginName = 'synthetic-role-fixture';
    const selector = `team/${pluginName}`;
    const sourceRoot = path.join(cwd, 'synthetic-role-catalog');
    const pluginRoot = path.join(sourceRoot, 'plugins', pluginName);
    const configureManifest = (manifest: {
      platforms?: string[];
      skills?: string;
      extensions?: Record<string, unknown>;
      command?: Record<string, unknown>;
    }) => {
      manifest.platforms = ['codex'];
      manifest.skills = './skills';
      manifest.extensions = {
        agents: [{ name: 'reviewer', description: 'Synthetic Codex role.', prompt: 'Review carefully.\n' }],
      };
      manifest.command = {
        sourceDir: './commands',
        mode: 'static',
        routes: { subcommands: [{ name: 'ping', runner: 'node', entry: 'ping.mjs' }] },
      };
    };
    await timing.measure('fixture-step', 'catalog.build', async () => {
      await fs.outputFile(
        path.join(pluginRoot, 'skills', 'role-skill', 'SKILL.md'),
        '---\nname: role-skill\ndescription: Synthetic role skill.\n---\nUse reviewer.\n',
      );
      await fs.outputFile(path.join(pluginRoot, 'commands', 'ping.mjs'), 'export {};\n');
      await createCatalogSnapshotFixture(sourceRoot, pluginName, [], 'Synthetic role fixture\n', configureManifest);
      const snapshot = await readCatalogSourcesConfigSnapshot(env);
      await replaceCatalogSourcesConfig({
        config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
        expectedDigest: snapshot.digest,
        env,
      });
      await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    });
    const runtime = await createCodexNativeTestRuntime(isolation);
    const runPublic = async (args: string[]) => {
      const result = await runCliEntry([...args, '--json'], { cwd, env, interactive: false, nativeCliRunner: runtime.nativeCliRunner });
      return { exitCode: result.exitCode, payload: result.parseJsonStdout<Record<string, unknown>>() };
    };
    const roleNames = ['reviewer'];
    const projectRoles = roleNames.map((role) => path.join(cwd, '.codex', 'agents', `aw-team-${pluginName}-${role}.toml`));
    const userRoles = roleNames.map((role) => path.join(env.CODEX_HOME!, 'agents', `aw-team-${pluginName}-${role}.toml`));
    const projectInstall = await runPublic(['plugin', 'install', selector, '--scope', 'project', '--yes']);
    expect(projectInstall, JSON.stringify(projectInstall)).toMatchObject({ exitCode: 0, payload: { schemaVersion: 2, status: 'success' } });
    const cacheRoot = nativePackage(runtime, pluginName).root;
    const registrationId = nativePackage(runtime, pluginName).registrationId;
    for (const file of projectRoles) await expect(fs.pathExists(file)).resolves.toBe(true);
    const projectRoleBytes = await Promise.all(projectRoles.map((file) => fs.readFile(file)));
    const projectLocation = { scope: 'project' as const, cwd, env };
    const userLocation = { scope: 'user' as const, cwd, env };
    const projectIntentBefore = await observeIntent(projectLocation);
    const preferencesPath = await resolvePreferencesPath(userLocation);
    const preferencesBefore = await fs.readFile(preferencesPath);
    const foreignRole = path.join(cwd, '.codex', 'agents', 'foreign.toml');
    await fs.outputFile(foreignRole, 'developer_instructions = "foreign bytes"\n');
    const userInstall = await runPublic(['plugin', 'install', selector, '--scope', 'user', '--yes']);
    expect(userInstall, JSON.stringify(userInstall)).toMatchObject({ exitCode: 0, payload: { schemaVersion: 2, status: 'success',
      data: { nodeResults: [expect.objectContaining({ pluginId: selector, scope: 'user', execution: 'applied' })] } } });
    for (const file of userRoles) await expect(fs.pathExists(file)).resolves.toBe(true);
    for (const [index, file] of projectRoles.entries()) {
      await expect(fs.readFile(file)).resolves.toEqual(projectRoleBytes[index]);
    }
    await expect(observeIntent(projectLocation)).resolves.toEqual(projectIntentBefore);
    const scopedStatus = await readRecoveryStatus({ cwd, env, cliVersion: '1.0.0', targets: ['codex'], nativeCliRunner: runtime.nativeCliRunner });
    expect(scopedStatus.inventory?.filter((entry) => entry.pluginId === selector)
      .flatMap((entry) => entry.targetResults), JSON.stringify(scopedStatus)).toContainEqual(expect.objectContaining({
        scope: 'project', providerScope: 'project', content: 'unknown', satisfaction: 'unknown', blockers: [],
        deploymentObservations: expect.arrayContaining([expect.objectContaining({ after: expect.objectContaining({
          scopeActivation: 'unknown', registration: 'present', consumers: [expect.objectContaining({ activation: 'enabled' })],
        }) })]),
      }));
    expect(scopedStatus.observedTargets?.flatMap((target) => [...target.blockers, ...target.reasons ?? []]).map((diagnostic) => diagnostic.code))
      .not.toContain('dynamicExpectationUnconfirmed');
    expect(scopedStatus.observedTargets?.flatMap((target) => [...target.blockers, ...target.reasons ?? []]).map((diagnostic) => diagnostic.code))
      .not.toContain('platformInputDrift');
    expect(scopedStatus.observedTargets?.flatMap((target) => target.deploymentObservations ?? [])
      .flatMap((observation) => observation.after?.components ?? []).flatMap((component) => component.reasonCodes))
      .not.toContain('componentOutputMissing');
    const userRoleBytes = await Promise.all(userRoles.map((file) => fs.readFile(file)));
    await fs.remove(userRoles[0]!);
    const drifted = await runPublic(['plugin', 'status', selector, '--context', 'user']);
    expect(drifted).toMatchObject({ exitCode: 0, payload: { status: 'success',
      data: { targetCounts: { unit: 'target', blocked: 0, damaged: 1, notInstalled: 0 }, inventory: [expect.objectContaining({
        targetResults: [expect.objectContaining({ summary: 'damaged', satisfaction: 'pending', blockerCodes: [],
          own: expect.objectContaining({ physicalScope: 'user', alignment: expect.objectContaining({ outputHealth: 'damaged' }),
            deployments: [expect.objectContaining({ package: 'present', integrity: 'intact',
              installedComponents: [expect.objectContaining({ id: 'skill:role-skill', presence: 'present' })],
              supplements: [expect.objectContaining({ kind: 'agent', scope: 'user', presence: 'absent' })],
            })],
          }),
        })],
      })] },
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'componentOutputMissing', severity: 'warning',
        subject: { pluginId: selector, target: 'codex', scope: 'user' } })]),
      nextActions: expect.arrayContaining([expect.objectContaining({
        argv: ['aw', 'plugin', 'sync', selector, '--context', 'user', '--target', 'codex'],
      })]) } });
    expect(drifted.payload).not.toMatchObject({ diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'dynamicExpectationUnconfirmed' }),
    ]) });
    const userBeforeSync = await observeIntent(userLocation);
    const synced = await runPublic(['plugin', 'sync', selector, '--context', 'user', '--yes']);
    expect(synced, JSON.stringify(synced)).toMatchObject({ exitCode: 0, payload: { schemaVersion: 2, status: 'success' } });
    await expect(observeIntent(userLocation)).resolves.toEqual(userBeforeSync);
    await expect(observeIntent(projectLocation)).resolves.toEqual(projectIntentBefore);
    for (const [index, file] of userRoles.entries()) await expect(fs.readFile(file)).resolves.toEqual(userRoleBytes[index]);
    for (const [index, file] of projectRoles.entries()) await expect(fs.readFile(file)).resolves.toEqual(projectRoleBytes[index]);
    const { packages } = await listManagedCommandPackages(env);
    const installedCommand = packages.find((entry) => entry.selector === selector);
    expect(installedCommand?.resourceRoot).toBeDefined();
    await fs.writeFile(path.resolve(installedCommand!.resourceRoot!, '..', '..', 'current.json'), '{broken');
    const removed = await runPublic(['plugin', 'remove', selector, '--scope', 'user', '--yes']);
    expect(removed).toMatchObject({ exitCode: 4, payload: {
      status: 'partial', data: { changes: { requirements: 'changed' },
        nodeResults: [expect.objectContaining({ pluginId: selector, scope: 'user', target: 'codex' })] },
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'commandBindingInvalid' })]),
    } });
    await expect(observeIntent(projectLocation)).resolves.toEqual(projectIntentBefore);
    await expect(readFixtureRequirements(userLocation)).resolves.toMatchObject({ roots: [] });
    for (const [index, file] of projectRoles.entries()) await expect(fs.readFile(file)).resolves.toEqual(projectRoleBytes[index]);
    for (const file of userRoles) await expect(fs.pathExists(file)).resolves.toBe(false);
    expect((await readCodexConfigFile(path.join(cwd, '.codex', 'config.toml')))
      .snapshot.plugins[registrationId]?.enabled).toBe(true);
    await expect(fs.pathExists(path.join(cacheRoot, 'skills', 'role-skill', 'SKILL.md'))).resolves.toBe(true);
    await expect(fs.readFile(foreignRole, 'utf8')).resolves.toBe('developer_instructions = "foreign bytes"\n');
    await expect(fs.readFile(preferencesPath)).resolves.toEqual(preferencesBefore);
    const cleanup = (pluginId: string) => runPublic(['plugin', 'remove', '--only', 'outputs', pluginId,
      '--target', 'codex', '--scope', 'project', '--yes']);
    expect(await cleanup(selector)).toMatchObject({ exitCode: 4, payload: { schemaVersion: 2, status: 'partial',
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'commandBindingInvalid' })]),
    } });
    for (const file of projectRoles) await expect(fs.pathExists(file)).resolves.toBe(false);
    await expect(fs.readFile(foreignRole, 'utf8')).resolves.toBe('developer_instructions = "foreign bytes"\n');
    await expect(observeIntent(projectLocation)).resolves.toEqual(projectIntentBefore);
  }, 120_000);
});
