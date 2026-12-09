import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import { afterEach, describe, expect, it } from 'vitest';

import {
  activateCatalogDevSource,
  deactivateCatalogDevSource,
  getCatalogDevSourceStatus,
} from '../../src/commands/catalog-dev-source.js';
import { addCatalogSourceCommand } from '../../src/commands/catalog-source.js';
import { runCli } from '../../src/index.js';
import { projectReceipt } from '../../src/output/receipt-projection.js';
import { readCatalogGenerationState } from '../../src/utils/catalog-generation-state.js';
import { readCatalogSourcesConfigSnapshot } from '../../src/utils/catalog-sources.js';
import {
  setAtomicConfigBeforeRenameHookForTests,
  writePluginConfigStore,
} from '../../src/utils/plugin-config.js';
import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { writeSkillOwnerMarker } from '../../src/utils/ownership.js';
import { git } from '../helpers/catalog-publisher-fixture.js';
import { rewriteActiveCatalogCapabilities } from '../helpers/catalog-source-fixture.js';

const roots: string[] = [];

function capture() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (text: string) => { stdout += text; },
      stderr: (text: string) => { stderr += text; },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

async function fixture({ createPlugin = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-catalog-dev-source-'));
  roots.push(root);
  const workspaceRoot = path.join(root, 'workspace');
  await fs.ensureDir(workspaceRoot);
  const env = {
    ...process.env,
    AW_HOME: path.join(root, 'aw-home'),
    CODEX_HOME: path.join(root, 'codex-home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-home'),
  };
  expect(await runCli(['dev', 'catalog', 'create', '--workspace-root', workspaceRoot], {
    cwd: workspaceRoot, env, io: capture().io,
  })).toBe(0);
  const pluginOutput = capture();
  if (createPlugin) expect(await runCli([
    'dev', 'plugin', 'create', 'dev-demo', '--description', 'Development source fixture.', '--no-skills',
    '--workspace-root', workspaceRoot,
  ], { cwd: workspaceRoot, env, io: pluginOutput.io }), pluginOutput.stderr()).toBe(0);
  return { root, workspaceRoot, env };
}

async function jsonCommand(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const output = capture();
  const exitCode = await runCli(args, { cwd, env, io: output.io });
  return { exitCode, receipt: JSON.parse(output.stdout()), stderr: output.stderr() };
}

afterEach(async () => {
  setAtomicConfigBeforeRenameHookForTests(undefined);
  await Promise.all(roots.splice(0).map((root) => fs.remove(root)));
});

describe('Catalog Workspace development source', () => {
  it.each(['activate', 'status', 'deactivate'] as const)('publishes registered %s JSON help', async (command) => {
    const output = capture();
    const exitCode = await runCli(['dev', 'source', command, '--help', '--json'], { io: output.io });
    expect(exitCode).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({
      schemaVersion: 2, command: 'help', status: 'success',
      data: { command: `dev.source.${command}`, resultSchema: { schemaVersion: 2 } },
    });
    expect(output.stderr()).toBe('');
  });

  it('builds, registers, syncs, reports Active readiness, and deactivates without deleting snapshot or store', async () => {
    const { workspaceRoot, env } = await fixture();
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(activated.exitCode, activated.stderr).toBe(0);
    expect(activated.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      command: 'dev.source.activate',
      nextActions: [],
      data: {
        state: 'completed',
        snapshot: { action: 'built', digest: expect.stringMatching(/^sha256:/u) },
        source: { action: 'added', primary: false },
        active: { ready: true, snapshotDigest: expect.stringMatching(/^sha256:/u) },
        confirmation: { required: false, provided: false, effects: [] },
      }
    });
    expect(JSON.stringify(activated.receipt)).not.toContain(workspaceRoot);

    const status = await jsonCommand(['dev', 'source', 'status', '--json'], workspaceRoot, env);
    expect(status.exitCode, status.stderr).toBe(0);
    expect(status.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        ready: true,
        snapshot: { state: 'current', valid: true, digest: activated.receipt.data.snapshot.digest },
        source: { exists: true, pathMatches: true },
        active: {
          ready: true,
          digestMatchesSnapshot: true,
          snapshotDigest: activated.receipt.data.snapshot.digest,
          compatibility: { state: 'supported' },
        }
      }
    });
    expect(status.receipt.data.cache).toBeUndefined();
    expect(JSON.stringify(status.receipt)).not.toContain(workspaceRoot);

    const snapshotPath = path.join(workspaceRoot, '.aw', 'catalog');
    const storeRoot = path.join(env.AW_HOME!, 'catalog-store');
    const deactivated = await jsonCommand(['dev', 'source', 'deactivate', '--json'], workspaceRoot, env);
    expect(deactivated.exitCode, deactivated.stderr).toBe(0);
    expect(deactivated.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        source: { id: activated.receipt.data.source.id, action: 'removed' },
        impact: { inventorySchemaVersion: 2, primaryChange: null, inventoryComplete: true, references: [], errors: [] },
        confirmation: { required: false, provided: false, effects: [] },
      }
    });
    await expect(fs.pathExists(snapshotPath)).resolves.toBe(true);
    await expect(fs.pathExists(storeRoot)).resolves.toBe(true);
  });

  it('requires an already activated source before building a snapshot', async () => {
    const { workspaceRoot, env } = await fixture({ createPlugin: false });
    const missing = await jsonCommand(['dev', 'source', 'sync', '--json'], workspaceRoot, env);
    expect(missing.exitCode, missing.stderr).toBe(3);
    expect(missing.receipt).toMatchObject({
      status: 'blocked',
      diagnostics: [expect.objectContaining({ code: 'devSourceNotActivated' })],
      nextActions: [expect.objectContaining({ argv: ['aw', 'dev', 'source', 'activate'] })],
    });
    expect(await fs.pathExists(path.join(workspaceRoot, '.aw', 'catalog'))).toBe(false);
  });

  it('reuses current snapshots and rebuilds stale snapshots before refreshing Active', async () => {
    const { workspaceRoot, env } = await fixture();
    const sync = () => jsonCommand(['dev', 'source', 'sync', '--json'], workspaceRoot, env);
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(activated.exitCode, activated.stderr).toBe(0);
    const digest = activated.receipt.data.active.snapshotDigest;
    const originalState = await readCatalogGenerationState(env);
    const noChange = await sync();
    expect(noChange.exitCode, noChange.stderr).toBe(0);
    expect(noChange.receipt.data).toMatchObject({
      snapshot: { action: 'reused', digest }, active: { changed: false, snapshotDigest: digest },
    });
    expect(await readCatalogGenerationState(env)).toEqual(originalState);

    const forced = await jsonCommand(['dev', 'source', 'sync', '--force-build', '--json'], workspaceRoot, env);
    expect(forced.exitCode, forced.stderr).toBe(0);
    expect(forced.receipt.data.snapshot.action).toBe('built');
    expect(forced.receipt.data.active.changed).toBe(false);

    await fs.remove(path.join(workspaceRoot, '.aw', 'catalog'));
    const restored = await sync();
    expect(restored.exitCode, restored.stderr).toBe(0);
    expect(restored.receipt.data).toMatchObject({
      snapshot: { action: 'built', digest }, active: { changed: false, snapshotDigest: digest },
    });

    await fs.writeFile(path.join(workspaceRoot, 'plugins', 'dev-demo', 'README.md'), '# Updated plugin\n');
    const updated = await sync();
    expect(updated.exitCode, updated.stderr).toBe(0);
    expect(updated.receipt.data).toMatchObject({ snapshot: { action: 'built' }, active: { changed: true } });
    expect(updated.receipt.data.active.snapshotDigest).toBe(updated.receipt.data.snapshot.digest);
    expect(updated.receipt.data.snapshot.digest).not.toBe(digest);
  });

  it('requires confirmation, lists both intent scopes, and keeps Active when subsequent intent reads fail', async () => {
    const { workspaceRoot, env } = await fixture();
    await git(workspaceRoot, ['init', '--quiet']);
    const extra = await jsonCommand(['dev', 'plugin', 'create', 'project-demo',
      '--description', 'Project development fixture.', '--no-skills', '--json'], workspaceRoot, env);
    expect(extra.exitCode, extra.stderr).toBe(0);
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(activated.exitCode, activated.stderr).toBe(0);
    const sourceId = activated.receipt.data.source.id;
    const userPlugin = `${sourceId}/dev-demo`;
    const projectPlugin = `${sourceId}/project-demo`;
    await writeIntentFixture({ scope: 'user', cwd: workspaceRoot, env }, { roots: [{ pluginId: userPlugin }] });
    await writeIntentFixture({ scope: 'project', cwd: workspaceRoot, env }, { roots: [{ pluginId: projectPlugin }] });
    const projectIntent = path.join(workspaceRoot, '.agent-workflows', 'plugin-intents.json');
    const userIntent = path.join(env.AW_HOME, 'plugin-intents.json');
    const originalIntents = await Promise.all([userIntent, projectIntent].map((file) => fs.readFile(file, 'utf8')));
    const manifest = path.join(workspaceRoot, 'plugins', 'dev-demo', '.agents-plugin', 'plugin.json');
    await fs.writeJson(manifest, { ...await fs.readJson(manifest), dependencies: ['project-demo'] });
    const sync = (...args: string[]) => jsonCommand(['dev', 'source', 'sync', '--json', ...args], workspaceRoot, env);
    const blocked = await sync();
    expect(blocked.exitCode, blocked.stderr).toBe(3);
    expect(blocked.receipt).toMatchObject({
      status: 'blocked', diagnostics: [expect.objectContaining({ code: 'confirmationRequired' })],
      data: {
        active: { changed: false, snapshotDigest: activated.receipt.data.active.snapshotDigest },
        confirmation: { required: true, provided: false },
      },
      nextActions: [expect.objectContaining({
        argv: ['aw', 'dev', 'source', 'sync', '--json'], requiresConfirmation: true,
      })],
    });
    expect((await readCatalogGenerationState(env)).sources[sourceId]?.active?.snapshotDigest)
      .toBe(activated.receipt.data.active.snapshotDigest);
    const confirmed = await sync('--yes');
    expect(confirmed.exitCode, confirmed.stderr).toBe(0);
    expect(confirmed.receipt.data).toMatchObject({
      snapshot: { action: 'reused' }, active: { changed: true },
      affectedPlugins: [userPlugin, projectPlugin], confirmation: { required: true, provided: true },
    });
    expect(confirmed.receipt.nextActions.map((action: { argv: string[] }) => action.argv)).toEqual([
      ['aw', 'plugin', 'sync', userPlugin], ['aw', 'plugin', 'sync', projectPlugin],
    ]);
    expect(await Promise.all([userIntent, projectIntent].map((file) => fs.readFile(file, 'utf8')))).toEqual(originalIntents);

    await fs.writeFile(projectIntent, '{broken');
    await fs.writeJson(manifest, { ...await fs.readJson(manifest), dependencies: [] });
    const unknown = await sync();
    expect(unknown.exitCode, unknown.stderr).toBe(3);
    expect(unknown.receipt.data.confirmation).toMatchObject({
      required: true, provided: false, effects: [expect.objectContaining({ impact: 'unknown' })],
    });
    const warning = await sync('--yes');
    expect(warning.exitCode, warning.stderr).toBe(0);
    expect(warning.receipt).toMatchObject({
      status: 'success', data: { affectedPlugins: null, active: { changed: true } },
      diagnostics: [expect.objectContaining({ code: 'devSourceAffectedPluginsUnavailable', severity: 'warning' })],
    });
    expect((await readCatalogGenerationState(env)).sources[sourceId]?.active?.snapshotDigest)
      .toBe(warning.receipt.data.active.snapshotDigest);
    expect(await fs.readFile(projectIntent, 'utf8')).toBe('{broken');
  });

  it('refuses to refresh from a moved checkout or overwrite a damaged snapshot', async () => {
    const { root, workspaceRoot, env } = await fixture();
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(activated.exitCode, activated.stderr).toBe(0);
    const originalState = await readCatalogGenerationState(env);
    const sync = (cwd: string) => jsonCommand(['dev', 'source', 'sync', '--force-build', '--yes', '--json'], cwd, env);
    const moved = path.join(root, 'moved');
    await fs.copy(workspaceRoot, moved);
    const mismatch = await sync(moved);
    expect(mismatch.exitCode, mismatch.stderr).toBe(3);
    expect(mismatch.receipt.diagnostics).toEqual([expect.objectContaining({ code: 'sourcePathMismatch' })]);

    const marker = path.join(workspaceRoot, '.aw', 'catalog', '.aw-generated.json');
    await fs.writeFile(marker, '{bad snapshot');
    const invalid = await sync(workspaceRoot);
    expect(invalid.exitCode, invalid.stderr).toBe(3);
    expect(invalid.receipt.diagnostics).toEqual([expect.objectContaining({ code: 'devSourceSnapshotInvalid' })]);
    expect(await fs.readFile(marker, 'utf8')).toBe('{bad snapshot');
    expect(await readCatalogGenerationState(env)).toEqual(originalState);
  });

  it('reports a healthy incompatible Active separately from damaged state', async () => {
    const { workspaceRoot, env } = await fixture();
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(activated.exitCode, activated.stderr).toBe(0);
    await rewriteActiveCatalogCapabilities({
      sourceId: activated.receipt.data.source.id,
      requiredCapabilities: ['aw.catalog-snapshot.v7', 'aw.future-feature.v99'],
      env,
      workspaceSnapshotRoot: path.join(workspaceRoot, '.aw', 'catalog'),
    });

    const status = await jsonCommand(['dev', 'source', 'status', '--json'], workspaceRoot, env);
    expect(status.exitCode, status.stderr).toBe(0);
    expect(status.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      diagnostics: [expect.objectContaining({ code: 'awCapabilityUnsupported', severity: 'error' })],
      data: {
        ready: false,
        active: {
          exists: true,
          ready: false,
          compatibility: {
            state: 'unsupported',
            requiredCapabilities: ['aw.catalog-snapshot.v7', 'aw.future-feature.v99'],
            missingCapabilities: ['aw.future-feature.v99'],
          },
        }
      }
    });
    expect(status.receipt.data.active.compatibility).not.toHaveProperty('availableCapabilities');
  });

  it('returns null impact when the source is absent or source config prevents preflight', async () => {
    const { workspaceRoot, env } = await fixture();
    const absent = await jsonCommand(['dev', 'source', 'deactivate', '--json'], workspaceRoot, env);
    expect(absent.exitCode, absent.stderr).toBe(0);
    expect(absent.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        source: { action: 'absent' },
        impact: null,
        confirmation: { required: false, provided: false, effects: [] },
      }
    });

    await fs.outputFile(path.join(env.AW_HOME!, 'catalog-sources.json'), '{ invalid');
    const invalid = await jsonCommand(['dev', 'source', 'deactivate', '--json'], workspaceRoot, env);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'failed',
      diagnostics: [{ code: 'sourceConfigInvalid' }],
      data: { impact: null, confirmation: null }
    });
    expect(JSON.stringify(invalid.receipt)).not.toContain(workspaceRoot);
  });

  it('keeps a committed managed source after sync failure and succeeds when rerun', async () => {
    const { workspaceRoot, env } = await fixture();
    const first = await activateCatalogDevSource({
      cwd: workspaceRoot,
      cliVersion: '1.0.0',
      env,
      runtime: { beforeSync: () => fs.remove(path.join(workspaceRoot, '.aw', 'catalog')) },
    });
    expect(first).toMatchObject({
      ok: false, state: 'partial', source: { action: 'added' }, active: { ready: false },
      confirmation: null,
      errors: [{ code: 'sourceSyncFailed' }],
    });
    expect((await readCatalogSourcesConfigSnapshot(env)).config.sources).toContainEqual(
      expect.objectContaining({
        id: first.source.id,
        managedBy: expect.objectContaining({ workspaceIdentity: first.workspaceIdentity }),
      }),
    );

    const partial = await getCatalogDevSourceStatus({ cwd: workspaceRoot, cliVersion: '1.0.0', env });
    expect(partial).toMatchObject({
      ok: true, ready: false,
      snapshot: { state: 'absent' },
      source: { exists: true, pathMatches: true },
      active: { exists: false, ready: false },
      issues: expect.arrayContaining([
        expect.objectContaining({ code: 'snapshotAbsent' }),
        expect.objectContaining({ code: 'activeAbsent' }),
      ]),
    });

    const repeated = await activateCatalogDevSource({ cwd: workspaceRoot, cliVersion: '1.0.0', env });
    expect(repeated).toMatchObject({ ok: true, state: 'completed', snapshot: { action: 'built' } });
  });

  it('returns partial when final status no longer proves the synced snapshot ready', async () => {
    const { workspaceRoot, env } = await fixture();
    const result = await activateCatalogDevSource({
      cwd: workspaceRoot,
      cliVersion: '1.0.0',
      env,
      runtime: {
        afterSync: () => fs.remove(path.join(workspaceRoot, '.aw', 'catalog', '.aw-generated.json')),
      },
    });

    expect(result).toMatchObject({
      ok: false,
      state: 'partial',
      active: { ready: false },
      confirmation: { required: false, provided: false, effects: [] },
      errors: [{ code: 'activeNotReady' }],
    });
  });

  it('requires and preserves confirmation when a moved workspace changes its source identity', async () => {
    const { root, workspaceRoot, env } = await fixture();
    const initial = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(initial.exitCode, initial.stderr).toBe(0);
    const sourceId = initial.receipt.data.source.id as string;
    const movedRoot = path.join(root, 'moved-workspace');
    await fs.move(workspaceRoot, movedRoot);
    const before = await readCatalogSourcesConfigSnapshot(env);

    const blocked = await jsonCommand(['dev', 'source', 'activate', '--json'], movedRoot, env);
    expect(blocked.exitCode, blocked.stderr).toBe(3);
    expect(blocked.receipt.data.confirmation).toMatchObject({ required: true, provided: false,
      effects: [expect.objectContaining({ code: 'changeSource', subject: { sourceId }, impact: 'user-wide' })],
    });
    expect(await readCatalogSourcesConfigSnapshot(env)).toEqual(before);

    const confirmed = await jsonCommand(['dev', 'source', 'activate', '--yes', '--json'], movedRoot, env);
    expect(confirmed.exitCode, confirmed.stderr).toBe(0);
    expect(confirmed.receipt.data).toMatchObject({ source: { id: sourceId, action: 'updated' }, active: { ready: true },
      confirmation: { required: true, provided: true, effects: blocked.receipt.data.confirmation.effects },
    });
  });

  it.each(['beforeSync', 'afterSync'] as const)('retains confirmed source identity changes after a %s failure', async (stage) => {
    const { root, workspaceRoot, env } = await fixture();
    const initial = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(initial.exitCode, initial.stderr).toBe(0);
    const sourceId = initial.receipt.data.source.id as string;
    const movedRoot = path.join(root, 'moved-workspace');
    await fs.move(workspaceRoot, movedRoot);

    const receipt = await activateCatalogDevSource({
      cwd: movedRoot, cliVersion: '1.0.0', env, yes: true,
      runtime: stage === 'beforeSync'
        ? { beforeSync: () => fs.remove(path.join(movedRoot, '.aw', 'catalog')) }
        : { afterSync: () => { throw new Error('Injected failure after sync.'); } },
    });
    const persisted = (await readCatalogSourcesConfigSnapshot(env)).config.sources.find((source) => source.id === sourceId);
    expect(persisted).toMatchObject({ type: 'path', path: path.join(movedRoot, '.aw', 'catalog') });
    const result = projectReceipt('dev.source.activate', receipt, { yes: true, exitCode: 1 });
    expect(result).toMatchObject({
      status: 'partial',
      data: {
        source: { id: sourceId, action: 'updated' },
        confirmation: { required: true, provided: true, effects: [expect.objectContaining({
          code: 'changeSource', subject: { sourceId }, impact: 'user-wide',
        })] },
      },
    });
  });

  it('does not bypass generation impact confirmation when activating a changed development snapshot', async () => {
    const { workspaceRoot, env } = await fixture();
    expect(await runCli([
      'dev', 'plugin', 'create', 'dev-dependency', '--description', 'Dependency fixture.', '--no-skills',
      '--workspace-root', workspaceRoot,
    ], { cwd: workspaceRoot, env, io: capture().io })).toBe(0);
    const initial = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(initial.exitCode, initial.stderr).toBe(0);
    const sourceId = initial.receipt.data.source.id as string;
    await writeIntentFixture({ scope: 'user', cwd: workspaceRoot, env }, {
      roots: [{ pluginId: `${sourceId}/dev-demo`, platforms: ['codex'] }],
    });
    const manifestPath = path.join(
      workspaceRoot, 'plugins', 'dev-demo', '.agents-plugin', 'plugin.json',
    );
    const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
    await fs.writeJson(manifestPath, { ...manifest, dependencies: ['dev-dependency'] }, { spaces: 2 });

    const before = await readCatalogSourcesConfigSnapshot(env);
    const blocked = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(blocked.exitCode).toBe(4);
    expect(blocked.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'partial',
      nextActions: [{ kind: 'command', argv: ['aw', 'dev', 'source', 'activate', '--json'],
        requiresConfirmation: true, reason: expect.stringContaining('same directory') }],
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      data: { snapshot: { action: 'built' }, source: { action: 'reused' }, active: { ready: false },
        confirmation: { required: true, provided: false, effects: [expect.objectContaining({
          code: 'changeSource', subject: { sourceId }, impact: 'shared',
        })] },
      }
    });
    expect(await readCatalogSourcesConfigSnapshot(env)).toEqual(before);
    expect((await getCatalogDevSourceStatus({ cwd: workspaceRoot, cliVersion: '1.0.0', env })).active.snapshotDigest)
      .toBe(initial.receipt.data.active.snapshotDigest);
    const confirmed = await jsonCommand([
      'dev', 'source', 'activate', '--yes', '--json',
    ], workspaceRoot, env);
    expect(confirmed.exitCode, confirmed.stderr).toBe(0);
    expect(confirmed.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: { active: { ready: true }, confirmation: { required: true, provided: true, effects: blocked.receipt.data.confirmation.effects } }
    });
  });

  it.each([
    ['lifecycle intent', 'lifecycle'],
    ['plugin config', 'config'],
    ['installed target', 'installation'],
    ['incomplete inventory', null],
  ] as const)('requires --yes to deactivate a source with %s impact', async (fixtureKind, category) => {
    const { workspaceRoot, env } = await fixture();
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(activated.exitCode, activated.stderr).toBe(0);
    const sourceId = activated.receipt.data.source.id as string;
    if (fixtureKind === 'lifecycle intent') {
      await writeIntentFixture({ scope: 'user', cwd: workspaceRoot, env }, {
        roots: [{ pluginId: `${sourceId}/dev-demo`, platforms: ['codex'] }],
      });
    } else if (fixtureKind === 'plugin config') {
      const source = (await readCatalogSourcesConfigSnapshot(env)).config.sources
        .find((entry) => entry.id === sourceId);
      if (!source) throw new Error(`Missing development source ${sourceId}.`);
      await writePluginConfigStore({
        sourceId,
        sourceIdentity: await calculateCatalogSourceIdentity(source),
        pluginName: 'dev-demo',
        scope: 'user',
        cwd: workspaceRoot,
        env,
        values: { enabled: true },
      });
    } else if (fixtureKind === 'installed target') {
      const skillsRoot = path.join(env.CODEX_HOME!, 'skills');
      const skillRoot = path.join(skillsRoot, 'dev-demo');
      await fs.ensureDir(skillRoot);
      await writeSkillOwnerMarker({
        skillRoot,
        allowedRoot: skillsRoot,
        identity: {
          owner: 'agent-workflows',
          sourceId,
          pluginId: `${sourceId}/dev-demo`,
          plugin: 'dev-demo',
          artifactKey: 'dev-demo',
          platform: 'codex',
          scope: 'user',
        },
      });
    } else {
      await fs.outputFile(path.join(env.CODEX_HOME!, 'config.toml'), 'invalid = [\n');
    }

    const blocked = await jsonCommand(['dev', 'source', 'deactivate', '--json'], workspaceRoot, env);
    expect(blocked.exitCode).toBe(3);
    expect(blocked.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'blocked',
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      data: {
        state: 'failed',
        source: { id: sourceId, action: 'retained' },
        confirmation: { required: true, provided: false, effects: [expect.objectContaining({
          code: 'changeSource', subject: { sourceId }, impact: category === null ? 'unknown' : 'shared',
        })] },
        impact: category === null
          ? { inventoryComplete: false, errors: [expect.objectContaining({ code: 'stateInventoryFailed' })] }
          : {
            inventoryComplete: true,
            references: [expect.objectContaining({ category, pluginId: `${sourceId}/dev-demo` })],
          }
      }
    });
    expect(JSON.stringify(blocked.receipt)).not.toContain(workspaceRoot);
    expect((await readCatalogSourcesConfigSnapshot(env)).config.sources)
      .toContainEqual(expect.objectContaining({ id: sourceId }));

    const confirmed = await jsonCommand([
      'dev', 'source', 'deactivate', '--yes', '--json',
    ], workspaceRoot, env);
    expect(confirmed.exitCode, confirmed.stderr).toBe(0);
    expect(confirmed.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: { impact: blocked.receipt.data.impact,
        confirmation: { required: true, provided: true, effects: blocked.receipt.data.confirmation.effects },
      }
    });
  });

  it('keeps a primary development source unchanged until impact is confirmed, then removes it atomically', async () => {
    const { workspaceRoot, env } = await fixture();
    const activated = await jsonCommand([
      'dev', 'source', 'activate', '--primary', '--json',
    ], workspaceRoot, env);
    expect(activated.exitCode, activated.stderr).toBe(0);
    const sourceId = activated.receipt.data.source.id as string;
    await writeIntentFixture({ scope: 'user', cwd: workspaceRoot, env }, {
      roots: [{ pluginId: `${sourceId}/dev-demo`, platforms: ['codex'] }],
    });
    const before = await readCatalogSourcesConfigSnapshot(env);

    const blocked = await jsonCommand(['dev', 'source', 'deactivate', '--json'], workspaceRoot, env);
    expect(blocked.exitCode).toBe(3);
    expect((await readCatalogSourcesConfigSnapshot(env))).toEqual(before);
    expect(blocked.receipt).toMatchObject({
      schemaVersion: 2,
      data: {
        source: { id: sourceId, action: 'retained', previousPrimary: true },
        replacementPrimarySourceId: 'official',
        impact: {
          primaryChange: { fromSourceId: sourceId, toSourceId: 'official' },
          references: [expect.objectContaining({ category: 'lifecycle' })],
        }
      }
    });

    let sourceConfigCommits = 0;
    setAtomicConfigBeforeRenameHookForTests(async (filePath) => {
      if (path.basename(filePath) === 'catalog-sources.json') sourceConfigCommits += 1;
    });
    const confirmed = await jsonCommand([
      'dev', 'source', 'deactivate', '--yes', '--json',
    ], workspaceRoot, env);
    expect(confirmed.exitCode, confirmed.stderr).toBe(0);
    expect(confirmed.receipt).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        source: { id: sourceId, action: 'removed', previousPrimary: true },
        replacementPrimarySourceId: 'official',
        impact: { primaryChange: { fromSourceId: sourceId, toSourceId: 'official' } }
      }
    });
    expect(sourceConfigCommits).toBe(1);
    expect((await readCatalogSourcesConfigSnapshot(env)).config.sources).toEqual([
      expect.objectContaining({ id: 'official', primary: true }),
    ]);
  });

  it('keeps both primary selection and source when the atomic config replacement fails', async () => {
    const { workspaceRoot, env } = await fixture();
    const activated = await jsonCommand([
      'dev', 'source', 'activate', '--primary', '--json',
    ], workspaceRoot, env);
    expect(activated.exitCode, activated.stderr).toBe(0);
    const before = await readCatalogSourcesConfigSnapshot(env);
    setAtomicConfigBeforeRenameHookForTests(async (filePath) => {
      if (path.basename(filePath) === 'catalog-sources.json') throw new Error('injected config failure');
    });

    const result = await deactivateCatalogDevSource({ cwd: workspaceRoot, env });

    expect(result).toMatchObject({
      receiptSchemaVersion: 4,
      ok: false,
      state: 'failed',
      source: { id: activated.receipt.data.source.id, action: 'retained', previousPrimary: true },
      replacementPrimarySourceId: 'official',
      impact: { inventoryComplete: true },
    });
    expect(await readCatalogSourcesConfigSnapshot(env)).toEqual(before);
  });

  it('returns stale before config mutation when impact changes after preflight', async () => {
    const { workspaceRoot, env } = await fixture();
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    const sourceId = activated.receipt.data.source.id as string;
    const before = await readCatalogSourcesConfigSnapshot(env);

    const result = await deactivateCatalogDevSource({
      cwd: workspaceRoot,
      env,
      runtime: {
        sourceRuntime: {
          afterImpactInspected: async () => {
            await writeIntentFixture({ scope: 'user', cwd: workspaceRoot, env }, {
              roots: [{ pluginId: `${sourceId}/dev-demo`, platforms: ['codex'] }],
            });
          },
        },
      },
    });

    expect(result).toMatchObject({
      ok: false,
      state: 'failed',
      source: { id: sourceId, action: 'retained' },
      impact: { references: [expect.objectContaining({ category: 'lifecycle' })] },
      errors: [{ code: 'operationReviewStale' }],
    });
    expect(await readCatalogSourcesConfigSnapshot(env)).toEqual(before);
  });

  it('returns stale without switching primary or removing the source when config changes after preflight', async () => {
    const { workspaceRoot, env } = await fixture();
    const activated = await jsonCommand([
      'dev', 'source', 'activate', '--primary', '--json',
    ], workspaceRoot, env);
    const sourceId = activated.receipt.data.source.id as string;
    let racedDigest: string | null = null;

    const result = await deactivateCatalogDevSource({
      cwd: workspaceRoot,
      env,
      runtime: {
        sourceRuntime: {
          afterImpactInspected: async () => {
            await addCatalogSourceCommand({
              source: {
                id: 'racing-source',
                type: 'path',
                path: path.join(workspaceRoot, '.aw', 'catalog'),
                primary: false,
              },
              cliVersion: '1.0.0',
              cwd: workspaceRoot,
              env,
            });
            racedDigest = (await readCatalogSourcesConfigSnapshot(env)).digest;
          },
        },
      },
    });

    expect(result).toMatchObject({
      ok: false,
      state: 'failed',
      source: { id: sourceId, action: 'retained', previousPrimary: true },
      errors: [{ code: 'operationReviewStale' }],
    });
    const after = await readCatalogSourcesConfigSnapshot(env);
    expect(after.digest).toBe(racedDigest);
    expect(after.config.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sourceId, primary: true }),
      expect.objectContaining({ id: 'official', primary: false }),
      expect.objectContaining({ id: 'racing-source', primary: false }),
    ]));
  });

  it('still requires --yes for source-ID recovery and returns completed preflight impact', async () => {
    const { root, workspaceRoot, env } = await fixture();
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    const sourceId = activated.receipt.data.source.id as string;

    const blocked = await jsonCommand([
      'dev', 'source', 'deactivate', '--source-id', sourceId, '--json',
    ], root, env);

    expect(blocked.exitCode).toBe(3);
    expect(blocked.receipt).toMatchObject({
      schemaVersion: 2,
      diagnostics: [{ code: 'confirmationRequired' }],
      nextActions: [{ kind: 'command', argv: ['aw', 'dev', 'source', 'deactivate', '--source-id', sourceId, '--json'],
        requiresConfirmation: true }],
      data: {
        source: { id: sourceId, action: 'retained' },
        impact: { inventorySchemaVersion: 2, inventoryComplete: true },
        confirmation: { required: true, provided: false, effects: [expect.objectContaining({
          code: 'changeSource', subject: { sourceId }, impact: 'user-wide',
        })] },
      }
    });
    expect((await readCatalogSourcesConfigSnapshot(env)).config.sources)
      .toContainEqual(expect.objectContaining({ id: sourceId }));
    const confirmed = await jsonCommand([
      'dev', 'source', 'deactivate', '--source-id', sourceId, '--yes', '--json',
    ], root, env);
    expect(confirmed.exitCode, confirmed.stderr).toBe(0);
    expect(confirmed.receipt.data.confirmation).toEqual({ required: true, provided: true, effects: blocked.receipt.data.confirmation.effects });
  });

  it('protects the managed source from public update and remove commands', async () => {
    const { workspaceRoot, env } = await fixture();
    const activated = await jsonCommand(['dev', 'source', 'activate', '--json'], workspaceRoot, env);
    expect(activated.exitCode).toBe(0);
    for (const args of [
      ['source', 'update', activated.receipt.data.source.id, '--path', path.join(workspaceRoot, '.aw', 'catalog'), '--json'],
      ['source', 'remove', activated.receipt.data.source.id, '--json'],
    ]) {
      const result = await jsonCommand(args, workspaceRoot, env);
      expect(result.exitCode).toBe(3);
      expect(result.receipt.diagnostics).toEqual([expect.objectContaining({ code: 'managedSourceProtected' })]);
    }
  });
});
