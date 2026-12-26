import { Readable } from 'node:stream';
import { setProcessLockTestHooksForTests } from '../../src/utils/process-lock.js';
import path from 'node:path';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';

import { runCli } from '../../src/index.js';
import { cliRoute, matchRoute } from '../../src/ui/cli-routes.js';
import { createAwCliRunner } from '../../src/ui/cli-runner.js';
import type { HostConfigRecoverRequest } from '../../src/ui/ui-contract.js';
import type { CommandResult, PluginListData, PluginStatusData, SourceStatusData } from '../../src/ui/ui-contract.js';
import { buildPluginSummaries, isPluginStatusUnreadable } from '../../../web-ui/src/utils/pluginStatus.js';
import { sourceEditPolicy, sourceRefPatch } from '../../../web-ui/src/utils/sourcePolicy.js';
import { createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function json<T extends object>(args: string[], expectedExit = 0) {
  const { env, layout } = getCurrentSourceTestIsolation();
  const result = await runCliEntry([...args, '--json'], { runCli, cwd: layout.fixtureCwd, env });
  expect(result.exitCode, result.stdout + result.stderr).toBe(expectedExit);
  return result.parseJsonStdout<CommandResult<T>>();
}

async function activateCatalog() {
  const root = path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, 'catalog');
  await fs.outputFile(path.join(root, 'plugins', 'executor', 'commands', 'run.mjs'), 'console.log("ok");\n');
  await createDependencyCatalogSnapshotFixture(root, [
    { name: 'demo', configureManifest(manifest) {
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string' } } };
    } },
    { name: 'executor', configureManifest(manifest) {
      manifest.kind = 'command';
      delete manifest.extensions;
      manifest.command = { sourceDir: './commands', mode: 'static', routes: {
        subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs', contracts: [{ id: 'aw.fixture.v1' }] }],
      } };
    } },
  ]);
  await json(['source', 'add', 'team', '--path', root, '--primary', '--yes']);
  await json(['source', 'remove', 'official', '--yes']);
  await json(['source', 'sync', 'team', '--yes']);
  const list = await json<PluginListData>(['plugin', 'list']);
  expect(list.data.items).toHaveLength(2);
  return list.data.items!;
}

describe('CLI JSON consumed by the Web UI', () => {
  it('forwards host config options as separate arguments from a neutral user directory', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const signal = new AbortController().signal;
    const runner = createAwCliRunner(env, signal);
    const run = vi.spyOn(runner, 'runJson');
    const route = matchRoute('POST', '/api/targets/host-config/recover');
    const expectedPath = 'D:\\reviewed path\\--yes';
    const request: HostConfigRecoverRequest = {
      target: 'codex', scope: 'user', context: 'user', expectedPath, apply: true, yes: true, scriptTimeoutMs: 5000,
    };
    const result = await cliRoute(runner, route, request, layout.fixtureCwd, signal);
    expect(result).toMatchObject({ exitCode: 3, result: { command: 'target.recover-config', status: 'blocked',
      diagnostics: [{ code: 'hostConfigPathMismatch' }], data: { applyRequested: true, quarantineStatus: 'notStarted' } } });
    const [input] = run.mock.calls[0];
    expect(input.cwd).not.toBe(layout.fixtureCwd);
    expect(input.argv).toEqual(['target', 'recover-config', 'codex', '--scope', 'user', '--context', 'user',
      '--expected-path=' + expectedPath, '--apply', '--yes', '--script-timeout', '5000']);
  });

  it('shows a readable blocked host requirement when no targets are enabled', async () => {
    const items = await activateCatalog();
    await json(['plugin', 'install', 'team/demo', '--scope', 'user', '--only', 'requirements', '--yes']);
    const result = await json<PluginStatusData>(['plugin', 'status', '--context', 'user'], 3);
    expect(result.status).toBe('blocked');
    expect(result.data.targetPolicy?.targets).toEqual([]);
    expect(result.data.inventory).toMatchObject([{
      pluginId: 'team/demo', blockerCodes: expect.arrayContaining(['localTargetsRequired']), targetResults: [],
    }]);
    expect(isPluginStatusUnreadable(result.data, result)).toBe(false);
    const summaries = buildPluginSummaries(items, result.data, 'user', result);
    expect(summaries.find(({ item }) => item.pluginId === 'team/demo')).toMatchObject({
      visualState: 'attention', worstSummary: 'blocked',
    });
  });

  it('shows a standalone command installed without host targets as healthy', async () => {
    const items = await activateCatalog();
    await json(['plugin', 'install', 'team/executor', '--scope', 'user', '--yes']);
    const result = await json<PluginStatusData>(['plugin', 'status', '--context', 'user']);
    expect(result.data.targetPolicy?.targets).toEqual([]);
    expect(result.data.commandPlugins).toMatchObject([{ pluginId: 'team/executor', state: 'installed' }]);
    const summaries = buildPluginSummaries(items, result.data, 'user', result);
    expect(summaries.find(({ item }) => item.pluginId === 'team/executor')).toMatchObject({
      visualState: 'healthy', commandEntry: { state: 'installed' },
    });
  });

  it('preserves CLI channel and explicit Git refs when editing unrelated fields', async () => {
    const { layout, env } = getCurrentSourceTestIsolation();
    for (const id of ['channel', 'pinned']) {
      const remote = path.join(layout.fixtureCwd, id + '.git');
      await git(layout.fixtureCwd, ['init', '--bare', '--quiet', remote], env);
      const refArgs = id === 'channel' ? ['--default-ref'] : ['--ref', 'release'];
      await json(['source', 'add', id, '--git', remote, ...refArgs]);
    }
    const result = await json<SourceStatusData>(['source', 'status']);
    const channel = result.data.sources!.find((source) => source.sourceId === 'channel')!;
    const pinned = result.data.sources!.find((source) => source.sourceId === 'pinned')!;
    expect(channel.configuration?.refPolicy).toEqual({ type: 'cliChannel' });
    expect(pinned.configuration?.refPolicy).toEqual({ type: 'explicit', ref: 'release' });
    const defaultEdit = sourceEditPolicy(channel);
    const pinnedEdit = sourceEditPolicy(pinned);
    expect(defaultEdit).toEqual({ type: 'git', ref: '' });
    expect(pinnedEdit).toEqual({ type: 'git', ref: 'release' });
    expect(sourceRefPatch(defaultEdit.ref, '')).toEqual({});
    expect(sourceRefPatch(pinnedEdit.ref, 'release')).toEqual({});
    expect(sourceRefPatch(pinnedEdit.ref, '')).toEqual({ defaultRef: true });
    expect(sourceRefPatch(defaultEdit.ref, 'release')).toEqual({ ref: 'release' });
  });
});

it('preflights target and config changes without acquiring the AW_HOME mutation lock or persisting candidates', async () => {
  await activateCatalog();
  const { env, layout } = getCurrentSourceTestIsolation();
  const locked: string[] = [];
  const single = { set: { mode: 'fresh' } };
  const patch = ['plugin', 'config', 'patch', 'team/demo', '--value-stdin'];
  const calls: [string[], object?][] = [
    [['target', 'set', 'generic', '--apply']],
    ...['exclude', 'include'].map(verb => [['target', verb, 'team/demo', '--target', 'generic', '--apply']] as [string[]]),
    [patch, single], [[...patch, '--apply'], single],
    [patch, { layers: { common: single } }], [[...patch, '--apply'], { layers: { common: single } }],
  ];
  setProcessLockTestHooksForTests({ afterStagePrepared(dir) { locked.push(dir); } });
  try {
    for (const [args, input] of calls) {
      const preview = (extra: string[]) => runCliEntry([...args, '--dry-run', '--json', ...extra], {
        runCli, env, cwd: layout.fixtureCwd, stdin: Readable.from([JSON.stringify(input ?? {})]),
      });
      const result = await preview([]);
      expect.soft(result.parseJsonStdout(), args.join(' ')).toMatchObject({
        status: 'success', data: { dryRun: true, confirmation: { provided: false },
          ...(input ? { configWrite: 'notStarted' } : { preferencesChanged: false }) },
      });
      expect((await preview(['--yes'])).exitCode).toBe(2);
    }
  } finally { setProcessLockTestHooksForTests(undefined); }
  expect(locked.filter(dir => dir.includes('aw-home-mutation.lock'))).toEqual([]);
  for (const name of ['plugin-config/team/demo/config.json', 'deployment-preferences.json']) {
    expect(await fs.pathExists(path.join(layout.awHomeDir, name))).toBe(false);
  }
});

it('previews the implicit active profile without a mutation lock or profile files', async () => {
  const { layout } = getCurrentSourceTestIsolation();
  const locked: string[] = [];
  setProcessLockTestHooksForTests({ afterStagePrepared(dir) { locked.push(dir); } });
  try {
    const profile = ['config', 'profile'];
    expect((await json([...profile, 'list'])).data).toMatchObject({ activeProfileId: 'default',
      profiles: [{ id: 'default', active: true, isImplicitDefault: true, changedFieldCount: 0 }] });
    expect((await json([...profile, 'show', 'default'])).data).toMatchObject({ document: { schemaVersion: 2, plugins: {} } });
    expect((await json([...profile, 'diff', 'default', '--from', 'current'])).data).toMatchObject({ isActiveTarget: true, diffs: [] });
    expect((await json([...profile, 'update', 'default', '--from', 'current', '--dry-run'])).data)
      .toMatchObject({ isActiveTarget: true, dryRun: true, confirmation: { required: true, provided: false } });
  } finally { setProcessLockTestHooksForTests(undefined); }
  expect(locked.filter(dir => dir.includes('aw-home-mutation.lock'))).toEqual([]);
  expect(await fs.pathExists(path.join(layout.awHomeDir, 'config-profiles'))).toBe(false);
});
