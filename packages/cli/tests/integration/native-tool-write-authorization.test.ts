import path from 'node:path';

import fs from 'fs-extra';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';

import { syncWriteCommand as nativeSyncWriteCommand, uninstallWriteCommand as nativeUninstallWriteCommand } from '../../src/commands/write-commands.js';
import { executeRecovery, prepareRecovery } from '../../src/lifecycle/operation.js';
import { operationPlanNativeToolChanges } from '../../src/commands/operation-plan.js';
import { listManagedCommandPackages, readInstalledCommandProducer, resolveManagedCommand } from '../../src/utils/managed-command-store.js';
import { readIntentFixture, writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { createNativeTestExecution, installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { resolvePreferencesPath, writePreferences } from '../../src/intent/deployment-preferences.js';
import { observeIntent } from '../../src/intent/intent-store.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { runSafeCli } from '../helpers/cli-runtime.js';
import { nativeToolFixture } from '../helpers/native-tools.js';
import { createSyntheticEmbeddedRoot } from '../helpers/embedded-root.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

// Containment helper transport is outside this declaration/Review contract.
vi.mock('../../src/utils/process-tree.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/utils/process-tree.js')>(),
  prepareWindowsJobHelper: async () => process.execPath,
}));

async function nativeWrite(command: typeof nativeSyncWriteCommand, names: string[],
  options: Parameters<typeof nativeSyncWriteCommand>[1], runtime: Parameters<typeof nativeSyncWriteCommand>[2]) {
  const execution = await createNativeTestExecution({ cwd: options.cwd!, scope: options.scope!, env: runtime!.env!,
    selectedTargets: names.map((pluginId) => ({ pluginId, platform: 'claude' as const })) });
  try { return await command(names, options, { ...runtime, executionInput: execution.executionInput }); }
  finally { await execution.dispose(); }
}
const syncWriteCommand: typeof nativeSyncWriteCommand = (names, options, runtime) =>
  nativeWrite(nativeSyncWriteCommand, names, options, runtime);
const uninstallWriteCommand: typeof nativeUninstallWriteCommand = (names, options, runtime) =>
  nativeWrite(nativeUninstallWriteCommand, names, options, runtime);

describe('native declaration confirmation at ordinary write entries', () => {
  beforeEach(() => { installNativeTestDiscovery({ platforms: ['claude', 'opencode'] }); });
  // Test Value Gate: CLI receipts, installed bytes and a real command launch catch lost publication.
  it.each(['generic-only', 'mixed'] as const)('publishes and applies a generic host command (%s)', async (selection) => {
    const isolation = getCurrentSourceTestIsolation();
    const { fixtureCwd: cwd, homeDir } = isolation.layout;
    const env = isolation.env;
    const native = await createClaudeNativeTestRuntime(isolation);
    const sourceRoot = path.join(cwd, 'generic-command-source');
    const selector = 'team/shared';
    const root = path.join(sourceRoot, 'plugins/shared');
    const skillPath = path.join(homeDir, '.agents', 'skills', 'helper', 'SKILL.md');
    const targets = selection === 'mixed' ? ['generic', 'claude'] as const : ['generic'] as const;
    const targetArgs = targets.flatMap((target) => ['--target', target]);
    const tools = nativeToolFixture({ policy: 'preferred' });
    for (const [file, content] of Object.entries(tools.files)) await fs.outputFile(path.join(root, file), content);
    await fs.outputFile(path.join(root, 'skills/helper/README.md'), 'Generic command fixture.\n');
    await fs.outputFile(path.join(root, 'skills/helper/SKILL.md'),
      '---\nname: helper\ndescription: Generic command fixture.\n---\nUse `{{aw.command}}` now.\n');
    async function snapshot(version: string) {
      await fs.outputFile(path.join(root, 'tools/main.mjs'), `console.log(${JSON.stringify(version)})\n`);
      await createCatalogSnapshotFixture(sourceRoot, 'shared', [], 'Generic command fixture.\n', (manifest) => {
        manifest.version = version;
        manifest.platforms = ['generic', 'claude'];
        manifest.skills = './skills';
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'initial' } } };
        manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
          runtimeConfig: { scope: 'common', keys: ['mode'] },
          routes: { fallback: { runner: 'node', entry: 'main.mjs' } } }, manifest);
        manifest.nativeTools = { reader: tools.closure.reader, consumers: tools.closure.consumers,
          definitions: tools.closure.definitions.map(({ key, protocol }) => ({ key, protocol })) };
      });
    }
    async function run(args: string[], json = true) {
      const output = createCapturedCliIo();
      const code = await runSafeCli(json ? [...args, '--json'] : args, { cwd, env, io: output.io,
        interactive: false, nativeCliRunner: native.nativeCliRunner });
      return { code, receipt: json ? JSON.parse(output.readStdout()) : undefined, stdout: output.readStdout() };
    }
    async function assertInstalled(version: string, mode: string) {
      const { packages } = await listManagedCommandPackages(env);
      expect(packages).toHaveLength(1);
      expect(packages[0]).toMatchObject({ selector, runtimeConfigPlatforms: [], requiresPlatformContext: false });
      const resourceRoot = packages[0]!.resourceRoot!;
      expect(resourceRoot.startsWith(path.join(env.AW_HOME!, 'commands', 'packages') + path.sep)).toBe(true);
      expect(await readInstalledCommandProducer(resourceRoot)).toMatchObject({ pluginVersion: version, nativeTools: tools.closure });
      expect(await fs.readJson(path.join(resourceRoot, '.aw/runtime-config/common.json'))).toMatchObject({
        scope: 'common', platform: null, effectiveValues: { mode },
      });
      expect(await fs.readFile(skillPath, 'utf8')).toContain(`Use \`aw command run ${selector} --\` now.`);
    }
    await writePreferences({ scope: 'user', cwd, env }, { schemaVersion: 2, kind: 'aw-deployment-preferences',
      targets: [...targets], exclusions: [] });
    await snapshot('1.0.0');
    expect(await run(['source', 'add', 'team', '--path', sourceRoot, '--no-auto-check'])).toMatchObject({ code: 0 });
    expect(await run(['source', 'sync', 'team', '--yes'])).toMatchObject({ code: 0 });
    const install = await run(['plugin', 'install', selector, '--scope', 'user', '--context', 'user', ...targetArgs, '--yes']);
    expect(install, JSON.stringify(install.receipt)).toMatchObject({ code: 0, receipt: { data: {
      commandResults: [{ selector, action: 'created', state: 'completed' }],
      nodeResults: expect.arrayContaining(targets.map((target) => expect.objectContaining({ target, execution: 'applied' }))),
    } } });
    await assertInstalled('1.0.0', 'initial');

    for (const [version, flags] of [['2.0.0', []], ['3.0.0', ['--rebuild']]] as const) {
      await snapshot(version);
      expect(await run(['source', 'sync', 'team', '--yes'])).toMatchObject({ code: 0 });
      const sync = await run(['plugin', 'sync', selector, '--context', 'user', ...targetArgs, ...flags, '--yes']);
      expect(sync, JSON.stringify(sync.receipt)).toMatchObject({ code: 0, receipt: { data: {
        commandResults: [{ selector, action: 'updated', state: 'completed' }],
      } } });
      await assertInstalled(version, 'initial');
    }
    const set = await run(['plugin', 'config', 'set', selector, 'mode', '--value-json', JSON.stringify('updated'), '--context', 'user']);
    expect(set, JSON.stringify(set.receipt)).toMatchObject({ code: 0 });
    const apply = await run(['plugin', 'config', 'apply', selector, '--context', 'user', ...targetArgs, '--yes']);
    expect(apply, JSON.stringify(apply.receipt)).toMatchObject({ code: 0, receipt: { data: {
      apply: { commandResults: [{ selector, action: 'updated', state: 'completed' }] },
    } } });
    await assertInstalled('3.0.0', 'updated');
    const out = path.join(cwd, 'export');
    const exported = await run(['dev', 'skill', 'export', selector, '--platform', 'generic', '--scope', 'user', '--out', out]);
    expect(exported, JSON.stringify(exported.receipt)).toMatchObject({ receipt: {
      diagnostics: [expect.objectContaining({ code: 'commandReferenceInvalid' })],
    } });
    expect(await fs.pathExists(out)).toBe(false);
  });

  // Test Value Gate: platform-scoped generic snapshots must publish, preserve native snapshots,
  // support commandOnly and full config apply (--platform generic and common), and run via generic selector.
  it.each(['generic-only', 'mixed'] as const)('publishes, applies, and executes platform-scoped generic snapshots (%s)', async (selection) => {
    const isolation = getCurrentSourceTestIsolation();
    const { fixtureCwd: cwd, homeDir } = isolation.layout;
    const env = isolation.env;
    const native = await createClaudeNativeTestRuntime(isolation);
    const sourceRoot = path.join(cwd, 'generic-platform-command-source');
    const selector = 'team/platform-cmd';
    const root = path.join(sourceRoot, 'plugins/platform-cmd');
    const skillPath = path.join(homeDir, '.agents', 'skills', 'helper', 'SKILL.md');
    const targets = selection === 'mixed' ? ['generic', 'claude'] as const : ['generic'] as const;
    const targetArgs = targets.flatMap((target) => ['--target', target]);
    const reportPath = path.join(cwd, 'generic-run-report.json');
    await fs.outputFile(path.join(root, 'tools/main.mjs'), `
import fs from 'node:fs';
import { readCommandRuntimeConfig } from './.aw/command-runtime-config.mjs';
const config = await readCommandRuntimeConfig({ from: import.meta.url, keys: ['mode', 'retention'] });
fs.writeFileSync(process.env.REPORT_PATH, JSON.stringify(config));
`);
    await fs.outputFile(path.join(root, 'scripts/render.mjs'), `
import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const mode = context.config.values.mode ?? 'initial';
const components = context.allowedOutputKinds.includes('skill') ? [{
  id: 'helper',
  kind: 'skill',
  name: 'helper',
  content: {
    files: {
      'SKILL.md': { text: '---\\nname: helper\\ndescription: Generic platform command fixture.\\n---\\nMode=' + mode + '\\nUse \`{{aw.command}}\` now.\\n' },
      'README.md': { text: '# Helper\\n' },
    },
  },
}] : [];
console.log(JSON.stringify({ version: 3, components, omitted: [], unmet: [] }));
`);
    await createCatalogSnapshotFixture(sourceRoot, 'platform-cmd', [], 'Generic platform command fixture.\n', (manifest) => {
      manifest.platforms = ['generic', 'claude'];
      manifest.skills = undefined;
      manifest.requires = { aw: { capabilities: ['aw.managed-commands.v3', 'aw.managed-commands-generic.v1'] } };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
      manifest.artifacts = { configKeys: ['mode'], scopes: ['user'] };
      manifest.config = {
        schemaVersion: 5,
        fields: {
          mode: { type: 'string', default: 'initial' },
          retention: { type: 'number', default: 12 },
        },
      };
      manifest.command = normalizePluginCommand({
        sourceDir: './tools',
        mode: 'static',
        runtimeConfig: { scope: 'platform', keys: ['mode', 'retention'] },
        routes: { fallback: { runner: 'node', entry: 'main.mjs', env: { REPORT_PATH: reportPath } } },
      }, manifest);
    });
    async function run(args: string[], json = true) {
      const output = createCapturedCliIo();
      const code = await runSafeCli(json ? [...args, '--json'] : args, {
        cwd, env, io: output.io, interactive: false, nativeCliRunner: native.nativeCliRunner,
      });
      return { code, receipt: json ? JSON.parse(output.readStdout()) : undefined, stdout: output.readStdout(), stderr: output.readStderr() };
    }
    await writePreferences({ scope: 'user', cwd, env }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: [...targets], exclusions: [],
    });
    expect(await run(['source', 'add', 'team', '--path', sourceRoot, '--no-auto-check'])).toMatchObject({ code: 0 });
    expect(await run(['source', 'sync', 'team', '--yes'])).toMatchObject({ code: 0 });

    const install = await run(['plugin', 'install', selector, '--scope', 'user', '--context', 'user', ...targetArgs, '--yes']);
    expect(install, JSON.stringify(install.receipt)).toMatchObject({
      code: 0,
      receipt: {
        data: {
          commandResults: [{
            selector, action: 'created', state: 'completed',
            invocationSelectors: expect.arrayContaining([`${selector}/generic`]),
          }],
        },
      },
    });
    const showAfterInstall = await run(['command', 'show', selector]);
    expect(showAfterInstall.receipt.data.commands[0]).toMatchObject({
      selector, runtimeConfigScope: 'platform', requiresPlatformContext: true,
      runtimeConfigPlatforms: expect.arrayContaining([...targets]),
    });
    const listAfterInstall = await run(['command', 'list']);
    expect(listAfterInstall.receipt.data.packages[0]).toMatchObject({
      selector, runtimeConfigPlatforms: expect.arrayContaining([...targets]),
    });
    expect(await fs.readFile(skillPath, 'utf8')).toContain(`Mode=initial\nUse \`aw command run ${selector}/generic --\` now.`);

    const runResult = await run(['command', 'run', `${selector}/generic`, '--'], false);
    expect(runResult, runResult.stderr).toMatchObject({ code: 0 });
    expect(await fs.readJson(reportPath)).toMatchObject({
      scope: 'platform', platform: 'generic', values: { mode: 'initial', retention: 12 },
      installedIdentity: { pluginId: selector, platform: 'generic' },
    });

    // commandOnly fast path: only runtimeConfig key (retention) changes on generic
    const retentionApply = await run([
      'plugin', 'config', 'set', selector, 'retention', '--platform', 'generic', '--context', 'user',
      '--value-json', '48', '--apply', '--yes',
    ]);
    expect(retentionApply, JSON.stringify(retentionApply.receipt)).toMatchObject({
      code: 0,
      receipt: {
        data: {
          apply: {
            state: 'succeeded',
            nodeResults: [],
            commandResults: [{ selector, action: 'updated', state: 'completed' }],
          },
        },
      },
    });
    expect(await run(['command', 'run', `${selector}/generic`, '--'], false)).toMatchObject({ code: 0 });
    expect(await fs.readJson(reportPath)).toMatchObject({ values: { mode: 'initial', retention: 48 } });

    // Skill + snapshot path: mode changes on generic
    const modeApply = await run([
      'plugin', 'config', 'set', selector, 'mode', '--platform', 'generic', '--context', 'user',
      '--value-json', JSON.stringify('generic-mode'), '--apply', '--yes',
    ]);
    expect(modeApply, JSON.stringify(modeApply.receipt)).toMatchObject({
      code: 0,
      receipt: {
        data: {
          apply: {
            state: 'succeeded',
            commandResults: [{ selector, action: 'updated', state: 'completed' }],
          },
        },
      },
    });
    expect(await fs.readFile(skillPath, 'utf8')).toContain('Mode=generic-mode');
    expect(await run(['command', 'run', `${selector}/generic`, '--'], false)).toMatchObject({ code: 0 });
    expect(await fs.readJson(reportPath)).toMatchObject({ values: { mode: 'generic-mode', retention: 48 } });

    // common layer change refreshes generic snapshot via runtimeConfigCommonDigests.generic
    const commonUnset = await run(['plugin', 'config', 'unset', selector, 'mode', '--platform', 'generic', '--context', 'user', '--apply', '--yes']);
    expect(commonUnset, JSON.stringify(commonUnset.receipt)).toMatchObject({ code: 0 });
    const commonApply = await run([
      'plugin', 'config', 'set', selector, 'mode', '--context', 'user',
      '--value-json', JSON.stringify('common-mode'), '--apply', '--yes',
    ]);
    expect(commonApply, JSON.stringify(commonApply.receipt)).toMatchObject({ code: 0 });
    expect(await fs.readFile(skillPath, 'utf8')).toContain('Mode=common-mode');
    expect(await run(['command', 'run', `${selector}/generic`, '--'], false)).toMatchObject({ code: 0 });
    expect(await fs.readJson(reportPath)).toMatchObject({ values: { mode: 'common-mode', retention: 48 } });
  });

  // Test Value Gate: projection-only tests cannot prove confirmation precedes
  // requirement, producer, script and platform writes. Use real CLI/catalog/installed state,
  // and the same accepted-plan contract used by the existing Review bridge.
  it('requires explicit confirmation for introduction, binding-only change and deletion, and rejects an old accepted plan', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    const sourceRoot = path.join(cwd, 'native-review-source');
    const pluginRoot = path.join(sourceRoot, 'plugins/native-review');
    const required = nativeToolFixture();
    const preferred = nativeToolFixture({ policy: 'preferred' });
    const native = await createClaudeNativeTestRuntime(isolation);
    const settingsPath = path.join(native.claudeHome, 'settings.json');
    const intentOptions = { scope: 'user' as const, cwd, env };
    const writeOptions = { cwd, platform: 'claude' as const, scope: 'user' as const };

    async function snapshot(fixture: ReturnType<typeof nativeToolFixture> | undefined, fallback?: string) {
      for (const [relative, content] of Object.entries(required.files)) {
        await fs.outputFile(path.join(pluginRoot, relative), content);
      }
      await fs.outputFile(path.join(pluginRoot, 'tools/run.mjs'), 'process.exit(0);\n');
      // A real component makes this exercise native registration and permission writes with package authority.
      await fs.outputFile(path.join(pluginRoot, 'skills/provider/SKILL.md'), '---\nname: provider\ndescription: Native authorization fixture.\n---\nProvider.\n');
      await createCatalogSnapshotFixture(sourceRoot, 'native-review', [], 'Native Review fixture\n', (manifest) => {
        manifest.platforms = ['claude'];
        manifest.skills = './skills';
        manifest.extensions = { permissions: [{ name: 'tool', allow: ['echo hello'] }] };
        manifest.command = normalizePluginCommand({ mode: 'static', sourceDir: './tools',
          routes: { fallback: { runner: 'node', entry: 'run.mjs' } } }, manifest);
        if (fixture) {
          manifest.nativeTools = {
            reader: fixture.closure.reader,
            definitions: fixture.closure.definitions.map((definition) => ({ key: definition.key,
              protocol: definition.protocol })),
            consumers: structuredClone(fixture.closure.consumers),
          };
          if (fallback) manifest.nativeTools.consumers[0]!.tools[0]!.fallback = fallback;
        }
      });
    }
    async function run(args: string[], json = true) {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli(json ? [...args, '--json'] : args, { cwd, env, io: output.io,
        interactive: false, nativeCliRunner: native.nativeCliRunner });
      return { exitCode, receipt: json ? JSON.parse(output.readStdout()) : undefined,
        stdout: output.readStdout(), stderr: output.readStderr() };
    }
    const publicWrite = (command: 'install' | 'sync' | 'reinstall', yes = false) => run([
      'plugin', command === 'reinstall' ? 'sync' : command, 'team/native-review', '--context', 'user',
      ...(command === 'install' ? ['--scope', 'user'] : ['--target', 'claude']),
      ...(command === 'reinstall' ? ['--rebuild'] : []), ...(yes ? ['--yes'] : []),
    ]);
    const sourceSync = () => run(['source', 'sync', 'team', '--yes']);
    await writePreferences(intentOptions, { schemaVersion: 2, kind: 'aw-deployment-preferences',
      targets: ['claude'], exclusions: [] });
    const beforeIntent = await readIntentFixture(intentOptions);
    await snapshot(required);
    expect(await run(['source', 'add', 'team', '--path', sourceRoot, '--no-auto-check']))
      .toMatchObject({ exitCode: 0 });
    expect(await sourceSync()).toMatchObject({ exitCode: 0 });

    const preferencesPath = await resolvePreferencesPath(intentOptions);
    const preferencesBefore = await fs.readFile(preferencesPath);
    const writes = () => native.nativeCliRunner.mock.calls.filter(([call]) =>
      call.args[0] === 'plugin' && (['install', 'uninstall', 'update'].includes(call.args[1] ?? '')
        || call.args[1] === 'marketplace' && ['add', 'remove', 'update'].includes(call.args[2] ?? '')));
    const writesBefore = writes().length;
    const refusedIntroduction = await publicWrite('install');
    expect(refusedIntroduction).toMatchObject({ exitCode: 3, receipt: { schemaVersion: 2, status: 'blocked', data: { changes: { requirements: 'none', preferences: 'none', config: 'none', outputs: 'none' }, confirmation: { required: true, provided: false } } } });
    expect(JSON.stringify(refusedIntroduction.receipt)).toContain('confirmationRequired');
    expect((await listManagedCommandPackages(env)).packages).toEqual([]);
    expect(await fs.pathExists(settingsPath)).toBe(false);
    expect(beforeIntent.roots).toEqual([]);
    expect(await observeIntent(intentOptions)).toMatchObject({ state: 'absent' });
    expect(await fs.readFile(preferencesPath)).toEqual(preferencesBefore);
    expect(await fs.pathExists(path.join(env.AW_HOME!, 'plugin-config/team/native-review/config.json'))).toBe(false);
    expect(await fs.pathExists(path.join(env.AW_HOME!, 'platforms/claude'))).toBe(false);
    expect(writes()).toHaveLength(writesBefore);

    const installedText = await run(['plugin', 'install', 'team/native-review',
      '--scope', 'user', '--context', 'user', '--yes', '--verbose'], false);
    expect(installedText.exitCode, installedText.stdout).toBe(0);
    expect(installedText.stdout).toMatch(/Native Tools\n\s+• team\/native-review\n(?:[^\n]+\n)*?\s+after: job · aw.windows-job.v1 · plugin-command · win32 · required/u);
    const initialProducer = await readInstalledCommandProducer((await listManagedCommandPackages(env)).packages[0]!.resourceRoot!);
    const initialSettings = await fs.readFile(settingsPath, 'utf8');
    const initialIntent = await readIntentFixture(intentOptions);
    expect(initialProducer.nativeTools).toEqual(required.closure);
    async function unchanged() {
      expect(await readInstalledCommandProducer((await listManagedCommandPackages(env)).packages[0]!.resourceRoot!)).toEqual(initialProducer);
      expect(await fs.readFile(settingsPath, 'utf8')).toBe(initialSettings);
      expect(await readIntentFixture(intentOptions)).toEqual(initialIntent);
    }

    await snapshot(preferred);
    expect(await sourceSync()).toMatchObject({ exitCode: 0 });
    for (const command of ['sync', 'reinstall'] as const) {
      const refused = await publicWrite(command);
      expect(refused).toMatchObject({
        exitCode: 3, receipt: {
          schemaVersion: 2,
          status: 'blocked',
          data: {}
        }
      });
      expect(JSON.stringify(refused.receipt)).toContain('confirmationRequired');
      await unchanged();
    }
    const reviewed = await syncWriteCommand(['team/native-review'], writeOptions, { ...native.runtime, previewOperationPlan: true });
    expect(operationPlanNativeToolChanges(reviewed.operationPlan!)).toEqual([expect.objectContaining({
      producer: expect.objectContaining({ sourceId: 'team', pluginName: 'native-review' }),
      after: expect.objectContaining({
        consumers: [expect.objectContaining({
          tools: [expect.objectContaining({ policy: 'preferred', fallback: 'portable' })],
        })],
      }),
    })]);
    const acceptedReview = { ...native.runtime, reviewedNativePlan: reviewed.operationPlan!, expectedPlanFingerprint: reviewed.operationPlan!.planFingerprint };
    await snapshot(preferred, 'portable-two');
    expect(await sourceSync()).toMatchObject({ exitCode: 0 });
    const stale = await syncWriteCommand(['team/native-review'], writeOptions, acceptedReview);
    expect(stale.overallState).toBe('failed');
    expect(JSON.stringify(stale)).toContain('operationPlanStale');
    await unchanged();

    const current = await syncWriteCommand(['team/native-review'], writeOptions, { ...native.runtime, previewOperationPlan: true });
    const accepted = await syncWriteCommand(['team/native-review'], writeOptions, {
      ...native.runtime, reviewedNativePlan: current.operationPlan!, expectedPlanFingerprint: current.operationPlan!.planFingerprint,
    });
    expect(accepted.overallState, JSON.stringify(accepted)).toBe('succeeded');
    const changedProducer = await readInstalledCommandProducer((await listManagedCommandPackages(env)).packages[0]!.resourceRoot!);
    expect(changedProducer.nativeTools!.definitions).toEqual(initialProducer.nativeTools!.definitions);
    expect(changedProducer.nativeTools!.consumers[0]!.tools[0]).toMatchObject({ policy: 'preferred', fallback: 'portable-two' });

    await snapshot(undefined);
    expect(await sourceSync()).toMatchObject({ exitCode: 0 });
    const refusedDeletion = await publicWrite('sync');
    expect(refusedDeletion).toMatchObject({
      exitCode: 3, receipt: {
        schemaVersion: 2,
        status: 'blocked',
        data: {}
      }
    });
    expect(JSON.stringify(refusedDeletion.receipt)).toContain('confirmationRequired');
    expect(await readInstalledCommandProducer((await listManagedCommandPackages(env)).packages[0]!.resourceRoot!)).toEqual(changedProducer);
    const removedText = await run(['plugin', 'sync', 'team/native-review', '--target', 'claude',
      '--context', 'user', '--yes', '--verbose'], false);
    expect(removedText.exitCode, removedText.stdout).toBe(0);
    expect(removedText.stdout).toMatch(/Native Tools\n\s+• team\/native-review\n\s+before: job · aw.windows-job.v1 · plugin-command · win32 · preferred · fallback=portable-two/u);
    expect((await readInstalledCommandProducer((await listManagedCommandPackages(env)).packages[0]!.resourceRoot!)).nativeTools).toBeUndefined();
  }, 45_000);

  // Test Value Gate: selection and confirmation in the public command must also cover Portable-only
  // updates, and an accepted Review must become stale if visible permission evidence changes.
  it.each(['native', 'mixed', 'generic-target', 'generic-only'] as const)('withdraws the shared package once on a confirmed %s update', async (delivery) => {
    const isolation = getCurrentSourceTestIsolation();
    const { fixtureCwd: cwd } = isolation.layout;
    const env = isolation.env;
    const native = await createClaudeNativeTestRuntime(isolation);
    const sourceRoot = path.join(cwd, 'multi-host-source');
    const root = path.join(sourceRoot, 'plugins/multi');
    const selector = 'team/multi';
    async function snapshot(command: boolean) {
      if (!command && delivery === 'generic-only') {
        await Promise.all(['claude', 'opencode'].map((platform) => fs.remove(path.join(root, platform))));
      }
      await fs.outputFile(path.join(root, 'tools/main.mjs'), 'process.exitCode = 0;\n');
      await fs.outputFile(path.join(root, 'skills/helper/README.md'), 'Multi-host fixture.\n');
      await fs.outputFile(path.join(root, 'skills/helper/SKILL.md'), '---\nname: helper\ndescription: Multi-host fixture.\n---\nHelper.\n');
      await createCatalogSnapshotFixture(sourceRoot, 'multi', [], 'Multi-host fixture.\n', (manifest) => {
        manifest.platforms = command || delivery !== 'generic-only' ? ['opencode', 'claude', 'generic'] : ['generic'];
        manifest.skills = './skills';
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'test' } } };
        if (command) manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
          runtimeConfig: { keys: ['mode'] }, routes: { fallback: { runner: 'node', entry: 'main.mjs' } } }, manifest);
        else manifest.version = '2.0.0';
      });
    }
    async function publicCli(...args: string[]) {
      const output = createCapturedCliIo();
      const code = await runSafeCli([...args, '--json'], { cwd, env, io: output.io, interactive: false, nativeCliRunner: native.nativeCliRunner });
      return { code, receipt: JSON.parse(output.readStdout()) };
    }
    await snapshot(true);
    expect(await publicCli('source', 'add', 'team', '--path', sourceRoot, '--no-auto-check')).toMatchObject({ code: 0 });
    expect(await publicCli('source', 'sync', 'team', '--yes')).toMatchObject({ code: 0 });
    await writePreferences({ scope: 'user', cwd, env }, { schemaVersion: 2, kind: 'aw-deployment-preferences',
      targets: ['claude', 'opencode'], exclusions: [] });
    const installation = await publicCli('plugin', 'install', selector, '--scope', 'user', '--context', 'user', '--yes');
    expect(installation, JSON.stringify(installation)).toMatchObject({ code: 0, receipt: { data: {
      commandResults: [{ selector, action: 'created', state: 'completed', hasFallback: true }],
    } } });
    const { packages } = await listManagedCommandPackages(env);
    expect(packages).toHaveLength(1);
    expect(packages[0]!.runtimeConfigPlatforms.sort()).toEqual(['claude', 'opencode']);
    if (delivery !== 'native') {
      await writePreferences({ scope: 'user', cwd, env }, { schemaVersion: 2, kind: 'aw-deployment-preferences',
        targets: ['claude', 'opencode', 'generic'], exclusions: [] });
      const portable = await publicCli('plugin', 'sync', selector, '--context', 'user', '--target', 'generic', '--yes');
      expect(portable, JSON.stringify(portable)).toMatchObject({ code: 0, receipt: { data: {
        commandResults: [{ selector, action: 'updated', state: 'completed' }],
        nodeResults: [{ target: 'generic', execution: 'applied' }],
      } } });
      const afterGenericSync = (await listManagedCommandPackages(env)).packages[0]!;
      expect([...afterGenericSync.runtimeConfigPlatforms].sort()).toEqual(['claude', 'generic', 'opencode']);
      expect(await fs.readJson(path.join(afterGenericSync.resourceRoot!, '.aw/runtime-config/generic.json')))
        .toMatchObject({ scope: 'platform', platform: 'generic', effectiveValues: { mode: 'test' } });
      if (delivery === 'generic-target') {
        expect(await publicCli('plugin', 'config', 'set', selector, 'mode', '--platform', 'generic', '--context', 'user',
          '--value-json', JSON.stringify('generic-only'))).toMatchObject({ code: 0 });
        const apply = await publicCli('plugin', 'config', 'apply', selector, '--platform', 'generic', '--context', 'user', '--yes');
        expect(apply, JSON.stringify(apply)).toMatchObject({ code: 0, receipt: { data: {
          apply: { commandResults: [{ selector, action: 'updated', state: 'completed' }] },
        } } });
        const { packages: afterApply } = await listManagedCommandPackages(env);
        expect([...afterApply[0]!.runtimeConfigPlatforms].sort()).toEqual(['claude', 'generic', 'opencode']);
        expect(await fs.readJson(path.join(afterApply[0]!.resourceRoot!, '.aw/runtime-config/generic.json')))
          .toMatchObject({ scope: 'platform', platform: 'generic', effectiveValues: { mode: 'generic-only' } });
      }
    }
    await snapshot(false);
    expect(await publicCli('source', 'sync', 'team', '--yes')).toMatchObject({ code: 0 });
    const targetArgs = delivery === 'generic-target' ? ['--target', 'generic'] : [];
    const cancelled = await publicCli('plugin', 'sync', selector, '--context', 'user', ...targetArgs);
    expect(cancelled, JSON.stringify(cancelled)).toMatchObject({ code: 3, receipt: { status: 'blocked', data: { confirmation: { effects: expect.arrayContaining([
      expect.objectContaining({ code: 'removeCommandPackage', impact: 'user-wide', subject: { pluginId: selector, scope: 'user' } }),
    ]) } } } });
    expect((await resolveManagedCommand(`${selector}/claude`, env)).launch.entry).toBe('main.mjs');
    if (delivery === 'generic-target') {
      const review = await prepareRecovery('sync', [selector], {
        cwd, env, scope: 'user', context: 'user', cliVersion: '99.0.0', targets: ['generic'],
      }, native.runtime);
      expect(review.portableCommandWithdrawals).toContainEqual(expect.objectContaining({ kind: 'removeManagedCommandPackage', pluginId: selector }));
      const portable = review.actionGraph?.nodes.find((node) => node.kind === 'unit-mutation'
        && node.subject.pluginId === selector && node.subject.target === 'generic' && node.subject.scope === 'user');
      expect(portable).toBeDefined();
      expect(review.actionGraph?.nodes).toContainEqual(expect.objectContaining({ kind: 'command-package',
        selector, packageId: packages[0]!.packageId, action: 'remove', dependsOn: [portable!.id] }));
      const settings = path.join(native.claudeHome, 'settings.json');
      const before = await fs.readJson(settings);
      try {
        await fs.outputJson(settings, { ...before, permissions: { allow: [`Bash(aw command run ${selector}/claude -- *)`] } });
        const stale = await executeRecovery(review, { yes: true });
        expect(stale).toMatchObject({ ok: false, blockers: expect.arrayContaining([expect.objectContaining({ code: 'operationReviewStale' })]),
          outputsMayHaveChanged: false });
        expect((await resolveManagedCommand(`${selector}/claude`, env)).launch.entry).toBe('main.mjs');
      } finally {
        await review.context.dispose();
        await fs.outputJson(settings, before);
      }
    }
    const updated = await publicCli('plugin', 'sync', selector, '--context', 'user', ...targetArgs, '--yes');
    expect(updated, JSON.stringify(updated)).toMatchObject({ code: 0, receipt: { data: {
      changes: { outputs: 'changed' },
      commandResults: [{ selector, action: 'removed', availability: 'removed', blockerCodes: [] }],
    } } });
    expect(await fs.pathExists(path.join(env.AW_HOME!, 'commands', 'packages', packages[0]!.packageId))).toBe(false);
    await expect(resolveManagedCommand(selector, env)).rejects.toMatchObject({ code: 'commandNotFound' });
  });

  it('preserves shared native producer authority during a scoped Skill uninstall', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    const authoringRoot = path.join(cwd, 'native-removal-authoring');
    const pluginRoot = path.join(authoringRoot, 'plugins/native-removal');
    const fixture = nativeToolFixture();
    for (const [relative, content] of Object.entries(fixture.files)) {
      await fs.outputFile(path.join(pluginRoot, relative), content);
    }
    await fs.outputFile(path.join(pluginRoot, 'skills/provider/SKILL.md'), '---\nname: provider\ndescription: Native removal fixture.\n---\n{{aw.command}}\n');
    await fs.outputFile(path.join(pluginRoot, 'tools/run.mjs'), 'process.exit(0);\n');
    const configure: NonNullable<Parameters<typeof createCatalogSnapshotFixture>[4]> = (manifest) => {
      manifest.platforms = ['claude'];
      manifest.skills = './skills';
      manifest.command = normalizePluginCommand({ mode: 'static', sourceDir: './tools',
          routes: { fallback: { runner: 'node', entry: 'run.mjs' } } }, manifest);
      manifest.nativeTools = { reader: fixture.closure.reader, definitions: fixture.closure.definitions.map((definition) => ({
        key: definition.key, protocol: definition.protocol,
      })), consumers: structuredClone(fixture.closure.consumers) };
    };
    await createCatalogSnapshotFixture(authoringRoot, 'native-removal', [], 'Native removal fixture\n', configure);
    await fs.copy(path.resolve(import.meta.dirname, '../../../../plugins/marketplace-source.json'),
      path.join(authoringRoot, 'plugins/marketplace-source.json'));
    const sourceRoot = await createSyntheticEmbeddedRoot(authoringRoot);
    await fs.outputJson(path.join(sourceRoot, '.aw-generated.json'), { schemaVersion: 1, kind: 'catalog',
      workspaceIdentity: 'fixture:native-removal', sourceIdentity: `sha256:${'b'.repeat(64)}` });
    const native = await createClaudeNativeTestRuntime(isolation);
    async function run(args: string[]) {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], {
        cwd, env, io: output.io,
        interactive: false, nativeCliRunner: native.nativeCliRunner
      });
      return { exitCode, receipt: JSON.parse(output.readStdout()) };
    }
    expect(await run(['source', 'add', 'team', '--path', sourceRoot, '--no-auto-check'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'team'])).toMatchObject({ exitCode: 0 });
    await writePreferences({ scope: 'user', cwd, env }, { schemaVersion: 2, kind: 'aw-deployment-preferences',
      targets: ['claude'], exclusions: [] });
    const selection = ['team/native-removal', '--scope', 'user', '--context', 'user'];
    const installed = await run(['plugin', 'install', ...selection, '--yes']);
    expect(installed, JSON.stringify(installed)).toMatchObject({
      exitCode: 0, receipt: {
        schemaVersion: 2,
        status: 'success',
        data: {}
      }
    });
    await fs.ensureDir(path.join(cwd, '.git'));
    const sharedActivation = await run(['plugin', 'install', 'team/native-removal', '--scope', 'project', '--context', 'project', '--yes']);
    expect(sharedActivation, JSON.stringify(sharedActivation)).toMatchObject({ exitCode: 0 });
    const command = (await listManagedCommandPackages(env)).packages[0]!;
    const before = await readInstalledCommandProducer(command.resourceRoot!);
    const installedNative = await fs.readJson(native.installedPath);
    const intentOptions = { cwd, env, scope: 'user' as const };
    expect(before.nativeTools).toEqual(fixture.closure);
    const preview = await uninstallWriteCommand(['team/native-removal'], { cwd, platform: 'claude', scope: 'user' },
      { ...native.runtime, previewOperationPlan: true });
    expect(operationPlanNativeToolChanges(preview.operationPlan!)).toEqual([]);
    const removed = await run(['plugin', 'remove', ...selection, '--yes']);
    expect(removed, JSON.stringify(removed)).toMatchObject({
      exitCode: 0, receipt: {
        schemaVersion: 2,
        status: 'success',
        data: {}
      }
    });
    expect(removed.receipt.data.nativeToolChanges ?? []).toEqual([]);
    expect(await readInstalledCommandProducer(command.resourceRoot!)).toEqual(before);
    expect((await resolveManagedCommand(command.selector, env)).producer!.nativeTools).toEqual(fixture.closure);
    expect(await fs.readJson(native.installedPath)).toEqual(installedNative);
    expect((await readIntentFixture(intentOptions)).roots).toEqual([]);
  });

  // Test Value Gate: a retained Native Skill does not exercise deletion of AW-owned
  // command resources. A real command package must survive an unconfirmed removal,
  // then disappear with its binding after the existing --yes confirmation.
  it.each(['id', 'selector', 'force'] as const)('requires confirmation and reports removal of an owned command package through %s', async (entry) => {
    const isolation = getCurrentSourceTestIsolation();
    const cwd = isolation.layout.fixtureCwd;
    const env = isolation.env;
    await fs.ensureDir(path.join(cwd, '.git'));
    const sourceRoot = path.join(cwd, 'owned-native-source');
    const fixture = nativeToolFixture();
    const pluginRoot = path.join(sourceRoot, 'plugins/owned-native');
    const packageSource = path.join(pluginRoot, 'tools');
    for (const [relative, content] of Object.entries(fixture.files)) {
      await fs.outputFile(path.join(pluginRoot, relative), content);
    }
    await fs.outputFile(path.join(packageSource, 'run.mjs'), 'process.exit(0);\n');
    await createCatalogSnapshotFixture(sourceRoot, 'owned-native', [], 'Owned native fixture\n', (manifest) => {
      manifest.platforms = ['claude'];
      manifest.extensions = { permissions: [{ name: 'tool', allow: ['echo hello'] }] };
      manifest.command = normalizePluginCommand({ mode: 'static', sourceDir: './tools',
          routes: { fallback: { runner: 'node', entry: 'run.mjs' } } }, manifest);
      manifest.nativeTools = { reader: fixture.closure.reader, definitions: fixture.closure.definitions.map((definition) => ({
        key: definition.key, protocol: definition.protocol,
      })), consumers: structuredClone(fixture.closure.consumers) };
    });
    const native = await createClaudeNativeTestRuntime(isolation);
    async function run(args: string[]) {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], {
        cwd, env, io: output.io,
        interactive: false, nativeCliRunner: native.nativeCliRunner
      });
      return { exitCode, receipt: JSON.parse(output.readStdout()) };
    }
    expect(await run(['source', 'add', 'team', '--path', sourceRoot, '--no-auto-check'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'team'])).toMatchObject({ exitCode: 0 });
    const id = 'team/owned-native';
    expect(await run(['command', 'package', 'sync', id, '--yes'])).toMatchObject({ exitCode: 0 });
    const installed = (await listManagedCommandPackages(env)).packages[0]!;
    const producer = installed.owner.producer;
    const resourceRoot = installed.resourceRoot!;
    const intentOptions = { cwd, env, scope: 'project' as const };
    await writeIntentFixture(intentOptions, { roots: [{ pluginId: 'team/owned-native' }], targets: ['claude'] });
    const beforeIntent = await readIntentFixture(intentOptions);
    const preferencesPath = await resolvePreferencesPath(intentOptions);
    const beforePreferences = await fs.readFile(preferencesPath);
    const beforePayload = await fs.readFile(path.join(resourceRoot, 'run.mjs'));
    const before = await readInstalledCommandProducer(resourceRoot);
    expect((await resolveManagedCommand(id, env)).producer).toEqual(before);
    const request = ['command', 'package', 'remove',
      entry === 'selector' ? id : installed.packageId,
      ...(entry === 'force' ? ['--force'] : []),
    ];
    const refused = await run(request);
    expect(refused, JSON.stringify(refused)).toMatchObject({
      exitCode: 3, receipt: {
        schemaVersion: 2,
        status: 'blocked',
        diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
        data: {}
      }
    });
    expect(await readInstalledCommandProducer(resourceRoot)).toEqual(before);
    expect((await resolveManagedCommand(id, env)).producer).toEqual(before);
    expect(await readIntentFixture(intentOptions)).toEqual(beforeIntent);
    expect(await fs.readFile(preferencesPath)).toEqual(beforePreferences);
    expect(await fs.readFile(path.join(resourceRoot, 'run.mjs'))).toEqual(beforePayload);
    const removed = await run([...request, '--yes']);
    expect(removed, JSON.stringify(removed)).toMatchObject({
      exitCode: 0, receipt: {
        schemaVersion: 2,
        status: 'success',
        data: {}
      }
    });
    expect(removed.receipt.data.nativeToolChanges).toEqual([{ producer, before: fixture.closure, after: null }]);
    expect(await fs.pathExists(resourceRoot)).toBe(false);
    await expect(resolveManagedCommand(id, env)).rejects.toMatchObject({ code: 'commandNotFound' });
    expect(await readIntentFixture(intentOptions)).toEqual(beforeIntent);
    expect(await fs.readFile(preferencesPath)).toEqual(beforePreferences);
  });

  // Test Value Gate: in mixed Native + generic installs, a blocked platform must never receive a published
  // runtime-config snapshot or become runnable via aw command run.
  it('isolates blocked platform snapshots in both directions of mixed Native + generic installs', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const { fixtureCwd: cwd, homeDir } = isolation.layout;
    const env = isolation.env;
    const native = await createClaudeNativeTestRuntime(isolation);
    const run = async (args: string[]) => {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], {
        cwd, env, io: output.io, interactive: false, nativeCliRunner: native.nativeCliRunner,
      });
      return { exitCode, payload: JSON.parse(output.readStdout()), stderr: output.readStderr() };
    };

    // Part A: claude healthy, generic blocked by foreign skill
    const sourceA = path.join(cwd, 'mixed-block-a');
    await fs.outputFile(path.join(sourceA, 'plugins/mix-a/tools/echo.mjs'), 'console.log("ok");\n');
    await fs.outputFile(path.join(sourceA, 'plugins/mix-a/skills/mix-skill/README.md'), '# mix\n');
    await fs.outputFile(path.join(sourceA, 'plugins/mix-a/skills/mix-skill/SKILL.md'), '---\nname: mix-skill\ndescription: mix\n---\nMix\n');
    await createCatalogSnapshotFixture(sourceA, 'mix-a', [], 'Mix A\n', (manifest) => {
      manifest.platforms = ['claude', 'generic'];
      manifest.skills = './skills';
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'v1' } } };
      manifest.command = normalizePluginCommand({
        sourceDir: './tools', mode: 'static',
        runtimeConfig: { scope: 'platform', keys: ['mode'] },
        routes: { subcommands: [{ name: 'echo', runner: 'node', entry: 'echo.mjs' }] },
      }, manifest);
    });
    await fs.outputFile(path.join(homeDir, '.agents/skills/mix-skill/SKILL.md'), '---\nname: mix-skill\ndescription: foreign\n---\nFOREIGN\n');
    expect(await run(['source', 'add', 'mixa', '--path', sourceA, '--no-auto-check'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'mixa'])).toMatchObject({ exitCode: 0 });
    expect(await run(['target', 'set', 'claude', 'generic'])).toMatchObject({ exitCode: 0 });
    const instA = await run(['plugin', 'install', 'mixa/mix-a', '--scope', 'user', '--target', 'claude', '--target', 'generic', '--yes']);
    expect(instA, JSON.stringify(instA)).toMatchObject({
      exitCode: 4,
      payload: {
        status: 'partial',
        data: {
          nodeResults: expect.arrayContaining([
            expect.objectContaining({ pluginId: 'mixa/mix-a', target: 'claude', execution: 'applied' }),
            expect.objectContaining({ pluginId: 'mixa/mix-a', target: 'generic', execution: 'not-run' }),
          ]),
        },
      },
    });
    const pkgA = (await listManagedCommandPackages(env)).packages.find((pkg) => pkg.selector === 'mixa/mix-a');
    expect(pkgA?.runtimeConfigPlatforms).toEqual(['claude']);
    await expect(resolveManagedCommand('mixa/mix-a/generic', env, { args: ['echo'] })).rejects.toMatchObject({ code: 'commandRuntimeConfigMissing' });

    // Part B: dependency-bearing command plugin where opencode is blocked by foreign dep-base skill and generic is healthy
    const sourceB = path.join(cwd, 'mixed-block-b');
    await fs.outputFile(path.join(sourceB, 'plugins/dep-base/skills/base-skill/README.md'), '# base\n');
    await fs.outputFile(path.join(sourceB, 'plugins/dep-base/skills/base-skill/SKILL.md'), '---\nname: base-skill\ndescription: base\n---\nBase\n');
    await fs.outputFile(path.join(sourceB, 'plugins/upstream-cmd/skills/up-skill/README.md'), '# up\n');
    await fs.outputFile(path.join(sourceB, 'plugins/upstream-cmd/skills/up-skill/SKILL.md'), '---\nname: up-skill\ndescription: up\n---\nUp\n');
    await fs.outputFile(path.join(sourceB, 'plugins/upstream-cmd/tools/echo.mjs'), 'console.log("ok");\n');
    await fs.outputFile(path.join(sourceB, 'plugins/downstream-app/skills/app-skill/README.md'), '# app\n');
    await fs.outputFile(path.join(sourceB, 'plugins/downstream-app/skills/app-skill/SKILL.md'), '---\nname: app-skill\ndescription: app\n---\nApp\n');
    await createDependencyCatalogSnapshotFixture(sourceB, [
      { name: 'dep-base', configureManifest(manifest) { manifest.platforms = ['opencode', 'generic']; manifest.skills = './skills'; } },
      { name: 'upstream-cmd', dependencies: ['dep-base'], configureManifest(manifest) {
        manifest.platforms = ['opencode', 'generic'];
        manifest.skills = './skills';
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'v1' } } };
        manifest.command = normalizePluginCommand({
          sourceDir: './tools', mode: 'static',
          runtimeConfig: { scope: 'platform', keys: ['mode'] },
          routes: { subcommands: [{ name: 'echo', runner: 'node', entry: 'echo.mjs' }] },
        }, manifest);
      } },
      { name: 'downstream-app', dependencies: ['upstream-cmd'], configureManifest(manifest) {
        manifest.platforms = ['opencode', 'generic']; manifest.skills = './skills';
      } },
    ]);
    const opencodeConfigDir = env.OPENCODE_CONFIG_DIR ?? path.join(env.XDG_CONFIG_HOME ?? path.join(homeDir, '.config'), 'opencode');
    await fs.outputFile(path.join(opencodeConfigDir, 'plugins/aw-mixb-dep-base/skills/base-skill/FOREIGN.txt'), 'foreign\n');
    expect(await run(['source', 'add', 'mixb', '--path', sourceB, '--no-auto-check'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'mixb'])).toMatchObject({ exitCode: 0 });
    await writePreferences({ scope: 'user', cwd, env }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['opencode', 'generic'], exclusions: [],
    });
    const instB = await run(['plugin', 'install', 'mixb/downstream-app', '--scope', 'user', '--target', 'opencode', '--target', 'generic', '--yes']);
    expect(instB, JSON.stringify(instB)).toMatchObject({
      exitCode: 4,
      payload: {
        status: 'partial',
        data: {
          nodeResults: expect.arrayContaining([
            expect.objectContaining({ pluginId: 'mixb/dep-base', target: 'opencode', execution: 'not-run' }),
            expect.objectContaining({ pluginId: 'mixb/upstream-cmd', target: 'opencode', execution: 'not-run' }),
            expect.objectContaining({ pluginId: 'mixb/downstream-app', target: 'opencode', execution: 'not-run' }),
            expect.objectContaining({ pluginId: 'mixb/dep-base', target: 'generic', execution: 'applied' }),
            expect.objectContaining({ pluginId: 'mixb/upstream-cmd', target: 'generic', execution: 'applied' }),
            expect.objectContaining({ pluginId: 'mixb/downstream-app', target: 'generic', execution: 'applied' }),
          ]),
        },
      },
    });
    const pkgB = (await listManagedCommandPackages(env)).packages.find((pkg) => pkg.selector === 'mixb/upstream-cmd');
    expect(pkgB?.runtimeConfigPlatforms).toEqual(['generic']);
    await expect(resolveManagedCommand('mixb/upstream-cmd/opencode', env, { args: ['echo'] })).rejects.toMatchObject({ code: 'commandRuntimeConfigMissing' });
  }, 60_000);

  // Test Value Gate: config set --platform <uninstalled> --apply on a runtime-only key must never synthesize a snapshot
  // or activate aw command run for an uninstalled generic or native platform.
  it('does not initialize command runtime snapshots for uninstalled generic or native targets during platform config apply', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const { fixtureCwd: cwd, homeDir } = isolation.layout;
    const env = isolation.env;
    const native = await createClaudeNativeTestRuntime(isolation);
    const sourceRoot = path.join(cwd, 'uninstalled-apply-source');
    await fs.outputFile(path.join(sourceRoot, 'plugins/uninst-cmd/tools/run.mjs'), 'console.log("ok");\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/uninst-cmd/skills/uninst-skill/README.md'), '# uninst\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/uninst-cmd/skills/uninst-skill/SKILL.md'), '---\nname: uninst-skill\ndescription: uninst\n---\nUninst\n');
    await createCatalogSnapshotFixture(sourceRoot, 'uninst-cmd', [], 'Uninstalled platform apply fixture\n', (manifest) => {
      manifest.platforms = ['claude', 'opencode', 'generic'];
      manifest.skills = './skills';
      manifest.config = { schemaVersion: 5, fields: { retention: { type: 'number', default: 72 } } };
      manifest.command = normalizePluginCommand({
        sourceDir: './tools', mode: 'static',
        runtimeConfig: { scope: 'platform', keys: ['retention'] },
        routes: { subcommands: [{ name: 'list', runner: 'node', entry: 'run.mjs' }] },
      }, manifest);
    });
    const run = async (args: string[]) => {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], {
        cwd, env, io: output.io, interactive: false, nativeCliRunner: native.nativeCliRunner,
      });
      return { exitCode, payload: JSON.parse(output.readStdout()) };
    };
    expect(await run(['source', 'add', 'team', '--path', sourceRoot, '--no-auto-check'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'team'])).toMatchObject({ exitCode: 0 });
    await writePreferences({ scope: 'user', cwd, env }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['claude', 'opencode', 'generic'], exclusions: [],
    });
    expect(await run(['plugin', 'install', 'team/uninst-cmd', '--scope', 'user', '--target', 'claude', '--yes'])).toMatchObject({ exitCode: 0 });

    const before = (await listManagedCommandPackages(env)).packages[0]!;
    expect(before.runtimeConfigPlatforms).toEqual(['claude']);
    await expect(resolveManagedCommand('team/uninst-cmd/generic', env, { args: ['list'] })).rejects.toMatchObject({ code: 'commandRuntimeConfigMissing' });
    await expect(resolveManagedCommand('team/uninst-cmd/opencode', env, { args: ['list'] })).rejects.toMatchObject({ code: 'commandRuntimeConfigMissing' });

    for (const targetPlatform of ['generic', 'opencode'] as const) {
      const applied = await run(['plugin', 'config', 'set', 'team/uninst-cmd', 'retention', '--value-json', '24', '--platform', targetPlatform, '--apply', '--yes']);
      expect(applied, JSON.stringify(applied)).toMatchObject({ exitCode: 0, payload: { data: { configWrite: 'succeeded' } } });
      expect(applied.payload.data.apply.commandResults).toBeUndefined();
      const after = (await listManagedCommandPackages(env)).packages[0]!;
      expect(after.runtimeConfigPlatforms).toEqual(['claude']);
      await expect(resolveManagedCommand(`team/uninst-cmd/${targetPlatform}`, env, { args: ['list'] })).rejects.toMatchObject({ code: 'commandRuntimeConfigMissing' });
    }
    expect(await fs.pathExists(path.join(homeDir, '.agents/skills/uninst-skill/SKILL.md'))).toBe(false);
  }, 45_000);

  // Test Value Gate: dual-Native + Generic joint install and common config apply of nested
  // dependency-bearing host command plugins must succeed without cyclic group dependencies.
  it('installs and applies config for a dependency-bearing command plugin across two Native targets and Generic without cycles', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const { fixtureCwd: cwd } = isolation.layout;
    const env = isolation.env;
    const native = await createClaudeNativeTestRuntime(isolation);
    const sourceRoot = path.join(cwd, 'dual-native-cmd-source');
    await fs.outputFile(path.join(sourceRoot, 'plugins/base/skills/base-skill/README.md'), '# base\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/base/skills/base-skill/SKILL.md'), '---\nname: base-skill\ndescription: base\n---\nBase\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/dep/skills/dep-skill/README.md'), '# dep\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/dep/skills/dep-skill/SKILL.md'), '---\nname: dep-skill\ndescription: dep\n---\nDep `{{aw.command}}`.\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/dep/tools/dep-echo.mjs'), 'console.log("dep");\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/app/skills/app-skill/README.md'), '# app\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/app/skills/app-skill/SKILL.md'), '---\nname: app-skill\ndescription: app\n---\nRun `{{aw.command}}`.\n');
    await fs.outputFile(path.join(sourceRoot, 'plugins/app/tools/echo.mjs'), 'console.log("ok");\n');
    await createDependencyCatalogSnapshotFixture(sourceRoot, [
      { name: 'base', configureManifest(manifest) {
        manifest.platforms = ['claude', 'opencode', 'generic'];
        manifest.skills = './skills';
      } },
      { name: 'dep', dependencies: ['base'], configureManifest(manifest) {
        manifest.platforms = ['claude', 'opencode', 'generic'];
        manifest.skills = './skills';
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'v1' } } };
        manifest.command = normalizePluginCommand({
          sourceDir: './tools', mode: 'static',
          runtimeConfig: { scope: 'platform', keys: ['mode'] },
          routes: { subcommands: [{ name: 'echo', runner: 'node', entry: 'dep-echo.mjs' }] },
        }, manifest);
      } },
      { name: 'app', dependencies: ['dep'], configureManifest(manifest) {
        manifest.platforms = ['claude', 'opencode', 'generic'];
        manifest.skills = './skills';
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'v1' } } };
        manifest.command = normalizePluginCommand({
          sourceDir: './tools', mode: 'static',
          runtimeConfig: { scope: 'platform', keys: ['mode'] },
          routes: { subcommands: [{ name: 'echo', runner: 'node', entry: 'echo.mjs' }] },
        }, manifest);
      } },
    ]);
    const run = async (args: string[]) => {
      const output = createCapturedCliIo();
      const exitCode = await runSafeCli([...args, '--json'], {
        cwd, env, io: output.io, interactive: false, nativeCliRunner: native.nativeCliRunner,
      });
      return { exitCode, payload: JSON.parse(output.readStdout()) };
    };
    expect(await run(['source', 'add', 'dual', '--path', sourceRoot, '--no-auto-check'])).toMatchObject({ exitCode: 0 });
    expect(await run(['source', 'sync', 'dual'])).toMatchObject({ exitCode: 0 });
    await writePreferences({ scope: 'user', cwd, env }, {
      schemaVersion: 2, kind: 'aw-deployment-preferences', targets: ['claude', 'opencode', 'generic'], exclusions: [],
    });

    const installed = await run(['plugin', 'install', 'dual/app', '--scope', 'user', '--target', 'claude', '--target', 'opencode', '--target', 'generic', '--yes']);
    expect(installed, JSON.stringify(installed)).toMatchObject({
      exitCode: 0,
      payload: {
        status: 'success',
        data: {
          commandResults: expect.arrayContaining([
            expect.objectContaining({ selector: 'dual/dep', state: 'completed' }),
            expect.objectContaining({ selector: 'dual/app', state: 'completed' }),
          ]),
          nodeResults: expect.arrayContaining([
            expect.objectContaining({ pluginId: 'dual/dep', target: 'claude', execution: 'applied' }),
            expect.objectContaining({ pluginId: 'dual/app', target: 'claude', execution: 'applied' }),
            expect.objectContaining({ pluginId: 'dual/dep', target: 'opencode', execution: 'applied' }),
            expect.objectContaining({ pluginId: 'dual/app', target: 'opencode', execution: 'applied' }),
            expect.objectContaining({ pluginId: 'dual/dep', target: 'generic', execution: 'applied' }),
            expect.objectContaining({ pluginId: 'dual/app', target: 'generic', execution: 'applied' }),
          ]),
        },
      },
    });
    const pkg = (await listManagedCommandPackages(env)).packages.find((entry) => entry.selector === 'dual/app');
    expect(pkg?.runtimeConfigPlatforms.slice().sort()).toEqual(['claude', 'generic', 'opencode']);

    const applied = await run(['plugin', 'config', 'set', 'dual/app', 'mode', '--value-json', '"v2"', '--apply', '--yes']);
    expect(applied, JSON.stringify(applied)).toMatchObject({
      exitCode: 0,
      payload: {
        status: 'success',
        data: {
          configWrite: 'succeeded',
          apply: {
            state: 'succeeded',
            commandResults: [expect.objectContaining({ selector: 'dual/app', state: 'completed' })],
          },
        },
      },
    });
    const depApplied = await run(['plugin', 'config', 'set', 'dual/dep', 'mode', '--value-json', '"v2"', '--apply', '--yes']);
    expect(depApplied, JSON.stringify(depApplied)).toMatchObject({
      exitCode: 0,
      payload: {
        status: 'success',
        data: {
          configWrite: 'succeeded',
          apply: {
            state: 'succeeded',
            commandResults: expect.arrayContaining([
              expect.objectContaining({ selector: 'dual/dep', state: 'completed' }),
            ]),
          },
        },
      },
    });
    for (const target of ['claude', 'opencode', 'generic'] as const) {
      const resolved = await resolveManagedCommand(`dual/app/${target}`, env, { args: ['echo'] });
      expect(await fs.readJson(path.join(resolved.resourceRoot, `.aw/runtime-config/${target}.json`))).toMatchObject({
        effectiveValues: { mode: 'v2' },
      });
    }
  }, 60_000);
});
