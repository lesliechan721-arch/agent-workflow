import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { nativeToolFixture } from '../helpers/native-tools.js';
import { buildProgram, runCli } from '../../src/index.js';
import { createIsolatedTestEnv, type IsolatedTestEnvironment } from '../helpers/test-isolation.js';
import type { CommandManagementResult } from '../../src/commands/managed-commands.js';
import type { CommandResult } from '../../src/output/public-result.js';
type ManagedResult = CommandResult<Pick<CommandManagementResult, 'commands' | 'packages' | 'orphanedPackages' | 'changes' | 'nativeToolChanges' | 'packageReview' | 'confirmation' | 'recoveryActions'>>;
import { resolveManagedCommand, syncManagedCommandPackage } from '../../src/utils/managed-command-store.js';
import { normalizeCommandRoutes, normalizePluginCommand, type ProducerIdentity } from '@lesliechan721/aw-plugin-core/manifest';

import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import { createDefaultCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';

describe('managed command CLI', () => {
  let isolated: IsolatedTestEnvironment;
  let source: string;
  beforeEach(async () => {
    isolated = await createIsolatedTestEnv();
    source = path.join(isolated.layout.fixtureCwd, 'source');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'entry.mjs'), 'import fs from "node:fs"; fs.writeFileSync(process.env.REPORT, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), host: JSON.parse(process.env.AW_COMMAND_HOST), source: process.env.COPY, worker: process.env.AW_SUBAGENT_WORKER, author: process.env.AW_PLUGIN_CONTEXT, runtimeConfig: process.env.AW_COMMAND_RUNTIME_CONFIG })); process.exit(17);\n');
  });
  afterEach(async () => { await isolated.cleanup(); });

  async function invokeCli(args: string[], extraEnvironment: NodeJS.ProcessEnv = {}): Promise<{ exitCode: number; stdout: string; stderr: string; receipt: ManagedResult }> {
    let stdout = '';
    let stderr = '';
    const exitCode = await runCli(args, { cwd: isolated.layout.fixtureCwd, env: { ...isolated.env, ...extraEnvironment }, interactive: false, io: { stdout: (value) => { stdout += value; }, stderr: (value) => { stderr += value; } } });
    return { exitCode, stdout, stderr, receipt: stdout && args.includes('--json') ? JSON.parse(stdout) : undefined };
  }
  const invoke = (args: string[], extraEnvironment?: NodeJS.ProcessEnv) => invokeCli(['command', ...args], extraEnvironment);

  async function installPackage({ producer, routes, nativeTools }: {
    producer: ProducerIdentity;
    routes: unknown;
    nativeTools?: ReturnType<typeof nativeToolFixture>['closure'];
  }) {
    return syncManagedCommandPackage({ producer, sourceDirectory: source,
      record: { schemaVersion: 3, pluginKind: 'host', producer, pluginVersion: '1.0.0', sourceContentDigest: `sha256:${'a'.repeat(64)}`,
        routes: normalizeCommandRoutes(routes), runtimeConfigPlatforms: [], ...(nativeTools ? { nativeTools } : {}) },
      env: isolated.env });
  }

  async function officialProducer(pluginName: string): Promise<ProducerIdentity> {
    const officialSource = createDefaultCatalogSourcesConfig().sources.find(({ id }) => id === 'official')!;
    return { sourceId: officialSource.id, sourceIdentity: await calculateCatalogSourceIdentity(officialSource), pluginName };
  }

  async function writeRoutingFixture(directory: string, report: string) {
    for (const [entry, exitCode] of [['export', 0], ['message', 17], ['fallback', 0]] as const) {
      await fs.writeFile(path.join(directory, `${entry}.mjs`), `import fs from "node:fs"; fs.writeFileSync(process.env.REPORT, JSON.stringify([${JSON.stringify(entry)}, ...process.argv.slice(2)])); process.exitCode=${exitCode};
`);
    }
    return {
      subcommands: [
        { name: 'export', runner: 'node', entry: 'export.mjs', args: ['fixed'], env: { REPORT: report } },
        { name: 'message', runner: 'node', entry: 'message.mjs', env: { REPORT: report } },
      ] as const,
      fallback: { runner: 'node', entry: 'fallback.mjs', env: { REPORT: report } },
    };
  }

  async function expectRouteDispatch(selector: string, report: string) {
    const cases = [
      { args: ['export', 'report.csv'], expected: ['export', 'fixed', 'report.csv'], exitCode: 0 },
      { args: ['export'], expected: ['export', 'fixed'], exitCode: 0 },
      { args: ['message', 'send', 'hello'], expected: ['message', 'send', 'hello'], exitCode: 17 },
      { args: ['export-all', 'report.csv'], expected: ['fallback', 'export-all', 'report.csv'], exitCode: 0 },
      { args: ['--help'], expected: ['fallback', '--help'], exitCode: 0 },
      { args: [], expected: ['fallback'], exitCode: 0 },
      { args: ['Export'], expected: ['fallback', 'Export'], exitCode: 0 },
      { flags: ['--no-fallback'], args: ['export', '', 'a b', '换行\n参数', '--'], expected: ['export', 'fixed', '', 'a b', '换行\n参数', '--'], exitCode: 0 },
    ];
    for (const { args, flags = [], expected, exitCode } of cases) {
      await fs.rm(report, { force: true });
      expect(await invoke(['run', selector, ...flags, '--', ...args])).toMatchObject({ exitCode, stdout: '', stderr: '' });
      expect(JSON.parse(await fs.readFile(report, 'utf8'))).toEqual(expected);
    }
  }

  async function expectExportInvocation(selector: string, report: string, expected: readonly string[]) {
    await fs.rm(report, { force: true });
    expect(await invoke(['run', selector, '--', 'export', 'quarterly report.csv', '--'])).toMatchObject({
      exitCode: 0, stdout: '', stderr: '',
    });
    expect(JSON.parse(await fs.readFile(report, 'utf8'))).toEqual([...expected, 'quarterly report.csv', '--']);
  }

  // Test Value Gate: the public process bridge must preserve the exact argv and route failures.
  it('dispatches exact routes without rewriting target arguments or retrying a failed launch', async () => {
    const report = path.join(isolated.layout.fixtureCwd, 'route.json');
    const routes = await writeRoutingFixture(source, report);
    const producer = await officialProducer('routing');
    const selector = 'official/routing';
    const [exportRoute, messageRoute] = routes.subcommands;
    const installed = await installPackage({ producer, routes });
    const listed = await invoke(['list', '--json']);
    expect(listed.receipt.data.packages).toEqual([expect.objectContaining({
      selector, packageId: installed.id, availability: 'ready', subcommands: ['export', 'message'], hasFallback: true, requiresPlatformContext: false,
    })]);
    expect((await invoke(['show', selector, '--json'])).receipt.data.commands).toEqual([expect.objectContaining({
      owner: { kind: 'plugin', producer }, selector, packageId: installed.id, pluginVersion: '1.0.0',
      sourceContentDigest: `sha256:${'a'.repeat(64)}`, availability: 'ready', resourceRoot: installed.resourceRoot,
      routes: { subcommands: [expect.objectContaining(exportRoute), expect.objectContaining(messageRoute)], fallback: expect.objectContaining({ entry: 'fallback.mjs' }) },
      runtimeConfigPlatforms: [], requiresPlatformContext: false, nativeTools: null, errors: [], recoveryActions: [],
    })]);
    expect(await invoke(['run', `${selector}/codex`, '--no-fallback', '--', 'absent']))
      .toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: commandPlatformUnexpected:') });
    await expectRouteDispatch(selector, report);
    await fs.rm(report);
    const absent = await invoke(['run', selector, '--no-fallback', '--', 'export-all']);
    expect(absent).toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringMatching(/commandRouteNotFound:.*export, message/u) });
    await fs.rm(path.join(installed.resourceRoot, 'export.mjs'));
    expect(await invoke(['run', selector, '--', 'export'])).toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('commandResourceInvalid') });
    await expect(fs.lstat(report)).rejects.toMatchObject({ code: 'ENOENT' });

    await installPackage({ producer, routes: { subcommands: [messageRoute] } });
    expect(await invoke(['run', selector, '--'])).toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringMatching(/commandRouteNotFound:.*message/u) });
    await installPackage({ producer, routes: {} });
    expect((await invoke(['show', selector, '--json'])).receipt.data.commands).toEqual([expect.objectContaining({ availability: 'empty' })]);
    expect(await invoke(['run', selector, '--', 'export'])).toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringMatching(/commandRouteNotFound:.*no enabled subcommands/u) });

    await fs.writeFile(path.join(isolated.layout.awHomeDir, 'catalog-sources.json'), '{broken');
    expect(await invoke(['run', selector, '--', 'export'])).toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('catalogSourcesConfigInvalid') });
    expect((await invoke(['show', selector, '--json'])).receipt.diagnostics).toEqual([expect.objectContaining({ code: 'catalogSourcesConfigInvalid' })]);
  });

  it.each([
    ['routing', '--'], ['official/routing'], ['official/routing', '--no-fallback', '--'],
    ['official/routing', '--unknown', '--'], ['official/routing', '--no-color', '--'], ['official/routing', '--no-progress', '--'], ['official/routing', '-xh', '--'], ['official/route/extra', '--'],
    ['OFFICIAL/routing', '--'], ['official/Routing', '--'], ['official/routing', '--no-fallback=true', '--', 'export'],
    ['official/routing/unknown', '--'], ['official/routing/codex/extra', '--'], ['official/routing/', '--'],
    ['official/routing', '--contract', 'unversioned', '--'], ['official/routing', '--contract=', '--'],
    ['official/routing', '--revision', 'invalid', '--'], ['official/routing', '--revision=', '--'],
    ['official/routing', '--contract', '-h', '--', 'foo'], ['official/routing', '--revision', '--help', '--', 'foo'],
    ['official/routing', '--contract', '--'], ['official/routing', '--revision', '--'],
    ['official/routing', '--contract', 'fixture.route.v1', '--contract', 'fixture.route.v2', '--'],
  ].map((args) => ({ args })))('rejects invalid run arguments $args before looking up a package', async ({ args }) => {
    expect(await invoke(['run', ...args])).toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: invalidArguments:') });
  });

  it('checks the requested platform and route before launching a child with its pinned runtime config', async () => {
    const producer = await officialProducer('configured');
    const selector = 'official/configured';
    const report = path.join(isolated.layout.fixtureCwd, 'runtime.json');
    const runtimeConfigPlatforms = ['codex', 'claude', 'generic'] as const;
    const record = {
      schemaVersion: 3 as const, pluginKind: 'host' as const, producer, pluginVersion: '1.0.0', sourceContentDigest: `sha256:${'a'.repeat(64)}`,
      runtimeConfigScope: 'platform' as const, runtimeConfigPlatforms: [...runtimeConfigPlatforms], runtimeConfigKeys: ['mode'],
      routes: normalizeCommandRoutes({ subcommands: [{ name: 'read', runner: 'node', entry: 'entry.mjs', env: { REPORT: report } }] }),
    };
    await fs.writeFile(path.join(source, 'entry.mjs'), `
import fs from 'node:fs';
import { readCommandRuntimeConfig } from './.aw/command-runtime-config.mjs';
const result = await readCommandRuntimeConfig({ from: import.meta.url, keys: ['mode'] });
fs.writeFileSync(process.env.REPORT, JSON.stringify({ result, context: JSON.parse(process.env.AW_COMMAND_RUNTIME_CONFIG) }));
`);
    await fs.mkdir(path.join(source, '.aw', 'runtime-config'), { recursive: true });
    await fs.copyFile(new URL('../../authoring/assets/command-runtime-config.mjs', import.meta.url), path.join(source, '.aw', 'command-runtime-config.mjs'));
    for (const platform of runtimeConfigPlatforms) {
      await fs.writeFile(path.join(source, '.aw', 'runtime-config', `${platform}.json`), JSON.stringify({
        schemaVersion: 1, kind: 'aw-command-runtime-config', scope: 'platform', producer, pluginVersion: record.pluginVersion,
        sourceContentDigest: record.sourceContentDigest, platform, allowedKeys: ['mode'], effectiveValues: { mode: platform },
      }));
    }
    const installed = await syncManagedCommandPackage({ producer, record, sourceDirectory: source, env: isolated.env });
    const show = async () => (await invoke(['show', selector, '--json'])).receipt.data.commands[0];
    const list = async () => (await invoke(['list', '--json'])).receipt.data.packages[0];
    expect(await show()).toMatchObject({ requiresPlatformContext: true, runtimeConfigPlatforms });
    expect(await list()).toMatchObject({ requiresPlatformContext: true });
    expect(await invoke(['run', selector, '--', 'unknown'])).toMatchObject({
      exitCode: 2, stdout: '', stderr: expect.stringMatching(/aw: commandPlatformRequired:.*codex, claude, generic/u),
    });
    expect(await invoke(['run', `${selector}/grok`, '--', 'unknown']))
      .toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: commandRouteNotFound:') });
    expect(await invoke(['run', `${selector}/grok`, '--', 'read']))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('aw: commandRuntimeConfigMissing:') });

    const codexSnapshot = path.join(installed.resourceRoot, '.aw', 'runtime-config', 'codex.json');
    await fs.rm(codexSnapshot);
    expect(await invoke(['run', `${selector}/codex`, '--', 'read']))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('aw: commandRuntimeConfigMissing:') });
    await fs.writeFile(codexSnapshot, '{broken');
    expect(await invoke(['run', `${selector}/codex`, '--', 'read']))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('aw: commandRuntimeConfigInvalid:') });
    await fs.rm(codexSnapshot);
    await fs.symlink(path.join(source, '.aw', 'runtime-config', 'codex.json'), codexSnapshot, 'file');
    expect(await invoke(['run', `${selector}/codex`, '--', 'read']))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('aw: commandRuntimeConfigInvalid:') });
    await expect(fs.lstat(report)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await show()).toMatchObject({ availability: 'unavailable', requiresPlatformContext: null });
    expect(await list()).toMatchObject({ availability: 'unavailable', requiresPlatformContext: null });

    expect(await invoke(['run', `${selector}/claude`, '--', 'read'], { aw_command_runtime_config: '{stale' }))
      .toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(JSON.parse(await fs.readFile(report, 'utf8'))).toMatchObject({
      result: { values: { mode: 'claude' }, platform: 'claude', resourceRoot: installed.resourceRoot,
        installedIdentity: { ...producer, pluginId: selector, platform: 'claude', pluginVersion: record.pluginVersion } },
      context: { schemaVersion: 1, scope: 'platform', platform: 'claude', packageId: installed.id, revision: path.basename(installed.resourceRoot) },
    });
    expect(await invoke(['run', `${selector}/generic`, '--', 'read']))
      .toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(JSON.parse(await fs.readFile(report, 'utf8'))).toMatchObject({
      result: { values: { mode: 'generic' }, platform: 'generic', resourceRoot: installed.resourceRoot,
        installedIdentity: { ...producer, pluginId: selector, platform: 'generic', pluginVersion: record.pluginVersion } },
      context: { schemaVersion: 1, scope: 'platform', platform: 'generic', packageId: installed.id, revision: path.basename(installed.resourceRoot) },
    });
    await fs.rm(path.join(installed.resourceRoot, '.aw', 'command-runtime-config.mjs'));
    expect(await invoke(['run', `${selector}/claude`, '--', 'read']))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('aw: commandRuntimeConfigMissing:') });

    await fs.writeFile(path.join(installed.resourceRoot, '.aw-command-producer.json'), '{broken');
    expect(await invoke(['run', selector, '--', 'unknown']))
      .toMatchObject({ exitCode: 1, stdout: '', stderr: expect.stringContaining('aw: commandUnavailable:') });
  });

  it('runs a standalone command with its common snapshot using a two-part selector', async () => {
    const producer = await officialProducer('common-config');
    const selector = 'official/common-config';
    const report = path.join(isolated.layout.fixtureCwd, 'common.json');
    const values = { mode: 'shared' };
    const record = {
      schemaVersion: 3 as const, pluginKind: 'command' as const, producer, pluginVersion: '1.0.0',
      sourceContentDigest: `sha256:${'a'.repeat(64)}`, runtimeConfigScope: 'common' as const,
      runtimeConfigPlatforms: [], runtimeConfigKeys: ['mode'],
      runtimeConfigCommonDigest: `sha256:${createHash('sha256').update(JSON.stringify(values)).digest('hex')}`,
      routes: normalizeCommandRoutes({ subcommands: [{ name: 'read', runner: 'node', entry: 'entry.mjs', env: { REPORT: report } }] }),
    };
    await fs.writeFile(path.join(source, 'entry.mjs'), [
      'import fs from "node:fs";',
      'import { readCommandRuntimeConfig } from "./.aw/command-runtime-config.mjs";',
      'const result = await readCommandRuntimeConfig({ from: import.meta.url, keys: ["mode"] });',
      'fs.writeFileSync(process.env.REPORT, JSON.stringify({ result, context: JSON.parse(process.env.AW_COMMAND_RUNTIME_CONFIG) }));',
    ].join('\n'));
    const snapshotPath = path.join(source, '.aw', 'runtime-config', 'common.json');
    await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
    await fs.copyFile(new URL('../../authoring/assets/command-runtime-config.mjs', import.meta.url), path.join(source, '.aw', 'command-runtime-config.mjs'));
    await fs.writeFile(snapshotPath, JSON.stringify({
      schemaVersion: 1, kind: 'aw-command-runtime-config', scope: 'common', platform: null,
      producer, pluginVersion: record.pluginVersion, sourceContentDigest: record.sourceContentDigest,
      allowedKeys: ['mode'], effectiveValues: values,
    }));
    const installed = await syncManagedCommandPackage({ producer, record, sourceDirectory: source, env: isolated.env });
    const revision = path.basename(installed.resourceRoot);
    expect((await invoke(['show', selector, '--json'])).receipt.data.commands[0]).toMatchObject({
      revision, pluginKind: 'command', runtimeConfigScope: 'common', runtimeConfigPlatforms: [], requiresPlatformContext: false,
    });
    expect(await invoke(['run', `${selector}/codex`, '--', 'read'])).toMatchObject({
      exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: commandPlatformUnexpected:'),
    });
    await expect(fs.lstat(report)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await invoke(['run', selector, '--revision', revision, '--', 'read'])).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(JSON.parse(await fs.readFile(report, 'utf8'))).toMatchObject({
      result: { values, scope: 'common', platform: null, installedIdentity: { ...producer, pluginId: selector, platform: null },
        resourceRoot: installed.resourceRoot },
      context: { schemaVersion: 1, scope: 'common', platform: null, packageId: installed.id, revision },
    });
  });

  it('discovers matching ready routes and binds both contract and revision before spawn', async () => {
    const report = path.join(isolated.layout.fixtureCwd, 'contract.json');
    const routes = await writeRoutingFixture(source, report);
    const [exportRoute, messageRoute] = routes.subcommands;
    const contract = { id: 'fixture.adapter.v1', title: 'Example', description: 'Exports data', defaultKey: 'example' };
    const other = { id: 'fixture.other.v1' };
    const producer = await officialProducer('contract');
    const selector = 'official/contract';
    const live = { ...routes, subcommands: [{ ...exportRoute, contracts: [contract, other] }, messageRoute] };
    const installed = await installPackage({ producer, routes: live });
    const orphan = { ...producer, sourceIdentity: `sha256:${'f'.repeat(64)}`, pluginName: 'orphan' };
    await installPackage({ producer: orphan, routes: live });
    const damaged = await installPackage({ producer: await officialProducer('damaged'), routes: live });
    await fs.rm(path.join(damaged.resourceRoot, 'export.mjs'));
    await installPackage({ producer: await officialProducer('empty'), routes: {} });
    await installPackage({ producer: await officialProducer('fallback-contract'), routes: {
      subcommands: [messageRoute], fallback: { ...routes.fallback, contracts: [contract] },
    } });

    const revision = path.basename(installed.resourceRoot);
    const filtered = await invoke(['list', '--contract', contract.id, '--json']);
    expect(filtered).toMatchObject({ exitCode: 0, stderr: '', receipt: {
      schemaVersion: 2, status: 'success', data: { orphanedPackages: [], packages: [
        expect.objectContaining({ selector: expect.any(String) }),
        expect.objectContaining({ selector: expect.any(String) }),
      ] },
    } });
    const { packages } = filtered.receipt.data;
    expect(packages.map((entry) => entry.selector).sort()).toEqual([selector, 'official/fallback-contract']);
    expect(packages.find((entry) => entry.selector === selector)).toMatchObject({
      packageId: installed.id, revision, pluginKind: 'host', runtimeConfigScope: null, requiresPlatformContext: false,
      subcommands: ['export'], hasFallback: false, contracts: [{ route: { kind: 'subcommand', name: 'export' }, contract }],
      routes: { subcommands: [{ name: 'export', contracts: [contract, other] }] },
    });
    expect(packages.find((entry) => entry.selector === selector)?.routes?.fallback).toBeUndefined();
    expect(packages.find((entry) => entry.selector === 'official/fallback-contract')).toMatchObject({
      subcommands: [], hasFallback: true, contracts: [{ route: { kind: 'fallback' }, contract }],
      routes: { subcommands: [], fallback: { contracts: [contract] } },
    });
    const shown = (await invoke(['show', selector, '--json'])).receipt.data.commands[0];
    expect(shown).toMatchObject({ revision, pluginKind: 'host', runtimeConfigScope: null, subcommands: ['export', 'message'],
      contracts: [{ route: { kind: 'subcommand', name: 'export' }, contract }, { route: { kind: 'subcommand', name: 'export' }, contract: other }],
    });
    expect(await invoke(['list', '--contract', 'INVALID', '--json'])).toMatchObject({
      exitCode: 2, receipt: { diagnostics: [{ code: 'invalidArguments' }] },
    });

    const io = { stdout: () => {}, stderr: () => {} };
    const program = buildProgram({ cwd: isolated.layout.fixtureCwd, env: isolated.env, interactive: false, io });
    await program.parseAsync(['node', 'aw', 'command', 'run', selector, '--contract', contract.id, '--revision', revision, '--', 'export']);
    expect(JSON.parse(await fs.readFile(report, 'utf8'))).toEqual(['export', 'fixed']);
    await fs.rm(report);

    const flags = ['--contract', contract.id, '--revision', revision];
    const run = (...argv: string[]) => invoke(['run', selector, ...argv]);
    expect(await run(...flags, '--', 'export')).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    expect(JSON.parse(await fs.readFile(report, 'utf8'))).toEqual(['export', 'fixed']);
    await fs.rm(report);
    for (const route of ['message', 'unknown']) {
      expect(await run(...flags, '--', route)).toMatchObject({
        exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: commandContractMismatch:'),
      });
    }
    const replacement = await installPackage({ producer, routes });
    expect(await run(...flags, '--', 'export')).toMatchObject({
      exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: commandRevisionMismatch:'),
    });
    expect(await run('--contract', contract.id, '--revision', path.basename(replacement.resourceRoot), '--', 'export')).toMatchObject({
      exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: commandContractMismatch:'),
    });
    await expect(fs.lstat(report)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // Test Value Gate: a route update can change what an existing host approval runs.
  it('reviews route changes from Active, preserves host permissions, and keeps packages with withdrawn declarations', async () => {
    const selector = 'team/routes';
    const root = path.join(isolated.layout.fixtureCwd, 'catalog');
    const toolRoot = path.join(root, 'plugins', 'routes', 'commands');
    await fs.mkdir(toolRoot, { recursive: true });
    const report = path.join(isolated.layout.fixtureCwd, 'package-route.json');
    const routes = await writeRoutingFixture(toolRoot, report);
    async function snapshot(version: string, mode: 'named' | 'fallback' | 'none') {
      await createCatalogSnapshotFixture(root, 'routes', [], 'Route Review fixture\n', (manifest) => {
        manifest.version = version;
        manifest.platforms = ['codex', 'claude'];
        if (mode !== 'none') manifest.command = normalizePluginCommand({
          sourceDir: './commands',
          mode: 'static',
          routes: {
            subcommands: mode === 'named' ? [routes.subcommands[0]] : [],
            fallback: routes.fallback,
          },
        }, manifest);
      });
    }
    await snapshot('1.0.0', 'named');
    expect(await invokeCli(['source', 'add', 'team', '--path', root, '--no-auto-check', '--json'])).toMatchObject({ exitCode: 0 });
    expect(await invokeCli(['source', 'sync', 'team', '--json'])).toMatchObject({ exitCode: 0 });
    const sync = ['package', 'sync', selector];
    const created = await invoke([...sync, '--yes', '--json']);
    expect(created).toMatchObject({ exitCode: 0, receipt: { data: {
      changes: [{ kind: 'package', id: expect.stringMatching(/^pkg_\w{64}$/u), action: 'created' }],
      packages: [{ selector, subcommands: ['export'], hasFallback: true }],
    } } });
    const packageId = created.receipt.data.packages[0]!.packageId;
    await expectExportInvocation(selector, report, ['export', 'fixed']);

    const codex = path.join(isolated.layout.codexHomeDir, 'rules', 'demo.rules');
    const claude = path.join(isolated.layout.claudeHomeDir, 'settings.json');
    const prefix = ['aw', 'command', 'run', selector, '--', 'export'];
    const broadPrefix = ['aw', 'command', 'run'];
    const rules = [prefix, broadPrefix].map((tokens) => `prefix_rule(pattern = ${JSON.stringify(tokens)}, decision = "allow")\n`).join('');
    const settings = JSON.stringify({ permissions: { deny: [`Bash(${prefix.join(' ')} *)`], ask: [`Bash(${broadPrefix.join(' ')} *)`] } });
    await fs.mkdir(path.dirname(codex), { recursive: true });
    await fs.mkdir(path.dirname(claude), { recursive: true });
    await fs.writeFile(codex, rules);
    await fs.writeFile(claude, settings);
    const named = { route: 'subcommand', entry: 'export.mjs', args: ['fixed'] };
    const fallback = { route: 'fallback', entry: 'fallback.mjs', args: [] };
    for (const { version, mode, before, after, argvBefore, argvAfter, subcommands } of [
      { version: '2.0.0', mode: 'fallback', before: named, after: fallback,
        argvBefore: ['export', 'fixed'], argvAfter: ['fallback', 'export'], subcommands: [] },
      { version: '3.0.0', mode: 'named', before: fallback, after: named,
        argvBefore: ['fallback', 'export'], argvAfter: ['export', 'fixed'], subcommands: ['export'] },
    ] as const) {
      await snapshot(version, mode);
      expect(await invokeCli(['source', 'sync', 'team', '--yes', '--json'])).toMatchObject({ exitCode: 0 });
      const reviewed = await invoke([...sync, '--json']);
      expect(reviewed).toMatchObject({ exitCode: 3, receipt: { data: {
        confirmation: { required: true, provided: false },
        packageReview: {
          routeChanges: [{ argv: prefix, before, after }],
          affectedPermissions: expect.arrayContaining([
            { platform: 'codex', path: codex, action: 'allow', argvPrefix: prefix },
            { platform: 'claude', path: claude, action: 'deny', argvPrefix: prefix },
            { platform: 'codex', path: codex, action: 'allow', argvPrefix: broadPrefix },
            { platform: 'claude', path: claude, action: 'ask', argvPrefix: broadPrefix },
          ]),
          otherProjects: 'unobserved',
        },
      } } });
      if (version === '2.0.0') {
        const text = await invoke(sync);
        expect.soft(text.stdout).toContain('(requires --yes)');
        expect.soft(text.stdout).not.toContain('Use command list to inspect package IDs');
      }
      await expectExportInvocation(selector, report, argvBefore);
      expect(await invoke([...sync, '--yes', '--json'])).toMatchObject({ exitCode: 0, receipt: { data: {
        changes: [{ kind: 'package', id: packageId, action: 'updated' }],
        packages: [{ selector, subcommands, hasFallback: true }],
      } } });
      await expectExportInvocation(selector, report, argvAfter);
      expect(await fs.readFile(codex, 'utf8')).toBe(rules);
      expect(await fs.readFile(claude, 'utf8')).toBe(settings);
    }

    await snapshot('4.0.0', 'none');
    expect(await invokeCli(['source', 'sync', 'team', '--yes', '--json'])).toMatchObject({ exitCode: 0 });
    const withdrawn = await invoke([...sync, '--yes', '--json']);
    expect(withdrawn.exitCode).toBe(1);
    expect(withdrawn.receipt.diagnostics).toEqual([expect.objectContaining({ code: 'commandPackageDeclarationMissing' })]);
    expect(withdrawn.receipt.nextActions).toEqual([
      { kind: 'command', argv: ['aw', 'command', 'package', 'remove', selector], requiresConfirmation: true, reason: expect.stringMatching(/retained package/u) },
      { kind: 'command', argv: ['aw', 'plugin', 'sync', selector], requiresConfirmation: true, reason: expect.stringMatching(/Active Catalog/u) },
    ]);
    expect(withdrawn.receipt.data.recoveryActions).toEqual([`aw command package remove ${selector}`, `aw plugin sync ${selector}`]);
    const withdrawnText = await invoke([...sync, '--yes']);
    expect(withdrawnText.exitCode).toBe(1);
    for (const argv of withdrawn.receipt.data.recoveryActions) {
      expect(withdrawnText.stdout.split(argv)).toHaveLength(2);
      expect(withdrawnText.stdout).toContain(argv + '  (requires --yes)');
    }
    expect((await invoke(['show', selector, '--json'])).receipt.data.commands[0]).toMatchObject({ pluginVersion: '3.0.0' });
    expect(await invoke(['package', 'remove', selector, '--yes', '--json'])).toMatchObject({ exitCode: 0, receipt: { data: {
      changes: [{ kind: 'package', id: packageId, action: 'removed' }],
    } } });
    expect(await invoke(['run', selector, '--', 'export'])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('commandNotFound') });
  });

  // Test Value Gate: a saved config and an unconfirmed apply must leave the executed route intact.
  it('switches the executed dynamic route and common snapshot only after confirming config apply', async () => {
    const root = path.join(isolated.layout.fixtureCwd, 'dynamic-catalog');
    const pluginRoot = path.join(root, 'plugins', 'dynamic');
    const commands = path.join(pluginRoot, 'commands');
    await fs.mkdir(commands, { recursive: true });
    const report = path.join(isolated.layout.fixtureCwd, 'dynamic-route.json');
    const routes = await writeRoutingFixture(commands, report);
    await fs.writeFile(path.join(pluginRoot, 'render.mjs'), `
import fs from 'node:fs';
if (process.env.AW_PLUGIN_SURFACE !== 'managed-commands') throw new Error('Unexpected renderer surface');
const { config } = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const routes = ${JSON.stringify(routes)};
if (!config.values.dedicated) routes.subcommands = routes.subcommands.filter(({ name }) => name !== 'export');
console.log(JSON.stringify({ version: 2, artifacts: [{
  id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['dedicated'], routes,
}] }));`);
    await createCatalogSnapshotFixture(root, 'dynamic', [], 'Dynamic route fixture\n', (manifest) => {
      manifest.platforms = ['codex'];
      manifest.config = { schemaVersion: 5, fields: { dedicated: { type: 'boolean', default: true } } };
      manifest.command = normalizePluginCommand({
        sourceDir: './commands', mode: 'dynamic', refreshKeys: ['dedicated'], runtimeConfig: { scope: 'common', keys: ['dedicated'] },
      }, manifest);
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
    });
    expect(await invokeCli(['source', 'add', 'team', '--path', root, '--no-auto-check', '--json'])).toMatchObject({ exitCode: 0 });
    expect(await invokeCli(['source', 'sync', 'team', '--json'])).toMatchObject({ exitCode: 0 });
    const selector = 'team/dynamic';
    const syncArgs = ['package', 'sync', selector, '--json'];
    expect(await invoke(['package', 'sync', selector, '--dry-run', '--yes', '--json'])).toMatchObject({ exitCode: 2 });
    expect(await invoke(['package', 'sync', selector, '--dry-run', '--json'])).toMatchObject({
      exitCode: 0,
      receipt: {
        status: 'success',
        data: { dryRun: true, changes: [], packages: [], confirmation: { required: true, provided: false } },
      },
    });
    expect(await invoke(['show', selector, '--json'])).toMatchObject({ exitCode: 3, receipt: { status: 'blocked' } });
    expect(await invoke(syncArgs)).toMatchObject({ exitCode: 3, receipt: { status: 'blocked', nextActions: [{
      kind: 'command', argv: ['aw', 'command', ...syncArgs], requiresConfirmation: true,
    }] } });
    const updated = await invoke(['package', 'sync', selector, '--yes', '--json']);
    expect(updated, JSON.stringify(updated.receipt.diagnostics)).toMatchObject({ exitCode: 0, receipt: { data: {
      packages: [{ selector, availability: 'ready', subcommands: ['export', 'message'], hasFallback: true }],
    } } });
    await expectRouteDispatch(selector, report);
    const inspect = async () => (await invoke(['show', selector, '--json'])).receipt.data.commands[0]!;
    const readSnapshot = (resourceRoot: string) => fs.readFile(path.join(resourceRoot, '.aw/runtime-config/common.json'), 'utf8').then(JSON.parse);
    let applied = await inspect();
    expect(applied).toMatchObject({ revision: expect.any(String), pluginKind: 'host', runtimeConfigScope: 'common', requiresPlatformContext: false });
    expect(await readSnapshot(applied.resourceRoot!)).toMatchObject({ scope: 'common', platform: null, effectiveValues: { dedicated: true } });

    const named = { entry: '["export.mjs","fixed"]', argv: ['export', 'fixed'] };
    const fallback = { entry: '["fallback.mjs"]', argv: ['fallback', 'export'] };
    for (const { dedicated, before, after, subcommands } of [
      { dedicated: false, before: named, after: fallback, subcommands: ['message'] },
      { dedicated: true, before: fallback, after: named, subcommands: ['export', 'message'] },
    ]) {
      expect(await invokeCli(['plugin', 'config', 'set', selector, 'dedicated', '--context', 'user',
        '--value-json', String(dedicated), '--json'])).toMatchObject({ exitCode: 0 });
      await expectExportInvocation(selector, report, before.argv);
      const apply = ['plugin', 'config', 'apply', selector, '--context', 'user', '--json'];
      const preview = await invokeCli(apply);
      expect(preview).toMatchObject({ exitCode: 3, receipt: { data: { confirmation: { required: true, provided: false,
        effects: expect.arrayContaining([expect.objectContaining({ code: 'reviewCommandPackage',
          message: expect.stringContaining(`aw command run ${selector} -- export`) })]),
      } } } });
      expect(preview.receipt.nextActions).toMatchObject([{
        kind: 'command', argv: ['aw', ...apply], requiresConfirmation: true,
      }]);
      const transition = preview.receipt.data.confirmation?.effects.find((effect) =>
        effect.message.startsWith(`aw command run ${selector} -- export`));
      const [from, to] = transition?.message.split('→') ?? [];
      expect(from).toContain(before.entry);
      expect(to).toContain(after.entry);
      expect((await inspect()).revision).toBe(applied.revision);
      expect(await readSnapshot(applied.resourceRoot!)).toMatchObject({ effectiveValues: { dedicated: !dedicated } });
      await expectExportInvocation(selector, report, before.argv);
      expect(await invokeCli([...apply, '--yes'])).toMatchObject({ exitCode: 0, receipt: { data: { apply: {
        commandResults: [{ selector, action: 'updated', subcommands, hasFallback: true, invocationSelectors: [selector] }],
      } } } });
      const next = await inspect();
      expect(next.revision).not.toBe(applied.revision);
      expect(await readSnapshot(next.resourceRoot!)).toMatchObject({ scope: 'common', platform: null, effectiveValues: { dedicated } });
      applied = next;
      await expectExportInvocation(selector, report, after.argv);
    }
    const remove = ['package', 'remove', selector, '--force', '--json'];
    expect(await invoke(remove)).toMatchObject({ exitCode: 3, receipt: { status: 'blocked', nextActions: [{
      kind: 'command', argv: ['aw', 'command', ...remove], requiresConfirmation: true,
    }] } });
  });

  // Protects one-object JSON receipts, pre-write argument rejection, and the full public management path.
  it('rejects legacy selectors and management commands without changing the legacy data', async () => {
    const id = `cmdu_${randomUUID()}`;
    const root = path.join(isolated.layout.awHomeDir, 'commands', 'users', id);
    await fs.mkdir(root, { recursive: true });
    const marker = path.join(root, 'owner.json');
    const owner = JSON.stringify({ schemaVersion: 1, owner: 'agent-workflows', kind: 'user-command', id });
    await fs.writeFile(marker, owner);
    expect(await invoke(['list', '--json'])).toMatchObject({ exitCode: 0, stderr: '', receipt: {
      schemaVersion: 2, status: 'success', data: { packages: [], orphanedPackages: [] },
    } });
    expect((await invoke(['list', '--json'])).receipt.data).toEqual({ packages: [], orphanedPackages: [] });
    const shown = await invoke(['show', id, '--json']);
    expect(shown).toMatchObject({ exitCode: 2, receipt: { diagnostics: [{ code: 'invalidArguments' }] } });
    expect(await invoke(['run', id, '--'])).toMatchObject({
      exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: invalidArguments:'),
    });
    for (const args of [['install', source], ['update', id], ['remove', id]]) {
      expect((await invoke([...args, '--json'])).exitCode).toBe(2);
    }
    expect(await fs.readFile(marker, 'utf8')).toBe(owner);
  });

  // Protects child argv/exit/environment through the real CLI bridge, without invoking any model or native host.
  it('requires the literal separator and forwards every following argument to a real short Node child', async () => {
    const report = path.join(isolated.layout.fixtureCwd, 'report.json');
    await installPackage({ producer: await officialProducer('tool'), routes: {
      fallback: { runner: 'node', entry: 'entry.mjs', args: [''], env: { REPORT: report }, envFrom: { COPY: 'INPUT' }, cwd: 'resource' },
    } });
    const id = 'official/tool';
    const invalid = await invoke(['run', id]);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.stdout).toBe('');
    expect(invalid.stderr).toContain('aw: invalidArguments:');
    await expect(fs.lstat(report)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const flag of ['--no-color', '--no-progress']) {
      expect(await invokeCli([flag, 'command', 'run', id, '--', 'unused'])).toMatchObject({
        exitCode: 2, stdout: '', stderr: expect.stringContaining('aw: invalidArguments:'),
      });
      await expect(fs.lstat(report)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const ran = await invoke(['run', id, '--', '--json', '-h', '--no-color', '--no-progress', '', '换行\n参数'], {
      INPUT: '', AW_SUBAGENT_WORKER: 'preserved', AW_PLUGIN_CONTEXT: 'removed', AW_COMMAND_RUNTIME_CONFIG: '{stale',
    });
    expect(ran.exitCode).toBe(17);
    expect(ran.stdout).toBe('');
    expect(ran.stderr).toBe('');
    const observed = JSON.parse(await fs.readFile(report, 'utf8'));
    expect(observed).toMatchObject({ args: ['', '--json', '-h', '--no-color', '--no-progress', '', '换行\n参数'], cwd: (await resolveManagedCommand(id, isolated.env)).resourceRoot, source: '', worker: 'preserved', host: { schemaVersion: 1, nodeExecutable: process.execPath, awHome: await fs.realpath(isolated.layout.awHomeDir) } });
    expect(observed.author).toBeUndefined();
    expect(observed.runtimeConfig).toBeUndefined();
  });

  // Protects the public offline recovery selector after a project or source is no longer available.
  it('removes an exact package ID without Catalog access and rejects conflicting owner evidence', async () => {
    const producer: ProducerIdentity = { sourceId: 'retired', sourceIdentity: `sha256:${'b'.repeat(64)}`, pluginName: 'toolkit' };
    const installed = await installPackage({ producer, routes: { fallback: { runner: 'node', entry: 'entry.mjs' } } });
    const packageRoot = path.dirname(path.dirname(installed.resourceRoot));
    const listed = await invoke(['list', '--json']);
    expect(listed.receipt.data.packages).toEqual([]);
    expect(listed.receipt.data.orphanedPackages).toEqual([expect.objectContaining({ packageId: installed.id, selector: 'retired/toolkit',
      availability: 'unavailable', requiresPlatformContext: null,
      recoveryActions: [`aw command package remove ${installed.id} --yes`] })]);
    const ownerPath = path.join(packageRoot, 'owner.json');
    const owner = await fs.readFile(ownerPath, 'utf8');
    await fs.writeFile(path.join(installed.resourceRoot, '.aw-command-producer.json'), '{broken');
    const invalid = await invoke(['package', 'remove', installed.id, '--scope', 'project', '--yes', '--json']);
    expect(invalid.exitCode).toBe(2);
    await fs.writeFile(ownerPath, owner.replace('agent-workflows', 'foreign'));
    const blocked = await invoke(['package', 'remove', installed.id, '--force', '--yes', '--json']);
    expect(blocked.exitCode).toBe(3);
    expect(blocked.receipt.diagnostics[0]!.code).toBe('commandOwnerMismatch');
    await fs.writeFile(ownerPath, owner);
    const removed = await invoke(['package', 'remove', installed.id, '--force', '--yes', '--json']);
    expect(removed.exitCode).toBe(0);
    expect(removed.receipt.data.changes).toEqual([{ kind: 'package', id: installed.id, action: 'removed' }]);
    await expect(fs.lstat(packageRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // Protects the distributed CLI boundary: stdin/stdout/stderr bytes belong to the target.
  it('passes binary stdio through the built CLI without a receipt or progress envelope', async () => {
    await fs.writeFile(path.join(source, 'stdio.mjs'), 'const chunks=[]; for await (const chunk of process.stdin) chunks.push(chunk); process.stdout.write(Buffer.concat(chunks)); process.stderr.write(Buffer.from([101,114,114,0,255])); process.exitCode=19;\n');
    await installPackage({ producer: await officialProducer('stdio'), routes: { fallback: { runner: 'node', entry: 'stdio.mjs' } } });
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../dist/index.js', import.meta.url)), 'command', 'run', 'official/stdio', '--'], { cwd: isolated.layout.fixtureCwd, env: isolated.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    const completion = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    const bytes = Buffer.from([0, 255, 10, 65, 0, 13]);
    child.stdin.end(bytes);
    expect(await completion).toBe(19);
    expect(Buffer.concat(stdout)).toEqual(bytes);
    expect(Buffer.concat(stderr)).toEqual(Buffer.from([101, 114, 114, 0, 255]));
  });

  // Protects POSIX direct-child signal forwarding and matching wrapper termination.
  it.skipIf(process.platform === 'win32')('forwards SIGTERM and exits with the same child signal', async () => {
    const marker = path.join(isolated.layout.fixtureCwd, 'forwarded');
    await fs.writeFile(path.join(source, 'signal.mjs'), 'import fs from "node:fs"; process.once("SIGTERM",()=>{fs.writeFileSync(process.env.SIGNAL_MARKER,"forwarded"); process.kill(process.pid,"SIGTERM");}); const expiry=setTimeout(()=>process.exit(98),5000); process.stdout.write("ready\\n");\n');
    await installPackage({ producer: await officialProducer('signal'), routes: {
      fallback: { runner: 'node', entry: 'signal.mjs', env: { SIGNAL_MARKER: marker } },
    } });
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../dist/index.js', import.meta.url)), 'command', 'run', 'official/signal', '--'], { cwd: isolated.layout.fixtureCwd, env: isolated.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
    const ready = new Promise<void>((resolve) => { child.stdout.on('data', (chunk) => { output += String(chunk); if (output.includes('ready\n')) resolve(); }); });
    child.stderr.on('data', (chunk) => { errors += String(chunk); });
    try {
      const first = await Promise.race([ready.then(() => 'ready' as const), closed]);
      expect(first, errors).toBe('ready');
      child.kill('SIGTERM');
      expect(await closed).toEqual({ code: null, signal: 'SIGTERM' });
      expect(await fs.readFile(marker, 'utf8')).toBe('forwarded');
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
  });
  // Test Value Gate: offline exact removal must disclose the former native authority in its public receipt.
  it('includes the complete former native declaration when removing an exact package', async () => {
    const fixture = nativeToolFixture();
    for (const [relative, content] of Object.entries(fixture.files)) await fs.mkdir(path.dirname(path.join(source, relative)), { recursive: true }).then(() => fs.writeFile(path.join(source, relative), content));
    const producer: ProducerIdentity = { sourceId: 'retired', sourceIdentity: `sha256:${'b'.repeat(64)}`, pluginName: 'toolkit' };
    const installed = await installPackage({ producer, routes: { fallback: { runner: 'node', entry: 'entry.mjs' } }, nativeTools: fixture.closure });
    const removed = await invoke(['package', 'remove', installed.id, '--yes', '--json']);
    expect(removed.exitCode).toBe(0);
    expect(removed.receipt.data.nativeToolChanges).toEqual([{ producer, before: fixture.closure, after: null }]);
    await expect(fs.lstat(installed.resourceRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

});
