import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/index.js';
import { readCatalogSourcesConfigSnapshot } from '../../src/utils/catalog-sources.js';
import { SKILL_OWNER_MARKER } from '../../src/utils/ownership.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { expectNoPathLeak } from '../helpers/no-path-leak.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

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

async function runJson(args: string[]) {
  const isolation = getCurrentSourceTestIsolation();
  const output = capture();
  const exitCode = await runCli(args, {
    cwd: isolation.layout.fixtureCwd,
    env: isolation.env,
    io: output.io,
  });
  return {
    exitCode,
    stdout: output.stdout(),
    stderr: output.stderr(),
    json: output.stdout() === '' ? undefined : JSON.parse(output.stdout()),
  };
}

describe('source auto-check CLI', () => {
  it('keeps an incomplete-inventory diagnostic in the result without repeating its legacy Warning line', async () => {
    const { env, layout } = getCurrentSourceTestIsolation();
    const source = path.join(layout.fixtureCwd, 'local-source');
    await fs.ensureDir(source);
    await fs.outputFile(path.join(env.CODEX_HOME!, 'config.toml'), 'invalid = [\n');
    const output = capture();
    const code = await runCli(['source', 'add', 'local', '--path', source, '--primary', '--yes', '--verbose', '--no-progress'], {
      cwd: layout.fixtureCwd, env, io: output.io,
    });
    expect(code, output.stderr()).toBe(0);
    expect(output.stdout()).toContain('[stateInventoryFailed]');
    expect(output.stdout()).toContain('Catalog source reference inventory is incomplete.');
    expect(output.stderr()).not.toContain('Catalog source reference inventory is incomplete.');
  });

  it('adds a disabled path source and lists an explicit effective boolean for every source', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'auto-check-path');
    const enabledSourceRoot = path.join(isolation.layout.fixtureCwd, 'auto-check-default-path');
    await fs.ensureDir(sourceRoot);
    await fs.ensureDir(enabledSourceRoot);

    const added = await runJson([
      'source', 'add', 'local', '--path', sourceRoot, '--no-auto-check', '--json',
    ]);
    expect(added.exitCode, added.stderr).toBe(0);
    expect(added.json).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      command: 'source.add',
      data: {
        changed: true,
        sourceId: 'local'
      }
    });
    expect((await runJson([
      'source', 'add', 'enabled-local', '--path', enabledSourceRoot, '--json',
    ])).exitCode).toBe(0);

    const listed = await runJson(['source', 'status', '--json']);
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(listed.json.data.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: 'official', configuration: expect.objectContaining({ id: 'official', autoCheck: true }) }),
      expect.objectContaining({ sourceId: 'local', configuration: expect.objectContaining({ id: 'local', autoCheck: false }) }),
      expect.objectContaining({ sourceId: 'enabled-local', configuration: expect.objectContaining({ id: 'enabled-local', autoCheck: true }) }),
    ]));

    const enabled = await runJson([
      'source', 'update', 'local', '--auto-check', '--json',
    ]);
    expect(enabled.exitCode, enabled.stderr).toBe(0);
    expect((await readCatalogSourcesConfigSnapshot(isolation.env)).config.sources
      .find((source) => source.id === 'local')).not.toHaveProperty('autoCheck');
  });

  it('accepts autoCheck-only updates in both directions without provider or Active state', async () => {
    const isolation = getCurrentSourceTestIsolation();

    const disabled = await runJson([
      'source', 'update', 'official', '--no-auto-check', '--json',
    ]);
    expect(disabled.exitCode, disabled.stderr).toBe(0);
    expect(disabled.json).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        changed: true,
        sourceId: 'official'
      }
    });
    expect((await readCatalogSourcesConfigSnapshot(isolation.env)).config.sources[0])
      .toHaveProperty('autoCheck', false);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-state.json')))
      .resolves.toBe(false);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-store')))
      .resolves.toBe(false);

    const enabled = await runJson([
      'source', 'update', 'official', '--auto-check', '--json',
    ]);
    expect(enabled.exitCode, enabled.stderr).toBe(0);
    expect(enabled.json).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        changed: true,
        sourceId: 'official'
      }
    });
    expect((await readCatalogSourcesConfigSnapshot(isolation.env)).config.sources[0])
      .not.toHaveProperty('autoCheck');
  });

  it('rejects conflicting update switches with one JSON failure receipt', async () => {
    const result = await runJson([
      'source', 'update', 'official', '--auto-check', '--no-auto-check', '--json',
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.json).toMatchObject({
      schemaVersion: 2,
      status: 'failed',
      command: 'source.update',
      diagnostics: [{ code: 'invalidArguments' }],
      data: {}
    });
    expect(JSON.parse(result.stdout)).toEqual(result.json);
  });

  it('returns one JSON failure receipt for conflicting switches with -j', async () => {
    const result = await runJson([
      'source', 'update', 'official', '--auto-check', '--no-auto-check', '-j',
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.json).toMatchObject({
      schemaVersion: 2,
      status: 'failed',
      command: 'source.update',
      diagnostics: [{ code: 'invalidArguments' }],
      data: {}
    });
    expect(JSON.parse(result.stdout)).toEqual(result.json);
    expect(result.stderr).toContain('invalidArguments');
  });

  it('requires --yes to remove a source with lifecycle references and returns public impact evidence', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'remove-referenced-source');
    await fs.ensureDir(sourceRoot);
    expect((await runJson([
      'source', 'add', 'team', '--path', sourceRoot, '--json',
    ])).exitCode).toBe(0);
    await writeIntentFixture({
      scope: 'user', cwd: isolation.layout.fixtureCwd, env: isolation.env,
    }, { roots: [{ pluginId: 'team/demo', platforms: ['codex'] }] });

    const blocked = await runJson(['source', 'remove', 'team', '--json']);
    expect(blocked.exitCode).toBe(3);
    expect(blocked.json).toMatchObject({
      schemaVersion: 2,
      status: 'blocked',
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      nextActions: [{ kind: 'command', argv: ['aw', 'source', 'remove', 'team', '--json'], requiresConfirmation: true }],
      data: {
        changed: false,
        references: [{ category: 'lifecycle', sourceId: 'team', pluginId: 'team/demo' }]
      }
    });
    expectNoPathLeak(blocked.json, isolation.layout.fixtureCwd);

    const removed = await runJson([
      'source', 'remove', 'team', '--yes', '--json',
    ]);
    expect(removed.exitCode, removed.stderr).toBe(0);
    expect(removed.json).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      data: {
        changed: true,
        references: [{ category: 'lifecycle', sourceId: 'team', pluginId: 'team/demo' }]
      }
    });
  });

  it('requires --yes only when set-primary has affected or unknown references', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const firstRoot = path.join(isolation.layout.fixtureCwd, 'primary-clean');
    const secondRoot = path.join(isolation.layout.fixtureCwd, 'primary-affected');
    await Promise.all([fs.ensureDir(firstRoot), fs.ensureDir(secondRoot)]);
    expect((await runJson([
      'source', 'add', 'clean', '--path', firstRoot, '--json',
    ])).exitCode).toBe(0);
    expect((await runJson([
      'source', 'add', 'affected', '--path', secondRoot, '--json',
    ])).exitCode).toBe(0);

    const clean = await runJson(['source', 'update', 'clean', '--primary', '--json']);
    expect(clean.exitCode, clean.stderr).toBe(0);
    expect(clean.json).toMatchObject({
      schemaVersion: 2,
      data: {
        primaryChange: { fromSourceId: 'official', toSourceId: 'clean' },
        primarySourceId: 'clean'
      }
    });

    await fs.outputJson(path.join(
      isolation.env.AW_HOME!, 'plugin-config', 'legacy-demo', 'config.json',
    ), { enabled: true });
    await fs.outputJson(path.join(
      isolation.env.AW_CODEX_HOME!, 'skills', 'legacy-owned', SKILL_OWNER_MARKER,
    ), {
      schemaVersion: 1,
      owner: 'agent-workflows',
      plugin: 'legacy-owned',
      artifactKey: 'legacy-owned',
      platform: 'codex',
      scope: 'user',
    });
    const blocked = await runJson(['source', 'update', 'affected', '--primary', '--json']);
    expect(blocked.exitCode).toBe(3);
    expect(blocked.json).toMatchObject({
      schemaVersion: 2,
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      nextActions: [{ kind: 'command', argv: ['aw', 'source', 'update', 'affected', '--primary', '--json'],
        requiresConfirmation: true }],
      data: {
        primaryChange: { fromSourceId: 'clean', toSourceId: 'affected' },
        references: expect.arrayContaining([
          expect.objectContaining({ category: 'config', pluginId: 'clean/legacy-demo' }),
        ])
      }
    });
    expect(blocked.json.data.references).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'installation', pluginId: 'clean/legacy-owned' }),
    ]));
    const confirmed = await runJson([
      'source', 'update', 'affected', '--primary', '--yes', '--json',
    ]);
    expect(confirmed.exitCode, confirmed.stderr).toBe(0);
    expect(confirmed.json).toMatchObject({
      schemaVersion: 2,
      data: {
        primaryChange: { fromSourceId: 'clean', toSourceId: 'affected' },
        primarySourceId: 'affected'
      }
    });
  });

  it('applies add --primary confirmation and exposes its primary impact', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'add-primary-affected');
    await fs.ensureDir(sourceRoot);
    await fs.outputJson(path.join(
      isolation.env.AW_HOME!, 'plugin-config', 'legacy-demo', 'config.json',
    ), { enabled: true });

    const add = ['source', 'add', 'team', '--path', path.basename(sourceRoot), '--primary'];
    const blocked = await runJson([...add, '-j']);
    expect(blocked.exitCode).toBe(3);
    expect(blocked.json).toMatchObject({
      schemaVersion: 2,
      status: 'blocked',
      command: 'source.add',
      nextActions: [{ kind: 'command', argv: ['aw', ...add, '--json'], requiresConfirmation: true,
        reason: expect.stringContaining('same directory') }],
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      data: {
        changed: false,
        primaryChange: { fromSourceId: 'official', toSourceId: 'team' },
        references: [expect.objectContaining({ category: 'config', pluginId: 'official/legacy-demo' })]
      }
    });
    expect((await readCatalogSourcesConfigSnapshot(isolation.env)).config.sources)
      .not.toContainEqual(expect.objectContaining({ id: 'team' }));

    const privateGit = 'ssh://fixture-credential@example.invalid/catalog.git';
    const privateSource = await runJson(['source', 'add', 'team', '--git', privateGit, '--default-ref', '--primary', '--json']);
    expect(privateSource.exitCode).toBe(3);
    expect(privateSource.json.nextActions).toMatchObject([{ kind: 'manual' }]);
    expect(privateSource.stdout + privateSource.stderr).not.toContain('fixture-credential');

    const confirmed = await runJson([
      'source', 'add', 'team', '--path', sourceRoot, '--primary', '--yes', '--json',
    ]);
    expect(confirmed.exitCode, confirmed.stderr).toBe(0);
    expect(confirmed.json).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      command: 'source.add',
      diagnostics: [],
      data: {
        changed: true,
        primarySourceId: 'team',
        primaryChange: { fromSourceId: 'official', toSourceId: 'team' },
        references: [expect.objectContaining({ category: 'config', pluginId: 'official/legacy-demo' })]
      }
    });
  });

  it('preserves explicit Git source changes and omits an SSH user from a blocked retry', async () => {
    const git = 'https://example.invalid/org/catalog.git';
    expect((await runJson(['source', 'add', 'team', '--git', git, '--ref', 'main', '--subdir', 'old', '--json'])).exitCode).toBe(0);
    const update = ['source', 'update', 'team', '--git', 'https://example.invalid/new/catalog.git',
      '--no-subdir', '--no-auto-check'];
    const blocked = await runJson([...update, '--json']);
    expect(blocked.exitCode, blocked.stdout).toBe(3);
    expect(blocked.json.nextActions).toMatchObject([{ kind: 'command', argv: ['aw', ...update, '--json'],
      requiresConfirmation: true }]);
    const privateSource = await runJson(['source', 'update', 'team',
      '--git', 'fixture-credential@example.invalid:new/catalog.git', '--json']);
    expect(privateSource.exitCode, privateSource.stdout).toBe(3);
    expect(privateSource.json.nextActions).toMatchObject([{ kind: 'manual' }]);
    expect(privateSource.stdout + privateSource.stderr).not.toContain('fixture-credential');
  });
});
